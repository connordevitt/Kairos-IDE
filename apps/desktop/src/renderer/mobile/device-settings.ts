// KAI-306: this phone's own settings, kept in step with its record on the Mac. The phone reports its
// values when it connects and after each change made here; kairosd answers with the changes made on
// the Mac that this phone has not applied yet, so a change made while the phone was away arrives with
// its next report. When both sides changed one setting, the later change wins (kairosd decides from
// how long ago this phone's change was made).
//
// Only the closed list in @kairos/domain/device-settings is read or written, never raw storage.
import { deviceSettingProblem, isDeviceSettingKey, sameSettingValue, DEVICE_OWN_KEYS, type DeviceSettingKey, type DeviceSettingValues } from "@kairos/domain/device-settings";
import type { KairosBridge } from "../bridge.js";
import type { CoreSettings } from "../api/core-agents.js";
import { onForceDomChange, readForceDom, writeForceDom } from "../terminal-renderer.js";
import {
  applyAppearanceSnapshot, defaultAppearanceStores, readAppearanceSnapshot, separateThemePrefs, snapshotFromSettings, snapshotToSettingsPatch,
} from "../theme/appearance-sync.js";
import { uuidv7 } from "../uuid.js";
import { controlOf } from "./device-access.js";
import { onTerminalPrefs, saveTerminalPrefs, terminalPrefsSnapshot, type LineBreaks } from "./preferences.js";

/** When each setting was changed here and not yet reported: { key: Unix ms on this phone's clock }. */
export const UNREPORTED_KEY = "kairos.settings.unreported";
const REPORT_DELAY_MS = 150;

/** Where the phone's settings live, as a seam tests fake. */
export interface DeviceSettingsPort {
  read(): DeviceSettingValues;
  /** Sets the given values; they are already checked. */
  apply(changes: DeviceSettingValues): void;
  subscribe(listener: () => void): () => void;
}

/** The phone's real stores. `appearance.*` is its own only while Separate theme is on. */
export const phoneSettingsPort: DeviceSettingsPort = {
  read() {
    const terminal = terminalPrefsSnapshot();
    const separate = separateThemePrefs.current;
    return {
      "terminal.line_breaks": terminal.lineBreaks,
      "terminal.text_size": terminal.textSize,
      "terminal.gpu": !readForceDom(),
      "appearance.separate": separate,
      ...(separate ? snapshotToSettingsPatch(readAppearanceSnapshot()) as DeviceSettingValues : {}),
    };
  },
  apply(changes) {
    const terminal = terminalPrefsSnapshot();
    if ("terminal.line_breaks" in changes || "terminal.text_size" in changes) {
      saveTerminalPrefs({
        lineBreaks: (changes["terminal.line_breaks"] ?? terminal.lineBreaks) as LineBreaks,
        textSize: (changes["terminal.text_size"] ?? terminal.textSize) as number,
      });
    }
    if ("terminal.gpu" in changes) writeForceDom(changes["terminal.gpu"] !== true);
    const separate = changes["appearance.separate"];
    // Turned on first, the phone's saved theme comes back and the new values go on top of it.
    if (separate === true) separateThemePrefs.set(true);
    const look = Object.fromEntries(Object.entries(changes).filter(([key]) => !(DEVICE_OWN_KEYS as readonly string[]).includes(key))) as Partial<CoreSettings>;
    if (Object.keys(look).length > 0 && separateThemePrefs.current) {
      applyAppearanceSnapshot(snapshotFromSettings({ ...snapshotToSettingsPatch(readAppearanceSnapshot()), ...look }));
    }
    // Turned off last: appearance-sync.ts saves the phone's theme, then follows the Mac again.
    if (separate === false) separateThemePrefs.set(false);
  },
  subscribe(listener) {
    const stores = defaultAppearanceStores();
    const forceDom = onForceDomChange(listener);
    const terminal = stores.terminal.subscribe(listener);
    const offs = [
      onTerminalPrefs(listener), separateThemePrefs.subscribe(listener),
      stores.appearance.subscribe(listener), stores.background.subscribe(listener), stores.highlight.subscribe(listener),
      stores.density.subscribe(listener), stores.view.subscribe(listener),
      () => forceDom.dispose(), () => terminal.dispose(),
    ];
    return () => { for (const off of offs) off(); };
  },
};

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
function browserStorage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

function readUnreported(storage: Storage | null): Map<DeviceSettingKey, number> {
  try {
    const raw = JSON.parse(storage?.getItem(UNREPORTED_KEY) ?? "{}") as Record<string, unknown>;
    return new Map(Object.entries(raw).flatMap(([key, at]): [DeviceSettingKey, number][] => (isDeviceSettingKey(key) && typeof at === "number" ? [[key, at]] : [])));
  } catch { return new Map(); }
}

export class DeviceSettingsReporter {
  readonly #bridge: KairosBridge;
  readonly #port: DeviceSettingsPort;
  readonly #storage: Storage | null;
  readonly #now: () => number;
  readonly #delayMs: number;
  readonly #unreported: Map<DeviceSettingKey, number>;
  #last: DeviceSettingValues;
  #applying = false;
  /** True while the link is up; a bridge without a link (tests, development) always is. */
  #online = true;
  #running = false;
  #again = false;
  #disposed = false;
  #timer: ReturnType<typeof setTimeout> | null = null;
  readonly #offs: (() => void)[] = [];

