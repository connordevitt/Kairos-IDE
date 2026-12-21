use super::{OPEN_FILES_TARGET, original_soft, raise, restore_in_child, target};
use std::os::unix::process::CommandExt;

#[test]
fn the_target_is_the_fixed_value_capped_by_the_hard_limit() {
    assert_eq!(target(256, u64::MAX >> 1), Some(OPEN_FILES_TARGET), "launchd's 256 soft, unlimited hard");
    assert_eq!(target(256, 1_024), Some(1_024), "never past the hard limit");
    assert_eq!(target(256, 256), None, "nothing to raise when soft equals hard");
    assert_eq!(target(OPEN_FILES_TARGET, u64::MAX >> 1), None, "already enough");
    assert_eq!(target(20_000, u64::MAX >> 1), None, "a higher soft limit is never lowered");
}

fn soft_now() -> u64 {
    let mut limit = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    // SAFETY: valid out pointer.
    assert_eq!(unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &raw mut limit) }, 0);
    limit.rlim_cur
}

// Raising only ever increases this test process's soft limit, so tests running beside it are unaffected.
#[test]
fn raise_lifts_the_soft_limit_and_a_child_gets_the_original_back() {
    let raised = raise().expect("setrlimit");
    assert!(raised.after >= raised.before);
    assert_eq!(soft_now(), raised.after);
    assert!(raised.after >= OPEN_FILES_TARGET.min(raised.hard));
    let original = original_soft();
    let mut command = std::process::Command::new("/bin/sh");
    command.args(["-c", "ulimit -n"]);
    // SAFETY: restore_in_child makes only getrlimit and setrlimit calls.
    unsafe {
        command.pre_exec(move || if restore_in_child(original) == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) });
    }
    let out = command.output().expect("sh runs");
    let shown: u64 = String::from_utf8_lossy(&out.stdout).trim().parse().expect("ulimit -n prints a number");
    // When this process started below the target, the child sees that starting limit; otherwise nothing was raised.
    let expected = if original == 0 { raised.after } else { original };
    assert_eq!(shown, expected);
}
