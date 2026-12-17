// KAI-193 L1, R1 B2 (repros A and B, plus R1's two additions): unique keys other than tasks.key.
// The row with the earlier creation HLC keeps the value; the loser's origin moves its own row
// (task prefix KAI -> KAIB with its tasks renamed and one attention item, a library link to the end);
// every other Mac parks the loser until that move arrives.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { LIBRARY_HANDLER_MODULE } from "@kairos/library";
import { TestHost, linkPair } from "./sync-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const library = await import(LIBRARY_HANDLER_MODULE);

const base = { ms: 1_900_000_000_000 };
const clock = () => base.ms;
const pending = (h) => [...h.db.prepare("SELECT reason, detail FROM sync_pending").all(), ...h.db.prepare("SELECT reason, detail FROM sync_pending_rows").all()];
const settle = async (...hosts) => {
  for (let i = 0; i < 3; i += 1) for (const h of hosts) await h.engine.syncNow();
};

test("R1 B2 (repro A): the same task prefix on two Macs: the earlier project keeps KAI, the later one moves to KAIB with its tasks", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    const pa = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    base.ms += 1000;
    const pb = b.command("project.create", { name: "Other", task_prefix: "KAI" });
    const tb = b.createTask(pb.project_id, "on the Mini");
    assert.equal(b.task(tb.task_id).key, "KAI-001");
    const link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    assert.deepEqual(pending(a), []);
    assert.deepEqual(pending(b), []);
    const prefix = (h, id) => h.db.prepare("SELECT task_prefix FROM projects WHERE id = ?").get(id)?.task_prefix;
    assert.equal(prefix(a, pa.project_id), "KAI");
    assert.equal(prefix(b, pb.project_id), "KAIB");
    assert.equal(prefix(a, pb.project_id), "KAIB");
    const task = b.task(tb.task_id);
    assert.equal(task.key, "KAIB-001");
    assert.equal(task.renamed_from, "KAI-001");
    assert.ok(b.closed !== undefined);
    const notes = b.db.prepare("SELECT summary FROM attention WHERE dedupe_key = ?").all(`sync-prefix:${pb.project_id}`);
    assert.deepEqual(notes.map((n) => n.summary), [`Project Other now uses prefix KAIB because another ${THIS_HOST} already uses KAI. You can rename it in project settings.`]);
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM attention WHERE dedupe_key LIKE 'sync-prefix:%'").get().n, 0, "the attention item is on the loser's Mac only");
    assert.deepEqual(a.dump().projects, b.dump().projects);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 B2 (repro B): concurrent library links at one position: the later moves to the end", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    const p = a.command("project.create", { name: "Lib", task_prefix: "LIB" });
    let link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    link.cut();
    const add = (h) => {
      const pos = (h.db.prepare("SELECT max(position) AS m FROM library_links WHERE project_id = ?").get(p.project_id).m ?? 0) + 1;
      h.db.prepare("INSERT INTO library_links (id, project_id, target_kind, target, label, link_type, position, producer_kind, created_at) VALUES (?, ?, 'url', 'https://x', 'x', 'ref', ?, 'user', ?)").run(randomUUID(), p.project_id, pos, base.ms);
    };
    base.ms += 1000;
    add(a);
    base.ms += 1000;
    add(b);
    link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    assert.deepEqual(pending(a), []);
    assert.deepEqual(pending(b), []);
    assert.deepEqual(a.db.prepare("SELECT position FROM library_links ORDER BY position").all().map((r) => r.position), [1, 2]);
    assert.deepEqual(a.dump().library_links, b.dump().library_links);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 B2 first join: KAI exists on both Macs from before 0024 (snapshot rows parked), and an edit of the loser waits and applies with it", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  const c = await TestHost.create({ label: "Studio", clock });
  try {
    const legacy = (h, name, at) => {
      const id = randomUUID();
      h.capture.suppress(() => {
        h.db.prepare("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, ?, 'KAI')").run(id, name, at);
        h.db.prepare("INSERT INTO sync_subscriptions (project_id, subscribed_at) VALUES (?, 1)").run(id);
        h.db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'KAI-001', ?, 'todo', 'a', ?, ?)").run(randomUUID(), id, `${name} task`, at, at);
      });
      return id;
    };
    const older = legacy(a, "Kairos", 1_700_000_000_000);
    const newer = legacy(b, "Kairos on the Mini", 1_700_000_500_000);
    await a.storage.apply("sync.baseline", {});
    await b.storage.apply("sync.baseline", {});
    // C meets B first and takes the Mini's project; then the Mini renames it while C is away.
    const bc = linkPair(b, c);
    await bc.connect();
    await settle(b, c);
    bc.cut();
    // A and C meet: C holds the loser (from B), A the winner; C must park A's row, not fail.
    const ac = linkPair(a, c);
    await ac.connect();
    await settle(a, c);
    const parkedOnC = pending(c).map((r) => r.reason);
    assert.ok(parkedOnC.includes("unique"), `C parks the winner until B moves (${JSON.stringify(pending(c))})`);
    // A and B meet: B's own project is the later one, so B moves it to KAIB.
    const ab = linkPair(a, b);
    await ab.connect();
    await settle(a, b);
    assert.equal(b.db.prepare("SELECT task_prefix FROM projects WHERE id = ?").get(newer).task_prefix, "KAIB");
    assert.equal(b.db.prepare("SELECT name FROM projects WHERE id = ?").get(older).name, "Kairos");
    // The move reaches C, which then takes A's project too.
    const bc2 = linkPair(b, c);
    await bc2.connect();
    await settle(a, b, c);
    for (const h of [a, b, c]) assert.deepEqual(pending(h), [], `${h.label} has nothing waiting`);
    assert.deepEqual(a.dump().projects, c.dump().projects);
    assert.deepEqual(b.dump().projects, c.dump().projects);
    for (const l of [ac, ab, bc2]) l.cut();
  } finally {
    for (const h of [a, b, c]) await h.close();
  }
});

