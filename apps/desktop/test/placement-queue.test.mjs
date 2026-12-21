// KAI-239: New Task and New Agent close on Launch; the launch goes on in the window's placement queue.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PLACEMENT_DONE_MS, PlacementQueue, placementQueueFor } from "../dist/renderer/queue/placement-queue.js";
import { createTaskJob, launchAgentJob, launchTaskJob, scheduleTaskJob } from "../dist/renderer/queue/placements.js";
import { PlacementList } from "../dist/renderer/queue/PlacementList.js";
import { TaskDraftStore } from "../dist/renderer/queue/task-drafts.js";
import { clearFirstPrompts, hasFirstPrompt } from "../dist/renderer/first-prompt.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";

const settle = async () => { for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const gate = () => { let open; const wait = new Promise((resolve) => { open = resolve; }); return { wait, open }; };
const fail = (code, message) => Object.assign(new Error(message), { code });

let store;
const realStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
beforeEach(() => {
  const map = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v) } });
  store = TaskDraftStore.browser();
  clearFirstPrompts();
});
afterEach(() => { if (realStorage === undefined) delete globalThis.localStorage; else Object.defineProperty(globalThis, "localStorage", realStorage); });

/** A queue whose long timers the test fires by hand, and whose user is idle until `touch()`. */
function rig() {
  const timers = [];
  let touched = 0;
  const queue = new PlacementQueue({ later: (work, ms) => { if (ms === 0) setImmediate(work); else timers.push({ work, ms }); }, activity: () => touched });
  return { queue, timers, touch: () => { touched += 1; }, phases: () => queue.current.map((j) => j.state.phase) };
}

const PLAN = { ok: true, provider: "claude", options: { argv: [], start_args: ["x"] } };
const DIMS = { cols: 80, rows: 24 };
function backend() {
  const bridge = new FakeBridge();
  let n = 0;
  bridge.on("placement.resolve", async () => ({ placement: { reason: "no-task", match: null } }));
  bridge.on("session.create", async () => { n += 1; return { agent_id: `a${n}`, session_id: `s${n}`, runtime_epoch: 1, placement: { task_id: `t${n}`, task_key: `KAI-${n}`, task_title: `Task ${n}`, task_created: true } }; });
  bridge.on("prompt.record", async () => ({}));
  bridge.on("task.get", async () => ({ task: { revision: 1 } }));
  bridge.on("task.update", async () => ({}));
  bridge.on("task.create", async () => ({ task_id: "t-new" }));
  return bridge;
}
function request(bridge, prompt, extra = {}) {
  const draft = store.put("p1", null, prompt);
  return { bridge, model: { commandSucceeded() {} }, projectId: "p1", projectName: "Kairos", prompt, fields: { title: "", summary: "", priority: undefined },
    extraction: undefined, activity: undefined, draft: { project_id: "p1", draft_id: draft.draft_id }, target: { remote: false, bridge }, plan: PLAN, dims: DIMS, ...extra };
}

test("add returns before any request goes out, so the sheet closes first", async () => {
  const bridge = backend();
  const { queue, phases } = rig();
  queue.add(launchTaskJob(request(bridge, "Fix the rail")));
  assert.equal(bridge.calls.length, 0);
  assert.deepEqual(phases(), ["queued"]);
  await settle();
  assert.deepEqual(bridge.calls.map((c) => c.type), ["placement.resolve", "session.create", "prompt.record"]);
});

test("launches pressed in a row go one at a time, in order, each once", async () => {
  const bridge = backend();
  const first = gate();
  const create = bridge.handlers.get("session.create");
  bridge.on("session.create", async (body) => { if (body.placement.prompt === "One") await first.wait; return create(body); });
  const { queue, phases } = rig();
  for (const prompt of ["One", "Two", "Three"]) queue.add(launchTaskJob(request(bridge, prompt)));
  await settle();
  assert.deepEqual(phases(), ["running", "queued", "queued"]);
  assert.equal(bridge.callsOf("placement.resolve").length, 1, "the next prompt is matched only once the first task exists");
  first.open();
  await settle();
  const sent = bridge.callsOf("session.create");
  assert.deepEqual(sent.map((c) => c.body.placement.prompt), ["One", "Two", "Three"]);
  assert.equal(new Set(sent.map((c) => c.body.command_id)).size, 3);
  assert.ok(sent.every((c) => c.body.placement.match === false), "already matched: kairosd does not match again");
  assert.deepEqual(phases(), ["done", "done", "done"]);
});

