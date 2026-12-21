// KAI-191: cluster nodes in the desktop app. The Device box lists a desktop's SSH nodes under it, a
// launch names the node in provider_options and stays with this Mac's kairosd, the capacity panel
// shows that node's load under its own name, and Open screen goes through node.screen.open.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { capacityFeedFor, capacityNote, CapacityFeed, NODE_RETRY_MS, nodeAdvice, parseCapacity } from "../dist/renderer/capacity/model.js";
import { CapacityPanel, CapacityPanelView } from "../dist/renderer/capacity/CapacityPanel.js";
import { nodePlan, profilePlan, rememberedChoices, placedLaunchBody } from "../dist/renderer/launch-options.js";
import { ListModel } from "../dist/renderer/load.js";
import { NodeScreensView } from "../dist/renderer/nodes/NodeScreens.js";
import { openNodeScreen, parseNodeScreens, readNodeScreens } from "../dist/renderer/nodes/node-status.js";
import { choiceKey, chosenNode, defaultDevice, LaunchDeviceField, launchTarget, nextRow, nodeHost, nodeKey, nodeLaunchText, parseLaunchDevices } from "../dist/renderer/queue/LaunchDevices.js";
import { launchInput } from "../dist/renderer/queue/launch-schedule.js";
import { AgentLaunchFields, NewAgentSheet, NewTaskSheet } from "../dist/renderer/queue/Sheets.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";
import { settle } from "./workbench-fakes.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const node = (patch = {}) => ({ node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null, ...patch });
const DEVICES = {
  tailscale: { state: "running", note: null },
  devices: [
    { device_id: "n1", name: "mac", dns_name: null, os: "macOS", online: true, self: true, last_seen: null, launchable: true, reason: null },
    { device_id: "n2", name: "Gateway MacBook Pro", dns_name: null, os: "macOS", online: true, self: false, last_seen: null, launchable: false, reason: "Shared from another Tailscale account",
      nodes: [node(), node({ node: "build-3", host: "192.0.2.3", launchable: false, reason: "SSH asks for a password" })] },
    { device_id: "n4", name: "studio", dns_name: null, os: "macOS", online: true, self: false, last_seen: null, launchable: true, reason: null, host_id: "01a20000-0000-7000-8000-00000000bbbb",
      nodes: [node({ node: "studio-ssh", gateway: false, host: "192.0.2.4" })] },
  ],
  observed_at: "2026-12-17T21:30:00.000Z",
};
const parsed = () => parseLaunchDevices(DEVICES);
const choice = (key) => {
  const { devices, tailscale } = parsed();
  const picked = chosenNode(devices, key);
  return { state: { phase: "ready", devices, tailscale }, selected: picked?.device ?? defaultDevice(devices, key), node: picked?.node ?? null, refreshes: 0, select() {}, refresh() {} };
};
const CAPACITY = {
  sampled_at: "2026-12-17T21:30:00.000Z", cpu_used_fraction: 0.2, cpu_core_count: 12, memory_used_fraction: 0.4,
  memory_used_bytes: 12_000_000_000, memory_total_bytes: 32_000_000_000, swap_used_bytes: 0, live_agent_count: 2, trend: "steady",
};

test("nodes parse under their desktop, and only a launchable one is chosen", () => {
  const { devices } = parsed();
  assert.equal("nodes" in devices[0], false, "a desktop without nodes carries none");
  assert.deepEqual(devices[1].nodes, [node(), node({ node: "build-3", host: "192.0.2.3", launchable: false, reason: "SSH asks for a password" })]);
  assert.equal(chosenNode(devices, nodeKey("build-2")).node.node, "build-2");
  assert.equal(chosenNode(devices, nodeKey("build-2")).device.deviceId, "n2");
  assert.equal(chosenNode(devices, nodeKey("build-3")), null, "a node ssh cannot use falls back to this Mac");
  assert.equal(chosenNode(devices, "n2"), null, "a device ID never names a node");
  assert.deepEqual(parseLaunchDevices({ devices: [{ device_id: "x", name: "x", nodes: [{}, null, { node: "a" }] }] }).devices.find((d) => d.deviceId === "x").nodes, [{ node: "a", gateway: false, host: "a", launchable: false, reason: null }]);
  assert.equal(choiceKey(choice(nodeKey("build-2"))), "node:build-2", "the remembered choice covers nodes");
  assert.equal(choiceKey(choice("n4")), "n4");
});

