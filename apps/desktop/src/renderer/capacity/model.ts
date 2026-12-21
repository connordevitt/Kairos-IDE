// KAI-129: Focus Queue's QueueCapacityModel (CapacityView.swift) for the desktop. One shared feed
// per bridge reads kairosd's `capacity.get` every two seconds while a capacity panel is mounted,
// reloads the 5-hour token total through `usage.query` about once a minute, and advances the
// cycling tip on every sample, as FQ does. It stops when the last panel unmounts, so with the
// panel off (Settings › General, the default) the app sends nothing (M16-C4).
// KAI-191: one feed per target. A cluster node's feed asks `capacity.get { node }`, reads no tokens
// (they are this Mac's), and forgets its reading when it stops, so an old one never shows as current.
import {
  CAPACITY_SAMPLE_MS, CAPACITY_TRENDS, launchAdvice,
  type CapacitySnapshot, type CapacityTrend, type LaunchAdvice, type LaunchReadiness,
} from "@kairos/domain/capacity";
import { errorCode, parseUsageQuery, type UsageAggregate } from "../api/analytics.js";
import { remoteHost } from "@kairos/domain/host";

/** Two-second samples between 5-hour token reloads: about once a minute (FQ samplesPerTokenReload). */
export const SAMPLES_PER_TOKEN_RELOAD = 30;
export const TOKEN_WINDOW_MS = 5 * 3_600_000;
/** How soon a node that did not answer is asked again: each try is a new SSH connection. */
export const NODE_RETRY_MS = 10_000;

export type CapacityState = {
  snapshot: CapacitySnapshot | null;
  trend: CapacityTrend;
  advice: LaunchAdvice | null;
  tipIndex: number;
  /** Why no reading shows: kairosd lacks capacity.get, or it is not reachable. */
  note: string | null;
};

export const INITIAL_CAPACITY: CapacityState = { snapshot: null, trend: "steady", advice: null, tipIndex: 0, note: null };

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const fraction = (value: unknown): number | null => { const n = num(value); return n === null ? null : Math.min(1, Math.max(0, n)); };
const whole = (value: unknown): number | null => { const n = num(value); return n === null ? null : Math.max(0, Math.round(n)); };

/** A `capacity.get` body as the domain snapshot, or null when a required field is missing. */
export function parseCapacity(body: unknown, tokensLast5Hours: number): { snapshot: CapacitySnapshot; trend: CapacityTrend } | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  const cpu = fraction(b["cpu_used_fraction"]);
  const cores = whole(b["cpu_core_count"]);
  const memory = fraction(b["memory_used_fraction"]);
  const used = whole(b["memory_used_bytes"]);
  const total = whole(b["memory_total_bytes"]);
  if (cpu === null || cores === null || memory === null || used === null || total === null) return null;
  const trend = (CAPACITY_TRENDS as readonly unknown[]).includes(b["trend"]) ? b["trend"] as CapacityTrend : "steady";
  return {
    snapshot: {
      cpuUsedFraction: cpu, cpuCoreCount: cores, memoryUsedFraction: memory, memoryUsedBytes: used, memoryTotalBytes: total,
      swapUsedBytes: whole(b["swap_used_bytes"]) ?? 0, liveAgentCount: whole(b["live_agent_count"]) ?? 0, tokensLast5Hours,
    },
    trend,
  };
}

/** FQ's `reportedTotalTokens ?? estimatedInputTokens`, summed over usage.query rows. */
export function tokensFromUsage(rows: readonly UsageAggregate[]): number {
  return rows.reduce((sum, row) => sum + (row.reported_total_tokens ?? row.estimated_input_tokens), 0);
}

const NODE_TIPS: Readonly<Record<LaunchReadiness, (node: string) => string>> = {
  comfortable: (node) => `${node} has room for more heavy work.`,
  cautious: (node) => `${node} can take one more job; avoid a batch.`,
  strained: (node) => `${node} is saturated. Wait, or pick another.`,
};
/** launchAdvice worded for a node: its work is jobs, and `live_agent_count` counts the Kairos jobs running there. */
export function nodeAdvice(node: string, snapshot: CapacitySnapshot, trend: CapacityTrend): LaunchAdvice {
  const jobs = snapshot.liveAgentCount;
  const advice = launchAdvice({ ...snapshot, liveAgentCount: 0, tokensLast5Hours: 0 }, trend);
  return { ...advice, tips: [
    NODE_TIPS[advice.readiness](node), ...advice.tips.slice(1),
    ...(jobs > 0 ? [`${jobs} Kairos job${jobs === 1 ? " is" : "s are"} running on ${node}.`] : []),
  ] };
}

/** A failure as the panel's note; `stop` means retrying cannot help until Kairos updates. */
export function capacityNote(error: unknown, node?: string): { text: string; stop: boolean } {
  const code = errorCode(error);
  if (code === "E_NODE_UNREACHABLE") return { text: `Kairos cannot reach ${node ?? "that computer"} over SSH, so its load is unknown.`, stop: false };
  if (node !== undefined && code === "E_INVALID_ARGUMENT") return { text: `This kairosd cannot read ${node}'s load. Update Kairos to see it.`, stop: true };
  switch (code) {
    case "E_UNKNOWN_TYPE": return { text: "This kairosd cannot read machine load. Update Kairos to use the capacity panel.", stop: true };
    case "E_IPC_DENIED": return { text: "This Kairos app does not pass capacity requests to kairosd. Update Kairos to use the capacity panel.", stop: true };
    case "E_ROLE_FORBIDDEN": case "E_ACCESS_LEVEL": return { text: `Machine load reads only in the Kairos app on that ${remoteHost()}.`, stop: true };
    default: return { text: "Kairos is not connected to kairosd, so machine load is unknown.", stop: false };
  }
}

