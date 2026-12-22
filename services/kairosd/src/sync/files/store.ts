// M21 section 7 (KAI-193 L3): the storage handler module for the shared file manifest. It runs
// inside the storage writer and reader workers, so it imports nothing from kairosd.
//
// Every write names the manifest version it was decided against (`expect_hlc`, null for a new
// row). A remote change that landed in between makes that entry `stale`: nothing is written for it
// and the reconciler decides again from the new state. The sync engine's capture triggers (L1) turn
// sync_files and sync_file_conflicts writes into change-log rows in the same transaction.
//
// Writer handlers (storage.apply):
// - sync_files.record     local versions (or deletions) observed on disk; updates the manifest row
//                         and this host's local state together.
// - sync_files.synced     this host's disk now holds the manifest's version (taken, or already there).
// - sync_files.fetch      sets fetch_state for rows whose content has not arrived.
// - sync_files.conflict   records a conflict copy and raises one attention item naming both versions.
// - sync_files.fetch_receipt  commits the receipt of a `sync.files.fetch` whose effect already ran.
// Reader queries: sync_files.state, sync_files.get, sync_files.owners, sync_files.by_sha,
// sync_files.elsewhere, sync_files.status, sync_files.conflicts, sync_files.conflict_counts, sync_files.host_labels.
import { APP_PROJECT_ID, NOTICE_REASON, raiseAttention, type DomainQueryDb, type DomainTx } from "@kairos/domain";
import { fileId, type FileScope } from "./paths.js";
import { THIS_HOST_PLURAL } from "@kairos/domain/host";

/** Pass this in `openStorage`'s `handlerModules`. */
export const SYNC_FILES_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;

export type Scope = "project" | "task" | "user";

/** A manifest row joined with this host's local state (local columns null when never reconciled). */
export interface FileRow {
  id: string;
  scope: Scope;
  owner_id: string | null;
  project_id: string;
  path: string;
  sha256: string | null;
  size: number;
  hlc: string;
  origin_host_id: string;
  deleted: number;
  base_sha256: string | null;
  synced_sha256: string | null;
  synced_hlc: string | null;
  synced_origin: string | null;
  synced_base_sha256: string | null;
  disk_size: number | null;
  disk_mtime_ms: number | null;
  fetch_state: "eager" | "lazy" | "failed" | null;
  /** 1 when the local row exists. */
  has_local: number;
}

/** `sync_files.owners`: the projects and tasks on this host, and who made each. */
export interface OwnerRows {
  projects: { id: string; kept: number; origin: string | null }[];
  tasks: { id: string; key: string; project_id: string; origin: string | null }[];
}

export interface RecordEntry {
  id: string;
  scope: Scope;
  owner_id: string | null;
  project_id: string;
  path: string;
  sha256: string | null;
  size: number;
  hlc: string;
  origin_host_id: string;
  base_sha256: string | null;
  disk_size: number | null;
  disk_mtime_ms: number | null;
  /** The manifest row's hlc the decision was made against; null when the row did not exist. */
  expect_hlc: string | null;
}

export interface SyncedEntry {
  id: string;
  expect_hlc: string;
  disk_size: number | null;
  disk_mtime_ms: number | null;
}

export interface ConflictEntry {
  id: string;
  file_id: string;
  project_id: string;
  scope: Scope;
  owner_id: string | null;
  path: string;
  copy_path: string;
  kept_sha256: string;
  kept_hlc: string;
  kept_origin: string;
  copy_sha256: string;
  copy_hlc: string;
  copy_origin: string;
  created_by: string;
  /** Labels for the attention text. */
  kept_label: string;
  copy_label: string;
  /** Set when one host held both files: the copy's name before, which differs from `path` only in case. */
  copy_was?: string;
}

const ROW_SQL = `SELECT f.*, l.synced_sha256, l.synced_hlc, l.synced_origin, l.synced_base_sha256, l.disk_size, l.disk_mtime_ms, l.fetch_state,
  (l.id IS NOT NULL) AS has_local FROM sync_files f LEFT JOIN sync_files_local l ON l.id = f.id`;

