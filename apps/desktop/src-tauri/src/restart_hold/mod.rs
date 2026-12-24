// KAI-159 lane 4 (decision D4): when macOS restarts, logs out, or shuts down,
// Kairos.app holds its own quit while kairosd closes every agent safely
// (`session.suspend_for_restart`), then lets the quit continue.
//
// The macOS glue is in `macos.rs`: it records NSWorkspaceWillPowerOffNotification
// and answers applicationShouldTerminate: on tao's delegate with
// NSTerminateLater while a hold runs. This file is the platform-neutral part:
// the hold decision, the quit-reason codes, the time budget, and the kairosd
// exchange, so each has a unit test without AppKit.
//
// An ordinary quit (Cmd-Q, the menu, `osascript ... to quit`) never holds and
// leaves every agent running (B8: kairosd and its agents outlive the app).
//
// Only the macOS glue calls the platform-neutral part, so elsewhere it is unused
// outside its tests.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[cfg(target_os = "macos")]
mod macos;

use std::io::Write;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::ksp::{self, RelayError};
use crate::lifecycle::support::Endpoint;

/// `session.suspend_for_restart`'s default `deadline_ms` (lane 2: 1000 to 15000).
pub const SUSPEND_DEADLINE_MS: u64 = 10_000;
const SUSPEND_DEADLINE_MIN_MS: u64 = 1_000;

/// The longest the app holds a restart: kairosd's suspend deadline, plus the
/// `hello` exchange (`ksp::HELLO_TIMEOUT`, 2 s) and one second for the reply to
/// travel back. When it runs out the app replies YES whatever kairosd did, so a
/// silent or stuck kairosd never blocks the restart.
pub const HOLD_CAP: Duration = Duration::from_millis(SUSPEND_DEADLINE_MS + 3_000);

/// The watchdog replies this long after the cap if the worker has not, in case
/// the worker itself is stuck.
pub const WATCHDOG_SLACK: Duration = Duration::from_millis(500);

/// How long a power-off notification makes the next quit a hold. macOS sends
/// no "power-off cancelled" notification: when another app refuses the restart,
/// a later Cmd-Q must not suspend every agent, so the notification goes stale.
pub const POWER_OFF_WINDOW: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reason {
    Restart,
    Logout,
    Shutdown,
}

impl Reason {
    /// The `reason` lane 2's request takes.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Restart => "restart",
            Self::Logout => "logout",
            Self::Shutdown => "shutdown",
        }
    }

    /// The end of the hold window's sentence.
    pub fn before(self) -> &'static str {
        match self {
            Self::Restart => "before restart",
            Self::Logout => "before logging out",
            Self::Shutdown => "before shutdown",
        }
    }
}

/// The quit Apple event's `keyAEQuitReason` ('why?') attribute, set by
/// loginwindow (AERegistry.h): kAERestart 'rest', kAEShowRestartDialog 'rrst',
/// kAEShutDown 'shut', kAEShowShutdownDialog 'rsdn', kAELogOut 'logo',
/// kAEReallyLogOut 'rlgo'. A plain quit event has no reason.
pub const KEY_AE_QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

pub fn reason_from_quit_code(code: u32) -> Option<Reason> {
    match &code.to_be_bytes() {
        b"rest" | b"rrst" => Some(Reason::Restart),
        b"shut" | b"rsdn" => Some(Reason::Shutdown),
        b"logo" | b"rlgo" => Some(Reason::Logout),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    /// NSTerminateNow: an ordinary quit; agents keep running.
    QuitNow,
    /// NSTerminateLater, and start a hold for this reason.
    Hold(Reason),
    /// NSTerminateLater again: a hold already runs and will reply.
    AlreadyHolding,
}

/// What applicationShouldTerminate: answers. `power_off_at` is when the last
/// NSWorkspaceWillPowerOffNotification arrived; `quit_reason` comes from the
/// quit Apple event, when there is one. The notification does not say which of
/// restart, logout, or shutdown is coming, so without a quit reason a hold is a
/// restart (the case D1 resumes from; kairosd treats all three alike).
pub fn decide(power_off_at: Option<Instant>, now: Instant, quit_reason: Option<Reason>, holding: bool) -> Decision {
    if holding {
        return Decision::AlreadyHolding;
    }
    if let Some(reason) = quit_reason {
        return Decision::Hold(reason);
    }
    match power_off_at {
        Some(at) if now.saturating_duration_since(at) <= POWER_OFF_WINDOW => Decision::Hold(Reason::Restart),
        _ => Decision::QuitNow,
    }
}

/// The hold window's text. `agents` is None until kairosd answers the count.
pub fn hold_message(agents: Option<usize>, reason: Reason) -> String {
    match agents {
        Some(0) => format!("No agents to close; finishing up {}", reason.before()),
        Some(1) => format!("Closing 1 agent safely {}", reason.before()),
        Some(n) => format!("Closing {n} agents safely {}", reason.before()),
        None => format!("Closing agents safely {}", reason.before()),
    }
}

/// The suspend request's `deadline_ms`: the default, shortened so kairosd's own
/// deadline ends before the hold cap does, and never below lane 2's minimum.
pub fn suspend_deadline_ms(left: Duration) -> u64 {
    let margin = Duration::from_millis(1_000);
    let budget = left.saturating_sub(margin).as_millis() as u64;
    budget.clamp(SUSPEND_DEADLINE_MIN_MS, SUSPEND_DEADLINE_MS)
}

/// A canonical lowercase UUIDv7 for `command_id` (RFC 9562), from the clock and
/// /dev/urandom. The app needs one per hold, so no uuid crate.
pub fn uuid_v7() -> String {
    let millis = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    let mut bytes = [0u8; 16];
    let random = std::fs::File::open("/dev/urandom").and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes[6..]));
    if random.is_err() {
        // Uniqueness only matters per command; the clock's nanoseconds suffice.
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.subsec_nanos());
        bytes[6..10].copy_from_slice(&nanos.to_be_bytes());
        bytes[10..14].copy_from_slice(&std::process::id().to_be_bytes());
    }
    bytes[..6].copy_from_slice(&millis.to_be_bytes()[2..]);
    bytes[6] = 0x70 | (bytes[6] & 0x0f);
    bytes[8] = 0x80 | (bytes[8] & 0x3f);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// The two kairosd calls a hold makes, behind a trait so tests run without a socket.
