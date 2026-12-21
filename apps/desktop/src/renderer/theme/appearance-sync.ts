// KAI-161: Desktop <-> Mobile Appearance sync.
// Syncs Settings > Appearance (theme, accent colors, opaque backgrounds, background preset/custom
// colors/glass opacity, highlight color, terminal theme/colors/font/size/lineHeight/cursor, task
// appearance, and capacity panel) through kairosd's settings.json (settings.get, settings.update,
// and live settings.changed push events).
//
// On mobile (iPhone / Android / ?layout=mobile), appearance follows the Mac automatically unless
// the per-device checkbox "Separate theme on this device" is ticked. While ticked, edits stay
// local to this device and incoming Mac appearance changes are ignored (asynchronous); unticking
// saves the phone's own theme snapshot for later and immediately re-syncs with the Mac.
import { useSyncExternalStore } from "react";
import { loadCoreSettings, saveCoreSettings, type CoreSettings } from "../api/core-agents.js";
import type { KairosBridge } from "../bridge.js";
import { DEFAULT_DENSITY_PREFS, densityPrefs, parseMode, type CardMode, type DensityStore } from "../queue/density-prefs.js";
import { DEFAULT_VIEW_PREFS, viewPrefs, type ViewPrefsStore, type ViewStyle } from "../shell/view-prefs.js";
import {
  DEFAULT_APPEARANCE as DEFAULT_TERMINAL_APPEARANCE,
  normalizeAppearance as normalizeTerminalAppearance,
  onAppearanceChange,
  readAppearance as readTerminalAppearance,
  writeAppearance as writeTerminalAppearance,
  type TerminalAppearance,
} from "../terminal-appearance.js";
import {
  DEFAULT_APPEARANCE_PREFS,
  appearancePrefs,
  parseAccent,
  parseTheme,
  THEME_KEY as DESKTOP_THEME_KEY,
  type AccentStyle,
  type AppearanceStore,
  type ThemeChoice,
} from "./appearance-prefs.js";
import {
  DEFAULT_BACKGROUND,
  backgroundPrefs,
  glassOpacityOf,
  parseBackground,
  sameBackground,
  type BackgroundChoice,
  type BackgroundStore,
} from "./background-theme.js";
import {
  DEFAULT_HIGHLIGHT,
  highlightPrefs,
  parseHighlight,
  sameHighlight,
  type HighlightChoice,
  type HighlightStore,
} from "./highlight-color.js";

export const SEPARATE_THEME_KEY = "kairos.mobile.separateTheme";
export const SEPARATE_THEME_SNAPSHOT_KEY = "kairos.mobile.separateTheme.snapshot";
export const APPEARANCE_SYNCED_ONCE_KEY = "kairos.appearance.syncedOnce";
const LEGACY_MOBILE_THEME_KEY = "kairos.theme";

export interface AppearanceSnapshot {
  theme: ThemeChoice;
  accent: AccentStyle;
  opaque: boolean;
  background: BackgroundChoice;
  highlight: HighlightChoice;
  terminal: TerminalAppearance;
  viewStyle: ViewStyle;
  taskLayout: CardMode;
  taskView: CardMode;
  supervisePanes: CardMode;
  taskNotices: boolean;
  capacityPanel: boolean;
}

export const DEFAULT_APPEARANCE_SNAPSHOT: AppearanceSnapshot = {
  theme: DEFAULT_APPEARANCE_PREFS.theme,
  accent: DEFAULT_APPEARANCE_PREFS.accent,
  opaque: DEFAULT_APPEARANCE_PREFS.opaque,
  background: DEFAULT_BACKGROUND,
  highlight: DEFAULT_HIGHLIGHT,
  terminal: DEFAULT_TERMINAL_APPEARANCE,
  viewStyle: DEFAULT_VIEW_PREFS.viewStyle,
  taskLayout: DEFAULT_DENSITY_PREFS.layout,
  taskView: DEFAULT_DENSITY_PREFS.view,
  supervisePanes: DEFAULT_VIEW_PREFS.supervisePanes,
  taskNotices: DEFAULT_VIEW_PREFS.taskNotices,
  capacityPanel: DEFAULT_VIEW_PREFS.capacityPanel,
};

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export interface TerminalAppearancePort {
  read(): TerminalAppearance;
  write(next: TerminalAppearance): TerminalAppearance;
  subscribe(listener: (next: TerminalAppearance) => void): { dispose(): void };
}

