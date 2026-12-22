# Kairos technical design master plan

**Status:** master reference for all module-level design documents. Ratified 2026-11-05 from the planning baseline and its evidence corpus. Implementation has not started; every performance figure here is a budget or gate, not a measurement.

**How to use this document.** This is the single authority for what Kairos is and how its parts fit together. When a component needs endpoint-level detail, spawn a module design document from the section referenced here; that document defines specified endpoints and success criteria, and must not contradict this file. Where a conflict appears, this file wins until it is amended.

> **Living reference — Focus Queue is still in active development.** Focus Queue is the functional reference for Kairos and is changing as it is built, so this plan and its module specifications may lag behind it. The parts ported from Focus Queue's agent harness and context management are the most likely to be outdated or incomplete: M6 (context and scoped data), M7 (resource library), M8 (task and agent organization), M10 (token usage), M15 (agent panes), M20 (attention), and pipelines P1, P4, P5, and P11. Before designing or building against these, check current Focus Queue behavior and its backend contract (`Docs/BACKEND_INTERFACE.md` in the ECCFocusQueue repository). The background engineering modules (daemon, PTY host, protocol, storage, desktop shell) are less affected.

## 0. Authority, provenance, and decision rule

Decisions were consolidated from the evidence corpus using two rules, in order:

1. **Recency.** Later documents supersede earlier ones where they conflict. The effective order is: the repository `plan.md` planning baseline including the maintainer's recorded decisions (2026-11-05) → `prd.md` draft baseline → FOC-079 stack/storage decision and Dockview scope (2026-10-27) → FOC-069 cross-platform Draft 2 (2026-10-27, counterproposal) → ECC IDE vault documents (2026-07) → original vision summary (2026-07, inspiration only).
2. **Coherency.** Where documents of similar age disagree, the choice that forms a consistent end-to-end system with the already-ratified decisions wins. Example: FOC-069 Draft 2's raw-stream-only protocol was rejected because it is incoherent with the ratified bounded-snapshot reconnect contract.

Superseded source snapshots are kept privately and are not published; `docs/evidence/README.md` lists what each one contributed. Sections below cite the source each decision comes from.

**Ratified stack at a glance** (all versions pinned exactly; baseline checked 2026-11-05, re-verified at Phase 0 start 2026-11-06 with no changes, three additions approved 2026-11-10; desktop shell changed from Electron to Tauri 2 by the maintainer on 2026-11-23, KAI-073):

| Layer | Choice | Source |
|---|---|---|
| Desktop shell | Tauri 2 with a Rust core (`apps/desktop/src-tauri`) and the system webview: WKWebView on macOS, WebView2 on Windows, WebKitGTK on Linux. Exact pins approved at outline 0.7 start (KAI-073 decision D1, option A): `tauri` =2.12.7, `tauri-build` =2.7.6, `tauri-plugin-single-instance` =2.5.5, `serde` =1.0.229, `serde_json` =1.0.154; npm `@tauri-apps/api` 2.12.5, `@tauri-apps/cli` 2.12.6. `tauri-plugin-updater` and `tauri-plugin-notification` are pre-approved and pinned exactly when first used. `tauri-plugin-deep-link` =2.6.3 (iOS and Android targets only) is approved for the native phone client (the maintainer, 2026-11-30, KAI-094). `sha2` =0.10.9 and `libc` =0.2.191 are approved for runtime staging (the maintainer, 2026-11-24). `objc2` =0.6.5, `objc2-foundation` =0.3.2 and `objc2-app-kit` =0.3.2 (macOS only) are approved for the restart blocker (the maintainer, 2026-12-07, KAI-159 D6). Transitive crates are locked by `apps/desktop/src-tauri/Cargo.lock`; any other direct crate needs the maintainer's approval. Replaces Electron 45.2.3 | The maintainer, 2026-11-23, KAI-073 (M13; D1 pins); plan.md Desktop row |
| UI | React 19.3.1, TypeScript 7.0.2, Vite 8.3.6 | plan.md |
| Workbench docking | dockview-react 8.8.3 behind a `WorkbenchHost` wrapper | plan.md Layout row; fq-dockview-scope |
| Editing | CodeMirror 6 (`@codemirror/view` 6.43.15, `@codemirror/merge` 6.12.3, `@codemirror/language-data` 6.5.2 lazy loader), loaded on demand | plan.md Editing row; user-selected; language-data pin approved by the maintainer 2026-11-10 (KAI-004 SC4) |
| Visible terminal | `@xterm/xterm` 6.0.0 + addon-webgl 0.19.0 (DOM fallback) | plan.md Terminal view row |
| Terminal state | `@xterm/headless` 6.0.0 + addon-serialize 0.14.0 behind `TerminalStateAdapter` | plan.md Terminal recovery row |
| PTY layer | Split PTY host + TypeScript coordinator; **Rust/portable-pty 0.9.0 selected** over node-pty 1.2.0-beta.18 by the conformance suite (the maintainer 2026-11-12, KAI-006 SC13) | plan.md Session engine row (user decision D); portable-pty pin approved by the maintainer 2026-11-10 (KAI-004 SC4); node-pty moved from 1.1.0 to 1.2.0-beta.18 (published 2026-10-23) by the maintainer 2026-11-12 (KAI-006 amendment 1A: 1.1.0 leaks a kqueue, ptmx and slave descriptor per session) |
| Daemon runtime | Standalone Node 24.22.2, signed, staged in a versioned per-user folder | D2 (KAI-005) |
| Metadata store | SQLite via better-sqlite3 13.0.3 (bundles SQLite 3.53.4, FTS5) in a database worker | plan.md Operational storage row |
| Documents | Markdown and ordinary files on disk; database holds metadata, path, and hash | plan.md Documents row |
| Git | Git CLI porcelain behind typed operations | plan.md Git row; ECC ADR-006 |
| Packaging | Tauri bundler + `tauri-plugin-updater`: .app and DMG on macOS; per-user NSIS, deb (preferred), AppImage in Phase P; ad hoc signed through Phase 4, Developer ID signed and notarized in Phase 5 (outline 5.4). The electron-builder 26.18.0 and electron-updater 6.8.11 pins retire when outline 0.7 lands | plan.md Desktop row; shell change the maintainer, 2026-11-23, KAI-073; signing timing the maintainer, 2026-11-11 |
| Remote transport | Tailscale Serve (HTTPS, foreground session, dedicated port 8443) in front of a loopback-only `kairosd` gateway; an SSH tunnel to the same loopback port is the alternative, and a direct tailnet-IP bind is designed-for. Tailscale is transport only; device pairing and authorization stay Kairos-owned | ECC ADR-015; vision summary; the maintainer, 2026-11-27, KAI-094 decision D1 |

## 1. Product definition and MVP scope

Kairos is a cross-platform agent development workbench that grows Focus Queue's task/session model into a configurable IDE. One operator gets direct control over agents, sessions, workspaces, files, plans, and prototypes without reconstructing state across separate tools. The interface stays close to the current Focus Queue experience and adds richer agent views, a file hierarchy, occasional editing, plan viewing, prototype previews, and a rearrangeable central workbench.

Target platforms: macOS 15+ arm64, Windows 11 x64, and Ubuntu 24.04/26.04 x64 are release-blocking. Release-blocking means they block public launch. Phases 0 to 5 gate on macOS; Windows and Linux are validated in the unscheduled Phase P (section 7), decided by the maintainer on 2026-11-06. Windows 11 arm64, Windows 10 22H2, Linux arm64, and Fedora are best effort. Native Windows runs the core workflow without tmux or WSL; WSL stays an optional runtime for Linux-only tooling.

### 1.1 MVP functionality contract

Every item below is a first-release requirement. The module and pipeline references point into sections 3 and 4; the success criteria column is the measurable gate the module design documents must refine into endpoints and tests.

**Backend**

| # | MVP item | Modules / pipelines | Success criteria (gate) |
|---|---|---|---|
| B1 | Live proactive data storage: < X tokens avg, > 97% accuracy, toggle-able, on by default, user/task/project scopes | M6, P4 | Placement accuracy ≥ 97% on the labeled fixture corpus (correct scope, correct target, dedup intact, authored content never overwritten). Average injected context per agent launch < X tokens across all scopes combined; provisional X = 800, tunable in settings, re-baselined by the P5 token harness. Toggle is one setting, default on, takes effect on the next capture cycle without restart. |
| B2 | Central context files | M6, P4 | Every task has `plan.md`, `data.md`, `agent-log.md`, `context.json`, `evidence/`; every project has `plan.md`/`prd.md`; user scope has `data.md`. Files are human-readable Markdown/JSON, authored files stay authoritative on disk, and the database only indexes them. |
| B3 | Agent resource library: Context, Evidence, Links | M7, P4 | Content-addressed artifact store with project-owned documents, evidence files, and link records, optionally scoped to a module; tasks draw from their project and linked module and are recorded as provenance (the maintainer, 2026-12-02); per-task, per-module, and per-project export bundles with hash manifest validate clean; credentials and terminal scrollback never exported (canary-secret test). |
| B4 | Task-based agent organization | M8, P1 | Stable separate identities for project, task, agent, workspace, provider conversation, and runtime generation. An agent is always launched under exactly one task; every session, workspace, artifact, and token record traces back to its task ID. |
| B5 | Tailscale integration | M12, P12 | Remote client reaches the coordinator over a tailnet with mutual authentication; tailnet membership alone never authorizes a mutation; per-device pairing, per-workspace authorization, and revocation all verified in the remote gate. Disabled by default; no listener until enabled. |
| B6 | Token usage analytics | M10, P5 | Provider-reported usage captured for Codex adapter sessions and any provider exposing counts through the generic adapter; estimated usage (chars/4) recorded otherwise and labeled as estimate. Per-task, per-provider, per-model, and per-day aggregates queryable; analytics writes never block or fail an agent launch. |
| B7 | Isolated sessions and branches per agent session; sandboxed in future | M2, M8, M9, P1, P9 | Each agent of a project with a Git repository gets its own git worktree and branch under an immutable assignment (in a project without one, no worktree unless the launch asks: the maintainer, 2026-12-21, KAI-327), and its sessions and runtime generations share it; one task maps to at most one linked worktree per agent; cleanup previews before executing, archives unmerged work under a ref, removes every worktree of a task at once when the task is resolved, cancelled or archived, sends one with uncommitted changes to the Mac Trash, restores unintegrated work when the task goes back to the queue (the maintainer, 2026-12-18, KAI-317), and never touches the primary checkout. OS-level sandboxing is explicitly post-MVP. |
| B8 | Custom(ish) daemon | M1, M2 | `kairosd` coordinator + `kairos-pty` PTY host run independently of the desktop UI as per-user services (LaunchAgent / user logon task / systemd user unit). UI exit and coordinator restart leave agents running; the conformance suite proves this on macOS in Phase 0, and on Windows and Linux in Phase P. |
| B9 | Custom protocol | M4 | Kairos Session Protocol (KSP v1): length-prefixed frames, JSON control envelopes with runtime schema validation, binary terminal frames, versioned handshake with capability negotiation. Versioned schema files live in the repo; a major mismatch refuses mutation with upgrade guidance. |
| B10 | SQLite app data | M5, P3, P8 | One `kairos.db` per user and host plus a rebuildable `index.db`; WAL, `synchronous=FULL`, `foreign_keys=ON`, `fullfsync=ON` on macOS, one logical writer, forward-only migrations owned by the service. Fault-injection suite shows no acknowledged state loss and no broken foreign keys. |

**Frontend**

| # | MVP item | Modules / pipelines | Success criteria (gate) |
|---|---|---|---|
| F1 | Native dynamic agent panes | M14, M15, P2 | Dockview-hosted panes (terminal, plan, file, preview, artifact, canvas) move, resize, hide, and restore without agent restart, lost draft, stale terminal dimensions, or layout loss (the four-panel move test). WebGL renderer attaches to visible terminals only. |
| F2 | Agent completion notifications | M20, P11 | A completion with explicit evidence — or an agent blocked/waiting on a prompt — raises exactly one attention record; status shows in the sidebar and agent panes always, and device delivery (native OS notification, email, iMessage) fires per the user's per-event-class channel preferences. Closing a view never kills the agent; notifications never steal focus. Completion claims always separate `claimed_outcome` from verified evidence. |
| F3 | Sidebar task tracker | M16 | Queue rail shows ordered tasks with status badges, attention counts, and per-task agent chips, driven by the durable event stream (no polling storm at 30 sessions); status always displays the state and how long ago it changed (the maintainer via KAI-231, 2026-12-16), with the source in the tooltip and the CLI. |
| F4 | Rapid UI prototype editor | M19, P10 | An agent opens a self-contained HTML mockup in an unprivileged preview surface; the user edits, chats, and hands actions back to the agent as structured JSON; the loop completes without privileged IPC reaching preview content. |

**Reports**

| # | MVP item | Modules / pipelines | Success criteria (gate) |
|---|---|---|---|
| R1 | Token usage benchmarks | M10, M11, P5, P6 | Benchmark harness emits machine-readable per-fixture token costs (estimated vs provider-reported), including Kairos's own per-launch context overhead, with commit, platform, and variance recorded. |
| R2 | Performance benchmarks | M11, P6 | The section 7 budget table runs as an executable suite on named reference hardware (macOS: Mac16,8 M4 Pro 24 GB; Windows and Linux lanes are chosen in Phase P) and fails CI on regression. |
| R3 | User reports | M11, P6 | On-demand and scheduled human-readable reports summarize agent activity, completions with evidence, attention events, and token spend per task/project/day; generation is cancelable and never blocks interactive work. |
| R4 | Latency report | M11, P6 | p50/p95/p99 for input-to-echo, committed-event-to-display, reconnect, and snapshot install, measured with shared correlation IDs and monotonic clocks, reported per workload size (1/10/30 sessions). |

### 1.2 Explicit non-goals for v1

- General LSP IDE or VS Code extension ecosystem (Phase 4 option, post-MVP).
- Monaco editor (deferred; CodeMirror 6 covers occasional editing).
- OS-level agent sandboxing beyond worktree isolation (post-MVP; worktrees never claimed as a security boundary).
- OS popout windows and multi-monitor docking (first post-MVP addition after the four-panel move test passes).
- Real-time multiuser coediting, fleet scheduling, autonomous team orchestration, spatial graph canvas (future scope from the vision summary, explicitly deferred).
- Legacy Focus Queue data migration in the critical path (clean break; import is a separate explicit fenced tool, rehearsed on copies).
- Automatic command replay after process or machine failure (never; explicit provider resume only).

## 2. System architecture

### 2.1 Process topology

Kairos runs as four cooperating process families. The split exists so that the things that crash most often (UI, domain code) never share a fate with the things that must survive (PTYs, database writes).

```mermaid
flowchart TB
  subgraph Desktop["Tauri desktop app (per user)"]
    Renderer["Webview: React + Dockview + CodeMirror + xterm.js<br/>system webview, no Node or OS access, strict CSP"]
    Main[Tauri Rust core: window/menu/update lifecycle<br/>capability-scoped commands, KSP relay]
    Renderer <-->|allowlisted commands and channels| Main
  end

  subgraph Daemon["kairosd coordinator (TypeScript on standalone Node, per-user service)"]
    API[KSP v1 endpoint:<br/>UDS / named pipe, singleton lock]
    Domain[Domain services: tasks, agents, sessions,<br/>workspaces, files, library, analytics, reports]
    DBW[Database worker<br/>better-sqlite3, one logical writer]
    API --> Domain
    Domain --> DBW
  end

  subgraph PtyHost["kairos-pty host (small, separate process)"]
    PTY[Rust/portable-pty host<br/>owns native PTYs + process lifecycle]
    TermW["kairos-term: supervised model process,<br/>headless xterm models"]
  end

  subgraph External
    CLI[kairos CLI and provider hooks]
    Agents[Provider CLIs and shells<br/>Codex full adapter, generic PTY adapter]
    Git[Git CLI]
    FS[(Worktrees, Markdown,<br/>artifacts, context files)]
    DB[(kairos.db + index.db)]
    Net[Tailscale / SSH transport<br/>off by default]
  end

  Main <-->|KSP v1| API
  CLI <-->|KSP v1| API
  Domain <-->|framed IPC, ownership contract| PTY
  PTY --> Agents
  PTY -->|output + resize, one session order| TermW
  Domain --> Git
  Git --> FS
  Domain --> FS
  DBW --> DB
  API <-.->|remote clients, optional| Net
  Agents -.->|hooks, structured events| API
```

Design rules that every module document must preserve:

1. **The PTY host owns terminal state and has no database access.** A coordinator crash or upgrade spares live agents; a PTY host crash loses its sessions but keeps their records. This is the ratified crash-guarantee layering (plan.md Terminal recovery row, decision B).
2. **One logical writer.** All SQLite writes go through the database worker inside `kairosd`. UI clients and provider hooks never write canonical storage directly; they send commands over KSP.
3. **Files and SQLite do not share a transaction.** Artifacts are staged, synced, placed at their final path, and only then committed as metadata. A crash may leave an orphan file for later collection; a committed reference never points at an unfinished artifact.
4. **Process spawn and Git mutations cannot join a SQLite transaction.** They run under the operation journal: record intent, act, record result, reconcile on restart. An ambiguous result stops for human review and never starts a duplicate agent.
5. **Hooks outrank heuristics.** Provider hooks and structured adapter events outrank transcript inference, which outranks process liveness, which outranks terminal text. Terminal text and exit codes alone never establish completion. Focus Queue's history of seven guessed-status bug tickets (FOC-007/025/038/044/050/053/065) is the standing evidence for this rule.

### 2.2 Trust zones

```mermaid
flowchart TB
  User[Operator]
  UI[Renderer UI: sandboxed]
  Bridge[Rust core bridge: capability-scoped commands, KSP allowlist]
  Coord[kairosd coordinator: trusted]
  PTYH[kairos-pty host: trusted, minimal]
  Policy[Policy and secret broker]
  Preview[Untrusted preview/canvas content]
  RepoW[Agent worktrees: untrusted content]
  AgentP[Agent processes]
  OS[OS credential store]

  User --> UI --> Bridge --> Coord
  Coord <--> Policy
  Coord --> PTYH --> AgentP
  AgentP --> RepoW
  Coord --> Preview
  Policy -->|just-in-time reference resolution| OS
```

- Preview and canvas content run in a separate unprivileged browsing surface; docking a preview never grants it the workbench bridge.
- The webview has no Node or OS access by construction. Tauri capabilities grant the workbench window only the Kairos command set; no fs, shell, or http plugin is granted to any webview; a strict content security policy applies; the Rust core checks the calling webview label, window label, and origin, and rejects any KSP method outside the allowlist. This set is the release gate (outline 5.3).
- Secrets live in the OS credential store. The database stores opaque references only. Secret values resolve just before process launch, inject through the narrowest mechanism, register with log redactors, and never enter event payloads or exports. Terminal snapshots reproduce the screen by design, so a secret echoed to a terminal can appear in one; the no-snapshot promise covers values Kairos injects, and canary tests cover injected values only (N5, 2026-11-06).
- Socket authentication (a private directory on Unix / a current-user pipe ACL on Windows, plus a per-install token file) protects against unrelated users and web content. It does not confine a hostile process already running with the user's privileges; that claim stays out of the product until the post-MVP sandbox work.
- Tailscale or SSH proves network transport identity only. Device pairing and per-workspace authorization remain Kairos's own (ECC ADR-015).

### 2.3 Platform contract

| Area | macOS | Windows | Linux |
|---|---|---|---|
| Native PTY | Unix PTY, zsh/bash | ConPTY, PowerShell/cmd | Unix PTY, bash and configured shells |
| Local IPC | Private Unix-domain socket | Current-user ACL named pipe | Private Unix-domain socket |
| Service ownership | Two per-user LaunchAgents | Two per-user scheduled tasks | Two systemd user services; documented fallback |
| Process cancellation | Signals and owned process groups | Console/control semantics + job policy | Signals and owned process groups |
| Daemon packaging | Versioned per-user folder; app update never replaces a running daemon binary | Same | Same |
| Path handling | Case behavior, Unicode normalization | Drive/UNC paths, reserved names, junctions | Case-sensitive, non-UTF-8 filenames; spawn refuses non-UTF-8 paths with `E_INVALID_ARGUMENT` (v1 limit) |

The Windows user-session daemons must be tested independently of any app process, job object, or parent lifetime. ConPTY channel and handle lifecycle get dedicated cancellation/shutdown tests; Unix signal semantics are never assumed.

## 3. Module specifications

Each module entry states its purpose, what it owns, its functionality, its interfaces, and its failure behavior. Module design documents expand these into specified endpoints and per-module success criteria; the IDs (M1-M20) are stable references for those documents.

### Backend modules

#### M1 — Coordinator daemon (`kairosd`)

- **Purpose:** the single authoritative process for domain state, lifecycle, and coordination. The "custom(ish) daemon" of the MVP: custom domain logic and protocol, built from proven parts (standalone pinned Node runtime, better-sqlite3).
- **Owns:** the KSP endpoint and singleton lock; domain services; the database worker; provider adapters; restart dispatch over the operation journal and its process kinds; backup/restore; analytics and report generation.
- **Functionality:**
  - Starts as a per-user service (LaunchAgent / user logon task / systemd user unit) from a versioned per-user install folder, so an app update never replaces a running binary.
  - Exposes KSP v1 (M4) on a user-only local endpoint; optionally on a Tailscale/SSH-reachable endpoint when remote access is explicitly enabled (M12).
  - Routes every mutation through command handling with idempotency keys, one transaction covering state + semantic event + command receipt (P3).
  - Supervises the PTY host (M2) as an independent service unit, started on demand through the service manager and never restarted automatically; reconnects and reconciles identities after its own restart without disturbing live PTYs.
  - Runs startup recovery in order: acquire lock, verify endpoint ownership, open databases with integrity and migration checks, read incomplete operation journal entries, reconcile worktrees/processes/sessions, mark unrecoverable sessions `orphaned` with remediation, resume watchers, then publish a recovery summary. Deep indexing and cleanup defer until interactive readiness.
