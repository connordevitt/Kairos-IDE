// KAI-306: the device menu at the top of Settings and the page behind each kind of device: whose
// settings are on screen, what a phone's page lets you change, and another Mac over the peer link.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { capital, THIS_HOST } from "@kairos/domain/host";
import { SettingsPage } from "../dist/renderer/settings/SettingsPage.js";
import { styledSnapshot } from "../dist/renderer/settings/appearance-editor.js";
import { DevicePicker } from "../dist/renderer/settings/device/DevicePicker.js";
import { NodeSettings } from "../dist/renderer/settings/device/NodeSettings.js";
import { ComputerSettingsStore } from "../dist/renderer/settings/device/computer-store.js";
import { LostSaves } from "../dist/renderer/settings/device/saves.js";
import { PatchQueue } from "../dist/renderer/settings/device/patch-queue.js";
import { peerProblem, peerSettingsBridge } from "../dist/renderer/settings/device/peer-bridge.js";
import { PhoneSettingsView, waitingText } from "../dist/renderer/settings/device/PhoneSettings.js";
import { parseRecord, PhoneSettingsStore } from "../dist/renderer/settings/device/phone-store.js";
import { goneText, settingsTargets, targetGroups, whoseSettings } from "../dist/renderer/settings/device/targets.js";
import { AgentConfigsTab } from "../dist/renderer/settings/sections/AgentConfigsTab.js";
import { AppearanceTab } from "../dist/renderer/settings/sections/AppearanceTab.js";
import { GeneralTab } from "../dist/renderer/settings/sections/GeneralTab.js";
import { HarnessTab } from "../dist/renderer/settings/sections/HarnessTab.js";
import { saveCoreSettings } from "../dist/renderer/api/core-agents.js";
import { DEFAULT_APPEARANCE_SNAPSHOT } from "../dist/renderer/theme/appearance-sync.js";
import { FakeBridge } from "./fake-bridge.mjs";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const OWN = { "terminal.line_breaks": "wrap", "terminal.text_size": 13, "terminal.gpu": true, "appearance.separate": false };
const html = (component, props) => renderToStaticMarkup(createElement(component, props));
const listModel = { current: { projects: [], selectedProjectId: null }, subscribe: () => () => {} };
const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
const titles = (markup) => [...markup.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]);

const SYNC = {
  phones: [
    { deviceId: "a", label: "Phone A", lastSeenAt: null, connected: true },
    { deviceId: "b", label: "Phone B", lastSeenAt: "2026-12-18T10:00:00.000Z", connected: false },
  ],
  status: { hosts: [
    { hostId: "h0", kind: "this", label: "Desk", online: true, lastSeenAt: null },
    { hostId: "h1", kind: "mac", label: "Mini", online: true, lastSeenAt: null },
    { hostId: "h2", kind: "mac", label: "Laptop", online: false, lastSeenAt: "2026-12-17T12:00:00.000Z" },
  ] },
};
const node = (name, launchable, reason = null) => ({ node: name, gateway: true, host: name, launchable, reason });
const DEVICES = [{ deviceId: "local", nodes: [node("n1", true)] }, { deviceId: "x", nodes: [node("n1", true), node("n2", false, "unreachable")] }, { deviceId: "y" }];
const targets = settingsTargets(SYNC, DEVICES, NOW);

// ---------------------------------------------------------------- the menu

test("the menu: this Mac first, then phones, other Macs and nodes, each with its state; each node once", () => {
  assert.deepEqual(targets.map((t) => t.key), ["this", "phone:a", "phone:b", "host:h1", "host:h2", "node:n1", "node:n2"]);
  const menu = html(DevicePicker, { targets, value: "phone:b", onChange() {} });
  assert.match(menu, /<select aria-label="Show settings for">/, "a native select: keyboard and type-ahead come with it");
  assert.deepEqual([...menu.matchAll(/<optgroup label="(.*?)"/g)].map((m) => m[1].replaceAll("&amp;", "&")), targetGroups(targets).map((g) => g.title));
  assert.match(menu, /<option value="phone:b" selected="">Phone B \(not connected, last seen 2 h ago\)<\/option>/);
  assert.match(menu, /<option value="host:h2">Laptop \(offline, last seen yesterday\)<\/option>/);
  assert.match(menu, /<option value="node:n2">n2 \(unreachable\)<\/option>/);
  assert.doesNotMatch(html(DevicePicker, { targets: settingsTargets(null, [], NOW), value: "this", onChange() {} }), /optgroup/, "nothing paired: this Mac alone");
});

