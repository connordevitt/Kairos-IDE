// KAI-091 lane 10: the palette's markup, the agent labels on rows, panel tabs, and palette
// panel entries (renderToStaticMarkup with the fake bridge, as the other renderer suites).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Palette } from "../dist/renderer/commands/Palette.js";
import { createCommandHub, panelEntries } from "../dist/renderer/commands/CommandHost.js";
import { namedAgentTitle, paletteItems } from "../dist/renderer/commands/palette-model.js";
import { AgentRow, agentDescription, agentTitle } from "../dist/renderer/queue/AgentRow.js";
import { agentTitle as panelAgentTitle } from "../dist/renderer/workbench/PanelViews.js";
import { coordinatorLine } from "../dist/renderer/App.js";
import { FakeBridge, agentView } from "./fake-bridge.mjs";

const AGENT = "0193a6f0-aaaa-7d2a-9b3c-4d5e6f708194";
const named = agentView({ agent_id: AGENT, title: "Review diff", description: "Builds the Review mode diff.", revision: 2 });
const unnamed = agentView({ agent_id: "0193a6f0-bbbb-7d2a-9b3c-4d5e6f708195" });

test("an agent row shows its title and description; an unnamed one shows '<CLI> agent' (KAI-104), never its short ID, and no description line", () => {
  const html = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent: named, selected: false, onOpen() {} }));
  assert.match(html, /<span class="agent-title"[^>]*>Review diff<\/span>/);
  assert.match(html, /<div class="fq-agent-desc" title="Builds the Review mode diff.">Builds the Review mode diff.<\/div>/);
  const plain = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent: unnamed, selected: false, onOpen() {} }));
  assert.match(plain, /<span class="agent-title"[^>]*>Codex agent<\/span>/);
  assert.doesNotMatch(plain, />0193a6f0</);
  assert.doesNotMatch(plain, /fq-agent-desc/);
  assert.equal(agentTitle({ ...named, title: " " }), "Codex agent", "a blank title falls back");
  assert.equal(agentDescription({ ...named, description: null }), null);
});

test("an agent panel tab prefers the agent's title, else task title and provider", () => {
  const model = { current: { tasks: [{ title: "IDE MVP", agents: [named, unnamed] }] } };
  // AgentPanel sets namedAgentTitle(...) ?? agentTitle(...) as the tab title.
  const tab = (id) => namedAgentTitle(model.current, id) ?? panelAgentTitle(model, id);
  assert.equal(tab(AGENT), "Review diff");
  assert.equal(tab(unnamed.agent_id), "IDE MVP · codex");
  assert.equal(tab("missing"), null);
  assert.equal(namedAgentTitle({ tasks: [{ agents: [{ ...named, title: "  " }] }] }, AGENT), null, "a blank title falls back");
});

test("palette panel entries name agent panels by agent label and others by their default title", () => {
  const controller = { openPanels: () => [
    { id: `agent:${AGENT}`, kind: "agent", params: { kind: "agent", agentId: AGENT } },
    { id: "agent:gone", kind: "agent", params: { kind: "agent", agentId: "0193a6f0-cccc-7d2a-9b3c-4d5e6f708196" } },
    { id: "document:task:t1:plan.md", kind: "document", params: { kind: "document", root: { kind: "task", task_id: "t1" }, path: "plan.md" } },
  ] };
  assert.deepEqual(panelEntries(controller, { tasks: [{ task_id: "t1", title: "IDE MVP", agents: [named] }] }), [
    { id: `agent:${AGENT}`, kind: "agent", title: "Review diff", detail: "Terminal" },
    { id: "agent:gone", kind: "agent", title: "Agent 0193a6f0", detail: "Terminal" },
    { id: "document:task:t1:plan.md", kind: "document", title: "plan.md", detail: "Document in IDE MVP" },
  ]);
});

