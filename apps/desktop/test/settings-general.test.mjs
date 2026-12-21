// KAI-127 lane 2: Settings › General. The About rows from kairosd's hello, the shortcut rows from
// the command registry, the paths Diagnostics shows, and the tab's render in Focus Queue's order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KAIROSD_LOG_PATH, KAIROS_RELEASE_VERSION, KAIROS_SOURCE_VERSION, SETTINGS_FILE_PATH, aboutRows, appVersionLabel, releaseVersion, shortcutGroups } from "../dist/renderer/settings/general-model.js";
import { RESERVED_SHORTCUTS } from "../dist/renderer/commands/keyboard.js";
import { GeneralTab } from "../dist/renderer/settings/sections/GeneralTab.js";
import { ListModel } from "../dist/renderer/load.js";
import { viewPrefs } from "../dist/renderer/shell/view-prefs.js";

const json = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

test("the source version matches the app's package and bundle", () => {
  assert.equal(KAIROS_SOURCE_VERSION, json("../package.json").version);
  assert.equal(KAIROS_SOURCE_VERSION, json("../src-tauri/tauri.conf.json").version);
});

test("About shows the release version package-mac stamps, and marks any other build", () => {
  assert.equal(KAIROS_RELEASE_VERSION, null, "node tests run outside a package-mac build");
  assert.equal(releaseVersion("0.0.40"), "0.0.40");
  assert.equal(releaseVersion(" 1.2.3-rc.1 "), "1.2.3-rc.1");
  assert.equal(releaseVersion("0.1.0-dev.323+0123456789ab"), "0.1.0-dev.323+0123456789ab");
  for (const value of [undefined, null, 40, "", "  ", "latest", "1.2", "0.0.40; rm", "1.2.3+a+b"]) assert.equal(releaseVersion(value), null, String(value));
  assert.equal(appVersionLabel("0.0.40"), "0.0.40");
  assert.equal(appVersionLabel(null), `${KAIROS_SOURCE_VERSION}, development build`);
  assert.deepEqual(aboutRows(null)[0], { label: "Kairos", value: `${KAIROS_SOURCE_VERSION}, development build` });
});

test("About rows: the app version, then what kairosd's hello reports", () => {
  assert.deepEqual(aboutRows(null, "1.2.3"), [{ label: "Kairos", value: "1.2.3" }, { label: "kairosd", value: "Checking…" }]);
  const ready = aboutRows({
    state: "ready", remediation: null, startedBy: "launchd",
    hello: { protocol: { major: 1, minor: 4 }, daemon_epoch: 17, daemon_state: "ready", capabilities: ["subscribe", "pty"] },
  }, "0.0.0");
  assert.deepEqual(ready, [
    { label: "Kairos", value: "0.0.0" },
    { label: "kairosd", value: "Running, started by launchd" },
    { label: "Protocol", value: "KSP 1.4" },
    { label: "Coordinator epoch", value: "17" },
    { label: "Capabilities", value: "subscribe, pty" },
  ]);
  const failed = aboutRows({ state: "failed", remediation: "kairosd is not running." });
  assert.deepEqual(failed.slice(1), [{ label: "kairosd", value: "Failed" }, { label: "Problem", value: "kairosd is not running." }]);
  // A hello with odd fields shows only what parses.
  const odd = aboutRows({ state: "ready", remediation: null, hello: { protocol: "x", daemon_epoch: { n: 1 }, capabilities: "all" } });
  assert.deepEqual(odd.map((r) => r.label), ["Kairos", "kairosd"]);
});

test("every reserved shortcut is listed once, grouped, with a detail line", () => {
  const groups = shortcutGroups("mac");
  const registry = groups.slice(0, -1).flatMap((g) => g.rows);
  assert.deepEqual(registry.map((r) => r.id).sort(), Object.keys(RESERVED_SHORTCUTS).sort());
  for (const row of registry) assert.notEqual(row.detail, "", row.id);
  assert.deepEqual(groups.map((g) => g.title), ["General", "Layout", "Task", "View", "In a focused panel"]);
  const keys = Object.fromEntries(registry.map((r) => [r.id, r.keys]));
  assert.equal(keys["palette.toggle"], "⌘K");
  assert.equal(keys["task.new"], "⇧⌘N");
  assert.equal(keys["process.open"], "⇧⌘D");
  // Elsewhere the primary modifier is Ctrl, and Mac-only panel keys drop out.
  const other = shortcutGroups("other");
  assert.equal(other[0].rows[0].keys, "Ctrl+K");
  assert.ok(!other.at(-1).rows.some((r) => r.id === "terminal.copy" || r.id === "status.wrong"));
});

