// KAI-091 lane 3: the Focus Queue-style queue rail renders the project
// header, tabs, search, and task cards from the loaded model, and its
// mutations go through task.update with the revision the user saw. Static
// renders run no effects, so the model is loaded first (renderer.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { ARROW_UP_OWNERS, shouldFocusScrollTop } from "../dist/renderer/queue/focus-scroll.js";
import { connectionState } from "../dist/renderer/queue/ProjectHeader.js";
import { BUSY_MESSAGE, changedFields, runTaskUpdate } from "../dist/renderer/queue/task-commands.js";
import { updateFailureMessage } from "../dist/renderer/queue/queue-view.js";
import { profileLaunch, launchFailureMessage, LAUNCH_PROFILES, rememberedProfile } from "../dist/renderer/launch-options.js";
import { createTaskBody, updateTaskBody, addRepositoryBody, createProjectBody } from "../dist/renderer/api/tasks.js";
import { NewTaskSheet, NewProjectSheet, setUpProject } from "../dist/renderer/queue/Sheets.js";
import { nextEnabled } from "../dist/renderer/queue/Menu.js";
import { keyBetween, orderKeyFor, SHARED_KEY_MESSAGE } from "../dist/renderer/queue/order-key.js";
import { FakeBridge, PROJECT, agentView, statusView, taskView } from "./fake-bridge.mjs";

const noIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function seeded(tasks, { projects = [PROJECT, { project_id: "p2", name: "Other" }] } = {}) {
  const bridge = new FakeBridge();
  const db = new Map(tasks.map((t) => [t.task_id, t]));
  bridge.on("project.list", async () => ({ projects, next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [...db.values()].filter((t) => body.statuses.includes(t.status)).map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: db.get(body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return { bridge, db };
}

async function rendered(tasks, options, selectedAgentId = "a1") {
  const { bridge, db } = seeded(tasks, options);
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  const html = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId }));
  return { html, bridge, model, db };
}

const TASKS = () => [
  taskView({ task_id: "t1", key: "HAB-1", title: "Streak reminders", order_key: "b0", status: "in-progress", priority: "high", summary: "What: a daily nudge. Why: missed days end streaks. How: local notifications.",
    created_at: "2026-11-25T10:00:00.000Z", updated_at: "2026-11-26T10:00:00.000Z",
    agents: [agentView({ agent_id: "a1", task_id: "t1", status: statusView({ state: "waiting_approval" }), attention: [{ attention_id: "n1", kind: "waiting_approval", resolved_at: null }] })] }),
  taskView({ task_id: "t2", key: "HAB-2", title: "Onboarding screens", order_key: "a0", status: "backlog", priority: "medium", agents: [] }),
  taskView({ task_id: "t3", key: "HAB-3", title: "Weekly chart", order_key: "c0", status: "qa", priority: "low", pinned: true, agents: [] }),
];

test("the header shows the project, its active-task count, and a live connection with age", async () => {
  const { html } = await rendered(TASKS());
  assert.match(html, /Kairos/);
  assert.match(html, /3 active tasks/);
  assert.match(html, /Live · synced just now/);
  assert.match(html, /aria-label="New project"/);
});

test("the tab row has +, Focus N, and Completed, with no collapse button; search and sort sit below", async () => {
  const { html } = await rendered(TASKS());
  assert.match(html, /aria-label="New task"/);
  assert.match(html, />Focus 3</);
  assert.match(html, />Completed</, "Completed counts only once loaded, on demand");
  assert.doesNotMatch(html, /Collapse queue/, "KAI-231: the toolbar's sidebar toggle hides the rail");
  assert.match(html, /aria-label="Search tasks by title, key, or summary"/);
  assert.match(html, /aria-label="Sort: Queue order"/);
  assert.match(html, /Pinned first · then queue order/);
});

/** An element whose ancestors (itself included) are the given simple selectors. */
const inside = (...ancestors) => ({ closest: (selector) => (selector.split(", ").some((s) => ancestors.includes(s)) ? {} : null) });

test("ArrowUp on Focus scrolls the queue to its top only when nothing else owns the key", () => {
  const key = { key: "ArrowUp", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: false };
  const page = { tab: "focus", scrollTop: 400, target: null, active: null, modalOpen: false, pageOpen: false };
  const runs = (event = {}, context = {}) => shouldFocusScrollTop({ ...key, ...event }, { ...page, ...context });
  assert.equal(runs(), true, "nothing focused");
  const rail = inside(".queue-rail");
  assert.equal(runs({}, { target: rail, active: rail }), true, "focus in the rail");
  assert.equal(runs({}, { target: rail, active: rail, pageOpen: true }), true, "a page beside a focused rail");

  assert.equal(runs({ key: "ArrowDown" }), false);
  for (const modifier of ["metaKey", "ctrlKey", "altKey", "shiftKey", "defaultPrevented"]) assert.equal(runs({ [modifier]: true }), false, modifier);
  for (const tab of ["completed", "archived", "qchat"]) assert.equal(runs({}, { tab }), false, tab);
  assert.equal(runs({}, { scrollTop: 0 }), false, "already at the top");
  assert.equal(runs({}, { modalOpen: true }), false);
  assert.equal(runs({}, { target: rail, active: rail, modalOpen: true }), false, "a menu opened from the rail");
  assert.equal(runs({}, { pageOpen: true }), false);

  for (const owner of ARROW_UP_OWNERS.split(", ")) {
    assert.equal(runs({}, { target: inside(owner, ".queue-rail") }), false, `target in ${owner}`);
    assert.equal(runs({}, { active: inside(owner, ".queue-rail") }), false, `focus in ${owner}`);
  }
  for (const owner of [".terminal-wrap", ".cm-editor", "input", "textarea", "select", "[role='menu']", ".context-menu", "[aria-modal='true']", ".qchat",
    ".settings-page", ".schedule-page", ".taskmap-page", ".remote-sheet", ".shell-inspector", ".shell-main"]) assert.ok(ARROW_UP_OWNERS.split(", ").includes(owner), owner);
  assert.equal(runs({}, { active: inside(".somewhere-else") }), false, "focus outside the rail");
});

test("cards render in queue order (pinned first), with key, priority, status, summary, and actions", async () => {
  const { html } = await rendered(TASKS());
  const order = [...html.matchAll(/data-task-id="(t\d)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["t3", "t2", "t1"]);
  assert.match(html, /HAB-1/);
  assert.match(html, /aria-label="Priority: high"/);
  assert.match(html, /aria-label="Status: In progress"/);
  assert.match(html, />In progress</);
  assert.match(html, />QA</);
  assert.match(html, /What: a daily nudge/);
  assert.doesNotMatch(html, /View Plan/, "KAI-112: the plan heads the context tree, not the card");
  assert.match(html, /View Context/);
  assert.match(html, /aria-label="Mark HAB-1 complete"/);
  assert.match(html, /aria-label="More options for HAB-1"/);
  assert.match(html, /Task details/);
  assert.match(html, /draggable="true"/, "queue order without a search allows drag-to-reorder");
});

test("the agents section counts agents and done, renders rows by ID, and offers New Agent", async () => {
  const { html } = await rendered(TASKS());
  assert.match(html, /Agents \(1\)/);
  assert.match(html, /0\/1 done/);
  assert.match(html, /Agents \(0\)/);
  assert.match(html, /No active agents/);
  assert.match(html, /class="agent-row fq-agent selected needs-attention"/);
  assert.match(html, /data-agent-id="a1"/);
  assert.match(html, /needs approval · \d+ [a-z]+</);
  assert.doesNotMatch(html, /1 · needs approval/, "KAI-231: the state and its age, with no count");
  assert.match(html, /New Agent/);
  assert.match(html, /title="Start an agent on this task with a prompt"/, "KAI-099: New Agent opens a prompt sheet, as Focus Queue's card does");
  // Attention styles the card but never selects or reorders it (M16 section 6):
  // with no agent open, the card needing attention is not selected.
  const unselected = await rendered(TASKS(), undefined, null);
  assert.match(unselected.html, /class="task fq-card needs-attention" data-task-id="t1"/);
});

test("an empty project and an empty install show their next step", async () => {
  const empty = await rendered([]);
  assert.match(empty.html, /No open tasks in Kairos/);
  assert.match(empty.html, /0 active tasks/);
  const none = await rendered([], { projects: [] });
  assert.match(none.html, /No projects yet/);
  assert.match(none.html, /No project/);
});

test("connection state: live, snapshot-only, reconnecting, and unavailable", () => {
  const base = { phase: "ready", subscriptionActive: true, syncedAt: 0, error: null };
  assert.equal(connectionState(base, 120_000).text, "Live · synced 2m ago");
  assert.equal(connectionState({ ...base, subscriptionActive: false }, 5_000).text, "Snapshot only · synced 5s ago");
  assert.equal(connectionState({ ...base, phase: "loading" }, 0).text, "Reconnecting…");
  assert.equal(connectionState({ ...base, phase: "loading", syncedAt: null }, 0).text, "Connecting…");
  assert.equal(connectionState({ ...base, phase: "failed", error: "x" }, 0).tone, "down");
});

test("task.update sends the shown revision with one command_id and applies the response", async () => {
  const { bridge, model, db } = await rendered(TASKS());
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  bridge.on("task.update", async (body) => {
    const next = { ...db.get(body.task_id), priority: body.priority, revision: body.expected_revision + 1 };
    db.set(next.task_id, next);
    const { agents: _a, ...wire } = next;
    return { task: wire, receipt: {} };
  });
  const outcome = await runTaskUpdate(bridge, model, t1, { priority: "critical" }, "Saving…");
  assert.equal(outcome.ok, true);
  const [call] = bridge.callsOf("task.update");
  assert.equal(call.body.expected_revision, 1);
  assert.equal(call.body.priority, "critical");
  assert.match(call.body.command_id, /^[0-9a-f-]{36}$/);
  const shown = model.current.tasks.find((t) => t.task_id === "t1");
  assert.equal(shown.priority, "critical");
  assert.equal(shown.agents.length, 1, "agent rows survive a response without them");
});

test("a retryable failure retries with the same command_id (M15 section 6.5)", async () => {
  const { bridge, model, db } = await rendered(TASKS());
  let attempts = 0;
  bridge.on("task.update", async (body) => {
    attempts += 1;
    if (attempts === 1) return Object.assign(new Error("dropped"), { code: "E_DAEMON_UNAVAILABLE" });
    return { task: { ...db.get(body.task_id), pinned: true, revision: 2 } };
  });
  const t2 = model.current.tasks.find((t) => t.task_id === "t2");
  const outcome = await runTaskUpdate(bridge, model, t2, { pinned: true }, "Pinning…");
  assert.equal(outcome.ok, true);
  const ids = bridge.callsOf("task.update").map((c) => c.body.command_id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test("E_REVISION_CONFLICT re-reads the task, tells the user, and never retries with a newer revision", async () => {
  const { bridge, model, db } = await rendered(TASKS());
  db.set("t1", { ...db.get("t1"), title: "Renamed elsewhere", revision: 4 });
  bridge.on("task.update", async () => Object.assign(new Error("stale expected_revision"), { code: "E_REVISION_CONFLICT", details: { current_revision: 4 } }));
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  const getsBefore = bridge.callsOf("task.get").length;
  const outcome = await runTaskUpdate(bridge, model, t1, { title: "Mine" }, "Renaming…");
  assert.equal(outcome.ok, false);
  assert.equal(outcome.conflict, true);
  assert.match(outcome.message, /changed elsewhere/);
  assert.equal(bridge.callsOf("task.update").length, 1, "no silent overwrite");
  await settle(5);
  assert.equal(bridge.callsOf("task.get").length, getsBefore + 1);
  assert.equal(model.current.tasks.find((t) => t.task_id === "t1").title, "Renamed elsewhere");
});

test("failure messages: closed, refused by the allowlist, and other errors", () => {
  assert.match(updateFailureMessage("E_TASK_CLOSED: closed").text, /Reopen it from Completed/);
  assert.match(updateFailureMessage("E_IPC_DENIED: task.update").text, /does not accept this change yet/);
  assert.equal(updateFailureMessage("E_INVALID_ARGUMENT: bad").text, "E_INVALID_ARGUMENT: bad");
});

test("New Agent profiles: Codex and Claude run the installed CLI unless an absolute binary is given; Shell uses the generic adapter", () => {
  assert.equal(rememberedProfile(), "codex", "Codex first [MP]");
  assert.deepEqual(profileLaunch("codex", ""), { ok: true, provider: "codex", options: { argv: [] } }, "KAI-099: kairosd resolves the installed codex");
  assert.equal(profileLaunch("codex", "codex").ok, false, "a typed binary must be absolute");
  assert.deepEqual(profileLaunch("codex", "/opt/codex"), { ok: true, provider: "codex", options: { binary: "/opt/codex", argv: [] } });
  assert.deepEqual(profileLaunch("claude", LAUNCH_PROFILES.claude.defaultField), { ok: true, provider: "claude", options: { argv: [] } }, "KAI-105: the Claude adapter, not the generic one");
  assert.deepEqual(profileLaunch("shell", LAUNCH_PROFILES.shell.defaultField), { ok: true, provider: "generic", options: { argv: ["/bin/zsh", "-l"] } });
  assert.equal(LAUNCH_PROFILES.shell.storageKey, "generic", "Shell shares Relaunch's remembered command");
  assert.match(launchFailureMessage("E_INVALID_ARGUMENT: project has no repository"), /Add one first/);
  assert.match(launchFailureMessage("E_TASK_CLOSED: x"), /just closed/);
});

test("request bodies match the KAI-091 contract", () => {
  assert.deepEqual(updateTaskBody("c1", "t1", 3, { status: "resolved" }), { command_id: "c1", task_id: "t1", expected_revision: 3, status: "resolved" });
  assert.deepEqual(createTaskBody("c2", "p1", { title: "T", summary: null, priority: "high" }), { command_id: "c2", project_id: "p1", title: "T", summary: null, priority: "high" });
  assert.deepEqual(createProjectBody("c3", "Kairos"), { command_id: "c3", name: "Kairos", settings_scope: null });
  assert.deepEqual(addRepositoryBody("c4", "p1", "/repo"), { command_id: "c4", project_id: "p1", path: "/repo", integration_ref: "refs/heads/main" });
});

test("the New Task sheet is Focus Queue's: a required prompt, optional title, summary and priority, and the launch options; New Project defaults its ref", () => {
  const bridge = new FakeBridge();
  const model = new ListModel(bridge);
  const task = renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model, projectId: "p1", projectName: "Kairos", onClose() {} }));
  assert.match(task, /New task in Kairos/);
  assert.match(task, /aria-label="Task prompt"/);
  assert.match(task, /Leave blank for a prompt-derived title/);
  assert.match(task, /What: the task in a sentence. Why: why it matters. How: how it gets done./);
  assert.match(task, /aria-checked="true" class="on priority-auto"/, "priority defaults to Automatic");
  assert.match(task, /Launch an agent now/);
  assert.match(task, /Kairos routes it/);
  for (const label of ["Codex", "Claude", "Kimi", "Shell"]) assert.match(task, new RegExp(`role="radio"[^>]*>${label}<`));
  assert.match(task, /aria-label="Model"/);
  assert.match(task, /aria-label="Effort"/);
  assert.match(task, /Start the agent with this prompt/);
  assert.match(task, /Launch ⌘↩/);
  // KAI-110 lane 3: New project is Focus Queue's wizard (apps/desktop/test/project-wizard.test.mjs covers its steps).
  const project = renderToStaticMarkup(createElement(NewProjectSheet, { bridge, model, onClose() {} }));
  assert.match(project, /class="fq-sheet wide pw-wizard"/);
  assert.match(project, /What is your project called\?/);
});

test("New Agent's sheet has the same launch options as New Task, without routing", async () => {
  const { NewAgentSheet, NewTaskSheet: Task } = await import("../dist/renderer/queue/Sheets.js");
  const bridge = new FakeBridge();
  const agent = renderToStaticMarkup(createElement(NewAgentSheet, { bridge, task: taskView({ task_id: "t1", title: "Login" }), onClose() {}, onLaunched() {} }));
  const task = renderToStaticMarkup(createElement(Task, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {} }));
  assert.match(agent, /New agent on Login/);
  assert.match(agent, /aria-label="Agent prompt"/);
  assert.doesNotMatch(agent, /Kairos routes it/);
  const fields = (html) => html.slice(html.indexOf('class="fq-launch-fields"'), html.indexOf('<div class="fq-row-end">'));
  // KAI-128: New Task alone carries Focus Queue's Start and Repeat (TaskCreatorView); the rest is the same block.
  const schedule = /<div class="fq-launch-fields fq-schedule-fields">.*?<\/small><\/div>/;
  assert.match(task, /aria-label="Start"/);
  assert.doesNotMatch(agent, /fq-schedule-fields/);
  assert.equal(fields(agent), fields(task).replace(schedule, ""), "one shared launch-options block");
});

test("a degraded load renders the snapshot-only state and the stale banner", async () => {
  const { bridge } = seeded(TASKS());
  bridge.subscribed = false;
  const model = new ListModel(bridge);
  await model.load();
  const html = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null }));
  assert.match(html, /Snapshot only · synced/);
  assert.match(html, /Live updates unavailable; snapshot values may be stale/);
  assert.match(html, /Retry updates/);
});

