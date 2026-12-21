# M2: PTY host (`kairos-pty`)

**Status:** Phase 0 contract, draft 2026-11-06 (KAI-005). No Kairos code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Contradictions appear as proposals in the [amendment register](phase-0-amendment-proposals.md), never as silent changes.

**Consumers.** KAI-006 builds both candidate hosts from this file and the types inlined in section 2. A host passes `palette` and `SnapshotMeta` through unread, and it receives every path by flag; the one permitted external reference is [M13](m13-desktop-shell.md) section 5 for `<support>`. KAI-007 and KAI-010 use this contract unchanged.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` with an outline item is not tested in Phase 0. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions (the maintainer, 2026-11-06).** D1: headless models live in `kairos-term`, a separate process the host owns and supervises. D2: the host runs on standalone Node 24.22.2 and is its own service unit. Every section naming the model, `kairos-term`, or the service topology is decided text.

## 1. Purpose

`kairos-pty` is the smallest process that owns native PTYs, so a coordinator crash or upgrade cannot kill a running agent.

It holds no domain logic, no database access, and no provider awareness. It never parses terminal bytes, except to split them into frames.

## 2. Owned state

| State | Owner | Lifetime |
|---|---|---|
| Native PTY handles and child process trees | Host | Until exit or terminate |
| Terminal dimensions | Host | Per session |
| Session table (section 6) | Host, in memory only | Host process |
| Canonical event stream and `seq` counter | Host | Per `(session_id, runtime_epoch)` |
| Per-session ring (section 8) | Host, in memory only | Per session |
| Writer lease generation | Host stores it; the coordinator chooses it | Per session |
| Highest controller epoch seen | Host, in memory only | Host process |
| Headless terminal models | `kairos-term`, a child the host supervises | `kairos-term` process |

The host writes no durable state. A host restart loses the session table, which is correct: a dead host's PTYs are dead too.

**Identities.**

| Name | Type | Chosen by | Meaning |
|---|---|---|---|
| `session_id` | UUID | Coordinator | Stable session identity |
| `runtime_epoch` | u32, 1 or higher | Coordinator | Runtime generation; a resume increments it |
| `host_instance_id` | UUID | Host at startup | Distinguishes one host process from the next |
| `controller_epoch` | u64, 1 or higher | Coordinator | Fences a stale coordinator (section 5.2) |
| `lease_gen` | u32, 1 or higher | Coordinator | Writer lease fencing generation |
| `seq` | u64, 1 or higher | Host | Stream position within one `(session_id, runtime_epoch)` |
| `input_seq` | u64, 1 or higher | Coordinator | Input order within one `(session_id, runtime_epoch)` |

A PID appears only as metadata. It is never a key, and nothing is adopted by PID.

`runtime_id` (master plan M5 and M8) is a runtime's stable identity; `runtime_epoch` counts generations within it. Phase 0 keys everything on `(session_id, runtime_epoch)`; the full mapping lands with the M8 document in Phase 1.

**Inlined types.** These two definitions are mirrored from [M3](m3-terminal-state.md) sections 6 and 8, so this file stands alone. The host passes both unread, and the copies must match.

```ts
type Palette = { fg: string, bg: string, cursor: string, ansi: string[] }  // "#rrggbb"; ansi has 16 entries
type SnapshotMeta = {
  session_id: string, runtime_epoch: number,
  snapshot_id: string, format: 1,
  seq: number,                     // every event through seq is included
  cols: number, rows: number,      // dimensions at seq
  bytes: number, chunks: number, sha256: string,
  fidelity: "declared" | "gap",
  approximations: string[],
  scrollback_rows: number,
  scrollback_dropped_rows: number,
  active_buffer: "normal" | "alternate",
  sync_active: boolean,
  carry_bytes: number,
  engine: { name: string, version: string, adapter_version: string },
  captured_at: string
}
```

## 3. Process and endpoint

**Command line.** Both candidates accept the same flags, so the conformance suite selects a host by configuration alone.

| Flag | Meaning |
|---|---|
| `--endpoint <path>` | Socket path or pipe name |
| `--token-file <path>` | Per-install host token |
| `--model process\|none` | `process` is the product default. `none` disables `kairos-term` for host-only conformance |
| `--model-entry <path>` | Path to the `kairos-term` entry script |
| `--node-path <path>` | Node binary that runs `--model-entry`. Required with `--model process`, so a Rust host needs no lookup |
| `--log-file <path>` | Bounded log; rotation at 10 MiB, 3 files |
| `--max-sessions <n>` | KAI-178: lowers `max_sessions` (section 4.4) to `n`, 1 to 400. It never raises it; any other value exits `12`. The installed service does not pass it. Tests use it to reach the cap cheaply |
| `--max-rows <n>` | KAI-178: lowers the row budget (section 4.4) to `n`, 1 to 512, in the same way and for the same use |

**Exit codes.** `0` drained normally. `10` endpoint already served. `11` token file unreadable. `12` invalid configuration. `70` internal error.

**Endpoint.**

| OS | Endpoint | Access control |
|---|---|---|
| macOS | `<support>/run/pty.sock` | Directory `0700`, socket `0600`, kernel enforced |
| Linux | `$XDG_RUNTIME_DIR/kairos/pty.sock` | Directory `0700`, socket `0600`, kernel enforced |
| Windows | `\\.\pipe\kairos-pty-<install_id>` | Current-user DACL, remote clients rejected (see M1 section 4) |

`<support>` is defined in [M13](m13-desktop-shell.md) section 5. A socket path over 100 bytes refuses start with exit code `12`, because `sun_path` is 104 bytes on macOS.

**Singleton.** A service manager starts the host, so two instances should never race. As a backstop, the host connects to any existing endpoint first. A live answer exits `10`. A refused connection means a stale socket, which the host unlinks before binding. On Windows, `FILE_FLAG_FIRST_PIPE_INSTANCE` gives this natively.

**Authentication.** The coordinator presents the token in `--token-file`: 64 lowercase hex characters (256 bits), with no trailing newline. `kairosd` creates it, and the file is `0600` or current-user ACL. It is separate from the KSP token, which prevents accidental connection only. §2.2 already disclaims protection from a same-user process. The host compares it in constant time. Peer credentials are not required: Node exposes none, and KAI-006 R2 requires both candidates to use one contract. See AP-12.

**Logging.** The host never logs argv values, environment values, or terminal bytes. It logs session IDs, sizes, and error codes only.

## 4. Wire format

These are M4's wire rules. M4's document, when written, adopts this framing unchanged, and `packages/ksp` holds the single implementation. Any Rust candidate implements the same bytes.

### 4.1 Frame

All integers are big-endian.

| Offset | Size | Field | Rule |
|---|---|---|---|
| 0 | 4 | `body_length` | u32. Excludes this 8-byte header. |
| 4 | 1 | `frame_type` | `0x01` control, `0x02` binary. Others are `E_FRAME`. |
| 5 | 1 | `flags` | Must be 0 in v1. |
| 6 | 2 | `reserved` | Must be 0 in v1. |
| 8 | n | `body` | Control JSON or binary body. |

A `body_length` over the limit, a bad `frame_type`, or nonzero `flags` or `reserved` is `E_FRAME`. The receiver sends the error if it can, then closes the connection, because framing cannot resynchronize.

### 4.2 Control body

The body is one UTF-8 JSON object, validated against a schema at runtime on both sides. Schemas live in `packages/ksp/schema/pty/v1/`. Unknown fields are ignored. An unknown request type returns `E_UNKNOWN_TYPE`. An unknown event type is ignored.

```ts
type Request  = { v: 1, kind: "req", id: string, type: string, body: object }
type Response = { v: 1, kind: "res", id: string, type: string, ok: true,  body: object }
              | { v: 1, kind: "res", id: string, type: string, ok: false, error: Err }
