// KAI-193 L3 (M21 section 7, criterion M21-C6): two in-process hosts, each with its own temp support
// directory and real M5 storage (migrations plus this lane's 0026), syncing files through a fake M21
// engine and fake peer links. The fake engine stands in for L1: it copies `sync_files` and
// `sync_file_conflicts` rows between the two databases with per-row last-writer-wins by HLC and calls
// onApplied, the way L1's apply does. The fake links stand in for L2: `sync.blob.get` on one host
// calls the other host's service. Nothing here touches the live kairosd, the network, or a real Mac.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync, readdirSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { SyncFilesService } from "../dist/sync/files/service.js";
import { fileId } from "../dist/sync/files/paths.js";
import { openIdentityStore } from "./identity-helpers.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const closers = [];
after(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** One logical clock both fake engines share, so "later" in a test is a later HLC. */
let tick = 1_797_030_000_000;
const SYNC_COLUMNS = ["id", "scope", "owner_id", "project_id", "path", "sha256", "size", "hlc", "origin_host_id", "deleted", "base_sha256"];

class FakeEngine {
  constructor(hostId) {
    this.id = hostId;
    this.counter = 0;
    this.applied = new Map();
    this.keyChanged = [];
  }
  hostId() {
    return this.id;
  }
  now() {
    tick += 1;
    return `${String(tick).padStart(13, "0")}-${String(++this.counter).padStart(6, "0")}-${this.id}`;
  }
  registerTable() {}
  setConflictProvider(provider) {
    this.conflicts = provider;
  }
  onApplied(table, cb) {
    const list = this.applied.get(table) ?? [];
    list.push(cb);
    this.applied.set(table, list);
    return () => list.splice(list.indexOf(cb), 1);
  }
  onTaskKeyChanged(cb) {
    this.keyChanged.push(cb);
    return () => {};
  }
  fire(table, change) {
    for (const cb of this.applied.get(table) ?? []) cb(null, change);
  }
}

async function host(name, hostId) {
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  const engine = new FakeEngine(hostId);
  const peers = [];
  const reindexed = [];
  const traces = [];
  const service = new SyncFilesService({
    support: store.dir,
    storage: store.storage,
    engine,
    links: { onPeer: () => () => {}, peers: () => peers },
    enabled: () => true,
    keepAllEvidence: () => false,
    reindex: (relative) => reindexed.push(relative),
    hostLabel: () => name,
    trace: (event, detail) => traces.push({ event, ...detail }),
    manual: true,
  });
  service.start();
  const h = { name, hostId, store, engine, service, peers, reindexed, traces, support: store.dir };
  closers.push(async () => {
    await service.close();
    await store.close();
  });
  return h;
}

/** Peer links both ways: each host's sync.blob.get is the other host's service. */
function link(a, b) {
  const handle = (target) => ({
    hostId: target.hostId,
    label: target.name,
    request: async (type, body) => {
      assert.equal(type, "sync.blob.get");
      return target.service.blobChunk(body.sha256, body.offset ?? 0, body.length);
    },
    onPush: () => () => {},
    closed: new Promise(() => {}),
  });
  a.peers.push(handle(b));
  b.peers.push(handle(a));
}

/** The same project and task on both hosts (L1 syncs these rows; the test copies them). */
async function seedShared(a, b) {
  const project = await a.store.run("project.create", { name: "Sync" });
  const task = await a.store.run("task.create", { project_id: project.project_id, title: "Files" });
  for (const table of ["projects", "tasks"]) {
    const id = table === "projects" ? project.project_id : task.task_id;
    const [row] = await a.store.all(`SELECT * FROM ${table} WHERE id = ?`, id);
    const cols = Object.keys(row);
    await b.store.sql(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((c) => row[c]));
  }
  const [{ key }] = await a.store.all("SELECT key FROM tasks WHERE id = ?", task.task_id);
  return { projectId: project.project_id, taskId: task.task_id, key };
}

/** One direction of the fake engine's exchange: every row `from` holds that `to` lacks or holds older. */
async function deliver(from, to) {
  const rows = await from.store.all(`SELECT ${SYNC_COLUMNS.join(", ")} FROM sync_files`);
  for (const row of rows) {
    const [mine] = await to.store.all("SELECT hlc FROM sync_files WHERE id = ?", row.id);
    if (mine !== undefined && mine.hlc >= row.hlc) continue;
    await to.store.sql(
      `INSERT INTO sync_files (${SYNC_COLUMNS.join(", ")}) VALUES (${SYNC_COLUMNS.map(() => "?").join(", ")})
       ON CONFLICT (id) DO UPDATE SET ${SYNC_COLUMNS.filter((c) => c !== "id").map((c) => `${c} = excluded.${c}`).join(", ")}`,
      ...SYNC_COLUMNS.map((c) => row[c]),
    );
    to.engine.fire("sync_files", { table: "sync_files", rowId: row.id, op: "upsert", fields: row, hlc: row.hlc, originHostId: row.origin_host_id });
  }
  const conflicts = await from.store.all("SELECT * FROM sync_file_conflicts");
  for (const c of conflicts) {
    const cols = Object.keys(c);
    await to.store.sql(
      `INSERT INTO sync_file_conflicts (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT (id) DO UPDATE SET resolved_at = coalesce(sync_file_conflicts.resolved_at, excluded.resolved_at)`,
      ...cols.map((k) => c[k]),
    );
  }
  await to.service.idle();
}

/** Until both directions deliver nothing new (at most 6 rounds). */
async function converge(a, b) {
  for (let i = 0; i < 6; i += 1) {
    const before = JSON.stringify([await a.store.all("SELECT id, hlc FROM sync_files ORDER BY id"), await b.store.all("SELECT id, hlc FROM sync_files ORDER BY id")]);
    await deliver(a, b);
    await deliver(b, a);
    const afterRound = JSON.stringify([await a.store.all("SELECT id, hlc FROM sync_files ORDER BY id"), await b.store.all("SELECT id, hlc FROM sync_files ORDER BY id")]);
    if (before === afterRound) return;
  }
}

const write = (h, relative, text) => {
  mkdirSync(join(h.support, relative, ".."), { recursive: true });
  writeFileSync(join(h.support, relative), text);
};
const read = (h, relative) => readFileSync(join(h.support, relative), "utf8");
const manifest = (h) => h.store.all("SELECT id, path, sha256, hlc, deleted, base_sha256, origin_host_id FROM sync_files ORDER BY id");

async function pair() {
  const a = await host("MacBook", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001");
  const b = await host("Mac Mini", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002");
  link(a, b);
  const shared = await seedShared(a, b);
  return { a, b, ...shared };
}

test("one side edits: the file and the user scope reach the other host, and the index hook sees each write", async () => {
  const { a, b, key, projectId } = await pair();
  write(a, `tasks/${key}/plan.md`, "# Plan\n");
  write(a, `projects/${projectId}/prd.md`, "# PRD\n");
  write(a, "user/data.md", "- likes tea\n");
  const report = await a.service.scan();
  assert.equal(report.recorded, 3);
  await converge(a, b);
  assert.equal(read(b, `tasks/${key}/plan.md`), "# Plan\n");
  assert.equal(read(b, `projects/${projectId}/prd.md`), "# PRD\n");
  assert.equal(read(b, "user/data.md"), "- likes tea\n");
  assert.ok(b.reindexed.includes(`tasks/${key}/plan.md`), "M21 section 4: rebuilt indexes hear about synced writes");
  // B edits, A takes it.
  write(b, `tasks/${key}/plan.md`, "# Plan v2\n");
  await b.service.scan();
  await converge(a, b);
  assert.equal(read(a, `tasks/${key}/plan.md`), "# Plan v2\n");
  // A deletes, B deletes.
  rmSync(join(a.support, "user/data.md"));
  await a.service.scan();
  await converge(a, b);
  assert.equal(existsSync(join(b.support, "user/data.md")), false);
  assert.deepEqual(await manifest(a), await manifest(b), "both manifests converge");
});

test("M21-C6: a file edited on both sides keeps the later edit at the path, saves the other as a conflict copy, and raises one attention item", async () => {
  const { a, b, key, taskId, projectId } = await pair();
  const rel = `tasks/${key}/design.md`;
  write(a, rel, "status: draft\n");
  await a.service.scan();
  await converge(a, b);
  write(a, rel, "status: approved by A\n");
  await a.service.scan(); // earlier HLC
  write(b, rel, "status: rejected by B\n");
  await b.service.scan(); // later HLC: B keeps the path
  await converge(a, b);
  for (const h of [a, b]) assert.equal(read(h, rel), "status: rejected by B\n", `${h.name} keeps the later edit`);
  const copies = readdirSync(join(a.support, "tasks", key)).filter((n) => n.includes(".conflict-"));
  assert.equal(copies.length, 1, `one copy: ${copies}`);
  assert.match(copies[0], /^design\.conflict-MacBook-\d{4}-\d{2}-\d{2}\.md$/);
  for (const h of [a, b]) assert.equal(read(h, `tasks/${key}/${copies[0]}`), "status: approved by A\n", `${h.name} has A's version as the copy`);
  const conflicts = await a.service.conflicts({ project_id: projectId });
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].kept_origin, b.hostId);
  assert.equal(conflicts[0].copy_origin, a.hostId);
  assert.equal((await b.service.conflicts({ project_id: projectId })).length, 1, "the conflict row syncs");
  assert.equal(a.engine.conflicts.conflictCount(projectId), 1, "L1's sync.status reads the count through the provider");
  const attention = await a.store.all("SELECT scope, task_id, kind, summary, notice_json FROM attention WHERE channel = 'sync:files'");
  assert.equal(attention.length, 1, "exactly one attention item, on the host that merged");
  assert.equal(attention[0].task_id, taskId);
  const notice = JSON.parse(attention[0].notice_json);
  assert.match(notice.body, /Kept Mac Mini's version/);
  assert.match(notice.body, new RegExp(copies[0].replaceAll(".", "\\.")));
  assert.equal((await b.store.all("SELECT 1 FROM attention WHERE channel = 'sync:files'")).length, 0);
  // Deleting the copy resolves the conflict on both hosts.
  rmSync(join(b.support, "tasks", key, copies[0]));
  await b.service.scan();
  await converge(a, b);
  assert.equal(existsSync(join(a.support, "tasks", key, copies[0])), false);
  assert.equal((await a.service.conflicts({ project_id: projectId })).length, 0);
  assert.equal((await b.service.conflicts({ project_id: projectId })).length, 0);
  const status = await a.service.status(projectId);
  assert.deepEqual(status.projects, [], "nothing pending, no open conflict");
});

test("M21-C6: an append on both sides keeps the base, then each side's lines in HLC order, on both hosts", async () => {
  const { a, b, key } = await pair();
  const rel = `tasks/${key}/agent-log.md`;
  write(a, rel, "# Log\n- start\n");
  await a.service.scan();
  await converge(a, b);
  write(a, rel, "# Log\n- start\n- A: built the store\n");
  await a.service.scan();
  write(b, rel, "# Log\n- start\n- B: wrote the tests\n");
  await b.service.scan();
  await converge(a, b);
  const expected = "# Log\n- start\n- A: built the store\n- B: wrote the tests\n";
  assert.equal(read(a, rel), expected);
  assert.equal(read(b, rel), expected);
  assert.equal(readdirSync(join(a.support, "tasks", key)).filter((n) => n.includes(".conflict-")).length, 0, "no conflict copy for an append");
  assert.deepEqual(await manifest(a), await manifest(b));
  const [row] = await a.store.all("SELECT sha256 FROM sync_files WHERE id = ?", fileId("task", (await a.store.all("SELECT id FROM tasks"))[0].id, "agent-log.md"));
  assert.equal(row.sha256, sha(Buffer.from(expected)));
});

test("M21 section 7: a file over 1 MB is fetched only when asked for, in chunks, and verified", async () => {
  const { a, b, key, projectId, taskId } = await pair();
  const rel = `tasks/${key}/evidence/recording.bin`;
  const big = Buffer.alloc(2_500_000);
  for (let i = 0; i < big.length; i += 1) big[i] = (i * 31 + 7) & 0xff;
  mkdirSync(join(a.support, "tasks", key, "evidence"), { recursive: true });
  writeFileSync(join(a.support, rel), big);
  write(a, `tasks/${key}/evidence/small.md`, "small\n");
  await a.service.scan();
  await converge(a, b);
  assert.equal(read(b, `tasks/${key}/evidence/small.md`), "small\n", "small files arrive at once");
  assert.equal(existsSync(join(b.support, rel)), false, "the large file waits");
  const status = await b.service.status(projectId);
  assert.deepEqual(status.projects, [{ project_id: projectId, eager_files: 0, eager_bytes: 0, lazy_files: 1, lazy_bytes: big.length, conflicts: 0 }]);
  const id = fileId("task", taskId, "evidence/recording.bin");
  const outcome = await b.service.fetchNow(id);
  assert.deepEqual(outcome, { file_id: id, state: "fetched", detail: null });
  assert.ok(readFileSync(join(b.support, rel)).equals(big));
  assert.deepEqual((await b.service.status(projectId)).projects, []);
  assert.equal(existsSync(join(b.support, "artifacts", "sha256", sha(big).slice(0, 2), sha(big))), false, "large blobs are not kept twice");
  // Fetch now with no peer that has it answers failed, not an error.
  const lone = await host("Lone", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c003");
  assert.equal((await lone.service.fetchNow(id)).state, "unknown");
});

// Key renames (M21 section 5.3) run on L1's real engine: sync-files-l1.test.mjs. Here the
// capture guard rightly refuses any key change outside L1's rename path.

test("a missing task folder is never read as its files being deleted", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/plan.md`, "# Plan\n");
  await a.service.scan();
  await converge(a, b);
  rmSync(join(b.support, "tasks", key), { recursive: true });
  const report = await b.service.scan();
  assert.equal(report.recorded, 0);
  assert.equal((await b.store.all("SELECT 1 FROM sync_files WHERE deleted = 1")).length, 0);
});

test("the watcher path: a hinted file is recorded without a full scan, and sync off does nothing", async () => {
  const { a, key } = await pair();
  write(a, `tasks/${key}/plan.md`, "# Plan\n");
  a.service.hint(`tasks/${key}/plan.md`);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await a.service.idle();
  assert.equal((await a.store.all("SELECT 1 FROM sync_files")).length, 1);
  const off = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  const service = new SyncFilesService({ support: off.dir, storage: off.storage, engine: new FakeEngine("off"), links: null, enabled: () => false, keepAllEvidence: () => false, manual: true });
  service.start();
  write({ support: off.dir }, "user/data.md", "x\n");
  const report = await service.scan();
  assert.equal(report.files, 0);
  assert.equal((await off.all("SELECT 1 FROM sync_files")).length, 0);
  await service.close();
  await off.close();
});

test("M21 section 7: opening a large synced file (files-api beforeRead) fetches it first", async () => {
  const { a, b, key } = await pair();
  const rel = `tasks/${key}/evidence/shot.png`;
  const big = Buffer.alloc(1_200_000, 7);
  mkdirSync(join(a.support, "tasks", key, "evidence"), { recursive: true });
  writeFileSync(join(a.support, rel), big);
  await a.service.scan();
  await converge(a, b);
  assert.equal(existsSync(join(b.support, rel)), false);
  await b.service.ensureLocal(join(b.support, rel));
  assert.ok(readFileSync(join(b.support, rel)).equals(big));
  await b.service.ensureLocal(join(b.support, "logs", "kairosd.log")); // outside the synced roots: nothing, no throw
});

test("the FSEvents watcher (not manual) records an editor's save within seconds", async () => {
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  const service = new SyncFilesService({ support: store.dir, storage: store.storage, engine: new FakeEngine("0193a6f0-7c1e-7d2a-9b3c-4d5e6f70d004"), links: null, enabled: () => true, keepAllEvidence: () => false });
  closers.push(async () => {
    await service.close();
    await store.close();
  });
  const reported = [];
  const hint = service.hint.bind(service);
  service.hint = (relative) => {
    reported.push(relative);
    hint(relative);
  };
  mkdirSync(join(store.dir, "user"), { recursive: true });
  service.start();
  await service.idle(); // the start scan
  // macOS may start listening a few milliseconds after start() returns, and reports nothing that was
  // saved before. So save only once it has reported something: a temp file, which never syncs.
  for (let i = 0; i < 100 && !reported.includes("user/.probe.tmp"); i += 1) {
    writeFileSync(join(store.dir, "user", ".probe.tmp"), String(i));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(reported.includes("user/.probe.tmp"), "the watcher listens within 5 seconds");
  await service.idle(); // the temp file's own events
  writeFileSync(join(store.dir, "user", "data.md"), "- saved by an editor\n");
  const deadline = Date.now() + 10_000;
  let rows = [];
  while (Date.now() < deadline && rows.length === 0) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await service.idle();
    rows = await store.all("SELECT path, size FROM sync_files");
  }
  assert.deepEqual(rows, [{ path: "data.md", size: 21 }]);
  assert.ok(reported.includes("user/data.md"), "the watcher reported the save itself");
});

test("L2's onSettings: turning sync.enabled on starts the watcher and a first scan at once", async () => {
  const store = await openIdentityStore({ modules: [SYNC_FILES_HANDLER_MODULE] });
  let enabled = false;
  const listeners = new Set();
  const service = new SyncFilesService({
    support: store.dir, storage: store.storage, engine: new FakeEngine("0193a6f0-7c1e-7d2a-9b3c-4d5e6f70f006"), links: null,
    enabled: () => enabled, keepAllEvidence: () => false,
    onSettings: (cb) => (listeners.add(cb), () => listeners.delete(cb)),
  });
  closers.push(async () => {
    await service.close();
    await store.close();
  });
  mkdirSync(join(store.dir, "user"), { recursive: true });
  writeFileSync(join(store.dir, "user", "data.md"), "- before sync\n");
  service.start();
  await service.idle();
  assert.equal((await store.all("SELECT 1 FROM sync_files")).length, 0, "off: nothing recorded");
  enabled = true;
  const started = Date.now();
  for (const cb of listeners) cb();
  await service.idle();
  assert.equal((await store.all("SELECT path FROM sync_files")).length, 1);
  assert.ok(Date.now() - started < 5_000, "no 30 s poll wait");
  service.close();
  assert.equal(listeners.size, 0, "close unsubscribes");
});

/** R3 B1: while B fetches a blob from A, `during()` runs once on B (an agent appending, say). */
function duringFetch(b, during) {
  const peer = b.peers[0];
  const request = peer.request;
  let fired = false;
  peer.request = async (type, body) => {
    if (!fired) {
      fired = true;
      await during();
    }
    return request(type, body);
  };
}

test("R3 B1: take_remote never overwrites an append made while the remote version was fetched", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/agent-log.md`, "- start\n");
  await a.service.scan();
  await converge(a, b);
  assert.equal(read(b, `tasks/${key}/agent-log.md`), "- start\n");
  write(a, `tasks/${key}/agent-log.md`, "- start\n- from A\n");
  await a.service.scan();
  duringFetch(b, async () => appendFileSync(join(b.support, `tasks/${key}/agent-log.md`), "- appended on B during the fetch\n"));
  await converge(a, b);
  await b.service.scan();
  await converge(a, b);
  for (const h of [a, b]) assert.equal(read(h, `tasks/${key}/agent-log.md`), "- start\n- from A\n- appended on B during the fetch\n", h.name);
});

test("R3 B1: a merge never overwrites an append made while the remote version was fetched", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/agent-log.md`, "- start\n");
  await a.service.scan();
  await converge(a, b);
  write(a, `tasks/${key}/agent-log.md`, "- start\n- from A\n");
  await a.service.scan();
  write(b, `tasks/${key}/agent-log.md`, "- start\n- from B\n");
  await b.service.scan();
  duringFetch(b, async () => appendFileSync(join(b.support, `tasks/${key}/agent-log.md`), "- appended on B during the fetch\n"));
  duringFetch(a, async () => {});
  await converge(a, b);
  await a.service.scan();
  await b.service.scan();
  await converge(a, b);
  const text = read(b, `tasks/${key}/agent-log.md`);
  for (const line of ["- start", "- from A", "- from B", "- appended on B during the fetch"]) assert.ok(text.includes(`${line}\n`), `B kept ${line}: ${JSON.stringify(text)}`);
  assert.equal(read(a, `tasks/${key}/agent-log.md`), text, "both Macs end with the same text");
});

test("R3 M1: a peer row whose owner or id would leave the scope folder is never written or read", async () => {
  const { a, b, projectId } = await pair();
  write(a, `projects/${projectId}/note.md`, "# note\n");
  await a.service.scan();
  const [row] = await a.store.all(`SELECT ${SYNC_COLUMNS.join(", ")} FROM sync_files`);
  const outside = join(b.support, "..", "escaped.md");
  rmSync(outside, { force: true });
  // A hostile peer's rows: a project owner that climbs out, and a row id that names another path.
  const hostile = [
    { ...row, id: "f".repeat(32), owner_id: "../..", path: "escaped.md" },
    { ...row, id: row.id, path: "other.md" },
  ];
  for (const r of hostile) {
    await b.store.sql(`INSERT INTO sync_files (${SYNC_COLUMNS.join(", ")}) VALUES (${SYNC_COLUMNS.map(() => "?").join(", ")})`, ...SYNC_COLUMNS.map((c) => r[c]));
    b.engine.fire("sync_files", { table: "sync_files", rowId: r.id, op: "upsert", fields: r, hlc: r.hlc, originHostId: r.origin_host_id });
    await b.service.idle();
    await b.store.sql("DELETE FROM sync_files WHERE id = ?", r.id);
  }
  await b.service.scan();
  assert.equal(existsSync(outside), false, "nothing written outside <support>");
  assert.equal(existsSync(join(b.support, "projects", projectId, "other.md")), false, "a row id must match its scope, owner and path");
});

test("R3 M2: a symlinked folder inside a scope is never written, deleted or published through", async () => {
  const { a, b, projectId } = await pair();
  write(a, `projects/${projectId}/docs/plan.md`, "# A's plan\n");
  write(a, `projects/${projectId}/docs/old.md`, "# old\n");
  await a.service.scan();
  await converge(a, b);
  // On B, docs/ becomes a symlink to a folder outside <support> holding files of the same names.
  const target = mkdtempSync(join(tmpdir(), "kairos-sync-outside-"));
  writeFileSync(join(target, "plan.md"), "# outside plan\n");
  writeFileSync(join(target, "old.md"), "# outside old\n");
  writeFileSync(join(target, "secret.md"), "# outside secret\n");
  rmSync(join(b.support, "projects", projectId, "docs"), { recursive: true });
  symlinkSync(target, join(b.support, "projects", projectId, "docs"));
  write(a, `projects/${projectId}/docs/plan.md`, "# A's plan, edited\n");
  rmSync(join(a.support, "projects", projectId, "docs", "old.md"));
  await a.service.scan();
  await converge(a, b);
  await b.service.scan();
  await converge(a, b);
  assert.equal(readFileSync(join(target, "plan.md"), "utf8"), "# outside plan\n", "not written through the link");
  assert.equal(existsSync(join(target, "old.md")), true, "not deleted through the link");
  const published = (await a.store.all("SELECT path FROM sync_files WHERE deleted = 0")).map((r) => r.path);
  assert.equal(published.includes("docs/secret.md"), false, "outside files are not published");
  assert.equal(read(a, `projects/${projectId}/docs/plan.md`), "# A's plan, edited\n", "A keeps its own edit");
  rmSync(target, { recursive: true, force: true });
});

test("R3 M3: a merge whose record failed is not merged again into a duplicate", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/agent-log.md`, "- start\n");
  await a.service.scan();
  await converge(a, b);
  write(a, `tasks/${key}/agent-log.md`, "- start\n- from A\n");
  await a.service.scan();
  write(b, `tasks/${key}/agent-log.md`, "- start\n- from B\n");
  // B's own edit is unrecorded; its merge writes the file, then the record fails once (a crash).
  const apply = b.store.storage.apply.bind(b.store.storage);
  let failed = false;
  b.store.storage.apply = async (name, args) => {
    if (name === "sync_files.record" && !failed) {
      failed = true;
      throw new Error("writer gone (test)");
    }
    return apply(name, args);
  };
  await converge(a, b);
  assert.equal(failed, true, "the merge's record failed once");
  await b.service.scan();
  await converge(a, b);
  for (const h of [a, b]) assert.equal(read(h, `tasks/${key}/agent-log.md`), "- start\n- from A\n- from B\n", h.name);
});

