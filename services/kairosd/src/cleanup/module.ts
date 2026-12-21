// M9 sections 6.3 and 6.4's storage half (KAI-088 lane B; outline 5.1 pulled forward by the
// plan.md decision of 2026-11-26). The storage workers import it by URL beside the launch module
// (M5 section 5.1). Every function is synchronous SQL in one transaction; Git and files are
// kairosd's (cleanup/runtime.ts). Journal rules: M5 section 6.3; kinds: M5 section 6.5.
//
// Handlers (writer):
//   cleanup.intent     command, journaled: cleanup.execute (plan ID) + one workspace.cleanup per item, `intended`
//   cleanup.advance    apply: an operation's phase and step before an external call (rule 2)
//   cleanup.item_done  apply: a workspace.cleanup child ends `applied`; the workspace becomes `purged`
//                      (`trashed` for a cleanup journaled before KAI-317), and the `end_sessions`
//                      step runs in this same transaction
//   cleanup.restored   apply: KAI-317, a purged worktree is back at its path: the workspace is `ready`
//   cleanup.review     apply: one child to `review` (its parent still ends; M9 section 6.3)
//   cleanup.finish     apply: the parent's terminal transaction, with the receipt (rule 4)
//   purge.intent       apply: a workspace.purge operation for one trashed workspace, `intended`
//   purge.done         apply: workspace.purge ends `applied`; the workspace becomes `purged`
import { isLive } from "@kairos/domain";

type Args = Record<string, unknown>;

export class CleanupRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "CleanupRefusal";
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new CleanupRefusal(code, message, details);
};

interface CleanupTx {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
  run(sql: string, ...params: unknown[]): unknown;
  now(): number;
  readonly commandMeta: { command_id: string } | null;
  appendEvent(type: string, aggregate: { type: string; id: string }, payload: unknown, options?: { operation_id?: string }): number;
  openOperation(kind: string, resource_id: string, payload: unknown, options?: { parent_id?: string; task_id?: string; command_id?: string }): string;
  advanceOperation(id: string, phase: string, options?: { step?: string; payload_patch?: Record<string, unknown>; outcome?: unknown }): void;
  finishCommand(operation_id: string, result: unknown): void;
}

interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

interface OperationRow {
  id: string;
  kind: string;
  phase: string;
  resource_id: string;
  recovery_payload: string;
  step: string | null;
  parent_id: string | null;
  command_id: string | null;
  task_id: string | null;
  outcome_json: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}

interface SessionRow {
  id: string;
  state: string;
  ended: string | null;
  exit_json: string | null;
  agent_id: string;
  task_id: string;
}

const OPEN = ["intended", "applying", "compensating", "review"];
const opRow = (tx: Pick<CleanupTx, "get">, id: string) => tx.get("SELECT * FROM operations WHERE id = ?", id) as OperationRow | undefined;
const liveSession = (row: SessionRow): boolean => row.state === "created" || row.state === "starting" || isLive(row);

/**
 * `cleanup.intent`: the intent transaction (M5 section 6.3 rule 1). kairosd validated each item
 * against Git just before; this transaction re-checks what only the database knows (the
 * workspace is still `ready`, no session became live, no operation opened) and skips such an
 * item with its refusal code instead of failing the whole plan. Journaled: returns `pending`.
 */
