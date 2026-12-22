// KAI-091 Lane 4, M18 viewers and app composition: evidence order, the
// visible-only file.stat poll (at most every 2 s, never overlapping), the
// document and evidence views, and the App pieces the workbench composes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { evidenceSections } from "../dist/renderer/viewers/evidence.js";
import { DocumentWatcher, STAT_INTERVAL_MS } from "../dist/renderer/viewers/document-watch.js";
import { DocumentBody, DocumentPanel } from "../dist/renderer/viewers/DocumentPanel.js";
import { EvidenceList } from "../dist/renderer/viewers/EvidencePanel.js";
import { App, coordinatorLine, taskForAgent } from "../dist/renderer/App.js";
import { ModeSwitcher, Workbench } from "../dist/renderer/workbench/Workbench.js";
import { PANEL_COMPONENTS, agentTitle } from "../dist/renderer/workbench/PanelViews.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { WorkbenchServicesContext } from "../dist/renderer/workbench/services.js";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, agentView, taskView } from "./fake-bridge.mjs";
import { FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const file = (name, mtime, extra = {}) => ({ name, path: name, kind: "file", size: 100, mtime_ms: mtime, ...extra });

test("evidence sections lead with data.md, plan.md, agent-log.md, then evidence files oldest first per section", () => {
  const root = [file("plan.md", 5), file("agent-log.md", 9), file("context.json", 1), file("data.md", 7), { name: "evidence", path: "evidence", kind: "dir", size: 0, mtime_ms: 1 }];
  const evidence = [
    file("z-first.md", 10, { path: "evidence/z-first.md" }),
    file("b-later.png", 30, { path: "evidence/b-later.png" }),
    file("a-tie.log", 20, { path: "evidence/a-tie.log" }),
    file("c-tie.log", 20, { path: "evidence/c-tie.log" }),
    file(".DS_Store", 1, { path: "evidence/.DS_Store" }),
    { name: "refs", path: "evidence/refs", kind: "dir", size: 0, mtime_ms: 2 },
  ];
  const sections = evidenceSections(root, evidence);
  assert.deepEqual(sections.map((s) => [s.id, s.items.map((i) => i.path)]), [
    ["task", ["data.md", "plan.md", "agent-log.md"]],
    ["tests", ["evidence/a-tie.log", "evidence/c-tie.log"]],
    ["reports", ["evidence/z-first.md"]],
    ["media", ["evidence/b-later.png"]],
  ]);
  // Missing lead documents are skipped; an empty folder lists nothing.
  const sparse = evidenceSections([file("plan.md", 1)], [file("x.md", 1, { path: "evidence/x.md" })]);
  assert.deepEqual(sparse.map((s) => [s.id, s.items.map((i) => i.path)]), [["task", ["plan.md"]], ["reports", ["evidence/x.md"]]]);
});

test("the evidence list renders sections with headings in order", () => {
  const sections = evidenceSections([file("data.md", 1), file("plan.md", 2)], [file("r.md", 3, { path: "evidence/r.md" })]);
  const out = renderToStaticMarkup(createElement(EvidenceList, { sections, onOpen: () => {} }));
  assert.ok(out.indexOf("data.md") < out.indexOf("plan.md") && out.indexOf("plan.md") < out.indexOf("r.md"));
  assert.match(out, /Task documents/);
  assert.match(out, /Reports/);
  assert.match(renderToStaticMarkup(createElement(EvidenceList, { sections: [], onOpen: () => {} })), /No files in this task context yet\./); // KAI-179 wording
});

function watcherSetup(stats) {
  const timers = new FakeTimers();
  const calls = [];
  const changes = [];
  let release = null;
  const watcher = new DocumentWatcher({
    timers,
    stat: () => {
      calls.push(timers.now);
      const next = stats.shift();
      if (next === "hang") return new Promise((resolve) => { release = resolve; });
      return Promise.resolve(next);
    },
    onChange: (change) => changes.push(change),
  });
  return { timers, calls, changes, watcher, release: (v) => release?.(v) };
}

const stat = (rev, exists = true) => ({ path: "plan.md", exists, disk_revision: exists ? rev : null, size: 1, mtime_ms: 1 });

test("a visible document polls file.stat every 2 s and reports a new revision", async () => {
  const { timers, calls, changes, watcher } = watcherSetup([stat("sha256:a"), stat("sha256:a"), stat("sha256:b")]);
  watcher.setRevision("sha256:a");
  timers.advance(10_000);
  assert.deepEqual(calls, [], "a hidden document never polls");
  watcher.setVisible(true);
  timers.advance(1_999);
  assert.deepEqual(calls, [], "no poll before the interval");
  timers.advance(1);
  await settle();
  timers.advance(STAT_INTERVAL_MS);
  await settle();
  timers.advance(STAT_INTERVAL_MS);
  await settle();
  assert.deepEqual(calls, [12_000, 14_000, 16_000]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].kind, "changed");
  assert.equal(changes[0].stat.disk_revision, "sha256:b");
});