test("R3 N1: a line deleted on one Mac while the other appends is a conflict copy plus attention, never silently undone", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/notes.md`, "- a\n- b\n");
  await a.service.scan();
  await converge(a, b);
  write(a, `tasks/${key}/notes.md`, "- a\n- b\n- c\n");
  await a.service.scan();
  write(b, `tasks/${key}/notes.md`, "- a\n");
  await b.service.scan();
  await converge(a, b);
  await a.service.scan();
  await b.service.scan();
  await converge(a, b);
  const conflicts = await b.store.all("SELECT path, copy_path FROM sync_file_conflicts");
  assert.equal(conflicts.length, 1, "one conflict row names both versions");
  const versions = [read(b, `tasks/${key}/notes.md`), read(b, `tasks/${key}/${conflicts[0].copy_path}`)].sort();
  assert.deepEqual(versions, ["- a\n", "- a\n- b\n- c\n"], "both versions are kept, one at the path and one as the copy");
  const items = [...(await a.store.all("SELECT 1 FROM attention WHERE channel = 'sync:files'")), ...(await b.store.all("SELECT 1 FROM attention WHERE channel = 'sync:files'"))];
  assert.equal(items.length, 1, "one attention item, on the Mac that merged");
});

test("R3 m2: Plan.md on one Mac and plan.md on the other are one row; neither text is lost", async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/Plan.md`, "# from A\n");
  await a.service.scan();
  write(b, `tasks/${key}/plan.md`, "# from B\n");
  await b.service.scan();
  await converge(a, b);
  await a.service.scan();
  await b.service.scan();
  await converge(a, b);
  for (const h of [a, b]) {
    const rows = await h.store.all("SELECT path FROM sync_files WHERE deleted = 0 AND path NOT LIKE '%conflict%'");
    assert.equal(rows.length, 1, `${h.name}: one row for the two spellings`);
    const texts = readdirSync(join(h.support, "tasks", key)).map((n) => read(h, `tasks/${key}/${n}`)).sort();
    assert.deepEqual(texts, ["# from A\n", "# from B\n"], `${h.name}: both texts kept (one as a conflict copy)`);
  }
});

