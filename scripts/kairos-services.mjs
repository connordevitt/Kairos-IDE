#!/usr/bin/env node
// The real kairos-services (M13 sections 6, 6.4, 7, 8). The app payload ships it
// as <rt>/bin/kairos-services.js beside service-units.mjs; the app runs
// `<rt>/node/bin/node <rt>/bin/kairos-services.js ensure` after staging. It
// installs, activates, inspects, and removes the two services that
// scripts/install-cli.mjs sets up, and garbage-collects old app runtimes (U6).
// service-manager/ holds the part that differs per OS: LaunchAgents on macOS,
// systemd user units on Linux (plain processes where there is no user session),
// logon tasks on Windows.
//
// "This runtime" is always the folder the script runs from:
// <support>/runtime/<version>/bin/kairos-services.js. It refuses to run anywhere else.
//
// Units: the user's real labels by default. KAIROS_SERVICE_LABEL_PREFIX picks
// throwaway labels for drills. A support folder other than the user's default
// with the default labels is refused, so a drill can never replace the user's
// kairosd unit (KAI-079 decision A, KAI-081).
//
// Usage: kairos-services ensure|activate|status|remove [--drain]|gc|start-host
//        (start-host is for kairosd, where no service manager can start the host)
// Output: one JSON object on stdout. Exit 0 on success, 3 on a refusal, 1 on error.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { selectManager } from "./service-manager/index.mjs";
import * as launchd from "./service-manager/launchd.mjs";
import { defaultSupportFor, LABELS, labelsFor, stableProgram } from "./service-units.mjs";

export const LABEL_PREFIX_ENV = "KAIROS_SERVICE_LABEL_PREFIX";
const UNITS = ["host", "coordinator"];
/** Session states that still own a process or may start one (M1 section 8). */
const ENDED = new Set(["exited", "failed"]);
const DRAIN_WAIT_MS = 15_000;

export class Refusal extends Error {}

/** <support>/runtime/<version>/bin/<script> → the runtime layout, or a refusal. */
export function layoutOf(scriptPath) {
  const rt = dirname(dirname(scriptPath));
  const runtimeDir = dirname(rt);
  const support = dirname(runtimeDir);
  const version = basename(rt);
  if (basename(runtimeDir) !== "runtime" || version.startsWith(".")) {
    throw new Refusal(`kairos-services runs only from <support>/runtime/<version>/bin, not ${rt}`);
  }
  return { rt, version, runtimeDir, support, run: join(support, "run"), logs: join(support, "logs") };
}

export const defaultSupport = (home = homedir()) => defaultSupportFor(process.platform, process.env, home);

/** The labels to use, refusing the user's real labels for any other support folder. */
export function labelsForLayout(layout, env = process.env, home = homedir()) {
  const prefix = env[LABEL_PREFIX_ENV];
  if (prefix) {
    const labels = labelsFor(prefix);
    if (labels.coordinator === LABELS.coordinator) throw new Refusal(`${LABEL_PREFIX_ENV} must differ from the default prefix`);
    return labels;
  }
  const real = (path) => (existsSync(path) ? realpathSync(path) : path);
  if (real(layout.support) !== real(defaultSupport(home))) {
    throw new Refusal(`support folder ${layout.support} is not the user's default; set ${LABEL_PREFIX_ENV} so the user's units are never replaced`);
  }
  return LABELS;
}

/** The runtime folder a plist names (see rtNamedByArguments in service-units.mjs). */
export const rtNamedBy = launchd.runtimeOf;