function currentHlc(tx: DomainTx, id: string): string | null {
  return (tx.get("SELECT hlc FROM sync_files WHERE id = ?", id) as { hlc: string } | undefined)?.hlc ?? null;
}

function setLocal(tx: DomainTx, id: string, local: { sha256: string | null; hlc: string; origin: string; base: string | null; disk_size: number | null; disk_mtime_ms: number | null }): void {
  tx.run(
    `INSERT INTO sync_files_local (id, synced_sha256, synced_hlc, synced_origin, synced_base_sha256, disk_size, disk_mtime_ms, fetch_state, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT (id) DO UPDATE SET synced_sha256 = excluded.synced_sha256, synced_hlc = excluded.synced_hlc, synced_origin = excluded.synced_origin,
       synced_base_sha256 = excluded.synced_base_sha256, disk_size = excluded.disk_size, disk_mtime_ms = excluded.disk_mtime_ms, fetch_state = NULL,
       updated_at = excluded.updated_at`,
    id, local.sha256, local.hlc, local.origin, local.base, local.disk_size, local.disk_mtime_ms, tx.now(),
  );
}

/** A deleted conflict copy resolves its conflict row (the user dealt with it). */
function resolveCopy(tx: DomainTx, e: { scope: Scope; owner_id: string | null; path: string }): void {
  tx.run("UPDATE sync_file_conflicts SET resolved_at = ? WHERE scope = ? AND owner_id IS ? AND copy_path = ? AND resolved_at IS NULL", tx.now(), e.scope, e.owner_id, e.path);
}