/** Linux disks keep `Plan.md` and `plan.md` apart; a Mac's disk does not, so these cases cannot arise there. */
const oneNameOneFile = (() => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-case-"));
  writeFileSync(join(dir, "a"), "");
  const same = existsSync(join(dir, "A"));
  rmSync(dir, { recursive: true });
  return same ? "this disk treats Plan.md and plan.md as one file" : false;
})();
const names = (h, key) => readdirSync(join(h.support, "tasks", key)).sort();

test("KAI-240: one host holds Plan.md and plan.md: one stays, the other becomes a synced conflict copy with one notice", { skip: oneNameOneFile }, async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/Plan.md`, "# capital\n");
  write(a, `tasks/${key}/plan.md`, "# small\n");
  await a.service.scan();
  await a.service.idle();
  await converge(a, b);
  for (const h of [a, b]) {
    const [copy, kept] = names(h, key);
    assert.match(copy, /^Plan\.conflict-MacBook-\d{4}-\d{2}-\d{2}\.md$/, `${h.name}: the copy`);
    assert.equal(kept, "plan.md", `${h.name}: the lowercase spelling stays at the path`);
    assert.equal(names(h, key).length, 2);
    assert.equal(read(h, `tasks/${key}/${copy}`), "# capital\n");
    assert.equal(read(h, `tasks/${key}/plan.md`), "# small\n");
    const conflicts = await h.service.conflicts({});
    assert.equal(conflicts.length, 1, `${h.name}: one conflict recorded`);
    assert.deepEqual([conflicts[0].path, conflicts[0].copy_path], ["plan.md", copy]);
  }
  const notices = await a.store.all("SELECT summary, notice_json FROM attention WHERE channel = 'sync:files'");
  assert.equal(notices.length, 1, "one notice, on the host that had both files");
  assert.match(JSON.stringify(notices[0]), /had both plan\.md and Plan\.md/);
  // Settled: later passes add nothing.
  await a.service.scan();
  await b.service.scan();
  await converge(a, b);
  assert.equal(names(a, key).length, 2);
  assert.equal((await a.service.conflicts({})).length, 1);
});

test("KAI-240: a second spelling that appears later is set aside by the watcher path; the synced file and its edits stay", { skip: oneNameOneFile }, async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/Plan.md`, "# one\n");
  await a.service.scan();
  await converge(a, b);
  assert.deepEqual(names(b, key), ["Plan.md"], "the other host gets the same spelling");
  write(b, `tasks/${key}/plan.md`, "# two\n");
  b.service.hint(`tasks/${key}/plan.md`);
  await b.service.idle();
  await converge(a, b);
  for (const h of [a, b]) {
    assert.equal(read(h, `tasks/${key}/Plan.md`), "# one\n", `${h.name}: the manifest's spelling keeps the path`);
    const [copy] = names(h, key).filter((n) => n.startsWith("plan.conflict-"));
    assert.equal(read(h, `tasks/${key}/${copy}`), "# two\n", `${h.name}: the other text is beside it`);
  }
  // Both at once, with the same text: nothing to keep apart, and removing one deletes nothing elsewhere.
  write(b, `tasks/${key}/plan.md`, "# one\n");
  await b.service.scan();
  assert.equal((await b.service.conflicts({})).length, 1);
  rmSync(join(b.support, `tasks/${key}/plan.md`));
  b.service.hint(`tasks/${key}/plan.md`);
  await b.service.idle();
  await converge(a, b);
  assert.equal(read(a, `tasks/${key}/Plan.md`), "# one\n");
  assert.equal(read(b, `tasks/${key}/Plan.md`), "# one\n");
});

