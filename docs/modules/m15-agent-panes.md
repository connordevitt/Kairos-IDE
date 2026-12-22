# M15: Agent panes and terminal view (Phase 1 part)

**Status:** Phase 1 partial contract, draft 2026-11-15 (KAI-028), revised the same day for the D5 cold review (KAI-027 `cold-review-d5.md`; dispositions in KAI-028 `evidence/d5-dispositions.md`). **HR-D5-1 decided: Option A** (the maintainer, 2026-11-15). Outline item 1.9a, "Minimal usable-slice app", builds it; KAI-021 adds the item to the outline. No Kairos code implements this file.

**Thresholds.** Every number is `[Proposed]` unless that number is itself marked `[MP]`. In section 10, `[MP]` beside a criterion's name marks the claim the master plan makes, not the numbers in its Threshold column.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs are proposals in the KAI-028 evidence folder (`amendment-proposals.md`: HR-D5-1, AP-D5-1 to AP-D5-4), never silent edits. AP-D5-1 is applied in [M13](m13-desktop-shell.md) §9.3.

**Shell amendment (the maintainer, 2026-11-23, KAI-073).** Tauri 2 replaces Electron. The bridge's host side is now M13's Rust core: it owns every KSP socket, sends `hello`, enforces the allowlist in Rust, and relays frames to the webview over Tauri channels (M13 §9.3). The view-facing contract here (`ksp.call`, `beginLoad`, `onEvent`, `openTerminal`, and the port table) is unchanged, except that `openTerminal` returns a `TerminalPort` instead of a `MessagePort` (M13 §9.3). "The bridge" below means that pair: the Rust relay and its TypeScript client in the webview.

**Pinned sources.** One commit per module. Every citation below is at these commits unless it says otherwise. Line numbers are exact at the pin. Each citation also names its section and item, such as "M4 §8.1 `event_queue_max`". That name is the stable anchor while unmerged docs move: M4's tip `0b9a705` shifts lines but changes nothing this file relies on, and M8/M20's tip `fd8c983` moves none of the cited lines.

| Module | Commit | Where |
|---|---|---|
| Master plan, outline, M1, M2, M3, M13, `apps/desktop`, `packages/terminal-state` | `f7892e3` | `main` |
| M4 | `a36c8c6` | KAI-022 branch, unmerged. Cited by section and rule or row name only, no line numbers, because M4 is still moving |
| M8, M20 | `4cb87a3` | KAI-024 branch, unmerged |

**Consumers.** Outline 1.9a builds sections 3 to 9. Outline 1.11 runs the workflow on it, and outline 2.6 measures its reconnect; both depend on 1.9a. Outline 3.2 hosts it in Dockview and completes this document.

**Scope.** Phase 1 builds **one agent terminal view and its header**, in the single M13 window, beside the [M16](m16-sidebar-tracker.md) task list. Everything else in master plan §3 M15 is Phase 3, not specified here (section 14): Dockview panels, WebGL, several visible panes, hidden-pane resource release, plan and evidence in the pane, and the 30-session rendering budget.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS. Nothing here is OS-specific: the view runs in M13's workbench webview, and every OS seam stays behind M13 and M1. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Depends on.** [M13](m13-desktop-shell.md) §8 and §9 for the window, daemon lifecycle, and Rust core bridge. [M3](m3-terminal-state.md) §3 and §9 for `ClientBinding` and the attach sequence. [M1](m1-coordinator.md) §7 and §8 for adoption and the Phase 0 KSP bodies. M4 for handshake, roles, limits, commands, and the lease rule. M8 for `AgentView`, `StatusView`, stages, resume, and completions. M20 for attention records, acknowledge, and the rendering rules. [M16](m16-sidebar-tracker.md) §3 for the shared load contract.

**Evidence labels.** "Read" means I read the named file at the pinned commit on 2026-11-15. Nothing in this file is tested. Section 12 records each seam check with file and line.

## 1. Purpose

M15 lets the operator watch and drive one agent. In Phase 1 that is the live terminal, attached faithfully from the coordinator's terminal model, plus a header that says who the agent is, what state it is in, how Kairos knows, and whether it needs the operator.

The view holds no state that matters. The daemons own the agent, its terminal model, and its records. Closing the view, quitting the app, or crashing the renderer ends nothing [MP §5.1 rows "Terminal view closes", "UI exits or crashes"].

## 2. Owned state

| State | Location | Lifetime |
|---|---|---|
| The open agent's `agent_id` | Renderer `localStorage` on the workbench webview's app origin | A UI preference. Losing it only means the user selects again |
| The view's **terminal connection** | M13's Rust core: one KSP connection per open view (section 3.1) | Opened by `openTerminal`; closed when the view closes, its port closes, or its webview reloads or is gone |
| `view_id` | Renderer memory, UUIDv7, one per opened view | Until the view closes. `session.attach` and `lease.acquire` take it |
| `appliedSeq`, snapshot install state | Inside `ClientBinding` ([M3](m3-terminal-state.md) §3) | Until the view closes |
| Held `lease_gen` | Renderer memory, learned through the port | Until fenced, or until the terminal connection closes, which ends the lease (M4 §6.4 lease rule 3) |
| xterm.js `Terminal` instance | Renderer | One per open view; disposed on close |
| Header view model | Renderer memory, rebuilt from `agent.get` and `task.get` | Until the view closes |
| In-flight command per action | Renderer memory: `command_id`, phase | Until a terminal outcome (section 6.5) |

Nothing here is durable product state. Window placement stays later-phase M13 content ([M13](m13-desktop-shell.md) §2).

## 3. Composition

```mermaid
flowchart LR
  subgraph Renderer["Workbench webview (M13 §9.1)"]
    H[Agent header]
    T[Terminal view: xterm.js DOM renderer + ClientBinding]
    B[KairosBridge client: @kairos/ksp on a channel transport, M13 §9.3 + AP-D5-1]
  end
  subgraph Core["Rust core (M13)"]
    R[KSP relay: hello, allowlist, channels]
    C[Control connection: reads, commands, event.subscribe]
    V[Terminal connection: one per open view]
  end
  D[kairosd]
  H -->|ksp.call, onEvent| B
  T -->|TerminalPort, section 3.2| B
  B -->|Tauri commands and channels| R
  R --> C -->|KSP v1| D
  R --> V -->|KSP v1, terminal.stream| D
```

### 3.1 Connections

- **One control connection per workbench webview at a time (one in Phase 1)**, held by the Rust core. The bridge replaces it when a load restarts and an old subscription is still live ([M16](m16-sidebar-tracker.md) §3.1) [M13 §9.3: the Rust core is the only owner of KSP sockets]. The Rust core sends `hello` with role `desktop` and capabilities `event.push`. It carries every `ksp.call` and the app's one `event.subscribe` ([M16](m16-sidebar-tracker.md) §3.1).
- **One terminal connection per open view.** `openTerminal(key)` makes the Rust core open a new KSP connection, send `hello` with role `desktop` and capability `terminal.stream`, and bind it to a Tauri channel behind the returned `TerminalPort`. Only that view's `session.attach`, `terminal.*`, and `lease.acquire` travel on it.
- **Closing the connection is how a view ends.** v1 has no `lease.release` and no detach (M4 §6.4 lease rule 6: "closing the connection is the release"). So the terminal connection closes when:
  1. the view closes, including when the user selects another agent;
  2. the renderer closes the port;
  3. the webview is gone: a reload, a navigation, its window's destruction, or the end of its web content process (M13 §9.3 relay rule 6);
  4. the app quits.

  Closing it ends the lease, the output stream, and the stream subscription together.
