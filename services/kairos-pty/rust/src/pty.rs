// One session's native PTY on portable-pty 0.9.0, and the threads around it:
// a reader, an input writer, a waiter that runs the exit order (M2 section 7.6),
// and a terminate watcher. Threads never touch host state; they send messages.
//
// portable-pty opens the pair, sizes it, and owns the master. The session
// keeper (keeper.rs) is spawned on the slave with std's Command and the same
// pre_exec steps as portable-pty's own spawn, because its CommandBuilder always
// adds SHELL to the child environment, which M2 section 7.3 rule 1 forbids. The
// keeper leads the session and runs the command in its own foreground group,
// so the host decides when the terminal closes (see settle_and_drain).
use crate::ids::Sid;
use crate::msg::{Msg, Tx};
use crate::procs;
use crate::pty_shared::*;
use crate::queue::OutQueue;
use crate::ring::Dims;
use portable_pty::{MasterPty, PtySize, native_pty_system};
use std::io::{self, BufRead, Write};
use std::os::unix::net::UnixStream;
#[cfg(test)]
use std::sync::Condvar;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const STOP_POLL_MS: i32 = 500;
/// The keeper exits promptly once released; past this the host stops trusting
/// its own verification (settle_and_drain): a later EOF is null, not true.
const KEEPER_EXIT_WAIT: Duration = Duration::from_millis(2_000);

/// The master, shared by the core and the I/O threads; the PTY closes when the last holder drops it.
struct MasterHold {
    master: Mutex<Box<dyn MasterPty + Send>>,
    fd: i32,
}

pub struct PtyProc {
    master: Arc<MasterHold>,
    pub pid: i32,
    /// The session keeper's PID: the session leader, never part of the command's tree.
    keeper: i32,
    pub tty: Option<u64>,
    shared: Arc<PtyShared>,
    pub input: OutQueue,
}

fn errno_name(error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT".into(),
        Some(libc::EACCES) => "EACCES".into(),
        Some(libc::ENOTDIR) => "ENOTDIR".into(),
        Some(libc::ENOEXEC) => "ENOEXEC".into(),
        Some(libc::EPERM) => "EPERM".into(),
        Some(libc::E2BIG) => "E2BIG".into(),
        Some(libc::EAGAIN) => "EAGAIN".into(),
        Some(libc::ENOMEM) => "ENOMEM".into(),
        Some(libc::EMFILE) => "EMFILE".into(),
        Some(n) => format!("E{n}"),
        None => error.kind().to_string().chars().take(80).collect(),
    }
}

