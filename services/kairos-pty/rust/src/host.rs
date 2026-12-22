// The portable-pty candidate host (M2). The core loop owns PTY sessions, the
// per-session ring, the controller link, and kairos-term supervision; worker
// threads only block on I/O and send messages. It holds no domain logic, no
// database access, and no provider awareness, and never parses terminal bytes.
// Behavior follows the Node host in services/kairos-pty/src/host.ts (KAI-006 R2).
use crate::config::Config;
use crate::frame::{self, BIN_INPUT, BIN_OUTPUT, FRAME_BINARY, FrameDecoder, FrameError, RawFrame};
use crate::ids::{Cid, Generation, Sid};
use crate::limits::*;
use crate::log::Log;
use crate::model::ModelSup;
use crate::msg::{Msg, Tx};
use crate::net::Stream;
use crate::procs;
use crate::pty::PtyProc;
use crate::pty_shared::SpawnSpec;
use crate::queue::OutQueue;
use crate::record::{Id, Recorder};
use crate::ring::{Dims, EventKind, Ring};
use crate::schema::{Schemas, as_safe_integer};
use crate::util::{constant_time_eq, iso_now, random_uuid};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
#[cfg(unix)]
use std::os::unix::net::UnixListener;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

pub type Body = Map<String, Value>;

pub struct HostError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    pub details: Option<Value>,
}

pub fn fail(code: &'static str, message: impl Into<String>) -> HostError {
    let retryable = matches!(code, "E_TOO_MANY_REQUESTS" | "E_LIMIT_SESSIONS" | "E_INPUT_WINDOW");
    HostError { code, message: message.into(), retryable, details: None }
}

fn fail_with(code: &'static str, message: impl Into<String>, details: Value) -> HostError {
    HostError { details: Some(details), ..fail(code, message) }
}

type HResult<T> = Result<T, HostError>;

/// A request's outcome: answer now, already answered, or answered later.
pub enum Reply {
    Now(Value),
    Sent,
    Later,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    Running,
    Terminating,
    Exiting,
    Exited,
    Failed,
}

impl State {
    pub fn name(self) -> &'static str {
        match self {
            State::Running => "running",
            State::Terminating => "terminating",
            State::Exiting => "exiting",
            State::Exited => "exited",
            State::Failed => "failed",
        }
    }
}

pub struct ModelLink {
    /// The coordinator supplied a model spec and the host runs with --model process.
    pub wanted: bool,
    pub spec: Option<Value>,
    pub open: bool,
    /// Events through this seq are applied by the model.
    pub applied: u64,
    /// Events through this seq were sent to the model.
    pub sent: u64,
    /// Feeds through this seq carry the replay flag; replies after them are suppressed.
    pub replay_through: u64,
}

pub struct TermState {
    pub reason: &'static str,
}

pub struct Session {
    pub session_id: String,
    /// The session_id shared with the recorder's jobs.
    rec_id: Id,
    /// Events through this seq are recorded history from earlier generations (KAI-159),
    /// not this generation's output; 0 when the stream starts with none.
    history_through: u64,
    /// An OS stop wrote this session's interrupt; a signal death after it is the host's doing.
    stop_interrupted: bool,
    pub epoch: u32,
    pub key_str: String,
    hash: [u8; 32],
    pub dims: Dims,
    pub state: State,
    pub pid: Option<i32>,
    started_at: String,
    pub lease_gen: u32,
    pub last_input_seq: u64,
    pub ring: Option<Ring>,
    pub exit: Option<Value>,
    ended_order: u64,
    pub reads_paused: bool,
    pub pause_reason: &'static str,
    pub fidelity: &'static str,
    pub terminate: Option<TermState>,
    pub model: ModelLink,
    pub pty: Option<PtyProc>,
    exit_status: (Option<i32>, Option<i32>),
}

impl Session {
    pub fn live(&self) -> bool {
        matches!(self.state, State::Running | State::Terminating | State::Exiting)
    }

    pub fn key(&self) -> Value {
        json!({ "session_id": self.session_id, "runtime_epoch": self.epoch })
    }

    fn write_input(&self, bytes: Vec<u8>) -> bool {
        self.pty.as_ref().is_some_and(|p| p.input.push(bytes))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CState {
    Connected,
    Active,
    Readonly,
}

pub struct Sub {
    pub sid: Sid,
    pub lossless: bool,
    pub focused: bool,
    /// Next seq to send.
    pub next: u64,
    /// Lossless: events through this seq are acknowledged.
    pub acked: u64,
}

pub struct Flight {
    pub remaining: i64,
    pub index: u64,
    pub timer: TimerKey,
}

struct AckBatch {
    key: Value,
    through: u64,
    timer: TimerKey,
}

pub struct Conn {
    state: CState,
    inflight: usize,
    pub subs: Vec<Sub>,
    pub snapshots: HashMap<Sid, Flight>,
    acks: HashMap<String, AckBatch>,
    prefer_focused: bool,
    rr: [usize; 2],
    hello_timer: Option<TimerKey>,
    pub out: OutQueue,
    stream: Stream,
}

pub type TimerKey = (Instant, u64);

pub enum Timer {
    Hello(Cid),
    Ack(Cid, String),
    Flight(Cid, Sid),
    ModelPing(Generation),
    ModelRestart,
    ModelReset,
    ModelRequest(String),
    ModelStopKill(Generation),
    DrainRecheck,
    OsStopDrain,
}

struct IdEntry {
    highest: u32,
    rows: HashMap<u32, Sid>,
}

pub struct Host {
    pub instance_id: String,
    started_at: String,
    started_mono: Instant,
    pub sessions: BTreeMap<Sid, Session>,
    max_sessions: usize,
    max_rows: usize,
    by_key: HashMap<String, Sid>,
    ids: HashMap<String, IdEntry>,
    next_sid: Sid,
    end_counter: u64,
    pub conns: BTreeMap<Cid, Conn>,
    next_conn: Cid,
    pub controller: Option<Cid>,
    highest_epoch: i64,
    draining: Option<Value>,
    /// An OS stop interrupted the sessions and waits OS_STOP_INTERRUPT_MS before the drain.
    os_stopping: bool,
    stopped: bool,
    pub recorder: Recorder,
    pub model: ModelSup,
    timers: BTreeMap<TimerKey, Timer>,
    timer_seq: u64,
    pumps: Vec<Cid>,
    pub model_pump_queued: bool,
    /// Exited rings are trimmed after the pass's pumps (see `trim_streams`).
    stream_trim_queued: bool,
    pub tx: Tx,
    pub log: Arc<Log>,
    pub schemas: Schemas,
    token: Vec<u8>,
    pub config: Config,
}

pub fn key_str(session_id: &str, epoch: impl std::fmt::Display) -> String {
    format!("{session_id}/{epoch}")
}

fn get_str<'a>(body: &'a Body, name: &str) -> &'a str {
    body.get(name).and_then(Value::as_str).unwrap_or("")
}

fn get_int(body: &Body, name: &str) -> Option<i64> {
    body.get(name).and_then(as_safe_integer)
}

fn check_u32(value: Option<i64>, name: &str) -> HResult<u32> {
    match value {
        Some(v) if (1..=0xffff_ffff).contains(&v) => Ok(v as u32),
        _ => Err(fail("E_INVALID_ARGUMENT", format!("{name} must be 1 to 4294967295"))),
    }
}

fn check_dims(body: &Body) -> HResult<Dims> {
    let (cols, rows) = (get_int(body, "cols").unwrap_or(0), get_int(body, "rows").unwrap_or(0));
    if !(1..=COLS_MAX as i64).contains(&cols) || !(1..=ROWS_MAX as i64).contains(&rows) {
        return Err(fail("E_INVALID_ARGUMENT", "cols must be 1 to 500 and rows 1 to 200"));
    }
    Ok(Dims { cols: cols as u16, rows: rows as u16 })
}

fn check_grace(value: Option<i64>) -> HResult<u64> {
    match value {
        Some(v) if (0..=30_000).contains(&v) => Ok(v as u64),
        _ => Err(fail("E_INVALID_ARGUMENT", "grace_ms must be 0 to 30,000")),
    }
}

impl Host {
    pub fn new(config: Config, token: String, log: Arc<Log>, schemas: Schemas, tx: Tx) -> Host {
        let model = ModelSup::new(config.model_entry.is_some() && config.model_process);
        let recorder = Recorder::start(config.recordings(), log.clone());
        Host {
            instance_id: random_uuid(),
            started_at: iso_now(),
            started_mono: Instant::now(),
            sessions: BTreeMap::new(),
            max_sessions: config.max_sessions,
            max_rows: config.max_rows,
            by_key: HashMap::new(),
            ids: HashMap::new(),
            next_sid: Sid(1),
            end_counter: 0,
            conns: BTreeMap::new(),
            next_conn: Cid(1),
            controller: None,
            highest_epoch: 0,
            draining: None,
            os_stopping: false,
            stopped: false,
            recorder,
            model,
            timers: BTreeMap::new(),
            timer_seq: 0,
            pumps: Vec::new(),
            model_pump_queued: false,
            stream_trim_queued: false,
            tx,
            log,
            schemas,
            token: token.into_bytes(),
            config,
        }
    }

