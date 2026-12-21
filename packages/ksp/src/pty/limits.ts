// M2 section 4.4. The host returns these in host.welcome, and a coordinator
// must honor them. Both candidate hosts use these exact values (KAI-006 R2).
export const LIMITS = Object.freeze({
  max_control_body: 262_144,
  max_binary_body: 262_180,
  max_output_chunk: 65_536,
  max_snapshot_chunk: 262_144,
  ring_bytes: 2_097_152,
  ring_high: 1_572_864,
  ring_low: 524_288,
  // The host's hard ceiling (KAI-178). kairosd applies a lower working cap; `--max-sessions` can lower it.
  max_sessions: 400,
  max_retained_exits: 256,
  max_retained_streams: 8,
  input_window: 1_048_576,
  max_requests_in_flight: 32,
  socket_send_budget: 262_144,
  control_reserve: 262_144,
  hello_timeout_ms: 2_000,
  exit_drain_ms: 1_000,
  spawn_timeout_ms: 10_000,
  ping_interval_ms: 1_000,
  cols: { min: 1, max: 500 },
  rows: { min: 1, max: 200 },
});

export type Limits = Readonly<Omit<typeof LIMITS, "max_sessions"> & { max_sessions: number }>;

// Live rows plus exit records the host's table holds (KAI-178): `session.list` answers them all in one
// control frame, and 400 live rows beside 256 records would pass max_control_body.
export const MAX_ROWS = 512;

/** Exit records the host may keep beside `live` sessions: 256, and fewer once the two together pass `maxRows`. */
export function retainedExits(live: number, maxRows = MAX_ROWS): number {
  return Math.max(0, Math.min(LIMITS.max_retained_exits, maxRows - live));
}

// The ring counts payload bytes plus this much per event (M2 section 8.2).
export const RING_EVENT_OVERHEAD = 48;

export const PROTOCOL = Object.freeze({ major: 1, minor: 0 });
