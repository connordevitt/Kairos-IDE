// The client side of kairosd's KSP named pipe (Phase P.5): the Windows peer of
// the UnixStream the relay and the lifecycle probe use. Overlapped I/O, so the
// relay's reader and writer threads can use clones of one connection at once
// (synchronous pipe I/O serializes them). Read timeouts behave like
// SO_RCVTIMEO: a read that waits too long is cancelled and fails WouldBlock.
// Win32 calls are declared by hand, so no crate is added.
#![allow(clippy::upper_case_acronyms)]

use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

type HANDLE = *mut c_void;
type BOOL = i32;
type DWORD = u32;

const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
const GENERIC_READ: DWORD = 0x8000_0000;
const GENERIC_WRITE: DWORD = 0x4000_0000;
const OPEN_EXISTING: DWORD = 3;
const FILE_FLAG_OVERLAPPED: DWORD = 0x4000_0000;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_BUSY: i32 = 231;
const ERROR_OPERATION_ABORTED: i32 = 995;
const ERROR_IO_PENDING: i32 = 997;
const WAIT_TIMEOUT: DWORD = 0x102;
const INFINITE: DWORD = u32::MAX;
const NO_TIMEOUT: u64 = 0;

#[repr(C)]
struct OVERLAPPED {
    internal: usize,
    internal_high: usize,
    offset: DWORD,
    offset_high: DWORD,
    h_event: HANDLE,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateFileW(name: *const u16, access: DWORD, share: DWORD, sa: *mut c_void, disposition: DWORD, flags: DWORD, template: HANDLE) -> HANDLE;
    fn WaitNamedPipeW(name: *const u16, timeout: DWORD) -> BOOL;
    fn ReadFile(file: HANDLE, buf: *mut c_void, len: DWORD, read: *mut DWORD, overlapped: *mut OVERLAPPED) -> BOOL;
    fn WriteFile(file: HANDLE, buf: *const c_void, len: DWORD, written: *mut DWORD, overlapped: *mut OVERLAPPED) -> BOOL;
    fn GetOverlappedResult(file: HANDLE, overlapped: *mut OVERLAPPED, transferred: *mut DWORD, wait: BOOL) -> BOOL;
    fn CancelIoEx(file: HANDLE, overlapped: *mut OVERLAPPED) -> BOOL;
    fn CreateEventW(sa: *mut c_void, manual_reset: BOOL, initial: BOOL, name: *const u16) -> HANDLE;
    fn WaitForSingleObject(handle: HANDLE, ms: DWORD) -> DWORD;
    fn CloseHandle(handle: HANDLE) -> BOOL;
}

struct Handle {
    handle: HANDLE,
    closed: AtomicBool,
    /// Read timeout in ms; 0 is none. Shared by clones, as a socket's is.
    read_timeout: AtomicU64,
}

// SAFETY: a pipe handle may be used from any thread; each overlapped operation
// has its own OVERLAPPED and event.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

impl Drop for Handle {
    fn drop(&mut self) {
        // SAFETY: the handle is ours and closed once, here.
        unsafe { CloseHandle(self.handle) };
    }
}

impl Handle {
    /// One overlapped operation; with `timeout_ms`, cancelled once it waits that long.
    fn io(&self, timeout_ms: u64, op: impl FnOnce(HANDLE, *mut OVERLAPPED) -> BOOL) -> io::Result<usize> {
        // SAFETY: a fresh manual-reset event, closed below on every path.
        let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
        if event.is_null() {
            return Err(io::Error::last_os_error());
        }
        let mut ov = OVERLAPPED { internal: 0, internal_high: 0, offset: 0, offset_high: 0, h_event: event };
        let started = op(self.handle, &mut ov);
        let mut moved: DWORD = 0;
        let result = if started != 0 || io::Error::last_os_error().raw_os_error() == Some(ERROR_IO_PENDING) {
            let wait = if timeout_ms == NO_TIMEOUT { INFINITE } else { timeout_ms.min(INFINITE as u64 - 1) as DWORD };
            // SAFETY: plain wait on our event.
            let timed_out = unsafe { WaitForSingleObject(event, wait) } == WAIT_TIMEOUT;
            if timed_out {
                // SAFETY: cancels only this operation; `ov` lives until it completes below.
                unsafe { CancelIoEx(self.handle, &mut ov) };
            }
            // SAFETY: `ov` stays alive until the operation completes, which this waits for.
            if unsafe { GetOverlappedResult(self.handle, &mut ov, &mut moved, 1) } != 0 {
                Ok(moved as usize)
            } else {
                let error = io::Error::last_os_error();
                if timed_out && error.raw_os_error() == Some(ERROR_OPERATION_ABORTED) {
                    Err(io::Error::new(io::ErrorKind::WouldBlock, "timed out"))
                } else {
                    Err(error)
                }
            }
        } else {
            Err(io::Error::last_os_error())
        };
        // SAFETY: the event is ours and the operation is finished.
        unsafe { CloseHandle(event) };
        result
    }
}

