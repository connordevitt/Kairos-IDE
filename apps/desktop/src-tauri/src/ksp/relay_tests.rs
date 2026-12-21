// Relay rules 1 to 8 end to end over a real Unix socket, against a stub
// kairosd that answers `hello` and records every byte the relay writes.
use super::*;
use crate::ksp::frame::{BIN_INPUT, BIN_OUTPUT, encode_binary, encode_control};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;
use std::time::Instant;

const TOKEN: &str = "test-token-7f3a9c1e5b2d4f6081a3c5e7b9d1f3a5";
const S1: &str = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195";
const S2: &str = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196";
const WAIT: Duration = Duration::from_secs(5);

static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

// ---- stub kairosd ----

struct Daemon {
    dir: PathBuf,
    accepted: mpsc::Receiver<Server>,
}

struct Server {
    stream: UnixStream,
    hello: Value,
}

fn hello_body(capability: &str) -> Value {
    json!({
        "protocol": { "major": 1, "minor": 0 }, "daemon_epoch": 7, "daemon_state": "ready",
        "capabilities": [capability], "limits": { "max_input_payload": 65536 }, "host_link": { "state": "up" },
    })
}

impl Daemon {
    /// `after_hello` is written right behind the hello reply, in the same write.
    fn start_with(after_hello: Vec<u8>) -> Self {
        let dir = std::env::temp_dir().join(format!("kr{}-{}", std::process::id(), NEXT_DIR.fetch_add(1, Ordering::SeqCst)));
        std::fs::create_dir_all(dir.join("run")).unwrap();
        std::fs::write(dir.join("run/ksp.token"), TOKEN).unwrap();
        let listener = UnixListener::bind(dir.join("run/ksp.sock")).unwrap();
        let (tx, accepted) = mpsc::channel();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let frame = read_frame(&mut stream).unwrap();
                let hello: Value = serde_json::from_slice(&frame[8..]).unwrap();
                let body = &hello["body"];
                let reply = if body["token"] == TOKEN {
                    let cap = body["capabilities"][0].as_str().unwrap_or("").to_string();
                    json!({ "v": 1, "kind": "res", "id": hello["id"], "type": "hello", "ok": true, "body": hello_body(&cap) })
                } else {
                    json!({ "v": 1, "kind": "res", "id": hello["id"], "type": "hello", "ok": false,
                            "error": { "code": "E_AUTH", "message": "authentication failed", "retryable": false } })
                };
                let mut out = encode_control(&reply);
                out.extend_from_slice(&after_hello);
                stream.write_all(&out).unwrap();
                if tx.send(Server { stream, hello }).is_err() {
                    return;
                }
            }
        });
        Self { dir, accepted }
    }

    fn start() -> Self {
        Self::start_with(Vec::new())
    }

    fn relay(&self) -> Arc<Relay> {
        self.relay_with_bound(CREDIT_BOUND)
    }

    fn relay_with_bound(&self, bound: usize) -> Arc<Relay> {
        Arc::new(self.bare_relay(bound))
    }

    fn bare_relay(&self, bound: usize) -> Relay {
        let dir = self.dir.clone();
        Relay::with_credit_bound(
            Box::new(move || Endpoint {
                layout: support::Layout::for_support(&dir),
                socket: dir.join("run/ksp.sock"),
                token_path: dir.join("run/ksp.token"),
                support_overridden: true,
            }),
            bound,
        )
    }

    fn server(&self) -> Server {
        self.accepted.recv_timeout(WAIT).expect("relay connected")
    }
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn read_frame(stream: &mut UnixStream) -> io::Result<Vec<u8>> {
    let mut head = [0u8; 8];
    stream.read_exact(&mut head)?;
    let len = u32::from_be_bytes([head[0], head[1], head[2], head[3]]) as usize;
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body)?;
    Ok([head.to_vec(), body].concat())
}

impl Server {
    /// Reads `n` bytes the relay wrote, or fails after WAIT.
    fn expect(&mut self, n: usize) -> Vec<u8> {
        self.stream.set_read_timeout(Some(WAIT)).unwrap();
        let mut out = vec![0u8; n];
        self.stream.read_exact(&mut out).unwrap();
        out
    }

    /// True when nothing arrives within a short window (and the socket is open).
    fn silent(&mut self) -> bool {
        self.stream.set_read_timeout(Some(Duration::from_millis(200))).unwrap();
        let mut b = [0u8; 1];
        matches!(self.stream.read(&mut b), Err(e) if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut)
    }

    /// True when the relay closed its end.
    fn sees_eof(&mut self) -> bool {
        // macOS refuses setsockopt (EINVAL) once the peer has shut the socket down.
        if self.stream.set_read_timeout(Some(WAIT)).is_err() {
            return true;
        }
        let mut b = [0u8; 64];
        loop {
            match self.stream.read(&mut b) {
                Ok(0) => return true,
                Ok(_) => {}
                Err(e) if e.kind() == io::ErrorKind::ConnectionReset => return true,
                Err(_) => return false,
            }
        }
    }
}

// ---- recording channel ----

#[derive(Debug, Clone, PartialEq)]
enum Msg {
    Bytes(Vec<u8>),
    Closed(String),
}

#[derive(Default)]
struct Rec {
    msgs: Mutex<Vec<Msg>>,
    changed: Condvar,
}