test("the toolbar toggles are drawn icon buttons with tooltips, not text stubs", async () => {
  const { ShellToolbar } = await import("../dist/renderer/shell/ShellToolbar.js");
  const html = renderToStaticMarkup(createElement(ShellToolbar, { title: "Supervise", sidebarVisible: true, onToggleSidebar() {}, inspectorVisible: false, onToggleInspector() {} }));
  assert.match(html, /aria-label="Hide queue"/);
  assert.match(html, /title="Hide the task queue"/);
  assert.match(html, /aria-label="Show inspector"/);
  assert.equal((html.match(/<svg/g) ?? []).length, 2);
  assert.doesNotMatch(html, />Sidebar</);
  assert.doesNotMatch(html, />Inspector</);
  assert.match(html, /Supervise/);
});

test("the Inspector shows the rail's selected task, and a hint without one", async () => {
  const { Inspector } = await import("../dist/renderer/shell/Inspector.js");
  const { publishSelection } = await import("../dist/renderer/queue/selection.js");
  publishSelection({ model: null, taskId: null });
  assert.match(renderToStaticMarkup(createElement(Inspector)), /Select a task to see its details here/);
  const { model } = await rendered(TASKS());
  publishSelection({ model, taskId: "t1" });
  const html = renderToStaticMarkup(createElement(Inspector));
  assert.match(html, /Streak reminders/);
  assert.match(html, /HAB-1/);
  assert.match(html, />In progress</);
  assert.match(html, /What: a daily nudge/);
  assert.doesNotMatch(html, /View Plan/);
  assert.match(html, /View Context/);
  assert.match(html, /0\/1 done/);
  assert.match(html, /needs approval · \d+ [a-z]+</);
  assert.match(html, /0193|t1/);
  publishSelection({ model, taskId: "gone" });
  assert.match(renderToStaticMarkup(createElement(Inspector)), /no longer in this project/);
  publishSelection({ model: null, taskId: null });
});

