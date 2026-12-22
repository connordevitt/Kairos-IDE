// KAI-193 L4: the Devices and sync screen (M21 section 10). Every cell state, header fact,
// sheet, and pill wording renders from fixtures; missing rows (a lane not landed, or an older
// kairosd) read "not available yet" and never an error; and the relay allowlists carry the rows.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { DevicesSyncScreen, JoinSheet, Matrix, MatrixCell, YourMacs } from "../dist/renderer/devices-sync/DevicesSyncScreen.js";
import { DevicesTab } from "../dist/renderer/devices-sync/DevicesTab.js";
import { cellFor, cellText, columns, headerFacts, projectRows, repoLine, syncLiveLine, syncPill } from "../dist/renderer/devices-sync/model.js";
import { emptyCell, parseCatalog, parseConflicts, parseGithub as parseGithubBody, parsePeerState, parsePeers, parsePhones, parseProposal, parseSyncStatus } from "../dist/renderer/devices-sync/parse.js";
import { AddSheetBody, ApproveSheetBody, JoinSheetBody, RemoveSheetBody, RevokeSheetBody, codeText } from "../dist/renderer/devices-sync/sheets.js";
import { SyncPill } from "../dist/renderer/devices-sync/SyncPill.js";
import { SYNC_POLL_MS, SyncStore, isOnlyCopyRefusal, isPeerJoinAttention } from "../dist/renderer/devices-sync/store.js";
import { SYNC_REQUESTS } from "../dist/renderer/devices-sync/types.js";
import { FakeBridge } from "./fake-bridge.mjs";
import {
  CATALOG, CONFLICTS, DEVICES, GITHUB_OUT, L2_PEER_LIST_1, L2_PEER_LIST_2, L2_PEER_STATE_1, NOW, PEERS_APPROVED, PEERS_DARK, PEERS_MEMBER, PEERS_NEW_MAC, PEERS_OFF, PEERS_REQUEST, PEERS_WAITING, PROPOSAL, STATUS, answerAll, L3_CONFLICTS_1,
} from "./devices-sync-fixtures.mjs";
import { THIS_HOST } from "@kairos/domain/host";

function manualClock(start = NOW) {
  const timers = new Map();
  let id = 0;
  return {
    now: () => start,
    setInterval: (fn, ms) => { timers.set(++id, { fn, ms }); return id; },
    clearInterval: (h) => { timers.delete(h); },
    fire() { for (const t of timers.values()) t.fn(); },
    get active() { return timers.size; },
  };
}

async function loaded(over = {}, clock = manualClock()) {
  const bridge = new FakeBridge();
  answerAll(bridge, over);
  const store = new SyncStore(bridge, clock);
  await store.refresh();
  return { bridge, store, clock };
}

const screen = (store, extra = {}) => renderToStaticMarkup(createElement(DevicesSyncScreen, { store, now: NOW, ...extra }));
const states = (html) => [...html.matchAll(/data-state="([a-z_]+)"/g)].map((m) => m[1]);

// ------------------------------------------------------------------ parsing

test("readers keep what they recognize and drop the rest", () => {
  const status = parseSyncStatus(STATUS);
  assert.equal(status.hosts.length, 3);
  assert.equal(status.pendingChanges, 3);
  assert.equal(status.cells.get("p-recipes").get("h-book").kind, "not_here", "not_installed maps to Not on this device");
  assert.equal(parseSyncStatus({ phase: "on" }), null, "no hosts or projects, no status");
  const odd = parseSyncStatus({ hosts: [{ label: "no id" }], projects: [{ project_id: "p", cells: [{ host_id: "h", state: "bogus" }] }] });
  assert.equal(odd.hosts.length, 0);
  assert.equal(odd.cells.get("p").size, 0);
  assert.equal(parseCatalog({}), null);
  assert.equal(parseCatalog(CATALOG).length, 5);
  assert.deepEqual(parsePeers(PEERS_REQUEST).pendingJoins.map((j) => j.code), ["482913"]);
  assert.equal(parsePeers(PEERS_WAITING).myJoin.state, "pending");
  // L2 owns the switch and live health: peer.list's SyncSwitch (sync.enabled, sync.remote_phase, sync.peer_set_id).
  const member = parsePeers(PEERS_MEMBER);
  assert.deepEqual([member.available, member.enabled, member.phase, member.member, member.peerSetId], [true, true, "on", true, "set-1"]);
  assert.deepEqual(member.github, { state: "signed_in", login: "octo-user", guidance: null }, "the account arrives inside peer.list");
  assert.equal(parsePeers({}), null, "no SyncSwitch, no peer.list");
  assert.equal(parsePeers({ sync: { enabled: true, remote_phase: "warp" } }).phase, "starting", "an unknown phase with the switch on reads Starting");
  assert.equal(parsePeers({ sync: { enabled: true, remote_phase: "degraded" } }).phase, "degraded");
  assert.equal(parsePeers(PEERS_OFF).member, false, `only this ${THIS_HOST} in members: not a member yet`);
  // Candidates: same account, in a set, and not already a member, grouped by set.
  assert.deepEqual(parsePeers(PEERS_NEW_MAC).joinable, [{ peerSetId: "set-1", hosts: ["MacBook Pro", "Mac mini"], githubLogin: null }]);
  assert.deepEqual(parsePeers(PEERS_WAITING).myJoin, { joinId: "j-2", code: "305771", state: "pending", memberLabel: "MacBook Pro" });
  assert.equal(parsePeers(PEERS_REQUEST).pendingJoins[0].requestedAt, PEERS_REQUEST.pending_joins[0].created_at, "created_at");
  // peer.state carries the SyncSwitch and a count of pending joins; the rest keep their last value.
  assert.deepEqual(parsePeerState({ sync: { remote_phase: "stopping" } }, member).phase, "stopping");
  const st = parsePeerState({ enabled: false, member: true, peer_set_id: null, sync: { enabled: false, available: true, note: null, peer_set_id: null, remote_phase: "off" }, my_join: null, pending_joins: 0, connected: ["h-mini"] }, member);
  assert.deepEqual([st.enabled, st.phase, st.member, st.peerSetId, st.myJoin, st.connected], [false, "off", true, null, null, ["h-mini"]]);
  assert.equal(st.keepAllEvidence, null);
  assert.deepEqual(parseGithubBody({ github: GITHUB_OUT }), { state: "signed_out", login: null, guidance: "Sign in to GitHub" });
  assert.equal(parseGithubBody({ github: { state: "missing", login: null, user_id: null, guidance: "Sign in to GitHub" } }).state, "missing");
});