impl Sink for Rec {
    fn bytes(&self, bytes: Vec<u8>) -> bool {
        self.msgs.lock().unwrap().push(Msg::Bytes(bytes));
        self.changed.notify_all();
        true
    }
    fn closed(&self, reason: &str) {
        self.msgs.lock().unwrap().push(Msg::Closed(reason.to_string()));
        self.changed.notify_all();
    }
}

impl Rec {
    fn wait_until(&self, done: impl Fn(&[Msg]) -> bool) -> Vec<Msg> {
        let deadline = Instant::now() + WAIT;
        let mut msgs = self.msgs.lock().unwrap();
        while !done(&msgs) {
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "timed out; channel so far: {msgs:?}");
            msgs = self.changed.wait_timeout(msgs, left).unwrap().0;
        }
        msgs.clone()
    }

    fn bytes(&self) -> Vec<u8> {
        self.msgs.lock().unwrap().iter().filter_map(|m| if let Msg::Bytes(b) = m { Some(b.clone()) } else { None }).collect::<Vec<_>>().concat()
    }

    fn wait_bytes(&self, n: usize) -> Vec<u8> {
        self.wait_until(|msgs| msgs.iter().map(|m| if let Msg::Bytes(b) = m { b.len() } else { 0 }).sum::<usize>() >= n);
        self.bytes()
    }

    fn wait_closed(&self) -> String {
        let msgs = self.wait_until(|msgs| msgs.iter().any(|m| matches!(m, Msg::Closed(_))));
        let last = msgs.last().unwrap().clone();
        let Msg::Closed(reason) = last else { panic!("closed was not the last message: {msgs:?}") };
        assert_eq!(msgs.iter().filter(|m| matches!(m, Msg::Closed(_))).count(), 1, "one closed message");
        reason
    }

    fn quiet(&self) -> Vec<Msg> {
        std::thread::sleep(Duration::from_millis(200));
        self.msgs.lock().unwrap().clone()
    }
}

fn workbench() -> Owner {
    Owner { webview: "workbench".into(), window: "workbench".into() }
}

fn open(relay: &Arc<Relay>, kind: ConnKind) -> (Opened, Arc<Rec>) {
    let rec = Arc::new(Rec::default());
    let opened = relay.open(workbench(), kind, rec.clone()).unwrap();
    (opened, rec)
}

fn req(ty: &str, body: Value) -> Vec<u8> {
    encode_control(&json!({ "v": 1, "kind": "req", "id": "r1", "type": ty, "body": body }))
}

fn attach(session: &str, view: &str) -> Vec<u8> {
    req("session.attach", json!({ "session_id": session, "runtime_epoch": 2, "after_seq": null, "view_id": view }))
}

fn output(seq: u64, len: usize) -> Vec<u8> {
    encode_binary(BIN_OUTPUT, 0, S1, 2, seq, 0, &vec![b'x'; len])
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

// ---- rule 1 ----

#[test]
fn rule_1_relay_sends_hello_and_the_token_never_reaches_the_webview() {
    let daemon = Daemon::start_with(encode_control(&json!({ "v": 1, "kind": "evt", "type": "daemon.state", "body": { "state": "ready", "daemon_epoch": 7 } })));
    let relay = daemon.relay();
    let (opened, rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();

    let body = &server.hello["body"];
    assert_eq!(server.hello["type"], "hello");
    assert_eq!(body["token"], TOKEN);
    assert_eq!(body["role"], "desktop");
    assert_eq!(body["capabilities"], json!(["event.push"]));
    assert_eq!(body["client"]["name"], "kairos-desktop");
    assert_eq!(opened.hello, hello_body("event.push"), "ksp_open returns the hello response body");

    // The event sent in the same write as the hello reply reaches the channel.
    rec.wait_bytes(1);
    server.stream.write_all(&req("project.list", json!({}))).unwrap();
    let relayed = rec.wait_bytes(1);

    // Nothing that reaches the webview holds the token: not the ksp_open result, not a channel message.
    let result = serde_json::to_vec(&opened).unwrap();
    assert!(!contains(&result, TOKEN.as_bytes()));
    assert!(!contains(&relayed, TOKEN.as_bytes()));

    // The webview cannot send hello itself.
    let hello = req(
        "hello",
        json!({ "token": TOKEN, "role": "desktop", "capabilities": [], "protocol": { "major": 1, "minor": 0 }, "client": { "name": "x", "version": "0" } }),
    );
    assert_eq!(relay.send(&workbench(), opened.conn_id, hello).unwrap_err().code(), E_IPC_DENIED);
    assert!(server.silent(), "a refused hello never reaches kairosd");

    let (_, _) = open(&relay, ConnKind::Terminal);
    assert_eq!(daemon.server().hello["body"]["capabilities"], json!(["terminal.stream"]));
}

#[test]
fn rule_1_a_bad_token_fails_open_with_the_daemon_error() {
    let daemon = Daemon::start();
    std::fs::write(daemon.dir.join("run/ksp.token"), "wrong").unwrap();
    let relay = daemon.relay();
    let err = relay.open(workbench(), ConnKind::Control, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), "E_AUTH", "KSP errors pass through unchanged: {err:?}");
    assert_eq!(err.0["retryable"], false);
    assert!(!serde_json::to_string(&err).unwrap().contains("wrong"));
    assert!(relay.open_ids().is_empty());
}

#[test]
fn open_without_a_daemon_is_unavailable() {
    let daemon = Daemon::start();
    std::fs::remove_file(daemon.dir.join("run/ksp.sock")).unwrap();
    let err = daemon.relay().open(workbench(), ConnKind::Control, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), E_DAEMON_UNAVAILABLE);
}

