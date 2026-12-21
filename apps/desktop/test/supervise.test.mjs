// KAI-107: the Supervise multiplexer. The pure model (grouping per task, the
// lead agent, pages of six shown as tabs, reveal, fallbacks) and the panel's
// static render: the tasks level, a task's agents, and tabs once a level has
// more than six tiles. KAI-123: the counts and the back button render in the
// window toolbar (SuperviseSummary); the panel itself starts with its page tabs.
// KAI-125: tiles are placed by the layout model (supervise-layout.test.mjs),
// resolved agents and archived tasks leave, and every tile carries a resolve button.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SUPERVISE_HOME, TILES_PER_PAGE, agentAttention, isLive, leadAgent, pageCount, parseSuperviseNav,
  matchesAgentSearch, serializeSuperviseNav, settleNav, shownInSupervise, superviseAgents, superviseScreen, superviseStorageKey, superviseTasks, tabLabel, tileGlance, zoomScreen,
} from "../dist/renderer/supervise/model.js";
import { SupervisePanel, SuperviseSummary, SuperviseViewMenu, headTitle, layoutMenuItems, opensNothing, screenSummary } from "../dist/renderer/supervise/SupervisePanel.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { WorkbenchServicesContext } from "../dist/renderer/workbench/services.js";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { FakeBridge, agentView, statusView, taskView } from "./fake-bridge.mjs";
import { FakeTimers, MemoryStore } from "./workbench-fakes.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const ended = (id, task) => agentView({ agent_id: id, task_id: task, status: { ...statusView(), state: "completed", ended: "exited" } });
const live = (id, task, extra = {}) => agentView({ agent_id: id, task_id: task, runtime: { session_id: `s-${id}`, runtime_epoch: 1 }, ...extra });
const idle = (id, task) => agentView({ agent_id: id, task_id: task, runtime: null, status: null });

/** n tasks t1..tn, each with one live agent a1..an. */
function tasks(n) {
  return Array.from({ length: n }, (_, i) => taskView({ task_id: `t${i + 1}`, title: `Task ${i + 1}`, order_key: `a${i}`, agents: [live(`a${i + 1}`, `t${i + 1}`)] }));
}

/** One task with n agents b1..bn. */
function bigTask(n) {
  return taskView({ task_id: "big", title: "Big task", agents: Array.from({ length: n }, (_, i) => live(`b${i + 1}`, "big")) });
}

test("tasks group their agents: only tasks with agents, in queue order", () => {
  const list = [taskView({ task_id: "t1", agents: [live("a1", "t1")] }), taskView({ task_id: "t2", agents: [] }), taskView({ task_id: "t3" }), taskView({ task_id: "t4", agents: [live("a4", "t4")] })];
  assert.deepEqual(superviseTasks(list).map((t) => t.task_id), ["t1", "t4"]);
});

test("a task's lead agent is its first live agent, else its first agent", () => {
  assert.equal(isLive(live("a", "t")), true);
  assert.equal(isLive(ended("a", "t")), false, "an ended status is not live even with a runtime");
  assert.equal(isLive(idle("a", "t")), false, "no runtime is not live");
  assert.equal(leadAgent([ended("x", "t"), idle("y", "t"), live("z", "t")]).agent_id, "z");
  assert.equal(leadAgent([ended("x", "t"), idle("y", "t")]).agent_id, "x");
  assert.equal(leadAgent([]), null);
});

test("pages hold six tiles; tabs name their range", () => {
  assert.equal(TILES_PER_PAGE, 6);
  assert.deepEqual([0, 1, 6, 7, 12, 13].map((n) => pageCount(n)), [1, 1, 1, 2, 2, 3]);
  assert.equal(tabLabel("tasks", 0, 13), "Tasks 1–6");
  assert.equal(tabLabel("agents", 2, 13), "Agents 13");
});

test("the tasks level shows each task's lead agent; seven tasks become two tabs of at most six", () => {
  const list = tasks(7);
  const first = superviseScreen(SUPERVISE_HOME, list);
  assert.equal(first.level, "tasks");
  assert.equal(first.task, null);
  assert.equal(first.total, 7);
  assert.deepEqual(first.tabs.map((t) => t.label), ["Tasks 1–6", "Tasks 7"]);
  assert.deepEqual(first.tiles.map((t) => t.key), ["t1", "t2", "t3", "t4", "t5", "t6"]);
  assert.deepEqual(first.tiles.map((t) => t.agent.agent_id), ["a1", "a2", "a3", "a4", "a5", "a6"]);
  assert.equal(first.tiles[0].agentCount, 1);
  const second = superviseScreen({ ...SUPERVISE_HOME, page: 1 }, list);
  assert.deepEqual(second.tiles.map((t) => t.key), ["t7"]);
  assert.equal(superviseScreen({ ...SUPERVISE_HOME, page: 9 }, list).page, 1, "a page past the end clamps to the last");
  assert.equal(superviseScreen(SUPERVISE_HOME, tasks(6)).tabs.length, 1, "six tiles need no tabs");
});

test("an opened task shows all of its agents; eight agents become two tabs; a reveal picks its page", () => {
  const list = [...tasks(2), bigTask(8)];
  const screen = superviseScreen({ taskId: "big", page: 0, reveal: null }, list);
  assert.equal(screen.level, "agents");
  assert.equal(screen.task.task_id, "big");
  assert.equal(screen.total, 8);
  assert.deepEqual(screen.tabs.map((t) => t.label), ["Agents 1–6", "Agents 7–8"]);
  assert.deepEqual(screen.tiles.map((t) => t.key), ["b1", "b2", "b3", "b4", "b5", "b6"]);
  assert.equal(screen.tiles[0].agentCount, null);
  const revealed = superviseScreen({ taskId: "big", page: 0, reveal: "b8" }, list);
  assert.equal(revealed.page, 1);
  assert.deepEqual(revealed.tiles.map((t) => t.key), ["b7", "b8"]);
  // Back to the tasks level: the reveal names the task just left.
  const back = superviseScreen({ taskId: null, page: 0, reveal: "big" }, [...tasks(7), bigTask(2)]);
  assert.equal(back.page, 1);
  assert.deepEqual(back.tiles.map((t) => t.key), ["t7", "big"]);
  // A rail reveal of a lead agent at the tasks level finds its task's tile.
  assert.equal(superviseScreen({ taskId: null, page: 0, reveal: "a7" }, tasks(7)).page, 1);
});