test("Settings opens on this Mac, names it in the menu, and adds no line about another device", () => {
  const page = html(SettingsPage, { bridge: new FakeBridge(), model: listModel, intents: {}, onClose() {} });
  assert.match(page, /role="region" aria-label="Settings"/);
  assert.match(page, /<option value="this" selected="">This /);
  assert.ok(page.indexOf("Show settings for") < page.indexOf('role="tablist"'), "above the tabs");
  assert.doesNotMatch(page, /settings-whose/);
});

test("another device is always named, and one that left the list says so", () => {
  const said = Object.fromEntries(targets.map((t) => [t.key, whoseSettings(t)]));
  assert.equal(said.this, null);
  for (const [key, label] of [["phone:a", "Phone A"], ["host:h1", "Mini"], ["node:n1", "n1"]]) assert.ok(said[key].includes(label), key);
  assert.match(said["host:h1"], /saved on Mini, not on this/);
  assert.match(goneText("Phone A"), /^Phone A is no longer listed, so this .* settings are shown\.$/);
});

// ---------------------------------------------------------------- a phone

const record = (over = {}) => ({ connected: true, reportedAt: "2026-12-18T11:00:00.000Z", values: OWN, pending: {}, ...over });
const phonePage = (rec, over = {}) => html(PhoneSettingsView, { label: "Phone A", record: rec, wanted: { ...rec.values, ...rec.pending }, waiting: Object.keys(rec.pending), change() {}, onShowThis() {}, ...over });

test("a phone's page: its own settings are controls, the shared ones are only named", () => {
  const page = phonePage(record());
  assert.deepEqual(titles(page).map((t) => t.replace(/this (Mac|PC|computer)$/, "this host")), ["Mobile companion device", "Terminals on this phone", "Theme on this phone", "Shared with this host"]);
  assert.match(page, /Phone A is connected\. Changes apply on it at once\./);
  assert.match(page, /role="radiogroup" aria-label="Line breaks"/);
  assert.match(page, /aria-label="Wrapped text size"/);
  assert.match(page, /aria-label="Separate theme"/);
  const shared = page.slice(page.indexOf('aria-label="Shared with'));
  assert.match(shared, /Agent permissions/);
  assert.doesNotMatch(shared, /<select|<input/, "no shared setting looks like the phone's own");
  assert.doesNotMatch(page, /aria-label="Background"/, "its look is this Mac's while Separate theme is off");
});