// ---- rule 2 ----

#[test]
fn rule_2_allowed_frames_reach_kairosd_byte_for_byte_and_refused_ones_never_do() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, _rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();

    let batch = [req("project.list", json!({})), req("attention.set", json!({ "op": "acknowledge", "attention_id": "a" }))].concat();
    relay.send(&workbench(), opened.conn_id, batch.clone()).unwrap();
    assert_eq!(server.expect(batch.len()), batch);

    for refused in [
        req("agent.report", json!({ "kind": "stage" })),
        req("attention.set", json!({ "op": "raise" })),
        req("session.attach", json!({ "session_id": S1, "runtime_epoch": 2, "after_seq": null, "view_id": "v" })),
        encode_binary(BIN_INPUT, 0, S1, 2, 1, 1, b"x"),
        [req("task.list", json!({})), req("agent.report", json!({}))].concat(),
    ] {
        let err = relay.send(&workbench(), opened.conn_id, refused).unwrap_err();
        assert_eq!(err.code(), E_IPC_DENIED);
    }
    assert!(server.silent(), "no refused byte reached the socket");
    assert_eq!(relay.open_ids(), vec![opened.conn_id], "a refusal keeps the connection");
}

// ---- rule 3 (the relay half: a connection belongs to its webview) ----

#[test]
fn rule_3_a_connection_answers_only_its_own_webview() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, _rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();
    let other = Owner { webview: "preview".into(), window: "workbench".into() };
    for err in [
        relay.send(&other, opened.conn_id, req("project.list", json!({}))).unwrap_err(),
        relay.credit(&other, opened.conn_id, 1).unwrap_err(),
        relay.close(&other, opened.conn_id).unwrap_err(),
    ] {
        assert_eq!(err.code(), E_IPC_SENDER);
    }
    assert!(server.silent());
    assert_eq!(relay.send(&workbench(), 9_999, req("project.list", json!({}))).unwrap_err().code(), E_DAEMON_UNAVAILABLE);
}

// ---- rule 4 ----

#[test]
fn rule_4_inbound_frames_pass_through_unchanged_as_whole_frames() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    relay.send(&workbench(), opened.conn_id, attach(S1, "v1")).unwrap();
    server.expect(attach(S1, "v1").len());

    let res = encode_control(&json!({ "v": 1, "kind": "res", "id": "r1", "type": "session.attach", "ok": true, "body": { "mode": "live" } }));
    let snap = encode_binary(frame::BIN_SNAPSHOT_CHUNK, 0, S1, 2, 0, 0, &[0u8, 1, 2, 255]);
    let out = output(5, 3);
    let all = [res, snap, out].concat();
    // Split mid-header and mid-body: the channel still sees only whole frames.
    for piece in [&all[..3], &all[3..50], &all[50..]] {
        server.stream.write_all(piece).unwrap();
        server.stream.flush().unwrap();
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(rec.wait_bytes(all.len()), all, "bytes are relayed unchanged and in order");
    for msg in rec.quiet() {
        let Msg::Bytes(bytes) = msg else { panic!("unexpected closed") };
        assert!(frame::split_whole(&bytes).is_ok(), "each channel message holds whole frames");
    }
}

// ---- rule 5 ----