test("Keep all evidence on this Mac: L2's keep_all_evidence, written as a peer.configure patch", async () => {
  assert.equal(parsePeers(PEERS_MEMBER).keepAllEvidence, null, "before L2 lands it: not available");
  const withKeep = { ...PEERS_MEMBER, sync: { ...PEERS_MEMBER.sync, keep_all_evidence: false } };
  assert.equal(parsePeers(withKeep).keepAllEvidence, false);
  assert.equal(parsePeerState({ sync: { keep_all_evidence: true } }, parsePeers(withKeep)).keepAllEvidence, true, "peer.state carries it");
  assert.equal(parsePeerState({ connected: [] }, parsePeers(withKeep)).keepAllEvidence, false, "a body without sync keeps it");

  const before = await loaded({ "peer.list": PEERS_MEMBER });
  const h1 = screen(before.store);
  assert.match(h1, /Keep all evidence on this device: not available yet/);
  assert.doesNotMatch(h1, /aria-label="Keep all evidence on this device"/);

  const { bridge, store } = await loaded({ "peer.list": withKeep });
  assert.match(screen(store), /role="switch" aria-label="Keep all evidence on this device"/);
  bridge.on("peer.configure", async (body) => ({ sync: { ...withKeep.sync, keep_all_evidence: body.keep_all_evidence }, receipt: {} }));
  bridge.on("peer.list", async () => structuredClone({ ...withKeep, sync: { ...withKeep.sync, keep_all_evidence: true } }));
  assert.equal((await store.setKeepAllEvidence(true)).ok, true);
  const cfg = bridge.calls.find((c) => c.type === "peer.configure").body;
  assert.equal(cfg.keep_all_evidence, true);
  assert.equal("enabled" in cfg, false, "a patch: the sync switch is not sent");
  assert.equal(typeof cfg.command_id, "string");
  assert.equal(store.current.peers.keepAllEvidence, true);
  assert.equal(store.current.peers.enabled, true);
});

