// The Identity group (M4 section 6.2): project.list, task.get, agent.get.
// kairosd reads identity through IdentitySource. Since outline 1.3 that is M5
// storage (`storageIdentitySource`), read through the storage reader worker, so
// every read is async. Runtime tokens (M4 section 5.2) come from a separate
// RuntimeTokenSource until outline 1.7 adds M5's token-hash columns.
import { failWith, type HandlerRegistry, type RuntimeBinding } from "./handlers.js";
import { SENT_LIMITS, kspError } from "@kairos/ksp/ksp";
import type { IdentityStore } from "../identity/index.js";
import type { AgentStatusSnapshot } from "./observations.js";

export type ProjectRow = { project_id: string; name: string; task_prefix?: string | null }; // task_prefix: KAI-110 lane 3
export type TaskRow = { task_id: string; project_id: string; title: string; status: string; order_key: string; revision: number; agents?: AgentRow[]; attention?: AgentStatusSnapshot["attention"] }
  // KAI-091 task-card fields; a source that omits them (test seeds) answers without them.
  & Partial<{ key: string; summary: string | null; priority: string; pinned: boolean; archived: boolean; created_at: string; updated_at: string }>; // archived: KAI-119
const TASK_CARD_FIELDS = ["key", "summary", "priority", "pinned", "archived", "created_at", "updated_at"] as const;
export type AgentRow = { agent_id: string; task_id: string; provider: string; provider_session_id: string | null; runtime?: RuntimeKey | null } & Partial<AgentStatusSnapshot>
  // KAI-091 lane 10: the agent's label and revision; a source that omits them (test seeds) answers without them.
  & Partial<{ title: string | null; description: string | null; revision: number }>
  // KAI-104: launch labels and the live activity line (activity_at ISO-8601).
  & Partial<{ cli: string | null; model: string | null; effort: string | null; activity: string | null; activity_at: string | null }>
  // KAI-125: how the user finished the agent and when (RFC 3339); null while open.
  & Partial<{ resolution: string | null; resolved_at: string | null }>
  // KAI-236: the task role, why, and what the agent has not been told yet.
  & Partial<{ role: string | null; role_source: string | null; role_notice: string | null }>
  // KAI-307: the cluster node its latest launch named; null when it works on this Mac.
  & Partial<{ node: string | null }>;
const AGENT_LABEL_FIELDS = ["title", "description", "revision", "cli", "model", "effort", "activity", "activity_at", "resolution", "resolved_at", "role", "role_source", "role_notice", "node"] as const;
export type RuntimeKey = { session_id: string; runtime_epoch: number };

export interface IdentitySource {
  /** Projects with `project_id` strictly greater than `after`, ascending, at most `limit`. */
  projectsAfter(after: string | null, limit: number): Promise<ProjectRow[]>;
  task(taskId: string): Promise<TaskRow | null>;
  agent(agentId: string): Promise<AgentRow | null>;
}

export interface RuntimeTokenSource {
  /** M4 section 5.2: the live runtime a token's SHA-256 belongs to, or null (unknown, ended, or revoked). */
  runtimeToken(sha256: string): RuntimeBinding | null;
}

/** No runtime tokens: every hook-role hello is E_AUTH until outline 1.7 stores token hashes in M5. */
export const NO_RUNTIME_TOKENS: RuntimeTokenSource = { runtimeToken: () => null };

/** M5 section 5.3: a storage refusal keeps its mapped KSP code across the worker; anything else is E_INTERNAL. */
export type StorageCodeMap = Readonly<Record<string, { ksp: string }>>;

/**
 * Adapts M8's IdentityStore (KAI-034) to the Identity group. A storage error
 * answers with the KSP code M5 maps it to (`E_BUSY`, `E_STORAGE`, ...), never
 * a raw `S_*` code.
 */
export function storageIdentitySource(store: IdentityStore, codes: StorageCodeMap, snapshot?: (agentId: string) => Promise<AgentStatusSnapshot>): IdentitySource {
  const mapped = async <T>(read: Promise<T>): Promise<T> => {
    try {
      return await read;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const ksp = typeof code === "string" ? codes[code]?.ksp : undefined;
      if (ksp !== undefined) return failWith(kspError(ksp, `storage: ${(error as Error).message}`));
      throw error;
    }
  };
  return {
    projectsAfter: (after, limit) => mapped(store.projectsAfter(after, limit)),
    task: (taskId) => mapped((async () => {
      const task = await store.task(taskId);
      if (task === null) return null;
      const { agents, ...fields } = task;
      if (snapshot === undefined) return fields;
      const enriched = [];
      for (const agent of agents) enriched.push({ ...agent, ...await snapshot(agent.agent_id) });
      // KAI-156: the task's own (task-scoped) records follow its agents'.
      const own = (fields as { attention?: AgentStatusSnapshot["attention"] }).attention ?? [];
      return { ...fields, agents: enriched, attention: [...enriched.flatMap((agent) => agent.attention), ...own] };
    })()),
    agent: (agentId) => mapped((async () => {
      const agent = await store.agent(agentId);
      return agent === null || snapshot === undefined ? agent : { ...agent, ...await snapshot(agentId) };
    })()),
  };
}

