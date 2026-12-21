// M16 section 3: the list model's subscribe-then-snapshot, event routing,
// coalescing, and reload behavior, driven by a fake bridge. No request may
// happen without an event or a user action (M16-C4).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, PROJECT, agentView, taskView } from "./fake-bridge.mjs";

function seeded() {
  const bridge = new FakeBridge();
  const t1 = taskView({ task_id: "t1", order_key: "b0" });
  const t2 = taskView({ task_id: "t2", title: "Task two", order_key: "a0" });
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async (body) => {
    if (body.statuses?.includes("resolved")) return { tasks: [taskView({ task_id: "t9", title: "Old", status: "resolved", order_key: "c0" })], next_cursor: null };
    return { tasks: [t1, t2], next_cursor: null };
  });
  bridge.on("task.get", async (body) => {
    const base = [t1, t2].find((t) => t.task_id === body.task_id) ?? taskView({ task_id: body.task_id });
    return { task: { ...base, title: `Task `, agents: [agentView({ task_id: body.task_id })] } };
  });
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return { bridge, t1, t2 };
}

test("snapshot: projects, then the selected project's tasks, in order_key order", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.equal(model.current.phase, "ready");
  assert.deepEqual(model.current.projects, [PROJECT]);
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t2", "t1"]); // ordinal by order_key
  assert.deepEqual(bridge.callsOf("attention.list").length, 1);
});

test("events queued during the snapshot drain after it (M16 section 3.1 steps 3-4)", async () => {
  const { bridge } = seeded();
  let releaseGet;
  const gate = new Promise((r) => (releaseGet = r));
  bridge.on("task.get", async (body) => {
    await gate;
    return { task: taskView({ task_id: body.task_id, title: `Task ${body.task_id}` }) };
  });
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  const loading = model.load();
  await new Promise((r) => setTimeout(r, 20));
  const loadId = model.current.loadId;
  bridge.event(loadId, "agent.status_changed", { aggregate_type: "agent", task_id: "t1", agent_id: "a1" });
  releaseGet();
  await loading;
  assert.equal(model.current.phase, "ready");
  // The queued event caused exactly one task.get re-read for t1 after the snapshot's reads.
  await new Promise((r) => setTimeout(r, 50));
  const gets = bridge.callsOf("task.get").filter((c) => c.body.task_id === "t1");
  assert.ok(gets.length >= 2, `expected the snapshot read plus one re-read, got ${gets.length}`);
});

test("events tagged with an old load_id are dropped", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const before = bridge.callsOf("task.get").length;
  bridge.event("load-999", "agent.status_changed", { task_id: "t1" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bridge.callsOf("task.get").length, before);
});

test("reload_required marks rows stale and reloads; old values survive the gap", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const tasksBefore = model.current.tasks;
  bridge.reloadRequired(model.current.loadId, "connection_lost");
  assert.equal(model.current.stale, true);
  assert.equal(model.current.tasks, tasksBefore);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(model.current.phase, "ready");
  assert.equal(model.current.stale, false);
});

test("agent.status_confirmed updates the age in place with zero requests", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const before = bridge.calls.length;
  bridge.event(model.current.loadId, "agent.status_confirmed", { task_id: "t1", agent_id: "a1", confirmed_at: "2026-11-21T01:00:00.000Z" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.calls.length, before);
  const agent = model.current.tasks.flatMap((t) => t.agents ?? []).find((a) => a.agent_id === "a1");
  assert.equal(agent.status.confirmed_at, "2026-11-21T01:00:00.000Z");
});

test("a burst of events for one task coalesces to at most two re-reads", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const before = bridge.callsOf("task.get").length;
  for (let i = 0; i < 100; i += 1) bridge.event(model.current.loadId, "agent.status_changed", { task_id: "t1", agent_id: "a1" });
  await new Promise((r) => setTimeout(r, 200));
  const rereads = bridge.callsOf("task.get").length - before;
  assert.ok(rereads <= 2, `expected at most 2 re-reads for a 100-event burst, got ${rereads}`);
});

test("an event for an unseen task is ignored; host attention events re-read the banner", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const before = bridge.callsOf("task.get").length;
  bridge.event(model.current.loadId, "agent.status_changed", { task_id: "elsewhere" });
  bridge.event(model.current.loadId, "attention.raised", { scope: "host", kind: "host_unresponsive" });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(bridge.callsOf("task.get").length, before);
  assert.equal(bridge.callsOf("attention.list").length, 2);
});

