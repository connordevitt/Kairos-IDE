#!/usr/bin/env node
// KAI-178 SC3: how many agent sessions one Mac holds. A scratch kairosd and its own copy of the PTY
// host launch fake agents (a shell that prints 200 lines, then becomes /bin/cat) through the real
// launch path, up to each step. At each step it records the host's, the keepers', the model helper's
// and kairosd's memory, the host's descriptors, typing latency and list latency. The figures are
// targets to compare, not gates. It also proves the cap: one launch past it must be refused.
//
// It never touches the live services: its support folder, socket, host and repository are all in
// scratch folders, and it refuses to start without --host-bin.
//
// The machine is shared, so before every batch of launches it checks the rules in `overLimit` and
// stops growing when one is broken. The figures so far are kept and the reason is recorded.
//
// Usage: pnpm run heavy -- node conformance/survival/session-load.mjs --host-bin <kairos-pty>
//          --out <dir> [--steps 64,96,128,192,256] [--batch 8] [--max-minutes 40] [--pressure-limit 1]
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statfsSync, writeFileSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { descriptorCount, hostFootprint, hostRows, killMarked, marked, table, threadCount } from "../pty/lib/proc.mjs";

const { values: args } = parseArgs({ options: { "host-bin": { type: "string" }, out: { type: "string" }, steps: { type: "string", default: "64,96,128,192,256" }, batch: { type: "string", default: "8" }, "max-minutes": { type: "string", default: "40" }, "pressure-limit": { type: "string", default: "1" } } });
if (!args["host-bin"] || !args.out) { console.error("usage: session-load.mjs --host-bin <kairos-pty> --out <dir> [--steps 64,96,128,192,256]"); process.exit(2); }
const steps = args.steps.split(",").map(Number);
const batch = Number(args.batch);
// 1 normal, 2 warning, 4 critical. A word here would turn the rule off.
if (![1, 2, 4].includes(Number(args["pressure-limit"])) || !(Number(args["max-minutes"]) > 0)) { console.error("--pressure-limit must be 1, 2 or 4, and --max-minutes a positive number"); process.exit(2); }
if (steps.some((n, i) => !Number.isInteger(n) || n < 1 || n <= (steps[i - 1] ?? 0)) || !Number.isInteger(batch) || batch < 1) { console.error("--steps must rise, and --batch must be a whole number"); process.exit(2); }
// This may run inside a Kairos agent: none of that agent's identity may reach the scratch services.
for (const key of Object.keys(process.env)) if (/^(KAIROS|CLAUDE|CODEX)/.test(key)) delete process.env[key];

const { client, socketPath, startReady, tempSupport } = await import("../../services/kairosd/test/helpers.mjs");
const { openIdentityStore } = await import("../../services/kairosd/test/identity-helpers.mjs");
const { makeRepo, scratch } = await import("../../packages/git/test/helpers.mjs");
const { LAUNCH_HANDLER_MODULE } = await import("../../services/kairosd/dist/launch/runtime.js");
const { uuidv7 } = await import("@kairos/storage");

const started = performance.now();
const deadline = started + Number(args["max-minutes"]) * 60_000;
const mark = `kairos-load-${process.pid}-${Date.now().toString(36)}`;
const sysctl = (name) => execFileSync("/usr/sbin/sysctl", ["-n", name], { encoding: "utf8" }).trim();
const say = (line) => console.log(`${new Date().toTimeString().slice(0, 8)} ${line}`);
const round = (n, digits = 1) => Number(n.toFixed(digits));
const quantile = (samples, q) => { const s = [...samples].sort((a, b) => a - b); return round(s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))], 2); };

function machine(rows) {
  const free = /free percentage: (\d+)%/.exec(spawnSync("/usr/bin/memory_pressure", ["-Q"], { encoding: "utf8" }).stdout);
  const disk = statfsSync(homedir());
  return {
    pressure_level: Number(sysctl("kern.memorystatus_vm_pressure_level")), // 1 normal, 2 warning, 4 critical
    memory_free_percent: free ? Number(free[1]) : null,
    swap_used_mb: Number(/used = ([\d.]+)M/.exec(sysctl("vm.swapusage"))?.[1] ?? NaN),
    disk_free_gb: round((disk.bavail * disk.bsize) / 1e9),
    terminals: new Set(rows.map((r) => r.tty).filter((tty) => tty !== "" && tty !== "??")).size,
    processes: rows.length,
  };
}

