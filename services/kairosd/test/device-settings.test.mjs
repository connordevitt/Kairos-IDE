// KAI-306: a paired phone's own settings record. First over real storage (reports, waiting changes,
// the later-change-wins rule, removal on revoke and on the idle sweep), then through a real gateway
// in one in-process kairosd (who may call what, and which phone hears about it).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { DEVICE_SETTING_KEYS, deviceSettingProblem, pickDeviceSettings, sameSettingValue } from "@kairos/domain/device-settings";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { canonicalJwk, publicJwk, thumbprint } from "../dist/remote/crypto.js";
import { RemoteStore } from "../dist/remote/store.js";
import { client, socketPath } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { ENVIRONMENT_ID, ORIGIN, cmd, fakeAdapter, http, ownSupport, pairDevice, remoteSocket, remoteStorage, webDevice, webDir } from "./remote-helpers.mjs";

const OWN = { "terminal.line_breaks": "wrap", "terminal.text_size": 13, "terminal.gpu": true, "appearance.separate": false };
const failsWith = (code) => (e) => e.error?.code === code;

async function setup(t) {
  const db = await remoteStorage(t);
  const store = new RemoteStore(db.storage, { environmentId: ENVIRONMENT_ID });
  const pair = async (label) => {
    const begin = await store.pairBegin(cmd({ access: "observe", project_scope: "all" }), "desktop", ORIGIN);
    const key = publicJwk((await webDevice()).jwk);
    return (await store.pairComplete({ code: begin.code, public_key_jwk: canonicalJwk(key), key_thumbprint: thumbprint(key), label, tailscale_login: null, tailscale_node: null })).device.device_id;
  };
  const report = (id, values, extra = {}) => store.reportDeviceSettings(id, { values, changed: [], ...extra });
  const change = (id, changes) => store.updateDeviceSettings(cmd({ device_id: id, changes }), "desktop");
  return { ...db, store, id: await pair("iPhone"), pair, report, change };
}

test("the closed list: every key has a range, unknown keys are dropped, and a bad value is refused", () => {
  const good = {
    "terminal.line_breaks": "mac", "terminal.text_size": 17, "terminal.gpu": false, "appearance.separate": true,
    "appearance.theme": "dark", "appearance.accent": "pastel", "appearance.opaque": true, "appearance.background": { preset: "glass", custom: { dark: null, light: null }, glassOpacity: 0.5 },
    "appearance.highlight": { preset: "custom", custom: "#112233" }, "appearance.terminal": null,
    "appearance.view_style": "minimal", "appearance.task_layout": "minimal", "appearance.task_view": "maximal", "appearance.supervise_panes": "minimal", "appearance.task_notices": false, "appearance.capacity_panel": true,
  };
  assert.deepEqual(Object.keys(good).sort(), [...DEVICE_SETTING_KEYS].sort(), "a sample for every key");
  for (const [key, value] of Object.entries(good)) {
    assert.equal(deviceSettingProblem(key, value), null, key);
    assert.notEqual(deviceSettingProblem(key, "no such value"), null, key);
  }
  for (const size of [10, 18, 13.5, "13", null]) assert.notEqual(deviceSettingProblem("terminal.text_size", size), null, String(size));
  assert.match(deviceSettingProblem("kairos.checkGateway", "x"), /unknown device setting/);
  assert.deepEqual(pickDeviceSettings({ "terminal.gpu": true, "kairos.checkGateway": "https://secret" }), { values: { "terminal.gpu": true }, problem: null });
  assert.match(pickDeviceSettings({ "terminal.gpu": 1 }).problem, /terminal\.gpu/);
  assert.equal(sameSettingValue({ a: 1, b: { c: null } }, { b: { c: null }, a: 1 }), true);
  assert.equal(sameSettingValue({ a: 1 }, { a: 1, b: 2 }), false);
});

