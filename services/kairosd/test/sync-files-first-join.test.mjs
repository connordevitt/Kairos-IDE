// KAI-193 L7 Bug A: a Mac that joins must never blank or outrank another Mac's files. Two in-process
// kairosd ("MacBook" A, "Mac Mini" B) link as peers the way apps/cli/test/across-macs.test.mjs does:
// a fake Tailscale adapter each, a fake tailnet, a fake `gh api user` and a fake host key, with their
// real gateways on 127.0.0.1. A holds real project, task and user files; B joins, then keeps the
// project. Seen live 2026-12-18: B seeded blank starter files for A's projects, recorded them with a
// later clock, and they replaced A's real ones. Nothing here reaches a real Mac or the live kairosd.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { wellKnownHost } from "../dist/remote/peer/discovery.js";
import { client, socketPath } from "./helpers.mjs";
import { engineBackedIdentity } from "./peer-helpers.mjs";
import { OWNER, cmd, fakeAdapter, http, ownSupport, webDir } from "./remote-helpers.mjs";

const opts = { timeout: 180_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, check, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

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
    source: (selfDns) => ({
      read: async () => ({
        state: "running", note: null,
        tailnet: { backendState: "Running", devices: [...macs.keys()].map((dns, i) => ({ id: `n${i}`, name: macs.get(dns).label, dnsName: dns, os: "macOS", desktop: true, online: true, self: dns === selfDns, lastSeen: null, tailscaleIps: [] })) },
      }),
    }),
  };
}

/** One Mac. `start()` after `stop()` is a kairosd restart on the same support folder and host key. */
async function bootMac(t, net, { name, label }) {
  const dns = `${name}.example-tailnet.ts.net`;
  const support = ownSupport();
  const adapter = fakeAdapter();
  adapter.s.status = { ...adapter.s.status, dnsName: dns, certDomains: [dns] };
  let identity = null;
  let parts = null;
  let peer = null;
  let service = null;
  let daemon = null;
  let desk = null;
  const mac = {
    support, label,
    port: () => parts?.service.gatewayPort ?? null,
    links: () => peer?.links.peers() ?? [],
    /** A full file pass now, instead of waiting for the watcher. */
    scan: async () => {
      const report = await service.scan();
      await service.idle();
      return report;
    },
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${name} ${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
    start: async () => {
      daemon = await startDaemon({
        support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {},
        peerLabel: () => label,
        testReports: { timers: false, resultsRoot: null },
        testSchedules: { timers: false },
        testSyncFiles: { onService: (s) => (service = s) },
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
      });
      await mac.hello();
      const status = await mac.ok("sync.status");
      mac.hostId = status.host.host_id;
      identity ??= await engineBackedIdentity(mac.hostId);
    },
    /** A client says hello: kairosd looks for new projects and tasks and creates their files. */
    hello: async () => {
      desk?.close();
      const token = client.readToken(support);
      await until(`${name} ready`, () => client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 }).then((r) => (r.client.close(), true), () => false));
      desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
      assert.equal((await desk.hello({ token, role: "desktop", capabilities: [] })).ok, true);
    },
    stop: async () => {
      if (daemon === null) return;
      desk.close();
      daemon.stop();
      await daemon.stopped;
      daemon = null;
      parts = null;
      peer = null;
    },
  };
  t.after(async () => {
    await mac.stop();
    rmSync(dirname(support), { recursive: true, force: true });
  });
  net.macs.set(dns, mac);
  await mac.start();
  return mac;
}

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
  await linked(a, b);
}

async function linked(a, b) {
  await until("A linked to B", () => a.links().some((p) => p.hostId === b.hostId));
  await until("B linked to A", () => b.links().some((p) => p.hostId === a.hostId));
}

const put = (mac, relative, text) => {
  mkdirSync(dirname(join(mac.support, relative)), { recursive: true });
  writeFileSync(join(mac.support, relative), text);
};
const read = (mac, relative) => readFileSync(join(mac.support, relative), "utf8");
const has = (mac, relative) => existsSync(join(mac.support, relative));