// Cursors are opaque to clients (M4 section 6.2): the last ID returned, wrapped so clients never parse it.
const CURSOR_PREFIX = "p1:";
export function encodeCursor(lastId: string): string {
  return Buffer.from(`${CURSOR_PREFIX}${lastId}`, "utf8").toString("base64url");
}
export function decodeCursor(cursor: string | null | undefined): string | null {
  if (cursor === null || cursor === undefined) return null;
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  if (!text.startsWith(CURSOR_PREFIX) || Buffer.from(text, "utf8").toString("base64url") !== cursor) {
    return failWith(kspError("E_INVALID_ARGUMENT", "cursor is not one this kairosd issued"));
  }
  return text.slice(CURSOR_PREFIX.length);
}

/** KAI-156: the contract role an agent's launch runs with, and where it came from (development/tools/launch.ts launchRole). */
export type AgentLaunchRole = { role: string; source: string };

/**
 * Registers the Identity group's read handlers. `runtimeFor` gives an agent's
 * current process generation (`AgentView.runtime`), kept separate from its
 * provider conversation identity (M4 section 6.2).
 */
export function registerIdentity(
  handlers: HandlerRegistry,
  source: () => Promise<IdentitySource>,
  runtimeFor: (agentId: string) => RuntimeKey | null,
  /** KAI-156: agent.get's optional `launch_role`; absent, agent.get answers without it. */
  launchRoleFor?: (agentId: string, runtime: RuntimeKey | null) => Promise<AgentLaunchRole | null>,
  /** KAI-220: why kairosd ended this generation, or null while it runs or when it ended on its own. */
  endCauseFor?: (key: RuntimeKey) => object | null,
  /** KAI-240: agent.get's optional `hooks_off` (launch/hooks-off.ts). */
  hooksOffFor?: (agentId: string) => Promise<object | null>,
  /** KAI-240: agent.get's optional `messages_waiting`: prompts a person's unsent text in the input box holds back. */
  messagesWaitingFor?: (agentId: string) => Promise<{ count: number; text: string } | null>,
): void {
  const endCauseOf = (agent: AgentRow) => {
    const cause = agent.status_runtime ? endCauseFor?.(agent.status_runtime) ?? null : null;
    return cause === null ? {} : { end_cause: cause };
  };
  const agentResponse = (agent: AgentRow) => ({
    agent_id: agent.agent_id, task_id: agent.task_id, provider: agent.provider,
    provider_session_id: agent.provider_session_id,
    runtime: runtimeFor(agent.agent_id) ?? agent.runtime ?? null,
    ...Object.fromEntries(AGENT_LABEL_FIELDS.filter((field) => agent[field] !== undefined).map((field) => [field, agent[field]])),
    ...(agent.status === undefined ? {} : { status: agent.status }),
    ...(agent.status_runtime === undefined ? {} : { status_runtime: agent.status_runtime }),
    ...endCauseOf(agent),
    ...(agent.attention === undefined ? {} : { attention: agent.attention }),
    ...(agent.latest_completion === undefined ? {} : { latest_completion: agent.latest_completion }),
  });
  handlers.register("project.list", async (_request, body) => {
    const limit = body["limit"] as number;
    if (limit > SENT_LIMITS.max_list_limit) failWith(kspError("E_INVALID_ARGUMENT", `limit is over max_list_limit ${SENT_LIMITS.max_list_limit}`));
    const after = decodeCursor(body["cursor"] as string | null);
    // One extra row says whether another page exists, so the last page ends with next_cursor null.
    const rows = await (await source()).projectsAfter(after, limit + 1);
    const page = rows.slice(0, limit);
    return {
      // KAI-110 lane 3: task_prefix only when the project has one, so a pre-wizard project keeps its exact shape.
      projects: page.map((p) => ({ project_id: p.project_id, name: p.name, ...(typeof p.task_prefix === "string" ? { task_prefix: p.task_prefix } : {}) })),
      next_cursor: rows.length > limit && page.length > 0 ? encodeCursor(page.at(-1)!.project_id) : null,
    };
  });
  handlers.register("task.get", async (_request, body) => {
    const task = (await (await source()).task(body["task_id"] as string)) ?? failWith(kspError("E_NOT_FOUND", "no task with that task_id"));
    return { task: { task_id: task.task_id, project_id: task.project_id, title: task.title, status: task.status, order_key: task.order_key, revision: task.revision,
      ...Object.fromEntries(TASK_CARD_FIELDS.filter((field) => task[field] !== undefined).map((field) => [field, task[field]])),
      ...(task.agents === undefined ? {} : { agents: task.agents.map(agentResponse) }),
      ...(task.attention === undefined ? {} : { attention: task.attention }),
    } };
  });
  handlers.register("agent.get", async (_request, body) => {
    const agent = (await (await source()).agent(body["agent_id"] as string)) ?? failWith(kspError("E_NOT_FOUND", "no agent with that agent_id"));
    const view = agentResponse(agent);
    // KAI-156: `kairos agent get` shows the role; a failed lookup never fails the read.
    const role = launchRoleFor === undefined ? null : await launchRoleFor(view.agent_id, view.runtime).catch(() => null);
    const hooksOff = (await hooksOffFor?.(view.agent_id).catch(() => null)) ?? null;
    const waiting = (await messagesWaitingFor?.(view.agent_id).catch(() => null)) ?? null;
    return {
      agent: { ...view, ...(hooksOff === null ? {} : { hooks_off: hooksOff }), ...(waiting === null ? {} : { messages_waiting: waiting }) },
      ...(role === null ? {} : { launch_role: role }),
    };
  });
}
