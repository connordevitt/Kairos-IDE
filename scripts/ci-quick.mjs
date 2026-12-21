// Fast lane gate. Public runs always enter through the shared heavy wrapper.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { defaultCacheDir, runCapped } from "./ci-guard.mjs";
import { changedFiles, DESKTOP_RUST_DIR, readWorkspaces, selectWorkspaces } from "./ci-selection.mjs";
import { snapshotSource } from "./ci-snapshot.mjs";
import { testBudget } from "./ci-test-budget.mjs";
import { guard as installTierGuard } from "./install-tier.mjs";
import { junitSkipLines, tapCount } from "./tap.mjs";

// pnpm 11 otherwise auto-installs before run/exec, including in a snapshot whose
// dependency links intentionally refer to the existing external package store.
const PNPM_NO_INSTALL = "--config.verify-deps-before-run=false";

export function parseQuickArgs(input) {
  const args = input[0] === "--" ? input.slice(1) : input;
  const options = { base: "origin/main", plan: false, guardArgs: [] };
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (["--base", "--max-wait"].includes(flag)) {
      const value = args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      if (flag === "--base") options.base = value;
      else {
        if (!Number.isFinite(Number(value)) || Number(value) < 0) throw new Error("--max-wait takes non-negative minutes");
        options.guardArgs.push(flag, value);
      }
    } else if (flag === "--no-wait") options.guardArgs.push(flag);
    else if (flag === "--plan") options.plan = true;
    else throw new Error(`unknown option ${flag}`);
  }
  return options;
}

// The desktop crate's dependency tree takes minutes to compile cold, so its step
// shares one target directory across snapshots (an explicit caller value wins).
// Dependencies are keyed by registry path and hit; only the crate itself rebuilds.
// kairos-pty keeps its disposable per-snapshot target.
export function desktopCargoEnv(env, caller = process.env.CARGO_TARGET_DIR) {
  return { ...env, CARGO_TARGET_DIR: caller ?? join(homedir(), "Library/Caches/kairos/cargo-target-tauri") };
}

// The shared desktop target directory names kairos-desktop's artifacts by
// workspace-relative paths, so every worktree and snapshot writes the same
// files, and cargo judges them fresh by mtime alone. A build from another
// worktree that finishes after this snapshot was copied would pass as fresh and
// run that worktree's code (found by KAI-080, 2026-11-23). Marking every crate
// source newer than any artifact forces cargo to rebuild this snapshot's crate.
export function touchDesktopSources(dir, now = new Date()) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "gen") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) count += touchDesktopSources(path, now);
    else if (entry.isFile()) { utimesSync(path, now, now); count += 1; }
  }
  return count;
}