test("the Device box: a gateway reads as a heading, its nodes as rows, and one line says what a launch does", () => {
  const html = renderToStaticMarkup(createElement(LaunchDeviceField, { devices: choice(nodeKey("build-2")) }));
  assert.match(html, /class="fq-device-heading">.*Gateway MacBook Pro.*<span>Gateway<\/span><span>Online<\/span>/);
  assert.doesNotMatch(html, /Shared from another Tailscale account/, "not an error");
  assert.equal((html.match(/role="radio"/g) ?? []).length, 5, "two desktops and three nodes; the gateway is no choice");
  assert.equal((html.match(/aria-checked="true"/g) ?? []).length, 1, "one choice across both levels");
  assert.match(html, /aria-checked="true" class="fq-device fq-node on" title="Launch for build-2" tabindex="0"/);
  assert.match(html, /disabled="" class="fq-device fq-node unavailable" title="SSH asks for a password"/);
  assert.match(html, /studio itself, over SSH/);
  assert.match(html, new RegExp(String.raw`The agent runs on this ${THIS_HOST} and sends its heavy work to build-2\.`));
  const terminal = renderToStaticMarkup(createElement(LaunchDeviceField, { devices: choice(nodeKey("build-2")), terminal: true }));
  assert.match(terminal, /The terminal opens on build-2\./);
  assert.doesNotMatch(terminal, new RegExp(`The agent runs on this ${THIS_HOST}`));
  const here = renderToStaticMarkup(createElement(LaunchDeviceField, { devices: choice("n1"), bridge: new FakeBridge() }));
  assert.doesNotMatch(here, /fq-node-launch|fq-node-screens/, "nothing about nodes while a device is chosen");
  assert.equal(nodeLaunchText("build-2", true), "The terminal opens on build-2.");
});

test("arrow keys cross both levels and wrap", () => {
  assert.equal(nextRow("ArrowDown", 0, 4), 1);
  assert.equal(nextRow("ArrowRight", 3, 4), 0);
  assert.equal(nextRow("ArrowUp", 0, 4), 3);
  assert.equal(nextRow("ArrowLeft", 2, 4), 1);
  assert.equal(nextRow("ArrowDown", -1, 4), 0);
  assert.equal(nextRow("Home", 2, 4), 0);
  assert.equal(nextRow("End", 0, 4), 3);
  assert.equal(nextRow("Enter", 0, 4), null);
  assert.equal(nextRow("ArrowDown", 0, 0), null);
});

test("a launch for a node keeps this Mac's bridge and names the node; another Mac still routes", () => {
  const bridge = new FakeBridge();
  const target = launchTarget(bridge, choice(nodeKey("build-2")));
  assert.equal(target.remote, false);
  assert.equal(target.bridge, bridge, "this Mac's kairosd, never owner.request");
  assert.equal(target.node, "build-2");
  const overSsh = launchTarget(bridge, choice(nodeKey("studio-ssh")));
  assert.deepEqual([overSsh.remote, overSsh.node], [false, "studio-ssh"], "a node at a peer Mac is still SSH");
  assert.equal(launchTarget(bridge, choice("n4")).remote, true);
  assert.equal(launchTarget(bridge, choice("n1")).node, undefined);

  const plan = profilePlan("claude", rememberedChoices("claude"), "build it");
  const named = nodePlan(plan, "build-2");
  assert.equal(nodePlan(plan, undefined), plan, "this Mac's launch is unchanged");
  assert.deepEqual(named.options, { ...plan.options, node: "build-2" });
  assert.equal(placedLaunchBody("c", "p", "build it", named, { cols: 80, rows: 24 }).provider_options.node, "build-2");
  assert.equal(nodePlan(profilePlan("shell", rememberedChoices("shell"), ""), "build-2").options.node, "build-2");
  const scheduled = launchInput("t", "Build", "build it", { fireAtMs: Date.parse("2026-12-18T02:00:00Z"), repeatEveryMs: null }, named);
  assert.equal(scheduled.provider_options.node, "build-2", "a scheduled launch keeps the node");
  assert.equal("start_args" in scheduled.provider_options, false);
});

