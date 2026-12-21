// The host's endpoint on Windows: a named pipe that only the current user can
// open (M2 section 3). The Unix endpoint is a 0600 socket in a 0700 folder; a
// pipe has no folder, so its own access list does that job.
use crate::net::Stream;
use crate::pipe_windows::{Event, Overlapped, UserSid};
use std::ffi::c_void;
use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::ptr::null_mut;
use std::time::Duration;

const PIPE_ACCESS_DUPLEX: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
/// Byte type, byte reads, blocking; PIPE_REJECT_REMOTE_CLIENTS keeps the network out.
const PIPE_MODE: u32 = 0x8;
const PIPE_UNLIMITED_INSTANCES: u32 = 255;
const PIPE_BUFFER: u32 = 65_536;
const ERROR_ACCESS_DENIED: i32 = 5;
const ERROR_NO_DATA: i32 = 232;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_IO_PENDING: i32 = 997;
const SDDL_REVISION_1: u32 = 1;

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit: i32,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        open_mode: u32,
        pipe_mode: u32,
        instances: u32,
        out_buffer: u32,
        in_buffer: u32,
        timeout_ms: u32,
        security: *const SecurityAttributes,
    ) -> RawHandle;
    fn ConnectNamedPipe(pipe: RawHandle, overlapped: *mut Overlapped) -> i32;
    fn GetOverlappedResult(file: RawHandle, overlapped: *mut Overlapped, transferred: *mut u32, wait: i32) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn ConvertSidToStringSidW(sid: *const c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(text: *const u16, revision: u32, descriptor: *mut *mut c_void, length: *mut u32) -> i32;
}

/// Memory Windows allocated for us with LocalAlloc.
struct Local(*mut c_void);

impl Drop for Local {
    fn drop(&mut self) {
        // SAFETY: the pointer came from a call that documents LocalFree, and is freed once.
        unsafe { LocalFree(self.0) };
    }
}

// SAFETY: a private heap block with no thread affinity; only its owner reads or frees it.
unsafe impl Send for Local {}

/// The access list as text: protected from inheritance, full access for one user, nobody else.
fn current_user_only(sid: &str) -> String {
    format!("D:P(A;;GA;;;{sid})")
}

fn private_descriptor() -> io::Result<Local> {
    let user = UserSid::current()?;
    // SAFETY: the SID lives in `user`; the returned string is NUL-terminated and
    // freed by `text`; the descriptor is owned by the returned Local.
    unsafe {
        let mut text: *mut u16 = null_mut();
        if ConvertSidToStringSidW(user.as_ptr(), &raw mut text) == 0 {
            return Err(io::Error::last_os_error());
        }
        let owned = Local(text.cast());
        let length = (0..usize::MAX).take_while(|&i| *text.add(i) != 0).count();
        let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        drop(owned);
        let sddl: Vec<u16> = current_user_only(&sid).encode_utf16().chain(Some(0)).collect();
        let mut descriptor: *mut c_void = null_mut();
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &raw mut descriptor, null_mut()) == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(Local(descriptor))
    }
}

pub struct Listener {
    name: Vec<u16>,
    security: Local,
    /// The instance waiting for the next client. One always exists, so the name stays ours.
    next: OwnedHandle,
}

impl Listener {
    /// Creates the pipe. `AddrInUse` when the name exists already: another host serves it.
    pub fn bind(path: &str) -> io::Result<Listener> {
        let name: Vec<u16> = path.encode_utf16().chain(Some(0)).collect();
        let security = private_descriptor()?;
        let next = instance(&name, &security, true).map_err(|e| match e.raw_os_error() {
            Some(ERROR_ACCESS_DENIED) => io::Error::new(io::ErrorKind::AddrInUse, e),
            _ => e,
        })?;
        Ok(Listener { name, security, next })
    }

    /// Waits for one client and hands over its end.
    pub fn accept(&mut self) -> io::Result<Stream> {
        connected(&self.next)?;
        // The next instance comes first: between the two, a client would find no pipe at all.
        let fresh = loop {
            match instance(&self.name, &self.security, false) {
                Ok(fresh) => break fresh,
                Err(_) => std::thread::sleep(Duration::from_millis(50)),
            }
        };
        Stream::from_handle(std::mem::replace(&mut self.next, fresh))
    }
}

fn instance(name: &[u16], security: &Local, first: bool) -> io::Result<OwnedHandle> {
    let attributes = SecurityAttributes { length: size_of::<SecurityAttributes>() as u32, descriptor: security.0, inherit: 0 };
    let mode = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
    // SAFETY: name is NUL-terminated; the attributes and descriptor outlive the call;
    // the handle is checked before it is owned.
    unsafe {
        let handle = CreateNamedPipeW(name.as_ptr(), mode, PIPE_MODE, PIPE_UNLIMITED_INSTANCES, PIPE_BUFFER, PIPE_BUFFER, 0, &raw const attributes);
        if handle as isize == -1 { Err(io::Error::last_os_error()) } else { Ok(OwnedHandle::from_raw_handle(handle)) }
    }
}

fn connected(pipe: &OwnedHandle) -> io::Result<()> {
    let event = Event::new()?;
    let mut overlapped = Overlapped::new(&event);
    // SAFETY: the OVERLAPPED and its event live until GetOverlappedResult has waited for the end.
    unsafe {
        if ConnectNamedPipe(pipe.as_raw_handle(), &raw mut overlapped) != 0 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            // The client arrived first, or arrived and left; its stream then reads EOF.
            Some(ERROR_PIPE_CONNECTED | ERROR_NO_DATA) => Ok(()),
            Some(ERROR_IO_PENDING) => {
                let mut none = 0u32;
                if GetOverlappedResult(pipe.as_raw_handle(), &raw mut overlapped, &raw mut none, 1) != 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
            }
            _ => Err(error),
        }
    }
}

#[cfg(test)]
#[path = "tests/listen_windows.test.rs"]
mod tests;