async function runSnapshot(root, selection, { started, onSpawn }) {
  const env = { ...process.env, CI: "true", NODE_OPTIONS: "", PYTHONDONTWRITEBYTECODE: "1" };
  // Real host coverage belongs to ci:local's release-host build.
  delete env.KAIROS_PTY_BIN;
  delete env.NODE_PATH;
  env.INIT_CWD = root;
  // Each Cargo invocation defaults to its own disposable cwd, including nested
  // ci:local test clones. Never inherit a caller's source-checkout target path.
  delete env.CARGO_TARGET_DIR;
  // pnpm injects source-checkout bins. The snapshot must resolve its own tools.
  env.PATH = [join(root, "node_modules/.bin"), ...(env.PATH ?? "").split(delimiter).filter((entry) => !entry.includes("node_modules"))].join(delimiter);
  const step = async (label, command, args, cwd = root, capMs = 900_000, stepEnv = env) => {
    console.log(`ci:quick: ${label}: ${command} ${args.join(" ")}`);
    const remaining = 3_600_000 - (performance.now() - started);
    if (remaining <= 0) throw new Error("60-minute job cap exceeded");
    const result = await runCapped(command, args, { cwd, env: stepEnv, capMs: Math.min(capMs, remaining), onSpawn,
      onData: (chunk) => process.stdout.write(chunk) });
    console.log(`ci:quick: ${result.ok ? "pass" : "FAIL"} ${label} (${result.seconds.toFixed(3)}s${result.timedOut ? ", cap exceeded" : ""})`);
    if (!result.ok) throw new Error(`${label} failed`);
    return result;
  };
  await step("lint", "pnpm", [PNPM_NO_INSTALL, "run", "lint"]);
  await step("typecheck", "pnpm", [PNPM_NO_INSTALL, "run", "typecheck"]);
  // Tests import dist. Build only selected workspaces and their runtime inputs,
  // including inputs pulled in by non-manifest test imports.
  const all = readWorkspaces(root);
  const needed = new Set(selection.workspaces.map((workspace) => workspace.name));
  let size;
  do {
    size = needed.size;
    for (const workspace of all) if (needed.has(workspace.name)) {
      for (const input of workspace.inputs) needed.add(input);
    }
  } while (size !== needed.size);
  const configs = all.filter((workspace) => needed.has(workspace.name) && existsSync(join(root, workspace.path, "tsconfig.json")))
    .map((workspace) => `${workspace.path}/tsconfig.json`);
  if (configs.length) await step("build test inputs", "pnpm", [PNPM_NO_INSTALL, "exec", "tsc", "-b", ...configs]);
  if (needed.has("@kairos/desktop")) await step("renderer test input", "pnpm", [PNPM_NO_INSTALL, "--filter", "@kairos/desktop", "run", "build:renderer"]);
  for (const workspace of selection.workspaces) {
    const cwd = join(root, workspace.path);
    if (!existsSync(join(cwd, "test"))) throw new Error(`${workspace.path}: no test directory`);
    const junit = join(root, `quick-${workspace.name.replaceAll(/[^a-z0-9]/gi, "-")}.xml`);
    const result = await step(workspace.name, process.execPath, ["--test", `--test-concurrency=${testBudget().total}`, "--test-timeout=120000",
      "--test-reporter=tap", "--test-reporter-destination=stdout", "--test-reporter=junit",
      `--test-reporter-destination=${junit}`, "test/**/*.test.mjs"], cwd, 600_000);
    const tests = tapCount(result.output, "tests");
    const passed = tapCount(result.output, "pass");
    const skipped = tapCount(result.output, "skipped");
    if (!passed || tests !== passed + skipped || tapCount(result.output, "cancelled")) throw new Error(`${workspace.name}: incomplete test summary`);
    for (const line of junitSkipLines(workspace.path, readFileSync(junit, "utf8"), `${root}/`)) console.log(line);
    console.log(`ci:quick: ${workspace.name}: ${passed}/${tests}, ${skipped} skipped`);
    if (workspace.path === "benchmarks") await step("benchmarks/preflight", "python3", ["-m", "unittest"], join(root, "benchmarks/preflight"));
  }
  if (selection.rust || selection.desktopRust) await step("Rust format", process.execPath, ["scripts/rust-checks.mjs", "fmt"]);
  if (selection.rust) await step("Rust lints", process.execPath, ["scripts/rust-checks.mjs", "clippy", "pty"]);
  if (selection.rust) await step("Rust crate tests", "cargo", ["test", "--locked", "-p", "kairos-pty"]);
  if (selection.desktopRust) {
    const manifest = `${DESKTOP_RUST_DIR}/Cargo.toml`;
    // The crate arrives with KAI-077; a change to rust-toolchain.toml alone must not fail before it exists.
    if (existsSync(join(root, manifest))) {
      console.log(`ci:quick: Desktop Rust crate tests: marked ${touchDesktopSources(join(root, DESKTOP_RUST_DIR))} crate files newer than the shared target`);
      await step("Desktop Rust lints", process.execPath, ["scripts/rust-checks.mjs", "clippy", "desktop"], root, 900_000, desktopCargoEnv(env));
      await step("Desktop Rust crate tests", "cargo", ["test", "--locked", "--manifest-path", manifest], root, 900_000, desktopCargoEnv(env));
      // KAI-079 WP14: launch the probe build hidden, start a throwaway kairosd through launchd, quit, check it survives.
      await step("Desktop launch smoke", "node", ["apps/desktop/scripts/launch-smoke.mjs", "--build"], root, 1_800_000, desktopCargoEnv(env));
    }
    else console.log(`ci:quick: Desktop Rust crate tests skipped: ${manifest} does not exist yet`);
  }
}

