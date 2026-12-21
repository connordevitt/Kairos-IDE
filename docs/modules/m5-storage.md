# M5: Operational storage (SQLite)

**Status:** Phase 1 contract, draft 2026-11-12 (KAI-023), revised 2026-11-15 for the D4 cold review (KAI-027). The KAI-023 task's `evidence/d4-dispositions.md` maps every finding to its fix. No Kairos storage code exists. Every threshold is `[Proposed]` unless marked `[MP]`, and none is a measurement.

**Authority.** The [master plan](../technical-design-master-plan.md) wins over this file until amended. Changes this file needs are in the KAI-023 task's `evidence/amendment-proposals.md`. The maintainer approved KAI023-AP1, AP2, AP5, and AP6 on 2026-11-15, and KAI-021 applies them to the master plan and outline. AP3 goes to KAI-010 (M1) and AP4 to KAI-028 (M13); AP7 was withdrawn in favor of KAI-022's AM4-02, which she also approved.

**Consumers.** Outline 1.2 builds the database worker, schema, and migration runner from sections 3 to 7. Outline 1.3 and 1.7 call the worker API in section 5. Outline 1.8 writes `usage_events` through section 5.4. [M9](m9-workspace-git.md) defines the Git operation kinds that run on the journal in section 6.

**Platform scope (the maintainer, 2026-11-06).** Phases 0 to 5 gate on macOS, and Windows and Linux move to unscheduled Phase P. This contract still covers every OS, because the master plan's platform-seam rule lets work be tested on macOS only but forbids assuming it. Anything labeled `Phase P` is not tested before Phase P. "CI" means the local CI script on Mac16,8 while hosted CI is parked.

**Limits policy.** Every numeric limit here is a provisional budget, re-baselined with evidence at outline 0.6 and 4.3 (master plan §8 decision register, "Limits policy" row). None is a hard product cap (the maintainer, 2026-11-06). Durability settings are not limits; they are ratified `[MP]`.

## 1. Purpose

M5 is the transactional authority for related operational state: projects, tasks, agents, workspaces, sessions, status observations, completions, attention records, events, command receipts, and the operation journal. It is the "SQLite app data" of the MVP (B10).

Three master plan rules shape everything here:

1. **One logical writer** (§2.1 rule 2). Every write to `kairos.db` goes through the database worker inside `kairosd`.
2. **One transaction per mutation** (P3). State change, semantic event, and command receipt commit together or not at all.
3. **Side effects journal separately** (§2.1 rule 4). Process spawns and Git mutations cannot join a SQLite transaction. M5 owns the `operations` table that records their intent and result. Section 6 is the single definition of that journal.

Phase 1 needs the worker, durability settings, startup assertions, the core schema plus the status and attention tables of outline 1.6 and 1.9, the migration runner, and the journal for the launch pipeline. Backup schedules, restore, the full schema, and `index.db` are later-phase content (section 13).

## 2. Owned state

| State | Location | Phase |
|---|---|---|
| Operational database | `<support>/data/kairos.db`, with `-wal` and `-shm` beside it | 1 |
| Search projection database | `<support>/data/index.db`; disposable | 3 (first FTS5 consumer) |
| Pre-migration backups | `<support>/backups/pre-migration/`, only until the migration passes its checks (KAI-317) | 1 |
| Daily backup | `<support>/backups/daily/`, one copy, only with `backups.enabled` on (KAI-317) | 2, outline 2.4 |
| Restore reports | `<support>/backups/restore-reports/restore-<utc>.json` | 2, outline 2.4 |
| Replaced databases | `<support>/data/pre-restore-<utc>/` (kept for diagnostics, never deleted by Kairos) | 2, outline 2.4 |
| Migration files | `migrations/kairos/NNNN-<slug>.sql` in the repository (master plan §6 `migrations/`) | 1 |
| Worker, runner, assertions | `packages/storage` | 1 |

`<support>` is defined in [M13](m13-desktop-shell.md) section 5. Its layout does not yet list `data/` or `backups/`; KAI023-AP4 proposes adding them. Both directories are `0700`. Database and backup files are `0600` (current-user ACL on Windows, `Phase P: P.6`).

The singleton lock is not here. It is M1's separate `<support>/run/kairosd.lock` ([M1](m1-coordinator.md) section 3), kept apart because restore replaces `kairos.db`.

## 3. Database worker

### 3.1 Shape

- **Driver** `[MP]`: better-sqlite3 13.0.3, bundling SQLite 3.53.4 with FTS5.
- **Writer:** one `worker_threads` worker inside `kairosd` owns the only read-write connection to `kairos.db`. better-sqlite3 calls are synchronous, so they run off the coordinator's control loop (master plan §5.4).
- **Reader:** a second worker holds one read-only connection (`readonly: true`) for queries. WAL lets it read while the writer commits. Each query runs in one read transaction, so all its reads see the same moment (KAI-240). Whether a separate reader earns its cost is measured by M5-C11.
- **No other connection.** No module outside `packages/storage` imports better-sqlite3 for `kairos.db` (M5-C9). M1's lock file is the one other better-sqlite3 handle in `kairosd`, and it never opens `kairos.db`.
- **Clients never write.** UI clients, the CLI, and provider hooks send KSP commands to `kairosd` (§2.1 rule 2). They never open the database.

### 3.2 Connection settings `[MP]`

The writer applies these at open, in this order, before any other statement:

```sql
PRAGMA journal_mode = WAL;         -- persistent in the file; checked by assertion A4
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;        -- finite; [Proposed] value
PRAGMA fullfsync = ON;             -- macOS only; SQLite defaults it off there
PRAGMA checkpoint_fullfsync = ON;  -- macOS only
PRAGMA trusted_schema = OFF;
PRAGMA journal_size_limit = 67108864;  -- 64 MiB [Proposed]
```

The reader applies `foreign_keys`, `busy_timeout`, and `trusted_schema` the same way. `trusted_schema = OFF` still allows the `json_valid` calls in `CHECK` constraints, because SQLite marks its JSON functions innocuous; the D4 Kimi cross-analysis (D4K-M5-6) tested this on SQLite 3.51.0, and M5-C1 re-checks it on the pinned 3.53.4. `wal_autocheckpoint` stays at SQLite's default of 1,000 pages. The writer runs `PRAGMA wal_checkpoint(TRUNCATE)` at clean shutdown.

### 3.3 Startup assertions

M1 startup step 4 ("open databases with integrity and migration checks") runs these. Each reads the effective value back from SQLite; setting a pragma is not proof that it took. Any failure is `S_ASSERT` naming the assertion, and `kairosd` exits `22` with the data preserved ([M1](m1-coordinator.md) section 5.1).

| # | Assertion | Expected |
|---|---|---|
| A1 | Location | `<support>/data/` is on a local volume, not a network share and not a cloud-sync folder. macOS: `fs.statfsSync` type is APFS or HFS+, and the real path is outside `~/Library/Mobile Documents` and `~/Library/CloudStorage`. The volume-type codes are **not verified**; outline 1.2 confirms them. Residual risk: a sync client that mounts elsewhere passes this check. Outline 1.2 adds the `MNT_LOCAL` flag from `statfs(2)` through a native call if Node's `statfsSync` cannot report it. |
| A2 | Ownership and mode | Directory owned by the current user, mode `0700`, not a symlink; database file mode `0600` |
| A3 | `sqlite_version()` | Equals the pinned bundle, `3.53.4`. Recorded in diagnostics. |
| A4 | `journal_mode` | `wal` |
| A5 | `synchronous` | `2` (FULL) |
| A6 | `foreign_keys` | `1` |
| A7 | `fullfsync`, `checkpoint_fullfsync` | `1` and `1` on macOS; not asserted elsewhere |
| A8 | `busy_timeout` | `5000`, finite and greater than 0 |
| A9 | `application_id` | `0x4B414952` ("KAIR"); a new file sets it. A file with another id is not Kairos's and is never migrated. |
| A10 | Schema version | Every row in `schema_migrations` matches a migration this binary ships, by version and checksum; no row is newer than the binary's newest. After the runner, the newest applied equals the binary's newest. |
| A11 | Integrity | `PRAGMA quick_check` returns `ok`; `PRAGMA foreign_key_check` returns zero rows |
| A12 | Compile options | `PRAGMA compile_options` includes `ENABLE_FTS5` |

`quick_check` is the startup check because full `integrity_check` scales with database size. Restore and the fault-injection suite run the full `integrity_check`.

### 3.4 Write scheduling

- The writer serves one request at a time from a bounded queue of 1,024 requests `[Proposed]`. A full queue returns `S_QUEUE_FULL` at once; it never blocks the caller.
- **Commands commit individually.** A command is acknowledged only after its `COMMIT` returns.
- **Append-only telemetry coalesces.** `usage_events` rows batch into one transaction of up to 200 rows or 250 ms, whichever comes first `[Proposed]`. Each caller is acknowledged after the batch commits. Each row's `task_id` is checked against `tasks` before it joins a batch. If the batch still fails on a constraint, the writer retries its rows one by one and drops only the rows that fail, so one bad row never drops valid ones (M10 counts each dropped row).
- **Status observations do not batch.** An observation that changes the effective status commits in the same transaction as the state change and its attention record ([M20](m20-attention.md) section 5). Refresh-only observations never write a row each: [M8](m8-task-agent.md) section 8.5 coalesces them into at most one `agent.status_confirmed` event per agent per 60 s. Heartbeats are coalesced the same way. Together these are the "documented freshness policy" that keeps FULL affordable (master plan M5 Durability).
- Transactions stay short. No transaction waits on I/O outside SQLite: no Git call, no PTY call, no file read. Section 6 is how side effects stay outside.
- `BEGIN IMMEDIATE` opens every write transaction, so a lock conflict appears at `BEGIN`, not mid-transaction.

## 4. Schema

Typed columns and foreign keys carry ownership and lifecycle invariants. JSON holds only variable payloads, always in a `*_json` column with `CHECK (json_valid(...))`. An opaque `state_json` per project is rejected (master plan M5).

