// KAI-298: the Project Vault in Review's project view. The Vault tab joins Main branch | Worktree | Docs;
// its full Vault Manager opens in the file column beside that group. Values are masked by default and
// show only after View, for a countdown; locking, Hide, and the last panel closing hide them. The KSP
// wrappers send a fresh command_id on every mutation and read a missing vault as "update the service".
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseDotEnv } from "@kairos/domain/vault";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { FILE_KINDS, boundElsewhere, modeTemplate, placementFor, shownProject } from "../dist/renderer/workbench/modes.js";
import { PANEL_KINDS, defaultTitle, panelId, parseParams } from "../dist/renderer/workbench/panels.js";
import { PANEL_COMPONENTS } from "../dist/renderer/workbench/PanelViews.js";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import {
  VAULT_UNSUPPORTED_MESSAGE, isVaultUnsupported, vaultConfigure, vaultDelete, vaultErrorMessage, vaultImportEnv, vaultList, vaultReveal, vaultSet, vaultUnlock,
} from "../dist/renderer/api/vault.js";
import {
  VAULT_MASK, VaultStore, autoLockLabel, configureInputFrom, draftFromRequest, entryDraftError, filterVaultEntries, importItems, importRows, needsCurrentPassword, revealSecondsLeft,
  securityDraftError, securityDraftFrom, setInputFromDraft, unlockPrompt, vaultCounts, vaultRunCommand, vaultStatusPill,
} from "../dist/renderer/vault/model.js";
import { VaultPanelView } from "../dist/renderer/vault/VaultPanel.js";
import { VaultManagerView } from "../dist/renderer/vault/VaultManagerPanel.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const P = "01a2388d-95a7-773e-b8b4-18ca1e29aa47";
const SECRET = "sk-live-THIS-MUST-NOT-RENDER";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function status(overrides = {}) {
  return {
    project_id: P, protection: "standard", locked: false, unlocked_until: null, auto_lock_minutes: 30, entry_count: 2, secret_count: 1, env_count: 1,
    system_password_supported: true, pending_requests: [], ...overrides,
  };
}
function entry(key, kind, overrides = {}) {
  return { key, kind, description: "", has_value: true, value_length: 12, created_at: "2026-12-17T10:00:00.000Z", updated_at: "2026-12-17T10:00:00.000Z", last_used_at: null, use_count: 0, ...overrides };
}
const ENTRIES = [entry("OPENAI_API_KEY", "secret", { description: "Evals" }), entry("NODE_ENV", "env")];

/** A fake VaultApi with a scripted state; calls are logged. */
function fakeApi(opts = {}) {
  const state = { status: status(opts.status), entries: [...(opts.entries ?? ENTRIES)], calls: [] };
  const log = (name, ...args) => state.calls.push([name, ...args]);
  const api = {
    list: async (p) => { log("list", p); if (opts.listError) throw opts.listError; return { status: state.status, entries: state.entries }; },
    status: async (p) => { log("status", p); if (opts.statusError) throw opts.statusError; return state.status; },
    set: async (p, input) => { log("set", p, input); const e = entry(input.key, input.kind ?? "secret", { description: input.description ?? "" }); return { status: state.status, entry: e }; },
    remove: async (p, key) => { log("remove", p, key); return { status: state.status, deleted: true }; },
    reveal: async (p, key) => { log("reveal", p, key); return { key, kind: "secret", value: SECRET, reveal_seconds: 30 }; },
    importEnv: async (p, items, overwrite) => { log("importEnv", p, items, overwrite); return { status: state.status, imported: items.length, skipped: 0, entries: state.entries }; },
    configure: async (p, input) => { log("configure", p, input); state.status = { ...state.status, protection: input.protection, auto_lock_minutes: input.auto_lock_minutes ?? 30 }; return state.status; },
    unlock: async (p, pw) => { log("unlock", p, pw); if (pw !== "right") throw Object.assign(new Error("wrong password"), { code: "E_VAULT_PASSWORD" }); state.status = { ...state.status, locked: false }; return state.status; },
    lock: async (p) => { log("lock", p); state.status = { ...state.status, locked: true }; return state.status; },
    dismiss: async (p, id) => { log("dismiss", p, id); state.status = { ...state.status, pending_requests: [] }; return state.status; },
    audit: async (p) => { log("audit", p); return opts.audit ?? []; },
  };
  return { api, state };
}

