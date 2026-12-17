// KAI-127 lane 5: the desktop's side of kairosd's M11 reports (docs/modules/m11-reports.md,
// packages/ksp/schema/ksp/v1/reports.schema.json). Settings › General › Reports puts Focus
// Queue's "Daily reports" controls (QueueSettingsView.swift dailyReportSection,
// DailyReportHistoryView.swift) on top of the eight report.* methods. Everything here is pure
// or a thin KSP call, so tests drive it with a fake bridge.
import type { KairosBridge } from "../bridge.js";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { uuidv7 } from "../uuid.js";
import { remoteHost } from "@kairos/domain/host";

/** M11 section 3, in the order the card lists them. */
export const REPORT_KINDS = ["user", "token_usage", "performance", "latency"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
export type ReportPhase = "running" | "completed" | "failed" | "interrupted";
export type Cadence = "daily" | "weekly";
export type ReportScope = { type: "all" | "project" | "task"; id: string | null };
export type ParamValue = string | number | boolean;

/** reports.schema.json ReportRun (times are RFC 3339 UTC strings). */
export type ReportRun = {
  id: string;
  kind: ReportKind;
  scope: ReportScope;
  period: { from: string; to: string } | null;
  params: Record<string, unknown>;
  trigger: "on_demand" | "scheduled";
  schedule_id: string | null;
  phase: ReportPhase;
  message: string;
  error: string | null;
  started_at: string;
  updated_at: string;
  finished_at: string | null;
  artifact: { path: string; sha256: string; bytes: number; data_sha256: string | null } | null;
  unread: boolean;
};

/** reports.schema.json ReportSchedule. `weekday` is 0 (Sunday) to 6, or null for daily. */
export type ReportSchedule = {
  id: string;
  kind: ReportKind;
  scope: ReportScope;
  params: Record<string, unknown>;
  cadence: Cadence;
  at_minute: number;
  weekday: number | null;
  enabled: boolean;
  last_run_at: string | null;
  next_run_at: string;
};

/** What each kind is called on the card, and what it contains (M11 section 3). */
export const REPORT_KIND_INFO: Readonly<Record<ReportKind, { title: string; detail: string }>> = {
  user: {
    title: "Activity report",
    detail: "Per task, project, and day: agent activity, completions with their evidence status, attention events, and token spend.",
  },
  token_usage: {
    title: "Token usage report",
    detail: "Estimated against provider-reported tokens, Kairos's context overhead per launch, cache hit rate, and data-quality warnings.",
  },
  performance: {
    title: "Performance report",
    detail: "Each performance budget with its newest measured value, whether it is met, variance, commit, and hardware.",
  },
  latency: {
    title: "Latency report",
    detail: "p50, p95, and p99 for typing echo, event display, reconnect, and snapshot install at 1, 10, and 30 sessions.",
  },
};

export const isReportKind = (value: unknown): value is ReportKind => (REPORT_KINDS as readonly unknown[]).includes(value);

// ---- Times and captions ------------------------------------------------------------------

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const pad = (n: number): string => String(n).padStart(2, "0");

/** Focus Queue's caption date, `EEE MMM d, HH:mm` in local time: "Thu Dec 4, 08:00". */
export function captionTime(at: Date): string {
  return `${DAYS[at.getDay()]} ${MONTHS[at.getMonth()]} ${at.getDate()}, ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** "Dec 4": a day without its weekday, for periods and list rows. */
const shortDay = (at: Date): string => `${MONTHS[at.getMonth()]} ${at.getDate()}`;

/** A schedule's local run time, 0 to 1439 minutes, as the time input's "HH:MM". */
export const minuteToTime = (minute: number): string => `${pad(Math.floor(minute / 60) % 24)}:${pad(minute % 60)}`;

/** The time input's "HH:MM" as minutes after midnight, or null when it is not a time. */
export function timeToMinute(text: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (match === null) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours <= 23 && minutes <= 59 ? hours * 60 + minutes : null;
}

const parseTime = (iso: string | null): Date | null => {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms) : null;
};

/**
 * The line under a schedule switch, as Focus Queue's weekly cleanup caption words it:
 * "Next run Thu Dec 4, 08:00. Last run Wed Dec 3, 08:00." or, when off, how to turn it on.
 */
export function scheduleCaption(schedule: ReportSchedule | null, cadence: Cadence): string {
  const last = parseTime(schedule?.last_run_at ?? null);
  const lastPart = last === null ? null : `Last run ${captionTime(last)}.`;
  if (schedule === null || !schedule.enabled) {
    const off = `Off. Turn it on to schedule a ${cadence} run.`;
    return lastPart === null ? off : `${off} ${lastPart}`;
  }
  const parts: string[] = [];
  const next = parseTime(schedule.next_run_at);
  if (next !== null) parts.push(`Next run ${captionTime(next)}.`);
  if (lastPart !== null) parts.push(lastPart);
  const covers = schedule.cadence === "daily" ? "Each run covers the previous day." : "Each run covers the previous seven days.";
  parts.push(covers);
  return parts.join(" ");
}

/** A schedule in a few words, for schedules the card does not edit: "Weekly, Monday 09:00". */
export function scheduleSummary(schedule: ReportSchedule): string {
  const time = minuteToTime(schedule.at_minute);
  const when = schedule.cadence === "weekly" && schedule.weekday !== null ? `Weekly, ${WEEKDAY_NAMES[schedule.weekday] ?? "?"} ${time}` : `Daily, ${time}`;
  const scope = schedule.scope.type === "all" ? "" : `, one ${schedule.scope.type}`;
  return `${when}${scope}${schedule.enabled ? "" : " (off)"}`;
}

// ---- Run now: periods and params -------------------------------------------------------

export const RUN_PERIODS = ["today", "7d", "30d"] as const;
export type RunPeriod = (typeof RUN_PERIODS)[number];
export const RUN_PERIOD_LABELS: Readonly<Record<RunPeriod, string>> = { today: "Today", "7d": "Last 7 days", "30d": "Last 30 days" };

/** Local midnight `daysBack` calendar days before `now`'s day; calendar math, so DST days stay whole. */
function startOfDay(now: Date, daysBack: number): number {
  const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack);
  return day.getTime();
}

/**
 * The `[from, to)` period, in Unix ms, a Run now choice covers: today from local midnight, or the
 * last 7 or 30 local days counting today. Every one is far inside M11's 366-day limit.
 */
export function runPeriod(choice: RunPeriod, now: Date): { from: number; to: number } {
  const days = choice === "today" ? 0 : choice === "7d" ? 6 : 29;
  return { from: startOfDay(now, days), to: now.getTime() };
}

/** A run's period for the list: "Dec 3" for one day, "Nov 27 – Dec 3" otherwise. `to` is exclusive. */
export function periodLabel(period: ReportRun["period"]): string {
  if (period === null) return "No period";
  const from = parseTime(period.from);
  const toExclusive = parseTime(period.to);
  if (from === null || toExclusive === null) return "No period";
  const last = new Date(Math.max(from.getTime(), toExclusive.getTime() - 1));
  const sameDay = from.getFullYear() === last.getFullYear() && from.getMonth() === last.getMonth() && from.getDate() === last.getDate();
  return sameDay ? shortDay(from) : `${shortDay(from)} – ${shortDay(last)}`;
}

/** M11's X-token target (R1 `x_tokens`, provisional 800 [MP]). */
export const X_TOKENS_DEFAULT = 800;

const PARAM_KEY = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * M11's params rule (packages/reports types.ts parseParams), checked before sending so the card
 * says what is wrong without a round trip: at most 16 snake_case keys, each a string of at most
 * 1,024 characters, a finite number, or a boolean. Null when the params are valid.
 */
export function paramsProblem(params: Record<string, unknown>): string | null {
  const entries = Object.entries(params);
  if (entries.length > 16) return "A report takes at most 16 options.";
  for (const [key, value] of entries) {
    if (!PARAM_KEY.test(key)) return `The option ${key.slice(0, 40)} is not a snake_case name.`;
    if (typeof value === "string") {
      if (value.length > 1024) return `The option ${key} is longer than 1,024 characters.`;
    } else if (typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
      return `The option ${key} must be text, a number, or on/off.`;
    }
  }
  return null;
}

/**
 * The params a Run now request sends for a kind. Only token_usage takes one: the X-token target,
 * a whole number of tokens; blank leaves M11's default. Returns the problem instead when the text
 * is not a usable target.
 */
export function runParams(kind: ReportKind, xTokensText: string): { params: Record<string, ParamValue> } | { problem: string } {
  if (kind !== "token_usage" || xTokensText.trim() === "") return { params: {} };
  const value = Number(xTokensText.trim());
  if (!Number.isSafeInteger(value) || value < 1) return { problem: "The X-token target must be a whole number of tokens, 1 or more." };
  const params = { x_tokens: value };
  const problem = paramsProblem(params);
  return problem === null ? { params } : { problem };
}

// ---- Runs: progress and outcome lines --------------------------------------------------

/** A running run's message as Focus Queue's progress line: "Reading activity…". */
export function progressLine(run: ReportRun): string {
  const message = run.message.trim() === "" ? "generating" : run.message.trim();
  const text = message === "queued" ? "Waiting for another report to finish" : message;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}…`;
}

/** The first line of a failure's captured error, without the stack. */
const errorHeadline = (run: ReportRun): string => {
  const first = (run.error ?? "").split("\n")[0]?.trim() ?? "";
  return first === "" ? run.message : first;
};

/** The line Run now leaves after a run ends, and whether it takes the warning tone. */
export function outcomeLine(run: ReportRun): { text: string; failed: boolean } {
  const title = REPORT_KIND_INFO[run.kind]?.title ?? "Report";
  const at = parseTime(run.finished_at ?? run.updated_at);
  const when = at === null ? "" : ` ${captionTime(at)}`;
  switch (run.phase) {
    case "completed": return { text: `${title} finished${when}. Open it under Past reports and logs.`, failed: false };
    case "failed": return { text: `${title} failed: ${errorHeadline(run)}`, failed: true };
    case "interrupted": return { text: run.message === "cancelled" ? `${title} cancelled.` : `${title} stopped: ${run.message}.`, failed: true };
    case "running": return { text: progressLine(run), failed: false };
  }
}

const PHASE_LABELS: Readonly<Record<ReportPhase, string>> = { running: "Running", completed: "Completed", failed: "Failed", interrupted: "Stopped" };
export const phaseLabel = (phase: ReportPhase): string => PHASE_LABELS[phase] ?? phase;

// ---- Past reports and logs -------------------------------------------------------------

/** One list row's two lines, as Focus Queue's history rows read: "Activity report · Completed". */
export function listRowText(run: ReportRun): { title: string; detail: string } {
  const started = parseTime(run.started_at);
  const trigger = run.trigger === "scheduled" ? "scheduled" : "run now";
  // M20-C14: separators come from the shared joinDisplayParts, never a local join.
  const detail = joinDisplayParts([periodLabel(run.period), started === null ? null : captionTime(started), trigger].filter((part) => part !== null));
  return { title: joinDisplayParts([REPORT_KIND_INFO[run.kind]?.title ?? run.kind, phaseLabel(run.phase)]), detail };
}

/**
 * Focus Queue's history split: finished reports first, each one openable, and every other run
 * (running, failed, stopped) under "Run history". Both newest first.
 */
export function groupReports(runs: readonly ReportRun[]): { reports: ReportRun[]; runs: ReportRun[] } {
  const newest = (a: ReportRun, b: ReportRun): number => (Date.parse(b.started_at) || 0) - (Date.parse(a.started_at) || 0) || (a.id < b.id ? 1 : -1);
  const sorted = [...runs].sort(newest);
  return { reports: sorted.filter((run) => run.phase === "completed"), runs: sorted.filter((run) => run.phase !== "completed") };
}

/** The card's schedule for a kind: its all-projects schedule with the lowest id. The rest are listed, not edited. */
export function primarySchedule(schedules: readonly ReportSchedule[], kind: ReportKind): { primary: ReportSchedule | null; others: ReportSchedule[] } {
  const mine = schedules.filter((s) => s.kind === kind);
  // The lowest id, enabled or not, so switching off and on again acts on the schedule shown.
  const all = mine.filter((s) => s.scope.type === "all").sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const primary = all[0] ?? null;
  return { primary, others: mine.filter((s) => s !== primary) };
}

/** The newest run still going, so Settings reopened mid-run shows its progress and Cancel. */
export const runningRun = (runs: readonly ReportRun[]): ReportRun | null => groupReports(runs).runs.find((run) => run.phase === "running") ?? null;

// ---- Errors ----------------------------------------------------------------------------

/** A KSP failure as a sentence for the card. Calls never throw into React; they return this. */
export function reportErrorText(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "E_UNKNOWN_TYPE": return "This kairosd has no reports. Update Kairos to use them.";
    // The desktop allowlist (bridge/create.ts CALLABLE_TYPES, policy.rs CONTROL_REQUESTS) gates every request.
    case "E_IPC_DENIED": return "This Kairos app does not pass report requests to kairosd yet. Update Kairos to use them.";
    case "E_ROLE_FORBIDDEN": case "E_ACCESS_LEVEL": case "E_READ_ONLY": return `This connection cannot change reports. Use the Kairos app on this ${remoteHost()}.`;
    case "E_INVALID_ARGUMENT": return `kairosd refused the request: ${message}`;
    case "E_DAEMON_UNAVAILABLE": return `Kairos is not connected to kairosd: ${message}`;
    case "E_NOT_FOUND": return `Not found: ${message}`;
    case "E_STORAGE": return `The report file changed after it was written: ${message}`;
    default: return message === "" ? "The request failed." : message;
  }
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: string; code: string };

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";