/** Why to stop adding sessions, or null. Fixed before the run; each compares with the reading at its start. */
function overLimit(now, base) {
  // Above 1 (normal) macOS may soon end processes, live agents included. Only a tiny check of this script raises the limit.
  if (now.pressure_level > Number(args["pressure-limit"])) return `memory pressure is at level ${now.pressure_level} (${base.pressure_level} at the start)`;
  if (now.memory_free_percent !== null && base.memory_free_percent !== null && now.memory_free_percent < Math.max(12, base.memory_free_percent - 12)) return `free memory fell from ${base.memory_free_percent}% to ${now.memory_free_percent}%`;
  if (now.swap_used_mb > base.swap_used_mb + 1_024) return `swap grew from ${base.swap_used_mb} MB to ${now.swap_used_mb} MB`;
  if (now.disk_free_gb < 2.5 || now.disk_free_gb < base.disk_free_gb - 1) return `free disk fell from ${base.disk_free_gb} GB to ${now.disk_free_gb} GB`;
  if (now.terminals > Number(sysctl("kern.tty.ptmx_max")) - 60) return `${now.terminals} terminals are in use on the whole computer`;
  if (performance.now() > deadline) return `the run passed ${args["max-minutes"]} minutes`;
  return null;
}

const hooks = [];
const t = { after: (fn) => hooks.push(fn) };
const result = { schema: "kairos.session-load.v1", recorded_at: new Date().toISOString(), commit: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: import.meta.dirname }).stdout.trim(), memory_gb: round(totalmem() / 1024 ** 3), macos: spawnSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).stdout.trim(), steps_asked: steps, baseline: null, steps: [], refusals: [], stopped: null, cleanup: null, error: null };
// One cleanup for every caller: an interrupt closes the client, which fails main(), and both then wait for the same run.
let cleaning = null;
let interrupted = null;
const cleanup = () => (cleaning ??= (async () => {
  for (const hook of hooks.reverse()) {
    try { await hook(); } catch (error) { result.error ??= `cleanup: ${error.stack ?? error}`; say(`cleanup step failed, going on: ${error.message ?? error}`); }
  }
  const left = await marked(mark);
  if (left.length > 0) { await killMarked(mark); say(`cleanup killed ${left.length} fake agents that outlived their host`); }
  result.cleanup = { ...result.cleanup, fake_agents_left: left.length };
})());
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => { if (interrupted) return; interrupted = signal; say(`${signal}: cleaning up`); void cleanup(); });
// The cleanup runs once, so nothing may start after it: checked after each wait that a process start follows.
const halt = () => { if (interrupted) throw new Error(`interrupted by ${interrupted}`); };