### 4.1 Conventions

- **IDs** are `TEXT` holding a UUIDv7 in lowercase canonical form. [M8](../technical-design-master-plan.md#m8--task-and-agent-organization) owns the ID scheme; M5 stores it. Paths and human names are never primary keys.
- **Times** are `INTEGER` Unix milliseconds, UTC. API types map them at the boundary; rows are not API types (master plan §6 dependency rules).
- **Revisions.** Mutable aggregate rows carry `revision INTEGER NOT NULL DEFAULT 0`. Every update increments it. A command carrying `expected_revision` that does not match fails with `S_REVISION` and changes nothing.
- **Deletes.** Every foreign key is `ON DELETE RESTRICT`. No cascade exists in Phase 1. Removing a task's records is M7's export-then-delete flow, a later-phase operation.
- **Vocabulary.** A `CHECK` constraint fixes a status vocabulary only where M5 or M9 owns it (`operations.phase`, `workspaces.kind`, `workspaces.state`). Task status, agent stage, session runtime state, observation source, and attention kind belong to [M8](m8-task-agent.md) and [M20](m20-attention.md); the domain layer validates them, and a later migration may add the `CHECK` once their owners freeze them.

### 4.2 Phase 1 tables

Migration `0001` (outline 1.2) creates every table below except five. Each of those arrives in its own numbered migration at the outline item that first writes it, numbered in landing order: `observations` (outline 1.6), `usage_events` (outline 1.8), `completions` and `attention` (outline 1.9), and `user_prompts` (outline 1.5, KAI-088 decision D1). Outline 1.7's migration adds the two token-hash columns to `sessions` (below). Migration `0010-task-card-fields` (KAI-091, pending the maintainer's confirmation) adds `summary`, `priority`, and `pinned` to `tasks` with `ALTER TABLE … ADD COLUMN` and constant defaults, so existing rows migrate in place. Its `priority` CHECK is the one task vocabulary M5 fixes, because no M8 state machine owns priority.

