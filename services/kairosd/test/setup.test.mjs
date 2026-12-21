// Focused real-storage setup tests. Native terminal acceptance is separate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { git, makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
// KAI-187: migration 0023 puts the built-in All project in every database; counts of the rows a
// command wrote leave it out (settings_scope 'app').

const human = { role: "cli", readonly: false, binding: null };
async function fixture(t, options = {}) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "setup-test", gitPath: "/usr/bin/git", env: process.env, ...options }));
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  const mutation = (type, body, id = uuidv7(), request = human) => call(type, { ...body, command_id: id }, request);
  return { store, call, mutation };
}
const errorCode = (code) => (error) => error.error?.code === code;

test("setup project and task commands persist authenticated receipts, replay and reject changed type/body without another row", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const id = uuidv7();
  const project = await f.mutation("project.create", { name: "First project" }, id);
  assert.equal(project.name, "First project"); assert.equal(project.receipt.replayed, false);
  assert.equal(project.receipt.input_hash, ksp.inputHash({ name: "First project" }));
  const replay = await f.mutation("project.create", { name: "First project", future: true }, id);
  assert.deepEqual(replay, { ...project, receipt: { ...project.receipt, replayed: true } });
  const receipts = await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", id);
  assert.equal(receipts[0].client_role, "cli");
  await assert.rejects(f.mutation("project.create", { name: "Changed" }, id), errorCode("E_IDEMPOTENCY_CONFLICT"));
  await assert.rejects(f.mutation("task.create", { project_id: project.project_id, title: "Changed type" }, id), errorCode("E_IDEMPOTENCY_CONFLICT"));
  assert.deepEqual(await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", id), receipts);
  assert.equal((await f.store.all("SELECT * FROM projects WHERE settings_scope IS NOT 'app'")).length, 1);
  const task = await f.mutation("task.create", { project_id: project.project_id, title: "First task", key: "FIRST-1" });
  assert.equal(task.key, "FIRST-1"); assert.equal(task.status, "backlog");
  assert.equal((await f.call("task.list", { project_id: project.project_id })).tasks[0].task_id, task.task_id);
});

test("setup repository registration derives real Git facts, replays before filesystem access, and reuses repository membership", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const files = scratch("kairos-setup-"); t.after(() => files.cleanup());
  const repo = makeRepo(files.dir); const project = await f.mutation("project.create", { name: "Git project" });
  const body = { project_id: project.project_id, path: repo.primary }; const id = uuidv7();
  const first = await f.mutation("project.add_repository", body, id);
  assert.equal(first.added, true); assert.equal(first.created_repository, true);
  const rows = await f.store.all("SELECT * FROM repositories");
  assert.equal(rows[0].machine_id, "setup-test"); assert.equal(rows[0].common_dir, repo.commonDir);
  const again = await f.mutation("project.add_repository", body);
  assert.equal(again.repository_id, first.repository_id); assert.equal(again.added, false);
  // KAI-193: the key other Macs match a clone by comes with the row, and adding it again refreshes it.
  const originUrl = async () => (await f.store.all("SELECT origin_url FROM repositories"))[0].origin_url;
  assert.equal(await originUrl(), null, "no origin remote yet");
  git(repo.primary, "remote", "add", "origin", "git@github.com:Example/App.git");
  await f.mutation("project.add_repository", body);
  assert.equal(await originUrl(), "github.com/example/app");
  git(repo.primary, "remote", "remove", "origin");
  await f.mutation("project.add_repository", body);
  assert.equal(await originUrl(), "github.com/example/app", "a known key is kept when the remote is gone");
  renameSync(repo.primary, join(files.dir, "moved-primary"));
  assert.deepEqual(await f.mutation("project.add_repository", body, id), { ...first, receipt: { ...first.receipt, replayed: true } });
  assert.equal((await f.store.all("SELECT * FROM repositories")).length, 1);
});

test("setup rejects malformed known values and unauthorized writes before touching storage", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t);
  for (const request of [{ ...human, role: "hook" }, { ...human, readonly: true }])
    await assert.rejects(f.mutation("project.create", { name: "Denied" }, uuidv7(), request), errorCode(request.readonly ? "E_PROTOCOL_MAJOR" : "E_ROLE_FORBIDDEN"));
  for (const body of [{}, { name: [] }, { name: " " }, { name: "x", settings_scope: false }])
    await assert.rejects(f.mutation("project.create", body), errorCode("E_INVALID_ARGUMENT"));
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 0);
  assert.equal((await f.store.all("SELECT * FROM projects WHERE settings_scope IS NOT 'app'")).length, 0);
});

