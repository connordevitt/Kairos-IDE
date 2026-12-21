// Process-table access for the session tree (M2 section 7.6). On Unix the tree
// is every process whose controlling terminal is the session's PTY or whose
// process group is the child's, plus descendants found by parent walk.
//
// The table is read natively, never by running `ps`: under the suite's
// concurrent exits a `ps -A` took 10 to 13 s on Mac16,8, which stalled every
// exit behind it. Terminals are matched by device number, not by name.
#![cfg_attr(not(unix), allow(dead_code))]

pub struct ProcRow {
    pub pid: i32,
    pub ppid: i32,
    pub pgid: i32,
    /// Controlling terminal as a device key (see `tty_key`); None without one.
    pub tty: Option<u64>,
    pub zombie: bool,
    /// Stopped by a signal (SIGSTOP, SIGTSTP, ...): it cannot write until continued.
    pub stopped: bool,
}

/// macOS: proc_listallpids plus PROC_PIDTBSDINFO for each process.
#[cfg(target_os = "macos")]
pub fn process_table() -> Option<Vec<ProcRow>> {
    use std::ffi::c_void;
    // SAFETY: a null buffer asks only for the count.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return None;
    }
    let mut pids = vec![0i32; count as usize + 256];
    let bytes = (pids.len() * size_of::<i32>()) as libc::c_int;
    // SAFETY: the buffer holds `bytes` bytes of i32 slots.
    let filled = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast::<c_void>(), bytes) };
    if filled <= 0 {
        return None;
    }
    let size = size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let mut rows = Vec::with_capacity(filled as usize);
    for &pid in pids.iter().take(filled as usize).filter(|&&p| p > 0) {
        // SAFETY: proc_bsdinfo is plain data; proc_pidinfo writes at most `size` bytes into it.
        let (got, info) = unsafe {
            let mut info: libc::proc_bsdinfo = std::mem::zeroed();
            let got = libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, (&raw mut info).cast::<c_void>(), size);
            (got, info)
        };
        if got != size {
            continue;
        }
        let tty = (info.e_tdev != u32::MAX).then_some(u64::from(info.e_tdev));
        rows.push(ProcRow {
            pid,
            ppid: info.pbi_ppid as i32,
            pgid: info.pbi_pgid as i32,
            tty,
            zombie: info.pbi_status == libc::SZOMB,
            stopped: info.pbi_status == libc::SSTOP,
        });
    }
    Some(rows)
}

/// Linux (Phase P: P.2, not tested in Phase 0): /proc/<pid>/stat.
#[cfg(target_os = "linux")]
pub fn process_table() -> Option<Vec<ProcRow>> {
    let mut rows = Vec::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<i32>() else { continue };
        let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else { continue };
        let Some(rest) = stat.rfind(')').map(|i| &stat[i + 1..]) else { continue };
        let f: Vec<&str> = rest.split_whitespace().collect();
        if f.len() < 5 {
            continue;
        }
        let (Ok(ppid), Ok(pgid), Ok(tty_nr)) = (f[1].parse(), f[2].parse(), f[4].parse::<u64>()) else { continue };
        let major = (tty_nr >> 8) & 0xfff;
        let minor = (tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00);
        let tty = (tty_nr != 0).then_some((major << 32) | minor);
        rows.push(ProcRow { pid, ppid, pgid, tty, zombie: f[0] == "Z", stopped: f[0] == "T" || f[0] == "t" });
    }
    Some(rows)
}

/// Windows sessions use a job object (win32.rs), so nothing reads a table there.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn process_table() -> Option<Vec<ProcRow>> {
    None
}

/// The device key of a terminal path, in the form `process_table` reports.
#[cfg(unix)]
pub fn tty_key(path: &std::path::Path) -> Option<u64> {
    use std::os::unix::fs::MetadataExt;
    let rdev = std::fs::metadata(path).ok()?.rdev();
    if cfg!(target_os = "linux") {
        let major = ((rdev >> 8) & 0xfff) | ((rdev >> 32) & !0xfff);
        let minor = (rdev & 0xff) | ((rdev >> 12) & !0xff);
        Some((major << 32) | minor)
    } else {
        Some(rdev & 0xffff_ffff)
    }
}

