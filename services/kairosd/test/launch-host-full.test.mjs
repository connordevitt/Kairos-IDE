// KAI-166: a launch or resume while the PTY host is at max_sessions is refused with E_LIMIT_SESSIONS
// before anything is written (no agent, workspace, session, worktree, operation, or receipt). On
// 2026-12-07 KAI-163's launch hit the cap only at pty.spawn, after kairosd had created all of them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { genericAdapter } from "@kairos/providers";
import { uuidv7 } from "@kairos/storage";
import { adapterBinding } from "../dist/launch/runtime.js";
import { AUTO_AGENTS_MIN, HOST_FULL_REMEDIATION, HOST_MAX_SESSIONS, MAX_AGENTS_CEILING, autoMaxAgents, hostFullMessage, maxSessionsFrom, sessionSlots, usedSlots } from "../dist/launch/slots.js";
import { HOST_MAX_SESSIONS as RESTART_CAP } from "../dist/launch/restart.js";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo, testGit } from "./launch-helpers.mjs";

const fill = (host, count, state = "running") => {
  for (let i = 0; i < count; i += 1) {
    const id = uuidv7();
    host.running.set(`${id}/1`, { session_id: id, runtime_epoch: 1, state, lease_gen: 1, exit: null });
  }
};

async function fixture(t, { host = fakeHost(), ...options } = {}) {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("kairos-host-full-"); t.after(files.cleanup);
  const repo = makeRepo(files.dir);
  const seeded = await seedRepo(store, repo);
  const runtime = makePipeline(store, { host, providers: { generic: adapterBinding(genericAdapter) }, computerName: () => "Studio", ...options });
  return { store, host, repo, seeded, ...runtime };
}

const snapshot = async (store) => ({
  agents: await store.all("SELECT * FROM agents ORDER BY id"),
  workspaces: await store.all("SELECT * FROM workspaces ORDER BY id"),
  sessions: await store.all("SELECT * FROM sessions ORDER BY id"),
  operations: await store.all("SELECT * FROM operations ORDER BY id"),
  receipts: await store.all("SELECT * FROM command_receipts ORDER BY command_id"),
  events: await store.all("SELECT * FROM events ORDER BY rowid"),
});

const refusal = async (promise) => {
  try { await promise; } catch (error) { return error.error; }
  return null;
};

test("slots helpers: M2's occupying states, the welcome's cap, the wording", () => {
  assert.equal(HOST_MAX_SESSIONS, 64);
  assert.equal(RESTART_CAP, HOST_MAX_SESSIONS, "auto-resume and the launch check share one cap");
  assert.equal(usedSlots([{ state: "spawning" }, { state: "running" }, { state: "terminating" }, { state: "exiting" }, { state: "exited" }]), 4);
  assert.equal(maxSessionsFrom({ limits: { max_sessions: 12 } }), 12);
  for (const welcome of [null, undefined, {}, { limits: {} }, { limits: { max_sessions: 0 } }, { limits: { max_sessions: "64" } }]) assert.equal(maxSessionsFrom(welcome), 64);
});

test("KAI-308: the refusal names the computer that is full, and says a node's agents run on this one", () => {
  const full = { used: 64, max: 64 };
  assert.equal(hostFullMessage(full, { computer: "Studio" }),
    "Studio is full: 64 of 64 agent sessions are running on it, so nothing was started. End agents you no longer need there, then launch again.");
  const agent = hostFullMessage(full, { computer: "Studio", node: "node2" });
  assert.match(agent, /^Studio is full: 64 of 64 .* An agent launched for node2 still runs on this (Mac|PC|computer); only its heavy work goes to node2\. End agents/);
  assert.match(hostFullMessage(full, { computer: "Studio", node: "node2", terminal: true }), /A terminal on node2 is opened from this (Mac|PC|computer) over SSH, so it takes a slot here too\./);
  // Raising the setting is offered only when the running host has room for it.
  assert.match(hostFullMessage({ used: 96, max: 96, auto: 96, host_max: 400 }, { computer: "Studio" }), /there, or raise Settings › General › Maximum agents, then launch again\.$/);
  assert.doesNotMatch(hostFullMessage({ used: 64, max: 64, auto: 96, host_max: 64 }, { computer: "Studio" }), /Maximum agents/);
  assert.match(HOST_FULL_REMEDIATION, /^This (Mac|PC|computer) was full .*cluster node take a slot on this/);
});

