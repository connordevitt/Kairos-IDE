#!/usr/bin/env node
// Builds this checkout, stages an immutable runtime, then activates the two services.
//
// --commit <sha>: local macOS delivery from reviewed, clean, published main. Run under `pnpm run heavy`.
// --from-checkout: the current commit of any clone, on macOS, Linux or Windows (KAI-240). No check of
//   branch, origin, or which checkout it is.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { createConnection } from "node:net";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { executableName, fileManifest, LABELS, NODE_VERSION, placeKairosServices, placeReportFailure, shellQuote, signRuntime, stageBenchmarkResults, stageRuntime, syncStableExec, verifyManifest } from "./cli-runtime.mjs";
import { selectManager } from "./service-manager/index.mjs";
import * as launchd from "./service-manager/launchd.mjs";
import { waitUnloaded } from "./service-manager/launchd.mjs";
import { defaultSupportFor, socketDirectory } from "./service-units.mjs";

const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", timeout: 30_000, ...options });
// On Windows pnpm is often a .cmd file, which only a shell starts; every argument here is a fixed word.
const pnpm = (args, options) => (process.platform === "win32" ? run(["pnpm", ...args].join(" "), [], { ...options, shell: true }) : run("pnpm", args, options));
export { waitUnloaded };

const REPO = fileURLToPath(new URL("..", import.meta.url));
export const USAGE = "Usage: pnpm --config.verify-deps-before-run=false run heavy --no-wait -- node scripts/install-cli.mjs --commit <reviewed-main-sha> [--bin-dir <directory>]\nRequires macOS, pinned Node, clean canonical main matching origin/main, and no running product PTY host.\n\nUsage: node scripts/install-cli.mjs --from-checkout [--bin-dir <directory>]\nInstalls the current commit of this clone on macOS, Linux or Windows. Requires pinned Node, pnpm and Rust, installed packages (pnpm install), and no uncommitted changes to tracked files.\n";

export function parseArgs(argv) {
  const options = { commit: null, fromCheckout: false, binDir: join(homedir(), ".local", "bin"), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--help") options.help = true;
    else if (argv[i] === "--from-checkout") options.fromCheckout = true;
    else if (["--commit", "--bin-dir"].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      const key = argv[i] === "--commit" ? "commit" : "binDir";
      options[key] = argv[++i];
    } else throw new Error(`Unknown or incomplete option ${argv[i]}`);
  }
  if (options.fromCheckout && options.commit !== null) throw new Error("Use --commit or --from-checkout, not both");
  if (!options.help && !options.fromCheckout && !/^[a-f0-9]{40}$/.test(options.commit ?? "")) throw new Error("--commit must name the reviewed full main commit");
  options.binDir = resolve(options.binDir);
  return options;
}

