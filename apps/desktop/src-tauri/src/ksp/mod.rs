// The Rust core's KSP relay (M13 section 9.3). It owns every socket to
// kairosd, sends `hello` with the token itself (rule 1), checks every outgoing
// frame (rules 2 and 8, in `policy`), relays inbound frames unchanged as raw
// bytes (rule 4), bounds what it relays by client credit (rule 5), closes a
// lost webview's connections (rule 6), and reports each closure (rule 7).
// Rule 3, the caller check, runs in `commands.rs` before any call reaches here.
//
// Threads: each connection has one reader thread (socket -> channel) and one
// writer thread (queue -> socket). `send` only checks and enqueues, so the
// command that calls it never blocks on the socket and frames keep their order.
pub mod frame;
/// The named-pipe stream, shared with kairos-pty as source: it uses std only.
#[cfg(windows)]
#[path = "../../../../../services/kairos-pty/rust/src/pipe_windows.rs"]
pub mod pipe;
pub mod policy;

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Value, json};

use crate::lifecycle::support::{self, Endpoint};
use frame::FRAME_CONTROL;
use policy::{ConnKind, Policy};

#[cfg(windows)]
use pipe::PipeStream as Stream;
#[cfg(unix)]
use std::os::unix::net::UnixStream as Stream;

pub const E_IPC_DENIED: &str = "E_IPC_DENIED";
pub const E_IPC_SENDER: &str = "E_IPC_SENDER";
pub const E_DAEMON_UNAVAILABLE: &str = "E_DAEMON_UNAVAILABLE";

/// Rule 5's credit bound: relayed bytes the client has not yet credited back.
/// Provisional until outline 0.7 sets and instruments it under the limits
/// policy. Twice the host ring (`ring_bytes`, 2 MiB), so one full resync fits.
pub const CREDIT_BOUND: usize = 4 * 1024 * 1024;

/// Bytes accepted by `ksp_send` but not yet written to kairosd. Over this, the
/// connection closes with `limit`: kairosd stopped reading.
pub const WRITE_QUEUE_BOUND: usize = 4 * 1024 * 1024;

/// Terminal connections one webview may hold at once. A view opens one for each visible pane, not
/// for each session (M15 section 3.1), so this does not follow M2's `max_sessions` (KAI-178); it is
/// what kairosd accepts in all (M4 `max_connections`).
pub const MAX_TERMINALS_PER_WEBVIEW: usize = 64;

/// M2 `hello_timeout_ms`: one deadline for the whole `hello` exchange, from
/// connect to kairosd's reply, however the reply's bytes trickle in.
pub const HELLO_TIMEOUT: Duration = Duration::from_millis(2_000);

const HELLO_ID: &str = "relay-hello";
const READ_CHUNK: usize = 64 * 1024;

/// Rule 7's closure reasons.
pub const CLOSED_DAEMON_LOST: &str = "daemon_lost";
pub const CLOSED_LIMIT: &str = "limit";
pub const CLOSED_ERROR: &str = "error";
pub const CLOSED_BUFFER_FULL: &str = "buffer_full";

/// What a connection's channel carries: relayed frame bytes, then at most one
/// closed message, last. `commands.rs` implements it for `tauri::ipc::Channel`.
pub trait Sink: Send + Sync + 'static {
    /// Whole inbound frames, exactly as kairosd sent them. False when the
    /// webview can no longer receive.
    fn bytes(&self, bytes: Vec<u8>) -> bool;
    /// `{"kind":"closed","reason":...}`.
    fn closed(&self, reason: &str);
}

/// The closed message's exact JSON (KAI-078 channel contract).
pub fn closed_message(reason: &str) -> String {
    json!({ "kind": "closed", "reason": reason }).to_string()
}

/// A command error. It crosses to the webview as `{ code, message, ... }`. KSP
/// errors from kairosd pass through unchanged (M13 section 9.3).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct RelayError(pub Value);

impl RelayError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self(json!({ "code": code, "message": message.into() }))
    }
    pub fn denied(message: impl Into<String>) -> Self {
        Self::new(E_IPC_DENIED, message)
    }
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new(E_DAEMON_UNAVAILABLE, message)
    }
    pub fn code(&self) -> &str {
        self.0["code"].as_str().unwrap_or("")
    }
}

/// Who opened a connection: the webview label and its window label (rule 6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Owner {
    pub webview: String,
    pub window: String,
}

