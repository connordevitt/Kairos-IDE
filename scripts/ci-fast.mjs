// Per-commit smoke gate, hard-capped at two minutes (KAI-101).
// ci:fast < ci:quick (lane gate, changed workspaces) < ci:local (merge batch).
// It runs in place, not in a snapshot, and does not take the heavy lock: a
// two-minute job that queued behind a 15-minute ci:local would defeat its
// purpose. It bounds its own load instead: at most KAIROS_FAST_WORKERS test
// files (default 4) at once, and nothing that compiles Rust, no Tauri, packaging, or flood.
//
// Jobs run in parallel:
//   static  pins + toolchain, rustfmt when Rust changed, lint, typecheck   (about 10 s together)
//   build   tsc -b (incremental), then the test pool starts
//   tests   the core files in ci-fast-tests.json, plus test files changed
//           since the merge base, one `node --test` run per file
// Everything dies at the cap (KAIROS_FAST_CAP_SECONDS, default 120). A run
// over the cap fails with "over budget", which is distinct from a test failure.
// Usage: pnpm run ci:fast [--base <ref>] [--plan]
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runCapped } from "./ci-guard.mjs";
import { changedFiles } from "./ci-selection.mjs";
import { tapCount } from "./tap.mjs";

// The core set lives in ci-fast-tests.json, grouped by the reason each group
// is in it. Picked from the 2026-11-30 timing survey of all 266 test files and
// from the files fix commits touched since 2026-11-01. Every entry is
// deterministic under load: no PTY floods, no daemon restart races, no timing
// thresholds. Each file's seconds are its survey time, used to start the
// slowest first so the pool's tail stays short.
const manifest = JSON.parse(readFileSync(new URL("./ci-fast-tests.json", import.meta.url), "utf8"));
export const FAST_TESTS = manifest.groups.flatMap(({ why, files }) =>
  Object.entries(files).map(([path, seconds]) => ({ path, seconds, why })));

// Test files over 15 s alone, or bound to machine load. A changed file on this
// list is left to ci:quick and named in the output, not run here.
export const DEFERRED_TESTS = new Set(manifest.defer);

// Slow files worth their time only when their inputs changed: each runs when
// a changed path starts with one of its prefixes, even though it is slow.
export const TRIGGERS = manifest.triggers.map(({ why, prefixes, files }) => ({ why, prefixes, files: Object.keys(files) }));