#[test]
fn rule_5_a_terminal_connection_out_of_credit_stops_reading() {
    let daemon = Daemon::start();
    let relay = daemon.relay_with_bound(1_000);
    let (opened, rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();

    let a = output(1, 700);
    server.stream.write_all(&a).unwrap();
    rec.wait_bytes(a.len());
    let b = output(2, 700);
    server.stream.write_all(&b).unwrap();
    rec.wait_bytes(a.len() + b.len()); // under the bound when read, so it is relayed
    let c = output(3, 10);
    server.stream.write_all(&c).unwrap();
    let held = rec.quiet();
    assert_eq!(held.len(), 2, "over the bound, the relay stops reading: {}", held.len());

    relay.credit(&workbench(), opened.conn_id, (a.len() + b.len()) as u64).unwrap();
    assert_eq!(rec.wait_bytes(a.len() + b.len() + c.len()), [a, b, c].concat());
    assert!(!rec.quiet().iter().any(|m| matches!(m, Msg::Closed(_))), "a terminal connection never closes for credit");
}

#[test]
fn rule_5_a_control_connection_out_of_credit_closes_with_buffer_full() {
    let daemon = Daemon::start();
    let relay = daemon.relay_with_bound(1_000);
    let (opened, rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();
    let small = encode_control(&json!({ "v": 1, "kind": "evt", "type": "daemon.state", "body": { "pad": "x".repeat(400) } }));
    server.stream.write_all(&small).unwrap();
    rec.wait_bytes(small.len());
    // Credit lets the next one through.
    relay.credit(&workbench(), opened.conn_id, small.len() as u64).unwrap();
    server.stream.write_all(&small).unwrap();
    rec.wait_bytes(2 * small.len());
    // Without credit, the third and fourth overrun the bound.
    server.stream.write_all(&[small.clone(), small.clone()].concat()).unwrap();
    assert_eq!(rec.wait_closed(), CLOSED_BUFFER_FULL);
    assert!(server.sees_eof());
    assert!(relay.open_ids().is_empty());
}

#[test]
fn rule_5_credit_cannot_be_prepaid() {
    let daemon = Daemon::start();
    let relay = daemon.relay_with_bound(1_000);
    let (opened, rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();
    relay.credit(&workbench(), opened.conn_id, 1_000_000).unwrap();
    let big = encode_control(&json!({ "v": 1, "kind": "evt", "type": "x", "body": { "pad": "x".repeat(1_200) } }));
    server.stream.write_all(&big).unwrap();
    assert_eq!(rec.wait_closed(), CLOSED_BUFFER_FULL);
}

// ---- rule 6 ----

#[test]
fn rule_6_a_lost_webview_or_window_closes_its_connections() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (_c, rec_c) = open(&relay, ConnKind::Control);
    let mut s_c = daemon.server();
    let (_t, rec_t) = open(&relay, ConnKind::Terminal);
    let mut s_t = daemon.server();
    let other_owner = Owner { webview: "queue".into(), window: "queue".into() };
    let rec_o = Arc::new(Rec::default());
    relay.open(other_owner, ConnKind::Control, rec_o).unwrap();
    let mut s_o = daemon.server();

    assert_eq!(relay.close_webview("workbench"), 2);
    assert!(s_c.sees_eof() && s_t.sees_eof(), "kairosd sees both connections close");
    assert!(s_o.silent(), "another webview's connection stays open");
    assert!(rec_c.quiet().is_empty() && rec_t.quiet().is_empty(), "nothing is sent to a lost webview");

    assert_eq!(relay.close_window("queue"), 1);
    assert!(s_o.sees_eof());
    assert!(relay.open_ids().is_empty());
}

// ---- rule 7 ----

#[test]
fn rule_7_daemon_loss_is_reported_as_the_last_message() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (_opened, rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    let out = output(1, 5);
    server.stream.write_all(&out).unwrap();
    drop(server);
    assert_eq!(rec.wait_closed(), CLOSED_DAEMON_LOST);
    assert_eq!(rec.bytes(), out);
    assert!(relay.open_ids().is_empty());
}

#[test]
fn rule_7_a_broken_inbound_frame_closes_with_error() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (_opened, rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();
    server.stream.write_all(&[0, 0, 0, 1, 9, 0, 0, 0, 0]).unwrap();
    assert_eq!(rec.wait_closed(), CLOSED_ERROR);
    assert!(server.sees_eof());
}

#[test]
fn rule_7_a_new_control_connection_closes_the_old_one_with_limit() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (first, rec1) = open(&relay, ConnKind::Control);
    let mut s1 = daemon.server();
    let (second, _rec2) = open(&relay, ConnKind::Control);
    let mut s2 = daemon.server();
    assert_eq!(rec1.wait_closed(), CLOSED_LIMIT);
    assert!(s1.sees_eof());
    assert!(s2.silent());
    assert_eq!(relay.open_ids(), vec![second.conn_id]);
    assert_eq!(relay.send(&workbench(), first.conn_id, req("project.list", json!({}))).unwrap_err().code(), E_DAEMON_UNAVAILABLE);
}

#[test]
fn ksp_close_closes_without_a_closed_message() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    relay.close(&workbench(), opened.conn_id).unwrap();
    assert!(server.sees_eof());
    assert!(rec.quiet().is_empty());
    relay.close(&workbench(), opened.conn_id).unwrap(); // idempotent
}

// ---- rule 8 ----

#[test]
fn rule_8_a_terminal_connection_is_bound_to_its_first_attach() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, _rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    let id = opened.conn_id;

    let early = encode_binary(BIN_INPUT, 0, S1, 2, 1, 1, b"x");
    assert_eq!(relay.send(&workbench(), id, early.clone()).unwrap_err().code(), E_IPC_DENIED, "input before attach");

    relay.send(&workbench(), id, attach(S1, "v1")).unwrap();
    assert_eq!(server.expect(attach(S1, "v1").len()), attach(S1, "v1"));
    assert_eq!(relay.binding(id).unwrap().0.view_id, "v1");

    relay.send(&workbench(), id, early.clone()).unwrap();
    assert_eq!(server.expect(early.len()), early);
    let ack = encode_control(
        &json!({ "v": 1, "kind": "evt", "type": "terminal.ack", "body": { "session_id": S1, "runtime_epoch": 2, "view_id": "v1", "through_seq": 4 } }),
    );
    relay.send(&workbench(), id, ack.clone()).unwrap();
    assert_eq!(server.expect(ack.len()), ack);

    for refused in [
        attach(S2, "v1"),
        attach(S1, "v2"),
        encode_binary(BIN_INPUT, 0, S2, 2, 2, 1, b"x"),
        encode_binary(BIN_INPUT, 0, S1, 3, 2, 1, b"x"),
        req("lease.acquire", json!({ "session_id": S1, "runtime_epoch": 2, "view_id": "v2", "takeover": true })),
    ] {
        assert_eq!(relay.send(&workbench(), id, refused).unwrap_err().code(), E_IPC_DENIED);
    }
    assert!(server.silent());
}

#[test]
fn input_order_is_kept_across_many_sends() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, _rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    relay.send(&workbench(), opened.conn_id, attach(S1, "v1")).unwrap();
    let mut expected = attach(S1, "v1");
    for seq in 1..=200u64 {
        let frame = encode_binary(BIN_INPUT, 0, S1, 2, seq, 1, format!("{seq};").as_bytes());
        relay.send(&workbench(), opened.conn_id, frame.clone()).unwrap();
        expected.extend_from_slice(&frame);
    }
    assert_eq!(server.expect(expected.len()), expected);
}

// ---- the real kairosd ----

