// KAI-173: each signed-in provider's plan usage limits (5-hour and weekly), served as `usage.limits`
// (capacity.schema.json) for the status bar's meters. kairosd reads what each provider's own CLI reads:
//   Claude  the OAuth token Claude Code keeps in the login Keychain ("Claude Code-credentials", read
//           with /usr/bin/security), then GET api.anthropic.com/api/oauth/usage: five_hour and
//           seven_day `utilization_precise` (else `utilization`, 0-100) and `resets_at`. An expired token is never refreshed here
//           (Claude Code refreshes its own); the last reading is answered, marked stale.
//   Codex   the newest `rate_limits` observation in the rollouts under $CODEX_HOME/sessions (no
//           network), compared by the observation's own timestamp: a resumed session keeps writing
//           into its original date folder, and a later non-usage write does not make a file's last
//           reading newer. Files are visited by modification time and the scan stops once no older
//           file could hold a newer reading. Each file's tail (512 KiB) is searched first, then 8 MiB
//           when the tail has no usable reading. The work is bounded (20,000 paths listed, 50 files
//           read); when a bound stops the scan before the newest reading is proven, or a folder or
//           file could not be listed, stat'ed or read for a reason other than its absence, the
//           reading is answered stale with a note, never as current. A window of 300 minutes is the 5-hour limit, 10080 the
//           weekly one; Pro Lite reports only the weekly one. Codex counts as signed in only while
//           $CODEX_HOME/auth.json holds a JSON object (logging out deletes it); old rollouts alone
//           do not list it.
//   Kimi    the OAuth token Kimi Code keeps in <KIMI_CODE_HOME>/credentials, then GET <base_url>/usages
//           (`usages.limit_5h` / `limit_7d` / `limit_month_total`: `used_ratio` 0-1, `reset_time`). As
//           with Claude, an expired token is not refreshed here.
//   Copilot (KAI-203) the monthly premium-request quota from `gh api /copilot_internal/user`
//           (`quota_snapshots.premium_interactions`). gh keeps its own credentials; Kairos never reads
//           its token. Listed while the copilot CLI is installed and `gh auth status` succeeds.
//   Antigravity  `agy usage --json`, which asks Google for the account's quota and answers model
//           groups with their limits. The Gemini models' limits are shown. agy counts as signed in
//           while `agy login --status` exits 0; its output may name the account, so it is never read.
//           Never run `agy -p`: signed out, it opens a Google sign-in.
//   Gemini  has no source: Gemini CLI has no quota read for personal accounts (KAI-218 evidence G38).
// A provider is listed only when its sign-in source exists ("enabled"). Tokens stay in memory for
// one request and never reach a log, an error message, or the response. Each provider is read at
// most once a minute (a smaller max_age_ms is raised to that floor); after a rate-limit answer it
// waits 5 minutes, after any other failure the floor. A reading is never extrapolated: once a
// window's reset passes after the reading was taken, the reading is answered unchanged but stale,
// with a note, until the provider reports the new window (KAI-173 review finding 2).
import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { directCommand } from "./windows-command.js";
import { findGh, Gh, gitChildEnvironment, type GhRun } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./ksp/handlers.js";
import { antigravitySignIn } from "./launch/antigravity-sign-in.js";
import { candidateDirs, resolveBinary, SYSTEM_DIRS } from "./launch/resolve-binary.js";

export const LIMIT_PROVIDERS = ["claude", "codex", "kimi", "copilot", "gemini", "antigravity"] as const;
export type LimitProvider = (typeof LIMIT_PROVIDERS)[number];
export type LimitWindowKind = "five_hour" | "daily" | "weekly" | "monthly";
/** Shortest window first. */
export const WINDOW_ORDER: readonly LimitWindowKind[] = ["five_hour", "daily", "weekly", "monthly"];
const byWindow = (a: LimitWindow, b: LimitWindow): number => WINDOW_ORDER.indexOf(a.window) - WINDOW_ORDER.indexOf(b.window);

export interface LimitWindow { window: LimitWindowKind; used_percent: number; resets_at: string | null }
export interface ProviderLimits {
  provider: LimitProvider;
  windows: LimitWindow[];
  /** When the provider reported these numbers; null when nothing was ever read. */
  observed_at: string | null;
  /** True when the latest attempt failed, or a window has reset since `observed_at`: `windows` is then not current. */
  stale: boolean;
  /** Why the reading is stale or empty, in a few words; null when fresh. */
  note: string | null;
}

