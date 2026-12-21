// `placement.resolve` (KAI-088; M8 section 3.6, M4 section 6): Focus Queue-style agent placement
// over KSP. kairosd reads Git first (the working directory's common dir and origin, and the origin
// of every registered repository), then runs @kairos/domain's `placement.resolve` handler as one
// receipted transaction, so a retry with the same command_id replays the same project and task.
// The answer is also written as a placement record, `<support>/placements/<command_id>.json`,
// mode 0600, never through a symlink, naming the user, project and task data files (M6 section 3).
//
// `session.create` without a task_id calls `resolve` first (see daemon.ts); only `placed` with a
// repository provisions. This module loads at step 4 with storage.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { checkPath, scopePath } from "@kairos/context";
import type { CwdRepository, MatchScope, PlacementDecision } from "@kairos/domain";
import { Git, GitError, gitChildEnvironment } from "@kairos/git";
import { inputHash, kspError, KSP_LIMITS } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { choosableRepositories, projectFolder, realRepositories } from "../launch/project-workspace.js";
import type { TaskMatch, TaskMatcher } from "./matcher.js";

export const PLACEMENT_DIR = "placements";

export interface PlacementStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface PlacementRequest {
  command_id: string;
  /** The launch's working directory. Null when `project_id` names the project instead. */
  cwd: string | null;
  /**
   * KAI-099: the desktop's New task names the selected project, since the app has no working
   * directory. kairosd places from that project's one repository checkout, and placement stays
   * inside that project (I3). With `cwd` too, the cwd must be a checkout of that project (N2).
   */
  project_id?: string | null;
  prompt: string;
  task: string | null;
  provider_session_id: string | null;
  create: boolean;
  /**
   * KAI-152: false skips task matching (the user kept a new task). True with `create` false only asks:
   * nothing is created, and the record's `match` names the open task the prompt belongs to.
   */
  match?: boolean;
  /** KAI-327: `cwd` is the folder the agent will work in, with no worktree, so no repository has to match. kairosd sets it. */
  folder?: boolean;
}

/** The placement record: Focus Queue's capsule fields, in KSP's snake_case. */
export interface PlacementRecord {
  schema_version: 1;
  placement_id: string;
  generated_at: string;
  status: PlacementDecision["status"];
  reason: PlacementDecision["reason"];
  message: string;
  remediation: string | null;
  cwd: string;
  project_id: string | null;
  project_name: string | null;
  task_prefix: string | null;
  project_inbox: boolean;
  candidates: string[];
  task_id: string | null;
  task_key: string | null;
  task_title: string | null;
  task_created: boolean;
  agent_id: string | null;
  provider_session_id: string | null;
  repository_id: string | null;
  repository_path: string | null;
  repository_remote: string | null;
  workspace_id: string | null;
  workspace_path: string | null;
  branch: string | null;
  user_data_path: string;
  project_data_path: string | null;
  task_data_path: string | null;
  record_path: string;
  prompt_hint: string | null;
  /** KAI-152: what task matching found, when it ran and named a task. */
  match?: TaskMatch;
}

export interface PlacementService {
  /** Validates a KSP body, then resolves. */
  handle(body: Record<string, unknown>, role: string): Promise<object>;
  /**
   * `sent` is the KSP body as the client sent it: its input_hash is the hash of that body
   * (M4 section 7.3 rule 3, KAI-156). Absent (kairosd's own placements), the normalized request is hashed.
   */
  resolve(request: PlacementRequest, role: string, sent?: Record<string, unknown>): Promise<{ record: PlacementRecord; receipt: object }>;
}

export interface PlacementOptions {
  support: string;
  gitPath: string;
  env: Record<string, string | undefined>;
  now?: () => number;
  /** KAI-152: the task matcher a launch that would create a task asks first. Absent: no matching. */
  matcher?: TaskMatcher;
  trace?: (event: string, fields: object) => void;
}

interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const reject = (message: string, field?: string): never => failWith(kspError("E_INVALID_ARGUMENT", message, field === undefined ? undefined : { field }));

