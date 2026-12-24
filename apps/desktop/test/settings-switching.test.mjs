// KAI-306: the real Settings page, mounted, while the user switches device: whose values show, that a
// change made just before switching is sent to its own device, and that its failure is still reported.
import assert from "node:assert/strict";
import { test } from "node:test";
import { choose, installFakeDom } from "./fake-dom.mjs";
import { FakeBridge } from "./fake-bridge.mjs";

const document = installFakeDom();
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SettingsPage } = await import("../dist/renderer/settings/SettingsPage.js");
const { LostSavesNotice } = await import("../dist/renderer/settings/device/LostSavesNotice.js");
const { lostSaves } = await import("../dist/renderer/settings/device/saves.js");
const { saveSettingsTab } = await import("../dist/renderer/settings/model.js");

const PHONE = { "terminal.line_breaks": "wrap", "terminal.text_size": 13, "terminal.gpu": true, "appearance.separate": false };
const phone = (deviceId, label) => ({ deviceId, label, lastSeenAt: null, connected: true });
const mac = (hostId, label) => ({ hostId, kind: "mac", label, online: true, lastSeenAt: null });
const view = { phones: [phone("a", "Phone A"), phone("b", "Phone B")], status: { hosts: [mac("h1", "Mini"), mac("h2", "Laptop")] } };
const sync = { current: view, subscribe: () => () => {}, watch: () => () => {}, start: () => () => {} };
const model = { current: { projects: [], tasks: [], selectedProjectId: null }, subscribe: () => () => {}, onEvent: () => () => {} };

async function until(what, read) {
  for (let i = 0; i < 400; i++) { const value = read(); if (value) return value; await new Promise((resolve) => setTimeout(resolve, 5)); }
  assert.fail(`never: ${what}`);
}

/** Settings as the app shows it, with the app's notice beside it. `settings` holds what each device has saved. */
async function open(t) {
  const settings = { this: { "permissions.claude": "ask" }, h1: { "permissions.claude": "ask" }, h2: { "permissions.claude": "plan" }, a: { ...PHONE }, b: { ...PHONE, "terminal.text_size": 17 } };
  const saves = [];
  const refuse = new Map();
  const save = (device, changes) => { saves.push([device, changes]); if (refuse.has(device)) return refuse.get(device); Object.assign(settings[device], changes); return null; };
  const bridge = new FakeBridge();
  const record = (id) => ({ device_id: id, connected: true, reported_at: "2026-12-18T11:00:00.000Z", values: settings[id], pending: [], revision: 0 });
  const computer = (id) => ({ settings: { ...settings[id] }, malformed: false });
  bridge.on("settings.get", () => computer("this"));
  bridge.on("settings.update", ({ changes }) => save("this", changes) ?? computer("this"));
  bridge.on("owner.request", ({ host_id: id, type, body }) => (type === "settings.update" ? save(id, body.changes) : refuse.get(id) ?? null) ?? computer(id));
  bridge.on("settings.device.get", ({ device_id: id }) => record(id));
  bridge.on("settings.device.update", ({ device_id: id, changes }) => save(id, changes) ?? record(id));
  const node = { node: "n1", gateway: true, host: "n1", launchable: true, reason: null };
  bridge.on("launch.devices", () => ({ devices: [{ device_id: "local", name: "Desk", dns_name: null, os: "macOS", online: true, self: true, last_seen: null, launchable: true, reason: null, nodes: [node] }], tailscale: { state: "running", note: null } }));
  saveSettingsTab(globalThis.localStorage, "agents");
  lostSaves.clear();
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const draw = (shown) => root.render(createElement("div", null, shown ? createElement(SettingsPage, { bridge, model, intents: {}, sync, onClose() {} }) : null, createElement(LostSavesNotice)));
  draw(true);
  t.after(() => { root.unmount(); document.body.removeChild(container); });
  const control = (label) => until(label, () => container.labelled(label));
  const shown = (label) => container.labelled(label)?.options.find((o) => o.selected)?.value;
  await control("Show settings for");
  return {
    settings, saves, refuse, container,
    pick: async (label, value) => choose(container, await control(label), value),
    shows: (label, value) => until(`${label} shows ${value}; now ${shown(label)}`, () => shown(label) === value),
    says: (text) => until(`the page says ${text}`, () => container.textContent.includes(text)),
    status: () => container.all((n) => n.getAttribute("class")?.startsWith("settings-status"))[0]?.textContent,
    leave: () => draw(false),
  };
}
const TO = "Show settings for";
const SIZE = "Wrapped text size";
const CLAUDE = "Claude permissions";

