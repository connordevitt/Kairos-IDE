// One session's terminal on Windows: portable-pty 0.9.0's ConPTY, and the threads
// around it, with the same roles and messages as pty.rs (reader, input writer,
// waiter, terminate watcher). Threads never touch host state.
//
// What replaces the Unix parts:
// - The process tree is a job object (win32.rs), not a process-table walk.
// - There is no session keeper. The console lives in Windows's own conhost, which
//   keeps unread output when the command ends and hands it over while it closes.
// - Closing the console is the hangup: Windows sends every attached program
//   CTRL_CLOSE_EVENT, which Node reports as SIGHUP. It also is the only way the
//   output reaches EOF, so every exit closes it.
use crate::ids::Sid;
use crate::msg::{Msg, Tx};
use crate::pty_shared::*;
use crate::queue::OutQueue;
use crate::ring::Dims;
use crate::win_command::{self, CursorQuery, KILLED_EXIT, cursor_answer, decode_exit, with_required_env};
use crate::win32::Job;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, SlavePty, native_pty_system};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Both halves hold the console; it closes when both are gone.
type Console = (Box<dyn MasterPty + Send>, Box<dyn SlavePty + Send>);

struct Session {
    console: Mutex<Option<Console>>,
    job: Job,
}

impl Session {
    /// Hangs up. Closing waits until the output is read, so it runs on its own thread
    /// while the reader goes on.
    fn hang_up(&self) {
        let console = self.console.lock().ok().and_then(|mut c| c.take());
        if let Some(console) = console {
            let _ = spawn_thread("kpty-close", move || drop(console));
        }
    }

    /// The session's running processes; None when Windows does not say.
    fn members(&self) -> Option<Vec<i32>> {
        self.job.pids().map(|pids| pids.into_iter().map(|p| p as i32).collect())
    }
}

pub struct PtyProc {
    session: Arc<Session>,
    pub pid: i32,
    shared: Arc<PtyShared>,
    pub input: OutQueue,
}

fn short(error: impl std::fmt::Display) -> String {
    error.to_string().chars().take(80).collect()
}

/// The program and arguments CreateProcess gets. An npm launcher is replaced by the
/// program it starts, because cmd.exe would read the arguments a second time; any
/// other batch file gets only arguments cmd.exe passes on unchanged.
fn command_line(spec: &SpawnSpec<'_>) -> Result<Vec<std::ffi::OsString>, String> {
    let exe = spec.exe;
    let rest = || spec.argv.iter().skip(1).map(std::ffi::OsString::from);
    if !win_command::is_batch(&exe.to_string_lossy()) {
        return Ok(std::iter::once(exe.into()).chain(rest()).collect());
    }
    let folder = exe.parent().unwrap_or_else(|| Path::new("."));
    let shim = std::fs::read(exe).ok().and_then(|bytes| win_command::npm_shim(&String::from_utf8_lossy(&bytes)));
    match shim {
        Some(win_command::Shim::Program(program)) => Ok(std::iter::once(folder.join(program).into()).chain(rest()).collect()),
        Some(win_command::Shim::Node(script)) => {
            let beside = folder.join("node.exe");
            let node = if beside.is_file() { beside } else { resolve_executable("node", spec.cwd, win_command::env_get(spec.env, "PATH"), None)? };
            Ok([node.into(), folder.join(script).into()].into_iter().chain(rest()).collect())
        }
        None if spec.argv.iter().skip(1).all(|a| win_command::safe_for_batch(a)) => Ok(std::iter::once(exe.into()).chain(rest()).collect()),
        None => Err("EBATCHARGS".into()),
    }
}

/// Rule 5 on Windows: a name with a folder resolves against cwd; any other through
/// the session's PATH. PATHEXT decides the extensions.
pub fn resolve_executable(name: &str, cwd: &str, path: Option<&str>, pathext: Option<&str>) -> Result<PathBuf, String> {
    let base = Path::new(cwd);
    let names = win_command::file_names(name, pathext);
    let folders: Vec<PathBuf> = if win_command::has_folder(name) {
        vec![base.to_path_buf()]
    } else {
        win_command::path_folders(path.unwrap_or("")).iter().map(|d| base.join(d)).collect()
    };
    let mut error = "ENOENT";
    for candidate in folders.iter().flat_map(|folder| names.iter().map(|n| folder.join(n))) {
        match std::fs::metadata(&candidate) {
            Ok(m) if m.is_file() => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => error = "EACCES",
            _ => {}
        }
    }
    Err(error.into())
}

