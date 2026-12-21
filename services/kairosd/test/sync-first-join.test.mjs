// KAI-193 L7 bug B: what a Mac that joins parked as "constraint" on its first real run. The usage
// mirror dropped the revision from its key, and conflict rows travelled without their columns.
import { test } from "node:test";
import assert from "node:assert/strict";
import { captureSpecs } from "../dist/sync/registry.js";
import { SYNC_FILES_TABLES } from "../dist/sync/files/service.js";
import { PEER_SYNC_TABLES } from "../dist/remote/peer/sync-tables.js";
import { TestHost, linkPair } from "./sync-helpers.mjs";

const parks = (h) => [
  ...h.db.prepare("SELECT c.table_name, p.reason, p.detail FROM sync_pending p JOIN sync_changes c ON c.origin_host_id = p.origin_host_id AND c.origin_seq = p.origin_seq").all(),
  ...h.db.prepare("SELECT table_name, reason, detail FROM sync_pending_rows").all(),
];
const usage = (h, id, revision, taskId, characters = 10) =>
  h.db
    .prepare("INSERT INTO usage_events (id, revision, ts, source, component, task_id, characters, estimated_input_tokens, estimate_method) VALUES (?, ?, 1, 'adapter', 'prompt', ?, ?, 1, 'chars/4')")
    .run(id, revision, taskId, characters);
const mirrored = (h, host) =>
  h.db.prepare("SELECT id, revision, characters FROM peer_usage_events WHERE host_id = ? ORDER BY id").all(host.hostId).map((r) => `${r.id} r${r.revision} ${r.characters}`);
const conflictRow = (h, id, projectId) =>
  h.db
    .prepare(
      `INSERT INTO sync_file_conflicts (id, file_id, project_id, scope, owner_id, path, copy_path, kept_sha256, kept_hlc, kept_origin, copy_sha256, copy_hlc, copy_origin, created_at, created_by)
       VALUES (?, 'f', ?, 'project', ?, 'plan.md', 'plan (copy).md', 'k', 'kh', 'ko', 'c', 'ch', 'co', 7, 'me')`,
    )
    .run(id, projectId, projectId);
const conflicts = (h) => h.db.prepare("SELECT * FROM sync_file_conflicts ORDER BY id").all();
const registerFiles = async (h) => {
  for (const spec of SYNC_FILES_TABLES) h.engine.registerTable(spec);
  await h.engine.registered();
};
const sync = async (...hosts) => {
  for (let i = 0; i < 2; i += 1) for (const h of hosts) await h.engine.syncNow();
};

test("L7 B: every revision of a usage event reaches a joining Mac, live and by snapshot, again and through a relay", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Node" });
  const c = await TestHost.create({ label: "Mac Mini" });
  try {
    const p = a.createProject("Usage");
    const t = a.createTask(p.project_id, "t");
    usage(a, "u1", 1, t.task_id, 10);
    usage(a, "u1", 2, t.task_id, 20);
    usage(a, "u2", 1, t.task_id, 30);
    const ab = linkPair(a, b);
    await ab.connect();
    await b.engine.addProject(p.project_id);
    assert.deepEqual(parks(b), []);
    usage(a, "u1", 3, t.task_id, 40);
    await sync(a, b);
    const expected = ['["u1",1] r1 10', '["u1",2] r2 20', '["u1",3] r3 40', '["u2",1] r1 30'];
    assert.deepEqual(mirrored(b, a), expected);
    // The same rows again (a resnapshot) change nothing.
    await b.engine.addProject(p.project_id);
    assert.deepEqual(parks(b), []);
    assert.deepEqual(mirrored(b, a), expected);
    ab.cut();
    // A third Mac gets A's rows from B alone.
    const bc = linkPair(b, c);
    await bc.connect();
    await c.engine.addProject(p.project_id);
    assert.deepEqual(parks(c), []);
    assert.deepEqual(mirrored(c, a), expected);
    bc.cut();
  } finally {
    for (const h of [a, b, c]) await h.close();
  }
});