/** A command_id for the placement a session.create runs, derived so a retry derives the same one. */
export function placementCommandId(sessionCommandId: string): string {
  const hex = createHash("sha256").update(`kairos-placement:${sessionCommandId}`).digest("hex");
  const time = sessionCommandId.replace(/-/g, "").slice(0, 12);
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const raw = `${time}7${hex.slice(0, 3)}${variant}${hex.slice(17, 32)}`;
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20, 32)}`;
}

/** The placement.resolve body fields input_hash covers, as the client sent them (KAI-156). */
const PLACEMENT_FIELDS = ["cwd", "project_id", "prompt", "task_id", "provider_session_id", "create", "match"] as const;

export function placementBody(raw: Record<string, unknown>): PlacementRequest {
  const commandId = raw["command_id"];
  if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return reject("command_id must be a lowercase UUIDv7", "command_id");
  const rawCwd = raw["cwd"] ?? null;
  const projectId = raw["project_id"] ?? null;
  if (projectId !== null && (typeof projectId !== "string" || !UUID.test(projectId))) return reject("project_id must be a lowercase UUID", "project_id");
  if (rawCwd === null && projectId === null) return reject("placement needs cwd or project_id", "cwd");
  if (rawCwd !== null && (typeof rawCwd !== "string" || rawCwd.length === 0 || rawCwd.length > 4096 || !isAbsolute(rawCwd) || rawCwd.includes("\0"))) return reject("cwd must be an absolute path", "cwd");
  const cwd = rawCwd as string | null;
  const prompt = raw["prompt"] ?? "";
  if (typeof prompt !== "string" || prompt.length > 65_536) return reject("prompt must be a string of at most 65,536 characters", "prompt");
  const optional = (field: string, max: number): string | null => {
    const v = raw[field];
    if (v === undefined || v === null) return null;
    return typeof v === "string" && v.trim().length > 0 && v.length <= max ? v : reject(`${field} must be a nonblank string of at most ${max} characters`, field);
  };
  const create = raw["create"] ?? true;
  if (typeof create !== "boolean") return reject("create must be a boolean", "create");
  const match = raw["match"];
  if (match !== undefined && typeof match !== "boolean") return reject("match must be a boolean", "match");
  return { command_id: commandId, cwd, ...(match === undefined ? {} : { match }), ...(projectId === null ? {} : { project_id: projectId as string }), prompt, task: optional("task_id", 64), provider_session_id: optional("provider_session_id", 256), create };
}

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof GitError) return failWith(kspError(error.code, error.message, error.details));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (e.code?.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused placement", e.details));
  throw error;
}

/** Creates `relative` under the support root as an empty 0600 file unless it exists. Refuses symlinks. */
async function ensureFile(support: string, relative: string): Promise<string> {
  const checked = await checkPath(support, relative);
  if (!checked.ok) return failWith(kspError("E_IO", `${relative}: ${checked.reason}`, { path: relative, reason_code: checked.code }));
  try {
    const handle = await open(checked.absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return checked.absolute;
}

/** Writes the record through a 0600 temp and a rename, so a reader never sees a torn record. */
async function writeRecord(support: string, relative: string, record: PlacementRecord): Promise<void> {
  const checked = await checkPath(support, relative);
  if (!checked.ok) return failWith(kspError("E_IO", `${relative}: ${checked.reason}`, { path: relative, reason_code: checked.code }));
  const temp = `${checked.absolute}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(temp, checked.absolute);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export function createPlacementService(storage: PlacementStorage, options: PlacementOptions): PlacementService {
  const git = new Git({ gitPath: options.gitPath, env: gitChildEnvironment(options.env, {}, null) });
  const support = options.support;
  const receipt = (id: string) => storage.query<ReceiptRow | null>("receipt.get", { command_id: id });
  const pending = new Map<string, Promise<void>>();
  const serial = async <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const previous = pending.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    pending.set(id, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (pending.get(id) === next) pending.delete(id);
    }
  };

  async function origin(path: string): Promise<string | null> {
    const run = await git.run(["config", "--get", "remote.origin.url"], { cwd: path, read: true });
    return run.code === 0 && run.stdout.trim().length > 0 ? run.stdout.trim() : null;
  }

  /** The working directory's repository, or null when it is in none (or Git cannot read it). */
  async function cwdRepository(cwd: string): Promise<CwdRepository | null> {
    const dirs = await git.run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd, read: true });
    if (dirs.code !== 0) return null;
    const [toplevel, commonDir] = dirs.stdout.split("\n");
    if (!toplevel || !commonDir) return null;
    return { toplevel: await realpath(toplevel), common_dir: await realpath(commonDir), origin: await origin(cwd) };
  }

  type RepoRow = { repository_id: string; primary_path: string; project_ids: string[] };

  /**
   * KAI-099: the directory a project-named placement runs from, its one repository's primary
   * checkout. The desktop shows these refusals as M16 section 5's repository-choice messages.
   */
  function projectCwd(projectId: string, repos: readonly RepoRow[]): string {
    const owned = choosableRepositories(repos.filter((r) => r.project_ids.includes(projectId)));
    if (owned.length === 0) return reject("this project has no repository; add one first", "project_id");
    if (owned.length > 1) return reject("this project has several repositories; launch from the CLI in the checkout you want", "project_id");
    return owned[0]!.primary_path;
  }

  /** The realpath of a project-named placement's checkout, for a replay whose receipt predates `cwd` (N1). */
  async function replayCwd(request: PlacementRequest, decision: PlacementDecision): Promise<string> {
    const repos = await storage.query<RepoRow[]>("placement.repositories");
    const owned = request.project_id == null ? [] : choosableRepositories(repos.filter((r) => r.project_ids.includes(request.project_id!)));
    const path = decision.repository?.primary_path ?? (owned.length === 1 ? owned[0]!.primary_path : null);
    if (path === null) return reject("the project's repository checkout is no longer unique, so this placement cannot be replayed", "project_id");
    return realpath(path).catch(() => path);
  }

  async function facts(request: PlacementRequest): Promise<{ cwd: string; cwd_repository: CwdRepository | null; repository_origins: Record<string, string | null>; folder?: true }> {
    const repos = await storage.query<RepoRow[]>("placement.repositories");
    // KAI-327: a project without a repository places from its folder, which the launch makes if need be.
    // KAI-152: New Task's question which open task a prompt belongs to needs only the project, whatever its repositories.
    const asksMatch = request.match === true && !request.create;
    if (request.cwd === null && request.project_id != null && (asksMatch || realRepositories(repos.filter((r) => r.project_ids.includes(request.project_id!))).length === 0)) {
      const project = await storage.query<{ project_id: string; folder: string | null } | null>("project.repositories", { project_id: request.project_id });
      if (project !== null) return { cwd: projectFolder(support, project), cwd_repository: null, repository_origins: {}, folder: true };
    }
    // N2: a body naming both places from its own cwd; the domain rule checks it belongs to the project.
    const cwd = request.cwd ?? projectCwd(request.project_id!, repos);
    let real: string;
    try {
      real = await realpath(cwd);
    } catch {
      return reject(request.cwd === null ? "the project's repository checkout does not exist" : "cwd does not exist", request.cwd === null ? "project_id" : "cwd");
    }
    await git.requireSupported();
    const origins: Record<string, string | null> = {};
    for (const repo of repos) {
      try {
        origins[repo.repository_id] = await origin(repo.primary_path);
      } catch {
        origins[repo.repository_id] = null; // A missing checkout matches by common dir only.
      }
    }
    return { cwd: real, cwd_repository: await cwdRepository(real), repository_origins: origins, ...(request.folder === true ? { folder: true as const } : {}) };
  }

  async function record(request: PlacementRequest, decision: PlacementDecision, cwd: string | null): Promise<PlacementRecord> {
    const recordRel = join(PLACEMENT_DIR, `${request.command_id}.json`);
    const userData = await ensureFile(support, scopePath("user", "user"));
    const projectData = decision.project === null ? null : await ensureFile(support, scopePath("project", decision.project.project_id));
    const taskData = decision.task === null || decision.status === "blocked-conflict" ? null : await ensureFile(support, scopePath("task", decision.task.key));
    const prompt = request.prompt.trim();
    const out: PlacementRecord = {
      schema_version: 1,
      placement_id: request.command_id,
      generated_at: new Date((options.now ?? Date.now)()).toISOString(),
      status: decision.status,
      reason: decision.reason,
      message: decision.message,
      remediation: decision.remediation,
      // N1: a project-named placement records the realpath it ran from, on the first run and on every replay.
      cwd: request.cwd ?? decision.cwd ?? cwd ?? (await replayCwd(request, decision)),
      project_id: decision.project?.project_id ?? null,
      project_name: decision.project?.name ?? null,
      task_prefix: decision.project?.task_prefix ?? null,
      project_inbox: decision.project?.inbox ?? false,
      candidates: decision.candidates,
      task_id: decision.task?.task_id ?? null,
      task_key: decision.task?.key ?? null,
      task_title: decision.task?.title ?? null,
      task_created: decision.task?.created ?? false,
      agent_id: decision.agent_id,
      provider_session_id: request.provider_session_id,
      repository_id: decision.repository?.repository_id ?? null,
      repository_path: decision.repository?.primary_path ?? null,
      repository_remote: decision.repository?.remote ?? null,
      workspace_id: decision.workspace?.workspace_id ?? null,
      workspace_path: decision.workspace?.path ?? null,
      branch: decision.workspace?.branch ?? null,
      user_data_path: userData,
      project_data_path: projectData,
      task_data_path: taskData,
      record_path: join(support, recordRel),
      prompt_hint: prompt.length === 0 ? null : prompt.slice(0, 4000),
    };
    await writeRecord(support, recordRel, out);
    return out;
  }

  /**
   * KAI-152: the open task the matcher named, when the launch would otherwise create a task. Runs
   * only on a first resolve (a replay answers from its receipt), and any failure means no match.
   */
  async function matchFor(request: PlacementRequest, args: Record<string, unknown>): Promise<TaskMatch | null> {
    if (options.matcher === undefined || request.match === false || (!request.create && request.match !== true) || request.task !== null || request.provider_session_id !== null || request.prompt.trim() === "") return null;
    try {
      const scope = await storage.query<MatchScope | null>("placement.match_scope", { ...args, create: true });
      if (scope === null || scope.tasks.length === 0) return null;
      return await options.matcher.match(request.command_id, request.prompt, scope);
    } catch (error) {
      options.trace?.("placement.match_failed", { message: String((error as Error).message).slice(0, 200) });
      return null;
    }
  }

  const service: PlacementService = {
    async handle(body, role) {
      const request = placementBody(body);
      const { record: out, receipt: stamp } = await service.resolve(request, role, body);
      return { placement: out, receipt: stamp };
    },
    async resolve(request, role, sent) {
      try {
        // project_id joins the hash only when given, so receipts from cwd placements still replay.
        const hashed = { cwd: request.cwd, ...(request.project_id == null ? {} : { project_id: request.project_id }), prompt: request.prompt, task_id: request.task, provider_session_id: request.provider_session_id, create: request.create, ...(request.folder === true ? { folder: true } : {}) };
        // KAI-156: a client's receipt names the body it sent. The normalized form above (its
        // defaults filled in as null and true) was the hash before, so a receipt stored under it still replays.
        const normalized = inputHash(hashed);
        const hash = sent === undefined ? normalized : inputHash(Object.fromEntries(PLACEMENT_FIELDS.filter((field) => sent[field] !== undefined).map((field) => [field, sent[field]])));
        const meta: CommandMeta = { command_id: request.command_id, command_type: "placement.resolve", input_hash: hash, client_role: role };
        return await serial(meta.command_id, async () => {
          // The directory placement ran from; a replay of a project-named placement does not re-read it.
          let placedFrom: string | null = null;
          const answer = async (row: ReceiptRow, replayed: boolean, match: TaskMatch | null = null) => {
            if (row.command_type !== meta.command_type || (row.input_hash !== meta.input_hash && row.input_hash !== normalized)) {
              return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
            }
            const result = JSON.parse(row.result_json) as PlacementDecision;
            const stamp = { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed };
            return { record: { ...await record(request, result, placedFrom), ...(match === null ? {} : { match }) }, receipt: stamp };
          };
          const prior = await receipt(meta.command_id);
          if (prior !== null) return answer(prior, true);
          const mintedAt = Number.parseInt(meta.command_id.slice(0, 8) + meta.command_id.slice(9, 13), 16);
          const now = (options.now ?? Date.now)();
          if (mintedAt > now + 24 * 3_600_000) return reject("command_id is more than 24 hours in the future", "command_id");
          if (now - mintedAt > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
          const known = await facts(request);
          placedFrom = known.cwd;
          const args = { ...known, project_id: request.project_id ?? null, cwd_given: request.cwd !== null, prompt: request.prompt, task: request.task, provider_session_id: request.provider_session_id, create: request.create };
          const matched = await matchFor(request, args);
          let outcome: CommandOutcome;
          try {
            outcome = await storage.command("placement.resolve", { ...args, matched_task: request.create && matched?.join === true ? matched.task_id : null }, meta);
          } catch (error) {
            if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
            const committed = await receipt(meta.command_id);
            if (committed !== null) return answer(committed, true);
            return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request"));
          }
          if (!("result" in outcome)) throw new Error("placement must be an ordinary receipted transaction");
          const row = await receipt(meta.command_id);
          if (row === null) throw new Error("placement committed without its receipt");
          return answer(row, outcome.replayed, matched);
        });
      } catch (error) {
        return mapped(error);
      }
    },
  };
  return service;
}