/**
 * One read: windows plus the provider's own observation time, or a short reason with no secrets.
 * `incomplete`: the reading is real but not proven current (Codex's bounded scan stopped while an
 * unchecked log could still hold a newer one); it is answered stale with this note.
 */
export type ReadResult =
  | { ok: true; windows: LimitWindow[]; observed_at: string; incomplete?: string }
  | { ok: false; note: string; backoffMs?: number };

export interface LimitSource {
  provider: LimitProvider;
  /** Minimum spacing between reads. */
  floorMs: number;
  /** Whether the provider's sign-in source exists at all. */
  enabled(): Promise<boolean>;
  read(): Promise<ReadResult>;
}

const RATE_LIMIT_BACKOFF_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 10_000;

const clampPercent = (n: number): number => Math.round(Math.min(100, Math.max(0, n)) * 10) / 10;
const finite = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const isoOrNull = (v: unknown): string | null => {
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v < 1e12 ? v * 1000 : v).toISOString();
  if (typeof v !== "string" || v === "") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
};
const record = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null);

const WINDOW_NAMES: Record<LimitWindowKind, string> = { five_hour: "5-hour", daily: "daily", weekly: "weekly", monthly: "monthly" };

/**
 * The windows whose reset has passed since the reading was taken. Their numbers describe the old
 * window; nothing is known about the new one until the provider reports it.
 */
export function resetSince(windows: readonly LimitWindow[], observedAt: string, now: number): LimitWindowKind[] {
  const observed = Date.parse(observedAt);
  return windows.filter((w) => {
    const reset = w.resets_at === null ? NaN : Date.parse(w.resets_at);
    return reset <= now && observed < reset;
  }).map((w) => w.window);
}

/** The note for a reading whose window reset after it was taken. */
export function resetNote(kinds: readonly LimitWindowKind[]): string {
  return `${kinds.map((k) => WINDOW_NAMES[k]).join(" and ")} window reset since this reading; no new reading yet`.replace(/^./, (c) => c.toUpperCase());
}

/** Claude's /api/oauth/usage body: `five_hour` and `seven_day` `{ utilization (0-100), resets_at }`. */
export function parseClaudeUsage(body: unknown): LimitWindow[] | null {
  const b = record(body);
  if (b === null) return null;
  const out: LimitWindow[] = [];
  for (const [key, window] of [["five_hour", "five_hour"], ["seven_day", "weekly"]] as const) {
    const w = record(b[key]);
    const used = finite(w?.["utilization_precise"]) ?? finite(w?.["utilization"]);
    if (w !== null && used !== null) out.push({ window, used_percent: clampPercent(used), resets_at: isoOrNull(w["resets_at"]) });
  }
  return out.length === 0 ? null : out;
}

/**
 * Kimi Code's /usages body: `usages.limit_5h` / `limit_7d` / `limit_month_total` `{ used_ratio (0-1),
 * reset_time }`. The month's total, not `limit_month_code` (its Kimi Code share), is the plan's limit.
 */
export function parseKimiUsage(body: unknown): LimitWindow[] | null {
  const usages = record(record(body)?.["usages"]);
  if (usages === null) return null;
  const out: LimitWindow[] = [];
  for (const [key, window] of [["limit_5h", "five_hour"], ["limit_7d", "weekly"], ["limit_month_total", "monthly"]] as const) {
    const w = record(usages[key]);
    const ratio = finite(w?.["used_ratio"]);
    if (w !== null && ratio !== null) out.push({ window, used_percent: clampPercent(ratio * 100), resets_at: isoOrNull(w["reset_time"]) });
  }
  return out.length === 0 ? null : out;
}

/** A Codex `rate_limits` object: `primary` / `secondary` `{ used_percent, window_minutes, resets_at (epoch s) }`. */
export function parseCodexRateLimits(rateLimits: unknown): LimitWindow[] | null {
  const r = record(rateLimits);
  if (r === null) return null;
  const out: LimitWindow[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = record(r[key]);
    const used = finite(w?.["used_percent"]);
    const minutes = finite(w?.["window_minutes"]);
    if (w === null || used === null || minutes === null) continue;
    // 5 hours and 7 days, allowing for a provider that rounds its window.
    const window: LimitWindowKind | null = minutes >= 240 && minutes <= 360 ? "five_hour" : minutes >= 8640 && minutes <= 11520 ? "weekly" : null;
    if (window !== null && !out.some((o) => o.window === window)) out.push({ window, used_percent: clampPercent(used), resets_at: isoOrNull(w["resets_at"]) });
  }
  return out.length === 0 ? null : out.sort(byWindow);
}

