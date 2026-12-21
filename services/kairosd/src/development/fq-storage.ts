// KAI-110 lane 5: storage handler module for the Focus Queue import (master plan C2). It runs
// inside the storage writer and reader workers, so it imports nothing from kairosd.
//
// - `development.import_fq` is the import's one database command (C2 "fenced"): in a single writer
//   transaction it creates the project when needed (domain `createProject`, with the id kairosd
//   minted so the files could be written first), adds its repository, stores the task prefix when
//   this build has `projects.task_prefix`, creates and updates the tasks through the domain's
//   ordinary `createTask` and `updateTask`, appends `development.updated`, and commits the receipt.
//   A task that changed since kairosd planned refuses the whole transaction (E_REVISION_CONFLICT or
//   the key rule), so nothing half-applies.
// - `development.fq_tasks` reads the tasks holding the imported keys (any project) and every task
//   of the target project, with each task's agent count.
// - `development.fq_projects_by_repository` finds the Kairos projects of a repository on this machine.
import { addProjectRepository, createProject, createTask, updateTask, type DomainTx } from "@kairos/domain";

export const FQ_IMPORT_HANDLER_MODULE = new URL("./fq-storage.js", import.meta.url).href;
export const FQ_IMPORT_COMMAND = "development.import_fq";
export const FQ_TASKS_QUERY = "development.fq_tasks";
export const FQ_PROJECTS_BY_REPOSITORY_QUERY = "development.fq_projects_by_repository";

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

export interface ImportTaskCreate { key: string; title: string; summary: string; status: string; priority: string }
export interface ImportTaskUpdate { task_id: string; key: string; revision: number; changes: Partial<Record<"title" | "summary" | "status" | "priority", string>> }
export interface ImportCommandArgs {
  project_id: string;
  /** Present when the import creates the project. */
  create: { name: string } | null;
  /** The validated repository row (kairosd ran the Git checks), when one is added. */
  repository: { machine_id: string; common_dir: string; primary_path: string; integration_ref: string; origin_url?: string | null } | null;
  /** Stored on a project this import creates, when the build has `projects.task_prefix`. */
  task_prefix: string | null;
  creates: ImportTaskCreate[];
  updates: ImportTaskUpdate[];
  event: { project_id: string; enabled: boolean; phase: string } | null;
  /** The answer, without the parts this transaction decides. */
  result: Record<string, unknown>;
}

class RevisionConflict extends Error {
  readonly code = "E_REVISION_CONFLICT";
  readonly details: Record<string, unknown>;
  constructor(details: Record<string, unknown>) {
    super(`task ${String(details["key"])} changed since the import read it; run the import again`);
    this.details = details;
  }
}

/** The transaction as `updateTask` needs it for one task: its expected revision is the one kairosd read. */
function withExpectedRevision(tx: DomainTx, revision: number, key: string): DomainTx {
  const meta = tx.commandMeta === null ? null : { ...tx.commandMeta, expected_revision: revision };
  return {
    now: () => tx.now(),
    newId: () => tx.newId(),
    commandMeta: meta,
    run: (sql, ...params) => tx.run(sql, ...params),
    get: (sql, ...params) => tx.get(sql, ...params),
    all: (sql, ...params) => tx.all(sql, ...params),
    appendEvent: (type, aggregate, payload, options) => tx.appendEvent(type, aggregate, payload, options),
    expectRevision(table, id) {
      const row = tx.get(`SELECT revision FROM ${table === "tasks" ? "tasks" : "projects"} WHERE id = ?`, id) as { revision: number } | undefined;
      if (row === undefined || row.revision !== revision) throw new RevisionConflict({ key, task_id: id, revision: row?.revision ?? null, expected_revision: revision });
      return row.revision;
    },
  };
}

/** `createProject` with the id kairosd minted (its files were written under that id first). */
function withMintedId(tx: DomainTx, id: string): DomainTx {
  let minted = false;
  return {
    now: () => tx.now(),
    newId: () => {
      if (minted) return tx.newId();
      minted = true;
      return id;
    },
    commandMeta: tx.commandMeta,
    run: (sql, ...params) => tx.run(sql, ...params),
    get: (sql, ...params) => tx.get(sql, ...params),
    all: (sql, ...params) => tx.all(sql, ...params),
    appendEvent: (type, aggregate, payload, options) => tx.appendEvent(type, aggregate, payload, options),
    expectRevision: (table, rowId) => tx.expectRevision(table, rowId),
  };
}