/** Every file under some <support> folders, path to text, without this test's own markers. */
function tree(mac, roots) {
  const out = {};
  const walk = (relative) => {
    for (const entry of readdirSync(join(mac.support, relative), { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (!entry.name.startsWith("marker-") && !entry.name.endsWith(".kairos-sync-tmp")) out[child] = read(mac, child);
    }
  };
  for (const root of roots) if (has(mac, root)) walk(root);
  return out;
}

/**
 * Everything `from` recorded so far has reached `to`: one host's changes apply in order, so a file
 * written last arrives last.
 */
let markers = 0;
async function flush(from, to) {
  const marker = `user/marker-${++markers}.md`;
  put(from, marker, `${marker}\n`);
  await from.scan();
  await until(`${marker} on ${to.label}`, () => has(to, marker));
  await to.scan();
}

const settle = async (a, b) => {
  for (let i = 0; i < 2; i += 1) {
    await flush(b, a);
    await flush(a, b);
  }
};

/** A with a project, a task with real files, a task nobody touched, and a real user file. */
async function realMac(t, net) {
  const a = await bootMac(t, net, { name: "macbook", label: "MacBook" });
  const project = await a.ok("project.create", cmd({ name: "Real project" }));
  const task = await a.ok("task.create", cmd({ project_id: project.project_id, title: "Real task" }));
  const blank = await a.ok("task.create", cmd({ project_id: project.project_id, title: "Untouched task" }));
  const keyOf = async (id) => (await a.ok("task.list", { project_id: project.project_id })).tasks.find((x) => x.task_id === id).key;
  const key = await keyOf(task.task_id);
  const blankKey = await keyOf(blank.task_id);
  await a.hello();
  // Kairos makes the evidence folders last, so every starter file is written once both exist.
  await until("A's starter files", () => has(a, `tasks/${blankKey}/evidence`) && has(a, `tasks/${key}/evidence`));
  const p = `projects/${project.project_id}`;
  put(a, `${p}/plan.md`, "# Real project\n\n## Current focus\n\nShip the sync.\n");
  put(a, `${p}/prd.md`, "# Requirements\n\n- Never lose a file.\n");
  put(a, `${p}/data.md`, "- A project fact.\n");
  put(a, `tasks/${key}/plan.md`, `# ${key}: Real task\n\n- **What:** a real plan\n`);
  put(a, `tasks/${key}/data.md`, "- A task fact.\n");
  put(a, `tasks/${key}/agent-log.md`, "# Log\n\n- Did the work.\n");
  put(a, `tasks/${key}/evidence/run.txt`, "ok 1\n");
  put(a, "user/data.md", "- Likes tea.\n");
  put(a, "user/task-matching/balanced.md", "---\nsamples: 1\n---\nMatch the way I like it.\n"); // Every Mac has a default here.
  const roots = [p, `tasks/${key}`, `tasks/${blankKey}`, "user"];
  return { a, projectId: project.project_id, p, key, roots, before: tree(a, roots) };
}

async function noConflicts(...macs) {
  for (const mac of macs) {
    assert.deepEqual((await mac.ok("sync.files.conflicts", { include_resolved: true })).conflicts, [], `no conflict on ${mac.label}`);
  }
}

/** B makes a project of its own after A's arrived: once its files exist, a whole seeding pass has run. */
async function seedPass(b) {
  const own = await b.ok("project.create", cmd({ name: `B's own ${++markers}` }));
  await b.hello();
  await until("B seeds its own project", () => has(b, `projects/${own.project_id}/dashboard.json`));
  return `projects/${own.project_id}`;
}

test("a Mac joins, then keeps the project: the first Mac's files stay byte for byte, nothing conflicts, and the new Mac ends with the same bytes", opts, async (t) => {
  const net = tailnet();
  const { a, projectId, p, key, roots, before } = await realMac(t, net);
  const b = await bootMac(t, net, { name: "mini", label: "Mac Mini" });
  assert.equal(read(b, "user/data.md"), "", "B's own user file is a blank starter before it joins");
  await join2(a, b);
  await until("B has the project in its catalog", async () => (await b.ok("sync.catalog", {})).projects?.some((x) => x.project_id === projectId));

  // Joined, project not kept: B makes no files for it and sends none.
  const ownOnB = await seedPass(b);
  await settle(a, b);
  assert.deepEqual(tree(a, roots), before, "joining changes no file on A");
  assert.deepEqual(tree(b, [p]), {}, "B holds no files of a project it does not keep");
  assert.equal(has(a, ownOnB), false, "A makes no files for B's project either");

  // B keeps the project: it takes A's files.
  await b.ok("sync.project.add", cmd({ project_id: projectId }));
  await until("B takes A's task plan", () => has(b, `tasks/${key}/plan.md`));
  await seedPass(b);
  await settle(a, b);
  assert.deepEqual(tree(a, roots), before, "keeping the project on B changes no file on A");
  assert.deepEqual(tree(b, roots), before, "B ends with A's bytes");
  await noConflicts(a, b);

  // An edit on B still reaches A: B's copy is a full copy, not a read-only one.
  put(b, `${p}/plan.md`, "# Real project\n\nEdited on the Mini.\n");
  await settle(a, b);
  assert.equal(read(a, `${p}/plan.md`), "# Real project\n\nEdited on the Mini.\n");
  await noConflicts(a, b);
});

test("the new Mac restarts right after it joins and again right after it keeps the project, with blanks on its disk: the first Mac's files still win", opts, async (t) => {
  const net = tailnet();
  const { a, projectId, p, roots, before } = await realMac(t, net);
  const b = await bootMac(t, net, { name: "mini", label: "Mac Mini" });
  await join2(a, b);
  await until("B has the project in its catalog", async () => (await b.ok("sync.catalog", {})).projects?.some((x) => x.project_id === projectId));
  await b.stop();
  // What an older kairosd left on B: untouched starter files of a project B does not keep.
  put(b, `${p}/plan.md`, `# ${projectId}: project plan\n\n## Current focus\n`);
  put(b, `${p}/prd.md`, `# ${projectId}: product requirements\n\n## Requirements\n`);
  put(b, `${p}/data.md`, "");
  await b.start(); // Startup creates missing starter files before it is ready.
  await linked(a, b);
  await settle(a, b);
  assert.deepEqual(tree(a, roots), before, "a restart after joining changes no file on A");

  await b.ok("sync.project.add", cmd({ project_id: projectId }));
  await b.stop();
  await b.start();
  await linked(a, b);
  await settle(a, b);
  assert.deepEqual(tree(a, roots), before, "a restart halfway through taking the files changes no file on A");
  assert.deepEqual(tree(b, roots), before, "B ends with A's bytes");
  await noConflicts(a, b);
});