/// `ksp_open`'s result: the connection id and kairosd's `hello` response body.
#[derive(Debug, Clone, Serialize)]
pub struct Opened {
    pub conn_id: u32,
    pub hello: Value,
}

struct Flow {
    /// Relayed bytes not yet credited back (rule 5).
    outstanding: usize,
}

struct Conn {
    id: u32,
    owner: Owner,
    kind: ConnKind,
    policy: Mutex<Policy>,
    sink: Arc<dyn Sink>,
    stream: Stream,
    writer: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    queued: AtomicUsize,
    flow: Mutex<Flow>,
    credit_ready: Condvar,
    closed: AtomicBool,
    /// Serializes channel messages so `closed` is always the last one.
    emit: Mutex<()>,
}

impl Conn {
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Closes once. `reason` is sent on the channel when the closure did not
    /// come from the client itself (rule 7).
    fn shut(&self, reason: Option<&str>) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.stream.shutdown(std::net::Shutdown::Both);
        self.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
        {
            let _flow = self.flow.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            self.credit_ready.notify_all();
        }
        let _emit = self.emit.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(reason) = reason {
            self.sink.closed(reason);
        }
    }
}

pub type Resolver = Box<dyn Fn() -> Endpoint + Send + Sync>;

pub struct Relay {
    resolve: Resolver,
    credit_bound: usize,
    max_terminals: usize,
    next_id: AtomicU32,
    conns: Mutex<HashMap<u32, Arc<Conn>>>,
}

impl Relay {
    pub fn new(resolve: Resolver) -> Self {
        Self::with_credit_bound(resolve, CREDIT_BOUND)
    }

    pub fn with_credit_bound(resolve: Resolver, credit_bound: usize) -> Self {
        Self { resolve, credit_bound, max_terminals: MAX_TERMINALS_PER_WEBVIEW, next_id: AtomicU32::new(1), conns: Mutex::new(HashMap::new()) }
    }

    /// A lower terminal cap, so a test can reach it without 64 sockets'
    /// worth of descriptors (macOS's default limit is 256).
    #[cfg(test)]
    fn with_max_terminals(mut self, max_terminals: usize) -> Self {
        self.max_terminals = max_terminals;
        self
    }