/** A manual clock: intervals and timeouts run on advance(). */
function fakeClock(start = Date.parse("2026-12-17T12:00:00.000Z")) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setInterval: (run, ms) => { const id = ++seq; timers.set(id, { run, ms, at: now + ms, every: true }); return id; },
    clearInterval: (id) => timers.delete(id),
    setTimeout: (run, ms) => { const id = ++seq; timers.set(id, { run, ms, at: now + ms, every: false }); return id; },
    clearTimeout: (id) => timers.delete(id),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (due === undefined) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.ms; else timers.delete(id);
        t.run();
      }
      now = end;
    },
    get pending() { return timers.size; },
  };
}

async function readyStore(opts = {}) {
  const { api, state } = fakeApi(opts);
  const clock = fakeClock();
  const store = new VaultStore(api, P, clock);
  const off = store.subscribe(() => {});
  await store.refresh();
  return { store, state, clock, off };
}

// ------------------------------------------------------------------ workbench

test("the vault and vaultview kinds: ids, titles, roles, and persisted params", () => {
  for (const kind of ["vault", "vaultview"]) {
    assert.ok(PANEL_KINDS.includes(kind), kind);
    assert.deepEqual(parseParams(kind, { projectId: P }), { kind, projectId: P });
    assert.equal(parseParams(kind, {}), null, "a vault without its project is stale");
    assert.ok(PANEL_COMPONENTS[kind] !== undefined, `${kind} has a view`);
    assert.equal(boundElsewhere({ kind, projectId: P }, "a1", "t1"), true, "an agent or task pick closes the project's vault");
  }
  assert.equal(panelId({ kind: "vault", projectId: P }), `vault:${P}`);
  assert.equal(panelId({ kind: "vaultview", projectId: P }), `vaultview:${P}`);
  assert.equal(defaultTitle({ kind: "vault", projectId: P }), "Vault");
  assert.equal(defaultTitle({ kind: "vaultview", projectId: P }), "Project Vault");
  assert.ok(FILE_KINDS.has("vaultview"), "the manager shares the center file column");
});

test("Review's project view has four tabs, Vault last; it counts as the project view", () => {
  const ids = modeTemplate("review", { agentId: null, taskId: null, projectId: P }).map((p) => p.spec.id);
  assert.deepEqual(ids, [`branch:${P}`, `files:repository:${P}`, `docs:${P}`, `vault:${P}`]);
  const vaultOnly = [{ kind: "vault", params: { kind: "vault", projectId: P } }];
  assert.equal(shownProject(vaultOnly), P);
  // The vault tab joins the left group; the manager opens beside it, then shares the plan's column.
  const open = [{ id: `vault:${P}`, kind: "vault", group: "g1" }];
  assert.deepEqual(placementFor("vault", open, null, "review"), { referenceId: `vault:${P}`, direction: "within" });
  assert.deepEqual(placementFor("vaultview", open, null, "review"), { referenceId: `vault:${P}`, direction: "right" });
  const withPlan = [...open, { id: "document:project:x:plan.md", kind: "document", group: "g2" }];
  assert.deepEqual(placementFor("vaultview", withPlan, null, "review"), { referenceId: "document:project:x:plan.md", direction: "within" });
});