test("Shell says where it opens", () => {
  const choices = { profile: "shell", choices: rememberedChoices("shell"), choose() {}, setChoices() {} };
  assert.match(renderToStaticMarkup(createElement(AgentLaunchFields, { choices, node: "build-2" })), /Shell opens a login shell on build-2/);
  assert.match(renderToStaticMarkup(createElement(AgentLaunchFields, { choices })), /agent&#x27;s worktree/);
});

class ManualTimers {
  constructor() { this.pending = new Map(); this.next = 1; }
  set(fn, ms) { const id = this.next++; this.pending.set(id, { fn, ms }); return id; }
  clear(id) { this.pending.delete(id); }
}

test("one capacity feed per target; a stopped node feed sends nothing and forgets its reading", async () => {
  const bridge = new FakeBridge();
  assert.equal(capacityFeedFor(bridge, "build-2"), capacityFeedFor(bridge, "build-2"));
  assert.notEqual(capacityFeedFor(bridge, "build-2"), capacityFeedFor(bridge));
  assert.notEqual(capacityFeedFor(bridge, "build-2"), capacityFeedFor(bridge, "build-3"));
  assert.equal(bridge.calls.length, 0, "an unused feed sends nothing");

  const timers = new ManualTimers();
  const calls = [];
  let hold = null;
  const feed = new CapacityFeed(async (type, body) => { calls.push({ type, body }); if (hold !== null) await hold; return CAPACITY; }, { timers, node: "build-2" });
  const off = feed.subscribe(() => {});
  await settle();
  assert.deepEqual(calls, [{ type: "capacity.get", body: { node: "build-2" } }], "the node's sample, and never this Mac's tokens");
  assert.equal(feed.getSnapshot().snapshot.cpuCoreCount, 12);
  assert.deepEqual([...timers.pending.values()].map((t) => t.ms), [2_000]);
  off();
  assert.equal(timers.pending.size, 0);
  assert.equal(feed.getSnapshot().snapshot, null, "an old reading never shows as current");
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  feed.subscribe(() => {})();
  release();
  await settle();
  assert.equal(feed.getSnapshot().snapshot, null, "an answer that lands after the choice changed is dropped");
  assert.equal(timers.pending.size, 0);
});

test("an unreachable node says so plainly, drops its figures, and is asked again less often", async () => {
  const timers = new ManualTimers();
  let down = false;
  const feed = new CapacityFeed(async () => { if (down) throw Object.assign(new Error("ssh: timed out"), { code: "E_NODE_UNREACHABLE" }); return CAPACITY; }, { timers, node: "build-2" });
  feed.subscribe(() => {});
  await settle();
  down = true;
  await feed.sample();
  assert.equal(feed.getSnapshot().note, "Kairos cannot reach build-2 over SSH, so its load is unknown.");
  assert.equal(feed.getSnapshot().snapshot, null);
  assert.ok([...timers.pending.values()].some((t) => t.ms === NODE_RETRY_MS));
  assert.equal(capacityNote(Object.assign(new Error("x"), { code: "E_INVALID_ARGUMENT" }), "build-2").stop, true, "an older kairosd");
});

test("the panel leads with the node's name and words its advice for the node", () => {
  const { snapshot, trend } = parseCapacity(CAPACITY, 5_000);
  for (const [cpu, words] of [[0.2, /build-2 has room/], [0.75, /build-2 can take one more/], [0.95, /build-2 is saturated/]]) {
    const advice = nodeAdvice("build-2", { ...snapshot, cpuUsedFraction: cpu }, trend);
    assert.match(advice.tips[0], words);
    assert.doesNotMatch(advice.tips.join(" "), /this Mac|agent|token/);
    assert.match(advice.tips.at(-1), /2 Kairos jobs are running on build-2\./);
  }
  const state = { snapshot: { ...snapshot, tokensLast5Hours: 0 }, trend, advice: nodeAdvice("build-2", snapshot, trend), tipIndex: 0, note: null };
  const html = renderToStaticMarkup(createElement(CapacityPanelView, { state, node: "build-2", scheduledCount: 2 }));
  assert.match(html, /aria-label="Capacity estimate for build-2"/);
  assert.match(html, /class="capacity-node" title="build-2">build-2<\/span><span class="capacity-headline">Comfortable</);
  assert.match(html, /2 Kairos jobs/);
  assert.doesNotMatch(html, /2 live|scheduled/);
  const bridge = new FakeBridge();
  assert.match(renderToStaticMarkup(createElement(CapacityPanel, { bridge, node: "build-2" })), /Reading build-2…/);
  const other = renderToStaticMarkup(createElement(CapacityPanel, { bridge, otherMac: "studio" }));
  assert.match(other, /Kairos does not read studio&#x27;s load\./);
  assert.doesNotMatch(other, /capacity-meter/);
});

test("New Agent has the capacity panel too, only while Settings turns it on", (t) => {
  t.after(() => viewPrefs.update({ capacityPanel: false }));
  const bridge = new FakeBridge();
  const render = () => renderToStaticMarkup(createElement(NewAgentSheet, { bridge, task: taskView(), onClose() {}, onLaunched() {}, onPhase() {} }));
  assert.doesNotMatch(render(), /capacity-panel/);
  viewPrefs.update({ capacityPanel: true });
  const on = render();
  assert.ok(on.indexOf("capacity-panel") > -1 && on.indexOf("capacity-panel") < on.indexOf("<form"), "at the top of New Agent");
  assert.match(renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {} })), /capacity-panel/);
});

const STATUS = { node: "build-2", reachable: true, note: null, screens: [
  { label: "build-2", kind: "node", port: 5900, available: false, note: "Screen Sharing allows admins only" },
  { label: "ubuntu", kind: "vm", port: 5901, available: true, note: null },
  { label: "broken" },
] };