    fn conns(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Arc<Conn>>> {
        self.conns.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn take(&self, owner: &Owner, conn_id: u32) -> Result<Arc<Conn>, RelayError> {
        let conn = self.conns().get(&conn_id).cloned();
        match conn {
            Some(conn) if conn.owner.webview != owner.webview => Err(RelayError::new(E_IPC_SENDER, "the connection belongs to another webview")),
            Some(conn) if !conn.is_closed() => Ok(conn),
            _ => Err(RelayError::unavailable(format!("no open connection {conn_id}"))),
        }
    }

    fn forget(&self, conn_id: u32) {
        self.conns().remove(&conn_id);
    }

    /// `ksp_open`. Blocks for the connect and the `hello` round trip, so the
    /// command runs it off the main thread.
    pub fn open(self: &Arc<Self>, owner: Owner, kind: ConnKind, sink: Arc<dyn Sink>) -> Result<Opened, RelayError> {
        // Outline 3.4: the compact queue window reads and subscribes; it opens no terminal.
        let read_only = owner.window == crate::security::QUEUE;
        if read_only && kind != ConnKind::Control {
            return Err(RelayError::denied("the compact queue window opens control connections only"));
        }
        if kind == ConnKind::Terminal {
            let open = self.conns().values().filter(|c| c.owner.webview == owner.webview && c.kind == ConnKind::Terminal).count();
            if open >= self.max_terminals {
                return Err(RelayError::denied(format!("at most {} terminal connections per webview", self.max_terminals)));
            }
        }
        let endpoint = (self.resolve)();
        let (stream, hello, leftover) = handshake(&endpoint, kind)?;
        let unavailable = |step: &str, e: io::Error| RelayError::unavailable(format!("{step} failed: {e}"));
        let conn_stream = clone_stream(&stream).map_err(|e| unavailable("socket clone", e))?;
        let writer_stream = clone_stream(&stream).map_err(|e| unavailable("socket clone", e))?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let conn = Arc::new(Conn {
            id,
            owner: owner.clone(),
            kind,
            policy: Mutex::new(if read_only { Policy::read_only_control() } else { Policy::new(kind) }),
            sink,
            stream: conn_stream,
            writer: Mutex::new(None),
            queued: AtomicUsize::new(0),
            flow: Mutex::new(Flow { outstanding: 0 }),
            credit_ready: Condvar::new(),
            closed: AtomicBool::new(false),
            emit: Mutex::new(()),
        });
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        *conn.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(tx);
        // Both threads exist before the connection is registered, so a failed
        // start leaves nothing behind. The reader waits for `start`, so it
        // cannot finish (and `forget` the id) before the id is registered.
        let (start, started) = mpsc::channel::<()>();
        let spawned =
            spawn_writer(self.clone(), conn.clone(), writer_stream, rx).and_then(|()| spawn_reader(self.clone(), conn.clone(), stream, leftover, started));
        if let Err(e) = spawned {
            // The webview never learns this id, so no closed message follows.
            conn.shut(None);
            return Err(unavailable("relay thread start", e));
        }
        // One control connection per webview: a new one closes the previous
        // (M13 section 9.3 command table; outline 1.9a item 2).
        let replaced: Vec<Arc<Conn>> = {
            let mut conns = self.conns();
            let old: Vec<u32> = if kind == ConnKind::Control {
                conns.values().filter(|c| c.owner.webview == owner.webview && c.kind == ConnKind::Control).map(|c| c.id).collect()
            } else {
                Vec::new()
            };
            let replaced = old.iter().filter_map(|id| conns.remove(id)).collect();
            conns.insert(id, conn);
            replaced
        };
        for old in replaced {
            old.shut(Some(CLOSED_LIMIT));
        }
        let _ = start.send(());
        Ok(Opened { conn_id: id, hello })
    }

    /// `ksp_send`: checks every frame (rules 2 and 8), then queues all or none.
    pub fn send(&self, owner: &Owner, conn_id: u32, bytes: Vec<u8>) -> Result<(), RelayError> {
        let conn = self.take(owner, conn_id)?;
        let mut policy = conn.policy.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        policy.check_batch(&bytes).map_err(|d| RelayError::denied(d.0))?;
        let len = bytes.len();
        if conn.queued.fetch_add(len, Ordering::SeqCst) + len > WRITE_QUEUE_BOUND {
            drop(policy);
            self.forget(conn_id);
            conn.shut(Some(CLOSED_LIMIT));
            return Err(RelayError::unavailable("kairosd is not reading; the connection closed"));
        }
        let sent = conn.writer.lock().unwrap_or_else(std::sync::PoisonError::into_inner).as_ref().is_some_and(|tx| tx.send(bytes).is_ok());
        if !sent {
            return Err(RelayError::unavailable(format!("connection {conn_id} closed")));
        }
        Ok(())
    }

    /// `ksp_credit` (rule 5). Credit beyond what is outstanding is dropped, so
    /// a client cannot pre-pay for bytes it has not received.
    pub fn credit(&self, owner: &Owner, conn_id: u32, bytes: u64) -> Result<(), RelayError> {
        let conn = self.take(owner, conn_id)?;
        let mut flow = conn.flow.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        flow.outstanding = flow.outstanding.saturating_sub(usize::try_from(bytes).unwrap_or(usize::MAX));
        conn.credit_ready.notify_all();
        Ok(())
    }

    /// `ksp_close`. The client asked, so no closed message follows.
    pub fn close(&self, owner: &Owner, conn_id: u32) -> Result<(), RelayError> {
        match self.take(owner, conn_id) {
            Ok(conn) => {
                self.forget(conn_id);
                conn.shut(None);
                Ok(())
            }
            // Closing a connection that already closed is not an error.
            Err(e) if e.code() == E_DAEMON_UNAVAILABLE => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Rule 6: the webview reloaded, navigated, or its content process ended.
    pub fn close_webview(&self, webview: &str) -> usize {
        self.close_where(|o| o.webview == webview)
    }

    /// Rule 6: the window was destroyed.
    pub fn close_window(&self, window: &str) -> usize {
        self.close_where(|o| o.window == window)
    }

    fn close_where(&self, matches: impl Fn(&Owner) -> bool) -> usize {
        let gone: Vec<Arc<Conn>> = {
            let mut conns = self.conns();
            let ids: Vec<u32> = conns.values().filter(|c| matches(&c.owner)).map(|c| c.id).collect();
            ids.iter().filter_map(|id| conns.remove(id)).collect()
        };
        for conn in &gone {
            // The webview is gone, so nothing would read a closed message.
            conn.shut(None);
        }
        gone.len()
    }

    /// Open connection ids, for tests and diagnostics.
    pub fn open_ids(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self.conns().values().filter(|c| !c.is_closed()).map(|c| c.id).collect();
        ids.sort_unstable();
        ids
    }

    /// The rule 8 binding of a terminal connection and whether kairosd
    /// confirmed it, for tests.
    pub fn binding(&self, conn_id: u32) -> Option<(policy::Binding, bool)> {
        let conn = self.conns().get(&conn_id).cloned()?;
        let policy = conn.policy.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        policy.binding().cloned().map(|b| (b, policy.attached()))
    }

    /// Registered connections, open or not, for tests.
    #[cfg(test)]
    fn registered(&self) -> usize {
        self.conns().len()
    }
}

#[cfg(unix)]
fn connect(socket: &Path) -> io::Result<Stream> {
    Stream::connect(socket)
}

/// Refuses a pipe that another account owns, before the token is sent.
#[cfg(windows)]
fn connect(socket: &Path) -> io::Result<Stream> {
    Stream::connect(socket, HELLO_TIMEOUT)
}

fn handshake(endpoint: &Endpoint, kind: ConnKind) -> Result<(Stream, Value, Vec<u8>), RelayError> {
    // One deadline covers the whole exchange, as in `lifecycle::daemon`'s
    // probe: each read gets only what is left of it, so a peer that trickles
    // bytes cannot hold `ksp_open` (and its blocking thread) open.
    let started = Instant::now();
    let timed_out = || RelayError::unavailable(format!("no hello reply within {} ms", HELLO_TIMEOUT.as_millis()));
    let remaining = || HELLO_TIMEOUT.checked_sub(started.elapsed()).filter(|left| !left.is_zero()).ok_or_else(timed_out);
    let mut stream =
        connect(&endpoint.socket).map_err(|e| RelayError::unavailable(format!("cannot connect to kairosd at {}: {e}", endpoint.socket.display())))?;
    let token = support::read_token(endpoint).map_err(|e| RelayError::unavailable(format!("cannot read {}: {}", endpoint.token_path.display(), e.kind())))?;
    let hello = frame::encode_control(&json!({
        "v": 1, "kind": "req", "id": HELLO_ID, "type": "hello",
        "body": {
            "protocol": { "major": 1, "minor": 0 },
            "token": token,
            "role": "desktop",
            "capabilities": [kind.capability()],
            "client": { "name": "kairos-desktop", "version": env!("CARGO_PKG_VERSION") },
        },
    }));
    drop(token);
    let left = remaining()?;
    stream.set_read_timeout(Some(left)).map_err(|e| RelayError::unavailable(e.to_string()))?;
    stream.set_write_timeout(Some(left)).map_err(|e| RelayError::unavailable(e.to_string()))?;
    stream.write_all(&hello).map_err(|e| RelayError::unavailable(format!("hello write failed: {e}")))?;
    drop(hello);
    let mut splitter = frame::FrameSplitter::default();
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        // macOS refuses setsockopt (EINVAL) once the peer has closed. The
        // earlier, longer timeout then stays, and `remaining` still ends the wait.
        let _ = stream.set_read_timeout(Some(remaining()?));
        let n = match stream.read(&mut buf) {
            Ok(0) => return Err(RelayError::unavailable("kairosd closed the connection during hello")),
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err(timed_out()),
            Err(e) => return Err(RelayError::unavailable(format!("no hello reply: {e}"))),
        };
        let (whole, frames) = splitter.push(&buf[..n]).map_err(|e| RelayError::unavailable(format!("bad frame from kairosd: {}", e.0)))?;
        for (frame_type, range) in frames {
            let consumed = range.end;
            if frame_type != FRAME_CONTROL {
                continue;
            }
            let Some(message) = frame::parse_control_body(&whole[range]) else {
                return Err(RelayError::unavailable("kairosd sent a malformed control frame"));
            };
            let field = |name: &str| message.get(name).and_then(Value::as_str);
            if field("kind") == Some("evt") && field("type") == Some("connection.error") {
                return Err(RelayError(message.get("body").cloned().unwrap_or(Value::Null)));
            }
            if field("kind") != Some("res") || field("id") != Some(HELLO_ID) {
                continue;
            }
            if field("type") != Some("hello") {
                return Err(RelayError::unavailable(format!("kairosd answered hello with type {:?}", field("type"))));
            }
            if message.get("ok") != Some(&Value::Bool(true)) {
                // E_AUTH, E_ROLE_FORBIDDEN, or E_PROTOCOL_MAJOR pass through.
                return Err(RelayError(message.get("error").cloned().unwrap_or_else(|| json!({ "code": "E_AUTH" }))));
            }
            stream.set_read_timeout(None).map_err(|e| RelayError::unavailable(e.to_string()))?;
            stream.set_write_timeout(None).map_err(|e| RelayError::unavailable(e.to_string()))?;
            let body = message.get("body").cloned().unwrap_or_else(|| json!({}));
            // Frames after the hello reply in the same read go to the channel first.
            let mut leftover = whole[consumed..].to_vec();
            leftover.extend_from_slice(&splitter.into_pending());
            return Ok((stream, body, leftover));
        }
    }
}

/// KAI-159 lane 4: one control connection the Rust core uses for its own
/// requests (the restart hold), never for webview frames, so the relay policy
/// does not apply. `call` sends one request and waits for its response, until
/// `deadline` at the latest; events and other frames are skipped.
pub struct Client {
    stream: Stream,
    splitter: frame::FrameSplitter,
    next_id: u32,
}

impl Client {
    /// Connects and completes `hello` as the desktop role (the relay's own handshake).
    pub fn connect(endpoint: &Endpoint) -> Result<Self, RelayError> {
        let (stream, _hello, leftover) = handshake(endpoint, ConnKind::Control)?;
        let mut splitter = frame::FrameSplitter::default();
        splitter.push(&leftover).map_err(|e| RelayError::unavailable(format!("bad frame from kairosd: {}", e.0)))?;
        Ok(Self { stream, splitter, next_id: 0 })
    }

    /// The response body of one request, or kairosd's error object.
    pub fn call(&mut self, msg_type: &str, body: Value, deadline: Instant) -> Result<Value, RelayError> {
        self.next_id += 1;
        let id = format!("rust-core-{}", self.next_id);
        let timed_out = || RelayError::unavailable(format!("no {msg_type} reply before the deadline"));
        let remaining = || deadline.checked_duration_since(Instant::now()).filter(|left| !left.is_zero()).ok_or_else(timed_out);
        let request = frame::encode_control(&json!({ "v": 1, "kind": "req", "id": id, "type": msg_type, "body": body }));
        let _ = self.stream.set_write_timeout(Some(remaining()?));
        self.stream.write_all(&request).map_err(|e| RelayError::unavailable(format!("{msg_type} write failed: {e}")))?;
        let mut buf = vec![0u8; READ_CHUNK];
        let mut n = 0;
        loop {
            let (whole, frames) = self.splitter.push(&buf[..n]).map_err(|e| RelayError::unavailable(format!("bad frame from kairosd: {}", e.0)))?;
            for (frame_type, range) in frames {
                if frame_type != FRAME_CONTROL {
                    continue;
                }
                let Some(message) = frame::parse_control_body(&whole[range]) else {
                    return Err(RelayError::unavailable("kairosd sent a malformed control frame"));
                };
                let field = |name: &str| message.get(name).and_then(Value::as_str);
                if field("kind") != Some("res") || field("id") != Some(id.as_str()) {
                    continue;
                }
                if message.get("ok") != Some(&Value::Bool(true)) {
                    return Err(RelayError(message.get("error").cloned().unwrap_or_else(|| json!({ "code": "E_INTERNAL" }))));
                }
                return Ok(message.get("body").cloned().unwrap_or_else(|| json!({})));
            }
            // macOS refuses setsockopt (EINVAL) once the peer has closed; `remaining` still ends the wait.
            let _ = self.stream.set_read_timeout(Some(remaining()?));
            n = match self.stream.read(&mut buf) {
                Ok(0) => return Err(RelayError::unavailable(format!("kairosd closed the connection before answering {msg_type}"))),
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => 0,
                Err(e) if matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut) => return Err(timed_out()),
                Err(e) => return Err(RelayError::unavailable(format!("no {msg_type} reply: {e}"))),
            };
        }
    }
}

// Test-only fault injection for `open`'s fallible steps (finding 4 of the
// KAI-080 relay review). Per thread, so parallel tests do not interfere.
#[cfg(test)]
thread_local! {
    static FAULT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
}

#[cfg_attr(not(test), expect(clippy::unnecessary_wraps, reason = "only tests inject a failure"))]
fn fault(point: &'static str) -> io::Result<()> {
    #[cfg(test)]
    {
        if FAULT.with(std::cell::Cell::get) == Some(point) {
            return Err(io::Error::other(format!("injected {point} failure")));
        }
    }
    let _ = point;
    Ok(())
}

fn clone_stream(stream: &Stream) -> io::Result<Stream> {
    fault("clone")?;
    stream.try_clone()
}

fn spawn_writer(relay: Arc<Relay>, conn: Arc<Conn>, mut stream: Stream, rx: mpsc::Receiver<Vec<u8>>) -> io::Result<()> {
    fault("spawn-writer")?;
    std::thread::Builder::new().name(format!("ksp-write-{}", conn.id)).spawn(move || {
        while let Ok(bytes) = rx.recv() {
            let len = bytes.len();
            let result = stream.write_all(&bytes);
            conn.queued.fetch_sub(len, Ordering::SeqCst);
            if result.is_err() {
                relay.forget(conn.id);
                conn.shut(Some(CLOSED_DAEMON_LOST));
                return;
            }
        }
    })?;
    Ok(())
}

fn spawn_reader(relay: Arc<Relay>, conn: Arc<Conn>, stream: Stream, leftover: Vec<u8>, start: mpsc::Receiver<()>) -> io::Result<()> {
    fault("spawn-reader")?;
    std::thread::Builder::new().name(format!("ksp-read-{}", conn.id)).spawn(move || {
        if start.recv().is_err() {
            return;
        }
        let reason = pump(&relay, &conn, stream, leftover);
        relay.forget(conn.id);
        conn.shut(reason);
    })?;
    Ok(())
}

/// The reader loop. Returns the closure reason, or None when the connection
/// was already closed from the relay side.
fn pump(relay: &Relay, conn: &Conn, mut stream: Stream, leftover: Vec<u8>) -> Option<&'static str> {
    let mut splitter = frame::FrameSplitter::default();
    let mut buf = vec![0u8; READ_CHUNK];
    let mut first = Some(leftover);
    loop {
        // Rule 5: a terminal connection out of credit stops being read, so
        // kairosd's own client window resyncs the slow view.
        if conn.kind == ConnKind::Terminal {
            let mut flow = conn.flow.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            while flow.outstanding >= relay.credit_bound && !conn.is_closed() {
                flow = conn.credit_ready.wait(flow).unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        }
        if conn.is_closed() {
            return None;
        }
        let chunk: Vec<u8> = match first.take() {
            Some(bytes) if !bytes.is_empty() => bytes,
            _ => match stream.read(&mut buf) {
                Ok(0) => return Some(CLOSED_DAEMON_LOST),
                Ok(n) => buf[..n].to_vec(),
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) if conn.is_closed() => return None,
                Err(_) => return Some(CLOSED_DAEMON_LOST),
            },
        };
        let Ok((whole, frames)) = splitter.push(&chunk) else { return Some(CLOSED_ERROR) };
        if whole.is_empty() {
            continue;
        }
        // Rule 8: kairosd's answer to a pending session.attach confirms or
        // drops the binding before the client sees that answer.
        if conn.kind == ConnKind::Terminal {
            let mut policy = conn.policy.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if policy.awaiting_attach() {
                for (_, range) in frames.into_iter().filter(|(t, _)| *t == FRAME_CONTROL) {
                    if let Some(message) = frame::parse_control_body(&whole[range]) {
                        policy.note_inbound(&message);
                    }
                }
            }
        }
        let len = whole.len();
        {
            let mut flow = conn.flow.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if conn.kind == ConnKind::Control && flow.outstanding + len > relay.credit_bound {
                return Some(CLOSED_BUFFER_FULL);
            }
            flow.outstanding += len;
        }
        let _emit = conn.emit.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if conn.is_closed() {
            return None;
        }
        if !conn.sink.bytes(whole) {
            return Some(CLOSED_ERROR);
        }
    }
}

// The tests play kairosd over a Unix socket; the pipe itself is tested with kairos-pty.
#[cfg(all(test, unix))]
#[path = "relay_tests.rs"]
mod tests;
