// KAI-193 lane L5 (M21 section 8): agents on another Mac.
//   - Lists: task.get, agent.get, session.list and attention.list add L1's peer_* mirror rows, each
//     tagged with its owner host; this host's rows keep their exact shape; without mirrors (sync
//     ships dark) every answer is byte-for-byte what it was.
//   - Never a live claim: a mirrored agent has no runtime or status, only the owner's last state.
//   - Scope: a phone paired for some projects sees mirrored rows only in those projects.
//   - Forwarding: actions on a mirrored record go to the owner over a fake PeerHandle (online),
//     fail at once with the reason (offline), and keep the owner's refusal code.
//   - Device box: another Mac is launchable only online, in the peer set, with the project installed.
// The mirror tables here are shaped as L1's brief says: the owner's columns plus host_id and
// L1's migration 0024 creates the peer_* mirrors and sync_peers; the fixtures write only their columns.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ksp } from "@kairos/ksp";
import { parseDevices } from "@kairos/remote";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";
import { socketPath } from "./helpers.mjs";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

const dist = (path) => import(new URL(`../dist/${path}`, import.meta.url).href);
const { HandlerRegistry, KspFailure } = await dist("ksp/handlers.js");
const { registerIdentity, storageIdentitySource, encodeCursor } = await dist("ksp/identity.js");
const { storageIdentity } = await dist("identity/index.js");
const { registerAttention, storageAttentionSource } = await dist("ksp/attention.js");
const { RemoteProjectScope, storageProjectResolver } = await dist("remote/scope.js");
const { REMOTE_STORE_MODULE } = await dist("remote/store.js");
const { servePeers, PEER_SERVED_TYPES, registerOwnerAgentUpdate } = await dist("peer-agents/forward.js");
const { PeerAgents, installPeerAgents, peerAwareResolver, installStateOf, PEER_AGENTS_QUERY_MODULE } = await dist("peer-agents/index.js");
const { sessionOrder } = await dist("peer-agents/view.js");
const { devicesView, peerReason, LaunchDevicesMonitor } = await dist("launch-devices.js");
const { startDaemon } = await dist("daemon.js");

const NOW = new Date("2026-12-11T22:00:00Z");
/** kairosd always passes the status snapshot, which is what makes task.get list its agents. */
const SNAPSHOT = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
const MACBOOK = "01a20000-0000-7000-8000-00000000aaaa";
const MINI = "01a20000-0000-7000-8000-00000000bbbb";
const ago = (minutes) => NOW.getTime() - minutes * 60_000;

let store;
let projectA;
let projectB;
let taskA;
let taskB;
let localAgent;
before(async () => {
  store = await openIdentityStore({ modules: [PEER_AGENTS_QUERY_MODULE, REMOTE_STORE_MODULE] });
  ({ project: projectA, task: taskA } = await seed(store, { name: "Kairos" }));
  ({ project: projectB, task: taskB } = await seed(store, { name: "Other" }));
  const s = await store.run("session.create", { task_id: taskA.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  localAgent = s.agent_id;
});
after(async () => store?.close());

/** A fake L2 link set: which hosts are connected, and what each answers. */
function fakeLinks() {
  const sent = [];
  const answers = new Map();
  const online = new Map();
  return {
    sent, answers, online,
    links: () => ({ peers: () => [...online.entries()].map(([hostId, label]) => ({
      hostId, label,
      async request(wireType, wireBody) {
        // Forwarded rows travel as themselves (peer-callable), except agent.update (owner.agent_update).
        const type = wireType === "owner.agent_update" ? "agent.update" : wireType;
        const body = wireBody;
        sent.push({ hostId, type, body, wire: wireType });
        const answer = answers.get(`${hostId} ${type}`) ?? answers.get(type);
        if (answer instanceof Error || (answer && answer.code)) throw answer;
        return typeof answer === "function" ? answer(body) : answer ?? { ok: true, from: hostId };
      },
    })) }),
  };
}

/** The registry kairosd builds, over real storage, with a fake session.list holding `local` sessions. */
function registry(peers, local = []) {
  const handlers = new HandlerRegistry();
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, SNAPSHOT), () => null);
  registerAttention(handlers, async () => storageAttentionSource(store.storage, STORAGE_CODES));
  handlers.register("session.list", (_r, body) => {
    const limit = body.limit ?? 500;
    const after = body.cursor ? Buffer.from(body.cursor, "base64url").toString("utf8").slice(3) : null;
    const rows = local.filter((s) => (body.task_id ? s.task_id === body.task_id : true)).filter((s) => after === null || sessionOrder(s) > after).sort((a, b) => (sessionOrder(a) < sessionOrder(b) ? -1 : 1));
    const page = rows.slice(0, limit).map(({ task_id: _t, ...view }) => view);
    return { sessions: page, next_cursor: rows.length > limit ? encodeCursor(sessionOrder(page.at(-1))) : null };
  });
  const calls = [];
  for (const type of ["agent.update", "agent.activity", "session.attach", "session.terminate", "schedule.add"]) handlers.register(type, (_r, body) => { calls.push({ type, body }); return { local: true }; });
  installPeerAgents(handlers, peers);
  const call = (type, body, role = "desktop", remote = null) => handlers.get(type).handler({ connectionId: 1, socket: null, role, capabilities: new Set(), binding: null, readonly: false, remote }, body);
  return { handlers, call, calls };
}
const failsWith = (expected, check = () => true) => (error) => error instanceof KspFailure && error.error.code === expected && check(error.error);