test("the Closed group loads lazily on expand, and a task that closes moves there", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.equal(model.current.closedTasks, null);
  await model.expandClosed();
  assert.deepEqual(model.current.closedTasks.map((t) => t.task_id), ["t9"]);
  // t1 closes: its next re-read moves it out of the open list.
  bridge.on("task.get", async (body) => ({ task: taskView({ task_id: body.task_id, status: "resolved" }) }));
  bridge.event(model.current.loadId, "task.status_changed", { task_id: "t1" });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(model.current.tasks.map((t) => t.task_id), ["t2"]);
  assert.deepEqual(model.current.closedTasks.map((t) => t.task_id), ["t1", "t9"]); // order_key ordinal: "a0" < "c0"
});

test("idle: zero requests after the load settles (M16-C4 shape)", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  await new Promise((r) => setTimeout(r, 300));
  const before = bridge.calls.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(bridge.calls.length, before);
});

const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

test("an event arriving before beginLoad resolves survives the snapshot boundary", async () => {
  const { bridge } = seeded();
  const original = bridge.ksp;
  Object.defineProperty(bridge, "ksp", { value: { ...original, beginLoad: async () => {
    const result = await original.beginLoad();
    bridge.event(result.load_id, "event", { type: "agent.status_changed", aggregate_type: "agent", payload: { task_id: "t1", agent_id: "a1" } });
    return result;
  } } });
  const model = new ListModel(bridge); bridge.ksp.onEvent((msg) => model.handleMessage(msg));
  await model.load(); await turn();
  assert.equal(bridge.callsOf("task.get").filter((call) => call.body.task_id === "t1").length, 2);
  model.dispose();
});

test("an overrun before the subscribe response starts a fresh load before any snapshot read", async () => {
  const { bridge } = seeded(); const original = bridge.ksp; let first = true;
  Object.defineProperty(bridge, "ksp", { value: { ...original, beginLoad: async () => {
    const result = await original.beginLoad();
    if (first) { first = false; bridge.reloadRequired(result.load_id, "overrun"); }
    return result;
  } } });
  const model = new ListModel(bridge); bridge.ksp.onEvent((msg) => model.handleMessage(msg));
  await model.load();
  assert.equal(bridge.callsOf("event.subscribe").length, 2);
  assert.equal(bridge.callsOf("project.list").length, 1);
  assert.equal(model.current.loadId, "load-2"); model.dispose();
});

test("late snapshot reads from the previous project cannot overwrite a new selection", async () => {
  const { bridge } = seeded(); const old = deferred(); const entered = deferred();
  bridge.on("project.list", async () => ({ projects: [PROJECT, { project_id: "p2", name: "Second" }], next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [taskView({ task_id: body.project_id === "p1" ? "old" : "new", project_id: body.project_id })], next_cursor: null }));
  bridge.on("task.get", async (body) => {
    if (body.task_id === "old") { entered.resolve(); await old.promise; }
    return { task: taskView({ task_id: body.task_id, project_id: body.task_id === "old" ? "p1" : "p2" }) };
  });
  const model = new ListModel(bridge); const first = model.load(); await entered.promise;
  await model.selectProject("p2"); old.resolve(); await first;
  assert.equal(model.current.selectedProjectId, "p2");
  assert.deepEqual(model.current.tasks.map((task) => task.task_id), ["new"]); model.dispose();
});

test("a fresh launch reopens the remembered project; an unknown one falls back to the first", async () => {
  const { bridge } = seeded();
  bridge.on("project.list", async () => ({ projects: [PROJECT, { project_id: "p2", name: "Second" }], next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [taskView({ task_id: `task-${body.project_id}`, project_id: body.project_id })], next_cursor: null }));
  const store = new Map(); const original = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: (key) => store.delete(key),
  } });
  try {
    const first = new ListModel(bridge); await first.load();
    assert.equal(first.current.selectedProjectId, "p1");
    await first.selectProject("p2"); first.dispose();
    const second = new ListModel(bridge); await second.load();
    assert.equal(second.current.selectedProjectId, "p2");
    assert.deepEqual(second.current.tasks.map((task) => task.task_id), ["task-p2"]); second.dispose();
    store.set("kairos.queue.project", "gone");
    const third = new ListModel(bridge); await third.load();
    assert.equal(third.current.selectedProjectId, "p1"); third.dispose();
  } finally {
    if (original === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original });
  }
});

