// One end of a Windows named pipe that behaves like a `UnixStream`: clones share
// the pipe, reads and writes run at the same time on different threads, timeouts
// apply to the pipe, and `shutdown` wakes every blocked call.
//
// The handle is opened for overlapped I/O, because Windows runs the calls on a
// synchronous handle one at a time: a blocked read would block every write.
//
// Self-contained on purpose. The desktop app's KSP relay compiles this same file
// (`apps/desktop/src-tauri/src/ksp/mod.rs`, by `#[path]`), so it uses std only.
#![allow(dead_code)]
// It mirrors UnixStream, whose calls can fail, so net.rs uses either without a cfg.
#![allow(clippy::unnecessary_wraps)]

use std::ffi::{OsStr, c_void};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const GENERIC_READ_WRITE: u32 = 0x8000_0000 | 0x4000_0000;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
/// SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION: the server may learn who we are, never act as us.
const IDENTIFY_ONLY: u32 = 0x0010_0000 | 0x0001_0000;
const INFINITE: u32 = u32::MAX;
const WAIT_TIMEOUT: u32 = 258;
const ERROR_HANDLE_EOF: i32 = 38;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_PIPE_BUSY: i32 = 231;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;
const ERROR_OPERATION_ABORTED: i32 = 995;
const ERROR_IO_PENDING: i32 = 997;
const SE_KERNEL_OBJECT: u32 = 6;
const OWNER_SECURITY_INFORMATION: u32 = 1;
const TOKEN_QUERY: u32 = 8;
const TOKEN_USER: u32 = 1;
const WIN_BUILTIN_ADMINISTRATORS: u32 = 26;

#[repr(C)]
pub struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: RawHandle,
}

impl Overlapped {
    pub fn new(event: &Event) -> Overlapped {
        Overlapped { internal: 0, internal_high: 0, offset: 0, offset_high: 0, event: event.0.as_raw_handle() }
    }
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(name: *const u16, access: u32, share: u32, security: *const c_void, disposition: u32, flags: u32, template: RawHandle) -> RawHandle;
    fn WaitNamedPipeW(name: *const u16, timeout_ms: u32) -> i32;
    fn CreateEventW(security: *const c_void, manual_reset: i32, initial: i32, name: *const u16) -> RawHandle;
    fn SetEvent(event: RawHandle) -> i32;
    fn ReadFile(file: RawHandle, buffer: *mut u8, length: u32, read: *mut u32, overlapped: *mut Overlapped) -> i32;
    fn WriteFile(file: RawHandle, buffer: *const u8, length: u32, written: *mut u32, overlapped: *mut Overlapped) -> i32;
    fn GetOverlappedResult(file: RawHandle, overlapped: *mut Overlapped, transferred: *mut u32, wait: i32) -> i32;
    fn CancelIoEx(file: RawHandle, overlapped: *mut Overlapped) -> i32;
    fn WaitForMultipleObjects(count: u32, handles: *const RawHandle, wait_all: i32, timeout_ms: u32) -> u32;
    fn GetCurrentProcess() -> RawHandle;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn GetSecurityInfo(
        handle: RawHandle,
        object_type: u32,
        info: u32,
        owner: *mut *mut c_void,
        group: *mut *mut c_void,
        dacl: *mut *mut c_void,
        sacl: *mut *mut c_void,
        descriptor: *mut *mut c_void,
    ) -> u32;
    fn OpenProcessToken(process: RawHandle, access: u32, token: *mut RawHandle) -> i32;
    fn GetTokenInformation(token: RawHandle, class: u32, info: *mut c_void, length: u32, needed: *mut u32) -> i32;
    fn EqualSid(a: *const c_void, b: *const c_void) -> i32;
    fn IsWellKnownSid(sid: *const c_void, kind: u32) -> i32;
}

fn wide(text: &OsStr) -> Vec<u16> {
    text.encode_wide().chain(Some(0)).collect()
}

/// Turns a timeout into the milliseconds a wait takes: 0 stays "now", None is "forever".
fn wait_ms(timeout: Option<Duration>) -> u32 {
    timeout.map_or(INFINITE, |t| u32::try_from(t.as_micros().div_ceil(1_000)).unwrap_or(INFINITE - 1).min(INFINITE - 1))
}

/// A manual-reset event.
pub struct Event(OwnedHandle);

impl Event {
    pub fn new() -> io::Result<Event> {
        // SAFETY: no name and no attributes; the returned handle is checked, then owned here alone.
        unsafe {
            let handle = CreateEventW(null(), 1, 0, null());
            if handle.is_null() { Err(io::Error::last_os_error()) } else { Ok(Event(OwnedHandle::from_raw_handle(handle))) }
        }
    }

    pub fn set(&self) {
        // SAFETY: the handle is open while self lives.
        unsafe { SetEvent(self.0.as_raw_handle()) };
    }
}

