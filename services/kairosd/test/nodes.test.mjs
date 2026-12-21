// KAI-191 (M12 section 13): cluster nodes in kairosd. A shell script stands in for ssh: it answers
// `ssh -G`, runs a live node's command in this computer's own shell, hangs for a dead node, and refuses
// for a locked one. No test connects anywhere or reads the user's SSH config.
// KAI-306 adds node.accounts: each agent CLI's sign-in state, for this Mac's own apps only.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ksp } from "@kairos/ksp";
import { parseDevices } from "@kairos/remote";
import { uuidv7 } from "@kairos/storage";
import { LaunchDevicesMonitor } from "../dist/launch-devices.js";
import { NOT_YET, NodeService } from "../dist/nodes/service.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";
import { fakeAdapter, http as gatewayHttp, pairDevice, remoteSocket, webDir } from "./remote-helpers.mjs";

const STATUS = readFileSync(new URL("../../../packages/remote/test/fixtures/status-peers.json", import.meta.url), "utf8");
const MINI = "nExample2CNTRL";
const tailnet = parseDevices(STATUS);
const GATEWAY = tailnet.devices.find((d) => d.id === MINI).dnsName;

const FAKE_SSH = `
echo "$*" | head -n 1 >> "$FAKE/calls"
if [ "$1" = -G ]; then
  case "$2" in
    tunnel) echo "hostname ${GATEWAY}" ;;
    elsewhere) echo "hostname 198.51.100.9" ;;
    build-*) echo "hostname 192.0.2.2"; echo "proxyjump tunnel" ;;
    *) exit 255 ;;
  esac
  exit 0
fi
case " $* " in *" -O stop "*) exit 0 ;; esac
while [ "$2" != -- ]; do shift; done
case "$1" in
  build-dead) sleep 300 & echo $! >> "$FAKE/sleepers"; wait ;;
  build-locked) echo "me@192.0.2.2: Permission denied (publickey)." >&2; exit 255 ;;
  *) exec /bin/sh -c "$3" ;;
esac
`;

function setup(t, hosts, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kn-"));
  mkdirSync(join(dir, ".ssh"));
  writeFileSync(join(dir, ".ssh", "config"), hosts.map((h) => `Host ${h}\n`).join(""));
  writeFileSync(join(dir, "ssh.sh"), FAKE_SSH);
  const nodes = new NodeService({
    home: dir, ...options,
    spawn: options.spawn ?? ((file, args, opts) => {
      assert.equal(file, "/usr/bin/ssh");
      return spawn("/bin/sh", [join(dir, "ssh.sh"), ...args], { ...opts, env: { ...process.env, FAKE: dir } });
    }),
  });
  t.after(async () => { await nodes.stop(); rmSync(dir, { recursive: true, force: true }); });
  const lines = (name) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);
  return {
    nodes,
    calls: (pattern) => lines("calls").filter((line) => pattern.test(line)).length,
    sleepers: () => lines("sleepers").map(Number),
  };
}

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check, what) {
  for (let i = 0; i < 200; i += 1) { if (check()) return; await sleep(25); }
  assert.fail(`timed out: ${what}`);
}

test("nodes list under their gateway; a locked and a dead one say why, in time, and the answer is reused", { timeout: 60_000 }, async (t) => {
  let now = 1_000;
  const { nodes, calls, sleepers } = setup(t, ["tunnel", "build-2", "elsewhere", "build-locked", "build-dead", "broken"], { probeTimeoutMs: 1_500, now: () => now });
  const monitor = new LaunchDevicesMonitor({ read: async () => ({ state: "running", note: null, tailnet }) }, () => now, () => "mac");
  const before = await monitor.devices();
  assert.ok(before.devices.every((d) => !("nodes" in d)), "absent without a source");
  monitor.useNodes(nodes);
  const view = await monitor.devices();
  const mini = view.devices.find((d) => d.device_id === MINI);
  assert.deepEqual(mini.nodes, [
    { node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null },
    { node: "build-locked", gateway: true, host: "192.0.2.2", launchable: false, reason: 'It refused your SSH key: "ssh build-locked" must work without a password' },
    { node: "build-dead", gateway: true, host: "192.0.2.2", launchable: false, reason: "It did not answer over SSH in time" },
  ]);
  const { nodes: _nodes, ...row } = mini;
  assert.deepEqual(row, before.devices.find((d) => d.device_id === MINI), "the device's own row does not change");
  assert.ok(view.devices.filter((d) => d.device_id !== MINI).every((d) => !("nodes" in d)));
  await until(() => sleepers().length === 1 && !alive(sleepers()[0]), "a timed-out ssh takes its gateway's ssh with it");
  assert.equal(calls(/ready/), 3);
  now += 29_000;
  await monitor.devices();
  assert.equal(calls(/ready/), 3, "an answer is reused for 30 s");
  await monitor.devices(0);
  assert.equal(calls(/ready/), 6, "Refresh asks again");
});