test("L2's own schema fixtures parse (peer.schema.json valid fixtures, 82f5c5ca)", () => {
  const one = parsePeers(L2_PEER_LIST_1);
  assert.deepEqual([one.available, one.enabled, one.phase, one.peerSetId, one.member], [true, true, "on", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70c003", false]);
  assert.deepEqual(one.pendingJoins.map((j) => [j.label, j.code, j.attentionId, j.model]), [["Mac Mini", "344165", "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70e005", null]]);
  assert.deepEqual(one.joinable, [], "a candidate outside any set is not joinable");
  const two = parsePeers(L2_PEER_LIST_2);
  assert.deepEqual([two.available, two.note, two.enabled, two.phase], [false, "Sync is not available in this Kairos build yet.", false, "off"]);
  assert.deepEqual(two.myJoin, { joinId: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70d004", code: "344165", state: "pending", memberLabel: "MacBook" });
  assert.equal(two.github.state, "signed_out");
  const st = parsePeerState(L2_PEER_STATE_1, two);
  assert.deepEqual([st.available, st.enabled, st.phase, st.member, st.myJoin, st.connected.length], [true, true, "on", true, null, 1]);
  assert.equal(parseProposal(PROPOSAL).length, 2);
  assert.equal(parseConflicts(CONFLICTS)[0].scope, "task");
  assert.equal(parseConflicts(CONFLICTS).length, 2, "resolved copies are left out");
  assert.deepEqual(parsePhones(DEVICES).map((p) => p.label), ["iPhone"], "revoked devices are not columns");
});

// ------------------------------------------------------------------ columns and cells

test("columns: this Mac first, other Macs by name, then phones naming their Mac", () => {
  const cols = columns(parseSyncStatus(STATUS), parsePhones(DEVICES));
  assert.deepEqual(cols.map((c) => [c.label, c.kind]), [["MacBook Pro", "this"], ["Mac mini", "mac"], ["Mac Studio", "mac"], ["iPhone", "phone"]]);
  assert.equal(cols[3].pairedWith, "MacBook Pro");
  const bare = columns(null, []);
  assert.deepEqual(bare.map((c) => c.kind), ["this"], `this ${THIS_HOST} shows even before sync.status exists`);
});

test("each cell is exactly one M21 state, with its wording", () => {
  const now = NOW;
  const text = (kind, extra = {}) => cellText({ ...emptyCell(kind), ...extra }, now);
  assert.deepEqual(text("up_to_date", { syncedAt: new Date(now - 12_000).toISOString() }), { label: "Up to date", detail: "Synced 12 s ago", tone: "ok" });
  assert.deepEqual(text("syncing", { pendingChanges: 3, pendingBytes: 2_400_000 }), { label: "Syncing", detail: "3 changes and 2.4 MB to go", tone: "busy" });
  assert.equal(text("data_only").label, "Data only");
  assert.match(text("data_only").detail, /agents cannot launch here/);
  assert.equal(text("not_here").label, "Not on this device");
  assert.deepEqual(text("conflict", { conflicts: 2 }), { label: "Conflict", detail: "2 conflict copies", tone: "warn" });
  assert.equal(text("conflict", { conflicts: 1 }).detail, "1 conflict copy");
  assert.deepEqual(text("needs_update", { updateHost: "Mac Studio" }), { label: "Needs update", detail: "Update Kairos on Mac Studio", tone: "warn" });
  const offline = text("offline", { lastSeenAt: "2026-12-11T14:02:00.000Z", behindBy: 12 });
  assert.equal(offline.label, "Offline");
  assert.match(offline.detail, /^Last seen .*14:02|^Last seen .*\d{2}:\d{2}, 12 changes behind then$/);
  assert.match(offline.detail, /12 changes behind then$/);
});

test("cellFor: kairosd's cell wins; otherwise derive from the catalog and the host", () => {
  const status = parseSyncStatus(STATUS);
  const catalog = parseCatalog(CATALOG);
  const cols = columns(status, parsePhones(DEVICES));
  const kairos = catalog.find((p) => p.projectId === "p-kairos");
  assert.deepEqual(cols.map((h) => cellFor(kairos, h, cols, status).kind), ["up_to_date", "syncing", "offline", "up_to_date"]);
  assert.equal(cellFor(kairos, cols[3], cols, status).via, "MacBook Pro", "the phone's copy comes through its Mac");
  const recipes = catalog.find((p) => p.projectId === "p-recipes");
  assert.equal(cellFor(recipes, cols[3], cols, status).kind, "not_here", "a phone lacks what its Mac lacks");

  // No reported cells: derived from catalog and hosts.
  const bare = { ...status, cells: new Map() };
  assert.equal(cellFor(kairos, cols[2], cols, bare).kind, "offline", "offline host");
  assert.equal(cellFor(kairos, cols[2], cols, bare).lastSeenAt, "2026-12-11T14:02:00.000Z");
  const online = cols.map((h) => (h.hostId === "h-studio" ? { ...h, online: true } : h));
  const nu = cellFor(kairos, online[2], online, bare);
  assert.equal(nu.kind, "up_to_date", "schema-only skew keeps syncing and does not overwrite project cells");
  const protoMismatch = online.map((h) => (h.hostId === "h-studio" ? { ...h, syncProtocol: 2 } : h));
  const pm = cellFor(kairos, protoMismatch[2], protoMismatch, bare);
  assert.equal(pm.kind, "needs_update", "sync protocol major mismatch pauses sync");
  assert.equal(pm.updateHost, "MacBook Pro", "the older protocol host is the one to update");
  assert.equal(cellFor(recipes, cols[0], cols, bare).kind, "not_here");
  assert.equal(cellFor(recipes, cols[1], cols, bare).kind, "data_only", "a repository without a clone");
  assert.equal(cellFor(kairos, cols[1], cols, bare).kind, "up_to_date");
});

test("headers: model, Tailscale, version and schema, GitHub, last sync, behind-by, clock skew", () => {
  const cols = columns(parseSyncStatus(STATUS), parsePhones(DEVICES));
  const facts = (i) => headerFacts(cols[i], cols[0], NOW).map((f) => f.text);
  assert.deepEqual(facts(0), ["Tailscale online", "Kairos 0.9.4, schema 27", "GitHub octo-user"]);
  assert.deepEqual(facts(1), ["Tailscale online", "Kairos 0.9.4, schema 27", "GitHub octo-user", "Last sync 4 s ago", "Behind by 3 changes", "Clock 7 min ahead"]);
  assert.match(facts(2)[0], /^Offline, last seen /);
  assert.equal(facts(2)[1], "Kairos 0.9.1, schema 25 (still syncing)");
  assert.equal(facts(2)[2], "Update Kairos on Mac Studio");
  assert.deepEqual(facts(3), ["iPhone", "Cannot run sessions or host agent jobs", "Paired with MacBook Pro", "Connected now"]);
});

test("project rows: catalog order by name, or the queue's names when the catalog is missing", () => {
  assert.deepEqual(projectRows(parseCatalog(CATALOG), null, new Map()).map((p) => p.name), ["Design kit", "Focus Queue", "Kairos", "Recipes", "Thesis"]);
  assert.deepEqual(projectRows(null, null, new Map([["a", "Beta"], ["b", "Alpha"]])).map((p) => p.name), ["Alpha", "Beta"]);
  assert.equal(repoLine("Mac mini", "9f48ffd0c2d3", 0, 2), "Mac mini at 9f48ffd0 (2 behind)");
  assert.equal(repoLine("MacBook", null, null, null), "MacBook: no clone");
});

// ------------------------------------------------------------------ the pill

test("the pill: hidden while off or missing; join, paused, degraded, syncing, offline, synced", () => {
  const s = (over) => parseSyncStatus({ ...STATUS, ...over });
  const peers = parsePeers(PEERS_MEMBER);
  const phase = (p) => ({ ...peers, phase: p });
  assert.equal(syncPill(null, "missing", s({})), null);
  assert.equal(syncPill(parsePeers(PEERS_OFF), "ready", s({})), null, "ships dark");
  assert.deepEqual(syncPill(parsePeers(PEERS_REQUEST), "ready", s({})), { text: "MacBook Air wants to join", tone: "attention" });
  // L2's remote_phase "stopping": the user just switched sync off (orchestrator wording, 2026-12-11).
  const stopping = parsePeers({ ...PEERS_MEMBER, sync: { ...PEERS_MEMBER.sync, enabled: false, remote_phase: "stopping" } });
  assert.deepEqual(syncPill(stopping, "ready", s({ pending_changes: 4 })), { text: "Turning off sync…", tone: "busy" });
  assert.equal(syncLiveLine(stopping), "Turning off sync…");
  assert.deepEqual(syncPill(peers, "ready", s({})), { text: "Syncing 3 changes…", tone: "busy" }, "schema-only skew does not pause sync");
  assert.deepEqual(syncPill(peers, "ready", s({ pending_changes: 0 })), { text: "Update available", tone: "attention" }, "schema skew shows update available once idle");
  const protoHosts = STATUS.hosts.map((h) => (h.host_id === "h-studio" ? { ...h, sync_protocol: 2 } : h));
  assert.deepEqual(syncPill(peers, "ready", s({ hosts: protoHosts })), { text: "Sync paused: update needed", tone: "attention" }, "protocol mismatch pauses sync");
  const same = STATUS.hosts.map((h) => ({ ...h, schema_version: 27 }));
  assert.equal(syncPill(phase("paused"), "ready", s({ hosts: same })).text, "Sync paused: update needed");
  assert.deepEqual(syncPill(phase("degraded"), "ready", s({ hosts: same })), { text: "Sync needs attention", tone: "attention" });
  assert.deepEqual(syncPill(peers, "ready", s({ hosts: same })), { text: "Syncing 3 changes…", tone: "busy" });
  assert.deepEqual(syncPill(peers, "ready", s({ hosts: same, pending_changes: 1 })).text, "Syncing 1 change…");
  assert.deepEqual(syncPill(phase("starting"), "ready", null), { text: "Syncing…", tone: "busy" }, "sync.status not landed yet");
  assert.deepEqual(syncPill(peers, "ready", s({ hosts: same, pending_changes: 0 })), { text: "Mac Studio offline", tone: "off" });
  const twoOff = same.map((h) => (h.self ? h : { ...h, online: false }));
  assert.equal(syncPill(peers, "ready", s({ hosts: twoOff, pending_changes: 0 })).text, "2 devices offline");
  const allOn = same.map((h) => ({ ...h, online: true }));
  assert.deepEqual(syncPill(peers, "ready", s({ hosts: allOn, pending_changes: 0 })), { text: "Synced", tone: "ok" });
  // R3 L4-m1: without L1's sync.status there is no basis for "Synced".
  assert.deepEqual(syncPill(peers, "ready", null), { text: "Sync on", tone: "ok" }, "with peer.list alone");
});

test("the live line under the switch", () => {
  const p = (over) => ({ ...parsePeers(PEERS_MEMBER), ...over });
  assert.equal(syncLiveLine(p({})), "On");
  assert.equal(syncLiveLine(p({ peerSetId: null })), "On, no other devices yet");
  assert.equal(syncLiveLine(p({ phase: "starting" })), "Starting…");
  assert.match(syncLiveLine(p({ phase: "paused" })), /^Paused until every device/);
  assert.match(syncLiveLine(p({ phase: "degraded" })), /cannot reach this one/);
  assert.equal(syncLiveLine(p({ enabled: false, phase: "off" })), "Off");
  assert.equal(syncLiveLine(p({ enabled: false, phase: "on" })), "Turning off sync…");
});

test("SyncPill renders the label and opens the screen", async () => {
  const { store } = await loaded({ "sync.status": { ...STATUS, hosts: STATUS.hosts.map((h) => ({ ...h, schema_version: 27, online: true })), pending_changes: 0 } });
  let opened = 0;
  const html = renderToStaticMarkup(createElement(SyncPill, { store, onOpen: () => { opened += 1; } }));
  assert.match(html, /class="chrome sync-pill ok"/);
  assert.match(html, />Synced<\/button>/);
  const off = await loaded({ "peer.list": undefined });
  assert.equal(renderToStaticMarkup(createElement(SyncPill, { store: off.store, onOpen() {} })), "", "no pill without peer.list");
  const dark = await loaded({ "peer.list": PEERS_OFF });
  assert.equal(renderToStaticMarkup(createElement(SyncPill, { store: dark.store, onOpen() {} })), "", "no pill while sync is off");
  assert.equal(opened, 0);
});

// ------------------------------------------------------------------ the store

test("missing rows read as missing, never failed; the screen says not available yet and raises nothing", async () => {
  const bridge = new FakeBridge();
  bridge.on("device.list", async () => structuredClone(DEVICES));
  const store = new SyncStore(bridge, manualClock());
  await store.refresh();
  const v = store.current;
  assert.deepEqual([v.statusRow, v.catalogRow, v.peersRow, v.githubRow], ["missing", "missing", "missing", "missing"]);
  assert.equal(v.error, null);
  const html = screen(store);
  assert.match(html, /Syncing between devices is not available yet on this device/);
  assert.match(html, /The device matrix is not available yet/);
  assert.match(html, /Account status not available yet/);
  assert.doesNotMatch(html, /role="alert"|aria-modal/, "no error, no dialog");
  // E_IPC_DENIED (an older relay) is missing too.
  const relay = new FakeBridge();
  relay.on("sync.status", async () => Object.assign(new Error("not on the desktop allowlist"), { code: "E_IPC_DENIED" }));
  const r = new SyncStore(relay, manualClock());
  await r.refresh();
  assert.equal(r.current.statusRow, "missing");
});

test("a failed reread keeps the last reading and notes it", async () => {
  let fail = false;
  const bridge = new FakeBridge();
  answerAll(bridge);
  bridge.on("sync.status", async () => (fail ? Object.assign(new Error("boom"), { code: "E_INTERNAL" }) : structuredClone(STATUS)));
  const store = new SyncStore(bridge, manualClock());
  await store.refresh();
  fail = true;
  await store.refresh();
  assert.equal(store.current.statusRow, "ready");
  assert.equal(store.current.status.hosts.length, 3);
  assert.match(store.current.readError, /E_INTERNAL/);
  assert.match(screen(store), /Last read failed; showing the previous reading: E_INTERNAL: boom/, "R3 L4-m2: the reason is on the line");
});

test("polls only while watched; sync and peer events reread; progress events track Add", async () => {
  const clock = manualClock();
  const { bridge, store } = await loaded({}, clock);
  const stop = store.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(clock.active, 0, "no background poll");
  const release = store.watch();
  assert.equal(clock.active, 1);
  assert.equal(SYNC_POLL_MS, 5_000);
  release();
  release();
  assert.equal(clock.active, 0);
  const before = bridge.calls.filter((c) => c.type === "sync.status").length;
  bridge.event("load-1", "peer.join_requested", {});
  await new Promise((r) => setImmediate(r));
  assert.ok(bridge.calls.filter((c) => c.type === "sync.status").length > before, "a peer event rereads");
  bridge.event("load-1", "sync.project.progress", { project_id: "p-recipes", step: "Cloning recipes", done: 1, total: 2 });
  assert.deepEqual(store.current.adds.get("p-recipes"), { projectId: "p-recipes", step: "Cloning recipes", done: 1, total: 2, finished: false, error: null });
  bridge.event("load-1", "peer.state", { ...L2_PEER_STATE_1, sync: { ...L2_PEER_STATE_1.sync, remote_phase: "degraded" } });
  assert.equal(store.current.peers.phase, "degraded", "peer.state applies at once");
  bridge.event("load-1", "task.updated", {});
  stop();
});

test("mutations send command ids and bodies; a missing row is reported as missing", async () => {
  const { bridge, store } = await loaded({ "sync.project.add": PROPOSAL });
  // The switch writes through L2's receipted peer.configure; its answer updates the switch at once.
  bridge.on("peer.configure", async (body) => ({ sync: { ...PEERS_MEMBER.sync, enabled: body.enabled, remote_phase: "stopping" }, receipt: {} }));
  bridge.on("peer.list", async () => structuredClone(PEERS_OFF));
  const off = await store.setEnabled(false);
  assert.equal(off.ok, true);
  const cfg = bridge.calls.find((c) => c.type === "peer.configure");
  assert.equal(cfg.body.enabled, false);
  assert.equal(typeof cfg.body.command_id, "string");
  assert.deepEqual([store.current.peers.enabled, store.current.peers.phase], [false, "off"], "the answer, then peer.list's reread");
  assert.equal(bridge.calls.some((c) => c.type === "settings.update"), false, "never settings.update");
  bridge.on("peer.list", async () => structuredClone(PEERS_MEMBER));
  await store.refresh();

  const proposal = await store.propose("p-recipes");
  assert.equal(proposal.repos[0].path, "~/Documents/Github/recipes");
  const preview = bridge.calls.find((c) => c.type === "sync.project.add").body;
  assert.match(preview.command_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-/, "a Mutation row: strict KSP needs a command_id even for the preview");
  assert.deepEqual({ ...preview, command_id: undefined }, { command_id: undefined, project_id: "p-recipes", preview: true });
  bridge.on("sync.project.add", async (body) => (body.preview ? structuredClone(PROPOSAL) : { finished: true }));
  await store.add("p-recipes", [{ originUrl: "https://github.com/octo-user/recipes.git", path: "~/Code/recipes" }]);
  const sent = bridge.calls.filter((c) => c.type === "sync.project.add").at(-1).body;
  assert.deepEqual(sent.choices, [{ origin_url: "https://github.com/octo-user/recipes.git", path: "~/Code/recipes" }]);
  assert.equal(store.current.adds.get("p-recipes").finished, true);

  // Add all never clones: a project with a repository to clone waits for a person to confirm its folder.
  const addsBefore = bridge.calls.filter((c) => c.type === "sync.project.add" && !c.body.preview).length;
  assert.equal(await store.addAll(["p-recipes"]), 0);
  assert.equal(bridge.calls.filter((c) => c.type === "sync.project.add" && !c.body.preview).length, addsBefore, "nothing is sent");
  assert.match(store.current.adds.get("p-recipes").error, /Choose its folders with Add to this/);
  const here = { repositories: PROPOSAL.repositories.map((r) => ({ ...r, existing: true })) };
  bridge.on("sync.project.add", async (body) => (body.preview ? structuredClone(here) : { finished: true }));
  const added = await store.addAll(["p-recipes", "p-design"]);
  assert.equal(added, 2);

  const gone = await store.remove("p-thesis");
  assert.deepEqual(gone, { ok: false, missing: true, message: "E_UNKNOWN_TYPE: sync.project.remove: no fake handler", code: "E_UNKNOWN_TYPE", detail: "sync.project.remove: no fake handler" });
  bridge.on("peer.join_approve", async () => ({ ok: true }));
  assert.equal((await store.approve("j-1")).ok, true);
  assert.equal(bridge.calls.find((c) => c.type === "peer.join_approve").body.join_id, "j-1");
  assert.equal((await store.deny("j-1")).missing, true);
  assert.equal((await store.joinRequest("set-1")).missing, true);
  assert.equal((await store.revoke("h-studio")).missing, true);
  bridge.on("peer.revoke", async () => ({ ok: true }));
  assert.equal((await store.revoke("h-studio")).ok, true);
  assert.equal(bridge.calls.filter((c) => c.type === "peer.revoke").at(-1).body.host_id, "h-studio");
});

// ------------------------------------------------------------------ the screen

test("the screen: Your Macs, a matrix showing all seven states, Add only in this Mac's column, phones", async () => {
  const { store } = await loaded();
  const html = screen(store, { onOpenPhones() {} });
  assert.match(html, /<h3>Your devices<\/h3>/);
  assert.match(html, /role="switch" aria-label="Sync projects with my other devices" checked=""/);
  assert.match(html, /data-phase="on">On</, "live health beside the saved switch");
  assert.match(html, /Signed in as octo-user/);
  const seen = new Set(states(html));
  for (const kind of ["up_to_date", "syncing", "data_only", "not_here", "conflict", "needs_update", "offline"]) assert.ok(seen.has(kind), `${kind} cell`);
  const adds = [...html.matchAll(/Add to this device<\/button>/g)];
  assert.equal(adds.length, 1, "Recipes is the only project missing from this device");
  assert.match(html, /MacBook Pro \(this device\)/);
  assert.match(html, /iPhone \(iPhone\)/);
  assert.match(html, /Cannot run sessions or host agent jobs/);
  assert.match(html, /Drain \/ Update…/);
  assert.match(html, /Paired with MacBook Pro/);
  assert.match(html, /Clock 7 min ahead/);
  assert.match(html, /Open Remote access/);
  assert.doesNotMatch(html, / · /, "M20-C14: no dot joins");
  // The header order: Project, this Mac, other Macs, phones.
  const hosts = [...html.matchAll(/data-host="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(hosts, ["h-book", "h-mini", "h-studio", "phone:d-phone"]);
});

test("sign-in guidance and join prompts", async () => {
  const out = await loaded({ "peer.list": { ...PEERS_REQUEST, github: GITHUB_OUT } });
  const html = screen(out.store);
  assert.match(html, /Not signed in\. In Terminal, run <code>gh auth login<\/code>/);
  assert.match(html, />Check again<\/button>/);
  assert.match(html, /MacBook Air wants to sync your projects/);
  // Check again re-reads gh through peer.github (wrapped answer); peer.list never triggers it.
  assert.equal(out.bridge.calls.some((c) => c.type === "peer.github"), false);
  await out.store.recheckGithub();
  assert.equal(out.store.current.github.state, "signed_in");
  const missingGh = await loaded({ "peer.list": { ...PEERS_NEW_MAC, github: { state: "missing", login: null, user_id: null, guidance: "Sign in to GitHub" } } });
  const h2 = screen(missingGh.store);
  assert.match(h2, /brew install gh/);
  assert.match(h2, /Your other devices are syncing/);
  assert.match(h2, />Join<\/button>/);
  const failed = await loaded({ "peer.list": { ...PEERS_MEMBER, github: { state: "failed", login: null, user_id: null, guidance: "gh timed out" } } });
  assert.match(screen(failed.store), /gh timed out/);
  // A kairosd whose sync is not built yet (available false) shows L2's note and no switch.
  const dark = await loaded({ "peer.list": PEERS_DARK });
  const h3 = screen(dark.store);
  assert.match(h3, /Sync is not available in this Kairos build yet\./);
  assert.doesNotMatch(h3, /role="switch"/);
  assert.doesNotMatch(h3, /role="alert"|aria-modal/);
  assert.equal(syncPill(parsePeers(PEERS_DARK), "ready", null), null);
  const waiting = await loaded({ "peer.list": PEERS_WAITING });
  assert.match(screen(waiting.store), /Waiting for approval on MacBook Pro/);
});

test("project detail: repositories per Mac with heads and counts, running agents, conflict copies that open", async () => {
  const { store } = await loaded();
  const opened = [];
  const html = screen(store, {
    initial: { detail: "p-kairos", conflicts: parseConflicts(CONFLICTS) },
    intents: { openDocument: (root, path) => opened.push([root, path]) },
  });
  assert.match(html, /octo-user\/kairos/);
  assert.match(html, /MacBook Pro at 4f357d4f/);
  assert.match(html, /Mac mini at 9f48ffd0 \(2 behind\)/);
  assert.match(html, /Mac Studio at 8769f484 \(1 ahead, 5 behind\)/);
  assert.match(html, /~\/Code\/Kairos/);
  assert.match(html, /MacBook Pro: 3 running/);
  assert.match(html, /Mac mini: 1 running/);
  assert.match(html, /KAI-42: plan\.md/);
  assert.match(html, /from Mac mini/, "copy_origin host ID resolved to its label");
  assert.match(html, /from MacBook Pro/);
  assert.equal(opened.length, 0);
  assert.equal([...html.matchAll(/Open copy<\/button>/g)].length, 2);
  assert.match(html, />Remove from this device<\/button>/);
  const missingConflicts = screen(store, { initial: { detail: "p-recipes", conflicts: "missing" } });
  assert.match(missingConflicts, /Conflict copies are not available yet/);
  assert.match(missingConflicts, /class="primary">Add to this device<\/button>/, "detail offers Add when the project is not here");
});

test("Matrix and MatrixCell render alone", () => {
  const status = parseSyncStatus(STATUS);
  const cols = columns(status, []);
  const rows = projectRows(parseCatalog(CATALOG), status, new Map());
  const html = renderToStaticMarkup(createElement(Matrix, { cols, rows, view: { status }, now: NOW, selected: "p-thesis", onSelect() {}, onAdd() {} }));
  assert.match(html, /<tr class="selected">/);
  assert.match(html, /Show copies/);
  const other = renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement("tr", null,
    createElement(MatrixCell, { cell: emptyCell("not_here"), host: cols[1], now: NOW, onAdd() {} })))));
  assert.doesNotMatch(other, new RegExp(String.raw`Add to this ${THIS_HOST}`), `only this ${THIS_HOST}'s column offers Add`);
});

// ------------------------------------------------------------------ sheets

test("Add to this Mac: editable proposed folders, an existing clone kept, missing, and progress", () => {
  const repos = parseProposal(PROPOSAL);
  const choose = renderToStaticMarkup(createElement(AddSheetBody, { project: { name: "Recipes" }, state: { phase: "choose", repos }, onClose() {} }));
  assert.match(choose, /aria-label="Folder for octo-user\/recipes" value="~\/Documents\/Github\/recipes"/);
  assert.match(choose, /aria-label="Folder for octo-user\/recipe-data" value="~\/Documents\/Github\/recipe-data"/);
  assert.match(choose, /disabled="" aria-label="Folder for octo-user\/recipe-data"|aria-label="Folder for octo-user\/recipe-data"[^>]*disabled=""/);
  assert.match(choose, /Already cloned here/);
  assert.match(choose, /class="primary">Add to this device<\/button>/);
  const empty = renderToStaticMarkup(createElement(AddSheetBody, { project: { name: "Recipes" }, state: { phase: "choose", repos: [{ ...repos[0], path: " " }] }, onClose() {} }));
  assert.match(empty, /class="primary" disabled="">Add to this device/, "a blank folder blocks Add");
  const miss = renderToStaticMarkup(createElement(AddSheetBody, { project: { name: "Recipes" }, state: { phase: "missing" }, onClose() {} }));
  assert.match(miss, /not available yet on this device/);
  assert.doesNotMatch(miss, /role="alert"/);
  const going = renderToStaticMarkup(createElement(AddSheetBody, { project: { name: "Recipes" }, state: { phase: "adding", progress: { projectId: "p", step: "Cloning recipes", done: 1, total: 2, finished: false, error: null } }, onClose() {} }));
  assert.match(going, /Cloning recipes/);
  assert.match(going, /<progress max="100" value="50"/);
  const done = renderToStaticMarkup(createElement(AddSheetBody, { project: { name: "Recipes" }, state: { phase: "adding", progress: { projectId: "p", step: "Added", done: 2, total: 2, finished: true, error: null } }, onClose() {} }));
  assert.match(done, /Recipes is on this device/);
  assert.match(done, />Done<\/button>/);
});

test("Remove from this Mac confirms that clones are kept", () => {
  const html = renderToStaticMarkup(createElement(RemoveSheetBody, { project: { name: "Thesis" }, busy: false, result: null, onRemove() {}, onClose() {} }));
  assert.match(html, /Your repository clones stay where they are, and your other devices keep their copies/);
  assert.match(html, /class="danger">Remove from this device<\/button>/);
  const miss = renderToStaticMarkup(createElement(RemoveSheetBody, { project: { name: "Thesis" }, busy: false, result: { ok: false, missing: true, message: "x" }, onRemove() {}, onClose() {} }));
  assert.match(miss, /Removing projects is not available yet/);
});

test("Remove: L1's only-copy refusal (B3) shows its sentence and turns Remove off", async () => {
  const B3 = `No other ${THIS_HOST} has a full copy of this project yet; removing it here would delete its only copy.`;
  const { bridge, store } = await loaded();
  // A KSP error as kairosd sends it; the code is L1's, the sentence is what the user reads.
  bridge.on("sync.project.remove", async () => { const e = new Error(B3); e.code = "E_CONFLICT"; e.retryable = false; throw e; });
  const result = await store.remove("p-thesis");
  assert.equal(result.ok, false);
  assert.equal(result.missing, false);
  assert.equal(result.detail, B3);
  assert.equal(isOnlyCopyRefusal(result), true);
  const html = renderToStaticMarkup(createElement(RemoveSheetBody, { project: { name: "Thesis" }, busy: false, result, onRemove() {}, onClose() {} }));
  assert.ok(html.includes(B3.replace("'", "&#x27;")), "L1's sentence, without the error code");
  assert.doesNotMatch(html, /E_CONFLICT/);
  assert.doesNotMatch(html, /your other devices keep their copies/, "no other device has a copy here");
  assert.match(html, /Add it on another device and let it finish syncing, then remove it here\./);
  assert.match(html, /<button[^>]*disabled=""[^>]*class="danger">Remove from this device<\/button>|<button[^>]*class="danger"[^>]*disabled="">Remove from this device<\/button>/);
  // Any other failure keeps its code and lets the user try again.
  const other = { ok: false, missing: false, message: "E_INTERNAL: disk full", code: "E_INTERNAL", detail: "disk full" };
  assert.equal(isOnlyCopyRefusal(other), false);
  const h2 = renderToStaticMarkup(createElement(RemoveSheetBody, { project: { name: "Thesis" }, busy: false, result: other, onRemove() {}, onClose() {} }));
  assert.match(h2, /E_INTERNAL: disk full/);
  assert.doesNotMatch(h2, /disabled=""/);
});

test("join on a new Mac: peer sets, the six-digit code, then Add all checked by default", () => {
  const base = { busy: false, error: null, addAll: true, notInstalled: 5, onAddAll() {}, onJoin() {}, onClose() {}, onDone() {} };
  const list = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, joinable: parsePeers(PEERS_NEW_MAC).joinable, myJoin: null }));
  assert.match(list, /MacBook Pro, Mac mini/);
  assert.match(list, /Ask to join<\/button>/);
  const none = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, joinable: [], myJoin: null }));
  assert.match(none, /No device signed in to your GitHub account is syncing/);
  const waiting = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, joinable: [], myJoin: parsePeers(PEERS_WAITING).myJoin }));
  assert.match(waiting, /<div class="ds-code" aria-label="Code 305771">305 771<\/div>/);
  const approved = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, joinable: [], myJoin: parsePeers(PEERS_APPROVED).myJoin }));
  assert.match(approved, /type="checkbox" checked=""/);
  assert.match(approved, /Add all projects to this device \(5 not here yet\)/);
  assert.match(approved, /Kairos clones nothing yet\./);
  assert.match(approved, />Close<\/button><button type="button" class="primary">Add 5 projects<\/button>/, "adding is an explicit button");
  const unchecked = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, addAll: false, joinable: [], myJoin: parsePeers(PEERS_APPROVED).myJoin }));
  assert.match(unchecked, /class="primary">Done<\/button>/);
  const denied = renderToStaticMarkup(createElement(JoinSheetBody, { ...base, joinable: [], myJoin: { joinId: "j", code: "1", state: "denied", memberLabel: null } }));
  assert.match(denied, /The request was denied/);
  assert.equal(codeText("482913"), "482 913");
});

