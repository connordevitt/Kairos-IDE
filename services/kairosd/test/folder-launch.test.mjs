// KAI-327 end to end: a real kairosd and PTY host. An agent of a project without a repository starts in
// the project's folder with no worktree; provider_options choose a worktree or another folder; a relaunch
// keeps the workspace; a task's cleanup leaves the folder alone.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { client, socketPath, startReady, tempSupport } from "./helpers.mjs";
import { makeRepo } from "../../../packages/git/test/helpers.mjs";

const HOST = process.env.KAIROS_PTY_BIN;

test("a project without a repository launches in its folder, and the toggle and folder choose otherwise", { timeout: 60_000, skip: !HOST }, async (t) => {
  const support = tempSupport(t);
  const files = realpathSync(mkdtempSync(join(tmpdir(), "kairos-folder-launch-")));
  t.after(() => rmSync(files, { recursive: true, force: true }));
  const proc = await startReady(t, support, [], { hostBin: realpathSync(HOST) });
  const c = await client.connect(socketPath(support));
  t.after(() => c.close());
  const hello = await c.request("hello", client.helloBody(proc.token));
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const send = async (type, body) => { const r = await c.request(type, body); assert.equal(r.ok, true, `${type}: ${JSON.stringify(r.error)}`); return r.body; };
  const run = (type, body) => send(type, { command_id: uuidv7(Date.now()), ...body });
  const launch = (extra, options = {}) => ({ command_id: uuidv7(Date.now()), agent_id: null, provider: "generic", provider_options: { argv: ["/bin/cat"], ...options }, cols: 80, rows: 24, ...extra });
  const workspace = async (created) => (await send("workspace.inspect", { agent_id: created.agent_id })).workspace;

  const { project_id } = await run("project.create", { name: "Notes" });
  const places = await send("project.repositories", { project_id });
  assert.deepEqual(places.repositories, []);
  assert.equal(existsSync(places.folder), false, "reading makes nothing");

  // New Task's launch: placed by project, no directory named.
  const first = await send("session.create", launch({ placement: { project_id, prompt: "Outline the essay" } }));
  const task_id = first.placement.task_id;
  const ws = await workspace(first);
  assert.equal(ws.kind, "folder");
  assert.equal(ws.path, realpathSync(places.folder));
  assert.equal(ws.repository_id, null);
  assert.equal(ws.branch, null);
  assert.equal(ws.state, "ready");
  assert.deepEqual((await send("project.repositories", { project_id })).repositories, [], "no scratch repository was made");
  assert.equal(existsSync(join(support, "scratch-workspaces")), false);

  // New Agent on the task, in the same folder; then in a chosen one; then with a worktree.
  assert.equal((await workspace(await send("session.create", launch({ task_id })))).path, ws.path);
  const mine = join(files, "mine");
  mkdirSync(mine);
  writeFileSync(join(mine, "essay.md"), "keep");
  const chosen = await send("session.create", launch({ task_id }, { folder: mine }));
  assert.equal((await workspace(chosen)).path, mine);
  const own = await workspace(await send("session.create", launch({ task_id }, { worktree: true })));
  assert.equal(own.kind, "linked");
  assert.ok(own.branch.startsWith("kairos/"), own.branch);

  // Refusals name the field and start nothing.
  for (const [options, extra, field] of [
    [{ folder: join(files, "absent") }, {}, "provider_options.folder"],
    [{ folder: join(mine, "essay.md") }, {}, "provider_options.folder"],
    [{ folder: mine, worktree: true }, {}, "provider_options.folder"],
    [{ worktree: "no" }, {}, "provider_options.worktree"],
    [{ worktree: false }, { base: "HEAD" }, "base"],
  ]) {
    const refused = await c.request("session.create", launch({ task_id, ...extra }, options));
    assert.equal(refused.error?.code, "E_INVALID_ARGUMENT", JSON.stringify(options));
    assert.equal(refused.error.details.field, field);
  }

  // Changes has nothing to compare, and a relaunch returns to the same folder.
  const diff = await c.request("file.diff", { root: { kind: "workspace", agent_id: chosen.agent_id } });
  assert.equal(diff.error?.details?.reason, "no_base");
  await run("session.terminate", { session_id: chosen.session_id, runtime_epoch: chosen.runtime_epoch, grace_ms: 100 });
  const deadline = performance.now() + 15_000;
  for (;;) {
    const again = await c.request("session.create", launch({ task_id, agent_id: chosen.agent_id }));
    if (again.ok) { assert.equal((await workspace(again.body)).path, mine); break; }
    assert.ok(performance.now() < deadline, JSON.stringify(again.error));
    await new Promise((r) => setTimeout(r, 50));
  }

  // Cleanup offers the worktree only.
  const preview = await send("cleanup.preview", { scope: { task_id } });
  assert.deepEqual(preview.items.map((i) => i.path), [own.path]);
  assert.deepEqual(readdirSync(mine), ["essay.md"]);

  // Once the project has a repository, a launch gets a worktree by default, and off means its checkout.
  const repo = makeRepo(files, "essay");
  await run("project.add_repository", { project_id, path: repo.primary, integration_ref: "refs/heads/main" });
  assert.deepEqual((await send("project.repositories", { project_id })).repositories.map((r) => r.path), [realpathSync(repo.primary)]);
  assert.equal((await workspace(await send("session.create", launch({ task_id })))).kind, "linked");
  const direct = await workspace(await send("session.create", launch({ placement: { project_id, prompt: "Fix the build" } }, { worktree: false })));
  assert.deepEqual([direct.kind, direct.path], ["folder", realpathSync(repo.primary)]);
});
