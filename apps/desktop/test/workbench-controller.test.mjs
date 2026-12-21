// KAI-091 Lane 4, M14 workbench controller: WorkbenchIntents over a fake
// Dockview surface. One panel per resource, .md routing, work-mode
// templates, manual changes persisting until reset or switch, restore with
// fallback, and closing an agent view never terminating its session.
// KAI-107: Supervise's template is the agent multiplexer, so the generic
// panel tests start from a saved welcome-only layout in Review mode.
// KAI-123: Supervise is agents only; any other view switches to Review first (mockups switch to Prototype).
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchController, SELECTED_AGENT_KEY } from "../dist/renderer/workbench/controller.js";
import { layoutStorageKey, serializeLayout, validateDockview } from "../dist/renderer/workbench/layout.js";
import { modeTemplate, placementFor } from "../dist/renderer/workbench/modes.js";
import { panelSpec } from "../dist/renderer/workbench/panels.js";
import { SUPERVISE_HOME } from "../dist/renderer/supervise/model.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, dockviewPayload, settle } from "./workbench-fakes.mjs";

const KEY = layoutStorageKey("main");
const TASK_ROOT = { kind: "task", task_id: "t1" };

/** A saved welcome-only layout in a mode: a workbench with no content yet. */
function welcomeStore(mode = "review") {
  return new MemoryStore({ [KEY]: serializeLayout("main", mode, dockviewPayload([panelSpec({ kind: "welcome" })])) });
}

function setup(opts = {}) {
  const timers = new FakeTimers();
  const storage = opts.storage ?? new MemoryStore();
  const tasks = new Map(Object.entries(opts.tasks ?? { a1: "t1", a2: "t2" }));
  const logs = [];
  const controller = new WorkbenchController({
    windowId: "main", storage, timers, writeDelayMs: 500,
    taskForAgent: (id) => tasks.get(id) ?? null,
    onLog: (e) => logs.push(e),
    ...(opts.initialAgentId !== undefined ? { initialAgentId: opts.initialAgentId } : {}),
    ...(opts.resolveTask !== undefined ? { resolveTask: opts.resolveTask } : {}),
  });
  const surface = new FakeSurface();
  if (opts.refuseFromJSON) surface.refuseFromJSON = true;
  return { controller, surface, storage, timers, logs, tasks };
}

test("an empty first launch shows the agent multiplexer in Supervise mode, at the tasks level", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.equal(surface.list[0].title, "Agents");
  assert.equal(controller.current.mode, "supervise");
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: null });
});

test("the remembered agent keeps the default Supervise layout one multiplexer, with no task lookup", async () => {
  let lookups = 0;
  const { controller, surface } = setup({ initialAgentId: "a9", tasks: {}, resolveTask: async () => { lookups += 1; return "t9"; } });
  controller.attach(surface);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.equal(lookups, 0, "the Supervise template needs no task");
  assert.equal(controller.current.selectedAgentId, null, "no tile shows the remembered agent yet");
  controller.superviseShown(["a8", "a9"]);
  assert.equal(controller.current.selectedAgentId, "a9", "the rail highlights it once a tile shows it");
  controller.superviseShown(["a8"]);
  assert.equal(controller.current.selectedAgentId, null, "and stops when no tile shows it (review of KAI-107)");
});

test("one panel per resource: reopening focuses the existing panel", async () => {
  const { controller, surface } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  controller.openDocument(TASK_ROOT, "plan.md");
  controller.openAgent("a1");
  controller.openDocument(TASK_ROOT, "plan.md");
  controller.openAgent("a1");
  controller.openDocument(TASK_ROOT, "plan.md");
  await settle();
  assert.deepEqual(surface.ids(), ["document:task:t1:plan.md", "agent:a1"]);
  assert.equal(surface.ops.filter((op) => op[0] === "add" && op[1] === "agent:a1").length, 1);
  assert.equal(surface.activePanelId(), "document:task:t1:plan.md");
  controller.openAgent("a1");
  assert.equal(surface.activePanelId(), "agent:a1", "reopening focuses");
});

test("the welcome panel gives way to the first real panel", async () => {
  const { controller, surface } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  controller.openDocument(TASK_ROOT, "data.md");
  await settle();
  assert.deepEqual(surface.ids(), ["document:task:t1:data.md"]);
  assert.deepEqual(surface.list[0].position, { referenceId: "welcome", direction: "within" });
});

