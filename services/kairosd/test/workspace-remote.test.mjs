// M9 section 7.6 in kairosd (KAI-088 lane C): workspace.fetch, workspace.push, workspace.pr_create,
// workspace.pr_view, workspace.remote_delete, and repository.configure over real storage, a launched
// agent's real worktree, a local bare `origin`, and a fake `gh` on PATH. Also the cleanup seam
// (deleteIntegrated with a stub list, then wired to lane B's CleanupRuntime: the preview's
// delete_remote_branch step and afterLocalRetire) and startup recovery of an interrupted operation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { inputHash } from "@kairos/ksp/ksp";
import { RepoMutex } from "@kairos/git";
import { UUID_V7, openStorage, uuidv7 } from "@kairos/storage";
import { CLEANUP_HANDLER_MODULE, CleanupRuntime } from "../dist/cleanup/runtime.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { REMOTE_HANDLER_MODULE, createRemoteSource, integrationTargets, prDefaults } from "../dist/workspace/remote.js";
import { TEST_MODULE } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { createBody, fakeHost, makePipeline, seedRepo } from "./launch-helpers.mjs";
import { GIT_PATH, IDENTITY, git, makeRepo, scratch, testGit } from "../../../packages/git/test/helpers.mjs";
import { installFakeGh } from "../../../packages/git/test/fake-gh.mjs";

let store;
const cleanups = [];
before(async () => {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-remote-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE, REMOTE_HANDLER_MODULE, CLEANUP_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
  store = {
    storage,
    dir,
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    run: async (name, args) => (await storage.command(name, args, { command_id: uuidv7(), command_type: name, input_hash: inputHash(args), client_role: "cli" })).result,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    close: async () => {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
      migrations.cleanup();
    },
  };
});
after(async () => {
  await store.close();
  for (const c of cleanups) c();
});

/** A launched agent with a worktree, an `origin` bare repository, a commit on the agent branch, and a fake gh. */
async function launched({ gh = { auth: true, prs: [] }, ghOnPath = true } = {}) {
  const s = scratch("kairos-remote-ws-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  const origin = join(s.dir, "origin.git");
  execFileSync(GIT_PATH, ["init", "-q", "--bare", "-b", "main", origin]);
  git(repo.primary, "remote", "add", "origin", origin);
  git(repo.primary, "push", "-q", "origin", "refs/heads/main:refs/heads/main");
  const seeded = await seedRepo(store, repo);
  const { pipeline } = makePipeline(store, { host: fakeHost() });
  const res = await pipeline.create(createBody(seeded));
  const [ws] = await store.all("SELECT w.* FROM workspaces w JOIN workspace_assignments a ON a.workspace_id = w.id WHERE a.agent_id = ?", res.agent_id);
  writeFileSync(join(ws.immutable_path, "agent.txt"), "agent work\n");
  git(ws.immutable_path, "add", "agent.txt");
  git(ws.immutable_path, "commit", "-q", "-m", "agent work");
  const tip = git(ws.immutable_path, "rev-parse", "HEAD");
  const fake = installFakeGh(s.dir, gh);
  const env = { ...process.env, ...IDENTITY, ...fake.env, PATH: `${ghOnPath ? `${fake.bin}:` : ""}/usr/bin:/bin`, KAIROS_GH: "" };
  const traces = [];
  const remote = createRemoteSource({ storage: store.storage, installId: "install-test", gitPath: GIT_PATH, env, trace: (event, fields) => traces.push({ event, ...fields }) });
  const call = (type, body = {}, commandId = uuidv7()) => remote.mutate(type, { command_id: commandId, agent_id: res.agent_id, ...body }, "cli");
  const originRef = (ref) => {
    try {
      return execFileSync(GIT_PATH, ["--git-dir", origin, "rev-parse", "--verify", "--quiet", ref], { encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  };
  return { s, repo, origin, seeded, res, ws, tip, fake, remote, call, originRef, traces };
}

async function code(promise) {
  try {
    await promise;
  } catch (error) {
    return error.error?.code ?? error.code;
  }
  return "resolved";
}

const opsOf = (resource) => store.all("SELECT kind, phase, command_id, outcome_json FROM operations WHERE resource_id = ? AND kind LIKE 'workspace.%' AND kind != 'workspace.provision' ORDER BY created_at, id", resource);

test("workspace.push: pushes the agent branch with upstream, journals one applied operation, and replays its receipt", async () => {
  const f = await launched();
  const commandId = uuidv7();
  const pushed = await f.call("workspace.push", {}, commandId);
  assert.equal(pushed.status, "new");
  assert.equal(pushed.branch, f.ws.branch);
  assert.equal(pushed.oid, f.tip);
  assert.equal(pushed.receipt.replayed, false);
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), f.tip);
  const replay = await f.call("workspace.push", {}, commandId);
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.oid, f.tip);
  const ops = await opsOf(f.ws.id);
  assert.deepEqual(ops.map((o) => [o.kind, o.phase, o.command_id]), [["workspace.push", "applied", commandId]], "one journaled operation carrying the command");
  const [event] = await store.all("SELECT type, operation_id FROM events WHERE type = 'workspace.pushed' AND aggregate_id = ?", f.ws.id);
  assert.ok(event?.operation_id);
  assert.equal(await code(f.call("workspace.push", { remote: "--mirror" })), "E_INVALID_ARGUMENT");
  assert.equal(await code(f.call("workspace.push", { remote: "upstream" })), "E_INVALID_ARGUMENT");
  assert.equal((await opsOf(f.ws.id)).length, 1, "refusals open no operation");
  assert.equal(await code(f.remote.mutate("workspace.push", { command_id: commandId, agent_id: f.res.agent_id, remote: "other" }, "cli")), "E_IDEMPOTENCY_CONFLICT");
});

test("workspace.push: an ownership failure (owner marker gone) refuses with E_OWNERSHIP and pushes nothing", async () => {
  const f = await launched();
  const gitDir = git(f.ws.immutable_path, "rev-parse", "--path-format=absolute", "--git-dir");
  unlinkSync(join(gitDir, "kairos-owner"));
  assert.equal(await code(f.call("workspace.push")), "E_OWNERSHIP");
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), null);
  assert.equal((await opsOf(f.ws.id)).length, 0);
});

