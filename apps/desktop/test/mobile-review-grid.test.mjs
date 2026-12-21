// KAI-186: the phone's five tabs, the Review tab (the selected task's changes, unified diffs), and
// the Agent tab's pinch-out session grid (Orchestrator first, then agents, live previews capped).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListModel } from "../dist/renderer/load.js";
import { MobileShell, MOBILE_TABS } from "../dist/renderer/mobile/MobileShell.js";
import { demoBridge } from "../dist/renderer/mobile/demo-bridge.js";
import { demoDrafts } from "../dist/renderer/mobile/demo-data.js";
import { reviewAgents, reviewError } from "../dist/renderer/mobile/ReviewScreen.js";
import { orchestratorPreview, plainPreview } from "../dist/renderer/mobile/SessionGrid.js";
import { gridTiles, LIVE_PREVIEW_LIMIT, pinchVerdict, reviewTaskId, swipeVerdict, sessionTaskOf, unifiedDiff } from "../dist/renderer/mobile/review-model.js";
import { INITIAL_QCHAT, parseQChatState, adoptState } from "../dist/renderer/qchat/model.js";
import { agentView, taskView } from "./fake-bridge.mjs";

const text = (html) => html.replace(/<!-- -->/g, "");

test("the phone has five tabs: Tasks, Agent, Review, Plans, Prototype (no Files, old Review, or Process)", () => {
  assert.deepEqual(MOBILE_TABS.map((t) => t.label), ["Tasks", "Agent", "Review", "Plans", "Prototype"]);
  assert.deepEqual(MOBILE_TABS.map((t) => t.tab), ["tasks", "agent", "review", "plans", "prototype"]);
});

test("unifiedDiff: context around each change, added and deleted files, no change", () => {
  const base = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
  const work = "a\nb\nc\nD\ne\nf\ng\nh\ni\nj\nk\n";
  const lines = unifiedDiff(base, work, 2);
  assert.deepEqual(lines.map((l) => (l.kind === "hunk" ? l.text : `${l.kind}:${l.text}`)), [
    "@@ -2,5 +2,5 @@", "ctx:b", "ctx:c", "del:d", "add:D", "ctx:e", "ctx:f",
    "@@ -9,2 +9,3 @@", "ctx:i", "ctx:j", "add:k",
  ]);
  const del = lines.find((l) => l.kind === "del");
  assert.deepEqual([del.oldNo, del.newNo], [4, null]);
  assert.deepEqual(unifiedDiff(null, "x\ny\n").map((l) => l.kind), ["hunk", "add", "add"]);
  assert.equal(unifiedDiff(null, "x\ny\n")[0].text, "@@ -1,0 +1,2 @@");
  assert.deepEqual(unifiedDiff("x\n", null).map((l) => l.kind), ["hunk", "del"]);
  assert.deepEqual(unifiedDiff("same\n", "same\n"), []);
  assert.deepEqual(unifiedDiff("crlf\r\nline\r\n", "crlf\nline\n"), [], "line endings alone draw no lines");
});

test("Review shows the picked task, else the open agent's task, else the first", () => {
  const tasks = [taskView({ task_id: "t1", agents: [agentView({ agent_id: "a1" })] }), taskView({ task_id: "t2", agents: [agentView({ agent_id: "a2" })] })];
  assert.equal(reviewTaskId(tasks, null, null), "t1");
  assert.equal(reviewTaskId(tasks, null, "a2"), "t2");
  assert.equal(reviewTaskId(tasks, "t1", "a2"), "t1");
  assert.equal(reviewTaskId(tasks, "gone", "a2"), "t2", "a picked task that left falls back");
  assert.equal(reviewTaskId([], null, null), null);
  assert.equal(sessionTaskOf(tasks, "a2")?.task_id, "t2");
  assert.equal(sessionTaskOf(tasks, "nobody"), null);
});

test("Review lists agents most recently active first and leaves resolved, ended agents out", () => {
  const task = taskView({ agents: [
    agentView({ agent_id: "old", activity_at: "2026-12-10T10:00:00Z" }),
    agentView({ agent_id: "new", activity_at: "2026-12-10T12:00:00Z" }),
    agentView({ agent_id: "done", resolution: "completed", runtime: null }),
  ] });
  assert.deepEqual(reviewAgents(task).map((a) => a.agent_id), ["new", "old"]);
  assert.match(reviewError({ code: "E_ROLE_FORBIDDEN" }), /older than this app/);
  assert.match(reviewError({ code: "E_NOT_FOUND", details: { reason: "no_workspace" } }), /no workspace yet/);
});

test("the grid: Orchestrator first, the open agent next, running before stopped, live previews capped", () => {
  const running = (id, at) => agentView({ agent_id: id, runtime: { session_id: `s-${id}`, runtime_epoch: 1 }, activity_at: at });
  const agents = [agentView({ agent_id: "stopped", runtime: null }), running("r1", "2026-12-10T10:00:00Z"), running("r2", "2026-12-10T11:00:00Z"), running("open", "2026-12-10T09:00:00Z")];
  const tiles = gridTiles(taskView({ key: "KAI-186", agents }), "open");
  assert.deepEqual(tiles.map((t) => (t.kind === "orchestrator" ? `orch:${t.key}` : t.agent.agent_id)), ["orch:KAI-186", "open", "r2", "r1", "stopped"]);
  assert.equal(tiles[1].current, true);
  assert.deepEqual(tiles.slice(1).map((t) => t.live), [true, true, true, false]);
  const many = Array.from({ length: LIVE_PREVIEW_LIMIT + 2 }, (_, i) => running(`m${i}`, null));
  assert.equal(gridTiles(taskView({ agents: many }), null).filter((t) => t.live).length, LIVE_PREVIEW_LIMIT);
  assert.equal(gridTiles(taskView({ agents: many }), null)[0].kind, "agent", "a task without a key has no Orchestrator tile");
});

