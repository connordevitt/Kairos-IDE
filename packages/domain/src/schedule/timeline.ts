// KAI-128 lane 3: the Schedule timeline model, ported from Focus Queue's
// Sources/FocusQueueCore/ScheduleTimeline.swift and ScheduleRunHistory.swift. Pure functions
// over plain data: the desktop Schedule page (apps/desktop/src/renderer/schedule/) and the
// phone screen draw from these. Times are Unix milliseconds; wire RFC 3339 strings convert at
// the edge (`parseTime`). Every calendar function takes an IANA zone (the viewer's), except
// report occurrences, which follow the Mac's zone because reports run on the Mac's clock.
//
// Kairos differences from Focus Queue:
// - Kinds are timer, interval, and cron; there is no auto-decide.
// - Cron jobs are Kairos report schedules (daily, or weekly on one weekday).
// - Lanes key by task id (keys can be absent on history rows); they still title by key.
// - A project-scoped report draws in its project's group, in that project's app lane.
import { joinDisplayParts } from "../format-status.js";
import {
  dayLabel, minuteOfDay, offsetLabel, processTimeZone, shiftDay, startOfDay, startOfHour, timeLabel,
  wallClock, weekdayShort, zoneAbbreviation, zonedTime, zoneOffset, zoneShortName,
} from "./timeline-calendar.js";
import { THIS_HOST } from "../host.js";

export {
  dayLabel, isTimeZone, minuteOfDay, offsetLabel, processTimeZone, startOfDay, timeLabel, wallClock, zoneAbbreviation, zoneShortName,
} from "./timeline-calendar.js";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

// ------------------------------------------------------------------- kinds and outcomes

/** KAI-246: "build" is a heavy build on this Mac, running or waiting for its turn. */
export type TimelineJobKind = "timer" | "interval" | "cron" | "build";
export type TimelineOutcome = "completed" | "interrupted" | "failed" | "skipped";

export const JOB_KINDS: readonly TimelineJobKind[] = ["timer", "interval", "cron", "build"];
export const RUN_OUTCOMES: readonly TimelineOutcome[] = ["completed", "interrupted", "failed", "skipped"];

export const KIND_INFO: Readonly<Record<TimelineJobKind, { label: string; explanation: string }>> = {
  timer: { label: "Timer", explanation: "Runs once" },
  interval: { label: "Repeat", explanation: "Repeats every interval" },
  cron: { label: "Cron", explanation: "Runs on a daily or weekly clock" },
  build: { label: "Build", explanation: "One heavy job at a time" },
};

export const OUTCOME_INFO: Readonly<Record<TimelineOutcome, { label: string; explanation: string }>> = {
  completed: { label: "Completed", explanation: "Ran as scheduled" },
  interrupted: { label: "Interrupted", explanation: "Started but cut short" },
  failed: { label: "Failed", explanation: "Ran into an error" },
  skipped: { label: "Skipped", explanation: "Did not run" },
};

/** Focus Queue's exact kind and outcome colors (ScheduleTimelineView.swift), as CSS rgb(). */
export const KIND_COLORS: Readonly<Record<TimelineJobKind, string>> = {
  timer: "rgb(46 125 245)",
  interval: "rgb(138 92 245)",
  cron: "rgb(232 130 59)",
  build: "rgb(23 146 137)",
};
export const OUTCOME_COLORS: Readonly<Record<TimelineOutcome, string>> = {
  completed: "rgb(64 191 107)",
  interrupted: "rgb(158 158 168)",
  failed: "rgb(237 77 66)",
  skipped: "rgb(237 184 51)",
};

/** A report run's phase as an outcome; a report still running has none yet. */
export function outcomeForReportPhase(phase: string): TimelineOutcome | null {
  return phase === "completed" || phase === "failed" || phase === "interrupted" ? phase : null;
}

// ------------------------------------------------------------------- ranges

/** The window lengths the page offers, in hours ahead of now. */
export const SCHEDULE_RANGES = [2, 24, 72, 168, 336] as const;
export type ScheduleRangeHours = (typeof SCHEDULE_RANGES)[number];
export const DEFAULT_RANGE_HOURS: ScheduleRangeHours = 72;
export const isScheduleRange = (value: unknown): value is ScheduleRangeHours => (SCHEDULE_RANGES as readonly unknown[]).includes(value);
export function rangeLabel(hours: ScheduleRangeHours): string {
  return hours === 2 ? "2 hours" : hours === 24 ? "1 day" : `${hours / 24} days`;
}

// ------------------------------------------------------------------- input (wire copies)

/** The schedules.schema.json Schedule fields the timeline reads. */
export type TimelineScheduleInput = {
  id: string;
  action: "launch" | "resume";
  task_id: string;
  task_key: string;
  task_title: string;
  project_id: string;
  title: string;
  prompt: string;
  provider: string;
  fire_at: string;
  repeat_every_ms: number | null;
  expires_at: string | null;
  target: { agent_id: string; agent_title: string | null; session_id: string; provider_session_id: string | null } | null;
  state: string;
  claimed_at: string | null;
  finished_at: string | null;
  outcome_detail: string | null;
  /** KAI-156: a launch window, absent from an older kairosd. */
  window_end?: string | null;
  on_late?: "skip" | "next_day" | null;
};

