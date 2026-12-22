// KAI-127 lane 2: the pure parts of Settings › General (Focus Queue's generalTab in
// QueueSettingsView.swift): the About Kairos rows, the keyboard shortcut rows, and the paths the
// Diagnostics card shows. No DOM and no React, so node tests drive it.
import type { DaemonStatus } from "../bridge.js";
import { appCommands, type AppActions } from "../commands/app-commands.js";
import { formatShortcut, type Platform } from "../commands/keyboard.js";

/** apps/desktop/package.json and src-tauri/tauri.conf.json; a test keeps the three equal. */
export const KAIROS_SOURCE_VERSION = "0.0.0";

/**
 * The release version package-mac stamps into this build (the Git tags' version and the commit, passed to the
 * renderer build as VITE_KAIROS_APP_VERSION), or null in a build without one: tauri
 * dev, the demo, and node tests. with-ios-toolchain.sh passes it to the iPhone build. Vite replaces import.meta.env; node has none.
 */
export const KAIROS_RELEASE_VERSION: string | null = releaseVersion(
  (import.meta as { env?: { VITE_KAIROS_APP_VERSION?: unknown } }).env?.VITE_KAIROS_APP_VERSION,
);

/** A version package-mac could have stamped (major.minor.patch, then an optional pre-release and commit), or null. */
export function releaseVersion(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const version = value.trim();
  return /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.test(version) ? version : null;
}

/** The version About shows: the release's, or the source version marked as a development build. */
export function appVersionLabel(release: string | null = KAIROS_RELEASE_VERSION): string {
  return release ?? `${KAIROS_SOURCE_VERSION}, development build`;
}

/** kairosd's support folder on macOS (services/kairosd/src/paths.ts defaultSupport). */
export const SUPPORT_DIR = "~/Library/Application Support/Kairos";
/** kairosd's settings (core-agents/settings.ts SETTINGS_FILE). */
export const SETTINGS_FILE_PATH = `${SUPPORT_DIR}/settings.json`;
/** kairosd's log (paths.ts layoutFor log). */
export const KAIROSD_LOG_PATH = `${SUPPORT_DIR}/logs/kairosd.log`;

export type InfoRow = { label: string; value: string };

const DAEMON_STATE_LABELS: Readonly<Record<DaemonStatus["state"], string>> = {
  absent: "Not running",
  starting: "Starting",
  recovering: "Recovering",
  ready: "Running",
  failed: "Failed",
};

const STARTED_BY_LABELS: Readonly<Record<string, string>> = {
  "already-running": "already running when Kairos opened",
  "kairos-services": "started by Kairos",
  launchd: "started by launchd",
};

const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : null;

/**
 * About Kairos: the app version, then what kairosd reports about itself (the KSP hello body, which
 * has its protocol, epoch, and state but no version or commit).
 */
export function aboutRows(status: DaemonStatus | null, appVersion: string = appVersionLabel()): InfoRow[] {
  const rows: InfoRow[] = [{ label: "Kairos", value: appVersion }];
  if (status === null) return [...rows, { label: "kairosd", value: "Checking…" }];
  const state = DAEMON_STATE_LABELS[status.state] ?? status.state;
  const startedBy = status.startedBy !== undefined && status.startedBy !== null ? STARTED_BY_LABELS[status.startedBy] ?? null : null;
  rows.push({ label: "kairosd", value: startedBy === null ? state : `${state}, ${startedBy}` });
  if (status.state !== "ready" && status.remediation !== null && status.remediation !== "") rows.push({ label: "Problem", value: status.remediation });
  const hello = status.hello ?? null;
  if (hello !== null && typeof hello === "object") {
    const protocol = hello["protocol"] as { major?: unknown; minor?: unknown } | undefined;
    const major = text(protocol?.major);
    const minor = text(protocol?.minor);
    if (major !== null) rows.push({ label: "Protocol", value: `KSP ${major}${minor === null ? "" : `.${minor}`}` });
    const epoch = text(hello["daemon_epoch"]);
    if (epoch !== null) rows.push({ label: "Coordinator epoch", value: epoch });
    const capabilities = Array.isArray(hello["capabilities"]) ? hello["capabilities"].filter((c): c is string => typeof c === "string") : [];
    if (capabilities.length > 0) rows.push({ label: "Capabilities", value: capabilities.join(", ") });
  }
  return rows;
}

export type ShortcutRow = { id: string; title: string; keys: string; detail: string };
export type ShortcutGroup = { title: string; rows: ShortcutRow[] };

/** What each reserved shortcut does (commands/README.md's table), as Focus Queue's hotkey rows explain theirs. */
const SHORTCUT_DETAILS: Readonly<Record<string, string>> = {
  "palette.toggle": "Opens or closes the command palette, which lists every command, open panel, agent, and task.",
  "mode.supervise": "Switches to the Supervise layout: the agents' terminals, a page at a time.",
  "mode.review": "Switches to the Review layout.",
  "mode.prototype": "Switches to the Prototype layout.",
  "task.new": "Opens New Task for the selected project.",
  "rail.toggle": "Shows or hides the queue rail.",
  "panel.close": "Closes the active panel. Its agent keeps running. Does nothing while a terminal that holds input has focus.",
  "process.open": "Opens the selected project's Process view, full screen.",
  "settings.open": "Opens Settings over the workbench. Escape returns to it.",
};

/** Keys that belong to the focused panel, not the registry (commands/README.md "Component-local keys"). */
const LOCAL_KEYS: readonly { id: string; title: string; mac: string; other: string | null; detail: string }[] = [
  { id: "editor.save", title: "Save file", mac: "⌘S", other: "Ctrl+S", detail: "In a focused editor." },
  { id: "form.submit", title: "Submit", mac: "⌘↩", other: "Ctrl+Enter", detail: "Creates the task in New Task, and saves a task card's summary while you edit it." },
  { id: "status.wrong", title: "Status wrong?", mac: "⇧⌘S", other: null, detail: "In a focused agent pane: marks the status it shows as wrong." },
  { id: "terminal.copy", title: "Copy, select all", mac: "⌘C, ⌘A", other: null, detail: "In a focused terminal. Hold Option to select inside apps that use the mouse." },
  { id: "close", title: "Close", mac: "Esc", other: "Esc", detail: "Closes the open sheet, menu, palette, or this page." },
];

const NO_ACTIONS: AppActions = {
  togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {},
  openCompactQueue() {}, openProcess() {},
};

/** The registry's commands that have a shortcut, grouped by their palette group in registry order, then the panels' own keys. */
export function shortcutGroups(platform: Platform): ShortcutGroup[] {
  const groups = new Map<string, ShortcutRow[]>();
  for (const spec of appCommands(NO_ACTIONS)) {
    if (spec.shortcut === undefined) continue;
    const title = spec.group ?? "General";
    const rows = groups.get(title) ?? [];
    rows.push({ id: spec.id, title: spec.title, keys: formatShortcut(spec.shortcut, platform), detail: SHORTCUT_DETAILS[spec.id] ?? "" });
    groups.set(title, rows);
  }
  return [
    ...[...groups].map(([title, rows]) => ({ title, rows })),
    { title: "In a focused panel", rows: LOCAL_KEYS.flatMap((k) => {
      const keys = platform === "mac" ? k.mac : k.other;
      return keys === null ? [] : [{ id: k.id, title: k.title, keys, detail: k.detail }];
    }) },
  ];
}
