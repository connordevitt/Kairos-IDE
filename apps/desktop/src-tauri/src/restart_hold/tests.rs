use std::cell::RefCell;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::*;

#[test]
fn an_ordinary_quit_never_holds() {
    let now = Instant::now();
    assert_eq!(decide(None, now, None, false), Decision::QuitNow);
}

#[test]
fn a_power_off_notification_holds_the_next_quit_as_a_restart() {
    let now = Instant::now();
    let seen = now.checked_sub(Duration::from_secs(1)).unwrap();
    assert_eq!(decide(Some(seen), now, None, false), Decision::Hold(Reason::Restart));
}

#[test]
fn a_stale_power_off_notification_no_longer_holds() {
    // Another app refused the restart; minutes later the user quits Kairos.
    let now = Instant::now();
    let seen = now.checked_sub(POWER_OFF_WINDOW + Duration::from_secs(1)).unwrap();
    assert_eq!(decide(Some(seen), now, None, false), Decision::QuitNow);
}

#[test]
fn the_quit_event_reason_holds_and_names_the_reason() {
    let now = Instant::now();
    assert_eq!(decide(None, now, Some(Reason::Logout), false), Decision::Hold(Reason::Logout));
    assert_eq!(decide(Some(now), now, Some(Reason::Shutdown), false), Decision::Hold(Reason::Shutdown));
}

#[test]
fn a_second_quit_during_a_hold_waits_for_the_same_hold() {
    let now = Instant::now();
    assert_eq!(decide(Some(now), now, None, true), Decision::AlreadyHolding);
    assert_eq!(decide(None, now, None, true), Decision::AlreadyHolding);
}

#[test]
fn quit_reason_codes_map_to_reasons() {
    let code = |four: &[u8; 4]| u32::from_be_bytes(*four);
    assert_eq!(reason_from_quit_code(code(b"rest")), Some(Reason::Restart));
    assert_eq!(reason_from_quit_code(code(b"rrst")), Some(Reason::Restart));
    assert_eq!(reason_from_quit_code(code(b"shut")), Some(Reason::Shutdown));
    assert_eq!(reason_from_quit_code(code(b"rsdn")), Some(Reason::Shutdown));
    assert_eq!(reason_from_quit_code(code(b"logo")), Some(Reason::Logout));
    assert_eq!(reason_from_quit_code(code(b"rlgo")), Some(Reason::Logout));
    assert_eq!(reason_from_quit_code(code(b"quit")), None);
    assert_eq!(KEY_AE_QUIT_REASON, 0x7768_793f);
}

#[test]
fn the_window_names_the_agent_count() {
    assert_eq!(hold_message(Some(3), Reason::Restart), "Closing 3 agents safely before restart");
    assert_eq!(hold_message(Some(1), Reason::Restart), "Closing 1 agent safely before restart");
    assert_eq!(hold_message(None, Reason::Logout), "Closing agents safely before logging out");
    assert_eq!(hold_message(Some(0), Reason::Shutdown), "No agents to close; finishing up before shutdown");
}

#[test]
fn the_suspend_deadline_fits_inside_the_hold_cap() {
    assert_eq!(suspend_deadline_ms(HOLD_CAP), SUSPEND_DEADLINE_MS);
    assert_eq!(suspend_deadline_ms(Duration::from_millis(6_000)), 5_000);
    assert_eq!(suspend_deadline_ms(Duration::from_millis(200)), 1_000, "never below lane 2's minimum");
    assert!(HOLD_CAP >= Duration::from_millis(SUSPEND_DEADLINE_MS) + ksp::HELLO_TIMEOUT);
    assert!(HOLD_CAP <= Duration::from_secs(15), "a restart is held at most about 10 s plus the handshake");
}

#[test]
fn command_ids_are_canonical_uuid_v7() {
    let id = uuid_v7();
    assert!(ksp::frame::is_uuid(&id), "{id}");
    assert_eq!(&id[14..15], "7");
    assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"), "{id}");
    assert_ne!(uuid_v7(), id);
}

