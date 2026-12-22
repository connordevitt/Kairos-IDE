// M21 section 4 (KAI-193 lane L1): every kairos.db table's sync class, and the capture specs of
// the shared and owned ones. The parity test (test/sync-parity.test.mjs) fails when a migration
// adds a table that is not listed here, the same way the KSP registry parity check works.
//
// Plain data only: CAPTURE_SPECS crosses into the writer worker (StorageOptions.syncCapture).
import type { CaptureSpec } from "@kairos/storage";
import type { SyncClass, SyncTableSpec } from "./contract.js";

/** The "All" project (KAI-187): always subscribed on every host. */
export const ALL_PROJECT_ID = "00000000-0000-7000-8000-000000000000";

/** Sync protocol version spoken in sync.hello. A different major stops sync between two hosts. */
export const SYNC_PROTOCOL = { major: 1, minor: 0 } as const;

const TASK_PROJECT = "(SELECT project_id FROM main.tasks WHERE id = R.task_id)";

/** Shared and owned tables. `mirrorTable` holds other hosts' owned rows. */
export const SYNC_TABLES: readonly (SyncTableSpec & { fields: string[]; projectSql: string | null; fieldSql?: Record<string, string>; subscribes?: boolean })[] = [
  // ---- shared: any host may change them; per-field last-writer-wins by HLC
  // A project made on this host is kept (subscribed) here; one from a peer is catalog only.
  { table: "projects", class: "shared", primaryKey: ["id"], fields: ["name", "settings_scope", "created_at", "task_prefix", "state", "archived_at", "deleted_at"], projectSql: null, subscribes: true },
  {
    table: "tasks",
    class: "shared",
    primaryKey: ["id"],
    fields: ["project_id", "key", "title", "status", "order_key", "created_at", "updated_at", "summary", "priority", "pinned", "archived", "renamed_from"],
    // The synced key is the canonical one; a provisional "KEY~host" stays on this host (5.3).
    fieldSql: { key: "coalesce(R.canonical_key, R.key)" },
    projectSql: "R.project_id",
  },
  // KAI-156 (migration 0029): a task's former keys after a rekey. Insert-only, so no tombstone ever
  // hides one; it reaches a peer in the same batch as the rename, before it (lower origin_seq).
  { table: "task_key_aliases", class: "shared", primaryKey: ["key"], fields: ["task_id", "created_at"], projectSql: TASK_PROJECT },
  {
    table: "library_links",
    class: "shared",
    primaryKey: ["id"],
    fields: ["project_id", "module_id", "origin_task_id", "target_kind", "target", "label", "link_type", "position", "producer_kind", "producer_id", "created_at", "removed_at"],
    projectSql: "R.project_id",
  },
  {
    table: "artifacts",
    class: "shared",
    primaryKey: ["id"],
    // workspace_id names an owned workspace of the producing host, so it stays local.
    fields: ["project_id", "module_id", "origin_task_id", "kind", "relative_path", "hash", "size", "media_type", "retention_class", "redaction", "producer_kind", "producer_id", "label", "doc_role", "supersedes", "created_at"],
    projectSql: "R.project_id",
  },
  // ---- owned: only the host that runs the thing changes them; mirrors elsewhere
  { table: "repositories", class: "owned", primaryKey: ["id"], mirrorTable: "peer_repositories", fields: ["primary_path", "integration_ref", "origin_url", "created_at"], projectSql: null },
  { table: "project_repositories", class: "owned", primaryKey: ["project_id", "repository_id"], mirrorTable: "peer_project_repositories", fields: [], projectSql: null },
  {
    table: "agents",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_agents",
    fields: ["revision", "task_id", "provider", "title", "description", "stage", "cli", "model", "effort", "activity", "activity_at", "resolution", "resolved_at", "role", "role_source", "created_at", "updated_at"],
    projectSql: TASK_PROJECT,
  },
  {
    table: "sessions",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_sessions",
    fields: ["revision", "task_id", "agent_id", "workspace_id", "runtime_id", "epoch", "state", "terminating", "ended", "created_at", "updated_at"],
    projectSql: TASK_PROJECT,
  },
  {
    table: "workspaces",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_workspaces",
    fields: ["revision", "repository_id", "task_id", "kind", "branch", "base_oid", "state", "immutable_path", "created_at", "updated_at"],
    projectSql: TASK_PROJECT,
  },
  {
    table: "attention",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_attention",
    fields: ["scope", "agent_id", "task_id", "session_id", "kind", "reason", "summary", "source", "channel", "raised_at", "acknowledged_at", "resolved_at", "resolution", "updated_at"],
    projectSql: TASK_PROJECT,
  },
  {
    table: "completions",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_completions",
    fields: ["revision", "agent_id", "session_id", "claimed_outcome", "verified", "review_state", "head_oid", "created_at", "updated_at"],
    // R1 m5: a mirrored completion's agent is in peer_agents, not agents, so it keeps its project too.
    projectSql:
      "coalesce((SELECT t.project_id FROM main.agents a JOIN main.tasks t ON t.id = a.task_id WHERE a.id = R.agent_id), (SELECT t.project_id FROM main.peer_agents a JOIN main.tasks t ON t.id = a.task_id WHERE a.id = R.agent_id))",
  },
  {
    table: "schedules",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_schedules",
    fields: ["revision", "action", "task_id", "title", "provider", "fire_at", "repeat_every_ms", "expires_at", "agent_id", "state", "last_fired_at", "finished_at", "outcome_detail", "created_at", "updated_at"],
    projectSql: TASK_PROJECT,
  },
  {
    table: "reports",
    class: "owned",
    primaryKey: ["id"],
    mirrorTable: "peer_reports",
    fields: ["revision", "kind", "scope_type", "scope_id", "period_from", "period_to", "trigger", "phase", "message", "started_at", "updated_at", "finished_at", "artifact_sha256", "artifact_bytes"],
    projectSql: "CASE R.scope_type WHEN 'project' THEN R.scope_id WHEN 'task' THEN (SELECT project_id FROM main.tasks WHERE id = R.scope_id) END",
  },
  {
    table: "usage_events",
    class: "owned",
    primaryKey: ["id", "revision"],
    mirrorTable: "peer_usage_events",
    fields: ["revision", "ts", "source", "component", "provider", "model", "task_id", "run_id", "scope", "characters", "estimated_input_tokens", "actual_input_tokens", "actual_output_tokens", "actual_total_tokens", "cached_input_tokens"],
    projectSql: TASK_PROJECT,
  },
];

