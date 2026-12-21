// KAI-122 lane F (criterion 8, the maintainer 2026-12-04): entering Review opens the shown task's plan.md,
// rendered, in the file column between the left tab group (Changes | Worktree | Evidence) and the
// full-height agent terminal, at lane B's sizes. An open plan is focused, never opened twice; an
// agent pick that retargets Review opens the new task's plan; a task without a plan, without a
// task, or without an agent opens nothing. The lookup never blocks the mode switch.
// KAI-298: Review's project view opens the project's central plan or master plan the same way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE, PROJECT_PLAN_CANDIDATES, REVIEW_PLAN_PATH, resolveProjectPlan } from "../dist/renderer/workbench/modes.js";
import { layoutStorageKey, serializeLayout } from "../dist/renderer/workbench/layout.js";
import { documentParams, panelSpec } from "../dist/renderer/workbench/panels.js";
import { FakeSurface, FakeTimers, MemoryStore, dockviewPayload, settle } from "./workbench-fakes.mjs";

const planId = (taskId) => panelSpec(documentParams({ kind: "task", task_id: taskId }, REVIEW_PLAN_PATH)).id;

/** A controllable planExists: each call waits until the test answers it (or answers at once with `auto`). */
function lookups(auto) {
  const calls = [];
  const planExists = (taskId) => {
    if (auto !== undefined) { calls.push({ taskId }); return typeof auto === "function" ? auto(taskId) : Promise.resolve(auto); }
    return new Promise((resolve, reject) => calls.push({ taskId, resolve, reject }));
  };
  return { calls, planExists };
}

function setup(opts = {}) {
  const storage = opts.storage ?? new MemoryStore();
  const tasks = new Map(Object.entries(opts.tasks ?? { a1: "t1", a2: "t2", a3: "t1" }));
  const plans = opts.plans ?? lookups(true);
  const notes = [];
  const controller = new WorkbenchController({
    windowId: "main", storage, timers: new FakeTimers(), initialAgentId: "initialAgentId" in opts ? opts.initialAgentId : "a1",
    taskForAgent: (id) => tasks.get(id) ?? null,
    ...(opts.resolveTask !== undefined ? { resolveTask: opts.resolveTask } : {}),
    planExists: plans.planExists,
    onLog: (entry) => notes.push(entry),
  });
  const surface = new FakeSurface({ groups: true });
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  return { controller, surface, storage, fits, plans, notes };
}

const groupOf = (surface, id) => surface.list.find((p) => p.id === id)?.group;
const adds = (surface, id) => surface.ops.filter((op) => op[0] === "add" && op[1] === id);