test("node.status becomes the Screens list, or one sentence", async () => {
  const bridge = new FakeBridge();
  bridge.on("node.status", async () => STATUS);
  const state = await readNodeScreens(bridge, "build-2");
  assert.deepEqual(bridge.calls, [{ type: "node.status", body: { node: "build-2" } }]);
  assert.deepEqual(state.screens.map((s) => [s.label, s.available]), [["build-2", false], ["ubuntu", true]]);
  const html = renderToStaticMarkup(createElement(NodeScreensView, { node: "build-2", state, opening: null, message: null, onOpen() {} }));
  assert.match(html, /aria-label="Open screen: build-2" disabled="" title="Screen Sharing allows admins only"/);
  assert.match(html, /fq-device-detail">Screen Sharing allows admins only</, "the note is readable, not only a tooltip");
  assert.match(html, /aria-label="Open screen: ubuntu" title="Control ubuntu in Screen Sharing"/);
  assert.deepEqual(parseNodeScreens("build-2", { reachable: false, note: "Timed out", screens: [] }), { phase: "failed", note: "Timed out" });
  bridge.on("node.status", async () => Object.assign(new Error("x"), { code: "E_NODE_UNREACHABLE" }));
  assert.equal((await readNodeScreens(bridge, "build-2")).note, "Kairos cannot reach build-2 over SSH right now.");
  bridge.on("node.status", async () => Object.assign(new Error("x"), { code: "E_UNKNOWN_TYPE" }));
  assert.match((await readNodeScreens(bridge, "build-2")).note, /Update Kairos/);
});

test("Open screen asks for the tunnel, then opens exactly the address kairosd answered", async () => {
  const bridge = new FakeBridge();
  const opened = [];
  bridge.shell = { openExternal: async (url) => { opened.push(url); } };
  bridge.on("node.screen.open", async () => ({ url: "vnc://127.0.0.1:52291", local_port: 52291, reused: false }));
  const ubuntu = { label: "ubuntu", kind: "vm", port: 5901, available: true, note: null };
  assert.equal(await openNodeScreen(bridge, "build-2", ubuntu), null);
  assert.deepEqual(opened, ["vnc://127.0.0.1:52291"]);
  const { command_id, ...body } = bridge.calls[0].body;
  assert.match(command_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(body, { node: "build-2", port: 5901 });
  bridge.on("node.screen.open", async () => Object.assign(new Error("x"), { code: "E_NODE_UNREACHABLE" }));
  assert.match(await openNodeScreen(bridge, "build-2", ubuntu), /cannot reach build-2/);
  assert.equal(opened.length, 1, "nothing opens after a refusal");
  delete bridge.shell;
  assert.match(await openNodeScreen(bridge, "build-2", ubuntu), /only in the Kairos app/);
});

test("KAI-191: a node with a linked Kairos runs the launch itself, and the sheet says why when it cannot", () => {
  const link = { state: "connected", note: null, host_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002", launch_reason: null };
  const read = (over) => parseLaunchDevices({ tailscale: { state: "running", note: null }, devices: [
    { device_id: "local", name: "Mine", os: "macOS", online: true, self: true, launchable: true },
    { device_id: "gw", name: "Gateway", os: "macOS", online: true, self: false, launchable: false, nodes: [{ node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null, ...(over === null ? {} : { link: { ...link, ...over } }) }] },
  ] }).devices[1].nodes[0];
  const calls = [];
  const bridge = { ksp: { call: (type, body) => { calls.push([type, body]); } } };
  const target = (node) => launchTarget(bridge, { state: { phase: "ready", devices: [], tailscale: { state: "running", note: null } }, selected: { self: true }, node });

  const there = target(read({}));
  assert.deepEqual([there.remote, there.hostId, there.name, there.node], [true, link.host_id, "build-2", "build-2"]);
  there.bridge.ksp.call("session.create", { command_id: "c1" });
  assert.equal(calls[0][0], "owner.request");
  assert.equal(calls[0][1].host_id, link.host_id);
  assert.match(nodeLaunchText("build-2", false, read({})), /^The agent runs on build-2, in its own worktree there\.$/);

  for (const [over, why] of [[null, null], [{ launch_reason: "It has no clone there" }, /It has no clone there\.$/], [{ state: "waiting_for_approval", note: "Approve it." }, /Approve it\.$/], [{ state: "connecting" }, /connecting to it\.$/], [{ state: "new-state" }, null]]) {
    const node = read(over);
    assert.equal(nodeHost(node), null);
    assert.deepEqual({ remote: target(node).remote, node: target(node).node }, { remote: false, node: "build-2" });
    const text = nodeLaunchText("build-2", false, node);
    assert.match(text, /sends its heavy work to build-2\./);
    if (why === null) assert.doesNotMatch(text, /Not in Kairos/); else assert.match(text, why);
  }
});
