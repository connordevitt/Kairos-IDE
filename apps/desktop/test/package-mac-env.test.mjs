// KAI-127: package-mac hands the release version to the renderer build, so Settings › General ›
// About shows the installed version instead of the source version (0.0.0).
import assert from "node:assert/strict";
import { test } from "node:test";
import { repoVersion } from "../../../scripts/version.mjs";
import { parse, tauriBuildEnv } from "../scripts/package-mac.mjs";

test("the tauri build environment carries the release version to the renderer build", () => {
  const env = tauriBuildEnv({ version: "0.0.41", targetDir: "/t", base: { PATH: "/bin", VITE_KAIROS_APP_VERSION: "stale" } });
  assert.deepEqual(env, { PATH: "/bin", CARGO_TARGET_DIR: "/t", CI: "true", VITE_KAIROS_APP_VERSION: "0.0.41" });
});

test("signing variables are added and the base environment is not changed", () => {
  const base = { PATH: "/bin" };
  const env = tauriBuildEnv({ version: "1.0.0", targetDir: "/t", signingEnv: { KAIROS_SIGNING_PLACEHOLDER: "x" }, base });
  assert.equal(env.KAIROS_SIGNING_PLACEHOLDER, "x");
  assert.equal(env.VITE_KAIROS_APP_VERSION, "1.0.0");
  assert.deepEqual(base, { PATH: "/bin" });
});

test("a typed version counts only for a drill; the Git tags give every other build its version (KAI-290)", () => {
  const { version } = repoVersion(new URL("../../..", import.meta.url).pathname);
  assert.equal(parse([]).version, version);
  assert.equal(parse(["--version", "0.0.161"]).version, version);
  assert.equal(parse(["--drill", "--version", "0.3.1"]).version, "0.3.1");
});