test("polls never overlap: a slow stat delays the next one", async () => {
  const w = watcherSetup(["hang", stat("sha256:a")]);
  w.watcher.setRevision("sha256:a");
  w.watcher.setVisible(true);
  w.timers.advance(2_000);
  assert.equal(w.calls.length, 1);
  w.timers.advance(10_000);
  assert.equal(w.calls.length, 1, "no second request while one is in flight");
  w.release(stat("sha256:a"));
  await settle();
  w.timers.advance(1_999);
  assert.equal(w.calls.length, 1);
  w.timers.advance(1);
  assert.equal(w.calls.length, 2, "the next poll waits a full interval after the slow one settles");
});

test("hiding stops polling; showing resumes; dispose ends it", async () => {
  const w = watcherSetup([stat("sha256:a"), stat("sha256:a"), stat("sha256:a")]);
  w.watcher.setRevision("sha256:a");
  w.watcher.setVisible(true);
  w.timers.advance(2_000);
  await settle();
  w.watcher.setVisible(false);
  w.timers.advance(20_000);
  assert.equal(w.calls.length, 1);
  w.watcher.setVisible(true);
  w.timers.advance(2_000);
  await settle();
  assert.equal(w.calls.length, 2);
  w.watcher.dispose();
  w.timers.advance(20_000);
  assert.equal(w.calls.length, 2);
});

test("a deleted file reports deletion; a failed stat retries next interval", async () => {
  const w = watcherSetup([Promise.reject(new Error("E_UNKNOWN_TYPE")), stat(null, false)]);
  w.watcher.setRevision("sha256:a");
  w.watcher.setVisible(true);
  w.timers.advance(2_000);
  await settle();
  assert.deepEqual(w.changes, []);
  w.timers.advance(2_000);
  await settle();
  assert.equal(w.changes.length, 1);
  assert.equal(w.changes[0].kind, "deleted");
});

test("the watcher refuses an interval under 2 s", async () => {
  const timers = new FakeTimers();
  const calls = [];
  const watcher = new DocumentWatcher({ timers, intervalMs: 100, stat: async () => { calls.push(timers.now); return stat("sha256:a"); }, onChange: () => {} });
  watcher.setRevision("sha256:a");
  watcher.setVisible(true);
  timers.advance(1_000);
  assert.deepEqual(calls, []);
  timers.advance(1_000);
  assert.deepEqual(calls, [2_000]);
});

const read = (overrides = {}) => ({ path: "plan.md", tier: "full", encoding: "utf-8", eol: "lf", text: "# Plan\n\n<script>x</script>", bytes: 30, disk_revision: "sha256:a", truncated: false, long_lines: false, ...overrides });

