use super::*;

fn shared() -> Arc<PtyShared> {
    Arc::new(PtyShared {
        pause: Mutex::new(PauseState { paused: false, inflight: 0, since: None, total: Duration::ZERO }),
        pause_cv: Condvar::new(),
        eof: Mutex::new(false),
        eof_cv: Condvar::new(),
        stop: AtomicBool::new(false),
        exiting: AtomicBool::new(false),
        exited: AtomicBool::new(false),
        term: Mutex::new(None),
    })
}

fn send(s: &Arc<PtyShared>, n: usize) -> PtyChunk {
    let mut p = s.pause.lock().unwrap();
    p.inflight += n;
    p.account();
    PtyChunk { data: vec![0; n], shared: s.clone() }
}

#[test]
fn dropping_a_chunk_returns_its_credit() {
    let s = shared();
    let a = send(&s, INFLIGHT_CAP / 2);
    let b = send(&s, INFLIGHT_CAP / 2);
    assert!(s.pause.lock().unwrap().held(), "at the cap the reader holds");
    drop(a);
    let p = s.pause.lock().unwrap();
    assert_eq!(p.inflight, INFLIGHT_CAP / 2);
    assert!(!p.held(), "below the cap the reader reads again");
    drop(p);
    drop(b);
    assert_eq!(s.pause.lock().unwrap().inflight, 0);
}

#[test]
fn held_time_counts_toward_the_paused_total() {
    let s = shared();
    let a = send(&s, INFLIGHT_CAP);
    std::thread::sleep(Duration::from_millis(30));
    drop(a);
    let held = s.paused_total();
    assert!(held >= Duration::from_millis(30), "credit wait is excluded from the drain budget ({held:?})");
    assert!(s.pause.lock().unwrap().since.is_none());
}

#[test]
fn a_pause_during_a_credit_hold_keeps_one_interval() {
    let s = shared();
    let a = send(&s, INFLIGHT_CAP);
    {
        let mut p = s.pause.lock().unwrap();
        p.paused = true;
        p.account();
    }
    drop(a);
    assert!(s.pause.lock().unwrap().held(), "still paused after the credit returns");
    let mut p = s.pause.lock().unwrap();
    p.paused = false;
    p.account();
    assert!(p.since.is_none() && !p.held());
}

#[test]
fn exit_verdict_follows_rule_4() {
    // false: the timer expired before EOF, whatever else held.
    assert_eq!(exit_verdict(Some(false), true, false, true), Some(false));
    assert_eq!(exit_verdict(Some(true), true, false, true), Some(false));
    assert_eq!(exit_verdict(None, false, false, false), Some(false));
    // true: EOF in time and verified with the release taking effect, or never held.
    assert_eq!(exit_verdict(Some(true), true, true, false), Some(true));
    assert_eq!(exit_verdict(None, false, true, true), Some(true));
    // null: EOF in time, but neither condition holds.
    assert_eq!(exit_verdict(Some(true), false, true, false), None);
    assert_eq!(exit_verdict(None, true, true, false), None);
}

#[test]
fn the_drain_timer_is_one_budget_and_skips_held_time() {
    let s = shared();
    let timer = DrainTimer::start(&s);
    assert!(s.never_held());
    let a = send(&s, INFLIGHT_CAP);
    std::thread::sleep(Duration::from_millis(40));
    drop(a);
    assert!(!s.never_held(), "a credit hold counts as held");
    let left = timer.remaining(&s);
    let budget = Duration::from_millis(crate::limits::EXIT_DRAIN_MS);
    assert!(left > budget - Duration::from_millis(30), "held time is not charged ({left:?})");
    // The wait after the release spends the same budget: a timer with 20 ms
    // left returns long before a fresh exit_drain_ms would.
    let spent = DrainTimer { start: Instant::now() - (budget - Duration::from_millis(20)), held_at_start: s.paused_total(), budget };
    let t0 = Instant::now();
    assert!(!wait_eof(&s, &spent), "no EOF, so the timer expires");
    assert!(t0.elapsed() < budget / 2, "wait_eof used the remaining budget, not a fresh one ({:?})", t0.elapsed());
}

#[test]
fn wait_eof_returns_true_once_eof_arrives() {
    let s = shared();
    let timer = DrainTimer::start(&s);
    let s2 = s.clone();
    let t = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(20));
        *s2.eof.lock().unwrap() = true;
        s2.eof_cv.notify_all();
    });
    assert!(wait_eof(&s, &timer));
    t.join().unwrap();
}

/// The cross-session kill race (KAI-019 evidence cross-session-kill-analysis.md).
/// The terminate watcher walks by terminal device. If the core closes the session
/// between the watcher's `exited` check and its walk, and the master was the last
/// thing keeping the device allocated, macOS hands that device to the next
/// openpty and the walk matches the new session. Every walking thread must keep
/// the device allocated, so the next openpty gets a different one.
#[test]
#[cfg(unix)]
fn a_terminate_walk_keeps_the_terminal_device_allocated() {
    use std::os::unix::process::CommandExt;
    let size = PtySize { rows: 24, cols: 80, pixel_width: 0, pixel_height: 0 };
    let gate = Arc::new(Gate { state: Mutex::new(0), cv: Condvar::new() });
    *WATCH_GATE.lock().unwrap() = Some(gate.clone());
    // A stand-in command in its own group; spawned before
    // the PTY opens, so it cannot inherit the master and keep the device allocated.
    let mut child = std::process::Command::new("/bin/sleep").arg("30").process_group(0).spawn().unwrap();
    let pair = native_pty_system().openpty(size).unwrap();
    let old = pair.master.tty_name().unwrap();
    let fd = pair.master.as_raw_fd().unwrap();
    drop(pair.slave);
    let pty = PtyProc {
        master: Arc::new(MasterHold { master: Mutex::new(Some(pair.master)), fd }),
        pid: child.id() as i32,
        keeper: 0,
        tty: procs::tty_key(&old),
        shared: shared(),
        input: OutQueue::start("t-input", io::sink(), || {}, || {}),
    };
    let (tx, _rx) = std::sync::mpsc::channel();
    pty.watch_terminate(1, Duration::ZERO, &tx);
    let reached = {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut state = gate.state.lock().unwrap();
        while *state == 0 && Instant::now() < deadline {
            state = gate.cv.wait_timeout(state, Duration::from_millis(50)).unwrap().0;
        }
        *state == 1
    };
    // The core's finish_exit: close, then drop its PtyProc.
    pty.close();
    drop(pty);
    let again = native_pty_system().openpty(size).unwrap();
    let new = again.master.tty_name().unwrap();
    *gate.state.lock().unwrap() = 2;
    gate.cv.notify_all();
    *WATCH_GATE.lock().unwrap() = None;
    let _ = child.kill();
    let _ = child.wait();
    assert!(reached, "the watcher reached the race point");
    assert_ne!(new, old, "the next session got the device a terminate walk can still match");
}

#[test]
#[cfg(windows)]
fn the_opening_cursor_query_is_taken_out_once() {
    let mut data = b"\x1b[?9001h\x1b[?1004h\x1b[6nhello".to_vec();
    assert!(take_opening_query(&mut data));
    assert_eq!(data, b"\x1b[?9001h\x1b[?1004hhello");
    let mut plain = b"no query here".to_vec();
    assert!(!take_opening_query(&mut plain));
    assert_eq!(plain, b"no query here");
}