/// A UUIDv7-shaped `command_id` (M4 section 7.2) from the clock and a counter.
fn command_id() -> String {
    static N: AtomicUsize = AtomicUsize::new(0);
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let n = (N.fetch_add(1, Ordering::SeqCst) as u64) ^ u64::from(std::process::id());
    format!("{:08x}-{:04x}-7{:03x}-8{:03x}-{:012x}", ms >> 16, ms & 0xffff, n & 0xfff, (n >> 12) & 0xfff, n.wrapping_mul(0x9e37_79b9) & 0xffff_ffff_ffff)
}

/// Splits relayed bytes into frames, as the webview client does.
fn frames_of(bytes: &[u8]) -> Vec<(u8, Vec<u8>)> {
    frame::split_whole(bytes).unwrap().into_iter().map(|f| (f.frame_type, f.body)).collect()
}

fn wait_response(rec: &Rec, id: &str) -> Value {
    let msgs = rec.wait_until(|msgs| {
        let bytes: Vec<u8> = msgs.iter().filter_map(|m| if let Msg::Bytes(b) = m { Some(b.clone()) } else { None }).collect::<Vec<_>>().concat();
        frames_of(&bytes)
            .iter()
            .any(|(t, body)| *t == FRAME_CONTROL && serde_json::from_slice::<Value>(body).is_ok_and(|v| v["kind"] == "res" && v["id"] == id))
    });
    let bytes: Vec<u8> = msgs.iter().filter_map(|m| if let Msg::Bytes(b) = m { Some(b.clone()) } else { None }).collect::<Vec<_>>().concat();
    frames_of(&bytes)
        .into_iter()
        .filter(|(t, _)| *t == FRAME_CONTROL)
        .map(|(_, body)| serde_json::from_slice::<Value>(&body).unwrap())
        .find(|v| v["kind"] == "res" && v["id"] == id)
        .unwrap()
}

fn request(id: &str, ty: &str, body: Value) -> Vec<u8> {
    encode_control(&json!({ "v": 1, "kind": "req", "id": id, "type": ty, "body": body }))
}

/// The tonight-critical path through the relay against a real kairosd:
/// control `project.list` and `session.create`, then a terminal connection
/// that attaches, takes the lease, types, and sees its echo as raw output
/// frames. Run with KAIROS_SUPPORT naming a throwaway kairosd's support folder.
#[test]
#[ignore = "needs a real kairosd answering for KAIROS_SUPPORT (throwaway; it creates and terminates one /bin/cat session)"]
fn real_kairosd_control_and_terminal_through_the_relay() {
    assert!(std::env::var_os("KAIROS_SUPPORT").is_some(), "set KAIROS_SUPPORT to a throwaway kairosd");
    let relay = Arc::new(Relay::new(Box::new(support::endpoint)));
    let token = support::read_token(&support::endpoint()).unwrap();

    // Control connection.
    let (control, ctl) = open(&relay, ConnKind::Control);
    assert_eq!(control.hello["daemon_state"], "ready", "{}", control.hello);
    assert!(control.hello["capabilities"].as_array().unwrap().contains(&json!("event.push")));
    relay.send(&workbench(), control.conn_id, request("p1", "project.list", json!({ "cursor": null, "limit": 50 }))).unwrap();
    let projects = wait_response(&ctl, "p1");
    assert_eq!(projects["ok"], true, "{projects}");
    let create = json!({
        "command_id": command_id(), "argv": ["/bin/cat"], "cwd": "/tmp", "env": { "PATH": "/usr/bin:/bin" },
        "cols": 80, "rows": 24, "task_id": "kai-080-relay", "agent_id": "kai-080-relay", "resume_argv": null,
    });
    relay.send(&workbench(), control.conn_id, request("c1", "session.create", create)).unwrap();
    let created = wait_response(&ctl, "c1");
    assert_eq!(created["ok"], true, "{created}");
    let session_id = created["body"]["session_id"].as_str().unwrap().to_string();
    let epoch = created["body"]["runtime_epoch"].as_u64().unwrap();
    let key = json!({ "session_id": session_id, "runtime_epoch": epoch });

    // Terminal connection: one view, bound by its first attach (rule 8).
    let (terminal, term) = open(&relay, ConnKind::Terminal);
    assert!(terminal.hello["capabilities"].as_array().unwrap().contains(&json!("terminal.stream")));
    let attach = with_fields(&key, json!({ "after_seq": null, "view_id": "kai-080-view" }));
    relay.send(&workbench(), terminal.conn_id, request("a1", "session.attach", attach)).unwrap();
    let attached = wait_response(&term, "a1");
    assert_eq!(attached["ok"], true, "{attached}");
    let lease = with_fields(&key, json!({ "view_id": "kai-080-view", "takeover": false }));
    relay.send(&workbench(), terminal.conn_id, request("l1", "lease.acquire", lease)).unwrap();
    let leased = wait_response(&term, "l1");
    assert_eq!(leased["ok"], true, "{leased}");
    let lease_gen = leased["body"]["lease_gen"].as_u64().unwrap() as u32;

    // Another view's frame on this connection is refused (rule 8).
    let other = with_fields(&key, json!({ "view_id": "someone-else", "takeover": true }));
    assert_eq!(relay.send(&workbench(), terminal.conn_id, request("l2", "lease.acquire", other)).unwrap_err().code(), E_IPC_DENIED);

    // Type, and see the echo come back as raw binary output frames (rule 4).
    let marker = b"kai080-relay-echo\n";
    relay.send(&workbench(), terminal.conn_id, encode_binary(BIN_INPUT, 0, &session_id, epoch as u32, 1, lease_gen, marker)).unwrap();
    let echoed = term.wait_until(|msgs| {
        let bytes: Vec<u8> = msgs.iter().filter_map(|m| if let Msg::Bytes(b) = m { Some(b.clone()) } else { None }).collect::<Vec<_>>().concat();
        let out: Vec<u8> =
            frames_of(&bytes).into_iter().filter(|(t, _)| *t == frame::FRAME_BINARY).flat_map(|(_, body)| body[frame::BIN_HEADER..].to_vec()).collect();
        contains(&out, b"kai080-relay-echo")
    });
    let relayed: Vec<u8> = echoed.iter().filter_map(|m| if let Msg::Bytes(b) = m { Some(b.clone()) } else { None }).collect::<Vec<_>>().concat();
    assert!(!contains(&relayed, token.as_bytes()) && !contains(&ctl.bytes(), token.as_bytes()), "the token never reaches the channel");
    let last_seq = frames_of(&relayed)
        .into_iter()
        .filter(|(t, body)| *t == frame::FRAME_BINARY && body[0] == BIN_OUTPUT)
        .map(|(_, body)| frame::parse_binary(&body).unwrap().position)
        .max()
        .unwrap();
    let ack = encode_control(&json!({ "v": 1, "kind": "evt", "type": "terminal.ack",
        "body": with_fields(&key, json!({ "view_id": "kai-080-view", "through_seq": last_seq })) }));
    relay.send(&workbench(), terminal.conn_id, ack).unwrap();
    relay.credit(&workbench(), terminal.conn_id, relayed.len() as u64).unwrap();

    // Clean up: close the view, terminate the session on the control connection.
    relay.close(&workbench(), terminal.conn_id).unwrap();
    let terminate = with_fields(&key, json!({ "command_id": command_id(), "grace_ms": 1000 }));
    relay.send(&workbench(), control.conn_id, request("t1", "session.terminate", terminate)).unwrap();
    let terminated = wait_response(&ctl, "t1");
    assert_eq!(terminated["ok"], true, "{terminated}");
    relay.close(&workbench(), control.conn_id).unwrap();
    eprintln!(
        "real kairosd: daemon_epoch {} session {session_id} epoch {epoch} lease_gen {lease_gen} echo through seq {last_seq}; relayed {} terminal bytes",
        control.hello["daemon_epoch"],
        relayed.len()
    );
}

