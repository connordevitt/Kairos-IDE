// KAI-178: the PTY host's ceiling, its lower-only flag, and the row budget that keeps session.list
// inside one control frame. The Rust host's twins are src/tests/{limits,config}.test.rs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LIMITS, MAX_ROWS, retainedExits } from "@kairos/ksp/pty";
import { parseConfig } from "@kairos/kairos-pty";

test("exit records shrink past 256 live sessions, so the table never passes its row budget", () => {
  assert.equal(LIMITS.max_sessions, 400);
  assert.equal(retainedExits(0), 256);
  assert.equal(retainedExits(256), 256, "unchanged up to 256 live sessions");
  assert.equal(retainedExits(257), 255);
  assert.equal(retainedExits(LIMITS.max_sessions), 112);
  assert.equal(retainedExits(MAX_ROWS + 1), 0);
  assert.equal(retainedExits(2, 4), 2, "a lower budget, as --max-rows sets");
  for (let live = 0; live <= LIMITS.max_sessions; live += 1) assert.ok(live + retainedExits(live) <= MAX_ROWS, `${live} live`);
});

test("--max-sessions can only lower the ceiling", () => {
  const base = ["--endpoint", "/tmp/a.sock", "--token-file", "/t", "--model", "none"];
  assert.equal(parseConfig(base, "darwin").maxSessions, 400);
  assert.equal(parseConfig([...base, "--max-sessions", "70"], "darwin").maxSessions, 70);
  for (const bad of ["0", "401", "-1", "+70", "1.5", "many", ""]) assert.match(String(parseConfig([...base, "--max-sessions", bad], "darwin")), /whole number from 1 to 400/, bad);
  assert.equal(parseConfig(base, "darwin").maxRows, MAX_ROWS);
  assert.equal(parseConfig([...base, "--max-rows", "4"], "darwin").maxRows, 4);
  for (const bad of ["0", "513", "+4", "many"]) assert.match(String(parseConfig([...base, "--max-rows", bad], "darwin")), /whole number from 1 to 512/, bad);
});
