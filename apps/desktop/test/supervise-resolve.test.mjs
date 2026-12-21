// KAI-125: the Supervise resolve button (supervise/resolve.ts and the panel's
// KSP steps). KAI-138 (the maintainer 2026-12-04): agents are managed apart from
// their task. Agent done, Archive agent, and Cancel agent never change the
// task; Complete task, Archive task, and Cancel task do, and are offered only
// for the task's last active agent. Order: agent.update resolution, session.terminate (when
// live), wait for the ended state, then task.update. The resolution goes first
// so a kairosd that predates it refuses before any session ends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RESOLVE_GRACE_MS, lastActiveAgent, otherLiveAgents, resolveFailure, resolveMenu, resolvePlan, runResolve } from "../dist/renderer/supervise/resolve.js";
import { resolveSteps } from "../dist/renderer/supervise/SupervisePanel.js";
import { FakeBridge, agentView, statusView, taskView } from "./fake-bridge.mjs";

const NOW = Date.parse("2026-12-03T20:00:00Z");
const working = (id, task = "t1", extra = {}) => agentView({ agent_id: id, task_id: task, runtime: { session_id: `s-${id}`, runtime_epoch: 2 }, revision: 3, ...extra });
const idle = (id, task = "t1") => working(id, task, { status: statusView({ state: "waiting_input" }) });
const ended = (id, task = "t1") => agentView({ agent_id: id, task_id: task, runtime: null, status: statusView({ state: "completed", ended: "exited" }), revision: 1 });

test("the last active agent: no other agent of its task is live", () => {
  const a = idle("a1");
  assert.equal(lastActiveAgent(taskView({ agents: [a, ended("a2")] }), a), true);
  assert.equal(lastActiveAgent(taskView({ agents: [a, idle("a3")] }), a), false);
  const done = ended("a2");
  assert.equal(lastActiveAgent(taskView({ agents: [done] }), done), true, "an agent that already exited can still close its task");
});

test("for the only live agent: the agent actions leave the task open; the task actions are offered", () => {
  const agent = idle("a1");
  const task = taskView({ title: "Ship it", agents: [agent, ended("a0")] });
  const menu = resolveMenu(task, agent, "Builder", NOW);
  assert.deepEqual(menu.map((p) => p.action), ["done", "archive", "cancel-agent", "complete-task", "archive-task", "cancel-task"]);
  assert.deepEqual(menu.map((p) => p.label), ["Agent done", "Archive agent", "Cancel agent", "Complete task", "Archive task", "Cancel task"]);
  assert.deepEqual(menu.map((p) => p.scope), ["agent", "agent", "agent", "task", "task", "task"]);
  assert.deepEqual(menu.map((p) => p.resolution), ["completed", "archived", "closed", "completed", "archived", "closed"]);
  assert.deepEqual(menu.map((p) => p.task), [null, null, null, { status: "resolved" }, { archived: true }, { status: "cancelled" }],
    "an agent action never changes the task, even for its last live agent");
  assert.ok(menu.slice(0, 3).every((p) => /The task stays open\.$/.test(p.detail)), "the agent actions say the task persists");
  assert.ok(menu.every((p) => p.terminate), "a live agent's session ends first");
  assert.deepEqual(menu.map((p) => p.confirm === null), [true, true, true, true, true, false], "an idle agent resolves at once; cancelling a task always asks");
  assert.match(menu[5].confirm, /Cancel “Ship it”\?/);
  assert.deepEqual(menu.map((p) => p.danger), [false, false, false, false, false, true]);
});

