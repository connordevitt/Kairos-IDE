// KAI-193 L1 (M21 sections 5.1 and 5.2): capture, apply, exchange between in-process hosts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ALL, TestHost, linkPair } from "./sync-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

test("a project and task made on one host reach the other, and edits flow both ways", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const project = a.createProject("Kairos");
    const task = a.createTask(project.project_id, "First task");
    const link = linkPair(a, b);
    await link.connect();
    // The catalog reaches B; the project's data waits for addProject.
    assert.ok(b.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.project_id), "catalog row");
    assert.equal(b.task(task.task_id), undefined, "not subscribed yet");
    await b.engine.addProject(project.project_id);
    assert.equal(b.task(task.task_id).title, "First task");
    b.updateTask(task.task_id, { title: "Renamed on B" });
    a.updateTask(task.task_id, { priority: "high" });
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.equal(a.task(task.task_id).title, "Renamed on B");
    assert.equal(b.task(task.task_id).priority, "high");
    assert.deepEqual(a.dump(), b.dump());
    // Applied changes are not logged again on the receiver.
    const relogged = b.db.prepare("SELECT count(*) AS n FROM sync_changes WHERE origin_host_id = ? AND table_name = 'tasks' AND json_extract(fields_json, '$.priority') = 'high'").get(b.hostId);
    assert.equal(relogged.n, 0);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("M21-C7: a key made on two partitioned hosts resolves to unique keys; the later task's origin renames it", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms + 30_000 });
  const c = await TestHost.create({ label: "Studio", clock: () => base.ms - 60_000 });
  const keyEvents = { a: [], b: [], c: [] };
  a.engine.onTaskKeyChanged((id, from, to) => keyEvents.a.push([id, from, to]));
  b.engine.onTaskKeyChanged((id, from, to) => keyEvents.b.push([id, from, to]));
  c.engine.onTaskKeyChanged((id, from, to) => keyEvents.c.push([id, from, to]));
  try {
    const project = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    a.createTask(project.project_id, "one");
    let ab = linkPair(a, b);
    let ac = linkPair(a, c);
    await ab.connect();
    await ac.connect();
    await b.engine.addProject(project.project_id);
    await c.engine.addProject(project.project_id);
    ab.cut();
    ac.cut();
    // Apart, A and B both make KAI-002. A's is created first (earlier HLC).
    base.ms += 10_000;
    const fromA = a.createTask(project.project_id, "made on A");
    base.ms += 60_000;
    const fromB = b.createTask(project.project_id, "made on B");
    assert.equal(fromA.key, "KAI-002");
    assert.equal(fromB.key, "KAI-002");
    // C hears B first, then A: B's task shows provisionally on C until B renames it.
    const bc = linkPair(b, c);
    await bc.connect();
    assert.equal(c.task(fromB.task_id).key, "KAI-002");
    bc.cut();
    ac = linkPair(a, c);
    await ac.connect();
    assert.equal(c.task(fromA.task_id).key, "KAI-002", "the earlier creation keeps the key");
    assert.equal(c.task(fromB.task_id).key, "KAI-002~mac-mini", "provisional key on a third host");
    assert.equal(c.task(fromB.task_id).canonical_key, "KAI-002");
    assert.deepEqual(keyEvents.c, [[fromB.task_id, "KAI-002", "KAI-002~mac-mini"]]);
    // B meets A: B renames its own task with a normal shared change.
    ab = linkPair(a, b);
    await ab.connect();
    assert.equal(b.task(fromB.task_id).key, "KAI-003");
    assert.equal(b.task(fromB.task_id).renamed_from, "KAI-002");
    assert.deepEqual(keyEvents.b, [[fromB.task_id, "KAI-002", "KAI-003"]]);
    await a.engine.syncNow();
    await ac.connect();
    await c.engine.syncNow();
    await a.engine.syncNow();
    for (const h of [a, b, c]) {
      assert.equal(h.task(fromA.task_id).key, "KAI-002", h.label);
      assert.equal(h.task(fromB.task_id).key, "KAI-003", h.label);
      assert.equal(h.task(fromB.task_id).renamed_from, "KAI-002", h.label);
      assert.equal(h.task(fromB.task_id).canonical_key, null, h.label);
    }
    assert.deepEqual(keyEvents.c.at(-1), [fromB.task_id, "KAI-002~mac-mini", "KAI-003"], "C's folder move follows the rename");
    assert.deepEqual(a.dump(), b.dump());
    assert.deepEqual(a.dump(), c.dump());
    ab.cut();
    ac.cut();
  } finally {
    for (const h of [a, b, c]) await h.close();
  }
});