/** The schedules.schema.json ScheduleRun fields the timeline reads. */
export type TimelineRunInput = {
  id: string;
  schedule_id: string | null;
  kind: TimelineJobKind;
  title: string;
  detail: string;
  task_id: string | null;
  task_key: string | null;
  project_id: string | null;
  scheduled_at: string;
  recorded_at: string;
  outcome: TimelineOutcome;
};

export type TimelineReportScope = { type: "all" | "project" | "task"; id: string | null };

/** reports.schema.json ReportSchedule fields. `weekday` is 0 (Sunday) to 6, or null for daily. */
export type TimelineReportScheduleInput = {
  id: string;
  kind: string;
  scope: TimelineReportScope;
  cadence: "daily" | "weekly";
  at_minute: number;
  weekday: number | null;
  enabled: boolean;
};

/** reports.schema.json ReportRun fields. */
export type TimelineReportRunInput = {
  id: string;
  kind: string;
  scope: TimelineReportScope;
  trigger: string;
  schedule_id: string | null;
  phase: string;
  message: string;
  error: string | null;
  started_at: string;
  updated_at: string;
};

export type TimelineTaskInfo = { key: string | null; title: string; projectId: string | null };

/** The fields of a schedules.schema.json Build the timeline uses (KAI-246). */
export type TimelineBuildInput = {
  id: string; title: string; kind: string; state: "running" | "waiting"; ahead: number; why: string | null;
  task_id: string | null; task_key: string | null; task_title: string | null; project_id: string | null;
  agent_title: string | null; provider: string | null; queued_at: string; started_at: string | null;
  expected_start: string; expected_end: string; start_known: boolean; estimate: "own" | "similar" | "none";
};

export type TimelineInput = {
  builds?: readonly TimelineBuildInput[];
  schedules: readonly TimelineScheduleInput[];
  runs?: readonly TimelineRunInput[];
  reportSchedules?: readonly TimelineReportScheduleInput[];
  reportRuns?: readonly TimelineReportRunInput[];
  /** api/reports.ts REPORT_KIND_INFO: each report kind's title ("Activity report"). */
  reportKinds?: Readonly<Record<string, { title: string }>>;
  /** Tasks by task id, beyond what the schedules and runs carry (for task-scoped reports). */
  tasks?: Readonly<Record<string, TimelineTaskInfo>>;
  /** The Mac's IANA zone, where reports run. Defaults to the process's zone. */
  macZone?: string;
  now?: number;
};

/** An RFC 3339 string as Unix ms, or NaN. */
export const parseTime = (iso: string | null | undefined): number => (typeof iso === "string" ? Date.parse(iso) : Number.NaN);

// ------------------------------------------------------------------- jobs

export type TimelineSource = { type: "launch" | "resume" | "report" | "run" | "build"; id: string };

/** One scheduled job, independent of how many times it fires in a window (FQ ScheduleJob). */
export type TimelineJob = {
  id: string;
  source: TimelineSource;
  kind: TimelineJobKind;
  title: string;
  detail: string;
  /** What the schedule does when the trigger alone is not specific enough. */
  actionLabel: string | null;
  /** The pinned target, shown in the details. */
  targetLabel: string | null;
  /** The task the job acts on; null for app and project jobs. */
  taskId: string | null;
  taskKey: string | null;
  taskTitle: string | null;
  /** Owning project; null means the whole app. */
  projectId: string | null;
  /** The lane this job draws in. */
  trackId: string;
  /** Next fire time. For cron, any instant on the job's clock. */
  anchor: number;
  repeatMs: number | null;
  /** How long one run is expected to take; zero for an instant event. */
  expectedMs: number;
  movable: boolean;
  /** Report clock: local minute and weekday in `zone` (the Mac's). */
  cron: { atMinute: number; weekday: number | null; zone: string } | null;
  /** KAI-246: set for a heavy build. */
  build?: TimelineBuild;
};

/** A heavy build's times at `now`. `late`: the running job has passed its estimate. */
export type TimelineBuild = { state: "running" | "waiting"; ahead: number; who: string; queuedAt: number; startedAt: number | null; startKnown: boolean; estimate: "own" | "similar" | "none"; late: boolean };

/** Every project sees this lane: one queue serves the whole Mac. */
export const BUILDS_TRACK_ID = "kairos-builds";
export const APP_TRACK_ID = "kairos-app";
export const ESTIMATED_AGENT_RUN_MS = 30 * MINUTE;
export const ESTIMATED_REPORT_RUN_MS = 10 * MINUTE;
const projectAppTrack = (projectId: string): string => `${APP_TRACK_ID}:${projectId}`;
export const isAppTrack = (trackId: string): boolean => trackId === APP_TRACK_ID || trackId.startsWith(`${APP_TRACK_ID}:`);

/** Where a job or record draws: its task's lane, its project's app lane, or the app lane. */
export function trackIdFor(taskId: string | null, projectId: string | null): string {
  if (taskId !== null) return taskId;
  return projectId !== null ? projectAppTrack(projectId) : APP_TRACK_ID;
}