async function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const args = process.argv.slice(2);
  const worker = args[0] === "--worker";
  const options = parseQuickArgs(worker ? args.slice(1) : args);
  const diff = changedFiles(root, options.base);
  const workspaces = readWorkspaces(root);
  const selected = selectWorkspaces(workspaces, diff.files);
  console.log(`ci:quick: merge base ${diff.base} (${options.base}); ${diff.files.length} changed paths`);
  for (const workspace of selected) console.log(`ci:quick: select ${workspace.name} (${workspace.path}): ${workspace.reasons.join("; ")}`);
  console.log(`ci:quick: Rust crate tests ${diff.rust ? "selected: Rust inputs changed" : "not selected"}`);
  console.log(`ci:quick: Desktop Rust crate tests ${diff.desktopRust ? `selected: ${DESKTOP_RUST_DIR} inputs changed` : "not selected"}`);
  if (options.plan) return;
  if (!worker) {
    // KAI-195: a commit whose files install with a drain must carry `Install-Tier: drain`.
    const tiers = installTierGuard(root, options.base);
    for (const path of tiers.uncommittedDrain) console.log(`ci:quick: note: uncommitted ${path} installs with a drain; commit it with the trailer "Install-Tier: drain"`);
    if (tiers.problems.length > 0) {
      for (const problem of tiers.problems) console.error(`ci:quick: install tier: ${problem}`);
      process.exitCode = 1;
      return;
    }
    const child = spawn("pnpm", [PNPM_NO_INSTALL, "run", "heavy", "--", "--label", "ci:quick", ...options.guardArgs, "--", process.execPath,
      fileURLToPath(import.meta.url), "--worker", "--base", options.base], { stdio: "inherit" });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
    child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
    await new Promise((resolve) => child.on("close", (code) => { process.exitCode = code ?? 1; resolve(); }));
    return;
  }
  const owner = JSON.parse(readFileSync(join(defaultCacheDir(), "ci-local.lock/owner.json"), "utf8"));
  if (owner.pid !== process.ppid || owner.job !== "ci:quick") throw new Error("internal worker requires its owning heavy wrapper");
  if (!existsSync(join(root, "node_modules"))) throw new Error("dependencies missing; run pnpm install --frozen-lockfile first");
  const started = performance.now();
  const snapshot = mkdtempSync(join(tmpdir(), "kairos-quick-"));
  let active = null;
  const stop = (signal) => {
    if (active) {
      try { process.kill(process.platform === "win32" ? active.pid : -active.pid, "SIGKILL"); } catch { /* Already exited. */ }
    }
    rmSync(snapshot, { recursive: true, force: true });
    console.error(`ci:quick: stopped by ${signal}`);
    process.exit(1);
  };
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((signal) => {
    const handler = () => stop(signal);
    process.on(signal, handler);
    return [signal, handler];
  });
  try {
    snapshotSource(root, snapshot, workspaces);
    await runSnapshot(snapshot, { workspaces: selected, rust: diff.rust, desktopRust: diff.desktopRust }, {
      started, onSpawn: (child) => { active = child; },
    });
    console.log(`ci:quick: PASS in ${((performance.now() - started) / 1000).toFixed(3)}s`);
  } catch (error) {
    console.error(`ci:quick: FAIL in ${((performance.now() - started) / 1000).toFixed(3)}s: ${error.message}`);
    process.exitCode = 1;
  } finally {
    for (const [signal, handler] of handlers) process.removeListener(signal, handler);
    rmSync(snapshot, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await main(); } catch (error) { console.error(`ci:quick: ${error.message}`); process.exitCode = 1; }
}