export function verifySource(repo, expectedCommit, execute = run) {
  const git = (...args) => execute("git", ["-C", repo, ...args]).trim();
  const canonical = dirname(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (realpathSync(repo) !== realpathSync(canonical)) throw new Error("Shared installation requires the canonical checkout");
  if (git("symbolic-ref", "--short", "HEAD") !== "main") throw new Error("Shared installation requires main");
  if (git("status", "--porcelain").length) throw new Error("Canonical checkout is not clean");
  if (git("rev-parse", "HEAD") !== expectedCommit) throw new Error("Canonical HEAD differs from the reviewed commit");
  const remote = git("ls-remote", "--exit-code", "origin", "refs/heads/main").split(/\s+/)[0];
  if (remote !== expectedCommit || git("rev-parse", "refs/remotes/origin/main") !== expectedCommit) throw new Error("Remote main differs from the reviewed commit; fetch and review before installing");
  return { commit: expectedCommit, repository: realpathSync(repo), remoteMain: remote };
}

/** --from-checkout: the commit checked out here. The runtime is named by its commit, so tracked files must match it. */
export function checkoutSource(repo, execute = run) {
  const git = (...args) => execute("git", ["-C", repo, ...args]).trim();
  const commit = git("rev-parse", "HEAD");
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("This folder is not a Git clone with a commit");
  const changed = git("status", "--porcelain", "--untracked-files=no");
  if (changed) throw new Error(`Commit or undo your changes first; the installed runtime is named by its commit:\n${changed}`);
  return { commit, repository: realpathSync(repo) };
}

export function assertManagedLink(file, support) {
  let stat;
  try { stat = lstatSync(file); } catch (error) { if (error.code === "ENOENT") return; throw error; }
  if (!stat.isSymbolicLink()) throw new Error(`Refusing to replace an existing unmanaged command: ${file}`);
  const target = resolve(dirname(file), readlinkSync(file));
  const prefix = `${join(support, "runtime")}/`;
  if (!target.startsWith(prefix) || !target.endsWith("/bin/kairos")) throw new Error(`Command belongs to another installation: ${file}`);
}

/** Marks the two files below as this installer's, so it never replaces anyone else's command. */
const COMMAND_MARK = "Kairos command, written by scripts/install-cli.mjs";

/**
 * The `kairos` command on Windows, where a symlink needs administrator rights: kairos.cmd for cmd
 * and PowerShell, and an sh script for Git Bash. Both name the folder through %LOCALAPPDATA%, so
 * they hold no user name that cmd could misread.
 */
export function windowsCommands(version) {
  return {
    "kairos.cmd": `@rem ${COMMAND_MARK}\r\n@"%LOCALAPPDATA%\\Kairos\\runtime\\${version}\\bin\\kairos.cmd" %*\r\n`,
    kairos: `#!/bin/sh\n# ${COMMAND_MARK}\nexec "$(cygpath -u "$LOCALAPPDATA")/Kairos/runtime/${version}/bin/kairos" "$@"\n`,
  };
}

export function assertManagedCommands(binDir) {
  for (const name of Object.keys(windowsCommands(""))) {
    const file = join(binDir, name);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && !(stat.isFile() && readFileSync(file, "utf8").split("\n", 2).join("\n").includes(COMMAND_MARK))) throw new Error(`Refusing to replace an existing unmanaged command: ${file}`);
  }
}

/** Whether `directory` is on PATH, as the OS compares folder names. */
export function onPath(directory, path = process.env.PATH ?? "", platform = process.platform) {
  const same = platform === "win32" ? (text) => text.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase() : (text) => text;
  return path.split(platform === "win32" ? ";" : ":").some((entry) => same(entry) === same(directory));
}

export function rustArtifact(output, targetDirectory) {
  const artifacts = output.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.reason === "compiler-artifact" && row.target?.name === "kairos-pty" && row.target.kind.includes("bin") && row.executable);
  if (artifacts.length !== 1) throw new Error("Cargo must report exactly one kairos-pty executable");
  const executable = resolve(artifacts[0].executable);
  if (!executable.startsWith(`${resolve(targetDirectory)}${sep}`)) throw new Error("Cargo executable is outside the requested build directory");
  return executable;
}

export const readinessArgs = (support, sockets = join(support, "run"), endpoint = join(sockets, "ksp.sock")) => ["session", "list", "--json", "--support", support, "--socket", endpoint];

/** Why the last readiness check failed. A slow computer and a broken service need different help (KAI-240). */
export const probeProblem = ({ error, status, stderr }) => (error?.code === "ETIMEDOUT" ? "the kairos command did not answer in time"
  : `the kairos command ended with ${error?.code ?? status}${stderr ? `, ${stderr.trim().split("\n")[0].slice(0, 200)}` : ""}`);

