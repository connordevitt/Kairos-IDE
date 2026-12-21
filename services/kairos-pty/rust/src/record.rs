// Full session recording (KAI-159 D2, D3). Every output byte of every generation
// of a session is appended to <recordings>/<session_id>/, in segment files that
// roll at SEGMENT_BYTES, beside generations.jsonl (one JSON line per generation
// start and end). One writer thread owns every file; the core loop only hands it
// shared chunks and never waits on the disk, except once per spawn for the tail
// that seeds a resumed generation. kairosd trims a finished task's recording to
// its last 2 MiB by deleting whole old segments (kairosd cleanup/recordings.ts).
//
// Measured rates (KAI-159 agent-log 2026-12-07) set the constants below.
use crate::log::Log;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// A segment rolls once it holds this much; a chunk never splits across two.
pub const SEGMENT_BYTES: u64 = 1_048_576;
/// The most history a resumed generation's stream starts with.
pub const SEED_BYTES: u64 = 524_288;
/// Recording stops while the volume has less free space than this, and starts
/// again above DISK_RESUME_BYTES.
pub const DISK_FLOOR_BYTES: u64 = 2 * 1_073_741_824;
pub const DISK_RESUME_BYTES: u64 = 3 * 1_073_741_824;
/// Free space is re-read after this many written bytes, or this long, whichever comes first.
const DISK_CHECK_BYTES: u64 = 4 * 1_048_576;
const DISK_CHECK_INTERVAL: Duration = Duration::from_secs(10);
/// Chunks waiting for the writer past this many bytes are dropped (and counted), so a
/// stalled disk never grows the host's memory or slows the ring.
pub const QUEUE_BYTES: usize = 32 * 1_048_576;
/// How long a spawn waits for the writer to answer with the tail.
const BEGIN_WAIT: Duration = Duration::from_secs(1);
/// Open segment files kept across sessions; others are reopened on demand.
const OPEN_FILES: usize = 96;
const GENERATIONS: &str = "generations.jsonl";

pub type Id = Arc<str>;

enum Job {
    Data(Id, Arc<[u8]>),
    Begin { id: Id, epoch: u32, sent: Instant, reply: Sender<Option<Vec<u8>>> },
    End { id: Id, epoch: u32, reason: &'static str },
    Flush(Sender<()>),
}

pub struct Recorder {
    tx: Option<Sender<Job>>,
    queued: Arc<AtomicUsize>,
    dropped: Arc<AtomicUsize>,
}

/// A session_id names a directory only when it is a plain token (the KSP sends UUIDs).
pub fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 128 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

impl Recorder {
    pub fn disabled() -> Recorder {
        Recorder { tx: None, queued: Arc::new(AtomicUsize::new(0)), dropped: Arc::new(AtomicUsize::new(0)) }
    }

    pub fn start(dir: Option<PathBuf>, log: Arc<Log>) -> Recorder {
        let Some(dir) = dir else {
            log.write("recording", json!({ "enabled": false }));
            return Recorder::disabled();
        };
        if let Err(e) = make_dir(&dir) {
            log.write("recording", json!({ "enabled": false, "error": format!("{:?}", e.kind()) }));
            return Recorder::disabled();
        }
        let (tx, rx) = channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let dropped = Arc::new(AtomicUsize::new(0));
        let writer = Writer::new(dir, log.clone(), queued.clone(), dropped.clone());
        if std::thread::Builder::new().name("kpty-record".into()).spawn(move || writer.run(rx)).is_err() {
            log.write("recording", json!({ "enabled": false, "error": "thread" }));
            return Recorder::disabled();
        }
        log.write("recording", json!({ "enabled": true, "segment_bytes": SEGMENT_BYTES, "seed_bytes": SEED_BYTES, "disk_floor_bytes": DISK_FLOOR_BYTES }));
        Recorder { tx: Some(tx), queued, dropped }
    }

    fn send(&self, job: Job) -> bool {
        self.tx.as_ref().is_some_and(|tx| tx.send(job).is_ok())
    }

