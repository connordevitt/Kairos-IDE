// Session keeper: the session leader of every PTY, so the user's command never is.
//
// Why: on macOS the session leader's exit revokes the terminal, and the
// terminal's close discards up to one output queue (1 KiB) that writers were
// told was accepted (XNU bsd/kern/tty_dev.c ptsclose -> tty.c ttylclose and
// ttyclose -> ttyflush). The master then reads a clean EOF, so the host cannot
// tell. A descendant's exit can also be the slave's last close, with the same
// discard. Evidence: KAI-019 task evidence, exit-loss/.
//
// So the host runs this binary as the leader. It keeps the slave open on its
// stdio, forks the command into its own foreground process group, reports the
// command's exit, and sends the hangup the kernel would have sent. It exits,
// which revokes the terminal, only when the host says so: after the host has
// seen every session process exited or stopped and the output queue empty.
// Nothing written before that point can then be discarded.
//
// Protocol on fd 3, a socket to the host. First the host sends the command:
// a u32 count, then each of exe and argv as a u32 length and its bytes (all
// little-endian). The command never appears in the keeper's own argv, so a
// process listing shows it once, as the command. Then one ASCII line per message:
//   keeper -> host: "pid <n>" once the command has exec'd, or "fail <errno>";
//                   then "exit <wait status>" when the command ends.
//   host -> keeper: "release": exit now, as the terminal's foreground group,
//                   so the kernel's leader-exit hangup reaches no one else.
//                   EOF (the host is gone) also exits, leaving the foreground
//                   group in place, so the kernel hangs up the session as a
//                   host crash did before.
// The keeper never writes to the terminal. Windows has no keeper (pty_windows.rs).
#![cfg_attr(not(unix), allow(dead_code))]

#[cfg(unix)]
use std::io::{BufRead, Write};

pub const FLAG: &str = "--kairos-session-keeper";
#[cfg(unix)]
const CTL_FD: i32 = 3;

/// `kairos-pty --kairos-session-keeper`; the command arrives on fd 3. Never returns.
#[cfg(unix)]
pub fn main(_args: &[std::ffi::OsString]) -> ! {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::net::UnixStream;

    close_inherited_fds();
    // SAFETY: fd 3 is the control socket the host placed there before exec; we own it from here.
    let ctl = unsafe { UnixStream::from_raw_fd(CTL_FD) };
    let send = |line: String| {
        let _ = (&ctl).write_all(line.as_bytes());
    };
    let spec = read_command(&ctl).filter(|parts| parts.len() >= 2);
    let to_c = |s: &Vec<u8>| CString::new(s.as_slice()).ok();
    let Some((exe, argv)) = spec.as_ref().and_then(|parts| Some((to_c(&parts[0])?, parts[1..].iter().map(to_c).collect::<Option<Vec<CString>>>()?))) else {
        send(format!("fail {}\n", libc::EINVAL));
        std::process::exit(2);
    };
    let mut argv_ptrs: Vec<*const libc::c_char> = argv.iter().map(|a| a.as_ptr()).collect();
    argv_ptrs.push(std::ptr::null());
    // The command reports a failed exec through this pair; a successful exec closes it (CLOEXEC).
    let Ok((status_r, status_w)) = UnixStream::pair() else {
        send(format!("fail {}\n", libc::EMFILE));
        std::process::exit(2);
    };
    let status_fd = status_w.as_raw_fd();

    // SAFETY: plain libc calls. In the child, only async-signal-safe calls run
    // before execv or _exit, on buffers prepared before fork.
    let child = unsafe {
        for signo in [libc::SIGINT, libc::SIGQUIT, libc::SIGTSTP, libc::SIGTTIN, libc::SIGTTOU] {
            libc::signal(signo, libc::SIG_IGN);
        }
        let pid = libc::fork();
        if pid == 0 {
            for signo in [libc::SIGINT, libc::SIGQUIT, libc::SIGTSTP, libc::SIGTTIN] {
                libc::signal(signo, libc::SIG_DFL);
            }
            libc::setpgid(0, 0);
            // SIGTTOU is still ignored here, so a background group may take the terminal.
            libc::tcsetpgrp(0, libc::getpid());
            libc::signal(libc::SIGTTOU, libc::SIG_DFL);
            libc::execv(exe.as_ptr(), argv_ptrs.as_ptr());
            let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::ENOEXEC);
            libc::write(status_fd, (&raw const errno).cast(), size_of::<i32>());
            libc::_exit(127);
        }
        if pid > 0 {
            libc::setpgid(pid, pid);
        }
        pid
    };
    drop(status_w);
    if child < 0 {
        send(format!("fail {}\n", std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EAGAIN)));
        std::process::exit(2);
    }
    let mut errno = [0u8; 4];
    if std::io::Read::read_exact(&mut &status_r, &mut errno).is_ok() {
        send(format!("fail {}\n", i32::from_ne_bytes(errno)));
        wait_status(child);
        std::process::exit(0);
    }
    send(format!("pid {child}\n"));

    let Ok(release_ctl) = ctl.try_clone() else { std::process::exit(2) };
    let _ = std::thread::Builder::new().name("keeper-release".into()).spawn(move || {
        let mut line = String::new();
        let released = matches!(std::io::BufReader::new(release_ctl).read_line(&mut line), Ok(n) if n > 0) && line.trim_end() == "release";
        if released {
            // SAFETY: tcsetpgrp on our stdio terminal; SIGTTOU is ignored in the keeper.
            unsafe {
                libc::tcsetpgrp(0, libc::getpgrp());
            }
        }
        std::process::exit(0);
    });

    let status = wait_status(child);
    // The command was never the leader, so the kernel sent no hangup. Send the
    // one a leader's exit sends: SIGHUP to the terminal's foreground group.
    // SAFETY: tcgetpgrp and killpg take plain integers.
    unsafe {
        let fg = libc::tcgetpgrp(0);
        if fg > 1 && fg != libc::getpgrp() {
            libc::killpg(fg, libc::SIGHUP);
        }
    }
    send(format!("exit {status}\n"));
    loop {
        std::thread::park();
    }
}