export interface AppearanceStores {
  appearance: Pick<AppearanceStore, "current" | "subscribe" | "update">;
  background: Pick<BackgroundStore, "current" | "subscribe" | "update">;
  highlight: Pick<HighlightStore, "current" | "subscribe" | "update">;
  density: Pick<DensityStore, "current" | "subscribe" | "update">;
  view: Pick<ViewPrefsStore, "current" | "subscribe" | "update">;
  terminal: TerminalAppearancePort;
}

const defaultTerminalPort: TerminalAppearancePort = {
  read: readTerminalAppearance,
  write: (next) => writeTerminalAppearance(next),
  subscribe: onAppearanceChange,
};

export function defaultAppearanceStores(): AppearanceStores {
  return {
    appearance: appearancePrefs,
    background: backgroundPrefs,
    highlight: highlightPrefs,
    density: densityPrefs,
    view: viewPrefs,
    terminal: defaultTerminalPort,
  };
}

function browserStorage(): StorageLike | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

/** One-time migration from mobile's pre-KAI-161 `kairos.theme` key to the shared `kairos.appearance` key. */
export function migrateLegacyMobileTheme(storage: StorageLike | null = browserStorage()): void {
  if (storage === null) return;
  try {
    if (storage.getItem(DESKTOP_THEME_KEY) !== null) return;
    const legacy = storage.getItem(LEGACY_MOBILE_THEME_KEY);
    if (legacy === "dark" || legacy === "light") storage.setItem(DESKTOP_THEME_KEY, legacy);
  } catch { /* Best effort; defaults apply. */ }
}

const parseViewStyle = (raw: unknown): ViewStyle => (raw === "minimal" || raw === "maximal" ? raw : "custom");

export function sameTerminalAppearance(a: TerminalAppearance, b: TerminalAppearance): boolean {
  return a.theme === b.theme
    && a.fontFamily === b.fontFamily
    && a.fontSize === b.fontSize
    && a.lineHeight === b.lineHeight
    && a.cursorStyle === b.cursorStyle
    && a.cursorBlink === b.cursorBlink
    && a.clickMovesCursor === b.clickMovesCursor
    && a.colors.background === b.colors.background
    && a.colors.foreground === b.colors.foreground
    && a.colors.cursor === b.colors.cursor
    && a.colors.selection === b.colors.selection;
}

export function sameAppearanceSnapshot(a: AppearanceSnapshot, b: AppearanceSnapshot): boolean {
  return a.theme === b.theme
    && a.accent === b.accent
    && a.opaque === b.opaque
    && sameBackground(a.background, b.background)
    && sameHighlight(a.highlight, b.highlight)
    && sameTerminalAppearance(a.terminal, b.terminal)
    && a.viewStyle === b.viewStyle
    && a.taskLayout === b.taskLayout
    && a.taskView === b.taskView
    && a.supervisePanes === b.supervisePanes
    && a.taskNotices === b.taskNotices
    && a.capacityPanel === b.capacityPanel;
}

export function readAppearanceSnapshot(stores: AppearanceStores = defaultAppearanceStores()): AppearanceSnapshot {
  const a = stores.appearance.current;
  const d = stores.density.current;
  const v = stores.view.current;
  return {
    theme: a.theme,
    accent: a.accent,
    opaque: a.opaque,
    background: stores.background.current,
    highlight: stores.highlight.current,
    terminal: stores.terminal.read(),
    viewStyle: v.viewStyle,
    taskLayout: d.layout,
    taskView: d.view,
    supervisePanes: v.supervisePanes,
    taskNotices: v.taskNotices,
    capacityPanel: v.capacityPanel,
  };
}

