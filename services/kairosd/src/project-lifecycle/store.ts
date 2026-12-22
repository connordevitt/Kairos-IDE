// KAI-340: storage handlers and queries for project archive, restore, and permanent deletion.
// Every mutation runs in a single writer transaction inside the SQLite worker:
// - Uses `project_purge_guard` so `usage_events`, `status_feedback`, and `status_samples` purge
//   cleanly for the target project only, keeping append-only triggers enforced everywhere else.
// - Suppresses M21 capture for child row purges (each peer runs its own local purge on receiving
//   the shared `projects.state` transition), and emits ONLY `projects.state` when syncing archive,
//   restore, or delete-everywhere. Local-only delete suppresses capture entirely and marks
//   `sync_subscriptions.ignored_at` so the project stays gone on this host.
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import type { DomainQueryDb, DomainTx } from "@kairos/domain";
import type { Tx } from "@kairos/storage";

/** Pass this URL in `openStorage`'s `handlerModules` (runs inside the SQLite worker). */
export const PROJECT_LIFECYCLE_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;

export type ProjectState = "active" | "archiving" | "archived" | "restoring" | "deleting" | "deleted";

export type ProjectLifecycleSnapshot = {
  project: {
    id: string;
    name: string;
    settings_scope: string | null;
    task_prefix: string | null;
    state: ProjectState;
    archived_at: number | null;
    deleted_at: number | null;
    archive_path: string | null;
    archive_bytes: number | null;
    archive_sha256: string | null;
    archive_summary_json: string | null;
    created_at: number;
    revision: number;
  };
  task_ids: string[];
  task_keys: string[];
  session_ids: string[];
  runtime_ids: string[];
  agent_ids: string[];
  running_agents: { agent_id: string; task_id: string; title: string | null; provider: string; session_id: string; runtime_epoch: number; state: string }[];
  pending_schedules: { schedule_id: string; title: string; task_id: string; state: string }[];
  repository_paths: string[];
  worktree_count: number;
  project_folder: string | null;
  exclusive_artifact_hashes: string[];
  shared_artifact_refs: { artifact_id: string; sha256: string; size: number }[];
  counts: {
    tasks: number;
    agents: number;
    sessions: number;
    artifacts: number;
    exclusive_artifacts: number;
    shared_artifacts: number;
    reports: number;
  };
  sync: {
    enabled: boolean;
    peer_count: number;
    other_holders: string[];
  };
};

export type ArchivedProjectRow = {
  project_id: string;
  name: string;
  archived_at: number | null;
  archive_path: string | null;
  archive_bytes: number | null;
  archive_sha256: string | null;
  summary: Record<string, unknown> | null;
};

type Row = Record<string, unknown>;

const PURGE_TABLES_WITH_SYNC_ROWS = [
  "tasks",
  "task_key_aliases",
  "library_links",
  "artifacts",
  "agents",
  "sessions",
  "workspaces",
  "attention",
  "completions",
  "schedules",
  "reports",
  "usage_events",
  "sync_files",
  "sync_file_conflicts",
] as const;

const RESTORE_TABLE_ORDER = [
  "repositories",
  "project_repositories",
  "project_folders",
  "tasks",
  "task_key_aliases",
  "workspaces",
  "agents",
  "workspace_assignments",
  "sessions",
  "observations",
  "user_prompts",
  "completions",
  "attention",
  "artifacts",
  "library_links",
  "context_files",
  "scoped_data",
  "report_schedules",
  "reports",
  "schedules",
  "schedule_runs",
  "usage_events",
  "status_feedback",
  "status_samples",
] as const;

const marks = (n: number): string => Array.from({ length: n }, () => "?").join(", ");

function maybeSuppress<T>(tx: Tx, fn: () => T): T {
  const sync = tx.sync;
  if (sync !== null && sync.ready) return sync.suppress(fn);
  return fn();
}

function tableExists(db: Pick<DomainQueryDb, "get">, name: string): boolean {
  return db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name) !== undefined;
}

function getIds(db: Pick<DomainQueryDb, "all">, sql: string, ...params: unknown[]): string[] {
  return (db.all(sql, ...params) as { id: string }[]).map((r) => r.id);
}