type Event    = { v: 1, kind: "evt", type: string, body: object }
type Err      = { code: string, message: string, retryable: boolean, details?: object }
```

`id` is chosen by the requester, at most 64 characters, and unique among its in-flight requests. Responses may arrive in any order. Requests for one session are processed in arrival order.

A response's `type` echoes the request, except that a successful hello returns `host.welcome`. An error with no usable `id` travels as event `connection.error`, whose body is `Err`, and the connection closes after it. `retryable` is a plain boolean, set per occurrence (section 12).

### 4.3 Binary body

| Offset | Size | Field | Rule |
|---|---|---|---|
| 0 | 1 | `bin_type` | See table below |
| 1 | 1 | `bin_flags` | bit 0 = `replay`. Other bits must be 0. |
| 2 | 2 | `reserved` | Must be 0 |
| 4 | 16 | `session_id` | UUID bytes |
| 20 | 4 | `runtime_epoch` | u32 |
| 24 | 8 | `position` | u64. Meaning depends on `bin_type`. |
| 32 | 4 | `lease_gen` | u32. Zero except on `input`. |
| 36 | n | `payload` | Raw bytes, never base64 |

| `bin_type` | Name | Direction | `position` means | Payload limit |
|---|---|---|---|---|
| `0x01` | `output` | Host to controller | `seq` | `max_output_chunk` |
| `0x02` | `input` | Controller to host | `input_seq` | `max_output_chunk` |
| `0x03` | `snapshot_chunk` | Host to controller, and model to host | Chunk index from 0 | `max_snapshot_chunk` |
| `0x04` | `model_feed` | Host to model | `seq` | `max_output_chunk` |
| `0x05` | `model_reply` | Model to host | `seq` the reply followed | `max_output_chunk` |

`replay` is set only on `model_feed`, and it is always 0 on `output`. Terminal bytes are opaque. The host never decodes UTF-8, so a multibyte character split across frames stays intact.

### 4.4 Limits

The host returns these in `host.welcome`. A coordinator must honor them.

| Limit | Value | Reason |
|---|---|---|
| `max_control_body` | 262,144 B | Fits a full `session.list` |
| `max_binary_body` | 262,180 B | 256 KiB chunk plus 36 B header |
| `max_output_chunk` | 65,536 B | One scheduling turn |
| `max_snapshot_chunk` | 262,144 B | Equals `socket_send_budget`, so a chunk never blocks control frames |
| `ring_bytes` | 2,097,152 B | Per session; see section 8 |
| `ring_high` | 1,572,864 B | Pause reads at 75% |
| `ring_low` | 524,288 B | Resume reads at 25% |
| `max_sessions` | 400 | Counts `spawning` to `exiting` only. The hard ceiling (KAI-178; it was 64). kairosd applies a lower working cap, below |
| `max_retained_exits` | 256 | Exit records only; about 400 B each. Fewer above 256 live sessions, below |
| `max_retained_streams` | 8 | Exited sessions that keep a ring and model |
| `input_window` | 1,048,576 B | Unacknowledged input per session |
| `max_requests_in_flight` | 32 | Per connection |
| `socket_send_budget` | 262,144 B | Bytes in flight to one connection |
| `control_reserve` | 262,144 B | Reserved for control frames |
| `hello_timeout_ms` | 2,000 | Connection to `host.hello` |
| `exit_drain_ms` | 1,000 | Section 7.6 |
| `spawn_timeout_ms` | 10,000 | Section 7.3 |
| `ping_interval_ms` | 1,000 | Coordinator liveness probe |
| `cols` | 1 to 500 | Validation range |
| `rows` | 1 to 200 | Validation range |

**Session ceiling and working cap (KAI-178; the maintainer, 2026-12-09).** `max_sessions` is what the host can hold, not what a computer should run. 400 stays under macOS's 511 terminals for the whole system (`kern.tty.ptmx_max`), which every terminal app shares. kairosd refuses a launch at its own working cap, the lower of `host.welcome`'s `max_sessions` and either Settings › General › Maximum agents or Auto, which scales with memory ([M8](m8-task-agent.md) section 7.1, "Maximum agents"). The host therefore needs no new protocol field, and a kairosd newer than its host keeps to the host's old 64 until the host restarts. The reverse is not safe to leave running: a kairosd from before KAI-178 knows no working cap, so beside this host it would let 400 agents start whatever the memory. Roll both back together.

**`session.list` fits one frame.** The host keeps at most 512 rows. Up to 256 live sessions it keeps 256 exit records; above that it keeps 512 minus the live count, so 112 at the ceiling. 400 live sessions with 256 exit records would be about 275 KB, over `max_control_body`. The host trims on a spawn as well as on an exit, so the list fits at every moment. `limits.rs` and `packages/ksp/src/pty/limits.ts` hold the same numbers.

**Open-file limit (KAI-166; the maintainer, 2026-12-09).** launchd starts the host with a soft `RLIMIT_NOFILE` of 256, and a live session holds about 3.4 descriptors (its PTY master, its keeper's control socket, and a writer clone of that socket). Measured on 2026-12-09, the host held 218 descriptors at 59 sessions, so a full host at 64 sat near 235 of 256, and a host kept at the inherited limit could not run more than about 70. Before it opens anything, the Rust host raises its own soft limit to `min(hard, 8192)` (`fdlimit.rs`; 8,192 is below macOS's `OPEN_MAX` of 10,240) and logs `open_file_limit` `{before, after, hard}`. Each keeper gets the starting soft limit back before exec, so sessions start with the limit they had before. Conformance SP-07b starts a host at a soft limit of 64 and runs 40 sessions; the host installed before this change fails the 17th with `EMFILE`. The Node candidate passes too: Node raises its own soft limit at startup, so its sessions inherit the raised one.

### 4.5 Frame validation

| Condition | Result |
|---|---|
| Bad `body_length`, `frame_type`, `flags`, or `reserved` | `E_FRAME`, close |
| Any frame except `host.hello` in `connected` | `E_FRAME`, close |
| Body is not a valid envelope | `E_SCHEMA` by `connection.error`, close |
| Valid envelope, body fails its schema | `E_SCHEMA` response; connection stays |
| Unknown `bin_type`, wrong direction, nonzero binary `reserved`, a `bin_flags` bit other than `replay` on `model_feed`, or nonzero `lease_gen` off `input` | `E_FRAME`, close |
| Request not allowed in `readonly` | `E_PROTOCOL_MAJOR`; connection stays |

## 5. Connection lifecycle

### 5.1 States

| State | Allowed frames | Leaves by |
|---|---|---|
| `connected` | `host.hello` only | Valid hello to `active`. Major mismatch to `readonly`. Bad token or timeout to `closed`. |
| `active` | All messages in section 7 | Close, `E_FRAME`, or supersession to `closed` |
| `readonly` | `host.ping`, `session.list`, `host.drain` | Close to `closed` |
| `closed` | None | Terminal |

A close never affects sessions. The host moves its controller link to `detached` and keeps reading every PTY. A valid hello moves it back to `attached`.

**Hello checks run in this order:** schema, token, protocol major, then the `controller_epoch` fence. A `readonly` hello follows the same fence: it raises the highest epoch seen, but it never supersedes an active controller. It opens a read-only link beside it, so a newer coordinator can list sessions and request a drain from an older host without disturbing the attached one.

### 5.2 Controller fencing

The host accepts one controller at a time.

1. A hello with `controller_epoch` below the highest seen is refused with `E_FENCED`. The error's `details.highest_seen` carries that value.
2. A hello at or above the highest seen wins. Any existing controller connection gets `host.superseded` and is closed.
3. The coordinator increments its epoch at each start, under the singleton lock ([M1](m1-coordinator.md) section 3).
4. A coordinator holding the lock that gets `E_FENCED` retries once with `highest_seen + 1`. This recovers from a lost epoch file. The singleton lock, not the epoch, proves the right to control. The epoch only stops a stale process.

### 5.3 Compatibility core

`host.hello`, `host.welcome`, `host.ping`, `session.list`, and `host.drain` keep their v1 fields across every future major. A newer coordinator can therefore always list sessions and request a drain from an older host. A minor bump adds optional fields only.

## 6. Session state machine

| State | Entered when | Leaves to |
|---|---|---|
| `spawning` | `pty.spawn` accepted | `running` on child start. `failed` on error or timeout. |
| `running` | Child started | `terminating` on `pty.terminate`. `exiting` on child exit. |
| `terminating` | `pty.terminate` accepted | `exiting` when the tree is gone or the deadline passes |
| `exiting` | Child exit observed | `exited`, per section 7.6 |
| `exited` | `stream.exit` recorded | Removed on release or eviction |
| `failed` | Spawn failed | Removed on release or eviction |

**Request by state.** Input frames follow section 7.4.

| Request | `spawning` | `running` | `terminating`, `exiting` | `exited` | `failed` |
|---|---|---|---|---|---|
| `pty.spawn`, same key | Waits for the outcome | `created: false` | `created: false` | `created: false` | Retries as a new runtime |
| `pty.resize`, `lease.set` | `E_SESSION_EXITED` | Runs | `E_SESSION_EXITED` | `E_SESSION_EXITED` | `E_SESSION_EXITED` |
| `pty.terminate` | Acts once started | Runs | No-op | `E_SESSION_EXITED` | `E_SESSION_EXITED` |
| `stream.*` | Runs on an empty ring | Runs | Runs | Runs while retained | `E_SEQ_EXPIRED` |
| `session.release` | `E_SESSION_RUNNING` | `E_SESSION_RUNNING` | `E_SESSION_RUNNING` | Runs | Runs |

**Table key.** A row's key is `(session_id, runtime_epoch)`. An exited row stays addressable at its own epoch while a newer epoch runs, so `session.release` on E is legal beside a live E+1. The host remembers the highest epoch per `session_id` for its lifetime, even after release, and a `pty.spawn` naming a released key spawns a fresh runtime. A request naming a known `session_id` at an epoch with no row returns `E_STALE_EPOCH`. Eviction of the exit record forgets the session entirely: a later request for it gets `E_SESSION_UNKNOWN`, not `E_STALE_EPOCH`.

An exited session stays in the table so a coordinator that was down can still learn the outcome. When more than `max_retained_exits` exist, or fewer above 256 live sessions (section 4.4), the host evicts the oldest record and logs it.

Only the newest `max_retained_streams` exited sessions keep their ring and model, so retention cannot breach the memory bound. For older ones, `stream.subscribe` returns `E_SEQ_EXPIRED` and `stream.snapshot` returns `E_MODEL_UNAVAILABLE`. The exit record survives either way.

### 6.1 Host lifecycle

| From | Event | To |
|---|---|---|
| `starting` | Endpoint bound | `serving` |
| `serving` | `host.drain` accepted | `draining` |
| `serving` | `SIGTERM`, `SIGINT`, or `SIGHUP` | `draining`, with `grace_ms` 1,000 |
| `draining` | Every session ended, events delivered or controller gone | `stopped`, exit `0` |

A service stop or logout sends `SIGTERM` (`launchctl bootout`, `systemctl stop`, or a task end), so one drain path covers every service manager. The OS is already ending the session, so no approval applies. The host runs the drain path, and it logs `os_stop` where `approval_id` would go. `SIGKILL` is the crash path. An idle host stays up, and nothing but a drain or signal stops it. Windows equivalents are `Phase P: P.5`.

The model's lifecycle is in section 9.

## 7. Messages

"C" is the controller and "H" is the host. Every request can also return the common errors in section 12.

```ts
type Uuid = string                 // canonical lowercase
type Key  = { session_id: Uuid, runtime_epoch: number }
type Dims = { cols: number, rows: number }
type Exit = {
  reason: "exited" | "terminated" | "killed" | "host_drain",
  exit_code: number | null,        // null when a signal ended it
  signal: string | null,           // Unix signal name; always null on Windows
  output_complete: boolean | null, // section 7.6
  tree_clean: boolean | null,      // null only when the tree walk itself could not run
  survivors: number[],             // PIDs, for diagnostics only
  final_seq: number
}
type SessionSummary = Key & Dims & {
  state: "spawning"|"running"|"terminating"|"exiting"|"exited"|"failed",
  pid: number | null, started_at: string,
  lease_gen: number, last_input_seq: number,
  head_seq: number, oldest_seq: number,
  model_applied_seq: number | null,
  fidelity: "declared" | "gap" | "none",   // none: this session has no model
  reads_paused: boolean, exit: Exit | null
}
```

### 7.1 Message index

| Type | Direction | Kind | M4 endpoint it serves |
|---|---|---|---|
| `host.hello` / `host.welcome` | C to H | req / res | `hello` (internal counterpart) |
| `host.ping` | C to H | req | Liveness |
| `host.drain` | C to H | req | Approved drain |
| `host.draining` | H to C | evt | |
| `host.superseded` | H to C | evt | |
| `connection.error` | Either | evt | Error with no usable `id` |
| `session.list` | C to H | req | `session.list` |
| `session.state` | H to C | evt | Feeds session records |
| `session.release` | C to H | req | Record cleanup |
| `pty.spawn` | C to H | req | `session.create`, `session.resume` |
| `input` frame | C to H | binary | `terminal.input` |
| `pty.input_ack` | H to C | evt | |
| `pty.resize` | C to H | req | `terminal.resize` |
| `pty.terminate` | C to H | req | `session.terminate` |
| `lease.set` | C to H | req | `lease.acquire` |
| `stream.subscribe` | C to H | req | `session.attach` |
| `stream.unsubscribe` | C to H | req | Detach |
| `stream.ack` | C to H | evt | `terminal.ack` |
| `output` frame | H to C | binary | Terminal stream |
| `stream.resize` | H to C | evt | Terminal stream |
| `stream.exit` | H to C | evt | Terminal stream |
| `stream.overrun` | H to C | evt | Slow viewer recovery |
| `flow.state` | H to C | evt | Backpressure visibility |
| `stream.snapshot` | C to H | req | `terminal.snapshot` |
| `snapshot_chunk` frame | H to C | binary | `terminal.snapshot` |
| `model.state` | H to C | evt | Model health |
| `model.reset` | H to C | evt | Model gap |

### 7.2 Handshake and host control

**`host.hello`** (req)

```ts
{ protocol: { major: 1, minor: 0 }, role: "controller",
  controller_epoch: number, token: string,
  capabilities: string[], client: { name: string, version: string } }