// ---- Without mirrors (migration 0024 not applied): nothing changes. ----

let baseline;
test("without peer_* tables every list answers exactly as before, and nothing is forwarded", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const peers = new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW });
  const plain = new HandlerRegistry();
  registerIdentity(plain, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, SNAPSHOT), () => null);
  registerAttention(plain, async () => storageAttentionSource(store.storage, STORAGE_CODES));
  const req = { connectionId: 1, socket: null, role: "desktop", capabilities: new Set(), binding: null, readonly: false };
  const { call, calls } = registry(peers);
  baseline = await plain.get("task.get").handler(req, { task_id: taskA.task_id });
  assert.deepEqual(await call("task.get", { task_id: taskA.task_id }), baseline);
  assert.deepEqual(await call("attention.list", { scope: "host", open: true, limit: 10 }), await plain.get("attention.list").handler(req, { scope: "host", open: true, limit: 10 }));
  await assert.rejects(call("agent.get", { agent_id: randomUUID() }), failsWith("E_NOT_FOUND"));
  await call("agent.update", { agent_id: localAgent, expected_revision: 0, title: "x" });
  assert.equal(calls.length, 1);
  assert.equal(fake.sent.length, 0);
});

// ---- Mirrors present. ----

const mirroredAgent = randomUUID();
const mirroredSession = randomUUID();
const otherProjectAgent = randomUUID();
const otherProjectSession = randomUUID();
const hostRecord = randomUUID();
const agentRecord = randomUUID();
const otherRecord = randomUUID();

test("setup: L1's 0024 mirrors hold a MacBook agent on task A, a Mac Mini agent on task B, and their attention", async () => {
  // The tables are migration 0024's own (peer_* plus sync_peers); only their columns are used.
  await store.sql("INSERT INTO sync_peers (host_id, label, hello_at, last_sync_at) VALUES (?, 'MacBook', ?, ?), (?, 'Mac Mini', ?, ?)", MACBOOK, ago(30), ago(4), MINI, ago(30), ago(4));
  const agent = (id, task, host, title) => store.sql(
    "INSERT INTO peer_agents (host_id, id, task_id, provider, title, description, stage, cli, model, effort, activity, activity_at, resolution, resolved_at, created_at, updated_at, revision) VALUES (?, ?, ?, 'claude', ?, NULL, 'running', 'claude', 'opus', 'high', 'writing tests', ?, NULL, NULL, ?, ?, 3)",
    host, id, task, title, ago(5), ago(60), ago(5));
  await agent(mirroredAgent, taskA.task_id, MACBOOK, "MacBook agent");
  await agent(otherProjectAgent, taskB.task_id, MINI, "Mini agent");
  const session = (id, task, agentId, host, state) => store.sql(
    "INSERT INTO peer_sessions (host_id, id, task_id, agent_id, workspace_id, runtime_id, epoch, state, terminating, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 2, ?, 0, ?, ?)",
    host, id, task, agentId, randomUUID(), randomUUID(), state, ago(60), ago(4));
  await session(mirroredSession, taskA.task_id, mirroredAgent, MACBOOK, "running");
  await session(otherProjectSession, taskB.task_id, otherProjectAgent, MINI, "running");
  const record = (id, scope, task, agentId, host, raisedMinutes) => store.sql(
    "INSERT INTO peer_attention (host_id, id, scope, agent_id, task_id, kind, summary, source, channel, raised_at, updated_at) VALUES (?, ?, ?, ?, ?, 'waiting_input', 'needs you', 'hook', 'hook', ?, ?)",
    host, id, scope, agentId, task, ago(raisedMinutes), ago(raisedMinutes));
  await record(hostRecord, "host", taskA.task_id, null, MACBOOK, 30);
  await record(agentRecord, "agent", taskA.task_id, mirroredAgent, MACBOOK, 20);
  await record(otherRecord, "host", taskB.task_id, null, MINI, 10);
});

test("task.get keeps this host's agents first and unchanged, then adds the MacBook's agent with its host tag and no live claim", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW }));
  const { task } = await call("task.get", { task_id: taskA.task_id });
  assert.deepEqual(task.agents.slice(0, baseline.task.agents.length), baseline.task.agents, "local rows keep their shape");
  const mirrored = task.agents.at(-1);
  assert.equal(mirrored.agent_id, mirroredAgent);
  assert.equal(mirrored.title, "MacBook agent");
  assert.equal(mirrored.runtime, null, `no attach key for another ${THIS_HOST}'s process`);
  assert.equal(mirrored.status, null, "no live status from a mirror");
  assert.deepEqual(mirrored.host, { host_id: MACBOOK, label: "MacBook", online: true, last_seen: new Date(ago(4)).toISOString(), state: "running", state_at: new Date(ago(4)).toISOString(), disabled_reason: null });
  assert.ok(task.attention.some((r) => r.attention_id === agentRecord && r.host.host_id === MACBOOK));
  assert.ok(!task.agents.some((a) => a.agent_id === otherProjectAgent), "only this task's agents");
});

