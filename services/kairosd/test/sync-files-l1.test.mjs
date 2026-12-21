// KAI-193 L3 (M21 section 7) on L1's real sync stack: each host is L1's TestHost (the real Writer
// with SyncCapture, the real SyncEngineImpl, in-memory PeerHandle pairs) with the file-sync store
// module registered and a SyncFilesService on top. No fake engine: sync_files rows travel as L1
// change-log entries, and folder moves follow L1's own key-collision rename.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileId } from "../dist/sync/files/paths.js";
import { SyncFilesService } from "../dist/sync/files/service.js";
import { SYNC_FILES_HANDLER_MODULE } from "../dist/sync/files/store.js";
import { ALL, TestHost, linkPair } from "./sync-helpers.mjs";

const filesModule = await import(SYNC_FILES_HANDLER_MODULE);

async function filesHost(label, clock) {
  const h = await TestHost.create({ label, clock });
  h.writer.register(filesModule);
  Object.assign(h.queries, filesModule.queries);
  h.peers = [];
  h.service = new SyncFilesService({
    support: h.root,
    storage: h.storage,
    engine: h.engine,
    links: { onPeer: () => () => {}, peers: () => h.peers },
    enabled: () => true,
    keepAllEvidence: () => false,
    hostLabel: () => label,
    manual: true,
  });
  h.service.start();
  await h.engine.registered();
  return h;
}