test("Diagnostics points at kairosd's settings.json and log", () => {
  assert.equal(SETTINGS_FILE_PATH, "~/Library/Application Support/Kairos/settings.json");
  assert.equal(KAIROSD_LOG_PATH, "~/Library/Application Support/Kairos/logs/kairosd.log");
});

function fakeCtx(overrides = {}) {
  const bridge = { daemon: { status: () => new Promise(() => {}) }, ksp: { call: () => new Promise(() => {}) } };
  const model = new ListModel(bridge);
  return {
    bridge, model,
    intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {}, openDevelopment() {} },
    settings: null, malformed: false, disabled: true,
    change() {}, openAnalytics() {}, close() {},
    ...overrides,
  };
}

test("the tab renders Focus Queue's General cards in its order, mapped to Kairos", () => {
  const html = renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx() }));
  const order = ["Updates", "About Kairos", "Projects", "Keyboard shortcuts", "Supervise", "Notifications", "Reports", "Tools", "Diagnostics"];
  let at = -1;
  for (const title of order) {
    const next = html.indexOf(`aria-label="${title}"`) >= 0 ? html.indexOf(`aria-label="${title}"`) : html.indexOf(`>${title}<`);
    assert.ok(next > at, `${title} follows the previous card`);
    at = next;
  }
  for (const text of ["Token analytics", "Copy path", "settings.json", "kairosd.log", "Open setup wizard", "Browse sessions", "Agent panes per page", process.platform === "darwin" ? "⌘K" : "Ctrl+K", "global hotkeys", "Send device notifications"]) {
    assert.ok(html.includes(text), text);
  }
  // KAI-231 moved Capacity and scheduling to Appearance.
  for (const gone of ["Capacity and scheduling", "Markdown files", "Bulletin board", "Weekly data cleanup", "Connector diagnostics", "Program Log window", "Terminal app"]) {
    assert.ok(!html.includes(gone), gone);
  }
  // The panes picker reads the View menu's store.
  assert.match(html, new RegExp(`aria-checked="true" class="on" title="${viewPrefs.current.panesPerPage} agent pane`));
});

test("with no projects, Projects says how to start", () => {
  const html = renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx() }));
  assert.ok(html.includes("Add a project to organize tasks by repository."));
});

test("Projects shows the queue's project with its task IDs and the open buttons", () => {
  const ctx = fakeCtx();
  ctx.model.patch({
    projects: [{ project_id: "p1", name: "Kairos", task_prefix: "KAI" }, { project_id: "p2", name: "Other", task_prefix: null }],
    selectedProjectId: "p1",
  });
  const html = renderToStaticMarkup(createElement(GeneralTab, { ctx }));
  assert.ok(html.includes('aria-label="Project: Kairos"'));
  assert.ok(html.includes("Task IDs: KAI-###"));
  assert.ok(html.includes("Active in the queue"));
  assert.ok(html.includes("Project folder: loading…"));
  for (const button of [">Files<", ">Plan<", ">Data<", ">Repository<", ">Process view<", ">Add project<"]) assert.ok(html.includes(button), button);
});

test("KAI-231: Notifications renders Task notices auto-clear controls and preserves custom durations", () => {
  const html = renderToStaticMarkup(createElement(GeneralTab, {
    ctx: fakeCtx({ settings: { "notify.auto_clear.minutes": 90, "notify.auto_clear.enabled": true, "notify.auto_clear.require_viewed": true } }),
  }));
  for (const text of ["Task notices", "Auto-clear task notices", "Clear after", "3 days", "90 min", "Wait until task is viewed"]) {
    assert.ok(html.includes(text), text);
  }
});

test("KAI-317: General offers one daily database backup, off unless the setting is on", () => {
  const toggle = (settings) => /<[^>]*aria-label="Keep a daily backup"[^>]*>/.exec(renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx({ settings }) })))?.[0] ?? "";
  assert.match(toggle({}), /role="switch"/);
  assert.doesNotMatch(toggle({}), /checked=""/);
  assert.match(toggle({ "backups.enabled": true }), /checked=""/);
});