// Inputs this lane never provides. A test file that reads one is deferred, and
// scripts/test/ci-fast.test.mjs keeps every core file free of them. The check
// reads the file's own text: a test that reaches the host only through a helper
// would still run, skip, and fail as "incomplete"; add it to defer if one appears.
export const NEEDS = [
  { pattern: /process\.env\.KAIROS_PTY_BIN/, reason: "needs the release PTY host (KAIROS_PTY_BIN), which ci:fast clears" },
  { pattern: /\.\.\/dist-renderer\//, reason: "reads the vite bundle, which ci:fast does not build" },
  { pattern: /process\.env\.KAIROS_TAILSCALE_LIVE\b/, reason: "is an opt-in live Tailscale test (KAIROS_TAILSCALE_LIVE=1) that changes this Mac's tailscale serve; it only skips here (KAI-094)" },
];

const TEST_FILE = /^(.+?)\/(test\/.+\.test\.mjs)$/;
const WORKSPACE_ROOTS = new Set(["conformance", "benchmarks", "scripts"]);

/** Splits a repo path into { workspace, file } or returns null for a non-test path. */
export function splitTestPath(path) {
  const match = TEST_FILE.exec(path);
  if (!match) return null;
  const [, workspace, file] = match;
  const parts = workspace.split("/");
  const known = WORKSPACE_ROOTS.has(workspace) || (parts.length === 2 && ["apps", "services", "packages"].includes(parts[0]));
  return known ? { workspace, file } : null;
}

/**
 * Returns the files to run, in start order: triggered and changed test files
 * first (the likeliest to fail, so the verdict comes early), then the core set
 * slowest first. A changed file on the defer list, or one that needs an input
 * this lane never provides, is deferred instead, unless a trigger selected it.
 * Each deferred entry is { path, reason }.
 */
export function selectTests(changed, { core = FAST_TESTS, defer = DEFERRED_TESTS, triggers = TRIGGERS, exists = () => true, read = () => "" } = {}) {
  const corePaths = new Set(core.map((entry) => entry.path));
  const added = [];
  const deferred = [];
  for (const { prefixes, files } of triggers) {
    if (!changed.some((path) => prefixes.some((prefix) => path.startsWith(prefix)))) continue;
    for (const file of files) if (!added.includes(file) && !corePaths.has(file) && exists(file)) added.push(file);
  }
  for (const path of changed) {
    if (!splitTestPath(path) || corePaths.has(path) || added.includes(path) || !exists(path)) continue;
    const need = NEEDS.find(({ pattern }) => pattern.test(read(path)));
    if (defer.has(path)) deferred.push({ path, reason: "slow or load-bound" });
    else if (need) deferred.push({ path, reason: need.reason });
    else added.push(path);
  }
  const ordered = [...core].sort((a, b) => b.seconds - a.seconds).map((entry) => entry.path);
  return { run: [...added, ...ordered], added, deferred };
}

const OUTPUT = /^(.+?)(\.d\.ts|\.js)$/;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

/**
 * Lists build outputs under <project>/dist whose source under <project>/src is
 * gone. tsc -b never deletes them, so a test importing a renamed module's old
 * dist file would pass here and fail in ci:quick's fresh snapshot.
 */
export function orphanOutputs(project, { exists = existsSync, list = (dir) => readdirSync(dir, { withFileTypes: true }) } = {}) {
  const orphans = [];
  const walk = (relative) => {
    const dir = join(project, "dist", relative);
    if (!exists(dir)) return;
    for (const entry of list(dir)) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { walk(path); continue; }
      const match = OUTPUT.exec(path);
      if (match && !SOURCE_EXTENSIONS.some((extension) => exists(join(project, "src", `${match[1]}${extension}`)))) {
        orphans.push(join(project, "dist", path));
      }
    }
  };
  walk("");
  return orphans;
}

export function parseFastArgs(input) {
  const args = input[0] === "--" ? input.slice(1) : input;
  const options = { base: "origin/main", plan: false };
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base") {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error("--base needs a value");
      options.base = value;
    } else if (args[i] === "--plan") options.plan = true;
    else throw new Error(`unknown option ${args[i]}`);
  }
  return options;
}

