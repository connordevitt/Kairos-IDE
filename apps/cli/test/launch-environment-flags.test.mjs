// KAI-327: --worktree, --no-worktree and --folder on `session create` and `schedule add`, where a new
// agent works (M8 section 3.5b). With none, kairosd decides by whether the project has a repository.
import assert from "node:assert/strict";
import { test } from "node:test";
import { USAGE, UsageError, providerCreateBody, run } from "@kairos/cli";
import { environmentFlags } from "../dist/bodies.js";
import { scheduleLaunchOptions } from "../dist/schedule.js";

const flags = (given) => ({ has: (flag) => flag in given, value: (flag) => given[flag] });

test("each flag becomes its provider option; a relative folder is read from the shell's directory", () => {
  assert.deepEqual(environmentFlags(flags({}), "/w"), {});
  assert.deepEqual(environmentFlags(flags({ worktree: true }), "/w"), { worktree: true });
  assert.deepEqual(environmentFlags(flags({ "no-worktree": true }), "/w"), { worktree: false });
  assert.deepEqual(environmentFlags(flags({ folder: "notes" }), "/w"), { folder: "/w/notes" });
  assert.throws(() => environmentFlags(flags({ worktree: true, folder: "/n" }), "/w"), UsageError);
  const body = providerCreateBody({ task: "t", agent: null, provider: "claude", argv: [], cols: 80, rows: 24, environment: { folder: "/w/notes" } });
  assert.equal(body.provider_options.folder, "/w/notes");
  assert.deepEqual(scheduleLaunchOptions("claude", { argv: [], environment: { worktree: true } }), { argv: [], worktree: true });
});

test("wrong combinations are usage errors before anything connects", async () => {
  // A support folder with no kairosd: nothing here may reach the installed one.
  const support = ["--support", "/nonexistent/kairos-327"];
  for (const [argv, message] of [
    [["session", "create", "--task", "KAI-1", "--provider", "claude", "--worktree", "--no-worktree", ...support], /contradict/],
    [["session", "create", "--task", "KAI-1", "--provider", "claude", "--agent", "a", "--folder", "/n", ...support], /--folder is for a new agent/],
    [["session", "create", "--task", "KAI-1", "--agent", "a", "--worktree", ...support, "--", "true"], /--worktree is for a new agent/],
    [["schedule", "add", "KAI-1", "t", "p", "--in", "5", "--worktree", "--folder", "/n", ...support], /contradict/],
    [["schedule", "add", "KAI-1", "t", "--command", "--in", "5", "--no-worktree", ...support, "--", "true"], /--no-worktree is for an agent launch/],
    [["schedule", "list", "--worktree", ...support], /schedule list takes no --worktree/],
  ]) {
    let err = "";
    const code = await run(argv, { io: { out() {}, err: (text) => { err += text; } }, env: {} });
    assert.equal(code, 2, `${argv.join(" ")}: ${err}`);
    assert.match(err, message);
  }
  assert.match(USAGE, /--folder <dir>/);
});
