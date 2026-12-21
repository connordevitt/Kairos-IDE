// KAI-127: Settings as Focus Queue's tabbed Settings page (ECCFocusQueue
// Sources/ECCFocusQueue/QueueSettingsView.swift). This file is the contract the
// settings lanes share: the tab ids, the remembered tab, and the context every
// tab receives. Lane 1 owns it and may add optional members; renaming or
// removing a member is a contract change.
import type { KairosBridge } from "../bridge.js";
import type { CoreSettings } from "../api/core-agents.js";
import type { ListModel } from "../load.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import type { SyncStore } from "../devices-sync/store.js";
import type { UpdatesStore } from "../updates/store.js";
import { remoteHostPlural } from "@kairos/domain/host";

/** Focus Queue's QueueSettingsTab, in its order, plus KAI-193's Devices (M21 section 10) before Harness. */
export const SETTINGS_TABS = ["agents", "appearance", "general", "devices", "harness"] as const;
export type SettingsTabId = (typeof SETTINGS_TABS)[number];

/** Focus Queue opens on General until another tab has been chosen. */
export const DEFAULT_SETTINGS_TAB: SettingsTabId = "general";
/** Per device, like Focus Queue's `settingsTab` user default. */
export const SETTINGS_TAB_KEY = "kairos.settings.tab";

export const SETTINGS_TAB_INFO: Readonly<Record<SettingsTabId, { title: string; help: string }>> = {
  agents: { title: "Agent Configs", help: "Sign-in, permissions, and how the agents you launch behave" },
  appearance: { title: "Appearance", help: "Light or dark, accent colors, and the look of agent terminals" },
  general: { title: "General", help: "Updates, projects, Supervise, shortcuts, notifications, reports, and diagnostics" },
  devices: { title: "Devices", help: `Your ${remoteHostPlural()} and phones: which projects each one holds, and whether it is in sync` },
  harness: { title: "Harness Configs", help: "Default and core agents, project contracts, and Kairos's built-in prompts" },
};

export const isSettingsTab = (value: unknown): value is SettingsTabId =>
  typeof value === "string" && (SETTINGS_TABS as readonly string[]).includes(value);

type ReadStorage = { getItem(key: string): string | null };
type WriteStorage = { setItem(key: string, value: string): void };

/** The tab Settings reopens on: the last one chosen on this device. */
export function readSettingsTab(storage: ReadStorage | null): SettingsTabId {
  try {
    const value = storage?.getItem(SETTINGS_TAB_KEY) ?? null;
    return isSettingsTab(value) ? value : DEFAULT_SETTINGS_TAB;
  } catch {
    return DEFAULT_SETTINGS_TAB;
  }
}

export function saveSettingsTab(storage: WriteStorage | null, tab: SettingsTabId): void {
  try { storage?.setItem(SETTINGS_TAB_KEY, tab); } catch { /* A preference only: the tab resets next time. */ }
}

/**
 * What every tab receives. The page loads kairosd's settings once (`settings.get`) and every
 * tab writes through `change`, which saves at once through `settings.update`, so kairosd reads
 * the new value on the next prompt or launch with no restart.
 */
export interface SettingsContext {
  bridge: KairosBridge;
  /** The queue's list model: projects, tasks, and the selected project. */
  model: ListModel;
  /** The rail's only way into the workbench (open a document, a mode, the Process view). */
  intents: WorkbenchIntents;
  /** kairosd's settings.json view; null until it loads. */
  settings: CoreSettings | null;
  /** settings.json exists but does not parse: kairosd refuses writes until it is fixed. */
  malformed: boolean;
  /** True while settings load, or when settings.json is malformed. */
  disabled: boolean;
  /** Saves a patch through settings.update; the page shows "Saving…", "Saved", or the error. */
  change(changes: Partial<CoreSettings>): void;
  /** Opens Token analytics in place of the tabs (Settings › General › Diagnostics). */
  openAnalytics(): void;
  /** Leaves Settings for the workbench. */
  close(): void;
  /** KAI-193: the app's sync store, shared with the title-bar pill. Devices makes its own when absent. */
  sync?: SyncStore;
  /** KAI-195: what this Mac owes a drain, shared with the title-bar pill. Updates makes its own when absent. */
  updates?: UpdatesStore;
  /** KAI-193: opens M12's Remote access (phone pairing) from Settings › Devices. */
  openRemote?(): void;
  /**
   * KAI-306: the other computer whose settings these are, by name; absent for this one. `settings` and
   * `change` are then that computer's, and what only its own app or files hold is named, not shown.
   */
  otherDevice?: string;
  /** KAI-161: true when rendered inside the phone Settings screen. */
  mobile?: boolean;
  /** KAI-161: false when a paired phone lacks Operate access (daemon writes are read-only). */
  canWrite?: boolean;
  /** KAI-161: why Mac settings are read-only on this phone, if they are. */
  readOnlyReason?: string | null;
}

/**
 * The tab an arrow key moves to in the tab bar (WAI-ARIA tabs): Left and Right step and wrap,
 * Home and End jump to the ends. Null for any other key, so the bar leaves it alone.
 */
export function adjacentSettingsTab(current: SettingsTabId, key: string): SettingsTabId | null {
  const index = SETTINGS_TABS.indexOf(current);
  const last = SETTINGS_TABS.length - 1;
  switch (key) {
    case "ArrowRight": return SETTINGS_TABS[index === last ? 0 : index + 1]!;
    case "ArrowLeft": return SETTINGS_TABS[index === 0 ? last : index - 1]!;
    case "Home": return SETTINGS_TABS[0];
    case "End": return SETTINGS_TABS[last]!;
    default: return null;
  }
}