test("KAI-178: Auto is 4 agents per GB between 64 and 400; the setting overrides it; the running host's ceiling bounds both", () => {
  const gb = (n) => autoMaxAgents(n * 2 ** 30);
  assert.deepEqual([8, 16, 24, 32, 64, 96, 100, 128, 512].map(gb), [64, 64, 96, 128, 256, 384, 400, 400, 400]);
  assert.equal(AUTO_AGENTS_MIN, HOST_MAX_SESSIONS, "no computer loses slots");
  assert.deepEqual(sessionSlots(5, 400, { setting: null, auto: 96 }), { used: 5, max: 96, auto: 96, host_max: 400 });
  assert.deepEqual(sessionSlots(5, 400, { setting: 10, auto: 96 }), { used: 5, max: 10, auto: 96, host_max: 400 });
  assert.deepEqual(sessionSlots(5, 400, { setting: 200, auto: 96 }), { used: 5, max: 200, auto: 96, host_max: 400 });
  assert.deepEqual(sessionSlots(5, 64, { setting: 200, auto: 96 }), { used: 5, max: 64, auto: 96, host_max: 64 }, "a host from before KAI-178 stays at 64");
  assert.deepEqual(sessionSlots(5, 64), { used: 5, max: 64 });
});

test("KAI-178: the ceiling kairosd, the schema and the PTY host state is one number", async () => {
  const { LIMITS } = await import("@kairos/ksp/pty");
  assert.equal(LIMITS.max_sessions, MAX_AGENTS_CEILING);
  const schema = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/context.schema.json", import.meta.url), "utf8"));
  const found = [];
  const walk = (node) => { for (const [k, v] of Object.entries(node ?? {})) { if (k === "sessions.max_agents") found.push(v.maximum); else if (typeof v === "object") walk(v); } };
  walk(schema);
  assert.deepEqual(found, [MAX_AGENTS_CEILING, MAX_AGENTS_CEILING]);
  assert.match(readFileSync(new URL("../../kairos-pty/rust/src/limits.rs", import.meta.url), "utf8"), new RegExp(`MAX_SESSIONS: usize = ${MAX_AGENTS_CEILING};`));
});

test("KAI-178: the working cap refuses a launch and follows a changed setting at once; lowering it stops nothing", async (t) => {
  const limit = { setting: null, auto: 3 };
  const f = await fixture(t, { maxAgents: () => limit });
  f.host.port.maxSessions = 400;
  fill(f.host, 3);
  const body = createBody(f.seeded, { provider_options: { argv: ["/bin/cat"] } });
  const error = await refusal(f.pipeline.create(body, "desktop"));
  assert.equal(error.code, "E_LIMIT_SESSIONS");
  assert.deepEqual(error.details, { used: 3, max: 3, computer: "Studio" });
  limit.setting = 4;
  assert.deepEqual(await f.pipeline.slots(), { used: 3, max: 4, auto: 3, host_max: 400 });
  assert.equal((await f.pipeline.create(body, "desktop")).created, true);
  limit.setting = 1;
  assert.deepEqual(await f.pipeline.slots(), { used: 4, max: 1, auto: 3, host_max: 400 }, "what runs keeps running");
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded), "desktop")), "E_LIMIT_SESSIONS");
});