test("opening an agent at the tasks level keeps every task's agent in view; a non-lead agent opens its task", () => {
  // Agents on tasks of several projects (All): revealing one leaves the others on screen.
  const list = [taskView({ task_id: "t1", project_id: "p1", agents: [live("a1", "t1")] }), taskView({ task_id: "t2", project_id: "p2", order_key: "b0", agents: [live("a2", "t2")] }), bigTask(2)];
  const lead = superviseScreen({ taskId: null, page: 0, reveal: "a2" }, list);
  assert.equal(lead.level, "tasks");
  assert.equal(lead.revealed, true);
  assert.deepEqual(lead.tiles.map((t) => t.agent.agent_id).sort(), ["a1", "a2", "b1"]);
  assert.deepEqual(settleNav({ taskId: null, page: 0, reveal: "a2" }, lead), { taskId: null, page: 0, reveal: null });
  // b2 has no tile of its own at the tasks level, so its task opens.
  const second = superviseScreen({ taskId: null, page: 0, reveal: "b2" }, list);
  assert.equal(second.level, "agents");
  assert.equal(second.task.task_id, "big");
  assert.deepEqual(settleNav({ taskId: null, page: 0, reveal: "b2" }, second), { taskId: "big", page: 0, reveal: null });
  // Search keeps its own results.
  assert.equal(superviseScreen({ taskId: null, page: 0, reveal: "b2" }, list, undefined, { query: "b", page: 0 }).task, null);
});

test("a task that closed or lost its agents falls back to the tasks level", () => {
  const list = tasks(2);
  for (const taskId of ["gone", "t3"]) {
    const screen = superviseScreen({ taskId, page: 3, reveal: null }, list);
    assert.equal(screen.level, "tasks");
    assert.equal(screen.page, 0);
  }
  const empty = superviseScreen(SUPERVISE_HOME, []);
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.tiles, []);
  assert.equal(empty.tabs.length, 1);
});

test("attention counts only open records: an agent's own, or its task's records that name it", () => {
  const open = { attention_id: "x1", kind: "approval", resolved_at: null };
  const done = { attention_id: "x2", kind: "question", resolved_at: "2026-11-30T00:00:00Z" };
  const a = live("a1", "t1", { attention: [open, done] });
  const b = live("a2", "t1");
  const task = taskView({ task_id: "t1", agents: [a, b], attention: [{ ...open, attention_id: "x3", agent_id: "a2" }, { ...open, attention_id: "x4", agent_id: "zz" }] });
  assert.equal(agentAttention(task, a), 1);
  assert.equal(agentAttention(task, b), 1);
  const screen = superviseScreen(SUPERVISE_HOME, [task, ...tasks(6).map((t) => ({ ...t, task_id: `${t.task_id}x` }))]);
  assert.equal(screen.tiles[0].attention, 2, "a task tile sums its agents' open attention");
  assert.deepEqual(screen.tabs.map((t) => t.attention), [true, false], "a tab marks a page with attention");
});

// Review of KAI-107: a reveal or fallback left in the state would later move the view on its own.
test("settling: a resolved reveal becomes a fixed page; a fallback is left; a pending agent reveal waits", () => {
  const list = [...tasks(7), bigTask(8)];
  const settle = (nav, l = list) => settleNav(nav, superviseScreen(nav, l));
  // A rail reveal of the eighth agent: pinned to its page, the reveal cleared.
  assert.deepEqual(settle({ taskId: "big", page: 0, reveal: "b8" }), { taskId: "big", page: 1, reveal: null });
  // Back from big: the tasks-level page holding it (page 1 of 7 + 1 tasks), then nothing follows it.
  assert.deepEqual(settle({ taskId: null, page: 0, reveal: "big" }), { taskId: null, page: 1, reveal: null });
  // The open task lost its agents: the state leaves it, so a new agent there cannot pull the view in.
  const emptied = [...tasks(7), taskView({ task_id: "big", agents: [] })];
  assert.deepEqual(settle({ taskId: "big", page: 1, reveal: null }, emptied), { taskId: null, page: 0, reveal: null });
  // A just-launched agent the list has not caught up with: the reveal waits inside its task.
  assert.equal(settle({ taskId: "big", page: 0, reveal: "b9" }), null);
  assert.equal(settle({ taskId: "fresh", page: 0, reveal: "n1" }, tasks(2)), null);
  // A task reveal that matches nothing at the tasks level is dropped.
  assert.deepEqual(settle({ taskId: null, page: 0, reveal: "gone" }, tasks(2)), { taskId: null, page: 0, reveal: null });
  // A clamped page is fixed; a matching state needs nothing.
  assert.deepEqual(settle({ taskId: null, page: 5, reveal: null }), { taskId: null, page: 1, reveal: null });
  assert.equal(settle({ taskId: "big", page: 1, reveal: null }), null);
  assert.equal(settle(SUPERVISE_HOME), null);
});

