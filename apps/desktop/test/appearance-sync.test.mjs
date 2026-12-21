// KAI-161: Desktop <-> Mobile automatic Appearance sync and "Separate theme on this device".
import assert from "node:assert/strict";
import { test } from "node:test";
import { AppearanceStore } from "../dist/renderer/theme/appearance-prefs.js";
import { BackgroundStore } from "../dist/renderer/theme/background-theme.js";
import { HighlightStore } from "../dist/renderer/theme/highlight-color.js";
import { DensityStore } from "../dist/renderer/queue/density-prefs.js";
import { ViewPrefsStore } from "../dist/renderer/shell/view-prefs.js";
import { DEFAULT_APPEARANCE, normalizeAppearance } from "../dist/renderer/terminal-appearance.js";
import {
  AppearanceSyncController,
  SeparateThemeStore,
  migrateLegacyMobileTheme,
  readAppearanceSnapshot,
} from "../dist/renderer/theme/appearance-sync.js";

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    raw: map,
  };
}

function fakeStores(storage) {
  let terminal = normalizeAppearance(DEFAULT_APPEARANCE);
  const termListeners = new Set();
  const background = new BackgroundStore(storage, null, null);
  return {
    appearance: new AppearanceStore(storage, null),
    background,
    highlight: new HighlightStore(storage, null, null, () => background.current),
    density: new DensityStore(storage),
    view: new ViewPrefsStore(storage),
    terminal: {
      read: () => terminal,
      write: (next) => {
        terminal = normalizeAppearance(next);
        for (const l of [...termListeners]) l(terminal);
        return terminal;
      },
      subscribe: (l) => {
        termListeners.add(l);
        return { dispose: () => { termListeners.delete(l); } };
      },
    },
  };
}

function fakeDaemon(initialSettings = {}) {
  const settings = {
    "appearance.theme": "system",
    "appearance.accent": "vibrant",
    "appearance.opaque": false,
    "appearance.background": null,
    "appearance.highlight": null,
    "appearance.terminal": null,
    "appearance.view_style": "custom",
    "appearance.task_layout": "maximal",
    "appearance.task_view": "maximal",
    "appearance.supervise_panes": "maximal",
    "appearance.task_notices": true,
    "appearance.capacity_panel": false,
    ...initialSettings,
  };
  const listeners = new Set();
  const updates = [];
  const bridge = {
    ksp: {
      call: async (type, body) => {
        if (type === "settings.get") return { settings: structuredClone(settings), malformed: false };
        if (type === "settings.update") {
          updates.push(structuredClone(body.changes));
          for (const [k, v] of Object.entries(body.changes)) {
            if (v === null) settings[k] = null;
            else settings[k] = structuredClone(v);
          }
          const view = { settings: structuredClone(settings), malformed: false };
          for (const l of [...listeners]) l({ kind: "event", load_id: "l1", event: { type: "settings.changed", body: view } });
          return view;
        }
        throw new Error(`unexpected ${type}`);
      },
      onEvent: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    },
  };
  return { bridge, settings, updates };
}

