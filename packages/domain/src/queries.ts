// M8 section 4 reads, registered on the storage reader worker (M5 section 5.2 `query`).
// Paged lists return rows in ascending ID order, and the next page starts strictly after the
// last ID returned (M4 section 6.2), so a concurrent insert never repeats a row.
import { isId } from "./ids.js";
import type { AgentRow, SessionRow, TaskRow, TaskView } from "./identity.js";
import { taskView } from "./identity.js";
import { isLive, kspSessionState } from "./states.js";
import { taskRowByKey } from "./task-keys.js";
import type { DomainQueryDb } from "./tx.js";
import { recordFromRow, type AttentionRow } from "./attention/record.js";

type Params = Record<string, unknown>;
const paramsOf = (value: unknown): Params => (typeof value === "object" && value !== null ? (value as Params) : {});
const after = (p: Params): string => (typeof p["after"] === "string" ? p["after"] : "");
const limit = (p: Params): number => (typeof p["limit"] === "number" && Number.isInteger(p["limit"]) && p["limit"] > 0 ? Math.min(p["limit"], 1000) : 100);

export interface AgentView {
  agent_id: string;
  task_id: string;
  provider: string;
  provider_session_id: string | null;
  title: string | null;
  description: string | null;
  stage: string;
  revision: number;
  /** Migration 0011 (KAI-104): the CLI, model, and effort the agent's launch ran; null when unknown or the CLI default. */
  cli: string | null;
  model: string | null;
  effort: string | null;
  /** Migration 0011 (KAI-104): the live activity line and when it was written (ISO-8601), or null. */
  activity: string | null;
  activity_at: string | null;
  /** Migration 0019 (KAI-125): how the user finished the agent ("completed", "closed", "archived") and when (RFC 3339); null while open. */
  resolution: string | null;
  resolved_at: string | null;
  /** Migration 0030 (KAI-236): "orchestrator" or "engineering", why, and whether the agent still has to be told; null before its first recorded launch. */
  role: string | null;
  role_source: string | null;
  role_notice: string | null;
  /** KAI-307: the cluster node its latest launch named (provider_options.node, KAI-191); null when it works on this Mac. */
  node: string | null;
  /** The current process generation, if any (M4 section 6.2). Separate from provider identity. */
  runtime: { session_id: string; runtime_epoch: number; runtime_id: string } | null;
}

function runtimeOf(db: DomainQueryDb, agentId: string): AgentView["runtime"] {
  const rows = db.all("SELECT * FROM sessions WHERE agent_id = ? ORDER BY id DESC", agentId) as SessionRow[];
  const current = rows.find((s) => s.state === "starting" || isLive(s));
  return current === undefined ? null : { session_id: current.id, runtime_epoch: current.epoch, runtime_id: current.runtime_id };
}

/**
 * The node of the agent's latest recorded launch, as a resume reads it (kairosd launch/module.ts savedNode).
 * task_id comes first because operations is indexed by it, not by kind or resource.
 */
function nodeOf(db: DomainQueryDb, row: AgentRow): string | null {
  const launch = db.get(
    "SELECT json_extract(recovery_payload, '$.provider_options.node') AS node FROM operations WHERE task_id = ? AND kind = 'agent.launch' AND resource_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
    row.task_id, row.id,
  ) as { node: unknown } | undefined;
  return typeof launch?.node === "string" ? launch.node : null;
}

export function agentView(db: DomainQueryDb, row: AgentRow): AgentView {
  return {
    agent_id: row.id,
    task_id: row.task_id,
    provider: row.provider,
    provider_session_id: row.provider_session_id,
    title: row.title,
    description: row.description,
    stage: row.stage,
    revision: row.revision,
    cli: row.cli ?? null,
    model: row.model ?? null,
    effort: row.effort ?? null,
    activity: row.activity ?? null,
    activity_at: row.activity_at === null || row.activity_at === undefined ? null : new Date(row.activity_at).toISOString(),
    resolution: row.resolution ?? null,
    resolved_at: row.resolved_at ?? null,
    role: row.role ?? null,
    role_source: row.role_source ?? null,
    role_notice: row.role_notice ?? null,
    node: nodeOf(db, row),
    runtime: runtimeOf(db, row.id),
  };
}

