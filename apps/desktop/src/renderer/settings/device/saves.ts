// KAI-306: what became of the changes made on one device's settings page. The page shows it while it is
// on screen; a save that fails after the user chose another device or left Settings goes to `lostSaves`,
// which the app shows over whatever is open (LostSavesNotice.tsx).
import { PatchQueue } from "./patch-queue.js";

export type LostSave = { device: string; reason: string };

export class LostSaves {
  readonly #listeners = new Set<() => void>();
  #items: readonly LostSave[] = [];

  get current(): readonly LostSave[] { return this.#items; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  #set(items: readonly LostSave[]): void {
    this.#items = items;
    for (const listener of [...this.#listeners]) listener();
  }
  /** One line per device: its latest reason. */
  add(lost: LostSave): void { this.#set([...this.#items.filter((item) => item.device !== lost.device), lost]); }
  clear(): void { this.#set([]); }
}

/** The app's one list. */
export const lostSaves = new LostSaves();

export type SaveStatus = { saving: boolean; message: string | null };
export type SaveOptions = { delayMs?: number | undefined; lost?: LostSaves | undefined };

export class DeviceSaves<T extends object> {
  readonly #queue: PatchQueue<T>;
  readonly #changed: () => void;
  #status: SaveStatus = { saving: false, message: null };
  /** Why the last failed batch failed. It counts while `#failed` names a setting; "Saved" never replaces it then. */
  #failure = "";
  /** The settings whose last save failed; a later save of one takes it out. */
  readonly #failed = new Set<string>();
  #left = false;

  /** `send` updates the saved values before it resolves; `changed` asks the page to draw again. */
  constructor(device: string, send: (patch: T) => Promise<void>, explain: (error: unknown) => string, changed: () => void, options: SaveOptions = {}) {
    const lost = options.lost ?? lostSaves;
    this.#changed = changed;
    this.#queue = new PatchQueue<T>(send, options.delayMs, (failure, more, patch) => {
      if (failure !== null) this.#failure = explain(failure.error);
      for (const key of Object.keys(patch)) { if (failure === null) this.#failed.delete(key); else this.#failed.add(key); }
      if (!more) {
        this.#status = { saving: false, message: this.#failed.size === 0 ? "Saved" : `Not saved: ${this.#failure}` };
        if (this.#left && this.#failed.size > 0) lost.add({ device, reason: this.#failure });
      }
      changed();
    });
  }

  get status(): SaveStatus { return this.#status; }
  /** Changes not saved yet, to show over the saved values. */
  get unsaved(): Partial<T> { return this.#queue.unsaved; }

  add(patch: Partial<T>): void {
    if (!this.#status.saving) this.#failed.clear();
    this.#status = { saving: true, message: null };
    this.#queue.add(patch);
    this.#changed();
  }

  /** The page is on screen. */
  enter(): void { this.#left = false; }

  /** The page went away: what waits is sent now, and the app reports what is still not saved after the last answer. */
  leave(): void {
    this.#left = true;
    void this.#queue.flush();
  }
}
