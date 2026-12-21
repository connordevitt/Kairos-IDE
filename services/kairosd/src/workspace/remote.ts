// M9 section 7.6 in kairosd (KAI-088 lane C): the explicit remote commands. Each runs only when a
// desktop or CLI user sends it; nothing here runs on a timer, at launch, or at startup, except
// recovery of an operation a stopped kairosd left open, and cleanup's remote step: after a cleanup
// deletes an integrated branch locally, a repository that opted in (HR1: C) also loses that branch
// on its remote, as the cleanup preview showed. Mutations are idempotent by command_id
// (M5 section 5.2) and journaled (M5 section 6.3): `remote.open` commits `applying` before Git or
// gh runs, and `remote.finish` writes the terminal phase and the receipt in one transaction.
// Refusals found by preflight (bad input, a protected branch, the opt-in off, gh missing or logged
// out, an unintegrated head) answer as KSP errors and open no operation.
import { isAbsolute } from "node:path";
import {
  Gh,
  Git,
  GitError,
  RepoMutex,
  assertAgentBranch,
  assertRemoteName,
  deleteRemoteBranch,
  fetchRemote,
  gitChildEnvironment,
  githubRepoOf,
  pushBranch,
  remoteHead,
  remoteUrl,
  requireOwnership,
  shortBranch,
  type CapturedEnvironment,
  type PrView,
  type RemoteRepo,
} from "@kairos/git";
import { inputHash, kspError, KSP_LIMITS } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import type { RemoteKind } from "./remote-module.js";

export { REMOTE_HANDLER_MODULE, REMOTE_MUTATIONS } from "./remote-register.js";
export const DEFAULT_REMOTE = "origin";
/** Each list in a fetch receipt keeps at most this many refs; the counts stay exact. */
export const FETCH_LIST_MAX = 200;

export interface RemoteStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/**
 * Outline 5.1's cleanup feeds opt-in remote deletion through this seam (lane B builds it): the
 * branches its plan deleted locally because they were integrated, each at its recorded tip.
 */
export interface IntegratedBranch {
  repository_id: string;
  workspace_id: string;
  task_id: string | null;
  branch: string;
  oid: string;
}
export interface IntegrationCheck {
  /** Replaces the default check: Git's `isIntegrated` (ancestor, `git cherry`, merge-tree) against `integrationTargets`. */
  isIntegrated?(repo: RemoteRepo, oid: string): Promise<boolean>;
}

/** What cleanup's `afterLocalRetire` passes (lane B's ExecuteResult, structurally): the items it trashed. */
export interface RetiredBatch {
  retired: readonly { workspace_id: string; repository_id: string; branch: string | null; branch_deleted: boolean }[];
}

/**
 * The refs that count as integrated, for cleanup (lane B's `integrationTargets` seam) and for the
 * remote delete: the repository's integration ref and its remote-tracking ref on `remote`, as the
 * last explicit fetch left it. Nothing fetches here; a target that does not resolve is skipped.
 */
export function integrationTargets(repository: { integration_ref: string }, remote: string = DEFAULT_REMOTE): string[] {
  const ref = repository.integration_ref;
  return ref.startsWith("refs/heads/") ? [ref, `refs/remotes/${remote}/${ref.slice("refs/heads/".length)}`] : [ref];
}

export interface RemoteOptions {
  storage: RemoteStorage;
  installId: string;
  gitPath: string;
  env: Record<string, string | undefined>;
  captured?: CapturedEnvironment;
  /** KAIROS_GH, or the first `gh` on the Git child environment's PATH. */
  ghPath?: string | null;
  /** The repository mutex the launch pipeline holds (section 4.1 rule 7). */
  mutex?: RepoMutex;
  integration?: IntegrationCheck;
  trace?: (event: string, fields: object) => void;
  now?: () => number;
}

