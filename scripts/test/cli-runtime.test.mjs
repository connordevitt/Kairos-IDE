import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileManifest, LABELS, servicePlist, shellQuote, stageBenchmarkResults, stageRuntime, syncStableExec, verifyManifest } from "../cli-runtime.mjs";
import { labelsFor } from "../service-units.mjs";

function put(path, body) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); }
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-runtime-")), repo = join(root, "repo");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const part of ["apps", "services", "packages"]) mkdirSync(join(repo, part), { recursive: true });
  const pkg = (part, name, dependencies = {}) => put(join(repo, part, "package.json"), JSON.stringify({ name, type: "module", exports: "./dist/index.js", dependencies }));
  pkg("apps/cli", "@kairos/cli", { "@kairos/kairosd": "workspace:*", "@fixture/dep": "1.0.0" });
  pkg("services/kairosd", "@kairos/kairosd", { "@kairos/storage": "workspace:*" });
  pkg("packages/storage", "@kairos/storage");
  pkg("services/kairos-term", "@kairos/kairos-term", { "@kairos/storage": "workspace:*" });
  put(join(repo, "apps/cli/dist/main.js"), 'import { data } from "@kairos/kairosd"; import dep from "@fixture/dep"; console.log(data + dep + process.argv.slice(2).join("|"));\n');
  put(join(repo, "services/kairosd/dist/index.js"), 'export { data } from "@kairos/storage";\n');
  put(join(repo, "services/kairosd/dist/main.js"), 'import { BUILD_FLAGS } from "./build-flags.js"; if(BUILD_FLAGS.testHooks) throw Error("test hooks"); console.log("real coordinator entry");\n');
  put(join(repo, "services/kairosd/dist/build-flags.js"), 'export const BUILD_FLAGS = { testHooks: true };\n');
  put(join(repo, "services/kairos-term/main.mjs"), 'import { data } from "@kairos/storage"; console.log(data);\n');
  put(join(repo, "packages/storage/dist/index.js"), 'import { readFileSync } from "node:fs"; export const data = readFileSync(new URL("../../../migrations/kairos/0001-fixture.sql", import.meta.url), "utf8");\n');
  put(join(repo, "migrations/kairos/0001-fixture.sql"), "migration:");
  put(join(repo, "apps/remote-web/dist/index.html"), "<!doctype html><title>Kairos</title>\n");
  put(join(repo, "node_modules/@fixture/dep/package.json"), '{"name":"@fixture/dep","version":"1.0.0","type":"module","exports":"./index.js","dependencies":{"leaf":"1.0.0"}}');
  put(join(repo, "node_modules/@fixture/dep/index.js"), 'import leaf from "leaf"; export default leaf;\n');
  put(join(repo, "node_modules/leaf/package.json"), '{"name":"leaf","version":"1.0.0","type":"module","exports":"./index.js"}');
  put(join(repo, "node_modules/leaf/index.js"), 'export default "dependency:";\n');
  put(join(repo, "target/release/kairos-pty"), "test native binary fixture");
  return { root, repo, out: join(root, "runtime with ' quote & space"), commit: "a".repeat(40) };
}

test("staged CLI runs without its repository, dependencies resolve, migrations survive, test hooks are disabled", (t) => {
  const f = fixture(t);
  const metadata = stageRuntime(f);
  const manifest = { ...metadata, files: fileManifest(f.out) };
  put(join(f.out, "manifest.json"), JSON.stringify(manifest));
  verifyManifest(f.out, manifest);
  // KAI-290: the manifest and both programs' packages name the version and commit. This fixture has no Git.
  assert.equal(manifest.app_version, "0.0.0+aaaaaaaaaaaa");
  for (const part of ["apps/cli", "services/kairosd"]) assert.equal(JSON.parse(readFileSync(join(f.out, part, "package.json"), "utf8")).version, manifest.app_version);
  // Removing the source proves that neither runtime resolution nor the wrapper
  // quietly relies on pnpm links back into the checkout.
  // M12 (KAI-094): kairosd's gateway serves the phone app from services/kairosd/remote-web.
  assert.ok(existsSync(join(f.out, "services/kairosd/remote-web/index.html")));
  rmSync(f.repo, { recursive: true });
  assert.equal(execFileSync(join(f.out, "bin/kairos"), ["one arg", "$(false)", "'quote'"], { encoding: "utf8" }).trim(), "migration:dependency:one arg|$(false)|'quote'");
  assert.equal(execFileSync(join(f.out, "node/bin/node"), [join(f.out, "kairosd/main.js")], { encoding: "utf8" }).trim(), "real coordinator entry");
  assert.equal(execFileSync(join(f.out, "node/bin/node"), [join(f.out, "kairos-term/main.js")], { encoding: "utf8" }).trim(), "migration:");
  put(join(f.out, "apps/cli/dist/main.js"), "tampered");
  assert.throws(() => verifyManifest(f.out, manifest), /does not match/);
});