test("the first agent opened into an empty workbench fills the mode's template", async () => {
  const { controller, surface, storage } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  controller.openAgent("a1");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  assert.equal(surface.activePanelId(), "agent:a1");
  assert.equal(storage.getItem(SELECTED_AGENT_KEY), "a1", "the focus agent is remembered for the next launch");
  assert.equal(controller.current.selectedAgentId, "a1");
  // KAI-122 lane D: a second agent retargets Review in place (each panel takes the old one's
  // group) rather than adding a terminal beside the first agent's Changes list.
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2"]);
  assert.deepEqual(surface.list.map((p) => p.position), [
    { referenceId: "changes:a1", direction: "within", inPlace: true }, { referenceId: "files:workspace:a1", direction: "within", inPlace: true },
    { referenceId: "evidence:t1", direction: "within", inPlace: true }, { referenceId: "agent:a1", direction: "within", inPlace: true },
  ]);
});

test("openDocument routes Markdown to the viewer and every other file to the editor; openEditor keeps Markdown in its one panel", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.openDocument(TASK_ROOT, "notes/README.md");
  controller.openDocument(TASK_ROOT, "context.json");
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "src/main.ts", "main.ts (agent)");
  controller.openEditor(TASK_ROOT, "plan.md");
  controller.openFiles({ kind: "workspace", agent_id: "a1" });
  controller.openEvidence("t1");
  await settle();
  // KAI-123: a document never opens in Supervise; the workbench switches to Review (no focus agent: its placeholder).
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), [
    "placeholder:diff",
    "document:task:t1:notes/README.md",
    "editor:task:t1:context.json",
    "editor:workspace:a1:src/main.ts",
    "document:task:t1:plan.md",
    "files:workspace:a1",
    "evidence:t1",
  ]);
  const [, readme, context, main, planEditor] = surface.list;
  assert.equal(readme.params.kind, "document");
  assert.equal(context.params.kind, "editor");
  assert.equal(main.title, "main.ts (agent)");
  assert.equal(readme.title, "README.md");
  // KAI-181: Markdown has one panel (Reading | Live Preview | Source); Edit opens it in Live Preview.
  assert.equal(planEditor.params.kind, "document");
  assert.equal(planEditor.title, "plan.md");
  const { takeEditorViewRequest } = await import("../dist/renderer/files/view-requests.js");
  assert.equal(takeEditorViewRequest(TASK_ROOT, "plan.md"), "live", "the panel is asked to open in Live Preview");
  assert.equal(context.title, "context.json");
});

test("new panels join a group of their own role", () => {
  const open = [{ id: "agent:a1", kind: "agent" }, { id: "document:task:t1:plan.md", kind: "document" }];
  assert.deepEqual(placementFor("agent", open, "document:task:t1:plan.md"), { referenceId: "agent:a1", direction: "within" });
  assert.deepEqual(placementFor("editor", open, "agent:a1"), { referenceId: "document:task:t1:plan.md", direction: "within" });
  assert.deepEqual(placementFor("document", [{ id: "agent:a1", kind: "agent" }], "agent:a1"), { referenceId: "agent:a1", direction: "right" });
  assert.deepEqual(placementFor("agent", [{ id: "document:x", kind: "document" }], "document:x"), { referenceId: "document:x", direction: "left" });
  assert.deepEqual(placementFor("files", open, "agent:a1"), { direction: "left" });
  assert.equal(placementFor("agent", [], null), undefined);
  // KAI-107: the multiplexer is a terminal-role panel.
  const mux = [{ id: "multiplexer", kind: "multiplexer" }];
  assert.deepEqual(placementFor("document", mux, "multiplexer"), { referenceId: "multiplexer", direction: "right" });
  assert.deepEqual(placementFor("files", mux, "multiplexer"), { direction: "left" });
});