```

**`host.welcome`** (res)

```ts
{ protocol: { major: 1, minor: 0 }, host_instance_id: Uuid,
  host: { impl: "node-pty" | "portable-pty", version: string, pid: number,
          started_at: string, build: string },
  capabilities: string[], limits: Limits,
  highest_controller_epoch: number, model_state: string }
```

Errors: `E_AUTH` closes the connection. `E_FENCED` closes it. `E_PROTOCOL_MAJOR` keeps it in `readonly`, with `details: { host_major, guidance }`. v1 defines no capability strings, so both sides send `[]`.

**`host.ping`** (req) body `{}`. Response `{ host_instance_id, uptime_ms, mono_ms, sessions, model_state }`. The coordinator treats three missed pings as `unresponsive`. It never kills a live host for this ([M1](m1-coordinator.md) section 6).

**`host.drain`** (req) `{ approval_id: string, grace_ms: number }`, `grace_ms` 0 to 30,000. Apart from an OS stop signal (section 6.1), this is the only path that ends a host with live sessions. It requires a user-approved drain, and `approval_id` is recorded in the host log. The host refuses new spawns with `E_DRAINING`, runs `pty.terminate` on every session, and emits `host.draining` after each session ends. It delivers each `stream.exit`, closes `kairos-term`'s stdin, waits up to 1,000 ms for it, then exits `0`. The response returns at once with `{ sessions: number }`.

**Drain edges.** A session in `spawning` is terminated once it starts. A second drain returns the same response and changes nothing. If the controller disconnects, the drain continues, and undelivered events are lost with the host.

**`host.draining`** (evt) `{ remaining: number }`. **`host.superseded`** (evt) `{ by_epoch: number }`, sent immediately before close.

### 7.3 `pty.spawn` (req)

```ts
Key & Dims & {
  argv: string[],                  // argv[0] is the executable; non-empty
  cwd: string,                     // absolute
  env: { [name: string]: string }, // the complete environment; must include TERM, and PWD equal to cwd
  lease_gen: number,               // initial generation
  model: { scrollback_lines: number, palette: Palette } | null
}
```

The host passes `palette` to the model unread. Under `--model process`, `model: null` means no model spec was supplied: the host sends no `model.open` for the session, its model is not open, and its fidelity is `none`. Under `--model none` the field is absent from the contract. Response: `{ created: boolean, state: string, pid: number | null, started_at: string }`, with `pid` non-null on success.

**Idempotency.** The response waits until the child has started or failed. A repeat with the same key and identical parameters gets the section 6 outcome for that state. Different parameters return `E_SPAWN_CONFLICT`. The host compares a SHA-256 over the canonical request, held in memory, so it keeps no copy of `env`. This is how a coordinator that died mid-spawn avoids a duplicate agent.

**Rules.**

1. `env` is complete, and it must contain `TERM` and a `PWD` equal to `cwd`. Otherwise `E_INVALID_ARGUMENT`. Some PTY libraries set `PWD` themselves, so this keeps hosts identical. The host adds nothing else and inherits nothing. Secrets arrive here and go nowhere else.
2. `argv` and `cwd` must be valid UTF-8. A non-UTF-8 value returns `E_INVALID_ARGUMENT` before spawn. This is a v1 limit, recorded as an amendment proposal against master plan §2.3's filename row; it first matters at Phase P.
3. On Windows the host quotes `argv` under `CommandLineToArgvW` rules.
4. On Unix the child gets its own process group, whose ID equals its PID, and that group is the terminal's foreground group. The child's session has the PTY as its controlling terminal. The session leader is either the child itself or a host-owned **keeper**: a process the host spawned that is the child's parent. A keeper holds the terminal open so the host can verify exit output before the terminal is revoked (section 7.6, rule 4). The host releases it after that check passes, or when `exit_drain_ms` of unpaused read time expires, whichever comes first, so a writer that never stops cannot hold a session open. It is not part of the tree, and it exits when the session's exit completes. SP-09 checks this structure. (Amended 2026-11-12, the maintainer, KAI-006 M2-C22 decision G+E: before, the child always led its session.)
5. Before spawning, the host checks that `cwd` is a directory, and that `argv[0]` resolves through `env.PATH` to an executable file. A failed check or an OS refusal moves the session to `failed` and returns `E_SPAWN_FAILED` with `details: { os_error }`. A child that starts and then fails to exec is an ordinary exit, because some PTY libraries exec through a helper.
6. `spawn_timeout_ms` expiry counts as failure, and the host kills anything it started.
7. A `session_id` holds at most one live runtime. A spawn at a higher `runtime_epoch` while an earlier runtime is not yet `exited` or `failed` returns `E_SPAWN_CONFLICT`, so a resume cannot start a duplicate agent.
8. A `runtime_epoch` below the highest recorded for that `session_id` returns `E_STALE_EPOCH`. A released key is free, and a spawn at it starts a fresh runtime (section 6).
9. Other errors: `E_INVALID_ARGUMENT`, `E_LIMIT_SESSIONS`, `E_DRAINING`.

### 7.4 Input

The `input` binary frame carries `session_id`, `runtime_epoch`, `input_seq`, `lease_gen`, and raw bytes. The host checks in this order, and a rejected frame never advances `last_input_seq`.

1. Key known and epoch current. Otherwise `error: "E_SESSION_UNKNOWN"` or `"E_STALE_EPOCH"`.
2. Session is `running`. Otherwise `error: "E_SESSION_EXITED"`.
3. `input_seq` at or below `last_input_seq` is a duplicate. The host discards and acknowledges it, so a retry after reconnect is safe.
4. `lease_gen` matches. Otherwise `error: "E_LEASE_FENCED"`.
5. `input_seq` equals `last_input_seq + 1`. Otherwise `error: "E_INPUT_GAP"`.
6. Held bytes stay within `input_window`. Otherwise `error: "E_INPUT_WINDOW"`.

An accepted frame enters the host's write path whole, in `input_seq` order. A rejected frame is always reported, so input is never refused silently.

**`pty.input_ack`** (evt) `Key & { through_input_seq: number, error?: string }`, batched at most every 10 ms. `through_input_seq` is the last accepted frame, on success and on error.

**What an ack means.** The host accepted the frame. It does not prove the PTY consumed it, because a PTY library may queue internally with no completion signal. `input_window` counts bytes the host can observe that it still holds. Each candidate must keep input bounded while a child reads nothing, by whatever means it has, and M2-C21 tests that outcome. A write failure after acceptance is logged where the host can see it. A candidate that cannot see one says so in its notes.

A 1 MiB paste is 16 or more frames, paced by `input_window`. The coordinator owns the pacing.

### 7.5 `pty.resize` and `lease.set` (req)

**`pty.resize`** `Key & Dims & { lease_gen: number }`. Response `{ seq: number }`. The host applies the resize and appends a `stream.resize` event in one step (rule O2). Errors: `E_LEASE_FENCED`, `E_SESSION_EXITED`, `E_INVALID_ARGUMENT`.

**`lease.set`** `Key & { lease_gen: number }`. Response `{ lease_gen: number }`. The value must be at or above the current one; a lower value returns `E_LEASE_FENCED`. The coordinator decides who holds the lease. The host only enforces the generation, so a client fenced at the coordinator cannot write through a stale path. KAI-006 conformance covers this message. Full takeover rules land with outline 2.6.

### 7.6 `pty.terminate` (req) and exit

`Key & { grace_ms: number }`, range 0 to 30,000, default 1,000. Response `{ state: "terminating" }`, returned at once. The result arrives as `stream.exit`. A repeat is ignored. The Windows column below is `Phase P: P.2`.

| Step | macOS and Linux | Windows |
|---|---|---|
| 1. Ask | `SIGHUP` then `SIGTERM` to the process group | Close the pseudoconsole on a dedicated thread, which sends `CTRL_CLOSE_EVENT` to attached processes |
| 2. Wait | `grace_ms`, reading output throughout | `grace_ms`, reading output throughout |
| 3. Force | `SIGKILL` to every process in the tree (below; a keeper is not in it) | Terminate the session's process tree |
| 4. Deadline | Tree gone within `grace_ms` + 1,000 ms | Tree gone within `grace_ms` + 4,000 ms |

**The tree.** On Unix, the tree is every process whose session ID equals the child's session (the child's PID, or the keeper's when the host uses one), except the keeper, plus descendants found by parent walk at kill time. A process that called `setsid` and was reparented before the walk is outside the contract, and the limit is documented. On Windows, the tree is the session's job object or an equivalent descendant walk. This contract fixes the outcome. Each candidate chooses its mechanism and reports its integration size.

**ConPTY (`Phase P: P.2`).** Before build 26100, `ClosePseudoConsole` waits indefinitely unless output is drained. The read loop must keep running until close returns, and a 5,000 ms watchdog abandons the wait and forces the tree.

**Exit order.**

1. Child exit moves the session to `exiting`.
2. The host keeps reading until PTY EOF or `exit_drain_ms`, whichever comes first. A host may stop sooner if its PTY library closes the stream. Time with reads paused under F2 does not count against the timer.
3. The host appends `stream.exit` as the final event in the stream, then closes the PTY.
4. `output_complete` states only what the host can stand behind, and M2-C22 tests that.
   - `true` means the host saw EOF and one of these holds:
     - **Verified.** Before the terminal was revoked, the host confirmed that no session process was running and the terminal's output queue was empty. A keeper makes this check possible.
     - **Never paused.** F2 never paused reads during the session.
   - `false` means `exit_drain_ms` expired before EOF. Every host can observe this; it says nothing about the queue.
   - `null` covers two cases. The host saw EOF but neither condition for `true` holds. Or the library closed the stream and the host cannot tell which outcome happened.

   **Why.** On macOS, a session leader's exit sends SIGHUP and then revokes the terminal. The revoke's close waits 0.6 s for the reader and then discards whatever is still queued (XNU `tty_dev.c` `ptsclose`, `tty.c` `ttylclose`). A reader paused under F2 cannot drain in time, yet it still sees a clean EOF.

   **Limit of "never paused".** It rests on observation, not proof. G3 and G14 show no loss without a pause.

   (Amended 2026-11-12, the maintainer, M2-C22 decision G+E. Before, `true` meant only that the host saw EOF.)

| `reason` | Meaning |
|---|---|
| `exited` | The child exited on its own with an exit code; `signal` is null |
| `terminated` | `pty.terminate` ended it, in the ask, the wait, or the force step |
| `killed` | An external signal ended it, such as SIGSEGV or SIGKILL from outside the terminate path. `signal` names it. |
| `host_drain` | It ended during a drain or OS stop |

The tree walk runs on every exit, whatever the reason, to fill `tree_clean` and `survivors`.

### 7.7 Session records

**`session.list`** (req) `{}`. Response `{ host_instance_id: Uuid, sessions: SessionSummary[] }`. All sessions appear, including `exited` and `failed`.

**`session.state`** (evt) `SessionSummary`, sent to the controller on each state or `fidelity` change, whether or not it subscribed.

**`session.release`** (req) `Key`. Response `{}`. Legal only in `exited` or `failed`; otherwise `E_SESSION_RUNNING`.

### 7.8 Stream

**`stream.subscribe`** (req)

```ts
Key & { mode: "lossy" | "lossless", from_seq: number | "latest" | "oldest",
        priority: "focused" | "normal" }
