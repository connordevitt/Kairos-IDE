// KAI-306: a computer's settings as the desktop shows them: this one, or another over the peer link.
// What was last read and what is not saved yet stay apart, so an unsaved value is never left standing
// as that computer's setting. A plain class with subscribe/current, like PhoneSettingsStore.
import { remoteHost } from "@kairos/domain/host";
import { loadCoreSettings, saveCoreSettings, type CoreSettings, type SettingsView } from "../../api/core-agents.js";
import type { KairosBridge } from "../../bridge.js";
import { peerProblem, peerSettingsBridge } from "./peer-bridge.js";
import { DeviceSaves, type SaveOptions, type SaveStatus } from "./saves.js";

export type ComputerView = SaveStatus & {
  /** Null until the first read. */
  settings: CoreSettings | null;
  malformed: boolean;
  /** Why another computer cannot be read or changed now; `settings` is then what it had when last read. */
  problem: string | null;
};

export class ComputerSettingsStore {
  /** Reads and saves go through this; for another computer it reaches only its settings. */
  readonly bridge: KairosBridge;
  readonly #peer: boolean;
  readonly #explain: (error: unknown) => string;
  readonly #saves: DeviceSaves<Partial<CoreSettings>>;
  readonly #listeners = new Set<() => void>();
  #read: SettingsView | null = null;
  #problem: string | null = null;
  #loadFailure: string | null = null;
  #view: ComputerView = { settings: null, malformed: false, problem: null, saving: false, message: null };
  /** Counts answers and reads, so a read that a later one overtook is dropped. */
  #turn = 0;

  constructor(bridge: KairosBridge, peer: { hostId: string; label: string } | null, options: SaveOptions = {}) {
    this.#peer = peer !== null;
    this.bridge = peer === null ? bridge : peerSettingsBridge(bridge, peer.hostId, peer.label);
    this.#explain = (error) => (peer === null ? (error as Error).message : peerProblem(error, peer.label));
    // This computer's own kairosd answers at once, so its changes are sent without gathering them first.
    this.#saves = new DeviceSaves(peer?.label ?? `this ${remoteHost()}`, (changes) => this.#save(changes), this.#explain, () => this.#changed(),
      { ...options, delayMs: options.delayMs ?? (peer === null ? 0 : undefined) });
  }

  get current(): ComputerView { return this.#view; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #changed(): void {
    const { saving, message } = this.#saves.status;
    this.#view = {
      // What is changed here shows at once, except under a problem: the page then says these are the values last read.
      settings: this.#read === null ? null : this.#problem === null ? { ...this.#read.settings, ...this.#saves.unsaved } : this.#read.settings,
      malformed: this.#read?.malformed ?? false, problem: this.#problem, saving, message: message ?? this.#loadFailure,
    };
    for (const listener of [...this.#listeners]) listener();
  }

  #accept(view: SettingsView): void {
    this.#turn += 1;
    this.#read = view; this.#problem = null; this.#loadFailure = null;
    this.#changed();
  }

  start(): () => void {
    this.#saves.enter();
    void this.load();
    // KAI-161: follow live settings.changed events from a paired phone or CLI while Settings is open.
    const off = this.bridge.ksp.onEvent((msg) => {
      if (msg.kind !== "event" || msg.event.type !== "settings.changed") return;
      const body = msg.event.body as { settings?: CoreSettings; malformed?: boolean };
      if (body.settings !== undefined) this.#accept({ settings: body.settings, malformed: typeof body.malformed === "boolean" ? body.malformed : this.#read?.malformed ?? false });
    });
    return () => { off(); this.#saves.leave(); };
  }

  async load(): Promise<void> {
    const turn = ++this.#turn;
    try {
      const view = await loadCoreSettings(this.bridge);
      if (turn === this.#turn) this.#accept(view);
    } catch (error) {
      if (turn !== this.#turn) return;
      if (this.#peer) this.#problem = this.#explain(error);
      else if (this.#read === null) this.#loadFailure = `Settings did not load: ${this.#explain(error)}`;
      this.#changed();
    }
  }

  change(changes: Partial<CoreSettings>): void { this.#saves.add(changes); }

  async #save(changes: Partial<CoreSettings>): Promise<void> {
    try { this.#accept(await saveCoreSettings(this.bridge, changes)); }
    catch (error) { void this.load(); throw error; }
  }
}