const PROVIDER_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor", shell: "Shell", generic: "Command" };
export const providerName = (provider: string): string => PROVIDER_NAMES[provider] ?? (provider === "" ? "Agent" : provider[0]!.toUpperCase() + provider.slice(1));
const shortId = (id: string): string => id.slice(0, 8);

/** Tasks the input names, by task id: the explicit map, then what schedules and runs carry. */
export function taskInfo(input: TimelineInput): Map<string, TimelineTaskInfo> {
  const info = new Map<string, TimelineTaskInfo>();
  for (const s of input.schedules) info.set(s.task_id, { key: s.task_key, title: s.task_title, projectId: s.project_id });
  for (const r of input.runs ?? []) {
    if (r.task_id !== null && !info.has(r.task_id)) info.set(r.task_id, { key: r.task_key, title: r.title, projectId: r.project_id });
  }
  for (const [id, t] of Object.entries(input.tasks ?? {})) info.set(id, t);
  return info;
}

/** "Daily activity report", "Weekly token usage report". */
export function reportTitle(kind: string, cadence: "daily" | "weekly" | null, kinds: TimelineInput["reportKinds"]): string {
  const base = kinds?.[kind]?.title ?? "Report";
  if (cadence === null) return base;
  return `${cadence === "daily" ? "Daily" : "Weekly"} ${base[0]!.toLowerCase()}${base.slice(1)}`;
}

/** A report's task, project, and lane from its scope. A task scope needs a known key, else the app lane. */
function reportPlacement(scope: TimelineReportScope, tasks: Map<string, TimelineTaskInfo>): Pick<TimelineJob, "taskId" | "taskKey" | "taskTitle" | "projectId" | "trackId"> {
  if (scope.type === "task" && scope.id !== null) {
    const task = tasks.get(scope.id);
    if (task !== undefined && task.key !== null && task.key !== "") {
      return { taskId: scope.id, taskKey: task.key, taskTitle: task.title, projectId: task.projectId, trackId: scope.id };
    }
  }
  if (scope.type === "project" && scope.id !== null) {
    return { taskId: null, taskKey: null, taskTitle: null, projectId: scope.id, trackId: projectAppTrack(scope.id) };
  }
  return { taskId: null, taskKey: null, taskTitle: null, projectId: null, trackId: APP_TRACK_ID };
}

/** The next fire of a report clock at or after `from`, walking calendar days in `zone`. */
export function nextCronFire(atMinute: number, weekday: number | null, from: number, zone: string): number {
  const w = wallClock(from, zone);
  for (let i = 0; i <= 8; i += 1) {
    const d = shiftDay(w.year, w.month, w.day, i);
    const day = new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();
    if (weekday !== null && day !== weekday) continue;
    const at = zonedTime(d.year, d.month, d.day, Math.floor(atMinute / 60), atMinute % 60, zone);
    if (at >= from) return at;
  }
  return from;
}

/** "Claude: Lane A", "Claude", or Kairos itself (a drain runs outside any agent). */
export function buildWho(b: Pick<TimelineBuildInput, "kind" | "agent_title" | "provider">): string {
  if (b.provider === null) return b.kind === "drain" ? "Kairos (Drain now)" : "Unknown";
  return b.agent_title !== null && b.agent_title.trim() !== "" ? `${providerName(b.provider)}: ${b.agent_title}` : providerName(b.provider);
}

/**
 * The heavy builds as jobs. kairosd estimated the times when the queue last changed, so a running
 * job past its estimate pushes every later start back by as much.
 */
