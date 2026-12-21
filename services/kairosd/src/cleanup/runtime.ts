// M9 sections 6.3, 6.4 and 7.3 (KAI-088 lane B): task-completion cleanup in kairosd. Preview is
// read-only and keeps its plan in memory for 10 minutes; execute re-validates each item, opens
// one journaled cleanup.execute with a workspace.cleanup child per item, and drives each child
// forward: archive, remove or trash the worktree, delete the integrated branch, end sessions. Every
// step commits `applying` first (M5 section 6.3 rule 2) and observes Git before acting, so the
// forward path and restart recovery are one function.
//
// KAI-317 (the maintainer, 2026-12-18; M9 section 6.4; replaces KAI-189's holds): a task is finished when it is
// resolved, cancelled or archived, and its worktrees go at once. With no uncommitted change the
// worktree is removed (`remove_worktree`): its commits are in the integration branch, or kept by
// its branch and an archive ref. With uncommitted changes they are committed to the archive ref,
// build output is deleted, and the folder goes to the Mac Trash (`move_to_trash`). Moving the task
// back to the queue restores the worktrees whose work was not integrated (restoreTask).
//
// Rules held here: the primary checkout is refused; a worktree a live session uses is refused;
// a branch another workspace claims or another worktree has checked out is kept; dirty or
// not-ancestor-merged work gets an archive ref before its worktree moves; only integrated
// branches are deleted, by compare-and-swap. Integration targets default to the repository's
// local integration ref; `integrationTargets`, `remoteStep` and `afterLocalRetire` are lane C's
// seam for fetched remote refs and opt-in remote branch deletion (shown in the preview).
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isLive } from "@kairos/domain";
import {
  GitError,
  archiveRef,
  checkOwnership,
  pathExists,
  samePath,
  slugOfWorktree,
  taskSlug,
  trashManifestPath,
  utcStamp,
  writeMarker,
  type Git,
  type IntegratedVia,
  type OwnershipCheck,
  type OwnershipObserved,
  type RepoMutex,
  type WorkspaceFacts,
  type WorktreeEntry,
} from "@kairos/git";
import { canonicalize, inputHash } from "@kairos/ksp/ksp";
import { trimRecordings } from "./recordings.js";
import type { CommandMeta, CommandOutcome } from "@kairos/storage";

/** M9 section 7.4 `[Proposed]`: a preview plan lives 10 minutes in memory. */
export const PLAN_LIFETIME_MS = 10 * 60_000;
/** KAI-317: ignored folders with these names are rebuilt by a build or an install, so they are deleted, not trashed. */
const BUILD_DIRS = new Set(["node_modules", "dist", "build", "target", ".turbo", ".next", ".vite"]);
/** A Trash move is a rename; longer means macOS is waiting for something nobody will answer. */
const TRASH_TIMEOUT_MS = 60_000;
/** M9 section 6: recovery waits up to 30 s for Git locks, then sends the operation to review. */
export const RECOVERY_LOCK_WAIT_MS = 30_000;

export const CLEANUP_HANDLER_MODULE = new URL("./module.js", import.meta.url).href;

export type Refusal = "R_PRIMARY" | "R_LIVE_SESSION" | "R_OWNERSHIP" | "R_OPEN_OPERATION" | "R_LOCKED" | "R_SUBMODULES" | "R_MISSING";
export type Step = "archive" | "remove_worktree" | "move_to_trash" | "delete_branch" | "delete_remote_branch" | "end_sessions";
/** KAI-317: a worktree with no uncommitted change is removed; one with changes is archived and trashed. */
export type Disposal = "remove" | "trash";

/** M9 section 7.3's CleanupItem, plus how the branch was found integrated and why a branch is kept. */
export interface CleanupItem {
  workspace_id: string;
  path: string;
  branch: string | null;
  head_oid: string | null;
  merged: boolean | null;
  integrated_via: IntegratedVia | null;
  branch_kept: null | "unintegrated" | "claimed";
  dirty: { staged: number; unstaged: number; untracked: number; conflicted: number } | null;
  steps: Step[];
  archive_ref: string | null;
  /** Always null since KAI-317 (the Mac Trash picks its own name); KSP requires the field. */
  trash_path: null;
  disposal: Disposal | null;
  sessions: { session_id: string; state: string }[];
  refused: Refusal | null;
}

/** What a workspace.cleanup child's recovery_payload holds (M9 section 6.3): the preview item and its context. */
export interface CleanupPayload {
  workspace_id: string;
  plan_id: string;
  repository_id: string;
  primary_path: string;
  common_dir: string;
  agent_id: string;
  task_id: string | null;
  path: string;
  /** Set only in payloads journaled before KAI-317, which moved worktrees to `.worktrees/.trash`. */
  trash_path?: string | null;
  branch: string | null;
  head_oid: string;
  dirty_hash: string;
  clean: boolean;
  merged: boolean;
  integrated_via: IntegratedVia | null;
  integration_targets: string[];
  steps: Step[];
  archive_ref: string | null;
  /** Set before createRef (clean: head_oid at intent; dirty: the snapshot, patched before the ref). */
  archive_oid: string | null;
  sessions: { session_id: string; state: string }[];
  disposal?: Disposal;
  /** KAI-317: the branch it had checked out (null: detached), when the agent left its own; `branch` is then never deleted. */
  off_branch?: { checked_out: string | null };
  /** KAI-317: cleaned because its task finished, so moving the task back to the queue restores it. */
  restore_on_reopen?: boolean;
}

export interface ExecuteItem {
  workspace_id: string;
  outcome: "done" | "skipped" | "review";
  code: string | null;
}

/** One retired workspace, for lane C's remote follow-up (fetch, remote branch deletion). */
export interface RetiredItem {
  workspace_id: string;
  repository_id: string;
  primary_path: string;
  branch: string | null;
  head_oid: string;
  merged: boolean;
  integrated_via: IntegratedVia | null;
  branch_deleted: boolean;
  archive_ref: string | null;
  archive_oid: string | null;
  trash_path: string | null;
  disposal: Disposal;
}

export interface ExecuteResult {
  plan_id: string;
  items: ExecuteItem[];
  retired: RetiredItem[];
}

export interface PurgeItem {
  workspace_id: string;
  outcome: "purged" | "held" | "review";
  code: string | null;
  /** Kept for older clients: now, since nothing is held (KAI-317). */
  purge_after: string;
}

interface Described {
  workspace: { id: string; repository_id: string; task_id: string | null; kind: string; immutable_path: string; branch: string | null; base_oid: string | null; state: string; trash_path: string | null };
  repository: { id: string; primary_path: string; common_dir: string; integration_ref: string } | null;
  agent_id: string | null;
  task: { id: string; key: string; status: string } | null;
  sessions: { id: string; state: string; ended: string | null; exit_json: string | null }[];
  open_operation: { id: string; kind: string; phase: string } | null;
  branch_claims: { id: string; task_id: string | null }[];
}

interface Planned {
  item: CleanupItem;
  dirty_hash: string | null;
  payload: CleanupPayload | null;
  /** R_MISSING because the repository itself is gone (KAI-189 root cause of "git worktree list exited null"). */
  repository_gone?: boolean;
}

