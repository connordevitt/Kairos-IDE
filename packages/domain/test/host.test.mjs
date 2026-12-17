// The host noun: Mac, PC or computer, from any OS spelling Kairos meets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCAL_HOST, THIS_HOST, capital, hostNoun, hostOs, hostPlural, remoteHost, setRemoteHost } from "../dist/host.js";

test("hostOs reads process.platform, KSP and Tailscale names, and browser text", () => {
  for (const [value, os] of [
    ["darwin", "macos"], ["macOS", "macos"], ["MacIntel Mozilla/5.0 (Macintosh)", "macos"],
    ["win32", "windows"], ["windows", "windows"], ["Win32 Mozilla/5.0 (Windows NT 10.0)", "windows"],
    ["linux", "linux"], ["Linux x86_64", "linux"], ["freebsd", "other"], ["", "other"], [null, "other"],
  ]) assert.equal(hostOs(value), os, String(value));
});

test("each OS has its noun and plural", () => {
  assert.deepEqual(["macos", "windows", "linux", "other"].map((os) => [hostNoun(os), hostPlural(os)]),
    [["Mac", "Macs"], ["PC", "PCs"], ["computer", "computers"], ["computer", "computers"]]);
  assert.deepEqual(["Mac", "PC", "computer"].map(capital), ["Mac", "PC", "Computer"]);
});

test("this machine is named from process.platform", () => {
  assert.equal(LOCAL_HOST, hostOs(process.platform));
  assert.equal(THIS_HOST, hostNoun(LOCAL_HOST));
});

test("the remote host follows hello's host_os, and a daemon without it is a Mac", () => {
  setRemoteHost("windows"); assert.equal(remoteHost(), "PC");
  setRemoteHost("linux"); assert.equal(remoteHost(), "computer");
  setRemoteHost(undefined); assert.equal(remoteHost(), "Mac", "older daemons ran only on macOS");
});