fn poll_fd(fd: i32, events: i16, timeout_ms: i32) -> io::Result<i16> {
    let mut pfd = libc::pollfd { fd, events, revents: 0 };
    // SAFETY: one valid pollfd on the stack; the fd stays open while its MasterHold lives.
    let n = unsafe { libc::poll(&raw mut pfd, 1, timeout_ms) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(if n == 0 { 0 } else { pfd.revents })
}

/// Writes input to the master without blocking the PTY forever: on a full
/// buffer it polls, so a stopped session releases its writer thread.
struct PtyWriter {
    master: Arc<MasterHold>,
    shared: Arc<PtyShared>,
}

impl Write for PtyWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        loop {
            if self.shared.stop.load(Ordering::Acquire) {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "session closed"));
            }
            // SAFETY: buf is a valid slice; the fd stays open while self.master lives.
            let n = unsafe { libc::write(self.master.fd, buf.as_ptr().cast(), buf.len()) };
            if n >= 0 {
                return Ok(n as usize);
            }
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::EAGAIN | libc::EINTR) => {
                    poll_fd(self.master.fd, libc::POLLOUT, 200)?;
                }
                _ => return Err(error),
            }
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl PtyProc {
    pub fn spawn(spec: SpawnSpec<'_>, tx: &Tx) -> Result<PtyProc, String> {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::process::{CommandExt, ExitStatusExt};

        let size = PtySize { rows: spec.dims.rows, cols: spec.dims.cols, pixel_width: 0, pixel_height: 0 };
        let pair = native_pty_system().openpty(size).map_err(|e| format!("openpty: {e}").chars().take(80).collect::<String>())?;
        let tty_path = pair.master.tty_name().ok_or_else(|| "ENOTTY".to_string())?;
        let fd = pair.master.as_raw_fd().ok_or_else(|| "EBADF".to_string())?;
        // SAFETY: fcntl on the master fd we own; only O_NONBLOCK is added.
        unsafe {
            let flags = libc::fcntl(fd, libc::F_GETFL);
            libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK);
        }
        let slave = std::fs::OpenOptions::new().read(true).write(true).custom_flags(libc::O_NOCTTY).open(&tty_path).map_err(|e| errno_name(&e))?;
        let stdio = |f: &std::fs::File| f.try_clone().map(std::process::Stdio::from).map_err(|e| errno_name(&e));
        let (host_ctl, keeper_ctl) = UnixStream::pair().map_err(|e| errno_name(&e))?;
        let keeper_fd = std::os::fd::AsRawFd::as_raw_fd(&keeper_ctl);
        // KAI-166: the keeper, and so the command, starts with the open-file limit the host started with.
        let open_files = crate::fdlimit::original_soft();
        let mut command = std::process::Command::new(keeper_exe()?);
        command
            .arg(crate::keeper::FLAG)
            .current_dir(spec.cwd)
            .env_clear()
            .envs(spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(stdio(&slave)?)
            .stdout(stdio(&slave)?)
            .stderr(stdio(&slave)?);
        // SAFETY: the closure runs in the forked child before exec and calls only
        // the steps portable-pty 0.9.0's own spawn_command performs (unix.rs:236-284),
        // plus placing the keeper's control socket at fd 3 and restoring the host's
        // original open-file limit (fdlimit.rs: only getrlimit and setrlimit). The keeper
        // closes every other inherited fd itself (keeper.rs), in place of close_random_fds.
        unsafe {
            command.pre_exec(move || {
                for signo in [libc::SIGCHLD, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT, libc::SIGTERM, libc::SIGALRM] {
                    libc::signal(signo, libc::SIG_DFL);
                }
                let empty: libc::sigset_t = std::mem::zeroed();
                libc::sigprocmask(libc::SIG_SETMASK, &raw const empty, std::ptr::null_mut());
                // The keeper leads a new session with the PTY as its controlling terminal.
                if libc::setsid() == -1 {
                    return Err(io::Error::last_os_error());
                }
                #[allow(clippy::cast_lossless)]
                if libc::ioctl(0, libc::TIOCSCTTY as _, 0) == -1 {
                    return Err(io::Error::last_os_error());
                }
                let placed = if keeper_fd == 3 { libc::fcntl(3, libc::F_SETFD, 0) } else { libc::dup2(keeper_fd, 3) };
                if placed == -1 {
                    return Err(io::Error::last_os_error());
                }
                if crate::fdlimit::restore_in_child(open_files) != 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut keeper = command.spawn().map_err(|e| errno_name(&e))?;
        drop(command);
        drop(keeper_ctl);
        drop(slave);
        drop(pair.slave);
        let keeper_pid = keeper.id() as i32;
        let mut ctl_writer = host_ctl.try_clone().map_err(|e| errno_name(&e))?;
        let exe = std::os::unix::ffi::OsStrExt::as_bytes(spec.exe.as_os_str());
        let parts: Vec<&[u8]> = std::iter::once(exe).chain(spec.argv.iter().map(String::as_bytes)).collect();
        if ctl_writer.write_all(&crate::keeper::encode_command(&parts)).is_err() {
            let _ = keeper.kill();
            let _ = keeper.wait();
            return Err("EKEEPER".into());
        }
        let _ = host_ctl.set_read_timeout(Some(Duration::from_millis(crate::limits::SPAWN_TIMEOUT_MS)));
        let mut ctl = io::BufReader::new(host_ctl);
        // Rule 5 and rule 6: the response waits until the command has exec'd or failed.
        let pid = match read_keeper_line(&mut ctl) {
            Some(("pid", pid)) => pid,
            Some(("fail", errno)) => {
                let _ = keeper.wait();
                return Err(errno_name(&io::Error::from_raw_os_error(errno)));
            }
            _ => {
                let _ = keeper.kill();
                let _ = keeper.wait();
                return Err("EKEEPER".into());
            }
        };
        let _ = ctl.get_ref().set_read_timeout(None);
        let master = Arc::new(MasterHold { master: Mutex::new(pair.master), fd });
        let shared = Arc::new(PtyShared::new());
        let tty = procs::tty_key(&tty_path);
        let sid = spec.sid;

        let writer = PtyWriter { master: master.clone(), shared: shared.clone() };
        let failed_tx = tx.clone();
        let input = OutQueue::start(
            "kpty-input",
            writer,
            || {},
            move || {
                let _ = failed_tx.send(Msg::InputWriteFailed(sid));
            },
        );

        let (rm, rs, rtx) = (master.clone(), shared.clone(), tx.clone());
        spawn_thread("kpty-read", move || read_loop(sid, rm, rs, rtx))?;

        let (ws, wtx, wtty, wm) = (shared.clone(), tx.clone(), tty, master.clone());
        spawn_thread("kpty-wait", move || {
            // The waiter reads TIOCOUTQ on the master and walks by terminal device;
            // its own hold keeps both valid until it ends, whatever the core does.
            let fd = wm.fd;
            // The keeper reports the command's wait status; EOF means the keeper died first.
            let reported = match read_keeper_line(&mut ctl) {
                Some(("exit", status)) => Some(status),
                _ => None,
            };
            let (code, signal) = match reported {
                Some(status) => decode_status(status),
                None => match keeper.wait() {
                    Ok(s) => (s.code(), s.signal()),
                    Err(_) => (None, None),
                },
            };
            ws.exiting.store(true, Ordering::Release);
            let timer = DrainTimer::start(&ws);
            let _ = wtx.send(Msg::ChildExited { sid, code, signal });
            let (verified, frozen) = match reported {
                Some(_) => settle_and_drain(&ws, &timer, fd, pid, wtty, keeper_pid),
                None => (None, Vec::new()),
            };
            // Release: the keeper exits as the foreground group, which revokes the terminal.
            let _ = ctl_writer.write_all(b"release\n");
            let reaped = reported.is_some() && wait_keeper(&mut keeper, KEEPER_EXIT_WAIT);
            // Some(false) means the timer already expired; otherwise read on to EOF on the same timer.
            let eof_in_time = verified != Some(false) && wait_eof(&ws, &timer);
            let output_complete = exit_verdict(verified, reaped, eof_in_time, ws.never_held());
            let (survivors, walk_failed) = exit_tree(pid, wtty, keeper_pid, &ws);
            let _ = wtx.send(Msg::ExitReady { sid, survivors, output_complete, walk_failed });
            // Stopped processes resume only after the revoke, so nothing they write can be discarded.
            procs::signal_all(&frozen, libc::SIGCONT);
            if !reaped {
                // Every keeper exits with its session. One that missed the release
                // window is killed: its exit revokes the terminal, as a release does.
                let _ = keeper.kill();
                let _ = keeper.wait();
            }
            drop(wm);
        })?;
        Ok(PtyProc { master, pid, keeper: keeper_pid, tty, shared, input })
    }

    pub fn resize(&self, dims: Dims) {
        if let Ok(master) = self.master.master.lock() {
            let _ = master.resize(PtySize { rows: dims.rows, cols: dims.cols, pixel_width: 0, pixel_height: 0 });
        }
    }

    pub fn set_paused(&self, paused: bool) {
        if let Ok(mut p) = self.shared.pause.lock() {
            p.paused = paused;
            p.account();
            self.shared.pause_cv.notify_all();
        }
    }

    /// Step 1 of M2 section 7.6 (the caller signals), then a watcher runs steps 2 to 4.
    pub fn watch_terminate(&self, sid: Sid, grace: Duration, tx: &Tx) {
        let asked = Instant::now();
        if let Ok(mut term) = self.shared.term.lock() {
            *term = Some((asked, grace));
        }
        let (shared, tx, pid, tty, keeper) = (self.shared.clone(), tx.clone(), self.pid, self.tty, self.keeper);
        let device = self.master.clone();
        let _ = spawn_thread("kpty-term", move || {
            // Walks match by terminal device. Holding the master for the thread's
            // whole life keeps that device allocated, so macOS cannot hand it to a
            // new session while a walk here can still match it.
            let _device = device;
            let grace_end = asked + grace;
            // Step 2: wait up to grace_ms, reading output throughout.
            while Instant::now() < grace_end {
                if shared.exited.load(Ordering::Acquire) {
                    return;
                }
                if shared.exiting.load(Ordering::Acquire) && tree(pid, tty, keeper, sid, &tx).is_empty() {
                    return;
                }
                std::thread::sleep(TREE_POLL.min(grace_end.saturating_duration_since(Instant::now())).max(Duration::from_millis(1)));
            }
            // Step 3: SIGKILL every process in the session.
            let deadline = grace_end + FORCE_DEADLINE;
            while !shared.exited.load(Ordering::Acquire) && Instant::now() < deadline {
                race_point();
                let members = tree(pid, tty, keeper, sid, &tx);
                if shared.exited.load(Ordering::Acquire) {
                    // The session closed during the walk; its exit order is done.
                    break;
                }
                procs::signal_group(pid, libc::SIGKILL);
                procs::signal_all(&members, libc::SIGKILL);
                if members.is_empty() && shared.exiting.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(TREE_POLL);
            }
            let _ = tx.send(Msg::TerminateForced(sid));
        });
    }

    /// Step 3 of the exit order is done: release the PTY. Threads still holding it end soon.
    pub fn close(&self) {
        self.shared.exited.store(true, Ordering::Release);
        self.shared.stop.store(true, Ordering::Release);
        self.set_paused(false);
        self.input.abort();
    }
}

/// Test-only gate at the force loop's race point: after the `exited` check and
/// before the walk. A test installs it to hold the watcher there while the core
/// closes the session, which is the interleaving that otherwise needs preemption.
#[cfg(test)]
static WATCH_GATE: Mutex<Option<Arc<Gate>>> = Mutex::new(None);

#[cfg(test)]
struct Gate {
    /// 0: not reached; 1: a watcher is held here; 2: released.
    state: Mutex<u8>,
    cv: Condvar,
}

#[cfg(test)]
fn race_point() {
    let Some(gate) = WATCH_GATE.lock().ok().and_then(|g| g.clone()) else { return };
    let Ok(mut state) = gate.state.lock() else { return };
    if *state != 0 {
        return;
    }
    *state = 1;
    gate.cv.notify_all();
    while *state == 1 {
        state = match gate.cv.wait(state) {
            Ok(s) => s,
            Err(_) => return,
        };
    }
}

#[cfg(not(test))]
fn race_point() {}

fn spawn_thread<F: FnOnce() + Send + 'static>(name: &str, f: F) -> Result<(), String> {
    std::thread::Builder::new().name(name.into()).spawn(f).map(|_| ()).map_err(|e| errno_name(&e))
}

fn read_loop(sid: Sid, master: Arc<MasterHold>, shared: Arc<PtyShared>, tx: Tx) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        {
            let Ok(mut p) = shared.pause.lock() else { break };
            while p.held() && !shared.stop.load(Ordering::Acquire) {
                p = match shared.pause_cv.wait(p) {
                    Ok(p) => p,
                    Err(_) => return,
                };
            }
        }
        if shared.stop.load(Ordering::Acquire) {
            return;
        }
        match poll_fd(master.fd, libc::POLLIN, STOP_POLL_MS) {
            Ok(0) => continue,
            Ok(_) => {}
            Err(e) if e.raw_os_error() == Some(libc::EINTR) => continue,
            Err(_) => break,
        }
        // SAFETY: buf is a valid writable slice; the fd stays open while `master` lives.
        let n = unsafe { libc::read(master.fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n > 0 {
            let n = n as usize;
            if let Ok(mut p) = shared.pause.lock() {
                p.inflight += n;
                p.account();
            }
            let chunk = PtyChunk { data: buf[..n].to_vec(), shared: shared.clone() };
            if tx.send(Msg::PtyData(sid, chunk)).is_err() {
                return;
            }
            continue;
        }
        if n < 0 {
            let error = io::Error::last_os_error();
            if matches!(error.raw_os_error(), Some(libc::EAGAIN | libc::EINTR)) {
                continue;
            }
        }
        // read 0, or EIO once the slave side has closed: PTY EOF.
        break;
    }
    if let Ok(mut eof) = shared.eof.lock() {
        *eof = true;
    }
    shared.eof_cv.notify_all();
}

/// The keeper binary is this binary.
fn keeper_exe() -> Result<std::path::PathBuf, String> {
    static EXE: std::sync::OnceLock<Result<std::path::PathBuf, String>> = std::sync::OnceLock::new();
    EXE.get_or_init(|| std::env::current_exe().map_err(|e| errno_name(&e))).clone()
}

fn read_keeper_line(ctl: &mut io::BufReader<UnixStream>) -> Option<(&'static str, i32)> {
    let mut line = String::new();
    match ctl.read_line(&mut line) {
        Ok(n) if n > 0 => crate::keeper::parse_line(&line).map(|(kind, value)| {
            let kind = match kind {
                "pid" => "pid",
                "fail" => "fail",
                _ => "exit",
            };
            (kind, value)
        }),
        _ => None,
    }
}

/// A raw wait status as (exit code, signal), the way std's ExitStatus reports it.
fn decode_status(status: i32) -> (Option<i32>, Option<i32>) {
    if libc::WIFEXITED(status) {
        (Some(libc::WEXITSTATUS(status)), None)
    } else if libc::WIFSIGNALED(status) {
        (None, Some(libc::WTERMSIG(status)))
    } else {
        (None, None)
    }
}

fn wait_keeper(keeper: &mut std::process::Child, limit: Duration) -> bool {
    let deadline = Instant::now() + limit;
    loop {
        match keeper.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(2)),
            _ => return false,
        }
    }
}