test("the Review button opens the task's plan in the file column between the tab group and the terminal, fitted and focused", async () => {
  const { controller, surface, fits, plans, storage, notes } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(plans.calls.map((c) => c.taskId), ["t1"]);
  const plan = planId("t1");
  assert.deepEqual(surface.groupsOf(), [["changes:a1", "files:workspace:a1", "evidence:t1"], ["agent:a1"], [plan]]);
  assert.deepEqual(adds(surface, plan)[0][2], { referenceId: "changes:a1", direction: "right" }, "right of the tab group, so between it and the right-edge terminal");
  assert.deepEqual(fits.at(-1), ["changes:a1", plan, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  assert.equal(surface.activePanelId(), plan);
  assert.equal(surface.list.find((p) => p.id === plan).params.kind, "document", "rendered, the Evidence tab's panel");
  assert.equal(surface.groupsOf()[0][0], "changes:a1", "Changes still leads the left group");
  assert.deepEqual(surface.groupsOf().find((g) => g.includes("agent:a1")), ["agent:a1"], "the terminal stays alone on the right");
  assert.equal(controller.current.mode, "review");
  assert.equal(controller.current.shownAgentId, "a1", "the badge still names the shown agent");
  assert.ok(storage.getItem(layoutStorageKey("main")).includes(plan), "the layout is saved with the plan");
  assert.deepEqual(notes, []);
  // The same panel as the Evidence tab's plan.md row: that click only focuses it.
  const before = surface.ops.length;
  controller.openDocument({ kind: "task", task_id: "t1" }, "plan.md");
  assert.ok(!surface.ops.slice(before).some((op) => op[0] === "add"));
});

test("mode entry never waits for the lookup: the template is up first, the plan follows", async () => {
  const plans = lookups();
  const { controller, surface } = setup({ plans });
  controller.attach(surface);
  controller.setMode("review");
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids().sort(), ["agent:a1", "changes:a1", "evidence:t1", "files:workspace:a1"]);
  await settle();
  assert.equal(plans.calls.length, 1);
  assert.ok(!surface.ids().includes(planId("t1")));
  plans.calls[0].resolve(true);
  await settle();
  assert.ok(surface.ids().includes(planId("t1")));
});

test("no plan, a failed lookup, no task, or no agent: nothing opens and nothing is reported", async () => {
  for (const answer of [false, () => Promise.reject(Object.assign(new Error("gone"), { code: "E_NOT_FOUND" }))]) {
    const { controller, surface, notes, plans } = setup({ plans: lookups(answer) });
    controller.attach(surface);
    controller.setMode("review");
    await settle();
    assert.equal(plans.calls.length, 1);
    assert.deepEqual(surface.ids().sort(), ["agent:a1", "changes:a1", "evidence:t1", "files:workspace:a1"]);
    assert.equal(surface.activePanelId(), "changes:a1");
    assert.deepEqual(notes, []);
    assert.equal(controller.current.restoreNote, null);
  }
  // An agent whose task nobody knows (the list and the daemon both say none).
  const noTask = setup({ tasks: {}, resolveTask: async () => null });
  noTask.controller.attach(noTask.surface);
  noTask.controller.setMode("review");
  await settle();
  assert.equal(noTask.plans.calls.length, 0);
  // The agent-less placeholder.
  const none = setup({ initialAgentId: null });
  none.controller.attach(none.surface);
  none.controller.setMode("review");
  await settle();
  assert.equal(none.plans.calls.length, 0);
  assert.deepEqual(none.surface.ids(), ["placeholder:diff"]);
});

test("a task the list does not know yet gets its plan once the daemon names it", async () => {
  const { controller, surface, plans } = setup({ tasks: {}, resolveTask: async (id) => (id === "a1" ? "t1" : null) });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  await settle();
  assert.deepEqual(plans.calls.map((c) => c.taskId), ["t1"]);
  assert.equal(adds(surface, planId("t1")).length, 1);
  assert.equal(groupOf(surface, planId("t1")) !== groupOf(surface, "changes:a1"), true);
});

test("an open plan is focused, never opened twice; other files in the column stay as tabs", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  const plan = planId("t1");
  controller.openDiff("a1", "src/a.ts");
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "README.md");
  await settle();
  assert.equal(groupOf(surface, "diff:a1:src/a.ts"), groupOf(surface, plan), "files join the plan's column");
  // The Review button again, while in Review: the layout stays and the plan comes forward.
  const before = surface.ops.length;
  controller.setMode("review");
  await settle();
  assert.equal(surface.activePanelId(), plan);
  assert.ok(!surface.ops.slice(before).some((op) => op[0] === "add" || op[0] === "close" || op[0] === "clear"));
  assert.ok(surface.ids().includes("diff:a1:src/a.ts") && surface.ids().includes("document:workspace:a1:README.md"));
  assert.equal(adds(surface, plan).length, 1);
});

test("Review entered by opening something from Supervise: the user's view keeps the front, the plan joins as a background tab", async () => {
  const plans = lookups();
  const { controller, surface } = setup({ plans });
  controller.attach(surface);
  controller.openDiff("a1", "src/a.ts");
  await settle();
  assert.equal(controller.current.mode, "review");
  plans.calls[0].resolve(true);
  await settle();
  const plan = planId("t1");
  assert.equal(groupOf(surface, plan), groupOf(surface, "diff:a1:src/a.ts"), "in the same file column");
  assert.equal(surface.activePanelId(), "diff:a1:src/a.ts");
  // "Review changes" from Supervise is a pick: Review opens for that agent with its plan in front.
  const pick = setup();
  pick.controller.attach(pick.surface);
  pick.controller.openChanges("a2");
  await settle();
  assert.equal(pick.surface.activePanelId(), planId("t2"));
  assert.equal(pick.controller.current.shownAgentId, "a2");
});

