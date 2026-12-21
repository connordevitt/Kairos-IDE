#!/usr/bin/env node
// Desktop launch smoke (KAI-073 WP14, KAI-079 criteria 4 and 5). It launches a
// probe build of the Tauri app hidden, lets the injected launch probe report
// through probe_report, and asserts the report: the page runs on the app
// origin with the M13 section 9.1 baseline, an ungranted plugin command is
// denied, daemon_status sees no kairosd, and daemon_ensure_started starts a
// real kairosd through a throwaway LaunchAgent and reaches it with KSP hello.
// Next it presses File > New Window in the real menu bar and asserts a second
// workbench window that loads its tasks from that same kairosd, then closes it
// and asserts the first one stays (KAI-330).
// Then it quits the app and asserts kairosd is still running and answering,
// because launchd owns it, never the app (M13 section 8, U8).
//
// Usage: node apps/desktop/scripts/launch-smoke.mjs (--build | --binary <probe build>) [--kairosd <main.js>] [--node <node>]
// --build compiles the probe build itself (`cargo build --features
// probe,tauri/custom-protocol`, shared CARGO_TARGET_DIR) and copies the
// binary out before running it, because another worktree may overwrite the
// shared target's kairos-desktop. A custom-protocol build serves the bundled
// renderer on the app origin, so no dev server or port is involved.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const LABEL_PREFIX = "io.github.haelyra.kairos.kairosd.smoke-";
const REPORT_TIMEOUT_MS = 60_000;
// M13-C12 cold-start budget: BUDGET_MS in conformance/packaging/cold-start.mjs
// (master plan section 5.2). Not imported: that module loads the packaged-app probe.
export const COLD_START_BUDGET_MS = 3000;
// The window must be visible within the budget plus the project's 2x perf band.
// This smoke runs a debug build under load, so it reports the value and fails
// only past the band; the timed C12 gate stays in cold-start.mjs.
export const VISIBLE_BY_MS = 2 * COLD_START_BUDGET_MS;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const xml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function parseArgs(argv) {
  const options = { binary: null, build: false, kairosd: join(REPO, "services/kairosd/dist/main.js"), node: process.execPath };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--build") {
      options.build = true;
      continue;
    }
    const key = { "--binary": "binary", "--kairosd": "kairosd", "--node": "node" }[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(`Unknown or incomplete option ${argv[i]}`);
    options[key] = resolve(argv[++i]);
  }
  if (!options.binary === !options.build) throw new Error("pass exactly one of --build or --binary <probe build of kairos-desktop>");
  return options;
}

const CRATE = join(REPO, "apps/desktop/src-tauri");

/** The shared-target rule (KAI-080): crate sources newer than any artifact, so cargo rebuilds this checkout's crate. */
function touchCrate(dir = CRATE, now = new Date()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "gen") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) touchCrate(path, now);
    else if (entry.isFile()) utimesSync(path, now, now);
  }
}

/** The executable cargo reports for kairos-desktop's bin target. */
export function binaryFromCargo(output) {
  const rows = output.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line));
  const bins = rows.filter((row) => row.reason === "compiler-artifact" && row.target?.name === "kairos-desktop" && row.target.kind.includes("bin") && row.executable);
  if (bins.length !== 1) throw new Error(`cargo reported ${bins.length} kairos-desktop executables, expected 1`);
  return bins[0].executable;
}

/** Repo-relative folders of the named workspaces and every workspace they depend on. */
export function workspaceClosure(names, repo = REPO) {
  const dirs = new Map();
  for (const group of ["apps", "services", "packages"]) {
    for (const dir of readdirSync(join(repo, group))) {
      const manifest = join(repo, group, dir, "package.json");
      if (existsSync(manifest)) dirs.set(JSON.parse(readFileSync(manifest, "utf8")).name, `${group}/${dir}`);
    }
  }
  const seen = new Set();
  const visit = (name) => {
    const dir = dirs.get(name);
    if (!dir || seen.has(dir)) return;
    seen.add(dir);
    const manifest = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8"));
    for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) visit(dependency);
  };
  names.forEach(visit);
  return [...seen].sort();
}