test("the open agent's task renders as the selected card", async () => {
  const { html } = await rendered(TASKS());
  assert.match(html, /class="task fq-card needs-attention selected" data-task-id="t1"/);
});

test("task.update sends only changed fields and nothing when nothing changed", async () => {
  const closed = taskView({ task_id: "t9", status: "resolved", pinned: false, priority: "high", summary: null, title: "Old" });
  assert.deepEqual(changedFields(closed, { status: "resolved", pinned: true }), { pinned: true });
  assert.deepEqual(changedFields(closed, { status: "backlog" }), { status: "backlog" });
  assert.deepEqual(changedFields(closed, { priority: "high", summary: null, title: "Old" }), {});
  assert.deepEqual(changedFields(taskView({ task_id: "t1" }), { pinned: false, summary: "" }), { summary: "" });
  const { bridge, model } = await rendered(TASKS());
  const t2 = model.current.tasks.find((t) => t.task_id === "t2");
  const outcome = await runTaskUpdate(bridge, model, t2, { status: "backlog", priority: "medium" }, "Saving…");
  assert.equal(outcome.ok, true);
  assert.equal(bridge.callsOf("task.update").length, 0, "no request for a no-op");
});

test("an edit sends the revision it started from, so a change made mid-edit conflicts", async () => {
  const { bridge, model, db } = await rendered(TASKS());
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  bridge.on("task.update", async (body) => body.expected_revision === db.get("t1").revision ? { task: { ...db.get("t1"), title: body.title, revision: body.expected_revision + 1 } }
    : Object.assign(new Error("stale"), { code: "E_REVISION_CONFLICT", details: { current_revision: db.get("t1").revision } }));
  db.set("t1", { ...db.get("t1"), title: "Changed in another window", revision: 2 });
  model.applyTask({ ...db.get("t1") });
  const shown = model.current.tasks.find((t) => t.task_id === "t1");
  assert.equal(shown.revision, 2, "the card now shows revision 2");
  const outcome = await runTaskUpdate(bridge, model, shown, { title: "My rename" }, "Renaming…", undefined, t1.revision);
  assert.equal(bridge.callsOf("task.update")[0].body.expected_revision, 1);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.conflict, true);
});