    // ------------------------------------------------------------- endpoint

    /// Binds the endpoint (M2 section 3, singleton). Err carries the exit code on refusal.
    pub fn listen(&mut self) -> Result<(), i32> {
        self.serve_endpoint()?;
        self.log.write(
            "serving",
            json!({ "host_instance_id": self.instance_id, "pid": std::process::id(), "model": if self.config.model_process { "process" } else { "none" } }),
        );
        if self.model.enabled {
            self.model_start();
        }
        Ok(())
    }

    /// The Unix socket: one live host per path, 0600 from the start.
    #[cfg(unix)]
    fn serve_endpoint(&self) -> Result<(), i32> {
        let endpoint = self.config.endpoint.clone();
        match Stream::connect(&endpoint) {
            Ok(_) => {
                self.log.write("endpoint_served", json!({}));
                return Err(crate::config::EXIT_ENDPOINT_SERVED);
            }
            Err(e) if e.kind() == std::io::ErrorKind::ConnectionRefused => {
                let _ = std::fs::remove_file(&endpoint);
                self.log.write("endpoint_stale_unlinked", json!({}));
            }
            Err(_) => {}
        }
        // SAFETY: umask(2) takes and returns a plain mode; no threads create files yet.
        let previous = unsafe { libc::umask(0o177) };
        let bound = UnixListener::bind(&endpoint);
        // SAFETY: as above, restoring the previous mask.
        unsafe { libc::umask(previous) };
        let listener = match bound {
            Ok(l) => l,
            Err(e) => {
                let code = if e.kind() == std::io::ErrorKind::AddrInUse { 10 } else { 12 };
                self.log.write("endpoint_bind_failed", json!({ "code": format!("{:?}", e.kind()) }));
                return Err(code);
            }
        };
        let tx = self.tx.clone();
        std::thread::Builder::new()
            .name("kpty-accept".into())
            .spawn(move || {
                for stream in listener.incoming().flatten() {
                    if tx.send(Msg::Accept(stream)).is_err() {
                        return;
                    }
                }
            })
            .map_err(|_| 70)?;
        Ok(())
    }