test("an offline owner reads '<Mac> offline, last seen <time>' and its agent still shows the state it last sent", async () => {
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fakeLinks().links, now: () => NOW }));
  const { agent } = await call("agent.get", { agent_id: mirroredAgent });
  assert.equal(agent.host.online, false);
  assert.equal(agent.host.state, "running");
  assert.equal(agent.host.disabled_reason, "MacBook offline, last seen 21:56 UTC");
});

test("session.list merges mirrored sessions in its order across pages; a hook connection sees only its own", async () => {
  const local = [{ session_id: "01a2ffff-0000-7000-8000-000000000001", runtime_epoch: 1, task_id: taskA.task_id, cols: 80, rows: 24, state: "running", head_seq: 4, fidelity: "declared", lease_gen: null, exit: null, remediation: null }];
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fakeLinks().links, now: () => NOW }), local);
  const seen = [];
  let cursor = null;
  for (let i = 0; i < 5; i += 1) {
    const page = await call("session.list", { limit: 1, ...(cursor === null ? {} : { cursor }) });
    seen.push(...page.sessions);
    cursor = page.next_cursor;
    if (cursor === null) break;
  }
  const ids = seen.map((s) => s.session_id);
  assert.deepEqual(ids, [...ids].sort(), "one order across both sources");
  assert.deepEqual(new Set(ids), new Set([local[0].session_id, mirroredSession, otherProjectSession]));
  const ownRow = seen.find((s) => s.session_id === local[0].session_id);
  assert.equal(ownRow.host, undefined);
  const mirror = seen.find((s) => s.session_id === mirroredSession);
  assert.equal(mirror.fidelity, "none");
  assert.equal(mirror.host.label, "MacBook");
  const byTask = await call("session.list", { task_id: taskB.task_id });
  assert.deepEqual(byTask.sessions.map((s) => s.session_id), [otherProjectSession]);
  const hook = await call("session.list", {}, "hook");
  assert.ok(!hook.sessions.some((s) => s.host), `an agent's own token never lists other ${THIS_HOST_PLURAL}`);
});

test("attention.list adds open host records from other Macs in raised_at order across pages", async () => {
  await store.apply("attention.raise_fault", { reason: "host_unresponsive" });
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fakeLinks().links, now: () => NOW }));
  const all = [];
  let cursor = null;
  do {
    const page = await call("attention.list", { scope: "host", open: true, limit: 1, ...(cursor === null ? {} : { cursor }) });
    all.push(...page.records);
    cursor = page.next_cursor;
  } while (cursor !== null);
  const mirrored = all.filter((r) => r.host);
  assert.deepEqual(mirrored.map((r) => r.attention_id), [hostRecord, otherRecord], "agent-scoped mirrors stay on task.get");
  assert.ok(all.some((r) => !r.host && r.reason === "host_unresponsive"), "this host's record is still listed");
  const times = all.map((r) => Date.parse(r.raised_at));
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
});

test("a phone paired for project A sees project A's mirrored session and record, never project B's", async () => {
  const peers = new PeerAgents({ storage: () => store.storage, links: fakeLinks().links, now: () => NOW });
  const scope = new RemoteProjectScope(peerAwareResolver(storageProjectResolver(store.storage, () => null), peers));
  const grant = { device_id: "phone", label: "iPhone", access: "operate", project_scope: [projectA.project_id] };
  const { call } = registry(peers);
  const sessions = await scope.result(grant, "session.list", {}, await call("session.list", {}));
  assert.deepEqual(sessions.sessions.map((s) => s.session_id), [mirroredSession]);
  const records = await scope.result(grant, "attention.list", {}, await call("attention.list", { scope: "host", open: true, limit: 50 }));
  assert.ok(records.records.some((r) => r.attention_id === hostRecord));
  assert.ok(!records.records.some((r) => r.attention_id === otherRecord));
  assert.equal(await scope.request(grant, "agent.get", { agent_id: mirroredAgent }), null);
  assert.equal((await scope.request(grant, "agent.get", { agent_id: otherProjectAgent }))?.code, "E_NOT_FOUND");
});

// ---- Forwarding to the owner. ----