test("one task.update per task at a time: a second request (card, menu, or drag) is refused as busy", async () => {
  const { bridge, model, db } = await rendered(TASKS());
  let release;
  const gate = new Promise((r) => (release = r));
  bridge.on("task.update", async (body) => { await gate; return { task: { ...db.get(body.task_id), revision: 2 } }; });
  const t2 = model.current.tasks.find((t) => t.task_id === "t2");
  const first = runTaskUpdate(bridge, model, t2, { priority: "high" }, "Saving…");
  const second = await runTaskUpdate(bridge, model, t2, { order_key: "zz" }, "Moving…");
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);
  assert.equal(second.message, BUSY_MESSAGE);
  release();
  assert.equal((await first).ok, true);
  assert.equal(bridge.callsOf("task.update").length, 1);
});

test("project setup: a failed repository step keeps the new project, and a retry adds only the repository", async () => {
  const bridge = new FakeBridge();
  bridge.on("project.create", async () => ({ project_id: "pn", name: "Garden", revision: 0, receipt: {} }));
  let fail = true;
  bridge.on("project.add_repository", async () => fail ? Object.assign(new Error("not a git repository"), { code: "E_INVALID_ARGUMENT" }) : { added: true });
  const first = await setUpProject(bridge, { projectId: null, name: "Garden", path: "/nope", ref: "refs/heads/main" });
  assert.deepEqual([first.ok, first.projectId], [false, "pn"]);
  assert.match(first.message, /not a git repository/);
  fail = false;
  const retry = await setUpProject(bridge, { projectId: first.projectId, name: "Garden", path: "/repo", ref: "refs/heads/main" });
  assert.deepEqual(retry, { ok: true, projectId: "pn" });
  assert.equal(bridge.callsOf("project.create").length, 1, "no duplicate project");
  assert.equal(bridge.callsOf("project.add_repository").length, 2);
  assert.equal(bridge.callsOf("project.add_repository")[1].body.project_id, "pn");
});