- **Budget.** Phase 1 has one view, so the app uses 2 of `max_connections` (64, M4 §8.1 `max_connections`) and 1 of `max_subscriptions` per connection (64, M4 §8.1 `max_subscriptions`). A reattach after a lost connection opens a fresh terminal connection (section 5.4), so no connection accumulates subscriptions.
- **The renderer never opens a socket**; the CSP's `connect-src` names only Tauri's IPC origins, never a network origin (M13 §9.1).

### 3.2 Terminal port protocol

The port carries every terminal message for one view. Binary bodies cross the Tauri channel as raw bytes and reach the view as `ArrayBuffer`s (M13 §9.3 relay rule 4; not verified, qualified in outline 0.7). They never enter React state or props [MP M15: "Terminal bytes stay outside React state"].

| Direction | Message | Meaning |
|---|---|---|
| View → bridge | `{ kind: "attach", after_seq: number \| null, view_id }` | The bridge sends `session.attach` on the terminal connection (M3 §9 stage 1) |
| View → bridge | `{ kind: "snapshot", max_bytes }` | The bridge sends `terminal.snapshot` (M3 §9 restart at stage 2) |
| View → bridge | `{ kind: "lease", takeover: boolean }` | The bridge sends `lease.acquire` |
| View → bridge | `{ kind: "input", bytes }` | The bridge sends a binary `input` frame with its `input_seq` and the held `lease_gen` |
| View → bridge | `{ kind: "resize", cols, rows }` | The bridge sends `terminal.resize` with the held `lease_gen` |
| View → bridge | `{ kind: "ack", through_seq }` | The bridge sends `terminal.ack` |
| Bridge → view | `{ kind: "attached", mode, snapshot, first_seq, dims, state }` | The `session.attach` response |
| Bridge → view | `{ kind: "snapshot_chunk", index, bytes }` | Snapshot frames |
| Bridge → view | `{ kind: "output", seq, bytes }` | Live output frames |
| Bridge → view | `{ kind: "resized", seq, cols, rows }` · `{ kind: "exit", seq, exit }` · `{ kind: "resync", … }` · `{ kind: "input_ack", through_input_seq, error? }` | The `terminal.*` events of M1 §8 |
| Bridge → view | `{ kind: "lease", lease_gen }` · `{ kind: "lease_error", code }` | `lease.acquire` result; `E_LEASE_HELD` or `E_LEASE_FENCED`. `lease` also comes unasked, after a delivery (section 5.3) |
| Bridge → view | `{ kind: "error", code, request }` | Any other error on the terminal connection, such as `E_SESSION_UNKNOWN` on attach |
| Bridge → view | `{ kind: "closed", reason }` | The terminal connection closed: `daemon_lost`, `daemon_epoch`, `limit`, or `error` |
| Either | Port close | The Rust core closes the terminal connection. The view has ended |

`session.attach` and `lease.acquire` travel on the port, not `ksp.call`, because they belong to the terminal connection. The Rust core accepts them only on a terminal connection. [M13](m13-desktop-shell.md) §9.3 carries this table as the bridge contract (AP-D5-1).

### 3.3 Dockview-agnostic

The header and terminal view are plain components with props `{ agentId }`. Phase 3's M14 panel wraps them; nothing here imports `dockview-react` [MP M14: `WorkbenchHost` is "the only layer importing dockview-react"].

## 4. Endpoints used

M15 adds no KSP endpoint. Every call is on the Phase 1 allowlist (AP-D5-1). Bodies are at the pinned commits.

| Endpoint | Connection | When | M15 use | Body in |
|---|---|---|---|---|
| `hello` | Both | Each connect | Role `desktop`. Control: `event.push`. Terminal: `terminal.stream` | M4 §5.1 |
| `agent.get` | Control | View opens; an event names this agent; every load restart (section 6.4) | Identity, stage, `runtime: Key \| null`, `StatusView`, latest completion | M8 §4 line 113 |
| `task.get` | Control | View opens; an event names this task; every load restart | Task title and status; open attention records for this agent | M8 §4 line 112; M20 §4 line 130 |
| `session.attach` | Terminal | Sections 5.1 and 5.4 | `Key & { after_seq, view_id }`; tail or snapshot | M1 §8; M3 §9 |
| `terminal.snapshot` | Terminal | M3 §9 restart at stage 2 | Fresh snapshot | M1 §8 |
| `terminal.ack` | Terminal | After each xterm write callback | `through_seq` flow control | M1 §8; M3 §9 stage 7 |
| `lease.acquire` | Terminal | Section 5.3 | `takeover: false`, or `true` only on a click | M1 §8; M4 §6.4 |
| `terminal.input`, `terminal.resize` | Terminal | Typing and resizing while holding the lease | With `lease_gen` | M1 §8; M4 §6.4 |
| `session.terminate` | Control | Terminate, after a confirm | `command_id`, `grace_ms` 5,000 | M4 §6.3 |
| `session.resume` | Control | Resume | Explicit only [MP]; journaled | M4 §6.3; M8 §6.3 |
| `session.create` with `agent_id` | Control | Relaunch | A new runtime and a fresh provider conversation; journaled | M4 §6.3 `agent_id` rule |
| `attention.set` `op: "acknowledge"` | Control | Acknowledge | Sets `acknowledged_at` | M20 §4 line 128 |
| `status.feedback` | Control | Status marker (section 6.2) | `{ agent_id, verdict, correct, note, surface, shown }`. The coordinator adds every resolver arm's view and the observation cursor at receipt | AP-D5-6, approved 2026-11-15; body in M10 once added |
| `event.subscribe` | Control | Held by the bridge for the app ([M16](m16-sidebar-tracker.md) §3.1) | M15 reads `agent.status_changed`, `agent.status_confirmed`, `agent.stage_reported`, `attention.*`, `completion.recorded`, `runtime.*` for its agent | M4 §7.5 |
| Events `session.state`, `daemon.state` | Control | Pushed | Session state; daemon recovery | M1 §8; M4 §6.5 |

**Never sent by the renderer:** `agent.report` and `attention.set` `op: "raise"`. These are `hook` operations (M4 §5.2 role table, State row). The Rust core refuses them with `E_IPC_DENIED` (M15-C7).

## 5. Terminal view

### 5.1 Attach

The view follows [M3](m3-terminal-state.md) §9 stages 1 to 8 without change. `createClientBinding` from `packages/terminal-state` is the client side. M15 adds only these rules.

1. **Key from `agent.get`.** `AgentView.runtime` gives `{ session_id, runtime_epoch }`. With `runtime: null`, the view shows the last `StatusView` and no terminal.
2. **First attach uses `after_seq: null`**, so it installs a snapshot. A reattach inside one app run passes `appliedSeq`, so a short gap can take the tail path (M3 §9 stage 1).
3. **Device replies stay swallowed** for the terminal's whole life. The binding does this in its constructor ([client-binding.ts:32-36, 72](../../packages/terminal-state/src/client-binding.ts)); M15 registers no reply handler of its own.
4. **Acks follow the write callback** (`ClientBinding.onParsed`), never the frame's arrival [MP M15: "processing acknowledges through xterm write callbacks"].
5. **`fidelity: "gap"` or `E_SNAPSHOT_UNFAITHFUL`** renders a persistent banner, "Terminal history incomplete", with the reason. The view never presents a gap as faithful (master plan §5.1, terminal model process crash row).

### 5.2 Renderer and size

