// KAI-236: which agent orchestrates a task (migration 0030 `role`, `role_source`, `role_notice`,
// `role_notice_at`). The user moves the role with agent.update (`role`, and `role_from` for a
// hand-over); each launch records the role it ran with (`agent.launch_role`). A move marks every open
// agent of the task that has to be told; kairosd types the message when that agent next waits for
// input (kairosd launch/role-notices.ts) and clears the mark (`agent.role_told`). The mark is durable,
// so a restart, a sleeping agent, or a Codex resume (which never re-reads its launch context) loses nothing.
import { refuse } from "./errors.js";
import { isId } from "./ids.js";
import { getAgent, type AgentRow, type SessionRow } from "./identity.js";
import { isLive } from "./states.js";
import type { DomainQueryDb, DomainTx } from "./tx.js";
import { THIS_HOST } from "./host.js";

export const AGENT_ROLES = ["engineering", "orchestrator"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export const isAgentRole = (value: unknown): value is AgentRole => (AGENT_ROLES as readonly unknown[]).includes(value);
/** `appointed` is the user's choice and outranks every launch; the rest are a launch's own rule. */
export const AGENT_ROLE_SOURCES = ["appointed", "explicit", "placement", "prompt", "default"] as const;
export type AgentRoleSource = (typeof AGENT_ROLE_SOURCES)[number];
/** What an agent has not been told yet. */
export type RoleNotice = "appointed" | "stepped_down" | "follow";

/** A generic command (a shell) has no prompt to read: typed text would run, so it never holds the role or a notice. */
export const takesRole = (agent: { provider: string }): boolean => agent.provider !== "generic";

export type RoleChange = { role: AgentRole; from: AgentRow | null };

/** agent.update's `role` and `role_from`, checked before the first write; null when it names neither. */
export function roleChange(tx: DomainTx, agent: AgentRow, args: Record<string, unknown>): RoleChange | null {
  const role = args["role"];
  const from = args["role_from"];
  if (role === undefined) return from === undefined ? null : refuse("E_INVALID_ARGUMENT", "role_from needs role: orchestrator", { field: "role_from" });
  if (!isAgentRole(role)) return refuse("E_INVALID_ARGUMENT", `role must be one of ${AGENT_ROLES.join(", ")}`, { field: "role" });
  if (role === "orchestrator" && !takesRole(agent)) return refuse("E_INVALID_ARGUMENT", "a shell cannot be the orchestrator", { field: "role" });
  if (from === undefined) return { role, from: null };
  if (role !== "orchestrator") return refuse("E_INVALID_ARGUMENT", "role_from needs role: orchestrator", { field: "role_from" });
  if (!isId(from)) return refuse("E_INVALID_ARGUMENT", "role_from must be a UUIDv7", { field: "role_from" });
  if (from === agent.id) return refuse("E_INVALID_ARGUMENT", "role_from is the same agent", { field: "role_from" });
  const holder = getAgent(tx, from) ?? refuse("E_NOT_FOUND", `no agent on this ${THIS_HOST} with the role_from id`, { field: "role_from" });
  if (holder.task_id !== agent.task_id) return refuse("E_INVALID_ARGUMENT", "the orchestrator role moves between agents of one task", { field: "role_from" });
  if (holder.role !== "orchestrator") return refuse("E_INVALID_ARGUMENT", "that agent is not the orchestrator anymore", { field: "role_from" });
  return { role, from: holder };
}

/**
 * The notice an agent owes after its role became `role`. A change that undoes one it never heard
 * about leaves nothing to say; one that replaces an unheard appointment is only "follow".
 */
function noticeFor(agent: AgentRow, role: AgentRole): RoleNotice | null {
  if (!takesRole(agent)) return null;
  if (role === "orchestrator") return agent.role_notice === "stepped_down" ? null : "appointed";
  return agent.role_notice === "appointed" ? "follow" : "stepped_down";
}

function writeRole(tx: DomainTx, agent: AgentRow, role: AgentRole, now: number): AgentRow {
  const kept = (agent.role ?? "engineering") === role;
  const notice = kept ? agent.role_notice ?? null : noticeFor(agent, role);
  const at = kept ? agent.role_notice_at ?? null : notice === null ? null : now;
  const revision = agent.revision + 1;
  tx.run("UPDATE agents SET role = ?, role_source = 'appointed', role_notice = ?, role_notice_at = ?, revision = ?, updated_at = ? WHERE id = ?", role, notice, at, revision, now, agent.id);
  return { ...agent, role, role_source: "appointed", role_notice: notice, role_notice_at: at, revision, updated_at: now };
}

const changedEvent = (tx: DomainTx, agent: AgentRow, changed: Record<string, unknown>, cause: string) =>
  tx.appendEvent("agent.updated", { type: "agent", id: agent.id }, { agent_id: agent.id, task_id: agent.task_id, changed, revision: agent.revision, cause });

/**
 * Moves or removes the role in agent.update's transaction: the target (whose revision the caller
 * checked), the agent it comes from, and a "follow" mark on the task's other open agents. Answers the
 * target's row as written, or the row unchanged when nothing moved.
 */
export function applyRoleChange(tx: DomainTx, agent: AgentRow, change: RoleChange): AgentRow {
  const held = agent.role ?? "engineering";
  // Appointing an agent that only launched as the orchestrator makes it the user's choice, which is what the
  // others are told; it has the orchestrator prompt already.
  const moves = held !== change.role || (change.role === "orchestrator" && agent.role_source !== "appointed");
  // Removing a role the agent never held, or appointing the appointed holder again with nobody stepping down, changes nothing.
  if (!moves && change.from === null) return agent;
  const now = tx.now();
  const next = moves ? writeRole(tx, agent, change.role, now) : agent;
  if (moves) changedEvent(tx, next, { role: next.role, role_source: next.role_source }, "update");
  if (change.from !== null) {
    const stepped = writeRole(tx, change.from, "engineering", now);
    changedEvent(tx, stepped, { role: stepped.role, role_source: stepped.role_source }, "update");
  }
  const told = [agent.id, ...(change.from === null ? [] : [change.from.id])];
  const others = (tx.all("SELECT * FROM agents WHERE task_id = ? AND resolution IS NULL ORDER BY id", agent.task_id) as AgentRow[])
    .filter((a) => !told.includes(a.id) && takesRole(a) && a.role !== "orchestrator" && a.role_notice !== "stepped_down");
  for (const other of others) {
    tx.run("UPDATE agents SET role_notice = 'follow', role_notice_at = ? WHERE id = ?", now, other.id);
    changedEvent(tx, other, { role_notice: "follow" }, "role_notice");
  }
  return next;
}

/**
 * `agent.launch_role`: `{ agent_id, role, source, told, read_at }`. What a launch ran with, recorded by
 * the launch pipeline. An observation like the launch labels: no revision bump, and never over an
 * appointment. `told` says the launch carried Kairos's context, so a notice from before `read_at`
 * (when that context was read) is already answered. A launch that could not carry a changed role
 * (a Codex resume) leaves the agent a notice instead.
 */
export function recordLaunchRole(tx: DomainTx, raw: unknown): { recorded: boolean } {
  const args = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const { agent_id: agentId, role, source, told, read_at: readAt } = args;
  if (!isId(agentId) || !isAgentRole(role) || !(AGENT_ROLE_SOURCES as readonly unknown[]).includes(source) || typeof told !== "boolean" || !Number.isSafeInteger(readAt)) {
    return refuse("E_INVALID_ARGUMENT", "agent.launch_role needs agent_id, role, source, told, and read_at");
  }
  const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  const appointed = agent.role_source === "appointed";
  const next = { ...agent, ...(appointed ? {} : { role, role_source: source as AgentRoleSource }) };
  if (told) {
    if (agent.role_notice != null && (agent.role_notice_at ?? 0) <= (readAt as number)) { next.role_notice = null; next.role_notice_at = null; }
  } else if (!appointed && agent.role != null && agent.role !== role && takesRole(agent)) {
    next.role_notice = role === "orchestrator" ? "appointed" : "stepped_down";
    next.role_notice_at = tx.now();
  }
  const changed: Record<string, unknown> = {};
  for (const field of ["role", "role_source", "role_notice"] as const) if ((next[field] ?? null) !== (agent[field] ?? null)) changed[field] = next[field] ?? null;
  if (Object.keys(changed).length === 0) return { recorded: false };
  tx.run("UPDATE agents SET role = ?, role_source = ?, role_notice = ?, role_notice_at = ? WHERE id = ?", next.role ?? null, next.role_source ?? null, next.role_notice ?? null, next.role_notice_at ?? null, agentId);
  changedEvent(tx, agent, changed, "launch");
  return { recorded: true };
}

/** `agent.role_told`: `{ agent_id, notice_at }`. The agent was typed the notice set at `notice_at`; a newer one stays owed. */
export function markRoleTold(tx: DomainTx, raw: unknown): { cleared: boolean } {
  const args = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!isId(args["agent_id"]) || !Number.isSafeInteger(args["notice_at"])) return refuse("E_INVALID_ARGUMENT", "agent.role_told needs agent_id and notice_at");
  const agent = getAgent(tx, args["agent_id"]) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: args["agent_id"] });
  if (agent.role_notice == null || agent.role_notice_at !== args["notice_at"]) return { cleared: false };
  tx.run("UPDATE agents SET role_notice = NULL, role_notice_at = NULL WHERE id = ?", agent.id);
  changedEvent(tx, agent, { role_notice: null }, "role_told");
  return { cleared: true };
}