function collectProjectIds(db: Pick<DomainQueryDb, "all" | "get">, projectId: string): {
  taskIds: string[];
  taskKeys: string[];
  agentIds: string[];
  sessionIds: string[];
  runtimeIds: string[];
  repoIds: string[];
  exclusiveRepoIds: string[];
  workspaceIds: string[];
  artifactRows: { id: string; hash: string; size: number }[];
  exclusiveArtifactHashes: string[];
  sharedArtifactRefs: { artifact_id: string; sha256: string; size: number }[];
  reportScheduleIds: string[];
  reportIds: string[];
  scheduleIds: string[];
} {
  const taskRows = db.all("SELECT id, key FROM tasks WHERE project_id = ? ORDER BY id", projectId) as { id: string; key: string }[];
  const taskIds = taskRows.map((r) => r.id);
  const taskKeys = taskRows.map((r) => r.key);

  const agentIds = taskIds.length === 0 ? [] : getIds(db, `SELECT id FROM agents WHERE task_id IN (${marks(taskIds.length)})`, ...taskIds);
  const sessionRows = taskIds.length === 0
    ? []
    : (db.all(`SELECT id, runtime_id FROM sessions WHERE task_id IN (${marks(taskIds.length)})`, ...taskIds) as { id: string; runtime_id: string | null }[]);
  const sessionIds = sessionRows.map((r) => r.id);
  const runtimeIds = [...new Set(sessionRows.map((r) => r.runtime_id).filter((v): v is string => typeof v === "string" && v !== ""))];

  const repoIds = (db.all("SELECT repository_id AS id FROM project_repositories WHERE project_id = ?", projectId) as { id: string }[]).map((r) => r.id);
  const exclusiveRepoIds = repoIds.filter((repoId) => {
    const other = db.get("SELECT 1 FROM project_repositories WHERE repository_id = ? AND project_id <> ?", repoId, projectId);
    return other === undefined;
  });

  const wsConditions: string[] = [];
  const wsArgs: unknown[] = [];
  if (taskIds.length > 0) {
    wsConditions.push(`task_id IN (${marks(taskIds.length)})`);
    wsArgs.push(...taskIds);
  }
  if (exclusiveRepoIds.length > 0) {
    wsConditions.push(`(kind = 'primary' AND repository_id IN (${marks(exclusiveRepoIds.length)}))`);
    wsArgs.push(...exclusiveRepoIds);
  }
  const workspaceIds = wsConditions.length === 0 ? [] : getIds(db, `SELECT id FROM workspaces WHERE ${wsConditions.join(" OR ")}`, ...wsArgs);

  const artifactRows = db.all("SELECT id, hash, size FROM artifacts WHERE project_id = ? ORDER BY id", projectId) as { id: string; hash: string; size: number }[];
  const hashes = [...new Set(artifactRows.map((a) => a.hash))];
  const sharedHashes = new Set<string>();
  for (const h of hashes) {
    const other = db.get("SELECT 1 FROM artifacts WHERE hash = ? AND project_id <> ? LIMIT 1", h, projectId);
    if (other !== undefined) sharedHashes.add(h);
  }
  const exclusiveArtifactHashes = hashes.filter((h) => !sharedHashes.has(h));
  const sharedArtifactRefs = artifactRows
    .filter((a) => sharedHashes.has(a.hash))
    .map((a) => ({ artifact_id: a.id, sha256: a.hash, size: a.size }));

  const rsConditions = ["(scope_type = 'project' AND scope_id = ?)"];
  const rsArgs: unknown[] = [projectId];
  if (taskIds.length > 0) {
    rsConditions.push(`(scope_type = 'task' AND scope_id IN (${marks(taskIds.length)}))`);
    rsArgs.push(...taskIds);
  }
  const reportScheduleIds = getIds(db, `SELECT id FROM report_schedules WHERE ${rsConditions.join(" OR ")}`, ...rsArgs);
  const rConditions = [...rsConditions];
  const rArgs = [...rsArgs];
  if (reportScheduleIds.length > 0) {
    rConditions.push(`schedule_id IN (${marks(reportScheduleIds.length)})`);
    rArgs.push(...reportScheduleIds);
  }
  const reportIds = getIds(db, `SELECT id FROM reports WHERE ${rConditions.join(" OR ")}`, ...rArgs);
  const scheduleIds = taskIds.length === 0 ? [] : getIds(db, `SELECT id FROM schedules WHERE task_id IN (${marks(taskIds.length)})`, ...taskIds);

  return {
    taskIds,
    taskKeys,
    agentIds,
    sessionIds,
    runtimeIds,
    repoIds,
    exclusiveRepoIds,
    workspaceIds,
    artifactRows,
    exclusiveArtifactHashes,
    sharedArtifactRefs,
    reportScheduleIds,
    reportIds,
    scheduleIds,
  };
}

