// KAI-191 (M21 section 6.2): two in-process kairosd joined only by forwarded Unix sockets, the way
// SSH carries the link to a Mac that has no Tailscale. A small pipe stands in for `ssh -L` and `-R`.
// Covers the private socket's mode and what it refuses, join and approval, links both ways, a
// dropped link that comes back, and a revocation that closes it. Nothing leaves this computer.
import assert from "node:assert/strict";
import { request } from "node:http";
import { connect, createServer } from "node:net";
import { existsSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { farSocketName, peerOrigin } from "../dist/remote/peer/socket.js";
import { client, socketPath } from "./helpers.mjs";
import { cmd, fakeAdapter, ownSupport, webDir } from "./remote-helpers.mjs";
import { engineBackedIdentity } from "./peer-helpers.mjs";

const HOST_A = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001";
const HOST_B = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const runDir = (mac) => join(mac.support, "run");

async function until(what, check, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

async function boot(t, hostId, label, githubId = 42) {
  const support = ownSupport();
  const adapter = fakeAdapter();
  // No Tailscale here: not installed, so the Tailscale gateway never publishes.
  const identity = await engineBackedIdentity(hostId);
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {},
    remoteAdapter: async () => null, remoteWebDir: webDir(support), remoteSpawn: () => ({ on() {}, kill() {} }),
    peerIdentity: () => identity, peerGithub: { user: async () => ({ login: "fixture", id: githubId }) },
    peerTailnet: { read: async () => ({ state: "not_installed", note: "Tailscale is not installed", tailnet: null }) },
    peerLabel: () => label,
  });
  void adapter;
  const token = client.readToken(support);
  (await client.waitForReady(socketPath(support), token, { deadlineMs: 15_000 })).client.close();
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  return {
    support, hostId, identity,
    call: (type, body = {}) => desk.request(type, body),
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
  };
}

/** What one ssh forward does: `at`/peer-<name>.sock is the other end of `to`/peer.sock. */
async function forward(name, at, to) {
  const path = join(runDir(at), farSocketName(name));
  rmSync(path, { force: true });
  const open = new Set();
  const server = createServer((near) => {
    const far = connect(join(runDir(to), "peer.sock"));
    for (const [from, other] of [[near, far], [far, near]]) {
      open.add(from);
      from.on("error", () => other.destroy());
      from.on("close", () => { open.delete(from); other.destroy(); });
      from.pipe(other);
    }
  });
  await new Promise((resolve) => server.listen(path, resolve));
  return () => new Promise((resolve) => {
    server.close(() => resolve());
    for (const socket of open) socket.destroy();
  });
}

const raw = (mac, method, path, headers = {}) => new Promise((resolve, reject) => {
  const req = request({ socketPath: join(runDir(mac), "peer.sock"), method, path, headers }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
  req.on("error", reject);
  req.end(method === "POST" ? "{}" : undefined);
});
const member = async (mac, hostId) => (await mac.ok("peer.list", { refresh: true })).members.find((m) => m.host_id === hostId) ?? null;

test("two Kairos without Tailscale link over forwarded sockets, reconnect after a drop, and stop at a revocation", { timeout: 120_000 }, async (t) => {
  const laptop = await boot(t, HOST_A, "Laptop");
  const node = await boot(t, HOST_B, "Node");
  assert.equal(existsSync(join(runDir(laptop), "peer.sock")), false, "no socket while sync is off");

  await laptop.ok("peer.configure", cmd({ enabled: true }));
  await node.ok("peer.configure", cmd({ enabled: true }));
  for (const mac of [laptop, node]) {
    await until("the private socket", () => existsSync(join(runDir(mac), "peer.sock")) && (statSync(join(runDir(mac), "peer.sock")).mode & 0o777) === 0o600);
    assert.equal(statSync(runDir(mac)).mode & 0o077, 0, "its folder is private too");
  }

  // Only the Mac-to-Mac surface answers, and a write must name this very host.
  assert.equal(await raw(node, "GET", "/.well-known/kairos"), 200);
  for (const path of ["/", "/pair", "/assets/app.js", "/canvas/frame/x/index.html"]) assert.equal(await raw(node, "GET", path), 404, path);
  for (const path of ["/api/pair", "/api/challenge", "/api/ticket"]) assert.equal(await raw(node, "POST", path, { origin: peerOrigin(HOST_B), "content-type": "application/json" }), 404, path);
  assert.equal(await raw(node, "POST", "/api/peer/challenge", { origin: peerOrigin(HOST_A), "content-type": "application/json" }), 403, "a request signed for another host");

  let stops = [await forward("node", laptop, node), await forward(HOST_A, node, laptop)];
  t.after(() => Promise.all(stops.map((stop) => stop())));
  const seen = await until("the node sees the laptop", async () => (await node.ok("peer.list", { refresh: true })).candidates.find((c) => c.host_id === HOST_A) ?? null);
  assert.equal(seen.same_account, true);

  const { join: asked } = await node.ok("peer.join_request", cmd({ host_id: HOST_A }));
  const pending = await until("the laptop shows the request", async () => (await laptop.ok("peer.list")).pending_joins[0] ?? null);
  assert.equal(pending.code, asked.code, "both show the same six digits");
  assert.equal((await member(laptop, HOST_B)), null, "nothing is trusted before the approval");
  await laptop.ok("peer.join_approve", cmd({ join_id: pending.join_id }));
  const linked = async () => (await member(laptop, HOST_B))?.connected === true && (await member(node, HOST_A))?.connected === true;
  await until("links both ways", linked);

  // The SSH connection drops, then comes back on the same sockets.
  await Promise.all(stops.map((stop) => stop()));
  stops = [];
  await until("both notice", async () => (await member(laptop, HOST_B)).connected === false && (await member(node, HOST_A)).connected === false);
  stops = [await forward("node", laptop, node), await forward(HOST_A, node, laptop)];
  await until("the link comes back by itself", linked, 45_000);

  await laptop.ok("peer.revoke", cmd({ host_id: HOST_B }));
  await until("the revocation closes it", async () => (await member(laptop, HOST_B)).connected === false);
  assert.notEqual((await member(laptop, HOST_B)).revoked_at, null);

  await node.ok("peer.configure", cmd({ enabled: false }));
  await until("sync off removes the socket", () => !existsSync(join(runDir(node), "peer.sock")));
});
