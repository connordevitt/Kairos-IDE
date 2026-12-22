// KAI-105: kairosd's two coordinator-internal status sources (M8 section 8.1), provider-neutral.
//
// TranscriptDriver tails each live generation's provider transcript through its adapter's
// TranscriptSource (Claude today; Kimi plugs in with no change here). It is event-driven: an
// fs.watch on the transcript's folder, a read whenever a hook from the runtime arrives (so a
// turn-end hook meets its corroborating record at once, rule 8), and a slow fallback timer for
// watch events macOS drops. Read-only.
//
// HeuristicSampler is section 8.3's 30 s sampler: one host `session.list`, then each live
// generation's `head_seq` goes to the sink, which annotates activity only for agents whose best
// unexpired source is `process`. Neither source ever sets a state on its own authority: the
// sink ranks their observations like any other.
import { watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import type { Observation } from "@kairos/domain";
import type { ManifestEntry, ProviderAdapter, TranscriptContext, TranscriptReader, TranscriptSource, TranscriptPrompt } from "@kairos/providers";
import type { GenerationKey } from "./observations.js";

/** What the drivers need from the observation sink. */
export interface StatusSinkPort {
  transcriptPrompt?(key: GenerationKey, prompt: TranscriptPrompt): Promise<void>;
  observe(key: GenerationKey, obs: Observation): Promise<unknown>;
  sampleHeuristic(key: GenerationKey, headSeq: number, intervalMs: number): Promise<"recorded" | "skipped">;
  /** M8 section 3.4: binds the provider conversation when the agent has none (set-once). */
  bindIdentity(key: GenerationKey, providerSessionId: string): Promise<void>;
  /** After a coordinator restart: read the transcript from just after the newest record already held. */
  transcriptResumePoint(key: GenerationKey): Promise<number | null>;
}

/** A generation's launch facts, from storage (`launch.own_identity_source`). */
export interface TranscriptLaunchFacts {
  provider: string;
  cwd: string;
  provider_home: string | null;
  started_at: number | null;
  entry: ManifestEntry | null;
  resumed_provider_session_id?: string | null;
}

export interface TranscriptDriverOptions {
  sink: StatusSinkPort;
  adapters: Readonly<Record<string, ProviderAdapter>>;
  facts(key: GenerationKey): Promise<TranscriptLaunchFacts | null>;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
  /** The fallback read interval when no watch event arrives. Default 10 s; it is not the latency path. */
  fallbackMs?: number;
  watchFn?: typeof watch;
}

interface Tail {
  key: GenerationKey;
  source: TranscriptSource;
  ctx: TranscriptContext;
  /** Records before this were written before the driver started: the durable tracker holds them. */
  readFrom: number;
  /** `readFrom` follows the newest record an earlier coordinator already read. */
  resumes: boolean;
  path: string | null;
  reader: TranscriptReader | null;
  watcher: FSWatcher | null;
  watching: string | null;
  watchingRecursive: boolean | null;
  timer: ReturnType<typeof setInterval> | null;
  busy: Promise<void>;
  scheduled: boolean;
  ended: boolean;
  /** Whether this tail already offered its conversation for binding. */
  bound: boolean;
  /** A hook moved the tail to a later conversation (`/clear`); that one is never bound as the first. */
  retargeted: boolean;
}

const id = (k: GenerationKey) => `${k.session_id}:${k.runtime_epoch}`;

export class TranscriptDriver {
  readonly #options: TranscriptDriverOptions;
  readonly #tails = new Map<string, Tail>();
  /** Starts awaiting their launch facts; end() removes one, and the start then gives up. */
  readonly #starting = new Set<string>();
  readonly #now: () => number;

  constructor(options: TranscriptDriverOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** A generation started or was adopted. Resolves once the tail is set up (or none applies). */
  async start(key: GenerationKey, entry: ManifestEntry): Promise<void> {
    if (this.#tails.has(id(key)) || this.#starting.has(id(key))) return;
    const adapter = this.#options.adapters[entry.provider];
    const source = adapter?.transcriptSource?.(entry) ?? null;
    if (source === null) return;
    this.#starting.add(id(key));
    const facts = await this.#options.facts(key).catch(() => null);
    // A runtime adopted after a restart resumes after its newest held record; a fresh one reads from now.
    const adopted = facts?.started_at != null && this.#now() - facts.started_at > 10_000;
    const resume = facts !== null && adopted ? await this.#options.sink.transcriptResumePoint(key).catch(() => null) : null;
    if (!this.#starting.delete(id(key)) || facts === null || facts.provider_home === null || this.#tails.has(id(key))) return;
    const now = this.#now();
    const resumed = (entry.provider === "kimi" || entry.provider === "copilot" || entry.provider === "gemini" || entry.provider === "antigravity" || entry.provider === "openrouter" || entry.provider === "grok" || entry.provider === "opencode") ? facts.resumed_provider_session_id : null;
    const ctx: TranscriptContext = { binding: { ...key }, cwd: facts.cwd, provider_home: facts.provider_home, spawned_at: facts.started_at ?? now, now, provider_session_id: resumed ?? null,
      ...(resumed ? { resumed_provider_session_id: resumed } : {}) };
    const tail: Tail = { key, source, ctx, readFrom: adopted ? (resume ?? facts.started_at ?? now) : now - 2_000, resumes: resume !== null, path: null, reader: null, watcher: null, watching: null, watchingRecursive: null, timer: null, busy: Promise.resolve(), scheduled: false, ended: false, bound: false, retargeted: false };
    this.#tails.set(id(key), tail);
    tail.timer = setInterval(() => this.#schedule(tail), this.#options.fallbackMs ?? 10_000);
    tail.timer.unref?.();
    this.#rewatch(tail);
    this.#schedule(tail);
  }

  /** A hook from this runtime arrived; it may name a new provider conversation (Claude `/clear`). */
  hookSeen(key: GenerationKey, providerSessionId: string | null): void {
    const tail = this.#tails.get(id(key));
    if (tail === undefined) return;
    if (providerSessionId !== null && providerSessionId !== tail.ctx.provider_session_id) {
      if (tail.ctx.provider_session_id !== null || tail.reader !== null) tail.retargeted = true;
      tail.ctx = { ...tail.ctx, provider_session_id: providerSessionId };
      tail.path = null; // Locate again: a new conversation is a new file.
      tail.reader = null;
    }
    this.#schedule(tail);
  }

  end(key: GenerationKey): void {
    this.#starting.delete(id(key));
    const tail = this.#tails.get(id(key));
    if (tail === undefined) return;
    tail.ended = true;
    tail.watcher?.close();
    if (tail.timer !== null) clearInterval(tail.timer);
    this.#tails.delete(id(key));
  }

  stop(): void {
    for (const tail of [...this.#tails.values()]) this.end(tail.key);
  }

  /** Resolves when every queued read has finished (tests). */
  async settled(): Promise<void> {
    await Promise.all([...this.#tails.values()].map((t) => t.busy));
  }

  /** Watches the transcript folder, or the nearest existing parent until the folder appears. */
  #rewatch(tail: Tail): void {
    const want = tail.source.watchDir({ ...tail.ctx, now: this.#now() });
    if (want === null) return;
    for (let dir = want, depth = 0; depth < 3; dir = dirname(dir), depth += 1) {
      const recursive = tail.source.watchRecursive === true && tail.reader !== null && dir === want;
      if (tail.watching === dir && tail.watchingRecursive === recursive) return;
      try {
        const watcher = (this.#options.watchFn ?? watch)(dir, { persistent: false, ...(recursive ? { recursive: true } : {}) }, () => this.#schedule(tail));
        watcher.on("error", () => {
          watcher.close();
          if (tail.watcher === watcher) {
            tail.watcher = null;
            tail.watching = null;
            tail.watchingRecursive = null;
          }
        });
        tail.watcher?.close();
        tail.watcher = watcher;
        tail.watching = dir;
        tail.watchingRecursive = recursive;
        return;
      } catch {
        /* Not there yet: watch its parent for its creation. */
      }
    }
  }

  /** Coalesces bursts of watch events and hooks into one read, run in order. */
  #schedule(tail: Tail): void {
    if (tail.scheduled || tail.ended) return;
    tail.scheduled = true;
    tail.busy = tail.busy.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(() => {
      tail.scheduled = false;
      return this.#read(tail);
    }).catch((error: unknown) => this.#options.trace?.("status.transcript_read_failed", { ...tail.key, message: String((error as Error)?.message ?? error).slice(0, 200) }));
  }

  async #read(tail: Tail): Promise<void> {
    if (tail.ended) return;
    const now = this.#now();
    if (tail.reader === null) {
      // Retried on every watch event, hook, and fallback tick until it succeeds (Kimi's index
      // appears only on the first prompt). The located conversation moves the watch (watchDir).
      const found = tail.source.locate({ ...tail.ctx, now });
      if (!found.ok) {
        // A watch folder that depends on provider state (Gemini's project slug) moves down as it appears.
        this.#rewatch(tail);
        return;
      }
      tail.path = found.path;
      if (found.provider_session_id !== null) tail.ctx = { ...tail.ctx, provider_session_id: found.provider_session_id };
      tail.reader = tail.source.open(found.path, { ...tail.ctx, spawned_at: Math.max(tail.ctx.spawned_at, tail.readFrom), now, ...(tail.resumes ? { started_at: tail.ctx.spawned_at } : {}) });
      tail.bound = false;
    }
    // Until the transcript folder exists the watch sits on a parent; move it as soon as it can.
    // Locating an already-existing Kimi log keeps the same agents directory but must upgrade
    // its initial shallow watch to a recursive one before main/subagent files can notify us.
    this.#rewatch(tail);
    const out = tail.reader.poll(now);
    if (out.problems.length > 0) this.#options.trace?.("status.transcript_problems", { ...tail.key, problems: out.problems.slice(0, 5) });
    // The file proves the conversation once it yields a record of this runtime; then bind it.
    const conversation = out.identity ?? tail.ctx.provider_session_id;
    if (!tail.bound && !tail.retargeted && conversation !== null && (out.identity !== null || out.observations.length > 0)) {
      tail.bound = true;
      await this.#options.sink.bindIdentity(tail.key, conversation).catch(() => undefined);
    }
    for (const obs of out.observations) {
      if (tail.ended) return;
      await this.#options.sink.observe(tail.key, obs);
    }
    for (const prompt of out.prompts ?? []) {
      if (tail.ended) return;
      await this.#options.sink.transcriptPrompt?.(tail.key, prompt);
    }
  }
}

export interface HeuristicSamplerOptions {
  sink: StatusSinkPort;
  /** The host's `session.list` rows, or null when no host is attached. */
  list(): Promise<ReadonlyArray<{ session_id: string; runtime_epoch: number; state: string; head_seq?: unknown }> | null>;
  /** Section 8.3: 30 s. */
  intervalMs?: number;
  trace?: (event: string, fields: object) => void;
}

export const HEURISTIC_INTERVAL_MS = 30_000;

export class HeuristicSampler {
  readonly #options: HeuristicSamplerOptions;
  #timer: ReturnType<typeof setInterval> | null = null;
  #running = false;

  constructor(options: HeuristicSamplerOptions) {
    this.#options = options;
  }

  start(): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => void this.tick(), this.#options.intervalMs ?? HEURISTIC_INTERVAL_MS);
    this.#timer.unref?.();
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One sample of every live generation. Overlapping ticks are skipped, never queued. */
  async tick(): Promise<number> {
    if (this.#running) return 0;
    this.#running = true;
    let recorded = 0;
    try {
      const rows = await this.#options.list().catch(() => null);
      for (const row of rows ?? []) {
        if (row.state !== "running" || typeof row.head_seq !== "number") continue;
        const outcome = await this.#options.sink.sampleHeuristic({ session_id: row.session_id, runtime_epoch: row.runtime_epoch }, row.head_seq, this.#options.intervalMs ?? HEURISTIC_INTERVAL_MS).catch(() => "skipped" as const);
        if (outcome === "recorded") recorded += 1;
      }
    } finally {
      this.#running = false;
    }
    return recorded;
  }
}
