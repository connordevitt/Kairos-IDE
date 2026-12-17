// Windows support (Phase P: P.2). The host endpoint is a named pipe, the
// Windows peer of the Unix socket: the coordinator connects with Node's net
// module to the \\.\pipe\<name> path paths.ts gives it. Also the process
// table and kill for the session tree, local time, and free space.
//
// The Win32 calls are declared here by hand, so the port adds no crate
// (Cargo.toml: every dependency needs approval). kernel32 and advapi32 are
// already linked by std.
#![allow(clippy::upper_case_acronyms)]

use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

type HANDLE = *mut c_void;
type BOOL = i32;
type DWORD = u32;

const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
const PIPE_ACCESS_DUPLEX: DWORD = 0x3;
const FILE_FLAG_OVERLAPPED: DWORD = 0x4000_0000;
const FILE_FLAG_FIRST_PIPE_INSTANCE: DWORD = 0x0008_0000;
const PIPE_TYPE_BYTE: DWORD = 0x0;
const PIPE_READMODE_BYTE: DWORD = 0x0;
const PIPE_WAIT: DWORD = 0x0;
const PIPE_REJECT_REMOTE_CLIENTS: DWORD = 0x8;
const PIPE_UNLIMITED_INSTANCES: DWORD = 255;
const PIPE_BUFFER: DWORD = 65_536;
const GENERIC_READ: DWORD = 0x8000_0000;
const GENERIC_WRITE: DWORD = 0x4000_0000;
const OPEN_EXISTING: DWORD = 3;
const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_OPERATION_ABORTED: i32 = 995;
const ERROR_IO_PENDING: i32 = 997;
const TH32CS_SNAPPROCESS: DWORD = 0x2;
const PROCESS_TERMINATE: DWORD = 0x1;
const SDDL_REVISION_1: DWORD = 1;

#[repr(C)]
struct OVERLAPPED {
    internal: usize,
    internal_high: usize,
    offset: DWORD,
    offset_high: DWORD,
    h_event: HANDLE,
}

#[repr(C)]
struct SECURITY_ATTRIBUTES {
    n_length: DWORD,
    lp_security_descriptor: *mut c_void,
    b_inherit_handle: BOOL,
}