- **DOM renderer only in Phase 1.** WebGL, its context-loss fallback, and the force-DOM setting are Phase 3 (outline 3.2), where several visible panes make them matter. This is a phase cut, not a departure from the master plan, because F1 gates in Phase 3.
- **Fit to the container.** The view computes cols and rows from its box and the cell xterm draws now, less 14 px for xterm's scrollbar. The WebGL renderer draws narrower cells than the font's own width, so the view fits again when the renderer, the font, or the display changes, and not while it is off screen (KAI-240). A lease holder sends `resize` on the port, debounced 100 ms. A view without the lease renders at the session's dims and letterboxes; it never sends a resize.
- **Dims at launch.** M16's Launch action passes the view's current dims to `session.create` (M4 §6.3), so the first frame fits.

### 5.3 Input lease

The lease rules are M4's (§6.4, "Lease lifetime and fencing"). Rule 3: a lease ends when its holder's KSP connection closes. Rule 2: an acquire with no live holder raises `lease_gen`. Quoting rule 2: "If the caller already holds it on this connection, the acquire is idempotent: it succeeds with or without `takeover` and returns the current `lease_gen` unchanged". A different live holder needs `takeover: true`, otherwise `E_LEASE_HELD`.

- The view asks for the lease with `takeover: false` when it opens, and after every reattach that **replaced its terminal connection** (section 5.4). A reattach on the same connection (a resync or a `seq` gap) keeps the lease and sends no `lease`, because a lease ends only when its connection closes (M4 §6.4). M4 §6.4 rule 2 makes such a re-acquire idempotent anyway, so either way the view keeps its `lease_gen` and sees no false "held by another client".
- `E_LEASE_HELD` from that acquire means another live client holds it, such as a `kairos` CLI attach. The view renders "Input held by another client" and a **Take over** button. Only a click sends `takeover: true`. The view never takes over by itself (M15-C3).
- Without the lease, the view sends no input and no resize. Keystrokes typed then are dropped locally with a visible notice, never queued. The one exception is below.
- **While `kairosd` types (KAI-240).** `kairosd` takes the lease to type a message or a scheduled prompt, and releases it after the Enter, about half a second later. The bridge, not the view, handles this, the same way on the desktop and the phone (`LeaseAsk`, `packages/ksp`):
  - On `E_LEASE_FENCED` for input or a resize, the bridge asks for the lease at once, always with `takeover: false`. It keeps the refused input, and what is typed next, in order. `kairosd` never forwarded it, so it is sent once.
  - `E_LEASE_HELD` with `details.holder: "kairosd"` means a delivery is running. The bridge asks again every 250 ms. After about 3 s it drops the kept input and tells the view, then goes on asking for as long as a delivery can last, so the view recovers by itself.
  - With the lease back, the kept input waits 120 ms, so the agent does not read it together with the delivery's Enter.
- `E_LEASE_HELD` without that detail, after a fence, means a person or another device took over. They keep the lease: the kept input is dropped, the view stops sending, shows "Input taken by another client", and offers Take over. Both notices clear once the view holds the lease again.
- **Giving control back (the phone's Release).** v1 has no `lease.release`, so the bridge closes the view's connection, which is the release (M4 §6.4 rule 6). That also ends a request still under way. The view reattaches read-only and does not ask again (KAI-240).
- `E_LEASE_FENCED` that follows a reconnect or a `kairosd` restart is not a takeover. The reattach in section 5.4 has already re-acquired, so the view retries that refused input once on the new `lease_gen` and shows nothing. This is safe, because `kairosd` refuses a fenced frame before forwarding anything (M4 §6.4).
- **Input in flight at a drop is never resent.** `input_seq` is per connection (M1 §8), so input sent but not acknowledged by `input_ack` before the connection closed cannot be deduplicated on a new connection. The view discards it, shows "Some input may not have reached the agent", and never resends it. The user retypes if needed.
- Takeover audit and policy are outline 2.6 ([M1](m1-coordinator.md) §8 line 313: "Audit and policy land in outline 2.6").

### 5.4 Reattach

**Lease after a reattach.** Rows that **replace the terminal connection** (connection lost, new epoch, Resume, Relaunch, app relaunch) end the same way: if the view held the lease before the trigger, it sends `lease` with `takeover: false` and carries the new `lease_gen` (section 5.3). The old lease ended with the old connection. Rows that **keep the connection** (resync, `seq` gap) keep the lease and its `lease_gen` unchanged.

| Trigger | Action |
|---|---|
| `resync` on the port | M3 §9 stage 1 with `after_seq: null`, on the same terminal connection. Lease kept |
| A gap in `seq` | Stop applying; stage 1 with `after_seq: null` on the same connection (M3 §9 stage 6). Lease kept |
| `closed` with `daemon_lost` | The bridge reconnects with backoff from 100 ms to 2 s and opens a new terminal connection. Stage 1 with `appliedSeq`. The old lease ended with the old connection |
| `closed` with `daemon_epoch` (a new epoch at `hello`) | New terminal connection; stage 1 with `after_seq: null`. Adoption raised `lease_gen` (M1 §7 row 1, line 223) |
| `session.state` with a new `runtime_epoch` after Resume | Close the port; open a new one on the new `Key`; stage 1 with `after_seq: null` |
| Relaunch succeeded | `session.create` returned a new `Key`. Close the port; open a new one on that `Key`; stage 1 with `after_seq: null` |
| App relaunch | Read the stored `agent_id`, then `agent.get`, `openTerminal`, and stage 1 with `after_seq: null` |

The header re-reads on every load restart too (section 6.4).

### 5.5 Exit and end states

- **Seen live.** `exit` on the port, or a `StatusView` with `ended` set, freezes the last screen read-only. The header shows the end state and the actions in section 6.3. The view never clears a screen it watched exit.
- **After an app relaunch.** If `agent.get` gives a non-null `runtime` whose state has ended, the view still tries one attach, because the host may keep the model. `E_SESSION_UNKNOWN`, `E_STALE_EPOCH`, or `E_MODEL_UNAVAILABLE` renders "Terminal ended; output not retained in Phase 1". M1 §7 releases ended sessions, so this is the common case. The header still shows the full `StatusView`.
- **Right after a Resume.** The attach on the new `Key` can arrive before `kairosd` makes the new epoch current (`E_STALE_EPOCH`) or before a restarted host's model is up (`E_MODEL_UNAVAILABLE`). The view retries the attach on the same connection on the reconnect backoff (section 8, "Reconnect backoff": 100 ms doubling to 2 s), up to 6 attempts in all (about 5 s), and only then renders "Terminal ended; output not retained in Phase 1". Found live in KAI-056's M15-C4 run (2026-11-24), where the new epoch became current about 3 s after the `session.resume` answer.
- **A transient host-link reconnect.** `E_HOST_LOST` on `session.attach` means `kairosd`'s link to the PTY host dropped, often for well under a second (seen live under load in KAI-056's M15-C6 run, 2026-11-24). It is retryable ([M4](m4-ksp.md) "`E_HOST_LOST` retryable"; [M1](m1-coordinator.md) section 8), so the view retries the attach exactly as for a Resume: same connection, reconnect backoff (section 8), up to 6 attempts. Except when `details.host_error` is `E_AUTH`: a token mismatch never clears on retry, so the view renders the ended state at once. After the attempts the view renders "Terminal ended; output not retained in Phase 1", so a real host death stays honest.

## 6. Agent header

### 6.1 Fields