export type CapacityTimers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const browserTimers: CapacityTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };

export type CapacityCall = (type: string, body: Record<string, unknown>) => Promise<unknown>;

/** The shared, reference-counted feed: subscribe and getSnapshot suit useSyncExternalStore. */
export class CapacityFeed {
  #state: CapacityState = INITIAL_CAPACITY;
  readonly #listeners = new Set<() => void>();
  readonly #call: CapacityCall;
  readonly #now: () => number;
  readonly #timers: CapacityTimers;
  readonly #node: string | undefined;
  #timer: unknown = null;
  #running = false;
  #generation = 0;
  #tokens = 0;
  // Starts at the threshold so the first sample loads tokens at once (FQ samplesSinceTokenLoad).
  #samplesSinceTokenLoad = SAMPLES_PER_TOKEN_RELOAD;

  constructor(call: CapacityCall, options: { now?: () => number; timers?: CapacityTimers; node?: string | undefined } = {}) {
    this.#call = call;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? browserTimers;
    this.#node = options.node;
  }

  getSnapshot = (): CapacityState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) this.#start();
    return () => {
      if (!this.#listeners.delete(listener)) return;
      if (this.#listeners.size === 0) this.#stop();
    };
  };

  get running(): boolean { return this.#running; }

  #start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#generation += 1;
    void this.sample(this.#generation);
  }

  #stop(): void {
    this.#running = false;
    this.#generation += 1;
    if (this.#timer !== null) this.#timers.clear(this.#timer);
    this.#timer = null;
    if (this.#node !== undefined) this.#state = INITIAL_CAPACITY;
  }

  #emit(next: CapacityState): void {
    this.#state = next;
    for (const listener of [...this.#listeners]) listener();
  }

  /** One sample; while running, schedules the next one two seconds after this one settles. */
  async sample(generation = this.#generation): Promise<void> {
    const node = this.#node;
    if (node === undefined && this.#samplesSinceTokenLoad >= SAMPLES_PER_TOKEN_RELOAD) {
      this.#samplesSinceTokenLoad = 0;
      void this.#loadTokens();
    }
    this.#samplesSinceTokenLoad += 1;
    let stop = false;
    let wait = CAPACITY_SAMPLE_MS;
    try {
      const reading = parseCapacity(await this.#call("capacity.get", node === undefined ? {} : { node }), this.#tokens);
      if (generation !== this.#generation) return;
      if (reading === null) {
        this.#emit({ ...this.#state, note: "kairosd sent an unreadable capacity sample." });
      } else {
        // The tip advances on every sample, as in FQ.
        this.#emit({ snapshot: reading.snapshot, trend: reading.trend, advice: node === undefined ? launchAdvice(reading.snapshot, reading.trend) : nodeAdvice(node, reading.snapshot, reading.trend), tipIndex: this.#state.tipIndex + 1, note: null });
      }
    } catch (error) {
      if (generation !== this.#generation) return;
      const note = capacityNote(error, node);
      if (node !== undefined) wait = NODE_RETRY_MS;
      stop = note.stop;
      this.#emit({ ...INITIAL_CAPACITY, tipIndex: this.#state.tipIndex, note: note.text });
    }
    if (this.#running && !stop && generation === this.#generation) {
      this.#timer = this.#timers.set(() => { this.#timer = null; void this.sample(generation); }, wait);
    }
  }

  async #loadTokens(): Promise<void> {
    const to = this.#now();
    try {
      const body = await this.#call("usage.query", { group_by: ["provider"], from: to - TOKEN_WINDOW_MS, to });
      this.#tokens = tokensFromUsage(parseUsageQuery(body).rows);
    } catch {
      // Token use is optional context; the meters still show without it (FQ hides the label at 0).
    }
  }
}

/** The tip the panel shows: FQ's `tips[tipIndex % tips.count]`. */
export function currentTip(state: CapacityState): string | null {
  const tips = state.advice?.tips ?? [];
  return tips.length === 0 ? null : tips[state.tipIndex % tips.length] ?? null;
}

type CallingBridge = { ksp: { call(type: string, body: Record<string, unknown>): Promise<unknown> } };
/** Keyed by node; "" is this Mac (a node's name is never empty). */
const feeds = new WeakMap<CallingBridge, Map<string, CapacityFeed>>();

/** The window's one feed for a bridge and target, so the queue panel and the New Task sheet share this Mac's samples. */
export function capacityFeedFor(bridge: CallingBridge, node?: string): CapacityFeed {
  let targets = feeds.get(bridge);
  if (targets === undefined) feeds.set(bridge, targets = new Map());
  let feed = targets.get(node ?? "");
  if (feed === undefined) {
    feed = new CapacityFeed((type, body) => bridge.ksp.call(type, body), { node });
    targets.set(node ?? "", feed);
  }
  return feed;
}
