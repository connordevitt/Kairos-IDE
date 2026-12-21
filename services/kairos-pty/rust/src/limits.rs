// M2 section 4.4. The host returns these in host.welcome; both candidate hosts
// use these exact values (KAI-006 R2).
use serde_json::{Value, json};

pub const MAX_CONTROL_BODY: usize = 262_144;
pub const MAX_BINARY_BODY: usize = 262_180;
pub const MAX_OUTPUT_CHUNK: usize = 65_536;
pub const MAX_SNAPSHOT_CHUNK: usize = 262_144;
pub const RING_BYTES: usize = 2_097_152;
pub const RING_HIGH: usize = 1_572_864;
pub const RING_LOW: usize = 524_288;
/// The host's hard ceiling (KAI-178), under macOS's 511 PTYs for the whole system. kairosd applies a
/// lower working cap from the computer's memory or the user's setting; `--max-sessions` can lower this one.
pub const MAX_SESSIONS: usize = 400;
pub const MAX_RETAINED_EXITS: usize = 256;
/// Live rows plus exit records the table holds (KAI-178): `session.list` answers them all in one
/// control frame, and 400 live rows beside 256 records would pass MAX_CONTROL_BODY.
pub const MAX_ROWS: usize = 512;
pub const MAX_RETAINED_STREAMS: usize = 8;
pub const INPUT_WINDOW: usize = 1_048_576;
pub const MAX_REQUESTS_IN_FLIGHT: usize = 32;
pub const SOCKET_SEND_BUDGET: usize = 262_144;
pub const CONTROL_RESERVE: usize = 262_144;
pub const HELLO_TIMEOUT_MS: u64 = 2_000;
pub const EXIT_DRAIN_MS: u64 = 1_000;
pub const SPAWN_TIMEOUT_MS: u64 = 10_000;
pub const PING_INTERVAL_MS: u64 = 1_000;
pub const COLS_MAX: u64 = 500;
pub const ROWS_MAX: u64 = 200;

/// The ring counts payload bytes plus this much per event (M2 section 8.2).
pub const RING_EVENT_OVERHEAD: usize = 48;

pub const PROTOCOL_MAJOR: u64 = 1;
pub const PROTOCOL_MINOR: u64 = 0;

pub fn protocol() -> Value {
    json!({ "major": PROTOCOL_MAJOR, "minor": PROTOCOL_MINOR })
}

/// Exit records the host may keep beside `live` sessions: 256, and fewer once the two together pass `max_rows`.
pub fn retained_exits(live: usize, max_rows: usize) -> usize {
    MAX_RETAINED_EXITS.min(max_rows.saturating_sub(live))
}

pub fn limits(max_sessions: usize) -> Value {
    json!({
        "max_control_body": MAX_CONTROL_BODY,
        "max_binary_body": MAX_BINARY_BODY,
        "max_output_chunk": MAX_OUTPUT_CHUNK,
        "max_snapshot_chunk": MAX_SNAPSHOT_CHUNK,
        "ring_bytes": RING_BYTES,
        "ring_high": RING_HIGH,
        "ring_low": RING_LOW,
        "max_sessions": max_sessions,
        "max_retained_exits": MAX_RETAINED_EXITS,
        "max_retained_streams": MAX_RETAINED_STREAMS,
        "input_window": INPUT_WINDOW,
        "max_requests_in_flight": MAX_REQUESTS_IN_FLIGHT,
        "socket_send_budget": SOCKET_SEND_BUDGET,
        "control_reserve": CONTROL_RESERVE,
        "hello_timeout_ms": HELLO_TIMEOUT_MS,
        "exit_drain_ms": EXIT_DRAIN_MS,
        "spawn_timeout_ms": SPAWN_TIMEOUT_MS,
        "ping_interval_ms": PING_INTERVAL_MS,
        "cols": { "min": 1, "max": COLS_MAX },
        "rows": { "min": 1, "max": ROWS_MAX },
    })
}

// KAI-159. Not part of host.welcome.
/// An OS stop waits this long after each session's interrupt before the drain.
pub const OS_STOP_INTERRUPT_MS: u64 = 500;
/// Ctrl-C, the interrupt an OS stop writes to each running session.
pub const INTERRUPT: u8 = 0x03;
/// A drained host waits at most this long for the recorder to finish writing.
pub const RECORD_FLUSH_MS: u64 = 500;

#[cfg(test)]
#[path = "tests/limits.test.rs"]
mod tests;
