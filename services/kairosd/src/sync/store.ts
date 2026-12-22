// M21 sections 5 and 9 (KAI-193 lane L1): the sync engine's storage handler module. It runs inside
// the storage writer and reader workers, so it imports nothing from kairosd's runtime.
//
// Writer handlers (all `apply`, no receipts):
// - sync.apply          a batch (<= 500) of peer changes: idempotent by (origin, seq), contiguous per
//                       origin, per-field last-writer-wins by HLC with delete-wins tombstones, owned
//                       rows into their peer_* mirror, local revision bumps and semantic events, the
//                       vector in the same transaction, then one retry pass over sync_pending.
// - sync.merge_snapshot rows with per-field clocks from a peer's snapshot (state merge, same rules).
// - sync.register       reinstalls the capture triggers with one more table spec.
// - sync.baseline       sync_rows for rows that predate 0024 (creation HLC from created_at).
// - sync.peer_seen      records a peer's hello or pull (label, versions, vector, subscriptions).
// - sync.subscribe / sync.unsubscribe   per-project subscription (unsubscribe drops the local copy).
// - sync.prune          drops log entries every member applied once they are 30 days old.
// - sync.origin_urls    sets repositories.origin_url (captured: an owned change).
// - sync.vector_floor   after a resnapshot: the log floor and vector move up to the snapshot's.
// Reader queries: sync.state, sync.vector, sync.changes, sync.snapshot, sync.catalog, sync.mirror,
// sync.repositories_without_origin.
import { NOTICE_REASON, nextTaskKey, raiseAttention, type DomainTx } from "@kairos/domain";
import { type CaptureSpec, type QueryDb, type SyncCapture, type Tx, HLC_SKEW_LIMIT_MS, baseHlc, captureRowId, faultPoint, parseHlc } from "@kairos/storage";
import { THIS_HOST } from "@kairos/domain/host";

/** Pass this in `openStorage`'s `handlerModules`. */
export const SYNC_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;

export const SYNC_BATCH_LIMIT = 500;
export const SYNC_PRUNE_AGE_MS = 30 * 24 * 60 * 60_000;
const ALL_PROJECT_ID = "00000000-0000-7000-8000-000000000000";
/** The clock of a value that has none (rows from before 0024): below every real HLC. */
export const NO_CLOCK = "0000000000000-000000-";

export interface WireChange {
  origin_host_id: string;
  origin_seq: number;
  hlc: string;
  table: string;
  row_id: string;
  op: "upsert" | "delete";
  fields: Record<string, unknown>;
  project_id: string | null;
  schema_version: number;
}

export interface SnapshotRow {
  table: string;
  row_id: string;
  origin_host_id: string;
  created_hlc: string;
  deleted_hlc: string | null;
  project_id: string | null;
  fields: Record<string, unknown>;
  clocks: Record<string, string>;
}

export interface AppliedRow {
  table: string;
  row_id: string;
  op: "upsert" | "delete";
  fields: Record<string, unknown>;
  hlc: string;
  origin_host_id: string;
  /** For tasks: the status after apply (cleanup reactions). */
  status?: string;
  /**
   * For tasks merged from a snapshot (R1 m4): whether this Mac holds a worktree or an agent of it.
   * A closed task without either has nothing to clean. Unset for changes, which always react.
   */
  local?: boolean;
}

export interface KeyChange {
  task_id: string;
  old_key: string;
  new_key: string;
  /**
   * KAI-156 lane F: the old key is now an alias of this task (a rekey, `project.update`), so its
   * folder leaves a `tasks/<OLD>` link. Absent for M21 5.3 collision renames: there the old key
   * names the winning task, whose folder takes that name.
   */
  alias?: boolean;
}

/** KAI-156 lane F: whether `oldKey` is a former key (task_key_aliases) of `taskId`. */
function isAliasOf(tx: Tx, taskId: string, oldKey: string): boolean {
  return tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined
    && tx.get("SELECT 1 FROM task_key_aliases WHERE upper(key) = upper(?) AND task_id = ?", oldKey.replace(/~.*$/, ""), taskId) !== undefined;
}

/** KAI-156 lane F: whether some task's former key is `key` (case-insensitive). */
function aliasTaken(tx: Tx, key: string): boolean {
  return tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined
    && tx.get("SELECT 1 FROM task_key_aliases WHERE upper(key) = upper(?)", key) !== undefined;
}

export interface ApplyResult {
  /** The sync_reactions row holding this result's reactions (R1 M1); null when there are none. */
  reaction_id?: number | null;
  applied: AppliedRow[];
  stored: number;
  skipped: number;
  parked: number;
  unparked: number;
  gap: boolean;
  key_changes: KeyChange[];
  vector: Record<string, number>;
}

type Row = Record<string, unknown>;

function captureOf(tx: Tx): SyncCapture {
  const capture = tx.sync;
  if (capture === null || !capture.ready) throw new Error("sync capture is not ready");
  return capture;
}

const specOf = (capture: SyncCapture, table: string): CaptureSpec | undefined => capture.specs.find((s) => s.table === table);
const mirrorOf = (spec: CaptureSpec): string => `peer_${spec.table}`;

function pkValues(spec: CaptureSpec, rowId: string): unknown[] {
  if (spec.primaryKey.length === 1) return [rowId];
  const parsed = JSON.parse(rowId) as unknown[];
  if (!Array.isArray(parsed) || parsed.length !== spec.primaryKey.length) throw new Error(`bad row id ${rowId} for ${spec.table}`);
  return parsed;
}

const pkWhere = (spec: CaptureSpec): string => spec.primaryKey.map((k) => `${k} = ?`).join(" AND ");

/** True when a (hlc, value) beats the held (hlc, value): later HLC, ties by value text. */
export function wins(hlc: string, value: unknown, heldHlc: string, heldValue: unknown): boolean {
  if (hlc !== heldHlc) return hlc > heldHlc;
  return JSON.stringify(value ?? null) > JSON.stringify(heldValue ?? null);
}

function subscribed(tx: { all(sql: string, ...p: unknown[]): unknown[] }): Set<string> {
  const set = new Set((tx.all("SELECT project_id FROM sync_subscriptions WHERE ignored_at IS NULL") as { project_id: string }[]).map((r) => r.project_id));
  set.add(ALL_PROJECT_ID);
  return set;
}

function ownVector(tx: { all(sql: string, ...p: unknown[]): unknown[] }, hostId: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of tx.all("SELECT origin_host_id, origin_seq FROM sync_vectors WHERE peer_host_id = ?", hostId) as { origin_host_id: string; origin_seq: number }[]) {
    out[r.origin_host_id] = r.origin_seq;
  }
  for (const r of tx.all("SELECT origin_host_id, max(origin_seq) AS s FROM sync_changes GROUP BY origin_host_id") as { origin_host_id: string; s: number }[]) {
    out[r.origin_host_id] = Math.max(out[r.origin_host_id] ?? 0, r.s);
  }
  for (const r of tx.all("SELECT origin_host_id, origin_seq FROM sync_log_floor") as { origin_host_id: string; origin_seq: number }[]) {
    out[r.origin_host_id] = Math.max(out[r.origin_host_id] ?? 0, r.origin_seq);
  }
  return out;
}

function setVector(tx: Tx, hostId: string, vector: Record<string, number>): void {
  const now = tx.now();
  for (const [origin, seq] of Object.entries(vector)) {
    tx.run(
      `INSERT INTO sync_vectors (peer_host_id, origin_host_id, origin_seq, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (peer_host_id, origin_host_id) DO UPDATE SET origin_seq = max(origin_seq, excluded.origin_seq), updated_at = excluded.updated_at`,
      hostId,
      origin,
      seq,
      now,
    );
  }
}

const fkCache = new WeakMap<object, Map<string, { parent: string; from: string[]; to: string[] }[]>>();