// Callbacks keep the failure boundary testable without touching real LaunchAgents.
// Once new coordinator bootstrap begins, migrations may have run, so restoration
// of an older coordinator is deliberately forbidden.
// `exec` (KAI-113) moves the stable programs while both units are stopped and
// returns { restore() }, which recovery runs before the old plists come back.
export async function activateUnits({ previous, wasLoaded, state, stop, start, write, remove, noLiveHost, exec = () => null }) {
  let hostTouched = false, coordinatorMayHaveStarted = false, programs = null;
  const restoreFile = (unit) => previous[unit] === null ? remove(unit) : write(unit, previous[unit]);
  try {
    if (wasLoaded.coordinator) await stop("coordinator");
    await noLiveHost();
    hostTouched = true;
    if (state("host").loaded) await stop("host");
    programs = exec();
    write("host");
    start("host");
    write("coordinator");
    coordinatorMayHaveStarted = true;
    start("coordinator");
  } catch (error) {
    if (coordinatorMayHaveStarted) throw error;
    const recoveryErrors = [];
    const recover = async (work) => { try { await work(); } catch (failure) { recoveryErrors.push(failure.message); } };
    if (hostTouched) await recover(async () => {
      await noLiveHost();
      if (state("host").loaded) await stop("host");
      programs?.restore();
      restoreFile("host");
      if (wasLoaded.host) start("host");
    });
    await recover(() => {
      restoreFile("coordinator");
      if (wasLoaded.coordinator && !state("coordinator").loaded) start("coordinator");
    });
    if (recoveryErrors.length) throw new Error(`${error.message}; service restoration errors: ${recoveryErrors.join("; ")}`);
    throw error;
  }
}

const loadedService = (label) => launchd.status("host", { labels: { host: label } });

export function probeHostEndpoint(endpoint) {
  return new Promise((resolveProbe, reject) => {
    const connection = createConnection(endpoint);
    const finish = (error, live = false) => {
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error); else resolveProbe(live);
    };
    const timer = setTimeout(() => finish(new Error(`Cannot establish whether the product host is live at ${endpoint}`)), 1000);
    connection.once("connect", () => finish(null, true));
    connection.once("error", (error) => {
      if (error.code === "ENOENT" || error.code === "ECONNREFUSED") finish(null, false);
      else finish(error);
    });
  });
}

/** The terminals a host has open: each one is a session keeper, the host's own child (keeper.rs). Null: cannot tell. */
export function openTerminals(hostPid, list = () => run("/bin/ps", ["-axww", "-o", "ppid=,command="], { maxBuffer: 64 * 1024 * 1024 })) {
  try {
    return list().split("\n").filter((line) => Number.parseInt(line, 10) === hostPid && line.includes("--kairos-session-keeper")).length;
  } catch {
    return null;
  }
}

/**
 * The same, checked against the sessions the installed Kairos lists: the larger number counts, because too
 * few would let an update stop an agent. On Linux the processes were once 3 for 5 sessions. A kairosd that
 * does not answer leaves the processes alone to decide, so it cannot block its own repair.
 */
export async function terminalsInUse(hostPid, kairos = null, count = openTerminals) {
  const processes = count(hostPid);
  if (processes === null || kairos === null) return processes;
  const listed = await kairos(["session", "list", "--state", "running", "--all"]).then((answer) => answer.sessions.filter(here).length).catch(() => 0);
  return Math.max(processes, listed);
}

/** Another Mac's session, which the list of a linked Mac also has, carries its `host`. */
const here = (session) => !session?.host;

/**
 * Kairos is in use, so nothing was changed. Not a failure: install.sh and install.ps1 give it their own
 * exit code and file no report, because the text can name the user's tasks.
 */
export class InUse extends Error {
  exitCode = 4;
}

/**
 * The tasks whose agents hold `count` terminals open, asked of the installed Kairos: "KAI-7 Title".
 * Empty when it does not answer; a short list when `waitMs` ends first.
 */
export async function openTasks(count, kairos, waitMs = 10_000) {
  const names = [], until = Date.now() + waitMs;
  let found = 0;
  try {
    const done = (task) => ["resolved", "cancelled"].includes(task.status);
    const tasks = (await kairos(["task", "list", "--all"])).tasks.sort((a, b) => done(a) - done(b) || String(b.updated_at).localeCompare(String(a.updated_at)));
    const look = async () => {
      for (let task = tasks.shift(); task && found < count && Date.now() < until; task = tasks.shift()) {
        const open = (await kairos(["session", "list", "--task", task.task_id, "--state", "running", "--all"])).sessions.filter(here).length;
        if (open > 0) names.push(`${task.key} ${task.title}${open > 1 ? ` (${open})` : ""}`);
        found += open;
      }
    };
    await Promise.all(Array.from({ length: 6 }, look));
  } catch { /* The count alone is enough to refuse. */ }
  return names.sort();
}

