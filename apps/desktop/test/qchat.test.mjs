// KAI-130 QChat port: Focus Queue's QChat in the desktop. The feed (qchat.get long poll while a
// panel shows, nothing once the last panel goes, notes for an older kairosd), its commands'
// bodies, the panel's FQ wording and layout, the rail's QChat tab, its left or right side, the
// Settings section, and the palette command. Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  adoptEarlier, adoptState, getLooking, INITIAL_QCHAT, lookingSource, onOrchestratorSettings, parseQChatState, publishLooking, QChatFeed, qchatCommandError, qchatNote, QCHAT_RETRY_MS, QCHAT_WAIT_MS,
  qchatFeedFor, qchatSettingKeys, readDraft, resetLooking, saveDraft, subscribeLooking,
} from "../dist/renderer/qchat/model.js";
import { lookedAt } from "../dist/renderer/supervise/model.js";
import { agentView } from "./fake-bridge.mjs";
import {
  analyzingText, clearMessage, closeNeedsConfirmation, needsYouCaption, orchestratorCaption, QCHAT_EMPTY_ALL, QCHAT_EMPTY_CENTRAL, QCHAT_EMPTY_ORCHESTRATOR, QCHAT_EMPTY_TASK, createQChatDockDrag, QChatPanelView, qchatDockDrag, QChatSidePanel,
  qchatEffortChoices, qchatEffortFor, qchatModelChoices, qchatModelLabel, scopeCaption, watchStatus,
} from "../dist/renderer/qchat/QChatPanel.js";
import { orchestratorCss } from "../dist/renderer/qchat/orchestrator-theme.js";
import { OrchestratorNotifier, orchestratorBannersOn } from "../dist/renderer/notifications/orchestrator-notifier.js";
import { autoClearCaption, orchestratorPermission, QChatAgentSection, QChatOrchestratorSection } from "../dist/renderer/settings/harness-qchat.js";
import { appCommands, commandTitle, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { MemoryStore, settle } from "./workbench-fakes.mjs";
import { AppShell } from "../dist/renderer/shell/AppShell.js";
import { parseViewPrefs, viewPrefs, ViewPrefsStore } from "../dist/renderer/shell/view-prefs.js";
import { THIS_HOST } from "@kairos/domain/host";

const message = (id, role, text, extra = {}) => ({ message_id: id, role, text, at: "2026-12-05T10:00:00.000Z", ...extra });
const tab = (id, title, extra = {}) => ({ tab_id: id, title, title_is_automatic: true, responding: false, has_user_message: false, last_activity_at: null, ...extra });
function stateBody(over = {}, conversation = {}) {
  return {
    revision: 100, provider: "claude", model: null, effort: null, auto_clear_minutes: null,
    tabs: [tab("main", "Chat 1")], active_tab_id: "main",
    ...over,
    conversation: { conversation: "tab:main", responding: false, turn_provider: null, turn_started_at: null, total: 0, first_index: 0, messages: [], ...conversation },
  };
}
const coded = (code, text = code) => Object.assign(new Error(text), { code });

class ManualTimers {
  constructor() { this.pending = new Map(); this.next = 1; }
  set(fn, ms) { const id = this.next++; this.pending.set(id, { fn, ms }); return id; }
  clear(id) { this.pending.delete(id); }
  async fire() {
    const entries = [...this.pending];
    this.pending.clear();
    for (const [, { fn }] of entries) fn();
    await settle();
  }
}

/** A scripted kairosd: each call takes the next answer for its type (a value, an Error, or a promise). */
function scripted(answers) {
  const calls = [];
  const call = async (type, body) => {
    calls.push({ type, body });
    const queue = answers[type];
    const next = Array.isArray(queue) ? (queue.length > 1 ? queue.shift() : queue[0]) : queue;
    if (next === undefined) throw coded("E_UNKNOWN_TYPE", `${type}: unscripted`);
    const value = typeof next === "function" ? await next(body) : await next;
    if (value instanceof Error) throw value;
    return value;
  };
  return { calls, call };
}

// ------------------------------------------------------------------ model

test("a qchat.get body parses; unreadable messages and tabs drop, and a missing field rejects it", () => {
  const body = stateBody({ tabs: [tab("main", "Chat 1"), { tab_id: 3 }], auto_clear_minutes: 0 }, { messages: [message("m1", "user", "hi"), { role: "agent" }, message("m2", "agent", "ok", { failed: true })], total: 2 });
  const state = parseQChatState(body);
  assert.equal(state.tabs.length, 1);
  assert.deepEqual(state.conversation.messages.map((m) => m.message_id), ["m1", "m2"]);
  assert.equal(state.conversation.messages[1].failed, true);
  assert.equal(state.auto_clear_minutes, null, "0 reads as never");
  assert.equal(parseQChatState({ ...body, provider: "kimi" }).provider, "kimi");
  assert.equal(parseQChatState({ ...body, provider: "antigravity" }).provider, "antigravity");
  assert.equal(parseQChatState({ ...body, provider: "unknown" }), null);
  assert.equal(parseQChatState({ ...body, tabs: [] }), null);
  assert.equal(parseQChatState({ ...body, conversation: { ...body.conversation, messages: null } }), null);
});

test("Show earlier pages merge with newer windows of the same conversation; another conversation starts over", () => {
  const latest = parseQChatState(stateBody({}, { total: 4, first_index: 2, messages: [message("m3", "user", "c"), message("m4", "agent", "d")] }));
  let view = adoptState(INITIAL_QCHAT, latest);
  assert.equal(view.firstIndex, 2);
  view = adoptEarlier(view, parseQChatState(stateBody({}, { total: 4, first_index: 0, messages: [message("m1", "user", "a"), message("m2", "agent", "b")] })));
  assert.deepEqual(view.messages.map((m) => m.message_id), ["m1", "m2", "m3", "m4"]);
  assert.equal(view.firstIndex, 0);
  // A new reply: kairosd's window slides on, and the loaded pages stay.
  view = adoptState(view, parseQChatState(stateBody({ revision: 101 }, { total: 5, first_index: 3, messages: [message("m4", "agent", "d"), message("m5", "user", "e")] })));
  assert.deepEqual(view.messages.map((m) => m.message_id), ["m1", "m2", "m3", "m4", "m5"]);
  assert.equal(view.firstIndex, 0);
  view = adoptState(view, parseQChatState(stateBody({ revision: 102, active_tab_id: "t2", tabs: [tab("main", "Chat 1"), tab("t2", "Chat 2")] }, { conversation: "tab:t2" })));
  assert.deepEqual(view.messages, []);
  assert.equal(view.paged, false);
});

test("an older kairosd or app stops with a note; a lost connection retries; E_BUSY names Stop", () => {
  assert.deepEqual(qchatNote(coded("E_UNKNOWN_TYPE")), { text: "This kairosd has no QChat. Update Kairos to use QChat.", stop: true });
  assert.equal(qchatNote(coded("E_IPC_DENIED")).stop, true);
  assert.match(qchatNote(coded("E_ROLE_FORBIDDEN")).text, new RegExp(String.raw`only in the Kairos app on the ${THIS_HOST}`));
  assert.equal(qchatNote(new Error("socket closed")).stop, false);
  assert.equal(qchatCommandError(coded("E_BUSY")), "QChat is still answering in this conversation. Wait, or press Stop.");
  assert.equal(qchatCommandError(coded("E_NOT_FOUND", "No task KAI-9")), "No task KAI-9");
});

test("drafts are kept per conversation", () => {
  saveDraft("tab:a", "half a thought");
  assert.equal(readDraft("tab:a"), "half a thought");
  assert.equal(readDraft("tab:b"), "");
  saveDraft("tab:a", "");
  assert.equal(readDraft("tab:a"), "");
  assert.equal(readDraft(null), "");
});

// ------------------------------------------------------------------ feed

test("the feed reads once, long-polls with its revision while a panel shows, and stops with the last panel", async () => {
  const timers = new ManualTimers();
  let release;
  const { calls, call } = scripted({ "qchat.get": [stateBody(), () => new Promise((resolve) => { release = resolve; })] });
  const feed = new QChatFeed(call, { kind: "central" }, { timers });
  assert.equal(calls.length, 0, "nothing runs before a panel subscribes");
  const off = feed.subscribe(() => {});
  await settle();
  assert.deepEqual(calls.map((c) => c.body), [{}, { revision: 100, wait_ms: QCHAT_WAIT_MS }]);
  assert.equal(feed.getSnapshot().state.revision, 100);
  assert.equal(feed.conversation, "tab:main");
  off();
  release(stateBody({ revision: 101 }));
  await settle();
  assert.equal(calls.length, 2, "an answer after the last panel left asks no more");
  assert.equal(feed.getSnapshot().state.revision, 100, "and is not adopted");
  assert.equal(timers.pending.size, 0);
});

test("an unchanged answer that came back at once waits before asking again", async () => {
  const timers = new ManualTimers();
  const { calls, call } = scripted({ "qchat.get": [stateBody()] });
  const feed = new QChatFeed(call, { kind: "task", key: "KAI-7" }, { timers, now: () => 0 });
  const off = feed.subscribe(() => {});
  await settle();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { conversation: "task:KAI-7", revision: 100, wait_ms: QCHAT_WAIT_MS });
  assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [QCHAT_RETRY_MS]);
  await timers.fire();
  assert.equal(calls.length, 3);
  off();
  await timers.fire();
  assert.equal(calls.length, 3);
});

