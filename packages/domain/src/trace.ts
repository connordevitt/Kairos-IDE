// M8 section 3.5: the B4 trace query suite. Every record resolves to exactly one task_id through
// a fixed path; M7 resources resolve to their project, and to a task only through provenance. Tables that arrive at later outline items (observations 1.6, usage_events 1.8,
// completions and attention 1.9, artifacts 2.2, landed with M7 at 3.8) are checked when present and listed when absent,
// so the same suite re-runs on the 1.11 gate database (M8-C3).
import type { DomainQueryDb } from "./tx.js";

export interface TraceFailure {
  id: string;
  reason: string;
}
export interface TraceClass {
  checked: number;
  failures: TraceFailure[];
}
export interface TraceReport {
  classes: Record<string, TraceClass>;
  /** Host-scoped attention traces to no task by design; each must have task_id IS NULL. */
  hostScoped: { count: number; withTaskId: number };
  /** Usage rows with run_id = null are benchmark fixture rows, not agent token records. */
  notAgentRecords: number;
  /** Shared primary checkouts: owned by no task; their assignments trace instead. */
  primaryWorkspaces: number;
  absentTables: string[];
  totalChecked: number;
  totalFailures: number;
}

const exists = (db: DomainQueryDb, table: string): boolean =>
  db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", table) !== undefined;

const columns = (db: DomainQueryDb, table: string): Set<string> =>
  new Set((db.all("SELECT name FROM pragma_table_info(?)", table) as { name: string }[]).map((c) => c.name));

function check(rows: { id: unknown; task_id: unknown; reason: unknown }[]): TraceClass {
  return {
    checked: rows.length,
    failures: rows.filter((r) => r.reason !== null).map((r) => ({ id: String(r.id), reason: String(r.reason) })),
  };
}

type Row = { id: unknown; task_id: unknown; reason: unknown };

/** The task a runtime_id belongs to: the session's current generation, or an earlier one's runtime.started event. */
const RUN_TASK = `coalesce(
  (SELECT s.task_id FROM sessions s WHERE s.runtime_id = u.run_id),
  (SELECT json_extract(e.payload_json, '$.task_id') FROM events e
     WHERE e.type = 'runtime.started' AND json_extract(e.payload_json, '$.runtime_id') = u.run_id LIMIT 1))`;

