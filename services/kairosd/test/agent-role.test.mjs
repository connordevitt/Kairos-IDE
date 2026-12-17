// KAI-236: the orchestrator role over the real setup and identity handlers and real storage workers:
// agent.update `role` and `role_from` (migration 0030), what each launch records, the notices a change
// leaves, and the teller that types them (a fake terminal).
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KAIROS_ORCHESTRATOR_RULES, orchestratorBriefLine, roleMessage } from "@kairos/domain/development";
import { ksp } from "@kairos/ksp";
import { DEFAULT_MIGRATIONS_DIR, STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { launchRole, withDevelopmentContract } from "../dist/development/tools/launch.js";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { RoleNoticeTeller } from "../dist/launch/role-notices.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const MIGRATION = "0030-agent-role.sql";
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);
const assertWire = (type, body) => assert.equal(registry.validateBody(type, "response", body), null, JSON.stringify(registry.validateBody(type, "response", body)));

function wire(store) {
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "agent-role-test", gitPath: "/usr/bin/git", env: process.env }));
  const snapshot = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, snapshot), () => null);
  const call = (type, body) => handlers.get(type).handler(human, body);
  return { call, update: async (agentId, changes) => {
    const { agent } = await call("agent.get", { agent_id: agentId });
    return call("agent.update", { agent_id: agentId, expected_revision: agent.revision, ...changes, command_id: uuidv7() });
  } };
}

/** A task with `providers.length` agents, each with a session. */
async function fixture(t, providers = ["codex", "claude", "kimi"]) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const { task } = await seed(store);
  const launched = [];
  for (const [i, provider] of providers.entries()) launched.push(await store.run("session.create", { task_id: task.task_id, agent_id: null, provider, title: `Agent ${i + 1}` }));
  return { store, task, launched, ids: launched.map((l) => l.agent_id), ...wire(store) };
}
const rows = async (store) => Object.fromEntries((await store.all("SELECT id, role, role_source, role_notice, role_notice_at, revision FROM agents ORDER BY id")).map((r) => [r.id, r]));
const brief = (r) => [r.role, r.role_source, r.role_notice];

test("migration 0030 adds null role columns in place and refuses other values", { timeout: 60_000 }, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes(MIGRATION));
  const before = mkdtempSync(join(tmpdir(), "kairos-pre-0030-"));
  t.after(() => rmSync(before, { recursive: true, force: true }));
  for (const f of shipped.filter((name) => name < MIGRATION)) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [LAUNCH_HANDLER_MODULE] });
  const { task } = await seed(old);
  const { agent_id } = await old.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await old.close({ keep: true });
  const store = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  assert.deepEqual(brief((await rows(store))[agent_id]), [null, null, null]);
  await assert.rejects(store.sql("UPDATE agents SET role = 'lead' WHERE id = ?", agent_id), /CHECK constraint/);
  assert.deepEqual((await store.query("agent.roles_unrecorded")).map((r) => r.agent_id), [agent_id]);
  // The backfill records what the launch ran with and owes nobody a message.
  await store.apply("agent.launch_role", { agent_id, role: "orchestrator", source: "explicit", told: true, read_at: 0 });
  assert.deepEqual(brief((await rows(store))[agent_id]), ["orchestrator", "explicit", null]);
  assert.deepEqual(await store.query("agent.roles_unrecorded"), []);
});