struct Inner {
    pipe: OwnedHandle,
    /// Set once by `shutdown`; every wait includes it, so no call can start waiting after it and miss it.
    closed: Event,
    is_closed: AtomicBool,
    /// Timeouts in milliseconds, INFINITE for none.
    read_timeout: AtomicU32,
    write_timeout: AtomicU32,
    /// One event per direction; the lock also keeps two writes from interleaving.
    reading: Mutex<Event>,
    writing: Mutex<Event>,
}

/// One end of a connected pipe. Clones share it; it closes with the last clone,
/// and bytes already written stay readable by the peer until then and after.
pub struct PipeStream(Arc<Inner>);

enum Transfer<'a> {
    Read(&'a mut [u8]),
    Write(&'a [u8]),
}

impl PipeStream {
    /// Takes a connected pipe handle that was opened for overlapped I/O.
    pub fn from_handle(pipe: OwnedHandle) -> io::Result<PipeStream> {
        Ok(PipeStream(Arc::new(Inner {
            pipe,
            closed: Event::new()?,
            is_closed: AtomicBool::new(false),
            read_timeout: AtomicU32::new(INFINITE),
            write_timeout: AtomicU32::new(INFINITE),
            reading: Mutex::new(Event::new()?),
            writing: Mutex::new(Event::new()?),
        })))
    }

    /// Connects to `\\.\pipe\<name>`, waiting up to `timeout` while every instance
    /// is busy. Refuses a pipe that another account created: its owner would
    /// otherwise receive the token this client is about to send.
    pub fn connect(path: impl AsRef<OsStr>, timeout: Duration) -> io::Result<PipeStream> {
        let name = wide(path.as_ref());
        let deadline = Instant::now() + timeout;
        let pipe = loop {
            // SAFETY: name is NUL-terminated and outlives the call; the result is checked before it is owned.
            let handle = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ_WRITE, 0, null(), OPEN_EXISTING, FILE_FLAG_OVERLAPPED | IDENTIFY_ONLY, null_mut()) };
            if handle as isize != -1 {
                // SAFETY: a valid handle from CreateFileW that nothing else owns.
                break unsafe { OwnedHandle::from_raw_handle(handle) };
            }
            let error = io::Error::last_os_error();
            let left = deadline.saturating_duration_since(Instant::now());
            if error.raw_os_error() != Some(ERROR_PIPE_BUSY) {
                return Err(error);
            }
            if left.is_zero() {
                return Err(io::Error::new(io::ErrorKind::TimedOut, "every pipe instance is busy"));
            }
            // SAFETY: as above. 0 would mean the server's default wait, so at least 1 ms.
            unsafe { WaitNamedPipeW(name.as_ptr(), wait_ms(Some(left)).max(1)) };
        };
        if !owned_by_this_user(&pipe)? {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the pipe belongs to another account"));
        }
        PipeStream::from_handle(pipe)
    }

    pub fn try_clone(&self) -> io::Result<PipeStream> {
        Ok(PipeStream(self.0.clone()))
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.read_timeout.store(wait_ms(timeout), Ordering::Release);
        Ok(())
    }

    pub fn set_write_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        self.0.write_timeout.store(wait_ms(timeout), Ordering::Release);
        Ok(())
    }

    /// Ends both directions for every clone: blocked reads see EOF and blocked
    /// writes fail. A pipe has no half-close, so `how` changes nothing.
    pub fn shutdown(&self, _how: std::net::Shutdown) -> io::Result<()> {
        self.0.is_closed.store(true, Ordering::Release);
        self.0.closed.set();
        Ok(())
    }

    /// Runs one transfer to its end. None: `shutdown` ended it.
    fn transfer(&self, mut what: Transfer<'_>) -> io::Result<Option<usize>> {
        let inner = &*self.0;
        let (lock, timeout) = match what {
            Transfer::Read(_) => (&inner.reading, &inner.read_timeout),
            Transfer::Write(_) => (&inner.writing, &inner.write_timeout),
        };
        let event = lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if inner.is_closed.load(Ordering::Acquire) {
            return Ok(None);
        }
        let pipe = inner.pipe.as_raw_handle();
        let mut overlapped = Overlapped::new(&event);
        // SAFETY: the buffer, the OVERLAPPED, and both handles stay in place until
        // GetOverlappedResult(wait = 1) below reports the transfer over; every path out
        // of this block after a started transfer goes through it.
        unsafe {
            let started = match &mut what {
                Transfer::Read(buf) => ReadFile(pipe, buf.as_mut_ptr(), buf.len().min(1 << 30) as u32, null_mut(), &raw mut overlapped),
                Transfer::Write(buf) => WriteFile(pipe, buf.as_ptr(), buf.len().min(1 << 30) as u32, null_mut(), &raw mut overlapped),
            };
            if started == 0 {
                let error = io::Error::last_os_error();
                if error.raw_os_error() != Some(ERROR_IO_PENDING) {
                    return Err(error);
                }
            }
            let waited = WaitForMultipleObjects(2, [event.0.as_raw_handle(), inner.closed.0.as_raw_handle()].as_ptr(), 0, timeout.load(Ordering::Acquire));
            if waited != 0 {
                CancelIoEx(pipe, &raw mut overlapped);
            }
            let mut moved = 0u32;
            if GetOverlappedResult(pipe, &raw mut overlapped, &raw mut moved, 1) != 0 {
                // It may have finished just before the cancel; those bytes count.
                return Ok(Some(moved as usize));
            }
            let error = io::Error::last_os_error();
            match (waited, error.raw_os_error()) {
                (WAIT_TIMEOUT, Some(ERROR_OPERATION_ABORTED)) => Err(io::Error::new(io::ErrorKind::TimedOut, "timeout")),
                (1, Some(ERROR_OPERATION_ABORTED)) => Ok(None),
                _ => Err(error),
            }
        }
    }
}