  constructor(options: { bridge: KairosBridge; port?: DeviceSettingsPort; storage?: Storage | null; now?: () => number; delayMs?: number }) {
    this.#bridge = options.bridge;
    this.#port = options.port ?? phoneSettingsPort;
    this.#storage = options.storage === undefined ? browserStorage() : options.storage;
    this.#now = options.now ?? Date.now;
    this.#delayMs = options.delayMs ?? REPORT_DELAY_MS;
    this.#unreported = readUnreported(this.#storage);
    this.#last = this.#port.read();
  }

  /** Reports on every connection, after every local change, and when the Mac says it changed something. */
  start(): void {
    this.#offs.push(this.#port.subscribe(() => this.#onLocalChange()));
    this.#offs.push(this.#bridge.ksp.onEvent((msg) => {
      if (msg.kind !== "event" || msg.event.type !== "settings.device.changed") return;
      // cause report is the echo of this phone's own report.
      if ((msg.event.body as { cause?: unknown }).cause === "update") void this.report();
    }));
    const control = controlOf(this.#bridge);
    if (control !== null) {
      this.#online = false;
      this.#offs.push(control.onState((state) => {
        const online = (state as { state?: unknown }).state === "online";
        const connected = online && !this.#online;
        this.#online = online;
        if (connected) void this.report();
      }));
    }
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    for (const off of this.#offs.splice(0)) off();
  }

  #saveUnreported(): void {
    try {
      if (this.#unreported.size === 0) this.#storage?.removeItem(UNREPORTED_KEY);
      else this.#storage?.setItem(UNREPORTED_KEY, JSON.stringify(Object.fromEntries(this.#unreported)));
    } catch { /* Lost only if the app also closes before the next report. */ }
  }

  #onLocalChange(): void {
    if (this.#disposed || this.#applying) return;
    const next = this.#port.read();
    const before = this.#last;
    this.#last = next;
    let changed = false;
    for (const key of Object.keys(next) as DeviceSettingKey[]) {
      // A setting that just appeared (Separate theme turned on) was not itself changed here.
      if (!(key in before) || sameSettingValue(before[key], next[key])) continue;
      this.#unreported.set(key, this.#now());
      changed = true;
    }
    if (!changed) return;
    this.#saveUnreported();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { this.#timer = null; void this.report(); }, this.#delayMs);
  }

  /**
   * One exchange: report, apply what the Mac sent, and confirm it. Calls made meanwhile run once more after it.
   * Nothing is sent while the link is down: the bridge would hold the call until it is back, and the ages in it
   * would be too short by that wait. The report on connecting carries the same changes with their age then.
   */
  async report(): Promise<void> {
    if (this.#disposed || !this.#online) return;
    if (this.#running) { this.#again = true; return; }
    this.#running = true;
    try {
      do {
        this.#again = false;
        let applied: number | null = null;
        // Confirming can bring a change the Mac made meanwhile, so repeat until it has nothing newer.
        for (;;) {
          if (!this.#online) return;
          const revision = await this.#send(applied);
          if (revision === null || (applied !== null && revision <= applied)) break;
          applied = revision;
        }
      } while (this.#again && !this.#disposed);
    } catch {
      // Offline, or a kairosd without these rows: what changed here stays marked for the next connection.
    } finally {
      this.#running = false;
    }
    // Asked again while a report was failing: that one has not been sent.
    if (this.#again) { this.#again = false; void this.report(); }
  }

  /** Returns the revision to confirm, or null when the Mac sent nothing to apply. */
  async #send(appliedRevision: number | null): Promise<number | null> {
    const sent = new Map(this.#unreported);
    const now = this.#now();
    const body = await this.#bridge.ksp.call("settings.device.report", {
      command_id: uuidv7(),
      values: this.#port.read(),
      changed: [...sent].map(([key, at]) => ({ key, age_ms: Math.max(0, Math.round(now - at)) })),
      ...(appliedRevision === null ? {} : { applied_revision: appliedRevision }),
    }) as { revision?: unknown; changes?: unknown };
    if (this.#disposed) return null;
    for (const [key, at] of sent) if (this.#unreported.get(key) === at) this.#unreported.delete(key);
    this.#saveUnreported();
    const changes = typeof body.changes === "object" && body.changes !== null ? Object.entries(body.changes) : [];
    if (changes.length === 0 || typeof body.revision !== "number") return null;
    // Changed here while the answer was on its way: that is the later change, so it stays.
    const wanted = Object.fromEntries(changes.filter(([key, value]) => deviceSettingProblem(key, value) === null && !this.#unreported.has(key as DeviceSettingKey))) as DeviceSettingValues;
    this.#applying = true;
    try { this.#port.apply(wanted); } finally { this.#applying = false; }
    this.#last = this.#port.read();
    return body.revision;
  }
}