/**
 * KAI-203: Copilot's /copilot_internal/user body. `quota_snapshots.premium_interactions` is the
 * plan's monthly premium requests (`percent_remaining`), reset at `quota_reset_date_utc`. An
 * unlimited quota is no limit, so it is not shown.
 */
export function parseCopilotUsage(body: unknown): LimitWindow[] | null {
  const b = record(body);
  const premium = record(record(b?.["quota_snapshots"])?.["premium_interactions"]);
  const remaining = finite(premium?.["percent_remaining"]);
  if (premium === null || premium["unlimited"] === true || remaining === null) return null;
  const date = b?.["quota_reset_date"];
  const resets = isoOrNull(b?.["quota_reset_date_utc"]) ?? (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? isoOrNull(`${date}T00:00:00Z`) : null);
  return [{ window: "monthly", used_percent: clampPercent(100 - remaining), resets_at: resets }];
}

const ANTIGRAVITY_WINDOWS: readonly (readonly [RegExp, LimitWindowKind])[] = [
  [/week|\b7[ _-]?d/i, "weekly"],
  [/\b5[ _-]?h|five[ _-]?hour|\b300[ _-]?m|\b18000s/i, "five_hour"],
  [/month/i, "monthly"],
  [/dai?ly|\bday\b|\b24[ _-]?h/i, "daily"],
];

