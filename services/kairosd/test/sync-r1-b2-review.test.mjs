// KAI-193 R1 review of L1's B2 (2870e92c), adopted by L1: B2-1 and B2-2.
// Both tests fail at 2870e92c.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TestHost, linkPair } from "./sync-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const needs = (h, id) => h.db.prepare("SELECT needs_snapshot FROM sync_subscriptions WHERE project_id = ?").get(id)?.needs_snapshot;

// m8 + 2870e92c: addProject on a project this Mac already keeps sets needs_snapshot=1 for good, so its
// hello no longer lists the project as complete. Since 2870e92c a Mac snapshots only from a peer that
// holds the project completely, so no other Mac can ever take it: they stall silently, nothing parked.
test("R1 B2-1: keeping a project this Mac already keeps changes nothing, and peers still get it", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const c = await TestHost.create({ label: "Studio" });
  try {
    const p = a.command("project.create", { name: "Alpha", task_prefix: "ALP" });
    const t = a.createTask(p.project_id, "alpha task");
    await a.engine.addProject(p.project_id); // e.g. Keep pressed again, or `kairos sync project add`
    assert.equal(needs(a, p.project_id), 0, `a project this ${THIS_HOST} created and keeps is complete here`);
    const link = linkPair(a, c);
    await link.connect();
    await c.engine.addProject(p.project_id);
    for (let i = 0; i < 3; i += 1) { await a.engine.syncNow(); await c.engine.syncNow(); }
    assert.equal(c.task(t.task_id)?.title, "alpha task", "the Studio gets the project");
    assert.equal(needs(c, p.project_id), 0);
    link.cut();
  } finally { await a.close(); await c.close(); }
});

// B3 x B2: a Mac whose copy of a project still has parked rows (here: the project row waits as
// 'unique' on a prefix clash, its task as 'parent') lists it as complete, and its vector covers the
// origin's changes, so the origin's remove is allowed and its only applied copy goes.
test("R1 B2-2: a Mac with parked rows of a project is not a keeper of it", async () => {
  const a = await TestHost.create({ label: "MacBook" });
  const b = await TestHost.create({ label: "Mac Mini" });
  const c = await TestHost.create({ label: "Studio" });
  try {
    const pa = a.command("project.create", { name: "Alpha", task_prefix: "KAI" });
    const pb = b.command("project.create", { name: "Beta", task_prefix: "KAI" });
    a.createTask(pa.project_id, "alpha task");
    const bc = linkPair(b, c);
    await bc.connect(); await b.engine.syncNow(); await c.engine.syncNow(); bc.cut(); // Beta takes KAI on the Studio; the Mac Mini goes away
    const ac = linkPair(a, c);
    await ac.connect(); await a.engine.syncNow(); await c.engine.syncNow(); // Alpha waits there as 'unique'
    await c.engine.addProject(pa.project_id);
    a.trust(c); c.trust(a);
    for (let i = 0; i < 3; i += 1) { await a.engine.syncNow(); await c.engine.syncNow(); }
    const parked = c.db.prepare("SELECT count(*) AS n FROM sync_pending").get().n + c.db.prepare("SELECT count(*) AS n FROM sync_pending_rows").get().n;
    assert.ok(parked > 0, "precondition: the Studio's copy of Alpha has parked rows");
    await assert.rejects(a.engine.removeProject(pa.project_id), new RegExp(String.raw`No other ${THIS_HOST} has a full copy`), "the Studio does not hold Alpha completely yet");
    ac.cut();
    void pb;
  } finally { await a.close(); await b.close(); await c.close(); }
});
