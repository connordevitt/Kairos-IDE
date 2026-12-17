// KAI-128 lane 4: the desktop's side of kairosd's schedule.* methods (packages/ksp/schema/ksp/v1/
// schedules.schema.json), which port Focus Queue's scheduled launches and existing-agent resumes
// (LaunchScheduler.swift, ScheduledAgentResume.swift). Each call is a thin KSP request that returns
// an Outcome, as api/reports.ts does, so the model and tests drive it with a fake bridge.
import type { KairosBridge } from "../bridge.js";
import { scheduleBody, type ReportKind, type ReportSchedule } from "./reports.js";
import type { Build, Outcome, Schedule, ScheduleRun } from "../schedule/contract.js";
import { uuidv7 } from "../uuid.js";
import { remoteHost } from "@kairos/domain/host";

/**
 * schedule.list's bounds. The Rust relay closes the app's whole control connection for any frame
 * over 262,144 bytes (src-tauri/src/ksp/frame.rs), and kairosd caps nothing the caller leaves out.
 * Measured on the schema's shapes (KAI-128 lane 4 log): a Schedule is 1,445 bytes of JSON with a
 * 600-character prompt and 2,486 with every string at its maximum; a run is 422 typical, 1,014 at
 * most. The brief's 200 / 150 / 600 come to about 352 KB typical and 649 KB worst, over the cap. At
 * 60 / 80 / 300 the worst case (every field full) is 60 × 2,186 + 80 × 1,014 = 212,280 bytes, and a
 * typical answer about 100 KB. The page shows `truncated` when more schedules matched.
 */
export const LIST_PARAMS = { limit: 60, runs_limit: 80, prompt_chars: 300 } as const;
/** The relay's control-frame cap (src-tauri/src/ksp/frame.rs MAX_CONTROL_BODY). */
export const RELAY_FRAME_MAX = 262_144;

/** Report runs the timeline reads to find scheduled ones from the last 2 days. */
export const REPORT_RUNS_LIMIT = 50;

/** Codes that say this kairosd has no schedule.* handlers (older than KAI-128). */
export const UNSUPPORTED_CODES: readonly string[] = ["E_UNKNOWN_TYPE"];

/** A KSP failure as a sentence for the page. Calls never throw into React; they return this. */
export function scheduleErrorText(error: unknown): string {
  const code = codeOf(error);
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case "E_UNKNOWN_TYPE": return "This kairosd has no schedules. Update Kairos to use them.";
    case "E_IPC_DENIED": return "This Kairos app does not pass schedule requests to kairosd yet. Update Kairos to use them.";
    case "E_ROLE_FORBIDDEN": case "E_ACCESS_LEVEL": case "E_READ_ONLY": return `This connection cannot change schedules. Use the Kairos app on this ${remoteHost()}.`;
    case "E_CONFLICT": return `The schedule already ran or changed: ${message}`;
    case "E_INVALID_ARGUMENT": return `kairosd refused the request: ${message}`;
    case "E_DAEMON_UNAVAILABLE": return `Kairos is not connected to kairosd: ${message}`;
    case "E_NOT_FOUND": return `Not found: ${message}`;
    default: return message === "" ? "The request failed." : message;
  }
}

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";

async function attempt<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (error) {
    return { ok: false, error: scheduleErrorText(error), code: codeOf(error) };
  }
}

/** RFC 3339 UTC with milliseconds, as every KSP time is. */
export const kspTime = (ms: number): string => new Date(ms).toISOString();

export type ScheduleList = { schedules: Schedule[]; runs: ScheduleRun[]; builds: Build[]; now: string | null; truncated: boolean };

export const listSchedules = (bridge: KairosBridge): Promise<Outcome<ScheduleList>> =>
  attempt(async () => {
    const out = await bridge.ksp.call("schedule.list", { ...LIST_PARAMS });
    return {
      schedules: (out["schedules"] ?? []) as Schedule[],
      runs: (out["runs"] ?? []) as ScheduleRun[],
      builds: (out["builds"] ?? []) as Build[],
      now: typeof out["now"] === "string" ? out["now"] : null,
      truncated: out["truncated"] === true,
    };
  });

/** What New Task schedules: schedules.schema.json ScheduleLaunchInput. */
export type LaunchInput = {
  task_id: string;
  title: string;
  prompt: string;
  fire_at: string;
  repeat_every_ms: number | null;
  provider: string;
  provider_options: Record<string, unknown>;
};

export function addLaunchBody(commandId: string, input: LaunchInput): Record<string, unknown> {
  return { command_id: commandId, schedule: { action: "launch", ...input } };
}

export const addLaunch = (bridge: KairosBridge, input: LaunchInput): Promise<Outcome<Schedule>> =>
  attempt(async () => (await bridge.ksp.call("schedule.add", addLaunchBody(uuidv7(), input)))["schedule"] as Schedule);

export const cancelBody = (commandId: string, scheduleId: string): Record<string, unknown> => ({ command_id: commandId, schedule_id: scheduleId });

export const cancelSchedule = (bridge: KairosBridge, scheduleId: string): Promise<Outcome<Schedule>> =>
  attempt(async () => (await bridge.ksp.call("schedule.cancel", cancelBody(uuidv7(), scheduleId)))["schedule"] as Schedule);

export const retimeBody = (commandId: string, scheduleId: string, fireAtMs: number): Record<string, unknown> =>
  ({ command_id: commandId, schedule_id: scheduleId, fire_at: kspTime(fireAtMs) });

export const retimeSchedule = (bridge: KairosBridge, scheduleId: string, fireAtMs: number): Promise<Outcome<Schedule>> =>
  attempt(async () => (await bridge.ksp.call("schedule.retime", retimeBody(uuidv7(), scheduleId, fireAtMs)))["schedule"] as Schedule);

/**
 * report.schedule_set for a dragged report clip: the same body Settings › Reports sends
 * (reports.ts scheduleBody) with the schedule's own kind and cadence, the new time of day, and the
 * weekday when weekly. `enabled` is left out, so kairosd keeps it.
 */
export function reportRetimeBody(commandId: string, existing: Pick<ReportSchedule, "id" | "kind" | "cadence" | "weekday">, atMinute: number, weekday: number | null): Record<string, unknown> {
  return {
    command_id: commandId,
    schedule: scheduleBody(existing.kind as ReportKind, existing.id, { cadence: existing.cadence, at_minute: atMinute, weekday: existing.cadence === "weekly" ? (weekday ?? existing.weekday) : null }),
  };
}

export const retimeReportSchedule = (bridge: KairosBridge, existing: ReportSchedule, atMinute: number, weekday: number | null): Promise<Outcome<ReportSchedule>> =>
  attempt(async () => (await bridge.ksp.call("report.schedule_set", reportRetimeBody(uuidv7(), existing, atMinute, weekday)))["schedule"] as ReportSchedule);