test("navigation round-trips through storage; anything malformed reads as the tasks level", () => {
  const nav = { taskId: "t1", page: 2, reveal: "a1" };
  assert.deepEqual(parseSuperviseNav(serializeSuperviseNav(nav)), nav);
  for (const raw of [null, "", "{bad", "[1]", "null", JSON.stringify({ taskId: 4, page: -1 }), JSON.stringify({ taskId: "", page: 1.5, reveal: 7 })]) {
    const parsed = parseSuperviseNav(raw);
    assert.equal(parsed.taskId, null, String(raw));
    assert.equal(parsed.page, 0, String(raw));
    assert.equal(parsed.reveal, null, String(raw));
  }
  assert.equal(superviseStorageKey("main"), "kairos.supervise.nav:main");
});

// KAI-125 decision 3: a resolved agent leaves once its session ended; a live session never hides.
test("resolved agents leave Supervise once ended; archived tasks leave with their agents", () => {
  const resolvedEnded = { ...ended("r1", "t1"), resolution: "completed", resolved_at: "2026-12-03T00:00:00Z" };
  const resolvedLive = live("r2", "t1", { resolution: "closed", resolved_at: "2026-12-03T00:00:00Z" });
  const plainEnded = ended("e1", "t1");
  assert.equal(shownInSupervise(resolvedEnded), false);
  assert.equal(shownInSupervise(resolvedLive), true, "a live session is shown whatever its record says");
  assert.equal(shownInSupervise(plainEnded), true, "an agent that ended on its own (a crash, an exit) stays until resolved");
  const task = taskView({ task_id: "t1", agents: [resolvedEnded, plainEnded, resolvedLive] });
  assert.deepEqual(superviseAgents(task).map((a) => a.agent_id), ["e1", "r2"]);
  const onlyResolved = taskView({ task_id: "t2", agents: [{ ...ended("r3", "t2"), resolution: "archived" }] });
  const archived = taskView({ task_id: "t3", archived: true, agents: [live("a3", "t3")] });
  assert.deepEqual(superviseTasks([task, onlyResolved, archived]).map((t) => t.task_id), ["t1"]);
  const screen = superviseScreen(SUPERVISE_HOME, [task, onlyResolved, archived]);
  assert.equal(screen.tiles[0].agentCount, 2, "the tile counts the agents that have panes");
  assert.equal(screen.tiles[0].agent.agent_id, "r2", "the lead is the first live shown agent");
  assert.deepEqual(superviseScreen({ taskId: "t1", page: 0, reveal: null }, [task]).tiles.map((t) => t.key), ["e1", "r2"]);
});

function render(list, nav = SUPERVISE_HOME, component = SupervisePanel, layouts = null, query = "", zoom = null) {
  const bridge = new FakeBridge();
  const storage = new MemoryStore({ [superviseStorageKey("main")]: serializeSuperviseNav(nav), ...(layouts === null ? {} : { "kairos.supervise.layout:main": layouts }) });
  const controller = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => null, timers: new FakeTimers() });
  controller.superviseQuery(query);
  if (zoom !== null) controller.superviseZoom(zoom);
  const state = { phase: "ready", loadId: "l", generation: 1, subscriptionActive: true, projects: [], selectedProjectId: null, tasks: list, closedTasks: null, hostRecords: [], stale: false, error: null, closedError: null, syncedAt: null };
  const model = { current: state, subscribe: (fn) => { fn(state); return () => {}; } };
  const services = { model, controller, onTerminalHandle: () => {} };
  return renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge },
    createElement(WorkbenchServicesContext.Provider, { value: services }, createElement(component))));
}

test("the panel's tasks level: six terminal tiles, page tabs at the top, and an open button per task", () => {
  const out = render(tasks(7));
  // KAI-123: no bar of its own; the page tabs are the panel's first row.
  assert.match(out, /^<div class="sv"><div class="sv-tab-row"><div class="sv-search">/);
  assert.ok(out.indexOf('aria-label="Search agents"') < out.indexOf('role="tablist"'), "search is immediately left of the page tabs");
  assert.match(out, /class="sv-tabs" role="tablist" aria-label="Tasks pages"/);
  assert.doesNotMatch(out, /sv-back|sv-summary|All tasks/);
  assert.match(out, /role="tab" aria-selected="true">Tasks 1–6</);
  assert.match(out, /role="tab" aria-selected="false">Tasks 7</);
  // KAI-125: six panes tile three by two (automatic layout), each placed by its box.
  assert.match(out, /class="sv-grid" data-layout="auto"/);
  assert.equal((out.match(/class="sv-tile[ "]/g) ?? []).length, 6);
  assert.match(out, /data-pane="t1"[^>]*style="left:calc\(0\.0000% \+ 2px\);top:calc\(0\.0000% \+ 2px\);width:calc\(33\.3333% - 4px\);height:calc\(50\.0000% - 4px\)"/);
  assert.match(out, /data-pane="t6"[^>]*style="left:calc\(66\.6667% \+ 2px\);top:calc\(50\.0000% \+ 2px\);width:calc\(33\.3333% - 4px\);height:calc\(50\.0000% - 4px\)"/);
  assert.equal((out.match(/class="terminal-wrap"/g) ?? []).length, 6, "each tile is its own terminal view");
  assert.equal((out.match(/class="sv-tile-open"/g) ?? []).length, 6);
  assert.match(out, /<span class="sv-tile-task">Task 1<\/span><span class="sv-count">1 agent<\/span>/);
  const summary = render(tasks(7), SUPERVISE_HOME, SuperviseSummary);
  assert.equal(summary, '<span class="sv-summary"><span class="sv-counts">7 tasks · 7 agents · 7 live</span></span>', "the toolbar shows the counts, no back button");
});

