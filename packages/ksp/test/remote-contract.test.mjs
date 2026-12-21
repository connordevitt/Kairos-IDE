// M12 remote access (KAI-094 strategy section 6.3): the remote_access column, the remote rows,
// and the consistency rules registry-core enforces for them.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";

const registry = new ksp.KspRegistry();

// Strategy section 6.3 "Remote role rows". attention.set is its acknowledge variant only (lead, 2026-11-27).
const EXPECTED = {
  observe: ["hello", "remote.whoami", "project.list", "task.list", "task.get", "agent.get", "attention.list", "session.list", "session.attach", "terminal.snapshot", "terminal.ack", "event.subscribe", "usage.query", "library.list",
    "canvas.list", "canvas.get", "canvas.read", "canvas.watch", "canvas.draft.get", "canvas.frame", "schedule.list",
    // attention.notice_file (KAI-156): the phone reads a kairos notify notice's attached file, scoped by the record's task.
    "attention.notice_file",
    "file.outputs.list", "file.outputs.read",
    // project.repositories (KAI-327): New Task's worktree toggle on the phone, scoped by its project.
    "project.repositories",
    // settings.get (KAI-161): paired devices read all CoreSettings.
    "settings.get",
    // KAI-242: New Task's model menus on the phone; CLI model names only, no project data.
    "models.list",
    // file.diff and qchat.get (KAI-186, the maintainer 2026-12-10): the phone's Review diffs, scoped by the
    // workspace's agent, and its session grid's Orchestrator tile, scoped by the task chat's key.
    "file.diff", "qchat.get",
    // KAI-161: full mobile Settings parity (Updates, Reports).
    "install.status", "report.schedules", "report.list", "report.get",
    // KAI-306: a phone reports its own settings at any level; the record is always the caller's.
    "settings.device.report"],
  // file.outputs.list and file.outputs.read at observe (KAI-156 lane D): the phone's Outputs list and its
  // read-only Markdown, scoped by task_id and confined by kairosd to the task's outputs/ folder.
  // file.outputs.open (reveal or open on the Mac) stays null.
  // schedule.* (KAI-128): the phone's Schedule screen reads at observe; adding, cancelling, or retiming a
  // scheduled launch is a deferred session.create, so it needs operate.
  // canvas.* (KAI-119 D2, 2026-12-03): the phone lists, views, and edits canvases, scoped by the canvas's task.
  // library.list at observe: the phone's library screen (M7 section 5, KAI-115), scoped by its task_id or project_id.
  // task.create at respond: KAI-094 round 2, lead 2026-12-02.
  // prompt.record with it: New Task names blank fields from the prompt on the phone too (KAI-094 round 2).
  respond: ["attention.set", "status.feedback", "task.create", "prompt.record", "canvas.feedback", "canvas.upload", "canvas.end", "canvas.draft.put"],
  operate: ["lease.acquire", "terminal.input", "terminal.resize", "session.create", "session.resume", "session.terminate", "task.update",
    "schedule.add", "schedule.cancel", "schedule.retime",
    // settings.update (KAI-161): operate devices may change any CoreSettings key; observe/respond stay refused.
    "settings.update",
    // KAI-306: another device's settings need what settings.update needs.
    "settings.device.get", "settings.device.update",
    // KAI-161: full mobile Settings parity (Updates drain and Reports actions/schedules require operate).
    "install.drain", "report.generate", "report.cancel", "report.mark_read", "report.schedule_set", "report.schedule_delete"],
};

test("M12: every daemon-bound row's remote_access matches strategy section 6.3; everything else is null", () => {
  const actual = { observe: [], respond: [], operate: [] };
  for (const row of registry.rows) {
    assert.ok(row.remote_access === null || ksp.REMOTE_ACCESS_LEVELS.includes(row.remote_access), row.type);
    if (row.kind === "evt" && row.direction === "to_client") continue;
    if (row.remote_access !== null) actual[row.remote_access].push(row.type);
  }
  for (const level of Object.keys(EXPECTED)) assert.deepEqual(actual[level].sort(), [...EXPECTED[level]].sort(), level);
});

test("M12: remote and device administration is never remote, and remote.state goes only to event.push connections", () => {
  for (const row of registry.rows.filter((r) => /^(remote|device)\./.test(r.type) && r.type !== "remote.whoami")) {
    assert.equal(row.remote_access, null, row.type);
  }
  for (const type of ["remote.status", "remote.configure", "device.pair_begin", "device.pair_cancel", "device.list", "device.update", "device.revoke"]) {
    assert.deepEqual(registry.lookup(type).roles, ["desktop", "cli"], type);
  }
  assert.deepEqual(registry.lookup("remote.whoami").roles, [], "remote.whoami is remote only");
  const state = registry.lookup("remote.state");
  assert.equal(state.capability, "event.push");
  assert.equal(state.remote_access, null);
  assert.ok(!registry.roles.includes("remote"), "the local endpoint never lists the remote role");
});

test("M12: attention.set registers only op acknowledge, at respond", () => {
  const row = registry.lookup("attention.set", { op: "acknowledge" });
  assert.equal(row.class, "Mutation");
  assert.equal(row.remote_access, "respond");
  assert.equal(registry.lookup("attention.set", { op: "raise" }), undefined);
});

test("M12: remoteAccessAllows orders observe < respond < operate and refuses null rows", () => {
  assert.equal(ksp.remoteAccessAllows("operate", "observe"), true);
  assert.equal(ksp.remoteAccessAllows("respond", "respond"), true);
  assert.equal(ksp.remoteAccessAllows("respond", "operate"), false);
  assert.equal(ksp.remoteAccessAllows("operate", null), false);
});

test("M12: the new error codes have their retryable values and E_TAILSCALE_UNAVAILABLE details are checked", () => {
  for (const code of ["E_REMOTE_OFF", "E_TAILSCALE_UNAVAILABLE", "E_PORT_IN_USE", "E_PAIRING_INVALID", "E_PAIRING_EXPIRED", "E_DEVICE_REVOKED", "E_ACCESS_LEVEL"]) {
    assert.equal(ksp.ERROR_CODES[code]?.retryable, false, code);
    assert.equal(ksp.ERROR_CODES[code].owner, "M12", code);
  }
  assert.equal(registry.validateErrorDetails("E_TAILSCALE_UNAVAILABLE", { check: "https_certs" }), null);
  assert.notEqual(registry.validateErrorDetails("E_TAILSCALE_UNAVAILABLE", { check: "made_up" }), null);
});

test("M12: a row granting remote administration, or naming the remote role, fails the parity check", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ksp-v1-remote-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ksp.KSP_SCHEMA_DIR, dir, { recursive: true });
  const file = join(dir, "messages.json");
  const original = readFileSync(file, "utf8");
  const edit = (fn) => { const m = JSON.parse(original); fn(m.messages); writeFileSync(file, JSON.stringify(m)); };
  edit((rows) => { rows.find((r) => r.type === "device.revoke").remote_access = "operate"; });
  assert.throws(() => new ksp.KspRegistry(dir), /administration is never remote/);
  edit((rows) => { rows.find((r) => r.type === "task.get").roles.push("remote"); });
  assert.throws(() => new ksp.KspRegistry(dir), /granted by remote_access|unknown role remote/);
  edit((rows) => { delete rows.find((r) => r.type === "task.get").remote_access; });
  assert.throws(() => new ksp.KspRegistry(dir), /needs remote_access/);
});