- **Interfaces:** KSP v1 to the desktop app, CLI, provider hooks, and remote clients; framed internal IPC to the PTY host; Git CLI subprocesses; filesystem.
- **Failure behavior:** a coordinator crash or upgrade must spare live agents (they belong to the PTY host). On restart it reconciles from the operation journal and durable records. It never replays commands automatically.
- **MVP items:** B4, B8, B9, B10; supports all pipelines.

#### M2 — PTY host (`kairos-pty`)

- **Purpose:** the smallest possible process that owns native PTYs, so domain crashes and upgrades cannot kill running agents. The Session engine split (plan.md decision D) is the reason it exists.
- **Owns:** native PTY handles, child process trees, terminal dimensions, the canonical byte stream per session, and `kairos-term`, the supervised process holding the headless models. No database access, ever.
- **Implementation decision: Rust/portable-pty**, selected provisionally on macOS by the maintainer on 2026-11-12 (KAI-006 SC13 memo).
  - Node/node-pty 1.2.0-beta.18 and Rust/portable-pty competed through one conformance suite under this rule: choose Node unless Rust passes a required gate that Node fails; a tie favors less integration code.
  - Rust passes G4, the flood-memory cap of 200 MiB, at 92 MiB. Node fails it at 452 to 456 MiB (three runs).
  - Phase P reconfirms the choice on Windows and Linux, and a ConPTY failure there can reopen it.
- **Session keeper (Unix):** each session is led by a small keeper process that the host owns. The user's command keeps its own foreground process group.
  - At exit, the host releases the keeper once it verifies that the terminal's output queue is empty and no session process is running. If that check does not pass within `exit_drain_ms` of unpaused read time, the host releases the keeper anyway, so a session always ends, and reports `false` or `null` rather than `true` (M2 §7.6 rule 4).
  - A keeper exists because macOS discards queued output when it revokes the terminal.
  - This is M2 §7.3 rule 4 and §7.6 rule 4, decision G+E, approved by the maintainer on 2026-11-12.
- **Functionality:**
  - Spawn, write input, resize, observe exit, and terminate native PTYs (ConPTY on Windows).
  - Serialize output and resize events in one session order, identified by session UUID and runtime epoch.
  - Keep CPU-intensive terminal parsing in `kairos-term`, a supervised child process with a bounded worker pool and one ordered message stream per session.
- **Interfaces:** framed IPC with the coordinator (the ownership contract from day one); PTY syscalls downward.
- **Failure behavior:** a PTY host crash loses its live sessions; their records survive and, with `sessions.resume_after_restart` on (the default), kairosd resumes each eligible session into its own conversation (section 5.1, KAI-159); otherwise the UI offers explicit provider resume. The coordinator never restarts a PTY host with live sessions without a user-approved drain. A drain pauses agents first rather than waiting for them to finish (`kairos session pause-all`, `pnpm run drain`; section 5.1, the maintainer, 2026-12-14, KAI-220). Post-MVP option (deferred): one holder process per session, and disk checkpoints of terminal state.
- **Open-file limit (the maintainer, 2026-12-09, KAI-166):** the host raises its own soft `RLIMIT_NOFILE` from launchd's 256 to `min(hard, 8192)` at startup and gives each session the starting limit back, so the session cap, not descriptor exhaustion, limits sessions (M2 section 4.4). KAI-178 built the hardware-scaled cap below.
- **Maximum agents (the maintainer, 2026-12-09, KAI-178):** the host's `max_sessions` is a hard ceiling of 400. kairosd enforces a working cap under it: `sessions.max_agents`, or Auto at 4 agents per GB of memory, from 64 to 400 (M2 section 4.4, M8 section 7.1).
- **Suspend idle agents (the maintainer, 2026-12-09, KAI-166):** the setting `sessions.idle_suspend_minutes` (off by default) closes agents that have waited for input that long, through KAI-156's idle exit, to free session slots and memory. It applies only to agents a resume brings back into the same conversation (M8 section 7.1, "Suspend idle agents").
- **Batched drains (the maintainer, 2026-12-11 and 2026-12-14, KAI-195):** a change that replaces the PTY host or the database schema (kairos-pty, its Rust inputs, migrations) is drain tier (`scripts/install-tier.mjs`). Its commit carries `Install-Tier: drain`, which `ci:quick` checks. Drain-tier changes are not installed one by one: they stay owed until one drain installs them all. kairosd's `install.status` (KSP group Install; desktop and cli; not remote) lists the owed commits, and **Settings › General › Updates** shows them, with a title-bar pill while a drain is needed, waiting its turn in the heavy queue, or running (the maintainer, 2026-12-15; before that, a notice in Focus). Its **Drain now…** button, after a confirm, is the user's approval of that drain. `install.drain` starts a one-shot launchd job (`scripts/drain-launch.mjs`): it pauses every agent (KAI-220), suspends sessions, stops kairosd and kairos-pty, installs `origin/main` as it stands once the agents are paused (`scripts/drain-install.mjs`, restoring the old services on failure), resumes the agents, and leaves a receipt listing the commits drained and any that arrived after the press. Kairos.app and the iPhone app are rebuilt by an agent afterwards, because launchd jobs cannot build them. Drain requests (an agent recording why it needs a drain) are deferred: they need a migration.
- **Session recording (the maintainer, 2026-12-07, KAI-159 D2):** besides the in-memory ring, the PTY host appends every output byte of every generation to a per-session recording on disk, outside the ring's hot path, behind a disk guard. A resumed generation's stream starts with the recording's tail and a restart divider, so every client shows the history through the ordinary snapshot path. The full recording is kept until the task is resolved or cancelled; cleanup then trims it to the last 2 MiB or less. On an OS stop, the host sends each session an interrupt before its SIGHUP/SIGTERM drain.
- **MVP items:** B7, B8; pipeline P2.

#### M3 — Terminal state service

- **Purpose:** bounded canonical terminal state per session, so any client can reattach faithfully without unbounded memory.
- **Owns:** one headless xterm model per session (inside `kairos-term`, a process supervised by the PTY host), snapshots, and the reattach contract; the PTY host assigns stream sequence numbers.
- **Functionality:**
  - `@xterm/headless` 6.0.0 + addon-serialize 0.14.0 behind an owned `TerminalStateAdapter`, so the engine stays replaceable. Both components are marked experimental upstream; that is an accepted, gated integration risk. Content serialization uses an adapter-owned port of addon-serialize's string handler that also preserves underline style and colour (KAI-007 F1; amendment A1, approved 2026-11-12).
  - Declared capability set: `TERM=xterm-256color`; guaranteed truecolor, alternate screen, mouse, bracketed paste, focus events, cursor modes, and synchronized output. Live-only: OSC 8 hyperlinks and window titles. Off initially: inline images and OSC 52 clipboard. The adapter restores what the serializer omits: mouse encoding 1006 and 1016, scroll region, cursor visibility, synchronized output, saved cursor, charsets, cursor style, and tab stops. Palette changes, DECSCA, REP across a cut, and scrollback beyond the snapshot cap are approximate, by name. See the M3 module document.
  - Snapshot/attach contract: apply sequence N in the headless model, capture a bounded snapshot at N and its dimensions; a reconnecting client installs the snapshot then applies events after N exactly once; the tail is buffered with a hard cap; if the tail expires, restart attachment from a newer snapshot; terminal-generated device responses are disabled during replay (the headless model is the sole source of automatic PTY query replies; the adapter answers OSC 4, 10, 11, and 12 colour queries from the session palette, because headless xterm has no reply path for them); human input and resize require a writer lease with a fencing generation.
  - The adapter must restore SGR mouse encoding (mode 1006) and the other items above, which the serializer omits; a TUI receiving the wrong mouse encoding after reattach is the known failure this gate exists to catch.
  - Conformance corpus: vim, less, htop, Codex, Claude Code, fragmented CSI/OSC/DCS, resize/reflow, wide characters, terminal queries. Gate: restored and headless grids compare cell by cell. If fidelity fails, repair the adapter first, then evaluate a native terminal model; never silently fall back to a raw byte ring buffer.
- **Failure behavior:** a slow viewer loses its pending stream and requests a fresh snapshot; it never stalls an agent. If the canonical parser saturates, that PTY's reads pause at explicit high watermarks. Hidden panes keep the headless model while releasing renderer and GPU resources.
- **MVP items:** supports F1; pipeline P2.

#### M4 — Transport and protocol (KSP v1)

- **Purpose:** the "custom protocol" of the MVP. One versioned contract between the desktop app, CLI, provider hooks, remote clients, and the coordinator.
- **Wire design:**
  - Length-prefixed frames. JSON control envelopes carry commands, queries, and events with runtime schema validation (TypeScript types alone are not validation). Terminal payloads use binary frames without base64 wrapping.
  - Bounded frame sizes, bounded queues, bounded request concurrency.
  - Handshake (`hello`) exchanges protocol major/minor, capability flags, daemon epoch, and the client role. On the local endpoint, desktop and CLI connections authenticate with the per-install token and declare their role, so a role limits accidents, not a same-user process (§2.2). A `hook`-role connection authenticates with one of its runtime's two per-runtime tokens and is bound to that runtime; `ksp.token` never enters an agent (HR-D4-1, Q5, 2026-11-15). Remote roles are authenticated by device pairing (M12). A major mismatch refuses mutation and returns upgrade guidance. Minor versions add fields; unknown fields are ignored.
- **Endpoint:** Unix-domain socket on macOS/Linux, current-user ACL named pipe on Windows. No network listener for desktop v1; the remote endpoint is a separate explicitly-enabled surface (M12). The daemon owns the endpoint and a singleton lock.
- **API groups (v1 surface):**

| Group | Operations | Required semantics |
|---|---|---|
| Identity | `hello`, `project.list`, `project.create`, `task.list`, `task.create`, `task.get`, `agent.get` | Stable IDs; provider identity distinct from process identity; creation is idempotent by command ID |
| Sessions | `session.create`, `session.attach`, `session.list`, `session.terminate`, `session.resume` | Idempotent creation; explicit resume versus reattach |
| Terminal | `terminal.input`, `terminal.resize`, `terminal.snapshot`, `terminal.ack`, `lease.acquire` | Sequence + epoch, bounded queues, writer fencing |
| State | `task.update`, `agent.report`, `attention.set`, `attention.list`, `event.subscribe` | Expected revision, command ID, durable event cursor; snapshot reads for recovery |
| Files | `file.read`, `file.read_bytes`, `file.save`, `file.watch`, `file.search`, `file.diff`, `file.repo_status`, `file.compile_latex`, `file.outputs.list`, `file.outputs.read`, `file.outputs.open` | Workspace scope and expected disk revision; `file.read_bytes` pages raw bytes (147,456 per page, files up to 25 MiB) for the image and PDF viewers (KAI-122 lane H); `file.compile_latex` (KAI-122 lane I) is read-only for the root and answers a compiled PDF in windows; the `file.outputs.*` rows (KAI-156 lane D) serve the task's `outputs/` folder as their own root (M17 section 8.3); `file.repo_status` (KAI-241) reads a project's main branch against origin, and with `fetch` updates remote-tracking refs only (M17 section 8.4) |
| Workspaces | `project.add_repository`, `workspace.create`, `workspace.inspect`, `cleanup.preview`, `cleanup.execute` | Immutable assignment, ownership checks, operation journal |
| Context | `context.read`, `data.place`, `data.ensure`, `library.document`, `library.export` | Scope validation, byte budgets, hash manifests |
| Analytics | `usage.record`, `usage.query`, `usage.sessions`, `status.feedback`, `report.generate`, `report.get` | Append-only events, cancelable generation; `usage.sessions` is a read-only per-agent transcript scan (KAI-127) |
| Remote | `remote.status`, `remote.configure`, `device.pair_begin`, `device.pair_cancel`, `device.list`, `device.update`, `device.revoke` (local endpoint); `remote.whoami` (remote role only) | Device keys, per-device access level and project scope, short tickets and writer leases |

The registry (`packages/ksp/schema/ksp/v1/messages.json`) is the full list. It also has six groups this table does not name. Events holds the server pushes. Reports holds `report.generate` and `report.get` plus their list, read, cancel, and schedule rows. Development holds KAI-110's development process rows. Schedules holds KAI-128's `schedule.list`, `schedule.add`, `schedule.cancel`, and `schedule.retime` (M8 below). Capacity holds KAI-129's read-only `capacity.get`: kairosd's whole-machine CPU, memory, swap, and live-agent sample for the optional capacity panel ([M16](modules/m16-sidebar-tracker.md) section 13.1a). QChat holds KAI-130's `qchat.get` long-poll and its send, stop, clear, and tab mutations for Focus Queue's chat orchestrator ([M16](modules/m16-sidebar-tracker.md) section 13.1b); KAI-154 added the Orchestrator and App assistant modes to them as additive fields (section 13.1c). `file.watch`, `file.search`, and `workspace.create` are not in v1.0; each arrives as an additive v1 minor. **v1.0 freeze (outline 2.3, the maintainer, 2026-12-02, option A):** frozen at the outline 2.7 Phase 2 gate commit. After that, changes are additive v1 minors or a v2. The Development rows stay provisional until KAI-110's gate. Rules and the CI check: [M4](modules/m4-ksp.md) section 5.3.

- **Eventing:** every mutation appends a semantic event in the same transaction. Subscribers reconnect from a durable cursor; if retention expired they request a snapshot. Terminal output has its own stream sequence and never becomes one database event per chunk. High-volume streams follow the priority/backpressure table: P0 input/save/approval/signal (reserved capacity, never silently dropped), P1 visible terminal and active-file updates (coalesce superseded), P2 background terminals and progress (bounded queue + snapshot recovery), P3 metrics and thumbnails (sample, delay, or drop).
- **MVP item:** B9.

#### M5 — Operational storage (SQLite)

- **Purpose:** the "SQLite app data" of the MVP: transactional authority for related operational state.
- **Owns:** the `kairos.db` schema and migrations, and the operation journal's table, phase machine, and restart rule.
- **Shape:** one `kairos.db` per user and host, plus a separate rebuildable `index.db` for search projections. The one-database choice keeps task/agent/workspace mutations inside a single transaction boundary; WAL does not make multi-database transactions atomic as a set.
- **Driver:** better-sqlite3 13.0.3 inside the database worker, bundling SQLite 3.53.4 with FTS5 (includes the WAL-reset fix from 3.51.3). `sqlite_version()` is recorded in diagnostics. An older binary refuses a newer schema.
- **Minimum logical schema:**

| Table | Contents |
|---|---|
| `projects` | id, name, repository memberships, settings scope, lifecycle state (`active` / `archiving` / `archived` / `restoring` / `deleting` / `deleted`), `archived_at`, `deleted_at`, local archive stub metadata (`archive_path`, `archive_bytes`, `archive_sha256`, `archive_summary_json`; migration `0033-project-lifecycle`, KAI-340) |
| `tasks` | id, project_id, key (unique; changes only by a project rekey, which keeps the old key as an alias, so every key ever issued names one task: KAI-156), status, order_key, revision |
| `task_key_aliases` | key, task_id, created_at; a task's former keys after a rekey, unique ignoring case, insert-only, synced as a shared M21 table (migration `0029-task-key-aliases`, KAI-156) |
| `agents` | id, task_id, provider, provider_session_id (scoped uniqueness follows the provider contract), stage, role (orchestrator or engineering, moved by the user; migration 0030, KAI-236) |
| `repositories` | id, machine_id, common_dir, primary_path, integration_ref (target of `workspaces.repository_id` and of project memberships) |
| `workspaces` | id, repository_id, immutable_path, branch; explicit agent assignments |
| `workspace_assignments` | agent_id (primary key), workspace_id (unique); immutable (the explicit agent assignment) |
| `sessions` | id, task_id, agent_id, workspace_id, runtime_id, epoch, state, hook and report token hashes (HR-D4-2) |
| `observations` | id, agent_id, source, observed_at, expires_at, payload_json (source-ranked status) |
| `events` | seq, aggregate_id, type, schema_version, occurred_at, payload_json (append-only journal, not full event sourcing) |
| `command_receipts` | command_id, input_hash, result_json, committed_at |
| `operations` | id, kind, phase, resource_id, recovery_payload (side-effect journal) |
| `operation_transitions` | legal journal phase pairs, enforced by trigger |
| `completions` | id, agent_id, session_id, runtime_id, claimed outcome, validation artifacts, remaining risks, observed evidence, verified, review state (M8 completion contract) |
| `attention` | id, scope (agent, host, or task), agent_id?, task_id?, session_id?, kind, reason, dedupe_key (unique while open), raise_count, summary, source, raised_at, status_event_seq, acknowledged_at, resolved_at, notice_json? (a `kairos notify` notice, KAI-156) (M20 projection of attention events) |
| `artifacts` | id, project_id, module_id?, origin_task_id?, workspace_id, relative_path, hash, size, retention_class (project-owned since migration 0018; M7) |
| `scoped_data` | scope (user/project/task), target_id, fact line, source, placed_at, byte cost (backing B1); keyed by scope file path and line ordinal, linked to `projects`/`tasks` by ID; derived from disk, which wins (M6 §2.1) |
| `usage_events` | id, revision, ts, source, component, provider, model, task_id, estimated/actual/cached tokens, run_id, scope, component_detail (JSON, variable payload) (backing B6) |
| `status_feedback` | id, ts, agent_id, task_id, session_id, runtime_epoch, verdict, correct, shown arm and view, all arms' views, observation_cursor, note (append-only except fenced `project_purge_guard` during project archive/delete, KAI-340; owned by M10; the user's "status is wrong" labels, AP-D5-6) |
| `status_samples` | id, ts, agent_id, each arm's (state, source, activity, stale, corroboration) tuple (append-only except fenced `project_purge_guard` during project archive/delete, KAI-340; owned by M10; shadow status arms, AP-D5-6) |
| `status_expiry_estimates` | provider, source, p95_s, sample_count, computed_at (daily p95 per source, computed by M10, AP-D5-6) |
| `reports` | id, kind, params, artifact_ref, run state (backing R1-R4) |
| `devices` | paired remote devices: public key, role, allowed projects, capability ceiling, revocation (backing B5) |
| `schema_migrations` | version, checksum, applied_at |

  Typed columns and foreign keys carry ownership and lifecycle invariants; JSON holds only variable payloads. An opaque `state_json` blob per project is explicitly rejected.
- **Durability:** WAL, `synchronous=FULL`, `foreign_keys=ON`, finite busy timeout, `fullfsync=ON` on macOS (SQLite defaults it off there), short transactions, startup assertion of effective settings. The live database stays off network shares and cloud-sync folders. Heartbeats and repetitive metrics coalesce under a documented freshness policy so FULL stays affordable.
- **Backup:** the live `kairos.db` is the one copy on each device (the maintainer, 2026-12-18, KAI-317). With the `backups.enabled` setting on (default off), one daily copy from SQLite's online backup API stays beside it. A copy taken before a migration is deleted once the migration passes its checks. Artifact hash manifest included. Restore runs with writers fenced, then `integrity_check` and `foreign_key_check`. The standing cautionary figure: Focus Queue accumulated 238 install backups using 8.9 GB against 79 MB of tasks; retention discipline is a requirement, not a nicety.
- **Migrations:** the service owns forward-only numbered migrations, run under the singleton lock after a backup. Legacy Focus Queue import is a separate, explicit, fenced tool rehearsed on copies, never a second authority (clean-break adoption, plan.md Git row decision A).
- **Failure behavior:** fault injection between mutation, event, receipt, and external-operation phases must show no acknowledged state loss and no broken foreign keys. Corrupted cache DBs are discarded and rebuilt; a corrupted state DB recovers from backup plus journal with the original preserved for diagnostics.
- **MVP item:** B10.

#### M6 — Context and scoped data storage

- **Purpose:** the "central context files" (B2) and "live proactive data storage" (B1) of the MVP. This module evolves two proven Focus Queue mechanisms: the per-task context folder (`plan.md`, `data.md`, `agent-log.md`, `context.json`, `evidence/`) and scoped data placement (`data ensure` / `data place` with user/project/task scopes).
- **Owns:** the on-disk context file layout, scoped fact validation and placement, placement budgets, and the projection of those files into the index and into agent launch context.
- **Layout (per user, under the Kairos support directory):**

```text
user/data.md                       # durable user-scope facts; also the All project's data.md (KAI-187)
projects/<project-id>/plan.md      # project plan (mirrors repo when managed)
projects/<project-id>/prd.md       # product requirements
projects/<project-id>/data.md      # project-scope facts
projects/<project-id>/dashboard.json  # queue state projection
tasks/<TASK-ID>/plan.md            # What/Why/How, success criteria, progress
tasks/<TASK-ID>/data.md            # durable task facts (one-two sentences each)
tasks/<TASK-ID>/agent-log.md       # append-only decisions and evidence
tasks/<TASK-ID>/context.json       # machine-readable task context
tasks/<TASK-ID>/evidence/          # files meant for the user
tasks/<TASK-ID>/canvas/            # UI prototype sessions (M19)
```

