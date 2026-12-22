// KAI-335: the agent pane, mounted: a click on its status opens the agent's menu (Archive agent,
// Complete task, …), and a choice there sends the same commands as the queue row's menu.
import assert from "node:assert/strict";
import { test } from "node:test";
import { click, installFakeDom } from "./fake-dom.mjs";
import { FakeBridge, PROJECT, agentView, statusView, taskView } from "./fake-bridge.mjs";

const document = installFakeDom();
Object.assign(globalThis.window, { innerWidth: 1200, innerHeight: 800 });
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AgentPane } = await import("../dist/renderer/AgentPane.js");
const { ListModel } = await import("../dist/renderer/load.js");

async function until(what, read) {
  for (let i = 0; i < 400; i++) { const value = read(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 5)); }
  assert.fail(`never: ${what}`);
}
/** What an update changes: its body without the command's own fields. */
const changesOf = (call) => Object.fromEntries(Object.entries(call.body).filter(([field]) => !["command_id", "agent_id", "task_id", "expected_revision"].includes(field)));
const asleep = (over = {}) => agentView({ provider: "claude", runtime: null, revision: 3, status: statusView({ state: "sleeping", ended: "exited" }), ...over });

/** The pane of `agent`, whose task is in the list unless `listed` is false (a pane left open from another project). */
async function mount(t, { agent = asleep(), others = [], listed = true, bridge = new FakeBridge() } = {}) {
  let task = taskView({ title: "Ship it", agents: [agent, ...others] });
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: listed ? [task] : [], next_cursor: null }));
  bridge.on("task.get", async () => ({ task }));
  bridge.on("agent.get", async () => ({ agent }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  bridge.on("agent.update", async (body) => { agent = { ...agent, ...changesOf({ body }), revision: agent.revision + 1 }; task = { ...task, agents: [agent, ...others] }; return { agent }; });
  bridge.on("task.update", async (body) => { task = { ...task, ...changesOf({ body }), revision: task.revision + 1 }; return { task }; });
  bridge.on("status.feedback", async () => ({}));
  const loads = new ListModel(bridge);
  bridge.ksp.onEvent((msg) => loads.handleMessage(msg));
  await loads.load();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  root.render(createElement(AgentPane, { bridge, loads, agentId: agent.agent_id }));
  t.after(() => { root.unmount(); document.body.removeChild(container); loads.dispose(); });
  const has = (name) => (n) => (n.getAttribute("class") ?? "").split(" ").includes(name);
  const items = () => container.all(has("fq-menu-item"));
  const status = await until("the status button", () => container.all(has("status-line"))[0]);
  return {
    bridge, container, status,
    open: async (type) => { click(container, status, type); await until("the menu", () => items().length > 0); return items().map((n) => n.textContent.replace("✓", "")); },
    pick: (label) => click(container, items().find((n) => n.textContent === label)),
  };
}

test("a click or a right-click on the status opens the agent and task actions and the status marks", async (t) => {
  for (const type of ["click", "contextmenu"]) {
    const pane = await mount(t);
    assert.equal(pane.status.getAttribute("aria-haspopup"), "menu");
    const labels = await pane.open(type);
    for (const label of ["Agent done", "Archive agent", "Cancel agent", "Complete task", "Archive task", "Cancel task", "Status wrong?", "Status is right"]) assert.ok(labels.includes(label), `${type}: ${label} in ${labels.join(", ")}`);
  }
});

test("Archive agent archives only the agent; Complete task also completes the task, listed or not", async (t) => {
  const archive = await mount(t);
  await archive.open();
  archive.pick("Archive agent");
  await until("agent.update", () => archive.bridge.callsOf("agent.update").length === 1);
  assert.deepEqual(changesOf(archive.bridge.callsOf("agent.update")[0]), { resolution: "archived" });
  assert.equal(archive.bridge.callsOf("task.update").length, 0);
  for (const listed of [true, false]) {
    const complete = await mount(t, { listed });
    await complete.open();
    complete.pick("Complete task");
    await until(`task.update, listed ${listed}`, () => complete.bridge.callsOf("task.update").length === 1);
    assert.deepEqual(changesOf(complete.bridge.callsOf("agent.update")[0]), { resolution: "completed" });
    assert.deepEqual(changesOf(complete.bridge.callsOf("task.update")[0]), { status: "resolved" });
  }
});

test("Cancel task asks first, and a refused action says why in the header", async (t) => {
  const pane = await mount(t);
  pane.bridge.on("agent.update", async () => new Error("no room"));
  await pane.open();
  pane.pick("Cancel task");
  const confirm = await until("the confirm", () => pane.container.all((n) => n.getAttribute("role") === "alertdialog")[0]);
  assert.equal(pane.bridge.callsOf("agent.update").length, 0, "nothing is sent before the answer");
  click(pane.container, confirm.all((n) => n.textContent === "Cancel task" && n.nodeName === "BUTTON")[0]);
  await until("the failure", () => pane.container.textContent.includes("Nothing changed; the agent was not marked"));
  assert.equal(pane.bridge.callsOf("task.update").length, 0);
});

test("beside a live agent the task actions give way to a note; the marks still record what the header shows", async (t) => {
  const pane = await mount(t, { others: [agentView({ agent_id: "a2" })] });
  const labels = await pane.open();
  assert.ok(labels.includes("Archive agent")); assert.ok(!labels.includes("Complete task"));
  assert.match(pane.container.textContent, /1 other agent is still running/);
  pane.pick("Status is right");
  const { body } = await until("status.feedback", () => pane.bridge.callsOf("status.feedback")[0]);
  assert.equal(body.verdict, "right"); assert.equal(body.surface, "header"); assert.equal(body.shown.state, "sleeping");
});

test("a paired phone and another Mac's agent get no agent or task actions", async (t) => {
  const phone = Object.defineProperty(new FakeBridge(), "control", { value: { onState: () => () => {} } });
  const remote = asleep({ host: { host_id: "h2", label: "MacBook", online: true } });
  for (const options of [{ bridge: phone }, { agent: remote }]) {
    const labels = await (await mount(t, options)).open();
    assert.ok(labels.includes("Status wrong?"));
    assert.deepEqual(labels.filter((label) => /agent$|task$|done$/.test(label)), []);
  }
});
