// KAI-193 lane L6 (M21 section 8), end to end: the `kairos` CLI on one Mac acting on an agent another
// Mac runs. Two in-process kairosd ("MacBook" A and "Mac Mini" B) link as peers the way
// peer-gateway.test.mjs does: a fake Tailscale adapter each, a fake tailnet that lists both, a fake
// `gh api user` and a fake host key; their real gateways on 127.0.0.1 stand in for `tailscale serve`.
// B runs a real agent session under the Node PTY host. A keeps B's project, so L1's sync brings
// B's agent and session into A's mirrors. Then the CLI on A lists them with B's label, filters by
// Mac, messages and resolves B's agent through A's kairosd, launches a session on B, and after B
// stops gets the offline reason and exit 1. Nothing reaches a real Mac, GitHub, or Tailscale, and
// `--support` always comes before any `--`, so the live kairosd is never touched.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, run } from "@kairos/cli";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { LaunchDevicesMonitor } from "../../../services/kairosd/dist/launch-devices.js";
import { wellKnownHost } from "../../../services/kairosd/dist/remote/peer/discovery.js";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { OWNER, cmd, fakeAdapter, http, ownSupport, webDir } from "../../../services/kairosd/test/remote-helpers.mjs";
import { engineBackedIdentity } from "../../../services/kairosd/test/peer-helpers.mjs";
import { installFakeGh } from "../../../packages/git/test/fake-gh.mjs";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