- **Central context files (B2):** authored Markdown stays authoritative on disk. The database indexes content and records path + hash; it never rewrites authored files. Disk wins on conflict for authored files; a missing file shows as missing while its row survives; an immutable artifact with the wrong hash is flagged, not silently re-recorded. Rescans run on startup, reconnect, and suspected watcher gaps (watchers are invalidation hints, not authority). *Open question carried from the baseline: whether the database should instead be the source of truth for generated (non-authored) context files. Owner: M6 module document; gate: reconciliation drill results.*
- **Live proactive data storage (B1):** a capture pipeline (P4) that places durable facts into user/project/task scopes during agent operation.
  - Toggle-able via one setting; **default on** (deliberately flipped from Focus Queue, where prompt capture ships off by default).
  - Native prompt capture (KAI-088 decision D1 (the maintainer, 2026-11-24)): the Kairos-owned hook forwards the user's own typed prompt, never the assembled prompt the agent receives. Kairos stores it in M5 `user_prompts` (61,440 UTF-8 bytes max, truncation flagged, retention class task) under its own setting `capture.store_user_prompts`, default on. The same text feeds P4 as a user-origin capture item. KAI-148 extends native capture to the version-qualified, daemon-owned Copilot journal reader when compliant hook transport is unavailable: exact provider UUID/runtime/header/path binding and top-level displayed human-event filtering are required; agent report tokens cannot invoke this route. The local journal retains the native provider’s same-user filesystem trust boundary (M6 capture-source amendment). Cross-source capture applies the same UTF-8 byte cap before deduplication, keeping one bounded copy.
  - Fact contract, inherited from the proven Focus Queue rules: one or two short sentences, one line, ≤ 200 characters; dedup by exact line; byte budgets per scope file (provisional: user 2,000 B, project 3,000 B, task 2,000 B); atomic writes under M1's SQLite-based cross-process lock; `0600` permissions; symlink and path-traversal rejection.
  - Token budget: the average scoped context injected per agent launch must stay under X tokens across all scopes combined (provisional X = 800, ~3,200 chars at chars/4; user-tunable; re-baselined by the analytics harness from real placements). A per-launch hard cap H (default X - 1) bounds every launch; X and H are ordinary config values, not ratified gates. A deterministic selection order chooses whole facts; facts left out stay on disk and the launch block names them. See the M6 module document.
  - Accuracy gate: ≥ 97% correct placement on a labeled fixture corpus, where "correct" means right scope, right target ID, dedup preserved, and zero authored-content disturbance.
  - Write discipline for agents, inherited from Focus Queue: durable task facts and deferred requirements go to `data.md`; current work stays in `plan.md`; research, test results, and evidence go to `agent-log.md`.
- **Failure behavior:** placement validates the destination before writing and fails loudly on unknown scope/target; analytics and capture never block an agent launch.
- **MVP items:** B1, B2.

#### M7 — Agent resource library (Context, Evidence, Links)

- **Purpose:** the durable, portable memory of what agents produced and consumed: context documents, evidence files, and links. Resources belong to projects, and optionally to one of a project's modules, because tasks are ephemeral and projects are not; each records the task that committed it as provenance (the maintainer, 2026-12-02, KAI-115).
- **Owns:** the content-addressed artifact store, retention classes, export bundles (per task view, module, or project), and link records.
- **Design, evolved from Focus Queue's durable library:**
  - Immutable blobs addressed by SHA-256 (`artifacts/sha256/<prefix>/<digest>`), with database manifests recording digest, media type, sizes, producer, workspace, project, module, origin task, retention class, and redaction state. Writes are temp file + fsync + atomic rename before the manifest commits.
  - Links are first-class records (URL or file, label, type) owned by a project or module like artifacts; the task's `data.md` leads the evidence list even when no links are recorded.
  - A task draws its resources rather than owning them: its view is the project-wide resources, its linked module's (the development process's task link), that module's design file, and what it committed. A write with a task lands in the task's module by default (M7 module doc section 4.3).
  - Architecture context cards port forward: authored compact cards with SHA-256 source baselines, a deterministic generated index, staleness states (`source-current` / `stale` / `unverified`), and fixed budgets. Indexing reads only references explicitly listed in authored cards and never copies source into the index.
  - Retention classes (plan.md Documents row, decision B plus the user's setting): **pinned** (plans, decisions, final evidence; kept until the user deletes them), **task** (screenshots, test output; kept 90 days after task closure), **cache** (logs, build output; 14 days or size cap). Toggle one: keep everything. Toggle two: export old tasks as a verified zip bundle, then delete from disk and database. Cleanup previews first and never touches authored Markdown.
  - Export (decision A): a bundle of a task's view, one module, or a whole project: JSON records + original files + hash manifest. Excludes credentials and terminal scrollback; verified by a seeded canary-secret test. Import validates schema, IDs, relationships, paths, and checksums before accepting; a restored installation gets a fresh device identity.
- **Interfaces:** KSP `library.*` and `context.*` groups; the library viewer panels in the UI.
- **MVP item:** B3.

#### M8 — Task and agent organization

- **Purpose:** the "task-based agent organization" of the MVP: the identity and lifecycle spine everything else hangs from.
- **Identity model (PRD requirement 1, ratified):** projects, tasks, agents, workspaces, provider conversations, and runtime generations each have separate stable identities (UUIDv7 or equivalent time-sortable 128-bit). Human names are labels; paths are never primary keys; PID alone is never proof of ownership; machine/runtime identity is stored with paths.
- **Organization model:** an agent is launched under exactly one task. A task owns its agents, sessions, workspaces, artifacts, token records, and reports. The sidebar tracker (M16) and every report (M11) are projections of this spine.
- **Task matching (the maintainer, 2026-12-11, KAI-152):** before placement creates a task for a launch that no resumed session, explicit task, or prompt task key places, kairosd may ask a small model whether the prompt belongs to an open task of the same project, and join it (placement reason `matched-task`). Settings › Task placement agent › Task matching chooses the strategy (`placement.strategy`): One pick (`strict`, the default since 2026-12-16: one call names one task or none), Off (placement as before), Balanced (three parallel answers label up to three shortlisted tasks `same`, `feature`, or `related`; two `same` votes join), Group by feature (`same` or `feature` votes join), and Group by development module (Group by feature plus the project's Process modules and each task's step and module). Each strategy's prompt and rule (front matter: samples, joining relations, votes) is a file in the All project's folder, `user/task-matching/<id>.md`, editable in Review; a BM25 keyword ranking shortlists 10 open tasks. One slider, `placement.match_confidence` (default 0.6, the maintainer 2026-12-16), is the confidence every strategy needs to join; from 0.3 up to it, New Task asks whether to add the agent to the likely task. A Codex answer never joins on its own, only asks (at 0.6 it put 11 of 42 new launches in an unrelated task). Matching only joins a task that is still open in that project, never blocks a launch (any failure creates the task), and logs each decision without the prompt to `<support>/placement-matches.jsonl` for later accuracy measurement. **Provider fallback (the maintainer, 2026-12-16, KAI-152; extended 2026-12-17, KAI-301):** every one-shot core-agent call (matching, naming, live status, data extraction, the development steward, task cleaner) and QChat / Orchestrator watcher turn goes to the next provider in Settings › Provider order (`models.provider_order`, default Claude, Codex, Copilot; accepts Claude, Codex, Copilot, Antigravity, Kimi) when the active provider cannot answer (usage/rate limit, exit-0 quota refusal, error, or missing binary); a provider that refused rests five minutes in shared `ProviderCooldowns`. Tool-free core agents filter `models.provider_order` to core providers (`claude`, `codex`, `copilot`). Contract generation does not fall back. This is a trial of several strategies; the maintainer picks one and the rest may be removed. Analysis and replay measurements: [task matching analysis](task-matching-analysis.md); rule: [M8](modules/m8-task-agent.md) section 3.6 step 2a.
- **Task cleaner (the maintainer, 2026-12-17, KAI-295):** Settings › Harness Configs › Task cleaner has a Clean up tasks button. One tool-free model call per project (`cleaner.provider`, `cleaner.model`, `cleaner.effort`; default Claude Sonnet 5.5 at medium) reads the open tasks with their dates, agents, last log lines, and the main branch's commits that name them. kairosd archives the clearly finished or irrelevant ones through `task.update` (status unchanged, undoable) and lists at most 10 doubtful ones per project with Archive, Complete (status resolved, as the queue's own Complete) and Keep. The card is the first in the tab; a task's key and title in its report show the task in the sidebar (the maintainer, 2026-12-18). kairosd, not the model, leaves out pinned tasks, tasks with a pending schedule, tasks changed in the last hour, and kept tasks that have not changed; a task with a running agent is only asked about. It never runs on its own. The last report is `<support>/task-cleaner.json` (M4 `cleaner.run`, `cleaner.report`, `cleaner.decide`).
- **App-scope project "All" (the maintainer, 2026-12-11, KAI-187):** every install has one built-in project, All, created by migration 0023 with the fixed ID `00000000-0000-7000-8000-000000000000` (`APP_PROJECT_ID`, `settings_scope = 'app'`, prefix `ALL` unless taken). Its ID sorts first, so every project menu lists it first. Choosing All in the queue shows every project's open tasks and agents live (`task.list` without `project_id`), each card named with its project and sorted by Priority by default. Schedule shows every project's jobs, and Prototype lists every canvas. All also holds tasks that belong to no other project: placement's former auto-created `Other` inbox is All. All has no development process (Process is off), no project folder files, and no Add repository item in its menu; a launch there works in All's own workspace folder with no worktree, as in any project without a repository (KAI-327). Its data.md is the user scope, `user/data.md` (M6): project scope with All's ID reads and writes that file.
- **Project archive and deletion (the maintainer, 2026-12-21, KAI-340):** Settings › General › Projects supports archiving and permanently deleting any project except All (`APP_PROJECT_ID`). Both actions show a read-only preview (`project.lifecycle.preview`) and, after confirmation, automatically stop running agents and cancel pending schedules. **Archive** writes a checksum-verified compressed bundle per project under `<support>/archive/projects/<id>/` (serialized DB rows, `projects/<id>/` excluding non-empty `workspace/`, `tasks/<KEY>/`, exclusive artifact blobs, `recordings/<session_id>/`, placements, and scoped reports), purges active DB rows and hot folders (keeping only a lightweight stub in `projects` with `state = 'archived'`), releases `task_prefix` (`NULL`, storing `former_task_prefix` for collision checks on restore), and keeps `<support>/vault/<id>.vault.json` encrypted in place (never bundled). **Delete** permanently removes project DB rows, external app files, archive bundles, and the project's vault file (using a transaction-scoped `project_purge_guard` so `usage_events`, `status_feedback`, and `status_samples` purge safely while staying append-only at all other times). Neither action ever deletes GitHub repos, local clones, linked worktrees, user-chosen project folders, or a non-empty fallback `<support>/projects/<id>/workspace/` (preserved with warning and path/Reveal). Design: `project-archive-and-deletion-plan.md` in the project folder.
- **Agent lifecycle stages (canonical, user-specified):** the Agent Output Contract (`Docs/output-design/agent-output-contract.md` in the Focus Queue repository) defines the agent/task lifecycle as `backlog → idea → planning → implementation → testing → refinement → deployment → qa → deployed-verification`. Kairos adopts these nine stages verbatim as the agent lifecycle. Two contract rules are load-bearing: a stage is derived from artifacts that exist (spec, plan, diff, test results), never from what an agent intends to do; and stage maps to task status as `backlog` (default), `idea…deployment` → `in-progress`, `qa` and `deployed-verification` → `qa`. A task closes as `resolved` or `cancelled`, which no stage report sets. Closing keeps every record; from outline 5.1 it also starts the P9 cleanup preview. Every agent report carries its stage badge, and the sidebar tracker (M16) renders these stages.
- **Runtime session states (subordinate, process-level):** adapter observations use `created → starting → running → waiting_input | waiting_approval | blocked → completed | failed | cancelled | sleeping`. `sleeping` means no live process and no completion, failure, or cancellation evidence: outcome unknown, resumable. A resumed generation gets no prompt, so it starts at `waiting_input` once its process runs (KAI-159; M8 section 6.2 row 4). A resume that cannot start goes back to `sleeping`; a launch failure is `failed` only when the agent never started (the maintainer, 2026-12-16, KAI-233; M8 section 6.2 row 5). These describe process supervision only: they feed attention (P11) and completion evidence, and never relabel the canonical lifecycle stage above. Unknown adapter states stay visible as metadata mapped to the closest runtime state, never discarded.
- **Provider adapters (user decision: Codex first):**
  - v1 ships **one full adapter: Codex**. The adapter interface and capability manifest are designed so Claude Code, Kimi, and others (Grok, Copilot, Gemini) add quickly and cheaply; the **generic PTY adapter** covers any CLI in the meantime with coarse status. A full Kimi adapter likely follows via `kimi acp` (not tested).
  - **Copilot native provider (KAI-148, the maintainer 2026-12-07):** add local GitHub Copilot CLI integration across managed worktrees, scoped contracts/context, exact resume, transcript-derived status/capture, scheduling, accounts, model choices, internal agents, QChat and usage. Preserve the existing hook/report credential separation and permission defaults. Runtime support is version-qualified; native configured-default resume retains saved permissions. This adds no cloud coding-job backend. The [integration plan and evidence](evidence/copilot-native-integration-plan.md) and [reusable provider playbook](provider-integration-playbook.md) track acceptance, corrections and installed provenance.
  - **Gemini native provider (KAI-218, the maintainer 2026-12-14):** integrate both Google CLIs, Gemini CLI first, then Antigravity CLI (`agy`), which serves the consumer plans (free, AI Pro, Ultra) that Gemini CLI dropped on 2026-06-18. Gemini CLI 0.73.0 on macOS covers:
    - managed worktrees and an exact `--session-id`/`-r` identity
    - context and signed contracts in a Kairos-owned `GEMINI.md`, outside the worktree, through `--include-directories`, trusted per run without writing the user's settings
    - transcript-derived status and prompt capture
    - the four permission modes, scheduling, idle exit and restart
    - sign-in presence, model choices and analytics

    Kairos core agents, QChat and a Gemini usage-limits source wait for a follow-up; the meter slot goes to the Antigravity reader. Gemini CLI is qualified against a local API stub, because the maintainer's consumer account can't use it. The [integration plan and evidence](evidence/gemini-native-integration-plan.md) tracks acceptance.
  - **Antigravity native provider (KAI-218, the maintainer 2026-12-15):** Antigravity CLI 1.5.30 to 1.6.0 (`agy`; 1.6.0 since KAI-305) takes Gemini CLI's place in the walkthrough and the launch sheets. Gemini CLI stays a provider for the CLI, schedules, running agents and Code Assist, Vertex AI or API-key users. It covers:
    - sign-in and first-run setup in a window opened from the walkthrough; Kairos never answers the setup's terms or data-use questions
    - context and signed contracts in Kairos-owned `AGENTS.md` folders outside the worktree, added with `--add-dir` and trusted for that run only through `--settings`
    - status from a per-run status line command that reports through the shared hook client, plus the conversation's transcript, which supplies turn ends, questions and prompt capture
    - exact resume with `--conversation`, five permission modes, scheduling, idle exit, restart, permission-prompt approvals, model choices and analytics

    It is qualified against a local API stub until the maintainer signs in. KAI-203 reads its usage limits. Core agents and QChat wait for KAI-222. The [Antigravity plan and evidence](evidence/antigravity-native-integration-plan.md) tracks acceptance.
  - Runtime capability manifest per provider, version, and OS tracks launch, identity, status source, resume, approvals, and sandbox. Unknown stays unknown. Known entries to encode: Claude Code has no sandbox on native Windows; Codex hooks are trust-reviewed (§9): off by default until KAI-026's live tests E1-E4 pass; Kimi reportedly needs Git Bash on Windows.
  - **Agent permission defaults (KAI-139, KAI-147, the maintainer 2026-12-04):** Settings and launch sheets use provider-specific choices: Claude's six permission modes; Codex's sandboxed on-request/never and Full access; Kimi's configured default, Ask When Needed, and Never Ask. The shared catalog validates each provider's values for immediate and scheduled launches, and only reviewed manifest facts supply flags. [Kairos sandboxing](kairos-sandboxing.md) is presented separately as planned/unavailable; actual OS enforcement remains post-MVP under B7/M9. Kimi 2.9.x has a separate launch-permission and source-verified wire entry. Existing saved values retain their behavior. The status follow-up enables a newly verified read-only Kimi transcript source at coordinator adoption using the exact recorded version, without changing the persisted launch or process. Explicit resumed logs require a matching recorded target and durable binding; prior-runtime events remain excluded. [M8 section 3.5](modules/m8-task-agent.md) and [verification evidence](evidence/kai-139-provider-permissions.md).