| Field | Source | Rule |
|---|---|---|
| Task title, task status | `task.get` | Labels only; IDs drive every call [MP M8: "Human names are labels"] |
| Agent title and provider | `agent.get` | Provider shown as named in the manifest, such as `codex` or `generic` |
| Stage badge | `agent.get` stage, with its artifact | M8 §5.2's nine stages, verbatim [MP] (line 159) |
| Status line | `StatusView` | Section 6.2 |
| Open attention records | `task.get`, filtered to this agent | Kind, summary, age, and an Acknowledge button each |
| Completion | Latest completion from `agent.get` | `claimed_outcome` beside `validation_artifacts` [MP F2]. `verified: false` renders "claimed, not verified", with no attention styling (M20 §7 rule 4) |
| Daemon state | `daemon.status()`, `daemon.state` events | `recovering` shows progress; mutations wait (M1 §5.1 line 135) |

### 6.2 Status line

The header renders `StatusView` with **one shared formatter**, `formatStatus(view, now)`, in `packages/domain`. **Outline 1.9 owns it** (AP-D5-4; M20 §7 rule 7, line 195). The `kairos` CLI (outline 1.10), this header, and M16 call the same function, so one `StatusView` renders the same text everywhere (M15-C5). It follows M20 §7 rendering rules 1 to 4 (M20 lines 189-192).

| `StatusView` | Renders as |
|---|---|
| Any state | KAI-231: the pane shows `<state> · <time since it changed>`, as in `running · 3 min`; the forms below are its tooltip and the CLI's line |
| Any state, in full | `<state> · <source> · <age>`, as in `running · hook · 3 min` |
| `waiting_input` (KAI-105) | By `wait_reason` (M8 §8.5): `turn_end` renders `idle · hook · 1 min`, and `question` renders `question · hook · 1 min`. A view from an older daemon, which has no reason, also renders `idle` (the maintainer, 2026-12-03): the raw state is a data value, never display text. KAI-127: a surface that holds the agent's attention records passes them, and a turn end whose record is still unread renders `ready for review · hook · 1 min` |
| `blocked` from a provider error event (KAI-127) | `error · hook · 6 min` when the view's `channel` ends in `StopFailure`, `assistant:api_error`, or `turn.ended.failed` (`PROVIDER_ERROR_EVENTS`); a block the agent reported still renders `blocked` |
| `waiting_approval` (KAI-105) | `needs approval · hook · 3 min` |
| `corroboration: "unverified"` (M8 §8.3 rule 8; line 395) | Adds `unverified`: `idle · hook · unverified · 4 min` |
| `stale: true` | Adds `stale`, in muted styling; never rendered as fresh |
| `running`, `activity: "unknown"` | `running, activity unknown · process · 2 min` |
| `ended` set | Adds the end reason: `sleeping · process · exited · 12 min` |
| Unknown `provider_state` | Shows the raw value: `running (provider: "thinking") · hook · 5 s` [MP M8: "never discarded"] |

**Age ticks locally.** The header recomputes `now - confirmed_at` once a second from the local clock. Ticking sends no request.

**Status colors (KAI-127, the maintainer 2026-12-03).** `statusTone(view, records)` in `packages/domain/src/format-status.ts` gives every surface one color rule, painted through the `--fq-agent-*` tokens in `theme/tokens.css` (light and dark) with `tone-<tone>` classes:

| Tone | Color | When |
|---|---|---|
| `working` | blue | `created`, `starting`, `running` |
| `needs-you` | orange | `waiting_approval` (a permission prompt), `waiting_input` with reason `question`, or a `blocked` the agent reported |
| `review` | green | a turn end (`waiting_input`) or a `completed` runtime whose open record of that kind is unread (M20 §2): "ready for review" |
| `idle` | gray | the same once viewed; `sleeping` and `cancelled`, whatever the exit code (P-4) |
| `error` | red | `failed`; a `blocked` from a provider error event; a runtime that ended `runtime_lost` or `epoch_mismatch` |
| `stale`, `unknown` | faint, italic | as before |

The header's status line and each item in its attention list take the color; the list shows the status line's word (`attentionRecordWord`) beside the agent's own summary, never Kairos's stock summary. A verified completion badge is green until viewed, then gray; an unverified one keeps no color (M20 §7 rule 4).

**Viewing marks a turn viewed (KAI-127).** While the agent panel is visible and active in a focused, visible window, the pane acknowledges the agent's open, unread turn-end and `completed` records (`attention.set` `op: "acknowledge"`) after an 800 ms dwell (`apps/desktop/src/renderer/viewed.ts`). Each record change is sent once; a failed send waits for the next look or record change, so nothing polls (M16-C4). Questions, approvals, blocks, failures, and `requested` records are never acknowledged for the user. The phone's agent screen does the same on a device with Respond access.

**Status menu (KAI-335, the maintainer 2026-12-21).** A click or a right-click on the status line opens the agent's menu, the same one as the queue row's (KAI-296): Pause or Play, Agent done, Archive agent, Cancel agent, the orchestrator role, then Complete task, Archive task, and Cancel task on the task's last running agent, and the two status marks below. An action that would cut off a working agent, and Cancel task, ask first in the header; a failure shows there too. The status in a Supervise pane opens that pane's menu, which has no marks. A paired phone and another Mac's agent get only Pause or Play and the marks, since `agent.update` is local.

**Status marker (AP-D5-6, approved by the maintainer 2026-11-15).** The marker lets the user label a status as wrong or right. Those labels score the shadow resolver arms (design: KAI-028 `evidence/status-marker-experiments.md`).
- **Opening it.** Choose "Status wrong?" in the status menu, or press ⌘⇧S while the view has focus.
- **The popover.** It lists Working, Idle, ready for my next prompt, Asked me a question, Waiting for approval, Blocked, Finished, Failed, Not running, and Not sure. The shown state is preselected and crossed out. An optional note follows, up to 280 characters.
- **Idle and question (KAI-105, the maintainer 2026-11-30).** These two options replace "Waiting for my input". Both record `correct: "waiting_input"`. `status.feedback` has no reason field, so the chosen reason goes at the start of `note` as the tag `[wait_reason=turn_end]` or `[wait_reason=question]`. The note stays within 280 characters. An option counts as the shown one only when both the state and the `wait_reason` match.
- **Saving.** Enter saves and Esc cancels. "Status is right" in the status menu records a positive label.
- **Focus.** Keyboard focus returns to the terminal when the popover closes (section 6.6).
- **What is sent.** One `status.feedback` call, carrying the `StatusView` the header rendered as `shown`. The record never holds terminal output, prompt text, or transcript text. `note` holds only what the user typed into the popover.
- **Failure.** A failed send shows "Mark not saved" beside the status line. The user may retry. A mark is a label, not a command, so section 6.5 does not apply.

### 6.3 Actions