fn peer_gone(error: &io::Error) -> bool {
    matches!(error.raw_os_error(), Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED | ERROR_NO_DATA | ERROR_HANDLE_EOF))
}

impl Read for PipeStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            match self.transfer(Transfer::Read(buf)) {
                // A peer's empty write completes a read with 0 bytes; that is not EOF.
                Ok(Some(0)) => {}
                Ok(Some(n)) => return Ok(n),
                Ok(None) => return Ok(0),
                Err(e) if peer_gone(&e) => return Ok(0),
                Err(e) => return Err(e),
            }
        }
    }
}

impl Write for PipeStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        match self.transfer(Transfer::Write(buf)) {
            Ok(Some(n)) => Ok(n),
            Ok(None) => Err(io::ErrorKind::BrokenPipe.into()),
            Err(e) if peer_gone(&e) => Err(io::Error::new(io::ErrorKind::BrokenPipe, e)),
            Err(e) => Err(e),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The current user's SID, as the buffer TOKEN_USER fills: its first word points at the SID.
pub struct UserSid(Vec<usize>);

impl UserSid {
    pub fn current() -> io::Result<UserSid> {
        // SAFETY: GetCurrentProcess is a pseudo handle; the token is checked, then owned.
        // The buffer is word-aligned and its byte length is passed with it.
        unsafe {
            let mut token: RawHandle = null_mut();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = OwnedHandle::from_raw_handle(token);
            let mut buffer = vec![0usize; 32];
            let mut needed = 0u32;
            let length = (buffer.len() * size_of::<usize>()) as u32;
            if GetTokenInformation(token.as_raw_handle(), TOKEN_USER, buffer.as_mut_ptr().cast(), length, &raw mut needed) == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(UserSid(buffer))
        }
    }

    /// Points into self's buffer, so it is valid while self lives.
    pub fn as_ptr(&self) -> *const c_void {
        self.0[0] as *const c_void
    }
}

/// True when the pipe's owner is this user, or the Administrators group, which is
/// what Windows records for a pipe this user made from an elevated process.
fn owned_by_this_user(pipe: &OwnedHandle) -> io::Result<bool> {
    let user = UserSid::current()?;
    // SAFETY: the out pointers are valid; `owner` points into `descriptor`, which is
    // freed only after the comparisons.
    unsafe {
        let (mut owner, mut descriptor): (*mut c_void, *mut c_void) = (null_mut(), null_mut());
        let code = GetSecurityInfo(
            pipe.as_raw_handle(),
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &raw mut owner,
            null_mut(),
            null_mut(),
            null_mut(),
            &raw mut descriptor,
        );
        if code != 0 {
            return Err(io::Error::from_raw_os_error(code as i32));
        }
        let ours = !owner.is_null() && (EqualSid(owner, user.as_ptr()) != 0 || IsWellKnownSid(owner, WIN_BUILTIN_ADMINISTRATORS) != 0);
        LocalFree(descriptor);
        Ok(ours)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn waits_round_up_and_never_turn_infinite() {
        assert_eq!(wait_ms(None), INFINITE);
        assert_eq!(wait_ms(Some(Duration::from_micros(1))), 1);
        assert_eq!(wait_ms(Some(Duration::from_millis(250))), 250);
        assert_eq!(wait_ms(Some(Duration::MAX)), INFINITE - 1);
    }

    #[test]
    fn a_missing_pipe_is_not_found() {
        let missing = format!(r"\\.\pipe\kairos-none-{}", std::process::id());
        let error = PipeStream::connect(missing, Duration::from_millis(50)).err().expect("no such pipe");
        assert_eq!(error.kind(), io::ErrorKind::NotFound);
    }
}
