// KAI-119 (M19): the canvas session survives a UI restart and edits on the phone.
// Restore from a server draft (viewport, note, and the editor's uc:restore), the
// debounced autosave through canvas.draft.put, adopting another surface's newer
// draft, the phone's postMessage filter, the allowlist rows, and the iOS CSP.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import {
  DRAFT_DEBOUNCE_MS, DraftAutosaver, canvasBrowser, canvasFrame, chooseCanvas, getDraft, putDraft, rememberedCanvas, restoreFromDraft,
} from "../dist/renderer/canvas/index.js";
import { CHOSEN_CANVAS_KEY } from "../dist/renderer/canvas/CanvasPanel.js";
import { FRAME_SOURCE, HOST_SOURCE, draftViewport, frameBox, frameMessage, frameUrl, openCanvases, postToFrame, shownViewport, unavailable } from "../dist/renderer/mobile/PrototypeScreen.js";
import { THIS_HOST } from "@kairos/domain/host";

const registry = ksp.kspRegistry();
const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708191";
const KEY = "0123456789ab";
const REF = { task_id: TASK, key: KEY };
const NOW = "2026-12-03T12:00:00.000Z";
const SHA = "a".repeat(64);
const receipt = (type) => ({ command_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f7081a0", type, input_hash: "c".repeat(64), committed_at: NOW, replayed: false });
const NEW_ROWS = ["canvas.draft.get", "canvas.draft.put", "canvas.browser", "canvas.frame"];

const draft = (extra = {}) => ({
  edits: [{ id: "e1", kind: "text", selector: "h1", before: "Log in", after: "Sign in" }, { id: "e2", kind: "remove", selector: "#promo" }],
  viewport: "1024x700", note: "make the button bigger", artifact_sha256: SHA, revision: 7, updated_at: NOW, surface: "browser", ...extra,
});

/** A bridge that records calls and checks every request body against the strict v1 schemas (KAI-119 rows included). */
function draftBridge(answers) {
  const calls = [];
  return {
    calls,
    bridge: {
      ksp: {
        call: async (type, body) => {
          assert.ok(CALLABLE_TYPES.has(type), `${type} is on the desktop allowlist`);
          assert.ok(registry.lookup(type, body) !== undefined, `${type} is a registered KSP row`);
          assert.equal(registry.validateBody(type, "request", body), null, `${type} request matches its schema`);
          const out = answers[type](body);
          assert.equal(registry.validateBody(type, "response", out), null, `${type} stub answer matches its schema`);
          calls.push({ type, body });
          return out;
        },
      },
    },
  };
}

/** Timers the test steps by hand. */
function manualTimers() {
  let next = 1;
  const pending = new Map();
  return {
    timers: { set: (fn, ms) => { const id = next++; pending.set(id, { fn, ms }); return id; }, clear: (id) => { pending.delete(id); } },
    pending,
    fire() { const all = [...pending.values()]; pending.clear(); for (const { fn } of all) fn(); },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("C1: a restored draft gives back its viewport, its note, and the editor's uc:restore of its edits", async () => {
  const { bridge, calls } = draftBridge({ "canvas.draft.get": () => ({ draft: draft() }) });
  const got = await getDraft(bridge, REF);
  assert.deepEqual(calls[0], { type: "canvas.draft.get", body: { task: TASK, key: KEY } });
  const restored = restoreFromDraft(got);
  assert.deepEqual(restored.viewport, { preset: "custom", width: 1024, height: 700 });
  assert.equal(restored.note, "make the button bigger");
  assert.deepEqual(restored.restore, { type: "uc:restore", edits: draft().edits });

  // No draft: nothing to restore. A draft with no edits restores no edits, and a bad viewport keeps the session's.
  const none = draftBridge({ "canvas.draft.get": () => ({ draft: null }) });
  assert.equal(await getDraft(none.bridge, REF), null);
  const empty = restoreFromDraft(draft({ edits: [], viewport: "huge" }));
  assert.equal(empty.restore, null);
  assert.equal(empty.viewport, null);
  assert.deepEqual(restoreFromDraft(draft({ viewport: "mobile" })).viewport, { preset: "mobile", width: 393, height: 852 });
});

test("C1: the chosen canvas is remembered per window and wins over the newest one after a restart", () => {
  const list = [{ task_id: TASK, key: "bbbbbbbbbbbb" }, { task_id: TASK, key: KEY }];
  const storage = new Map([[CHOSEN_CANVAS_KEY, JSON.stringify(REF)]]);
  const remembered = rememberedCanvas({ getItem: (k) => storage.get(k) ?? null });
  assert.deepEqual(remembered, REF);
  assert.deepEqual(chooseCanvas(list, null, remembered), REF, "a restart reopens the remembered canvas");
  assert.deepEqual(chooseCanvas(list, { task_id: TASK, key: "bbbbbbbbbbbb" }, remembered), { task_id: TASK, key: "bbbbbbbbbbbb" }, "the current choice stays");
  assert.deepEqual(chooseCanvas(list, null, { task_id: TASK, key: "cccccccccccc" }), { task_id: TASK, key: "bbbbbbbbbbbb" }, "a closed one falls back to the newest");
  assert.equal(rememberedCanvas({ getItem: () => "{not json" }), null);
  assert.equal(rememberedCanvas({ getItem: () => { throw new Error("blocked"); } }), null);
  assert.equal(chooseCanvas([], null, remembered), null);
});

test("C1: autosave debounces changes into one canvas.draft.put with the latest state, and skips what the server has", async () => {
  const { bridge, calls } = draftBridge({ "canvas.draft.put": ({ edits, viewport, note, artifact_sha256, surface }) => ({ draft: { edits, viewport, note, artifact_sha256, surface, revision: 8, updated_at: NOW }, receipt: receipt("canvas.draft.put") }) });
  const clock = manualTimers();
  const saver = new DraftAutosaver((state) => putDraft(bridge, REF, state, "desktop"), { timers: clock.timers });
  const base = { edits: [], viewport: "mobile", note: "", artifact_sha256: SHA };

  saver.schedule({ ...base, note: "before restore" });
  assert.equal(clock.pending.size, 0, "nothing saves before the draft is read, so an unread draft is never overwritten");

  saver.adopt(base, 7);
  saver.schedule(base);
  assert.equal(clock.pending.size, 0, "the state the server already has sends nothing");

  saver.schedule({ ...base, note: "a" });
  saver.schedule({ ...base, note: "ab" });
  saver.schedule({ ...base, note: "abc", edits: [{ id: "e1", kind: "text", selector: "h1", _el: {}, after: "x" }, { kind: "bogus", selector: "p" }] });
  assert.equal(clock.pending.size, 1, "one timer for the burst");
  assert.equal([...clock.pending.values()][0].ms, DRAFT_DEBOUNCE_MS);
  assert.equal(DRAFT_DEBOUNCE_MS, 400);
  assert.equal(calls.length, 0);
  assert.equal(saver.dirty, true);

  clock.fire();
  await settle();
  assert.equal(calls.length, 1, "one put per pause");
  const { body } = calls[0];
  assert.equal(body.surface, "desktop");
  assert.equal(body.note, "abc");
  assert.deepEqual(body.edits, [{ id: "e1", kind: "text", selector: "h1", after: "x" }], "edits are normalized as the server keeps them");
  assert.match(body.command_id, /^[0-9a-f-]{36}$/);
  assert.equal(saver.revision, 8);
  assert.equal(saver.dirty, false);

  // Back to what was just saved: nothing more to send.
  saver.schedule({ ...base, note: "abc", edits: [{ id: "e1", kind: "text", selector: "h1", after: "x" }] });
  assert.equal(clock.pending.size, 0);

  // Flush (unload, hide) sends at once, without waiting for the debounce.
  saver.schedule({ ...base, note: "abcd" });
  await saver.flush();
  assert.equal(calls.length, 2);
  assert.equal(clock.pending.size, 0);
  saver.dispose();
  saver.schedule({ ...base, note: "after dispose" });
  assert.equal(clock.pending.size, 0);
});

test("C1: a failed autosave keeps the change for the next attempt and reports the error", async () => {
  let fail = true;
  const errors = [];
  const clock = manualTimers();
  const saver = new DraftAutosaver(async (state) => { if (fail) throw new Error("offline"); return { ...state, revision: 3, updated_at: NOW, surface: "phone" }; }, { timers: clock.timers, onError: (e) => errors.push(e.message) });
  saver.adopt({ edits: [], viewport: "mobile", note: "", artifact_sha256: null }, 0);
  saver.schedule({ edits: [], viewport: "mobile", note: "kept", artifact_sha256: null });
  await saver.flush();
  assert.deepEqual(errors, ["offline"]);
  assert.equal(saver.dirty, true);
  fail = false;
  await saver.flush();
  assert.equal(saver.revision, 3);
  assert.equal(saver.dirty, false);
});

test("C3: another surface's newer draft is adopted; unsent local changes are kept since the last writer wins", async () => {
  const clock = manualTimers();
  let release;
  const saver = new DraftAutosaver((state) => new Promise((resolve) => { release = () => resolve({ ...state, revision: 20, updated_at: NOW, surface: "desktop" }); }), { timers: clock.timers });
  saver.adopt({ edits: [], viewport: "mobile", note: "", artifact_sha256: SHA }, 10);
  assert.equal(saver.consider(10), "ignore", "this surface's own revision");
  assert.equal(saver.consider(12), "adopt", "the browser page wrote a newer draft");
  assert.equal(saver.consider(0), "adopt", "another surface applied the edits and the draft was deleted");

  saver.schedule({ edits: [], viewport: "mobile", note: "typing here", artifact_sha256: SHA });
  assert.equal(saver.consider(12), "keep", "a change waiting for the debounce is newer");
  const sending = saver.flush();
  assert.equal(saver.consider(13), "keep", "a change on its way is newer");
  release();
  await sending;
  assert.equal(saver.consider(20), "ignore", "the watch then sees this surface's own write");

  // Adopting resets the baseline to the adopted draft: it is not written back.
  saver.adopt({ edits: draft().edits, viewport: "1024x700", note: "make the button bigger", artifact_sha256: SHA }, 21);
  saver.schedule({ edits: draft().edits, viewport: "1024x700", note: "make the button bigger", artifact_sha256: SHA });
  assert.equal(clock.pending.size, 0);
  assert.equal(saver.consider(21), "ignore");
});

test("C2/C4: canvas.frame and canvas.browser send the contract's bodies", async () => {
  const { bridge, calls } = draftBridge({
    "canvas.frame": () => ({ path: "/canvas/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html", expires_at: NOW }),
    "canvas.browser": () => ({ url: "http://127.0.0.1:49152/canvas/b/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/", opened: true, receipt: receipt("canvas.browser") }),
  });
  assert.deepEqual(await canvasFrame(bridge, REF), { path: "/canvas/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html", expires_at: NOW });
  assert.equal(await canvasBrowser(bridge, REF, true), "http://127.0.0.1:49152/canvas/b/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/");
  assert.deepEqual(calls[0].body, { task: TASK, key: KEY });
  assert.equal(calls[1].body.open, true);
});

test("C4/C5: the phone accepts editor messages only from its own frame window, in the kairos-canvas envelope", () => {
  const frameWindow = { name: "canvas frame" };
  const msg = { type: "uc:edits", edits: [], canUndo: false, canRedo: false };
  assert.deepEqual(frameMessage({ source: frameWindow, data: { source: FRAME_SOURCE, msg } }, frameWindow), msg);
  assert.equal(frameMessage({ source: { name: "another frame" }, data: { source: FRAME_SOURCE, msg } }, frameWindow), null, "another window's message");
  assert.equal(frameMessage({ source: null, data: { source: FRAME_SOURCE, msg } }, frameWindow), null, "a message with no source window");
  assert.equal(frameMessage({ source: frameWindow, data: { source: FRAME_SOURCE, msg } }, null), null, "no frame mounted");
  assert.equal(frameMessage({ source: frameWindow, data: { source: HOST_SOURCE, msg } }, frameWindow), null, "the host's own envelope");
  assert.equal(frameMessage({ source: frameWindow, data: msg }, frameWindow), null, "a bare message without the envelope");
  assert.equal(frameMessage({ source: frameWindow, data: { source: FRAME_SOURCE, msg: { type: "session.create" } } }, frameWindow), null, "a non-editor type");
  assert.equal(frameMessage({ source: frameWindow, data: { source: FRAME_SOURCE, msg: ["uc:ready"] } }, frameWindow), null);
  assert.equal(frameMessage({ source: frameWindow, data: "uc:ready" }, frameWindow), null);

  const posted = [];
  postToFrame({ postMessage: (message, origin) => posted.push({ message, origin }) }, { type: "uc:undo" });
  assert.deepEqual(posted, [{ message: { source: HOST_SOURCE, msg: { type: "uc:undo" } }, origin: "*" }], "the opaque-origin frame can only be addressed as *");
  postToFrame(null, { type: "uc:undo" });
});

test("C4/C5: the phone's frame URL is the paired gateway's frame path and nothing else", () => {
  const gateway = "https://mac.tail1234.ts.net:8443";
  assert.equal(frameUrl(gateway, "/canvas/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html"), "https://mac.tail1234.ts.net:8443/canvas/frame/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html");
  assert.equal(frameUrl(`${gateway}/`, "/canvas/frame/t/index.html"), `${gateway}/canvas/frame/t/index.html`);
  assert.equal(frameUrl(gateway, "//evil.example/canvas/frame/t/index.html"), null, "a protocol-relative path");
  assert.equal(frameUrl(gateway, "https://evil.example/canvas/frame/t/index.html"), null, "an absolute URL");
  assert.equal(frameUrl(gateway, "/api/challenge"), null, "not a frame path");
  assert.equal(frameUrl(gateway, "/canvas/frame/../../api/index.html"), null);
  assert.equal(frameUrl("http://mac.tail1234.ts.net:8443", "/canvas/frame/t/index.html"), null, "a gateway that is not https");
  assert.equal(frameUrl("not a url", "/canvas/frame/t/index.html"), null);
});

test("C4: canvas errors on the phone say what to do instead of failing silently", () => {
  const err = (code, message) => Object.assign(new Error(message), { code });
  assert.match(unavailable(err("E_ROLE_FORBIDDEN", "x")), new RegExp(String.raw`Update Kairos on the ${THIS_HOST}`));
  assert.match(unavailable(err("E_ACCESS_LEVEL", "canvas.draft.put needs more access than this device has (observe)")), /needs more access.*Raise this phone's access/);
  assert.match(unavailable(err("E_NOT_FOUND", "no session")), /outside this phone's scope/);
  assert.equal(unavailable(new Error(`Not connected to your ${THIS_HOST}`)), `Not connected to your ${THIS_HOST}`);
  assert.doesNotMatch(unavailable(err("E_ROLE_FORBIDDEN", "x")), /not available over remote access/);
});

test("the four KAI-119 rows are on both desktop allowlists (CALLABLE_TYPES and policy.rs CONTROL_REQUESTS)", () => {
  const source = readFileSync(new URL("../src-tauri/src/ksp/policy.rs", import.meta.url), "utf8");
  const control = /pub const CONTROL_REQUESTS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  const kai119 = /pub const KAI119_CONTROL_REQUESTS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source)?.[1] ?? "";
  for (const type of NEW_ROWS) {
    assert.ok(CALLABLE_TYPES.has(type), `${type} in CALLABLE_TYPES`);
    assert.match(control, new RegExp(`"${type.replaceAll(".", "\\.")}"`), `${type} in CONTROL_REQUESTS`);
    assert.match(kai119, new RegExp(`"${type.replaceAll(".", "\\.")}"`), `${type} in KAI119_CONTROL_REQUESTS`);
  }
  for (const type of ["canvas.open", "canvas.ack", "canvas.reply", "canvas.typing"]) assert.equal(CALLABLE_TYPES.has(type), false, `${type} stays the agent's side`);
});

test("the iOS CSP adds exactly https://*.ts.net:* to frame-src and nothing broader", () => {
  const conf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.ios.conf.json", import.meta.url), "utf8"));
  const directives = new Map(conf.app.security.csp.split(";").map((d) => d.trim()).filter(Boolean).map((d) => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));
  assert.deepEqual(directives.get("frame-src"), ["about:", "https://*.ts.net:*"]);
  assert.equal(directives.has("child-src"), false, "frames are governed by frame-src alone");
  assert.deepEqual(directives.get("default-src"), ["'none'"]);
  assert.deepEqual(directives.get("script-src"), ["'self'"], "the app's own scripts are unchanged");
  assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
});

test("C4: paired with a gateway, the phone never inlines the mockup; without one it stays view-only in an empty sandbox", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PrototypeScreen } = await import("../dist/renderer/mobile/PrototypeScreen.js");
  const bridge = { ksp: { call: async () => ({ sessions: [] }) } };
  const paired = renderToStaticMarkup(createElement(PrototypeScreen, { sessions: [], actionsEnabled: true, bridge, gatewayOrigin: "https://mac.tail1234.ts.net:8443" }));
  assert.match(paired, /Loading canvases/);
  assert.doesNotMatch(paired, /srcdoc/i, "the editable phone frame loads from the gateway, never from srcdoc");
  const demo = renderToStaticMarkup(createElement(PrototypeScreen, { sessions: [{ key: "k", title: "Demo", path: "p", state: "awaiting", updatedAt: NOW, html: "<p>d</p>" }], actionsEnabled: false, gatewayOrigin: "https://mac.tail1234.ts.net:8443" }));
  assert.match(demo, /<iframe[^>]*sandbox=""/, "demo data stays in the empty sandbox even with a gateway");
  assert.doesNotMatch(demo, /allow-scripts/);
});

test("C3: the phone shows a desktop draft's exact viewport as its nearest match and writes it back unchanged", () => {
  assert.equal(shownViewport("mobile"), "phone");
  assert.equal(shownViewport("1024x700"), "desktop");
  assert.equal(draftViewport("desktop", "1024x700"), "1024x700", "editing on the phone keeps the desktop's size");
  assert.equal(draftViewport("phone", "1024x700"), "mobile", "choosing Phone on the phone is a real change");
  assert.equal(draftViewport("desktop"), "desktop");
  assert.equal(draftViewport("phone", null), "mobile");
});

test("C3: the desktop's and the phone's canvas.watch with a draft revision matches the strict schema", async () => {
  const { watchCanvas } = await import("../dist/renderer/canvas/index.js");
  const bodies = [];
  const bridge = { ksp: { call: async (type, body) => { bodies.push(body); assert.equal(registry.validateBody(type, "request", body), null, JSON.stringify(registry.validateBody(type, "request", body))); throw new Error("stop"); } } };
  await assert.rejects(watchCanvas(bridge, REF, 3, SHA, undefined, 12), /stop/);
  await assert.rejects(watchCanvas(bridge, REF, 3, null, 0), /stop/);
  assert.equal(bodies[0].draft_revision, 12);
  assert.equal(bodies[0].wait_ms, 8_000);
  assert.equal("draft_revision" in bodies[1], false, "an older daemon's session (no draft_revision) is watched as before");
});

test("KAI-150: the phone lists only canvases that have not ended, as the desktop queue", () => {
  const rows = [{ key: "a", status: "open" }, { key: "b", status: "ended" }, { key: "c", status: "feedback" }];
  assert.deepEqual(openCanvases(rows).map((r) => r.key), ["a", "c"]);
  assert.deepEqual(openCanvases([{ key: "qa", status: "ended" }]), [], "ended QA canvases no longer read as live mockups");
});

test("KAI-150: the frame fits the stage, upright or sideways", () => {
  // iPhone 15 sideways: stage about 520 x 377 left of the side panel.
  assert.deepEqual(frameBox("phone", { width: 520, height: 377 }), { width: 393, height: 377, scale: 1 }, "phone width, full stage height, unscaled");
  assert.deepEqual(frameBox("phone", { width: 366, height: 470 }), { width: 366, height: 470, scale: 1 }, "upright: never wider than the stage");
  const desk = frameBox("desktop", { width: 520, height: 377 });
  assert.equal(desk.width, 1280);
  assert.equal(desk.scale, 520 / 1280);
  assert.ok(Math.abs(desk.height * desk.scale - 377) < 1, "scaled, it is exactly as tall as the stage");
  assert.equal(frameBox("desktop", { width: 2000, height: 900 }).scale, 1, "never scaled up");
  assert.deepEqual(frameBox("phone", null), { width: 393, height: 600, scale: 1 }, "a guess before the stage is measured");
});

test("KAI-150: the sideways editor hides the shell's bars only on a phone, only on Prototype, and only in full screen", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/renderer/mobile/mobile.css", import.meta.url), "utf8");
  const block = css.slice(css.indexOf("@media (orientation: landscape) and (min-width: 560px) and (max-height: 540px)"));
  assert.ok(block.length > 0, "a phone-landscape block exists");
  const rules = block.slice(0, block.indexOf("}\n}") + 3);
  for (const part of ["m-top", "m-tabs"]) assert.match(rules, new RegExp(`\\.m-shell\\[data-tab="prototype"\\]:has\\(\\.m-proto-full\\) > \\.${part}`));
});

test("KAI-150: one canvas renders the head, rotate hint, stage, and side panel in one tree", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { PrototypeScreen } = await import("../dist/renderer/mobile/PrototypeScreen.js");
  const html = renderToStaticMarkup(createElement(PrototypeScreen, { sessions: [{ key: "k", title: "Demo", path: "p", state: "awaiting", updatedAt: NOW, html: "<p>d</p>" }], actionsEnabled: false }));
  assert.match(html, /class="m-screen m-prototype has-canvas m-proto-full"/);
  const order = ["m-proto-head", "m-proto-rotate", "m-proto-stage", "m-proto-side"].map((c) => html.indexOf(`class="${c}`));
  assert.ok(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])), `parts in order: ${order}`);
  assert.match(html, /Turn your phone sideways/);
});