test("beside another live agent: only the agent actions, which say the other agents keep running", () => {
  const agent = idle("a1");
  const task = taskView({ agents: [agent, working("a2"), idle("a3")] });
  const menu = resolveMenu(task, agent, "Builder", NOW);
  assert.deepEqual(menu.map((p) => p.action), ["done", "archive", "cancel-agent"]);
  assert.ok(menu.every((p) => p.task === null));
  assert.ok(menu.every((p) => /The task stays open and its other agents keep running\.$/.test(p.detail)));
  for (const action of ["complete-task", "archive-task", "cancel-task"]) assert.equal(resolvePlan(action, task, agent, "Builder", NOW), null, action);
  assert.equal(otherLiveAgents(task, agent), 2);
  assert.equal(otherLiveAgents(taskView({ agents: [agent, ended("a0")] }), agent), 0);
});

test("an agent still working asks before its session ends; an ended agent needs no terminate", () => {
  const busy = working("a1");
  const solo = taskView({ title: "T", agents: [busy] });
  assert.match(resolvePlan("done", solo, busy, "Builder", NOW).confirm, /^Builder is still working \(.+\)\. End it and mark it done\? The task stays open\.$/);
  assert.match(resolvePlan("cancel-agent", solo, busy, "Builder", NOW).confirm, /End it and cancel it\? The task stays open\.$/);
  assert.match(resolvePlan("complete-task", solo, busy, "Builder", NOW).confirm, /End it and complete “T”\?$/);
  const gone = ended("a1");
  const after = resolvePlan("cancel-agent", taskView({ agents: [gone] }), gone, "Builder", NOW);
  assert.equal(after.terminate, false);
  assert.equal(after.confirm, null);
});

function recorder(failAt = null) {
  const log = [];
  const step = (name, entry) => { log.push(entry); return Promise.resolve(failAt === name ? { ok: false, message: `${name} refused` } : { ok: true }); };
  return {
    log,
    steps: {
      terminate: (agent) => step("terminate", `terminate ${agent.agent_id}`),
      waitEnded: async (id) => { log.push(`wait ${id}`); },
      resolveAgent: (agent, resolution) => step("resolve", `resolve ${agent.agent_id} ${resolution}`),
      updateTask: (taskId, changes) => step("task", `task ${taskId} ${JSON.stringify(changes)}`),
    },
  };
}

test("a resolve runs the agent's resolution, terminate, the wait, then the task change, in that order", async () => {
  const agent = idle("a1");
  const task = taskView({ agents: [agent] });
  const r = recorder();
  assert.deepEqual(await runResolve(resolvePlan("complete-task", task, agent, "B", NOW), task, agent, r.steps), { ok: true });
  assert.deepEqual(r.log, ["resolve a1 completed", "terminate a1", "wait a1", 'task t1 {"status":"resolved"}']);
  for (const [action, resolution] of [["done", "completed"], ["archive", "archived"], ["cancel-agent", "closed"]]) {
    const solo = recorder();
    await runResolve(resolvePlan(action, task, agent, "B", NOW), task, agent, solo.steps);
    assert.deepEqual(solo.log, [`resolve a1 ${resolution}`, "terminate a1", "wait a1"], `${action} leaves the task alone, even for its last live agent`);
  }
  const both = recorder();
  await runResolve(resolvePlan("archive-task", task, agent, "B", NOW), task, agent, both.steps);
  assert.deepEqual(both.log, ["resolve a1 archived", "terminate a1", "wait a1", 'task t1 {"archived":true}']);
  const shared = taskView({ agents: [agent, working("a2")] });
  const s = recorder();
  await runResolve(resolvePlan("archive", shared, agent, "B", NOW), shared, agent, s.steps);
  assert.deepEqual(s.log, ["resolve a1 archived", "terminate a1", "wait a1"], "beside a live agent the task is left alone");
  const gone = ended("a1");
  const g = recorder();
  await runResolve(resolvePlan("cancel-agent", taskView({ agents: [gone] }), gone, "B", NOW), taskView({ agents: [gone] }), gone, g.steps);
  assert.deepEqual(g.log, ["resolve a1 closed"], "an ended agent is only marked");
  // KAI-233: the row was stale (Play had started it again); kairosd's answer shows it live, so Cancel ends it.
  const stale = recorder();
  const answered = { ...stale.steps, resolveAgent: async (...args) => ({ ...(await stale.steps.resolveAgent(...args)), live: true }) };
  await runResolve(resolvePlan("cancel-agent", taskView({ agents: [gone] }), gone, "B", NOW), taskView({ agents: [gone] }), gone, answered);
  assert.deepEqual(stale.log, ["resolve a1 closed", "terminate a1", "wait a1"]);
});

