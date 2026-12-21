// M9 section 4.3's cleanup operations against scratch repositories (KAI-088 lane B): snapshot
// archives tracked and untracked work without touching the worktree or its index and restores
// byte for byte; createRef and updateRef are compare-and-swap; worktreeMove and worktreeRemove
// refuse what Git would, before Git runs; isIntegrated finds ancestor, cherry-picked, and
// squash-merged work and keeps genuinely unmerged work; fingerprint sees a second edit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ARCHIVE_IDENTITY, ZERO_OID, archiveRef, slugOfWorktree, trashManifestPath, trashPath, utcStamp } from "@kairos/git";
import { GIT_PATH, git, makeRepo, scratch, testGit } from "./helpers.mjs";

const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708200";

function withWorktree(t, name = "kai-1") {
  const s = scratch("kairos-cleanup-ops-");
  t.after(s.cleanup);
  const repo = makeRepo(s.dir);
  const path = join(repo.primary, ".worktrees", name, "agents", AGENT);
  git(repo.primary, "worktree", "add", "-q", "-b", `kairos/${name}-${AGENT}`, path, repo.head);
  return { s, repo, path, branch: `kairos/${name}-${AGENT}` };
}

test("names: archive ref, trash path, manifest, and slug parsing follow section 2", () => {
  const stamp = utcStamp(Date.UTC(2026, 10, 26, 19, 14, 39, 123));
  assert.equal(stamp, "20261126T191439Z");
  const plan = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708201";
  assert.equal(archiveRef("kai-1", AGENT.toUpperCase(), stamp, plan), `refs/kairos/archive/kai-1/${AGENT}/${stamp}-${plan}`);
  assert.equal(trashPath("/r", "kai-1", AGENT, stamp), `/r/.worktrees/.trash/kai-1/${AGENT}-${stamp}`);
  assert.equal(trashManifestPath("/r/.worktrees/.trash/kai-1/x"), "/r/.worktrees/.trash/kai-1/x.manifest.json");
  assert.equal(slugOfWorktree("/r", `/r/.worktrees/kai-1/agents/${AGENT}`), "kai-1");
  assert.equal(slugOfWorktree("/r", `/r/.worktrees/.trash/agents/${AGENT}`), null);
  assert.equal(slugOfWorktree("/r", "/elsewhere/kai-1/agents/x"), null);
  assert.equal(execFileSync(GIT_PATH, ["check-ref-format", archiveRef("kai-1", AGENT, stamp, plan)]).length, 0);
});

test("snapshot archives tracked edits and untracked files, never ignored ones, and leaves the worktree and index alone", async (t) => {
  const { repo, path } = withWorktree(t);
  const g = testGit();
  writeFileSync(join(path, "README.md"), "edited\n");
  writeFileSync(join(path, "new.txt"), "untracked\n");
  mkdirSync(join(path, "deep", "er"), { recursive: true });
  writeFileSync(join(path, "deep", "er", "x.bin"), Buffer.from([0, 1, 2, 255]));
  writeFileSync(join(path, ".gitignore"), "build/\n");
  mkdirSync(join(path, "build"));
  writeFileSync(join(path, "build", "out.o"), "ignored\n");
  git(path, "add", "README.md");
  writeFileSync(join(path, "README.md"), "edited twice\n"); // staged and unstaged differ
  const indexBefore = readFileSync(join(git(path, "rev-parse", "--path-format=absolute", "--git-dir"), "index"));
  const statusBefore = git(path, "status", "--porcelain=v1");

  const snap = await g.snapshot(path, "kairos archive: test");
  assert.equal(snap.parent, repo.head);
  assert.equal(git(path, "status", "--porcelain=v1"), statusBefore, "the worktree status is unchanged");
  assert.deepEqual(readFileSync(join(git(path, "rev-parse", "--path-format=absolute", "--git-dir"), "index")), indexBefore, "the real index is byte-identical");
  assert.equal(git(path, "show", "-s", "--format=%an <%ae>|%cn <%ce>", snap.oid), `${ARCHIVE_IDENTITY.GIT_AUTHOR_NAME} <${ARCHIVE_IDENTITY.GIT_AUTHOR_EMAIL}>|${ARCHIVE_IDENTITY.GIT_COMMITTER_NAME} <${ARCHIVE_IDENTITY.GIT_COMMITTER_EMAIL}>`);
  assert.equal(git(path, "show", `${snap.oid}:README.md`), "edited twice", "the worktree bytes win over the staged ones");
  assert.equal(git(path, "show", `${snap.oid}:new.txt`), "untracked");
  assert.deepEqual(execFileSync(GIT_PATH, ["show", `${snap.oid}:deep/er/x.bin`], { cwd: path }), Buffer.from([0, 1, 2, 255]));
  assert.throws(() => git(path, "cat-file", "-e", `${snap.oid}:build/out.o`), "ignored files are not archived");
});

