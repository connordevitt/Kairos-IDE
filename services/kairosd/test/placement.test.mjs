// KAI-088 lane A: `placement.resolve` over real storage workers and real temp Git repositories
// (M8 section 3.6). Covers every status and reason, idempotent creation under one command_id,
// the 0600 no-symlink record, and the M9 immutable assignment a relaunch keeps.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { inputHash } from "@kairos/ksp/ksp";
import { uuidv7 } from "@kairos/storage";
import { createPlacementService, placementCommandId } from "../dist/placement/index.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { MACHINE, openIdentityStore } from "./identity-helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
import { APP_PROJECT_ID } from "@kairos/domain";

let store;
let tmp;
let service;
let alpha;
let beta;
const repos = {};

const register = async (projectId, path) => {
  const real = realpathSync(path);
  return (await store.run("project.add_repository", { project_id: projectId, repository: { machine_id: MACHINE, common_dir: join(real, ".git"), primary_path: real } })).repository_id;
};
const resolve = async (cwd, prompt, extra = {}) => (await service.resolve({ command_id: uuidv7(Date.now()), cwd, prompt, task: null, provider_session_id: null, create: true, ...extra }, "cli")).record;
const taskCount = async () => (await store.all("SELECT count(*) AS n FROM tasks"))[0].n;

before(async () => {
  tmp = scratch("kairos-placement-");
  store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  service = createPlacementService(store.storage, { support: join(tmp.dir, "support"), gitPath: "/usr/bin/git", env: process.env });
  mkdirSync(join(tmp.dir, "support"), { mode: 0o700 });
  repos.alpha = makeRepo(tmp.dir, "alpha").primary;
  repos.beta = makeRepo(tmp.dir, "beta").primary;
  git(repos.beta, "remote", "add", "origin", "git@github.com:example/beta.git");
  repos.clone = makeRepo(tmp.dir, "beta-clone").primary;
  git(repos.clone, "remote", "add", "origin", "https://github.com/EXAMPLE/beta");
  repos.loose = makeRepo(tmp.dir, "loose").primary;
  repos.plain = join(tmp.dir, "plain");
  mkdirSync(repos.plain);
  alpha = (await store.run("project.create", { name: "Alpha" })).project_id;
  beta = (await store.run("project.create", { name: "Beta" })).project_id;
  repos.alphaId = await register(alpha, repos.alpha);
  repos.betaId = await register(beta, repos.beta);
});

after(async () => {
  await store?.close();
  tmp?.cleanup();
});

test("placed/created-task: a prompt in a registered checkout makes <PREFIX>-001 with its data files", async () => {
  const r = await resolve(repos.alpha, "Fix the login redirect\nwith details");
  assert.equal(`${r.status}/${r.reason}`, "placed/created-task");
  assert.equal(r.project_id, alpha);
  assert.equal(r.task_key, "ALP-001");
  assert.equal(r.task_title, "Fix the login redirect");
  assert.equal(r.task_created, true);
  assert.equal(r.repository_id, repos.alphaId);
  assert.equal(r.repository_path, realpathSync(repos.alpha));
  const task = (await store.all("SELECT status, project_id FROM tasks WHERE key = 'ALP-001'"))[0];
  assert.deepEqual(task, { status: "backlog", project_id: alpha });
  for (const file of [r.user_data_path, r.project_data_path, r.task_data_path, r.record_path]) {
    const stat = lstatSync(file);
    assert.ok(stat.isFile(), file);
    assert.equal(stat.mode & 0o777, 0o600, file);
  }
  assert.ok(r.task_data_path.endsWith(join("tasks", "ALP-001", "data.md")));
  assert.deepEqual(JSON.parse(readFileSync(r.record_path, "utf8")), r);
});