| Table | Columns (type; constraint) | Keys and foreign keys | Owner of semantics |
|---|---|---|---|
| `projects` | `id`; `name TEXT NOT NULL`; `settings_scope TEXT`; `created_at`; `revision`; from migration `0013-project-task-prefix` (KAI-110 lane 3, nullable): `task_prefix TEXT`, 2 to 5 uppercase ASCII letters | PK `id`; partial UNIQUE (`task_prefix`) WHERE `task_prefix IS NOT NULL` | M8 |
| `repositories` | `id`; `machine_id TEXT NOT NULL`; `common_dir TEXT NOT NULL`; `primary_path TEXT NOT NULL`; `integration_ref TEXT NOT NULL DEFAULT 'refs/heads/main'`; `created_at` | PK `id`; UNIQUE (`machine_id`, `common_dir`) | M9 |
| `project_repositories` | `project_id`; `repository_id` | PK (`project_id`, `repository_id`); FK → `projects`, `repositories` | M8 |
| `tasks` | `id`; `project_id NOT NULL`; `key TEXT NOT NULL`; `title TEXT NOT NULL`; `status TEXT NOT NULL`; `order_key TEXT NOT NULL`; `created_at`; `updated_at`; `revision`; from migration `0010-task-card-fields` (KAI-091 additive fields, pending the maintainer's confirmation): `summary TEXT CHECK (summary IS NULL OR length(summary) <= 2000)`, `priority TEXT NOT NULL DEFAULT 'medium' CHECK (priority IN ('critical','high','medium','low'))`, `pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0,1))`; from migration `0017-task-archived` (KAI-119, outline 3.4): `archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))` | PK `id`; FK `project_id` → `projects`; UNIQUE `key` | M8 (section 3.1: `key`, such as `KAI-023`, is unique per install and changes only by a rekey that keeps the old key as a same-task alias) |
| `agents` | `id`; `task_id NOT NULL`; `provider TEXT NOT NULL`; `provider_session_id TEXT`; `title TEXT`; `description TEXT`; `stage TEXT NOT NULL DEFAULT 'backlog'`; `created_at`; `updated_at`; `revision`; from migration `0011-agent-labels-activity` (KAI-104, nullable): `cli TEXT`, `model TEXT`, `effort TEXT`, `activity TEXT`, `activity_at INTEGER`; from migration `0030-agent-role` (KAI-236, nullable): `role` (`engineering` or `orchestrator`), `role_source`, `role_notice` (what the agent has not been told yet), `role_notice_at` | PK `id`; UNIQUE (`id`, `task_id`), the target of `sessions`' composite key; FK `task_id` → `tasks`; partial UNIQUE (`provider`, `provider_session_id`) WHERE `provider_session_id IS NOT NULL` | M8 (stage: section 5.2) |
| `project_folders` | From migration `0032-folder-workspaces` (KAI-327): `project_id`; `path NOT NULL` (1 to 4,096 characters), the folder a project without a repository was set up in on this machine | PK `project_id`; FK → `projects` | M8 |
| `workspaces` | `id`; `repository_id` (null exactly for `folder` rows, migration `0032-folder-workspaces`, KAI-327); `task_id`; `kind TEXT NOT NULL CHECK (kind IN ('primary','linked','folder'))`; `machine_id TEXT NOT NULL`; `immutable_path TEXT NOT NULL`; `branch TEXT`; `base_oid TEXT`; `state TEXT NOT NULL CHECK (state IN ('provisioning','ready','missing','trashed','purged','failed'))` ([M9](m9-workspace-git.md) section 5); `trash_path TEXT`; `created_at`; `updated_at`; `revision` | PK `id`; FK `repository_id` → `repositories`, `task_id` → `tasks`; UNIQUE (`machine_id`, `immutable_path`) for `primary` and `linked` rows; CHECK (`kind = 'primary'` exactly when `task_id IS NULL`) | M9 |
| `workspace_assignments` | `agent_id`; `workspace_id NOT NULL`; `assigned_at` | PK `agent_id`; UNIQUE `workspace_id`; FK → `agents`, `workspaces` | M9 |
| `sessions` | `id`; `task_id NOT NULL`; `agent_id NOT NULL`; `workspace_id NOT NULL`; `runtime_id TEXT NOT NULL`; `epoch INTEGER NOT NULL CHECK (epoch >= 1)`; `state TEXT NOT NULL`; `terminating INTEGER NOT NULL DEFAULT 0 CHECK (terminating IN (0,1))`; `ended TEXT`; `host_instance_id TEXT`; `exit_json`; `remediation TEXT`; `created_at`; `updated_at`; `revision` | PK `id`; UNIQUE `runtime_id`; FK `task_id` → `tasks`; FK (`agent_id`, `task_id`) → `agents` (`id`, `task_id`); FK `workspace_id` → `workspaces` | M8 (runtime state, section 6.1; generations, section 3.3). M1's KSP session state is derived from it ([M8](m8-task-agent.md) section 6.2 mapping). |
| `observations` | `id`; `agent_id NOT NULL`; `source TEXT NOT NULL`; `observed_at`; `expires_at`; `payload_json NOT NULL` | PK `id`; FK `agent_id` → `agents` | [M8](m8-task-agent.md) section 8 |
| `completions` | `id`; `agent_id NOT NULL`; `session_id NOT NULL`; `runtime_id TEXT NOT NULL`; `claimed_outcome TEXT NOT NULL`; `validation_artifacts_json NOT NULL`; `remaining_risks_json NOT NULL`; `head_oid TEXT`; `observed_json NOT NULL` (diff stat, dirty hash, policy findings); `verified INTEGER NOT NULL CHECK (verified IN (0,1))`; `failed_rules_json`; `review_state TEXT NOT NULL`; `created_at`; `updated_at`; `revision` | PK `id`; FK `agent_id` → `agents`, `session_id` → `sessions` | [M8](m8-task-agent.md) section 9 |
| `attention` | `id`; `scope TEXT NOT NULL`; `agent_id`; `task_id`; `session_id`; `runtime_id TEXT`; `kind TEXT NOT NULL`; `reason TEXT`; `host_session_id TEXT` (no FK); `dedupe_key TEXT NOT NULL`; `raise_count INTEGER NOT NULL DEFAULT 1`; `summary TEXT NOT NULL CHECK (length(summary) <= 200)`; `source TEXT NOT NULL`; `channel TEXT NOT NULL`; `raised_at`; `observed_at`; `status_event_seq INTEGER NOT NULL`; `completion_id`; `acknowledged_at`; `resolved_at`; `resolution TEXT`; `updated_at` | PK `id`; FK `agent_id` → `agents`, `task_id` → `tasks`, `session_id` → `sessions`, `completion_id` → `completions`, `status_event_seq` → `events` (`seq`); partial UNIQUE `dedupe_key` WHERE `resolved_at IS NULL`; CHECK ((`reason` IS 'unmanaged') = (`host_session_id` IS NOT NULL)); CHECK (`scope` = 'agent' OR `session_id` IS NULL) | [M20](m20-attention.md) section 3 (the key format is section 3.4 rule 1, for example `agent:<agent_id>:<kind>` or `host:unmanaged:<session_id>`); a projection of `attention.*` events. A repeat raise of an open record updates it and increments `raise_count`; it is never refused. An `unmanaged` record names a session Kairos has no row for, so it carries the host's ID in `host_session_id` and a null `session_id` (NEW-M20-1); its key is `host:unmanaged:<host_session_id>`. `status_event_seq` is the event that entered the condition, or, for `requested` and `runtime_fault`, the record's own `attention.raised` event, appended earlier in the same transaction; the `events` FK is immediate, so the event must come first. |
| `events` | `seq INTEGER PRIMARY KEY AUTOINCREMENT`; `aggregate_type TEXT NOT NULL`; `aggregate_id TEXT NOT NULL`; `type TEXT NOT NULL`; `schema_version INTEGER NOT NULL`; `occurred_at`; `command_id TEXT`; `operation_id TEXT`; `payload_json NOT NULL` | PK `seq`; FK `command_id` → `command_receipts` DEFERRABLE INITIALLY DEFERRED; FK `operation_id` → `operations` | M5 (journal shape); event types belong to their aggregate's owner |
| `command_receipts` | `command_id TEXT`; `command_type TEXT NOT NULL`; `input_hash TEXT NOT NULL`; `client_role TEXT NOT NULL`; `result_json NOT NULL`; `committed_at` | PK `command_id` | M5 |
| `operations` | Section 6.1 | Section 6.1 | M5 (table, phases); kinds per section 6.5 |
| `operation_transitions` | `from_phase TEXT`; `to_phase TEXT` | PK (`from_phase`, `to_phase`); seeded by `0001`; triggers refuse every runtime write (section 4.3) | M5 |
| `schema_migrations` | `version INTEGER`; `name TEXT NOT NULL`; `checksum TEXT NOT NULL`; `applied_at`; `app_version TEXT NOT NULL` | PK `version` | M5 |
| `usage_events` | `id TEXT`; `revision INTEGER NOT NULL`; `ts`; `source`; `component`; `provider`; `model`; `task_id`; `run_id`; `scope`; `characters`; `estimated_input_tokens`; `estimate_method`; `actual_input_tokens`; `actual_output_tokens`; `actual_total_tokens`; `cached_input_tokens`; `component_detail_json` | PK (`id`, `revision`); FK `task_id` → `tasks` | [M10](m10-analytics.md) section 5 |
| `user_prompts` | `id`; `session_id NOT NULL`; `runtime_epoch INTEGER NOT NULL CHECK (runtime_epoch >= 1)`; `agent_id NOT NULL`; `task_id NOT NULL`; `project_id NOT NULL`; `provider TEXT NOT NULL`; `received_at`; `sha256 TEXT NOT NULL` (64 lowercase hex, of the stored UTF-8 bytes); `bytes INTEGER NOT NULL CHECK (bytes <= 61440)` (UTF-8 length); `truncated INTEGER NOT NULL CHECK (truncated IN (0, 1))`; `text TEXT NOT NULL`. Rows are immutable (trigger). Retention class: task | PK `id`; FK `session_id` → `sessions`, `task_id` → `tasks`, `project_id` → `projects`; index (`task_id`, `received_at`) | M6 (KAI-088 decision D1 (the maintainer, 2026-11-24): the user's typed `UserPromptSubmit` input, stored while `capture.store_user_prompts` is on; [M8](m8-task-agent.md) section 8.1). Its own migration, `0008-user-prompts` |
| `reports` | From migration `0015-reports` (KAI-117): `id`; `kind TEXT NOT NULL CHECK (kind IN ('token_usage','performance','user','latency'))`; `scope_type` (`all`, `project`, `task`); `scope_id`; `period_from`; `period_to`; `params_json NOT NULL`; `trigger` (`on_demand`, `scheduled`); `schedule_id`; `phase TEXT NOT NULL CHECK (phase IN ('running','completed','failed','interrupted'))`; `message` (≤ 500); `error` (≤ 4,000); `started_at`; `updated_at`; `finished_at`; `artifact_path`; `artifact_sha256`; `artifact_bytes`; `data_sha256`; `provenance_json`; `viewed_at`; `revision` | PK `id`; FK `schedule_id` → `report_schedules`; partial UNIQUE (`kind`, `scope_type`, `scope_id`) WHERE `phase = 'running'` | [M11](m11-reports.md) |
| `report_schedules` | From migration `0015-reports` (KAI-117): `id`; `kind`; `scope_type`; `scope_id`; `params_json`; `cadence` (`daily`, `weekly`); `at_minute` (0 to 1439, local); `weekday` (0 to 6, weekly only); `enabled`; `last_run_at`; `next_run_at NOT NULL`; `created_at`; `updated_at`; `revision` | PK `id` | [M11](m11-reports.md) |
| `schedules` | From migration `0020-schedules` (KAI-128): `id`; `action TEXT NOT NULL CHECK (action IN ('launch','resume'))`; `task_id NOT NULL`; `title` (nonblank, ≤ 120); `prompt` (nonblank, ≤ 20,000); `provider`; `provider_options_json` (launch only); `fire_at`; `repeat_every_ms` (60,000 to 2,678,400,000, launch only); `expires_at` (resume only, `>= fire_at`); the resume's pinned target `agent_id`, `session_id`, `runtime_epoch`, `runtime_id`, `provider_session_id`, `workspace_path`; `state TEXT NOT NULL CHECK (state IN ('pending','claimed','completed','failed','expired'))`; `last_fired_at`; `claimed_at`; `finished_at`; `outcome_detail` (≤ 500); `created_at`; `updated_at`; `revision`; from migration `0021-schedule-windows-commands` (KAI-156) `window_ms` (launch only, 60,000 to 2,678,400,000, or NULL) and `on_late` (`skip`, `next_day`; NULL exactly when `window_ms` is). CHECKs tie the action-specific columns to the action, a launch's state to `pending`/`completed`/`failed`, `claimed` to `claimed_at`, and the terminal states to `finished_at` | PK `id`; FK `task_id` → `tasks`, `session_id` → `sessions`, (`agent_id`, `task_id`) → `agents`; partial index (`fire_at`) WHERE `state = 'pending'`; index (`task_id`) | [M8](m8-task-agent.md) section 3.7 |
| `schedule_runs` | From migration `0020-schedules` (KAI-128): `id`; `schedule_id` (no FK: a cancelled schedule's row is deleted and its runs stay); `action`; `kind` (`timer`, `interval`, `cron`); `title`; `detail` (≤ 500); `task_id`; `agent_id`; `scheduled_at`; `recorded_at`; `outcome` (`completed`, `interrupted`, `failed`, `skipped`); `command_id`; `launch_json` (the launch body for a crash re-drive; both or neither); from migration 0021 (KAI-156) a command run's `is_command` (0/1), `session_id`, `log_path`, `exit_code`, `exit_signal`, `output_tail` (≤ 2,000), and `ended_at` (NULL while it runs). Terminal rows are pruned past 2 days or 300 rows, as are terminal schedules; pending and claimed schedules, and command runs still running, are never pruned | PK `id`; index (`recorded_at`), (`schedule_id`); partial index (`session_id`) WHERE `is_command = 1 AND ended_at IS NULL` | [M8](m8-task-agent.md) section 3.7 |
| `task_key_aliases` | From migration `0029-task-key-aliases` (KAI-156): `key` (1 to 64 characters; a task's former key after a rekey); `task_id NOT NULL`; `created_at`. Insert-only. A shared M21 table (it syncs like `tasks`) | PK `key`; unique index (`upper(key)`), as key lookups ignore case; index (`task_id`); FK `task_id` → `tasks` (`ON DELETE RESTRICT`) | [M8](m8-task-agent.md) section 3.1 rule 6; [M21](m21-multi-host-sync.md) section 5.3 |
| `artifacts` | From migration `0016-artifacts`, rebuilt by `0018-library-project-scope` (KAI-115): `id`; `project_id NOT NULL`; `module_id` (NULL for project-wide; lowercase `[a-z0-9_.-]`, 1 to 32); `origin_task_id` (provenance); `workspace_id`; `kind` (`document`, `evidence`, `prototype`, `report`, `other`); `relative_path` (1 to 255 bytes); `hash` (64 lowercase hex, SHA-256); `size`; `media_type`; `retention_class` (`pinned`, `task`, `cache`); `redaction` (`clean`, `redacted`); `producer_kind` (`agent`, `user`, `system`); `producer_id`; `label` (≤ 200); `doc_role` (documents only); `supersedes`; `created_at`. Rows are immutable; the head of a name (`project_id`, `module_id`, `relative_path`) is the row nothing supersedes | PK `id`; FK `project_id` → `projects`, `origin_task_id` → `tasks`, `workspace_id` → `workspaces`, `supersedes` → `artifacts`; partial UNIQUE `supersedes` WHERE NOT NULL | [M7](m7-library.md) |
| `library_links` | From migration `0016-artifacts`, rebuilt by `0018-library-project-scope` (KAI-115): `id`; `project_id NOT NULL`; `module_id`; `origin_task_id`; `target_kind` (`url`, `file`); `target` (≤ 2,048); `label` (≤ 200); `link_type` (`[a-z_]`, 1 to 32); `position INTEGER NOT NULL CHECK (position >= 1)`; `producer_kind`; `producer_id`; `created_at`; `removed_at` (soft delete) | PK `id`; FK `project_id` → `projects`, `origin_task_id` → `tasks`; UNIQUE (`project_id`, `position`) | [M7](m7-library.md) |

**Additions to the master plan's minimum.** The master plan's M5 schema names every Phase 1 table except `project_repositories` (KAI023-AP5, applied by KAI-021). `project_repositories` is the "repository memberships" the master plan names on `projects`, kept as its own table so one repository can belong to several projects. The listed tables also carry columns the master plan does not name, such as `tasks.title`, `agents.title`, `agents.description`, `workspaces.kind`, `workspaces.state`, `workspaces.base_oid`, `sessions.terminating`, `sessions.ended`, `sessions.remediation`, `events.command_id`, `events.operation_id`, and the `created_at`, `updated_at`, and `revision` columns. Both extend the schema, as the word "minimum" allows. `completions` and `attention` are [M8](m8-task-agent.md) section 11's and [M20](m20-attention.md) section 2's requests.

**Session rows and runtime generations** ([M8](m8-task-agent.md) section 3.3). One `sessions` row per `session_id` holds the current generation. Each spawn or resume mints a new UUIDv7 `runtime_id` and sets `epoch` to the previous value plus 1, starting at 1, in place. Each generation's start and end append `runtime.started` and `runtime.ended` events carrying `runtime_id`, `epoch`, the final state, and the exit record, so the history lives in `events`. [M1](m1-coordinator.md) section 7 adopts only the current generation; a resume starts only after the previous generation ended, and its exit is already in its `runtime.ended` event. `usage_events.run_id` holds a `runtime_id` and joins through those events, with no foreign key, because telemetry may name a runtime before its row commits.

**Every session traces to its task** (B4). `sessions.task_id` and `sessions.agent_id` are both `NOT NULL`, and the composite foreign key makes the agent one of that same task. Phase 1 has no agent-less session: [M4](m4-ksp.md) section 6.3 `session.create` with `agent_id: null` creates an agent, so a plain shell runs as a `generic` provider agent and gets its workspace through the normal assignment ([M8](m8-task-agent.md) section 11; D4-M5-10, D4-M8-7). This is narrower than the master plan's `agent_id?`; the maintainer approved dropping the `?` (KAI023-AP5).

**Runtime token hashes** (HR-D4-2: A, the maintainer 2026-11-15). After a `kairosd` restart, an adopted live runtime must still be able to report, so `sessions` keeps a hash of both per-runtime tokens ([M8](m8-task-agent.md) section 8.4). Outline 1.7's migration adds them with `ALTER TABLE … ADD COLUMN`:

- `hook_token_hash TEXT CHECK (hook_token_hash IS NULL OR (length(hook_token_hash) = 64 AND hook_token_hash NOT GLOB '*[^0-9a-f]*'))`.
- `report_token_hash TEXT CHECK ((report_token_hash IS NULL) = (hook_token_hash IS NULL) AND (report_token_hash IS NULL OR (length(report_token_hash) = 64 AND report_token_hash NOT GLOB '*[^0-9a-f]*')))`.

Each value is the SHA-256 of a 256-bit random token, as lowercase hex. Both are set together in the transaction that starts a generation, so a resume overwrites both for the new `epoch`. Both are nulled in the transaction that ends the runtime, so a stale token matches nothing. A partial UNIQUE index on each, WHERE NOT NULL, lets `hello` and `agent.report` find the session by hash. The tokens themselves are never stored, and neither hash enters events, logs, or error `details` ([M4](m4-ksp.md) section 11.1 redaction). M8 owns minting, delivery, and when each token is accepted; M5 only stores the hashes.

**Primary-checkout assignment.** UNIQUE `workspace_id` on `workspace_assignments` means only one agent could ever be assigned the shared primary checkout. That is the decided rule: an agent never gets the primary checkout (HR2: A, the maintainer 2026-11-15).

**Command-scoped events** (P3, section 6.3 rule 4). An event carries `command_id` only when its transaction also writes that command's receipt. For a plain command that is its one transaction. For a journaled command, events written in the intent transaction and in non-terminal journal transactions carry `operation_id` and a null `command_id`; only the transaction that moves the operation to a terminal phase writes the receipt and an event carrying `command_id`. `events.command_id` is deferred because the receipt is written last in its transaction, after its events.

**Phase 1 indexes**, created with their tables:

| Index | Serves |
|---|---|
| `tasks (project_id, order_key)` | Queue order per project |
| `agents (task_id)` | Agents of a task |
| `sessions (task_id)`, `sessions (agent_id)` | `session.list` by task ([M4](m4-ksp.md) section 6.3); an agent's sessions |
| `workspaces (task_id)`, `workspaces (repository_id)` | Workspaces of a task; cleanup scope by repository |
| `events (aggregate_id, seq)` | An aggregate's history |
| `observations (agent_id, source, observed_at)` | Effective status per agent ([M8](m8-task-agent.md) section 8.3) |
| `completions (agent_id)` | An agent's completions |
| `operations (parent_id)`, `operations (task_id)` | Children of a parent; a task's operations |
| `usage_events (task_id, ts)` | M10 aggregates per task |
| `sessions (hook_token_hash)`, `sessions (report_token_hash)`, each UNIQUE WHERE NOT NULL, from outline 1.7's migration | Find the session a runtime token speaks for (above) |

### 4.3 Triggers

SQLite gives each trigger one event, so a rule over several events is one trigger per event (checked on SQLite 3.51.0: `BEFORE UPDATE OR DELETE` is a syntax error).

| Trigger | Rule | Why |
|---|---|---|
| `workspaces_immutable` | `BEFORE UPDATE OF repository_id, task_id, kind, machine_id, immutable_path, branch ON workspaces WHEN` any of them changes value (`NEW.c IS NOT OLD.c`) → `RAISE(ABORT, 'workspace identity is immutable')`. Rewriting the same value passes, so a metadata refresh that targets the same path succeeds. | Immutable assignment (master plan M9, B7) holds even against a buggy caller |
| `workspace_assignments_immutable` | `BEFORE UPDATE ON workspace_assignments` → `RAISE(ABORT, ...)` | An agent's workspace never changes; another checkout means a new agent |
| `tasks_identity_immutable` | `BEFORE UPDATE OF project_id, key ON tasks WHEN` `project_id` changes value; or `key` changes value without `key_epoch` rising by one (migration `0024-sync-core`); or `key` changes to a key that is another task's alias in `task_key_aliases`, ignoring case (migration `0029-task-key-aliases`, KAI-156) → `RAISE(ABORT, ...)`. A rekey (`project.update`) writes the old key to `task_key_aliases` before the key change, in the same transaction (option A) | [M8](m8-task-agent.md) section 3.1 immutable fields and rule 6 |
| `agents_identity_immutable` | `BEFORE UPDATE OF task_id, provider ON agents WHEN` either changes value, or `provider_session_id` changes from a non-null value → `RAISE(ABORT, ...)` | An agent belongs to one task; its provider conversation is set once ([M8](m8-task-agent.md) sections 3.2 and 3.4) |
| `sessions_identity_immutable` | `BEFORE UPDATE OF task_id, agent_id, workspace_id ON sessions WHEN` any changes value → `RAISE(ABORT, ...)` | A session never moves to another task, agent, or checkout |
| `operations_phase_legal` | `BEFORE UPDATE OF phase ON operations WHEN NOT EXISTS (SELECT 1 FROM operation_transitions WHERE from_phase = OLD.phase AND to_phase = NEW.phase)` → `RAISE(ABORT, ...)` | Section 6.2 transitions are enforced in the database |
| `operations_identity_immutable` | `BEFORE UPDATE OF id, kind, resource_id, parent_id, command_id, command_type, input_hash, client_role ON operations WHEN` any of them changes value → `RAISE(ABORT, ...)` | Recovery and replay read these as written |
| `operation_transitions_fixed` | Three triggers, `BEFORE INSERT`, `BEFORE UPDATE`, and `BEFORE DELETE ON operation_transitions` → `RAISE(ABORT, ...)`, created after `0001` seeds the table. A migration that changes the legal pairs drops and recreates it in the same transaction. | A handler cannot widen the phase machine that `operations_phase_legal` enforces |
| `events_append_only` | Two triggers, `BEFORE UPDATE` and `BEFORE DELETE ON events` → `RAISE(ABORT, ...)` | Append-only journal; retention deletes are a later, explicit migration path (outline 2.1) |
| `usage_events_append_only` | Two triggers, `BEFORE UPDATE` and `BEFORE DELETE ON usage_events` → `RAISE(ABORT, ...)` | M10 rule 1; corrections append a higher revision |

### 4.4 Later-phase tables

`artifacts`, `scoped_data`, `reports`, and `devices` keep the master plan's columns and arrive at outline 2.2, each in its own numbered migration. `devices` landed with migration `0012-remote-access` (M12). `scoped_data` landed with `0014-scoped-data` (KAI-058): one row per fact line of a scope file, keyed `(path, ordinal)`. `project_id` and `task_id` reference `projects (id)` and `tasks (id)` when the scope folder names one that exists; the path is never a foreign key (M8-C1). It holds `scope`, `target_id`, `fact`, `source` (`authored`, `agent_event`, `explicit_place` or `prompt_capture`), `placer_id`, `placed_at`, `byte_cost` and `first_seen_at`. CHECKs tie `target_id = 'user'` to the user scope and `placed_at` to a non-authored source. The index is derived (disk wins): [M6](m6-context-scoped-data.md) section 2.1 says how rows follow the files. `artifacts` belongs to KAI-115 and landed with `0016-artifacts`; `0018-library-project-scope` moved it and `library_links` from task to project ownership, a foreign-keys-off rebuild that keeps every row ([M7](m7-library.md) sections 4 and 4.3); `reports` belongs to KAI-117. `observations` is a Phase 1 table (section 4.2), because outline 1.6 ranks status sources; the maintainer approved the matching outline edit (KAI023-AP2, 2026-11-15). Their foreign keys follow section 4.1.

## 5. Endpoints: the worker API

The API is in-process TypeScript inside `kairosd`, carried over a `MessagePort`. It is not a KSP surface. [M4](../technical-design-master-plan.md#m4--transport-and-protocol-ksp-v1) maps its results and errors to KSP; M5 defines no wire framing.

### 5.1 Handlers

Writes run named handlers registered inside the writer worker. A handler is a synchronous function `(tx, args) → { result, events[], operations[] }` from the owning module's package (M8 for tasks and agents, M9 for workspaces, M1 for sessions). Functions never cross the worker boundary; names and plain data do. A handler touches only its own module's tables, plus events and operations through `tx`. A composite handler, such as the P1 launch intent, calls each owner's handler fragment inside one transaction. KAI-128's schedule handlers live in kairosd itself (`services/kairosd/src/schedule/store.ts`, registered through `handlerModules`) and own `schedules` and `schedule_runs`, as kairosd's reports module owns `reports` and `report_schedules`.

### 5.2 Calls

| Call | Input | Output | Semantics |
|---|---|---|---|
| `command` | `name`, `args`, `{ command_id, command_type, input_hash, client_role, expected_revision? }` | `{ result, events: [first_seq, last_seq], replayed }`, or `{ pending: { operation_id, phase } }` | One transaction: replay lookup, handler, event append, receipt insert. Replay matches on (`command_id`, `command_type`, `input_hash`) ([M4](m4-ksp.md) section 7.3). A receipt with all three equal returns the stored result with `replayed: true` and runs nothing. A receipt or open operation with the same `command_id` and a different `command_type` or `input_hash` is `S_CONFLICT`, checked before any wait. A journaled command (section 6.3 rule 4) writes no receipt here: its handler opens the operation, and the call returns at once with `{ pending: { operation_id, phase } }`. A same-body retry that meets the open operation gets the same `pending` answer at once. **The writer never waits** (section 3.4); the wait happens in `kairosd`'s request handler (section 6.3 rule 4). |
| `apply` | `name`, `args` | `{ result, events }` | As `command` with no receipt, unless its handler calls `finishCommand` because it moves a journaled operation to its terminal phase (section 6.3 rule 4). For internal transitions such as journal phase changes, adoption results, and observed workspace state ([M9](m9-workspace-git.md) section 7.2). |
| `batch` | `table`, `rows[]` | `{ accepted }` | Append-only coalesced insert (section 3.4). Only `usage_events` in Phase 1. |
| `query` | `name`, `params` | rows mapped to plain objects | Runs a registered read on the reader worker. |
| `operations.open` | none | open operations, children before parents | Read for M1 startup step 5 |
| `health` | none | effective pragmas, `sqlite_version`, schema version, queue depth, last checkpoint | Diagnostics and assertions A3 to A12 |
| `backup` | `reason: "pre-migration"` in Phase 1 | `{ path, bytes, sha256 }` | better-sqlite3's online backup API, then `integrity_check` on the copy (section 7) |
| `close` | none | none | Drains the queue, checkpoints `TRUNCATE`, closes |

Inside a handler, `tx` offers `appendEvent(type, aggregate, payload, { operation_id? })`, `openOperation(kind, resource_id, payload, { parent_id?, command_id?, command_type?, input_hash?, client_role? })`, `advanceOperation(id, phase, { step?, payload_patch? })`, and `finishCommand(operation_id, result)` (section 6.3 rule 4). `finishCommand` writes the receipt with the `command_id`, `command_type`, `input_hash`, and `client_role` stored on the operation, so a receipt written by recovery after a restart has every `NOT NULL` value (NEW-M5-1). The worker sets `command_id` on every event of a transaction that writes a receipt (a plain `command`, or one that calls `finishCommand`) and leaves it null otherwise. An event naming an operation is appended after `openOperation` in the same transaction, because the `events.operation_id` foreign key is immediate (NEW-M5-4). The worker refuses a `recovery_payload` larger than 64 KiB with `S_CONSTRAINT` before it writes, and the column's `CHECK` backs it.

### 5.3 Result codes

The KSP column maps each code to the error a client sees, as [M4](m4-ksp.md) section 9.1 defines it (D4-M5-7, D4-SEAM-6). M4 owns the names and `retryable` values.

| Code | Retryable | Meaning | KSP error |
|---|---|---|---|
| `S_CONFLICT` | No | Same `command_id`, different `command_type` or `input_hash` | `E_IDEMPOTENCY_CONFLICT` |
| `S_REVISION` | No | `expected_revision` does not match | `E_REVISION_CONFLICT` |
| `S_CONSTRAINT` | No | A key, foreign key, `CHECK`, or trigger refused the write; the transaction rolled back | `E_INTERNAL`, unless the owning handler maps the refusal to its own domain answer first (for example `E_WORKSPACE_CONFLICT`, [M9](m9-workspace-git.md) section 7.1) |
| `S_OPERATION_OPEN` | Yes, after the open operation ends | Another open operation holds the resource (section 6.1) | `E_OPERATION_OPEN` (retryable) |
| `S_BUSY` | Yes | `busy_timeout` elapsed | `E_BUSY` (retryable) |
| `S_QUEUE_FULL` | Yes | Writer queue full | `E_BUSY` (retryable) |
| `S_FULL` | No, until space is freed | `SQLITE_FULL`; the transaction rolled back | `E_DISK_FULL` (not retryable); `details` names the volume |
| `S_IO` | No | Other I/O failure; nothing acknowledged | `E_STORAGE` |
| `S_CORRUPT` | No | `SQLITE_CORRUPT` or `SQLITE_NOTADB`; section 8 | `E_STORAGE` to any request in flight; then `kairosd` exits `22`, and clients see the connection close |
| `S_ASSERT` | No | A section 3.3 assertion failed | `E_STORAGE` in M4's table; in practice exit `22` before the endpoint opens, so no client sees it |
| `S_SCHEMA` | No | The file's schema is newer than this binary, or a checksum differs | `E_STORAGE` in M4's table; in practice exit `22` before the endpoint opens |

A journaled command still in flight is not an error at the worker: `command` returns `pending` (section 5.2). `kairosd`'s request handler turns a 30 s wait on it into `E_IN_PROGRESS`, retryable, `details: { operation_id, phase }` (section 6.3 rule 4; [M4](m4-ksp.md) section 9.1).

### 5.4 Telemetry writes

`batch` never fails its caller's own command. Analytics writes are fire-and-forget safe (master plan M10): M10 counts a dropped batch and the launch proceeds ([M10](m10-analytics.md) section 9).

### 5.5 Limits

Every value is `[Proposed]` under the limits policy, except where marked `[MP]`.

| Limit | Value | Where |
|---|---|---|
| Writer queue | 1,024 requests; full returns `S_QUEUE_FULL` | 3.4 |
| Telemetry batch | 200 rows or 250 ms | 3.4 |
| `busy_timeout` | 5,000 ms; finiteness is `[MP]` | 3.2 |
| `journal_size_limit` | 64 MiB | 3.2 |
| `recovery_payload` | 64 KiB per operation, refused by the worker and by `CHECK`; Git stderr at most 2 KiB after redaction | 6.1 |
| Wait on an open journaled command | 30 s in `kairosd`'s request handler, never in the writer, for the original request and each retry; then `E_IN_PROGRESS` with the current phase | 6.3 rule 4 |
| One-row commit | p95 at or under 25 ms with `fullfsync` on (budget, not cap) | M5-C10 |
| Control-loop delay | p99 at or under 10 ms during commits | M5-C11 |
| Reader query | p95 at or under 5 ms under write load | M5-C11 |
| Open operations per resource | 1, enforced by index | 6.1 |

## 6. Operation journal

This is the one definition of the side-effect journal. M1 and M9 cross-reference it and do not restate it. M5 owns the table, the phase machine, and the restart rule. Each kind's steps and recovery actions belong to the kind's owner (section 6.5).

### 6.1 Table

```sql
CREATE TABLE operations (
  id               TEXT PRIMARY KEY,            -- UUIDv7
  kind             TEXT NOT NULL,               -- registered kind, section 6.5
  phase            TEXT NOT NULL CHECK (phase IN
                     ('intended','applying','compensating','review',
                      'applied','failed','compensated','resolved')),
  resource_id      TEXT NOT NULL,               -- the aggregate the operation changes
  recovery_payload TEXT NOT NULL CHECK (json_valid(recovery_payload)
                     AND length(CAST(recovery_payload AS BLOB)) <= 65536),
  step             TEXT,                        -- kind-defined step last started
  parent_id        TEXT REFERENCES operations(id) ON DELETE RESTRICT,
  command_id       TEXT UNIQUE,                 -- the client command that started it, if any
  command_type     TEXT,                        -- that command's type and input hash, for replay
  input_hash       TEXT,
  client_role      TEXT,                        -- that command's role, for a receipt written by recovery
  task_id          TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt          INTEGER NOT NULL DEFAULT 1,
  outcome_json     TEXT CHECK (outcome_json IS NULL OR json_valid(outcome_json)),
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  finished_at      INTEGER,
  CHECK ((command_id IS NULL) = (command_type IS NULL)
     AND (command_id IS NULL) = (input_hash IS NULL)
     AND (command_id IS NULL) = (client_role IS NULL))
);
CREATE UNIQUE INDEX operations_one_open_per_resource ON operations(resource_id)
  WHERE phase IN ('intended','applying','compensating','review');
```

The five master plan columns (`id`, `kind`, `phase`, `resource_id`, `recovery_payload`) are kept by name. The rest extend them.

- `recovery_payload` (at most 64 KiB) holds everything recovery needs without guessing: identifiers, expected object IDs, paths the operation created, and a hash of any request it sent. It never holds secret values or environment values (master plan §2.2). Git stderr is stored only as an exit code, an error class, and at most 2 KiB after the log redactor.
- The partial unique index allows **one open operation per resource**. A second operation on the same workspace or session fails with `S_OPERATION_OPEN` before anything external happens.
- `command_type`, `input_hash`, and `client_role` copy the starting command's. A retry that meets the open operation is checked exactly as a receipt is (section 5.2) before it waits (D4-M5-3), and the terminal transaction writes the receipt from them even when recovery runs it after a restart (NEW-M5-1).

### 6.2 Phases

| Phase | Open | Meaning |
|---|---|---|
| `intended` | Yes | Intent committed. No external action has started. |
| `applying` | Yes | The owner committed this phase, with `step`, immediately before an external call. The call may or may not have happened. |
| `compensating` | Yes | The owner is undoing a partial result it can prove it created. |
| `review` | Yes | Recovery could not decide. A human decides. |
| `applied` | No | The external result is recorded. |
| `failed` | No | The action did not take effect, and the owner verified no residue. |
| `compensated` | No | The partial result was undone. |
| `resolved` | No | A human closed a `review`. The decision is in `outcome_json`. |

Legal transitions, seeded into `operation_transitions` and enforced by trigger (section 4.3). Every pair not listed is refused.

| From | To |
|---|---|
| `intended` | `applying`, `failed`, `review` |
| `applying` | `applying` (next step), `applied`, `failed`, `compensating`, `review` |
| `compensating` | `compensating` (next step), `compensated`, `review` |
| `review` | `resolved` |

- `intended` → `review` is for recovery that cannot decide before anything ran, such as a kind with no registered handler (section 6.4).
- `intended` → `compensating` is not legal: `intended` means nothing external started, so there is nothing to undo.
- **Parents.** A parent operation makes no external call of its own. It moves to `applying`, with `step` naming the child, in the same transaction that moves its first child to `applying`. It then follows its children (rule 5). A parent whose children all end before any of them reached `applying` moves from `intended` to `failed` or `review`.

### 6.3 Rules

1. **Intent before action.** No external action starts until its operation is committed in `intended`, in the same transaction as the state it concerns. For P1 that is one transaction holding the agent, workspace, assignment, session, and operation rows (master plan P1: "tx: insert agent + session + intent"). A relaunch (an existing agent with a `ready` workspace, [M9](m9-workspace-git.md) section 3.3) holds only the session and an `agent.launch` with a single `session.spawn` child; `agent.launch` carries the command ID (NEW-M5-5).
2. **`applying` before each call.** The owner commits `applying` with the step name before each external call. Recovery therefore knows `intended` means "never attempted".
3. **Result after the call.** The owner commits the outcome, with any state change and event, in one transaction. A disk-full or I/O failure here leaves the operation `applying`; restart recovery handles it.
4. **Receipt with the finish** (the maintainer, 2026-11-15, D4-M5-1). An operation with a `command_id` writes that command's receipt in the transaction that moves it to a terminal phase, through `finishCommand`, so the receipt and the response carry the real outcome. The intent transaction writes no receipt. **Where the wait runs** (KAI-012, 2026-11-15, NEW-M5-3): the writer never waits. `command` returns `pending` with the operation's ID and phase at once, for the original request and for a retry whose `command_type` and `input_hash` match the open operation (a mismatch is `S_CONFLICT`, at once). `kairosd`'s async request handler then awaits that operation's terminal-phase event for up to 30 s `[Proposed]` and reads the receipt; on timeout it answers `E_IN_PROGRESS`, retryable, `details: { operation_id, phase }`, and the client retries with the same `command_id`. [M4](m4-ksp.md) section 7.3 says the same. An operation in `review` holds its command the same way until a human resolves it.
5. **Children first.** A parent operation finishes only after each child is terminal or in `review`. A child in `review` puts its parent in `review`.

### 6.4 Restart rule

M1 startup step 5 reads open operations with `operations.open`. Step 7 hands each one, children first, to its kind's recovery handler.

**Incomplete operations resume, compensate, or stop for human review. Recovery never guesses, and never starts a duplicate agent.**

- A handler first inspects reality (host session list, Git refs, worktree list, files) and compares it with `recovery_payload`.
- It **resumes** only when its kind is marked resumable below, and every precondition still holds.
- It **compensates** only what the payload proves the operation created.
- Everything else goes to **`review`**: the operation is listed in M1's recovery summary and raises attention. A `review` blocks only its own resource.
- A kind with no registered handler, such as one written by a newer binary, goes to `review`. An older binary refuses a newer schema anyway (A10).
- No recovery path sends `pty.spawn`. Process kinds follow [M1](m1-coordinator.md) section 7 rows 13 to 16 and never retry automatically.

### 6.5 Kind registry

Every kind any module may write. A kind not listed here may not be written; adding one changes this table.

| Kind | Owner | Resource | Steps | Resumable | Recovery | Phase |
|---|---|---|---|---|---|---|
| `agent.launch` | M1 | `agent_id` | Parent of `workspace.provision` and `session.spawn`; carries the `session.create` command ID | No | From children, checked in this order: `review` when either child is in `review`. When `workspace.provision` ends `failed` or `compensated`, one transaction moves `session.spawn` from `intended` to `failed`, sets the session `failed` with remediation, and ends the parent `failed`. `failed` when `session.spawn` is `failed`, with the session `failed` and remediation. `applied` when `session.spawn` is `applied`. **Host link lost** ([M4](m4-ksp.md) section 7.3, NEW-M4-6): while M1's host link is down, the operation stays open and retries get `E_IN_PROGRESS`; when the link returns, `session.spawn` follows [M1](m1-coordinator.md) section 7 rows 13 and 14; if the link state becomes `lost` (the host is gone, and any process it spawned with it), `session.spawn` and then `agent.launch` end `failed` with `outcome_json.cause.code = "E_HOST_LOST"`, and the receipt commits. On every `failed` end, `outcome_json.cause.code` names the failing child's code (an M9 code for `workspace.provision`), which M4 returns in `E_SPAWN_FAILED`'s `details.cause`. Never proceeds to a spawn: recovery that finishes an open provision ends the never-sent `session.spawn` `failed` and keeps the ready workspace for a relaunch (outline 2.5; the J2 and J3 trials found recovery spawning there). | 1, outline 1.7 |
| `session.spawn` | M1 | `session_id` | `spawn` | No | [M1](m1-coordinator.md) section 7 rows 13 and 14, by the host's report for (`session_id`, `epoch`) | 1, outline 1.7 |
| `session.resume` | M1 | `session_id` | `spawn` at `epoch + 1`; carries the `session.resume` command ID | No | [M1](m1-coordinator.md) section 7 rows 15 and 16 | 1, outline 1.6 and 1.7 |
| `workspace.provision` | M9 | `workspace_id` | `exclude`, `worktree_add`, `marker` | Only to finish a worktree that is complete and provably its own | [M9](m9-workspace-git.md) section 6.2 | 1, outline 1.7 |
| `cleanup.execute` | M9 | plan ID | Parent of one `workspace.cleanup` per plan item; carries the command ID | Yes, forward | Ends when every child is terminal or in `review` ([M9](m9-workspace-git.md) section 6.3) | 5, outline 5.1 |
| `workspace.cleanup` | M9 | `workspace_id` | `archive`, `move_to_trash`, `detach`, `delete_branch`, `end_sessions` | Yes, forward, while preconditions hold | [M9](m9-workspace-git.md) section 6.3 | 5, outline 5.1 |
| `workspace.purge` | M9 | `workspace_id` | `verify_archive`, `remove` | Yes, while preconditions hold | [M9](m9-workspace-git.md) section 6.4 | 5, outline 5.1 |
| `workspace.fetch` | M9 | `repository_id` | `fetch`; carries the command ID | No | Startup ends it `failed` with an outcome-unknown receipt; the user runs the command again ([M9](m9-workspace-git.md) section 7.6) | 5.1, pulled forward (KAI-088) |
| `workspace.push` | M9 | `workspace_id` | `push`; carries the command ID | No | Same | Same |
| `workspace.pr_create` | M9 | `workspace_id` | `pr_create`; carries the command ID | No | Same | Same |
| `workspace.remote_delete` | M9 | `workspace_id` | `remote_delete`; carries the command ID, or none when cleanup runs it | No | Same | Same |

Not journaled, with the reason:

| Action | Why no operation |
|---|---|
| `session.terminate` | Idempotent. The durable session state `terminating` already records the intent, and [M1](m1-coordinator.md) section 7 rows 7 to 10 reconcile it. |
| Context and scoped-data file writes | Atomic temp-file-and-rename under M1's lock; a crash leaves the old or new file ([M6](m6-context-scoped-data.md) section 4.3). Files and SQLite never share a transaction (§2.1 rule 3). **Replay exception** (D4-M5-11): a crash after `data.place` renames its file and before its receipt commits leaves no receipt, so the retry runs again and returns M6's duplicate-line receipt, not the original body. The fact is placed once either way. [M4](m4-ksp.md) M4-C6's "every replay body equals the original" therefore excludes `data.place` after such a crash. |
| Artifact placement | Stage, sync, place, then commit metadata; an orphan file is collected later (§2.1 rule 3). M7, Phase 3. |
| `usage_events` writes | Append-only telemetry with no external effect |

### 6.6 Retention

Decision D1 (KAI-058, 2026-12-02, option A, applied by default when no reply came within the hour): nothing is pruned in the MVP. Events, command receipts, and terminal operations are all kept, and retention windows are set in Phase 5, once M11 report history needs are known. Why: `events_append_only` (section 4) forbids deletes, events reference receipts and operations with `ON DELETE RESTRICT`, and M11's reports read event history, so pruning is a cross-module change the outline 2.5 gate does not need. Keeping receipts forever also keeps replay safe: a receipt always outlives `command_id_max_age`. The live database was about 2 MB on 2026-12-02. To keep growth visible, every backup tick (hourly, section 7.1) traces `storage.growth` with the row counts of `events`, `command_receipts`, `operations`, and `operation_transitions`, plus `db_bytes` and `wal_bytes`. The rejected option B was a forward-only retention floor with a 90-day sweep. It remains the plan if growth calls for it before Phase 5.

## 7. Migrations

The service owns forward-only numbered migrations, run under the singleton lock after a backup `[MP]`.

1. **Files.** `migrations/kairos/NNNN-<slug>.sql`, four-digit version, applied in order. The binary embeds them with a SHA-256 checksum of each file's bytes.
2. **When.** Only at M1 startup step 4, so only after step 1 holds the singleton lock. Nothing else runs migrations: not the UI, not an ORM, not the CLI.
3. **Plan.** Compare `schema_migrations` with the embedded list. A newer row, or a checksum mismatch, is `S_SCHEMA`: exit `22`, file untouched. No pending migration: done.
4. **Backup first.** Take an online backup to `<support>/backups/pre-migration/kairos-v<from>-to-v<to>-<utc>.db`, run `integrity_check` on the copy, and fsync it. A failed backup stops the run before any migration. A brand-new empty database needs no backup.
5. **Apply.** Each migration runs in its own `BEGIN IMMEDIATE` transaction with its `schema_migrations` row. A migration that rebuilds a table follows SQLite's documented twelve-step procedure: `foreign_keys` off outside the transaction, `PRAGMA foreign_key_check` returning zero rows before `COMMIT`, `foreign_keys` back on.
6. **Failure.** The failing migration rolls back. Earlier ones stay committed, so the file sits at the last good version with clean foreign keys. `kairosd` exits `22` and keeps the backup. There are no down migrations.
7. **After.** Assertions A10 and A11 run again. Then every pre-migration copy is deleted (KAI-317): the live database passed, so it is the one copy again.

### 7.1 Scheduled backups and retention (outline 2.4)

The maintainer's rule (2026-12-18, KAI-317): each device needs one copy of the database, the live one, and at most one backup when a setting asks for it. It replaces 7 daily, 4 weekly, and every pre-migration and pre-upgrade copy under a cap of 16 times the database, which reached 6.2 GB in 40 copies on one Mac.

- **The setting.** `backups.enabled` (Settings › General › Database backup), default off. kairosd reads it on every tick, so a change applies within the hour.
- **Daily.** With the setting on, once kairosd is ready (first tick after 5 minutes, then hourly), it takes an online backup when the newest one is 24 hours old. The copy passes `integrity_check` and is fsynced, as in step 4. A failure is traced as `attention.backup_failed` and retried at the next tick.
- **Retention.** After every tick, the sweep keeps the newest daily copy with the setting on and nothing with it off. It clears what earlier versions left in `daily`, `weekly`, `pre-migration` and `pre-upgrade`. `manual`, `fq-import` and `fq-rehearsal` belong to the flows that made them and are never swept. The fixture is Focus Queue's 238 backups and 8.9 GB (`packages/storage/test/backup-restore.test.mjs`).
- **Drains.** `scripts/drain-install.mjs` copies the database before it stops the services, and deletes its copies once the install succeeds. A failed drain keeps them.
- **Artifact hash manifest.** Not yet included: `artifacts` arrives with M7 (KAI-115), and its manifest joins the backup then.

### 7.2 Restore (outline 2.4)

`kairosd restore --from <backup> [--support <dir>]` runs offline. It takes M1's singleton lock, which is the writer fence, so it exits `20` while a kairosd runs. Under launchd, stop the job first with `launchctl bootout`.

1. **Check the backup.** It must be a regular file that passes `integrity_check` with 0 `foreign_key_check` rows, carry Kairos's `application_id`, and have a schema no newer than this build. Otherwise the restore refuses and changes nothing.
2. **Fence and swap.** Move `kairos.db` and its `-wal`/`-shm` to `data/pre-restore-<utc>/`, then copy the backup in (fsync, rename, fsync of the directory, mode `0600`).
3. **Open and check.** Open the copy through the ordinary writer path: startup assertions, plus forward migrations behind their own pre-migration copy. Then run the full `integrity_check` and `foreign_key_check`.
4. **Report.** Write `backups/restore-reports/restore-<utc>.json` with the backup's and the result's hash, schema version, check results and per-table row counts, plus where the original was kept. Every outcome writes a report, including `refused` and `rolled-back`. A failure after the swap moves the original back.

Replaying the operation journal after a restore is outline 2.5's restart reconciliation, which runs at the next start.

## 8. Failure behavior

| Failure | Behavior | Evidence |
|---|---|---|
| Process crash mid-transaction | SQLite rolls back the uncommitted transaction. Nothing unacknowledged is half-present. | M5-C3, M5-C4 |
| Crash between commit and acknowledgment | The state is committed. The client retries with the same `command_id` and gets the stored receipt. | M5-C3, [M1](m1-coordinator.md) M1-C12 |
| Crash during an external action | The operation stays open. Section 6.4 decides at restart. | M5-C12, M5-C13 |
| Startup assertion fails | `S_ASSERT`, exit `22`, data preserved, assertion named | M5-C2 |
| Newer schema or changed checksum | `S_SCHEMA`, exit `22`, file byte-identical | M5-C7 |
| Migration fails | Last good version kept, backup kept, exit `22` | M5-C7 |
| Disk full | `S_FULL`. Writes stop, nothing external starts (rule 6.3.1), committed state and open operations survive. `kairosd` reports the exact free space. | M5-C14 |
| Writer queue full | `S_QUEUE_FULL` returned at once | M5-C11 |
| `kairos.db` corrupt | Exit `22`, file preserved. `kairosd restore` (section 7.2) puts a backup in place, keeps the original for diagnostics (master plan §5.1), and the next start reconciles the journal (outline 2.5) | Restore drill (`services/kairosd/test/restore-drill.test.mjs`); outline 5.5 |
| `index.db` corrupt or wrong version | Delete and rebuild; it is disposable | Phase 3 |
| Power loss | Not testable by process kill. Covered in Phase 1 by assertions A4 to A7; a power-loss drill is open (section 12). | Outline 2.7, 5.5 |

## 9. Fault-injection plan

Suite `conformance/storage/` (suite ID `storage`), on Mac16,8 through the local CI script. It builds `kairosd` with fault points enabled; production builds compile them out.

**Mechanism.** `KAIROS_FAULT=<point>:<nth>` makes `kairosd` call `process.kill(process.pid, "SIGKILL")` when it reaches that point for the nth time. A separate driver process sends commands, records every acknowledgment it receives in an fsynced log, restarts `kairosd`, and audits.

| Point | Location |
|---|---|
| F1 | After `BEGIN IMMEDIATE`, before the handler |
| F2 | After the state change, before the event append |
| F3 | After the event append, before the receipt insert |
| F4 | After the receipt insert, before `COMMIT` |
| F5 | After `COMMIT` returns, before the acknowledgment is sent |
| F6 | After the acknowledgment is sent |
| F7 | Mid-migration, between two migrations |
| F8 | Inside a migration, before its `COMMIT` |
| J1 | After the `intended` commit, before `applying` |
| J2 | After the `applying` commit, before the external call |
| J3 | After the external call returns, before the result commit |
| J4 | After the result commit, before the parent finishes |

**Audit after each restart.**

1. Every acknowledged `command_id` has its receipt, its state change, and its events (no acknowledged state loss).
2. Every receipt has its state and events, and every command-scoped event has its receipt (atomicity). Every event a journaled command wrote before its terminal phase carries that operation's `operation_id` and a null `command_id` (section 4.2, command-scoped events).
3. `PRAGMA integrity_check` is `ok` and `PRAGMA foreign_key_check` returns zero rows.
4. Every operation is terminal or in `review`, per its kind's table.
5. The external side-effect counter (a fake PTY host and a scratch Git repository) shows at most one `pty.spawn` per (`session_id`, `epoch`), no external call without a committed intent, and no automatic spawn after restart.

**Volume.** 100 kills at each of F1 to F8 and J1 to J4 (1,200 trials), plus 500 kills at random times under a 50-commands-per-second load. Disk full uses a 64 MiB APFS disk image created with `hdiutil`, filled before a command, 20 trials.

**J1 to J4 on the journal (outline 2.5, KAI-061).** F1 to F8 run in `packages/storage/conformance/`; J1 to J4 sit in kairosd's launch path and run in `services/kairosd/conformance/journal-faults.mjs`. The points are no-ops unless a process arms its own thread, which only the suite's child does:

| Point | `agent.launch` and `session.resume` |
|---|---|
| J1 | After `launch.intent` or `launch.resume_intent` commits |
| J2 | After each `applying` commit: `workspace.provision`'s `exclude`, `worktree_add` and `marker`, then `session.spawn`'s `launch.spawn_start` |
| J3 | After each external action returns: the exclude write, `git worktree add`, the marker write, `pty.spawn` |
| J4 | After `workspace.provision_done` commits, before the parent finishes |

Each trial is a new support directory and scratch repository. A child seeds the store, then arms `KAIROS_FAULT=<point>:<nth>` just before `session.create` or `session.resume`, and dies by SIGKILL. A second child is the restart: startup recovery, then the client's retry with the same `command_id`, then audits 1 to 5. The PTY host keeps its spawn log and running set in fsynced files, so the side-effect counter outlives the kill as `kairos-pty` outlives kairosd. A calibration run counts each point's hits per command (create: J1 1, J2 4, J3 4, J4 1; resume: J1 to J3 1 each). Quick mode kills every hit once (13 trials, `services/kairosd/test/journal-faults.test.mjs`). The full run is 100 trials per point (400), with `nth` drawn from a seeded PRNG. An operation still `intended` under a parent in `review` passes audit 4: it never started, and the parent's review holds it. The cleanup kinds are covered by `cleanup.test.mjs`, which crashes before and after every step ([M9](m9-workspace-git.md) section 6.3).

## 10. Success criteria

Criteria run in `conformance/storage/` (suite ID `storage`) on Mac16,8 unless labeled. Percentiles state their sample size.

| ID | Criterion | Threshold | Method | Serves |
|---|---|---|---|---|
| M5-C1 | Startup assertions pass `[MP]` | 100 of 100 cold starts report A1 to A12 at their expected values; with `trusted_schema = OFF`, a `json_valid` `CHECK` accepts 10 of 10 valid and refuses 10 of 10 invalid payloads | Startup trace plus `health` | Outline 1.2 gate |
| M5-C2 | Each assertion can fail | 12 fixtures, one violating each of A1 to A12: 12 of 12 refuse start with exit `22`, naming the assertion; database bytes unchanged by SHA-256 | Mutation fixtures | Outline 1.2 |
| M5-C3 | No acknowledged state loss `[MP]` | 0 acknowledged commands missing their receipt, state, or events across 1,700 trials (section 9) | Fault injection, audit 1 | Outline 1.2 gate; §5.2 Persistence |
| M5-C4 | Mutations are atomic `[MP]` | 0 receipts without state and events; 0 command-scoped events without a receipt; 0 journaled-command events without their `operation_id`, same trials | Audit 2 | Outline 1.2; P3 |
| M5-C5 | No broken foreign keys `[MP]` | `foreign_key_check` returns 0 rows and `integrity_check` returns `ok` after all 1,700 trials | Audit 3 | Outline 1.2 gate; §5.2 Persistence |
| M5-C6 | Keys and invariants are enforced | 100% refused across a fixture set with one orphan insert per foreign key, one duplicate per unique key, one update per immutable column in section 4.3, every illegal phase pair from section 6.2, one write to `operation_transitions` per event, one `recovery_payload` over 64 KiB, and, from outline 1.7, one token-hash row each with only one hash set, uppercase hex, and a length other than 64 | Constraint fixtures | Outline 1.2, 1.3, 1.7 |
| M5-C7 | Migrations are forward-only and backed up `[MP]` | 20 of 20 upgrades from fixture version 1 take a backup that passes `integrity_check` before the first migration; a newer schema and a changed checksum each refuse with exit `22` and an unchanged file; a migration failing at F8 leaves the previous version with 0 foreign key violations | Migration fixtures | Outline 1.2; P8 |
| M5-C8 | Migrations run only under the lock | 100% of traced migrations start after M1 step 1; a second `kairosd` exits `20` without opening `kairos.db` in 20 of 20 tries | Startup trace | Outline 1.2; [M1](m1-coordinator.md) M1-C5, M1-C10 |
| M5-C9 | One logical writer `[MP]` | 0 imports of better-sqlite3 outside `packages/storage` and M1's lock module (lint rule); exactly 1 read-write connection to `kairos.db` throughout the outline 1.11 gate run | Lint plus connection instrumentation | Outline 1.2; §2.1 rule 2 |
| M5-C10 | Commit cost is measured | One-row command commit latency p50, p95, and p99 over n = 1,000, with `fullfsync` on and off, recorded on Mac16,8. Budget: p95 at or under 25 ms with `fullfsync` on | Monotonic timing | Informs KAI-011 and outline 1.2; master plan "measure the cost" |
| M5-C11 | Storage never stalls the control loop | `kairosd` main-thread event-loop delay p99 at or under 10 ms over n = 10,000 samples during 1,000 commits; a reader query p95 at or under 5 ms over n = 1,000 during 50 commits per second; a full queue returns `S_QUEUE_FULL` within 1 ms | Loop-delay histogram, timing | Outline 1.2; §5.4 |
| M5-C12 | Intent precedes every side effect `[MP]` | 0 external calls without a committed `intended` operation, and 0 resources with two open operations, across 400 trials at J1 to J4 | Side-effect counter, audit 5 | Outline 1.7 gate; §2.1 rule 4 |
| M5-C13 | Restart never guesses or duplicates `[MP]` | After the J1 to J4 trials: 100% of operations terminal or in `review` as their kind's table says; 0 automatic `pty.spawn`; 0 duplicate agents (at most one spawn per `session_id` and epoch) | Audit 4 and 5 | Outline 1.7 gate; P1 failure |
| M5-C14 | Disk full is safe | 20 of 20 trials: `S_FULL` returned, no external call started, `integrity_check` `ok`, prior state intact, and the next command succeeds after space is freed | Disk image | Outline 1.2 baseline; §5.1 Disk full; outline 5.5 final |
| M5-C15 | Telemetry never blocks a command | With `batch` failing by injection, 100% of 1,000 commands succeed; added command latency p95 under 1 ms over n = 1,000. A 200-row batch holding 1 row with an unknown `task_id` commits the other 199 in 20 of 20 trials | Fault injection | Outline 1.8; [M10](m10-analytics.md) M10-C8 |
| M5-C16 | Journaled commands replay exactly, and the writer never waits | With a fake host that holds `session.spawn` open: the original request and 100 of 100 same-body retries get `pending` from the worker within 1 ms and `E_IN_PROGRESS` with `operation_id` and `phase` from `kairosd` after 30 s (injected clock); during those waits, 1,000 unrelated commands commit with p95 latency within 1 ms of the M5-C10 baseline; 100 of 100 retries with another `command_type` or `input_hash` return `S_CONFLICT` at once, with nothing run; after the terminal phase, 100 of 100 same-body retries return the stored receipt with `replayed: true`; a receipt written by recovery after a kill at J2 carries the original `client_role` in 20 of 20 trials; 0 extra spawns throughout | Fake host, side-effect counter | Outline 1.7 and 1.10; [M4](m4-ksp.md) section 7.3 |

### 10.1 Master plan gate map

| §1.1 B10 cell | Refined by |
|---|---|
| One `kairos.db` per user and host | Section 2, M5-C9 |
| Plus a rebuildable `index.db` | Section 8 rule; built in Phase 3 (section 13) |
| WAL, `synchronous=FULL`, `foreign_keys=ON`, `fullfsync=ON` on macOS | Section 3.2, M5-C1, M5-C2 |
| One logical writer | Section 3.1, M5-C9 |
| Forward-only migrations owned by the service | Section 7, M5-C7, M5-C8 |
| Fault injection: no acknowledged state loss, no broken foreign keys | Section 9, M5-C3, M5-C4, M5-C5 |

Outline 1.2's gate is M5-C1, C3, and C5. Outline 1.7's gate on ambiguous spawns is M5-C12 and C13, with [M1](m1-coordinator.md) section 7 and [M9](m9-workspace-git.md) M9-C5 and C6.

## 11. Master plan trace

| Master plan text | Section here |
|---|---|
| M5 Purpose: transactional authority | 1 |
| M5 Shape: one `kairos.db` plus rebuildable `index.db`; one transaction boundary | 2, 4 |
| M5 Driver: better-sqlite3 13.0.3 in the database worker; SQLite 3.53.4 with FTS5; `sqlite_version()` recorded | 3.1, A3, A12 |
| M5 Driver: an older binary refuses a newer schema | 7 step 3, A10 |
| M5 Minimum logical schema | 4.2, 4.4. Every listed table and column is kept; `project_repositories` and columns beyond the minimum are added (4.2); KAI023-AP5 named the other added tables. |
| M5 Typed columns and foreign keys; no `state_json` | 4 |
| M5 Durability settings | 3.2, 3.3 |
| M5 Live database off network shares and cloud-sync folders | A1 |
| M5 Heartbeats and metrics coalesce under a freshness policy | 3.4 |
| M5 Backup | 7 step 4 (pre-migration); the optional daily copy at outline 2.4 (13) |
| M5 Migrations | 7 |
| M5 Legacy import is a separate fenced tool | 13 |
| M5 Failure: fault injection | 9, 10 |
| M5 Failure: corrupt cache rebuilt; corrupt state recovered with original preserved | 8 |
| M1 Owns the operation journal | 6. M5 owns the table and phases; M1 owns process kinds and restart dispatch; M9 owns Git kinds (master plan M9 "Owns: the Git operation journal"). This split changes the master plan's "Owns" words; the maintainer approved them (KAI023-AP6, 2026-11-15). |
| M1 Startup recovery order steps 4, 5, 7 | 3.3, 6.4 |
| §2.1 rule 2: one logical writer | 3.1 |
| §2.1 rule 3: files and SQLite never share a transaction | 6.5 |
| §2.1 rule 4: journal intent, act, record result, reconcile; ambiguous stops for review, no duplicate agent | 6.3, 6.4 |
| P1: one transaction inserts agent, session, and intent | 6.3 rule 1 |
| P1 failure: ambiguous spawn reconciles without a duplicate | 6.4, M5-C13 |
| P3: state, event, receipt in one transaction; retries replay the receipt | 5.2 `command` |
| P8: backups, migrations, restore | 7; restore at outline 2.4 |
| §5.1 Disk full: stop nonessential writes, preserve the journal, surface quota | 8, M5-C14 |
| §5.1 Corrupted `index.db` and `kairos.db` | 8 |
| §5.2 Persistence row | M5-C3, M5-C5 |
| §5.4 Database writer is its own executor | 3.1 |
| §6 `packages/storage`, `migrations/` | 2 |
| M10: `usage_events` columns | 4.2 |
| M8: sessions, generations, observations, completions; M20: attention records | 4.2 |

## 12. Open questions

| Question | Owner | Gate |
|---|---|---|
| Is `fullfsync` commit cost on Mac16,8 within the 25 ms p95 budget? If not, widen coalescing before touching durability. | Outline 1.2 | M5-C10 |
| How is power loss tested, beyond process kill? Options: a VM with a hard power-off, or an external power cut on a test machine. | Outline 2.7 | §5.1 rows at outline 5.5 |
| What uniqueness scope does `provider_session_id` need? The master plan says it "follows the provider contract". | M8 (KAI-024) | Outline 1.3 |
| Does a separate reader worker earn its cost over reads on the writer? | Outline 1.2 | M5-C11 |
| Event and receipt retention periods | Deferred to Phase 5 by decision D1 (section 6.6) | `storage.growth` trace, M11 report history needs |
| How does a human close a `review` operation? The endpoint and its M4 group are not defined. Phase 1 lists it in the recovery summary and attention only. | M4 and outline 2.5 | Outline 2.5 gate |
| Which API registers a repository? M4's Identity group has `project.list` only. Decided: `project.add_repository` (KAI-022 AM4-02, approved 2026-11-15). M8 owns the membership, M9 the `repositories` row and its checks ([M9](m9-workspace-git.md) section 7.5). | Decided (AM4-02) | Outline 1.3 |

## 13. Later-phase content

- **Full schema** (`artifacts`, `scoped_data`, `reports`, `devices`). Outline 2.2.
- **Durable event cursors, retention, P0 to P3 backpressure.** Outline 2.1.
- **The optional daily backup, retention, restore with writers fenced, restore report** (P8; KAI-317). Outline 2.4. The 238-backup, 8.9 GB Focus Queue figure is that item's test fixture.
- **Journal for every side effect, review resolution, and journal retention.** Outline 2.5. Retention is deferred to Phase 5 by decision D1 (section 6.6).
- **`index.db` and FTS5 projections.** Phase 3, with the first search consumer.
- **Corrupt-database recovery from backup plus journal.** Outline 2.4, drilled at 5.5.
- **Power-loss drill.** Outline 2.7 and 5.5.
- **Windows and Linux.** Current-user ACL on files, location checks per OS. `Phase P: P.6`.
- **Legacy Focus Queue import.** A separate, explicit, fenced tool rehearsed on copies, never a second authority. Cross-cutting C2.