test("closing an agent view detaches only: no ksp request is sent", async () => {
  const bridge = new FakeBridge();
  const { controller, surface } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  controller.openAgent("a1");
  controller.closePanel("agent:a1");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1"], "only the agent view closed");
  assert.deepEqual(bridge.calls, [], "the controller never calls the daemon");
  assert.equal(surface.ops.filter((op) => op[0] === "close" && op[1] === "agent:a1").length, 1);
  // The rail stops highlighting a closed agent, and reopening it works.
  assert.equal(controller.current.selectedAgentId, null);
  controller.openAgent("a1");
  await settle();
  assert.equal(controller.current.selectedAgentId, "a1");
});

test("the active agent panel drives the rail selection and the remembered agent", async () => {
  const { controller, surface, storage } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  controller.openAgent("a1");
  controller.openAgent("a2");
  await settle();
  assert.equal(controller.current.selectedAgentId, "a2");
  assert.equal(storage.getItem(SELECTED_AGENT_KEY), "a2");
  controller.openDocument(TASK_ROOT, "plan.md");
  await settle();
  assert.equal(controller.current.selectedAgentId, "a2", "a document panel keeps the agent selected");
  controller.openAgent("a1");
  await settle();
  assert.equal(controller.current.selectedAgentId, "a1");
});

test("mode templates: Supervise shows the multiplexer; Review shows the agent's changes, evidence, terminal; Prototype shows files and the preview placeholder (the canvas's side column is the terminal)", () => {
  const ctx = { agentId: "a1", taskId: "t1" };
  const ids = (mode) => modeTemplate(mode, ctx).map((p) => p.spec.id);
  assert.deepEqual(ids("supervise"), ["multiplexer"]);
  assert.deepEqual(ids("review"), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  assert.deepEqual(ids("prototype"), ["files:workspace:a1", "placeholder:preview"]);
  const review = modeTemplate("review", ctx);
  assert.equal(review[0].spec.title, "Changes");
  // KAI-122 lane E: Worktree and Evidence are tabs beside Changes; the terminal takes the right edge alone.
  assert.equal(review[1].spec.title, "Worktree");
  assert.deepEqual(review.slice(1, 3).map((p) => p.position), [{ referenceId: "changes:a1", direction: "within" }, { referenceId: "changes:a1", direction: "within" }]);
  assert.deepEqual(review[3].position, { direction: "right" });
  // Without an agent in focus, the templates keep their placeholders and never break.
  const none = { agentId: null, taskId: null };
  assert.deepEqual(modeTemplate("supervise", none).map((p) => p.spec.id), ["multiplexer"]);
  assert.deepEqual(modeTemplate("review", none).map((p) => p.spec.id), ["placeholder:diff"]);
  assert.deepEqual(modeTemplate("prototype", none).map((p) => p.spec.id), ["placeholder:preview"]);
});

test("switching modes applies the template; manual changes persist until reset or a switch", async () => {
  const { controller, surface, storage, timers } = setup({ initialAgentId: "a1" });
  controller.attach(surface);
  await settle();
  controller.setMode("review");
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  assert.equal(JSON.parse(storage.getItem(KEY)).mode, "review", "a mode switch is saved at once");

  // A manual change: the user opens a document and closes the template's lead panel.
  controller.openDocument(TASK_ROOT, "evidence/report.md");
  controller.closePanel("changes:a1");
  await settle();
  timers.advance(500);
  const saved = JSON.parse(storage.getItem(KEY));
  assert.deepEqual(Object.keys(saved.dockview.panels), ["files:workspace:a1", "evidence:t1", "agent:a1", "document:task:t1:evidence/report.md"]);

  // Selecting the current mode again keeps the manual layout.
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), ["files:workspace:a1", "evidence:t1", "agent:a1", "document:task:t1:evidence/report.md"]);

  // Reset restores the template.
  controller.resetLayout();
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);

  controller.setMode("prototype");
  await settle();
  assert.deepEqual(surface.ids(), ["files:workspace:a1", "placeholder:preview"]);
});

test("a saved manual layout restores on the next launch, with its mode", async () => {
  const first = setup({ initialAgentId: "a1" });
  first.controller.attach(first.surface);
  first.controller.setMode("prototype");
  first.controller.openDocument(TASK_ROOT, "index.html");
  await settle();
  first.controller.dispose();

  const second = setup({ storage: first.storage });
  second.controller.attach(second.surface);
  await settle();
  assert.equal(second.controller.current.mode, "prototype");
  assert.deepEqual(second.surface.ids(), ["files:workspace:a1", "placeholder:preview", "editor:task:t1:index.html"]);
  assert.equal(second.surface.ops.filter((op) => op[0] === "clear").length, 0, "restore does not rebuild from the template");
  assert.equal(second.controller.current.restoreNote, null);
});