test("a late event-driven reread cannot overwrite a newer full load", async () => {
  const { bridge } = seeded(); const gate = deferred(); const entered = deferred();
  const model = new ListModel(bridge); bridge.ksp.onEvent((msg) => model.handleMessage(msg)); await model.load();
  let delayed = true;
  bridge.on("task.get", async (body) => {
    if (body.task_id === "t1" && delayed) { delayed = false; entered.resolve(); await gate.promise; return { task: taskView({ task_id: "t1", title: "old" }) }; }
    return { task: taskView({ task_id: body.task_id, title: "new" }) };
  });
  bridge.event(model.current.loadId, "agent.status_changed", { task_id: "t1" }); await entered.promise;
  await model.load(); gate.resolve(); await turn();
  assert.equal(model.current.tasks.find((task) => task.task_id === "t1").title, "new"); model.dispose();
});

test("subscribe-unavailable snapshots remain explicitly stale rather than claiming live status", async () => {
  const { bridge } = seeded(); const original = bridge.ksp;
  Object.defineProperty(bridge, "ksp", { value: { ...original, beginLoad: async () => ({ ...await original.beginLoad(), subscribed: false }) } });
  const model = new ListModel(bridge); await model.load();
  assert.equal(model.current.phase, "ready"); assert.equal(model.current.subscriptionActive, false);
  assert.equal(model.current.stale, true); model.dispose();
});

test("disposing while a snapshot is pending fences all later state publication", async () => {
  const { bridge } = seeded(); const gate = deferred(); const entered = deferred();
  bridge.on("project.list", async () => { entered.resolve(); await gate.promise; return { projects: [PROJECT], next_cursor: null }; });
  const model = new ListModel(bridge); let publications = 0; model.subscribe(() => { publications += 1; });
  const loading = model.load(); await entered.promise; model.dispose(); const before = publications;
  gate.resolve(); await loading; assert.equal(publications, before); assert.equal(bridge.callsOf("task.list").length, 0);
});

test("an unseen agent-created task is verified against the selected project before appearing", async () => {
  const { bridge } = seeded(); const model = new ListModel(bridge);
  bridge.ksp.onEvent((msg) => model.handleMessage(msg)); await model.load();
  bridge.on("task.get", async (body) => ({ task: taskView({
    task_id: body.task_id, project_id: body.task_id === "foreign" ? "p2" : "p1",
    agents: [agentView({ agent_id: `agent-${body.task_id}`, task_id: body.task_id })],
  }) }));
  const before = bridge.callsOf("task.get").length;
  for (const id of ["foreign", "new"]) {
    bridge.event(model.current.loadId, "event", { type: "agent.created", aggregate_type: "agent", aggregate_id: `agent-${id}`, payload: { agent_id: `agent-${id}`, task_id: id } });
    await turn();
  }
  assert.equal(bridge.callsOf("task.get").length, before + 2);
  assert.equal(model.current.tasks.some((task) => task.task_id === "foreign"), false);
  assert.equal(model.current.tasks.find((task) => task.task_id === "new").agents[0].agent_id, "agent-new");
  model.dispose();
});

// Degraded mode (a kairosd without event.subscribe): no event will announce a
// launched or ended agent, so a command this window ran re-reads its task.
// With a live subscription the events do that, and the model reads nothing.
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const taskGets = (bridge, id) => bridge.callsOf("task.get").filter((c) => c.body.task_id === id).length;

test("degraded mode: a successful command re-reads its task once, and the new agent appears", async () => {
  const { bridge } = seeded();
  bridge.subscribed = false;
  const model = new ListModel(bridge);
  await model.load();
  assert.equal(model.current.subscriptionActive, false);
  const before = taskGets(bridge, "t1");
  bridge.on("task.get", async (body) => ({ task: { ...taskView({ task_id: body.task_id, order_key: "b0" }), agents: [agentView({ agent_id: "new-agent", task_id: body.task_id })] } }));
  model.commandSucceeded("t1");
  await settle();
  assert.equal(taskGets(bridge, "t1"), before + 1);
  assert.deepEqual(model.current.tasks.find((t) => t.task_id === "t1").agents.map((a) => a.agent_id), ["new-agent"]);
});