test("KAI-178: launches started together cannot pass the cap, and a refused or failed one gives its place back", async (t) => {
  const f = await fixture(t, { maxAgents: () => ({ setting: 5, auto: 64 }) });
  f.host.port.maxSessions = 400;
  fill(f.host, 3);
  const argv = { provider_options: { argv: ["/bin/cat"] } };
  const batch = await Promise.allSettled(Array.from({ length: 6 }, () => f.pipeline.create(createBody(f.seeded, argv), "desktop")));
  assert.equal(batch.filter((r) => r.status === "fulfilled").length, 2, "two places were free");
  for (const r of batch) if (r.status === "rejected") assert.equal(r.reason.error.code, "E_LIMIT_SESSIONS");
  assert.equal(f.host.spawns.length, 2);
  assert.equal((await f.store.all("SELECT COUNT(*) AS n FROM agents"))[0].n, 2, "the refused ones wrote nothing");
  // Every place is accounted for: one ends, one more fits, and then it is full again.
  f.host.running.delete([...f.host.running.keys()][0]);
  // A launch that fails its preflight (no such task) holds no place afterwards.
  assert.notEqual(await kspCode(f.pipeline.create({ ...createBody(f.seeded, argv), task_id: uuidv7() }, "desktop")), "E_LIMIT_SESSIONS");
  assert.equal((await f.pipeline.create(createBody(f.seeded, argv), "desktop")).created, true);
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded, argv), "desktop")), "E_LIMIT_SESSIONS");
});

test("a launch at the cap is refused before anything is written, and a later retry starts clean", async (t) => {
  const f = await fixture(t);
  fill(f.host, HOST_MAX_SESSIONS);
  const before = await snapshot(f.store);
  const worktreesBefore = (await f.store.all("SELECT COUNT(*) AS n FROM workspaces"))[0].n;
  const body = createBody(f.seeded);

  const error = await refusal(f.pipeline.create(body, "desktop"));
  assert.equal(error.code, "E_LIMIT_SESSIONS");
  assert.equal(error.retryable, true, "M2's registry row: it may succeed later unchanged");
  assert.deepEqual(error.details, { used: 64, max: 64, computer: "Studio" });
  assert.equal(error.message, hostFullMessage({ used: 64, max: 64 }, { computer: "Studio" }));
  assert.equal(f.host.spawns.length, 0, "no pty.spawn was sent");
  assert.deepEqual(await snapshot(f.store), before, "no agent, workspace, session, operation, receipt, or event (M4 section 7.3 rule 7)");
  assert.equal((await f.store.all("SELECT COUNT(*) AS n FROM workspaces"))[0].n, worktreesBefore);
  assert.ok(f.traces.some((r) => r.event === "launch.host_full" && r.used === 64 && r.max === 64));

  // One session ends; the same command_id is evaluated afresh and launches.
  const [first] = f.host.running.keys();
  f.host.running.delete(first);
  const res = await f.pipeline.create(body, "desktop");
  assert.equal(res.created, true);
  assert.equal(res.receipt.replayed, false);
  assert.equal(f.host.spawns.length, 1);
});

test("exited sessions on the host do not count; the host's own cap is honored", async (t) => {
  const f = await fixture(t);
  fill(f.host, HOST_MAX_SESSIONS, "exited");
  fill(f.host, 1, "running");
  assert.equal((await f.pipeline.create(createBody(f.seeded), "desktop")).created, true, "65 rows, 2 occupying: room");

  f.host.port.maxSessions = 3;
  assert.deepEqual(await f.pipeline.slots(), { used: 2, max: 3 });
  assert.equal((await f.pipeline.create(createBody(f.seeded), "desktop")).created, true);
  const error = await refusal(f.pipeline.create(createBody(f.seeded), "desktop"));
  assert.equal(error.code, "E_LIMIT_SESSIONS");
  assert.deepEqual(error.details, { used: 3, max: 3, computer: "Studio" });
});

test("no attached host: nothing runs, so a launch goes on to start one, and slots() is null", async (t) => {
  const f = await fixture(t);
  f.host.reachable = false;
  assert.equal(await f.pipeline.slots(), null);
  // The launch goes on to start the host (here it cannot: E_HOST_LOST, not a cap refusal).
  assert.notEqual(await kspCode(f.pipeline.create(createBody(f.seeded), "desktop")), "E_LIMIT_SESSIONS");
});

