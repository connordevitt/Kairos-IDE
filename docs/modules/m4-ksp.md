# M4: Transport and protocol (KSP v1)

**Status:** Phase 1 contract, draft 2026-11-12 (KAI-022), revised 2026-11-15 for the D4 cold review (KAI-027; dispositions in the KAI-022 task's `evidence/d4-dispositions.md`). No KSP code exists beyond the package stub. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Receipt timing (the maintainer, 2026-11-15, D4-M5-1).** A journaled command's receipt commits in the transaction that moves its operation to a terminal phase ([M5](m5-storage.md) section 6.3 rule 4). Section 7.3 applies it.

**The maintainer's decisions (2026-11-15 batch, KAI-021 `evidence/haelyra-decision-batch-2026-11-15.md`).** HR-D4-1 A and KAI-024 Q5 A: two per-runtime tokens authenticate hooks (section 5.2). HR-D4-2 A: `sessions` keeps a hash of both. HR-K22-2: the lease rule is confirmed (section 6.4). AM4-01 option 1, AM4-02 with P-1 and P-7, and AM4-03 are approved; KAI-021 applies the master plan text, and section 6.1 lists the approved rows.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Proposed changes live in the KAI-022 task's `evidence/amendment-proposals.md` until the orchestrator files them in an amendment register. Nothing here is a master plan change.

**Consumers.** Outline 1.1 (KSP core) and 1.10 (CLI receipts) build from this file. The [M1](m1-coordinator.md) section 8 Phase 0 subset is the first slice of this surface, and KAI-010 builds it. The M5, M8, and M9 documents fill in the message bodies this file reserves for them (section 6.6).

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Decisions in force.** D1 and D2 (the maintainer, 2026-11-06), as recorded in M1 and M2. KSP uses the frames and envelopes of [M2](m2-pty-host.md) section 4, as M2 section 4 and M1 section 8 already state. The maintainer selected Rust/portable-pty for the PTY host on 2026-11-12 (recorded in the KAI-012 and KAI-021 task plans; the master plan §9 row still reads "Conformance suite decides" until KAI-006's amendment merges). Its framing is the same bytes, so the choice does not change KSP.

**Evidence labels.** "Source" means I read the named document or file on `main` at `f7892e3` on 2026-11-12. "Branch" means I read KAI-019's unmerged branch read-only; it is not a dependency. Nothing in this file is tested.

## 1. Purpose

KSP v1 is one versioned contract between `kairosd` and every client: the desktop app, the `kairos` CLI, provider hooks, and later remote clients. It carries commands, queries, events, and terminal bytes. It makes every mutation idempotent and receipted, and it refuses mutation across a major version mismatch.

## 2. Owned state

| State | Where | Bound | Owner of storage |
|---|---|---|---|
| Protocol version `{ major: 1, minor: 0 }` | `packages/ksp` constant | One per build | M4 |
| Message schemas and registry | `packages/ksp/schema/ksp/v1/` (section 10) | Versioned in the repo | M4 |
| Connection table: state, role, accepted capabilities, in-flight requests, `input_seq` map | `kairosd` memory | `max_connections`, `max_requests_in_flight` | M4 |
| Command receipts | `command_receipts` table from outline 1.2 on; `spike-sessions.json` in Phase 0 ([M1](m1-coordinator.md) section 2) | `receipt_retention` | M5 stores; M4 defines shape and replay |
| Event cursors | `events.seq`, exposed as an opaque string | `events` retention | M5 stores; M4 defines the cursor contract |
| Endpoint, singleton lock, `ksp.token` | [M1](m1-coordinator.md) sections 3 and 4 | One per user | M1 |

The terminal stream's `seq`, ring, and leases belong to the host ([M2](m2-pty-host.md) section 8). KSP relays them. Terminal output never becomes a database event (master plan M4 Eventing).

## 3. Layers and endpoint

```mermaid
flowchart LR
  C[Client] -->|bytes| F[Frame codec, M2 4.1]
  F --> E[Envelope schema, M2 4.2]
  E --> S[Message schema, registry lookup]
  S --> R[Role and state check]
  R --> H[Handler: query, mutation, stream]
  H -->|mutation| T[Tx: state + event + receipt; journaled: receipt at terminal phase]
```

**Endpoint.** [M1](m1-coordinator.md) section 4: `<support>/run/ksp.sock` on macOS, `$XDG_RUNTIME_DIR/kairos/ksp.sock` on Linux, a current-user pipe on Windows (`Phase P: P.5`). No network listener in desktop v1. The remote endpoint is M12's separately enabled surface (Phase 4); it speaks this protocol behind its own device authentication.

**One implementation.** `packages/ksp` holds one frame codec and one schema validator. The host link (`pty/v1`) and KSP both use them. A Rust host implements the same bytes.

### 3.1 KSP and `pty/v1`

KSP reuses every `pty/v1` wire rule except where this table says otherwise.

| Topic | `pty/v1` ([M2](m2-pty-host.md)) | KSP v1 | Why they differ |
|---|---|---|---|
| Frame header | Section 4.1 | Same bytes | — |
| Control envelope, `Err`, `connection.error` | Section 4.2 | Same | — |
| Binary header | Section 4.3 | Same 36-byte header | — |
| Binary types allowed | `output`, `input`, `snapshot_chunk`, `model_feed`, `model_reply` | `output`, `input`, `snapshot_chunk` only; the others are `E_FRAME` | Model frames are internal to the host |
| `replay` bit | Set only on `model_feed` | Always 0 | No model feed crosses KSP |
| Handshake types | `host.hello`, response `host.welcome` | `hello`, response type `hello` | KSP responses always echo the request type; it has no second name to learn |
| Peers per endpoint | One controller, fenced by `controller_epoch` | Many clients, each with a role | Many clients read and write; the lease fences terminal writers |
| Capability strings | None in v1; both send `[]` | Two in v1 (section 5.3) | Clients differ: hooks never want terminal bytes |
| Read-only set after major mismatch | `host.ping`, `session.list`, `host.drain` | Compatibility core (section 5.4) | Clients need identity reads, not drain |
| Idempotency | `pty.spawn` by `Key` | Every Mutation by `command_id`, with a receipt committed with the state change or, for a journaled command, with its terminal phase; Telemetry by its own key (section 7) | Clients retry across crashes; the host only sees one coordinator |
| `input` payload bound | `max_output_chunk`, 65,536 B | `max_input_payload`, 65,536 B, never split | Same value, so one client frame is one host frame |
| Error codes | Section 12 | Section 12 codes, M1 section 8 codes, and section 9 here | Domain errors exist only at the coordinator |
| Limits | Section 4.4, sent in `host.welcome` | Section 8, a subset sent in `hello` | Clients need only their own bounds |
| Schema directory | `packages/ksp/schema/pty/v1/` | `packages/ksp/schema/ksp/v1/` | One directory per protocol |
| Token | `pty.token` | `ksp.token` ([M1](m1-coordinator.md) section 4.4) | Separate secrets per link |

## 4. Wire format

### 4.1 Frames

KSP frames are [M2](m2-pty-host.md) section 4.1 frames: an 8-byte header (`body_length` u32 big-endian, `frame_type`, `flags`, `reserved`) and a body. `0x01` is control and `0x02` is binary. A change to these bytes is a new transport, not a KSP major. `body_length` above `max_control_body` or `max_binary_body` is `E_FRAME`, and the connection closes, because framing cannot resynchronize.

### 4.2 Control envelope

The body is one UTF-8 JSON object with the [M2](m2-pty-host.md) section 4.2 envelope:

```ts
type Request  = { v: 1, kind: "req", id: string, type: string, body: object }
type Response = { v: 1, kind: "res", id: string, type: string, ok: true,  body: object }
              | { v: 1, kind: "res", id: string, type: string, ok: false, error: Err }
type Event    = { v: 1, kind: "evt", type: string, body: object }
type Err      = { code: string, message: string, retryable: boolean, details?: object }
```

- `v` is the envelope version. It stays 1 across every protocol major.
- `id` is chosen by the client, at most 64 characters, and unique among its in-flight requests. Responses may arrive in any order.
- A response's `type` echoes the request's `type`, with no exceptions.
- An error with no usable `id` travels as event `connection.error` with body `Err`. The connection closes after it.
- Unknown fields are ignored. Outline 2.3 adds preservation for read-modify-write paths: storage is typed columns (B10), so kairosd cannot keep a field it does not know; instead no update resets a field the request did not send. Patch rows change only the fields they name. Whole-object rows keep every omitted optional field on update: `report.schedule_set` does ([M11](m11-reports.md) section 8). `canvas.draft.put` ([M19](m19-canvas.md), last writer wins) has no optional stored field in v1.0, since every draft field is required on put and a put that omits one is refused with `E_SCHEMA`. Any optional draft field a later minor adds must keep its stored value when a put omits it. `canvas.open` on resume keeps the stored title, viewport and agent name when the request omits them. `services/kairosd/test/unknown-field-preservation.test.mjs` classifies every Mutation row as create, action, patch, or whole, and fails on a new row until it is classified. It also fails when the `canvas.draft.put` schema gains an optional stored field that its `DRAFT_KEPT` list does not name, and a live put checks the keep. ci:fast runs it whenever `packages/ksp/schema/` changes.
- An unknown request type returns `E_UNKNOWN_TYPE`. An unknown event type is ignored.
- Requests naming one session `Key` are processed in arrival order. Requests with one `command_id` are serialized (section 7.3).

### 4.3 Binary body

The 36-byte header of [M2](m2-pty-host.md) section 4.3 is used unchanged.

| `bin_type` | Name | Direction on KSP | `position` | `lease_gen` |
|---|---|---|---|---|
| `0x01` | `output` | `kairosd` to client | Host `seq` | 0 |
| `0x02` | `input` | Client to `kairosd` | Client `input_seq`, per connection | The client's current lease |
| `0x03` | `snapshot_chunk` | `kairosd` to client | Chunk index from 0 | 0 |

`kairosd` maps each client's `input_seq` to the host's ([M1](m1-coordinator.md) section 8). Terminal bytes are opaque and never base64-encoded. `kairosd` sends `output` and `snapshot_chunk` only to a connection that accepted `terminal.stream` (section 5.3).

**Payload bounds.** An `input` payload is at most `max_input_payload` (65,536 B), the host's own `input` limit ([M2](m2-pty-host.md) section 4.3). `kairosd` never splits one: a larger payload is `E_FRAME`, so one client `input_seq` always maps to one host `input_seq`. `output` payloads are at most 65,536 B and `snapshot_chunk` payloads at most 262,144 B, as on the host link.

### 4.4 Validation

Both sides validate every control body against its schema at runtime. A TypeScript type is never the check. The receiver validates always. The sender validates in tests and debug builds, so a malformed send fails at its source.

| Condition | Result |
|---|---|
| Bad `body_length`, `frame_type`, `flags`, or `reserved` | `E_FRAME` by `connection.error`, close |
| Any frame but a `hello` request in `connected` | `E_FRAME` by `connection.error`, close |
| No `hello` within `hello_timeout_ms` | `E_HELLO_TIMEOUT` by `connection.error`, close |
| Body is not a valid envelope | `E_SCHEMA` by `connection.error`, close |
| Valid envelope; body fails its schema | `E_SCHEMA` response with `details: { pointer, keyword }`; connection stays |
| `bin_type` `0x04` or `0x05`, wrong direction, nonzero binary `reserved` or `bin_flags`, nonzero `lease_gen` off `input`, or an `input` payload over `max_input_payload` | `E_FRAME` by `connection.error`, close |
| Any binary frame while `readonly` | `E_PROTOCOL_MAJOR` by `connection.error` with the section 5.4 `details`, close. A binary frame has no request `id` to answer, and a mismatched client has no business writing terminal input. |
| `input` frame on a connection without `terminal.stream` | `E_CAPABILITY_REQUIRED` by `connection.error`, close; the client could never receive its `terminal.input_ack` |
| Request not in the compatibility core while `readonly` | `E_PROTOCOL_MAJOR` with guidance; connection stays |
| Request outside the connection's role (section 5.2) | `E_ROLE_FORBIDDEN`; connection stays |
| Request needing a capability the connection did not accept (section 5.3) | `E_CAPABILITY_REQUIRED`; connection stays |
| Mutation while `daemon_state` is `recovering` | `E_NOT_READY`; connection stays |
| Over `max_requests_in_flight` | `E_TOO_MANY_REQUESTS`; connection stays |

`details.pointer` is the JSON Pointer of the first failing value. `details.keyword` is the schema keyword that failed.

### 4.5 Numbers and identifiers

- JSON integers stay at or below 2^53 − 1. Every KSP integer is bounded far below that (`seq` included), so none travels as a string. Event cursors are opaque strings (section 7.5).
- `Uuid` is canonical lowercase, as in M2. Project, task, and agent IDs are UUIDv7 (master plan M8). `command_id` is UUIDv7 (section 7.2).
- Times are RFC 3339 UTC strings with milliseconds.
- `Dims` is `cols` 1 to 500 and `rows` 1 to 200, the host's ranges ([M2](m2-pty-host.md) section 4.4). `common.schema.json` enforces them, so an out-of-range value is `E_SCHEMA` at `kairosd`, never a host error.

## 5. Connection lifecycle and handshake

### 5.1 States

| State | Allowed | Leaves by |
|---|---|---|
| `connected` | A `hello` request only | Valid hello to `active`. Major mismatch to `readonly`. Bad token, bad role, or timeout to `closed`. |
| `active` | Every message the role allows | Close or `E_FRAME` to `closed` |
| `readonly` | Compatibility core (section 5.4) | Close to `closed` |
| `closed` | None | Terminal |

A close never affects sessions or in-flight commands. A command whose response was lost replays its receipt on retry (section 7).

**`hello`** (req)

```ts
{ protocol: { major: number, minor: number },
  token: string,                    // ksp.token for desktop and cli; a per-runtime token for hook (section 5.2)
  role: string,                     // v1 roles: "desktop" | "cli" | "hook"; checked per section 5.2
  capabilities: string[], client: { name: string, version: string } }
```

**`hello`** (res)

```ts
{ protocol: { major: 1, minor: number },        // the effective minor, section 5.3
  daemon_epoch: number, daemon_state: "recovering" | "ready",
  capabilities: string[],                       // the accepted set
  limits: KspLimits & { max_list_limit: number, max_subscriptions: number,
                        max_input_payload: number },
  host_link: HostLink }                         // KspLimits and HostLink: M1 section 8
```

`limits` carries M1's four `KspLimits` fields plus the three client-bound limits of section 8.1. The three are additions to M1's type, which unknown-field tolerance allows; M1 section 8 should list them when it is next edited.

`daemon_epoch` is M1's controller epoch ([M1](m1-coordinator.md) section 3). A change between connections tells a client the daemon restarted, so it re-attaches its views. `daemon.state` events follow every `daemon_state` change.

**Checks run in this order:** envelope and body schema, token, protocol major, role, then capabilities. The token check compares `token` with `ksp.token` in constant time, then looks up its SHA-256 among the hook and report token hashes of runtimes that have not ended (section 5.2). A token that matches neither returns `E_AUTH` and closes, with no detail about which part failed (M1 section 4.4). The role check also pairs role and token: `desktop` and `cli` need `ksp.token`, and `hook` needs a runtime token. A mismatch gets `E_ROLE_FORBIDDEN` and closes.

**The hello schema is version-neutral.** It accepts any integer `major` and `minor` from 0 to 65,535, any `role` string of 1 to 32 characters, and any capability strings. The role is checked against section 5.2 only when the majors match. A different-major client therefore always reaches the major check and gets `readonly` with guidance, never `E_SCHEMA`. The hello request and response schemas are part of the compatibility core (section 5.4).

### 5.2 Roles

The token authenticates the connection, and the client declares its role (AM4-01 option 1, approved 2026-11-15). Any holder of `ksp.token` can claim `desktop` or `cli`, so those roles limit accidents, not a hostile same-user process. That matches master plan §2.2. Role `hook` is different: it needs a per-runtime token, which ties the connection to one runtime (below). Role `remote` is authenticated by M12 device pairing: only a connection the remote gateway creates may claim it, with its single-use ticket as `token` ([M12](m12-remote.md) section 7.1). A `hello` claiming `remote`, or any unknown role, on the local endpoint gets `E_ROLE_FORBIDDEN` and the connection closes. After a valid hello, a request outside the role's row below gets `E_ROLE_FORBIDDEN` and the connection stays.

**Hook credential (HR-D4-1 A, KAI-024 Q5 A, HR-D4-2 A; the maintainer, 2026-11-15).** `ksp.token` never enters an agent environment. Instead, `kairosd` mints two 256-bit random tokens for each runtime and binds both to its `(task_id, agent_id, session_id, runtime_epoch)`. [M8](m8-task-agent.md) section 8.4 owns minting, delivery, and revocation. M4 owns what `hello` accepts and what each token allows:

| Token | Travels in ([M8](m8-task-agent.md) section 8.4) | Allows, within the `hook` column below |
|---|---|---|
| Hook token | Kairos-owned hook commands in the provider's argv only (for Codex, a `-c` session flag) | `agent.report` kind `observation`, and nothing else. A `UserPromptSubmit` observation may carry `user_prompt` and `user_prompt_truncated`, the user's typed input (KAI-088 decision D1 (the maintainer, 2026-11-24); [M8](m8-task-agent.md) section 8.1) |
| Report token | The agent's environment only (`KAIROS_REPORT_TOKEN`), for the Kairos CLI in its tool shells | The rest of the `hook` column: Identity reads, `agent.report` kinds `stage` and `completion`, `attention.set` op `raise`, `data.place`, `context.read`, `usage.record`. Kind `observation` only when the provider's manifest has no Kairos-owned hook source (the generic adapter) |

- **Presented once, at `hello`.** Each token travels only as the `hello` field `token`; no request body carries a token. The `hello` body is unchanged: `kairosd` tells the kinds apart by which hash matches.
- **Bound connection.** A `hook` connection is bound to the token's runtime and kind for its life. A request whose body names a `session_id` or `runtime_epoch` other than the binding's, or an operation the token kind does not allow, gets `E_RUNTIME_TOKEN`. The connection stays, and the request writes nothing.
- **Revocation.** When M8 revokes a runtime's tokens (the runtime ends, or a resume starts a new epoch with new tokens), every later request on a connection bound to them gets `E_RUNTIME_TOKEN`, and a new `hello` with them gets `E_AUTH`.
- **Restart.** `hello` checks hashes, not tokens held in memory. `sessions` keeps a SHA-256 of both tokens (HR-D4-2 A; columns in [M5](m5-storage.md)), so an adopted runtime's hooks and CLI can connect again after a `kairosd` restart.
- **Check order on a bound connection:** the role row first (`E_ROLE_FORBIDDEN`), then the token kind and binding (`E_RUNTIME_TOKEN`).
- **Limit.** A token proves only that its holder can read that agent's environment or the provider's argv. This enforces master plan P1's "registration from unrelated panes is refused" against other sessions. It does not confine a hostile same-user process (master plan §2.2).

| Group (phase) | `desktop` | `cli` | `hook` | `remote` (by device level) |
|---|---|---|---|---|
| Identity (1.1) | Yes | Yes | Yes | observe: `hello`, `project.list`, `task.get`, `agent.get`, `task.list`; respond: `task.create` (project scope applies: an out-of-scope `project_id` is `E_NOT_FOUND`; KAI-094 lead, 2026-12-02; `prompt.record` for a task in scope, KAI-094 round 2); never `project.create`, `project.add_repository` |
| Sessions (1.7, 1.10) | Yes | Yes | No | observe: `session.list`, `session.attach`; operate: `session.create`, `session.resume`, `session.terminate` |
| Terminal (0, 1.10) | Yes | Yes | No | observe: `terminal.snapshot`, `terminal.ack`; operate: `lease.acquire`, `terminal.input`, `terminal.resize` |
| State (1.9) | Yes, except `attention.set` op `raise` | Same as `desktop` | `agent.report`; `attention.set` op `raise` only | observe: `attention.list`, `event.subscribe`; respond: `attention.set` op `acknowledge`; operate: `task.update` except a close to `resolved` or `cancelled` (that runs cleanup, desktop-only: `E_ACCESS_LEVEL`); never `agent.report` |
| Context (1.5) | `data.place`, `data.ensure`, `context.read` | Same | `data.place`, `context.read` ([M6](m6-context-scoped-data.md) section 4.3: "the CLI and hooks send `data.place`") | No |
| Analytics (1.8; `usage.sessions` 4.1) | `usage.record`, `usage.query`, `usage.sessions`, `status.feedback` | Same | `usage.record` | observe: `usage.query`; respond: `status.feedback`; never `usage.sessions` |
| Workspaces (1.7; cleanup and remote 5.1) | `workspace.create`, `workspace.inspect`, `placement.resolve`, `cleanup.preview`, `cleanup.execute`, and the remote rows of [M9](m9-workspace-git.md) section 7.6 | Same | No | No |
| Remote (4.7) | `remote.status`, `remote.configure`, `device.*` | Same | No | `remote.whoami` only |
| Files (3.5, pulled forward by KAI-091) | `file.list`, `file.read`, `file.read_bytes`, `file.stat`, `file.save`, `file.diff`, `file.repo_status`, `file.outputs.list`, `file.outputs.read`, `file.outputs.open` ([M17 files](m17-files.md) section 4, draft; outputs section 8.3; repo status section 8.4) | Same | No | Only `file.outputs.list` and `file.outputs.read` (`observe`, KAI-156 lane D); every other file row `remote_access` null |
| Development (KAI-110) | `development.get`, `development.mutate` | Same | No | No (`remote_access` null) |

**Remote access levels (M12, KAI-094).** Each registry row carries `remote_access`: `observe`, `respond`, `operate`, or null (never remote). A device at a level may send every row at or below it. A row below the device's level answers `E_ACCESS_LEVEL`, a null row `E_ROLE_FORBIDDEN`, and the connection stays. Project scope then answers `E_NOT_FOUND` for out-of-scope records and filters lists and events ([M12](m12-remote.md) sections 7.1 and 7.3).

A registry row may name a `variant` (a body field and value, such as `attention.set` with `op: "raise"`). Roles and class then apply per variant, so one master plan operation can carry two role rules without a new name (KAI-027 D4-M20-3).

### 5.3 Versions and capabilities

**Major.** Equal majors proceed. Any other major goes to `readonly` (section 5.4).

**Minor.** The effective minor is the lower of the two. A client sends a request type only if its `since_minor` in the registry (section 10) is at or below the effective minor. A new optional field may be sent at any minor, because unknown fields are ignored. Before the outline 2.3 freeze, minor stays 0 and every component ships from one commit; `CHANGELOG.md` in the schema directory records each pre-freeze change.

**Freeze (outline 2.3).** The maintainer approved option A of the freeze proposal on 2026-12-02: v1.0 is frozen at the outline 2.7 Phase 2 gate commit, once the Phase 2 suites pass. The freeze copies `messages.json` and the schemas to `schema/ksp/frozen/v1.0/` and adds a "v1.0 frozen" line to `CHANGELOG.md`. From then on:

1. **Frozen.** Every row in the frozen copy keeps its `type`, `variant`, `kind`, `class`, `capability`, `core`, `since_minor`, and schema refs. Its roles and hook tokens may only grow. Its request, response, and event schemas keep every field name, type, required set, enum value, and bound.
2. **Allowed in a v1 minor.** The protocol minor goes up by one. A minor may add request and event types, optional request fields, response fields, capabilities, roles, values in any response enum (every response enum is open: a client shows an unknown value as "other"), and `anyOf`/`oneOf` branches. It may loosen a request bound. Each new row carries its `since_minor`; each new field, and each node that gained enum values, carries `"$comment": "since 1.N"`.
3. **v2 only.** Removing, renaming, or retyping anything. A new required request field. A narrowed request bound or a removed enum value. A row losing a role, changing class, or becoming provisional.
4. **Provisional rows.** The 13 Development rows (KAI-110) carry `provisional` and are never remote. They may change or go in a minor, with a CHANGELOG line, until KAI-110's gate.
5. **Process.** `CHANGELOG.md` names every new row and every changed provisional row (in backticks) after the "v1.0 frozen" line. `packages/ksp/scripts/freeze.mjs` checks all of this against the frozen copy. `packages/ksp/test/ksp-freeze.test.mjs` runs it in ci:fast whenever `packages/ksp/schema/` changes. Before the freeze it passes with "not frozen yet".

`file.watch`, `file.search` (Phase 3, with M17) and `workspace.create` (M9 section 7.1) are in the master plan's M4 table but not in v1.0; each arrives as an additive minor.

**Capabilities.** A capability is a string `<group>.<feature>`. The client lists what it wants. The response lists what `kairosd` accepted, which is the intersection with the strings it knows. Unknown strings are ignored, never an error. v1.0 defines exactly two:

| Capability | Meaning when accepted |
|---|---|
| `terminal.stream` | `kairosd` may send `output` and `snapshot_chunk` frames and `terminal.*` events to this connection. Required by every Terminal-group message and by `session.attach`: a request without it returns `E_CAPABILITY_REQUIRED`, and an `input` frame without it closes the connection (section 4.4). |
| `event.push` | `kairosd` may send `session.state` and `daemon.state` events unprompted. Without it, the client gets no unsolicited state: it re-reads with `session.list`, or receives semantic events through `event.subscribe`, which needs no capability. |

A hook typically sends `[]`. It then receives responses only.

### 5.4 Major mismatch and the compatibility core

A hello with a different major gets an `E_PROTOCOL_MAJOR` error response. The connection stays open in `readonly`.

```ts
details: { daemon: { major, minor }, client: { major, minor },
           action: "update_client" | "restart_daemon", guidance: string }
```

- `update_client` when the client's major is lower. `guidance` names the client and the major it needs.
- `restart_daemon` when the client's major is higher: a newer app staged a newer daemon, and the running daemon is older ([M1](m1-coordinator.md) section 6.4). `guidance` names the staged version, or says none is staged.

**Compatibility core.** These requests keep their v1 request and response fields across every future major, so a mismatched client can still read state: `hello`, `session.list`, `project.list`, `task.get`, `agent.get`. In `readonly`, every other request returns `E_PROTOCOL_MAJOR` with the same `details`, and no state changes. A later major adds optional fields to the core only.

## 6. Messages

Every request can also return the errors in section 9. `Key`, `Dims`, and `Exit` are [M2](m2-pty-host.md) section 7 types. `SnapshotMeta` is [M3](m3-terminal-state.md) section 6. `SessionView`, `KspLimits`, and `HostLink` are [M1](m1-coordinator.md) section 8 types.

### 6.1 Message index

"Class" is section 7.1. "Phase" is when the body is specified and built.

| Group | Type | Kind | Class | Phase | Body in |
|---|---|---|---|---|---|
| Identity | `hello` | req | Handshake | 0 (M1), 1.1 | 5.1 |
| Identity | `project.list` | req | Query | 1.1 | 6.2 |
| Identity | `task.get` | req | Query | 1.1 | 6.2 |
| Identity | `agent.get` | req | Query | 1.1 | 6.2 |
| Sessions | `session.create` | req | Mutation | 0 (M1), 1.7, 1.10 | 6.3 |
| Sessions | `session.attach` | req | Stream | 0 (M1), 1.10 | 6.3 |
| Sessions | `session.list` | req | Query | 0 (M1), 1.10 | 6.3 |
| Sessions | `session.terminate` | req | Mutation | 0 (M1), 1.10 | 6.3 |
| Sessions | `session.resume` | req | Mutation | 0 (M1), 1.6 | 6.3 |
| Terminal | `terminal.input` | binary | Stream (P0) | 0 (M1) | 6.4 |
| Terminal | `terminal.resize` | req | Stream (P0) | 0 (M1) | 6.4 |
| Terminal | `terminal.snapshot` | req | Stream | 0 (M1) | 6.4 |
| Terminal | `terminal.ack` | evt | Stream | 0 (M1) | 6.4 |
| Terminal | `lease.acquire` | req | Stream (P0) | 0 (M1); takeover policy 2.6 | 6.4 |
| State | `task.update`, `agent.update`, `agent.activity`, `attention.set` | req | Mutation | 1.9, 2.1 | 6.6 |
| State | `agent.report` | req | Telemetry for `kind: "observation"`; Mutation for `stage` and `completion` | 1.6, 1.9 | 6.6 |
| State | `event.subscribe` | req | Stream | 1.9, 2.1 | 7.5 |
| Context | `data.place`, `data.ensure` | req | Mutation | 1.5 | [M6](m6-context-scoped-data.md) section 7 |
| Context | `context.read` | req | Query | 1.5 | Same |
| Context | `settings.get` (Query), `settings.update`, `prompt.record` (Mutations) | req | Query, Mutation | 1.5 (KAI-103) | `context.schema.json`: the core agents' settings and the sheets' launch prompt; KAI-104 adds `activity.enabled` (Live agent status) and `prompt.record` `agent_activity`. `prompt.record` is also `remote` at `respond`, scoped by its task (M12; KAI-094 round 2). `settings.get` and `settings.update` are peer-callable (KAI-306) |
| Context | `settings.device.get` (Query), `settings.device.update`, `settings.device.report` (Mutations), `settings.device.changed` (event) | req, evt | Query, Mutation | KAI-306 | `context.schema.json`: a paired phone's own settings ([M12](m12-remote.md) section 14). `report` is for the remote role only and always writes the caller's own record |
| Analytics | `usage.record` | req | Telemetry | 1.8 | [M10](m10-analytics.md) section 7 |
| Analytics | `usage.query` | req | Query | 1.8 | Same |
| Analytics | `usage.sessions` | req | Query | 4.1 (KAI-127) | M10 section 13.2 |
| Analytics | `status.feedback` | req | Control (acknowledged label append) | 1.8 | M10 section 7; approved status-marker experiment |
| Workspaces | `workspace.create` | req | Mutation | 1.7 | M9 section 7.1 |
| Workspaces | `workspace.inspect` | req | Query | 1.7 | M9 section 7.2 (by `workspace_id`, or by `agent_id` since KAI-088) |
| Identity | `project.repositories` | Query | `{ project_id }` → `{ project_id, repositories: [{ repository_id, path }], folder }`: its real checkouts on this machine, and where its agents work without a worktree. `desktop`, `cli`; `remote` at `observe`, project-scoped (KAI-327) | M8 section 3.5b |
| Workspaces | `placement.resolve` | req | Mutation | 1.7 (KAI-088) | [M8](m8-task-agent.md) section 3.6 |
| Workspaces | `cleanup.preview` / `cleanup.execute` | req | Query / Mutation | 5.1 | M9 section 7.3 |
| Workspaces | `workspace.fetch`, `workspace.push`, `workspace.pr_create`, `workspace.remote_delete`, `repository.configure` | req | Mutation | 5.1 (KAI-088) | M9 section 7.6 |
| Workspaces | `workspace.pr_view` | req | Query | 5.1 (KAI-088) | M9 section 7.6 |
| Files | `file.list`, `file.read`, `file.stat` | req | Query | 3.5 (KAI-091) | [M17 files](m17-files.md) section 4 (draft) |
| Files | `file.diff` | req | Query | 3.7 (KAI-091 lane 9) | [M17 files](m17-files.md) (draft) |
| Files | `file.repo_status` | req | Query | KAI-241 | [M17 files](m17-files.md) section 8.4 |
| Files | `file.read_bytes` | req | Query | KAI-122 lane H | [M17 files](m17-files.md) section 8.2: one base64 page of raw bytes, 25 MiB cap |
| Files | `file.outputs.list`, `file.outputs.read` (Queries); `file.outputs.open` (Mutation) | req | Query, Mutation | KAI-156 lane D | [M17 files](m17-files.md) section 8.3: the task's `outputs/` folder as its own root, newest first; list and read at remote `observe` scoped by task; open reveals in Finder or opens documents on the Mac, never remote |
| Files | `file.resolve` (Query); `file.open` (Mutation) | req | Query, Mutation | KAI-338 | [M17 files](m17-files.md) section 8.5: maps chat file links to a `FileRoot` or outside-root path (read-only); opens/reveals safe files on this Mac via `/usr/bin/open` (receipted). Both desktop/cli only, never remote |
| Files | `file.save` | req | Mutation (P0) | 3.5 (KAI-091) | Same |
| Development | `development.get` (Query), `development.mutate` (Mutation) | req | Query, Mutation | KAI-110 lane 1 | `development.schema.json`: Focus Queue's development process (`<support>/projects/<id>/development.json`). `development.get` reconciles first and lists artifacts, module files and tickets; `development.mutate` takes one `op`. Refusals are `E_REFUSED` with `details.code`. Each write that changes the file appends `development.updated` on the project aggregate |
| Reports | `report.generate`, `report.cancel`, `report.mark_read`, `report.schedule_set`, `report.schedule_delete` (Mutations); `report.list`, `report.get`, `report.schedules` (Queries) | req | Query, Mutation | 4.2, 4.5 (KAI-117) | `reports.schema.json`, [M11](m11-reports.md) section 8: report runs (R1 to R4) with the running/completed/failed/interrupted lifecycle, unread flags, provenance and local-time schedules. `report.generate` answers the running row at once; generation continues at P3 priority. Desktop and cli only, never remote. Phase changes append `report.updated` on the `report` aggregate |
| Schedules | `schedule.add`, `schedule.cancel`, `schedule.retime` (Mutations); `schedule.list` (Query) | req | Query, Mutation | KAI-128 | `schedules.schema.json`, [M8](m8-task-agent.md) section 3.7: scheduled agent launches and resumes with a two-day run history, fired by kairosd on its own clock. A paired device lists at `observe` and mutates at `operate`, scoped to the schedule's task's project. Every write appends `schedule.updated` on the `schedule` aggregate |
| Capacity | `capacity.get` (Query) | req | Query | KAI-129 | `capacity.schema.json`: kairosd's whole-machine sample for Focus Queue's optional capacity panel (CPU fraction and cores, memory used and total, swap, live agents, and the 12-sample trend). The optional `max_age_ms` (0-60000, default 1000) reuses a recent sample. KAI-166 adds the optional `session_slots` `{ used, max, auto?, host_max? }`: the PTY host's occupied slots and the working cap, read fresh on every request and absent when no host is attached. KAI-178: `max` is the cap in force, `auto` what Auto allows on this computer, and `host_max` the running host's `max_sessions` ([M8](m8-task-agent.md) section 7.1, "Maximum agents"). Desktop and CLI roles only; a paired device cannot read the Mac's load ([M16](m16-sidebar-tracker.md) section 13.1a). KAI-191: the optional `node` reads a cluster node over SSH instead; `live_agent_count` is then its running Kairos jobs, `session_slots` is absent, and an unreachable node refuses with `E_NODE_UNREACHABLE` (retryable) |
| Remote | `launch.devices` (Query) | req | Query | KAI-190 | `remote.schema.json`: New Task's Device box. `{ tailscale: { state, note }, devices: LaunchDevice[], observed_at }`: this Mac first (always online and launchable, id `local` when Tailscale cannot name it), then the tailnet's desktops from `tailscale status --json` with `online`, `last_seen`, `launchable`, and `reason`. Phones and tablets are never listed. Until cross-machine launch exists, every other device is `launchable: false`. kairosd runs the CLI only on request and reuses a reading for `max_age_ms` (default 5000, at most 60000). Desktop and CLI roles; no remote access. KAI-191: a desktop may carry `nodes`, the SSH hosts behind (or at) it from `~/.ssh/config` ([M12](m12-remote.md) section 13) |
| Remote | `node.status` (Query) | req | Query | KAI-191 | `remote.schema.json`: one SSH round trip to a cluster node, on request only: reachable, model, OS, disk, its Kairos jobs, and the screens that can be opened (its Screen Sharing, VMs whose VNC port listens on its loopback). The desktop reads it when a node is chosen in the Device box |
| Remote | `node.accounts` (Query) | req | Query | KAI-306 | `remote.schema.json`: one SSH round trip to a cluster node, on request only: `{ node, reachable, note, accounts: NodeAccount[], observed_at }`, each agent CLI's `state` (`signed_in`, `signed_out`, `setup_unfinished`, `not_installed`, `unknown`), `version`, and a plain `reason` when it could not be checked. Optional `provider` asks about one. Never an account, email, token, code or CLI output. Desktop and CLI roles; no remote access, and no request starts a sign-in ([M12](m12-remote.md) section 13) |
| Remote | `node.screen.open` (Action) | req | Action | KAI-191 | `remote.schema.json`: holds an SSH tunnel from a free loopback port on this Mac to a port on the node's loopback and answers `{ url: "vnc://127.0.0.1:<port>", local_port, reused }`; the same node and port reuse the tunnel, which closes after 10 idle minutes. The desktop opens the url through `open_external`, which accepts only that form |
| Capacity | `usage.limits` (Query) | req | Query | KAI-173 | `capacity.schema.json`: each signed-in provider's (Claude, Codex, Kimi, Copilot; Gemini reserved, KAI-203) plan usage: `five_hour`, `daily`, `weekly`, and `monthly` windows, shortest first (`windows` of `{ window, used_percent, resets_at }`, `observed_at`, `stale`, `note`) for the status bar's meters. Read-only; desktop and CLI roles; no remote access. kairosd reads each provider at most once a minute, never sends an expired token, and never extrapolates a reading past a reset (stale with a note instead). |
| Capacity | `models.list` (Query) | req | Query | KAI-242 | `capacity.schema.json`: each installed provider CLI's own model catalog (`models` of `{ model, label, efforts }`, `observed_at`, `stale`), and in `unread` the installed CLIs with no list yet, for the model menus ([M16](m16-sidebar-tracker.md) section 13.1a). Read-only; no prompt is sent, so no tokens are used. Desktop and CLI roles, and a paired device at `observe`. A CLI is asked again when its binary changes or its reading is older than `max_age_ms` (default 30 minutes, floor one minute). |
| Context | `cleaner.run`, `cleaner.decide` (Mutation), `cleaner.report` (Query) | req | Mutation, Query | KAI-295 | `context.schema.json`: the task cleaner (Settings › Harness Configs). `cleaner.run` starts one background pass over every project's open tasks and answers at once; `cleaner.report` answers the last run (`items` are `archived`, with Undo, or `ask`); `cleaner.decide { task_ids, archive }` archives or keeps tasks of that report. Neither mutation has a receipt: a repeat changes nothing. Desktop and CLI roles; no remote access |
| Sessions | `approval.list` (Query), `approval.answer` (Mutation) | req | Query, Mutation | ECX-030 | `approvals.schema.json`: the permission prompts open on live agents' screens, and approving them. Both filter by `agent_ids`, `task_id`, or `project_id`; `approval.answer` needs one of those or `all`, and `risky` (with `agent_ids`) for a destructive command. CLI role only; no remote access. kairosd reads the screens, types under its own writer lease, and answers one outcome per prompt |
| Install | `install.status` (Query), `install.drain` (Mutation) | req | Query, Mutation | KAI-195 | `install.schema.json`: Settings › Updates and its title-bar pill. `install.status` returns the canonical checkout's owed drain (`scripts/install-tier.mjs pending`: last drain receipt, target `origin/main`, the drain-tier commits with their tasks), reused for `max_age_ms` (default 60000), plus whether the `local.kairos.drain` launchd job is running, or still waiting in the heavy queue, behind which jobs, and its expected times (KAI-246). `install.drain { command_id, expected }` is the user's drain approval: it starts `scripts/drain-launch.mjs` only when a drain is owed, none is running, and `expected` is on `origin/main`; otherwise `started: false` with a reason. Desktop and CLI roles; no remote access |
| QChat | `qchat.get` (Query); `qchat.send`, `qchat.stop`, `qchat.clear`, `qchat.tab.create`, `qchat.tab.close`, `qchat.tab.select` (Mutations) | req | Query, Mutation | KAI-130 | `qchat.schema.json`: Focus Queue's QChat. A conversation is `tab:<id>` (a central tab), `project:<project_id>` (that project's Orchestrator, KAI-227), or `task:<KEY>` (that task's orchestrator chat). Every call answers a `QChatState` with the tabs, the settings, and one conversation's newest messages within 192 KiB (`before` pages back). `qchat.get` long-polls: with `revision` and `wait_ms` (at most 8000) it answers when the revision moves or the wait ends. `qchat.send` starts one headless provider turn, or `E_BUSY` while one runs. Desktop and CLI roles only, with no remote access and no events ([M16](m16-sidebar-tracker.md) section 13.1b) |
| State | `attention.set` op `acknowledge` | req | Mutation | 1.9, 4.7 (KAI-094) | [M20](m20-attention.md) section 4; `{ command_id, op, attention_id }` |
| Remote | `remote.status`, `device.list` | req | Query | 4.7 (KAI-094) | [M12](m12-remote.md) section 7.2 |
| Remote | `remote.configure`, `device.pair_begin`, `device.pair_cancel`, `device.update`, `device.revoke` | req | Mutation | 4.7 (KAI-094) | M12 section 7.2 |
| Remote | `remote.whoami` | req | Query (role `remote` only) | 4.7 (KAI-094) | M12 section 7.1 |
| Remote | `remote.state` | evt | Event (`event.push`) | 4.7 (KAI-094) | M12 section 7.2 |
| Files `file.watch`, `file.search`; Context `library.*`, Analytics `report.*` | Master plan M4 table | req | Per section 6.6 | Phase 3 or later | 6.6 |

**Receipt replay** is not a separate endpoint. Every Mutation-class request replays its receipt when retried with the same `command_id` (section 7).

**Rows added by approved amendments.** The master plan M4 table had no way to create a project or task, list a project's tasks, register a repository, or list open host-scoped attention (KAI-027 D4-M4-5, D4-SEAM-8; KAI-028 D5-M16-3). The maintainer approved the rows below on 2026-11-15, as one edit to the master plan M4 table that KAI-021 applies. They are built at the phase shown; before that, tests seed these records through M5 test helpers.

| Group | Type | Class | Roles | Phase | Body owner | Approved as |
|---|---|---|---|---|---|---|
| Identity | `project.create`, `task.create` | Mutation | `desktop`, `cli` (`task.create` also `remote` at `respond`, M12) | 1.3 | M8 | KAI-024 P-1 |
| Identity | `task.list` | Query | `desktop`, `cli`, `hook` | 1.3 | M8 | KAI-024 P-1 |
| Workspaces | `project.add_repository` | Mutation | `desktop`, `cli` | 1.3, 1.7 | M8 (membership), M9 (repository checks, M9 section 7.5) | KAI-022 AM4-02 |
| Identity | `project.setup` (Mutation); `project.discover`, `project.github_check`, `project.validate` (Query); `project.choose_path` (Query, `desktop` only) | as listed | `desktop`, `cli` | 1.3 | M8 (project, prefix, membership; `project-setup.schema.json`) | KAI-110 lane 3: Focus Queue's project wizard |
| State | `attention.list` | Query | `desktop`, `cli` | 1.9 | M20: `{ scope: "host", open: true, cursor, limit }` returns `{ records: AttentionRecord[], next_cursor }`, ordered by `raised_at`, then `attention_id`; Phase 1 accepts only `scope: "host"` with `open: true`, else `E_INVALID_ARGUMENT` | KAI-024 P-7 (KAI-028 AP-D5-5) |

### Authenticated first-use setup bodies

The already-approved `project.create`, `project.add_repository`, and `task.create` rows use the existing Mutation class, desktop/cli roles, no hook-token grants, and normal command/receipt, ready and readonly rules. `task.list` remains its existing Query with unchanged roles and report-token grant. Their concrete bodies live in `setup.schema.json`; no new endpoint or message class is introduced. The pre-freeze minor remains 0.

| Operation | Required body fields | Optional body fields | Success body |
|---|---|---|---|
| `project.create` | `command_id`, nonblank `name` | `settings_scope` (string or null) | Canonical `ProjectView`, `revision`, `receipt` |
| `project.add_repository` | `command_id`, `project_id`, absolute `path` | `integration_ref` | `project_id`, `repository_id`, `created_repository`, `added`, `revision`, `receipt` |
| `task.create` | `command_id`, `project_id`, nonblank `title` | `key` (existing task-key syntax); `summary` (string or null, at most 2,000 characters) and `priority` (`critical`, `high`, `medium`, `low`; default `medium`), KAI-091 additive fields, pending the maintainer's confirmation | Canonical `TaskView` plus its existing `key`, and `receipt` |
| `project.setup` (KAI-110 lane 3, `project-setup.schema.json`) | `command_id`, `draft` (Focus Queue's `ProjectSetupDraft`: `project_id`, `name`, `task_prefix`, folder mode and paths, remote or `create_repository`, purpose answers, `documents`, `create_prd`, `enable_development_process`, `planning_guidelines`) | None | `project_id`, `project_dir`, `repository_id` when a folder repository joined, `receipt`. kairosd writes the folder, a private `gh repo create`, the project files and `development.json` first, then one receipted storage command (project row, `projects.task_prefix`, membership). A refusal is `E_INVALID_ARGUMENT` or `E_GH_*` with Focus Queue's text, `details.code`, and the `details.draft` to retry with under a new `command_id` |
| `project.discover`, `project.github_check`, `project.validate`, `project.choose_path` (KAI-110 lane 3) | `path`; `directory`, `repository`, `create`; `draft`, `scope` (`folder` or `all`); `kind` (`folder` or `documents`), `prompt` | None | The folder's repository, remotes, suggested remote and documents; the GitHub account and repository check; `{ ok: true }` or the refusal `project.setup` would give, writing nothing; the chosen absolute paths, `[]` on cancel (macOS osascript) |
| `task.list` | None | `project_id`, `statuses`, `cursor`, `limit` | Keyed canonical task views in `tasks`, and `next_cursor` |
| `task.update` (State group, `state.schema.json`; KAI-091 additive fields, pending the maintainer's confirmation) | `command_id`, `task_id`, `expected_revision`, and at least one of the optional fields | `title`, `status`, `summary`, `priority`, `pinned`, `order_key` | `{ task: TaskView, receipt }`; stale revision `E_REVISION_CONFLICT` with `details.current_revision`; closed-status rules per [M8](m8-task-agent.md) section 5.1 (`E_TASK_CLOSED`) |
| `agent.update` (State group, `state.schema.json`; KAI-091 Wave 2 lane 10) | `command_id`, `agent_id`, `expected_revision`, and at least one of the optional fields | `title` (at most 80 characters), `description` (at most 200); each nonblank, or `null` to clear; `role` (`orchestrator` or `engineering`) and `role_from`, the orchestrator of the same task that hands the role over (KAI-236) | `{ agent: AgentView, receipt }` with `title`, `description`, `role`, `revision`; stale revision `E_REVISION_CONFLICT` with `details.current_revision`; the same no-op rule as `task.update` ([M8](m8-task-agent.md) section 5.2, agent labels) |
| `agent.activity` (State group, `state.schema.json`; KAI-104) | `command_id`, `agent_id`, `text` | None | `{ agent: AgentView, receipt }`. `text` is trimmed, then one line of 1 to 60 code points (`E_INVALID_ARGUMENT` otherwise), or `null` to clear. No `expected_revision` and no revision bump (an observation, not a label); an unchanged value is a receipted no-op. `AgentView` also gains `cli`, `model`, `effort` (from the launch), `activity`, and `activity_at` (ISO-8601 or null), migration `0011-agent-labels-activity` |

The existing daemon/storage defaults apply: absent task keys are minted by the domain handler, task status starts at backlog, repository integration defaults to `refs/heads/main`, and task-list limit defaults to 100 within the existing maximum of 500. Empty status filters do not add a new limit. Unknown wire fields are ignored before input hashing/execution; malformed known values are not pruned or repaired. The common CommandId and Receipt schemas stay unchanged.

Repository registration receives a caller path, never a trusted repository row. The daemon derives the real Git top level, common directory and its own machine/install identity, performs the existing Git version/non-bare/ref checks, and writes through the existing storage command. Receipt replay/conflict lookup precedes Git validation. No repository edit, offline database setup, compound initialization command, new operation kind or guard bypass is introduced.

The CLI exposes explicit composable project creation, repository registration and task creation commands, reuses `project.list`, and exposes the existing task-list query. Root owns daemon wiring; setup schema and command-handler implementation remain separately reviewable. Setup-specific definition names and aliases preserve the existing public schema slots and canonical identity/workspace view authorities.

### 6.2 Identity group

```ts
type ProjectView = { project_id: Uuid, name: string }
type TaskView    = { task_id: Uuid, project_id: Uuid, title: string,
                     status: string, order_key: string, revision: number }
type AgentView   = { agent_id: Uuid, task_id: Uuid, provider: string,
                     provider_session_id: string | null,   // the provider's conversation identity
                     runtime: Key | null }                 // the current process generation, if any
```

| Type | Request | Response | Errors |
|---|---|---|---|
| `project.list` | `{ cursor: string \| null, limit: number }`, `limit` 1 to `max_list_limit` | `{ projects: ProjectView[], next_cursor: string \| null }` | `E_INVALID_ARGUMENT` |
| `task.get` | `{ task_id: Uuid }` | `{ task: TaskView }` | `E_NOT_FOUND` |
| `agent.get` | `{ agent_id: Uuid }` | `{ agent: AgentView }` | `E_NOT_FOUND` |

- IDs are stable across daemon restarts and never derived from names, paths, or PIDs (master plan M8).
- `provider_session_id` and `runtime` are separate fields, so provider identity never stands in for process identity. A resume changes `runtime.runtime_epoch` and keeps `agent_id` (master plan P1 and M8).
- M8 owns the `status` enum and may add fields, such as lifecycle stage and status source and age, before the 2.3 freeze. `TaskView` fields come from master plan M5's `tasks` row; `title` is a label.
- **Paging.** Every paged list returns rows in ascending ID order (`project_id` here; `(session_id, runtime_epoch)` for `session.list`). IDs are UUIDv7, so the order is creation order. `next_cursor` encodes the last ID returned, and the next page starts strictly after it, so a concurrent insert never repeats a row and appears on a later page or not at all. The cursor is opaque to clients.

### 6.3 Sessions group

The Phase 0 rows in [M1](m1-coordinator.md) section 8 stay valid until outline 1.7. Phase 1 changes `session.create`, adds receipts and the section 7.3 rules to `session.terminate` and `session.resume`, and adds a filter to `session.list`.

| Type | Request | Response | Errors |
|---|---|---|---|
| `session.create` | `Dims & { command_id, task_id, agent_id: Uuid \| null, repository_id?: Uuid, base?: string, provider: string, provider_options: object }` | `Key & { agent_id: Uuid, created: boolean, receipt: Receipt, warnings?: string[] }` (`warnings`: requested options that will not apply, [M8](m8-task-agent.md) section 7.3 rule 2) | Refusals, no receipt: `E_NOT_FOUND`, `E_INVALID_ARGUMENT`, `E_SPAWN_CONFLICT`, `E_WORKSPACE_UNAVAILABLE`, `E_NOT_READY`, `E_HOST_LOST`, `E_IDEMPOTENCY_CONFLICT`, `E_LIMIT_SESSIONS` (KAI-166: the PTY host's `session.list`, plus launches already admitted, fills the working cap, at most [M2](m2-pty-host.md) `max_sessions`; checked before anything is written, and for a placed launch before placement creates its task; `details` `{ used, max, computer }`, where `computer` is this computer's name, and the message says a launch for a cluster node takes a slot here too (KAI-308); a command that already has a receipt or an open operation replays or joins it instead). Outcomes, receipted: `E_SPAWN_FAILED` (a host refusal at its cap after the check carries the host-full remediation). Operation still open after 30 s, no receipt: `E_IN_PROGRESS`. |
| `session.attach` | `Key & { after_seq: number \| null, view_id: string }` | M1 section 8 | M1 section 8, plus `E_CAPABILITY_REQUIRED` |
| `session.list` | `{ task_id?: Uuid, states?: string[], cursor?: string \| null, limit?: number }`; empty means all | `{ sessions: SessionView[], next_cursor: string \| null }` | `E_INVALID_ARGUMENT` |
| `session.terminate` | `Key & { command_id, grace_ms }` | `{ state, receipt: Receipt }` | M1 section 8, plus `E_IDEMPOTENCY_CONFLICT` |
| `session.resume` | `{ command_id, session_id }` | `Key & { receipt: Receipt }` | As `session.create`: M1 section 8's refusals, `E_IDEMPOTENCY_CONFLICT`, and `E_LIMIT_SESSIONS` (KAI-166, no new generation is written) without a receipt; `E_SPAWN_FAILED` receipted; `E_IN_PROGRESS` while still open after 30 s |

- **`session.create`.** `provider` names an adapter in M8's capability manifest, such as `codex` or `generic`. `provider_options` is validated by that adapter's schema, which M8 owns. It never carries a secret value; secrets are references the broker resolves at launch (master plan §2.2). M9 chooses the workspace; the client sends no `cwd`.
- **`agent_id`.** `null` creates a new agent under `task_id`, with a new linked worktree. A non-null `agent_id` is a relaunch of an existing agent ([M9](m9-workspace-git.md) section 3.3): the agent must belong to `task_id` (otherwise `E_INVALID_ARGUMENT`), and must have no session in `created`, `starting`, `running`, or `terminating`, and none `orphaned` while the host still reports a live runtime for its `session_id` (otherwise `E_SPAWN_CONFLICT`). A `created` session counts as live: it is a launch whose workspace is still provisioning, or whose provision stopped in `review` ([M8](m8-task-agent.md) section 6.2 row 1; [M9](m9-workspace-git.md) section 3.3), so a relaunch then would start a duplicate agent. An `orphaned` session with no live runtime is safe to relaunch past, because no process exists. The relaunch reuses the agent's workspace if it is `ready`. A workspace that is `failed`, `missing`, `trashed`, or `purged` gives `E_WORKSPACE_UNAVAILABLE` with remediation, and the user creates a new agent. A relaunch starts a fresh provider conversation. Continuing the provider's conversation is `session.resume`, not `session.create`; a launch that failed before its spawn has no conversation to resume.
- **`repository_id` and `base`** choose where a new agent's worktree is made (M9 section 3.3). If the task's project has one repository, `repository_id` may be omitted. If it has several, `repository_id` is required. If it has none, the request is refused in Phase 1 (KAI-023 HR3, decided A by the maintainer on 2026-11-15). `base` defaults to the repository's `integration_ref` and must resolve to a commit. Each failure is `E_INVALID_ARGUMENT`. On a relaunch, both must be absent or equal the existing workspace's values; anything else is `E_INVALID_ARGUMENT`, because a relaunch never moves an agent to another worktree.
- **When the response returns.** `session.create` and `session.resume` are journaled (`agent.launch` and `session.resume` in [M5](m5-storage.md) section 6.5). Following the maintainer's D4-M5-1 ruling, the receipt commits in the transaction that moves the operation to a terminal phase, so the response carries the real outcome. `applied` returns the success body. `failed` returns `E_SPAWN_FAILED` with `details: { session: Key, remediation, cause: { code } }`; the `failed` session stays visible, and a retry replays that same error. `cause.code` comes from the failed operation's `outcome_json.cause.code` (M5 section 6.5) and is the KSP code of the child that failed: an M9 workspace code such as `E_PATH_OCCUPIED`, `E_SPAWN_FAILED` itself for an exec failure, or `E_HOST_LOST`. A client never parses `remediation` to tell them apart. `resolved` (a human closed a `review`) replays the success body if the resolution adopted the session, and otherwise `E_SPAWN_FAILED` with `details.resolution` from the operation's outcome. `compensated` replays `E_SPAWN_FAILED` with the compensated child's `cause`.
- **Host link lost after the intent.** The operation stays open, and retries get `E_IN_PROGRESS`. When the link returns, [M1](m1-coordinator.md) section 7 rows 13 and 14 decide `applied` or `failed`. If the host is gone (link state `lost`, M1 section 9), no spawned process can have survived it, so the operation ends `failed` with `cause.code: "E_HOST_LOST"` and the receipt commits. The session takes the state M1 section 9 gives every session after a host loss. M5's `agent.launch` handler applies this rule (seam noted to KAI-023). While the operation is still open, the request waits up to 30 s, then returns `E_IN_PROGRESS` (section 7.3 rule 5).
- **`session.terminate`** is not journaled (M5 section 6.5): its receipt commits with the `terminating` state change, and the response returns at that commit. The exit arrives as `terminal.exit` and `session.state`.
- **`session.attach`** is not a mutation and has no receipt. The sequence is [M3](m3-terminal-state.md) section 9.
- **`session.list`** keeps its Phase 0 empty-body form. With no filter it returns every live and retained session, paged by `max_list_limit`.

### 6.4 Terminal group

Bodies are [M1](m1-coordinator.md) section 8's, unchanged. The rules M4 adds:

- `terminal.input`, `terminal.resize`, and `lease.acquire` are P0 traffic (section 8.2). They are never dropped silently; a refusal is always an error or a `terminal.input_ack` with `error`.
- `terminal.ack` follows the client's write callback, exposed by `ClientBinding.onParsed` ([M3](m3-terminal-state.md) section 3).
- These are Stream-class messages. They are fenced by `seq`, `runtime_epoch`, and `lease_gen`, not by `command_id`, so they carry no receipt.
- **Lease lifetime and fencing (KAI-012 decisions, 2026-11-15, confirmed by the maintainer as HR-K22-2; KAI-028 AP-D5-3; to be mirrored in M1 by KAI-010, not yet on its branch at `8b06b65`).**
  1. **The holder** is one (connection, `view_id`) pair. A connection holds at most one lease per session. Holding is never inferred from `lease_gen` alone: `session.attach` returns the current `lease_gen` to every viewer ([M1](m1-coordinator.md) section 8).
  2. **Acquire.** If no live connection holds the lease, `lease.acquire` succeeds without `takeover` and raises `lease_gen`. If the caller already holds it on this connection, the acquire is idempotent: it succeeds with or without `takeover` and returns the current `lease_gen` unchanged. This covers a view re-acquiring after a resync or a `seq` gap on the same connection. If a different holder on a live connection holds it, `takeover: true` is required, otherwise `E_LEASE_HELD` (M1 section 8); a takeover raises `lease_gen`. An acquire succeeds only once the host has applied its `lease_gen` (`lease.set`, [M2](m2-pty-host.md) section 7.5). If `lease.set` fails, because the host refuses it, it times out, or the host link drops, the acquire answers that error and the holder it wrote is removed. The raised `lease_gen` stays, because the generation never goes down, so a holder it displaced is still fenced and acquires again. An acquire that `kairosd` runs after its connection has closed records nothing (KAI-089, 2026-12-03: either case left a holder that no live connection held, and every later acquire without `takeover` got `E_LEASE_HELD` until `kairosd` restarted).
  3. **End.** A lease ends when its holder's KSP connection closes, for any reason. Until the next acquire, no connection holds it, and `kairosd` accepts no input or resize for that session.
  4. **Fence.** `kairosd` forwards `terminal.input` and `terminal.resize` only when both hold: the frame comes from the holder's connection, and it carries the current `lease_gen`. Anything else gets `E_LEASE_FENCED` and is never forwarded. That covers a viewer with the current `lease_gen` that never acquired, a stale `lease_gen`, and any frame after the holder's connection closed. The host enforces the generation again ([M2](m2-pty-host.md) section 7.5).
  5. **Restart.** A `kairosd` restart closes every connection, so every lease ends, and adoption raises `lease_gen` ([M1](m1-coordinator.md) section 7 row 1).
  6. v1 has no `lease.release` request; closing the connection is the release. This fits master plan P12's "short, fenced" lease and M1 section 8's last-acquirer-wins rule. Outline 2.6 adds the audit (master plan P12, "takeover is explicit and audited"): every `takeover: true` acquire that displaces a live holder appends one `session.lease_taken` event to the durable journal, carrying `lease_gen`, `holder`, and `displaced` (`view_id`, role, connection ID). The displaced holder sees it on `event.subscribe` and is fenced with `E_LEASE_FENCED` on its next input. A first acquire, an idempotent re-acquire, and an acquire after the holder's connection closed are not takeovers. A failed audit write is traced as `attention.lease_audit_failed` and does not undo the takeover. KAI-012 adopted these rules for Phases 0 and 1, and the maintainer confirmed them on 2026-11-15 (HR-K22-2).

### 6.5 Events to clients

Every event has a schema in `events.schema.json`.

| Event | Body | Needs capability |
|---|---|---|
| `connection.error` | `Err` | None |
| `daemon.state` | `{ state: "recovering" \| "ready", daemon_epoch: number }` | `event.push` |
| `session.state` | `SessionView` | `event.push` |
| `terminal.input_ack` | M1 section 8 | `terminal.stream` |
| `terminal.resized` | M1 section 8 | `terminal.stream` |
| `terminal.exit` | M1 section 8 | `terminal.stream` |
| `terminal.resync` | M1 section 8 | `terminal.stream` |
| `event` | Section 7.5 | Sent only to an `event.subscribe` subscriber |
| `event.overrun` | `{ subscription_id: string, resume_after: string }` | Same |

### 6.6 Other groups

Each remaining operation is named in the master plan M4 table. M4 fixes its class and the rules below. The owning module document writes the body: Phase 1 rows by their outline item (section 6.1), the rest before the outline 2.3 freeze.

| Group | Operations | Class | Rules M4 imposes | Body owner |
|---|---|---|---|---|
| State | `task.update`, `attention.set` | Mutation | `command_id`; `expected_revision` where the target has a `revision`; one semantic event per mutation | M8, M20 |
| State | `agent.report` `kind: "stage"` or `"completion"` | Mutation | `command_id`; one semantic event | M8 |
| State | `agent.report` `kind: "observation"` | Telemetry | No `command_id`; coalesced; P2 | M8 |
| Files | `file.list`, `file.read`, `file.stat`, `file.search`, `file.diff`, `file.repo_status` | Query | Root scope checked on every path ([M17 files](m17-files.md) section 5) | [M17 files](m17-files.md) (draft: list, read, stat; search and diff Phase 3) |
| Files | `file.save` | Mutation (P0) | `command_id`; `expected_disk_revision` | [M17 files](m17-files.md) section 7 (draft) |
| Development | `development.mutate` | Mutation | `command_id`; effect first (kairosd is the only writer of `development.json`), then the receipt, which carries `development.updated` when the file changed | `development.schema.json` (KAI-110 lane 1) |
| Files | `file.watch` | Stream | Bounded queue, re-snapshot on overrun | M17 (Phase 3) |
| Workspaces | `workspace.create`, `cleanup.execute` | Mutation | `command_id`; operation journal | M9 |
| Workspaces | `workspace.inspect`, `cleanup.preview` | Query | Ownership checks | M9 |
| Workspaces | `placement.resolve` | Mutation | `command_id`; `cwd` or `project_id` (KAI-099); one receipted transaction; 0600 record, no symlinks | M8 section 3.6 |
| Workspaces | `workspace.fetch`, `workspace.push`, `workspace.pr_create`, `workspace.remote_delete`, `repository.configure` | Mutation | `command_id`; operation journal (not `repository.configure`); preflight refusals open no operation | M9 section 7.6 |
| Workspaces | `workspace.pr_view` | Query | Calls `gh`; changes nothing | M9 section 7.6 |
| Context | `data.place`, `data.ensure`, `library.document`, `library.export` | Mutation | `command_id`; scope validation; byte budgets | M6, M7 |
| Context | `context.read` | Query | Scope validation | M6 |
| Analytics | `usage.record` | Telemetry | No `command_id`; idempotent by `(id, revision)`; P3; never fails the caller ([M10](m10-analytics.md) section 7) | M10 |
| Analytics | `usage.query`, `usage.sessions`, `report.get` | Query | — | M10, M11 |
| Analytics | `status.feedback` | Control | Six-field human label; no `command_id` or receipt; desktop/cli only; acknowledgment `{}` after commit; explicit pressure failures; no automatic retry | M10 |
| Analytics | `report.generate` | Mutation | `command_id`; cancelable | M11 |
| Remote | `remote.configure`, `device.pair_begin`, `device.pair_cancel`, `device.update`, `device.revoke` | Mutation | `command_id`; one receipted transaction; desktop and cli only (`remote_access` null). `device.pair_begin`'s code is returned once and never stored | M12 section 7.2 (KAI-094 replaced `device.pair` and `remote.attach`) |
| Remote | `remote.status`, `device.list`, `remote.whoami` | Query | `remote.whoami` is the `remote` role's only own row | M12 sections 7.1 and 7.2 |

## 7. Commands, idempotency, and receipts (P3)

### 7.1 Classes

| Class | Carries | Receipt | Effect on retry |
|---|---|---|---|
| Handshake | `hello` | No | New connection state |
| Query | Read parameters | No | Re-reads; no state changes |
| Control | The reviewed `status.feedback` human label body | No | One acknowledged append; explicit failure; no automatic retry or exactly-once promise |
| Mutation | `command_id`, and `expected_revision` where section 6.6 says | Yes | Replays the receipt; never a second effect |
| Telemetry | Its own idempotency key, such as `(id, revision)` for `usage.record` | No | Deduplicated by that key; may be coalesced or dropped under load, and every drop is counted ([M10](m10-analytics.md) section 7) |
| Stream | `Key`, `seq`, `lease_gen`, or a subscription | No | Fenced by position and lease, per M2 and M3 |

The registry (section 10) records each type's class, or each variant's, so a handler cannot omit `command_id` silently: the schema requires it on every Mutation. Telemetry exists because a receipt per observation or usage event would flood `command_receipts` and defeat M5's coalesced telemetry path ([M5](m5-storage.md) section 5.4). It is never used for a command whose loss a user would notice.

### Acknowledged label append and analytics admission

`Control` is an internal protocol class, not the desktop's control-connection label. It is reserved for the single reviewed `status.feedback` request: Analytics group, no variant, desktop/cli roles, no hook-token grants, no capability, non-core, no event, and object-only request/response schemas without command or receipt fields. It is not a receipt bypass for domain mutations. Registry parity rejects a broadened type, grant, schema, or class assignment.

A label writes only while the daemon is ready. Recovering/stopping returns `E_NOT_READY` before the handler can append. The usual readonly major-version refusal and role checks apply. Existing request and writer limits bound admission; pressure is an explicit error, never sampling, coalescing, or a silent telemetry drop. The adapter returns the literal `{}` only after the append transaction commits; feedback IDs and observation cursors remain internal. A lost response can leave an unknown outcome. The user may submit a new mark explicitly; the client never automatically retries or infers rollback from a disconnect.

Analytics wire request schemas admit object bodies. The transport adapter ignores unknown fields by projecting documented top-level fields, query filter fields, and fixed status-view/completion fields before invoking unchanged strict analytics normalizers. Known values are never coerced, truncated, repaired, or discarded to make them valid. Every `component_detail` entry remains intact for the normalizer's dictionary, byte, and privacy checks. Unknown values never enter analytics, storage, or logs. Direct private calls retain strict raw-input validation. This layer boundary preserves section 4.2's unknown-field semantics and every existing unknown-field conformance assertion.

Malformed envelope/root bodies still fail closed with `E_SCHEMA`. Content-invalid usage records are counted and acknowledged without blocking a launch; query, `usage.sessions`, and feedback content errors retain `E_INVALID_ARGUMENT`. Feedback's six documented fields add no command ID. A supplied unknown command ID or server-owned audit field never creates replay semantics or overrides coordinator metadata. Usage's estimated count is computed from characters; an unknown caller count cannot override it.

### 7.2 `command_id`

- The client creates it: a UUIDv7, canonical lowercase. One logical action has one `command_id` for all of its retries.
- The Phase 0 spike accepts any string of at most 64 characters. From outline 1.2, when `command_receipts` lands, `kairosd` enforces UUIDv7, so the age rule below holds for every Phase 1 command.
- A UUIDv7 carries its creation time. A `command_id` more than 24 hours in the future is `E_INVALID_ARGUMENT`. One older than `command_id_max_age` with no receipt and no open operation is `E_COMMAND_EXPIRED`. Both are refused before any effect.
- **Order on arrival** (section 7.3 rule 4): receipt lookup, then open-operation lookup, then the age check. A retry of a committed command therefore always learns its outcome while the receipt is retained, even after `command_id_max_age`. Because `receipt_retention` exceeds `command_id_max_age`, an expired `command_id` can never run twice.

### 7.3 Receipts and replay

```ts
type Receipt = { command_id: Uuid, type: string, input_hash: string,
                 committed_at: string, replayed: boolean }
```

A receipt stores the whole response: a success body, or an outcome error. A success body carries `receipt`; a receipted error carries it as `details.receipt`.

1. **Commit, non-journaled command.** The state change, its semantic event, and the receipt commit in one SQLite transaction (master plan P3; M5 stores it).
2. **Commit, journaled command** (the maintainer, 2026-11-15, D4-M5-1; [M5](m5-storage.md) section 6.3 rule 4). The intent transaction commits the state rows and the operation in `intended`. Events in that and every other non-terminal transaction carry the `operation_id` and no `command_id`. The receipt commits in the transaction that moves the operation to a terminal phase (`applied`, `failed`, `compensated`, or `resolved`), together with that phase's outcome and its event, which carries the `command_id`. The response is sent after that commit, so it carries the real outcome.
3. **Hash.** `input_hash` is the lowercase hex SHA-256 of the request body without `command_id`, serialized by RFC 8785 (JSON Canonicalization Scheme).
4. **Lookup on arrival.** In this order, before any other check that could change state:
   1. A receipt with this `command_id` and the same `type` and `input_hash` is replayed: the stored response, with `replayed: true`. Nothing else runs.
   2. A receipt or an open operation with this `command_id` but a different `type` or `input_hash` is `E_IDEMPOTENCY_CONFLICT`, with `details: { committed_at }` or `details: { operation_id }`. Nothing runs. This needs the intent transaction to keep the command's `type` and `input_hash` with its operation; M5 holds them (seam noted to KAI-023).
   3. An open operation with this `command_id` is waited on (rule 5). Nothing new starts.
   4. Otherwise the age check of section 7.2 runs, then the command.
5. **In progress.** A request, the original or a retry, waits at most 30 s `[Proposed]` for its operation to reach a terminal phase, then replays the receipt. The wait happens in `kairosd`'s asynchronous request handler, which waits on that operation's terminal commit. The database writer never waits: for a journaled command still in flight, its `command` call returns at once with the result `{ pending: { operation_id, phase } }`, for the original request and for a matching retry ([M5](m5-storage.md) sections 5.2 and 6.3 rule 4). Other writes continue. The handler then awaits the terminal-phase commit and reads the receipt, or answers `E_IN_PROGRESS` with that `operation_id` and the current `phase`. `pending` is a worker result, not an error, so it has no KSP code of its own. If the operation is still open, the response is `E_IN_PROGRESS` (retryable) with `details: { operation_id, phase }`, and the client asks again with the same `command_id`, no sooner than 1 s later. `phase: "review"` means recovery stopped for a human ([M5](m5-storage.md) section 6.4); the request keeps returning `E_IN_PROGRESS` until the operation is `resolved`, and the client shows the attention record instead of retrying in a loop.
6. **Concurrent duplicates, non-journaled command.** Requests with one `command_id` are serialized. A duplicate waits for the first, then follows rule 4.
7. **No receipt for refusals.** A request refused before its first commit (`E_SCHEMA`, `E_NOT_FOUND`, `E_NOT_READY`, `E_REVISION_CONFLICT`, `E_SPAWN_CONFLICT`, and the like) writes nothing. A retry is evaluated afresh; that is safe because nothing happened.
8. **External effects and restart.** Process spawns and Git actions cannot join a transaction (master plan §2.1 rule 4). The operation journal carries them. After a `kairosd` crash, startup recovery takes each open operation to a terminal phase or to `review` ([M5](m5-storage.md) section 6.4). No recovery path sends `pty.spawn`: a launch killed after its intent and before its spawn ends `failed`, with the session `failed` and remediation ([M1](m1-coordinator.md) section 7 row 14). The receipt commits then, and a retry replays `E_SPAWN_FAILED`. A retry never repeats an effect.
9. **No automatic replay.** `kairosd` never re-sends or re-runs a command on its own (master plan §1.2).

**Revisions.** A mutation with `expected_revision` that does not match returns `E_REVISION_CONFLICT` with `details: { current_revision }`. The client re-reads and decides; it never retries blindly with the same body.

### 7.4 Where receipts live by phase

| Phase | Store | Covers |
|---|---|---|
| 0 | `spike-sessions.json` receipts map ([M1](m1-coordinator.md) section 2) | `session.create`, `session.terminate`, `session.resume` |
| 1 (from outline 1.2) | `command_receipts` (M5) | Every Phase 1 Mutation, including the CLI's at 1.10 |
| 2 (outline 2.1) | Same | Every Mutation in every group, with fault-injection hardening |

### 7.5 Durable event cursor

Every mutation appends its semantic events in its transactions (section 7.3 rules 1 and 2). `event.subscribe` delivers them in commit order.

- Request `{ after: string | null, types: string[] | null }`. Response `{ subscription_id: string, cursor: string }`. `after: null` starts at the head.
- Event `event`: `{ subscription_id, cursor, type, aggregate_type: string, aggregate_id: Uuid, occurred_at, schema_version: number, payload: object }`. The `payload` schema belongs to the event type's owning module.
- **Which entity an event names.** `aggregate_type` and `aggregate_id` are the M5 `events` columns of the same names ([M5](m5-storage.md) section 4.2). Together they name the one row whose state the event changed, so a client re-reads that row and needs no per-type lookup map. `aggregate_type` is the entity's table kind: `project`, `task`, `agent`, `session`, `workspace`, `attention`, and later kinds as their owners add them. Each owning module's event-type table states the `aggregate_type` for each event type it defines; a type has exactly one. An event about a host-scoped record with no task still names that record itself.
- Cursors are opaque strings. A client stores the last one it processed and resumes after it.
- **Subscribe before you read.** A client that builds its view from a state read plus later events always sends `event.subscribe` first and reads only after the subscribe response arrives, both at first load and after any loss. A read taken first could miss every event committed before the subscription began.
- A cursor older than retained events returns `E_CURSOR_EXPIRED`. The client first subscribes again with `after: null`, which returns the head `cursor`, and only then takes a fresh state read. Nothing committed between the two is lost. An event may repeat a change the read already shows, so the client treats each `event` as a signal to re-read its `aggregate_id`, never as a delta to apply blindly.
- A subscriber more than `event_queue_max` events behind gets `event.overrun` and its subscription ends. It resubscribes from `resume_after`. Nothing is skipped silently.

Outline 1.9 builds the minimal path for attention; outline 2.1 hardens it.

## 8. Limits and flow control

### 8.1 Limits

`limits` in the hello response carries every row marked "Sent". The rest bind `kairosd` only.

| Limit | Value | Sent | Reason |
|---|---|---|---|
| `max_control_body` | 262,144 B | Yes | Same as `pty/v1` ([M2](m2-pty-host.md) section 4.4) |
| `max_binary_body` | 262,180 B | Yes | 256 KiB payload plus the 36-byte header |
| `max_input_payload` | 65,536 B | Yes | The host's `input` limit (section 4.3) |
| `client_window` | 2,097,152 B per view | Yes | [M1](m1-coordinator.md) section 8 |
| `max_requests_in_flight` | 32 per connection | Yes | Same as `pty/v1` |
| `max_connections` | 64 | No | Desktop, CLI, and short-lived hooks for 30 sessions, with headroom. Kept at 64 by KAI-178: a session holds no connection of its own, and a Mac running 64 agents had logged no refusal. Not measured with more agents, where a burst of hooks could reach it; `ksp.connection.refused` in the log would show that |
| `hello_timeout_ms` | 2,000 | No | Same as `pty/v1` |
| `socket_send_budget` | 262,144 B per connection | No | Same as `pty/v1`; a snapshot chunk never blocks control frames |
| `control_reserve` | 262,144 B per connection | No | Same as `pty/v1`; reserved for P0 and control |
| `max_subscriptions` | 64 per connection | Yes | One per session view plus events |
| `event_queue_max` | 1,024 events per subscription | No | Bounded P2 queue |
| `max_list_limit` | 500 | Yes | Keeps a page inside `max_control_body` |
| `command_id_max_age` | 7 days | No | Section 7.2 |
| `receipt_retention` | 30 days (target); not enforced in the MVP, so receipts are kept (decision D1, [M5](m5-storage.md) section 6.6) | No | Longer than `command_id_max_age` |
| In-progress wait | 30 s | No | Section 7.3 rule 5; the same value as [M5](m5-storage.md) section 5.5 |

Over `max_connections`, `kairosd` sends `connection.error` with `E_LIMIT_CONNECTIONS` and closes.

### 8.2 Priority classes

The master plan M4 Eventing table, applied to KSP traffic.

| Class | KSP traffic | Rule |
|---|---|---|
| P0 | `terminal.input`, `terminal.resize`, `lease.acquire`, `session.terminate`, later `file.save` and approvals | Sent from `control_reserve`. Never dropped silently; refused only with an error. |
| P1 | `output` for focused views, `session.state` | Sent first in the stream scheduler. The master plan's "coalesce superseded" applies to `session.state` (and, later, file updates): a newer state for one session replaces an unsent older one. Byte streams cannot be superseded, so a terminal view that falls behind re-snapshots instead. |
| P2 | `output` for background views, `event`, `agent.report` observations | Bounded by `client_window` and `event_queue_max`. Overflow gives `terminal.resync` or `event.overrun`, then a snapshot. |
| P3 | `usage.record`; later metrics and thumbnails | Sampled, delayed, or dropped, with a drop counter |

A slow client never stalls an agent or another client ([M2](m2-pty-host.md) rule F3, [M3](m3-terminal-state.md) section 9).

## 9. Errors

KSP returns the [M2](m2-pty-host.md) section 12 codes and the [M1](m1-coordinator.md) section 8 codes, with their `retryable` values. Section 9.1 adds M4's own codes. Section 9.2 names the codes other module documents return over KSP, so this section is the one table with every KSP code and its `retryable` value (KAI-027 D4-SEAM-6).

`retryable` is a plain boolean, set per occurrence. "Yes" means the same request may succeed later unchanged; for a Mutation, retry with the same `command_id`. "No" means the client must change something or ask a human first.

### 9.1 M4 codes

| Code | Retryable | Meaning |
|---|---|---|
| `E_HELLO_TIMEOUT` | Yes | No `hello` within `hello_timeout_ms`. Connection closes. |
| `E_ROLE_FORBIDDEN` | No | The role may not send this type or variant, or `remote` or an unknown role on the local endpoint, or the `hello` role does not fit its token (section 5.1) |
| `E_RUNTIME_TOKEN` | No | On a `hook` connection: the token kind does not allow this operation, the body names another session or epoch, or the runtime's tokens were revoked after `hello` (section 5.2). The connection stays; nothing is written; no detail says which check failed |
| `E_CAPABILITY_REQUIRED` | No | The request needs a capability this connection did not accept; `details.capability` names it |
| `E_NOT_FOUND` | No | No project, task, agent, workspace, or repository with that ID |
| `E_IDEMPOTENCY_CONFLICT` | No | `command_id` reused with a different body or type |
| `E_IN_PROGRESS` | Yes | The command's journaled operation is still open after the 30 s wait; `details: { operation_id, phase }`. Ask again with the same `command_id` (section 7.3 rule 5). Other module documents cite this name. |
| `E_COMMAND_EXPIRED` | No | `command_id` older than `command_id_max_age`, with no receipt and no open operation; nothing ran for this request |
| `E_REVISION_CONFLICT` | No | `expected_revision` is stale; `details.current_revision`; re-read first |
| `E_CURSOR_EXPIRED` | No | The event cursor left retention; resubscribe, then read state (section 7.5) |
| `E_LIMIT_CONNECTIONS` | Yes | At `max_connections`. Connection closes. |
| `E_BUSY` | Yes | Storage is momentarily saturated (M5 `S_BUSY` or `S_QUEUE_FULL`); nothing committed |
| `E_DISK_FULL` | No | Storage is full (M5 `S_FULL`); nothing committed; `details` names the volume. Retry after space is freed. |
| `E_STORAGE` | No | Storage I/O failure, corruption, or a failed startup assertion (M5 `S_IO`, `S_CORRUPT`, `S_ASSERT`, `S_SCHEMA`); nothing committed; `kairosd` reports it in its recovery summary |

**Lease codes.** `E_LEASE_HELD` (M1, retryable Yes) answers `lease.acquire` without `takeover` while a different holder on a live connection holds the lease; the holder's own re-acquire never gets it (section 6.4 rule 2). `details.holder` is `"kairosd"` while `kairosd` itself types a message or prompt; that hold ends by itself after the Enter, so a client waits instead of taking over (KAI-240, [M15](m15-agent-panes.md) section 5.3). `E_LEASE_FENCED` (M2, retryable No) answers `terminal.input` (in `terminal.input_ack`) and `terminal.resize` from anyone but the holder's connection, or with anything but the current `lease_gen`. `kairosd` returns it before forwarding, and the host also returns it for a stale generation. The client acquires before writing again (section 6.4).

**`E_HOST_LOST` retryable.** `E_HOST_LOST` is retryable, except when `details.host_error` is `E_AUTH`; then it is not, because a token mismatch between kairosd and a running host does not clear on retry ([M1](m1-coordinator.md) section 8).

**Host-link codes that never reach a client.** `E_FENCED` and the host's `E_AUTH` concern `kairosd`'s own link. `kairosd` reports them as `E_HOST_LOST`, with the host's code in `details.host_error`; after the host's `E_AUTH`, `retryable` is false (M1 section 8). `E_UNKNOWN_TYPE` and `E_SCHEMA` from the host are `kairosd` bugs, reported as `E_INTERNAL`.

**M5 result codes.** [M5](m5-storage.md) section 5.3 codes never cross KSP by name. A journaled command in flight is M5's `pending` result, which section 7.3 rule 5 turns into a wait and then a replay or `E_IN_PROGRESS`. They map as follows: `S_CONFLICT` to `E_IDEMPOTENCY_CONFLICT`; `S_REVISION` to `E_REVISION_CONFLICT`; `S_OPERATION_OPEN` to `E_OPERATION_OPEN`; `S_BUSY` and `S_QUEUE_FULL` to `E_BUSY`; `S_FULL` to `E_DISK_FULL`; `S_IO`, `S_CORRUPT`, `S_ASSERT`, and `S_SCHEMA` to `E_STORAGE`. `S_CONSTRAINT` is reported as `E_INTERNAL` unless the owning handler maps it first. For example, M9 maps a `workspace_assignments` key race to `created: false` or `E_WORKSPACE_CONFLICT` ([M9](m9-workspace-git.md) section 7.1). An unmapped constraint failure after validation passed is a `kairosd` bug.

### 9.2 Codes owned by other module documents

The owning document defines when each is returned. M4 fixes the name and `retryable`.

| Code | Retryable | Owner | Meaning |
|---|---|---|---|
| `E_OPERATION_OPEN` | Yes | M5, M9 | Another open operation holds the resource; retry after it ends |
| `E_WORKSPACE_CONFLICT` | No | M9 | The agent already has a workspace with different parameters |
| `E_SPAWN_CONFLICT` | No | M8, M9 | A relaunch's agent still has a live session: `created`, `starting`, `running`, or `terminating`, or `orphaned` with a live runtime (section 6.3). Remediation: wait for that session to end or terminate it, then relaunch; to resume its conversation, use `session.resume` |
| `E_WORKSPACE_UNAVAILABLE` | No | M9 | A relaunched agent's workspace is `failed`, `missing`, `trashed`, or `purged`; create a new agent |
| `E_PATH_OCCUPIED` | No | M9 | The worktree path exists and is not Kairos's |
| `E_BRANCH_EXISTS` | No | M9 | The branch name is taken |
| `E_GIT_LOCKED` | Yes | M9 | A Git lock was still held after the 5 s backoff |
| `E_GIT_FAILED` | No | M9 | Git returned an error; `details` holds the class and redacted stderr |
| `E_GIT_UNSUPPORTED` | No | M9 | Git is missing or too old |
| `E_REPO_UNSUPPORTED` | No | M9 | The repository kind is not supported in Phase 1, such as a bare repository |
| `E_OWNERSHIP` | No | M9 | An ownership check O1 to O6 failed; nothing changed |
| `E_PLAN_UNKNOWN`, `E_PLAN_EXPIRED`, `E_PLAN_MISMATCH` | No | M9 | The cleanup plan is unknown, expired, or changed; preview again |
| `E_REF_PROTECTED` | No | M9 | A push or remote delete named a branch Kairos never touches: not `kairos/...`, the integration ref, or a protected name |
| `E_PUSH_REJECTED` | No | M9 | The remote refused the push (a non-fast-forward); Kairos never forces it |
| `E_LEASE_MISMATCH` | No | M9 | The remote branch is not at the expected commit; nothing was deleted |
| `E_NOT_INTEGRATED` | No | M9 | The branch head is not integrated into the integration ref; it is kept |
| `E_REMOTE_DELETE_OFF` | No | M9 | The repository has not opted in to remote branch deletion (HR1: C) |
| `E_GH_MISSING`, `E_GH_AUTH`, `E_GH_FAILED` | No | M9 | `gh` is not installed, is not logged in, or exited non-zero; `details.stderr` is redacted |
| `E_TASK_CLOSED` | No | M8 | The task is `resolved` or `cancelled` |
| `E_STAGE_EVIDENCE` | No | M8 | A stage report lacks its required artifact |
| `E_UNKNOWN_SCOPE`, `E_UNKNOWN_TARGET` | No | M6 | `context.read` names no such scope or target |
| `E_IO` | No | M6 | A context file could not be written; nothing acknowledged |
| `E_PATH_TRAVERSAL` | No | M17 | A Files path is absolute, holds `..`, a backslash, or NUL, or names `.git` ([M17 files](m17-files.md) section 5) |
| `E_PATH_SYMLINK` | No | M17 | A Files path passes a symlink that resolves outside the root, into `.git`, or nowhere |
| `E_READ_ONLY` | No | M17 | `file.save` on a read-only root (the repository) or a file that opens read-only (not UTF-8, or over 16 MiB) |
| `E_REFUSED` | No | M8 (KAI-110) | A development-process edit the process rules refuse: `details.code` is a `DevelopmentErrorCode` (`out_of_order_acceptance`, `unknown_module`, `unknown_step`, `missing_artifact`, `dependency_cycle`, `malformed_file`, `process_off`; KAI-110 lane 2 adds `steward_off`, `missing_file`, `missing_draft`, `changed_on_disk`, `generator_failed` for the steward and agent contracts) and the message is Focus Queue's text |
| `E_REMOTE_OFF` | No | M12 | Remote access is off |
| `E_TAILSCALE_UNAVAILABLE` | No | M12 | A remote setup check fails; `details.check` names it |
| `E_PORT_IN_USE` | No | M12 | The remote HTTPS port is published by another app |
| `E_PAIRING_INVALID`, `E_PAIRING_EXPIRED` | No | M12 | A pairing code, challenge, or signature is wrong, or the code expired, was used, or was burned |
| `E_DEVICE_REVOKED` | No | M12 | The device was revoked; `connection.error`, then close |
| `E_ACCESS_LEVEL` | No | M12 | The device's access level is below the row's `remote_access`; the connection stays |

**Aliases retired.** M8's `E_REVISION` is `E_REVISION_CONFLICT`. A bad runtime token at `hello` is `E_AUTH`, which closes the connection; a refused request on a bound `hook` connection is `E_RUNTIME_TOKEN`, which does not (KAI-027 D4-M8-8, settled with HR-D4-1).

## 10. Schema files

`packages/ksp` is planned in master plan §6 as "protocol schemas, framing, validation (M4)". This section defines the KSP part. The `pty/v1` part belongs to M2 and KAI-019.

```text
packages/ksp/
  schema/
    pty/v1/                    # M2 host link (KAI-019); not owned here
    ksp/v1/
      README.md                # dialect, keyword subset, versioning rules
      CHANGELOG.md             # every pre-freeze change: date, reason, outline item
      messages.json            # registry: one row per type
      common.schema.json       # Uuid, Key, Dims, Exit, Err, Receipt, KspLimits, HostLink, SessionView
      envelope.schema.json     # same rules as pty/v1's envelope
      identity.schema.json     # hello, project.list, task.get, agent.get
      sessions.schema.json     # session.*
      terminal.schema.json     # terminal.*, lease.acquire
      events.schema.json       # section 6.5 events
      state.schema.json        # from outline 1.9
      fixtures/
        valid/<type>.<n>.json
        invalid/<type>.<n>.json   # each names its expected error code and JSON Pointer
  src/                         # one frame codec and one validator for both protocols
```

**Registry row.** `{ type, variant, kind, class, roles, since_minor, capability, request, response, event }`, where the last three are `$ref`s into the group files. `variant` is null or `{ field, value }` (section 5.2); a type with variants has one row per variant, and each row's class and roles apply to bodies whose `field` equals `value`. Role checks, class checks, and minor gating read this file, so code cannot disagree with it.

**Dialect.** JSON Schema 2020-12 with a closed keyword subset. This list is normative; the validator refuses to load a schema that uses any keyword not on it, so an unsupported rule can never pass silently.

| Purpose | Keywords |
|---|---|
| Identity and reuse | `$schema`, `$id`, `$defs`, `$ref`, `$comment`, `title`, `description` |
| Shape | `type`, `properties`, `required`, `additionalProperties`, `propertyNames`, `items`, `minItems`, `maxItems` |
| Values | `enum`, `const`, `minimum`, `maximum`, `minLength`, `maxLength`, `pattern` |
| Combination | `allOf`, `anyOf`, `oneOf` |

`pattern` uses the ECMAScript regular-expression dialect with the `u` (Unicode) flag and no other flags, as the shared validator compiles it. `$ref` resolves only within `ksp/v1/`. `additionalProperties` is never `false` on a message body, because unknown fields are ignored (section 4.2). KSP and `pty/v1` share one validator. (Evidence: KAI-019's branch, tip `b684174`, `packages/ksp/src/pty/schema.ts`, enforces exactly these 25 keywords; it is not on `main`. If it merges with a different list, this table wins for KSP and the difference is a finding.)

**Types.** TypeScript types for every registry row are generated from, or tested against, the schemas. A test fails when a type and its schema disagree, or when a registry row lacks either.

**Versions.** `v1/` holds every v1 minor. A field added in a minor carries `"$comment": "since 1.N"`. A new major gets a `v2/` directory beside `v1/`, and `kairosd` keeps serving the compatibility core from `v1/`.

**Envelope equivalence.** `ksp/v1/envelope.schema.json` and `pty/v1/envelope.schema.json` must accept and reject the same fixtures. A test runs both over the shared envelope fixtures.

## 11. Failure behavior

| Failure | Behavior | Evidence required |
|---|---|---|
| Malformed frame | `E_FRAME`, close; sessions and commands unaffected | M4-C1 |
| Body fails its schema | `E_SCHEMA` with pointer; no state change | M4-C2 |
| Major mismatch | `readonly`; every mutation refused with guidance; core reads work | M4-C4 |
| `kairosd` recovering | Reads work once their storage is available; mutations, acknowledged label appends and `session.attach` get `E_NOT_READY` (retryable) | M4-C4 |
| Client disconnects before the response | The command completes; a retry replays its receipt | M4-C6 |
| `kairosd` crashes mid-command | Each transaction committed fully or not at all. A non-journaled command replays or runs once on retry. A journaled one is taken by startup recovery to a terminal phase or `review`; its receipt commits then, and a retry replays it or gets `E_IN_PROGRESS`. Recovery never sends `pty.spawn`. | M4-C6, M4-C8 |
| A journaled command outlasts 30 s, or stops in `review` | `E_IN_PROGRESS` with the phase; the client asks again; a `review` raises attention | M4-C6 |
| Two clients send one `command_id` | Serialized; one effect; both get the same body | M4-C6 |
| Same `command_id`, different body | `E_IDEMPOTENCY_CONFLICT`; no effect | M4-C7 |
| Slow client | `terminal.resync` or `event.overrun`, then a snapshot; agents unaffected | M4-C9, M2-C12 |
| Request or connection flood | `E_TOO_MANY_REQUESTS`, `E_LIMIT_CONNECTIONS`; P0 traffic of other connections continues | M4-C9 |

### 11.1 Debug logs

`kairosd` logs KSP events as `ksp.<noun>.<verb>`, each with the connection ID, role, and, where present, `command_id`, `operation_id`, and session `Key`. Logs are bounded and rotated as M1's are.

| Event | When | Fields beyond the common ones |
|---|---|---|
| `ksp.connection.opened`, `ksp.connection.closed` | Hello accepted; close for any reason | Client name and version, protocol, accepted capabilities; close code |
| `ksp.auth.failed` | `E_AUTH` | None; never which part failed |
| `ksp.auth.runtime_token_refused` | `E_RUNTIME_TOKEN` | Type, token kind, which check failed (logs only, never the response); never the token |
| `ksp.request.refused` | Any `E_ROLE_FORBIDDEN`, `E_CAPABILITY_REQUIRED`, `E_PROTOCOL_MAJOR`, `E_SCHEMA` | Type, code, JSON Pointer |
| `ksp.command.committed`, `ksp.command.replayed` | Receipt written; receipt replayed | Type, `input_hash`, outcome code |
| `ksp.command.in_progress` | `E_IN_PROGRESS` returned | Phase |
| `ksp.stream.resync` | `terminal.resync` or `event.overrun` sent | Lost range |

**Redaction.** No log, trace, or error `details` ever holds the `hello` token, a hook or report token, a request or event body, terminal bytes, or `provider_options` values. Request types, codes, IDs, and sizes are logged; bodies are not (the same rule as M2 section 3's host logging).

## 12. Success criteria

Criteria run in `conformance/ksp/` (suite ID `ksp-protocol`) and `packages/ksp/test/` on macOS, through the local CI script on Mac16,8. Timing criteria also need a passing quiet-state check. Every row repeats at `Phase P` with its OS's endpoint. "Serves" names the outline item or gate each row proves.

| ID | Criterion | Measurement | Pass threshold | Serves |
|---|---|---|---|---|
| M4-C1 | Frames round-trip and fail closed | Encode then decode every valid frame fixture (both frame types, all three KSP `bin_type`s, boundary sizes 0 and max); feed one invalid fixture per section 4.4 frame row | 100% of valid fixtures byte-identical after round trip; 100% of invalid fixtures give `E_FRAME` and a close; at least 12 invalid fixtures | 1.1 gate: framing; B9 length-prefixed and binary frames |
| M4-C2 | Every message is schema-validated at runtime | For every Phase 1 registry row: at least 1 valid and 2 invalid fixtures, sent client to daemon and daemon to client | 100% of valid fixtures accepted and re-encoded equal under RFC 8785; 100% of invalid ones give `E_SCHEMA` with the fixture's pointer; with the validator disabled, the invalid-fixture test fails | 1.1 gate: schema-validated round trip; B9 runtime validation |
| M4-C3 | Schemas, registry, and types agree | Parity test over `messages.json`, the schema files, and the TypeScript types | Zero rows missing a schema or type; zero unknown keywords; deleting any one schema makes the test fail | 1.1 gate: versioned schema files in the repo |
| M4-C4 | Major mismatch refuses mutation | Clients at majors 0 and 2, each with a v2-shaped `hello` (unknown role string, extra fields), send every Mutation and Stream type in the registry, one binary frame of each client-to-daemon `bin_type`, then every core read | 100% of hellos reach `readonly` (none gets `E_SCHEMA`); 100% of mutations refused with `E_PROTOCOL_MAJOR`, a non-empty `guidance`, and the correct `action`; 100% of binary frames close with `E_PROTOCOL_MAJOR`; 100% of core reads succeed; database row counts, event count, and host spawn count unchanged | 1.1 gate: major mismatch refuses mutation with upgrade guidance; refines M1-C16 |
| M4-C5 | Capabilities negotiate | Clients send known, unknown, and empty capability sets, 50 trials each; a hook-role client attached during a 30-session flood | Accepted set equals the intersection in 100% of trials; zero terminal frames reach a connection without `terminal.stream`; effective minor equals the lower minor | 1.1 gate: capability negotiation |
| M4-C6 | Retried commands never duplicate effects | 1,000 retried commands spread over `session.create`, `session.terminate`, and `session.resume`, with one fault per command: drop after send; drop before the response; `kairosd` kill after the intent commit and before `pty.spawn`; kill after `pty.spawn` and before the terminal-phase commit; kill after that commit and before the response; two concurrent sends. Side-effect counters count PTY spawns and terminations per `command_id`. | 0 `command_id`s with more than 1 effect. Kill before spawn: 0 spawns, the session `failed` with remediation, and the retry replays `E_SPAWN_FAILED` (M1 section 7 row 14). Kill after spawn: exactly 1 spawn, the operation `applied` (row 13), and the retry replays success. Every other fault: exactly 1 effect. Two concurrent sends: the duplicate waits (section 7.3 rule 5) and both get the same response, the duplicate with `replayed: true`. Every replay equals the original response except `replayed: true`. A retry before the terminal phase waits up to 30 s and gets the replay if the operation reaches its terminal phase in time, and `E_IN_PROGRESS` only if it is still open after 30 s. A retry never starts a second operation. | 1.10 gate: retried commands replay receipts, never duplicate effects; refines M1-C12 |
| M4-C7 | Reused and expired IDs never act | 200 requests reusing a committed `command_id` with a changed body or type; 100 with an expired `command_id` and no receipt; 100 with an expired `command_id` whose receipt exists | 100% of the first 300 get `E_IDEMPOTENCY_CONFLICT` or `E_COMMAND_EXPIRED` with zero effects; 100% of the last 100 replay their receipt | 1.10 gate |
| M4-C8 | A commit is all or nothing | `kairosd` killed at each injection point between state write, event append, receipt write, and journal write, 100 kills per point | After restart, zero commands with some but not all of state, event, and receipt; every killed command either replays or runs exactly once on retry | 1.10 gate; master plan P3 and §5.2 Persistence row |
| M4-C9 | Bounds hold | 33 concurrent requests on one connection; a frame 1 byte over each body limit; an `input` payload of 65,537 B; 65 connections; one client that stops reading during a 30-session flood | `E_TOO_MANY_REQUESTS`, `E_FRAME`, `E_LIMIT_CONNECTIONS` each in 100% of 50 trials; the stalled client gets `terminal.resync`; on another connection, the span from the client writing an `input` frame to the client receiving its `terminal.input_ack`, timed on the client's monotonic clock, is at or under 50 ms at p95 over n = 1,000 | 1.1; master plan M4 bounded frames, queues, and concurrency |
| M4-C10 | Every error is real | Trace table over section 9.1, the M1 section 8 codes, and the M2 codes KSP relays; section 9.2 codes are traced to their owning module's criteria | 100% of section 9.1, M1, and relayed M2 codes produced by at least one named M4 test, with `retryable` equal to the table; 100% of section 9.2 codes named by at least one owning-module criterion | 1.1, 1.10 |
| M4-C11 | Identity is stable | Seed 3 projects, 10 tasks, and their repositories through M5 test helpers (the creation endpoints of section 6.1, approved as P-1 and AM4-02, arrive at outline 1.3); launch 10 agents with `session.create`; read them; restart `kairosd`; read again; resume one agent | IDs equal before and after restart in 100% of reads; after resume, `agent_id` is unchanged and `runtime.runtime_epoch` rose by 1; `provider_session_id` never equals a `session_id` | 1.1 identity group; B4 (refined by M8) |
| M4-C12 | Unknown fields are ignored | Add 3 random unknown fields at random depths to every valid fixture | 100% accepted with the same effect and response as the original | 1.1; master plan M4 "unknown fields are ignored" |
| M4-C13 | The handshake fits the reconnect budget | `hello` round trip from connect to response, n = 300, with 30 live sessions | p95 at or under 20 ms | Master plan §5.2 Reconnect row (shares the 1 s budget with M3-C13) |
| M4-C14 | Event subscribers resume without loss | A writer commits 10,000 mutations while a subscriber reads; the subscriber disconnects 20 times and `kairosd` restarts 5 times at random points; the subscriber resumes from its last cursor each time. Separately, 20 resumes from an expired cursor and 20 subscribers held past `event_queue_max`. | Received sequence equals the committed sequence: 0 skipped, 0 reordered; duplicates only for the event in flight at a disconnect; 100% of expired cursors get `E_CURSOR_EXPIRED`; 100% of held subscribers get `event.overrun` and then resume with 0 skipped | 1.9 attention path (minimal); master plan P3 durable cursors |
| M4-C15 | A lease is held by one connection, ends with it, and is fenced | 100 trials each. (a) View A acquires and sends input; A's connection drops with frames in flight; view B acquires with `takeover: false`. (b) B acquires while A is connected, with `takeover: false` and then `true`. (c) A re-acquires on its own live connection, 50 trials with `takeover: false` and 50 with `true`. (d) Viewer C attaches, never acquires, and sends input and resize with the current `lease_gen`. (e) After A's connection closes and before any acquire, a second connection of A's client sends input with A's last `lease_gen`. | (a) B acquires with no `E_LEASE_HELD` and a higher `lease_gen`, and 0 bytes from A reach the PTY after B's acquire. (b) `takeover: false` gets `E_LEASE_HELD`; `true` succeeds with a higher `lease_gen`. (c) 100% succeed with `lease_gen` unchanged. (d) and (e) 100% get `E_LEASE_FENCED`, and 0 bytes reach the PTY. | Outline 1.10; master plan M3 writer fencing; M15 section 5.4 |
| M4-C16 | Runtime tokens bind `hook` connections | For a Codex runtime and a generic-adapter runtime, 100 trials of each case. At `hello`: each valid hook and report token reaches `active`; a revoked token, or one from an ended runtime, gets `E_AUTH` and closes; `ksp.token` with role `hook`, and a runtime token with role `cli`, get `E_ROLE_FORBIDDEN` and close; after a `kairosd` restart, an adopted runtime's two tokens both reach `active`. On a bound connection: a hook token sending `stage`; a Codex report token sending `observation`; a body naming another session or epoch; any request after its runtime's tokens are revoked | 100% of the `hello` cases give the stated result. 100% of the bound cases get `E_RUNTIME_TOKEN` with the connection still open and 0 rows or events written; the generic adapter's report-token `observation` is accepted in 100%. The tokens appear in 0 log lines, error `details`, or events | Outline 1.6; master plan P1 "registration from unrelated panes is refused"; HR-D4-1 |

### 12.1 Master plan gate map

| §1.1 B9 clause, P3 clause, or outline gate | Section | Criterion |
|---|---|---|
| B9: length-prefixed frames | 4.1 | M4-C1 |
| B9: JSON control envelopes with runtime schema validation | 4.2, 4.4 | M4-C2 |
| B9: binary terminal frames | 4.3 | M4-C1 |
| B9: versioned handshake with capability negotiation | 5 | M4-C5 |
| B9: versioned schema files in the repo | 10 | M4-C3 |
| B9: major mismatch refuses mutation with upgrade guidance | 5.4 | M4-C4 |
| Outline 1.1 gate: schema-validated round trip | 4.4, 10 | M4-C2 |
| Outline 1.10 gate: retries replay receipts, never duplicate effects | 7.3 | M4-C6, M4-C7 |
| P3: one transaction for state, event, and receipt | 7.3 rule 1 | M4-C8 |
| P3: subscribers resume from durable cursors or re-snapshot | 7.5 | M4-C14 (Phase 1 minimal path, outline 1.9); hardened at the outline 2.1 gate |
| Writer lease with a fencing generation; lease on connection close | 6.4 | M4-C15 |
| P1: registration from unrelated panes is refused (HR-D4-1 A, Q5 A, HR-D4-2 A) | 5.1, 5.2 | M4-C16 |
| P3 and the maintainer's D4-M5-1 ruling: a journaled command's receipt commits with its terminal phase | 7.3 rules 2 and 5 | M4-C6 |
| Outline 2.3 gate: unknown-field preservation | 4.2 | Outline 2.3; M4-C12 covers only "ignored" |

## 13. Master plan trace

| Master plan M4 text | Section here |
|---|---|
| Purpose: one versioned contract for app, CLI, hooks, remote clients | 1, 5.2 |
| Length-prefixed frames | 4.1 |
| JSON control envelopes, runtime schema validation, not TypeScript types alone | 4.2, 4.4, 10 |
| Binary terminal frames without base64 | 4.3 |
| Bounded frame sizes, queues, and request concurrency | 8.1 |
| `hello`: major/minor, capability flags, daemon epoch, authenticated client role (AM4-01 option 1: the token authenticates the connection, and the role is declared; `hook` is bound by a runtime token) | 5.1 to 5.3 |
| Major mismatch refuses mutation with upgrade guidance | 5.4 |
| Minor versions add fields; unknown fields ignored | 4.2, 5.3 |
| Endpoint: socket or current-user pipe; no network listener; daemon owns endpoint and lock | 3, [M1](m1-coordinator.md) sections 3 and 4 |
| API groups (nine) and their required semantics | 6.1 to 6.6 |
| Identity: stable IDs; provider identity distinct from process identity | 6.2 |
| Sessions: idempotent creation; explicit resume versus reattach | 6.3, 7 |
| Terminal: sequence and epoch, bounded queues, writer fencing | 6.4, 8 |
| State: expected revision, command ID, durable event cursor | 6.6, 7.3, 7.5 |
| Eventing: event in the same transaction; durable cursor; snapshot on expiry | 7.3, 7.5 |
| Terminal output has its own sequence, never one database event per chunk | 2 |
| Priority and backpressure classes P0 to P3 | 8.2 |
| P3: idempotency key, schema validation, one transaction, receipt replay, journal for side effects | 7 |
| MVP item B9 | 12.1 |

## 14. Open questions

| Question | Owner | Gate |
|---|---|---|
| M1 section 13 places receipts and the operation journal in Phase 2 (outlines 2.1 and 2.5); outlines 1.7 and 1.10 need both in Phase 1. Section 7.4 reads 2.1 as hardening. M1's lines should say so; KAI-023's AP3 covers the journal half. | KAI-021 (M1 is not this lane's file) | Outline 1.7 start |
| M1 section 8's `KspLimits` should list the three limits section 5.1 adds. | KAI-021 (M1) | Outline 1.1 |
| The intent transaction must keep a journaled command's `type` and `input_hash` with its operation, so a conflicting duplicate is caught before the receipt exists (section 7.3 rule 4). | KAI-023 (M5) | Outline 1.2 |
| If KAI-019's validator merges with a keyword list other than section 10's, which wins for `pty/v1`? For KSP, section 10 wins. | KAI-019, KAI-021 | When KAI-019 merges |
| `session.create`'s `provider_options` schemas and the `status` enum come from M8; the workspace choice from M9. | M8, M9 documents | Outline 1.7 |
| Values of `max_connections`, `event_queue_max`, `command_id_max_age`, `receipt_retention`, and the 30 s in-progress wait are not measured. | Outline 1.10, then 2.1 | Re-check against M4-C6 and M4-C9 results |

### 14.1 Decided (the maintainer, 2026-11-15)

These were open questions until the maintainer's 2026-11-15 batch (KAI-021 `evidence/haelyra-decision-batch-2026-11-15.md`). KAI-021 applies the master plan text.

| Question | Decision | Applied in |
|---|---|---|
| HR-D4-1: how does a hook authenticate? | A: a per-runtime token at `hello` for role `hook`; `ksp.token` never enters an agent environment | Sections 5.1, 5.2; M4-C16 |
| KAI-024 Q5: one runtime token or two? | A: two, a hook token in argv and a report token in the environment, each allowing its own subset | Section 5.2 |
| HR-D4-2: can an adopted runtime report after a restart? | A: `sessions` keeps a hash of both tokens, and `hello` checks hashes | Section 5.2; M4-C16 |
| KAI-027 D4-M8-8, second half: the request-level error for a refused runtime token | `E_RUNTIME_TOKEN`, settled with KAI-024 under HR-D4-1; `E_AUTH` stays for `hello` | Sections 5.2, 9.1 |
| AM4-01: "authenticated client role" | Option 1: the token authenticates the connection, and the role is declared | Section 5.2; section 13 |
| P-1, AM4-02, and P-7: the creation, `task.list`, `project.add_repository`, and `attention.list` rows | Approved as one master plan M4 table edit | Section 6.1; M4-C11 |
| AM4-03: P3's text records the D4-M5-1 receipt ruling | Approved; master plan text only | Section 7.3 already applies the ruling |
| HR-K22-2: a lease ends when its connection closes | Confirmed | Section 6.4 |
| KAI-023 HR3: an agent in a project with no repository | A: refused in Phase 1 | Section 6.3 |

## 15. Later-phase content

- **P3 hardening, every group's receipts, priority table under load.** Phase 2, outline 2.1.
- **Freeze of all nine groups and unknown-field preservation.** Phase 2, outline 2.3.
- **Multi-view fan-out and lease takeover policy.** Phase 2, outline 2.6.
- **Files group bodies.** `file.list`, `file.read`, `file.stat`, `file.save` are drafted in [M17 files](m17-files.md) (KAI-091, pending review); `file.watch`, `file.search`, and `file.diff` remain Phase 3, with M17.
- **Remote endpoint, `remote` role, device authentication, compression and stream-limit negotiation in the remote handshake.** Phase 4, M12 and P12.
- **Windows pipe endpoint.** `Phase P: P.5`, [M1](m1-coordinator.md) section 4.3.