/// A connection to a named pipe server. Clones share the handle; `shutdown`
/// ends I/O on every clone, like `UnixStream::shutdown(Both)`.
#[derive(Clone)]
pub struct Pipe(Arc<Handle>);

impl Pipe {
    pub fn connect(path: impl AsRef<Path>) -> io::Result<Pipe> {
        let name: Vec<u16> = path.as_ref().as_os_str().encode_wide().chain(std::iter::once(0)).collect();
        for _ in 0..2 {
            // SAFETY: `name` is NUL-terminated; the handle is owned by Handle below.
            let handle = unsafe { CreateFileW(name.as_ptr(), GENERIC_READ | GENERIC_WRITE, 0, std::ptr::null_mut(), OPEN_EXISTING, FILE_FLAG_OVERLAPPED, std::ptr::null_mut()) };
            if handle != INVALID_HANDLE_VALUE {
                return Ok(Pipe(Arc::new(Handle { handle, closed: AtomicBool::new(false), read_timeout: AtomicU64::new(NO_TIMEOUT) })));
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_PIPE_BUSY) {
                return Err(error);
            }
            // Every instance is taken for a moment: wait for the server's next one.
            // SAFETY: plain call with our NUL-terminated name.
            unsafe { WaitNamedPipeW(name.as_ptr(), 2_000) };
        }
        Err(io::Error::from_raw_os_error(ERROR_PIPE_BUSY))
    }

    pub fn try_clone(&self) -> io::Result<Pipe> {
        Ok(self.clone())
    }

    pub fn set_read_timeout(&self, timeout: Option<Duration>) -> io::Result<()> {
        let ms = timeout.map_or(NO_TIMEOUT, |t| (t.as_millis() as u64).max(1));
        self.0.read_timeout.store(ms, Ordering::Release);
        Ok(())
    }

    /// Pipe writes complete once kairosd's buffer takes them; no timeout is applied.
    pub fn set_write_timeout(&self, _timeout: Option<Duration>) -> io::Result<()> {
        Ok(())
    }

    pub fn shutdown(&self, _how: std::net::Shutdown) -> io::Result<()> {
        if !self.0.closed.swap(true, Ordering::AcqRel) {
            // SAFETY: ends pending I/O on our open handle; it is closed on drop.
            unsafe { CancelIoEx(self.0.handle, std::ptr::null_mut()) };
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
        let timeout = self.0.read_timeout.load(Ordering::Acquire);
        // SAFETY: buf is valid for `len` bytes until io() returns.
        match self.0.io(timeout, |h, ov| unsafe { ReadFile(h, buf.as_mut_ptr().cast(), len, std::ptr::null_mut(), ov) }) {
            Err(e) if matches!(e.raw_os_error(), Some(ERROR_BROKEN_PIPE | ERROR_NO_DATA)) => Ok(0),
            Err(e) if e.raw_os_error() == Some(ERROR_OPERATION_ABORTED) && self.0.closed.load(Ordering::Acquire) => Ok(0),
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
        self.0.io(NO_TIMEOUT, |h, ov| unsafe { WriteFile(h, buf.as_ptr().cast(), len, std::ptr::null_mut(), ov) })
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