test("an answer slower than the budget is kept for the next request", { timeout: 60_000 }, async (t) => {
  const { nodes, calls } = setup(t, ["build-dead"], { probeTimeoutMs: 1_500 });
  const [first] = (await nodes.behind(tailnet.devices, { budgetMs: 500 })).get(MINI);
  assert.deepEqual([first.launchable, first.reason], [false, NOT_YET]);
  const [second] = (await nodes.behind(tailnet.devices)).get(MINI);
  assert.match(second.reason, /in time/);
  assert.equal(calls(/ready/), 1, "one probe answers both");
});

test("the load stream starts once, is shared, ends when unused, starts again, and dies with stop", { timeout: 60_000 }, async (t) => {
  const jobs = [{ name: "a", state: "running", exit_code: null, started_at: null, ended_at: null }, { name: "b", state: "waiting", exit_code: null, started_at: null, ended_at: null }];
  const { nodes, calls } = setup(t, ["build-2"], { idleMs: 1_000, listJobs: async (_runner, node) => (node === "build-2" ? jobs : null) });
  const [a, b] = await Promise.all([nodes.sample("build-2"), nodes.sample("build-2")]);
  assert.deepEqual(a, b);
  assert.ok(a.cpu_core_count >= 1 && a.memory_total_bytes > 0 && a.memory_used_fraction > 0 && a.memory_used_fraction <= 1, JSON.stringify(a));
  assert.ok(a.cpu_used_fraction >= 0 && a.cpu_used_fraction <= 1);
  assert.equal(a.live_agent_count, 1, "the node's running jobs");
  assert.equal(a.trend, "steady");
  await nodes.sample("build-2");
  assert.equal(calls(/kairos|LC_ALL/), 1, "one ssh session");
  assert.deepEqual(nodes.activity.streaming, ["build-2"]);
  await until(() => nodes.activity.streaming.length === 0 && nodes.activity.processes === 0, "an unused stream ends");
  await nodes.sample("build-2");
  assert.equal(calls(/kairos|LC_ALL/), 2);
  await nodes.stop();
  assert.deepEqual(nodes.activity, { processes: 0, streaming: [] });
  await assert.rejects(nodes.sample("build-2"), (e) => /stopping/.test(JSON.stringify(e) + e.message));
});

test("a silent or refusing node answers E_NODE_UNREACHABLE, without knocking again at once, and leaves no process", { timeout: 60_000 }, async (t) => {
  let now = 1_000;
  const { nodes, calls, sleepers } = setup(t, ["build-dead", "build-locked"], { silentMs: 500, now: () => now });
  const code = (pattern) => (error) => { assert.equal((error.kspError ?? error.error ?? error).code, "E_NODE_UNREACHABLE"); assert.match((error.kspError ?? error.error ?? error).message, pattern); return true; };
  await assert.rejects(nodes.sample("build-dead"), code(/in time/));
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  assert.equal(calls(/build-locked/), 1, "the same answer for ten seconds");
  now += 10_001;
  await assert.rejects(nodes.sample("build-locked"), code(/refused your SSH key/));
  assert.equal(calls(/build-locked/), 2);
  await until(() => sleepers().every((pid) => !alive(pid)), "the dead node's processes are gone");
});

test("node.status, launch.devices and capacity.get round-trip through a strict kairosd, whose stop ends every ssh", { timeout: 90_000 }, async (t) => {
  const screens = [{ label: "ubuntu", kind: "vm", port: 5901, available: true, note: null }];
  const { nodes, sleepers } = setup(t, ["tunnel", "build-2", "build-locked", "build-dead"], { probeTimeoutMs: 1_000, listScreens: async () => screens, listJobs: async () => { throw new Error("no jobs folder"); } });
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const monitor = new LaunchDevicesMonitor({ read: async () => ({ state: "running", note: null, tailnet }) }, Date.now, () => "mac");
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testLaunchDevices: monitor, testNodes: nodes });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));

  const devices = await c.request("launch.devices", {});
  assert.equal(devices.ok, true, JSON.stringify(devices.error));
  assert.deepEqual(devices.body.devices.find((d) => d.device_id === MINI).nodes.map((n) => [n.node, n.launchable]), [["build-2", true], ["build-locked", false], ["build-dead", false]]);

  const status = await c.request("node.status", { node: "build-2" });
  assert.equal(status.ok, true, JSON.stringify(status.error));
  assert.equal(status.body.reachable, true);
  assert.ok(status.body.os && status.body.arch && status.body.disk_free_bytes > 0, JSON.stringify(status.body));
  assert.deepEqual([status.body.screens, status.body.jobs], [screens, []], "a failed job list is empty, not an error");
  const locked = await c.request("node.status", { node: "build-locked" });
  assert.deepEqual([locked.ok, locked.body.reachable, locked.body.screens], [true, false, []]);
  assert.match(locked.body.note, /refused your SSH key/);
  assert.equal((await c.request("node.status", { node: "not-configured" })).error.code, "E_NOT_FOUND");

  const load = await c.request("capacity.get", { node: "build-2" });
  assert.equal(load.ok, true, JSON.stringify(load.error));
  assert.equal("session_slots" in load.body, false);
  const refused = await c.request("capacity.get", { node: "build-locked" });
  assert.deepEqual([refused.error.code, refused.error.retryable], ["E_NODE_UNREACHABLE", true]);
  assert.equal((await c.request("capacity.get", {})).ok, true, "this Mac's own reading still answers");

  const waiting = c.request("capacity.get", { node: "build-dead" }).catch(() => null);
  await until(() => nodes.activity.streaming.includes("build-dead") && sleepers().length >= 2, "a stream waits for a dead node");
  c.close();
  daemon.stop();
  await daemon.stopped;
  await waiting;
  assert.deepEqual(nodes.activity, { processes: 0, streaming: [] });
  await until(() => sleepers().every((pid) => !alive(pid)), "no ssh outlives kairosd");
});