test("openProjectVault opens the manager in the center column beside the project's tab group, from any mode", async () => {
  const controller = new WorkbenchController({ windowId: "main", storage: new MemoryStore(), timers: new FakeTimers(), taskForAgent: () => null, currentProject: () => P });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  assert.equal(controller.current.mode, "supervise");
  controller.openProjectVault(P);
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.equal(controller.current.shownProjectId, P);
  assert.deepEqual(surface.groupsOf(), [[`branch:${P}`, `files:repository:${P}`, `docs:${P}`, `vault:${P}`], [`vaultview:${P}`]]);
  assert.equal(surface.activePanelId(), `vaultview:${P}`);
  // Again: focused, never opened twice.
  const before = surface.ops.length;
  controller.openProjectVault(P);
  assert.ok(!surface.ops.slice(before).some((op) => op[0] === "add"));
  // An agent pick leaves the project view, and the vault with it.
  controller.openAgent("a1");
  await settle();
  assert.ok(!surface.ids().some((id) => id.startsWith("vault")), surface.ids().join(", "));
});

test("the renderer's allowlist offers every vault call the Rust relay allows", () => {
  for (const type of ["vault.status", "vault.list", "vault.set", "vault.delete", "vault.reveal", "vault.import_env", "vault.configure", "vault.unlock", "vault.lock", "vault.exec", "vault.request", "vault.dismiss_request", "vault.audit"]) {
    assert.ok(CALLABLE_TYPES.has(type), type);
  }
});

// ------------------------------------------------------------------ KSP wrappers

test("mutations carry a fresh UUIDv7 command_id; reads carry none", async () => {
  const bridge = new FakeBridge();
  bridge.on("vault.list", () => ({ status: status(), entries: ENTRIES }));
  bridge.on("vault.set", (body) => ({ status: status(), entry: entry(body.key, body.kind) }));
  bridge.on("vault.delete", () => ({ status: status(), deleted: true }));
  bridge.on("vault.import_env", (body) => ({ status: status(), imported: body.entries.length, skipped: 0, entries: ENTRIES }));
  bridge.on("vault.configure", () => ({ status: status() }));
  bridge.on("vault.unlock", () => ({ status: status() }));
  bridge.on("vault.reveal", (body) => ({ key: body.key, kind: "secret", value: SECRET, reveal_seconds: 30 }));
  await vaultList(bridge, P);
  await vaultSet(bridge, P, { key: "A", value: "1", kind: "env" });
  await vaultSet(bridge, P, { key: "A", value: "2", kind: "env" });
  await vaultDelete(bridge, P, "A");
  await vaultImportEnv(bridge, P, [{ key: "B", value: "2" }], false);
  await vaultConfigure(bridge, P, { protection: "passphrase", password: "secret-pass", current_password: "", auto_lock_minutes: 15 });
  await vaultUnlock(bridge, P, "pw");
  await vaultReveal(bridge, P, "A");
  const ids = [];
  for (const { type, body } of bridge.calls) {
    if (type === "vault.list" || type === "vault.reveal") assert.equal(body.command_id, undefined, type);
    else { assert.match(body.command_id, UUID, type); ids.push(body.command_id); }
    assert.equal(body.project_id, P, type);
  }
  assert.equal(new Set(ids).size, ids.length, "every mutation has its own command_id");
  const configure = bridge.callsOf("vault.configure")[0].body;
  assert.equal(configure.password, "secret-pass");
  assert.ok(!("current_password" in configure), "an empty current password is not sent");
  assert.equal(configure.auto_lock_minutes, 15);
});

test("a service without the vault reads as 'update the background service'", async () => {
  const bridge = new FakeBridge(); // No handler: E_UNKNOWN_TYPE, as an older kairosd answers.
  await assert.rejects(vaultList(bridge, P), (error) => isVaultUnsupported(error) && vaultErrorMessage(error) === VAULT_UNSUPPORTED_MESSAGE);
  bridge.on("vault.list", () => Object.assign(new Error("vault.list is not on the desktop allowlist"), { code: "E_IPC_DENIED" }));
  await assert.rejects(vaultList(bridge, P), (error) => isVaultUnsupported(error));
  bridge.on("vault.list", () => Object.assign(new Error("vault is locked"), { code: "E_VAULT_LOCKED" }));
  await assert.rejects(vaultList(bridge, P), (error) => !isVaultUnsupported(error) && vaultErrorMessage(error) === "vault is locked");
});

