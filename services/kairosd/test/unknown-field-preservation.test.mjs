// Outline 2.3 gate (KAI-059): unknown-field preservation on read-modify-write paths, under the
// freeze rule the maintainer approved on 2026-12-02 (option A of the KAI-058 freeze proposal).
// Storage is typed columns (B10), so an older kairosd cannot keep a field it does not know. What it
// guarantees instead: an update never resets a field the request did not send. A patch row changes
// only the fields it names; the whole-object rows keep every omitted optional field on update
// (report.schedule_set), or have none yet and must keep any a later minor adds (canvas.draft.put,
// M4 section 4.2). Then an older client that drops a field it does not know (or never
// sends it) cannot erase a value a newer client set. M4-C12 ("unknown fields are ignored") stays in
// ksp-protocol.test.mjs; this suite adds the "preserved" half.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";

const REGISTRY = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/messages.json", import.meta.url), "utf8"));

/**
 * Every Mutation row, by how it writes:
 * - create: makes a new record from the request; nothing stored to preserve.
 * - action: a transition or effect named by IDs; it writes no client-supplied record fields.
 * - patch: updates an existing record and changes only the fields the request names.
 * - whole: replaces an existing record from one object; omitted optional fields are kept on update.
 * A new Mutation row fails this suite until it is classified here.
 */
