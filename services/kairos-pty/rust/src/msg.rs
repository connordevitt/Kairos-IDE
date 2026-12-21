// Messages from worker threads to the core loop. The core thread owns every
// piece of host state; other threads only block on I/O and report back here.
use crate::frame::RawFrame;
use crate::net::Stream;
use crate::pty_shared::PtyChunk;

pub enum Msg {
    Accept(Stream),
    ConnFrames(u64, Vec<RawFrame>),
    ConnFrameError(u64, String),
    ConnClosed(u64),
    ConnDrained(u64),
    PtyData(u64, PtyChunk),
    /// The child process ended; the exit order (M2 section 7.6) continues.
    ChildExited {
        sid: u64,
        code: Option<i32>,
        signal: Option<i32>,
    },
    /// Drain wait and tree walk finished; stream.exit can be appended.
    ExitReady {
        sid: u64,
        survivors: Vec<i32>,
        output_complete: Option<bool>,
        walk_failed: bool,
    },
    TerminateForced(u64),
    #[cfg_attr(windows, allow(dead_code))]
    TreeWalkFailed(u64),
    InputWriteFailed(u64),
    ModelFrames(u64, Vec<RawFrame>),
    ModelFrameError(u64, String),
    ModelStderr(u64, Vec<u8>),
    ModelExited(u64, String),
    ModelWritable(u64),
    OsStop(&'static str),
}

pub type Tx = std::sync::mpsc::Sender<Msg>;