- **Status truthfulness (decision B):** source-ranked observations with expiry — hook > transcript > process > heuristic — each source setting its own expiry. A provider's structured event stream (for example Codex app-server v2 `thread/status/changed`) may rank above hooks for that provider, if its capability manifest entry marks the stream verified for the provider version and OS. Hook observations are corroborated, never sole proof of completion. For a provider whose hooks report no user interrupt (Claude Code), a newer transcript turn end supersedes the hook's differing observation (M8 section 8.2, the Claude Esc rule; the maintainer via KAI-105, 2026-11-30). These rules are the control arm; alternatives are evaluated against them in analytics (the maintainer, 2026-11-15). A live process alone shows "running, activity unknown." Completion requires explicit evidence, never an exit code or terminal text. Every status in the UI shows its source and age.
- **Completion contract (from the ECC design, adopted):** a completion record separates `claimed_outcome`, `observed_diff`, `validation_artifacts`, `remaining_risks`, `head_oid` + dirty hash, `policy_findings`, and `review_state`. A polished final message is not verified work; F2 notifications key off this distinction.
- **Provider conversation identity:** retained as metadata in SQLite; the provider keeps its own conversation store. Resume is explicit and starts a new runtime generation with the same task and agent IDs; Kairos never scans transcripts or runs provider history commands to fake continuity (Focus Queue's managed-session recall contract ports forward unchanged).
- **Development process (KAI-110; the maintainer, 2026-12-02):** Focus Queue's per-project process, ported. `development.json` in the project folder (`<support>/projects/<project_id>/`, beside `plan.md`) holds the phases and steps, modules, task links and dependencies, the steward's last run, the agent contract sign-offs, and the planning-guidelines choice; `enabled` is the feature flag, and kairosd is its only writer. The steward is an event-driven model pass that links new tasks and project files to steps; status changes reconcile without a model. Agent contracts (`agent-contract.md`, `orchestration.md`) reach agents only once the owner signs them off. The project map is built from files on disk, with no model. The 5-step new-project wizard (Project, Repository, Purpose, Documents, Review) can turn the process on. Creating a GitHub repository is chosen on the Project step and creates its folder, `<parent>/<repository name>`, so that choice hides Create new folder and skips the Repository step (KAI-194; the maintainer, 2026-12-11). A launch brief gets one line for the task's phase and linked step, plus a guideline pointer for a Planning step when guidelines are on. KSP: the Development group (M4 above). The Process view opens from a toolbar button beside the mode switcher, no longer a queue-rail tab (the maintainer, e4aa2019). The explicit Focus Queue import is the §8 "FQ adoption" row. Code: `packages/domain/src/development/`, `services/kairosd/src/development/`.
- **Kairos CLI in the contracts, optional structured output (KAI-255; the maintainer, 2026-12-16):** every generated contract file ends with a `## Kairos CLI` section, which kairosd writes from the same source as the launch brief's CLI lines, not the generator's model. The section carries a digest of what kairosd wrote: while it still matches, launches use the running build's lines, so an old contract never teaches old commands; once the owner edits and signs it, launches of that role carry the owner's lines instead. The setting `output.structured` (default off) adds a fixed report format to every launch context; a resumed Codex agent keeps the context it launched with.
- **Built-in prompt reader (KAI-142):** Settings › Harness Configs lists build-owned Kairos prompts below the selected project's Agent contracts. Active instructions share source exports with the runtime; the reader is read-only, needs no project selection or model call, and uses placeholders for runtime context. Focus Queue-only workflows are listed with their current Kairos availability. Concept instructions describe Kairos's verbatim recorder. Planning guidelines and contract generation use Kairos-owned sources; contract edits and sign-off stay scoped to the selected Kairos project.
- **Scheduled agent actions (KAI-128; the maintainer, 2026-12-03):** Focus Queue's scheduling, ported. kairosd keeps schedules in `kairos.db` and fires them on its own clock, with no app open. There are two kinds:
  - A **launch** starts a new agent on a task at a set time, once or every interval. A repeat stays on its anchored times, so a missed night fires once, not as a burst. It goes through the `session.create` pipeline with a command ID recorded first, so a crash replays the launch instead of starting a second agent.
  - A **resume** sends one prompt to one existing agent's exact live session: the pinned session, runtime epoch, provider session, and workspace. It is claimed before any side effect and never retried. It is never sent after its latest delivery time, and it never falls back to a launch or a reopen.
  - **Prompt delivery (KAI-128 lane 5):** kairosd types a resume's prompt, and a Kimi launch's first prompt, into the live session itself. It waits for the agent to be ready for input (Claude and Codex: the session's `waiting_input` state; Kimi: its input box on screen, as Focus Queue does, and for a resume never while a dialog is open), re-checks the target right before the first byte, and writes only under an audited writer-lease takeover with its own holder (`kairosd-schedule:<id>`), then releases the lease. The prompt goes as a bracketed paste and then Enter, through the session's own input stream. A delivery that may have written a byte and then failed is never retried. Claude and Codex launches still take their prompt in the launch arguments (M8 section 3.7).
  - **Launch options, windows, and commands (KAI-156 lane A):** a launch stores the provider options `kairos session create` sends (arguments, role, Codex home) plus a permission mode, and passes them unchanged when it fires. A launch may have a window: fired after its end, it is skipped, or a one-shot moves to the same local time the next day. A **command** schedule (a launch with provider `generic`) runs a command as a session on the task with no agent; its run records the exit code and output tail. Migration `0021-schedule-windows-commands`; M8 section 3.7.
  - Run history is kept for two days.
  - **Clients:**
    - The `kairos schedule add|list|cancel|retime` CLI, which one line in every agent's launch context teaches.
    - The Schedule page: Focus Queue's timeline of launches, resumes, and report schedules, drag to retime. A Builds lane on top shows this Mac's heavy jobs and a queued drain: who runs each, why, and rough start and finish times (the maintainer, 2026-12-16, KAI-246). It opens from the queue rail, the project header's "N scheduled" link, the Process board, and the command palette.
    - New Task's Start and Repeat fields.
    - The phone's Schedule list.
  - KSP: the Schedules group (M4 above). Design: [M8](modules/m8-task-agent.md) section 3.7. Code: `services/kairosd/src/schedule/`, `packages/domain/src/schedule/`.
- **MVP items:** B4, B6 (input), F2 (input).

#### M9 — Workspace and Git service

- **Purpose:** the "isolated sessions, branches per agent session" of the MVP, and all safe repository mutation.
- **Owns:** worktree lifecycle, branch naming, cleanup, and the Git operation kinds on the shared journal.
- **Functionality:**
  - Every agent receives its own git worktree and branch under an **immutable assignment**, shared by its sessions and runtime generations: the path recorded at creation never changes; refreshing metadata targets the same path; a different checkout means a new assignment. One task maps to at most one linked worktree per agent (ECC ADR-007 invariant, adapted). The primary user checkout is represented but never automatically removed or rewritten.
  - **Worktrees need a repository (the maintainer, 2026-12-21, KAI-327):** in a project without a Git repository a new agent works directly in the project's folder, with no worktree, on a `folder` workspace row (migration 0032) that Kairos never provisions, cleans up, or runs Git in. New Task and New Agent have an Own worktree toggle in the Custom and Maximal styles, on by default exactly when the project has a repository; the CLI has `--worktree`, `--no-worktree`, and `--folder`. Turned on without a repository, the worktree comes from a private scratch repository (M8 section 3.5b, M9 section 3.3).
  - Managed layout (Focus Queue convention): `<repo>/.worktrees/<task-slug>/agents/<agent-id>/` on branch `focus-queue/<task>-<agent-id>`; Kairos keeps this shape under its own branch prefix.
  - Git mutations go through the Git CLI with structured arguments and NUL-delimited porcelain parsing, preserving user configuration, hooks, credential helpers, filters, LFS, and submodules (ECC ADR-006).
  - Operation journal for every multi-system action: record intent, act, record result, reconcile on restart. Steps are idempotent; recovery chooses resume, compensate, preserve-for-salvage, or require-human. It never guesses destructive cleanup.
  - Cleanup contract (decision A, ported from Focus Queue plus a preview step): `cleanup.preview` before `cleanup.execute`; archive unmerged work under `refs/kairos/archive/`, the Kairos counterpart of Focus Queue's `refs/focus-queue/archive/`; when a task is resolved, cancelled or archived, remove its worktrees at once, with uncommitted changes going to the Mac Trash, and restore unintegrated work when it goes back to the queue (the maintainer, 2026-12-18, KAI-317; M9 section 6.4); delete only merged branches; refuse the primary checkout. The preview exists because Focus Queue's own repos accumulated 26 task folders of pile-up.
- **Sandbox boundary statement:** worktrees isolate source changes, not dependencies, ports, networks, or credentials. OS-level sandboxing of agent sessions is post-MVP and will be stated per platform when it lands. No document may claim worktrees confine arbitrary agent commands.
- **MVP item:** B7; pipeline P9.

#### M10 — Analytics and token usage

- **Purpose:** the "token usage analytics" of the MVP (B6) and the data engine behind reports R1-R4.
- **Owns:** the append-only usage event stream, transcript-derived usage, aggregates, and the benchmark result store.
- **Design, ported from two proven Focus Queue mechanisms:**
  - **Prompt-side events** (from `PromptUsageMetrics`): append-only records with id, timestamp, source, component, provider, model, task_id, characters, estimated input tokens (chars/4), provider-reported actual input/output/total/cached tokens, run_id, and scope. Prompt contents never enter analytics. Late corrections append a new record with the same id; the latest revision wins. Analytics writes are fire-and-forget safe: they must never prevent an agent launch or model request. Claude reports cache reads/writes outside `input_tokens`, so reported input is input + cached for Claude; Codex and Kimi already count cached tokens as input.
  - **Transcript-side usage** (from `AgentTranscriptUsage`): reads the provider's own local transcripts (Claude `~/.claude/projects/<project>/<session>.jsonl` plus subagent files; Codex session files) to compute turns, first-context tokens, peak context, context window, and a token breakdown (uncached input, cache read, cache write, output) bucketed per local calendar day. It never calls a model.
  - Kairos moves both into `usage_events` in SQLite (one writer, queryable aggregates), keeping the same correction semantics and Claude/Codex accounting rules.
- **Aggregates:** per-task, per-project, per-provider, per-model, per-day, per-source, per-component; estimated vs reported clearly labeled; context-overhead metrics for Kairos itself (scoped-data injection cost, system prompt additions) so the product's own token footprint is a first-class benchmark (R1).
- **Per-agent transcript usage (KAI-127, 2026-12-03):** `usage.sessions` answers each agent's transcript usage (whole-session totals, per-day breakdown, context sizes) for the desktop's Token analytics page, a port of Focus Queue's. Read-only and additive: no migration, scanned off the critical path with a per-file cache ([M10](modules/m10-analytics.md) section 13.2). Recorded here as the departure the orchestrator logged: "Add read-only usage.sessions and source/component grouping (M10)".
- **MVP items:** B6, R1.

#### M11 — Reports

- **Purpose:** the four report lines of the MVP (R1-R4), as an owned subsystem rather than ad-hoc queries.
- **Owns:** report definitions, the run lifecycle (`running | completed | failed | interrupted`, ported from Focus Queue's daily-report history), unread tracking, and report artifacts in the library.
- **Report kinds:**
  - **Token usage benchmarks (R1):** per-fixture estimated vs provider-reported token costs; Kairos per-launch context overhead; cache hit rates; B1's X-token average tracked over time.
  - **Performance benchmarks (R2):** the section 7 budget table as an executable suite, emitting machine-readable results with commit, platform, hardware, power mode, fixture digest, and variance. CI flags regressions; dedicated machines gate releases.
  - **User reports (R3):** human-readable summaries per task/project/day — agent activity, completions with their evidence status, attention events, and token spend. The Focus Queue daily-report worker pattern (run receipts, history, unread flags) ports forward.
  - **Latency report (R4):** p50/p95/p99 histograms for input-to-visible-echo, committed-event-to-client-display, reconnect-to-usable, and snapshot install, each with workload size (1/10/30 sessions), hardware, and method attached.
- **Rules:** generation is cancelable and runs at P3 priority; a report never blocks interactive work; every report records its inputs and provenance so claims stay distinguishable from verified outcomes (PRD review workflow).
- **MVP items:** R1, R2, R3, R4; pipeline P6.

#### M12 — Remote access (Tailscale integration)

- **Purpose:** the "Tailscale integration" of the MVP: reach a running Kairos coordinator from another device on the operator's tailnet (including a phone later), without exposing a raw shell or an unauthenticated API.
- **Owns:** the optional remote endpoint, device pairing, and per-workspace remote authorization.
- **Design (ADR-015 applied):**
  - Tailscale (or plain SSH tunneling) is a **transport**, never an identity or authorization system. Tailnet membership alone cannot mutate anything.
  - The remote listener is **off by default**. Enabling it starts a gateway (HTTP plus WebSocket) on `127.0.0.1` only and publishes it with a supervised **foreground** `tailscale serve --https=8443` session, so Tailscale owns TLS and certificates and the route disappears when `kairosd` exits. Kairos never runs `serve reset` and never touches another app's route. An SSH tunnel can reach the same loopback port; a direct tailnet-IP bind with TLS and per-connection WhoIs is designed-for (KAI-094 decision D1, option B rejected).
  - **Gateway filters:** `Host` must equal the Mac's `<dns-name>:<port>`; `Tailscale-User-Login` must equal the logged-in owner unless the user allows other tailnet users; `Origin` must match on writes and WebSocket upgrades. Identity headers are a filter, not a login: any same-user local process could forge them, which adds no trust beyond `ksp.token` (§2.2).
  - **Pairing:** the desktop or CLI opens a single-use offer (40-bit code, 10 minutes, 5 wrong tries burn it) shown as a QR code whose URL carries the code in the fragment. The device generates a non-extractable P-256 key and registers its public key. Every connection signs a 60-second challenge for a 30-second single-use WebSocket ticket; no bearer secret persists. `devices` stores the public key, label, Tailscale login, access level, project scope, created/last-seen, and revocation; devices unused for 30 days expire.
  - **Access levels:** `observe` (read), `respond` (plus `attention.set` acknowledge and `status.feedback`), `operate` (plus terminal input under a writer lease and session create, resume, terminate, and `task.update`). **New pairings default to `operate`** in the desktop's Pair a device window and `kairos remote pair` (the maintainer, 2026-12-07, KAI-159; was `respond`); the lower levels stay selectable. **Settings (KAI-159, widened by KAI-161):** `settings.get` is remote `observe` and `settings.update` is remote `operate`, both for every setting. Settings are host-wide, so project scope does not apply. **A phone's own settings (the maintainer, 2026-12-18, KAI-306):** Settings on the desktop opens on this Mac, and a menu at its top chooses a paired phone, another Mac, or a cluster node instead. `kairosd` keeps a record of each phone's own settings (a closed list: terminal line breaks, text size, renderer, and its look while Separate theme is on). The phone reports them; a change made on the Mac waits in the record until the phone applies it, at once or on its next connection, and the later change wins per setting. Another Mac's settings are read and saved on that Mac over the peer link (M12 section 14, M21 section 8). Each KSP registry row carries `remote_access`; repository, cleanup, workspace, data, and device or remote administration are never remote. Project scope filters every result and event; out-of-scope IDs answer `E_NOT_FOUND`.
  - **Onboarding:** an ordered checklist (Tailscale installed, running, logged in, online, MagicDNS, HTTPS certificates, untagged node, port free, Funnel off, gateway listening, route published, route reachable), each failure with one exact fix. The switch shows saved intent, never live health. A one-time notice warns that HTTPS certificates publish the tailnet name in Certificate Transparency logs. An optional keep-awake setting holds `caffeinate -i` while remote access is on.
  - **Remote handshake:** gateway filters and device ticket → KSP `hello` with role `remote` and the ticket as `token` → exchange versions/capabilities → verify coordinator compatibility → negotiate compression, stream limits, terminal capabilities, and client role → return only authorized project/workspace summaries → start state streams from a snapshot cursor.
  - **Remote capability set (v1):** inspect projects/tasks/agents/sessions; read diffs, evidence, logs, and terminal snapshots; answer approvals; message agents; attach to a terminal with a short writer lease; receive notifications. High-risk actions (secret grants, destructive cleanup) can be policy-restricted to desktop.
  - Focus Queue precedent preserved: remote recall never claims a live process from synchronized metadata alone; attachment goes through the enrolled online host; host reboot or PTY host death ends the runtime honestly.
- **In MVP:** the native iOS app (the KAI-097 Tauri shell) is the phone client: it runs the mobile screens on live gateway data, and the desktop pairing QR opens it through a `kairos://pair?gateway=<https origin>#c=<code>` deep link (`tauri-plugin-deep-link`, phone targets only; the maintainer, 2026-11-30, KAI-094). The gateway accepts the app webview's origin `tauri://localhost` (an exact allowlist, with CORS on `/api/*`), and every signature covers the gateway origin, not the page origin. The PWA (`apps/remote-web`), served by the gateway, stays as the Safari fallback and shares the client code (KAI-094 decision D1).
- **Out of MVP but designed-for:** native mobile companion client (built from the Tauri 2 iOS and Android targets of the desktop app, reusing the web UI and the PWA's bridge; the maintainer, 2026-11-23, KAI-073), Web Push for attention, a structured approval-answer operation, hosted relay (encrypted session relay without repository custody).
- **MVP item:** B5; pipeline P12.

#### M21 — Multi-host sync

- **Purpose:** keep every Mac the user owns in step: the same projects, tasks, and task documents on each, with changes on any Mac reaching the others, and one screen that shows which projects are on which device and whether each copy is current. Module document: [M21](modules/m21-multi-host-sync.md).
- **Owns:** host identity (`host_id` and a P-256 host key in the Keychain), the peer set (`peer_hosts`), the change log (`sync_changes`, `sync_field_clocks`, `sync_vectors`), the file manifest (`sync_files`), the read-only mirrors of other hosts' owned records (`peer_*` tables), and the Devices and sync screen.
- **Design (the maintainer, 2026-12-11, KAI-193):**
  - **Peer sync over Tailscale (D1).** Each Mac keeps its own `kairos.db` (B10 unchanged) and a change log captured by SQLite triggers in the same transaction as each change. Peers exchange logs over the M12 gateway under a new KSP role `peer`, pulling by version vector, so any Mac relays changes it holds from a third. No cloud service and no new direct dependency.
  - **Data classes.** Shared records (projects, tasks, library links, artifact manifests) merge per field by hybrid logical clock (HLC), and the later write wins. Shared files (project folders, task folders, the user scope) move as content-addressed blobs: appended text merges, and any other concurrent edit keeps both versions as a conflict copy and raises attention. Owned records (agents, sessions, workspaces, repositories, attention, schedules, reports, usage events) change only on their host and are mirrored into separate `peer_*` tables that local recovery never reads. Telemetry, journals, receipts, devices, and tokens stay local. File indexes (`context_files`, `scoped_data`) are rebuilt on each host.
  - **GitHub finds a new Mac, the user approves once (D2).** A Mac signed in to the same GitHub account (`gh api user`, no token read) under the same Tailscale owner appears on the other Macs as wanting to join. The user approves it on a Mac already in the set after matching a six-digit code computed from both host keys. GitHub never authorizes by itself, so ADR-015 holds. GitHub also clones a project's repositories when the user adds that project to a Mac.
  - **Installing a project.** Every Mac sees the project catalog. **Add to this Mac** clones the repositories (or adopts a clone with the same `origin` URL), takes a snapshot of the project's shared data, and then follows the change log.
  - **Archiving and deleting a project (the maintainer, 2026-12-21, KAI-340).** `projects.state`, `archived_at`, and `deleted_at` are shared fields (local bundle paths/metadata stay local). Archiving syncs across paired hosts: each host stops its own agents/schedules, condenses its own local files/rows into cold storage, and keeps its own vault encrypted. Permanent deletion is **local-only by default** (marks a local ignore entry so the project does not reappear without re-adding from Devices, emitting no delete tombstone); the optional **Delete everywhere** mode writes a synced `state = 'deleted'` tombstone (delete wins over concurrent edits), instructing every peer to stop local agents, purge local data and external app files, and delete its vault file while preserving repos, worktrees, and non-empty fallback workspaces. `sync.project.remove` remains the non-destructive local unsubscribe when another Mac holds a full copy.
  - Live processes stay with their host: another Mac's agents show with a host badge and their last mirrored state, and attach, message, resolve, and launch go to the owner host over the peer connection.
- **Out of scope for now:** non-Mac hosts (Phase P), a store-and-forward relay for Macs that are never awake together, one phone pairing that reaches every Mac.
- **Item:** outline 4.9; criteria M21-C1 to M21-C8.

### Frontend modules

#### M13 — Desktop shell (Tauri)

- **Purpose:** the cross-platform native container: windows, menus, updates, installers, and the security boundary between the system webview and everything else.
- **Owns:** application lifecycle, window management (including the separate compact-queue window), auto-update, packaging, and the Rust core bridge: Tauri commands and channels, the webview's only path to `kairosd`.
- **Shell decision (the maintainer, 2026-11-23, KAI-073):** Tauri 2 replaces Electron 45.2.3.
  - Why now: the Electron shell was 525 lines and the renderer a stub on main, so the switch was cheapest before the workbench (M14 to M20) exists.
  - No lost functionality: the web front end (React, Dockview, CodeMirror 6, xterm.js, HTML previews) carries over unchanged.
  - Mobile: the maintainer requires native iOS and Android integration. Tauri 2 ships iOS and Android targets; Electron has none.
  - Fit and footprint: the Rust core matches the Rust PTY host (M2), and no Chromium ships in the bundle.
  - Accepted cost: the one-engine qualification FOC-079 §2 chose Electron for is lost. Phases 0 to 5 gate on WKWebView; WebView2 and WebKitGTK qualify in Phase P.
  - GPUI stays out of v1: it has no embedded browser engine (M19 canvas and HTML previews would need a second UI stack), no npm editor or terminal ecosystem, and no official mobile support. All domain logic sits behind `kairosd` and KSP, so a GPUI client can still arrive later as a second native client.
  - Electron removal: KAI-084 deleted the Electron code after the port. The Electron SC6 survival rig (the four-pane reattach client) was retired, not ported to Tauri; KAI-062's Tauri UI-kill reconnect harness (`apps/desktop/test/live/m15-uikill-reconnect.mjs`, the section 5.2 "Reconnect after UI kill" row) replaces it, and the rig's November 2026 results stay as history (the maintainer, 2026-12-03).
- **Functionality:**
  - The webview has no Node or OS access. Tauri capabilities (`src-tauri/capabilities/`) grant the workbench window only the Kairos command set; no fs, shell, or http plugin reaches any webview; `tauri.conf.json` sets a strict content security policy; commands check the calling webview label, window label, and origin in Rust, so a preview hosted as a child webview of the workbench window still gets nothing.
  - The Rust core is the only owner of KSP sockets. It relays allowlisted KSP frames to the webview over `tauri::ipc::Channel` streams and rejects every method outside the allowlist. The renderer keeps the TypeScript KSP codec and client (`@kairos/ksp`, made browser-safe in outline 0.7) on a channel transport. One KSP connection per terminal view and the subscribe-then-snapshot load contract are unchanged (module document §9.3).
  - The unprivileged preview surface (M19) is a separate webview, window, or sandboxed frame on its own origin with zero capabilities; it never receives the bridge. Outline 0.7 chose a child webview on its own `preview://localhost` origin (M13 section 9.4, candidate A, qualified against M13-C16 on 2026-11-24; the sandboxed iframe was rejected). It ships gated off behind the off-by-default `preview` cargo feature until Phase 3 (M19) turns it on (the maintainer, 2026-11-24).
  - Tauri bundler packaging: .app and DMG on macOS; per-user NSIS on Windows, deb (preferred; AppImage sandbox failures are common on Ubuntu 24.04) plus AppImage on Linux in Phase P (P.4). Per-user install without admin rights on macOS and Windows. Developer ID signing and notarization land in Phase 5 (outline 5.4), the latest point before any external install (the maintainer, 2026-11-11). Until then builds are ad hoc signed and run only on the development Mac. Windows signing note: Artifact Signing accepts individual developers only in the US and Canada.
  - One version, from the Git tags (the maintainer, 2026-12-21, KAI-290): `scripts/version.mjs` gives every build its version, and no manifest sets one. A `v*` tag builds the deb and the AppImage in `.github/workflows/release.yml` and prepares a draft GitHub pre-release that a person publishes ([M13](modules/m13-desktop-shell.md) section 3).
  - Updates use `tauri-plugin-updater`. The proposed feed is GitHub Releases, which an app can read without a credential since the repository is public; the feed and where its signing key lives are the maintainer's open decision. Its update-signing key is a secret: it lives in the OS credential store or the local CI secret store, never in the repository, logs, or evidence. The Squirrel.Mac refusal of ad hoc updates (KAI-008, 2026-11-11) was Electron-specific. The Tauri updater installs an ad hoc build: KAI-081's drill answered yes on 2026-11-24 (M13 section 13, `conformance/packaging/RUNBOOK.md`); 5.4 repeats it on a Developer ID build.
  - Daemon lifecycle contract (unchanged): the Rust core discovers or starts `kairosd` through `kairos-services` from the staged runtime, but the daemon's lifetime is independent; quitting the app never stops agents. The daemon payload (standalone Node runtime, `kairosd`, `kairos-pty`, `kairos-term`) ships as bundle resources and stages into the versioned per-user folder.
  - The compact queue surface ships as a **separate app window**, not a Dockview popout (popout scope decision A).
  - **More workbench windows (the maintainer, 2026-12-21, KAI-330):** on macOS, File › New Window (⌘N) opens another full workbench in the same app process, on the same `kairosd`. This is not a Dockview popout, so popout scope decision A stands. Labels, per-window state, and limits: M13 section 15.
  - Native OS notifications use `tauri-plugin-notification` (M20).
  - **File drops (the maintainer, 2026-12-08, updated 2026-12-15, KAI-174):** files dragged onto the workbench window go to the New task and New Agent prompts and Queue chat as paths, to terminals as shell-escaped paths (bracketed paste when the program asks), and in Review and Prototype they open rendered, as tabs, and save in place when edited (a dropped HTML page has a Design view on the canvas surface, its scripts paused). Tauri's native drag handler forwards drops from Rust over a `tauri::ipc::Channel`; a drop grants exactly its paths for the app run, and the webview reads and saves only granted paths through `dropped_file_stat`, `dropped_file_read`, and `dropped_file_write`. No fs plugin or asset scope is added and `kairosd` is unchanged (M13 section 9.7).
- **Qualification on macOS (outline 0.7):** xterm.js WebGL and DOM renderers, IME composition, and clipboard on WKWebView; KSP channel throughput under the terminal flood workload; the 0.3 packaging gates and drills re-run on the Tauri build. Each is not verified until 0.7 reports.
- **Packaging gates (PRD-required):** installer under 300 MiB; cold start under 3 s on reference hardware. Measured on Electron in 0.3; re-measured on Tauri in 0.7.
- **Post-MVP mobile:** the same Tauri project builds the iOS and Android targets of the mobile companion (M12), reusing the web UI. Mobile UI is a webview, not SwiftUI or Kotlin views, and some desktop plugins lack mobile versions, so the companion's surface is scoped when it is scheduled.
- **Mobile layout in development (the maintainer, 2026-11-27, KAI-097):** the renderer carries a mobile layout now, so the phone surface grows with the desktop instead of being ported later. `App.tsx` switches to `renderer/mobile/MobileShell.tsx` on narrow touch screens: one screen per viewer behind a bottom tab bar (tasks, agent, files, plans, prototype, review). `renderer/mobile/parity.ts` maps each viewer module to its desktop and mobile files; a test fails when a desktop view has no mobile counterpart, and every desktop viewer change updates its mobile screen in the same commit (developer guide "Mobile parity"). Viewers whose desktop side is unbuilt (M17, M18, M19, review) have draft screens on demo data. **KAI-186 (the maintainer, 2026-12-10):** the phone has five tabs: Tasks, Agent, Review, Plans, Prototype. Files became **Review**: the changed files of the task selected in the task pane (each agent's `file.diff` against its workspace base, live) with a unified diff per file, then the draft file browser. The old Review tab (completion cards) and the Process tab are gone. On the Agent tab a two-finger pinch in (or the Sessions button) shows the task's sessions as a grid of live previews (`mobile/SessionGrid.tsx`): the task's Orchestrator (its QChat task chat, read-only on the phone) first, then every agent, at most six live terminals at once; a tap opens one and a pinch out returns. `file.diff` and `qchat.get` gained remote `observe` for this ([M12](modules/m12-remote.md)). The native iOS shell started the same day at the maintainer's request (KAI-097): `src-tauri/src/mobile.rs` opens one window on the phone bundle with no daemon, KSP relay, or commands (desktop-only code compiles under `cfg(desktop)`), and runs on demo data until the M12 gateway gives it a coordinator. Android waits.
- **MVP items:** enables F1-F4; owns updates for all of them.

#### M14 — Workbench (Dockview host)

- **Purpose:** the "native dynamic agent panes" surface: a rearrangeable central workbench that never makes the user build a layout before working.
- **Owns:** `WorkbenchHost` (the only layer importing dockview-react), panel kind registry, layout templates, layout persistence, and the focus model.
- **Functionality:**
  - Panel kinds: `agent`, `terminal`, `file`, `editor`, `plan`, `preview`, `artifact`, `canvas`, `reports`. Each panel descriptor carries a stable view ID and a resource ID; opening a second view of one resource is explicit.
  - **Work modes (decision B):** three layout templates — **Supervise** (queue rail plus one agent multiplexer panel; the default), **Review** (one tab group at the left edge: Changes in front, Worktree (the agent's workspace tree), Evidence; the agent terminal alone at the right edge, full height; files open in a column between the two), **Prototype** (preview, agent terminal, and the workspace file tree at the left edge, hidden until **Show worktree**; the maintainer, 2026-12-18, KAI-304). Manual adjustments persist until the user resets or switches mode. **Agent picks (KAI-122 lane D):** in Review and Prototype, picking a different agent (queue rail, palette, notification, Review changes) retargets the mode in place: the hierarchy (in Review all three tabs), evidence and terminal switch to that agent and its task in their own columns and tab positions, files of the other worktree or task close, and project-wide views stay. Picking the agent already shown changes nothing. The toolbar shows that task's key and title, large, right of the queue toggle; clicking it opens a small search with the project pinned on top, then tasks (KAI-241), whose last row shows the queue. **File focus (the maintainer, 2026-12-03, KAI-118, KAI-122):** Review and Prototype close the queue rail on entry so the mode's file hierarchy takes the left edge; the sidebar toggle brings the queue back until the next mode change, and Supervise reopens it. Opening a file (a diff, an evidence document, an editor) creates one file column beside the hierarchy, which narrows to 240 px while the file takes at least 65% of the workbench. **Review tabs (the maintainer, 2026-12-04, KAI-122 lane E):** a diff from Changes, a file from Worktree (Markdown renders, other files open the editor) and a document from Evidence all open in that column, between the tab group and the terminal; the terminal is never split or covered. Other file trees, evidence lists and the task library open as tabs in the group. A Review layout saved before the tabs gives way to the template once. **Plan on entry (the maintainer, 2026-12-04, KAI-122 lane F):** entering Review (the mode switcher, Reset layout, Review changes or any view opened from Supervise, an agent pick that retargets Review, the Review button again while in Review) opens the shown task's `plan.md`, rendered, in that file column at the same sizes, or focuses it when it is open; it never opens twice. The lookup (`file.stat`) runs after the switch and never delays it; a task without a plan, or no agent, opens nothing and shows no error. A view the user brought forward before the lookup answers keeps the front, and the plan joins as a tab. A Review layout restored at launch stays as saved. A file change that only adds lines shows the worktree alone with the added lines marked, without a base side. **Project view (the maintainer, 2026-12-16, KAI-241):** with no task picked, or with the project picked in the queue rail or the title's search, Review shows the project instead: Main branch (up to date, commits to pull or push, uncommitted files, latest commits), Worktree (the primary checkout's tree) and Docs (the project files and the repository's documentation) as tabs of the left group. It reports and never pulls (M17 section 8.4).
  - **Supervise multiplexer (the maintainer, 2026-11-30, KAI-107):** the `multiplexer` panel shows agent terminals side by side, each its own session view with its own writer lease. The top level shows each task's lead agent (its first live agent); opening a task shows all its agents, with a back button on top. A level with more than six tiles splits into pages shown as tabs, so at most six terminals attach at once. A rail click reveals the agent's tile instead of opening a second view of the same session. Tiles group per task because agents carry no orchestrator-to-subagent link; grouping by orchestrator needs that link recorded in kairosd first. Supervise layouts now save as layout format version 2; Review and Prototype keep version 1, so an older build still restores them. A version 1 Supervise layout quietly gives way to the multiplexer once.
  - **Supervise is agents only (the maintainer, 2026-12-03, KAI-123):** Supervise holds the multiplexer panel alone. Opening a document, file tree, evidence, the Process view, or any other non-agent view switches the workbench to Review first, filled for the focus agent. A rail click in Supervise reveals the agent in the multiplexer and brings a missing multiplexer back. A saved Supervise layout with other panels quietly gives way to the multiplexer. At most two bars sit above the tiles. The window toolbar shows the mode title, the multiplexer's counts (tasks, agents, live), and inside a task a back button and the task's title. The multiplexer's page tabs take the row of Dockview's tab strip, which Supervise hides.
  - **Top bar on one line (KAI-240):** the bar measures itself (`shell/toolbar-fit.ts`) and, only while something does not fit, gives up in this order: the Experimental tag, Reset layout, the mode's name, Process, the walkthrough, the counts, the three-part mode switcher (one menu button instead), the pills' text, and the task's title. Every control it hides is in the bar's ⋯ menu.
  - **Supervise pane layouts and resolution (the maintainer, 2026-12-03, KAI-125):** a page's panes follow tmux's layouts (even-horizontal, even-vertical, main-horizontal, main-vertical, their mirrored forms, tiled). The automatic layout fills the view with one pane, puts two side by side, puts three as one wide pane on top with two below (main-horizontal), and tiles four or more (2×2, 3+2, 3×2, 4+3, 4×2, 3×3, the shapes of the View menu's per-page limits, KAI-124). Dragging a pane by its header previews the result while the pointer is held: the other panes slide to where they would land. Dropping on another pane's center swaps the two; on its edge, splits that pane; on a side of the view, makes the dragged pane the main pane on that side; on a corner, tiles with it in that corner. Real terminals move once, on drop, so a hover never resizes a PTY. The View menu also lists the presets for the page on screen. Arrangements save per window and page; a pane that leaves or arrives keeps the rest in place. Each pane's resolve button (reworked by KAI-138, the maintainer 2026-12-04, so agents are managed apart from their task) shows Agent done, and its More options menu has two sections. **This agent** (Agent done, Archive agent, Cancel agent) records `resolution` (`completed`, `archived`, or `closed`) through `agent.update` and ends the session, and never changes the task: the task stays open and its other agents keep running, even when this was its last live agent. **Whole task** (Complete task, Archive task, Cancel task) does the same for the agent and then resolves, archives, or cancels the task once the session ended; it is offered only for the task's last live agent, and beside live agents the section says how many are still running. The resolution goes first, so a kairosd that predates it refuses before any session ends (the app can update before the service while sessions are live). A resolved agent leaves Supervise once its session ended; a live session never hides. **Auto-archive (the maintainer, 2026-12-07, KAI-172):** an agent whose session ended `sleeping` or `cancelled` at least 10 minutes ago counts as archived too, as a view rule that leaves kairosd's record (and so resume, auto-resume and schedules) unchanged; it leaves Supervise and the compact queue, and its task card folds it behind `M archived`, shown again from the card's ⋯ menu or a right-click on the Agents line (M16 §13.1). A relaunch clears the resolution. A failed resolve shows over the grid, since its pane may have left. At the tasks level, a double-click anywhere on a pane (its terminal included) opens its task, like the header's button. **Zoom (the maintainer, 2026-12-08, KAI-175):** inside a task, the same double-click zooms the pane to fill the multiplexer, as if the task had only that agent (no page tabs, nothing to drag), and the window toolbar's back button becomes `‹ Agents`, which restores the grid on the page the user left (a second Back goes to the tasks level). A double-click on the zoomed pane's header also restores it; one in its terminal selects a word. The zoom is per window and not saved; any navigation or search clears it, and so does the zoomed agent leaving Supervise.
  - **Focus rules (decision B):** a Kairos command registry owns the keyboard contract across OSes. Agent output and attention events never steal focus; only user actions move it. A focused terminal receives every key except a small reserved set. Moving a panel keeps its focus.
  - **Panel lifetime (decision C):** previews use Dockview `always` render mode (moving an iframe reloads it otherwise; if outline 0.7 hosts previews in a child webview or window instead of an iframe, this rule is re-derived in the M14 module document); outline 0.7 chose the child webview (M13 section 9.4, candidate A), so M19 re-derives this iframe-based rule before previews ship; everything else uses `onlyWhenVisible`. Hidden previews pause via `onDidVisibilityChange`; hidden terminals drop their renderer and restore from the service snapshot. Closing a panel always detaches; it never kills a process.
  - **Layout persistence:** Dockview's serialized layout payload wrapped in a Kairos format version plus workspace/window identity, coalesced, and written through the state service into SQLite. Stale panel kinds or resources validate on restore and fall back to the default layout.
  - **Popout scope (decision A):** in-window docking only for v1. OS popouts are the first post-MVP addition, gated on the four-panel move test passing with no lost draft, restart, or stale terminal size.
- **Gate:** the four-panel move test — a live terminal, an editable unsaved file, a plan, and a preview are moved, resized, hidden, restored, and reopened with no agent restart, lost draft, stale terminal dimensions, or layout loss.
- **MVP item:** F1.

#### M15 — Agent panes and terminal view

- **Purpose:** optimal per-agent viewing: the live terminal plus the agent's status, plan, and evidence in one composable unit.
- **Owns:** the xterm.js visible terminal instances, the agent header (identity, status source + age, attention state), and pane-level actions (attach input lease, terminate, resume).
- **Functionality:**
  - WebGL renderer on visible terminals only, released on hide; DOM fallback on context loss (the webview engine drops the oldest context past its cap, so 30 WebGL terminals are unsafe; the WebKit and WebView2 caps are unverified); a force-DOM setting exists.
  - Per-device terminal appearance (theme defaulting to the app palette, colors, font, cursor), click-to-move on the cursor's line, and selection with ⌘C and ⌘A (KAI-128; module doc section 14.2).
  - **Chat view (the maintainer, 2026-12-17, KAI-299):** Settings › Appearance › Agent view chooses Terminal (the default) or Chat for agent panes and Supervise tiles; each pane's header switch overrides it for that pane. Chat is presentation only, like the phone's wrap layer: the terminal keeps running, unresized and hidden, and `terminal-chat.ts` reads its buffer (with the alternate screen's history) into the person's prompts and the agent's replies, dropping tool calls, their output, banners, the input box and footers. Replies read in a chosen font (System, Arial, Serif) at a chosen size and line spacing (1.5 by default); the composer has no prompt marker and an up-arrow send that becomes Stop (Esc) while the agent works; an open permission prompt shows as a card whose options answer it. It never sets status (decision B) and reads no transcripts. The phone has it too (KAI-158, 2026-12-18): the Agent tab's Chat | Terminal switch, the Sessions grid's tiles, and the same Agent view card in the phone's Settings › Appearance, kept per device. Sending and answering a permission prompt need Operate; "Show earlier messages" scrolls an agent on the alternate screen back, as "Show earlier output" does in the wrap view.
  - Terminal bytes stay outside React state. IPC transfers batch; processing acknowledges through xterm write callbacks (flow control, not unbounded writes).
  - Input routing respects the writer lease: many clients may watch; one holds the input lease; takeover is explicit and audited.
  - Every status badge renders source-ranked observations as the state and how long ago it changed (the maintainer via KAI-231, 2026-12-16), with the source in the tooltip and the CLI; stale states render as stale, never as fresh.
- **MVP items:** F1, F2 (surface), F3 (feeds).
- **Phase 1 part:** one agent terminal view and its header in a single window, without Dockview or WebGL (outline 1.9a). The rest is Phase 3.

#### M16 — Sidebar task tracker

- **Purpose:** the persistent queue rail: Focus Queue's core surface, preserved.
- **Owns:** the ordered task list projection, per-task agent chips, attention badges, and queue operations (reorder, pin, archive).
- **Functionality:**
  - Driven by the durable event stream with snapshot-then-subscribe loading (no polling storm at 30 sessions; Focus Queue's 11-13% idle CPU from 60-second polling is the anti-pattern this replaces).
  - Shows task order, status badges with provenance, attention counts, and per-task agent chips with their state and its age (source in the tooltip, KAI-231).
  - Task orchestrator (the maintainer, 2026-12-16, KAI-236): the agent that orchestrates a task wears an icon at the bottom right of its queue row and its Supervise pane. The user drags it onto another agent of the task to hand the role over, clicks it to see who has been told, or uses the agent menus; New Task can launch the agent as the orchestrator. Kairos gives the new orchestrator its built-in orchestrator prompt and tells the task's other agents ([M8](modules/m8-task-agent.md) section 5.2). The QChat Orchestrator is separate.
  - Preserves Focus Queue behaviors: stable identities, ordering, pinned tasks, dismissed-session handling, and "unknown stays unknown" rendering.
  - Compact mode: the rail collapses into the separate compact queue window for a minimal always-visible surface.
  - Optional capacity panel (KAI-129; the maintainer, 2026-12-04): Focus Queue's live CPU, memory, token, and launch-readiness readout ("Comfortable", "Getting busy", "Overloaded"). It is off by default and turned on per device in Settings. Only while it shows, it samples `capacity.get` every 2 s, an opted-in exception to the no-polling rule. The default configuration still sends 0 idle requests (M16-C4; module doc section 13.1a).
  - Session slots (KAI-166; the maintainer, 2026-12-07): the queue header always shows "Agents N/M", this computer's running agents out of its working cap (M8 section 7.1; 64 until KAI-178), with a warning banner from 8 free slots. It reads `capacity.get`'s `session_slots` with the snapshot and after session start and end events, never on a timer. A launch or resume while every slot is taken is refused with `E_LIMIT_SESSIONS` before kairosd writes anything (M4 `session.create`). The refusal names the computer that is full and says an agent launched for a cluster node runs here (KAI-308).
  - Usage limits (KAI-173; the maintainer, 2026-12-07): the bottom status bar's middle shows each signed-in provider's 5-hour and weekly plan usage. It uses bars with percents, or percents only when space is short. kairosd's `usage.limits` reads Claude's and Kimi's usage endpoints with the tokens their CLIs keep, and never refreshes or sends an expired one. For Codex it reads the newest rollout `rate_limits` observation, listed only while Codex is signed in; a bounded scan that cannot prove the reading newest answers it stale. The app requests it only on mount, on focus, and after agent events (at most once a minute), so M16-C4's 0 idle requests holds unchanged. A window reset re-renders locally without a request: a window that reset since the reading shows as unknown and stale, never as an inferred 0 %. A failed read keeps the numbers, marked stale. KAI-203 (the maintainer, 2026-12-11 and 2026-12-14) makes each provider clickable, showing a card with every window's use and reset. It also adds Copilot (monthly premium requests, via `gh`), Kimi's monthly window, and Antigravity's Gemini-model limits (`agy usage --json`, listed while `agy login --status` reports a sign-in; the maintainer, 2026-12-15). The `gemini` slot stays empty: Gemini CLI has no quota read for personal accounts. The bar shows only the 5-hour session window when a provider reports one, else every window it has, and with a project open only the providers its agents use. It also gains a short-bar step before percents only.
  - Model menus (KAI-242; the maintainer, 2026-12-16): every model menu offers the installed provider CLI's own model list and efforts, through kairosd's `models.list`, so a CLI update needs no Kairos change. The built-in lists are only the fallback. It reads when the app opens, on focus, and when a launch form opens, never on a timer (module doc section 13.1a).
  - Launch device (KAI-190; the maintainer, 2026-12-11): New Task and New Agent show a Device box under the Agent box. It lists this Mac and the tailnet's desktops (macOS, Linux, Windows; never a phone or tablet) with Tailscale's online state and last-seen time, through kairosd's read-only `launch.devices`. Only an online, launchable device can be selected. The default is the device this Mac last launched on, else this Mac. Kairos launches only on this Mac for now, so another Mac shows its status but stays unselectable until a follow-up task adds cross-machine launch ("Picker now, remote later"). New Task's optional title and summary sit in one collapsed block with a one-line preview that expands for editing.
  - Cluster nodes (KAI-191; the maintainer, 2026-12-17): a computer behind a tailnet desktop, reached only over SSH, can be chosen in the Device box under its gateway. It may run a full Kairos of its own (the maintainer, 2026-12-18): its own `kairosd`, sessions, worktrees, data and settings, joined to the user's Macs as a peer ([M21](modules/m21-multi-host-sync.md) section 6.2) over that SSH route, through private sockets. A launch for it then runs there. Without one, the following applies. Nodes come from the user's `~/.ssh/config`. An agent launched for a node still runs on this Mac, because it needs the internet and the user's sign-ins, and sends its heavy work to the node with `kairos node run`. A terminal launched for a node runs on the node. The capacity panel shows the chosen node's load instead of this Mac's. **Open screen** shows the node's or its virtual machine's desktop in Screen Sharing through an SSH tunnel. Kairos also shows which agent CLIs a node has and whether each is signed in, and opens a terminal window that runs a CLI's own login there. Only the user completes it, and only from this Mac; the credential stays on the node (KAI-306) ([M12](modules/m12-remote.md) section 13).
  - Placement queue (KAI-239; the maintainer, 2026-12-16): New Task and New Agent check their form, hand the launch to a per-window queue, and leave the screen within 0.1 s of the press, whatever the CPU load. The launch then goes on in the background.
    - Launches on one Mac go one at a time, in the order pressed, so a prompt can match the task an earlier launch just made. Each other Mac has its own lane, and creating a task without an agent never waits.
    - Rows in the rail's footer (floating while the rail is hidden) show Queued, Matching…, Placing…, the KAI-152 "may belong to" question, and a failure with Retry. A question or failure never holds back the launches behind it.
    - A finished launch opens its agent only if the user has pressed or clicked nothing since. Otherwise its row offers Open, so a launch never takes focus from typing.
    - The prompt stays a saved draft until its launch succeeds, so a failure, a cancelled launch, or a closed app does not lose it.
  - QChat (KAI-130; the maintainer, 2026-12-05): Focus Queue's chat orchestrator. It shows as the rail's QChat tab, as a "Queue chat" side panel, and as each task's ORCHESTRATOR chat in the inspector. Each message runs one fresh headless Claude or Codex turn, which changes the queue only through the `kairos` CLI. In ask mode, a Claude turn may run only the `kairos` commands its prompt names. Codex's sandbox limits only file writes. kairosd owns the tabs, transcripts, and running turns, so they survive restarts. The feed long-polls `qchat.get` only while a QChat surface shows, so the default app still sends 0 idle requests (M16-C4; module doc section 13.1b).
  - QChat modes (KAI-154; the maintainer, 2026-12-06): QChat has two modes that differ only in context.
    - **The Orchestrator** is a fixed first tab and each task's chat. It supervises the agents in open tasks so that they keep working until human review. With "Watch agents" on (default off), kairosd follows `attention.raised` and batches stopped agents into watch turns. A watch turn may answer an agent, approve a routine permission prompt (`kairos agent approve`, ECX-030), resume it, hand off to the other provider, or start a second agent. It escalates questions nothing documented answers, repeated failures, design conflicts with this plan, and approvals. Escalations show as Needs-you lines in its replies and notify on the "Orchestrator needs you" row (KAI-165 removed the separate cards, which repeated them).
    - **The App assistant** gets Kairos's settings, open tasks, and documentation links, and no orchestrator contract.
    - Each mode has its own model settings, and the Orchestrator has its own theme color. The default app still sends 0 idle requests (M16-C4; module doc section 13.1c).
  - Orchestrator permissions and highlight (KAI-165; the maintainer, 2026-12-07): the Orchestrator's turns run in their own permission mode, bypass by default, because the sandbox denied its `kairos` commands. While a turn runs, kairosd derives what it looks at from the turn's own commands (`orchestrator.looking`), and the Supervise pane marks that agent's or task's pane in the Orchestrator's color. The Supervise pane sends no request for it: the QChat panel's and notifier's polls feed one store (M16-C4 holds; module doc section 13.1d).
  - One Orchestrator per project (KAI-227; the maintainer, 2026-12-15): each project has its own Orchestrator chat, and QChat shows the selected project's. It gets and covers that project's tasks, agents, documents, and contract only. The All project's Orchestrator covers the others: it sees each one's state and last reply and messages them with `kairos orchestrator message`. Messages go only from All to a project, so Orchestrators cannot keep each other running. Watch turns run in the agent's own project's chat; one switch and one hourly turn budget cover all of them (module doc section 13.1e).
- **MVP item:** F3.
- **Phase 1 part:** the project and task selection list with agent status and attention counts, snapshot-then-subscribe; no queue operations or compact window (outline 1.9a). The rest is Phase 3.

#### M17 — File browsing and occasional editing (CodeMirror 6)

- **Purpose:** inspect the owning workspace's hierarchy and make focused source/config/Markdown edits — nothing more.
- **Owns:** the file tree panel, editor panel, draft store, and save/conflict flow. Explicitly not an LSP IDE.
- **Functionality (all from the ratified Editing row):**
  - **Languages (B):** `@codemirror/language-data` lazy loader; tested core list — Markdown, JSON, YAML, TOML, TS/TSX, JS, HTML, CSS, Python, Rust, Swift, Shell; everything else best effort. No LSP in v1.
  - **File limits (B):** ≤ 2 MiB gets the full editor; 2-16 MiB gets plain editing without syntax parsing or merge view; above 16 MiB or binary gets a read-only windowed viewer. Lines over 10,000 characters disable highlighting. UTF-8, BOM, and line endings preserved; other encodings open read-only. Values are unmeasured starting points, calibrated in the editing gate.
  - **Draft recovery (B):** service-owned draft files keyed by workspace, path, and base revision; flush about 1 s after typing stops and on blur; explicit Save is the only write to the workspace; a draft deletes only after its hash reaches disk or the user discards it. Drafts survive UI crashes and panel moves.
  - **Conflict UX (user decision C):** auto-merge non-overlapping edits, then fall back to blocking the save with Compare (via `@codemirror/merge`), Keep mine, Take disk, Save copy. Clean buffers auto-reload from disk without prompting (agents write constantly). A deleted file keeps its buffer and offers Save as. The merge-error rate is measured to revisit the auto-merge choice.
  - Reads and saves resolve against the owning workspace; saves compare the expected disk revision before overwriting (PRD requirement 8).
  - **Byte read (the maintainer, 2026-12-04, KAI-122 lane H):** `file.read_bytes` (kairosd `files-api`, Query, desktop and cli, never remote) answers one base64 page of a file's raw bytes, at most 147,456 bytes (196,608 base64 characters, inside the 262,144-byte KSP control body), with the whole-file `size`, `disk_revision` (the same hash `file.read` and `file.stat` report), `media_type` and `eof`. Roots and paths follow `file.read` exactly (workspace, task, project, repository; no `..`, no `.git`, symlinks only inside the root, after-open identity check). A file over 25 MiB answers `too_large: true` with no data. `media_type` names PNG, JPEG, GIF, WebP and PDF only when the extension and the magic bytes agree, SVG by extension, everything else `application/octet-stream`. `file.read` still answers `text: null` for binaries; the viewers page through `file.read_bytes` and restart when the revision changes mid-read.
  - **LaTeX compile (the maintainer, 2026-12-04, KAI-122 lane I):** `file.compile_latex {root, path, force?, output_id?, offset?}` (KSP `latex.schema.json`, kairosd `services/kairosd/src/latex/`) compiles a `.tex` under any Files root to PDF with **Tectonic**, a native dependency the maintainer approved, run as an external process (kairosd is TypeScript; no Rust crate). Root and path checks are `file.read`'s. The main file is the opened `.tex`, compiled from its own folder so `\input`/`\include` resolve there, or the target of a `% !TEX root = <path>` comment inside the root; a file with neither an uncommented `\documentclass` nor that comment is a part of a larger document, so nothing runs and the answer (`unavailable`, `not_main`) says how to name its main file. Tectonic runs with `--untrusted` (shell escape off) under a macOS `sandbox-exec` profile that hides the home and temp folders except the root, Tectonic's cache and the run's own folder, and allows writes only to that folder and Tectonic's cache, so a document cannot read files outside its root and nothing is written into a worktree or task folder; `ulimit -f` caps any written file at 100 MB. Limits (new for this method): 90 s per run, then the process group is killed; a PDF of at most 25,000,000 bytes; a 48 KiB log tail; at most 2 runs at once, and concurrent opens of one main file share a run. Outputs live in `<support>/cache/latex` (64 outputs, 512 MiB), keyed by SHA-256 over the engine version, root, main file and the content hash of every input Tectonic read (its `--makefile-rules` list), so reopening an unchanged document answers from the cache without running Tectonic; failed runs are not cached. The PDF comes back in 131,072-byte windows (later windows pass `output_id` back) to stay under the 262,144-byte control body. Binary: `KAIROS_TECTONIC`, else `tectonic` on PATH, else `/opt/homebrew/bin`, `/usr/local/bin`, `~/.cargo/bin`; none answers `status: "unavailable", reason: "tectonic_missing"` with an install hint. On this Mac it is Homebrew `tectonic` 0.17.0 (`brew install tectonic`, 2026-12-04). Tectonic downloads its TeX bundle on first use (network, about 40 MB for a basic article, about 23 s) into `~/Library/Caches/TectonicProject.Tectonic` (passed as `TECTONIC_CACHE_DIR`); later runs read the cache (a warm article compiles in about 0.3 s).
- **MVP items:** supports F1, F4.

#### M18 — Plan, evidence, and library viewers

- **Purpose:** readable rendering of authored plans, task evidence, and library artifacts with exact resource identity (PRD workflow "Read plans and evidence").
- **Owns:** the Markdown renderer, evidence list, link records, artifact viewer, and the architecture-context card/index views.
- **Functionality:**
  - Rendered Markdown with source toggle; authored files stay ordinary files on disk (PRD requirement 9).
  - **One Markdown panel, Obsidian-style (the maintainer, 2026-12-10, KAI-181):** a `.md` opens in one tab (the M17 editor session: drafts, Save, conflicts, read-only roots unchanged) with views **Reading** (default; the M18 renderer over the buffer, unsaved edits included) | **Live Preview** (CodeMirror editing on `@codemirror/lang-markdown` GFM, exact pin 6.5.2, already locked: `files/live-preview.ts` hides Markdown syntax except where the selection touches an element or, for block marks, its line; tables and images become widgets away from the cursor; task checkboxes toggle) | **Source** (raw). ⌘E toggles Reading and the last editing view. The M18 safety rules hold in Live Preview: images never load, external links stay inert, file links open in the file column. `openEditor` on Markdown opens or switches that tab to Live Preview (no separate "· edit" tab); a missing file waits until written. HTML editors keep Source | Preview (sandboxed). The phone's M17/M18 screens stay read-only.
  - Evidence lists lead with the task's `data.md`, then evidence files and links in recorded order.
  - **Evidence sections and links (the maintainer, 2026-12-04, KAI-122 lane G):** the Evidence tab is split into sections, empty ones hidden: Task documents (`data.md`, `plan.md`, `agent-log.md`, then the root's other Markdown), Links, Test results (`*.log`, JUnit/XML, screenshot manifests, files or folders named for tests or CI), Reports (other documents), Screenshots and media (images and video from every evidence subfolder, under folder subheadings), Scripts, Other. `evidence/` is listed four levels deep (deeper folders show as rows that open the task's file tree); each section shows 40 rows and a Show more button. Classification is the pure `viewers/evidence.ts`. Links carry Focus Queue's context and evidence links (`TaskContext.evidenceLinks`, `DashboardLink` label/url/type, `addTicketLink`): Kairos has no task-links record yet, so they come from the task's own documents, `links.md` first (agents append `- [label](url)` lines; the stand-in for `addTicketLink`), then `plan.md`, `data.md`, `agent-log.md`. One link per URL, the first label wins, every link gets a label (derived from the URL when empty), unresolvable links (other schemes, paths leaving the task folder) are dropped, and a link to a task document already listed is not repeated. Types (pull request, commit, issue, GitHub, docs, web, task file, local path) set the icon. Files and file links open in the file column; web links go to the system browser through the shell's `open_external`; paths outside the task folder are copied. `open_external` opens any http or https address without a user name in it, on macOS, Windows and Linux; a link it cannot open is copied with a notice. A link clicked in an agent's terminal shows its real address first and opens the same way (`terminal-link.tsx`). Image rows carry small thumbnails since KAI-122 lane H (below).
  - **Binary and rich file views (the maintainer, 2026-12-04, KAI-122 lane H):** the document panel shows every viewable file through a file-view registry (`viewers/view-registry.ts`; kinds in `viewers/file-kinds.tsx`), one segmented switch in its header: Markdown Rendered | Source; HTML Rendered | Source; images (PNG, JPEG, GIF, WebP, SVG) Image | Info; PDF PDF | Info; LaTeX PDF | Source | Log (KAI-122 lane I, registered through the same registry). Routing (`workbench/panels.ts`): a path a registered kind claims opens the document panel, everything else the M17 editor; an agent's workspace HTML and any HTML opened in Prototype stay KAI-137 mockups (editor beside the canvas), while HTML from a task or project folder (evidence, reports) views in Review's file column.
    - Images come from `file.read_bytes` as `data:` URLs (the app CSP already allows `img-src 'self' data:`, so it is unchanged), fitted to the pane or at 100 %; SVG is drawn as an image, never inline DOM, so its scripts never run. Info lists path, size, type, pixel dimensions and revision. A file whose bytes are not the image its name says shows a note.
    - PDF renders with pdf.js (`pdfjs-dist` 6.5.438, an exact pin in `apps/desktop/package.json`, bundled; no CDN). Each document gets its own module worker from the app bundle (`viewers/pdf-worker.ts`, under `script-src 'self'`), opened with no XFA and no worker fetches. Pages lay out in a scrolling column at fit width (or zoom steps 50 to 300 %), draw only near the viewport, and release their canvas when far away. Info adds the page count. A PDF pdf.js cannot open shows why. Not bundled: CMaps and standard-font data (CSP `connect-src` has no `'self'`), so CJK text without embedded fonts may not render; system fonts stand in for unembedded standard fonts.
    - HTML Rendered draws in an iframe with an empty `sandbox` (no scripts, forms, popups, or same origin: no access to the app or its bridge), from `srcdoc`, aligned with the canvas panel's fallback stage, and prefixes its own CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; media-src data:`), so nothing loads from the network. Files up to 2 MiB render whole.
    - Bytes load once per path and revision through a bounded cache (6 files, 64 MiB); the panel's 2 s visible-only `file.stat` poll re-reads a changed file. The Evidence tab's image rows (PNG, JPEG, GIF, WebP up to 4 MiB) show 40 px thumbnails, read only when a row nears view, two at a time, kept as small PNG data URLs (300-entry LRU).
    - An older kairosd answers `file.read_bytes` with `E_UNKNOWN_TYPE` (an older app relay with `E_IPC_DENIED`): image and PDF views then show "needs the updated Kairos service", thumbnails stay icons, and Markdown, HTML and Source keep working.
    - The phone shows little of this yet: its Review tab's file browser and its Plans screens are drafts on demo data, and of the general `file.*` rows only `file.diff` has `remote_access` (observe, KAI-186: the Review tab's changes and diffs, scoped by the workspace's agent), so the phone cannot browse worktree files or read arbitrary task files. Opening `file.read_bytes` to the gateway is a later M12 decision. The one exception is a task's `outputs/` folder (below).
  - **Task outputs (KAI-156 lane D, 2026-12-06):** agents write deliverables to `<support>/tasks/<KEY>/outputs/`. `file.outputs.list`, `file.outputs.read` (Queries, remote `observe`, scoped by task) and `file.outputs.open` (receipted Mutation, never remote) use `outputs/` itself as the root, so `..`, symlinks out of `outputs/` (even into the same task folder) and a symlinked `outputs/` are refused. The list is regular files at any depth, newest first, with `exists: false` as the empty state. `open` runs `/usr/bin/open -R` (reveal) or `/usr/bin/open` (only document and media extensions; anything else is `not_openable`, so a click never runs an agent-written executable). The desktop Evidence tab leads with an Outputs section that polls every 3 s while visible (Markdown renders in the document panel; other types open in their default app or reveal in Finder); the phone's Plans screen has a live Outputs segment that renders Markdown read-only. Details: [M17](modules/m17-files.md) section 8.3.
    - Criterion 6 of KAI-122 (frontend only) was waived for lanes H and I by the maintainer on 2026-12-04: the byte read (and lane I's LaTeX compile) are kairosd and KSP changes, installed in that night's service drain.
  - **LaTeX view (the maintainer, 2026-12-04, KAI-122 lane I):** a `.tex` file opens in the file column with views **PDF** (default; compiled by kairosd's `file.compile_latex`, M17, drawn by the PDF viewer) | **Source** | **Log** (Tectonic's output with the parsed `file:line` errors; a relative `.tex`/`.bib` error opens that file). The kind is `viewers/latex-kind.tsx`, registered in the file-view registry; the PDF and Log views share one compile per file revision (`viewers/latex-model.ts`), so switching views never recompiles. A failed compile switches to Log once and the PDF view lists the errors, never a blank pane; a missing Tectonic says so plainly; Recompile forces a run (an `\input` file changed). Against a kairosd or relay that predates the method (`E_UNKNOWN_TYPE`, `E_IPC_DENIED`), PDF and Log show the quiet "needs the updated Kairos service" note and Source still works. Criterion 6 of KAI-122 (frontend only) was waived for this by the maintainer on 2026-12-04; the kairosd part installs with a service drain.
  - Artifact viewer respects retention classes and shows hash/size/provenance; immutable artifacts with hash mismatches render flagged.
  - Architecture context cards render with staleness status (`source-current` / `stale` / `unverified`); stale cards instruct the reader to inspect source directly.
- **MVP items:** B2, B3 (surfaces).

#### M19 — Rapid UI prototype editor (canvas)

- **Purpose:** the "rapid UI prototype editor" of the MVP: the shortest loop between an agent's UI idea and the user's reaction.
- **Owns:** canvas sessions (`tasks/<TASK-ID>/canvas/<key>.json`, keyed by canonical artifact path; `kairosd` is their only writer and serializes each file with a per-key lock and an atomic rename, decision D1 of KAI-116, since Node has no `flock`), the unprivileged preview surface, and the agent hand-back protocol.
- **Design (ported from Focus Queue's UICanvas, itself the counterpart of ECC's `ecc-ui-canvas`):**
  - An agent writes one self-contained HTML mockup and opens it (`canvas open`). The user sees it as a panel in the task's prototype view, edits it by hand in the in-page editor, chats about it, applies edits, and clicks Save and Finish.
  - `canvas await` hands the user's actions back to the agent as structured JSON items, so the agent's loop is unchanged; `canvas typing` signals thinking/typing/idle state; `canvas end` closes the session.
  - The preview runs in the unprivileged browsing surface (M13 trust boundary): arbitrary agent HTML never inherits the workbench bridge. Viewport options: mobile, desktop, custom WxH.
  - **Sessions survive the UI (KAI-119, the maintainer 2026-12-03):** each canvas keeps a server draft (`tasks/<TASK-ID>/canvas/<key>.draft.json`: unsent edits, viewport, message) that every surface autosaves to and restores from, so a desktop crash or restart loses nothing; Apply or Save and Finish deletes it. kairosd also serves a **browser editor** on a token-gated loopback server (127.0.0.1 only; `canvas.browser`, the panel's Open in browser, `kairos canvas browser`), which keeps working while the desktop app is closed (KAI-119 decision D1).
  - **Mobile preview boundary (KAI-119 decision D2, superseding KAI-116 D2):** Tauri's iOS and Android targets have no child webviews, so the phone loads the mockup from the Mac's remote gateway into an iframe with `sandbox="allow-scripts"` (opaque origin), served on a token frame path with a CSP `sandbox` header and `connect-src 'none'`; the in-page editor talks to the screen by postMessage, accepted only from that frame's window. The phone edits in place, autosaves the draft, applies edits, and saves and finishes. The canvas rows carry `remote_access` (observe for reads and `canvas.frame`, respond for feedback, upload, end and `canvas.draft.put`) with project scope ([M19 module doc](modules/m19-canvas.md) sections 6 to 8).
  - **Direct manipulation (the maintainer, 2026-12-04, KAI-144):** click to select, then drag components live; drag unselected space to select fully enclosed components. Multi-selection supports persistent logical groups, scale/resize and rotation, with atomic undo and draft/export replay. A selection inspector above the agent exposes size, transforms, color, font size and style controls, with browser and phone parity.
  - PRD requirement 13 boundary: browser-rendered mockups use this surface; native application prototypes run through their target toolchains and processes — no canvas claims to render a native app.
- **MVP item:** F4; pipeline P10.

#### M20 — Notifications and attention

- **Purpose:** the "agent completion notifications" of the MVP, plus the general attention system.
- **Terminology:** there is no separate "inbox" view to check. **Attention surfaces** are the sidebar task tracker (M16) and the agent panes themselves (M15): every agent's status renders in place, with its state and age (source in the tooltip, KAI-231), as a projection of the attention event stream. **Device notifications** are the optional outward push to the operator's devices.
- **Owns:** the attention event projections, per-channel notification dispatch with user preferences, and unread/badged state.
- **Functionality:**
  - Attention events are semantic events with source and timestamp; the sidebar badges and pane status are projections of that stream, not pollers.
  - **Completion notifications key off the M8 completion contract:** a notification fires when an agent reports completion with its evidence fields populated, and when an agent becomes blocked or waits on an approval/prompt. The completion notification links to the review surface showing `claimed_outcome` versus `validation_artifacts`. Terminal silence or process exit alone never fires one.
  - Notifications never steal focus (focus rules, decision B). Clicking one navigates; it never changes keyboard focus policy mid-typing.
  - **Device delivery is preference-based.** The operator sets, per event class (completed, blocked/waiting approval, attention requested), which channels fire:

| Channel | Platform | Default | Notes |
|---|---|---|---|
| In-app attention surfaces (sidebar + panes) | All | Always on | Not a notification; the standing status display |
| Native OS notification | macOS, Windows, Linux (`tauri-plugin-notification`) | On for completed + blocked | Click navigates to the agent pane |
| Email | Any (SMTP, credentials via the OS secret broker) | Off until configured | Doubles as the phone channel — the phone already renders mail |
| iMessage | macOS only (Messages script bridge) | Off until configured | Doubles as the phone channel for Apple devices |
| Companion push | Phone app (Tauri 2 iOS and Android targets) over the M12 transport | Post-MVP | Arrives with the mobile companion; email/iMessage cover the phone until then. APNs scoping is KAI-162 (the maintainer, 2026-12-06) |

  - The walk-away case is the design target: the operator leaves during a long job and gets told, on the devices they chose, when an agent finishes or stalls on a prompt. Per-channel toggles are deliberate opt-ins; nothing leaves the machine until configured.
  - Each dispatch records a delivery receipt in the event stream (channel, event id, outcome). One notification per attention event per channel; floods coalesce.
  - **Notices (KAI-156).** `kairos notify` (KSP `attention.notify`) lets an agent or a script raise an attention record on a task with a title, a body, and an attached Markdown file (copied into the task folder). It routes through the same preferences under its own event class, "notices" (native OS notification on by default), and shows on the task card on the Mac and the phone. From an agent's report token it names that agent and is limited to the agent's task; otherwise the record is task-scoped (attention scope `task`). From an agent's shell `--task` defaults to its own task, and kairosd redacts secrets from the title and body before they can leave the Mac (KAI-155). The launch brief teaches it as the way to raise `attention`. Details: [M20 §13.6](modules/m20-attention.md).
- **MVP item:** F2; pipeline P11.

## 4. Pipelines

Pipelines are the end-to-end flows that cross module boundaries. Each names its participating modules, its ordering guarantees, and its failure semantics. Module design documents turn these into endpoint sequences with timing budgets.

### P1 — Agent launch pipeline

```mermaid
sequenceDiagram
  participant U as User/UI
  participant C as kairosd (M1)
  participant W as Workspace+Git (M9)
  participant P as kairos-pty (M2)
  participant A as Provider adapter (M8)
  participant D as Database worker (M5)
  participant X as Context/Scoped data (M6)

  U->>C: session.create (task_id, provider, idempotency key)
  C->>D: tx: insert agent + session + intent (operations journal)
  C->>W: provision worktree + branch (immutable assignment)
  W-->>C: workspace_id, path, branch, head_oid
  C->>X: resolve scoped context (user+project+task, token-budgeted)
  X-->>C: launch context (< X tokens avg, logged to usage_events)
  C->>A: build launch spec (capability manifest checked)
  C->>P: spawn PTY (session UUID, runtime epoch, dimensions)
  P->>A: start provider CLI in worktree
  A-->>C: hooks/structured events (identity, status source)
  C->>D: tx: record registration + provider conversation id
  C-->>U: session attached event + terminal stream ready
```

- **Ordering:** intent persists before any external action; registration requires observations from inside the managed session — registration from unrelated panes is refused (Focus Queue contract).
- **Failure:** any ambiguous spawn state reconciles on restart and never creates a duplicate agent; a failed launch leaves a visible failed session with remediation, never a blank terminal.
- **Isolation:** one worktree + one branch per agent, shared by its sessions (B7); sandboxing is future work and never implied.

### P2 — Terminal stream and reattach pipeline

```mermaid
flowchart LR
  Proc[Agent process] <--> PTY[kairos-pty M2]
  PTY -->|ordered bytes + resize, seq N| Model[Headless model M3]
  PTY -->|ordered bytes, seq N, via kairosd| View[xterm.js pane M15]
  Model -->|"bounded snapshot at seq N, via kairosd"| View
  View -->|input/resize, writer lease| PTY
  PTY --> Transcript[Optional transcript artifact M7]
```

- Snapshot install then exactly-once tail application; tail expiry restarts from a newer snapshot; replay never answers device queries (the headless model owns those); slow viewers re-snapshot instead of stalling agents; hidden panes release renderers but keep the model.
- Capability set per M3; mode-1006 restoration is the named fidelity gate.

### P3 — Mutation, event, and receipt pipeline

```mermaid
flowchart LR
  Cmd[Client command + idempotency key] --> Val[Schema validation M4]
  Val --> Tx[One SQLite tx M5:<br/>state change + event append<br/>(+ receipt when no side effect)]
  Tx --> Sub[Event subscribers from durable cursor]
  Tx --> J[Operation journal entry<br/>for filesystem/process side effects]
  J --> Ext[External action Git/PTY]
  Ext --> Rec["Result recorded;<br/>reconciled on restart"]
  Tx -->|no side effect| Ack["Receipt returned;<br/>retried commands replay the receipt"]
  Rec -->|terminal phase| Ack
```

- Every mutation commits its state, semantic event, and command receipt in one transaction. For a command with external side effects, that transaction is the one that records the operation's terminal phase: the intent transaction writes state and the journal entry, the external action runs, and the receipt commits with the recorded result, so the response carries the real outcome. A retry before then waits, or gets `E_IN_PROGRESS` (the maintainer's D4-M5-1 ruling, 2026-11-15). Subscribers resume from durable cursors or re-snapshot. External side effects journal separately because they cannot join the SQLite transaction.

### P4 — Live proactive scoped data pipeline (B1)

```mermaid
flowchart TB
  Src[Capture sources:<br/>agent events, explicit data.place,<br/>native prompt capture] --> Gate{Toggle on?<br/>default: on}
  Gate -- no --> Drop["Skip capture;<br/>explicit placement still works"]
  Gate -- yes --> Cls[Classify fact:<br/>scope user/project/task,<br/>target id, durability test]
  Cls --> Val["Validate: 1-2 sentences,<br/>one line, max 200 chars,<br/>dedup exact line"]
  Val --> Bud[Budget check:<br/>scope file byte cap]
  Bud --> Write[Atomic locked write M6]
  Write --> Proj[Index + usage_events projection]
  Proj --> Launch[Selected under the launch cap,<br/>injected into next agent launch P1]
```

- **Accuracy gate:** the labeled fixture corpus measures correct scope, correct target, dedup integrity, and zero authored-content disturbance; ≥ 97% required.
- **Token target (instrumentation, not a pass/fail gate):** average injected context per launch < X tokens (provisional 800); measured continuously by M10 and reported by R1.
- **Failure:** capture is best-effort and never blocks agent work; validation failures surface as receipts, not silent drops.
- **User prompts classify by model (KAI-103, the maintainer 2026-11-30):** a user prompt (sheet launch prompt, a Kairos-owned UserPromptSubmit hook for Codex/Claude, or the qualified daemon-owned native Copilot journal reader) goes to Focus Queue's data extraction prompt, one tool-free CLI call (default `claude` haiku, low effort), whose atoms pass Focus Queue's policy guards and enter at validate through `data.place`. Since KAI-240 the model marks each statement `now` or `later` and only `later` ones are saved: an instruction about one reply, message, or step never is, a rule for all of the user's projects goes to the user, and a rule for the whole current task goes to the task (scored by `services/kairosd/test/extraction-eval`). Agent events keep placement-v1. The same settings group runs Focus Queue's task placement prompt to name new tasks and agents, and saves each prompt to the task's `prompts.md` under `capture.store_user_prompts`. A per-agent or per-task override (sheet Advanced features) beats `capture.enabled`.
- **Live agent status (KAI-104, the maintainer 2026-11-30):** beside extraction, each user prompt to an agent goes to one more tool-free call on the extraction model, which writes a 2 to 6 word phrase about that agent's current work in its own scope ("creating pipeline filter…") through `agent.activity` (M8; an observation with no revision bump). An answer the validator refuses gets one retry that names the broken rule; a second refusal writes nothing. Settings `activity.enabled` (default on) and the per-launch `prompt.record` `agent_activity` override gate it. Traces carry counts and outcome, never prompt or phrase text. Typed prompts in a Claude agent reach it through KAI-103's UserPromptSubmit hook, whose `--settings` JSON also sets `"disableAllHooks": false`, so a user setting of `true` cannot switch the hook off (flag-level settings outrank user settings). A task the placement agent names at creation also gets `tasks/<KEY>/plan.md` (What, Why, How, success criteria, progress, context links), written when absent or while it is still the unedited plan M6 seeded at task creation (any seed title), through M6's locked write; an edited plan is kept byte for byte. The naming message states that the task is new, so the model writes What, Why, and How.

### P5 — Token analytics pipeline (B6)

```mermaid
flowchart LR
  Hook[Provider hooks + adapter events] --> Norm[Normalize:<br/>provider accounting rules<br/>Claude cached-token handling]
  Launch[Launch-time estimates chars/4] --> Norm
  Norm --> Store[(usage_events M5/M10)]
  Transcript[Provider local transcripts<br/>read-only scan] --> Agg
  Store --> Agg[Aggregates:<br/>task/project/provider/model/day]
  Agg --> Rpt[Reports M11]
```

- Two capture paths (event-side and transcript-side) reconcile by provider session ID; mismatches surface as data-quality warnings in reports. Append-only corrections by event ID; prompt contents never recorded in analytics (typed user prompts are stored only in M5 `user_prompts` under P4, KAI-088 decision D1 (the maintainer, 2026-11-24)); analytics writes never fail a launch.

### P6 — Report generation pipeline (R1-R4)

```mermaid
sequenceDiagram
  participant U as User/Scheduler
  participant R as Reports M11
  participant S as Stores M5/M10
  participant L as Library M7

  U->>R: report.generate (kind, params)
  R->>R: run receipt: running (cancelable, P3 priority)
  R->>S: query aggregates + benchmark results
  S-->>R: rows with provenance
  R->>L: commit report artifact (hash manifest)
  R->>R: run receipt: completed, unread badge set
  R-->>U: notification + report panel event
```

- Interrupts record `interrupted`; failures record `failed` with stderr captured; history and unread state persist per Focus Queue's daily-report pattern.

### P7 — File read/save/conflict pipeline

1. Read resolves against the owning workspace and records the disk revision (path + hash + encoding).
2. Edits live in the service-owned draft store, flushed ~1 s after typing stops and on blur.
3. Save compares the expected disk revision. Clean buffers auto-reload external changes. Dirty buffers auto-merge non-overlapping edits; overlapping edits block with Compare / Keep mine / Take disk / Save copy.
4. Only a successful hash-on-disk match retires the draft.
5. Watcher events are invalidation hints; startup/reconnect/gap rescans reconcile; a missing file shows as missing while its row survives.

### P8 — Backup, migration, and restore pipeline

- Backups (KAI-317): none by default, since the live database is the one copy; with `backups.enabled`, one daily copy. A pre-migration copy lives only until its migration passes. Artifact hash manifest included.
- Migrations: service-owned, forward-only, numbered, checksummed; run under the singleton lock after a backup; an older binary refuses a newer schema.
- Restore: writers fenced → restore → `integrity_check` + `foreign_key_check` → publish restore report. Implemented as offline `kairosd restore --from <backup>` under the singleton lock; retention cap and schedule in M5 §7.1 (outline 2.4). Legacy Focus Queue import is a separate explicit fenced tool rehearsed on copies, with quarantined invalid records reported rather than dropped.

### P9 — Workspace cleanup pipeline (B7)

1. `cleanup.preview`: compute the plan — merged branches to delete, unmerged work to archive under the Kairos archive ref, worktrees to remove (no uncommitted changes) or to move to the Mac Trash (uncommitted changes, archived first; KAI-317), sessions to mark ended. Refuse the primary checkout always.
2. User reviews the preview (dry-run report; no implicit discard).
3. `cleanup.execute`: journal each step; archive refs first; remove or trash worktrees; delete merged branches; record results.
4. Restart reconciliation: incomplete operations resume, compensate, or stop for review — never guess.

### P10 — Rapid UI prototype pipeline (F4)

```mermaid
sequenceDiagram
  participant A as Agent
  participant C as kairosd
  participant V as Canvas panel M19
  participant U as User

  A->>C: canvas open (self-contained HTML, key)
  C->>V: render in unprivileged surface (viewport: mobile/desktop/custom)
  U->>V: edit in-page, chat, apply edits
  V->>C: session JSON update (single writer, per-key lock)
  A->>C: canvas await
  U->>V: Save and Finish
  C-->>A: actions as structured JSON items
  C->>L: artifact committed to library (M7)
```

### P11 — Attention and completion-notification pipeline (F2)

1. Source-ranked observation arrives (hook > transcript > process > heuristic) with source and timestamp.
2. Coordinator normalizes it into an attention state and appends a semantic event (P3).
3. Completion requires the M8 completion contract fields; only then does the notification path arm.
4. Dispatch: in-app attention surfaces (sidebar badges and agent pane status) update always; device channels (native OS notification, email, iMessage per the M20 preference matrix) fire per the user's per-event-class preferences; remote devices when M12 is enabled. Focus is never stolen; clicking navigates.
5. Every status render shows the state and how long ago it changed (the maintainer via KAI-231, 2026-12-16), with the source in the tooltip and the CLI; stale renders as stale.

### P12 — Remote attach pipeline (B5)

```mermaid
sequenceDiagram
  participant R as Remote client (PWA)
  participant T as Tailscale Serve :8443
  participant G as kairosd gateway (127.0.0.1)
  participant C as KSP server

  R->>T: HTTPS over tailnet
  T->>G: HTTP + identity headers
  G->>G: Host, owner login, Origin filters
  R->>G: challenge, then signed ticket request (device key)
  R->>G: WebSocket /ksp with ticket
  G->>C: device-bound connection
  R->>C: hello role remote (ticket as token)
  C->>C: device not revoked + access level + project scope
  C-->>R: handshake: versions, capabilities, role, authorized summaries only
  R->>C: event.subscribe from snapshot cursor
  R->>C: lease.acquire for terminal input (short, fenced)
  Note over R,C: Revocation or lease expiry surfaces explicitly, never silently retried
```

- Disabled by default; no listener until enabled. Tailnet membership never substitutes for device pairing and workspace authorization.
- Revocation closes the device's live connections with `E_DEVICE_REVOKED` within 1 s.

## 5. Cross-cutting contracts

### 5.1 Recovery guarantees (product promises, per event)

| Event | Promise |
|---|---|
| Terminal view closes | PTY continues; view reattaches from snapshot + tail |
| UI exits or crashes | Daemons continue; client restores from coordinator state; drafts survive |
| Coordinator crash or upgrade | Agents continue (PTY host owns them); coordinator reconnects and reconciles from the operation journal |
| PTY host crash or OS reboot | Records survive. Before a restart, logout, or shutdown, Kairos.app holds the quit while kairosd suspends every session safely: provider interrupt, CLI exit, terminal close, a `suspend` record (`session.suspend_for_restart`, capped at about 10 s). With `sessions.resume_after_restart` on (the default), kairosd resumes every session that the restart or the host loss ended, as a new generation of the same session, into the same worktree and provider conversation. The pane shows the recorded history, a restart divider, then live output. A mid-turn agent gets one note to re-check what was running and continue. A signal death during an OS stop is `sleeping`, never `failed`. Eligible: the task is not resolved, the agent is unresolved, the workspace is ready, and the provider verifies resume by conversation id. Others keep the explicit resume. Never replay commands. Never restart a PTY host with live sessions without a user-approved drain (the maintainer, 2026-12-07, KAI-159). **Pause (the maintainer, 2026-12-14, KAI-220):** a drain, a planned Mac restart or a network loss need not wait for agents to finish. `kairos session pause-all` (`session.suspend_for_restart` with reason `pause`) closes every agent the same safe way; shells and command sessions keep running. Nothing resumes a pause while kairosd runs, except its optional hold (1 min to 24 h) expiring. kairosd's next start resumes pauses up to 24 h old, as above. `kairos session resume-paused` (`session.resume_paused`) resumes them at once, 2 s apart, whatever the setting. **Pause one agent (the maintainer, 2026-12-14, KAI-220):** an agent's Pause button (`session.pause`, `kairos session pause <session_id>`) closes that agent the same safe way. It stays paused until Play (`session.resume`): no kairosd start, hold, queue or `resume_paused` resumes it. An agent paused mid-turn gets the one note when played. Local clients only (`remote_access: null`). `pnpm run drain -- <command>` (`scripts/drain.mjs`) pauses, runs the drain, then resumes. A pause and resume within about an hour keeps Claude's prompt cache warm (1 h TTL, measured 14 of 14 hits) |
| Terminal model process crash | PTYs and agents continue; the host restarts the model and rebuilds it from the retained ring; a rebuild that cannot reach the stream start is marked as a gap, never silently presented as faithful |
| User logout | Agents end on macOS and Windows, and on Linux unless linger is enabled. They are suspended and resumed at the next login as for an OS reboot (KAI-159). Never replay commands |
| Provider resumes a conversation | New runtime generation, retained provider identity, explicit resume outcome |
| Corrupted index.db | Discard and rebuild; it is disposable derived state |
| Corrupted kairos.db | Recover from backup plus journal; original preserved for diagnostics |
| Worktree path deleted externally | Mark missing; run repair/salvage; never silently recreate over data |
| Disk full | Stop nonessential writes; preserve recovery journal; surface exact quota |

### 5.2 Performance budgets (provisional targets, never caps; re-baselined after Phase 0 on named hardware)

| Workload | Gate | Method |
|---|---|---|
| 1/10/30 idle shells, one window, four visible panes | Kairos CPU < 3% of one logical core over 5 min | Whole-process-tree CPU ÷ wall time; provider processes excluded and reported separately |
| Focused input during output load | p95 input-to-visible-echo < 50 ms | Timestamped echo workload + renderer tracing on a 60 Hz display |
| Attention/status | p95 committed-event-to-client-display < 300 ms | Shared correlation IDs, monotonic interval timing |
| 30 sessions, four visible | Kairos footprint < 1 GiB | Platform process memory + separate GPU reporting; 200 columns, 2,000 retained lines. Hidden-pane cost reported separately: 26 hidden sessions hold a model and no renderer or GPU resources |
| Reconnect after UI kill | Focused pane usable < 1 s; remaining views progressive | Verifies state fidelity, not just latency |
| Output flood | Hard bounds hold; cancellation responsive | Per-pane floods, slow/disconnected readers, zero silent parser data loss |
| Persistence | No acknowledged state loss; no broken foreign keys | Fault injection between mutation, event, receipt, and external-operation phases |
| Packaging | Installer < 300 MiB; cold start < 3 s | Named reference hardware (macOS: Mac16,8 M4 Pro 24 GB; Windows and Linux measured in Phase P) |
| Scoped data (B1) | < X tokens avg injected per launch (provisional 800); ≥ 97% placement accuracy | M10 continuous measurement; labeled placement corpus |

Memory targets are feasibility thresholds, not excuses to grow into; the maintainer confirmed 2026-11-06 that every numeric limit is a target, not a cap. Fixed overhead and per-session growth are recorded separately. The older six-megabyte-per-pane estimate is explicitly not inherited. No threshold changes after results appear without a logged reason.

### 5.3 Data classification

| Class | Examples | Storage rule |
|---|---|---|
| public/project | paths, task labels, status | normal state |
| sensitive source | file content, diffs, terminal output | local workspace/artifact store; excluded from exports by default |
| secret | tokens, keys, env secrets | OS credential store only; opaque references in the database |
| audit | approvals, destructive commands, cleanup receipts | append-only event journal |
| cache | indexes, thumbnails | disposable, rebuildable |

### 5.4 Concurrency and scheduling

- Separate executors: UI foreground, async I/O control, bounded CPU (parsing/indexing), blocking subprocess/filesystem, and the database writer. Parser, Git, SQLite, compression, and image work never run on the UI thread or the coordinator's control loop.
- Priority order: interactive input/paint > visible terminal/editor > explicit user command > active agent work > indexing/enrichment > metrics/cleanup. Priority is scheduling, not semantic authority; a low-priority process still holds its locks to a safe cancellation point.

## 6. Repository and module layout (planned monorepo)

```text
kairos/
  package.json                  # exact pins; workspaces
  apps/
    desktop/                    # Tauri shell (M13): src-tauri/ Rust core; web renderer (M14-M20)
    remote-web/                 # phone PWA served by the M12 gateway
  services/
    kairosd/                    # coordinator (M1, M3-M12 domain services)
    kairos-pty/                 # PTY host (M2); Rust/portable-pty selected 2026-11-12
    kairos-term/                # headless model process (M3); supervised by kairos-pty
  packages/
    ksp/                        # protocol schemas, framing, validation (M4)
    terminal-state/             # TerminalStateAdapter (M3)
    domain/                     # IDs, state machines, commands, events
    storage/                    # better-sqlite3 worker, migrations, backup (M5)
    context/                    # context files, scoped data (M6)
    library/                    # artifacts, retention, export (M7)
    analytics/                  # usage events, aggregates, benchmarks (M10)
    reports/                    # report engine (M11)
    git/                        # Git CLI operations, worktree lifecycle (M9)
    providers/                  # adapter interface, Codex adapter, generic PTY adapter (M8)
    remote/                     # Tailscale adapter: detection, Serve session, setup checks (M12)
    sync/                       # change log, HLC, peer exchange, file manifest (M21; planned)
  conformance/                  # PTY host suite, terminal fidelity corpus
  benchmarks/                   # performance + token fixtures and harnesses
  migrations/
  docs/
    technical-design-master-plan.md   # this file
    modules/                    # per-module design documents (spawned from here)
    evidence/                   # evidence notes and the index of planning sources
```

Dependency rules: domain types never import the desktop shell (Tauri), Git, SQLite, or provider SDKs; API messages map at the boundary (database rows are not API types); services communicate through typed commands/events, never by reading each other's tables; the UI imports API clients and view models, not service implementations.

## 7. Development phases and gates

Adapted from the ratified implementation order (FOC-079 §7) to the MVP scope. These are planning phases, not delivery dates.

| Phase | Outcome | Exit gate |
|---|---|---|
| 0 — Feasibility | PTY host conformance suite (node-pty vs portable-pty) on macOS; terminal snapshot fidelity corpus; unsigned macOS packaging spike (signing moves to Phase 5); Tauri shell port and re-qualification (outline 0.7); scoped-data accuracy harness | On macOS: UI-exit survival, cell-by-cell snapshot fidelity, cancellation, resource measurements, provisional PTY host selection; B1 corpus harness runs; Tauri shell gates pass on WKWebView (outline 0.7) |
| 1 — Usable slice | Project/task selection, one native agent terminal (Codex adapter), central context files, scoped data (B1, B2), token analytics capture (B6), attention, CLI receipts | Same workflow green on macOS with stable identities |
| 2 — State ownership | SQLite domain services (B10), KSP v1 frozen (B9), backup/restore drills, fault-injection suite | Parity, concurrency, crash, backup/restore, unknown-field preservation |
| 3 — Workbench | Dockview modes, agent panes (F1), sidebar tracker (F3), file browse/edit (M17), diff review, library views (B3), notifications (F2), canvas (F4) | Four-panel move test; 30-session workload without polling storm; prototype loop end-to-end |
| 4 — Reports and remote | Reports R1-R4 (M11), Tailscale remote attach (B5, M12) | Benchmark suite gates CI; remote pairing/authorization/revocation verified |
| 5 — Hardening | Retention sweeps, export drills, performance re-baseline, macOS Developer ID signing, notarization, update feed, and real auto-update drill (moved from Phase 0, the maintainer, 2026-11-11) | Section 5.2 budgets measured green on Mac16,8; a signed, notarized build passes M13-C1, C2, C6, and C13 |
| P — Cross-platform validation (pre-launch, unscheduled) | Windows and Ubuntu reference lanes, signing, conformance, snapshot fidelity, packaging, service survival, usable slice, and budgets | Every phase gate above green on Windows 11 x64 and Ubuntu 24.04/26.04 x64; PTY host selection reconfirmed. Blocks public launch |

Platform-seam rule: until Phase P runs, new code keeps every OS-specific behavior behind the platform interfaces in section 2.3. Work may be tested on macOS only, but it must not assume macOS.

Early-start note (the maintainer, 2026-11-15; extended 2026-11-16 twice and 2026-11-18): outline items 1.1 (KSP v1 core) and 1.2 (SQLite worker), then 1.3 (identity spine) and 1.4 (central context files), then 1.6 (Codex and generic PTY adapters), then Phase 2 item 2.1 (P3 mutation, event and receipt hardening) and the Phase 2 items whose deps are met, then the rest of Phase 1 (1.7, 1.8, 1.9, 1.10, and 1.9a once its deps land; 1.7 on the current placement engine, with 1.5's 97% gate blocking only 1.11), start before the Phase 0 exit gate and the Phase 1 go/no-go. The Phase 1 and Phase 2 exit gates are unchanged and still require both. Every other Phase 1 item still waits for the go/no-go.

Codex-first note: the generic PTY adapter covers other CLIs from Phase 1; Claude Code, Kimi, Grok, Copilot, and Gemini full adapters follow the adapter interface without redesign.

## 8. Decision register (traceability)

| Decision | Value | Source of authority |
|---|---|---|
| OS/CPU matrix | Tiered; macOS 15+ arm64, Win 11 x64, Ubuntu 24.04/26.04 x64 release-blocking | The maintainer, plan.md Desktop |
| Windows and Linux validation timing | Deferred to unscheduled pre-launch Phase P; phases 0 to 5 gate on macOS; cloud subscription needs the maintainer's clearance | The maintainer, 2026-11-06, KAI-003 |
| Open-source install | Installing from an ordinary clone on macOS, Linux and Windows is built before Phase P and checked in small containers; Phase P still validates on real systems. The walkthrough has an optional GitHub sign-in (`gh`). A failed install or agent sign-in can be filed as one redacted public issue from the user's account, only after the user agrees once or each time | The maintainer, 2026-12-16, KAI-240; the consent rule is the orchestrator's choice |
| Hosted CI timing | The repository is public, so a basic hosted check runs `ci:fast` on every pull request, on `ubuntu-24.04` and `macos-15` (`.github/workflows/pull-request.yml`). The full hosted lanes stay saved in the repository, inactive, until the maintainer enables them. A local CI script on Mac16,8 is the interim gate, and "CI" in this plan means that script until then. Every commit runs the 120-second `ci:fast` smoke gate; lane branches gate on `ci:quick`; the full `ci:local` runs once per merge batch; a failed commit re-runs only with a stated reason; non-timing nights run the full chain and queued heavy jobs. Reviewed merges and pushes may accept slight contention-related timing failures with raw failure and commit/run evidence retained; no repeat-to-green requirement, no weakening of tests or timeouts, and correctness/unknown/unexecuted results remain separate | The maintainer, 2026-11-06, KAI-012; amended 2026-11-18, KAI-021; timing-only delivery allowance the maintainer, 2026-11-21; per-commit `ci:fast` the maintainer, 2026-11-30, KAI-101; pull request check the maintainer, 2026-12-16, KAI-240 |
| Desktop shell | Tauri 2 replaces Electron 45.2.3; system webview (WKWebView gates phases 0 to 5); Rust core owns KSP sockets and relays allowlisted frames; web front end unchanged | The maintainer, 2026-11-23, KAI-073 |
| Packaging | Tauri bundler + `tauri-plugin-updater` (was electron-builder + electron-updater until 2026-11-23); per-user installs on macOS and Windows; deb needs admin on Ubuntu; ad hoc signed on the development Mac through Phase 4; Developer ID signing and notarization in Phase 5 (outline 5.4) | The maintainer, plan.md Desktop; D5 (KAI-005), 2026-11-06; signing timing the maintainer, 2026-11-11; shell change the maintainer, 2026-11-23, KAI-073 |
| Resource targets | FOC-079 gates as provisional targets, never caps; measure first, re-baseline after Phase 0 | The maintainer, plan.md Desktop (C or A); targets-not-caps confirmed 2026-11-06 |
| Dependency versions | Exact pins + lockfile | The maintainer, plan.md Desktop |
| Editing languages | language-data lazy loader; tested core list; no LSP in v1 | The maintainer, plan.md Editing |
| File limits | 2 MiB / 16 MiB tiers; >10k-char lines plain | The maintainer, plan.md Editing |
| Draft recovery | Service-owned drafts keyed by workspace/path/revision | The maintainer, plan.md Editing |
| Conflict UX | Auto-merge non-overlapping, then block+Compare (differs from recommendation B) | The maintainer, plan.md Editing |
| Default layouts | Supervise / Review / Prototype; Supervise default; Supervise is the per-task agent multiplexer (KAI-107), agents only: other views open in Review (KAI-123); tmux-style pane layouts, drag-and-drop panes, and a per-pane resolve button (KAI-125) | The maintainer, plan.md Layout; KAI-107 2026-11-30; KAI-123 2026-12-03; KAI-125 2026-12-03 |
| Focus rules | Kairos command registry; notifications never steal focus | The maintainer, plan.md Layout |
| Panel lifetime | Previews `always`, rest `onlyWhenVisible` | The maintainer, plan.md Layout |
| Popouts | In-window only for v1; compact queue as separate window | The maintainer, plan.md Layout |
| Terminal capabilities | Declared set; OSC 8/titles live-only; images/OSC 52 off | The maintainer, plan.md Terminal view |
| Renderer fallback | WebGL visible-only, DOM fallback, force-DOM setting | The maintainer, plan.md Terminal view |
| Session engine | Split PTY host + TS coordinator; conformance-suite selection | The maintainer, plan.md Session engine (D) |
| Terminal state engine | Headless xterm + serialize behind adapter; repair before replacing | The maintainer, plan.md Terminal recovery |
| Snapshot fidelity | Declared conformance set + corpus; eight named items restored, four approximate | The maintainer, plan.md Terminal recovery; D3 (KAI-005), 2026-11-06 |
| Crash guarantees | Layered; automatic resume after a restart or host loss (setting, default on), explicit resume otherwise; no replay; C/D deferred | The maintainer, plan.md Terminal recovery; KAI-159, 2026-12-07 |
| Storage driver/schema/durability/backup/migrations | better-sqlite3; one kairos.db + index.db; WAL FULL + fullfsync; online backups; service-owned migrations | The maintainer, plan.md Operational storage |
| Indexing | ripgrep for source; FTS5 for tasks/documents in index.db | The maintainer, plan.md Documents |
| Retention | pinned/task/cache classes + two user toggles | The maintainer, plan.md Documents |
| Export | Per-task bundle, JSON + files + hash manifest, secret-scanned | The maintainer, plan.md Documents |
| Reconciliation | Disk wins for authored files; DB holds path+hash | The maintainer, plan.md Documents (tentative; open question logged) |
| FQ adoption | Clean break; import is a separate fenced tool (differs from recommendation B). Built for the development process only: the explicit, fenced `development.import_fq` (`kairos development import-fq`) stages a Focus Queue project's development process and its linked tasks, rehearsed on copies, backed up first, and quarantining invalid records into a report. A general Focus Queue import stays post-MVP (outline C2) | The maintainer, plan.md Git; narrowed by KAI-110 decision node 1, option A, 2026-12-02 |
| Scheduled agent actions | Native in kairosd: Focus Queue's scheduled launches and one-shot resumes of a pinned live agent. Kept from FQ: claim before dispatch, a latest delivery time, no fallback, two-day history. Departures from FQ: a repeat stays anchored to its first fire time (FQ re-bases it on now); auto-decide and weekly-cleanup jobs are not ported, since Kairos has neither; report schedules join the same timeline. kairosd writes a scheduled prompt only under an audited writer-lease takeover | The maintainer, 2026-12-03 (KAI-128 port request); the departures are KAI-128 lead decisions, logged in the task |
| Cleanup | FQ contract + preview step | The maintainer, plan.md Git |
| Recovery | Operation journal | The maintainer, plan.md Git |
| Initial providers | Codex only full adapter in v1; generic PTY adapter for the rest (differs from recommendation B) | The maintainer, plan.md Agents |
| Capability coverage | Runtime manifest per provider/version/OS | The maintainer, plan.md Agents |
| Status truth | Source-ranked observations with expiry | The maintainer, plan.md Agents |
| Terminal model location (D1) | `kairos-term`, a separate process owned and supervised by the PTY host | The maintainer, D1 (KAI-005), 2026-11-06 |
| Daemon runtime and topology (D2) | Standalone Node 24.22.2; the PTY host is its own service unit | The maintainer, D2 (KAI-005), 2026-11-06 |
| Snapshot restoration set (D3) | Adapter restores the eight guaranteed items (mouse encoding 1006/1016, scroll region, cursor visibility, synchronized output, saved cursor, charsets G0-G3, cursor style, tab stops); four approximate by name; hyperlinks and titles live-only; images and OSC 52 off; a tier moves only by master plan amendment with the maintainer's approval | The maintainer, D3 (KAI-005), 2026-11-06 |
| Scoped data launch cap (D4) | Per-scope byte budgets kept (2,000 / 3,000 / 2,000 B); deterministic per-launch selection with a hard cap H; X starts at 800 and H at X - 1 as ordinary config defaults, not ratified gates | The maintainer, D4 (KAI-005), 2026-11-06 |
| Linux install and sandbox (D5) | deb is the supported Ubuntu path (admin at install and every update); AppImage best effort with sandbox state reported; the no-admin guarantee covers macOS and Windows; an AppImage that disables the sandbox (`--no-sandbox`) never ships, as a hard rule (Electron form: `appImage.executableArgs: []`); tested at Phase P: P.4. The web sandbox is off by default in both packages (WebKitGTK turns it on only when the app asks). A GitHub pre-release of either may ship that way if its release notes and the app say so; Linux is not called supported until the deb runs with the sandbox on. No switch that disables it is ever passed | The maintainer, D5 (KAI-005), 2026-11-06; pre-release exception 2026-12-21 (KAI-290) |
| Limits policy | Every numeric limit is a provisional target for experimentation, re-baselined with evidence at outline 0.6 and 4.3; no token-usage or hardware caps, only targets; a threshold never changes after results appear without a logged reason | The maintainer, 2026-11-06, KAI-005/KAI-012 |
| Layer-scoped failure rule | A hard failure stops only the dependent outline items in its layer; unrelated layers proceed, and the maintainer is asked before all of Phase 1 halts | The maintainer, 2026-11-06, KAI-005/KAI-012 |
| Agent lifecycle stages | `backlog → idea → planning → implementation → testing → refinement → deployment → qa → deployed-verification`, artifact-derived; runtime session states subordinate | The maintainer, Agent Output Contract (Docs/output-design/agent-output-contract.md) |
| Daemon/process split reasoning | Crash boundaries drive process boundaries | FOC-079 §2-3 |
| Protocol wire format | Length-prefixed frames; JSON control + binary terminal; versioned handshake | FOC-079 §4 |
| Event journal, not event sourcing | Normalized tables + append-only journal | ECC design §4.5 |
| Trust zones / capabilities / secret broker | Zones, R0-R4 risk classes, JIT secret resolution | ECC design §19 |
| Tailscale as transport only | ADR-015 | ECC ADR ledger |
| Multi-host sync topology (M21 D1) | Peer sync over Tailscale: per-host `kairos.db`, trigger-captured change log, per-field last-writer-wins by HLC, gossip pull over the M12 gateway's `peer` role; home hub, GitHub-repo mailbox, and hosted sync service rejected | The maintainer, 2026-12-11, KAI-193 |
| Joining a Mac to the peer set (M21 D2) | Same GitHub account and Tailscale owner make a Mac discoverable; one approval with a matched six-digit code on a member Mac admits it; GitHub alone never authorizes (ADR-015 kept) | The maintainer, 2026-12-11, KAI-193 |
| Scoped data mechanics | Byte budgets, atomic locked writes, dedup, 0600 | Focus Queue ScopedDataPlacement |
| Token analytics mechanics | Append-only events, chars/4 estimate, provider transcript scan, Claude cached-token rule | Focus Queue PromptUsageMetrics + AgentTranscriptUsage |
| Library mechanics | Content-addressed blobs, device identity excluded from export, architecture cards | Focus Queue DurableLibrary + LOCAL_LIBRARY.md |
| Canvas loop | open/await/typing/end + Save and Finish JSON hand-back | Focus Queue UICanvas |
| Raw-stream-only protocol (FOC-069 Draft 2) | **Rejected**: incoherent with bounded-snapshot recovery | fq-plan-cross-analysis §2 |
| GPUI client | **Deferred** for v1: no embedded webview, editor, terminal, or mobile path; may return later as a second native KSP client | FOC-079 §8; re-evaluated the maintainer, 2026-11-23, KAI-073 |
| WSL-as-native, cell-delta protocol, graph DB, Monaco v1 | **Rejected/deferred** | FOC-079 §8; plan.md |
| Library ownership | M7 resources belong to a project and optionally one of its modules; a task is provenance (`origin_task_id`) and draws a view (project-wide, its linked module, that module's design file, its own commits). Migration `0018-library-project-scope`; bundle format v2 | The maintainer, 2026-12-02, KAI-115 ("tasks are ephemeral, projects are not") |
| Worktree cleanup on task completion | Resolved, cancelled or archived: every worktree goes at once. No uncommitted changes: removed, with unintegrated commits kept on the branch and an archive ref. Uncommitted changes: saved to the archive ref, build output deleted, the folder moved to the Mac Trash. Back in the queue: unintegrated work is restored at its path. A finished task's idle agent (`waiting_input`) exits when done, never mid-turn. Replaces KAI-189's 48-hour hold and 5-day trash | The maintainer, 2026-12-18, KAI-317 (M9 section 6.4) |
| Database copies | One live database per device. `backups.enabled` (Settings › General, default off) keeps one daily copy. Pre-migration and drain copies are deleted once the migration or install succeeds. Replaces 7 daily, 4 weekly and every pre-migration copy | The maintainer, 2026-12-18, KAI-317 (M5 section 7.1) |

## 9. Open decisions and risks

| Item | State | Owner / gate |
|---|---|---|
| PTY host implementation (node-pty vs portable-pty) | **Decided 2026-11-12: Rust/portable-pty** (the maintainer; [SC13 memo](../conformance/pty/SELECTION.md)). Under the rule (Node unless Rust passes a gate Node fails), G4 decided it: Rust 92 MiB, Node 452 to 456 MiB against a 200 MiB cap. M2-C22 exit flags: rule G+E (Rust session keeper; a host that cannot verify reports `null` after any paused read). Open before Phase 0 exit: Rust G2 on the keeper host, G4 rerun counting keeper memory, G5, G6, G16 (memo, "Not yet measured") | Provisional on macOS; Phase P: P.2 reconfirms, and a ConPTY failure can reopen it |
| Resource targets final values | Provisional targets only, never caps (the maintainer, 2026-11-06) | Phase 0 re-baseline on named hardware (outline 0.6) |
| Windows and Linux test lanes | Deferred. Physical or cloud is decided at Phase P entry; cloud VMs cannot meet the 60 Hz method | The maintainer / Phase P entry; blocks public launch only |
| Apple identity lead time | Deferred to the latest safe point: enroll at Phase 5 entry so the identity exists before outline 5.4. Apple has external lead time, and enrollment may need separate approval | The maintainer, 2026-11-11; blocks outline 5.4 only |
| Update feed host | Deferred with signing. Drills use a loopback feed until then; KAI-008 logged the options (recommended then: a public releases-only GitHub repo; proposed since the repository became public: its own GitHub Releases, KAI-290). A GitHub change or purchase needs the maintainer's clearance | The maintainer, 2026-11-11; decide before outline 5.4 |
| Local-only CI | Accepted risk: one machine, no server-side merge block, and results tied to the local toolchain. Reviewed merges and pushes follow the recorded local CI policy and timing-only delivery allowance in section 8; correctness failures, unknown failures, hangs, and missing or unexecuted checks receive no waiver | Ends when hosted CI returns |
| Late Windows or Linux defects | Accepted risk: ConPTY or Ubuntu sandbox problems surface late and may reopen PTY host selection or packaging | Phase P; optional hosted CI signals reduce it |
| Scoped-data X token value | Provisional 800; tunable; the launch cap H (default X - 1) follows X; both are ordinary config values, not ratified gates | M10 measurement; re-baselined from real placements at outline 4.3 |
| Ubuntu deb sandbox and update prompts | WebKitGTK web processes were expected to run sandboxed from the Tauri deb; measured off in the deb and the AppImage on 24.04 (KAI-290, 2026-12-21, M13 section 9.2); whether `tauri-plugin-updater` can update a deb install is open; 26.04 is not verified (the electron-builder AppArmor profile assumption retired 2026-11-23, KAI-073) | Phase P, outline P.4 |
| Authored vs generated context authority | Disk wins for authored; open whether DB should own generated files | M6 module document |
| WebGL context cap behavior | WebKit (macOS) and WebView2 caps unverified; DOM fallback covers it | Outline 0.7 on WKWebView; Phase 3 terminal gate (outline 3.2); Phase P for WebView2 and WebKitGTK |
| Webview engine differences | Accepted risk (the maintainer, 2026-11-23, KAI-073): three engines instead of one. macOS gates on WKWebView; WebView2 and WebKitGTK defects surface in Phase P and may need per-engine workarounds | Outline 0.7 (WKWebView); Phase P, outline P.4 |
| Tauri shell port | Not started. Re-proves the 0.3 packaging gates, tests the updater on an ad hoc build (a bundle swap proves the daemon half if it refuses), KSP channel throughput under flood, and xterm.js WebGL and IME on WKWebView. App-side budget rows (installer size, cold start, app memory) are re-measured on Tauri against unchanged targets; daemon-side 0.6 figures and the 2026-11-18 Phase 1 GO stand, because the daemons do not change | Outline 0.7; gates 1.9a and the Phase 0 exit |
| Conflict auto-merge error rate | Decision C accepted with measurement attached | Editing gate in Phase 3 |
| Codex hooks trust review | Done (KAI-026, Codex 0.165.0). The maintainer chose B on 2026-11-15: ship with the trust review's mitigations M1-M10 (KAI-026 §5), hooks off by default until its live tests E1-E4 pass; evaluate the app-server stream after its test E5. Amended by KAI-088 decision D1 (the maintainer, 2026-11-24): mitigation M5 lets the hook client forward the user's typed `UserPromptSubmit` input as `user_prompt`, byte-capped, and no other text; kairosd keeps it out of observations (M8 section 8.1). KAI-156 (2026-12-15) re-ran E1, E2 and E4's trust check on Codex 0.177.4 and enabled hooks for `>=0.177.0 <0.178.0`; a launch on an unreviewed version runs without hooks and permission flags, and says which requested options will not apply (M8 section 7.3) | Phase 1 (outline 1.6) |
| Kimi full adapter via `kimi acp` | Not tested | Post-MVP provider wave |
| Sandbox-per-session (B7 future) | Explicitly post-MVP; design states per-platform limits | Post-MVP security milestone |
| Notification channels (M20) | iMessage bridge is macOS-only and depends on the user's Messages configuration; SMTP email needs stored credentials via the secret broker; both default off | Phase 3 notification gate |

Standing risks carried from the ECC register, applied to Kairos scope: worktree cleanup losing work (mitigated by preview + trash staging + archive refs); SQLite WAL issues (mitigated by bundled fixed version + startup assertions); indexing harming interactivity (low-priority cancelable indexer); secret leakage through logs/artifacts (canary tests + JIT broker); prompt injection turning content into privileged action (policy outside agents, capability checks at the service boundary); product attempting spatial UI before backend facts are real (spatial stays future scope).

## 10. Appendix — evidence disposition

| Source document | Disposition |
|---|---|
| plan.md planning baseline + the maintainer's decisions (2026-11-05) | **Adopted as law**; this document encodes it |
| prd.md draft baseline | **Updated** by this consolidation; see new prd.md |
| fq-stack-and-storage-decision.md (FOC-079, 2026-10-27) | Adopted as the architecture blueprint; archived with provenance |
| fq-dockview-scope.md (FOC-079) | Adopted for M14; archived |
| fq-plan-cross-analysis.md (FOC-079) | Rationale preserved; archived |
| fq-cross-platform-draft-2.md (FOC-069) | Comparison input; raw-stream-only and Rust-mandatory claims rejected; archived |
| ecc-ide-architecture-decisions.md (2026-07) | Invariants adopted (ADR-006/007/010/015 etc.); Rust/GPUI scope not adopted; archived |
| ecc-ide-technical-design.md (2026-07) | Module patterns adapted to Electron/TS scope (event journal, trust zones, recovery, performance engineering, completion contract); archived |
| ecc-terminal-infrastructure-comparison.md (2026-07) | Contracts borrowed (hooks-first, writer leases, session survival); archived |
| ecc-ide-product-boundaries.md (2026-07) | Boundary language adapted to Kairos scope; archived |
| ecc-ide-risk-register.md (2026-07) | Applicable risks carried into section 9; archived |
| original-ide-vision-summary.md (2026-07) | Inspiration; spatial/multi-device items recorded as future scope; archived |

All eleven sources are kept privately, unchanged; `docs/evidence/README.md` lists them.
