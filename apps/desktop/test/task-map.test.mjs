// KAI-130: the task map views (dependency tree, Kanban board, grid list). The
// layout engine is pure, so its invariants are checked on this project's own
// dependency graph (KAI keys from development.json, 2026-12-03): no overlaps,
// every edge flows forward, implied edges hidden, few crossings, deterministic.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  assignLayers, breakCycles, cleanEdges, components, isotonic, layoutTree, restartsFor, topologicalOrder, transitiveReduction, wrapLayers,
} from "../dist/renderer/taskmap/tree-layout.js";
import {
  boardColumns, boardMove, byKey, deviceColumns, gridGroups, lineage, mapTasks, openPrerequisites, treeGraph, TASK_MAP_VIEWS,
} from "../dist/renderer/taskmap/model.js";
import { DependencyTree, firstZoom, fitZoom, TREE_SIZES } from "../dist/renderer/taskmap/DependencyTree.js";
import { TaskMapPage } from "../dist/renderer/taskmap/TaskMapPage.js";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { appCommands } from "../dist/renderer/commands/app-commands.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";

// This project's stored dependencies: task key → the keys it waits on.
const KAIROS_DEPENDENCIES = {
  "KAI-025": ["KAI-009", "KAI-035"], "KAI-034": ["KAI-032"], "KAI-035": ["KAI-032"], "KAI-036": ["KAI-019", "KAI-034"],
  "KAI-038": ["KAI-032", "KAI-033"], "KAI-039": ["KAI-032", "KAI-033", "KAI-034", "KAI-035", "KAI-036"], "KAI-040": ["KAI-036", "KAI-051"],
  "KAI-041": ["KAI-032", "KAI-036"], "KAI-042": ["KAI-034", "KAI-036"], "KAI-043": ["KAI-040"], "KAI-051": ["KAI-009", "KAI-035"],
  "KAI-053": ["KAI-040", "KAI-042", "KAI-043"], "KAI-056": ["KAI-040", "KAI-042", "KAI-043", "KAI-078", "KAI-079", "KAI-080"],
  "KAI-057": ["KAI-033", "KAI-032", "KAI-034", "KAI-035", "KAI-051", "KAI-036", "KAI-040", "KAI-041", "KAI-042", "KAI-043", "KAI-056"],
  "KAI-058": ["KAI-038"], "KAI-059": ["KAI-038", "KAI-022"], "KAI-060": ["KAI-058"], "KAI-061": ["KAI-058"], "KAI-062": ["KAI-007", "KAI-040", "KAI-056"],
  "KAI-063": ["KAI-038", "KAI-058", "KAI-059", "KAI-060", "KAI-061", "KAI-062"], "KAI-079": ["KAI-077"], "KAI-080": ["KAI-077"], "KAI-081": ["KAI-079"],
  "KAI-082": ["KAI-077", "KAI-080", "KAI-056"], "KAI-083": ["KAI-077"], "KAI-084": ["KAI-056", "KAI-081", "KAI-082"], "KAI-085": ["KAI-077", "KAI-078", "KAI-079", "KAI-080", "KAI-056"],
};
const num = (key) => Number(key.split("-")[1]);
const KAIROS_IDS = [...new Set([...Object.keys(KAIROS_DEPENDENCIES), ...Object.values(KAIROS_DEPENDENCIES).flat()])].sort((a, b) => num(a) - num(b));
const KAIROS_EDGES = Object.entries(KAIROS_DEPENDENCIES).flatMap(([to, froms]) => froms.map((from) => ({ from, to })));

const overlaps = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
function assertNoOverlap(nodes) {
  for (let i = 0; i < nodes.length; i += 1) for (let j = i + 1; j < nodes.length; j += 1) {
    assert.ok(!overlaps(nodes[i], nodes[j]), `${nodes[i].id} overlaps ${nodes[j].id}`);
  }
}

// ----------------------------------------------------------------------- layout engine

test("an empty graph lays out to nothing", () => {
  const layout = layoutTree([], []);
  assert.deepEqual([layout.nodes.length, layout.edges.length, layout.width, layout.height, layout.isolatedLabel], [0, 0, 0, 0, null]);
});