pub trait Kairosd {
    /// Live agent sessions (`starting` or `running`), for the window's count.
    fn live_sessions(&mut self, deadline: Instant) -> Result<usize, RelayError>;
    /// `session.suspend_for_restart`; its result body.
    fn suspend(&mut self, reason: Reason, deadline_ms: u64, deadline: Instant) -> Result<Value, RelayError>;
}

impl Kairosd for ksp::Client {
    fn live_sessions(&mut self, deadline: Instant) -> Result<usize, RelayError> {
        let mut count = 0;
        let mut cursor: Option<Value> = None;
        loop {
            let mut body = json!({ "states": ["starting", "running"] });
            if let Some(cursor) = cursor.take() {
                body["cursor"] = cursor;
            }
            let page = self.call("session.list", body, deadline)?;
            count += page["sessions"].as_array().map_or(0, Vec::len);
            match page.get("next_cursor") {
                Some(next) if !next.is_null() => cursor = Some(next.clone()),
                _ => return Ok(count),
            }
        }
    }

    fn suspend(&mut self, reason: Reason, deadline_ms: u64, deadline: Instant) -> Result<Value, RelayError> {
        self.call("session.suspend_for_restart", json!({ "command_id": uuid_v7(), "deadline_ms": deadline_ms, "reason": reason.as_str() }), deadline)
    }
}

/// What one hold did, for the log.
#[derive(Debug, Clone, PartialEq)]
pub struct Outcome {
    pub reason: Reason,
    pub agents: Option<usize>,
    pub deadline_ms: Option<u64>,
    pub result: Result<Value, Value>,
    pub elapsed_ms: u128,
}

impl Outcome {
    pub fn to_json(&self) -> Value {
        let mut line = json!({
            "event": "hold",
            "reason": self.reason.as_str(),
            "agents": self.agents,
            "deadline_ms": self.deadline_ms,
            "elapsed_ms": self.elapsed_ms,
        });
        match &self.result {
            Ok(body) => line["result"] = body.clone(),
            Err(error) => line["error"] = error.clone(),
        }
        line
    }
}

/// One hold, from the worker thread: connect, count the live sessions (then
/// `show` the count), ask kairosd to suspend, and return. Every step ends by
/// `started + HOLD_CAP`. With kairosd down nothing is live to close: the
/// result is the connect error and the quit goes on at once (kairos-pty's own
/// SIGTERM path, lane 3, covers sessions in that case).
pub fn run<K: Kairosd>(connect: impl FnOnce() -> Result<K, RelayError>, reason: Reason, started: Instant, mut show: impl FnMut(Option<usize>)) -> Outcome {
    let cap = started + HOLD_CAP;
    let done = |agents, deadline_ms, result: Result<Value, RelayError>| Outcome {
        reason,
        agents,
        deadline_ms,
        result: result.map_err(|e| e.0),
        elapsed_ms: started.elapsed().as_millis(),
    };
    let mut kairosd = match connect() {
        Ok(kairosd) => kairosd,
        Err(error) => return done(None, None, Err(error)),
    };
    // The count is only for the window: a failure shows "Closing agents" and goes on.
    let agents = kairosd.live_sessions(cap).ok();
    show(agents);
    let deadline_ms = suspend_deadline_ms(cap.saturating_duration_since(Instant::now()));
    let result = kairosd.suspend(reason, deadline_ms, cap);
    done(agents, Some(deadline_ms), result)
}

/// The connect step for `run`: the shell's own endpoint.
pub fn connect(endpoint: &Endpoint) -> Result<ksp::Client, RelayError> {
    ksp::Client::connect(endpoint)
}

/// Appends one JSON line to `<support>/logs/restart-hold.log`. Best effort: a
/// restart never waits on the log.
pub fn log_line(logs: &Path, mut line: Value) {
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
    line["at_ms"] = json!(at);
    eprintln!("kairos restart-hold: {line}");
    let _ = std::fs::create_dir_all(logs);
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(logs.join("restart-hold.log")) {
        let _ = writeln!(file, "{line}");
    }
}

/// Installs the hold on macOS (observer and delegate method). Elsewhere a no-op.
#[cfg_attr(not(target_os = "macos"), expect(clippy::unnecessary_wraps, reason = "only the macOS install can fail"))]
pub fn install() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return macos::install();
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

/// The probe build's drill hook (`KAIROS_PROBE_POWER_OFF`): see `macos::probe_quit`.
#[cfg(all(feature = "probe", target_os = "macos"))]
pub use macos::start_probe;

#[cfg(test)]
mod tests;