test("L7 B: a conflict row syncs whole, live and by snapshot, and so does resolving it", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Node" });
  try {
    await registerFiles(a);
    await registerFiles(b);
    const p = a.createProject("Files");
    conflictRow(a, "before", p.project_id);
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    conflictRow(a, "live", p.project_id);
    await sync(a, b);
    assert.deepEqual(parks(b), []);
    assert.equal(conflicts(b).length, 2);
    assert.deepEqual(conflicts(b), conflicts(a));
    a.db.prepare("UPDATE sync_file_conflicts SET resolved_at = 9 WHERE id = 'live'").run();
    await sync(a, b);
    assert.deepEqual(conflicts(b), conflicts(a));
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("L7 B: a Mac that already parked these rows clears all of them after the update", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  let b = await TestHost.create({ label: "Node" });
  try {
    // Both run the old build: conflict rows carry no columns.
    const old = SYNC_FILES_TABLES.map((s) => (s.table === "sync_file_conflicts" ? { ...s, fields: [] } : s));
    for (const h of [a, b]) {
      for (const spec of old) h.engine.registerTable(spec);
      await h.engine.registered();
    }
    const p = a.createProject("Old");
    const t = a.createTask(p.project_id, "t");
    conflictRow(a, "by-snapshot", p.project_id);
    let link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    conflictRow(a, "by-log", p.project_id);
    for (let i = 0; i < 450; i += 1) usage(a, `u${String(i).padStart(3, "0")}`, 1, t.task_id, i);
    usage(a, "u000", 2, t.task_id, 1000);
    await sync(a, b);
    link.cut();
    // The old mirror: bare ids, one revision each, and every row the old build could not place parked.
    b.db.exec("DELETE FROM peer_usage_events WHERE id <> '[\"u001\",1]' AND id <> 'u001'");
    b.db.exec("UPDATE peer_usage_events SET id = 'u001'");
    b.db.exec("DELETE FROM sync_pending WHERE (origin_host_id, origin_seq) IN (SELECT origin_host_id, origin_seq FROM sync_changes WHERE table_name = 'usage_events')");
    b.db.exec(`INSERT INTO sync_pending (origin_host_id, origin_seq, reason, detail, attempts, parked_at)
      SELECT origin_host_id, origin_seq, 'constraint', 'UNIQUE constraint failed: peer_usage_events.host_id, peer_usage_events.id', 1, 1 FROM sync_changes WHERE table_name = 'usage_events'`);
    assert.ok(parks(b).filter((r) => r.table_name === "sync_file_conflicts").length >= 2, "both conflict rows parked");

    b = await TestHost.reopen(b);
    assert.equal(parks(b).filter((r) => r.table_name === "usage_events").length, 0, "the start retries every park, not only the first 200");
    assert.equal(mirrored(b, a).length, 451);
    assert.ok(!mirrored(b, a).some((r) => r.startsWith("u001 ")), "the old bare id took the new form instead of staying as a duplicate");

    await registerFiles(a);
    await registerFiles(b);
    link = linkPair(a, b);
    await link.connect();
    await sync(a, b);
    assert.deepEqual(parks(b), []);
    assert.deepEqual(conflicts(b), conflicts(a));
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("L7 B: every synced table names its columns, and one that does not is refused", async () => {
  for (const spec of [...SYNC_FILES_TABLES, ...PEER_SYNC_TABLES].filter((s) => s.class === "shared" || s.class === "owned")) assert.ok(spec.fields?.length > 0, spec.table);
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const columns = a.db.prepare("SELECT name FROM pragma_table_info('sync_file_conflicts') WHERE pk = 0 ORDER BY name").all().map((r) => r.name);
    assert.deepEqual([...SYNC_FILES_TABLES.find((s) => s.table === "sync_file_conflicts").fields].sort(), columns);
  } finally {
    await a.close();
  }
  assert.throws(() => captureSpecs([{ table: "x", class: "shared", primaryKey: ["id"] }]), /x names no columns/);
});