struct Fake {
    live: Result<usize, RelayError>,
    suspend: Result<Value, RelayError>,
    calls: RefCell<Vec<String>>,
}

impl Kairosd for &Fake {
    fn live_sessions(&mut self, deadline: Instant) -> Result<usize, RelayError> {
        assert!(deadline > Instant::now());
        self.calls.borrow_mut().push("session.list".into());
        self.live.clone()
    }
    fn suspend(&mut self, reason: Reason, deadline_ms: u64, deadline: Instant) -> Result<Value, RelayError> {
        assert!((1_000..=15_000).contains(&deadline_ms));
        assert!(deadline <= Instant::now() + HOLD_CAP);
        self.calls.borrow_mut().push(format!("session.suspend_for_restart {} {deadline_ms}", reason.as_str()));
        self.suspend.clone()
    }
}

#[test]
fn a_hold_counts_shows_then_suspends() {
    let fake = Fake { live: Ok(4), suspend: Ok(json!({ "suspended": 4, "forced": 0, "already_ended": 0 })), calls: RefCell::default() };
    let mut shown = Vec::new();
    let outcome = run(|| Ok(&fake), Reason::Restart, Instant::now(), |n| shown.push(n));
    assert_eq!(shown, vec![Some(4)]);
    assert_eq!(*fake.calls.borrow(), vec!["session.list".to_string(), "session.suspend_for_restart restart 10000".to_string()]);
    assert_eq!(outcome.agents, Some(4));
    assert_eq!(outcome.result, Ok(json!({ "suspended": 4, "forced": 0, "already_ended": 0 })));
    let line = outcome.to_json();
    assert_eq!(line["event"], "hold");
    assert_eq!(line["reason"], "restart");
    assert_eq!(line["result"]["suspended"], 4);
}

#[test]
fn a_failed_count_still_suspends() {
    let fake = Fake { live: Err(RelayError::unavailable("x")), suspend: Ok(json!({})), calls: RefCell::default() };
    let mut shown = Vec::new();
    let outcome = run(|| Ok(&fake), Reason::Logout, Instant::now(), |n| shown.push(n));
    assert_eq!(shown, vec![None]);
    assert_eq!(fake.calls.borrow().len(), 2);
    assert!(outcome.result.is_ok());
}

#[test]
fn kairosd_down_ends_the_hold_at_once() {
    let started = Instant::now();
    let outcome = run::<&Fake>(|| Err(RelayError::unavailable("cannot connect")), Reason::Restart, started, |_| panic!("nothing to show"));
    assert_eq!(outcome.result.unwrap_err()["code"], "E_DAEMON_UNAVAILABLE");
    assert!(outcome.elapsed_ms < 1_000);
}

#[test]
fn a_suspend_error_is_logged_and_the_hold_still_ends() {
    let fake = Fake { live: Ok(2), suspend: Err(RelayError::new("E_UNKNOWN_TYPE", "no such command")), calls: RefCell::default() };
    let outcome = run(|| Ok(&fake), Reason::Shutdown, Instant::now(), |_| {});
    assert_eq!(outcome.to_json()["error"]["code"], "E_UNKNOWN_TYPE");
}

/// The real client against a socket that accepts and then says nothing: the
/// hold gives up by its deadline instead of waiting on kairosd.
#[cfg(unix)]
#[test]
fn a_silent_kairosd_cannot_hold_past_the_deadline() {
    let (dir, endpoint, listener) = fake_endpoint();
    let hold = std::thread::spawn(move || {
        let _peer = listener.accept().unwrap();
        std::thread::sleep(Duration::from_secs(4));
    });
    let started = Instant::now();
    let error = connect(&endpoint).err().expect("no hello reply");
    assert_eq!(error.code(), "E_DAEMON_UNAVAILABLE");
    assert!(started.elapsed() < Duration::from_secs(3), "hello gave up by HELLO_TIMEOUT");
    hold.join().unwrap();
    let _ = std::fs::remove_dir_all(dir);
}