    /// Hands one output chunk to the writer. Never blocks; past QUEUE_BYTES it drops.
    pub fn data(&self, id: &Id, bytes: &Arc<[u8]>) {
        if self.tx.is_none() || !safe_id(id) {
            return;
        }
        let n = bytes.len();
        if self.queued.fetch_add(n, Ordering::Relaxed) + n > QUEUE_BYTES {
            self.queued.fetch_sub(n, Ordering::Relaxed);
            self.dropped.fetch_add(n, Ordering::Relaxed);
            return;
        }
        if !self.send(Job::Data(id.clone(), bytes.clone())) {
            self.queued.fetch_sub(n, Ordering::Relaxed);
        }
    }

    /// A generation starts. When the session has a recording from an earlier
    /// generation, returns the bytes its stream starts with: the recording's tail,
    /// then a divider. The divider is recorded too, so later resumes show it in place.
    pub fn begin(&self, id: &Id, epoch: u32) -> Option<Vec<u8>> {
        if !safe_id(id) {
            return None;
        }
        let (reply, answer) = channel();
        if !self.send(Job::Begin { id: id.clone(), epoch, sent: Instant::now(), reply }) {
            return None;
        }
        answer.recv_timeout(BEGIN_WAIT).ok().flatten()
    }

    pub fn end(&self, id: &Id, epoch: u32, reason: &'static str) {
        if safe_id(id) {
            self.send(Job::End { id: id.clone(), epoch, reason });
        }
    }