/** One agent as the role messages name it. */
export interface RoleAgent { agent_id: string; title: string | null; provider: string }
/** An owed notice whose agent has a live session, with what its message says. */
export interface OwedRoleNotice {
  agent_id: string; provider: string; notice: RoleNotice; notice_at: number;
  session_id: string; runtime_epoch: number; state: string;
  task_id: string; task_key: string; task_title: string; project_id: string;
  role: AgentRole;
  /** The task's other open agents that hold the role now, and the rest of its open agents. */
  orchestrators: RoleAgent[]; others: RoleAgent[];
}

const roleAgent = (a: AgentRow): RoleAgent => ({ agent_id: a.id, title: a.title, provider: a.provider });
const openAgents = (db: DomainQueryDb, taskId: string): AgentRow[] =>
  (db.all("SELECT * FROM agents WHERE task_id = ? AND resolution IS NULL ORDER BY id", taskId) as AgentRow[]).filter(takesRole);

export const roleQueries = {
  /** `agent.role_notices`: every owed notice that can be typed now: a live session not sitting at a question. */
  "agent.role_notices"(db: DomainQueryDb): OwedRoleNotice[] {
    const owed = db.all("SELECT * FROM agents WHERE role_notice IS NOT NULL AND resolution IS NULL ORDER BY role_notice_at, id") as AgentRow[];
    const out: OwedRoleNotice[] = [];
    for (const agent of owed) {
      const session = (db.all("SELECT * FROM sessions WHERE agent_id = ? ORDER BY id DESC", agent.id) as SessionRow[]).find((s) => isLive(s));
      if (session === undefined || session.terminating === 1) continue;
      if (db.get("SELECT 1 FROM attention WHERE session_id = ? AND kind = 'waiting_input' AND reason = 'question' AND resolved_at IS NULL", session.id) !== undefined) continue;
      const task = db.get("SELECT id, key, title, project_id, status FROM tasks WHERE id = ?", agent.task_id) as { id: string; key: string; title: string; project_id: string; status: string };
      if (task.status === "resolved" || task.status === "cancelled") continue;
      const rest = openAgents(db, agent.task_id).filter((a) => a.id !== agent.id);
      out.push({
        agent_id: agent.id, provider: agent.provider, notice: agent.role_notice as RoleNotice, notice_at: agent.role_notice_at as number,
        session_id: session.id, runtime_epoch: session.epoch, state: session.state,
        task_id: task.id, task_key: task.key, task_title: task.title, project_id: task.project_id, role: (agent.role ?? "engineering") as AgentRole,
        orchestrators: rest.filter((a) => a.role === "orchestrator").map(roleAgent), others: rest.filter((a) => a.role !== "orchestrator").map(roleAgent),
      });
    }
    return out;
  },
  /** `agent.role_context`: `{ agent_id }` → its recorded role and the task's other orchestrators, for a launch. */
  "agent.role_context"(db: DomainQueryDb, raw: unknown): { role: AgentRole | null; source: AgentRoleSource | null; orchestrators: RoleAgent[] } {
    const agentId = (raw as { agent_id?: unknown } | null)?.agent_id;
    const agent = db.get("SELECT * FROM agents WHERE id = ?", agentId) as AgentRow | undefined;
    if (agent === undefined) return { role: null, source: null, orchestrators: [] };
    return {
      role: (agent.role ?? null) as AgentRole | null, source: (agent.role_source ?? null) as AgentRoleSource | null,
      orchestrators: openAgents(db, agent.task_id).filter((a) => a.id !== agent.id && a.role === "orchestrator").map(roleAgent),
    };
  },
  /** `agent.roles_unrecorded`: agents launched before migration 0030, each with its newest session, for the one backfill. */
  "agent.roles_unrecorded"(db: DomainQueryDb): { agent_id: string; session_id: string }[] {
    return db.all("SELECT a.id AS agent_id, (SELECT s.id FROM sessions s WHERE s.agent_id = a.id ORDER BY s.id DESC LIMIT 1) AS session_id FROM agents a WHERE a.role IS NULL AND EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = a.id) ORDER BY a.id") as { agent_id: string; session_id: string }[];
  },
};