#[repr(C)]
struct PROCESSENTRY32W {
    dw_size: DWORD,
    cnt_usage: DWORD,
    th32_process_id: DWORD,
    th32_default_heap_id: usize,
    th32_module_id: DWORD,
    cnt_threads: DWORD,
    th32_parent_process_id: DWORD,
    pc_pri_class_base: i32,
    dw_flags: DWORD,
    sz_exe_file: [u16; 260],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SYSTEMTIME {
    year: u16,
    month: u16,
    day_of_week: u16,
    day: u16,
    hour: u16,
    minute: u16,
    second: u16,
    milliseconds: u16,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(name: *const u16, open_mode: DWORD, pipe_mode: DWORD, max_instances: DWORD, out_size: DWORD, in_size: DWORD, timeout: DWORD, sa: *mut SECURITY_ATTRIBUTES) -> HANDLE;
    fn ConnectNamedPipe(pipe: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
    fn DisconnectNamedPipe(pipe: HANDLE) -> BOOL;
    fn CreateFileW(name: *const u16, access: DWORD, share: DWORD, sa: *mut SECURITY_ATTRIBUTES, disposition: DWORD, flags: DWORD, template: HANDLE) -> HANDLE;
    fn ReadFile(file: HANDLE, buf: *mut c_void, len: DWORD, read: *mut DWORD, overlapped: *mut OVERLAPPED) -> BOOL;
    fn WriteFile(file: HANDLE, buf: *const c_void, len: DWORD, written: *mut DWORD, overlapped: *mut OVERLAPPED) -> BOOL;
    fn GetOverlappedResult(file: HANDLE, overlapped: *mut OVERLAPPED, transferred: *mut DWORD, wait: BOOL) -> BOOL;
    fn CancelIoEx(file: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
    fn CreateEventW(sa: *mut SECURITY_ATTRIBUTES, manual_reset: BOOL, initial: BOOL, name: *const u16) -> HANDLE;
    fn CloseHandle(handle: HANDLE) -> BOOL;
    fn LocalFree(mem: *mut c_void) -> *mut c_void;
    fn CreateToolhelp32Snapshot(flags: DWORD, pid: DWORD) -> HANDLE;
    fn Process32FirstW(snapshot: HANDLE, entry: *mut PROCESSENTRY32W) -> BOOL;
    fn Process32NextW(snapshot: HANDLE, entry: *mut PROCESSENTRY32W) -> BOOL;
    fn OpenProcess(access: DWORD, inherit: BOOL, pid: DWORD) -> HANDLE;
    fn TerminateProcess(process: HANDLE, code: u32) -> BOOL;
    fn FileTimeToSystemTime(file_time: *const u64, system_time: *mut SYSTEMTIME) -> BOOL;
    fn SystemTimeToTzSpecificLocalTime(zone: *const c_void, utc: *const SYSTEMTIME, local: *mut SYSTEMTIME) -> BOOL;
    fn GetDiskFreeSpaceExW(dir: *const u16, free_to_caller: *mut u64, total: *mut u64, total_free: *mut u64) -> BOOL;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl: *const u16, revision: DWORD, sd: *mut *mut c_void, size: *mut DWORD) -> BOOL;
}

fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

fn last_error() -> io::Error {
    io::Error::last_os_error()
}

// ------------------------------------------------------------------ pipe

struct PipeHandle {
    handle: HANDLE,
    closed: AtomicBool,
}

// SAFETY: a pipe handle may be used from any thread; overlapped I/O lets reads
// and writes run at once on one handle, each with its own OVERLAPPED and event.
unsafe impl Send for PipeHandle {}
unsafe impl Sync for PipeHandle {}

impl Drop for PipeHandle {
    fn drop(&mut self) {
        // SAFETY: the handle is ours and closed once, here.
        unsafe { CloseHandle(self.handle) };
    }
}

impl PipeHandle {
    /// Runs one overlapped operation to completion and returns the bytes moved.
    fn io(&self, op: impl FnOnce(HANDLE, *mut OVERLAPPED) -> BOOL) -> io::Result<usize> {
        // SAFETY: a fresh manual-reset event, closed below on every path.
        let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(last_error());
        }
        let mut ov = OVERLAPPED { internal: 0, internal_high: 0, offset: 0, offset_high: 0, h_event: event };
        let started = op(self.handle, &mut ov);
        let mut moved: DWORD = 0;
        let result = if started != 0 || last_error().raw_os_error() == Some(ERROR_IO_PENDING) {
            // SAFETY: `ov` stays alive until the operation completes, which this waits for.
            if unsafe { GetOverlappedResult(self.handle, &mut ov, &mut moved, 1) } != 0 { Ok(moved as usize) } else { Err(last_error()) }
        } else {
            Err(last_error())
        };
        // SAFETY: the event is ours and the operation is finished.
        unsafe { CloseHandle(event) };
        result
    }
}

/// One connected pipe instance: the server side of a coordinator connection.
/// Clones share the handle; `shutdown` ends I/O on every clone, like
/// `UnixStream::shutdown(Both)`.
#[derive(Clone)]
pub struct Pipe(Arc<PipeHandle>);

impl Pipe {
    pub fn try_clone(&self) -> io::Result<Pipe> {
        Ok(self.clone())
    }

    /// Writes already block until done; there is no timeout to clear.
    pub fn set_write_timeout(&self, _timeout: Option<std::time::Duration>) -> io::Result<()> {
        Ok(())
    }

    pub fn shutdown(&self, _how: std::net::Shutdown) -> io::Result<()> {
        if !self.0.closed.swap(true, Ordering::AcqRel) {
            // SAFETY: plain calls on our open handle; they end pending I/O and drop the client.
            unsafe {
                CancelIoEx(self.0.handle, std::ptr::null_mut());
                DisconnectNamedPipe(self.0.handle);
            }
        }
        Ok(())
    }
}

impl io::Read for Pipe {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.0.closed.load(Ordering::Acquire) {
            return Ok(0);
        }
        let len = buf.len().min(u32::MAX as usize) as DWORD;
        // SAFETY: buf is valid for `len` bytes until io() returns.
        match self.0.io(|h, ov| unsafe { ReadFile(h, buf.as_mut_ptr().cast(), len, std::ptr::null_mut(), ov) }) {
            Err(e) if matches!(e.raw_os_error(), Some(ERROR_BROKEN_PIPE | ERROR_OPERATION_ABORTED | ERROR_NO_DATA)) => Ok(0),
            other => other,
        }
    }
}

