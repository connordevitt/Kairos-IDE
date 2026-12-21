// KAI-306: saves to one device, one at a time. A color or slider drag changes a setting many times
// a second; the queue keeps only the latest value of each and sends the next batch after the last
// one is answered, so an older answer never lands on top of a newer change.
export class PatchQueue<T extends object> {
  readonly #send: (patch: T) => Promise<void>;
  readonly #delayMs: number;
  readonly #settled: (failure: { error: unknown } | null, more: boolean, patch: Partial<T>) => void;
  #waiting: Partial<T> = {};
  #sending: Partial<T> = {};
  #busy = false;
  #timer: ReturnType<typeof setTimeout> | null = null;

  /** `settled` hears how each batch ended once it no longer counts as unsaved, and whether more changes wait. */
  constructor(send: (patch: T) => Promise<void>, delayMs = 150, settled: (failure: { error: unknown } | null, more: boolean, patch: Partial<T>) => void = () => undefined) {
    this.#send = send;
    this.#delayMs = delayMs;
    this.#settled = settled;
  }

  /** Changes not saved yet, to show over the saved values. */
  get unsaved(): Partial<T> { return { ...this.#sending, ...this.#waiting }; }

  add(patch: Partial<T>): void {
    this.#waiting = { ...this.#waiting, ...patch };
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.flush(); }, this.#delayMs);
  }

  /** Sends what waits now; also called when the page goes away, so a last change is not lost. */
  async flush(): Promise<void> {
    if (this.#timer !== null) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#busy) return;
    this.#busy = true;
    try {
      while (Object.keys(this.#waiting).length > 0) {
        this.#sending = this.#waiting;
        this.#waiting = {};
        let failure: { error: unknown } | null = null;
        try { await this.#send(this.#sending as T); } catch (error) { failure = { error }; }
        const patch = this.#sending;
        this.#sending = {};
        this.#settled(failure, Object.keys(this.#waiting).length > 0, patch);
      }
    } finally { this.#busy = false; }
  }
}