function purgeProjectRows(tx: DomainTx, projectId: string): {
  removed: Record<string, number>;
  exclusive_artifact_hashes: string[];
  task_keys: string[];
  session_ids: string[];
  runtime_ids: string[];
} {
  const ids = collectProjectIds(tx, projectId);
  const removed: Record<string, number> = {};
  const del = (table: string, sql: string, ...args: unknown[]) => {
    const info = tx.run(sql, ...args);
    removed[table] = (removed[table] ?? 0) + info.changes;
  };
  const delByIds = (table: string, col: string, list: string[]) => {
    if (list.length === 0) return;
    del(table, `DELETE FROM ${table} WHERE ${col} IN (${marks(list.length)})`, ...list);
  };

  // Track sync_rows / sync_field_clocks to remove after row deletion.
  const syncKeys: { table: string; id: string }[] = [];
  const track = (table: string, list: string[]) => {
    for (const id of list) syncKeys.push({ table, id });
  };
  track("tasks", ids.taskIds);
  track("agents", ids.agentIds);
  track("sessions", ids.sessionIds);
  track("workspaces", ids.workspaceIds);
  track("artifacts", ids.artifactRows.map((a) => a.id));
  track("schedules", ids.scheduleIds);
  track("reports", ids.reportIds);
  track("library_links", getIds(tx, "SELECT id FROM library_links WHERE project_id = ?", projectId));
  if (ids.taskIds.length > 0) {
    track("attention", getIds(tx, `SELECT id FROM attention WHERE task_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds));
    track("task_key_aliases", (tx.all(`SELECT key AS id FROM task_key_aliases WHERE task_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds) as { id: string }[]).map((r) => r.id));
  }
  if (ids.agentIds.length > 0) {
    track("completions", getIds(tx, `SELECT id FROM completions WHERE agent_id IN (${marks(ids.agentIds.length)})`, ...ids.agentIds));
  }

  tx.run("INSERT OR REPLACE INTO project_purge_guard (project_id) VALUES (?)", projectId);
  try {
    // 1. Append-only telemetry (guarded for this project_id only).
    delByIds("status_samples", "agent_id", ids.agentIds);
    delByIds("status_feedback", "task_id", ids.taskIds);
    delByIds("usage_events", "task_id", ids.taskIds);

    // 2. Agent/session child rows.
    delByIds("observations", "agent_id", ids.agentIds);
    del("user_prompts", "DELETE FROM user_prompts WHERE project_id = ?", projectId);
    delByIds("attention", "task_id", ids.taskIds);
    delByIds("attention", "agent_id", ids.agentIds);
    delByIds("attention", "session_id", ids.sessionIds);
    delByIds("completions", "agent_id", ids.agentIds);
    delByIds("completions", "session_id", ids.sessionIds);

    // 3. Schedules & reports.
    delByIds("schedule_runs", "schedule_id", ids.scheduleIds);
    delByIds("schedule_runs", "task_id", ids.taskIds);
    delByIds("schedules", "id", ids.scheduleIds);
    delByIds("reports", "id", ids.reportIds);
    delByIds("report_schedules", "id", ids.reportScheduleIds);

    // 4. Library & artifacts (clear self-reference before delete).
    del("library_links", "DELETE FROM library_links WHERE project_id = ?", projectId);
    if (ids.taskIds.length > 0) {
      del("library_links", `DELETE FROM library_links WHERE origin_task_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds);
    }
    tx.run("UPDATE artifacts SET supersedes = NULL WHERE project_id = ?", projectId);
    del("artifacts", "DELETE FROM artifacts WHERE project_id = ?", projectId);

    // 5. Rebuilt indexes.
    del("context_files", "DELETE FROM context_files WHERE scope = 'project' AND owner_id = ?", projectId);
    if (ids.taskIds.length > 0) {
      del("context_files", `DELETE FROM context_files WHERE scope = 'task' AND owner_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds);
    }
    del("scoped_data", "DELETE FROM scoped_data WHERE project_id = ?", projectId);
    delByIds("scoped_data", "task_id", ids.taskIds);

    // 6. Detach durable operations audit rows (task_id is nullable and not identity-locked).
    if (ids.taskIds.length > 0) {
      tx.run(`UPDATE operations SET task_id = NULL WHERE task_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds);
    }

    // 7. Workspaces, agents, sessions, tasks.
    delByIds("workspace_assignments", "agent_id", ids.agentIds);
    delByIds("workspace_assignments", "workspace_id", ids.workspaceIds);
    delByIds("sessions", "id", ids.sessionIds);
    delByIds("agents", "id", ids.agentIds);
    delByIds("workspaces", "id", ids.workspaceIds);
    delByIds("task_key_aliases", "task_id", ids.taskIds);
    del("tasks", "DELETE FROM tasks WHERE project_id = ?", projectId);

    // 8. Project-repo & folder links; drop repositories only if orphaned.
    del("project_folders", "DELETE FROM project_folders WHERE project_id = ?", projectId);
    del("project_repositories", "DELETE FROM project_repositories WHERE project_id = ?", projectId);
    for (const repoId of ids.exclusiveRepoIds) {
      const used = tx.get("SELECT 1 FROM workspaces WHERE repository_id = ? LIMIT 1", repoId);
      if (used === undefined) {
        del("repositories", "DELETE FROM repositories WHERE id = ?", repoId);
      }
    }

    // 9. Sync file tables & peer mirrors for this project.
    if (tableExists(tx, "sync_file_conflicts")) {
      del("sync_file_conflicts", "DELETE FROM sync_file_conflicts WHERE project_id = ?", projectId);
    }
    if (tableExists(tx, "sync_files_local")) {
      del("sync_files_local", "DELETE FROM sync_files_local WHERE id IN (SELECT id FROM sync_files WHERE project_id = ?)", projectId);
    }
    if (tableExists(tx, "sync_files")) {
      track("sync_files", getIds(tx, "SELECT id FROM sync_files WHERE project_id = ?", projectId));
      del("sync_files", "DELETE FROM sync_files WHERE project_id = ?", projectId);
    }
    if (ids.taskIds.length > 0) {
      for (const mirror of ["peer_usage_events", "peer_schedules", "peer_attention", "peer_sessions", "peer_workspaces", "peer_agents"]) {
        if (tableExists(tx, mirror)) delByIds(mirror, "task_id", ids.taskIds);
      }
      if (tableExists(tx, "peer_completions")) {
        del("peer_completions", `DELETE FROM peer_completions WHERE agent_id IN (SELECT id FROM peer_agents WHERE task_id IN (${marks(ids.taskIds.length)}))`, ...ids.taskIds);
      }
    }
    if (tableExists(tx, "peer_reports")) {
      del("peer_reports", "DELETE FROM peer_reports WHERE scope_type = 'project' AND scope_id = ?", projectId);
      if (ids.taskIds.length > 0) {
        del("peer_reports", `DELETE FROM peer_reports WHERE scope_type = 'task' AND scope_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds);
      }
    }
    if (tableExists(tx, "peer_project_repositories")) {
      del("peer_project_repositories", "DELETE FROM peer_project_repositories WHERE project_id = ?", projectId);
    }

    // 10. Clean sync metadata for purged rows (project row itself handled by caller).
    if (tableExists(tx, "sync_field_clocks") && tableExists(tx, "sync_rows")) {
      for (const k of syncKeys) {
        tx.run("DELETE FROM sync_field_clocks WHERE table_name = ? AND row_id = ?", k.table, k.id);
        tx.run("DELETE FROM sync_rows WHERE table_name = ? AND row_id = ?", k.table, k.id);
      }
      for (const table of PURGE_TABLES_WITH_SYNC_ROWS) {
        if (table === "sync_files" || table === "sync_file_conflicts") {
          tx.run("DELETE FROM sync_rows WHERE table_name = ? AND project_id = ?", table, projectId);
        }
      }
    }
  } finally {
    tx.run("DELETE FROM project_purge_guard WHERE project_id = ?", projectId);
  }

  return {
    removed,
    exclusive_artifact_hashes: ids.exclusiveArtifactHashes,
    task_keys: ids.taskKeys,
    session_ids: ids.sessionIds,
    runtime_ids: ids.runtimeIds,
  };
}