test("agent.update moves the role in one transaction and marks every open agent that has to hear it", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, ["codex", "claude", "kimi", "generic"]);
  const [a, b, c, shell] = f.ids;
  const first = await f.update(a, { role: "orchestrator" });
  assertWire("agent.update", first);
  assert.deepEqual([first.agent.role, first.agent.role_source, first.agent.role_notice, first.agent.revision], ["orchestrator", "appointed", "appointed", 1]);
  let now = await rows(f.store);
  assert.deepEqual([b, c, shell].map((id) => brief(now[id])), [[null, null, "follow"], [null, null, "follow"], [null, null, null]], "a shell is never told");
  assert.deepEqual([now[b].revision, now[c].revision], [0, 0], "a notice is no label change");
  assertWire("agent.get", await f.call("agent.get", { agent_id: b }));

  // Everyone heard; then the role moves from a to b.
  for (const id of [a, b, c]) assert.deepEqual(await f.store.apply("agent.role_told", { agent_id: id, notice_at: now[id].role_notice_at }), { cleared: true });
  await f.update(b, { role: "orchestrator", role_from: a });
  now = await rows(f.store);
  assert.deepEqual([a, b, c].map((id) => brief(now[id])), [["engineering", "appointed", "stepped_down"], ["orchestrator", "appointed", "appointed"], [null, null, "follow"]]);
  assert.deepEqual([now[a].revision, now[b].revision], [2, 1]);
  const events = (await f.store.all("SELECT payload_json FROM events WHERE type = 'agent.updated' ORDER BY seq")).map((e) => JSON.parse(e.payload_json));
  assert.deepEqual(events.slice(-3).map((e) => [e.agent_id, e.changed]), [[b, { role: "orchestrator", role_source: "appointed" }], [a, { role: "engineering", role_source: "appointed" }], [c, { role_notice: "follow" }]]);

  // Moving it back before anyone heard leaves a with nothing to say, and b never the orchestrator it did not know it was.
  await f.update(a, { role: "orchestrator", role_from: b });
  now = await rows(f.store);
  assert.deepEqual([brief(now[a]), brief(now[b])], [["orchestrator", "appointed", null], ["engineering", "appointed", "follow"]]);
  // An older delivery never clears a newer notice.
  assert.deepEqual(await f.store.apply("agent.role_told", { agent_id: b, notice_at: now[b].role_notice_at - 1 }), { cleared: false });

  await f.update(a, { role: "engineering" });
  assert.deepEqual(brief((await rows(f.store))[a]), ["engineering", "appointed", "stepped_down"]);
  const events2 = await f.store.all("SELECT count(*) AS n FROM events");
  await f.update(a, { role: "engineering" });
  assert.deepEqual(await f.store.all("SELECT count(*) AS n FROM events"), events2, "an unchanged role writes nothing");
});

test("agent.update refuses a shell, another task's agent, a stale holder, and role_from without the role", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, ["codex", "claude", "generic"]);
  const [a, b, shell] = f.ids;
  const { task: other } = await seed(f.store, { name: "Other" });
  const stranger = (await f.store.run("session.create", { task_id: other.task_id, agent_id: null, provider: "codex" })).agent_id;
  await f.update(a, { role: "orchestrator" });
  for (const [id, changes, message] of [
    [shell, { role: "orchestrator", role_from: a }, /shell/],
    [stranger, { role: "orchestrator", role_from: a }, /one task/],
    [a, { role: "orchestrator", role_from: b }, /not the orchestrator anymore/],
    [a, { role: "orchestrator", role_from: a }, /same agent/],
    [a, { role: "engineering", role_from: b }, /needs role/],
    [a, { role_from: b }, /names no field|needs role/],
    [b, { role: "orchestrator", role_from: uuidv7() }, new RegExp(String.raw`no agent on this ${THIS_HOST}`)],
  ]) {
    const error = await errorOf(f.update(id, changes));
    assert.match(error.message, message);
    assert.ok(["E_INVALID_ARGUMENT", "E_NOT_FOUND"].includes(error.code), error.code);
  }
  assert.deepEqual(brief((await rows(f.store))[a]), ["orchestrator", "appointed", "appointed"], "a refusal changes nothing");
  const stale = await errorOf(f.call("agent.update", { agent_id: b, expected_revision: 7, role: "orchestrator", role_from: a, command_id: uuidv7() }));
  assert.equal(stale.code, "E_REVISION_CONFLICT");
});

