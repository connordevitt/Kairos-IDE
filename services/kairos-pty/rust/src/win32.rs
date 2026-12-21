// The Windows calls the host needs beyond pipes: job objects (which end a whole
// process tree), the process list, disk space, local time, and stop events.
use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};

const JOB_BASIC_PROCESS_ID_LIST: u32 = 3;
const JOB_EXTENDED_LIMIT_INFORMATION: u32 = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x2000;
const ERROR_MORE_DATA: i32 = 234;
const PROCESS_TERMINATE: u32 = 0x1;
const PROCESS_SET_QUOTA: u32 = 0x100;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const TH32CS_SNAPPROCESS: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    low: u32,
    high: u32,
}

impl FileTime {
    fn ticks(self) -> u64 {
        (u64::from(self.high) << 32) | u64::from(self.low)
    }
}

#[repr(C)]
#[derive(Default)]
struct SystemTime {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

/// JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Only `flags` is ever set.
#[repr(C)]
#[derive(Default)]
struct JobLimits {
    process_time: i64,
    job_time: i64,
    flags: u32,
    min_working_set: usize,
    max_working_set: usize,
    active_processes: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
    io_counters: [u64; 6],
    memory: [usize; 4],
}

/// PROCESSENTRY32W
#[repr(C)]
struct ProcessEntry {
    size: u32,
    usage: u32,
    pid: u32,
    heap: usize,
    module: u32,
    threads: u32,
    parent: u32,
    priority: i32,
    flags: u32,
    file: [u16; 260],
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateJobObjectW(security: *const c_void, name: *const u16) -> RawHandle;
    fn SetInformationJobObject(job: RawHandle, class: u32, info: *const c_void, length: u32) -> i32;
    fn QueryInformationJobObject(job: RawHandle, class: u32, info: *mut c_void, length: u32, returned: *mut u32) -> i32;
    fn AssignProcessToJobObject(job: RawHandle, process: RawHandle) -> i32;
    fn TerminateJobObject(job: RawHandle, code: u32) -> i32;
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> RawHandle;
    fn TerminateProcess(process: RawHandle, code: u32) -> i32;
    fn GetProcessTimes(process: RawHandle, created: *mut FileTime, exited: *mut FileTime, kernel: *mut FileTime, user: *mut FileTime) -> i32;
    fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> RawHandle;
    fn Process32FirstW(snapshot: RawHandle, entry: *mut ProcessEntry) -> i32;
    fn Process32NextW(snapshot: RawHandle, entry: *mut ProcessEntry) -> i32;
    fn GetDiskFreeSpaceExW(folder: *const u16, available: *mut u64, total: *mut u64, free: *mut u64) -> i32;
    fn FileTimeToSystemTime(time: *const FileTime, out: *mut SystemTime) -> i32;
    fn SystemTimeToTzSpecificLocalTime(zone: *const c_void, utc: *const SystemTime, local: *mut SystemTime) -> i32;
    fn GetTickCount64() -> u64;
    fn SetConsoleCtrlHandler(handler: Option<unsafe extern "system" fn(u32) -> i32>, add: i32) -> i32;
}

/// A job object: every process in it, and every process those start, ends together.
pub struct Job(OwnedHandle);

impl Job {
    /// The job ends its processes when its last handle closes, so a host that
    /// crashes leaves no session behind, as a lost terminal does on Unix.
    pub fn new() -> io::Result<Job> {
        // SAFETY: no name and no attributes; the handle is checked, then owned.
        let job = unsafe {
            let handle = CreateJobObjectW(null(), null());
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            Job(OwnedHandle::from_raw_handle(handle))
        };
        job.set_flags(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)?;
        Ok(job)
    }

    fn set_flags(&self, flags: u32) -> io::Result<()> {
        let limits = JobLimits { flags, ..JobLimits::default() };
        // SAFETY: the struct has the layout of the class it is passed with, and its size.
        let ok = unsafe {
            SetInformationJobObject(self.0.as_raw_handle(), JOB_EXTENDED_LIMIT_INFORMATION, (&raw const limits).cast(), size_of::<JobLimits>() as u32)
        };
        if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }

    /// Lets what still runs outlive the job, for a command that ended by itself.
    pub fn release(&self) {
        let _ = self.set_flags(0);
    }

    /// Adds the session's first process and any child it started before this call.
    pub fn adopt(&self, pid: u32, process: RawHandle) -> io::Result<()> {
        // SAFETY: both handles are open for the call.
        if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), process) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // From here on new children join by themselves. The few that may have started
        // earlier are found by parent; one may start a child while being added, so repeat.
        let Some(born) = created(process) else { return Ok(()) };
        for _ in 0..8 {
            let inside: Vec<u32> = self.pids().unwrap_or_default();
            let mut added = false;
            for (child, parent) in processes() {
                if inside.contains(&child) || !(parent == pid || inside.contains(&parent)) {
                    continue;
                }
                let Some(handle) = open_process(child, PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION) else { continue };
                // A parent number can be left over from an earlier process; a real child is younger.
                if created(handle.as_raw_handle()).is_none_or(|t| t < born) {
                    continue;
                }
                // SAFETY: both handles are open for the call.
                added |= unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), handle.as_raw_handle()) } != 0;
            }
            if !added {
                break;
            }
        }
        Ok(())
    }

    /// Ends every process in the job at once.
    pub fn terminate(&self, code: u32) {
        // SAFETY: the job handle is open while self lives.
        unsafe { TerminateJobObject(self.0.as_raw_handle(), code) };
    }

    /// The processes still running in the job. None when Windows does not say.
    pub fn pids(&self) -> Option<Vec<u32>> {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two u32 counts, then one usize per process.
        let mut buffer = vec![0usize; 1_025];
        let length = (buffer.len() * size_of::<usize>()) as u32;
        // SAFETY: the buffer is word-aligned and its byte length is passed with it.
        let ok = unsafe { QueryInformationJobObject(self.0.as_raw_handle(), JOB_BASIC_PROCESS_ID_LIST, buffer.as_mut_ptr().cast(), length, null_mut()) };
        if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_MORE_DATA) {
            return None;
        }
        // SAFETY: the counts are the first two u32 of the buffer.
        let listed = unsafe { *buffer.as_ptr().cast::<u32>().add(1) } as usize;
        let first = 8 / size_of::<usize>();
        Some(buffer[first..].iter().take(listed).map(|&pid| pid as u32).collect())
    }
}

fn open_process(pid: u32, access: u32) -> Option<OwnedHandle> {
    // SAFETY: the handle is checked before it is owned.
    unsafe {
        let handle = OpenProcess(access, 0, pid);
        (!handle.is_null()).then(|| OwnedHandle::from_raw_handle(handle))
    }
}