    /// The named pipe: Windows refuses a second first instance, so one live host per
    /// name, and its access list admits only this user (listen_windows.rs).
    #[cfg(windows)]
    fn serve_endpoint(&self) -> Result<(), i32> {
        let mut listener = match crate::listen_windows::Listener::bind(&self.config.endpoint) {
            Ok(l) => l,
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                self.log.write("endpoint_served", json!({}));
                return Err(crate::config::EXIT_ENDPOINT_SERVED);
            }
            Err(e) => {
                self.log.write("endpoint_bind_failed", json!({ "code": format!("{:?}", e.kind()), "os_error": e.raw_os_error() }));
                return Err(12);
            }
        };
        let tx = self.tx.clone();
        std::thread::Builder::new()
            .name("kpty-accept".into())
            .spawn(move || {
                loop {
                    match listener.accept() {
                        Ok(stream) => {
                            if tx.send(Msg::Accept(stream)).is_err() {
                                return;
                            }
                        }
                        Err(_) => std::thread::sleep(Duration::from_millis(50)),
                    }
                }
            })
            .map_err(|_| 70)?;
        Ok(())
    }

    /// The core loop: one message at a time, then due timers, then send pumps.
    pub fn run(&mut self, rx: Receiver<Msg>) {
        loop {
            let wait = self.timers.keys().next().map(|(at, _)| at.saturating_duration_since(Instant::now()));
            let first = match wait {
                Some(w) => rx.recv_timeout(w),
                None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
            };
            match first {
                Ok(msg) => {
                    self.handle(msg);
                    for _ in 0..64 {
                        match rx.try_recv() {
                            Ok(msg) => self.handle(msg),
                            Err(_) => break,
                        }
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            self.fire_timers();
            self.run_pumps();
            if self.stream_trim_queued {
                self.stream_trim_queued = false;
                self.trim_streams();
                self.run_pumps();
            }
        }
    }

    fn handle(&mut self, msg: Msg) {
        match msg {
            Msg::Accept(stream) => self.accept(stream),
            Msg::ConnFrames(cid, frames) => self.on_frames(cid, frames),
            Msg::ConnFrameError(cid, message) => {
                if self.conns.contains_key(&cid) {
                    self.connection_error(cid, "E_FRAME", &message);
                }
            }
            Msg::ConnClosed(cid) => self.close(cid, false),
            Msg::ConnDrained(cid) => {
                self.queue_pump(cid);
                if self.draining.is_some() {
                    self.maybe_finish_drain();
                }
            }
            Msg::PtyData(sid, chunk) => self.on_pty_data(sid, &chunk.data),
            Msg::ChildExited { sid, code, signal } => self.on_child_exit(sid, code, signal),
            Msg::ExitReady { sid, survivors, output_complete, walk_failed } => self.finish_exit(sid, survivors, output_complete, walk_failed),
            Msg::TerminateForced(sid) => {
                if let Some(s) = self.sessions.get(&sid) {
                    self.log.write("terminate_forced", json!({ "session_id": s.session_id, "runtime_epoch": s.epoch }));
                }
            }
            Msg::TreeWalkFailed(sid) => {
                if let Some(s) = self.sessions.get(&sid) {
                    self.log.write("tree_walk_failed", json!({ "session_id": s.session_id }));
                }
            }
            Msg::InputWriteFailed(sid) => {
                if let Some(s) = self.sessions.get(&sid)
                    && s.state == State::Running
                {
                    self.log.write("input_write_failed", json!({ "session_id": s.session_id }));
                }
            }
            Msg::ModelFrames(generation, frames) => self.model_frames(generation, frames),
            Msg::ModelFrameError(generation, message) => self.model_crash(generation, &format!("model frame error: {message}")),
            Msg::ModelStderr(generation, bytes) => self.model_stderr(generation, &bytes),
            Msg::ModelExited(generation, why) => self.model_exited(generation, &why),
            Msg::ModelWritable(generation) => {
                if generation == self.model.generation {
                    self.queue_model_pump();
                }
            }
            Msg::OsStop(signal) => self.os_stop(signal),
        }
    }

    // ---------------------------------------------------------------- timers

    pub fn set_timer(&mut self, after: Duration, timer: Timer) -> TimerKey {
        self.timer_seq += 1;
        let key = (Instant::now() + after, self.timer_seq);
        self.timers.insert(key, timer);
        key
    }

    pub fn clear_timer(&mut self, key: TimerKey) {
        self.timers.remove(&key);
    }

    fn fire_timers(&mut self) {
        loop {
            let now = Instant::now();
            let Some((&key, _)) = self.timers.iter().next() else { return };
            if key.0 > now {
                return;
            }
            let Some(timer) = self.timers.remove(&key) else { return };
            match timer {
                Timer::Hello(cid) => {
                    if self.conns.get(&cid).is_some_and(|c| c.state == CState::Connected) {
                        self.log.write("hello_timeout", json!({}));
                        self.close(cid, false);
                    }
                }
                Timer::Ack(cid, ack) => self.flush_ack(cid, &ack, key),
                Timer::Flight(cid, sid) => {
                    if let Some(conn) = self.conns.get_mut(&cid)
                        && conn.snapshots.get(&sid).is_some_and(|f| f.timer == key)
                    {
                        conn.snapshots.remove(&sid);
                    }
                }
                Timer::ModelPing(generation) => self.model_ping_tick(generation),
                Timer::ModelRestart => self.model_restart_due(key),
                Timer::ModelReset => self.model_reset_due(key),
                Timer::ModelRequest(id) => self.model_request_timeout(&id),
                Timer::ModelStopKill(generation) => self.model_stop_kill(generation),
                Timer::DrainRecheck => self.maybe_finish_drain(),
                Timer::OsStopDrain => self.os_stop_drain(),
            }
        }
    }

    // ------------------------------------------------------------ connections

    fn accept(&mut self, stream: Stream) {
        let cid = self.next_conn;
        self.next_conn.0 += 1;
        let (Ok(reader), Ok(writer), Ok(closer)) = (stream.try_clone(), stream.try_clone(), stream.try_clone()) else {
            return;
        };
        let _ = writer.set_write_timeout(None);
        let tx = self.tx.clone();
        let out = OutQueue::start(
            "kpty-conn-out",
            writer,
            move || {
                let _ = tx.send(Msg::ConnDrained(cid));
            },
            move || {
                let _ = closer.shutdown(std::net::Shutdown::Both);
            },
        );
        let tx = self.tx.clone();
        let spawned = std::thread::Builder::new().name("kpty-conn-in".into()).spawn(move || conn_reader(cid, reader, tx));
        if spawned.is_err() {
            out.abort();
            let _ = stream.shutdown(std::net::Shutdown::Both);
            return;
        }
        let hello = self.set_timer(Duration::from_millis(HELLO_TIMEOUT_MS), Timer::Hello(cid));
        self.conns.insert(
            cid,
            Conn {
                state: CState::Connected,
                inflight: 0,
                subs: Vec::new(),
                snapshots: HashMap::new(),
                acks: HashMap::new(),
                prefer_focused: true,
                rr: [0, 0],
                hello_timer: Some(hello),
                out,
                stream,
            },
        );
    }

    /// Closes a connection. `flush` writes what is queued first (Node's end);
    /// otherwise the queue is discarded (Node's destroy). Sessions are untouched.
    pub fn close(&mut self, cid: Cid, flush: bool) {
        let Some(conn) = self.conns.remove(&cid) else { return };
        let mut timers: Vec<TimerKey> = conn.snapshots.values().map(|f| f.timer).collect();
        timers.extend(conn.acks.values().map(|a| a.timer));
        timers.extend(conn.hello_timer);
        for key in timers {
            self.clear_timer(key);
        }
        if flush {
            conn.out.close();
        } else {
            conn.out.abort();
            let _ = conn.stream.shutdown(std::net::Shutdown::Both);
        }
        // Rule F4: a closed connection removes its pointers at once.
        for sub in &conn.subs {
            self.review_flow(sub.sid);
        }
        if self.controller == Some(cid) {
            self.controller = None;
            self.log.write("controller_detached", json!({}));
            self.maybe_finish_drain();
        }
    }

    fn send_control(&mut self, cid: Cid, message: Value) {
        let Some(conn) = self.conns.get(&cid) else { return };
        // Rule 8.3.4: a controller that stops reading long enough to exhaust the
        // control reserve is closed. Sessions keep running.
        if conn.out.queued() > SOCKET_SEND_BUDGET + CONTROL_RESERVE {
            self.log.write("control_reserve_exhausted", json!({}));
            self.close(cid, false);
            return;
        }
        conn.out.push(frame::encode_control(&message));
    }

    fn respond(&mut self, cid: Cid, id: &str, ty: &str, body: Value) {
        self.send_control(cid, json!({ "v": 1, "kind": "res", "id": id, "type": ty, "ok": true, "body": body }));
    }

    fn respond_error(&mut self, cid: Cid, id: &str, ty: &str, error: &HostError) {
        let mut err = json!({ "code": error.code, "message": error.message, "retryable": error.retryable });
        if let Some(details) = &error.details {
            err["details"] = details.clone();
        }
        self.send_control(cid, json!({ "v": 1, "kind": "res", "id": id, "type": ty, "ok": false, "error": err }));
    }

    fn connection_error(&mut self, cid: Cid, code: &str, message: &str) {
        self.log.write("connection_error", json!({ "code": code }));
        self.send_control(cid, json!({ "v": 1, "kind": "evt", "type": "connection.error", "body": { "code": code, "message": message, "retryable": false } }));
        self.close(cid, true);
    }

    pub fn event(&mut self, cid: Option<Cid>, ty: &str, body: Value) {
        if let Some(cid) = cid {
            self.send_control(cid, json!({ "v": 1, "kind": "evt", "type": ty, "body": body }));
        }
    }

    /// A deferred response: the request leaves the in-flight count when it is answered.
    pub fn finish_request(&mut self, cid: Cid, id: &str, ty: &str, result: HResult<Value>) {
        if let Some(conn) = self.conns.get_mut(&cid) {
            conn.inflight = conn.inflight.saturating_sub(1);
        }
        match result {
            Ok(body) => self.respond(cid, id, ty, body),
            Err(error) => self.respond_error(cid, id, ty, &error),
        }
    }

    fn on_frames(&mut self, cid: Cid, frames: Vec<RawFrame>) {
        for raw in frames {
            if !self.conns.contains_key(&cid) {
                return;
            }
            let outcome = if raw.frame_type == FRAME_BINARY { self.on_binary(cid, &raw.body) } else { self.on_control(cid, &raw.body) };
            if let Err(FrameError(message)) = outcome {
                self.connection_error(cid, "E_FRAME", &message);
                return;
            }
        }
    }

    fn on_control(&mut self, cid: Cid, raw: &[u8]) -> Result<(), FrameError> {
        let parsed = frame::parse_control_body(raw).map(Value::Object);
        let Some(message) = parsed.filter(|m| self.schemas.validate("envelope.schema.json#/$defs/Envelope", m).is_none()) else {
            self.connection_error(cid, "E_SCHEMA", "body is not a valid envelope");
            return Ok(());
        };
        let kind = message["kind"].as_str().unwrap_or("");
        if kind == "res" {
            return Ok(());
        }
        let ty = message["type"].as_str().unwrap_or("").to_string();
        let body = message["body"].as_object().cloned().unwrap_or_default();
        let state = self.conns.get(&cid).map_or(CState::Connected, |c| c.state);
        if state == CState::Connected && !(kind == "req" && ty == "host.hello") {
            return Err(FrameError(format!("{ty} before host.hello")));
        }
        if kind == "evt" {
            if ty == "stream.ack" && state == CState::Active {
                self.on_stream_ack(cid, &body);
            }
            return Ok(());
        }
        let id = message["id"].as_str().unwrap_or("").to_string();
        let inflight = self.conns.get(&cid).map_or(0, |c| c.inflight);
        if ty != "host.hello" && inflight >= MAX_REQUESTS_IN_FLIGHT {
            self.respond_error(cid, &id, &ty, &fail("E_TOO_MANY_REQUESTS", "too many requests in flight"));
            return Ok(());
        }
        if let Some(conn) = self.conns.get_mut(&cid) {
            conn.inflight += 1;
        }
        let result = self.dispatch_checked(cid, &ty, &body, &id, state);
        if !matches!(result, Ok(Reply::Later))
            && let Some(conn) = self.conns.get_mut(&cid)
        {
            conn.inflight = conn.inflight.saturating_sub(1);
        }
        match result {
            Ok(Reply::Now(response)) => {
                let response_type = if ty == "host.hello" { "host.welcome" } else { ty.as_str() };
                self.respond(cid, &id, response_type, response);
            }
            Ok(Reply::Sent | Reply::Later) => {}
            Err(error) => {
                self.respond_error(cid, &id, &ty, &error);
                if error.code == "E_AUTH" || error.code == "E_FENCED" {
                    self.close(cid, true);
                }
            }
        }
        Ok(())
    }

    fn dispatch_checked(&mut self, cid: Cid, ty: &str, body: &Body, id: &str, state: CState) -> HResult<Reply> {
        let reference = format!("requests.schema.json#/$defs/{ty}");
        if !self.schemas.has(&reference) {
            return Err(fail("E_UNKNOWN_TYPE", format!("unknown request type {ty}")));
        }
        if let Some(error) = self.schemas.validate(&reference, &Value::Object(body.clone())) {
            return Err(fail("E_SCHEMA", error));
        }
        if state == CState::Readonly && !matches!(ty, "host.ping" | "session.list" | "host.drain") {
            return Err(fail_with(
                "E_PROTOCOL_MAJOR",
                format!("{ty} is not allowed on a read-only link"),
                json!({ "host_major": PROTOCOL_MAJOR, "guidance": "drain this host" }),
            ));
        }
        match ty {
            "host.hello" => self.hello(cid, body, id),
            "host.ping" => Ok(Reply::Now(json!({
                "host_instance_id": self.instance_id,
                "uptime_ms": self.started_mono.elapsed().as_millis() as u64,
                "mono_ms": self.started_mono.elapsed().as_secs_f64() * 1000.0,
                "sessions": self.live_count(),
                "model_state": self.model.state.name(),
            }))),
            "host.drain" => self.drain(get_str(body, "approval_id"), get_int(body, "grace_ms")).map(Reply::Now),
            "session.list" => {
                let sessions: Vec<Value> = self.sessions.values().map(Self::summary).collect();
                Ok(Reply::Now(json!({ "host_instance_id": self.instance_id, "sessions": sessions })))
            }
            "session.release" => self.release(body).map(Reply::Now),
            "pty.spawn" => self.spawn(body).map(Reply::Now),
            "pty.resize" => self.resize(body).map(Reply::Now),
            "pty.terminate" => self.terminate(body).map(Reply::Now),
            "lease.set" => self.lease_set(body).map(Reply::Now),
            "stream.subscribe" => self.subscribe(cid, body).map(Reply::Now),
            "stream.unsubscribe" => self.unsubscribe(cid, body).map(Reply::Now),
            "stream.snapshot" => self.snapshot(cid, body, id),
            _ => Err(fail("E_UNKNOWN_TYPE", format!("unknown request type {ty}"))),
        }
    }

    // -------------------------------------------------------------- handshake

    fn hello(&mut self, cid: Cid, body: &Body, id: &str) -> HResult<Reply> {
        if self.conns.get(&cid).is_none_or(|c| c.state != CState::Connected) {
            return Err(fail("E_INVALID_ARGUMENT", "host.hello already completed on this connection"));
        }
        // Constant-time compare (M2 section 3).
        if !constant_time_eq(get_str(body, "token").as_bytes(), &self.token) {
            self.log.write("auth_refused", json!({}));
            return Err(fail("E_AUTH", "token refused"));
        }
        if let Some(timer) = self.conns.get_mut(&cid).and_then(|c| c.hello_timer.take()) {
            self.clear_timer(timer);
        }
        let epoch = get_int(body, "controller_epoch").unwrap_or(0);
        let major = body.get("protocol").and_then(|p| p.get("major")).and_then(as_safe_integer).unwrap_or(-1);
        if epoch < 1 {
            return Err(fail("E_INVALID_ARGUMENT", "controller_epoch must be 1 or higher"));
        }
        let fenced = |highest: i64| fail_with("E_FENCED", "controller_epoch is below the highest seen", json!({ "highest_seen": highest }));
        if major != PROTOCOL_MAJOR as i64 {
            if epoch < self.highest_epoch {
                return Err(fenced(self.highest_epoch));
            }
            self.highest_epoch = self.highest_epoch.max(epoch);
            if let Some(conn) = self.conns.get_mut(&cid) {
                conn.state = CState::Readonly;
            }
            self.log.write("hello_readonly", json!({ "major": major, "controller_epoch": epoch }));
            let error = fail_with(
                "E_PROTOCOL_MAJOR",
                format!("host speaks major {PROTOCOL_MAJOR}"),
                json!({ "host_major": PROTOCOL_MAJOR, "guidance": "list sessions and request an approved drain, then start a matching host" }),
            );
            self.respond_error(cid, id, "host.hello", &error);
            return Ok(Reply::Sent);
        }
        if epoch < self.highest_epoch {
            self.log.write("hello_fenced", json!({ "controller_epoch": epoch, "highest_seen": self.highest_epoch }));
            return Err(fenced(self.highest_epoch));
        }
        self.highest_epoch = epoch;
        if let Some(previous) = self.controller.filter(|&p| p != cid) {
            self.event(Some(previous), "host.superseded", json!({ "by_epoch": epoch }));
            self.close(previous, true);
        }
        if let Some(conn) = self.conns.get_mut(&cid) {
            conn.state = CState::Active;
        }
        self.controller = Some(cid);
        self.log.write("controller_attached", json!({ "controller_epoch": epoch }));
        Ok(Reply::Now(json!({
            "protocol": protocol(),
            "host_instance_id": self.instance_id,
            "host": {
                "impl": "portable-pty",
                "version": env!("CARGO_PKG_VERSION"),
                "pid": std::process::id(),
                "started_at": self.started_at,
                "build": "rust-portable-pty-0.9.0",
            },
            "capabilities": [],
            "limits": limits(self.max_sessions),
            "highest_controller_epoch": self.highest_epoch,
            "model_state": self.model.state.name(),
        })))
    }

    // ---------------------------------------------------------- session table

    fn lookup(&self, body: &Body) -> HResult<Sid> {
        let session_id = get_str(body, "session_id");
        let Some(entry) = self.ids.get(session_id) else {
            return Err(fail("E_SESSION_UNKNOWN", "no such session_id"));
        };
        let epoch = get_int(body, "runtime_epoch").unwrap_or(-1);
        u32::try_from(epoch)
            .ok()
            .and_then(|e| entry.rows.get(&e).copied())
            .ok_or_else(|| fail_with("E_STALE_EPOCH", "runtime_epoch does not match a row", json!({ "highest_epoch": entry.highest })))
    }

    pub fn live_count(&self) -> usize {
        self.sessions.values().filter(|s| s.live()).count()
    }

    fn summary(s: &Session) -> Value {
        let final_seq = s.exit.as_ref().and_then(|e| e["final_seq"].as_u64());
        json!({
            "session_id": s.session_id,
            "runtime_epoch": s.epoch,
            "cols": s.dims.cols,
            "rows": s.dims.rows,
            "state": s.state.name(),
            "pid": s.pid,
            "started_at": s.started_at,
            "lease_gen": s.lease_gen,
            "last_input_seq": s.last_input_seq,
            "head_seq": s.ring.as_ref().map_or_else(|| final_seq.unwrap_or(0), |r| r.head),
            "oldest_seq": s.ring.as_ref().map_or_else(|| final_seq.unwrap_or(0) + 1, Ring::oldest),
            "model_applied_seq": if s.model.open { Some(s.model.applied) } else { None },
            "fidelity": s.fidelity,
            "reads_paused": s.reads_paused,
            "exit": s.exit,
        })
    }

    pub fn publish_state(&mut self, sid: Sid) {
        if let Some(s) = self.sessions.get(&sid) {
            let body = Self::summary(s);
            self.event(self.controller, "session.state", body);
        }
    }

    fn release(&mut self, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        let s = &self.sessions[&sid];
        if s.live() {
            return Err(fail("E_SESSION_RUNNING", format!("session is {}", s.state.name())));
        }
        self.remove_row(sid, "release");
        Ok(json!({}))
    }

    /// Frees an exited session's ring and ends its subscriptions. Rule O4: a
    /// subscription that has not reached stream.exit ends with an explicit
    /// stream.overrun, never silently.
    fn drop_stream(&mut self, sid: Sid) {
        let Some(s) = self.sessions.get(&sid) else { return };
        let head = s.ring.as_ref().map(|r| r.head);
        let key = s.key();
        let mut lagging = Vec::new();
        for (&cid, conn) in &mut self.conns {
            let Some(index) = conn.subs.iter().position(|sub| sub.sid == sid) else { continue };
            let sub = conn.subs.remove(index);
            if let Some(head) = head.filter(|&head| sub.next <= head) {
                lagging.push((cid, sub.next, head));
            }
        }
        for (cid, next, head) in lagging {
            let mut body = key.clone();
            body["lost_from_seq"] = json!(next);
            body["lost_through_seq"] = json!(head);
            body["head_seq"] = json!(head);
            self.event(Some(cid), "stream.overrun", body);
        }
        if let Some(s) = self.sessions.get_mut(&sid) {
            s.ring = None;
        }
        self.close_model(sid);
    }

    fn remove_row(&mut self, sid: Sid, why: &str) {
        self.drop_stream(sid);
        let Some(s) = self.sessions.remove(&sid) else { return };
        self.by_key.remove(&s.key_str);
        if let Some(entry) = self.ids.get_mut(&s.session_id) {
            entry.rows.remove(&s.epoch);
            // Eviction forgets the session entirely (M2 section 6).
            if why == "evicted" && entry.rows.is_empty() {
                self.ids.remove(&s.session_id);
            }
        }
        self.log.write("session_removed", json!({ "session_id": s.session_id, "runtime_epoch": s.epoch, "why": why }));
    }

    fn enforce_retention(&mut self) {
        let mut ended: Vec<(u64, Sid)> = self.sessions.iter().filter(|(_, s)| !s.live()).map(|(&sid, s)| (s.ended_order, sid)).collect();
        ended.sort_unstable();
        // Fewer records while many sessions live, so session.list stays inside one frame (KAI-178).
        let keep = retained_exits(self.live_count(), self.max_rows);
        while ended.len() > keep {
            let (_, sid) = ended.remove(0);
            self.remove_row(sid, "evicted");
        }
        // Streams are trimmed after this pass's pumps, so a burst of exits (many
        // sessions resolving together) reaches subscribers first.
        self.stream_trim_queued = true;
    }

    /// Only the newest max_retained_streams exited sessions keep a ring (M2 section 6).
    fn trim_streams(&mut self) {
        let mut with_stream: Vec<(u64, Sid)> =
            self.sessions.iter().filter(|(_, s)| !s.live() && s.ring.is_some()).map(|(&sid, s)| (s.ended_order, sid)).collect();
        with_stream.sort_unstable();
        let excess = with_stream.len().saturating_sub(MAX_RETAINED_STREAMS);
        for &(_, sid) in &with_stream[..excess] {
            self.drop_stream(sid);
        }
    }

    // ------------------------------------------------------------------ spawn

    fn spawn(&mut self, body: &Body) -> HResult<Value> {
        let session_id = get_str(body, "session_id").to_string();
        let epoch = check_u32(get_int(body, "runtime_epoch"), "runtime_epoch")?;
        let dims = check_dims(body)?;
        let lease_gen = check_u32(get_int(body, "lease_gen"), "lease_gen")?;
        let argv: Vec<String> =
            body.get("argv").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default();
        let cwd = get_str(body, "cwd").to_string();
        let env_map = body.get("env").and_then(Value::as_object).cloned().unwrap_or_default();
        let env: Vec<(String, String)> = env_map.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string())).collect();
        let model_spec = if self.config.model_process { body.get("model").filter(|m| !m.is_null()).cloned() } else { None };
        if argv.is_empty() {
            return Err(fail("E_INVALID_ARGUMENT", "argv is empty"));
        }
        let all = argv.iter().chain(std::iter::once(&cwd)).chain(env.iter().flat_map(|(k, v)| [k, v]));
        for value in all {
            if value.contains('\0') {
                return Err(fail("E_INVALID_ARGUMENT", "argv, cwd, and env must be valid UTF-8 without NUL"));
            }
        }
        if argv[0].is_empty() {
            return Err(fail("E_INVALID_ARGUMENT", "argv[0] is empty"));
        }
        if !std::path::Path::new(&cwd).is_absolute() {
            return Err(fail("E_INVALID_ARGUMENT", "cwd must be absolute"));
        }
        let pwd = env_map.get("PWD").and_then(Value::as_str);
        if !env_map.get("TERM").is_some_and(Value::is_string) || pwd != Some(cwd.as_str()) {
            return Err(fail("E_INVALID_ARGUMENT", "env must include TERM and a PWD equal to cwd"));
        }
        if env.iter().any(|(k, _)| k.is_empty() || k.contains('=')) {
            return Err(fail("E_INVALID_ARGUMENT", "env names must be non-empty and contain no '='"));
        }
        // Idempotency: a SHA-256 over the canonical request; no copy of env is kept.
        let canonical =
            json!([{ "session_id": session_id, "runtime_epoch": epoch }, { "cols": dims.cols, "rows": dims.rows }, argv, cwd, env, lease_gen, model_spec]);
        let hash: [u8; 32] = Sha256::digest(canonical.to_string().as_bytes()).into();
        let mut retry_failed = None;
        if let Some(entry) = self.ids.get(&session_id) {
            if epoch < entry.highest {
                return Err(fail_with("E_STALE_EPOCH", "runtime_epoch is below the highest recorded", json!({ "highest_epoch": entry.highest })));
            }
            if let Some(&sid) = entry.rows.get(&epoch) {
                let existing = &self.sessions[&sid];
                if existing.state != State::Failed {
                    if existing.hash != hash {
                        return Err(fail("E_SPAWN_CONFLICT", "same key with different parameters"));
                    }
                    return Ok(self.spawn_result(sid, false));
                }
                retry_failed = Some(sid);
            }
            for &sid in entry.rows.values() {
                let row = &self.sessions[&sid];
                if row.live() {
                    return Err(fail("E_SPAWN_CONFLICT", format!("runtime {} of this session is still {}", row.epoch, row.state.name())));
                }
            }
        }
        if self.draining.is_some() || self.os_stopping {
            return Err(fail("E_DRAINING", "host is draining"));
        }
        if self.live_count() >= self.max_sessions {
            return Err(fail("E_LIMIT_SESSIONS", format!("at max_sessions {}", self.max_sessions)));
        }
        if let Some(sid) = retry_failed {
            self.remove_row(sid, "retry_after_failed");
        }
        if self.model.state == crate::model::MState::Failed {
            self.model_reset("pty.spawn while failed");
        }
        let wanted = model_spec.is_some() && self.model.enabled;
        let sid = self.next_sid;
        self.next_sid.0 += 1;
        let key = key_str(&session_id, epoch);
        let fidelity = if wanted && self.model.state != crate::model::MState::Failed { "declared" } else { "none" };
        self.sessions.insert(
            sid,
            Session {
                session_id: session_id.clone(),
                rec_id: Id::from(session_id.as_str()),
                history_through: 0,
                stop_interrupted: false,
                epoch,
                key_str: key.clone(),
                hash,
                dims,
                state: State::Running,
                pid: None,
                started_at: iso_now(),
                lease_gen,
                last_input_seq: 0,
                ring: Some(Ring::new(RING_BYTES, dims)),
                exit: None,
                ended_order: 0,
                reads_paused: false,
                pause_reason: "none",
                fidelity,
                terminate: None,
                model: ModelLink { wanted, spec: model_spec, open: false, applied: 0, sent: 0, replay_through: 0 },
                pty: None,
                exit_status: (None, None),
            },
        );
        self.by_key.insert(key, sid);
        let entry = self.ids.entry(session_id.clone()).or_insert_with(|| IdEntry { highest: 0, rows: HashMap::new() });
        entry.highest = entry.highest.max(epoch);
        entry.rows.insert(epoch, sid);
        self.enforce_retention(); // One more live row may leave room for one exit record fewer.
        self.log.write("spawn", json!({ "session_id": session_id, "runtime_epoch": epoch, "cols": dims.cols, "rows": dims.rows, "argc": argv.len() }));
        // KAI-159 D3: a later generation's stream starts with the recorded history and a
        // divider, so every client's snapshot or replay shows it before the live output.
        if let Some(seed) = self.recorder.begin(&self.sessions[&sid].rec_id, epoch) {
            let mut through = 0;
            for chunk in seed.chunks(MAX_OUTPUT_CHUNK) {
                through = self.append(sid, EventKind::Output(Arc::from(chunk)));
            }
            if let Some(s) = self.sessions.get_mut(&sid) {
                s.history_through = through;
            }
            self.log.write("history_seeded", json!({ "session_id": session_id, "runtime_epoch": epoch, "history_through_seq": through }));
        }

        // Rule 5: cwd must be a directory, and argv[0] must resolve through env.PATH.
        let started = match std::fs::metadata(&cwd) {
            Ok(m) if !m.is_dir() => Err("ENOTDIR".to_string()),
            Err(e) => Err(errno_code(&e)),
            Ok(_) => resolve_executable(&argv[0], &cwd, &env),
        }
        .and_then(|exe| {
            PtyProc::spawn(
                SpawnSpec {
                    sid,
                    exe: &exe,
                    argv: &argv,
                    cwd: &cwd,
                    env: &env,
                    dims,
                    #[cfg(windows)]
                    history: self.sessions[&sid].history_through > 0,
                },
                &self.tx,
            )
        });
        let proc = match started {
            Ok(p) => p,
            Err(os_error) => {
                self.end_counter += 1;
                if let Some(s) = self.sessions.get_mut(&sid) {
                    s.state = State::Failed;
                    s.ended_order = self.end_counter;
                    s.ring = None;
                }
                self.recorder.end(&Id::from(session_id.as_str()), epoch, "spawn_failed");
                self.log.write("spawn_failed", json!({ "session_id": session_id, "runtime_epoch": epoch, "os_error": os_error }));
                self.publish_state(sid);
                self.enforce_retention();
                return Err(fail_with("E_SPAWN_FAILED", "spawn refused", json!({ "os_error": os_error })));
            }
        };
        if let Some(s) = self.sessions.get_mut(&sid) {
            s.pid = Some(proc.pid);
            s.pty = Some(proc);
        }
        if wanted && self.model.state == crate::model::MState::Ready {
            self.open_model(sid, false);
        }
        self.publish_state(sid);
        Ok(self.spawn_result(sid, true))
    }

    fn spawn_result(&self, sid: Sid, created: bool) -> Value {
        let s = &self.sessions[&sid];
        let mut result = json!({ "created": created, "state": s.state.name(), "pid": s.pid, "started_at": s.started_at });
        if s.history_through > 0 {
            // KAI-159: output at or below this seq is the recording's history and divider.
            result["history_through_seq"] = json!(s.history_through);
        }
        result
    }

    // ------------------------------------------------------------- PTY output

    fn on_pty_data(&mut self, sid: Sid, data: &[u8]) {
        let Some(s) = self.sessions.get(&sid) else { return };
        // Nothing follows stream.exit (rule O3); bytes read after it are dropped.
        if s.ring.is_none() || s.state == State::Exited {
            return;
        }
        let id = s.rec_id.clone();
        for chunk in data.chunks(MAX_OUTPUT_CHUNK) {
            let bytes: Arc<[u8]> = Arc::from(chunk);
            self.recorder.data(&id, &bytes);
            self.append(sid, EventKind::Output(bytes));
        }
    }

    /// Lowest pausing pointer: events after it must not be evicted (rule F1).
    pub fn pausing_pointer(&self, sid: Sid) -> Option<(u64, &'static str)> {
        let s = self.sessions.get(&sid)?;
        let mut best = if self.model_pointer_active(s) { Some((s.model.applied, "model")) } else { None };
        for conn in self.conns.values() {
            for sub in conn.subs.iter().filter(|sub| sub.sid == sid && sub.lossless) {
                if best.is_none_or(|(seq, _)| sub.acked < seq) {
                    best = Some((sub.acked, "subscriber"));
                }
            }
        }
        best
    }

    fn model_pointer_active(&self, s: &Session) -> bool {
        s.model.wanted && self.model.holds_pointer() && (s.model.open || self.model.state == crate::model::MState::Starting)
    }

    pub fn append(&mut self, sid: Sid, kind: EventKind) -> u64 {
        let pointer = self.pausing_pointer(sid);
        let Some(ring) = self.sessions.get_mut(&sid).and_then(|s| s.ring.as_mut()) else { return 0 };
        let seq = ring.append(kind, pointer.map_or(u64::MAX, |(seq, _)| seq));
        let oldest = ring.oldest();
        let mut overruns = Vec::new();
        let mut pumps = Vec::new();
        for (&cid, conn) in &self.conns {
            for sub in conn.subs.iter().filter(|sub| sub.sid == sid) {
                if !sub.lossless && sub.next < oldest {
                    overruns.push(cid);
                } else {
                    pumps.push(cid);
                }
            }
        }
        for cid in overruns {
            self.overrun(cid, sid);
        }
        for cid in pumps {
            self.queue_pump(cid);
        }
        self.queue_model_pump();
        self.review_flow(sid);
        seq
    }

    /// Rule F2: pause reads at ring_high, resume at ring_low. Only this session pauses.
    pub fn review_flow(&mut self, sid: Sid) {
        let pointer = self.pausing_pointer(sid);
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        let unapplied = match (&s.ring, pointer) {
            (Some(ring), Some((seq, _))) => ring.distance(seq),
            _ => 0,
        };
        let change = if !s.reads_paused && unapplied >= RING_HIGH && s.state != State::Exited {
            pointer.map(|(_, reason)| (true, reason))
        } else if s.reads_paused && (pointer.is_none() || unapplied <= RING_LOW) {
            Some((false, "none"))
        } else {
            None
        };
        let Some((paused, reason)) = change else { return };
        s.reads_paused = paused;
        s.pause_reason = reason;
        if let Some(pty) = &s.pty {
            pty.set_paused(paused);
        }
        let (session_id, key) = (s.session_id.clone(), s.key());
        self.log.write("flow", json!({ "session_id": session_id, "paused": paused, "reason": reason, "unapplied": unapplied }));
        let mut body = key;
        body["reads_paused"] = json!(paused);
        body["reason"] = json!(reason);
        body["unapplied_bytes"] = json!(unapplied);
        self.event(self.controller, "flow.state", body);
    }

    // ---------------------------------------------------------------- streams

    fn subscribe(&mut self, cid: Cid, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        let s = &self.sessions[&sid];
        let Some(ring) = s.ring.as_ref().filter(|_| s.state != State::Failed) else {
            let head = s.exit.as_ref().and_then(|e| e["final_seq"].as_u64()).unwrap_or(0);
            return Err(fail_with("E_SEQ_EXPIRED", "this session keeps no stream", json!({ "oldest_seq": 0, "head_seq": head })));
        };
        let (head, oldest) = (ring.head, ring.oldest());
        let first = match body.get("from_seq") {
            Some(Value::String(word)) if word == "latest" => head + 1,
            Some(Value::String(_)) => oldest,
            other => {
                let from = other.and_then(as_safe_integer).unwrap_or(0);
                if from < 1 {
                    return Err(fail("E_INVALID_ARGUMENT", "from_seq must be 1 or higher"));
                }
                let from = from as u64;
                if from < oldest {
                    return Err(fail_with("E_SEQ_EXPIRED", "from_seq has left the ring", json!({ "oldest_seq": oldest, "head_seq": head })));
                }
                if from > head + 1 {
                    return Err(fail("E_INVALID_ARGUMENT", "from_seq is beyond head_seq + 1"));
                }
                from
            }
        };
        let state = s.state.name();
        let dims = self.dims_at(sid, first);
        let sub = Sub { sid, lossless: get_str(body, "mode") == "lossless", focused: get_str(body, "priority") == "focused", next: first, acked: first - 1 };
        if let Some(conn) = self.conns.get_mut(&cid) {
            match conn.subs.iter_mut().find(|existing| existing.sid == sid) {
                Some(existing) => *existing = sub,
                None => conn.subs.push(sub),
            }
        }
        self.review_flow(sid);
        self.queue_pump(cid);
        Ok(json!({ "first_seq": first, "head_seq": head, "oldest_seq": oldest, "dims": { "cols": dims.cols, "rows": dims.rows }, "state": state }))
    }

    /// Dimensions in force just before `seq`.
    fn dims_at(&self, sid: Sid, seq: u64) -> Dims {
        let s = &self.sessions[&sid];
        let Some(ring) = &s.ring else { return s.dims };
        let mut dims = ring.dims_at_oldest;
        let mut at = ring.oldest();
        while at < seq && at <= ring.head {
            if let Some(EventKind::Resize(d)) = ring.get(at).map(|e| &e.kind) {
                dims = *d;
            }
            at += 1;
        }
        dims
    }

    fn unsubscribe(&mut self, cid: Cid, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        if let Some(conn) = self.conns.get_mut(&cid) {
            conn.subs.retain(|sub| sub.sid != sid);
        }
        self.review_flow(sid);
        Ok(json!({}))
    }

    fn on_stream_ack(&mut self, cid: Cid, body: &Body) {
        if self.schemas.validate("events.schema.json#/$defs/stream.ack", &Value::Object(body.clone())).is_some() {
            return;
        }
        let Some(&sid) = self.by_key.get(&key_str(get_str(body, "session_id"), get_int(body, "runtime_epoch").unwrap_or(-1))) else { return };
        let through = get_int(body, "through_seq").unwrap_or(0);
        let Some(sub) = self.conns.get_mut(&cid).and_then(|c| c.subs.iter_mut().find(|sub| sub.sid == sid)) else { return };
        let through = (through.max(0) as u64).min(sub.next - 1);
        if through > sub.acked {
            sub.acked = through;
            if sub.lossless {
                self.review_flow(sid);
            }
        }
    }

    fn overrun(&mut self, cid: Cid, sid: Sid) {
        let Some(conn) = self.conns.get_mut(&cid) else { return };
        let Some(index) = conn.subs.iter().position(|sub| sub.sid == sid) else { return };
        let sub = conn.subs.remove(index);
        let s = &self.sessions[&sid];
        let (oldest, head) = s.ring.as_ref().map_or((sub.next + 1, 0), |r| (r.oldest(), r.head));
        let mut body = s.key();
        body["lost_from_seq"] = json!(sub.next);
        body["lost_through_seq"] = json!(oldest - 1);
        body["head_seq"] = json!(head);
        self.event(Some(cid), "stream.overrun", body);
    }

    pub fn queue_pump(&mut self, cid: Cid) {
        if !self.pumps.contains(&cid) {
            self.pumps.push(cid);
        }
    }

    fn run_pumps(&mut self) {
        while !self.pumps.is_empty() {
            for cid in std::mem::take(&mut self.pumps) {
                self.pump(cid);
            }
        }
        if self.model_pump_queued {
            self.model_pump_queued = false;
            self.pump_model();
        }
    }

    fn pick(&mut self, cid: Cid) -> Option<usize> {
        let sessions = &self.sessions;
        let conn = self.conns.get_mut(&cid)?;
        let ready = |sub: &Sub| sessions.get(&sub.sid).and_then(|s| s.ring.as_ref()).is_some_and(|r| sub.next <= r.head);
        let classes = if conn.prefer_focused { [true, false] } else { [false, true] };
        for focused in classes {
            let members: Vec<usize> = conn.subs.iter().enumerate().filter(|(_, sub)| sub.focused == focused).map(|(i, _)| i).collect();
            let slot = usize::from(!focused);
            for step in 0..members.len() {
                let index = (conn.rr[slot] + step) % members.len();
                if ready(&conn.subs[members[index]]) {
                    conn.rr[slot] = index + 1;
                    conn.prefer_focused = !focused;
                    return Some(members[index]);
                }
            }
        }
        None
    }

    /// Section 8.3: focused and normal subscriptions take turns, one event each, within socket_send_budget.
    fn pump(&mut self, cid: Cid) {
        loop {
            let Some(conn) = self.conns.get(&cid) else { return };
            if conn.out.queued() >= SOCKET_SEND_BUDGET {
                if conn.out.notify_below(SOCKET_SEND_BUDGET) {
                    continue;
                }
                return;
            }
            let Some(index) = self.pick(cid) else { return };
            let conn = &self.conns[&cid];
            let sub = &conn.subs[index];
            let s = &self.sessions[&sub.sid];
            let Some(ring) = s.ring.as_ref() else { return };
            if sub.next < ring.oldest() {
                let sid = sub.sid;
                self.overrun(cid, sid);
                continue;
            }
            let Some(event) = ring.get(sub.next) else { return };
            let bytes = match &event.kind {
                EventKind::Output(payload) => frame::encode_binary(BIN_OUTPUT, 0, &s.session_id, s.epoch, event.seq, payload),
                EventKind::Resize(d) => frame::encode_control(&json!({ "v": 1, "kind": "evt", "type": "stream.resize", "body": {
                    "session_id": s.session_id, "runtime_epoch": s.epoch, "cols": d.cols, "rows": d.rows, "seq": event.seq } })),
                EventKind::Exit(exit) => frame::encode_control(&json!({ "v": 1, "kind": "evt", "type": "stream.exit", "body": {
                    "session_id": s.session_id, "runtime_epoch": s.epoch, "seq": event.seq, "exit": exit } })),
            };
            conn.out.push(bytes);
            if let Some(sub) = self.conns.get_mut(&cid).map(|c| &mut c.subs[index]) {
                sub.next += 1;
            }
        }
    }

    // ------------------------------------------------------------------ input

    #[expect(clippy::expect_used, reason = "lookup found this session and nothing here removes one")]
    fn on_binary(&mut self, cid: Cid, body: &[u8]) -> Result<(), FrameError> {
        let state = self.conns.get(&cid).map_or(CState::Connected, |c| c.state);
        if state == CState::Connected {
            return Err(FrameError("binary frame before host.hello".into()));
        }
        let f = frame::parse_binary(body)?;
        frame::check_binary_rules(&f, &[BIN_INPUT])?;
        let key = json!({ "session_id": f.session_id, "runtime_epoch": f.runtime_epoch });
        let ack_key = (f.session_id.clone(), f.runtime_epoch);
        if state != CState::Active {
            self.input_ack(cid, &ack_key, key, 0, Some("E_PROTOCOL_MAJOR"));
            return Ok(());
        }
        let mut lookup_body = Body::new();
        lookup_body.insert("session_id".into(), json!(f.session_id));
        lookup_body.insert("runtime_epoch".into(), json!(f.runtime_epoch));
        let sid = match self.lookup(&lookup_body) {
            Ok(sid) => sid,
            Err(error) => {
                self.input_ack(cid, &ack_key, key, 0, Some(error.code));
                return Ok(());
            }
        };
        let s = &self.sessions[&sid];
        let last = s.last_input_seq;
        let refusal = if s.state != State::Running {
            Some("E_SESSION_EXITED")
        } else if f.position <= last {
            self.input_ack(cid, &ack_key, key, last, None);
            return Ok(());
        } else if f.lease_gen != s.lease_gen {
            Some("E_LEASE_FENCED")
        } else if f.position != last + 1 {
            Some("E_INPUT_GAP")
        } else if s.pty.as_ref().map_or(0, |p| p.input.queued()) + f.payload.len() > INPUT_WINDOW {
            Some("E_INPUT_WINDOW")
        } else {
            None
        };
        if refusal.is_some() {
            self.input_ack(cid, &ack_key, key, last, refusal);
            return Ok(());
        }
        let s = self.sessions.get_mut(&sid).expect("looked up");
        s.last_input_seq = f.position;
        if !s.write_input(f.payload) {
            let id = s.session_id.clone();
            self.log.write("input_write_failed", json!({ "session_id": id }));
        }
        self.input_ack(cid, &ack_key, key, f.position, None);
        Ok(())
    }

    /// pty.input_ack, batched at most every 10 ms; an error is sent at once, replacing the batch.
    fn input_ack(&mut self, cid: Cid, ack_key: &(String, u32), key: Value, through: u64, error: Option<&str>) {
        let name = key_str(&ack_key.0, ack_key.1);
        let Some(conn) = self.conns.get_mut(&cid) else { return };
        match error {
            None => {
                if let Some(batch) = conn.acks.get_mut(&name) {
                    batch.through = through;
                    return;
                }
                let timer = self.set_timer(Duration::from_millis(10), Timer::Ack(cid, name.clone()));
                if let Some(conn) = self.conns.get_mut(&cid) {
                    conn.acks.insert(name, AckBatch { key, through, timer });
                }
            }
            Some(code) => {
                if let Some(batch) = conn.acks.remove(&name) {
                    self.clear_timer(batch.timer);
                }
                self.log.write("input_refused", json!({ "session_id": ack_key.0, "code": code }));
                let mut body = key;
                body["through_input_seq"] = json!(through);
                body["error"] = json!(code);
                self.event(Some(cid), "pty.input_ack", body);
            }
        }
    }

    fn flush_ack(&mut self, cid: Cid, name: &str, timer: TimerKey) {
        let Some(conn) = self.conns.get_mut(&cid) else { return };
        if conn.acks.get(name).is_none_or(|b| b.timer != timer) {
            return;
        }
        let Some(batch) = conn.acks.remove(name) else { return };
        let mut body = batch.key;
        body["through_input_seq"] = json!(batch.through);
        self.event(Some(cid), "pty.input_ack", body);
    }

    // ------------------------------------------------------- resize and lease

    fn running(&self, sid: Sid) -> HResult<()> {
        let s = &self.sessions[&sid];
        if s.state != State::Running {
            return Err(fail("E_SESSION_EXITED", format!("session is {}", s.state.name())));
        }
        Ok(())
    }

    #[expect(clippy::expect_used, reason = "lookup found this session and nothing here removes one")]
    fn resize(&mut self, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        self.running(sid)?;
        let s = &self.sessions[&sid];
        if get_int(body, "lease_gen") != Some(i64::from(s.lease_gen)) {
            return Err(fail_with("E_LEASE_FENCED", "lease_gen is stale", json!({ "lease_gen": s.lease_gen })));
        }
        let dims = check_dims(body)?;
        // Rule O2: apply and append in one step, so later reads follow the resize.
        let s = self.sessions.get_mut(&sid).expect("looked up");
        if let Some(pty) = &s.pty {
            pty.resize(dims);
        }
        s.dims = dims;
        let seq = self.append(sid, EventKind::Resize(dims));
        Ok(json!({ "seq": seq }))
    }

    #[expect(clippy::expect_used, reason = "lookup found this session and nothing here removes one")]
    fn lease_set(&mut self, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        self.running(sid)?;
        let lease_gen = check_u32(get_int(body, "lease_gen"), "lease_gen")?;
        let s = self.sessions.get_mut(&sid).expect("looked up");
        if lease_gen < s.lease_gen {
            return Err(fail_with("E_LEASE_FENCED", "lease_gen is below the current generation", json!({ "lease_gen": s.lease_gen })));
        }
        s.lease_gen = lease_gen;
        Ok(json!({ "lease_gen": lease_gen }))
    }

    // ------------------------------------------------------------ termination

    fn terminate(&mut self, body: &Body) -> HResult<Value> {
        let sid = self.lookup(body)?;
        let grace = check_grace(if body.contains_key("grace_ms") { get_int(body, "grace_ms") } else { Some(1_000) })?;
        let s = &self.sessions[&sid];
        if matches!(s.state, State::Exited | State::Failed) {
            return Err(fail("E_SESSION_EXITED", format!("session is {}", s.state.name())));
        }
        if s.state == State::Running {
            let reason = if self.draining.is_some() { "host_drain" } else { "terminated" };
            self.begin_terminate(sid, grace, reason);
        }
        Ok(json!({ "state": "terminating" }))
    }

    fn begin_terminate(&mut self, sid: Sid, grace_ms: u64, reason: &'static str) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        if s.terminate.is_some() || !s.live() {
            return;
        }
        s.terminate = Some(TermState { reason });
        let publish = s.state == State::Running;
        if publish {
            s.state = State::Terminating;
        }
        let (session_id, epoch, pid) = (s.session_id.clone(), s.epoch, s.pid);
        if let (Some(pid), Some(pty)) = (pid, &s.pty) {
            // Step 1: SIGHUP then SIGTERM to the process group.
            #[cfg(unix)]
            {
                procs::signal_group(pid, libc::SIGHUP);
                procs::signal_group(pid, libc::SIGTERM);
            }
            // Windows has no signals: watch_terminate closes the console, which tells
            // every attached program to end.
            #[cfg(windows)]
            let _ = pid;
            pty.watch_terminate(sid, Duration::from_millis(grace_ms), &self.tx);
        }
        if publish {
            self.publish_state(sid);
        }
        self.log.write("terminate", json!({ "session_id": session_id, "runtime_epoch": epoch, "grace_ms": grace_ms, "reason": reason }));
    }

    fn on_child_exit(&mut self, sid: Sid, code: Option<i32>, signal: Option<i32>) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        s.state = State::Exiting;
        s.exit_status = (code, signal);
        // Accepted input still queued would be echoed into the output queue after the
        // exit check (pty.rs settle_and_drain); the command that would read it is gone.
        if let Some(pty) = &s.pty {
            pty.input.abort();
        }
        self.publish_state(sid);
    }

    /// Exit order (M2 section 7.6): append stream.exit last, then close the PTY.
    #[expect(clippy::expect_used, reason = "the session was read above and nothing here removes one")]
    fn finish_exit(&mut self, sid: Sid, survivors: Vec<i32>, output_complete: Option<bool>, walk_failed: bool) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        let (code, signal) = s.exit_status;
        let signal_text = signal.map(procs::signal_name);
        let reason = match (&s.terminate, &signal_text) {
            (Some(t), _) => t.reason,
            // The OS stop's own Ctrl-C ended it (KAI-159): the host caused this exit, not a crash.
            (None, Some(_)) if s.stop_interrupted => "host_drain",
            (None, Some(_)) => "killed",
            (None, None) => "exited",
        };
        let exit = json!({
            "reason": reason,
            "exit_code": if signal_text.is_some() { None } else { code },
            "signal": signal_text,
            "output_complete": output_complete,
            "tree_clean": if walk_failed { None } else { Some(survivors.is_empty()) },
            "survivors": survivors,
            "final_seq": s.ring.as_ref().map_or(0, |r| r.head) + 1,
        });
        s.reads_paused = false;
        s.pause_reason = "none";
        self.append(sid, EventKind::Exit(exit.clone()));
        self.end_counter += 1;
        let s = self.sessions.get_mut(&sid).expect("present");
        s.exit = Some(exit.clone());
        s.state = State::Exited;
        s.ended_order = self.end_counter;
        if let Some(pty) = s.pty.take() {
            pty.close();
        }
        let end_reason = if self.os_stopping { "os_stop" } else { reason };
        self.recorder.end(&s.rec_id, s.epoch, end_reason);
        self.log.write(
            "exit",
            json!({
                "session_id": s.session_id, "runtime_epoch": s.epoch, "reason": reason,
                "exit_code": exit["exit_code"], "signal": exit["signal"], "output_complete": output_complete,
                "tree_clean": exit["tree_clean"], "survivors": exit["survivors"].as_array().map_or(0, Vec::len),
            }),
        );
        self.publish_state(sid);
        self.enforce_retention();
        if self.draining.is_some() {
            let remaining = self.live_count();
            self.event(self.controller, "host.draining", json!({ "remaining": remaining }));
            self.maybe_finish_drain();
        } else if self.os_stopping && self.live_count() == 0 {
            // Every session answered its interrupt by exiting: drain without waiting.
            self.os_stop_drain();
        }
        if self.live_count() == 0 && self.model.state == crate::model::MState::Failed {
            self.model_reset("last session ended");
        }
    }

    // ------------------------------------------------------------------ drain

    fn drain(&mut self, approval_id: &str, grace_ms: Option<i64>) -> HResult<Value> {
        if let Some(response) = &self.draining {
            return Ok(response.clone());
        }
        let grace = check_grace(grace_ms)?;
        let live: Vec<Sid> = self.sessions.iter().filter(|(_, s)| s.live()).map(|(&sid, _)| sid).collect();
        let response = json!({ "sessions": live.len() });
        self.draining = Some(response.clone());
        self.log.write("drain", json!({ "approval_id": approval_id, "grace_ms": grace, "sessions": live.len() }));
        for sid in live {
            self.begin_terminate(sid, grace, "host_drain");
        }
        self.set_timer(Duration::ZERO, Timer::DrainRecheck);
        Ok(response)
    }

    pub fn maybe_finish_drain(&mut self) {
        if self.draining.is_none() || self.stopped || self.live_count() > 0 {
            return;
        }
        if let Some(conn) = self.controller.and_then(|cid| self.conns.get(&cid)) {
            if !conn.out.notify_below(1) {
                return;
            }
            // A stream subscriber may still be catching up on stream.exit events.
            let behind = conn.subs.iter().any(|sub| self.sessions.get(&sub.sid).and_then(|s| s.ring.as_ref()).is_some_and(|r| sub.next <= r.head));
            if behind {
                self.set_timer(Duration::from_millis(10), Timer::DrainRecheck);
                return;
            }
        }
        self.stopped = true;
        self.model_stop(1_000);
    }

    /// Runs once kairos-term has stopped: the last step of a drain.
    pub fn exit_drained(&mut self) -> ! {
        self.recorder.flush(Duration::from_millis(RECORD_FLUSH_MS));
        self.log.write("stopped", json!({ "code": 0 }));
        for conn in self.conns.values() {
            conn.out.close();
        }
        let until = Instant::now() + Duration::from_millis(500);
        while Instant::now() < until && self.conns.values().any(|c| c.out.queued() > 0) {
            std::thread::sleep(Duration::from_millis(5));
        }
        // A named pipe ends with the process; only a socket leaves a file.
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.config.endpoint);
        std::process::exit(0);
    }

    /// The OS asked the host to stop (KAI-159 D4 fallback): interrupt every running
    /// session with Ctrl-C, give it OS_STOP_INTERRUPT_MS to stop its work or exit, then
    /// run the drain with its unchanged 1 s grace.
    fn os_stop(&mut self, signal: &str) {
        self.log.write("os_stop", json!({ "signal": signal, "approval_id": "os_stop" }));
        if self.os_stopping || self.draining.is_some() {
            return;
        }
        self.os_stopping = true;
        let running: Vec<Sid> = self.sessions.iter().filter(|(_, s)| s.state == State::Running && s.pty.is_some()).map(|(&sid, _)| sid).collect();
        for &sid in &running {
            if let Some(s) = self.sessions.get_mut(&sid) {
                s.stop_interrupted = true;
                s.write_input(vec![INTERRUPT]);
            }
        }
        self.log.write("os_stop_interrupt", json!({ "sessions": running.len(), "wait_ms": OS_STOP_INTERRUPT_MS }));
        if running.is_empty() {
            self.os_stop_drain();
        } else {
            self.set_timer(Duration::from_millis(OS_STOP_INTERRUPT_MS), Timer::OsStopDrain);
        }
    }

    fn os_stop_drain(&mut self) {
        if self.draining.is_none() {
            let _ = self.drain("os_stop", Some(1_000));
        }
    }

    // -------------------------------------------------------------- snapshot

    fn snapshot(&mut self, cid: Cid, body: &Body, id: &str) -> HResult<Reply> {
        let sid = self.lookup(body)?;
        let max_bytes = get_int(body, "max_bytes").unwrap_or(0);
        let wait_ms = get_int(body, "wait_ms").unwrap_or(-1);
        if !(1..=8_388_608).contains(&max_bytes) || !(0..=500).contains(&wait_ms) {
            return Err(fail("E_INVALID_ARGUMENT", "max_bytes must be 1 to 8,388,608 and wait_ms 0 to 500"));
        }
        let s = &self.sessions[&sid];
        if s.state == State::Failed {
            return Err(fail_with("E_SEQ_EXPIRED", "a failed session keeps no stream", json!({ "oldest_seq": 0, "head_seq": 0 })));
        }
        if !s.model.open || !self.model.enabled {
            let mut error = fail("E_MODEL_UNAVAILABLE", format!("no model for this session (model {})", self.model.state.name()));
            error.retryable = self.model.state == crate::model::MState::Restarting;
            return Err(error);
        }
        if self.conns.get(&cid).is_some_and(|c| c.snapshots.contains_key(&sid)) {
            return Err(fail("E_TOO_MANY_REQUESTS", "a snapshot is already in flight for this session"));
        }
        let mut request = s.key();
        let timer = self.set_timer(Duration::from_millis(wait_ms as u64 + 10_000), Timer::Flight(cid, sid));
        if let Some(conn) = self.conns.get_mut(&cid) {
            conn.snapshots.insert(sid, Flight { remaining: 0, index: 0, timer });
        }
        request["max_bytes"] = json!(max_bytes);
        request["wait_ms"] = json!(wait_ms);
        self.model_request("model.snapshot", request, wait_ms as u64 + 5_000, crate::model::Pending::Snapshot { cid, id: id.to_string(), sid, timer });
        Ok(Reply::Later)
    }

    /// Ends a snapshot flight that the model answered or refused.
    pub fn end_flight(&mut self, cid: Cid, sid: Sid, timer: TimerKey) {
        if let Some(conn) = self.conns.get_mut(&cid)
            && conn.snapshots.get(&sid).is_some_and(|f| f.timer == timer)
        {
            conn.snapshots.remove(&sid);
        }
        self.clear_timer(timer);
    }

    pub fn session_by_key(&self, key: &str) -> Option<Sid> {
        self.by_key.get(key).copied()
    }

    pub fn write_reply(&mut self, sid: Sid, payload: Vec<u8>) {
        if let Some(s) = self.sessions.get(&sid) {
            s.write_input(payload);
        }
    }
}