test("a task created here on a key another host holds provisionally is renamed here (fix_keys)", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms });
  try {
    const project = a.command("project.create", { name: "Kairos", task_prefix: "KAI" });
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    link.cut();
    base.ms += 1_000;
    const early = a.createTask(project.project_id, "A first");
    base.ms += 1_000;
    const late = b.createTask(project.project_id, "B later");
    const again = linkPair(a, b);
    await again.connect();
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.equal(a.task(early.task_id).key, "KAI-001");
    assert.equal(a.task(late.task_id).key, "KAI-002");
    assert.deepEqual(a.dump(), b.dump());
    again.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("pruning keeps what a member lacks; a host below the floor takes a fresh snapshot", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms });
  const traces = [];
  const c = await TestHost.create({ label: "Studio", clock: () => base.ms, trace: (event) => traces.push(event) });
  try {
    const project = a.createProject("Kairos");
    const t1 = a.createTask(project.project_id, "before B left").task_id;
    const ab = linkPair(a, b);
    await ab.connect();
    await b.engine.addProject(project.project_id);
    ab.cut();
    const t2 = a.createTask(project.project_id, "while B is away").task_id;
    base.ms += 31 * 24 * 60 * 60_000;
    // B is an approved member that A heard from recently (R1 M7), so what it lacks stays.
    a.trust(b);
    await a.storage.apply("sync.peer_seen", { host_id: b.hostId, label: "Mac Mini" });
    const out = await a.engine.prune();
    assert.ok(out.pruned > 0, "entries B applied are pruned");
    const left = a.db.prepare("SELECT count(*) AS n FROM sync_changes WHERE row_id = ?").get(t2).n;
    assert.ok(left > 0, "entries B lacks stay");
    // B comes back: above the floor, a normal pull.
    const ab2 = linkPair(a, b);
    await ab2.connect();
    assert.equal(b.task(t2).title, "while B is away");
    // C never saw A: below the floor, so it resnapshots, then follows the log.
    const ac = linkPair(a, c);
    await ac.connect();
    assert.ok(traces.includes("sync.resnapshot"), "C took the resnapshot path");
    assert.ok(c.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.project_id), "catalog via snapshot");
    await c.engine.addProject(project.project_id);
    assert.equal(c.task(t1).title, "before B left");
    a.updateTask(t1, { title: "after C joined" });
    await a.engine.syncNow();
    assert.equal(c.task(t1).title, "after C joined");
    assert.deepEqual(a.dump(), c.dump());
    ab2.cut();
    ac.cut();
  } finally {
    for (const h of [a, b, c]) await h.close();
  }
});