test("KAI-178: with no host attached, launches sent together are still held to the cap; an attached host that does not answer is not", async (t) => {
  const f = await fixture(t, { maxAgents: () => ({ setting: 2, auto: 64 }) });
  const argv = { provider_options: { argv: ["/bin/cat"] } };
  f.host.reachable = false;
  const codes = await Promise.all(Array.from({ length: 4 }, () => kspCode(f.pipeline.create(createBody(f.seeded, argv), "desktop"))));
  assert.equal(codes.filter((code) => code === "E_LIMIT_SESSIONS").length, 2, JSON.stringify(codes));
  f.host.reachable = true;
  fill(f.host, 2);
  const { list } = f.host.port;
  const waits = [];
  f.host.port.list = async (timeoutMs) => { waits.push(timeoutMs); throw new Error("no answer"); };
  assert.equal((await f.pipeline.create(createBody(f.seeded, argv), "desktop")).created, true, "the host's own ceiling decides");
  (await f.pipeline.reserve(uuidv7(), {}, 5_000)).release();
  assert.equal(waits.at(-1), 5_000, "a plain command's shorter wait reaches the host request");
  f.host.port.list = list;
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded, argv), "desktop")), "E_LIMIT_SESSIONS");
});

test("a receipted launch replays at the cap; reserve refuses only new commands", async (t) => {
  const f = await fixture(t);
  const body = createBody(f.seeded);
  const first = await f.pipeline.create(body, "desktop");
  fill(f.host, HOST_MAX_SESSIONS);
  const again = await f.pipeline.create(body, "desktop");
  assert.equal(again.receipt.replayed, true, "a retry of a committed launch replays its receipt, never a cap refusal");
  assert.equal(again.session_id, first.session_id);
  (await f.pipeline.reserve(body.command_id)).release();
  assert.equal(await kspCode(f.pipeline.reserve(uuidv7())), "E_LIMIT_SESSIONS");
});

const gate = () => { let open; const opened = new Promise((resolve) => (open = resolve)); return { open, opened }; };
const until = async (what, ready) => { for (const end = performance.now() + 10_000; !ready(); await new Promise((r) => setTimeout(r, 5))) assert.ok(performance.now() < end, `timed out waiting for ${what}`); };

test("KAI-178: a retry of a launch that holds the last slot joins it, and is not refused by it", async (t) => {
  // The first send is held in its preflight: it has its place, and nothing is stored yet.
  const held = gate();
  let preflights = 0;
  const real = testGit();
  const git = new Proxy(real, { get: (target, name) => name === "requireSupported" ? async () => { preflights += 1; await held.opened; return target.requireSupported(); } : typeof target[name] === "function" ? target[name].bind(target) : target[name] });
  const f = await fixture(t, { git, maxAgents: () => ({ setting: 3, auto: 64 }) });
  fill(f.host, 2);
  const body = createBody(f.seeded, { base: "HEAD" });
  const first = f.pipeline.create(body, "desktop");
  await until("the first send's preflight", () => preflights === 1);
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded), "desktop")), "E_LIMIT_SESSIONS", "its place is the last one");
  const retry = f.pipeline.create(body, "desktop");
  await until("the retry's preflight", () => preflights === 2);
  held.open();
  const [one, two] = await Promise.all([first, retry]);
  assert.equal(one.session_id, two.session_id);
  assert.equal(f.host.spawns.length, 1, "one agent");
  // Both sends gave the place back: one ends, and one more fits.
  f.host.running.delete([...f.host.running.keys()][0]);
  assert.equal((await f.pipeline.create(createBody(f.seeded), "desktop")).created, true);
});

test("KAI-178: a launch the host already lists is counted once while it settles", async (t) => {
  const host = fakeHost();
  const held = gate();
  const spawn = host.port.spawn.bind(host.port);
  let first = true;
  // The host lists the session at once and answers the first spawn late.
  host.port.spawn = async (body) => { const answer = await spawn(body); if (first) { first = false; await held.opened; } return answer; };
  const f = await fixture(t, { host, maxAgents: () => ({ setting: 3, auto: 64 }) });
  fill(f.host, 1);
  const settling = f.pipeline.create(createBody(f.seeded), "desktop");
  await until("the first spawn", () => f.host.spawns.length === 1);
  assert.equal((await f.pipeline.slots()).used, 2);
  assert.equal((await f.pipeline.create(createBody(f.seeded), "desktop")).created, true, "2 of 3 in use: there is room");
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded), "desktop")), "E_LIMIT_SESSIONS");
  held.open();
  assert.equal((await settling).created, true);
});