test("layout writes are coalesced: a drag storm writes once after the delay", async () => {
  const { controller, surface, storage, timers } = setup({ initialAgentId: "a1" });
  controller.attach(surface);
  await settle();
  const before = storage.writes;
  for (let i = 0; i < 40; i += 1) { surface.userResize(); await settle(); timers.advance(10); }
  assert.equal(storage.writes, before, "no write during the storm");
  timers.advance(500);
  assert.equal(storage.writes, before + 1);
  surface.userMove();
  await settle();
  controller.flush();
  assert.equal(storage.writes, before + 2, "flush (window hide) writes now");
});

test("a stale saved layout falls back to the default layout of its mode and says why", async () => {
  const storage = new MemoryStore();
  const bad = dockviewPayload([panelSpec({ kind: "agent", agentId: "a1" })]);
  bad.panels["agent:a1"].contentComponent = "reports";
  storage.setItem(KEY, serializeLayout("main", "review", bad));
  const { controller, surface, logs } = setup({ storage, initialAgentId: "a1" });
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  assert.match(controller.current.restoreNote, /stale kind reports/);
  assert.match(logs.join("\n"), /fell back to the default/);
  assert.ok(!surface.ops.some((op) => op[0] === "fromJSON"), "an invalid payload never reaches Dockview");
  // The fallback replaced the stale layout on disk.
  assert.equal(JSON.parse(storage.getItem(KEY)).dockview.panels["agent:a1"].contentComponent, "agent");
});

test("a payload Dockview refuses falls back to the default layout", async () => {
  const storage = new MemoryStore();
  storage.setItem(KEY, serializeLayout("main", "supervise", dockviewPayload([panelSpec({ kind: "multiplexer" })])));
  const { controller, surface, logs } = setup({ storage, refuseFromJSON: true });
  controller.attach(surface);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.match(logs.join("\n"), /refused by the workbench/);
  assert.match(controller.current.restoreNote, /could not be restored/);
});

test("another window's layout or a corrupt payload never restores", async () => {
  for (const raw of [serializeLayout("compact", "review", dockviewPayload([panelSpec({ kind: "welcome" })])), "{corrupt"]) {
    const storage = new MemoryStore({ [KEY]: raw });
    const { controller, surface } = setup({ storage });
    controller.attach(surface);
    await settle();
    assert.deepEqual(surface.ids(), ["multiplexer"]);
    assert.equal(controller.current.mode, "supervise");
  }
});

test("intents before the workbench is ready queue and run on attach", async () => {
  const { controller, surface } = setup();
  controller.openAgent("a2");
  controller.openDocument({ kind: "project", project_id: "p1" }, "prd.md");
  controller.attach(surface);
  await settle();
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "a2" }, "the queued agent is revealed in the multiplexer");
  // KAI-123: the document then switches to Review, filled for the agent just revealed.
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2", "document:project:p1:prd.md"]);
});

test("a template missing the task completes once the task resolves, unless the user moved things", async () => {
  let resolveTask;
  const pending = new Promise((r) => { resolveTask = r; });
  const { controller, surface } = setup({ initialAgentId: "a9", tasks: {}, resolveTask: () => pending });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a9", "files:workspace:a9", "agent:a9"]);
  resolveTask("t9");
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a9", "files:workspace:a9", "agent:a9", "evidence:t9"]);
  assert.deepEqual(surface.list.at(-1).position, { referenceId: "changes:a9", direction: "within" }, "the late Evidence tab joins Changes' group");

  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  const second = setup({ initialAgentId: "a8", tasks: {}, resolveTask: () => late });
  second.controller.attach(second.surface);
  second.controller.setMode("review");
  await settle();
  second.controller.openDocument(TASK_ROOT, "data.md");
  await settle();
  resolveLate("t8");
  await settle();
  assert.deepEqual(second.surface.ids(), ["changes:a8", "files:workspace:a8", "agent:a8", "document:task:t1:data.md"], "a user change wins over the late template");
});

