// The Windows package's settings (KAI-240). Building a real installer needs Windows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { packageWindows, windowsBuildConfig } from "../scripts/package-windows.mjs";

test("the installer is NSIS for this user only, and carries no service payload", () => {
  assert.deepEqual(windowsBuildConfig({ version: "1.2.3" }), { version: "1.2.3", bundle: { targets: ["nsis"], windows: { nsis: { installMode: "currentUser" } } } });
});

test("packaging refuses another system", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(packageWindows({ version: "1.2.3", out: "/nonexistent" }), /builds on Windows only/);
});