/** SemVer order: a pre-release (0.1.0-dev.5) is older than its release. The commit after "+" only breaks ties. */
export function compareVersions(a, b) {
  const read = (version) => {
    const [name, build = ""] = version.split("+"), [core, ...pre] = name.split("-");
    // "~" sorts after "-", so a release is newer than any of its pre-releases.
    const parts = [...core.split("."), ...(pre.length ? ["-", ...pre.join("-").split(".")] : ["~"])];
    return { build, parts: parts.map((part) => (/^\d+$/.test(part) ? Number(part) : part)) };
  };
  const { parts: pa, build: ba } = read(a), { parts: pb, build: bb } = read(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    if (pa[i] === pb[i]) continue;
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    if (typeof pa[i] !== typeof pb[i]) return typeof pa[i] === "number" ? -1 : 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return ba === bb ? 0 : ba < bb ? -1 : 1;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The commands over injectable system seams, so tests never touch the OS's service manager.
 * system: { kairos(args) -> {code,out}, commandLines() -> string } plus the manager's own seams
 * (launchd: launchctl(args), lint(file), uid; systemd: systemctl(args)).
 */
export function services({ layout, labels, agentsDir, system, manager = launchd, stable = false, waitMs = DRAIN_WAIT_MS, pollMs = 200 }) {
  const ctx = { support: layout.support, runtime: layout.rt, labels, agentsDir, stable, system };
  const unitFile = (unit) => manager.file(unit, ctx);
  const state = (unit) => {
    const { loaded, pid } = manager.status(unit, ctx);
    return { loaded, pid };
  };

  function writeUnit(unit) {
    for (const dir of [layout.run, layout.logs]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    manager.install(unit, ctx);
  }

  const namedRuntime = (unit) => (existsSync(unitFile(unit)) ? manager.runtimeOf(readFileSync(unitFile(unit), "utf8")) : null);

  /** This Mac's live sessions through this runtime's CLI (a linked Mac's are in the plain list too), or null when kairosd does not answer. */
  function liveSessions() {
    const listed = system.kairos(["session", "list", "--host", "this", "--all", "--json", "--support", layout.support]);
    if (listed.code === 5) return null;
    if (listed.code !== 0) throw new Error(`kairos session list failed (${listed.code}): ${listed.out}`);
    return JSON.parse(listed.out).sessions.filter((session) => !ENDED.has(session.state));
  }

  return {
    // Section 8 step 3: install missing units for this runtime and start kairosd.
    // An existing unit is never rewritten here; switching versions is activation's job (U4, U5).
    ensure() {
      const actions = {};
      for (const unit of UNITS) {
        const done = [];
        if (!existsSync(unitFile(unit))) {
          writeUnit(unit);
          done.push(manager.file === launchd.file ? "wrote plist" : "wrote unit");
        }
        const now = state(unit);
        if (!now.loaded) {
          manager.start(unit, ctx);
          done.push("bootstrapped");
        }
        if (unit === "coordinator" && now.loaded && !now.pid) {
          manager.kick(unit, ctx);
          done.push("kickstarted");
        }
        actions[unit] = done.join(", ") || "unchanged";
      }
      return { labels, actions };
    },

    // U5 first: the host unit moves to this runtime only while no host runs.
    // U4: the coordinator unit moves to this runtime and restarts; nothing else does.
    async activate() {
      const replace = async (unit) => {
        manager.stop(unit, ctx);
        if (manager.file === launchd.file) await launchd.waitUnloaded(() => state(unit));
        writeUnit(unit);
        manager.start(unit, ctx);
      };
      const host = state("host");
      let hostAction;
      if (host.pid) {
        hostAction = `deferred: host pid ${host.pid} still runs ${namedRuntime("host")}`;
      } else {
        await replace("host");
        hostAction = "rewritten";
      }
      await replace("coordinator");
      return { labels, coordinator: "rewritten and restarted", host: hostAction };
    },

    status() {
      const units = {};
      for (const unit of UNITS) {
        units[unit] = { label: labels[unit], plist: existsSync(unitFile(unit)) ? unitFile(unit) : null, rt: namedRuntime(unit), ...state(unit) };
      }
      return { units };
    },

    // Section 6.4: refuse with live sessions unless --drain; a refusal changes
    // nothing. --drain ends sessions through kairosd while it is up, then stops
    // kairosd, then removes both units. User data under <support> is kept.
    async remove({ drain = false } = {}) {
      let live = liveSessions();
      const host = state("host");
      if (live === null && host.pid) {
        return { refused: true, reason: `kairosd does not answer and host pid ${host.pid} runs; sessions cannot be counted or drained. Run kairos-services ensure, then retry` };
      }
      live ??= [];
      if (live.length > 0 && !drain) {
        return { refused: true, reason: `${live.length} live session(s); rerun with --drain to end them`, sessions: live.map((s) => ({ session_id: s.session_id, state: s.state })) };
      }
      const drained = [];
      for (const session of live) {
        const ended = system.kairos(["session", "terminate", session.session_id, "--json", "--support", layout.support]);
        drained.push({ session_id: session.session_id, exit: ended.code });
      }
      for (const deadline = Date.now() + waitMs; live.length > 0 && Date.now() < deadline; ) {
        await sleep(pollMs);
        live = liveSessions() ?? [];
      }
      if (live.length > 0) throw new Error(`${live.length} session(s) still live ${waitMs} ms after terminate; no unit was removed`);
      manager.stop("coordinator", ctx);
      manager.stop("host", ctx);
      for (const unit of UNITS) manager.remove(unit, ctx);
      return { refused: false, drained, removed: UNITS.map((unit) => labels[unit]), kept: layout.support };
    },

    // U6: delete an app runtime only when no unit names it, no process runs from
    // it, and it is not one of the two newest. CLI runtimes (cli-<commit>) belong
    // to scripts/install-cli.mjs and are never deleted here.
    gc() {
      const versions = readdirSync(layout.runtimeDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
        .map((entry) => entry.name);
      const app = versions.filter((name) => !name.startsWith("cli-")).sort(compareVersions);
      const newest = new Set(app.slice(-2));
      const named = new Set(UNITS.map(namedRuntime).filter(Boolean));
      const commands = system.commandLines();
      const decisions = {};
      for (const version of versions) {
        const rt = join(layout.runtimeDir, version);
        const reasons = [];
        if (version.startsWith("cli-")) reasons.push("CLI-installed runtime");
        if (newest.has(version)) reasons.push("one of the two newest");
        if (named.has(rt)) reasons.push("named by a unit");
        if (commands.includes(`${rt}/`) || commands.includes(`${rt}\\`)) reasons.push("a process runs from it");
        if (reasons.length === 0) {
          rmSync(rt, { recursive: true, force: true });
          decisions[version] = "deleted";
        } else {
          decisions[version] = `kept: ${reasons.join(", ")}`;
        }
      }
      return { decisions };
    },
  };
}

function run(command, args, timeout = 10_000) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
}

/** How to run this runtime's CLI: Windows has no executable bin/kairos wrapper, only its node entry. */
export function runtimeCli(layout, args, platform = process.platform) {
  return platform === "win32"
    ? { command: join(layout.rt, "node", "bin", "node.exe"), args: [join(layout.rt, "apps", "cli", "dist", "main.js"), ...args] }
    : { command: join(layout.rt, "bin", "kairos"), args };
}

export async function main(argv, scriptPath = fileURLToPath(import.meta.url), env = process.env) {
  const layout = layoutOf(scriptPath);
  const labels = labelsForLayout(layout, env);
  const system = {
    kairos: (args) => {
      const cli = runtimeCli(layout, args);
      return run(cli.command, cli.args, 30_000);
    },
    commandLines: () => {
      // Windows has no ps: the same command lines, one per line, from PowerShell.
      const listed = process.platform === "win32"
        ? run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"])
        : run("/bin/ps", ["-axww", "-o", "command="]);
      if (listed.code !== 0) throw new Error(`cannot list processes, so no runtime was deleted: ${listed.out}`);
      return listed.out;
    },
  };
  const ctx = { support: layout.support, runtime: layout.rt, labels };
  const { manager, reason } = await selectManager(ctx);
  if (reason) process.stderr.write(`kairos-services: no systemd user session (${reason}); the services run as plain processes and do not restart by themselves.\n`);
  // A CLI runtime on macOS keeps its programs at their fixed paths (KAI-113).
  const stable = process.platform === "darwin" && layout.version.startsWith("cli-") && existsSync(stableProgram("host", layout.support));
  const commands = services({ layout, labels, system, manager, stable });
  const [command, ...flags] = argv;
  switch (command) {
    case "ensure": return commands.ensure();
    case "activate": return commands.activate();
    case "status": return commands.status();
    case "remove": return commands.remove({ drain: flags.includes("--drain") });
    case "gc": return commands.gc();
    case "start-host": manager.kick("host", ctx); return { started: "host" };
    default: throw new Error("usage: kairos-services ensure|activate|status|remove [--drain]|gc");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (result) => {
      process.stdout.write(`${JSON.stringify({ ok: !result.refused, ...result })}\n`);
      process.exitCode = result.refused ? 3 : 0;
    },
    (error) => {
      process.stdout.write(`${JSON.stringify({ ok: false, refused: error instanceof Refusal, error: error.message })}\n`);
      process.exitCode = error instanceof Refusal ? 3 : 1;
    },
  );
}