test("setup list uses scoped cursors, stable pagination and exact task filters", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const project = await f.mutation("project.create", { name: "Paged" });
  const first = await f.mutation("task.create", { project_id: project.project_id, title: "One" });
  const second = await f.mutation("task.create", { project_id: project.project_id, title: "Two" });
  const page = await f.call("task.list", { project_id: project.project_id, limit: 1 });
  const next = await f.call("task.list", { project_id: project.project_id, limit: 1, cursor: page.next_cursor });
  assert.deepEqual([page.tasks[0].task_id, next.tasks[0].task_id], [first.task_id, second.task_id].sort());
  assert.equal(next.next_cursor, null);
  assert.deepEqual((await f.call("task.list", { project_id: project.project_id, statuses: ["resolved"] })).tasks, []);
  await assert.rejects(f.call("task.list", { limit: 501 }), errorCode("E_INVALID_ARGUMENT"));
  await assert.rejects(f.call("task.list", { statuses: "backlog" }), errorCode("E_INVALID_ARGUMENT"));
  await assert.rejects(f.call("task.list", { cursor: "not-issued" }), errorCode("E_INVALID_ARGUMENT"));
});

test("setup receipt lookup precedes age refusal, and first unreceipted old/future commands write nothing", { timeout: 60_000 }, async (t) => {
  let now = Date.now(); const f = await fixture(t, { now: () => now });
  const id = uuidv7(); const body = { name: "Retained receipt" };
  const original = await f.mutation("project.create", body, id);
  now += 8 * 24 * 3_600_000;
  assert.deepEqual(await f.mutation("project.create", body, id), { ...original, receipt: { ...original.receipt, replayed: true } });
  const conflict = await f.mutation("project.create", { name: "Changed" }, id).then(() => null, (error) => error.error);
  assert.equal(conflict.code, "E_IDEMPOTENCY_CONFLICT"); assert.equal(conflict.details.committed_at, original.receipt.committed_at);
  // Mint canonical UUIDv7 timestamps without moving the global ID generator clock.
  const stamp = (ms, tail) => { const hex = ms.toString(16).padStart(12, "0"); return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${tail}`; };
  await assert.rejects(f.mutation("project.create", { name: "Expired" }, stamp(now - 8 * 24 * 3_600_000, "000000000001")), errorCode("E_COMMAND_EXPIRED"));
  await assert.rejects(f.mutation("project.create", { name: "Future" }, stamp(now + 25 * 3_600_000, "000000000002")), errorCode("E_INVALID_ARGUMENT"));
  assert.equal((await f.store.all("SELECT * FROM projects WHERE settings_scope IS NOT 'app'")).length, 1);
  assert.equal((await f.store.all("SELECT * FROM command_receipts")).length, 1);
});

test("concurrent setup duplicates serialize to one domain effect and one original receipt", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const id = uuidv7();
  const results = await Promise.all(Array.from({ length: 4 }, () => f.mutation("project.create", { name: "Concurrent" }, id)));
  assert.equal(results.filter((row) => !row.receipt.replayed).length, 1);
  assert.ok(results.every((row) => row.project_id === results[0].project_id));
  assert.equal((await f.store.all("SELECT * FROM projects WHERE settings_scope IS NOT 'app'")).length, 1);
  assert.equal((await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", id)).length, 1);
  assert.equal((await f.store.all("SELECT * FROM events WHERE command_id = ?", id)).length, 1);
});

test("a writer conflict after stale reader prechecks returns original receipt provenance across independent setup sources", { timeout: 60_000 }, async (t) => {
  const f = await fixture(t); const id = uuidv7();
  const winner = await f.mutation("project.create", { name: "Writer winner" }, id);
  const originalRows = await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", id);
  const originalEvents = await f.store.all("SELECT * FROM events WHERE command_id = ?", id);
  let staleReceipt = true, staleOperation = true, writerConflicts = 0;
  const stale = {
    async query(name, params) {
      if (params?.command_id === id && name === "receipt.get" && staleReceipt) { staleReceipt = false; return null; }
      if (params?.command_id === id && name === "launch.by_command" && staleOperation) { staleOperation = false; return null; }
      return f.store.storage.query(name, params);
    },
    async command(...args) {
      try { return await f.store.storage.command(...args); }
      catch (error) { if (error.code === "S_CONFLICT") writerConflicts += 1; throw error; }
    },
  };
  // A second source has an independent local serializer and deliberately stale
  // prechecks. The real shared writer still admits exactly one command effect.
  const other = storageSetupSource(stale, { machineId: "setup-test", gitPath: "/usr/bin/git", env: process.env });
  const refused = await other.mutate("task.create", { command_id: id, project_id: winner.project_id, title: "Conflicting producer" }, "cli").then(() => null, (error) => error.error);
  assert.equal(writerConflicts, 1, "exercise the actual writer S_CONFLICT path, not reader conflict handling");
  assert.equal(staleReceipt, false); assert.equal(staleOperation, false);
  assert.equal(refused.code, "E_IDEMPOTENCY_CONFLICT");
  assert.deepEqual(refused.details, { committed_at: winner.receipt.committed_at });
  assert.equal(Object.hasOwn(refused.details, "receipt"), false, "no invented receipt on a conflict refusal");
  assert.deepEqual(await f.store.all("SELECT * FROM command_receipts WHERE command_id = ?", id), originalRows);
  assert.deepEqual(await f.store.all("SELECT * FROM events WHERE command_id = ?", id), originalEvents);
  assert.equal((await f.store.all("SELECT * FROM projects WHERE settings_scope IS NOT 'app'")).length, 1);
  assert.equal((await f.store.all("SELECT * FROM tasks")).length, 0);
});