function cleanupIntent(tx: CleanupTx, raw: unknown): unknown {
  const args = (raw ?? {}) as Args;
  const meta = tx.commandMeta;
  if (meta === null) throw new Error("cleanup.intent runs as a command");
  const planId = args["plan_id"];
  if (typeof planId !== "string" || planId === "") throw new Error("kairosd supplies plan_id");
  const items = (Array.isArray(args["items"]) ? args["items"] : []) as { workspace_id: string; payload: Record<string, unknown> }[];
  const skipped = [...((Array.isArray(args["skipped"]) ? args["skipped"] : []) as { workspace_id: string; code: string }[])];
  const taskId = typeof args["task_id"] === "string" && tx.get("SELECT 1 FROM tasks WHERE id = ?", args["task_id"]) !== undefined ? (args["task_id"] as string) : null;
  const parent = tx.openOperation("cleanup.execute", planId, { plan_id: planId, plan_hash: args["plan_hash"] ?? null, scope: args["scope"] ?? null, skipped: [] }, { command_id: meta.command_id, ...(taskId === null ? {} : { task_id: taskId }) });
  const children: { workspace_id: string; operation_id: string }[] = [];
  for (const item of items) {
    const ws = tx.get("SELECT id, state, kind, task_id FROM workspaces WHERE id = ?", item.workspace_id) as { id: string; state: string; kind: string; task_id: string | null } | undefined;
    if (ws === undefined || ws.kind !== "linked" || ws.state !== "ready") {
      skipped.push({ workspace_id: item.workspace_id, code: ws?.state === "missing" ? "R_MISSING" : "R_DRIFT" });
      continue;
    }
    const sessions = tx.all("SELECT id, state, ended, exit_json, agent_id, task_id FROM sessions WHERE workspace_id = ?", ws.id) as SessionRow[];
    if (sessions.some(liveSession)) {
      skipped.push({ workspace_id: ws.id, code: "R_LIVE_SESSION" });
      continue;
    }
    const assignment = tx.get("SELECT agent_id FROM workspace_assignments WHERE workspace_id = ?", ws.id) as { agent_id: string } | undefined;
    const openOp = tx.get("SELECT id FROM operations WHERE resource_id IN (?, ?) AND phase IN ('intended','applying','compensating','review')", ws.id, assignment?.agent_id ?? ws.id);
    if (openOp !== undefined) {
      skipped.push({ workspace_id: ws.id, code: "R_OPEN_OPERATION" });
      continue;
    }
    const child = tx.openOperation("workspace.cleanup", ws.id, { ...item.payload, workspace_id: ws.id, plan_id: planId }, { parent_id: parent, ...(ws.task_id === null ? {} : { task_id: ws.task_id }) });
    children.push({ workspace_id: ws.id, operation_id: child });
  }
  tx.run("UPDATE operations SET recovery_payload = json_patch(recovery_payload, ?), updated_at = ? WHERE id = ?", JSON.stringify({ skipped, children }), tx.now(), parent);
  return { operation_id: parent, children, skipped };
}

function cleanupAdvance(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; phase: string; step?: string; payload_patch?: Record<string, unknown>; parent_phase?: string };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (!OPEN.includes(op.phase)) refuse("E_INVALID_ARGUMENT", `operation ${op.id} is already ${op.phase}`);
  if (op.phase !== args.phase || args.phase === "applying") {
    tx.advanceOperation(op.id, args.phase, { ...(args.step !== undefined ? { step: args.step } : {}), ...(args.payload_patch !== undefined ? { payload_patch: args.payload_patch } : {}) });
  }
  if (args.parent_phase !== undefined && op.parent_id !== null) {
    const parent = opRow(tx, op.parent_id)!;
    if (parent.phase === "intended") tx.advanceOperation(parent.id, args.parent_phase, { step: op.kind });
  }
  return { phase: args.phase };
}

/**
 * A workspace.cleanup child ends `applied` (M9 section 6.3): the workspace becomes `trashed` with
 * its trash path, and `end_sessions` sets `ended = workspace_trashed` on each session of the
 * workspace that is not live and has no end recorded, with an event each (D4-M9-9, NEW-M9-3).
 */