test("a pinch in under 0.7 of its start zooms out; a spread past 1.4 zooms in", () => {
  assert.equal(pinchVerdict(200, 120), "in");
  assert.equal(pinchVerdict(200, 300), "out");
  assert.equal(pinchVerdict(200, 190), null);
  assert.equal(pinchVerdict(0, 100), null);
});

test("the Orchestrator tile previews its live work, else its newest reply", () => {
  const body = (conversation) => ({ revision: 1, provider: "claude", active_tab_id: "orchestrator", tabs: [{ tab_id: "orchestrator", title: "Orchestrator", title_is_automatic: false, mode: "orchestrator", responding: false, has_user_message: false, last_activity_at: null }], conversation: { conversation: "task:KAI-1", messages: [], ...conversation } });
  const view = (conversation) => adoptState(INITIAL_QCHAT, parseQChatState(body(conversation)));
  assert.deepEqual(orchestratorPreview(view({ responding: true, live: { headline: "Checking KAI-1", lines: [] } })), { text: "Checking KAI-1", working: true });
  const replied = view({ messages: [{ message_id: "m1", role: "agent", text: "All green.", at: "2026-12-10T10:00:00Z" }, { message_id: "m2", role: "user", text: "thanks", at: "2026-12-10T10:01:00Z" }] });
  assert.deepEqual(orchestratorPreview(replied), { text: "All green.", working: false });
  assert.match(orchestratorPreview(view({})).text, /No messages yet/);
  assert.equal(plainPreview("## Plan\n**PWA install** needs `pnpm` ([log](a.md))"), "Plan\nPWA install needs pnpm (log)");
});

async function demoShell(props) {
  const bridge = demoBridge();
  const model = new ListModel(bridge);
  await model.load();
  return { bridge, model, html: (extra) => text(renderToStaticMarkup(createElement(MobileShell, { bridge, model, onOpenAgent: () => {}, onCloseAgent: () => {}, drafts: demoDrafts(), demo: true, ...props, ...extra }))) };
}

test("Review opens on the open agent's task, lists its agents' changes, then the draft file browser", async () => {
  const { model, html } = await demoShell({ initialTab: "review" });
  const second = model.current.tasks[1];
  const out = html({ selectedAgentId: second.agents[0].agent_id });
  assert.match(out, new RegExp(`<span class="m-review-task-title">${second.title}</span>`));
  assert.match(out, /Recent changes/);
  assert.match(out, /Loading changes…/);
  assert.match(out, /Draft · M17 File browser and editor/);
  assert.ok(out.indexOf("Recent changes") < out.indexOf("Draft · M17"), "changes come before the files");
  assert.match(out, /<span>Review<\/span>/);
  assert.doesNotMatch(out, /<span>Files<\/span>|<span>Process<\/span>/);
});

test("the demo bridge answers file.diff lists and files, and qchat.get for a task chat", async () => {
  const bridge = demoBridge();
  const list = await bridge.ksp.call("file.diff", { root: { kind: "workspace", agent_id: "any" } });
  assert.deepEqual(list.files.map((f) => f.status), ["modified", "added"]);
  const file = await bridge.ksp.call("file.diff", { root: { kind: "workspace", agent_id: "any" }, path: list.files[1].path });
  assert.equal(file.base_text, null);
  assert.ok(unifiedDiff(file.base_text, file.work_text).some((l) => l.kind === "add"));
  const chat = parseQChatState(await bridge.ksp.call("qchat.get", { conversation: "task:KAI-097" }));
  assert.equal(chat.conversation.conversation, "task:KAI-097");
  assert.ok(chat.conversation.messages.length > 0);
});

test("the Agent tab's session grid shows the task's Orchestrator and every agent; the agent view offers it", async () => {
  const { model, html } = await demoShell({ initialTab: "agent" });
  const task = model.current.tasks[0];
  const open = task.agents[0].agent_id;
  const grid = html({ selectedAgentId: open, initialSessions: true });
  assert.match(grid, /data-testid="session-grid"/);
  assert.doesNotMatch(grid, /class="m-top"/, "KAI-158: no top bar on the Agent tab");
  assert.ok(grid.includes(`<span class="m-strip-title">${task.title}</span>`), "the grid names its task");
  assert.match(grid, /data-testid="grid-orchestrator"/);
  for (const agent of task.agents) assert.match(grid, new RegExp(`data-testid="grid-agent-${agent.agent_id}"`));
  assert.match(grid, /class="m-grid-tile current"[^>]*data-testid="grid-agent-|data-testid="grid-agent-[^"]*" class="m-grid-tile current"/);
  const agent = html({ selectedAgentId: open });
  assert.doesNotMatch(agent, /session-grid/);
  assert.match(agent, /aria-label="All sessions of this task"/);
  assert.doesNotMatch(agent, /class="m-top"|aria-label="Project: |aria-label="Settings"/, "KAI-158: no project menu or Settings over an agent");
  assert.match(html({ selectedAgentId: open, initialSettings: true }), /aria-label="Close settings"/, "open Settings can always be closed");
});

test("KAI-158: a swipe folds the task info only when it is long enough and clearly up or down", () => {
  assert.equal(swipeVerdict(0, -30), "up");
  assert.equal(swipeVerdict(10, 40), "down");
  assert.equal(swipeVerdict(0, -20), null, "a tap that slips a little");
  assert.equal(swipeVerdict(40, -40), null, "diagonal");
  assert.equal(swipeVerdict(-80, 26), null, "sideways");
});
