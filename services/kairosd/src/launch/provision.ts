// M9 section 6.2: `workspace.provision`, forward and recovery. Both paths end in the same
// classifier, which reads what Git and the file system show, never an exit code: a failing
// `post-checkout` hook makes `git worktree add` exit non-zero after the worktree exists (KAI-040
// fixture, packages/git/test/environment.test.mjs). Every step commits `applying` before it acts
// (M5 section 6.3 rule 2). Nothing here deletes a file, a worktree, or a lock.
import { GitError, RepoMutex, checkOwnership, ensureExcluded, pathExists, readMarker, samePath, writeMarker, type Git } from "@kairos/git";
import { faultPoint } from "@kairos/storage";

/** The writer calls provisioning needs (launch/module.ts handlers). */
export interface ProvisionStore {
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
}

export interface ProvisionPayload {
  repository_id: string;
  common_dir: string;
  primary_path: string;
  path: string;
  branch: string;
  base_oid: string;
  agent_id: string;
  task_id: string;
  path_preexisted?: boolean;
  branch_preexisted?: boolean;
}

export interface ProvisionOperation {
  id: string;
  phase: string;
  step: string | null;
  /** The workspace row's ID (the operation's resource). */
  resource_id: string;
  payload: ProvisionPayload;
}

export type Cause = { code: string; message: string };

export type ProvisionEnd =
  | { outcome: "applied" }
  | { outcome: "failed"; cause: Cause }
  | { outcome: "compensated"; cause: Cause }
  | { outcome: "review"; reason: string; observed: Observed };

/** What Git and the file system show for one planned worktree. */
export interface Observed {
  path_present: boolean;
  /** The path is in `git worktree list`; `on_branch` says whether on the planned branch. */
  registered: boolean;
  on_branch: boolean;
  /** `refs/heads/<branch>`'s commit, or null when the branch is absent. */
  branch_oid: string | null;
  /** The branch is checked out in some worktree. */
  checked_out: boolean;
}

export async function observe(git: Git, p: ProvisionPayload): Promise<Observed> {
  const list = await git.worktreeList(p.common_dir);
  const ref = `refs/heads/${p.branch}`;
  const listed = list.find((w) => samePath(w.path, p.path));
  return {
    path_present: pathExists(p.path),
    registered: listed !== undefined,
    on_branch: listed?.branch === ref,
    branch_oid: await git.refOid(p.primary_path, ref),
    checked_out: list.some((w) => w.branch === ref),
  };
}

const cause = (code: string, message: string): Cause => ({ code, message });
const asCause = (error: unknown, fallback: string): Cause =>
  error instanceof GitError ? cause(error.code, error.message) : cause("E_GIT_FAILED", error instanceof Error ? error.message : fallback);

export interface ProvisionDeps {
  git: Git;
  mutex: RepoMutex;
  store: ProvisionStore;
  installId: string;
}

async function advance(deps: ProvisionDeps, op: ProvisionOperation, phase: string, step: string, payloadPatch?: Record<string, unknown>): Promise<void> {
  await deps.store.apply("launch.advance", { operation_id: op.id, phase, step, parent_phase: "applying", ...(payloadPatch === undefined ? {} : { payload_patch: payloadPatch }) });
  op.phase = phase;
  op.step = step;
  // M5 section 9: after the applying commit, before the step's external action.
  if (phase === "applying") faultPoint("J2");
}

async function writeOwnMarker(deps: ProvisionDeps, op: ProvisionOperation): Promise<ProvisionEnd> {
  const p = op.payload;
  const facts = { workspace_id: op.resource_id, kind: "linked", state: "provisioning", immutable_path: p.path, trash_path: null, branch: p.branch };
  const failed = await checkOwnership(deps.git, facts, { primary_path: p.primary_path, common_dir: p.common_dir }, deps.installId, ["provisioning"]);
  // O5 (marker) is what this step writes, and O2 is the row's own state; O1, O3, O4 and O6 must hold first.
  const blocking = failed.filter((c) => c !== "O5" && c !== "O2");
  if (blocking.length > 0) return { outcome: "review", reason: `ownership checks ${blocking.join(", ")} failed before the marker`, observed: await observe(deps.git, p) };
  const dirs = await deps.git.gitDirs(p.path);
  if (dirs === null) return { outcome: "review", reason: "the worktree has no Git directory", observed: await observe(deps.git, p) };
  const existing = readMarker(dirs.gitDir);
  if (existing === "invalid" || (existing !== null && (existing.workspace_id !== op.resource_id || existing.install_id !== deps.installId))) {
    return { outcome: "review", reason: "the owner marker names another workspace or install", observed: await observe(deps.git, p) };
  }
  writeMarker(dirs.gitDir, { schema: 1, workspace_id: op.resource_id, install_id: deps.installId, agent_id: p.agent_id, task_id: p.task_id });
  return { outcome: "applied" };
}