test("a change with fields this schema lacks waits in sync_pending and applies after the migration", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const project = a.createProject("Kairos");
    const task = a.createTask(project.project_id, "t");
    const future = {
      origin_host_id: "01a00000-0000-7000-8000-00000000f00d", origin_seq: 1, hlc: a.engine.now().replace(/-[^-]+$/, "") + "-01a00000-0000-7000-8000-00000000f00d",
      table: "tasks", row_id: task.task_id, op: "upsert", fields: { title: "new title", effort_points: 5 }, project_id: project.project_id, schema_version: 99,
    };
    future.hlc = `${String(Date.now() + 1000).padStart(13, "0")}-000000-${future.origin_host_id}`;
    const r = await a.engine.applyChanges([future]);
    assert.equal(r.parked, 1);
    assert.equal(a.task(task.task_id).title, "t");
    assert.equal(a.db.prepare("SELECT reason FROM sync_pending").get().reason, "fields");
    // "Migration": the column arrives and this build's registry syncs it.
    a.db.exec("ALTER TABLE tasks ADD COLUMN effort_points INTEGER");
    const { SYNC_TABLES } = await import("../dist/sync/registry.js");
    const spec = SYNC_TABLES.find((s) => s.table === "tasks");
    a.engine.registerTable({ ...spec, fields: [...spec.fields, "effort_points"] });
    await a.engine.registered();
    assert.equal(a.task(task.task_id).title, "new title");
    assert.equal(a.task(task.task_id).effort_points, 5);
    assert.equal(a.db.prepare("SELECT count(*) AS n FROM sync_pending").get().n, 0);
  } finally {
    await a.close();
  }
});

test("a remote change far ahead waits as clock_ahead (R1 M5 decision), this host's clock never passes local time + 5 minutes, skew shows in status", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms + 60 * 60_000 });
  try {
    const project = b.createProject("Kairos");
    b.createTask(project.project_id, "from the future");
    const link = linkPair(a, b);
    await link.connect();
    assert.equal(a.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.project_id), undefined, "an hour ahead: it waits");
    assert.ok(a.db.prepare("SELECT reason FROM sync_pending").all().every((r) => r.reason === "clock_ahead"));
    const next = a.capture.tick();
    assert.ok(Number(next.slice(0, 13)) <= base.ms + 5 * 60_000, `clock clamped: ${next}`);
    const status = await a.engine.status();
    const peer = status.peers.find((p) => p.host_id === b.hostId);
    assert.equal(peer.online, true);
    assert.ok(peer.clock_skew_ms >= 59 * 60_000, JSON.stringify(peer));
    assert.equal(peer.clock_warning, true);
    assert.equal(peer.behind_by, 0);
    // Once A's time is within 5 min of B's, the project applies with its original HLCs.
    base.ms += 56 * 60_000;
    await a.engine.syncNow();
    assert.ok(a.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.project_id));
    assert.deepEqual(a.db.prepare("SELECT reason FROM sync_pending").all(), []);
    link.cut();
    const after = await a.engine.status();
    assert.equal(after.peers[0].online, false);
  } finally {
    await a.close();
    await b.close();
  }
});