// ------------------------------------------------------------------ pure rules

test("filters, counts, masks, and the agent command", () => {
  assert.deepEqual(vaultCounts(ENTRIES), { all: 2, secret: 1, env: 1 });
  assert.deepEqual(filterVaultEntries(ENTRIES, "all", "").map((e) => e.key), ["NODE_ENV", "OPENAI_API_KEY"]);
  assert.deepEqual(filterVaultEntries(ENTRIES, "secret", "").map((e) => e.key), ["OPENAI_API_KEY"]);
  assert.deepEqual(filterVaultEntries(ENTRIES, "all", "evals").map((e) => e.key), ["OPENAI_API_KEY"], "the description matches too");
  assert.deepEqual(filterVaultEntries(ENTRIES, "env", "openai"), []);
  assert.equal(VAULT_MASK.length, 12, "the mask never tells the value's length");
  assert.equal(vaultRunCommand(["OPENAI_API_KEY"]), "kairos vault run --keys OPENAI_API_KEY -- <command>");
  assert.equal(vaultRunCommand(["A", "B"], "npm test"), "kairos vault run --keys A,B -- npm test");
  assert.equal(vaultRunCommand([], "pytest"), "kairos vault run --all -- pytest");
  assert.equal(revealSecondsLeft(10_400, 1_000), 10);
  assert.equal(revealSecondsLeft(0, 1_000), 0);
  assert.equal(unlockPrompt("system_password"), "Enter your Mac login password");
  assert.equal(unlockPrompt("passphrase"), "Enter vault password");
  assert.deepEqual(vaultStatusPill({ locked: true, protection: "system_password" }), { text: "Locked", tone: "locked", badge: "Mac login" });
  assert.deepEqual(vaultStatusPill({ locked: false, protection: "standard" }), { text: "Unlocked", tone: "unlocked", badge: null });
  assert.equal(autoLockLabel(0), "Never");
  assert.equal(autoLockLabel(240), "4 hours");
});

test("entry drafts: names, required values on add, kept values on edit, agent requests prefill", () => {
  const keys = ENTRIES.map((e) => e.key);
  assert.match(entryDraftError({ key: "", kind: "secret", value: "x", description: "" }, keys, null), /Enter a name/);
  assert.match(entryDraftError({ key: "1BAD", kind: "secret", value: "x", description: "" }, keys, null), /letters, digits/);
  assert.match(entryDraftError({ key: "NODE_ENV", kind: "env", value: "x", description: "" }, keys, null), /already in the vault/);
  assert.match(entryDraftError({ key: "NEW_KEY", kind: "secret", value: "", description: "" }, keys, null), /Enter the value/);
  assert.equal(entryDraftError({ key: "NODE_ENV", kind: "env", value: "", description: "" }, keys, "NODE_ENV"), null, "an edit may keep the value");
  assert.deepEqual(setInputFromDraft({ key: " NODE_ENV ", kind: "env", value: "", description: " d " }, "NODE_ENV"), { key: "NODE_ENV", kind: "env", description: "d" });
  assert.deepEqual(setInputFromDraft({ key: "A", kind: "secret", value: "v", description: "" }, null), { key: "A", kind: "secret", description: "", value: "v" });
  const draft = draftFromRequest({ key: "STRIPE_KEY", kind: "secret", reason: "billing tests", task_key: "KAI-12" });
  assert.deepEqual(draft, { key: "STRIPE_KEY", kind: "secret", value: "", description: "Requested by KAI-12: billing tests" });
});