#[cfg(not(unix))]
pub fn main(_args: &[std::ffi::OsString]) -> ! {
    std::process::exit(2);
}

/// Limits on the command the host sends; the control body limit keeps real ones far smaller.
const MAX_PARTS: usize = 65_536;
const MAX_PART_BYTES: usize = 1 << 20;

/// Reads exe and argv from the host: a u32 count, then each part as a u32 length and bytes.
#[cfg(unix)]
fn read_command(mut ctl: &std::os::unix::net::UnixStream) -> Option<Vec<Vec<u8>>> {
    use std::io::Read;
    let mut word = [0u8; 4];
    ctl.read_exact(&mut word).ok()?;
    let count = u32::from_le_bytes(word) as usize;
    if count > MAX_PARTS {
        return None;
    }
    let mut parts = Vec::with_capacity(count);
    for _ in 0..count {
        ctl.read_exact(&mut word).ok()?;
        let len = u32::from_le_bytes(word) as usize;
        if len > MAX_PART_BYTES {
            return None;
        }
        let mut part = vec![0u8; len];
        ctl.read_exact(&mut part).ok()?;
        parts.push(part);
    }
    Some(parts)
}

/// Encodes exe and argv in the form `read_command` reads.
pub fn encode_command(parts: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + parts.iter().map(|p| 4 + p.len()).sum::<usize>());
    out.extend_from_slice(&(parts.len() as u32).to_le_bytes());
    for part in parts {
        out.extend_from_slice(&(part.len() as u32).to_le_bytes());
        out.extend_from_slice(part);
    }
    out
}

/// waitpid for `pid`, retrying EINTR; returns the raw wait status.
#[cfg(unix)]
fn wait_status(pid: i32) -> i32 {
    let mut status: libc::c_int = 0;
    loop {
        // SAFETY: `status` is a valid out pointer.
        let r = unsafe { libc::waitpid(pid, &raw mut status, 0) };
        if r == pid {
            return status;
        }
        if r < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
            return status;
        }
    }
}

/// Closes every fd above the control socket that the host's exec left open,
/// and marks the socket close-on-exec so the command never sees it.
#[cfg(unix)]
fn close_inherited_fds() {
    let open: Vec<i32> =
        std::fs::read_dir("/dev/fd").map(|dir| dir.flatten().filter_map(|e| e.file_name().to_str().and_then(|n| n.parse().ok())).collect()).unwrap_or_default();
    // SAFETY: close and fcntl take plain integers; closing an fd that is already closed is harmless here.
    unsafe {
        for fd in open.into_iter().filter(|fd| *fd > CTL_FD) {
            libc::close(fd);
        }
        libc::fcntl(CTL_FD, libc::F_SETFD, libc::FD_CLOEXEC);
    }
}

/// Parses one keeper line: ("pid", n), ("fail", errno), or ("exit", status).
pub fn parse_line(line: &str) -> Option<(&str, i32)> {
    let (kind, value) = line.trim_end().split_once(' ')?;
    matches!(kind, "pid" | "fail" | "exit").then_some(())?;
    Some((kind, value.parse().ok()?))
}

#[cfg(test)]
#[path = "tests/keeper.test.rs"]
mod tests;
