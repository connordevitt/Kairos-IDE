// KAI-327 (replacing KAI-099's rule): a new agent gets a worktree exactly when its project has a usable
// checkout, else the project's folder. A launch may ask otherwise: a worktree without a repository comes
// from a private scratch repository that kairosd makes and registers once.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { SCRATCH_DIR, environmentProblem, launchEnvironment } from "../dist/launch/project-workspace.js";
import { MACHINE, openIdentityStore } from "./identity-helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

let store;
let tmp;
let deps;
before(async () => {
  tmp = scratch("kairos-projws-");
  store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  mkdirSync(join(tmp.dir, "support"), { mode: 0o700 });
  deps = {
    query: (name, params) => store.storage.query(name, params),
    addRepository: async (body) => store.run("project.add_repository", { project_id: body.project_id, repository: { machine_id: MACHINE, common_dir: join(body.path, ".git"), primary_path: body.path } }),
    support: join(tmp.dir, "support"),
    gitPath: "/usr/bin/git",
  };
});
after(async () => { await store?.close(); tmp?.cleanup(); });

const register = async (projectId, path) => (await store.run("project.add_repository", { project_id: projectId, repository: { machine_id: MACHINE, common_dir: join(realpathSync(path), ".git"), primary_path: realpathSync(path) } })).repository_id;
const repoCount = async (projectId) => (await store.all("SELECT count(*) AS n FROM project_repositories WHERE project_id = ?", projectId))[0].n;
const scratchFolder = (name) => { const dir = join(tmp.dir, name); mkdirSync(dir); return dir; };
const create = async (name) => (await store.run("project.create", { name })).project_id;
const managed = (id) => realpathSync(join(deps.support, "projects", id, "workspace"));

test("a project with no repository works in its folder: no worktree, no scratch repository", async () => {
  const notes = await create("Notes");
  const first = await launchEnvironment(deps, { project_id: notes });
  assert.deepEqual(first, { kind: "folder", folder: managed(notes) });
  assert.deepEqual(await launchEnvironment(deps, { project_id: notes }, { worktree: false }), first, "off is the default");
  assert.equal(await repoCount(notes), 0);
  assert.equal(existsSync(join(deps.support, SCRATCH_DIR, notes)), false);
  // The folder it was set up in wins while it exists.
  const chosen = realpathSync(scratchFolder("writing"));
  await store.run("project.setup", { project_id: "0193a0c0-0000-7000-8000-00000000aa01", name: "Writing", task_prefix: "WRI", repository: null, folder: chosen });
  const target = { project_id: "0193a0c0-0000-7000-8000-00000000aa01" };
  assert.deepEqual(await launchEnvironment(deps, target), { kind: "folder", folder: chosen });
  rmSync(chosen, { recursive: true });
  assert.deepEqual(await launchEnvironment(deps, target), { kind: "folder", folder: managed(target.project_id) });
});

test("asking for a worktree there makes one scratch repository, registered once, and does not change the default", async () => {
  const lab = await create("Lab");
  const first = await launchEnvironment(deps, { project_id: lab }, { worktree: true });
  assert.equal(first.kind, "worktree");
  assert.equal(first.primary_path, realpathSync(join(deps.support, SCRATCH_DIR, lab)));
  assert.equal(git(first.primary_path, "rev-parse", "--abbrev-ref", "HEAD").trim(), "main", "a main branch with one commit, ready for worktrees");
  assert.deepEqual(await launchEnvironment(deps, { project_id: lab }, { worktree: true }), first, "a retry reuses it");
  assert.equal(await repoCount(lab), 1);
  assert.equal((await launchEnvironment(deps, { project_id: lab })).kind, "folder", "a scratch repository is not the project's repository");
});