test("R1 B2: a partial edit whose base row waits as unique applies together with it", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  const c = await TestHost.create({ label: "Studio", clock });
  const d = await TestHost.create({ label: "Relay", clock });
  try {
    const pa = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    base.ms += 1000;
    const pb = b.command("project.create", { name: "Other", task_prefix: "KAI" });
    b.db.prepare("UPDATE projects SET name = 'Other, renamed' WHERE id = ?").run(pb.project_id);
    // C holds the winner; D carries B's loser and its edit to C without ever having met A first.
    const ac = linkPair(a, c);
    await ac.connect();
    await settle(a, c);
    ac.cut();
    const bd = linkPair(b, d);
    await bd.connect();
    await settle(b, d);
    bd.cut();
    const dc = linkPair(d, c);
    await dc.connect();
    await settle(d, c);
    dc.cut();
    const waiting = pending(c);
    assert.ok(waiting.length >= 2 && waiting.some((r) => r.reason === "unique"), `the loser and its edit wait on C (${JSON.stringify(waiting)})`);
    // B learns it lost (from A) and moves to KAIB; C applies the base, the edit and the move together.
    const ab = linkPair(a, b);
    await ab.connect();
    await settle(a, b);
    const bc = linkPair(b, c);
    await bc.connect();
    await settle(b, c);
    assert.deepEqual(pending(c), []);
    const row = c.db.prepare("SELECT name, task_prefix FROM projects WHERE id = ?").get(pb.project_id);
    assert.deepEqual({ ...row }, { name: "Other, renamed", task_prefix: "KAIB" });
    assert.equal(c.db.prepare("SELECT task_prefix FROM projects WHERE id = ?").get(pa.project_id).task_prefix, "KAI");
    for (const l of [ab, bc]) l.cut();
  } finally {
    for (const h of [a, b, c, d]) await h.close();
  }
});

test("R1 B2 (C1 seed 162): a version added on one Mac to an artifact deleted on another becomes a head; sync is not stuck", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    for (const h of [a, b]) h.writer.register(library);
    const p = a.command("project.create", { name: "Docs", task_prefix: "DOC" });
    const commit = (h, n) =>
      h.command("library.commit_artifact", { id: randomUUID(), project_id: p.project_id, module_id: null, origin_task_id: null, workspace_id: null, kind: "document", relative_path: "plan.md", hash: String(n).repeat(64).slice(0, 64), size: 10, media_type: "text/markdown", retention_class: "task", redaction: "clean", producer_kind: "user", producer_id: null, label: "plan.md", doc_role: null });
    commit(a, 1);
    let link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(p.project_id);
    await settle(a, b);
    link.cut();
    const first = a.db.prepare("SELECT id FROM artifacts").get().id;
    base.ms += 1000;
    a.command("library.delete_item", { id: first });
    base.ms += 1000;
    commit(b, 2); // supersedes `first` on the Mini
    link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    for (const h of [a, b]) {
      assert.deepEqual(pending(h), [], `${h.label} has nothing waiting`);
    }
    const rows = (h) => h.db.prepare("SELECT id, supersedes FROM artifacts ORDER BY id").all().map((r) => ({ ...r }));
    assert.equal(rows(a).length, 1);
    assert.equal(rows(a)[0].supersedes, null, "the new version is a head");
    assert.deepEqual(rows(a), rows(b));
    // Later changes still flow both ways.
    const t = a.createTask(p.project_id, "after");
    await settle(a, b);
    assert.ok(b.task(t.task_id) !== undefined);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 B2: both Macs give a project the same prefix while apart: the later project moves with its tasks and no task key stays provisional", async () => {
  const a = await TestHost.create({ label: "MacBook", clock });
  const b = await TestHost.create({ label: "Mac Mini", clock });
  try {
    const pa = a.command("project.create", { name: "Kairos", task_prefix: "ABC" });
    base.ms += 1000;
    const pb = b.command("project.create", { name: "Other", task_prefix: "XYZ" });
    let link = linkPair(a, b);
    await link.connect();
    await a.engine.addProject(pb.project_id);
    await b.engine.addProject(pa.project_id);
    await settle(a, b);
    link.cut();
    // Apart: both Macs give their project the prefix KAB (the FQ import's prefix change); the Mini's
    // project is the later one, but its KAB-001 is the earlier task.
    base.ms += 1000;
    a.db.prepare("UPDATE projects SET task_prefix = 'KAB' WHERE id = ?").run(pa.project_id);
    b.db.prepare("UPDATE projects SET task_prefix = 'KAB' WHERE id = ?").run(pb.project_id);
    base.ms += 1000;
    const tb = b.createTask(pb.project_id, "earlier task");
    base.ms += 1000;
    const ta = a.createTask(pa.project_id, "later task");
    link = linkPair(a, b);
    await link.connect();
    await settle(a, b);
    for (const h of [a, b]) {
      assert.deepEqual(pending(h), []);
      assert.deepEqual(h.db.prepare("SELECT key FROM tasks WHERE canonical_key IS NOT NULL").all(), [], `no provisional key left on ${h.label}`);
      assert.match(h.task(ta.task_id).key, /^KAB-\d{3}$/);
      assert.equal(h.task(tb.task_id).key, "KABB-001");
    }
    assert.equal(a.task(ta.task_id).key, b.task(ta.task_id).key);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});
