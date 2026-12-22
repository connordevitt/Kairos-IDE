// KAI-173: the status bar's provider usage-limit meters. One shared feed per bridge reads kairosd's
// `usage.limits` (each signed-in provider's plan use: 5-hour, daily, weekly, monthly windows). It never sends a request
// that no event or user action caused, so the idle app still sends 0 requests (M16-C4). It reads
//   - when the first meter mounts,
//   - after an event that means an agent worked (a session or runtime change, an agent report or
//     status, an attention record), at most once a minute, trailing so the last change is read,
//   - when the window comes back into view (nudged by the component).
// A window reset is never a read (KAI-173 review finding 1). At the earliest reset a local timer only
// re-renders: the window that reset shows "—" (unknown) until a read brings the provider's own new
// number, because a reset says nothing about what has been used since (finding 2). A failed read
// keeps the last numbers but marks every provider stale with a note (finding 4).
// A connection that cannot read usage.limits (an older kairosd or app, a phone) stops asking.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { errorCode } from "../api/analytics.js";

export type LimitWindowKind = "five_hour" | "daily" | "weekly" | "monthly";
/** Shortest window first. */
export const WINDOW_ORDER: readonly LimitWindowKind[] = ["five_hour", "daily", "weekly", "monthly"];
export type LimitWindowView = { window: LimitWindowKind; usedPercent: number; resetsAt: number | null };
export type ProviderLimitsView = {
  provider: string;
  label: string;
  windows: LimitWindowView[];
  observedAt: number | null;
  stale: boolean;
  note: string | null;
};
/**
 * `readAt`: when the feed last got an answer. `clock`: the feed's time at its last change, which
 * render compares resets against (render may not read the clock). `failed`: the latest read did not
 * get an answer, so every number shown is from an earlier one.
 */
export type UsageLimitsState = { providers: ProviderLimitsView[]; unsupported: boolean; readAt: number; clock: number; failed: boolean };

export const INITIAL_USAGE_LIMITS: UsageLimitsState = { providers: [], unsupported: false, readAt: 0, clock: 0, failed: false };
/** Reads after events are at least this far apart. */
export const USAGE_LIMITS_MIN_GAP_MS = 60_000;
export const FAILED_READ_NOTE = "kairosd did not answer the last read; these numbers are from an earlier one";

export const PROVIDER_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor" };
/** Which models a provider's limits cover, where it meters model groups apart. */
export const LIMIT_SCOPE: Record<string, string> = { antigravity: "Gemini models" };
export const WINDOW_LABELS: Record<LimitWindowKind, string> = { five_hour: "5h", daily: "Day", weekly: "Wk", monthly: "Mo" };
const WINDOW_NAMES: Record<LimitWindowKind, string> = { five_hour: "5-hour", daily: "Daily", weekly: "Weekly", monthly: "Monthly" };

const UNSUPPORTED = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED", "E_ROLE_FORBIDDEN", "E_ACCESS_LEVEL", "E_CAPABILITY_REQUIRED"]);

const time = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};

/** A `usage.limits` body as view rows; malformed rows and windows are dropped. */
export function parseUsageLimits(body: unknown): ProviderLimitsView[] {
  const providers = (body as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(providers)) return [];
  const out: ProviderLimitsView[] = [];
  for (const p of providers) {
    if (typeof p !== "object" || p === null) continue;
    const r = p as Record<string, unknown>;
    if (typeof r["provider"] !== "string") continue;
    const windows: LimitWindowView[] = [];
    for (const w of Array.isArray(r["windows"]) ? r["windows"] : []) {
      const wr = w as Record<string, unknown> | null;
      const kind = wr?.["window"];
      const used = wr?.["used_percent"];
      if (!WINDOW_ORDER.includes(kind as LimitWindowKind) || typeof used !== "number" || !Number.isFinite(used)) continue;
      windows.push({ window: kind as LimitWindowKind, usedPercent: Math.min(100, Math.max(0, used)), resetsAt: time(wr?.["resets_at"]) });
    }
    windows.sort((a, b) => WINDOW_ORDER.indexOf(a.window) - WINDOW_ORDER.indexOf(b.window));
    out.push({
      provider: r["provider"],
      label: PROVIDER_LABELS[r["provider"]] ?? r["provider"],
      windows,
      observedAt: time(r["observed_at"]),
      stale: r["stale"] === true,
      note: typeof r["note"] === "string" ? r["note"] : null,
    });
  }
  return out;
}