test("KAI-178: a place reserved before the launch is held for it, so New Tasks sent together cannot share one slot", async (t) => {
  const f = await fixture(t, { maxAgents: () => ({ setting: 3, auto: 64 }) });
  fill(f.host, 2);
  const body = createBody(f.seeded);
  const tries = await Promise.allSettled([f.pipeline.reserve(body.command_id, body), f.pipeline.reserve(uuidv7()), f.pipeline.reserve(uuidv7())]);
  assert.deepEqual(tries.map((r) => r.status), ["fulfilled", "rejected", "rejected"]);
  assert.equal((await f.pipeline.create(body, "desktop")).created, true, "the launch uses its own place");
  tries[0].value.release();
  tries[0].value.release();
  f.host.running.delete([...f.host.running.keys()][0]);
  const again = await f.pipeline.reserve(uuidv7());
  assert.equal(await kspCode(f.pipeline.reserve(uuidv7())), "E_LIMIT_SESSIONS", "a place released twice is given back once");
  again.release();
  (await f.pipeline.reserve(uuidv7())).release();
});

test("KAI-308: a refused launch, New Task, or resume for a node says where it runs", async (t) => {
  const f = await fixture(t, { nodeAliases: () => ["node2"] });
  const terminal = createBody(f.seeded, { provider_options: { argv: ["/bin/cat"], node: "node2" } });
  const created = await f.pipeline.create(terminal, "desktop");
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } });
  f.host.running.clear();
  fill(f.host, HOST_MAX_SESSIONS);
  const agent = { ...createBody(f.seeded, { provider_options: { node: "node2" } }), provider: "claude" };
  const runsHere = /^Studio is full: 64 of 64 .* An agent launched for node2 still runs on this (Mac|PC|computer); only its heavy work goes to node2\./;
  const opensHere = /^Studio is full: 64 of 64 .* A terminal on node2 is opened from this (Mac|PC|computer) over SSH, so it takes a slot here too\./;
  assert.match((await refusal(f.pipeline.create(agent, "desktop"))).message, runsHere);
  assert.match((await refusal(f.pipeline.reserve(uuidv7(), agent))).message, runsHere);
  assert.match((await refusal(f.pipeline.create({ ...terminal, command_id: uuidv7() }, "desktop"))).message, opensHere);
  assert.match((await refusal(f.pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "cli"))).message, opensHere);
});

test("a host refusal at spawn (the slot went after the check) fails with the host-full remediation", async (t) => {
  const host = fakeHost({ answer: async () => ({ ok: false, error: { code: "E_LIMIT_SESSIONS", message: "at max_sessions 64", retryable: true } }) });
  const f = await fixture(t, { host });
  const error = await refusal(f.pipeline.create(createBody(f.seeded), "desktop"));
  assert.equal(error.code, "E_SPAWN_FAILED", "the receipted outcome M4 section 6.3 names for a spawn the host refused");
  assert.equal(error.details.cause, "E_SPAWN_FAILED");
  assert.equal(error.details.remediation, HOST_FULL_REMEDIATION);
  const [row] = await f.store.all("SELECT state, ended, remediation FROM sessions");
  assert.deepEqual(row, { state: "failed", ended: "launch_failed", remediation: HOST_FULL_REMEDIATION });
});

test("a resume at the cap is refused with no new generation; with room it resumes", async (t) => {
  const f = await fixture(t);
  const created = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ["/bin/sh", "-c", "exec cat"] } }), "cli");
  await f.store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } });
  f.host.running.clear();
  fill(f.host, HOST_MAX_SESSIONS);
  const before = await snapshot(f.store);
  const body = { command_id: uuidv7(), session_id: created.session_id };
  const error = await refusal(f.pipeline.resume(body, "cli"));
  assert.equal(error.code, "E_LIMIT_SESSIONS");
  assert.deepEqual(await snapshot(f.store), before);
  assert.equal(f.host.spawns.length, 1, "only the original launch");

  const [first] = f.host.running.keys();
  f.host.running.delete(first);
  const resumed = await f.pipeline.resume(body, "cli");
  assert.equal(resumed.runtime_epoch, 2);
});