test("removeProject drops only this host's copy; the catalog stays and addProject brings the data back", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  try {
    const project = a.createProject("Kairos");
    const task = a.createTask(project.project_id, "t");
    const link = linkPair(a, b);
    await link.connect();
    await b.engine.addProject(project.project_id);
    assert.ok(b.task(task.task_id));
    // R1 B3: B's own task in the project comes back from A after the remove.
    const own = b.createTask(project.project_id, "made on B");
    const noCopy = new RegExp(String.raw`No other ${THIS_HOST} has a full copy of this project yet; removing it here would delete its only copy\.`);
    // Sync off on B, or A not an approved member: refused, nothing removed.
    await assert.rejects(b.engine.removeProject(project.project_id), noCopy);
    b.trust(a, { enabled: false });
    await assert.rejects(b.engine.removeProject(project.project_id), noCopy);
    b.trust(a, { revoked: true });
    await b.engine.syncNow();
    await a.engine.syncNow();
    await b.engine.syncNow();
    await assert.rejects(b.engine.removeProject(project.project_id), noCopy, "a revoked member does not count");
    const c = await TestHost.create({ label: "iMac" });
    try {
      b.trust(c);
      await assert.rejects(b.engine.removeProject(project.project_id), noCopy, "a member that never said hello does not count");
    } finally {
      await c.close();
    }
    b.db.prepare("DELETE FROM peer_hosts").run();
    b.trust(a);
    // A holds the project but has not yet applied B's newest change of it: refused.
    b.updateTask(own.task_id, { title: "made on B, edited" });
    await assert.rejects(b.engine.removeProject(project.project_id), noCopy, "A's vector must cover B's changes");
    await b.engine.syncNow();
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.equal(a.task(own.task_id).title, "made on B, edited");
    await b.engine.removeProject(project.project_id);
    assert.equal(b.task(task.task_id), undefined);
    assert.equal(b.task(own.task_id), undefined);
    assert.ok(b.db.prepare("SELECT 1 FROM projects WHERE id = ?").get(project.project_id), "catalog row kept");
    assert.ok(!b.engine.subscribedProjects().includes(project.project_id));
    await b.engine.syncNow();
    await a.engine.syncNow();
    assert.ok(a.task(task.task_id), "nothing was deleted on A");
    a.updateTask(task.task_id, { title: "edited while B is not subscribed" });
    await a.engine.syncNow();
    assert.equal(b.task(task.task_id), undefined, "B does not apply an unsubscribed project's changes");
    await b.engine.addProject(project.project_id);
    assert.equal(b.task(task.task_id).title, "edited while B is not subscribed");
    assert.equal(b.task(own.task_id).title, "made on B, edited", "B's own task restored from A's snapshot");
    await assert.rejects(b.engine.removeProject(ALL), /always kept/);
    const catalog = await b.engine.catalog();
    const entry = catalog.projects.find((p) => p.project_id === project.project_id);
    assert.deepEqual(entry.hosts.map((h) => [h.label, h.subscribed]).sort(), [["Mac Mini", true], ["MacBook", true]]);
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("a task key changes only through the sync rename: task.update and raw UPDATEs of key abort, project_id never moves", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const project = a.createProject("Kairos");
    const other = a.createProject("Other");
    const task = a.createTask(project.project_id, "Keep my key");
    const before = a.task(task.task_id);
    // task.update has no key field: an unknown key is ignored and the key stays.
    try {
      a.updateTask(task.task_id, { key: "KAI-999", title: "renamed title" });
    } catch {
      // A strict build may refuse the unknown field instead; either way the key must not change.
    }
    assert.equal(a.task(task.task_id).key, before.key);
    // Any other UPDATE of key aborts on the writer, even one that bumps key_epoch as the main trigger asks.
    assert.throws(() => a.db.prepare("UPDATE tasks SET key = 'KAI-998' WHERE id = ?").run(task.task_id), /immutable|sync rename/);
    assert.throws(() => a.db.prepare("UPDATE tasks SET key = 'KAI-997', key_epoch = key_epoch + 1 WHERE id = ?").run(task.task_id), /sync rename/);
    assert.throws(() => a.db.prepare("UPDATE tasks SET project_id = ? WHERE id = ?").run(other.project_id, task.task_id), /immutable/);
    // Inside the rename context the same UPDATE passes (the collision path, which also sets renamed_from).
    a.capture.renaming(() => a.db.prepare("UPDATE tasks SET key = 'KAI-996', renamed_from = key, key_epoch = key_epoch + 1 WHERE id = ?").run(task.task_id));
    const after = a.task(task.task_id);
    assert.equal(after.key, "KAI-996");
    assert.equal(after.renamed_from, before.key);
    assert.equal(after.project_id, project.project_id);
  } finally {
    a.close();
  }
});

test("normalizeOriginUrl (L2's @kairos/git key) matches one repository across URL spellings and drops credentials", async () => {
  const { normalizeOriginUrl } = await import("../dist/sync/engine.js");
  for (const url of ["git@github.com:Haelyra/Kairos-IDE.git", "https://github.com/haelyra/kairos-ide", "https://user@github.com/Haelyra/Kairos-IDE.git/", "ssh://git@github.com/haelyra/Kairos-IDE.git", "https://x-access-token:secret@github.com/Haelyra/Kairos-IDE.git"]) {
    assert.equal(normalizeOriginUrl(url), "github.com/haelyra/kairos-ide", url);
  }
  assert.equal(normalizeOriginUrl(""), null);
  assert.equal(normalizeOriginUrl("https://git.example.com:8443/Team/Repo.git"), "git.example.com/Team/Repo");
});

