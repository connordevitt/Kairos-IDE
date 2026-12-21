// Fails when a test file sits where no runner looks. benchmarks/preflight once
// held 29 Python tests that nothing ran, and that stayed invisible.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const isTestFile = (path) => /(^|\/)test_[^/]*\.py$|\.test\.[cm]?[jt]sx?$/.test(path) && !path.includes("/fixtures/");

const isCovered = (path) =>
  /^(apps|services|packages)\/[^/]+\/test\/.*\.test\.mjs$/.test(path) ||
  /^(conformance|benchmarks|scripts)\/test\/.*\.test\.mjs$/.test(path) ||
  /^windows\/test\/[^/]+\.test\.mjs$/.test(path) || // .github/workflows/windows.yml runs these
  /^benchmarks\/preflight\/test_[^/]*\.py$/.test(path);

test("every test file in the repository sits where a runner looks", () => {
  const files = execFileSync("git", ["ls-files"], { cwd: repoRoot, encoding: "utf8" }).split("\n");
  const tests = files.filter(isTestFile);
  assert.ok(tests.length > 0);
  assert.deepEqual(tests.filter((path) => !isCovered(path)), []);
});

test("negative control: test files outside the runners are flagged", () => {
  for (const path of ["conformance/pty/host.test.mjs", "packages/ksp/src/index.test.ts", "scripts/test_helper.py"]) {
    assert.ok(isTestFile(path) && !isCovered(path), path);
  }
});