test("with Separate theme on, the appearance cards show the phone's values, not this window's", () => {
  const values = { ...OWN, "appearance.separate": true, "appearance.theme": "light", "appearance.view_style": "maximal" };
  const page = phonePage(record({ values }));
  assert.match(page, /aria-checked="true"[^>]*>☀︎ Light</);
  assert.match(page, /How Kairos looks on Phone A/);
  assert.match(page, /How agent terminals look on Phone A/);
  assert.equal((page.match(/aria-label="Use GPU/g) ?? []).length, 1, "GPU rendering once, in the phone's own card");
  // Turned on from here while the phone is away: its theme is not known yet, so no controls for it.
  const waiting = phonePage(record({ connected: false, pending: { "appearance.separate": true } }));
  assert.match(waiting, /appears here once it has turned this on/);
  assert.doesNotMatch(waiting, /aria-label="Background"/);
});

test("an offline phone: the page says when changes apply, and names those that wait", () => {
  assert.match(phonePage(record({ connected: false })), /not connected\. Changes you make here apply when it next connects\./);
  const page = phonePage(record({ connected: false, pending: { "terminal.text_size": 16, "appearance.theme": "dark", "appearance.accent": "pastel" } }));
  assert.match(page, /Saved\. Applies when Phone A next connects: wrapped text size, theme and colors\./);
  assert.match(page, /<option value="16" selected="">16 px<\/option>/, "the control shows what was chosen");
  assert.equal(waitingText(["terminal.gpu", "terminal.line_breaks"]), "GPU rendering, line breaks");
});

test("a phone that never reported gets the update state and no controls", () => {
  for (const connected of [true, false]) {
    const page = phonePage(record({ connected, reportedAt: null, values: {} }));
    assert.deepEqual(titles(page), ["Update the Kairos app on Phone A"]);
    assert.match(page, /[Ii]nstall the current app on it/);
    assert.doesNotMatch(page, /<select|<input|<button/);
  }
});

const wire = (over = {}) => ({ device_id: "a", connected: false, reported_at: "2026-12-18T11:00:00.000Z", values: OWN, pending: [], revision: 0, ...over });

test("the phone's record: quick changes go out as one save, show at once, and wait for the phone", async () => {
  const bridge = new FakeBridge();
  bridge.on("settings.device.get", () => wire());
  bridge.on("settings.device.update", ({ changes }) => wire({ revision: 1, pending: Object.entries(changes).map(([key, value]) => ({ key, value, set_at: "2026-12-18T12:00:00.000Z" })) }));
  const store = new PhoneSettingsStore(bridge, { deviceId: "a", label: "Phone A" }, { delayMs: 1, lost: new LostSaves() });
  const stop = store.start();
  await settle();
  store.change({ "terminal.text_size": 14 });
  store.change({ "terminal.text_size": 15 });
  assert.equal(store.wanted["terminal.text_size"], 15, "shown before it is saved");
  assert.deepEqual([store.current.saving, store.waiting], [true, []], "not called saved until it is");
  await settle();
  const saves = bridge.callsOf("settings.device.update");
  assert.deepEqual(saves.map((c) => [c.body.device_id, c.body.changes]), [["a", { "terminal.text_size": 15 }]]);
  assert.deepEqual([store.waiting, store.current.message, store.current.saving], [["terminal.text_size"], "Saved", false]);
  // The phone applied it: kairosd announces the report, and the page reads again.
  bridge.on("settings.device.get", () => wire({ values: { ...OWN, "terminal.text_size": 15 } }));
  bridge.event("load-1", "settings.device.changed", { device_id: "other", cause: "report" });
  await settle();
  assert.equal(store.waiting.length, 1, "another phone's report is not this one's");
  bridge.event("load-1", "settings.device.changed", { device_id: "a", cause: "report" });
  await settle();
  assert.deepEqual([store.waiting, store.wanted["terminal.text_size"]], [[], 15]);
  stop();
  assert.equal(bridge.listeners.size, 0);
});

test("a refused change returns to the saved value with the reason", async () => {
  const bridge = new FakeBridge();
  bridge.on("settings.device.get", () => wire());
  bridge.on("settings.device.update", () => new Error("this phone was unpaired"));
  const store = new PhoneSettingsStore(bridge, { deviceId: "a", label: "Phone A" }, { delayMs: 1, lost: new LostSaves() });
  store.start();
  await settle();
  store.change({ "terminal.gpu": false });
  await settle();
  assert.equal(store.wanted["terminal.gpu"], true);
  assert.equal(store.current.message, "Not saved: this phone was unpaired");
  assert.equal(parseRecord({ nonsense: 1 }), null);
});

test("leaving the page sends the last change; saves never overlap", async () => {
  const sent = [];
  let release;
  const queue = new PatchQueue(async (patch) => { sent.push(patch); await new Promise((resolve) => { release = resolve; }); }, 10_000);
  queue.add({ a: 1 });
  const done = queue.flush();
  queue.add({ a: 2, b: 3 });
  await queue.flush();
  assert.deepEqual([sent, queue.unsaved], [[{ a: 1 }], { a: 2, b: 3 }]);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await done;
  assert.deepEqual([sent, queue.unsaved], [[{ a: 1 }, { a: 2, b: 3 }], {}]);
});

// ---------------------------------------------------------------- another Mac, and a node

test("another Mac's settings travel through owner.request, and nothing else does", async () => {
  const bridge = new FakeBridge();
  bridge.on("owner.request", () => ({ settings: {}, malformed: false }));
  const peer = peerSettingsBridge(bridge, "h1", "Mini");
  await saveCoreSettings(peer, { "capture.enabled": false });
  const [{ body }] = bridge.callsOf("owner.request");
  assert.deepEqual([body.host_id, body.type, body.body.changes], ["h1", "settings.update", { "capture.enabled": false }]);
  assert.equal(body.command_id, body.body.command_id, "one command, so a retry is the same change");
  await assert.rejects(peer.ksp.call("cleaner.report", {}), { code: "E_UNAVAILABLE" });
  assert.equal(bridge.calls.length, 1, "this Mac's own rows are never asked in its place");
  assert.equal(peerProblem({ code: "E_OWNER_UNAVAILABLE", message: "Mini offline, last seen 2h ago" }, "Mini"), "Mini offline, last seen 2h ago");
  assert.match(peerProblem({ code: "E_ROLE_FORBIDDEN", message: "x" }, "Mini"), /^Update Kairos on Mini/);
});

test("another Mac's tabs: its saved settings are controls; what only its own app holds is named, never shown", () => {
  const ctx = {
    bridge: peerSettingsBridge(new FakeBridge(), "h1", "Mini"), model: listModel, intents: {}, malformed: false, disabled: false,
    settings: { "appearance.theme": "light", "permissions.claude": "bypass" }, change() {}, openAnalytics() {}, close() {}, otherDevice: "Mini",
  };
  const agents = html(AgentConfigsTab, { ctx });
  assert.deepEqual(titles(agents), ["Permissions", "Kairos sandboxing", "Set on Mini itself"]);
  assert.match(agents, /Provider sign-in/);
  const look = html(AppearanceTab, { ctx });
  assert.match(look, /aria-checked="true"[^>]*>☀︎ Light</, "its theme, not this window's");
  assert.deepEqual(titles(look), ["Appearance", "Task appearance", "Capacity and scheduling", "Terminal", "Set on Mini itself"]);
  assert.doesNotMatch(look, /Use GPU rendering/);
  const general = html(GeneralTab, { ctx });
  assert.deepEqual(titles(general), [`${capital(THIS_HOST)} restarts`, "Database backup", "Idle agents", "Notifications", "Set on Mini itself"]);
  assert.match(general, /<th scope="col">Mini<\/th>/, "the banner column names that Mac");
  assert.doesNotMatch(general.slice(0, general.indexOf("Set on Mini itself")), /[Tt]his (Mac|PC|computer)/);
  const harness = html(HarnessTab, { ctx });
  assert.deepEqual(titles(harness).slice(-1), ["Set on Mini itself"]);
  assert.doesNotMatch(harness, /Edit in Review|Clean up tasks|QChat position"/);
});

test("Style on another device changes what it changes here", () => {
  const minimal = styledSnapshot(DEFAULT_APPEARANCE_SNAPSHOT, "minimal");
  assert.deepEqual([minimal.viewStyle, minimal.taskLayout, minimal.taskView, minimal.supervisePanes, minimal.capacityPanel], ["minimal", "minimal", "maximal", "minimal", false], "KAI-334: Minimal keeps cards expanded");
  assert.equal(styledSnapshot(minimal, "maximal").capacityPanel, true);
  assert.deepEqual(styledSnapshot(minimal, "custom"), { ...minimal, viewStyle: "custom" });
});

test("a node says it has no Kairos settings and whose its agents use", () => {
  assert.match(html(NodeSettings, { bridge: new FakeBridge(), node: "n1" }), /n1 has no settings of its own.*use its settings/s);
});

// ---------------------------------------------------------------- saves that fail

const MINI = { hostId: "h1", label: "Mini" };
const offline = () => Object.assign(new Error("Mini offline, last seen just now"), { code: "E_OWNER_UNAVAILABLE" });
const held = () => { let release; const wait = new Promise((resolve) => { release = resolve; }); return { wait, release }; };

test("another Mac: a save that fails, with a failed reread, shows what that Mac had when last read", async () => {
  const bridge = new FakeBridge();
  bridge.on("owner.request", () => ({ settings: { "permissions.claude": "ask" }, malformed: false }));
  const store = new ComputerSettingsStore(bridge, MINI, { delayMs: 1, lost: new LostSaves() });
  store.start();
  await settle();
  bridge.on("owner.request", offline);
  store.change({ "permissions.claude": "bypass" });
  assert.deepEqual([store.current.settings["permissions.claude"], store.current.saving], ["bypass", true], "shown at once while it is being saved");
  await settle();
  assert.deepEqual({ ...store.current, settings: store.current.settings["permissions.claude"] },
    { settings: "ask", malformed: false, problem: "Mini offline, last seen just now", saving: false, message: "Not saved: Mini offline, last seen just now" });
  // A change still being saved when a reread fails is not called that Mac's setting either.
  bridge.on("owner.request", () => ({ settings: { "permissions.claude": "ask" }, malformed: false }));
  await store.load();
  const save = held();
  bridge.on("owner.request", async ({ type }) => { if (type === "settings.update") await save.wait; return offline(); });
  store.change({ "permissions.claude": "bypass" });
  await settle();
  await store.load();
  assert.deepEqual([store.current.settings["permissions.claude"], store.current.saving], ["ask", true]);
  save.release();
  await settle();
  assert.equal(store.current.saving, false);
});

test("Saved shows only when nothing is unsaved, and never hides a change that failed", async () => {
  const bridge = new FakeBridge();
  const saves = [held(), held()];
  let n = 0;
  let fail = false;
  bridge.on("owner.request", async ({ type, body }) => {
    if (type === "settings.get") return { settings: {}, malformed: false };
    const first = n === 0;
    await saves[n++]?.wait;
    return first && fail ? new Error("refused") : { settings: body.changes, malformed: false };
  });
  const store = new ComputerSettingsStore(bridge, MINI, { delayMs: 1, lost: new LostSaves() });
  store.start();
  await settle();
  for (const failing of [false, true]) {
    fail = failing; n = 0; saves[0] = held(); saves[1] = held();
    store.change({ "capture.enabled": true });
    await settle();
    store.change({ "activity.enabled": false });
    saves[0].release();
    await settle();
    assert.deepEqual([store.current.saving, store.current.message], [true, null], "one of two is answered");
    saves[1].release();
    await settle();
    assert.deepEqual([store.current.saving, store.current.message], [false, failing ? "Not saved: refused" : "Saved"]);
  }
});

test("a save that fails after its page is left is reported with the device's name; one that works is not", async () => {
  for (const works of [true, false]) {
    const bridge = new FakeBridge();
    bridge.on("settings.device.get", () => wire());
    bridge.on("settings.device.update", () => (works ? wire({ revision: 1 }) : new Error("this phone was unpaired")));
    const lost = new LostSaves();
    const store = new PhoneSettingsStore(bridge, { deviceId: "a", label: "Phone A" }, { delayMs: 10_000, lost });
    const leave = store.start();
    await settle();
    store.change({ "terminal.gpu": false });
    leave();
    await settle();
    assert.equal(bridge.callsOf("settings.device.update").length, 1, "leaving sends it at once");
    assert.deepEqual(lost.current, works ? [] : [{ device: "Phone A", reason: "this phone was unpaired" }]);
  }
});

test("a failure is dropped once later saves cover every setting in it, on the page and in the notice", async () => {
  for (const { left, later, kept } of [
    { left: false, later: { "terminal.gpu": true, "terminal.text_size": 16 }, kept: false },
    { left: true, later: { "terminal.gpu": true, "terminal.text_size": 16 }, kept: false },
    { left: false, later: { "terminal.gpu": true }, kept: true },
    { left: true, later: { "terminal.gpu": true }, kept: true },
  ]) {
    const bridge = new FakeBridge();
    const first = held();
    let n = 0;
    bridge.on("settings.device.get", () => wire());
    bridge.on("settings.device.update", async () => { if (n++ > 0) return wire({ revision: 1 }); await first.wait; return new Error("no answer"); });
    const lost = new LostSaves();
    const store = new PhoneSettingsStore(bridge, { deviceId: "a", label: "Phone A" }, { delayMs: 1, lost });
    const leave = store.start();
    await settle();
    store.change({ "terminal.gpu": false, "terminal.text_size": 15 });
    await settle();
    store.change(later);
    if (left) leave();
    first.release();
    await settle();
    const what = JSON.stringify({ left, later });
    assert.equal(n, 2, what);
    assert.equal(store.current.message, kept ? "Not saved: no answer" : "Saved", what);
    assert.deepEqual(lost.current, left && kept ? [{ device: "Phone A", reason: "no answer" }] : [], what);
  }
});