test("host key: P-256, signs verifiably, stable thumbprint, private half only in the key store", async () => {
  const { loadHostKey, memoryKeyStore, verifyHostSignature, jwkThumbprint } = await import("../dist/sync/host-key.js");
  const store = memoryKeyStore();
  const key = await loadHostKey("host-1", store);
  const jwk = key.publicJwk();
  assert.equal(jwk.crv, "P-256");
  assert.equal(jwk.d, undefined, "no private half in the JWK");
  const sig = key.sign("challenge");
  assert.ok(verifyHostSignature(jwk, "challenge", sig));
  assert.ok(!verifyHostSignature(jwk, "other", sig));
  const again = await loadHostKey("host-1", store);
  assert.equal(again.thumbprint(), key.thumbprint());
  assert.equal(key.thumbprint(), jwkThumbprint(jwk));
  assert.equal(store.items.size, 1);
});

test("rotateHostKey replaces the stored key, keeps host_id, and hostKey() answers the new key", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  try {
    const before = await a.engine.hostKey();
    const id = a.engine.hostId();
    const rotated = await a.engine.rotateHostKey();
    assert.notEqual(rotated.thumbprint(), before.thumbprint());
    assert.equal(a.engine.hostId(), id);
    assert.equal((await a.engine.hostKey()).thumbprint(), rotated.thumbprint());
  } finally {
    a.close();
  }
});