test("switching shows each device's own values, and a change goes to the device it was made on", async (t) => {
  const s = await open(t);
  await s.pick(TO, "phone:a");
  await s.shows(SIZE, "13");
  await s.pick(SIZE, "15");
  await s.pick(TO, "phone:b");
  await s.shows(SIZE, "17");
  await until("Phone A's change is sent", () => s.saves.length === 1);
  assert.deepEqual(s.saves, [["a", { "terminal.text_size": 15 }]]);
  assert.equal(s.settings.b["terminal.text_size"], 17);
  assert.equal(s.status(), "", "Phone A's result is not shown as Phone B's");
  await s.pick(TO, "phone:a");
  await s.shows(SIZE, "15");
  assert.deepEqual(lostSaves.current, []);
});

test("a change that fails after switching is reported by name over the other device's page", async (t) => {
  const s = await open(t);
  await s.pick(TO, "phone:a");
  await s.shows(SIZE, "13");
  s.refuse.set("a", new Error("this phone was unpaired"));
  await s.pick(SIZE, "15");
  await s.pick(TO, "host:h2");
  await s.says("A change to Phone A's settings was not saved: this phone was unpaired");
  await s.says("These are Laptop's settings");
  assert.equal(s.status(), "", "not shown as Laptop's result");
});

test("another Mac: a change that fails with a failed reread leaves the page, and leaving Settings still reports one", async (t) => {
  const s = await open(t);
  await s.pick(TO, "host:h1");
  await s.says("These are Mini's settings");
  await s.shows(CLAUDE, "ask");
  s.refuse.set("h1", Object.assign(new Error("Mini offline, last seen just now"), { code: "E_OWNER_UNAVAILABLE" }));
  await s.pick(CLAUDE, "bypass");
  await s.says("These are the settings it had when last read");
  await s.shows(CLAUDE, "ask");
  assert.equal(s.status(), "Not saved: Mini offline, last seen just now");
  assert.deepEqual(lostSaves.current, [], "said on its own page");
  await s.pick(TO, "host:h2");
  await s.shows(CLAUDE, "plan");
  s.refuse.set("h2", new Error("no answer"));
  await s.pick(CLAUDE, "ask");
  s.leave();
  await s.says("A change to Laptop's settings was not saved: no answer");
});

test("one device's save status never shows on another's page, above all a cluster node's, which sets none", async (t) => {
  const s = await open(t);
  for (const [refusal, status] of [[null, "Saved"], [new Error("no answer"), "Not saved: no answer"]]) {
    for (const [other, says] of [["node:n1", "n1 has no settings of its own"], ["phone:b", "Phone B is a mobile companion device"]]) {
      s.refuse.clear();
      await s.pick(TO, "phone:a");
      await s.says("Phone A is a mobile companion device");
      if (refusal !== null) s.refuse.set("a", refusal);
      await s.pick(SIZE, s.settings.a["terminal.text_size"] === 15 ? "16" : "15");
      await until(`Phone A's page says ${status}`, () => s.status() === status);
      await s.pick(TO, other);
      await s.says(says);
      assert.equal(s.status(), "", `${status} on ${other}`);
    }
  }
});
