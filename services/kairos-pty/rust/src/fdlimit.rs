// KAI-166: the host's open-file limit (M2 section 4.4).
//
// launchd starts the host with a soft RLIMIT_NOFILE of 256. A live session holds about 3.4
// descriptors here (its PTY master, its keeper's control socket, and a writer clone of it),
// so the host reached about 235 of 256 at its 64-session cap, and any larger cap would fail
// spawns with EMFILE. The host raises its own soft limit to OPEN_FILES_TARGET (never past
// the hard limit) before it opens anything. Each session's keeper gets the original soft
// limit back before exec, so agents keep the limit they had before this change.

use std::sync::atomic::{AtomicU64, Ordering};

/// The host's soft open-file limit after startup: room for about 2,000 sessions, and below
/// macOS's OPEN_MAX (10,240), past which setrlimit refuses a soft limit.
pub const OPEN_FILES_TARGET: u64 = 8_192;

/// The soft limit the host started with, once it raised it; 0 means nothing to restore.
static ORIGINAL_SOFT: AtomicU64 = AtomicU64::new(0);

/// The soft limit to raise to, or None when `soft` is already enough or `hard` allows no more.
pub fn target(soft: u64, hard: u64) -> Option<u64> {
    let want = OPEN_FILES_TARGET.min(hard);
    (soft < want).then_some(want)
}

/// What `raise` did, for the host log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Raised {
    pub before: u64,
    pub after: u64,
    pub hard: u64,
}

fn read() -> Result<libc::rlimit, i32> {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `limit` is a valid out pointer for the call.
    if unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) } == 0 {
        Ok(limit)
    } else {
        Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0))
    }
}

/// Raises this process's soft open-file limit to `target`. Err carries the errno.
pub fn raise() -> Result<Raised, i32> {
    let limit = read()?;
    let (soft, hard) = (limit.rlim_cur, limit.rlim_max);
    let Some(want) = target(soft, hard) else {
        return Ok(Raised { before: soft, after: soft, hard });
    };
    let next = libc::rlimit { rlim_cur: want as libc::rlim_t, rlim_max: limit.rlim_max };
    // SAFETY: `next` is a valid rlimit; lowering nothing, raising the soft limit within the hard one.
    if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &raw const next) } != 0 {
        return Err(std::io::Error::last_os_error().raw_os_error().unwrap_or(0));
    }
    ORIGINAL_SOFT.store(soft, Ordering::SeqCst);
    Ok(Raised { before: soft, after: want, hard })
}

/// The soft limit to give children back, or 0 when the host never raised its own.
pub fn original_soft() -> u64 {
    ORIGINAL_SOFT.load(Ordering::SeqCst)
}

/// Sets the soft open-file limit back to `soft` (from `original_soft`, read before the fork).
/// Runs in a forked child before exec: getrlimit and setrlimit are plain system calls, and
/// nothing here allocates. Returns -1 with errno set on failure, 0 otherwise.
pub fn restore_in_child(soft: u64) -> libc::c_int {
    if soft == 0 {
        return 0;
    }
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: `limit` is a valid out pointer, then a valid rlimit with the soft limit lowered.
    unsafe {
        if libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) != 0 {
            return -1;
        }
        limit.rlim_cur = (soft as libc::rlim_t).min(limit.rlim_max);
        libc::setrlimit(libc::RLIMIT_NOFILE, &raw const limit)
    }
}

#[cfg(test)]
#[path = "tests/fdlimit.test.rs"]
mod tests;