/** A stand-in node that has only these CLIs: `runOnNode`'s script runs here, but answers are canned. */
const ACCOUNT_LINES = {
  codex: "kairos-mark codex logged in\nkairos-account codex 0 - 0.177.4",
  claude: 'kairos-mark claude "loggedIn": false\nkairos-account claude 1 - 2.1.352',
  kimi: "kairos-account kimi 127 - -",
  copilot: "kairos-account copilot 1 - 1.0.121",
  antigravity: "kairos-mark antigravity kairos-antigravity-auth=setup\nkairos-account antigravity 0 - 1.6.0",
};

/** The spawn behind every ssh call: `build-2` answers ACCOUNT_LINES for the providers it is asked about. */
function accountSpawn(dir, seen) {
  return (file, args, opts) => {
    assert.equal(file, "/usr/bin/ssh");
    const node = args[args.indexOf("--") - 1];
    const command = args.at(-1);
    if (args.includes("--")) seen.push({ node, command });
    const asked = Object.keys(ACCOUNT_LINES).filter((p) => command.includes(`'${p}'`));
    writeFileSync(join(dir, `answer-${asked.length}`), `kairos-accounts\nsomeone@example.com sk-synthetic-token\n${asked.map((p) => ACCOUNT_LINES[p]).join("\n")}\n`);
    const script = node === "build-locked" ? 'echo "me@192.0.2.2: Permission denied (publickey)." >&2; exit 255' : `sleep 0.2; cat '${join(dir, `answer-${asked.length}`)}'`;
    return spawn("/bin/sh", ["-c", args.includes("--") ? script : "exit 0"], opts);
  };
}

test("KAI-306: node.accounts answers states only, shares a read under way, and refuses unknown nodes and providers", { timeout: 60_000 }, async (t) => {
  const seen = [];
  const dir = mkdtempSync(join(tmpdir(), "ka-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { nodes } = setup(t, ["build-2", "build-locked"], { spawn: accountSpawn(dir, seen), now: () => 1_000, proxyOf: (node) => (node === "build-2" ? "http://192.0.2.1:8888" : undefined) });
  const [a, b] = await Promise.all([nodes.accounts("build-2"), nodes.accounts("build-2")]);
  assert.deepEqual(a, {
    node: "build-2", reachable: true, note: null, observed_at: "1970-01-01T00:00:01.000Z",
    accounts: [
      { provider: "codex", state: "signed_in", reason: null, version: "0.177.4" },
      { provider: "claude", state: "signed_out", reason: null, version: "2.1.352" },
      { provider: "kimi", state: "not_installed", reason: null, version: null },
      { provider: "copilot", state: "unknown", reason: "Its status check failed (exit 1)", version: "1.0.121" },
      { provider: "antigravity", state: "setup_unfinished", reason: null, version: "1.6.0" },
    ],
  });
  assert.equal(a, b);
  assert.equal(seen.length, 1, "two requests at once are one ssh call");
  assert.ok(seen[0].command.includes("'http://192.0.2.1:8888'"), "the node's stored proxy goes along");
  assert.deepEqual((await nodes.accounts("build-2", "antigravity")).accounts.map((r) => r.provider), ["antigravity"]);
  const locked = await nodes.accounts("build-locked");
  assert.deepEqual([locked.reachable, locked.accounts], [false, []]);
  assert.match(locked.note, /refused your SSH key/);
  assert.ok(!JSON.stringify(locked).includes("192.0.2.2"), "ssh's own text stays here");
  const before = seen.length;
  const code = (error) => (error.kspError ?? error.error ?? error).code;
  for (const [node, provider, expected] of [["elsewhere.example.com", undefined, "E_NOT_FOUND"], ["-oProxyCommand=x", undefined, "E_INVALID_ARGUMENT"], ["build-2", "gemini", "E_INVALID_ARGUMENT"], ["build-2", "claude; id", "E_INVALID_ARGUMENT"]]) {
    await assert.rejects(async () => nodes.accounts(node, provider), (error) => code(error) === expected, `${node} ${provider}`);
  }
  assert.equal(seen.length, before, "nothing was dialled");
});

/** kairosd with remote access on a fake Tailscale, so a paired phone can connect to its gateway. */
function remoteOptions(support, keep) {
  let parts = null;
  return {
    remoteAdapter: fakeAdapter().adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      return port ? (await gatewayHttp(port, "GET", "/.well-known/kairos")).json?.environment_id ?? null : null;
    },
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (value) => { parts = value; keep(value); },
  };
}

/** Every file's bytes under a folder, databases and logs included. */
const readTree = (dir) => readdirSync(dir, { recursive: true }).map((name) => join(dir, name)).filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile()).map((path) => readFileSync(path, "latin1")).join("\n");