test("saving the prompt record does not hold back the next launch, and another Mac has its own lane", async () => {
  const bridge = backend();
  const never = gate();
  bridge.on("prompt.record", () => never.wait);
  const { queue } = rig();
  queue.add(launchTaskJob(request(bridge, "One")));
  queue.add(launchTaskJob(request(bridge, "Two")));
  await settle();
  assert.equal(bridge.callsOf("session.create").length, 2);

  const stuck = backend();
  stuck.on("session.create", () => never.wait);
  const mini = backend();
  const lanes = rig();
  lanes.queue.add(launchTaskJob(request(stuck, "Here")));
  lanes.queue.add(launchTaskJob(request(mini, "There", { target: { remote: true, bridge: mini, hostId: "h2", name: "Mac mini" } })));
  lanes.queue.add(createTaskJob(request(mini, "Only a task")));
  await settle();
  assert.equal(mini.callsOf("session.create").length, 1);
  assert.equal(mini.callsOf("placement.resolve").length, 0, "another Mac matches its own launches");
  assert.equal(mini.callsOf("task.create").length, 1, "creating a task waits for no launch");
});

test("a failure keeps the prompt, frees the queue, and Retry sends a new command", async () => {
  const bridge = backend();
  const create = bridge.handlers.get("session.create");
  let refuse = true;
  bridge.on("session.create", async (body) => { if (refuse && body.placement.prompt === "One") throw fail("E_LIMIT_SESSIONS", "full"); return create(body); });
  const { queue, phases } = rig();
  const id = queue.add(launchTaskJob(request(bridge, "One")));
  queue.add(launchTaskJob(request(bridge, "Two")));
  assert.deepEqual(store.list("p1"), [], "a launch being placed is not offered as a draft");
  await settle();
  assert.deepEqual(phases(), ["failed", "done"]);
  assert.match(queue.current[0].state.message, /E_LIMIT_SESSIONS: full/);
  refuse = false;
  queue.retry(id);
  await settle();
  const ones = bridge.callsOf("session.create").filter((c) => c.body.placement.prompt === "One");
  assert.equal(ones.length, 2);
  assert.notEqual(ones[0].body.command_id, ones[1].body.command_id);
  assert.deepEqual(phases(), ["done", "done"]);
  assert.equal(JSON.parse(localStorage.getItem("kairos.task-prompt-drafts.v1")).length, 0, "placed prompts leave no draft");
});

test("dismissing a failed or queued launch gives its prompt back to Drafts; a running one cannot be dismissed", async () => {
  const bridge = backend();
  const hold = gate();
  bridge.on("session.create", async () => { await hold.wait; throw fail("E_INTERNAL", "boom"); });
  const { queue, phases } = rig();
  const a = queue.add(launchTaskJob(request(bridge, "One")));
  const b = queue.add(launchTaskJob(request(bridge, "Two")));
  await settle();
  queue.dismiss(a);
  assert.deepEqual(phases(), ["running", "queued"], "kairosd already has it");
  queue.dismiss(b);
  assert.deepEqual(store.list("p1").map((d) => d.prompt), ["Two"]);
  hold.open();
  await settle();
  queue.dismiss(a);
  assert.deepEqual(store.list("p1").map((d) => d.prompt).sort(), ["One", "Two"]);
  assert.equal(bridge.callsOf("session.create").length, 1, "the cancelled launch never went out");
});

test("an uncertain match asks without blocking later launches; the answer places it", async () => {
  const match = { task_id: "t-old", task_key: "KAI-7", title: "Rail", confidence: 0.4, join: false };
  for (const [join, expected] of [[match, { task_id: "t-old" }], [null, { match: false }]]) {
    const bridge = backend();
    bridge.on("placement.resolve", async (body) => ({ placement: { reason: "no-task", match: body.prompt === "One" ? match : null } }));
    const { queue, phases } = rig();
    const id = queue.add(launchTaskJob(request(bridge, "One")));
    queue.add(launchTaskJob(request(bridge, "Two")));
    await settle();
    assert.deepEqual(phases(), ["ask", "done"]);
    queue.answer(id, { join });
    await settle();
    const { prompt: _prompt, project_id: _project, ...choice } = bridge.callsOf("session.create")[1].body.placement;
    assert.deepEqual(choice, expected);
    assert.equal(bridge.callsOf("placement.resolve").length, 2, "an answered prompt is not matched again");
  }
});