test("a kairosd without QChat shows the note and never asks again; a lost connection retries", async () => {
  const timers = new ManualTimers();
  const old = scripted({});
  const feed = new QChatFeed(old.call, { kind: "central" }, { timers });
  feed.subscribe(() => {});
  await settle();
  assert.equal(feed.getSnapshot().note, "This kairosd has no QChat. Update Kairos to use QChat.");
  assert.equal(feed.getSnapshot().unavailable, true);
  assert.equal(old.calls.length, 1);
  assert.equal(timers.pending.size, 0);

  const lost = scripted({ "qchat.get": [new Error("socket closed"), stateBody()] });
  const retry = new QChatFeed(lost.call, { kind: "central" }, { timers, now: () => 0 });
  const off = retry.subscribe(() => {});
  await settle();
  assert.match(retry.getSnapshot().note, /reconnects on its own/);
  await timers.fire();
  assert.equal(retry.getSnapshot().note, null, "the next answer clears it");
  assert.equal(retry.getSnapshot().state.revision, 100);
  off();
});

test("commands name the shown conversation; the central chat sends the shown project; a refusal shows above the composer", async () => {
  const sent = stateBody({ revision: 101 }, { responding: true, turn_provider: "claude", messages: [message("m1", "user", "Reorder KAI-3 first")], total: 1 });
  // Plain reads answer at once; the long poll (wait_ms) holds until the test ends.
  const { calls, call } = scripted({
    "qchat.get": [(body) => (body.wait_ms === undefined ? stateBody() : new Promise(() => {}))],
    "qchat.send": [sent, coded("E_BUSY")],
    "settings.update": [{ settings: {} }],
  });
  let n = 0;
  const feed = new QChatFeed(call, { kind: "central", projectId: "p1" }, { newId: () => `cmd-${++n}` });
  const off = feed.subscribe(() => {});
  await settle();
  assert.equal(await feed.send("  Reorder KAI-3 first  "), true);
  assert.deepEqual(calls.find((c) => c.type === "qchat.send").body, { command_id: "cmd-1", conversation: "tab:main", text: "Reorder KAI-3 first", project_id: "p1" });
  assert.equal(feed.getSnapshot().state.conversation.responding, true);
  assert.equal(await feed.send("again"), false);
  assert.equal(feed.getSnapshot().error, "QChat is still answering in this conversation. Wait, or press Stop.");
  feed.dismissError();
  assert.equal(feed.getSnapshot().error, null);
  assert.equal(await feed.send("   "), false);
  assert.equal(calls.filter((c) => c.type === "qchat.send").length, 2, "blank text is never sent");

  const reads = calls.filter((c) => c.type === "qchat.get").length;
  assert.equal(await feed.saveSettings({ "qchat.model": "claude-opus-5" }), true);
  assert.deepEqual(calls.find((c) => c.type === "settings.update").body.changes, { "qchat.model": "claude-opus-5" });
  assert.ok(calls.filter((c) => c.type === "qchat.get").every((c) => c.body.project_id === "p1"), "every read names the shown project (KAI-227)");
  assert.equal("project_id" in calls.find((c) => c.type === "settings.update").body, false);
  assert.equal(calls.filter((c) => c.type === "qchat.get").length, reads + 1, "a settings change re-reads, since it does not move the revision");
  off();

  const task = scripted({ "qchat.get": [stateBody({}, { conversation: "task:KAI-7" })], "qchat.send": [stateBody({ revision: 101 }, { conversation: "task:KAI-7" })] });
  const chat = new QChatFeed(task.call, { kind: "task", key: "KAI-7" }, { newId: () => "c" });
  assert.equal(await chat.send("Tighten the criteria"), true);
  assert.deepEqual(task.calls[0].body, { command_id: "c", conversation: "task:KAI-7", text: "Tighten the criteria" }, "a task chat names no project");
});

// ------------------------------------------------------------------ panel