/** Parent rows a row needs (immediate FK check, so a deferred check never fails a whole batch). */
function missingParent(tx: Tx, table: string, row: Row): string | null {
  let cache = fkCache.get(tx.sync as object);
  if (cache === undefined) fkCache.set(tx.sync as object, (cache = new Map()));
  let fks = cache.get(table);
  if (fks === undefined) {
    const groups = new Map<number, { parent: string; from: string[]; to: string[] }>();
    for (const fk of tx.all(`SELECT id, "table" AS parent, "from" AS f, "to" AS t FROM pragma_foreign_key_list(?) ORDER BY id, seq`, table) as {
      id: number;
      parent: string;
      f: string;
      t: string | null;
    }[]) {
      const g = groups.get(fk.id) ?? { parent: fk.parent, from: [], to: [] };
      g.from.push(fk.f);
      g.to.push(fk.t ?? "id");
      groups.set(fk.id, g);
    }
    fks = [...groups.values()].filter((g) => tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", g.parent) !== undefined);
    cache.set(table, fks);
  }
  for (const fk of fks) {
    const values = fk.from.map((c) => row[c]);
    if (values.some((v) => v === null || v === undefined)) continue;
    if (tx.get(`SELECT 1 FROM ${fk.parent} WHERE ${fk.to.map((c) => `${c} = ?`).join(" AND ")}`, ...values) === undefined) return `${fk.parent}(${values.join(",")})`;
  }
  return null;
}

function hostLabel(tx: Tx, hostId: string): string {
  const row = tx.get("SELECT label FROM sync_peers WHERE host_id = ?", hostId) as { label: string } | undefined;
  const label = (row?.label ?? hostId.slice(-6)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return label.length > 0 ? label : hostId.slice(-6);
}

function createdHlcOf(tx: Tx, hostId: string, table: string, rowId: string): string {
  const row = tx.get("SELECT created_hlc FROM sync_rows WHERE table_name = ? AND row_id = ?", table, rowId) as { created_hlc: string } | undefined;
  if (row !== undefined) return row.created_hlc;
  const created = tx.get(`SELECT created_at FROM ${table} WHERE id = ?`, rowId) as { created_at: number } | undefined;
  return baseHlc(created?.created_at ?? 0, hostId);
}

function originOf(tx: Tx, hostId: string, table: string, rowId: string): string {
  const row = tx.get("SELECT origin_host_id FROM sync_rows WHERE table_name = ? AND row_id = ?", table, rowId) as { origin_host_id: string } | undefined;
  return row?.origin_host_id ?? hostId;
}

/** A free provisional key `KEY~label` (5.3) that satisfies UNIQUE (key). */
function provisionalKey(tx: Tx, key: string, label: string): string {
  let candidate = `${key}~${label}`;
  for (let n = 2; tx.get("SELECT 1 FROM tasks WHERE key = ?", candidate) !== undefined; n += 1) candidate = `${key}~${label}${n}`;
  return candidate;
}

function nextFreeKey(tx: Tx, key: string): string {
  const match = /^(.*)-(\d+)$/.exec(key);
  const prefix = match ? match[1]! : key;
  const keys = (tx.all("SELECT key, canonical_key FROM tasks WHERE upper(key) LIKE ? OR upper(canonical_key) LIKE ?", `${prefix.toUpperCase()}-%`, `${prefix.toUpperCase()}-%`) as {
    key: string;
    canonical_key: string | null;
  }[]).flatMap((r) => [r.key.replace(/~.*$/, ""), ...(r.canonical_key === null ? [] : [r.canonical_key])]);
  // KAI-156 lane F: a former key (task_key_aliases) still names its task, so a loser never takes it.
  if (tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined) {
    keys.push(...(tx.all("SELECT key FROM task_key_aliases WHERE upper(key) LIKE ?", `${prefix.toUpperCase()}-%`) as { key: string }[]).map((r) => r.key));
  }
  return nextTaskKey(prefix, keys);
}

interface TaskKeyRow {
  id: string;
  key: string;
  canonical_key: string | null;
}

function setLocalKey(tx: Tx, taskId: string, local: string, canonical: string | null, changes: KeyChange[]): void {
  const row = tx.get("SELECT key FROM tasks WHERE id = ?", taskId) as { key: string } | undefined;
  if (row === undefined) return;
  if (row.key === local) {
    tx.run("UPDATE tasks SET canonical_key = ? WHERE id = ?", canonical, taskId);
    return;
  }
  captureOf(tx).renaming(() => tx.run("UPDATE tasks SET key = ?, canonical_key = ?, key_epoch = key_epoch + 1 WHERE id = ?", local, canonical, taskId));
  changes.push({ task_id: taskId, old_key: row.key, new_key: local });
}

/**
 * Section 5.3. `taskId` is about to hold canonical key `key`. Decides who keeps it by creation HLC
 * and moves the loser off it: this host renames its own loser at once (a captured, normal shared
 * change with renamed_from); another host's loser shows a provisional `KEY~host` key here.
 * Returns the local key `taskId` should take, and its canonical_key column (null when not provisional).
 */
function resolveKey(tx: Tx, capture: SyncCapture, taskId: string, key: string, createdHlc: string, origin: string, changes: KeyChange[]): { local: string; canonical: string | null } {
  const hostId = capture.hostId;
  const others = tx.all("SELECT id, key, canonical_key FROM tasks WHERE id <> ? AND coalesce(canonical_key, key) = ?", taskId, key) as TaskKeyRow[];
  let mineWins = true;
  for (const other of others) {
    const otherCreated = createdHlcOf(tx, hostId, "tasks", other.id);
    const otherWins = otherCreated < createdHlc || (otherCreated === createdHlc && other.id < taskId);
    if (otherWins) {
      mineWins = false;
      continue;
    }
    // `other` loses `key`.
    const otherOrigin = originOf(tx, hostId, "tasks", other.id);
    if (otherOrigin === hostId) {
      const next = nextFreeKey(tx, key);
      capture.capture(() =>
        capture.renaming(() =>
          tx.run(
            "UPDATE tasks SET key = ?, canonical_key = NULL, renamed_from = ?, key_epoch = key_epoch + 1, revision = revision + 1 WHERE id = ?",
            next,
            key,
            other.id,
          ),
        ),
      );
      changes.push({ task_id: other.id, old_key: other.key, new_key: next });
      tx.appendEvent("task.updated", { type: "task", id: other.id }, { task_id: other.id, changed: { key: next, renamed_from: key }, cause: "sync.rename" });
    } else {
      setLocalKey(tx, other.id, provisionalKey(tx, key, hostLabel(tx, otherOrigin)), key, changes);
    }
  }
  if (mineWins) return { local: key, canonical: null };
  if (origin === hostId) {
    // This host's own task lost: rename it now (the caller writes it with capture on).
    return { local: nextFreeKey(tx, key), canonical: null };
  }
  const current = tx.get("SELECT key FROM tasks WHERE id = ?", taskId) as { key: string } | undefined;
  if (current !== undefined && current.key.startsWith(`${key}~`)) return { local: current.key, canonical: key };
  return { local: provisionalKey(tx, key, hostLabel(tx, origin)), canonical: key };
}

const BOOL_FIELDS: Record<string, readonly string[]> = { tasks: ["pinned", "archived"] };
const wireValue = (table: string, field: string, value: unknown): unknown => (BOOL_FIELDS[table]?.includes(field) ? value === 1 || value === true : value);

interface Merge {
  table: string;
  rowId: string;
  origin: string;
  createdHlc: string;
  projectId: string | null;
  deleted: string | null;
  /** field -> [value, hlc] */
  entries: Record<string, [unknown, string]>;
  /** HLC reported in AppliedRow (the change's, or the newest clock of a snapshot row). */
  hlc: string;
}

/**
 * The one merge rule for changes and snapshot rows. Throws on a constraint failure (the caller's
 * savepoint parks it). Returns the applied row, or null when nothing changed.
 */
function mergeRow(tx: Tx, capture: SyncCapture, spec: CaptureSpec, m: Merge, keyChanges: KeyChange[]): AppliedRow | null {
  const hostId = capture.hostId;
  const owned = spec.class === "owned";
  const target = owned ? mirrorOf(spec) : spec.table;
  const pk = owned ? [m.origin, m.rowId] : pkValues(spec, m.rowId);
  const where = owned ? "host_id = ? AND id = ?" : pkWhere(spec);
  const tomb = tx.get("SELECT deleted_hlc FROM sync_rows WHERE table_name = ? AND row_id = ?", spec.table, m.rowId) as { deleted_hlc: string | null } | undefined;

  if (m.deleted !== null) {
    if (tomb?.deleted_hlc !== undefined && tomb.deleted_hlc !== null && tomb.deleted_hlc >= m.deleted) return null;
    // A version another Mac added on top of a deleted artifact becomes a head (its supersedes
    // turns NULL) rather than blocking the delete (ON DELETE RESTRICT); the upsert path below does
    // the same when the delete came first, so every Mac ends with the same value.
    if (spec.table === "artifacts") capture.suppress(() => tx.run("UPDATE artifacts SET supersedes = NULL WHERE supersedes = ?", m.rowId));
    const info = tx.run(`DELETE FROM ${target} WHERE ${where}`, ...pk);
    tx.run(
      `INSERT INTO sync_rows (table_name, row_id, origin_host_id, created_hlc, deleted_hlc, project_id) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (table_name, row_id) DO UPDATE SET deleted_hlc = max(coalesce(deleted_hlc, ''), excluded.deleted_hlc)`,
      spec.table,
      m.rowId,
      m.origin,
      m.createdHlc,
      m.deleted,
      m.projectId,
    );
    tx.run("DELETE FROM sync_field_clocks WHERE table_name = ? AND row_id = ?", spec.table, m.rowId);
    if (info.changes === 0) return null;
    if (spec.table === "tasks") tx.appendEvent("task.deleted", { type: "task", id: m.rowId }, { task_id: m.rowId, cause: "sync", origin_host_id: m.origin });
    return { table: spec.table, row_id: m.rowId, op: "delete", fields: {}, hlc: m.deleted, origin_host_id: m.origin };
  }
  if (tomb?.deleted_hlc !== undefined && tomb.deleted_hlc !== null) return null; // delete wins

  const current = tx.get(`SELECT * FROM ${target} WHERE ${where}`, ...pk) as Row | undefined;
  const clocks = new Map(
    (tx.all("SELECT field, hlc FROM sync_field_clocks WHERE table_name = ? AND row_id = ?", spec.table, m.rowId) as { field: string; hlc: string }[]).map((c) => [c.field, c.hlc]),
  );
  const winners: Record<string, unknown> = {};
  const winClocks: Record<string, string> = {};
  for (const [field, [value, hlc]] of Object.entries(m.entries)) {
    if (!spec.fields.includes(field)) continue;
    const heldValue = current === undefined ? undefined : field === "key" && spec.table === "tasks" ? (current["canonical_key"] ?? current["key"]) : current[field];
    if (current === undefined || wins(hlc, value, clocks.get(field) ?? NO_CLOCK, heldValue)) {
      winners[field] = value;
      winClocks[field] = hlc;
    }
  }
  if (spec.table === "artifacts" && typeof winners["supersedes"] === "string") {
    const gone = tx.get("SELECT 1 FROM sync_rows WHERE table_name = 'artifacts' AND row_id = ? AND deleted_hlc IS NOT NULL", winners["supersedes"]);
    if (gone !== undefined) winners["supersedes"] = null;
  }
  if (current !== undefined && Object.keys(winners).length === 0) {
    tx.run("INSERT OR IGNORE INTO sync_rows (table_name, row_id, origin_host_id, created_hlc, project_id) VALUES (?, ?, ?, ?, ?)", spec.table, m.rowId, m.origin, m.createdHlc, m.projectId);
    return null;
  }

  tx.run("INSERT OR IGNORE INTO sync_rows (table_name, row_id, origin_host_id, created_hlc, project_id) VALUES (?, ?, ?, ?, ?)", spec.table, m.rowId, m.origin, m.createdHlc, m.projectId);
  const created = (tx.get("SELECT created_hlc, origin_host_id FROM sync_rows WHERE table_name = ? AND row_id = ?", spec.table, m.rowId) as { created_hlc: string; origin_host_id: string });

  let keyPlan: { local: string; canonical: string | null } | null = null;
  if (spec.table === "tasks" && typeof winners["key"] === "string") {
    keyPlan = resolveKey(tx, capture, m.rowId, winners["key"] as string, created.created_hlc, created.origin_host_id, keyChanges);
  }

  if (current === undefined) {
    const row: Row = owned ? { host_id: m.origin, id: m.rowId, ...winners } : { ...Object.fromEntries(spec.primaryKey.map((k, i) => [k, pk[i]])), ...winners };
    if (owned && spec.primaryKey.length > 1) {
      // Composite owned keys (project_repositories, usage_events): the mirror's `id` is the whole row
      // id, never the owner's bare `id` (L7 bug B: every later revision of a usage event collided).
      // The other key columns are kept when the mirror has them.
      const mirrorCols = new Set((tx.all(`SELECT name FROM pragma_table_info(?)`, target) as { name: string }[]).map((c) => c.name));
      pkValues(spec, m.rowId).forEach((v, i) => {
        if (spec.primaryKey[i] !== "id" && mirrorCols.has(spec.primaryKey[i]!)) row[spec.primaryKey[i]!] = v;
      });
    }
    if (keyPlan !== null) {
      row["key"] = keyPlan.local;
      row["canonical_key"] = keyPlan.canonical;
    }
    if (!owned) {
      const parent = missingParent(tx, spec.table, row);
      if (parent !== null) throw new ParkError("parent", `missing ${parent}`);
    }
    const cols = Object.keys(row);
    tx.run(`INSERT INTO ${target} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => row[c]));
    if (keyPlan !== null && keyPlan.canonical === null && keyPlan.local !== winners["key"] && created.origin_host_id === hostId) {
      // Own task lost while arriving back (snapshot of this host's row): record the rename.
      capture.capture(() => tx.run("UPDATE tasks SET renamed_from = ?, revision = revision + 1 WHERE id = ?", winners["key"], m.rowId));
    }
  } else {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [field, value] of Object.entries(winners)) {
      if (field === "key" && keyPlan !== null) continue;
      // A task's project is set at creation and never moves (0001 trigger): insert-only.
      if (spec.table === "tasks" && field === "project_id") continue;
      sets.push(`${field} = ?`);
      values.push(value);
    }
    if (!owned) {
      const merged = { ...current, ...winners };
      const parent = missingParent(tx, spec.table, merged);
      if (parent !== null) throw new ParkError("parent", `missing ${parent}`);
    }
    const ownRename = keyPlan !== null && keyPlan.canonical === null && keyPlan.local !== winners["key"] && created.origin_host_id === hostId;
    if (keyPlan !== null && !ownRename) {
      if (current["key"] !== keyPlan.local) {
        sets.push("key = ?", "key_epoch = key_epoch + 1");
        values.push(keyPlan.local);
        const alias = isAliasOf(tx, m.rowId, String(current["canonical_key"] ?? current["key"]));
        keyChanges.push({ task_id: m.rowId, old_key: String(current["key"]), new_key: keyPlan.local, ...(alias ? { alias } : {}) });
      }
      sets.push("canonical_key = ?");
      values.push(keyPlan.canonical);
    }
    if (!owned && (spec.table === "tasks" || spec.table === "projects")) sets.push("revision = revision + 1");
    if (sets.length > 0) capture.renaming(() => tx.run(`UPDATE ${target} SET ${sets.join(", ")} WHERE ${where}`, ...values, ...pk));
    if (ownRename && keyPlan !== null) {
      // This host's own task lost its key: the rename is a normal, captured shared change.
      capture.capture(() =>
        capture.renaming(() => tx.run("UPDATE tasks SET key = ?, canonical_key = NULL, renamed_from = ?, key_epoch = key_epoch + 1 WHERE id = ?", keyPlan!.local, winners["key"], m.rowId)),
      );
      keyChanges.push({ task_id: m.rowId, old_key: String(current["key"]), new_key: keyPlan.local });
    }
  }
  for (const [field, hlc] of Object.entries(winClocks)) {
    tx.run("INSERT OR REPLACE INTO sync_field_clocks (table_name, row_id, field, hlc) VALUES (?, ?, ?, ?)", spec.table, m.rowId, field, hlc);
  }

  const applied: AppliedRow = { table: spec.table, row_id: m.rowId, op: "upsert", fields: winners, hlc: m.hlc, origin_host_id: m.origin };
  if (spec.table === "tasks") {
    const row = tx.get("SELECT * FROM tasks WHERE id = ?", m.rowId) as Row;
    applied.status = String(row["status"]);
    if (current === undefined) {
      tx.appendEvent("task.created", { type: "task", id: m.rowId }, { ...taskViewOf(row), cause: "sync", origin_host_id: m.origin });
    } else {
      const changed = Object.fromEntries(Object.entries(winners).map(([f, v]) => [f, f === "key" ? row["key"] : wireValue("tasks", f, v)]));
      tx.appendEvent("task.updated", { type: "task", id: m.rowId }, { task_id: m.rowId, changed, revision: row["revision"], cause: "sync", origin_host_id: m.origin });
    }
  } else if (spec.table === "projects") {
    const row = tx.get("SELECT * FROM projects WHERE id = ?", m.rowId) as Row;
    if (current === undefined) {
      tx.appendEvent("project.created", { type: "project", id: m.rowId }, {
        project_id: m.rowId, name: row["name"], settings_scope: row["settings_scope"], task_prefix: row["task_prefix"], cause: "sync", origin_host_id: m.origin,
      });
    } else {
      tx.appendEvent("project.updated", { type: "project", id: m.rowId }, { project_id: m.rowId, changed: winners, revision: row["revision"], cause: "sync", origin_host_id: m.origin });
    }
  }
  return applied;
}

function taskViewOf(row: Row): Record<string, unknown> {
  return {
    task_id: row["id"], project_id: row["project_id"], key: row["key"], title: row["title"], status: row["status"], order_key: row["order_key"],
    revision: row["revision"], summary: row["summary"], priority: row["priority"], pinned: row["pinned"] === 1, archived: row["archived"] === 1,
    created_at: new Date(Number(row["created_at"])).toISOString(), updated_at: new Date(Number(row["updated_at"])).toISOString(),
  };
}

/**
 * Apply steps (M21-C2). S1: a change is stored in the log, not yet merged. S2: merged, more of the
 * batch to come. S3: the batch and its vector are written, the transaction not yet committed.
 * KAIROS_FAULT=S<n>:<nth> kills the process there; `testHooks.step` lets an in-process test throw.
 */
export const testHooks: { step: ((point: "S1" | "S2" | "S3") => void) | null } = { step: null };
function step(point: "S1" | "S2" | "S3"): void {
  faultPoint(point);
  testHooks.step?.(point);
}

class ParkError extends Error {
  readonly reason: string;
  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

let savepoints = 0;
function inSavepoint<T>(tx: Tx, fn: () => T): T {
  const name = `sync_sp_${(savepoints += 1)}`;
  tx.run(`SAVEPOINT ${name}`);
  try {
    const out = fn();
    tx.run(`RELEASE ${name}`);
    return out;
  } catch (error) {
    tx.run(`ROLLBACK TO ${name}`);
    tx.run(`RELEASE ${name}`);
    throw error;
  }
}

// ---------------------------------------------------------------- validation (R1 B4)

/**
 * The field a stored invalid change carries in place of its values, so a Mac that relays it serves
 * a change every receiver parks as invalid too (the log stays contiguous per origin).
 */
const INVALID_FIELD = "\u0000invalid";
const HOST_ID = /^[0-9A-Za-z][0-9A-Za-z._:-]{0,127}$/;
const columnTypes = new WeakMap<object, Map<string, Map<string, string>>>();

function typesOf(tx: Tx, table: string): Map<string, string> {
  let cache = columnTypes.get(tx.sync as object);
  if (cache === undefined) columnTypes.set(tx.sync as object, (cache = new Map()));
  let types = cache.get(table);
  if (types === undefined) {
    types = new Map((tx.all("SELECT name, upper(type) AS type FROM pragma_table_info(?)", table) as { name: string; type: string }[]).map((c) => [c.name, c.type]));
    cache.set(table, types);
  }
  return types;
}

/** Why a value cannot be bound to a column of this declared type, or null when it can. */
function badValue(value: unknown, type: string): string | null {
  if (value === null) return null;
  if (typeof value === "string") return type.includes("INT") || type.includes("REAL") ? "a string where a number belongs" : null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "a non-finite number";
    if (type.includes("INT") && !Number.isSafeInteger(value)) return "a fraction where an integer belongs";
    return type.includes("TEXT") || type.includes("CHAR") || type.includes("CLOB") ? "a number where text belongs" : null;
  }
  return `a ${Array.isArray(value) ? "list" : typeof value} where a scalar belongs`;
}

/** A row id this table can take: a string, and for composite keys a JSON list of scalars. */
function badRowId(spec: CaptureSpec | undefined, rowId: unknown): string | null {
  if (typeof rowId !== "string" || rowId.length === 0 || rowId.length > 1024) return "row_id is not a non-empty string";
  if (spec === undefined || spec.primaryKey.length === 1) return null;
  try {
    const parsed = JSON.parse(rowId) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== spec.primaryKey.length || parsed.some((v) => v !== null && typeof v !== "string" && typeof v !== "number")) return "row_id is not this table's key";
  } catch {
    return "row_id is not this table's key";
  }
  return null;
}

/** True when a change can at least be placed in its origin's log (origin and seq). */
function placeable(c: unknown): c is { origin_host_id: string; origin_seq: number } {
  const x = c as Record<string, unknown> | null;
  return typeof x === "object" && x !== null && typeof x["origin_host_id"] === "string" && HOST_ID.test(x["origin_host_id"]) && Number.isSafeInteger(x["origin_seq"]) && (x["origin_seq"] as number) >= 1;
}

/** R1 B4: why an incoming change is malformed, or null. Unknown tables and fields are not malformed (a newer schema). */
function invalidChange(tx: Tx, capture: SyncCapture, c: WireChange): string | null {
  if (typeof c.hlc !== "string" || parseHlc(c.hlc) === null) return "hlc is not an HLC";
  if (typeof c.table !== "string" || c.table.length === 0) return "table is not a name";
  if (c.op !== "upsert" && c.op !== "delete") return "op is neither upsert nor delete";
  if (typeof c.fields !== "object" || c.fields === null || Array.isArray(c.fields)) return "fields is not an object";
  if (INVALID_FIELD in c.fields) return String(c.fields[INVALID_FIELD]).slice(0, 300);
  if (c.project_id !== null && typeof c.project_id !== "string") return "project_id is not a string";
  if (!Number.isSafeInteger(c.schema_version)) return "schema_version is not an integer";
  const spec = specOf(capture, c.table);
  const id = badRowId(spec, c.row_id);
  if (id !== null) return id;
  if (spec === undefined) return null;
  const types = typesOf(tx, spec.table);
  for (const [field, value] of Object.entries(c.fields)) {
    if (!spec.fields.includes(field)) continue;
    const bad = badValue(value, types.get(field) ?? "");
    if (bad !== null) return `${c.table}.${field} is ${bad}`;
  }
  return null;
}

/** A snapshot clock: an HLC, or NO_CLOCK for a field no change ever set (rows from before 0024). */
const isClock = (h: unknown): boolean => typeof h === "string" && (h === NO_CLOCK || parseHlc(h) !== null);

/** R1 B4: why a snapshot row is malformed, or null. */
function invalidRow(tx: Tx, capture: SyncCapture, r: SnapshotRow): string | null {
  for (const h of [r.created_hlc, ...(r.deleted_hlc === null ? [] : [r.deleted_hlc])]) if (!isClock(h)) return "an HLC is not an HLC";
  if (typeof r.fields !== "object" || r.fields === null || Array.isArray(r.fields) || typeof r.clocks !== "object" || r.clocks === null) return "fields or clocks is not an object";
  if (Object.values(r.clocks).some((h) => !isClock(h))) return "a field clock is not an HLC";
  if (r.project_id !== null && typeof r.project_id !== "string") return "project_id is not a string";
  const spec = specOf(capture, r.table);
  if (spec === undefined) return null;
  const types = typesOf(tx, spec.table);
  for (const [field, value] of Object.entries(r.fields)) {
    if (!spec.fields.includes(field)) continue;
    const bad = badValue(value, types.get(field) ?? "");
    if (bad !== null) return `${r.table}.${field} is ${bad}`;
  }
  return null;
}

/** Applies one stored change. Returns the applied row, null (no effect), or a park reason. */
/**
 * R1 M5 (orchestrator decision): an HLC more than 5 min ahead of this Mac's time waits until local
 * time comes within 5 min, then applies with its original HLC. Clamping it instead would make Macs
 * store different clocks for one change and diverge; waiting keeps every Mac's LWW order the same.
 */
function clockAhead(capture: SyncCapture, hlcs: (string | null)[]): string | null {
  const limit = capture.now() + HLC_SKEW_LIMIT_MS;
  for (const hlc of hlcs) {
    const ms = hlc === null ? null : (parseHlc(hlc)?.ms ?? null);
    if (ms !== null && ms > limit) return `HLC ${hlc} is ${Math.round((ms - capture.now()) / 1000)} s ahead of this ${THIS_HOST}'s clock; it applies within 5 min of its time`;
  }
  return null;
}

function applyChange(tx: Tx, capture: SyncCapture, c: WireChange, subs: Set<string>, keyChanges: KeyChange[]): AppliedRow | null | { park: string; detail: string } {
  const invalid = invalidChange(tx, capture, c);
  if (invalid !== null) return { park: "invalid", detail: invalid };
  const ahead = clockAhead(capture, [c.hlc]);
  if (ahead !== null) return { park: "clock_ahead", detail: ahead };
  const spec = specOf(capture, c.table);
  if (spec === undefined) return { park: "table", detail: `unknown table ${c.table}` };
  const unknown = Object.keys(c.fields).filter((f) => !spec.fields.includes(f));
  if (unknown.length > 0) return { park: "fields", detail: `unknown fields ${unknown.join(", ")}` };
  if (c.project_id !== null && !subs.has(c.project_id)) return null; // kept in the log; a later addProject snapshots it
  const sr = tx.get("SELECT created_hlc FROM sync_rows WHERE table_name = ? AND row_id = ?", c.table, c.row_id) as { created_hlc: string } | undefined;
  const entries = Object.fromEntries(Object.entries(c.fields).map(([f, v]) => [f, [v, c.hlc] as [unknown, string]]));
  const local: KeyChange[] = [];
  try {
    const out = inSavepoint(tx, () =>
      mergeRow(tx, capture, spec, { table: c.table, rowId: c.row_id, origin: c.origin_host_id, createdHlc: sr?.created_hlc ?? c.hlc, projectId: c.project_id, deleted: c.op === "delete" ? c.hlc : null, entries, hlc: c.hlc }, local),
    );
    keyChanges.push(...local);
    return out;
  } catch (error) {
    if (error instanceof ParkError) return { park: error.reason, detail: error.message };
    const message = (error as Error).message ?? String(error);
    if (/constraint|UNIQUE|CHECK|NOT NULL|FOREIGN KEY|immutable/i.test(message)) return { park: parkReason(error), detail: message.slice(0, 300) };
    throw error;
  }
}

function changeFromRow(r: Row): WireChange {
  return {
    origin_host_id: String(r["origin_host_id"]),
    origin_seq: Number(r["origin_seq"]),
    hlc: String(r["hlc"]),
    table: String(r["table_name"]),
    row_id: String(r["row_id"]),
    op: r["op"] as "upsert" | "delete",
    fields: JSON.parse(String(r["fields_json"])) as Record<string, unknown>,
    project_id: (r["project_id"] as string | null) ?? null,
    schema_version: Number(r["schema_version"]),
  };
}

function park(tx: Tx, c: Pick<WireChange, "origin_host_id" | "origin_seq">, reason: string, detail: string): void {
  tx.run(
    `INSERT INTO sync_pending (origin_host_id, origin_seq, reason, detail, attempts, parked_at) VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT (origin_host_id, origin_seq) DO UPDATE SET reason = excluded.reason, detail = excluded.detail, attempts = attempts + 1`,
    c.origin_host_id,
    c.origin_seq,
    reason,
    detail,
    tx.now(),
  );
}

/**
 * R1 B2/M9: why a change or snapshot row waits. "unique" (a competing value of a unique key that
 * section 5.3's rule settles), "parent", "clock_ahead", or "constraint".
 */
const UNIQUE_RULE_ERROR = /UNIQUE constraint failed: (?:projects\.task_prefix|library_links\.project_id, library_links\.position|artifacts\.supersedes)/;
function parkReason(error: unknown): string {
  if (error instanceof ClockAhead) return "clock_ahead";
  if (error instanceof ParkError) return error.reason;
  return UNIQUE_RULE_ERROR.test((error as Error).message ?? "") ? "unique" : "constraint";
}

interface ParkedGroup {
  table: string;
  rowId: string;
  snapshot: SnapshotRow | null;
  changes: WireChange[];
}

/**
 * One pass over parked changes and parked snapshot rows, oldest first, grouped by row (R1 B2): a
 * row's parked base and its parked partial edits merge together, so an edit whose base row waits
 * applies with it.
 */
/**
 * R1 M9: parked rows retried per call, least-tried first, then newest first, so parks that never
 * clear cannot starve newer ones; and only rows whose blocker may have cleared are tried.
 */
const RETRY_GROUPS = 200;
/** The tables a batch changed, or "all" after an upgrade, when every park may have cleared. */
type Touched = ReadonlySet<string> | "all";
const touches = (touched: Touched, table: string): boolean => touched === "all" || touched.has(table);
const touchedAny = (touched: Touched): boolean => touched === "all" || touched.size > 0;
const PARK_SCAN = 5000;

function retryPending(tx: Tx, capture: SyncCapture, subs: Set<string>, keyChanges: KeyChange[], applied: AppliedRow[], touched: Touched = new Set()): number {
  const groups = candidateGroups(tx, capture, subs, touched);
  let unparked = 0;
  for (const g of groups) {
    const out = retryGroup(tx, capture, subs, g, keyChanges);
    if (out === "kept") continue;
    clearGroup(tx, g);
    unparked += g.changes.length + (g.snapshot === null ? 0 : 1);
    if (out !== null && out !== "skip") applied.push(out);
    if (touched !== "all") touched = new Set([...touched, g.table]);
  }
  return unparked;
}

/** The parked rows worth a retry now (M9), each with every parked change of the row, oldest first. */
function candidateGroups(tx: Tx, capture: SyncCapture, subs: Set<string>, touched: Touched): ParkedGroup[] {
  const seen = new Map<string, { table: string; rowId: string; reasons: Set<string>; attempts: number; at: number }>();
  const note = (table: string, rowId: string, reason: string, attempts: number, at: number): void => {
    const key = `${table}\u0000${rowId}`;
    const s = seen.get(key) ?? { table, rowId, reasons: new Set<string>(), attempts, at };
    s.reasons.add(reason);
    s.attempts = Math.min(s.attempts, attempts);
    s.at = Math.max(s.at, at);
    seen.set(key, s);
  };
  for (const r of tx.all(
    `SELECT c.table_name, c.row_id, p.reason, p.attempts, p.parked_at FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq
     WHERE p.reason <> 'invalid' ORDER BY p.attempts, p.parked_at DESC, c.seq DESC LIMIT ?`,
    PARK_SCAN,
  ) as { table_name: string; row_id: string; reason: string; attempts: number; parked_at: number }[]) note(r.table_name, r.row_id, r.reason, r.attempts, r.parked_at);
  for (const r of tx.all("SELECT table_name, row_id, reason, attempts, parked_at FROM sync_pending_rows WHERE reason <> 'invalid' ORDER BY attempts, parked_at DESC LIMIT ?", PARK_SCAN) as {
    table_name: string;
    row_id: string;
    reason: string;
    attempts: number;
    parked_at: number;
  }[]) note(r.table_name, r.row_id, r.reason, r.attempts, r.parked_at);
  const ordered = [...seen.values()].sort((a, b) => a.attempts - b.attempts || b.at - a.at);
  const out: ParkedGroup[] = [];
  for (const s of ordered) {
    if (out.length >= RETRY_GROUPS) break;
    const g = groupOf(tx, s.table, s.rowId);
    if (g.changes.length === 0 && g.snapshot === null) continue;
    if (mayClear(tx, capture, subs, g, s.reasons, touched)) out.push(g);
  }
  return out;
}

/** Every non-invalid park of one row: its parked snapshot row and its parked changes in log order. */
function groupOf(tx: Tx, table: string, rowId: string): ParkedGroup {
  const changes = (tx.all(
    `SELECT c.* FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq
     WHERE c.table_name = ? AND c.row_id = ? AND p.reason <> 'invalid' ORDER BY c.seq`,
    table,
    rowId,
  ) as Row[]).map(changeFromRow);
  const row = tx.get("SELECT row_json FROM sync_pending_rows WHERE table_name = ? AND row_id = ? AND reason <> 'invalid'", table, rowId) as { row_json: string } | undefined;
  return { table, rowId, snapshot: row === undefined ? null : (JSON.parse(row.row_json) as SnapshotRow), changes };
}

/** R1 M9: whether anything a parked row waits on may have changed. */
function mayClear(tx: Tx, capture: SyncCapture, subs: Set<string>, g: ParkedGroup, reasons: ReadonlySet<string>, touched: Touched): boolean {
  const projectId = g.snapshot?.project_id ?? g.changes[0]?.project_id ?? null;
  if (projectId !== null && !subs.has(projectId)) {
    // A parked change of a project this Mac does not keep clears on retry (it stays in the log, and
    // addProject snapshots the project); a parked snapshot row waits for addProject.
    return g.snapshot === null;
  }
  const spec = specOf(capture, g.table);
  // A row deleted since it parked resolves on retry (delete wins), whatever it waited on.
  if (tx.get("SELECT 1 FROM sync_rows WHERE table_name = ? AND row_id = ? AND deleted_hlc IS NOT NULL", g.table, g.rowId) !== undefined && !reasons.has("clock_ahead")) return true;
  for (const reason of reasons) {
    switch (reason) {
      case "clock_ahead": {
        const hlcs = [...g.changes.map((c) => c.hlc), ...(g.snapshot === null ? [] : [g.snapshot.created_hlc, g.snapshot.deleted_hlc, ...Object.values(g.snapshot.clocks)])];
        if (clockAhead(capture, hlcs) === null) return true;
        break;
      }
      case "table":
      case "fields": {
        // Only an upgrade can teach this Mac a table or field.
        const fields = [...g.changes.flatMap((c) => Object.keys(c.fields)), ...Object.keys(g.snapshot?.fields ?? {})];
        if (spec !== undefined && fields.every((f) => spec.fields.includes(f))) return true;
        break;
      }
      case "parent": {
        if (spec === undefined || spec.class === "owned") return true;
        const current = (tx.get(`SELECT * FROM ${spec.table} WHERE ${pkWhere(spec)}`, ...pkValues(spec, g.rowId)) as Row | undefined) ?? {};
        if (missingParent(tx, g.table, { ...current, ...foldGroup(tx, g).fields }) === null) return true;
        break;
      }
      case "unique": {
        const rule = UNIQUE_RULES[g.table];
        if (rule === undefined) {
          if (touches(touched, g.table)) return true;
          break;
        }
        const fields = foldGroup(tx, g).fields;
        const value = fields[rule.column];
        // The parked value never lands if this Mac's row holds a newer clock for the column.
        const parkedClock = [...g.changes.filter((c) => rule.column in c.fields).map((c) => c.hlc), ...(g.snapshot?.clocks[rule.column] === undefined ? [] : [g.snapshot.clocks[rule.column]!])].reduce((a, b) => (b > a ? b : a), NO_CLOCK);
        const held = tx.get("SELECT hlc FROM sync_field_clocks WHERE table_name = ? AND row_id = ? AND field = ?", g.table, g.rowId, rule.column) as { hlc: string } | undefined;
        if (value === undefined || (held !== undefined && held.hlc >= parkedClock)) return true;
        const current = rule.scope === null ? undefined : (tx.get(`SELECT ${rule.scope} AS v FROM ${g.table} WHERE id = ?`, g.rowId) as { v: unknown } | undefined);
        const scope = rule.scope === null ? null : (fields[rule.scope] ?? current?.v ?? null);
        const holder =
          rule.scope === null
            ? tx.get(`SELECT 1 FROM ${g.table} WHERE ${rule.column} = ? AND id <> ?`, value, g.rowId)
            : tx.get(`SELECT 1 FROM ${g.table} WHERE ${rule.column} = ? AND ${rule.scope} = ? AND id <> ?`, value, scope, g.rowId);
        if (holder === undefined) return true; // a held value moves through sync.fix_uniques
        break;
      }
      case "constraint":
        // NOT NULL, CHECK or a RESTRICT foreign key: the blocker is another row, maybe of another table.
        if (touchedAny(touched)) return true;
        break;
      default:
        if (touches(touched, g.table)) return true;
    }
  }
  return false;
}

function clearGroup(tx: Tx, g: ParkedGroup): void {
  for (const c of g.changes) tx.run("DELETE FROM sync_pending WHERE origin_host_id = ? AND origin_seq = ?", c.origin_host_id, c.origin_seq);
  if (g.snapshot !== null) tx.run("DELETE FROM sync_pending_rows WHERE table_name = ? AND row_id = ?", g.table, g.rowId);
}

function keepGroup(tx: Tx, g: ParkedGroup, reason: string, detail: string): "kept" {
  for (const c of g.changes) {
    tx.run("UPDATE sync_pending SET attempts = attempts + 1, reason = ?, detail = ? WHERE origin_host_id = ? AND origin_seq = ?", reason, detail.slice(0, 300), c.origin_host_id, c.origin_seq);
  }
  if (g.snapshot !== null) {
    tx.run("UPDATE sync_pending_rows SET attempts = attempts + 1, reason = ?, detail = ? WHERE table_name = ? AND row_id = ?", reason, detail.slice(0, 300), g.table, g.rowId);
  }
  return "kept";
}

/** Merges one parked row's base and edits in one step; "kept" when it still cannot apply. */
function retryGroup(tx: Tx, capture: SyncCapture, subs: Set<string>, g: ParkedGroup, keyChanges: KeyChange[]): AppliedRow | null | "skip" | "kept" {
  if (g.snapshot === null && g.changes.length === 1) {
    const out = applyChange(tx, capture, g.changes[0]!, subs, keyChanges);
    if (out !== null && "park" in out) return keepGroup(tx, g, out.park, out.detail);
    return out;
  }
  if (g.snapshot !== null && g.changes.length === 0) {
    const r = g.snapshot;
    try {
      const out = mergeSnapshotRow(tx, capture, subs, r, keyChanges);
      if (out === "skip" && r.project_id !== null && !subs.has(r.project_id)) return "kept";
      return out;
    } catch (error) {
      if (!(error instanceof ParkError) && !(error instanceof ClockAhead) && !PARKABLE.test((error as Error).message)) throw error;
      return keepGroup(tx, g, parkReason(error), String((error as Error).message));
    }
  }
  // A base and its edits together: fold them by field clock, then merge once.
  const spec = specOf(capture, g.table);
  if (spec === undefined) return keepGroup(tx, g, "table", `unknown table ${g.table}`);
  const projectId = g.snapshot?.project_id ?? g.changes[0]?.project_id ?? null;
  if (projectId !== null && !subs.has(projectId)) return "kept";
  const hlcs = [...g.changes.map((c) => c.hlc), ...(g.snapshot === null ? [] : [g.snapshot.created_hlc, g.snapshot.deleted_hlc, ...Object.values(g.snapshot.clocks)])];
  const ahead = clockAhead(capture, hlcs);
  if (ahead !== null) return keepGroup(tx, g, "clock_ahead", ahead);
  const entries: Record<string, [unknown, string]> = {};
  let deleted: string | null = g.snapshot?.deleted_hlc ?? null;
  if (g.snapshot !== null) {
    for (const [f, v] of Object.entries(g.snapshot.fields)) if (spec.fields.includes(f)) entries[f] = [v, g.snapshot.clocks[f] ?? NO_CLOCK];
  }
  for (const c of g.changes) {
    const unknown = Object.keys(c.fields).filter((f) => !spec.fields.includes(f));
    if (unknown.length > 0) return keepGroup(tx, g, "fields", `unknown fields ${unknown.join(", ")}`);
    if (c.op === "delete") {
      if (deleted === null || c.hlc > deleted) deleted = c.hlc;
      continue;
    }
    for (const [f, v] of Object.entries(c.fields)) if (entries[f] === undefined || c.hlc > entries[f]![1]) entries[f] = [v, c.hlc];
  }
  for (const hlc of hlcs) if (hlc !== null) capture.observe(hlc);
  const sr = tx.get("SELECT created_hlc FROM sync_rows WHERE table_name = ? AND row_id = ?", g.table, g.rowId) as { created_hlc: string } | undefined;
  const first = g.changes[0];
  const createdHlc = g.snapshot?.created_hlc ?? sr?.created_hlc ?? first!.hlc;
  const origin = g.snapshot?.origin_host_id ?? first!.origin_host_id;
  const newest = [deleted ?? "", ...Object.values(entries).map((e) => e[1])].reduce((a, b) => (b > a ? b : a), NO_CLOCK);
  const local: KeyChange[] = [];
  try {
    const out = inSavepoint(tx, () => mergeRow(tx, capture, spec, { table: g.table, rowId: g.rowId, origin, createdHlc, projectId, deleted, entries, hlc: newest }, local));
    keyChanges.push(...local);
    return out;
  } catch (error) {
    if (!(error instanceof ParkError) && !PARKABLE.test((error as Error).message)) throw error;
    return keepGroup(tx, g, parkReason(error), String((error as Error).message));
  }
}

function apply(tx: Tx, raw: unknown): ApplyResult {
  const args = raw as { changes: WireChange[] };
  const capture = captureOf(tx);
  const hostId = capture.hostId;
  if (!Array.isArray(args.changes) || args.changes.length > SYNC_BATCH_LIMIT) throw new Error(`sync.apply takes at most ${SYNC_BATCH_LIMIT} changes`);
  tx.run("PRAGMA defer_foreign_keys = ON");
  return capture.suppress(() => {
    const vector = ownVector(tx, hostId);
    const subs = subscribed(tx);
    const applied: AppliedRow[] = [];
    const keyChanges: KeyChange[] = [];
    let stored = 0;
    let skipped = 0;
    let parked = 0;
    let gap = false;
    const blocked = new Set<string>();
    for (const c of args.changes) {
      // R1 B4: a change that cannot even be placed in an origin's log is dropped; anything else
      // malformed is stored (the log stays contiguous) and parked as invalid; the batch goes on.
      if (!placeable(c)) {
        skipped += 1;
        continue;
      }
      if (c.origin_host_id === hostId || (vector[c.origin_host_id] ?? 0) >= c.origin_seq) {
        skipped += 1;
        continue;
      }
      if (blocked.has(c.origin_host_id) || c.origin_seq !== (vector[c.origin_host_id] ?? 0) + 1) {
        // A gap: never store past it, so the log stays contiguous per origin. The caller pulls.
        blocked.add(c.origin_host_id);
        gap = true;
        continue;
      }
      const invalid = invalidChange(tx, capture, c);
      if (invalid === null) capture.observe(c.hlc);
      const text = (v: unknown): string => (typeof v === "string" ? v : String(JSON.stringify(v ?? null)));
      tx.run(
        `INSERT INTO sync_changes (origin_host_id, origin_seq, hlc, table_name, row_id, op, fields_json, project_id, schema_version, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        c.origin_host_id,
        c.origin_seq,
        text(c.hlc),
        text(c.table),
        text(c.row_id),
        c.op === "delete" ? "delete" : "upsert",
        JSON.stringify(invalid === null ? c.fields : { [INVALID_FIELD]: invalid }),
        typeof c.project_id === "string" ? c.project_id : null,
        Number.isSafeInteger(c.schema_version) ? c.schema_version : 0,
        capture.now(),
      );
      vector[c.origin_host_id] = c.origin_seq;
      stored += 1;
      step("S1");
      if (invalid !== null) {
        park(tx, c, "invalid", invalid);
        parked += 1;
        step("S2");
        continue;
      }
      const out = applyChange(tx, capture, c, subs, keyChanges);
      if (out !== null && "park" in out) {
        park(tx, c, out.park, out.detail);
        parked += 1;
      } else if (out !== null) {
        applied.push(out);
      }
      step("S2");
    }
    setVector(tx, hostId, vector);
    const touched = new Set(args.changes.filter((c) => placeable(c) && typeof c.table === "string").map((c) => c.table));
    const unparked = stored > 0 ? retryPending(tx, capture, subs, keyChanges, applied, touched) : 0;
    step("S3");
    return { applied, stored, skipped, parked, unparked, gap, key_changes: keyChanges, vector };
  });
}

/** R1 m4: marks a task merged from a snapshot with whether this Mac holds a worktree or agent of it. */
function markLocal(tx: Tx, out: AppliedRow | null | "skip"): AppliedRow | null | "skip" {
  if (out !== null && out !== "skip" && out.table === "tasks") {
    out.local = tx.get("SELECT 1 FROM workspaces WHERE task_id = ? AND state <> 'purged' UNION ALL SELECT 1 FROM agents WHERE task_id = ? LIMIT 1", out.row_id, out.row_id) !== undefined;
  }
  return out;
}

/** Merges one snapshot row; "skip" when it does not apply here. Throws to park. */
function mergeSnapshotRow(tx: Tx, capture: SyncCapture, subs: Set<string>, r: SnapshotRow, keyChanges: KeyChange[]): AppliedRow | null | "skip" {
  const spec = specOf(capture, r.table);
  if (spec === undefined || (r.project_id !== null && !subs.has(r.project_id)) || (spec.class === "owned" && r.origin_host_id === capture.hostId)) return "skip";
  const ahead = clockAhead(capture, [r.deleted_hlc, r.created_hlc, ...Object.values(r.clocks)]);
  if (ahead !== null) throw new ClockAhead(ahead);
  for (const hlc of Object.values(r.clocks)) capture.observe(hlc);
  const entries = Object.fromEntries(Object.entries(r.fields).filter(([f]) => spec.fields.includes(f)).map(([f, v]) => [f, [v, r.clocks[f] ?? NO_CLOCK] as [unknown, string]]));
  const newest = [r.deleted_hlc ?? "", ...Object.values(r.clocks)].reduce((a, b) => (b > a ? b : a), NO_CLOCK);
  const local: KeyChange[] = [];
  const out = inSavepoint(tx, () =>
    mergeRow(tx, capture, spec, { table: r.table, rowId: r.row_id, origin: r.origin_host_id, createdHlc: r.created_hlc, projectId: r.project_id, deleted: r.deleted_hlc, entries, hlc: newest }, local),
  );
  keyChanges.push(...local);
  return markLocal(tx, out);
}

const PARKABLE = /constraint|UNIQUE|CHECK|NOT NULL|FOREIGN KEY|immutable|ahead of this (?:Mac|PC|computer)'s clock/i;

class ClockAhead extends Error {}

/** R1 M3: a snapshot row that cannot merge yet waits in sync_pending_rows instead of being dropped. */
function parkRow(tx: Tx, r: SnapshotRow, error: unknown): void {
  const reason = parkReason(error);
  tx.run(
    `INSERT INTO sync_pending_rows (table_name, row_id, row_json, reason, detail, attempts, parked_at) VALUES (?, ?, ?, ?, ?, 1, ?)
     ON CONFLICT (table_name, row_id) DO UPDATE SET row_json = excluded.row_json, reason = excluded.reason, detail = excluded.detail, attempts = attempts + 1`,
    r.table,
    r.row_id,
    JSON.stringify(r),
    reason,
    String((error as Error).message).slice(0, 300),
    tx.now(),
  );
}

function mergeSnapshot(tx: Tx, raw: unknown): ApplyResult {
  const args = raw as { rows: SnapshotRow[] };
  const capture = captureOf(tx);
  tx.run("PRAGMA defer_foreign_keys = ON");
  return capture.suppress(() => {
    const subs = subscribed(tx);
    const applied: AppliedRow[] = [];
    const keyChanges: KeyChange[] = [];
    let parked = 0;
    let skipped = 0;
    for (const r of args.rows) {
      if (typeof r !== "object" || r === null || typeof r.table !== "string" || badRowId(undefined, r.row_id) !== null || typeof r.origin_host_id !== "string") {
        skipped += 1; // R1 B4: no row to park it under
        continue;
      }
      const invalid = invalidRow(tx, capture, r);
      if (invalid !== null) {
        parkRow(tx, r, new ParkError("invalid", invalid));
        parked += 1;
        continue;
      }
      try {
        const out = mergeSnapshotRow(tx, capture, subs, r, keyChanges);
        if (out === "skip") skipped += 1;
        else {
          tx.run("DELETE FROM sync_pending_rows WHERE table_name = ? AND row_id = ?", r.table, r.row_id);
          if (out !== null) applied.push(out);
        }
      } catch (error) {
        if (!(error instanceof ParkError) && !PARKABLE.test((error as Error).message)) throw error;
        parkRow(tx, r, error);
        parked += 1;
      }
    }
    // Rows parked by an earlier page may merge now that their parents arrived.
    const touched = new Set(args.rows.filter((r) => typeof r === "object" && r !== null && typeof r.table === "string").map((r) => r.table));
    const unparked = retryPending(tx, capture, subs, keyChanges, applied, touched);
    return { applied, stored: 0, skipped, parked, unparked, gap: false, key_changes: keyChanges, vector: {} };
  });
}


function register(tx: Tx, raw: unknown): { tables: string[] } {
  const spec = (raw as { spec: CaptureSpec }).spec;
  const capture = captureOf(tx);
  const specs = [...capture.specs.filter((s) => s.table !== spec.table), spec];
  capture.install(specs, capture.schemaVersion);
  return { tables: specs.map((s) => s.table) };
}

/**
 * sync_rows for rows from before 0024: creation HLC from created_at, origin this host. Idempotent.
 * A project first recorded here was made here, so this host keeps it, as the capture trigger does
 * for a new one; a project removed from this host has its row already and stays removed (KAI-193 L7).
 */
function baseline(tx: Tx): { rows: number } {
  const capture = captureOf(tx);
  let rows = 0;
  tx.run(
    `INSERT OR IGNORE INTO sync_subscriptions (project_id, subscribed_at)
     SELECT p.id, ? FROM projects p WHERE NOT EXISTS (SELECT 1 FROM sync_rows r WHERE r.table_name = 'projects' AND r.row_id = p.id)`,
    tx.now(),
  );
  // L7 bug B: usage mirrors written before the fix hold the owner's bare id; give them the whole row
  // id, which the snapshot relay and the next merge look them up by.
  tx.run("UPDATE OR REPLACE peer_usage_events SET id = json_array(id, coalesce(revision, 1)) WHERE id NOT LIKE '[%'");
  for (const spec of capture.specs) {
    if (spec.class !== "shared") continue;
    const cols = new Set((tx.all("SELECT name FROM pragma_table_info(?)", spec.table) as { name: string }[]).map((c) => c.name));
    if (cols.size === 0) continue;
    const created = cols.has("created_at") ? "created_at" : "0";
    const project = spec.projectSql === null || spec.projectSql === undefined ? "NULL" : spec.projectSql.replace(/\bR\./g, "t.");
    const rowId = spec.primaryKey.length === 1 ? `CAST(t.${spec.primaryKey[0]} AS TEXT)` : `json_array(${spec.primaryKey.map((k) => `t.${k}`).join(", ")})`;
    const info = tx.run(
      `INSERT OR IGNORE INTO sync_rows (table_name, row_id, origin_host_id, created_hlc, project_id)
       SELECT ?, ${rowId}, ?, printf('%013d-000000-%s', t.${created === "0" ? "rowid * 0" : created}, ?), ${project} FROM ${spec.table} t`,
      spec.table,
      capture.hostId,
      capture.hostId,
    );
    rows += info.changes;
  }
  return { rows };
}

export interface PeerSeen {
  host_id: string;
  label?: string;
  schema_version?: number;
  protocol_version?: string;
  app_version?: string;
  subscriptions?: string[];
  complete?: string[];
  parked?: string[];
  conflicts?: Record<string, number>;
  clock_skew_ms?: number;
  vector?: Record<string, number>;
  synced?: boolean;
  snapshot_done?: boolean;
}

function peerSeen(tx: Tx, raw: unknown): { ok: true } {
  const p = raw as PeerSeen;
  const now = tx.now();
  tx.run(
    `INSERT INTO sync_peers (host_id, label, schema_version, protocol_version, app_version, subscriptions_json, conflicts_json, clock_skew_ms, hello_at, last_sync_at, snapshot_done, complete_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (host_id) DO UPDATE SET
       label = coalesce(?, label), schema_version = coalesce(excluded.schema_version, schema_version),
       protocol_version = coalesce(excluded.protocol_version, protocol_version), app_version = coalesce(excluded.app_version, app_version),
       subscriptions_json = coalesce(excluded.subscriptions_json, subscriptions_json),
       complete_json = CASE WHEN excluded.subscriptions_json IS NOT NULL THEN excluded.complete_json ELSE complete_json END, conflicts_json = coalesce(excluded.conflicts_json, conflicts_json),
       clock_skew_ms = coalesce(excluded.clock_skew_ms, clock_skew_ms), hello_at = coalesce(excluded.hello_at, hello_at),
       last_sync_at = coalesce(excluded.last_sync_at, last_sync_at), snapshot_done = max(snapshot_done, excluded.snapshot_done)`,
    p.host_id,
    p.label ?? p.host_id.slice(-6),
    p.schema_version ?? null,
    p.protocol_version ?? null,
    p.app_version ?? null,
    p.subscriptions === undefined ? null : JSON.stringify(p.subscriptions),
    p.conflicts === undefined ? null : JSON.stringify(p.conflicts),
    p.clock_skew_ms ?? null,
    p.label === undefined ? null : now,
    p.synced === true ? now : null,
    p.snapshot_done === true ? 1 : 0,
    // R1 B3: a hello always says which subscriptions are complete; none when it does not say.
    // complete_json feeds only B3's keeper check: a project with rows parked there is not kept (R1 B2-2).
    p.subscriptions === undefined ? null : JSON.stringify((p.complete ?? []).filter((id) => !(p.parked ?? []).includes(id))),
    p.label ?? null,
  );
  if (p.vector !== undefined) {
    for (const [origin, seq] of Object.entries(p.vector)) {
      tx.run(
        `INSERT INTO sync_vectors (peer_host_id, origin_host_id, origin_seq, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (peer_host_id, origin_host_id) DO UPDATE SET origin_seq = excluded.origin_seq, updated_at = excluded.updated_at`,
        p.host_id,
        origin,
        seq,
        now,
      );
    }
  }
  return { ok: true };
}

function subscribe(tx: Tx, raw: unknown): { project_id: string; subscribed: boolean } {
  // R1 B2-1: keeping a project already kept never makes it incomplete again (snapshots come only
  // from complete holders); only `rows_missing` (a resnapshot behind the floor) marks it so.
  const { project_id: projectId, needs_snapshot: needsSnapshot, rows_missing: rowsMissing } = raw as { project_id: string; needs_snapshot?: boolean; rows_missing?: boolean };
  tx.run(
    "INSERT INTO sync_subscriptions (project_id, subscribed_at, needs_snapshot) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET needs_snapshot = CASE WHEN ? THEN excluded.needs_snapshot ELSE min(needs_snapshot, excluded.needs_snapshot) END",
    projectId,
    tx.now(),
    needsSnapshot === false ? 0 : 1,
    rowsMissing === true ? 1 : 0,
  );
  return { project_id: projectId, subscribed: true };
}

const PROJECT_TABLES = ["artifacts", "library_links", "tasks"] as const;

/** Stops syncing a project and drops its local copy (never clones). Refuses while local agents used it. */
/** R1 B3: the answer L4 shows when no other Mac could give the project back. */
export const NO_FULL_COPY = `No other ${THIS_HOST} has a full copy of this project yet; removing it here would delete its only copy.`;

/**
 * R1 B3: a member Mac that keeps the project, or null. Removing is allowed only while sync is on
 * and an approved, unrevoked member lists the project among its subscriptions and has applied
 * every change of that project this host originated.
 */
function keeperOf(tx: Tx, self: string, projectId: string): string | null {
  const settings = tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_settings'") === undefined
    ? undefined
    : (tx.get("SELECT enabled FROM peer_settings WHERE id = 1") as { enabled: number } | undefined);
  if (settings?.enabled !== 1) return null;
  // R1 B3 keeper gap: the member must hold the project completely (its snapshot done, per its
  // hello; that is the only path for rows from before 0024) and have applied every change of the
  // project this Mac holds, from every origin.
  const origins = tx.all("SELECT origin_host_id AS origin, max(origin_seq) AS s FROM sync_changes WHERE project_id = ? GROUP BY origin_host_id", projectId) as { origin: string; s: number }[];
  const candidates = tx.all(
    `SELECT p.host_id FROM sync_peers p
      WHERE p.host_id <> ?
        AND EXISTS (SELECT 1 FROM peer_hosts h WHERE h.host_id = p.host_id AND h.revoked_at IS NULL)
        AND EXISTS (SELECT 1 FROM json_each(coalesce(p.subscriptions_json, '[]')) WHERE value = ?)
        AND EXISTS (SELECT 1 FROM json_each(coalesce(p.complete_json, '[]')) WHERE value = ?)`,
    self,
    projectId,
    projectId,
  ) as { host_id: string }[];
  for (const { host_id: peer } of candidates) {
    const covers = origins.every(({ origin, s }) => {
      if (origin === peer) return true;
      const v = tx.get("SELECT origin_seq FROM sync_vectors WHERE peer_host_id = ? AND origin_host_id = ?", peer, origin) as { origin_seq: number } | undefined;
      return (v?.origin_seq ?? 0) >= s;
    });
    if (covers) return peer;
  }
  return null;
}

function unsubscribe(tx: Tx, raw: unknown): { project_id: string; removed: Record<string, number> } | { refused: string; code?: string } {
  const { project_id: projectId } = raw as { project_id: string };
  const capture = captureOf(tx);
  if (projectId === ALL_PROJECT_ID) return { refused: "the All project is always kept" };
  const localAgents = tx.get("SELECT count(*) AS n FROM agents a JOIN tasks t ON t.id = a.task_id WHERE t.project_id = ?", projectId) as { n: number };
  if (localAgents.n > 0) return { refused: `${localAgents.n} agents of this project ran on this ${THIS_HOST}; their records stay` };
  if (keeperOf(tx, capture.hostId, projectId) === null) return { refused: NO_FULL_COPY, code: "E_REFUSED" };
  return capture.suppress(() => {
    const removed: Record<string, number> = {};
    try {
      inSavepoint(tx, () => {
        const taskIds = JSON.stringify((tx.all("SELECT id FROM tasks WHERE project_id = ?", projectId) as { id: string }[]).map((r) => r.id));
        for (const mirror of ["peer_agents", "peer_sessions", "peer_attention", "peer_schedules", "peer_workspaces", "peer_usage_events"]) {
          removed[mirror] = tx.run(`DELETE FROM ${mirror} WHERE task_id IN (SELECT value FROM json_each(?))`, taskIds).changes;
        }
        for (const table of PROJECT_TABLES) {
          const ids = (tx.all(`SELECT id FROM ${table} WHERE project_id = ?`, projectId) as { id: string }[]).map((r) => r.id);
          for (const id of ids) {
            tx.run("DELETE FROM sync_field_clocks WHERE table_name = ? AND row_id = ?", table, id);
            tx.run("DELETE FROM sync_rows WHERE table_name = ? AND row_id = ?", table, id);
          }
          removed[table] = tx.run(`DELETE FROM ${table} WHERE project_id = ?`, projectId).changes;
        }
        tx.run("DELETE FROM sync_subscriptions WHERE project_id = ?", projectId);
      });
    } catch (error) {
      return { refused: `local data still uses this project: ${(error as Error).message.slice(0, 200)}` };
    }
    tx.appendEvent("sync.project_removed", { type: "project", id: projectId }, { project_id: projectId, removed });
    return { project_id: projectId, removed };
  });
}

/** Drops log entries every live member applied, once 30 days old (never parked ones). */
function prune(tx: Tx, raw: unknown): { pruned: number; floors: Record<string, number> } {
  const { now: at, age_ms: ageMs } = (raw ?? {}) as { now?: number; age_ms?: number };
  const capture = captureOf(tx);
  const cutoff = baseHlc((at ?? tx.now()) - (ageMs ?? SYNC_PRUNE_AGE_MS), "");
  // R1 M7: only approved, unrevoked members hold the log back, and only while seen in the last 30
  // days; one that returns later is behind the floor and resnapshots. A sync_peers row alone (a
  // hello, a stale or retired Mac) holds nothing. With no members the age cutoff alone bounds the
  // log, with sync on or off.
  const seenSince = (at ?? tx.now()) - SYNC_PRUNE_AGE_MS;
  const hasMembers = tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_hosts'") !== undefined;
  const peers = hasMembers
    ? (
        tx.all(
          `SELECT p.host_id FROM sync_peers p
            WHERE p.host_id <> ?
              AND EXISTS (SELECT 1 FROM peer_hosts h WHERE h.host_id = p.host_id AND h.revoked_at IS NULL)
              AND max(coalesce(p.hello_at, 0), coalesce(p.last_sync_at, 0)) >= ?`,
          capture.hostId,
          seenSince,
        ) as { host_id: string }[]
      ).map((r) => r.host_id)
    : [];
  const floors: Record<string, number> = {};
  let pruned = 0;
  for (const { origin_host_id: origin } of tx.all("SELECT DISTINCT origin_host_id FROM sync_changes") as { origin_host_id: string }[]) {
    let limit = (tx.get("SELECT max(origin_seq) AS s FROM sync_changes WHERE origin_host_id = ? AND hlc < ?", origin, cutoff) as { s: number | null }).s ?? 0;
    // Entries older than the cutoff form a prefix per origin (an origin's HLCs only grow).
    const younger = (tx.get("SELECT min(origin_seq) AS s FROM sync_changes WHERE origin_host_id = ? AND hlc >= ?", origin, cutoff) as { s: number | null }).s;
    if (younger !== null) limit = Math.min(limit, younger - 1);
    for (const peer of peers) {
      if (peer === origin) continue;
      const v = tx.get("SELECT origin_seq FROM sync_vectors WHERE peer_host_id = ? AND origin_host_id = ?", peer, origin) as { origin_seq: number } | undefined;
      limit = Math.min(limit, v?.origin_seq ?? 0);
    }
    const pending = (tx.get("SELECT min(origin_seq) AS s FROM sync_pending WHERE origin_host_id = ?", origin) as { s: number | null }).s;
    if (pending !== null) limit = Math.min(limit, pending - 1);
    if (limit <= 0) continue;
    const info = tx.run("DELETE FROM sync_changes WHERE origin_host_id = ? AND origin_seq <= ?", origin, limit);
    if (info.changes === 0) continue;
    pruned += info.changes;
    tx.run(
      "INSERT INTO sync_log_floor (origin_host_id, origin_seq) VALUES (?, ?) ON CONFLICT (origin_host_id) DO UPDATE SET origin_seq = max(origin_seq, excluded.origin_seq)",
      origin,
      limit,
    );
    floors[origin] = limit;
  }
  void capture;
  return { pruned, floors };
}

/** After a resnapshot: this host's log is complete only above the snapshot's vector. */
function vectorFloor(tx: Tx, raw: unknown): { vector: Record<string, number> } {
  const { vector } = raw as { vector: Record<string, number> };
  const capture = captureOf(tx);
  const own = ownVector(tx, capture.hostId);
  const behind: Record<string, number> = {};
  for (const [origin, seq] of Object.entries(vector)) {
    // R1 m1: only where this Mac's log stops short of the snapshot; a complete log keeps its floor,
    // so peers pulling from this Mac are not told to resnapshot for nothing.
    if (origin === capture.hostId || (own[origin] ?? 0) >= seq) continue;
    behind[origin] = seq;
    tx.run(
      "INSERT INTO sync_log_floor (origin_host_id, origin_seq) VALUES (?, ?) ON CONFLICT (origin_host_id) DO UPDATE SET origin_seq = max(origin_seq, excluded.origin_seq)",
      origin,
      seq,
    );
  }
  setVector(tx, capture.hostId, behind);
  return { vector: ownVector(tx, capture.hostId) };
}

function originUrls(tx: Tx, raw: unknown): { updated: number } {
  const { rows } = raw as { rows: { id: string; origin_url: string }[] };
  let updated = 0;
  for (const r of rows) updated += tx.run("UPDATE repositories SET origin_url = ? WHERE id = ? AND origin_url IS NOT ?", r.origin_url, r.id, r.origin_url).changes;
  return { updated };
}

/**
 * Local key collisions (5.3) that apply did not see: a task created here took a key another
 * host's task already holds canonically (it shows here as provisional). The earlier creation
 * keeps the key; this host renames its own losers with a captured change.
 */
/**
 * R1 m3: whether sync.fix_keys has anything to do: two tasks share a key, or a task holds a
 * provisional key. Read-only, so the engine asks on its reader before taking the writer.
 */
const KEY_WORK_SQL =
  "SELECT EXISTS (SELECT 1 FROM tasks WHERE canonical_key IS NOT NULL) OR EXISTS (SELECT 1 FROM tasks GROUP BY coalesce(canonical_key, key) HAVING count(*) > 1) AS work";

function fixKeys(tx: Tx): { renamed: KeyChange[] } {
  if ((tx.get(KEY_WORK_SQL) as { work: number }).work === 0) return { renamed: [] };
  const capture = captureOf(tx);
  const changes: KeyChange[] = [];
  const dups = tx.all(
    "SELECT coalesce(canonical_key, key) AS k FROM tasks GROUP BY coalesce(canonical_key, key) HAVING count(*) > 1 LIMIT 100",
  ) as { k: string }[];
  for (const { k } of dups) {
    const holders = (tx.all("SELECT id, key FROM tasks WHERE coalesce(canonical_key, key) = ?", k) as { id: string; key: string }[])
      .map((r) => ({ ...r, created: createdHlcOf(tx, capture.hostId, "tasks", r.id), origin: originOf(tx, capture.hostId, "tasks", r.id) }))
      .sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1));
    const [winner, ...losers] = holders;
    for (const loser of losers) {
      if (loser.origin === capture.hostId) {
        const next = nextFreeKey(tx, k);
        capture.capture(() =>
          capture.renaming(() => tx.run("UPDATE tasks SET key = ?, canonical_key = NULL, renamed_from = ?, key_epoch = key_epoch + 1, revision = revision + 1 WHERE id = ?", next, k, loser.id)),
        );
        changes.push({ task_id: loser.id, old_key: loser.key, new_key: next });
        tx.appendEvent("task.updated", { type: "task", id: loser.id }, { task_id: loser.id, changed: { key: next, renamed_from: k }, cause: "sync.rename" });
      } else if (!loser.key.startsWith(`${k}~`)) {
        capture.suppress(() => setLocalKey(tx, loser.id, provisionalKey(tx, k, hostLabel(tx, loser.origin)), k, changes));
      }
    }
    if (winner !== undefined && winner.key !== k && tx.get("SELECT 1 FROM tasks WHERE key = ?", k) === undefined) {
      capture.suppress(() => setLocalKey(tx, winner.id, k, null, changes));
    }
  }
  // A provisional key whose canonical key no other task holds any more (the winner moved, e.g. its
  // project took a new prefix) takes the canonical key back.
  const freed = tx.all(
    "SELECT id, canonical_key AS k FROM tasks t WHERE canonical_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks o WHERE o.id <> t.id AND (o.key = t.canonical_key OR o.canonical_key = t.canonical_key)) LIMIT 100",
  ) as { id: string; k: string }[];
  for (const r of freed) capture.suppress(() => setLocalKey(tx, r.id, r.k, null, changes));
  return { renamed: changes };
}

// ---------------------------------------------------------------- unique keys (R1 B2)

/**
 * Section 5.3 extended (orchestrator decision): for a unique key other than tasks.key, the row with
 * the earlier creation HLC keeps the value (tie: lower origin host_id). The loser's origin moves its
 * own row to a free value through a normal captured update; every other Mac parks the loser's row
 * (reason "unique") until that move arrives.
 */
const UNIQUE_RULES: Readonly<Record<string, { column: string; scope: string | null }>> = {
  projects: { column: "task_prefix", scope: null },
  library_links: { column: "position", scope: "project_id" },
  artifacts: { column: "supersedes", scope: null },
};

/** A parked row's folded field values, creation HLC and origin. */
function foldGroup(tx: Tx, g: ParkedGroup): { fields: Record<string, unknown>; created: string; origin: string } {
  const best: Record<string, [unknown, string]> = {};
  if (g.snapshot !== null) for (const [f, v] of Object.entries(g.snapshot.fields)) best[f] = [v, g.snapshot.clocks[f] ?? NO_CLOCK];
  for (const c of g.changes) {
    if (c.op === "delete") continue;
    for (const [f, v] of Object.entries(c.fields)) if (best[f] === undefined || c.hlc > best[f]![1]) best[f] = [v, c.hlc];
  }
  const sr = tx.get("SELECT created_hlc, origin_host_id FROM sync_rows WHERE table_name = ? AND row_id = ?", g.table, g.rowId) as { created_hlc: string; origin_host_id: string } | undefined;
  return {
    fields: Object.fromEntries(Object.entries(best).map(([f, [v]]) => [f, v])),
    created: g.snapshot?.created_hlc ?? sr?.created_hlc ?? g.changes[0]!.hlc,
    origin: g.snapshot?.origin_host_id ?? sr?.origin_host_id ?? g.changes[0]!.origin_host_id,
  };
}

/** Letters only (0013's CHECK): KAI -> KAIB, KAIC, ...; a five-letter prefix changes its last letter. */
function freePrefix(tx: Tx, taken: string): string {
  const letters = "BCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const stems = taken.length < 5 ? [taken, taken.slice(0, 4)] : [taken.slice(0, 4), taken.slice(0, 3)];
  for (const stem of stems) {
    for (const l of letters) {
      const p = stem + l;
      if (p === taken || p.length < 2 || p.length > 5) continue;
      if (tx.get("SELECT 1 FROM projects WHERE task_prefix = ?", p) !== undefined) continue;
      if (tx.get("SELECT 1 FROM tasks WHERE key LIKE ? OR canonical_key LIKE ?", `${p}-%`, `${p}-%`) !== undefined) continue;
      // KAI-156 lane F: a prefix a project used before (its tasks' former keys) stays reserved.
      if (tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined
        && tx.get("SELECT 1 FROM task_key_aliases WHERE key LIKE ?", `${p}-%`) !== undefined) continue;
      return p;
    }
  }
  throw new Error(`no free task prefix near ${taken}`);
}

/** This Mac's own losing row moves to a free value (captured). */
function moveLoser(tx: Tx, capture: SyncCapture, table: string, loserId: string, winnerId: string, contested: unknown, keyChanges: KeyChange[]): void {
  capture.capture(() => {
    if (table === "projects") {
      const project = tx.get("SELECT name, task_prefix FROM projects WHERE id = ?", loserId) as { name: string; task_prefix: string | null };
      // The loser's tasks carry its current prefix; the new one is a free variant of the contested value.
      const old = project.task_prefix ?? String(contested);
      const next = freePrefix(tx, String(contested));
      tx.run("UPDATE projects SET task_prefix = ?, revision = revision + 1 WHERE id = ?", next, loserId);
      // Its tasks follow through the rename path (key_epoch + 1, renamed_from), so folders move too.
      for (const t of tx.all("SELECT id, key, canonical_key FROM tasks WHERE project_id = ?", loserId) as { id: string; key: string; canonical_key: string | null }[]) {
        const base = t.canonical_key ?? t.key;
        if (!base.startsWith(`${old}-`)) continue;
        let key = next + base.slice(old.length);
        if (tx.get("SELECT 1 FROM tasks WHERE (key = ? OR canonical_key = ?) AND id <> ?", key, key, t.id) !== undefined || aliasTaken(tx, key)) key = nextFreeKey(tx, key);
        capture.renaming(() =>
          tx.run("UPDATE tasks SET key = ?, canonical_key = NULL, renamed_from = ?, key_epoch = key_epoch + 1, revision = revision + 1 WHERE id = ?", key, base, t.id),
        );
        keyChanges.push({ task_id: t.id, old_key: t.key, new_key: key });
        tx.appendEvent("task.updated", { type: "task", id: t.id }, { task_id: t.id, changed: { key, renamed_from: base }, cause: "sync.prefix" });
      }
      const summary = `Project ${project.name} now uses prefix ${next} because another ${THIS_HOST} already uses ${String(contested)}. You can rename it in project settings.`;
      raiseAttention(tx as unknown as DomainTx, {
        scope: "host",
        agent_id: null,
        task_id: null,
        session_id: null,
        host_session_id: null,
        runtime_id: null,
        kind: "requested",
        reason: NOTICE_REASON,
        summary: summary.length <= 200 ? summary : `${summary.slice(0, 199)}…`,
        source: "coordinator",
        channel: "sync:keys",
        observed_at: tx.now(),
        completion_id: null,
        status_event_seq: "self",
        when_open: "update",
        dedupe_key: `sync-prefix:${loserId}`,
        notice: { title: `Project prefix changed to ${next}`, body: summary, file: null },
      });
    } else if (table === "library_links") {
      tx.run("UPDATE library_links SET position = (SELECT coalesce(max(position), 0) + 1 FROM library_links l WHERE l.project_id = library_links.project_id) WHERE id = ?", loserId);
    } else if (table === "artifacts") {
      // The loser re-points to the head of the winner's chain: X <- winner <- ... <- loser.
      let head = winnerId;
      for (let i = 0; i < 1000; i += 1) {
        const next = tx.get("SELECT id FROM artifacts WHERE supersedes = ? AND id <> ?", head, loserId) as { id: string } | undefined;
        if (next === undefined) break;
        head = next.id;
      }
      tx.run("UPDATE artifacts SET supersedes = ? WHERE id = ?", head, loserId);
    }
  });
}

class Rollback extends Error {}

/** Settles parked unique clashes: moves this Mac's own losers, then retries the parked winners. */
function fixUniques(tx: Tx): ApplyResult {
  const capture = captureOf(tx);
  const empty: ApplyResult = { applied: [], stored: 0, skipped: 0, parked: 0, unparked: 0, gap: false, key_changes: [], vector: {} };
  const waiting = new Set(
    (tx.all("SELECT c.table_name || char(0) || c.row_id AS k FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq WHERE p.reason = 'unique' UNION SELECT table_name || char(0) || row_id FROM sync_pending_rows WHERE reason = 'unique'") as { k: string }[]).map((r) => r.k),
  );
  if (waiting.size === 0) return empty;
  tx.run("PRAGMA defer_foreign_keys = ON");
  const subs = subscribed(tx);
  const applied: AppliedRow[] = [];
  const keyChanges: KeyChange[] = [];
  let unparked = 0;
  const settled = new Set<string>();
  const groups = [...waiting].slice(0, RETRY_GROUPS).map((k) => {
    const [table, rowId] = k.split("\u0000") as [string, string];
    return groupOf(tx, table, rowId);
  });
  for (const g of groups) {
    if (settled.has(`${g.table}\u0000${g.rowId}`)) continue;
    const rule = UNIQUE_RULES[g.table];
    if (rule === undefined) continue;
    const folded = foldGroup(tx, g);
    const value = folded.fields[rule.column];
    if (value === null || value === undefined) continue;
    // A partial edit (only the unique column) takes its scope from the row as this Mac holds it.
    const scopeValue =
      rule.scope === null
        ? null
        : (folded.fields[rule.scope] ?? (tx.get(`SELECT ${rule.scope} AS v FROM ${g.table} WHERE id = ?`, g.rowId) as { v: unknown } | undefined)?.v ?? null);
    const holder = (rule.scope === null
      ? tx.get(`SELECT id FROM ${g.table} WHERE ${rule.column} = ? AND id <> ?`, value, g.rowId)
      : tx.get(`SELECT id FROM ${g.table} WHERE ${rule.column} = ? AND ${rule.scope} = ? AND id <> ?`, value, scopeValue, g.rowId)) as { id: string } | undefined;
    // The loser is the row created later (tie: higher origin host_id). Only its origin moves it;
    // elsewhere the parked row waits for that move. The loser may be the local holder, or the
    // incoming row itself when a peer's edit gives this Mac's own row a value another row holds.
    let loser: { id: string; winner: string } | null = null;
    if (holder !== undefined) {
      const hc = createdHlcOf(tx, capture.hostId, g.table, holder.id);
      const ho = originOf(tx, capture.hostId, g.table, holder.id);
      const incomingWins = folded.created < hc || (folded.created === hc && folded.origin < ho);
      if (incomingWins && ho === capture.hostId) loser = { id: holder.id, winner: g.rowId };
      else if (!incomingWins && folded.origin === capture.hostId && tx.get(`SELECT 1 FROM ${g.table} WHERE id = ?`, g.rowId) !== undefined) loser = { id: g.rowId, winner: holder.id };
      else if (incomingWins && g.table === "artifacts") {
        // The loser's move may already be here, parked because it points at the winner (an
        // artifact re-pointed onto the winner's chain): the two apply together or not at all.
        const move = settled.has(`${g.table}\u0000${holder.id}`) ? null : groupOf(tx, g.table, holder.id);
        if (move === null || (move.changes.length === 0 && move.snapshot === null) || foldGroup(tx, move).fields[rule.column] === value) continue;
        try {
          inSavepoint(tx, () => {
            const local: KeyChange[] = [];
            capture.suppress(() => tx.run(`UPDATE ${g.table} SET ${rule.column} = NULL WHERE id = ?`, holder.id));
            const first = capture.suppress(() => retryGroup(tx, capture, subs, g, local));
            const second = first === "kept" ? "kept" : capture.suppress(() => retryGroup(tx, capture, subs, move, local));
            if (first === "kept" || second === "kept") throw new Rollback("the pair still waits");
            keyChanges.push(...local);
            for (const [grp, out] of [[g, first], [move, second]] as const) {
              clearGroup(tx, grp);
              settled.add(`${grp.table}\u0000${grp.rowId}`);
              unparked += grp.changes.length + (grp.snapshot === null ? 0 : 1);
              if (out !== null && out !== "skip") applied.push(out);
            }
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
        continue;
      } else continue;
    }
    try {
      inSavepoint(tx, () => {
        const local: KeyChange[] = [];
        if (loser !== null) moveLoser(tx, capture, g.table, loser.id, loser.winner, value, local);
        const out = capture.suppress(() => retryGroup(tx, capture, subs, g, local));
        if (out === "kept" && g.table === "artifacts") throw new Rollback("the winner still waits; keep the chain as it was");
        keyChanges.push(...local);
        if (out !== "kept") {
          clearGroup(tx, g);
          unparked += g.changes.length + (g.snapshot === null ? 0 : 1);
          if (out !== null && out !== "skip") applied.push(out);
        }
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
  }
  return { ...empty, applied, unparked, key_changes: keyChanges };
}

/** addProject: re-applies this host's stored log entries of one project (LWW makes it idempotent). */
function replay(tx: Tx, raw: unknown): ApplyResult {
  const { project_id: projectId } = raw as { project_id: string };
  const capture = captureOf(tx);
  return capture.suppress(() => {
    const subs = subscribed(tx);
    const applied: AppliedRow[] = [];
    const keyChanges: KeyChange[] = [];
    let parked = 0;
    // R1 B3: this host's own shared-table entries replay too, so a project removed here comes back
    // from the log it still holds. Its own owned rows never left their tables, so those are skipped.
    for (const r of tx.all("SELECT * FROM sync_changes WHERE project_id = ? ORDER BY seq", projectId) as Row[]) {
      const c = changeFromRow(r);
      if (c.origin_host_id === capture.hostId && specOf(capture, c.table)?.class === "owned") continue;
      const out = applyChange(tx, capture, c, subs, keyChanges);
      if (out !== null && "park" in out) {
        park(tx, c, out.park, out.detail);
        parked += 1;
      } else if (out !== null) applied.push(out);
    }
    return { applied, stored: 0, skipped: 0, parked, unparked: 0, gap: false, key_changes: keyChanges, vector: {} };
  });
}

/** After a migration (or registerTable): one pass over parked changes. */
function retry(tx: Tx, raw: unknown): ApplyResult {
  const capture = captureOf(tx);
  // After an upgrade (start, registerTable) any park may clear: a value a newer schema allows, a
  // new table or field. Otherwise (catch-ups) only those whose blocker may have cleared (R1 M9).
  const upgraded = (raw as { upgraded?: unknown } | null)?.upgraded === true;
  return capture.suppress(() => {
    const applied: AppliedRow[] = [];
    const keyChanges: KeyChange[] = [];
    const subs = subscribed(tx);
    const unparked = retryPending(tx, capture, subs, keyChanges, applied, upgraded ? "all" : new Set());
    return { applied, stored: 0, skipped: 0, parked: 0, unparked, gap: false, key_changes: keyChanges, vector: {} };
  });
}

// R1 M1: reactions are at least once. A result that applied rows or changed keys is written to
// sync_reactions in its own transaction; the engine runs the reactions after the commit, then
// deletes the row (sync.reacted). A crash in between leaves the row, and start() runs it again.
function outboxed<T extends { applied?: AppliedRow[]; key_changes?: KeyChange[]; renamed?: KeyChange[] }>(fn: (tx: Tx, raw: unknown) => T) {
  return (tx: Tx, raw: unknown): T & { reaction_id: number | null } => {
    const out = fn(tx, raw);
    const applied = out.applied ?? [];
    const keys = out.key_changes ?? out.renamed ?? [];
    if (applied.length === 0 && keys.length === 0) return { ...out, reaction_id: null };
    tx.run("INSERT INTO sync_reactions (applied, key_changes) VALUES (?, ?)", JSON.stringify(applied), JSON.stringify(keys));
    const row = tx.get("SELECT last_insert_rowid() AS id") as { id: number };
    return { ...out, reaction_id: row.id };
  };
}

function reacted(tx: Tx, raw: unknown): { deleted: number } {
  const id = (raw as { reaction_id?: unknown } | null)?.reaction_id;
  if (typeof id !== "number" || !Number.isInteger(id)) throw new Error("sync.reacted needs an integer reaction_id");
  tx.run("DELETE FROM sync_reactions WHERE id = ?", id);
  return { deleted: 1 };
}

export const handlers = {
  "sync.retry": outboxed(retry),
  "sync.replay": outboxed(replay),
  "sync.fix_keys": outboxed(fixKeys),
  "sync.fix_uniques": outboxed(fixUniques),
  "sync.apply": outboxed(apply),
  "sync.merge_snapshot": outboxed(mergeSnapshot),
  "sync.reacted": reacted,
  "sync.register": register,
  "sync.baseline": baseline,
  "sync.peer_seen": peerSeen,
  "sync.subscribe": subscribe,
  "sync.unsubscribe": unsubscribe,
  "sync.prune": prune,
  "sync.vector_floor": vectorFloor,
  "sync.origin_urls": originUrls,
};

// ---------------------------------------------------------------- reader queries

function hostRow(db: QueryDb): { host_id: string; label: string } {
  const row = db.get("SELECT host_id, label FROM sync_host WHERE id = 1") as { host_id: string; label: string } | undefined;
  if (row === undefined) throw new Error("sync is not initialised (migration 0024)");
  return row;
}

function activePeers(db: QueryDb, hostId: string): string[] {
  const hasMembers = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_hosts'") !== undefined;
  const hasOtherMember = hasMembers && db.get("SELECT 1 FROM peer_hosts WHERE host_id <> ? LIMIT 1", hostId) !== undefined;
  if (!hasOtherMember) return (db.all("SELECT host_id FROM sync_peers WHERE host_id <> ? ORDER BY host_id", hostId) as { host_id: string }[]).map((r) => r.host_id);
  return (
    db.all(
      `SELECT p.host_id FROM sync_peers p
        WHERE p.host_id <> ?
          AND EXISTS (SELECT 1 FROM peer_hosts h WHERE h.host_id = p.host_id AND h.revoked_at IS NULL)
        ORDER BY p.host_id`,
      hostId,
    ) as { host_id: string }[]
  ).map((r) => r.host_id);
}

function state(db: QueryDb): Record<string, unknown> {
  const host = hostRow(db);
  const active = new Set(activePeers(db, host.host_id));
  return {
    host_id: host.host_id,
    label: host.label,
    schema_version: (db.get("SELECT max(version) AS v FROM schema_migrations") as { v: number }).v,
    vector: ownVector(db, host.host_id),
    subscriptions: [...subscribed(db)].sort(),
    needs_snapshot: (db.all("SELECT project_id FROM sync_subscriptions WHERE needs_snapshot = 1") as { project_id: string }[]).map((r) => r.project_id),
    // R1 B2-2: projects with rows still waiting here (any park but invalid, which every Mac parks alike).
    parked_projects: (
      db.all(
        `SELECT c.project_id AS p FROM sync_pending k JOIN sync_changes c ON c.origin_host_id = k.origin_host_id AND c.origin_seq = k.origin_seq WHERE k.reason <> 'invalid' AND c.project_id IS NOT NULL
         UNION SELECT json_extract(row_json, '$.project_id') FROM sync_pending_rows WHERE reason <> 'invalid' AND json_extract(row_json, '$.project_id') IS NOT NULL`,
      ) as { p: string }[]
    ).map((r) => r.p),
    floors: Object.fromEntries((db.all("SELECT origin_host_id, origin_seq FROM sync_log_floor") as { origin_host_id: string; origin_seq: number }[]).map((r) => [r.origin_host_id, r.origin_seq])),
    log: db.get("SELECT count(*) AS entries, max(seq) AS last_seq FROM sync_changes"),
    pending: db.all("SELECT reason, count(*) AS n FROM sync_pending GROUP BY reason"),
    peers: (db.all("SELECT * FROM sync_peers ORDER BY host_id") as Row[])
      .filter((p) => active.has(String(p["host_id"])))
      .map((p) => ({
        ...p,
        subscriptions: p["subscriptions_json"] === null ? null : JSON.parse(String(p["subscriptions_json"])),
        conflicts: p["conflicts_json"] === null ? null : JSON.parse(String(p["conflicts_json"])),
        vector: Object.fromEntries((db.all("SELECT origin_host_id, origin_seq FROM sync_vectors WHERE peer_host_id = ?", p["host_id"]) as { origin_host_id: string; origin_seq: number }[]).map((r) => [r.origin_host_id, r.origin_seq])),
      })),
  };
}

/**
 * Per-project numbers for sync.status cells (L4's matrix): the newest change received here, changes
 * parked here, changes each peer has not applied, and running agents per host (live sessions, from
 * this host's own tables or a peer's mirror).
 */
function cells(db: QueryDb): Record<string, unknown> {
  const pairs = (rows: unknown[]) => Object.fromEntries((rows as { k: string | null; n: number }[]).filter((r) => r.k !== null).map((r) => [r.k, r.n]));
  const host = hostRow(db);
  const peers = activePeers(db, host.host_id);
  return {
    last_change_at: pairs(db.all("SELECT project_id AS k, max(received_at) AS n FROM sync_changes GROUP BY project_id")),
    parked: pairs(db.all("SELECT c.project_id AS k, count(*) AS n FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq GROUP BY c.project_id")),
    peer_pending: Object.fromEntries(peers.map((peer) => [peer, pairs(db.all(
      `SELECT c.project_id AS k, count(*) AS n FROM sync_changes c
       LEFT JOIN sync_vectors v ON v.peer_host_id = ? AND v.origin_host_id = c.origin_host_id
       WHERE c.origin_seq > coalesce(v.origin_seq, 0) GROUP BY c.project_id`, peer))])),
    running: {
      [host.host_id]: pairs(db.all("SELECT t.project_id AS k, count(*) AS n FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE s.ended IS NULL GROUP BY t.project_id")),
      ...Object.fromEntries(peers.map((peer) => [peer, pairs(db.all(
        "SELECT t.project_id AS k, count(*) AS n FROM peer_sessions s JOIN tasks t ON t.id = s.task_id WHERE s.host_id = ? AND s.ended IS NULL GROUP BY t.project_id", peer))])),
    },
  };
}

/**
 * Gossip pull: every stored change the caller's vector lacks, from any origin, in this host's
 * receive order (causal). `resnapshot` when the caller is below a pruned floor.
 */
function changes(db: QueryDb, raw: unknown): { changes: WireChange[]; next_after: number; more: boolean; resnapshot: boolean } {
  const p = raw as { vector?: Record<string, number>; after?: number; limit?: number; max_bytes?: number };
  const vector = p.vector ?? {};
  const host = hostRow(db);
  for (const f of db.all("SELECT origin_host_id, origin_seq FROM sync_log_floor") as { origin_host_id: string; origin_seq: number }[]) {
    if (f.origin_host_id !== host.host_id && (vector[f.origin_host_id] ?? 0) < f.origin_seq) return { changes: [], next_after: 0, more: false, resnapshot: true };
    if (f.origin_host_id === host.host_id && (vector[f.origin_host_id] ?? 0) < f.origin_seq) return { changes: [], next_after: 0, more: false, resnapshot: true };
  }
  const limit = Math.min(p.limit ?? SYNC_BATCH_LIMIT, SYNC_BATCH_LIMIT);
  const maxBytes = p.max_bytes ?? 192 * 1024;
  const rows = db.all(
    `SELECT c.* FROM sync_changes c LEFT JOIN json_each(?) v ON v.key = c.origin_host_id
     WHERE c.seq > ? AND c.origin_seq > coalesce(v.value, 0) ORDER BY c.seq LIMIT ?`,
    JSON.stringify(vector),
    p.after ?? 0,
    limit + 1,
  ) as Row[];
  const out: WireChange[] = [];
  let bytes = 0;
  let last = p.after ?? 0;
  for (const r of rows.slice(0, limit)) {
    const change = changeFromRow(r);
    const size = JSON.stringify(change).length;
    if (out.length > 0 && bytes + size > maxBytes) return { changes: out, next_after: last, more: true, resnapshot: false };
    bytes += size;
    out.push(change);
    last = Number(r["seq"]);
  }
  return { changes: out, next_after: last, more: rows.length > limit, resnapshot: false };
}

const SNAPSHOT_TABLE_ORDER = ["projects", "repositories", "project_repositories", "tasks", "library_links", "artifacts"];

/**
 * A page of current rows with their field clocks: the catalog (projects, repositories and their
 * project links) and the asked projects that this host keeps, plus tombstones. `vector` is this
 * host's vector when the page was read; a caller keeps the first page's.
 */
export interface SnapshotCursor {
  t: number;
  /** Source within table t: the table, its mirror (owned tables), then its tombstones. */
  s?: number;
  row: string;
}

/**
 * A page of current rows. R1 B1/M4: the cursor names (table, source, last row id sent from that
 * source), so a page break never skips rows of the next source or table, and tombstones are a paged
 * source of their own, sent for every table whatever page its rows span.
 */
function snapshot(db: QueryDb, raw: unknown): { rows: SnapshotRow[]; vector: Record<string, number>; next: SnapshotCursor | null; missing_projects: string[] } {
  const p = raw as { projects?: string[]; catalog?: boolean; after?: SnapshotCursor | null; max_bytes?: number; specs?: CaptureSpec[] };
  const host = hostRow(db);
  // A project this Mac subscribed to but holds incompletely (its own snapshot still waits) is
  // answered as missing, so nobody takes a partial copy for a complete one.
  const subs = new Set((db.all("SELECT project_id FROM sync_subscriptions WHERE needs_snapshot = 0") as { project_id: string }[]).map((r) => r.project_id));
  subs.add(ALL_PROJECT_ID);
  const asked = new Set(p.projects ?? []);
  const projects = [...asked].filter((id) => subs.has(id));
  const missing = [...asked].filter((id) => !subs.has(id));
  const specs = (p.specs ?? []).slice().sort((a, b) => order(a.table) - order(b.table));
  const maxBytes = p.max_bytes ?? 192 * 1024;
  const catalogOn = p.catalog === false ? 0 : 1;
  const projectsJson = JSON.stringify(projects);
  const rows: SnapshotRow[] = [];
  let bytes = 0;
  const vector = ownVector(db, host.host_id);
  const start = { t: p.after?.t ?? 0, s: p.after?.s ?? 0, row: p.after?.row ?? "" };
  // Adds a row unless the page is full; on a full page answers the cursor to resume at this row.
  const add = (row: SnapshotRow, t: number, s: number, previous: string): SnapshotCursor | null => {
    const size = JSON.stringify(row).length;
    if (rows.length > 0 && bytes + size > maxBytes) return { t, s, row: previous };
    bytes += size;
    rows.push(row);
    return null;
  };
  for (let t = start.t; t < specs.length; t += 1) {
    const spec = specs[t]!;
    const sources: (string | null)[] = spec.class === "owned" ? [spec.table, mirrorOf(spec), null] : [spec.table, null];
    for (let s = t === start.t ? start.s : 0; s < sources.length; s += 1) {
      const source = sources[s];
      let previous = t === start.t && s === start.s ? start.row : "";
      if (source === null) {
        // Tombstones of this table, paged by row id like the rows.
        for (const r of db.all(
          `SELECT * FROM sync_rows WHERE table_name = ? AND deleted_hlc IS NOT NULL AND row_id > ? AND (project_id IS NULL AND ? OR project_id IN (SELECT value FROM json_each(?))) ORDER BY row_id`,
          spec.table,
          previous,
          catalogOn,
          projectsJson,
        ) as Row[]) {
          const row: SnapshotRow = {
            table: spec.table, row_id: String(r["row_id"]), origin_host_id: String(r["origin_host_id"]), created_hlc: String(r["created_hlc"]),
            deleted_hlc: String(r["deleted_hlc"]), project_id: (r["project_id"] as string | null) ?? null, fields: {}, clocks: {},
          };
          const next = add(row, t, s, previous);
          if (next !== null) return { rows, vector, next, missing_projects: missing };
          previous = row.row_id;
        }
        continue;
      }
      const isMirror = source !== spec.table;
      const rowIdSql = isMirror ? "x.id" : spec.primaryKey.length === 1 ? `CAST(x.${spec.primaryKey[0]} AS TEXT)` : `json_array(${spec.primaryKey.map((k) => `x.${k}`).join(", ")})`;
      const projectSql = spec.projectSql === null || spec.projectSql === undefined ? "NULL" : `(${spec.projectSql.replace(/\bR\./g, "x.")})`;
      const list = db.all(
        `SELECT x.*, ${rowIdSql} AS _row_id, ${projectSql} AS _project FROM ${source} x
         WHERE ${rowIdSql} > ? AND ((${projectSql}) IS NULL AND ? OR (${projectSql}) IN (SELECT value FROM json_each(?)))
         ORDER BY _row_id`,
        previous,
        catalogOn,
        projectsJson,
      ) as Row[];
      for (const r of list) {
        const rowId = String(r["_row_id"]);
        const meta = db.get("SELECT origin_host_id, created_hlc FROM sync_rows WHERE table_name = ? AND row_id = ?", spec.table, rowId) as { origin_host_id: string; created_hlc: string } | undefined;
        const clocks = Object.fromEntries((db.all("SELECT field, hlc FROM sync_field_clocks WHERE table_name = ? AND row_id = ?", spec.table, rowId) as { field: string; hlc: string }[]).map((c) => [c.field, c.hlc]));
        const fields = Object.fromEntries(spec.fields.map((f) => [f, spec.table === "tasks" && f === "key" ? (r["canonical_key"] ?? r["key"]) : (r[f] ?? null)]));
        const origin = isMirror ? String(r["host_id"]) : spec.class === "owned" ? host.host_id : (meta?.origin_host_id ?? host.host_id);
        const row: SnapshotRow = {
          table: spec.table,
          row_id: rowId,
          origin_host_id: origin,
          created_hlc: meta?.created_hlc ?? baseHlc(Number(r["created_at"] ?? 0), host.host_id),
          deleted_hlc: null,
          project_id: (r["_project"] as string | null) ?? null,
          fields,
          clocks,
        };
        const next = add(row, t, s, previous);
        if (next !== null) return { rows, vector, next, missing_projects: missing };
        previous = rowId;
      }
    }
  }
  return { rows, vector, next: null, missing_projects: missing };
}

function order(table: string): number {
  const i = SNAPSHOT_TABLE_ORDER.indexOf(table);
  return i === -1 ? SNAPSHOT_TABLE_ORDER.length : i;
}

/** Projects and, per host, subscription and repositories by origin_url (section 9 catalog). */
function catalog(db: QueryDb): Record<string, unknown> {
  const host = hostRow(db);
  const subs = subscribed(db);
  const active = new Set(activePeers(db, host.host_id));
  const peers = (db.all("SELECT host_id, label, subscriptions_json, conflicts_json FROM sync_peers ORDER BY host_id") as Row[])
    .filter((peer) => active.has(String(peer["host_id"])));
  const projects = db.all("SELECT id, name, task_prefix, settings_scope, state, archived_at FROM projects WHERE state <> 'deleted' ORDER BY id") as Row[];
  const localRepos = db.all(
    "SELECT pr.project_id, r.id, r.origin_url, r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id",
  ) as Row[];
  const peerRepos = db.all(
    `SELECT ppr.host_id, ppr.project_id, r.id, r.origin_url, r.primary_path FROM peer_project_repositories ppr
     JOIN peer_repositories r ON r.host_id = ppr.host_id AND r.id = ppr.repository_id`,
  ) as Row[];
  return {
    host_id: host.host_id,
    projects: projects.map((p) => {
      const id = String(p["id"]);
      const origins = new Set<string>([...localRepos, ...peerRepos].filter((r) => r["project_id"] === id && r["origin_url"] !== null).map((r) => String(r["origin_url"])));
      const hostEntry = (hostId: string, label: string, subscribedHere: boolean, repos: Row[], conflicts: number | null) => ({
        host_id: hostId,
        label,
        subscribed: subscribedHere,
        installed: subscribedHere,
        repositories: [...origins].map((url) => {
          const found = repos.find((r) => r["project_id"] === id && r["origin_url"] === url);
          return { origin_url: url, present: found !== undefined, path: found?.["primary_path"] ?? null };
        }),
        unmatched_repositories: repos.filter((r) => r["project_id"] === id && r["origin_url"] === null).length,
        conflicts,
      });
      return {
        project_id: id,
        name: p["name"],
        task_prefix: p["task_prefix"],
        prefix: p["task_prefix"],
        settings_scope: p["settings_scope"],
        state: p["state"] ?? "active",
        archived_at: p["archived_at"] ?? null,
        origin_urls: [...origins].sort(),
        hosts: [
          hostEntry(host.host_id, host.label, subs.has(id), localRepos, null),
          ...peers.map((peer) => {
            const peerSubs = peer["subscriptions_json"] === null ? [] : (JSON.parse(String(peer["subscriptions_json"])) as string[]);
            const conflicts = peer["conflicts_json"] === null ? null : ((JSON.parse(String(peer["conflicts_json"])) as Record<string, number>)[id] ?? 0);
            return hostEntry(String(peer["host_id"]), String(peer["label"]), id === ALL_PROJECT_ID || peerSubs.includes(id), peerRepos.filter((r) => r["host_id"] === peer["host_id"]), conflicts);
          }),
        ],
      };
    }),
  };
}

const MIRRORS = new Set(["peer_agents", "peer_sessions", "peer_workspaces", "peer_repositories", "peer_project_repositories", "peer_attention", "peer_schedules", "peer_reports", "peer_usage_events", "peer_completions"]);

/**
 * Reader helper for L5's list unions: rows of one mirror, optionally by task or host. Each row
 * carries its `host_id`. Local recovery code never calls this.
 */
function mirror(db: QueryDb, raw: unknown): { rows: Row[] } {
  const p = raw as { table: string; task_ids?: string[]; host_id?: string; limit?: number };
  if (!MIRRORS.has(p.table)) throw new Error(`${p.table} is not a mirror table`);
  const where: string[] = [];
  const params: unknown[] = [];
  if (p.task_ids !== undefined) {
    where.push("task_id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(p.task_ids));
  }
  if (p.host_id !== undefined) {
    where.push("host_id = ?");
    params.push(p.host_id);
  }
  const rows = db.all(`SELECT * FROM ${p.table}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} LIMIT ?`, ...params, Math.min(p.limit ?? 1000, 5000)) as Row[];
  return { rows };
}

function repositoriesWithoutOrigin(db: QueryDb): { rows: { id: string; primary_path: string }[] } {
  return { rows: db.all("SELECT id, primary_path FROM repositories WHERE origin_url IS NULL LIMIT 200") as { id: string; primary_path: string }[] };
}

/** Repositories registered on this Mac, for the installer (M21 section 9). */
function localRepositories(db: QueryDb): { rows: { origin_url: string | null; path: string }[] } {
  return { rows: db.all("SELECT origin_url, primary_path AS path FROM repositories ORDER BY created_at, id") as { origin_url: string | null; path: string }[] };
}

/** Canonical dump of shared tables (convergence tests, M21-C1): synced fields only, canonical keys. */
function canonicalDump(db: QueryDb, raw: unknown): Record<string, Row[]> {
  const { specs } = raw as { specs: CaptureSpec[] };
  const out: Record<string, Row[]> = {};
  for (const spec of specs) {
    if (spec.class !== "shared") continue;
    const cols = spec.fields.map((f) => (spec.table === "tasks" && f === "key" ? "coalesce(canonical_key, key) AS key" : f));
    out[spec.table] = db.all(`SELECT ${[...spec.primaryKey, ...cols].join(", ")} FROM ${spec.table} ORDER BY ${spec.primaryKey.join(", ")}`) as Row[];
  }
  return out;
}

export const queries = {
  // R1 m6: the newest HLC this Mac logged, leaving out invalid parks (any text) and clock_ahead parks.
  "sync.max_hlc": (db: QueryDb) =>
    db.get(
      "SELECT max(hlc) AS hlc FROM sync_changes c WHERE NOT EXISTS (SELECT 1 FROM sync_pending p WHERE p.origin_host_id = c.origin_host_id AND p.origin_seq = c.origin_seq AND p.reason IN ('invalid', 'clock_ahead'))",
    ) as { hlc: string | null },
  "sync.key_work": (db: QueryDb) => ({ work: (db.get(KEY_WORK_SQL) as { work: number }).work === 1 }),
  "sync.head": (db: QueryDb) => db.get("SELECT coalesce(max(seq), 0) AS seq FROM sync_changes") as { seq: number },
  "sync.state": state,
  "sync.vector": (db: QueryDb) => ownVector(db, hostRow(db).host_id),
  "sync.changes": changes,
  "sync.snapshot": snapshot,
  "sync.catalog": catalog,
  "sync.mirror": mirror,
  "sync.cells": cells,
  "sync.repositories_without_origin": repositoriesWithoutOrigin,
  "sync.local_repositories": localRepositories,
  "sync.canonical_dump": canonicalDump,
  /**
   * Projects (and the catalog) with changes parked for a missing base row (R1 N7), or with a snapshot
   * row that came without a column it needs (L7 bug B: its sender has since learned to send it).
   */
  "sync.missing_bases": (db: QueryDb) => {
    const rows = db.all(
      `SELECT DISTINCT c.project_id FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq
        WHERE p.detail LIKE 'NOT NULL constraint failed%'
       UNION SELECT json_extract(row_json, '$.project_id') FROM sync_pending_rows WHERE reason <> 'invalid' AND detail LIKE 'NOT NULL constraint failed%'`,
    ) as { project_id: string | null }[];
    return { catalog: rows.some((r) => r.project_id === null), projects: rows.flatMap((r) => (r.project_id === null ? [] : [r.project_id])) };
  },
  "sync.peer_snapshot_done": (db: QueryDb, raw: unknown) => ({
    done: (db.get("SELECT snapshot_done FROM sync_peers WHERE host_id = ?", (raw as { host_id: string }).host_id) as { snapshot_done: number } | undefined)?.snapshot_done === 1,
  }),
  /** Reactions a crash left between commit and their run (R1 M1), oldest first. */
  "sync.reactions": (db: QueryDb) =>
    (db.all("SELECT id, applied, key_changes FROM sync_reactions ORDER BY id LIMIT 200") as { id: number; applied: string; key_changes: string }[]).map((r) => ({
      reaction_id: r.id,
      applied: JSON.parse(r.applied) as AppliedRow[],
      key_changes: JSON.parse(r.key_changes) as KeyChange[],
    })),
};

export { captureRowId };