test(".env import rows: secret-shaped names are secrets, kinds switch, existing keys skip unless overwrite", () => {
  const parsed = parseDotEnv("# comment\nexport OPENAI_API_KEY=\"sk-1\"\nNODE_ENV=production\nGITHUB_TOKEN='ghp'\nbad line\n");
  assert.equal(parsed.errors.length, 1);
  let rows = importRows(parsed, ["NODE_ENV"]);
  assert.deepEqual(rows.map((r) => [r.key, r.kind, r.exists]), [["OPENAI_API_KEY", "secret", false], ["NODE_ENV", "env", true], ["GITHUB_TOKEN", "secret", false]]);
  assert.deepEqual(importItems(rows, false).map((i) => i.key), ["OPENAI_API_KEY", "GITHUB_TOKEN"]);
  assert.deepEqual(importItems(rows, true).map((i) => i.key), ["OPENAI_API_KEY", "NODE_ENV", "GITHUB_TOKEN"]);
  rows = importRows(parsed, [], { GITHUB_TOKEN: "env" }, new Set(["OPENAI_API_KEY"]));
  assert.deepEqual(importItems(rows, false), [{ key: "NODE_ENV", value: "production", kind: "env" }, { key: "GITHUB_TOKEN", value: "ghp", kind: "env" }]);
});

test("encryption drafts: passwords checked, the current password asked when leaving a password mode", () => {
  const std = status();
  let draft = securityDraftFrom(std);
  assert.equal(securityDraftError(std, draft), "Nothing to change.");
  assert.equal(securityDraftError(std, { ...draft, autoLockMinutes: 5 }), null);
  draft = { ...draft, protection: "passphrase", password: "short", confirm: "short" };
  assert.match(securityDraftError(std, draft), /at least 6/);
  assert.match(securityDraftError(std, { ...draft, password: "longer-pass", confirm: "other-pass" }), /do not match/);
  assert.equal(securityDraftError(std, { ...draft, password: "longer-pass", confirm: "longer-pass" }), null);
  assert.deepEqual(configureInputFrom(std, { ...draft, password: "longer-pass", confirm: "longer-pass" }), { protection: "passphrase", auto_lock_minutes: 30, password: "longer-pass" });
  assert.match(securityDraftError({ ...std, system_password_supported: false }, { ...securityDraftFrom(std), protection: "system_password", password: "x" }), /not available/);
  const mac = status({ protection: "system_password" });
  const back = { ...securityDraftFrom(mac), protection: "standard" };
  assert.ok(needsCurrentPassword(mac, back));
  assert.match(securityDraftError(mac, back), /current Mac login password/);
  assert.deepEqual(configureInputFrom(mac, { ...back, currentPassword: "login" }), { protection: "standard", auto_lock_minutes: 30, current_password: "login" });
  assert.match(securityDraftError(status({ locked: true }), { ...securityDraftFrom(std), autoLockMinutes: 5 }), /Unlock/);
});

// ------------------------------------------------------------------ the store

test("View reveals one value for its countdown, then it hides; Hide hides at once", async () => {
  const { store, clock, state } = await readyStore();
  assert.equal(store.current.phase, "ready");
  assert.equal(store.current.revealed.size, 0, "nothing is revealed by default");
  await store.reveal("OPENAI_API_KEY");
  assert.deepEqual(state.calls.filter((c) => c[0] === "reveal"), [["reveal", P, "OPENAI_API_KEY"]]);
  assert.equal(store.current.revealed.get("OPENAI_API_KEY").value, SECRET);
  clock.advance(29_000);
  assert.equal(revealSecondsLeft(store.current.revealed.get("OPENAI_API_KEY").until, store.current.now), 1);
  clock.advance(1_000);
  assert.equal(store.current.revealed.size, 0, "the countdown re-masks it");
  assert.equal(clock.pending, 0, "no ticker runs once nothing is revealed");
  await store.reveal("OPENAI_API_KEY");
  store.hide("OPENAI_API_KEY");
  assert.equal(store.current.revealed.size, 0);
});