function insertRow(tx: DomainTx, table: string, row: Row): void {
  const cols = Object.keys(row);
  if (cols.length === 0) return;
  const colSql = cols.map((c) => `"${c.replaceAll('"', '""')}"`).join(", ");
  tx.run(`INSERT OR IGNORE INTO ${table} (${colSql}) VALUES (${marks(cols.length)})`, ...cols.map((c) => row[c]));
}

export const handlers = {
  "project.lifecycle.mark_state"(tx: DomainTx, raw: unknown): { ok: true; state: ProjectState } {
    const { project_id: projectId, state } = raw as { project_id: string; state: ProjectState };
    if (projectId === APP_PROJECT_ID) throw new Error("the All project cannot be archived or deleted");
    tx.run("UPDATE projects SET state = ? WHERE id = ?", state, projectId);
    return { ok: true, state };
  },

  "project.lifecycle.cancel_schedules"(tx: DomainTx, raw: unknown): { cancelled: number } {
    const { project_id: projectId, now } = raw as { project_id: string; now: number };
    const info = tx.run(
      `UPDATE schedules SET state = 'failed', finished_at = ?, outcome_detail = 'cancelled: project lifecycle transition', updated_at = ?, revision = revision + 1
       WHERE state = 'pending' AND task_id IN (SELECT id FROM tasks WHERE project_id = ?)`,
      now,
      now,
      projectId,
    );
    return { cancelled: info.changes };
  },

  "project.lifecycle.commit_archive"(tx: Tx, raw: unknown): {
    removed: Record<string, number>;
    exclusive_artifact_hashes: string[];
    task_keys: string[];
    session_ids: string[];
    runtime_ids: string[];
  } {
    const args = raw as {
      project_id: string;
      archived_at: number;
      archive_path: string;
      archive_bytes: number;
      archive_sha256: string;
      archive_summary_json: string;
      emit_sync?: boolean;
    };
    if (args.project_id === APP_PROJECT_ID) throw new Error("the All project cannot be archived");
    const result = maybeSuppress(tx, () => purgeProjectRows(tx, args.project_id));
    if (tableExists(tx, "sync_subscriptions")) {
      tx.run("DELETE FROM sync_subscriptions WHERE project_id = ?", args.project_id);
    }
    const updateProject = () => {
      tx.run(
        `UPDATE projects
         SET state = 'archived', archived_at = ?, task_prefix = NULL,
             archive_path = ?, archive_bytes = ?, archive_sha256 = ?, archive_summary_json = ?,
             revision = revision + 1
         WHERE id = ?`,
        args.archived_at,
        args.archive_path,
        args.archive_bytes,
        args.archive_sha256,
        args.archive_summary_json,
        args.project_id,
      );
    };
    if (args.emit_sync === false) maybeSuppress(tx, updateProject);
    else updateProject();
    tx.appendEvent(
      "project.archived",
      { type: "project", id: args.project_id },
      { project_id: args.project_id, archived_at: args.archived_at, archive_bytes: args.archive_bytes, removed: result.removed },
    );
    return result;
  },

  "project.lifecycle.commit_restore"(tx: Tx, raw: unknown): { restored: Record<string, number>; task_prefix: string | null } {
    const args = raw as {
      project_id: string;
      tables: Record<string, Row[]>;
      task_prefix: string | null;
      now: number;
    };
    if (args.project_id === APP_PROJECT_ID) throw new Error("the All project cannot be restored");
    const restored: Record<string, number> = {};
    const artifactSupersedes: { id: string; supersedes: string }[] = [];

    maybeSuppress(tx, () => {
      for (const table of RESTORE_TABLE_ORDER) {
        const rows = args.tables[table];
        if (!Array.isArray(rows) || rows.length === 0) continue;
        let count = 0;
        for (const row of rows) {
          if (table === "artifacts" && typeof row["supersedes"] === "string") {
            artifactSupersedes.push({ id: String(row["id"]), supersedes: row["supersedes"] });
            insertRow(tx, table, { ...row, supersedes: null });
          } else {
            insertRow(tx, table, row);
          }
          count += 1;
        }
        restored[table] = count;
      }
      for (const link of artifactSupersedes) {
        tx.run("UPDATE artifacts SET supersedes = ? WHERE id = ?", link.supersedes, link.id);
      }
      if (tableExists(tx, "sync_subscriptions")) {
        tx.run(
          "INSERT INTO sync_subscriptions (project_id, subscribed_at, needs_snapshot, ignored_at) VALUES (?, ?, 0, NULL) ON CONFLICT (project_id) DO UPDATE SET ignored_at = NULL, needs_snapshot = 0",
          args.project_id,
          args.now,
        );
      }
    });

    tx.run(
      `UPDATE projects
       SET state = 'active', archived_at = NULL, deleted_at = NULL, task_prefix = ?,
           archive_path = NULL, archive_bytes = NULL, archive_sha256 = NULL, archive_summary_json = NULL,
           revision = revision + 1
       WHERE id = ?`,
      args.task_prefix,
      args.project_id,
    );
    tx.appendEvent(
      "project.restored",
      { type: "project", id: args.project_id },
      { project_id: args.project_id, task_prefix: args.task_prefix, restored },
    );
    return { restored, task_prefix: args.task_prefix };
  },

  "project.lifecycle.commit_delete"(tx: Tx, raw: unknown): {
    removed: Record<string, number>;
    exclusive_artifact_hashes: string[];
    task_keys: string[];
    session_ids: string[];
    runtime_ids: string[];
    archive_path: string | null;
  } {
    const args = raw as {
      project_id: string;
      scope: "local" | "everywhere";
      now: number;
      emit_sync?: boolean;
    };
    if (args.project_id === APP_PROJECT_ID) throw new Error("the All project cannot be deleted");
    const existing = tx.get("SELECT archive_path FROM projects WHERE id = ?", args.project_id) as { archive_path: string | null } | undefined;
    const archivePath = existing?.archive_path ?? null;

    const result = maybeSuppress(tx, () => purgeProjectRows(tx, args.project_id));
    if (args.scope === "local") {
      maybeSuppress(tx, () => {
        if (tableExists(tx, "sync_field_clocks") && tableExists(tx, "sync_rows")) {
          tx.run("DELETE FROM sync_field_clocks WHERE table_name = 'projects' AND row_id = ?", args.project_id);
          tx.run("DELETE FROM sync_rows WHERE table_name = 'projects' AND row_id = ?", args.project_id);
        }
        tx.run("DELETE FROM projects WHERE id = ?", args.project_id);
        if (tableExists(tx, "sync_subscriptions")) {
          tx.run(
            "INSERT INTO sync_subscriptions (project_id, subscribed_at, needs_snapshot, ignored_at) VALUES (?, ?, 0, ?) ON CONFLICT (project_id) DO UPDATE SET ignored_at = excluded.ignored_at, needs_snapshot = 0",
            args.project_id,
            args.now,
            args.now,
          );
        }
      });
    } else {
      if (tableExists(tx, "sync_subscriptions")) {
        tx.run("DELETE FROM sync_subscriptions WHERE project_id = ?", args.project_id);
      }
      const markDeleted = () => {
        tx.run(
          `UPDATE projects
           SET state = 'deleted', deleted_at = ?, archived_at = NULL, task_prefix = NULL,
               archive_path = NULL, archive_bytes = NULL, archive_sha256 = NULL, archive_summary_json = NULL,
               revision = revision + 1
           WHERE id = ?`,
          args.now,
          args.project_id,
        );
      };
      if (args.emit_sync === false) maybeSuppress(tx, markDeleted);
      else markDeleted();
    }
    tx.appendEvent(
      "project.deleted",
      { type: "project", id: args.project_id },
      { project_id: args.project_id, scope: args.scope, removed: result.removed },
    );
    return { ...result, archive_path: archivePath };
  },
};