const WRITES = {
  "project.create": "create", "task.create": "create", "project.add_repository": "create", "project.setup": "create",
  "project.archive": "action", "project.restore": "action", "project.delete": "action", // KAI-340
  "attention.set": "action", "notification.claim": "action", "notification.report": "action",
  "task.update": "patch", "agent.update": "patch", "agent.activity": "patch", "agent.report": "create",
  "session.create": "create", "session.terminate": "action", "session.resume": "action", "session.suspend_for_restart": "action", "session.resume_paused": "action", "session.pause": "action",
  "data.place": "create", "data.ensure": "action", "settings.update": "patch", "prompt.record": "create",
  "cleanup.execute": "action", "workspace.purge": "action", "placement.resolve": "create",
  "workspace.fetch": "action", "workspace.push": "action", "workspace.pr_create": "create", "workspace.remote_delete": "action",
  "repository.configure": "patch", "remote.configure": "patch",
  "device.pair_begin": "create", "device.pair_cancel": "action", "device.update": "patch", "device.revoke": "action",
  "file.save": "action",
  "development.mutate": "patch", "development.import_fq": "create", "development.sync": "action", "development.contract_sign": "create",
  "development.contract_revoke": "action", "development.contract_discard_draft": "action", "development.contract_generate": "create", "development.map": "action",
  "report.generate": "create", "report.cancel": "action", "report.mark_read": "action", "report.schedule_set": "whole", "report.schedule_delete": "action",
  "library.commit": "create", "library.document": "create", "library.link": "create", "library.unlink": "action", "library.export": "action", "library.delete": "action",
  // M19 canvas (KAI-116, KAI-119; services/kairosd/src/canvas/service.ts). open makes the session or
  // resumes it, keeping the stored title, viewport and agent_name a resume omits (tested below);
  // reply and feedback append a chat or feedback item; ack, end and browser are transitions or
  // effects named by the key; draft.put replaces the draft, last writer wins.
  "canvas.open": "create", "canvas.reply": "create", "canvas.feedback": "create",
  "canvas.ack": "action", "canvas.end": "action", "canvas.browser": "action",
  "canvas.draft.put": "whole",
  // KAI-128 schedules (M8 section 3.7): add makes a new schedule; cancel deletes and retime moves
  // fire_at, each named by the schedule's id. Neither carries a stored record's other fields.
  "schedule.add": "create", "schedule.cancel": "action", "schedule.retime": "patch",
  "install.drain": "action",
  "node.screen.open": "action", // KAI-191: opens an SSH tunnel; stores nothing
  "node.link": "action", // KAI-191: starts or ends an SSH link; kairosd keeps one flag of its own in nodes.json
  "peer.link_setup": "action", // KAI-191: unlocks the node's Keychain and turns sync on; stores none of the body
  // ECX-030 (services/kairosd/src/approvals/service.ts): types a key into the agents' open dialogs; stores nothing.
  "approval.answer": "action",
  // KAI-295 (services/kairosd/src/core-agents/cleaner.ts): start a run; set one flag on the named tasks through task.update.
  "cleaner.run": "action", "cleaner.decide": "action",
  "project.update": "patch", // KAI-156 lane F: changes only task_prefix (and, with rekey, task keys)
  // KAI-130 QChat (services/kairosd/src/qchat/service.ts): send appends a user message and tab.create
  // makes a tab; stop, clear, tab.close and tab.select act on the chat or tab their IDs name.
  "qchat.send": "create", "qchat.tab.create": "create",
  "qchat.stop": "action", "qchat.clear": "action", "qchat.tab.close": "action", "qchat.tab.select": "action",
  // KAI-156 (services/kairosd/src/ksp/attention.ts): attention.notify makes a new attention record every time.
  "attention.notify": "create",
  "attention.notice_view": "action", // KAI-231: marks the notices its IDs name viewed
  // KAI-193 L2 (services/kairosd/src/remote/peer/service.ts): configure sets the one sync switch
  // field; join_request makes a new join; approve, deny and revoke are transitions named by an ID.
  "peer.configure": "patch", "peer.join_request": "create", "peer.join_approve": "action", "peer.join_deny": "action", "peer.revoke": "action",
  // KAI-156 lane D (services/kairosd/src/files-api/service.ts): reveals or opens the outputs/ file its task and path name; stores only the receipt.
  "file.outputs.open": "action",
  // KAI-338 (services/kairosd/src/files-api/service.ts): reveals or opens a file on this Mac; stores only the receipt.
  "file.open": "action",
  // KAI-193 L1 (services/kairosd/src/sync/engine.ts): push merges a peer's logged changes by field
  // clock (fields come from the change log, not the request); add and remove change only this
  // host's subscription and clones.
  "sync.push": "action", "sync.project.add": "action", "sync.project.remove": "action",
  // KAI-193 L3 (services/kairosd/src/sync/files/register.ts): fetches the file its file_id names; stores only the receipt.
  "sync.files.fetch": "action",
  // KAI-193 L5: owner.request relays one request to another Mac; it stores nothing here, and the
  // owner's own row (session.create, task.update, prompt.record) applies its classification there.
  "owner.request": "action",
  // KAI-306 (services/kairosd/src/remote/store-module.ts): update sets only the settings it names; report
  // replaces this phone's own values, which only that phone writes, and keeps the closed list's keys alone.
  "settings.device.update": "patch", "settings.device.report": "action",
  // KAI-193 L5: owner.agent_update runs agent.update's own handler for a peer.
  "owner.agent_update": "action",
  // KAI-298 vault (services/kairosd/src/vault/service.ts): set keeps the kind, description and value a
  // request omits, and configure the auto-lock minutes; import_env and request add records; the rest
  // are transitions named by the project, key or request.
  "vault.set": "patch", "vault.configure": "patch", "vault.import_env": "create", "vault.request": "create",
  "vault.delete": "action", "vault.unlock": "action", "vault.lock": "action", "vault.dismiss_request": "action",
};

test("every Mutation row is classified as create, action, patch or whole, and whole rows are only the ones this suite tests", () => {
  const mutations = new Set(REGISTRY.messages.filter((r) => r.class === "Mutation").map((r) => r.type));
  assert.deepEqual([...mutations].filter((type) => !(type in WRITES)), [], "classify every new Mutation row in WRITES");
  assert.deepEqual(Object.keys(WRITES).filter((type) => !mutations.has(type)), [], "WRITES names only registered Mutation rows");
  assert.deepEqual(Object.entries(WRITES).filter(([, w]) => w === "whole").map(([type]) => type), ["report.schedule_set", "canvas.draft.put"]);
});

/** Started daemons; each test stops its own in a finally, before the temp directory goes. */
const live = [];
async function stopAll() {
  while (live.length > 0) await live.pop()();
}