function itemDone(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; outcome: Record<string, unknown> };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.kind !== "workspace.cleanup") throw new Error(`${op.kind} is not workspace.cleanup`);
  if (op.phase === "applied") return { already: true };
  const payload = JSON.parse(op.recovery_payload) as { trash_path?: string | null };
  // KAI-317: Kairos keeps nothing after a cleanup. Only one journaled earlier has a `.worktrees/.trash` path to purge.
  const trashPath = payload.trash_path ?? null;
  const to = trashPath === null ? "purged" : "trashed";
  const ws = tx.get("SELECT id, state, task_id FROM workspaces WHERE id = ?", op.resource_id) as { id: string; state: string; task_id: string | null };
  const sessions = tx.all("SELECT id, state, ended, exit_json, agent_id, task_id FROM sessions WHERE workspace_id = ?", ws.id) as SessionRow[];
  if (sessions.some(liveSession)) throw new Error("a session of a workspace being trashed became live; the intent transaction should have refused it");
  const now = tx.now();
  const ended: string[] = [];
  for (const session of sessions) {
    if (session.ended !== null) continue;
    tx.run("UPDATE sessions SET ended = 'workspace_trashed', revision = revision + 1, updated_at = ? WHERE id = ?", now, session.id);
    tx.appendEvent("session.ended", { type: "session", id: session.id }, { session_id: session.id, agent_id: session.agent_id, task_id: session.task_id, workspace_id: ws.id, ended: "workspace_trashed" }, { operation_id: op.id });
    ended.push(session.id);
  }
  tx.run("UPDATE workspaces SET state = ?, trash_path = ?, revision = revision + 1, updated_at = ? WHERE id = ?", to, trashPath, now, ws.id);
  tx.appendEvent("workspace.state_changed", { type: "workspace", id: ws.id }, { workspace_id: ws.id, from: ws.state, to, trash_path: trashPath, archive_ref: args.outcome["archive_ref"] ?? null }, { operation_id: op.id });
  tx.advanceOperation(op.id, "applied", { step: "end_sessions", outcome: { ...args.outcome, sessions_ended: ended } });
  return { workspace_id: ws.id, state: to, sessions_ended: ended };
}

/** One operation to `review`, with an event. Cleanup's parent is not moved: it ends once every child is terminal or in review. */
function opReview(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; reason: string; code?: string; observed?: unknown };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.phase === "review") return { phase: "review" };
  if (!OPEN.includes(op.phase)) return { phase: op.phase };
  tx.advanceOperation(op.id, "review", { outcome: { reason: args.reason, code: args.code ?? null, observed: args.observed ?? null } });
  tx.appendEvent("operation.review", { type: "workspace", id: op.resource_id }, { operation_id: op.id, kind: op.kind, reason: args.reason }, { operation_id: op.id });
  return { phase: "review" };
}

/** The parent's terminal transaction: `applied`, with the receipt the command's retries replay. */
function cleanupFinish(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; result: unknown };
  const parent = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (parent.kind !== "cleanup.execute") throw new Error(`${parent.kind} is not cleanup.execute`);
  if (!OPEN.includes(parent.phase)) return { already: parent.phase };
  const children = tx.all("SELECT id, phase FROM operations WHERE parent_id = ?", parent.id) as { id: string; phase: string }[];
  const unsettled = children.filter((c) => c.phase !== "review" && OPEN.includes(c.phase));
  if (unsettled.length > 0) throw new Error(`cleanup.execute ${parent.id} has unsettled children: ${unsettled.map((c) => c.id).join(", ")}`);
  if (parent.phase === "intended") tx.advanceOperation(parent.id, "applying", { step: "workspace.cleanup" });
  if (parent.phase === "review") tx.advanceOperation(parent.id, "resolved", { outcome: args.result });
  else tx.advanceOperation(parent.id, "applied", { outcome: args.result });
  tx.finishCommand(parent.id, args.result);
  tx.appendEvent("cleanup.finished", { type: "cleanup", id: parent.resource_id }, { operation_id: parent.id, plan_id: parent.resource_id, review: children.filter((c) => c.phase === "review").length }, { operation_id: parent.id });
  return { phase: "applied" };
}