async function main() {
  const base = machine(await table());
  halt();
  result.baseline = base;
  say(`start: ${JSON.stringify(base)}`);
  const files = scratch("kairos-session-load-");
  t.after(files.cleanup);
  const repo = makeRepo(files.dir);
  const support = tempSupport(t);
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let repository, task;
  try {
    const project = await store.run("project.create", { name: "Load" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "load", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Load" });
  } finally { await store.close({ keep: true }); }
  // Started here and before kairosd, not by kairosd's development path, because that one leaves the model helper off and
  // the installed host runs it. kairosd connects to it as it does to the installed one.
  halt();
  const run = join(support, "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  mkdirSync(join(support, "logs"), { recursive: true, mode: 0o700 });
  writeFileSync(join(run, "pty.token"), randomBytes(32).toString("hex"), { mode: 0o600 });
  const host = spawn(resolve(args["host-bin"]), ["--endpoint", join(run, "pty.sock"), "--token-file", join(run, "pty.token"), "--model", "process", "--model-entry", join(import.meta.dirname, "../../services/kairos-term/main.mjs"), "--node-path", process.execPath, "--log-file", join(support, "logs", "kairos-pty.log")], { stdio: "ignore", env: { PATH: "/usr/bin:/bin", HOME: homedir(), TMPDIR: process.env.TMPDIR ?? "/tmp" } });
  const hostGone = new Promise((done) => host.once("exit", (code, signal) => done({ code, signal })));
  let stopping = false;
  hostGone.then((exit) => { if (!stopping) { result.host_died = exit; say(`THE HOST DIED ${JSON.stringify(exit)}`); } });
  t.after(async () => { stopping = true; host.kill("SIGTERM"); if (!(await Promise.race([hostGone, sleep(5_000, null)]))) { host.kill("SIGKILL"); await hostGone; } });
  for (const until = performance.now() + 10_000; !existsSync(join(run, "pty.sock")); await sleep(20)) if (result.host_died || performance.now() > until) throw new Error("the scratch host did not open its socket");
  halt();
  const daemon = await startReady(t, support, ["--test-no-dialogs"]);

  let waiting = null;
  const c = await client.connect(socketPath(support), { timeoutMs: 60_000, onBinary: (frame) => waiting?.(frame) });
  t.after(() => c.close());
  const call = async (type, body = {}) => { const res = await c.request(type, body); if (!res.ok) throw new Error(`${type}: ${JSON.stringify(res.error)}`); return res.body; };
  const hello = await c.request("hello", client.helloBody(daemon.token, { role: "desktop", capabilities: ["terminal.stream", "event.push"] }));
  if (!hello.ok) throw new Error(`hello: ${JSON.stringify(hello.error)}`);
  const slots = async () => (await call("capacity.get", { max_age_ms: 60_000 })).session_slots;
  for (const until = performance.now() + 30_000; !(await slots()); await sleep(100)) if (performance.now() > until) throw new Error("kairosd did not connect to the scratch host within 30 s");
  const launch = () => c.request("session.create", {
    command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "generic",
    provider_options: { argv: ["/bin/bash", "-c", `seq 1 200; exec -a ${mark} /bin/cat`] }, cols: 120, rows: 40,
  });
  const sessions = [];
  let typing = null;
  const expectRefusal = async (max) => {
    const res = await launch();
    const now = await slots();
    const ok = !res.ok && res.error.code === "E_LIMIT_SESSIONS" && res.error.details?.used === max && res.error.details?.max === max && now.used === max;
    result.refusals.push({ at: max, ok, code: res.error?.code ?? null, message: res.error?.message ?? null, slots: now });
    say(`launch ${max + 1}: ${ok ? "refused as it should be" : `WRONG ${JSON.stringify(res)}`}`);
    if (!ok) throw new Error(`the launch past ${max} was not refused as expected`);
  };
  const setMax = (value) => call("settings.update", { command_id: uuidv7(), changes: { "sessions.max_agents": value } });

  const last = steps.at(-1);
  for (const target of steps) {
    const launchMs = [];
    while (sessions.length < target) {
      halt();
      const hostMax = (await slots()).host_max;
      const reason = hostMax < last ? `the host under test takes ${hostMax} sessions, below the last step ${last}` : overLimit(machine(await table()), base);
      if (reason) { result.stopped = { at: sessions.length, before_step: target, reason }; say(`stopped at ${sessions.length}: ${reason}`); break; }
      const cap = sessions.length === 0 ? last : (await slots()).max;
      if (sessions.length === cap && cap < last) { await expectRefusal(cap); await setMax(last); }
      const room = sessions.length === 0 ? target : (await slots()).max - sessions.length;
      await Promise.all(Array.from({ length: Math.min(batch, target - sessions.length, room) }, async () => {
        const at = performance.now();
        const res = await launch();
        if (!res.ok) throw new Error(`launch ${sessions.length + 1}: ${JSON.stringify(res.error)}`);
        launchMs.push(performance.now() - at);
        sessions.push({ session_id: res.body.session_id, runtime_epoch: res.body.runtime_epoch });
      }));
    }
    if (result.stopped && sessions.length === 0) break;
    result.steps.push(await measure(sessions.length, launchMs));
    if (result.stopped) break;
  }
  if (!result.stopped) {
    if ((await slots()).max > last) await setMax(last);
    await expectRefusal(last);
  }

  const endAt = performance.now();
  for (let i = 0; i < sessions.length; i += batch) await Promise.all(sessions.slice(i, i + batch).map((key) => call("session.terminate", { command_id: uuidv7(), ...key, grace_ms: 2_000 })));
  for (const until = performance.now() + 60_000; (await slots()).used > 0; await sleep(100)) if (performance.now() > until) throw new Error("sessions did not end within 60 s");
  result.cleanup = { end_all_ms: Math.round(performance.now() - endAt), host_descriptors_after: await descriptorCount(host.pid) };
  say(`ended all: ${JSON.stringify(result.cleanup)}`);

  async function measure(n, launchMs) {
    for (const until = performance.now() + 60_000; ; await sleep(100)) {
      if ((await slots()).used === n && (await marked(mark)).length >= n) break;
      if (performance.now() > until) throw new Error(`only ${(await slots()).used} of ${n} sessions are running`);
    }
    const pid = host.pid;
    const rows = await hostRows(pid);
    const print = hostFootprint(rows, pid);
    const all = await table();
    const helper = all.find((r) => r.ppid === pid && (r.tty === "??" || r.tty === "") && !r.stat.startsWith("Z"));
    const rss = (id) => (id ? round(Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(id)], { encoding: "utf8" })) / 1_024) : null);
    const listMs = [];
    for (let i = 0; i < 20; i += 1) { const at = performance.now(); await call("session.list"); listMs.push(performance.now() - at); }
    const step = {
      sessions: n, machine: machine(all), host_mb: round(print.hostKiB / 1_024), keepers_mb: round(print.keeperKiB / 1_024), keepers: print.keeperCount,
      model_helper_mb: rss(helper?.pid), kairosd_mb: rss(daemon.child.pid), host_descriptors: await descriptorCount(pid), host_threads: await threadCount(pid),
      launch_ms: launchMs.length ? { p50: quantile(launchMs, 0.5), p95: quantile(launchMs, 0.95), n: launchMs.length } : null,
      list_ms: { p50: quantile(listMs, 0.5), p95: quantile(listMs, 0.95), n: listMs.length }, echo_ms: await echo(sessions[0]),
    };
    say(JSON.stringify(step));
    return step;
  }

  async function echo(key) {
    if (!typing) {
      const view = { ...key, view_id: `load-${uuidv7()}` };
      await call("session.attach", { ...view, after_seq: null });
      typing = { lease_gen: (await call("lease.acquire", { ...view, takeover: false })).lease_gen, seq: 0 };
    }
    const ms = [];
    let seen = "";
    const id = key.session_id.replaceAll("-", "");
    for (let i = 1; i <= 50; i += 1) {
      const word = `e${i}-${Math.random().toString(36).slice(2, 8)}`;
      seen = "";
      const arrived = new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no echo of input ${i} within 10 s`)), 10_000);
        waiting = (frame) => { if (frame.bin_type !== 0x01 || frame.session_id !== id) return; seen += frame.payload.toString("latin1"); if (seen.includes(word)) { clearTimeout(timer); done(); } };
      });
      const at = performance.now();
      c.writeRaw(client.inputFrame(key, (typing.seq += 1), typing.lease_gen, `${word}\r`));
      await arrived;
      ms.push(performance.now() - at);
      await sleep(20);
    }
    waiting = null;
    return { p50: quantile(ms, 0.5), p95: quantile(ms, 0.95), n: ms.length };
  }
}

try { await main(); } catch (error) { result.error = error.stack ?? String(error); say(`FAILED ${result.error}`); }
await cleanup();
result.minutes = round((performance.now() - started) / 60_000);
mkdirSync(args.out, { recursive: true });
const file = join(args.out, `session-load-${result.recorded_at.slice(0, 19).replaceAll(":", "")}.json`);
writeFileSync(file, `${JSON.stringify(result, null, 2)}\n`);
say(`${result.error ? "FAILED" : result.stopped ? "STOPPED EARLY" : "DONE"}: ${file}`);
process.exit(interrupted ? 130 : result.error ? 1 : 0);