test("acting on a mirrored agent goes to its owner while it is online, and the owner's answer comes back", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  fake.answers.set("agent.update", (body) => ({ agent: { agent_id: body.agent_id, resolution: "completed" } }));
  const { call, calls } = registry(new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW }));
  const body = { command_id: randomUUID(), agent_id: mirroredAgent, expected_revision: 3, resolution: "completed" };
  assert.deepEqual(await call("agent.update", body), { agent: { agent_id: mirroredAgent, resolution: "completed" } });
  assert.deepEqual(fake.sent, [{ hostId: MACBOOK, type: "agent.update", body, wire: "owner.agent_update" }]);
  assert.equal(calls.length, 0, "this host's handler never ran");
  const message = { command_id: randomUUID(), schedule: { action: "resume", task_id: taskA.task_id, agent_id: mirroredAgent, title: "t", prompt: "p", fire_at: NOW.toISOString(), expires_at: NOW.toISOString() } };
  await call("schedule.add", message);
  await call("session.terminate", { session_id: mirroredSession, runtime_epoch: 2 });
  assert.deepEqual(fake.sent.slice(1).map((s) => s.type), ["schedule.add", "session.terminate"]);
  assert.deepEqual(fake.sent.slice(1).map((s) => s.wire), ["schedule.add", "session.terminate"]);
  await assert.rejects(call("agent.activity", { command_id: randomUUID(), agent_id: mirroredAgent, activity: "x" }), failsWith("E_ROLE_FORBIDDEN"), "only the agent sets its status line");
  assert.equal(fake.sent.length, 3);
});

test("the owner's refusal keeps its code; an offline owner fails at once with the reason", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  fake.answers.set("agent.update", ksp.kspError("E_REVISION_CONFLICT", "stale revision"));
  const peers = new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW });
  const { call } = registry(peers);
  await assert.rejects(call("agent.update", { agent_id: mirroredAgent, expected_revision: 1, title: "x" }), failsWith("E_REVISION_CONFLICT"));
  fake.answers.set("agent.update", new Error("socket closed"));
  await assert.rejects(call("agent.update", { agent_id: mirroredAgent, expected_revision: 1, title: "x" }), failsWith("E_OWNER_UNAVAILABLE", (e) => e.details.reason === "offline" && /Lost the connection to MacBook/.test(e.message)));
  fake.online.clear();
  await assert.rejects(call("agent.update", { agent_id: mirroredAgent, expected_revision: 1, title: "x" }),
    failsWith("E_OWNER_UNAVAILABLE", (e) => e.retryable === false && e.message === "MacBook offline, last seen 21:56 UTC" && e.details.host_id === MACBOOK && e.details.label === "MacBook"));
});

test("terminal attach to another Mac's session says why instead of opening a blank terminal; a peer's own request is never re-forwarded", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const { call, calls } = registry(new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW }));
  await assert.rejects(call("session.attach", { session_id: mirroredSession, runtime_epoch: 2, after_seq: null }), failsWith("E_OWNER_UNAVAILABLE", (e) => e.details.reason === "relay_unavailable"));
  await call("agent.update", { agent_id: mirroredAgent, expected_revision: 3, title: "x" }, "peer");
  assert.equal(calls.length, 1, "role peer runs here (and is refused or served by this host's own rules)");
  assert.equal(fake.sent.length, 0);
});

test("owner.request sends New Task's placed launch to the named Mac, and refuses other rows and offline hosts", async () => {
  const fake = fakeLinks();
  fake.online.set(MINI, "Mac Mini");
  fake.answers.set(`${MINI} session.create`, { session_id: randomUUID(), runtime_epoch: 1, placement: { task_id: taskA.task_id } });
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW }));
  const inner = { command_id: randomUUID(), placement: { project_id: projectA.project_id, prompt: "hi" } };
  const answer = await call("owner.request", { command_id: inner.command_id, host_id: MINI, type: "session.create", body: inner });
  assert.equal(answer.runtime_epoch, 1);
  assert.deepEqual(fake.sent, [{ hostId: MINI, type: "session.create", body: inner, wire: "session.create" }]);
  await assert.rejects(call("owner.request", { command_id: randomUUID(), host_id: MINI, type: "device.revoke", body: {} }), failsWith("E_INVALID_ARGUMENT"));
  // KAI-306: that Mac's Settings travel the same way, and away they answer with the same reason.
  fake.answers.set(`${MINI} settings.get`, { settings: { "capture.enabled": true }, malformed: false });
  assert.deepEqual(await call("owner.request", { command_id: randomUUID(), host_id: MINI, type: "settings.get", body: {} }), { settings: { "capture.enabled": true }, malformed: false });
  const change = { command_id: randomUUID(), changes: { "capture.enabled": false } };
  await call("owner.request", { command_id: change.command_id, host_id: MINI, type: "settings.update", body: change });
  assert.deepEqual(fake.sent.at(-1), { hostId: MINI, type: "settings.update", body: change, wire: "settings.update" });
  await assert.rejects(call("owner.request", { command_id: randomUUID(), host_id: MACBOOK, type: "settings.get", body: {} }), failsWith("E_OWNER_UNAVAILABLE", (e) => /MacBook offline/.test(e.message)));
  await assert.rejects(call("owner.request", { command_id: randomUUID(), host_id: MACBOOK, type: "session.create", body: inner }), failsWith("E_OWNER_UNAVAILABLE", (e) => /MacBook offline/.test(e.message)));
  await assert.rejects(call("owner.request", { command_id: randomUUID(), host_id: MINI, type: "session.create", body: inner }, "peer"), failsWith("E_ROLE_FORBIDDEN"));
});

