// Messages from worker threads to the core loop. The core thread owns every
// piece of host state; other threads only block on I/O and report back here.
use crate::frame::RawFrame;
use crate::ids::{Cid, Generation, Sid};
use crate::net::Stream;
use crate::pty_shared::PtyChunk;

pub enum Msg {
    Accept(Stream),
    ConnFrames(Cid, Vec<RawFrame>),
    ConnFrameError(Cid, String),
    ConnClosed(Cid),
    ConnDrained(Cid),
    PtyData(Sid, PtyChunk),
    /// The child process ended; the exit order (M2 section 7.6) continues.
    ChildExited {
        sid: Sid,
        code: Option<i32>,
        signal: Option<i32>,
    },
    /// Drain wait and tree walk finished; stream.exit can be appended.
    ExitReady {
        sid: Sid,
        survivors: Vec<i32>,
        output_complete: Option<bool>,
        walk_failed: bool,
    },
    TerminateForced(Sid),
    #[cfg_attr(windows, allow(dead_code))]
    TreeWalkFailed(Sid),
    InputWriteFailed(Sid),
    ModelFrames(Generation, Vec<RawFrame>),
    ModelFrameError(Generation, String),
    ModelStderr(Generation, Vec<u8>),
    ModelExited(Generation, String),
    ModelWritable(Generation),
    OsStop(&'static str),
}

pub type Tx = std::sync::mpsc::Sender<Msg>;