/// When a process started, in Windows's own ticks.
fn created(process: RawHandle) -> Option<u64> {
    let mut times = [FileTime::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: four valid out pointers; the process handle is open for the call.
    let ok = unsafe { GetProcessTimes(process, created, exited, kernel, user) };
    (ok != 0).then(|| times[0].ticks())
}

/// Every process as (pid, parent pid).
fn processes() -> Vec<(u32, u32)> {
    let mut rows = Vec::new();
    // SAFETY: the snapshot handle is checked, then owned; `entry` is plain data whose
    // size field tells Windows how much it may fill.
    unsafe {
        let handle = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if handle as isize == -1 {
            return rows;
        }
        let snapshot = OwnedHandle::from_raw_handle(handle);
        let mut entry: ProcessEntry = std::mem::zeroed();
        entry.size = size_of::<ProcessEntry>() as u32;
        let mut more = Process32FirstW(snapshot.as_raw_handle(), &raw mut entry);
        while more != 0 {
            rows.push((entry.pid, entry.parent));
            more = Process32NextW(snapshot.as_raw_handle(), &raw mut entry);
        }
    }
    rows
}

/// Ends one process (kairos-term, which starts no others).
pub fn kill(pid: i32) {
    if let Some(process) = open_process(pid as u32, PROCESS_TERMINATE) {
        // SAFETY: the handle is open for the call.
        unsafe { TerminateProcess(process.as_raw_handle(), crate::win_command::KILLED_EXIT) };
    }
}

/// Free bytes for this user on the volume holding `dir`.
pub fn free_bytes(dir: &std::path::Path) -> Option<u64> {
    let folder: Vec<u16> = dir.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut available = 0u64;
    // SAFETY: the path is NUL-terminated; the unused outputs may be null.
    let ok = unsafe { GetDiskFreeSpaceExW(folder.as_ptr(), &raw mut available, null_mut(), null_mut()) };
    (ok != 0).then_some(available)
}

/// (years since 1900, month 0-11, day, hour, minute) in local time, like C's `tm`.
pub fn local_parts(unix_ms: u64) -> Option<(i32, i32, i32, i32, i32)> {
    // FILETIME counts 100 ns from 1601; Unix time starts 11,644,473,600 s later.
    let ticks = unix_ms.checked_add(11_644_473_600_000)?.checked_mul(10_000)?;
    let time = FileTime { low: ticks as u32, high: (ticks >> 32) as u32 };
    let (mut utc, mut local) = (SystemTime::default(), SystemTime::default());
    // SAFETY: valid in and out pointers; a null zone means the current one.
    let ok =
        unsafe { FileTimeToSystemTime(&raw const time, &raw mut utc) != 0 && SystemTimeToTzSpecificLocalTime(null(), &raw const utc, &raw mut local) != 0 };
    ok.then(|| (i32::from(local.year) - 1900, i32::from(local.month) - 1, i32::from(local.day), i32::from(local.hour), i32::from(local.minute)))
}

/// Milliseconds since Windows started.
pub fn uptime_ms() -> u64 {
    // SAFETY: takes nothing and cannot fail.
    unsafe { GetTickCount64() }
}

static STOP: std::sync::Mutex<Option<crate::msg::Tx>> = std::sync::Mutex::new(None);

/// Windows calls this on its own thread. Returning from a close, logoff, or shutdown
/// event ends the process, so those wait here while the host drains and exits itself.
unsafe extern "system" fn on_stop(event: u32) -> i32 {
    let name = match event {
        0 => "CTRL_C",
        1 => "CTRL_BREAK",
        2 => "CTRL_CLOSE",
        5 => "CTRL_LOGOFF",
        _ => "CTRL_SHUTDOWN",
    };
    let sent = STOP.lock().is_ok_and(|tx| tx.as_ref().is_some_and(|tx| tx.send(crate::msg::Msg::OsStop(name)).is_ok()));
    if sent && event >= 2 {
        std::thread::sleep(std::time::Duration::from_secs(30));
    }
    1
}

/// Turns console stop events into the drain path (M2 section 6.1).
pub fn wait_stop_events(tx: crate::msg::Tx) {
    if let Ok(mut slot) = STOP.lock() {
        *slot = Some(tx);
    }
    // SAFETY: on_stop has the handler's signature and lives for the whole program.
    unsafe { SetConsoleCtrlHandler(Some(on_stop), 1) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn struct_sizes_match_windows() {
        #[cfg(target_pointer_width = "64")]
        assert_eq!((size_of::<JobLimits>(), size_of::<ProcessEntry>()), (144, 568));
        assert_eq!((size_of::<SystemTime>(), size_of::<FileTime>()), (16, 8));
    }

    #[test]
    fn the_epoch_is_1969_or_1970_here() {
        let (year, ..) = local_parts(0).expect("a local time");
        assert!((69..=70).contains(&year), "{year}");
    }

    #[test]
    fn a_job_ends_its_process() {
        let mut child = std::process::Command::new("cmd.exe").args(["/d", "/c", "pause"]).stdin(std::process::Stdio::piped()).spawn().expect("cmd");
        let job = Job::new().expect("job");
        job.adopt(child.id(), child.as_raw_handle()).expect("adopt");
        assert!(job.pids().expect("pids").contains(&child.id()));
        job.terminate(crate::win_command::KILLED_EXIT);
        assert_eq!(child.wait().expect("wait").code(), Some(crate::win_command::KILLED_EXIT as i32));
    }
}