```

Response `{ first_seq: number, head_seq: number, oldest_seq: number, dims: Dims, state: string }`.

- `from_seq` below `oldest_seq` returns `E_SEQ_EXPIRED` with `details: { oldest_seq, head_seq }`. The caller takes a snapshot.
- `from_seq` above `head_seq + 1` returns `E_INVALID_ARGUMENT`.
- A second subscribe to the same key replaces the first, choosing its position by the rules above; a priority change re-subscribes with the new priority. Phase 0 attaches one view per session, and multi-view fan-out is specified at outline 2.6.
- The production coordinator uses `lossy`. `lossless` exists for the conformance suite and for later archive writers, because it can pause an agent.

**Positions.** Before any event, `head_seq` is 0 and `oldest_seq` is 1. `latest` means the next event, so `first_seq` is `head_seq + 1`. `oldest` gives `first_seq` equal to `oldest_seq`. Example: with events 1 to 40 and 11 to 40 retained, `head_seq` is 40 and `oldest_seq` is 11. `latest` starts at 41, and `oldest` at 11.

**`stream.unsubscribe`** (req) `Key`. Response `{}`.

**`stream.ack`** (evt) `Key & { through_seq: number }`. Required for `lossless`. Optional for `lossy`, where it feeds metrics only.

**`stream.resize`** (evt) `Key & Dims & { seq: number }`.

**`stream.exit`** (evt) `Key & { seq: number, exit: Exit }`.

**`stream.overrun`** (evt) `Key & { lost_from_seq: number, lost_through_seq: number, head_seq: number }`. The subscription ends. The caller must take a snapshot and subscribe again.

**`flow.state`** (evt) `Key & { reads_paused: boolean, reason: "model" | "subscriber" | "none", unapplied_bytes: number }`.

### 7.9 `stream.snapshot` (req)

`Key & { max_bytes: number, wait_ms: number }`. `max_bytes` is at most 8,388,608, and `wait_ms` at most 500.

Response `{ snapshot: SnapshotMeta }`, with `SnapshotMeta` as inlined in section 2. The response comes first. `snapshot_chunk` frames follow, numbered from 0, with a total length of `snapshot.bytes`.

**Attach order.** The caller sends `stream.subscribe` with `from_seq` equal to `snapshot.seq + 1` as soon as this response arrives, before the chunks finish. [M3](m3-terminal-state.md) section 9 gives the whole sequence. The host forwards `SnapshotMeta` unread.

Only one snapshot may be in flight per session on a connection, because chunk frames carry no snapshot ID. A second request returns `E_TOO_MANY_REQUESTS` until the last chunk is sent.

Errors: `E_MODEL_UNAVAILABLE` (retryable while `restarting`; also returned with `--model none`), `E_SNAPSHOT_UNFAITHFUL` with `details: { reason }`.

## 8. Ordering and flow control

### 8.1 Ordering rules

- **O1.** Within one `(session_id, runtime_epoch)`, `seq` starts at 1 and increases by exactly 1 across `output`, `stream.resize`, and `stream.exit`.
- **O2.** The stream records host observation order. A resize takes its `seq` at the moment the host applies it. Bytes read after that moment follow it, even if the application wrote them earlier.
- **O3.** `stream.exit` carries the final `seq`. Nothing follows it.
- **O4.** A subscription delivers contiguous `seq` values from its start, or ends with an explicit `stream.overrun`. It never skips.
- **O5.** Input reaches the PTY in `input_seq` order. Model replies are written between input frames, never inside one.
- **O6.** Frames on one connection are written whole and in order. One writer per connection.

### 8.2 The ring

Each session has one ring of events, bounded by `ring_bytes`. It serves as the tail buffer and the model queue at once, so no second buffer can disagree with it.

A ring has three kinds of pointer: the write head, the model pointer, and one pointer per subscription. `unapplied_bytes` is the distance from the slowest pausing pointer to the head.

**A pausing pointer** is the model pointer or a `lossless` subscription. A `lossy` subscription never pauses anything.

- **F1.** The ring never overwrites an event behind a pausing pointer.
- **F2.** When `unapplied_bytes` reaches `ring_high`, the host stops reading that PTY and emits `flow.state`. At `ring_low`, it resumes. Only this session pauses.
- **F3.** A `lossy` subscription whose position is overwritten gets `stream.overrun` and ends. The agent never stalls for a viewer.
- **F4.** A closed connection removes its pointers at once. A disconnected reader never pauses a PTY.
- **F5.** With `--model none` and no `lossless` subscription, nothing pauses, and the ring overwrites freely.
- **F6.** During a model outage the model pointer is released, so PTY reads continue. See section 9.

The ring counts payload bytes plus 48 bytes per event. It never exceeds `ring_bytes`, because reads stop at `ring_high` and one in-flight chunk cannot cross the remaining margin.

### 8.3 Send scheduling

The host holds no central output queue. A subscription's backlog is its ring position, so a slow subscriber costs no memory.

1. The scheduler serves one `focused` subscription, then one `normal` subscription in round-robin order. Each turn writes at most `max_output_chunk`.
2. Bytes in flight to the socket stay within `socket_send_budget`.
3. Control frames go ahead of stream frames, using `control_reserve`.
4. If the controller stops reading long enough to exhaust `control_reserve`, the host closes the connection. That is safe: sessions keep running, and the coordinator reconnects.

### 8.4 Threading

On a Node host, node-pty stays on its owning thread, because upstream warns it is not thread-safe. Ring and framing work may share that thread. PTY reads never block on the socket or on the model.

## 9. Model channel

`kairos-term` is a child of the host, one process per host. It holds every session's headless model, using a bounded worker pool with one ordered stream per session. Its contract is in [M3](m3-terminal-state.md).

**Transport.** The child's stdin and stdout, using section 4 frames. Standard error goes to the host log, capped at 64 KiB per minute. When stdin closes, `kairos-term` exits, so it cannot outlive the host.

| Type | Direction | Kind | Body |
|---|---|---|---|
| `model.hello` | H to M | req | `{ protocol, host_instance_id, workers: number }`, with `workers` equal to `min(4, logical cores - 1)`. Response `{ pid, engine: { name, version }, capabilities: string[] }` |
| `model.open` | H to M | req | `Key & Dims & { first_seq, fidelity, scrollback_lines, palette }`. `Dims` are those in force at `first_seq`. Response `{}` |
| `model_feed` frame | H to M | binary | `seq`, bytes. `bin_flags` bit 0 marks replay. |
| `model.resize` | H to M | evt | `Key & Dims & { seq: number }`, in stream order |
| `model.close` | H to M | req | `Key`. Response `{}` |
| `model.snapshot` | H to M | req | `Key & { max_bytes, wait_ms }`. Response `{ snapshot: SnapshotMeta }`, then `snapshot_chunk` frames. |
| `model.ping` | H to M | req | `{}` every 1,000 ms. Response `{}` |
| `model.applied` | M to H | evt | `Key & { through_seq: number }`, at most every 10 ms or 64 KiB |
| `model_reply` frame | M to H | binary | Bytes to write to the PTY; `position` is the `seq` it followed |
| `model.status` | M to H | evt | `Key & { fidelity, reason }` |

**Model lifecycle.**

| From | Event | To |
|---|---|---|
| Host start | `--model none` | `disabled` |
| Host start | `kairos-term` spawned | `starting` |
| `starting`, `restarting` | `model.hello` answered | `ready` |
| `starting`, `ready` | Channel EOF, or three missed `model.ping` replies | `restarting` |
| `restarting` | A fourth crash within 60 s | `failed` |
| `failed` | Full model reset succeeds, or the last session ends | `starting` |

`failed` clears only through a full model reset or when the last session ends. The host attempts a reset 60 s after entering `failed` and on each `pty.spawn` while `failed`. A reset cold-starts `kairos-term` and re-opens every live session from its ring as in the crash-recovery steps below, each marked `gap` and announced by `model.reset`; `failed` clears when the reset's `model.hello` succeeds. When the last session ends, the host stops `kairos-term`, and the next spawn starts it fresh.

**Spawn by model state.** Degradation never blocks a spawn: `pty.spawn` proceeds while the model is `starting`, `restarting`, or `failed`, and it never waits for the model. In `starting` or `restarting`, `model.open` queues until `ready`, and the ring holds the output. In `failed`, or if `model.open` fails, the PTY still runs, and the session's fidelity is `none`.

**Open and close.** At spawn, the host sends `model.open` with `first_seq` 1, the spawn dimensions, and fidelity `declared`. It sends `model.close` on `session.release`, on eviction, and when an exited session leaves `max_retained_streams`. The host keeps the dimensions in force at its oldest retained event, updating them as `stream.resize` events leave the ring. `model.status` updates `fidelity`, which reaches the controller as `session.state`. A session with no open model reports fidelity `none`; `none` is host-side bookkeeping and never appears in `SnapshotMeta`, because a session without a model returns `E_MODEL_UNAVAILABLE` instead of a snapshot.

**Feed rules.** The host feeds every ring event in order. It advances the model pointer on `model.applied`. It writes each `model_reply` to the PTY without a lease. Replies are suppressed for any replay-flagged feed.

**Crash recovery.** The host detects a crash by channel EOF, or by three missed `model.ping` replies.

1. Set the model state to `restarting`. Emit `model.state`. Release the model pointer (F6). PTYs keep running and output keeps flowing.
2. Restart after 100 ms, then 1 s, then 5 s. A fourth crash within 60 s sets `failed`.
3. For each live session, send `model.open` with `first_seq` set to the ring's oldest `seq`, the dimensions at that event, and the session's fidelity. Feed the retained ring with the replay flag. Events arriving after that feed normally, so replies resume at the live edge.
4. If `first_seq` is 1, the rebuilt model has seen the whole stream, and fidelity stays `declared`.
5. If not, the host sets `gap` in `model.open` and emits `model.reset`. The host owns this decision. Fidelity stays `gap` for the rest of that runtime, because a partial stream cannot prove its state.
6. Query replies during the outage are not sent. Applications see a timeout.

**`model.state`** (evt) `{ state: string, restarts: number }`. **`model.reset`** (evt) `Key & { lost_through_seq: number, fidelity: "gap" }`.

In `failed`, `stream.snapshot` returns `E_MODEL_UNAVAILABLE`. PTYs and raw streams continue. A client shows the state explicitly. Nothing substitutes raw bytes for a model silently.

**The D1 outage bound.** While the host and `kairos-term` live, terminal state has no outage bound, because both keep running without a coordinator. Raw stream continuity is bounded by the ring. Beyond it, `E_SEQ_EXPIRED` or `stream.overrun` states the loss, and a snapshot restores state. Only a `kairos-term` crash produces `gap`.

## 10. Coordinator reconnect and adoption

The host treats a coordinator crash as a closed connection. The rules below are the host's half. [M1](m1-coordinator.md) section 7 holds the classification table.

```mermaid
sequenceDiagram
  participant K as kairosd after restart
  participant H as kairos-pty
  K->>H: connect, host.hello (controller_epoch E+1, token)
  H-->>K: host.welcome (host_instance_id, limits)
  K->>H: session.list
  H-->>K: sessions by session_id and runtime_epoch
  Note over K: classify against durable records
  K->>H: lease.set (raised, running sessions only)
  H-->>K: lease_gen