test("the panel's agents level: the toolbar's back button and task title, and its agents side by side", () => {
  const list = [taskView({ task_id: "t1", title: "Orchestrated work", agents: [live("a1", "t1"), live("a2", "t1"), idle("a3", "t1")] })];
  const out = render(list, { taskId: "t1", page: 0, reveal: null });
  assert.doesNotMatch(out, /sv-back|Orchestrated work<\/h2>/, "the panel has no bar of its own");
  const summary = render(list, { taskId: "t1", page: 0, reveal: null }, SuperviseSummary);
  assert.match(summary, /class="sv-back"[^>]*>‹ Tasks<\/button><span class="sv-task" title="Orchestrated work">Orchestrated work<\/span><span class="sv-counts">3 agents · 2 live<\/span>/);
  assert.doesNotMatch(out, /role="tablist"/, "three agents need no tabs");
  assert.doesNotMatch(out, /sv-tile-open/, "agent tiles do not drill further");
  // KAI-125 decision 1: three panes are main-horizontal, one wide pane on top and two side by side below.
  assert.match(out, /data-pane="a1"[^>]*style="left:calc\(0\.0000% \+ 2px\);top:calc\(0\.0000% \+ 2px\);width:calc\(100\.0000% - 4px\);height:calc\(50\.0000% - 4px\)"/);
  assert.match(out, /data-pane="a2"[^>]*style="left:calc\(0\.0000% \+ 2px\);top:calc\(50\.0000% \+ 2px\);width:calc\(50\.0000% - 4px\);height:calc\(50\.0000% - 4px\)"/);
  assert.match(out, /data-pane="a3"[^>]*style="left:calc\(50\.0000% \+ 2px\);top:calc\(50\.0000% \+ 2px\);width:calc\(50\.0000% - 4px\);height:calc\(50\.0000% - 4px\)"/);
  assert.equal((out.match(/class="terminal-wrap"/g) ?? []).length, 2, "an agent without a runtime shows its status instead of a terminal");
  assert.match(out, /No runtime/);
  assert.equal(screenSummary(superviseScreen({ taskId: "t1", page: 0, reveal: null }, list), list), "3 agents · 2 live");
});

test("a tile shows the same CLI glyph as the queue row (KAI-104 agentGlyphKey)", () => {
  const claudeViaGeneric = live("a1", "t1", { provider: "generic", cli: "claude", title: "README note author" });
  const out = render([taskView({ task_id: "t1", title: "One", agents: [claudeViaGeneric] })], { taskId: "t1", page: 0, reveal: null });
  assert.match(out, /aria-label="Claude"/, "a Claude run through the generic provider shows Claude's mark");
  assert.match(out, /<span class="sv-tile-name">README note author<\/span>/);
});

test("KAI-231: a tile's provider glyph is its Pause or Play button; no separate button takes the status's room", () => {
  const tile = (agent) => render([taskView({ task_id: "t1", title: "One", agents: [agent] })], { taskId: "t1", page: 0, reveal: null });
  const pausable = live("a1", "t1", { provider: "claude", cli: "claude", title: "Pipeline filter", provider_session_id: "c1" });
  const since = new Date().toISOString(); // a long sleep would auto-archive it (KAI-172)
  const asleep = { ...pausable, runtime: null, status_runtime: { session_id: "s-a1", runtime_epoch: 1, runtime_id: "r1" }, status: statusView({ state: "sleeping", source: "process", ended: "exited", since, confirmed_at: since }) };
  for (const [agent, action] of [[pausable, "Pause"], [asleep, "Play"]]) {
    const out = tile(agent);
    assert.match(out, new RegExp(`<span class="sv-tile-agent"[^>]*><button type="button" class="sv-run sv-run-icon"[^>]*aria-label="${action} agent Pipeline filter"[^>]*><span class="sv-run-glyph"><svg[^>]*aria-label="Claude".*?</svg></span><span class="sv-run-action"><svg.*?</svg></span></button><span class="sv-tile-name">Pipeline filter</span></span>`));
    assert.equal(out.match(/class="sv-run[ "]/g).length, 1);
    assert.match(out, /<button type="button" class="fq-menu-button sv-status[^>]*aria-haspopup="menu"[^>]*>[^<]*<\/button><span class="sv-resolve">/, "the status runs up to the resolve button");
  }
  const command = tile(live("a1", "t1", { provider: "generic", cli: "claude", title: "Pipeline filter" }));
  assert.match(command, /<span class="sv-tile-agent"[^>]*><svg[^>]*aria-label="Claude"/, "no control: the plain glyph");
  assert.doesNotMatch(command, /sv-run/);
});

test("KAI-236: only the orchestrator's pane has the role's icon, in a strip below its terminal", () => {
  const list = [taskView({ task_id: "t1", title: "One", agents: [live("a1", "t1", { role: "orchestrator", role_source: "appointed" }), live("a2", "t1")] })];
  const out = render(list, { taskId: "t1", page: 0, reveal: null });
  assert.equal((out.match(/<footer class="sv-tile-foot">/g) ?? []).length, 1, "a Maximal pane without the role keeps its whole height");
  const [first, second] = out.split('data-agent="a2"');
  assert.match(first, /<footer class="sv-tile-foot"><span class="role-badge-slot"><button type="button" class="role-badge"[\s\S]*Task orchestrator<\/span><\/button><\/span><\/footer>/);
  assert.doesNotMatch(second, /role-badge/);
});

