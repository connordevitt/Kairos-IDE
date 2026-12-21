# Kairos development plan outline

**Status:** draft outline, 2026-11-05. Derived from `technical-design-master-plan.md` §7 (development phases and gates), §3 (modules M1–M20), §4 (pipelines P1–P12), §5 (cross-cutting contracts), and §9 (open decisions and risks). This is a sequencing and task-spawning outline, not a ratified authority: where it disagrees with the master plan, the master plan wins.

**Platform timing (the maintainer, 2026-11-06).** Windows and Linux testing is deferred to the unscheduled Phase P below. Phases A and 0 to 5 gate on macOS only. Phase P blocks public launch and nothing before it. **Install work started early (the maintainer, 2026-12-16, KAI-240):** the parts of P.2, P.4 and P.5 that let a stranger install from the open-source repository, checked in small containers instead of VMs. Phase P's gates are unchanged.

**CI timing (the maintainer, 2026-11-06).** Hosted GitHub CI is parked until GitHub Pro or a repo visibility decision. Until then, "CI" in this outline means the local CI script on Mac16,8.

**How to use this document.** Each lettered/numbered leaf below is a candidate Focus Queue task. Spawn tasks top-down: planning-completion items first, then Phase 0, then phases in order. A phase does not start until the previous phase's exit gate passes, except Phase P, which starts when the maintainer schedules it. Every leaf cites the master-plan sections that bound its scope; the task's What/Why/How should quote those sections rather than restate them.