test("R1 M6: only security's exit 44 makes a new host key; an error, a timeout or an empty answer fails the load and writes nothing", async () => {
  const { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { keychainKeyStore, loadHostKey, memoryKeyStore } = await import("../dist/sync/host-key.js");
  const dir = mkdtempSync(join(tmpdir(), "kairos-fake-security-"));
  try {
    const writes = join(dir, "writes");
    const fake = (name, findBody) => {
      const path = join(dir, name);
      // `-i` is the write path (stdin); anything else is find-generic-password.
      writeFileSync(path, `#!/bin/sh\nif [ "$1" = "-i" ]; then cat >> "${writes}"; exit 0; fi\n${findBody}\n`, { mode: 0o755 });
      return path;
    };
    // Not found (44): a key is made and written once.
    // After the write, find answers the written secret (the read-back loadHostKey does).
    await loadHostKey("host-1", keychainKeyStore("svc", fake("missing", `if [ -f "${writes}" ]; then sed -n 's/.* -w \\([^ ]*\\)$/\\1/p' "${writes}" | tail -1; exit 0; fi; exit 44`)));
    assert.equal(readFileSync(writes, "utf8").split("\n").filter((l) => l.startsWith("add-generic-password")).length, 1);
    rmSync(writes);
    for (const [name, body, timeout] of [["denied", "exit 1", 10_000], ["slow", "sleep 5; exit 44", 300], ["empty", "exit 0", 10_000]]) {
      await assert.rejects(loadHostKey("host-1", keychainKeyStore("svc", fake(name, body), timeout)), /security find-generic-password/, name);
      assert.equal(existsSync(writes), false, `${name}: no key written`);
    }
    // An existing key is read and used as is.
    const memory = memoryKeyStore();
    const made = await loadHostKey("host-1", memory);
    const secret = memory.items.get("host-1");
    const found = await loadHostKey("host-1", keychainKeyStore("svc", fake("found", `echo '${secret}'`)));
    assert.equal(found.thumbprint(), made.thumbprint());
    assert.equal(existsSync(writes), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R1 M7: only approved, unrevoked members seen in 30 days hold the log; with none, the log stays bounded", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms });
  try {
    const project = a.createProject("Kairos");
    a.createTask(project.project_id, "old");
    const logged = () => a.db.prepare("SELECT count(*) AS n FROM sync_changes WHERE origin_host_id = ?").get(a.hostId).n;
    const before = logged();
    assert.ok(before > 0);
    // A peer that said hello (vector 0) but is no member holds nothing back.
    await a.storage.apply("sync.peer_seen", { host_id: b.hostId, label: "Mac Mini", vector: {} });
    base.ms += 31 * 24 * 60 * 60_000;
    await a.storage.apply("sync.peer_seen", { host_id: b.hostId, label: "Mac Mini" });
    // A revoked member holds nothing back either.
    a.trust(b, { revoked: true });
    // A live member with vector 0 does hold it.
    const c = await TestHost.create({ label: "Studio", clock: () => base.ms });
    try {
      a.trust(c);
      await a.storage.apply("sync.peer_seen", { host_id: c.hostId, label: "Studio", vector: {} });
      assert.equal((await a.engine.prune()).pruned, 0, "a live member that lacks the entries keeps them");
      // Unseen for 30 days: it drops out (it resnapshots when it returns), and the log is pruned.
      base.ms += 31 * 24 * 60 * 60_000;
      const out = await a.engine.prune();
      assert.equal(out.pruned, before, "every entry older than 30 days goes once no live member lacks it");
      assert.equal(logged(), 0);
    } finally {
      await c.close();
    }
    // No members at all (sync off): entries older than 30 days are pruned too.
    const d = await TestHost.create({ label: "Solo", clock: () => base.ms });
    try {
      const p = d.createProject("Solo");
      d.createTask(p.project_id, "x");
      assert.equal((await d.engine.prune()).pruned, 0, "young entries stay");
      base.ms += 31 * 24 * 60 * 60_000;
      assert.ok((await d.engine.prune()).pruned > 0, "old entries go with no members");
    } finally {
      await d.close();
    }
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 M5 (repro D): after a restart the local clock stays within local time + 5 min of a peer's far-ahead HLC", async () => {
  const base = { ms: 1_900_000_000_000 };
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms + 24 * 3600_000 });
  let b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms });
  try {
    // B owns the project; A (a day ahead) edits it, so B's log holds a far-ahead HLC (parked as
    // clock_ahead) when B restarts.
    const p = b.command("project.create", { name: "Clock", task_prefix: "CLK" });
    const link = linkPair(a, b);
    await link.connect();
    await a.engine.addProject(p.project_id);
    a.createTask(p.project_id, "from the fast Mac");
    await a.engine.syncNow();
    await b.engine.syncNow();
    assert.ok(b.db.prepare("SELECT count(*) AS n FROM sync_changes WHERE origin_host_id = ?").get(a.hostId).n > 0, "A's far-ahead change is in B's log");
    link.cut();
    const lastOwn = () => Number(b.db.prepare("SELECT hlc FROM sync_changes WHERE origin_host_id = ? ORDER BY seq DESC LIMIT 1").get(b.hostId).hlc.slice(0, 13));
    b.createTask(p.project_id, "before restart");
    const before = lastOwn();
    assert.ok(before - base.ms <= 5 * 60_000, "capped before the restart");
    await b.engine.stop();
    b = await TestHost.reopen(b);
    b.createTask(p.project_id, "after restart");
    assert.ok(lastOwn() - base.ms <= 5 * 60_000, `capped after the restart (${lastOwn() - base.ms} ms ahead)`);
    assert.ok(lastOwn() >= before, "own HLCs never go back");
  } finally {
    await a.close();
    await b.close();
  }
});