function record(tx: DomainTx, raw: unknown): { written: string[]; stale: string[] } {
  const { entries } = raw as { entries: RecordEntry[] };
  const written: string[] = [];
  const stale: string[] = [];
  for (const e of entries) {
    if (currentHlc(tx, e.id) !== e.expect_hlc) {
      stale.push(e.id);
      continue;
    }
    const deleted = e.sha256 === null ? 1 : 0;
    // UPDATE, then INSERT when there was no row: never an upsert. SQLite lets an upsert's conflict
    // policy override the INSERT OR REPLACE in L1's capture trigger, which then fails on
    // sync_field_clocks (the second write of a path would abort).
    const size = deleted ? 0 : e.size;
    const updated = tx.run(
      `UPDATE sync_files SET project_id = ?, sha256 = ?, size = ?, hlc = ?, origin_host_id = ?, deleted = ?, base_sha256 = ? WHERE id = ?`,
      e.project_id, e.sha256, size, e.hlc, e.origin_host_id, deleted, e.base_sha256, e.id,
    );
    if (updated.changes === 0) {
      tx.run(
        `INSERT INTO sync_files (id, scope, owner_id, project_id, path, sha256, size, hlc, origin_host_id, deleted, base_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        e.id, e.scope, e.owner_id, e.project_id, e.path, e.sha256, size, e.hlc, e.origin_host_id, deleted, e.base_sha256,
      );
    }
    setLocal(tx, e.id, { sha256: e.sha256, hlc: e.hlc, origin: e.origin_host_id, base: e.base_sha256, disk_size: e.disk_size, disk_mtime_ms: e.disk_mtime_ms });
    if (deleted) resolveCopy(tx, e);
    written.push(e.id);
  }
  return { written, stale };
}

function synced(tx: DomainTx, raw: unknown): { written: string[]; stale: string[] } {
  const { entries } = raw as { entries: SyncedEntry[] };
  const written: string[] = [];
  const stale: string[] = [];
  for (const e of entries) {
    const row = tx.get("SELECT sha256, hlc, origin_host_id, base_sha256, scope, owner_id, path, deleted FROM sync_files WHERE id = ?", e.id) as
      | { sha256: string | null; hlc: string; origin_host_id: string; base_sha256: string | null; scope: Scope; owner_id: string | null; path: string; deleted: number }
      | undefined;
    if (row === undefined || row.hlc !== e.expect_hlc) {
      stale.push(e.id);
      continue;
    }
    setLocal(tx, e.id, { sha256: row.sha256, hlc: row.hlc, origin: row.origin_host_id, base: row.base_sha256, disk_size: e.disk_size, disk_mtime_ms: e.disk_mtime_ms });
    if (row.deleted === 1) resolveCopy(tx, row);
    written.push(e.id);
  }
  return { written, stale };
}

function fetch(tx: DomainTx, raw: unknown): { changed: number } {
  const { ids, state } = raw as { ids: string[]; state: "eager" | "lazy" | "failed" | null };
  let changed = 0;
  for (const id of ids) {
    changed += tx.run(
      `INSERT INTO sync_files_local (id, fetch_state, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET fetch_state = excluded.fetch_state, updated_at = excluded.updated_at`,
      id, state, tx.now(),
    ).changes;
  }
  return { changed };
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

function conflict(tx: DomainTx, raw: unknown): { conflict_id: string; attention_id: string | null } {
  const c = raw as ConflictEntry;
  tx.run(
    `INSERT INTO sync_file_conflicts (id, file_id, project_id, scope, owner_id, path, copy_path, kept_sha256, kept_hlc, kept_origin, copy_sha256, copy_hlc,
       copy_origin, created_at, created_by, resolved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    c.id, c.file_id, c.project_id, c.scope, c.owner_id, c.path, c.copy_path, c.kept_sha256, c.kept_hlc, c.kept_origin, c.copy_sha256, c.copy_hlc,
    c.copy_origin, tx.now(), c.created_by,
  );
  const taskId = c.scope === "task" && tx.get("SELECT 1 AS ok FROM tasks WHERE id = ?", c.owner_id) !== undefined ? c.owner_id : null;
  const title = clip(`Sync conflict: ${c.path}`, 120);
  const twoNames = c.copy_was !== undefined;
  const body = twoNames
    ? `${c.copy_label} had both ${c.path} and ${c.copy_was}. A Mac treats these names as one file, so only one can sync under that name. Kept ${c.path} and renamed ${c.copy_was} to ${c.copy_path}. Compare them, keep what you want, then delete the copy.`
    : `Both ${THIS_HOST_PLURAL} changed ${c.path}. Kept ${c.kept_label}'s version at the path and saved ${c.copy_label}'s version beside it as ${c.copy_path}. Compare them, keep what you want, then delete the copy.`;
  const raised = raiseAttention(tx, {
    scope: taskId === null ? "host" : "task",
    agent_id: null,
    task_id: taskId,
    session_id: null,
    host_session_id: null,
    runtime_id: null,
    kind: "requested",
    reason: NOTICE_REASON,
    summary: clip(twoNames ? `${title}: ${c.copy_was} has the same name on a Mac, renamed to a copy` : `${title}: kept ${c.kept_label}'s version, saved ${c.copy_label}'s as a copy`, 200),
    source: "coordinator",
    channel: "sync:files",
    observed_at: tx.now(),
    completion_id: null,
    status_event_seq: "self",
    when_open: "update",
    dedupe_key: `sync-conflict:${c.id}`,
    notice: { title, body: clip(body, 4000), file: null },
  });
  return { conflict_id: c.id, attention_id: raised.attention_id };
}

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "sync_files.record": record,
  "sync_files.synced": synced,
  "sync_files.fetch": fetch,
  "sync_files.conflict": conflict,
  /** `sync.files.fetch` over KSP: the fetch already ran (receipted effect); this commits its receipt. */
  "sync_files.fetch_receipt": (_tx: DomainTx, args: unknown): unknown => args,
};

export interface StatusRow {
  project_id: string;
  eager_files: number;
  eager_bytes: number;
  lazy_files: number;
  lazy_bytes: number;
  conflicts: number;
}

export interface ConflictView {
  id: string;
  file_id: string;
  project_id: string;
  scope: Scope;
  owner_id: string | null;
  task_key: string | null;
  path: string;
  copy_path: string;
  kept_hlc: string;
  kept_origin: string;
  copy_hlc: string;
  copy_origin: string;
  /** ISO timestamp (KSP Timestamp); stored as epoch ms. */
  created_at: string;
  created_by: string;
  resolved_at: string | null;
}

/** Rows whose content this host does not hold yet: the manifest names a version other than the synced one. */
const PENDING = "f.deleted = 0 AND (l.synced_sha256 IS NULL OR l.synced_sha256 != f.sha256)";

export const queries = {
  /** Every row with its local state, optionally limited to some IDs. */
  "sync_files.state": (db: DomainQueryDb, raw: unknown): FileRow[] => {
    const ids = (raw as { ids?: string[] } | undefined)?.ids;
    if (ids === undefined) return db.all(`${ROW_SQL} ORDER BY f.id`) as FileRow[];
    if (ids.length === 0) return [];
    return db.all(`${ROW_SQL} WHERE f.id IN (${ids.map(() => "?").join(",")})`, ...ids) as FileRow[];
  },
  "sync_files.get": (db: DomainQueryDb, raw: unknown): FileRow | null => (db.get(`${ROW_SQL} WHERE f.id = ?`, (raw as { id: string }).id) as FileRow | undefined) ?? null,
  /** Projects and tasks on this host: the scan maps tasks/<KEY> to a task ID through this. */
  "sync_files.owners": (db: DomainQueryDb): OwnerRows => ({
    // `kept`: this host keeps the project (sync_subscriptions; "All" always; and one sync has not
    // recorded yet, which was made here). `origin`: the host that made the row, null when not recorded.
    projects: db.all(
      `SELECT p.id, (p.state = 'active' AND (p.id = ? OR (s.project_id IS NOT NULL AND s.ignored_at IS NULL) OR r.row_id IS NULL)) AS kept, r.origin_host_id AS origin FROM projects p
       LEFT JOIN sync_subscriptions s ON s.project_id = p.id LEFT JOIN sync_rows r ON r.table_name = 'projects' AND r.row_id = p.id`,
      APP_PROJECT_ID,
    ) as OwnerRows["projects"],
    tasks: db.all(
      `SELECT t.id, t.key, t.project_id, r.origin_host_id AS origin FROM tasks t LEFT JOIN sync_rows r ON r.table_name = 'tasks' AND r.row_id = t.id`,
    ) as OwnerRows["tasks"],
  }),
  /**
   * KAI-193 L7: projects and tasks whose files are not this host's to start: another Mac made the row,
   * or this host does not keep the project. Creating starter files for them would compete with the real ones.
   */
  "sync_files.elsewhere": (db: DomainQueryDb): { projects: string[]; tasks: string[] } => {
    // A row sync has not recorded yet was made here, so only recorded rows can be elsewhere.
    const ids = (table: "projects" | "tasks", project: string): string[] =>
      (db.all(
        `SELECT x.id FROM ${table} x JOIN sync_rows r ON r.table_name = '${table}' AND r.row_id = x.id
         WHERE r.origin_host_id <> (SELECT host_id FROM sync_host WHERE id = 1)
            OR (${project} <> ? AND ${project} NOT IN (SELECT project_id FROM sync_subscriptions))`,
        APP_PROJECT_ID,
      ) as { id: string }[]).map((r) => r.id);
    return { projects: ids("projects", "x.id"), tasks: ids("tasks", "x.project_id") };
  },
  /** Rows naming this content whose disk copy here is that version (to serve sync.blob.get from disk). */
  "sync_files.by_sha": (db: DomainQueryDb, raw: unknown): FileRow[] =>
    db.all(`${ROW_SQL} WHERE l.synced_sha256 = ? LIMIT 8`, (raw as { sha256: string }).sha256) as FileRow[],
  /** Per project: content still to arrive (eager: queued now; lazy: over 1 MB, fetched when opened) and open conflicts. */
  "sync_files.status": (db: DomainQueryDb, raw: unknown): StatusRow[] => {
    const projectId = (raw as { project_id?: string | null } | undefined)?.project_id ?? null;
    // Pending rows, totalled here rather than in SQL: a row whose id does not match its path (made
    // before row ids folded case and normalization, e8497950) is never reconciled again, so it is
    // not counted as pending (R3 m4). The file itself is recorded under its current id.
    const pending = db.all(
      `SELECT f.id, f.scope, f.owner_id, f.path, f.project_id, f.size, l.fetch_state
       FROM sync_files f LEFT JOIN sync_files_local l ON l.id = f.id WHERE ${PENDING} ${projectId === null ? "" : "AND f.project_id = ?"}`,
      ...(projectId === null ? [] : [projectId]),
    ) as { id: string; scope: FileScope; owner_id: string | null; path: string; project_id: string; size: number; fetch_state: string | null }[];
    const totals = new Map<string, Omit<StatusRow, "conflicts">>();
    for (const r of pending) {
      if (r.id !== fileId(r.scope, r.owner_id, r.path)) continue;
      const t = totals.get(r.project_id) ?? { project_id: r.project_id, eager_files: 0, eager_bytes: 0, lazy_files: 0, lazy_bytes: 0 };
      if (r.fetch_state === "lazy") {
        t.lazy_files += 1;
        t.lazy_bytes += r.size;
      } else {
        t.eager_files += 1;
        t.eager_bytes += r.size;
      }
      totals.set(r.project_id, t);
    }
    const rows = [...totals.values()];
    const conflicts = db.all(
      `SELECT project_id, COUNT(*) AS n FROM sync_file_conflicts WHERE resolved_at IS NULL ${projectId === null ? "" : "AND project_id = ?"} GROUP BY project_id`,
      ...(projectId === null ? [] : [projectId]),
    ) as { project_id: string; n: number }[];
    const byProject = new Map<string, StatusRow>();
    for (const r of rows) byProject.set(r.project_id, { ...r, conflicts: 0 });
    for (const c of conflicts) {
      const row = byProject.get(c.project_id) ?? { project_id: c.project_id, eager_files: 0, eager_bytes: 0, lazy_files: 0, lazy_bytes: 0, conflicts: 0 };
      row.conflicts = c.n;
      byProject.set(c.project_id, row);
    }
    return [...byProject.values()].sort((a, b) => (a.project_id < b.project_id ? -1 : 1));
  },
  "sync_files.conflicts": (db: DomainQueryDb, raw: unknown): ConflictView[] => {
    const q = (raw ?? {}) as { project_id?: string | null; include_resolved?: boolean; limit?: number };
    const where: string[] = [];
    const args: unknown[] = [];
    if (q.project_id != null) {
      where.push("c.project_id = ?");
      args.push(q.project_id);
    }
    if (q.include_resolved !== true) where.push("c.resolved_at IS NULL");
    return db.all(
      `SELECT c.id, c.file_id, c.project_id, c.scope, c.owner_id, t.key AS task_key, c.path, c.copy_path, c.kept_hlc, c.kept_origin, c.copy_hlc, c.copy_origin,
         c.created_at, c.created_by, c.resolved_at
       FROM sync_file_conflicts c LEFT JOIN tasks t ON c.scope = 'task' AND t.id = c.owner_id
       ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`} ORDER BY c.created_at DESC, c.id LIMIT ?`,
      ...args, q.limit ?? 200,
    ).map((r) => {
      // Stored as epoch ms; the row's schema answers ISO timestamps (KSP Timestamp).
      const row = r as Omit<ConflictView, "created_at" | "resolved_at"> & { created_at: number; resolved_at: number | null };
      return { ...row, created_at: new Date(row.created_at).toISOString(), resolved_at: row.resolved_at === null ? null : new Date(row.resolved_at).toISOString() };
    });
  },
  "sync_files.conflict_counts": (db: DomainQueryDb): { project_id: string; n: number }[] =>
    db.all("SELECT project_id, COUNT(*) AS n FROM sync_file_conflicts WHERE resolved_at IS NULL GROUP BY project_id") as { project_id: string; n: number }[],
  /** Host labels from L2's peer_hosts, when that table exists (migration 0025). */
  "sync_files.host_labels": (db: DomainQueryDb): { host_id: string; label: string }[] => {
    if (db.get("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'peer_hosts'") === undefined) return [];
    try {
      return db.all("SELECT host_id, label FROM peer_hosts") as { host_id: string; label: string }[];
    } catch {
      return [];
    }
  },
};
