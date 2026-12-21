// KAI-183 (the maintainer, 2026-12-14): a project file opened from Settings (an agent contract, the
// project plan or data) shows in Review's project layout: the project folder's tree as the
// hierarchy and the file beside it, never framed by the selected task's Changes, Evidence or
// terminal. KAI-241 (the maintainer, 2026-12-16): that layout is the project view, whose tabs are Main branch,
// Worktree and Docs; the project folder's files are in Docs. The badge names the project. An agent or task pick afterwards rebuilds Review for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { modeTemplate, shownProject } from "../dist/renderer/workbench/modes.js";
import { documentParams, panelSpec } from "../dist/renderer/workbench/panels.js";
import { badgeProject, taskBadgeLabel } from "../dist/renderer/shell/TaskBadge.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const P = "p1";
const root = { kind: "project", project_id: P };
const tree = `docs:${P}`; // KAI-241: the Docs tab holds the project folder's tree.
const tabs = [`branch:${P}`, `files:repository:${P}`, tree, `vault:${P}`]; // KAI-298: Vault is the fourth tab.
const docId = (path) => panelSpec(documentParams(root, path)).id;

function setup(opts = {}) {
  const storage = opts.storage ?? new MemoryStore();
  const tasks = new Map(Object.entries({ a1: "t1", a2: "t2" }));
  const controller = new WorkbenchController({
    windowId: "main", storage, timers: new FakeTimers(), initialAgentId: "a1",
    taskForAgent: (id) => tasks.get(id) ?? null,
    planExists: async () => true,
  });
  return { controller, surface: new FakeSurface({ groups: true }), storage };
}

function assertProjectLayout(surface, ...paths) {
  const ids = surface.ids();
  for (const id of tabs) assert.ok(ids.includes(id), `${id} is in the hierarchy: ${ids.join(", ")}`);
  for (const path of paths) assert.ok(ids.includes(docId(path)), `${path} is open: ${ids.join(", ")}`);
  assert.ok(!ids.some((id) => /a1|a2|t1|t2|placeholder:diff|multiplexer/.test(id)), `no task's panels: ${ids.join(", ")}`);
}

test("the Review template for a project is its main branch, worktree and docs, and nothing of a task", () => {
  assert.deepEqual(modeTemplate("review", { agentId: null, taskId: null, projectId: P }).map((p) => p.spec.id), tabs);
  // An agent or task wins over a project.
  assert.ok(modeTemplate("review", { agentId: "a1", taskId: "t1", projectId: P }).some((p) => p.spec.id === "changes:a1"));
});

test("a contract opened from Supervise with a task's agent focused shows the project layout, beside the tree", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  await settle();
  assert.equal(controller.current.mode, "supervise");
  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  assert.equal(controller.current.mode, "review");
  assertProjectLayout(surface, "agent-contract.md");
  const panels = surface.panels();
  const doc = panels.find((p) => p.id === docId("agent-contract.md"));
  const files = panels.find((p) => p.id === tree);
  assert.notEqual(doc.group, files.group, "the file opens in its own column beside the tree, not as a tab over it");
  assert.equal(surface.activePanelId(), docId("agent-contract.md"));
  assert.equal(controller.current.shownAgentId, null);
  assert.equal(controller.current.shownTaskId, null);
  assert.equal(controller.current.shownProjectId, P);
});

test("from a task's Review, a contract replaces the task's panels; a second contract joins the same column", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"));
  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  assertProjectLayout(surface, "agent-contract.md");
  controller.openProjectDocument(P, "orchestration.md");
  await settle();
  assertProjectLayout(surface, "agent-contract.md", "orchestration.md");
  const groups = new Set(surface.panels().filter((p) => p.id.startsWith("document:")).map((p) => p.group));
  assert.equal(groups.size, 1, "both contracts are tabs of one file column");
  // A file clicked in the project tree opens in the same layout.
  controller.openDocument(root, "plan.md");
  await settle();
  assertProjectLayout(surface, "agent-contract.md", "orchestration.md", "plan.md");
});

test("the project folder alone (Settings › General › Files) opens the tree in the project layout", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.setMode("review");
  await settle();
  controller.openProjectDocument(P, null);
  await settle();
  assert.deepEqual(surface.ids(), tabs);
  assert.equal(surface.activePanelId(), tree, "the project files are in front");
  assert.equal(controller.current.shownProjectId, P);
});

test("an agent pick, a task pick, or leaving Review ends the project layout", async () => {
  const { controller, surface } = setup();
  controller.attach(surface);
  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  controller.openAgent("a2");
  await settle();
  for (const id of ["changes:a2", "files:workspace:a2", "evidence:t2", "agent:a2"]) assert.ok(surface.ids().includes(id), id);
  assert.ok(!surface.ids().includes(tree));
  assert.equal(controller.current.shownProjectId, null);

  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  controller.selectTask("t9", null);
  await settle();
  assert.ok(surface.ids().includes("evidence:t9") && surface.ids().includes("placeholder:diff"), surface.ids().join(", "));
  assert.ok(!surface.ids().includes(tree));
  assert.equal(controller.current.shownTaskId, "t9");

  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  controller.selectTask("t1", "a1");
  await settle();
  assert.ok(surface.ids().includes("changes:a1") && surface.ids().includes("agent:a1"), surface.ids().join(", "));

  controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  controller.setMode("supervise");
  await settle();
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"), "Review after Supervise is the task's again");
});

test("a restored project layout stays a project layout", async () => {
  const storage = new MemoryStore();
  const first = setup({ storage });
  first.controller.attach(first.surface);
  first.controller.openProjectDocument(P, "agent-contract.md");
  await settle();
  first.controller.flush();
  const second = setup({ storage });
  second.controller.attach(second.surface);
  await settle();
  assert.equal(second.controller.current.shownProjectId, P);
  second.controller.resetLayout();
  await settle();
  assert.deepEqual(second.surface.ids(), tabs, "reset keeps the project layout");
});

test("shownProject and the badge", () => {
  const files = { kind: "files", params: { kind: "files", root } };
  const doc = { kind: "document", params: documentParams(root, "agent-contract.md") };
  assert.equal(shownProject([files, doc]), P);
  assert.equal(shownProject([files, doc, { kind: "agent", params: { kind: "agent", agentId: "a1" } }]), null, "a terminal makes it a task layout");
  assert.equal(shownProject([{ kind: "changes", params: { kind: "changes", agentId: "a1" } }, files]), null, "a project tab beside Changes is not the project layout");
  const badge = badgeProject({ projects: [{ project_id: P, name: "Kairos" }] }, P);
  assert.deepEqual(badge, { taskId: "", handle: "Project", title: "Kairos" });
  assert.equal(taskBadgeLabel(badge, "review"), "Reviewing Project: Kairos. Switch task or project");
  assert.equal(badgeProject({ projects: [] }, null), null);
});