    /// Waits until everything handed over so far is written, or `wait` passes.
    pub fn flush(&self, wait: Duration) {
        let (reply, answer) = channel();
        if self.send(Job::Flush(reply)) {
            let _ = answer.recv_timeout(wait);
        }
    }
}

fn make_dir(dir: &Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(dir)
}

fn open_append(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Segment files of one session, oldest first, as (index, path, size).
pub fn segments(dir: &Path) -> Vec<(u64, PathBuf, u64)> {
    let mut out: Vec<(u64, PathBuf, u64)> = std::fs::read_dir(dir)
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| {
                    let name = e.file_name().into_string().ok()?;
                    let index = name.strip_suffix(".seg")?.parse::<u64>().ok()?;
                    // Asks the file, not its folder entry: Windows updates the entry's size only when
                    // the file closes, and the newest segment is usually still open.
                    let path = e.path();
                    let size = std::fs::metadata(&path).ok()?.len();
                    Some((index, path, size))
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_unstable_by_key(|s| s.0);
    out
}

fn segment_name(index: u64) -> String {
    format!("{index:08}.seg")
}

/// The last `max` bytes across the segments, and whether that is the whole recording.
pub fn read_tail(dir: &Path, max: u64) -> (Vec<u8>, bool) {
    let segs = segments(dir);
    let total: u64 = segs.iter().map(|s| s.2).sum();
    let mut want = total.min(max);
    let whole = want == total;
    let mut parts: Vec<Vec<u8>> = Vec::new();
    for (_, path, size) in segs.iter().rev() {
        if want == 0 {
            break;
        }
        let take = want.min(*size);
        let mut buf = vec![0u8; take as usize];
        let ok = File::open(path).and_then(|mut f| {
            f.seek(SeekFrom::Start(size - take))?;
            f.read_exact(&mut buf)
        });
        if ok.is_err() {
            break;
        }
        parts.push(buf);
        want -= take;
    }
    parts.reverse();
    (parts.concat(), whole)
}

/// A tail cut from the middle of the stream starts after its first line break (within
/// 8 KiB), so it never begins inside an escape sequence or a UTF-8 character.
pub fn clean_start(tail: &[u8], whole: bool) -> &[u8] {
    if whole {
        return tail;
    }
    match tail.iter().take(8_192).position(|&b| b == b'\n') {
        Some(i) => &tail[i + 1..],
        None => tail,
    }
}

/// Leaves any full-screen or input mode the old program had on, without clearing the
/// screen or scrollback: main screen, default colors, cursor shown, full scroll region,
/// no mouse reporting, no bracketed paste, normal cursor keys.
pub const MODE_RESET: &[u8] = b"\x1b[0m\x1b[?1049l\x1b[?47l\x1b[r\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?2004l\x1b[?1l\x1b>";

pub fn divider(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(MODE_RESET);
    out.extend_from_slice(b"\r\n\r\n\x1b[2m\xe2\x94\x80\xe2\x94\x80 ");
    out.extend_from_slice(text.as_bytes());
    out.extend_from_slice(b" \xe2\x94\x80\xe2\x94\x80\x1b[0m\r\n\r\n");
    out
}

/// The previous generation as generations.jsonl and the segments describe it.
#[derive(Debug, PartialEq)]
pub struct Previous {
    pub epoch: Option<u32>,
    /// When it ended: its end line, else the newest segment's modification time.
    pub ended_ms: Option<u64>,
    /// Its end reason, or "lost" when the host stopped before writing one.
    pub reason: String,
}

pub fn previous(dir: &Path) -> Previous {
    let mut epoch = None;
    let mut ended = None;
    let mut reason = "lost".to_string();
    if let Ok(text) = std::fs::read_to_string(dir.join(GENERATIONS)) {
        for line in text.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
            let e = v["epoch"].as_u64().map(|e| e as u32);
            match v["event"].as_str() {
                Some("start") => {
                    epoch = e;
                    ended = None;
                    reason = "lost".into();
                }
                Some("end") if e == epoch => {
                    ended = v["at_ms"].as_u64();
                    reason = v["reason"].as_str().unwrap_or("exited").to_string();
                }
                _ => {}
            }
        }
    }
    if ended.is_none() {
        ended = segments(dir)
            .last()
            .and_then(|(_, path, _)| std::fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64);
    }
    Previous { epoch, ended_ms: ended, reason }
}

/// The divider's words: what ended the previous generation, when, and when this one began.
pub fn divider_text(prev: &Previous, boot_ms: Option<u64>, now: u64) -> String {
    let resumed = local_time(now, now);
    let Some(ended) = prev.ended_ms else { return format!("Resumed {resumed}") };
    let at = local_time(ended, now);
    if boot_ms.is_some_and(|boot| boot > ended) {
        return format!("Mac restarted {at}, resumed {resumed}");
    }
    match prev.reason.as_str() {
        "os_stop" | "host_drain" | "lost" => format!("Terminal host stopped {at}, resumed {resumed}"),
        _ => format!("Session ended {at}, resumed {resumed}"),
    }
}

/// `HH:MM` in local time, with the date in front when it is not today.
pub fn local_time(ms: u64, now: u64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (Some(t), Some(today)) = (local_parts(ms), local_parts(now)) else { return String::new() };
    let clock = format!("{:02}:{:02}", t.3, t.4);
    if (t.0, t.1, t.2) == (today.0, today.1, today.2) { clock } else { format!("{} {} {clock}", MONTHS[t.1 as usize % 12], t.2) }
}

/// (year, month 0-11, day, hour, minute) in the local time zone.
#[cfg(windows)]
use crate::win32::local_parts;

#[cfg(unix)]
fn local_parts(ms: u64) -> Option<(i32, i32, i32, i32, i32)> {
    let secs = (ms / 1000) as libc::time_t;
    // SAFETY: tm is plain data that localtime_r fills; both pointers are valid.
    unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&raw const secs, &raw mut tm).is_null() {
            return None;
        }
        Some((tm.tm_year, tm.tm_mon, tm.tm_mday, tm.tm_hour, tm.tm_min))
    }
}

/// When the machine booted (macOS kern.boottime; Windows's uptime counter).
#[cfg_attr(windows, expect(clippy::unnecessary_wraps, reason = "macOS can fail to answer"))]
pub fn boot_ms() -> Option<u64> {
    #[cfg(target_os = "macos")]
    {
        let mut tv: libc::timeval = libc::timeval { tv_sec: 0, tv_usec: 0 };
        let mut size = size_of::<libc::timeval>();
        let name = c"kern.boottime";
        // SAFETY: name is NUL-terminated; tv and size are valid out pointers of the right size.
        let rc = unsafe { libc::sysctlbyname(name.as_ptr(), (&raw mut tv).cast(), &raw mut size, std::ptr::null_mut(), 0) };
        if rc == 0 && tv.tv_sec > 0 {
            return Some(tv.tv_sec as u64 * 1000 + tv.tv_usec as u64 / 1000);
        }
        None
    }
    #[cfg(windows)]
    return Some(now_ms().saturating_sub(crate::win32::uptime_ms()));
    #[cfg(not(any(target_os = "macos", windows)))]
    None
}

