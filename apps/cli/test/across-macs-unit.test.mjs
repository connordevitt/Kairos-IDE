// KAI-193 lane L6 (M21 section 8): the CLI across the user's Macs, piece by piece. Rendering of the
// owner tag, `--host` resolution and its usage errors, E_OWNER_UNAVAILABLE in words with exit 1,
// argument checks for `session create --host`, the launch refusal from launch.devices, the receipt
// check through owner.request, per-Mac activity for `peer list`, the approvals note, and an attach
// whose other Mac drops its link. The end-to-end run with two linked kairosd is across-macs.test.mjs.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import {
  EXIT, USAGE, UsageError, KspRequestError, activityLine, agentHostLine, countActivity, describeError, elsewhereLines, exitFor, explainError, hostOf, hostText,
  launchRefusal, mirroredSessionRow, onHost, ownerResult, peerListLines, pickHost, run, seenText,
} from "@kairos/cli";
import { HandlerRegistry, KspFailure, KspServer } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

const NOW = Date.parse("2026-12-17T14:30:00Z");
const MINI = "01a28600-0000-7000-8000-00000000bbbb";
const BOOK = "01a28600-0000-7000-8000-00000000aaaa";
const online = { host_id: MINI, label: "Mac Mini", online: true, last_seen: "2026-12-17T14:29:00.000Z", state: "running", state_at: "2026-12-17T14:05:00.000Z", disabled_reason: null };
const offline = { ...online, online: false, last_seen: "2026-12-17T14:02:00.000Z", disabled_reason: "Mac Mini offline, last seen 14:02 UTC" };
const members = [
  { host_id: BOOK, label: "MacBook", self: true, revoked_at: null, online: true, connected: false },
  { host_id: MINI, label: "Mac Mini", self: false, revoked_at: null, online: true, connected: true },
];

test("the owner tag: absent on this Mac's rows; 'on Mac Mini' online; kairosd's reason offline", () => {
  assert.equal(hostOf({ session_id: "s" }), null, "a local row has no host");
  assert.deepEqual(hostOf({ host: online }), online);
  assert.equal(hostText(online, NOW), "on Mac Mini");
  assert.equal(hostText(offline, NOW), "Mac Mini offline, last seen 14:02 UTC");
  assert.equal(hostText({ ...offline, disabled_reason: null }, NOW), "Mac Mini offline, last seen 14:02 UTC", "computed when kairosd sent no reason");
  assert.equal(seenText("2026-12-10T09:07:00Z", NOW), "2026-12-10 09:07 UTC");
  assert.equal(seenText(null, NOW), "never");
  assert.equal(agentHostLine(online, NOW), "host        on Mac Mini");
  assert.equal(agentHostLine(offline, NOW), "host        Mac Mini offline, last seen 14:02 UTC (actions on it are refused until it is back)");
});

test("session list: a mirrored row shows no size, the owner's last report, and the reason while offline", () => {
  const row = { session_id: "01a28600-0000-7000-8000-000000000001", runtime_epoch: 2, cols: 80, rows: 24, state: "running" };
  assert.equal(mirroredSessionRow(row, online, NOW), "01a28600-0000-7000-8000-000000000001      2  -        on Mac Mini: running (Mac Mini's last report, 14:05 UTC)");
  assert.equal(mirroredSessionRow(row, offline, NOW).split("\n")[1], "    Mac Mini offline, last seen 14:02 UTC; actions on it are refused until it is back");
});