fn conn_reader(cid: Cid, mut stream: Stream, tx: Tx) {
    let mut decoder = FrameDecoder::default();
    let mut buf = vec![0u8; 65_536];
    loop {
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => match decoder.push(&buf[..n]) {
                Ok(frames) if frames.is_empty() => {}
                Ok(frames) => {
                    if tx.send(Msg::ConnFrames(cid, frames)).is_err() {
                        return;
                    }
                }
                Err(FrameError(message)) => {
                    let _ = tx.send(Msg::ConnFrameError(cid, message));
                    return;
                }
            },
        }
    }
    let _ = tx.send(Msg::ConnClosed(cid));
}

#[cfg(windows)]
fn errno_code(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "EACCES".into(),
        std::io::ErrorKind::NotADirectory => "ENOTDIR".into(),
        _ => "ENOENT".into(),
    }
}

#[cfg(windows)]
fn resolve_executable(name: &str, cwd: &str, env: &[(String, String)]) -> Result<std::path::PathBuf, String> {
    use crate::win_command::env_get;
    crate::pty::resolve_executable(name, cwd, env_get(env, "PATH"), env_get(env, "PATHEXT"))
}

#[cfg(unix)]
fn errno_code(error: &std::io::Error) -> String {
    match error.raw_os_error() {
        Some(libc::EACCES) => "EACCES".into(),
        Some(libc::ENOTDIR) => "ENOTDIR".into(),
        Some(n) if n != libc::ENOENT => format!("E{n}"),
        _ => "ENOENT".into(),
    }
}

