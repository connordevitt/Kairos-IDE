// M2 section 9: supervises kairos-term, one child per host, over its stdin and
// stdout with section 4 frames. The host never parses terminal bytes; it only
// forwards feeds, replies, and snapshot chunks. Mirrors services/kairos-pty/src/model.ts.
use crate::frame::{self, BIN_FLAG_REPLAY, BIN_MODEL_FEED, BIN_MODEL_REPLY, BIN_SNAPSHOT_CHUNK, FRAME_BINARY, FrameDecoder, FrameError, RawFrame};
use crate::host::{Host, HostError, State, Timer, TimerKey, fail, key_str};
use crate::ids::{Cid, Generation, Sid};
use crate::limits::{PING_INTERVAL_MS, SOCKET_SEND_BUDGET};
use crate::msg::Msg;
use crate::queue::OutQueue;
use crate::ring::EventKind;
use crate::schema::as_safe_integer;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const BACKOFF_MS: [u64; 3] = [100, 1_000, 5_000];
const CRASH_WINDOW: Duration = Duration::from_millis(60_000);
const RESET_AFTER: Duration = Duration::from_millis(60_000);
const STDERR_BUDGET: usize = 64 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum MState {
    Disabled,
    Starting,
    Ready,
    Restarting,
    Failed,
}

impl MState {
    pub fn name(self) -> &'static str {
        match self {
            MState::Disabled => "disabled",
            MState::Starting => "starting",
            MState::Ready => "ready",
            MState::Restarting => "restarting",
            MState::Failed => "failed",
        }
    }
}

pub enum Pending {
    Hello { generation: Generation, after_crash: bool },
    Ping { generation: Generation },
    Open { sid: Sid },
    Ignore,
    Snapshot { cid: Cid, id: String, sid: Sid, timer: TimerKey },
}

pub struct ModelSup {
    pub enabled: bool,
    pub state: MState,
    pub restarts: u64,
    /// Increments per kairos-term process, so messages from an old one are ignored.
    pub generation: Generation,
    pid: Option<i32>,
    alive: bool,
    stdin: Option<OutQueue>,
    pending: HashMap<String, (Pending, TimerKey)>,
    next_id: u64,
    crashes: Vec<Instant>,
    missed_pings: u32,
    restart_timer: Option<TimerKey>,
    reset_timer: Option<TimerKey>,
    stderr_window: Option<Instant>,
    stderr_bytes: usize,
    stopping: bool,
}

impl ModelSup {
    pub fn new(enabled: bool) -> ModelSup {
        ModelSup {
            enabled,
            state: if enabled { MState::Starting } else { MState::Disabled },
            restarts: 0,
            generation: Generation(0),
            pid: None,
            alive: false,
            stdin: None,
            pending: HashMap::new(),
            next_id: 1,
            crashes: Vec::new(),
            missed_pings: 0,
            restart_timer: None,
            reset_timer: None,
            stderr_window: None,
            stderr_bytes: 0,
            stopping: false,
        }
    }

    /// The model pointer pauses reads only while a model is starting or ready (rule F6).
    pub fn holds_pointer(&self) -> bool {
        matches!(self.state, MState::Starting | MState::Ready)
    }

    /// True while the model's stdin has room within socket_send_budget.
    fn writable(&self) -> bool {
        self.state == MState::Ready && self.stdin.as_ref().is_some_and(|q| q.queued() < SOCKET_SEND_BUDGET)
    }
}

/// The signal that ended the process; Windows has none.
fn exit_signal(status: std::process::ExitStatus) -> Option<i32> {
    #[cfg(unix)]
    return std::os::unix::process::ExitStatusExt::signal(&status);
    #[cfg(windows)]
    return crate::win_command::decode_exit(status.code().unwrap_or(0) as u32).1;
}

fn model_error(message: impl Into<String>, retryable: bool) -> HostError {
    let mut error = fail("E_MODEL_UNAVAILABLE", message);
    error.retryable = retryable;
    error
}

