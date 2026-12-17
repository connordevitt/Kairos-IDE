// KAI-193 L1 (M21): the Sync group through a real in-process kairosd under strict schemas. The
// writer captures changes from ordinary M8 commands into the log, sync.status and sync.catalog
// answer for L4's screen, and sync.project.remove/add work on this Mac only. No peer is linked:
// L2 hands the engine links only while sync is on, so this daemon dials nobody.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { cmd } from "./remote-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const ok = (response) => {
  assert.equal(response.ok, true, JSON.stringify(response.error ?? response).slice(0, 600));
  return response.body;
};

test("sync.* over the wire: status, catalog, capture of M8 commands, remove and add on this Mac", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false } });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  try {
    await c.hello({ token, role: "desktop", capabilities: [] });
    const project = ok(await c.request("project.create", cmd({ name: "Synced", task_prefix: "SYN" })));
    const task = ok(await c.request("task.create", cmd({ project_id: project.project_id, title: "captured" })));
    const status = ok(await c.request("sync.status", {}));
    assert.match(status.host.host_id, /^[0-9a-f-]{36}$/);
    assert.equal(status.host.protocol_version, "1.0");
    assert.ok(status.host.log_entries >= 2, `project and task captured (${status.host.log_entries})`);
    assert.ok(status.host.subscriptions.includes(project.project_id), "a project made here is kept here");
    assert.deepEqual(status.peers, []);
    // L4's matrix: this Mac as the one header, one cell per project.
    assert.equal(status.host_id, status.host.host_id);
    assert.deepEqual(status.hosts.map((h) => [h.self, h.online, h.sync_protocol]), [[true, true, 1]]);
    const cell = status.projects.find((p) => p.project_id === project.project_id).cells[0];
    assert.equal(cell.state, "up_to_date");
    assert.equal(typeof cell.synced_at, "string");
    const catalog = ok(await c.request("sync.catalog", { project_id: project.project_id }));
    assert.equal(catalog.projects.length, 1);
    assert.equal(catalog.projects[0].hosts[0].subscribed, true);
    assert.equal(catalog.projects[0].hosts[0].installed, true);
    assert.equal(catalog.projects[0].hosts[0].running_agents, 0);
    assert.equal(catalog.projects[0].prefix, catalog.projects[0].task_prefix);
    // M2 (KAI-193): the engine's wire rows are peer-only. A local client (desktop or CLI) is refused,
    // so nothing but an authenticated peer Mac can claim a host_id; peer-gateway.test.mjs calls them as a peer.
    for (const [type, body] of [
      ["sync.hello", { host_id: "01a00000-0000-7000-8000-0000000000aa", label: "Fake", schema_version: 24, protocol_version: "1.0", app_version: "test", vector: {}, subscriptions: [], conflicts: {}, wall_ms: Date.now() }],
      ["sync.pull", { vector: {} }],
      ["sync.push", cmd({ host_id: "01a00000-0000-7000-8000-0000000000aa", changes: [] })],
      ["sync.snapshot", { project_id: project.project_id }],
    ]) {
      const refused = await c.request(type, body);
      assert.equal(refused.ok, false, `${type} is refused to a local client`);
      assert.equal(refused.error.code, "E_ROLE_FORBIDDEN", `${type}: ${refused.error.code}`);
    }
    // R1 M2/M7: a refused local hello leaves no sync_peers row.
    assert.ok(!ok(await c.request("sync.status", {})).peers.some((p) => p.host_id === "01a00000-0000-7000-8000-0000000000aa"), "no sync_peers row from a desktop hello");
    // R1 B3: with sync off and no other Mac holding it, remove refuses and keeps everything.
    const remove = await c.request("sync.project.remove", cmd({ project_id: project.project_id }));
    assert.equal(remove.ok, false);
    assert.equal(remove.error.code, "E_REFUSED");
    assert.equal(remove.error.message, `No other ${THIS_HOST} has a full copy of this project yet; removing it here would delete its only copy.`);
    const after = ok(await c.request("sync.status", {}));
    assert.ok(after.host.subscriptions.includes(project.project_id));
    assert.equal((await c.request("task.get", { task_id: task.task_id })).ok, true, "the task is still here");
    // A preview needs L2's installer, which this daemon does not have yet.
    const preview = await c.request("sync.project.add", cmd({ project_id: project.project_id, preview: true }));
    assert.equal(preview.ok, false);
    assert.equal(preview.error.code, "E_NOT_READY");
    const removeAll = await c.request("sync.project.remove", cmd({ project_id: "00000000-0000-7000-8000-000000000000" }));
    assert.equal(removeAll.ok, false);
    assert.equal(removeAll.error.code, "E_REFUSED");
  } finally {
    c.close();
    daemon.stop();
    await daemon.stopped;
  }
});
