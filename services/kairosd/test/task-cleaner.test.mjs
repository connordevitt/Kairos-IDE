// KAI-295: the task cleaner. The model call is faked; the store, task.update, schemas, and (in the
// last test) the daemon, its Git read and its handlers are real.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanerVerdicts, commitsNaming } from "@kairos/domain/task-cleaner";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath } from "./helpers.mjs";

const dist = (path) => import(new URL(`../dist/${path}`, import.meta.url).href);
const { createTaskCleaner, CLEANER_FILE, CLEANER_SETTLE_MS } = await dist("core-agents/cleaner.js");
const { startDaemon } = await dist("daemon.js");
const { cleanerModel, readCoreSettings, updateCoreSettings } = await dist("core-agents/settings.js");

const NOW = Date.parse("2026-12-17T21:00:00.000Z");
const id = (n) => `0193a6f0-7c1e-7d2a-9b3c-4d5e6f70${n.toString(16).padStart(4, "0")}`;
const PROJECT = { project_id: id(1), name: "Demo" };

/** An in-memory task list behind the cleaner's identity reads and task.update. */
function world(t, rows, answer, over = {}) {
  const support = mkdtempSync(join(tmpdir(), "kairos-cleaner-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  let clock = NOW;
  const tasks = new Map(rows.map((row, i) => {
    const key = row.key ?? `DEM-${String(i + 1).padStart(3, "0")}`;
    return [key, { task_id: id(16 + i), project_id: PROJECT.project_id, key, title: `Task ${key}`, status: "backlog", order_key: "a", revision: 1, summary: null, priority: "medium", pinned: false, archived: false,
      created_at: "2026-12-01T00:00:00.000Z", updated_at: "2026-12-10T00:00:00.000Z", agents: [], ...row }];
  }));
  const byId = (taskId) => [...tasks.values()].find((x) => x.task_id === taskId) ?? null;
  const calls = []; const writes = [];
  const options = {
    support, now: () => clock, newId: () => uuidv7(), env: {}, trace: () => {},
    identity: {
      projectsAfter: async (after) => (after === null ? [PROJECT] : []),
      tasksAfter: async () => [...tasks.values()].map(({ agents: _agents, ...view }) => view),
      task: async (taskId) => { const x = byId(taskId); return x === null ? null : { ...x }; },
    },
    mutate: async (type, body) => {
      const x = byId(body.task_id);
      assert.equal(type, "task.update");
      assert.equal(body.expected_revision, x.revision);
      clock += 1_000;
      Object.assign(x, { archived: body.archived, revision: x.revision + 1, updated_at: new Date(clock).toISOString() });
      writes.push([x.key, body.archived]);
      return {};
    },
    commits: async () => ["2026-12-16 feat: finish the thing (DEM-001)", "2026-12-15 chore: DEM-0010 is another task"],
    scheduled: async () => new Set(),
    call: async (request) => { const input = JSON.parse(request.message); calls.push({ request, input }); return { tasks: await answer(input, tasks) }; },
    ...over,
  };
  const cleaner = createTaskCleaner(options);
  const run = async () => { cleaner.run(); await cleaner.settled(); return cleaner.report(); };
  return { support, tasks, calls, writes, cleaner, run, options, advance: (ms) => { clock += ms; } };
}
const verdict = (key, v, reason = "Because.") => ({ id: key, verdict: v, reason });
const live = { runtime: { session_id: "s", runtime_epoch: 1, runtime_id: "r" }, resolution: null };

test("the settings default to Sonnet 5.5 at medium, and each key round-trips", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-cleaner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(cleanerModel(readCoreSettings(dir)), { provider: "claude", model: "claude-sonnet-5-5", effort: "medium" });
  assert.deepEqual(cleanerModel(updateCoreSettings(dir, { "cleaner.provider": "codex", "cleaner.effort": "low" })), { provider: "codex", model: "gpt-6-luna", effort: "low" });
  assert.throws(() => updateCoreSettings(dir, { "cleaner.provider": "gemini" }), /must be one of/);
});

test("a commit counts for a task only when it names the whole key", () => {
  const commits = ["fix (KAI-29)", "fix (KAI-295)", "kai-29: more", "XKAI-29"];
  assert.deepEqual(commitsNaming("KAI-29", commits), ["fix (KAI-29)", "kai-29: more"]);
});

test("the reply keeps known tasks once, and an archive with a running agent or no reason becomes a question", () => {
  const task = (key, running_agents = 0) => ({ id: key, running_agents });
  const out = cleanerVerdicts({ tasks: [verdict("a-1", "archive"), verdict("A-1", "ask"), verdict("A-2", "archive"), verdict("A-3", "archive", " "), verdict("A-9", "archive"), verdict("A-4", "keep"), null] }, [task("A-1"), task("A-2", 1), task("A-3"), task("A-4")]);
  assert.deepEqual(out.map((v) => [v.id, v.verdict]), [["A-1", "archive"], ["A-2", "ask"], ["A-3", "ask"]]);
  assert.deepEqual(cleanerVerdicts({ tasks: "no" }, []), []);
});

test("a run archives the sure ones, asks about the doubtful ones, and sends the evidence", async (t) => {
  const w = world(t, [{}, {}, {}, { status: "resolved" }], () => [verdict("DEM-001", "archive", "A commit finished it."), verdict("DEM-002", "ask")]);
  mkdirSync(join(w.support, "tasks", "DEM-001"), { recursive: true });
  writeFileSync(join(w.support, "tasks", "DEM-001", "agent-log.md"), "# DEM-001 agent log\n\nAppend-only decisions, configuration, progress, and evidence.\n- merged and installed\n");
  const report = await w.run();
  assert.deepEqual([report.running, report.error, report.checked, report.model], [false, null, 3, "claude-sonnet-5-5"]);
  assert.deepEqual(report.items.map((i) => [i.key, i.outcome, i.reason]), [["DEM-001", "archived", "A commit finished it."], ["DEM-002", "ask", "Because."]]);
  assert.deepEqual(w.writes, [["DEM-001", true]], "nothing else is changed");
  const { input, request } = w.calls[0];
  assert.equal(request.settings.effort, "medium");
  assert.deepEqual(input.tasks[0].commits, ["2026-12-16 feat: finish the thing (DEM-001)"]);
  assert.equal(input.tasks[0].log_end, "- merged and installed");
  assert.deepEqual(input.finished, [{ id: "DEM-004", title: "Task DEM-004" }]);
});

test("pinned, scheduled, just-changed, archived and closed tasks never reach the model, whatever it answers", async (t) => {
  const recent = new Date(NOW - CLEANER_SETTLE_MS + 1_000).toISOString();
  const w = world(t, [{ pinned: true }, {}, { updated_at: recent }, { archived: true }, { status: "cancelled" }, {}],
    (_input, tasks) => [...tasks.keys()].map((key) => verdict(key, "archive")), { scheduled: async () => new Set([id(17)]) });
  await w.run();
  assert.deepEqual(w.calls[0].input.tasks.map((x) => x.id), ["DEM-006"]);
  assert.deepEqual(w.writes, [["DEM-006", true]]);
});

test("a task that gets an agent or an edit while the model reads is left alone", async (t) => {
  const w = world(t, [{}, {}, { agents: [live] }], (_input, tasks) => {
    tasks.get("DEM-001").agents = [live];
    tasks.get("DEM-002").revision += 1;
    return [verdict("DEM-001", "archive"), verdict("DEM-002", "archive"), verdict("DEM-003", "archive")];
  });
  const report = await w.run();
  assert.deepEqual(w.writes, []);
  assert.deepEqual(report.items.map((i) => [i.key, i.outcome]), [["DEM-003", "ask"]], "its agent already ran, so the user decides");
});

test("Archive, Keep and Undo: a kept task is not asked about again until it changes", async (t) => {
  const w = world(t, [{}, {}, {}], () => [verdict("DEM-001", "archive"), verdict("DEM-002", "ask"), verdict("DEM-003", "ask")]);
  await w.run();
  const of = (key) => w.tasks.get(key).task_id;
  let report = await w.cleaner.decide([of("DEM-002")], true, "desktop");
  assert.deepEqual(report.items.map((i) => [i.key, i.outcome]), [["DEM-001", "archived"], ["DEM-002", "archived"], ["DEM-003", "ask"]]);
  report = await w.cleaner.decide([of("DEM-001"), of("DEM-003")], false, "desktop");
  assert.deepEqual(report.items.map((i) => i.key), ["DEM-002"]);
  assert.equal(w.tasks.get("DEM-001").archived, false, "Undo brought it back");
  await assert.rejects(w.cleaner.decide([id(99)], true, "desktop"), (error) => error.error.code === "E_NOT_FOUND");

  // A restart reads the same report and the same kept tasks.
  w.advance(2 * CLEANER_SETTLE_MS);
  const again = createTaskCleaner(w.options);
  assert.deepEqual((await again.report()).items.map((i) => i.key), ["DEM-002"]);
  again.run(); await again.settled();
  assert.equal(w.calls.length, 1, "both open tasks were kept, so there was nothing to ask the model");
  w.tasks.get("DEM-003").updated_at = new Date(NOW + 1).toISOString();
  again.run(); await again.settled();
  assert.deepEqual(w.calls[1].input.tasks.map((x) => x.id), ["DEM-003"], "a changed task is read again");
});

test("at most ten questions per project, a failed call is reported, and a second press starts nothing", async (t) => {
  const many = Array.from({ length: 13 }, () => ({}));
  const w = world(t, many, (input) => input.tasks.map((x) => verdict(x.id, "ask")));
  const first = w.cleaner.run();
  assert.equal(first.running, true);
  assert.equal(w.cleaner.run().started_at, first.started_at);
  await w.cleaner.settled();
  const report = await w.cleaner.report();
  assert.deepEqual([w.calls.length, report.items.length, report.held_back], [1, 10, 3]);

  const broken = world(t, [{}], () => { throw new Error("usage limit"); });
  const failed = await broken.run();
  assert.deepEqual([failed.error, failed.items, failed.running], ["Demo: usage limit", [], false]);
});

test("through a strict kairosd: the repository's commits reach the model and the task is archived", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "feat: the cleaner's proof (DEM-001)");
  let seen = null;
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testCoreAgentCall: async (request) => {
    if (!request.systemPrompt.startsWith("You are Kairos's task cleaner")) return {};
    seen = JSON.parse(request.message);
    return { tasks: [verdict("DEM-001", "archive", "Its commit is on main.")] };
  } });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  const ok = (response) => { assert.equal(response.ok, true, JSON.stringify(response).slice(0, 600)); return response.body; };
  const projectId = ok(await c.request("project.create", { command_id: uuidv7(), name: "Demo" })).project_id;
  ok(await c.request("project.add_repository", { command_id: uuidv7(), project_id: projectId, path: repo }));
  const taskId = ok(await c.request("task.create", { command_id: uuidv7(), project_id: projectId, title: "Prove it", key: "DEM-001" })).task_id;

  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      const report = ok(await c.request("cleaner.report", {}));
      if (!report.running) return report;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return assert.fail("the run did not end");
  };
  assert.equal(ok(await c.request("cleaner.report", {})).started_at, null);
  ok(await c.request("cleaner.run", { command_id: uuidv7() }));
  assert.deepEqual([(await settle()).checked, seen], [0, null], "a task made a moment ago is left alone");

  // The task is only minutes old here, so the settle time is skipped by dating it back in the store.
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(support, "data", "kairos.db"));
  db.exec("PRAGMA busy_timeout = 5000");
  db.prepare("UPDATE tasks SET updated_at = updated_at - 7200000, created_at = created_at - 7200000 WHERE id = ?").run(taskId);
  db.close();
  ok(await c.request("cleaner.run", { command_id: uuidv7() }));
  const report = await settle();
  assert.equal(report.error, null);
  assert.match(seen.tasks[0].commits[0], /^\d{4}-\d\d-\d\d feat: the cleaner's proof \(DEM-001\)$/);
  assert.deepEqual(report.items.map((i) => [i.key, i.outcome]), [["DEM-001", "archived"]]);
  assert.equal(ok(await c.request("task.get", { task_id: taskId })).task.archived, true);
  assert.deepEqual(ok(await c.request("cleaner.decide", { command_id: uuidv7(), task_ids: [taskId], archive: false })).items, []);
  assert.equal(ok(await c.request("task.get", { task_id: taskId })).task.archived, false);
  assert.ok(existsSync(join(support, CLEANER_FILE)));
  assert.equal(Object.keys(JSON.parse(readFileSync(join(support, CLEANER_FILE), "utf8")).kept).length, 1);
});