test("a failed step stops the rest and names itself", async () => {
  const agent = idle("a1");
  const task = taskView({ agents: [agent] });
  const plan = resolvePlan("complete-task", task, agent, "B", NOW);
  // A kairosd that predates resolutions refuses agent.update: nothing else runs, so no session ends.
  const r = recorder("resolve");
  const failed = await runResolve(plan, task, agent, r.steps);
  assert.deepEqual(failed, { ok: false, step: "resolve", message: "resolve refused" });
  assert.deepEqual(r.log, ["resolve a1 completed"], "no terminate, no task change after the agent was not marked");
  assert.equal(resolveFailure(failed, "Builder"), "Builder: Nothing changed; the agent was not marked. resolve refused");
  const t = recorder("terminate");
  assert.deepEqual(await runResolve(plan, task, agent, t.steps), { ok: false, step: "terminate", message: "terminate refused" });
  assert.deepEqual(t.log, ["resolve a1 completed", "terminate a1"], "the task is not touched while the session may still run");
  assert.equal(resolveFailure(await runResolve(plan, task, agent, recorder("terminate").steps), "Builder"), "Builder: The agent is marked, but its session did not end. terminate refused");
  const k = recorder("task");
  const late = await runResolve(plan, task, agent, k.steps);
  assert.equal(late.step, "task");
  assert.equal(resolveFailure(late, "Builder"), "Builder: The agent is resolved, but the task did not change. task refused");
});

/** A ListModel stand-in: the list, change listeners, and the hooks the command runners call. */
function fakeModel(tasks) {
  const listeners = new Set();
  const model = {
    current: { tasks, closedTasks: null, subscriptionActive: true, phase: "ready" },
    applied: [],
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    replace(next) { model.current = { ...model.current, tasks: next }; for (const fn of [...listeners]) fn(model.current); },
    listenerCount: () => listeners.size,
    commandSucceeded(taskId, settle) { model.applied.push(["commandSucceeded", taskId, settle]); },
    applyAgent(agent) { model.applied.push(["applyAgent", agent.agent_id]); },
    refreshAgent(id) { model.applied.push(["refreshAgent", id]); },
    applyTask(task) { model.applied.push(["applyTask", task.task_id]); },
    refreshTask(id) { model.applied.push(["refreshTask", id]); },
  };
  return model;
}