const hasTaskPrefixColumn = (tx: Pick<DomainTx, "all">): boolean =>
  (tx.all("PRAGMA table_info(projects)") as { name: string }[]).some((c) => c.name === "task_prefix");

export const handlers = {
  [FQ_IMPORT_COMMAND](tx: DomainTx, args: ImportCommandArgs): unknown {
    const notes: string[] = [];
    let projectCreated = false;
    if (args.create !== null) {
      if (tx.get("SELECT 1 FROM projects WHERE id = ?", args.project_id) === undefined) {
        createProject(withMintedId(tx, args.project_id), { name: args.create.name });
        projectCreated = true;
        if (args.task_prefix !== null) {
          if (!hasTaskPrefixColumn(tx)) notes.push(`task prefix ${args.task_prefix} not stored: this Kairos build has no project task prefix yet`);
          // Migration 0013's CHECK: 2 to 5 uppercase ASCII letters.
          else if (!/^[A-Z]{2,5}$/.test(args.task_prefix)) notes.push(`task prefix ${args.task_prefix} not stored: Kairos prefixes are 2 to 5 uppercase letters`);
          else if (tx.get("SELECT 1 FROM projects WHERE task_prefix = ? AND id <> ?", args.task_prefix, args.project_id) !== undefined) {
            notes.push(`task prefix ${args.task_prefix} not stored: another Kairos project uses it`);
          } else {
            tx.run("UPDATE projects SET task_prefix = ? WHERE id = ?", args.task_prefix, args.project_id);
          }
        }
      }
    }
    if (args.repository !== null) addProjectRepository(tx, { project_id: args.project_id, repository: args.repository });
    for (const task of args.creates) {
      const view = createTask(tx, { project_id: args.project_id, title: task.title, key: task.key, summary: task.summary, priority: task.priority });
      if (task.status !== view.status) {
        updateTask(withExpectedRevision(tx, view.revision, task.key), { task_id: view.task_id, status: task.status });
      }
    }
    for (const task of args.updates) {
      updateTask(withExpectedRevision(tx, task.revision, task.key), { task_id: task.task_id, ...task.changes });
    }
    if (args.event !== null) tx.appendEvent("development.updated", { type: "project", id: args.event.project_id }, args.event);
    return { ...args.result, project_created: projectCreated, notes: [...((args.result["notes"] as string[] | undefined) ?? []), ...notes] };
  },
};

export const queries = {
  [FQ_TASKS_QUERY](db: QueryDb, raw: unknown): unknown[] {
    const q = raw as { keys: string[]; project_id: string | null };
    // Before 0029 (a store migrated part way) there are no former keys.
    const aliases = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_key_aliases'") !== undefined;
    const listed = aliases ? "(SELECT json_group_array(a.key) FROM task_key_aliases a WHERE a.task_id = t.id)" : "NULL";
    const matched = aliases ? "OR t.id IN (SELECT a.task_id FROM task_key_aliases a WHERE upper(a.key) IN (SELECT value FROM json_each(?)))" : "OR ? IS NULL";
    return db.all(
      // KAI-156 lane F: a Focus Queue key may be a task's former key (task_key_aliases); each row
      // lists its former keys, so the import plan finds the task under either.
      `SELECT t.id, t.project_id, t.key, t.title, t.summary, t.status, t.priority, t.revision,
              (SELECT COUNT(*) FROM agents a WHERE a.task_id = t.id) AS agents,
              ${listed} AS aliases_json
         FROM tasks t
        WHERE upper(t.key) IN (SELECT value FROM json_each(?)) OR t.project_id = ?
           ${matched}
        ORDER BY t.key`,
      JSON.stringify(q.keys.map((k) => k.toUpperCase())), q.project_id, JSON.stringify(q.keys.map((k) => k.toUpperCase())),
    ).map((row) => {
      const { aliases_json: raw, ...rest } = row as Record<string, unknown> & { aliases_json: string | null };
      return { ...rest, aliases: raw === null ? [] : (JSON.parse(raw) as string[]) };
    });
  },
  [FQ_PROJECTS_BY_REPOSITORY_QUERY](db: QueryDb, raw: unknown): unknown[] {
    const q = raw as { primary_path: string; machine_id: string | null };
    return db.all(
      `SELECT DISTINCT p.id, p.name FROM projects p
         JOIN project_repositories pr ON pr.project_id = p.id
         JOIN repositories r ON r.id = pr.repository_id
        WHERE r.primary_path = ? AND (? IS NULL OR r.machine_id = ?)
        ORDER BY p.id`,
      q.primary_path, q.machine_id, q.machine_id,
    );
  },
};