test("agent output never moves focus: the controller only acts on intents", async () => {
  // The controller has no event subscription of its own; this pins that its
  // only inputs are the intent methods and the surface's own events.
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.attach(surface);
  await settle();
  const ops = surface.ops.length;
  surface.userResize();
  await settle();
  assert.equal(surface.ops.length, ops, "a layout event triggers no panel operation");
});

test("a fallback completed by a late task lookup keeps its restore note", async () => {
  const stale = dockviewPayload([panelSpec({ kind: "welcome" })]);
  stale.panels["welcome"].contentComponent = "reports";
  const storage = new MemoryStore({ [KEY]: serializeLayout("main", "review", stale) });
  const { controller, surface } = setup({ storage, initialAgentId: "a7", tasks: {}, resolveTask: async () => "t7" });
  controller.attach(surface);
  await settle();
  await settle();
  assert.deepEqual(surface.ids(), ["changes:a7", "files:workspace:a7", "agent:a7", "evidence:t7"]);
  assert.match(controller.current.restoreNote, /stale kind reports/);
  controller.dismissRestoreNote();
  assert.equal(controller.current.restoreNote, null);
});

// Review of 260f463, finding 5: open() accepted resources the layout
// validator refuses, so Dockview held a panel the host filtered out, the next
// open threw "already exists", and the next restore dropped the layout.
test("invalid resources are refused on open, and the layout stays restorable", async () => {
  const { controller, surface, storage, logs } = setup();
  controller.attach(surface);
  for (const path of ["notes\\a.md", "x/.git/a.md", "../up.md", "/abs.md", "a//b.md", ""]) {
    controller.openDocument(TASK_ROOT, path);
    controller.openDocument(TASK_ROOT, path);
    controller.openEditor(TASK_ROOT, path);
  }
  controller.openAgent("");
  controller.openFiles({ kind: "disk", path: "/" });
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"], "no invalid panel was created");
  assert.equal(controller.current.mode, "supervise", "a refused open does not leave Supervise");
  assert.equal(logs.filter((l) => /refused to open an invalid/.test(l)).length, 20);
  controller.openDocument(TASK_ROOT, "notes/a.md");
  await settle();
  controller.flush();
  const again = setup({ storage });
  again.controller.attach(again.surface);
  await settle();
  assert.deepEqual(again.surface.ids(), ["placeholder:diff", "document:task:t1:notes/a.md"]);
  assert.equal(again.controller.current.mode, "review");
  assert.equal(again.controller.current.restoreNote, null);
});

test("a late task lookup adds the missing panels without rebuilding the terminal", async () => {
  let resolveTask;
  const pending = new Promise((r) => { resolveTask = r; });
  const { controller, surface } = setup({ initialAgentId: "a9", tasks: {}, resolveTask: () => pending });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.focusPanel("agent:a9");
  const before = surface.ops.length;
  resolveTask("t9");
  await settle();
  const after = surface.ops.slice(before);
  assert.deepEqual(surface.ids(), ["changes:a9", "files:workspace:a9", "agent:a9", "evidence:t9"]);
  assert.ok(!after.some((op) => op[0] === "clear"), "no clear");
  assert.ok(!after.some((op) => op[0] === "add" && op[1] === "agent:a9"), "the agent panel is not remounted");
  assert.equal(surface.activePanelId(), "agent:a9", "focus stays on the terminal");
});

test("layout validation ignores inherited keys such as constructor", () => {
  const p = panelSpec({ kind: "welcome" });
  const payload = dockviewPayload([p]);
  payload.grid.root.data[0].data.views.push("constructor");
  assert.match(validateDockview(payload), /missing panel constructor/);
});

// KAI-107: the Supervise multiplexer ---------------------------------------

const NAV_KEY = "kairos.supervise.nav:main";

