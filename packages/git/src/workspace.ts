// M9 sections 2, 5, 6.1, 6.2, and 7.2: the ignore entry, the owner marker, the ownership checks,
// the per-repository mutex, and the inspect view. Pure Git and file work; rows are kairosd's.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitError } from "./errors.js";
import { type Git, pathExists, realPath } from "./git.js";
import type { WorktreeEntry } from "./porcelain.js";
import { samePath } from "./paths.js";

export const MARKER_NAME = "kairos-owner";
export const EXCLUDE_LINE = "/.worktrees/";

// ---------------------------------------------------------------- per-repository mutex (4.1 rule 7)

/** One Git mutation per repository at a time, keyed by `common_dir`. Reads never take it. */
export class RepoMutex {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(commonDir: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#tails.get(commonDir) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    this.#tails.set(commonDir, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.#tails.get(commonDir) === tail) this.#tails.delete(commonDir);
    }
  }
}

// ---------------------------------------------------------------- ignore entry (6.2 step `exclude`)

/**
 * Appends `/.worktrees/` to `<common-dir>/info/exclude` only when `.worktrees/` is not already
 * ignored. Returns whether it appended. Idempotent: the check refuses a second append.
 */
export async function ensureExcluded(git: Git, repo: { primary: string; commonDir: string }): Promise<boolean> {
  if (await git.isIgnored(repo.primary, ".worktrees/")) return false;
  const info = join(repo.commonDir, "info");
  mkdirSync(info, { recursive: true });
  const file = join(info, "exclude");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  appendFileSync(file, `${existing === "" || existing.endsWith("\n") ? "" : "\n"}${EXCLUDE_LINE}\n`);
  return true;
}

// ---------------------------------------------------------------- owner marker (section 2)

export interface OwnerMarker {
  schema: 1;
  workspace_id: string;
  install_id: string;
  agent_id: string;
  task_id: string;
}

/** Deterministic content, so a rewrite is byte-identical (6.2 step `marker`). */
export function markerText(marker: OwnerMarker): string {
  return `${JSON.stringify({ schema: 1, workspace_id: marker.workspace_id, install_id: marker.install_id, agent_id: marker.agent_id, task_id: marker.task_id })}\n`;
}

/** Writes by temp file and rename, mode 0600, in the worktree's admin directory (Git's `--git-dir`). */
export function writeMarker(gitDir: string, marker: OwnerMarker): void {
  const target = join(gitDir, MARKER_NAME);
  const temp = `${target}.tmp-${process.pid}`;
  writeFileSync(temp, markerText(marker), { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, target);
}

/** Null when absent; `invalid` when present but not a marker. */
export function readMarker(gitDir: string): OwnerMarker | "invalid" | null {
  const file = join(gitDir, MARKER_NAME);
  if (!existsSync(file)) return null;
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<OwnerMarker>;
    if (value.schema !== 1 || typeof value.workspace_id !== "string" || typeof value.install_id !== "string") return "invalid";
    return value as OwnerMarker;
  } catch {
    return "invalid";
  }
}

// ---------------------------------------------------------------- ownership checks (6.1)

export type OwnershipCheck = "O1" | "O2" | "O3" | "O4" | "O5" | "O6";

export interface WorkspaceFacts {
  workspace_id: string;
  kind: string;
  state: string;
  immutable_path: string;
  trash_path: string | null;
  branch: string | null;
  /** For O4 after the cleanup `detach` step: the recorded tip it is detached at. */
  detached_tip?: string | null;
}

export interface RepositoryFacts {
  primary_path: string;
  common_dir: string;
}

/**
 * Reads a caller already made under the same repository mutex, with no mutation since: the
 * repository's worktree list, and `gitDirs` of the checked path. Passing them skips the re-read.
 */
export interface OwnershipObserved {
  list?: readonly WorktreeEntry[];
  dirs?: { gitDir: string; commonDir: string } | null;
}

/**
 * Section 6.1. Returns the checks that failed, in order; empty means every check passed.
 * `allowedStates` is the set the operation permits (O2).
 */
export async function checkOwnership(git: Git, ws: WorkspaceFacts, repo: RepositoryFacts, installId: string, allowedStates: readonly string[], observed: OwnershipObserved = {}): Promise<OwnershipCheck[]> {
  const failed: OwnershipCheck[] = [];
  const path = ws.state === "trashed" ? ws.trash_path : ws.immutable_path;
  const real = path === null ? null : realPath(path);
  if (path === null || real !== path) failed.push("O1");
  if (ws.kind !== "linked" || !allowedStates.includes(ws.state)) failed.push("O2");
  const listed = path === null ? undefined : (observed.list ?? (await git.worktreeList(repo.common_dir))).find((w) => samePath(w.path, path));
  if (listed === undefined) failed.push("O3");
  const branchRef = ws.branch === null ? null : `refs/heads/${ws.branch}`;
  const o4 = listed !== undefined && ((branchRef !== null && listed.branch === branchRef) || (listed.detached && ws.detached_tip !== undefined && ws.detached_tip !== null && listed.head === ws.detached_tip));
  if (!o4) failed.push("O4");
  const dirs = path !== null && pathExists(path) ? (observed.dirs !== undefined ? observed.dirs : await git.gitDirs(path)) : null;
  const marker = dirs === null ? null : readMarker(dirs.gitDir);
  if (marker === null || marker === "invalid" || marker.workspace_id !== ws.workspace_id || marker.install_id !== installId) failed.push("O5");
  if (path === null || samePath(path, repo.primary_path) || dirs === null || samePath(dirs.gitDir, dirs.commonDir)) failed.push("O6");
  return failed;
}

