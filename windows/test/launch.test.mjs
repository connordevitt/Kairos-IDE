// kairosd, the service every Kairos client talks to, starts on Windows and says so.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";
import { launchKairosd } from "./helpers.mjs";

let kd;
before(async () => (kd = await launchKairosd()));
after(() => kd?.stop());

test("kairosd answers ready on its named pipe", () => {
  assert.match(kd.pipe, /^\\\\\.\\pipe\\kairos-ksp-/);
  assert.equal(kd.hello.daemon_state, "ready");
});

test("hello reports host_os windows, which phones and remote web use to name this host", () => {
  assert.equal(kd.hello.host_os, "windows");
});

test("kairosd writes its run files in the support folder", () => {
  for (const file of [kd.layout.installId, kd.layout.kspToken, kd.layout.lock]) assert.ok(existsSync(file), file);
});