test("Add repository opens the sheet for an existing project without a name field", () => {
  const bridge = new FakeBridge();
  const html = renderToStaticMarkup(createElement(NewProjectSheet, { bridge, model: new ListModel(bridge), existing: { project_id: "p1", name: "Kairos" }, onClose() {} }));
  assert.match(html, /Add a repository to Kairos/);
  assert.doesNotMatch(html, /placeholder="Project name"/);
  assert.match(html, />Add Repository</);
});

test("equal neighbor keys give a clear message", () => {
  assert.throws(() => keyBetween("k", "k"), { message: SHARED_KEY_MESSAGE });
  const tasks = [{ task_id: "a", order_key: "k" }, { task_id: "b", order_key: "k" }, { task_id: "c", order_key: "z" }];
  assert.throws(() => orderKeyFor(tasks, "c", { kind: "after", targetId: "a" }), { message: SHARED_KEY_MESSAGE });
});

test("menu arrow keys skip disabled items and wrap", () => {
  const enabled = [true, false, true, true];
  assert.equal(nextEnabled(enabled, -1, 1), 0);
  assert.equal(nextEnabled(enabled, 0, 1), 2);
  assert.equal(nextEnabled(enabled, 3, 1), 0);
  assert.equal(nextEnabled(enabled, 0, -1), 3);
  assert.equal(nextEnabled(enabled, 2, -1), 0);
  assert.equal(nextEnabled([false, false], 0, 1), -1);
});

test("a conflicted save reports the server's revision, and the edit resumes from it", async () => {
  const { resumeRevision } = await import("../dist/renderer/queue/task-commands.js");
  const { bridge, model } = await rendered(TASKS());
  bridge.on("task.update", async () => Object.assign(new Error("stale"), { code: "E_REVISION_CONFLICT", details: { current_revision: 7 } }));
  const t1 = model.current.tasks.find((t) => t.task_id === "t1");
  const outcome = await runTaskUpdate(bridge, model, t1, { title: "Mine" }, "Renaming…");
  assert.deepEqual([outcome.ok, outcome.conflict, outcome.currentRevision], [false, true, 7]);
  assert.equal(resumeRevision(outcome, 1), 7);
  assert.equal(resumeRevision({ ok: false, conflict: true, message: "x" }, 4), 4, "no details: the revision the card shows");
  assert.equal(resumeRevision({ ok: false, conflict: false, busy: true, message: "x" }, 4), null);
  assert.equal(resumeRevision({ ok: false, conflict: false, message: "E_INVALID_ARGUMENT" }, 4), null);
  assert.equal(resumeRevision({ ok: true, task: null }, 4), null);
});