export interface RemoteSource {
  mutate(type: string, body: Record<string, unknown>, role: string): Promise<object>;
  prView(body: Record<string, unknown>): Promise<object>;
  deleteIntegrated(branches: readonly IntegratedBranch[], options?: { remote?: string }): Promise<RemoteDeleteOutcome[]>;
  /**
   * Cleanup's preview: whether an integrated branch it deletes locally also gets the remote step.
   * True when the repository opted in, `remote` exists, and a remote-tracking ref shows the branch
   * there. Read-only and offline: no fetch, no ls-remote.
   */
  remoteStep(repositoryId: string, branch: string, remote?: string): Promise<boolean>;
  /**
   * KAI-189: cleanup's fetch before it judges integration on task completion: `fetch --prune` of
   * `remote` under the repository mutex, with the existing network timeout. Throws when the
   * remote does not exist or cannot be reached; cleanup then judges against the local refs.
   */
  refreshIntegration(repository: { primary_path: string; common_dir: string; integration_ref: string }, remote?: string): Promise<void>;
  /**
   * Cleanup's `afterLocalRetire`: queues `deleteIntegrated` for each retired branch cleanup deleted
   * locally that passes `remoteStep`, leased at its remote-tracking oid. Returns at once, so a slow
   * remote never holds the cleanup response or startup recovery; outcomes go to the trace.
   */
  afterLocalRetire(batch: RetiredBatch): void;
  /** Resolves when queued cleanup remote work has finished. */
  idle(): Promise<void>;
  /** Stop: queued cleanup remote work that has not started is dropped; a started one finishes or is recovered. */
  close(): void;
  recover(): Promise<number>;
}

export type RemoteDeleteOutcome =
  | { branch: string; workspace_id: string; outcome: "deleted" | "absent" }
  | { branch: string; workspace_id: string; outcome: "skipped"; reason: "opt_in_off" }
  | { branch: string; workspace_id: string; outcome: "refused"; code: string };

interface ReceiptRow { command_type: string; input_hash: string; result_json: string; committed_at: number }
interface AgentFacts {
  agent: { id: string; task_id: string; provider: string; title: string | null };
  task: { id: string; project_id: string; key: string; title: string; status: string } | null;
  workspace: { id: string; repository_id: string; task_id: string | null; kind: string; immutable_path: string; branch: string | null; base_oid: string | null; state: string; trash_path: string | null } | null;
  repository: { id: string; common_dir: string; primary_path: string; integration_ref: string; remote_branch_delete: number } | null;
  open_operation: { id: string; kind: string; phase: string } | null;
}
type Ready = AgentFacts & { workspace: NonNullable<AgentFacts["workspace"]> & { branch: string }; repository: NonNullable<AgentFacts["repository"]> };
type Finished = { result: Record<string, unknown>; event: { type: string; aggregate: { type: string; id: string }; payload: unknown } };
interface Plan {
  kind: RemoteKind;
  resource_id: string;
  task_id: string | null;
  common_dir: string;
  payload: Record<string, unknown>;
  run(): Promise<Finished>;
}

const FIELDS: Readonly<Record<string, readonly string[]>> = {
  "workspace.fetch": ["agent_id", "remote"],
  "workspace.push": ["agent_id", "remote"],
  "workspace.pr_create": ["agent_id", "remote", "title", "body"],
  "workspace.remote_delete": ["agent_id", "remote"],
  "repository.configure": ["repository_id", "remote_branch_delete"],
};

const reject = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const pick = (body: Record<string, unknown>, fields: readonly string[]) => Object.fromEntries(fields.filter((key) => Object.hasOwn(body, key)).map((key) => [key, body[key]]));
const isUuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const errorResult = (error: GitError | { code: string; message: string; details?: Record<string, unknown> }) => ({ error: { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) } });

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof GitError) return failWith(kspError(error.code, error.message, error.details));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (e.code === "S_CONFLICT") return failWith(kspError("E_IDEMPOTENCY_CONFLICT", e.message ?? "command_id reused"));
  if (e.code?.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the remote command", e.details));
  throw error;
}

function cap<T>(rows: T[]): T[] {
  return rows.slice(0, FETCH_LIST_MAX);
}

/** The pull request title and body from the task, when the user gives none (M9 section 7.6). */
export function prDefaults(facts: { task: AgentFacts["task"]; agent: AgentFacts["agent"]; branch: string }): { title: string; body: string } {
  const key = facts.task?.key ?? "task";
  const title = `${key}: ${facts.task?.title ?? facts.agent.title ?? facts.branch}`.slice(0, 256);
  const body = [
    `**Task:** ${key}${facts.task ? ` (${facts.task.title})` : ""}`,
    `**Agent:** ${facts.agent.id}${facts.agent.title ? ` (${facts.agent.title})` : ""}`,
    `**Branch:** \`${facts.branch}\``,
    "",
    "Opened with `kairos workspace pr`.",
    "",
  ].join("\n");
  return { title, body };
}

