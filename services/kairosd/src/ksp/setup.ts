// First-project setup over authenticated KSP. Domain writes and receipts share the
// existing storage transaction; repository registration performs read-only Git checks.
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isId, isTaskStatus, TASK_KEY_PATTERN, type AgentView, type TaskView } from "@kairos/domain";
import { Git, GitError, gitChildEnvironment } from "@kairos/git";
import { inputHash, kspError, KSP_LIMITS, SENT_LIMITS } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure, type RequestContext } from "./handlers.js";
import { moveRekeyedFolders } from "../project-setup/rekey-folders.js";

export interface SetupStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}
export interface SetupSource {
  mutate(type: string, body: Record<string, unknown>, role: string): Promise<object>;
  tasks(body: Record<string, unknown>, request: RequestContext): Promise<object>;
  /** KAI-156 lane F `task.resolve`: the task a current or former key names. */
  resolveTask(body: Record<string, unknown>): Promise<object>;
}
interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }
export interface SetupOptions { machineId: string; gitPath: string; env: Record<string, string | undefined>; now?: () => number;
  /** KAI-156 lane F: the support folder whose tasks/<KEY> folders `project.update --rekey` moves; absent, nothing moves. */
  support?: string;
  /** KAI-156 lane F: after the folders moved (file sync's owners and the context index follow the keys). */
  onTaskKeysChanged?: (renames: readonly { from: string; to: string }[]) => void }
const reject = (message: string): never => failWith(kspError("E_INVALID_ARGUMENT", message));
const pick = (body: Record<string, unknown>, fields: readonly string[]) => Object.fromEntries(fields.filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]));
const FIELDS: Readonly<Record<string, readonly string[]>> = {
  "project.create": ["name", "settings_scope"],
  "project.add_repository": ["project_id", "path", "integration_ref"],
  "task.create": ["project_id", "title", "key", "summary", "priority"],
  // KAI-091: M8 section 5.1. expected_revision is part of the body, so it is in input_hash.
  "task.update": ["task_id", "expected_revision", "title", "status", "summary", "priority", "pinned", "archived", "order_key"],
  // KAI-091 lane 10: an agent's label, same receipt and revision rules as task.update.
  // KAI-125: resolution (completed, closed, archived, or null to reopen) is a label too.
  "agent.update": ["agent_id", "expected_revision", "title", "description", "resolution", "role", "role_from"], // KAI-236: role, role_from
  // KAI-104: the agent's live activity line; an observation, so no expected_revision.
  "agent.activity": ["agent_id", "text"],
  // KAI-156 lane F: a project's task prefix after creation; rekey renames its tasks' keys too.
  "project.update": ["project_id", "task_prefix", "rekey"],
};
const REVISIONED = new Set(["task.update", "agent.update"]);
const AGENT_ANSWERS = new Set(["agent.update", "agent.activity"]);
const TASK_UPDATE_FIELDS = ["title", "status", "summary", "priority", "pinned", "archived", "order_key"] as const;
/** The wire AgentView (identity.schema.json AgentView): drops the domain's stage and runtime_id. */
export const wireAgent = ({ agent_id, task_id, provider, provider_session_id, runtime, title, description, revision, cli, model, effort, activity, activity_at, resolution, resolved_at, role, role_source, role_notice }: AgentView) =>
  ({ agent_id, task_id, provider, provider_session_id, runtime: runtime === null ? null : { session_id: runtime.session_id, runtime_epoch: runtime.runtime_epoch }, title, description, revision,
    // KAI-104: launch labels and the activity line. A receipt stored before 0011 lacks them; it answers null.
    cli: cli ?? null, model: model ?? null, effort: effort ?? null, activity: activity ?? null, activity_at: activity_at ?? null,
    // KAI-125: a receipt stored before 0019 lacks them; it answers null (open).
    resolution: resolution ?? null, resolved_at: resolved_at ?? null,
    // KAI-236: a receipt stored before 0030 lacks them; it answers null.
    role: role ?? null, role_source: role_source ?? null, role_notice: role_notice ?? null });
/** The wire TaskView (setup.schema.json SetupTaskView): drops the domain's in-process agent rows. */
export const wireTask = ({ task_id, project_id, key, title, status, order_key, revision, summary, priority, pinned, archived, created_at, updated_at }: TaskView) =>
  ({ task_id, project_id, key, title, status, order_key, revision, summary, priority, pinned, archived, created_at, updated_at });