// ---- New Task's Device box. ----

const STATUS = readFileSync(new URL("../../../packages/remote/test/fixtures/status-peers.json", import.meta.url), "utf8");
const tailnet = () => ({ state: "running", note: null, tailnet: parseDevices(STATUS) });
const mini = (patch = {}) => ({ host_id: MINI, label: "owner’s Mac mini", dns_name: "mac-mini.example-tailnet.ts.net", online: true, install: "installed", ...patch });

test("installStateOf reads a peer's sync.status and never guesses installed", () => {
  const p = projectA?.project_id ?? "p";
  assert.equal(installStateOf({ projects: [{ project_id: p, state: "up_to_date" }] }, p), "installed");
  assert.equal(installStateOf({ projects: [{ project_id: p, state: "data_only" }] }, p), "data_only");
  assert.equal(installStateOf({ projects: [{ project_id: p, installed: false }] }, p), "not_installed");
  assert.equal(installStateOf({ projects: [] }, p), "not_installed");
  assert.equal(installStateOf({ subscribed_projects: [p] }, p), "installed");
  assert.equal(installStateOf({ something: true }, p), "unknown");
  assert.equal(installStateOf(null, p), "unknown");
  // KAI-193 L6: L1's sync.status as built: per-project cells per host, and this host's subscriptions.
  const peer = "01a2bbbb-0000-7000-8000-00000000000b";
  const other = "01a2cccc-0000-7000-8000-00000000000c";
  const built = (state, subscriptions = []) => ({ host_id: peer, host: { host_id: peer, subscriptions }, projects: [{ project_id: p, cells: [{ host_id: peer, state }, { host_id: other, state: "up_to_date" }] }] });
  assert.equal(installStateOf(built("up_to_date"), p), "installed");
  assert.equal(installStateOf(built("syncing"), p), "installed");
  assert.equal(installStateOf(built("offline"), p), "installed", "the peer answering keeps the project; offline is about another host");
  assert.equal(installStateOf(built("data_only"), p), "data_only");
  assert.equal(installStateOf(built("not_here", [p]), p), "not_installed", "the peer's own cell wins");
  assert.equal(installStateOf({ host_id: peer, host: { host_id: peer, subscriptions: [p] }, projects: [] }, p), "installed");
  assert.equal(installStateOf({ host_id: peer, host: { host_id: peer, subscriptions: [] }, projects: [] }, p), "not_installed");
});

test("Device box: a peer is selectable only online, connected, with the project installed; otherwise it says why", () => {
  const project = { projectId: "01a2aaaa-0000-7000-8000-000000000001", projectName: "Kairos" };
  const rowFor = (target) => devicesView(tailnet(), "mac", NOW, { targets: target === null ? [] : [target], ...project }).devices.find((d) => d.name === "owner’s Mac mini");
  assert.deepEqual([rowFor(mini()).launchable, rowFor(mini()).reason, rowFor(mini()).host_id], [true, null, MINI]);
  assert.equal(rowFor(mini({ install: "not_installed" })).reason, "Kairos project isn't on owner’s Mac mini: Add it in Settings › Devices");
  assert.match(rowFor(mini({ install: "data_only" })).reason, /no repository clone on owner’s Mac mini/);
  assert.equal(rowFor(mini({ online: false })).reason, "Kairos on owner’s Mac mini is not connected");
  assert.equal(rowFor(mini({ dns_name: null, label: "Studio" })).launchable, false, "an unmatched peer is not this device");
  assert.equal(rowFor(null).reason, `Not syncing with this ${THIS_HOST}: set it up in Settings › Devices`);
  assert.equal(peerReason(mini(), false, { id: project.projectId, name: "Kairos" }), "Offline");
  assert.equal(peerReason(mini(), true, { id: null, name: null }), "Choose a project to launch on owner’s Mac mini");
  const linux = devicesView(tailnet(), "mac", NOW, { targets: [mini()], ...project }).devices.find((d) => d.name === "linux-tower");
  assert.deepEqual([linux.launchable, linux.reason, linux.host_id], [false, "Offline", undefined]);
});

test("PeerAgents.targets asks each connected peer's sync.status for the project", async () => {
  const fake = fakeLinks();
  fake.online.set(MINI, "Mac Mini");
  fake.answers.set(`${MINI} sync.status`, { projects: [{ project_id: projectA.project_id, state: "up_to_date" }] });
  const peers = new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW });
  const { targets, projectName } = await peers.targets(projectA.project_id);
  assert.equal(projectName, "Kairos");
  assert.deepEqual(targets.map((t) => [t.host_id, t.online, t.install]).sort(), [[MACBOOK, false, "unknown"], [MINI, true, "installed"]]);
  assert.equal((await peers.targets(projectB.project_id)).targets.find((t) => t.host_id === MINI).install, "not_installed");
});