export function createRemoteSource(options: RemoteOptions): RemoteSource {
  const env = gitChildEnvironment(options.env, options.captured ?? {}, options.env["SSH_AUTH_SOCK"] ?? null);
  const git = new Git({ gitPath: options.gitPath, env });
  const mutex = options.mutex ?? new RepoMutex();
  const storage = options.storage;
  const trace = options.trace ?? (() => {});
  const now = options.now ?? Date.now;
  const ghPath = options.ghPath ?? options.env["KAIROS_GH"] ?? null;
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
    const stamp = { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed };
    const result = JSON.parse(row.result_json) as Record<string, unknown>;
    const error = result["error"] as { code: string; message: string; details?: Record<string, unknown> } | undefined;
    if (error !== undefined) return failWith(kspError(error.code, error.message, { ...error.details, receipt: stamp }));
    return { ...result, receipt: stamp };
  };
  const repoOf = (r: NonNullable<AgentFacts["repository"]>): RemoteRepo => ({ primary: r.primary_path, commonDir: r.common_dir, integrationRef: r.integration_ref });
  const integrated = (repo: RemoteRepo, remote: string = DEFAULT_REMOTE) => async (oid: string): Promise<boolean> =>
    options.integration?.isIntegrated !== undefined
      ? options.integration.isIntegrated(repo, oid)
      : (await git.isIntegrated(repo.primary, oid, integrationTargets({ integration_ref: repo.integrationRef }, remote))).integrated;
  /** The remote-tracking oid of an agent branch, or null when the branch rules, the remote, or the ref rule it out. */
  const tracked = async (repo: RemoteRepo, branch: string, remote: string): Promise<string | null> => {
    try {
      assertAgentBranch(branch, repo.integrationRef);
      await remoteUrl(git, repo, remote);
      return await git.refOid(repo.primary, `refs/remotes/${remote}/${branch}`);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      return null;
    }
  };
  let background: Promise<void> = Promise.resolve();
  let closed = false;
  const gh = async (cwd: string): Promise<Gh> => {
    if (ghPath !== null && ghPath !== "" && !isAbsolute(ghPath)) throw new GitError("E_GH_MISSING", "KAIROS_GH must be an absolute path");
    const found = Gh.detect(env, ghPath);
    await found.requireAuth(cwd);
    return found;
  };

  /** The agent's facts, with the workspace in one of `states` and a branch; otherwise a refusal. */
  async function facts(body: Record<string, unknown>, states: readonly string[]): Promise<Ready> {
    const agentId = body["agent_id"];
    if (!isUuid(agentId)) return reject("agent_id must be a lowercase UUID", { field: "agent_id" });
    const found = await storage.query<AgentFacts | null>("remote.agent", { agent_id: agentId });
    if (found === null) return failWith(kspError("E_NOT_FOUND", "no agent with that agent_id"));
    if (found.workspace?.kind === "folder") return failWith(kspError("E_WORKSPACE_UNAVAILABLE", "the agent works directly in a folder, so it has no branch of its own", { kind: "folder" }));
    if (found.workspace === null || found.repository === null) return failWith(kspError("E_NOT_FOUND", "the agent has no workspace"));
    if (found.workspace.kind !== "linked" || !states.includes(found.workspace.state) || found.workspace.branch === null) {
      return failWith(kspError("E_WORKSPACE_UNAVAILABLE", `the agent's workspace is ${found.workspace.state}`, { state: found.workspace.state }));
    }
    return found as Ready;
  }
  const remoteOf = (body: Record<string, unknown>): string => {
    const remote = body["remote"] ?? DEFAULT_REMOTE;
    if (typeof remote !== "string") return reject("remote must be a remote name", { field: "remote" });
    assertRemoteName(remote);
    return remote;
  };
  const owned = (f: Ready) => requireOwnership(git, { workspace_id: f.workspace.id, kind: f.workspace.kind, state: f.workspace.state, immutable_path: f.workspace.immutable_path, trash_path: f.workspace.trash_path, branch: f.workspace.branch }, { primary_path: f.repository.primary_path, common_dir: f.repository.common_dir }, options.installId, ["ready"]);

  /** Preflight for one mutation type: every refusal here happens before an operation exists. */
  async function plan(type: string, body: Record<string, unknown>): Promise<Plan> {
    if (type === "workspace.fetch") {
      const f = await facts(body, ["ready", "trashed"]);
      const remote = remoteOf(body);
      const repo = repoOf(f.repository);
      await remoteUrl(git, repo, remote);
      return {
        kind: "workspace.fetch", resource_id: f.repository.id, task_id: f.agent.task_id, common_dir: repo.commonDir,
        payload: { repository_id: f.repository.id, agent_id: f.agent.id, remote },
        run: async () => {
          const r = await fetchRemote(git, repo, remote);
          const result = { repository_id: f.repository.id, remote, counts: { created: r.created.length, updated: r.updated.length, pruned: r.pruned.length }, created: cap(r.created), updated: cap(r.updated), pruned: cap(r.pruned) };
          return { result, event: { type: "repository.fetched", aggregate: { type: "repository", id: f.repository.id }, payload: { repository_id: f.repository.id, remote, counts: result.counts } } };
        },
      };
    }
    if (type === "workspace.push") {
      const f = await facts(body, ["ready"]);
      const remote = remoteOf(body);
      const repo = repoOf(f.repository);
      assertAgentBranch(f.workspace.branch, repo.integrationRef);
      await owned(f);
      await remoteUrl(git, repo, remote);
      return {
        kind: "workspace.push", resource_id: f.workspace.id, task_id: f.agent.task_id, common_dir: repo.commonDir,
        payload: { workspace_id: f.workspace.id, agent_id: f.agent.id, remote, branch: f.workspace.branch },
        run: async () => {
          const r = await pushBranch(git, repo, { branch: f.workspace.branch, remote });
          const result = { workspace_id: f.workspace.id, ...r };
          return { result, event: { type: "workspace.pushed", aggregate: { type: "workspace", id: f.workspace.id }, payload: result } };
        },
      };
    }
    if (type === "workspace.pr_create") {
      const f = await facts(body, ["ready"]);
      const remote = remoteOf(body);
      const repo = repoOf(f.repository);
      assertAgentBranch(f.workspace.branch, repo.integrationRef);
      const base = shortBranch(repo.integrationRef);
      for (const field of ["title", "body"] as const) {
        const v = body[field];
        if (v !== undefined && (typeof v !== "string" || v.trim() === "" || v.length > (field === "title" ? 256 : 65_536))) reject(`${field} must be a nonblank string of at most ${field === "title" ? 256 : 65_536} characters`, { field });
      }
      await owned(f);
      const slug = githubRepoOf(await remoteUrl(git, repo, remote));
      const client = await gh(f.workspace.immutable_path);
      if ((await remoteHead(git, repo, remote, f.workspace.branch)) === null) {
        return reject("the agent branch is not on the remote yet; run kairos workspace push first", { branch: f.workspace.branch, remote });
      }
      const defaults = prDefaults({ task: f.task, agent: f.agent, branch: f.workspace.branch });
      const title = typeof body["title"] === "string" ? body["title"] : defaults.title;
      const text = typeof body["body"] === "string" ? body["body"] : defaults.body;
      return {
        kind: "workspace.pr_create", resource_id: f.workspace.id, task_id: f.agent.task_id, common_dir: repo.commonDir,
        payload: { workspace_id: f.workspace.id, agent_id: f.agent.id, remote, head: f.workspace.branch, base, repo: slug },
        run: async () => {
          const existing = await client.prView(f.workspace.immutable_path, { head: f.workspace.branch, repo: slug });
          let pr: PrView;
          let created = false;
          if (existing !== null && existing.state === "OPEN") pr = existing;
          else {
            pr = await client.prCreate(f.workspace.immutable_path, { base, head: f.workspace.branch, title, body: text, repo: slug });
            created = true;
          }
          const result = { workspace_id: f.workspace.id, branch: f.workspace.branch, created, pr };
          return { result, event: { type: "workspace.pr_opened", aggregate: { type: "workspace", id: f.workspace.id }, payload: { workspace_id: f.workspace.id, created, number: pr.number, url: pr.url, state: pr.state } } };
        },
      };
    }
    if (type === "workspace.remote_delete") {
      const f = await facts(body, ["ready", "trashed"]);
      const remote = remoteOf(body);
      const repo = repoOf(f.repository);
      if (f.repository.remote_branch_delete !== 1) throw new GitError("E_REMOTE_DELETE_OFF", "remote branch deletion is off for this repository; enable it with kairos project configure-repository", { repository_id: f.repository.id });
      assertAgentBranch(f.workspace.branch, repo.integrationRef);
      await remoteUrl(git, repo, remote);
      // The lease: the agent's local tip, or after cleanup deleted it, the last remote-tracking value.
      const expected = (await git.refOid(repo.primary, `refs/heads/${f.workspace.branch}`)) ?? (await git.refOid(repo.primary, `refs/remotes/${remote}/${f.workspace.branch}`));
      if (expected === null) return failWith(kspError("E_NOT_FOUND", "neither the agent branch nor its remote-tracking ref exists; fetch first", { branch: f.workspace.branch }));
      if (!(await integrated(repo, remote)(expected))) throw new GitError("E_NOT_INTEGRATED", "the agent branch is not integrated into the integration ref; it is kept", { branch: f.workspace.branch, expected_oid: expected });
      return {
        kind: "workspace.remote_delete", resource_id: f.workspace.id, task_id: f.agent.task_id, common_dir: repo.commonDir,
        payload: { workspace_id: f.workspace.id, agent_id: f.agent.id, remote, branch: f.workspace.branch, expected_oid: expected },
        run: async () => {
          const r = await deleteRemoteBranch(git, repo, { remote, branch: f.workspace.branch, expectedOid: expected, optedIn: true, isIntegrated: integrated(repo, remote) });
          const result = { workspace_id: f.workspace.id, ...r };
          return { result, event: { type: "workspace.remote_branch_deleted", aggregate: { type: "workspace", id: f.workspace.id }, payload: result } };
        },
      };
    }
    throw new Error(`unregistered remote mutation ${type}`);
  }

  /** An internal operation (no command, no receipt): cleanup's remote step. */
  async function execute(p: Plan): Promise<{ applied: boolean; result: Record<string, unknown> }> {
    const opened = await storage.apply("remote.open", { kind: p.kind, resource_id: p.resource_id, ...(p.task_id === null ? {} : { task_id: p.task_id }), payload: p.payload });
    return finish(p, (opened.result as { operation_id: string }).operation_id);
  }
  /** Runs the plan under the repository mutex and finishes its operation; with a command, the receipt too. */
  async function finish(p: Plan, operationId: string): Promise<{ applied: boolean; result: Record<string, unknown> }> {
    let done: Finished | null = null;
    let failure: GitError | { code: string; message: string; details?: Record<string, unknown> } | null = null;
    try {
      done = await mutex.run(p.common_dir, () => p.run());
    } catch (error) {
      if (error instanceof GitError) failure = error;
      else failure = { code: "E_INTERNAL", message: error instanceof Error ? error.message.slice(0, 300) : "remote command failed" };
    }
    const result = done !== null ? done.result : errorResult(failure!);
    await storage.apply("remote.finish", {
      operation_id: operationId,
      phase: done !== null ? "applied" : "failed",
      outcome: done !== null ? { ok: true } : { ok: false, code: failure!.code },
      result,
      ...(done !== null ? { event: done.event } : {}),
    });
    trace("workspace.remote", { kind: p.kind, operation_id: operationId, outcome: done !== null ? "applied" : "failed", code: failure?.code ?? null });
    return { applied: done !== null, result };
  }

  const source: RemoteSource = {
    async mutate(type, raw, role) {
      try {
        const fields = FIELDS[type];
        if (!fields) throw new Error(`unregistered remote mutation ${type}`);
        if (typeof raw["command_id"] !== "string" || !UUID_V7.test(raw["command_id"])) return reject("command_id must be a lowercase UUIDv7");
        const body = pick(raw, fields);
        const meta: CommandMeta = { command_id: raw["command_id"], command_type: type, input_hash: inputHash(body), client_role: role };
        return await serial(meta.command_id, async () => {
          const prior = await receipt(meta.command_id);
          if (prior !== null) return answer(prior, meta, true); // Lookup precedes time, Git, and gh checks.
          const open = await storage.query<{ id: string; phase: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: meta.command_id });
          if (open !== null) {
            if (open.command_type !== type || open.input_hash !== meta.input_hash) return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id belongs to an open operation", { operation_id: open.id }));
            return failWith(kspError("E_IN_PROGRESS", "this command already has an open operation", { operation_id: open.id, phase: open.phase }));
          }
          const mintedAt = Number.parseInt(meta.command_id.slice(0, 8) + meta.command_id.slice(9, 13), 16);
          const at = now();
          if (mintedAt > at + 24 * 3_600_000) return reject("command_id is more than 24 hours in the future");
          if (at - mintedAt > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt or open operation"));
          if (type === "repository.configure") {
            if (!isUuid(body["repository_id"])) return reject("repository_id must be a lowercase UUID", { field: "repository_id" });
            if (typeof body["remote_branch_delete"] !== "boolean") return reject("remote_branch_delete must be a boolean", { field: "remote_branch_delete" });
            const outcome = await storage.command("repository.configure", body, meta);
            if (!("result" in outcome)) throw new Error("repository.configure must be an ordinary receipted transaction");
            return answer((await receipt(meta.command_id))!, meta, outcome.replayed);
          }
          const p = await plan(type, body);
          const outcome = await storage.command("remote.open", { kind: p.kind, resource_id: p.resource_id, ...(p.task_id === null ? {} : { task_id: p.task_id }), payload: p.payload, command_id: meta.command_id }, meta);
          if ("result" in outcome) return answer((await receipt(meta.command_id))!, meta, true);
          await finish(p, outcome.pending.operation_id);
          const row = await receipt(meta.command_id);
          if (row === null) throw new Error("a remote command finished without its receipt");
          return answer(row, meta, false);
        });
      } catch (error) {
        return mapped(error);
      }
    },

    async prView(body) {
      try {
        const f = await facts(body, ["ready", "trashed", "missing"]);
        const remote = remoteOf(body);
        const repo = repoOf(f.repository);
        const slug = githubRepoOf(await remoteUrl(git, repo, remote));
        const cwd = f.workspace.state === "ready" ? f.workspace.immutable_path : repo.primary;
        const pr = await (await gh(cwd)).prView(cwd, { head: f.workspace.branch, repo: slug });
        return { workspace_id: f.workspace.id, branch: f.workspace.branch, pr };
      } catch (error) {
        return mapped(error);
      }
    },

    async deleteIntegrated(branches, opts = {}) {
      const remote = opts.remote ?? DEFAULT_REMOTE;
      const outcomes: RemoteDeleteOutcome[] = [];
      for (const b of branches) {
        const repository = await storage.query<NonNullable<AgentFacts["repository"]> | null>("remote.repository", { repository_id: b.repository_id });
        if (repository === null) {
          outcomes.push({ branch: b.branch, workspace_id: b.workspace_id, outcome: "refused", code: "E_NOT_FOUND" });
          continue;
        }
        if (repository.remote_branch_delete !== 1) {
          outcomes.push({ branch: b.branch, workspace_id: b.workspace_id, outcome: "skipped", reason: "opt_in_off" });
          continue;
        }
        const repo = repoOf(repository);
        try {
          assertAgentBranch(b.branch, repo.integrationRef);
          if (!(await integrated(repo, remote)(b.oid))) throw new GitError("E_NOT_INTEGRATED", "not integrated", { branch: b.branch });
        } catch (error) {
          outcomes.push({ branch: b.branch, workspace_id: b.workspace_id, outcome: "refused", code: (error as GitError).code ?? "E_INTERNAL" });
          continue;
        }
        const p: Plan = {
          kind: "workspace.remote_delete", resource_id: b.workspace_id, task_id: b.task_id, common_dir: repo.commonDir,
          payload: { workspace_id: b.workspace_id, remote, branch: b.branch, expected_oid: b.oid, source: "cleanup" },
          run: async () => {
            const r = await deleteRemoteBranch(git, repo, { remote, branch: b.branch, expectedOid: b.oid, optedIn: true, isIntegrated: integrated(repo, remote) });
            const result = { workspace_id: b.workspace_id, ...r };
            return { result, event: { type: "workspace.remote_branch_deleted", aggregate: { type: "workspace", id: b.workspace_id }, payload: result } };
          },
        };
        try {
          const done = await execute(p);
          outcomes.push(done.applied
            ? { branch: b.branch, workspace_id: b.workspace_id, outcome: done.result["deleted"] === true ? "deleted" : "absent" }
            : { branch: b.branch, workspace_id: b.workspace_id, outcome: "refused", code: String((done.result["error"] as { code: string }).code) });
        } catch (error) {
          outcomes.push({ branch: b.branch, workspace_id: b.workspace_id, outcome: "refused", code: (error as { code?: string }).code ?? "E_INTERNAL" });
        }
      }
      return outcomes;
    },

    async remoteStep(repositoryId, branch, remote = DEFAULT_REMOTE) {
      const repository = await storage.query<NonNullable<AgentFacts["repository"]> | null>("remote.repository", { repository_id: repositoryId });
      if (repository === null || repository.remote_branch_delete !== 1) return false;
      return (await tracked(repoOf(repository), branch, remote)) !== null;
    },

    async refreshIntegration(repository, remote = DEFAULT_REMOTE) {
      const repo: RemoteRepo = { primary: repository.primary_path, commonDir: repository.common_dir, integrationRef: repository.integration_ref };
      await remoteUrl(git, repo, remote);
      const fetched = await mutex.run(repo.commonDir, () => fetchRemote(git, repo, remote));
      trace("cleanup.fetched", { primary_path: repo.primary, remote, updated: fetched.updated.length, created: fetched.created.length, pruned: fetched.pruned.length });
    },

    afterLocalRetire(batch) {
      const items = batch.retired.filter((r): r is typeof r & { branch: string } => r.branch_deleted && r.branch !== null);
      if (items.length === 0 || closed) return;
      background = background.then(async () => {
        const branches: IntegratedBranch[] = [];
        for (const r of items) {
          if (closed) return;
          const repository = await storage.query<NonNullable<AgentFacts["repository"]> | null>("remote.repository", { repository_id: r.repository_id });
          if (repository === null || repository.remote_branch_delete !== 1) continue;
          // The lease is what the last fetch or push saw on the remote: the local branch is gone by now.
          const oid = await tracked(repoOf(repository), r.branch, DEFAULT_REMOTE);
          if (oid === null) continue;
          const ws = await storage.query<{ task_id: string | null } | null>("remote.workspace", { workspace_id: r.workspace_id });
          branches.push({ repository_id: r.repository_id, workspace_id: r.workspace_id, task_id: ws?.task_id ?? null, branch: r.branch, oid });
        }
        if (branches.length === 0 || closed) return;
        const outcomes = await source.deleteIntegrated(branches);
        trace("cleanup.remote", { outcomes });
      }).catch((error: unknown) => trace("cleanup.remote_failed", { message: error instanceof Error ? error.message.slice(0, 300) : "remote cleanup failed" }));
    },

    idle() {
      return background;
    },

    close() {
      closed = true;
    },

    /** Startup: a remote operation left `intended` or `applying` ends `failed` with an "outcome unknown" receipt. */
    async recover() {
      const open = await storage.query<{ id: string; kind: string; command_id: string | null }[]>("remote.open_operations");
      for (const op of open) {
        await storage.apply("remote.finish", {
          operation_id: op.id,
          phase: "failed",
          outcome: { ok: false, code: "E_GIT_FAILED", interrupted: true },
          result: errorResult({ code: "E_GIT_FAILED", message: "kairosd stopped while this remote command ran, so its outcome is unknown; inspect the remote, then run the command again with a new command_id", details: { interrupted: true, kind: op.kind } }),
        });
        trace("workspace.remote_recovered", { kind: op.kind, operation_id: op.id });
      }
      return open.length;
    },
  };
  return source;
}
