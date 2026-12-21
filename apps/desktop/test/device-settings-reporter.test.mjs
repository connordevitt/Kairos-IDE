// KAI-306: the phone's side of its settings record (mobile/device-settings.ts): it reports on every
// connection and after each local change, applies what the Mac sent, confirms it, and keeps a change
// made while offline until the next connection.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DeviceSettingsReporter, phoneSettingsPort, UNREPORTED_KEY } from "../dist/renderer/mobile/device-settings.js";
import { separateThemePrefs } from "../dist/renderer/theme/appearance-sync.js";
import { appearancePrefs } from "../dist/renderer/theme/appearance-prefs.js";
import { terminalPrefsSnapshot } from "../dist/renderer/mobile/preferences.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { MemoryStore } from "./workbench-fakes.mjs";

const OWN = { "terminal.line_breaks": "wrap", "terminal.text_size": 13, "terminal.gpu": true, "appearance.separate": false };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

function fakePort(values) {
  const listeners = new Set();
  const port = {
    values: { ...values }, applied: [],
    read: () => ({ ...port.values }),
    apply(changes) { port.applied.push(changes); Object.assign(port.values, changes); for (const l of listeners) l(); },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    change(next) { Object.assign(port.values, next); for (const l of listeners) l(); },
    get listening() { return listeners.size; },
  };
  return port;
}

/** A phone bridge: its link's state, and a Mac that answers from `answers`, then with nothing to apply. */
function phone(answers = [], { values = OWN, storage = new MemoryStore(), clock = { now: 1_000 } } = {}) {
  const bridge = new FakeBridge();
  let state = { state: "connecting" };
  const states = new Set();
  bridge.control = { state: () => state, onState(listener) { states.add(listener); listener(state); return () => states.delete(listener); } };
  bridge.on("settings.device.report", (body) => answers.shift()?.(body) ?? { revision: body.applied_revision ?? 0, changes: {} });
  const port = fakePort(values);
  const reporter = new DeviceSettingsReporter({ bridge, port, storage, now: () => clock.now, delayMs: 0 });
  reporter.start();
  return {
    bridge, port, storage, clock, reporter,
    link(next) { state = { state: next }; for (const l of states) l(state); return settle(); },
    reports: () => bridge.callsOf("settings.device.report").map((c) => c.body),
  };
}
const told = (p, cause) => { p.bridge.event("load-1", "settings.device.changed", { device_id: "me", cause }); return settle(); };
const sent = (body) => { const { command_id, ...rest } = body; assert.match(command_id, /^[0-9a-f-]{36}$/); return rest; };

test("it reports once per connection, and nothing before one", async () => {
  const p = phone();
  await settle();
  assert.equal(p.reports().length, 0);
  await p.link("online");
  assert.deepEqual(p.reports().map(sent), [{ values: OWN, changed: [] }]);
  await p.link("online");
  assert.equal(p.reports().length, 1, "still the same connection");
  await p.link("reconnecting");
  await p.link("online");
  assert.equal(p.reports().length, 2);
});

test("a local change is reported with how long ago it was made", async () => {
  const p = phone();
  await p.link("online");
  p.port.change({ "terminal.text_size": 15 });
  p.clock.now += 40;
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  assert.deepEqual(sent(p.reports().at(-1)), { values: { ...OWN, "terminal.text_size": 15 }, changed: [{ key: "terminal.text_size", age_ms: 40 }] });
  assert.equal(p.storage.getItem(UNREPORTED_KEY), null, "reported, so no longer marked");
});

test("a change made offline survives an app restart and goes out on the next connection", async () => {
  const first = phone([() => new Error("offline"), () => new Error("offline")]);
  first.port.change({ "terminal.gpu": false });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  assert.deepEqual(JSON.parse(first.storage.getItem(UNREPORTED_KEY)), { "terminal.gpu": 1_000 });
  first.reporter.dispose();
  assert.equal(first.port.listening, 0);
  const again = phone([], { values: first.port.values, storage: first.storage, clock: { now: 61_000 } });
  await again.link("online");
  assert.deepEqual(again.reports()[0].changed, [{ key: "terminal.gpu", age_ms: 60_000 }]);
});