async function attempt<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: reportErrorText(error), code: codeOf(error) };
  }
}

// ---- KSP calls -------------------------------------------------------------------------
// Queries read on any connection; mutations carry a fresh UUIDv7 command_id, as core-agents.ts does.

export const loadSchedules = (bridge: KairosBridge): Promise<Outcome<ReportSchedule[]>> =>
  attempt(async () => ((await bridge.ksp.call("report.schedules", {}))["schedules"] ?? []) as ReportSchedule[]);

/**
 * The history list: the 20 newest runs, as Focus Queue shows. Kept small because the Rust relay
 * closes the whole control connection for a frame over 256 KiB (src-tauri/src/ksp/frame.rs) and
 * kairosd does not cap what it sends.
 */
export const LIST_LIMIT = 20;
export const listReports = (bridge: KairosBridge): Promise<Outcome<{ reports: ReportRun[]; unread: number }>> =>
  attempt(async () => {
    const out = await bridge.ksp.call("report.list", { limit: LIST_LIMIT });
    return { reports: (out["reports"] ?? []) as ReportRun[], unread: typeof out["unread"] === "number" ? out["unread"] : 0 };
  });

/**
 * The largest Markdown artifact (ReportRun.artifact.bytes) the card asks kairosd to send inline.
 * report.get with content:true always sends the JSON artifact too, and the request has no way to
 * leave it out. On this Mac a one-day report was 28 KB of Markdown and 114 KB of JSON, so the
 * answer frame runs about 5 × the Markdown. The Rust relay closes the app's whole control
 * connection for any frame over 262,144 bytes (src-tauri/src/ksp/frame.rs), so 40,000 × 5 =
 * 200,000 keeps one click well under the cap, with room for JSON string escaping.
 */