test("approve on a member: the same code with Approve and Deny", () => {
  const join = parsePeers(PEERS_REQUEST).pendingJoins[0];
  const html = renderToStaticMarkup(createElement(ApproveSheetBody, { join, busy: false, error: null, onApprove() {}, onDeny() {}, onClose() {} }));
  assert.match(html, /<p>MacBook Air wants to sync your projects\. Approve only if its screen shows this same code\.<\/p>/, "a model that repeats the label is left out");
  assert.match(html, />482 913</);
  assert.match(html, /class="danger">Deny<\/button>/);
  assert.match(html, /class="primary">Approve<\/button>/);
});

test("revoke: member Macs offer Stop syncing on other Macs' headers, with a confirming sheet", async () => {
  const { store } = await loaded();
  const html = screen(store);
  assert.equal([...html.matchAll(/>Stop syncing<\/button>/g)].length, 2, `Mac mini and Mac Studio, never this ${THIS_HOST} or a phone`);
  const newMac = await loaded({ "peer.list": PEERS_NEW_MAC });
  assert.doesNotMatch(screen(newMac.store), />Stop syncing</, "a Mac outside the set cannot revoke");
  assert.match(screen(store, { initial: { sheet: { kind: "revoke", hostId: "h-mini" } } }), /aria-label="Stop syncing with Mac mini\?"/);
  const body = renderToStaticMarkup(createElement(RevokeSheetBody, { label: "Mac mini", busy: false, result: null, onRevoke() {}, onClose() {} }));
  assert.match(body, /must ask to join and be approved, with a new code/);
  assert.match(body, /class="danger">Stop syncing with Mac mini<\/button>/);
  const miss = renderToStaticMarkup(createElement(RevokeSheetBody, { label: "Mac mini", busy: false, result: { ok: false, missing: true, message: "x" }, onRevoke() {}, onClose() {} }));
  assert.match(miss, /Revoking devices is not available yet/);
});