/// Bytes in the terminal's output queue: written by the session, not yet read
/// by the master. The master reads this queue directly (XNU tty_dev.c ptcread),
/// so 0 means the host has every byte the kernel accepted.
#[cfg(target_os = "macos")]
fn output_queue(fd: i32) -> Option<usize> {
    let mut queued: libc::c_int = 0;
    // SAFETY: TIOCOUTQ writes one int; the fd stays open while its MasterHold lives.
    let r = unsafe { libc::ioctl(fd, libc::TIOCOUTQ, &mut queued) };
    (r == 0).then_some(queued.max(0) as usize)
}

/// Phase P: P.2. Linux PTYs keep unread output on the master side, so TIOCOUTQ
/// on the master does not answer this question there; not tested in Phase 0.
#[cfg(not(target_os = "macos"))]
fn output_queue(_fd: i32) -> Option<usize> {
    None
}

/// Step 2 of the exit order, with the keeper. The command has exited and the
/// keeper has sent the foreground group its hangup. The host reads on, gives
/// session processes EXIT_SETTLE to finish, then stops (SIGSTOP) any still
/// running. Once no session process is running and the output queue is empty,
/// no byte the kernel accepted can still be discarded, so `Some(true)` is a
/// verified yes, pending EOF after the release (the caller checks).
/// `Some(false)`: the exit_drain_ms timer expired first, before EOF, and the
/// release then discards what is queued. `None`: the host could not check (no
/// process table, no queue reading, or the terminal closed early); the caller
/// still reads on to EOF on the same timer. Returns the PIDs it stopped, which
/// the caller continues after the revoke.
fn settle_and_drain(shared: &PtyShared, timer: &DrainTimer, fd: i32, pid: i32, tty: Option<u64>, keeper: i32) -> (Option<bool>, Vec<i32>) {
    let settle_end = Instant::now() + EXIT_SETTLE;
    let mut frozen: Vec<i32> = Vec::new();
    loop {
        if shared.eof() {
            return (None, frozen);
        }
        if timer.remaining(shared).is_zero() {
            return (Some(false), frozen);
        }
        let Some(queued) = output_queue(fd) else { return (None, frozen) };
        let settled = Instant::now() >= settle_end;
        if queued == 0 || settled {
            let Some(table) = procs::process_table() else { return (None, frozen) };
            let members = procs::session_tree(&table, pid, tty, &[std::process::id() as i32, keeper]);
            let running = procs::running(&table, &members);
            if running.is_empty() {
                // Nothing can write now; recheck the queue after the walk.
                if output_queue(fd) == Some(0) {
                    return (Some(true), frozen);
                }
            } else if settled {
                procs::signal_all(&running, libc::SIGSTOP);
                frozen.extend(running.into_iter().filter(|p| !frozen.contains(p)).collect::<Vec<_>>());
            }
        }
        let Ok(eof) = shared.eof.lock() else { return (None, frozen) };
        if *eof {
            return (None, frozen);
        }
        let _ = shared.eof_cv.wait_timeout(eof, DRAIN_POLL);
    }
}