fn stream_reader<R: Read + Send + 'static>(generation: Generation, mut source: R, tx: crate::msg::Tx, stdout: bool) {
    let mut decoder = FrameDecoder::default();
    let mut buf = vec![0u8; 65_536];
    loop {
        match source.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) if !stdout => {
                if tx.send(Msg::ModelStderr(generation, buf[..n].to_vec())).is_err() {
                    return;
                }
            }
            Ok(n) => match decoder.push(&buf[..n]) {
                Ok(frames) if frames.is_empty() => {}
                Ok(frames) => {
                    if tx.send(Msg::ModelFrames(generation, frames)).is_err() {
                        return;
                    }
                }
                Err(FrameError(message)) => {
                    let _ = tx.send(Msg::ModelFrameError(generation, message));
                    return;
                }
            },
        }
    }
}

impl Host {
    pub fn model_start(&mut self) {
        if self.model.state == MState::Disabled || self.model.stopping {
            return;
        }
        let next = if self.model.state == MState::Restarting { MState::Restarting } else { MState::Starting };
        self.set_model_state(next);
        self.model.generation.0 += 1;
        let generation = self.model.generation;
        self.model.missed_pings = 0;
        let (Some(node), Some(entry)) = (self.config.node_path.clone(), self.config.model_entry.clone()) else { return };
        let mut command = Command::new(node);
        command.arg(entry).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        // CREATE_NO_WINDOW: the model must not open a console window of its own.
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x0800_0000);
        let spawned = command.spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(e) => {
                self.model.alive = true;
                self.model_crash(generation, &format!("spawn failed: {}", e.kind()));
                return;
            }
        };
        self.model.pid = Some(child.id() as i32);
        self.model.alive = true;
        let (stdin, stdout, stderr) = (child.stdin.take(), child.stdout.take(), child.stderr.take());
        let tx = self.tx.clone();
        self.model.stdin = stdin.map(|sink| {
            OutQueue::start(
                "kpty-model-in",
                sink,
                move || {
                    let _ = tx.send(Msg::ModelWritable(generation));
                },
                || {},
            )
        });
        if let Some(out) = stdout {
            let tx = self.tx.clone();
            let _ = std::thread::Builder::new().name("kpty-model-out".into()).spawn(move || stream_reader(generation, out, tx, true));
        }
        if let Some(err) = stderr {
            let tx = self.tx.clone();
            let _ = std::thread::Builder::new().name("kpty-model-err".into()).spawn(move || stream_reader(generation, err, tx, false));
        }
        let tx = self.tx.clone();
        let _ = std::thread::Builder::new().name("kpty-model-wait".into()).spawn(move || {
            let why = match child.wait() {
                Ok(status) => format!("exit code {:?} signal {:?}", status.code(), exit_signal(status)),
                Err(e) => format!("wait failed: {}", e.kind()),
            };
            let _ = tx.send(Msg::ModelExited(generation, why));
        });
        let after_crash = self.model.restarts > 0;
        let workers = std::thread::available_parallelism().map_or(1, std::num::NonZero::get).saturating_sub(1).clamp(1, 4);
        let body = json!({ "protocol": crate::limits::protocol(), "host_instance_id": self.instance_id, "workers": workers });
        self.model_request("model.hello", body, 5_000, Pending::Hello { generation, after_crash });
    }

    fn set_model_state(&mut self, state: MState) {
        if self.model.state != state {
            self.model.state = state;
            self.on_model_state(state);
        }
    }

    /// Sends a request; its outcome arrives through `settle`.
    pub fn model_request(&mut self, ty: &str, body: Value, timeout_ms: u64, pending: Pending) {
        let Some(stdin) = self.model.stdin.clone().filter(|_| self.model.alive) else {
            let retryable = self.model.state == MState::Restarting;
            let state = self.model.state.name();
            self.settle(pending, Err(model_error(format!("model is {state}"), retryable)));
            return;
        };
        let id = format!("h{}", self.model.next_id);
        self.model.next_id += 1;
        let timer = self.set_timer(Duration::from_millis(timeout_ms), Timer::ModelRequest(id.clone()));
        self.model.pending.insert(id.clone(), (pending, timer));
        stdin.push(frame::encode_control(&json!({ "v": 1, "kind": "req", "id": id, "type": ty, "body": body })));
    }

    pub fn model_request_timeout(&mut self, id: &str) {
        if let Some((pending, _)) = self.model.pending.remove(id) {
            self.settle(pending, Err(model_error("model request timed out", true)));
        }
    }

    fn settle(&mut self, pending: Pending, result: Result<Value, HostError>) {
        match pending {
            Pending::Hello { generation, after_crash } => {
                if generation != self.model.generation {
                    return;
                }
                match result {
                    Ok(body) => {
                        let pid = body.get("pid").and_then(as_safe_integer);
                        self.log.write("model_ready", json!({ "pid": pid, "restarts": self.model.restarts }));
                        self.set_model_state(MState::Ready);
                        self.set_timer(Duration::from_millis(PING_INTERVAL_MS), Timer::ModelPing(generation));
                        self.on_model_ready(after_crash);
                    }
                    Err(_) => self.model_crash(generation, "model.hello failed"),
                }
            }
            Pending::Ping { generation } => {
                if result.is_ok() && generation == self.model.generation {
                    self.model.missed_pings = 0;
                }
            }
            Pending::Open { sid } => {
                if result.is_err() {
                    if let Some(s) = self.sessions.get_mut(&sid) {
                        s.model.open = false;
                        s.fidelity = "none";
                    }
                    self.publish_state(sid);
                    self.review_flow(sid);
                }
            }
            Pending::Ignore => {}
            Pending::Snapshot { cid, id, sid, timer } => match result {
                Ok(body) => {
                    let bytes = body.get("snapshot").and_then(|m| m.get("bytes")).and_then(Value::as_i64).unwrap_or(0);
                    if let Some(flight) = self.conns.get_mut(&cid).and_then(|c| c.snapshots.get_mut(&sid)).filter(|f| f.timer == timer) {
                        flight.remaining = bytes;
                    }
                    if bytes <= 0 {
                        self.end_flight(cid, sid, timer);
                    }
                    let snapshot = body.get("snapshot").cloned().unwrap_or(Value::Null);
                    self.finish_request(cid, &id, "stream.snapshot", Ok(json!({ "snapshot": snapshot })));
                }
                Err(error) => {
                    self.end_flight(cid, sid, timer);
                    self.finish_request(cid, &id, "stream.snapshot", Err(error));
                }
            },
        }
    }

    pub fn model_ping_tick(&mut self, generation: Generation) {
        if generation != self.model.generation || self.model.state != MState::Ready {
            return;
        }
        if self.model.missed_pings >= 3 {
            self.model_crash(generation, "three missed model.ping replies");
            return;
        }
        self.model.missed_pings += 1;
        self.model_request("model.ping", json!({}), 30_000, Pending::Ping { generation });
        self.set_timer(Duration::from_millis(PING_INTERVAL_MS), Timer::ModelPing(generation));
    }

    /// Kills the current kairos-term and runs crash recovery.
    pub fn model_crash(&mut self, generation: Generation, reason: &str) {
        if generation != self.model.generation || !self.model.alive {
            return;
        }
        if let Some(pid) = self.model.pid {
            crate::procs::kill_process(pid);
        }
        self.on_model_crash(generation, reason);
    }

    pub fn model_exited(&mut self, generation: Generation, why: &str) {
        if generation != self.model.generation {
            return;
        }
        if self.model.stopping {
            self.model.alive = false;
            self.exit_drained();
        }
        self.on_model_crash(generation, why);
    }

    fn on_model_crash(&mut self, generation: Generation, reason: &str) {
        if generation != self.model.generation || !self.model.alive {
            return;
        }
        self.model.alive = false;
        self.model.pid = None;
        if let Some(stdin) = self.model.stdin.take() {
            stdin.abort();
        }
        let pending: Vec<(Pending, TimerKey)> = self.model.pending.drain().map(|(_, p)| p).collect();
        for (p, timer) in pending {
            self.clear_timer(timer);
            self.settle(p, Err(model_error("model channel closed", true)));
        }
        if self.model.stopping {
            return;
        }
        let now = Instant::now();
        self.model.crashes.retain(|&at| now.duration_since(at) < CRASH_WINDOW);
        self.model.crashes.push(now);
        self.model.restarts += 1;
        let recent = self.model.crashes.len();
        self.log.write("model_crash", json!({ "reason": reason, "restarts": self.model.restarts, "recent": recent }));
        if recent >= 4 {
            self.set_model_state(MState::Failed);
            self.on_model_outage();
            if let Some(timer) = self.model.reset_timer.take() {
                self.clear_timer(timer);
            }
            self.model.reset_timer = Some(self.set_timer(RESET_AFTER, Timer::ModelReset));
            return;
        }
        self.set_model_state(MState::Restarting);
        self.on_model_outage();
        let delay = BACKOFF_MS.get(recent - 1).copied().unwrap_or(5_000);
        self.model.restart_timer = Some(self.set_timer(Duration::from_millis(delay), Timer::ModelRestart));
    }

    pub fn model_restart_due(&mut self, key: TimerKey) {
        if self.model.restart_timer == Some(key) {
            self.model.restart_timer = None;
            self.model_start();
        }
    }

    pub fn model_reset_due(&mut self, key: TimerKey) {
        if self.model.reset_timer == Some(key) {
            self.model.reset_timer = None;
            self.model_reset("60 s in failed");
        }
    }

    /// A full model reset (M2 section 9): cold-start kairos-term and re-open every live session.
    pub fn model_reset(&mut self, why: &str) {
        if self.model.state != MState::Failed || self.model.stopping {
            return;
        }
        self.log.write("model_reset", json!({ "why": why }));
        self.model.crashes.clear();
        self.set_model_state(MState::Restarting);
        self.model_start();
    }

    /// Closes kairos-term's stdin and waits up to `wait_ms` for it, then exits the host.
    pub fn model_stop(&mut self, wait_ms: u64) {
        self.model.stopping = true;
        for timer in [self.model.restart_timer.take(), self.model.reset_timer.take()].into_iter().flatten() {
            self.clear_timer(timer);
        }
        if !self.model.alive {
            self.exit_drained();
        }
        if let Some(stdin) = &self.model.stdin {
            stdin.close();
        }
        let generation = self.model.generation;
        self.set_timer(Duration::from_millis(wait_ms), Timer::ModelStopKill(generation));
    }

    pub fn model_stop_kill(&mut self, generation: Generation) {
        if generation == self.model.generation && self.model.alive {
            if let Some(pid) = self.model.pid {
                crate::procs::kill_process(pid);
            }
            self.exit_drained();
        }
    }

    pub fn model_stderr(&mut self, generation: Generation, bytes: &[u8]) {
        if generation != self.model.generation {
            return;
        }
        let now = Instant::now();
        if self.model.stderr_window.is_none_or(|start| now.duration_since(start) > Duration::from_secs(60)) {
            self.model.stderr_window = Some(now);
            self.model.stderr_bytes = 0;
        }
        if self.model.stderr_bytes >= STDERR_BUDGET {
            return;
        }
        let allowed = &bytes[..bytes.len().min(STDERR_BUDGET - self.model.stderr_bytes)];
        self.model.stderr_bytes += allowed.len();
        let text: String = String::from_utf8_lossy(allowed).chars().take(2_000).collect();
        self.log.write("model_stderr", json!({ "bytes": allowed.len(), "text": text }));
    }

    pub fn model_frames(&mut self, generation: Generation, frames: Vec<RawFrame>) {
        for raw in frames {
            if generation != self.model.generation || !self.model.alive {
                return;
            }
            if let Err(message) = self.model_frame(raw) {
                self.model_crash(generation, &format!("model frame error: {message}"));
                return;
            }
        }
    }

    fn model_frame(&mut self, raw: RawFrame) -> Result<(), String> {
        if raw.frame_type == FRAME_BINARY {
            let f = frame::parse_binary(&raw.body).map_err(|e| e.0)?;
            frame::check_binary_rules(&f, &[BIN_MODEL_REPLY, BIN_SNAPSHOT_CHUNK]).map_err(|e| e.0)?;
            let Some(sid) = self.session_by_key(&key_str(&f.session_id, f.runtime_epoch)) else { return Ok(()) };
            if f.bin_type == BIN_MODEL_REPLY {
                self.on_model_reply(sid, f.position, f.payload);
            } else {
                self.on_model_chunk(sid, f.position, f.payload);
            }
            return Ok(());
        }
        let message = frame::parse_control_body(&raw.body).map(Value::Object);
        let Some(message) = message.filter(|m| self.schemas.validate("envelope.schema.json#/$defs/Envelope", m).is_none()) else {
            return Err("model sent an invalid envelope".into());
        };
        let body = message.get("body").cloned().unwrap_or_else(|| json!({}));
        match message["kind"].as_str() {
            Some("res") => {
                let id = message["id"].as_str().unwrap_or("");
                let Some((pending, timer)) = self.model.pending.remove(id) else { return Ok(()) };
                self.clear_timer(timer);
                let result = if message["ok"] == json!(true) {
                    Ok(body)
                } else {
                    let e = &message["error"];
                    Err(HostError {
                        code: leak_code(e["code"].as_str().unwrap_or("E_MODEL_UNAVAILABLE")),
                        message: e["message"].as_str().unwrap_or("").to_string(),
                        retryable: e["retryable"].as_bool().unwrap_or(false),
                        details: e.get("details").cloned(),
                    })
                };
                self.settle(pending, result);
            }
            Some("evt") => {
                let ty = message["type"].as_str().unwrap_or("");
                let reference = format!("model.schema.json#/$defs/{ty}");
                if !self.schemas.has(&reference) || self.schemas.validate(&reference, &body).is_some() {
                    return Ok(());
                }
                let key = key_str(body["session_id"].as_str().unwrap_or(""), body["runtime_epoch"].as_i64().unwrap_or(-1));
                let Some(sid) = self.session_by_key(&key) else { return Ok(()) };
                if ty == "model.applied" {
                    self.on_model_applied(sid, body["through_seq"].as_i64().unwrap_or(0).max(0) as u64);
                } else if ty == "model.status" {
                    let fidelity = if body["fidelity"] == "gap" { "gap" } else { "declared" };
                    self.on_model_status(sid, fidelity);
                }
            }
            _ => {}
        }
        Ok(())
    }

    // ------------------------------------------------------- host-side events

    fn on_model_state(&mut self, state: MState) {
        let restarts = self.model.restarts;
        self.event(self.controller, "model.state", json!({ "state": state.name(), "restarts": restarts }));
        if state != MState::Failed {
            return;
        }
        let affected: Vec<Sid> = self.sessions.iter().filter(|(_, s)| s.live() && s.model.wanted && s.fidelity != "none").map(|(&sid, _)| sid).collect();
        for sid in affected {
            if let Some(s) = self.sessions.get_mut(&sid) {
                s.fidelity = "none";
                s.model.open = false;
            }
            self.publish_state(sid);
        }
    }

    /// Crash recovery steps 3 to 5, or the first open of sessions queued while starting.
    fn on_model_ready(&mut self, after_crash: bool) {
        let ready: Vec<Sid> = self
            .sessions
            .iter()
            .filter(|(_, s)| s.model.wanted && s.ring.is_some() && !s.model.open && (s.live() || after_crash))
            .map(|(&sid, _)| sid)
            .collect();
        for sid in ready {
            self.open_model(sid, after_crash);
        }
        self.queue_model_pump();
    }

    pub fn open_model(&mut self, sid: Sid, after_crash: bool) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        let (Some(ring), Some(spec)) = (&s.ring, s.model.spec.clone()) else { return };
        let first = ring.oldest();
        let gap = first > 1 || s.fidelity == "gap";
        let fidelity = if gap { "gap" } else { "declared" };
        let dims = ring.dims_at_oldest;
        let head = ring.head;
        s.model.open = true;
        s.model.applied = first - 1;
        s.model.sent = first - 1;
        s.model.replay_through = if after_crash { head } else { 0 };
        let before = s.fidelity;
        s.fidelity = fidelity;
        let mut body = s.key();
        let key = s.key();
        body["cols"] = json!(dims.cols);
        body["rows"] = json!(dims.rows);
        body["first_seq"] = json!(first);
        body["fidelity"] = json!(fidelity);
        body["scrollback_lines"] = spec.get("scrollback_lines").cloned().unwrap_or(Value::Null);
        body["palette"] = spec.get("palette").cloned().unwrap_or(Value::Null);
        self.model_request("model.open", body, 5_000, Pending::Open { sid });
        if gap && after_crash {
            let mut reset = key;
            reset["lost_through_seq"] = json!(first - 1);
            reset["fidelity"] = json!("gap");
            self.event(self.controller, "model.reset", reset);
        }
        if self.sessions.get(&sid).is_some_and(|s| s.fidelity != before) {
            self.publish_state(sid);
        }
    }

    pub fn close_model(&mut self, sid: Sid) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        if s.model.open {
            s.model.open = false;
            let key = s.key();
            self.model_request("model.close", key, 5_000, Pending::Ignore);
        }
    }

    fn on_model_outage(&mut self) {
        // Rule F6: release the model pointer, so PTY reads continue.
        let all: Vec<Sid> = self.sessions.keys().copied().collect();
        for sid in all {
            if let Some(s) = self.sessions.get_mut(&sid) {
                s.model.open = false;
            }
            self.review_flow(sid);
        }
    }

    fn on_model_applied(&mut self, sid: Sid, through: u64) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        if !s.model.open {
            return;
        }
        s.model.applied = s.model.applied.max(through.min(s.model.sent));
        // stream.exit has no model message, so it counts as applied with the event before it.
        let next_is_exit = s.ring.as_ref().and_then(|r| r.get(s.model.sent)).is_some_and(|e| matches!(e.kind, EventKind::Exit(_)));
        if s.model.applied + 1 == s.model.sent && next_is_exit {
            s.model.applied = s.model.sent;
        }
        self.review_flow(sid);
    }

    fn on_model_status(&mut self, sid: Sid, fidelity: &'static str) {
        let Some(s) = self.sessions.get_mut(&sid) else { return };
        if !s.model.open || s.fidelity == fidelity || s.fidelity == "gap" {
            return;
        }
        s.fidelity = fidelity;
        self.publish_state(sid);
    }

    fn on_model_reply(&mut self, sid: Sid, after_seq: u64, payload: Vec<u8>) {
        let Some(s) = self.sessions.get(&sid) else { return };
        if s.state != State::Running || after_seq <= s.model.replay_through {
            return;
        }
        self.write_reply(sid, payload);
    }

    fn on_model_chunk(&mut self, sid: Sid, index: u64, payload: Vec<u8>) {
        let Some(cid) = self.controller else { return };
        let Some(s) = self.sessions.get(&sid) else { return };
        let bytes = frame::encode_binary(BIN_SNAPSHOT_CHUNK, 0, &s.session_id, s.epoch, index, &payload);
        let Some(conn) = self.conns.get_mut(&cid) else { return };
        let Some(flight) = conn.snapshots.get_mut(&sid) else { return };
        if flight.index != index {
            return;
        }
        conn.out.push(bytes);
        flight.index += 1;
        flight.remaining -= payload.len() as i64;
        if flight.remaining <= 0 {
            let timer = flight.timer;
            self.end_flight(cid, sid, timer);
        }
    }

    pub fn queue_model_pump(&mut self) {
        if self.model.state == MState::Ready {
            self.model_pump_queued = true;
        }
    }

    /// Feeds every ring event in order (section 9, feed rules).
    pub fn pump_model(&mut self) {
        let Some(stdin) = self.model.stdin.clone() else { return };
        let mut progress = true;
        while progress && self.model.writable() {
            progress = false;
            for s in self.sessions.values_mut() {
                if !self.model.writable() {
                    break;
                }
                let Some(ring) = &s.ring else { continue };
                if !s.model.open || s.model.sent >= ring.head {
                    continue;
                }
                let seq = s.model.sent + 1;
                s.model.sent = seq;
                progress = true;
                let Some(event) = ring.get(seq) else { continue };
                match &event.kind {
                    EventKind::Output(payload) => {
                        let flags = if seq <= s.model.replay_through { BIN_FLAG_REPLAY } else { 0 };
                        stdin.push(frame::encode_binary(BIN_MODEL_FEED, flags, &s.session_id, s.epoch, seq, payload));
                    }
                    EventKind::Resize(d) => {
                        let body = json!({ "session_id": s.session_id, "runtime_epoch": s.epoch, "cols": d.cols, "rows": d.rows, "seq": seq });
                        stdin.push(frame::encode_control(&json!({ "v": 1, "kind": "evt", "type": "model.resize", "body": body })));
                    }
                    EventKind::Exit(_) => {
                        // stream.exit has no model message; it counts as applied once sent.
                        if s.model.applied + 1 == seq {
                            s.model.applied = seq;
                        }
                    }
                }
            }
        }
        // Always re-arm: the queue can drain below the budget between the
        // loop's writable() guard and here, and an exit that skips the arm
        // leaves the feed unpumped with reads paused on the model pointer —
        // a permanent stall (KAI-062). notify_below answers true when the
        // queue is already below the mark, which re-queues the pump at once.
        if self.model.state == MState::Ready && stdin.notify_below(SOCKET_SEND_BUDGET) {
            self.model_pump_queued = true;
        }
    }
}

/// Error codes are a closed set in M2 section 12; a model code outside it is reported as unavailable.
fn leak_code(code: &str) -> &'static str {
    const CODES: [&str; 23] = [
        "E_FRAME",
        "E_SCHEMA",
        "E_UNKNOWN_TYPE",
        "E_PROTOCOL_MAJOR",
        "E_AUTH",
        "E_FENCED",
        "E_TOO_MANY_REQUESTS",
        "E_INVALID_ARGUMENT",
        "E_SESSION_UNKNOWN",
        "E_STALE_EPOCH",
        "E_SESSION_EXITED",
        "E_SESSION_RUNNING",
        "E_SPAWN_CONFLICT",
        "E_SPAWN_FAILED",
        "E_LIMIT_SESSIONS",
        "E_LEASE_FENCED",
        "E_INPUT_GAP",
        "E_INPUT_WINDOW",
        "E_SEQ_EXPIRED",
        "E_MODEL_UNAVAILABLE",
        "E_SNAPSHOT_UNFAITHFUL",
        "E_DRAINING",
        "E_INTERNAL",
    ];
    CODES.iter().copied().find(|c| *c == code).unwrap_or("E_MODEL_UNAVAILABLE")
}