test("a peer_join attention item deep-links to its approval sheet by attention_id", async () => {
  // L2's item (orchestrator, 2026-12-11): scope host, kind requested, reason peer_join, channel peer.
  assert.equal(isPeerJoinAttention({ scope: "host", kind: "requested", reason: "peer_join" }), true);
  assert.equal(isPeerJoinAttention({ scope: "host", kind: "requested", reason: "host_unresponsive" }), false);
  assert.equal(isPeerJoinAttention(null), false);
  assert.equal(parsePeers(PEERS_REQUEST).pendingJoins[0].attentionId, "att-join-1");

  // The join is already known: no reread.
  const { bridge, store } = await loaded({ "peer.list": PEERS_REQUEST });
  const reads = bridge.calls.filter((c) => c.type === "peer.list").length;
  let opened = 0;
  const unset = store.setOpener(() => { opened += 1; });
  assert.equal(await store.requestApproval("att-join-1"), true);
  assert.equal(opened, 1, "a match opens Settings › Devices through the app's opener");
  assert.equal(store.current.approval, "j-1");
  assert.equal(bridge.calls.filter((c) => c.type === "peer.list").length, reads);
  assert.match(screen(store), /aria-label="Let MacBook Air join\?"/, "a screen mounted after the click opens the sheet");
  store.clearApproval();
  assert.equal(store.current.approval, null);

  // No match: one reread of peer.list, then false so the app tries its other targets.
  assert.equal(await store.requestApproval("att-other"), false);
  assert.equal(opened, 1, "no match, nothing opens");
  unset();
  assert.equal(await store.requestApproval("att-join-1"), true, "without an opener it still records the request");
  assert.equal(opened, 1);
  store.clearApproval();
  assert.equal(bridge.calls.filter((c) => c.type === "peer.list").length, reads + 1);
  assert.equal(store.current.approval, null);

  // The attention event can arrive before peer.list lists the join: the reread finds it.
  let listed = false;
  const late = new FakeBridge();
  answerAll(late);
  late.on("peer.list", async () => structuredClone(listed ? PEERS_REQUEST : PEERS_MEMBER));
  const lateStore = new SyncStore(late, manualClock());
  await lateStore.refresh();
  listed = true;
  assert.equal(await lateStore.requestApproval("att-join-1"), true);
  assert.equal(lateStore.current.approval, "j-1");

  // Without peer.list (an older kairosd) nothing matches and nothing throws.
  const old = await loaded({ "peer.list": undefined });
  assert.equal(await old.store.requestApproval("att-join-1"), false);
});