test("R1 M5 part 2: a change more than 5 min ahead parks as clock_ahead and applies with its original HLC once local time catches up; both Macs agree", async () => {
  const base = { ms: 1_900_000_000_000 };
  const day = 24 * 3600_000;
  const a = await TestHost.create({ label: "MacBook", clock: () => base.ms + day });
  const b = await TestHost.create({ label: "Mac Mini", clock: () => base.ms });
  try {
    const p = b.createProject("Clock");
    const t = b.createTask(p.project_id, "first");
    const link = linkPair(a, b);
    await link.connect();
    await a.engine.addProject(p.project_id);
    assert.equal(a.task(t.task_id).title, "first");
    // A's clock runs a day ahead: its edit waits on B instead of winning every later edit at once.
    a.updateTask(t.task_id, { title: "from the fast Mac" });
    await a.engine.syncNow();
    await b.engine.syncNow();
    const parked = b.db.prepare("SELECT reason FROM sync_pending").all();
    assert.deepEqual(parked.map((r) => r.reason), ["clock_ahead"]);
    assert.equal(b.task(t.task_id).title, "first");
    // B edits now; the fast edit still has the later HLC, so once applied it wins on both Macs.
    b.updateTask(t.task_id, { title: "from B, now" });
    await b.engine.syncNow();
    await a.engine.syncNow();
    assert.equal(a.task(t.task_id).title, "from the fast Mac", "on A the later HLC already won");
    base.ms += day;
    await b.engine.syncNow();
    assert.deepEqual(b.db.prepare("SELECT reason FROM sync_pending").all(), []);
    assert.equal(b.task(t.task_id).title, "from the fast Mac", "applied with its original HLC");
    assert.deepEqual(a.dump(), b.dump());
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});

test("KAI-343: revoked peers disappear from sync.status and sync.catalog", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "NODE2-old" });
  const c = await TestHost.create({ label: "NODE2" });
  try {
    a.trust(b, { revoked: true });
    a.trust(c, { revoked: false });
    const project = a.createProject("Alpha");
    const linkB = linkPair(a, b);
    const linkC = linkPair(a, c);
    await linkB.connect();
    await linkC.connect();
    linkB.cut();
    const status = await a.engine.status();
    assert.deepEqual(status.peers.map((p) => p.host_id), [c.hostId], "revoked peer excluded from status.peers");
    const catalog = await a.engine.catalog();
    const alpha = catalog.projects.find((p) => p.project_id === project.project_id);
    assert.deepEqual(alpha.hosts.map((h) => h.host_id).sort(), [a.hostId, c.hostId].sort(), "revoked peer excluded from catalog");
    linkC.cut();
  } finally {
    await a.close();
    await b.close();
    await c.close();
  }
});

test("KAI-343: schema-only skew keeps real cell state while protocol major mismatch marks cells needs_update", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "NODE2" });
  try {
    a.trust(b, { revoked: false });
    const p = a.createProject("Skew");
    const link = linkPair(a, b);
    await link.connect();
    a.db.prepare("UPDATE sync_peers SET schema_version = 1, protocol_version = '1.0' WHERE host_id = ?").run(b.hostId);
    const skewStatus = await a.engine.status();
    const skewPeer = skewStatus.peers.find((x) => x.host_id === b.hostId);
    assert.equal(skewPeer.schema_skew, true);
    assert.equal(skewPeer.protocol_mismatch, false);
    const skewCell = skewStatus.projects.find((x) => x.project_id === p.project_id).cells.find((x) => x.host_id === b.hostId);
    assert.equal(skewCell.state, "not_here");
    a.db.prepare("UPDATE sync_peers SET protocol_version = '2.0' WHERE host_id = ?").run(b.hostId);
    const protoStatus = await a.engine.status();
    const protoPeer = protoStatus.peers.find((x) => x.host_id === b.hostId);
    assert.equal(protoPeer.protocol_mismatch, true);
    const protoCell = protoStatus.projects.find((x) => x.project_id === p.project_id).cells.find((x) => x.host_id === b.hostId);
    assert.equal(protoCell.state, "needs_update");
    link.cut();
  } finally {
    await a.close();
    await b.close();
  }
});
