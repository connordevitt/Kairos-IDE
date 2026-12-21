// KAI-128 lane 2: `kairos schedule add|list|cancel|retime` over the Schedules group (M8 section 3.7),
// ported from Focus Queue's `focus-queue-session schedule`. add, cancel, and retime are journaled
// Mutations, so a lost answer is retried with the same command_id and never schedules twice; list is a
// query. Output follows the Kairos CLI convention (orchestrator, 2026-12-03): the Mutations go through
// printResult, so they print lines for a person and --json prints the standard envelope (the schedule is at
// response.body.schedule); list prints a table, and --json the raw body.
//
// KAI-156 lane A: a launch takes the provider options `kairos session create` takes (--role,
// --permissions, --codex-home, and provider arguments after --), a launch window (--window-end,
// --on-late), and `--command` schedules a command with no agent (a generic session on the task).
import { isAbsolute } from "node:path";
import { isProviderPermissionMode, permissionModes } from "@kairos/domain/agent-permissions";
import { buildJobs, buildStateText, buildTimesText, commandLine, processTimeZone, retimeFireAt, scheduleTimes, ScheduleFlagError, windowEndAt, SCHEDULE_WINDOW_MAX_MS, SCHEDULE_WINDOW_MIN_MS, type TimelineBuildInput } from "@kairos/domain/schedule";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { isNodeName } from "@kairos/remote";
import { UUID_V7 } from "@kairos/storage";
import { UsageError } from "./args.js";
import { environmentFlags } from "./bodies.js";
import type { Connection } from "./connect.js";
import { EXIT, type ExitCode, KspRequestError } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation } from "./runner.js";
import type { WorkspaceDeps } from "./workspace.js";
import { THIS_HOST } from "@kairos/domain/host";

export const SCHEDULE_USAGE = `  kairos schedule add <TASK> <title> <prompt> --in <minutes> | --at "<HH:mm|yyyy-MM-dd HH:mm|ISO 8601>"
                      [--every <minutes>] [--provider <claude|codex|kimi|copilot|gemini|antigravity>]
                      [--role engineering|orchestrator] [--permissions <mode>] [--codex-home <abs dir>]
                      [--exit-when-idle <minutes, 0 = when its turn ends>] [--node <cluster node>]
                      [--worktree | --no-worktree | --folder <dir>]
                      [--window-end <time> [--on-late skip|next-day]] [-- <provider args...>]
  kairos schedule add <TASK> <title> --command [--cwd <abs dir>] --in|--at ... [--every <minutes>]
                      [--window-end <time> [--on-late skip|next-day]] -- <command> [args...]
  kairos schedule add <TASK> <title> <prompt> --in|--at ... --resume-agent <AGENT-ID>
                      (--latest-at <time> | --grace-minutes <minutes>)
                      (--window-end: the latest start, same formats as --at, HH:mm at or after the
                      fire time; a later fire is skipped, or with next-day moved to the next day.
                      --command runs the command as a session on the task, no agent; the run
                      records its exit code and output tail)
  kairos schedule list [<TASK>] [--json]
  kairos schedule cancel <ID>
  kairos schedule retime <ID> --in <minutes> | --at "<time>"
                      (<TASK> is a task key or task_id; times are this ${THIS_HOST}'s zone)`;

export type ScheduleDeps = WorkspaceDeps & {
  findTask(connection: Connection, value: string): Promise<Record<string, unknown>>;
  env: NodeJS.ProcessEnv;
  /** For tests: the clock and the zone `--at` is read in. */
  now?: (() => number) | undefined;
  timeZone?: string | undefined;
};