test("App routes a task-less notification click through the sync store first", () => {
  const app = readFileSync(new URL("../src/renderer/App.tsx", import.meta.url), "utf8");
  assert.match(app, /click\.task_id == null && click\.agent_id == null \? sync\.requestApproval\(click\.attention_id\)/);
  assert.match(app, /sync\.setOpener\(openDevices\)/);
});

test("screen seeds open each sheet", async () => {
  const { store } = await loaded({ "peer.list": PEERS_REQUEST });
  assert.match(screen(store, { initial: { sheet: { kind: "approve", joinId: "j-1" } } }), /aria-label="Let MacBook Air join\?"/);
  assert.match(screen(store, { initial: { sheet: { kind: "remove", projectId: "p-thesis" } } }), /aria-label="Remove Thesis from this device\?"/);
  assert.match(screen(store, { initial: { sheet: { kind: "add", projectId: "p-recipes" } } }), /aria-label="Add Recipes to this device"/);
  assert.match(screen(store, { initial: { sheet: { kind: "join" } } }), /aria-label="Join your other devices"/);
  assert.match(screen(store, { initial: { sheet: { kind: "update", hostId: "h-mini" } } }), /aria-label="Updates and drain options: Mac mini"/);
});

// ------------------------------------------------------------------ mounts and allowlists