/** `workspace.purge` intent for one trashed workspace (M9 section 6.4); S_OPERATION_OPEN if one is open. */
function purgeIntent(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { workspace_id: string; payload: Record<string, unknown> };
  const ws = tx.get("SELECT id, state, task_id FROM workspaces WHERE id = ?", args.workspace_id) as { id: string; state: string; task_id: string | null } | undefined;
  if (ws === undefined) return refuse("E_NOT_FOUND", "no such workspace");
  if (ws.state !== "trashed") return refuse("E_INVALID_ARGUMENT", `the workspace is ${ws.state}, not trashed`);
  const id = tx.openOperation("workspace.purge", ws.id, { ...args.payload, workspace_id: ws.id }, ws.task_id === null ? {} : { task_id: ws.task_id });
  return { operation_id: id };
}

function purgeDone(tx: CleanupTx, raw: unknown): unknown {
  const args = raw as { operation_id: string };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.kind !== "workspace.purge") throw new Error(`${op.kind} is not workspace.purge`);
  if (op.phase === "applied") return { already: true };
  const ws = tx.get("SELECT id, state FROM workspaces WHERE id = ?", op.resource_id) as { id: string; state: string };
  tx.run("UPDATE workspaces SET state = 'purged', revision = revision + 1, updated_at = ? WHERE id = ?", tx.now(), ws.id);
  tx.appendEvent("workspace.state_changed", { type: "workspace", id: ws.id }, { workspace_id: ws.id, from: ws.state, to: "purged" }, { operation_id: op.id });
  tx.advanceOperation(op.id, "applied", { step: "remove" });
  return { workspace_id: ws.id, state: "purged" };
}

/** KAI-317: the worktree of a task moved back to the queue is at its path again. Idempotent. */
function restored(tx: CleanupTx, raw: unknown): unknown {
  const { workspace_id } = raw as { workspace_id: string };
  const ws = (tx.get("SELECT id, state FROM workspaces WHERE id = ?", workspace_id) as { id: string; state: string } | undefined) ?? refuse("E_NOT_FOUND", "no such workspace");
  if (ws.state === "ready") return { already: true };
  if (ws.state !== "purged") refuse("E_INVALID_ARGUMENT", `the workspace is ${ws.state}, not purged`);
  tx.run("UPDATE workspaces SET state = 'ready', trash_path = NULL, revision = revision + 1, updated_at = ? WHERE id = ?", tx.now(), ws.id);
  tx.appendEvent("workspace.state_changed", { type: "workspace", id: ws.id }, { workspace_id: ws.id, from: ws.state, to: "ready" });
  return { workspace_id: ws.id, state: "ready" };
}

export const handlers: Record<string, (tx: CleanupTx, args: unknown) => unknown> = {
  "cleanup.intent": cleanupIntent,
  "cleanup.advance": cleanupAdvance,
  "cleanup.item_done": itemDone,
  "cleanup.review": opReview,
  "cleanup.finish": cleanupFinish,
  "cleanup.restored": restored,
  "purge.intent": purgeIntent,
  "purge.done": purgeDone,
};

// ---------------------------------------------------------------- reads (reader worker)

/** KAI-317: a task is finished, and its worktrees go, once it is resolved, cancelled or archived. */
const FINISHED = "(t.status IN ('resolved','cancelled') OR t.archived = 1)";

const WORKSPACE_COLUMNS = `w.id, w.repository_id, w.task_id, w.kind, w.immutable_path, w.branch, w.base_oid, w.state, w.trash_path, w.revision`;