test("workspace.fetch: fetches the repository's remote and journals it on the repository", async () => {
  const f = await launched();
  const other = join(f.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", f.origin, other]);
  execFileSync(GIT_PATH, ["commit", "-q", "--allow-empty", "-m", "upstream moves"], { cwd: other, env: { ...process.env, ...IDENTITY } });
  execFileSync(GIT_PATH, ["push", "-q", "origin", "main"], { cwd: other });
  const fetched = await f.call("workspace.fetch");
  assert.equal(fetched.repository_id, f.seeded.repository_id);
  assert.ok(fetched.updated.some((u) => u.ref === "refs/remotes/origin/main"), JSON.stringify(fetched));
  assert.equal(git(f.repo.primary, "rev-parse", "refs/heads/main"), f.repo.head, "a fetch never moves the local integration ref");
  const ops = await opsOf(f.seeded.repository_id);
  assert.deepEqual(ops.map((o) => [o.kind, o.phase]), [["workspace.fetch", "applied"]]);
});

test("workspace.pr_create and pr_view: gh missing, logged out, branch not pushed, then created once and viewed", async () => {
  const missing = await launched({ ghOnPath: false });
  await missing.call("workspace.push");
  assert.equal(await code(missing.call("workspace.pr_create")), "E_GH_MISSING");
  assert.equal(await code(missing.remote.prView({ agent_id: missing.res.agent_id })), "E_GH_MISSING");

  const f = await launched({ gh: { auth: false, prs: [] } });
  assert.equal(await code(f.call("workspace.pr_create")), "E_GH_AUTH");
  f.fake.set({ auth: true, prs: [] });
  assert.equal(await code(f.call("workspace.pr_create")), "E_INVALID_ARGUMENT", "the branch must be pushed first");
  assert.equal((await opsOf(f.ws.id)).length, 0, "every refusal so far is a preflight");
  await f.call("workspace.push");
  const created = await f.call("workspace.pr_create");
  assert.equal(created.created, true);
  assert.equal(created.pr.state, "OPEN");
  assert.equal(created.pr.head, f.ws.branch);
  assert.equal(created.pr.base, "main");
  const task = (await store.all("SELECT key, title FROM tasks WHERE id = ?", f.seeded.task_id))[0];
  assert.equal(created.pr.title, `${task.key}: ${task.title}`, "the title defaults from the task");
  const state = JSON.parse(readFileSync(f.fake.state, "utf8"));
  assert.equal(state.prs[0].body, prDefaults({ task: { ...task }, agent: { id: f.res.agent_id, title: null }, branch: f.ws.branch }).body);
  const again = await f.call("workspace.pr_create", { title: "A different title" });
  assert.equal(again.created, false, "an open pull request for the branch is reused");
  assert.equal(again.pr.number, created.pr.number);

  const viewed = await f.remote.prView({ agent_id: f.res.agent_id });
  assert.equal(viewed.pr.number, created.pr.number);
  assert.equal(viewed.pr.merged, false);
  state.prs[0].state = "MERGED";
  state.prs[0].mergedAt = "2026-11-26T00:00:00Z";
  f.fake.set(state);
  assert.equal((await f.remote.prView({ agent_id: f.res.agent_id })).pr.merged, true);
  const log = readFileSync(f.fake.log, "utf8");
  assert.ok(!/token/i.test(log.replace(/"GH_TOKEN":(null|"set")/g, "")), "no token argument ever reached gh");
});

test("workspace.remote_delete: off by default, then refuses an unintegrated head, then deletes the integrated branch", async () => {
  const f = await launched();
  await f.call("workspace.push");
  assert.equal(await code(f.call("workspace.remote_delete")), "E_REMOTE_DELETE_OFF");
  const [row] = await store.all("SELECT remote_branch_delete FROM repositories WHERE id = ?", f.seeded.repository_id);
  assert.equal(row.remote_branch_delete, 0, "the column defaults off");
  const configured = await f.remote.mutate("repository.configure", { command_id: uuidv7(), repository_id: f.seeded.repository_id, remote_branch_delete: true }, "cli");
  assert.equal(configured.remote_branch_delete, true);
  assert.equal(await code(f.call("workspace.remote_delete")), "E_NOT_INTEGRATED");
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), f.tip);
  git(f.repo.primary, "merge", "-q", "--ff-only", f.ws.branch);
  const deleted = await f.call("workspace.remote_delete");
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.expected_oid, f.tip);
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), null);
  const ops = await opsOf(f.ws.id);
  assert.deepEqual(ops.map((o) => [o.kind, o.phase]), [["workspace.push", "applied"], ["workspace.remote_delete", "applied"]]);
});