/** Builds the workspaces, the renderer, and the probe app; returns a private copy of the binary. */
function buildProbe(into) {
  const run = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
  // As ci:quick's "build test inputs": compile the workspaces the renderer and
  // kairosd import, then rebuild the renderer so the bundle is never stale.
  const configs = workspaceClosure(["@kairos/desktop", "@kairos/kairosd"]).map((dir) => `${dir}/tsconfig.json`).filter((path) => existsSync(join(REPO, path)));
  run("pnpm", ["exec", "tsc", "-b", ...configs], REPO);
  run("pnpm", ["--filter", "@kairos/desktop", "run", "build:renderer"], REPO);
  touchCrate();
  const env = { ...process.env, CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library/Caches/kairos/cargo-target-tauri") };
  const output = execFileSync("cargo", ["build", "--locked", "--features", "probe,tauri/custom-protocol", "--message-format=json-render-diagnostics"], { cwd: CRATE, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000 });
  const copy = join(into, "kairos-desktop-probe");
  copyFileSync(binaryFromCargo(output), copy);
  chmodSync(copy, 0o755);
  return copy;
}

export function plist(label, node, kairosd, support) {
  const args = [node, kairosd, "--support", support];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>ProcessType</key><string>Interactive</string>
<key>StandardErrorPath</key><string>${xml(join(support, "logs", "kairosd.stderr.log"))}</string>
</dict></plist>\n`;
}

/** Checks one probe report against the launch baseline; returns failure messages. */
export function checkReport(steps) {
  const failures = [];
  const expect = (condition, message) => condition || failures.push(message);
  const page = steps.page ?? {};
  expect(page.origin === "tauri://localhost", `page origin is ${page.origin}, not tauri://localhost`);
  expect(page.cspBlocksEval === true, "the CSP did not block eval in the page");
  expect(page.tauriGlobalAbsent === true, "window.__TAURI__ is present (withGlobalTauri must be false)");
  expect(page.nodeGlobalsAbsent === true, "a Node global is present in the page");
  const security = steps.security_report ?? {};
  expect(security.ok === true, `security_report failed: ${JSON.stringify(security.error)}`);
  const report = security.value ?? {};
  expect(report.webview === "workbench" && report.window === "workbench", "security_report names another webview or window");
  expect(Array.isArray(report.webviewPlugins) && report.webviewPlugins.length === 0, "a plugin grants the webview permissions");
  expect(typeof report.csp === "string" && report.csp.includes("script-src 'self'"), `unexpected CSP ${report.csp}`);
  expect(report.sandboxDisabled === false, "the app runs with a sandbox-disabling switch");
  expect(Array.isArray(report.permissions) && !report.permissions.includes("allow-probe-report"), "the workbench capability grants probe_report");
  const ungranted = steps.ungranted_plugin ?? {};
  expect(ungranted.ok === false, "an ungranted plugin command (plugin:app|version) was allowed");
  const status = steps.daemon_status ?? {};
  expect(status.ok === true && status.value?.state === "absent", `daemon_status before start: ${JSON.stringify(status)}`);
  const ensure = steps.daemon_ensure_started ?? {};
  const started = ensure.value ?? {};
  expect(ensure.ok === true && ["ready", "recovering"].includes(started.state), `daemon_ensure_started: ${JSON.stringify(ensure)}`);
  expect(started.startedBy === "launchd", `kairosd was started by ${started.startedBy}, not launchd`);
  expect(started.hello?.protocol?.major === 1, "the hello response does not carry KSP major 1");
  // M13-C12 mark: the window was shown by window_ready, within the budget plus the band.
  const firstPaintMs = steps.security_report_final?.value?.firstPaintMs;
  expect(typeof firstPaintMs === "number", "firstPaintMs is null: the renderer never called window_ready, so the window never showed");
  expect(typeof firstPaintMs !== "number" || firstPaintMs <= VISIBLE_BY_MS, `the window became visible after ${firstPaintMs} ms, past ${VISIBLE_BY_MS} ms (C12 budget ${COLD_START_BUDGET_MS} ms x 2)`);
  expect(steps.done !== undefined, "the probe never reported done");
  // KAI-330: File > New Window (Cmd+N) opened a second workbench on the same kairosd.
  const menu = steps.new_window_menu ?? {};
  expect(menu.item?.menu === "File" && menu.item.index === 0 && menu.item.key === "n", `File > New Window (Cmd+N) is not first in the menu: ${JSON.stringify(menu.item)}`);
  expect(menu.shown === true, `the second window never showed; in front is ${menu.front}`);
  const second = steps.second_window ?? {};
  expect(second.label === "workbench-2" && second.statusBar != null, `the second window did not load its tasks: ${JSON.stringify(second)}`);
  expect(second.security?.value?.webview === "workbench-2" && second.security.value.window === "workbench-2", `the second window's security_report: ${JSON.stringify(second.security)}`);
  expect(second.ungranted?.ok === false, "an ungranted plugin command was allowed in the second window");
  const epoch = started.hello?.daemon_epoch;
  expect(epoch !== undefined && second.daemon?.value?.hello?.daemon_epoch === epoch, `the second window reached another kairosd: ${JSON.stringify(second.daemon)}`);
  const closed = steps.second_window_closed ?? {};
  expect(closed.front === "workbench" && closed.open?.length === 1, `closing the second window did not leave just the first: ${JSON.stringify(closed)}`);
  return failures;
}

/** Whether every step checkReport reads has arrived. */
const complete = (steps) => ["done", "new_window_menu", "second_window", "second_window_closed"].every((step) => steps[step] !== undefined);

/** One KSP hello (M2 section 4 frame, role desktop); resolves with the response envelope. */
export function kspHello(socket, token, timeoutMs = 2000) {
  return new Promise((resolveHello, reject) => {
    const conn = createConnection(socket);
    const timer = setTimeout(() => (conn.destroy(), reject(new Error("hello timed out"))), timeoutMs);
    let buffer = Buffer.alloc(0);
    conn.on("connect", () => {
      const body = Buffer.from(JSON.stringify({ v: 1, kind: "req", id: "1", type: "hello", body: { protocol: { major: 1, minor: 0 }, token, role: "desktop", capabilities: [], client: { name: "kairos-launch-smoke", version: "0.0.0" } } }));
      const header = Buffer.alloc(8);
      header.writeUInt32BE(body.length, 0);
      header[4] = 0x01;
      conn.write(Buffer.concat([header, body]));
    });
    conn.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 8 && buffer.length >= 8 + buffer.readUInt32BE(0)) {
        const length = buffer.readUInt32BE(0);
        const frame = buffer.subarray(8, 8 + length);
        const type = buffer[4];
        buffer = buffer.subarray(8 + length);
        if (type !== 0x01) continue;
        const message = JSON.parse(frame.toString("utf8"));
        if (message.kind === "res" && message.id === "1") {
          clearTimeout(timer);
          conn.end();
          resolveHello(message);
          return;
        }
      }
    });
    conn.on("error", (error) => (clearTimeout(timer), reject(error)));
  });
}