impl io::Write for Pipe {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.0.closed.load(Ordering::Acquire) {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"));
        }
        let len = buf.len().min(u32::MAX as usize) as DWORD;
        // SAFETY: buf is valid for `len` bytes until io() returns.
        self.0.io(|h, ov| unsafe { WriteFile(h, buf.as_ptr().cast(), len, std::ptr::null_mut(), ov) })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The listening endpoint: always one unconnected instance waiting.
pub struct PipeListener {
    name: Vec<u16>,
    next: Option<Pipe>,
}

/// Only this user (the pipe's owner) and SYSTEM may open the pipe: the Windows
/// peer of the 0600 socket the Unix host binds under umask 0177.
const PIPE_SDDL: &str = "D:P(A;;GA;;;OW)(A;;GA;;;SY)";

fn create_instance(name: &[u16], first: bool) -> io::Result<Pipe> {
    let sddl = wide(PIPE_SDDL);
    let mut sd: *mut c_void = std::ptr::null_mut();
    // SAFETY: sddl is NUL-terminated; sd receives a LocalAlloc'd descriptor, freed below.
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut sd, std::ptr::null_mut()) } == 0 {
        return Err(last_error());
    }
    let mut sa = SECURITY_ATTRIBUTES { n_length: std::mem::size_of::<SECURITY_ATTRIBUTES>() as DWORD, lp_security_descriptor: sd, b_inherit_handle: 0 };
    let open_mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
    let pipe_mode = PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    // SAFETY: name is NUL-terminated and sa points at a valid descriptor.
    let handle = unsafe { CreateNamedPipeW(name.as_ptr(), open_mode, pipe_mode, PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER, PIPE_BUFFER, 0, &mut sa) };
    let error = last_error();
    // SAFETY: sd came from the conversion above and is no longer needed.
    unsafe { LocalFree(sd) };
    if handle == INVALID_HANDLE_VALUE {
        // A first instance that already exists is another host's endpoint.
        return Err(if error.raw_os_error() == Some(ERROR_ACCESS_DENIED) { io::Error::new(io::ErrorKind::AddrInUse, error) } else { error });
    }
    Ok(Pipe(Arc::new(PipeHandle { handle, closed: AtomicBool::new(false) })))
}

impl PipeListener {
    pub fn bind(endpoint: &str) -> io::Result<PipeListener> {
        let name = wide(endpoint);
        let first = create_instance(&name, true)?;
        Ok(PipeListener { name, next: Some(first) })
    }

    /// Waits for a client on the waiting instance, then puts a new one in its place.
    fn accept(&mut self) -> Option<io::Result<Pipe>> {
        let pipe = self.next.take()?;
        // SAFETY: ConnectNamedPipe on our own instance, through PipeHandle::io.
        let connected = match pipe.0.io(|h, ov| unsafe { ConnectNamedPipe(h, ov) }) {
            Ok(_) => true,
            Err(e) => e.raw_os_error() == Some(ERROR_PIPE_CONNECTED),
        };
        match create_instance(&self.name, false) {
            Ok(next) => self.next = Some(next),
            Err(e) => return Some(Err(e)),
        }
        Some(if connected { Ok(pipe) } else { Err(io::Error::other("pipe client left before connecting")) })
    }

    pub fn incoming(mut self) -> impl Iterator<Item = io::Result<Pipe>> {
        std::iter::from_fn(move || self.accept())
    }
}