test("locking, an auto-lock, and the last panel closing hide every value", async () => {
  const { store, clock, off, state } = await readyStore({ status: { protection: "passphrase", unlocked_until: "2026-12-17T12:05:00.000Z" } });
  await store.reveal("OPENAI_API_KEY");
  await store.lock();
  assert.equal(store.current.revealed.size, 0);
  assert.equal(store.current.status.locked, true);
  // Unlock again: a wrong password says so, the right one reads the entries.
  assert.equal(await store.unlock("wrong"), false);
  assert.equal(store.current.notice.tone, "danger");
  assert.equal(await store.unlock("right"), true);
  await store.reveal("OPENAI_API_KEY");
  // The daemon auto-locks at unlocked_until; the store's timer re-reads the status then.
  state.status = { ...state.status, locked: true, unlocked_until: "2026-12-17T12:05:00.000Z" };
  clock.advance(5 * 60_000 + 1_000);
  await settle();
  assert.equal(store.current.status.locked, true);
  assert.equal(store.current.revealed.size, 0);
  // The last listener leaving (switching projects closes the panel) hides values too.
  state.status = { ...state.status, locked: false, unlocked_until: null };
  await store.unlock("right");
  await store.reveal("NODE_ENV");
  off();
  assert.equal(store.current.revealed.size, 0);
  assert.equal(clock.pending, 0);
});

test("save, delete, import and configure update the store; a changed value is re-masked", async () => {
  const { store, state } = await readyStore();
  await store.reveal("OPENAI_API_KEY");
  assert.ok(await store.save({ key: "OPENAI_API_KEY", kind: "secret", value: "new", description: "" }, "OPENAI_API_KEY"));
  assert.equal(store.current.revealed.size, 0);
  assert.equal(store.current.notice.text, "OPENAI_API_KEY saved.");
  assert.ok(await store.save({ key: "NEW_ONE", kind: "env", value: "v", description: "" }, null));
  assert.ok(store.current.entries.some((e) => e.key === "NEW_ONE"));
  assert.ok(await store.remove("NEW_ONE"));
  assert.ok(!store.current.entries.some((e) => e.key === "NEW_ONE"));
  assert.ok(await store.importEnv([{ key: "A", value: "1", kind: "env" }], false));
  assert.match(store.current.notice.text, /Imported 1/);
  assert.ok(await store.configure({ protection: "standard", auto_lock_minutes: 5 }));
  assert.equal(store.current.status.auto_lock_minutes, 5);
  assert.ok(await store.dismissRequest("r1"));
  assert.ok(state.calls.some((c) => c[0] === "dismiss"));
});

test("an older service shows the update hint; a locked vault that refuses its list still shows its lock", async () => {
  const unsupported = Object.assign(new Error("vault.list: unknown type"), { code: "E_UNKNOWN_TYPE" });
  let { store } = await readyStore({ listError: unsupported });
  assert.equal(store.current.phase, "unsupported");
  assert.equal(store.current.error, VAULT_UNSUPPORTED_MESSAGE);
  ({ store } = await readyStore({ listError: Object.assign(new Error("locked"), { code: "E_VAULT_LOCKED" }), status: { locked: true, protection: "passphrase" } }));
  assert.equal(store.current.phase, "ready");
  assert.equal(store.current.status.locked, true);
  assert.equal(store.current.error, null);
});

test("an agent's request event refreshes the open vault, at most every 1.5 s", async () => {
  const { store, clock, state } = await readyStore();
  const lists = () => state.calls.filter((c) => c[0] === "list").length;
  const before = lists();
  store.onEvent("task.updated");
  store.onEvent("attention.raised");
  store.onEvent("vault.requested");
  await settle();
  assert.equal(lists(), before + 1);
  clock.advance(1_600);
  store.onEvent("attention.raised");
  await settle();
  assert.equal(lists(), before + 2);
});

// ------------------------------------------------------------------ views