/// A support folder with a token and a listening socket. The path stays short:
/// a Unix socket path is at most 104 bytes on macOS.
#[cfg(unix)]
fn fake_endpoint() -> (std::path::PathBuf, Endpoint, std::os::unix::net::UnixListener) {
    let dir = std::path::PathBuf::from("/tmp").join(format!("kh-{}", &uuid_v7()[24..]));
    std::fs::create_dir_all(dir.join("run")).unwrap();
    let socket = dir.join("k.sock");
    let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
    std::fs::write(dir.join("run").join("ksp.token"), "t").unwrap();
    let endpoint = crate::lifecycle::support::resolve_endpoint(
        std::env::consts::OS,
        |name| match name {
            "KAIROS_SUPPORT" => Some(dir.clone().into_os_string()),
            "KAIROS_KSP_SOCKET" => Some(socket.clone().into_os_string()),
            _ => None,
        },
        dir.clone(),
    );
    (dir, endpoint, listener)
}

/// The real client against a scripted kairosd: hello, two session.list pages
/// with an event in between, then the suspend, each answered by request id.
#[cfg(unix)]
#[test]
fn the_client_counts_every_page_then_suspends() {
    use crate::ksp::frame;
    use std::io::{Read, Write};
    let (dir, endpoint, listener) = fake_endpoint();
    let server = std::thread::spawn(move || {
        let (mut peer, _) = listener.accept().unwrap();
        let mut splitter = frame::FrameSplitter::default();
        let mut seen = Vec::new();
        let mut buf = vec![0u8; 65536];
        while seen.len() < 4 {
            let n = peer.read(&mut buf).unwrap();
            assert!(n > 0, "the client hung up after {seen:?}");
            let (whole, frames) = splitter.push(&buf[..n]).unwrap();
            for (_, range) in frames {
                let message = frame::parse_control_body(&whole[range]).unwrap();
                let id = message["id"].clone();
                let kind = message["type"].as_str().unwrap().to_string();
                let body = message["body"].clone();
                let reply = |body: Value| frame::encode_control(&json!({ "v": 1, "kind": "res", "id": id, "type": kind, "ok": true, "body": body }));
                let out = match (kind.as_str(), body.get("cursor")) {
                    ("hello", _) => reply(json!({ "protocol": { "major": 1, "minor": 0 } })),
                    ("session.list", None) => {
                        assert_eq!(body["states"], json!(["starting", "running"]));
                        let mut bytes = frame::encode_control(&json!({ "v": 1, "kind": "evt", "type": "event", "body": {} }));
                        bytes.extend(reply(json!({ "sessions": [{}, {}], "next_cursor": "c2" })));
                        bytes
                    }
                    ("session.list", Some(_)) => reply(json!({ "sessions": [{}], "next_cursor": null })),
                    ("session.suspend_for_restart", _) => {
                        assert_eq!(body["reason"], "logout");
                        assert_eq!(body["deadline_ms"], 10_000);
                        assert!(frame::is_uuid(body["command_id"].as_str().unwrap()));
                        reply(json!({ "suspended": 3, "forced": 0, "already_ended": 0 }))
                    }
                    other => panic!("unexpected {other:?}"),
                };
                peer.write_all(&out).unwrap();
                seen.push(kind);
            }
        }
        seen
    });
    let mut shown = Vec::new();
    let outcome = run(|| connect(&endpoint), Reason::Logout, Instant::now(), |n| shown.push(n));
    assert_eq!(shown, vec![Some(3)]);
    assert_eq!(outcome.result, Ok(json!({ "suspended": 3, "forced": 0, "already_ended": 0 })));
    assert_eq!(server.join().unwrap(), vec!["hello", "session.list", "session.list", "session.suspend_for_restart"]);
    let _ = std::fs::remove_dir_all(dir);
}