test("the record: empty until the first report, then the phone's values and nothing else", async (t) => {
  const { store, id, report, change } = await setup(t);
  assert.deepEqual(await store.deviceSettings(id), { device_id: id, reported_at: null, values: {}, pending: [], revision: 0 });
  await assert.rejects(change(id, { "terminal.text_size": 15 }), (e) => failsWith("E_INVALID_ARGUMENT")(e) && /has not reported/.test(e.error.message));
  const first = await report(id, { ...OWN, "kairos.checkGateway": "https://address" });
  assert.equal(first.changed, true);
  assert.deepEqual(first.record.values, OWN, "an unknown key is never stored");
  assert.ok(first.record.reported_at);
  assert.equal((await report(id, OWN)).changed, false, "the same report again is not news");
  await assert.rejects(report(id, { ...OWN, "terminal.text_size": 99 }), failsWith("E_INVALID_ARGUMENT"));
  assert.deepEqual((await store.deviceSettings(id)).values, OWN, "a refused report changes nothing");
});

test("a change made while the phone is away waits, reaches it on its next report, and ends when the phone confirms", async (t) => {
  const { store, id, report, change } = await setup(t);
  await report(id, OWN);
  const { record } = await change(id, { "terminal.text_size": 16, "terminal.line_breaks": "mac" });
  assert.equal(record.revision, 1);
  assert.deepEqual(record.values, OWN, "the phone still shows its own values");
  assert.deepEqual(record.pending.map((p) => [p.key, p.value]).sort(), [["terminal.line_breaks", "mac"], ["terminal.text_size", 16]]);
  // The phone reconnects: its report is unchanged, and the answer still holds both changes.
  assert.equal((await report(id, OWN)).record.pending.length, 2);
  // A third change lands before the phone confirms the first revision; only the applied one ends.
  await change(id, { "terminal.gpu": false });
  const applied = { ...OWN, "terminal.text_size": 16, "terminal.line_breaks": "mac" };
  const confirmed = await report(id, applied, { applied_revision: 1 });
  assert.deepEqual(confirmed.record.pending.map((p) => p.key), ["terminal.gpu"]);
  const done = await report(id, { ...applied, "terminal.gpu": false }, { applied_revision: 2 });
  assert.deepEqual(done.record.pending, []);
  assert.deepEqual((await store.deviceSettings(id)).values, { ...applied, "terminal.gpu": false });
});