export function buildJobs(builds: readonly TimelineBuildInput[], now: number): TimelineJob[] {
  const first = builds[0];
  const due = first === undefined ? now : parseTime(first.state === "running" ? first.expected_end : first.expected_start);
  const over = Math.max(0, now - due) || 0;
  return builds.flatMap((b): TimelineJob[] => {
    const start = parseTime(b.expected_start), end = parseTime(b.expected_end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
    const runs = b.state === "running";
    const anchor = runs ? start : start + over;
    return [{
      id: `build:${b.id}`, source: { type: "build", id: b.id }, kind: "build", title: b.task_key === null ? b.title : `${b.task_key} ${b.title}`,
      detail: b.why ?? b.task_title ?? "", actionLabel: null, targetLabel: null,
      taskId: b.task_id, taskKey: b.task_key, taskTitle: b.task_title, projectId: b.project_id, trackId: BUILDS_TRACK_ID,
      anchor, repeatMs: null, expectedMs: runs ? Math.max(end, now) - start : end - start, movable: false, cron: null,
      build: { state: b.state, ahead: b.ahead, who: buildWho(b), queuedAt: parseTime(b.queued_at), startedAt: b.started_at === null ? null : parseTime(b.started_at), startKnown: b.start_known, estimate: b.estimate, late: runs && b.estimate !== "none" && now > end },
    }];
  });
}

/** "Running", "Next", "Waiting for 3 jobs". */
export function buildStateText(b: Pick<TimelineBuild, "state" | "ahead">): string {
  if (b.state === "running") return "Running";
  return b.ahead <= 1 ? "Next" : `Waiting for ${b.ahead} jobs`;
}

/** When it should run: "≈ 6:39 PM – 6:47 PM", or what is not known. */
export function buildTimesText(job: TimelineJob, start: number, zone: string): string {
  const b = job.build!;
  const short = { weekday: false, zone: false };
  const from = clipTime(start, zone, short), to = clipTime(start + job.expectedMs, zone, short);
  if (b.state === "running") return b.late ? `Since ${from}, longer than usual` : b.estimate === "none" ? `Since ${from}, no estimate yet` : `≈ ${from} – ${to}`;
  if (!b.startKnown) return "No start estimate yet";
  return b.estimate === "none" ? `Starts ≈ ${from}, length unknown` : `≈ ${from} – ${to}`;
}

/** Every job the page draws: launches, pending resumes, and enabled report schedules. */
export function jobs(input: TimelineInput): TimelineJob[] {
  const now = input.now ?? Date.now();
  const macZone = input.macZone ?? processTimeZone();
  const tasks = taskInfo(input);
  const out: TimelineJob[] = [];
  for (const s of input.schedules) {
    if (s.state !== "pending") continue;
    const anchor = parseTime(s.fire_at);
    if (!Number.isFinite(anchor)) continue;
    const task = { taskId: s.task_id, taskKey: s.task_key, taskTitle: s.task_title, projectId: s.project_id, trackId: s.task_id };
    if (s.action === "launch") {
      const repeat = s.repeat_every_ms !== null && s.repeat_every_ms > 0 ? s.repeat_every_ms : null;
      // KAI-156: a command schedule (provider generic) runs its command line, no agent; a window names the latest start.
      const command = s.provider === "generic";
      const windowEnd = typeof s.window_end === "string" ? parseTime(s.window_end) : Number.NaN;
      const windowLabel = Number.isFinite(windowEnd) ? `latest start ${clipTime(windowEnd, macZone)}, then ${s.on_late === "next_day" ? "the next day" : "skip"}` : null;
      const actionParts = [command ? "Run a command (no agent)" : null, windowLabel].filter((p): p is string => p !== null);
      out.push({
        id: `launch:${s.id}`, source: { type: "launch", id: s.id }, kind: repeat === null ? "timer" : "interval",
        title: s.title.trim() === "" ? (command ? "Command" : "Agent launch") : s.title, detail: s.prompt,
        actionLabel: actionParts.length === 0 ? null : joinDisplayParts(actionParts), targetLabel: null,
        ...task, anchor, repeatMs: repeat, expectedMs: ESTIMATED_AGENT_RUN_MS, movable: true, cron: null,
      });
    } else {
      const t = s.target;
      const agent = t === null ? "agent" : t.agent_title !== null && t.agent_title.trim() !== "" ? t.agent_title : shortId(t.agent_id);
      const session = t === null ? "" : shortId(t.provider_session_id ?? t.session_id);
      out.push({
        id: `resume:${s.id}`, source: { type: "resume", id: s.id }, kind: "timer",
        title: s.title.trim() === "" ? "Existing-agent resume" : s.title, detail: s.prompt,
        actionLabel: "Resume existing agent", targetLabel: joinDisplayParts([agent, providerName(s.provider), `session ${session}`]),
        ...task, anchor, repeatMs: null, expectedMs: ESTIMATED_AGENT_RUN_MS, movable: true, cron: null,
      });
    }
  }
  for (const r of input.reportSchedules ?? []) {
    if (!r.enabled) continue;
    const weekday = r.cadence === "weekly" ? r.weekday ?? 0 : null;
    out.push({
      id: `report:${r.id}`, source: { type: "report", id: r.id }, kind: "cron",
      title: reportTitle(r.kind, r.cadence, input.reportKinds), detail: "", actionLabel: null, targetLabel: null,
      ...reportPlacement(r.scope, tasks),
      anchor: nextCronFire(r.at_minute, weekday, startOfDay(now, macZone), macZone),
      repeatMs: weekday === null ? DAY : 7 * DAY, expectedMs: ESTIMATED_REPORT_RUN_MS, movable: true,
      cron: { atMinute: r.at_minute, weekday, zone: macZone },
    });
  }
  out.push(...buildJobs(input.builds ?? [], now));
  return out;
}

// ------------------------------------------------------------------- run history

/** One past fire (FQ ScheduleRunRecord). */
export type TimelineRun = {
  id: string;
  kind: TimelineJobKind;
  title: string;
  detail: string;
  taskId: string | null;
  taskKey: string | null;
  projectId: string | null;
  trackId: string;
  scheduledAt: number;
  recordedAt: number;
  outcome: TimelineOutcome;
};

/** The timeline shows up to two days of past runs, at most 300. */
export const HISTORY_RETENTION_MS = 2 * DAY;
export const HISTORY_MAX_RECORDS = 300;

/** Drops records older than the retention window and caps the count, keeping the newest by scheduled time. */
export function prunedRuns(records: readonly TimelineRun[], now: number): TimelineRun[] {
  const cutoff = now - HISTORY_RETENTION_MS;
  const kept = records.filter((r) => r.recordedAt >= cutoff).sort(byScheduled);
  return kept.slice(Math.max(0, kept.length - HISTORY_MAX_RECORDS));
}

const byScheduled = (a: TimelineRun, b: TimelineRun): number => a.scheduledAt - b.scheduledAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const CLAIMED_DETAIL = "Delivery was claimed, but the final submission outcome is unknown. It will not retry.";

/**
 * Up to two days of past runs: kairosd's run rows, finished resumes (FQ `scheduleRunHistory`)
 * unless a run row already records the same fire, and scheduled report runs.
 */
export function historyRuns(input: TimelineInput, now: number): TimelineRun[] {
  const tasks = taskInfo(input);
  const out: TimelineRun[] = [];
  const recorded = new Set<string>();
  for (const r of input.runs ?? []) {
    const scheduledAt = parseTime(r.scheduled_at), recordedAt = parseTime(r.recorded_at);
    if (!Number.isFinite(scheduledAt) || !Number.isFinite(recordedAt)) continue;
    if (r.schedule_id !== null) recorded.add(`${r.schedule_id}@${scheduledAt}`);
    const key = r.task_key ?? (r.task_id === null ? null : tasks.get(r.task_id)?.key ?? null);
    out.push({
      id: r.id, kind: r.kind, title: r.title, detail: r.detail, taskId: r.task_id, taskKey: key, projectId: r.project_id,
      trackId: trackIdFor(r.task_id, r.task_id === null ? r.project_id : null), scheduledAt, recordedAt, outcome: r.outcome,
    });
  }
  for (const s of input.schedules) {
    if (s.action !== "resume") continue;
    const outcome: TimelineOutcome | null = s.state === "completed" ? "completed" : s.state === "failed" ? "failed"
      : s.state === "expired" ? "skipped" : s.state === "claimed" ? "interrupted" : null;
    const scheduledAt = parseTime(s.fire_at);
    if (outcome === null || !Number.isFinite(scheduledAt) || recorded.has(`${s.id}@${scheduledAt}`)) continue;
    const finished = [s.finished_at, s.claimed_at].map(parseTime).find(Number.isFinite);
    out.push({
      id: `scheduled-resume-${s.id}`, kind: "timer", title: s.title,
      detail: s.outcome_detail ?? (s.state === "claimed" ? CLAIMED_DETAIL : OUTCOME_INFO[outcome].explanation),
      taskId: s.task_id, taskKey: s.task_key, projectId: s.project_id, trackId: s.task_id,
      scheduledAt, recordedAt: finished ?? scheduledAt, outcome,
    });
  }
  const reportSchedules = new Map((input.reportSchedules ?? []).map((r) => [r.id, r]));
  for (const run of input.reportRuns ?? []) {
    if (run.trigger !== "scheduled") continue;
    const outcome = outcomeForReportPhase(run.phase);
    const scheduledAt = parseTime(run.started_at), recordedAt = parseTime(run.updated_at);
    if (outcome === null || !Number.isFinite(scheduledAt) || !Number.isFinite(recordedAt)) continue;
    const schedule = run.schedule_id === null ? undefined : reportSchedules.get(run.schedule_id);
    const place = reportPlacement(run.scope, tasks);
    out.push({
      id: `report-${run.id}`, kind: "cron", title: reportTitle(run.kind, schedule?.cadence ?? null, input.reportKinds),
      detail: run.error ?? run.message, taskId: place.taskId, taskKey: place.taskKey, projectId: place.projectId, trackId: place.trackId,
      scheduledAt, recordedAt, outcome,
    });
  }
  return prunedRuns(out, now);
}

/** A read-only job standing in for one past run, so history draws in the same lane and shape. */
export function historyJob(record: TimelineRun): TimelineJob {
  return {
    id: `run:${record.id}`, source: { type: "run", id: record.id }, kind: record.kind, title: record.title, detail: record.detail,
    actionLabel: null, targetLabel: null, taskId: record.taskId, taskKey: record.taskKey, taskTitle: null, projectId: record.projectId,
    trackId: record.trackId, anchor: record.scheduledAt, repeatMs: null, expectedMs: 0, movable: false, cron: null,
  };
}

// ------------------------------------------------------------------- arrange

/** One lane: every job that acts on the same task (or the app, or a project's app jobs). */
export type TimelineTrack = { id: string; title: string; subtitle: string; projectId: string | null; taskId: string | null; jobs: TimelineJob[] };
/** A run of lanes under one heading: "App", a project's name, or "Other". */
export type TimelineGroup = { id: string; title: string; tracks: TimelineTrack[] };

/**
 * Lanes for the chosen scope, grouped by project. A null `projectId` means all projects; app
 * jobs show in every scope. History records whose task has no job get their own lane.
 */
export function groups(
  jobList: readonly TimelineJob[],
  history: readonly TimelineRun[],
  projectId: string | null,
  projectNames: Readonly<Record<string, string>>,
  tasks: ReadonlyMap<string, TimelineTaskInfo> = new Map(),
): TimelineGroup[] {
  const inScope = (p: string | null, track: string): boolean => projectId === null || track === APP_TRACK_ID || track === BUILDS_TRACK_ID || p === projectId;
  const tracks = new Map<string, TimelineTrack>();
  const lane = (trackId: string, p: string | null, taskId: string | null, key: string | null, fallbackTitle: string): TimelineTrack => {
    if (trackId === BUILDS_TRACK_ID) return { id: trackId, title: "Builds", subtitle: "One at a time", projectId: null, taskId: null, jobs: [] };
    const app = isAppTrack(trackId);
    const task = taskId === null ? undefined : tasks.get(taskId);
    const handle = key ?? task?.key ?? null;
    return {
      id: trackId,
      title: app ? "Kairos" : handle !== null && handle !== "" ? handle.toUpperCase() : (taskId ?? "").slice(0, 8),
      subtitle: trackId === APP_TRACK_ID ? "App jobs" : app ? "Project jobs" : task?.title ?? fallbackTitle,
      projectId: p, taskId, jobs: [],
    };
  };
  for (const job of jobList) {
    if (!inScope(job.projectId, job.trackId)) continue;
    let track = tracks.get(job.trackId);
    if (track === undefined) {
      track = lane(job.trackId, job.projectId, job.taskId, job.taskKey, job.taskTitle ?? job.title);
      tracks.set(job.trackId, track);
    }
    track.jobs.push(job);
  }
  for (const record of history) {
    if (!inScope(record.projectId, record.trackId) || tracks.has(record.trackId)) continue;
    tracks.set(record.trackId, lane(record.trackId, record.projectId, record.taskId, record.taskKey, record.title));
  }
  const groupKey = (t: TimelineTrack): string => (t.id === BUILDS_TRACK_ID ? "~builds" : t.id === APP_TRACK_ID ? "~app" : t.projectId ?? "~other");
  const byGroup = new Map<string, TimelineTrack[]>();
  for (const t of tracks.values()) {
    const k = groupKey(t);
    byGroup.set(k, [...(byGroup.get(k) ?? []), t]);
  }
  const rank = (key: string): [number, string] => (key === "~builds" ? [-1, ""] : key === "~app" ? [0, ""] : key === "~other" ? [2, ""] : [1, projectNames[key] ?? key]);
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...byGroup.keys()].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    return ra[0] - rb[0] || cmp(ra[1], rb[1]);
  }).map((key) => {
    const title = key === "~builds" ? `This ${THIS_HOST}` : key === "~app" ? "App" : key === "~other" ? "Other" : projectNames[key] ?? key;
    const ordered = (byGroup.get(key) ?? []).map((t) => ({ ...t, jobs: [...t.jobs].sort((a, b) => a.anchor - b.anchor) }))
      .sort((a, b) => {
        const fa = a.jobs[0]?.anchor ?? Number.POSITIVE_INFINITY, fb = b.jobs[0]?.anchor ?? Number.POSITIVE_INFINITY;
        return (fa === fb ? 0 : fa < fb ? -1 : 1) || cmp(a.id, b.id);
      });
    return { id: key, title, tracks: ordered };
  });
}