test("a rail click in Supervise reveals the agent in the multiplexer instead of opening a second terminal view", async () => {
  const { controller, surface, storage } = setup();
  controller.attach(surface);
  await settle();
  controller.openAgent("a1");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"], "no agent panel: the multiplexer already shows the session");
  assert.ok(!surface.ops.some((op) => op[0] === "add" && op[1] === "agent:a1"));
  // Every task stays in view: at the tasks level the agent's tile is revealed, not its task opened.
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "a1" });
  assert.equal(surface.activePanelId(), "multiplexer");
  assert.equal(storage.getItem(SELECTED_AGENT_KEY), "a1");
  controller.superviseShown(["a1"]); // the panel reports the revealed tile
  assert.equal(controller.current.selectedAgentId, "a1");
  assert.deepEqual(JSON.parse(storage.getItem(NAV_KEY)), { taskId: null, page: 0, reveal: "a1" });
  // Inside a task, a rail click on another task's agent shows that task's agents.
  controller.superviseOpenTask("t1");
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(controller.current.supervise, { taskId: "t2", page: 0, reveal: "a2" });
});

test("an agent the list does not know yet is revealed once its task resolves, unless the user navigated", async () => {
  const { controller, surface } = setup({ tasks: {}, resolveTask: async (id) => (id === "a9" ? "t9" : null) });
  controller.attach(surface);
  controller.openAgent("a9");
  await settle();
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "a9" }, "the tasks level needs no lookup");
  controller.superviseOpenTask("t1");
  controller.openAgent("a9");
  await settle();
  assert.deepEqual(controller.current.supervise, { taskId: "t9", page: 0, reveal: "a9" });

  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  const second = setup({ tasks: {}, resolveTask: () => late });
  second.controller.attach(second.surface);
  second.controller.superviseOpenTask("t2");
  second.controller.openAgent("a8");
  second.controller.superviseOpenTask("t1");
  resolveLate("t8");
  await settle();
  assert.deepEqual(second.controller.current.supervise, { taskId: "t1", page: 0, reveal: null }, "the user's navigation wins");
});

test("multiplexer navigation: open a task, pick a tab, go back; the place survives a relaunch", async () => {
  const { controller, surface, storage } = setup();
  controller.attach(surface);
  controller.superviseOpenTask("t1");
  assert.deepEqual(controller.current.supervise, { taskId: "t1", page: 0, reveal: null });
  controller.supervisePage(1);
  assert.deepEqual(controller.current.supervise, { taskId: "t1", page: 1, reveal: null });
  controller.supervisePage(-1);
  controller.supervisePage(1.5);
  assert.equal(controller.current.supervise.page, 1, "invalid pages are ignored");
  controller.superviseBack();
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "t1" }, "back lands on the page holding the task just left");
  controller.superviseOpenTask("t2");
  controller.dispose();
  const again = setup({ storage });
  assert.deepEqual(again.controller.current.supervise, { taskId: "t2", page: 0, reveal: null });
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"], "navigation never rebuilds the layout");
});

test("KAI-175: zoom a pane inside a task; Back restores the grid first, then the tasks level; navigation and search clear it", () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.superviseZoom("a1");
  assert.equal(controller.current.superviseZoom, null, "no zoom at the tasks level");
  controller.superviseOpenTask("t1");
  controller.supervisePage(1);
  controller.superviseZoom("a1");
  assert.equal(controller.current.superviseZoom, "a1");
  controller.superviseBack();
  assert.equal(controller.current.superviseZoom, null);
  assert.deepEqual(controller.current.supervise, { taskId: "t1", page: 1, reveal: null }, "back from a zoom keeps the task and its page");
  controller.superviseZoom("a1");
  controller.superviseQuery("x");
  assert.equal(controller.current.superviseZoom, null, "search clears the zoom");
  controller.superviseQuery("");
  controller.superviseZoom("a1");
  controller.superviseOpenTask("t2");
  assert.equal(controller.current.superviseZoom, null, "navigation clears the zoom");
  controller.superviseZoom("a2");
  controller.superviseUnzoom();
  assert.equal(controller.current.superviseZoom, null);
  controller.superviseBack();
  assert.equal(controller.current.supervise.taskId, null);
});

test("Reset layout in Supervise returns the multiplexer to the tasks level; a mode switch keeps the place", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.superviseOpenTask("t1");
  controller.setMode("review");
  controller.setMode("supervise");
  await settle();
  assert.equal(controller.current.supervise.taskId, "t1");
  controller.resetLayout();
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: null });
});

