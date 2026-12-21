// KAI-129: Focus Queue's capacity panel in Kairos. The per-device toggle (off by default), the
// shared feed (capacity.get every two seconds while a panel shows, usage.query for the 5-hour
// tokens, nothing once the last panel goes), the panel's FQ wording, and where it renders.
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CapacityFeed, currentTip, parseCapacity, tokensFromUsage } from "../dist/renderer/capacity/model.js";
import { CapacityPanelView } from "../dist/renderer/capacity/CapacityPanel.js";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { NewTaskSheet } from "../dist/renderer/queue/Sheets.js";
import { VIEW_PREFS_KEY, ViewPrefsStore, viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { MemoryStore, settle } from "./workbench-fakes.mjs";

const BODY = {
  sampled_at: "2026-12-04T12:00:00.000Z", cpu_used_fraction: 0.93, cpu_core_count: 12, memory_used_fraction: 0.5,
  memory_used_bytes: 12_000_000_000, memory_total_bytes: 24_000_000_000, swap_used_bytes: 0, live_agent_count: 2, trend: "rising",
};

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

test("the toggle is per device, off by default, and persists", () => {
  const storage = new MemoryStore();
  const store = new ViewPrefsStore(storage);
  assert.equal(store.current.capacityPanel, false);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ capacityPanel: true });
  store.update({ capacityPanel: true });
  assert.equal(calls, 1, "a repeat is no change");
  assert.equal(new ViewPrefsStore(storage).current.capacityPanel, true);
  assert.equal(JSON.parse(storage.getItem(VIEW_PREFS_KEY)).capacityPanel, true);
  assert.equal(new ViewPrefsStore(new MemoryStore({ [VIEW_PREFS_KEY]: '{"capacityPanel":"yes"}' })).current.capacityPanel, false);
});

test("a capacity.get body becomes FQ's snapshot; tokens count reported totals, else the estimate", () => {
  const read = parseCapacity(BODY, 1234);
  assert.equal(read.trend, "rising");
  assert.deepEqual(read.snapshot, { cpuUsedFraction: 0.93, cpuCoreCount: 12, memoryUsedFraction: 0.5, memoryUsedBytes: 12e9, memoryTotalBytes: 24e9, swapUsedBytes: 0, liveAgentCount: 2, tokensLast5Hours: 1234 });
  assert.equal(parseCapacity({ ...BODY, cpu_used_fraction: undefined }, 0), null);
  assert.equal(parseCapacity({ ...BODY, trend: "sideways" }, 0).trend, "steady");
  assert.equal(tokensFromUsage([{ reported_total_tokens: 900, estimated_input_tokens: 5 }, { reported_total_tokens: null, estimated_input_tokens: 100 }]), 1000);
});

test("the feed samples every two seconds while a panel shows, loads tokens at once, and stops with the last panel", async () => {
  const timers = new ManualTimers();
  const calls = [];
  const feed = new CapacityFeed(async (type, body) => {
    calls.push({ type, body });
    if (type === "usage.query") return { rows: [{ key: { provider: "codex" }, estimated_input_tokens: 10, reported_total_tokens: 2_500_000, runs: 1, estimated_only_runs: 0 }], data_quality: [] };
    return BODY;
  }, { now: () => 18_000_000, timers });
  assert.equal(calls.length, 0, "nothing until a panel subscribes");
  const offA = feed.subscribe(() => {});
  const offB = feed.subscribe(() => {});
  await settle();
  assert.deepEqual(calls.map((c) => c.type).sort(), ["capacity.get", "usage.query"], "two panels share one sample");
  assert.deepEqual(calls.find((c) => c.type === "usage.query").body, { group_by: ["provider"], from: 0, to: 18_000_000 });
  assert.equal(feed.getSnapshot().advice.readiness, "strained");
  assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [2_000]);
  await timers.fire();
  assert.equal(feed.getSnapshot().snapshot.tokensLast5Hours, 2_500_000);
  assert.equal(feed.getSnapshot().tipIndex, 2, "the tip advances every sample");
  assert.equal(calls.filter((c) => c.type === "usage.query").length, 1, "tokens reload about once a minute, not every sample");
  offA();
  assert.equal(feed.running, true);
  offB();
  assert.equal(feed.running, false);
  assert.equal(timers.pending.size, 0, "no request after the last panel goes");
});