/** Events after which an agent may have used some of its plan. */
export function movesUsage(type: string): boolean {
  return type.startsWith("session.") || type.startsWith("runtime.") || type.startsWith("agent.") || type.startsWith("attention.");
}

/** A window as shown: `unknown` when it has reset since the reading was taken. */
export type DisplayWindow = LimitWindowView & { unknown: boolean };
export type DisplayProvider = Omit<ProviderLimitsView, "windows"> & { windows: DisplayWindow[] };

/** Whether a window reset after the reading was taken, as of `now`. */
export function resetSinceReading(w: LimitWindowView, observedAt: number | null, now: number): boolean {
  return w.resetsAt !== null && w.resetsAt <= now && (observedAt === null || observedAt < w.resetsAt);
}

/** What the meters show: the feed's providers with reset windows unknown and failures marked stale. */
export function displayProviders(state: UsageLimitsState): DisplayProvider[] {
  return state.providers.map((p) => {
    const windows = p.windows.map((w) => ({ ...w, unknown: resetSinceReading(w, p.observedAt, state.clock) }));
    const reset = windows.filter((w) => w.unknown).map((w) => WINDOW_NAMES[w.window].toLowerCase());
    const notes = [
      ...(state.failed ? [FAILED_READ_NOTE] : []),
      ...(p.note !== null ? [p.note] : reset.length > 0 ? [`${reset.join(" and ")} window reset since this reading; no new reading yet`.replace(/^./, (c) => c.toUpperCase())] : []),
    ];
    return { ...p, windows, stale: p.stale || state.failed || reset.length > 0, note: notes.length === 0 ? null : notes.join(". ") };
  });
}

/**
 * KAI-203 (the maintainer, 2026-12-14 and 12-15): the windows the status bar shows, to save room: only the
 * 5-hour session window when the provider reports one, else every window it has (Codex's weekly,
 * Copilot's monthly). The hover text and the details card always show all of them.
 */
export function barWindows<W extends { window: LimitWindowKind }>(windows: readonly W[]): W[] {
  const session = windows.filter((w) => w.window === "five_hour");
  return session.length > 0 ? session : [...windows];
}

/**
 * KAI-203: the providers the status bar shows. kairosd answers only signed-in providers; when the
 * open project's agents use some of them, only those show. With no such agents (or no project
 * open) every signed-in provider shows.
 */
export function visibleProviders<P extends { provider: string }>(providers: readonly P[], active: readonly string[] | null): P[] {
  if (active === null) return [...providers];
  const used = providers.filter((p) => active.includes(p.provider));
  return used.length > 0 ? used : [...providers];
}

/** KAI-203: the providers the open project's tasks' agents use, for visibleProviders. */
export function projectProviders(tasks: readonly { agents?: readonly { provider: string }[] | undefined }[]): string[] {
  return [...new Set(tasks.flatMap((t) => (t.agents ?? []).map((a) => a.provider)))];
}

/** The earliest future reset that would turn a shown window unknown, or null. */
export function nextReset(state: UsageLimitsState): number | null {
  let next = Infinity;
  for (const p of state.providers) {
    for (const w of p.windows) {
      if (w.resetsAt !== null && w.resetsAt > state.clock && (p.observedAt === null || p.observedAt < w.resetsAt)) next = Math.min(next, w.resetsAt);
    }
  }
  return Number.isFinite(next) ? next : null;
}

/** The meter colour: amber from 70 %, red from 90 %, as the slot count warns. */
export function usageTone(percent: number): "ok" | "warn" | "full" {
  return percent >= 90 ? "full" : percent >= 70 ? "warn" : "ok";
}

/** A reading older than this says when it was taken. */
export const OLD_READING_MS = 10 * 60_000;

export const percentText = (p: number): string => `${Math.round(p)}%`;

