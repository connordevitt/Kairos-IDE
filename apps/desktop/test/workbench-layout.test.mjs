// KAI-091 Lane 4, M14 layout persistence: the versioned envelope, restore
// validation of panel kinds and resources, fallback reasons, and coalesced
// writes. Pure functions; no DOM.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CoalescedWriter, LAYOUT_FORMAT, LAYOUT_VERSION, layoutStorageKey, layoutVersionFor, restoreLayout, serializeLayout, validateDockview,
} from "../dist/renderer/workbench/layout.js";
import { windowIdFor } from "../dist/renderer/App.js";
import { panelSpec } from "../dist/renderer/workbench/panels.js";
import { FakeTimers, dockviewPayload } from "./workbench-fakes.mjs";

const agent = panelSpec({ kind: "agent", agentId: "a1" });
const plan = panelSpec({ kind: "document", root: { kind: "task", task_id: "t1" }, path: "plan.md" }, "Plan");
const valid = () => dockviewPayload([agent, plan]);

test("serialize wraps Dockview's payload in a format version and window identity", () => {
  const raw = serializeLayout("main", "review", valid(), new Date("2026-11-26T20:00:00.000Z"));
  const parsed = JSON.parse(raw);
  assert.equal(parsed.format, LAYOUT_FORMAT);
  // KAI-107: only Supervise layouts moved to version 2; Review stays 1, so older builds still restore it.
  assert.equal(parsed.version, layoutVersionFor("review"));
  assert.equal(parsed.version, 1);
  assert.equal(JSON.parse(serializeLayout("main", "supervise", valid())).version, LAYOUT_VERSION);
  assert.equal(LAYOUT_VERSION, 2);
  assert.equal(parsed.window, "main");
  assert.equal(parsed.mode, "review");
  assert.equal(parsed.saved_at, "2026-11-26T20:00:00.000Z");
  assert.deepEqual(parsed.dockview, valid());
  assert.equal(layoutStorageKey("main"), "kairos.workbench.layout:main");
});

test("a serialized layout restores for its own window", () => {
  const result = restoreLayout(serializeLayout("main", "prototype", valid()), "main");
  assert.equal(result.ok, true);
  assert.equal(result.layout.mode, "prototype");
  assert.deepEqual(Object.keys(result.layout.dockview.panels), [agent.id, plan.id]);
});

test("restore falls back with a reason for every envelope failure", () => {
  const cases = [
    [null, /no saved layout/],
    ["{not json", /not JSON/],
    ["[1,2]", /not an object/],
    [JSON.stringify({ format: "other", version: 1, window: "main", mode: "supervise", dockview: valid() }), /unknown format/],
    // KAI-107: version 2 is current and version 1 still reads; any other version is refused.
    [JSON.stringify({ format: LAYOUT_FORMAT, version: 3, window: "main", mode: "supervise", dockview: valid() }), /version 3 is not 2/],
    [JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "supervise", dockview: valid() }), /now shows agents side by side/],
    [JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "compact", mode: "supervise", dockview: valid() }), /another window/],
    [JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "debug", dockview: valid() }), /no work mode/],
  ];
  for (const [raw, reason] of cases) {
    const result = restoreLayout(raw, "main");
    assert.equal(result.ok, false, String(raw));
    assert.match(result.reason, reason);
  }
  // A failed restore still reports a valid saved mode, so the fallback keeps it.
  const versioned = restoreLayout(JSON.stringify({ format: LAYOUT_FORMAT, version: 3, window: "main", mode: "review", dockview: valid() }), "main");
  assert.equal(versioned.mode, "review");
  // A version 1 layout of another mode restores; a version 1 Supervise layout is a quiet migration.
  const kept = restoreLayout(JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "prototype", dockview: valid() }), "main");
  assert.equal(kept.ok, true);
  // KAI-122 lane E: a Review layout restores once it carries the tabs mark; an older one is a quiet migration.
  const tabs = restoreLayout(JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "review", dockview: valid(), review_tabs: true }), "main");
  assert.equal(tabs.ok, true);
  const untabbed = restoreLayout(JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "review", dockview: valid() }), "main");
  assert.equal(untabbed.ok, false);
  assert.equal(untabbed.quiet, true);
  assert.equal(untabbed.mode, "review");
  const migrated = restoreLayout(JSON.stringify({ format: LAYOUT_FORMAT, version: 1, window: "main", mode: "supervise", dockview: valid() }), "main");
  assert.equal(migrated.quiet, true);
});

