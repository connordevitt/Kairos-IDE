// M21 section 5.1 (KAI-193 lane L1): change capture for multi-host sync.
//
// Capture is TEMP triggers on the writer's own connection, generated from the sync registry's
// plain-data specs. Main-schema triggers cannot call application functions while
// trusted_schema is OFF (M5 setting), and cannot read TEMP tables; TEMP triggers can do both,
// and only the writer connection writes kairos.db, so every write path (M8 handlers, FQ import,
// migrations after 0024) is captured inside its own transaction.
//
// The HLC, the host id and the on/off flag come from SQL functions bound to one SyncCapture per
// connection. Apply turns capture off (`suppress`) so changes from a peer are not logged again.
import type Database from "better-sqlite3";
import { uuidv7 } from "./ids.js";

/** Plain-data capture spec (no functions: it crosses the worker boundary). */
export interface CaptureSpec {
  table: string;
  class: "shared" | "owned";
  primaryKey: string[];
  /** Synced columns, excluding the primary key columns. */
  fields: string[];
  /** SQL over row alias R giving the row's project id, or null (catalog rows). */
  projectSql?: string | null;
  /** Per field, an SQL expression over R that gives the synced value (default `R.<field>`). */
  fieldSql?: Record<string, string>;
  /** A row inserted on this host subscribes this host to the project it names (the projects table). */
  subscribes?: boolean;
}

export const HLC_SKEW_LIMIT_MS = 5 * 60_000;
const HLC = /^(\d{13})-(\d{6})-(.+)$/;

export function formatHlc(ms: number, counter: number, hostId: string): string {
  return `${String(ms).padStart(13, "0")}-${String(counter).padStart(6, "0")}-${hostId}`;
}

export function parseHlc(hlc: string): { ms: number; counter: number; hostId: string } | null {
  const match = HLC.exec(hlc);
  return match ? { ms: Number(match[1]), counter: Number(match[2]), hostId: match[3]! } : null;
}

/** The lowest HLC a host can give: used as the clock of rows that predate 0024. */
export function baseHlc(ms: number, hostId: string): string {
  return formatHlc(Math.max(0, Math.floor(ms)), 0, hostId);
}

const ident = (name: string): string => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`sync capture: bad identifier ${name}`);
  return name;
};
const lit = (text: string): string => `'${text.replaceAll("'", "''")}'`;

export interface SyncCaptureOptions {
  now?: () => number;
  /** Label for a new host row (os.hostname() in kairosd). */
  label?: string;
}

export class SyncCapture {
  readonly db: Database.Database;
  readonly #now: () => number;
  #hostId: string | null = null;
  #lastMs = 0;
  #counter = 0;
  #last = "";
  #suppressed = 0;
  #renaming = 0;
  #schemaVersion = 0;
  #specs: CaptureSpec[] = [];
  #maxSkewMs = 0;
  #label: string;

