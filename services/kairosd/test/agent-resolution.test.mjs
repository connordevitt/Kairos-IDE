// KAI-125 lane B: an agent's resolution (Supervise's resolve button) through agent.update over
// the real setup and identity handlers and real storage workers. Migration 0019 adds
// agents.resolution and agents.resolved_at. The resolution is a user label like title: it bumps
// the revision, commits one agent.updated event with changed.resolution and changed.resolved_at,
// an unchanged value is a receipted no-op, and null reopens. A relaunch or resume that starts a
// new session generation clears it with one agent.updated event (cause "relaunch").
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { DEFAULT_MIGRATIONS_DIR, STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { MACHINE, openIdentityStore, seed, toRunning, trigger } from "./identity-helpers.mjs";

const human = { role: "desktop", readonly: false, binding: null };
const registry = ksp.kspRegistry();
const errorOf = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);
const assertWire = (type, body) => assert.equal(registry.validateBody(type, "response", body), null, `${type}: ${JSON.stringify(registry.validateBody(type, "response", body))}`);
const MIGRATION = "0019-agent-resolution.sql";
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

function wire(store) {
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "agent-resolution-test", gitPath: "/usr/bin/git", env: process.env }));
  // An empty status snapshot, so task.get carries its agent rows as the daemon's source does.
  const snapshot = async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null });
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, snapshot), () => null);
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  return { call, mutation };
}

async function fixture(t, provider = "codex") {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const { task } = await seed(store);
  const launched = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider });
  return { store, task, launched, agent_id: launched.agent_id, ...wire(store) };
}

const agentEvents = async (store, agentId) =>
  (await store.all("SELECT payload_json FROM events WHERE type = 'agent.updated' AND aggregate_id = ? ORDER BY seq", agentId)).map((e) => JSON.parse(e.payload_json));
const row = async (store, agentId) => (await store.all("SELECT resolution, resolved_at, revision FROM agents WHERE id = ?", agentId))[0];

// The pre-0019 schema has no repositories.origin_url (0024), which project.add_repository now writes,
// so the old store gets its repository row by hand.
async function seedBefore0024(store) {
  const project = await store.run("project.create", { name: "Project" });
  const repositoryId = uuidv7();
  await store.sql("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, ?, ?, ?, ?)",
    repositoryId, MACHINE, `/repos/${project.project_id}/.git`, `/repos/${project.project_id}`, Date.now());
  await store.sql("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", project.project_id, repositoryId);
  return { task: await store.run("task.create", { project_id: project.project_id, title: "Task 1" }) };
}

test("migration 0019 adds open (null) resolution columns to existing agents, refuses other values, and a resolution survives a restart", { timeout: 60_000 }, async (t) => {
  const shipped = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => /^\d{4}-.*\.sql$/.test(f)).sort();
  assert.ok(shipped.includes(MIGRATION), `${MIGRATION} ships in migrations/kairos`);
  const before = mkdtempSync(join(tmpdir(), "kairos-pre-0019-"));
  t.after(() => rmSync(before, { recursive: true, force: true }));
  for (const f of shipped.filter((name) => name < MIGRATION)) copyFileSync(join(DEFAULT_MIGRATIONS_DIR, f), join(before, f));
  const old = await openIdentityStore({ migrationsDir: before, modules: [LAUNCH_HANDLER_MODULE] });
  const { task } = await seedBefore0024(old);
  const { agent_id } = await old.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex", title: "Old agent" });
  assert.equal((await old.all("SELECT name FROM pragma_table_info('agents') WHERE name IN ('resolution', 'resolved_at')")).length, 0);
  await old.close({ keep: true });

  const store = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  let open = store;
  t.after(() => open.close());
  assert.deepEqual(await row(store, agent_id), { resolution: null, resolved_at: null, revision: 0 });
  await assert.rejects(store.sql("UPDATE agents SET resolution = 'done' WHERE id = ?", agent_id), /CHECK constraint/);
  const { call, mutation } = wire(store);
  const got = await call("agent.get", { agent_id });
  assertWire("agent.get", got);
  assert.deepEqual([got.agent.title, got.agent.resolution, got.agent.resolved_at], ["Old agent", null, null], "a migrated agent reads as open");
  const resolved = await mutation("agent.update", { agent_id, expected_revision: 0, resolution: "closed" });
  await store.close({ keep: true });

  // A coordinator restart reads the same resolution back.
  open = await openIdentityStore({ supportDir: old.dir, modules: [LAUNCH_HANDLER_MODULE] });
  const after = await wire(open).call("agent.get", { agent_id });
  assert.deepEqual([after.agent.resolution, after.agent.resolved_at, after.agent.revision], ["closed", resolved.agent.resolved_at, 1]);
});