test("the document body renders Markdown, source, binary, and truncated reads", () => {
  const rendered = renderToStaticMarkup(createElement(DocumentBody, { read: read(), path: "plan.md", view: "rendered" }));
  assert.match(rendered, /<h1 data-anchor="plan">Plan<\/h1>/);
  assert.match(rendered, /&lt;script&gt;/);
  const source = renderToStaticMarkup(createElement(DocumentBody, { read: read(), path: "plan.md", view: "source" }));
  assert.match(source, /<pre class="viewer-doc-source"># Plan\n\n&lt;script&gt;x&lt;\/script&gt;<\/pre>/);
  const binary = renderToStaticMarkup(createElement(DocumentBody, { read: read({ tier: "binary", text: null }), path: "plan.md", view: "rendered" }));
  assert.match(binary, /binary or not UTF-8/);
  const big = renderToStaticMarkup(createElement(DocumentBody, { read: read({ tier: "viewer", truncated: true, bytes: 20_000_000 }), path: "plan.md", view: "rendered" }));
  assert.match(big, /Showing the first part/);
  assert.match(big, /viewer-doc-source/, "a windowed viewer read shows source, not a partial render");
});

test("the document panel shows its toolbar with the Rendered/Source toggle and Edit", () => {
  const bridge = new FakeBridge();
  const out = renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge }, createElement(DocumentPanel, { root: { kind: "task", task_id: "t1" }, path: "plan.md", visible: true })));
  assert.match(out, /Task \/<\/span> plan.md/);
  assert.match(out, /aria-pressed="true"[^>]*>Rendered</);
  assert.match(out, />Source</);
  assert.match(out, />Edit</);
  assert.match(out, /Loading plan.md/);
});

test("composition helpers: coordinator line and agent-to-task lookup", () => {
  const base = { phase: "ready", loadId: "l", generation: 1, subscriptionActive: true, projects: [], selectedProjectId: null, closedTasks: null, hostRecords: [], stale: false, error: null };
  const tasks = [taskView({ task_id: "t1", agents: [agentView({ agent_id: "a1" })] }), taskView({ task_id: "t2", title: "Two", agents: [] })];
  assert.equal(coordinatorLine({ ...base, tasks }), "Coordinator ready · 2 open tasks · live");
  assert.equal(coordinatorLine({ ...base, tasks: tasks.slice(0, 1), subscriptionActive: false, stale: true }), "Coordinator ready · 1 open task · polling after changes · stale");
  assert.equal(coordinatorLine({ ...base, tasks, phase: "loading" }), "Coordinator ready · loading tasks…");
  assert.match(coordinatorLine({ ...base, tasks, phase: "failed", error: "boom" }), /list failed: boom/);
  assert.equal(taskForAgent({ ...base, tasks }, "a1"), "t1");
  assert.equal(taskForAgent({ ...base, tasks }, "zz"), null);
  assert.equal(agentTitle({ current: { tasks } }, "a1"), "Task one · codex");
  assert.equal(agentTitle({ current: { tasks } }, "zz"), null);
});

test("the mode switcher marks the current mode and offers Reset layout", () => {
  const out = renderToStaticMarkup(createElement(ModeSwitcher, { mode: "review", onMode: () => {}, onReset: () => {} }));
  assert.match(out, /role="radio" aria-checked="false">Supervise</);
  assert.match(out, /role="radio" aria-checked="true">Review</);
  assert.match(out, /role="radio" aria-checked="false">Prototype</);
  assert.match(out, />Reset layout</);
});