/** The automatic path's preview options. */
export interface PreviewOptions {
  /** The cleanup runs because the task finished: reopening it restores what was not integrated. */
  finished?: boolean;
  /** Fetch each repository's remote first (`refresh`); repositories in this set were fetched already. */
  fetched?: Set<string>;
}

interface Plan {
  plan_id: string;
  plan_hash: string;
  created_at: number;
  scope: Scope;
  task_id: string | null;
  items: Planned[];
}

export type Scope = { task_id: string } | { repository_id: string } | { workspace_ids: string[] };

interface OperationRow {
  id: string;
  kind: string;
  phase: string;
  step: string | null;
  resource_id: string;
  recovery_payload: string;
  outcome_json: string | null;
  command_id: string | null;
}

export interface CleanupStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface CleanupOptions {
  storage: CleanupStorage;
  git: Git;
  /** Shared with launch provisioning: one Git mutation per repository at a time (M9 section 4.1 rule 7). */
  mutex: RepoMutex;
  installId: string;
  newId(): string;
  trace(event: string, fields: object): void;
  now?: () => number;
  /** Working directories of live sessions kairosd tracks outside SQLite (spike records). */
  liveCwds?: () => string[];
  /** Lane C seam: refs that count as integrated (default: the repository's local integration ref). */
  integrationTargets?: (repository: { id: string; primary_path: string; integration_ref: string }) => Promise<string[]> | string[];
  /** Lane C seam: runs after the parent commits, with the trashed items (for remote branch deletion). */
  afterLocalRetire?: (result: ExecuteResult) => Promise<void> | void;
  /**
   * Lane C seam: whether a branch this plan deletes locally also gets `delete_remote_branch`, so the
   * preview shows it. That step runs in `afterLocalRetire`, after the parent commits, never in a child.
   */
  remoteStep?: (repository: { id: string; primary_path: string; integration_ref: string }, branch: string) => Promise<boolean> | boolean;
  /**
   * Fault injection (tests): called at `intent`, `before:<step>` and `after:<step>` around each
   * external action, `before:item_done`, and `before:finish`. Throwing an InjectedCrash stops the
   * runtime as a kill would: nothing after it runs, and recovery on a new runtime resumes.
   */
  faultPoint?: (point: string, payload: CleanupPayload | PurgePayload | null) => Promise<void> | void;
  lockWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** KAI-159 D2: kairos-pty's recordings folder (<support>/recordings); unset, recordings are not trimmed. */
  recordingsDir?: string;
  /**
   * KAI-189: fetch the repository's remote before the automatic cleanup judges integration, so
   * work merged on the remote counts. It throws when there is no remote or it is unreachable;
   * cleanup then judges against the local refs.
   */
  refresh?: (repository: { id: string; primary_path: string; common_dir: string; integration_ref: string }) => Promise<unknown>;
  /** KAI-317: moves a folder to the system trash. Unset or refused: the folder is removed, its work being in the archive ref. */
  trash?: (path: string) => Promise<void>;
}

/** The Mac Trash through `/usr/bin/trash` (macOS 15+), which needs no Full Disk Access; undefined elsewhere. */
export function systemTrash(platform: string = process.platform, tool = "/usr/bin/trash"): ((path: string) => Promise<void>) | undefined {
  if (platform !== "darwin" || !existsSync(tool)) return undefined;
  return (path) => new Promise((resolve, reject) => {
    execFile(tool, [path], { timeout: TRASH_TIMEOUT_MS }, (error) => (error === null ? resolve() : reject(error)));
  });
}

/** One task's worktree to bring back (cleanup.restorable). */
interface Restorable {
  workspace_id: string;
  payload: string;
  outcome: string;
}

/** A finished task and whether a session of it still runs (cleanup.finished_tasks). */
interface FinishedTask {
  task_id: string;
  key: string;
  live: number;
}

export interface PurgePayload {
  workspace_id: string;
  primary_path: string;
  common_dir: string;
  trash_path: string;
  branch: string | null;
  head_oid: string | null;
  archive_ref: string | null;
  archive_oid: string | null;
  cleanup_operation_id: string;
}

/** Thrown by a test's faultPoint to simulate kairosd dying at that point. */
export class InjectedCrash extends Error {
  constructor(point: string) {
    super(`injected crash at ${point}`);
    this.name = "InjectedCrash";
  }
}

/** A refusal with a KSP code (M9 section 7). */
export class CleanupError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>, retryable = false) {
    super(message);
    this.name = "CleanupError";
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

type Review = { review: string; code: string; observed?: unknown };
const review = (code: string, reason: string, observed?: unknown): Review => ({ review: reason, code, ...(observed === undefined ? {} : { observed }) });
const isReview = (value: unknown): value is Review => typeof value === "object" && value !== null && "review" in value;

const liveSession = (row: { state: string; ended: string | null; exit_json: string | null }) => row.state === "created" || row.state === "starting" || isLive(row);
const inside = (dir: string, path: string) => dir === path || dir.startsWith(`${path}/`);
const HEX64 = /^[0-9a-f]{64}$/;

/** M9 section 7.3 `plan_hash`: SHA-256 of the RFC 8785 JSON of the items sorted by workspace_id, each with its dirty-state hash. */
export function planHash(items: readonly { item: CleanupItem; dirty_hash: string | null }[]): string {
  const sorted = [...items].sort((a, b) => (a.item.workspace_id < b.item.workspace_id ? -1 : a.item.workspace_id > b.item.workspace_id ? 1 : 0));
  return createHash("sha256").update(canonicalize(sorted.map((p) => ({ ...p.item, dirty_hash: p.dirty_hash })))).digest("hex");
}

export class CleanupRuntime {
  readonly #o: CleanupOptions;
  readonly #plans = new Map<string, Plan>();
  readonly #inflight = new Map<string, Promise<object>>();
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  #recovering = false;

