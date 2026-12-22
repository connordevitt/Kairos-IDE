#!/usr/bin/env node
// KAI-195: the backend half of a drain (the "Drain now" button, or by hand), ported from the tested
// KAI-152/170/193 drain kits (~/Library/Caches/kairos/kai193-drain2/inner.sh, exit 0 on 2026-12-11).
// It runs as a launchd job (it stops the PTY host every agent terminal lives in), inside the heavy
// queue, inside scripts/drain.mjs (KAI-220), which has already paused every agent:
//   heavy.mjs -- node drain.mjs --hold-minutes 120 -- node drain-install.mjs --expected <sha>
// A coordinator from before KAI-220 cannot pause (coordinatorCanPause); then drain-launch runs this
// script without drain.mjs, and its own suspend_for_restart closes the agents, as the kits' drains did.
// Steps: guards; database backup; quit Kairos.app; close what the pause left (shells and command
// sessions) with session.suspend_for_restart; stop kairosd, then kairos-pty; fast-forward the
// canonical checkout to origin/main (the cutoff: with agents paused nothing pushes); pnpm install;
// install-cli, which starts the new host and kairosd (kairosd's startup pass resumes what was
// suspended); verify install-cli's receipt; write the drain receipt drain-<cutoff>-<ms>.json listing
// every drain-tier commit it installed, the commits that arrived after the button was pressed, and
// anything carried to the next drain.
// Frontend installs (Kairos.app, the iPhone app) are not part of the drain: agents install those
// (KAI-192 decision 1), and a launchd job cannot build them (macOS TCC, see the KAI-152 log).
// Usage: node scripts/drain-install.mjs [--repo <canonical>] [--support <dir>] [--state <dir>]
//          [--expected <sha>] [--dry-run]
// Exit codes (the kits' own): 0 installed (or dry run passed); 2x a setup check failed, nothing
// stopped; 34 the database backup failed, nothing stopped; 66 a session would not close, nothing
// installed; 62 install failed before switching runtimes, old services back; 61 the new kairosd does
// not answer.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyRange, lastDrain } from "./install-tier.mjs";

export const EXIT = { ok: 0, fetch: 23, notMain: 21, dirty: 22, unpushed: 24, expectedMissing: 26, runtime: 20, plan: 29, backup: 34, live: 66, restored: 62, silent: 61 };
const LABELS = { coordinator: "io.github.haelyra.kairos.kairosd", host: "io.github.haelyra.kairos.kairos-pty" };
const APP_ID = "io.github.haelyra.kairos";
const LIVE_STATES = "('starting','running','waiting_input','waiting_approval','blocked')";
const DEFAULT_REPO = fileURLToPath(new URL("..", import.meta.url));

/** Real system calls. Tests pass fakes with the same shape. */
/**
 * Whether the coordinator in `runtime` knows KAI-220's pause (`session.resume_paused`), read from
 * its bundled KSP schemas (app runtimes: node_modules/@kairos/ksp; install-cli runtimes:
 * packages/ksp). null when neither is there.
 */
export function coordinatorCanPause(runtime) {
  for (const ksp of ["node_modules/@kairos/ksp", "packages/ksp"]) {
    const file = join(runtime, ksp, "dist", "ksp", "schema-documents.generated.js");
    if (existsSync(file)) return readFileSync(file, "utf8").includes("session.resume_paused");
  }
  return null;
}