/// Rule 5: argv[0] resolves through env.PATH, or relative to cwd when it holds a separator.
#[cfg(unix)]
fn resolve_executable(name: &str, cwd: &str, env: &[(String, String)]) -> Result<std::path::PathBuf, String> {
    let path = env.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.as_str());
    let base = std::path::Path::new(cwd);
    let candidates: Vec<std::path::PathBuf> = if name.contains('/') {
        vec![base.join(name)]
    } else {
        path.unwrap_or("").split(':').filter(|d| !d.is_empty()).map(|dir| base.join(dir).join(name)).collect()
    };
    let mut error = "ENOENT".to_string();
    for candidate in candidates {
        match std::fs::metadata(&candidate) {
            Ok(m) if !m.is_file() => error = "EACCES".into(),
            Ok(_) => {
                let Ok(c) = std::ffi::CString::new(candidate.as_os_str().as_encoded_bytes()) else { continue };
                // SAFETY: access(2) reads a valid NUL-terminated path.
                if unsafe { libc::access(c.as_ptr(), libc::X_OK) } == 0 {
                    return Ok(candidate);
                }
                if std::io::Error::last_os_error().raw_os_error() == Some(libc::EACCES) {
                    error = "EACCES".into();
                }
            }
            Err(e) if e.raw_os_error() == Some(libc::EACCES) => error = "EACCES".into(),
            Err(_) => {}
        }
    }
    Err(error)
}