test("agent.update resolution: receipt, one agent.updated event, revision bump, resolved_at stamped; agent.get and task.get agree", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await row(f.store, f.agent_id), { resolution: null, resolved_at: null, revision: 0 });
  const id = uuidv7();
  const done = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution: "completed" }, id);
  assertWire("agent.update", done);
  assert.deepEqual([done.agent.resolution, done.agent.revision, done.receipt.type, done.receipt.replayed], ["completed", 1, "agent.update", false]);
  assert.match(done.agent.resolved_at, ISO);
  const events = await f.store.all("SELECT type, aggregate_type, aggregate_id, payload_json FROM events WHERE command_id = ?", id);
  assert.deepEqual(events.map((e) => ({ ...e, payload_json: JSON.parse(e.payload_json) })), [{ type: "agent.updated", aggregate_type: "agent", aggregate_id: f.agent_id,
    payload_json: { agent_id: f.agent_id, task_id: f.task.task_id, changed: { resolution: "completed", resolved_at: done.agent.resolved_at }, revision: 1, cause: "update" } }]);
  assert.deepEqual(await row(f.store, f.agent_id), { resolution: "completed", resolved_at: done.agent.resolved_at, revision: 1 });

  const got = await f.call("agent.get", { agent_id: f.agent_id });
  assertWire("agent.get", got);
  assert.deepEqual([got.agent.resolution, got.agent.resolved_at], ["completed", done.agent.resolved_at]);
  const task = await f.call("task.get", { task_id: f.task.task_id });
  assertWire("task.get", task);
  assert.deepEqual(task.task.agents.map((a) => [a.agent_id, a.resolution, a.resolved_at]), [[f.agent_id, "completed", done.agent.resolved_at]]);

  // Changing to another resolution restamps resolved_at; a title alone leaves the resolution as it is.
  const archived = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, resolution: "archived" });
  assert.deepEqual([archived.agent.resolution, archived.agent.revision], ["archived", 2]);
  assert.ok(archived.agent.resolved_at >= done.agent.resolved_at);
  const renamed = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 2, title: "Filter" });
  assert.deepEqual([renamed.agent.title, renamed.agent.resolution, renamed.agent.resolved_at], ["Filter", "archived", archived.agent.resolved_at]);
  assert.deepEqual((await agentEvents(f.store, f.agent_id)).map((e) => e.changed), [
    { resolution: "completed", resolved_at: done.agent.resolved_at }, { resolution: "archived", resolved_at: archived.agent.resolved_at }, { title: "Filter" }]);
});

test("an unchanged resolution is a receipted no-op; null reopens with one event; the same command replays its receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const done = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution: "completed" });
  const same = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, resolution: "completed" });
  assertWire("agent.update", same);
  assert.deepEqual([same.agent.revision, same.agent.resolved_at, same.receipt.replayed], [1, done.agent.resolved_at, false]);
  assert.equal((await f.store.all("SELECT * FROM events WHERE command_id = ?", same.receipt.command_id)).length, 0, "a no-op commits no event");
  const openNoop = await f.mutation("agent.update", { agent_id: (await f.store.run("session.create", { task_id: f.task.task_id, agent_id: null, provider: "codex" })).agent_id, expected_revision: 0, resolution: null });
  assert.deepEqual([openNoop.agent.resolution, openNoop.agent.revision], [null, 0], "null on an open agent changes nothing");

  const id = uuidv7();
  const reopened = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, resolution: null }, id);
  assertWire("agent.update", reopened);
  assert.deepEqual([reopened.agent.resolution, reopened.agent.resolved_at, reopened.agent.revision], [null, null, 2]);
  assert.deepEqual((await agentEvents(f.store, f.agent_id)).at(-1), { agent_id: f.agent_id, task_id: f.task.task_id, changed: { resolution: null, resolved_at: null }, revision: 2, cause: "update" });
  assert.deepEqual(await row(f.store, f.agent_id), { resolution: null, resolved_at: null, revision: 2 });

  const replay = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 1, resolution: null }, id);
  assert.deepEqual(replay, { ...reopened, receipt: { ...reopened.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT COUNT(*) AS n FROM events WHERE command_id = ?", id))[0].n, 1);
  assert.equal((await row(f.store, f.agent_id)).revision, 2, "a replay writes nothing");
});

test("an invalid resolution is E_INVALID_ARGUMENT and a stale revision E_REVISION_CONFLICT, both before any write", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  const before = await f.store.snapshot();
  for (const resolution of ["done", "Completed", "", 1, true, {}]) {
    const error = await errorOf(f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution }));
    assert.equal(error.code, "E_INVALID_ARGUMENT", JSON.stringify(resolution));
    assert.notEqual(registry.validateBody("agent.update", "request", { command_id: uuidv7(), agent_id: f.agent_id, expected_revision: 0, resolution }), null, `the schema refuses ${JSON.stringify(resolution)} too`);
  }
  // A valid resolution beside an invalid title still writes nothing (every value is checked first).
  assert.equal((await errorOf(f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution: "closed", title: " " }))).code, "E_INVALID_ARGUMENT");
  assert.deepEqual(await f.store.snapshot(), before, "refusals leave no row, receipt, or event");

  await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, title: "Moved on" });
  const stale = await errorOf(f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution: "completed" }));
  assert.equal(stale.code, "E_REVISION_CONFLICT");
  assert.equal(stale.details.current_revision, 1);
  assert.equal((await row(f.store, f.agent_id)).resolution, null, "a refused resolve writes nothing");
});