test("focusing a tile's terminal selects that agent for the rail; closing the multiplexer clears it", async () => {
  const { controller, surface, storage } = setup();
  controller.attach(surface);
  await settle();
  controller.superviseShown(["a1", "a2"]);
  controller.superviseFocusAgent("a2");
  assert.equal(controller.current.selectedAgentId, "a2");
  assert.equal(storage.getItem(SELECTED_AGENT_KEY), "a2");
  controller.closePanel("multiplexer");
  await settle();
  assert.equal(controller.current.selectedAgentId, null);
  // An agent clicked into the emptied workbench brings the Supervise template back and reveals it.
  controller.openAgent("a1");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "a1" });
});

test("a multiplexer opened in Review mode by hand still reveals agents rather than adding terminals", async () => {
  const storage = new MemoryStore({ [KEY]: serializeLayout("main", "review", dockviewPayload([panelSpec({ kind: "multiplexer" })])) });
  const { controller, surface } = setup({ storage });
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "review");
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.equal(controller.current.supervise.reveal, "a2");
});

test("a Supervise layout saved before the multiplexer quietly gives way to it once; other modes still restore", async () => {
  const old = (mode, panels) => JSON.stringify({ ...JSON.parse(serializeLayout("main", mode, dockviewPayload(panels))), version: 1 });
  const agent = panelSpec({ kind: "agent", agentId: "a1" });
  const plan = panelSpec({ kind: "document", root: TASK_ROOT, path: "plan.md" }, "Plan");
  const first = setup({ storage: new MemoryStore({ [KEY]: old("supervise", [agent, plan]) }) });
  first.controller.attach(first.surface);
  await settle();
  assert.deepEqual(first.surface.ids(), ["multiplexer"]);
  assert.equal(first.controller.current.restoreNote, null, "a planned migration shows no warning (review of KAI-107)");
  assert.match(first.logs.join("\n"), /now shows agents side by side/);
  assert.equal(JSON.parse(first.storage.getItem(KEY)).version, 2, "the replacement is saved in the new version");

  const review = setup({ storage: new MemoryStore({ [KEY]: old("review", [agent, plan]) }) });
  review.controller.attach(review.surface);
  await settle();
  assert.equal(review.controller.current.mode, "review");
  assert.deepEqual(review.surface.ids(), ["agent:a1", "document:task:t1:plan.md"]);
  assert.equal(review.controller.current.restoreNote, null);
});

test("settling aligns the place with the screen without cancelling a pending reveal, and ignores a stale screen", async () => {
  let resolveLate;
  const late = new Promise((r) => { resolveLate = r; });
  const { controller, surface } = setup({ tasks: {}, resolveTask: () => late });
  controller.attach(surface);
  await settle();
  controller.superviseOpenTask("t1");
  const drawn = controller.current.supervise;
  controller.openAgent("a9"); // inside a task, its task is still being looked up
  controller.superviseSettle(drawn, { taskId: "t1", page: 1, reveal: null });
  assert.deepEqual(controller.current.supervise, { taskId: "t1", page: 1, reveal: null });
  resolveLate("t9");
  await settle();
  assert.deepEqual(controller.current.supervise, { taskId: "t9", page: 0, reveal: "a9" }, "the user's reveal still lands");
  controller.superviseSettle(drawn, SUPERVISE_HOME);
  assert.equal(controller.current.supervise.taskId, "t9", "a settle computed from an older state is ignored");
});

// KAI-121: the multiplexer and the rail select each other's item.
test("a tile click bumps pickSeq even when that tile is already highlighted", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  controller.superviseShown(["a1", "a2"]);
  const before = controller.current.pickSeq;
  controller.superviseFocusAgent("a1");
  controller.superviseFocusAgent("a1");
  assert.equal(controller.current.selectedAgentId, "a1");
  assert.equal(controller.current.pickSeq, before + 2, "the rail re-shows the task on each pick");
});

test("a selected task card highlights its agent in the multiplexer at the level the user is on", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  controller.superviseShown(["a1", "a2"]);
  controller.superviseFocusAgent("a1");
  const seq = controller.current.pickSeq;
  // Tasks level: the task's tile page is revealed and its lead agent highlighted.
  controller.superviseSelectTask("t2", "a2");
  assert.equal(controller.current.focusAgentId, "a2");
  assert.equal(controller.current.selectedAgentId, "a2");
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "t2" });
  assert.equal(controller.current.pickSeq, seq, "a card selection is not a tile pick");
  // Agents level of another task: the multiplexer follows to the selected task's agents.
  controller.superviseOpenTask("t1");
  controller.superviseSelectTask("t2", "a2");
  assert.deepEqual(controller.current.supervise, { taskId: "t2", page: 0, reveal: "a2" });
  // No panel takes focus and nothing opens.
  assert.deepEqual(surface.ids(), ["multiplexer"]);
});

