// KAI-304: the Prototype tab. The worktree tree starts hidden there and one button shows and hides
// it; both canvas modes are always named; and the native preview always ends up over its stage, so
// it never covers the mode and edit buttons.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { orderedPreview } from "../dist/renderer/bridge/ordered-preview.js";
import { createBridge } from "../dist/renderer/bridge/create.js";
import { CanvasModeSwitch, CanvasPanel } from "../dist/renderer/canvas/index.js";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE } from "../dist/renderer/workbench/modes.js";
import { WorktreeToggle } from "../dist/renderer/workbench/Workbench.js";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";

const TREE = "files:workspace:a1";
const CANVAS = "placeholder:preview";

/** A grouped surface that remembers which groups are hidden, as Dockview does. */
function setup({ storage = new MemoryStore(), initialAgentId = "a1" } = {}) {
  const controller = new WorkbenchController({ windowId: "main", storage, timers: new FakeTimers(), initialAgentId, taskForAgent: (id) => ({ a1: "t1", a2: "t2" })[id] ?? null });
  const surface = new FakeSurface({ groups: true });
  const hidden = new Set();
  const groupOf = (id) => surface.list.find((p) => p.id === id)?.group;
  surface.setGroupVisible = (id, visible) => { if (visible) hidden.delete(groupOf(id)); else hidden.add(groupOf(id)); };
  // Dockview saves which group holds each panel; the shared fake saves them all in one.
  const save = surface.toJSON.bind(surface);
  surface.toJSON = () => { const data = save(); for (const [id, panel] of Object.entries(data.panels)) panel.group = groupOf(id); return data; };
  const fits = [];
  surface.fitBeside = (...args) => fits.push(args);
  controller.attach(surface);
  return { controller, surface, storage, fits, onScreen: () => surface.ids().filter((id) => !hidden.has(groupOf(id))) };
}

async function prototype(options) {
  const env = setup(options);
  env.controller.setMode("prototype");
  await settle();
  return env;
}

test("Prototype opens with the worktree hidden and the canvas in front; the mode still knows its agent", async () => {
  const { controller, surface, onScreen } = await prototype();
  assert.deepEqual(onScreen(), [CANVAS]);
  assert.equal(surface.activePanelId(), CANVAS, "the focus is not on a hidden panel");
  assert.equal(controller.current.worktreeOpen, false);
  assert.equal(controller.current.worktreeToggleAt, CANVAS, "the button sits over the canvas");
  assert.equal(controller.current.shownAgentId, "a1");
});

test("the button shows the worktree at its compact width and hides it again", async () => {
  const { controller, surface, fits, onScreen } = await prototype();
  controller.toggleWorktree();
  assert.deepEqual(onScreen(), [TREE, CANVAS]);
  assert.equal(controller.current.worktreeOpen, true);
  assert.equal(controller.current.worktreeToggleAt, TREE, "the button sits over the tree");
  assert.deepEqual(fits.at(-1), [TREE, CANVAS, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE]);
  controller.toggleWorktree();
  assert.deepEqual(onScreen(), [CANVAS]);
  assert.equal(surface.activePanelId(), CANVAS);
  assert.equal(controller.current.worktreeOpen, false);
});

test("the choice lasts until Prototype is entered again, reset, or restored", async () => {
  const env = await prototype();
  env.controller.toggleWorktree();
  env.controller.setMode("prototype");
  await settle();
  assert.equal(env.controller.current.worktreeOpen, true, "pressing Prototype again changes nothing");
  env.controller.resetLayout();
  await settle();
  assert.deepEqual(env.onScreen(), [CANVAS]);
  env.controller.toggleWorktree();
  env.controller.setMode("review");
  await settle();
  env.controller.setMode("prototype");
  await settle();
  assert.deepEqual(env.onScreen(), [CANVAS]);

  // A layout saved with the tree open (every one saved before KAI-304) starts with it closed.
  env.controller.toggleWorktree();
  env.controller.dispose();
  const next = setup({ storage: env.storage });
  await settle();
  assert.equal(next.controller.current.mode, "prototype");
  assert.equal(next.controller.current.worktreeOpen, false);
  next.controller.toggleWorktree();
  assert.equal(next.controller.current.worktreeOpen, true);
});

test("Supervise and Review have no worktree button, and Review keeps its Worktree tab on screen", async () => {
  const { controller, onScreen } = setup();
  await settle();
  for (const mode of ["supervise", "review"]) {
    controller.setMode(mode);
    await settle();
    assert.equal(controller.current.worktreeToggleAt, null, mode);
    const before = onScreen();
    controller.toggleWorktree();
    assert.deepEqual(onScreen(), before, `${mode} ignores the toggle`);
  }
  assert.ok(onScreen().includes(TREE));
});

test("another agent's worktree takes the hidden one's place and stays hidden", async () => {
  const { controller, surface, onScreen } = await prototype();
  controller.openAgent("a2");
  await settle();
  assert.deepEqual(surface.ids().sort(), ["files:workspace:a2", CANVAS]);
  assert.deepEqual(onScreen(), [CANVAS]);
  assert.equal(controller.current.shownAgentId, "a2");
  controller.toggleWorktree();
  assert.ok(onScreen().includes("files:workspace:a2"));
});