test("--host: this, this Mac's id, a host_id, or a label in any case; unknown and ambiguous names are usage errors listing the Macs", () => {
  assert.deepEqual(pickHost("this", members, "MacBook"), { self: true, host_id: BOOK, label: "MacBook" });
  assert.equal(pickHost(BOOK, members, "MacBook").self, true);
  assert.deepEqual(pickHost(MINI, members, "MacBook"), { self: false, host_id: MINI, label: "Mac Mini", connected: true });
  assert.equal(pickHost("mac mini", members, "MacBook").host_id, MINI);
  assert.equal(pickHost("MacBook", members, "MacBook").self, true);
  assert.throws(() => pickHost("Studio", members, "MacBook"), (e) => e instanceof UsageError && e.message.includes(`names none of your ${THIS_HOST_PLURAL}`) && e.message.includes(MINI) && e.message.includes("this  MacBook"));
  assert.throws(() => pickHost("Studio", [], "MacBook"), new RegExp(`syncs with no other ${THIS_HOST}`));
  const twins = [...members, { host_id: "01a28600-0000-7000-8000-00000000cccc", label: "mac mini", self: false, revoked_at: null, online: false, connected: false }];
  assert.throws(() => pickHost("Mac Mini", twins, "MacBook"), (e) => e.message.includes(`2 of your ${THIS_HOST_PLURAL} are named`) && e.message.includes("(not connected)"));
  assert.equal(pickHost("this", [], "This Mac").self, true, "this works without sync");
  const mine = { session_id: "a" };
  const theirs = { session_id: "b", host: online };
  assert.deepEqual([onHost(mine, pickHost("this", members, "")), onHost(theirs, pickHost("this", members, ""))], [true, false]);
  assert.deepEqual([onHost(mine, pickHost(MINI, members, "")), onHost(theirs, pickHost(MINI, members, ""))], [false, true]);
});

test("E_OWNER_UNAVAILABLE reads as words with the code last, exits 1, and is never retried", () => {
  const off = { code: "E_OWNER_UNAVAILABLE", message: "Mac Mini offline, last seen 14:02 UTC", retryable: false, details: { reason: "offline", host_id: MINI, label: "Mac Mini" } };
  assert.match(describeError(off), /^E_OWNER_UNAVAILABLE · not retryable · Mac Mini offline/, "describeError keeps its code-first line");
  assert.equal(explainError(off), `Mac Mini offline, last seen 14:02 UTC; that ${THIS_HOST} runs it. Try again once Mac Mini is online (kairos peer list shows it) (E_OWNER_UNAVAILABLE)`);
  const lost = { ...off, message: "Lost the connection to Mac Mini while it answered" };
  assert.match(explainError(lost), /it may have run there, so check with kairos agent get or kairos session list before you try again/);
  const relay = { ...off, message: "This agent runs on Mac Mini; open its terminal on Mac Mini until this Mac can relay it", details: { reason: "relay_unavailable", host_id: MINI, label: "Mac Mini" } };
  assert.equal(explainError(relay), `${relay.message} (E_OWNER_UNAVAILABLE)`);
  assert.equal(explainError({ code: "E_NOT_FOUND", message: "x", retryable: false }), "E_NOT_FOUND · not retryable · x");
  assert.equal(exitFor({ status: "refused", response: { ok: false, error: off } }), EXIT.failed);
  assert.equal(exitFor({ status: "refused", response: { ok: false, error: { code: "E_NOT_FOUND", message: "x", retryable: false } } }), EXIT.refused, "other refusals keep exit 3");
});