test("Settings › Devices mounts the screen with the context's store", async () => {
  const { store } = await loaded();
  const model = { current: { projects: [], selectedProjectId: null }, subscribe: () => () => {} };
  const html = renderToStaticMarkup(createElement(DevicesTab, { ctx: { bridge: new FakeBridge(), model, intents: {}, settings: null, malformed: false, disabled: true, change() {}, openAnalytics() {}, close() {}, sync: store, openRemote() {} } }));
  assert.match(html, /data-testid="devices-sync"/);
  assert.match(html, /Open Remote access/);
});

const reloadButton = (html) => /<button[^>]*aria-label="Reload queue"[^>]*>/.exec(html)?.[0];
const findByLabel = (node, label) => {
  if (Array.isArray(node)) return node.map((n) => findByLabel(n, label)).find((n) => n !== undefined);
  if (node === null || typeof node !== "object") return undefined;
  return node.props["aria-label"] === label ? node : findByLabel(node.props.children, label);
};

test("KAI-231: Your Macs offers Reload queue in every peer state, disabled while reloading", async () => {
  const onReloadQueue = () => {};
  const { store } = await loaded();
  const missing = await loaded({ "peer.list": undefined });
  const unread = new SyncStore(new FakeBridge(), manualClock());
  for (const [name, s] of [["loaded", store], ["missing", missing.store], ["loading", unread]]) {
    const html = screen(s, { onReloadQueue });
    assert.ok(reloadButton(html), `${name}: the button renders`);
    assert.match(reloadButton(html), /title="Reload the queue from the coordinator"/);
    assert.doesNotMatch(reloadButton(html), /disabled/, name);
    assert.match(reloadButton(screen(s, { onReloadQueue, reloading: true })), /disabled=""/, name);
  }
  assert.equal(reloadButton(screen(store)), undefined, "no button without a reload callback");
});