| Action | Shown when | Endpoint |
|---|---|---|
| Acknowledge | Each open record | `attention.set` `op: "acknowledge"`. Waiting and blocked records stay open until state changes (M20 §4 line 128) |
| Terminate | A live runtime | `session.terminate` after a confirm. Result `cancelled` (M8 §6.2 row 10) |
| Resume | `sleeping`, `failed`, `cancelled`, or ended `completed` (M8 §6.3 line 238) | `session.resume`. `E_RESUME_NOT_AVAILABLE` hides Resume for this runtime and shows Relaunch |
| Relaunch | The same states, for **any provider**, when Resume is unavailable: the generic adapter, a launch that failed before its spawn, or an `E_RESUME_NOT_AVAILABLE` refusal | Per [M8](m8-task-agent.md) §6.3, which `kairosd` implements (`services/kairosd/src/launch/pipeline.ts` `resume_mode: "relaunch"`, `lifecycle-module.ts`): a generic agent with a recorded session relaunches through `session.resume`, which reruns the recorded argv as a new runtime (the app never holds that argv). Every other case (codex or kimi after `E_RESUME_NOT_AVAILABLE`, or a launch that failed before its spawn) uses `session.create` with `agent_id` (M4 §6.3 `agent_id` rule) and the same required field as M16's Launch: an absolute binary path, or for generic a command. Labeled "fresh conversation". The generic adapter adds "no conversation continuity" (M8 §6.3). Aligned by KAI-075, 2026-11-23 |
| Restart (KAI-233) | `failed`, no exit, first generation: the agent never started. In the Pause and Play control of the agent row, Supervise and the pane | `session.create` with `agent_id`, the recorded provider and empty `provider_options`. kairosd adds the recorded launch and first prompt ([M9](m9-workspace-git.md) §3.3). The remote web client needs Operate |
| Take over input | `E_LEASE_HELD`, or a fence with no reattach | `lease` with `takeover: true` on the port |

Every action runs under section 6.5.

### 6.4 Re-reading after a load restart

The header follows M16's load contract ([M16](m16-sidebar-tracker.md) §3.1): subscribe, then read. Whenever the bridge signals `reload_required`, the header re-reads `agent.get` and `task.get` after the new subscription starts. That covers a lost connection, a new `daemon_epoch`, `E_CURSOR_EXPIRED`, an `event.overrun`, a renderer reload, and an app relaunch. A change committed during an outage therefore renders once the connection returns (M15-C5).

### 6.5 Commands until a terminal outcome

Terminate, Resume, Relaunch, Acknowledge, and M16's Launch share this rule, which follows M4 §7.3 rule 5.

1. A click mints one `command_id` (UUIDv7) and disables the button.
2. The view keeps that `command_id` until a **terminal outcome**: a success body, a receipted outcome such as `E_SPAWN_FAILED`, or a non-retryable refusal.
3. A lost response, a dropped connection, or a retryable error is retried with the **same** `command_id`, at most once per second.
4. `E_IN_PROGRESS` keeps the button disabled and shows "Resuming…", "Relaunching…", "Launching…", or "Terminating…". It is never a failure.
5. `E_IN_PROGRESS` with `details.phase: "review"` stops retrying. The button shows "Needs a human" and points to the operation's attention record. No retry, and no new `command_id`, until the operation resolves.
6. Only a terminal outcome re-enables the button. A later click is a new operation.

M4 §6.3's `session.create` row lists `E_IN_PROGRESS` ("Operation still open after 30 s, no receipt"), and the rule handles it like `session.resume`.

### 6.6 Focus

- Attention and status changes never move keyboard focus, never open or switch a view, and never scroll the terminal [MP M20: "Notifications never steal focus"]. Selecting a record navigates (M20 §7 rule 5).
- No action button takes focus when it appears.
- A focused terminal receives every key except the app's reserved set. Phase 1 reserves the OS's own (Cmd-Q, Cmd-W, Cmd-H on macOS) and ⌘⇧S for the status marker (section 6.2, AP-D5-6). M14's command registry owns the full contract in Phase 3.

## 7. Process model and survival

| Event | Effect on agents | View and lease |
|---|---|---|
| View closed (user selects another agent) | None | The bridge closes the view's terminal connection. The lease and stream end; a CLI can acquire without a takeover |
| App quit | None [MP M13: "quitting the app never stops agents"] | Every connection closes; every lease ends |
| App force kill | None. The daemons are launchd units, not app children ([daemon.ts:1-3](../../apps/desktop/src/main/daemon.ts)) | The kernel closes the sockets; the leases end |
| Renderer crash or reload | None | The Rust core closes the webview's terminal connections when it reloads or its web content process ends (M13 §9.3 relay rule 6). The new page reattaches (section 5.4) |
| `kairosd` restart | None [MP §5.1 "Coordinator crash or upgrade"] | Every connection closes and every lease ends (M4 §6.4 lease rule 5). The bridge reconnects; section 5.4 |
| PTY host crash | Sessions end; records survive [MP §5.1] | Header shows `sleeping` with `ended: "runtime_lost"` and Resume or Relaunch |

## 8. Limits

| Limit | Value |
|---|---|
| Open terminal views per window | 1 in Phase 1 |
| KSP connections per app | 2: one control, one terminal |
| Resize debounce | 100 ms |
| Reconnect backoff | 100 ms doubling to 2 s |
| Command retry interval | At least 1 s [M4 §7.3 rule 5] |
| `terminate` `grace_ms` | 5,000 |
| Header re-reads per agent | One in flight; further events mark it dirty |
| Committed status event to header display | p95 under 300 ms [MP §5.2 "Attention/status"] |
| Reconnect after UI kill to usable focused pane | Under 1 s [MP §5.2]. Measured at outline 2.6 on this view |

## 9. Failure behavior

| Failure | Behavior |
|---|---|
| Daemon unreachable at launch | Window opens with M13 §8 remediation; the view shows "Coordinator unavailable" |
| `E_NOT_READY` (`recovering`) | Reads render; commands wait for `daemon.state` `ready`, under section 6.5. On `session.attach`: retried on the reconnect backoff until kairosd answers for the session, without using up its attempts (KAI-240) |
| Snapshot hash or dimension mismatch | M3 §9 stage 4: discard and restart at stage 2 |
| `E_SNAPSHOT_UNFAITHFUL` after 3 tries | Banner with the reason; terminal left blank; header still live. The retried request is the one that failed: a refused `session.attach` leaves the connection unattached, so it is retried as `session.attach` on the reconnect backoff (section 8), honoring M3's per-reason `retryable`; a failed `terminal.snapshot` is retried as `terminal.snapshot`. The view never sends `terminal.snapshot` on an unattached connection |
| Renderer falls behind the stream | `resync`; re-snapshot. The agent never stalls [MP M3: "a slow viewer … never stalls an agent"] |
| `E_LEASE_HELD`, `E_LEASE_FENCED` | Section 5.3 |
| `E_HOST_LOST` on `session.attach` | Section 5.5, "A transient host-link reconnect": bounded retry on the reconnect backoff; `host_error` `E_AUTH` and the last attempt render the ended state |
| `E_LIMIT_CONNECTIONS` on `openTerminal` | `closed` with `limit`; the view shows the error and offers Retry; nothing else is affected |
| `E_IPC_DENIED`, `E_IPC_SENDER` | Logged as a bug; the action fails visibly |
| Agent moved to another task | Impossible by M8 §3.2; `agent.get` would show it, and the view follows the agent ID |

## 10. Success criteria

Suite `desktop-slice` (`apps/desktop/test/`, driving the dev and packaged Tauri app against a real `kairosd` and host, through a test driver chosen at outline 0.7; Tauri documents macOS WebDriver testing through an embedded server, while `tauri-driver` covers only Windows and Linux (not verified), M13 §13) runs on macOS through the local CI script. Rows marked heavy run on Mac16,8 under the quiet-state protocol through `pnpm run heavy`.