/// Live (non-zombie) members of a session tree, sorted, without the `exclude` PIDs.
///
/// The `tty` match is sound only while the caller keeps the terminal device
/// allocated by holding the session's master (pty.rs); a freed device goes to
/// the next openpty. The `root` matches outlive the root by kernel rule: XNU
/// forkproc (bsd/kern/kern_fork.c) never hands out a PID that is still a
/// process, zombie, process group ID, or session ID, so `root` stays unique
/// while any member keeps its group. Once the group is empty, a stranger can
/// match only after the allocator wraps through PID_MAX (99,999) back to
/// `root` within one walk window (grace plus 1 s). Documented, not guarded.
pub fn session_tree(table: &[ProcRow], root: i32, tty: Option<u64>, exclude: &[i32]) -> Vec<i32> {
    let mut members: std::collections::BTreeSet<i32> =
        table.iter().filter(|r| r.pid == root || r.pgid == root || (tty.is_some() && r.tty == tty)).map(|r| r.pid).collect();
    let mut grew = true;
    while grew {
        grew = false;
        for row in table {
            if !members.contains(&row.pid) && members.contains(&row.ppid) {
                members.insert(row.pid);
                grew = true;
            }
        }
    }
    for pid in exclude {
        members.remove(pid);
    }
    let zombies: std::collections::HashSet<i32> = table.iter().filter(|r| r.zombie).map(|r| r.pid).collect();
    let live: std::collections::HashSet<i32> = table.iter().map(|r| r.pid).collect();
    members.into_iter().filter(|p| live.contains(p) && !zombies.contains(p)).collect()
}

/// The members of `pids` that the table shows running: neither stopped nor zombie.
pub fn running(table: &[ProcRow], pids: &[i32]) -> Vec<i32> {
    pids.iter().copied().filter(|p| table.iter().any(|r| r.pid == *p && !r.stopped && !r.zombie)).collect()
}

#[cfg(unix)]
pub fn signal_all(pids: &[i32], signal: i32) {
    for &pid in pids {
        // SAFETY: kill(2) takes plain integers and has no memory effects.
        unsafe {
            libc::kill(pid, signal);
        }
    }
}

#[cfg(unix)]
pub fn signal_group(pgid: i32, signal: i32) {
    if pgid > 1 {
        // SAFETY: killpg(2) takes plain integers and has no memory effects.
        unsafe {
            libc::killpg(pgid, signal);
        }
    }
}

/// Ends one process at once (kairos-term).
pub fn kill_process(pid: i32) {
    #[cfg(unix)]
    signal_all(&[pid], libc::SIGKILL);
    #[cfg(windows)]
    crate::win32::kill(pid);
}

/// Unix signal names, as Node reports them in `os.constants.signals`.
pub fn signal_name(signal: i32) -> String {
    #[cfg(unix)]
    {
        let names: &[(i32, &str)] = &[
            (libc::SIGHUP, "SIGHUP"),
            (libc::SIGINT, "SIGINT"),
            (libc::SIGQUIT, "SIGQUIT"),
            (libc::SIGILL, "SIGILL"),
            (libc::SIGTRAP, "SIGTRAP"),
            (libc::SIGABRT, "SIGABRT"),
            (libc::SIGBUS, "SIGBUS"),
            (libc::SIGFPE, "SIGFPE"),
            (libc::SIGKILL, "SIGKILL"),
            (libc::SIGUSR1, "SIGUSR1"),
            (libc::SIGSEGV, "SIGSEGV"),
            (libc::SIGUSR2, "SIGUSR2"),
            (libc::SIGPIPE, "SIGPIPE"),
            (libc::SIGALRM, "SIGALRM"),
            (libc::SIGTERM, "SIGTERM"),
            (libc::SIGCHLD, "SIGCHLD"),
            (libc::SIGCONT, "SIGCONT"),
            (libc::SIGSTOP, "SIGSTOP"),
            (libc::SIGTSTP, "SIGTSTP"),
            (libc::SIGTTIN, "SIGTTIN"),
            (libc::SIGTTOU, "SIGTTOU"),
            (libc::SIGURG, "SIGURG"),
            (libc::SIGXCPU, "SIGXCPU"),
            (libc::SIGXFSZ, "SIGXFSZ"),
            (libc::SIGVTALRM, "SIGVTALRM"),
            (libc::SIGPROF, "SIGPROF"),
            (libc::SIGWINCH, "SIGWINCH"),
            (libc::SIGIO, "SIGIO"),
            (libc::SIGSYS, "SIGSYS"),
        ];
        if let Some((_, name)) = names.iter().find(|(n, _)| *n == signal) {
            return (*name).to_string();
        }
    }
    // The two endings win_command::decode_exit reports as signals.
    #[cfg(windows)]
    if let Some(name) = [(2, "SIGINT"), (9, "SIGKILL")].iter().find(|(n, _)| *n == signal).map(|(_, name)| *name) {
        return name.to_string();
    }
    format!("SIG{signal}")
}

#[cfg(test)]
#[path = "tests/procs.test.rs"]
mod tests;