test("staging rejects stub models, replacement of immutable runtimes, and escaping symlinks", (t) => {
  const f = fixture(t);
  assert.throws(() => stageRuntime({ ...f, modelEntry: "conformance/packaging/stubs/kairos-term.mjs" }), /real kairos-term/);
  assert.equal(existsSync(f.out), false);
  mkdirSync(f.out);
  assert.throws(() => stageRuntime(f), /already exists/);
  symlinkSync(f.repo, join(f.out, "outside"));
  assert.throws(() => fileManifest(f.out), /escapes/);
});

test("service units isolate host ownership, enable real model and restart only coordinator", () => {
  const runtime = "/tmp/a & <b>/runtime/v1", support = "/tmp/a & <b>";
  const coordinator = servicePlist("coordinator", runtime, support), host = servicePlist("host", runtime, support);
  assert.match(coordinator, /SuccessfulExit/);
  assert.match(coordinator, /KAIROS_PTY_LAUNCHD_LABEL/);
  assert.ok(coordinator.includes(LABELS.host));
  assert.match(host, /<key>KeepAlive<\/key><false\/>/);
  assert.match(host, /<key>RunAtLoad<\/key><false\/>/);
  assert.match(host, /<string>--model<\/string><string>process<\/string>/);
  assert.match(host, /kairos-term\/main.js/);
  assert.match(host, /a &amp; &lt;b&gt;/);
  assert.doesNotMatch(host, /AbandonProcessGroup|SuccessfulExit/);
  assert.throws(() => servicePlist("unknown", runtime, support));
});

test("wrapper shell quoting preserves literal substitution characters", () => {
  const argument = "a'b $(false) `false` ; &\nend";
  assert.equal(execFileSync("/bin/sh", ["-c", `printf '%s' ${shellQuote(argument)}`], { encoding: "utf8" }), argument);
});

test("install-cli plists are byte-identical to the pre-extraction output (KAI-081)", () => {
  // SHA-256 of servicePlist before it moved to service-units.mjs (origin/main f8cf045).
  const support = "/Users/u/Library/Application Support/Kairos", runtime = `${support}/runtime/cli-${"a".repeat(40)}`;
  const sha = (text) => createHash("sha256").update(text).digest("hex");
  assert.equal(sha(servicePlist("coordinator", runtime, support)), "7cfb0c5f2cc43648708b6bb8ee2b79f278987886e810d9944fe18462fce829e7");
  assert.equal(sha(servicePlist("host", runtime, support)), "4fb8e9eb75fee9739c09ea4b7416edb1eaa5f9498050dbda233ebc546de426c2");
  assert.equal(servicePlist("host", runtime, support, LABELS), servicePlist("host", runtime, support));
});

test("drill labels replace both labels, including the host label kairosd is told", () => {
  const labels = labelsFor("io.github.haelyra.kairos.drill-abc123");
  assert.deepEqual(labels, { coordinator: "io.github.haelyra.kairos.drill-abc123.kairosd", host: "io.github.haelyra.kairos.drill-abc123.kairos-pty" });
  const coordinator = servicePlist("coordinator", "/rt", "/support", labels);
  assert.ok(coordinator.includes(`<string>${labels.coordinator}</string>`) && coordinator.includes(`<string>${labels.host}</string>`));
  assert.ok(!coordinator.includes(`<string>${LABELS.coordinator}</string>`) && !coordinator.includes(`<string>${LABELS.host}</string>`));
  for (const bad of ["", "a b", "../x", "x/y", ".x", "x."]) assert.throws(() => labelsFor(bad), /Unsafe/);
});

test("a relocatable runtime's bin/kairos runs after the folder moves", (t) => {
  const f = fixture(t);
  stageRuntime({ ...f, relocatable: true });
  const moved = join(f.root, "moved runtime");
  renameSync(f.out, moved);
  assert.equal(execFileSync(join(moved, "bin/kairos"), ["x"], { encoding: "utf8" }).trim(), "migration:dependency:x");
});

test("staging refuses a checkout whose phone app (apps/remote-web) is not built (M12, KAI-094)", (t) => {
  const f = fixture(t);
  rmSync(join(f.repo, "apps/remote-web"), { recursive: true });
  assert.throws(() => stageRuntime(f), /phone app is not built/);
});

