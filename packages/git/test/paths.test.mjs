// Git prints paths with forward slashes on every system. On Windows, `C:/x` from Git and `C:\x`
// from Node are the same folder, so Kairos must not compare them as text (found on Windows 11:
// a new agent's launch stopped for review because its worktree "was not listed").
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Git, nativePath, samePath } from "@kairos/git";

test("nativePath: Windows gets backslashes and an upper-case drive", () => {
  assert.equal(nativePath("C:/Users/a/.worktrees/x", "win32"), "C:\\Users\\a\\.worktrees\\x");
  assert.equal(nativePath("c:/Users/a", "win32"), "C:\\Users\\a");
  assert.equal(nativePath("C:\\Users\\a", "win32"), "C:\\Users\\a");
});

test("nativePath: macOS and Linux paths are returned unchanged", () => {
  for (const platform of ["darwin", "linux"]) {
    assert.equal(nativePath("/Users/a/.worktrees/x", platform), "/Users/a/.worktrees/x");
    assert.equal(nativePath("/odd\\name", platform), "/odd\\name");
  }
});

test("samePath: Windows ignores slash direction and case", () => {
  assert.equal(samePath("C:/Users/A/repo", "c:\\users\\a\\repo", "win32"), true);
  assert.equal(samePath("C:/Users/a/repo", "C:\\Users\\a\\other", "win32"), false);
});

test("samePath: macOS and Linux compare exactly, as before", () => {
  for (const platform of ["darwin", "linux"]) {
    assert.equal(samePath("/a/b", "/a/b", platform), true);
    assert.equal(samePath("/a/B", "/a/b", platform), false);
    assert.equal(samePath("/a/b/", "/a/b", platform), false);
  }
});

test("worktreeList finds a worktree by the path Node built for it, on this system", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-paths-"));
  try {
    const env = { ...process.env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@localhost", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@localhost" };
    const run = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8" });
    const primary = join(dir, "repo");
    run(dir, "init", "-q", "-b", "main", primary);
    writeFileSync(join(primary, "README.md"), "fixture\n");
    run(primary, "add", "README.md");
    run(primary, "commit", "-q", "-m", "init");
    const worktree = join(primary, ".worktrees", "task", "agent");
    run(primary, "worktree", "add", "-q", "-b", "agent", worktree, "HEAD");

    const list = await new Git({ gitPath: "git", env }).worktreeList(join(primary, ".git"));
    const entry = list.find((w) => samePath(w.path, worktree));
    assert.ok(entry, `listed: ${list.map((w) => w.path).join(", ")}`);
    assert.equal(entry.path, worktree);
    assert.equal(entry.branch, "refs/heads/agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