export const queries = {
  /** `project.list`: `{ after, limit }` → ProjectView[] in ascending project_id. */
  "project.list"(db: DomainQueryDb, raw: unknown): { project_id: string; name: string; task_prefix: string | null }[] {
    const p = paramsOf(raw);
    // KAI-110 lane 3: task_prefix (migration 0013) is null for a project made before the wizard.
    // KAI-340: archived/deleting/deleted projects are excluded from active menus and lists.
    return db.all("SELECT id AS project_id, name, task_prefix FROM projects WHERE id > ? AND state = 'active' ORDER BY id LIMIT ?", after(p), limit(p)) as { project_id: string; name: string; task_prefix: string | null }[];
  },

  /** `task.list` (P-1): `{ project_id?, statuses?, after, limit }` → TaskView[] in ascending task_id. */
  "task.list"(db: DomainQueryDb, raw: unknown): TaskView[] {
    const p = paramsOf(raw);
    const where = ["id > ?"];
    const args: unknown[] = [after(p)];
    if (isId(p["project_id"])) {
      where.push("project_id = ?");
      args.push(p["project_id"]);
    }
    if (Array.isArray(p["statuses"]) && p["statuses"].length > 0) {
      where.push(`status IN (${p["statuses"].map(() => "?").join(", ")})`);
      args.push(...p["statuses"]);
    }
    const rows = db.all(`SELECT * FROM tasks WHERE ${where.join(" AND ")} ORDER BY id LIMIT ?`, ...args, limit(p)) as TaskRow[];
    return rows.map(taskView);
  },

  /** `task.get`: the task with its key, status, revision, and agents (StatusView arrives at 1.6). */
  "task.get"(db: DomainQueryDb, raw: unknown): (TaskView & { agents: AgentView[] }) | null {
    const p = paramsOf(raw);
    const row = db.get("SELECT * FROM tasks WHERE id = ?", p["task_id"]) as TaskRow | undefined;
    if (row === undefined) return null;
    const agents = (db.all("SELECT * FROM agents WHERE task_id = ? ORDER BY id", row.id) as AgentRow[]).map((a) => agentView(db, a));
    // KAI-156: open task-scoped records (`kairos notify` outside an agent session); kairosd adds the agents' own.
    const taskScoped = (db.all("SELECT * FROM attention WHERE task_id = ? AND scope = 'task' AND resolved_at IS NULL ORDER BY raised_at, id", row.id) as AttentionRow[]).map(recordFromRow);
    return { ...taskView(row), agents, ...(taskScoped.length === 0 ? {} : { attention: taskScoped }) };
  },

  /**
   * KAI-156 lane F `task.resolve`: `{ key }` → the task a current or former key names, or null.
   * `matched_alias` says the key is a former one (the task was rekeyed).
   */
  "task.resolve"(db: DomainQueryDb, raw: unknown): { task_id: string; project_id: string; key: string; matched_alias: boolean } | null {
    const p = paramsOf(raw);
    if (typeof p["key"] !== "string" || p["key"].length === 0 || p["key"].length > 64) return null;
    const row = taskRowByKey<TaskRow>(db, p["key"]);
    return row === undefined ? null : { task_id: row.id, project_id: row.project_id, key: row.key, matched_alias: row.matched_alias };
  },

  /** `agent.get`: provider identity and the current runtime generation, kept apart. */
  "agent.get"(db: DomainQueryDb, raw: unknown): AgentView | null {
    const p = paramsOf(raw);
    const row = db.get("SELECT * FROM agents WHERE id = ?", p["agent_id"]) as AgentRow | undefined;
    return row === undefined ? null : agentView(db, row);
  },

  /** One session row with its derived M1 state, given whether the host reports it live. */
  "session.get"(db: DomainQueryDb, raw: unknown): (SessionRow & { ksp_state: string }) | null {
    const p = paramsOf(raw);
    const row = db.get("SELECT * FROM sessions WHERE id = ?", p["session_id"]) as SessionRow | undefined;
    return row === undefined ? null : { ...row, ksp_state: kspSessionState(row, p["host_live"] === true) };
  },
};
