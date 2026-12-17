use super::*;

#[test]
fn native_table_finds_this_process() {
    let started = std::time::Instant::now();
    let table = process_table().expect("process table");
    let elapsed = started.elapsed();
    let me = std::process::id() as i32;
    let row = table.iter().find(|r| r.pid == me).expect("own row");
    #[cfg(unix)]
    assert_eq!(row.ppid, std::os::unix::process::parent_id() as i32);
    #[cfg(windows)]
    assert!(row.ppid > 0);
    assert!(!row.zombie);
    assert!(table.len() > 10);
    assert!(elapsed < std::time::Duration::from_secs(2), "walk took {elapsed:?}");
}

#[test]
fn tree_follows_group_and_parents() {
    let row = |pid, ppid, pgid, tty: Option<u64>| ProcRow { pid, ppid, pgid, tty, zombie: false, stopped: false };
    let table = vec![row(10, 1, 10, Some(7)), row(11, 10, 10, Some(7)), row(12, 11, 12, None), row(20, 1, 20, Some(7)), row(30, 1, 30, Some(8))];
    assert_eq!(session_tree(&table, 10, Some(7), &[99]), vec![10, 11, 12, 20]);
    assert_eq!(session_tree(&table, 10, None, &[99]), vec![10, 11, 12]);
}

#[test]
fn tree_excludes_every_listed_pid() {
    let row = |pid, ppid, pgid| ProcRow { pid, ppid, pgid, tty: Some(7), zombie: false, stopped: false };
    let table = vec![row(5, 1, 5), row(10, 5, 10), row(11, 10, 10)];
    // The keeper (5) leads the session on the same terminal; the host (99) is never a member.
    assert_eq!(session_tree(&table, 10, Some(7), &[99, 5]), vec![10, 11]);
}

#[test]
fn running_skips_stopped_and_zombie_rows() {
    let row = |pid, stopped, zombie| ProcRow { pid, ppid: 1, pgid: pid, tty: None, zombie, stopped };
    let table = vec![row(1, false, false), row(2, true, false), row(3, false, true)];
    assert_eq!(running(&table, &[1, 2, 3, 4]), vec![1]);
}

#[test]
#[cfg(unix)]
fn native_table_reports_a_stopped_process() {
    let mut child = std::process::Command::new("/bin/sleep").arg("5").spawn().expect("spawn sleep");
    let pid = child.id() as i32;
    signal_all(&[pid], libc::SIGSTOP);
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut seen = false;
    while std::time::Instant::now() < deadline && !seen {
        let table = process_table().expect("process table");
        seen = table.iter().any(|r| r.pid == pid && r.stopped);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    signal_all(&[pid], libc::SIGKILL);
    let _ = child.wait();
    assert!(seen, "the table never showed the stopped child as stopped");
}
