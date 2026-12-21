# M16: Sidebar task tracker (Phase 1 part)

**Status:** Phase 1 partial contract, draft 2026-11-15 (KAI-028), revised the same day for the D5 cold review (KAI-027 `cold-review-d5.md`; dispositions in KAI-028 `evidence/d5-dispositions.md`). **HR-D5-1 decided: Option A** (the maintainer, 2026-11-15). Outline item 1.9a, "Minimal usable-slice app", builds it; KAI-021 adds the item to the outline. No Kairos code implements this file.

**Thresholds.** Every number is `[Proposed]` unless that number is itself marked `[MP]`. In section 9, `[MP]` beside a criterion's name marks the claim the master plan makes, not the numbers in its Threshold column.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs are proposals in the KAI-028 evidence folder (`amendment-proposals.md`: HR-D5-1, AP-D5-1 to AP-D5-5), never silent edits.

**Pinned sources.** One commit per module, the same as [M15](m15-agent-panes.md): `main` at `f7892e3` for the master plan, outline, M1, M13, and code; M4 at `a36c8c6` (KAI-022 branch), cited by section and rule or row name only; M8 and M20 at `4cb87a3` (KAI-024 branch). Every citation below is at these commits, with line numbers exact at the pin. The section and item names are the stable anchor as M4 and M20 move (M15's header has the details). At M4's tip `0b9a705`, `attention.list` sits in M4 §6.1's "Proposed rows, not in force" table with P-1 and AM4-02. It comes into force only when the maintainer approves the combined master plan table edit.

**Consumers.** Outline 1.9a builds sections 3 to 8. Outline 1.11 runs "project/task selection" on it. Outline 3.4 grows it into the queue rail and completes this document.

**Scope.** Phase 1 builds **project and task selection**: a list of projects, their tasks, and each task's agents with status and open attention counts, plus the actions that open an agent's M15 view and launch a new agent. Everything else in master plan §3 M16 is Phase 3, not specified here (section 13): queue operations (reorder, pin, archive), dismissed-session handling, the compact queue window, and the 30-session no-polling-storm gate.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS. Nothing here is OS-specific. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Depends on.** [M13](m13-desktop-shell.md) §9.3 for the bridge, widened by AP-D5-1. M4 for Identity reads, paging, commands, and the event cursor. M8 for task status, stages, `StatusView`, and events. M20 for attention records and their events. M15 for the shared formatter, the command rule (M15 §6.5), and the view it opens. KAI-024's P-1 for `task.list`. M20's proposed `attention.list` (P-7, from AP-D5-5) for host-scoped attention.

**Evidence labels.** "Read" means I read the named file at the pinned commit on 2026-11-15. Nothing in this file is tested. Section 11 records each seam check with file and line.

## 1. Purpose

M16 is where the operator picks what to look at. In Phase 1 it answers three questions at a glance: which tasks exist in this project, which agents run under each, and which of them need the operator now. Each answer shows how Kairos knows it, and how old that knowledge is.

The list is a projection of the coordinator's durable state [MP M8: "The sidebar tracker (M16) and every report (M11) are projections of this spine"]. It reads; it never polls.

## 2. Owned state

| State | Location | Lifetime |
|---|---|---|
| List projection: projects, tasks, agents, `StatusView`, open attention per agent | Renderer memory | Rebuilt at every load (section 3.1) |
| Host-scoped attention records | Renderer memory | Rebuilt at every load (section 4.3) |
| The app's event subscription and its `load_id` | The bridge: the Rust core holds the control connection, and the TypeScript client holds `load_id` ([M15](m15-agent-panes.md) §3.1, [M13](m13-desktop-shell.md) §9.3) | Until the next `beginLoad` or app quit. Not persisted in Phase 1 |
| Selected project and task | Renderer `localStorage` | A UI preference |
| Per-aggregate re-read state (in flight, dirty) | Renderer memory | Section 3.3 |
| In-flight Launch per task: `command_id`, phase | Renderer memory | Until a terminal outcome ([M15](m15-agent-panes.md) §6.5) |

Nothing here is durable product state. Order, pins, and archive state are Phase 3 queue operations.

## 3. Loading: subscribe, then snapshot

### 3.1 The load contract

This crosses the boundary between M13's Rust core and the webview, so the bridge gains two things (AP-D5-1, now in [M13](m13-desktop-shell.md) §9.3).

```ts
interface KairosBridge {
  // … M13 §9.3 as written, plus:
  ksp: {
    beginLoad(): Promise<{ load_id: string }>
    onEvent(listener: (msg: LoadMessage) => void): () => void   // replaces M13's onEvent(KspEvent)
  }
}
type LoadMessage =
  | { kind: "event", load_id: string, event: KspEvent }
  | { kind: "reload_required", load_id: string,
      reason: "connection_lost" | "daemon_epoch" | "cursor_expired" | "overrun" | "buffer_full" | "daemon_ready" }
```

**One load, in order.** This follows M4 §7.5's cursor-expiry rule: subscribe from the head first, then read.

1. The renderer registers `onEvent` before anything else.
2. The renderer calls `beginLoad`. If an earlier subscription may still be live on the control connection, the bridge first replaces it: the Rust core closes that connection and opens a new one. M4 has no `event.unsubscribe`; a subscription ends only by `event.overrun` or when its connection closes (M4 §7.5). That is the same rule as M15 §3.1's terminal connections. Commands in flight on the old connection retry under M15 §6.5. The bridge then sends `event.subscribe` with `after: null` and `types: null`, and resolves with a new `load_id` once the response arrives. From then on, the bridge forwards every event tagged with that `load_id`.
3. The renderer queues forwarded events and reads the snapshot (section 3.2).
4. The renderer then drains its queue through section 3.3, and handles later events as they arrive.

Nothing committed after step 2's subscription is lost. An event may repeat a change the snapshot already shows; section 3.3 makes that harmless.

**Restarts.** The bridge sends `reload_required` when its subscription is no longer gap-free:
- the control connection was lost;
- `hello` showed a new `daemon_epoch`;
- `kairosd` answered `E_CURSOR_EXPIRED`;
- `kairosd` sent `event.overrun`.

The renderer sends nothing more for that `load_id`, and calls `beginLoad` again. The renderer also restarts a load itself when its own queue passes `event_queue_max` (1,024, M4 §8.1 `event_queue_max`) during step 3. Events tagged with an old `load_id` are dropped. [M15](m15-agent-panes.md) §6.4 re-reads the header on the same signal.

**A kairosd still recovering (KAI-233).** After a restart the app can reconnect seconds before kairosd is ready. `event.subscribe` then answers `E_NOT_READY` and the load fails: the old rows stay, marked stale, with no live updates. When `daemon.state` reports `ready` on that connection, the bridge sends `reload_required` with `daemon_ready` and the list loads again. Until a load succeeds, the re-read after a user's own action (Play, for example) still runs.

**Renderer reload or crash.** A new page cannot trust what the old one saw, and the bridge's TypeScript client restarts with it. Every renderer load starts at step 1. The Rust core ends the old subscription by closing the old page's control connection, when the webview reloads or its web content process ends (M13 §9.3 relay rule 6), or when the new page calls `beginLoad`. After an `event.overrun` or a lost connection, the old subscription has already ended, so the bridge subscribes on the current connection without replacing it. Each replacement leaves at most 1 live subscription, under `max_subscriptions` (64 per connection, M4 §8.1).

**Why not resume from a cursor.** The renderer keeps no cursor across loads, so every load is a full snapshot of one project. That costs one project's reads (section 7) and removes every resume edge case from Phase 1. Persisting the cursor is a section 12 question.

### 3.2 Snapshot reads

| Step | Endpoint | Result |
|---|---|---|
| 1 | `project.list`, paged by `next_cursor` | Every project |
| 2 | `task.list` for the selected project (P-1; AP-D5-2), open tasks only | That project's open tasks |
| 3 | `task.get` for each listed task, at most 8 in flight | Task status and revision, its agents, each agent's `StatusView`, and open attention records ([M8](m8-task-agent.md) §4 line 112; [M20](m20-attention.md) §4 line 130) |
| 4 | `attention.list` with `scope: "host"`, `open: true`, paged (M20 §4 line 131, P-7, approved by the maintainer 2026-11-15; AP-D5-5) | Open `host_unresponsive` and `unmanaged` records |

- **Only the selected project loads in full.** Other projects show their name alone until selected.
- **All (KAI-187, the maintainer 2026-12-11).** The built-in All project, first in the menu above a divider, is the exception: step 2 sends `task.list` with no `project_id`, so every project's open tasks load, and events from any project apply. Each card names its project; All's own tasks need no label. All keeps its own remembered sort, Priority by default. Its bound is 500 open tasks in total; each project keeps its 200.
- **Closed tasks load lazily**, when the user expands the "Closed" group (section 4.1).
- **Bound.** Phase 1 supports up to 200 open tasks in the selected project, loaded in under 2 s at p95 (section 7). P-1 may let `task.list` return each task's agents and `StatusView`, which would remove step 3's per-task reads (section 12).

### 3.3 Applying events

Each `event` is a signal to re-read, never a delta to apply blindly (M4 §7.5).

**Routing.** M4 events carry `aggregate_type` beside `aggregate_id` (M4 §7.5, "Which entity an event names"). M8 §10 and M20 §6 name each event's aggregate, and every task-scoped payload carries `task_id`. Every `attention.*` payload carries `scope`, `agent_id`, and `task_id`, null for host records (M8 line 435; M20 §6 line 163). So M16 needs no lookup map:

| Event | Re-read |
|---|---|
| Aggregate `project` | `project.list` |
| Any event whose payload `task_id` is in the selected project's projection | `task.get` for that `task_id` |
| `task.created`, or an `agent.created` with an unseen `task_id`, in the selected project | `task.list` for the selected project, then `task.get` for new IDs |
| `attention.*` with `scope: "host"` | `attention.list` (snapshot step 4) |
| `agent.status_confirmed` | No re-read. The payload's `confirmed_at` (M8 line 447) updates the age. It is a full value, not a delta |
| A `task_id` outside the selected project, or any other event | Ignored |

A later load restart repairs any miss.

**Coalescing.** One re-read per aggregate is in flight at a time. Events that arrive during it mark the aggregate dirty, and one more re-read follows. A burst of 100 events for one task therefore costs at most two reads.

## 4. Rendering

### 4.1 Project and task rows

- **Projects** in `project.list` order, which is creation order (M4 §6.2 paging rule).
- **Tasks** sorted by `order_key` ascending [M4 §6.2 `TaskView.order_key`]. The comparison is ordinal by UTF-16 code unit (JavaScript `<`), never locale-aware, so every machine shows the same order. Phase 1 displays the order; it cannot change it.
- **Task status badge**: `backlog`, `in-progress`, or `qa` [MP M8 stage mapping; M8 line 144].
- **Closed tasks.** `resolved` and `cancelled` (KAI-024 P-2, pending) render in a collapsed "Closed" group. It loads when expanded, and offers no Launch.
- **Labels are labels.** Titles render as text; every action uses IDs.

### 4.2 Agent rows

Each task row lists its agents. An agent row shows:

| Field | Rule |
|---|---|
| Provider and agent title | From `task.get` |
| Stage badge | M8's nine stages, verbatim [MP] (M8 line 159) |
| Status | M15's `formatStatus(view, now)` (M15 §6.2): state, source, and age, plus `stale`, `unverified`, and `running, activity unknown` per M20 §7 rules 1 to 3 (M20 lines 189-191). A `waiting_input` agent reads `idle` (turn ended, ready for the next prompt) or `question` (it asked something) by M8 §8.5's `wait_reason`, and `waiting_approval` reads `needs approval` (KAI-105). The pill and Supervise tiles use the same text. KAI-127: the row passes the agent's attention records, so an unviewed turn end reads `ready for review` (green) and a viewed one `idle` (gray); colors follow M15 §6.2's `statusTone` table (blue working, orange needs you, green ready for review, gray idle, red error). The row's context menu offers "Status wrong?" and "Status is right", the same marker as M15 §6.2, with `surface: "sidebar"` (AP-D5-6). Opening it never changes selection |
| Open attention | Count of the open records that still call for the user, and the most urgent one's word in the status line's words (KAI-118's `attentionWord`), such as `1 · needs approval`, in that record's color (KAI-127: red, then orange, then green; `attentionSummary`, `leadAttention`). A `waiting_input` record reads `ready for review` until viewed, or `question` when its reason is `question`, so the badge never contradicts the pill. A turn end the user has viewed no longer counts (`attentionCounts`); acknowledged approvals, questions, and blocks still count until resolved (M20 §4). The task card's attention mark, the compact queue, Supervise's count bubble and page dot, and the phone's Tasks badge use the same count and color |
| Completion | "completed" only for a `verified: true` completion; "claimed, not verified" otherwise (M20 §7 rule 4) |
| Task orchestrator | KAI-236: the agent whose `role` is `orchestrator` has an icon at the row's bottom right, and in a strip at the bottom of its Supervise pane. Dragging it onto another agent of the task sends one `agent.update` with `role` and `role_from`; a click shows who has been told, with Hand over and Remove role; the row's ⋯ and right-click menus and the pane's menus make or remove the orchestrator. New Task's Orchestrator checkbox, beside Launch an agent now, launches with `provider_options.role: orchestrator`; when the launch joins a task that already has agents, `agent.update` then appoints it so they are told. Read-only on the phone ([M8](m8-task-agent.md) section 5.2) |
| No status known | "status unknown". Never a guessed state [MP M16: "unknown stays unknown"] |

Ages tick from the local clock once a second, with no request.

### 4.3 Host-scoped attention

M20's host-scoped records (`host_unresponsive`, `unmanaged`) have no task (M20 §3.2 line 60).
- They render in one banner above the list, with the count, the newest summary, and an Acknowledge action.
- They load in snapshot step 4 and update on `attention.*` events for host records.
- The banner offers no Terminate. `session.terminate` needs a `Key`, and an unmanaged session has no durable record (M1 §7: "Do not adopt; raise attention; never terminate automatically"). The banner instead shows "Unmanaged session `<session_id>`: inspect or end it from the CLI" and links to the remediation.

## 5. Actions

| Action | Endpoint | Rule |
|---|---|---|
| Select a project | `task.list`, then `task.get` per task | Section 3.2 |
| Open an agent | None here | Opens the agent in [M15](m15-agent-panes.md). The previous view's terminal connection closes, which ends its lease (M15 §3.1) |
| New agent on an open task | `session.create` with `task_id`, `agent_id: null`, `provider`, `provider_options`, optional agent `title` and `description`, and the view's dims | Under M15 §6.5's command rule: one `command_id` per click, kept until a terminal outcome. The card's New Agent button (`queue/NewAgentButton.tsx`) opens the New Agent sheet (`queue/Sheets.tsx`, KAI-099), Focus Queue's TaskAgentCreatorSheet: a prompt, an optional name and description, and the launch options New Task shares. The button keeps the phase, so it stays disabled with "Launching…" or "Needs a human" until a terminal outcome even after the sheet closes. Launch options per profile (the maintainer, 2026-11-30: no binary or command field, model and effort are dropdowns): Codex (`codex` adapter, `-m`, `-c model_reasoning_effort`; models and per-model efforts from codex-cli's own catalog), Claude (`generic` adapter running `claude`, `--model`, `--effort`), Kimi (`kimi` adapter, `-m`, effort through `KIMI_MODEL_THINKING_EFFORT`; it starts without the prompt because its only prompt flag runs non-interactively), Shell (`generic`, the login shell). The app sends no binary: kairosd runs the installed CLI it finds (`services/kairosd/src/launch/resolve-binary.ts`; `~/.local/bin`, Kimi's own folder, Homebrew, then the login shell's command table, never an alias) and refuses with an install hint when it is missing. Model and effort ride `provider_options.argv`; "Start the agent with this prompt" puts the prompt in `provider_options.start_args`, which kairosd uses on a fresh launch only ([M8](m8-task-agent.md)). Each profile's model and effort are remembered per device. On success the agent opens in M15 |
| New task in the selected project | `session.create` with no `task_id`, `placement: { project_id, prompt }`, and New Agent's provider fields; or `task.create` when "Launch an agent now" is off | KAI-099 (the maintainer, 2026-11-28 and 2026-11-30): Focus Queue's + New Task (`queue/Sheets.tsx` NewTaskSheet). The prompt is required; title, summary and priority are optional (priority Automatic). kairosd's placement ([M8](m8-task-agent.md) section 3.6) adds the agent to an open task the prompt names in this project (`Continue KAI-012`), or creates `<PREFIX>-NNN` titled from the prompt's first line; a created task then takes the typed title, summary and priority through `task.update`. Without a launch, `task.create` titles the task from the prompt and keeps the prompt as its summary. A project without a repository, or whose registered checkout is gone, launches in the project's folder with no worktree ([M8](m8-task-agent.md) section 3.5b). `blocked-conflict` refusals show kairosd's message and remediation. KAI-190 (the maintainer, 2026-12-11): title and summary sit in one collapsed block (`TaskFieldsBlock`) whose summary line previews them ("Named from the prompt" when both are blank) and expands to edit. Under the Agent box, a Device box (`queue/LaunchDevices.tsx`, also on New Agent) lists `launch.devices`: one radio row per desktop with an online dot, OS, and "Offline · seen 3 days ago". Only an online, launchable row can be selected. The default is the remembered device (`localStorage` `kairos.launch.device`, saved on each launch or schedule), else this Mac. The box reads once when it opens and on Refresh, never on a timer (M16-C4). The phone leaves it out. KAI-191 (cluster nodes, [M12](m12-remote.md) section 13): a desktop's SSH `nodes` are indented radio rows under it, and a desktop that cannot launch but has nodes shows as their heading, not as an unavailable row. Arrow, Home and End keys move across devices and nodes, and the remembered choice covers a node (`node:<name>`). A launch for a node stays on this Mac's kairosd with `provider_options.node`, scheduled launches included, and one line under the box says "The agent runs on this Mac and sends its heavy work to build-2" (or, for Shell, "The terminal opens on build-2"). Choosing a node reads `node.status` once, and again on Refresh, and lists its screens. Each has an **Open screen** button, disabled with its note when unavailable, which calls `node.screen.open` and opens the answer through the shell's `open_external` (only `vnc://127.0.0.1:<1024-65535>`) |
| Acknowledge a host record | `attention.set` `op: "acknowledge"` | Section 4.3 |

**Not in Phase 1:** create a project (P-1's `project.create` is in force in M4 §6.1 "Rows added by approved amendments" (`d415b71`); the CLI and tests call it, not the app), reorder, pin, archive, dismiss. The app creates tasks only through New task's placement (KAI-099), never through `task.create`.

**Own worktree (the maintainer, 2026-12-21, KAI-327).** New Task and New Agent have an **Own worktree** toggle (`queue/workspace-choice.tsx`) in the Custom and Maximal styles (Settings › Appearance › Style). It reads `project.repositories` once when the sheet opens and starts on exactly when the project has a Git repository. Off, a **Works in** menu shows the folder: the project's checkouts, or its project folder, plus "Choose folder…" (desktop only). Minimal has no controls. Every style says under the launch options where the agent will work. The launch sends only what differs from kairosd's rule, as `provider_options.worktree` or `.folder`; for another Mac, only a toggle the user moved. With an older kairosd the field is hidden.

**Repository choice at launch.** `session.create` needs `repository_id` when a project has several repositories, and a project with none launches without a worktree (KAI-327). The app omits `repository_id`; with several, the user turns off Own worktree and picks a folder, or launches from the CLI. A Kairos scratch repository (KAI-099) does not count once a real checkout is registered beside it (KAI-182), so adding a project's first real repository never turns its launches into the several-repositories row.

| `E_INVALID_ARGUMENT` cause | Row message |
|---|---|
| Several repositories | "This project has several repositories. Launch from the CLI and name one." This works only once a repository read exists (AM4-02 or a later read) |
| No repository | "This project has no repository. Add one first." Phase 1 refuses it pending HR3 (KAI-023) |

## 6. Focus and stability

- An event never moves keyboard focus, never changes the selected project or task, and never scrolls the list [MP M20: "never steal focus"].
- A re-read that reorders rows keeps the selected row in place on screen when it still exists.
- A row that needs attention gets attention styling only. It is never selected, opened, or raised to the top automatically.

## 7. Limits

| Limit | Value |
|---|---|
| Projects loaded in full | 1 (the selected one) |
| Open tasks in the selected project | Up to 200 |
| Snapshot load at 200 open tasks | Under 2 s at p95, from `beginLoad` to the full list |
| Phase 1 workload | 10 sessions [MP §5.2 rows use 1, 10, and 30; 30 is the Phase 3 gate] |
| Re-reads in flight | 1 per aggregate; at most 8 across the app |
| Renderer event queue during a load | `event_queue_max` (1,024, M4 §8.1); over it, restart the load |
| Periodic requests | 0 |
| Committed event to list display | p95 under 300 ms [MP §5.2 "Attention/status"] |

## 8. Failure behavior

| Failure | Behavior |
|---|---|
| Coordinator unavailable | The list shows "Coordinator unavailable" with M13 §8's remediation; no stale list is presented as live |
| `recovering` | The list loads (reads work) and shows "Coordinator recovering"; Launch waits for `ready` under M15 §6.5 |
| A re-read fails | The row keeps its last values marked stale, and one retry follows the next event or load |
| `reload_required` | Section 3.1 from step 2; rows keep their values, marked stale, until the new load finishes |
| `E_INVALID_ARGUMENT` on Launch | Section 5's messages |
| `E_TASK_CLOSED` on Launch | The task closed after the list loaded. Re-read it; it moves to "Closed" |
| `task.list` not available (P-1 rejected) | M16-C1 fails; the outline 1.11 gate cannot pass. AP-D5-2 records this |
| `attention.list` refused (for example, an older `kairosd`) | Host records appear only when an event raises them; M16-C3's host trial fails |

## 9. Success criteria

Suite `desktop-slice` (`apps/desktop/test/`, shared with M15) runs on macOS through the local CI script against a real `kairosd` with a seeded database. Rows marked heavy run on Mac16,8 under the quiet-state protocol through `pnpm run heavy`.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M16-C1 | Selection shows the spine `[MP]` | Seed of 3 projects, 200 open and 50 closed tasks in one of them, and 10 agents: the list matches the database for 100% of project, task, agent, status, and stage values, in `order_key` order; every action uses IDs, never labels; the selected project loads in under 2 s at p95 over 20 loads (heavy) | Fixture and DOM read | §7 Phase 1 "project/task selection"; outline 1.11 |
| M16-C2 | Subscribe-then-snapshot loses nothing | 20 runs with 200 mutations committed during load: after the queue drains, the list equals a fresh snapshot in 20 of 20. Each of these also ends equal to a fresh snapshot, 20 of 20: a forced `event.overrun`, an `E_CURSOR_EXPIRED`, a control-connection drop, and a renderer reload during the run. 70 renderer reloads in one app run, more than `max_subscriptions`, all load cleanly, and `kairosd` reports at most 1 live subscription for the app after each | Fixture with a scripted writer | M4 §7.5; M20-C9 and M20-C12 on the app |
| M16-C3 | Status and attention render truthfully `[MP]` | 100% of agent rows over the M20-C2 fixture sequences show source and age; 20 of 20 expired statuses render stale; open counts equal the `attention` table's open rows for 100% of rows; agents with no status render "status unknown"; a host record raised while the app is closed renders within the display budget after launch, 20 of 20 | UI snapshot test | M20-C5 (app list row); master plan M16 "unknown stays unknown" |
| M16-C4 | No polling `[MP]` | 5 idle minutes with 10 live agents: 0 KSP requests from the app that no event or user action caused | KSP request log in the Rust core's relay | Master plan M16; M20 §7 rule 6 |
| M16-C5 | Launch makes exactly one agent | 50 double-clicks and 50 retries after a dropped response: exactly 1 agent and 1 session per click, and each retry returns the original receipt. 20 launches held open past 30 s by an injected delay: exactly 1 agent each, Launch disabled throughout | Fixture with a dropping proxy and an injected operation delay | M4 §7.3 rule 5; P1 "never creates a duplicate agent" |
| M16-C6 | No focus or selection change `[MP]` | 100 attention records and 100 status changes while the user types in the M15 view: 0 focus changes, selection unchanged, scroll position unchanged | UI test, run with M15-C8 | M20-C7 (app run); master plan M20 |

The display latency of M20-C6 (p95 under 300 ms, n = 300, at 1 and 10 sessions) runs on this list and the M15 header, with shared correlation IDs from commit to paint.

### 9.1 Master plan gate map

| Gate | Phase 1 refinement here | Later |
|---|---|---|
| §1.1 F3: ordered tasks with status badges, attention counts, per-task agent chips | M16-C1, M16-C3 (display only) | Phase 3, outline 3.4: queue operations and chips at 30 sessions |
| §1.1 F3: driven by the durable event stream, no polling storm at 30 sessions | M16-C2, M16-C4 at 10 sessions | Phase 3, outline 3.4 at 30 sessions |
| §1.1 F3: status always displays its source and age | M16-C3 | |
| §1.1 F2: status shows in the sidebar always | M16-C3 | Phase 3 queue rail |
| §5.2 Attention/status p95 under 300 ms | M20-C6 on this list | Phase 3, 30 sessions |
| §7 Phase 1: project/task selection | M16-C1, M16-C5 | |
| P1: never a duplicate agent | M16-C5 | |
| Outline 1.9a gate | M16-C1 to M16-C6; M15-C10 runs the status marker from these rows | |

## 10. Master plan trace

| Master plan M16 text (§3, lines 438-447) | Here |
|---|---|
| Purpose: the persistent queue rail, Focus Queue's core surface | 1. The rail itself: Phase 3, not specified here |
| Owns: the ordered task list projection | 2, 3, 4.1 |
| Owns: per-task agent chips | 4.2 (rows). Chips: Phase 3, not specified here |
| Owns: attention badges | 4.2, 4.3 |
| Owns: queue operations (reorder, pin, archive) | Phase 3, not specified here |
| Driven by the durable event stream with snapshot-then-subscribe; no polling storm at 30 sessions | 3, M16-C2, M16-C4. 30 sessions: Phase 3 |
| Shows task order, status badges with provenance, attention counts, agent chips with source and age | 4 |
| Preserves stable identities | 4.1, M16-C1 |
| Preserves ordering | 4.1 (display only) |
| Preserves pinned tasks, dismissed-session handling | Phase 3, not specified here |
| Preserves "unknown stays unknown" rendering | 4.2, M16-C3 |
| Compact mode in the separate compact queue window | Phase 3, not specified here |
| MVP item: F3 | 9.1 |
| M8: the sidebar is a projection of the spine | 1, 3 |
| M20 Terminology: the sidebar is an attention surface | 4.2, 4.3, 6 |

## 11. Seam checks (SC4)

All at the pinned commits.

| Seam | Checked against | Result |
|---|---|---|
| Identity reads | M4 §6.2 (`TaskView.order_key`; paging in ID order); M8 §4 line 112 (`task.get` carries agents and `StatusView`) | Consistent. `TaskView` gains agents through M8 before the 2.3 freeze (M4 §6.2 "M8 owns the `status` enum") |
| Task listing | M4 §6.1 "Rows added by approved amendments" (`d415b71`): `task.list`, approved as P-1 | Consistent. The gap AP-D5-2 filed is closed |
| Load order | M4 §7.5 cursor-expiry rule: subscribe with `after: null` first, then read | Consistent. Section 3.1 |
| Event semantics and routing | M4 §7.5 (`aggregate_type`, `aggregate_id`; each event a signal to re-read); M8 §10 lines 435-447 (aggregate column; `task_id` in every task-scoped payload); M20 §6 lines 161-170 | Consistent. Section 3.3 routes by payload `task_id` and `scope`, with no lookup map |
| Host-scoped records | M20 §3.2 line 60 (no `agent_id` or `task_id`); §4 line 131 (`attention.list`, P-7, approved 2026-11-15); M4 §6.1 "Rows added by approved amendments" (`d415b71`), the `attention.list` row | Consistent. P-7 passed with P-1's master plan table edit, and KAI-024 adopted AP-D5-5's shape exactly |
| Roles | M4 §5.2 role table; M20 §4 line 128 (acknowledge is `desktop` and `cli`) | Consistent |
| Launch | M4 §6.3 `session.create` row (body, with required `provider_options`; `E_IN_PROGRESS`) and its `agent_id` and `repository_id` rules; §7.3 rule 5 | Consistent. Sections 5 and M15 §6.5 |
| Closed tasks | M8 line 155 (`session.create` on a closed task gives `E_TASK_CLOSED`) | Consistent. No Launch in the Closed group |
| Shell and process model | M13 §9.3 lines 306-327 | Consistent, given AP-D5-1 adds `beginLoad` and the tagged `onEvent`. [Superseded 2026-11-23, KAI-073: M13 §9 now describes the Tauri bridge and CSP; outline 0.7 re-checks this seam.] |
| UI-exit survival | M1 §5.2 line 143; master plan §5.1 line 696 ("client restores from coordinator state") | Consistent. The list holds nothing durable and rebuilds through section 3.1 |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| `task.list` (P-1, approved 2026-11-15). Can it return each task's agents and `StatusView`, removing per-task reads? | KAI-024, KAI-022 | Outline 1.3 |
| Is `order_key` always ASCII, so that SQLite's binary order and JavaScript's code-unit order agree? Assumption: yes | KAI-024 (M8), KAI-023 (M5) | Outline 1.3 |
| Does the Phase 1 app create tasks? Answered 2026-11-28 (the maintainer, KAI-099): yes, through New task's placement, as Focus Queue does | The maintainer | Closed |
| How does the app choose a repository at launch? No endpoint lists a project's repositories (AM4-02 adds only `project.add_repository`) | KAI-022, KAI-023 | Outline 1.9a |
| Should the bridge persist the event cursor across app restarts? Assumption: no; a relaunch re-snapshots one project | Measured in 1.11 | Outline 2.1 |

## 13. Later-phase content (Phase 3)

### 13.1 Shipped in outline 3.4 (KAI-091 and KAI-119)

**Queue operations.** Each is a `task.update` mutation with a `command_id`, an expected revision, and a receipt; kairosd commits one `task.updated` event, and every open view applies it through section 3.3 (one `task.get`).

| Operation | Field | Where |
|---|---|---|
| Reorder | `order_key`, a fractional key between the new neighbors, so no sibling is rewritten | Rail drag, or Move to top, Move up, and Move down, in Queue order with no search (KAI-091) |
| Pin | `pinned` | Card menu; pinned tasks sort first in Queue order (KAI-091) |
| Archive | `archived`, migration `0017-task-archived` (`INTEGER NOT NULL DEFAULT 0`, 0 or 1) | Card menu, Archive and Unarchive; CLI `kairos task update <task> --archive` or `--unarchive`, which prints the receipt (KAI-119) |

Archiving never changes status: an archived task leaves Focus and Completed for the rail's **Archived** tab (archived open tasks, plus archived closed ones once Completed has loaded; newest change first). Reorder keys come from the visible, unarchived neighbors. The phone's Tasks screen hides archived tasks. Dismiss is not built: archive covers hiding a task.

**Archived agents** (KAI-172, the maintainer 2026-12-07). An agent is archived once its session ended and either the user resolved it (`resolution`, KAI-125) or it is auto-archived: its session ended `sleeping` (the process exited) or `cancelled` (it was stopped) at least 10 minutes ago (`AUTO_ARCHIVE_AFTER_MS`, from `status.since`). The grace keeps agents a drain put to sleep in place while auto-resume wakes them. `failed` agents are never auto-archived. It is a view rule (`isArchivedAgent` in `supervise/model.ts`): kairosd's record is unchanged, so Resume, auto-resume, scheduled resumes and the CLI still reach the agent, and a resume (a new live session) shows it again. Archived agents leave the Supervise panes and the compact queue, and fold away in their task card: the Agents line reads `Agents (N)` for the shown ones plus `M archived`. The card's ⋯ menu and a right-click on the Agents line offer **Show archived agents** (count as hint), which lists them dimmed under an Archived heading with a Hide link; the choice lasts while the card is mounted. The selected agent always stays in the list. Only listed agents mark the card for attention. Tests: `apps/desktop/test/agent-auto-archive.test.mjs`.

**The compact queue window** (KAI-119). A separate M13 window (label `queue`), not a Dockview popout [MP M13], opened from the command palette ("Open compact queue window"). It shows the selected project's open, unarchived tasks in the rail's Queue order, each with its agents' status pills (tone from the same rules as section 4.2, text from the shared formatter) and its open attention count, plus header totals. It loads through its own `ListModel` (subscribe, then snapshot, section 3) over its own control connection, and the relay lets that connection send only reads and `event.subscribe` (M13 section 9.3 rule 3). Clicking a row brings the workbench forward. Tests: `apps/desktop/test/compact-queue.test.mjs`.

**The 30-session gate** (F3, outline 3.4). `apps/desktop/test/no-polling-30.test.mjs` runs `test/live/no-polling/no-polling.mjs`: the workbench (rail plus Supervise's attached terminals) and the compact queue window in headless Chrome, each against the in-memory demo daemon with 30 live, streaming sessions in the selected project. After both settle they idle for 5 page minutes, and each must send 0 requests. A time warp installed before the app scales the page's clock and timers by 20, so a timer-driven request would fire 20 times sooner, and the window takes 15 real seconds. The same window must catch Focus Queue's 60 s polling (the anti-pattern fixture), injected into the workbench page: 5 `task.list` in 5 page minutes. First runs (2026-12-02): 0 and 0 requests, fixture 5 of 5, held and streaming. The test takes about 50 s, so ci:fast defers it to ci:quick. Limits: the daemon is in the page, so the count is the requests the app hands the bridge; the real relay's own log (M16-C4's method) needs the packaged app.

### 13.1a The capacity panel (KAI-129)

Focus Queue's capacity panel (`CapacityView.swift`), ported at the maintainer's request (2026-12-04) as an optional component. **Settings › General › Capacity and scheduling › Capacity panel** turns it on per device (`kairos.view.prefs` `capacityPanel`, off by default). On, it sits between the project header and the tabs, and at the top of New Task (not on the phone). It shows:

- a readiness dot and headline: Comfortable, Getting busy, or Overloaded;
- CPU and memory meters;
- the 5-hour token total, live agents, and swap;
- the load trend;
- one cycling launch tip;
- the "· N scheduled" link, which moves here from the header while the panel shows.

kairosd samples the whole machine for `capacity.get` (Capacity group, desktop and CLI roles, no remote access):

- CPU: Node's `os.cpus()` tick counters, which are FQ's `host_processor_info`.
- macOS memory: `vm_stat` active, wired, and compressor pages, plus `vm.swapusage`.
- Linux memory: `/proc/meminfo`.

kairosd also keeps the 12-sample headroom trend. The readiness, agent budget, and tips are FQ's `LaunchAdvisor` thresholds in `@kairos/domain/capacity`. The renderer's shared feed (`apps/desktop/src/renderer/capacity/model.ts`) sends one `capacity.get` every 2 s while a panel is mounted, and one `usage.query` about once a minute for the tokens. It stops when the last panel unmounts.

KAI-191: New Task and New Agent show the panel for the sheet's Device box choice, with one feed per target (`capacityFeedFor(bridge, node)`). A cluster node's feed asks `capacity.get { node }`, reads no tokens, and forgets its reading when it stops, so the panel shows "Reading build-2…" before the node's first sample and never another machine's figures under its name. The node's name leads the headline, its tips are worded for the node, `live_agent_count` reads as its Kairos jobs, and the scheduled link is left out. `E_NODE_UNREACHABLE` shows a plain sentence and is retried after 10 s, since each try is a new SSH connection. When another Mac is chosen, the panel says Kairos does not read its load (`owner.request` does not carry `capacity.get`). The queue rail's panel stays this Mac's.

**Session slots (KAI-166).** This computer runs at most as many agents as its working cap ([M8](m8-task-agent.md) section 7.1, "Maximum agents"; 64 until KAI-178). On 2026-12-07 it sat at 64 of 64 and a launch failed with only a raw `E_LIMIT_SESSIONS`. The queue header now shows "Agents N/M" beside the connection state, whether or not the panel is on: amber from 8 free slots, red at the cap. A banner above the header says how many slots are left and that new agents cannot start at the cap. The count is `capacity.get`'s `session_slots`. `ListModel` reads it with the snapshot and again, coalesced, only after an event that moves it (`runtime.started`, `runtime.ended`, or a `session.state_changed` from `starting`), with `max_age_ms` 60000 so no extra machine sample is taken. It also reads after a `settings.changed` that moves `sessions.max_agents` (KAI-178). It is never read on a timer. KAI-308: the count's tooltip and the banner name this computer and say that an agent launched for a cluster node counts here. KAI-178: the count also turns amber while the same reading shows memory under pressure (used 90%, or 80% with more than 4 GB of swap). That is only a warning, as fresh as the last read of the count; memory never refuses a launch. A connection that cannot read `capacity.get` (a paired phone, an older kairosd) shows no count and stops asking. A launch kairosd refuses with `E_LIMIT_SESSIONS` is shown at once (`commands.ts` does not retry it every second). Tests: `apps/desktop/test/session-slots.test.mjs`, `apps/desktop/test/load-model.test.mjs`, `services/kairosd/test/launch-host-full.test.mjs`.

**Usage limits in the status bar (KAI-173; the maintainer, 2026-12-07).** The middle of the bottom status bar, between "Coordinator ready · N open tasks · live" and the work mode, shows each signed-in provider's plan limits: the 5-hour window and the weekly one. It shows as much as fits, measured rather than guessed. Hidden copies of each form are sized by a ResizeObserver, richest first:

- a 36 px bar and percent per window ("Claude 5h ▬ 29% Wk ▬ 74%");
- the same with 16 px bars (KAI-203);
- labelled percents;
- the name with its percents ("Claude 29/74%");
- a two-letter name ("Cl 29/74%", "Cx", "Ki", "Cp", "Ge").

KAI-203 (the maintainer, 2026-12-11 and 2026-12-14) adds three things:

- **Details card.** Clicking a provider opens a small card that rises from the bar. It lists each window's use, a bar, and its reset as a countdown and a time ("Resets in 2h 40m · 4:20 AM"), then the reading's age and any stale note. An outside click, Escape, a second click, or a window resize closes it. Its countdown ticks locally every 30 s while open, and opening it nudges the feed (an ordinary user-action read).
- **Fewer windows in the bar.** The bar shows only Claude's 5-hour session window; the hover text and the card keep its weekly one. Every other provider shows each window it reports: Codex its 5-hour window when its plan has one and its weekly one; Kimi its 5-hour and monthly ones; Copilot its monthly one; Gemini (KAI-218) the windows its reader reports.
- **Providers in the open project.** kairosd lists only signed-in providers. When a project (not All) is open and its open tasks have agents of some of those providers, only those show. Under All, or when the open project has no such agents, every signed-in provider shows.

The narrowest form keeps its room; past it the coordinator line ellipsizes. Bars and percents turn amber from 70 % and red from 90 %. A stale reading shows its provider name muted and italic with faded bars; its text is never faded, so names, labels and percents stay readable in both schemes. The hover text gives each window's reset time, when the reading was taken, and why it is stale.

kairosd answers `usage.limits` (Capacity group, desktop and CLI roles, no remote access) from what each provider's own CLI reads, in `services/kairosd/src/usage-limits.ts`:

- Claude: the OAuth token Claude Code keeps in the login Keychain (`/usr/bin/security`), then `GET api.anthropic.com/api/oauth/usage` (`five_hour`, `seven_day`). Listed while that credential exists.
- Codex: listed only while `$CODEX_HOME/auth.json` holds a JSON object. Logging out deletes it; old session logs alone do not list Codex. The reading is the newest `rate_limits` observation across the rollouts under `$CODEX_HOME/sessions`, compared by the observation's own timestamp, because a resumed session keeps writing into its original date folder and a later non-usage write does not make a file's reading newer. Files are visited newest-modified first, and the scan stops once no older file could hold a newer reading. Each file's last 512 KiB is searched first, then its last 8 MiB if that holds no usable reading (a `rate_limits: null`, another limit id, or an unknown window does not count). The work is bounded: at most 20,000 paths are listed and 50 files read. If a bound stops the scan before the reading is proven newest, the reading is answered stale with the note "Codex has more session logs than Kairos checked; a newer reading may exist", never as current. The same applies to a file not searched to its start, and to a folder or file that could not be listed, stat'ed or read for any reason other than being absent (for example `EACCES` or an I/O error): it could hide a newer reading. A missing folder, or a file deleted mid-scan, hides nothing. No network. A 300-minute window is the 5-hour limit and 10080 minutes the weekly one; Pro Lite reports only the weekly one. Codex writes a reading only while it runs, so the hover text says how old it is.
- Kimi: the OAuth token Kimi Code keeps in `~/.kimi-code/credentials`, then `GET <base_url>/usages` (`limit_5h`, `limit_7d`, and `limit_month_total` as the monthly window). `base_url` comes from its `config.toml`. As of 2026-12-14 Kimi answers `limit_5h` and the month's limits but no `limit_7d`.
- Copilot (KAI-203): `gh api /copilot_internal/user`, the endpoint the Copilot CLI uses. `quota_snapshots.premium_interactions` is the monthly window: used is 100 minus `percent_remaining`, reset at `quota_reset_date_utc`. An unlimited quota shows no window. gh keeps the credentials; Kairos never reads the token. Copilot is listed while the `copilot` CLI is in one of the usual install folders (no login-shell lookup, which would block kairosd) and `gh auth status` succeeds. Both answers are rechecked after 5 minutes when yes and after 1 minute when no. gh is found as the peer code finds it (`KAIROS_GH`, then the usual install folders), because launchd's PATH lacks Homebrew.
- Gemini: the provider id `gemini` and the `daily` window are reserved for KAI-218's Antigravity CLI (`agy`) reader. Gemini CLI gets no reader: it reads quota only through Code Assist with a Google OAuth session and a Code Assist project, which consumer accounts lack (KAI-218 evidence G38). Until the Antigravity reader lands, Gemini is never listed.
- Codex reports a 5-hour window only on plans that have one. Pro Lite (this Mac's account, checked 2026-12-14 in the rollouts and on `chatgpt.com/backend-api/wham/usage`) reports only weekly, so Codex shows only its weekly window there.

kairosd never sends an expired token and never refreshes one, because each CLI refreshes its own. It answers the last reading, marked stale with a note. Tokens stay in memory for one request and never reach a log, a note, or the response. Each provider is read at most once a minute; a smaller `max_age_ms` is raised to that floor. It waits 5 minutes after a rate-limit answer and retries other failures at the floor. A reading is never extrapolated. Once a window's reset passes after the reading was taken, the numbers are answered unchanged, marked stale with a note. The meters then show that window as "—" (unknown), not 0 %, until the provider reports the new window.

The renderer's feed (`apps/desktop/src/renderer/usage-limits/model.ts`) sends `usage.limits` only for an event or a user action:

- when the meters mount;
- when the window comes back into view;
- after an event that means an agent worked (`session.*`, `runtime.*`, `agent.*`, `attention.*`), at most once a minute and trailing.

A window reset is not a read. At the earliest reset a local timer only re-renders, so the window turns unknown with no request. A read that gets no answer (a closed socket, a timeout) keeps the numbers but marks every provider stale with a note, and the hover text keeps the reading's own time. A connection that cannot read `usage.limits` (an older kairosd or app, or a phone) shows no meters and stops asking.

The idle app still sends 0 requests (M16-C4). The demo daemon answers `usage.limits` with a Claude 5-hour reset 2 page minutes after the read, so the unchanged 30-session gate idles through a reset. On 2026-12-07 it read 0 requests with this feed. As a control, the reviewed earlier feed (which read at each reset) failed the same gate with 2 `usage.limits` requests.

Limits: an agent outside Kairos moves the numbers only at the next event or focus. The Claude and Kimi endpoints are the ones their CLIs call, not published APIs, so a change there shows as a stale note. A monthly reset can be further away than the longest browser timer (about 24.8 days). A capped timer then only moves the feed's clock to now and waits again, so the window never turns unknown early. Tests: `services/kairosd/test/usage-limits.test.mjs`, `apps/desktop/test/usage-meters.test.mjs`. The demo's `?providers=1` puts Claude, Kimi, and Copilot agents in the open project.

**Model menus (KAI-242; the maintainer, 2026-12-16).** Every model menu (New Task, New Agent, QChat and its settings, Copilot's core-agent rows) offers the installed CLI's own list, so a CLI update brings its new models and effort levels into Kairos with no Kairos change. Before this the lists were typed into the app, and GPT-6.3 Astra was missing after the Codex update that added it. kairosd answers `models.list` from `services/kairosd/src/model-catalog.ts`:

- Codex: `codex debug models`, else its `models_cache.json`. Models Codex hides are left out.
- Claude: the model list in the Agent SDK handshake, before any prompt.
- Copilot: its SDK server's `models.list`, which follows the account and its organization's policy.
- Antigravity: `agy models`, only while `agy login --status` says signed in.
- Kimi: the model tables in its `config.toml`.
- Gemini CLI prints no list, so `gemini-models.ts` is still updated by hand.

No read sends a prompt. A CLI is asked again when its binary changes, or when its reading is 30 minutes old; an old reading is answered at once and refreshed behind the answer. Only a CLI's first read is waited for, for at most 5 s. A failed read keeps the last list and is tried again after a minute. The app reads when kairosd is ready, when the window comes back, and when a launch form opens, never on a timer, so M16-C4 holds. It keeps the last answer on the device. The built-in lists show until the first answer and for a provider without one. The lists are this Mac's CLIs', also when the Device box picks another Mac, whose CLI may be older. Relaunch, which shows no menu, keeps its remembered model. In a launch form, a remembered model the CLI has dropped becomes the provider's start model, or the first listed model if that is gone too. The start models themselves (`LAUNCH_START`) do not change on their own. Tests: `services/kairosd/test/model-catalog.test.mjs`, `apps/desktop/test/model-catalog.test.mjs`.

**M16-C4 scope.** M16-C4 and the 30-session gate measure the default configuration, where the panel is off and the app sends 0 idle requests (the slot count's reads follow events, like every other read in this section). Turning the panel on opts into FQ's 2 s live sampling, which a live meter needs and which the user asked for. It is the one exception and applies only while the panel shows. Tests: `apps/desktop/test/capacity-panel.test.mjs`, `services/kairosd/test/capacity.test.mjs`, `packages/domain/test/capacity.test.mjs`.

### 13.1b QChat (KAI-130)

Focus Queue's QChat (`QueueChatComponents.swift`, `QueueChatTabs.swift`, and the harness's `chat --fresh`), ported at the maintainer's request (2026-12-05). It is a chat orchestrator: the user asks about order or work, and the agent answers and changes tasks, projects, and agents through the `kairos` CLI. It appears in four places:

- **The rail's QChat tab** (after Focus and Completed) shows the central chat in the rail.
- **The side-panel button** beside the tabs opens the same chat as "Queue chat" in the inspector column (340 px, FQ's side panel). The palette's "Open Queue chat" or "Close Queue chat" toggles it.
- **The inspector's Chat switch** shows the selected task's own orchestrator chat, labeled ORCHESTRATOR.
- **Settings › Harness › QChat agent** sets the provider (`claude`, `codex`, `copilot`, `antigravity`, `kimi`), model, effort, and auto-clear for idle tabs (never, or minutes, hours, or days). kairosd validates the `qchat.*` keys. The permission mode is the provider's harness default. KAI-154 renamed this section "QChat App assistant" and added "QChat Orchestrator" above it (13.1c); KAI-165 gave the Orchestrator its own permission mode, bypass by default (13.1d); KAI-301 added Antigravity and Kimi and wired QChat / Orchestrator watcher turns to fall back through Settings › Provider order (`models.provider_order`) with shared `ProviderCooldowns` when a provider hits its limit or cannot answer.

The panel follows FQ's look:

- a tab strip: new tab, titles taken from the first message, and close, which asks first when the tab has a message of yours or a running reply;
- a rounded settings bar with plain menus for provider, model, and effort, and Clear Chat, which also asks first;
- the transcript with QCHAT or ORCHESTRATOR and YOU labels, Markdown, a copy button, a failed mark, and Show earlier;
- the working line with dots and Stop;
- the composer: Return sends, and Shift+Return adds a line.

**kairosd owns the chats** (`services/kairosd/src/qchat/`), so every window, the CLI, and a restart see the same state:

- Files live under `<support>/qchat/`: `tabs.json`, one transcript per tab or task under `conversations/`, and one folder per running turn under `turns/`. Folders are 0700 and files 0600, written atomically. A transcript keeps the last 500 messages. There are at most 24 tabs; closing the last tab clears it.
- **One fresh headless turn per message.** `claude -p` or `codex exec` gets the prompt on stdin, as FQ's harness does. The prompt has FQ's recap (the last 6 messages, each clipped to 600 characters) and a snapshot of up to 5 named tasks with their 8 newest agents. It also has the scope (the project, or the task with its plan) and the project's orchestrator contract. The truth rules (`@kairos/domain/qchat`) are part of it too.
- A turn runs in the task's repository, else the project's workspace, else the home folder. The turn's `kairos` CLI connects with the user's KSP token, so what the turn may run bounds what it can change. In ask mode, Claude may run only the `kairos` commands the prompt names (`QCHAT_KAIROS_COMMANDS`): no cleanup, settings, repository setup, or session control. Its turns load no setting sources, so allow rules and hooks in the user's or the repository's Claude settings cannot widen that list. Claude's Manual, Accept edits, Plan, and Don't ask modes all run as ask, because a headless turn cannot prompt. In auto mode, Claude's classifier decides any command outside the list. In a QChat turn (`KAIROS_QCHAT_CHILD=1`), `kairos session create` starts only the installed Claude or, since KAI-154, the `codex` on PATH (an Orchestrator handoff), the launches the prompt names. It refuses other providers, a raw command, `--binary` for Claude (Codex ignores it and uses PATH), `--codex-home`, and provider arguments after `--`. Codex's workspace-write sandbox limits file writes only. Its network stays on for the CLI's socket, so a Codex turn runs with the user's full Kairos rights, as Focus Queue's chat did. Bypass mode drops both providers' limits. The header of `services/kairosd/src/qchat/command.ts` has the per-mode mapping.
- The turn runs as a detached process group whose stdin, stdout, and stderr are files in its turn folder. It survives a kairosd restart, and the next kairosd collects the reply. A turn has no deadline. Stop, Clear, and closing its tab end the group. A second message while one runs is `E_BUSY`.
- Auto-clear runs once a minute. It clears idle tabs and never task chats.

**M16-C4 scope.** The renderer's feed (`apps/desktop/src/renderer/qchat/model.ts`) exists only while a QChat surface is mounted. It reads `qchat.get`, then long-polls it with the last revision (`wait_ms` 8000, under the bridge's 10 s timeout). With QChat hidden, the app sends 0 idle requests, and the 30-session gate still measures 0. Tests: `apps/desktop/test/qchat.test.mjs`, `services/kairosd/test/qchat.test.mjs`, and `packages/domain/test/qchat.test.mjs`. The demo harness's `demo-qchat.mjs` covers 7 screenshot scenarios.

### 13.1c QChat's two modes: Orchestrator and App assistant (KAI-154)

The maintainer (2026-12-06) split QChat into two modes. Both run the same one-turn-per-message engine as 13.1b; they differ only in the context each turn gets and the commands it may run.

- **The Orchestrator** supervises every agent and orchestrator in the open tasks. Its goal is to keep them working until their work is ready for human review, so the user has to monitor as little as possible. It is the fixed `orchestrator` tab: always first, never closed, and the first view of a new install. Each task's inspector chat is also an Orchestrator chat, scoped to that task. Its turns get the project's orchestrator contract, an overview of every open agent (at most 30 tasks), and the documentation links.
- **The App assistant** is a general helper that knows Kairos. Its turns get no orchestrator contract or rules. Instead they get an app guide, the settings catalog with each setting's current value, the selected project's open tasks, and the documentation links. It changes settings with `kairos settings show|set`. Its tabs are 13.1b's tabs. The orchestrator tab is not one of them.
- **Documentation links** (`services/kairosd/src/qchat/docs.ts`): each involved project's Kairos folder (the master plan, PRD, devplan, and contracts) plus its repositories' README and `docs/` tree. These are absolute paths only, at most 40 per root, so a turn reads only what its question needs.
- **The turn's CLI.** An installed kairosd gives every QChat turn the `kairos` CLI of its own runtime (`<runtime>/bin/kairos`, beside `<runtime>/kairosd/main.js`), so the commands a prompt names always match the daemon, even after a coordinator-only upgrade leaves an older CLI on PATH. In the repository and in tests, the CLI comes from PATH.
- **Per-mode models.** `qchat.orchestrator.provider|model|effort` are separate from the assistant's `qchat.*`. The Orchestrator defaults to Claude Opus 5.5 at medium effort. The menus at the top of the panel change the choice for the mode shown.

**The watch** (`services/kairosd/src/qchat/watch.ts`), when Settings › Harness › QChat Orchestrator › Watch agents is on (default off):

- kairosd follows committed `attention.raised` events (`events.after`). Each record whose stop it handles (`watchReason`: a question, an ended turn, a provider error such as a usage limit, a block, a failure, or an attention request) waits 60 s first. If the user answers the agent in that time, the record drops out.
- **Permission prompts (ECX-030).** While the watch is on, kairosd also reads live agents' screens every 15 s for open permission dialogs, because some provider versions raise no record for one. A prompt open for 15 s joins the next turn, once, with its text and whether `kairos agent approve` would hold it. The turn approves routine ones and escalates the rest; the escalation closes when the prompt does.
- Due agents (at most 8) go into one watch turn, at most 8 turns per hour. The turn's event gives each agent's task, record, stage, live status, intervention count, task files, the task's other agents (for handoff checks), and the last 40 terminal rows (20 rows and 2,000 characters for an ended turn, whose last reply sits at the bottom), quoted as output, not instructions.
- **Settled without a turn.** An ended turn that is already ready for review costs no model call. This applies when its task is in QA, or its task's `plan.md` has at least one checkbox and every one is checked (`watchSettled`). kairosd raises an Approval card ("… ended its turn and its task is in QA: ready for your review.") with no turn and no intervention counted, even while a turn runs or the hourly budget is spent. Questions, provider errors, blocks, failures, and attention requests always go to a turn.
- The turn acts by the prompt's ordered rules. It answers a question from the plan, documents, code, or simple research with `kairos agent message`. On a usage limit, it checks for a handoff to the other provider and makes one itself if there is none, or schedules a resume at the reset. It tells an agent whose turn ended early to continue. On a failure, it starts one second agent. It escalates design conflicts with the master plan, approvals, and anything irreversible.
- **Loop guards.** If an agent stops again within 5 minutes of each of its last 3 interventions, or has had 12 interventions in 6 hours, kairosd escalates it directly instead of starting another turn. A failed watch turn escalates its agents too.
- `kairos agent approve` (ECX-030, `services/kairosd/src/approvals/service.ts`) answers permission prompts for every provider in one command, in both a user's turn and a watch turn. `@kairos/domain/approval-dialog` recognises each provider's dialog and picks its key. The prompt tells the Orchestrator to use it and never to attach to or script a terminal.
- `kairos agent message` is a resume schedule (KAI-128) that fires now. Kairos types the text once the agent is ready, waits up to 30 minutes, and never types into a permission dialog.

**Escalations.** A turn ends each item that needs the user with a line `NEEDS-YOU: KEY | agent | reason | text`. kairosd keeps these lines as open escalations, stored in `<support>/qchat/orchestrator.json` (at most 50, deduplicated). An escalation closes when its attention record resolves, or when the user dismisses it (`qchat.clear` with `escalation_id`). KAI-165 (the maintainer, 2026-12-07): the escalations show only inside the replies that raised them (the `needs_you` lines of the message); the separate Needs-you cards above the transcript repeated them and are gone. The watcher's own escalations (loop guards, settled turn ends, a failed watch turn) therefore also land in the chat: as a watch note "Kairos brings this to you directly." with the lines, or on the failed reply. A new card notifies on the "Orchestrator needs you" row in Settings › Notifications. This Mac is on by default; Email and iMessage are off. kairosd sends the email and iMessage. The desktop shows the banner with `OrchestratorNotifier`, which long-polls `qchat.get` with `summary: true` only while Watch agents and This Mac are both on. While the Orchestrator watches and "Quiet while it watches" is on (default on), the ordinary notifications for the stops it handles are held (`orchestratorHolds`). Permission dialogs and everything else still notify.

**The panel:**

- In orchestrator mode, the panel takes its own accent color, set in Settings › Harness › QChat Orchestrator. The color is scoped to `.qchat.orchestrator` and derived as Appearance's highlight color is.
- A mode switch at the top shows the count of open escalations.
- The watch bar shows the Watch agents switch and its status: tasks watched, agents queued, or a pause reason.
- A reply's Needs-you lines come with Open agent and, while the escalation is open, Dismiss (KAI-165; the cards are gone).
- While a turn runs, a live view shows what the turn is analyzing (chips) and a terminal-style feed of its commands, tool calls, output, and text. The feed is parsed from Claude's `stream-json` or Codex's `--json` stdout, and kairosd advances `qchat.get`'s revision at most once a second while a window waits on it.
- On the rail's QChat tab the chat takes the whole rail from its very top (the maintainer, 2026-12-07): the project header, the Focus · Completed · QChat row and the Tree · Board · Grid · Schedule row give way to one bar with Back (returns to Focus), the chat's title with the project, and the side-panel and collapse buttons.

M16-C4 still holds: with Watch agents off (the default), the app sends 0 idle requests. Tests: `packages/domain/test/qchat-modes.test.mjs`, the KAI-154 cases in `services/kairosd/test/qchat.test.mjs` and `notifications.test.mjs`, `apps/cli/test/schedule-commands.test.mjs`, and `apps/desktop/test/qchat.test.mjs`.

### 13.1d The Orchestrator's permissions and its highlight in Supervise (KAI-165)

The maintainer (2026-12-07): the Orchestrator's commands failed under the sandbox, and the user could not tell which agent it was working on.

- **Permissions.** The Orchestrator's turns run in their own mode, `qchat.orchestrator.permission` (Settings › Harness › QChat Orchestrator › Permissions), bypass by default: Claude `--dangerously-skip-permissions`, Codex `--dangerously-bypass-approvals-and-sandbox`. Under ask and auto, the allowlist and the sandbox denied many of its `kairos` commands and its reads of agents' worktrees, and a headless turn cannot answer a prompt. The setting takes any provider's mode; a mode the current provider lacks runs as ask (13.1b's mapping). The App assistant keeps `permissions.<provider>`. The turn's reach into Kairos is still what its `kairos` CLI allows with the user's token.
- **The highlight** is a hook, not a command the prompt teaches: kairosd already parses the running turn's stream for the live view, and the newest command or tool line that names an agent id, a session id, or a task key (`kairos agent message <id>`, `kairos session resume <id>`, `kairos session list --task KAI-7`, `Read …/tasks/KAI-7/plan.md`) becomes `orchestrator.looking` (`{ ids, keys }`) in every `QChatState`, merged over the orchestrator tab and task chats with a running turn; a watch turn starts with the agents it was started for. Output and text never count, only what the turn does. The references are raw; the desktop matches them (`supervise/model.ts` `lookedAt`): a pane whose agent or live session is named, a task tile at the tasks level when any of its agents is, or every pane of a task named without an agent. The pane wears the Orchestrator's color (a ring and glow) and an "Orchestrator" chip while the turn runs.
- **No new request.** The renderer keeps one looking store per window (`qchat/model.ts`), fed by every parsed state: the QChat panel's long poll and the orchestrator notifier's summary poll (Watch on). Supervise subscribes to the store and sends nothing; when the last poll stops, the store empties. M16-C4 and the 30-session gate still measure 0.
- Tests: the KAI-165 cases in `packages/domain/test/qchat-modes.test.mjs`, `services/kairosd/test/qchat.test.mjs`, and `apps/desktop/test/qchat.test.mjs`. KSP: `QChatState.orchestrator.looking` and the `qchat.orchestrator.permission` setting, additive (CHANGELOG 2026-12-07).

### 13.1e One Orchestrator per project, and All over them (KAI-227)

The maintainer (2026-12-15) opened QChat in Kairos and found it talking about ECC work: every project shared the one `tab:orchestrator` chat, and the selected project only changed the prompt. Now each project has its own Orchestrator. Where 13.1c and 13.1d say "the Orchestrator", read the shown project's.

- **Conversations.** A project's Orchestrator is the conversation `project:<project_id>`, stored as `conversations/project-<id>.json`. `tab:orchestrator` is the All Orchestrator and keeps the history from before. The active tab is still shared by every window; each request may carry `project_id`, the project that window shows, and it decides which Orchestrator the orchestrator tab stands for. The App assistant's tabs and the task chats are unchanged.
- **What a project's Orchestrator gets.** Its project's contract, task snapshot, agents, and documentation links. If the message names another project's task, the turn gets that task's key and project only, and points the user to that project's Orchestrator. The prompt forbids acting on another project; with bypass permissions this is an instruction, not a sandbox.
- **What All gets.** Every project's agents and documents as before, plus one entry per project Orchestrator: open tasks, working or idle, its last reply (400 characters), and what needs the user.
- **How they communicate.** All runs `kairos orchestrator message <project> "<request>" --wait <seconds>`. The message shows as "ALL ORCHESTRATOR" in the project's chat, never as the user's, and cannot grant an approval that only the user can give. kairosd posts each reply that All's asking turn did not read in All's chat once that turn has ended, labeled with the project, and starts no turn. Messages go only from All to a project: the CLI refuses `message` in any other QChat turn and in an agent's shell. `kairosd` sets `KAIROS_QCHAT_CONVERSATION` in each turn for this.
- **The watch.** One switch covers every project. Each watch turn holds one project's agents and runs in that project's chat, so a busy Orchestrator delays only its own. All of them share the 8 turns per hour.
- **Escalations** carry their `project_id`. A project's view shows its own; All's shows every one. Open ones from before have none and show in All.
- **The panel** says which project the Orchestrator covers, above the transcript and on each reply, from the conversation kairosd answered with. In All, a strip lists each project's Orchestrator with a spinner while it works and its count of items that need the user; a click shows that project. A project's panel links back to All.
- **Phones.** A device paired for some projects does not get `orchestrator.projects`.
- Tests: the KAI-227 cases in `packages/domain/test/qchat.test.mjs` and `qchat-modes.test.mjs`, `services/kairosd/test/qchat.test.mjs`, and `apps/desktop/test/qchat.test.mjs`, and `apps/cli/test/orchestrator-commands.test.mjs`. KSP: CHANGELOG 2026-12-15, additive.

### 13.2 Still later

- **Nine-stage badges** at rail density (KAI-105 owns agent stage).
- **Device notifications** that navigate to a task (M20, outline 3.10).
- **The compact window's saved position and size.**

### Native Copilot QChat (KAI-148)

Both QChat modes support the native Copilot CLI's one-shot prompt mode, with the actual request passed in the prompt argument and native JSONL streaming. An owned stdio MCP gateway exposes the mode's existing Kairos command allowlist through validated argv tokens, plus file reads, glob/literal search and task-file edits. Only Orchestrator receives public-page research fetch. The gateway never exposes an arbitrary shell or provider executable override. Native built-in and custom tools are excluded; assistant exposes six owned tools and Orchestrator seven. These boundaries apply even with Allow all permission.

Native interactive agents offer configured default and Allow all. QChat separately supports Assisted approval because native prompt mode supports it; interactive mode rejects that flag. Configured default retains native policy and allow rules and does not promise a manual approval reset. Headless denial is reported as a failed/refused action rather than an interactive prompt the user cannot answer. Existing providers and permission defaults remain unchanged.

The authenticated native model catalog supplies per-model effort choices. Choosing a different extraction model does not inherit placement effort; the UI's default label matches the effective model. A version-only account check confirms installation, while authenticated model calls qualify access.