fn walk(pid: i32, tty: Option<u64>, keeper: i32) -> Option<Vec<i32>> {
    procs::process_table().map(|table| procs::session_tree(&table, pid, tty, &[std::process::id() as i32, keeper]))
}

fn tree(pid: i32, tty: Option<u64>, keeper: i32, sid: Sid, tx: &Tx) -> Vec<i32> {
    walk(pid, tty, keeper).unwrap_or_else(|| {
        let _ = tx.send(Msg::TreeWalkFailed(sid));
        Vec::new()
    })
}

/// The tree walk that runs on every exit. During a terminate it waits for
/// survivors until the force deadline, as the Node host does.
fn exit_tree(pid: i32, tty: Option<u64>, keeper: i32, shared: &PtyShared) -> (Vec<i32>, bool) {
    let Some(mut survivors) = walk(pid, tty, keeper) else { return (Vec::new(), true) };
    let term = shared.term.lock().ok().and_then(|t| *t);
    if let Some((asked, grace)) = term {
        let deadline = asked + grace + FORCE_DEADLINE;
        while !survivors.is_empty() && Instant::now() < deadline {
            std::thread::sleep(TREE_POLL);
            match walk(pid, tty, keeper) {
                Some(s) => survivors = s,
                None => return (Vec::new(), true),
            }
        }
    }
    (survivors, false)
}

#[cfg(test)]
#[path = "tests/pty.test.rs"]
mod tests;