export const queries = {
  "project.lifecycle.get"(db: DomainQueryDb, raw: unknown): ProjectLifecycleSnapshot | null {
    const { project_id: projectId } = raw as { project_id: string };
    const row = db.get("SELECT * FROM projects WHERE id = ?", projectId) as ProjectLifecycleSnapshot["project"] | undefined;
    if (row === undefined) return null;
    const ids = collectProjectIds(db, projectId);
    const runningAgents = ids.taskIds.length === 0
      ? []
      : (db.all(
          `SELECT a.id AS agent_id, a.task_id, a.title, a.provider, s.id AS session_id, s.epoch AS runtime_epoch, s.state
           FROM sessions s JOIN agents a ON a.id = s.agent_id
           WHERE s.task_id IN (${marks(ids.taskIds.length)}) AND s.state IN ('created','starting','running','waiting_input','waiting_approval','blocked')
           ORDER BY s.created_at`,
          ...ids.taskIds,
        ) as ProjectLifecycleSnapshot["running_agents"]);
    const pendingSchedules = ids.taskIds.length === 0
      ? []
      : (db.all(
          `SELECT id AS schedule_id, title, task_id, state FROM schedules
           WHERE state = 'pending' AND task_id IN (${marks(ids.taskIds.length)}) ORDER BY fire_at`,
          ...ids.taskIds,
        ) as ProjectLifecycleSnapshot["pending_schedules"]);
    const repoPaths = ids.repoIds.length === 0
      ? []
      : (db.all(`SELECT primary_path FROM repositories WHERE id IN (${marks(ids.repoIds.length)}) ORDER BY primary_path`, ...ids.repoIds) as { primary_path: string }[]).map((r) => r.primary_path);
    const worktreeCount = ids.taskIds.length === 0
      ? 0
      : (db.get(`SELECT count(*) AS n FROM workspaces WHERE kind = 'linked' AND state NOT IN ('purged') AND task_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds) as { n: number }).n;
    const folderRow = tableExists(db, "project_folders")
      ? (db.get("SELECT path FROM project_folders WHERE project_id = ?", projectId) as { path: string } | undefined)
      : undefined;

    let syncEnabled = false;
    let peerCount = 0;
    const otherHolders: string[] = [];
    if (tableExists(db, "peer_settings")) {
      const s = db.get("SELECT enabled FROM peer_settings WHERE id = 1") as { enabled?: number } | undefined;
      syncEnabled = s?.enabled === 1;
    }
    if (tableExists(db, "peer_hosts") && tableExists(db, "sync_peers")) {
      const peers = db.all(
        `SELECT p.host_id, p.label, p.subscriptions_json FROM sync_peers p
         JOIN peer_hosts h ON h.host_id = p.host_id
         WHERE h.revoked_at IS NULL`,
      ) as { host_id: string; label: string; subscriptions_json: string | null }[];
      peerCount = peers.length;
      for (const peer of peers) {
        if (peer.subscriptions_json === null) continue;
        try {
          const subs = JSON.parse(peer.subscriptions_json) as unknown[];
          if (subs.includes(projectId)) otherHolders.push(peer.label);
        } catch {
          /* ignore */
        }
      }
    }

    return {
      project: row,
      task_ids: ids.taskIds,
      task_keys: ids.taskKeys,
      session_ids: ids.sessionIds,
      runtime_ids: ids.runtimeIds,
      agent_ids: ids.agentIds,
      running_agents: runningAgents,
      pending_schedules: pendingSchedules,
      repository_paths: repoPaths,
      worktree_count: worktreeCount,
      project_folder: folderRow?.path ?? null,
      exclusive_artifact_hashes: ids.exclusiveArtifactHashes,
      shared_artifact_refs: ids.sharedArtifactRefs,
      counts: {
        tasks: ids.taskIds.length,
        agents: ids.agentIds.length,
        sessions: ids.sessionIds.length,
        artifacts: ids.artifactRows.length,
        exclusive_artifacts: ids.exclusiveArtifactHashes.length,
        shared_artifacts: ids.sharedArtifactRefs.length,
        reports: ids.reportIds.length,
      },
      sync: { enabled: syncEnabled, peer_count: peerCount, other_holders: otherHolders },
    };
  },

  "project.lifecycle.archived_list"(db: DomainQueryDb): ArchivedProjectRow[] {
    const rows = db.all(
      "SELECT id, name, archived_at, archive_path, archive_bytes, archive_sha256, archive_summary_json FROM projects WHERE state = 'archived' ORDER BY archived_at DESC, id ASC",
    ) as {
      id: string;
      name: string;
      archived_at: number | null;
      archive_path: string | null;
      archive_bytes: number | null;
      archive_sha256: string | null;
      archive_summary_json: string | null;
    }[];
    return rows.map((r) => {
      let summary: Record<string, unknown> | null = null;
      if (r.archive_summary_json !== null) {
        try {
          summary = JSON.parse(r.archive_summary_json) as Record<string, unknown>;
        } catch {
          summary = null;
        }
      }
      return {
        project_id: r.id,
        name: r.name,
        archived_at: r.archived_at,
        archive_path: r.archive_path,
        archive_bytes: r.archive_bytes,
        archive_sha256: r.archive_sha256,
        summary,
      };
    });
  },

  "project.lifecycle.transient_list"(db: DomainQueryDb): { id: string; state: ProjectState; archive_path: string | null; archive_sha256: string | null }[] {
    return db.all(
      "SELECT id, state, archive_path, archive_sha256 FROM projects WHERE state IN ('archiving','restoring','deleting') ORDER BY id",
    ) as { id: string; state: ProjectState; archive_path: string | null; archive_sha256: string | null }[];
  },

  "project.lifecycle.dump"(db: DomainQueryDb, raw: unknown): {
    schema_version: number;
    host_id: string;
    tables: Record<string, Row[]>;
    task_aliases: { old_key: string; task_key: string; task_id: string }[];
    exclusive_artifact_hashes: string[];
    shared_artifact_refs: { artifact_id: string; sha256: string; size: number }[];
    task_keys: string[];
    session_ids: string[];
    runtime_ids: string[];
  } {
    const { project_id: projectId } = raw as { project_id: string };
    const ids = collectProjectIds(db, projectId);
    const schemaVersion = (db.get("SELECT max(version) AS v FROM schema_migrations") as { v: number | null }).v ?? 0;
    const hostRow = tableExists(db, "sync_host") ? (db.get("SELECT host_id FROM sync_host WHERE id = 1") as { host_id: string } | undefined) : undefined;
    const byIds = (table: string, col: string, list: string[]): Row[] =>
      list.length === 0 ? [] : (db.all(`SELECT * FROM ${table} WHERE ${col} IN (${marks(list.length)})`, ...list) as Row[]);

    const tables: Record<string, Row[]> = {
      repositories: byIds("repositories", "id", ids.repoIds),
      project_repositories: db.all("SELECT * FROM project_repositories WHERE project_id = ?", projectId) as Row[],
      project_folders: tableExists(db, "project_folders") ? (db.all("SELECT * FROM project_folders WHERE project_id = ?", projectId) as Row[]) : [],
      tasks: db.all("SELECT * FROM tasks WHERE project_id = ? ORDER BY id", projectId) as Row[],
      task_key_aliases: byIds("task_key_aliases", "task_id", ids.taskIds),
      workspaces: byIds("workspaces", "id", ids.workspaceIds),
      agents: byIds("agents", "id", ids.agentIds),
      workspace_assignments: byIds("workspace_assignments", "agent_id", ids.agentIds),
      sessions: byIds("sessions", "id", ids.sessionIds),
      observations: byIds("observations", "agent_id", ids.agentIds),
      user_prompts: db.all("SELECT * FROM user_prompts WHERE project_id = ?", projectId) as Row[],
      completions: byIds("completions", "agent_id", ids.agentIds),
      attention: byIds("attention", "task_id", ids.taskIds),
      artifacts: db.all("SELECT * FROM artifacts WHERE project_id = ? ORDER BY id", projectId) as Row[],
      library_links: db.all("SELECT * FROM library_links WHERE project_id = ?", projectId) as Row[],
      context_files: [
        ...(db.all("SELECT * FROM context_files WHERE scope = 'project' AND owner_id = ?", projectId) as Row[]),
        ...(ids.taskIds.length === 0 ? [] : (db.all(`SELECT * FROM context_files WHERE scope = 'task' AND owner_id IN (${marks(ids.taskIds.length)})`, ...ids.taskIds) as Row[])),
      ],
      scoped_data: [
        ...(db.all("SELECT * FROM scoped_data WHERE project_id = ?", projectId) as Row[]),
        ...byIds("scoped_data", "task_id", ids.taskIds),
      ],
      report_schedules: byIds("report_schedules", "id", ids.reportScheduleIds),
      reports: byIds("reports", "id", ids.reportIds),
      schedules: byIds("schedules", "id", ids.scheduleIds),
      schedule_runs: byIds("schedule_runs", "schedule_id", ids.scheduleIds),
      usage_events: byIds("usage_events", "task_id", ids.taskIds),
      status_feedback: byIds("status_feedback", "task_id", ids.taskIds),
      status_samples: byIds("status_samples", "agent_id", ids.agentIds),
    };

    const keyById = new Map((tables["tasks"] ?? []).map((t) => [String(t["id"]), String(t["key"])]));
    const taskAliases = (tables["task_key_aliases"] ?? []).map((r) => ({
      old_key: String(r["key"]),
      task_key: keyById.get(String(r["task_id"])) ?? "",
      task_id: String(r["task_id"]),
    }));

    return {
      schema_version: schemaVersion,
      host_id: hostRow?.host_id ?? "local",
      tables,
      task_aliases: taskAliases,
      exclusive_artifact_hashes: ids.exclusiveArtifactHashes,
      shared_artifact_refs: ids.sharedArtifactRefs,
      task_keys: ids.taskKeys,
      session_ids: ids.sessionIds,
      runtime_ids: ids.runtimeIds,
    };
  },

  "project.lifecycle.prefix_check"(db: DomainQueryDb, raw: unknown): { prefix_taken: boolean; key_collisions: string[] } {
    const { project_id: projectId, prefix, task_keys: taskKeys } = raw as { project_id: string; prefix: string | null; task_keys: string[] };
    let prefixTaken = false;
    if (prefix !== null && prefix !== "") {
      prefixTaken = db.get("SELECT 1 FROM projects WHERE upper(task_prefix) = upper(?) AND id <> ? AND state <> 'deleted' LIMIT 1", prefix, projectId) !== undefined;
    }
    const collisions: string[] = [];
    for (const key of taskKeys) {
      const hitTask = db.get("SELECT 1 FROM tasks WHERE upper(key) = upper(?) LIMIT 1", key);
      const hitAlias = tableExists(db, "task_key_aliases") ? db.get("SELECT 1 FROM task_key_aliases WHERE upper(key) = upper(?) LIMIT 1", key) : undefined;
      if (hitTask !== undefined || hitAlias !== undefined) collisions.push(key);
    }
    return { prefix_taken: prefixTaken, key_collisions: collisions };
  },
};

export const projectLifecycleModule = { handlers, queries };