/// Free bytes for an unprivileged writer on the volume holding `dir`.
pub fn free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(windows)]
    return crate::win32::free_bytes(dir);
    #[cfg(unix)]
    unix_free_bytes(dir)
}

#[cfg(unix)]
fn unix_free_bytes(dir: &Path) -> Option<u64> {
    let c = std::ffi::CString::new(dir.as_os_str().as_encoded_bytes()).ok()?;
    // SAFETY: statvfs is plain data that statvfs(3) fills; c is NUL-terminated.
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &raw mut st) != 0 {
            return None;
        }
        // macOS counts blocks in 32 bits and Linux in 64, so this conversion is needed on one of them only.
        #[allow(clippy::useless_conversion, clippy::unnecessary_cast)]
        let free = u64::from(st.f_bavail) * st.f_frsize as u64;
        Some(free)
    }
}

struct Open {
    file: File,
    index: u64,
    size: u64,
    used: u64,
}

type FreeSpace = Box<dyn Fn(&Path) -> Option<u64> + Send>;

struct Writer {
    dir: PathBuf,
    log: Arc<Log>,
    queued: Arc<AtomicUsize>,
    dropped: Arc<AtomicUsize>,
    open: HashMap<Id, Open>,
    use_counter: u64,
    /// Sessions whose writes failed; they are not retried until their next generation.
    failed: HashSet<Id>,
    paused_since: Option<u64>,
    since_check: u64,
    /// None until the first check, so the first write always checks.
    checked_at: Option<Instant>,
    reported_dropped: usize,
    /// Free space reader; tests replace it.
    free: FreeSpace,
}

impl Writer {
    fn new(dir: PathBuf, log: Arc<Log>, queued: Arc<AtomicUsize>, dropped: Arc<AtomicUsize>) -> Writer {
        Writer {
            dir,
            log,
            queued,
            dropped,
            open: HashMap::new(),
            use_counter: 0,
            failed: HashSet::new(),
            paused_since: None,
            since_check: 0,
            checked_at: None,
            reported_dropped: 0,
            free: Box::new(free_bytes),
        }
    }