test("validation refuses stale panel kinds and invalid resources", () => {
  const stale = valid();
  stale.panels[agent.id].contentComponent = "reports";
  assert.match(validateDockview(stale), /stale kind reports/);

  const noAgent = valid();
  noAgent.panels[agent.id].params = { kind: "agent" };
  assert.match(validateDockview(noAgent), /invalid agent resource/);

  const traversal = dockviewPayload([{ id: "document:task:t1:../secret.md", params: { kind: "document", root: { kind: "task", task_id: "t1" }, path: "../secret.md" }, title: "x" }]);
  assert.match(validateDockview(traversal), /invalid document resource/);

  const badRoot = dockviewPayload([{ id: "files:disk:/", params: { kind: "files", root: { kind: "disk", path: "/" } }, title: "x" }]);
  assert.match(validateDockview(badRoot), /invalid files resource/);

  const gitPath = dockviewPayload([{ id: "editor:task:t1:.git/config", params: { kind: "editor", root: { kind: "task", task_id: "t1" }, path: ".git/config" }, title: "x" }]);
  assert.match(validateDockview(gitPath), /invalid editor resource/);

  // A document panel is only for Markdown; any other path belongs to the editor.
  const docNotMd = dockviewPayload([{ id: "document:task:t1:a.json", params: { kind: "document", root: { kind: "task", task_id: "t1" }, path: "a.json" }, title: "x" }]);
  assert.match(validateDockview(docNotMd), /invalid document resource/);
});

test("validation refuses a panel whose ID does not match its resource, and broken grids", () => {
  const mismatched = valid();
  mismatched.panels[agent.id].params = { kind: "agent", agentId: "a2" };
  assert.match(validateDockview(mismatched), /does not match its resource/);

  const missing = valid();
  missing.grid.root.data[0].data.views.push("agent:ghost");
  assert.match(validateDockview(missing), /missing panel agent:ghost/);

  const noGrid = valid();
  delete noGrid.grid;
  assert.match(validateDockview(noGrid), /no grid/);

  const empty = dockviewPayload([]);
  assert.match(validateDockview(empty), /no panels/);

  const weirdNode = valid();
  weirdNode.grid.root.data[0].type = "tree";
  assert.match(validateDockview(weirdNode), /unknown type/);

  const floating = valid();
  floating.floatingGroups = [{ data: {}, position: {} }];
  assert.match(validateDockview(floating), /floatingGroups/);

  const popout = valid();
  popout.popoutGroups = [{ data: {} }];
  assert.match(validateDockview(popout), /popoutGroups/);

  assert.equal(validateDockview(valid()), null);
});

test("a stale saved layout restores as a failure, never as a partial layout", () => {
  const stale = valid();
  stale.panels[plan.id].contentComponent = "canvas";
  const result = restoreLayout(serializeLayout("main", "supervise", stale), "main");
  assert.equal(result.ok, false);
  assert.match(result.reason, /stale kind canvas/);
  assert.equal(result.mode, "supervise");
});

test("coalesced writes: a burst of changes writes once, with the latest state", () => {
  const timers = new FakeTimers();
  let state = 0;
  const written = [];
  const writer = new CoalescedWriter(() => written.push(state), 500, timers);
  for (let i = 1; i <= 50; i += 1) { state = i; writer.schedule(); timers.advance(5); }
  assert.deepEqual(written, [], "nothing is written inside the burst window");
  assert.equal(timers.pending, 1, "one timer for the whole burst");
  timers.advance(500);
  assert.deepEqual(written, [50]);
  writer.schedule();
  writer.flush();
  assert.deepEqual(written, [50, 50], "flush writes a pending change now");
  writer.flush();
  assert.deepEqual(written, [50, 50], "flush without a pending change writes nothing");
  writer.schedule();
  writer.cancel();
  timers.advance(1_000);
  assert.deepEqual(written, [50, 50], "cancel drops the pending write");
  writer.schedule();
  writer.dispose();
  assert.deepEqual(written, [50, 50, 50], "dispose flushes");
  writer.schedule();
  timers.advance(1_000);
  assert.equal(written.length, 3, "a disposed writer never writes");
});

test("a throwing store does not break the writer", () => {
  const timers = new FakeTimers();
  let calls = 0;
  const writer = new CoalescedWriter(() => { calls += 1; throw new Error("quota"); }, 100, timers);
  writer.schedule();
  timers.advance(100);
  writer.schedule();
  timers.advance(100);
  assert.equal(calls, 2);
});

test("KAI-330: each workbench window saves its own layout, and the first keeps the ID from before", () => {
  assert.deepEqual(["workbench", null, "queue"].map(windowIdFor), ["main", "main", "main"]);
  assert.deepEqual(["workbench-2", "workbench-3"].map(windowIdFor), ["workbench-2", "workbench-3"]);
  const first = serializeLayout("main", "review", valid());
  assert.equal(restoreLayout(first, windowIdFor("workbench")).ok, true);
  assert.equal(restoreLayout(first, windowIdFor("workbench-2")).ok, false);
});
