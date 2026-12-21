// KAI-190: launch.devices, New Task's Device box. This Mac is always first, online, and launchable
// (even with Tailscale down); other desktops carry Tailscale's online state but are not launchable
// until cross-machine launch exists; phones never appear; readings are shared for max_age_ms; and
// one round trip through a strict in-process kairosd validates the response against the schema.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { parseDevices } from "@kairos/remote";
import { LaunchDevicesMonitor, LOCAL_DEVICE_ID, LOCAL_OS, REMOTE_FOREIGN, REMOTE_NOT_READY, devicesView } from "../dist/launch-devices.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";

const STATUS = readFileSync(new URL("../../../packages/remote/test/fixtures/status-peers.json", import.meta.url), "utf8");
const NOW = new Date("2026-12-11T21:30:00Z");
const running = () => ({ state: "running", note: null, tailnet: parseDevices(STATUS) });

test("devicesView: this Mac first and launchable, desktops only, other devices explain why not", () => {
  const view = devicesView(running(), "fallback", NOW);
  assert.deepEqual(view.tailscale, { state: "running", note: null });
  assert.deepEqual(view.devices.map((d) => [d.device_id, d.name, d.online, d.self, d.launchable, d.reason, d.last_seen]), [
    ["nExample1CNTRL", "mac", true, true, true, null, null],
    ["nExample3CNTRL", "linux-tower", false, false, false, "Offline", "2026-10-16T11:39:03.100Z"],
    ["nExample2CNTRL", "owner’s Mac mini", true, false, false, REMOTE_NOT_READY, null],
  ]);
  assert.ok(!view.devices.some((d) => d.os === "iOS"), "the iPhone is never listed");
  assert.equal(view.observed_at, NOW.toISOString());
});

test("devicesView: a Mac shared from another Tailscale account says so instead of pointing at Settings", () => {
  const status = JSON.parse(STATUS);
  const mini = status.Peer["nodekey:0000000000000000000000000000000000000000000000000000000000000002"];
  Object.assign(mini, { UserID: 2000000000000002, Online: false, LastSeen: "2026-12-11T20:44:00Z", LastHandshake: "2026-12-11T21:29:44Z" });
  const row = (now) => devicesView({ ...running(), tailnet: parseDevices(JSON.stringify(status), now.getTime()) }, "x", now).devices.find((d) => d.device_id === "nExample2CNTRL");
  const live = row(NOW);
  assert.deepEqual([live.online, live.launchable, live.reason], [true, false, REMOTE_FOREIGN]);
  assert.equal(row(new Date("2026-12-11T21:40:00Z")).reason, "Offline");
});

test("devicesView: without Tailscale the list is this Mac alone, still launchable", () => {
  const view = devicesView({ state: "not_installed", note: "Tailscale is not installed; only this Mac is listed", tailnet: null }, "studio", NOW);
  assert.equal(view.devices.length, 1);
  assert.deepEqual(view.devices[0], { device_id: LOCAL_DEVICE_ID, name: "studio", dns_name: null, os: LOCAL_OS, online: true, self: true, last_seen: null, launchable: true, reason: null });
  assert.equal(LOCAL_OS, { darwin: "macOS", win32: "windows", linux: "linux" }[process.platform] ?? process.platform, "this machine's own OS, not always macOS");
  assert.equal(view.tailscale.state, "not_installed");
});

test("devicesView: a stopped Tailscale keeps this Mac online and launchable", () => {
  const stopped = JSON.parse(STATUS);
  stopped.BackendState = "Stopped";
  const view = devicesView({ state: "stopped", note: "Tailscale is disconnected; only this Mac is listed", tailnet: parseDevices(JSON.stringify(stopped)) }, "x", NOW);
  assert.equal(view.devices[0].online, true);
  assert.equal(view.devices[0].launchable, true);
  assert.ok(view.devices.slice(1).every((d) => !d.online && !d.launchable));
});

test("LaunchDevicesMonitor shares a reading for max_age_ms and joins concurrent reads", async () => {
  let reads = 0;
  let now = 1_000;
  const monitor = new LaunchDevicesMonitor({ read: async () => { reads += 1; return running(); } }, () => now, () => "mac");
  await Promise.all([monitor.devices(), monitor.devices()]);
  assert.equal(reads, 1, "concurrent reads share one CLI call");
  now += 4_000;
  await monitor.devices();
  assert.equal(reads, 1, "a 4 s old reading is reused under the 5 s default");
  now += 2_000;
  await monitor.devices();
  assert.equal(reads, 2);
  await monitor.devices(0);
  assert.equal(reads, 2, "max_age_ms 0 still reuses a reading taken this millisecond");
  now += 1;
  await monitor.devices(0);
  assert.equal(reads, 3);
});

test("launch.devices round-trips through a strict kairosd and answers schema-valid bodies", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const monitor = new LaunchDevicesMonitor({ read: async () => running() }, () => NOW.getTime(), () => "mac");
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testLaunchDevices: monitor });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const response = await c.request("launch.devices", {});
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.deepEqual(response.body.devices.map((d) => [d.name, d.launchable]), [["mac", true], ["linux-tower", false], ["owner’s Mac mini", false]]);
  await assert.rejects(c.request("launch.devices", { max_age_ms: 60_001 }), /max_age_ms/);
});
