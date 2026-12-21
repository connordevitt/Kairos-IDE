// KAI-317 (the maintainer, 2026-12-18; M9 section 6.4): a finished task (resolved, cancelled or archived) keeps no
// worktree, over real storage workers and real Git in scratch repositories.
// - No uncommitted change: removed at once; unmerged commits stay on the branch and an archive ref.
// - Uncommitted changes: saved to the archive ref, build output deleted, the folder to the Trash. A
//   Trash that refuses does not leave the folder behind.
// - Back in the queue (reopened or unarchived): worktrees whose work was not integrated return.
// - An agent that left its own branch, and a worktree no row names, are cleaned by the same rule.
// - A deleted repository is refused R_MISSING and recorded `missing` (the root cause of the
//   sweep's "git worktree list exited null"); Git reports a spawn failure as such.
// - The automatic cleanup fetches origin first, so work merged only on the remote counts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, describe, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { GitError, RepoMutex, branchName, taskSlug, worktreePath } from "@kairos/git";
import { UUID_V7, openStorage, uuidv7 } from "@kairos/storage";
import { CLEANUP_HANDLER_MODULE, CleanupRuntime, InjectedCrash } from "../dist/cleanup/runtime.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { createRemoteSource, integrationTargets } from "../dist/workspace/remote.js";
import { TEST_MODULE, meta } from "./identity-helpers.mjs";
import { createBody, fakeHost, makePipeline, migrationsWithPending, seedRepo } from "./launch-helpers.mjs";
import { GIT_PATH, git, makeRepo, scratch, testGit } from "../../../packages/git/test/helpers.mjs";

const INSTALL = "install-test";
const cleanups = [];
after(() => {
  for (const c of cleanups) c();
});

async function openStore() {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-finish-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE, CLEANUP_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
  return {
    storage,
    dir,
    run: async (name, args, extra = {}) => (await storage.command(name, args, meta(name, args, extra))).result,
    apply: async (name, args) => (await storage.apply(name, args)).result,
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    sql: (sql, ...params) => storage.apply("test.sql", { sql, params }),
    close: async () => {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
      migrations.cleanup();
    },
  };
}

function finishCase(name, fn) {
  test(name, async (t) => {
    const st = await openStore();
    try {
      await fn(st, t);
    } finally {
      await st.close();
    }
  });
}

/** A new runtime is a restarted kairosd: nothing in memory, the same database and repository. */
function runtime(st, extra = {}) {
  const traces = [];
  const trashDir = mkdtempSync(join(st.dir, "mac-trash-"));
  const trash = async (path) => renameSync(path, join(trashDir, basename(path)));
  const rt = new CleanupRuntime({ storage: st.storage, git: testGit(), mutex: new RepoMutex(), installId: INSTALL, newId: uuidv7, trace: (event, fields) => traces.push({ event, ...fields }), trash, ...extra });
  return Object.assign(rt, { traces, trashDir });
}