async function boot(t, { lax = false } = {}) {
  const support = tempSupport(t);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, testNoDialogs: true, echo: () => {}, testReports: { timers: false, resultsRoot: null } });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close(); break; }
    catch (error) { if (Date.now() > deadline) throw error; }
  }
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token, role: "desktop", capabilities: [] });
  // A non-strict client sends what an older or newer client would, so kairosd's own check answers it.
  const loose = lax ? await ksp.KspClient.connect(socketPath(support), { strict: false }) : null;
  if (loose !== null) await loose.hello({ token, role: "desktop", capabilities: [] });
  live.push(async () => { c.close(); loose?.close(); daemon.stop(); await daemon.stopped; });
  const call = async (type, body) => {
    const response = await c.request(type, body);
    assert.equal(response.ok, true, `${type}: ${JSON.stringify(response.error ?? null)}`);
    return response.body;
  };
  return { call, support, raw: loose === null ? null : (type, body) => loose.request(type, body) };
}

test("report.schedule_set (whole): an update keeps every omitted optional field; explicit values still change them", { timeout: 60_000 }, async (t) => {
  try { await scheduleKeeps(t); } finally { await stopAll(); }
});

async function scheduleKeeps(t) {
  const { call } = await boot(t);
  const project = await call("project.create", { command_id: uuidv7(), name: "Preservation" });
  const created = (await call("report.schedule_set", { command_id: uuidv7(), schedule: {
    kind: "user", scope: { type: "project", id: project.project_id }, params: { include_idle: true }, cadence: "weekly", at_minute: 540, weekday: 1, enabled: false,
  } })).schedule;
  // An older client edits the time only. It sends no scope, params or enabled, plus a field it carries but kairosd does not know.
  const updated = (await call("report.schedule_set", { command_id: uuidv7(), schedule: { id: created.id, kind: "user", cadence: "weekly", at_minute: 600, weekday: 2, since_1_9_field: "x" } })).schedule;
  assert.equal(updated.at_minute, 600);
  assert.equal(updated.weekday, 2);
  assert.deepEqual(updated.scope, created.scope, "scope kept");
  assert.deepEqual(updated.params, created.params, "params kept");
  assert.equal(updated.enabled, false, "a disabled schedule is not re-enabled by an update that did not mention it");
  const listed = (await call("report.schedules", {})).schedules.find((s) => s.id === created.id);
  assert.deepEqual({ scope: listed.scope, params: listed.params, enabled: listed.enabled }, { scope: created.scope, params: created.params, enabled: false });
  // Explicit values still apply.
  const changed = (await call("report.schedule_set", { command_id: uuidv7(), schedule: { id: created.id, kind: "user", cadence: "daily", at_minute: 600, enabled: true, params: {}, scope: { type: "all" } } })).schedule;
  assert.equal(changed.enabled, true);
  assert.deepEqual(changed.params, {});
  assert.equal(changed.scope.type, "all");
  // A new schedule (no id) still takes the documented defaults.
  const fresh = (await call("report.schedule_set", { command_id: uuidv7(), schedule: { kind: "user", cadence: "daily", at_minute: 0 } })).schedule;
  assert.equal(fresh.enabled, true);
  assert.equal(fresh.scope.type, "all");
}

test("task.update and settings.update (patch): fields a request does not name keep their values", { timeout: 60_000 }, async (t) => {
  try { await patchKeeps(t); } finally { await stopAll(); }
});

async function patchKeeps(t) {
  const { call } = await boot(t);
  const project = await call("project.create", { command_id: uuidv7(), name: "Patch" });
  const task = await call("task.create", { command_id: uuidv7(), project_id: project.project_id, title: "Keep my title" });
  const summarized = await call("task.update", { command_id: uuidv7(), task_id: task.task_id, expected_revision: task.revision, summary: "Keep my summary", priority: "high" });
  const moved = await call("task.update", { command_id: uuidv7(), task_id: task.task_id, expected_revision: summarized.task.revision, status: "in-progress", since_1_9_field: { nested: 1 } });
  const view = (await call("task.get", { task_id: task.task_id })).task;
  for (const v of [moved.task, view]) {
    assert.equal(v.title, "Keep my title");
    assert.equal(v.summary, "Keep my summary");
    assert.equal(v.priority, "high");
  }
  assert.equal(view.status, "in-progress");

  const before = (await call("settings.get", {})).settings;
  const flipped = (await call("settings.update", { command_id: uuidv7(), changes: { "activity.enabled": !before["activity.enabled"] } })).settings;
  assert.equal(flipped["activity.enabled"], !before["activity.enabled"]);
  await call("settings.update", { command_id: uuidv7(), changes: { "development.steward": !flipped["development.steward"], "since_1_9.key": true } });
  const final = (await call("settings.get", {})).settings;
  assert.equal(final["activity.enabled"], !before["activity.enabled"], "an update to another setting keeps this one");
  assert.equal(final["development.steward"], !flipped["development.steward"]);
  assert.equal(final["capture.enabled"], before["capture.enabled"]);
}