/** Everything preview needs for one workspace row: its repository, agent, task key, sessions, open operation, and branch claims. */
function describe(db: QueryDb, ws: Record<string, unknown>): unknown {
  const repository = db.get("SELECT id, primary_path, common_dir, integration_ref FROM repositories WHERE id = ?", ws["repository_id"]) ?? null;
  const assignment = db.get("SELECT agent_id FROM workspace_assignments WHERE workspace_id = ?", ws["id"]) as { agent_id: string } | undefined;
  const task = ws["task_id"] === null ? null : (db.get("SELECT id, key, status FROM tasks WHERE id = ?", ws["task_id"]) ?? null);
  const sessions = db.all("SELECT id, state, ended, exit_json, agent_id, task_id FROM sessions WHERE workspace_id = ? ORDER BY id", ws["id"]);
  const open = db.get("SELECT id, kind, phase FROM operations WHERE resource_id IN (?, ?) AND phase IN ('intended','applying','compensating','review') LIMIT 1", ws["id"], assignment?.agent_id ?? ws["id"]) ?? null;
  const claims = ws["branch"] === null ? [] : db.all("SELECT id, task_id FROM workspaces WHERE branch = ? AND id <> ? AND state NOT IN ('purged','failed')", ws["branch"], ws["id"]);
  return { workspace: ws, repository, agent_id: assignment?.agent_id ?? null, task, sessions, open_operation: open, branch_claims: claims };
}

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  /**
   * Preview's scope (M9 section 7.3): a task's linked workspaces (never a folder an agent worked in, KAI-327), a repository's workspaces
   * (the primary included, so it is visibly refused), or named workspaces. Already-retired
   * (`trashed`, `purged`) and never-provisioned (`failed`) workspaces have nothing to clean.
   */
  "cleanup.scope": (db, raw) => {
    const p = (raw ?? {}) as { task_id?: string; repository_id?: string; workspace_ids?: string[] };
    let rows: Record<string, unknown>[];
    if (typeof p.task_id === "string") rows = db.all(`SELECT ${WORKSPACE_COLUMNS} FROM workspaces w WHERE w.task_id = ? AND w.kind <> 'folder' AND w.state NOT IN ('trashed','purged','failed') ORDER BY w.id`, p.task_id) as Record<string, unknown>[];
    else if (typeof p.repository_id === "string") rows = db.all(`SELECT ${WORKSPACE_COLUMNS} FROM workspaces w WHERE w.repository_id = ? AND w.state NOT IN ('trashed','purged','failed') ORDER BY w.id`, p.repository_id) as Record<string, unknown>[];
    else if (Array.isArray(p.workspace_ids)) rows = p.workspace_ids.map((id) => db.get(`SELECT ${WORKSPACE_COLUMNS} FROM workspaces w WHERE w.id = ? AND w.kind <> 'folder'`, id)).filter((r) => r !== undefined) as Record<string, unknown>[];
    else rows = [];
    const task = typeof p.task_id === "string" ? (db.get("SELECT id, key, status FROM tasks WHERE id = ?", p.task_id) ?? null) : null;
    const repository = typeof p.repository_id === "string" ? (db.get("SELECT id FROM repositories WHERE id = ?", p.repository_id) ?? null) : null;
    return { task, repository, items: rows.map((ws) => describe(db, ws)) };
  },
  /** One cleanup.execute operation with its children. */
  "cleanup.get": (db, raw) => {
    const { operation_id } = raw as { operation_id: string };
    const parent = db.get("SELECT * FROM operations WHERE id = ?", operation_id) ?? null;
    if (parent === null) return null;
    return { parent, children: db.all("SELECT * FROM operations WHERE parent_id = ? ORDER BY created_at, id", operation_id) };
  },
  "cleanup.workspace": (db, raw) => {
    const { workspace_id } = raw as { workspace_id: string };
    const ws = db.get(`SELECT ${WORKSPACE_COLUMNS} FROM workspaces w WHERE w.id = ?`, workspace_id);
    return ws === undefined ? null : describe(db, ws as Record<string, unknown>);
  },
  /** Open cleanup and purge operations, for startup recovery (M5 section 6.4). */
  "cleanup.open": (db) => ({
    executes: db.all("SELECT id FROM operations WHERE kind = 'cleanup.execute' AND phase IN ('intended','applying','compensating','review') ORDER BY created_at, id"),
    purges: db.all("SELECT * FROM operations WHERE kind = 'workspace.purge' AND phase IN ('intended','applying','compensating') ORDER BY created_at, id"),
  }),
  /** Workspaces a cleanup before KAI-317 left in `.worktrees/.trash`, with that cleanup. */
  "purge.candidates": (db) =>
    db.all(`SELECT ${WORKSPACE_COLUMNS}, r.primary_path, r.common_dir, o.id AS cleanup_operation_id, o.outcome_json AS cleanup_outcome
      FROM workspaces w JOIN repositories r ON r.id = w.repository_id
      JOIN operations o ON o.resource_id = w.id AND o.kind = 'workspace.cleanup' AND o.phase = 'applied'
      WHERE w.state = 'trashed' AND w.trash_path IS NOT NULL AND NOT EXISTS (SELECT 1 FROM operations p WHERE p.resource_id = w.id AND p.phase IN ('intended','applying','compensating','review'))
      ORDER BY o.finished_at, w.id`),
  /** Finished tasks that still have ready linked workspaces: cleanup the trigger missed (a crash, or a live session then). */
  "cleanup.closed_tasks": (db) =>
    db.all(`SELECT DISTINCT t.id AS task_id, t.status FROM tasks t JOIN workspaces w ON w.task_id = t.id
      WHERE ${FINISHED} AND w.kind = 'linked' AND w.state = 'ready' ORDER BY t.id`),
  /** KAI-317: finished tasks (or the named one, if finished), the repositories here, and every path a row names. */
  "cleanup.finished_tasks": (db, raw) => {
    const id = ((raw ?? {}) as { task_id?: string }).task_id ?? null;
    const tasks = db.all(`SELECT t.id AS task_id, t.key,
        EXISTS (SELECT 1 FROM sessions s WHERE s.task_id = t.id AND s.ended IS NULL AND s.exit_json IS NULL AND s.state NOT IN ('sleeping','cancelled')) AS live
      FROM tasks t WHERE ${FINISHED} AND (? IS NULL OR t.id = ?) ORDER BY t.id`, id, id);
    return {
      tasks,
      repositories: db.all("SELECT id, primary_path, common_dir, integration_ref FROM repositories ORDER BY id"),
      paths: (db.all("SELECT immutable_path, trash_path FROM workspaces WHERE state <> 'purged'") as { immutable_path: string; trash_path: string | null }[]).flatMap((w) => (w.trash_path === null ? [w.immutable_path] : [w.immutable_path, w.trash_path])),
    };
  },
  /** KAI-317: an open task's purged workspaces whose last cleanup ran because the task finished and kept work to restore. */
  "cleanup.restorable": (db, raw) =>
    db.all(`SELECT w.id AS workspace_id, o.recovery_payload AS payload, o.outcome_json AS outcome
      FROM tasks t JOIN workspaces w ON w.task_id = t.id
      JOIN operations o ON o.id = (SELECT id FROM operations WHERE resource_id = w.id AND kind = 'workspace.cleanup' AND phase = 'applied' ORDER BY finished_at DESC, id DESC LIMIT 1)
      WHERE t.id = ? AND NOT ${FINISHED} AND w.state = 'purged' AND json_extract(o.recovery_payload, '$.restore_on_reopen') = 1 ORDER BY w.id`, (raw as { task_id: string }).task_id),
  /** KAI-159 D2: sessions whose recordings retention trims: one task's, or every resolved or cancelled task's. */
  "recordings.closed_sessions": (db, raw) => {
    const p = (raw ?? {}) as { task_id?: string };
    const rows = typeof p.task_id === "string"
      ? db.all("SELECT s.id FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE t.id = ? AND t.status IN ('resolved','cancelled') ORDER BY s.id", p.task_id)
      : db.all("SELECT s.id FROM sessions s JOIN tasks t ON t.id = s.task_id WHERE t.status IN ('resolved','cancelled') ORDER BY s.id");
    return (rows as { id: string }[]).map((r) => r.id);
  },
  "cleanup.task": (db, raw) => db.get("SELECT id, key, status, revision FROM tasks WHERE id = ?", (raw as { task_id: string }).task_id) ?? null,
};