test("a dead checkout counts as none; by task_id too", async () => {
  const qa = await create("QA");
  const gone = makeRepo(tmp.dir, "gone").primary;
  await register(qa, gone);
  rmSync(gone, { recursive: true, force: true });
  const task = await store.run("task.create", { project_id: qa, title: "Check the flow" });
  assert.deepEqual(await launchEnvironment(deps, { task_id: task.task_id }), { kind: "folder", folder: managed(qa) });
});

test("one live checkout gives a worktree, or with worktree off the checkout itself; several need a choice; an unknown project is no-project", async () => {
  const app = await create("App");
  const live = realpathSync(makeRepo(tmp.dir, "live").primary);
  const id = await register(app, live);
  const target = { project_id: app };
  assert.deepEqual(await launchEnvironment(deps, target), { kind: "worktree", repository_id: id, primary_path: live });
  assert.deepEqual(await launchEnvironment(deps, target, { worktree: false }), { kind: "folder", folder: live });
  const second = await register(app, makeRepo(tmp.dir, "live2").primary);
  for (const worktree of [undefined, true, false]) assert.deepEqual(await launchEnvironment(deps, target, worktree === undefined ? {} : { worktree }), { kind: "several" });
  assert.equal((await launchEnvironment(deps, target, { repository_id: second })).repository_id, second);
  assert.deepEqual(await launchEnvironment(deps, target, { folder: live }), { kind: "folder", folder: live });
  assert.deepEqual(await launchEnvironment(deps, { project_id: "01a00000-0000-7000-8000-000000000000" }), { kind: "no-project" });
});

// KAI-182: ECC Tools got a scratch repository while it had none, then a real checkout. The desktop
// then refused every launch ("several repositories") though the scratch one only stood in.
test("KAI-182: a scratch repository yields to a real checkout registered after it; two real ones still need a choice", async () => {
  const tools = await create("Tools");
  await launchEnvironment(deps, { project_id: tools }, { worktree: true });
  const real = makeRepo(tmp.dir, "tools-real").primary;
  const id = await register(tools, real);
  assert.equal(await repoCount(tools), 2, "the scratch registration stays for worktrees already made from it");
  assert.deepEqual(await launchEnvironment(deps, { project_id: tools }), { kind: "worktree", repository_id: id, primary_path: realpathSync(real) });
  const task = await store.run("task.create", { project_id: tools, title: "Work in the real repository" });
  assert.equal((await launchEnvironment(deps, { task_id: task.task_id })).repository_id, id, "by task_id too");
  const listed = await store.storage.query("project.repositories", { project_id: tools });
  assert.equal(listed.repositories[0].repository_id, id, "first-usable readers (QChat) see the real checkout first");
  await register(tools, makeRepo(tmp.dir, "tools-real-2").primary);
  assert.deepEqual(await launchEnvironment(deps, { project_id: tools }), { kind: "several" });
});

test("Claude is told to trust only a folder Kairos made, never one of the user's", async () => {
  const home = scratchFolder("home");
  const config = join(home, ".claude.json");
  const trusted = () => Object.keys(JSON.parse(readFileSync(config, "utf8")).projects ?? {});
  writeFileSync(config, "{}");
  const own = { ...deps, env: { HOME: home } };
  const diary = await create("Diary");
  const mine = scratchFolder("mine");
  await launchEnvironment(own, { project_id: diary }, { folder: mine });
  assert.deepEqual(trusted(), []);
  await launchEnvironment(own, { project_id: diary });
  assert.deepEqual(trusted(), [managed(diary)]);
});

test("worktree must be a boolean and folder an absolute path, and folder means no worktree", () => {
  assert.equal(environmentProblem({}), null);
  assert.equal(environmentProblem({ worktree: false, folder: "/notes" }), null);
  assert.equal(environmentProblem({ worktree: "yes" }).field, "worktree");
  for (const bad of [{ folder: "notes" }, { folder: 7 }, { folder: "/a\0b" }, { folder: "/notes", worktree: true }]) assert.equal(environmentProblem(bad).field, "folder", JSON.stringify(bad));
});
