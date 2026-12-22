// KAI-193 lane L2, M21-C4 end to end: two in-process kairosd ("MacBook" and "Mac Mini"), each with
// a fake Tailscale adapter, a fake tailnet that lists the other, a fake `gh api user`, and a fake
// host key; their real gateways on 127.0.0.1 stand in for `tailscale serve`. Covers sync off (no
// peer surface), the first Mac's peer set, discovery, a different GitHub account, an unapproved
// host, join with matching six-digit codes on both Macs, deny and approve round trips, dialing
// both ways with role peer, peer-callable rows only, revocation closing sockets within 1 s, and
// rejoining with a new key. Nothing reaches a real Mac, GitHub, or Tailscale.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { wellKnownHost } from "../dist/remote/peer/discovery.js";
import { randomUUID } from "node:crypto";
import { newNonce, peerJoinMessage, peerTicketMessage } from "../dist/remote/peer/crypto.js";
import { client, socketPath } from "./helpers.mjs";
import { OWNER, cmd, fakeAdapter, http, ownSupport, webDir, wsConnect } from "./remote-helpers.mjs";
import { engineBackedIdentity, fakeHostKey } from "./peer-helpers.mjs";

const opts = { timeout: 120_000 };

/**
 * A read-only look at a running test kairosd's database (WAL lets it read beside the writer). From its own
 * process: kairosd runs in this one with another copy of SQLite, and closing a file here drops that copy's
 * locks, which killed the process with SIGBUS in about one run in five (KAI-240).
 */