  constructor(options: CleanupOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ---------------------------------------------------------------- preview (section 7.3)

  /** Read-only: no ref, worktree, file, or row changes. The plan lives in memory for 10 minutes. */
  async preview(scope: Scope, options: PreviewOptions = {}): Promise<{ plan_id: string; plan_hash: string; expires_at: string; items: CleanupItem[] }> {
    await this.#o.git.requireSupported();
    const params = "task_id" in scope ? { task_id: scope.task_id } : "repository_id" in scope ? { repository_id: scope.repository_id } : { workspace_ids: scope.workspace_ids };
    const found = await this.#o.storage.query<{ task: { id: string } | null; repository: { id: string } | null; items: Described[] }>("cleanup.scope", params);
    if ("task_id" in scope && found.task === null) throw new CleanupError("E_NOT_FOUND", "no task with that task_id", { task_id: scope.task_id });
    if ("repository_id" in scope && found.repository === null) throw new CleanupError("E_NOT_FOUND", "no repository with that repository_id", { repository_id: scope.repository_id });
    if ("workspace_ids" in scope && found.items.length !== new Set(scope.workspace_ids).size) throw new CleanupError("E_NOT_FOUND", "a workspace_id names no workspace");
    const now = this.#now();
    const planId = this.#o.newId();
    const utc = utcStamp(now);
    const items: Planned[] = [];
    // Preview is read-only, so one worktree list per repository serves every item.
    const lists = new Lists(this.#o.git);
    if (options.fetched !== undefined) await this.#refresh(found.items, options.fetched);
    for (const d of found.items) items.push(await this.#planItem(d, planId, utc, lists, options.finished === true));
    items.sort((a, b) => (a.item.workspace_id < b.item.workspace_id ? -1 : 1));
    const plan: Plan = { plan_id: planId, plan_hash: planHash(items), created_at: now, scope, task_id: "task_id" in scope ? scope.task_id : null, items };
    for (const [id, old] of this.#plans) if (now - old.created_at > PLAN_LIFETIME_MS) this.#plans.delete(id);
    this.#plans.set(planId, plan);
    return { plan_id: planId, plan_hash: plan.plan_hash, expires_at: new Date(now + PLAN_LIFETIME_MS).toISOString(), items: items.map((p) => p.item) };
  }

  /** KAI-189 D6: one fetch per repository per sweep, before integration is judged; failures only trace. */
  async #refresh(found: readonly Described[], fetched: Set<string>): Promise<void> {
    const refresh = this.#o.refresh;
    if (refresh === undefined) return;
    for (const d of found) {
      const repo = d.repository;
      if (repo === null || fetched.has(repo.id) || d.workspace.kind === "primary") continue;
      fetched.add(repo.id);
      if (!pathExists(repo.common_dir)) continue;
      try {
        await refresh(repo);
      } catch (error) {
        this.#o.trace("cleanup.fetch_skipped", { repository_id: repo.id, code: (error as { code?: string }).code ?? null, message: String((error as Error)?.message ?? error).slice(0, 300) });
      }
    }
  }

  async #targets(repo: { id: string; primary_path: string; integration_ref: string }): Promise<string[]> {
    return this.#o.integrationTargets === undefined ? [repo.integration_ref] : [...(await this.#o.integrationTargets(repo))];
  }

  async #planItem(d: Described, planId: string, utc: string, lists: Lists, finished: boolean): Promise<Planned> {
    const ws = d.workspace;
    const item: CleanupItem = {
      workspace_id: ws.id, path: ws.immutable_path, branch: ws.branch, head_oid: null, merged: null, integrated_via: null, branch_kept: null,
      dirty: null, steps: [], archive_ref: null, trash_path: null, disposal: null,
      sessions: d.sessions.filter((s) => s.ended === null).map((s) => ({ session_id: s.id, state: s.state })), refused: null,
    };
    const refused = (code: Refusal): Planned => ({ item: { ...item, refused: code }, dirty_hash: null, payload: null });
    if (ws.kind === "primary") return refused("R_PRIMARY");
    const repo = d.repository;
    if (repo === null || d.agent_id === null) return refused("R_OWNERSHIP");
    if (ws.state === "missing") return refused("R_MISSING");
    // KAI-189 root cause: Git spawned in a deleted repository fails with spawn ENOENT ("exited null").
    if (!pathExists(repo.common_dir)) return { ...refused("R_MISSING"), repository_gone: true };
    if (ws.state !== "ready" || d.open_operation !== null) return refused("R_OPEN_OPERATION");
    if (d.sessions.some(liveSession) || (this.#o.liveCwds?.() ?? []).some((cwd) => inside(cwd, ws.immutable_path))) return refused("R_LIVE_SESSION");
    const list = await lists.get(repo.common_dir);
    const dirs = pathExists(ws.immutable_path) ? await this.#o.git.gitDirs(ws.immutable_path) : null;
    const failed = await this.#ownership(ws.id, repo, { path: ws.immutable_path, trashed: false, branch: ws.branch, head: null }, { list, dirs });
    if (failed.includes("O1") || failed.includes("O3")) return refused("R_MISSING");
    // KAI-317: an agent that merged or detached left its own branch (O4). The owner marker (O5) still says
    // the worktree is Kairos's, so it is retired by what it holds; refusing it kept it forever.
    if (failed.some((check) => check !== "O4")) return refused("R_OWNERSHIP");
    const entry = list.find((w) => samePath(w.path, ws.immutable_path));
    if (entry?.locked === true) return refused("R_LOCKED");
    const offBranch = failed.length > 0 ? { checked_out: entry?.branch?.replace(/^refs\/heads\//, "") ?? null } : undefined;
    if (await this.#o.git.hasSubmodules(ws.immutable_path, dirs)) return refused("R_SUBMODULES");
    const fp = await this.#o.git.fingerprint(ws.immutable_path);
    if (fp.head === null) return refused("R_OWNERSHIP");
    const targets = await this.#targets(repo);
    const integration = await this.#o.git.isIntegrated(repo.primary_path, fp.head, targets);
    const ref = ws.branch === null ? null : `refs/heads/${ws.branch}`;
    const claimed = d.branch_claims.length > 0 || list.some((w) => !samePath(w.path, ws.immutable_path) && ref !== null && w.branch === ref);
    const slug = slugOfWorktree(repo.primary_path, ws.immutable_path) ?? taskSlug(d.task?.key, ws.task_id ?? planId);
    // Archive anything a branch deletion could make unreachable: dirty work, and commits that are
    // integrated only by patch or tree (cherry, squash). Ancestor-merged clean work needs none.
    const archive = !fp.clean || integration.via !== "ancestor";
    const deleteBranch = integration.integrated && !claimed && ws.branch !== null && offBranch === undefined;
    const remote = deleteBranch && this.#o.remoteStep !== undefined && (await this.#o.remoteStep(repo, ws.branch!));
    // KAI-317: what is committed needs no copy of its folder; only uncommitted changes are worth the Trash.
    const disposal: Disposal = fp.clean ? "remove" : "trash";
    const steps: Step[] = [
      ...(archive ? (["archive"] as const) : []), disposal === "remove" ? "remove_worktree" : "move_to_trash",
      ...(deleteBranch ? (["delete_branch"] as const) : []), ...(remote ? (["delete_remote_branch"] as const) : []), "end_sessions",
    ];
    const planned: CleanupItem = {
      ...item,
      head_oid: fp.head,
      merged: integration.integrated,
      integrated_via: integration.via,
      branch_kept: ws.branch === null || deleteBranch ? null : integration.integrated ? "claimed" : "unintegrated",
      dirty: fp.dirty,
      steps,
      archive_ref: archive ? archiveRef(slug, d.agent_id, utc, planId) : null,
      disposal,
    };
    const payload: CleanupPayload = {
      workspace_id: ws.id, plan_id: planId, repository_id: repo.id, primary_path: repo.primary_path, common_dir: repo.common_dir,
      agent_id: d.agent_id, task_id: ws.task_id, path: ws.immutable_path, branch: ws.branch,
      head_oid: fp.head, dirty_hash: fp.hash, clean: fp.clean, merged: integration.integrated, integrated_via: integration.via,
      integration_targets: targets, steps, archive_ref: planned.archive_ref, archive_oid: archive && fp.clean ? fp.head : null, sessions: planned.sessions,
      disposal, ...(offBranch === undefined ? {} : { off_branch: offBranch }), restore_on_reopen: finished && !(integration.integrated && fp.clean),
    };
    return { item: planned, dirty_hash: fp.hash, payload };
  }

  async #ownership(workspaceId: string, repo: { primary_path: string; common_dir: string }, where: { path: string; trashed: boolean; branch: string | null; head: string | null }, observed: OwnershipObserved = {}): Promise<OwnershipCheck[]> {
    const facts: WorkspaceFacts = where.trashed
      ? { workspace_id: workspaceId, kind: "linked", state: "trashed", immutable_path: where.path, trash_path: where.path, branch: where.branch, detached_tip: where.head }
      : { workspace_id: workspaceId, kind: "linked", state: "ready", immutable_path: where.path, trash_path: null, branch: where.branch };
    return checkOwnership(this.#o.git, facts, repo, this.#o.installId, [where.trashed ? "trashed" : "ready"], observed);
  }

  // ---------------------------------------------------------------- execute (sections 6.3, 7.3)

  /**
   * `cleanup.execute`: idempotent by command_id through the receipt. The plan_hash must match the
   * stored plan, or nothing runs. Each item is re-validated; a drifted item is skipped R_DRIFT.
   */
  async execute(body: Record<string, unknown>, clientRole: string, uuid: RegExp): Promise<object> {
    const commandId = body["command_id"];
    if (typeof commandId !== "string" || !uuid.test(commandId)) throw new CleanupError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7", { field: "command_id" });
    const planId = body["plan_id"];
    const hash = body["plan_hash"];
    if (typeof planId !== "string" || planId === "") throw new CleanupError("E_INVALID_ARGUMENT", "plan_id is required", { field: "plan_id" });
    if (typeof hash !== "string" || !HEX64.test(hash)) throw new CleanupError("E_INVALID_ARGUMENT", "plan_hash must be 64 lowercase hex digits", { field: "plan_hash" });
    const meta: CommandMeta = { command_id: commandId, command_type: "cleanup.execute", input_hash: inputHash({ plan_id: planId, plan_hash: hash }), client_role: clientRole };
    const running = this.#inflight.get(commandId);
    if (running !== undefined) return running;
    const work = this.#executeOnce(meta, planId, hash);
    this.#inflight.set(commandId, work);
    try {
      return await work;
    } finally {
      this.#inflight.delete(commandId);
    }
  }

  async #receipt(meta: CommandMeta): Promise<object | null> {
    const row = await this.#o.storage.query<{ command_type: string; input_hash: string; result_json: string; committed_at: number } | null>("receipt.get", { command_id: meta.command_id });
    if (row === null) return null;
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) throw new CleanupError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() });
    return { ...(JSON.parse(row.result_json) as object), receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed: true } };
  }

  async #executeOnce(meta: CommandMeta, planId: string, hash: string): Promise<object> {
    const prior = await this.#receipt(meta);
    if (prior !== null) return prior;
    const open = await this.#o.storage.query<{ id: string; phase: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: meta.command_id });
    if (open !== null) {
      if (open.command_type !== meta.command_type || open.input_hash !== meta.input_hash) throw new CleanupError("E_IDEMPOTENCY_CONFLICT", "command_id belongs to an open operation", { operation_id: open.id });
      throw new CleanupError("E_IN_PROGRESS", "this cleanup is still running", { operation_id: open.id, phase: open.phase }, true);
    }
    const plan = this.#plans.get(planId);
    if (plan === undefined) throw new CleanupError("E_PLAN_UNKNOWN", "no plan with that plan_id; preview again", { plan_id: planId });
    if (this.#now() - plan.created_at > PLAN_LIFETIME_MS) throw new CleanupError("E_PLAN_EXPIRED", "the plan is older than 10 minutes; preview again", { plan_id: planId });
    if (plan.plan_hash !== hash) throw new CleanupError("E_PLAN_MISMATCH", "plan_hash differs from the stored plan's; nothing ran", { plan_id: planId });
    const result = await this.#run(plan, meta);
    const fresh = await this.#receipt(meta);
    return fresh === null ? result : { ...fresh, receipt: { ...(fresh as { receipt: object }).receipt, replayed: false } };
  }

  async #run(plan: Plan, meta: CommandMeta): Promise<ExecuteResult> {
    const skipped: { workspace_id: string; code: string }[] = [];
    const runnable: Planned[] = [];
    const lists = new Lists(this.#o.git);
    for (const p of plan.items) {
      if (p.item.refused !== null || p.payload === null) skipped.push({ workspace_id: p.item.workspace_id, code: p.item.refused ?? "R_OWNERSHIP" });
      else if (await this.#drifted(p, lists)) skipped.push({ workspace_id: p.item.workspace_id, code: "R_DRIFT" });
      else runnable.push(p);
    }
    const outcome = await this.#o.storage.command("cleanup.intent", {
      plan_id: plan.plan_id, plan_hash: plan.plan_hash, scope: plan.scope, task_id: plan.task_id,
      items: runnable.map((p) => ({ workspace_id: p.item.workspace_id, payload: p.payload })), skipped,
    }, meta);
    if (!("pending" in outcome)) throw new Error("cleanup.intent must be journaled");
    this.#o.trace("cleanup.intent", { operation_id: outcome.pending.operation_id, plan_id: plan.plan_id, items: runnable.length, skipped: skipped.length });
    await this.#o.faultPoint?.("intent", null);
    return this.#drive(outcome.pending.operation_id);
  }