export function applyAppearanceSnapshot(snapshot: AppearanceSnapshot, stores: AppearanceStores = defaultAppearanceStores()): void {
  stores.appearance.update({ theme: snapshot.theme, accent: snapshot.accent, opaque: snapshot.opaque });
  stores.background.update({
    preset: snapshot.background.preset,
    custom: { dark: snapshot.background.custom.dark, light: snapshot.background.custom.light },
    glassOpacity: glassOpacityOf(snapshot.background),
  });
  stores.highlight.update({
    preset: snapshot.highlight.preset,
    ...(snapshot.highlight.custom !== null ? { custom: snapshot.highlight.custom } : {}),
  });
  if (snapshot.highlight.preset !== "custom" && snapshot.highlight.custom === null && stores.highlight.current.custom !== null) {
    // Clearing custom when reset to Blue.
    stores.highlight.update({ preset: snapshot.highlight.preset });
  }
  stores.terminal.write(snapshot.terminal);
  stores.density.update({ layout: snapshot.taskLayout, view: snapshot.taskView });
  stores.view.update({
    viewStyle: snapshot.viewStyle,
    supervisePanes: snapshot.supervisePanes,
    taskNotices: snapshot.taskNotices,
    capacityPanel: snapshot.capacityPanel,
  });
}

export function snapshotFromSettings(settings: Partial<CoreSettings> | null | undefined): AppearanceSnapshot {
  if (settings == null) return DEFAULT_APPEARANCE_SNAPSHOT;
  return {
    theme: parseTheme(settings["appearance.theme"]),
    accent: parseAccent(settings["appearance.accent"]),
    opaque: settings["appearance.opaque"] === true,
    background: settings["appearance.background"] == null ? DEFAULT_BACKGROUND : parseBackground(JSON.stringify(settings["appearance.background"])),
    highlight: settings["appearance.highlight"] == null ? DEFAULT_HIGHLIGHT : parseHighlight(JSON.stringify(settings["appearance.highlight"])),
    terminal: settings["appearance.terminal"] == null ? DEFAULT_TERMINAL_APPEARANCE : normalizeTerminalAppearance(settings["appearance.terminal"]),
    viewStyle: parseViewStyle(settings["appearance.view_style"]),
    taskLayout: parseMode(settings["appearance.task_layout"]),
    taskView: parseMode(settings["appearance.task_view"]),
    supervisePanes: parseMode(settings["appearance.supervise_panes"]),
    taskNotices: settings["appearance.task_notices"] !== false,
    capacityPanel: settings["appearance.capacity_panel"] === true,
  };
}

const isDefaultBackground = (c: BackgroundChoice) => sameBackground(c, DEFAULT_BACKGROUND);
const isDefaultHighlight = (c: HighlightChoice) => sameHighlight(c, DEFAULT_HIGHLIGHT);
const isDefaultTerminal = (t: TerminalAppearance) => sameTerminalAppearance(t, DEFAULT_TERMINAL_APPEARANCE);

/** True when kairosd reported at least one appearance.* key (false for older kairosd builds). */
export function supportsSyncedAppearance(settings: Partial<CoreSettings> | null | undefined): boolean {
  if (settings == null) return false;
  return Object.keys(settings).some((key) => key.startsWith("appearance."));
}

/** Converts a snapshot into a settings.update patch; when `previous` is given, only changed keys are emitted. */
export function snapshotToSettingsPatch(next: AppearanceSnapshot, previous?: AppearanceSnapshot | null): Partial<CoreSettings> {
  const patch: Partial<CoreSettings> = {};
  if (previous == null || next.theme !== previous.theme) patch["appearance.theme"] = next.theme;
  if (previous == null || next.accent !== previous.accent) patch["appearance.accent"] = next.accent;
  if (previous == null || next.opaque !== previous.opaque) patch["appearance.opaque"] = next.opaque;
  if (previous == null || !sameBackground(next.background, previous.background)) {
    patch["appearance.background"] = isDefaultBackground(next.background) ? null : next.background;
  }
  if (previous == null || !sameHighlight(next.highlight, previous.highlight)) {
    patch["appearance.highlight"] = isDefaultHighlight(next.highlight) ? null : next.highlight;
  }
  if (previous == null || !sameTerminalAppearance(next.terminal, previous.terminal)) {
    patch["appearance.terminal"] = isDefaultTerminal(next.terminal) ? null : next.terminal;
  }
  if (previous == null || next.viewStyle !== previous.viewStyle) patch["appearance.view_style"] = next.viewStyle;
  if (previous == null || next.taskLayout !== previous.taskLayout) patch["appearance.task_layout"] = next.taskLayout;
  if (previous == null || next.taskView !== previous.taskView) patch["appearance.task_view"] = next.taskView;
  if (previous == null || next.supervisePanes !== previous.supervisePanes) patch["appearance.supervise_panes"] = next.supervisePanes;
  if (previous == null || next.taskNotices !== previous.taskNotices) patch["appearance.task_notices"] = next.taskNotices;
  if (previous == null || next.capacityPanel !== previous.capacityPanel) patch["appearance.capacity_panel"] = next.capacityPanel;
  return patch;
}