test("the palette renders a labeled combobox, grouped rows, the first enabled row selected, and shortcuts", () => {
  const items = paletteItems({
    commands: [
      { id: "task.new", title: "New task", group: "Task", shortcut: "⇧⌘N", enabled: false, run() {} },
      { id: "mode.review", title: "Review mode", group: "Layout", shortcut: "⌘2", enabled: true, run() {} },
    ],
    tasks: [{ task_id: "t1", key: "KAI-091", title: "IDE MVP", status: "qa", agents: [named] }],
    panels: [], activePanelId: null, openPlan() {}, openAgent() {}, focusPanel() {},
  });
  const html = renderToStaticMarkup(createElement(Palette, { items, onRun() {}, onClose() {} }));
  assert.match(html, /role="dialog" aria-modal="true" aria-label="Command palette"/);
  assert.match(html, /class="cmd-palette"/);
  assert.match(html, /role="combobox"[^>]*aria-activedescendant="cmd-item-0"/);
  assert.match(html, /<li class="cmd-group" role="presentation">Commands<\/li>/);
  assert.match(html, /<li class="cmd-group" role="presentation">Agents<\/li>/);
  assert.match(html, /<li class="cmd-group" role="presentation">Tasks<\/li>/);
  // Enabled commands list first; the selected row is the first enabled one.
  assert.match(html, /id="cmd-item-0" data-index="0" data-item-id="command:mode.review" role="option" aria-selected="true"/);
  assert.match(html, /data-item-id="command:task.new" role="option" aria-selected="false" aria-disabled="true"[^>]*class="cmd-item cmd-command disabled"/);
  assert.match(html, /<kbd class="cmd-kbd">⌘2<\/kbd>/);
  assert.match(html, /Builds the Review mode diff\./);
  assert.match(html, /KAI-091: open plan/);
});

test("a query highlights matched title characters and labels each row's kind", () => {
  const items = paletteItems({ commands: [{ id: "mode.review", title: "Review mode", enabled: true, run() {} }], tasks: [], panels: [], activePanelId: null, openPlan() {}, openAgent() {}, focusPanel() {} });
  const html = renderToStaticMarkup(createElement(Palette, { items, onRun() {}, onClose() {}, initialQuery: "rm" }));
  assert.match(html, /<mark>R<\/mark><span>eview <\/span><mark>m<\/mark><span>ode<\/span>/);
  assert.match(html, /<span class="cmd-item-kind">Commands<\/span>/);
  assert.doesNotMatch(html, /cmd-group/, "groups give way to ranking while searching");
  const none = renderToStaticMarkup(createElement(Palette, { items, onRun() {}, onClose() {}, initialQuery: "zzz" }));
  assert.match(none, /<li class="cmd-empty">No matches<\/li>/);
  assert.doesNotMatch(none, /aria-activedescendant/);
});

test("coordinatorLine keeps its text after moving to the shared display joiner", () => {
  const state = { phase: "ready", tasks: [{}, {}], subscriptionActive: true, stale: false, error: null };
  assert.equal(coordinatorLine(state), "Coordinator ready · 2 open tasks · live");
  assert.equal(coordinatorLine({ ...state, tasks: [{}], subscriptionActive: false, stale: true }), "Coordinator ready · 1 open task · polling after changes · stale");
});