test("creation is idempotent under one command_id; a changed request conflicts", async () => {
  const commandId = uuidv7(Date.now());
  const request = { command_id: commandId, cwd: repos.alpha, prompt: "Add rate limiting", task: null, provider_session_id: null, create: true };
  const first = await service.resolve(request, "cli");
  const count = await taskCount();
  const second = await service.resolve(request, "cli");
  assert.equal(second.record.task_id, first.record.task_id);
  assert.equal(second.receipt.replayed, true);
  assert.equal(await taskCount(), count, "the replay made no second task");
  const [a, b] = await Promise.all([service.resolve(request, "cli"), service.resolve(request, "cli")]);
  assert.equal(a.record.task_id, b.record.task_id);
  assert.equal(await taskCount(), count, "concurrent replays made no task");
  await assert.rejects(service.resolve({ ...request, prompt: "something else" }, "cli"), (e) => e.error?.code === "E_IDEMPOTENCY_CONFLICT");
  assert.equal(placementCommandId("01a1f5b2-c013-768e-b0ba-f7a46c27e643"), placementCommandId("01a1f5b2-c013-768e-b0ba-f7a46c27e643"));
  assert.match(placementCommandId("01a1f5b2-c013-768e-b0ba-f7a46c27e643"), /^01a1f5b2-c013-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("KAI-156: the receipt hashes the body the client sent; a receipt under the old normalized hash still replays", async () => {
  // `kairos placement` sends no task_id or provider_session_id; kairosd used to hash them as null.
  const sent = { command_id: uuidv7(Date.now()), cwd: repos.alpha, prompt: "Probe the receipt hash", create: false };
  const first = await service.handle(sent, "cli");
  assert.equal(first.receipt.input_hash, inputHash(sent), "the receipt names the request as sent");
  const again = await service.handle(sent, "cli");
  assert.equal(again.receipt.replayed, true);
  assert.equal(again.receipt.input_hash, inputHash(sent));
  await assert.rejects(service.handle({ ...sent, prompt: "another request" }, "cli"), (e) => e.error?.code === "E_IDEMPOTENCY_CONFLICT");
  // kairosd before KAI-156 stored the normalized hash; a retry of that command after the upgrade replays.
  const old = { command_id: uuidv7(Date.now()), cwd: repos.alpha, prompt: "Probe an old receipt", task: null, provider_session_id: null, create: false };
  const stored = await service.resolve(old, "cli");
  const normalized = inputHash({ cwd: old.cwd, prompt: old.prompt, task_id: null, provider_session_id: null, create: false });
  assert.equal(stored.receipt.input_hash, normalized, "kairosd's own placements keep the normalized hash");
  const retried = await service.handle({ command_id: old.command_id, cwd: old.cwd, prompt: old.prompt, create: false }, "cli");
  assert.equal(retried.receipt.replayed, true);
  assert.equal(retried.placement.placement_id, stored.record.placement_id);
});

test("placed/prompt-ticket and placed/explicit-task find the existing task", async () => {
  const count = await taskCount();
  const ticket = await resolve(repos.alpha, "Continue ALP-001: tests are missing");
  assert.equal(`${ticket.status}/${ticket.reason}`, "placed/prompt-ticket");
  assert.equal(ticket.task_key, "ALP-001");
  const explicit = await resolve(repos.alpha, "", { task: "alp-001" });
  assert.equal(`${explicit.status}/${explicit.reason}`, "placed/explicit-task");
  assert.equal(explicit.task_id, ticket.task_id);
  const byId = await resolve(repos.alpha, "", { task: ticket.task_id });
  assert.equal(byId.task_key, "ALP-001");
  assert.equal(await taskCount(), count);
  await assert.rejects(resolve(repos.alpha, "", { task: "NOPE-1" }), (e) => e.error?.code === "E_NOT_FOUND");
  // ALP-002 exists (the idempotency test), so this prompt names two tasks: neither wins.
  const two = await resolve(repos.alpha, "Compare ALP-001 with ALP-002");
  assert.equal(two.reason, "created-task");
  assert.equal(two.task_key, "ALP-003");
});

test("placed by origin: a clone with another common dir matches its project's remote", async () => {
  const r = await resolve(repos.clone, "Speed up the build");
  assert.equal(`${r.status}/${r.reason}`, "placed/created-task");
  assert.equal(r.project_id, beta);
  assert.equal(r.task_key, "BET-001");
  assert.equal(r.repository_id, repos.betaId);
});

test("project-inbox: no repository, unregistered repository, no task; unsorted work waits in the built-in All project", async () => {
  // KAI-187: the inbox is All (migration 0023), not an auto-created "Other" project.
  const none = await resolve(repos.plain, "Write the notes");
  assert.equal(`${none.status}/${none.reason}`, "project-inbox/no-repository");
  assert.equal(none.project_id, APP_PROJECT_ID);
  assert.equal(none.project_name, "All");
  assert.equal(none.project_inbox, true);
  assert.equal(none.task_key, "ALL-001");
  assert.equal(none.repository_id, null);
  const loose = await resolve(repos.loose, "Tidy up", { create: false });
  assert.equal(`${loose.status}/${loose.reason}`, "project-inbox/unregistered-repository");
  assert.equal(loose.project_id, none.project_id, "one inbox project");
  assert.equal(loose.task_id, null);
  const noTask = await resolve(repos.alpha, "   ");
  assert.equal(`${noTask.status}/${noTask.reason}`, "project-inbox/no-task");
  assert.equal(noTask.project_id, alpha);
  const inboxes = await store.all("SELECT count(*) AS n FROM projects WHERE name IN ('All', 'Other')");
  assert.equal(inboxes[0].n, 1, "no Other project is made beside All");
});

test("blocked-conflict: a task from another project, and two projects matching one checkout", async () => {
  const count = await taskCount();
  const conflict = await resolve(repos.beta, "", { task: "ALP-001" });
  assert.equal(`${conflict.status}/${conflict.reason}`, "blocked-conflict/conflicting");
  assert.equal(conflict.task_data_path, null);
  const gamma = (await store.run("project.create", { name: "Gamma" })).project_id;
  const repoG = makeRepo(tmp.dir, "gamma").primary;
  git(repoG, "remote", "add", "origin", "ssh://git@github.com/example/beta.git");
  await register(gamma, repoG);
  const ambiguous = await resolve(repos.clone, "Who owns this?");
  assert.equal(`${ambiguous.status}/${ambiguous.reason}`, "blocked-conflict/ambiguous");
  assert.deepEqual(ambiguous.candidates, [beta, gamma].sort());
  assert.equal(ambiguous.project_id, null);
  assert.equal(ambiguous.task_id, null);
  assert.equal(await taskCount(), count, "blocked placements create nothing");
  // The Beta checkout itself still matches Beta by common dir, and Gamma by origin: also ambiguous.
  assert.equal((await resolve(repos.beta, "x", { create: false })).reason, "ambiguous");
});

test("M9: a relaunch by provider session or from the agent's worktree keeps its one assignment", async () => {
  const task = (await store.all("SELECT id FROM tasks WHERE key = 'ALP-001'"))[0];
  const launched = await store.run("session.create", { task_id: task.id, agent_id: null, provider: "codex" });
  await store.apply("agent.bind_provider_identity", { agent_id: launched.agent_id, provider_session_id: "thread-qa-1" });
  const ws = (await store.all("SELECT w.immutable_path, w.branch FROM workspace_assignments wa JOIN workspaces w ON w.id = wa.workspace_id WHERE wa.agent_id = ?", launched.agent_id))[0];
  const bySession = await resolve(repos.plain, "anything", { provider_session_id: "thread-qa-1" });
  assert.equal(`${bySession.status}/${bySession.reason}`, "blocked-conflict/conflicting", "the session's task is Alpha's, the cwd is not");
  const fromRepo = await resolve(repos.alpha, "", { provider_session_id: "thread-qa-1" });
  assert.equal(`${fromRepo.status}/${fromRepo.reason}`, "placed/session-match");
  assert.equal(fromRepo.agent_id, launched.agent_id);
  assert.equal(fromRepo.workspace_path, ws.immutable_path);
  assert.equal(fromRepo.branch, ws.branch);
  // A real worktree at the assigned path: a launch from inside it names the same agent.
  git(repos.alpha, "worktree", "add", "-q", "-b", ws.branch, ws.immutable_path);
  const inside = await resolve(ws.immutable_path, "Continue ALP-001");
  assert.equal(`${inside.status}/${inside.reason}`, "placed/prompt-ticket");
  assert.equal(inside.agent_id, launched.agent_id);
  assert.equal(inside.workspace_path, ws.immutable_path);
  const assignments = await store.all("SELECT count(*) AS n FROM workspace_assignments WHERE agent_id = ?", launched.agent_id);
  assert.equal(assignments[0].n, 1);
});

test("the record refuses a symlinked placements folder", async () => {
  const support = join(tmp.dir, "support2");
  mkdirSync(support, { mode: 0o700 });
  mkdirSync(join(tmp.dir, "elsewhere"));
  symlinkSync(join(tmp.dir, "elsewhere"), join(support, "placements"));
  const other = createPlacementService(store.storage, { support, gitPath: "/usr/bin/git", env: process.env });
  await assert.rejects(other.resolve({ command_id: uuidv7(Date.now()), cwd: repos.alpha, prompt: "", task: null, provider_session_id: null, create: false }, "cli"), (e) => e.error?.code === "E_IO" && /symlink/.test(e.error.message));
  rmSync(join(support, "placements"));
});

// KAI-099: the desktop's New task has no working directory; it names the selected project.
test("project_id in place of cwd places from the project's one repository checkout", async () => {
  const body = { command_id: uuidv7(Date.now()), project_id: alpha, prompt: "Add a New task dialog\nwith routing" };
  const { placement: r } = await service.handle(body, "desktop");
  assert.equal(`${r.status}/${r.reason}`, "placed/created-task");
  assert.equal(r.project_id, alpha);
  assert.equal(r.task_title, "Add a New task dialog");
  assert.equal(r.repository_id, repos.alphaId);
  assert.equal(r.cwd, realpathSync(repos.alpha), "the record names the checkout placement ran from");
  const again = await service.handle(body, "desktop");
  assert.equal(again.placement.task_id, r.task_id, "a retry under the same command_id replays the task");
  assert.equal(again.receipt.replayed, true);
  const joined = (await service.handle({ command_id: uuidv7(Date.now()), project_id: alpha, prompt: `Continue ${r.task_key}` }, "desktop")).placement;
  assert.equal(`${joined.status}/${joined.reason}`, "placed/prompt-ticket", "a ticket key in the prompt joins that task, as Focus Queue routes it");
  assert.equal(joined.task_id, r.task_id);
});

test("project_id refuses a project with several repositories, and a body with neither cwd nor project_id", async () => {
  const count = await taskCount();
  const twin = makeRepo(tmp.dir, "alpha-two").primary;
  await register(alpha, twin);
  await assert.rejects(service.handle({ command_id: uuidv7(Date.now()), project_id: alpha, prompt: "x" }, "desktop"), (e) => e.error?.code === "E_INVALID_ARGUMENT" && /several repositories/.test(e.error.message));
  await assert.rejects(service.handle({ command_id: uuidv7(Date.now()), prompt: "x" }, "desktop"), (e) => e.error?.code === "E_INVALID_ARGUMENT" && e.error.details?.field === "cwd");
  await assert.rejects(service.handle({ command_id: uuidv7(Date.now()), project_id: "Alpha", prompt: "x" }, "desktop"), (e) => e.error?.details?.field === "project_id");
  assert.equal(await taskCount(), count, "a refused placement creates nothing");
});

// KAI-327: no repository is needed; the agent works in the project's folder, which only a launch makes.
test("KAI-327: project_id places a project without a repository, or with only a scratch one, from its folder", async () => {
  for (const scratchRepository of [false, true]) {
    const notes = (await store.run("project.create", { name: scratchRepository ? "Diary" : "Notes" })).project_id;
    if (scratchRepository) {
      mkdirSync(join(tmp.dir, "support", "scratch-workspaces"), { recursive: true });
      await register(notes, makeRepo(join(tmp.dir, "support", "scratch-workspaces"), notes).primary);
    }
    const { placement: r } = await service.handle({ command_id: uuidv7(Date.now()), project_id: notes, prompt: "Outline the essay" }, "desktop");
    assert.equal(r.status, "placed", r.message);
    assert.equal(r.project_id, notes);
    assert.equal(r.task_created, true);
    assert.equal(r.repository_id, null);
    assert.ok(r.cwd.endsWith(join("projects", notes, "workspace")), r.cwd);
  }
});

// KAI-182: a project's scratch repository (KAI-099) only stands in; a real checkout beside it is the one.
test("KAI-182: project_id places from the real checkout when a scratch repository is registered beside it", async () => {
  const tools = (await store.run("project.create", { name: "Toolbox" })).project_id;
  const scratchParent = join(tmp.dir, "support", "scratch-workspaces");
  mkdirSync(scratchParent, { recursive: true });
  await register(tools, makeRepo(scratchParent, tools).primary);
  const real = makeRepo(tmp.dir, "toolbox-real").primary;
  const realId = await register(tools, real);
  const { placement: r } = await service.handle({ command_id: uuidv7(Date.now()), project_id: tools, prompt: "Fix the release script" }, "desktop");
  assert.equal(`${r.status}/${r.reason}`, "placed/created-task");
  assert.equal(r.repository_id, realId);
  assert.equal(r.cwd, realpathSync(real));
});

// KAI-099 review fixes. Each case fails on the code before the fix (noted per test).
test("I3: a project-named placement stays in that project; a task of another project blocks and names both, a shared checkout does not", async () => {
  const eta = (await store.run("project.create", { name: "Eta" })).project_id;
  const zeta = (await store.run("project.create", { name: "Zeta" })).project_id;
  const etaRepo = makeRepo(tmp.dir, "eta").primary;
  git(etaRepo, "remote", "add", "origin", "https://github.com/example/shared.git");
  await register(eta, etaRepo);
  const zetaRepo = makeRepo(tmp.dir, "zeta").primary;
  git(zetaRepo, "remote", "add", "origin", "git@github.com:example/shared.git");
  await register(zeta, zetaRepo);
  const { key } = await store.run("task.create", { project_id: zeta, title: "Zeta work" });
  const count = await taskCount();
  // Before: placed/explicit-task in Zeta, because Zeta's repository shares the checkout's origin.
  const named = (await service.handle({ command_id: uuidv7(Date.now()), project_id: eta, task_id: key, prompt: "" }, "desktop")).placement;
  assert.equal(`${named.status}/${named.reason}`, "blocked-conflict/conflicting");
  assert.equal(named.project_id, eta);
  assert.match(named.message, /Eta/); assert.match(named.message, /Zeta/);
  assert.equal(await taskCount(), count, "a blocked project-scoped placement creates nothing");
  // KAI-323: Zeta shares the checkout's origin, but Eta is selected, so the launch is Eta's. Before: ambiguous.
  const own = (await service.handle({ command_id: uuidv7(Date.now()), project_id: eta, prompt: "New Eta work" }, "desktop")).placement;
  assert.equal(`${own.status}/${own.reason}`, "placed/created-task");
  assert.equal(own.project_id, eta);
  assert.equal(own.repository_path, realpathSync(etaRepo));
  assert.deepEqual(own.candidates, []);
  // With no project selected, the same checkout is still refused and creates nothing.
  const loose = await resolve(etaRepo, "Whose work is this?");
  assert.equal(`${loose.status}/${loose.reason}`, "blocked-conflict/ambiguous");
  assert.deepEqual(loose.candidates, [eta, zeta].sort());
  assert.equal(await taskCount(), count + 1);
});

// KAI-323: the live shape, where other projects are registered to the very same repository row.
test("KAI-323: a selected project wins a repository row several projects share; task matching stays inside it", async () => {
  const main = (await store.run("project.create", { name: "Theta" })).project_id;
  const left = (await store.run("project.create", { name: "Leftover one" })).project_id;
  const over = (await store.run("project.create", { name: "Leftover two" })).project_id;
  const path = makeRepo(tmp.dir, "theta").primary;
  const row = await register(main, path);
  assert.equal(await register(left, path), row);
  assert.equal(await register(over, path), row);
  const mine = await store.run("task.create", { project_id: main, title: "Theta login redirect" });
  const theirs = await store.run("task.create", { project_id: left, title: "Leftover login redirect" });
  const scopes = [];
  const choose = (task_id) => createPlacementService(store.storage, {
    support: join(tmp.dir, "support"), gitPath: "/usr/bin/git", env: process.env,
    matcher: { match: async (_id, _prompt, scope) => { scopes.push(scope); return { task_id, join: true }; } },
  });
  const body = (extra = {}) => ({ command_id: uuidv7(Date.now()), project_id: main, prompt: "Fix the login redirect", ...extra });
  for (const extra of [{}, { cwd: path }]) {
    const placed = (await service.handle(body(extra), "desktop")).placement;
    assert.equal(`${placed.status}/${placed.reason}`, "placed/created-task");
    assert.equal(placed.project_id, main);
    assert.equal(placed.repository_id, row);
  }
  const count = await taskCount();
  const joined = (await choose(mine.task_id).handle(body(), "desktop")).placement;
  assert.equal(`${joined.status}/${joined.reason}`, "placed/matched-task");
  assert.equal(joined.task_id, mine.task_id);
  assert.equal(await taskCount(), count, "a matched launch creates no task");
  assert.equal(scopes[0].project_id, main);
  assert.ok(scopes[0].tasks.some((t) => t.task_id === mine.task_id) && !scopes[0].tasks.some((t) => t.task_id === theirs.task_id), "the matcher sees only the selected project's tasks");
  // Even a matcher that names another project's task cannot move the launch there.
  const kept = (await choose(theirs.task_id).handle(body(), "desktop")).placement;
  assert.equal(`${kept.status}/${kept.reason}`, "placed/created-task");
  assert.equal(kept.project_id, main);
});

test("P1: a prompt naming a closed task creates a new task; an explicit task_id still finds it", async () => {
  const delta = (await store.run("project.create", { name: "Delta" })).project_id;
  await register(delta, makeRepo(tmp.dir, "delta").primary);
  const first = (await service.handle({ command_id: uuidv7(Date.now()), project_id: delta, prompt: "Old work" }, "desktop")).placement;
  await store.sql("UPDATE tasks SET status = 'resolved' WHERE id = ?", first.task_id);
  // Before: placed/prompt-ticket onto the resolved task.
  const again = (await service.handle({ command_id: uuidv7(Date.now()), project_id: delta, prompt: `Redo ${first.task_key}` }, "desktop")).placement;
  assert.equal(`${again.status}/${again.reason}`, "placed/created-task");
  assert.notEqual(again.task_id, first.task_id);
  const explicit = (await service.handle({ command_id: uuidv7(Date.now()), project_id: delta, task_id: first.task_key, prompt: "" }, "desktop")).placement;
  assert.equal(`${explicit.status}/${explicit.reason}`, "placed/explicit-task");
  assert.equal(explicit.task_id, first.task_id);
});

test("N1: a replayed project-named placement writes the first run's realpath cwd, even when blocked", async () => {
  const [{ id: delta }] = await store.all("SELECT id FROM projects WHERE name = 'Delta'");
  const [{ key }] = await store.all("SELECT key FROM tasks WHERE key = 'ALP-001'");
  const body = { command_id: uuidv7(Date.now()), project_id: delta, task_id: key, prompt: "" };
  const first = (await service.handle(body, "desktop")).placement;
  assert.equal(first.status, "blocked-conflict");
  const replay = await service.handle(body, "desktop");
  assert.equal(replay.receipt.replayed, true);
  // Before: "" (no repository on a blocked result, and the first run's directory is not re-read).
  assert.equal(replay.placement.cwd, first.cwd);
  assert.equal(replay.placement.cwd, realpathSync(join(tmp.dir, "delta")));
});

test("N2: cwd beside project_id must be that project's checkout, then places from the cwd inside it", async () => {
  const [{ id: delta }] = await store.all("SELECT id FROM projects WHERE name = 'Delta'");
  const count = await taskCount();
  // Before: project_id was ignored and the Beta checkout placed into Beta.
  await assert.rejects(
    service.handle({ command_id: uuidv7(Date.now()), project_id: delta, cwd: repos.beta, prompt: "Wrong place" }, "desktop"),
    (e) => e.error?.code === "E_INVALID_ARGUMENT" && e.error.details?.field === "cwd" && /Delta/.test(e.error.message),
  );
  assert.equal(await taskCount(), count);
  const sub = join(tmp.dir, "delta", "src");
  mkdirSync(sub, { recursive: true });
  const placed = (await service.handle({ command_id: uuidv7(Date.now()), project_id: delta, cwd: sub, prompt: "Right place" }, "desktop")).placement;
  assert.equal(`${placed.status}/${placed.reason}`, "placed/created-task");
  assert.equal(placed.project_id, delta);
  assert.equal(placed.cwd, sub, "the record names the caller's cwd");
});