// Kairos before 86f38b5b can keep listing a command that ended at once, and then there is nothing to close.
const ended = (open) => `\nIf ${open === 1 ? "it" : "one of them"} has already ended, \`kairos session list --state running --all\` shows its ID and \`kairos session terminate <ID>\` clears it.`;

/**
 * Refuses while a host runs. The host starts with the first agent and stays, so an install from a
 * checkout passes `terminals` and may replace a host that has none open (KAI-240).
 */
export async function assertNoLiveHost(support, host = loadedService(LABELS.host), sockets = join(support, "run"), endpoint = join(sockets, "pty.sock"), terminals = null, names = async () => []) {
  const open = host.pid && terminals ? await terminals(host.pid) : null;
  if (open === 0) return;
  if (open) {
    const tasks = await names(open);
    throw new InUse(`${open} ${open === 1 ? "terminal is still open in Kairos, and it keeps" : "terminals are still open in Kairos, and they keep"} running.${tasks.length ? `\n${tasks.map((task) => `  ${task}`).join("\n")}\n` : " "}Close your agents and terminals there, then run this again.${tasks.length ? ended(open) : ""}`);
  }
  if (host.pid && terminals) throw new InUse("Kairos cannot tell whether agents are still open, so nothing was stopped. Close them, restart this computer, then run this again.");
  if (host.pid) throw new Error(`PTY host ${host.pid} is running. Installation must wait for an approved drain; no live session was stopped.`);
  if (endpoint && await probeHostEndpoint(endpoint)) throw new Error("A direct or development PTY host is live on the product endpoint. Installation stopped without adopting or stopping it.");
}