function text(body: Record<string, unknown>, field: string, max: number): string {
  const value = body[field];
  return typeof value === "string" && value.trim().length > 0 && value.length <= max ? value : reject(`${field} must be a nonblank string of at most ${max} characters`);
}
function identifier(body: Record<string, unknown>, field: string): string {
  const value = body[field]; return isId(value) ? value : reject(`${field} must be a UUIDv7`);
}
// Different list families never interpret one another's cursors.
function after(cursor: unknown): string | null {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== "string") return reject("cursor must be a task.list cursor");
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  if (!decoded.startsWith("tasks1:") || Buffer.from(decoded).toString("base64url") !== cursor || !isId(decoded.slice(7))) return reject("cursor is not a task.list cursor this daemon issued");
  return decoded.slice(7);
}
const cursorOf = (id: string) => Buffer.from(`tasks1:${id}`).toString("base64url");
function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof GitError) return failWith(kspError(error.code, error.message, error.details));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  // M4 section 7.3: a stale expected_revision answers with details.current_revision only.
  if (e.code === "S_REVISION") return failWith(kspError("E_REVISION_CONFLICT", e.message ?? "stale expected_revision", { current_revision: e.details?.["revision"] }));
  if (e.code?.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused setup", e.details));
  throw error;
}

/** The launch storage module's existing receipt.get query must be registered. */
export function storageSetupSource(storage: SetupStorage, options: SetupOptions): SetupSource {
  const git = new Git({ gitPath: options.gitPath, env: gitChildEnvironment(options.env, {}, null) });
  const pending = new Map<string, Promise<void>>();
  const serial = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const previous = pending.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    pending.set(id, next);
    await previous;
    try { return await work(); }
    finally { release(); if (pending.get(id) === next) pending.delete(id); }
  };
  const receipt = (id: string) => storage.query<ReceiptRow | null>("receipt.get", { command_id: id });
  const answer = (row: ReceiptRow, meta: CommandMeta, replayed: boolean): object => {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    const result = JSON.parse(row.result_json) as Record<string, unknown>;
    // task.update answers { task: TaskView } (KAI-091 contract); setup bodies answer flat.
    // agent.update (KAI-091 lane 10) and agent.activity (KAI-104) answer { agent: AgentView }.
    const shaped = meta.command_type === "task.update" ? { task: wireTask(result as unknown as TaskView) }
      : AGENT_ANSWERS.has(meta.command_type) ? { agent: wireAgent(result as unknown as AgentView) } : result;
    return { ...shaped, receipt: {
      command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed,
    } };
  };
  const mutateOnce = async (type: string, raw: Record<string, unknown>, role: string): Promise<object> => {
    try {
      const fields = FIELDS[type]; if (!fields) throw new Error("unregistered setup mutation");
      if (typeof raw["command_id"] !== "string" || !UUID_V7.test(raw["command_id"])) return reject("command_id must be a lowercase UUIDv7");
      const body = pick(raw, fields);
      const meta: CommandMeta = { command_id: raw["command_id"], command_type: type, input_hash: inputHash(body), client_role: role };
      if (REVISIONED.has(type) && Number.isInteger(body["expected_revision"]) && (body["expected_revision"] as number) >= 0) meta.expected_revision = body["expected_revision"] as number;
      return await serial(meta.command_id, async () => {
        const prior = await receipt(meta.command_id);
        if (prior !== null) return answer(prior, meta, true); // Lookup precedes time and Git checks.
        const open = await storage.query<{ id: string; phase: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: meta.command_id });
        if (open !== null) {
          if (open.command_type !== type || open.input_hash !== meta.input_hash) return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id belongs to an open operation", { operation_id: open.id }));
          return failWith(kspError("E_IN_PROGRESS", "this command already has an open operation", { operation_id: open.id, phase: open.phase }));
        }
        const mintedAt = Number.parseInt(meta.command_id.slice(0, 8) + meta.command_id.slice(9, 13), 16);
        const now = (options.now ?? Date.now)();
        if (mintedAt > now + 24 * 3_600_000) return reject("command_id is more than 24 hours in the future");
        if (now - mintedAt > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt or open operation"));
        let args = body;
        if (type === "project.create") {
          text(body, "name", 200);
          if (body["settings_scope"] !== undefined && body["settings_scope"] !== null) text(body, "settings_scope", 200);
        } else if (type === "task.create") {
          identifier(body, "project_id"); text(body, "title", 200);
          if (body["key"] !== undefined && !TASK_KEY_PATTERN.test(text(body, "key", 64))) return reject("key must match the task key pattern");
        } else if (type === "task.update") {
          // The domain handler validates each field's value before its first write.
          identifier(body, "task_id");
          if (meta.expected_revision === undefined) return reject("expected_revision must be a non-negative integer");
          if (TASK_UPDATE_FIELDS.every((field) => body[field] === undefined)) return reject("task.update names no field to change");
        } else if (type === "agent.update") {
          // The domain handler validates each label (agentLabel) before its first write.
          identifier(body, "agent_id");
          if (meta.expected_revision === undefined) return reject("expected_revision must be a non-negative integer");
          if (body["title"] === undefined && body["description"] === undefined && body["resolution"] === undefined && body["role"] === undefined) return reject("agent.update names no field to change");
        } else if (type === "project.update") {
          // The domain handler checks the prefix (Focus Queue's rule and text) and every collision.
          identifier(body, "project_id"); text(body, "task_prefix", 16);
          if (body["rekey"] !== undefined && typeof body["rekey"] !== "boolean") return reject("rekey must be a boolean");
        } else if (type === "agent.activity") {
          // The domain handler (activityText) trims and bounds the text before its first write.
          identifier(body, "agent_id");
          if (!Object.hasOwn(body, "text")) return reject("agent.activity requires text (a phrase, or null to clear)");
        } else {
          const projectId = identifier(body, "project_id"); const path = text(body, "path", 4096);
          if (!isAbsolute(path)) return reject("path must be absolute");
          const info = await git.repoInfo(path);
          const integrationRef = body["integration_ref"] === undefined ? "refs/heads/main" : text(body, "integration_ref", 1024);
          if (body["integration_ref"] !== undefined && await git.refOid(info.toplevel, integrationRef) === null) return reject("integration_ref does not resolve to a commit");
          args = { project_id: projectId, repository: { machine_id: options.machineId, common_dir: await realpath(info.commonDir), primary_path: await realpath(info.toplevel), integration_ref: integrationRef, origin_url: await git.originKey(info.toplevel) } };
        }
        let outcome: CommandOutcome;
        try { outcome = await storage.command(type, args, meta); }
        catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          // Another source/producer can commit after our reader prechecks.
          // Resolve the writer's conflict against durable provenance, never
          // fabricate a receipt from this conflicting probe's type or hash.
          const committed = await receipt(meta.command_id);
          if (committed !== null) return answer(committed, meta, true);
          const raced = await storage.query<{ id: string; phase: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: meta.command_id });
          if (raced !== null) return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id belongs to an open operation", { operation_id: raced.id }));
          return failWith(kspError("E_BUSY", "conflict provenance is not yet readable; retry the same command_id"));
        }
        if (!("result" in outcome)) throw new Error("setup must be an ordinary receipted transaction");
        const row = await receipt(meta.command_id);
        if (row === null) throw new Error("setup committed without its receipt");
        return answer(row, meta, outcome.replayed);
      });
    } catch (error) { return mapped(error); }
  };
  return {
    async mutate(type, raw, role) {
      const answered = await mutateOnce(type, raw, role);
      if (type !== "project.update") return answered;
      // After the commit, and again on a replay: the folders follow the keys (idempotent).
      const renames = ((answered as { rekeyed?: { from: string; to: string }[] }).rekeyed ?? []).map(({ from, to }) => ({ from, to }));
      const folders = options.support === undefined ? [] : await moveRekeyedFolders(options.support, renames);
      if (renames.length > 0) {
        try { options.onTaskKeysChanged?.(renames); } catch { /* a stale cache refreshes on its own scan */ }
      }
      return { ...answered, folders };
    },
    async resolveTask(body) {
      try {
        const key = body["key"];
        if (typeof key !== "string" || key.length === 0 || key.length > 64) return reject("key must be a task key of 1 to 64 characters");
        const found = await storage.query<{ task_id: string; project_id: string; key: string; matched_alias: boolean } | null>("task.resolve", { key });
        if (found === null) return failWith(kspError("E_NOT_FOUND", "no task with that key", { key }));
        return found;
      } catch (error) { return mapped(error); }
    },
    async tasks(body, request) {
      try {
        const limit = body["limit"] ?? 100;
        if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > SENT_LIMITS.max_list_limit) return reject("limit must be an integer from 1 to 500");
        const projectId = body["project_id"] === undefined ? null : identifier(body, "project_id");
        const statuses = body["statuses"];
        if (statuses !== undefined && (!Array.isArray(statuses) || !statuses.every(isTaskStatus))) return reject("statuses must be an array of task states");
        const start = after(body["cursor"]);
        let rows: TaskView[];
        if (request.role === "hook") {
          if (!request.binding) return failWith(kspError("E_ROLE_FORBIDDEN", "task.list requires a runtime token binding"));
          const task = await storage.query<TaskView | null>("task.get", { task_id: request.binding.task_id });
          rows = task && (projectId === null || projectId === task.project_id) && (start === null || task.task_id > start) && (!Array.isArray(statuses) || statuses.length === 0 || statuses.some((status) => status === task.status)) ? [task] : [];
        } else rows = await storage.query<TaskView[]>("task.list", { project_id: projectId, statuses, after: start, limit: (limit as number) + 1 });
        const page = rows.slice(0, limit as number);
        return { tasks: page.map(wireTask), next_cursor: rows.length > (limit as number) && page.length ? cursorOf(page.at(-1)!.task_id) : null };
      } catch (error) { return mapped(error); }
    },
  };
}

export { registerSetup } from "./setup-register.js";
