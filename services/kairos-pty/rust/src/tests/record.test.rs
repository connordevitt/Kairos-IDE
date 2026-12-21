use super::*;
use std::sync::atomic::AtomicUsize;

fn temp_dir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("kpty-record-{name}-{}-{}", std::process::id(), now_ms()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn writer(dir: &Path) -> Writer {
    let log = Arc::new(Log::new(None).unwrap());
    Writer::new(dir.to_path_buf(), log, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)))
}

fn id(text: &str) -> Id {
    Id::from(text)
}

#[test]
fn only_plain_ids_name_a_directory() {
    assert!(safe_id("01a251d0-4d0a-7304-94e8-99fb7d962a19"));
    for bad in ["", "..", "a/b", "a b", "x\0"] {
        assert!(!safe_id(bad), "{bad:?}");
    }
}

#[test]
fn first_generation_has_no_seed_and_records_every_byte() {
    let dir = temp_dir("first");
    let mut w = writer(&dir);
    let s = id("s1");
    assert_eq!(w.begin(&s, 1), None);
    w.write(&s, b"hello ");
    w.write(&s, b"world\r\n");
    let (tail, whole) = read_tail(&dir.join("s1"), SEED_BYTES);
    assert_eq!((tail.as_slice(), whole), (&b"hello world\r\n"[..], true));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn segments_roll_without_splitting_a_chunk() {
    let dir = temp_dir("roll");
    let mut w = writer(&dir);
    let s = id("s2");
    w.begin(&s, 1);
    let chunk = vec![b'a'; 65_536];
    for _ in 0..40 {
        w.write(&s, &chunk);
    }
    let segs = segments(&dir.join("s2"));
    assert_eq!(segs.len(), 3, "2.5 MiB in 1 MiB segments");
    assert_eq!(segs[0].2, SEGMENT_BYTES);
    assert_eq!(segs.iter().map(|s| s.2).sum::<u64>(), 40 * 65_536);
    let (tail, whole) = read_tail(&dir.join("s2"), SEED_BYTES);
    assert_eq!((tail.len() as u64, whole), (SEED_BYTES, false));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_resume_seeds_the_tail_then_a_divider_that_is_also_recorded() {
    let dir = temp_dir("resume");
    let mut w = writer(&dir);
    let s = id("s3");
    w.begin(&s, 1);
    w.write(&s, b"before the restart\r\n");
    w.handle(Job::End { id: s.clone(), epoch: 1, reason: "os_stop" });
    let seed = w.begin(&s, 2).expect("a seed");
    assert!(seed.starts_with(b"before the restart\r\n"));
    let text = String::from_utf8_lossy(&seed);
    assert!(text.contains("\u{2500}\u{2500} "), "{text}");
    assert!(seed.windows(MODE_RESET.len()).any(|w| w == MODE_RESET));
    w.write(&s, b"live\r\n");
    let (all, _) = read_tail(&dir.join("s3"), u64::MAX);
    assert_eq!(&all[..seed.len()], &seed[..], "the divider is recorded once, in place");
    assert!(all.ends_with(b"live\r\n"));
    // A retried spawn of generation 2 reuses the recorded divider instead of adding one.
    let again = w.begin(&s, 2).expect("a seed");
    assert_eq!(again, all);
    let gens = std::fs::read_to_string(dir.join("s3").join(GENERATIONS)).unwrap();
    assert_eq!(gens.lines().count(), 3, "{gens}");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn previous_reads_the_last_generation() {
    let dir = temp_dir("prev");
    let mut w = writer(&dir);
    let s = id("s4");
    w.begin(&s, 1);
    w.write(&s, b"x");
    w.handle(Job::End { id: s.clone(), epoch: 1, reason: "exited" });
    let p = previous(&dir.join("s4"));
    assert_eq!((p.epoch, p.reason.as_str()), (Some(1), "exited"));
    assert!(p.ended_ms.is_some());
    w.begin(&s, 2);
    w.write(&s, b"y");
    let p = previous(&dir.join("s4"));
    assert_eq!((p.epoch, p.reason.as_str()), (Some(2), "lost"), "no end line: the host stopped first");
    assert!(p.ended_ms.is_some(), "falls back to the segment's mtime");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn divider_names_a_restart_from_the_boot_time() {
    let ended = 1_796_000_000_000;
    let now = ended + 120_000;
    let at = local_time(ended, now);
    let back = local_time(now, now);
    let prev = |reason: &str| Previous { epoch: Some(1), ended_ms: Some(ended), reason: reason.into() };
    assert_eq!(divider_text(&prev("os_stop"), Some(ended + 60_000), now), format!("Mac restarted {at}, resumed {back}"));
    assert_eq!(divider_text(&prev("os_stop"), Some(ended - 60_000), now), format!("Terminal host stopped {at}, resumed {back}"));
    assert_eq!(divider_text(&prev("exited"), None, now), format!("Session ended {at}, resumed {back}"));
    assert_eq!(at.len(), 5, "same day: HH:MM");
    assert!(local_time(ended - 3 * 86_400_000, now).len() > 5, "another day carries the date");
}

#[test]
fn a_mid_stream_tail_starts_after_a_line_break() {
    assert_eq!(clean_start(b"\x1b[3", true), b"\x1b[3");
    assert_eq!(clean_start(b"8;5mpart\r\nnext", false), b"next");
    assert_eq!(clean_start(b"no break", false), b"no break");
}

#[test]
fn the_disk_guard_pauses_below_the_floor_and_resumes_with_headroom() {
    let dir = temp_dir("guard");
    let mut w = writer(&dir);
    let free = Arc::new(AtomicUsize::new(10 * 1_073_741_824));
    let reader = free.clone();
    w.free = Box::new(move |_| Some(reader.load(Ordering::Relaxed) as u64));
    let s = id("s5");
    w.begin(&s, 1);
    w.write(&s, b"kept ");
    free.store(1_073_741_824, Ordering::Relaxed);
    w.checked_at = None;
    w.write(&s, b"dropped ");
    assert!(w.paused_since.is_some());
    free.store((2.5 * 1_073_741_824.0) as usize, Ordering::Relaxed);
    w.checked_at = None;
    w.write(&s, b"still dropped ");
    assert!(w.paused_since.is_some(), "hysteresis: 2.5 GiB is under the resume mark");
    free.store(4 * 1_073_741_824, Ordering::Relaxed);
    w.checked_at = None;
    w.write(&s, b"back");
    assert_eq!(read_tail(&dir.join("s5"), SEED_BYTES).0, b"kept back");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_recorder_hands_off_without_blocking_and_flushes() {
    let dir = temp_dir("thread");
    let log = Arc::new(Log::new(None).unwrap());
    let r = Recorder::start(Some(dir.clone()), log);
    let s = id("s6");
    assert_eq!(r.begin(&s, 1), None);
    let bytes: Arc<[u8]> = Arc::from(&b"abc"[..]);
    r.data(&s, &bytes);
    r.end(&s, 1, "exited");
    r.flush(Duration::from_secs(5));
    assert_eq!(read_tail(&dir.join("s6"), 10).0, b"abc");
    let seed = r.begin(&s, 2).expect("seed");
    assert!(seed.starts_with(b"abc"));
    assert!(Recorder::disabled().begin(&s, 3).is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(target_os = "macos")]
#[test]
fn boot_time_is_in_the_past() {
    let boot = boot_ms().expect("kern.boottime");
    assert!(boot > 1_600_000_000_000 && boot < now_ms(), "{boot}");
}