export function writeAtomic(file, value, mode = 0o600, rename = renameSync) {
  const temporary = `${file}.tmp-${randomUUID()}`;
  const descriptor = openSync(temporary, "wx", mode);
  try {
    try { writeFileSync(descriptor, value); fsyncSync(descriptor); }
    finally { closeSync(descriptor); }
    rename(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Runs one install step; a failure carries the stage slug the failure reporter files it under. */
async function stage(slug, work) {
  try { return await work(); }
  catch (error) {
    if (error instanceof Error) error.stage ??= slug;
    throw error;
  }
}

/** Where an install goes: the user's own places, or a drill's, which must name every one of its own (macOS). */
export function placeOf({ support = null, labels = null, agentsDir } = {}, platform = process.platform) {
  const standard = defaultSupportFor(platform);
  const theirs = [support, labels?.host, labels?.coordinator, agentsDir];
  if (theirs.every((value) => !value)) return { support: standard, labels: LABELS, agentsDir: undefined };
  const taken = resolve(support ?? standard) === standard || Object.values(LABELS).some((label) => Object.values(labels ?? {}).includes(label));
  if (platform !== "darwin" || theirs.some((value) => !value) || taken) throw new Error("A drill needs its own support folder, both labels and agents folder, on macOS");
  return { support, labels, agentsDir };
}

/** `place` is for drills: a Kairos beside the user's own, never in its place. */
export async function install({ commit, fromCheckout = false, binDir }, repo = REPO, place = {}) {
  const platform = process.platform;
  if (platform !== "darwin" && !(fromCheckout && ["linux", "win32"].includes(platform))) throw new Error(fromCheckout ? `Installation from a checkout supports macOS, Linux and Windows, not ${platform}` : "Local CLI installation currently supports macOS only");
  if (process.versions.node !== NODE_VERSION) throw Object.assign(new Error(`Run the installer with pinned Node ${NODE_VERSION} (this is ${process.versions.node})`), { stage: "install-dependencies" });
  if (!fromCheckout) run("git", ["-C", repo, "fetch", "origin", "main"]);
  const verify = () => (fromCheckout ? checkoutSource(repo) : verifySource(repo, commit));
  const source = verify();
  commit = source.commit;
  const { support, labels, agentsDir } = placeOf(place, platform);
  const runtime = join(support, "runtime", `cli-${commit}`);
  const windows = platform === "win32";
  const command = join(binDir, windows ? "kairos.cmd" : "kairos");
  const ctx = { support, runtime, labels, agentsDir, stable: platform === "darwin" };
  const { manager, reason: noManager } = await selectManager(ctx);
  const sockets = platform === "linux" ? socketDirectory(support) : join(support, "run");
  const state = (unit) => manager.status(unit, ctx);
  // Windows names its pipes after an id that exists from the first install on; before it, no host can be live.
  const pipes = () => (windows ? manager.endpoints(ctx) : undefined);
  const ask = async (args) => JSON.parse((await promisify(execFile)(command, [...args, "--json", "--support", support], { timeout: 5_000, maxBuffer: 64 * 1024 * 1024 })).stdout);
  // Windows has no keepers to count, so there a running host always refuses.
  const terminals = (kairos) => (!fromCheckout ? null : windows ? () => null : (hostPid) => terminalsInUse(hostPid, kairos));
  const noLiveHost = (kairos = ask) => assertNoLiveHost(support, state("host"), sockets, windows ? pipes()?.host ?? null : undefined, terminals(kairos), (open) => openTasks(open, ask));
  const assertCommand = () => (windows ? assertManagedCommands(binDir) : assertManagedLink(command, support));
  assertCommand();
  await noLiveHost();
  mkdirSync(join(support, "runtime"), { recursive: true, mode: 0o700 });
  const lockPath = join(support, "cli-install.lock");
  const lock = openSync(lockPath, "wx", 0o600);
  // Windows junctions hold absolute paths, so that runtime is built in place; its manifest, written last, says it is whole.
  const staging = windows ? runtime : join(support, "runtime", `.cli-${commit}-${randomUUID()}`);
  // Read before anything can fail: the cleanup below must never delete an installed runtime.
  let whole = !windows || existsSync(join(runtime, "manifest.json"));
  try {
    writeFileSync(lock, JSON.stringify({ pid: process.pid, commit, started: new Date().toISOString() }));
    let manifest;
    if (!whole) rmSync(runtime, { recursive: true, force: true }); // Windows: an interrupted install's leftover.
    if (existsSync(runtime)) {
      manifest = JSON.parse(readFileSync(join(runtime, "manifest.json"), "utf8"));
      if (manifest.source_commit !== commit) throw new Error("Existing runtime has different source provenance");
      verifyManifest(runtime, manifest);
    } else {
      await stage("install-build", () => {
        pnpm(["--config.verify-deps-before-run=false", "exec", "tsc", "-b", "--force"], { cwd: repo, stdio: "inherit", timeout: 20 * 60_000 });
        // The remote gateway's phone app (M12, KAI-094) is a Vite build that tsc does not produce.
        pnpm(["--config.verify-deps-before-run=false", "--filter", "@kairos/remote-web", "run", "build:web"], { cwd: repo, stdio: "inherit", timeout: 10 * 60_000 });
      });
      const host = await stage("install-terminal-host", () => {
        const rustTarget = /^host: (\S+)$/m.exec(run("rustc", ["-vV"]))?.[1];
        if (platform === "darwin" && !rustTarget?.endsWith("-apple-darwin")) throw new Error("Rust host target is not macOS");
        if (!rustTarget) throw new Error("rustc does not report its host target");
        const targetDirectory = join(repo, "target", "cli-install");
        const cargoOutput = run("cargo", ["build", "--release", "--locked", "-p", "kairos-pty", "--target", rustTarget, "--target-dir", targetDirectory, "--message-format=json-render-diagnostics"], { cwd: repo, stdio: ["ignore", "pipe", "inherit"], timeout: 20 * 60_000, maxBuffer: 32 * 1024 * 1024 });
        return rustArtifact(cargoOutput, targetDirectory);
      });
      await stage("install-build", () => {
        verify();
        const metadata = stageRuntime({ repo, out: staging, runtime, commit, host });
        stageBenchmarkResults(repo, staging); // KAI-117: M11 reports read the installed commit's results
        placeKairosServices(staging);
        placeReportFailure(staging, repo);
        const signed = platform === "darwin" ? signRuntime(staging, repo) : [];
        manifest = { ...metadata, signed, files: fileManifest(staging) };
        writeFileSync(join(staging, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        verifyManifest(staging, manifest);
        // Prove the production graph loads before any service or command changes.
        run(join(staging, executableName("node/bin/node")), [join(staging, "apps/cli/dist/main.js"), "--help"]);
        run(join(staging, executableName("node/bin/node")), [join(staging, "kairosd/main.js"), "--version"]);
        if (!windows) renameSync(staging, runtime);
        whole = true;
      });
    }
    verify();
    for (const directory of [join(support, "run"), join(support, "logs"), binDir]) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const link = () => {
      assertCommand();
      if (windows) {
        for (const [name, text] of Object.entries(windowsCommands(`cli-${commit}`))) writeAtomic(join(binDir, name), text, 0o755);
        run(`"${command}" --help`, [], { shell: true });
        return;
      }
      const temporary = `${command}.tmp-${process.pid}`;
      symlinkSync(join(runtime, "bin/kairos"), temporary);
      renameSync(temporary, command);
      run(command, ["--help"]);
    };
    const pathContainsBin = onPath(binDir);
    if (noManager) {
      link();
      // activate moves services that an earlier install left to this runtime; ensure never does.
      const start = `${shellQuote(join(runtime, "bin/kairos-services"))} ${existsSync(manager.file("coordinator", ctx)) ? "activate" : "ensure"}`;
      return { status: "installed-not-started", reason: noManager, start, command, runtime, commit, pathContainsBin };
    }
    return await stage("install-services", async () => {
      await noLiveHost();
      const previous = {};
      for (const unit of ["host", "coordinator"]) {
        const file = manager.file(unit, ctx);
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        previous[unit] = existsSync(file) ? readFileSync(file, "utf8") : null;
      }
      const wasLoaded = Object.fromEntries(Object.keys(LABELS).map((unit) => [unit, state(unit).loaded]));
      for (const unit of ["host", "coordinator"]) if (wasLoaded[unit] && previous[unit] === null) throw new Error(`Cannot safely replace loaded ${unit} without its existing ${platform === "darwin" ? "plist" : "unit file"}`);
      const planned = Object.fromEntries(Object.keys(LABELS).map((unit) => [unit, manager.render(unit, ctx)]));
      // Validate both complete files before stopping anything.
      if (platform === "darwin") for (const unit of ["host", "coordinator"]) {
        const probe = join(support, "run", `cli-plist-${unit}-${randomUUID()}.plist`);
        try { writeFileSync(probe, planned[unit], { flag: "wx", mode: 0o600 }); run("/usr/bin/plutil", ["-lint", probe]); }
        finally { rmSync(probe, { force: true }); }
      }
      // Keep recovery evidence even if the service manager or readiness fails after activation.
      const receiptPath = join(support, `cli-install-${commit}-${Date.now()}.json`);
      const receipt = { source, runtime, command, status: "activating", previousPlists: previous, started: new Date().toISOString() };
      const record = (fields = {}) => writeAtomic(receiptPath, `${JSON.stringify(Object.assign(receipt, fields), null, 2)}\n`);
      record();
      let programs = null;
      try {
        await activateUnits({
          previous, wasLoaded, noLiveHost: () => noLiveHost(null), state,
          exec: () => {
            if (platform !== "darwin") return null; // Fixed program paths exist for macOS privacy entries only (KAI-113).
            programs = syncStableExec(runtime, support);
            record({ stablePrograms: programs.changes });
            return programs;
          },
          stop: async (unit) => {
            manager.stop(unit, ctx);
            if (platform === "darwin") await waitUnloaded(() => state(unit));
          },
          start: (unit) => manager.start(unit, ctx),
          write: (unit, content = planned[unit]) => manager.install(unit, ctx, content),
          remove: (unit) => manager.remove(unit, ctx),
        });
        const until = Date.now() + 20_000;
        let ready = false, last = "";
        while (Date.now() < until) {
          const args = readinessArgs(support, sockets, pipes()?.ksp);
          const probe = windows
            ? spawnSync(join(runtime, "node/bin/node.exe"), [join(runtime, "apps/cli/dist/main.js"), ...args], { encoding: "utf8", timeout: 5_000, windowsHide: true })
            : spawnSync(join(runtime, "bin/kairos"), args, { encoding: "utf8", timeout: 1500 });
          if (!probe.error && probe.status === 0) { JSON.parse(probe.stdout); ready = true; break; }
          last = probeProblem(probe);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!ready) throw new Error(`Installed coordinator did not become ready: ${last}. See ${join(support, "logs")}`);
        const service = state("coordinator");
        const running = platform !== "linux" ? service.output : readFileSync(`/proc/${service.pid ?? "none"}/cmdline`, "utf8");
        if (!service.pid || !running.includes(join(runtime, "kairosd/main.js"))) throw new Error("Coordinator process does not match the installed runtime");
        link();
        programs?.commit();
        record({ status: "installed", coordinatorPid: service.pid, finished: new Date().toISOString(), manifest: join(runtime, "manifest.json") });
        const stopsAtLogout = platform === "linux" && !existsSync(join("/var/lib/systemd/linger", userInfo().username));
        return { status: "installed", command, runtime, coordinatorPid: service.pid, commit, receipt: receiptPath, pathContainsBin, ...(stopsAtLogout ? { stopsAtLogout } : {}) };
      } catch (error) {
        record({ status: "activation-failed", error: error.message, finished: new Date().toISOString() });
        throw error;
      }
    });
  } finally {
    // Only this invocation's unfinished staging directory and lock are removed.
    if (!windows || !whole) rmSync(staging, { recursive: true, force: true });
    closeSync(lock);
    rmSync(lockPath);
  }
}

/** Hands a failed step to scripts/report-failure.mjs. Never throws, and a source without the reporter is fine. */
export async function reportStageFailure(error, repo = REPO) {
  const script = join(repo, "scripts", "report-failure.mjs");
  if (!existsSync(script)) return null;
  const folder = mkdtempSync(join(tmpdir(), "kairos-install-"));
  const log = join(folder, "error.log");
  try {
    const detail = [error.message, error.stderr, error.stdout].filter(Boolean).map(String).join("\n");
    writeFileSync(log, `${detail.slice(-64 * 1024)}\n`, { mode: 0o600 });
    const { reportFailure } = await import(pathToFileURL(script).href);
    return await reportFailure({ stage: error.stage ?? "install-services", exitCode: Number.isInteger(error.status) ? error.status : 1, log });
  } catch {
    return null;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) process.stdout.write(USAGE);
    else {
      const result = await install(options);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (result.stopsAtLogout) process.stderr.write("\nKairos and its agents stop when you log out. To keep them running, run: loginctl enable-linger\n");
      if (!result.pathContainsBin) process.stderr.write(`\n${options.binDir} is not on your PATH, so add it to use the kairos command.\n`);
      if (result.start) process.stderr.write(`\nKairos is installed, but its services are not running: ${result.reason}.\nThis is normal in a container. Start them by hand (and again after a restart) with:\n\n  ${result.start}\n\n`);
    }
  } catch (error) {
    process.stderr.write(`kairos install: ${error.message}\n`);
    if (error.stage && !(error instanceof InUse) && process.argv.includes("--from-checkout")) await reportStageFailure(error);
    process.exitCode = error.exitCode ?? 1;
  }
}