export function traceToTask(db: DomainQueryDb): TraceReport {
  const classes: Record<string, TraceClass> = {};
  const absentTables: string[] = [];

  classes["session"] = check(
    db.all(`
      SELECT s.id, s.task_id,
        CASE WHEN t.id IS NULL THEN 'task_id resolves to no task'
             WHEN a.id IS NULL THEN 'agent_id resolves to no agent'
             WHEN a.task_id <> s.task_id THEN 'the agent belongs to another task'
             ELSE NULL END AS reason
      FROM sessions s LEFT JOIN tasks t ON t.id = s.task_id LEFT JOIN agents a ON a.id = s.agent_id`) as Row[],
  );

  // A managed (linked) workspace records its task, and every assignment's agent is of that task.
  classes["workspace"] = check(
    db.all(`
      SELECT w.id, w.task_id,
        CASE WHEN w.task_id IS NULL THEN 'a linked workspace has no task_id'
             WHEN t.id IS NULL THEN 'task_id resolves to no task'
             WHEN EXISTS (SELECT 1 FROM workspace_assignments wa JOIN agents a ON a.id = wa.agent_id
                          WHERE wa.workspace_id = w.id AND a.task_id <> w.task_id) THEN 'an assigned agent belongs to another task'
             ELSE NULL END AS reason
      FROM workspaces w LEFT JOIN tasks t ON t.id = w.task_id WHERE w.kind <> 'primary'`) as Row[],
  );
  const primaryWorkspaces = (db.get("SELECT count(*) AS n FROM workspaces WHERE kind = 'primary'") as { n: number }).n;
  classes["primary_assignment"] = check(
    db.all(`
      SELECT wa.agent_id AS id, a.task_id,
        CASE WHEN t.id IS NULL THEN 'the assigned agent resolves to no task' ELSE NULL END AS reason
      FROM workspace_assignments wa JOIN workspaces w ON w.id = wa.workspace_id AND w.kind = 'primary'
      JOIN agents a ON a.id = wa.agent_id LEFT JOIN tasks t ON t.id = a.task_id`) as Row[],
  );

  if (exists(db, "artifacts") && columns(db, "artifacts").has("project_id")) {
    // KAI-115: since migration 0018 M7 resources belong to a project (the maintainer, 2026-12-02: tasks are
    // ephemeral, projects are not), so an artifact traces to its project, and to a task only through
    // its provenance. origin_task_id, when set, is a task of that project; a named workspace's task is
    // of that project too; a version supersedes only a version of the same project, module, and name.
    // A project-wide resource with no origin is project-scoped by design and reports task_id NULL.
    classes["artifact"] = check(
      db.all(`
        SELECT ar.id, ar.origin_task_id AS task_id,
          CASE WHEN NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = ar.project_id) THEN 'project_id resolves to no project'
               WHEN ar.origin_task_id IS NOT NULL AND ot.id IS NULL THEN 'origin_task_id resolves to no task'
               WHEN ot.project_id <> ar.project_id THEN 'the origin task belongs to another project'
               WHEN ar.workspace_id IS NOT NULL AND w.id IS NULL THEN 'workspace_id resolves to no workspace'
               WHEN w.task_id IS NOT NULL AND (SELECT t.project_id FROM tasks t WHERE t.id = w.task_id) IS NOT ar.project_id THEN 'the workspace belongs to another project'
               WHEN ar.supersedes IS NOT NULL AND NOT EXISTS (SELECT 1 FROM artifacts p WHERE p.id = ar.supersedes AND p.project_id = ar.project_id
                      AND p.module_id IS ar.module_id AND p.relative_path = ar.relative_path) THEN 'supersedes a version of another name'
               ELSE NULL END AS reason
        FROM artifacts ar LEFT JOIN tasks ot ON ot.id = ar.origin_task_id LEFT JOIN workspaces w ON w.id = ar.workspace_id`) as Row[],
    );
  } else if (exists(db, "artifacts") && columns(db, "artifacts").has("task_id")) {
    // KAI-115: M7's manifest names its task (migration 0016, M8 section 3.5 "or the M7 manifest's
    // task"). A named workspace must not belong to another task (a primary workspace has none), and
    // a version may supersede only a version of the same task.
    classes["artifact"] = check(
      db.all(`
        SELECT ar.id, ar.task_id,
          CASE WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = ar.task_id) THEN 'task_id resolves to no task'
               WHEN ar.workspace_id IS NOT NULL AND w.id IS NULL THEN 'workspace_id resolves to no workspace'
               WHEN w.task_id IS NOT NULL AND w.task_id <> ar.task_id THEN 'the workspace belongs to another task'
               WHEN ar.supersedes IS NOT NULL AND NOT EXISTS (SELECT 1 FROM artifacts p WHERE p.id = ar.supersedes AND p.task_id = ar.task_id) THEN 'supersedes a version of another task'
               ELSE NULL END AS reason
        FROM artifacts ar LEFT JOIN workspaces w ON w.id = ar.workspace_id`) as Row[],
    );
  } else if (exists(db, "artifacts") && columns(db, "artifacts").has("workspace_id")) {
    classes["artifact"] = check(
      db.all(`
        SELECT ar.id, w.task_id,
          CASE WHEN w.id IS NULL THEN 'workspace_id resolves to no workspace'
               WHEN w.task_id IS NULL OR NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = w.task_id) THEN 'the workspace traces to no task'
               ELSE NULL END AS reason
        FROM artifacts ar LEFT JOIN workspaces w ON w.id = ar.workspace_id`) as Row[],
    );
  } else {
    absentTables.push("artifacts");
  }

  let notAgentRecords = 0;
  if (exists(db, "usage_events")) {
    classes["token"] = check(
      db.all(`
        SELECT u.id || '@' || u.revision AS id, u.task_id,
          CASE WHEN u.task_id IS NULL THEN 'an agent token record has no task_id'
               WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = u.task_id) THEN 'task_id resolves to no task'
               WHEN ${RUN_TASK} IS NULL THEN 'run_id resolves to no runtime generation'
               WHEN ${RUN_TASK} <> u.task_id THEN 'run_id belongs to another task'
               ELSE NULL END AS reason
        FROM usage_events u WHERE u.run_id IS NOT NULL`) as Row[],
    );
    notAgentRecords = (db.get("SELECT count(*) AS n FROM usage_events WHERE run_id IS NULL") as { n: number }).n;
  } else {
    absentTables.push("usage_events");
  }

  for (const table of ["observations", "completions"]) {
    if (!exists(db, table)) {
      absentTables.push(table);
      continue;
    }
    // An observation (M5 0003) keeps its session in payload_json (M8 section 8.1, `observationRow`).
    // Its foreign keys already force agent_id -> agent -> task, so the session it reports from is
    // the only path that can disagree: it must exist and be of the agent's task.
    const sessionCheck =
      table === "observations"
        ? `WHEN json_extract(r.payload_json, '$.session_id') IS NULL THEN 'the observation names no session'
               WHEN NOT EXISTS (SELECT 1 FROM sessions s WHERE s.id = json_extract(r.payload_json, '$.session_id')) THEN 'session_id resolves to no session'
               WHEN (SELECT s.task_id FROM sessions s WHERE s.id = json_extract(r.payload_json, '$.session_id')) IS NOT a.task_id THEN 'session_id belongs to another task'`
        : columns(db, table).has("session_id")
          ? "WHEN r.session_id IS NOT NULL AND (SELECT s.task_id FROM sessions s WHERE s.id = r.session_id) IS NOT a.task_id THEN 'session_id belongs to another task'"
          : "";
    classes[table === "observations" ? "observation" : "completion"] = check(
      db.all(`
        SELECT r.id, a.task_id,
          CASE WHEN a.id IS NULL THEN 'agent_id resolves to no agent'
               WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id) THEN 'the agent resolves to no task'
               ${sessionCheck}
               ELSE NULL END AS reason
        FROM ${table} r LEFT JOIN agents a ON a.id = r.agent_id`) as Row[],
    );
  }

  let hostScoped = { count: 0, withTaskId: 0 };
  if (exists(db, "attention")) {
    classes["attention"] = check(
      db.all(`
        SELECT r.id, a.task_id,
          CASE WHEN a.id IS NULL THEN 'an agent-scoped record has no agent'
               WHEN NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = a.task_id) THEN 'the agent resolves to no task'
               WHEN r.task_id IS NOT NULL AND r.task_id <> a.task_id THEN 'task_id disagrees with the agent''s task'
               WHEN r.session_id IS NOT NULL AND (SELECT s.task_id FROM sessions s WHERE s.id = r.session_id) IS NOT a.task_id THEN 'session_id belongs to another task'
               ELSE NULL END AS reason
        FROM attention r LEFT JOIN agents a ON a.id = r.agent_id WHERE r.scope = 'agent'`) as Row[],
    );
    hostScoped = db.get(
      "SELECT count(*) AS count, coalesce(sum(task_id IS NOT NULL), 0) AS withTaskId FROM attention WHERE scope = 'host'",
    ) as { count: number; withTaskId: number };
  } else {
    absentTables.push("attention");
  }

  const totalChecked = Object.values(classes).reduce((n, c) => n + c.checked, 0);
  const totalFailures = Object.values(classes).reduce((n, c) => n + c.failures.length, 0);
  return { classes, hostScoped, notAgentRecords, primaryWorkspaces, absentTables, totalChecked, totalFailures };
}
