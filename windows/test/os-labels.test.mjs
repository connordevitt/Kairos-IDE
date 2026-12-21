// Kairos names this machine for people ("PC") and for other devices ("windows"). No daemon needed.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { devices, host, paths } from "./helpers.mjs";

test("this machine is Windows, a PC", () => {
  assert.equal(host.LOCAL_HOST, "windows");
  assert.equal(host.THIS_HOST, "PC");
  assert.equal(host.THIS_HOST_PLURAL, "PCs");
});

test("the device list labels this machine windows", () => {
  assert.equal(devices.LOCAL_OS, "windows");
});

test("data lives under LOCALAPPDATA and kairosd listens on a named pipe", () => {
  assert.equal(paths.defaultSupport(), join(process.env.LOCALAPPDATA, "Kairos"));
  const layout = paths.layoutFor("C:\\any");
  assert.equal(paths.kspEndpoint(layout, "abc").path, "\\\\.\\pipe\\kairos-ksp-abc");
  assert.equal(paths.ptyEndpoint(layout, "abc"), "\\\\.\\pipe\\kairos-pty-abc");
});