    fn run(mut self, rx: Receiver<Job>) {
        loop {
            match rx.recv_timeout(DISK_CHECK_INTERVAL) {
                Ok(job) => self.handle(job),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            self.report_dropped();
        }
    }

    fn handle(&mut self, job: Job) {
        match job {
            Job::Data(id, bytes) => {
                self.queued.fetch_sub(bytes.len(), Ordering::Relaxed);
                self.write(&id, &bytes);
            }
            Job::Begin { id, epoch, sent, reply } => {
                let queued_ms = sent.elapsed().as_millis() as u64;
                let started = Instant::now();
                let seed = self.begin(&id, epoch);
                self.log.write("recording_begin", json!({ "session_id": &*id, "runtime_epoch": epoch, "queued_ms": queued_ms, "work_ms": started.elapsed().as_millis() as u64, "seed_bytes": seed.as_ref().map_or(0, Vec::len) }));
                let _ = reply.send(seed);
            }
            Job::End { id, epoch, reason } => {
                self.generation_line(&id, json!({ "event": "end", "epoch": epoch, "at_ms": now_ms(), "reason": reason }));
                self.open.remove(&id);
            }
            Job::Flush(reply) => {
                let _ = reply.send(());
            }
        }
    }

    fn session_dir(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    fn report_dropped(&mut self) {
        let dropped = self.dropped.load(Ordering::Relaxed);
        if dropped != self.reported_dropped {
            self.log.write("recording_dropped", json!({ "bytes_total": dropped, "reason": "queue_full" }));
            self.reported_dropped = dropped;
        }
    }

    /// The disk guard: pauses below DISK_FLOOR_BYTES, resumes above DISK_RESUME_BYTES.
    fn disk_ok(&mut self, incoming: u64) -> bool {
        self.since_check += incoming;
        if self.since_check < DISK_CHECK_BYTES && self.checked_at.is_some_and(|at| at.elapsed() < DISK_CHECK_INTERVAL) {
            return self.paused_since.is_none();
        }
        self.since_check = 0;
        self.checked_at = Some(Instant::now());
        let Some(free) = (self.free)(&self.dir) else { return self.paused_since.is_none() };
        match self.paused_since {
            None if free < DISK_FLOOR_BYTES => {
                self.paused_since = Some(now_ms());
                self.open.clear();
                self.log.write("recording_paused", json!({ "reason": "disk_low", "free_bytes": free, "floor_bytes": DISK_FLOOR_BYTES }));
            }
            Some(since) if free >= DISK_RESUME_BYTES => {
                self.paused_since = None;
                self.log.write("recording_resumed", json!({ "free_bytes": free, "paused_ms": now_ms().saturating_sub(since) }));
            }
            _ => {}
        }
        self.paused_since.is_none()
    }

    fn write(&mut self, id: &Id, bytes: &[u8]) {
        if self.failed.contains(id) || !self.disk_ok(bytes.len() as u64) {
            return;
        }
        if let Err(e) = self.append(id, bytes) {
            self.open.remove(id);
            self.failed.insert(id.clone());
            self.log.write("recording_error", json!({ "session_id": &**id, "code": format!("{:?}", e.kind()), "errno": e.raw_os_error() }));
        }
    }

    #[expect(clippy::expect_used, reason = "the file is opened and inserted just above")]
    fn append(&mut self, id: &Id, bytes: &[u8]) -> std::io::Result<()> {
        self.use_counter += 1;
        let counter = self.use_counter;
        if !self.open.contains_key(id) {
            if self.open.len() >= OPEN_FILES
                && let Some(oldest) = self.open.iter().min_by_key(|(_, o)| o.used).map(|(k, _)| k.clone())
            {
                self.open.remove(&oldest);
            }
            let dir = self.session_dir(id);
            make_dir(&dir)?;
            let (index, size) = segments(&dir).last().map_or((1, 0), |(i, _, s)| (*i, *s));
            let file = open_append(&dir.join(segment_name(index)))?;
            self.open.insert(id.clone(), Open { file, index, size, used: counter });
        }
        let dir = self.session_dir(id);
        let open = self.open.get_mut(id).expect("opened above");
        open.used = counter;
        if open.size >= SEGMENT_BYTES {
            open.index += 1;
            open.file = open_append(&dir.join(segment_name(open.index)))?;
            open.size = 0;
        }
        open.file.write_all(bytes)?;
        open.size += bytes.len() as u64;
        Ok(())
    }

    fn generation_line(&mut self, id: &str, line: Value) {
        let dir = self.session_dir(id);
        let result = make_dir(&dir).and_then(|()| open_append(&dir.join(GENERATIONS))).and_then(|mut f| f.write_all(format!("{line}\n").as_bytes()));
        if let Err(e) = result {
            self.log.write("recording_error", json!({ "session_id": id, "code": format!("{:?}", e.kind()), "errno": e.raw_os_error() }));
        }
    }

    fn begin(&mut self, id: &Id, epoch: u32) -> Option<Vec<u8>> {
        self.failed.remove(id);
        let dir = self.session_dir(id);
        let prev = previous(&dir);
        let (tail, whole) = read_tail(&dir, SEED_BYTES);
        if prev.epoch == Some(epoch) {
            // A retried spawn of the same generation: its divider is already recorded.
            return if tail.is_empty() { None } else { Some(clean_start(&tail, whole).to_vec()) };
        }
        self.open.remove(id);
        self.generation_line(id, json!({ "event": "start", "epoch": epoch, "at_ms": now_ms() }));
        if tail.is_empty() {
            return None;
        }
        let now = now_ms();
        let line = divider(&divider_text(&prev, boot_ms(), now));
        self.write(id, &line);
        let mut seed = clean_start(&tail, whole).to_vec();
        seed.extend_from_slice(&line);
        self.log.write(
            "recording_seed",
            json!({ "session_id": &**id, "runtime_epoch": epoch, "previous_epoch": prev.epoch, "bytes": seed.len(), "previous_reason": prev.reason }),
        );
        Some(seed)
    }
}

#[cfg(test)]
#[path = "tests/record.test.rs"]
mod tests;