export function parseSnapshotJson(raw: string | null | undefined): AppearanceSnapshot | null {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return {
      theme: parseTheme(parsed["theme"] as string | undefined),
      accent: parseAccent(parsed["accent"] as string | undefined),
      opaque: parsed["opaque"] === true,
      background: parsed["background"] == null ? DEFAULT_BACKGROUND : parseBackground(JSON.stringify(parsed["background"])),
      highlight: parsed["highlight"] == null ? DEFAULT_HIGHLIGHT : parseHighlight(JSON.stringify(parsed["highlight"])),
      terminal: parsed["terminal"] == null ? DEFAULT_TERMINAL_APPEARANCE : normalizeTerminalAppearance(parsed["terminal"]),
      viewStyle: parseViewStyle(parsed["viewStyle"]),
      taskLayout: parseMode(parsed["taskLayout"] as string | undefined),
      taskView: parseMode(parsed["taskView"] as string | undefined),
      supervisePanes: parseMode(parsed["supervisePanes"] as string | undefined),
      taskNotices: parsed["taskNotices"] !== false,
      capacityPanel: parsed["capacityPanel"] === true,
    };
  } catch {
    return null;
  }
}

/** Per-device mobile flag: when true, this phone's appearance is independent of the Mac's. */
export class SeparateThemeStore {
  #current: boolean;
  readonly #listeners = new Set<() => void>();
  readonly #storage: StorageLike | null;
  constructor(storage: StorageLike | null) {
    this.#storage = storage;
    let raw: string | null = null;
    try { raw = storage?.getItem(SEPARATE_THEME_KEY) ?? null; } catch { raw = null; }
    this.#current = raw === "on";
  }
  get current(): boolean { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  set(separate: boolean): void {
    if (separate === this.#current) return;
    this.#current = separate;
    try {
      if (separate) this.#storage?.setItem(SEPARATE_THEME_KEY, "on");
      else this.#storage?.removeItem(SEPARATE_THEME_KEY);
    } catch { /* Applied for this run only. */ }
    for (const listener of this.#listeners) listener();
  }
  refresh(): void {
    let raw: string | null = null;
    try { raw = this.#storage?.getItem(SEPARATE_THEME_KEY) ?? null; } catch { raw = null; }
    const next = raw === "on";
    if (next === this.#current) return;
    this.#current = next;
    for (const listener of this.#listeners) listener();
  }
}

export const separateThemePrefs = new SeparateThemeStore(browserStorage());

const subscribeSeparate = (listener: () => void) => separateThemePrefs.subscribe(listener);
const currentSeparate = () => separateThemePrefs.current;

export function useSeparateTheme(): boolean {
  return useSyncExternalStore(subscribeSeparate, currentSeparate, currentSeparate);
}

export interface AppearanceSyncOptions {
  bridge: KairosBridge;
  role: "desktop" | "mobile";
  stores?: AppearanceStores;
  storage?: StorageLike | null;
  separateStore?: SeparateThemeStore;
  /** Whether this client may write settings.update to kairosd (desktop: true; mobile: operate access). */
  canWrite?: () => boolean;
  /** Debounce for local -> kairosd writes so sliders/pickers coalesce (default 120 ms). */
  debounceMs?: number;
}

/**
 * Keeps local Appearance stores in step with kairosd's `appearance.*` settings in real time.
 * Loop-free: remote updates apply under `#applyingRemote`, so store observers never echo them back.
 */
export class AppearanceSyncController {
  readonly #bridge: KairosBridge;
  readonly #role: "desktop" | "mobile";
  readonly #stores: AppearanceStores;
  readonly #storage: StorageLike | null;
  readonly #separate: SeparateThemeStore;
  readonly #canWrite: () => boolean;
  readonly #debounceMs: number;
  #applyingRemote = false;
  #disposed = false;
  #supported = true;
  #lastServer: AppearanceSnapshot | null = null;
  #pushTimer: ReturnType<typeof setTimeout> | null = null;
  #unsubs: (() => void)[] = [];

  constructor(options: AppearanceSyncOptions) {
    this.#bridge = options.bridge;
    this.#role = options.role;
    this.#stores = options.stores ?? defaultAppearanceStores();
    this.#storage = options.storage !== undefined ? options.storage : browserStorage();
    this.#separate = options.separateStore ?? separateThemePrefs;
    this.#canWrite = options.canWrite ?? (() => true);
    this.#debounceMs = options.debounceMs ?? 120;
  }

  get separate(): boolean {
    return this.#role === "mobile" && this.#separate.current;
  }

  /** Starts listening to local stores, separate-theme toggles, and kairosd settings.changed events, then performs initial sync. */
  start(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    const onLocal = () => this.#onLocalChange();
    this.#unsubs.push(this.#stores.appearance.subscribe(onLocal));
    this.#unsubs.push(this.#stores.background.subscribe(onLocal));
    this.#unsubs.push(this.#stores.highlight.subscribe(onLocal));
    this.#unsubs.push(this.#stores.density.subscribe(onLocal));
    this.#unsubs.push(this.#stores.view.subscribe(onLocal));
    const termSub = this.#stores.terminal.subscribe(onLocal);
    this.#unsubs.push(() => termSub.dispose());
    if (this.#role === "mobile") {
      let prevSeparate = this.#separate.current;
      this.#unsubs.push(this.#separate.subscribe(() => {
        const next = this.#separate.current;
        if (next === prevSeparate) return;
        prevSeparate = next;
        this.#onSeparateToggled(next);
      }));
    }
    this.#unsubs.push(this.#bridge.ksp.onEvent((msg) => {
      if (this.#disposed || msg.kind !== "event") return;
      if (msg.event.type !== "settings.changed") return;
      const body = msg.event.body as { settings?: Partial<CoreSettings> };
      if (body.settings === undefined) return;
      this.#onServerSettings(body.settings, false);
    }));
    return this.pull(true);
  }

  /** Pulls settings.get from kairosd and applies (or seeds on desktop's first-ever sync). */
  async pull(initial = false): Promise<void> {
    if (this.#disposed) return;
    try {
      const view = await loadCoreSettings(this.#bridge);
      if (this.#disposed) return;
      this.#onServerSettings(view.settings, initial);
    } catch {
      // Offline or older kairosd: keep local appearance until reconnected.
    }
  }

  /** Flushes any pending local write immediately (mostly for tests). */
  async flush(): Promise<void> {
    if (this.#pushTimer !== null) {
      clearTimeout(this.#pushTimer);
      this.#pushTimer = null;
    }
    await this.#pushNow();
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#pushTimer !== null) {
      clearTimeout(this.#pushTimer);
      this.#pushTimer = null;
    }
    for (const off of this.#unsubs.splice(0)) off();
  }

  #readSyncedOnce(): boolean {
    try { return this.#storage?.getItem(APPEARANCE_SYNCED_ONCE_KEY) === "1"; } catch { return false; }
  }

  #markSyncedOnce(): void {
    try { this.#storage?.setItem(APPEARANCE_SYNCED_ONCE_KEY, "1"); } catch { /* Best effort. */ }
  }

  #saveSeparateSnapshot(snapshot: AppearanceSnapshot): void {
    try { this.#storage?.setItem(SEPARATE_THEME_SNAPSHOT_KEY, JSON.stringify(snapshot)); } catch { /* Best effort. */ }
  }

  #loadSeparateSnapshot(): AppearanceSnapshot | null {
    try { return parseSnapshotJson(this.#storage?.getItem(SEPARATE_THEME_SNAPSHOT_KEY)); } catch { return null; }
  }

  #applyQuietly(snapshot: AppearanceSnapshot): void {
    this.#applyingRemote = true;
    try {
      applyAppearanceSnapshot(snapshot, this.#stores);
    } finally {
      this.#applyingRemote = false;
    }
  }

  #onServerSettings(settings: Partial<CoreSettings>, initial: boolean): void {
    if (!supportsSyncedAppearance(settings)) {
      this.#supported = false;
      return;
    }
    this.#supported = true;
    const remote = snapshotFromSettings(settings);
    this.#lastServer = remote;

    // On desktop's very first boot after upgrading to KAI-161, if kairosd has all defaults
    // while desktop localStorage already holds custom theme choices, seed kairosd from desktop
    // instead of wiping the user's existing Mac theme.
    if (initial && this.#role === "desktop" && !this.#readSyncedOnce()) {
      const local = readAppearanceSnapshot(this.#stores);
      const remoteIsDefault = sameAppearanceSnapshot(remote, DEFAULT_APPEARANCE_SNAPSHOT);
      const localIsCustom = !sameAppearanceSnapshot(local, DEFAULT_APPEARANCE_SNAPSHOT);
      this.#markSyncedOnce();
      if (remoteIsDefault && localIsCustom && this.#canWrite()) {
        this.#schedulePush(0);
        return;
      }
    }
    if (initial && this.#role === "desktop") this.#markSyncedOnce();

    if (this.separate) return; // Mobile with separate theme ignores Mac appearance updates.
    const current = readAppearanceSnapshot(this.#stores);
    if (!sameAppearanceSnapshot(current, remote)) this.#applyQuietly(remote);
  }

  #onSeparateToggled(separate: boolean): void {
    if (separate) {
      // Turning ON: restore any previously saved phone-only theme, else start from current look.
      const saved = this.#loadSeparateSnapshot();
      if (saved !== null) this.#applyQuietly(saved);
      else this.#saveSeparateSnapshot(readAppearanceSnapshot(this.#stores));
      if (this.#pushTimer !== null) { clearTimeout(this.#pushTimer); this.#pushTimer = null; }
      return;
    }
    // Turning OFF: remember the phone's separate theme for later, then re-sync from Mac.
    this.#saveSeparateSnapshot(readAppearanceSnapshot(this.#stores));
    if (this.#lastServer !== null) this.#applyQuietly(this.#lastServer);
    void this.pull(false);
  }

  #onLocalChange(): void {
    if (this.#disposed || this.#applyingRemote) return;
    const local = readAppearanceSnapshot(this.#stores);
    if (this.separate) {
      this.#saveSeparateSnapshot(local);
      return;
    }
    if (!this.#supported || !this.#canWrite()) return;
    const patch = snapshotToSettingsPatch(local, this.#lastServer);
    if (Object.keys(patch).length === 0) return;
    this.#schedulePush(this.#debounceMs);
  }

  #schedulePush(delayMs: number): void {
    if (this.#pushTimer !== null) clearTimeout(this.#pushTimer);
    if (delayMs <= 0) {
      this.#pushTimer = null;
      void this.#pushNow();
      return;
    }
    this.#pushTimer = setTimeout(() => {
      this.#pushTimer = null;
      void this.#pushNow();
    }, delayMs);
  }

  async #pushNow(): Promise<void> {
    if (this.#disposed || this.separate || !this.#supported || !this.#canWrite()) return;
    const local = readAppearanceSnapshot(this.#stores);
    const patch = snapshotToSettingsPatch(local, this.#lastServer);
    if (Object.keys(patch).length === 0) return;
    this.#lastServer = local;
    try {
      const view = await saveCoreSettings(this.#bridge, patch);
      if (!this.#disposed && supportsSyncedAppearance(view.settings)) {
        this.#lastServer = snapshotFromSettings(view.settings);
      }
    } catch {
      // Older daemon or read-only phone: leave local applied; next pull will reconcile.
    }
  }
}