test("a retarget closes the old task's plan and opens the new one the same way; the badge follows", async () => {
  const { controller, surface, fits } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openAgent("a2");
  await settle();
  assert.ok(!surface.ids().includes(planId("t1")), "the old task's plan closed");
  assert.equal(adds(surface, planId("t2")).length, 1);
  assert.deepEqual(adds(surface, planId("t2"))[0][2], { referenceId: "changes:a2", direction: "right" });
  assert.deepEqual(fits.at(-1), ["changes:a2", planId("t2"), CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  assert.equal(surface.activePanelId(), planId("t2"));
  assert.equal(controller.current.shownAgentId, "a2");
  assert.deepEqual(surface.groupsOf().find((g) => g.includes("agent:a2")), ["agent:a2"]);
  // Another agent of the same task as the one shown: its plan is the open one, focused, not added again.
  controller.openAgent("a1");
  await settle();
  controller.focusPanel("agent:a1");
  controller.openAgent("a3");
  await settle();
  assert.equal(adds(surface, planId("t1")).length, 2, "t1's plan: once on entry, once after the pick back to a1; not again for a3");
  assert.equal(surface.activePanelId(), planId("t1"));
  assert.equal(controller.current.shownAgentId, "a3");
});

test("a late answer for a Review the user already left, or for an agent no longer shown, opens nothing", async () => {
  const plans = lookups();
  const { controller, surface } = setup({ plans });
  controller.attach(surface);
  controller.setMode("review");
  controller.setMode("supervise");
  await settle();
  plans.calls[0].resolve(true);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  controller.setMode("review");
  await settle();
  controller.openAgent("a2");
  await settle();
  plans.calls[1].resolve(true); // t1, superseded by the pick
  plans.calls[2].resolve(true); // t2
  await settle();
  assert.ok(!surface.ids().includes(planId("t1")));
  assert.ok(surface.ids().includes(planId("t2")));
});

test("Supervise and Prototype never look a plan up; a restored Review layout stays as saved", async () => {
  const { controller, surface, plans } = setup();
  controller.attach(surface);
  controller.setMode("prototype");
  controller.openAgent("a2");
  controller.setMode("supervise");
  controller.superviseFocusAgent("a1");
  await settle();
  assert.equal(plans.calls.length, 0);
  // Launch with a saved Review layout: restored as it was, no plan added (decision: restoring is not entering Review).
  const saved = dockviewPayload([panelSpec({ kind: "changes", agentId: "a1" }), panelSpec({ kind: "agent", agentId: "a1" })]);
  const storage = new MemoryStore({ [layoutStorageKey("main")]: serializeLayout("main", "review", saved) });
  const restored = setup({ storage });
  restored.controller.attach(restored.surface);
  await settle();
  assert.equal(restored.controller.current.mode, "review");
  assert.ok(restored.surface.ops.some((op) => op[0] === "fromJSON"));
  assert.equal(restored.plans.calls.length, 0);
  // Reset layout rebuilds Review's template, and with it the plan.
  restored.controller.resetLayout();
  await settle();
  assert.ok(restored.surface.ids().includes(planId("t1")));
});

test("without a planExists lookup (harnesses, older callers) Review opens no plan", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), initialAgentId: "a1", taskForAgent: () => "t1" });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["agent:a1", "changes:a1", "evidence:t1", "files:workspace:a1"]);
});

test("a non-mockup file clicked in Prototype switches to Review (KAI-137): the file keeps the front, the plan joins as a tab", async () => {
  const plans = lookups();
  const { controller, surface } = setup({ plans });
  controller.attach(surface);
  controller.setMode("prototype");
  await settle();
  assert.equal(plans.calls.length, 0);
  controller.openDocument({ kind: "workspace", agent_id: "a1" }, "README.md");
  await settle();
  assert.equal(controller.current.mode, "review");
  plans.calls[0].resolve(true);
  await settle();
  const readme = "document:workspace:a1:README.md";
  assert.equal(surface.activePanelId(), readme);
  assert.equal(groupOf(surface, planId("t1")), groupOf(surface, readme), "one file column");
  assert.equal(adds(surface, planId("t1")).length, 1);
});

// ------------------------------------------------------------------ KAI-298: the project's central plan

const P = "p1";
const projectTabs = [`branch:${P}`, `files:repository:${P}`, `docs:${P}`, `vault:${P}`];
const projectPlanId = (root, path) => panelSpec(documentParams(root, path)).id;

/** A Review with no task picked (the rail's project), whose plan lookup the test answers. */
function projectSetup(opts = {}) {
  const calls = [];
  const projectPlan = (projectId) => new Promise((resolve, reject) => calls.push({ projectId, resolve, reject }));
  const controller = new WorkbenchController({
    windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), initialAgentId: null,
    taskForAgent: (id) => ({ a1: "t1" })[id] ?? null, planExists: async () => true, currentProject: () => opts.project ?? P,
    projectPlan,
  });
  const surface = new FakeSurface({ groups: true });
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  return { controller, surface, calls, fits };
}