test("live subscription: a successful command reads nothing; events stay the only trigger (M16-C4)", async () => {
  const { bridge } = seeded();
  const model = new ListModel(bridge);
  await model.load();
  assert.equal(model.current.subscriptionActive, true);
  const calls = bridge.calls.length;
  model.commandSucceeded("t1", 5);
  await settle(20);
  assert.equal(bridge.calls.length, calls);
});

test("degraded mode with settleMs re-reads again after it, for a terminate's ended state", async () => {
  const { bridge } = seeded();
  bridge.subscribed = false;
  const model = new ListModel(bridge);
  await model.load();
  const before = taskGets(bridge, "t2");
  model.commandSucceeded("t2", 15);
  await settle();
  assert.equal(taskGets(bridge, "t2"), before + 1);
  await settle(40);
  assert.equal(taskGets(bridge, "t2"), before + 2);
});

test("a disposed model or one that is not loaded reads nothing on a command", async () => {
  const { bridge } = seeded();
  bridge.subscribed = false;
  const idle = new ListModel(bridge);
  idle.commandSucceeded("t1");
  const model = new ListModel(bridge);
  await model.load();
  model.commandSucceeded("t1", 10);
  model.dispose();
  const calls = bridge.calls.length;
  await settle(30);
  assert.equal(bridge.calls.length, calls, "the delayed re-read checks the generation");
  assert.equal(idle.current.phase, "idle", "a model that never loaded stays idle and read nothing");
});

// KAI-166: the terminal host's session slots ("Agents N/64"). Read with the snapshot and again only
// after an event that can move the count (a generation began or ended, or its spawn landed).
test("host slots: read with the snapshot, re-read on session start and end only, coalesced", async () => {
  const { bridge } = seeded();
  let used = 63;
  bridge.on("capacity.get", async () => ({ live_agent_count: 1, session_slots: { used, max: 64 } }));
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.deepEqual(model.current.hostSlots, { used: 63, max: 64 });
  assert.deepEqual(bridge.callsOf("capacity.get").map((c) => c.body), [{ max_age_ms: 60_000 }]);
  const loadId = model.current.loadId;
  // A status change is not a slot change: no read.
  bridge.event(loadId, "session.state_changed", { aggregate_type: "session", payload: { task_id: "elsewhere", from: "running", to: "waiting_input" } });
  await settle(20);
  assert.equal(bridge.callsOf("capacity.get").length, 1);
  // Another project's launch lands: one read, even for three events in a row.
  used = 64;
  bridge.event(loadId, "runtime.started", { aggregate_type: "session", payload: { task_id: "elsewhere" } });
  bridge.event(loadId, "session.state_changed", { aggregate_type: "session", payload: { task_id: "elsewhere", from: "starting", to: "running" } });
  bridge.event(loadId, "runtime.ended", { aggregate_type: "session", payload: { task_id: "elsewhere" } });
  await settle(30);
  assert.deepEqual(model.current.hostSlots, { used: 64, max: 64 });
  assert.ok(bridge.callsOf("capacity.get").length <= 3, "coalesced");
  assert.equal(model.current.stale, false);
});

test("KAI-178: a changed Maximum agents re-reads the slots; any other setting does not", async () => {
  const { bridge } = seeded();
  let max = 96;
  bridge.on("capacity.get", async () => ({ session_slots: { used: 63, max, auto: 96, host_max: 400 } }));
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const changed = (settings) => model.handleMessage({ kind: "event", load_id: model.current.loadId, event: { type: "settings.changed", body: { settings } } });
  max = 128;
  changed({ "sessions.max_agents": 128 });
  await settle(20);
  assert.equal(model.current.hostSlots.max, 128);
  const reads = bridge.callsOf("capacity.get").length;
  changed({ "sessions.max_agents": 128, "appearance.theme": "dark" });
  await settle(20);
  assert.equal(bridge.callsOf("capacity.get").length, reads);
  max = 96;
  changed({ "sessions.max_agents": null });
  await settle(20);
  assert.equal(model.current.hostSlots.max, 96, "back to Auto");
});