test("cleanup drops self-loops, duplicates, and unknown ends; a cycle's back edge turns around", () => {
  const ids = ["A", "B", "C"];
  assert.deepEqual(cleanEdges(ids, [{ from: "A", to: "A" }, { from: "A", to: "B" }, { from: "A", to: "B" }, { from: "A", to: "Z" }]), [{ from: "A", to: "B" }]);
  const dag = breakCycles(ids, [{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "C", to: "A" }]);
  assert.equal(dag.length, 3);
  assert.equal(topologicalOrder(ids, dag).length, 3, "the result is acyclic: every node sorts");
  // A two-node cycle collapses to one edge and still lays out.
  const layout = layoutTree(["A", "B"], [{ from: "A", to: "B" }, { from: "B", to: "A" }]);
  assert.equal(layout.nodes.length, 2);
  assert.equal(layout.edges.length, 1);
});

test("an edge a longer path implies is hidden, not drawn", () => {
  const { kept, implied } = transitiveReduction(["A", "B", "C"], [{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "A", to: "C" }]);
  assert.deepEqual(kept, [{ from: "A", to: "B" }, { from: "B", to: "C" }]);
  assert.deepEqual(implied, [{ from: "A", to: "C" }]);
  // This project: KAI-057 waits on 11 tasks, but most of them through each other.
  const reduced = transitiveReduction(KAIROS_IDS, KAIROS_EDGES);
  assert.equal(reduced.kept.length + reduced.implied.length, KAIROS_EDGES.length);
  assert.deepEqual(reduced.kept.filter((e) => e.to === "KAI-057").map((e) => e.from).sort(), ["KAI-033", "KAI-041", "KAI-056"], "KAI-057 draws 3 of its 11");
  assert.equal(reduced.implied.length, 24);
});

test("layers keep edges short: a prerequisite sits right before its only dependent, and a whole group slides with it", () => {
  // Chain A→B→C→D, then X waits on nothing and only D waits on X.
  const ids = ["A", "B", "C", "D", "X"];
  const layers = assignLayers(ids, [{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "C", to: "D" }, { from: "X", to: "D" }]);
  assert.deepEqual(ids.map((id) => layers.get(id)), [0, 1, 2, 3, 2]);
  // A group P→Q, P→R that feeds only the end of a long chain moves as a block (network simplex), not one node at a time.
  const block = ["A", "B", "C", "D", "E", "P", "Q", "R"];
  const blockEdges = [{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "C", to: "D" }, { from: "D", to: "E" }, { from: "P", to: "Q" }, { from: "P", to: "R" }, { from: "Q", to: "E" }, { from: "R", to: "E" }];
  const placed = assignLayers(block, blockEdges);
  assert.deepEqual(["P", "Q", "R", "E"].map((id) => placed.get(id)), [2, 3, 3, 4]);
  for (const e of blockEdges) assert.ok(placed.get(e.to) > placed.get(e.from), `${e.from}→${e.to} points forward`);
});

test("two crossing edges are uncrossed", () => {
  // Task order puts A over B and C over D, but A feeds D and B feeds C.
  const layout = layoutTree(["A", "B", "C", "D"], [{ from: "A", to: "D" }, { from: "B", to: "C" }, { from: "A", to: "C" }]);
  assert.equal(layout.crossings, 0);
});

