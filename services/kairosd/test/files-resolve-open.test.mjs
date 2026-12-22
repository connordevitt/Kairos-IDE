// KAI-338: tests for `file.resolve` and `file.open` in kairosd.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@kairos/storage";
import { code, filesFixture } from "./files-helpers.mjs";

const T = { timeout: 60_000 };

async function resolveOpenFixture(t, { failOpen = false } = {}) {
  const opened = [];
  const f = await filesFixture(t, {
    serviceOptions: {
      openPath: async (args) => {
        if (failOpen) throw new Error("open exited 1");
        opened.push(args);
      },
    },
  });
  return { ...f, opened };
}

test("file.resolve: relative paths check context roots in order (workspace > task > project > repository)", T, async (t) => {
  const f = await resolveOpenFixture(t);
  const wsFile = join(f.worktree, "src", "app.ts");
  mkdirSync(join(f.worktree, "src"), { recursive: true });
  writeFileSync(wsFile, "export const x = 1;\n");
  const taskFile = join(f.support, "tasks", f.key, "notes.md");
  writeFileSync(taskFile, "# Notes\n");

  const ctx = { agent_id: f.ids.agent, task_id: f.ids.task, project_id: f.ids.project };
  const rWs = await f.call("file.resolve", { path: "src/app.ts", context: ctx });
  assert.deepEqual(rWs, { status: "root", root: { kind: "workspace", agent_id: f.ids.agent }, path: "src/app.ts", name: "app.ts", openable: false });

  const rTask = await f.call("file.resolve", { path: "notes.md", context: ctx });
  assert.deepEqual(rTask, { status: "root", root: { kind: "task", task_id: f.ids.task }, path: "notes.md", name: "notes.md", openable: true });

  const rDir = await f.call("file.resolve", { path: "src", context: ctx });
  assert.deepEqual(rDir, { status: "root_dir", root: { kind: "workspace", agent_id: f.ids.agent }, path: "src", name: "src" });

  const rMissing = await f.call("file.resolve", { path: "does/not/exist.ts", context: ctx });
  assert.deepEqual(rMissing, { status: "missing", reason: "not_found" });

  const rGit = await f.call("file.resolve", { path: ".git/config", context: ctx });
  assert.deepEqual(rGit, { status: "missing", reason: "git" });
});

test("file.resolve: absolute and file:// paths match roots and detect outside-root files", T, async (t) => {
  const f = await resolveOpenFixture(t);
  const wsMd = join(f.worktree, "README.md");
  writeFileSync(wsMd, "# Hello\n");
  const outside = join(f.support, "external-notes.pdf");
  writeFileSync(outside, "%PDF-1.4\n");

  const fromUri = await f.call("file.resolve", { path: `file://${wsMd}`, context: { agent_id: f.ids.agent } });
  assert.equal(fromUri.status, "root");
  assert.deepEqual(fromUri.root, { kind: "workspace", agent_id: f.ids.agent });
  assert.equal(fromUri.path, "README.md");
  assert.equal(fromUri.openable, true);

  // Even without context hints, absolute paths fall back to all known local roots.
  const withoutCtx = await f.call("file.resolve", { path: wsMd });
  assert.equal(withoutCtx.status, "root");
  assert.deepEqual(withoutCtx.root, { kind: "workspace", agent_id: f.ids.agent });

  const fromOutside = await f.call("file.resolve", { path: outside, context: { agent_id: f.ids.agent } });
  assert.equal(fromOutside.status, "outside");
  assert.equal(fromOutside.abs_path, realpathSync(outside));
  assert.equal(fromOutside.openable, true);

  const remoteHost = await f.call("file.resolve", { path: "file://evil.example/etc/passwd" });
  assert.deepEqual(remoteHost, { status: "missing", reason: "invalid" });
});

test("file.open: opens safe types, refuses non-openable & symlink tricks, reveals files/dirs, replays receipts", T, async (t) => {
  const f = await resolveOpenFixture(t);
  const wsRoot = { kind: "workspace", agent_id: f.ids.agent };
  const md = join(f.worktree, "GUIDE.md");
  const cmd = join(f.worktree, "run.command");
  const spoof = join(f.worktree, "fake.md");
  writeFileSync(md, "# Guide\n");
  writeFileSync(cmd, "#!/bin/sh\necho hi\n");
  symlinkSync(cmd, spoof);

  const openId = uuidv7();
  const res1 = await f.call("file.open", { command_id: openId, root: wsRoot, path: "GUIDE.md", action: "open" });
  assert.equal(res1.path, "GUIDE.md");
  assert.equal(res1.action, "open");
  assert.equal(res1.receipt.replayed, false);
  assert.deepEqual(f.opened, [[realpathSync(md)]]);

  // Retry with the same command_id replays without launching /usr/bin/open again.
  const replay = await f.call("file.open", { command_id: openId, root: wsRoot, path: "GUIDE.md", action: "open" });
  assert.equal(replay.receipt.replayed, true);
  assert.equal(f.opened.length, 1);

  // Non-openable extension is refused with details.reason: not_openable.
  await assert.rejects(
    f.call("file.open", { command_id: uuidv7(), root: wsRoot, path: "run.command", action: "open" }),
    code("E_INVALID_ARGUMENT", (e) => e.details?.reason === "not_openable"),
  );
  // A symlink named fake.md -> run.command is also refused (checks real basename too).
  await assert.rejects(
    f.call("file.open", { command_id: uuidv7(), root: wsRoot, path: "fake.md", action: "open" }),
    code("E_INVALID_ARGUMENT", (e) => e.details?.reason === "not_openable"),
  );

  // Reveal works for non-openable files too.
  await f.call("file.open", { command_id: uuidv7(), root: wsRoot, path: "run.command", action: "reveal" });
  assert.deepEqual(f.opened.at(-1), ["-R", realpathSync(cmd)]);

  // Outside-root abs_path works for reveal and safe open, refuses .git and relative paths.
  const outside = join(f.support, "outside.txt");
  writeFileSync(outside, "hello\n");
  await f.call("file.open", { command_id: uuidv7(), abs_path: outside, action: "open" });
  assert.deepEqual(f.opened.at(-1), [realpathSync(outside)]);

  await assert.rejects(
    f.call("file.open", { command_id: uuidv7(), abs_path: "relative.txt", action: "reveal" }),
    code("E_PATH_TRAVERSAL"),
  );
});
