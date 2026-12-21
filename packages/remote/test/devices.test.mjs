// KAI-190: tailnet devices for New Task's Device box. Self comes first, then peers by name; an
// iPhone is listed but not a desktop; an offline peer keeps its last-seen time; a stopped node
// counts nobody as online.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError, isDesktopOs, parseDevices, readDevices } from "@kairos/remote";
import { BREW, TIMED_OUT, exit, fakeRunner, fixture, ok } from "./helpers.mjs";

test("parseDevices: self first, peers by name, desktop flag, last seen only when offline", () => {
  const { backendState, devices } = parseDevices(fixture("status-peers.json"));
  assert.equal(backendState, "Running");
  assert.deepEqual(devices.map((d) => [d.id, d.name, d.os, d.desktop, d.online, d.self, d.lastSeen]), [
    ["nExample1CNTRL", "mac", "macOS", true, true, true, null],
    ["nExample4CNTRL", "iphone", "iOS", false, true, false, null],
    ["nExample3CNTRL", "linux-tower", "linux", true, false, false, "2026-10-16T11:39:03.100Z"],
    ["nExample2CNTRL", "owner’s Mac mini", "macOS", true, true, false, null],
  ]);
  assert.equal(devices[3].dnsName, "mac-mini.example-tailnet.ts.net");
  assert.deepEqual(devices[3].tailscaleIps, ["100.64.0.2"]);
});

test("parseDevices: a stopped node lists its peers as offline, itself included", () => {
  const stopped = JSON.parse(fixture("status-peers.json"));
  stopped.BackendState = "Stopped";
  const { devices } = parseDevices(JSON.stringify(stopped));
  assert.ok(devices.every((d) => d.online === false));
});

test("isDesktopOs: computers yes, phones and TVs no", () => {
  for (const os of ["macOS", "linux", "windows", "Windows"]) assert.equal(isDesktopOs(os), true, os);
  for (const os of ["iOS", "android", "tvOS", ""]) assert.equal(isDesktopOs(os), false, os);
});

test("readDevices: runs status --json with the binary's env; failures become fixed codes", async () => {
  const { runner, calls } = fakeRunner({ "status --json": ok(fixture("status-peers.json")) });
  const read = await readDevices(BREW, runner);
  assert.equal(read.devices.length, 4);
  assert.deepEqual(calls[0].args, ["status", "--json"]);
  await assert.rejects(readDevices(BREW, fakeRunner({ "status --json": TIMED_OUT }).runner), (e) => e instanceof RemoteError && e.code === "E_TAILSCALE_STOPPED");
  await assert.rejects(readDevices(BREW, fakeRunner({ "status --json": exit(1, "failed to connect to local tailscaled") }).runner), (e) => e instanceof RemoteError && e.code === "E_TAILSCALE_STOPPED");
  assert.throws(() => parseDevices("not json"), (e) => e instanceof RemoteError);
});

// KAI-191: the control plane's flag goes stale for a machine shared from another tailnet. Measured
// 2026-12-17: Online false, LastSeen 46 min old, and a handshake 16 s old with traffic flowing.
const NOW = Date.parse("2026-12-17T20:55:50Z");
const shared = (fields) => {
  const status = JSON.parse(fixture("status-peers.json"));
  status.Peer["nodekey:shared"] = { ID: "nShared1CNTRL", HostName: "Shared MacBook Pro", DNSName: "shared.other-tailnet.ts.net.", OS: "macOS", UserID: 2000000000000002, Online: false, LastSeen: "2026-12-17T20:09:03.1Z", ...fields };
  return parseDevices(JSON.stringify(status), NOW).devices.find((d) => d.id === "nShared1CNTRL");
};

test("parseDevices: a live WireGuard session beats a stale offline flag", () => {
  const live = shared({ LastHandshake: "2026-12-17T15:55:34.331822-05:00" });
  assert.deepEqual([live.online, live.lastSeen, live.foreign], [true, null, true]);
  for (const LastHandshake of ["2026-12-17T20:52:49Z", "0001-01-01T00:00:00Z", "not a time", undefined]) {
    const idle = shared({ LastHandshake });
    assert.deepEqual([idle.online, idle.lastSeen], [false, "2026-12-17T20:09:03.100Z"], String(LastHandshake));
  }
});

test("parseDevices: foreign only for a known other owner, and never while this Mac is disconnected", () => {
  assert.equal(shared({ UserID: 1000000000000001 }).foreign, false);
  assert.equal(shared({ UserID: undefined }).foreign, false);
  const stopped = JSON.parse(fixture("status-peers.json"));
  stopped.BackendState = "Stopped";
  for (const peer of Object.values(stopped.Peer)) peer.LastHandshake = "2026-12-17T20:55:34Z";
  assert.ok(parseDevices(JSON.stringify(stopped), NOW).devices.every((d) => d.online === false));
});