test("KAI-240: a file renamed only in case stays one file when the other host edits or deletes it", { skip: oneNameOneFile }, async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/plan.md`, "# v1\n");
  await a.service.scan();
  await converge(a, b);
  renameSync(join(b.support, `tasks/${key}/plan.md`), join(b.support, `tasks/${key}/PLAN.md`));
  await b.service.scan();
  await converge(a, b);
  assert.deepEqual(names(b, key), ["PLAN.md"], "a rename alone is left as it is");
  write(a, `tasks/${key}/plan.md`, "# v2, longer\n");
  await a.service.scan();
  await converge(a, b);
  assert.deepEqual(names(b, key), ["plan.md"], "the edit arrives in the same file, not beside it");
  assert.equal(read(b, `tasks/${key}/plan.md`), "# v2, longer\n");
  renameSync(join(b.support, `tasks/${key}/plan.md`), join(b.support, `tasks/${key}/PLAN.md`));
  rmSync(join(a.support, `tasks/${key}/plan.md`));
  await a.service.scan();
  await converge(a, b);
  assert.deepEqual(names(b, key), [], "the delete reaches the renamed file");
  assert.equal((await b.service.conflicts({})).length, 0);
});

test("KAI-240: folders that differ in case: files in both sync, and one that never syncs is left alone", { skip: oneNameOneFile }, async () => {
  const { a, b, key } = await pair();
  write(a, `tasks/${key}/Evidence/log.md`, "capital\n");
  write(a, `tasks/${key}/evidence/log.md`, "small\n");
  write(a, `tasks/${key}/evidence/only.md`, "only\n");
  write(a, `tasks/${key}/Scratch/note.md`, "synced\n");
  write(a, `tasks/${key}/scratch/note.md`, "never synced\n");
  await a.service.scan();
  await converge(a, b);
  const texts = (dir) => readdirSync(join(b.support, "tasks", key, dir)).map((n) => read(b, `tasks/${key}/${dir}/${n}`)).sort();
  assert.deepEqual([...texts("Evidence"), ...texts("evidence")].sort(), ["capital\n", "only\n", "small\n"]);
  assert.equal(read(b, `tasks/${key}/Scratch/note.md`), "synced\n");
  assert.equal(read(a, `tasks/${key}/scratch/note.md`), "never synced\n");
  assert.equal(existsSync(join(b.support, `tasks/${key}/scratch`)), false);
  assert.equal((await a.service.conflicts({})).length, 1);
});

test("R3 m3: a large file with a corrupt chunk leaves no file and no temp file; an old orphaned temp file is removed by the scan", async () => {
  const { a, b, key, taskId } = await pair();
  const rel = `tasks/${key}/evidence/big.bin`;
  const big = Buffer.alloc(1_500_000, 7);
  mkdirSync(join(a.support, "tasks", key, "evidence"), { recursive: true });
  writeFileSync(join(a.support, rel), big);
  await a.service.scan();
  await converge(a, b);
  const peer = b.peers[0];
  const request = peer.request;
  peer.request = async (type, body) => {
    const chunk = await request(type, body);
    const data = Buffer.from(chunk.data_base64, "base64");
    data[0] ^= 0xff;
    return { ...chunk, data_base64: data.toString("base64") };
  };
  const id = fileId("task", taskId, "evidence/big.bin");
  assert.equal((await b.service.fetchNow(id)).state, "failed");
  const dir = join(b.support, "tasks", key, "evidence");
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], [], "no file and no temp file after a failed hash check");
  peer.request = request;
  assert.equal((await b.service.fetchNow(id)).state, "fetched");
  assert.ok(readFileSync(join(b.support, rel)).equals(big));
  // A temp file left by a crash: removed once it is 10 minutes old, kept while it may be in use.
  const fresh = join(dir, ".big.bin.0000aaaa.kairos-sync-tmp");
  const stale = join(dir, ".big.bin.0000bbbb.kairos-sync-tmp");
  writeFileSync(fresh, "x");
  writeFileSync(stale, "x");
  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(stale, old, old);
  await b.service.scan();
  assert.equal(existsSync(stale), false, "the orphan is removed");
  assert.equal(existsSync(fresh), true, "a recent temp file is left alone");
});