const actions = { send: async () => true, stop: async () => true, clear: async () => true, createTab: async () => true, closeTab: async () => true, selectTab: async () => true, saveSettings: async () => true, showEarlier: async () => {}, dismissError() {}, dismissEscalation: async () => true };
const viewOf = (body, extra = {}) => { const v = adoptState(INITIAL_QCHAT, parseQChatState(body)); return { ...v, ...extra }; };
const render = (props) => renderToStaticMarkup(createElement(QChatPanelView, { actions, projectId: "p1", projectName: "Kairos", ...props }));

test("the central chat shows FQ's tabs, settings bar, scope, empty text, and composer", () => {
  const html = render({ view: viewOf(stateBody({ tabs: [tab("main", "Chat 1"), tab("t2", "Fix order", { responding: true })] })), target: { kind: "central" } });
  assert.match(html, /aria-selected="true"[^>]*>(?:<span[^>]*><\/span>)?<span class="qchat-tab-title">Chat 1</);
  assert.match(html, /title="Working: runs until finished"/);
  assert.match(html, /aria-label="Close Chat 1"/, "× shows with more than one tab");
  assert.match(html, /aria-label="New chat tab"/);
  assert.match(html, /aria-label="App assistant agent: Claude"/);
  // KAI-184: an unset model shows the concrete one it runs; there is no "Default" anywhere.
  assert.match(html, /aria-label="App assistant model: Sonnet 5"[^>]*title="The model the next message runs on"[^>]*><span class="qchat-menu-text">Sonnet 5</);
  assert.match(html, /aria-label="App assistant effort: low"[^>]*><span class="qchat-menu-text">low</);
  assert.doesNotMatch(html, /Default ·|Provider default/);
  assert.match(html, />Clear Chat</);
  assert.match(html, /All projects · Active: Kairos/);
  assert.match(html, new RegExp(QCHAT_EMPTY_CENTRAL));
  assert.match(html, /placeholder="Ask about Kairos, settings, tasks, or documents"/);
  assert.doesNotMatch(html, /qchat-modes/, "an older kairosd without the orchestrator tab shows no mode switch");
  assert.match(html, /aria-label="Send"/);
  const one = render({ view: viewOf(stateBody()), target: { kind: "central" } });
  assert.doesNotMatch(one, /aria-label="Close Chat 1"/, "the only tab has no ×");
});

test("messages show ASSISTANT or ORCHESTRATOR and YOU with a copy button, markdown, and a failed mark; a reply in progress offers Stop", () => {
  const body = stateBody({ provider: "codex" }, {
    conversation: "task:KAI-7", responding: true, turn_provider: "codex", total: 12, first_index: 10,
    messages: [message("m1", "user", "Plan **this**"), message("m2", "agent", "Could not run codex.", { failed: true })],
  });
  const html = render({ view: viewOf(body), target: { kind: "task", key: "KAI-7" } });
  assert.match(html, />YOU</);
  assert.match(html, />ORCHESTRATOR</);
  assert.doesNotMatch(html, /QCHAT</);
  assert.match(html, /<strong>this<\/strong>/);
  assert.equal(html.match(/aria-label="Copy message"/g).length, 2);
  assert.match(html, /class="qchat-msg agent failed"/);
  assert.match(html, /Codex is working\. It runs until finished; Stop ends it\./);
  assert.match(html, /aria-label="Stop"/);
  assert.match(html, /Show earlier \(10\)/);
  assert.match(html, /placeholder="Discuss this task or update its plan"/);
  assert.doesNotMatch(html, /qchat-tabs|All projects/, "a task chat has no tabs or scope");
  assert.match(html, /aria-label="Orchestrator model: GPT-6\.1 Terra"/, "a task chat runs the Orchestrator, on a concrete model (KAI-184)");
  assert.match(html, /class="qchat task orchestrator"/);
  const empty = render({ view: viewOf(stateBody({}, { conversation: "task:KAI-7" })), target: { kind: "task", key: "KAI-7" } });
  assert.match(empty, new RegExp(QCHAT_EMPTY_TASK));
});

test("a note, an error, and the confirmations use FQ's words", () => {
  const html = render({ view: { ...INITIAL_QCHAT, note: "This kairosd has no QChat. Update Kairos to use QChat.", unavailable: true }, target: { kind: "central" } });
  assert.match(html, /class="qchat-note bad"[^>]*>This kairosd has no QChat/);
  assert.doesNotMatch(html, /Loading QChat/);
  const failed = render({ view: viewOf(stateBody(), { error: "QChat is still answering in this conversation. Wait, or press Stop." }), target: { kind: "central" } });
  assert.match(failed, /role="alert">QChat is still answering.*Dismiss/);
  assert.equal(closeNeedsConfirmation({ has_user_message: false, responding: false }), false);
  assert.equal(closeNeedsConfirmation({ has_user_message: true, responding: false }), true);
  assert.equal(closeNeedsConfirmation({ has_user_message: false, responding: true }), true);
  assert.match(clearMessage("codex"), /next message starts a fresh Codex session/);
  assert.equal(scopeCaption(null), "All projects");
});

test("the menus offer the launch models, a saved model the list lacks, and only efforts kairosd accepts", () => {
  assert.equal(qchatModelLabel("claude", null), "Sonnet 5", "an unset model is the mode's concrete default");
  assert.equal(qchatModelLabel("codex", null), "GPT-6 Luna");
  assert.equal(qchatModelLabel("codex", null, "orchestrator"), "GPT-6.1 Terra");
  assert.equal(qchatModelLabel("copilot", null), "Auto");
  assert.ok(qchatModelChoices("claude", null).some((c) => c.model === "claude-sonnet-5"));
  assert.equal(qchatModelChoices("claude", "my-model").at(-1).model, "my-model");
  for (const effort of qchatEffortChoices("claude", null)) assert.ok(["low", "medium", "high", "xhigh", "max"].includes(effort));
  assert.equal(qchatEffortChoices("claude", null)[0], "low", "no blank CLI-default effort");
  assert.equal(qchatEffortFor("claude", null, "assistant", null), "low");
  assert.equal(qchatEffortFor("claude", "claude-opus-5-5", "orchestrator", "max"), "max");
  assert.equal(qchatEffortFor("codex", "gpt-6-luna", "orchestrator", "ultra"), "medium", "an effort the model lacks falls to the mode default");
  assert.equal(qchatEffortFor("copilot", "auto", "assistant", "high"), null, "Auto takes no effort");
});