// ------------------------------------------------------------------- expand

export type TimeWindow = { start: number; end: number };
const contains = (w: TimeWindow, at: number): boolean => at >= w.start && at <= w.end;
export const OCCURRENCE_LIMIT = 500;

/**
 * Every fire of `job` inside `window`, capped so a dense repeat cannot flood the view. Cron
 * walks calendar days in its own zone (a 24-hour step would drift an hour across DST).
 */
export function occurrences(job: TimelineJob, window: TimeWindow, limit = OCCURRENCE_LIMIT): number[] {
  const interval = job.repeatMs;
  if (interval === null || interval <= 0) return contains(window, job.anchor) ? [job.anchor] : [];
  if (job.kind === "cron" && job.cron !== null) {
    const { atMinute, weekday, zone } = job.cron;
    const first = wallClock(window.start, zone);
    const dates: number[] = [];
    for (let i = 0; dates.length < limit; i += 1) {
      const d = shiftDay(first.year, first.month, first.day, i);
      if (zonedTime(d.year, d.month, d.day, 0, 0, zone) > window.end) break;
      if (weekday !== null && new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay() !== weekday) continue;
      const at = zonedTime(d.year, d.month, d.day, Math.floor(atMinute / 60), atMinute % 60, zone);
      if (contains(window, at)) dates.push(at);
    }
    return dates;
  }
  let first = job.anchor;
  if (first < window.start) first += Math.ceil((window.start - first) / interval) * interval;
  const dates: number[] = [];
  for (let at = first; at <= window.end && dates.length < limit; at += interval) dates.push(at);
  return dates;
}