test("deleteIntegrated (the outline 5.1 cleanup seam, stub list): skipped when off, deleted when on, a moved remote is a lease refusal", async () => {
  const f = await launched();
  await f.call("workspace.push");
  git(f.repo.primary, "merge", "-q", "--ff-only", f.ws.branch);
  const item = { repository_id: f.seeded.repository_id, workspace_id: f.ws.id, task_id: f.seeded.task_id, branch: f.ws.branch, oid: f.tip };
  assert.deepEqual(await f.remote.deleteIntegrated([item]), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "skipped", reason: "opt_in_off" }]);
  await f.remote.mutate("repository.configure", { command_id: uuidv7(), repository_id: f.seeded.repository_id, remote_branch_delete: true }, "cli");

  // Someone pushes to the agent branch on the remote: the lease refuses, the operation ends failed.
  const other = join(f.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", "-b", f.ws.branch, f.origin, other]);
  execFileSync(GIT_PATH, ["commit", "-q", "--allow-empty", "-m", "late"], { cwd: other, env: { ...process.env, ...IDENTITY } });
  execFileSync(GIT_PATH, ["push", "-q", "origin", f.ws.branch], { cwd: other });
  const late = execFileSync(GIT_PATH, ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
  assert.deepEqual(await f.remote.deleteIntegrated([item]), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "refused", code: "E_LEASE_MISMATCH" }]);
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), late, "the newer remote commit is kept");
  execFileSync(GIT_PATH, ["push", "-q", "--force", "origin", `${f.tip}:refs/heads/${f.ws.branch}`], { cwd: other });
  assert.deepEqual(await f.remote.deleteIntegrated([item]), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "deleted" }]);
  assert.deepEqual(await f.remote.deleteIntegrated([item]), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "absent" }]);
  assert.deepEqual(await f.remote.deleteIntegrated([{ ...item, branch: "main" }]), [{ branch: "main", workspace_id: f.ws.id, outcome: "refused", code: "E_REF_PROTECTED" }]);
  const ops = await opsOf(f.ws.id);
  assert.deepEqual(ops.map((o) => [o.kind, o.phase, o.command_id]).slice(1), [["workspace.remote_delete", "failed", null], ["workspace.remote_delete", "applied", null], ["workspace.remote_delete", "applied", null]]);
});