test("while the link is down nothing is sent, so a change is reported with its real age", async () => {
  const p = phone();
  await p.link("online");
  await p.link("reconnecting");
  // As createRemoteBridge does: a call made while the link is coming back waits for it, then goes out.
  let up;
  const online = new Promise((resolve) => { up = resolve; });
  p.bridge.on("settings.device.report", async () => { await online; return { revision: 0, changes: {} }; });
  p.port.change({ "terminal.text_size": 15 });
  await new Promise((resolve) => setTimeout(resolve, 10));
  await told(p, "update");
  assert.equal(p.reports().length, 1, "no report waits in the bridge");
  p.clock.now += 3_000;
  up();
  await p.link("online");
  assert.deepEqual(p.reports().slice(1).map((r) => r.changed), [[{ key: "terminal.text_size", age_ms: 3_000 }]]);
});

test("a change made while a report is failing is still sent", async () => {
  let p;
  p = phone([() => { p.port.change({ "terminal.gpu": false }); return new Promise((_, reject) => setTimeout(() => reject(new Error("timed out")), 20)); }]);
  await p.link("online");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(p.reports().at(-1).changed.map((c) => c.key), ["terminal.gpu"]);
  assert.equal(p.reports().length, 2);
});

test("what the Mac changed is applied, then confirmed; its own echo does not start another report", async () => {
  const p = phone([() => ({ revision: 3, changes: { "terminal.line_breaks": "mac" } })]);
  await p.link("online");
  assert.deepEqual(p.port.applied, [{ "terminal.line_breaks": "mac" }]);
  assert.deepEqual(p.reports().map(sent), [
    { values: OWN, changed: [] },
    { values: { ...OWN, "terminal.line_breaks": "mac" }, changed: [], applied_revision: 3 },
  ], "applying it is not a change made on this phone");
  await told(p, "report");
  assert.equal(p.reports().length, 2);
  await told(p, "update");
  assert.equal(p.reports().length, 3);
});

test("a setting changed here while the answer was on its way keeps the phone's value", async () => {
  let p;
  p = phone([() => { p.clock.now += 5; p.port.change({ "terminal.text_size": 11 }); return { revision: 1, changes: { "terminal.text_size": 17, "terminal.gpu": false } }; }]);
  await p.link("online");
  assert.deepEqual(p.port.applied[0], { "terminal.gpu": false });
  assert.equal(p.port.values["terminal.text_size"], 11);
  const confirm = p.reports()[1];
  assert.deepEqual([confirm.applied_revision, confirm.changed], [1, [{ key: "terminal.text_size", age_ms: 0 }]]);
});

test("a value or key outside the closed list is never applied", async () => {
  const p = phone([() => ({ revision: 2, changes: { "terminal.text_size": 99, "kairos.checkGateway": "x", "terminal.gpu": "off", "terminal.line_breaks": "mac" } })]);
  await p.link("online");
  assert.deepEqual(p.port.applied, [{ "terminal.line_breaks": "mac" }]);
});

test("an older kairosd without the row is left alone", async () => {
  const p = phone();
  p.bridge.handlers.delete("settings.device.report");
  await p.link("online");
  assert.equal(p.reports().length, 1);
  assert.deepEqual(p.port.applied, []);
});

test("the real stores: appearance is reported only with Separate theme on, and a Mac's change lands in them", () => {
  const before = phoneSettingsPort.read();
  assert.deepEqual(Object.keys(before).sort(), ["appearance.separate", "terminal.gpu", "terminal.line_breaks", "terminal.text_size"]);
  phoneSettingsPort.apply({ "terminal.line_breaks": "mac", "terminal.text_size": 16 });
  assert.deepEqual(terminalPrefsSnapshot(), { lineBreaks: "mac", textSize: 16 });
  phoneSettingsPort.apply({ "appearance.separate": true, "appearance.theme": "light" });
  assert.equal(separateThemePrefs.current, true);
  assert.equal(appearancePrefs.current.theme, "light");
  assert.equal(phoneSettingsPort.read()["appearance.theme"], "light");
  assert.equal(Object.keys(phoneSettingsPort.read()).length, 16, "its four, and the twelve appearance settings");
  phoneSettingsPort.apply({ "appearance.separate": false });
  assert.equal("appearance.theme" in phoneSettingsPort.read(), false);
});