```

**Adoption ends at `lease.set`.** A client rejoins through `session.attach`, and [M3](m3-terminal-state.md) section 9 gives that order. On a `readonly` link, adoption lists sessions and sends nothing else.

**Adoption key.** `session_id` and `runtime_epoch`, as listed by the live host. `host_instance_id` shows whether the host changed. A PID is not part of the key, so PID reuse cannot fool it.

**During an outage the host:** keeps reading every PTY, keeps feeding the model, answers queries through the model, retains exit records, and accepts no commands.

**After adoption,** `input_seq` continues from the `last_input_seq` in `session.list`. An input frame sent just before the crash is either already counted, so a retry is a duplicate, or not counted, so a retry applies it.

## 11. OS process model

| Concern | macOS | Linux | Windows |
|---|---|---|---|
| PTY | New session per child, led by the child or by a host-owned keeper (7.3 rule 4), by `forkpty` or `posix_spawn` as the host's library does it | Same | ConPTY |
| Host crash ends sessions by | Master close sends `SIGHUP` | Master close, plus cgroup cleanup | Handle close and job cleanup |
| Service unit | LaunchAgent, `KeepAlive=false`, `RunAtLoad=false` | systemd user unit, `Restart=no`, `KillMode=control-group` | Scheduled task, no restart |
| Who starts it | Coordinator, through the service manager | Same | Same |

Unit definitions live in [M13](m13-desktop-shell.md) section 6. The host unit never restarts on its own. That enforces the rule that a host with live sessions is never restarted without a user-approved drain. An install from a checkout may stop a host that has no session keeper, so no open terminal (KAI-240).

Phase 0 exercises the macOS column. The other columns are `Phase P: P.2` for PTY behavior and `Phase P: P.5` for service units.

## 12. Errors

| Code | Retryable | Meaning |
|---|---|---|
| `E_FRAME` | No | Bad frame. Connection closes. |
| `E_SCHEMA` | No | Body failed schema validation |
| `E_UNKNOWN_TYPE` | No | Request type unknown to this host |
| `E_PROTOCOL_MAJOR` | No | Major mismatch. `readonly` with guidance. |
| `E_AUTH` | No | Bad token. Connection closes. |
| `E_FENCED` | No | `controller_epoch` below the highest seen. Section 5.2 allows one recovery attempt. |
| `E_TOO_MANY_REQUESTS` | Yes | Over `max_requests_in_flight` |
| `E_INVALID_ARGUMENT` | No | Value out of range or not UTF-8 |
| `E_SESSION_UNKNOWN` | No | No such `session_id` |
| `E_STALE_EPOCH` | No | `runtime_epoch` does not match |
| `E_SESSION_EXITED` | No | Request needs a `running` session |
| `E_SESSION_RUNNING` | No | Release refused; session is live |
| `E_SPAWN_CONFLICT` | No | Same key with different parameters, or a live earlier runtime |
| `E_SPAWN_FAILED` | No | OS refused the spawn |
| `E_LIMIT_SESSIONS` | Yes | At `max_sessions` |
| `E_LEASE_FENCED` | No | Lease generation is stale |
| `E_INPUT_GAP` | No | `input_seq` skipped forward |
| `E_INPUT_WINDOW` | Yes | Over `input_window` |
| `E_SEQ_EXPIRED` | No | Position left the ring. Take a snapshot. |
| `E_MODEL_UNAVAILABLE` | `true` while `restarting`, else `false` | No model |
| `E_SNAPSHOT_UNFAITHFUL` | Per reason, M3 section 7 | Snapshot refused |
| `E_DRAINING` | No | Host is draining |
| `E_INTERNAL` | No | Host bug; logged |

Except for a valid `pty.spawn` of a new runtime, any request naming a known `session_id` with the wrong `runtime_epoch` returns `E_STALE_EPOCH`. The host never acts on a stale epoch.

## 13. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Coordinator crash or upgrade | Sessions keep running. Host stays `detached`. Reads and model feed continue. | M2-C11, KAI-010 SC3 |
| Controller stops reading | Lossy streams overrun. If the reserve fills, the connection closes. Sessions continue. | M2-C12 |
| PTY host crash | All live sessions end. The OS closes PTYs. Records survive in the coordinator. | KAI-010 SC5 |
| Host hung but alive | The coordinator reports it and offers a drain. Nothing kills it automatically. | KAI-010 SC5 |
| `kairos-term` crash | PTYs survive. Section 9 recovery runs. | M2-C15 |
| Model saturated | That session's reads pause at `ring_high`. No bytes are lost. | M2-C10, KAI-007 SC11 |
| Spawn fails | `failed` state, `E_SPAWN_FAILED`. The session stays visible with remediation. | M2-C1 |
| Disk full | The host writes no data, so it is unaffected. | Not tested in Phase 0 |

## 14. Success criteria

Every criterion runs in `conformance/pty/` unless stated. In Phase 0 a criterion runs on macOS 15+ arm64 with both candidates, through the local CI script on Mac16,8. Timing criteria also need a passing quiet-state check. A row labeled `Phase P` runs at that outline item instead, and every macOS row repeats at `Phase P: P.2`. KAI-006's `GATES.md` derives from this table.

**Fake model.** `conformance/pty/fake-model` implements section 9 with fixed snapshots, and it can stall or crash on command. Both candidates use it through `--model process --model-entry`. It covers `stream.snapshot`, `model.state`, `model.reset`, and `E_SNAPSHOT_UNFAITHFUL` without KAI-007. KAI-010 exercises the real `kairos-term`.

| ID | Criterion | Threshold | Method | Task SC |
|---|---|---|---|---|
| M2-C1 | Every message and error is exercised | 100% of section 7 and 12 rows have a named test | Trace table in `GATES.md` | KAI-006 SC2 |
| M2-C2 | Ordering holds under interleaving | Zero `seq` gaps or reorders across 30 sessions with 1,000 resizes each | Stream validator on the driver | KAI-006 R4 |
| M2-C3 | No output lost at exit | 1,000 short-lived processes per cell; every payload before `stream.exit` | Payload compare. `Phase P: P.2`: Windows compares parsed text. | KAI-006 SC6 |
| M2-C4 | Flood memory stays bounded | Host RSS at or under 200 MiB with 30 flooding sessions for 10 min; final 5 min growth under 1%. Excludes `kairos-term`. | Sampled RSS, 1 s interval | KAI-006 SC7 |
| M2-C5 | Others cannot starve a focused session | p95 input-to-echo at or under 15 ms at the host boundary, 29 sessions flooding, n = 1,000 echoes | Mac16,8, quiet-state check passing | KAI-006 SC8 |
| M2-C6 | Cancellation is responsive | 1 s grace under flood, n = 300 terminates: tree gone at p99 within 2 s on macOS; zero orphans including grandchildren. `Phase P: P.2`: 2 s on Linux, 5 s on Windows. | Process-table scan | KAI-006 SC9 |
| M2-C7 | Resources do not leak | 1,000 cycles: descriptors, handles, threads at or below cycle-100 baseline plus 5%; zero zombies | Counts every 100 cycles | KAI-006 SC10 |
| M2-C8 | `Phase P: P.2` ConPTY teardown cannot hang | 500 cycles during output; no hang past 5 s; includes a build before 26100 | Watchdog | KAI-006 SC11 |
| M2-C9 | `Phase P: P.2` Windows host outlives its launcher | Host started through the D2 path survives launcher death; a kill-on-close job control dies | Job control test | KAI-006 SC12 |
| M2-C10 | Backpressure loses no bytes | `lossless` reader stalled past `ring_high`, then resumed: complete stream by checksum; ring never exceeds `ring_bytes` | Checksum, ring gauge | KAI-006 SC15 |
| M2-C11 | Host outlives its driver | Driver killed mid-session: sessions keep running, and a new driver resumes with contiguous `seq` | Kill test | KAI-006 SC16 |
| M2-C12 | A slow viewer never stalls an agent | Stalled `lossy` reader: 64 KiB per 100 ms heartbeat shows no gap over 1 s; every loss produces `stream.overrun` | Heartbeat workload | KAI-010 SC2 |
| M2-C13 | Fencing refuses stale actors | 100% refusal for stale epoch, lower `controller_epoch`, stale `lease_gen`, 1,000 randomized attempts | Fault-injecting driver | KAI-010 SC4 |
| M2-C14 | Access is restricted | Missing token refused as the same user; second OS user refused | `conformance/survival/` | KAI-010 SC8 |
| M2-C15 | Model crash spares PTYs | 100 `kairos-term` kills under flood, paced 21 s apart: zero PTY deaths; `gap` is flagged whenever `seq` 1 has left the ring. A separate run of 4 unpaced kills reaches `failed`. | `conformance/survival/` | KAI-010 SC3 |
| M2-C16 | Spawn is exact | Unicode and spaced `argv`, `cwd`, and initial size observed exactly by the child, and the environment observed exactly modulo `PWD` (section 7.3 rule 1), in every case of the `GATES.md` fixture list, at least 20 cases | Echo fixture | KAI-006 R3 |
| M2-C17 | Results repeat | 20 consecutive suite runs per cell, zero failures | Local CI record | KAI-006 SC5 |
| M2-C18 | Suite can fail | Each of 5 injected faults fails at least one named test | Fake host | KAI-006 SC4 |
| M2-C19 | node-pty stays on its thread | Runtime assertion holds in every suite run | Assertion | KAI-006 R8 |
| M2-C20 | `Phase P: P.2` Linux compiles node-pty | Both Ubuntu lanes build from source; log archived | Build log | KAI-006 SC14 |
| M2-C21 | Input stays bounded | 64 MiB sent to a child that reads nothing: host RSS stays within M2-C4's cap, or excess is refused with `E_INPUT_WINDOW` | RSS sampling | KAI-006 R5 |
| M2-C22 | Exit flags are truthful | A descendant writing 500 ms after exit, a child exiting with reads paused, and the same with a writer the hangup kills: `output_complete` is never `true` when bytes were lost. Bytes delivered are recorded for the selection memo. | Payload compare | KAI-006 SC6 |

**Suites.** `conformance/pty/` (suite ID `pty-conformance`) holds the black-box suite and fake host. `conformance/survival/` (suite ID `service-survival`) holds KAI-010's kill matrix, which covers service-manager behavior.

### 14.1 Master plan gate map

| §1.1 cell | Refined by |
|---|---|
| B7: each agent session gets its own worktree and branch | M2-C16 proves `cwd` is exact. Worktree assignment is M9, outside Phase 0. |
| B8: `kairos-pty` runs independently of the UI as a per-user service | M2-C9, M2-C11, plus [M1](m1-coordinator.md) M1-C1 to M1-C4 |
| B8: UI exit and coordinator restart leave agents running | M2-C11, KAI-010 SC1 |
| B8: conformance suite proves this on macOS in Phase 0, and on Windows and Linux in Phase P | M2-C17 on macOS, then `Phase P: P.2` |

## 15. Master plan trace

| Master plan M2 text | Section here |
|---|---|
| Purpose: smallest process owning native PTYs | 1 |
| Owns: native PTY handles, child process trees | 2, 11 |
| Owns: terminal dimensions | 2, 7.5 |
| Owns: canonical byte stream per session | 2, 8 |
| Owns: headless terminal model feed | 8.2, 9 |
| No database access, ever | 1, 2 |
| Conformance selection; choose Node unless Rust passes a gate Node fails; provisional on macOS, reconfirmed in Phase P | 3 (one contract), 14. Selection is KAI-006 SC13, reconfirmed at `Phase P: P.2`. |
| node-pty Linux build (1.1.0 had no Linux prebuild; 1.2.0-beta.18 ships one) | M2-C20 |
| node-pty stays on its owning thread | 8.4, M2-C19 |
| Spawn | 7.3 |
| Write input | 7.4 |
| Resize | 7.5 |
| Observe exit | 7.6 |
| Terminate, ConPTY on Windows | 7.6 |
| Serialize output and resize in one session order, by UUID and epoch | 8.1 |
| Bounded terminal-model worker, one ordered stream per session | 9 |
| Interfaces: framed IPC with the coordinator | 4, 5, 7 |
| Interfaces: PTY syscalls downward | 11 |
| Failure: host crash loses sessions; records survive; explicit resume | 13, [M1](m1-coordinator.md) section 7 |
| Failure: no restart with live sessions without a user-approved drain | 7.2 `host.drain`, 11, 13 |
| Post-MVP: per-session holder, disk checkpoints | 17 |
| MVP items B7, B8 | 14.1 |
| P2: ordered bytes and resize, seq N | 8.1 |
| P2: exactly-once tail, tail cap and expiry | 7.8, 8.2. Client side in [M3](m3-terminal-state.md) section 9. |
| P2: slow viewers re-snapshot | 8.2 rule F3 |
| P2: writer lease | 7.4, 7.5 |
| §2.3: PTY, IPC, cancellation rows | 3, 7.6, 11 |
| §2.3: case-sensitive, non-UTF-8 filenames | 7.3 rule 2 refuses non-UTF-8 `argv` and `cwd` in v1; first matters at Phase P. Amendment proposal recorded. |

## 16. Open questions

| Question | Owner | Gate |
|---|---|---|
| Node or Rust host: **Rust/portable-pty selected** (the maintainer, 2026-11-12, SC13 memo: Rust passes G4 and Node fails it) | Phase P | `Phase P: P.2` reconfirms it, and a ConPTY failure can reopen it |
| Windows current-user pipe needs a native helper | Phase P | `Phase P: P.5`; see M1 section 4 and AP-12 |
| Whether job objects are reachable from node-pty, or Node needs a descendant walk | Phase P | `Phase P: P.2`; integration size recorded |
| Sandbox per session | Post-MVP security milestone | Master plan §9 row, unchanged |

## 17. Later-phase content

- **Windows and Linux conformance.** `Phase P: P.2`. Service behavior is `Phase P: P.5`.
- **Coordinator writer-lease takeover rules.** Phase 2, outline 2.6. The host's fencing is fixed here.
- **Transcript artifact feed (M7).** Phase 3. It would use a `lossless` subscription.
- **Cross-major host and coordinator upgrades.** Phase 5, outline 5.4. Section 5.3 keeps the door open.
- **One holder process per session; disk checkpoints.** Post-MVP, deferred by the crash-guarantee decision.