test("the registry has a component for every panel kind; placeholders are labeled", () => {
  assert.deepEqual(Object.keys(PANEL_COMPONENTS).sort(), ["agent", "branch", "changes", "development", "diff", "docs", "document", "editor", "evidence", "files", "guideline", "library", "multiplexer", "placeholder", "projectmap", "vault", "vaultview", "welcome"]); // KAI-115 adds library; KAI-110 lane 4 adds development, guideline, projectmap; KAI-298 adds vault, vaultview
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => null, timers: new FakeTimers() });
  const bridge = new FakeBridge();
  const services = { model: new ListModel(bridge), controller, onTerminalHandle: () => {} };
  const render = (kind, params) => renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge },
    createElement(WorkbenchServicesContext.Provider, { value: services }, createElement(PANEL_COMPONENTS[kind], { panelId: "x", params, visible: true, active: true }))));
  assert.match(render("placeholder", { kind: "placeholder", slot: "diff" }), /Placeholder<\/div><h3>Diff<\/h3>/);
  // KAI-116 / KAI-334: the preview slot is the M19 canvas panel with its compact single toolbar.
  assert.match(render("placeholder", { kind: "placeholder", slot: "preview" }), /class="cv-panel".*class="cv-toolbar cv-edit-bar"/);
  assert.match(render("welcome", { kind: "welcome" }), /Pick an agent in the queue/);
  // KAI-298: the project's Vault tab and Vault Manager open on their store, values never in the page.
  assert.match(render("vault", { kind: "vault", projectId: "p1" }), /class="vault vault-tab".*Opening the vault…/);
  assert.match(render("vaultview", { kind: "vaultview", projectId: "p1" }), /class="vault vault-manager".*Secrets &amp; Env Vars/);
  assert.match(render("files", { kind: "files", root: { kind: "task", task_id: "t1" } }), /wb-fill/);
  assert.match(render("editor", { kind: "editor", root: { kind: "task", task_id: "t1" }, path: "a.json" }), /wb-fill/);
  assert.match(render("evidence", { kind: "evidence", taskId: "t1" }), /Loading evidence/);
  assert.match(render("library", { kind: "library", taskId: "t1" }), /Loading library/); // KAI-115
  assert.match(render("agent", { kind: "agent", agentId: "a1" }), /wb-agent/);
  // KAI-091 lane 9: Review mode's panels.
  assert.match(render("changes", { kind: "changes", agentId: "a1" }), /Loading changes/);
  assert.match(render("diff", { kind: "diff", agentId: "a1", path: "src/a.ts", oldPath: null }), /Loading diff/);
  // KAI-107: Supervise's multiplexer, before the list loads.
  assert.match(render("multiplexer", { kind: "multiplexer" }), /Loading tasks/);
});

test("the workbench mounts the Dockview host in the content slot", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), taskForAgent: () => null, timers: new FakeTimers() });
  const out = renderToStaticMarkup(createElement(Workbench, { controller }));
  assert.match(out, /class="wb mode-supervise"/, "KAI-123: the mode class lets Supervise hide Dockview's tab strip");
  assert.match(out, /class="wb-host"/);
  // App still gates on the daemon first (the workbench mounts only when ready).
  const bridge = new FakeBridge();
  bridge.daemonStatus = { state: "starting", remediation: null };
  assert.match(renderToStaticMarkup(createElement(App, { bridge })), /Coordinator starting/);
  await settle();
});

// Review of 260f463, finding 4: a failed first read set no revision, so the
// poll never ran and a missing plan.md never appeared. Every outcome now keeps
// polling while visible.
import { DocumentModel, NO_REVISION } from "../dist/renderer/viewers/document-model.js";
import { RENDER_LIMIT_CHARS } from "../dist/renderer/viewers/DocumentPanel.js";
import { measurable } from "../dist/renderer/TerminalView.js";
import { launchDimensions } from "../dist/renderer/App.js";

function docSetup({ reads, stats }) {
  const timers = new FakeTimers();
  const states = [];
  const calls = { read: 0, stat: 0 };
  const model = new DocumentModel({
    timers,
    read: async () => { calls.read += 1; const r = reads.shift(); if (r instanceof Error) throw r; return r; },
    stat: async () => { calls.stat += 1; return stats.shift(); },
    onState: (s) => states.push(s),
  });
  return { model, timers, states, calls };
}
const notFound = () => Object.assign(new Error("plan.md does not exist"), { code: "E_NOT_FOUND" });