fn with_fields(base: &Value, extra: Value) -> Value {
    let mut out = base.clone();
    for (k, v) in extra.as_object().unwrap() {
        out[k] = v.clone();
    }
    out
}

// ---- handshake edges ----

/// A stub that reads the hello and then runs `reply` on the raw stream.
fn raw_daemon(reply: impl Fn(&mut UnixStream) + Send + 'static) -> (Daemon, Arc<Relay>) {
    let dir = std::env::temp_dir().join(format!("kr{}-{}", std::process::id(), NEXT_DIR.fetch_add(1, Ordering::SeqCst)));
    std::fs::create_dir_all(dir.join("run")).unwrap();
    std::fs::write(dir.join("run/ksp.token"), TOKEN).unwrap();
    let listener = UnixListener::bind(dir.join("run/ksp.sock")).unwrap();
    std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let _ = read_frame(&mut stream);
            reply(&mut stream);
            std::thread::sleep(Duration::from_secs(4));
        }
    });
    let (_tx, accepted) = mpsc::channel();
    let daemon = Daemon { dir, accepted };
    let relay = daemon.relay();
    (daemon, relay)
}

#[test]
fn hello_without_a_reply_times_out_as_unavailable() {
    let (_daemon, relay) = raw_daemon(|_| {});
    let started = Instant::now();
    let err = relay.open(workbench(), ConnKind::Control, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), E_DAEMON_UNAVAILABLE);
    assert!(started.elapsed() >= HELLO_TIMEOUT && started.elapsed() < HELLO_TIMEOUT * 2, "{:?}", started.elapsed());
    assert!(relay.open_ids().is_empty());
}

#[test]
fn connection_error_during_hello_passes_through() {
    let (_daemon, relay) = raw_daemon(|s| {
        let err = json!({ "v": 1, "kind": "evt", "type": "connection.error", "body": { "code": "E_FRAME", "message": "m", "retryable": false } });
        s.write_all(&encode_control(&err)).unwrap();
    });
    let err = relay.open(workbench(), ConnKind::Terminal, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), "E_FRAME");
}

#[test]
fn a_frame_split_across_the_hello_reply_is_relayed_whole() {
    let event = encode_control(&json!({ "v": 1, "kind": "evt", "type": "daemon.state", "body": { "state": "ready", "daemon_epoch": 7 } }));
    let tail = event.clone();
    let (_daemon, relay) = raw_daemon(move |s| {
        let reply = json!({ "v": 1, "kind": "res", "id": "relay-hello", "type": "hello", "ok": true, "body": hello_body("event.push") });
        // The reply plus the first 5 bytes of the event in one write, the rest later.
        s.write_all(&[encode_control(&reply), tail[..5].to_vec()].concat()).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        s.write_all(&tail[5..]).unwrap();
    });
    let rec = Arc::new(Rec::default());
    relay.open(workbench(), ConnKind::Control, rec.clone()).unwrap();
    assert_eq!(rec.wait_bytes(event.len()), event);
}