test("KAI-231: clicking Reload queue loads the queue model; its loading phase disables the button", async () => {
  const { store } = await loaded();
  let loads = 0;
  const model = { current: { projects: [], selectedProjectId: null, phase: "ready" }, subscribe: () => () => {}, load: async () => { loads += 1; } };
  const ctx = { bridge: new FakeBridge(), model, intents: {}, sync: store };
  let tab = null;
  const Probe = () => { tab = DevicesTab({ ctx }); return tab; };
  assert.doesNotMatch(reloadButton(renderToStaticMarkup(createElement(Probe))), /disabled/);
  const card = YourMacs({ view: store.current, store, onJoin() {}, onReview() {}, onReloadQueue: tab.props.onReloadQueue });
  findByLabel(card, "Reload queue").props.onClick();
  assert.equal(loads, 1);
  model.current = { ...model.current, phase: "loading" };
  assert.match(reloadButton(renderToStaticMarkup(createElement(Probe))), /disabled=""/);
});

test("every row the screen calls is on both desktop allowlists", () => {
  const source = readFileSync(new URL("../src-tauri/src/ksp/policy.rs", import.meta.url), "utf8");
  const control = /pub const CONTROL_REQUESTS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  const kai193 = /pub const KAI193_CONTROL_REQUESTS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  for (const type of [...SYNC_REQUESTS, "device.list"]) {
    assert.ok(CALLABLE_TYPES.has(type), `${type} in CALLABLE_TYPES`);
    assert.match(control, new RegExp(`"${type.replaceAll(".", "\\.")}"`), `${type} in CONTROL_REQUESTS`);
  }
  for (const type of SYNC_REQUESTS) assert.match(kai193, new RegExp(`"${type.replaceAll(".", "\\.")}"`), `${type} in KAI193_CONTROL_REQUESTS`);
});

test("M20-C14 scan: no ' · ' joins in the Devices and sync sources", () => {
  const dir = new URL("../src/renderer/devices-sync/", import.meta.url);
  for (const name of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(name, dir), "utf8"), / · /, name);
});

// ---- R3's review of L4 (evidence/review-L3-L4.md): regression tests for the three majors ----

test("R3 L4-M1: a failed peer.configure stays visible after the reread", async () => {
  // R3's repro (evidence/review-L4-repro.test.mjs), unchanged in substance.
  const bridge = new FakeBridge();
  answerAll(bridge);
  bridge.on("peer.configure", async () => Object.assign(new Error("sync cannot start: no host key"), { code: "E_PRECONDITION" }));
  const store = new SyncStore(bridge, { now: () => NOW, setInterval: () => 1, clearInterval: () => {} });
  await store.refresh();
  const result = await store.setEnabled(false);
  assert.equal(result.ok, false);
  assert.match(result.message, /no host key/);
  assert.equal(store.current.error, "sync cannot start: no host key", "kairosd's words, kept through refresh()");
  await store.refresh();
  assert.equal(store.current.error, "sync cannot start: no host key", "a later reread does not clear it");
  const html = screen(store);
  assert.match(html, /role="alert">Could not save: sync cannot start: no host key<\/p>/);
  // The next save clears it; Keep all evidence goes through the same path.
  bridge.on("peer.configure", async (body) => ({ sync: { ...PEERS_MEMBER.sync, keep_all_evidence: body.keep_all_evidence }, receipt: {} }));
  assert.equal((await store.setKeepAllEvidence(true)).ok, true);
  assert.equal(store.current.error, null);
});

test("R3 L4-M2: L3's sync.files.conflicts answer parses (L3's schema wins)", () => {
  // R3's repro read L3's fixture from disk; the body is inlined verbatim (L3_CONFLICTS_1).
  const files = parseConflicts(L3_CONFLICTS_1);
  assert.notEqual(files, null, "L3's schema-valid answer parses");
  assert.deepEqual(files, [{
    scope: "task", ownerId: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708110", taskKey: "KAI-193", path: "agent-log.md",
    conflictPath: "agent-log.conflict-Mac-Mini-2026-12-11.md", copyOrigin: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708121", createdAt: "2026-12-11T22:00:00.000Z",
  }]);
  assert.equal(parseConflicts({ files: [{ path: "a.md", conflict_path: "b.md" }] }), null, "the old guessed shape is gone");
});

test("R3 L4-M3: Escape, a backdrop click or Close on the approved-join sheet never adds; only its button does", async () => {
  const { store } = await loaded({ "peer.list": PEERS_APPROVED });
  const added = [];
  store.addAll = async (ids) => { added.push(ids); };
  let closed = 0;
  let sheet = null;
  const Probe = () => { sheet = JoinSheet({ store, view: store.current, notHere: [{ projectId: "p-recipes" }, { projectId: "p-design" }], onClose: () => { closed += 1; } }); return sheet; };
  const html = renderToStaticMarkup(createElement(Probe));
  assert.match(html, /type="checkbox" checked=""/, "Add all is checked by default");
  // SyncSheet calls its onClose for Escape and for a backdrop click.
  sheet.props.onClose();
  assert.deepEqual(added, [], "Escape or the backdrop adds nothing");
  const body = sheet.props.children;
  body.props.onClose();
  assert.deepEqual(added, [], "Close adds nothing");
  assert.equal(closed, 2);
  body.props.onDone();
  assert.deepEqual(added, [["p-recipes", "p-design"]], "the explicit Add button adds every project not here");
  assert.equal(closed, 3);
});

test("R3 L4-m2: a first read that fails says Did not load, with the reason", async () => {
  const bridge = new FakeBridge();
  answerAll(bridge);
  bridge.on("sync.status", async () => Object.assign(new Error("boom"), { code: "E_INTERNAL" }));
  bridge.on("sync.catalog", async () => Object.assign(new Error("boom"), { code: "E_INTERNAL" }));
  bridge.on("peer.list", async () => Object.assign(new Error("gone"), { code: "E_INTERNAL" }));
  const store = new SyncStore(bridge, { now: () => NOW, setInterval: () => 1, clearInterval: () => {} });
  await store.refresh();
  const html = screen(store);
  assert.match(html, /Did not load: E_INTERNAL: boom/);
  assert.doesNotMatch(html, /previous reading/, "there was no previous reading");
  assert.match(html, /Sync status did not load: E_INTERNAL/);
});

test("R3 L4-m3: a user-scope conflict copy says where it is (no file root reaches user/ yet)", async () => {
  const { store } = await loaded();
  const userCopy = { scope: "user", ownerId: null, taskKey: null, path: "notes.md", conflictPath: "notes.conflict.md", copyOrigin: "h-mini", createdAt: null };
  const html = screen(store, { initial: { detail: "p-kairos", conflicts: [userCopy] }, intents: { openDocument() {} } });
  assert.match(html, /<code class="ds-path" title="In the Kairos support folder">user\/notes\.conflict\.md<\/code>/);
  assert.doesNotMatch(html, /Open copy/);
});

test("KAI-300: peer.list's sync.label is this Mac's name; a peer.state push without one keeps it", () => {
  const first = parsePeerState({ sync: { enabled: false, label: "Mac Studio" } }, null);
  assert.equal(first.label, "Mac Studio");
  assert.equal(parsePeerState({ sync: { enabled: true } }, first).label, "Mac Studio");
  assert.equal(parsePeerState({}, null).label, null);
});