test("usage: the help explains the CLI across Macs, and session create --host refuses what cannot run on another Mac before connecting", async () => {
  assert.match(USAGE, new RegExp(String.raw`Across your ${THIS_HOST_PLURAL} \(M21\): the CLI always talks to this ${THIS_HOST}'s kairosd`));
  assert.match(USAGE, /session list .*--host <host_id\|label\|this>/s);
  assert.match(USAGE, new RegExp(String.raw`--host <host_id\|label> launches on another of your ${THIS_HOST_PLURAL}`));
  const support = join(tmpdir(), `kairos-l6-nothing-${randomUUID()}`); // never created: a usage error must not connect
  const cli = async (args) => {
    let err = "";
    const code = await run([...args, "--support", support], { io: { out: () => {}, err: (s) => { err += s; } } });
    return { code, err };
  };
  const cases = [
    [["session", "create", "--provider", "claude", "--prompt", "hi", "--host", MINI], /--host needs --task/],
    [["session", "create", "--task", "KAI-1", "--agent", BOOK, "--host", MINI, "--", "/bin/zsh"], /--host needs --provider/],
    [["session", "create", "--task", "KAI-1", "--provider", "claude", "--node", "gpu", "--host", MINI], /--host and --node contradict/],
    [["session", "create", "--task", "KAI-1", "--provider", "claude", "--host", " "], /--host takes a host_id/],
    [["session", "list", "--host", ""], /--host takes a host_id/],
  ];
  for (const [args, message] of cases) {
    const r = await cli(args);
    assert.equal(r.code, EXIT.usage, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
});

/** A Connection stand-in answering from a table; a function answer may throw. */
const conn = (answers) => ({ call: async (type, body) => { const a = answers[type]; if (a === undefined) throw new KspRequestError(type, { code: "E_UNKNOWN_TYPE", message: type, retryable: false }); return typeof a === "function" ? a(body) : a; } });

test("launch refusal: launch.devices' own reason for the Mac, or null when it can launch; never a guess", async () => {
  const host = { host_id: MINI, label: "Mac Mini", connected: true };
  const devices = (row, tailscale = { state: "running", note: null }) => ({ "launch.devices": (body) => { assert.equal(body.project_id, "p"); return { tailscale, devices: row === null ? [] : [row] }; } });
  assert.equal(await launchRefusal(conn(devices({ host_id: MINI, online: true, launchable: true, reason: null })), host, "p"), null);
  assert.equal(await launchRefusal(conn(devices({ host_id: MINI, online: true, launchable: false, reason: "Kairos project isn't on Mac Mini: Add it in Settings › Devices" })), host, "p"), "Kairos project isn't on Mac Mini: Add it in Settings › Devices");
  assert.equal(await launchRefusal(conn(devices({ host_id: MINI, online: false, launchable: false, reason: "Offline" })), host, "p"), "Offline");
  assert.equal(await launchRefusal(conn(devices(null, { state: "stopped", note: "Tailscale is stopped; only this Mac is listed" })), host, "p"), `Tailscale on this ${THIS_HOST} is stopped: Tailscale is stopped; only this Mac is listed`);
  assert.equal(await launchRefusal(conn(devices(null)), { ...host, connected: false }, "p"), "Kairos on Mac Mini is not connected");
  // KAI-191: a linked cluster node is no Tailscale device; it is listed under its gateway.
  const behind = (link) => devices({ host_id: null, online: true, launchable: false, reason: "Not syncing", nodes: [{ node: "build-1", link: { state: "off", note: null, host_id: null } }, { node: "build-2", link }] });
  assert.equal(await launchRefusal(conn(behind({ state: "connected", note: null, host_id: MINI, launch_reason: null })), host, "p"), null);
  assert.equal(await launchRefusal(conn(behind({ state: "connected", note: null, host_id: MINI, launch_reason: "Kairos project isn't on build-2: Add it in Settings › Devices" })), host, "p"), "Kairos project isn't on build-2: Add it in Settings › Devices");
  assert.equal(await launchRefusal(conn(behind({ state: "connecting", note: "The connection ended; connecting again", host_id: MINI })), host, "p"), "Kairos on Mac Mini is not connected");
  assert.equal(await launchRefusal(conn({}), { ...host, connected: false }, "p"), "Kairos on Mac Mini is not connected", "an older kairosd: the live link decides");
  assert.equal(await launchRefusal(conn({}), host, "p"), null);
});

test("owner.request: the owner's receipt for the inner row is accepted; a wrong one is a problem", () => {
  const inner = { type: "session.create", body: { command_id: "c1", task_id: "t", provider: "claude" } };
  const base = { command_id: "c1", type: "owner.request", input_hash: "outer", status: "done", response: null, transport: null, attempts: 1, journaled: true };
  const receipt = { command_id: "c1", type: "session.create", input_hash: ksp.inputHash(inner.body), committed_at: "2026-12-17T14:00:00Z", replayed: false };
  assert.deepEqual(ownerResult({ ...base, receipt, receipt_problems: ["receipt type session.create is not owner.request"] }, inner).receipt_problems, []);
  assert.equal(ownerResult({ ...base, receipt: { ...receipt, input_hash: "0".repeat(64) }, receipt_problems: [] }, inner).receipt_problems.length, 1);
  assert.equal(ownerResult({ ...base, receipt: { ...receipt, command_id: "c2" }, receipt_problems: [] }, inner).receipt_problems.length, 1);
  const own = { ...base, receipt: { ...receipt, type: "owner.request" }, receipt_problems: ["kept"] };
  assert.deepEqual(ownerResult(own, inner).receipt_problems, ["kept"], "a receipt for owner.request itself keeps the runner's own check");
});

test("peer list: live agents (distinct, live sessions only) and open attention per Mac, under each member", () => {
  const sessions = [
    { session_id: "1", runtime_epoch: 1, agent_id: "a1", state: "running" },
    { session_id: "2", runtime_epoch: 1, agent_id: "a1", state: "starting" },
    { session_id: "3", runtime_epoch: 1, agent_id: "a2", state: "exited" },
    { session_id: "4", runtime_epoch: 1, agent_id: "b1", state: "running", host: online },
    { session_id: "5", runtime_epoch: 1, agent_id: "b2", state: "spawning", host: online },
  ];
  const activity = countActivity(sessions, [{ attention_id: "x" }, { attention_id: "y", host: online }, { attention_id: "z", host: online }]);
  assert.deepEqual(activity.get(""), { live_agents: 1, open_attention: 1 });
  assert.deepEqual(activity.get(MINI), { live_agents: 2, open_attention: 2 });
  assert.equal(activityLine(undefined), "            0 live agents, 0 open attention items");
  const body = {
    sync: { enabled: true, available: true, note: null, host_id: BOOK, label: "MacBook", peer_set_id: "s", remote_phase: "on" },
    github: { state: "signed_in", login: "fixture", user_id: 42, guidance: null },
    members: [...members, { host_id: "01a28600-0000-7000-8000-00000000dddd", label: "Old", self: false, revoked_at: "2026-12-01T00:00:00Z", online: null, connected: false }],
    candidates: [], joins: [],
  };
  const lines = peerListLines(body, activity);
  const at = lines.findIndex((l) => l.startsWith(`member      ${MINI}`));
  assert.equal(lines[at + 1], "            2 live agents, 2 open attention items");
  assert.equal(lines[lines.findIndex((l) => l.startsWith(`member      ${BOOK}`)) + 1], "            1 live agent, 1 open attention item");
  assert.ok(lines.at(-1).includes("revoked"), "a revoked member gets no activity line");
  assert.deepEqual(peerListLines(body), peerListLines(body, null), "without activity the list is as before");
  assert.equal(peerListLines(body).some((l) => l.includes("live agent")), false);
});

test("agent approvals: named agents and a task's agents that another Mac runs say where their prompts are read", async () => {
  const c = conn({
    "agent.get": ({ agent_id }) => ({ agent: agent_id === "a-mini" ? { agent_id, host: online } : { agent_id } }),
    "task.get": () => ({ task: { agents: [{ agent_id: "a-mini", host: online }, { agent_id: "b-mini", host: online, resolution: null }, { agent_id: "c-mini", host: online, resolution: "completed" }, { agent_id: "local" }] } }),
  });
  assert.deepEqual(await elsewhereLines(c, { agent_ids: ["a-mini", "local"] }), ["elsewhere   a-mini runs on Mac Mini; its screen is read there: run kairos agent approvals on Mac Mini"]);
  assert.deepEqual(await elsewhereLines(c, { agent_ids: ["a-mini"], task_id: "t" }), ["elsewhere   2 agents run on Mac Mini; their screens are read there: run kairos agent approvals on Mac Mini"]);
  assert.deepEqual(await elsewhereLines(c, {}), []);
});

// ---- attach to another Mac's session whose link drops ----

const SESSION = "01a28600-0000-7000-8000-0000000000e1";

/** A strict scripted kairosd: session.list holds one mirrored session; the second attach is refused as the owner went offline. */
async function relayEndpoint(t) {
  const support = mkdtempSync(join(tmpdir(), "kl6-"));
  mkdirSync(join(support, "run"), { mode: 0o700 });
  const token = randomUUID();
  writeFileSync(join(support, "run/ksp.token"), token, { mode: 0o600 });
  let server;
  let listener;
  const attaches = [];
  const handlers = new HandlerRegistry()
    .register("session.list", () => ({ sessions: [{ session_id: SESSION, runtime_epoch: 1, cols: 80, rows: 24, state: "running", head_seq: null, fidelity: "none", lease_gen: null, exit: null, remediation: null, task_id: uuidv7(), agent_id: uuidv7(), host: online }], next_cursor: null }))
    .register("session.attach", (request) => {
      attaches.push(request.socket);
      if (attaches.length > 1) throw new KspFailure(ksp.kspError("E_OWNER_UNAVAILABLE", "Mac Mini offline, last seen 14:02 UTC", { reason: "offline", host_id: MINI, label: "Mac Mini" }));
      return { mode: "tail", snapshot: null, first_seq: 1, dims: { cols: 80, rows: 24 }, lease_gen: null, state: "running" };
    })
    .register("lease.acquire", () => ({ lease_gen: 1 }));
  server = new KspServer({ registry: ksp.kspRegistry(), handlers, kspToken: token, daemonEpoch: 1, daemonState: () => "ready", hostLink: () => "attached", runtimeToken: () => null,
    onInput() {}, onEvent() {}, onClose() {}, trace() {}, strictSends: true });
  listener = createServer((socket) => server.accept(socket));
  await new Promise((resolve, reject) => { listener.once("error", reject); listener.listen(join(support, "run/ksp.sock"), resolve); });
  t.after(async () => {
    for (const c of server.connections) c.socket.destroy();
    await new Promise((resolve) => listener.close(() => resolve()));
    rmSync(support, { recursive: true, force: true });
  });
  const event = (type, body) => server.of(attaches[0])?.sendEvent(type, { session_id: SESSION, runtime_epoch: 1, ...body });
  return { support, attaches, event };
}

test("attach to another Mac's session: a dropped link says so, refused input names that Mac, and the view ends with exit 1", { timeout: 30_000 }, async (t) => {
  const f = await relayEndpoint(t);
  let err = "";
  const stdin = new PassThrough();
  const stdout = new Writable({ write(_chunk, _enc, done) { done(); } });
  const running = run(["session", "attach", SESSION, "--support", f.support], { io: { out: () => {}, err: (s) => { err += s; } }, stdin, stdout });
  const deadline = Date.now() + 10_000;
  while (!err.includes("attached to")) {
    if (Date.now() > deadline) throw new Error(`never attached: ${err}`);
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.match(err, new RegExp(String.raw`attached to .* \(running\) on Mac Mini, through this ${THIS_HOST}`));
  f.event("terminal.input_ack", { through_input_seq: 0, error: "E_HOST_LOST" });
  f.event("terminal.resync", { lost_from_seq: 1, lost_through_seq: 1, head_seq: 1 });
  const code = await running;
  assert.equal(code, EXIT.failed, err);
  assert.match(err, /input refused: the link to Mac Mini, which runs this session, closed/);
  assert.match(err, /output from Mac Mini stopped \(its link may have closed\); attaching again/);
  assert.match(err, new RegExp(`lost the link to Mac Mini: Mac Mini offline, last seen 14:02 UTC; that ${THIS_HOST} runs it`));
  assert.equal(f.attaches.length, 2, "one attach again, never a retry loop");
});