#[test]
fn a_write_queue_kairosd_never_drains_closes_with_limit() {
    // kairosd stops reading after hello; the socket buffer fills, then the queue.
    let (_daemon, relay) = raw_daemon(|s| {
        let reply = json!({ "v": 1, "kind": "res", "id": "relay-hello", "type": "hello", "ok": true, "body": hello_body("event.push") });
        s.write_all(&encode_control(&reply)).unwrap();
    });
    let rec = Arc::new(Rec::default());
    let opened = relay.open(workbench(), ConnKind::Control, rec.clone()).unwrap();
    let big = req("project.list", json!({ "cursor": null, "limit": 1, "pad": "x".repeat(200_000) }));
    let mut refused = None;
    for _ in 0..200 {
        if let Err(e) = relay.send(&workbench(), opened.conn_id, big.clone()) {
            refused = Some(e);
            break;
        }
    }
    assert_eq!(refused.expect("the queue bound was reached").code(), E_DAEMON_UNAVAILABLE);
    assert_eq!(rec.wait_closed(), CLOSED_LIMIT);
}

// ---- review fixes (KAI-080 relay review, Kimi K3) ----

/// Finding 1: one deadline covers the whole hello exchange. A peer that sends
/// one byte a second (each read well inside HELLO_TIMEOUT) used to hold
/// `ksp_open` open for as long as it kept trickling.
#[test]
fn a_daemon_that_trickles_bytes_cannot_hold_hello_past_the_deadline() {
    let (_daemon, relay) = raw_daemon(|s| {
        // A frame header promising a body that never completes, one byte a second for 10 s.
        for byte in [0u8, 0, 1, 0, 1, 0, 0, 0, b'{', b'"'] {
            if s.write_all(&[byte]).is_err() {
                return;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
    });
    let started = Instant::now();
    let err = relay.open(workbench(), ConnKind::Terminal, Arc::new(Rec::default())).unwrap_err();
    let took = started.elapsed();
    assert_eq!(err.code(), E_DAEMON_UNAVAILABLE, "{err:?}");
    assert!(took >= HELLO_TIMEOUT && took < HELLO_TIMEOUT * 2, "the deadline is total, not per read: {took:?}");
    assert!(relay.open_ids().is_empty());
}

/// Finding 3: a reply with the hello id but another type is not a handshake.
#[test]
fn a_hello_reply_of_another_type_fails_open() {
    let (_daemon, relay) = raw_daemon(|s| {
        let reply = json!({ "v": 1, "kind": "res", "id": "relay-hello", "type": "project.list", "ok": true, "body": { "items": [] } });
        s.write_all(&encode_control(&reply)).unwrap();
    });
    let started = Instant::now();
    let err = relay.open(workbench(), ConnKind::Control, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), E_DAEMON_UNAVAILABLE, "{err:?}");
    assert!(started.elapsed() < HELLO_TIMEOUT, "refused at once, not by the deadline");
    assert!(relay.open_ids().is_empty());
}

/// Finding 4: when a socket clone or a thread start fails, `open` registers
/// nothing, closes the new socket, and leaves the old control connection be.
#[test]
fn a_failed_open_registers_nothing_and_keeps_the_old_control_connection() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (first, rec1) = open(&relay, ConnKind::Control);
    let mut s1 = daemon.server();
    for point in ["clone", "spawn-writer", "spawn-reader"] {
        FAULT.with(|f| f.set(Some(point)));
        let rec = Arc::new(Rec::default());
        let result = relay.open(workbench(), ConnKind::Control, rec.clone());
        FAULT.with(|f| f.set(None));
        assert_eq!(result.unwrap_err().code(), E_DAEMON_UNAVAILABLE, "{point}");
        assert!(daemon.server().sees_eof(), "{point}: the new socket closes");
        assert_eq!(relay.registered(), 1, "{point}: no connection is left registered");
        assert_eq!(relay.open_ids(), vec![first.conn_id], "{point}");
        assert!(rec.quiet().is_empty(), "{point}: no closed message for an id the webview never got");
    }
    assert!(rec1.quiet().is_empty(), "the old control connection was not replaced");
    let list = req("project.list", json!({}));
    relay.send(&workbench(), first.conn_id, list.clone()).unwrap();
    assert_eq!(s1.expect(list.len()), list);
}

fn attach_as(id: &str, session: &str, epoch: u64, view: &str) -> Vec<u8> {
    let body = json!({ "session_id": session, "runtime_epoch": epoch, "after_seq": null, "view_id": view });
    encode_control(&json!({ "v": 1, "kind": "req", "id": id, "type": "session.attach", "body": body }))
}

fn attach_answer(id: &str, ok: bool) -> Vec<u8> {
    encode_control(&if ok {
        json!({ "v": 1, "kind": "res", "id": id, "type": "session.attach", "ok": true, "body": { "mode": "live" } })
    } else {
        json!({ "v": 1, "kind": "res", "id": id, "type": "session.attach", "ok": false,
                "error": { "code": "E_STALE_EPOCH", "message": "stale runtime_epoch", "retryable": false } })
    })
}