test("this project's graph: no overlaps, every edge flows forward, few crossings, both directions", () => {
  for (const orientation of ["lr", "tb"]) {
    const layout = layoutTree(KAIROS_IDS, KAIROS_EDGES, { orientation });
    assert.equal(layout.nodes.length, KAIROS_IDS.length);
    assert.equal(layout.edges.length, KAIROS_EDGES.length - layout.implied.length);
    assertNoOverlap(layout.nodes);
    const at = new Map(layout.nodes.map((n) => [n.id, n]));
    for (const e of layout.edges) {
      const from = at.get(e.from), to = at.get(e.to);
      assert.ok(to.layer > from.layer, `${e.from}→${e.to} goes to a later layer`);
      if (orientation === "lr") assert.ok(to.x >= from.x + from.width, `${e.from}→${e.to} runs left to right`);
      else assert.ok(to.y >= from.y + from.height, `${e.from}→${e.to} runs top to bottom`);
      // The path starts at the prerequisite's far side and ends at the dependent's near side.
      const first = e.points[0], last = e.points[e.points.length - 1];
      if (orientation === "lr") { assert.equal(first.x, from.x + from.width); assert.equal(last.x, to.x); }
      else { assert.equal(first.y, from.y + from.height); assert.equal(last.y, to.y); }
      assert.match(e.path, /^M[\d.-]+ [\d.-]+( (C[\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+, [\d.-]+ [\d.-]+|L[\d.-]+ [\d.-]+))+$/);
    }
    // Measured 2026-12-03: 6 crossings (8 with one start, 14 with longest-path layers).
    assert.ok(layout.crossings <= 6, `${orientation}: ${layout.crossings} crossings`);
    // Shorter than the longest-path layering: the deepest chain is 8 layers.
    assert.equal(Math.max(...layout.nodes.map((n) => n.layer)), 7);
  }
});

test("the vertical layout wraps wide layers to the pane's width, so it only scrolls down (KAI-238)", () => {
  const free = layoutTree(KAIROS_IDS, KAIROS_EDGES, { ...TREE_SIZES.tb, orientation: "tb" });
  assert.ok(free.width > 1500, `unwrapped, this project is ${free.width} px wide`);
  for (const width of [400, 700, 900, 1120, 1500]) {
    const layout = layoutTree(KAIROS_IDS, KAIROS_EDGES, { ...TREE_SIZES.tb, orientation: "tb", targetWidth: width, maxAcross: width });
    assert.equal(layout.nodes.length, KAIROS_IDS.length);
    assertNoOverlap(layout.nodes);
    assert.ok(layout.width <= width + 0.01, `${width}: ${layout.width} px wide`);
    for (const n of layout.nodes) assert.ok(n.x >= -0.01 && n.x + n.width <= width + 0.01, `${width}: ${n.id} at ${n.x}`);
    const at = new Map(layout.nodes.map((n) => [n.id, n]));
    for (const e of layout.edges) assert.ok(at.get(e.to).y >= at.get(e.from).y + at.get(e.from).height, `${e.from}→${e.to} runs top to bottom`);
  }
  // Narrower than one card: one task per row, never a failure.
  assert.equal(layoutTree(["A", "B"], [{ from: "A", to: "B" }], { orientation: "tb", nodeWidth: 200, maxAcross: 50 }).width, 200);
  // Wide tasks split evenly; a task that only ends edges goes before one that only starts them.
  const wrapped = wrapLayers(["A", "B", "C", "D"], [{ from: "A", to: "D" }], new Map([["A", 0], ["B", 0], ["C", 0], ["D", 1]]), 2);
  assert.deepEqual([...wrapped].sort(), [["A", 1], ["B", 0], ["C", 0], ["D", 2]]);
});

test("the layout is deterministic", () => {
  const a = layoutTree(KAIROS_IDS, KAIROS_EDGES, { orientation: "lr" });
  const b = layoutTree(KAIROS_IDS, KAIROS_EDGES, { orientation: "lr" });
  assert.deepEqual(a, b);
});

test("separate chains pack side by side; tasks without edges fill rows below a label", () => {
  const ids = ["A", "B", "C", "D", "L1", "L2", "L3"];
  const layout = layoutTree(ids, [{ from: "A", to: "B" }, { from: "C", to: "D" }], { orientation: "lr", targetWidth: 2000 });
  const at = new Map(layout.nodes.map((n) => [n.id, n]));
  assert.equal(at.get("A").y, at.get("C").y, "two small chains share a shelf");
  assert.ok(at.get("C").x >= at.get("B").x + at.get("B").width, "the second chain sits right of the first");
  assert.ok(layout.isolatedLabel !== null);
  for (const id of ["L1", "L2", "L3"]) { assert.equal(at.get(id).isolated, true); assert.ok(at.get(id).y > layout.isolatedLabel.y); }
  assert.equal(at.get("L1").y, at.get("L3").y, "unlinked tasks share a row");
  assertNoOverlap(layout.nodes);
  // A narrow target wraps the second chain onto its own shelf.
  const narrow = layoutTree(ids.slice(0, 4), [{ from: "A", to: "B" }, { from: "C", to: "D" }], { orientation: "lr", targetWidth: 300 });
  const n = new Map(narrow.nodes.map((x) => [x.id, x]));
  assert.ok(n.get("C").y > n.get("A").y);
});

test("isotonic regression pools out-of-order targets; components and restarts behave", () => {
  assert.deepEqual(isotonic([3, 1, 2], [1, 1, 1]), [2, 2, 2]);
  assert.deepEqual(isotonic([1, 2, 3], [1, 1, 1]), [1, 2, 3]);
  assert.deepEqual(isotonic([4, 0], [3, 1]), [3, 3]);
  assert.deepEqual(components(["A", "B", "C"], [{ from: "A", to: "B" }]), { groups: [["A", "B"]], isolated: ["C"] });
  assert.equal(restartsFor(10, 10), 12);
  assert.equal(restartsFor(2000, 2000), 1);
});

test("fit zoom shows the whole graph, never above 100%", () => {
  assert.equal(fitZoom({ width: 500, height: 200 }, { width: 1200, height: 800 }), 1);
  const z = fitZoom({ width: 2112, height: 541 }, { width: 1170, height: 780 });
  assert.ok(z < 0.6 && z > 0.45, `fits 2112 px into 1170: ${z}`);
});

test("the vertical layout opens at its width's zoom, however tall it is", () => {
  const tall = { width: 1100, height: 5000 }, pane = { width: 1170, height: 780 };
  assert.equal(firstZoom(tall, pane, "tb"), 1);
  assert.equal(firstZoom(tall, pane, "lr"), 0.7, "the horizontal one fits its height too, down to a readable size");
});

// ----------------------------------------------------------------------- view model

const T = (key, status, extra = {}) => taskView({ task_id: `id-${key}`, project_id: PROJECT.project_id, key, title: `Task ${key}`, status, order_key: `a${key}`, ...extra });

test("the tree's graph: Open shows open tasks; All adds completed tasks that have edges; archived never shows", () => {
  const open = [T("K-1", "backlog"), T("K-3", "in-progress"), T("K-5", "qa", { archived: true })];
  const closed = [T("K-2", "resolved"), T("K-4", "cancelled")];
  const deps = { "K-3": ["K-1", "K-2"], "K-5": ["K-3"] };
  const openGraph = treeGraph(open, closed, deps, "open");
  assert.deepEqual(openGraph.tasks.map((t) => t.key), ["K-1", "K-3"]);
  assert.deepEqual(openGraph.edges, [{ from: "id-K-1", to: "id-K-3" }]);
  assert.deepEqual(openGraph.hidden.get("id-K-3"), ["K-2"], "the resolved prerequisite is noted, not drawn");
  const all = treeGraph(open, closed, deps, "all");
  assert.deepEqual(all.tasks.map((t) => t.key), ["K-1", "K-2", "K-3"], "K-4 has no edges, so it stays out");
  assert.equal(all.edges.length, 2);
  assert.equal(treeGraph(open, closed, null, "all").edges.length, 0, "no process, no edges");
});

test("blocked tasks list their open prerequisites; lineage walks both ways", () => {
  const tasks = [T("K-1", "backlog"), T("K-2", "resolved"), T("K-3", "backlog")];
  const blocked = openPrerequisites(tasks, { "K-3": ["K-1", "K-2"] });
  assert.deepEqual(blocked.get("id-K-3").map((t) => t.key), ["K-1"]);
  assert.equal(blocked.has("id-K-1"), false);
  const { up, down } = lineage("B", [{ from: "A", to: "B" }, { from: "B", to: "C" }, { from: "C", to: "D" }, { from: "X", to: "D" }]);
  assert.deepEqual([...up], ["A"]);
  assert.deepEqual([...down].sort(), ["C", "D"]);
});

test("keys sort by number, not as text", () => {
  const sorted = [T("KAI-12", "backlog"), T("KAI-7", "backlog"), taskView({ task_id: "zz", key: null, title: "No key", status: "backlog" }), T("KAI-100", "backlog")].sort(byKey);
  assert.deepEqual(sorted.map((t) => t.key), ["KAI-7", "KAI-12", "KAI-100", null]);
});

test("the board has one column per status; open columns keep queue order, closed ones newest first", () => {
  const open = [T("K-1", "backlog", { order_key: "b" }), T("K-2", "backlog", { order_key: "a" }), T("K-3", "qa")];
  const closed = [T("K-4", "resolved", { updated_at: "2026-12-01T00:00:00Z" }), T("K-5", "resolved", { updated_at: "2026-12-02T00:00:00Z" })];
  const columns = boardColumns(open, closed, "");
  assert.deepEqual(columns.map((c) => c.status), ["backlog", "in-progress", "qa", "resolved", "cancelled"]);
  assert.deepEqual(columns[0].tasks.map((t) => t.key), ["K-2", "K-1"]);
  assert.deepEqual(columns[3].tasks.map((t) => t.key), ["K-5", "K-4"]);
  assert.deepEqual(boardColumns(open, closed, "K-3").flatMap((c) => c.tasks.map((t) => t.key)), ["K-3"]);
});

test("a board drop follows kairosd's task rules", () => {
  assert.deepEqual(boardMove(T("K-1", "backlog"), "backlog"), { kind: "none" });
  assert.deepEqual(boardMove(T("K-1", "backlog"), "qa"), { kind: "update", status: "qa", label: "Moving…" });
  assert.deepEqual(boardMove(T("K-1", "qa"), "resolved"), { kind: "update", status: "resolved", label: "Completing…" });
  assert.equal(boardMove(T("K-1", "in-progress"), "cancelled").kind, "confirm-cancel");
  assert.deepEqual(boardMove(T("K-1", "resolved"), "in-progress"), { kind: "update", status: "in-progress", label: "Reopening…" });
  assert.equal(boardMove(T("K-1", "resolved"), "cancelled").kind, "refused", "closed to the other closed status is refused");
});

test("grid sections run In progress, QA, Backlog, then completed ones in All", () => {
  const open = [T("K-1", "backlog"), T("K-2", "in-progress"), T("K-3", "qa")];
  const closed = [T("K-4", "resolved")];
  assert.deepEqual(gridGroups(open, closed, "all", "").map((g) => g.status), ["in-progress", "qa", "backlog", "resolved"]);
  assert.deepEqual(gridGroups(open, closed, "open", "").map((g) => g.status), ["in-progress", "qa", "backlog"]);
  assert.deepEqual(mapTasks(open, closed, "open").length, 3);
});

// ----------------------------------------------------------------------- board by device (KAI-307)

const NOW = Date.parse("2026-12-18T20:00:00Z");
const A = (id, extra = {}) => ({ agent_id: id, task_id: "t", provider: "claude", provider_session_id: null, runtime: null, node: null, ...extra });
const macTag = (online) => ({ host_id: "h-mini", label: "Mac mini", online, last_seen: "2026-12-18T19:00:00Z", state: "running", state_at: null, disabled_reason: null });
const device = (extra) => ({ deviceId: "d", name: "x", dnsName: null, os: "macOS", online: true, self: false, lastSeen: null, launchable: true, reason: null, ...extra });
const sshNode = (node, launchable = true) => ({ node, gateway: true, host: node, launchable, reason: null });
const placedIn = (columns) => Object.fromEntries(columns.map((c) => [c.title, c.groups.flatMap((g) => g.tasks.map((t) => t.key))]));

test("the device board puts a task under every device its open agents work on", () => {
  const tasks = [
    { ...T("K-1", "in-progress"), agents: [A("a1"), A("a2", { node: "build-2" })] },
    { ...T("K-2", "qa"), agents: [A("a3", { node: "build-2", resolution: "completed" }), A("a4")] },
    { ...T("K-3", "resolved"), agents: [A("a5", { node: "build-2", resolution: "completed" })] },
    { ...T("K-4", "backlog"), agents: [A("a6", { host: macTag(true), node: undefined })] },
    { ...T("K-5", "backlog"), agents: [] },
  ];
  const columns = deviceColumns(tasks, [], "Studio", "", NOW);
  assert.deepEqual(columns.map((c) => [c.kind, c.title, c.note]), [["this-mac", "Studio", "This Mac"], ["mac", "Mac mini", "Another Mac"], ["node", "build-2", "Cluster node"], ["none", "No agent", "Not on any device"]]);
  // K-2's finished node agent no longer counts; K-3 has only finished agents, so they still place it.
  assert.deepEqual(placedIn(columns), { Studio: ["K-1", "K-2"], "Mac mini": ["K-4"], "build-2": ["K-1", "K-3"], "No agent": ["K-5"] });
  const node = columns[2];
  assert.deepEqual(node.groups.map((g) => g.status), ["in-progress", "resolved"]);
  assert.deepEqual(node.agents.get("id-K-1").map((a) => a.agent_id), ["a2"], "the card stands for this device's agents only");
  assert.deepEqual([columns[0].alsoOn.get("id-K-1"), node.alsoOn.get("id-K-1"), node.alsoOn.get("id-K-3")], [["build-2"], ["Studio"], undefined]);
});

test("the device board lists idle devices Kairos can use, says which Mac is offline, and filters cards, not columns", () => {
  const known = [
    device({ deviceId: "self", name: "studio", self: true, nodes: [sshNode("build-3"), sshNode("build-4", false)] }),
    device({ deviceId: "d2", name: "mac-mini", hostId: "h-mini", online: true }),
    device({ deviceId: "d3", name: "Old MacBook", hostId: "h-old", online: false, lastSeen: "2026-12-18T19:00:00Z" }),
    device({ deviceId: "d4", name: "linux-tower", hostId: null }),
  ];
  const tasks = [{ ...T("K-1", "in-progress"), agents: [A("a1", { host: macTag(false) })] }];
  const columns = deviceColumns(tasks, known, "This Mac", "", NOW);
  assert.deepEqual(columns.map((c) => [c.title, c.count, c.offline]), [["This Mac", 0, false], ["Mac mini", 1, true], ["Old MacBook", 0, true], ["build-3", 0, false]], "no column for a computer outside the set or a node that cannot launch");
  assert.equal(columns[0].note, "", "an unnamed Mac does not say This Mac twice");
  assert.match(columns[1].note, /^Offline, last seen /, "the peer link outranks Tailscale");
  const filtered = deviceColumns(tasks, known, "This Mac", "nothing like it", NOW);
  assert.deepEqual(filtered.map((c) => c.count), [0, 0, 0, 0]);
});

// ----------------------------------------------------------------------- rendering

// The same seeding as the compact queue's tests: list rows, then a task.get each.
function seeded(tasks) {
  const bridge = new FakeBridge();
  const db = new Map(tasks.map((t) => [t.task_id, t]));
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async (body) => ({ tasks: [...db.values()].filter((t) => body.statuses.includes(t.status)).map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: db.get(body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  return bridge;
}

async function loaded(tasks) {
  const bridge = seeded(tasks);
  const model = new ListModel(bridge);
  bridge.ksp.onEvent((m) => model.handleMessage(m));
  await model.load();
  return { bridge, model };
}

const noIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
const TASKS = () => [T("K-1", "backlog"), T("K-2", "in-progress"), T("K-3", "qa")];

test("the rail shows Tree, Board, and Grid under Focus and Completed, with the open view selected", async () => {
  const { bridge, model } = await loaded(TASKS());
  const html = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null, taskMapView: "board", onTaskMapView: () => {} }));
  assert.match(html, /class="fq-map-views" role="tablist" aria-label="Task map views"/);
  const tabs = [...html.matchAll(/<button[^>]*role="tab" aria-selected="(true|false)"[^>]*title="([^"]*)"[^>]*>(?:<svg[\s\S]*?<\/svg>)? ?(Tree|Board|Grid)<\/button>/g)].map((m) => [m[3], m[1]]);
  assert.deepEqual(tabs, [["Tree", "false"], ["Board", "true"], ["Grid", "false"]]);
  assert.ok(html.indexOf("fq-map-views") > html.indexOf("Completed"), "the row sits after the Focus / Completed tabs");
  // Devices is a version of the board: Board stays lit, and goes back to it rather than closing the page.
  const devices = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null, taskMapView: "devices", onTaskMapView: () => {} }));
  assert.match(devices, /aria-selected="true" class="on" title="Kanban board: [^"]*"/);
  // Without the handler (the phone, older hosts) there is no row.
  assert.doesNotMatch(renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null })), /fq-map-views/);
});