test("recover: a remote operation a stopped kairosd left applying ends failed, and its command replays that receipt", async () => {
  const f = await launched();
  const commandId = uuidv7();
  const body = { agent_id: f.res.agent_id };
  await store.storage.command("remote.open", { kind: "workspace.push", resource_id: f.ws.id, task_id: f.seeded.task_id, payload: { remote: "origin" }, command_id: commandId }, { command_id: commandId, command_type: "workspace.push", input_hash: inputHash(body), client_role: "cli" });
  assert.equal(await code(f.call("workspace.push", {}, commandId)), "E_IN_PROGRESS");
  assert.ok((await f.remote.recover()) >= 1);
  const [op] = await store.all("SELECT phase FROM operations WHERE command_id = ?", commandId);
  assert.equal(op.phase, "failed");
  let replayed;
  try {
    await f.call("workspace.push", {}, commandId);
  } catch (error) {
    replayed = error.error;
  }
  assert.equal(replayed.code, "E_GIT_FAILED");
  assert.equal(replayed.details.interrupted, true);
  assert.equal(replayed.details.receipt.replayed, true);
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), null, "recovery never reruns the push");
  assert.equal((await f.call("workspace.push")).status, "new", "a new command pushes");
});

/** Lane B's cleanup runtime wired to the remote source as daemon.ts wires it, after the agent's session exited. */
async function wiredCleanup(f) {
  await store.apply("session.trigger", { session_id: f.res.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  const traces = [];
  const cleanup = new CleanupRuntime({
    storage: store.storage, git: testGit(), mutex: new RepoMutex(), installId: "install-test", newId: uuidv7, trace: (event, fields) => traces.push({ event, ...fields }),
    integrationTargets: (repo) => integrationTargets(repo),
    remoteStep: (repo, branch) => f.remote.remoteStep(repo.id, branch),
    afterLocalRetire: (result) => f.remote.afterLocalRetire(result),
  });
  const preview = async () => (await cleanup.preview({ workspace_ids: [f.ws.id] })).items[0];
  const run = async () => {
    const plan = await cleanup.preview({ workspace_ids: [f.ws.id] });
    const out = await cleanup.execute({ command_id: uuidv7(), plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7);
    await f.remote.idle();
    return { plan, out };
  };
  return { cleanup, preview, run, traces };
}
const optIn = (f, on = true) => f.remote.mutate("repository.configure", { command_id: uuidv7(), repository_id: f.seeded.repository_id, remote_branch_delete: on }, "cli");
const remoteTrace = (f) => f.traces.filter((t) => t.event === "cleanup.remote").flatMap((t) => t.outcomes);

test("cleanup wiring: the preview shows delete_remote_branch only when opted in and pushed; execute then deletes the branch on origin", async () => {
  const f = await launched();
  git(f.repo.primary, "merge", "-q", "--ff-only", f.ws.branch);
  const c = await wiredCleanup(f);
  await optIn(f);
  assert.deepEqual((await c.preview()).steps, ["remove_worktree", "delete_branch", "end_sessions"], "KAI-189: merged and clean, removed at once; never pushed: no remote-tracking ref, no remote step");
  await f.call("workspace.push");
  await optIn(f, false);
  assert.deepEqual((await c.preview()).steps, ["remove_worktree", "delete_branch", "end_sessions"], "opt-in off (the default): no remote step");
  await optIn(f);
  const item = await c.preview();
  assert.deepEqual(item.steps, ["remove_worktree", "delete_branch", "delete_remote_branch", "end_sessions"]);
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), f.tip, "preview is read-only: origin keeps the branch");
  assert.deepEqual((await opsOf(f.ws.id)).map((o) => o.kind), ["workspace.push"], "preview journals nothing");

  const { out } = await c.run();
  assert.deepEqual(out.items.map((i) => i.outcome), ["done"]);
  assert.equal(out.retired[0].branch_deleted, true);
  assert.equal(git(f.repo.primary, "for-each-ref", `refs/heads/${f.ws.branch}`), "", "the local branch is deleted");
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), null, "the branch is deleted on origin");
  assert.equal(git(f.repo.primary, "for-each-ref", `refs/remotes/origin/${f.ws.branch}`), "", "the push of the delete drops the remote-tracking ref");
  assert.deepEqual(remoteTrace(f), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "deleted" }]);
  const ops = (await opsOf(f.ws.id)).filter((o) => o.kind === "workspace.remote_delete");
  assert.deepEqual(ops.map((o) => [o.phase, o.command_id]), [["applied", null]], "one journaled operation, no command");
  const [op] = await store.all("SELECT task_id, recovery_payload FROM operations WHERE kind = 'workspace.remote_delete' AND resource_id = ?", f.ws.id);
  assert.equal(op.task_id, f.seeded.task_id);
  assert.equal(JSON.parse(op.recovery_payload).expected_oid, f.tip, "leased at the remote-tracking oid");
});