async function fixture(st, { agents = 1, exit = true, origin = false } = {}) {
  const s = scratch("kairos-finish-fx-");
  cleanups.push(s.cleanup);
  const repo = makeRepo(s.dir);
  let bare = null;
  if (origin) {
    bare = join(s.dir, "origin.git");
    execFileSync(GIT_PATH, ["clone", "-q", "--bare", repo.primary, bare]);
    git(repo.primary, "remote", "add", "origin", bare);
    git(repo.primary, "fetch", "-q", "origin");
  }
  const seeded = await seedRepo(st, repo);
  const [task] = await st.all("SELECT key FROM tasks WHERE id = ?", seeded.task_id);
  const { pipeline } = makePipeline(st, { host: fakeHost() });
  const out = [];
  for (let i = 0; i < agents; i += 1) {
    const res = await pipeline.create(createBody(seeded));
    const [row] = await st.all("SELECT * FROM sessions WHERE id = ?", res.session_id);
    if (exit) await st.apply("session.trigger", { session_id: res.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
    const slug = taskSlug(task.key, seeded.task_id);
    out.push({ workspace_id: row.workspace_id, session_id: res.session_id, agent_id: res.agent_id, path: worktreePath(repo.primary, slug, res.agent_id), branch: branchName(slug, res.agent_id) });
  }
  return { s, repo, bare, seeded, agents: out };
}

const wsRow = async (st, id) => (await st.all("SELECT * FROM workspaces WHERE id = ?", id))[0];
const commit = (path, file, text) => {
  writeFileSync(join(path, file), text);
  git(path, "add", file);
  git(path, "commit", "-q", "-m", file);
  return git(path, "rev-parse", "HEAD");
};
async function update(st, taskId, change) {
  const [task] = await st.all("SELECT revision FROM tasks WHERE id = ?", taskId);
  await st.run("task.update", { task_id: taskId, ...change }, { expected_revision: task.revision });
}
const setStatus = (st, taskId, status) => update(st, taskId, { status });
const branchTip = (f, branch) => testGit().refOid(f.repo.primary, `refs/heads/${branch}`);
const listed = async (f) => (await testGit().worktreeList(f.repo.commonDir)).map((w) => w.path);
const archiveOf = async (st, workspaceId) => {
  const [op] = await st.all("SELECT outcome_json FROM operations WHERE kind = 'workspace.cleanup' AND resource_id = ? ORDER BY finished_at DESC, id DESC LIMIT 1", workspaceId);
  return JSON.parse(op.outcome_json).archive_ref;
};
const outcomes = (items) => Object.fromEntries(items.map((i) => [i.workspace_id, `${i.outcome}:${i.code}`]));
const sweep = (rt) => rt.sweep({ uuid: uuidv7, pattern: UUID_V7 });
const cleanupTask = (rt, taskId) => rt.cleanupTask(taskId, "kairosd", uuidv7, UUID_V7);

describe("KAI-317 finished tasks keep no worktree", { concurrency: 3 }, () => {
finishCase("completion: every worktree goes at once; unmerged commits and uncommitted changes stay in Git, and changed folders go to the Trash", async (st) => {
  const f = await fixture(st, { agents: 3 });
  const [merged, unmerged, dirty] = f.agents;
  const tip = commit(unmerged.path, "feature.txt", "feature\n");
  commit(dirty.path, ".gitignore", "node_modules/\n.env\n");
  writeFileSync(join(dirty.path, "notes.md"), "untracked\n");
  writeFileSync(join(dirty.path, ".env"), "ignored\n");
  mkdirSync(join(dirty.path, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dirty.path, "node_modules", "dep", "index.js"), "big\n");
  await setStatus(st, f.seeded.task_id, "resolved");
  const rt = runtime(st);
  const out = await cleanupTask(rt, f.seeded.task_id);
  assert.deepEqual(Object.values(outcomes(out.items)), ["done:null", "done:null", "done:null"]);
  for (const w of f.agents) {
    assert.equal((await wsRow(st, w.workspace_id)).state, "purged");
    assert.equal(existsSync(w.path), false, `${w.path} is gone`);
  }
  assert.deepEqual(await listed(f), [f.repo.primary], "Git lists only the primary checkout");
  assert.equal(existsSync(join(f.repo.primary, ".worktrees", ".trash")), false, "Kairos keeps no trash of its own");

  assert.equal(await branchTip(f, merged.branch), null, "the merged branch is deleted");
  assert.equal(await archiveOf(st, merged.workspace_id), null);
  assert.equal(await branchTip(f, unmerged.branch), tip, "the unmerged branch is kept");
  assert.equal(git(f.repo.primary, "rev-parse", await archiveOf(st, unmerged.workspace_id)), tip);
  assert.equal(git(f.repo.primary, "show", `${await archiveOf(st, dirty.workspace_id)}:notes.md`), "untracked");

  assert.deepEqual(readdirSync(rt.trashDir), [basename(dirty.path)], "only the changed worktree went to the Trash");
  const trashed = join(rt.trashDir, basename(dirty.path));
  assert.equal(existsSync(join(trashed, "node_modules")), false, "build output is deleted, not trashed");
  assert.equal(readFileSync(join(trashed, ".env"), "utf8"), "ignored\n", "other ignored files are still recoverable from the Trash");
  assert.deepEqual(await sweep(rt), { swept: 0, strays: 0, purged: 0 }, "nothing is left for the sweep");
});

finishCase("a Trash that refuses does not leave the folder behind; the archive ref holds the work", async (st) => {
  const f = await fixture(st);
  const [a] = f.agents;
  writeFileSync(join(a.path, "notes.md"), "untracked\n");
  await setStatus(st, f.seeded.task_id, "cancelled");
  const rt = runtime(st, { trash: async () => { throw new Error("The operation is not permitted"); } });
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[a.workspace_id], "done:null");
  assert.equal(existsSync(a.path), false);
  assert.ok(rt.traces.some((x) => x.event === "cleanup.trash_refused"));
  assert.equal(git(f.repo.primary, "show", `${await archiveOf(st, a.workspace_id)}:notes.md`), "untracked");
});

finishCase("archiving cleans an open task's worktrees; moving it back restores the ones whose work was not integrated", async (st) => {
  const f = await fixture(st, { agents: 3 });
  const [merged, unmerged, dirty] = f.agents;
  const tip = commit(unmerged.path, "feature.txt", "feature\n");
  const dirtyTip = commit(dirty.path, "w.txt", "w\n");
  git(f.repo.primary, "merge", "-q", "--squash", dirty.branch);
  git(f.repo.primary, "commit", "-q", "-m", "squash");
  writeFileSync(join(dirty.path, "README.md"), "uncommitted edit\n");
  writeFileSync(join(dirty.path, "notes.md"), "untracked\n");
  const rt = runtime(st);
  assert.deepEqual(await st.storage.query("cleanup.closed_tasks"), [], "the control: an open task is not cleaned");
  await update(st, f.seeded.task_id, { archived: true });
  assert.equal((await st.storage.query("cleanup.closed_tasks")).length, 1);
  assert.equal((await sweep(rt)).swept, 1);
  for (const w of f.agents) assert.equal(existsSync(w.path), false);
  assert.equal(await branchTip(f, dirty.branch), null, "the squash-merged branch is deleted");
  assert.deepEqual(await rt.restoreTask(f.seeded.task_id), { restored: [], failed: [] }, "an archived task restores nothing");

  await update(st, f.seeded.task_id, { archived: false });
  const back = await rt.restoreTask(f.seeded.task_id);
  assert.deepEqual(back, { restored: [unmerged.workspace_id, dirty.workspace_id].sort(), failed: [] });
  assert.equal(existsSync(merged.path), false, "integrated, unchanged work has nothing to bring back");
  assert.equal(git(unmerged.path, "rev-parse", "HEAD"), tip);
  assert.equal(git(unmerged.path, "rev-parse", "--abbrev-ref", "HEAD"), unmerged.branch);
  assert.equal(git(unmerged.path, "status", "--porcelain"), "");
  assert.equal(git(dirty.path, "rev-parse", "HEAD"), dirtyTip, "the deleted branch is back at its commit");
  assert.equal(readFileSync(join(dirty.path, "README.md"), "utf8"), "uncommitted edit\n");
  assert.deepEqual(git(dirty.path, "status", "--porcelain").split("\n").map((l) => l.trim()).sort(), ["?? notes.md", "M README.md"], "the changes are uncommitted again");
  for (const w of [unmerged, dirty]) assert.equal((await wsRow(st, w.workspace_id)).state, "ready");
  assert.deepEqual(await rt.restoreTask(f.seeded.task_id), { restored: [], failed: [] }, "a second move restores nothing twice");

  // The restored worktrees are Kairos's again: finishing the task cleans them.
  await setStatus(st, f.seeded.task_id, "resolved");
  const again = outcomes((await cleanupTask(rt, f.seeded.task_id)).items);
  assert.deepEqual([again[unmerged.workspace_id], again[dirty.workspace_id]], ["done:null", "done:null"]);
});

finishCase("a manual cleanup of an open task is not undone by a later edit of the task", async (st) => {
  const f = await fixture(st);
  const [a] = f.agents;
  commit(a.path, "work.txt", "unmerged\n");
  const rt = runtime(st);
  const plan = await rt.preview({ task_id: f.seeded.task_id });
  await rt.execute({ command_id: uuidv7(), plan_id: plan.plan_id, plan_hash: plan.plan_hash }, "cli", UUID_V7);
  assert.equal((await wsRow(st, a.workspace_id)).state, "purged");
  await setStatus(st, f.seeded.task_id, "in-progress");
  assert.deepEqual(await rt.restoreTask(f.seeded.task_id), { restored: [], failed: [] });
});

finishCase("an agent that left its own branch is cleaned too: every branch and commit stays, and a restore returns to where it was", async (st) => {
  const f = await fixture(st, { agents: 2 });
  const [switched, detached] = f.agents;
  git(switched.path, "switch", "-q", "-c", "side");
  const sideTip = commit(switched.path, "side.txt", "side\n");
  git(detached.path, "checkout", "-q", "--detach");
  const looseTip = commit(detached.path, "loose.txt", "loose\n");
  await setStatus(st, f.seeded.task_id, "resolved");
  const rt = runtime(st);
  assert.deepEqual(Object.values(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)), ["done:null", "done:null"]);
  for (const w of f.agents) {
    assert.equal(existsSync(w.path), false);
    assert.ok((await branchTip(f, w.branch)) !== null, "the agent's own branch is never deleted from another branch");
  }
  assert.equal(await branchTip(f, "side"), sideTip);
  assert.equal(git(f.repo.primary, "rev-parse", await archiveOf(st, detached.workspace_id)), looseTip, "a commit on no branch is kept by its archive ref");
  await setStatus(st, f.seeded.task_id, "in-progress");
  assert.equal((await rt.restoreTask(f.seeded.task_id)).restored.length, 2);
  assert.equal(git(switched.path, "rev-parse", "--abbrev-ref", "HEAD"), "side");
  assert.equal(git(detached.path, "rev-parse", "HEAD"), looseTip);
  assert.equal(git(detached.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "detached, as it was");
});

finishCase("worktrees no row names go with their finished task; an open task's, a live one's and others' stay", async (st) => {
  const f = await fixture(st, { agents: 1, exit: false });
  const [a] = f.agents;
  const slug = taskSlug((await st.all("SELECT key FROM tasks WHERE id = ?", f.seeded.task_id))[0].key, f.seeded.task_id);
  const root = join(f.repo.primary, ".worktrees");
  const add = (path, branch) => { git(f.repo.primary, "worktree", "add", "-q", "-b", branch, path); return path; };
  const clean = add(join(root, slug, "integrate"), "integrate");
  const changed = add(join(root, slug, "scratch"), "scratch");
  writeFileSync(join(changed, "notes.md"), "untracked\n");
  const foreign = add(join(root, "someone-else", "integrate"), "foreign");
  const outside = add(join(f.s.dir, "outside"), "outside");
  const rt = runtime(st);
  assert.equal(await rt.sweepStrays(), 0, "the task is open");
  await setStatus(st, f.seeded.task_id, "resolved");
  await cleanupTask(rt, f.seeded.task_id);
  assert.ok(existsSync(clean) && existsSync(changed), "an agent of the task still runs and may be using them");
  await st.apply("session.trigger", { session_id: a.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  assert.deepEqual(await sweep(rt), { swept: 1, strays: 2, purged: 0 });
  for (const path of [a.path, clean, changed]) assert.equal(existsSync(path), false);
  for (const path of [foreign, outside, f.repo.primary]) assert.ok(existsSync(path), `${path} is not this task's`);
  assert.ok((await branchTip(f, "integrate")) !== null, "a stray's branch is kept");
  const refs = git(f.repo.primary, "for-each-ref", "--format=%(refname)", `refs/kairos/archive/${slug}/`).split("\n").filter(Boolean);
  assert.equal(refs.length, 1, "only the changed stray needed an archive");
  assert.equal(git(f.repo.primary, "show", `${refs[0]}:notes.md`), "untracked");
});

finishCase("a kairosd that died while trashing finishes the job when it restarts", async (st) => {
  const f = await fixture(st);
  const [a] = f.agents;
  writeFileSync(join(a.path, "notes.md"), "untracked\n");
  await setStatus(st, f.seeded.task_id, "resolved");
  const dying = runtime(st, { faultPoint: (at) => { if (at === "after:move_to_trash") throw new InjectedCrash(at); } });
  await assert.rejects(cleanupTask(dying, f.seeded.task_id), InjectedCrash);
  assert.equal((await wsRow(st, a.workspace_id)).state, "ready");
  assert.equal((await runtime(st).recover()).executes, 1);
  assert.equal((await wsRow(st, a.workspace_id)).state, "purged");
  assert.deepEqual(await listed(f), [f.repo.primary]);
  assert.deepEqual(await st.all("SELECT id FROM operations WHERE kind IN ('cleanup.execute','workspace.cleanup') AND phase <> 'applied'"), []);
});

finishCase("a deleted repository: refused R_MISSING without running Git, recorded missing, and the sweep stops failing", async (st) => {
  const f = await fixture(st, { agents: 2 });
  await setStatus(st, f.seeded.task_id, "resolved");
  rmSync(f.repo.primary, { recursive: true, force: true });
  // The root cause: Git spawned with a deleted cwd failed with spawn ENOENT, reported "exited null".
  const failure = await testGit().worktreeList(f.repo.commonDir).then(() => null, (e) => e);
  assert.ok(failure instanceof GitError);
  assert.match(failure.message, /^git worktree list could not start \(ENOENT\)$/);
  assert.equal(failure.details.error_class, "spawn");
  assert.equal(failure.details.spawn_error, "ENOENT");

  const rt = runtime(st);
  const out = await sweep(rt);
  assert.deepEqual(out, { swept: 0, strays: 0, purged: 0 });
  assert.equal(rt.traces.filter((x) => x.event === "cleanup.sweep_failed").length, 0, "no more sweep failures");
  for (const w of f.agents) assert.equal((await wsRow(st, w.workspace_id)).state, "missing");
  assert.equal(rt.traces.filter((x) => x.event === "cleanup.repository_missing").length, 2);
  assert.deepEqual(await st.storage.query("cleanup.closed_tasks"), [], "the task no longer comes back every sweep");
});

finishCase("the automatic cleanup fetches origin first: work merged only on the remote is removed at once; an unreachable remote only traces", async (st) => {
  const f = await fixture(st, { origin: true });
  const [a] = f.agents;
  commit(a.path, "feature.txt", "feature\n");
  git(f.repo.primary, "push", "-q", "origin", a.branch);
  // Someone else merges it on the remote.
  const other = join(f.s.dir, "other");
  execFileSync(GIT_PATH, ["clone", "-q", f.bare, other]);
  git(other, "merge", "-q", "--no-ff", "-m", "merge", `origin/${a.branch}`);
  git(other, "push", "-q", "origin", "main");
  await setStatus(st, f.seeded.task_id, "resolved");

  const remote = createRemoteSource({ storage: st.storage, installId: INSTALL, gitPath: GIT_PATH, env: process.env });
  const refreshed = [];
  const targets = { integrationTargets: (repo) => integrationTargets(repo) };
  const offline = runtime(st, targets);
  assert.equal((await offline.preview({ task_id: f.seeded.task_id })).items[0].merged, false, "the control: without a fetch, origin/main is stale");

  // Unreachable: judged on local refs, so the branch stays; the worktree goes either way.
  const g = await fixture(st);
  const tip = commit(g.agents[0].path, "other.txt", "other\n");
  await setStatus(st, g.seeded.task_id, "resolved");
  const broken = runtime(st, { ...targets, refresh: async () => { throw Object.assign(new Error("could not reach origin"), { code: "E_GIT_FAILED" }); } });
  assert.equal(outcomes((await cleanupTask(broken, g.seeded.task_id)).items)[g.agents[0].workspace_id], "done:null");
  assert.equal(await branchTip(g, g.agents[0].branch), tip);
  assert.ok(broken.traces.some((x) => x.event === "cleanup.fetch_skipped" && x.code === "E_GIT_FAILED"));

  const rt = runtime(st, { ...targets, refresh: async (repo) => { refreshed.push(repo.id); await remote.refreshIntegration(repo); } });
  const out = await cleanupTask(rt, f.seeded.task_id);
  assert.equal(outcomes(out.items)[a.workspace_id], "done:null");
  assert.deepEqual(refreshed, [f.seeded.repository_id], "one fetch per repository");
  assert.equal((await wsRow(st, a.workspace_id)).state, "purged");
  assert.equal(existsSync(a.path), false);
  assert.equal(await testGit().refOid(f.repo.primary, `refs/heads/${a.branch}`), null, "the branch merged on origin is deleted locally");
});

finishCase("a finished task's idle agent becomes an exit-when-done candidate; a busy one never does", async (st) => {
  const f = await fixture(st, { agents: 3, exit: false });
  const [idle, busy, idleOpen] = f.agents;
  for (const w of [idle, idleOpen]) await st.apply("session.trigger", { session_id: w.session_id, runtime_epoch: 1, trigger: { kind: "status", to: "waiting_input", source: "hook" } });
  const candidates = async () => (await st.storage.query("launch.idle_candidates", { now: Date.now() })).map((c) => [c.session_id, c.idle_exit_minutes, c.source, c.question, c.task_id]);
  assert.deepEqual(await candidates(), [], "an open task's sessions without the option are never candidates");
  await update(st, f.seeded.task_id, { archived: true });
  assert.equal((await candidates()).length, 2, "an archived task's idle agents leave too");
  await update(st, f.seeded.task_id, { archived: false });
  assert.deepEqual(await candidates(), []);
  await setStatus(st, f.seeded.task_id, "resolved");
  const list = await candidates();
  assert.deepEqual(list.map((c) => c[0]).sort(), [idle.session_id, idleOpen.session_id].sort(), "only sessions waiting for input; the running one is mid-turn");
  for (const c of list) assert.deepEqual(c.slice(1), [0, "task_closed", false, f.seeded.task_id]);
  assert.ok(busy);
  // While the agent is still live, cleanup refuses its worktree; once it exits, cleanup runs.
  const rt = runtime(st);
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[idle.workspace_id], "skipped:R_LIVE_SESSION");
  await st.apply("session.trigger", { session_id: idle.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { code: 0, signal: null } });
  assert.equal(outcomes((await cleanupTask(rt, f.seeded.task_id)).items)[idle.workspace_id], "done:null");
});
});