test("the project plan lookup: the project folder's plan.md, its master plans, then the repository's", async () => {
  const ask = (present) => resolveProjectPlan(P, async (root, paths) => paths.map((path) => ({ path, exists: present.includes(`${root.kind}:${path}`), kind: "file" })));
  assert.deepEqual(PROJECT_PLAN_CANDIDATES.map((c) => [c.root, c.paths]), [
    ["project", ["plan.md", "technical-design-master-plan.md", "master-plan.md"]],
    ["repository", ["plan.md", "docs/technical-design-master-plan.md", "docs/master-plan.md"]],
  ]);
  assert.deepEqual(await ask(["project:plan.md", "project:master-plan.md", "repository:plan.md"]), { root: { kind: "project", project_id: P }, path: "plan.md" });
  assert.deepEqual(await ask(["project:master-plan.md", "project:technical-design-master-plan.md"]), { root: { kind: "project", project_id: P }, path: "technical-design-master-plan.md" });
  assert.deepEqual(await ask(["repository:docs/master-plan.md", "repository:docs/technical-design-master-plan.md"]), { root: { kind: "repository", project_id: P }, path: "docs/technical-design-master-plan.md" });
  assert.equal(await ask([]), null);
  // A directory named plan.md is not a plan; a root that cannot be read falls through.
  const dirs = await resolveProjectPlan(P, async (root, paths) => {
    if (root.kind === "project") throw Object.assign(new Error("no project folder"), { code: "E_NOT_FOUND" });
    return paths.map((path) => ({ path, exists: true, kind: path === "plan.md" ? "dir" : "file" }));
  });
  assert.deepEqual(dirs, { root: { kind: "repository", project_id: P }, path: "docs/technical-design-master-plan.md" });
});

test("Project Review opens the project's plan in the file column beside its tab group, fitted and focused", async () => {
  const { controller, surface, calls, fits } = projectSetup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), projectTabs, "the mode is up before the lookup answers");
  assert.deepEqual(calls.map((c) => c.projectId), [P]);
  const root = { kind: "project", project_id: P };
  calls[0].resolve({ root, path: "plan.md" });
  await settle();
  const plan = projectPlanId(root, "plan.md");
  assert.deepEqual(surface.groupsOf(), [projectTabs, [plan]]);
  assert.deepEqual(adds(surface, plan)[0][2], { referenceId: `branch:${P}`, direction: "right" });
  assert.deepEqual(fits.at(-1), [`branch:${P}`, plan, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  assert.equal(surface.activePanelId(), plan);
  assert.equal(controller.current.shownProjectId, P, "still the project view");
  // The Review button while in Project Review brings the plan forward again, never a second copy.
  surface.focusPanel(`docs:${P}`);
  controller.setMode("review");
  await settle();
  assert.equal(calls.length, 2);
  calls[1].resolve({ root, path: "plan.md" });
  await settle();
  assert.equal(surface.activePanelId(), plan);
  assert.equal(adds(surface, plan).length, 1);
});

test("a repository master plan opens when the project folder has none; no plan opens nothing", async () => {
  const { controller, surface, calls } = projectSetup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  calls[0].resolve(null);
  await settle();
  assert.deepEqual(surface.ids(), projectTabs);
  controller.setMode("review");
  await settle();
  const repo = { kind: "repository", project_id: P };
  calls[1].resolve({ root: repo, path: "docs/technical-design-master-plan.md" });
  await settle();
  assert.ok(surface.ids().includes(projectPlanId(repo, "docs/technical-design-master-plan.md")));
});

test("an explicitly opened project file wins: the plan lookup it supersedes opens nothing", async () => {
  const { controller, surface, calls } = projectSetup();
  controller.attach(surface);
  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  assert.equal(calls.length, 1);
  calls[0].resolve({ root: { kind: "project", project_id: P }, path: "plan.md" });
  await settle();
  const contract = projectPlanId({ kind: "project", project_id: P }, "agent-contract.md");
  assert.equal(surface.activePanelId(), contract);
  assert.ok(!surface.ids().includes(projectPlanId({ kind: "project", project_id: P }, "plan.md")), surface.ids().join(", "));
});

test("a late plan answer after the user left Project Review (a task pick, another mode) opens nothing", async () => {
  const { controller, surface, calls } = projectSetup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.setMode("supervise");
  await settle();
  calls[0].resolve({ root: { kind: "project", project_id: P }, path: "plan.md" });
  await settle();
  assert.ok(!surface.ids().some((id) => id.startsWith("document:")), surface.ids().join(", "));
  controller.setMode("review");
  await settle();
  controller.selectTask("t9", null);
  await settle();
  calls.at(-1).resolve({ root: { kind: "project", project_id: P }, path: "plan.md" });
  await settle();
  assert.ok(!surface.ids().includes(projectPlanId({ kind: "project", project_id: P }, "plan.md")), surface.ids().join(", "));
});

test("the Vault Manager opened with Project Review keeps the front; the plan joins its column as a background tab", async () => {
  const { controller, surface, calls } = projectSetup();
  controller.attach(surface);
  controller.openProjectVault(P);
  await settle();
  assert.equal(surface.activePanelId(), `vaultview:${P}`);
  calls[0].resolve({ root: { kind: "project", project_id: P }, path: "plan.md" });
  await settle();
  const plan = projectPlanId({ kind: "project", project_id: P }, "plan.md");
  assert.equal(surface.activePanelId(), `vaultview:${P}`);
  assert.equal(groupOf(surface, plan), groupOf(surface, `vaultview:${P}`), "one center column");
});