test("KAI-178: a Maximum agents change that lands while the list loads is applied after it", async () => {
  const { bridge } = seeded();
  let max = 96;
  const phases = [];
  const model = new ListModel(bridge);
  // The setting changes just after kairosd has answered the load's own read with the old cap.
  bridge.on("capacity.get", async () => {
    const session_slots = { used: 63, max, auto: 96, host_max: 400 };
    if (phases.length === 0) {
      phases.push(model.current.phase);
      max = 128;
      model.handleMessage({ kind: "event", load_id: model.current.loadId, event: { type: "settings.changed", body: { settings: { "sessions.max_agents": 128 } } } });
    }
    return { session_slots };
  });
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.deepEqual(phases, ["loading"], "the change arrived mid-load");
  await settle(20);
  assert.equal(model.current.hostSlots.max, 128);
});

test("host slots: absent, malformed, or unreadable (a phone, an older kairosd) shows nothing and never fails the load", async () => {
  const { bridge } = seeded();
  bridge.on("capacity.get", async () => ({ live_agent_count: 0 }));
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  assert.equal(model.current.hostSlots, null, "no host attached: no session_slots");

  const phone = seeded().bridge;
  phone.on("capacity.get", async () => Object.assign(new Error("not for remote devices"), { code: "E_ACCESS_LEVEL" }));
  const remote = new ListModel(phone);
  phone.ksp.onEvent((m) => remote.handleMessage(m));
  await remote.load();
  assert.equal(remote.current.phase, "ready");
  assert.equal(remote.current.hostSlots, null);
  assert.equal(remote.current.error, null);
  phone.event(remote.current.loadId, "runtime.ended", { aggregate_type: "session", payload: {} });
  await settle(20);
  assert.equal(phone.callsOf("capacity.get").length, 1, "a code that will not change on this connection stops the reads");

  const flaky = seeded().bridge;
  let fail = true;
  flaky.on("capacity.get", async () => (fail ? new Error("socket closed") : { session_slots: { used: 3, max: 64 } }));
  const retried = new ListModel(flaky);
  flaky.ksp.onEvent((m) => retried.handleMessage(m));
  await retried.load();
  assert.equal(retried.current.phase, "ready");
  assert.equal(retried.current.hostSlots, null);
  fail = false;
  flaky.event(retried.current.loadId, "runtime.started", { aggregate_type: "session", payload: {} });
  await settle(20);
  assert.deepEqual(retried.current.hostSlots, { used: 3, max: 64 }, "a passing failure is read again on the next event");
});

// KAI-233: each install restarts kairosd. The app reconnects seconds before it is ready, the load is
// refused, and the rows it had stay. This is the state in which Play opened no terminal.
async function refusedReload() {
  const { bridge } = seeded();
  let agent = agentView({ runtime: null, provider_session_id: "c1", revision: 3 });
  bridge.on("task.get", async (body) => ({ task: taskView({ task_id: body.task_id, order_key: "b0", agents: [agent] }) }));
  const ksp = bridge.ksp;
  let recovering = false;
  const fake = { ...ksp, beginLoad: async () => {
    if (recovering) throw Object.assign(new Error("event reader is not ready"), { code: "E_NOT_READY" });
    return ksp.beginLoad();
  } };
  const model = new ListModel({ ksp: fake });
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  recovering = true;
  bridge.reloadRequired(model.current.loadId, "connection_lost");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(model.current.phase, "failed");
  assert.equal(model.current.tasks.length, 2, "the rows stay");
  assert.equal(model.current.subscriptionActive, false, "and no longer claim live updates");
  return { bridge, model, ready: () => { recovering = false; }, play: () => { agent = { ...agent, runtime: { session_id: "s1", runtime_epoch: 2 } }; } };
}
const runtimeOf = (model) => model.current.tasks.find((t) => t.task_id === "t1").agents[0].runtime;

test("KAI-233: a load refused by a recovering kairosd runs again when it is ready", async () => {
  const f = await refusedReload();
  f.ready();
  f.bridge.reloadRequired("the refused load's id", "daemon_ready");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.model.current.phase, "ready");
  assert.equal(f.model.current.subscriptionActive, true);
});

test("KAI-233: after a failed load, Play's re-read still shows the new runtime", async () => {
  for (const reread of [(m) => m.refreshTask("t1"), (m) => m.refreshAgent("a1"), (m) => m.commandSucceeded("t1")]) {
    const f = await refusedReload();
    f.bridge.on("agent.get", async () => ({ agent: agentView({ runtime: { session_id: "s1", runtime_epoch: 2 }, revision: 3 }) }));
    assert.equal(runtimeOf(f.model), null);
    f.play();
    reread(f.model);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(runtimeOf(f.model), { session_id: "s1", runtime_epoch: 2 });
  }
});