test("the side panel has FQ's header and asks nothing until it mounts", () => {
  const bridge = new FakeBridge();
  const html = renderToStaticMarkup(createElement(QChatSidePanel, { bridge, projectId: "p1", projectName: "Kairos", onClose() {} }));
  assert.match(html, /Queue chat/);
  assert.match(html, /aria-label="Close Queue chat side panel"/);
  assert.doesNotMatch(html, /qchat-grip/, "nothing to drag to");
  const docked = renderToStaticMarkup(createElement(QChatSidePanel, { bridge, projectId: "p1", projectName: "Kairos", onClose() {}, dock: { onDrag() {}, onDock() {} } }));
  assert.match(docked, /class="qchat-side-head qchat-draggable"><span class="qchat-grip" title="Drag to dock QChat on the left"/);
  assert.match(html, /Loading QChat…/);
  assert.equal(bridge.calls.length, 0);
});

// ------------------------------------------------------------------ rail, settings, palette

async function loadedRail(extra) {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  return renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} }, selectedAgentId: null, ...extra }));
}

const onSide = (t, side) => { viewPrefs.update({ qchatSide: side }); t.after(() => viewPrefs.update({ qchatSide: "left" })); };
const dock = { onDrag() {}, onDock() {} };

test("the rail's tabs read Focus N | Completed | QChat, with no side-panel or collapse button", async () => {
  const html = await loadedRail({ qchatOpen: false, onQChatOpen() {} });
  assert.match(html, />Focus 1<.*>Completed<.*role="tab" aria-selected="false" class="" title="Queue chat: ask about order or request task changes">QChat</s);
  assert.doesNotMatch(html, /fq-qchat-side|fq-tab-collapse|Collapse queue|beside the task queue/);
  assert.doesNotMatch(await loadedRail({}), />QChat</, "no tab when nothing can open the chat");
});

test("KAI-231: on the left an open QChat covers the queue; on the right the queue stays and its tab is lit", async (t) => {
  const open = { qchatOpen: true, onQChatOpen() {}, qchatDock: dock };
  const left = await loadedRail(open);
  assert.match(left, /aria-label="Back to the task queue"/);
  assert.match(left, /class="qchat-grip" title="Drag to dock QChat on the right"/);
  assert.match(left, /Loading QChat…/);
  assert.doesNotMatch(left, /data-task-id|fq-qchat-side|Collapse queue/);
  onSide(t, "right");
  const right = await loadedRail(open);
  assert.match(right, /data-task-id=/);
  assert.match(right, /role="tab" aria-selected="true" class="on" title="Queue chat:[^"]*">QChat</);
  assert.doesNotMatch(right, /Loading QChat…|Back to the task queue/, "the chat itself is in the side panel");
});

test("KAI-231: qchatSide defaults to left, persists, and drops anything else", () => {
  assert.equal(parseViewPrefs(null).qchatSide, "left");
  assert.equal(parseViewPrefs('{"panesPerPage":4}').qchatSide, "left", "preferences saved before KAI-231");
  assert.equal(parseViewPrefs('{"qchatSide":"top"}').qchatSide, "left");
  const storage = new MemoryStore();
  const store = new ViewPrefsStore(storage);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ qchatSide: "right" });
  store.update({ qchatSide: "right" });
  assert.equal(calls, 1);
  assert.equal(new ViewPrefsStore(storage).current.qchatSide, "right");
});

test("KAI-231: dragging a QChat header past the middle docks it on the other side; Escape or a short move does not", (t) => {
  assert.deepEqual(qchatDockDrag("left", 900, 1000), { to: "right", over: true });
  assert.deepEqual(qchatDockDrag("left", 200, 1000), { to: "right", over: false });
  assert.deepEqual(qchatDockDrag("right", 200, 1000), { to: "left", over: true });

  const keys = new Set();
  const before = globalThis.window;
  globalThis.window = { innerWidth: 1000, addEventListener: (_type, fn) => keys.add(fn), removeEventListener: (_type, fn) => keys.delete(fn) };
  t.after(() => { if (before === undefined) delete globalThis.window; else globalThis.window = before; });
  const log = [];
  const { handlers } = createQChatDockDrag("left", () => ({ onDrag: (d) => log.push(d === null ? "end" : d.over ? "over" : "away"), onDock: (side) => log.push(side) }));
  const at = (clientX, onButton = false) => ({ button: 0, pointerId: 1, clientX, clientY: 10, target: { closest: () => (onButton ? {} : null) }, currentTarget: { setPointerCapture() {} } });
  const run = (...steps) => { log.length = 0; for (const [type, x, extra] of steps) handlers[type](at(x, extra)); return [...log]; };

  assert.deepEqual(run(["onPointerDown", 100], ["onPointerMove", 200], ["onPointerMove", 300], ["onPointerMove", 800], ["onPointerUp", 800], ["onLostPointerCapture", 800]), ["away", "over", "end", "right"]);
  assert.equal(keys.size, 0, "the Escape listener leaves with the drag");
  assert.deepEqual(run(["onPointerDown", 100], ["onPointerMove", 800], ["onPointerMove", 100], ["onPointerUp", 100]), ["over", "away", "end"], "dropped back on its own side");
  assert.deepEqual(run(["onPointerDown", 100], ["onPointerMove", 103], ["onPointerUp", 103]), [], "a click is no drag");
  assert.deepEqual(run(["onPointerDown", 100, true], ["onPointerMove", 800], ["onPointerUp", 800]), [], "a press on Back is no drag");
  run(["onPointerDown", 100], ["onPointerMove", 800]);
  for (const fn of keys) fn({ key: "Escape", preventDefault() {}, stopPropagation() {} });
  handlers.onPointerUp(at(800));
  assert.deepEqual(log, ["over", "end"], "Escape cancels");
});

test("KAI-231: the shell shows where a dragged QChat can land", () => {
  const shell = (qchatDrag) => renderToStaticMarkup(createElement(AppShell, { sidebar: "s", content: "c", qchatDrag }));
  assert.doesNotMatch(shell(null), /qchat-dock-zone/);
  assert.match(shell({ to: "right", over: false }), /class="qchat-dock-zone right"[^>]*><span>Drag here to dock QChat on the right</);
  assert.match(shell({ to: "left", over: true }), /class="qchat-dock-zone left over"[^>]*><span>Release to dock QChat on the left</);
});

test("KAI-231: the QChat position setting follows the preference", (t) => {
  const html = () => renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx: { settings: {}, disabled: false, change() {} } }));
  assert.match(html(), /aria-label="QChat position"><button[^>]*aria-checked="true"[^>]*>Left \(over queue\)<\/button><button[^>]*aria-checked="false"[^>]*>Right \(side panel\)</);
  onSide(t, "right");
  assert.match(html(), /aria-label="QChat position"><button[^>]*aria-checked="false"[^>]*>Left \(over queue\)<\/button><button[^>]*aria-checked="true"[^>]*>Right \(side panel\)</);
});