  /** Rule 5's second check: head, dirty hash, live sessions, and ownership against the preview. */
  async #drifted(p: Planned, lists: Lists): Promise<boolean> {
    const d = await this.#o.storage.query<Described | null>("cleanup.workspace", { workspace_id: p.item.workspace_id });
    if (d === null || d.repository === null || d.workspace.state !== "ready" || d.open_operation !== null) return true;
    if (d.sessions.some(liveSession) || (this.#o.liveCwds?.() ?? []).some((cwd) => inside(cwd, d.workspace.immutable_path))) return true;
    const sessions = d.sessions.filter((s) => s.ended === null).map((s) => ({ session_id: s.id, state: s.state }));
    if (canonicalize(sessions) !== canonicalize(p.item.sessions)) return true;
    if ((await this.#ownership(d.workspace.id, d.repository, { path: d.workspace.immutable_path, trashed: false, branch: d.workspace.branch, head: null }, { list: await lists.get(d.repository.common_dir) })).some((check) => check !== "O4" || p.payload?.off_branch === undefined)) return true;
    const fp = await this.#o.git.fingerprint(d.workspace.immutable_path);
    return fp.head !== p.item.head_oid || fp.hash !== p.dirty_hash;
  }

  /** Drives every open child forward, then commits the parent with its receipt. Also the recovery path. */
  async #drive(parentId: string): Promise<ExecuteResult> {
    const got = await this.#o.storage.query<{ parent: OperationRow; children: OperationRow[] } | null>("cleanup.get", { operation_id: parentId });
    if (got === null) throw new Error(`no cleanup.execute ${parentId}`);
    const parentPayload = JSON.parse(got.parent.recovery_payload) as { plan_id: string; skipped?: { workspace_id: string; code: string }[] };
    const items: ExecuteItem[] = (parentPayload.skipped ?? []).map((s) => ({ workspace_id: s.workspace_id, outcome: "skipped", code: s.code }));
    const retired: RetiredItem[] = [];
    for (const child of got.children) {
      const payload = JSON.parse(child.recovery_payload) as CleanupPayload;
      let end: { outcome: "done" | "review"; code: string | null; outcome_json?: Record<string, unknown> };
      if (child.phase === "applied") end = { outcome: "done", code: null, outcome_json: JSON.parse(child.outcome_json ?? "{}") as Record<string, unknown> };
      else if (["intended", "applying", "compensating"].includes(child.phase)) end = await this.#o.mutex.run(payload.common_dir, () => this.#runChild(child, payload));
      else end = { outcome: "review", code: (JSON.parse(child.outcome_json ?? "{}") as { code?: string }).code ?? "R_REVIEW" };
      items.push({ workspace_id: payload.workspace_id, outcome: end.outcome, code: end.code });
      if (end.outcome === "done") {
        const o = end.outcome_json ?? {};
        retired.push({
          workspace_id: payload.workspace_id, repository_id: payload.repository_id, primary_path: payload.primary_path, branch: payload.branch, head_oid: payload.head_oid,
          merged: payload.merged, integrated_via: payload.integrated_via, branch_deleted: o["branch_deleted"] === true,
          archive_ref: (o["archive_ref"] as string | null | undefined) ?? null, archive_oid: (o["archive_oid"] as string | null | undefined) ?? null, trash_path: payload.trash_path ?? null,
          disposal: payload.disposal ?? "trash",
        });
      }
    }
    items.sort((a, b) => (a.workspace_id < b.workspace_id ? -1 : 1));
    const result: ExecuteResult = { plan_id: parentPayload.plan_id, items, retired };
    await this.#o.faultPoint?.("before:finish", null);
    await this.#o.storage.apply("cleanup.finish", { operation_id: parentId, result });
    this.#o.trace("cleanup.finished", { operation_id: parentId, done: retired.length, review: items.filter((i) => i.outcome === "review").length, skipped: items.filter((i) => i.outcome === "skipped").length });
    if (this.#o.afterLocalRetire !== undefined && retired.length > 0) {
      try {
        await this.#o.afterLocalRetire(result);
      } catch (error) {
        this.#o.trace("cleanup.after_local_retire_failed", { operation_id: parentId, message: (error as Error).message });
      }
    }
    return result;
  }

  async #advance(op: { id: string; phase: string; step: string | null }, step: string, patch?: Record<string, unknown>): Promise<void> {
    await this.#o.storage.apply("cleanup.advance", { operation_id: op.id, phase: "applying", step, parent_phase: "applying", ...(patch === undefined ? {} : { payload_patch: patch }) });
    op.phase = "applying";
    op.step = step;
  }

  async #runChild(row: OperationRow, p: CleanupPayload): Promise<{ outcome: "done" | "review"; code: string | null; outcome_json?: Record<string, unknown> }> {
    const op = { id: row.id, phase: row.phase, step: row.step };
    // end_sessions commits with item_done; delete_remote_branch runs after the parent (afterLocalRetire).
    const steps: string[] = p.steps.filter((s) => s !== "end_sessions" && s !== "delete_remote_branch");
    const at = op.phase === "intended" || op.step === null ? 0 : Math.max(0, steps.indexOf(op.step));
    let branchDeleted = false;
    for (let i = at; i < steps.length; i += 1) {
      const step = steps[i]!;
      if (!(op.phase === "applying" && op.step === step)) await this.#advance(op, step);
      let end: Review | "done" | "branch_deleted";
      try {
        end = await this.#step(step, op, p);
      } catch (error) {
        if (error instanceof InjectedCrash) throw error;
        end = review(error instanceof GitError ? error.code : "E_GIT_FAILED", `${step} failed: ${(error as Error).message}`);
      }
      if (isReview(end)) {
        await this.#o.storage.apply("cleanup.review", { operation_id: op.id, reason: end.review, code: end.code, observed: end.observed ?? null });
        this.#o.trace("cleanup.review", { operation_id: op.id, step, code: end.code, reason: end.review });
        return { outcome: "review", code: end.code };
      }
      if (end === "branch_deleted") branchDeleted = true;
    }
    // A resumed delete_branch step re-reads the ref and reports "branch_deleted" once it is gone,
    // so branchDeleted holds on every path through the loop.
    const outcome = { archive_ref: p.archive_ref, archive_oid: p.archive_oid, trash_path: p.trash_path ?? null, branch_deleted: branchDeleted, integrated_via: p.integrated_via, head_oid: p.head_oid, disposal: p.disposal ?? "trash" };
    await this.#o.faultPoint?.("before:item_done", p);
    await this.#o.storage.apply("cleanup.item_done", { operation_id: op.id, outcome });
    removeEmptyParents(p.path, join(p.primary_path, ".worktrees"));
    return { outcome: "done", code: null, outcome_json: outcome };
  }