// ---- canvas (M19) -------------------------------------------------------------------------------

/** A task with key PRE-1 and a mockup file to open a canvas on. */
async function canvasTask(call, support) {
  const project = await call("project.create", { command_id: uuidv7(), name: "Canvas preservation" });
  await call("task.create", { command_id: uuidv7(), project_id: project.project_id, title: "Canvas", key: "PRE-1" });
  const mock = join(support, "mock");
  mkdirSync(mock, { recursive: true });
  const file = join(mock, "login.html");
  writeFileSync(file, "<!doctype html><html><head><title>Login</title></head><body><h1>Hi</h1></body></html>\n");
  return realpathSync(file);
}

test("canvas.open (create) on resume: a reopen that omits title, viewport and agent_name keeps them; explicit values still change them", { timeout: 60_000 }, async (t) => {
  try { await openKeeps(t); } finally { await stopAll(); }
});

async function openKeeps(t) {
  const { call, support } = await boot(t);
  const path = await canvasTask(call, support);
  const first = (await call("canvas.open", { command_id: uuidv7(), task: "PRE-1", path, title: "Login", viewport: "390x844", agent_name: "claude-a" })).session;
  assert.deepEqual({ title: first.title, viewport: first.viewport, agent_name: first.agent_name }, { title: "Login", viewport: "390x844", agent_name: "claude-a" });
  // An older client (or the agent hook) resumes with the path only, plus a field kairosd does not know.
  const resumed = (await call("canvas.open", { command_id: uuidv7(), task: "PRE-1", path, since_1_9_field: "x" })).session;
  const stored = (await call("canvas.get", { task: "PRE-1", key: first.key })).session;
  for (const v of [resumed, stored]) {
    assert.equal(v.key, first.key, "the same session resumes");
    assert.equal(v.title, "Login", "title kept");
    assert.equal(v.viewport, "390x844", "viewport kept");
    assert.equal(v.agent_name, "claude-a", "agent_name kept");
  }
  const changed = (await call("canvas.open", { command_id: uuidv7(), task: "PRE-1", path, title: "Signup", viewport: "mobile", agent_name: "claude-b" })).session;
  assert.deepEqual({ title: changed.title, agent_name: changed.agent_name }, { title: "Signup", agent_name: "claude-b" });
  assert.notEqual(changed.viewport, "390x844");
}

const CANVAS_SCHEMA = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/canvas.schema.json", import.meta.url), "utf8"));
/** canvas.draft.put request fields that only name the draft; none is stored. */
const DRAFT_LOCATORS = new Set(["command_id", "task", "key"]);
/** CanvasDraft fields kairosd sets on every put. */
const DRAFT_SERVER = new Set(["revision", "updated_at"]);
/**
 * Optional draft fields a put keeps when it omits them (M4 section 4.2, whole rows). v1.0 has none:
 * every stored field is required on put. A later minor that adds an optional draft field lists it
 * here with a sample value, and draftPut keeps the stored value when a put omits it.
 */
const DRAFT_KEPT = {};