/** Refuses with E_OWNERSHIP and changes nothing when any check fails. */
export async function requireOwnership(git: Git, ws: WorkspaceFacts, repo: RepositoryFacts, installId: string, allowedStates: readonly string[]): Promise<void> {
  const failed = await checkOwnership(git, ws, repo, installId, allowedStates);
  if (failed.length > 0) throw new GitError("E_OWNERSHIP", `ownership checks failed: ${failed.join(", ")}`, { failed });
}

// ---------------------------------------------------------------- inspect (7.2)

export interface WorkspaceRow extends WorkspaceFacts {
  repository_id: string;
  task_id: string | null;
  agent_id: string | null;
  base_oid: string | null;
}

export interface WorkspaceView {
  workspace_id: string;
  /** Null for a folder an agent works in directly (KAI-327). */
  repository_id: string | null;
  task_id: string | null;
  agent_id: string | null;
  kind: "primary" | "linked" | "folder";
  path: string;
  trash_path: string | null;
  branch: string | null;
  base_oid: string | null;
  head_oid: string | null;
  state: "provisioning" | "ready" | "missing" | "trashed" | "purged" | "failed";
  ownership: { ok: true } | { ok: false; failed: OwnershipCheck[] };
  dirty: { staged: number; unstaged: number; untracked: number; conflicted: number } | null;
  ahead: number | null;
  behind: number | null;
  merged: boolean | null;
  open_operation: { id: string; kind: string; phase: string } | null;
  checked_at: string;
}

/**
 * Section 7.2: reads only (GIT_OPTIONAL_LOCKS=0). A `ready` linked workspace whose O1 or O3 fails
 * reports `missing` as observed; the caller records the transition separately.
 */
export async function inspectWorkspace(
  git: Git,
  ws: WorkspaceRow,
  repo: RepositoryFacts & { integration_ref: string },
  installId: string,
  openOperation: WorkspaceView["open_operation"],
  now: () => number = Date.now,
): Promise<WorkspaceView> {
  await git.requireSupported();
  const view: WorkspaceView = {
    workspace_id: ws.workspace_id,
    repository_id: ws.repository_id,
    task_id: ws.task_id,
    agent_id: ws.agent_id,
    kind: ws.kind === "primary" ? "primary" : "linked",
    path: ws.immutable_path,
    trash_path: ws.trash_path,
    branch: ws.branch,
    base_oid: ws.base_oid,
    head_oid: null,
    state: ws.state as WorkspaceView["state"],
    ownership: { ok: true },
    dirty: null,
    ahead: null,
    behind: null,
    merged: null,
    open_operation: openOperation,
    checked_at: new Date(now()).toISOString(),
  };
  const path = ws.state === "trashed" ? ws.trash_path : ws.immutable_path;
  if (ws.kind === "linked" && ws.state !== "purged" && ws.state !== "failed") {
    const failed = await checkOwnership(git, ws, repo, installId, ["provisioning", "ready", "missing", "trashed"]);
    if (failed.length > 0) view.ownership = { ok: false, failed };
    if (ws.state === "ready" && (failed.includes("O1") || failed.includes("O3"))) view.state = "missing";
  }
  if (path !== null && view.state !== "missing" && pathExists(path) && (ws.state === "ready" || ws.kind === "primary")) {
    const status = await git.status(path);
    view.head_oid = status.oid;
    view.dirty = { staged: status.staged, unstaged: status.unstaged, untracked: status.untracked, conflicted: status.conflicted };
    if (status.oid !== null && ws.kind === "linked") {
      const integration = await git.refOid(repo.primary_path, repo.integration_ref);
      if (integration !== null) {
        view.ahead = (await git.aheadBehind(repo.primary_path, status.oid, repo.integration_ref)).ahead;
        view.merged = await git.isMerged(repo.primary_path, status.oid, repo.integration_ref);
      }
      if (ws.base_oid !== null && integration !== null) {
        // Section 3.2: behind counts commits the integration ref gained since base_oid.
        view.behind = (await git.aheadBehind(repo.primary_path, ws.base_oid, repo.integration_ref)).behind;
      }
    }
  }
  return view;
}