test("Settings › Harness › QChat App assistant: provider, model, effort, and auto-clear in FQ's words", () => {
  const ctx = (settings) => ({ settings, disabled: false, change() {} });
  const html = renderToStaticMarkup(createElement(QChatAgentSection, { ctx: ctx({ "qchat.provider": "claude", "qchat.model": null, "qchat.effort": null, "qchat.auto_clear_minutes": 120 }) }));
  assert.match(html, /<h3>QChat App assistant<\/h3>/);
  assert.match(html, /Answers in the App assistant&#x27;s tabs about Kairos/);
  assert.match(html, /aria-label="QChat agent model"[^>]*>(?:(?!<\/select>).)*<option value="claude-sonnet-5" selected="">Sonnet 5<\/option>/s);
  assert.doesNotMatch(html, /<option value="">|Default ·|Provider default/, "no blank Default choice (KAI-184)");
  assert.match(html, /aria-label="Auto-clear after"[^>]*value="2"/);
  assert.match(html, /aria-label="Auto-clear unit"[^>]*>(?:(?!<\/select>).)*<option value="hours" selected="">Hours/s);
  assert.match(html, /A QChat tab with no new message for 2 hours is cleared/);
  const never = renderToStaticMarkup(createElement(QChatAgentSection, { ctx: ctx({ "qchat.provider": "codex" }) }));
  assert.match(never, /QChat tabs keep their history until you clear them\./);
  assert.doesNotMatch(never, /Auto-clear after/);
  assert.match(never, /aria-label="QChat agent model"[^>]*>(?:(?!<\/select>).)*<option value="gpt-6-luna" selected="">GPT-6 Luna<\/option>/s, "Codex runs a concrete model, not its CLI default");
  assert.match(never, /aria-label="QChat agent effort"[^>]*>(?:(?!<\/select>).)*<option value="low" selected="">low<\/option>/s);
  assert.equal(autoClearCaption({ unit: "days", amount: 1 }).includes("1 day is cleared"), true);
});

test("the palette's Queue chat command names the way it goes", () => {
  const base = Object.fromEntries(["togglePalette", "setMode", "newTask", "toggleRail", "closePanel", "resetLayout", "toggleInspector"].map((n) => [n, () => {}]));
  let toggled = 0;
  const spec = appCommands({ ...base, toggleQChat: () => { toggled += 1; } }).find((s) => s.id === "qchat.toggle");
  assert.equal(commandTitle(spec, IDLE_CONTEXT), "Open Queue chat");
  assert.equal(commandTitle(spec, { ...IDLE_CONTEXT, qchatSideOpen: true }), "Close Queue chat");
  spec.run(IDLE_CONTEXT);
  assert.equal(toggled, 1);
  assert.equal(appCommands(base).some((s) => s.id === "qchat.toggle"), false);
});

// ------------------------------------------------------------------ KAI-154: the Orchestrator

const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
const orchestratorTab = (extra = {}) => tab("orchestrator", "Orchestrator", { mode: "orchestrator", title_is_automatic: false, ...extra });
const escalation = (id, extra = {}) => ({ escalation_id: id, task_key: "KAI-7", agent_id: AGENT, reason: "decision", text: "Pick the storage engine.", at: "2026-12-06T12:00:00.000Z", attention_id: "att-1", source: "orchestrator", ...extra });
function orchestratorBody(block = {}, conversation = {}) {
  return stateBody({
    mode: "orchestrator", model: null, tabs: [orchestratorTab({ responding: conversation.responding === true }), tab("main", "Chat 1", { mode: "assistant" })], active_tab_id: "orchestrator",
    modes: { orchestrator: { provider: "claude", model: null, effort: null }, assistant: { provider: "claude", model: null, effort: null } },
    orchestrator: { watch: true, quiet: true, color: "#30d158", escalations: [escalation("esc-1")], escalation_count: 1, watching: 3, pending: 1, paused: null, last_watch_at: null, ...block },
  }, { conversation: "tab:orchestrator", mode: "orchestrator", ...conversation });
}

test("the Orchestrator wears its own color and shows its switch, watch status, the reply's Needs-you lines with their actions, and the live turn with what it analyzes", () => {
  const body = orchestratorBody({}, {
    responding: true, turn_provider: "claude", turn_kind: "watch",
    analyzing: [{ task_key: "KAI-7", agent_id: AGENT, label: "Claude agent \"Builder\"", reason: "question" }],
    live: { headline: "Running kairos session list --task KAI-7", lines: [{ kind: "command", text: "$ kairos session list --task KAI-7" }, { kind: "output", text: "[]" }, { kind: "tool", text: "Read /S/tasks/KAI-7/plan.md" }] },
    messages: [message("w1", "watch", "1 agent stopped:\n- KAI-7 · Claude agent \"Builder\" asked a question"),
      message("a1", "agent", "KAI-6 · Fixer · answered from the plan", { needs_you: [{ task_key: "KAI-7", agent_id: AGENT, reason: "decision", text: "Pick the storage engine." }] })],
  });
  const opened = [];
  const html = render({ view: viewOf(body), target: { kind: "central" }, onOpenAgent: (id) => opened.push(id) });
  assert.match(html, /class="qchat central orchestrator"/);
  assert.match(html, /<style>[^<]*\.qchat\.orchestrator \{ --fq-accent: #30d158;/, "its color scopes the accent tokens to the panel");
  assert.match(html, /role="tablist" aria-label="QChat mode"/);
  assert.match(html, /aria-selected="true" class="qchat-mode orchestrator on"/);
  assert.match(html, /aria-label="1 need you">1</);
  assert.doesNotMatch(html, /class="qchat-tabs"/, "the Orchestrator is one conversation: no tab strip");
  assert.match(html, /aria-label="Watch agents" checked=""/);
  assert.match(html, /<span>Watch agents<\/span><\/label><span class="qchat-experimental">Experimental<\/span>/);
  assert.match(html, /Watching 3 tasks · 1 stopped agent queued/);
  // KAI-165: no card region above the transcript; the reply's own line carries Open agent and, while the escalation is open, Dismiss.
  assert.doesNotMatch(html, /qchat-needs-card|role="region"/);
  assert.match(html, /<ul class="qchat-needs-lines" aria-label="Needs you"><li class="qchat-needs-line decision open"><div class="qchat-needs-head"><span class="qchat-needs-tag">Needs you<\/span><span class="qchat-needs-caption">KAI-7 · Decision<\/span>.*>Open agent<\/button><button type="button" class="qchat-needs-dismiss" aria-label="Dismiss".*<div class="qchat-needs-text">Pick the storage engine\.<\/div>/s);
  const settled = render({ view: viewOf(orchestratorBody({ escalations: [] }, { messages: [message("a1", "agent", "done", { needs_you: [{ task_key: "KAI-7", agent_id: AGENT, reason: "decision", text: "Pick the storage engine." }] })] })), target: { kind: "central" }, onOpenAgent() {} });
  assert.match(settled, /class="qchat-needs-line decision"/, "a line whose escalation closed keeps its text");
  assert.doesNotMatch(settled, /aria-label="Dismiss"/, "and loses Dismiss");
  assert.match(settled, /Open agent/);
  assert.match(html, /aria-label="Orchestrator agent: Claude"/);
  assert.match(html, /aria-label="Orchestrator model: Opus 5\.5"[^>]*><span class="qchat-menu-text">Opus 5\.5</);
  assert.match(html, /aria-label="Orchestrator effort: medium"[^>]*><span class="qchat-menu-text">medium</);
  assert.match(html, />KAIROS WATCH</);
  assert.match(html, /class="qchat-needs-lines"/);
  assert.match(html, /class="qchat-live-headline">Running kairos session list --task KAI-7</);
  assert.match(html, /class="qchat-analyzing-chip"[^>]*>KAI-7 · Claude agent &quot;Builder&quot; · asked a question</);
  assert.match(html, /class="qchat-live-line command">\$ kairos session list --task KAI-7</);
  assert.match(html, /class="qchat-live-line tool">▸ Read \/S\/tasks\/KAI-7\/plan\.md</);
  assert.doesNotMatch(html, /class="qchat-progress"/, "the live view replaces the plain progress row");
  assert.match(html, /placeholder="Ask about all your projects"/);

  const quiet = render({ view: viewOf(orchestratorBody({ watch: false, escalations: [], watching: null, pending: 0 })), target: { kind: "central" } });
  assert.match(quiet, /Watch off: it answers your messages only\./);
  assert.match(quiet, new RegExp(QCHAT_EMPTY_ALL.slice(0, 40)));
  assert.doesNotMatch(quiet, /qchat-needs-line/);
});

test("KAI-227: the panel names the project its Orchestrator covers; All shows every project's Orchestrator", () => {
  const APP = "00000000-0000-7000-8000-000000000000";
  const projects = [{ project_id: APP, name: "All" }, { project_id: "p1", name: "Kairos" }, { project_id: "p2", name: "ECC" }];
  const props = { target: { kind: "central", projectId: "p1" }, projects, onSelectProject() {} };
  const rows = [{ project_id: "p2", responding: true, escalation_count: 2, last_activity_at: null }];
  const kairos = render({ ...props, view: viewOf(orchestratorBody({ projects: rows }, { conversation: "project:p1", messages: [
    message("u1", "user", "What is blocked?", { from: { project_id: null, name: "All" } }), message("a1", "agent", "Nothing."), message("u2", "user", "Thanks")] })) });
  assert.match(kairos, /Kairos only: its tasks, agents, and documents/);
  assert.match(kairos, />All projects<\/button>/);
  assert.match(kairos, />ALL ORCHESTRATOR</, "a request from All never reads as the user's");
  assert.match(kairos, />KAIROS ORCHESTRATOR</);
  assert.match(kairos, />YOU</);
  assert.doesNotMatch(kairos, /qchat-projects|ECC/, "nothing of another project");
  assert.match(render({ ...props, view: viewOf(orchestratorBody({}, { conversation: "project:p1" })) }), new RegExp(QCHAT_EMPTY_ORCHESTRATOR.slice(0, 45)));

  const all = render({ ...props, target: { kind: "central" }, projectId: null, projectName: null, view: viewOf(orchestratorBody({ projects: rows }, { messages: [message("w1", "watch", "The bot waits.", { from: { project_id: "p2", name: "ECC" } })] })) });
  assert.ok(all.includes(orchestratorCaption(null).replace("'", "&#x27;")));
  assert.match(all, /aria-label="Project Orchestrators"><button type="button" class="qchat-project" title="Open the Kairos Orchestrator"><span class="qchat-project-name">Kairos<\/span><\/button><button[^>]*title="Open the ECC Orchestrator"><span class="qchat-project-name">ECC<\/span><span class="qchat-spinner" aria-label="Working"><\/span><span class="qchat-mode-badge" aria-label="2 need you">2</);
  assert.match(all, />ECC ORCHESTRATOR</);

  // A kairosd from before KAI-227 still answers with its one chat: the panel says All, not Kairos.
  const older = render({ ...props, view: viewOf(orchestratorBody()) });
  assert.doesNotMatch(older, /Kairos only/);
  assert.match(older, /All projects, through/);
});

test("KAI-227: each project has its own feed, so switching projects never shows another's chat", async () => {
  const { calls, call } = scripted({ "qchat.get": [(body) => (body.wait_ms === undefined ? orchestratorBody({}, { conversation: body.project_id === undefined ? "tab:orchestrator" : `project:${body.project_id}` }) : new Promise(() => {}))] });
  const bridge = { ksp: { call } };
  const feed = (projectId) => qchatFeedFor(bridge, { kind: "central", projectId });
  assert.equal(feed("p1"), feed("p1"));
  assert.notEqual(feed("p1"), feed("p2"));
  assert.equal(feed(null), qchatFeedFor(bridge, { kind: "central" }));
  const offs = [feed("p1"), feed("p2"), feed(null)].map((f) => f.subscribe(() => {}));
  await settle();
  assert.deepEqual([feed("p1"), feed("p2"), feed(null)].map((f) => f.conversation), ["project:p1", "project:p2", "tab:orchestrator"]);
  assert.equal("project_id" in calls.filter((c) => c.body.wait_ms === undefined)[2].body, false);
  for (const off of offs) off();
});

test("the App assistant shows only its own tabs under the mode switch; a task chat shows no card region either", () => {
  const body = orchestratorBody({}, {});
  const assistant = { ...body, mode: "assistant", active_tab_id: "main", conversation: { ...body.conversation, conversation: "tab:main", mode: "assistant" } };
  const html = render({ view: viewOf(assistant), target: { kind: "central" } });
  assert.match(html, /class="qchat central assistant"/);
  assert.match(html, /aria-selected="true" class="qchat-mode assistant on"/);
  assert.match(html, /class="qchat-tabs"/);
  assert.doesNotMatch(html, /class="qchat-tab-title">Orchestrator</, "the orchestrator tab is the mode, not a tab");
  assert.doesNotMatch(html, /qchat-needs-line|Watch agents|<style>/);
  const task = orchestratorBody({ escalations: [escalation("esc-1"), escalation("esc-2", { task_key: "KAI-9", text: "Other task." })] }, { conversation: "task:KAI-9" });
  const taskHtml = render({ view: viewOf(task), target: { kind: "task", key: "KAI-9" } });
  assert.doesNotMatch(taskHtml, /Other task\.|Pick the storage engine/, "KAI-165: open escalations show only inside the replies that raised them");
  assert.match(taskHtml, /class="qchat task orchestrator"/);
});

test("an older kairosd's state still parses: no orchestrator block, modes from the tab", () => {
  const old = parseQChatState(stateBody());
  assert.equal(old.mode, "assistant");
  assert.equal(old.orchestrator, null);
  assert.equal(old.tabs[0].mode, "assistant");
  assert.deepEqual(old.modes.orchestrator, { provider: "claude", model: "claude-opus-5-5", effort: "medium" });
  const task = parseQChatState(stateBody({}, { conversation: "task:KAI-7" }));
  assert.equal(task.mode, "orchestrator");
  const now = parseQChatState(orchestratorBody({ color: "not a color", escalations: [escalation("e"), { text: 1 }] }, { live: { headline: null, lines: [{ kind: "bogus", text: "x" }, { kind: "text", text: "ok" }] }, responding: true }));
  assert.equal(now.orchestrator.color, "#bf5af2");
  assert.equal(now.orchestrator.escalations.length, 1);
  assert.deepEqual(now.conversation.live.lines, [{ kind: "text", text: "ok" }]);
  assert.equal(now.conversation.turn_kind, "user");
  assert.deepEqual(qchatSettingKeys("orchestrator"), { provider: "qchat.orchestrator.provider", model: "qchat.orchestrator.model", effort: "qchat.orchestrator.effort" });
  assert.equal(qchatModelLabel("claude", null, "orchestrator"), "Opus 5.5");
  assert.equal(qchatEffortFor("claude", null, "orchestrator", null), "medium");
  assert.equal(needsYouCaption({ task_key: null, reason: "failure" }), "Failure");
  assert.equal(analyzingText({ task_key: "KAI-1", label: "Codex agent", reason: "provider_error" }), "KAI-1 · Codex agent · stopped on a provider error");
  assert.equal(watchStatus({ watch: true, paused: "8 watch turns ran in the last hour", watching: 2, pending: 0 }), "8 watch turns ran in the last hour");
  assert.match(orchestratorCss("#30d158"), /@media \(prefers-color-scheme: light\) \{ :root:not\(\[data-theme="dark"\]\) \.qchat\.orchestrator \{ --fq-accent: #30d158;/);
});

test("the feed dismisses a card with qchat.clear and its settings save wakes the banner notifier", async () => {
  const k = scripted({ "qchat.get": [orchestratorBody()], "qchat.clear": [orchestratorBody({ escalations: [] })], "settings.update": [{ settings: {}, malformed: false }] });
  const feed = new QChatFeed(k.call, { kind: "central" }, { timers: new ManualTimers(), newId: () => "cmd-1" });
  await feed.refresh();
  assert.equal(await feed.dismissEscalation("esc-1"), true);
  assert.deepEqual(k.calls.find((c) => c.type === "qchat.clear").body, { command_id: "cmd-1", conversation: "tab:orchestrator", escalation_id: "esc-1" });
  assert.equal(feed.getSnapshot().state.orchestrator.escalations.length, 0);
  let woke = 0;
  const off = onOrchestratorSettings(() => { woke += 1; });
  await feed.saveSettings({ "qchat.orchestrator.watch": true });
  off();
  assert.equal(woke, 1);
});

test("Settings › Harness › QChat Orchestrator: its model, permissions (bypass by default), Watch agents, Quiet, and color", () => {
  const changes = [];
  const ctx = { settings: { "qchat.orchestrator.provider": "claude", "qchat.orchestrator.model": null, "qchat.orchestrator.watch": true, "qchat.orchestrator.color": "#30d158" }, disabled: false, change: (patch) => changes.push(patch) };
  const html = renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx }));
  assert.match(html, /<h3>QChat Orchestrator<\/h3>/);
  // KAI-165: the permission row, in the provider's own modes, bypass unless set.
  assert.match(html, /aria-label="Orchestrator permissions"[^>]*>(?:(?!<\/select>).)*<option value="bypass" selected="">Dangerously skip permissions \(default\)<\/option>/s);
  assert.match(html, /Full access by default/);
  assert.equal(orchestratorPermission({ "qchat.orchestrator.permission": "auto" }, "claude"), "auto");
  assert.equal(orchestratorPermission({ "qchat.orchestrator.permission": "acceptEdits" }, "codex"), "bypass", "a mode the provider lacks reads as the default");
  assert.equal(orchestratorPermission({}, "codex"), "bypass");
  const codex = renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx: { ...ctx, settings: { "qchat.orchestrator.provider": "codex", "qchat.orchestrator.permission": "ask" } } }));
  assert.match(codex, /<option value="ask" selected="">Ask when needed \(sandboxed\)<\/option>/);
  assert.match(html, /aria-label="Orchestrator agent model"[^>]*>(?:(?!<\/select>).)*<option value="claude-opus-5-5" selected="">Opus 5\.5<\/option>/s);
  assert.match(html, /aria-label="Orchestrator agent effort"[^>]*>(?:(?!<\/select>).)*<option value="medium" selected="">medium<\/option>/s);
  assert.match(html, /aria-label="Watch agents" checked=""/);
  assert.match(html, /aria-label="Quiet while it watches" checked=""/, "Quiet defaults on");
  assert.match(html, /<span>Watch agents<\/span><span class="settings-badge">Experimental<\/span>/);
  assert.match(html, /aria-checked="true" aria-label="Green"/);
  assert.match(html, /Orchestrator needs you/);
  assert.match(html, /Provider order/);
  // KAI-301: Antigravity and Kimi are selectable in QChat Orchestrator settings.
  assert.match(html, />Antigravity</);
  assert.match(html, />Kimi</);
  const agy = renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx: { ...ctx, settings: { "qchat.orchestrator.provider": "antigravity" } } }));
  assert.match(agy, /<option value="gemini-4-neon" selected="">Gemini 4 Neon<\/option>/);
  assert.match(agy, /<option value="bypass" selected="">Skip permissions \(default\)<\/option>/);
  const kimi = renderToStaticMarkup(createElement(QChatOrchestratorSection, { ctx: { ...ctx, settings: { "qchat.orchestrator.provider": "kimi" } } }));
  assert.match(kimi, /<option value="kimi-code\/k3\.1-pro" selected="">K3\.1 Pro<\/option>/);
  assert.match(kimi, /Kimi CLI does not accept separate permission flags with --prompt/);
});