impl PtyProc {
    pub fn spawn(spec: SpawnSpec<'_>, tx: &Tx) -> Result<PtyProc, String> {
        let size = PtySize { rows: spec.dims.rows, cols: spec.dims.cols, pixel_width: 0, pixel_height: 0 };
        let line = command_line(&spec)?;
        let job = Job::new().map_err(short)?;
        let pair = native_pty_system().openpty(size).map_err(short)?;
        let reader = pair.master.try_clone_reader().map_err(short)?;
        let writer = pair.master.take_writer().map_err(short)?;

        let shared = Arc::new(PtyShared::new());
        let sid = spec.sid;
        let failed_tx = tx.clone();
        let input = OutQueue::start(
            "kpty-input",
            writer,
            || {},
            move || {
                let _ = failed_tx.send(Msg::InputWriteFailed(sid));
            },
        );
        // The reader runs before the command starts: the console may ask its opening
        // question first and wait for the answer.
        let (rs, rtx, answers, answer) = (shared.clone(), tx.clone(), input.clone(), cursor_answer(spec.dims.rows, spec.history));
        spawn_thread("kpty-read", move || read_loop(sid, reader, rs, rtx, answers, answer))?;

        let mut command = CommandBuilder::from_argv(line);
        command.env_clear();
        for (name, value) in with_required_env(spec.env, |name| std::env::var(name).ok()) {
            command.env(name, value);
        }
        command.cwd(spec.cwd);
        let started = pair.slave.spawn_command(command).map_err(short);
        let session = Arc::new(Session { console: Mutex::new(Some((pair.master, pair.slave))), job });
        let refuse = |error: String| {
            shared.stop.store(true, Ordering::Release);
            session.hang_up();
            error
        };
        let mut child = started.map_err(refuse)?;
        let (Some(pid), Some(handle)) = (child.process_id(), child.as_raw_handle()) else {
            let _ = child.kill();
            return Err(refuse("EPID".into()));
        };
        if let Err(error) = session.job.adopt(pid, handle) {
            let _ = child.kill();
            return Err(refuse(short(error)));
        }

        let (ws, wtx, held) = (shared.clone(), tx.clone(), session.clone());
        spawn_thread("kpty-wait", move || wait_loop(sid, child, &held, &ws, &wtx))?;
        Ok(PtyProc { session, pid: pid as i32, shared, input })
    }