test("KAI-231: a minimal pane's state is its most urgent agent's: blocked, failed, running, review, idle", () => {
  const at = (min) => new Date(Date.parse("2026-12-16T12:00:00.000Z") - min * 60_000).toISOString();
  const unread = [{ attention_id: "r1", kind: "waiting_input", reason: null, resolved_at: null, acknowledged_at: null, raised_at: at(1), updated_at: at(1) }];
  const one = (id, over, min, attention = []) => live(id, "t1", { attention, status: statusView({ ...over, since: at(min) }) });
  const idleOne = one("a1", { state: "waiting_input", wait_reason: "turn_end" }, 1);
  const review = one("a2", { state: "waiting_input", wait_reason: "turn_end" }, 2, unread);
  const running = one("a3", { state: "running" }, 3);
  const failed = one("a4", { state: "failed" }, 4);
  const blocked = one("a5", { state: "waiting_approval" }, 5);
  const asks = one("a6", { state: "waiting_input", wait_reason: "question" }, 2);
  const glance = (agents, stale) => { const task = taskView({ task_id: "t1", agents }); const g = tileGlance({ key: "t1", task, agent: agents[0] }, stale); return [g.word, g.tone, g.since]; };
  assert.deepEqual(glance([idleOne]), ["idle", "idle", Date.parse(at(1))]);
  assert.deepEqual(glance([idleOne, review]), ["review", "review", Date.parse(at(2))]);
  assert.deepEqual(glance([idleOne, review, running]), ["running", "working", Date.parse(at(3))]);
  assert.deepEqual(glance([idleOne, review, running, failed]), ["failed", "error", Date.parse(at(4))]);
  assert.deepEqual(glance([idleOne, review, running, failed, blocked]), ["blocked", "needs-you", Date.parse(at(5))]);
  assert.deepEqual(glance([blocked, asks]), ["blocked", "needs-you", Date.parse(at(2))], "the newest change among equals");
  assert.deepEqual(glance([idleOne, running], true), ["running, stale", "stale", Date.parse(at(3))], "stale never reads as fresh");
  const task = taskView({ task_id: "t1", agents: [idleOne, blocked] });
  assert.equal(tileGlance({ key: "a1", task, agent: idleOne }).word, "idle", "an agent's own tile shows its own state");
});