const NODE_HOST = fileURLToPath(new URL("../../../services/kairos-pty/dist/main.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every booted Mac by its MagicDNS name, so probes and routes find each other's gateway port. */
function tailnet() {
  const macs = new Map();
  const headersFor = (dns) => ({ "x-forwarded-host": `${dns}:8443`, "tailscale-user-login": OWNER });
  return {
    macs,
    routeFor: (origin) => {
      const dns = new URL(origin).hostname;
      const port = macs.get(dns)?.port() ?? 1;
      return { origin, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/ksp`, headers: headersFor(dns) };
    },
    probe: async (origin) => {
      const dns = new URL(origin).hostname;
      const port = macs.get(dns)?.port();
      if (!port) return null;
      const res = await http(port, "GET", "/.well-known/kairos", { headers: { host: `${dns}:8443`, "tailscale-user-login": OWNER } }).catch(() => null);
      return res?.status === 200 ? wellKnownHost(res.json) : null;
    },
    /**
     * A TailnetSource listing every booted Mac as a macOS desktop, named as in Kairos, so
     * launch.devices matches a peer to its device by name as for a real Mac.
     */
    source: (selfDns) => ({
      read: async () => ({
        state: "running", note: null,
        tailnet: { backendState: "Running", devices: [...macs.keys()].map((dns, i) => ({ id: `n${i}`, name: macs.get(dns).label, dnsName: dns, os: "macOS", desktop: true, online: macs.get(dns).online, self: dns === selfDns, lastSeen: null, tailscaleIps: [] })) },
      }),
    }),
  };
}

/** The Node PTY host as kairosd's host binary; it records its pid so the test stops it. */
function nodeHost(support) {
  const path = join(dirname(support), "kairos-pty");
  const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  writeFileSync(path, `#!/bin/sh\necho $$ >> ${quote(join(dirname(support), "host.pids"))}\nexec ${quote(process.execPath)} ${quote(NODE_HOST)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

function stopHosts(support) {
  let pids = [];
  try { pids = readFileSync(join(dirname(support), "host.pids"), "utf8").split("\n").filter(Boolean).map(Number); } catch { /* no host started */ }
  for (const pid of pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
}

async function bootMac(t, net, { name, label, support = ownSupport(), options = {}, identity = null }) {
  const dns = `${name}.example-tailnet.ts.net`;
  const adapter = fakeAdapter();
  adapter.s.status = { ...adapter.s.status, dnsName: dns, certDomains: [dns] };
  // The peer identity carries the sync engine's own host_id, as kairosd's Keychain identity does,
  // so the peer links and L1's mirrors name the same Mac; only the key store is in memory.
  let parts = null;
  let peer = null;
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {},
    hostBin: nodeHost(support),
    peerLabel: () => label,
    testReports: { timers: false, resultsRoot: null },
    testSchedules: { timers: false },
    testLaunchDevices: new LaunchDevicesMonitor(net.source(dns), Date.now, () => name),
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      if (!port) return null;
      return (await http(port, "GET", "/.well-known/kairos", { headers: { host: `${dns}:8443`, "tailscale-user-login": OWNER } })).json?.environment_id ?? null;
    },
    remoteSpawn: () => ({ on() {}, kill() {} }),
    testRemote: (p) => (parts = p),
    peerIdentity: () => identity,
    peerGithub: { user: async () => ({ login: "fixture", id: 42 }) },
    peerTailnet: net.source(dns),
    peerProbe: net.probe,
    peerRouteFor: net.routeFor,
    testPeer: (p) => (peer = p),
    ...options,
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: [] })).ok, true);
  const status = await desk.request("sync.status", {});
  assert.equal(status.ok, true, JSON.stringify(status.error));
  const hostId = status.body.host.host_id;
  identity ??= await engineBackedIdentity(hostId); // A restarted Mac keeps its key.
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    desk.close();
    daemon.stop();
    await daemon.stopped;
    stopHosts(support);
  };
  t.after(async () => {
    await stop();
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const mac = {
    support, name, label, dns, hostId, identity, online: true, stop,
    port: () => parts?.service.gatewayPort ?? null,
    peer: () => peer,
    request: (type, body = {}) => desk.request(type, body),
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${name} ${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
  };
  net.macs.set(dns, mac);
  return mac;
}

async function until(what, check, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** The CLI in-process against one Mac's kairosd; `--support` goes before any `--`. */
async function cli(mac, args) {
  let out = "";
  let err = "";
  const dash = args.indexOf("--");
  const argv = dash === -1 ? [...args, "--support", mac.support] : [...args.slice(0, dash), "--support", mac.support, ...args.slice(dash)];
  const code = await run(argv, { io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, env: { PATH: process.env.PATH, HOME: process.env.HOME }, sleep: async () => {} });
  return { code, out, err };
}

test("KAI-193 L6: the CLI on one Mac lists, messages, resolves and launches on another Mac's agent, and says when that Mac is offline", { timeout: 180_000 }, async (t) => {
  const net = tailnet();
  const a = await bootMac(t, net, { name: "macbook", label: "MacBook" });
  const b = await bootMac(t, net, { name: "mini", label: "Mac Mini" });
  const LABEL = b.label;
  const HOST_A = a.hostId;
  const HOST_B = b.hostId;

  // ---- B already runs an agent when it joins (a generic /bin/cat session under the Node PTY host). ----
  const project = await b.ok("project.create", cmd({ name: "Mini project" }));
  const task = await b.ok("task.create", cmd({ project_id: project.project_id, title: "Work on the Mini" }));
  const created = await b.ok("session.create", cmd({ task_id: task.task_id, agent_id: null, provider: "generic", provider_options: { argv: ["/bin/cat"] }, cols: 80, rows: 24 }));
  const agentId = created.agent_id;
  await until("B's session runs", async () => (await b.ok("session.list", {})).sessions.some((s) => s.session_id === created.session_id && s.state === "running"));

  // ---- Link: both switch sync on, B joins A's peer set, A approves, both dial. ----
  const aOn = await a.ok("peer.configure", cmd({ enabled: true }));
  await until("A remote on", async () => (await a.ok("remote.status")).phase === "on");
  await b.ok("peer.configure", cmd({ enabled: true }));
  await until("B remote on", async () => (await b.ok("remote.status")).phase === "on");
  await until("B sees A", async () => (await b.ok("peer.list", { refresh: true })).candidates.some((c) => c.host_id === HOST_A));
  const asked = await b.ok("peer.join_request", cmd({ peer_set_id: aOn.sync.peer_set_id }));
  const pending = await until("A has B's join", async () => (await a.ok("peer.list")).pending_joins.find((j) => j.join_id === asked.join.join_id));
  await a.ok("peer.join_approve", cmd({ join_id: pending.join_id }));
  await until("A linked to B", () => a.peer().links.peers().some((p) => p.hostId === HOST_B));
  await until("B linked to A", () => b.peer().links.peers().some((p) => p.hostId === HOST_A));

  // ---- A keeps B's project, so B's agent and session arrive in A's mirrors. ----
  await until("A has B's project in its catalog", async () => (await a.ok("sync.catalog", {})).projects?.some((p) => p.project_id === project.project_id));
  const added = await cli(a, ["sync", "add", project.project_id]);
  assert.equal(added.code, EXIT.ok, added.err);
  const mirrored = await until("A mirrors B's session", async () => {
    const res = await a.ok("session.list", {});
    return res.sessions.find((s) => s.session_id === created.session_id && s.host?.host_id === HOST_B) ?? null;
  }, 30_000);
  assert.equal(mirrored.host.label, LABEL);

  // ---- Lists: B's session and agent show B, this Mac's rows do not; --host filters. ----
  const listed = await cli(a, ["session", "list"]);
  assert.equal(listed.code, EXIT.ok, listed.err);
  const row = listed.out.split("\n").find((l) => l.startsWith(created.session_id));
  assert.ok(row, listed.out);
  assert.match(row, new RegExp(`on ${LABEL}: `), "a mirrored session names the Mac that runs it");
  const onB = await cli(a, ["session", "list", "--host", HOST_B, "--json"]);
  assert.equal(onB.code, EXIT.ok, onB.err);
  const onBRows = JSON.parse(onB.out).sessions;
  assert.ok(onBRows.length > 0 && onBRows.every((s) => s.host.host_id === HOST_B), "--host <host_id> keeps only B's rows");
  assert.deepEqual(Object.keys(onBRows[0].host).sort(), ["disabled_reason", "host_id", "label", "last_seen", "online", "state", "state_at"], "--json passes host through unchanged");
  const here = await cli(a, ["session", "list", "--host", "this", "--json"]);
  assert.equal(here.code, EXIT.ok, here.err);
  assert.ok(JSON.parse(here.out).sessions.every((s) => s.host === undefined), "--host this keeps only A's own rows");
  const byLabel = await cli(a, ["session", "list", "--host", "mac mini", "--json"]);
  assert.equal(byLabel.code, EXIT.ok, byLabel.err);
  assert.deepEqual(JSON.parse(byLabel.out).sessions, onBRows, "--host takes the Mac's label in any case");
  const unknown = await cli(a, ["session", "list", "--host", "Nobody's Mac"]);
  assert.equal(unknown.code, EXIT.usage);
  assert.match(unknown.err, new RegExp(`names none of your ${THIS_HOST_PLURAL}`));
  assert.ok(unknown.err.includes(HOST_B), "an unknown host lists the members");

  const got = await cli(a, ["agent", "get", agentId]);
  assert.equal(got.code, EXIT.ok, got.err);
  assert.match(got.out, new RegExp(`host        on ${LABEL}`));
  const gotJson = JSON.parse((await cli(a, ["agent", "get", agentId, "--json"])).out);
  assert.equal(gotJson.agent.host.host_id, HOST_B);

  // ---- kairos peer list: one line per Mac with its live agents and open attention. ----
  const peers = await cli(a, ["peer", "list"]);
  assert.equal(peers.code, EXIT.ok, peers.err);
  const lines = peers.out.split("\n");
  const memberAt = lines.findIndex((l) => l.startsWith(`member      ${HOST_B}`));
  assert.ok(memberAt >= 0, peers.out);
  assert.match(lines[memberAt + 1], /^ {12}1 live agent, \d+ open attention items?$/);
  assert.equal(JSON.parse((await cli(a, ["peer", "list", "--json"])).out).activity[HOST_B].live_agents, 1);

  // ---- Act on B's agent from A: message, then resolve; B is the one that runs them. ----
  const message = await cli(a, ["agent", "message", agentId, "hello from the MacBook"]);
  assert.equal(message.code, EXIT.ok, message.err);
  assert.match(message.out, new RegExp(`sent to     ${LABEL}, which runs the agent`));
  const scheduled = await b.ok("schedule.list", { task_id: task.task_id });
  assert.ok(JSON.stringify(scheduled).includes("hello from the MacBook"), "B holds the message for its agent");
  const revision = gotJson.agent.revision;
  const resolved = await cli(a, ["agent", "update", agentId, "--revision", String(revision), "--resolve", "completed"]);
  assert.equal(resolved.code, EXIT.ok, resolved.err);
  assert.equal((await b.ok("agent.get", { agent_id: agentId })).agent.resolution, "completed", "B resolved its own agent");

  // ---- Launch on B from A (owner.request): B runs the new session. ----
  const launched = await cli(a, ["session", "create", "--task", task.task_id, "--provider", "generic", "--host", HOST_B, "--json", "--", "/bin/cat"]);
  assert.equal(launched.code, EXIT.ok, launched.err);
  const result = JSON.parse(launched.out);
  assert.equal(result.type, "owner.request");
  assert.deepEqual(result.receipt_problems, [], "the owner's receipt matches the inner session.create");
  const remoteSession = result.response.body.session_id;
  assert.ok((await b.ok("session.list", {})).sessions.some((s) => s.session_id === remoteSession), "the session runs on B");
  const local = await cli(a, ["session", "create", "--task", task.task_id, "--provider", "generic", "--host", "Nobody's Mac", "--", "/bin/cat"]);
  assert.equal(local.code, EXIT.usage, "an unknown --host sends nothing");

  // ---- B stops: A's actions on B's agent fail at once with the reason, exit 1, no retry loop. ----
  await b.stop();
  b.online = false;
  await until("A's link to B closed", () => !a.peer().links.peers().some((p) => p.hostId === HOST_B));
  const offline = await cli(a, ["agent", "message", agentId, "are you there?"]);
  assert.equal(offline.code, EXIT.failed, offline.err);
  assert.match(offline.err, new RegExp(`schedule\\.add not sent: ${LABEL} offline, last seen .* UTC; that ${THIS_HOST} runs it\\. Try again once ${LABEL} is online`));
  assert.match(offline.err, /attempts    1/, "an offline owner is not retried");
  const terminate = await cli(a, ["session", "terminate", created.session_id]);
  assert.equal(terminate.code, EXIT.failed, terminate.err);
  assert.match(terminate.err, /offline, last seen/);
  const after = await cli(a, ["session", "list", "--host", HOST_B]);
  assert.equal(after.code, EXIT.ok, after.err);
  assert.match(after.out, new RegExp(`${LABEL} offline, last seen .* UTC; actions on it are refused until it is back`));
  const gotOffline = await cli(a, ["agent", "get", agentId]);
  assert.match(gotOffline.out, new RegExp(`host        ${LABEL} offline, last seen .* UTC \\(actions on it are refused until it is back\\)`));
});

/** B asks to join A's set, A approves, and both dial. */
async function join2(a, b) {
  const aOn = await a.ok("peer.configure", cmd({ enabled: true }));
  await until("A remote on", async () => (await a.ok("remote.status")).phase === "on");
  await b.ok("peer.configure", cmd({ enabled: true }));
  await until("B remote on", async () => (await b.ok("remote.status")).phase === "on");
  await until("B sees A", async () => (await b.ok("peer.list", { refresh: true })).candidates.some((c) => c.host_id === a.hostId));
  const asked = await b.ok("peer.join_request", cmd({ peer_set_id: aOn.sync.peer_set_id }));
  const pending = await until("A has B's join", async () => (await a.ok("peer.list")).pending_joins.find((j) => j.join_id === asked.join.join_id));
  await a.ok("peer.join_approve", cmd({ join_id: pending.join_id }));
  await until("A linked to B", () => a.peer().links.peers().some((p) => p.hostId === b.hostId));
  await until("B linked to A", () => b.peer().links.peers().some((p) => p.hostId === a.hostId));
}

// Found live on 2026-12-18 (KAI-191): a repository added after kairosd started kept origin_url NULL
// until a restart, so the other Mac read the project as having no clone there and refused to launch.
test("KAI-193: a repository added on a running Mac counts as its clone at once, so another Mac launches there with --host", { timeout: 180_000 }, async (t) => {
  const origin = "https://github.com/example/app.git";
  const clone = (name) => {
    const path = join(mkdtempSync(join(realpathSync(tmpdir()), "kairos-across-repo-")), name);
    t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
    const git = (...args) => execFileSync("git", args, { stdio: "ignore" });
    git("init", "-q", "-b", "main", path);
    git("-C", path, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-q", "--allow-empty", "-m", "first");
    git("-C", path, "remote", "add", "origin", origin);
    return path;
  };
  const net = tailnet();
  const a = await bootMac(t, net, { name: "macbook", label: "MacBook" });
  const b = await bootMac(t, net, { name: "mini", label: "Mac Mini" });
  const project = await a.ok("project.create", cmd({ name: "App" }));
  const task = await a.ok("task.create", cmd({ project_id: project.project_id, title: "Build it" }));
  const onA = await cli(a, ["project", "add-repository", project.project_id, "--path", clone("app-a")]);
  assert.equal(onA.code, EXIT.ok, onA.err);

  await join2(a, b);
  await until("B has the project in its catalog", async () => (await b.ok("sync.catalog", {})).projects?.some((p) => p.project_id === project.project_id));
  const kept = await cli(b, ["sync", "add", project.project_id]);
  assert.equal(kept.code, EXIT.ok, kept.err);

  const cellOfB = async () => (await b.ok("sync.status")).projects.find((p) => p.project_id === project.project_id)?.cells.find((c) => c.host_id === b.hostId)?.state;
  const launch = () => cli(a, ["session", "create", "--task", task.task_id, "--provider", "generic", "--host", b.hostId, "--json", "--", "/bin/cat"]);

  // B keeps the data but has no clone: a launch there is refused with the reason.
  await until("B has no clone of A's repository", async () => (await cellOfB()) === "data_only");
  const refused = await launch();
  assert.notEqual(refused.code, EXIT.ok);
  assert.match(refused.err, /project has no repository clone on Mac Mini/);

  // The clone is added while both kairosd run; neither restarts.
  const onB = await cli(b, ["project", "add-repository", project.project_id, "--path", clone("app-b")]);
  assert.equal(onB.code, EXIT.ok, onB.err);
  assert.equal(await cellOfB(), "up_to_date", "B's own answer counts the clone as soon as the command returns");
  const launched = await launch();
  assert.equal(launched.code, EXIT.ok, launched.err);
  const session = JSON.parse(launched.out).response.body.session_id;
  assert.ok((await b.ok("session.list", {})).sessions.some((s) => s.session_id === session), "the session runs on B");
  // The clone reaches A's catalog too, matched to A's own by its origin URL.
  await until("A sees B's clone", async () => {
    const seen = (await a.ok("sync.catalog", {})).projects.find((p) => p.project_id === project.project_id).hosts.find((h) => h.host_id === b.hostId);
    return seen.repositories.some((r) => r.origin_url === "github.com/example/app" && r.present && r.path.endsWith("/app-b"));
  });
});

// ---- M21 section 9, Add to this Mac: the installer inside a real kairosd, with a fake gh ----

const git = (path, ...args) => execFileSync("git", ["-C", path, "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { encoding: "utf8" });

/** A repository with one commit; `origin` null means no remote. */
function repository(path, origin, branch = "main") {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", branch);
  writeFileSync(join(path, "README.md"), "# App\n");
  git(path, "add", "README.md");
  git(path, "commit", "-q", "-m", "first");
  if (origin !== null) git(path, "remote", "add", "origin", origin);
  return path;
}

/** Every file under a folder with its bytes, `.git` included. */
function contents(root) {
  const out = {};
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    out[path.slice(root.length)] = entry.isFile() ? readFileSync(path).toString("base64") : "folder";
  }
  return out;
}

/** Two linked Macs; A has a project with repositories, B has its own home folder and gh. */
async function newMac(t, repositories, { testAddAnswerMs } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kairos-add-mac-")));
  const home = join(root, "home");
  mkdirSync(home);
  const upstream = repository(join(root, "upstream"), null);
  const fake = installFakeGh(root, { auth: true, prs: [], repos: {} });
  // Read at each add, so a test can take gh away.
  const env = { PATH: process.env.PATH, HOME: home, KAIROS_GH: fake.gh, ...fake.env };
  const options = { testInstallerEnv: env, testAddAnswerMs };
  const net = tailnet();
  const a = await bootMac(t, net, { name: "macbook", label: "MacBook" });
  const b = await bootMac(t, net, { name: "mini", label: "Mac Mini", options });
  t.after(() => rmSync(root, { recursive: true, force: true })); // After both kairosd stopped.
  const project = await a.ok("project.create", cmd({ name: "App" }));
  const task = await a.ok("task.create", cmd({ project_id: project.project_id, title: "Build it" }));
  for (const [i, origin] of repositories.entries()) {
    const added = await cli(a, ["project", "add-repository", project.project_id, "--path", repository(join(root, "macbook", `r${i}`), origin)]);
    assert.equal(added.code, EXIT.ok, added.err);
  }
  await join2(a, b);
  const id = project.project_id;
  const ofB = async (mac = b) => (await mac.ok("sync.catalog", { project_id: id })).projects[0]?.hosts;
  await until("B knows A's repositories", async () => (await ofB())?.find((h) => h.host_id === a.hostId)?.repositories.filter((r) => r.present).length === repositories.length);
  return {
    a, b, net, root, home, upstream, fake, env, options, id, task,
    add: (...repos) => cli(b, ["sync", "add", id, "--json", ...repos.flatMap(([origin, path]) => ["--repo", `${origin}=${path}`])]),
    clones: () => readFileSync(fake.log, "utf8").split("\n").filter((line) => line.includes('"repo","clone"')).length,
    /** B neither keeps the project nor has any repository registered for it. */
    untouched: async (what, mac = b) => {
      const own = (await ofB(mac)).find((h) => h.host_id === b.hostId);
      assert.equal(own.subscribed, false, `${what}: B does not keep the project`);
      assert.deepEqual(own.repositories.filter((r) => r.present), [], `${what}: no repository is registered on B`);
    },
    onB: async () => (await ofB()).find((h) => h.host_id === b.hostId),
  };
}

const APP = "https://github.com/example/app.git";

test("KAI-193 Add to this Mac: a clone already on the new Mac is registered without gh and not changed; another repository or a full folder is refused", { timeout: 180_000 }, async (t) => {
  const mac = await newMac(t, [APP]);
  const { a, b, env, home, id, root } = mac;
  env.KAIROS_GH = join(root, "no-gh"); // This Mac has no gh.

  // Joining cloned nothing, and a preview only proposes.
  const preview = async () => (await b.ok("sync.project.add", cmd({ project_id: id, preview: true }))).repositories;
  const usual = join(home, "Documents", "Github", "app");
  assert.deepEqual(await preview(), [{ origin_url: "github.com/example/app", path: usual, existing: false }]);
  assert.equal(existsSync(join(home, "Documents")), false, "a preview makes no folder");

  const other = repository(join(root, "other"), "https://github.com/example/other.git");
  const plain = join(root, "plain");
  mkdirSync(plain);
  writeFileSync(join(plain, "notes.txt"), "mine\n");
  const inside = join(repository(join(root, "outer"), APP), "src");
  mkdirSync(inside);
  writeFileSync(join(inside, "file.txt"), "x");
  const unrelated = repository(join(root, "unrelated"), null);
  for (const [path, reason] of [[other, /by a clone of github\.com\/example\/other/], [unrelated, /by a Git repository with no origin/], [plain, /already taken; choose an empty or new folder/], [inside, /already taken; choose an empty or new folder/]]) {
    const before = contents(path);
    const refused = await mac.add([APP, path]);
    assert.notEqual(refused.code, EXIT.ok);
    assert.match(refused.out + refused.err, /E_PATH_OCCUPIED/);
    assert.match(refused.out + refused.err, reason);
    assert.deepEqual(contents(path), before, `nothing in ${path} changed`);
    await mac.untouched(path);
  }
  const foreign = await mac.add(["https://github.com/example/other.git", other]);
  assert.match(foreign.out + foreign.err, /is not one of this project's repositories/);
  await mac.untouched("a repository of no project");

  // Without gh, only a clone that is missing needs it, and the reason is plain.
  const missing = await mac.add([APP, join(root, "new", "app")]);
  assert.notEqual(missing.code, EXIT.ok);
  assert.match(missing.out + missing.err, /E_GH_MISSING/);
  assert.match(missing.out + missing.err, /install the GitHub CLI \(gh\), then run `gh auth login`/);
  assert.equal(existsSync(join(root, "new")), false, "no folder is left");
  await mac.untouched("no gh");

  // The clone is already there, unregistered, with the ssh spelling of the same origin.
  const clone = repository(usual, "git@github.com:Example/App.git");
  writeFileSync(join(clone, "work-in-progress.txt"), "not committed\n");
  const before = contents(clone);
  assert.deepEqual(await preview(), [{ origin_url: "github.com/example/app", path: clone, existing: true }], "the proposal finds it");
  const added = await mac.add([APP, clone]);
  assert.equal(added.code, EXIT.ok, added.err);
  assert.deepEqual(contents(clone), before, "nothing in the clone changed");
  assert.deepEqual((await mac.onB()).repositories, [{ origin_url: "github.com/example/app", present: true, path: clone }]);
  assert.equal((await mac.onB()).subscribed, true);
  assert.equal(mac.clones(), 0, "gh never ran");

  // Agents launch there from the other Mac.
  await until("B has the task", async () => (await b.request("task.get", { task_id: mac.task.task_id })).ok);
  await until("A sees B as ready", async () => (await cli(a, ["session", "create", "--task", mac.task.task_id, "--provider", "generic", "--host", b.hostId, "--json", "--", "/bin/cat"])).code === EXIT.ok, 60_000);
});

test("KAI-193 Add to this Mac: gh clones only for a named repository and folder; signed out, failed or half done leaves nothing registered", { timeout: 180_000 }, async (t) => {
  const DATA = "https://github.com/example/data.git";
  const mac = await newMac(t, [APP, DATA], { testAddAnswerMs: 300 });
  const { b, fake, root, upstream } = mac;
  const app = join(root, "code", "app");
  const data = join(root, "code", "data");
  const refusedFor = async (what, reason, ...repos) => {
    const refused = await mac.add(...repos);
    assert.notEqual(refused.code, EXIT.ok, what);
    assert.match(refused.out + refused.err, reason);
    await mac.untouched(what);
  };

  await refusedFor("a relative folder", /must be an absolute path/, [APP, "relative/app"]);
  fake.set({ auth: false, prs: [], repos: { "example/app": upstream } });
  await refusedFor("signed out", /E_GH_AUTH[\s\S]*run `gh auth login` in Terminal/, [APP, app]);
  fake.set({ auth: true, prs: [], repos: {}, cloneFails: "fatal: early EOF" });
  await refusedFor("a clone cut by the network", /E_GH_FAILED[\s\S]*gh could not clone [\s\S]*fatal: early EOF/, [APP, app]);
  fake.set({ auth: true, prs: [], repos: { "example/app": upstream }, origins: { "example/app": "https://github.com/example/renamed.git" } });
  await refusedFor("a renamed repository", /it may have been renamed/, [APP, app]);
  assert.equal(existsSync(join(root, "code")), false, "a failed clone leaves no folder behind");

  // Two repositories, and the second fails: the first is not registered on its own.
  fake.set({ auth: true, prs: [], repos: { "example/app": upstream } });
  await refusedFor("the second clone fails", /cannot see https:\/\/github\.com\/example\/data\.git/, [APP, app], [DATA, data]);
  assert.deepEqual(readdirSync(join(root, "code")), ["app"], "the finished clone stays, for the next try");
  // One bad folder refuses the request before anything is cloned.
  const clonesBefore = mac.clones();
  mkdirSync(data);
  writeFileSync(join(data, "notes.txt"), "mine\n");
  await refusedFor("a full folder", /E_PATH_OCCUPIED/, [APP, join(root, "code", "app2")], [DATA, data]);
  assert.equal(mac.clones(), clonesBefore, "nothing was cloned");
  rmSync(data, { recursive: true });

  // The clone takes longer than one answer: the CLI keeps asking, and gh clones once.
  const go = join(root, "go");
  fake.set({ auth: true, prs: [], repos: { "example/app": upstream, "example/data": upstream }, cloneWaits: go });
  const adding = mac.add([APP, app], [DATA, data]);
  await until("the slow clone runs", () => mac.clones() === clonesBefore + 1);
  await sleep(1_000);
  await mac.untouched("a clone still running");
  assert.equal(existsSync(data), false, "the folder appears only when its clone is complete");
  writeFileSync(go, "");
  const added = await adding;
  assert.equal(added.code, EXIT.ok, added.err);
  assert.match(added.err, /E_IN_PROGRESS; asking again with the same command_id/);
  assert.equal(mac.clones(), clonesBefore + 1, "one clone: the first repository was already there, and asking again starts no second one");
  assert.deepEqual((await mac.onB()).repositories.map((r) => [r.origin_url, r.path]).sort(), [["github.com/example/app", app], ["github.com/example/data", data]]);
  assert.equal((await mac.onB()).subscribed, true);
  assert.deepEqual(readdirSync(join(root, "code")).sort(), ["app", "data"]);
  assert.equal(git(data, "log", "--format=%s").trim(), "first");
  assert.equal((await b.ok("sync.project.add", cmd({ project_id: mac.id, preview: true }))).repositories.every((r) => r.existing), true);
});

test("KAI-193 Add to this Mac: stopping kairosd cuts a running clone and cleans up, and starting again clones nothing", { timeout: 180_000 }, async (t) => {
  const mac = await newMac(t, [APP], { testAddAnswerMs: 300 });
  const { b, fake, net, options, root, upstream } = mac;
  const app = join(root, "code", "app");
  fake.set({ auth: true, prs: [], repos: { "example/app": upstream }, cloneWaits: join(root, "never") });
  const asked = await b.request("sync.project.add", cmd({ project_id: mac.id, choices: [{ origin_url: APP, path: app }] }));
  assert.equal(asked.error?.code, "E_IN_PROGRESS", "a client that hears this asks again with the same command_id");
  await until("gh writes into a folder", () => mac.clones() === 1 && readdirSync(join(root, "code"), { recursive: true }).some((f) => f.endsWith("writing")));
  await b.stop();
  assert.equal(existsSync(join(root, "code")), false, "the part that was cloned is gone");
  await sleep(300);
  assert.equal(existsSync(join(root, "code")), false, "and no process of gh's is left to write it again");

  // gh works again, and B starts, links and syncs: it still clones nothing by itself.
  fake.set({ auth: true, prs: [], repos: { "example/app": upstream } });
  const again = await bootMac(t, net, { name: "mini", label: "Mac Mini", support: b.support, options, identity: b.identity });
  await until("B linked to A again", () => again.peer().links.peers().some((p) => p.hostId === mac.a.hostId));
  const later = await mac.a.ok("project.create", cmd({ name: "Later" }));
  await until("B synced after the restart", async () => (await again.ok("sync.catalog", {})).projects.some((p) => p.project_id === later.project_id));
  assert.equal(mac.clones(), 1, "no clone after the restart");
  assert.equal(existsSync(join(root, "code")), false);
  await mac.untouched("after the restart", again);
  await again.stop();
});
