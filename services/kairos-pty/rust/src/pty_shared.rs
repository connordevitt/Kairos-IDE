// The parts of one session's exit order and read flow that do not depend on the
// OS: the reader's pause and credit, the drain timer, and rule 4's verdict.
// pty.rs (Unix PTY) and pty_windows.rs (ConPTY) build on them.
use crate::ids::Sid;
use crate::ring::Dims;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub const READ_CHUNK: usize = 65_536;
/// Bytes a reader may have sent that the core has not yet appended. Without this
/// bound, readers outrun the core under floods: the channel grows without limit
/// and every request waits behind it.
pub const INFLIGHT_CAP: usize = 2 * READ_CHUNK;
pub const TREE_POLL: Duration = Duration::from_millis(50);
pub const FORCE_DEADLINE: Duration = Duration::from_millis(1_000);
/// After the command exits, how long session processes get to finish (most die
/// of the hangup) before the host stops the rest (SIGSTOP on Unix) or reads on.
pub const EXIT_SETTLE: Duration = Duration::from_millis(100);
pub const DRAIN_POLL: Duration = Duration::from_millis(10);

pub struct SpawnSpec<'a> {
    pub sid: Sid,
    pub exe: &'a std::path::Path,
    pub argv: &'a [String],
    pub cwd: &'a str,
    pub env: &'a [(String, String)],
    pub dims: Dims,
    /// The stream already holds recorded history, so a Windows console must not draw over it.
    #[cfg(windows)]
    pub history: bool,
}

/// Reads stop while `paused` (rule F2) or while `inflight` is at the cap. Both
/// count as held time, which the drain timer does not charge (M2 section 7.6).
pub struct PauseState {
    pub paused: bool,
    pub inflight: usize,
    pub since: Option<Instant>,
    pub total: Duration,
}

impl PauseState {
    pub fn held(&self) -> bool {
        self.paused || self.inflight >= INFLIGHT_CAP
    }

    /// Opens or closes the held interval after `paused` or `inflight` changed.
    pub fn account(&mut self) {
        match (self.held(), self.since) {
            (true, None) => self.since = Some(Instant::now()),
            (false, Some(since)) => {
                self.total += since.elapsed();
                self.since = None;
            }
            _ => {}
        }
    }
}

/// PTY output on its way to the core. Dropping it, handled or not, returns its
/// bytes to the reader's in-flight budget.
pub struct PtyChunk {
    pub data: Vec<u8>,
    pub shared: Arc<PtyShared>,
}

impl Drop for PtyChunk {
    fn drop(&mut self) {
        if let Ok(mut p) = self.shared.pause.lock() {
            p.inflight = p.inflight.saturating_sub(self.data.len());
            p.account();
            if !p.held() {
                self.shared.pause_cv.notify_all();
            }
        }
    }
}

pub struct PtyShared {
    pub pause: Mutex<PauseState>,
    pub pause_cv: Condvar,
    pub eof: Mutex<bool>,
    pub eof_cv: Condvar,
    pub stop: AtomicBool,
    pub exiting: AtomicBool,
    pub exited: AtomicBool,
    /// When `pty.terminate` asked, and its grace.
    pub term: Mutex<Option<(Instant, Duration)>>,
}

impl PtyShared {
    pub fn new() -> PtyShared {
        PtyShared {
            pause: Mutex::new(PauseState { paused: false, inflight: 0, since: None, total: Duration::ZERO }),
            pause_cv: Condvar::new(),
            eof: Mutex::new(false),
            eof_cv: Condvar::new(),
            stop: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            exited: AtomicBool::new(false),
            term: Mutex::new(None),
        }
    }

    pub fn paused_total(&self) -> Duration {
        self.pause.lock().map(|p| p.total + p.since.map_or(Duration::ZERO, |s| s.elapsed())).unwrap_or_default()
    }

    #[cfg_attr(windows, allow(dead_code))]
    pub fn eof(&self) -> bool {
        self.eof.lock().map_or(true, |e| *e)
    }

    /// Reads were never held, by F2 or by the in-flight cap: rule 4 "never paused".
    /// The cap counts too, because it stops reads exactly as a pause does.
    pub fn never_held(&self) -> bool {
        self.pause.lock().is_ok_and(|p| p.total.is_zero() && p.since.is_none())
    }
}

/// The exit_drain_ms timer of M2 section 7.6 step 2: one budget from the
/// command's exit to EOF, shared by the settle and the wait after the release.
/// Time with reads held is not charged.
pub struct DrainTimer {
    pub start: Instant,
    pub held_at_start: Duration,
    pub budget: Duration,
}

impl DrainTimer {
    pub fn start(shared: &PtyShared) -> Self {
        DrainTimer { start: Instant::now(), held_at_start: shared.paused_total(), budget: Duration::from_millis(crate::limits::EXIT_DRAIN_MS) }
    }

    pub fn remaining(&self, shared: &PtyShared) -> Duration {
        let held = shared.paused_total().saturating_sub(self.held_at_start);
        self.budget.saturating_sub(self.start.elapsed().saturating_sub(held))
    }
}

/// M2 section 7.6 rule 4. `false`: exit_drain_ms expired before EOF. `true`:
/// EOF, and either the verified check passed and the keeper's release took
/// effect, or reads were never held. `null`: EOF without either.
pub fn exit_verdict(verified: Option<bool>, reaped: bool, eof_in_time: bool, never_held: bool) -> Option<bool> {
    if verified == Some(false) || !eof_in_time {
        Some(false)
    } else if (verified == Some(true) && reaped) || never_held {
        Some(true)
    } else {
        None
    }
}

/// After the release: waits for the reader to see PTY EOF before the exit_drain_ms
/// timer, started at the command's exit, expires. True when EOF came in time.
pub fn wait_eof(shared: &PtyShared, timer: &DrainTimer) -> bool {
    loop {
        let Ok(eof) = shared.eof.lock() else { return false };
        if *eof {
            return true;
        }
        let remaining = timer.remaining(shared);
        if remaining.is_zero() {
            return false;
        }
        let _ = shared.eof_cv.wait_timeout(eof, remaining.min(DRAIN_POLL));
    }
}