test("snapshot works with no Git identity configured (M9-C13's no-identity fixture)", async (t) => {
  const { path } = withWorktree(t);
  const home = join(path, "..", "..", "..", "..", "..", "home");
  mkdirSync(home, { recursive: true });
  const bare = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "EMAIL"));
  const g = testGit({ env: { ...bare, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  writeFileSync(join(path, "work.txt"), "w\n");
  const snap = await g.snapshot(path, "kairos archive: no identity");
  assert.equal(git(path, "show", "-s", "--format=%an", snap.oid), "Kairos archive");
});

test("createRef is create-only and updateRef is compare-and-swap; a moved ref is classified before Git runs", async (t) => {
  const { repo } = withWorktree(t);
  const g = testGit();
  const ref = `refs/kairos/archive/kai-1/${AGENT}/x`;
  await g.createRef(repo, ref, repo.head);
  assert.equal(git(repo.primary, "rev-parse", ref), repo.head);
  await assert.rejects(g.createRef(repo, ref, repo.head), (e) => e.code === "E_GIT_FAILED" && e.details.error_class === "ref_moved");
  git(repo.primary, "commit", "-q", "--allow-empty", "-m", "two");
  const two = git(repo.primary, "rev-parse", "HEAD");
  await assert.rejects(g.updateRef(repo, ref, two, two), (e) => e.details.error_class === "ref_moved" && e.details.found === repo.head);
  await g.updateRef(repo, ref, two, repo.head);
  assert.equal(git(repo.primary, "rev-parse", ref), two);
  await assert.rejects(g.updateRef(repo, "heads/short", two, ZERO_OID), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(g.updateRef(repo, "refs/bad..name", two, ZERO_OID), { code: "E_INVALID_ARGUMENT" });
});

test("worktreeMove moves a dirty worktree with its admin entry; refuses locked, occupied, and unregistered", async (t) => {
  const { repo, path, branch } = withWorktree(t);
  const g = testGit();
  writeFileSync(join(path, "dirty.txt"), "d\n");
  const to = join(repo.primary, ".worktrees", ".trash", "kai-1", `${AGENT}-x`);
  mkdirSync(join(repo.primary, "occupied"));
  await assert.rejects(g.worktreeMove(repo, path, join(repo.primary, "occupied")), { code: "E_PATH_OCCUPIED" });
  await assert.rejects(g.worktreeMove(repo, join(repo.primary, "nope"), to), { code: "E_INVALID_ARGUMENT" });
  git(repo.primary, "worktree", "lock", path);
  await assert.rejects(g.worktreeMove(repo, path, to), { code: "E_INVALID_ARGUMENT" });
  git(repo.primary, "worktree", "unlock", path);
  await g.worktreeMove(repo, path, to);
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(join(to, "dirty.txt"), "utf8"), "d\n");
  const listed = (await g.worktreeList(repo.commonDir)).find((w) => w.path === to);
  assert.equal(listed.branch, `refs/heads/${branch}`);
});

test("hasSubmodules sees a gitlink in the index", async (t) => {
  const { path } = withWorktree(t);
  const g = testGit();
  assert.equal(await g.hasSubmodules(path), false);
  git(path, "update-index", "--add", "--cacheinfo", `160000,${git(path, "rev-parse", "HEAD")},sub`);
  assert.equal(await g.hasSubmodules(path), true);
});

test("worktreeRemove removes a registered worktree and prunes; never the primary or an unregistered path", async (t) => {
  const { repo, path } = withWorktree(t);
  const g = testGit();
  writeFileSync(join(path, "dirty.txt"), "d\n");
  await assert.rejects(g.worktreeRemove(repo, repo.primary), { code: "E_INVALID_ARGUMENT" });
  await assert.rejects(g.worktreeRemove(repo, join(repo.primary, "nope")), { code: "E_INVALID_ARGUMENT" });
  await g.worktreeRemove(repo, path);
  assert.equal(existsSync(path), false);
  assert.equal((await g.worktreeList(repo.commonDir)).some((w) => w.path === path), false);
  assert.ok(existsSync(join(repo.primary, "README.md")), "the primary checkout is untouched");
});

test("isIntegrated: ancestor, cherry-picked, and squash-merged work is integrated; unmerged work is not", async (t) => {
  const { repo, path, branch } = withWorktree(t);
  const g = testGit();
  const fresh = git(path, "rev-parse", "HEAD");
  assert.deepEqual(await g.isIntegrated(repo.primary, fresh, ["refs/heads/main"]), { integrated: true, via: "ancestor", target: "refs/heads/main" });

  writeFileSync(join(path, "a.txt"), "a\n");
  git(path, "add", "a.txt");
  git(path, "commit", "-q", "-m", "a");
  writeFileSync(join(path, "b.txt"), "b\n");
  git(path, "add", "b.txt");
  git(path, "commit", "-q", "-m", "b");
  const tip = git(path, "rev-parse", "HEAD");
  assert.deepEqual(await g.isIntegrated(repo.primary, tip, ["refs/heads/main"]), { integrated: false, via: null, target: null }, "unmerged work is kept");
  assert.deepEqual(await g.isIntegrated(repo.primary, tip, ["refs/heads/missing"]), { integrated: false, via: null, target: null }, "an unresolvable target is skipped");

  // Squash merge: main gains one commit with the branch's combined tree, then moves on.
  git(repo.primary, "merge", "-q", "--squash", branch);
  git(repo.primary, "commit", "-q", "-m", "squash");
  writeFileSync(join(repo.primary, "later.txt"), "later\n");
  git(repo.primary, "add", "later.txt");
  git(repo.primary, "commit", "-q", "-m", "later");
  const squashed = await g.isIntegrated(repo.primary, tip, ["refs/heads/missing", "refs/heads/main"]);
  assert.equal(squashed.integrated, true);
  assert.ok(squashed.via === "merge-tree" || squashed.via === "cherry", `found via ${squashed.via}`);
  assert.equal(squashed.target, "refs/heads/main");

  // Cherry-picked (rebased) commits match by patch ID.
  writeFileSync(join(path, "c.txt"), "c\n");
  git(path, "add", "c.txt");
  git(path, "commit", "-q", "-m", "c");
  const c = git(path, "rev-parse", "HEAD");
  git(repo.primary, "checkout", "-q", "-b", "other", "main");
  git(repo.primary, "cherry-pick", c);
  const viaCherry = await g.isIntegrated(repo.primary, c, ["refs/heads/other"]);
  assert.equal(viaCherry.integrated, true);
  git(repo.primary, "checkout", "-q", "main");

  // A branch edit that conflicts with the target stays unintegrated.
  writeFileSync(join(path, "README.md"), "branch side\n");
  git(path, "commit", "-q", "-am", "readme branch");
  writeFileSync(join(repo.primary, "README.md"), "main side\n");
  git(repo.primary, "commit", "-q", "-am", "readme main");
  assert.equal((await g.isIntegrated(repo.primary, git(path, "rev-parse", "HEAD"), ["refs/heads/main"])).integrated, false);
});

test("fingerprint: clean is clean; a second edit to a modified file changes the hash; detach does not", async (t) => {
  const { path } = withWorktree(t);
  const g = testGit();
  const clean = await g.fingerprint(path);
  assert.equal(clean.clean, true);
  writeFileSync(join(path, "README.md"), "one\n");
  const one = await g.fingerprint(path);
  writeFileSync(join(path, "README.md"), "two\n");
  const two = await g.fingerprint(path);
  assert.equal(one.clean, false);
  assert.deepEqual(one.dirty, { staged: 0, unstaged: 1, untracked: 0, conflicted: 0 });
  assert.notEqual(one.hash, two.hash);
  git(path, "checkout", "-q", "--detach");
  assert.equal((await g.fingerprint(path)).hash, two.hash, "the branch header is outside the hash");
});

test("KAI-317: a discarded worktree is restored at its path, on its branch or detached, with its changes uncommitted", async (t) => {
  const { repo, path, branch } = withWorktree(t);
  const g = testGit();
  const at = { primary: repo.primary, commonDir: repo.commonDir };
  writeFileSync(join(path, ".gitignore"), "build/\n");
  git(path, "add", ".gitignore");
  git(path, "commit", "-q", "-m", "ignore");
  const tip = git(path, "rev-parse", "HEAD");
  mkdirSync(join(path, "build"));
  writeFileSync(join(path, "build", "out.o"), "ignored\n");
  writeFileSync(join(path, "README.md"), "edited\n");
  writeFileSync(join(path, "new.txt"), "untracked\n");
  assert.deepEqual((await g.ignoredDirs(path)).map((d) => d.replace(/\/$/, "")), ["build"]);
  const snap = (await g.snapshot(path, "kairos archive: test")).oid;

  rmSync(path, { recursive: true, force: true });
  await g.worktreePrune(at);
  assert.equal((await g.worktreeList(repo.commonDir)).some((w) => w.path === path), false, "Git forgot the removed folder");
  await g.deleteBranch(at, branch, tip);

  await g.worktreeRestore(at, path, branch, tip, snap);
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), branch);
  assert.equal(git(path, "rev-parse", "HEAD"), tip, "the deleted branch is back at its commit, without the snapshot on it");
  assert.equal(readFileSync(join(path, "README.md"), "utf8"), "edited\n");
  assert.deepEqual(git(path, "status", "--porcelain").split("\n").map((l) => l.trim()).sort(), ["?? new.txt", "M README.md"]);
  await assert.rejects(g.worktreeRestore(at, path, branch, tip, null), (e) => e.code === "E_PATH_OCCUPIED");

  await g.worktreeRemove(at, path);
  await g.worktreeRestore(at, path, null, tip, null);
  assert.equal(git(path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
  assert.equal(git(path, "status", "--porcelain"), "");
});