function rowsOf(support, sql) {
  const code = 'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1], { readOnly: true }); console.log(JSON.stringify(db.prepare(process.argv[2]).all()));';
  const run = spawnSync(process.execPath, ["-e", code, join(support, "data", "kairos.db"), sql], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Every booted Mac, by its MagicDNS name, so probes and routes find each other's gateway port. */
function tailnet() {
  const macs = new Map();
  const headersFor = (dns) => ({ "x-forwarded-host": `${dns}:8443`, "tailscale-user-login": OWNER });
  return {
    macs,
    headersFor,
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
    /** A TailnetSource listing every other booted Mac as an online macOS desktop. */
    source: (selfDns) => ({
      read: async () => ({
        state: "running", note: null,
        tailnet: { backendState: "Running", devices: [...macs.keys()].map((dns, i) => ({ id: `n${i}`, name: dns.split(".")[0], dnsName: dns, os: "macOS", desktop: true, online: macs.get(dns).online, self: dns === selfDns, lastSeen: null, tailscaleIps: [] })) },
      }),
    }),
  };
}

async function bootMac(t, net, { name, hostId, github = { login: "fixture", id: 42 } }) {
  const dns = `${name}.example-tailnet.ts.net`;
  const support = ownSupport();
  const adapter = fakeAdapter();
  adapter.s.status = { ...adapter.s.status, dnsName: dns, certDomains: [dns] };
  const identity = await engineBackedIdentity(hostId);
  let parts = null;
  let peer = null;
  const gh = { user: github };
  const traces = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    echo: (line) => traces.push(JSON.parse(line)),
    testCoreAgentCall: async () => ({ atoms: [], activity: "x", title: "t", summary: "s", priority: "medium", agent_title: "a", agent_description: "d", agent_role: "engineering", plan_what: "", plan_why: "", plan_how: "", agents: [] }),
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
    peerGithub: { user: async () => { if (gh.user === null) throw Object.assign(new Error("signed out"), { code: "E_GH_AUTH" }); return gh.user; } },
    peerTailnet: net.source(dns),
    peerProbe: net.probe,
    peerRouteFor: net.routeFor,
    testPeer: (p) => (peer = p),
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
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const mac = {
    support, name, dns, hostId, identity, gh, traces, desk, online: true,
    port: () => parts?.service.gatewayPort ?? null,
    peer: () => peer,
    call: (type, body = {}) => desk.request(type, body),
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
    headers: () => ({ host: `${dns}:8443`, "tailscale-user-login": OWNER, origin: `https://${dns}:8443` }),
  };
  net.macs.set(dns, mac);
  return mac;
}

async function until(what, check, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function syncOn(mac) {
  const body = await mac.ok("peer.configure", cmd({ enabled: true }));
  assert.equal(body.sync.enabled, true);
  await until(`${mac.name} remote on`, async () => (await mac.ok("remote.status")).phase === "on");
  return body;
}

/** A peer ticket the way the dialer earns one, for raw tests of the gateway. */
async function peerTicket(member, joiner) {
  const origin = `https://${member.dns}:8443`;
  const challenge = await http(member.port(), "POST", "/api/peer/challenge", { headers: member.headers(), body: { host_id: joiner.hostId } });
  if (challenge.status !== 200) return { status: challenge.status, json: challenge.json };
  const signature = joiner.identity.key().sign(peerTicketMessage(origin, joiner.hostId, challenge.json.challenge));
  return http(member.port(), "POST", "/api/peer/ticket", { headers: member.headers(), body: { host_id: joiner.hostId, challenge: challenge.json.challenge, signature } });
}

/** A tailnet device that is not a Mac of the set posts a join claiming `hostId`, with its own key (R2 #2). */
async function forgeJoin(member, hostId, githubUserId = 42) {
  const origin = `https://${member.dns}:8443`;
  const key = fakeHostKey();
  const nonce = newNonce();
  return http(member.port(), "POST", "/api/peer/join", { headers: member.headers(), body: {
    host_id: hostId, label: "Forged", public_key_jwk: key.publicJwk(), github_user_id: githubUserId, nonce,
    signature: key.sign(peerJoinMessage(origin, hostId, githubUserId, nonce, key.thumbprint())),
  } });
}

const HOST_A = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001";
const HOST_B = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002";

test("M21-C4: sync off shows no peer surface; a first Mac makes its peer set; join, deny, approve, link, revoke, rejoin", opts, async (t) => {
  const net = tailnet();
  const a = await bootMac(t, net, { name: "macbook", hostId: HOST_A });
  const b = await bootMac(t, net, { name: "mini", hostId: HOST_B });

  // ---- Off: remote access on, sync off: no host fields, /api/peer/* answers 404. ----
  await a.ok("remote.configure", cmd({ enabled: true }));
  await until("A remote on", async () => (await a.ok("remote.status")).phase === "on");
  const offList = await a.ok("peer.list");
  assert.equal(offList.sync.enabled, false);
  assert.equal(offList.sync.available, true);
  assert.deepEqual(offList.candidates, [], "no discovery while sync is off");
  const offWellKnown = await http(a.port(), "GET", "/.well-known/kairos", { headers: a.headers() });
  assert.equal(offWellKnown.json.host, undefined, "no host fields while sync is off");
  assert.equal((await http(a.port(), "POST", "/api/peer/challenge", { headers: a.headers(), body: { host_id: HOST_B } })).status, 404);
  assert.equal((await http(a.port(), "POST", "/api/peer/join", { headers: a.headers(), body: {} })).status, 404);

  // ---- The first Mac turns sync on: it creates the peer set and is its own first member. ----
  const aOn = await syncOn(a);
  assert.match(aOn.sync.peer_set_id, /^[0-9a-f-]{36}$/);
  const aHost = (await http(a.port(), "GET", "/.well-known/kairos", { headers: a.headers() })).json.host;
  assert.deepEqual(aHost, { host_id: HOST_A, label: aHost.label, github_user_id: 42, sync_protocol: 1, peer_set_id: aOn.sync.peer_set_id });
  const aMembers = (await a.ok("peer.list")).members;
  assert.deepEqual(aMembers.map((m) => [m.host_id, m.self]), [[HOST_A, true]]);

  // B with sync off is not a candidate; with sync on (its own set) it is, and A is one for B.
  // B turns its switch on before it sees A, so it makes its own solo set S2 (M21: the first Mac in
  // a set creates it). It must still be offered A's set S1 and be able to join it.
  const bOn = await syncOn(b);
  const soloSet = bOn.sync.peer_set_id;
  assert.match(soloSet, /^[0-9a-f-]{36}$/);
  assert.notEqual(soloSet, aOn.sync.peer_set_id, "two Macs switched on apart make two sets");
  const bList = await until("B sees A", async () => {
    const list = await b.ok("peer.list", { refresh: true });
    return list.candidates.some((c) => c.host_id === HOST_A) ? list : null;
  });
  const candidate = bList.candidates.find((c) => c.host_id === HOST_A);
  assert.equal(candidate.same_account, true);
  assert.equal(candidate.member, false);
  assert.equal(candidate.peer_set_id, aOn.sync.peer_set_id);

  // ---- An unapproved host gets nothing beyond .well-known. ----
  const unapproved = await peerTicket(a, b);
  assert.equal(unapproved.status, 401);
  assert.equal(unapproved.json.error.code, "E_DEVICE_REVOKED");
  assert.equal((await http(a.port(), "POST", "/api/challenge", { headers: a.headers(), body: { device_id: HOST_B } })).status, 401, "the phone route does not know a Mac either");
  const forged = await wsConnect(a.port(), { ticket: "forged", headers: a.headers() });
  assert.equal(forged.refused, 401);

  // ---- A different GitHub account is refused, on the joining Mac and by the member. ----
  b.gh.user = { login: "someone-else", id: 99 };
  const other = await b.call("peer.join_request", cmd({ host_id: HOST_A }));
  assert.equal(other.ok, false);
  assert.equal(other.error.code, "E_REFUSED");
  assert.match(other.error.message, /different GitHub account/);
  const { peerJoinMessage, newNonce } = await import("../dist/remote/peer/crypto.js");
  const nonce = newNonce();
  const key = b.identity.key();
  const direct = await http(a.port(), "POST", "/api/peer/join", { headers: a.headers(), body: {
    host_id: HOST_B, label: "Mini", public_key_jwk: key.publicJwk(), github_user_id: 99, nonce,
    signature: key.sign(peerJoinMessage(`https://${a.dns}:8443`, HOST_B, 99, nonce, key.thumbprint())),
  } });
  assert.equal(direct.status, 403);
  assert.match(direct.json.error.message, /different GitHub account/);
  b.gh.user = { login: "fixture", id: 42 };
  await b.ok("peer.github");

  // ---- Join, then deny: both Macs show the same code; the attention item clears. ----
  const asked = await b.ok("peer.join_request", cmd({ host_id: HOST_A }));
  assert.equal(asked.join.state, "pending");
  assert.match(asked.join.code, /^[0-9]{6}$/);
  const incoming = (await a.ok("peer.list")).joins.find((j) => j.direction === "in" && j.state === "pending");
  assert.equal(incoming.code, asked.join.code, "both Macs show the same six-digit code");
  assert.equal(incoming.host_id, HOST_B);
  const attention = await a.ok("attention.list", { scope: "host", open: true, cursor: null, limit: 100 });
  const item = attention.records.find((r) => r.attention_id === incoming.attention_id || r.id === incoming.attention_id);
  assert.ok(item, `the attention item exists: ${JSON.stringify(attention).slice(0, 500)}`);
  assert.match(item.summary, /wants to sync your projects/);
  await a.ok("peer.join_deny", cmd({ join_id: incoming.join_id }));
  await until("B sees denied", async () => (await b.ok("peer.list")).joins.find((j) => j.join_id === asked.join.join_id)?.state === "denied");
  assert.equal((await peerTicket(a, b)).status, 401, "a denied host still gets nothing");

  // ---- Join again (naming the peer set, as the Devices screen does) and approve. ----
  const again = await b.ok("peer.join_request", cmd({ peer_set_id: aOn.sync.peer_set_id }));
  assert.equal(again.join.member_host_id, HOST_A);
  const aPending = await a.ok("peer.list");
  const pending = aPending.pending_joins.find((j) => j.join_id === again.join.join_id);
  assert.equal(pending.code, again.join.code);
  assert.match(pending.attention_id, /^[0-9a-f-]{36}$/, "L4 matches the attention item to its join");
  const mine = (await b.ok("peer.list")).my_join;
  assert.equal(mine.join_id, again.join.join_id);
  assert.equal(mine.state, "pending");
  // R2 #2: a forged join claiming B's host_id (public on .well-known) does not expire B's real one.
  const fakeJoin = await forgeJoin(a, HOST_B);
  assert.equal(fakeJoin.status, 200, JSON.stringify(fakeJoin.json));
  const ownForged = await forgeJoin(a, HOST_A);
  assert.notEqual(ownForged.status, 200, "a join claiming the member's own host_id is refused on arrival");
  assert.match(ownForged.json.error.message, /cannot join itself/);
  const stillPending = (await a.ok("peer.list")).pending_joins;
  assert.ok(stillPending.some((j) => j.join_id === again.join.join_id), "B's real join is still pending");
  assert.ok(stillPending.some((j) => j.join_id === fakeJoin.json.join_id), "the forged one is a separate request");
  const approvedPush = b.desk.waitEvent((e) => e.type === "peer.state" && e.body.my_join?.join_id === again.join.join_id && e.body.my_join.state === "approved", 15_000);
  const linkedPush = b.desk.waitEvent((e) => e.type === "peer.state" && e.body.member === true && e.body.connected.includes(HOST_A), 15_000);
  const approved = await a.ok("peer.join_approve", cmd({ join_id: pending.join_id }));
  assert.equal(approved.join.state, "approved");
  assert.equal(approved.member.host_id, HOST_B);
  await until("B adopted A's peer set", async () => (await b.ok("peer.list")).sync.peer_set_id === aOn.sync.peer_set_id);
  // B's kairosd polled A itself and pushed peer.state with its approved join, then its live link.
  const pushed = await approvedPush;
  assert.equal(pushed.body.peer_set_id, aOn.sync.peer_set_id);
  await linkedPush;
  assert.equal((await b.ok("peer.list")).my_join.state, "approved");

  // ---- Both Macs dial each other with role peer. ----
  await until("A linked to B", () => a.peer().links.peers().some((p) => p.hostId === HOST_B));
  await until("B linked to A", () => b.peer().links.peers().some((p) => p.hostId === HOST_A));
  // The forged join for B's host_id cannot be approved while B is linked with its current key
  // (approving would supersede B's working key, R2 #3).
  const forgedRefused = await a.call("peer.join_approve", cmd({ join_id: fakeJoin.json.join_id }));
  assert.equal(forgedRefused.ok, false);
  assert.match(forgedRefused.error.message, /connected with its current key/);
  await a.ok("peer.join_deny", cmd({ join_id: fakeJoin.json.join_id }));
  assert.equal(rowsOf(a.support, `SELECT count(*) n FROM peer_hosts WHERE host_id = '${HOST_B}' AND revoked_at IS NULL`)[0].n, 1, "B keeps one live key");
  const bList2 = await b.ok("peer.list");
  assert.deepEqual(bList2.members.map((m) => m.host_id).sort(), [HOST_A, HOST_B]);
  // B left its solo set S2 when it joined: no S2 row is left on either Mac, so nothing makes B look
  // like a member of another set, and a later join or sync is not blocked by it.
  assert.equal(bList2.sync.peer_set_id, aOn.sync.peer_set_id);
  assert.equal(bList2.members.find((m) => m.host_id === HOST_B).self, true);
  const aList2 = await a.ok("peer.list", { refresh: true });
  assert.deepEqual(aList2.members.map((m) => m.host_id).sort(), [HOST_A, HOST_B]);
  assert.equal(aList2.candidates.find((c) => c.host_id === HOST_B)?.peer_set_id, aOn.sync.peer_set_id, "B announces S1 on .well-known now");
  assert.equal((await b.peer().stateView()).peer_set_id, aOn.sync.peer_set_id);
  // Read B's kairos.db itself (the members view filters by set, so it would hide a leftover row).
  const bSets = rowsOf(b.support, "SELECT DISTINCT peer_set_id FROM peer_hosts").map((r) => r.peer_set_id);
  assert.deepEqual(bSets, [aOn.sync.peer_set_id], "B's solo set S2 rows are gone");
  assert.equal(bList2.members.find((m) => m.host_id === HOST_A).connected, true);
  // Only peer-callable rows: no peer.* administration, no task data, no phone rows.
  const link = b.peer().links.peers().find((p) => p.hostId === HOST_A);
  // L1's engine rows are peer-callable: a peer Mac's sync.hello and sync.pull reach A's engine
  // through the gateway (bodies from the KSP valid fixtures).
  const fixtureBody = (name) => JSON.parse(readFileSync(new URL(`../../../packages/ksp/schema/ksp/v1/fixtures/valid/${name}.json`, import.meta.url), "utf8")).body;
  const syncHello = await link.request("sync.hello", fixtureBody("sync.hello.request.1"));
  assert.equal(typeof syncHello, "object", "sync.hello answered over the peer link");
  const pulled = await link.request("sync.pull", fixtureBody("sync.pull.request.1"));
  assert.equal(typeof pulled, "object", "sync.pull answered over the peer link");
  // KAI-306: B's Settings reads and changes A's settings over the link; B's own stay as they were.
  const onA = (type, body) => b.ok("owner.request", { command_id: body.command_id ?? randomUUID(), host_id: HOST_A, type, body });
  assert.deepEqual(await onA("settings.get", {}), await a.ok("settings.get"), "the whole of A's settings");
  const own = await b.ok("settings.get");
  const changed = await onA("settings.update", cmd({ changes: { "sessions.idle_suspend_minutes": 30, "appearance.theme": "light" } }));
  assert.equal(changed.settings["sessions.idle_suspend_minutes"], 30);
  assert.deepEqual([(await a.ok("settings.get")).settings["appearance.theme"], await b.ok("settings.get")], ["light", own]);
  await assert.rejects(link.request("settings.device.get", { device_id: HOST_B }), (e) => e.code === "E_ROLE_FORBIDDEN", "a Mac's phones are its own");
  await assert.rejects(link.request("task.list", {}), (e) => e.code === "E_ROLE_FORBIDDEN");
  await assert.rejects(link.request("peer.list", {}), (e) => e.code === "E_ROLE_FORBIDDEN");
  await assert.rejects(link.request("remote.whoami", {}), (e) => e.code === "E_ROLE_FORBIDDEN");
  assert.ok(a.traces.some((e) => e.event === "ksp.connection.opened" && e.role === "peer" && e.host === HOST_B), "A served B's hello as role peer");
  // The binary channel: terminal.input is peer-callable (orchestrator one-path decision, KAI-193 L5,
  // 2026-12-11), so a peer's input frame passes the connection checks (M12 level operate, R2 #5) and
  // goes to the terminal layer's own lease and epoch rules; it no longer closes the link. A frame for
  // an unknown session is dropped there.
  assert.equal(typeof link.onBinary(() => {}), "function");
  const acked = new Promise((resolve) => { const off = link.onPush("terminal.input_ack", (body) => { off(); resolve(body); }); });
  link.input({ session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70f006", runtime_epoch: 1 }, 1, 1, "x");
  const ack = await Promise.race([acked, sleep(2_000).then(() => null)]);
  assert.equal(ack?.error, "E_SESSION_UNKNOWN", "the owner answers a peer's input with terminal.input_ack (peer-callable)");
  assert.equal(await Promise.race([link.closed.then(() => "closed"), sleep(1_000).then(() => "open")]), "open", "peer-callable terminal input keeps the link");
  assert.ok(b.peer().links.peers().includes(link), "B keeps the same link to A");

  // ---- Revocation from A closes B's sockets within 1 s, both ways. ----
  const inbound = await peerTicket(a, b);
  assert.equal(inbound.status, 200, "a member can earn a ticket");
  const raw = await wsConnect(a.port(), { ticket: inbound.json.ticket, headers: a.headers() });
  const hello = await raw.request("hello", { protocol: { major: 1, minor: 0 }, token: inbound.json.ticket, role: "peer", capabilities: [], client: { name: "raw", version: "1" } });
  assert.equal(hello.ok, true, JSON.stringify(hello));
  const started = Date.now();
  const revoked = await a.ok("peer.revoke", cmd({ host_id: HOST_B }));
  assert.ok(revoked.member.revoked_at);
  const code = await Promise.race([raw.closed, sleep(1_000).then(() => "still open")]);
  assert.equal(code, 4401, "the revoked host's socket closes with 4401");
  assert.ok(Date.now() - started < 1_000, `closed in ${Date.now() - started} ms`);
  await until("A dropped its link to B", () => !a.peer().links.peers().some((p) => p.hostId === HOST_B), 1_000);
  await until("B's link to A closed", () => !b.peer().links.peers().some((p) => p.hostId === HOST_A), 1_000);
  const afterRevoke = await peerTicket(a, b);
  assert.equal(afterRevoke.status, 401, "a revoked host gets nothing beyond .well-known");

  // ---- Rejoining needs a new key and a new approval. ----
  // B does not learn of its revocation (its link to A is gone); asking A again makes a new key once.
  const oldKey = b.identity.key().thumbprint();
  const rejoin = await b.ok("peer.join_request", cmd({ host_id: HOST_A }));
  assert.notEqual(b.identity.key().thumbprint(), oldKey, "a new host key");
  assert.equal(b.identity.store.items.size, 1, "L1's rotation replaced the stored key in place (same host_id)");
  assert.ok(b.traces.some((e) => e.event === "peer.join.rotating_key"));
  const rejoinIn = (await a.ok("peer.list")).joins.find((j) => j.join_id === rejoin.join.join_id);
  assert.equal(rejoinIn.code, rejoin.join.code);
  await a.ok("peer.join_approve", cmd({ join_id: rejoinIn.join_id }));
  await until("A linked to B again", () => a.peer().links.peers().some((p) => p.hostId === HOST_B));
  const final = (await a.ok("peer.list")).members.find((m) => m.host_id === HOST_B);
  assert.equal(final.revoked_at, null, "the new key's row is live; the old one stays revoked");

  // ---- R2 #3: B loses its key without being revoked (a new Keychain), and asks again. Approving the ----
  // new key supersedes the old live row: one live key per host_id, so B authenticates and links.
  await b.ok("peer.configure", cmd({ enabled: false }));
  await until("B's links closed for the key change", () => !b.peer().links.peers().some((p) => p.hostId === HOST_A), 2_000);
  const lostKey = b.identity.key().thumbprint();
  await b.identity.rotateKey();
  assert.notEqual(b.identity.key().thumbprint(), lostKey);
  await b.ok("peer.configure", cmd({ enabled: true }));
  const fresh = await b.ok("peer.join_request", cmd({ host_id: HOST_A }));
  const freshIn = (await a.ok("peer.list")).joins.find((j) => j.join_id === fresh.join.join_id);
  await a.ok("peer.join_approve", cmd({ join_id: freshIn.join_id }));
  const rowsB = rowsOf(a.support, `SELECT key_thumbprint, revoked_at, revoked_by FROM peer_hosts WHERE host_id = '${HOST_B}'`);
  assert.deepEqual(rowsB.filter((r) => r.revoked_at === null).map((r) => r.key_thumbprint), [b.identity.key().thumbprint()], "one live key for B: the new one");
  const superseded = rowsB.find((r) => r.key_thumbprint === lostKey);
  assert.ok(superseded.revoked_at !== null && superseded.revoked_by === HOST_A, "the lost key's row is superseded by A's approval");
  await until("A linked to B with its new key", () => a.peer().links.peers().some((p) => p.hostId === HOST_B));
  await until("B linked to A with its new key", () => b.peer().links.peers().some((p) => p.hostId === HOST_A));

  // R2 #2: a flood of join posts fills the join window, but a join's status polls have their own
  // window per join_id, so they are never answered 429 because of it.
  let throttled = 0;
  for (let i = 0; i < 25; i += 1) if ((await http(a.port(), "POST", "/api/peer/join", { headers: a.headers(), body: {} })).status === 429) throttled += 1;
  assert.ok(throttled > 0, "the join window still limits join posts");
  const poll = await http(a.port(), "POST", "/api/peer/join_status", { headers: a.headers(), body: { join_id: fresh.join.join_id, host_id: HOST_B, signature: "x" } });
  assert.notEqual(poll.status, 429, `a status poll is not starved by the join flood: ${JSON.stringify(poll.json)}`);

  // ---- keep_all_evidence: a patch of the switch, read in-process by L3. ----
  const seen = [];
  const off = a.peer().onSettings((v) => seen.push(v));
  assert.deepEqual(a.peer().syncSettings(), { enabled: true, keep_all_evidence: false, auto_update_peers: true });
  const kept = await a.ok("peer.configure", cmd({ keep_all_evidence: true }));
  assert.equal(kept.sync.keep_all_evidence, true);
  assert.equal(kept.sync.auto_update_peers, true);
  assert.equal(kept.sync.enabled, true);
  assert.deepEqual(seen, [{ enabled: true, keep_all_evidence: true, auto_update_peers: true }]);
  const manual = await a.ok("peer.configure", cmd({ auto_update_peers: false }));
  assert.equal(manual.sync.auto_update_peers, false);
  assert.deepEqual(seen.at(-1), { enabled: true, keep_all_evidence: true, auto_update_peers: false });
  off();

  // ---- Sync off on A: no host fields, no peer routes, B's links close. ----
  await a.ok("peer.configure", cmd({ enabled: false }));
  assert.equal((await http(a.port(), "GET", "/.well-known/kairos", { headers: a.headers() })).json.host, undefined);
  assert.equal((await peerTicket(a, b)).status, 404);
  await until("B's link to A closed after sync off", () => !b.peer().links.peers().some((p) => p.hostId === HOST_A), 2_000);
});

test("M21: GitHub signed out or missing shows sign-in guidance; sync cannot be turned on without it", opts, async (t) => {
  const net = tailnet();
  const a = await bootMac(t, net, { name: "solo", hostId: HOST_A });
  a.gh.user = null;
  const gh = await a.ok("peer.github");
  assert.equal(gh.github.state, "signed_out");
  assert.match(gh.github.guidance, /Sign in to GitHub/);
  const on = await a.call("peer.configure", cmd({ enabled: true }));
  assert.equal(on.ok, false);
  assert.equal(on.error.code, "E_GH_AUTH");
  assert.equal((await a.ok("peer.list")).sync.enabled, false);
});