    pub fn resize(&self, dims: Dims) {
        if let Ok(console) = self.session.console.lock()
            && let Some((master, _)) = &*console
        {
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

    /// Step 1 of M2 section 7.6 is the hangup; a watcher runs steps 2 to 4.
    pub fn watch_terminate(&self, sid: Sid, grace: Duration, tx: &Tx) {
        let asked = Instant::now();
        if let Ok(mut term) = self.shared.term.lock() {
            *term = Some((asked, grace));
        }
        self.session.hang_up();
        let (shared, tx, session) = (self.shared.clone(), tx.clone(), self.session.clone());
        let _ = spawn_thread("kpty-term", move || {
            let grace_end = asked + grace;
            let empty = || session.members().is_some_and(|m| m.is_empty());
            while Instant::now() < grace_end {
                if shared.exited.load(Ordering::Acquire) || (shared.exiting.load(Ordering::Acquire) && empty()) {
                    return;
                }
                std::thread::sleep(TREE_POLL.min(grace_end.saturating_duration_since(Instant::now())).max(Duration::from_millis(1)));
            }
            // Step 3: end every process in the session.
            let deadline = grace_end + FORCE_DEADLINE;
            while !shared.exited.load(Ordering::Acquire) && Instant::now() < deadline {
                session.job.terminate(KILLED_EXIT);
                if empty() && shared.exiting.load(Ordering::Acquire) {
                    break;
                }
                std::thread::sleep(TREE_POLL);
            }
            let _ = tx.send(Msg::TerminateForced(sid));
        });
    }

    /// Step 3 of the exit order is done: release the terminal.
    pub fn close(&self) {
        self.shared.exited.store(true, Ordering::Release);
        self.shared.stop.store(true, Ordering::Release);
        self.set_paused(false);
        self.session.hang_up();
        self.input.abort();
    }
}

fn spawn_thread<F: FnOnce() + Send + 'static>(name: &str, f: F) -> Result<(), String> {
    std::thread::Builder::new().name(name.into()).spawn(f).map(|_| ()).map_err(short)
}

/// The exit order of M2 section 7.6, from the command's exit to ExitReady.
fn wait_loop(sid: Sid, mut child: Box<dyn Child + Send + Sync>, session: &Session, shared: &PtyShared, tx: &Tx) {
    let (code, signal) = child.wait().map_or((None, None), |status| decode_exit(status.exit_code()));
    shared.exiting.store(true, Ordering::Release);
    let timer = DrainTimer::start(shared);
    let _ = tx.send(Msg::ChildExited { sid, code, signal });
    settle(session);
    // The console writes out what it still holds, then the output ends.
    session.hang_up();
    let eof_in_time = wait_eof(shared, &timer);
    // Windows offers no check that every byte came through, so the verdict rests on
    // EOF and on reads never having been held.
    let output_complete = exit_verdict(None, false, eof_in_time, shared.never_held());
    // Programs still attached were just told to close; give them the same moment.
    settle(session);
    let term = shared.term.lock().ok().and_then(|t| *t);
    if let Some((asked, grace)) = term {
        let deadline = asked + grace + FORCE_DEADLINE;
        while Instant::now() < deadline && session.members().is_some_and(|m| !m.is_empty()) {
            std::thread::sleep(TREE_POLL);
        }
    } else {
        // The command ended by itself: what it left running is reported, not ended.
        session.job.release();
    }
    let members = session.members();
    let _ = tx.send(Msg::ExitReady { sid, walk_failed: members.is_none(), survivors: members.unwrap_or_default(), output_complete });
}

/// Waits up to EXIT_SETTLE for the session's processes to finish.
fn settle(session: &Session) {
    let until = Instant::now() + EXIT_SETTLE;
    while Instant::now() < until && session.members().is_some_and(|m| !m.is_empty()) {
        std::thread::sleep(DRAIN_POLL);
    }
}

/// Reads to EOF, always: closing a console waits for its output to be read, so a
/// stopped session's reader throws the rest away but does not leave.
fn read_loop(sid: Sid, mut reader: Box<dyn Read + Send>, shared: Arc<PtyShared>, tx: Tx, answers: OutQueue, answer: Vec<u8>) {
    let mut buf = vec![0u8; READ_CHUNK];
    let mut query = CursorQuery::default();
    let send = |data: Vec<u8>| {
        if data.is_empty() || shared.stop.load(Ordering::Acquire) {
            return;
        }
        if let Ok(mut p) = shared.pause.lock() {
            p.inflight += data.len();
            p.account();
        }
        let _ = tx.send(Msg::PtyData(sid, PtyChunk { data, shared: shared.clone() }));
    };
    loop {
        if let Ok(mut p) = shared.pause.lock() {
            while p.held() && !shared.stop.load(Ordering::Acquire) {
                p = match shared.pause_cv.wait(p) {
                    Ok(p) => p,
                    Err(_) => return,
                };
            }
        }
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                let (data, asked) = query.feed(&buf[..n]);
                if asked {
                    answers.push(answer.clone());
                }
                send(data);
            }
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    send(query.finish());
    if let Ok(mut eof) = shared.eof.lock() {
        *eof = true;
    }
    shared.eof_cv.notify_all();
}

#[cfg(test)]
#[path = "tests/pty_windows.test.rs"]
mod tests;