/** Each way the draft.put schema lets a put reset a stored field; empty when the keep rule holds. */
function draftKeepGaps(schema, kept = DRAFT_KEPT) {
  const request = schema.$defs["canvas.draft.put.request"];
  const stored = schema.$defs.CanvasDraft;
  const required = new Set(request.required ?? []);
  const gaps = [];
  for (const field of Object.keys(stored.properties)) {
    if (DRAFT_SERVER.has(field)) continue;
    if (!(field in request.properties)) gaps.push(`${field}: stored, but a put cannot send it, so every put resets it`);
    else if (!required.has(field) && !(field in kept)) gaps.push(`${field}: optional on put but not in DRAFT_KEPT; a put that omits it must keep the stored value`);
  }
  for (const field of Object.keys(kept)) {
    if (required.has(field) || !(field in stored.properties) || DRAFT_LOCATORS.has(field)) gaps.push(`${field}: in DRAFT_KEPT but not an optional stored field`);
  }
  return gaps;
}

test("canvas.draft.put (whole): every stored draft field is required on put or kept when omitted; a later optional field fails until it is kept", () => {
  assert.deepEqual(draftKeepGaps(CANVAS_SCHEMA), []);
  // Negative checks: a later minor that adds an optional draft field, or relaxes a required one,
  // fails here until the field is kept.
  const later = structuredClone(CANVAS_SCHEMA);
  later.$defs["canvas.draft.put.request"].properties.since_1_1_label = { type: "string" };
  later.$defs.CanvasDraft.properties.since_1_1_label = { type: "string" };
  assert.deepEqual(draftKeepGaps(later), ["since_1_1_label: optional on put but not in DRAFT_KEPT; a put that omits it must keep the stored value"]);
  assert.deepEqual(draftKeepGaps(later, { ...DRAFT_KEPT, since_1_1_label: "x" }), []);
  const relaxed = structuredClone(CANVAS_SCHEMA);
  const put = relaxed.$defs["canvas.draft.put.request"];
  put.required = put.required.filter((field) => field !== "note");
  assert.deepEqual(draftKeepGaps(relaxed, {}), ["note: optional on put but not in DRAFT_KEPT; a put that omits it must keep the stored value"]);
  const serverOnly = structuredClone(CANVAS_SCHEMA);
  serverOnly.$defs.CanvasDraft.properties.since_1_1_seen = { type: "string" };
  assert.match(draftKeepGaps(serverOnly).join("\n"), /since_1_1_seen: stored, but a put cannot send it/);
});

test("canvas.draft.put (whole) on a live kairosd: a put that omits a required field is refused and resets nothing; a DRAFT_KEPT field keeps its value", { timeout: 60_000 }, async (t) => {
  try { await draftKeeps(t); } finally { await stopAll(); }
});

async function draftKeeps(t) {
  const { call, raw, support } = await boot(t, { lax: true });
  const path = await canvasTask(call, support);
  const { key } = (await call("canvas.open", { command_id: uuidv7(), task: "PRE-1", path })).session;
  const ref = { task: "PRE-1", key };
  const full = {
    edits: [{ id: "e1", kind: "text", selector: "h1", tag: "h1", before: "Hi", after: "Hello" }],
    viewport: "390x844", note: "keep me", artifact_sha256: "ab".repeat(32), surface: "desktop", ...DRAFT_KEPT,
  };
  let before = (await call("canvas.draft.put", { command_id: uuidv7(), ...ref, ...full })).draft;
  const storedFields = Object.keys(CANVAS_SCHEMA.$defs.CanvasDraft.properties).filter((field) => !DRAFT_SERVER.has(field));
  assert.ok(storedFields.length >= 5, "the draft's stored fields are listed");
  for (const field of storedFields) {
    const { [field]: _omitted, ...rest } = full;
    const answer = await raw("canvas.draft.put", { command_id: uuidv7(), ...ref, ...rest });
    if (field in DRAFT_KEPT) {
      assert.equal(answer.ok, true, `${field}: ${JSON.stringify(answer.error ?? null)}`);
      assert.deepEqual(answer.body.draft[field], before[field], `${field} kept when a put omits it`);
      before = answer.body.draft;
    } else {
      assert.equal(answer.ok, false, `a put without the required ${field} is refused, not applied with a reset ${field}`);
      assert.equal(answer.error.code, "E_SCHEMA", `${field}: kairosd's schema check refuses it`);
      assert.deepEqual((await call("canvas.draft.get", ref)).draft, before, `a refused put without ${field} changed nothing`);
    }
  }
}