test("the command hub: reserved keys run and stop, every other key passes untouched, and the palette snapshots its rows", () => {
  const calls = [];
  let palette = null;
  let sheet = false;
  const controller = {
    current: { activePanelId: "document:task:t1:plan.md" },
    openPanels: () => [{ id: "document:task:t1:plan.md", kind: "document", params: { kind: "document", root: { kind: "task", task_id: "t1" }, path: "plan.md" } }],
    closePanel: (id) => calls.push(["closePanel", id]), resetLayout: () => calls.push(["resetLayout"]), focusPanel: (id) => calls.push(["focusPanel", id]),
  };
  const intents = { openAgent: (id) => calls.push(["openAgent", id]), openDocument: (root, path, title) => calls.push(["openDocument", root, path, title]), openFiles() {}, setMode: (m) => calls.push(["setMode", m]) };
  const hub = createCommandHub({ controller, intents, platform: "mac", setPalette: (p) => { palette = p; }, setNewTask: (open) => { sheet = open; } });
  hub.update({ listState: { selectedProjectId: "p1", tasks: [{ task_id: "t1", key: "KAI-091", title: "IDE MVP", status: "qa", agents: [named] }] }, toggleRail: () => calls.push(["toggleRail"]), toggleInspector() {} });
  const press = (key, mods = {}) => {
    const event = { key, code: /^[0-9]$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, repeat: false, ...mods, stopped: false, prevented: false };
    event.preventDefault = () => { event.prevented = true; }; event.stopPropagation = () => { event.stopped = true; };
    hub.onKeyDown(event);
    return event;
  };
  for (const [key, mods] of [["a"], ["c", { ctrlKey: true }], ["w", { ctrlKey: true }], ["Enter"], ["v", { metaKey: true }], ["4", { metaKey: true }]]) {
    const e = press(key, mods);
    assert.equal(e.prevented || e.stopped, false, `${key} passes through`);
  }
  assert.deepEqual(calls, []);
  const two = press("2", { metaKey: true });
  assert.equal(two.prevented && two.stopped, true);
  press("b", { metaKey: true });
  press("w", { metaKey: true });
  assert.deepEqual(calls, [["setMode", "review"], ["toggleRail"], ["closePanel", "document:task:t1:plan.md"]]);
  // Review fix: Cmd+W is always swallowed (Tauri's macOS menu binds it to Close Window), and
  // closes nothing when disabled: no active panel, or the palette or a sheet is open.
  calls.length = 0;
  controller.current.activePanelId = null;
  const noPanel = press("w", { metaKey: true });
  assert.equal(noPanel.prevented && noPanel.stopped, true, "swallowed with no active panel");
  assert.deepEqual(calls, []);
  controller.current.activePanelId = "document:task:t1:plan.md";
  // A disabled non-Cmd+W shortcut still passes through.
  hub.update({ listState: { selectedProjectId: null, tasks: [] }, toggleRail() {}, toggleInspector() {} });
  assert.equal(press("n", { metaKey: true, shiftKey: true }).prevented, false, "New Task with no project passes");
  hub.update({ listState: { selectedProjectId: "p1", tasks: [{ task_id: "t1", key: "KAI-091", title: "IDE MVP", status: "qa", agents: [named] }] }, toggleRail: () => calls.push(["toggleRail"]), toggleInspector() {} });
  // A key someone already claimed is left alone, and IME keys are never shortcuts.
  assert.equal(press("b", { metaKey: true, defaultPrevented: true }).stopped, false);
  assert.equal(press("b", { metaKey: true, keyCode: 229 }).stopped, false);
  assert.deepEqual(calls, []);
  press("n", { metaKey: true, shiftKey: true });
  assert.equal(sheet, true);
  hub.closeNewTask();
  assert.equal(sheet, false);

  press("k", { metaKey: true });
  assert.notEqual(palette, null);
  assert.deepEqual(palette.items.map((i) => i.id), ["command:mode.supervise", "command:mode.review", "command:mode.prototype", "command:task.new", "command:rail.toggle", "command:panel.close", "command:layout.reset", "command:inspector.toggle", "command:process.open", "command:taskmap.tree", "command:taskmap.board", "command:taskmap.grid", "command:taskmap.devices", "command:schedule.toggle", "command:qchat.toggle", "command:settings.open", `agent:${AGENT}`, "task:t1"]);
  assert.equal(palette.items.find((i) => i.id === "command:mode.review").shortcut, "⌘2");
  // While open, other reserved keys wait (Cmd+W is swallowed and closes nothing); Cmd+K closes.
  calls.length = 0;
  assert.equal(press("1", { metaKey: true }).prevented, false);
  assert.equal(press("w", { metaKey: true }).prevented, true);
  assert.deepEqual(calls, [], "Cmd+W with the palette open closes no panel");
  press("k", { metaKey: true });
  assert.equal(palette, null);
  press("k", { metaKey: true });
  hub.runItem(palette.items.find((i) => i.id === "task:t1"));
  assert.equal(palette, null, "a pick closes the palette first");
  assert.deepEqual(calls, [["openDocument", { kind: "task", task_id: "t1" }, "plan.md", "KAI-091 plan"]]);
});