test("the banner notifier polls only while Watch agents and This Mac are on, and announces only new escalations", async () => {
  assert.equal(orchestratorBannersOn({}), false, "watch is off by default");
  assert.equal(orchestratorBannersOn({ "qchat.orchestrator.watch": true }), true);
  assert.equal(orchestratorBannersOn({ "qchat.orchestrator.watch": true, "notify.orchestrator.os": false }), false);

  const banners = [];
  const calls = [];
  let settings = { "qchat.orchestrator.watch": false };
  let notifier;
  const states = [orchestratorBody({ escalations: [escalation("esc-1")] }), { ...orchestratorBody({ escalations: [escalation("esc-2", { text: "Approve the push." }), escalation("esc-1")] }), revision: 101 }];
  const bridge = {
    notifications: { show: async (banner) => { banners.push(banner); }, onClick: () => () => {} },
    ksp: {
      call: async (type, body) => {
        calls.push({ type, body });
        if (type === "settings.get") return { settings, malformed: false };
        if (type === "qchat.get") {
          const next = states.shift();
          if (next === undefined) { notifier.stop(); return { ...orchestratorBody({ escalations: [] }), revision: 102 }; }
          return next;
        }
        throw new Error(`unexpected ${type}`);
      },
    },
  };
  notifier = new OrchestratorNotifier({ bridge, sleep: async () => {} });
  await notifier.check();
  assert.equal(notifier.running, false);
  assert.deepEqual(calls.map((c) => c.type), ["settings.get"], "watch off: one settings read, no poll");
  settings = { "qchat.orchestrator.watch": true };
  await notifier.check();
  for (let i = 0; i < 20 && notifier.running; i += 1) await settle();
  assert.deepEqual(calls.filter((c) => c.type === "qchat.get").map((c) => c.body.summary), [true, true, true]);
  assert.deepEqual(calls.filter((c) => c.type === "qchat.get")[1].body, { summary: true, revision: 100, wait_ms: QCHAT_WAIT_MS });
  assert.equal(banners.length, 1, "the escalation open at start is not announced again");
  assert.deepEqual(banners[0], { title: "Orchestrator needs you · KAI-7", body: "Decision: Approve the push.", attention_id: "esc-2", agent_id: AGENT, task_id: null });
});