test("the panel's steps send the same KSP bodies as the agent pane and the rail", async () => {
  const agent = idle("a1");
  const task = taskView({ task_id: "t1", revision: 7, agents: [agent] });
  const model = fakeModel([task]);
  const bridge = new FakeBridge();
  bridge.on("session.terminate", () => ({ accepted: true }));
  bridge.on("agent.update", (body) => ({ agent: { ...agent, revision: 4, resolution: body.resolution } }));
  bridge.on("task.update", (body) => ({ task: { ...task, revision: 8, status: body.status } }));
  const steps = resolveSteps(bridge, model);
  assert.deepEqual(await steps.terminate(agent), { ok: true });
  const [terminate] = bridge.callsOf("session.terminate");
  assert.match(terminate.body.command_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({ ...terminate.body, command_id: "x" }, { command_id: "x", session_id: "s-a1", runtime_epoch: 2, grace_ms: RESOLVE_GRACE_MS });
  assert.deepEqual(await steps.resolveAgent(agent, "completed"), { ok: true, live: true }, "KAI-233: the answer says the session still runs");
  const [update] = bridge.callsOf("agent.update");
  assert.deepEqual({ ...update.body, command_id: "x" }, { command_id: "x", agent_id: "a1", expected_revision: 3, resolution: "completed" });
  assert.deepEqual(await steps.updateTask("t1", { status: "resolved" }, "Completing…"), { ok: true });
  const [change] = bridge.callsOf("task.update");
  assert.deepEqual({ ...change.body, command_id: "x" }, { command_id: "x", task_id: "t1", expected_revision: 7, status: "resolved" });
  assert.deepEqual(model.applied.filter(([kind]) => kind !== "commandSucceeded"), [["applyAgent", "a1"], ["applyTask", "t1"]]);
});

test("the panel's steps report refusals and wait for the ended state without polling", async () => {
  const agent = idle("a1");
  const task = taskView({ task_id: "t1", agents: [agent] });
  const model = fakeModel([task]);
  const bridge = new FakeBridge();
  bridge.on("session.terminate", () => Object.assign(new Error("not running"), { code: "E_SESSION_ENDED" }));
  bridge.on("agent.update", () => Object.assign(new Error("stale"), { code: "E_REVISION_CONFLICT", details: { current_revision: 9 } }));
  const steps = resolveSteps(bridge, model);
  const refused = await steps.terminate(agent);
  assert.equal(refused.ok, false);
  assert.match(refused.message, /E_SESSION_ENDED/);
  const conflict = await steps.resolveAgent(agent, "closed");
  assert.deepEqual(conflict, { ok: false, message: "This agent changed elsewhere. Look at it again, then resolve it." });
  assert.deepEqual(await steps.updateTask("gone", { status: "resolved" }, "x"), { ok: false, message: "The task is no longer in the list." });
  // The wait ends on the list's next change that shows the agent ended, and unsubscribes.
  let done = false;
  const wait = steps.waitEnded("a1").then(() => { done = true; });
  await Promise.resolve();
  assert.equal(done, false);
  assert.equal(model.listenerCount(), 1);
  model.replace([{ ...task, agents: [ended("a1")] }]);
  await wait;
  assert.equal(done, true);
  assert.equal(model.listenerCount(), 0);
  await steps.waitEnded("a1"); // already ended: returns at once
});

test("KAI-296: the queue row's menu is the pane's menu with Rename and scope first in the agent section, and the steps load from their own module", async () => {
  const { resolveItems } = await import("../dist/renderer/supervise/resolve.js");
  const steps = await import("../dist/renderer/supervise/resolve-steps.js");
  assert.equal(steps.resolveSteps, resolveSteps, "SupervisePanel re-exports the same steps");
  const agent = idle("a1");
  const task = taskView({ title: "Ship it", agents: [agent] });
  const requested = [];
  const items = resolveItems({
    plans: resolveMenu(task, agent, "Builder", NOW), roleItems: [], othersLive: 0, control: null, onRun: () => {},
    onRequest: (plan) => requested.push(plan.action),
    agentItems: [{ label: "Rename agent…", onSelect: () => {} }, { label: "Edit scope…", onSelect: () => {} }],
  });
  assert.deepEqual(items.map((i) => i.label ?? i.kind), [
    "This agent · task keeps going", "Rename agent…", "Edit scope…", "Agent done", "Archive agent", "Cancel agent",
    "separator", "Whole task", "Complete task", "Archive task", "Cancel task",
  ]);
  items.find((i) => i.label === "Archive agent").onSelect();
  items.find((i) => i.label === "Complete task").onSelect();
  assert.deepEqual(requested, ["archive", "complete-task"]);
  const beside = resolveItems({ plans: resolveMenu(taskView({ agents: [agent, idle("a2")] }), agent, "Builder", NOW), roleItems: [], othersLive: 1, control: null, onRun: () => {}, onRequest: () => {} });
  assert.equal(beside.at(-1).kind, "note", "beside a live agent the task section explains instead of offering");
});