test("a document that does not exist yet opens once it is written", async () => {
  const d = docSetup({ reads: [notFound(), read({ disk_revision: "sha256:new" })], stats: [stat(null, false), stat("sha256:new")] });
  d.model.setVisible(true);
  d.model.load();
  await settle();
  assert.equal(d.model.current.phase, "missing");
  d.timers.advance(2_000);
  await settle();
  assert.equal(d.model.current.phase, "missing", "still absent on the first poll");
  d.timers.advance(2_000);
  await settle();
  await settle();
  assert.equal(d.model.current.phase, "ready");
  assert.equal(d.model.current.read.disk_revision, "sha256:new");
  assert.equal(d.calls.read, 2);
  d.model.dispose();
});

test("a refused read keeps polling and recovers; a hidden document does not poll", async () => {
  const refused = Object.assign(new Error("file.read is not allowed"), { code: "E_UNKNOWN_TYPE" });
  const d = docSetup({ reads: [refused, read()], stats: [stat("sha256:a")] });
  d.model.load();
  await settle();
  assert.equal(d.model.current.phase, "error");
  assert.match(d.model.current.message, /E_UNKNOWN_TYPE: file.read is not allowed/);
  d.timers.advance(10_000);
  assert.equal(d.calls.stat, 0, "hidden: no poll");
  d.model.setVisible(true);
  d.timers.advance(2_000);
  await settle();
  await settle();
  assert.equal(d.model.current.phase, "ready");
});

test("a deleted file keeps its last read flagged, then reloads when recreated", async () => {
  const d = docSetup({ reads: [read({ disk_revision: "sha256:a" }), read({ disk_revision: "sha256:b", text: "# Back" })], stats: [stat(null, false), stat(null, false), stat("sha256:b")] });
  d.model.setVisible(true);
  d.model.load();
  await settle();
  d.timers.advance(2_000);
  await settle();
  assert.equal(d.model.current.phase, "ready");
  assert.equal(d.model.current.deleted, true);
  const count = d.states.length;
  d.timers.advance(2_000);
  await settle();
  assert.equal(d.states.length, count, "a still-absent file does not re-render");
  d.timers.advance(2_000);
  await settle();
  await settle();
  assert.equal(d.model.current.deleted, false);
  assert.equal(d.model.current.read.text, "# Back");
  assert.equal(typeof NO_REVISION, "string");
});

test("documents above the render limit open as source", () => {
  const big = "# Big\n" + "x".repeat(RENDER_LIMIT_CHARS);
  const out = renderToStaticMarkup(createElement(DocumentBody, { read: read({ text: big, bytes: big.length }), path: "plan.md", view: "rendered" }));
  assert.match(out, /too large to render/);
  assert.match(out, /viewer-doc-source/);
  assert.doesNotMatch(out, /<h1/);
  assert.match(renderToStaticMarkup(createElement(DocumentBody, { read: read(), path: "plan.md", view: "rendered" })), /<h1/);
});

// Review of 260f463, finding 3: an inactive Dockview tab's terminal is out of
// the DOM; fitting it measured 2x1 and resized the PTY under the lease.
test("a terminal out of the DOM or at zero size is not measurable", () => {
  assert.equal(measurable({ isConnected: false, clientWidth: 600, clientHeight: 400 }), false);
  assert.equal(measurable({ isConnected: true, clientWidth: 0, clientHeight: 400 }), false);
  assert.equal(measurable({ isConnected: true, clientWidth: 600, clientHeight: 0 }), false);
  assert.equal(measurable({ isConnected: true, clientWidth: 600, clientHeight: 400 }), true);
});

test("a launch sizes to a visible terminal, never to a hidden tab's 2x1", () => {
  const hidden = { dimensions: () => ({ cols: 2, rows: 1 }) };
  const shown = { dimensions: () => ({ cols: 120, rows: 40 }) };
  assert.deepEqual(launchDimensions([hidden, shown], () => ({ cols: 80, rows: 24 })), { cols: 120, rows: 40 });
  assert.deepEqual(launchDimensions([hidden], () => ({ cols: 90, rows: 30 })), { cols: 90, rows: 30 });
  assert.deepEqual(launchDimensions([], () => ({ cols: 80, rows: 24 })), { cols: 80, rows: 24 });
});