test("a relaunch through session.create reopens a resolved agent with one agent.updated event (cause relaunch) and a revision bump", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t, "generic");
  await toRunning(f.store, f.launched);
  await trigger(f.store, f.launched, { kind: "exit", reason: "exited" });
  const done = await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: 0, resolution: "closed" });
  assert.equal(done.agent.revision, 1);
  const eventsBefore = (await agentEvents(f.store, f.agent_id)).length;
  // The relaunch also changes what runs: the label change and the reopen are one event.
  const second = await f.store.run("session.create", { task_id: f.task.task_id, agent_id: f.agent_id, provider: "generic", provider_options: { argv: ["claude", "--model", "claude-sonnet-5-5"] } });
  assert.equal(second.agent_id, f.agent_id);
  assert.deepEqual(await row(f.store, f.agent_id), { resolution: null, resolved_at: null, revision: 2 });
  const events = await agentEvents(f.store, f.agent_id);
  assert.equal(events.length, eventsBefore + 1);
  assert.deepEqual(events.at(-1), { agent_id: f.agent_id, task_id: f.task.task_id, changed: { cli: "claude", model: "claude-sonnet-5-5", resolution: null, resolved_at: null }, revision: 2, cause: "relaunch" });
  const got = await f.call("agent.get", { agent_id: f.agent_id });
  assertWire("agent.get", got);
  assert.deepEqual([got.agent.resolution, got.agent.resolved_at, got.agent.revision], [null, null, 2]);

  // An open agent's relaunch with unchanged labels still writes no event and no revision bump.
  await toRunning(f.store, second);
  await trigger(f.store, second, { kind: "exit", reason: "exited" });
  await f.store.run("session.create", { task_id: f.task.task_id, agent_id: f.agent_id, provider: "generic", provider_options: { argv: ["claude", "--model", "claude-sonnet-5-5"] } });
  assert.equal((await agentEvents(f.store, f.agent_id)).length, eventsBefore + 1);
  assert.equal((await row(f.store, f.agent_id)).revision, 2);
});

test("a session.resume that starts a new generation reopens a resolved agent with one event (cause relaunch)", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  await toRunning(f.store, f.launched);
  await f.store.apply("agent.bind_provider_identity", { agent_id: f.agent_id, provider_session_id: "codex-conversation" });
  await trigger(f.store, f.launched, { kind: "host_lost" });
  const revision = (await row(f.store, f.agent_id)).revision;
  await f.mutation("agent.update", { agent_id: f.agent_id, expected_revision: revision, resolution: "archived" });
  const resumed = await f.store.run("session.resume", { session_id: f.launched.session_id, resume: "supported" });
  assert.equal(resumed.runtime_epoch, 2);
  assert.deepEqual(await row(f.store, f.agent_id), { resolution: null, resolved_at: null, revision: revision + 2 });
  assert.deepEqual((await agentEvents(f.store, f.agent_id)).at(-1), { agent_id: f.agent_id, task_id: f.task.task_id, changed: { resolution: null, resolved_at: null }, revision: revision + 2, cause: "relaunch" });
  // Resuming an open agent writes no agent.updated event.
  const count = (await agentEvents(f.store, f.agent_id)).length;
  const live = { ...f.launched, runtime_id: resumed.runtime_id, runtime_epoch: 2 };
  await toRunning(f.store, live);
  await trigger(f.store, live, { kind: "host_lost" });
  await f.store.run("session.resume", { session_id: f.launched.session_id, resume: "supported" });
  assert.equal((await agentEvents(f.store, f.agent_id)).length, count);
});