  constructor(db: Database.Database, options: SyncCaptureOptions = {}) {
    this.db = db;
    this.#now = options.now ?? Date.now;
    this.#label = options.label ?? (process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "PC" : "computer");
    db.function("kairos_sync_on", { deterministic: false }, () => (this.#hostId !== null && this.#suppressed === 0 ? 1 : 0));
    db.function("kairos_sync_host", { deterministic: false }, () => this.#hostId);
    db.function("kairos_sync_tick", { deterministic: false }, () => this.tick());
    db.function("kairos_sync_last", { deterministic: false }, () => this.#last);
    db.function("kairos_sync_schema", { deterministic: false }, () => this.#schemaVersion);
    db.function("kairos_sync_now", { deterministic: false }, () => this.#now());
    db.function("kairos_sync_renaming", { deterministic: false }, () => (this.#renaming > 0 ? 1 : 0));
  }

  now(): number {
    return this.#now();
  }

  get hostId(): string {
    if (this.#hostId === null) throw new Error("sync capture is not ready (migration 0024 not applied)");
    return this.#hostId;
  }

  get ready(): boolean {
    return this.#hostId !== null;
  }

  get schemaVersion(): number {
    return this.#schemaVersion;
  }

  get specs(): readonly CaptureSpec[] {
    return this.#specs;
  }

  /** The largest amount a remote HLC ran ahead of local time (ms), since this process started. */
  get maxSkewMs(): number {
    return this.#maxSkewMs;
  }

  /** Next HLC for a local change: strictly increasing on this host. */
  tick(): string {
    const now = this.#now();
    if (now > this.#lastMs) {
      this.#lastMs = now;
      this.#counter = 0;
    } else {
      this.#counter += 1;
    }
    this.#last = formatHlc(this.#lastMs, this.#counter, this.hostId);
    return this.#last;
  }

  /** Receive rule: advance past a remote HLC, but never past local time plus 5 minutes. Returns its skew. */
  observe(hlc: string): number {
    const remote = parseHlc(hlc);
    if (remote === null) return 0;
    const now = this.#now();
    const skew = remote.ms - now;
    if (skew > this.#maxSkewMs) this.#maxSkewMs = skew;
    const cap = now + HLC_SKEW_LIMIT_MS;
    const ms = Math.min(remote.ms, cap);
    if (ms > this.#lastMs) {
      this.#lastMs = ms;
      this.#counter = remote.ms <= cap ? remote.counter : 0;
    } else if (ms === this.#lastMs && remote.ms <= cap) {
      this.#counter = Math.max(this.#counter, remote.counter);
    }
    return skew;
  }

  /** Runs `fn` with capture off (apply from a peer, local-only drops). Nests. */
  suppress<T>(fn: () => T): T {
    this.#suppressed += 1;
    try {
      return fn();
    } finally {
      this.#suppressed -= 1;
    }
  }

  /** Runs `fn` with capture on even inside `suppress` (a collision rename during apply). */
  capture<T>(fn: () => T): T {
    const saved = this.#suppressed;
    this.#suppressed = 0;
    try {
      return fn();
    } finally {
      this.#suppressed = saved;
    }
  }

  /**
   * Runs `fn` in the section 5.3 key context: only inside it may an UPDATE change `tasks.key`
   * (the temp trigger sync_cap_tasks_key_guard aborts any other). Nests.
   */
  renaming<T>(fn: () => T): T {
    this.#renaming += 1;
    try {
      return fn();
    } finally {
      this.#renaming -= 1;
    }
  }

  #hasTable(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  #columns(table: string): Set<string> {
    return new Set((this.db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as { name: string }[]).map((c) => c.name));
  }

  /**
   * After migrations (and after each one past 0024): read or create the host row, restore the
   * clock from the log, and (re)install the TEMP triggers. Returns false before 0024.
   */
  install(specs: readonly CaptureSpec[], schemaVersion: number, options: { strict?: boolean } = {}): boolean {
    const strict = options.strict ?? true;
    this.#schemaVersion = schemaVersion;
    this.#specs = [...specs];
    if (!this.#hasTable("sync_host")) return false;
    let row = this.db.prepare("SELECT host_id FROM sync_host WHERE id = 1").get() as { host_id: string } | undefined;
    if (row === undefined) {
      const now = this.#now();
      this.db.prepare("INSERT INTO sync_host (id, host_id, label, created_at) VALUES (1, ?, ?, ?)").run(uuidv7(now), this.#label, now);
      row = this.db.prepare("SELECT host_id FROM sync_host WHERE id = 1").get() as { host_id: string };
    }
    this.#hostId = row.host_id;
    // R1 M5: this host's own last HLC restores as is (it was capped when made); remote HLCs restore
    // through observe(), so the same "local time + 5 min" cap holds after a restart.
    const own = this.db.prepare("SELECT max(hlc) AS hlc FROM sync_changes WHERE origin_host_id = ?").get(this.#hostId) as { hlc: string | null };
    const parsedOwn = own.hlc === null ? null : parseHlc(own.hlc);
    if (parsedOwn !== null && (parsedOwn.ms > this.#lastMs || (parsedOwn.ms === this.#lastMs && parsedOwn.counter > this.#counter))) {
      this.#lastMs = parsedOwn.ms;
      this.#counter = parsedOwn.counter;
    }
    const last = this.db.prepare("SELECT max(hlc) AS hlc FROM sync_changes").get() as { hlc: string | null };
    const clocks = this.db.prepare("SELECT max(hlc) AS hlc FROM sync_field_clocks").get() as { hlc: string | null };
    const skew = this.#maxSkewMs; // restoring is not a new observation of a peer's clock
    for (const hlc of [last.hlc, clocks.hlc]) if (hlc !== null) this.observe(hlc);
    this.#maxSkewMs = skew;
    for (const { name } of this.db.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND name LIKE 'sync_cap_%'").all() as { name: string }[]) {
      this.db.exec(`DROP TRIGGER temp.${ident(name)}`);
    }
    for (const spec of this.#specs) {
      if (!this.#hasTable(spec.table)) continue;
      const columns = this.#columns(spec.table);
      const missing = [...spec.primaryKey, ...spec.fields].filter((c) => !columns.has(c) && spec.fieldSql?.[c] === undefined);
      if (missing.length > 0) {
        // R1 N6: between migrations a registry column may belong to a later migration. Skip the
        // table until the final install (strict), which still refuses a column nothing adds.
        if (!strict) continue;
        throw new Error(`sync capture: ${spec.table} has no column ${missing.join(", ")}`);
      }
      for (const sql of triggerSql(spec)) this.db.exec(sql);
    }
    // M21 section 5.3 (orchestrator decision, KAI-156 precedent): a task's key changes only through
    // the sync rename path, which runs in renaming(). The main-schema trigger cannot read this flag
    // (trusted_schema=OFF), so this writer-connection guard is the context gate; the main trigger
    // still demands key_epoch + 1 on every key change.
    if (this.#hasTable("tasks") && this.#columns("tasks").has("key_epoch")) {
      this.db.exec(`CREATE TEMP TRIGGER sync_cap_tasks_key_guard BEFORE UPDATE OF key ON main.tasks
        WHEN NEW.key IS NOT OLD.key AND kairos_sync_renaming() = 0
        BEGIN SELECT RAISE(ABORT, 'a task key changes only through the sync rename (M21 section 5.3)'); END`);
    }
    return true;
  }
}

const rowIdSql = (spec: CaptureSpec, alias: string): string =>
  spec.primaryKey.length === 1 ? `CAST(${alias}.${ident(spec.primaryKey[0]!)} AS TEXT)` : `json_array(${spec.primaryKey.map((k) => `${alias}.${ident(k)}`).join(", ")})`;

const fieldExpr = (spec: CaptureSpec, field: string, alias: string): string =>
  (spec.fieldSql?.[field] ?? `R.${ident(field)}`).replace(/\bR\./g, `${alias}.`);

const projectExpr = (spec: CaptureSpec, alias: string): string =>
  spec.projectSql === undefined || spec.projectSql === null ? "NULL" : `(${spec.projectSql.replace(/\bR\./g, `${alias}.`)})`;

/** Row id for a captured row, as the triggers write it (single key: the text value; composite: a JSON array). */
export function captureRowId(spec: Pick<CaptureSpec, "primaryKey">, row: Record<string, unknown>): string {
  return spec.primaryKey.length === 1 ? String(row[spec.primaryKey[0]!]) : JSON.stringify(spec.primaryKey.map((k) => row[k] ?? null));
}

const NEXT_SEQ = `(SELECT max(coalesce((SELECT max(origin_seq) FROM main.sync_changes WHERE origin_host_id = kairos_sync_host()), 0),
  coalesce((SELECT origin_seq FROM main.sync_log_floor WHERE origin_host_id = kairos_sync_host()), 0)) + 1)`;

function logInsert(spec: CaptureSpec, alias: string, op: "upsert" | "delete", fieldsJson: string): string {
  return `INSERT INTO main.sync_changes (origin_host_id, origin_seq, hlc, table_name, row_id, op, fields_json, project_id, schema_version, received_at)
    VALUES (kairos_sync_host(), ${NEXT_SEQ}, kairos_sync_tick(), ${lit(spec.table)}, ${rowIdSql(spec, alias)}, '${op}', ${fieldsJson},
      ${projectExpr(spec, alias)}, kairos_sync_schema(), kairos_sync_now());`;
}

// Every insert in a trigger body uses an UPSERT clause, never INSERT OR REPLACE / OR IGNORE:
// SQLite applies the OUTER statement's conflict policy to a trigger body's OR clauses, so an outer
// UPSERT (default ABORT) or INSERT OR IGNORE would change them (a failed or skipped clock write).
// An ON CONFLICT ... DO clause is part of the statement and is not overridden (sync-capture.test.mjs).
function clocksFromLast(spec: CaptureSpec, alias: string): string {
  return `INSERT INTO main.sync_field_clocks (table_name, row_id, field, hlc)
    SELECT ${lit(spec.table)}, ${rowIdSql(spec, alias)}, j.key, kairos_sync_last()
    FROM json_each((SELECT fields_json FROM main.sync_changes WHERE seq = last_insert_rowid())) AS j WHERE true
    ON CONFLICT (table_name, row_id, field) DO UPDATE SET hlc = excluded.hlc;`;
}

function triggerSql(spec: CaptureSpec): string[] {
  const t = ident(spec.table);
  const all = (alias: string): string => `json_object(${spec.fields.map((f) => `${lit(f)}, ${fieldExpr(spec, f, alias)}`).join(", ")})`;
  const changed = spec.fields.map((f) => `${fieldExpr(spec, f, "NEW")} IS NOT ${fieldExpr(spec, f, "OLD")}`);
  const changedJson = `(SELECT json_group_object(k, v) FROM (${spec.fields
    .map((f) => `SELECT ${lit(f)} AS k, ${fieldExpr(spec, f, "NEW")} AS v WHERE ${fieldExpr(spec, f, "NEW")} IS NOT ${fieldExpr(spec, f, "OLD")}`)
    .join(" UNION ALL ")}))`;
  return [
    `CREATE TEMP TRIGGER sync_cap_${t}_insert AFTER INSERT ON main.${t} WHEN kairos_sync_on() BEGIN
      ${logInsert(spec, "NEW", "upsert", spec.fields.length === 0 ? "'{}'" : all("NEW"))}
      ${clocksFromLast(spec, "NEW")}
      INSERT INTO main.sync_rows (table_name, row_id, origin_host_id, created_hlc, project_id)
        VALUES (${lit(spec.table)}, ${rowIdSql(spec, "NEW")}, kairos_sync_host(), kairos_sync_last(), ${projectExpr(spec, "NEW")})
        ON CONFLICT (table_name, row_id) DO NOTHING;
      ${spec.subscribes === true ? `INSERT INTO main.sync_subscriptions (project_id, subscribed_at) VALUES (${rowIdSql(spec, "NEW")}, kairos_sync_now()) ON CONFLICT (project_id) DO NOTHING;` : ""}
    END;`,
    ...(spec.fields.length === 0
      ? []
      : [
          `CREATE TEMP TRIGGER sync_cap_${t}_update AFTER UPDATE ON main.${t} WHEN kairos_sync_on() AND (${changed.join(" OR ")}) BEGIN
      ${logInsert(spec, "NEW", "upsert", changedJson)}
      ${clocksFromLast(spec, "NEW")}
    END;`,
        ]),
    `CREATE TEMP TRIGGER sync_cap_${t}_delete AFTER DELETE ON main.${t} WHEN kairos_sync_on() BEGIN
      ${logInsert(spec, "OLD", "delete", "'{}'")}
      INSERT INTO main.sync_rows (table_name, row_id, origin_host_id, created_hlc, deleted_hlc, project_id)
        VALUES (${lit(spec.table)}, ${rowIdSql(spec, "OLD")}, kairos_sync_host(), kairos_sync_last(), kairos_sync_last(), ${projectExpr(spec, "OLD")})
        ON CONFLICT (table_name, row_id) DO UPDATE SET deleted_hlc = excluded.deleted_hlc;
    END;`,
  ];
}