test("mobile automatically syncs desktop appearance on connect and on live settings.changed events", async () => {
  const daemon = fakeDaemon({
    "appearance.theme": "dark",
    "appearance.accent": "pastel",
    "appearance.opaque": true,
    "appearance.background": { preset: "midnight", custom: { dark: null, light: null } },
    "appearance.highlight": { preset: "purple", custom: null },
    "appearance.terminal": { ...DEFAULT_APPEARANCE, theme: "dracula", fontFamily: '"JetBrains Mono", Menlo, monospace', fontSize: 15 },
    "appearance.task_layout": "minimal",
  });
  const desktopStorage = memoryStorage({ "kairos.appearance.syncedOnce": "1" });
  const mobileStorage = memoryStorage();
  const desktopStores = fakeStores(desktopStorage);
  const mobileStores = fakeStores(mobileStorage);
  const separate = new SeparateThemeStore(mobileStorage);

  const desktop = new AppearanceSyncController({ bridge: daemon.bridge, role: "desktop", stores: desktopStores, storage: desktopStorage, debounceMs: 0 });
  const mobile = new AppearanceSyncController({ bridge: daemon.bridge, role: "mobile", stores: mobileStores, storage: mobileStorage, separateStore: separate, debounceMs: 0 });
  await desktop.start();
  await mobile.start();

  // Phone immediately matches Mac's theme, colors, background, highlight, terminal font/theme, and task layout.
  const snap = readAppearanceSnapshot(mobileStores);
  assert.equal(snap.theme, "dark");
  assert.equal(snap.accent, "pastel");
  assert.equal(snap.opaque, true);
  assert.equal(snap.background.preset, "midnight");
  assert.equal(snap.highlight.preset, "purple");
  assert.equal(snap.terminal.theme, "dracula");
  assert.equal(snap.terminal.fontFamily, '"JetBrains Mono", Menlo, monospace');
  assert.equal(snap.taskLayout, "minimal");

  // Changing theme & highlight on desktop updates the phone live without echoing a write back.
  const updatesBefore = daemon.updates.length;
  desktopStores.appearance.update({ theme: "light", accent: "monochrome" });
  desktopStores.highlight.update({ preset: "orange" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mobileStores.appearance.current.theme, "light");
  assert.equal(mobileStores.appearance.current.accent, "monochrome");
  assert.equal(mobileStores.highlight.current.preset, "orange");
  // No feedback loop: only desktop's writes went to kairosd.
  assert.equal(daemon.updates.length, updatesBefore + 2);

  // Changing appearance on a synced operate phone updates desktop live too.
  mobileStores.background.update({ preset: "slate" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(desktopStores.background.current.preset, "slate");

  desktop.dispose();
  mobile.dispose();
});

test("ticking Separate theme on this device makes phone appearance asynchronous and restores it when re-ticked", async () => {
  const daemon = fakeDaemon({
    "appearance.theme": "dark",
    "appearance.highlight": { preset: "blue", custom: null },
  });
  const desktopStorage = memoryStorage({ "kairos.appearance.syncedOnce": "1" });
  const mobileStorage = memoryStorage();
  const desktopStores = fakeStores(desktopStorage);
  const mobileStores = fakeStores(mobileStorage);
  const separate = new SeparateThemeStore(mobileStorage);

  const desktop = new AppearanceSyncController({ bridge: daemon.bridge, role: "desktop", stores: desktopStores, storage: desktopStorage, debounceMs: 0 });
  const mobile = new AppearanceSyncController({ bridge: daemon.bridge, role: "mobile", stores: mobileStores, storage: mobileStorage, separateStore: separate, debounceMs: 0 });
  await desktop.start();
  await mobile.start();
  assert.equal(mobileStores.appearance.current.theme, "dark");

  // Tick "Separate theme on this device": changes on phone stay local and NEVER write to kairosd.
  separate.set(true);
  const updatesBefore = daemon.updates.length;
  mobileStores.appearance.update({ theme: "light", accent: "muted" });
  mobileStores.highlight.update({ preset: "pink" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(daemon.updates.length, updatesBefore, "separate phone edits never touch Mac settings");
  assert.equal(desktopStores.appearance.current.theme, "dark");
  assert.equal(desktopStores.highlight.current.preset, "blue");

  // Changes on desktop do NOT overwrite the separate phone theme.
  desktopStores.appearance.update({ theme: "dark", accent: "pastel" });
  desktopStores.highlight.update({ preset: "green" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mobileStores.appearance.current.theme, "light");
  assert.equal(mobileStores.appearance.current.accent, "muted");
  assert.equal(mobileStores.highlight.current.preset, "pink");

  // Untick "Separate theme on this device": phone immediately snaps back to matching the Mac!
  separate.set(false);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(mobileStores.appearance.current.theme, "dark");
  assert.equal(mobileStores.appearance.current.accent, "pastel");
  assert.equal(mobileStores.highlight.current.preset, "green");

  // Re-tick "Separate theme on this device": phone remembers its saved separate theme!
  separate.set(true);
  assert.equal(mobileStores.appearance.current.theme, "light");
  assert.equal(mobileStores.appearance.current.accent, "muted");
  assert.equal(mobileStores.highlight.current.preset, "pink");

  desktop.dispose();
  mobile.dispose();
});

test("desktop first-boot migration seeds kairosd instead of wiping existing local Mac appearance", async () => {
  const daemon = fakeDaemon(); // all defaults
  const desktopStorage = memoryStorage({
    "kairos.appearance": "dark",
    "kairos.appearance.highlight": JSON.stringify({ preset: "teal", custom: null }),
  });
  const desktopStores = fakeStores(desktopStorage);
  const desktop = new AppearanceSyncController({ bridge: daemon.bridge, role: "desktop", stores: desktopStores, storage: desktopStorage, debounceMs: 0 });
  await desktop.start();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(desktopStores.appearance.current.theme, "dark");
  assert.equal(desktopStores.highlight.current.preset, "teal");
  assert.equal(daemon.settings["appearance.theme"], "dark");
  assert.deepEqual(daemon.settings["appearance.highlight"], { preset: "teal", custom: null });
  desktop.dispose();
});

test("read-only (observe) phone syncs from desktop without writing back, and legacy kairos.theme migrates once", async () => {
  const store = memoryStorage({ "kairos.theme": "light" });
  migrateLegacyMobileTheme(store);
  assert.equal(store.getItem("kairos.appearance"), "light");

  const daemon = fakeDaemon({ "appearance.theme": "dark" });
  const mobileStores = fakeStores(store);
  const mobile = new AppearanceSyncController({ bridge: daemon.bridge, role: "mobile", stores: mobileStores, storage: store, canWrite: () => false, debounceMs: 0 });
  await mobile.start();
  assert.equal(mobileStores.appearance.current.theme, "dark");
  mobileStores.appearance.update({ theme: "light" });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(daemon.updates.length, 0, "observe phone never calls settings.update");
  mobile.dispose();
});
