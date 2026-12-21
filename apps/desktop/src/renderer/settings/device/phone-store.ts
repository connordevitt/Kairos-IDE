// KAI-306: a paired phone's settings record as the desktop shows it (services/kairosd/src/remote). The
// page shows the value each setting will have: the phone's last report, then the changes waiting for
// it, then what was just changed here. A plain class with subscribe/current, like RemoteStore.
import { pickDeviceSettings, type DeviceSettingKey, type DeviceSettingValues } from "@kairos/domain/device-settings";
import type { KairosBridge } from "../../bridge.js";
import { uuidv7 } from "../../uuid.js";
import { DeviceSaves, type SaveOptions } from "./saves.js";

export type PhoneRecord = {
  connected: boolean;
  /** Null until the phone's app has reported: not opened since, or too old to. */
  reportedAt: string | null;
  /** What the phone uses now. */
  values: DeviceSettingValues;
  /** Changes the phone has not applied yet. */
  pending: DeviceSettingValues;
};
export type PhoneView = { record: PhoneRecord | null; error: string | null; saving: boolean; message: string | null };

export function parseRecord(body: unknown): PhoneRecord | null {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (typeof b["values"] !== "object" || b["values"] === null || !Array.isArray(b["pending"])) return null;
  const pending = Object.fromEntries((b["pending"] as { key?: unknown; value?: unknown }[]).map((p) => [String(p.key), p.value]));
  return {
    connected: b["connected"] === true,
    reportedAt: typeof b["reported_at"] === "string" ? b["reported_at"] : null,
    values: pickDeviceSettings(b["values"]).values, pending: pickDeviceSettings(pending).values,
  };
}

export class PhoneSettingsStore {
  readonly #bridge: KairosBridge;
  readonly #deviceId: string;
  readonly #saves: DeviceSaves<DeviceSettingValues>;
  readonly #listeners = new Set<() => void>();
  #view: PhoneView = { record: null, error: null, saving: false, message: null };
  /** Counts reads and saves, so an answer that a later one overtook is dropped. */
  #turn = 0;

  constructor(bridge: KairosBridge, device: { deviceId: string; label: string }, options: SaveOptions = {}) {
    this.#bridge = bridge;
    this.#deviceId = device.deviceId;
    this.#saves = new DeviceSaves(device.label, (changes) => this.#save(changes), (error) => (error as Error).message, () => this.#patch(this.#saves.status), options);
  }

  get current(): PhoneView { return this.#view; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #patch(next: Partial<PhoneView>): void {
    this.#view = { ...this.#view, ...next };
    for (const listener of [...this.#listeners]) listener();
  }

  start(): () => void {
    this.#saves.enter();
    void this.load();
    const off = this.#bridge.ksp.onEvent((msg) => {
      if (msg.kind !== "event" || msg.event.type !== "settings.device.changed") return;
      if ((msg.event.body as { device_id?: unknown }).device_id === this.#deviceId) void this.load();
    });
    return () => { off(); this.#saves.leave(); };
  }

  async load(): Promise<void> {
    const turn = ++this.#turn;
    try {
      const record = parseRecord(await this.#bridge.ksp.call("settings.device.get", { device_id: this.#deviceId }));
      if (turn !== this.#turn) return;
      this.#patch(record === null ? { error: "kairosd sent this phone's settings in a form this app does not know." } : { record, error: null });
    } catch (error) {
      if (turn === this.#turn) this.#patch({ error: (error as Error).message });
    }
  }

  /** The settings the phone will have once everything sent to it applies. */
  get wanted(): DeviceSettingValues {
    const record = this.#view.record;
    return record === null ? {} : { ...record.values, ...record.pending, ...this.#saves.unsaved };
  }

  /** The saved settings the phone does not use yet. One still being saved is not listed: the page calls these saved. */
  get waiting(): DeviceSettingKey[] {
    return Object.keys(this.#view.record?.pending ?? {}) as DeviceSettingKey[];
  }

  change(changes: DeviceSettingValues): void { this.#saves.add(changes); }

  async #save(changes: DeviceSettingValues): Promise<void> {
    const turn = ++this.#turn;
    try {
      const record = parseRecord(await this.#bridge.ksp.call("settings.device.update", { command_id: uuidv7(), device_id: this.#deviceId, changes }));
      if (record !== null) this.#patch({ record });
      // A read started meanwhile may hold something newer, such as the phone's confirmation.
      if (record === null || turn !== this.#turn) void this.load();
    } catch (error) {
      void this.load();
      throw error;
    }
  }
}