/// Finding 5: the binding holds only once kairosd accepts the attach. A
/// refused attach (a stale epoch) unbinds, so a corrected re-attach on the
/// same connection passes instead of failing E_IPC_DENIED.
#[test]
fn rule_8_a_refused_attach_unbinds_and_an_accepted_one_confirms() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let (opened, rec) = open(&relay, ConnKind::Terminal);
    let mut server = daemon.server();
    let id = opened.conn_id;

    let stale = attach_as("a1", S1, 2, "v1");
    relay.send(&workbench(), id, stale.clone()).unwrap();
    assert_eq!(server.expect(stale.len()), stale);
    // The renderer pipelines frames behind its attach; they are checked against it.
    let early = encode_binary(BIN_INPUT, 0, S1, 2, 1, 1, b"x");
    relay.send(&workbench(), id, early.clone()).unwrap();
    assert_eq!(server.expect(early.len()), early);
    assert_eq!(relay.send(&workbench(), id, encode_binary(BIN_INPUT, 0, S1, 3, 2, 1, b"x")).unwrap_err().code(), E_IPC_DENIED);
    assert_eq!(relay.binding(id).map(|(_, confirmed)| confirmed), Some(false), "provisional until kairosd answers");

    let refused = attach_answer("a1", false);
    server.stream.write_all(&refused).unwrap();
    assert_eq!(rec.wait_bytes(refused.len()), refused, "the refusal is relayed unchanged");
    assert!(relay.binding(id).is_none(), "a refused attach leaves the connection unbound");

    let fresh = attach_as("a2", S1, 3, "v1");
    relay.send(&workbench(), id, fresh.clone()).unwrap();
    assert_eq!(server.expect(fresh.len()), fresh);
    let accepted = attach_answer("a2", true);
    server.stream.write_all(&accepted).unwrap();
    rec.wait_bytes(refused.len() + accepted.len());
    let (binding, confirmed) = relay.binding(id).unwrap();
    assert!(confirmed);
    assert_eq!((binding.session_id.as_str(), binding.runtime_epoch, binding.view_id.as_str()), (S1, 3, "v1"));

    // Confirmed, the binding holds: the old epoch and another session are refused.
    for refused in [attach_as("a3", S1, 2, "v1"), attach_as("a4", S2, 3, "v1"), encode_binary(BIN_INPUT, 0, S1, 2, 3, 1, b"x")] {
        assert_eq!(relay.send(&workbench(), id, refused).unwrap_err().code(), E_IPC_DENIED);
    }
    assert!(server.silent());
}

/// Finding 6: the per-webview terminal cap. The default is 64; the test lowers
/// it so it needs a handful of sockets rather than 64.
#[test]
fn a_webview_holds_at_most_its_terminal_cap() {
    let daemon = Daemon::start();
    assert_eq!(daemon.bare_relay(CREDIT_BOUND).max_terminals, 64, "M4 max_connections");
    let relay = Arc::new(daemon.bare_relay(CREDIT_BOUND).with_max_terminals(3));
    let held: Vec<(Opened, Arc<Rec>)> = (0..3).map(|_| open(&relay, ConnKind::Terminal)).collect();
    let servers: Vec<Server> = (0..3).map(|_| daemon.server()).collect();

    let err = relay.open(workbench(), ConnKind::Terminal, Arc::new(Rec::default())).unwrap_err();
    assert_eq!(err.code(), E_IPC_DENIED);
    assert!(err.0["message"].as_str().unwrap().contains("at most 3"), "{err:?}");
    assert!(daemon.accepted.recv_timeout(Duration::from_millis(300)).is_err(), "over the cap, nothing connects");

    // The cap is per webview and counts only terminal connections.
    let (_control, _) = open(&relay, ConnKind::Control);
    let other = Owner { webview: "preview".into(), window: "workbench".into() };
    relay.open(other, ConnKind::Terminal, Arc::new(Rec::default())).unwrap();
    // Closing one frees a place.
    relay.close(&workbench(), held[0].0.conn_id).unwrap();
    open(&relay, ConnKind::Terminal);
    assert_eq!(relay.open_ids().len(), 5);
    drop(servers);
}

// ---- KAI-119 (outline 3.4): the compact queue window's read-only relay ----

fn queue_window() -> Owner {
    Owner { webview: "queue".into(), window: "queue".into() }
}

#[test]
fn the_compact_queue_window_reads_and_subscribes_but_never_mutates_or_opens_a_terminal() {
    let daemon = Daemon::start();
    let relay = daemon.relay();
    let rec = Arc::new(Rec::default());
    let refused = relay.open(queue_window(), ConnKind::Terminal, rec.clone()).unwrap_err();
    assert_eq!(refused.code(), E_IPC_DENIED, "no terminal connection for the queue window");
    let opened = relay.open(queue_window(), ConnKind::Control, rec).unwrap();
    let mut server = daemon.server();

    let reads = [req("project.list", json!({})), req("task.list", json!({})), req("event.subscribe", json!({}))].concat();
    relay.send(&queue_window(), opened.conn_id, reads.clone()).unwrap();
    assert_eq!(server.expect(reads.len()), reads);

    for refused in ["task.update", "task.create", "session.create", "session.terminate", "attention.set", "file.read", "file.save", "settings.update"] {
        let err = relay.send(&queue_window(), opened.conn_id, req(refused, json!({ "op": "acknowledge" }))).unwrap_err();
        assert_eq!(err.code(), E_IPC_DENIED, "{refused}");
    }
    assert!(server.silent(), "no refused byte reached the socket");
    // The workbench's own control connection keeps the full allowlist.
    let (workbench_conn, _rec) = open(&relay, ConnKind::Control);
    let mut server = daemon.server();
    let update = req("task.update", json!({}));
    relay.send(&workbench(), workbench_conn.conn_id, update.clone()).unwrap();
    assert_eq!(server.expect(update.len()), update);
}
