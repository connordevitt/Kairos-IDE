// KAI-128 lane 1: the Schedules group in kairosd (M8 section 3.7, schedules.schema.json). Focus
// Queue's scheduled launches and existing-agent resumes, stored in kairos.db (migration 0020) and
// fired by kairosd on its own clock. Mutations follow M4 section 7 like Reports: replay first, then
// the state change, its schedule.updated event, and its receipt in one storage command.
//
// Firing (one timer to the earliest pending fire_at, capped at 60 s):
// - schedule.claim_due, in one transaction, claims (or expires) every due resume and advances (or
//   completes) every due launch, recording each run `interrupted` until it finishes. Only then do
//   side effects run, so nothing is ever relaunched or resent: a claimed resume is never eligible
//   again, and a launch carries the command_id recorded with its run, so a crash before the
//   outcome re-drives the same launch, which the launch pipeline replays or joins.
// - Work runs off the control loop at P3 (master plan 5.4): one fire at a time, every error caught
//   and traced. A bad row is finished `failed` with a detail and never stops the loop.
// - KAI-156: a launch window makes a late fire skip or move to the next day (store.ts late), and a
//   command schedule (provider generic) runs its argv as a generic session; each pass also checks
//   the command runs still running and records the exit and output tail of every session that ended.
import { isAbsolute } from "node:path";
import { mkdirSync } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { inputHash, kspError, KSP_LIMITS, type Role } from "@kairos/ksp/ksp";
import { DomainError } from "@kairos/domain";
import { isNodeName } from "@kairos/remote";
import { isProviderPermissionMode, permissionModes } from "@kairos/domain/agent-permissions";
import {
  ARGV_PROMPT_PROVIDERS,
  SCHEDULE_FIRE_SKEW_MS,
  SCHEDULE_REFUSE_CLOSED_TASKS,
  SCHEDULE_REPEAT_MAX_MS,
  SCHEDULE_REPEAT_MIN_MS,
  SCHEDULE_TEXT,
  SCHEDULE_TIMER_CAP_MS,
  SCHEDULED_LAUNCH_PROVIDERS,
  SCHEDULE_COMMAND_POLL_MS,
  SCHEDULE_COMMAND_PROVIDER,
  SCHEDULE_ON_LATE,
  SCHEDULE_WINDOW_MAX_MS,
  SCHEDULE_WINDOW_MIN_MS,
  commandLine,
  commandProblem,
  commandText,
  isFutureFire,
  isLiveSessionState,
  outputTail,
  startArgsProblem,
  type CommandOptions,
} from "@kairos/domain/schedule";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import { runOf, scheduleOf, type Fire, type OpenLaunch, type RunningCommand, type RunView, type ScheduleView, type TargetState } from "./store.js";
import { DRAFT_REASON, NOT_READY_REASON, type DeliveryMode } from "./deliver.js";
import type { Build } from "./builds.js";

/** KAI-159: how soon a resume whose agent was busy checks readiness again (the check itself waits up to 15 s). */
export const SCHEDULE_READY_RECHECK_MS = 5_000;
import { idleExitProblem } from "../launch/idle-exit.js";
import { environmentProblem } from "../launch/project-workspace.js";

export interface ScheduleStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<unknown>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** What a delivery attempt ended as. `unknown`: bytes may have reached the session, so it is never retried. */
export type DeliveryResult = { outcome: "sent" } | { outcome: "not_sent"; reason: string } | { outcome: "unknown"; reason: string };

export interface DeliveryRequest {
  schedule_id: string;
  session_id: string;
  runtime_epoch: number;
  provider: string;
  /** resume: an existing agent's live session; launch: a Kimi launch's first prompt (deliver.ts readinessFor). */
  mode: DeliveryMode;
  text: string;
  /** KAI-240: end the attempt at the first sight of a draft in the input box, so the wait shows at once. */
  stop_at_draft?: boolean;
  /** Re-validates the whole target right before the first byte (Focus Queue authorizeFinalSubmission); a reason refuses. */
  authorize(): Promise<string | null>;
  /** KAI-240: saves that typing starts, before the first byte; `schedule.recover` then never sends it again. */
  starting?(): Promise<void>;
}

export interface ScheduleServiceOptions {
  storage: ScheduleStorage;
  now?: () => number;
  trace?: (event: string, detail: Record<string, unknown>) => void;
  /** session.create's provider path inside kairosd (daemon.ts sessionCreate), role cli. */
  createSession(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** KAI-156 lane H: launch options the installed CLI cannot honor (pipeline optionWarnings). Absent: none are reported. */
  optionWarnings?(provider: string, options: Record<string, unknown>): Promise<string[]>;
  /** KAI-240: why prompts do not reach this agent's live session (launch/hooks-off.ts). Absent: never checked. */
  hooksOff?(agentId: string): Promise<{ messages: "none" | "after_turn"; text: string; command: string | null } | null>;
  /** Best effort, as `kairos session create --prompt` does: the first prompt names the new agent. */
  recordPrompt?(input: { task_id: string; agent_id: string; prompt: string }): Promise<void>;
  /** Types a prompt into a live session under kairosd's own lease (daemon.ts deliverPrompt). Absent: resumes and pasted-prompt launches are refused at add time. */
  deliver?: ((request: DeliveryRequest) => Promise<DeliveryResult>) | null;
  /** False until kairosd is ready and launch recovery ran; a fire waits for the next tick. */
  live?: () => boolean;
  /** Pushes new events to subscribers now (EventHub.notify) after a timer-driven write. */
  notify?: () => void;
  /** false disables the timer (tests drive `runDue`). */
  timers?: boolean;
  /** How long `createSession` may answer E_IN_PROGRESS before the run is left for the next start. */
  launchJoinAttempts?: number;
  /** KAI-156: the IANA zone a next-day move keeps the local time in (default: this process's). */
  timeZone?: string;
  /** KAI-156: where command runs write their script(1) logs; null runs commands without one (tests). */
  commandLogDir?: string | null;
  /** KAI-246: this Mac's heavy builds, running then waiting. Absent: schedule.list has no builds. */
  builds?: (() => Promise<Build[]>) | null;
}

export interface ScheduleService {
  list(body: Record<string, unknown>): Promise<object>;
  add(body: Record<string, unknown>, role: Role): Promise<object>;
  cancel(body: Record<string, unknown>, role: Role): Promise<object>;
  retime(body: Record<string, unknown>, role: Role): Promise<object>;
  /** Prunes, re-drives launches left without an outcome, fires what is due, arms the timer. Never throws. */
  start(): Promise<void>;
  /** Fires every due schedule now (the timer calls this); answers how many fired. */
  runDue(): Promise<number>;
  /** Waits for in-flight fires (tests). */
  idle(): Promise<void>;
  close(): Promise<void>;
}

/** schedule.list stops adding rows past this many encoded bytes (the relay closes on a frame over 256 KiB). */
export const SCHEDULE_LIST_BYTE_BUDGET = 200_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const KNOWN_PROVIDERS = ["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "grok", "opencode", "generic"];
const ROLES = ["engineering", "orchestrator"];

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));