test("nothing is lost behind the hidden worktree", async () => {
  // Its closed tab comes back with the button.
  const closed = await prototype();
  closed.controller.toggleWorktree();
  closed.surface.closePanel(TREE);
  await settle();
  assert.equal(closed.controller.current.worktreeOpen, false);
  closed.controller.toggleWorktree();
  assert.ok(closed.onScreen().includes(TREE));
  // Closing the canvas shows the tree rather than an empty workbench.
  const alone = await prototype();
  alone.surface.closePanel(CANVAS);
  await settle();
  assert.deepEqual(alone.onScreen(), [TREE]);
  // With no agent there is no worktree to offer.
  const bare = await prototype({ initialAgentId: null });
  assert.equal(bare.controller.current.worktreeToggleAt, null);
});

test("the worktree button is a labelled button that tells its state", () => {
  const html = (open) => renderToStaticMarkup(createElement(WorktreeToggle, { open, onToggle() {} }));
  assert.match(html(false), /^<button type="button"[^>]*aria-expanded="false".*Show worktree<\/button>$/s);
  assert.match(html(true), /^<button type="button"[^>]*aria-expanded="true".*Hide worktree<\/button>$/s);
});

test("the canvas names both modes and marks the one that is on", () => {
  const html = (mode) => renderToStaticMarkup(createElement(CanvasModeSwitch, { mode, onMode() {} }));
  assert.match(html("edit"), /aria-pressed="true"[^>]*>Edit<.*aria-pressed="false"[^>]*>Interact</s);
  assert.match(html("interact"), /aria-pressed="false"[^>]*>Edit<.*aria-pressed="true"[^>]*>Interact</s);
});

/** The Rust side (preview_canvas.rs): a page counts as shown once its show lands, and calls naming another page do nothing. */
function rustSurface() {
  const state = { shown: null, bounds: null, visible: false, calls: [] };
  const landing = [];
  return {
    state,
    /** Lands the show in flight; `error` refuses it. */
    land: async (error) => { landing.shift()(error); await settle(); },
    host: {
      show: (key, _html, bounds) => new Promise((resolve, reject) => {
        state.calls.push(["show", key]);
        landing.push((error) => { if (error) { reject(error); return; } Object.assign(state, { shown: key, bounds, visible: true }); resolve(); });
      }),
      place: async (bounds, visible, key) => { state.calls.push(["place", key, bounds, visible]); if (key === state.shown) Object.assign(state, { bounds, visible }); },
      hide: async (key) => { state.calls.push(["hide", key]); if (key === state.shown) Object.assign(state, { shown: null, visible: false }); },
      send: async (key, message) => { state.calls.push(["send", key, message]); },
    },
  };
}

test("Save and Finish, Undo, and the mode buttons sit together in one compact toolbar above the mockup, and nothing sits below it", () => {
  const preview = { show: async () => {}, place: async () => {}, send: async () => {}, hide: async () => {} };
  const html = renderToStaticMarkup(createElement(BridgeContext.Provider, { value: { preview, ksp: { call: async () => ({}) } } }, createElement(CanvasPanel, { visible: true })));
  const at = (text) => { const i = html.indexOf(text); assert.notEqual(i, -1, text); return i; };
  const stage = at('class="cv-stage"');
  for (const text of ["Note…", ">Apply<", ">Finish<", ">End<", ">Browser<", ">Edit<", ">Interact<", ">Undo<", ">Redo<", ">Remove<", ">Reset<"]) assert.ok(at(text) < stage, `${text} is above the stage`);
  assert.doesNotMatch(html, /class="cv-send"|class="cv-title"|Use the prototype as it will work/, "no task title, hint text, or separate send row");
  assert.equal((html.match(/class="cv-toolbar cv-edit-bar"/g) ?? []).length, 1, "one combined toolbar row");
  assert.doesNotMatch(html.slice(stage), /<button|<input/);
});

test("a layout change while a page opens still moves it: the page never stays at its first bounds", async () => {
  // Without the ordering, the move is lost: what the user saw.
  const raw = rustSurface();
  void raw.host.show("c1", "<p>", "first", () => {});
  void raw.host.place("last", true, "c1");
  await raw.land();
  assert.equal(raw.state.bounds, "first");

  const { state, land, host } = rustSurface();
  const preview = createBridge({ open: () => {}, preview: host }).preview;
  void preview.show("c1", "<p>", "first", () => {});
  const moves = ["second", "third", "last"].map((bounds) => preview.place(bounds, true, "c1"));
  await settle();
  assert.deepEqual(state.calls, [["show", "c1"]], "moves wait for the page");
  await land();
  await Promise.all(moves);
  assert.equal(state.bounds, "last");
  assert.deepEqual(state.calls.slice(1), [["place", "c1", "last", true]], "only the newest waiting move is sent");
});

test("leaving while a page opens hides it, and the next page shows", async () => {
  const { state, land, host } = rustSurface();
  const preview = orderedPreview(host);
  void preview.show("c1", "<p>", "a", () => {});
  const hidden = preview.hide("c1");
  await settle();
  await land();
  await hidden;
  assert.deepEqual([state.shown, state.visible], [null, false], "the page does not stay over the next view");
  void preview.show("c1", "<p>", "b", () => {});
  await settle();
  await land();
  assert.deepEqual([state.shown, state.bounds, state.visible], ["c1", "b", true]);
});

test("a refused page reports its error and does not block the next call", async () => {
  const { state, land, host } = rustSurface();
  const preview = orderedPreview(host);
  const refused = assert.rejects(preview.show("c1", "<p>", "a", () => {}), /too large/);
  const next = preview.place("b", true, "c1");
  await settle();
  await land(new Error("too large"));
  await refused;
  await next;
  assert.deepEqual(state.calls.at(-1), ["place", "c1", "b", true]);
});