test("launch.devices and owner.request round-trip through a strict kairosd with schema-valid bodies", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const fake = fakeLinks();
  fake.online.set(MINI, "owner’s Mac mini");
  fake.answers.set("sync.status", { projects: [] });
  fake.answers.set("task.get", { task: { task_id: randomUUID() } });
  const monitor = new LaunchDevicesMonitor({ read: async () => tailnet() }, () => NOW.getTime(), () => "mac");
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testLaunchDevices: monitor, peerLinks: fake.links });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const response = await c.request("launch.devices", { project_id: "01a2aaaa-0000-7000-8000-000000000001" });
  assert.equal(response.ok, true, JSON.stringify(response.error));
  const row = response.body.devices.find((d) => d.name === "owner’s Mac mini");
  assert.deepEqual([row.launchable, row.host_id, row.reason], [false, MINI, "This project isn't on owner’s Mac mini: Add it in Settings › Devices"]);
  const forwarded = await c.request("owner.request", { command_id: "01a2aaaa-0000-7000-8000-0000000000c1", host_id: MINI, type: "task.get", body: { task_id: randomUUID() } });
  assert.equal(forwarded.ok, true, JSON.stringify(forwarded.error));
  assert.ok(fake.sent.some((s) => s.type === "task.get" && s.hostId === MINI));
});

test("owner side: a peer's request to a peer-callable row runs as a remote device at operate level; the list matches messages.json", async () => {
  const rows = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/messages.json", import.meta.url), "utf8")).messages;
  const marked = new Set(rows.filter((r) => r.peer === true && r.kind === "req" && !r.type.startsWith("owner.") && !r.type.startsWith("sync.") && !r.type.startsWith("peer.")).map((r) => r.type));
  assert.deepEqual([...marked].sort(), [...PEER_SERVED_TYPES].sort(), "every request row marked peer is served, and only those");
  // sync.* and owner.* rows are peer-only (remote_access null); every other peer row keeps M12's level.
  for (const r of rows.filter((r) => r.peer === true && !/^(owner|sync)\./.test(r.type))) assert.notEqual(r.remote_access, null, `${r.type}: a peer row keeps M12's level`);
  const handlers = new HandlerRegistry();
  const seen = [];
  for (const type of ["task.get", "agent.update"]) handlers.register(type, (request) => { seen.push({ type, role: request.role, remote: request.remote }); return { ran: type }; });
  servePeers(handlers);
  const ctx = (role) => ({ connectionId: 1, socket: null, role, capabilities: new Set(), binding: null, readonly: false, remote: null });
  await handlers.get("task.get").handler(ctx("peer"), { task_id: randomUUID() });
  await handlers.get("task.get").handler(ctx("desktop"), { task_id: randomUUID() });
  await handlers.get("agent.update").handler(ctx("peer"), {});
  assert.deepEqual(seen.map((s) => [s.type, s.role, s.remote?.access ?? null, s.remote?.project_scope ?? null]), [
    ["task.get", "remote", "operate", "all"], ["task.get", "desktop", null, null], ["agent.update", "peer", null, null],
  ], "agent.update is not peer-callable; it keeps role peer, which its handler refuses");
});

test("owner side: owner.agent_update runs agent.update here for a peer only, with agent.update's schema", async () => {
  const handlers = new HandlerRegistry();
  const seen = [];
  handlers.register("agent.update", (request, body) => { seen.push({ role: request.role, remote: request.remote, body }); return { agent: { agent_id: body.agent_id } }; });
  registerOwnerAgentUpdate(handlers);
  const call = (body, role = "peer") => handlers.get("owner.agent_update").handler({ connectionId: 1, socket: null, role, capabilities: new Set(), binding: null, readonly: false }, body);
  const body = { command_id: "01a26737-0000-7000-8000-0000000000b1", agent_id: randomUUID(), expected_revision: 3, title: "Renamed on the MacBook" };
  assert.deepEqual(await call(body), { agent: { agent_id: body.agent_id } });
  assert.deepEqual(seen, [{ role: "desktop", remote: null, body }], "runs as the desktop would, so the revision check is agent.update's own");
  await assert.rejects(call({ ...body, expected_revision: undefined }), failsWith("E_SCHEMA"));
  await assert.rejects(call(body, "remote"), failsWith("E_ROLE_FORBIDDEN"), "a phone never reaches it");
  await assert.rejects(call(body, "desktop"), failsWith("E_ROLE_FORBIDDEN"));
  assert.equal(seen.length, 1);
});