function resetText(at: number, now: number): string {
  const d = new Date(at);
  const hm = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const away = Math.abs(at - now);
  if (away < 20 * 3_600_000) return hm;
  // A weekday names one day only within the week; a monthly reset further off needs its date.
  return `${d.toLocaleDateString(undefined, away < 6.5 * 86_400_000 ? { weekday: "short" } : { month: "short", day: "numeric" })} ${hm}`;
}

/** A countdown in its two largest units: "under a minute", "14m", "2h 14m", "4d 3h". */
export function durationText(ms: number): string {
  if (ms < 60_000) return "under a minute";
  const minutes = Math.floor(ms / 60_000);
  const [d, h, m] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** One window in the details pop-up (KAI-203). */
export type DetailRow = { window: LimitWindowKind; name: string; usedPercent: number; unknown: boolean; reset: string };
export type UsageDetailsView = { rows: DetailRow[]; asOf: string | null; note: string | null };

/** What a provider's details pop-up says: each window's use and when it resets, then the reading's age and notes. */
export function usageDetails(p: DisplayProvider, now: number): UsageDetailsView {
  const rows = p.windows.map((w): DetailRow => ({
    window: w.window,
    name: WINDOW_NAMES[w.window],
    usedPercent: w.usedPercent,
    unknown: w.unknown,
    reset: w.resetsAt === null ? "Reset time not reported"
      : w.unknown ? `Reset at ${resetText(w.resetsAt, now)} · was ${percentText(w.usedPercent)}, no new reading yet`
      : w.resetsAt <= now ? `Resets now · ${resetText(w.resetsAt, now)}`
      : joinDisplayParts([`Resets in ${durationText(w.resetsAt - now)}`, resetText(w.resetsAt, now)]),
  }));
  const asOf = p.observedAt !== null && p.windows.length > 0 && (p.stale || now - p.observedAt > OLD_READING_MS) ? `As of ${resetText(p.observedAt, now)}` : null;
  return { rows, asOf, note: p.note };
}

/** The hover text for one provider: each window's use and reset, then why it is stale. */
export function providerTitle(p: DisplayProvider, now: number): string {
  const scope = LIMIT_SCOPE[p.provider];
  const lines = [`${p.label} usage limits${scope === undefined ? "" : ` (${scope})`}`];
  for (const w of p.windows) {
    lines.push(w.unknown
      ? `${WINDOW_NAMES[w.window]}: unknown since its reset at ${resetText(w.resetsAt!, now)} (was ${percentText(w.usedPercent)})`
      : `${WINDOW_NAMES[w.window]}: ${percentText(w.usedPercent)} used${w.resetsAt === null ? "" : `, resets ${resetText(w.resetsAt, now)}`}`);
  }
  if (p.windows.length === 0) lines.push("No reading yet");
  // Codex reports only while it runs, so its reading can be hours old; say when it was taken.
  if (p.observedAt !== null && p.windows.length > 0 && (p.stale || now - p.observedAt > OLD_READING_MS)) lines.push(`As of ${resetText(p.observedAt, now)}`);
  if (p.note !== null) lines.push(p.note);
  return lines.join("\n");
}

export type FeedTimers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const browserTimers: FeedTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
export type FeedCall = (type: string, body: Record<string, unknown>) => Promise<unknown>;

/** The shared, reference-counted feed: subscribe and getSnapshot suit useSyncExternalStore. */
export class UsageLimitsFeed {
  #state: UsageLimitsState = INITIAL_USAGE_LIMITS;
  readonly #listeners = new Set<() => void>();
  readonly #call: FeedCall;
  readonly #now: () => number;
  readonly #timers: FeedTimers;
  #lastRead = -Infinity;
  #inFlight = false;
  #again = false;
  #nudgeTimer: unknown = null;
  /** Re-renders at the next reset; it never reads. */
  #resetTimer: unknown = null;

  constructor(call: FeedCall, options: { now?: () => number; timers?: FeedTimers } = {}) {
    this.#call = call;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? browserTimers;
  }

  getSnapshot = (): UsageLimitsState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) void this.read();
    return () => {
      if (!this.#listeners.delete(listener)) return;
      if (this.#listeners.size === 0) this.#clearTimers();
    };
  };

  /** Something may have moved usage: read now, or once the minimum gap has passed. */
  nudge(): void {
    if (this.#state.unsupported || this.#listeners.size === 0) return;
    if (this.#inFlight) { this.#again = true; return; }
    const wait = this.#lastRead + USAGE_LIMITS_MIN_GAP_MS - this.#now();
    if (wait <= 0) { void this.read(); return; }
    this.#nudgeTimer ??= this.#timers.set(() => { this.#nudgeTimer = null; void this.read(); }, wait);
  }

  async read(): Promise<void> {
    if (this.#state.unsupported || this.#inFlight) return;
    this.#inFlight = true;
    this.#lastRead = this.#now();
    try {
      const providers = parseUsageLimits(await this.#call("usage.limits", {}));
      const now = this.#now();
      this.#emit({ providers, unsupported: false, readAt: now, clock: now, failed: false });
    } catch (error) {
      const code = errorCode(error);
      if (code !== null && UNSUPPORTED.has(code)) {
        this.#clearTimers();
        this.#emit({ ...INITIAL_USAGE_LIMITS, unsupported: true, readAt: this.#state.readAt, clock: this.#now() });
      } else {
        // kairosd restarting, a closed socket, a timeout: keep the numbers, but say they are old.
        this.#emit({ ...this.#state, clock: this.#now(), failed: true });
      }
    } finally {
      this.#inFlight = false;
    }
    if (this.#again) { this.#again = false; this.nudge(); }
  }

  /** At the next reset, re-render so the window shows unknown. No request: M16-C4 counts requests. */
  #scheduleReset(): void {
    if (this.#resetTimer !== null) { this.#timers.clear(this.#resetTimer); this.#resetTimer = null; }
    if (this.#listeners.size === 0 || this.#state.unsupported) return;
    const next = nextReset(this.#state);
    if (next === null) return;
    // Timers past ~24.8 days overflow, and a monthly reset can be further off: a capped timer only
    // advances the clock to now and waits again, so the window does not turn unknown early.
    const capped = next - this.#state.clock > MAX_TIMER_MS;
    this.#resetTimer = this.#timers.set(() => {
      this.#resetTimer = null;
      this.#emit({ ...this.#state, clock: capped ? this.#now() : Math.max(this.#now(), next) });
    }, Math.min(next - this.#state.clock, MAX_TIMER_MS));
  }

  #clearTimers(): void {
    if (this.#nudgeTimer !== null) this.#timers.clear(this.#nudgeTimer);
    if (this.#resetTimer !== null) this.#timers.clear(this.#resetTimer);
    this.#nudgeTimer = null;
    this.#resetTimer = null;
  }

  #emit(next: UsageLimitsState): void {
    this.#state = next;
    this.#scheduleReset();
    for (const listener of [...this.#listeners]) listener();
  }
}

const MAX_TIMER_MS = 2 ** 31 - 1;

type CallingBridge = { ksp: { call(type: string, body: Record<string, unknown>): Promise<unknown> } };
const feeds = new WeakMap<CallingBridge, UsageLimitsFeed>();

/** The window's one feed for a bridge. */
export function usageLimitsFeedFor(bridge: CallingBridge): UsageLimitsFeed {
  let feed = feeds.get(bridge);
  if (feed === undefined) {
    feed = new UsageLimitsFeed((type, body) => bridge.ksp.call(type, body));
    feeds.set(bridge, feed);
  }
  return feed;
}

/**
 * How much the status bar can show, richest first: a bar and percent per window ("Claude 5h ▬ 29%"),
 * the same with shorter bars (KAI-203), labelled percents ("Kimi 5h 29% Mo 74%"), the name and
 * percents ("Kimi 29/74%"), then a two-letter name and percents ("Ki 29/74%").
 */
export type MeterMode = "bars" | "short" | "percent" | "compact" | "mini";
export const METER_MODES: readonly MeterMode[] = ["bars", "short", "percent", "compact", "mini"];
export const PROVIDER_SHORT: Record<string, string> = { claude: "Cl", codex: "Cx", kimi: "Ki", copilot: "Cp", gemini: "Ge", antigravity: "Ag", openrouter: "Or", grok: "Gk", opencode: "Oc", cursor: "Cu" };