/** L2 stand-in for content: each host's sync.blob.get is answered by the other host's service. */
function blobLinks(a, b) {
  const handle = (target) => ({
    hostId: target.hostId,
    label: target.label,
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

const write = (h, relative, text) => {
  mkdirSync(join(h.root, relative, ".."), { recursive: true });
  writeFileSync(join(h.root, relative), text);
};
const read = (h, relative) => readFileSync(join(h.root, relative), "utf8");
const manifest = (h) => h.db.prepare("SELECT id, path, sha256, hlc, deleted, base_sha256, origin_host_id FROM sync_files ORDER BY id").all();

async function exchange(a, b) {
  await a.engine.syncNow();
  await b.engine.syncNow();
  await a.service.idle();
  await b.service.idle();
}

test("real L1 engine: a task file reaches the other Mac, both-side appends merge, and an L1 key rename moves the folder without touching the manifest", async () => {
  const base = { ms: Date.parse("2026-12-11T12:00:00Z") };
  const a = await filesHost("MacBook", () => base.ms);
  const b = await filesHost("Mac Mini", () => base.ms);
  const keyEvents = [];
  b.engine.onTaskKeyChanged((id, from, to) => keyEvents.push([id, from, to]));
  try {
    const project = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    const first = a.createTask(project.project_id, "one");
    let ab = linkPair(a, b);
    await ab.connect();
    await b.engine.addProject(project.project_id);
    blobLinks(a, b);
    assert.equal(b.task(first.task_id).key, first.key);

    // One side writes: the manifest row travels through L1's change log, the content over sync.blob.get.
    write(a, `tasks/${first.key}/notes.md`, "- start\n");
    base.ms += 1_000;
    await a.service.scan();
    await exchange(a, b);
    assert.equal(read(b, `tasks/${first.key}/notes.md`), "- start\n");
    assert.deepEqual(manifest(b), manifest(a));

    // Both sides append: base plus each side's lines in HLC order, on both Macs.
    write(a, `tasks/${first.key}/notes.md`, "- start\n- from A\n");
    base.ms += 1_000;
    await a.service.scan();
    write(b, `tasks/${first.key}/notes.md`, "- start\n- from B\n");
    base.ms += 1_000;
    await b.service.scan();
    for (let i = 0; i < 3; i += 1) await exchange(a, b);
    assert.equal(read(a, `tasks/${first.key}/notes.md`), "- start\n- from A\n- from B\n");
    assert.equal(read(b, `tasks/${first.key}/notes.md`), "- start\n- from A\n- from B\n");
    assert.deepEqual(manifest(b), manifest(a));

    // Apart, both Macs make the next key. B's task is created later, so L1 renames it on B
    // (SyncCapture.renaming) when they meet, and onTaskKeyChanged moves B's folder.
    ab.cut();
    base.ms += 10_000;
    const fromA = a.createTask(project.project_id, "made on A");
    base.ms += 60_000;
    const fromB = b.createTask(project.project_id, "made on B");
    assert.equal(fromA.key, fromB.key);
    write(b, `tasks/${fromB.key}/plan.md`, "# B's plan\n");
    write(b, `tasks/${fromB.key}/evidence/one.md`, "one\n");
    base.ms += 1_000;
    await b.service.scan();
    const before = manifest(b);
    ab = linkPair(a, b);
    await ab.connect();
    await b.service.idle();
    const renamed = b.task(fromB.task_id).key;
    assert.notEqual(renamed, fromB.key, "L1 renamed B's task");
    assert.deepEqual(keyEvents.at(-1), [fromB.task_id, fromB.key, renamed]);
    assert.equal(read(b, `tasks/${renamed}/plan.md`), "# B's plan\n", "the folder moved with the key");
    assert.equal(read(b, `tasks/${renamed}/evidence/one.md`), "one\n", "subfolders move too");
    assert.equal(existsSync(join(b.root, "tasks", fromB.key, "plan.md")), false, "A's task keeps the old key's folder");
    const after = manifest(b).filter((r) => before.some((o) => o.id === r.id));
    assert.deepEqual(after, before, "the move changes no manifest row (files are keyed by task ID)");
    assert.equal((await b.service.scan()).recorded, 0, "the moved folder records nothing new");

    // After the rename the file reaches A under the new key.
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(a.task(fromB.task_id).key, renamed);
    assert.equal(read(a, `tasks/${renamed}/plan.md`), "# B's plan\n");
    assert.equal(read(a, `tasks/${renamed}/evidence/one.md`), "one\n");
    assert.deepEqual(manifest(a), manifest(b));
    // Work continues under the new key on both Macs.
    write(a, `tasks/${renamed}/plan.md`, "# B's plan\n- edited on A\n");
    base.ms += 1_000;
    await a.service.scan();
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(read(b, `tasks/${renamed}/plan.md`), "# B's plan\n- edited on A\n");
    ab.cut();
  } finally {
    for (const h of [a, b]) {
      await h.service.close();
      await h.close();
    }
  }
});

/** A project and a task made on A, both kept by B, with content links both ways. */
async function keptPair() {
  const base = { ms: Date.parse("2026-12-18T12:00:00Z") };
  const a = await filesHost("MacBook", () => base.ms);
  const b = await filesHost("Mac Mini", () => base.ms);
  const { project_id: projectId } = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
  const task = a.createTask(projectId, "one");
  const link = linkPair(a, b);
  await link.connect();
  blobLinks(a, b);
  return {
    a, b, base, projectId, task, p: `projects/${projectId}`, k: `tasks/${task.key}`,
    later: () => (base.ms += 1_000),
    close: async () => {
      link.cut();
      for (const h of [a, b]) {
        await h.service.close();
        await h.close();
      }
    },
  };
}

/** What a kairosd before KAI-193 L7 did: it recorded a starter file whatever its project or origin. */
async function recordAsBefore(h, { scope, ownerId, projectId, path, relative, text, base = null }) {
  const sha256 = createHash("sha256").update(text).digest("hex");
  const id = fileId(scope, ownerId, path);
  const row = h.db.prepare("SELECT hlc FROM sync_files WHERE id = ?").get(id);
  write(h, relative, text);
  await h.storage.apply("sync_files.record", {
    entries: [{ id, scope, owner_id: ownerId, project_id: projectId, path, sha256, size: Buffer.byteLength(text), hlc: h.engine.now(), origin_host_id: h.hostId, base_sha256: base, disk_size: Buffer.byteLength(text), disk_mtime_ms: 1, expect_hlc: row?.hlc ?? null }],
  });
}

test("KAI-193 L7: blanks another Mac recorded later than the real files lose to them on both Macs, with no conflict", async () => {
  const s = await keptPair();
  const { a, b, projectId, task, p, k } = s;
  try {
    const real = {
      [`${p}/plan.md`]: "# The real plan\n",
      [`${p}/prd.md`]: "# The real PRD\n",
      [`${p}/data.md`]: "- A real fact.\n",
      [`${p}/dashboard.json`]: `${JSON.stringify({ schema_version: 1, project_id: projectId, tasks: [task.key] }, null, 2)}\n`,
      [`${k}/plan.md`]: `# ${task.key}: one\n\n- **What:** real\n`,
      [`${k}/data.md`]: "- A real task fact.\n",
      "user/data.md": "- Likes tea.\n",
    };
    for (const [relative, text] of Object.entries(real)) write(a, relative, text);
    await a.service.scan();
    s.later();
    await b.engine.addProject(projectId);
    // B's blanks are later than A's files, as on 2026-12-18; plan.md even says it was made from A's.
    const project = { scope: "project", ownerId: projectId, projectId };
    const blank = `# ${projectId}: project plan\n\n## Current focus\n`;
    await recordAsBefore(b, { ...project, path: "plan.md", relative: `${p}/plan.md`, text: blank, base: createHash("sha256").update(real[`${p}/plan.md`]).digest("hex") });
    await recordAsBefore(b, { ...project, path: "prd.md", relative: `${p}/prd.md`, text: `# ${projectId}: product requirements\n\n## Requirements\n` });
    await recordAsBefore(b, { ...project, path: "data.md", relative: `${p}/data.md`, text: "" });
    await recordAsBefore(b, { ...project, path: "dashboard.json", relative: `${p}/dashboard.json`, text: `${JSON.stringify({ schema_version: 1, project_id: projectId, tasks: [] }, null, 2)}\n` });
    await recordAsBefore(b, { scope: "task", ownerId: task.task_id, projectId, path: "plan.md", relative: `${k}/plan.md`, text: `# ${task.key}: renamed since\n\n- **What:** \n- **Why:** \n- **How:** \n\n## Success criteria\n\n## Progress\n` });
    await recordAsBefore(b, { scope: "user", ownerId: null, projectId: ALL, path: "data.md", relative: "user/data.md", text: "" });
    for (let i = 0; i < 4; i += 1) {
      s.later();
      await exchange(a, b);
      for (const [relative, text] of Object.entries(real)) assert.equal(read(a, relative), text, `${relative} never changes on A`);
    }
    for (const [relative, text] of Object.entries(real)) assert.equal(read(b, relative), text, `${relative} on B`);
    assert.deepEqual(manifest(a), manifest(b));
    for (const h of [a, b]) assert.equal(h.db.prepare("SELECT count(*) AS n FROM sync_file_conflicts").get().n, 0, `no conflict on ${h.label}`);
  } finally {
    await s.close();
  }
});

test("KAI-193 L7: real edits still count: two first versions keep both, and emptying data.md reaches the other Mac", async () => {
  const s = await keptPair();
  const { a, b, projectId, p } = s;
  try {
    await b.engine.addProject(projectId);
    // Both Macs wrote their own first version apart: the later keeps the path, the other is a copy.
    write(a, `${p}/plan.md`, "# Plan from A\n");
    await a.service.scan();
    s.later();
    write(b, `${p}/plan.md`, "# Plan from B\n");
    await b.service.scan();
    for (let i = 0; i < 3; i += 1) await exchange(a, b);
    for (const h of [a, b]) {
      const plans = readdirSync(join(h.root, p)).filter((n) => n.startsWith("plan"));
      assert.deepEqual(plans.map((n) => read(h, `${p}/${n}`)).sort(), ["# Plan from A\n", "# Plan from B\n"], h.label);
    }
    for (const h of [a, b]) assert.equal(h.db.prepare("SELECT count(*) AS n FROM sync_file_conflicts").get().n, 1, `one conflict on ${h.label}`);
    // Someone empties data.md: that is an edit of a version both had, not a starter file.
    write(a, `${p}/data.md`, "- old fact\n");
    s.later();
    await a.service.scan();
    await exchange(a, b);
    assert.equal(read(b, `${p}/data.md`), "- old fact\n");
    write(b, `${p}/data.md`, "");
    s.later();
    await b.service.scan();
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(read(a, `${p}/data.md`), "", "the emptied file reaches A");
    assert.equal(read(b, `${p}/data.md`), "");
  } finally {
    await s.close();
  }
});

test("KAI-193 L7: files of a project this Mac does not keep are neither recorded nor written, and a blank never brings a deleted file back", async () => {
  const s = await keptPair();
  const { a, b, projectId, p } = s;
  try {
    write(a, `${p}/plan.md`, "# The real plan\n");
    await a.service.scan();
    write(b, `${p}/plan.md`, "# Left here by someone\n");
    s.later();
    await b.service.scan();
    for (let i = 0; i < 2; i += 1) await exchange(a, b);
    assert.equal(b.db.prepare("SELECT count(*) AS n FROM sync_files WHERE owner_id = ?").get(projectId).n, 0, "B records nothing for it");
    assert.equal(read(a, `${p}/plan.md`), "# The real plan\n");
    assert.equal(read(b, `${p}/plan.md`), "# Left here by someone\n");

    write(a, `${p}/prd.md`, "# Short lived\n");
    s.later();
    await a.service.scan();
    rmSync(join(a.root, p, "prd.md"));
    s.later();
    await a.service.scan();
    write(b, `${p}/prd.md`, `# ${projectId}: product requirements\n\n## Requirements\n`);
    await b.engine.addProject(projectId);
    s.later();
    await b.service.scan();
    for (let i = 0; i < 3; i += 1) await exchange(a, b);
    assert.equal(existsSync(join(a.root, p, "prd.md")), false, "the deleted file stays deleted on A");
  } finally {
    await s.close();
  }
});