test("the page renders each view from the loaded list", async () => {
  const { bridge, model } = await loaded(TASKS());
  const render = (view) => renderToStaticMarkup(createElement(TaskMapPage, { bridge, model, intents: noIntents, view, onView: () => {}, onClose: () => {} }));
  const board = render("board");
  assert.match(board, /Kanban board/);
  assert.deepEqual([...board.matchAll(/class="tm-column-title">([^<]+)</g)].map((m) => m[1]), ["Backlog", "In progress", "QA", "Resolved", "Cancelled"]);
  assert.match(board, /K-2/);
  const grid = render("grid");
  assert.match(grid, /Grid list/);
  assert.deepEqual([...grid.matchAll(/<h3><span class="tm-dot status-([a-z-]+)"/g)].map((m) => m[1]), ["in-progress", "qa", "backlog"]);
  const tree = render("tree");
  assert.match(tree, /Dependency tree/);
  // The dependencies are not read yet: the tasks wait in the collapsed section, and there is no direction to switch.
  assert.match(tree, /aria-label="Tasks without dependencies"/);
  assert.match(tree, /aria-expanded="false"[\s\S]*No dependencies/);
  assert.doesNotMatch(tree, /class="tm-node |tm-orient/);
  const devices = render("devices");
  assert.match(devices, /Tasks by device/);
  assert.deepEqual([...devices.matchAll(/class="tm-column-title" title="([^"]+)"/g)].map((m) => m[1]), ["This Mac", "No agent"]);
  assert.match(devices, /K-2/);
  for (const view of TASK_MAP_VIEWS) assert.match(render(view), new RegExp(`aria-selected="true" class="on" title="[^"]*"><svg[\\s\\S]*?</svg> ${{ tree: "Tree", board: "Board", grid: "Grid", devices: "Devices" }[view]}</button>`));
});

test("tasks without dependencies start collapsed below the graph, and show at once when there is no graph (KAI-238)", () => {
  const tasks = TASKS();
  const render = (edges, extra = {}) => renderToStaticMarkup(createElement(DependencyTree, {
    graph: { tasks, edges, hidden: new Map() }, byKey: new Map(), dependencies: null, blocked: new Map(), orientation: "tb", loading: false,
    selectedId: null, query: "", onSelect() {}, onOpen() {}, ...extra,
  }));
  const edges = [{ from: "id-K-1", to: "id-K-2" }];
  const graph = render(edges);
  assert.match(graph, /aria-expanded="false"[\s\S]*No dependencies <span class="tm-count">1</);
  assert.deepEqual([...graph.matchAll(/data-task-id="([^"]+)"/g)].map((m) => m[1]).sort(), ["id-K-1", "id-K-2"], "K-3 is not drawn until the section opens");
  assert.match(render(edges, { query: "K-3" }), /1 match</, "a search still says the closed section holds a match");
  const none = render([]);
  assert.doesNotMatch(none, /aria-expanded/);
  assert.equal([...none.matchAll(/class="tm-node /g)].length, 3);
});

test("the palette offers the four views when the host can open them", () => {
  const ran = [];
  const base = { togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {} };
  const commands = appCommands({ ...base, openTaskMap: (view) => ran.push(view) });
  const map = commands.filter((c) => c.id.startsWith("taskmap."));
  assert.deepEqual(map.map((c) => c.title), ["Show dependency tree", "Show Kanban board", "Show task grid", "Show tasks by device"]);
  for (const c of map) c.run({ hasProject: true });
  assert.deepEqual(ran, ["tree", "board", "grid", "devices"]);
  assert.equal(map[0].enabled({ modalOpen: false, paletteOpen: false, hasProject: false }), false, "needs a project");
  assert.equal(appCommands(base).some((c) => c.id.startsWith("taskmap.")), false);
});