// ------------------------------------------------------------------ KAI-165: what the Orchestrator looks at

test("KAI-165: orchestrator.looking parses (lowercased ids, uppercased keys), and the looking store follows the feeds that poll", async () => {
  resetLooking();
  const looking = { ids: ["0193A6F0-7C1E-7D2A-9B3C-4D5E6F708194", 7, ""], keys: ["kai-7"] };
  const state = parseQChatState(orchestratorBody({ looking }));
  assert.deepEqual(state.orchestrator.looking, { ids: ["0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194"], keys: ["KAI-7"] });
  assert.equal(parseQChatState(orchestratorBody({ looking: null })).orchestrator.looking, null);
  assert.equal(parseQChatState(orchestratorBody({ looking: { ids: [], keys: [] } })).orchestrator.looking, null, "an empty look is no look");
  assert.equal(parseQChatState(orchestratorBody({})).orchestrator.looking, null, "a kairosd before KAI-165");

  // Nothing polls: a published state is ignored, so no highlight can outlive its source.
  publishLooking(state);
  assert.equal(getLooking(), null);
  let changes = 0;
  const off = subscribeLooking(() => { changes += 1; });
  // Each long poll answers only when the test says so, one state at a time.
  const answers = [orchestratorBody({ looking }), { ...orchestratorBody({ looking: { ids: [], keys: ["KAI-9"] } }), revision: 101 }, { ...orchestratorBody({ looking: null }), revision: 102 }];
  const waiting = [];
  const feed = new QChatFeed(() => new Promise((resolve) => waiting.push(resolve)), { kind: "central" }, { timers: new ManualTimers() });
  const answer = async () => { waiting.shift()(answers.shift()); await settle(); };
  const unsubscribe = feed.subscribe(() => {});
  await answer();
  assert.deepEqual({ color: getLooking().color, ids: [...getLooking().ids], keys: [...getLooking().keys] }, { color: "#30d158", ids: ["0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194"], keys: ["KAI-7"] });
  assert.equal(changes, 1);
  await answer();
  assert.deepEqual([...getLooking().keys], ["KAI-9"], "the next poll moves it");
  publishLooking({ ...state, revision: 50 });
  assert.deepEqual([...getLooking().keys], ["KAI-9"], "an older state cannot move it back");
  await answer();
  assert.equal(getLooking(), null, "the turn ended: no look");
  assert.equal(changes, 3);
  unsubscribe();
  // Two sources: the store empties only when the last one stops.
  const end = lookingSource();
  const end2 = lookingSource();
  publishLooking({ ...state, revision: 200 });
  assert.equal([...getLooking().keys][0], "KAI-7");
  end();
  assert.ok(getLooking() !== null);
  end2();
  assert.equal(getLooking(), null, "no source left: the highlight goes");
  off();
  resetLooking();
});