/// True when another process already serves `endpoint` (M2 section 3, singleton).
pub fn pipe_served(endpoint: &str) -> bool {
    let name = wide(endpoint);
    // SAFETY: name is NUL-terminated; a returned handle is closed at once.
    let handle = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, std::ptr::null_mut(), OPEN_EXISTING, 0, std::ptr::null_mut()) };
    if handle != INVALID_HANDLE_VALUE {
        // SAFETY: the handle we just opened.
        unsafe { CloseHandle(handle) };
        return true;
    }
    // Anything but "not found" (busy: every instance connected; denied: another user's) means it exists.
    last_error().raw_os_error() != Some(ERROR_FILE_NOT_FOUND)
}

// ------------------------------------------------------------- processes

/// Every process as (pid, parent pid), from a Toolhelp snapshot.
pub fn process_list() -> Option<Vec<(i32, i32)>> {
    // SAFETY: the snapshot handle is closed below; the entry is plain data sized by dw_size.
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut entry: PROCESSENTRY32W = std::mem::zeroed();
        entry.dw_size = std::mem::size_of::<PROCESSENTRY32W>() as DWORD;
        let mut rows = Vec::new();
        let mut more = Process32FirstW(snap, &mut entry) != 0;
        while more {
            rows.push((entry.th32_process_id as i32, entry.th32_parent_process_id as i32));
            more = Process32NextW(snap, &mut entry) != 0;
        }
        CloseHandle(snap);
        Some(rows)
    }
}

/// Ends a process at once, as SIGKILL does on Unix.
pub fn kill(pid: i32) {
    if pid <= 0 {
        return;
    }
    // SAFETY: plain calls; a handle we open is closed.
    unsafe {
        let h = OpenProcess(PROCESS_TERMINATE, 0, pid as DWORD);
        if !h.is_null() {
            TerminateProcess(h, 1);
            CloseHandle(h);
        }
    }
}

// ------------------------------------------------------------ time, disk

/// (year - 1900, month 0-11, day, hour, minute) in local time, as libc's tm reports them.
pub fn local_parts(ms: u64) -> Option<(i32, i32, i32, i32, i32)> {
    // FILETIME counts 100 ns ticks since 1601-01-01.
    let ticks = ms.checked_mul(10_000)?.checked_add(116_444_736_000_000_000)?;
    let zero = SYSTEMTIME { year: 0, month: 0, day_of_week: 0, day: 0, hour: 0, minute: 0, second: 0, milliseconds: 0 };
    let (mut utc, mut local) = (zero, zero);
    // SAFETY: valid in and out pointers to plain data.
    unsafe {
        if FileTimeToSystemTime(&ticks, &mut utc) == 0 || SystemTimeToTzSpecificLocalTime(std::ptr::null(), &utc, &mut local) == 0 {
            return None;
        }
    }
    Some((local.year as i32 - 1900, local.month as i32 - 1, local.day as i32, local.hour as i32, local.minute as i32))
}

pub fn free_bytes(dir: &std::path::Path) -> Option<u64> {
    let name = wide(dir);
    let mut free: u64 = 0;
    // SAFETY: name is NUL-terminated; free is a valid out pointer.
    (unsafe { GetDiskFreeSpaceExW(name.as_ptr(), &mut free, std::ptr::null_mut(), std::ptr::null_mut()) } != 0).then_some(free)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn pipe_round_trips_and_is_a_singleton() {
        let name = format!(r"\\.\pipe\kairos-pty-test-{}", std::process::id());
        assert!(!pipe_served(&name));
        let listener = PipeListener::bind(&name).expect("bind");
        assert_eq!(PipeListener::bind(&name).err().map(|e| e.kind()), Some(io::ErrorKind::AddrInUse));
        let server = std::thread::spawn(move || {
            let mut pipe = listener.incoming().next().unwrap().expect("accept");
            let mut buf = [0u8; 5];
            pipe.read_exact(&mut buf).unwrap();
            pipe.write_all(b"pong!").unwrap();
            buf
        });
        std::thread::sleep(std::time::Duration::from_millis(50));
        let mut client = std::fs::OpenOptions::new().read(true).write(true).open(&name).expect("connect");
        client.write_all(b"ping!").unwrap();
        let mut reply = [0u8; 5];
        client.read_exact(&mut reply).unwrap();
        assert_eq!(&server.join().unwrap(), b"ping!");
        assert_eq!(&reply, b"pong!");
    }
}