test("a selected task card changes nothing while no multiplexer is open", async () => {
  const { controller, surface } = setup({ storage: welcomeStore() });
  controller.attach(surface);
  await settle();
  const before = controller.current;
  controller.superviseSelectTask("t2", "a2");
  assert.equal(controller.current, before);
});

// KAI-123: Supervise is agents only --------------------------------------------

test("Supervise is agents only: files, evidence, and the Process view switch to Review; returning keeps the multiplexer's place", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.superviseOpenTask("t1");
  controller.openAgent("a1");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  controller.openFiles({ kind: "workspace", agent_id: "a1" });
  await settle();
  assert.equal(controller.current.mode, "review");
  // KAI-122 lane E: the agent's worktree is Review's Worktree tab; opening it brings that tab forward.
  assert.deepEqual(surface.ids(), ["changes:a1", "files:workspace:a1", "evidence:t1", "agent:a1"]);
  assert.equal(surface.activePanelId(), "files:workspace:a1");
  controller.openEvidence("t1");
  await settle();
  assert.equal(controller.current.mode, "review", "Review keeps what it opens");
  assert.equal(surface.activePanelId(), "evidence:t1");
  controller.setMode("supervise");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"], "back in Supervise only the multiplexer shows");
  assert.equal(controller.current.supervise.taskId, "t1", "on the task it was showing");
  controller.openDevelopment();
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.ok(surface.ids().includes("development"));
});

test("in Supervise a rail click brings a missing multiplexer back instead of adding a terminal tab", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  controller.closePanel("multiplexer");
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.deepEqual(controller.current.supervise, { taskId: null, page: 0, reveal: "a2" });
});

test("a Supervise layout saved with documents beside the multiplexer quietly gives way to the multiplexer alone", async () => {
  const plan = panelSpec({ kind: "document", root: TASK_ROOT, path: "plan.md" }, "Plan");
  const storage = new MemoryStore({ [KEY]: serializeLayout("main", "supervise", dockviewPayload([panelSpec({ kind: "multiplexer" }), plan])) });
  const { controller, surface, logs } = setup({ storage });
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "supervise");
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  assert.equal(controller.current.restoreNote, null, "a planned change shows no warning");
  assert.match(logs.join("\n"), /now shows agents only/);
  assert.ok(!surface.ops.some((op) => op[0] === "fromJSON"));
  // A Review layout with the same panels still restores as saved.
  const review = setup({ storage: new MemoryStore({ [KEY]: serializeLayout("main", "review", dockviewPayload([panelSpec({ kind: "multiplexer" }), plan])) }) });
  review.controller.attach(review.surface);
  await settle();
  assert.deepEqual(review.surface.ids(), ["multiplexer", "document:task:t1:plan.md"]);
});
test("Prototype keeps only mockups: a non-HTML file switches to Review, an HTML file stays", async () => {
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.attach(surface);
  controller.setMode("prototype");
  await settle();
  assert.deepEqual(surface.ids(), ["files:workspace:a1", "placeholder:preview"]);
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "src/main.ts");
  await settle();
  assert.equal(controller.current.mode, "review", "a source file opens where files belong");
  assert.ok(surface.ids().includes("editor:workspace:a1:src/main.ts"));
  controller.setMode("prototype");
  await settle();
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "mockup.html");
  await settle();
  assert.equal(controller.current.mode, "prototype", "a mockup stays with the canvas");
  assert.ok(surface.ids().includes("editor:workspace:a1:mockup.html"));
  controller.dispose();
});

test("from Review an HTML file opens in Prototype, with its canvas", async () => {
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "mockup.htm");
  await settle();
  assert.equal(controller.current.mode, "prototype", "mockups open in Prototype");
  assert.ok(surface.ids().includes("editor:workspace:a1:mockup.htm"));
  controller.dispose();
});