test("an older kairosd shows a note and stops; a lost connection keeps retrying", async () => {
  const timers = new ManualTimers();
  const old = new CapacityFeed(async (type) => { throw Object.assign(new Error(`${type}: unknown`), { code: "E_UNKNOWN_TYPE" }); }, { timers });
  old.subscribe(() => {});
  await settle();
  assert.match(old.getSnapshot().note, /cannot read machine load/);
  assert.equal(timers.pending.size, 0);
  const down = new CapacityFeed(async () => { throw Object.assign(new Error("down"), { code: "E_DAEMON_UNAVAILABLE" }); }, { timers });
  down.subscribe(() => {});
  await settle();
  assert.match(down.getSnapshot().note, /not connected/);
  assert.equal(timers.pending.size, 1);
});

test("the panel words FQ's headline, meters, facts, trend, scheduled link, and tip", () => {
  const read = parseCapacity({ ...BODY, swap_used_bytes: 5_200_000_000 }, 2_500_000);
  const state = { snapshot: read.snapshot, trend: read.trend, advice: { readiness: "strained", agentBudget: 0, tips: ["Saturated. Wait, or schedule for later.", "B"] }, tipIndex: 2, note: null };
  const html = renderToStaticMarkup(createElement(CapacityPanelView, { state, scheduledCount: 2, onOpenSchedule() {} }));
  assert.match(html, /aria-label="Machine capacity estimate"/);
  assert.match(html, /class="capacity-dot readiness-strained"/);
  assert.match(html, />Overloaded</);
  assert.match(html, /aria-label="Open schedule, 2 scheduled"[^>]*>· 2 scheduled</);
  assert.match(html, /Load rising/);
  assert.match(html, />CPU<.*>93% · 12 cores</s);
  assert.match(html, /class="capacity-bar-fill tone-full" style="width:93%"/);
  assert.match(html, />Memory<.*>12\/24 GB</s);
  assert.match(html, /class="capacity-bar-fill tone-ok" style="width:50%"/);
  assert.match(html, /~2\.5M tokens · 5h/);
  assert.match(html, /2 live/);
  assert.match(html, /swap 5\.2 GB/);
  assert.equal(currentTip(state), "Saturated. Wait, or schedule for later.");
  assert.match(html, /<p class="capacity-tip" title="Saturated\. Wait, or schedule for later\.">Saturated\. Wait/);
  const loading = renderToStaticMarkup(createElement(CapacityPanelView, { state: { snapshot: null, trend: "steady", advice: null, tipIndex: 0, note: null } }));
  assert.match(loading, /Reading machine load…/);
});

async function loadedRail(extra) {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  return { bridge, model, html: renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} }, selectedAgentId: null, ...extra })) };
}

test("off, nothing renders or polls; on, the panel sits under the header and at the top of New Task", async (t) => {
  t.after(() => viewPrefs.update({ capacityPanel: false }));
  const off = await loadedRail({ onOpenSchedule() {}, scheduledCount: 3 });
  assert.doesNotMatch(off.html, /capacity-panel/, "off by default");
  assert.match(off.html, /fq-project-header.*· 3 scheduled/s, "the header keeps the link while the panel is off");
  // KAI-166: the queue's "Agents N/64" count reads capacity.get once per load (and after a session
  // starts or ends), reusing a sample up to 60 s old. That is event-driven, not polling; the panel's
  // own 2-second feed (an empty body) must still send nothing while the panel is off.
  const offReads = off.bridge.calls.filter((c) => c.type === "capacity.get");
  assert.deepEqual(offReads.map((c) => c.body), [{ max_age_ms: 60_000 }], "only the ListModel's one slot read, no panel feed");
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(off.bridge.calls.filter((c) => c.type === "capacity.get").length, 1, "and no timer reads it again");
  viewPrefs.update({ capacityPanel: true });
  const on = await loadedRail({ onOpenSchedule() {}, scheduledCount: 3 });
  const panelAt = on.html.indexOf('class="capacity-panel"');
  assert.ok(panelAt > on.html.indexOf("fq-project-header") && panelAt < on.html.indexOf('class="fq-tabs"'), "between the header and the tabs");
  assert.doesNotMatch(on.html, /· 3 scheduled/, "the link moves into the panel, which shows it once a reading lands");
  const sheet = renderToStaticMarkup(createElement(NewTaskSheet, { bridge: on.bridge, model: on.model, projectId: PROJECT.project_id, projectName: PROJECT.name, onClose() {} }));
  assert.ok(sheet.indexOf("capacity-panel") > -1 && sheet.indexOf("capacity-panel") < sheet.indexOf("<form"), "at the top of New Task");
  const phone = renderToStaticMarkup(createElement(NewTaskSheet, { bridge: on.bridge, model: on.model, projectId: PROJECT.project_id, projectName: PROJECT.name, onClose() {}, capacity: false }));
  assert.doesNotMatch(phone, /capacity-panel/, "a paired phone cannot read the Mac's load");
});