async function compensate(deps: ProvisionDeps, op: ProvisionOperation, why: Cause): Promise<ProvisionEnd> {
  const p = op.payload;
  if (op.phase !== "compensating") await advance(deps, op, "compensating", "delete_branch");
  const seen = await observe(deps.git, p);
  if (seen.branch_oid === null) return { outcome: "compensated", cause: why };
  if (seen.branch_oid !== p.base_oid || seen.checked_out) return { outcome: "review", reason: "the branch moved or is checked out; compensation stopped", observed: seen };
  try {
    await deps.git.deleteBranch({ primary: p.primary_path, commonDir: p.common_dir }, p.branch, p.base_oid);
  } catch (error) {
    if ((await observe(deps.git, p)).branch_oid !== null) return { outcome: "review", reason: `deleting the branch failed: ${asCause(error, "deleteBranch failed").code}`, observed: await observe(deps.git, p) };
  }
  return { outcome: "compensated", cause: why };
}

/**
 * The section 6.2 recovery table, for an operation at `op.phase` and `op.step`. `failure` is
 * the error the forward path saw, kept as the cause when the end is `failed`.
 */
export async function classify(deps: ProvisionDeps, op: ProvisionOperation, failure: Cause | null): Promise<ProvisionEnd> {
  const p = op.payload;
  if (op.phase === "intended") return { outcome: "failed", cause: failure ?? cause("E_WORKSPACE_UNAVAILABLE", "provisioning never started") };
  if (op.phase === "compensating") return compensate(deps, op, failure ?? cause("E_GIT_FAILED", "provisioning was compensated"));
  if (op.phase !== "applying") throw new Error(`workspace.provision in ${op.phase} is not recoverable here`);
  if (op.step === "exclude" || op.step === null) return { outcome: "failed", cause: failure ?? cause("E_WORKSPACE_UNAVAILABLE", "provisioning stopped before Git ran") };
  if (op.step === "marker") return writeOwnMarker(deps, op);
  if (op.step !== "worktree_add") throw new Error(`unknown workspace.provision step ${op.step}`);
  const seen = await observe(deps.git, p);
  const why = failure ?? cause("E_GIT_FAILED", "git worktree add did not finish");
  if (!seen.path_present && !seen.registered && seen.branch_oid === null) return { outcome: "failed", cause: why };
  if (seen.registered && seen.on_branch && seen.branch_oid === p.base_oid) {
    await advance(deps, op, "applying", "marker");
    return writeOwnMarker(deps, op);
  }
  if (seen.path_present && !seen.registered) return { outcome: "review", reason: "a path exists at the planned worktree but Git does not list it; files are never deleted", observed: seen };
  if (!seen.path_present && !seen.registered && seen.branch_oid === p.base_oid && !seen.checked_out) return compensate(deps, op, why);
  return { outcome: "review", reason: "the branch is at another commit, or the path is registered on another branch", observed: seen };
}

/**
 * Forward: `exclude`, the absence precheck, `worktree_add`, `marker`, under the repository mutex.
 * At startup (`recovering`) an operation never starts: `intended` ends `failed`, as section 6.2 says.
 */
export async function provision(deps: ProvisionDeps, op: ProvisionOperation, recovering = false): Promise<ProvisionEnd> {
  const p = op.payload;
  return deps.mutex.run(p.common_dir, async () => {
    if (op.phase !== "intended" || recovering) return classify(deps, op, null);
    const repo = { primary: p.primary_path, commonDir: p.common_dir };
    try {
      await deps.git.requireSupported();
    } catch (error) {
      return { outcome: "failed", cause: asCause(error, "Git is unavailable") };
    }
    await advance(deps, op, "applying", "exclude");
    try {
      await ensureExcluded(deps.git, repo);
    } catch (error) {
      return { outcome: "failed", cause: asCause(error, "info/exclude could not be written") };
    }
    faultPoint("J3"); // After the exclude write, before the next step's commit.
    const pathPreexisted = pathExists(p.path);
    const branchPreexisted = (await deps.git.refOid(p.primary_path, `refs/heads/${p.branch}`)) !== null;
    if (pathPreexisted) return { outcome: "failed", cause: cause("E_PATH_OCCUPIED", "something already exists at the planned worktree path; it is not Kairos's and was left alone") };
    if (branchPreexisted) return { outcome: "failed", cause: cause("E_BRANCH_EXISTS", "the planned branch already exists; it is not Kairos's and was left alone") };
    await advance(deps, op, "applying", "worktree_add", { path_preexisted: false, branch_preexisted: false });
    let failure: Cause | null = null;
    try {
      await deps.git.worktreeAdd(repo, p.path, p.branch, p.base_oid);
    } catch (error) {
      failure = asCause(error, "git worktree add failed");
    }
    faultPoint("J3"); // After git worktree add, before its result is judged and committed.
    // Judge by what exists: Git may have finished despite a failing hook, or failed after a partial add.
    return classify(deps, op, failure);
  });
}