test("R2 #5: the server holds a peer Mac's request, input and event to M12's row level before dispatch", async () => {
  const { peerRefusal, PEER_ACCESS } = await dist("ksp/server.js");
  assert.equal(PEER_ACCESS, "operate");
  const registry = ksp.kspRegistry();
  const rows = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/messages.json", import.meta.url), "utf8")).messages;
  for (const r of rows) {
    const row = registry.lookup(r.type, r.variant === null ? undefined : { [r.variant.field]: r.variant.value });
    if (r.peer === true) assert.equal(peerRefusal(row), null, `${r.type} serves a peer`);
    else assert.equal(peerRefusal(row)?.code, "E_ROLE_FORBIDDEN", `${r.type} is refused to a peer`);
  }
  const agentUpdate = registry.lookup("agent.update", {});
  assert.equal(peerRefusal(agentUpdate).code, "E_ROLE_FORBIDDEN", "agent.update goes only as owner.agent_update");
  // A peer-callable row whose remote_access the peer's level does not reach is refused with M12's error.
  const terminate = registry.lookup("session.terminate", {});
  const refused = peerRefusal(terminate, "respond");
  assert.equal(refused.code, "E_ACCESS_LEVEL");
  assert.deepEqual(refused.details, { needed: "operate", access: "respond" });
  assert.equal(peerRefusal({ ...terminate, remote_access: null }).code, "E_ROLE_FORBIDDEN", "a phone-forbidden row stays forbidden to a peer");
  assert.equal(peerRefusal(registry.lookup("owner.agent_update", {})), null, "owner.* is peer-only");
});

test("a mirrored agent carries its owner's revision (L1 0027), so a rename or resolve passes the owner's check", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const { call } = registry(new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW }));
  const got = await call("agent.get", { agent_id: mirroredAgent });
  assert.equal(got.agent.revision, 3);
  assert.equal(got.agent.host.host_id, MACBOOK);
});

test("with the terminal relay wired, a live mirrored agent of an online owner reports its runtime key; offline it does not", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const peers = new PeerAgents({ storage: () => store.storage, links: fake.links, now: () => NOW });
  peers.relay.use({ binary: () => true, event: () => {} });
  const { call } = registry(peers);
  const live = (await call("agent.get", { agent_id: mirroredAgent })).agent;
  assert.deepEqual(live.runtime, { session_id: mirroredSession, runtime_epoch: 2 }, "the pane attaches through this kairosd");
  assert.equal(live.status, null, "still no live status claim from a mirror");
  fake.online.clear();
  assert.equal((await call("agent.get", { agent_id: mirroredAgent })).agent.runtime, null, "offline: the owner's last state, no terminal");
});

// ---- One mirrored row never breaks a list (KAI-193, found by L3: a mirrored `created` session). ----