test("stable units run fixed programs outside the runtime but keep runtime entries (KAI-113)", () => {
  const support = "/Users/u/Library/Application Support/Kairos", runtime = `${support}/runtime/cli-${"b".repeat(40)}`;
  const args = (plist) => [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
  const coordinator = args(servicePlist("coordinator", runtime, support, LABELS, { stable: true }));
  const host = args(servicePlist("host", runtime, support, LABELS, { stable: true }));
  assert.equal(coordinator[1], `${support}/exec/kairosd`);
  assert.equal(coordinator[2], `${runtime}/kairosd/main.js`, "the app still reads the runtime from kairosd/main.js");
  assert.equal(host[1], `${support}/exec/kairos-pty`);
  assert.equal(host[host.indexOf("--model-entry") + 1], `${runtime}/kairos-term/main.js`);
  assert.equal(host[host.indexOf("--node-path") + 1], `${runtime}/node/bin/node`, "model children are attributed to kairos-pty");
  const later = `${support}/runtime/cli-${"c".repeat(40)}`;
  assert.equal(args(servicePlist("host", later, support, LABELS, { stable: true }))[1], host[1], "the program path survives a new install");
});

function stableFixture(t, node = "node v1", pty = "pty v1") {
  const root = mkdtempSync(join(tmpdir(), "kairos-stable-")), support = join(root, "support"), runtime = join(support, "runtime", "cli-x");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(join(runtime, "node/bin/node"), node);
  put(join(runtime, "kairos-pty/kairos-pty"), pty);
  return { root, support, runtime, exec: join(support, "exec") };
}

test("stable programs are created once, kept when identical, and replaced by rename when changed (KAI-113)", (t) => {
  const f = stableFixture(t);
  const first = syncStableExec(f.runtime, f.support);
  assert.deepEqual(first.changes.map((c) => [c.unit, c.status]), [["host", "created"], ["coordinator", "created"]]);
  first.commit();
  assert.equal(readFileSync(join(f.exec, "kairosd"), "utf8"), "node v1");
  assert.equal(readFileSync(join(f.exec, "kairos-pty"), "utf8"), "pty v1");
  assert.equal(statSync(join(f.exec, "kairosd")).mode & 0o777, 0o755);
  assert.equal(statSync(f.exec).mode & 0o777, 0o700);
  const inode = statSync(join(f.exec, "kairosd")).ino;
  const second = syncStableExec(f.runtime, f.support);
  assert.deepEqual(second.changes, [], "identical bytes leave both programs alone");
  assert.equal(statSync(join(f.exec, "kairosd")).ino, inode);

  writeFileSync(join(f.runtime, "kairos-pty/kairos-pty"), "pty v2");
  const running = statSync(join(f.exec, "kairos-pty")).ino;
  const third = syncStableExec(f.runtime, f.support);
  assert.deepEqual(third.changes.map((c) => [c.unit, c.status]), [["host", "replaced"]]);
  assert.equal(readFileSync(join(f.exec, "kairos-pty"), "utf8"), "pty v2");
  assert.notEqual(statSync(join(f.exec, "kairos-pty")).ino, running, "a new inode, never a write into the mapped file");
  third.restore();
  assert.equal(readFileSync(join(f.exec, "kairos-pty"), "utf8"), "pty v1");
  assert.equal(statSync(join(f.exec, "kairos-pty")).ino, running, "restore brings back the very same file");
  assert.deepEqual(readdirSync(f.exec).sort(), ["kairos-pty", "kairosd"]);
  syncStableExec(f.runtime, f.support).commit();
  assert.deepEqual(readdirSync(f.exec).sort(), ["kairos-pty", "kairosd"], "commit drops the backup");
});

test("a failed stable program move restores what it changed and leaves no stray files (KAI-113)", (t) => {
  const f = stableFixture(t);
  syncStableExec(f.runtime, f.support).commit();
  writeFileSync(join(f.runtime, "kairos-pty/kairos-pty"), "pty v2");
  writeFileSync(join(f.runtime, "node/bin/node"), "node v2");
  let calls = 0;
  const rename = (from, to) => { calls += 1; if (calls === 2) throw new Error("rename failed"); renameSync(from, to); };
  assert.throws(() => syncStableExec(f.runtime, f.support, { rename }), /rename failed/);
  assert.equal(readFileSync(join(f.exec, "kairos-pty"), "utf8"), "pty v1");
  assert.equal(readFileSync(join(f.exec, "kairosd"), "utf8"), "node v1");
  assert.deepEqual(readdirSync(f.exec).sort(), ["kairos-pty", "kairosd"]);

  const fresh = stableFixture(t);
  assert.throws(() => syncStableExec(fresh.runtime, fresh.support, { rename: (from, to) => { if (to.endsWith("kairosd")) throw new Error("rename failed"); renameSync(from, to); } }), /rename failed/);
  assert.deepEqual(readdirSync(fresh.exec), [], "a first install that fails creates nothing");

  const odd = stableFixture(t);
  mkdirSync(join(odd.exec, "kairos-pty"), { recursive: true });
  assert.throws(() => syncStableExec(odd.runtime, odd.support), /non-file stable program/);
});

test("only git-tracked benchmark results are staged for M11 reports (KAI-117)", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "kai117-results-"));
  const out = mkdtempSync(join(tmpdir(), "kai117-runtime-"));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });
  assert.equal(stageBenchmarkResults(repo, out), 0, "no Git: nothing staged");
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  git("init", "-q");
  mkdirSync(join(repo, "benchmarks/results/latency"), { recursive: true });
  writeFileSync(join(repo, "benchmarks/results/latency/a.json"), "{}\n");
  writeFileSync(join(repo, "benchmarks/results/latency/local-probe.json"), "{}\n");
  git("add", "benchmarks/results/latency/a.json");
  assert.equal(stageBenchmarkResults(repo, out), 1);
  assert.equal(readFileSync(join(out, "benchmarks/results/latency/a.json"), "utf8"), "{}\n");
  assert.equal(existsSync(join(out, "benchmarks/results/latency/local-probe.json")), false, "untracked results stay behind");
});
