// One version, from the Git tags (KAI-290).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareVersions } from "../kairos-services.mjs";
import { fullVersion, parseTag, repoVersion } from "../version.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-version-")), repo = join(root, "repo");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // No user or system Git settings: they could sign the commits or the tags.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", ...args], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", repo);
  const commit = (count = 1) => { for (let i = 0; i < count; i += 1) git("-C", repo, "commit", "--allow-empty", "-m", "c"); };
  return { root, repo, git, commit, tag: (name) => git("-C", repo, "tag", name), at: (rev) => repoVersion(repo, rev).version };
}

test("no tag, a tag, and after a tag, in one history that only goes up", (t) => {
  const r = repository(t), seen = ["0.0.160"];
  const now = (expected) => { assert.equal(r.at(), expected); seen.push(expected); };
  r.commit(3);
  now("0.1.0-dev.3");
  r.commit();
  r.tag("v0.1.0-rc.1");
  now("0.1.0-rc.1");
  r.commit(2);
  now("0.1.0-rc.1.dev.2");
  r.tag("v0.1.0-rc.2");
  now("0.1.0-rc.2");
  r.tag("v0.1.0"); // The same commit as the candidate: the release wins.
  now("0.1.0");
  r.commit(12);
  now("0.1.1-dev.12");
  r.commit();
  r.tag("v0.10.0");
  now("0.10.0");
  assert.equal(r.at("v0.1.0"), "0.1.0", "an older commit keeps its version");
  // The runtime cleanup keeps the two newest folders, so its order must agree.
  const folders = seen.map((version, i) => fullVersion(version, `${i % 2 ? "0" : "f"}123456789abcdef`));
  assert.deepEqual([...folders].reverse().sort(compareVersions), folders);
});

test("tags that are not releases do not count", (t) => {
  const r = repository(t);
  r.commit();
  for (const name of ["saved/old", "v9", "v9.9", "v9.9.9.9", "v09.0.0", "v9.0.0-beta.1", "vendor-9.0.0"]) { r.tag(name); assert.equal(parseTag(name), null, name); }
  assert.equal(r.at(), "0.1.0-dev.1");
});

test("a shallow clone knows a tag on its commit and otherwise says that it does not know", (t) => {
  const r = repository(t), url = pathToFileURL(r.repo).href;
  r.commit(3);
  r.tag("v0.2.0");
  r.git("clone", "--depth", "1", url, join(r.root, "tagged"));
  assert.equal(repoVersion(join(r.root, "tagged")).version, "0.2.0");
  r.commit();
  r.git("clone", "--depth", "1", url, join(r.root, "after"));
  const after = repoVersion(join(r.root, "after"));
  assert.equal(after.version, "0.0.0");
  assert.match(after.note, /shallow clone.*git fetch --unshallow --tags/);
});

test("a folder without Git has no version", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { version, note } = repoVersion(dir);
  assert.equal(version, "0.0.0");
  assert.match(note, /Git cannot read/);
});

test("no manifest sets a version: the tag is the only place", () => {
  const files = execFileSync("git", ["-C", REPO, "ls-files", "-z", "--", "package.json", "apps/*/package.json", "services/*/package.json", "packages/*/package.json",
    "services/kairos-pty/rust/Cargo.toml", "apps/desktop/src-tauri/Cargo.toml", "apps/desktop/src-tauri/tauri.conf.json"], { encoding: "utf8" }).split("\0").filter(Boolean);
  assert.ok(files.length > 10, `${files.length} manifests`);
  for (const file of files) {
    const text = readFileSync(join(REPO, file), "utf8");
    const version = file.endsWith(".toml") ? /^\[package\][^[]*?^version = "([^"]+)"/ms.exec(text)?.[1] : JSON.parse(text).version;
    assert.equal(version, "0.0.0", `${file} sets a version; tag the commit instead (scripts/version.mjs)`);
  }
});