/** The provider a command schedule launches with (--command, or --provider generic): a generic session, no agent. */
const COMMAND_PROVIDER = "generic";
/** The launch options a schedule stores with no flags: no binary (kairosd finds the installed CLI), no permissions (Settings decides), and never start_args: the prompt rides only in `prompt`. */
export const SCHEDULE_LAUNCH_OPTIONS = Object.freeze({ argv: [] as string[] });
/** What a launch with no --provider uses: the caller's provider is not in an agent's environment, and kairosd keeps no default provider. */
export const DEFAULT_SCHEDULE_PROVIDER = "claude";
/** Flags only a new agent's launch takes (KAI-156); a resume's agent keeps its own. */
const LAUNCH_ONLY = ["role", "permissions", "codex-home", "exit-when-idle", "node", "folder", "worktree", "no-worktree"] as const;
/** The new flags a schedule add takes (KAI-156). */
const ADD_FLAGS = ["role", "permissions", "codex-home", "exit-when-idle", "node", "folder", "window-end", "on-late", "cwd"] as const;
/** KAI-327: the flags of an add that take no value. */
const ADD_SWITCHES = ["worktree", "no-worktree"] as const;

/** The provider_options a launch stores: what `kairos session create --provider <p> [--role] [--codex-home] -- <args>` would send, plus --permissions, minus binary and start_args. */
export function scheduleLaunchOptions(provider: string, input: { argv: string[]; role?: string | undefined; permissions?: string | undefined; codexHome?: string | undefined; exitWhenIdle?: string | undefined; node?: string | undefined; environment?: { worktree?: boolean; folder?: string } }): Record<string, unknown> {
  if (input.role !== undefined && input.role !== "engineering" && input.role !== "orchestrator") throw new UsageError("--role must be engineering or orchestrator");
  if (input.permissions !== undefined && !isProviderPermissionMode(provider, input.permissions)) throw new UsageError(`--permissions for ${provider} must be one of ${permissionModes(provider).join(", ")}`);
  if (input.codexHome !== undefined && (provider !== "codex" || !isAbsolute(input.codexHome))) throw new UsageError("--codex-home needs --provider codex and an absolute path");
  // KAI-156 lane E: the launched session ends once its agent sat idle this long (0: after its first finished turn).
  const idle = input.exitWhenIdle === undefined ? undefined : Number(input.exitWhenIdle);
  if (input.exitWhenIdle !== undefined && (input.exitWhenIdle.trim() === "" || !Number.isInteger(idle) || idle! < 0 || idle! > 1440)) throw new UsageError(`--exit-when-idle must be an integer from 0 to 1440, got "${input.exitWhenIdle}"`);
  if (input.node !== undefined && !isNodeName(input.node)) throw new UsageError("--node takes a Host name from ~/.ssh/config; kairos node list shows them");
  return {
    ...SCHEDULE_LAUNCH_OPTIONS,
    argv: [...input.argv],
    ...(input.codexHome === undefined ? {} : { codex_home: input.codexHome }),
    ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
    ...(input.role === undefined ? {} : { role: input.role }),
    ...(idle === undefined ? {} : { idle_exit_minutes: idle }),
    ...(input.node === undefined ? {} : { node: input.node }),
    ...input.environment,
  };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Schedule = {
  id: string; action: "launch" | "resume"; task_id: string; task_key: string; title: string; prompt?: string; provider: string;
  provider_options?: Record<string, unknown> | null;
  fire_at: string; repeat_every_ms: number | null; expires_at: string | null; state: string;
  target: { agent_id: string; agent_title: string } | null; outcome_detail: string | null;
  /** KAI-156; absent from an older kairosd. */
  window_end?: string | null; on_late?: "skip" | "next_day" | null;
};

const isCommand = (s: Schedule): boolean => s.action === "launch" && s.provider === COMMAND_PROVIDER;

/** "until Mon Dec 7 03:00 EST, then skip" */
function windowText(s: Schedule, zone?: string): string | null {
  if (s.window_end === undefined || s.window_end === null) return null;
  return `until ${whenText(s.window_end, zone)}, then ${s.on_late === "next_day" ? "next day" : "skip"}`;
}

/** "role orchestrator · permissions auto · args -c x --add-dir /y" for a launch's stored options; null when there are none. */
function optionsText(s: Schedule): string | null {
  const o = s.provider_options;
  if (s.action !== "launch" || isCommand(s) || o === null || o === undefined) return null;
  const parts: string[] = [];
  if (typeof o["role"] === "string") parts.push(`role ${o["role"]}`);
  if (typeof o["permissions"] === "string") parts.push(`permissions ${o["permissions"]}`);
  if (typeof o["codex_home"] === "string") parts.push(`codex home ${o["codex_home"]}`);
  if (typeof o["idle_exit_minutes"] === "number") parts.push(o["idle_exit_minutes"] === 0 ? "exit when done" : `exit after ${o["idle_exit_minutes"]} min idle`);
  if (typeof o["node"] === "string") parts.push(`node ${o["node"]}`);
  if (typeof o["folder"] === "string") parts.push(`folder ${o["folder"]}`);
  if (typeof o["worktree"] === "boolean") parts.push(o["worktree"] ? "own worktree" : "no worktree");
  if (Array.isArray(o["argv"]) && o["argv"].length > 0) parts.push(`args ${commandLine({ argv: o["argv"] as string[] })}`);
  return parts.length === 0 ? null : joinDisplayParts(parts);
}

/** The indented detail lines under a schedule: its command or options, its window, and its last outcome. */
function detailLines(s: Schedule, zone: string | undefined, indent: string, withLast: boolean): string[] {
  const lines: string[] = [];
  if (isCommand(s) && typeof s.prompt === "string") lines.push(`${indent}command     ${s.prompt}`);
  const options = optionsText(s);
  if (options !== null) lines.push(`${indent}options     ${options}`);
  const window = windowText(s, zone);
  if (window !== null) lines.push(`${indent}window      ${window}`);
  if (withLast && s.outcome_detail !== null) lines.push(`${indent}last        ${s.outcome_detail}`);
  return lines;
}

const every = (ms: number): string => {
  const m = ms / 60_000;
  if (m % 1440 === 0) return m === 1440 ? "every day" : `every ${m / 1440} days`;
  if (m % 60 === 0) return m === 60 ? "every hour" : `every ${m / 60} hours`;
  return m === 1 ? "every minute" : `every ${m} minutes`;
};

/** "Fri Dec 4 02:00 EST" in `zone` (this Mac's zone by default). */
export function whenText(iso: string, zone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { ...(zone === undefined ? {} : { timeZone: zone }), weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("month")} ${get("day")} ${get("hour")}:${get("minute")} ${get("timeZoneName")}`;
}

/** Human lines for a schedule.* result (also used by `kairos retry`). */
export function scheduleLines(type: string, b: Record<string, unknown>, zone?: string): string[] {
  const s = b["schedule"] as Schedule | undefined;
  if (s === undefined) return [];
  if (type === "schedule.cancel") return [`cancelled   ${s.id}`, `action      ${what(s)}`];
  const next = `${whenText(s.fire_at, zone)}${s.repeat_every_ms === null ? "" : ` (${every(s.repeat_every_ms)})`}`;
  return [
    `${type === "schedule.retime" ? "retimed    " : "scheduled  "} ${s.id}`,
    `action      ${what(s)}`,
    `fires       ${next}`,
    ...(s.action === "resume" && s.expires_at !== null ? [`latest      ${whenText(s.expires_at, zone)}`] : []),
    ...detailLines(s, zone, "", false),
  ];
}

/** "launch KAI-128 · <title>" or "resume <agent> on KAI-128 · <title>". */
function what(s: Schedule): string {
  if (s.action === "resume") return joinDisplayParts([`resume ${s.target?.agent_title || s.target?.agent_id || "agent"} on ${s.task_key}`, s.title]);
  return joinDisplayParts([`${isCommand(s) ? "command" : "launch"} ${s.task_key}`, s.title]);
}

function listLines(all: Schedule[], zone?: string): string[] {
  if (all.length === 0) return ["no scheduled launches or resumes"];
  return [
    "id                                    state     action task       fires",
    ...all.flatMap((s) => [
      `${s.id}  ${s.state.padEnd(9)} ${(s.action === "resume" ? "resume" : isCommand(s) ? "command" : s.repeat_every_ms === null ? "launch" : "repeat").padEnd(6)} ${s.task_key.padEnd(10)} ${whenText(s.fire_at, zone)}${s.repeat_every_ms === null ? "" : ` (${every(s.repeat_every_ms)})`}  ${s.title}`,
      ...detailLines(s, zone, "    ", true),
    ]),
  ];
}

/** KAI-246: this Mac's heavy builds, as the app's Schedule words them; nothing when none run or wait. */
function buildLines(builds: TimelineBuildInput[], now: number, zone = processTimeZone()): string[] {
  if (builds.length === 0) return [];
  const reasons = new Set(builds.filter((b) => b.why !== null).map((b) => b.id));
  return ["", `heavy builds on this ${THIS_HOST} (one at a time)`, ...buildJobs(builds, now).flatMap((job) => [
    `  ${buildStateText(job.build!).padEnd(20)} ${buildTimesText(job, job.anchor, zone).padEnd(34)} ${job.title}  (${job.build!.who})`,
    // Without a reason the job's detail is its task's title, which is no answer to "why".
    ...(reasons.has(job.source.id) ? [`    why         ${job.detail}`] : []),
  ])];
}

/** A task by key or task_id; null when there is none, so the command can say so in Focus Queue's words. */
async function resolveTask(deps: ScheduleDeps, io: Io, endpoint: ReturnType<WorkspaceDeps["endpointOf"]>, ref: string): Promise<Record<string, unknown> | null | ExitCode> {
  const lookup = async (c: Connection): Promise<Record<string, unknown> | null> => {
    const attempt = async (value: string) => {
      try {
        return await deps.findTask(c, value);
      } catch (error) {
        if (error instanceof UsageError || (error instanceof KspRequestError && error.error.code === "E_NOT_FOUND")) return null;
        throw error;
      }
    };
    // Focus Queue reads the key in any case; Kairos keys are upper case.
    return (await attempt(ref)) ?? (UUID_V7.test(ref) || ref === ref.toUpperCase() ? null : await attempt(ref.toUpperCase()));
  };
  const found = await deps.query(endpoint, io, lookup);
  if (typeof found === "number") return found;
  if (found === null) io.err(`No task named ${UUID_V7.test(ref) ? ref : ref.toUpperCase()} exists in this Kairos.\n`);
  return found;
}

export async function scheduleCommand(verb: string | undefined, argv: string[], io: Io, deps: ScheduleDeps): Promise<ExitCode> {
  const args = deps.parse(argv, {
    value: [...deps.mutationFlags, "in", "at", "every", "provider", "resume-agent", "latest-at", "grace-minutes", ...ADD_FLAGS],
    boolean: ["command", ...ADD_SWITCHES],
  });
  const endpoint = (): ReturnType<WorkspaceDeps["endpointOf"]> => deps.endpointOf(args);
  const json = args.has("json");
  const flagsOnly = (what: string) => {
    for (const flag of ["in", "at", "every", "provider", "resume-agent", "latest-at", "grace-minutes", ...ADD_FLAGS, ...ADD_SWITCHES, "command"]) {
      if (what !== "add" && what !== "retime" && args.has(flag)) throw new UsageError(`schedule ${what} takes no --${flag}`);
    }
  };
  const refuse = (message: string): ExitCode => {
    io.err(`${message}\n`);
    return EXIT.failed;
  };
  const now = deps.now?.() ?? Date.now();
  switch (verb) {
    case "add": {
      const provider = args.value("provider");
      const command = args.has("command") || provider === COMMAND_PROVIDER;
      const resumeAgent = args.value("resume-agent");
      if (resumeAgent !== undefined && !UUID.test(resumeAgent.trim())) throw new UsageError("--resume-agent takes the agent's id (a lowercase UUID)");
      let words: string[];
      let rest: string[];
      if (command) {
        // A command: <TASK> <title>, and the command after --.
        if (args.positionals.length !== 2) throw new UsageError(`schedule add --command takes <TASK> <title>, then -- <command> [args...]\n${SCHEDULE_USAGE}`);
        words = [...args.positionals, ""];
        rest = args.rest;
        if (rest.length === 0 || rest[0] === "") throw new UsageError("schedule add --command needs the command to run after --");
        if (rest[0]!.startsWith("-")) throw new UsageError("schedule add --command: the words after -- start with the command to run, not a flag");
        if (provider !== undefined && provider !== COMMAND_PROVIDER) throw new UsageError("--command takes no --provider (it runs a command, not an agent)");
        if (resumeAgent !== undefined) throw new UsageError("--command cannot be a --resume-agent");
        // KAI-191: a command for a node is a `kairos node run` command line, which runs here and follows its job there.
        if (args.has("node")) throw new UsageError(`a command for a node is scheduled as --command -- kairos node run --node ${args.value("node")} -- <command>`);
        for (const flag of LAUNCH_ONLY) if (args.has(flag)) throw new UsageError(`--${flag} is for an agent launch, not --command`);
        const cwd = args.value("cwd");
        if (cwd !== undefined && !isAbsolute(cwd)) throw new UsageError("--cwd takes an absolute directory");
      } else {
        // An agent: <TASK> <title> <prompt>; words after -- are the provider's arguments. Before KAI-156
        // every word after -- was a positional, so a missing title or prompt is still taken from there.
        const fill = Math.max(0, 3 - args.positionals.length);
        words = [...args.positionals, ...args.rest.slice(0, fill)];
        rest = args.rest.slice(fill);
        if (words.length !== 3) throw new UsageError(`schedule add takes <TASK> <title> <prompt>\n${SCHEDULE_USAGE}`);
        if (args.has("cwd")) throw new UsageError("--cwd is for --command; kairosd owns an agent's workspace");
        if (resumeAgent !== undefined) {
          for (const flag of [...LAUNCH_ONLY, "window-end", "on-late"]) if (args.has(flag)) throw new UsageError(`--${flag} is for a launch; a resume keeps its agent's options and has --latest-at`);
          if (rest.length > 0) throw new UsageError("a resume takes no provider arguments after --; its agent keeps its own");
        }
      }
      const [taskRef, rawTitle, rawPrompt] = words as [string, string, string];
      const title = rawTitle.trim();
      const prompt = rawPrompt.trim();
      if (title === "" || (!command && prompt === "")) throw new UsageError(command ? "schedule add needs a non-empty title" : "schedule add needs a non-empty title and prompt");
      if (args.has("on-late") && !args.has("window-end")) throw new UsageError("--on-late needs --window-end");
      const onLateFlag = args.value("on-late");
      if (onLateFlag !== undefined && onLateFlag !== "skip" && onLateFlag !== "next-day") throw new UsageError("--on-late must be skip or next-day");
      let times;
      try {
        times = scheduleTimes({
          in: args.value("in"), at: args.value("at"), every: args.value("every"), latestAt: args.value("latest-at"),
          graceMinutes: args.value("grace-minutes"), resume: resumeAgent !== undefined, provider: provider !== undefined,
        }, now, deps.timeZone);
      } catch (error) {
        if (error instanceof ScheduleFlagError) return refuse(error.message);
        throw error;
      }
      let windowEnd: number | null = null;
      const windowFlag = args.value("window-end");
      if (windowFlag !== undefined) {
        windowEnd = windowEndAt(windowFlag, times.fire_at_ms, deps.timeZone);
        if (windowEnd === null) return refuse(`The window end must be HH:mm, yyyy-MM-dd HH:mm, or ISO 8601, not ${windowFlag}.`);
        const length = windowEnd - times.fire_at_ms;
        if (length < SCHEDULE_WINDOW_MIN_MS || length > SCHEDULE_WINDOW_MAX_MS) return refuse("The window end must be 1 minute to 31 days after the fire time.");
        if (times.repeat_every_ms !== null && length > times.repeat_every_ms) return refuse("A repeating schedule's window must be no longer than its interval (--every).");
        if (onLateFlag === "next-day" && times.repeat_every_ms !== null) return refuse("--on-late next-day is for a one-shot schedule; a repeating schedule skips a late occurrence and fires at its next one.");
      }
      const window = windowEnd === null ? {} : { window_end: new Date(windowEnd).toISOString(), on_late: onLateFlag === "next-day" ? "next_day" : "skip" };
      const chosen = command ? COMMAND_PROVIDER : provider ?? DEFAULT_SCHEDULE_PROVIDER;
      const providerOptions = command
        ? { argv: [...rest], ...(args.value("cwd") === undefined ? {} : { cwd: args.value("cwd") }) }
        : resumeAgent === undefined
          ? scheduleLaunchOptions(chosen, { argv: rest, role: args.value("role"), permissions: args.value("permissions"), codexHome: args.value("codex-home"), exitWhenIdle: args.value("exit-when-idle"), node: args.value("node"), environment: environmentFlags(args, process.cwd()) })
          : null;
      const ep = endpoint();
      const task = await resolveTask(deps, io, ep, taskRef);
      if (typeof task === "number") return task;
      if (task === null) return EXIT.failed;
      const common = { task_id: task["task_id"], title, ...(command ? {} : { prompt }), fire_at: new Date(times.fire_at_ms).toISOString() };
      const schedule = resumeAgent === undefined
        ? { action: "launch", ...common, ...(times.repeat_every_ms === null ? {} : { repeat_every_ms: times.repeat_every_ms }), ...window, provider: chosen, provider_options: providerOptions }
        : { action: "resume", ...common, agent_id: resumeAgent.trim(), expires_at: new Date(times.expires_at_ms!).toISOString() };
      return printResult(io, await runMutation("schedule.add", { schedule }, deps.runOptions(args, ep)), json, (b) => scheduleLines("schedule.add", b, deps.timeZone));
    }
    case "list": {
      flagsOnly("list");
      if (args.positionals.length > 1 || args.rest.length) throw new UsageError("schedule list takes at most one <TASK>");
      const ep = endpoint();
      let request: Record<string, unknown> = {};
      if (args.positionals[0] !== undefined) {
        const task = await resolveTask(deps, io, ep, args.positionals[0]);
        if (typeof task === "number") return task;
        if (task === null) return EXIT.failed;
        request = { task_id: task["task_id"] };
      }
      const got = await deps.query(ep, io, (c) => c.call("schedule.list", request));
      if (typeof got === "number") return got;
      if (json) io.out(`${JSON.stringify(got)}\n`);
      else {
        const lines = [...listLines(got["schedules"] as Schedule[], deps.timeZone), ...buildLines((got["builds"] ?? []) as TimelineBuildInput[], now, deps.timeZone)];
        if (got["truncated"] === true) lines.push("", "Output truncated (more schedules exist). Pass <TASK> to filter or --json to inspect.");
        io.out(`${lines.join("\n")}\n`);
      }
      return EXIT.ok;
    }
    case "cancel": {
      flagsOnly("cancel");
      if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("schedule cancel takes one <ID>");
      const id = args.positionals[0]!;
      if (!UUID.test(id)) throw new UsageError("schedule cancel takes the id from `kairos schedule list` (a lowercase UUID)");
      return printResult(io, await runMutation("schedule.cancel", { schedule_id: id }, deps.runOptions(args, endpoint())), json, (b) => scheduleLines("schedule.cancel", b, deps.timeZone));
    }
    case "retime": {
      if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("schedule retime takes one <ID>");
      const id = args.positionals[0]!;
      if (!UUID.test(id)) throw new UsageError("schedule retime takes the id from `kairos schedule list` (a lowercase UUID)");
      for (const flag of ["every", "provider", "resume-agent", "latest-at", "grace-minutes", ...ADD_FLAGS, ...ADD_SWITCHES, "command"]) {
        if (args.has(flag)) throw new UsageError(`schedule retime takes only --in or --at, not --${flag}`);
      }
      let at;
      try {
        at = retimeFireAt({ in: args.value("in"), at: args.value("at") }, now, deps.timeZone);
      } catch (error) {
        if (error instanceof ScheduleFlagError) return refuse(error.message);
        throw error;
      }
      return printResult(io, await runMutation("schedule.retime", { schedule_id: id, fire_at: new Date(at).toISOString() }, deps.runOptions(args, endpoint())), json, (b) => scheduleLines("schedule.retime", b, deps.timeZone));
    }
    default:
      throw new UsageError(`unknown schedule command ${verb ?? "(none)"}\n${SCHEDULE_USAGE}`);
  }
}