/**
 * Every table in kairos.db and its class (section 4). Local tables never leave the host; rebuilt
 * ones are derived from synced files on each host. L2 and L3 add their tables here.
 */
export const TABLE_CLASSES: Readonly<Record<string, SyncClass>> = {
  ...Object.fromEntries(SYNC_TABLES.map((s) => [s.table, s.class])),
  // local: host journals, runtime and device state
  observations: "local",
  status_samples: "local",
  status_expiry_estimates: "local",
  status_feedback: "local",
  operations: "local",
  operation_transitions: "local",
  command_receipts: "local",
  events: "local",
  devices: "local",
  device_settings: "local",
  pairing_offers: "local",
  remote_settings: "local",
  user_prompts: "local",
  schema_migrations: "local",
  sqlite_sequence: "local",
  workspace_assignments: "local",
  // KAI-327: a folder on this machine; another Mac uses its managed project folder
  project_folders: "local",
  // KAI-340: transaction-scoped guard for fenced project archive/delete telemetry purges
  project_purge_guard: "local",
  schedule_runs: "local",
  report_schedules: "local",
  // rebuilt from the synced files on each host
  context_files: "rebuilt",
  scoped_data: "rebuilt",
  // M21 bookkeeping and mirrors: local by construction
  sync_host: "local",
  sync_changes: "local",
  sync_log_floor: "local",
  sync_field_clocks: "local",
  sync_rows: "local",
  sync_vectors: "local",
  sync_pending: "local",
  sync_reactions: "local",
  sync_pending_rows: "local",
  sync_peers: "local",
  sync_subscriptions: "local",
  peer_repositories: "local",
  peer_project_repositories: "local",
  peer_agents: "local",
  peer_sessions: "local",
  peer_workspaces: "local",
  peer_attention: "local",
  peer_completions: "local",
  peer_schedules: "local",
  peer_reports: "local",
  peer_usage_events: "local",
  // L2 (migration 0025, remote/peer/sync-tables.ts registers peer_hosts with the engine): approved
  // host keys sync to every member; join requests and the sync switch stay on this Mac.
  peer_hosts: "shared",
  peer_joins: "local",
  peer_settings: "local",
  // KAI-193 L3 (migration 0026, M21 section 7): the file manifest and conflict copies sync (shared;
  // SyncFilesService registers their specs); this host's disk state stays local.
  sync_files: "shared",
  sync_file_conflicts: "shared",
  sync_files_local: "local",
};

/** Mirror tables: what startup recovery, cleanup, schedule firing and PTY attach must never read. */
export const MIRROR_TABLES: readonly string[] = SYNC_TABLES.flatMap((s) => (s.mirrorTable === undefined ? [] : [s.mirrorTable]));

/** Capture specs for the writer (plain data; no functions). */
export function captureSpecs(specs: readonly (SyncTableSpec & { projectSql?: string | null; fieldSql?: Record<string, string>; subscribes?: boolean })[] = SYNC_TABLES): CaptureSpec[] {
  return specs
    .filter((s) => s.class === "shared" || s.class === "owned")
    .map((s) => {
      // L7 bug B: without its columns a row would travel empty and park on every other host.
      if (s.fields === undefined) throw new Error(`sync: ${s.table} names no columns to sync`);
      return s as typeof s & { fields: string[] };
    })
    .map((s) => ({
      table: s.table,
      class: s.class as "shared" | "owned",
      primaryKey: [...s.primaryKey],
      fields: [...s.fields],
      projectSql: s.projectSql ?? null,
      ...(s.fieldSql === undefined ? {} : { fieldSql: { ...s.fieldSql } }),
      ...(s.subscribes === true ? { subscribes: true } : {}),
    }));
}