test("KAI-165: a Supervise tile is looked at by its agent, its live session, or its task", () => {
  const AGENT_B = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195";
  const a = agentView({ agent_id: AGENT, task_id: "t1", runtime: { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708200", runtime_epoch: 1 } });
  const b = agentView({ agent_id: AGENT_B, task_id: "t1", runtime: null });
  const task = { task_id: "t1", key: "KAI-7", title: "Port", agents: [a, b] };
  const other = { task_id: "t2", key: "KAI-9", title: "Other", agents: [agentView({ agent_id: "c-1", task_id: "t2" })] };
  const refs = (ids, keys) => ({ ids: new Set(ids), keys: new Set(keys) });
  assert.equal(lookedAt({ task, agent: a }, "agents", null), false);
  assert.equal(lookedAt({ task, agent: a }, "agents", refs([], [])), false);
  assert.equal(lookedAt({ task, agent: a }, "agents", refs([AGENT], [])), true, "by agent id");
  assert.equal(lookedAt({ task, agent: b }, "agents", refs([AGENT], [])), false, "its sibling is not");
  assert.equal(lookedAt({ task, agent: a }, "agents", refs(["0193a6f0-7c1e-7d2a-9b3c-4d5e6f708200"], [])), true, "by the session the turn resumed");
  assert.equal(lookedAt({ task, agent: b }, "tasks", refs([AGENT], [])), true, "at the tasks level the task's tile lights for any of its agents, whichever leads");
  assert.equal(lookedAt({ task: other, agent: other.agents[0] }, "tasks", refs([AGENT], [])), false, "another task's tile does not");
  assert.equal(lookedAt({ task, agent: a }, "agents", refs([], ["KAI-7"])), true, "a task-wide look lights every agent of the task");
  assert.equal(lookedAt({ task, agent: b }, "agents", refs([], ["KAI-7"])), true);
  assert.equal(lookedAt({ task, agent: b }, "agents", refs([AGENT], ["KAI-7"])), false, "but a named agent narrows it to that agent");
  assert.equal(lookedAt({ task: other, agent: other.agents[0] }, "tasks", refs([], ["KAI-7"])), false);
  assert.equal(lookedAt({ task: { ...task, key: null }, agent: a }, "agents", refs([], ["KAI-7"])), false, "no key, no task match");
});