export const INLINE_REPORT_MAX_BYTES = 40_000;

/** True when the card must not fetch the report's content (see INLINE_REPORT_MAX_BYTES). */
export const tooLargeToShow = (run: ReportRun): boolean => (run.artifact?.bytes ?? 0) > INLINE_REPORT_MAX_BYTES;

export const getReport = (bridge: KairosBridge, reportId: string, content: boolean): Promise<Outcome<{ report: ReportRun; markdown: string | null }>> =>
  attempt(async () => {
    const out = await bridge.ksp.call("report.get", content ? { report_id: reportId, content: true } : { report_id: reportId });
    return { report: out["report"] as ReportRun, markdown: typeof out["markdown"] === "string" ? out["markdown"] : null };
  });

export type GenerateRequest = { kind: ReportKind; period: RunPeriod; params: Record<string, ParamValue> };

/** report.generate's body: scope all, the chosen period, and params only when there are some. */
export function generateBody(commandId: string, request: GenerateRequest, now: Date): Record<string, unknown> {
  return {
    command_id: commandId,
    kind: request.kind,
    scope: { type: "all" },
    period: runPeriod(request.period, now),
    ...(Object.keys(request.params).length === 0 ? {} : { params: request.params }),
  };
}

export const generateReport = (bridge: KairosBridge, request: GenerateRequest, now = new Date()): Promise<Outcome<{ report: ReportRun; existing: boolean }>> =>
  attempt(async () => {
    const out = await bridge.ksp.call("report.generate", generateBody(uuidv7(), request, now));
    return { report: out["report"] as ReportRun, existing: out["existing"] === true };
  });