/** One drawn fire of a job. The bar spans start to runEnd; its label may use the slot up to `end`. */
export type TimelineClip = {
  id: string;
  job: TimelineJob;
  index: number;
  start: number;
  end: number;
  /** Sub-row inside the lane; non-zero only when fires collide. */
  row: number;
  /** Set for clips drawn from the run history. */
  outcome: TimelineOutcome | null;
};

export const runEnd = (clip: TimelineClip): number => Math.min(clip.start + clip.job.expectedMs, Math.max(clip.start, clip.end));

/**
 * Clips for one lane. Fires closer than `minimumGapMs` to the previous fire in a row move to
 * the next row; each clip's slot ends at its row's next fire or the window's end. History
 * records become read-only clips with their outcome; with `pastCutoff`, scheduled fires
 * before it are dropped so the recorded past is not drawn twice.
 */
export function clips(track: TimelineTrack, window: TimeWindow, options: { minimumGapMs?: number; history?: readonly TimelineRun[]; pastCutoff?: number | null } = {}): TimelineClip[] {
  const gap = Math.max(options.minimumGapMs ?? 0, 1_000);
  const cutoff = options.pastCutoff ?? null;
  const starts: { job: TimelineJob; index: number; start: number; outcome: TimelineOutcome | null }[] = [];
  for (const job of track.jobs) {
    occurrences(job, window).forEach((start, index) => {
      if (cutoff === null || start >= cutoff || job.build?.state === "running") starts.push({ job, index, start, outcome: null });
    });
  }
  (options.history ?? []).filter((r) => contains(window, r.scheduledAt)).forEach((record, index) => {
    starts.push({ job: historyJob(record), index, start: record.scheduledAt, outcome: record.outcome });
  });
  starts.sort((a, b) => a.start - b.start || (a.job.id < b.job.id ? -1 : a.job.id > b.job.id ? 1 : 0));
  const rowLast: number[] = [];
  const placed: TimelineClip[] = [];
  for (const entry of starts) {
    let row = rowLast.findIndex((last) => entry.start - last >= gap);
    if (row === -1) { row = rowLast.length; rowLast.push(entry.start); } else rowLast[row] = entry.start;
    placed.push({ id: `${entry.job.id}#${entry.index}`, job: entry.job, index: entry.index, start: entry.start, end: window.end, row, outcome: entry.outcome });
  }
  placed.forEach((clip, i) => {
    const next = placed.slice(i + 1).find((c) => c.row === clip.row);
    if (next !== undefined) clip.end = Math.max(clip.start, next.start);
  });
  return placed;
}