export function scheduleFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown>; name?: string };
  if (error instanceof DomainError || (e.name === "DomainError" && typeof e.code === "string")) return failWith(kspError(e.code as string, e.message ?? "refused", e.details));
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code, e.message ?? "refused", e.details));
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the schedule command", e.details));
  throw error;
}

const message = (error: unknown): string => {
  if (error instanceof KspFailure) return `${error.error.code}: ${error.error.message}`;
  return String((error as Error)?.message ?? error);
};
const uuid = (value: unknown, field: string): string => (typeof value === "string" && UUID.test(value) ? value : invalid(`${field} must be a lowercase UUID`, { field }));
function time(value: unknown, field: string): number {
  const ms = typeof value === "string" && RFC3339.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) ? ms : invalid(`${field} must be an RFC 3339 time`, { field });
}
function text(value: unknown, field: string, max: number): string {
  if (typeof value !== "string" || !/\S/.test(value) || [...value].length > max) invalid(`${field} must be nonblank text of at most ${max} characters`, { field });
  return value as string;
}
function optionalRevision(value: unknown): number | null {
  if (value === undefined) return null;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : invalid("revision must be a non-negative integer", { field: "revision" });
}

/** A launch's provider options, checked now so a bad option fails at add time, not at 2 AM. */
function launchOptions(provider: string, raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return invalid("provider_options must be an object", { field: "provider_options" });
  const o = raw as Record<string, unknown>;
  if (o["start_args"] !== undefined) invalid(SCHEDULE_TEXT.startArgsGiven, { field: "provider_options.start_args" });
  if (o["binary"] !== undefined) invalid(SCHEDULE_TEXT.binaryGiven, { field: "provider_options.binary" });
  const argv = o["argv"];
  if (argv !== undefined && (!Array.isArray(argv) || argv.some((a) => typeof a !== "string" || a.includes("\0")))) invalid("provider_options.argv must be an array of strings without NUL", { field: "provider_options.argv" });
  if (o["permissions"] !== undefined && !isProviderPermissionMode(provider, o["permissions"])) invalid(`provider_options.permissions must be one of ${permissionModes(provider).join(", ")}`, { field: "provider_options.permissions" });
  if (o["role"] !== undefined && !ROLES.includes(o["role"] as string)) invalid(`provider_options.role must be one of ${ROLES.join(", ")}`, { field: "provider_options.role" });
  if (o["codex_home"] !== undefined && (provider !== "codex" || typeof o["codex_home"] !== "string" || !isAbsolute(o["codex_home"] as string))) {
    invalid("provider_options.codex_home is an absolute path, for provider codex only", { field: "provider_options.codex_home" });
  }
  // KAI-156 lane E: the same check session.create makes, so a bad value fails now, not at fire time.
  const idleProblem = idleExitProblem(o["idle_exit_minutes"]);
  if (idleProblem !== null) invalid(`provider_options.${idleProblem}`, { field: "provider_options.idle_exit_minutes" });
  // KAI-327: where the agent will work; the folder itself is checked when the launch fires.
  const environment = environmentProblem(o);
  if (environment !== null) invalid(`provider_options.${environment.message}`, { field: `provider_options.${environment.field}` });
  // KAI-191: the check session.create makes when the launch fires.
  if (o["node"] !== undefined && !isNodeName(o["node"])) invalid("provider_options.node must be a Host name from ~/.ssh/config", { field: "provider_options.node" });
  return o;
}

type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };

/** The last 16 KiB of a command's log as plain text; empty when it cannot be read. */
async function readTail(path: string): Promise<string> {
  try {
    const handle = await open(path, "r");
    try {
      const size = (await handle.stat()).size;
      const length = Math.min(size, 16 * 1024);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      return outputTail(buffer.toString("utf8"));
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

/** What a pass fired, and its messages still on their way. */
interface Fired { launches: number; sent: Promise<number>[] }
const NOTHING_FIRED: Fired = { launches: 0, sent: [] };
interface Claimed { launches: Fire[]; resumes: Fire[]; expired: number; skipped: number }

export function createScheduleService(o: ScheduleServiceOptions): ScheduleService {
  const now = o.now ?? Date.now;
  const zone = o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const trace = o.trace ?? (() => {});
  const live = o.live ?? (() => true);
  const notify = o.notify ?? (() => {});
  const joinAttempts = o.launchJoinAttempts ?? 20;
  let timer: NodeJS.Timeout | null = null;
  let arming = 0;
  let closed = false;
  // One fire pass at a time; a tick that arrives mid-pass runs once more after it. A pass does not wait
  // for its messages (KAI-240): `sending` holds each session one is being sent to.
  let firing: Promise<Fired> | null = null;
  let again = false;
  const sending = new Set<string>();
  const background = new Set<Promise<unknown>>();

  const locks = new Map<string, Promise<void>>();
  async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    locks.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === next) locks.delete(key);
    }
  }
  const receiptRow = (id: string) => o.storage.query<ReceiptRow | null>("schedule.receipt", { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): Record<string, unknown> {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /** M4 section 7 for one schedule Mutation (the Reports pattern): replay, prepare, commit, then `after` once. */
  async function receipted(type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, prepare: () => Promise<{ name: string; args: unknown }> | { name: string; args: unknown }): Promise<object> {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
    const body = Object.fromEntries(fields.filter((f) => raw[f] !== undefined).map((f) => [f, raw[f]]));
    const meta: CommandMeta = { command_id: commandId, command_type: type, input_hash: inputHash(body), client_role: role };
    return withLock(commandId, async () => {
      try {
        const prior = await receiptRow(commandId);
        if (prior !== null) return answer(prior, meta, true);
        const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
        const at = now();
        if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
        if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
        const { name, args } = await prepare();
        let outcome: CommandOutcome;
        try {
          outcome = await o.storage.command(name, args, meta);
        } catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          const committed = await receiptRow(commandId);
          if (committed !== null) return answer(committed, meta, true);
          throw error;
        }
        if (!("result" in outcome)) throw new Error(`${type} must commit an ordinary receipt`);
        const row = await receiptRow(commandId);
        if (row === null) throw new Error(`${type} committed without its receipt`);
        const result = answer(row, meta, outcome.replayed);
        if (!outcome.replayed) void arm().catch(() => undefined);
        return result;
      } catch (error) {
        return scheduleFailure(error);
      }
    });
  }

  function parseAdd(raw: Record<string, unknown>): Record<string, unknown> {
    const s = raw["schedule"];
    if (typeof s !== "object" || s === null || Array.isArray(s)) return invalid("schedule must be an object", { field: "schedule" });
    const input = s as Record<string, unknown>;
    const action = input["action"];
    if (action !== "launch" && action !== "resume") return invalid("schedule.action must be launch or resume", { field: "schedule.action" });
    const taskId = uuid(input["task_id"], "schedule.task_id");
    const title = text(input["title"], "schedule.title", 120);
    // KAI-156: a command schedule (launch, provider generic) has no prompt; it stores its command line.
    const command = action === "launch" && input["provider"] === SCHEDULE_COMMAND_PROVIDER;
    if (command && input["prompt"] !== undefined) invalid(SCHEDULE_TEXT.commandTakesNoPrompt, { field: "schedule.prompt" });
    let commandOptions: CommandOptions | null = null;
    if (command) {
      const problem = commandProblem(input["provider_options"], process.platform);
      if (problem !== null) invalid(problem, { field: "schedule.provider_options" });
      const o = input["provider_options"] as Record<string, unknown>;
      commandOptions = { argv: [...(o["argv"] as string[])], ...(typeof o["cwd"] === "string" ? { cwd: o["cwd"] } : {}) };
    }
    const prompt = commandOptions !== null ? commandLine(commandOptions) : text(input["prompt"], "schedule.prompt", 20_000);
    if ([...prompt].length > 20_000) invalid("the command line must be at most 20000 characters", { field: "schedule.provider_options" });
    const fireAt = time(input["fire_at"], "schedule.fire_at");
    const at = now();
    if (!isFutureFire(fireAt, at)) invalid(SCHEDULE_TEXT.fireInPast(new Date(fireAt).toISOString()), { field: "schedule.fire_at" });
    const common = { action, task_id: taskId, title, prompt, fire_at: fireAt, now: at, refuse_closed: SCHEDULE_REFUSE_CLOSED_TASKS };
    if (action === "resume" && (input["window_end"] !== undefined || input["on_late"] !== undefined)) invalid("a resume has --latest-at, not a launch window", { field: "schedule.window_end" });
    if (action === "launch") {
      const provider = input["provider"];
      if (typeof provider !== "string" || !KNOWN_PROVIDERS.includes(provider)) return invalid(`schedule.provider must be one of ${KNOWN_PROVIDERS.join(", ")}`, { field: "schedule.provider" });
      const every = input["repeat_every_ms"] ?? null;
      if (every !== null && (!Number.isSafeInteger(every) || (every as number) < SCHEDULE_REPEAT_MIN_MS || (every as number) > SCHEDULE_REPEAT_MAX_MS)) {
        invalid("schedule.repeat_every_ms must be 1 minute to 31 days, in milliseconds", { field: "schedule.repeat_every_ms" });
      }
      const window = launchWindow(input, fireAt, every as number | null);
      if (commandOptions !== null) {
        return { ...common, provider, provider_options_json: JSON.stringify(commandOptions), repeat_every_ms: every, expires_at: null, agent_id: null, ...window };
      }
      if (!SCHEDULED_LAUNCH_PROVIDERS.includes(provider)) invalid(SCHEDULE_TEXT.providerNotSchedulable(provider), { field: "schedule.provider" });
      const options = launchOptions(provider, input["provider_options"]);
      if (ARGV_PROMPT_PROVIDERS.includes(provider)) {
        const problem = startArgsProblem(prompt, provider);
        if (problem !== null) invalid(problem, { field: "schedule.prompt" });
      } else {
        // Pasted into the TUI once it is ready (deliver.ts): only with kairosd's own input path.
        if (o.deliver == null) invalid(SCHEDULE_TEXT.providerNotSchedulable(provider), { field: "schedule.provider" });
        if (prompt.includes("\0")) invalid(SCHEDULE_TEXT.promptHasNul, { field: "schedule.prompt" });
      }
      return { ...common, provider, provider_options_json: JSON.stringify(options), repeat_every_ms: every, expires_at: null, agent_id: null, ...window };
    }
    const agentId = uuid(input["agent_id"], "schedule.agent_id");
    const expiresAt = time(input["expires_at"], "schedule.expires_at");
    if (expiresAt < fireAt) invalid(SCHEDULE_TEXT.expiresBeforeFire, { field: "schedule.expires_at" });
    if (o.deliver == null) failWith(kspError("E_RESUME_NOT_AVAILABLE", SCHEDULE_TEXT.resumeUnavailable));
    if (prompt.includes("\0")) invalid(SCHEDULE_TEXT.promptHasNul, { field: "schedule.prompt" });
    return { ...common, provider: null, provider_options_json: null, repeat_every_ms: null, expires_at: expiresAt, agent_id: agentId };
  }

  /** KAI-156: a launch's window as stored (length and on_late), checked now. */
  function launchWindow(input: Record<string, unknown>, fireAt: number, every: number | null): { window_ms: number | null; on_late: string | null } {
    const end = input["window_end"];
    const onLate = input["on_late"];
    if (end === undefined || end === null) {
      if (onLate !== undefined && onLate !== null) invalid("schedule.on_late needs schedule.window_end", { field: "schedule.on_late" });
      return { window_ms: null, on_late: null };
    }
    const windowMs = time(end, "schedule.window_end") - fireAt;
    if (windowMs < SCHEDULE_WINDOW_MIN_MS || windowMs > SCHEDULE_WINDOW_MAX_MS) invalid("schedule.window_end must be 1 minute to 31 days after fire_at", { field: "schedule.window_end" });
    if (every !== null && windowMs > every) invalid("a repeating launch's window must be no longer than its interval", { field: "schedule.window_end" });
    const late = onLate === undefined || onLate === null ? "skip" : onLate;
    if (!(SCHEDULE_ON_LATE as readonly unknown[]).includes(late)) invalid(`schedule.on_late must be one of ${SCHEDULE_ON_LATE.join(", ")}`, { field: "schedule.on_late" });
    if (late === "next_day" && every !== null) invalid("schedule.on_late next_day is for a one-shot launch; a repeating launch skips a late occurrence and fires at its next one", { field: "schedule.on_late" });
    return { window_ms: windowMs, on_late: late as string };
  }

  // ---------------------------------------------------------------- firing

  async function arm(): Promise<void> {
    if (closed || o.timers === false) return;
    const turn = (arming += 1);
    const { fire_at, running } = await o.storage.query<{ fire_at: number | null; running?: number }>("schedule.next_due", { held: [...sending] });
    if (closed || turn !== arming) return; // a later call saw newer rows
    if (timer !== null) clearTimeout(timer);
    timer = null;
    // Capped, so a sleeping Mac, a clock change, or a not-yet-ready kairosd is caught within a minute;
    // while a command runs (KAI-156), its exit is checked every few seconds.
    const cap = (running ?? 0) > 0 ? SCHEDULE_COMMAND_POLL_MS : SCHEDULE_TIMER_CAP_MS;
    const wait = fire_at === null ? cap : Math.min(Math.max(fire_at - now(), 0), cap);
    timer = setTimeout(() => {
      timer = null;
      void fireDue()
        .catch((e: unknown) => trace("schedule.fire_failed", { message: message(e).slice(0, 300) }))
        .finally(() => void arm().catch((e: unknown) => trace("schedule.arm_failed", { message: message(e).slice(0, 300) })));
    }, Math.min(wait, 2 ** 31 - 1));
    timer.unref();
  }

  /** `interrupted` (a launch whose pasted prompt may have been typed): the run keeps that outcome and is never re-driven. */
  async function finish(fire: { schedule_id: string; run_id: string }, outcome: "completed" | "failed" | "interrupted", detail: string, agentId?: string | null, sessionId?: string | null): Promise<void> {
    try {
      await o.storage.apply("schedule.finish", { id: fire.schedule_id, run_id: fire.run_id, outcome, detail, agent_id: agentId ?? null, session_id: sessionId ?? null, now: now() });
      notify();
    } catch (e) {
      trace("schedule.finish_failed", { schedule_id: fire.schedule_id, run_id: fire.run_id, message: message(e).slice(0, 300) });
    }
  }

  /** Sends the launch with the run's command_id; E_IN_PROGRESS joins the same launch again, a refusal fails the run. */
  async function driveLaunch(run: { schedule_id: string | null; run_id: string; task_key: string | null; provider: string; prompt: string | null }, body: Record<string, unknown>): Promise<void> {
    const ids = { schedule_id: run.schedule_id ?? "", run_id: run.run_id };
    for (let attempt = 0; attempt < joinAttempts && !closed; attempt += 1) {
      let result: Record<string, unknown>;
      try {
        result = await o.createSession(body);
      } catch (e) {
        if (e instanceof KspFailure && (e.error.code === "E_IN_PROGRESS" || e.error.code === "E_NOT_READY")) {
          trace("schedule.launch_waiting", { ...ids, code: e.error.code, attempt });
          if (e.error.code === "E_NOT_READY") await new Promise((resolve) => setTimeout(resolve, 5_000).unref());
          continue;
        }
        trace("schedule.launch_failed", { ...ids, message: message(e).slice(0, 300) });
        await finish(ids, "failed", SCHEDULE_TEXT.launchFailed(message(e)));
        return;
      }
      const agentId = typeof result["agent_id"] === "string" ? result["agent_id"] : null;
      trace("schedule.launched", { ...ids, agent_id: agentId, session_id: result["session_id"] ?? null });
      if (run.provider === SCHEDULE_COMMAND_PROVIDER) {
        // KAI-156: the command runs; the run records its exit when the session ends (settleCommands).
        const sessionId = typeof result["session_id"] === "string" ? result["session_id"] : null;
        let line = run.prompt;
        if (line === null && run.schedule_id !== null) line = (await o.storage.query<ScheduleView | null>("schedule.get", { id: run.schedule_id }).catch(() => null))?.prompt ?? null;
        await finish(ids, "completed", commandText.started(run.task_key ?? String(body["task_id"]), line ?? "the scheduled command"), agentId, sessionId);
        if (sessionId === null) trace("schedule.command_unwatched", { ...ids, agent_id: agentId });
        return;
      }
      if (ARGV_PROMPT_PROVIDERS.includes(run.provider)) await finish(ids, "completed", SCHEDULE_TEXT.launched(run.provider, run.task_key ?? String(body["task_id"])), agentId);
      else await deliverLaunchPrompt(run, body, result, agentId);
      if (agentId !== null && run.prompt !== null && o.recordPrompt !== undefined && result["created"] === true) {
        await o.recordPrompt({ task_id: String(body["task_id"]), agent_id: agentId, prompt: run.prompt }).catch((e: unknown) => trace("schedule.prompt_record_failed", { ...ids, message: message(e).slice(0, 300) }));
      }
      return;
    }
    // Still in progress: the run stays `interrupted` with its command_id, and the next start joins it.
    trace("schedule.launch_unsettled", ids);
  }

  /**
   * KAI-128 lane 5: a launch whose provider takes no argv prompt (Kimi) gets it pasted once the new
   * TUI is ready, under kairosd's own lease. A launch the pipeline answers from an earlier receipt
   * (`replayed`, a re-drive after a stop) may already have had its prompt typed, so it is never sent
   * again: the run stays `interrupted`. Every outcome finishes the run, so start never re-drives it.
   */
  async function deliverLaunchPrompt(run: { schedule_id: string | null; run_id: string; task_key: string | null; provider: string; prompt: string | null }, body: Record<string, unknown>, result: Record<string, unknown>, agentId: string | null): Promise<void> {
    const ids = { schedule_id: run.schedule_id ?? "", run_id: run.run_id };
    const key = run.task_key ?? String(body["task_id"]);
    const sessionId = result["session_id"];
    const epoch = result["runtime_epoch"];
    const replayed = (result["receipt"] as { replayed?: unknown } | undefined)?.replayed === true;
    if (replayed) {
      trace("schedule.launch_prompt_unknown", { ...ids, agent_id: agentId, reason: "the launch was answered from an earlier receipt" });
      return finish(ids, "interrupted", SCHEDULE_TEXT.launchPromptUnknown(run.provider, key), agentId);
    }
    let prompt = run.prompt;
    if (prompt === null && run.schedule_id !== null) prompt = (await o.storage.query<ScheduleView | null>("schedule.get", { id: run.schedule_id }).catch(() => null))?.prompt ?? null;
    if (agentId === null || typeof sessionId !== "string" || !Number.isSafeInteger(epoch)) return finish(ids, "failed", SCHEDULE_TEXT.launchPromptNotSent(run.provider, key, "the launch named no session."), agentId);
    if (prompt === null) return finish(ids, "failed", SCHEDULE_TEXT.launchPromptNotSent(run.provider, key, "the schedule was removed before its prompt could be sent."), agentId);
    if (o.deliver == null) return finish(ids, "failed", SCHEDULE_TEXT.launchPromptNotSent(run.provider, key, "this kairosd cannot type into a live session."), agentId);
    const taskId = String(body["task_id"]);
    let outcome: DeliveryResult;
    try {
      outcome = await o.deliver({
        schedule_id: run.schedule_id ?? run.run_id,
        session_id: sessionId,
        runtime_epoch: epoch as number,
        provider: run.provider,
        mode: "launch",
        text: prompt,
        authorize: () => launchTargetProblem(taskId, agentId, sessionId, epoch as number),
      });
    } catch (e) {
      outcome = { outcome: "unknown", reason: message(e) };
    }
    trace("schedule.launch_prompt", { ...ids, agent_id: agentId, outcome: outcome.outcome, ...(outcome.outcome === "sent" ? {} : { reason: outcome.reason.slice(0, 300) }) });
    if (outcome.outcome === "sent") return finish(ids, "completed", SCHEDULE_TEXT.launched(run.provider, key), agentId);
    if (outcome.outcome === "not_sent") return finish(ids, "failed", SCHEDULE_TEXT.launchPromptNotSent(run.provider, key, outcome.reason), agentId);
    return finish(ids, "interrupted", SCHEDULE_TEXT.launchPromptUnknown(run.provider, key), agentId);
  }

  /** The new agent's session, right before its first prompt: still this agent's, this generation, and live. */
  async function launchTargetProblem(taskId: string, agentId: string, sessionId: string, epoch: number): Promise<string | null> {
    const t = await o.storage.query<TargetState>("schedule.target", { task_id: taskId, agent_id: agentId, session_id: sessionId });
    if (t.agent === null || t.agent.task_id !== taskId) return `agent ${agentId} is no longer on its task.`;
    if (t.agent.resolution !== null) return `agent ${agentId} is ${t.agent.resolution}.`;
    if (t.session === null || t.session.agent_id !== agentId) return "the launched session is gone.";
    if (t.session.epoch !== epoch) return "the target changed: the session was resumed or relaunched before its prompt was sent.";
    if (t.session.ended !== null || t.session.exit_json !== null || t.session.terminating !== 0 || !isLiveSessionState(t.session.state)) return `the session is not live (${t.session.ended ?? t.session.state}).`;
    return null;
  }

  /** Focus Queue's authorizeFinalSubmission: the reason the pinned target no longer holds, or null. */
  async function targetProblem(s: ScheduleView): Promise<string | null> {
    // Focus Queue's .expired: nothing is dispatched after the latest delivery time, even mid-wait.
    if (s.expires_at !== null && now() > s.expires_at) return `the latest delivery time passed at ${new Date(s.expires_at).toISOString()}.`;
    const t = await o.storage.query<TargetState>("schedule.target", { task_id: s.task_id, agent_id: s.agent_id, session_id: s.session_id });
    if (t.task === null) return `task ${s.task_key} is no longer in this Kairos.`;
    if (t.agent === null || t.agent.task_id !== s.task_id) return `agent ${s.agent_id} is no longer on ${s.task_key}.`;
    if (t.agent.resolution !== null) return `agent ${s.agent_id} is ${t.agent.resolution}.`;
    if (t.agent.provider !== s.provider) return "the target changed: the agent's provider is different.";
    if (t.agent.provider_session_id !== s.provider_session_id) return "the target changed: the agent's provider session is different.";
    if (t.session === null || t.session.agent_id !== s.agent_id) return "the target changed: the pinned session is gone.";
    if (t.session.epoch !== s.runtime_epoch || t.session.runtime_id !== s.runtime_id) return "the target changed: the session was resumed or relaunched since this was scheduled.";
    if (t.session.workspace_path !== s.workspace_path) return "the target changed: the agent's workspace is different.";
    if (t.session.ended !== null || t.session.exit_json !== null || t.session.terminating !== 0 || !isLiveSessionState(t.session.state)) return `the session is not live (${t.session.ended ?? t.session.state}).`;
    return null;
  }

  async function fireResume(fire: Fire): Promise<void> {
    const s = fire.schedule;
    const ids = { schedule_id: s.id, run_id: fire.run_id };
    try {
      const problem = await targetProblem(s);
      if (problem !== null) return await finish(ids, "failed", SCHEDULE_TEXT.notSent(problem));
      if (o.deliver == null) return await finish(ids, "failed", SCHEDULE_TEXT.notSent("this kairosd cannot type into a live session."));
      const result = await o.deliver({
        schedule_id: s.id,
        session_id: s.session_id as string,
        runtime_epoch: s.runtime_epoch as number,
        provider: s.provider,
        mode: "resume",
        text: s.prompt,
        ...(s.outcome_detail === SCHEDULE_TEXT.waitingDraft ? {} : { stop_at_draft: true }),
        authorize: () => targetProblem(s),
        starting: async () => { await o.storage.apply("schedule.typing", { id: s.id }); },
      });
      if (result.outcome === "sent") return await finish(ids, "completed", SCHEDULE_TEXT.sent(s.provider, s.agent_title ?? (s.agent_id as string)));
      // KAI-159: a busy agent is not a failure: the schedule goes back to pending (due again at most
      // at its latest delivery time) and readiness is checked again, each check waiting up to
      // DELIVERY_READY_TIMEOUT_MS. claim_due expires it, unsent, once expires_at has passed.
      // KAI-240: a person's draft in the input box is waited for in the same way.
      const draft = result.outcome === "not_sent" && result.reason === DRAFT_REASON;
      if (result.outcome === "not_sent" && (draft || result.reason === NOT_READY_REASON) && s.expires_at !== null) {
        await o.storage.apply("schedule.requeue", { id: s.id, run_id: fire.run_id, fire_at: now() + SCHEDULE_READY_RECHECK_MS, now: now(), draft });
        trace("schedule.resume_not_ready", { ...ids, expires_at: s.expires_at, draft });
        notify();
        return;
      }
      if (result.outcome === "not_sent") return await finish(ids, "failed", SCHEDULE_TEXT.notSent(result.reason));
      // Bytes may have reached the session: it stays claimed (history: interrupted) and never retries.
      trace("schedule.resume_unknown", { ...ids, reason: result.reason.slice(0, 300) });
      // `starting` has marked it already, unless the deliverer never called it. A failure here must not read as "not sent".
      await o.storage.apply("schedule.typing", { id: s.id }).catch((e: unknown) => trace("schedule.mark_failed", { ...ids, message: message(e).slice(0, 300) }));
    } catch (e) {
      // A failure before delivery started is a clean `not sent`; the deliverer reports partial writes itself.
      trace("schedule.resume_failed", { ...ids, message: message(e).slice(0, 300) });
      await finish(ids, "failed", SCHEDULE_TEXT.notSent(message(e)));
    }
  }

  async function prune(): Promise<void> {
    try {
      const out = (await o.storage.apply("schedule.prune", { now: now() })) as { result: { schedules: number; runs: number; logs?: string[] } };
      const logs = out.result.logs ?? [];
      if (out.result.schedules + out.result.runs > 0) trace("schedule.pruned", { schedules: out.result.schedules, runs: out.result.runs, logs: logs.length });
      // Only kairosd's own logs (KAI-156): never a path outside the command log folder.
      for (const log of logs) if (typeof o.commandLogDir === "string" && log.startsWith(`${o.commandLogDir}/`)) await unlink(log).catch(() => undefined);
    } catch (e) {
      trace("schedule.prune_failed", { message: message(e).slice(0, 300) });
    }
  }

  async function claimDue(scope: { held: string[] } | { session: string }): Promise<Claimed> {
    return ((await o.storage.apply("schedule.claim_due", { now: now(), zone, log_dir: o.commandLogDir ?? null, ...scope })) as { result: Claimed }).result;
  }

  /** One session's due messages, one after another (two pastes never interleave). How many it claimed. */
  async function sendInOrder(session: string, first: Fire): Promise<number> {
    let count = 0;
    sending.add(session);
    try {
      for (let fire: Fire | undefined = first; fire !== undefined; fire = closed ? undefined : (await claimDue({ session })).resumes[0]) {
        count += 1;
        await fireResume(fire);
      }
    } finally {
      sending.delete(session);
    }
    await prune();
    notify();
    await arm(); // one may have come due since the last claim
    return count;
  }

  async function firePass(): Promise<Fired> {
    if (closed || !live()) return NOTHING_FIRED;
    const { launches, resumes, expired, skipped } = await claimDue({ held: [...sending] });
    if (launches.length + resumes.length + expired + skipped === 0) return NOTHING_FIRED;
    notify();
    trace("schedule.claimed", { launches: launches.length, resumes: resumes.length, expired, skipped });
    // KAI-159: sessions at once, so one busy agent's readiness wait does not hold up a message to
    // another agent, nor (KAI-240) the next pass.
    const sent = resumes.map((fire) => sendInOrder(fire.schedule.session_id ?? fire.schedule.id, fire));
    for (const work of sent) track(work);
    if (launches.some((f) => f.schedule.provider === SCHEDULE_COMMAND_PROVIDER) && typeof o.commandLogDir === "string") {
      try {
        mkdirSync(o.commandLogDir, { recursive: true, mode: 0o700 });
      } catch (e) {
        trace("schedule.command_log_dir_failed", { message: message(e).slice(0, 300) });
      }
    }
    for (const fire of launches) {
      const s = fire.schedule;
      try {
        await driveLaunch({ schedule_id: s.id, run_id: fire.run_id, task_key: s.task_key, provider: s.provider, prompt: s.prompt }, fire.launch as Record<string, unknown>);
      } catch (e) {
        trace("schedule.launch_failed", { schedule_id: s.id, run_id: fire.run_id, message: message(e).slice(0, 300) });
      }
    }
    await prune();
    notify();
    return { launches: launches.length, sent };
  }

  /** Claims and starts everything due. The messages it started may still be waiting for their agents (`sent`). */
  async function fireDue(): Promise<Fired> {
    if (firing !== null) {
      again = true;
      return firing;
    }
    const total: Fired = { launches: 0, sent: [] };
    const pass = (async () => {
      do {
        again = false;
        const fired = await firePass();
        total.launches += fired.launches;
        total.sent.push(...fired.sent);
        await settleCommands();
      } while (again && !closed);
      return total;
    })();
    firing = pass;
    try {
      return await pass;
    } finally {
      firing = null;
    }
  }

  /** fireDue, and every message it started answered. */
  async function runDue(): Promise<number> {
    const { launches, sent } = await fireDue();
    return (await Promise.all(sent)).reduce((sum, n) => sum + n, launches);
  }

  /**
   * KAI-156: every command run whose session has ended gets its exit code, signal, and output tail
   * (from its script(1) log). A session that is gone records an unknown exit. Never throws.
   */
  async function settleCommands(): Promise<void> {
    if (closed) return;
    let running: RunningCommand[];
    try {
      running = await o.storage.query<RunningCommand[]>("schedule.running_commands");
    } catch (e) {
      trace("schedule.command_check_failed", { message: message(e).slice(0, 300) });
      return;
    }
    let changed = false;
    for (const r of running) {
      const gone = !r.session_found;
      const ended = gone || r.ended !== null || r.exit_json !== null || r.state === "completed" || r.state === "cancelled";
      if (!ended) continue;
      try {
        const exit = r.exit_json === null ? {} : (JSON.parse(r.exit_json) as Record<string, unknown>);
        const exitCode = Number.isSafeInteger(exit["exit_code"]) ? (exit["exit_code"] as number) : null;
        const signal = typeof exit["signal"] === "string" ? exit["signal"] : null;
        const reason = typeof exit["reason"] === "string" ? exit["reason"] : r.ended;
        const tail = r.log_path === null ? "" : await readTail(r.log_path);
        const at = now();
        const detail = gone ? commandText.gone : commandText.exited({ exit_code: exitCode, signal, reason, duration_ms: at - r.started_at, tail });
        await o.storage.apply("schedule.command_exit", { run_id: r.run_id, outcome: exitCode === 0 ? "completed" : "failed", detail, exit_code: exitCode, signal, output_tail: tail === "" ? null : tail, now: at });
        trace("schedule.command_exited", { schedule_id: r.schedule_id, run_id: r.run_id, session_id: r.session_id, exit_code: exitCode, signal, reason });
        changed = true;
      } catch (e) {
        trace("schedule.command_exit_failed", { run_id: r.run_id, message: message(e).slice(0, 300) });
      }
    }
    if (changed) notify();
  }

  /** Launch runs recorded with a command_id and no outcome: the same launch again (the pipeline replays or joins it). */
  async function redrive(open: OpenLaunch[]): Promise<void> {
    for (const run of open) {
      if (closed) return;
      trace("schedule.launch_redrive", { schedule_id: run.schedule_id, run_id: run.run_id });
      const task = run.task_id === null ? null : await o.storage.query<{ key: string } | null>("schedule.task", { task_id: run.task_id });
      await driveLaunch({ schedule_id: run.schedule_id, run_id: run.run_id, task_key: task?.key ?? null, provider: run.provider ?? "agent", prompt: null }, run.launch);
    }
  }

  function track<T>(work: Promise<T>): void {
    const p = work.catch((e: unknown) => trace("schedule.background_failed", { message: message(e).slice(0, 300) }));
    background.add(p);
    void p.finally(() => background.delete(p));
  }

  return {
    async list(raw) {
      try {
        const taskId = raw["task_id"] === undefined ? null : uuid(raw["task_id"], "task_id");
        const projectId = raw["project_id"] === undefined ? null : uuid(raw["project_id"], "project_id");
        const int = (field: string, fallback: number, min: number, max: number): number => {
          const v = raw[field] === undefined ? fallback : raw[field];
          return Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max ? (v as number) : invalid(`${field} must be ${min} to ${max}`, { field });
        };
        const limit = int("limit", 500, 1, 500);
        const runsLimit = int("runs_limit", 300, 0, 300);
        const promptChars = raw["prompt_chars"] === undefined ? undefined : int("prompt_chars", 0, 0, 20_000);
        const at = now();
        const out = await o.storage.query<{ schedules: ScheduleView[]; runs: RunView[]; truncated: boolean }>("schedule.list", { task_id: taskId, project_id: projectId, limit, runs_limit: runsLimit, now: at });
        // Byte budget: stop adding rows before the answer could pass the relay's frame limit.
        // A build read never fails the schedule: the page then shows no builds.
        const builds = (await (o.builds?.() ?? Promise.resolve([])).catch((error: unknown) => { trace("schedule.builds_failed", { message: message(error).slice(0, 300) }); return []; }))
          .filter((b) => (taskId === null || b.task_id === taskId) && (projectId === null || b.project_id === projectId));
        let bytes = 200 + Buffer.byteLength(JSON.stringify(builds));
        let truncated = out.truncated;
        const schedules: Record<string, unknown>[] = [];
        for (const v of out.schedules) {
          const wire = scheduleOf(v, promptChars);
          const size = Buffer.byteLength(JSON.stringify(wire)) + 1;
          if (bytes + size > SCHEDULE_LIST_BYTE_BUDGET) {
            truncated = true;
            break;
          }
          bytes += size;
          schedules.push(wire);
        }
        const runs: Record<string, unknown>[] = [];
        for (const r of out.runs) {
          const wire = runOf(r);
          const size = Buffer.byteLength(JSON.stringify(wire)) + 1;
          if (bytes + size > SCHEDULE_LIST_BYTE_BUDGET) {
            truncated = true;
            break;
          }
          bytes += size;
          runs.push(wire);
        }
        return { schedules, runs, builds, now: new Date(at).toISOString(), truncated };
      } catch (error) {
        return scheduleFailure(error);
      }
    },
    async add(raw, role) {
      const added = await receipted("schedule.add", raw, ["schedule"], role, async () => {
        const args = parseAdd(raw);
        // KAI-240: say now that the prompt cannot arrive, instead of letting it wait until it expires.
        const off = args["action"] === "resume" ? await o.hooksOff?.(args["agent_id"] as string) : null;
        if (off?.messages === "none") return failWith(kspError("E_RESUME_NOT_AVAILABLE", off.text, { agent_id: args["agent_id"], hooks_off: off }));
        return { name: "schedule.add", args };
      });
      // After the commit, and again on a replay: a warning describes the CLI installed now, never the receipt.
      const { schedule } = added as { schedule?: { action?: string; target?: { agent_id?: string } | null; provider?: string | null; provider_options?: Record<string, unknown> | null } };
      let warnings: string[] = [];
      if (schedule?.action === "resume" && typeof schedule.target?.agent_id === "string") {
        const off = await o.hooksOff?.(schedule.target.agent_id).catch(() => null);
        warnings = off == null ? [] : [off.text];
      } else if (o.optionWarnings !== undefined && schedule?.action === "launch" && typeof schedule.provider === "string") {
        warnings = await o.optionWarnings(schedule.provider, schedule.provider_options ?? {});
      }
      return warnings.length === 0 ? added : { ...added, warnings };
    },
    cancel(raw, role) {
      return receipted("schedule.cancel", raw, ["schedule_id", "revision"], role, () => ({
        name: "schedule.cancel",
        args: { id: uuid(raw["schedule_id"], "schedule_id"), revision: optionalRevision(raw["revision"]) },
      }));
    },
    retime(raw, role) {
      return receipted("schedule.retime", raw, ["schedule_id", "fire_at", "revision"], role, () => {
        const id = uuid(raw["schedule_id"], "schedule_id");
        const fireAt = time(raw["fire_at"], "fire_at");
        const at = now();
        if (fireAt < at - SCHEDULE_FIRE_SKEW_MS) invalid(SCHEDULE_TEXT.fireInPast(new Date(fireAt).toISOString()), { field: "fire_at" });
        return { name: "schedule.retime", args: { id, fire_at: fireAt, revision: optionalRevision(raw["revision"]), now: at } };
      });
    },
    async start() {
      try {
        await prune();
        // A resume the last kairosd claimed but never began to type waits again (KAI-240).
        const recovered = (await o.storage.apply("schedule.recover", { now: now() })) as { result: { resumes: number } };
        if (recovered.result.resumes > 0) trace("schedule.recovered", { resumes: recovered.result.resumes });
        // Read before the clock claims: a launch claimed by this process is already driven, and driving it
        // twice would type its prompt twice (KAI-240).
        track(redrive(await o.storage.query<OpenLaunch[]>("schedule.open_launches")));
        await fireDue();
      } catch (e) {
        trace("schedule.start_failed", { message: message(e).slice(0, 300) });
      }
      await arm().catch((e: unknown) => trace("schedule.arm_failed", { message: message(e).slice(0, 300) }));
    },
    runDue,
    async idle() {
      while (firing !== null || background.size > 0) {
        await Promise.allSettled([firing ?? Promise.resolve(), ...background]);
      }
    },
    async close() {
      closed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      // A launch in flight belongs to the launch pipeline; wait briefly, never past 5 s.
      await Promise.race([Promise.allSettled([firing ?? Promise.resolve(), ...background]), new Promise((resolve) => setTimeout(resolve, 5_000).unref())]);
    },
  };
}