export const cancelReport = (bridge: KairosBridge, reportId: string): Promise<Outcome<{ report: ReportRun; cancelled: boolean }>> =>
  attempt(async () => {
    const out = await bridge.ksp.call("report.cancel", { command_id: uuidv7(), report_id: reportId });
    return { report: out["report"] as ReportRun, cancelled: out["cancelled"] === true };
  });

export const markReportRead = (bridge: KairosBridge, reportId: string): Promise<Outcome<ReportRun>> =>
  attempt(async () => (await bridge.ksp.call("report.mark_read", { command_id: uuidv7(), report_id: reportId }))["report"] as ReportRun);

/** What the card changes on a schedule. Omitted fields keep their stored value (M11 section 8). */
export type ScheduleChange = { cadence: Cadence; at_minute: number; weekday: number | null; enabled?: boolean };

/**
 * report.schedule_set's `schedule`: an update names the id and sends only what the card changed,
 * so a scope or params set from the CLI survive; a new one is scope all. `weekday` follows
 * `cadence`: a weekday for weekly, absent for daily.
 */
export function scheduleBody(kind: ReportKind, existingId: string | null, change: ScheduleChange): Record<string, unknown> {
  return {
    ...(existingId === null ? { scope: { type: "all" } } : { id: existingId }),
    kind,
    cadence: change.cadence,
    at_minute: change.at_minute,
    ...(change.cadence === "weekly" ? { weekday: change.weekday ?? 1 } : {}),
    ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
  };
}

export const setSchedule = (bridge: KairosBridge, kind: ReportKind, existingId: string | null, change: ScheduleChange): Promise<Outcome<ReportSchedule>> =>
  attempt(async () => (await bridge.ksp.call("report.schedule_set", { command_id: uuidv7(), schedule: scheduleBody(kind, existingId, change) }))["schedule"] as ReportSchedule);

export const deleteSchedule = (bridge: KairosBridge, scheduleId: string): Promise<Outcome<null>> =>
  attempt(async () => { await bridge.ksp.call("report.schedule_delete", { command_id: uuidv7(), schedule_id: scheduleId }); return null; });