// ------------------------------------------------------------------- window, scale, zoom

/** From the start of the day `pastMs` before now, to `spanMs` after now. */
export function window(now: number, spanMs: number, pastMs: number, zone: string): TimeWindow {
  return { start: startOfDay(now - Math.max(0, pastMs), zone), end: now + Math.max(MINUTE, spanMs) };
}

/** Pixels per millisecond so `spanMs` fills `width` at zoom 1x, after a `leadIn` of past. */
export function scale(width: number, spanMs: number, zoom: number, leadIn = 0): number {
  return (Math.max(1, width - leadIn) * Math.max(1, zoom)) / Math.max(MINUTE, spanMs);
}

/** Drag resolution for a zoom level: finer as an hour gets wider. */
export function snapMinutes(pointsPerHour: number): number {
  return pointsPerHour >= 120 ? 5 : pointsPerHour >= 40 ? 15 : pointsPerHour >= 15 ? 30 : 60;
}

/** Minutes between labeled ruler ticks so labels stay `minimumSpacing` apart. Each step divides a day. */
export function tickMinutes(pointsPerHour: number, minimumSpacing = 64): number {
  return [5, 10, 15, 30, 60, 120, 180, 360, 720].find((m) => (m / 60) * pointsPerHour >= minimumSpacing) ?? 1_440;
}

/** The zoom factor for a slider position in 0…1: exponential from 1x up to `maximum`. */
export function zoomFactor(slider: number, maximum: number): number {
  return Math.max(1, maximum) ** Math.min(Math.max(slider, 0), 1);
}

export type RulerMark = { at: number; isDay: boolean };

/** Midnights plus time ticks spaced so labels never collide, inside `range` (FQ ScheduleGrid.marks). */
export function rulerMarks(range: TimeWindow, pxPerMs: number, zone: string): RulerMark[] {
  const step = tickMinutes(pxPerMs * HOUR);
  const marks: RulerMark[] = [];
  for (let at = startOfHour(range.start, zone); at <= range.end; at += Math.min(step, 60) * MINUTE) {
    if (at < range.start) continue;
    const m = minuteOfDay(at, zone);
    if (m === 0) marks.push({ at, isDay: true });
    else if (step < 1_440 && m % step === 0) marks.push({ at, isDay: false });
  }
  return marks;
}

// ------------------------------------------------------------------- drag

/** Rounds `ms` to the nearest `minutes` boundary on `zone`'s wall clock. */
export function snap(ms: number, minutes: number, zone: string): number {
  const step = Math.max(1, minutes) * MINUTE;
  const offset = zoneOffset(ms, zone);
  return Math.round((ms + offset) / step) * step - offset;
}

/** The time of day (hour, minute) in `zone` after snapping. */
export function timeOfDay(ms: number, minutes: number, zone: string): { hour: number; minute: number } {
  const w = wallClock(snap(ms, minutes, zone), zone);
  return { hour: w.hour, minute: w.minute };
}

export type TimelineMove =
  | { type: "fire"; fireAt: number }
  /** A report clock: local minute and weekday on the Mac's clock, plus the snapped instant. */
  | { type: "cron"; at_minute: number; weekday: number | null; at: number };

/**
 * Where a movable job lands after dragging one of its fires from `from` to `to`. Repeats shift
 * the whole series and roll forward by whole intervals out of the past; a timer clamps to now.
 * A report snaps in the viewer's zone and takes that instant's time of day (and weekday) on the
 * Mac's clock.
 */