test("a finished launch opens its agent only when the user has done nothing since", async () => {
  const bridge = backend();
  const opened = [];
  const onLaunched = (id) => opened.push(id);
  const idle = rig();
  idle.queue.add(launchTaskJob(request(bridge, "One", { onLaunched })));
  await settle();
  assert.deepEqual(opened, ["a1"]);
  assert.deepEqual(idle.phases(), [], "opened: its row is gone");

  const busy = rig();
  const id = busy.queue.add(launchTaskJob(request(bridge, "Two", { onLaunched })));
  busy.touch();
  await settle();
  assert.deepEqual(opened, ["a1"], "focus stays where the user is typing");
  assert.match(busy.queue.current[0].state.text, /Created KAI-2/);
  assert.deepEqual(busy.timers.map((t) => t.ms), [PLACEMENT_DONE_MS]);
  busy.queue.open(id);
  assert.deepEqual(opened, ["a1", "a2"]);
  assert.deepEqual(busy.phases(), []);
});

test("Kimi's prompt needs its pane, so a Kimi launch placed in the background keeps its row", async () => {
  const bridge = backend();
  const { queue, timers, touch } = rig();
  queue.add(launchTaskJob(request(bridge, "One", { plan: { ok: true, provider: "kimi", options: {}, firstPrompt: "One" }, onLaunched() {} })));
  touch();
  await settle();
  assert.equal(hasFirstPrompt({ session_id: "s1", runtime_epoch: 1 }), true);
  assert.match(queue.current[0].state.text, /Open the agent to send it the prompt/);
  assert.equal(timers.length, 0, "it does not go by itself");
});

test("typed fields are saved on a new task, and a problem there stays readable", async () => {
  const bridge = backend();
  bridge.on("task.update", async () => { throw fail("E_REVISION_CONFLICT", "changed"); });
  const { queue, timers } = rig();
  queue.add(launchTaskJob(request(bridge, "One", { fields: { title: "Ship", summary: "", priority: "high" } })));
  await settle();
  const { command_id: _id, ...update } = bridge.callsOf("task.update")[0].body;
  assert.deepEqual(update, { task_id: "t1", expected_revision: 1, title: "Ship", priority: "high" });
  assert.deepEqual(bridge.callsOf("prompt.record")[0].body.name_task, ["summary"]);
  assert.match(queue.current[0].state.text, /was not saved: E_REVISION_CONFLICT: changed/);
  assert.equal(timers.length, 0);
});

test("a schedule that fails retries on the task it made, never a second one", async () => {
  const bridge = backend();
  let broken = true;
  bridge.on("schedule.add", async () => { if (broken) throw fail("E_INVALID_ARGUMENT", "no"); return { schedule: { schedule_id: "x" }, schedule_id: "x" }; });
  const { queue, phases } = rig();
  const id = queue.add(scheduleTaskJob(request(bridge, "Nightly", { when: { fireAtMs: Date.now() + 60_000, repeatEveryMs: null } })));
  await settle();
  assert.deepEqual(phases(), ["failed"]);
  broken = false;
  queue.retry(id);
  await settle();
  assert.equal(bridge.callsOf("task.create").length, 1);
  assert.equal(bridge.callsOf("schedule.add").length, 2);
  assert.deepEqual(phases(), ["done"]);
});

test("New Agent launches on its task with its name, and the list shows each state", async () => {
  const bridge = backend();
  const task = taskView({ task_id: "t1", title: "Login", key: "KAI-9" });
  const agent = (prompt) => launchAgentJob({ task, target: { remote: false, bridge }, plan: PLAN, dims: DIMS, prompt, name: "Reviewer", description: "", extraction: undefined, activity: undefined, draft: null, onLaunched() {} });
  const html = () => renderToStaticMarkup(createElement(PlacementList, { bridge }));
  const queue = placementQueueFor(bridge);
  assert.equal(html(), "", "nothing being placed, nothing shown");
  bridge.on("session.create", async () => { throw fail("E_TASK_CLOSED", "closed"); });
  queue.add(agent("Check it"));
  assert.match(html(), /Reviewer.*New agent on KAI-9.*Queued/);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await settle();
  const { command_id: _id, ...body } = bridge.callsOf("session.create")[0].body;
  assert.deepEqual(body, { task_id: "t1", agent_id: null, provider: "claude", provider_options: PLAN.options, cols: 80, rows: 24, title: "Reviewer" });
  assert.match(html(), /This task just closed\./);
  assert.match(html(), />Retry</);
});