test("agent rename: agent.update with the start revision; a conflict keeps the text and reports current_revision", async () => {
  const { runAgentUpdate } = await import("../dist/renderer/queue/task-commands.js");
  const { updateAgentBody } = await import("../dist/renderer/api/tasks.js");
  assert.deepEqual(updateAgentBody("c1", "a1", 2, { title: "Docs" }), { command_id: "c1", agent_id: "a1", expected_revision: 2, title: "Docs" });
  const { bridge, model } = await rendered(TASKS());
  const agent = { ...model.current.tasks.find((t) => t.task_id === "t1").agents[0], title: "Old", revision: 2 };
  bridge.on("agent.update", async (body) => ({ agent: { ...agent, title: body.title, revision: 3 } }));
  const ok = await runAgentUpdate(bridge, model, agent, { title: "Schedule reminders" }, 2);
  assert.equal(ok.ok, true);
  assert.equal(bridge.callsOf("agent.update")[0].body.expected_revision, 2);
  assert.equal(model.current.tasks.find((t) => t.task_id === "t1").agents[0].title, "Schedule reminders");
  const none = await runAgentUpdate(bridge, model, { ...agent, title: "Same" }, { title: "Same" }, 2);
  assert.equal(none.ok, true);
  assert.equal(bridge.callsOf("agent.update").length, 1, "an unchanged name sends nothing");
  bridge.on("agent.update", async () => Object.assign(new Error("stale"), { code: "E_REVISION_CONFLICT", details: { current_revision: 5 } }));
  bridge.on("agent.get", async () => ({ agent: { ...agent, title: "Renamed elsewhere", revision: 5 } }));
  const conflict = await runAgentUpdate(bridge, model, agent, { title: "Mine" }, 2);
  assert.deepEqual([conflict.ok, conflict.conflict, conflict.currentRevision], [false, true, 5]);
  assert.match(conflict.message, /renamed elsewhere/);
  await settle(5);
  assert.ok(bridge.callsOf("agent.get").length >= 1, "the agent is re-read");
});

test("New Agent sends a name and description only when filled", async () => {
  const { sessionCreateBody } = await import("../dist/renderer/queue/placements.js");
  const { agentNaming } = await import("../dist/renderer/api/tasks.js");
  const dims = { cols: 80, rows: 24 };
  assert.deepEqual(sessionCreateBody("c", "t1", "generic", { argv: ["/bin/zsh"] }, dims), { command_id: "c", task_id: "t1", agent_id: null, provider: "generic", provider_options: { argv: ["/bin/zsh"] }, cols: 80, rows: 24 });
  assert.deepEqual(agentNaming("  ", ""), {});
  assert.deepEqual(agentNaming(" Docs pass ", "Write the README"), { title: "Docs pass", description: "Write the README" });
  assert.equal(agentNaming("x".repeat(100), "").title.length, 80);
  assert.equal(sessionCreateBody("c", "t1", "codex", {}, dims, agentNaming("Docs", "")).title, "Docs");
  const html = renderToStaticMarkup(createElement((await import("../dist/renderer/queue/NewAgentButton.js")).NewAgentButton, { bridge: new FakeBridge(), task: taskView(), onLaunched() {}, defaultOpen: true }));
  assert.match(html, /aria-label="Agent name \(optional\)"/);
  assert.match(html, /maxLength="80"/);
  assert.match(html, /aria-label="Agent description \(optional\)"/);
});

test("agent rows show the title and description and offer rename in their menu", async () => {
  const tasks = TASKS();
  tasks[0].agents[0] = { ...tasks[0].agents[0], title: "Schedule reminders", description: "Writes the scheduler", revision: 1 };
  const { html } = await rendered(tasks);
  assert.match(html, />Schedule reminders</);
  assert.match(html, /Writes the scheduler/);
  assert.match(html, /aria-label="More options for agent Schedule reminders"/);
  assert.match(html, /title="Double-click to rename"/);
});