  /** Recovery waits for Git locks a crashed kairosd's child may still hold (M9 section 6). */
  async #waitLocks(paths: string[]): Promise<boolean> {
    if (!this.#recovering) return true;
    const deadline = this.#now() + (this.#o.lockWaitMs ?? RECOVERY_LOCK_WAIT_MS);
    while (paths.some((p) => existsSync(p))) {
      if (this.#now() >= deadline) return false;
      await this.#sleep(100);
    }
    return true;
  }

  async #locate(p: { common_dir: string; path?: string; trash_path?: string | null }): Promise<{ list: WorktreeEntry[]; src: WorktreeEntry | undefined; dst: WorktreeEntry | undefined }> {
    const list = await this.#o.git.worktreeList(p.common_dir);
    return { list, src: p.path === undefined ? undefined : list.find((w) => samePath(w.path, p.path!) && pathExists(w.path)), dst: p.trash_path == null ? undefined : list.find((w) => samePath(w.path, p.trash_path!) && pathExists(w.path)) };
  }

  /** Every step's first check (section 6.3 recovery row 1): ownership, then head and dirty hash unchanged. */
  async #unchanged(p: CleanupPayload, list: readonly WorktreeEntry[]): Promise<Review | null> {
    const dirs = await this.#o.git.gitDirs(p.path);
    const locks = [join(p.common_dir, "packed-refs.lock"), ...(dirs === null ? [] : [join(dirs.gitDir, "index.lock"), join(dirs.gitDir, "HEAD.lock")]), ...(p.branch === null ? [] : [join(p.common_dir, "refs", "heads", `${p.branch}.lock`)])];
    if (!(await this.#waitLocks(locks))) return review("E_GIT_LOCKED", "a Git lock persisted past the 30 s recovery wait", { locks: locks.filter((l) => existsSync(l)) });
    const failed = (await this.#ownership(p.workspace_id, { primary_path: p.primary_path, common_dir: p.common_dir }, { path: p.path, trashed: false, branch: p.branch, head: p.head_oid }, { list, dirs })).filter((check) => check !== "O4" || p.off_branch === undefined);
    if (failed.length > 0) return review("E_OWNERSHIP", `ownership checks ${failed.join(", ")} failed`, { failed });
    const fp = await this.#o.git.fingerprint(p.path);
    if (fp.head !== p.head_oid || fp.hash !== p.dirty_hash) return review("R_DRIFT", "the worktree changed since the preview", { head: fp.head });
    return null;
  }

  async #step(step: string, op: { id: string; phase: string; step: string | null }, p: CleanupPayload): Promise<Review | "done" | "branch_deleted"> {
    const repo = { primary: p.primary_path, commonDir: p.common_dir };
    const { list, src, dst } = await this.#locate(p);
    switch (step) {
      case "archive": {
        if (src === undefined || p.archive_ref === null) return review("R_REVIEW", "the worktree is not at its path before archiving", { src: src !== undefined, dst: dst !== undefined });
        const changed = await this.#unchanged(p, list);
        if (changed !== null) return changed;
        const current = await this.#o.git.refOid(p.primary_path, p.archive_ref);
        if (current !== null) return current === p.archive_oid ? "done" : review("R_ARCHIVE_MOVED", "the archive ref points at another commit", { found: current });
        let oid = p.head_oid;
        if (!p.clean) {
          oid = (await this.#o.git.snapshot(p.path, `kairos archive: uncommitted work of workspace ${p.workspace_id} (plan ${p.plan_id})`)).oid;
          await this.#advance(op, "archive", { archive_oid: oid });
        }
        p.archive_oid = oid;
        await this.#o.faultPoint?.("before:archive", p);
        try {
          await this.#o.git.createRef(repo, p.archive_ref, oid);
        } catch (error) {
          if (error instanceof GitError && error.details?.["error_class"] === "ref_moved") return review("R_ARCHIVE_MOVED", "the archive ref appeared at another commit", error.details);
          throw error;
        }
        await this.#o.faultPoint?.("after:archive", p);
        return "done";
      }
      case "remove_worktree": {
        // `worktree remove --force` runs only after the head and the dirty hash match the preview (no
        // uncommitted or untracked change), with the repository mutex held. The commits are safe first:
        // the archive ref holds them, or the integration branch does.
        if (src !== undefined) {
          const changed = await this.#unchanged(p, list);
          if (changed !== null) return changed;
          if (p.archive_ref !== null && (await this.#o.git.refOid(p.primary_path, p.archive_ref)) !== p.archive_oid) return review("R_ARCHIVE_MOVED", "the archive ref does not hold the recorded commit; nothing is removed without it");
          if (p.archive_ref === null && !(await this.#o.git.isIntegrated(p.primary_path, p.head_oid, p.integration_targets)).integrated) return review("R_UNINTEGRATED", "the work is no longer integrated; nothing is removed");
          await this.#o.faultPoint?.("before:remove_worktree", p);
          await this.#o.git.worktreeRemove(repo, p.path);
          await this.#o.faultPoint?.("after:remove_worktree", p);
          return "done";
        }
        // Resumed after the removal: Git no longer lists it and nothing is at the path.
        if (!pathExists(p.path) && !list.some((w) => samePath(w.path, p.path))) return "done";
        return review("R_REVIEW", "the worktree is registered but gone, or present but unregistered");
      }
      case "move_to_trash": {
        // Resumed after the move: nothing is at the path. (Before KAI-317 it moved to `.worktrees/.trash`, still registered.)
        if (!pathExists(p.path)) {
          await this.#o.git.worktreePrune(repo);
          return "done";
        }
        if (src === undefined) return review("R_REVIEW", "the worktree is present but unregistered");
        const changed = await this.#unchanged(p, list);
        if (changed !== null) return changed;
        if (p.archive_ref === null || (await this.#o.git.refOid(p.primary_path, p.archive_ref)) !== p.archive_oid) return review("R_ARCHIVE_MOVED", "the archive ref does not hold the recorded commit; nothing moves without it");
        await this.#o.faultPoint?.("before:move_to_trash", p);
        await this.#discard(repo, p.path);
        await this.#o.faultPoint?.("after:move_to_trash", p);
        return "done";
      }
      case "detach": {
        // Only in a cleanup journaled before KAI-317 and cut off by the upgrade: its worktree is in `.worktrees/.trash`.
        if (dst === undefined || p.trash_path == null || dst.head !== p.head_oid) return review("R_REVIEW", "the trashed worktree is not registered, or is on another commit");
        if (!dst.detached) await this.#o.git.detach(p.trash_path);
        return "done";
      }
      case "delete_branch": {
        if (p.branch === null) return "done";
        const ref = `refs/heads/${p.branch}`;
        const oid = await this.#o.git.refOid(p.primary_path, ref);
        if (oid === null) return "branch_deleted";
        if (oid !== p.head_oid) return review("R_BRANCH_MOVED", "someone committed to the branch after the preview", { found: oid });
        if (list.some((w) => w.branch === ref)) return review("R_BRANCH_CLAIMED", "a worktree has the branch checked out");
        if (!(await this.#o.git.isIntegrated(p.primary_path, oid, p.integration_targets)).integrated) return review("R_UNINTEGRATED", "the branch is no longer integrated; it is kept");
        await this.#o.faultPoint?.("before:delete_branch", p);
        await this.#o.git.deleteBranch(repo, p.branch, p.head_oid);
        await this.#o.faultPoint?.("after:delete_branch", p);
        return "branch_deleted";
      }
      default:
        return review("R_REVIEW", `unknown workspace.cleanup step ${step}`);
    }
  }

  /**
   * KAI-317: a worktree whose uncommitted work is in an archive ref. Its build output is deleted, so the
   * space is free at once, and the rest goes to the system trash. Without one, or when it refuses, the
   * folder is removed: a leftover is worse than losing a copy of what the archive ref holds.
   */
  async #discard(repo: { primary: string; commonDir: string }, path: string): Promise<void> {
    if (this.#o.trash !== undefined) {
      try {
        for (const dir of await this.#o.git.ignoredDirs(path)) if (BUILD_DIRS.has(basename(dir))) rmSync(join(path, dir), { recursive: true, force: true });
        await this.#o.trash(path);
      } catch (error) {
        this.#o.trace("cleanup.trash_refused", { path, message: String((error as Error)?.message ?? error).slice(0, 300) });
      }
    }
    if (pathExists(path)) await this.#o.git.worktreeRemove(repo, path);
    else await this.#o.git.worktreePrune(repo);
  }

  // ---------------------------------------------------------------- task trigger (M8 section 6.1, plan.md 2026-11-26)

  /**
   * A task finished: it was resolved, cancelled or archived (or the sweep found it so). Fetch, preview
   * its workspaces, execute the plan at once, then clear worktrees under its folder Kairos has no row for.
   */
  async cleanupTask(taskId: string, clientRole: string, uuid: () => string, pattern: RegExp, options: { fetched?: Set<string>; strays?: boolean } = {}): Promise<{ plan_id: string | null; items: ExecuteItem[]; retired: RetiredItem[] }> {
    await this.trimRecordings(taskId);
    const plan = await this.preview({ task_id: taskId }, { finished: true, fetched: options.fetched ?? new Set() });
    await this.#observeGone(plan.plan_id);
    let out: { plan_id: string | null; items: ExecuteItem[]; retired: RetiredItem[] };
    if (plan.items.length === 0) out = { plan_id: null, items: [], retired: [] };
    // Nothing runnable (every item refused): report the refusals without journaling an empty
    // cleanup, so the daily sweep of a task with a permanently refused worktree adds no rows.
    else if (plan.items.every((i) => i.refused !== null)) out = { plan_id: plan.plan_id, items: plan.items.map((i) => ({ workspace_id: i.workspace_id, outcome: "skipped" as const, code: i.refused })), retired: [] };
    else {
      const ran = (await this.execute({ command_id: uuid(), plan_id: plan.plan_id, plan_hash: plan.plan_hash }, clientRole, pattern)) as ExecuteResult;
      out = { plan_id: plan.plan_id, items: ran.items, retired: ran.retired };
    }
    if (options.strays !== false) await this.sweepStrays(taskId);
    return out;
  }

  /**
   * KAI-317: the task is back in the queue, so each worktree its finish removed with work that was not
   * integrated returns to its path: the branch at its commit, and any archived uncommitted changes as
   * uncommitted again. One that fails stays archived and is traced; a new agent can still start from the ref.
   */
  async restoreTask(taskId: string): Promise<{ restored: string[]; failed: string[] }> {
    const restored: string[] = [];
    const failed: string[] = [];
    for (const row of await this.#o.storage.query<Restorable[]>("cleanup.restorable", { task_id: taskId })) {
      const p = JSON.parse(row.payload) as CleanupPayload;
      const archived = (JSON.parse(row.outcome) as { archive_oid?: string | null }).archive_oid ?? null;
      try {
        const branch = p.off_branch === undefined ? p.branch : p.off_branch.checked_out;
        await this.#o.mutex.run(p.common_dir, async () => {
          const repo = { primary: p.primary_path, commonDir: p.common_dir };
          await this.#o.git.worktreeRestore(repo, p.path, branch, p.head_oid, p.clean ? null : archived);
          const dirs = await this.#o.git.gitDirs(p.path);
          if (dirs === null || p.task_id === null) throw new Error("the restored path is not a task's worktree");
          writeMarker(dirs.gitDir, { schema: 1, workspace_id: p.workspace_id, install_id: this.#o.installId, agent_id: p.agent_id, task_id: p.task_id });
          await this.#o.storage.apply("cleanup.restored", { workspace_id: p.workspace_id });
        });
        restored.push(p.workspace_id);
      } catch (error) {
        failed.push(p.workspace_id);
        this.#o.trace("cleanup.restore_failed", { workspace_id: p.workspace_id, archive_ref: p.archive_ref, message: String((error as Error)?.message ?? error).slice(0, 300) });
      }
    }
    if (restored.length > 0) this.#o.trace("cleanup.restored", { task_id: taskId, workspaces: restored });
    return { restored, failed };
  }

  /**
   * KAI-317: worktrees under `.worktrees/<task>/` that no workspace row names (an agent's hand-made
   * integration checkout, or Focus Queue's) go with their task by the same rule, once no session of it
   * runs. Without a task, every finished task's. Never throws.
   */
  async sweepStrays(taskId?: string): Promise<number> {
    let removed = 0;
    try {
      const { tasks, repositories, paths } = await this.#o.storage.query<{ tasks: FinishedTask[]; repositories: { primary_path: string; common_dir: string; integration_ref: string; id: string }[]; paths: string[] }>("cleanup.finished_tasks", taskId === undefined ? {} : { task_id: taskId });
      const slugs = new Set(tasks.filter((t) => t.live === 0).map((t) => taskSlug(t.key, t.task_id)));
      if (slugs.size === 0) return 0;
      const known = new Set(paths);
      const busy = this.#o.liveCwds?.() ?? [];
      for (const r of repositories) {
        if (!pathExists(r.common_dir)) continue;
        const root = join(r.primary_path, ".worktrees");
        for (const w of await this.#o.git.worktreeList(r.common_dir)) {
          const slug = inside(w.path, root) ? w.path.slice(root.length + 1).split("/")[0]! : "";
          if (!slugs.has(slug) || known.has(w.path) || w.locked || w.head === null || !pathExists(w.path) || busy.some((cwd) => inside(cwd, w.path))) continue;
          try {
            await this.#o.mutex.run(r.common_dir, () => this.#retireStray(r, slug, w.path));
            removed += 1;
          } catch (error) {
            this.#o.trace("cleanup.stray_failed", { path: w.path, message: String((error as Error)?.message ?? error).slice(0, 300) });
          }
        }
      }
    } catch (error) {
      this.#o.trace("cleanup.strays_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
    return removed;
  }

  async #retireStray(r: { id: string; primary_path: string; common_dir: string; integration_ref: string }, slug: string, path: string): Promise<void> {
    const repo = { primary: r.primary_path, commonDir: r.common_dir };
    const fp = await this.#o.git.fingerprint(path);
    if (fp.head === null) throw new Error("the worktree has no HEAD commit");
    const id = this.#o.newId();
    let ref: string | null = null;
    if (!fp.clean || (await this.#o.git.isIntegrated(r.primary_path, fp.head, await this.#targets(r))).via !== "ancestor") {
      ref = archiveRef(slug, id, utcStamp(this.#now()), id);
      await this.#o.git.createRef(repo, ref, fp.clean ? fp.head : (await this.#o.git.snapshot(path, `kairos archive: uncommitted work of ${slug} (${basename(path)})`)).oid);
    }
    if (fp.clean) await this.#o.git.worktreeRemove(repo, path);
    else await this.#discard(repo, path);
    removeEmptyParents(path, join(r.primary_path, ".worktrees"));
    this.#o.trace("cleanup.stray_removed", { path, head_oid: fp.head, archive_ref: ref, trashed: !fp.clean });
  }

  /**
   * KAI-189 root cause: a workspace whose repository was deleted is recorded `missing` (the M9
   * section 7.2 observation), so the sweep stops planning it; it used to fail every run.
   */
  async #observeGone(planId: string): Promise<void> {
    const plan = this.#plans.get(planId);
    for (const p of plan?.items ?? []) {
      if (p.repository_gone !== true || pathExists(p.item.path)) continue;
      try {
        await this.#o.storage.apply("workspace.observe_missing", { workspace_id: p.item.workspace_id, failed: ["repository_missing"] });
        this.#o.trace("cleanup.repository_missing", { workspace_id: p.item.workspace_id, path: p.item.path });
      } catch (error) {
        this.#o.trace("cleanup.observe_missing_failed", { workspace_id: p.item.workspace_id, message: (error as Error).message });
      }
    }
  }

  /**
   * KAI-159 D2: a resolved or cancelled task keeps the last 2 MiB of each session's recording.
   * Without a task, every closed task's sessions (the startup and daily sweep). Never throws.
   */
  async trimRecordings(taskId?: string): Promise<number> {
    const dir = this.#o.recordingsDir;
    if (dir === undefined) return 0;
    try {
      const ids = await this.#o.storage.query<string[]>("recordings.closed_sessions", taskId === undefined ? {} : { task_id: taskId });
      const trimmed = trimRecordings(dir, ids);
      for (const t of trimmed) this.#o.trace("recording.trimmed", { ...t, task_id: taskId ?? null });
      return trimmed.length;
    } catch (error) {
      this.#o.trace("recording.trim_failed", { task_id: taskId ?? null, message: (error as Error).message });
      return 0;
    }
  }

  // ---------------------------------------------------------------- purge (section 6.4)

  /** Empties `.worktrees/.trash`, where cleanups before KAI-317 put worktrees. Nothing is held any more. */
  async purgeExpired(): Promise<PurgeItem[]> {
    const rows = await this.#o.storage.query<{
      id: string; trash_path: string; branch: string | null; primary_path: string; common_dir: string; cleanup_operation_id: string; cleanup_outcome: string | null;
    }[]>("purge.candidates");
    const out: PurgeItem[] = [];
    const purgeAfter = new Date(this.#now()).toISOString();
    for (const row of rows) {
      const outcome = JSON.parse(row.cleanup_outcome ?? "{}") as { archive_ref?: string | null; archive_oid?: string | null; head_oid?: string | null };
      const payload: PurgePayload = {
        workspace_id: row.id, primary_path: row.primary_path, common_dir: row.common_dir, trash_path: row.trash_path, branch: row.branch,
        head_oid: outcome.head_oid ?? null, archive_ref: outcome.archive_ref ?? null, archive_oid: outcome.archive_oid ?? null, cleanup_operation_id: row.cleanup_operation_id,
      };
      let opId: string;
      try {
        opId = ((await this.#o.storage.apply("purge.intent", { workspace_id: row.id, payload })).result as { operation_id: string }).operation_id;
      } catch (error) {
        out.push({ workspace_id: row.id, outcome: "held", code: (error as { code?: string }).code ?? "E_OPERATION_OPEN", purge_after: purgeAfter });
        continue;
      }
      const end = await this.#o.mutex.run(row.common_dir, () => this.#drivePurge({ id: opId, phase: "intended", step: null }, payload));
      out.push({ workspace_id: row.id, outcome: end === null ? "purged" : "review", code: end?.code ?? null, purge_after: purgeAfter });
    }
    return out;
  }

  async #drivePurge(op: { id: string; phase: string; step: string | null }, p: PurgePayload): Promise<Review | null> {
    const steps = ["verify_archive", "remove"];
    const at = op.phase === "intended" || op.step === null ? 0 : Math.max(0, steps.indexOf(op.step));
    for (let i = at; i < steps.length; i += 1) {
      const step = steps[i]!;
      if (!(op.phase === "applying" && op.step === step)) {
        await this.#o.storage.apply("cleanup.advance", { operation_id: op.id, phase: "applying", step });
        op.phase = "applying";
        op.step = step;
      }
      let end: Review | null;
      try {
        end = await this.#purgeStep(step, p);
      } catch (error) {
        if (error instanceof InjectedCrash) throw error;
        end = review(error instanceof GitError ? error.code : "E_GIT_FAILED", `${step} failed: ${(error as Error).message}`);
      }
      if (end !== null) {
        await this.#o.storage.apply("cleanup.review", { operation_id: op.id, reason: end.review, code: end.code, observed: end.observed ?? null });
        this.#o.trace("purge.review", { operation_id: op.id, step, code: end.code });
        return end;
      }
    }
    rmSync(trashManifestPath(p.trash_path), { force: true });
    removeEmptyParents(p.trash_path, join(p.primary_path, ".worktrees", ".trash"));
    await this.#o.storage.apply("purge.done", { operation_id: op.id });
    return null;
  }

  async #purgeStep(step: string, p: PurgePayload): Promise<Review | null> {
    if (step === "verify_archive") {
      if (p.archive_ref === null) return null;
      const oid = await this.#o.git.refOid(p.primary_path, p.archive_ref);
      return oid !== null && oid === p.archive_oid ? null : review("R_ARCHIVE_MISSING", "the archive ref is missing or moved; nothing is removed", { found: oid });
    }
    const { list, dst } = await this.#locate({ common_dir: p.common_dir, trash_path: p.trash_path });
    const registered = list.some((w) => samePath(w.path, p.trash_path));
    if (dst === undefined && !registered && !pathExists(p.trash_path)) return null;
    if (dst === undefined) return review("R_REVIEW", "the trash path is present but unregistered, or registered but gone");
    const dirs = await this.#o.git.gitDirs(p.trash_path);
    if (!(await this.#waitLocks(dirs === null ? [] : [join(dirs.gitDir, "index.lock")]))) return review("E_GIT_LOCKED", "a Git lock persisted past the 30 s recovery wait");
    const failed = await this.#ownership(p.workspace_id, { primary_path: p.primary_path, common_dir: p.common_dir }, { path: p.trash_path, trashed: true, branch: p.branch, head: p.head_oid }, { list, dirs });
    if (failed.length > 0) return review("E_OWNERSHIP", `ownership checks ${failed.join(", ")} failed`, { failed });
    await this.#o.faultPoint?.("before:remove", p);
    await this.#o.git.worktreeRemove({ primary: p.primary_path, commonDir: p.common_dir }, p.trash_path);
    await this.#o.faultPoint?.("after:remove", p);
    return null;
  }

  // ---------------------------------------------------------------- restart (M5 section 6.4)

  /**
   * Startup step 7, after launch recovery: every open cleanup resumes forward and every open
   * purge resumes, each re-checking its preconditions first (M5 section 6.4).
   */
  async recover(): Promise<{ executes: number; purges: number }> {
    const open = await this.#o.storage.query<{ executes: { id: string }[]; purges: OperationRow[] }>("cleanup.open");
    this.#recovering = true;
    try {
      for (const e of open.executes) {
        try {
          await this.#drive(e.id);
        } catch (error) {
          if (error instanceof InjectedCrash) throw error;
          this.#o.trace("cleanup.recover_failed", { operation_id: e.id, message: (error as Error).message });
        }
      }
      for (const row of open.purges) {
        const p = JSON.parse(row.recovery_payload) as PurgePayload;
        await this.#o.mutex.run(p.common_dir, () => this.#drivePurge({ id: row.id, phase: row.phase, step: row.step }, p));
      }
    } finally {
      this.#recovering = false;
    }
    return { executes: open.executes.length, purges: open.purges.length };
  }

  /**
   * Startup step 10 and the daily run: finished tasks the trigger missed (a crash between the task
   * change and the cleanup, or a session that was live then) are cleaned, then worktrees without a
   * row, then what is left in the old trash.
   */
  async sweep(options: { clientRole?: string; uuid: () => string; pattern: RegExp }): Promise<{ swept: number; strays: number; purged: number }> {
    let swept = 0;
    const fetched = new Set<string>();
    for (const t of await this.#o.storage.query<{ task_id: string }[]>("cleanup.closed_tasks")) {
      try {
        const out = await this.cleanupTask(t.task_id, options.clientRole ?? "kairosd", options.uuid, options.pattern, { fetched, strays: false });
        if (out.retired.length > 0) swept += 1;
      } catch (error) {
        this.#o.trace("cleanup.sweep_failed", { task_id: t.task_id, message: (error as Error).message });
      }
    }
    const strays = await this.sweepStrays();
    const purged = (await this.purgeExpired()).filter((p) => p.outcome === "purged").length;
    await this.trimRecordings();
    return { swept, strays, purged };
  }
}

/** One `worktree list` per repository for a read-only pass (preview, or the drift checks before the intent). */
class Lists {
  readonly #git: Git;
  readonly #seen = new Map<string, Promise<WorktreeEntry[]>>();
  constructor(git: Git) {
    this.#git = git;
  }
  get(commonDir: string): Promise<WorktreeEntry[]> {
    let list = this.#seen.get(commonDir);
    if (list === undefined) this.#seen.set(commonDir, (list = this.#git.worktreeList(commonDir)));
    return list;
  }
}

/** Removes now-empty directories from `path`'s parent up to, not including, `stop`. Never a non-empty one. */
function removeEmptyParents(path: string, stop: string): void {
  for (let dir = dirname(path); dir.startsWith(`${stop}/`); dir = dirname(dir)) {
    try {
      if (readdirSync(dir).length > 0) return;
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}