test("KAI-231: the minimal pane is the name, agent count, and state; its icon sits below the terminal", (t) => {
  t.after(() => viewPrefs.update({ supervisePanes: "maximal" }));
  viewPrefs.update({ supervisePanes: "minimal" });
  const pausable = live("a1", "t1", { provider: "claude", cli: "claude", title: "Pipeline filter", provider_session_id: "c1" });
  const list = [taskView({ task_id: "t1", title: "One", agents: [pausable, live("a2", "t1")] })];
  const out = render(list);
  assert.match(out, new RegExp(String.raw`<header class="sv-tile-head minimal[^>]*><span class="sv-min-name">One</span><span class="sv-count">2 agents</span><button type="button" class="fq-menu-button sv-state tone-working"[^>]*title="Runs on This ${THIS_HOST}\n[^"]*">running · [^<]+</button></header>`));
  assert.doesNotMatch(out, /sv-resolve|sv-attention|sv-grip|sv-tile-name|sv-status|· hook/);
  assert.match(out, /<\/div><footer class="sv-tile-foot"><button type="button" class="fq-menu-button sv-run sv-run-icon" aria-label="Pause agent Pipeline filter"/);
  const inside = render(list, { taskId: "t1", page: 0, reveal: null });
  assert.match(inside, /<span class="sv-min-name">Pipeline filter<\/span><button type="button" class="fq-menu-button sv-state/, "inside a task: the agent's name, no count");
});

test("the panel explains an empty multiplexer", () => {
  assert.match(render([]), /No task has agents yet/);
});

test("KAI-125: a saved arrangement places the panes; headers are drag handles", () => {
  const list = [taskView({ task_id: "t1", title: "Orchestrated work", agents: [live("a1", "t1"), live("a2", "t1"), live("a3", "t1")] })];
  const saved = JSON.stringify([["task:t1:0", { preset: "main-vertical", order: ["a3", "a1", "a2"] }]]);
  const out = render(list, { taskId: "t1", page: 0, reveal: null }, SupervisePanel, saved);
  assert.match(out, /class="sv-grid" data-layout="main-vertical"/);
  assert.match(out, /data-pane="a3"[^>]*style="left:calc\(0\.0000% \+ 2px\);top:calc\(0\.0000% \+ 2px\);width:calc\(50\.0000% - 4px\);height:calc\(100\.0000% - 4px\)"/);
  // Criterion 2: a layout only moves boxes. Tiles stay direct children of one stage, in queue order,
  // so React never re-parents or reorders a terminal (no reattach, no writer-lease churn).
  assert.deepEqual([...out.matchAll(/data-pane="(a\d)"/g)].map((m) => m[1]), ["a1", "a2", "a3"]);
  assert.match(out, /<div class="sv-stage"><section class="sv-tile"/);
  assert.equal((out.match(/<section class="sv-tile/g) ?? []).length, 3);
  assert.equal((out.match(/class="sv-tile-head draggable"/g) ?? []).length, 3);
  assert.equal((out.match(/class="sv-grip"/g) ?? []).length, 3);
  // A single pane has nothing to move.
  const one = render([taskView({ task_id: "t1", agents: [live("a1", "t1")] })], { taskId: "t1", page: 0, reveal: null });
  assert.doesNotMatch(one, /draggable/);
});

test("KAI-125: the View menu lists the page's layouts; picking one keeps the pane order", () => {
  const set = [];
  const items = layoutMenuItems({ preset: "main-vertical", order: ["b", "a"] }, ["a", "b"], (layout) => set.push(layout));
  assert.equal(items.find((i) => i.kind === "section").label, "Supervise: this page's layout");
  const choices = items.filter((i) => i.kind === undefined);
  assert.deepEqual(choices.map((i) => i.label), ["Automatic", "Side by side", "Stacked", "Main on top", "Main on bottom", "Main on left", "Main on right", "Tiled grid", "Reset to queue order"]);
  assert.deepEqual(choices.filter((i) => i.checked).map((i) => i.label), ["Main on left"]);
  choices.find((i) => i.label === "Tiled grid").onSelect();
  choices.find((i) => i.label === "Reset to queue order").onSelect();
  assert.deepEqual(set, [{ preset: "tiled", order: ["b", "a"] }, { preset: "auto", order: ["a", "b"] }]);
  const custom = layoutMenuItems({ preset: "custom", tree: { dir: "row", children: [{ leaf: "a" }, { leaf: "b" }], sizes: [0.5, 0.5] } }, ["a", "b"], () => {});
  assert.ok(custom.some((i) => i.kind === "note" && /Custom/.test(i.label)));
  assert.deepEqual(layoutMenuItems({ preset: "auto", order: ["a"] }, ["a"], () => {}), [], "one pane: nothing to arrange");
  // In Supervise the toolbar's View button is the same KAI-124 menu button.
  assert.match(render(tasks(2), SUPERVISE_HOME, SuperviseViewMenu), /aria-label="View options"/);
});

test("KAI-125: at the tasks level a double-click on a pane opens its task; its controls keep their clicks", () => {
  assert.match(headTitle("tasks", true), /^Drag to move this pane.*\. Double-click the pane to show this task's agents$/);
  assert.equal(headTitle("tasks", false), "Double-click the pane to show this task's agents");
  assert.match(headTitle("agents", true), /^Drag to move.*\. Double-click the pane to show this agent alone$/);
  assert.equal(headTitle("agents", false), "Double-click the pane to show this agent alone");
  assert.equal(headTitle("agents", false, true), "Double-click this header to show every agent of the task again");
  const out = render(tasks(2));
  assert.equal((out.match(/title="[^"]*Double-click the pane to show this task&#x27;s agents"/g) ?? []).length, 2);
  // Which targets open the task: anything but a control (a terminal's canvas or text, the header's labels).
  class FakeElement { constructor(match) { this.match = match; } closest() { return this.match ? this : null; } }
  const saved = globalThis.Element;
  globalThis.Element = FakeElement;
  try {
    assert.equal(opensNothing(new FakeElement(false)), false, "terminal text or the header's labels open the task");
    assert.equal(opensNothing(new FakeElement(true)), true, "a button, a menu, or the confirm strip keeps its click");
    assert.equal(opensNothing(null), false);
  } finally { globalThis.Element = saved; }
  assert.doesNotMatch(render(tasks(1).map((t) => ({ ...t, agents: [...t.agents, live("x2", t.task_id)] })), { taskId: "t1", page: 0, reveal: null }), /show this task&#x27;s agents/, "KAI-175: inside a task a double-click zooms the pane instead");
});

test("KAI-125/KAI-138: each pane has an Agent done button and a More options menu; Agent done never completes the task", () => {
  const solo = render([taskView({ task_id: "t1", title: "Solo", agents: [live("a1", "t1"), ended("a0", "t1")] })], { taskId: "t1", page: 0, reveal: null });
  assert.equal((solo.match(/class="sv-resolve-main"[^>]*>Agent done</g) ?? []).length, 2, "the live agent and the unresolved ended one each show Agent done");
  assert.doesNotMatch(solo, /completes task/, "no main button changes the task");
  assert.match(solo, /aria-label="More options for/);
  const pair = render([taskView({ task_id: "t1", agents: [live("a1", "t1"), live("a2", "t1")] })], { taskId: "t1", page: 0, reveal: null });
  assert.equal((pair.match(/class="sv-resolve-main"[^>]*>Agent done</g) ?? []).length, 2, "beside another live agent, Agent done finishes only the agent");
});


test("agent search matches metadata, task context, activity, model labels, and every query word", () => {
  const agent = live("search-agent", "t1", { title: "Database reviewer", description: "Check migration locks", cli: "codex", model: "gpt-6.1", activity: "Investigating a deadlock" });
  const task = taskView({ key: "KAI-136", title: "Storage upgrade", summary: "Prepare the rollout", agents: [agent] });
  for (const query of ["DATABASE", "migration locks", "deadlock", "codex", "gpt-6.1", "KAI-136", "storage rollout", "search-agent", "  database   working  ", "ＤＡＴＡＢＡＳＥ"]) {
    assert.equal(matchesAgentSearch(task, agent, query), true, query);
  }
  assert.equal(matchesAgentSearch(task, agent, "database zebra"), false);
  assert.equal(matchesAgentSearch(task, agent, " "), true);
  assert.equal(matchesAgentSearch(task, agent, "[database]"), false, "input is literal, not a regular expression");
});

test("work-state search follows shared status colors, questions, review acknowledgments, and stale data", () => {
  const task = taskView();
  const blocked = live("a", "t1", { status: statusView({ state: "blocked" }) });
  assert.equal(matchesAgentSearch(task, blocked, "needs help"), true);
  assert.equal(matchesAgentSearch(task, blocked, "failed"), false, "a reported block is not a provider failure");
  const error = { ...blocked, status: statusView({ state: "blocked", channel: "claude:hook:StopFailure" }) };
  assert.equal(matchesAgentSearch(task, error, "failed"), true);
  const question = live("q", "t1", { status: statusView({ state: "waiting_input", wait_reason: "question" }) });
  assert.equal(matchesAgentSearch(task, question, "question needs help"), true);
  const review = live("r", "t1", { status: statusView({ state: "waiting_input" }), attention: [{ kind: "waiting_input", resolved_at: null }] });
  assert.equal(matchesAgentSearch(task, review, "ready for review"), true);
  const viewed = { ...review, attention: [{ kind: "waiting_input", resolved_at: null, acknowledged_at: "2026-12-04T10:00:00Z" }] };
  assert.equal(matchesAgentSearch(task, viewed, "ready for review"), false);
  assert.equal(matchesAgentSearch(task, viewed, "idle"), true);
  assert.equal(matchesAgentSearch(task, blocked, "needs help", true), false, "stale status cannot claim current need");
  assert.equal(matchesAgentSearch(task, blocked, "stale", true), true);
  assert.equal(matchesAgentSearch(task, idle("u", "t1"), "unknown"), true);
});

test("search finds non-lead agents across all pages, scopes to an open task, and excludes hidden agents", () => {
  const list = [bigTask(8), ...tasks(7)];
  list[0].agents[7].title = "Unique needle";
  list[1].agents[0].title = "Unique needle";
  const nav = { ...SUPERVISE_HOME, page: 1, reveal: "t7" };
  const screen = superviseScreen(nav, list, 6, { query: "needle", page: 0 });
  assert.equal(screen.total, 2);
  assert.deepEqual(screen.tiles.map((tile) => tile.agent.agent_id), ["b8", "a1"]);
  assert.deepEqual(screen.tiles.map((tile) => tile.key), ["b8", "a1"], "results key each matching agent, even within the same task");
  assert.equal(screen.page, 0, "the original reveal does not override search");
  const scoped = superviseScreen({ taskId: "big", page: 1, reveal: null }, list, 6, { query: "needle", page: 0 });
  assert.deepEqual(scoped.tiles.map((tile) => tile.key), ["b8"]);
  const paged = superviseScreen(nav, list, 6, { query: "working", page: 1 });
  assert.equal(paged.total, 15);
  assert.deepEqual(paged.tabs.map((tab) => tab.label), ["Agents 1–6", "Agents 7–12", "Agents 13–15"]);
  assert.equal(paged.tiles.length, 6);
  assert.equal(superviseScreen(nav, list, 6, { query: "nothingmatches", page: 4 }).page, 0);
  assert.equal(superviseScreen(nav, list, 6, { query: "working", page: 99 }).page, 2);
  const hidden = taskView({ archived: true, agents: [live("hidden", "t1", { title: "needle" })] });
  const resolved = taskView({ agents: [{ ...ended("resolved", "t1"), resolution: "completed", title: "needle" }] });
  assert.equal(superviseScreen(SUPERVISE_HOME, [hidden, resolved], 6, { query: "needle", page: 0 }).total, 0);
  assert.deepEqual(superviseScreen(nav, list, 6, { query: "  ", page: 0 }), superviseScreen(nav, list, 6), "whitespace restores the original screen");
});

test("search is available on a single page; filtered renders show agent counts and a useful empty state", () => {
  assert.match(render(tasks(1)), /aria-label="Search agents"[^>]*aria-expanded="false"/);
  const list = [bigTask(8)];
  list[0].agents[7].title = "Unique needle";
  const out = render(list, SUPERVISE_HOME, SupervisePanel, null, "needle");
  assert.match(out, /type="search"[^>]*aria-label="Search agents by keywords or work state"/);
  assert.equal((out.match(/class="sv-tile[ "]/g) ?? []).length, 1);
  assert.match(out, /data-agent="b8"/);
  assert.match(out, /sv-tile-task">Big task</);
  assert.match(render(list, SUPERVISE_HOME, SuperviseSummary, null, "needle"), /role="status">1 matching agent</);
  const empty = render(list, SUPERVISE_HOME, SupervisePanel, null, "no-match");
  assert.match(empty, /No agents match your search/);
  assert.doesNotMatch(empty, /No task has agents yet/);
});

test("search paging and query changes preserve saved navigation, focus, and the normal pane layout", () => {
  const storage = new MemoryStore();
  const controller = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => null, timers: new FakeTimers(), initialAgentId: "a1" });
  controller.supervisePage(2);
  const nav = controller.current.supervise;
  const saved = storage.getItem(superviseStorageKey("main"));
  controller.superviseLayouts.set("tasks:2", { preset: "tiled", order: ["t1", "t2"] });
  controller.superviseQuery("working");
  controller.supervisePage(1);
  assert.deepEqual(controller.current.superviseSearch, { query: "working", page: 1 });
  assert.equal(controller.current.supervise, nav);
  assert.equal(controller.current.focusAgentId, "a1", "typing and paging never focus an agent");
  assert.equal(storage.getItem(superviseStorageKey("main")), saved);
  controller.superviseQuery("failed");
  assert.deepEqual(controller.current.superviseSearch, { query: "failed", page: 0 });
  controller.superviseQuery("");
  assert.equal(controller.current.supervise.page, 2);
  assert.deepEqual(controller.superviseLayouts.get("tasks:2"), { preset: "tiled", order: ["t1", "t2"] });
  controller.superviseQuery("working");
  controller.superviseOpenTask("t9");
  assert.deepEqual(controller.current.superviseSearch, { query: "", page: 0 }, "explicit navigation clears the filter");
  controller.superviseQuery("private temporary query");
  const reopened = new WorkbenchController({ windowId: "main", storage, taskForAgent: () => null, timers: new FakeTimers() });
  assert.equal(reopened.current.superviseSearch.query, "", "query is not persisted");
});

test("settling a shrinking result set pins its page and ignores an older query's screen", () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => null, timers: new FakeTimers() });
  controller.superviseQuery("working");
  controller.supervisePage(2);
  const before = controller.current.superviseSearch;
  const screen = superviseScreen(controller.current.supervise, tasks(1), 6, before);
  controller.superviseSearchSettle(before, screen.page);
  assert.equal(controller.current.superviseSearch.page, 0);
  assert.equal(superviseScreen(controller.current.supervise, tasks(19), 6, controller.current.superviseSearch).page, 0, "new matches cannot move the page back");
  controller.superviseQuery("failed");
  controller.superviseSearchSettle(before, 1);
  assert.deepEqual(controller.current.superviseSearch, { query: "failed", page: 0 });
});

test("navigation without a search leaves the search state alone", () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => null, timers: new FakeTimers() });
  const search = controller.current.superviseSearch;
  let changes = 0;
  controller.subscribe(() => { changes += 1; });
  changes = 0;
  controller.superviseOpenTask("t1");
  controller.superviseBack();
  assert.equal(controller.current.superviseSearch, search, "no new search object, so subscribers see only the navigation");
  assert.equal(changes, 2);
});

test("KAI-175: a zoomed agent fills its task's multiplexer, keeps the page, and gives way to search or its leaving", () => {
  const list = [...tasks(2), bigTask(8)];
  const nav = { taskId: "big", page: 1, reveal: null };
  const grid = superviseScreen(nav, list);
  assert.equal(grid.zoomed, false);
  const zoomed = zoomScreen(grid, "b7");
  assert.equal(zoomed.zoomed, true);
  assert.deepEqual(zoomed.tiles.map((t) => t.key), ["b7"]);
  assert.deepEqual(zoomed.tabs, [], "a zoomed pane has no page tabs");
  assert.equal(zoomed.page, 1, "the page stays, so Back returns to it");
  assert.equal(settleNav(nav, zoomed), null, "zooming never moves the navigation");
  // An agent on another page zooms too (the list may have re-paged since the double-click).
  assert.deepEqual(zoomScreen(grid, "b1").tiles.map((t) => t.key), ["b1"]);
  assert.equal(zoomScreen(grid, "gone"), grid, "an agent without a pane leaves the grid as it was");
  assert.equal(zoomScreen(grid, "b7", true), grid, "search shows its matches, not the zoom");
  const home = superviseScreen(SUPERVISE_HOME, list);
  assert.equal(zoomScreen(home, "a1"), home, "no zoom at the tasks level");
  assert.equal(zoomScreen(grid, null), grid);
});

test("KAI-175: the zoomed panel shows one full-size pane, and the toolbar's Back returns to the task's agents", () => {
  const list = [...tasks(2), bigTask(8)];
  const nav = { taskId: "big", page: 0, reveal: null };
  const grid = render(list, nav);
  assert.equal((grid.match(/<section class="sv-tile/g) ?? []).length, 6);
  assert.match(grid, /title="[^"]*Double-click the pane to show this agent alone"/);
  const out = render(list, nav, SupervisePanel, null, "", "b2");
  assert.equal((out.match(/<section class="sv-tile/g) ?? []).length, 1);
  assert.match(out, /data-agent="b2"[^>]*style="left:calc\(0\.0000% \+ 2px\);top:calc\(0\.0000% \+ 2px\);width:calc\(100\.0000% - 4px\);height:calc\(100\.0000% - 4px\)"/);
  assert.doesNotMatch(out, /role="tablist"/, "no page tabs while zoomed");
  assert.doesNotMatch(out, /draggable/, "a lone pane has nothing to drag");
  assert.match(out, /Double-click this header to show every agent of the task again/);
  const summary = render(list, nav, SuperviseSummary, null, "", "b2");
  assert.match(summary, /class="sv-back" title="Back to every agent of this task">‹ Agents</);
  assert.match(summary, /sv-zoomed-agent/);
  assert.doesNotMatch(summary, /‹ Tasks/);
  assert.match(render(list, nav, SuperviseSummary), /‹ Tasks/);
});

test("KAI-231: minimal pane header lets the title fill all free space up to agent count beside state", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("../src/renderer/supervise/supervise.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /max-width:\s*calc\(100%\s*-\s*190px\)/);
  assert.match(css, /\.sv-min-name\s*\{[^}]*flex:\s*1 1 0%;/);
  assert.match(css, /\.sv-count\s*\{[^}]*flex:\s*none;/);
  assert.match(css, /\.sv-state\s*\{[^}]*margin-left:\s*0;/);
});

test("KAI-300: a Maximal pane shows the device beside its status; a Minimal pane on the state's hover and in its bottom strip", async (t) => {
  const { setThisDeviceLabel } = await import("../dist/renderer/device-origin.js");
  t.after(() => { setThisDeviceLabel(null); viewPrefs.update({ supervisePanes: "maximal" }); });
  setThisDeviceLabel("Mac Studio");
  const list = [taskView({ task_id: "t1", title: "One", agents: [live("a1", "t1", { role: "orchestrator", role_source: "appointed" }), live("a2", "t1", { host: { host_id: "h2", label: "MacBook", online: true } })] })];
  const inside = { taskId: "t1", page: 0, reveal: null };
  const maximal = render(list, inside);
  assert.match(maximal, /<span class="fq-device fq-device-self sv-device" title="Runs on Mac Studio.">Mac Studio<\/span><button type="button" class="fq-menu-button sv-status/);
  assert.match(maximal, /<span class="fq-badge fq-host-badge fq-device sv-device"[^>]*>on MacBook<\/span><button type="button" class="fq-menu-button sv-status/);
  assert.doesNotMatch(maximal, /sv-foot-device/);
  viewPrefs.update({ supervisePanes: "minimal" });
  const minimal = render(list, inside);
  assert.match(minimal, /<button type="button" class="fq-menu-button sv-state[^"]*"[^>]*title="Runs on Mac Studio\n/);
  assert.match(minimal, /<span class="fq-device fq-device-self sv-device sv-foot-device" title="Runs on Mac Studio.">Mac Studio<\/span><span class="role-badge-slot">/, "the device, then the orchestrator's icon, bottom right");
  assert.match(minimal, /<button type="button" class="fq-menu-button sv-state[^"]*"[^>]*title="Runs on MacBook\n/);
});