function launchd(args) {
  return spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 10_000 });
}

function servicePid(target) {
  const printed = launchd(["print", target]);
  const match = /^\s*pid = (\d+)$/m.exec(printed.stdout ?? "");
  return match ? Number(match[1]) : null;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parentOf(pid) {
  const out = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
  return Number(out.stdout.trim());
}

function readSteps(file) {
  if (!existsSync(file)) return {};
  const steps = {};
  for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) {
    const entry = JSON.parse(line);
    steps[entry.step] = entry;
  }
  return steps;
}

export async function runSmoke(options) {
  if (process.platform !== "darwin") return { status: "skipped", reason: "LaunchAgents are macOS only until Phase P: P.5" };
  // A short path: macOS caps a socket path near 104 bytes.
  const support = mkdtempSync("/tmp/kls-");
  let binary;
  try {
    binary = options.build ? buildProbe(support) : options.binary;
    for (const [name, path] of [["binary", binary], ["--kairosd", options.kairosd], ["--node", options.node]]) {
      if (!existsSync(path)) throw new Error(`${name} ${path} does not exist`);
    }
  } catch (error) {
    // A failed build or a missing input leaves no temporary folder behind.
    rmSync(support, { recursive: true, force: true });
    throw error;
  }
  chmodSync(support, 0o700);
  mkdirSync(join(support, "logs"), { mode: 0o700 });
  const label = `${LABEL_PREFIX}${randomUUID().slice(0, 8)}`;
  const target = `gui/${process.getuid()}/${label}`;
  const plistPath = join(support, `${label}.plist`);
  const out = join(support, "probe.jsonl");
  writeFileSync(plistPath, plist(label, options.node, options.kairosd, support));
  const result = { status: "failed", label, support, binary, failures: [], evidence: {} };
  let app = null;
  try {
    app = spawn(binary, [], {
      env: { ...process.env, KAIROS_PROBE_OUT: out, KAIROS_SUPPORT: support, KAIROS_PROBE_LAUNCH_AGENT: plistPath, KAIROS_PROBE_LAUNCH: "1" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    app.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-4000)));
    const exited = new Promise((done) => app.once("exit", (code, signal) => done({ code, signal })));
    const deadline = Date.now() + REPORT_TIMEOUT_MS;
    while (Date.now() < deadline && !complete(readSteps(out)) && app.exitCode === null) await sleep(100);
    const steps = readSteps(out);
    result.evidence.steps = steps;
    result.failures.push(...checkReport(steps));
    if (!complete(steps)) result.failures.push(`no complete report within ${REPORT_TIMEOUT_MS} ms; app stderr: ${stderr.trim()}`);

    // Criterion 4: the app's kairosd belongs to launchd, and quitting the app leaves it running.
    const pid = servicePid(target);
    result.evidence.kairosd = { pid, ppid: pid ? parentOf(pid) : null };
    if (!pid) result.failures.push("launchd reports no kairosd pid for the smoke unit");
    else if (result.evidence.kairosd.ppid !== 1) result.failures.push(`kairosd's parent is ${result.evidence.kairosd.ppid}, not launchd`);
    app.kill("SIGTERM");
    result.evidence.appExit = await Promise.race([exited, sleep(10_000).then(() => "still running after 10 s")]);
    if (pid) {
      await sleep(500);
      const survived = alive(pid);
      const token = readFileSync(join(support, "run", "ksp.token"), "utf8");
      const hello = await kspHello(join(support, "run", "ksp.sock"), token).catch((error) => ({ ok: false, error: error.message }));
      result.evidence.afterQuit = { kairosdAlive: survived, samePid: servicePid(target) === pid, helloOk: hello.ok === true, daemonEpoch: hello.body?.daemon_epoch ?? null };
      if (!survived) result.failures.push("kairosd stopped when the app quit");
      if (hello.ok !== true) result.failures.push(`kairosd does not answer hello after the app quit: ${JSON.stringify(hello.error)}`);
    }
    if (result.failures.length === 0) result.status = "passed";
    return result;
  } finally {
    if (app && app.exitCode === null && app.signalCode === null) app.kill("SIGKILL");
    launchd(["bootout", target]);
    for (let i = 0; i < 50 && launchd(["print", target]).status === 0; i += 1) await sleep(100);
    rmSync(support, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = await runSmoke(parseArgs(process.argv.slice(2)));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === "failed" ? 1 : 0;
}