const REGISTRY = ksp.kspRegistry();
const wireOk = (type, body) => assert.equal(REGISTRY.validateBody(type, "response", body), null, `${type} passes the wire schema strict kairosd sends with`);
const quietPeers = (trace = () => {}, links = fakeLinks().links) => new PeerAgents({ storage: () => store.storage, links, now: () => NOW, trace });
const addSession = (over = {}) => {
  const row = { id: randomUUID(), task_id: taskA.task_id, agent_id: mirroredAgent, epoch: 1, state: "running", terminating: 0, ended: null, updated_at: ago(90), ...over };
  return store.sql(
    "INSERT INTO peer_sessions (host_id, id, task_id, agent_id, workspace_id, runtime_id, epoch, state, terminating, ended, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    MACBOOK, row.id, row.task_id, row.agent_id, randomUUID(), randomUUID(), row.epoch, row.state, row.terminating, row.ended, ago(95), row.updated_at).then(() => row.id);
};
const dropSessions = async (ids) => { for (const id of ids) await store.sql("DELETE FROM peer_sessions WHERE id = ?", id); };

test("session.list shows every runtime state another Mac can store as a wire state, and never claims an ambiguous one is live", async () => {
  const cases = [
    [{ state: "created" }, "starting"],
    [{ state: "starting" }, "starting"],
    [{ state: "running" }, "running"],
    [{ state: "waiting_input" }, "running"],
    [{ state: "waiting_approval" }, "running"],
    [{ state: "blocked" }, "running"],
    [{ state: "waiting_input", terminating: 1 }, "terminating"],
    // The mirror has no exit record, so a completed or failed session may have exited: not claimed live.
    [{ state: "completed" }, "exited"],
    [{ state: "failed" }, "exited"],
    [{ state: "cancelled" }, "exited"],
    [{ state: "sleeping" }, "exited"],
    [{ state: "failed", ended: "launch_failed" }, "failed"],
    [{ state: "sleeping", ended: "runtime_lost" }, "orphaned"],
    [{ state: "sleeping", ended: "epoch_mismatch" }, "orphaned"],
    [{ state: "a_state_from_a_newer_kairos" }, "exited"],
  ];
  const ids = [];
  for (const [row] of cases) ids.push(await addSession(row));
  try {
    const { call } = registry(quietPeers());
    const answer = await call("session.list", {});
    wireOk("session.list", answer);
    const byId = new Map(answer.sessions.map((s) => [s.session_id, s]));
    assert.deepEqual(ids.map((id) => byId.get(id)?.state), cases.map(([, state]) => state));
    assert.equal(byId.get(ids[0]).host.state, "created", "the host tag keeps the owner's own word");
    const starting = await call("session.list", { states: ["starting"] });
    assert.deepEqual(new Set(starting.sessions.map((s) => s.session_id)), new Set(ids.slice(0, 2)), "a states filter selects by the state the list shows");
  } finally {
    await dropSessions(ids);
  }
});

test("a mirrored session the wire schema refuses is left out and traced; the rest of the list, and paging past it, still work", async () => {
  const traces = [];
  const ids = [await addSession({ epoch: -1 }), await addSession({ task_id: null })];
  try {
    const { call } = registry(quietPeers((event, detail) => traces.push({ event, ...detail })));
    const answer = await call("session.list", {});
    wireOk("session.list", answer);
    const listed = answer.sessions.map((s) => s.session_id);
    assert.ok(listed.includes(mirroredSession) && listed.includes(otherProjectSession), "the good rows stay");
    assert.ok(!ids.some((id) => listed.includes(id)));
    assert.deepEqual(new Set(traces.filter((t) => t.event === "peer_agents.row_refused").map((t) => t.id)), new Set(ids));
    const paged = [];
    let cursor = null;
    do {
      const page = await call("session.list", { limit: 1, ...(cursor === null ? {} : { cursor }) });
      paged.push(...page.sessions.map((s) => s.session_id));
      cursor = page.next_cursor;
    } while (cursor !== null);
    assert.deepEqual(paged, listed);
  } finally {
    await dropSessions(ids);
  }
});

test("a bad mirrored agent or attention row leaves task.get and attention.list with every good row", async () => {
  const badAgent = randomUUID();
  const oddTime = randomUUID();
  const noPlace = randomUUID();
  await store.sql(
    "INSERT INTO peer_agents (host_id, id, task_id, provider, title, created_at, updated_at, revision) VALUES (?, ?, ?, 'claude', 'bad', ?, ?, -1)",
    MACBOOK, badAgent, taskA.task_id, ago(60), ago(60));
  // Times past what a Date holds: one only in updated_at, one in raised_at, the list's order key.
  const record = (id, raised, updated) => store.sql(
    "INSERT INTO peer_attention (host_id, id, scope, agent_id, task_id, kind, summary, source, channel, raised_at, updated_at) VALUES (?, ?, 'host', NULL, ?, 'waiting_input', 'x', 'hook', 'hook', ?, ?)",
    MACBOOK, id, taskA.task_id, raised, updated);
  await record(oddTime, ago(80), 9_000_000_000_000_000);
  await record(noPlace, 9_000_000_000_000_000, ago(80));
  try {
    const traces = [];
    const { call } = registry(quietPeers((event, detail) => traces.push({ event, ...detail })));
    const got = await call("task.get", { task_id: taskA.task_id });
    wireOk("task.get", got);
    assert.ok(got.task.agents.some((a) => a.agent_id === mirroredAgent));
    assert.ok(!got.task.agents.some((a) => a.agent_id === badAgent));
    assert.ok(got.task.attention.some((r) => r.attention_id === agentRecord));
    assert.ok(traces.some((t) => t.event === "peer_agents.row_refused" && t.id === badAgent));
    await assert.rejects(call("agent.get", { agent_id: badAgent }), failsWith("E_NOT_FOUND"));
    const records = [];
    let cursor = null;
    do {
      const page = await call("attention.list", { scope: "host", open: true, limit: 1, ...(cursor === null ? {} : { cursor }) });
      records.push(...page.records);
      cursor = page.next_cursor;
    } while (cursor !== null);
    const ids = records.map((r) => r.attention_id);
    assert.ok(ids.includes(hostRecord) && ids.includes(otherRecord) && !ids.includes(noPlace));
    assert.equal(records.find((r) => r.attention_id === oddTime).updated_at, null);
  } finally {
    await store.sql("DELETE FROM peer_agents WHERE id = ?", badAgent);
    for (const id of [oddTime, noPlace]) await store.sql("DELETE FROM peer_attention WHERE id = ?", id);
  }
});

test("an agent waiting for input on an online Mac keeps its terminal: every live state reports the runtime key", async () => {
  const fake = fakeLinks();
  fake.online.set(MACBOOK, "MacBook");
  const peers = quietPeers(undefined, fake.links);
  peers.relay.use({ binary: () => true, event: () => {} });
  const { call } = registry(peers);
  const runtimeIn = async (state) => {
    await store.sql("UPDATE peer_sessions SET state = ? WHERE id = ?", state, mirroredSession);
    const answer = await call("agent.get", { agent_id: mirroredAgent });
    wireOk("agent.get", answer);
    return answer.agent.runtime;
  };
  try {
    for (const state of ["starting", "running", "waiting_input", "waiting_approval", "blocked"]) {
      assert.deepEqual(await runtimeIn(state), { session_id: mirroredSession, runtime_epoch: 2 }, state);
    }
    // Not spawned yet, or ended: nothing to attach to.
    for (const state of ["created", "cancelled", "sleeping"]) assert.equal(await runtimeIn(state), null, state);
  } finally {
    await store.sql("UPDATE peer_sessions SET state = 'running' WHERE id = ?", mirroredSession);
  }
});
