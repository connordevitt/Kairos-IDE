// A fresh agent environment keeps the variables Windows programs need to find the user's and the
// system's folders. Found on Windows 11: without USERPROFILE the Antigravity CLI stopped at start
// with "%userprofile% is not defined".
import assert from "node:assert/strict";
import { test } from "node:test";
import { genericAdapter, inheritsVariable, resolveLaunch } from "@kairos/providers";

const base = {
  PATH: "C:\\Windows\\System32",
  HOME: "C:\\Users\\a",
  USERPROFILE: "C:\\Users\\a",
  APPDATA: "C:\\Users\\a\\AppData\\Roaming",
  LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local",
  SystemRoot: "C:\\Windows",
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  KAIROS_SESSION_ID: "a-parent-session",
  OPENAI_API_KEY: "not-for-agents",
};
const secrets = { reportToken: "fixture-report-token", hookToken: "fixture-hook-token", secret: () => assert.fail("no secret refs") };

async function launch(platform) {
  const probe = await genericAdapter.probe({ os: "macos", binary: "", run: async () => assert.fail("the generic adapter never probes a binary") });
  const spec = genericAdapter.launchSpec({ session_id: "pending", runtime_epoch: 1, cwd: "C:\\work", argv: ["cmd.exe"] }, probe.entry);
  return resolveLaunch(spec, probe.entry, base, secrets, platform).env;
}

test("Windows: the agent keeps USERPROFILE, APPDATA, SystemRoot and the other folder variables, matched without case", async () => {
  const env = await launch("win32");
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "ComSpec", "ProgramFiles(x86)", "PATH", "HOME"]) {
    assert.equal(env[key], base[key], key);
  }
});

test("Windows: variables outside the list are still dropped", async () => {
  const env = await launch("win32");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.notEqual(env.KAIROS_SESSION_ID, "a-parent-session");
});

test("macOS and Linux: nothing new is inherited", async () => {
  for (const platform of ["darwin", "linux"]) {
    const env = await launch(platform);
    assert.equal(env.USERPROFILE, undefined);
    assert.equal(env.APPDATA, undefined);
    assert.equal(env.SystemRoot, undefined);
    assert.equal(env.HOME, base.HOME);
    assert.equal(inheritsVariable("USERPROFILE", platform), false);
  }
});
