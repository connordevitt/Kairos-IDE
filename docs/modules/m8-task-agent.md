# M8: Task and agent organization

**Status:** Phase 1 contract, draft 2026-11-12 (KAI-024), revised 2026-11-15 for the D4 cold review (KAI-027) and KAI-026's Codex evidence, and 2026-11-19 for AP-D5-6 (status-marker experiment arms, sections 7.3 and 8.3). Each D4 finding's disposition is in KAI-024 `evidence/d4-dispositions.md`. No Kairos code implements it yet. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs from the master plan are proposals in the KAI-024 evidence folder (`amendment-proposals.md`), never silent edits.

**Consumers.** Outline 1.3 (identity spine) builds sections 3 to 6. Outline 1.6 (Codex and generic PTY adapters) builds sections 7 to 9. Outline 1.7 (P1), 1.8 (usage capture), and 1.9 ([M20](m20-attention.md), minimal attention) consume sections 6, 8, and 10.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule forbids assuming macOS. The capability manifest (section 7.3) carries the OS dimension. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Living reference.** The master plan warns that M8 ports from Focus Queue, which is still changing. Focus Queue precedents cited here were read from `Docs/BACKEND_INTERFACE.md` in the ECCFocusQueue repository on 2026-11-12 (sections 3.1, 3.6, 6.2, 8.3).

**Coordination.** M4 (KAI-022) owns wire schemas and error codes; this file names endpoints as the master plan's M4 API table does. M5 and M9 (KAI-023) own tables and worktrees; this file names tables as master plan §3 M5 does. Where M8 needs a column or table beyond M5's minimum schema, section 11 lists it for KAI-023. KAI-026 (E2) drafted the Codex macOS manifest entry and the Codex hooks trust review; section 7.4 summarizes the entry, with the results of its 2026-11-18 live tests E1 to E9, and section 15 lists what live test E10 still settles.

## 1. Purpose

M8 is the identity and lifecycle spine. It gives every project, task, agent, workspace, provider conversation, and runtime generation its own stable identity. It launches every agent under exactly one task. It turns provider and process signals into truthful status, and it accepts completion only with explicit evidence.

Phase 1 needs the identity model, the three state machines, the adapter interface, the capability manifest, the Codex adapter, the generic PTY adapter, and source-ranked status. Other providers' full adapters are later-phase content (section 16).

## 2. Owned state

| State | Location | Notes |
|---|---|---|
| Projects, tasks, agents | `projects`, `tasks`, `agents` tables (M5) | Section 3 |
| Session and runtime identity | `sessions` table; runtime history in `events` | Section 3.3 |
| Status observations | `observations` table (master plan §3 M5 columns), created by M5's outline 1.6 migration. KAI023-AP2 (revised) adds the outline line | Section 8 |
| Completion records | `completions` table, created by M5's outline 1.9 migration | Section 9 |
| Capability manifest | `packages/providers/manifest/*.json`, versioned in the repository | Section 7.3 |
| Provider adapters | `packages/providers/` (master plan §6) | Section 7 |
| Per-runtime tokens (hook token, report token) | Plaintext in coordinator memory and in transit only. `sessions.hook_token_hash` and `sessions.report_token_hash` hold the SHA-256 of each (M5 `1aad69b` section 4.2, outline 1.7 migration; HR-D4-2 A). Delivered per section 8.4: the hook token only inside Kairos-owned hook commands in the provider's argv; the report token only in the agent's environment | Section 8.4; neither the token nor its hash is ever written to events, logs, or error details |

M8 owns no files under `<support>/tasks/`; [M6](m6-context-scoped-data.md) owns that layout. M9 owns worktree paths and branches. The PTY host ([M2](m2-pty-host.md)) owns processes. M8 records their identities and never their handles.

## 3. Identity model

### 3.1 Identifiers

Every ID below is a UUIDv7 (RFC 9562): 128 bits, time-sortable, minted by `kairosd` [MP: "UUIDv7 or equivalent time-sortable 128-bit"]. IDs are opaque to clients and never reused.

| Entity | ID | Labels (never keys) | Immutable fields |
|---|---|---|---|
| Project | `project_id` | `name` | `project_id` |
| Task | `task_id` | `key` (for example `KAI-024`), `title` | `task_id`, `project_id`; `key` except by a rekey (rule 6) |
| Agent | `agent_id` | `title`, `description` | `agent_id`, `task_id`, `provider` |
| Workspace | `workspace_id` | Path is recorded, never a key | `workspace_id`, `immutable_path` (M9) |
| Session | `session_id` | None | `session_id`, `task_id`, `agent_id` |
| Runtime generation | `runtime_id`, plus `runtime_epoch` | None | Both |
| Provider conversation | `(provider, provider_session_id)` | None | Set once per agent (section 3.4) |
| Observation, completion, attention | `observation_id`, `completion_id`, `attention_id` | None | All fields; corrections append |

**Rules.**