function positive(raw, fallback, name) {
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`);
  return value;
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const options = parseFastArgs(process.argv.slice(2));
  const capMs = positive(process.env.KAIROS_FAST_CAP_SECONDS, 120, "KAIROS_FAST_CAP_SECONDS") * 1000;
  const workers = positive(process.env.KAIROS_FAST_WORKERS, 4, "KAIROS_FAST_WORKERS");
  if (!Number.isInteger(workers)) throw new Error(`KAIROS_FAST_WORKERS must be a whole number, got "${process.env.KAIROS_FAST_WORKERS}"`);
  const diff = changedFiles(root, options.base);
  const { run, added, deferred } = selectTests(diff.files, {
    exists: (path) => existsSync(join(root, path)),
    read: (path) => readFileSync(join(root, path), "utf8"),
  });
  console.log(`ci:fast: merge base ${diff.base} (${options.base}); ${diff.files.length} changed paths; ${run.length} test files, ${workers} workers, ${capMs / 1000}s cap`);
  for (const path of added) console.log(`ci:fast: add ${path}: its inputs changed`);
  for (const { path, reason } of deferred) console.log(`ci:fast: defer changed ${path}: ${reason}; left to ci:quick`);
  if (diff.rust || diff.desktopRust) console.log("ci:fast: Rust inputs changed; ci:fast checks only their format, so run ci:quick before pushing");
  if (options.plan) return;
  if (!existsSync(join(root, "node_modules"))) throw new Error("dependencies missing; run pnpm install --frozen-lockfile first");

  const started = performance.now();
  const remaining = () => Math.max(0, capMs - (performance.now() - started));
  // Pinned node from the install, never a Homebrew node earlier on PATH.
  const node = existsSync(join(root, "node_modules/.bin/node")) ? join(root, "node_modules/.bin/node") : process.execPath;
  const env = { ...process.env, CI: "true", NODE_OPTIONS: "" };
  // A release host would turn host tests on; this lane keeps them off.
  delete env.KAIROS_PTY_BIN;
  const live = new Set();
  const failures = [];
  let overBudget = false;
  const job = async (label, command, args, cwd = root) => {
    if (remaining() === 0) { overBudget = true; failures.push(label); return { ok: false, output: "" }; }
    const result = await runCapped(command, args, { cwd, env, capMs: remaining(), onSpawn: (child) => live.add(child) });
    if (result.timedOut) overBudget = true;
    console.log(`ci:fast: ${result.ok ? "pass" : "FAIL"} ${label} (${result.seconds.toFixed(1)}s${result.timedOut ? ", killed at the cap" : ""})`);
    if (!result.ok) {
      failures.push(label);
      if (!result.timedOut) process.stdout.write(result.output.slice(-20_000));
    }
    return result;
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => {
    for (const child of live) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already exited. */ }
    }
    console.error(`ci:fast: stopped by ${signal}`);
    process.exit(1);
  });
  // Windows has no `pnpm` program to spawn, only shims that need a shell (pnpm.cmd, pnpm.ps1). There
  // pnpm's own script runs under this Node instead: `pnpm run` names it in npm_execpath.
  const [pnpmCommand, ...pnpmPrefix] = process.platform === "win32" && process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ["pnpm"];
  const pnpmJob = (label, args) => job(label, pnpmCommand, [...pnpmPrefix, "--config.verify-deps-before-run=false", ...args]);
  const pnpm = (label, script) => pnpmJob(label, ["run", "-s", script]);

  const statics = (async () => {
    await pnpm("pins", "check:pins");
    await pnpm("toolchain", "check:toolchain");
    if (diff.files.some((path) => path.endsWith(".rs") || path === "rustfmt.toml")) {
      // Formatting compiles nothing and takes under a second. A minimal Rust install has no rustfmt;
      // .github/workflows/rust.yml still checks those changes.
      if (spawnSync("cargo", ["fmt", "--version"], { cwd: root, stdio: "ignore" }).status === 0) await job("rustfmt", node, ["scripts/rust-checks.mjs", "fmt"]);
      else console.log("ci:fast: skip rustfmt: cargo fmt is not installed (rustup component add rustfmt)");
    }
  })();
  const lint = pnpm("lint", "lint");
  const typecheck = pnpm("typecheck", "typecheck");
  const tests = (async () => {
    // Tests import dist. tsc -b is incremental: under 2 s, about 0.7 s from clean.
    const projects = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8")).references.map(({ path }) => join(root, path));
    for (const orphan of projects.flatMap((project) => orphanOutputs(project))) {
      console.log(`ci:fast: remove ${orphan.slice(root.length)}: its source is gone`);
      rmSync(orphan, { force: true });
    }
    const build = await pnpmJob("build", ["exec", "tsc", "-b"]);
    if (!build.ok) return;
    const queue = [...run];
    const one = async (path) => {
      const { workspace, file } = splitTestPath(path);
      const result = await job(path, node, ["--test", "--test-concurrency=1", "--test-timeout=120000", "--test-reporter=tap", file], join(root, workspace));
      if (!result.ok) return;
      const tests = tapCount(result.output, "tests");
      const passed = tapCount(result.output, "pass");
      const skipped = tapCount(result.output, "skipped");
      if (!passed || tests !== passed + skipped || tapCount(result.output, "cancelled")) {
        console.log(`ci:fast: FAIL ${path}: incomplete test summary (${passed}/${tests})`);
        failures.push(path);
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async () => {
      // Stop starting files after the first failure: the verdict is already red.
      while (queue.length && !failures.length) await one(queue.shift());
    }));
    if (queue.length && failures.length) console.log(`ci:fast: ${queue.length} test files not started after the first failure`);
  })();
  await Promise.all([statics, lint, typecheck, tests]);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (failures.length) {
    console.error(`ci:fast: FAIL in ${seconds}s${overBudget ? " (over budget)" : ""}: ${failures.join(", ")}`);
    process.exitCode = 1;
  } else console.log(`ci:fast: PASS in ${seconds}s`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { console.error(`ci:fast: ${error.message}`); process.exitCode = 1; }
}