test("KAI-306: node.accounts is for this Mac's app and CLI: no phone and no agent may ask, and nothing private is logged", { timeout: 90_000 }, async (t) => {
  const seen = [];
  const dir = mkdtempSync(join(tmpdir(), "kb-"));
  const { nodes } = setup(t, ["build-2"], { spawn: accountSpawn(dir, seen) });
  const support = join(dir, "s");
  mkdirSync(support, { mode: 0o700 });
  const lines = [];
  const tokens = new Map();
  let parts = null;
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: (line) => lines.push(String(line)), testNodes: nodes, runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null }, ...remoteOptions(support, (value) => { parts = value; }) });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  assert.equal((await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] })).ok, true);
  const answer = await c.request("node.accounts", { node: "build-2" });
  assert.equal(answer.ok, true, JSON.stringify(answer.error));
  assert.equal(answer.body.accounts.length, 5);
  assert.equal((await c.request("node.accounts", { node: "not-configured" })).error.code, "E_NOT_FOUND");

  const beforeAgents = seen.length;
  for (const kind of ["hook", "report"]) {
    const token = `node-accounts-${kind}`;
    tokens.set(createHash("sha256").update(token).digest("hex"), { kind, task_id: uuidv7(), agent_id: uuidv7(), session_id: uuidv7(), runtime_epoch: 1 });
    const agent = await ksp.KspClient.connect(socketPath(support), { strict: true });
    assert.equal((await agent.hello({ token, role: "hook", capabilities: [] })).ok, true, kind);
    assert.equal((await agent.request("node.accounts", { node: "build-2" })).error.code, "E_ROLE_FORBIDDEN", kind);
    agent.close();
    const posing = await ksp.KspClient.connect(socketPath(support), { strict: true });
    assert.equal((await posing.hello({ token, role: "cli", capabilities: [] })).ok, false, `a ${kind} token is no CLI`);
    posing.close();
  }
  assert.equal(seen.length, beforeAgents, "an agent's request reaches no node");

  const configured = await c.request("remote.configure", { command_id: uuidv7(), enabled: true });
  assert.equal(configured.ok, true, JSON.stringify(configured.error));
  for (let i = 0; (await c.request("remote.status", {})).body.phase !== "on"; i += 1) { assert.ok(i < 400, "remote access is on"); await sleep(25); }
  const asked = seen.length;
  for (const access of ["observe", "respond", "operate"]) {
    const phone = await remoteSocket(parts.service.gatewayPort, await pairDevice(parts.service.gatewayPort, parts.store, { access }));
    assert.equal((await phone.request("node.accounts", { node: "build-2" })).error.code, "E_ROLE_FORBIDDEN", access);
    assert.equal((await phone.request("node.sign_in", { node: "build-2", provider: "claude" })).error.code, "E_UNKNOWN_TYPE", "there is no request that starts a sign-in");
    phone.close?.();
  }
  assert.equal(seen.length, asked, "a phone's request reaches no node");
  const row = ksp.kspRegistry().lookup("node.accounts", { node: "build-2" });
  assert.deepEqual([row.roles, row.hook_tokens, row.remote_access], [["desktop", "cli"], [], null]);
  const written = lines.join("\n") + readTree(support);
  for (const secret of ["someone@example.com", "sk-synthetic-token"]) {
    assert.ok(!JSON.stringify(answer).includes(secret));
    assert.ok(!written.includes(secret), `${secret} is in no log or file`);
  }
});