export function movedFireDate(job: TimelineJob, from: number, to: number, minutes: number, now: number, zone: string): TimelineMove {
  const target = snap(to, minutes, zone);
  if (job.kind === "cron" && job.cron !== null) {
    const mac = wallClock(target, job.cron.zone);
    return { type: "cron", at_minute: mac.hour * 60 + mac.minute, weekday: job.cron.weekday === null ? null : mac.weekday, at: target };
  }
  let next = job.anchor + (target - from);
  if (job.repeatMs !== null && job.repeatMs > 0) {
    if (next < now) next += Math.ceil((now - next) / job.repeatMs) * job.repeatMs;
    return { type: "fire", fireAt: next };
  }
  return { type: "fire", fireAt: Math.max(next, now) };
}

/** "every 6 hours", "every 90 minutes", "every 2 days". */
export function intervalDescription(ms: number): string {
  const minutes = Math.round(ms / MINUTE);
  if (minutes % 1_440 === 0) { const d = minutes / 1_440; return d === 1 ? "every day" : `every ${d} days`; }
  if (minutes % 60 === 0) { const h = minutes / 60; return h === 1 ? "every hour" : `every ${h} hours`; }
  return minutes === 1 ? "every minute" : `every ${minutes} minutes`;
}

// ------------------------------------------------------------------- labels

/** "EST · UTC−5", "UTC", or "UTC+5:30" where the zone has no short name. */
export function zoneLabel(zone: string, at: number): string {
  const offset = offsetLabel(at, zone);
  const abbreviation = zoneAbbreviation(at, zone);
  return abbreviation === null || abbreviation === offset || (abbreviation === "GMT" && offset === "UTC") ? offset : joinDisplayParts([abbreviation, offset]);
}

/** "Thu 2:00 AM EST"; without the weekday or the zone when asked. */
export function clipTime(ms: number, zone: string, options: { weekday?: boolean; zone?: boolean } = {}): string {
  const parts: string[] = [];
  if (options.weekday !== false) parts.push(weekdayShort(wallClock(ms, zone).weekday));
  parts.push(timeLabel(ms, zone));
  if (options.zone !== false) parts.push(zoneShortName(ms, zone));
  return parts.join(" ");
}

/** " · every 6 hours" for a repeat; nothing otherwise. */
export const repeatSuffix = (job: TimelineJob): string => (job.kind === "interval" && job.repeatMs !== null ? ` · ${intervalDescription(job.repeatMs)}` : "");

/** Line two (kind and exact time) and line three (estimated run window) of a scheduled clip. */
export function clipLines(job: TimelineJob, start: number, zone: string): { when: string; run: string } {
  if (job.build !== undefined) return { when: joinDisplayParts([buildStateText(job.build), job.build.who]), run: buildTimesText(job, start, zone) };
  const action = job.actionLabel === null ? "" : ` · ${job.actionLabel}`;
  const when = joinDisplayParts([`${KIND_INFO[job.kind].label}${repeatSuffix(job)}${action}`, clipTime(start, zone)]);
  const short = { weekday: false, zone: false };
  const run = job.expectedMs > 0 ? `Run ≈ ${clipTime(start, zone, short)} – ${clipTime(start + job.expectedMs, zone, short)}` : "Instant";
  return { when, run };
}

/** Line two (outcome and time) and line three (what happened) of a past run. */
export function historyLines(clip: TimelineClip, outcome: TimelineOutcome, zone: string): { when: string; run: string } {
  return { when: joinDisplayParts([OUTCOME_INFO[outcome].label, clipTime(clip.start, zone)]), run: clip.job.detail === "" ? OUTCOME_INFO[outcome].explanation : clip.job.detail };
}

/** A report's clock in words: "daily at 2:00 AM", "weekly on Mon at 9:00 AM" (on the Mac's clock). */
export function cronDescription(cron: NonNullable<TimelineJob["cron"]>): string {
  const time = timeLabel(Date.UTC(2000, 0, 1, Math.floor(cron.atMinute / 60), cron.atMinute % 60), "UTC");
  return cron.weekday === null ? `daily at ${time}` : `weekly on ${weekdayShort(cron.weekday)} at ${time}`;
}

/** The status line after a drop (FQ): "<title> next runs Thu 2:00 AM EST." or "<title> now runs daily at 2:00 AM EST." */
export function movedStatus(job: TimelineJob, move: TimelineMove, zone: string): string {
  if (move.type === "fire") return `${job.title} next runs ${clipTime(move.fireAt, zone)}.`;
  const when = clipTime(move.at, zone, { weekday: false });
  return move.weekday === null ? `${job.title} now runs daily at ${when}.` : `${job.title} now runs weekly on ${weekdayShort(wallClock(move.at, zone).weekday)} at ${when}.`;
}

/** The accessibility label FQ gives a clip. */
export function clipAccessibilityLabel(clip: TimelineClip, lines: { when: string; run: string }): string {
  return clip.outcome !== null ? `${clip.job.title}, ${OUTCOME_INFO[clip.outcome].label.toLowerCase()}, ${lines.when}` : `${clip.job.title}, ${lines.when}, ${lines.run}`;
}
export const clipAccessibilityHint = (job: TimelineJob): string => (job.movable ? "Drag to retime. Activate to select and see details." : "Read-only. Activate for details.");

/** For the ruler: the day mark's label and a tick's time label. */
export const rulerLabel = (mark: RulerMark, zone: string): string => (mark.isDay ? dayLabel(mark.at, zone) : timeLabel(mark.at, zone));