test("a launch records its role, never over an appointment, and answers the notice its context carried", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const [a, b] = f.ids;
  const launch = (agent_id, role, source, told = true, read_at = Date.now() + 1_000) => f.store.apply("agent.launch_role", { agent_id, role, source, told, read_at });
  await launch(a, "orchestrator", "prompt");
  assert.deepEqual(brief((await rows(f.store))[a]), ["orchestrator", "prompt", null]);
  await f.update(b, { role: "orchestrator", role_from: a });
  await launch(a, "orchestrator", "explicit", false);
  assert.deepEqual(brief((await rows(f.store))[a]), ["engineering", "appointed", "stepped_down"], "a resume that carries no context leaves the notice");
  await launch(a, "engineering", "appointed", true, 1);
  assert.equal((await rows(f.store))[a].role_notice, "stepped_down", "a context read before the change does not answer it");
  await launch(a, "engineering", "appointed");
  assert.deepEqual(brief((await rows(f.store))[a]), ["engineering", "appointed", null]);
  // The placement model corrected the role, and a Codex resume cannot carry the new prompt.
  const c = f.ids[2];
  await launch(c, "engineering", "default");
  await launch(c, "orchestrator", "placement", false);
  assert.deepEqual(brief((await rows(f.store))[c]), ["orchestrator", "placement", "appointed"]);
});

test("appointing an agent that launched as the orchestrator tells the others, not the agent that already knows", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const [a, b, c] = f.ids;
  await f.store.apply("agent.launch_role", { agent_id: a, role: "orchestrator", source: "explicit", told: true, read_at: Date.now() });
  const { agent } = await f.update(a, { role: "orchestrator" });
  assert.deepEqual([agent.role, agent.role_source, agent.role_notice, agent.revision], ["orchestrator", "appointed", null, 1]);
  const now = await rows(f.store);
  assert.deepEqual([b, c].map((id) => now[id].role_notice), ["follow", "follow"]);
});

test("the launch role: an appointment beats everything; a resume keeps the role a prompt gave", async () => {
  const input = { agent_id: "x" };
  assert.deepEqual(launchRole({ ...input, role: "orchestrator" }, () => "orchestrator", { role: "engineering", source: "appointed" }), { role: "engineering", source: "appointed" });
  assert.deepEqual(launchRole({ ...input, role: "engineering" }, undefined, { role: "orchestrator", source: "prompt" }), { role: "engineering", source: "explicit" });
  assert.deepEqual(launchRole({ ...input, prompt: null }, () => null, { role: "orchestrator", source: "prompt" }), { role: "orchestrator", source: "prompt" });
  assert.deepEqual(launchRole({ ...input, prompt: "use subagents" }, () => null, { role: "engineering", source: "default" }), { role: "orchestrator", source: "prompt" });

  const base = async () => ({ text: "", characters: 0, estimated_tokens: 0 });
  const lead = { agent_id: "lead-id", title: "Lead", provider: "claude" };
  const context = (stored) => withDevelopmentContract(base, () => null, { support: "/S", roleContext: async () => stored, now: () => 5 })({ task_id: "t", task_key: "KAI-7", agent_id: "x", project_id: null });
  const engineer = await context({ role: null, source: null, orchestrators: [lead] });
  assert.ok(engineer.text.endsWith(orchestratorBriefLine([lead])));
  assert.ok(Buffer.byteLength(orchestratorBriefLine([lead])) <= 450);
  assert.deepEqual(engineer.launch_role, { role: "engineering", source: "default", read_at: 5 });
  const appointed = await context({ role: "orchestrator", source: "appointed", orchestrators: [] });
  assert.ok(appointed.text.endsWith(KAIROS_ORCHESTRATOR_RULES));
  assert.deepEqual(appointed.launch_role, { role: "orchestrator", source: "appointed", read_at: 5 });
  const broken = await withDevelopmentContract(base, () => null, { support: "/S", roleContext: async () => { throw new Error("storage"); } })({ task_id: "t", task_key: "KAI-7", agent_id: "x", project_id: null });
  assert.equal(broken.launch_role.role, "engineering", "a failed read never blocks a launch");
});