test("both sides changed while apart: the later change wins, one setting at a time", async (t) => {
  const { id, report, change } = await setup(t);
  await report(id, OWN);
  await change(id, { "terminal.text_size": 16, "terminal.line_breaks": "mac" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const phoneChangedAt = Date.now();
  // The phone changed the text size just now (after the Mac) and the line breaks an hour ago (before it).
  const phone = { ...OWN, "terminal.text_size": 11, "terminal.line_breaks": "wrap" };
  const { record } = await report(id, phone, { changed: [{ key: "terminal.text_size", age_ms: 0 }, { key: "terminal.line_breaks", age_ms: 3_600_000 }] });
  assert.equal(record.values["terminal.text_size"], 11, "the phone's later change stays");
  assert.deepEqual(record.pending.map((p) => [p.key, p.value]), [["terminal.line_breaks", "mac"]], "the Mac's later change still goes out");
  // And the Mac changing it again after that wins in turn.
  await new Promise((resolve) => setTimeout(resolve, 30));
  await change(id, { "terminal.text_size": 17 });
  const again = await report(id, phone, { changed: [{ key: "terminal.text_size", age_ms: Date.now() - phoneChangedAt }] });
  assert.equal(again.record.pending.find((p) => p.key === "terminal.text_size")?.value, 17);
});

test("appearance is the phone's own only with Separate theme on: refused before, dropped when it follows the Mac again", async (t) => {
  const { id, report, change } = await setup(t);
  await report(id, OWN);
  await assert.rejects(change(id, { "appearance.theme": "dark" }), (e) => failsWith("E_INVALID_ARGUMENT")(e) && /does not have its own appearance\.theme/.test(e.error.message));
  await report(id, { ...OWN, "appearance.separate": true, "appearance.theme": "light" });
  assert.equal((await change(id, { "appearance.theme": "dark" })).record.pending.length, 1);
  const { record } = await report(id, OWN);
  assert.deepEqual(record.pending, []);
  assert.equal("appearance.theme" in record.values, false);
});

test("changes are validated, receipted, and replayable; neither the receipt nor the event keeps a value", async (t) => {
  const { store, id, all, report } = await setup(t);
  await report(id, OWN);
  for (const changes of [{}, { "no.such": 1 }, { "terminal.text_size": 18 }, null]) {
    await assert.rejects(store.updateDeviceSettings(cmd({ device_id: id, changes }), "desktop"), failsWith("E_INVALID_ARGUMENT"), JSON.stringify(changes));
  }
  const body = cmd({ device_id: id, changes: { "terminal.text_size": 14 } });
  assert.equal((await store.updateDeviceSettings(body, "desktop")).receipt.replayed, false);
  const replay = await store.updateDeviceSettings(body, "desktop");
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.record.revision, 1, "a retry does not change it twice");
  await assert.rejects(store.updateDeviceSettings({ ...body, changes: { "terminal.text_size": 15 } }, "desktop"), failsWith("E_IDEMPOTENCY_CONFLICT"));
  const [event] = await all("SELECT payload_json FROM events WHERE type = 'device.settings_updated'");
  assert.deepEqual(JSON.parse(event.payload_json), { device_id: id, revision: 1, keys: ["terminal.text_size"] });
  const [receipt] = await all("SELECT result_json FROM command_receipts WHERE command_type = 'settings.device.update'");
  assert.deepEqual(JSON.parse(receipt.result_json), { device_id: id, revision: 1 });
});

test("revoking a device removes its record, as does the idle sweep, and leaves another phone's alone", async (t) => {
  const { store, id, all, pair, report, change, dir } = await setup(t);
  const other = await pair("iPad");
  const marker = { ...OWN, "appearance.separate": true, "appearance.highlight": { preset: "custom", custom: "#a1b2c3" } };
  await report(id, marker);
  await report(other, OWN);
  await change(id, { "appearance.highlight": { preset: "custom", custom: "#c3b2a1" } });
  await store.revoke(cmd({ device_id: id }), "desktop");
  assert.deepEqual((await all("SELECT device_id FROM device_settings")).map((r) => r.device_id), [other]);
  for (const [table, column] of [["events", "payload_json"], ["command_receipts", "result_json"]]) {
    const text = JSON.stringify(await all(`SELECT ${column} FROM ${table}`));
    assert.ok(!/a1b2c3|c3b2a1/.test(text), `${table} holds no setting value`);
  }
  assert.ok(readdirSync(join(dir, "data")).length > 0 && readFileSync(join(dir, "data", "kairos.db")).length > 0);
  await assert.rejects(store.deviceSettings(id), failsWith("E_DEVICE_REVOKED"));
  await assert.rejects(report(id, OWN), failsWith("E_DEVICE_REVOKED"), "a late report cannot bring it back");
  await assert.rejects(change(id, { "terminal.gpu": false }), failsWith("E_DEVICE_REVOKED"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual((await store.sweep(1)).revoked_devices, [other]);
  assert.deepEqual(await all("SELECT device_id FROM device_settings"), []);
});

// ---- Through the gateway ----

const opts = { timeout: 60_000 };

async function boot(t) {
  const support = ownSupport();
  await seedIdentityStore(support, { tasks: 1 });
  let parts = null;
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {},
    testCoreAgentCall: async () => ({}),
    remoteAdapter: fakeAdapter().adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => (await http(parts.service.gatewayPort, "GET", "/.well-known/kairos")).json?.environment_id ?? null,
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
  });
  const token = client.readToken(support);
  (await client.waitForReady(socketPath(support), token, { deadlineMs: 15_000 })).client.close();
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  assert.equal((await desk.request("remote.configure", cmd({ enabled: true }))).ok, true);
  while ((await desk.request("remote.status", {})).body.phase !== "on") await new Promise((r) => setTimeout(r, 25));
  return { desk, port: parts.service.gatewayPort, store: parts.store };
}
const isChanged = (id, cause) => (m) => m.type === "settings.device.changed" && m.body.device_id === id && m.body.cause === cause;

test("a phone reports at Observe, hears only about itself, and needs Operate for another device", opts, async (t) => {
  const { desk, port, store } = await boot(t);
  const a = await pairDevice(port, store, { access: "observe", label: "Phone A" });
  const b = await pairDevice(port, store, { access: "respond", label: "Phone B" });
  const c = await pairDevice(port, store, { access: "operate", label: "Phone C" });
  const [wsA, wsB, wsC] = [await remoteSocket(port, a), await remoteSocket(port, b), await remoteSocket(port, c)];

  // The record is always the caller's, whatever the body adds.
  const report = await wsA.request("settings.device.report", cmd({ device_id: b.device_id, values: OWN, changed: [] }));
  assert.deepEqual(report.body, { revision: 0, changes: {} }, JSON.stringify(report.error));
  assert.equal((await desk.request("settings.device.get", { device_id: b.device_id })).body.reported_at, null);
  const seen = (await desk.request("settings.device.get", { device_id: a.device_id })).body;
  assert.deepEqual([seen.values, seen.connected], [OWN, true]);

  // Live: the Mac's change tells phone A, and no other phone.
  const update = await desk.request("settings.device.update", cmd({ device_id: a.device_id, changes: { "terminal.text_size": 15 } }));
  assert.equal(update.ok, true, JSON.stringify(update.error));
  assert.equal(update.body.pending.length, 1);
  await wsA.wait(isChanged(a.device_id, "update"));
  assert.deepEqual((await wsA.request("settings.device.report", cmd({ values: OWN, changed: [] }))).body, { revision: 1, changes: { "terminal.text_size": 15 } });
  const applied = { ...OWN, "terminal.text_size": 15 };
  assert.deepEqual((await wsA.request("settings.device.report", cmd({ values: applied, changed: [], applied_revision: 1 }))).body, { revision: 1, changes: {} });
  assert.deepEqual((await desk.request("settings.device.get", { device_id: a.device_id })).body.pending, []);
  await wsC.request("remote.whoami", {});
  await wsB.request("remote.whoami", {});
  for (const ws of [wsB, wsC]) assert.ok(!ws.messages.some((m) => m.type === "settings.device.changed"), "another phone's record is not announced");

  // Access: Observe and Respond may not read or change another device's record; Operate may.
  for (const ws of [wsA, wsB]) {
    assert.equal((await ws.request("settings.device.get", { device_id: c.device_id })).error.code, "E_ACCESS_LEVEL");
    assert.equal((await ws.request("settings.device.update", cmd({ device_id: c.device_id, changes: { "terminal.gpu": false } }))).error.code, "E_ACCESS_LEVEL");
  }
  assert.equal((await wsC.request("settings.device.update", cmd({ device_id: a.device_id, changes: { "terminal.gpu": false } }))).ok, true);
  // The desktop has no phone settings of its own to report.
  assert.equal((await desk.request("settings.device.report", cmd({ values: OWN, changed: [] }))).error.code, "E_ROLE_FORBIDDEN");

  // Revoked: the record is gone, and the phone's socket with it.
  assert.equal((await desk.request("device.revoke", cmd({ device_id: a.device_id }))).ok, true);
  assert.equal(await wsA.closed, 4401);
  assert.equal((await desk.request("settings.device.get", { device_id: a.device_id })).error.code, "E_DEVICE_REVOKED");
});

test("offline then reconnect: the change made meanwhile arrives with the phone's first report", opts, async (t) => {
  const { desk, port, store } = await boot(t);
  const phone = await pairDevice(port, store, { access: "observe" });
  const first = await remoteSocket(port, phone);
  await first.request("settings.device.report", cmd({ values: OWN, changed: [] }));
  first.close();
  while ((await desk.request("settings.device.get", { device_id: phone.device_id })).body.connected) await new Promise((r) => setTimeout(r, 25));
  const update = await desk.request("settings.device.update", cmd({ device_id: phone.device_id, changes: { "terminal.line_breaks": "mac" } }));
  assert.deepEqual([update.body.connected, update.body.pending[0].key, update.body.values["terminal.line_breaks"]], [false, "terminal.line_breaks", "wrap"]);
  const back = await remoteSocket(port, phone);
  assert.deepEqual((await back.request("settings.device.report", cmd({ values: OWN, changed: [] }))).body, { revision: 1, changes: { "terminal.line_breaks": "mac" } });
  back.close();
});
