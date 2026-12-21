// A byte queue drained by one writer thread, so the core loop never blocks on a
// socket, a pipe, or a PTY. `queued` counts bytes accepted but not yet written,
// like Node's writableLength; the writer reports when it falls below a mark.
use std::collections::VecDeque;
use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};

struct State {
    chunks: VecDeque<Vec<u8>>,
    closing: bool,
    aborted: bool,
    notify_below: Option<usize>,
}

struct Shared {
    state: Mutex<State>,
    cv: Condvar,
    queued: AtomicUsize,
}

#[derive(Clone)]
pub struct OutQueue {
    shared: Arc<Shared>,
}

impl OutQueue {
    /// Starts a writer thread. `notify` runs on that thread when the queue falls
    /// below a requested mark; `done` runs when the writer stops, for any reason.
    pub fn start<W, N, D>(name: &str, mut sink: W, notify: N, done: D) -> OutQueue
    where
        W: Write + Send + 'static,
        N: Fn() + Send + 'static,
        D: FnOnce() + Send + 'static,
    {
        let shared = Arc::new(Shared {
            state: Mutex::new(State { chunks: VecDeque::new(), closing: false, aborted: false, notify_below: None }),
            cv: Condvar::new(),
            queued: AtomicUsize::new(0),
        });
        let worker = shared.clone();
        let spawned = std::thread::Builder::new().name(name.to_string()).spawn(move || {
            'outer: loop {
                let batch: Vec<Vec<u8>> = {
                    let Ok(mut state) = worker.state.lock() else { break };
                    while state.chunks.is_empty() && !state.closing && !state.aborted {
                        state = match worker.cv.wait(state) {
                            Ok(s) => s,
                            Err(_) => break 'outer,
                        };
                    }
                    if state.aborted || (state.chunks.is_empty() && state.closing) {
                        break;
                    }
                    state.chunks.drain(..).collect()
                };
                for chunk in batch {
                    if sink.write_all(&chunk).is_err() {
                        break 'outer;
                    }
                    let len = chunk.len();
                    let mut current = worker.queued.load(Ordering::Acquire);
                    let left = loop {
                        let next = current.saturating_sub(len);
                        match worker.queued.compare_exchange_weak(current, next, Ordering::AcqRel, Ordering::Acquire) {
                            Ok(_) => break next,
                            Err(actual) => current = actual,
                        }
                    };
                    let fire = {
                        let Ok(mut state) = worker.state.lock() else { break 'outer };
                        match state.notify_below {
                            Some(mark) if left < mark => {
                                state.notify_below = None;
                                true
                            }
                            _ => false,
                        }
                    };
                    if fire {
                        notify();
                    }
                }
            }
            if let Ok(mut state) = worker.state.lock() {
                state.aborted = true;
                state.chunks.clear();
            }
            worker.queued.store(0, Ordering::Release);
            let _ = sink.flush();
            drop(sink);
            done();
        });
        if spawned.is_err()
            && let Ok(mut state) = shared.state.lock()
        {
            state.aborted = true;
        }
        OutQueue { shared }
    }

    pub fn queued(&self) -> usize {
        self.shared.queued.load(Ordering::Acquire)
    }

    /// Queues bytes. False when the writer has stopped.
    pub fn push(&self, bytes: Vec<u8>) -> bool {
        if bytes.is_empty() {
            return true;
        }
        let Ok(mut state) = self.shared.state.lock() else { return false };
        if state.aborted || state.closing {
            return false;
        }
        self.shared.queued.fetch_add(bytes.len(), Ordering::AcqRel);
        state.chunks.push_back(bytes);
        self.shared.cv.notify_one();
        true
    }

    /// Asks for one notification once fewer than `mark` bytes are queued.
    /// Returns true when the queue is already below the mark.
    pub fn notify_below(&self, mark: usize) -> bool {
        let Ok(mut state) = self.shared.state.lock() else { return false };
        if self.shared.queued.load(Ordering::Acquire) < mark {
            return true;
        }
        state.notify_below = Some(mark);
        false
    }

    /// Writes what is queued, then stops (Node's `end`).
    pub fn close(&self) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.closing = true;
            self.shared.cv.notify_one();
        }
    }

    /// Stops at once and discards what is queued (Node's `destroy`).
    pub fn abort(&self) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.aborted = true;
            state.chunks.clear();
            self.shared.cv.notify_one();
        }
        self.shared.queued.store(0, Ordering::Release);
    }
}