**Conventions.**
- `Gate:` = the measurable exit criterion the task must satisfy (from the master plan's MVP contract or §5.2 budgets).
- `Deps:` = outline items that must complete first.
- `Docs:` = module design documents (M-series) that must exist before the work starts.

---

## A. Planning completion (pre-Phase 0)

The master plan's stated active work items. No implementation in this stage.

- **A1. Author module design documents M1–M12 (backend).**
  Scope: one document per module from master plan §3; each defines specified endpoints (from M4's API groups) and per-module success criteria refined from §1.1 gates. Must not contradict the master plan.
  Deps: none. Parallelizable per module; suggested order M4, M5, M8, M9 first (they bound the most other designs).
- **A2. Author module design documents M13–M20 (frontend).**
  Scope: as A1, for M13–M20. Suggested order: M14, M15, M17 (Phase 1 and 3 critical path).
  Deps: none. Parallelizable with A1.
- **A3. Resolve open design questions owned by module documents.**
  Scope: authored-vs-generated context authority (M6 doc); conflict auto-merge measurement plan (M17 doc); notification channel configuration shape (M20 doc). See master plan §9.
  Deps: owning module document drafted.
- **A4. Prepare the macOS reference.**
  Scope: Mac16,8 M4 Pro 24 GB is the only reference machine for phases 0 to 5. Deliver its quiet-state protocol and pre-run check. The Apple Developer ID identity moves to 5.4 (the maintainer, 2026-11-11). Windows and Linux lanes and signing move to P.1.
  Deps: none. Gate: pre-run check demonstrated refusing and passing.
- **A5. Schedule Phase 0 and stand up CI skeleton.**
  Scope: monorepo scaffold per master plan §6 (apps/, services/, packages/, conformance/, benchmarks/, migrations/), exact dependency pins per §0 stack table, lockfile, and a local CI script on Mac16,8 as the required gate. The hosted workflow stays saved in the repository, inactive, until hosted CI returns. No product code.
  Deps: none (can precede A1–A2). Gate: the local CI script passes from a clean clone on macOS.

---

## Phase 0 — Feasibility

Master plan §7 exit gate: UI-exit survival, cell-by-cell snapshot fidelity, cancellation, resource measurements, justified PTY host selection, B1 corpus harness running, and the Tauri shell gates on WKWebView (0.7). All §5.2 figures remain budgets until re-baselined here.

**Spawned 2026-11-05 as Focus Queue tasks KAI-003 to KAI-011.** KAI-003 covers A4 plus signing identities, KAI-004 covers A5, and KAI-005 covers the Phase 0 subset of A1 and A2. KAI-006 to KAI-011 are items 0.1 to 0.6 in order. Each task's `plan.md` holds its requirements and success criteria, and it supersedes the matching entry below. The master plan still wins over both. The differences and their reasons are in `phase-0-task-series.md` in the KAI-002 evidence folder.

**Shell change (the maintainer, 2026-11-23, KAI-073).** Tauri 2 replaces Electron as the desktop shell. Item 0.7 ports the shell and joins the Phase 0 exit gate; it also gates 1.9a. Items already started under the 0.6 exceptions continue.

- **0.1. PTY host conformance suite (node-pty vs portable-pty).**
  Scope: `conformance/` suite covering spawn/write/resize/exit/terminate, written so the ConPTY and Linux cases can run unchanged in P.2. Modules: M1, M2.
  Deps: A5. Docs: M1, M2. Gate: both candidates measured on macOS; provisional selection justified (Node default unless Rust passes a gate Node fails; tie favors less integration code).
- **0.2. Terminal snapshot fidelity corpus.**
  Scope: headless xterm + addon-serialize behind `TerminalStateAdapter`; corpus of vim, less, htop, Codex, Claude Code, fragmented CSI/OSC/DCS, resize/reflow, wide characters, terminal queries; SGR mouse encoding (mode 1006) restoration check. Modules: M3, M2.
  Deps: A5. Docs: M3. Gate: restored vs headless grids compare cell by cell; if fidelity fails, repair the adapter first (never fall back to a raw byte ring buffer).
- **0.3. Packaging spike (unsigned; completed on Electron by KAI-008).**
  Scope: electron-builder 26.18 + electron-updater; ad hoc signed DMG and ZIP with the real daemon payload; versioned per-user staging; update and uninstall drills on the development account. Developer ID signing, notarization, the clean-account install, the update feed, and the real-updater install move to 5.4 (the maintainer, 2026-11-11). NSIS, deb, and AppImage move to P.4. Its evidence is historical since Tauri 2 replaced Electron; 0.7 re-proves these gates on the Tauri build (the maintainer, 2026-11-23, KAI-073). Modules: M13.
  Deps: A5. Docs: M13. Gate: installer < 300 MiB and cold start < 3 s measured on Mac16,8; the update drill leaves running daemons untouched.
- **0.4. Scoped-data accuracy harness.**
  Scope: labeled placement fixture corpus for B1 (correct scope, correct target, dedup intact, authored content never overwritten); measurement harness feeding the ≥ 97% gate; provisional X = 800 token budget instrumentation. Modules: M6, M10.
  Deps: A5. Docs: M6, M10. Gate: corpus harness runs and reports accuracy/token metrics (placement engine itself lands in Phase 1).
- **0.5. UI-exit survival spike.**
  Scope: minimal kairosd + kairos-pty pair; prove agents survive UI exit and coordinator restart on macOS; LaunchAgent install from a versioned per-user folder. User logon task and systemd user unit move to P.5. Modules: M1, M2, M13.
  Deps: 0.1. Docs: M1, M2, M13. Gate: conformance suite green on macOS.
- **0.6. Phase 0 re-baseline.**
  Scope: run §5.2 budget table measurements on Mac16,8; re-baseline provisional ceilings; update master plan §5.2 and §9 entries (resource targets, PTY decision).
  Deps: 0.1–0.5, A4. Gate: re-baselined budgets committed; KAI-011 presents the measured evidence and the maintainer's Phase 1 go/no-go decision is recorded. Exception (the maintainer, 2026-11-15; extended 2026-11-16): items 1.1 and 1.2, then 1.3 and 1.4, then 1.6, start before the go/no-go; every other Phase 1 item still waits for it, and 1.11 still requires it. Extended 2026-11-18 (the maintainer): Phase 2 starts with 2.1 before the go/no-go (2.2 to 2.5 follow their deps; 2.6 still waits for 1.7 and 1.9a), and a fresh agent QAs the merged Phase 1 items; 2.7 still requires the go/no-go. Extended again 2026-11-18 15:05 (the maintainer): 1.7, 1.8, 1.9 and 1.10 start now and 1.9a when 1.7, 1.9 and 1.10 land; 1.7 builds on the current placement engine, and the 1.5 97% gate blocks only 1.11. Since 2026-11-23, 1.9a also waits for 0.7 (the maintainer, 2026-11-23, KAI-073).
- **0.7. Tauri shell port and re-qualification.**
  Scope: replace the Electron main process with the Tauri Rust core (`apps/desktop/src-tauri`): daemon discovery and start through kairos-services, runtime staging, the KSP relay with the Phase 1 allowlist, capabilities and CSP, the unprivileged preview surface choice, tauri-plugin-updater and tauri-plugin-notification. Re-run the 0.3 packaging gates and drills on the Tauri build. Move the real-xterm fidelity runner (formerly `conformance/terminal/electron/`) onto the Tauri build, so tests exercise the shipping webview; then remove the Electron dev dependency. The Electron SC6 survival rig (the four-pane reattach client) was retired, not ported: KAI-062's Tauri UI-kill reconnect harness (`apps/desktop/test/live/m15-uikill-reconnect.mjs`) replaces it, and its November 2026 results stay as history (the maintainer, 2026-12-03). Choose the UI test driver for WKWebView (Tauri documents an embedded WebDriver server for macOS; `tauri-driver` covers only Windows and Linux; not verified), since M15's desktop-slice suite needs one. Make `@kairos/ksp` browser-safe (today it imports `node:net`, `Buffer`, and `node:fs`) so the renderer can run its codec and client. Re-measure the app-side budget rows (installer, cold start, app memory) against unchanged targets; daemon-side 0.6 figures stand. Qualify on macOS WKWebView: xterm.js WebGL and DOM renderers, IME composition, clipboard, and KSP channel throughput under the terminal flood workload. Pin the Tauri 2.x version with the maintainer's approval. Modules: M13 (also touches M15, M19, M20 surfaces).
  Deps: none (the 0.3 daemon payload and 0.5 survival work already exist). Docs: M13. Gate: installer < 300 MiB and cold start < 3 s on Mac16,8; the update drill and uninstall drill leave running daemons untouched; the webview cannot reach any KSP method outside the allowlist; the preview surface has no IPC access; the qualification list above passes or has logged, owned defects.

---

## Phase 1 — Usable slice

Master plan §7 exit gate: one native agent terminal workflow green on macOS with stable identities.

- **1.1. KSP v1 core: framing, handshake, identity group.**
  Scope: length-prefixed frames, JSON control envelopes with runtime schema validation, binary terminal frames, versioned handshake with capability negotiation; `hello`, `project.list`, `task.get`, `agent.get`; versioned schema files in repo (`packages/ksp`). Modules: M4, M8.
  Deps: A1 (M4 doc), Phase 0 code on `main` (KAI-010's `kairosd`); starts before the 0.6 go/no-go (the maintainer, 2026-11-15). Gate: schema-validated round trip; major mismatch refuses mutation with upgrade guidance.
- **1.2. SQLite worker and minimum schema.**
  Scope: better-sqlite3 in a database worker; WAL, synchronous=FULL, foreign_keys=ON, fullfsync on macOS, one logical writer; core tables (projects, tasks, agents, workspaces, sessions, events, command_receipts, operations, schema_migrations); `observations` follows at 1.6, `usage_events` at 1.8, and `completions` and `attention` at 1.9, each in its own migration; forward-only migration runner. Modules: M5.
  Deps: none before it starts (WP-1, the maintainer 2026-11-15; it also starts before the 0.6 go/no-go, the maintainer 2026-11-15 23:30): it runs alongside 1.1, builds against M5's worker interface and M4's frozen error and receipt shapes on `main`, imports nothing from `packages/ksp` until 1.1 merges, and runs its gate without KSP. Docs: M5. Gate: startup assertions pass; fault-injection baseline shows no acknowledged state loss, no broken foreign keys.
- **1.3. Identity spine: projects/tasks/agents/workspaces/sessions.**
  Scope: UUIDv7-class stable IDs; an agent launched under exactly one task; provider identity distinct from process identity; runtime generations; `domain` package state machines. Modules: M8, M5.
  Deps: 1.2; starts before the 0.6 go/no-go (the maintainer, 2026-11-16). Docs: M8. Gate: B4 criteria — every session/workspace/artifact/token record traces to its task ID.
- **1.4. Central context files (B2).**
  Scope: per-task `plan.md`, `data.md`, `agent-log.md`, `context.json`, `evidence/`; per-project `plan.md`/`prd.md`/`data.md`; user `data.md`; disk authoritative for authored files; database indexes path + hash; rescan on startup/reconnect/watcher gaps. Modules: M6.
  Deps: 1.2; starts before the 0.6 go/no-go (the maintainer, 2026-11-16). Docs: M6. Gate: B2 file layout present and human-readable; disk-wins reconciliation verified.
- **1.5. Live proactive scoped data (B1).**
  Scope: capture pipeline P4 (classify → validate → budget → atomic locked write → projection); fact contract (1–2 sentences, ≤ 200 chars, dedup exact line, byte budgets, 0600, symlink/traversal rejection); one toggle, default on, effective next capture cycle. Modules: M6, M10.
  Deps: 1.4, 0.4. Docs: M6. Gate: ≥ 97% placement accuracy on the corpus; avg injected context < X tokens; toggle verified without restart.
- **1.6. Codex full adapter + generic PTY adapter.**
  Scope: adapter interface and capability manifest (launch, identity, status source, resume, approvals, sandbox per provider/version/OS); Codex full adapter with hooks, built disabled by default and enabled after KAI-026's live tests E1-E4 pass (E2 B, the maintainer 2026-11-15); generic PTY adapter with coarse status for other CLIs; source-ranked observations with expiry. Modules: M8, M2.
  Deps: 1.3, Phase 0 PTY selection; starts before the 0.6 go/no-go (the maintainer, 2026-11-16). Docs: M8. Gate: Codex session launch/status/exit observed end-to-end; unknown stays unknown; status shows source and age.
- **1.7. Agent launch pipeline P1 end to end.**
  Scope: session.create with idempotency key → journal intent → worktree + branch provision (M9 basics: immutable assignment, one worktree per agent per task) → scoped context resolution → launch spec → PTY spawn → hook registration → attached event. Modules: M1, M2, M8, M9, M6.
  Deps: 1.5, 1.6; starts before the 0.6 go/no-go and builds on the current placement engine's interface, with 1.5's 97% gate blocking only 1.11 (the maintainer, 2026-11-18). Docs: M9. Gate: ambiguous spawn reconciles without duplicate agents; failed launch leaves a visible failed session with remediation.
- **1.8. Token usage capture (B6, event side).**
  Scope: `usage_events` append-only capture from adapter/hook events and launch-time chars/4 estimates; Claude/Codex cached-token accounting rules; fire-and-forget safe writes; the status-marker streams (`status.feedback`, `status_feedback`, `status_samples`, `status_expiry_estimates`) that compare shadow status arms with the control arm, scored by the `status-resolver` suite (AP-D5-6). Modules: M10, M5.
  Deps: 1.6, 1.2; starts before the 0.6 go/no-go (the maintainer, 2026-11-18). Docs: M10. Gate: per-task/provider/model/day aggregates queryable; estimates labeled as estimates; launch never blocked by analytics.
- **1.9. Minimal attention path.**
  Scope: semantic attention events appended in the same transaction as state changes; in-app status surfaces render source + age (app surfaces built in 1.9a; CLI surface in 1.10); blocked/waiting_input states raise exactly one attention record; one shared `formatStatus` in `packages/domain` that the CLI and the app both call (AP-D5-4). Device delivery deferred to Phase 3 (M20 full). Modules: M20, M8, M4.
  Deps: 1.6, 1.3; starts before the 0.6 go/no-go (the maintainer, 2026-11-18). Docs: M20 (partial). Gate: completion requires explicit evidence; terminal silence/exit alone never notifies.
- **1.9a. Minimal usable-slice app.**
  Scope: extend the M13 shell that 0.7 ports to Tauri (`apps/desktop`) with the Rust core bridge and KSP relay: the Phase 1 allowlist, the subscribe-then-snapshot load contract, and one KSP connection per terminal view (M13 §9.3 as amended). Add a project and task list with per-agent `StatusView`, open attention counts, host-scoped attention, and a launch action (M16 Phase 1 part). Add one agent terminal view with its header, attached through M3's `ClientBinding` with the DOM renderer (M15 Phase 1 part). Add the "Status wrong?" marker on the agent header and task row, which calls `status.feedback` (AP-D5-6). No Dockview, WebGL, queue operations, or compact window (Phase 3). Modules: M13, M15, M16, M3, M20.
  Deps: 1.7, 1.9, 1.10, 0.7. Docs: M15, M16 (Phase 1 parts), M13 §9.3. Gate: M15-C1 to C10 and M16-C1 to C6; M20-C5 and M20-C7 app rows (HR-D5-1, the maintainer 2026-11-15).
- **1.10. CLI receipts surface.**
  Scope: `kairos` CLI over KSP for session create/attach/list/terminate with command receipts. Modules: M4, M1.
  Deps: 1.7; starts before the 0.6 go/no-go against kairosd's existing session endpoints (the maintainer, 2026-11-18). Gate: retried commands replay receipts, never duplicate effects.
- **1.11. Phase 1 gate run.**
  Scope: full usable-slice workflow (project/task selection in the 1.9a app → launch Codex agent → context injected → status/attention → CLI receipt) on macOS. Deps: 1.1–1.10, 1.9a. Gate: green on macOS with stable identities.

---

## Phase 2 — State ownership

Master plan §7 exit gate: parity, concurrency, crash, backup/restore, unknown-field preservation.

- **2.1. Mutation/event/receipt pipeline P3 hardening.**
  Scope: every mutation one transaction (state + semantic event + command receipt); idempotency keys; durable event cursors with snapshot recovery; priority/backpressure table P0–P3 for streams. Modules: M4, M5.
  Deps: 1.2, 1.1; starts before the 0.6 go/no-go (the maintainer, 2026-11-18). Gate: subscribers resume from durable cursors; P0 traffic never silently dropped under load.
- **2.2. Full schema and domain services.**
  Scope: remaining tables (artifacts, scoped_data, reports, devices); typed columns + foreign keys; no opaque state_json; services communicate via typed commands/events, never each other's tables. Modules: M1, M5.
  Deps: 2.1. Gate: B10 criteria; parity with Phase 1 behavior.
- **2.3. KSP v1 freeze.**
  Scope: complete all nine API groups (Identity, Sessions, Terminal, State, Files, Workspaces, Context, Analytics, Remote stubs); schema versioning rules (minor adds fields, unknown fields ignored and preserved); freeze for v1. Modules: M4.
  Deps: 2.1, A1. Gate: B9; unknown-field preservation test suite.
- **2.4. Backup, migration, and restore (P8).**
  Scope: online backup API, one daily copy only with `backups.enabled` on, pre-migration copies only until the migration passes (KAI-317, 2026-12-18; was 7 daily + 4 weekly + all pre-migration copies under size cap); restore with writers fenced + integrity_check + foreign_key_check + restore report. Modules: M5, M1.
  Deps: 2.2. Gate: restore drill passes; retention cap enforced (the 238-backup/8.9 GB anti-pattern is the test fixture).
- **2.5. Operation journal and restart reconciliation.**
  Scope: record intent → act → record result → reconcile on restart for all filesystem/process/Git side effects; resume/compensate/preserve/require-human choices; ambiguous results stop for review. Modules: M1, M9.
  Deps: 2.2. Gate: fault injection between phases shows no acknowledged state loss; no duplicate agents after ambiguous spawns.
- **2.6. Terminal stream and reattach hardening (P2).**
  Scope: snapshot install + exactly-once tail; tail expiry re-snapshot; writer lease with fencing generation; device-query responses disabled during replay; slow viewers re-snapshot, never stall agents; hidden panes release renderers, keep model. Modules: M3, M2, M15 (headless side).
  Deps: 0.2, 1.7, 1.9a (the focused pane). Gate: reconnect after UI kill usable < 1 s (focused pane); output flood holds hard bounds with zero silent parser data loss.
- **2.7. Phase 2 gate run.**
  Scope: parity, concurrency, crash-recovery, backup/restore, unknown-field suites green. Deps: 2.1–2.6.

---

## Phase 3 — Workbench

Master plan §7 exit gate: four-panel move test; 30-session workload without polling storm; prototype loop end to end.

- **3.1. Dockview workbench host (M14).**
  Scope: `WorkbenchHost` wrapper (only dockview-react importer); panel kind registry; Supervise/Review/Prototype modes; layout persistence (versioned payload in SQLite, coalesced); panel lifetime rules (previews `always`, rest `onlyWhenVisible`); in-window docking only. Gate: layout restores; stale kinds fall back to default.
  Deps: Phase 2. Docs: M14.
- **3.2. Agent panes and terminal view (M15).**
  Scope: hosts the 1.9a terminal view and header in a Dockview panel; adds xterm.js visible terminals; WebGL on visible only with DOM fallback and force-DOM setting; terminal bytes outside React state; write-callback flow control; writer lease input routing; status badges with source + age. Gate: F1 rendering criteria; 30 sessions safe (no WebGL cap crash).
  Deps: 3.1, 2.6. Docs: M15.
- **3.3. Four-panel move test.**
  Scope: live terminal + editable unsaved file + plan + preview moved, resized, hidden, restored, reopened with no agent restart, lost draft, stale terminal dimensions, or layout loss. This is the F1 release gate.
  Deps: 3.2, 3.6 (editor draft path).
- **3.4. Sidebar task tracker (M16).**
  Scope: extends the 1.9a task list into the queue rail; adds durable event stream with snapshot-then-subscribe; ordered tasks, status badges with provenance, attention counts, per-task agent chips; queue ops (reorder, pin, archive); nine-stage lifecycle badges from the Agent Output Contract; compact queue as separate window. Gate: no polling storm at 30 sessions (Focus Queue's 60 s polling is the anti-pattern fixture).
  Deps: 3.1, 2.1. Docs: M16.
- **3.5. File browsing and editing (M17).**
  Scope: file tree; CodeMirror 6 with language-data lazy loader (tested core list); 2 MiB / 16 MiB tiers; 10k-char line rule; service-owned drafts (flush ~1 s, keyed by workspace/path/revision); conflict UX (auto-merge non-overlapping, then Compare / Keep mine / Take disk / Save copy); clean buffers auto-reload. Modules: M17; pipeline P7.
  Deps: 3.1, 1.3. Docs: M17. Gate: drafts survive UI crash and panel moves; merge-error rate measurement live.
- **3.6. Plan, evidence, and library viewers (M18).**
  Scope: rendered Markdown with source toggle; evidence lists led by `data.md`; artifact viewer with hash/size/provenance; architecture context cards with staleness states. Gate: hash-mismatched artifacts render flagged.
  Deps: 3.1, 3.8. Docs: M18.
- **3.7. Diff review surface.**
  Scope: worktree diff against base branch via `@codemirror/merge` in review mode; feeds the completion review surface. Modules: M14, M17, M9.
  Deps: 3.5, 1.7.
- **3.8. Agent resource library (B3, M7).**
  Scope: content-addressed artifact store (SHA-256, temp+fsync+rename before manifest commit); retention classes (pinned/task/cache) + two user toggles; link records; resources owned by the project or one of its modules, tasks drawing from them (the maintainer, 2026-12-02); per-task, per-module, and per-project export bundles with hash manifest; canary-secret test (credentials and scrollback never exported); import validation with fresh device identity. Modules: M7, M5.
  Deps: 2.2. Docs: M7. Gate: B3 criteria; export bundle validates clean.
- **3.9. Rapid UI prototype editor (F4, M19, P10).**
  Scope: canvas sessions (`tasks/<TASK-ID>/canvas/<key>.json`, single writer with a per-key lock; KAI-116 D1); open/await/typing/end loop; unprivileged preview surface (mobile/desktop/custom viewport); Save and Finish hands structured JSON back to the agent; artifact committed to library. Gate: loop completes without privileged IPC reaching preview content.
  Deps: 3.1, 3.8. Docs: M19.
- **3.10. Notifications and attention, full (F2, M20, P11).**
  Scope: per-event-class channel preferences; native OS notifications (default on for completed + blocked); email (SMTP via secret broker) and iMessage (macOS Messages bridge) default off; completion notifications keyed off the M8 completion contract; delivery receipts in the event stream; floods coalesce; focus never stolen. Gate: walk-away scenario verified per channel matrix.
  Deps: 3.4, 1.9. Docs: M20.
- **3.11. Phase 3 gate run.**
  Scope: 3.3 four-panel move test green; 30-session workload without polling storm; canvas loop end to end; conflict auto-merge error rate recorded (feeds §9 decision).
  Deps: 3.1–3.10.

---

## Phase 4 — Reports and remote

Master plan §7 exit gate: benchmark suite gates CI; remote pairing/authorization/revocation verified.

- **4.1. Transcript-side usage scan (P5 second path).**
  Scope: read-only scan of provider local transcripts (Claude `~/.claude/projects/...jsonl`, Codex session files); turns, first-context tokens, peak context, per-day buckets; reconcile with event-side by provider session ID; mismatches surface as data-quality warnings. Modules: M10.
  Deps: 1.8. Docs: M10.
- **4.2. Reports engine (M11, P6).**
  Scope: report definitions, run lifecycle (running/completed/failed/interrupted), cancelable generation at P3 priority, unread tracking, artifacts committed to library with provenance. Modules: M11, M7.
  Deps: 4.1, 3.8. Docs: M11.
- **4.3. Token usage benchmarks (R1).**
  Scope: machine-readable per-fixture token costs (estimated vs provider-reported); Kairos per-launch context overhead; B1 X-token average tracked over time; cache hit rates. Gate: B1's X re-baselined from real placements.
  Deps: 4.2.
- **4.4. Performance benchmarks (R2).**
  Scope: §5.2 budget table as an executable suite on Mac16,8; results with commit, platform, hardware, power mode, fixture digest, variance; CI regression flagging. Gate: suite gates CI.
  Deps: 4.2, A4.
- **4.5. User reports (R3).**
  Scope: on-demand and scheduled human-readable summaries (agent activity, completions with evidence status, attention events, token spend per task/project/day); Focus Queue daily-report pattern (receipts, history, unread). Modules: M11, M20.
  Deps: 4.2.
- **4.6. Latency report (R4).**
  Scope: p50/p95/p99 for input-to-echo, committed-event-to-display, reconnect, snapshot install; shared correlation IDs, monotonic clocks; reported per workload size (1/10/30 sessions).
  Deps: 4.4.
- **4.7. Remote access (B5, M12, P12).**
  Scope: optional remote endpoint off by default; Tailscale/SSH as transport only; short-lived pairing codes; devices table (public key, role, allowed projects, capability ceiling, revocation); remote handshake and capability set (inspect, read diffs/evidence/logs/snapshots, answer approvals, message agents, short-lease terminal attach, notifications); desktop-only restriction for high-risk actions. Gate: pairing, per-workspace authorization, and revocation verified; tailnet membership alone cannot mutate.
  Deps: Phase 3, 2.3. Docs: M12.
  Early start (the maintainer, 2026-11-27, KAI-094 decision D1): built now as four lanes (Tailscale adapter, gateway and pairing, desktop panel, phone PWA); the 2.3 dependency is met by an additive KSP minor. The remote gate still runs at 4.8.
- **4.8. Phase 4 gate run.**
  Deps: 4.1–4.7. Gate: CI benchmark gates live; remote gate green.
- **4.9. Multi-host sync (M21).**
  Scope: peer sync between the user's Macs over the M12 gateway (the maintainer, 2026-12-11, KAI-193, decisions D1 and D2): host identity and peer set with GitHub discovery and one approval; trigger-captured change log with per-field HLC last-writer-wins; owned-record mirrors; task and project folder file sync with append merge and conflict copies; key-collision rename; Devices and sync screen with Add to this Mac; agents on another Mac through their owner host. Lanes L0 contract, then L1 engine, L2 trust and transport, and L4 screen in parallel; L3 files after L1's change-log interface; L5 cross-Mac agents after L2. Modules: M21, M12, M5, M13.
  Deps: 4.7 (gateway and pairing, built). Not part of the 4.8 gate. Gate: M21-C1 to M21-C8, including the two-Mac acceptance run (MacBook and Mac Mini). Docs: M21.

---

## Phase 5 — Hardening and release

Master plan §7 exit gate: §5.2 budgets measured green on Mac16,8; a signed, notarized build passes M13-C1, C2, C6, and C13.

- **5.1. Retention sweeps and export drills.**
  Scope: retention class enforcement (pinned/task/cache) at scale; export-then-delete toggle drill; cleanup.preview/cleanup.execute P9 full contract (archive refs, finished tasks' worktrees removed at once or sent to the Mac Trash (KAI-317), merged-only branch deletion, primary checkout refused). Modules: M7, M9.
  Deps: Phase 4. Gate: no authored Markdown touched; preview/execute parity.
- **5.2. Performance re-baseline on Mac16,8.**
  Scope: full §5.2 suite on Mac16,8; fixed overhead vs per-session growth recorded separately. Deps: A4, 4.4.
- **5.3. Security and trust-zone audit.**
  Scope: webview CSP and Tauri capability review; Rust bridge command surface review; socket authentication (UDS peer credentials / named-pipe ACL + per-install token); secret broker JIT resolution + log redactor registration; canary-secret suite across exports, snapshots, event payloads. Deps: Phase 4.
- **5.4. Signing, notarization, and update rehearsal.**
  Scope: everything deferred from 0.3 on 2026-11-11 (the maintainer). Enroll in the Apple Developer Program at Phase 5 entry, because Apple has lead time and enrollment may need separate approval; prove the identity on a throwaway app (KAI-003 SC5). Choose the update feed under M13 F1 to F4 (KAI-008 R3 options). Sign the macOS release candidate with hardened runtime, notarize, and staple. Run the clean-account install (M13-C1), the real tauri-plugin-updater install with live daemons (M13-C6; update never replaces a running daemon binary), and the repeatable pipeline with a secret canary (M13-C13). Release builds ignore the drill and probe hooks `KAIROS_PROBE_REPORT`, `KAIROS_UPDATE_DRILL_REPORT`, and `KAIROS_UPDATE_URL` through a build-time flag, and a test proves it (KAI-012 review of KAI-008, 2026-11-11). Runbook: `conformance/packaging/RUNBOOK.md`. Modules: M13, M1.
  Deps: 5.2. Gate: M13-C1, C2, C6, and C13 pass on a Developer ID build.
- **5.5. Fault-injection and recovery drill, final.**
  Scope: §5.1 recovery-guarantees table exercised row by row (coordinator crash, PTY host crash, reboot, corrupted index.db, corrupted kairos.db, externally deleted worktree, disk full); plus the M1-C14 24-hour soak (10 sessions, a real sleep and wake, zero process deaths, RSS growth under 1 MiB per hour), moved here from 0.5 (the maintainer, 2026-11-18), since 0.5 closed on the 8-hour run. Gate: every row behaves as promised.
  Deps: 5.1–5.4.
- **5.6. macOS release candidate.**
  Deps: 5.1–5.5. Gate: MVP functionality contract B1–B10, F1–F4, R1–R4 every gate green on macOS.

---

## Phase P — Cross-platform validation (pre-launch, unscheduled)

Master plan §7 exit gate: every phase gate green on Windows 11 x64 and Ubuntu 24.04/26.04 x64. **No date is set. Phase P blocks public launch and nothing earlier.** The maintainer schedules it. KAI-240 (2026-12-16) builds the Linux and Windows installs ahead of it; container and compile checks there are not Phase P evidence, which needs the real systems.

- **P.0. Entry decision.**
  Scope: the maintainer schedules the phase, clears any cloud subscription, and chooses physical machines, cloud VMs, or both. Options and costs are in the KAI-003 decision memo. Cloud VMs cannot meet the §5.2 60 Hz method, so budget lanes need physical machines or an amended method.
  Deps: the maintainer. Gate: decision recorded.
- **P.1. Windows and Ubuntu lanes and signing identities.**
  Scope: the deferred parts of KAI-003: name and record each lane, connect CI, cover 26.04, give measurement exclusive access, keep secrets contained, and prove Windows and Linux signing on throwaway artifacts.
  Deps: P.0. Gate: KAI-003 SC1-SC3 and SC6-SC10 pass for Windows and Ubuntu.
- **P.2. PTY conformance on Windows and Ubuntu.**
  Scope: deferred 0.1 cases: ConPTY channel, handle lifecycle, cancellation, and shutdown; Windows daemons tested independently of any app process, job object, or parent lifetime; Linux compiles node-pty (no prebuild).
  Deps: P.1. Gate: both candidates measured; macOS selection reconfirmed or reopened.
- **P.3. Snapshot fidelity on Windows and Ubuntu.**
  Scope: deferred 0.2 cases, including Windows fixtures captured on Windows. Deps: P.2. Gate: grids compare cell by cell.
- **P.4. Windows and Linux packaging.**
  Scope: deferred 0.3 and 0.7 cases: per-user NSIS, deb, and AppImage via the Tauri bundler, signed; WebView2 and WebKitGTK qualification of the 0.7 list. Deps: P.1, 0.7. Gate: signed installers on each OS; sandbox behavior shown from running processes; the 0.7 qualification list passes on WebView2 and WebKitGTK or has logged, owned defects.
- **P.5. Service survival on Windows and Ubuntu.**
  Scope: deferred 0.5 cases: user logon task and systemd user unit; logout and reboot behavior recorded per OS. Deps: P.2, P.4. Gate: conformance green on both.
- **P.6. Usable slice on Windows and Ubuntu.**
  Scope: 1.11 workflow on both; the scoped-data accuracy harness (0.4) also runs on both. Deps: P.5. Gate: green with stable identities.
- **P.7. §5.2 budgets on Windows and Ubuntu.**
  Scope: 5.2 suite on the budget lanes chosen in P.0. Deps: P.6. Gate: budgets measured green, or amended with a logged reason.
- **P.8. Full release candidate.**
  Scope: 5.4 and 5.5 repeated on Windows and Ubuntu. Deps: P.3, P.6, P.7, 5.6. Gate: MVP functionality contract green on every release-blocking platform.

---

## Cross-cutting tracks (run alongside phases)

- **C1. Provider wave beyond Codex.** Generic PTY adapter covers other CLIs from Phase 1; full adapters (Claude Code, Kimi, Grok, Copilot) follow the adapter interface without redesign. Scheduled post-MVP unless authorized earlier. See master plan §9.
  - **Claude Code status adapter: pulled forward and shipped (KAI-105, the maintainer 2026-11-30).** What: a full `claude` adapter and manifest entry (`claude-macos-2.1.json`, reviewed on 2.1.332 and 2.1.333) that the desktop Claude profile launches. Why: under the generic adapter a Claude agent could never show `waiting_input` or `waiting_approval`. How: Kairos-owned async hooks in one `--settings` value, Claude's transcript as a read-only event-driven source, the 30 s heuristic sampler, and the section 8.3 expiry trigger, all under the unchanged ranking. The Claude Esc rule (2026-11-30): a newer transcript turn end supersedes a hook's differing state for Claude, so Esc shows at once (M8 section 8.2). Open: resume by recorded id and scoped context injection.
  - **Kimi status, pulled forward (KAI-105, the maintainer 2026-11-30).** Kimi 2.8.x gets a manifest entry and a read-only transcript source: the main agent's `wire.jsonl`, which records turn starts, open approvals and questions, their answers, and turn ends (M8 section 7.2). Kimi takes no Kairos-owned hooks, because 2.8.1 loads hooks only from the user's own config and plugin registry (decision D1). `kimi acp` answers `initialize` (protocol 1) but runs as a separate stdio server, so it cannot observe a TUI session; hosting Kimi through ACP stays a later choice. Still open for Kimi: forbidden flags, the approval-mode flag, and resume by session id.
  - **Deferred: OSC 7501 `terminal` status source (KAI-105 report, 2026-11-30).** A kairos-term OSC 7501 handler would feed a new `terminal` source, run first as an `osc-first` shadow arm with no change to the shown arm. Live behavior is not tested. Promotion follows KAI-028 section 5.3 and amends master plan decision B (status truthfulness), since a new source kind is a design change. Recorded only; no work scheduled.
- **C2. Legacy Focus Queue import tool.** Explicit fenced tool rehearsed on copies; quarantined invalid records reported, not dropped. Not in the critical path (clean break). Target: Phase 5 or post-MVP, needs explicit authorization.
  - **Development-process import: built (KAI-110, decision node 1, option A, 2026-12-02).** `kairos development import-fq` (`development.import_fq`) stages a Focus Queue project's development process and its linked tasks. It is explicit and fenced, rehearsed on copies (a live run needs a passing rehearsal), backed up first, and quarantines invalid records into a report. A general Focus Queue import stays post-MVP. Master plan §8 "FQ adoption".
- **C3. Conformance and benchmark maintenance.** `conformance/` and `benchmarks/` suites grow with each phase; every module document must name the suites its gates live in.
- **C5. Optional early platform signals (non-gating).** GitHub-hosted `windows-2025`, `ubuntu-24.04`, and `ubuntu-26.04` jobs can run scheduled conformance overnight with no cloud subscription. They warn early and never block a phase. `windows-2025` is Windows Server, not Windows 11, so it cannot close a P gate. Parked with hosted CI, and needs the maintainer's approval.
- **C4. Documentation sync.** Master plan §5.2 and §9 get amended at each re-baseline (0.6, 5.2, 3.11 conflict-merge data). Module documents never contradict the master plan; conflicts amend the master plan deliberately.

## Dependency spine (shortest critical path)

A5 → 0.1 → 0.5 → 1.2 → 1.3 → 1.6 → 1.7 → 1.10 → 1.9a → 2.6 → 3.1 → 3.2 → 3.3 → 3.5 → 4.4 → 5.2 → 5.6

(1.1 runs alongside 1.2 (WP-1) and is off the spine. 0.7, the Tauri shell port, has no deps and runs alongside Phase 1; it must land before 1.9a, so it joins the spine if it finishes after 1.10. A4's pre-run check gates 0.6, 4.4, and 5.2. The Apple identity gates only 5.4. Windows and Linux work sits outside this spine. Phase P can start whenever the maintainer schedules it; only P.8 waits for 5.6.)

## Explicitly out of scope for this plan

Post-MVP per master plan §1.2: LSP IDE, Monaco, OS-level sandboxing, OS popouts, multiuser coediting, fleet scheduling, autonomous orchestration, spatial canvas, automatic command replay (never), mobile companion client and hosted relay (designed-for in M12; the companion's planned route is Tauri 2's iOS and Android targets reusing the web UI, the maintainer, 2026-11-23, KAI-073).