test("the messages: the new orchestrator gets the contract and the built-in rules; the others learn whom to follow", () => {
  const a = { agent_id: "id-a", title: "Planner", provider: "claude" };
  const b = { agent_id: "id-b", title: null, provider: "codex" };
  const common = { taskKey: "KAI-7", taskTitle: "Ship\nit", contract: null };
  const appointed = roleMessage({ ...common, notice: "appointed", orchestrators: [], others: [a, b], contract: "Orchestrator contract: verify." });
  assert.match(appointed, /^Kairos: the user made you the orchestrator of KAI-7 \("Ship it"\)/);
  assert.match(appointed, /"Planner" \(agent id-a\), "codex agent" \(agent id-b\)/);
  assert.ok(appointed.includes("Orchestrator contract: verify.") && appointed.includes(KAIROS_ORCHESTRATOR_RULES));
  for (const notice of ["stepped_down", "follow"]) {
    const moved = roleMessage({ ...common, notice, orchestrators: [a], others: [b] });
    assert.match(moved, /Acknowledge in one line/);
    assert.match(moved, /`kairos agent message id-a "<text>"`/);
    assert.ok(!moved.includes(KAIROS_ORCHESTRATOR_RULES) && !moved.includes("\n"));
    assert.match(roleMessage({ ...common, notice, orchestrators: [], others: [b] }), /no (agent has it|orchestrator) now/);
  }
});

test("the teller types each owed message once, and leaves busy, questioned, ended, and typed-in agents for later", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const [a, b, c] = f.ids;
  for (const s of f.launched) await toRunning(f.store, s);
  await f.update(a, { role: "orchestrator" });
  const owed = await f.store.query("agent.role_notices");
  assert.deepEqual(owed.map((n) => [n.agent_id, n.notice, n.task_title]).sort(), [[a, "appointed", "Task 1"], [b, "follow", "Task 1"], [c, "follow", "Task 1"]].sort());
  assert.deepEqual(owed.find((n) => n.agent_id === b).orchestrators.map((o) => o.agent_id), [a]);

  const typed = [];
  let busy = new Set([c]);
  let clock = 1_000_000;
  const outcome = new Map([[b, "unknown"]]);
  const teller = new RoleNoticeTeller({
    owed: () => f.store.query("agent.role_notices"),
    contract: async () => "signed contract",
    type: async (n, text, authorize) => {
      if (busy.has(n.agent_id)) return { outcome: "not_sent", reason: "busy" };
      const refused = await authorize();
      if (refused !== null) return { outcome: "not_sent", reason: refused };
      typed.push([n.agent_id, text]);
      return { outcome: outcome.get(n.agent_id) ?? "sent" };
    },
    told: (n) => f.store.apply("agent.role_told", { agent_id: n.agent_id, notice_at: n.notice_at }),
    now: () => clock, timer: () => () => {}, trace: () => {},
  }, { quietMs: 60_000 });
  const sessionOf = (id) => { const s = f.launched.find((l) => l.agent_id === id); return { session_id: s.session_id, runtime_epoch: s.runtime_epoch }; };
  teller.touch(sessionOf(a));
  await teller.sweep();
  assert.deepEqual(typed.map(([id]) => id), [b], "the user is typing in a; c is busy");
  clock += 61_000;
  await Promise.all([teller.sweep(), teller.sweep()]);
  assert.deepEqual(typed.map(([id]) => id), [b, a], "an unknown outcome is never retried; a hears once");
  assert.match(typed[1][1], /signed contract/);

  // A change while c is busy: it hears the latest state, once.
  await f.update(b, { role: "orchestrator", role_from: a });
  busy = new Set();
  await teller.sweep();
  const toC = typed.filter(([id]) => id === c);
  assert.equal(toC.length, 1);
  assert.ok(toC[0][1].includes(`agent ${b}`) && !toC[0][1].includes(`agent ${a}`));
  await teller.sweep();
  assert.equal(typed.length, 5, "nothing is owed anymore");

  // An ended session is owed, but nothing is typed until it runs again.
  await f.update(a, { role: "orchestrator", role_from: b });
  await trigger(f.store, f.launched[2], { kind: "exit", reason: "exited" });
  assert.deepEqual((await f.store.query("agent.role_notices")).map((n) => n.agent_id).sort(), [a, b].sort());
  assert.equal((await rows(f.store))[c].role_notice, "follow");
  teller.stop();
});