1. Human names are labels [MP]. `title` and `name` may change. `key` is the task's human handle: `NOT NULL`, unique per install (not per project), and changeable only by the alias-preserving rekey in rule 6. M6's `tasks/<TASK-ID>/` folder is named by `key`, so two projects can never share one. `task.create` (P-1) takes an optional `key`. A given key must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`, so it is always one safe path component (AP-034-6). Without one, `kairosd` mints `task-` plus 12 random lowercase hex digits and draws again if the unique index refuses it. M5 and M9 use the same column name, `tasks.key`, and M9's empty-key fallback then never fires. `task.create` sets a new task's `order_key` to its UUIDv7 `task_id`, so it sorts last in its project until M16's queue operations arrive in Phase 3 (AP-034-7).
2. Paths are never primary keys [MP]. A workspace path is stored with the machine identity (`install_id`, [M1](m1-coordinator.md) section 4.1) that recorded it.
3. A PID is metadata only [MP: "PID alone is never proof of ownership"]. Nothing is adopted, matched, or deduplicated by PID; [M1](m1-coordinator.md) section 7 adopts by `(session_id, runtime_epoch)`.
4. Tables reference each other only by these IDs. No foreign key points at a label or a path.
5. The database enforces the immutable fields, not only the service: M5 triggers refuse a changed value of `tasks.project_id`, `tasks.key` (except as rule 6 allows), `agents.task_id`, `agents.provider`, `sessions.task_id`, and `sessions.agent_id`, and a second value of a set `agents.provider_session_id` (section 11).
6. **Rekey (KAI-156; the maintainer chose ECX on 2026-12-06 and alias-preserving Option A on 2026-12-07).** `project.update` (desktop and cli only, receipted) changes a project's task prefix after creation (`task_prefix`, with project.setup's rule). It refuses a prefix any project this host knows uses now (peers' projects included: `projects` is shared under M21), or one another project's current, canonical or former keys start with, so a former prefix stays reserved to its project. New tasks continue the numbering across the project's current and former prefixes and never reuse a number (`ECX-029` after `ECC-028`). With `rekey`, every task under a former prefix gets the new prefix and keeps its number (`ECC-005` becomes `ECX-005`) in the same transaction: its old key is inserted into `task_key_aliases` for the same task first, then the key changes through M21's rename path (`key_epoch + 1`, `renamed_from` = the old key), so every key ever issued by a rekey still names exactly one task. A retry with the same `command_id` replays; a new command with the current prefix renames only what is left. Every lookup by key (`task.resolve`, the CLI's `findTask` behind `schedule add`, `session create --task`, `notify`, `library`, `placement`, canvas, remote and phone scope, QChat, `data.place` and `context.read`, scoped-data reconciliation, and the Development process: brief, guideline, link, unlink, dependencies, reconcile, Focus Queue import and the concept record) tries the current key first, then the aliases; every surface shows the current key. `development.json` stays outside the transaction: kairosd projects its stored keys onto current ones at every load, and stores current keys at its next real change. kairosd then moves `tasks/<OLD>/` to `tasks/<NEW>/` and leaves a relative link at the old name, so paths an agent or a script already holds keep working; a peer that applies the rename does the same. Branch names, worktree paths, written runtime context files and journal entries keep the key they were made with. M21 collision renames (section 5.3 there) keep no alias: the old key then names the winning task.

### 3.2 Ownership: an agent belongs to exactly one task

- `agents.task_id` is `NOT NULL` and immutable [MP: "an agent is launched under exactly one task"]. No endpoint changes it.
- `session.create` requires `task_id`. A request without one is refused before any side effect.
- Moving work to another task creates a new agent. An agent is never retargeted, matching Focus Queue's immutable-assignment rule.
- An agent has at most one live session, and all its sessions and runtime generations share its one worktree (M9 section 1, KAI-023: "another checkout means a new agent"). A second isolated worktree in the same task therefore means a new agent, never a second session. M4 section 6.3 refuses a second live session with `E_SPAWN_CONFLICT`. KAI-027's review (section 8, HR-D4-3) carries the matching master plan wording to the maintainer.
- A task owns its agents, sessions, workspaces, token records, and reports [MP]. Library artifacts belong to the project since migration 0018 (the maintainer, 2026-12-02); a task is their provenance (`origin_task_id`) and draws a view of them ([M7](m7-library.md) section 4.3). Deleting a task is not a Phase 1 operation; closing it (section 5.1) keeps every record.

### 3.3 Sessions and runtime generations

A session is one terminal-backed run slot for an agent. A runtime generation is one process lifetime inside it.

- `session_id` is stable across resume. Each spawn or resume mints a new `runtime_id` and sets `runtime_epoch` to the previous value plus 1, starting at 1. This answers KAI-014 N9: `runtime_id` and `(session_id, runtime_epoch)` are one-to-one, and [M2](m2-pty-host.md) section 2 keys on the pair.
- `sessions` holds the current generation (`runtime_id`, `epoch`). Its one `state` column holds M8's runtime state (section 6), with `terminating` and `ended` beside it. [M1](m1-coordinator.md)'s KSP session state, which `SessionView.state` carries, is never stored. It is derived through the section 6.2 mapping from `state`, `terminating`, `ended`, `exit_json`, and host liveness (whether the host currently reports the process `running`). One column never holds both vocabularies. Each generation's start and end append `runtime.started` and `runtime.ended` events, which carry `runtime_id`, `runtime_epoch`, `pid` (metadata), and the final runtime state. The full history is the event journal.
- `usage_events.run_id` carries the `runtime_id` that produced the usage ([M10](m10-analytics.md)).
- `sessions.task_id` and `sessions.agent_id` are both `NOT NULL` (M5 `1b6510e`). `sessions.task_id` must equal `agents.task_id`, enforced by a composite foreign key to `agents (id, task_id)`. Every session has an agent. A plain shell launched under a task is an agent under the generic adapter (provider `generic`, argv the user's shell), so it gets its workspace through M9's agent assignment like any agent.

### 3.4 Provider identity is distinct from process identity

| Identity | Example | Lifetime | Source |
|---|---|---|---|
| Provider conversation | Codex thread ID | Survives resume; owned by the provider's store | Observed from inside the session (section 8.4) |
| Runtime | `runtime_id`, `runtime_epoch` | One process lifetime | Minted by `kairosd` |
| Process | PID, process group | One process lifetime | Reported by M2, metadata only |

- `agents.provider_session_id` is set from the first valid in-session identity observation and never overwritten. A later observation naming a different conversation is recorded as an observation, refused as identity, and raises a `runtime_fault` attention ([M20](m20-attention.md)).
- Uniqueness is scoped to `(provider, provider_session_id)` [MP: "scoped uniqueness follows the provider contract"].
- Kairos never scans transcripts or runs provider history commands to adopt, discover, or fake *another* conversation [MP]: no matching by recency, content, or a picker such as `codex resume --last`. Resume uses only the recorded ID (section 6.3). One narrow read is allowed, to bind a runtime's *own* conversation from a source section 7.4 ranks: when the ID is not already known from inside the session, the adapter may list only the provider's dated transcript folders between this runtime's spawn and now. It accepts only a file written since the spawn whose first record names this agent's own worktree, and only when exactly one file matches. Otherwise the identity stays `unknown`. When an in-session ID exists (a Kairos-owned hook, once hooks are enabled), only that ID's file is read (AP-036-1, the maintainer D1 = A, 2026-11-17).
- A provider's sub-agent threads attach to the parent agent and never create an agent. Focus Queue records this rule for Codex sub-agents (`BACKEND_INTERFACE.md` §3.1); the Codex fields that identify a sub-agent are settled by KAI-026 (section 15).

### 3.5 B4 traceability

Every record below resolves to exactly one `task_id` through a fixed path. Section 13's M8-C3 runs this as one query suite.

| Record | Path to `task_id` | Exception |
|---|---|---|
| Session | `sessions.task_id` | None |
| Managed workspace | Its assignment to an agent, then `agents.task_id`; M9 records `task_id` on the workspace | The primary checkout is shared and owned by no task; each of its assignments traces instead |
| Artifact | `artifacts.project_id` to the project, and `origin_task_id` (when set) to a task of that project; a named workspace's task is of that project | Project-wide resources with no origin task, by design (M7 section 4.3); `checked` counts them, and they report `task_id` null |
| Token record | `usage_events.task_id`, which must equal the agent's task when `run_id` is set. A `run_id` from an earlier generation resolves through its `runtime.started` event, because `sessions` holds only the current one. The suite checks this; no database constraint does | Benchmark fixture rows with `run_id = null` are not agent token records |
| Observation, completion, agent-scoped attention | `agent_id`, then `agents.task_id` | None |
| Host-scoped attention ([M20](m20-attention.md) section 3.2) | None | Traces to no task by design: `host_unresponsive` and `unmanaged` concern the host or a session Kairos has no record of. The suite counts these separately and requires `task_id IS NULL` on each |

### 3.5a Provider binaries (KAI-099)

A launch whose `provider_options` names no `binary` (Codex, Kimi), or a generic command whose first word is a bare program name (the desktop's Claude profile sends `claude ...`), runs the installed CLI that kairosd finds: `~/.local/bin`, `~/.kimi-code/bin` for Kimi, `/opt/homebrew/bin`, `/usr/local/bin`, other user tool folders, `PATH`, then the login shell's `$commands` table, which holds external programs only, so an alias or shell function never answers. The result is an absolute executable path. None found refuses `E_INVALID_ARGUMENT` with an install-and-sign-in hint. An explicit `binary` must still be absolute and wins. Kimi's `provider_options.effort` (`low`, `high`, `max`) becomes `KIMI_MODEL_THINKING_EFFORT`. This supersedes KAI-075's "the app does not resolve PATH" for launches that omit the binary (the maintainer, 2026-11-30).

### 3.5b Optional project repository, and where an agent works (KAI-099, KAI-327)

A project needs only a name, as in Focus Queue; its repository is optional (the maintainer, 2026-11-30). A new agent gets its own worktree only when its project has a Git repository (the maintainer, 2026-12-21, KAI-327; this replaces KAI-099's silent scratch repository). A *real* repository is a registered checkout that exists on this machine and is not a Kairos scratch one. `services/kairosd/src/launch/project-workspace.ts` decides for every launch that starts a new agent (New Task, New Agent, the CLI, an orchestrator, a schedule):

| `provider_options` | Project with one real repository | Project with none |
|---|---|---|
| neither field | A worktree of it | Its folder, no worktree |
| `worktree: true` | A worktree of it | A worktree of a private scratch repository at `<support>/scratch-workspaces/<project_id>` (branch `main`, one commit), made and registered once |
| `worktree: false` | The checkout itself, no worktree | Its folder, no worktree |
| `folder: "<absolute path>"` | That folder, no worktree | That folder, no worktree |

- **The project's folder** is the one it was set up in (`project_folders`, written by `project.setup` when there is no repository) while it exists, else `<support>/projects/<project_id>/workspace`, made at the first launch. Several agents may share it.
- **Several real repositories** need a choice: `repository_id` or `folder`, else `E_INVALID_ARGUMENT` with `reason_code: "several_repositories"` before anything is written.
- **Refusals.** `folder` must be an existing directory and excludes `worktree: true`, `repository_id`, and `base`; `worktree: false` excludes `base`.
- **An existing agent** keeps the workspace it has (M9 section 3.3), so agents already in scratch worktrees stay there.
- The options ride in `provider_options`, as `node` does, so a schedule carries them and `session.create` and `schedule.add` keep their schemas. `project.repositories` ([M4](m4-ksp.md)) is the read behind the launch sheets' toggle ([M16](m16-sidebar-tracker.md) section 5). The CLI has `--worktree`, `--no-worktree`, and `--folder <dir>`.

**Agent permissions (KAI-139, KAI-147).** Settings and the New Task/New Agent launch sheets use each provider's own choices, from the shared domain catalog. Claude offers Manual, Accept edits, Plan, Auto, Don't ask (deny unapproved tools), and Dangerously skip permissions. Codex offers Ask when needed (sandboxed), Never ask (sandboxed), and Full access. Kimi offers CLI default (usually Always Ask), Ask When Needed (`--yolo`), and Never Ask (`--auto`). Existing saved `ask`/`auto`/`bypass` values keep their behavior; only Claude accepts `acceptEdits`/`plan`/`dontAsk`. Claude Auto can fall back according to the model, account, and managed policy. Kimi has no explicit Always Ask flag, so its own configured default applies when no flag is passed. Each launch uses only the flags in its reviewed manifest entry. Kimi 2.9.0 has its own entry; future unreviewed minors still degrade with a notice. Scheduled launches validate the same provider-specific choices as immediate launches. [Kairos sandboxing](../kairos-sandboxing.md) has its own planned/unavailable Settings section and launch status; provider choices do not enable Kairos OS enforcement. See [research and sanity evidence](../evidence/kai-139-provider-permissions.md).

**Kimi status recovery (KAI-139 follow-up).** A coordinator restart may enable a newly verified read-only transcript source for an existing generic Kimi runtime, selected by the exact recorded running version. This changes the in-memory status policy only: the stored launch entry, permissions, hooks, argv, home, workspace and process remain unchanged. A manually resumed conversation may use an older wire file only when the recorded explicit `--session`/`-S` target matches its durable provider-session binding; the index must still match the worktree and stay inside the recorded home, and event filtering still excludes prior-runtime history. The transcript driver upgrades an existing agents-directory watch from shallow to recursive after opening the reader. Coordinator activation can adopt these sessions while keeping the existing PTY host; the change requires no global drain.

**Folder trust.** Each provider's "trust this folder?" check would stop a new agent. kairosd answers it the way Focus Queue does: Claude's config marks each scratch repository and managed project folder Kairos made trusted; in a folder of the user's own, Claude asks them once (KAI-327) (Claude Code 2.1.332 matches a worktree to its main repository and checks no parent folders; worktrees of a user's repository use the trust the user gave it); Codex gets `-c projects={"<worktree>"={trust_level="trusted"}}` for the run only; Kimi gets `KIMI_CODE_TRUST_WORKSPACE=1`.

### 3.6 Placement (KAI-088)

Kairos places a launch the way Focus Queue does (plan.md, "Focus Queue-style agent placement and Git lifecycle", the maintainer 2026-11-26). `placement.resolve` and a `session.create` with no `task_id` run one rule, `@kairos/domain` `placement.ts`, over Git facts kairosd reads first.

1. **Project.** A registered repository matches the working directory when its Git common dir equals the directory's (`git rev-parse --git-common-dir`, both realpaths), or when both `origin` URLs normalize to the same `host/owner/repo` (Focus Queue's `normalizedRemote`; local paths never match). More than one matching project, with none selected, is `blocked-conflict`, reason `ambiguous`; a selected project that matches always wins (rule 6, KAI-323). No match is the inbox project, reason `no-repository` (not in Git) or `unregistered-repository`. Since KAI-187 (the maintainer 2026-12-11) the inbox is the built-in All project (migration 0023), not an auto-created `Other`.
2. **Task, in priority order.** A resumed provider session (`agents.provider_session_id`), then an explicit `task_id` (UUID or key, keys ignoring case; an unknown one is `E_NOT_FOUND`), then a ticket key in the prompt that matches exactly one existing open task (`backlog`, `in-progress` or `qa`; KAI-099). A prompt naming a closed task therefore creates a new task; an explicit `task_id` still finds a closed one. A found task fixes the project: if that project has repositories and none matches the directory, the answer is `blocked-conflict`, reason `conflicting`.
2a. **Task matching (KAI-152, the maintainer 2026-12-11).** When step 2 finds nothing and step 3 would create a task in a project, kairosd first runs the task matcher with the strategy in Settings (`placement.strategy`; default `strict` since 2026-12-16; `off` skips this step). A read-only query, `placement.match_scope`, runs this same rule and answers that project's open, unarchived tasks. The matcher ranks them against the prompt with BM25 (key, title, summary, and for the module strategy the task's Process step and module), keeps the top 10, and sends the strategy's prompt from `<support>/user/task-matching/<id>.md` (the All project's folder, so Review edits it; kairosd writes missing defaults at start, and replaces a file that still equals an older default) on the first provider in `models.provider_order` that answers, all within one call's 30 s limit. `strict` makes one call that answers `task_id` or null with a self-reported confidence. Every strategy joins at `placement.match_confidence` or more (default 0.6, the Settings slider). `balanced`, `feature`, and `modules` make three parallel calls, each with the shortlist in a different order, that label up to three tasks `same`, `feature`, or `related` with a confidence; a task joins when at least 2 answers name it with a joining relation (`same` for balanced; `same` or `feature` for the others) at that mean confidence, preferring more `same` votes, then more votes, then confidence, then keyword rank. The file's front matter can change samples (1 to 5), `join_on`, and `min_votes`. A task named at 0.3 or more but not joined is a *likely* task: the record's `match` has `join` false. An answer from Codex never joins; at 0.85 or more it is a likely task. New Task first sends `placement.resolve` with `create` false and `match` true, which creates nothing: a sure match launches with that `task_id`, a likely one asks "Add to KAI-N" or "Create a new task", and a new task launches with `match` false, so no second call is made. Other launches have nobody to ask and create the task. A launch on another Mac is matched there. The chosen task's ID goes into the receipted transaction as `matched_task`; the handler uses it only when the task is still open and in the project the launch would create its task in, so the answer is `placed`, reason `matched-task`, with no new task. A replay answers from its receipt and never calls the model again. Any matcher failure (CLI missing, timeout, malformed answer, unreadable file) means no match. Each decision is appended to `<support>/placement-matches.jsonl` (0600): strategy, rule, shortlist keys, each answer's votes or error, tallies, the chosen key, and duration, never the prompt text.
3. **Creation.** Otherwise, when `create` is set and the prompt is nonblank, a new task `<PREFIX>-NNN` is created in the project: status `backlog`, title from the prompt's first line (at most 80 characters), key max + 1 over that prefix. The prefix is the project name's first three letters or digits (`Kairos` is `KAI`); a stored `task_prefix` wins, so All's tasks are `ALL-NNN`. A matched project with no task and no creation is `project-inbox`, reason `no-task`.
4. **Idempotency.** The handler runs as one receipted transaction under the request's `command_id`, so a retry replays the same project and task and never creates a second one. A `session.create` without `task_id` derives its placement `command_id` from its own.
5. **Assignment (M9).** When the task is found and an agent is known, by provider session or because the directory is that agent's linked worktree, placement returns that agent and its one immutable workspace. A relaunch then reuses the workspace; it never provisions a second one.
6. **Project-named placement (KAI-099, KAI-327).** The desktop has no working directory, so its New task sends `project_id` in place of `cwd`. kairosd places from that project's one repository's primary checkout, and steps 1 to 5 run unchanged from there. A scratch repository Kairos made while the project had none (KAI-099) only stands in: once a real checkout is registered beside it, the real one is chosen and the scratch one is not counted (KAI-182). It stays registered for the worktrees already made from it. A launch without a worktree (section 3.5b) places in folder mode: it stays in the named project, finds or creates the task by steps 2 and 3, matches no repository, and the record has none. New Task's matching question (step 2a) does the same, whatever the project's repositories. Otherwise a project with several refuses `E_INVALID_ARGUMENT` ("several repositories"), the [M16](m16-sidebar-tracker.md) section 5 repository-choice rows. A body with neither `cwd` nor `project_id` refuses `E_INVALID_ARGUMENT`. The record's `cwd` names the realpath placement ran from; the receipted result stores it, so a replay writes the same `cwd`, never `""`. `project_id` joins the input hash only when given, so existing receipts still replay.
   - **Scope.** A named project scopes the whole rule: placement never routes outside it. A session match, explicit task, or prompt ticket that resolves to another project's task is `blocked-conflict`, reason `conflicting`. A checkout the named project uses places in that project, with that project's repository, however many other projects match it too (KAI-323, the maintainer 2026-12-20); one that only other projects use is `blocked-conflict`, reason `conflicting`. Both messages name the selected project and the others, and the record's `project_id` is the selected project.
   - **Both fields.** A body with both `cwd` and `project_id` refuses `E_INVALID_ARGUMENT` (`field: "cwd"`) unless the cwd's repository belongs to that project; then placement runs from the cwd inside that project.
7. **Record.** kairosd writes the answer to `<support>/placements/<command_id>.json`, mode 0600, through a temp file and a rename, refusing any symlink on the path ([M6](m6-context-scoped-data.md) section 4.3's path check). It mirrors Focus Queue's capsule: status, reason, message, remediation, project, task, agent, repository path and remote, workspace path and branch, and the user, project and task `data.md` paths, which it creates empty (0600) when missing.

| Status | Reasons | `session.create` without `task_id` |
|---|---|---|
| `placed` | `session-match`, `explicit-task`, `prompt-ticket`, `matched-task`, `created-task` | Provisions and launches (P1) when a repository matched |
| `project-inbox` | `no-repository`, `unregistered-repository`, `no-task` | Refuses `E_WORKSPACE_UNAVAILABLE` with the remediation; starts nothing |
| `blocked-conflict` | `ambiguous`, `conflicting` | Refuses `E_WORKSPACE_CONFLICT`; starts nothing and creates no task |

### 3.7 Scheduled agent actions (KAI-128)

Focus Queue's scheduling, ported: `LaunchScheduler.swift` (a new agent on a task at a time, once or repeating), `ScheduledAgentResume.swift` (one prompt to one existing live agent, pinned to its exact session, with a latest-delivery deadline), and `ScheduleRunHistory.swift` (a two-day run history). kairosd stores them in `kairos.db` (`schedules`, `schedule_runs`; migration `0020-schedules`, [M5](m5-storage.md) section 4.2) and fires them itself, with no app open. The wire contract is `schedules.schema.json` (the Schedules group, [M4](m4-ksp.md) section 6.1); `schedule.add`, `schedule.cancel`, and `schedule.retime` are receipted Mutations (M4 section 7), and every write appends `schedule.updated` on the `schedule` aggregate with `{ schedule_id, task_id, action, state, revision }`.

**Model and states.** One row per schedule: `action` (`launch` | `resume`), the task, `title`, `prompt`, `fire_at`, and per action either `provider`, `provider_options_json`, `repeat_every_ms` (launch) or `expires_at` and the pinned target — `agent_id`, `session_id`, `runtime_epoch`, `runtime_id`, `provider_session_id`, `workspace_path`, copied from the agent's live session at add time (resume). States: `pending` → `claimed` → `completed` | `failed`, or `pending` → `expired` (a resume past its latest delivery); a launch's state is only ever `pending`, `completed`, or `failed`, and a repeating launch stays `pending` with an advanced `fire_at`. A resume left `claimed` means delivery is unknown; it is never eligible again and never retried, and its history entry reads `interrupted`.

**Firing.** One timer to the earliest pending `fire_at`, capped at 60 s so a sleeping machine or a clock change is caught within a minute, re-armed after every add, retime, cancel, and fire. Each fire pass runs `schedule.claim_due` first: in one transaction every due resume is claimed (or expired) and every due launch is advanced or marked `completed`, each run recorded `interrupted` with the launch's `command_id` minted in the same transaction. Only then do side effects run, off the control loop at P3 (master plan section 5.4), one fire at a time, every error caught and traced; a bad row is finished `failed` with a detail and never stops the loop. A launch then goes through `session.create`'s provider path with that recorded `command_id`, so a crash before the outcome re-drives the same launch, which the launch pipeline replays or joins — never a second agent. A repeating launch stays anchored: the next fire is `fire_at + k × interval` with the smallest k landing strictly after now, so a missed night fires once, not as a burst. The interval is fixed milliseconds: across a DST change a daily series keeps its UTC instant and moves one hour on the local clock. A resume re-validates the whole target right before the first byte (Focus Queue's `authorizeFinalSubmission`): the task and agent exist, the agent is not resolved or archived, and the provider, provider session, pinned session, runtime generation, and workspace are unchanged, with the session live (section 6.1). A resume pinned to a session that a drain or a restart ended fails at fire time as "target changed" — Focus Queue's rule.

**Delivery (KAI-128 lane 5).** kairosd types a resume's prompt, and a Kimi launch's first prompt, into the live session itself (`services/kairosd/src/schedule/deliver.ts`, `daemon.ts` `deliverPrompt`), as Focus Queue's `TmuxController.submitPrompt` does:
1. **Readiness.** It waits for the agent to be ready for input: up to 15 s for a resume (Focus Queue's bound), up to 120 s for a Kimi launch (the desktop's first-prompt bound). A Claude or Codex resume waits for the pinned session's durable runtime state `waiting_input` (section 6.1), which hooks set at each turn end; `waiting_approval` and `blocked` never count, so a prompt never answers a dialog. That is stricter than Focus Queue, which types into Claude and Codex at any time, so a resume that fires mid-turn waits for the turn to end. Every Kimi delivery, launch or resume, waits for Kimi's input box (a row starting `│ >`: the desktop's `first-prompt.ts` rule, and Focus Queue's `inputIsReady(.kimi)`) on kairosd's own M3 snapshot of the screen. A new Kimi TUI has no turn yet, and Kimi's wire log sets the durable state only for a Kimi version with a verified provider manifest (2.8.x and 2.9.x after KAI-139); unreviewed versions retain process-only status. A Kimi resume still never types while the durable state is `waiting_approval` or `blocked` (`readinessCheck` in `deliver.ts`). Not ready in time: a Kimi launch's run is `failed`, "…its prompt was not sent: the agent was not ready for input." A resume is not failed while its latest delivery time is ahead (KAI-159): it goes back to `pending` (detail "The agent was not ready for input yet; kairosd checks again until the latest delivery time."), due again 5 s later and never after `expires_at`, and its claim's run is dropped, so a long wait leaves one run. Each check is a full readiness wait. A fire pass does not wait for its resumes (KAI-240). A session gets one resume at a time, in order: later ones stay pending while one is being sent or waits for its next check. Sessions' resumes are delivered at once, each session's in order, so one busy agent does not hold up another's. Once `expires_at` passes it is `expired` (run `skipped`), "Prompt was not sent: the agent was not ready for input before the latest delivery time."
   **A person's draft (KAI-240).** Enter would also submit text a person left in the agent's input box, so every text kairosd types waits for an empty box. kairosd reads the box off the same snapshot (`input-draft.ts`: the ruled `❯`/`›` box of Claude Code and Codex, Kimi's `│ >` box; dim text is the empty box's hint, and Claude's `!` shell mode counts as a draft). Copilot, Gemini and Antigravity are ready only at an empty prompt. Where the screen shows no such box, what people typed into the session since the last Enter decides; Ctrl+C, Ctrl+U, a double Esc, or deleting the text clears it. Text typed in the last second waits too, and a key pressed between the read and the lease stops the paste before its first byte. kairosd never deletes or changes a draft. A dialog on an idle agent (Claude's and Codex's marked choice, numbered or above an "enter … esc" line, with no input box) counts as not ready, so a message never answers it. While either stays, the screen is read again only after new output (the host's `head_seq`) or a key. A resume that meets one goes back to `pending` and is tried again until its latest delivery time, then expires with that reason; meanwhile `agent.get` carries `messages_waiting`, which the agent pane and `kairos agent get` show. An idle exit leaves such an agent running, unless its task is closed; that exit, a pause and a restart end the process without typing the quit.
   Not detected: with no readable box, a draft typed before kairosd last started, or text put in the box other than by typing (a recalled prompt counts as text); an input box of another shape (a custom Claude or Codex theme, an older Codex without lines); and a word deleted with Ctrl+W in an unreadable box, which waits until Enter, Ctrl+C or Ctrl+U.
2. **Target.** The full target check runs before the lease is taken, and again right after, immediately before the first byte. A resume also refuses once its latest delivery time has passed, even mid-wait. A refusal sends nothing.
3. **Lease.** kairosd takes the writer lease ([M1](m1-coordinator.md) section 8) with `takeover: true` for an internal holder, one per delivery, view `kairosd-schedule:<schedule_id>`, role `kairosd`. It goes through the same function as a client's `lease.acquire`: `lease.set` on the host, then the takeover audit (`session.lease_taken`) when a view held it. The displaced view is fenced, as on any takeover. No input is ever written without the lease. kairosd's own writes to one session take turns (KAI-240, `DeliveryTurns` in `deliver.ts`): scheduled prompts and `kairos agent message`, role notices, restart notes and quits, interrupts, and approval keys each finish, Enter acknowledged and lease released, before the next takes the lease. A delivery takes its turn only once the agent is ready and, if it had to wait, reads readiness again. Sessions never wait for each other, and a client's `lease.acquire` takes no turn.
4. **Write.** A bracketed paste (`ESC[200~ … ESC[201~`, ESC removed from the text, CR and CRLF as LF), then Enter (`\r`) as its own write 400 ms later, through the session's own input stream: paced by `input_window`, in host `input_seq` order, at most 64 KiB a frame, each acknowledged by the host.
5. **Release.** The holder's lease ends, so the next `lease.acquire` with `takeover: false` succeeds.
6. **Unknown.** An error once any frame may have left kairosd makes delivery unknown: a resume stays `claimed` (`interrupted`), and a Kimi launch's run stays `interrupted` with its `command_id` cleared, so neither is ever sent again. For a resume, kairosd saves that it starts to type right before the first byte (KAI-240). A resume that was claimed but has no such mark when kairosd starts was never typed: it goes back to `pending` in its old place, and expires if its latest delivery time has passed. A Kimi launch that start re-drives and the pipeline answers from an earlier receipt may already have had its prompt typed, so it is settled `interrupted` the same way, unsent.

**When the hooks are off (KAI-240).** Delivery needs to see the agent wait for input, which Claude, Codex and Antigravity report through Kairos's hooks. A launch runs without them when the hook client fails its checks (most often a folder above it that the group can change, Ubuntu's default for `~/.local`), when Claude's settings or arguments rule them out, when Codex ignores them, on Windows (its file modes always fail the check), or for a Claude or Codex version no manifest covers. `launch/hooks-off.ts` reads the live generation's recorded launch and answers `agent.get` `hooks_off` `{ messages, text, command }`: one sentence with the fix, which every agent pane (canvas, Supervise, phone) and `kairos agent get` show. It looks at the folders again on each read, so after the `chmod` it only asks for a restart of the agent.

| Agent with hooks off | Messages and scheduled prompts |
|---|---|
| Codex; Claude after a resume; a new Antigravity agent; an unreviewed Claude or Codex version | `none`: nothing shows a finished turn. `schedule.add` refuses a resume at once (`E_RESUME_NOT_AVAILABLE`, `details.hooks_off`), so `kairos agent message` says why instead of leaving a prompt to expire. An agent that itself says it waits (`attention.set`) has no notice and does get it |
| A new Claude conversation; Antigravity after a resume | `after_turn`: the transcript shows each finished turn. The prompt is accepted, with the sentence in `warnings` |

Kimi (its input box is read from the screen), Copilot and Gemini (their transcripts) need no hooks. Another computer's agent carries no `hooks_off`, but a message to it is checked by the computer that runs it.

**Provider options, launch windows, and command schedules (KAI-156 lane A; migration `0021-schedule-windows-commands`).**
- *Provider options.* A launch's `provider_options` carries what `kairos session create` sends for a new agent (`argv`, `role`, `codex_home` for Codex) plus `permissions`, never `binary` or `start_args`; the CLI sets them from `--role`, `--permissions`, `--codex-home`, and the arguments after `--`, kairosd checks them at add, and the fired `session.create` gets them unchanged with `start_args` from the prompt. They are refused on resumes.
- *Windows.* A launch may have `window_end` (wire) and `on_late` (`skip` | `next_day`), stored as `window_ms` (1 minute to 31 days; for a repeat at most its interval) so each repeat occurrence and a retime keep the length. Without one, a missed fire still fires at the next start, as before. In `schedule.claim_due` a due launch past `fire_at + window_ms` is late (`lateDecision` in `@kairos/domain/schedule`): `skip` records a `skipped` run ("Late: kairosd fired at X, after the window ended at Y. Skipped.") and fails a one-shot or advances a repeat to its next anchored fire; `next_day` (one-shot only) moves `fire_at` by whole local calendar days, in kairosd's zone, to the first occurrence whose window has not ended, keeps the row `pending`, records the move as a `skipped` run, and fires at once if that window is already open. A late fire launches nothing.
- *Command schedules.* A launch with provider `generic` is a command schedule: `provider_options` is `{ argv, cwd? }` (`cwd` absolute), no prompt is taken, and kairosd stores the shell-quoted command line as `prompt`. At fire time it goes through `session.create` as a generic session on the task, so it runs in the PTY host with the host's privacy grants and its output shows in the app. The argv is wrapped as `/usr/bin/script -q -F <support>/schedules/logs/<command_id>.log [/bin/sh -c 'cd -- "$1" … exec "$@"' kairos-schedule <cwd>] <argv…>`; macOS `script` returns the child's exit status. Once the launch answers, the run is `completed` with the session id ("Started the command …; it is running"). Every fire pass, and every 5 s while one runs (`SCHEDULE_COMMAND_POLL_MS`), kairosd checks running command runs against their sessions; when a session has ended it records `exit_code`, `exit_signal`, the log's last 2,000 characters as plain text (`output_tail`), and `ended_at`, sets the run `completed` on exit 0 and `failed` otherwise, and gives a one-shot schedule the same final state (a repeat keeps the detail). A session that is gone records an unknown exit. A running command's run is never pruned; a pruned run's log is deleted. Windows and repeats apply to commands as to launches.

**Recovery and retention.** At startup, after interactive readiness and launch recovery: prune, re-drive any launch run recorded with a `command_id` and no outcome (same `command_id`), then fire what is due — all wrapped so no error escapes into startup. Terminal schedules and runs are kept 2 days, at most 300 each (Focus Queue's numbers); pending and claimed rows are never pruned.

**Heavy builds (KAI-246).** `schedule.list` also returns `builds`: the jobs in this Mac's heavy queue (`scripts/ci-guard.mjs`), running first, then in queue order, at most 30. kairosd (`src/schedule/builds.ts`) watches the lock and ticket files in `~/Library/Caches/kairos`, leaves out jobs whose process is gone, and names each job's agent and task from the session it recorded, its worktree, or the task key in its label. Nothing is stored in the database. Expected times chain through the queue from the median of past successful runs (`heavy-history.jsonl`): `estimate` is `own`, `similar` or `none`, and `start_known` is false after a job with no estimate, so clients say "no estimate" instead of inventing a time. A queue change appends `schedule.updated` on the `build_queue` aggregate. A scoped device sees only its tasks' builds. Only the user's own kairosd reads the real queue; test and drill daemons have none. A queued drain is one of these jobs, and `install.status` reads its place in line from the same list.

**Limits and refusals.** Title ≤ 120 and prompt ≤ 20,000 characters; `outcome_detail` and run details ≤ 500. The fire time must be in the future (5 s of clock skew allowed). A repeat interval is 1 minute to 31 days. `schedule.list` honors `limit` (500), `runs_limit` (300), `prompt_chars`, and a 200,000-byte answer budget, flagging `truncated`. A launch's prompt never rides `provider_options` (`start_args` is set from the prompt at fire time, checked against the 64 KiB `start_args` budget at add time). Scheduled agent launches take provider `claude`, `codex`, or `kimi` (`SCHEDULED_LAUNCH_PROVIDERS` in `@kairos/domain/schedule`): Claude's and Codex's prompt rides `start_args`, Kimi's is pasted once its TUI is ready (Delivery, above); `generic` is a command schedule and takes no prompt (above). A pasted prompt (Kimi, or any resume) must be NUL-free. A launch on a resolved or cancelled task is refused at add (`E_TASK_CLOSED`, "Task <KEY> is resolved; reopen it before scheduling.") and skipped at fire — a Kairos addition; Focus Queue only checks that the task exists. A resume requires the agent on that task, unresolved, with a live session, and `expires_at >= fire_at`. `schedule.cancel` and `schedule.retime` act on `pending` rows only, honor an optional `revision` (`E_REVISION_CONFLICT`), and a resume refuses a fire time after its latest delivery.

## 4. Endpoints

Names follow the master plan's M4 API table. M4 (KAI-022) owns the envelopes, schemas, idempotency, and error codes; error names below that M4 section 9 does not list are M8's proposed vocabulary for KAI-022.

**Receipts.** Every mutation runs as one P3 transaction: state change, semantic event, and command receipt. The journaled commands `session.create` and `session.resume` differ. Their receipt commits in the transaction that moves the launch operation to a terminal phase (M5 section 6.3 rule 4; the maintainer, 2026-11-15, on D4-M5-1). A retry that finds the operation still open waits up to 30 s (M4 section 7.3 rule 5). It gets the stored receipt if the operation finishes, otherwise `E_IN_PROGRESS` (retryable, `details: { operation_id, phase }`, M4 section 9). It never starts a second launch.

| Endpoint | M4 group | M8 semantics |
|---|---|---|
| `project.list` | Identity | Projects with IDs and labels |
| `task.get` | Identity | One task with its `key` (section 3.1), status, revision, agents, and each agent's `StatusView` (section 8.5). M4 section 6.2 lets M8 add `key` to `TaskView`. KAI-091 additive fields, pending the maintainer's confirmation: `TaskView` in `task.get`, `task.list`, and `task.create` also carries `summary` (string or null, at most 2,000 characters), `priority` (`critical`, `high`, `medium`, `low`; default `medium`), `pinned` (boolean, default false), `created_at`, and `updated_at`; `task.create` takes optional `summary` and `priority` |
| `agent.get` | Identity | One agent with stage, provider identity, current session, `StatusView`, and latest completion |
| `session.create` | Sessions | Requires `provider`, `command_id`, and `task_id` or `placement` (`cwd` or `project_id`, `prompt`, optional `provider_session_id`; section 3.6). `provider_options.start_args` carries launch-only arguments such as the first prompt (section 7.1). Creates the agent when `agent_id` is null. Runs P1 (section 6.2 rows 1 to 5). Receipt with the launch's terminal phase |
| `placement.resolve` | Workspaces | Section 3.6. Mutation with `command_id`; answers a placement record and writes it 0600 |
| `session.resume` | Sessions | Explicit only. New runtime generation, same task and agent (section 6.3). Never replays `provider_options.start_args` (section 7.1). Receipt with the resume's terminal phase |
| `session.terminate` | Sessions | Ends the runtime; the result is `cancelled` (section 6.2) |
| `session.list`, `session.attach` | Sessions | Unchanged from [M1](m1-coordinator.md) section 8; M8 adds `task_id`, `agent_id`, and `StatusView` to each view |
| `task.update` | State | Status, title, order, with expected `revision` (section 5.1). KAI-091 additive fields, pending the maintainer's confirmation: also `summary`, `priority`, `pinned`; at least one field; desktop and cli roles only for now; answers `{ task: TaskView, receipt }` |
| `agent.update` | State | An agent's `title` (at most 80 characters) and `description` (at most 200), with expected `revision` (KAI-091 Wave 2 lane 10), and its `role` with an optional `role_from` (KAI-236, section 5.2). At least one field; `null` clears a label; desktop and cli roles only; answers `{ agent: AgentView, receipt }`. `session.create` takes the same two fields for a new agent and ignores them on a relaunch |
| `agent.activity` | State | An agent's live activity line, one phrase such as "creating pipeline filter…" (KAI-104). `text` trimmed to one line of 1 to 60 code points, or `null` to clear; no expected revision; desktop and cli roles (kairosd's own core agents write it in-process); answers `{ agent: AgentView, receipt }` |
| `agent.report` | State | One of three bodies: `observation`, `stage`, `completion` (sections 5.2, 8, 9). Accepted only on a `hook` connection that holds one of the runtime's two tokens, for the kinds that token allows (section 8.4). `stage` and `completion` are Mutations with `command_id`; `observation` is telemetry with no receipt (below) |
| `attention.set` | State | Owned by [M20](m20-attention.md) |
| `event.subscribe` | State | Durable cursor; M8 events in section 10 |
| `schedule.list` | Schedules | Scheduled launches and resumes with their run history (section 3.7): pending and claimed rows plus terminal ones within retention, soonest `fire_at` first, runs newest first. Filters by `task_id` or `project_id`; `limit`, `runs_limit`, `prompt_chars`, and a 200,000-byte budget flag `truncated`; `now` is kairosd's clock. `builds` (KAI-246) is this Mac's heavy-build queue: section "Heavy builds" below |
| `schedule.add` | Schedules | Mutation with `command_id`. Validates at add time: the task exists (`E_NOT_FOUND`), the fire time is in the future, the provider and its options (a launch on a resolved or cancelled task is `E_TASK_CLOSED`; a resume pins the agent's live session or is refused). Answers the stored row, plus `warnings` for a launch whose options will not apply (section 7.3 rule 2) |
| `schedule.cancel`, `schedule.retime` | Schedules | Mutations on a `pending` row, optional `revision` (`E_REVISION_CONFLICT`). `cancel` deletes and answers the row as it was; `retime` moves `fire_at` (a resume: never past its latest delivery). A repeating launch keeps its interval from the new time |

**Gap.** The M4 table lists no `task.create`, `project.create`, or `task.list`, yet Phase 1's "project/task selection" needs tasks to exist and to be listed. The maintainer approved P-1 on 2026-11-15, which adds all three to the Identity group; KAI-021 applies the master plan rows. Registering a repository is M9's gap (KAI-023, D4-M9-10).

```ts
type AgentReport =
  | { kind: "observation", session_id, runtime_epoch, observed_at,
      state: RuntimeState | null, provider_state: string | null, channel: string, detail?: object }
  | { kind: "stage", command_id, session_id, runtime_epoch, stage: Stage,
      artifact?: ArtifactRef }   // optional in the schema, so a missing one gets E_STAGE_EVIDENCE
  | { kind: "completion", command_id, session_id, runtime_epoch,
      claimed_outcome: string, validation_artifacts: ArtifactRef[], remaining_risks: string[] }
type ArtifactRef = { path: string } | { command: string, output_path: string }
// No token field: the token is presented once, at hello, and the connection's binding proves the sender.
// session_id and runtime_epoch must equal that binding (section 8.4).
```

- **`observation` is telemetry.** It carries no `command_id` and writes no receipt; a receipt per observation would flood `command_receipts`. M4 section 7.1 defines this Telemetry class as a variant of `agent.report`. Observations are **never dropped**, because one can be the only carrier of a transition, such as a turn end that enters `waiting_input`. Under the section 11 rate limit they only coalesce: for each key (`session_id`, `runtime_epoch`, `source`, `channel`), the newest `observed_at` replaces any older one not yet applied. A repeated observation is harmless, because attention is raised on a state transition, not on an observation ([M20](m20-attention.md) section 3.4 rule 2).
- **`stage` and `completion` are Mutations.** Each has a `command_id` and a receipt, so a retried completion records once.
- **`ArtifactRef.command` is provenance.** Kairos stores the command string with the artifact and never executes it. The agent runs the command and names `output_path`, which Kairos checks and hashes like any other path (section 9). Running agent-named commands inside `kairosd` would cross the trust boundary that master plan §9's standing risks keep at the service boundary.

## 5. Task and agent state machines

### 5.1 Task status

Values: `backlog` (default), `in-progress`, `qa` [MP stage mapping], plus `resolved` and `cancelled`, which close a task as in Focus Queue (`BACKEND_INTERFACE.md` §6.1). The master plan names no closed statuses; the maintainer approved P-2 on 2026-11-15, and KAI-021 adds them, with cleanup from outline 5.1.

| From | Trigger | To | Notes |
|---|---|---|---|
| (none) | `task.create` | `backlog` | |
| `backlog`, `in-progress`, `qa` | `agent.report` `stage` whose mapped status differs (section 5.2) | Mapped status | Same transaction as the stage change |
| `backlog`, `in-progress`, `qa` | `task.update` status by the user or an agent | Requested open status | Expected revision required |
| Any open status | `task.update` to `resolved` or `cancelled` | That status | Also runs M9's cleanup for the task's workspaces: preview, then execute ([M9](m9-workspace-git.md) section 7.3 rule 7; plan.md decision, 2026-11-26, which moved this forward from outline 5.1 and from preview-only). Never deletes records |
| `resolved`, `cancelled` | `task.update` to an open status by the user | That status | Reopen |
| `resolved`, `cancelled` | A stage report | Unchanged | Report recorded; status refused with `E_TASK_CLOSED` |
| `resolved`, `cancelled` | `task.update` to the other closed status, or to an open status by an agent (a `hook`-role caller) | Unchanged | Refused with `E_TASK_CLOSED`. Only the user reopens (AP-034-5) |

`task.update` with a stale revision is refused with `E_REVISION_CONFLICT` (M4 section 9). A new `session.create` on a closed task is refused with `E_TASK_CLOSED`.

**Task-card fields (KAI-091 additive fields, pending the maintainer's confirmation).** `task.update` may also set `summary`, `priority`, and `pinned` (migration `0010-task-card-fields`). These fields and `title` and `order_key` stay editable on a closed task; only `status` follows the table above. Asking for the status a task already has is no change and no refusal, even on a closed task (so `resolved` with `pinned` beside it is accepted). An update whose every value equals the row is a no-op: it is checked against `expected_revision` and receipted, but it bumps no revision and appends no event. Every accepted `task.update` that changes a value increments `revision` by one and appends one `task.updated` event in the same transaction, with `cause: "update"` and `changed` in wire form (`pinned` as a boolean). Until a decision says otherwise, only `desktop` and `cli` callers reach `task.update` over KSP, so the agent rows above are enforced in the domain handler but not yet reachable from a hook.

### 5.2 Agent lifecycle stage

The nine stages are the master plan's, verbatim [MP]: `backlog → idea → planning → implementation → testing → refinement → deployment → qa → deployed-verification`.

| From | Trigger | To |
|---|---|---|
| (none) | Agent created by `session.create` | `backlog` |
| Any stage | `agent.report` `stage` whose `artifact` resolves (section 9 containment rule) | Reported stage |
| Any stage | `agent.report` `stage` with no `artifact`, or one that is missing or escapes its root | Unchanged; refused with `E_STAGE_EVIDENCE` |

- Any stage may follow any other, because refinement loops back. The stage is derived from an artifact that exists [MP]. Kairos resolves `artifact` under the same containment rule as completion artifacts (section 9), records its SHA-256, and refuses a missing or escaping path. The stage badge shows the artifact.
- Stage to task status [MP]: `backlog` → `backlog`; `idea` through `deployment` → `in-progress`; `qa` and `deployed-verification` → `qa`. With several agents on one task, the latest stage report sets the task status.
- Runtime state never changes the stage, and the stage never changes runtime state [MP: "never relabel the canonical lifecycle stage"].

**Agent labels (KAI-091 Wave 2 lane 10).** An agent's `title` and `description` are labels (section 3), so they never change its stage, task, or identity. `session.create` may set them for a new agent; `agent.update` changes them with the expected `revision`, under `task.update`'s rules: each value is checked before the first write (nonblank, or `null` to clear; `title` at most 80 code points, `description` at most 200), an update whose values all equal the row is a receipted no-op with no revision bump and no event, and every other accepted update bumps `revision` once and appends one `agent.updated` event in the same transaction. A label is editable whatever the agent's stage or runtime state. Surfaces show the title and fall back to the short agent ID.

**Launch labels and activity (KAI-104, migration `0011-agent-labels-activity`).** `session.create` records what the agent runs in `cli`, `model`, and `effort`, read from `provider_options` by `launchLabels` (packages/domain `agent-fields.ts`): Codex `-m`/`--model` and `-c model_reasoning_effort=…`; Kimi `-m` and `provider_options.effort`; generic `claude --model … --effort …`, a login shell alone as `shell`, a shell `-c` command by its first word, else argv[0]'s basename. `start_args` (the first prompt) is never read. A relaunch through `session.create` overwrites them with what now runs. `agent.activity` sets the `activity` line and `activity_at`. Both are observations, not labels: neither bumps `revision`, so neither causes an `agent.update` conflict. A change appends one `agent.updated` event with `changed` and `cause` `"relaunch"` or `"activity"`; an unchanged value writes and emits nothing.

**The orchestrator role (the maintainer, 2026-12-16, KAI-236, migration `0030-agent-role`).** `agents.role` is `orchestrator`, `engineering`, or null (not recorded), and `role_source` says what decided it.

- **A launch** takes the first that applies: the user's appointment (`appointed`), `provider_options.role` (`explicit`), the task placement model's answer (`placement`), the first prompt asking for other agents (`prompt`), the role the agent already had, or `engineering` (`default`). It records the result, never over an appointment.
- **The user moves the role** with `agent.update` `role`; `role_from` names the orchestrator that hands it over, and both agents change in one transaction or neither does. Both must be agents of one task on one Mac. A task may have several orchestrators, since one may start sub-orchestrators. A shell (`generic`) never holds the role.
- **Every agent is told.** An appointment marks each open agent of the task with a `role_notice`: `appointed`, `stepped_down`, or `follow`. kairosd types the message when that agent next waits for input: never over a question, never within 60 s of the user typing there, and after a resume if its session had ended. It checks again right before the first byte, and never types a message twice, even when it cannot tell whether the first arrived. The new orchestrator gets its project's signed orchestrator contract and Kairos's built-in orchestrator rules, as an orchestrator's launch does; the others learn whom to take assignments from and report to. Each is asked to acknowledge in one line. A launch whose context already says it clears the notice, and an engineering launch on a task with an orchestrator carries one line naming it.
- **A launch role is not announced**, so a sub-orchestrator does not interrupt its siblings. Appointing an agent that launched as the orchestrator announces it.
- Local only: a paired phone shows the role and cannot change it.

Code: `packages/domain/src/agent-role.ts`, `services/kairosd/src/launch/role-notices.ts`, `apps/desktop/src/renderer/agent-role.tsx`.

## 6. Session runtime state machine

### 6.1 States

The ten states are the master plan's [MP]. They describe process supervision and observed activity only.

| State | Meaning |
|---|---|
| `created` | Record and intent committed; nothing spawned |
| `starting` | Spawn sent to the host |
| `running` | Process live. Activity is whatever the effective source says, or `unknown` |
| `waiting_input` | The agent awaits the user's prompt or answer: its turn ended, or it asked a question. Section 8.5's `wait_reason` says which (KAI-105) |
| `waiting_approval` | The agent awaits approval of an action |
| `blocked` | The agent reports it cannot proceed, such as a quota or a missing prerequisite |
| `completed` | A completion record with evidence was accepted (section 9). The process may still be live |
| `failed` | The first launch failed before its process ran, the process died by signal, or the provider or agent reported failure. A resume that cannot start is never `failed` (row 5, KAI-233) |
| `cancelled` | Ended by `session.terminate` |
| `sleeping` | No live process, and no completion, failure, or cancellation evidence. The conversation may be resumed. Outcome unknown |

`sleeping` is how "completion requires explicit evidence, never an exit code" [MP] reads in a state machine: a process that exits on its own lands here, whatever its exit code.

**Idle and question share one state (KAI-105, the maintainer 2026-11-30).** `waiting_input` covers two situations a reader must tell apart. In the first, the turn ended and nothing is pending: the agent is *idle*, ready for the next prompt. In the second, the agent asked the user something and waits on the answer: a *question*. The split is a label, not a state. The ten states, the source ranking, the expiries, Q2 A (every turn end raises a record), and every timeout stay as they are. The view carries the label as `wait_reason` (section 8.5), and surfaces render `idle` or `question`.

### 6.2 Transitions

The table is total: every state against every trigger class has a row or falls under the last row.

| # | From | Trigger (source) | To |
|---|---|---|---|
| 1 | (none) | `session.create` commits the launch intent (P1): agent, workspace, assignment, session, and an `agent.launch` operation in `intended`, in one transaction (M5 section 6.3 rule 1) | `created` |
| 2 | `created` | Workspace provisioned, manifest checked, `pty.spawn` sent | `starting` |
| 3 | `created` | Provisioning refused, manifest marks launch unsupported, or capability check fails | `failed` with `ended: "launch_failed"`, `runtime_fault` attention (`launch_failed`) |
| 4 | `starting` | Host reports `running` (process) | `running`; `waiting_input` for a resumed generation (`runtime_epoch` > 1, row 16), which gets no prompt (KAI-159) |
| 5 | `starting` | Host reports `failed`, or no `running` within the spawn timeout (process) | A first launch or a generic relaunch: `failed` with `ended: "launch_failed"`, `runtime_fault` attention (`launch_failed`). A resume of a recorded conversation (KAI-233; the maintainer, 2026-12-16): `sleeping`, with remediation and no attention, because the conversation is unchanged and Play can try again |
| 6 | `running`, `waiting_*`, `blocked`, live `completed` | Effective status changes to `waiting_input`, `waiting_approval`, or `blocked` from hook or transcript (section 8) | That state |
| 7 | `waiting_*`, `blocked`, live `completed`, live `failed` | Activity observation from hook or transcript, such as a prompt submitted or a tool started | `running` |
| 8 | `running`, `waiting_*`, `blocked` | `agent.report` `completion` accepted (section 9) | `completed` |
| 9 | `running`, `waiting_*`, `blocked` | Hook or `agent.report` reports failure | `failed` (process may stay live) |
| 10 | Any live state except live `completed` or live `failed` (row 13) | `session.terminate`, then exit with `reason: "terminated"` | `cancelled` |
| 11 | Any live state except `completed` or `failed` (row 13) | Exit with `reason: "killed"` (process) | `failed`, no attention |
| 12 | Any live state except `completed` or `failed` (row 13) | Exit with `reason: "exited"` or `"host_drain"` (process) | `sleeping` |
| 13 | Live `completed` or live `failed` | Any exit | Unchanged; exit recorded as metadata |
| 14 | Any live state | Host link `lost`, or the host no longer lists the session ([M1](m1-coordinator.md) section 7 rows 6 and 10) | `sleeping` with `ended: "runtime_lost"`, `runtime_fault` attention |
| 15 | Any live state | Host reports the session at a different epoch (M1 row 5) | `sleeping` with `ended: "epoch_mismatch"`, `runtime_fault` attention |
| 16 | `sleeping`, `failed`, `cancelled`, ended `completed` | `session.resume` accepted (section 6.3) | `starting` at `runtime_epoch + 1` |
| 17 | Any | Observation from a heuristic source | Unchanged; annotates activity only |
| 18 | Any | A trigger not listed for that state | Unchanged; the observation is recorded with `applied: false` |

**An exit during the launch (KAI-240).** A command that ends at once can exit while its session is still `starting`, where row 18 drops the exit. `kairosd` keeps every exit the host reports and sends it again once the launch is recorded (row 4), so row 12 applies and the session never stays listed as running.

"Live" means the host reports the process `running`. In stored records, a session is live when `ended` is null, `exit_json` is null, and `state` is past `starting` and is neither `cancelled` nor `sleeping` (AP-034-2). An exit never erases an accepted completion or a reported failure: row 13 takes precedence over rows 10 to 12 (AP-034-1, the maintainer 2026-11-16). Row 11 records a crash honestly without notifying, because process exit alone never notifies ([M20](m20-attention.md)). Rows 6 and 7 never fire from process or heuristic sources.

**Receipts for rows 1 to 5 and 16.** `session.create`'s receipt commits in the transaction that moves `agent.launch` to a terminal phase (M5 section 6.5): `applied` at row 4 (the host reports `running`), or `failed` at rows 3 and 5. Rows 3 and 5 write their `runtime_fault` attention, where they raise one, in that same transaction ([M20](m20-attention.md) section 5). Row 16 does the same with its `session.resume` operation. Until then, a retry gets `E_IN_PROGRESS` (section 4).

**Mapping to M1's KSP vocabulary.** [M1](m1-coordinator.md) section 8 left `orphaned` and `unmanaged` to M8. The left column is derived, never stored; the right is `sessions.state` (section 3.3).

| M1 KSP state (`SessionView.state`, derived) | M8 runtime state (`sessions.state`) |
|---|---|
| `starting` | `created` or `starting`: a launch whose workspace may still be provisioning ([M4](m4-ksp.md) section 6.3 treats it as live; AP-034-3) |
| `running` | Host reports the process live, and `state` is `running`, `waiting_input`, `waiting_approval`, `blocked`, `completed`, or `failed` |
| `terminating` | Current state, with `terminating: true` |
| `exited` | Process ended (`exit_json` set), and `state` is `cancelled`, `sleeping`, `completed`, or `failed` from rows 9, 11, or 13 |
| `failed` | `state` is `failed` with `ended: "launch_failed"` (rows 3 and 5): no process ever ran (`exit_json` null, never `running`). A live `failed` from row 9 maps to `running` |
| `orphaned` | `sleeping`, `ended: "runtime_lost"` or `"epoch_mismatch"` |
| `unmanaged` | No M8 session. Kairos has no record, so it cannot trace a task; M1 raises attention, and the user may terminate it |

M1's `exited` row says "completed, failed, or cancelled, from the exit record". An exit record cannot establish `completed` under the master plan, so proposal P-3 asks M1's owner to point that row here.

### 6.3 Resume

- Explicit [MP], through `session.resume`, except kairosd's automatic resume after a restart or host loss (KAI-159; master plan section 5.1). Never replays commands.
- **Pause (KAI-220; the maintainer, 2026-12-14).** `session.suspend_for_restart` with `reason: "pause"` closes every live agent (provider other than `generic`) as a restart suspend does: interrupt, quit, then terminate by the deadline, with a `suspend` record; shells and `--command` sessions keep running. A pause never resumes while kairosd runs: host-loss, cancel and queue passes skip it (`liveAtStop` answers null). An optional `hold_ms` (60000 to 86400000) resumes what the pause closed when it expires; a newer pause with a hold adopts the earlier hold's agents, and `session.resume_paused` clears it. kairosd's startup pass resumes pauses up to 24 h old (`PAUSE_RESUME_MAX_AGE_MS`; `restart.candidates` reads them from the journal through `paused_since`), honouring `sessions.resume_after_restart`. `session.resume_paused` answers `{paused}` at once and resumes every paused agent in the background, 2 s apart, whatever the setting. A mid-turn agent gets one note to check what its interrupted turn left. **One agent:** `session.pause` (`RestartEngine.pause`) closes one agent the same way and records `session.suspended` with reason `user_pause`. Every auto-resume pass skips that reason, however the pass was started; only `session.resume` continues it. `RestartEngine.played` wraps that resume and types the pause note after it for any paused agent that was mid-turn or at a question. `SessionView.end_cause` is `{reason: "paused", by: "user" or "kairos", paused_at}`. A second Pause while one is closing joins it. CLI: `kairos session pause <session_id>`, `kairos session pause-all`, `kairos session resume-paused`; drains: `pnpm run drain` (`scripts/drain.mjs`). Tests: `services/kairosd/test/restart-engine.test.mjs`, `restart-storage.test.mjs`, `apps/cli/test/pause-commands.test.mjs`, `scripts/test/drain.test.mjs`.
- **Play everywhere (KAI-220; the maintainer, 2026-12-15).** The app offers Pause for a live agent and Play for any ended one with a recorded conversation, however it ended (paused, asleep, terminated, failed), on the agent row, in its menus, on its Supervise pane (button, first menu item, and the body of an ended pane) and in the agent pane. The control switches as soon as the command succeeds. A task's Supervise pane stays on an agent the user paused. `session.pause` refuses an agent without a recorded conversation (`E_NOT_READY`), and the app says why.
- **Whether an agent was mid-turn (KAI-247).** `turnStateOf` (`services/kairosd/src/launch/restart.ts`) reads it from the provider's transcript before the interrupt: the last 512 KiB first, then four times more each round, to the file's start if need be, until a record says. Codex needs this: its rollout marks only a turn's start and end, so a long turn's start can lie megabytes back, and a played Codex agent used to stay idle without its note. The note is typed once the resumed generation is at `waiting_input` and its output has been quiet for 3 s, at least 5 s after the resume (`noteReady`); Kimi's input box must show as well, never alone, because a resumed screen starts as the paused one's last. Live check for all providers (spends tokens, in no suite): `services/kairosd/test/e2e-play-providers.mjs`.
- Allowed from `sleeping`, `failed`, `cancelled`, and ended `completed`, when the manifest's `resume` is `supported` and `provider_session_id` is set. Otherwise `E_RESUME_NOT_AVAILABLE` ([M1](m1-coordinator.md) section 8).
- Same `session_id`, `task_id`, and `agent_id`; new `runtime_id`; `runtime_epoch + 1`. The previous generation's `runtime.ended` event keeps its final state.
- The resume receipt commits with the `session.resume` operation's terminal phase. A retry meanwhile gets `E_IN_PROGRESS` and never spawns a second runtime (section 4).
- The adapter builds the resume command from the recorded `provider_session_id` only. The outcome is recorded on the operation: `resumed`, or `failed` with the provider's error. The caller gets that error; the session itself goes back to `sleeping` (section 6.2 row 5). At startup `restart.repair_refused_resumes` moves rows that a kairosd before KAI-233 stored as `failed` with `launch_failed` back to `sleeping` and clears their fault.
- The generic PTY adapter has no conversation to resume. It offers `relaunch`: the same argv as a new runtime, labeled "no conversation continuity" in every surface.

## 7. Provider adapters

### 7.1 Interface

An adapter is a pure translation layer in `packages/providers/`. It spawns nothing and writes nothing; the coordinator does both through M2 and M5.

```ts
interface ProviderAdapter {
  readonly provider: string                       // "codex" | "generic" in v1
  probe(ctx: ProbeContext): Promise<ProbeResult>  // version and OS; selects a manifest entry
  launchSpec(req: LaunchRequest, m: ManifestEntry): LaunchSpec | Refusal
  resumeSpec(req: ResumeRequest, m: ManifestEntry): LaunchSpec | Refusal
  normalizeHook(raw: unknown, m: ManifestEntry): Observation | Rejection
  transcriptSource?(m: ManifestEntry): TranscriptSource | null // optional; null when unsupported. { watchDir, locate, open -> TranscriptReader } (KAI-105)
  stateMap: Record<string, RuntimeState>          // provider state to the closest runtime state
}
type LaunchSpec = { argv: ArgPart[], cwd: string, env: Record<string, EnvValue>,
                    files: GeneratedFile[], expects: { identity: Source[], status: Source[] } }
type EnvValue = { literal: string } | { secret_ref: string } | { runtime_report_token: true }
type ArgPart = { literal: string }
              | { with_hook_token: string }  // template; ${KAIROS_HOOK_TOKEN} is filled in at spawn
```

- `probe` runs the provider's version command with a 5,000 ms timeout and no network. A probe failure leaves every capability `unknown`.
- `launchSpec` names environment variables and secret references, never secret values; values resolve at spawn through the secret broker [MP §2.2].
- **Launch-only arguments (KAI-099).** `session.create` `provider_options.start_args` (an array of NUL-free strings, at most 64 KiB in total; otherwise `E_INVALID_ARGUMENT`, `field: "provider_options.start_args"`) carries the first prompt for the `codex`, `kimi` and `generic` adapters. `launchSpec` appends it after every other argument, as the last argv words, and forbidden-flag checks cover it. `resumeSpec`, and the generic relaunch that reruns `argv`, never use it, and a `session.resume` payload never stores it, so a resumed agent is never sent its first prompt again. The desktop sends `[prompt]`, or `["--", prompt]` when the prompt starts with `-`. `argv` keeps its meaning for every caller.
- **Idle exit (KAI-156).** `session.create` `provider_options.idle_exit_minutes` (an integer 0 to 1440; otherwise `E_INVALID_ARGUMENT`, `field: "provider_options.idle_exit_minutes"`; CLI `--exit-when-idle <minutes>`, `--exit-when-done` = 0) makes kairosd end the session once its agent is idle for that long. Unlike `start_args` it rides a resume. Idle reuses the status engine (section 8), never output silence: the durable state is `waiting_input` and the open attention record's reason is not `question`; no resume schedule (section 3.7; `kairos agent message`) for the agent is `pending` and unexpired or `claimed` in the last 2 hours; and no client typed into the session. The clock starts at the row's last state change (`sessions.updated_at`) or the last typed input, whichever is later, so a new turn or a delivered message restarts it; with 0, typed input still holds the session for 60 s. kairosd (`launch/idle-exit.ts`, a 15 s sweep over `launch.idle_candidates`) types the adapter's quit through the scheduled-prompt writer (`/quit` Codex, `/exit` Claude; none for Kimi and generic), re-checking idleness right before the first byte, records one `session.idle_exit` event (`launch.idle_exit`; `{session_id, runtime_epoch, idle_since, idle_minutes}`), and waits 15 s for the process to leave, then calls `session.terminate` (grace 5 s). The session's view carries `end_cause` `{reason: "idle_exit", idle_minutes, idle_since}`; the runtime state machine (section 6.2) is unchanged: a quit reads as an exit (`sleeping`), a terminate as `cancelled`. No migration.
- **Maximum agents (KAI-178; the maintainer, 2026-12-09).** kairosd's working cap on live agent sessions is the lower of the PTY host's `max_sessions` ([M2](m2-pty-host.md) section 4.4, 400) and the core setting `sessions.max_agents` (an integer 1 to 400, or null for Auto, the default). Auto is 4 agents per GB of memory, at least 64 and at most 400: 64 on 16 GB, 96 on 24 GB, 256 on 64 GB. Settings › General › Maximum agents writes it, and the page for another Mac (KAI-306) shows and writes that Mac's own value. A change applies to the next launch and ends nothing that is running, even when more agents run than the new cap allows. kairosd counts the host's live sessions and the launches it has admitted but the host does not list yet, so launches sent together cannot pass the cap. Each admitted launch holds a place under its `command_id`: a retry joins its own place, and a New Task holds one from before placement creates its task. A plain command launch (`argv`, no provider) takes a place too. While no PTY host is attached (none runs yet, or kairosd is reconnecting to one whose sessions it cannot count yet), the setting or Auto alone bounds the launches let in. When an attached host does not answer, the launch goes on and the host's own ceiling decides; a plain command waits at most 5 s for that answer. Every agent started from this computer counts, including one launched for a cluster node, because such an agent runs here and sends only its heavy work to the node ([M12](m12-remote.md) section 13). At the cap a launch or resume is refused with `E_LIMIT_SESSIONS` before anything is written. The message names the computer that is full, says a node launch still runs on this computer (KAI-308), and offers the setting only when the running host would take more. The pass that resumes agents after a restart (KAI-159) uses the same cap. Tests: `services/kairosd/test/launch-host-full.test.mjs`, `session-cap-daemon.test.mjs`, `restart-engine.test.mjs`, `core-agents.test.mjs`, `apps/desktop/test/max-agents-settings.test.mjs`.
- **Suspend idle agents (KAI-166; the maintainer, 2026-12-09).** Settings › General › Idle agents writes the core setting `sessions.idle_suspend_minutes` (an integer 1 to 1440, or null for off, the default). It frees the session slots ([M2](m2-pty-host.md) `max_sessions`) and memory that idle agents hold. On every sweep kairosd passes the setting to `launch.idle_candidates` as `default_minutes`. A session whose launch has no `idle_exit_minutes` takes the setting's minutes only while it is `waiting_input` and only when a resume continues its conversation: `resumeMode` is `conversation_id` (a verified provider resume), the agent has a bound `provider_session_id`, and its workspace is `ready`. A generic command, an agent whose conversation is not yet known, or a session in any other state is never suspended by the setting. The launch's own option always wins. Everything after that is the idle exit above: the same idleness rules, quit, `session.idle_exit` event and `end_cause`. Candidates and the `launch.idle_exit` trace carry `source` (`launch` or `setting`). The agent pane reads either as "Suspended by Kairos after N idle", and Resume (section 6.3) continues the conversation. A suspended agent has no live session, so `kairos agent message` and other resume schedules are refused (`E_RESUME_NOT_AVAILABLE`, `details.suspended: true`) with text naming `kairos session resume <session_id>`. Waking a suspended agent on a message is a follow-up (KAI-166 follow-up task). The Settings line under the control is the tradeoff, verbatim: "Closes agents that have waited for you this long to free their session slot and memory; Resume brings back the same conversation in a few seconds, but anything still running in their terminal stops, and they can't receive messages until resumed." Tests: `services/kairosd/test/launch-idle-exit.test.mjs`, `core-agents.test.mjs`, `schedule-service.test.mjs`, `apps/desktop/test/idle-suspend-settings.test.mjs`.
- `GeneratedFile` covers Kairos-owned provider configuration, such as hook definitions. Generated files go in a per-runtime directory Kairos owns, `<support>/runtimes/<runtime_id>/` (`<support>` per [M13](m13-desktop-shell.md) section 5) with mode `0700`, outside every worktree. The launch spec points the provider at them through argv or environment. Never inside the worktree, where Git would see and commit them. Never as a replacement provider home such as `CODEX_HOME`, which would hide the user's login and settings. Never an edit of the user's own provider config, as Focus Queue's launch rule says. For Codex, KAI-026 prefers no file at all: hook definitions and their trust hashes travel as `-c` session flags (trust review mitigation M1, pending live test E1).
- **Fresh environment.** A launch spec starts from an environment the coordinator builds, never from the requester's. The coordinator drops every inherited `KAIROS_*` variable and every provider identity variable the manifest lists (`id_in_child_env`; for Codex, `CODEX_THREAD_ID`), then sets only the new runtime's values. A launch made from inside another agent's session therefore never carries that session's identity or token.
- Adding a provider means one adapter file and manifest entries. No other module changes [MP: "add quickly and cheaply"].

### 7.2 v1 adapters

| Adapter | Phase 1 scope | Status sources |
|---|---|---|
| **Codex** (the only full v1 adapter [MP]) | Launch in the assigned worktree; capture the conversation ID from inside the session; resume by recorded ID; approvals surfaced when a ranked source shows them | `process` always; `transcript` once 1.6 verifies the reader; `hook` only after the trust review passes (M8-C14, section 15) |
| **Generic PTY** | Any argv. No identity, no resume (`relaunch` only), no approvals | `process`, `heuristic` activity annotation, and `hook`-ranked observations the agent sends itself through the Kairos CLI with its report token (section 8.4); the generic adapter has no Kairos-owned hooks |
| **Claude Code** (KAI-105, pulled forward from outline C1 by the maintainer on 2026-11-30) | Launch in the assigned worktree with a Kairos-derived `--session-id`; the conversation id binds from the first `SessionStart` hook or the transcript; resume is a labeled relaunch; approvals surfaced from hooks | `hook`, `transcript`, `process`, and `heuristic`, ranked as section 8.1 says |
| **Kimi** (KAI-068; status from 2.8.1, KAI-105) | Launch in the assigned worktree with the user's own argv; resume is a labeled relaunch until a session id is bound | `process`; `transcript` from the main agent's `wire.jsonl` (below); the agent's own `agent.report` observations at `hook` rank. No Kairos-owned hooks |

**GitHub Copilot (KAI-148).** The native local CLI adapter adds a version-scoped macOS entry, exact conversation UUIDs, launch-only interactive prompts, scoped context, scheduling and shared provider controls. This is a local terminal provider using GitHub's model service; it does not introduce GitHub cloud coding jobs. [Provider integration evidence](../evidence/copilot-native-integration-plan.md) records qualification and installed acceptance separately.

Copilot's owned context uses `kairos.instructions.md` through `COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, outside the managed worktree. Extra instruction directories do not discover the tested AGENTS.md layout. Provider-owned login, settings and repository instructions remain in place. The child PATH must discover the installed authentication helper as well as the provider binary; an authentication failure under a minimal daemon PATH is not proof that the user must sign in again.

Copilot status and typed-prompt capture use the read-only journal bound to the exact native conversation. Parent identity, working directory, runtime epoch and event provenance are checked; child, injected-memory and checkpoint events cannot masquerade as a new human prompt or parent completion. An intermediate assistant turn end after tool requests is not an idle conversation. Prompt text goes only through the existing capture path, not general observations or analytics. Native hook-plugin experiments are not permission to transport the hook credential through the environment or persist it in generated files: section 8.4 remains unchanged.

Configured CLI default retains native saved permission state, including elevation on resume; it does not promise a Manual reset. Native interactive Copilot offers configured default and Allow all. The installed CLI rejects Assisted approval in interactive mode, so `auto` is refused before spawn; its prompt-mode support does not establish a terminal capability. Allow all remains subject to provider deny/managed policy. Every advertised mode is version-qualified; none implies Kairos OS sandbox enforcement. A resumed session uses only the recorded exact UUID, without latest/name/prefix fallback or initial-prompt replay.

Grok remains under the generic adapter until its full adapter lands (section 16).

**Claude Code adapter (KAI-105).** `packages/providers/src/claude.ts`, manifest `claude-macos-2.1.json` (`>=2.1.332 <2.2.0`, run on this Mac on 2.1.332 and 2.1.333).

- **Hooks.** One `--settings` JSON value carries `disableAllHooks: false` and one command hook per status event. Without that override a user whose `~/.claude/settings.json` sets `disableAllHooks: true` gets no Kairos hook at all; KAI-103's prompt hook never fired for that reason. Each hook is exec form (`command` plus `args`, no shell) and `async: true` (Claude's schema: "runs in background without blocking"), so it adds no time to a turn. It runs the same hook client Codex runs, authenticated by the runtime's hook token (section 8.4), and passes the same M3 checks. The client also forwards `notification_type` and `is_interrupt` (classifications, never text) and stamps each report with its process start, so async hooks keep their spawn order. The override would also wake hooks the user turned off. So kairosd turns off, for this agent only, each enabled plugin that declares hooks (`enabledPlugins`), and it turns Kairos's hooks off for the launch when the user's settings or the worktree's `.claude` settings declare hooks. A user `--settings` (Claude honors only the last one), `--bare`, or `--safe-mode` turns them off too, with a notice.
- **Event map** (the manifest's verified `maps_to_runtime_states`, keyed by event or `Event[field=value]`, `packages/providers/src/hook-map.ts`). `running`: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`. `waiting_approval`: `PermissionRequest` (any tool but `AskUserQuestion`). `waiting_input`: `Notification` `elicitation_dialog` or `idle_prompt`, `PreToolUse` for `AskUserQuestion` or `ExitPlanMode`, `PermissionRequest[tool_name=AskUserQuestion]`, `PostToolUseFailure[is_interrupt=true]`, and `Stop`. `blocked`: `StopFailure`. `Stop`, `StopFailure`, and an interrupt end the turn and need rule 8 corroboration. `SessionStart` sets identity only, `SessionEnd` sets nothing (exit is the process source's), and a subagent's events (`agent_id` set) never move the parent except an approval prompt. `Notification[notification_type=permission_prompt]` proposes no state (decision D1, KAI-105, 2026-12-01): the `PermissionRequest` hook it follows already carries the approval, and Claude 2.1.x sends it for `AskUserQuestion` too, where it would turn a question into `waiting_approval`.
- **Transcript.** `<claude home>/projects/<cwd slug>/<session_id>.jsonl`, read-only. Only record kinds, ids, and timestamps are kept: `user:prompt`, `user:tool_result`, and `assistant:in_turn` propose `running`; `system:turn_duration`, `user:interrupted` (Esc), and `assistant:ask_user` propose `waiting_input`; `assistant:api_error` proposes `blocked`. kairosd's driver (`services/kairosd/src/ksp/status-drivers.ts`) is provider-neutral: an fs watch on the folder, a read on every hook, and a 10 s fallback tick. It follows `/clear` to the new conversation, and it binds a located conversation once its file yields a record.
- **Measured** (KAI-105 live run through kairosd, 2026-11-30): hook process start to kairosd receipt 16 to 24 ms; transcript record to receipt 80 to 200 ms; `PermissionRequest` to `waiting_approval` about 20 ms; `Stop` to `waiting_input` at once, `corroborated` about 105 ms later.
- **Esc (the Claude Esc rule, KAI-105, 2026-11-30).** Claude fires no hook when Esc stops a reply or a tool, or denies a permission prompt (the manifest's `hooks.reports_interrupt` is a verified `false`). The transcript records the interrupt within about 120 ms. Under section 8.2's Claude Esc rule that newer transcript turn end supersedes the hook's differing proposal, so the agent shows `waiting_input` at once. Before that rule, a hook `running` held it for up to 120 s, and a held `waiting_approval` held it until the next prompt.

**Kimi transcript source (KAI-105, 2026-11-30).** Kimi Code 2.8.1 loads hooks only from `$KIMI_CODE_HOME/config.toml` and its plugin registry; no flag, variable, or agent file declares one. A per-session hook would need the user's config or a replacement home, which section 7.1 forbids, so Kimi has no Kairos-owned hooks (decision D1). Its event log covers every state instead. The reader (`packages/providers/src/kimi-wire.ts`) tails `<kimi home>/sessions/wd_<workspace>_<hash>/session_<uuid>/agents/main/wire.jsonl`. It finds the session through `session_index.jsonl`, which gains a row on the first prompt, under the same narrow-search rule as the Codex rollout (section 3.4). It keeps only record kinds, ids, and times.

| Wire record | State |
|---|---|
| `turn.prompt`; a loop event `step.begin`; `interaction.resolved` | `running` |
| `interaction.request` with `kind: approval` | `waiting_approval` |
| `interaction.request` with `kind: question` or `user_tool` | `waiting_input` |
| `turn.ended` with `reason: completed`, `cancelled` (Esc), or `blocked` | `waiting_input`, a turn end |
| `turn.ended` with `reason: failed` | `blocked` |

The live probe on 2026-11-30 measured 2 to 74 ms from a record's own time to a read through `fs.watch` for 40 of 42 records, and at most 922 ms. Subagents write their own `agents/agent-<n>/wire.jsonl`. Their steps and turn ends never move the parent's status. Their `interaction.request` and `interaction.resolved` records do, because the user answers them in the same TUI and the main log records nothing while one waits. kairosd therefore watches the session's `agents` folder with its subfolders (`TranscriptSource.watchRecursive`). Expiries are section 8.2's defaults, unchanged.

### 7.3 Runtime capability manifest

One entry per provider, version range, and OS [MP]. Entries live in the repository and change only by commit with evidence. M8 adopts KAI-026's evidence model (`capability-manifest-draft.md` sections 1 and 2): every leaf value is a `Fact` with an evidence state. KAI-026's draft schema is the full field list; the fields below are the ones M8's rules read.

```ts
type EvidenceState = "verified-source" | "verified-local" | "documented"
                   | "inferred" | "reported" | "unknown"
type Fact<T> = { value: T | "unknown", state: EvidenceState,
                 source?: string,     // URL, or path:line at the pinned provider commit
                 settle_by?: string,  // required for unknown, inferred, reported
                 note?: string }
type ManifestEntry = {
  provider: string, adapter: "full" | "generic-pty",
  version_range: string, os: "macos" | "windows" | "linux",
  launch:    { supported: Fact<boolean>, argv_template: Fact<string[]>,
               forbidden_flags: Fact<string[]>, prerequisites: Fact<string[]> },
  identity:  { conversation_id_sources: Fact<string[]>, id_in_child_env: Fact<string | null> },
  status_sources: Array<{ kind: "hook" | "transcript" | "process" | "heuristic", rank: number,
               available: Fact<boolean>, maps_to_runtime_states: Fact<Record<string, RuntimeState>>,
               expiry_seconds: Fact<number>, preconditions: Fact<string[]> }>,
  resume:    { supported: Fact<boolean>, by: Fact<"conversation_id" | "relaunch"> },
  approvals: { waiting_observable_via: Fact<string[]>, answer_in_terminal: Fact<boolean> },
  sandbox:   { available: Fact<boolean>, modes: Fact<string[]>, default_mode: Fact<string> },
  hooks:     { kairos_policy: Fact<"enabled" | "gated" | "none"> },
  reviewed:  { by_task: string, at: string }
}
type ArmConfig = {
  arm_id: string,                    // "control" plus at most 3 shadow arms
  status_sources?: Array<{ kind: "hook" | "transcript" | "process" | "heuristic",
               rank?: number, expiry_seconds?: number }>,
                                     // per-source overrides of the manifest's status_sources;
                                     // an expiry override replaces only the section 8.2
                                     // "running" row, because waiting_* and blocked never
                                     // expire by time
  corroboration?: "rule8" | "off",   // default "rule8"
  corroboration_window_s?: number | "control"  // default "control"
}
```

**Rules.**

1. **Unknown stays unknown** [MP]. Only `verified-source` and `verified-local` facts gate a feature. A `documented` fact gates one only with a live test planned, and the feature stays off by default until that test passes. `inferred`, `reported`, and `unknown` facts never gate anything. Every surface shows an `unknown` value as `unknown`, not as `unsupported`.
2. **Version outside every range.** The probe result matches no entry, so every field is `unknown` except the `process` source. The agent launches with generic-adapter behavior, and the agent header says so. Example: KAI-026's Codex entry covers `>=0.165.0 <0.166.0`, while Homebrew already offers 0.167.1. An updated Codex runs with generic behavior until someone re-verifies the entry. An updated CLI also refuses to resume until then; its sessions sleep (KAI-233). KAI-233 reviewed Kimi `>=2.10.0 <2.11.0` on 2026-12-16 (`kimi-macos-2.10.json`; [evidence](../evidence/kai-233-session-recovery.md)). KAI-156 reviewed `>=0.177.0 <0.178.0` on 2026-12-15 (`codex-macos-0.177.json`, live on 0.177.4). **Warnings (KAI-156).** Generic behavior means no permission flags and no hook turn ends, so a requested permission mode (the launch's own, or a non-ask mode from Settings) and `idle_exit_minutes` cannot apply. The launch is not refused: `session.create` and `schedule.add` answer `warnings` (`launchOptionWarnings`, `packages/providers`), the CLI prints them on stderr, and the launch keeps them in its notices. A reviewed entry warns only for an idle exit on a launch whose hooks are off and whose provider has no transcript source.
3. **Known entries to encode** [MP]: Claude Code `sandbox.available = false` on native Windows; Codex `hooks.kairos_policy = "gated"` until the trust review passes; Kimi `launch.prerequisites` includes Git Bash on Windows, in state `reported`.
4. A source's `expiry_seconds` overrides the section 8.2 default for that provider.
5. **The version is the running code's version.** An entry's `version_range` names the code that runs the agent, not only the CLI. During KAI-026's live tests, Codex's shared app-server daemon updated itself from 0.165.0 to 0.170.0 while Homebrew stayed at 0.165.0 (trust review threat T12). So the adapter records the running server's version for every session, and a session whose server version is outside every range gets rule 2's behavior. For Codex, Kairos never relies on the self-updating daemon (trust review mitigation M13); how it reads the version under `--no-daemon` is settled with live test E10.
6. **Experiment arms (AP-D5-6, the maintainer 2026-11-15).** The master plan's status rules are the control arm, and alternatives are evaluated against it in analytics [MP]. An `ArmConfig` varies only the manifest's `status_sources` (`rank` and `expiry_seconds` per source) and the two resolver flags; it is manifest-shaped config, so an arm needs no new resolver code, and a pure rank swap such as KAI-028's S1 needs no resolver change at all. Turn-end handling is not an arm knob: it is a notification question (Q2), and shadow arms raise nothing, so no arm can test it. Arms live in config beside `status.display_arm` (default `control`); switching the shown arm is a config change, not a code change. At most 4 arms, one shown and the rest shadow (section 8.3). Promoting an arm is a decision, not a config switch (section 15).

### 7.4 Codex macOS entry (draft)

KAI-026 drafted the entry for `codex-cli 0.165.0` on macOS (tag `rust-v0.165.0`, commit `360319d8`). Its `capability-manifest-draft.md` section 3 is the source of record, with a state and citation for every value. M8 reads it as follows.

**Codex 0.177 (KAI-156, 2026-12-15).** `codex-macos-0.177.json` covers `>=0.177.0 <0.178.0`, re-verified against `codex-cli 0.177.4` and tag `rust-v0.177.4` (`50c90d2e`). The rows below hold for it, with these differences: `SessionEnd` fires when the TUI quits, not 60 s later; the default sandbox mode without `-s`, E3 (what a sandboxed command can reach), and E5 (app-server subscription) were not re-run, so those facts are not verified; a rollout may also be named `rollout-<time>-<thread_id>_<rollout_id>.jsonl`, which Kairos does not match.

| Field | Draft value | State |
|---|---|---|
| Conversation ID | UUIDv7 thread ID. Sources, ranked: Kairos-owned `SessionStart` hook, then the rollout's `session_meta`, then `CODEX_THREAD_ID`. The hook's `session_id`, the rollout file's UUID, and the app-server thread ID are one value, unchanged across `codex resume` | verified-local (E1, E2); ranking inferred |
| Transcript | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-…-<thread_id>.jsonl`; `task_started` → `running`, `task_complete` and `TurnAborted` → `waiting_input` | Path and record names verified-source; format documented as unstable |
| Resume | `codex resume <id>`, always with the recorded ID, never `--last` or the picker | verified-local |
| Approvals | `PermissionRequest` hook → `waiting_approval`; Kairos never answers approvals from a hook. On the user's or the Orchestrator's command, `approval.answer` (ECX-030) types the option's key in the agent's terminal. An app-server client subscribed to the thread also receives the approval request and can answer it: in E5, an `accept` from a second client ran an escalated command with no keypress in the TUI. Kairos never answers a provider server request on any channel (trust review threat T11, mitigation M12) | documented; second-client answer verified-local (E5) |
| Sandbox | Seatbelt; modes `read-only`, `workspace-write`, `danger-full-access`. Defaults with no `-s` or `-a`: the TUI on a trusted project runs `workspace-write` with `on-request` approval, and `/tmp` and `$TMPDIR` are writable. An untrusted folder cannot start the TUI until the user trusts it. `codex exec` runs `read-only` (untrusted) or `workspace-write` (trusted), with approval `never`. Kairos passes `-s` and `-a` explicitly | verified-source; defaults verified-local (E6) |
| Forbidden flags | `--dangerously-bypass-approvals-and-sandbox` (`--yolo`), `--dangerously-bypass-hook-trust`, `--worktree` (Kairos owns worktrees) | verified-source |
| Sub-agents | Sub-agent hooks report the parent's session ID, so they attach to the parent agent (section 3.4) | documented |
| Hooks | `kairos_policy = "gated"`. The maintainer chose option B on 2026-11-15: ship hook status with trust review mitigations M1 to M10. Live tests E1, E2, and E4 passed on 2026-11-18, and E3 is answered (this row's sandbox note and section 8.4). Hooks stay gated until KAI-036 lands trust review mitigations M1, M3 to M6, M11 (Codex's home outside every agent-writable root), and M13 (a pinned runtime with a per-session version record), with live tests E7 (script swap) and E8 (self-trust) as negative controls (KAI-021, 2026-11-18). Evaluate the app-server stream (option D) after E10 | Decided (control arm, section 15) |

Still open: `--no-alt-screen` under M3 conformance; live test E10, a Kairos-hosted pinned app-server, which decides the stream's rank (section 8.1); and whether the sandbox can list processes (section 8.4). Settled on 2026-11-18: E1, E3 (sockets blocked with network off, reachable with network on), E5, and E6 (KAI-026 live tests).

## 8. Status truthfulness

### 8.1 Sources and ranking

Four sources, ranked `hook > transcript > process > heuristic` [MP].

| Source | What it covers | Arrives through |
|---|---|---|
| `hook` | Provider hooks and structured adapter events; `agent.report` from inside the session | KSP `agent.report`, role `hook` |
| `transcript` | Adapter reading the provider's own local session files, read-only | Coordinator-internal reader |
| `process` | M2 and M1 facts: spawn, live, exit with reason, host link | Host events through M1 |
| `heuristic` | Output activity from the host's `head_seq` | Coordinator sampling, section 8.3 |

**Typed user prompts (KAI-088 decision D1 (the maintainer, 2026-11-24)).** Trust review mitigation M5 keeps only event names, ids, timestamps, and the tool name. It now has one exception. On `UserPromptSubmit`, the Codex hook client forwards the payload's `prompt` field, the user's own typed input, as `observation.user_prompt`. It cuts the text on a code-point boundary so its serialized UTF-8 form is at most 61,440 bytes, which keeps the 64 KiB `agent.report` body cap, and sets `user_prompt_truncated`. Codex fires the event before any hook adds context, and the client forwards no other text field, so injected context, tool I/O, and assistant messages never leave the client. The sink peels both fields off before `normalizeHook`, so `observations` never holds them. It then hands the text to M6: storage in M5's `user_prompts` while `capture.store_user_prompts` is on, and P4 capture as `prompt_capture`, origin `user`, behind `capture.enabled`. A prompt on any other event is dropped.

Each observation records `source`, `channel` (for example `ksp:agent.report` or `pty:exit`), `observed_at`, `received_at`, `expires_at`, a proposed `state` or `null`, and the raw `provider_state`. M5's `observations` columns hold `id`, `agent_id`, `source`, `observed_at`, `expires_at`; the rest goes in `payload_json`.

KAI-026's amendment A1 adds a fifth source for Codex, the app-server structured stream, ranked above hooks. The maintainer approved it as a conditional rule on 2026-11-15: the stream may rank above hooks once its manifest entry marks it verified, and hooks are never sole proof of completion. Live test E5 (2026-11-18) showed that a Kairos client can observe a TUI-driven thread: it receives the broadcast `thread/status/changed` (`active`, `active[waitingOnApproval]`, `idle`) without subscribing, and gets `hook/*` and `turn/*` after `thread/resume`. That path is Codex's shared app-server daemon, which updates itself (trust review threat T12) and which any `-c` flag disables, so it cannot carry Kairos hooks. This section therefore keeps four sources until live test E10 (a Kairos-hosted, pinned app-server with the TUI attached by `--remote`) passes and the manifest marks the stream verified. A Kairos stream client never answers provider server requests (trust review threat T11, mitigation M12). The manifest's ranked `status_sources` array can add it without a schema change.

### 8.2 Expiry

Each source sets its own expiry [MP]. The manifest's `expiry_seconds` sets it per provider (section 7.3 rule 4); the table gives the defaults. Values are `[Proposed]` and re-baselined under the limits policy.

| Source | State observed | Expires |
|---|---|---|
| `hook` | `running` (turn in progress) | 120 s after the last hook, or at a turn-end hook. KAI-026 proposes 120 s for Codex hook activity (trust review mitigation M6) |
| `hook` | `waiting_*`, `blocked` | Never by time while the process is live; superseded by the next hook, or, for a provider whose hooks report no interrupt, by a newer transcript turn end (the Claude Esc rule, below) |
| `transcript` | `running` | 300 s after the last transcript entry. KAI-026 proposes 300 s for the Codex rollout |
| `transcript` | `waiting_*`, `blocked` | As `hook` |
| `process` | live | While the host link is `attached`; 5 s after it leaves `attached` (M1's reconnect window) |
| `heuristic` | activity annotation | 120 s |

Short `running` expiries are safe because expiry never invents a state. When a `running` observation expires on a live process, the status falls back to "running, activity unknown" (section 8.3 rule 4), which is still true. Focus Queue used 4 h and 1 h because its expiry fell back to idle. Outline 1.6 measures real Codex gaps between hook events and adjusts these values.

Process end expires every live-state observation from every source at once: no source can show a dead process as working.

**The Claude Esc rule (KAI-105, the maintainer 2026-11-30).** Some providers' hooks report no user interrupt: Claude Code fires no hook when Esc stops a reply or a tool or denies a permission prompt. For such a provider (manifest `hooks.reports_interrupt` verified `false`), a transcript observation that ends a turn supersedes the hook source's newest proposal when it is newer and proposes a different state, exactly as a turn-end hook would. The hook source then proposes nothing until its next observation. Ranking order, expiries, and every other provider are unchanged; a `Stop` hook that the transcript's turn end matches stays the source and is corroborated. The resolver reads it as the policy flag `transcriptTurnEndSupersedesHook` (`packages/domain/src/status/policy.ts`).

Codex `SessionEnd` is not an exit signal. On the shared daemon it arrived 60 s after the TUI quit, when the daemon unloaded the idle thread (live test E2, 0.170.0 daemon). Exit comes only from the `process` source. A `SessionEnd` hook still needs corroboration under section 8.3 rule 8.

### 8.3 Resolving the effective status

1. Drop observations past `expires_at`.
2. If the process is not live, apply section 6.2 rows 10 to 15 and stop.
3. Take the highest-ranked source with an unexpired observation that proposes a state. Within one source, the newest `observed_at` wins.
4. If no `hook` or `transcript` observation remains, the status is `running` with `activity: "unknown"` [MP: "a live process alone shows running, activity unknown"].
5. A heuristic observation sets only `activity: "output_recent" | "quiet"`. It never sets a state.
6. An unrecognized `provider_state` maps through the adapter's `stateMap`. A value missing from the map keeps the current state, and the raw value stays visible [MP: "never discarded"].
7. When the effective observation expires and nothing else remains, the status shows the last state with `stale: true` until a fresh observation arrives [MP: "stale renders as stale"].
8. **Corroboration.** Hook payloads are not authenticated against the user's own processes (KAI-026 trust review, threat T1). A hook observation that ends activity (a turn end or a session end) needs corroboration from an independent source within the hook's expiry: the transcript's matching record, or the process source. Until it arrives, `corroboration` is `pending`. If the hook expires without it, `corroboration` is `unverified`. Corroboration changes how the status renders, never which state wins.

The heuristic sampler reads `session.list` every 30 s, and only for agents whose best unexpired source is `process` under **any** arm, not only the control arm's (KAI-024 review R6). At 4 arms the cost stays bounded, and no shadow arm's activity annotation is starved by the control arm's ranking. kairosd runs it as `HeuristicSampler` (KAI-105): one host `session.list` per tick, and it records an annotation only when the activity changes or would expire before the next tick. Only the control arm is built today, so "any arm" is the control arm.

**Expiry trigger (KAI-105).** After each ranked observation, kairosd sets one timer per generation for the tracker's next time boundary. When it fires, kairosd re-resolves on the generation's report queue and commits any transition through `session.apply_trigger`. Without it an expired observation never let an already-recorded lower-ranked one drive the state.

**Shadow arms (AP-D5-6, the maintainer 2026-11-15).** The resolver is a pure function of observations plus `now`, so up to 3 shadow arms resolve the same inputs beside the control arm (section 7.3 rule 6). The rules below are KAI-028's `status-marker-experiments.md` section 3.1 as amended by KAI-024's review (its section 9 dispositions R1 to R8).

- **Shadow arms never act.** They change no state, raise no attention, send no events to any surface, and never change what is shown. They only write analytics samples (M10 owns `status_samples`).
- **Process end.** A shadow arm never runs rule 2, because section 6.2 rows 10 to 15 are persisted transitions. It reads the process-end outcome from the control arm's committed state, then applies rules 1 and 3 to 8 only (R4).
- **Triggers.** Each arm re-resolves only when an observation arrives or an expiry fires, the same triggers the control arm uses.
- **Rule 8 per arm.** Corroboration is switchable through the arm's `corroboration` and `corroboration_window_s` flags (section 7.3). An expiry experiment such as KAI-028's S2 holds the corroboration window at the control value, so it measures expiry only (R2).
- **Recording.** One `status_sample` when any arm's tuple (`state`, `source`, `activity`, `stale`, `corroboration`) changes, carrying every arm's tuple. `confirmed_at` and age are ignored, so a refresh-only hook writes nothing (R5). Samples come from inside the coordinator, so they go straight to M5 through the database worker's low-priority (P3) write queue, never over KSP; a full queue drops samples and counts the drops, and never blocks the control arm (R7).
- **Invariants no arm varies** (R8): unknown stays unknown (rule 4), completion needs explicit evidence (section 9), a process end ends every live observation (section 8.2), and a heuristic never sets a state (rule 5). No arm can drift into a guessed status.

### 8.4 Observations come from inside the session

- **Two tokens per runtime** (the maintainer: HR-D4-1 A, Q5 A, and HR-D4-2 A, 2026-11-15). At spawn the coordinator mints two 256-bit random tokens. It holds the plaintext in memory only, binds each to (`task_id`, `agent_id`, `session_id`, `runtime_epoch`), and registers both with log redactors [MP §2.2: "inject through the narrowest mechanism"]. Each has exactly one transport. `sessions` stores only the SHA-256 of each, in `hook_token_hash` and `report_token_hash` (M5 `1aad69b` section 4.2, KAI-023), set in the transaction that starts the generation and nulled in the one that ends the runtime.
  - **Hook token.** It authenticates `observation` reports from Kairos-owned hook commands, and nothing else. It travels only inside those commands, which the launch spec passes as a provider config argument. For Codex that is **one** `-c` inline table that carries both the hooks and their trust: `-c 'hooks={<Event>=[{hooks=[{type="command",command="…",timeout=N}]}],state={"/<session-flags>/config.toml:<snake_event>:0:0"={trusted_hash="sha256:…"}}}'` (KAI-026 trust review mitigations M1 and M5; manifest draft sections 3.2 `config_override` and 3.8 `kairos_injection`). A dotted `hooks.state."<key>"` flag is dropped: the hook stays untrusted and Codex skips it, and the only sign is a stderr warning that Codex is ignoring an unrecognized setting (live test E1, 0.165.0). Kairos checks trust in one of two ways (trust review mitigation M2). With an app-server channel, it confirms trust through `hooks/list`. Without one, which is the Phase 1 case until live test E10 passes, the hook source stays `pending` until the first authenticated hook observation arrives, and a stderr "ignoring" warning at launch marks it `unavailable`; that warning can only lower trust, never raise it. Either way, the absence of errors never counts as proof. Kairos computes each `trusted_hash` itself, as SHA-256 over the canonical hook declaration. The declaration includes the command string, and so the token, so the hash is computed at spawn and never stored with the launch spec. It never enters the environment, so Codex's tool shells do not inherit it. Exposure: a provider's argv is readable through same-user process listings. So Kairos never logs a resolved argv, stores launch specs only with the `${KAIROS_HOOK_TOKEN}` placeholder, and keeps argv out of `SessionView`, events, and crash reports. Whether Codex's sandbox can list processes is still not verified: live test E3 tested socket reach only, and KAI-026 adds a `ps` check to live test E10. E3 found that a sandboxed command cannot reach a Unix socket or loopback port with network access off (the default), and can reach Kairos's sink with it on. With network on, the token is the only barrier between a tool shell and a forged observation.
  - **Report token.** It authenticates what the agent itself sends through the Kairos CLI from inside the session: `stage` and `completion` reports, `attention.set` raises ([M20](m20-attention.md) section 4), and the rest of M4's `hook` row (identity reads, `task.list`, `data.place`, `context.read`, `usage.record`). It travels only in the environment, as `KAIROS_REPORT_TOKEN` with `KAIROS_SESSION_ID` and `KAIROS_RUNTIME_EPOCH`, because the CLI runs in the agent's tool shells. For a provider whose manifest has a Kairos-owned hook source (Codex), it cannot send `observation` reports. A tool shell that reads it can therefore make a claim, which section 9 checks against artifacts, but cannot forge a status. For the generic adapter, which has no hook source, it also carries the agent's own observations.
- The hook command and the CLI each open their KSP connection as role `hook` and present their token at `hello` (M4 section 5.2, HR-D4-1 A). `hello` looks the token up by hash and binds the connection to that runtime and that token kind. Neither ever holds `ksp.token`.
- **Refusals** (M4 `d415b71` sections 5.1, 5.2, and 9.1, KAI-022; tested by M4-C16). An unknown, revoked, or ended-runtime token at `hello` gets `E_AUTH`, and the connection closes. A runtime token for role `desktop` or `cli`, or `ksp.token` for role `hook`, gets `E_ROLE_FORBIDDEN` at `hello`, and the connection closes. On a bound `hook` connection, an operation outside the role's row gets `E_ROLE_FORBIDDEN` first. Then an operation outside the token's kind, a body whose `session_id` or `runtime_epoch` differs from the binding, or a token revoked since `hello` (its runtime ended, or a resume started a new epoch) gets `E_RUNTIME_TOKEN`: not retryable, with no detail about which check failed. The connection stays, and nothing is recorded. This is how P1's rule "registration from unrelated panes is refused" [MP] holds. With section 7.1's fresh environment, it also stops a nested launch from updating its parent, a Focus Queue bug class.
- A restarted coordinator holds no plaintext tokens and needs none, because `hello` checks by hash. When M1 recovery adopts a live runtime, both of its tokens keep working, so the agent keeps reporting with no resume (HR-D4-2 A, M8-C18). A runtime's end nulls both hashes, so its tokens die with it, and a resume mints two new tokens for the new epoch.
- A token proves only that the reporter can read the agent's environment or the provider's argv. It does not confine a hostile same-user process [MP §2.2].

### 8.5 What every surface renders

```ts
type StatusView = {
  state: RuntimeState, activity: "known" | "unknown" | "output_recent" | "quiet",
  source: "hook" | "transcript" | "process" | "heuristic", channel: string,
  since: string,         // when this state became effective
  confirmed_at: string,  // newest observation supporting it
  stale: boolean, provider_state: string | null,
  corroboration: "not_required" | "pending" | "corroborated" | "unverified", // section 8.3 rule 8
  ended: null | "exited" | "killed" | "terminated" | "host_drain" | "runtime_lost" | "epoch_mismatch"
       | "workspace_trashed",   // from outline 5.1: M9 cleanup's end_sessions step
  exit_code: number | null, completion: { completion_id: string, verified: boolean } | null,
  wait_reason: "turn_end" | "question" | null  // KAI-105: why a waiting_input agent waits
}
```

**`wait_reason` (KAI-105, the maintainer 2026-11-30).** It is non-null exactly when `state` is `waiting_input`. It does not change the state or the attention behavior.

- `turn_end` renders as **Idle**: the turn ended and the agent is ready for the next prompt.
- `question` renders as **Question**: the agent asked the user something.

Each adapter maps its raw `provider_state` values to a reason (`packages/providers/src/wait-reasons.ts`). `statusPolicyFor` attaches that map to the policy, and the resolver reads it.

| Provider | `turn_end` | `question` |
|---|---|---|
| Claude Code | hooks `Stop`, Esc (`PostToolUseFailure[is_interrupt=true]`), Notification `idle_prompt`; transcript `assistant:end_turn`, `system:turn_duration`, `user:interrupted` | hooks `PreToolUse` or `PermissionRequest` for `AskUserQuestion`, `PreToolUse` for `ExitPlanMode`, Notification `elicitation_dialog`; transcript `assistant:ask_user` |
| Codex | hooks `Stop`, `Interrupt`; rollout `task_complete`, `turn_complete`, `turn_aborted` | a request-user-input event (`request_user_input`; the 0.165 manifest maps no such event yet) |
| Kimi Code | wire `turn.ended.completed`, `turn.ended.cancelled`, `turn.ended.blocked` | wire `interaction.request.question`, `interaction.request.user_tool` |
| Any `agent.report` | `provider_state: "turn_end"` | `provider_state: "question"` |
| `attention.set` | | reason `question` |

`ExitPlanMode` counts as a question. Claude shows its plan and waits for the user to decide whether to proceed, which is a decision, not a finished turn.

**AskUserQuestion's permission prompt (decision D1, KAI-105, 2026-12-01).** Claude Code 2.1.x routes `AskUserQuestion` through its permission system. With the question on screen it fires `PermissionRequest` (`tool_name: AskUserQuestion`), and about 6 s later a `permission_prompt` notification. Both used to map to `waiting_approval`, so the installed app showed a question as "needs approval". Now `PermissionRequest[tool_name=AskUserQuestion]` proposes `waiting_input` with reason `question`, and `permission_prompt` proposes no state. Every other `PermissionRequest` is still `waiting_approval`.

The wait covers every `waiting_input` proposal since the newest hook or transcript proposal of any other state. It reads `question` when a question signal in that wait is newer than every signal that really ended the turn (`ends: "turn"`). Otherwise it reads `turn_end`. This has three consequences:

- Claude's `idle_prompt` reminder arrives about 60 s into a wait and ends nothing, so it never relabels an open question as Idle.
- An Esc on a question ends the turn, so the label becomes Idle.
- A wait with no mapped signal reads Idle.

An `attention.set` raise counts even where the hook source is gated, because it moves the state itself (M20 section 4).

**Known limit.** A question asked in plain text at the end of a turn shows **Idle**. Claude Code gives it no distinct signal: its `Stop` looks like any other turn end (claude-code issue 93872). Only a structured question (`AskUserQuestion`, an elicitation, or `ExitPlanMode`) reads as Question.

Every status shows source and age [MP]. Age is `now - confirmed_at`. Refresh-only observations update `confirmed_at` in memory and append a coalesced `agent.status_confirmed` event at most once per 60 s per agent, the freshness policy M5 allows for heartbeats. A crash loses at most 60 s of age freshness, never a state.

## 9. Completion contract

A completion record keeps what the agent claims apart from what Kairos observed [MP].

| Field | Filled by | Phase 1 rule |
|---|---|---|
| `claimed_outcome` | Agent | Non-empty |
| `validation_artifacts` | Agent names; Kairos checks | At least one. Each path, or a `command` form's `output_path`, passes the containment rule below, and Kairos records its SHA-256. Kairos never runs a `command` (section 4) |
| `remaining_risks` | Agent | Present; may be empty |
| `observed_diff` | Kairos, from M9 | Phase 1: M9's `WorkspaceView` read at receipt: `base_oid`, `head_oid`, ahead and behind counts, and dirty file counts; `none` when every count is zero. A per-file diff stat waits for M9's `diffStat` operation (requested, section 11) |
| `head_oid`, dirty hash | Kairos, from M9 | `head_oid` read from `WorkspaceView` at receipt. Dirty hash: `null` in Phase 1, because M9 computes one only inside cleanup (M9 sections 6.3 and 7.3); requested of KAI-023 with `diffStat` |
| `policy_findings` | Kairos | `[]` with `policy: "not_run"` until a policy engine exists |
| `review_state` | User | `unreviewed` at creation |

**Containment rule** (completion and stage artifacts). The agent controls the path, so Kairos applies [M6](m6-context-scoped-data.md) section 4.3 steps 2 and 3 against one of two roots: the agent's workspace, or its task's M6 folder (`tasks/<TASK-ID>/`). Every component from the root to the file passes `lstat`, and none is a symlink or reparse point. The resolved path stays under the root. The target is a regular file. A path that fails any check is not an artifact, so it never gets hashed.

**Acceptance.** A `completion` report becomes `verified: true`, moves the runtime to `completed`, and raises one `completed` attention ([M20](m20-attention.md)) only when every Phase 1 rule holds. Otherwise Kairos stores it as `verified: false` with the failing rules named, leaves runtime state unchanged, and raises no completion attention. Surfaces label it "claimed, not verified".

**Security rules** for agent-supplied evidence. Each one keeps an agent's claim from becoming an action Kairos takes on its behalf (master plan §9 standing risks: "capability checks at the service boundary").

1. `kairosd` never executes an agent-named command. `{ command, output_path }` is provenance: Kairos stores the command string, checks `output_path` under the containment rule, and hashes it (section 4).
2. Every artifact path passes the containment rule before Kairos reads it, and Kairos reads nothing outside the two roots (M8-C16).
3. Every launch starts from a fresh environment, so no agent inherits another session's identity or token (section 7.1, M8-C12).
4. A completion claim changes runtime state only when it is verified; an unverified one is stored and labeled, never acted on.

**Never evidence of completion** [MP]: an exit code, terminal text, a turn end, a provider "stop" or final message, or silence. A turn end means `waiting_input`.

## 10. Events

Each event appends in the same transaction as its state change (P3).

**Aggregates and routing.** Each event's aggregate (M5's `events.aggregate_type` and `aggregate_id`) is the entity whose state it changes. So a subscriber can route without a lookup, every task-scoped event's payload also carries `task_id`, plus `agent_id` when an agent exists. KAI-022 owns the envelope's `aggregate_id` field; this table only says which entity it names.

| Event | Aggregate | Payload | When |
|---|---|---|---|
| `project.created` | project | Entity | Creation |
| `task.created` | task | Entity | Creation |
| `task.updated` | task | `task_id`, changed fields, `revision`, `cause` | Section 5.1 |
| `project.repository_added` | project | `project_id`, `repository_id`, `created_repository`, `revision` | `project.add_repository` (AP-034-4) |
| `session.created` | session | `session_id`, `agent_id`, `task_id`, `workspace_id`, `runtime_id`, `runtime_epoch`, `state` | Section 6.2 row 1 (AP-034-4) |
| `session.state_changed` | session | `session_id`, `agent_id`, `task_id`, `runtime_id`, `runtime_epoch`, `from`, `to`, `row`, `terminating` | A section 6.2 transition, such as rows 2 to 9, the terminate intent, and the row 16 resume (AP-034-4) |
| `agent.created` | agent | `agent_id`, `task_id`, `provider` | First `session.create` for the agent |
| `agent.stage_reported` | agent | `agent_id`, `task_id`, `stage`, `artifact` | Section 5.2 |
| `agent.updated` | agent | `agent_id`, `task_id`, changed fields (`title`, `description`; KAI-104 adds `cli`, `model`, `effort`, `activity`; KAI-236 adds `role`, `role_source`, `role_notice`), `revision`, `cause` (`update`, `relaunch`, `activity`; KAI-236 adds `launch`, `role_notice`, `role_told`) | Section 5.2 agent labels (KAI-091) and launch labels and activity (KAI-104) |
| `agent.identity_bound` | agent | `agent_id`, `task_id`, `provider`, `provider_session_id` | Section 3.4 |
| `runtime.started`, `runtime.ended` | session | `session_id`, `agent_id`, `task_id`, `runtime_id`, `runtime_epoch`, `pid`, final state, `ended` | Section 3.3 |
| `agent.status_changed` | agent | `agent_id`, `task_id`, `StatusView`, `observation_id` | Effective status change, including to stale |
| `agent.status_confirmed` | agent | `agent_id`, `task_id`, `confirmed_at` | Coalesced, section 8.5 |
| `completion.recorded` | agent | Completion record, with `agent_id` and `task_id` | Section 9 |

## 11. Limits and coordination

**Limits** `[Proposed]`, re-baselined under the limits policy:

| Limit | Value |
|---|---|
| `agent.report` body | 64 KiB; larger is refused |
| Observation rate per agent | 20 per second accepted; excess coalesces to the newest per source |
| `validation_artifacts` per completion | 64 |
| Probe timeout | 5,000 ms |
| Spawn timeout (`starting` to `running`) | 10,000 ms |
| Heuristic sampling interval | 30 s |

**With KAI-023 (M5, M9).** Checked against M5 at `1b6510e` and M9 at `c24c6f5` (2026-11-15). M5 `1aad69b` section 4.2 adds `sessions.hook_token_hash` and `sessions.report_token_hash` (HR-D4-2 A, NEW-R2-3). Nothing is still asked except the optional `diffStat`.

| Item | State at `1b6510e` | Still asked |
|---|---|---|
| `observations` (outline 1.6), `completions` and `attention` (outline 1.9) | Created in Phase 1 migrations; KAI023-AP2 (revised) amends the outline | Nothing |
| `sessions.task_id NOT NULL`, composite foreign key to `agents (id, task_id)` | Present | Nothing |
| `sessions.agent_id` | `NOT NULL`; a shell is a `generic` agent (section 3.3). KAI023-AP5 narrows the master plan's `agent_id?` | Nothing |
| `sessions.state` | One column holding M8's runtime state, plus `terminating` and `ended`; M1's state derived | Nothing (section 3.3) |
| `tasks.key` | `NOT NULL`, unique per install; changeable only by rule 6's rekey with a same-task alias | Nothing; M9's empty-key fallback becomes dead code |
| `agents.stage` | Present; the stage artifact lives in the `agent.stage_reported` event | Nothing |
| Immutability triggers | `tasks_identity_immutable`, `agents_identity_immutable`, `sessions_identity_immutable` | Nothing |
| `attention` indexes | One partial unique `dedupe_key` index, with `dedupe_key`, `raise_count`, and `updated_at` ([M20](m20-attention.md) sections 3.4 and 3.5); KAI-023 tested 10 of 10 cases on SQLite 3.51.0 | Nothing |
| M9 `diffStat(path, base_oid)` | Absent | Optional typed operation (`git diff --numstat -z`) for `observed_diff` (section 9) |

**With KAI-022 (M4).** M4 at `12d6cc0` (2026-11-15) has: registry variants (section 5.2), so `attention.set` `op: "raise"` is `hook`-only and `op: "acknowledge"` is `desktop` and `cli`; the Telemetry class for `agent.report` `kind: "observation"`, with `stage` and `completion` as Mutations; `E_TASK_CLOSED`, `E_STAGE_EVIDENCE`, `E_IN_PROGRESS`, and `E_SPAWN_CONFLICT`; and `E_REVISION` retired in favor of `E_REVISION_CONFLICT`. `E_RATE_LIMITED` is gone, because M20 coalesces raises. M4 section 5.2 leaves the hook token's delivery path to the adapter (environment, a `-c` argument, or a file), so KAI-026's mitigation M5 fits HR-D4-1 option A. After the maintainer's 2026-11-15 answers (NEW-R2-2), M4 `d415b71` sections 5.1 and 5.2 (KAI-022) accept both runtime tokens at `hello` for role `hook`, bind the connection to the runtime and token kind, check by the M5 hashes, and mint `E_RUNTIME_TOKEN`; section 8.4 follows that text, which closes D4-M8-8. P-1 and P-7 are approved: KAI-021 applies the master plan rows in one edit with AM4-02, and KAI-022 moves `project.create`, `task.create`, `task.list`, and [M20](m20-attention.md)'s `attention.list` from M4 section 6.1's proposed rows into the main index.

## 12. Failure behavior

| Failure | Behavior |
|---|---|
| Probe fails or times out | Every capability `unknown`; launch proceeds with generic behavior and says so |
| Spawn fails | `failed` with remediation and a `runtime_fault` attention (`launch_failed`), and the app offers Restart ([M15](m15-agent-panes.md) §6.3). A resume that fails to spawn sleeps instead (section 6.2 row 5). Never a blank terminal [MP P1] |
| Ambiguous spawn after a coordinator crash | M1 section 7 rows 13 to 16 finish or fail the intent. Never a duplicate agent [MP P1] |
| `session.create` or `session.resume` retried while its operation is open | `E_IN_PROGRESS` with the operation's phase; no second spawn; the receipt arrives with the terminal phase (section 4) |
| Artifact path fails containment | The completion is stored `verified: false` naming the path, or the stage report is refused; nothing outside the root is read |
| Host lost | Live sessions go `sleeping`, `runtime_lost`; explicit resume offered |
| Hook floods or malformed hooks | Coalesced or rejected per section 11; status falls back to lower sources; the agent never sees an error |
| Transcript unreadable | That source records nothing; status falls back |
| Conflicting conversation identity | Refused as identity; `runtime_fault` attention |
| Completion without evidence | Stored unverified; no state change |

## 13. Success criteria

Suites: `domain-identity` (`packages/domain`, unit and SQLite fixtures), `provider-adapters` (`packages/providers`, fixtures and recorded payloads), and `codex-live` (real Codex on Mac16,8, run through `pnpm run heavy`). All run on macOS through the local CI script except `codex-live`, which runs by hand at outline 1.6 and 1.11.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M8-C1 | Stable IDs `[MP]` | 100% of 10,000 IDs from two processes are UUIDv7 (version 7, variant `10`) and unique; no foreign key in the schema references a label or path column | `domain-identity` generator test and schema scan | 1.3 |
| M8-C2 | Exactly one task `[MP]` | 100% of 50 `session.create` calls without `task_id` refused with no side effect; 100% of 50 attempts to change `agents.task_id` refused | Fixture | 1.3, B4 |
| M8-C3 | B4 trace `[MP]` | 0 records from section 3.5 fail to resolve to one `task_id`, over a fixture of 3 tasks, 6 agents, 10 sessions, 2 resumes, 1 failed launch, 1 terminate, 1 `host_unresponsive` record, and the usage rows they produce; host-scoped attention records are counted apart and 100% have `task_id IS NULL`; repeated on the 1.11 gate database | Trace query suite | 1.3 gate (B4) |
| M8-C4 | Provider identity is not process identity `[MP]` | 20 of 20 resumes keep `agent_id`, `task_id`, `provider_session_id` and mint a new `runtime_id` at `epoch + 1`; a simulated PID reuse changes 0 records | Fixture with fake host | 1.3 |
| M8-C5 | State machines are total | Every (state, trigger) pair in sections 5.1, 5.2, 6.2 has a tested outcome: 100% of pairs; a 10,000-step random walk reaches 0 undocumented states | Property test | 1.3 |
| M8-C6 | Stage mapping `[MP]` | 9 of 9 stages map to the master plan's status; 100% of stage reports with no `artifact`, a missing one, or one failing containment refused | Fixture | 1.3 |
| M8-C7 | Codex end to end `[MP]` | 5 of 5 real Codex sessions on Mac16,8: `created → starting → running` observed; `provider_session_id` bound from inside the session; at least one transcript or hook observation recorded with source and age; `session.terminate` ends in `cancelled`; a natural exit ends in `sleeping`, never `completed` | `codex-live` | 1.6 gate |
| M8-C8 | Unknown stays unknown `[MP]` | 100% of 12 cases: out-of-range version (all fields `unknown`, generic behavior, notice shown); 6 unrecognized provider states (raw value kept and visible); process-only agents show `running` with `activity: "unknown"`; no fact in state `unknown`, `inferred`, or `reported` gates a launch spec | `provider-adapters` | 1.6 gate |
| M8-C9 | Completion needs explicit evidence `[MP]` | 0 of 8 non-evidence cases reach `completed`: exit 0, exit 1, signal, "Task complete" in terminal text, turn end, provider stop with a final message, 30 min silence, a completion report with no validation artifact; 5 of 5 reports with resolvable artifacts reach `completed` | Fixture | 1.6, 1.9 gate |
| M8-C10 | Ranking and expiry `[MP]` | 100% of 50 scripted observation sequences give the section 8.3 status; an expired source falls back and shows `stale`; a lower source never overrides an unexpired higher one, except process end; 10 of 10 hook turn ends with no transcript or process corroboration show `unverified` after the hook's expiry | `provider-adapters` with a simulated clock | 1.6 |
| M8-C11 | Source and age always shown `[MP]` | 100% of `StatusView` values in fixtures and the 1.11 run carry `source`, `confirmed_at`, `stale`; schema rejects a view missing any | Schema validation | 1.6 gate |
| M8-C12 | Reports only from inside the session | 100 of 100 connections with a wrong or missing token refused at `hello` with `E_AUTH`; 100 of 100 reports naming another session or epoch refused with `E_RUNTIME_TOKEN`, unrecorded, with the connection kept; 0 sub-agent observations create an agent; 10 of 10 launches made from inside a session carry 0 of the parent's `KAIROS_*` or `CODEX_THREAD_ID` values; 20 of 20 Codex `observation` reports sent on a report-token connection refused with `E_RUNTIME_TOKEN`; the hook token appears in 0 Codex environments and 0 logs, events, `SessionView`s, or stored launch specs across the M8-C7 runs | Fixture; log and environment scan in `codex-live` | 1.7 (P1) |
| M8-C13 | Generic adapter is coarse and honest | 3 CLIs (`bash`, `vim`, a scripted fake CLI) launch; 0 state changes from heuristic observations; `relaunch` labeled in 100% of views | `provider-adapters` with a real PTY | 1.6 |
| M8-C14 | Hook source gated | With Codex `hooks.kairos_policy = "gated"`, 0 Codex hook observations change state | Fixture | 1.6, master plan §9 trust review |
| M8-C15 | No automatic resume `[MP]` | 0 resumes without `session.resume` across the M1 kill matrix and 10 logout and reboot drills | Process audit | 1.7 |
| M8-C16 | Artifacts are contained | 100% of 20 hostile artifact paths (`../` traversal, absolute paths outside both roots, a symlinked component, a symlinked file, a directory, a FIFO) are refused and never hashed; 100% of 10 valid paths are hashed | Fixture with a temporary root | 1.6, 1.9 gate |
| M8-C17 | Launch retry never duplicates `[MP P1]` | 50 retries of `session.create` and 20 of `session.resume` sent while the operation is open: 100% get `E_IN_PROGRESS` or the stored receipt, and 0 extra spawns reach the host | Fixture with a fake host that delays spawn | 1.7, 1.10 |
| M8-C18 | Adopted runtimes keep reporting `[MP §5.1]` | 10 `kairosd` restarts, each with a live Codex session adopted by M1 recovery: 10 of 10 adopted sessions have hook observations and a completion report accepted after the restart, and the completion reaches `completed` under section 9 with 0 resumes. After 10 resumes, 10 of 10 tokens from the previous epoch are refused. 0 plaintext tokens or hashes appear in events, logs, or error details | Fixture across the M1 kill matrix; one `codex-live` run | 1.7 |
| M8-C19 | Shadow arms never act (AP-D5-6) | 50 scripted observation sequences at 4 arms and 10 sessions: shadow arms commit 0 state changes, raise 0 attention records, and append 0 events besides `status_sample` writes; shadow resolution adds under 1 ms `[Proposed]` p95 per resolve at 4 arms and 10 sessions; 100% of refresh-only hooks write 0 samples | `provider-adapters` with a simulated clock | 1.6 |

### 13.1 Master plan gate map

| §1.1 cell | Refined by |
|---|---|
| B4: separate stable identities for project, task, agent, workspace, provider conversation, runtime generation | M8-C1, M8-C4 |
| B4: an agent always launched under exactly one task | M8-C2 |
| B4: every session, workspace, artifact, and token record traces to its task | M8-C3 |
| B6 (input): usage carries `task_id` and `run_id` | M8-C3, [M10](m10-analytics.md) |
| F2 (input): completion separates `claimed_outcome` from evidence | M8-C9, M8-C16, [M20](m20-attention.md) |
| P1: intent before action; no duplicate agent | M8-C17 |
| §5.1: coordinator crash or upgrade, agents continue | M8-C18 |
| F3 (input): status shows source and age | M8-C11 |
| §7 Phase 1 gate: stable identities | M8-C1 to M8-C5 |

## 14. Master plan trace

| Master plan M8 text | Section here |
|---|---|
| Purpose: identity and lifecycle spine | 1 |
| Identity model: separate stable UUIDv7-class IDs | 3.1 |
| Human names are labels; paths never keys; PID never proof; machine identity with paths | 3.1 rules |
| An agent is launched under exactly one task; a task owns its records | 3.2, 3.5 |
| Sidebar and reports are projections of the spine | 10; M16 and M11 consume the events |
| Agent lifecycle stages, artifact-derived, mapped to task status | 5.2, 5.1 |
| Runtime session states, subordinate; unknown adapter states kept | 6, 8.3 rule 6 |
| One full adapter (Codex); interface for others; generic PTY adapter | 7 |
| Capability manifest per provider, version, OS; unknown stays unknown; known entries | 7.3, 7.4 |
| Status truthfulness: ranked sources, per-source expiry, "running, activity unknown", no completion from exit or text, source and age shown | 8, 9 |
| Completion contract fields | 9 |
| Provider conversation identity; explicit resume as a new generation; no transcript scanning for continuity | 3.4, 6.3 |
| MVP items B4, B6 (input), F2 (input) | 13.1 |
| §2.1 rule 5: hooks outrank heuristics | 8.1, 8.3 |
| Status truthfulness (decision B): the ranked rules are the control arm; alternatives evaluated against them in analytics (the maintainer, 2026-11-15) | 7.3 rule 6, 8.3 shadow arms, M8-C19 |
| P1: intent before action; registration only from inside the session; no duplicate agent; visible failed launch | 4 (receipts), 6.2 rows 1 to 5, 7.1, 8.4, 12 |
| P3: state change, event, and receipt in one transaction; a journaled command's receipt commits with its terminal phase (the maintainer, 2026-11-15) | 4, 6.2 |
| §5.1: provider resume is a new generation; PTY host crash keeps records | 6.2 row 14, 6.3 |
| §9: Codex hooks trust review before hook-driven status ships | 7.2, M8-C14, 15 |

## 15. Open questions

| Question | Owner | Gate |
|---|---|---|
| Codex macOS values still open after KAI-026's live tests (section 7.4): `--no-alt-screen` under M3 conformance; process listing from inside the sandbox; the running server's version under `--no-daemon` (section 7.3 rule 5). E1, E3, E5, and E6 were settled on 2026-11-18 | KAI-026 live test E10, which needs the maintainer | Outline 1.6 |
| Which `kairos` CLI verb carries `agent.report` for agents under the generic adapter? Outline 1.10 lists only session verbs | KAI-022 | Outline 1.10 |
| Expiry values in section 8.2 | M8, measured in 1.6 | Re-baseline at outline 4.3 |
| When does the Codex app-server stream rank above hooks? A1 is approved as a conditional rule (section 8.1); the manifest marks it verified only after live test E10 | KAI-026, live test E10 | Outline 1.6 |
| Promoting a shadow arm to the shown arm: switching `status.display_arm` is a config change, but a ranking change such as KAI-028's S1 `transcript-first` amends the master plan's decision B ranking (review R3), so promotion needs a master plan amendment before the config switch. KAI-028's section 5.3 is the proposed decision rule | The maintainer, on KAI-028's experiment results | Outline 1.6 scoring |

**Decided 2026-11-15 (the maintainer, recorded in KAI-021's decision batch).**

- **HR-D4-1 A and Q5 A.** Two per-runtime tokens, presented at `hello` as role `hook`; `ksp.token` never enters an agent environment (section 8.4). Closes D4-M8-1.
- **HR-D4-2 A.** `sessions` stores the SHA-256 of both tokens, so adoption after a restart keeps both working (section 8.4, M8-C18). Closes D4-M8-2 and NEW-R2-3.
- **E2 B, and evaluate D after E5.** Hook status ships with mitigations M1 to M10, gated until KAI-036 lands the mitigations that section 7.4's Hooks row names (KAI-021, 2026-11-18; section 7.4, M8-C14). E5 ran on 2026-11-18; D now waits for E10.
- **A1, conditional.** See section 8.1.
- **P-1, P-2, and P-4 approved.** KAI-021 applies the master plan text.
- **Q1 A.** A signal death raises no attention record (section 6.2 row 11; [M20](m20-attention.md) section 3.3).
- **Q2 A.** Every turn end is `waiting_input` (section 6.1). Since KAI-105 (2026-11-30), the view's `wait_reason` labels a turn end Idle and a question Question; the state and Q2 A's attention behavior are unchanged (section 8.5).
- **Control arm and AP-D5-6.** E2 B, A1, Q1, Q2, P-4, and section 8.2's expiries are the control arm for status-marker experiments [MP, the maintainer 2026-11-15]. The maintainer approved AP-D5-6 ("Go with recommended", verified by KAI-021 at source 2026-11-15 19:54), with the draft's section 8 defaults and review findings R1 to R8 applied. The arm configuration is sections 7.3 rule 6 and 8.3 and criterion M8-C19; KAI-028's `status-marker-experiments.md` is the experiment design, and M10 owns the scoring and the `status_feedback` and `status_samples` tables (KAI-030). Promoting an arm stays an open question above.

## 16. Later-phase content

- **Grok full adapter, and the rest of Claude Code's and Kimi's.** Post-1.6 provider waves. Copilot's native local CLI integration is tracked in KAI-148 (section 7.2). Claude Code's adapter shipped early (KAI-105, section 7.2); its resume by recorded id and scoped context injection remain here. Kimi's status moved forward in KAI-105 (section 7.2). Kimi still needs forbidden flags and resume by session id (`kimi -r <id>`). `kimi acp` answers `initialize` (protocol 1, `loadSession`) but runs as its own stdio server, so it cannot watch a TUI session; it would replace the TUI rather than add a status source. Each wave adds an adapter and manifest entries only.
- **Policy findings in completions.** With the policy engine; `policy: "not_run"` until then.
- **Review workflow for completions** (`review_state` beyond `unreviewed`). Phase 3 diff review.
- **Sidebar and agent-pane rendering of `StatusView`.** Phase 1 parts are in M15 and M16 (outline 1.9a); full rendering at 30 sessions is Phase 3.
- **Device notifications from completions.** [M20](m20-attention.md), Phase 3.
- **Remote reads of status and approvals.** M12, Phase 4.
- **Windows and Linux manifest entries and probes.** Phase P.
- **OS-level sandbox per session.** Post-MVP; the manifest's `sandbox` field reports provider sandboxes only, never a Kairos boundary.

KAI-148 scheduled Copilot input requires both exact-generation transcript idle and the current native TUI's empty input prompt. An old journal's resume-idle bootstrap alone cannot authorize typing. Startup, an in-use-session dialog, permission/question UI and a nonempty user draft fail readiness under the existing deadline and writer-lease rules.