/** The `groups` of an `agy usage --json` answer: at the top, or inside agy's result envelope (an object, or `response` as JSON text). */
function antigravityGroups(body: unknown, depth = 0): unknown[] | null {
  if (typeof body === "string") {
    try { return antigravityGroups(JSON.parse(body), depth + 1); } catch { return null; }
  }
  const b = record(body);
  if (b === null || depth > 3) return null;
  if (Array.isArray(b["groups"])) return b["groups"];
  for (const [key, v] of Object.entries(b)) {
    if (key !== "response" && record(v) === null) continue;
    const found = antigravityGroups(v, depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/**
 * KAI-203: `agy usage --json` (Antigravity CLI 1.5.30, the types in its binary): `groups`
 * `{ name, buckets: { id, name, window, disabled, remaining_fraction (0-1), remaining_amount, reset_time }[] }[]`.
 * Each model group has its own limits; only the Gemini models' are read, never another group's in
 * their place. A bucket with only an amount left has no percent, so it is not shown.
 */
export function parseAntigravityUsage(body: unknown): LimitWindow[] | null {
  const out: LimitWindow[] = [];
  for (const g of antigravityGroups(body) ?? []) {
    const group = record(g);
    if (group === null || !Array.isArray(group["buckets"])) continue;
    const gemini = /gemini/i.test(String(group["name"] ?? ""));
    for (const raw of group["buckets"]) {
      const b = record(raw);
      const left = finite(b?.["remaining_fraction"]);
      if (b === null || b["disabled"] === true || left === null) continue;
      if (!gemini && !/gemini/i.test(`${String(b["id"] ?? "")} ${String(b["name"] ?? "")}`)) continue;
      // The window's own field first; the id and name only when it says nothing known.
      const kind = [b["window"], b["id"], b["name"]].flatMap((text) => ANTIGRAVITY_WINDOWS.filter(([re]) => typeof text === "string" && re.test(text)).map(([, k]) => k))[0];
      if (kind === undefined) continue;
      const window = { window: kind, used_percent: clampPercent((1 - left) * 100), resets_at: isoOrNull(b["reset_time"]) };
      // Two limits on one window: the fuller one stops the agent first.
      const same = out.findIndex((o) => o.window === kind);
      if (same === -1) out.push(window);
      else if (window.used_percent > out[same]!.used_percent) out[same] = window;
    }
  }
  return out.length === 0 ? null : out.sort(byWindow);
}

/** The last rollout line carrying a usable `rate_limits` (limit_id "codex" when several exist). */
export function lastCodexRateLimits(text: string): { windows: LimitWindow[]; observed_at: string } | null {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes("\"rate_limits\"")) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    const rec = record(row);
    const payload = record(rec?.["payload"]);
    const limits = record(payload?.["rate_limits"]);
    if (limits === null) continue;
    const id = limits["limit_id"];
    if (typeof id === "string" && id !== "codex") continue;
    const windows = parseCodexRateLimits(limits);
    const at = isoOrNull(rec?.["timestamp"]);
    if (windows !== null && at !== null) return { windows, observed_at: at };
  }
  return null;
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<{ status: number; body: unknown }> {
  const res = await fetchImpl(url, { headers: { "User-Agent": "kairos", Accept: "application/json", ...headers }, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  let body: unknown = null;
  try { body = await res.json(); } catch { body = null; }
  return { status: res.status, body };
}

/** An HTTP failure as a short note; never includes the response body (it may echo credentials). */
function httpNote(provider: string, status: number): { ok: false; note: string; backoffMs?: number } {
  if (status === 401 || status === 403) return { ok: false, note: `${provider} sign-in expired` };
  if (status === 429) return { ok: false, note: `${provider} usage is rate limited`, backoffMs: RATE_LIMIT_BACKOFF_MS };
  return { ok: false, note: `${provider} usage answered HTTP ${status}` };
}

const failure = (provider: string, error: unknown): { ok: false; note: string } =>
  ({ ok: false, note: (error as Error)?.name === "TimeoutError" ? `${provider} usage timed out` : `${provider} usage is unreachable` });

export type SecretReader = () => Promise<string | null>;

/** The Keychain item Claude Code writes on macOS; null when absent or unreadable. */
export const claudeKeychain: SecretReader = () => new Promise((resolve) => {
  if (process.platform !== "darwin") { resolve(null); return; }
  execFile("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 5_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
    resolve(error ? null : stdout.trim() || null);
  });
});

/** Claude Code's credentials: the Keychain on macOS, else ~/.claude/.credentials.json. */
export function claudeSource(opts: { secret?: SecretReader; home?: string; now?: () => number; fetchImpl?: typeof fetch } = {}): LimitSource {
  const home = opts.home ?? homedir();
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const secret = opts.secret ?? (async () => (await claudeKeychain()) ?? (await readFile(join(home, ".claude", ".credentials.json"), "utf8").catch(() => null)));
  const oauth = async (): Promise<Record<string, unknown> | null> => {
    const text = await secret();
    if (text === null) return null;
    try { return record(record(JSON.parse(text))?.["claudeAiOauth"]); } catch { return null; }
  };
  return {
    provider: "claude",
    floorMs: 60_000,
    enabled: async () => (await oauth()) !== null,
    async read() {
      const o = await oauth();
      const token = o?.["accessToken"];
      if (typeof token !== "string" || token === "") return { ok: false, note: "Claude is not signed in" };
      const expires = finite(o?.["expiresAt"]);
      if (expires !== null && expires <= now()) return { ok: false, note: "Claude sign-in expired; it renews when Claude Code runs" };
      try {
        const res = await getJson("https://api.anthropic.com/api/oauth/usage", { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, fetchImpl);
        if (res.status !== 200) return httpNote("Claude", res.status);
        const windows = parseClaudeUsage(res.body);
        return windows === null ? { ok: false, note: "Claude usage had no limits" } : { ok: true, windows, observed_at: new Date(now()).toISOString() };
      } catch (error) {
        return failure("Claude", error);
      }
    },
  };
}

export interface RolloutFile { path: string; mtimeMs: number }

/** Rollout paths enumerated at most per Codex reading. */
export const CODEX_MAX_PATHS = 20_000;

/** An error that means the path is simply not there (or is not a folder): nothing hidden behind it. */
function absent(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Every `rollout-*.jsonl` under <codexHome>/sessions/YYYY/MM/DD, most recently written first.
 * `truncated`: more than `max` exist; the oldest date folders were not listed, and a resumed
 * session in one of them could hold a newer reading.
 * `unlisted`: a folder could not be listed or a file's modification time could not be read for a
 * reason other than its absence (EACCES, EIO, ...), so it could hide a newer reading (KAI-173
 * re-review U1). A missing folder or a file deleted mid-scan hides nothing.
 */
export async function rolloutsByMtime(codexHome: string, max = CODEX_MAX_PATHS): Promise<{ files: RolloutFile[]; truncated: boolean; unlisted: boolean }> {
  let unlisted = false;
  const list = async (dir: string, pattern: RegExp): Promise<string[]> => {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (!absent(error)) unlisted = true;
      return [];
    }
    return names.filter((n) => pattern.test(n)).sort().reverse();
  };
  const root = join(codexHome, "sessions");
  const paths: string[] = [];
  let truncated = false;
  outer: for (const y of await list(root, /^\d{4}$/)) {
    for (const m of await list(join(root, y), /^\d{2}$/)) {
      for (const d of await list(join(root, y, m), /^\d{2}$/)) {
        for (const n of await list(join(root, y, m, d), /^rollout-.*\.jsonl$/)) {
          if (paths.length >= max) { truncated = true; break outer; }
          paths.push(join(root, y, m, d, n));
        }
      }
    }
  }
  const stamped = await Promise.all(paths.map(async (path) => {
    try {
      return { path, mtimeMs: (await stat(path)).mtimeMs };
    } catch (error) {
      if (!absent(error)) unlisted = true;
      return { path, mtimeMs: -Infinity };
    }
  }));
  return { files: stamped.filter((f) => f.mtimeMs > -Infinity).sort((a, b) => b.mtimeMs - a.mtimeMs), truncated, unlisted };
}

/** Files read at most per Codex reading, however many were written after the newest observation. */
export const CODEX_MAX_FILES_READ = 50;
/** Per file: the tail read first, then the widest window read when the tail has no usable reading. */
export const CODEX_TAIL_BYTES = 512 * 1024;
export const CODEX_WIDE_BYTES = 8 * 1024 * 1024;

type CodexReading = { windows: LimitWindow[]; observed_at: string };
/**
 * One file's last usable reading. `complete`: the file's newest reading is known, because one was
 * found (lines are appended in time order) or the whole file was searched and has none.
 */
export type FileReading = { reading: CodexReading | null; complete: boolean };

/**
 * The tail first; when it holds no usable reading (none at all, or only `rate_limits: null`, another
 * limit id, or windows that are neither 5-hour nor weekly), the wide window (KAI-173 re-review T1).
 */
export function codexFileReading(path: string, tailBytes = CODEX_TAIL_BYTES, wideBytes = CODEX_WIDE_BYTES): FileReading {
  const tail = readTail(path, tailBytes);
  const fromTail = lastCodexRateLimits(tail.text);
  if (fromTail !== null || tail.whole) return { reading: fromTail, complete: true };
  const wide = readTail(path, wideBytes);
  const fromWide = lastCodexRateLimits(wide.text);
  return { reading: fromWide, complete: fromWide !== null || wide.whole };
}

/**
 * The newest observation across rollouts. A file's last reading cannot be newer than the file's own
 * modification time, so once the next file is older than the best reading, no later file can win.
 * `complete` is false when that was not proven (KAI-173 re-review T2): the read bound stopped the
 * scan while the next file could still win, or a file that could have held a newer reading was not
 * searched to its start (or could not be read).
 */
export function newestCodexReading(files: readonly RolloutFile[], readFile: (path: string) => FileReading = codexFileReading, maxRead = CODEX_MAX_FILES_READ): { best: CodexReading | null; complete: boolean } {
  let best: CodexReading | null = null;
  let unresolvedMtime = -Infinity;
  const canWin = (mtimeMs: number): boolean => best === null || mtimeMs >= Date.parse(best.observed_at);
  let i = 0;
  for (; i < files.length; i++) {
    const file = files[i]!;
    if (!canWin(file.mtimeMs) || i >= maxRead) break;
    let r: FileReading;
    try {
      r = readFile(file.path);
    } catch {
      r = { reading: null, complete: false };
    }
    if (!r.complete) unresolvedMtime = Math.max(unresolvedMtime, file.mtimeMs);
    if (r.reading !== null && (best === null || Date.parse(r.reading.observed_at) > Date.parse(best.observed_at))) best = r.reading;
  }
  const cutShort = i < files.length && canWin(files[i]!.mtimeMs);
  const unresolved = unresolvedMtime > -Infinity && canWin(unresolvedMtime);
  return { best, complete: !cutShort && !unresolved };
}

/** The last `bytes` of a file (a rollout can be tens of megabytes; the reading is near its end). `whole`: the file fit. */
export function readTail(path: string, bytes = CODEX_TAIL_BYTES): { text: string; whole: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? { text, whole: true } : { text: text.slice(text.indexOf("\n") + 1), whole: false };
  } finally {
    closeSync(fd);
  }
}

export const CODEX_INCOMPLETE_NOTE = "Codex has more session logs than Kairos checked; a newer reading may exist";

/** Whether Codex is signed in: logging out deletes $CODEX_HOME/auth.json. */
export async function codexSignedIn(codexHome: string): Promise<boolean> {
  try {
    return record(JSON.parse(await readFile(join(codexHome, "auth.json"), "utf8"))) !== null;
  } catch {
    return false;
  }
}

export function codexSource(opts: { codexHome?: string; maxPaths?: number; maxRead?: number } = {}): LimitSource {
  const codexHome = opts.codexHome ?? (process.env["CODEX_HOME"] || join(homedir(), ".codex"));
  return {
    provider: "codex",
    floorMs: 60_000,
    enabled: () => codexSignedIn(codexHome),
    async read() {
      const { files, truncated, unlisted } = await rolloutsByMtime(codexHome, opts.maxPaths);
      if (files.length === 0 && !truncated && !unlisted) return { ok: false, note: "Codex has not run yet" };
      const { best, complete } = newestCodexReading(files, codexFileReading, opts.maxRead);
      const proven = complete && !truncated && !unlisted;
      if (best === null) return { ok: false, note: proven ? "Codex has not reported its limits yet" : CODEX_INCOMPLETE_NOTE };
      return proven ? { ok: true, ...best } : { ok: true, ...best, incomplete: CODEX_INCOMPLETE_NOTE };
    },
  };
}

/** Kimi Code's managed provider base URL from its config.toml, else the default. */
export function kimiBaseUrl(configToml: string | null): string {
  const section = configToml === null ? null : /\[providers\."managed:kimi-code"\]([\s\S]*?)(?=\n\[|$)/.exec(configToml)?.[1];
  const url = section === undefined || section === null ? undefined : /^\s*base_url\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  return (url ?? "https://api.kimi.com/coding/v1").replace(/\/+$/, "");
}

export function kimiSource(opts: { kimiHome?: string; now?: () => number; fetchImpl?: typeof fetch } = {}): LimitSource {
  const home = opts.kimiHome ?? (process.env["KIMI_CODE_HOME"] || join(homedir(), ".kimi-code"));
  const now = opts.now ?? Date.now;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const credentials = join(home, "credentials");
  const tokenFile = async (): Promise<string | null> => {
    const names = (await readdir(credentials).catch(() => [] as string[])).filter((n) => n.startsWith("kimi-code") && n.endsWith(".json"));
    if (names.length === 0) return null;
    const stamped = await Promise.all(names.map(async (n) => ({ n, t: (await stat(join(credentials, n)).catch(() => null))?.mtimeMs ?? 0 })));
    stamped.sort((a, b) => b.t - a.t);
    return join(credentials, stamped[0]!.n);
  };
  return {
    provider: "kimi",
    floorMs: 60_000,
    enabled: async () => (await tokenFile()) !== null,
    async read() {
      const file = await tokenFile();
      if (file === null) return { ok: false, note: "Kimi is not signed in" };
      let token: unknown;
      let expires: number | null = null;
      try {
        const creds = record(JSON.parse(await readFile(file, "utf8")));
        token = creds?.["access_token"];
        expires = finite(creds?.["expires_at"]);
      } catch {
        return { ok: false, note: "Kimi credentials are unreadable" };
      }
      if (typeof token !== "string" || token === "") return { ok: false, note: "Kimi is not signed in" };
      if (expires !== null && expires * 1000 <= now()) return { ok: false, note: "Kimi sign-in expired; it renews when Kimi Code runs" };
      const base = kimiBaseUrl(await readFile(join(home, "config.toml"), "utf8").catch(() => null));
      try {
        const res = await getJson(`${base}/usages`, { Authorization: `Bearer ${token}` }, fetchImpl);
        if (res.status !== 200) return httpNote("Kimi", res.status);
        const windows = parseKimiUsage(res.body);
        return windows === null ? { ok: false, note: "Kimi usage had no limits" } : { ok: true, windows, observed_at: new Date(now()).toISOString() };
      } catch (error) {
        return failure("Kimi", error);
      }
    },
  };
}

/** The gh seam Copilot's source runs: `gh <args>` with gh's own credentials, or null when gh is not installed. */
export type GhRunner = (args: string[]) => Promise<GhRun | null>;

export function ghRunner(env: NodeJS.ProcessEnv = process.env, systemDirs: readonly string[] = SYSTEM_DIRS): GhRunner {
  return async (args) => {
    const raw = env as Record<string, string | undefined>;
    const explicit = raw["KAIROS_GH"];
    const ghPath = explicit !== undefined && explicit !== "" ? explicit : findGh({ ...raw, PATH: candidateDirs("gh", raw, systemDirs).join(delimiter) }, null);
    if (ghPath === null) return null;
    const gh = new Gh({ ghPath, env: gitChildEnvironment(raw, {}, env["SSH_AUTH_SOCK"] ?? null), timeoutMs: HTTP_TIMEOUT_MS });
    return gh.run(args, { cwd: env["HOME"] ?? "/" });
  };
}

/** How long a sign-in check (`gh auth status`, `agy login --status`) is reused: a sign-in shows within a minute, a signed-in check every 5. */
const SIGNED_IN_MS = 5 * 60_000;
const SIGNED_OUT_MS = 60_000;

export function copilotSource(opts: { gh?: GhRunner; installed?: () => Promise<boolean>; now?: () => number } = {}): LimitSource {
  const gh = opts.gh ?? ghRunner();
  const now = opts.now ?? Date.now;
  // Install folders only, never the login-shell fallback: that is a blocking spawn, and enabled()
  // runs on every usage.limits call.
  const installed = opts.installed ?? (async () => resolveBinary("copilot", process.env as Record<string, string | undefined>, () => null) !== null);
  let signedIn: { at: number; yes: boolean } | null = null;
  let found: { at: number; yes: boolean } | null = null;
  return {
    provider: "copilot",
    floorMs: 60_000,
    async enabled() {
      if (found === null || now() - found.at >= (found.yes ? SIGNED_IN_MS : SIGNED_OUT_MS)) found = { at: now(), yes: await installed() };
      if (!found.yes) return false;
      if (signedIn !== null && now() - signedIn.at < (signedIn.yes ? SIGNED_IN_MS : SIGNED_OUT_MS)) return signedIn.yes;
      // Exit status only: gh's output names the account, so it is never read.
      const run = await gh(["auth", "status"]);
      signedIn = { at: now(), yes: run !== null && run.code === 0 };
      return signedIn.yes;
    },
    async read() {
      let run: GhRun | null;
      try {
        run = await gh(["api", "/copilot_internal/user"]);
      } catch {
        return { ok: false, note: "Copilot usage could not be read with gh" };
      }
      if (run === null) return { ok: false, note: "Copilot usage needs the GitHub CLI (gh)" };
      if (run.timedOut) return { ok: false, note: "Copilot usage timed out" };
      if (run.code !== 0) {
        if (run.code === 4 || /HTTP 401/.test(run.stderr)) { signedIn = null; return { ok: false, note: "Copilot is not signed in; run gh auth login" }; }
        if (/HTTP 404/.test(run.stderr)) return { ok: false, note: "This GitHub account has no Copilot plan" };
        if (/HTTP 429/.test(run.stderr)) return { ok: false, note: "Copilot usage is rate limited", backoffMs: RATE_LIMIT_BACKOFF_MS };
        return { ok: false, note: "Copilot usage is unreachable" };
      }
      let body: unknown;
      try { body = JSON.parse(run.stdout); } catch { return { ok: false, note: "Copilot usage was not JSON" }; }
      const windows = parseCopilotUsage(body);
      return windows === null ? { ok: false, note: "Copilot has no premium request limit" } : { ok: true, windows, observed_at: new Date(now()).toISOString() };
    },
  };
}

export interface AgyRun { code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** Runs `agy <args>` with no terminal, or answers null when agy is not installed. */
export type AgyRunner = (args: string[]) => Promise<AgyRun | null>;

const AGY_TIMEOUT_MS = 15_000;

export function agyRunner(env: NodeJS.ProcessEnv = process.env, systemDirs: readonly string[] = SYSTEM_DIRS): AgyRunner {
  return async (args) => {
    // Install folders only, never the login-shell fallback (a blocking spawn), as for Copilot.
    const path = resolveBinary("agy", env as Record<string, string | undefined>, () => null, systemDirs);
    if (path === null) return null;
    // Agents never get a shell's API key or ADC switch, so neither counts as a sign-in here.
    const { GEMINI_API_KEY: _key, AGY_ADC_AUTH: _adc, ...rest } = env;
    return new Promise((resolve) => {
      const [program, ...programArgs] = directCommand([path, ...args]);
      const child = execFile(program!, programArgs, { cwd: env["HOME"] ?? "/", env: { ...rest, ...antigravitySignIn(env), AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, timeout: AGY_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr, timedOut: error?.killed === true });
      });
      child.stdin?.end();
    });
  };
}

export function antigravitySource(opts: { agy?: AgyRunner; now?: () => number } = {}): LimitSource {
  const agy = opts.agy ?? agyRunner();
  const now = opts.now ?? Date.now;
  let signedIn: { at: number; yes: boolean } | null = null;
  return {
    provider: "antigravity",
    floorMs: 60_000,
    async enabled() {
      if (signedIn !== null && now() - signedIn.at < (signedIn.yes ? SIGNED_IN_MS : SIGNED_OUT_MS)) return signedIn.yes;
      const run = await agy(["login", "--status"]);
      signedIn = { at: now(), yes: run !== null && run.code === 0 };
      return signedIn.yes;
    },
    async read() {
      const run = await agy(["usage", "--json"]);
      if (run === null) return { ok: false, note: "Antigravity CLI (agy) is not installed" };
      if (run.timedOut) return { ok: false, note: "Antigravity usage timed out" };
      if (run.code !== 0) {
        if (/sign in|not signed in/i.test(run.stderr)) { signedIn = null; return { ok: false, note: "Antigravity is not signed in" }; }
        return { ok: false, note: "Antigravity usage is unreachable" };
      }
      let body: unknown;
      try { body = JSON.parse(run.stdout); } catch { return { ok: false, note: "Antigravity usage was not JSON" }; }
      const windows = parseAntigravityUsage(body);
      return windows === null ? { ok: false, note: "Antigravity reported no Gemini limits" } : { ok: true, windows, observed_at: new Date(now()).toISOString() };
    },
  };
}

type Entry = { lastAttempt: number; retryAt: number; good: { windows: LimitWindow[]; observed_at: string } | null; note: string | null; pending: Promise<void> | null };

/** Shares readings between callers: each source is read at most once per its floor (or max_age_ms, if longer). */
export class UsageLimitsMonitor {
  readonly #sources: readonly LimitSource[];
  readonly #now: () => number;
  readonly #entries = new Map<LimitProvider, Entry>();

  constructor(sources: readonly LimitSource[], now: () => number = Date.now) {
    this.#sources = sources;
    this.#now = now;
  }

  async limits(maxAgeMs = 60_000): Promise<ProviderLimits[]> {
    const enabled = await Promise.all(this.#sources.map(async (s) => ({ s, on: await s.enabled().catch(() => false) })));
    const out: ProviderLimits[] = [];
    await Promise.all(enabled.filter((e) => e.on).map(({ s }) => this.#refresh(s, maxAgeMs)));
    const now = this.#now();
    for (const { s, on } of enabled) {
      if (!on) continue;
      const e = this.#entries.get(s.provider)!;
      const reset = e.good === null ? [] : resetSince(e.good.windows, e.good.observed_at, now);
      const note = e.note ?? (reset.length > 0 ? resetNote(reset) : null);
      out.push({
        provider: s.provider,
        windows: e.good === null ? [] : e.good.windows.map((w) => ({ ...w })),
        observed_at: e.good?.observed_at ?? null,
        stale: note !== null,
        note,
      });
    }
    return out;
  }

  async #refresh(source: LimitSource, maxAgeMs: number): Promise<void> {
    let e = this.#entries.get(source.provider);
    if (e === undefined) { e = { lastAttempt: -Infinity, retryAt: -Infinity, good: null, note: null, pending: null }; this.#entries.set(source.provider, e); }
    const now = this.#now();
    if (now - e.lastAttempt < Math.max(source.floorMs, maxAgeMs) || now < e.retryAt) { await e.pending; return; }
    const entry = e;
    entry.lastAttempt = now;
    entry.pending ??= (async () => {
      const result = await source.read().catch((): ReadResult => ({ ok: false, note: `${source.provider} usage could not be read` }));
      if (result.ok) { entry.good = { windows: result.windows, observed_at: result.observed_at }; entry.note = result.incomplete ?? null; }
      else { entry.note = result.note; if (result.backoffMs !== undefined) entry.retryAt = this.#now() + result.backoffMs; }
    })().finally(() => { entry.pending = null; });
    await entry.pending;
  }
}

/** `usage.limits`. */
export function registerUsageLimits(handlers: HandlerRegistry, monitor: UsageLimitsMonitor = new UsageLimitsMonitor([claudeSource(), codexSource(), kimiSource(), copilotSource(), antigravitySource()])): void {
  handlers.register("usage.limits", async (_request, body) => {
    const maxAge = body["max_age_ms"];
    if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && (maxAge as number) >= 0 && (maxAge as number) <= 3_600_000)) {
      failWith(kspError("E_INVALID_ARGUMENT", "max_age_ms must be an integer from 0 to 3600000"));
    }
    return { providers: await monitor.limits(typeof maxAge === "number" ? maxAge : undefined) };
  });
}