test("the Vault tab masks every value until View, with no value in the page", async () => {
  const { store } = await readyStore({ status: { pending_requests: [{ request_id: "r1", key: "STRIPE_KEY", kind: "secret", reason: "billing tests", agent_id: null, task_key: "KAI-12", requested_at: "2026-12-17T11:59:00.000Z" }] } });
  let html = renderToStaticMarkup(createElement(VaultPanelView, { store, snap: store.current, onOpenManager: () => {} }));
  assert.ok(html.includes("OPENAI_API_KEY") && html.includes("NODE_ENV"));
  assert.equal(html.split(VAULT_MASK).length - 1, 2, "both values masked");
  assert.ok(!html.includes(SECRET));
  assert.match(html, />View</);
  assert.match(html, /All \(2\)/);
  assert.match(html, /Secrets \(1\)/);
  assert.match(html, /Env Vars \(1\)/);
  assert.match(html, /STRIPE_KEY/, "the pending request shows");
  assert.match(html, /billing tests/);
  assert.match(html, /Copy agent cmd/);
  assert.match(html, /aria-label="Full View"/);
  await store.reveal("OPENAI_API_KEY");
  html = renderToStaticMarkup(createElement(VaultPanelView, { store, snap: store.current, onOpenManager: () => {} }));
  assert.ok(html.includes(SECRET), "View shows the value");
  assert.match(html, /Hide \(30s\)/);
  assert.equal(html.split(VAULT_MASK).length - 1, 1, "only the viewed value shows");
});

test("a locked vault shows its unlock screen, and the Mac login prompt for that mode", async () => {
  const { store } = await readyStore({ status: { locked: true, protection: "system_password" } });
  const html = renderToStaticMarkup(createElement(VaultPanelView, { store, snap: store.current }));
  assert.match(html, /Vault locked/);
  assert.match(html, /type="password"/);
  assert.match(html, /Enter your Mac login password/);
  assert.match(html, /Unlock Vault/);
  assert.ok(!html.includes("OPENAI_API_KEY"), "no entries behind the lock");
});

test("the Vault Manager: header posture, four sections, and each section's controls", async () => {
  const { store } = await readyStore({ audit: [{ id: "x", at: "2026-12-17T11:00:00.000Z", action: "exec", actor_role: "hook", agent_id: "01a28666-5ba0-7519-93f0-f10ae2a68a65", task_key: "KAI-298", keys: ["OPENAI_API_KEY"], command: "npm test", exit_code: 0, redactions: 2, denied_reason: null }] });
  const render = () => renderToStaticMarkup(createElement(VaultManagerView, { store, snap: store.current, projectName: "Kairos" }));
  let html = render();
  assert.match(html, /Kairos Vault/);
  assert.match(html, /Agents run via <code class="mono">kairos vault run<\/code> without seeing values/);
  for (const label of ["Secrets &amp; Env Vars", "Import .env", "Encryption &amp; Security", "Agent Audit Log"]) assert.ok(html.includes(label), label);
  assert.match(html, /Add Secret \/ Env Var/);
  assert.ok(!html.includes(SECRET));
  assert.match(html, /kairos vault run --keys NODE_ENV,OPENAI_API_KEY -- npm run deploy|kairos vault run --keys OPENAI_API_KEY,NODE_ENV -- npm run deploy/);
  store.setManagerTab("import");
  assert.match(render(), /aria-label=".env text"/);
  store.setManagerTab("security");
  html = render();
  assert.match(html, /Standard \(Keychain AES-256-GCM\)/);
  assert.match(html, /Custom Vault Password \(scrypt\)/);
  assert.match(html, /Mac Login Password \(macOS Auth \+ scrypt\)/);
  for (const label of ["5 minutes", "15 minutes", "30 minutes", "1 hour", "4 hours", "Never"]) assert.ok(html.includes(label), label);
  await store.loadAudit();
  store.setManagerTab("audit");
  html = render();
  assert.match(html, /Ran command/);
  assert.match(html, /KAI-298 · agent 01a28666/);
  assert.match(html, /exit 0 · 2 redacted/);
});