test("cleanup wiring: a squash merge seen only on fetched origin/main integrates the branch; both copies go, local main stays", async () => {
  const f = await launched();
  // Two commits, so the squash commit matches neither patch (git cherry) and only merge-tree finds it.
  writeFileSync(join(f.ws.immutable_path, "agent2.txt"), "more agent work\n");
  git(f.ws.immutable_path, "add", "agent2.txt");
  git(f.ws.immutable_path, "commit", "-q", "-m", "more agent work");
  const tip = git(f.ws.immutable_path, "rev-parse", "HEAD");
  await f.call("workspace.push");
  await optIn(f);
  // Someone squash-merges the agent's work into main on origin (a GitHub squash merge), then the user fetches.
  const other = join(f.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", "-b", "main", f.origin, other]);
  execFileSync(GIT_PATH, ["merge", "-q", "--squash", `origin/${f.ws.branch}`], { cwd: other, env: { ...process.env, ...IDENTITY } });
  execFileSync(GIT_PATH, ["commit", "-q", "-m", "squash agent work"], { cwd: other, env: { ...process.env, ...IDENTITY } });
  execFileSync(GIT_PATH, ["push", "-q", "origin", "main"], { cwd: other });
  const localMain = git(f.repo.primary, "rev-parse", "refs/heads/main");
  const c = await wiredCleanup(f);
  const before = await c.preview();
  assert.equal(before.merged, false, "before the fetch, local main and the stale origin/main hold none of the work");
  assert.deepEqual(before.steps, ["archive", "remove_worktree", "end_sessions"], "an unintegrated branch is archived and kept, locally and on origin; KAI-317: its clean worktree still goes");
  await f.call("workspace.fetch");
  const item = await c.preview();
  assert.equal(item.merged, true);
  assert.equal(item.integrated_via, "merge-tree");
  assert.deepEqual(item.steps, ["archive", "remove_worktree", "delete_branch", "delete_remote_branch", "end_sessions"], "KAI-189: integrated and clean, archived then removed at once");
  const { plan } = await c.run();
  assert.equal(f.originRef(`refs/heads/${f.ws.branch}`), null);
  assert.equal(git(f.repo.primary, "rev-parse", "refs/heads/main"), localMain, "cleanup never moves the local integration branch");
  assert.equal(git(f.repo.primary, "rev-parse", plan.items[0].archive_ref), tip, "the archive ref keeps the pre-squash commits");
  assert.deepEqual(remoteTrace(f), [{ branch: f.ws.branch, workspace_id: f.ws.id, outcome: "deleted" }]);
});

test("cleanup wiring: a remote that moved after the last fetch, or an opt-in turned off after the preview, keeps the branch on origin", async () => {
  const moved = await launched();
  await moved.call("workspace.push");
  git(moved.repo.primary, "merge", "-q", "--ff-only", moved.ws.branch);
  await optIn(moved);
  const other = join(moved.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", "-b", moved.ws.branch, moved.origin, other]);
  execFileSync(GIT_PATH, ["commit", "-q", "--allow-empty", "-m", "late"], { cwd: other, env: { ...process.env, ...IDENTITY } });
  execFileSync(GIT_PATH, ["push", "-q", "origin", moved.ws.branch], { cwd: other });
  const late = execFileSync(GIT_PATH, ["rev-parse", "HEAD"], { cwd: other, encoding: "utf8" }).trim();
  const a = await wiredCleanup(moved);
  assert.ok((await a.preview()).steps.includes("delete_remote_branch"));
  const { out } = await a.run();
  assert.deepEqual(out.items.map((i) => i.outcome), ["done"], "the local cleanup still finishes");
  assert.equal(moved.originRef(`refs/heads/${moved.ws.branch}`), late, "the newer remote commit is kept");
  assert.deepEqual(remoteTrace(moved), [{ branch: moved.ws.branch, workspace_id: moved.ws.id, outcome: "refused", code: "E_LEASE_MISMATCH" }]);

  const off = await launched();
  await off.call("workspace.push");
  git(off.repo.primary, "merge", "-q", "--ff-only", off.ws.branch);
  await optIn(off);
  const b = await wiredCleanup(off);
  const plan = await b.cleanup.preview({ workspace_ids: [off.ws.id] });
  assert.ok(plan.items[0].steps.includes("delete_remote_branch"));
  await optIn(off, false);
  await b.cleanup.execute({ command_id: uuidv7(), plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7);
  await off.remote.idle();
  assert.equal(off.originRef(`refs/heads/${off.ws.branch}`), off.tip, "the opt-in is read again when the step runs");
  assert.deepEqual(remoteTrace(off), [], "nothing is queued for a repository that is not opted in");
  assert.deepEqual((await opsOf(off.ws.id)).filter((o) => o.kind === "workspace.remote_delete"), []);
});