- **Deterministic CI.** CI never runs a live provider. Codex rows replay a recorded Codex TUI byte stream through the generic adapter (a scripted CLI that writes the recording). A live Codex attach is a manual step of outline 1.11, under the maintainer's account rules.
- **Outline 2.6 gates (KAI-062).** `apps/desktop/test/live/m15-uikill-reconnect.mjs` is master plan §5.2's "Reconnect after UI kill" on the Tauri probe app with `kairos-term` as the model. Each of 30 trials SIGKILLs the app and starts it again with no click. It times the renderer's first `ksp_open` to the first rendered keystroke echo in the focused pane (SC6's span; p95 against 1 s and its 2× band, evidence only in a named quiet window). The correctness rows count at any time: the grid equals the model at the same `seq` in every view, the lease is held without a click, 0 skipped or doubled `seq`, and the other views attach. Its `--flood-mib 30` phase is M15-C2's dynamic half: WebContent RSS, `head_seq` progress, and the view catching up under a 30 MiB flood. `--inject-gap` is its negative check. It can stand in for SC6's Electron four-pane rig (KAI-084). The end-to-end flood through the host, model, and `kairosd` is `conformance/terminal/flood-e2e.mjs` (M3 §12.1).
- **Kill matrix.** M15-C6 reuses KAI-010's kill matrix in `conformance/survival/`, with the real app in place of `client/ui-stub.mjs`. Today the matrix starts the stub with one spawn call (`kill-matrix.mjs:172`, in its component adapters at line 94), so it first needs a UI choice such as a `--ui` flag. KAI-010 owns that folder and makes the edit when M15-C6 needs it.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M15-C1 | Attach is faithful in real xterm `[MP]` | 20 of 20 snapshot attaches to sessions running vim, less, htop, and the recorded Codex stream give a visible grid equal to the headless model cell by cell; vim still answers keyboard and SGR 1006 mouse input after attach | M3's grid comparison against the live xterm buffer | 1.9a; P2; M3 §9 |
| M15-C2 | Bytes stay out of React state; flow control holds `[MP]` | A static check finds 0 terminal byte types in React state or props. Under a 30 MiB flood the renderer heap stays under 200 MiB, acks come only from the write callback, and the host's `head_seq` keeps advancing | Static check plus flood fixture | 1.9a; master plan M15 |
| M15-C3 | Input respects the lease `[MP]` | 1,000 typed keys with the lease: 0 lost, 0 duplicated. Without the lease: 0 input frames sent. With a CLI holding the lease: 0 automatic takeovers in 50 opens, and 50 of 50 clicks on Take over succeed | Fixture with a CLI attach | 1.9a; master plan M15 input routing |
| M15-C4 | Reattach is exactly once and keeps input | 20 trials each of resync, `seq` gap, connection drop, `kairosd` restart, and app relaunch. After each: the grid matches the model, 0 skipped and 0 doubled `seq`, and drops under the ring cap take the tail path. With no other client acquiring, the view holds input again without a click in 20 of 20, and shows no "taken by another client" or "held by another client" message. After resync and gap trials it sends 0 `lease.acquire`. Input typed but not acknowledged when the connection drops is discarded with the notice and resent 0 times, 20 of 20 | Fixture with fault injection | 1.9a; M3 §9; M4 §6.4; outline 2.6 input |
| M15-C5 | Header status is truthful `[MP]` | 100% of header renders over the M8-C10 and M20-C2 fixture sequences show source and age; 20 of 20 expired statuses render stale; `formatStatus` output equals the CLI's for 100% of fixture views; an attention record raised during a forced 2 s disconnect renders after reconnect in 20 of 20 | UI snapshot test; formatter comparison; disconnect fixture | M20-C5 (app header row); M8-C11 |
| M15-C6 | Closing the view or the app spares agents and frees the lease `[MP]` | 10 trials each of view close, app quit, app SIGKILL, and renderer crash. Agent PID and `runtime_epoch` unchanged; heartbeat gap at or under 1 s (M1-C2's measure). After each, a CLI `lease.acquire` with `takeover: false` succeeds, 10 of 10. After relaunch, the view reattaches with M15-C1's fidelity. One more trial set: an agent that exits while the app is closed shows its `StatusView` and the section 5.5 message, 10 of 10 | KAI-010 kill matrix with the real app | §5.1 rows 1 and 2; M4 §6.4; F2 "closing a view never kills the agent" |
| M15-C7 | The bridge stays narrow | 20 of 20 renderer attempts at `agent.report` and `attention.set` `op: "raise"` get `E_IPC_DENIED` from the Rust core, and none reaches the socket; a command call from another webview or a foreign origin is refused (Tauri's capability check or `E_IPC_SENDER`); M13-C10 still passes in the packaged build | Bridge fixture; packaged probe | Master plan §2.2; M13 §9.3; AP-D5-1 |
| M15-C8 | No focus stealing `[MP]` | 100 attention records and 100 status changes raised while the user types in the terminal: 0 focus changes, 0 lost keystrokes, 0 view switches | UI test | M20-C7 (app run); master plan M20 |
| M15-C9 | Journaled commands never double | 20 Resumes and 20 Relaunches held open past 30 s by an injected delay: exactly 1 new runtime each, the button disabled throughout, and every retry carrying the original `command_id`. 10 operations forced into `review`: 0 retries after the first `review` response, and the button shows "Needs a human" | Fixture with an injected operation delay | M4 §7.3 rule 5; P1 "never creates a duplicate agent" |
| M15-C10 | The status marker records exactly what was shown | 50 marks from the header and 50 from the M16 row context menu: 50 + 50 `status_feedback` rows, each with `shown` equal to the rendered `StatusView`. After each mark, keyboard focus is back in the terminal, with 0 lost keystrokes. A canary string written to the terminal and the transcript appears in 0 records. A failed send shows "Mark not saved", 10 of 10 | UI test with a canary fixture | AP-D5-6; M10 §5 rule 3 (no prompt contents) |

### 10.1 Master plan gate map

| Gate | Phase 1 refinement here | Later |
|---|---|---|
| §1.1 F1: Dockview panes move, resize, hide, restore without restart, lost draft, stale dims, or layout loss | None | Phase 3, outlines 3.2 and 3.3 |
| §1.1 F1: WebGL renderer on visible terminals only | None (DOM only in Phase 1, section 5.2) | Phase 3, outline 3.2 |
| §1.1 F2: status shows in the agent panes always | M15-C5 on the Phase 1 header | Phase 3 panes |
| §1.1 F2: closing a view never kills the agent; notifications never steal focus | M15-C6, M15-C8 | Phase 3 panes |
| §1.1 F2: `claimed_outcome` separate from verified evidence | Section 6.1 completion row | |
| §5.1 "Terminal view closes", "UI exits or crashes" | M15-C6, M15-C4 | |
| §5.2 "Reconnect after UI kill", focused pane usable under 1 s | This view is the pane outline 2.6 measures | Outline 2.6 gate |
| §7 Phase 1: one native agent terminal | M15-C1 to M15-C4 | |
| P1: never a duplicate agent | M15-C9 | |
| Outline 1.9a gate | M15-C1 to M15-C10 | |

## 11. Master plan trace

| Master plan M15 text (§3, lines 427-436) | Here |
|---|---|
| Purpose: live terminal plus status, plan, and evidence in one composable unit | 1 (terminal and status); plan and evidence: Phase 3, not specified here |
| Owns: xterm.js visible terminal instances | 2, 5 |
| Owns: agent header (identity, status source and age, attention state) | 6 |
| Owns: pane-level actions (attach input lease, terminate, resume) | 5.3, 6.3, 6.5 |
| WebGL on visible terminals only, released on hide; DOM fallback on context loss; force-DOM setting | 5.2: DOM only in Phase 1. The rest: Phase 3, not specified here |
| Terminal bytes outside React state; IPC transfers batch; acks through xterm write callbacks | 3.2, 5.1 rule 4, M15-C2 |
| Input routing respects the writer lease; one holder; takeover explicit and audited | 5.3, M15-C3, M15-C4. Audit: outline 2.6 |
| Every status badge renders source-ranked observations with source and age; stale renders as stale | 6.2, 6.4, M15-C5 |
| MVP items: F1, F2 (surface), F3 (feeds) | 10.1. F3 feeds: [M16](m16-sidebar-tracker.md) reads the same events and formatter |
| §2.2: capability-scoped commands, Rust-side caller checks, and the KSP allowlist | 3, 4, M15-C7 |
| §5.1: view close and UI exit spare agents | 7, M15-C6 |
| M20 Terminology: the agent panes are attention surfaces | 6.1, 6.6 |
| P1: never a duplicate agent; failed launch visible | 6.5, M15-C9 |
| P2: snapshot install, exactly-once tail, replay never answers device queries, slow viewers re-snapshot | 5.1, 5.4, M15-C4 |

## 12. Seam checks (SC4)

All at the pinned commits.

| Seam | Checked against | Result |
|---|---|---|
| Role and calls | M4 §5.2 role table: `desktop` may use Identity, Sessions, Terminal, and State except `attention.set` `raise` | Consistent. Section 4 uses only those |
| Capabilities | M4 §5.3 capability table: `terminal.stream` for `session.attach`; `event.push` for unprompted events | Consistent. The terminal connection asks for `terminal.stream`, the control connection for `event.push` |
| Connection limits | M4 §8.1 `max_connections` 64; `max_subscriptions` 64 per connection | Consistent. Phase 1 uses 2 connections and closes a view's connection with the view (section 3.1) |
| Lease lifetime | M4 §6.4 lease rules 2, 3, and 6. Rule 2: "If the caller already holds it on this connection, the acquire is idempotent: it succeeds with or without `takeover` and returns the current `lease_gen` unchanged". a lease ends when its holder's connection closes; "closing the connection is the release" | Consistent. Sections 3.1, 5.3, 5.4, and 7. Section 5.4 sends no acquire on same-connection reattaches, which rule 2 also allows |
| Adoption | M1 §7 line 223, row 1: "Adopt; raise `lease_gen`" | Consistent. Section 5.4 re-acquires after a new epoch |
| Identity reads | M4 §6.2 `AgentView` (`runtime: Key \| null`) and its "M8 owns the `status` enum" rule; M8 §4 lines 112-113 | Consistent |
| Attach | M3 §9 lines 337-346 stages 1-8; M4 §6.3 `session.attach` rule ("not a mutation") | Consistent. Section 5.1 adds rules on top only |
| Commands | M4 §7.3 rule 5 (`E_IN_PROGRESS`, `review`); §6.3 `session.create` row (`E_IN_PROGRESS` after 30 s) | Consistent. Section 6.5 |
| Relaunch versus resume | M4 §6.3 `agent_id` rule; M8 §6.3 lines 238 and 242 | Consistent. Relaunch is offered for any provider when Resume is unavailable |
| `StatusView` | M8 §8.5 lines 389-399, `corroboration` at line 395 | Consistent |
| Stages | M8 §5.2 line 159 | Consistent |
| Acknowledge role | M20 §4 lines 128 and 137 | Consistent. M15-C7 also refuses `raise` from the renderer |
| Rendering rules | M20 §7 lines 189-195 | Consistent. Section 6.2 |
| Load and resubscribe | M4 §7.5 cursor-expiry rule (subscribe from the head, then read; re-read each aggregate) | Consistent. Section 6.4 and [M16](m16-sidebar-tracker.md) §3.1 |
| Shell and process model | M13 §8 lines 254-262; §9.1 lines 270-278; §9.3 lines 306-327 | Consistent, given AP-D5-1 adds the port table and the load calls. CSP unchanged. [Superseded 2026-11-23, KAI-073: M13 §9 now describes the Tauri bridge and CSP; outline 0.7 re-checks this seam.] |
| UI-exit survival | M1 §5.2 line 143 ("Quitting the desktop app sends `kairosd` nothing"); M1-C2 line 347; KAI-010 SC6 | Consistent. M15-C6 reuses M1-C2's measure and adds the lease check |

## 13. Open questions

| Question | Owner | Gate |
|---|---|---|
| AP-D5-4: does outline 1.9 own `formatStatus`? | KAI-024 (M20 §7), KAI-021 | Outline 1.9 |
| `status.feedback` (AP-D5-6): the M4 row and the master plan table edit (KAI-021, KAI-022), and its body and the `status_feedback` table (M10, M5) | KAI-021 assigns | Outline 1.8 for the endpoint; 1.9a for the marker |
| Does xterm's DOM renderer need `style-src 'unsafe-inline'`? M13 §9.1 line 278 allows it only with a recorded test | Outline 1.9a | M13-C10 |
| Should the view drop its terminal connection on blur, so a CLI can type without a takeover? Assumption: no; the lease follows the open view | Measured in 1.11 | Outline 2.6 policy |
| Which provider does Launch default to? Assumption: `codex` [MP: Codex first], with `generic` selectable | The maintainer, at 1.11 | Outline 1.11 |
| HR-K22-2: the maintainer may override the lease rules (M4 §6.4). If she does, sections 3.1, 5.3, and 7 change | The maintainer | None; the rule is in force |

## 14. Later-phase content (Phase 3)

### 14.1 Shipped in outline 3.2 and 3.3 (KAI-119, 2026-12-02)

**WebGL renderer (outline 3.2).** `src/renderer/terminal-renderer.ts` decides which renderer draws each terminal; `TerminalView.tsx` drives it.

| Rule | Behavior |
|---|---|
| Visible only | The pinned and patched `@xterm/addon-webgl` 0.19.0 loads only while the view is on screen: its panel is visible, it intersects the viewport, and its box measures more than zero. Hiding the view disposes the addon, which returns xterm to its DOM renderer and frees the GL context. The terminal model and its connection stay |
| Context cap | At most 8 views hold a context at once [Proposed] (`WEBGL_CONTEXT_CAP`: Supervise's six tiles plus two panels). A ninth visible view stays on DOM and takes the next context freed. The WebKit and WebView2 engine caps are still unmeasured (M13 section 13) |
| Context loss | A lost context drops that view to DOM for the rest of its life |
| No WebGL2 | An activation that throws marks WebGL unsupported for the window; every view uses DOM |
| Force-DOM | Settings, "Use GPU (WebGL) rendering for visible terminals", is per device (`localStorage` `kairos.terminal.forceDom`) and switches live views at once. The phone's Settings has the same control |

Tests: `apps/desktop/test/terminal-renderer.test.mjs` (hide and show, loss, unsupported, force-DOM, the cap with 30 views, a late addon).

**Four-panel move test (outline 3.3, F1's release gate).** `apps/desktop/test/four-panel-move.test.mjs` runs `test/live/four-panel/four-panel.mjs`: the real renderer in headless Chrome (WebGL on SwiftShader) against the in-memory demo daemon. A live agent terminal, an editor holding an unsaved draft, the task plan, and the preview are moved, resized (groups and the window), hidden (behind a tab, and by maximizing another group), restored, closed and reopened, then the page reloads. Its 23 steps each check:

- **No agent restart.** The session keeps its `runtime_epoch` and state, `head_seq` only grows, and the app sends no `session.create`, `session.terminate`, or resume.
- **No lost draft.** The draft store holds the typed text, and the editor shows it whenever it is on screen.
- **No stale dimensions.** A visible terminal's grid equals what its box fits, and the PTY has the same size. A hidden or zero-size terminal never resizes the PTY and holds no WebGL context.
- **No layout loss.** Every panel is open and in the saved layout, and a reload restores the same groups.

Limits: the demo daemon runs in the page, so agent identity is checked up to the reload, and the reload checks layout and draft. No preview panel kind exists yet (M19), so the preview is the Prototype template's placeholder, checked for no remount. ci:fast runs the test when the workbench, terminal, editor, or demo files change.

### 14.2 Terminal appearance, click to move, and selection (KAI-128, 2026-12-03)

`src/renderer/terminal-appearance.ts` holds how desktop terminals look. `src/renderer/terminal-click-cursor.ts` turns a click into cursor keys. `TerminalView.tsx` applies both, and Settings › Terminal (`queue/TerminalSettings.tsx`) edits them.

| Rule | Behavior |
|---|---|
| Storage | Per device: `localStorage` `kairos.terminal.appearance`, validated on read. A change restyles every open desktop terminal at once. A new font, size, or line height resizes the PTY to the grid that now fits (`terminalDimensions` measures with the configured font) |
| Default theme | "Match Kairos" takes `--fq-bg`, `--fq-text`, and `--fq-accent` from `theme/tokens.css`. The background is `--fq-bg` moved toward black by 30% in dark mode and by 4.5% in light mode. ANSI colors come from the app's status colors. The theme follows an OS appearance change, a forced `data-theme`, or a new Settings › Appearance › Background (`data-background`, KAI-131) |
| Options | The themes are Match Kairos, Midnight, Paper, and High contrast. Background, text, cursor, and selection colors can each be overridden. Also editable: the font (a menu, or a custom CSS font list), the size (9 to 24), the line height (1 to 1.6), the cursor (block, bar, or underline, blinking or not), and click-to-move |
| Click to move | A plain click on the cursor's logical line (rows joined by xterm's soft wrap) sends one left or right arrow per character, with SS3 arrows under DECCKM. A wide character takes one arrow. A click past the end of the text stops at the end. Nothing is sent for a click on another row (up and down would recall history in shells and Claude Code), after a drag, for a double-click, with a modifier key, while the app has turned on mouse tracking, or without the writer lease |
| Selection | Drag, Shift-click, double-click, and triple-click are xterm's own. Each theme sets the selection colors. Option-drag selects inside mouse-tracking apps (`macOptionClickForcesSelection`). ⌘C copies a selection, and ⌘A selects the buffer |
| Phone | Follow mode (the phone) keeps its own look and font fitting; none of this applies there |

Claude Code (probed 2026-12-03) shows the real terminal cursor at its input caret, so click-to-move works in its prompt row. A multi-row prompt is drawn with hard line breaks, so a click on another of its rows does not move the cursor.

Tests: `apps/desktop/test/terminal-appearance.test.mjs` and `apps/desktop/test/terminal-click-cursor.test.mjs` (a real xterm buffer in node).

**App background (KAI-131, the maintainer 2026-12-04).** Settings › Appearance › Background picks the app's neutral colors: presets (Sage, Kairos's own and the default; Neutral; Liquid Glass, below; Graphite; Slate; Zinc; Steel; Midnight; Mauve; Stone; Sand; Black and white) or Custom, any color for dark and any for light. Each option is drawn as a small queue card in its colors for the appearance on screen. The tab opens on the cards alone; picking one unfolds the Dark and Light color fields (with a Hide link). `theme/background-theme.ts` derives every neutral token (window, sidebar, cards, chrome, gray text, idle and low-priority grays) from the one background color in OKLCH, with tokens.css's lightness steps in the background's hue. Presets keep text at 7:1 contrast or better, and any custom color keeps it at 4.5:1 or better. Sage emits no CSS. Any other choice is one `<style>` element scoped per appearance, plus `data-background` on `<html>`. It is stored per device in `localStorage` `kairos.appearance.background`. Accent, status, and semantic colors are unchanged. The phone keeps its own theme. Tests: `apps/desktop/test/settings-background.test.mjs`.

**Liquid Glass (KAI-223, the maintainer 2026-12-15).** A Background preset, listed after Neutral: Neutral's gray as tinted glass, so the apps behind the window show through, terminals included. **Glass opacity**, a slider under the grid while Liquid Glass is chosen (10% to 100% in 5% steps, default 80%), is stored with the background as `glassOpacity` and marked on `<html>` as `data-glass-opacity`. Exactly one layer carries the tint: `--fq-window` on `<body>`, Neutral's background at that opacity. Cards, sidebar, and chrome are faint white or black steps (`stepOver`, background-theme.ts) that give Neutral's shades at 100% and the same steps at any opacity, so the hue never shifts. `--fq-bg` and every text color stay opaque; menus, sheets, popovers, and sticky bars cover text, so they are solid. Terminals paint no background, custom colors included (`terminalOptions`), so the slider never restyles them; only a light theme in a dark window, or the reverse, keeps its own at that opacity, so its text stays readable. xterm's WebGL renderer is patched (`patches/@xterm__addon-webgl@0.19.0.patch`) so dim and italic cells do not paint the default background again, solid. At the default, body text keeps 4.5:1 or better over the worst desktop (white behind dark, black behind light) and muted text 3:1; lower settings trade that for transparency, by the person's choice. **Cost rule:** `theme/glass.css` uses no backdrop-filter, filter, text-shadow, or gradient, because a window-sized blur re-renders with every terminal write. Full-window pages (Settings, Schedule, Analytics, task map, remote access) hide what they cover instead of frosting it. `theme/glass-window.ts` calls `window_glass` (M13) to make the native window transparent and sets `data-glass-window` only once that succeeds, so a host without it stays opaque. Windows and Linux need only a transparent window, with the same CSS. Opaque backgrounds (Advanced) turns everything solid. Tests: `apps/desktop/test/settings-background.test.mjs`, `apps/desktop/test/terminal-appearance.test.mjs`.

**Highlight color (KAI-131, the maintainer 2026-12-04).** Settings › Appearance › Highlight color sets the app accent: the color behind `--fq-accent`, `--fq-accent-text`, `--fq-accent-soft`, `--fq-on-accent`, and `--fq-focus-ring`, which primary buttons (the queue's New Agent button among them), selection, toggles, links, focus rings, and the "Match Kairos" terminal's selection read. The choices are Blue (tokens.css's own, the default, which emits nothing), Apple's other system colors (Indigo, Purple, Pink, Red, Orange, Yellow, Green, Teal, Graphite; dark and light values each), or Custom, any color. `theme/highlight-color.ts` keeps the fill as chosen; the link color is the same color, moved in OKLCH lightness only where it must, until it reads at 4.5:1 on the window and on cards of the chosen background, so the sheet (`<style id="kairos-highlight-color">`) is rewritten whenever the background changes; text on a fill is white where it reads at 3:1, else near-black. The choice is per device (`kairos.appearance.highlight`) and sets `data-highlight` on `<html>` for the terminal's observer. The agent status colors (Working's blue and the rest) stay with Accent colors.

### 14.2 Still later

- **Dockview panel hosting** (outline 3.2): the header and view inside M14 panel kinds `agent` and `terminal`; Supervise mode's default layout.
- **Several visible panes** and hidden panes that release renderer and GPU resources while the model stays. One terminal connection per view scales to them within `max_connections`.
- **Plan and evidence in the pane**, with M18's viewers.
- **Takeover audit and policy** (Phase 2, outline 2.6, with M4 and M1; listed here because M15 consumes it).
- **The 30-session display latency point** for M20-C6, with M16.