export function systemIo({ log = (line) => process.stdout.write(`${line}\n`) } = {}) {
  const uid = process.getuid();
  const run = (command, args, { timeoutS, env, cwd, input } = {}) => {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: timeoutS ? timeoutS * 1000 : undefined, env, cwd, input, maxBuffer: 64 * 1024 * 1024 });
    return { code: result.status ?? (result.error || result.signal ? 124 : 1), stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  const loaded = (label) => run("launchctl", ["print", `gui/${uid}/${label}`]).code === 0;
  return {
    log,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    run,
    git: (repo, args, timeoutS = 60) => run("git", ["-C", repo, ...args], { timeoutS }),
    loaded,
    async bootout(label) {
      const rc = run("launchctl", ["bootout", `gui/${uid}/${label}`]).code;
      log(`bootout ${label} rc=${rc}`);
      for (let i = 0; i < 30; i += 1) { if (!loaded(label)) return true; await this.sleep(1000); }
      log(`${label} still loaded after 30 s`);
      return false;
    },
    bootstrap: (plist) => run("launchctl", ["bootstrap", `gui/${uid}`, plist]).code,
    sqlite: (db, sql, { readonly = true, separator } = {}) => run("/usr/bin/sqlite3", [...(readonly ? ["-readonly"] : []), ...(separator ? ["-separator", separator] : []), db, sql], { timeoutS: 300 }),
    quitApp() {
      const rc = run("osascript", ["-e", `tell application id "${APP_ID}" to quit`], { timeoutS: 20 }).code;
      log(`quit Kairos.app rc=${rc}`);
    },
    appRunning: () => run("pgrep", ["-x", "Kairos"]).code === 0,
    killApp() { const pids = run("pgrep", ["-x", "Kairos"]).stdout.split(/\s+/).filter(Boolean); if (pids.length) run("kill", pids); },
    coordinatorRuntime(home) {
      const plist = run("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(home, "Library/LaunchAgents", `${LABELS.coordinator}.plist`)], { timeoutS: 10 });
      if (plist.code !== 0) return null;
      const main = (JSON.parse(plist.stdout).ProgramArguments ?? []).find((arg) => /\/kairosd\/main\.js$/.test(arg));
      return main ? dirname(dirname(main)) : null;
    },
    kspCall(runtime, type, body, timeoutMs) {
      const result = run(join(runtime, "node/bin/node"), [fileURLToPath(import.meta.url), "--ksp-call", runtime, type, JSON.stringify(body), String(timeoutMs)], { timeoutS: Math.ceil(timeoutMs / 1000) + 30 });
      return { code: result.code, output: result.stdout.trim() || result.stderr.trim() };
    },
  };
}

/** One KSP request as role cli through an installed runtime's own client (the kits' ksp-call.mjs). */
async function kspCallMain([runtime, type, raw, timeout]) {
  const dir = (pkg) => existsSync(join(runtime, "node_modules", "@kairos", pkg)) ? join(runtime, "node_modules", "@kairos", pkg) : pkg === "cli" ? join(runtime, "apps", "cli") : join(runtime, "packages", pkg);
  const mod = (pkg, file) => import(pathToFileURL(join(dir(pkg), "dist", file)).href);
  const { open } = await mod("cli", "connect.js");
  const { resolveEndpoint } = await mod("cli", "endpoint.js");
  const body = JSON.parse(raw);
  if (body.command_id === "AUTO") body.command_id = (await mod("storage", "index.js")).uuidv7();
  const limit = Number(timeout ?? 30000);
  let out;
  try {
    const client = await open(resolveEndpoint({}), { timeoutMs: limit });
    try { out = { ok: true, body: await client.call(type, body, limit) }; } finally { client.close(); }
  } catch (error) {
    out = { ok: false, error: error.error ?? error.ksp ?? error.message };
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return out.ok ? 0 : 1;
}

export function parseArgs(argv) {
  const options = { repo: DEFAULT_REPO, support: join(homedir(), "Library", "Application Support", "Kairos"), state: null, expected: null, dryRun: false, home: homedir() };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--dry-run") options.dryRun = true;
    else if (["--repo", "--support", "--state", "--expected", "--home"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      options[flag.slice(2)] = value;
    } else throw new Error(`unknown option ${flag}`);
  }
  if (options.expected !== null && !/^[0-9a-f]{40}$/.test(options.expected)) throw new Error("--expected must be a full commit SHA");
  options.repo = resolve(options.repo);
  options.state ??= join(options.home, "Library", "Caches", "kairos", "drain");
  return options;
}

/** The whole drain. Returns the exit code; writes the drain receipt once anything was stopped. */
export async function drainInstall(options, io) {
  const { repo, support, state, home, dryRun } = options;
  const db = join(support, "data", "kairos.db");
  const la = join(home, "Library", "LaunchAgents");
  const log = io.log;
  const git = (...args) => io.git(repo, args);
  const ok = (result) => result.code === 0;
  const started = new Date(io.now()).toISOString();
  mkdirSync(state, { recursive: true });
  log(`drain-install start ${started}${dryRun ? " (dry run: nothing is stopped or installed)" : ""}`);

  const runtime = io.coordinatorRuntime(home);
  log(`running coordinator runtime: ${runtime ?? "unknown"}`);
  if (!dryRun && (runtime === null || !existsSync(join(runtime, "node/bin/node")))) { log("cannot find the running coordinator's runtime"); return EXIT.runtime; }

  // Guards before anything stops.
  if (!ok(io.git(repo, ["fetch", "-q", "origin"], 180))) { log("git fetch failed"); return EXIT.fetch; }
  if (git("symbolic-ref", "--short", "HEAD").stdout.trim() !== "main") { log("canonical not on main"); return EXIT.notMain; }
  if (git("status", "--porcelain").stdout.trim() !== "") { log("canonical not clean"); return EXIT.dirty; }
  if (!ok(git("merge-base", "--is-ancestor", "main", "origin/main"))) { log("canonical main has unpushed commits; not touching it"); return EXIT.unpushed; }
  if (options.expected !== null && !ok(git("merge-base", "--is-ancestor", options.expected, "origin/main"))) { log(`the commit shown when the drain was requested (${options.expected}) is not on origin/main`); return EXIT.expectedMissing; }
  const previous = lastDrain(support);
  log(`last drain: ${previous?.commit ?? "none recorded"}`);

  if (dryRun) {
    const target = git("rev-parse", "origin/main").stdout.trim();
    const range = previous === null ? null : classifyRange(repo, previous.commit, target);
    log(`dry run: would install ${target} (tier since the last drain: ${range?.tier ?? "unknown"}${range?.tier === "drain" ? `; ${range.commits.length} commit(s) need the drain` : "; no drain owed"})`);
    for (const commit of range?.tier === "drain" ? range.commits : []) log(`  ${commit.sha.slice(0, 8)} ${commit.subject}`);
    log(`dry run: Kairos.app ${io.appRunning() ? "running" : "not running"}; kairosd ${io.loaded(LABELS.coordinator) ? "loaded" : "not loaded"}; kairos-pty ${io.loaded(LABELS.host) ? "loaded" : "not loaded"}`);
    log(`dry run: live sessions: ${liveSessions().length}`);
    return EXIT.ok;
  }

  // KAI-317: these copies are for a drain that fails. A good install deletes both.
  const backup = join(state, "kairos-before.db");
  const stopped = join(state, "kairos-stopped.db");
  rmSync(backup, { force: true });
  if (!ok(io.sqlite(db, `.backup '${backup}'`, { readonly: false }))) { log("database backup failed"); return EXIT.backup; }
  log(`database backed up to ${backup}`);
  // Every live session and its provider, for a manual resume if kairosd's startup pass misses one.
  const plan = io.sqlite(db, `select s.id, s.epoch, s.state, s.agent_id, a.provider, coalesce(a.provider_session_id,''), t.key from sessions s join agents a on a.id = s.agent_id join tasks t on t.id = s.task_id where s.state in ${LIVE_STATES} and s.ended is null order by s.updated_at desc;`, { separator: "\t" });
  if (!ok(plan)) { log("could not read the live sessions"); return EXIT.plan; }
  writeFileSync(join(state, "plan.tsv"), plan.stdout);
  log(`live sessions after the pause: ${plan.stdout.split("\n").filter(Boolean).length} (plan.tsv)`);

  const receipt = { kind: "kairos-drain", status: "failed", exit: null, started, finished: null, expected: options.expected, cutoff: null, previous_drain: previous?.commit ?? null, drained: [], arrived_after_request: [], carried: [], peer_updates: [], log: join(state, "drain.log") };
  const finish = (code) => {
    receipt.exit = code;
    receipt.finished = new Date(io.now()).toISOString();
    const name = `drain-${receipt.cutoff ?? "none"}-${io.now()}.json`;
    writeFileSync(join(support, name), `${JSON.stringify(receipt, null, 2)}\n`);
    writeFileSync(join(state, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    log(`drain receipt: ${join(support, name)} (exit ${code})`);
    return code;
  };

  // Kairos.app must not start or talk to a half-installed kairosd.
  io.quitApp();
  for (let i = 0; i < 15 && io.appRunning(); i += 1) await io.sleep(1000);

  // The pause closed every agent; close what it leaves (shells, command sessions) the tested way.
  log(`suspend_for_restart ${new Date(io.now()).toISOString()}`);
  const suspend = io.kspCall(runtime, "session.suspend_for_restart", { command_id: "AUTO", reason: "restart", deadline_ms: 15000 }, 30000);
  log(`suspend rc=${suspend.code} ${suspend.output.slice(0, 400)}`);
  for (let i = 0; i < 15 && liveSessions().length > 0; i += 1) await io.sleep(1000);
  let left = liveSessions();
  if (suspend.code !== 0 || left.length > 0) {
    log(`terminating what is still live: ${left.map((s) => s.id).join(", ") || "none"}`);
    for (const session of left) {
      const result = io.run(join(runtime, "bin/kairos"), ["session", "terminate", session.id, "--epoch", session.epoch, "--grace-ms", "5000"], { timeoutS: 30 });
      log(`terminate ${session.id} epoch ${session.epoch} rc=${result.code}`);
    }
    for (let i = 0; i < 20 && liveSessions().length > 0; i += 1) await io.sleep(1000);
    left = liveSessions();
    if (left.length > 0) { log(`still live, not installing: ${left.map((s) => s.id).join(", ")}`); restartApp(); return finish(EXIT.live); }
  }

  // kairosd first (its SIGTERM writes the stop marker), then the host.
  let pointer = null;
  log(`stopping services ${new Date(io.now()).toISOString()}`);
  if (!(await io.bootout(LABELS.coordinator))) { await restoreOld(); return finish(EXIT.restored); }
  await io.bootout(LABELS.host);
  log(`stopped-db backup rc=${io.sqlite(db, `.backup '${stopped}'`, { readonly: false }).code}`);

  async function restoreOld() {
    if (pointer !== null && existsSync(pointer.aside) && !existsSync(pointer.path)) {
      renameSync(pointer.aside, pointer.path);
      linkCli(join(pointer.path, "bin/kairos"));
      log("put the coordinator-only pointer back");
    }
    log("restoring the previous services from their unchanged plists");
    for (const unit of ["host", "coordinator"]) if (!io.loaded(LABELS[unit])) log(`${unit} bootstrap rc=${io.bootstrap(join(la, `${LABELS[unit]}.plist`))}`);
    restartApp();
  }
  function linkCli(target) {
    const link = join(home, ".local/bin/kairos");
    const temp = `${link}.tmp-drain`;
    rmSync(temp, { force: true });
    symlinkSync(target, temp);
    renameSync(temp, link);
  }
  function restartApp() {
    if (!io.appRunning()) log(`reopen Kairos.app rc=${io.run("open", [join(home, "Applications/Kairos.app")]).code}`);
  }

  // Nothing can move canonical main now (agents are paused): fast-forward to the cutoff.
  const ff = io.git(repo, ["fetch", "-q", "origin"], 180).code === 0 && git("status", "--porcelain").stdout.trim() === "" && ok(git("merge", "--ff-only", "-q", "origin/main"));
  log(`ff ${ff ? "ok" : "failed"}`);
  if (!ff) { await restoreOld(); return finish(EXIT.restored); }
  const cutoff = git("rev-parse", "HEAD").stdout.trim();
  receipt.cutoff = cutoff;
  if (previous !== null) receipt.drained = classifyRange(repo, previous.commit, cutoff).commits.filter((c) => c.tier === "drain").map(({ sha, subject, tasks, reasons }) => ({ sha, subject, tasks, reasons }));
  if (options.expected !== null && options.expected !== cutoff) receipt.arrived_after_request = readLog(options.expected, cutoff);
  log(`installing ${cutoff}; ${receipt.drained.length} drain commit(s) since ${previous?.commit.slice(0, 8) ?? "?"}; ${receipt.arrived_after_request.length} commit(s) merged after the request`);

  const pnpm = io.run("pnpm", ["install", "--frozen-lockfile"], { timeoutS: 900, cwd: repo, env: { ...process.env, PATH: `${join(repo, "node_modules/.bin")}:${process.env.PATH}` } });
  log(`pnpm install rc=${pnpm.code}`);
  if (pnpm.code !== 0) { await restoreOld(); return finish(EXIT.restored); }

  // A coordinator-only activation (KAI-165) leaves runtime/cli-<sha> as a pointer directory with no
  // manifest; install-cli would throw reading it. Move it aside so install-cli builds the runtime there.
  const pointerPath = join(support, "runtime", `cli-${cutoff}`);
  if (existsSync(pointerPath) && !existsSync(join(pointerPath, "manifest.json")) && existsSync(join(pointerPath, "POINTER.txt"))) {
    pointer = { path: pointerPath, aside: join(support, "runtime", `.pointer-cli-${cutoff}-drain`) };
    rmSync(pointer.aside, { recursive: true, force: true });
    renameSync(pointer.path, pointer.aside);
    linkCli(join(pointer.aside, "bin/kairos"));
    log("moved the coordinator-only pointer aside");
  }

  // Kairos.app reopening mid-run re-bootstraps the old services (KAI-170): quit it and unload again.
  io.quitApp();
  for (let i = 0; i < 10 && io.appRunning(); i += 1) await io.sleep(1000);
  if (io.appRunning()) { log("Kairos.app still running; killing it"); io.killApp(); await io.sleep(2000); }
  for (const unit of ["coordinator", "host"]) if (io.loaded(LABELS[unit])) { log(`${LABELS[unit]} was loaded again before install-cli; unloading`); await io.bootout(LABELS[unit]); }

  const install = io.run(join(repo, "node_modules/.bin/node"), ["scripts/install-cli.mjs", "--commit", cutoff], { timeoutS: 2400, cwd: repo });
  log(`install-cli rc=${install.code} ${new Date(io.now()).toISOString()}\n${install.stdout.slice(-2000)}${install.stderr.slice(-2000)}`);
  const answers = async (cli, tries) => {
    for (let i = 0; i < tries; i += 1) { if (io.run(cli, ["session", "list", "--limit", "1"], { timeoutS: 20 }).code === 0) return true; await io.sleep(2000); }
    return false;
  };
  if (install.code !== 0) {
    const now = io.coordinatorRuntime(home);
    if (now === runtime) {
      log("install-cli stopped before switching runtimes");
      await restoreOld();
      log((await answers(join(runtime, "bin/kairos"), 30)) ? "the previous kairosd answers" : "the previous kairosd does not answer either");
      return finish(EXIT.restored);
    }
    const cli = join(support, "runtime", `cli-${cutoff}`, "bin/kairos");
    if (!(now === join(support, "runtime", `cli-${cutoff}`) && existsSync(cli) && (await answers(cli, 90)))) {
      log(`INSTALL FAILED: the coordinator plist names ${now ?? "no runtime"} and kairosd does not answer. Logs: ${join(support, "logs")}. Backup: ${backup}. Plan: ${join(state, "plan.tsv")}`);
      return finish(EXIT.silent);
    }
    linkCli(cli);
    log("the new kairosd answered after install-cli gave up; linked the CLI");
  }
  const installed = lastDrain(support);
  if (installed?.commit !== cutoff) log(`warning: no installed install-cli receipt for ${cutoff} (newest: ${installed?.commit ?? "none"})`);
  log(`schema after install: ${io.sqlite(db, "select max(version) from schema_migrations;").stdout.trim()}`);
  io.git(repo, ["fetch", "-q", "origin"], 180);
  receipt.carried = readLog(cutoff, "origin/main").filter((c) => c.tier === "drain");
  receipt.status = "installed";
  for (const copy of [backup, stopped]) rmSync(copy, { force: true });
  log("deleted this drain's database copies");
  restartApp();
  // KAI-343: automatic drain-driven updates across connected devices and linked nodes (best-effort;
  // never fails the already-installed local drain).
  const nextRuntime = join(support, "runtime", `cli-${cutoff}`);
  if (typeof io.rolloutPeers === "function") {
    receipt.peer_updates = await io.rolloutPeers({ runtime: nextRuntime, cutoff, repo, log });
  } else {
    receipt.peer_updates = await rolloutConnectedPeers({ io, runtime: nextRuntime, cutoff, log });
  }
  return finish(EXIT.ok);

  function liveSessions() {
    const rows = io.sqlite(db, `select id||' '||epoch from sessions where state in ${LIVE_STATES} and ended is null;`).stdout;
    return rows.split("\n").filter(Boolean).map((row) => { const [id, epoch] = row.split(" "); return { id, epoch }; });
  }
  function readLog(from, to) {
    try { return classifyRange(repo, from, to).all.map(({ sha, subject, tier, tasks }) => ({ sha, subject, tier, tasks })); } catch { return []; }
  }
}

export async function rolloutConnectedPeers({ io, runtime, cutoff, log }) {
  const results = [];
  const parse = (res) => { try { return JSON.parse(res.output); } catch { return null; } };
  if (!existsSync(join(runtime, "node/bin/node"))) return results;
  const peerList = parse(io.kspCall(runtime, "peer.list", {}, 20_000));
  if (!peerList?.ok) { log("peer rollout skipped: peer.list failed"); return results; }
  if (peerList.body?.sync?.auto_update_peers === false) { log("peer rollout skipped: auto_update_peers is off"); return results; }
  const syncStatus = parse(io.kspCall(runtime, "sync.status", {}, 20_000));
  const peers = (syncStatus?.body?.peers ?? []).filter((p) => p.online === true);
  if (peers.length === 0) { log("peer rollout: no online peer devices"); return results; }
  for (const peer of peers) {
    const statusRes = parse(io.kspCall(runtime, "owner.request", { command_id: "AUTO", host_id: peer.host_id, type: "install.status", body: { max_age_ms: 0 } }, 30_000));
    if (!statusRes?.ok) {
      log(`peer rollout ${peer.label}: status failed`);
      results.push({ host_id: peer.host_id, label: peer.label, status: "status_failed", message: String(statusRes?.error?.message ?? "unknown") });
      continue;
    }
    const st = statusRes.body;
    if (!st?.available) {
      results.push({ host_id: peer.host_id, label: peer.label, status: "unavailable", message: String(st?.note ?? "") });
      continue;
    }
    if (st.job?.running) {
      results.push({ host_id: peer.host_id, label: peer.label, status: "already_running" });
      continue;
    }
    if (!st.drain_owed) {
      results.push({ host_id: peer.host_id, label: peer.label, status: "up_to_date" });
      continue;
    }
    const target = typeof st.target === "string" && /^[0-9a-f]{40}$/.test(st.target) ? st.target : cutoff;
    const drainRes = parse(io.kspCall(runtime, "owner.request", { command_id: "AUTO", host_id: peer.host_id, type: "install.drain", body: { command_id: "AUTO", expected: target } }, 30_000));
    if (drainRes?.ok && drainRes.body?.started === true) {
      log(`peer rollout ${peer.label}: drain started (${target.slice(0, 8)})`);
      results.push({ host_id: peer.host_id, label: peer.label, status: "started", target, message: String(drainRes.body.message ?? "") });
    } else {
      log(`peer rollout ${peer.label}: drain not started (${drainRes?.body?.reason ?? drainRes?.error?.message ?? "unknown"})`);
      results.push({ host_id: peer.host_id, label: peer.label, status: "failed", message: String(drainRes?.body?.message ?? drainRes?.error?.message ?? "unknown") });
    }
  }
  return results;
}

async function main(argv) {
  if (argv[0] === "--ksp-call") return kspCallMain(argv.slice(1));
  let options;
  try { options = parseArgs(argv); } catch (error) { process.stderr.write(`drain-install: ${error.message}\n`); return 2; }
  return drainInstall(options, systemIo());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = await main(process.argv.slice(2));
