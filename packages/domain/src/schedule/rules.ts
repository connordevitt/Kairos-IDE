// KAI-128 lane 1: the pure rules kairosd's scheduler applies (M8 section 3.7). Ported from Focus
// Queue's LaunchScheduler.swift, ScheduledAgentResume.swift and ScheduleRunHistory.swift, with the
// Kairos changes the spec decided: a repeating launch stays anchored to its first fire time, and
// "Focus Queue" / "any dashboard" read "Kairos" / "this Kairos". No I/O; times are Unix ms.
import { commandArgv, SCHEDULE_COMMAND_PROVIDER, type CommandOptions } from "./window.js";

export type ScheduleActionKind = "launch" | "resume";
export type ScheduleStateName = "pending" | "claimed" | "completed" | "failed" | "expired";
export type ScheduleRunOutcomeName = "completed" | "interrupted" | "failed" | "skipped";
export type ScheduleRunKindName = "timer" | "interval" | "cron";

/** Terminal schedules and runs are kept this long (Focus Queue: 2 days). */
export const SCHEDULE_RETENTION_MS = 2 * 86_400_000;
/** At most this many terminal schedules, and this many runs, are kept (Focus Queue: 300). */
export const SCHEDULE_MAX_TERMINAL = 300;
export const SCHEDULE_MAX_RUNS = 300;
/** A fire time this close to now still counts as the future (clock skew between client and kairosd). */
export const SCHEDULE_FIRE_SKEW_MS = 5_000;
/** outcome_detail and a run's detail are cut to this many characters (migration 0020 CHECK). */
export const SCHEDULE_DETAIL_MAX = 500;
/** The timer never sleeps longer than this, so a sleeping Mac or a clock change is caught within a minute. */
export const SCHEDULE_TIMER_CAP_MS = 60_000;
/** Repeat interval bounds (schedules.schema.json RepeatEveryMs). */
export const SCHEDULE_REPEAT_MIN_MS = 60_000;
export const SCHEDULE_REPEAT_MAX_MS = 31 * 86_400_000;

/**
 * Providers a scheduled launch may name. The first prompt rides argv (`provider_options.start_args`)
 * for Claude and Codex; for Kimi, kairosd pastes it into the new TUI once its input box shows, under
 * its own audited writer lease (KAI-128 lane 5, services/kairosd/src/schedule/deliver.ts). The
 * generic adapter takes no prompt: a generic launch is a command schedule (KAI-156, window.ts).
 */
export const SCHEDULED_LAUNCH_PROVIDERS: readonly string[] = ["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "opencode"];
/** Providers whose first prompt rides argv as `start_args` (the rest have it typed in once ready). */
export const ARGV_PROMPT_PROVIDERS: readonly string[] = ["claude", "codex", "copilot", "gemini", "antigravity", "openrouter", "opencode"];
/** A scheduled launch's terminal size (session.create needs one; the desktop resizes on attach). */
export const SCHEDULE_LAUNCH_COLS = 200;
export const SCHEDULE_LAUNCH_ROWS = 50;
/** The launch pipeline's start_args limit (packages/providers adapter.ts START_ARGS_MAX_BYTES). */
export const SCHEDULE_START_ARGS_MAX_BYTES = 64 * 1024;
/** session.create's agent title limit (identity.schema.json AgentTitle). */
export const SCHEDULE_AGENT_TITLE_MAX = 80;

/**
 * Kairos addition (KAI-128, 2026-12-03): Focus Queue only checks that the task exists. Kairos also
 * refuses to schedule, and skips at fire time, a launch on a task that is resolved or cancelled.
 */
export const SCHEDULE_REFUSE_CLOSED_TASKS = true;
export const SCHEDULE_CLOSED_TASK_STATUSES: readonly string[] = ["resolved", "cancelled"];

/** Session states (M8 section 6.1) whose process is live and can take a typed prompt. */
export const SCHEDULE_LIVE_SESSION_STATES: readonly string[] = ["running", "waiting_input", "waiting_approval", "blocked"];

export const isLiveSessionState = (state: string): boolean => SCHEDULE_LIVE_SESSION_STATES.includes(state);
export const isClosedTaskStatus = (status: string): boolean => SCHEDULE_CLOSED_TASK_STATUSES.includes(status);

/**
 * The anchored next fire of a repeating launch: `fireAt + k * every` with the smallest k >= 1 that
 * lands strictly after `now`. A fire missed by a long sleep therefore fires once, not as a burst,
 * and a daily series keeps its time. The interval is fixed milliseconds, so across a DST change a
 * "every day" series keeps its UTC instant and moves one hour on the local clock.
 */
export function nextAnchoredFire(fireAt: number, every: number, now: number): number {
  if (!Number.isFinite(every) || every <= 0) throw new RangeError("every must be a positive interval");
  if (now < fireAt) return fireAt + every;
  const k = Math.floor((now - fireAt) / every) + 1;
  return fireAt + k * every;
}

/** Whether `fireAt` is in the future, allowing SCHEDULE_FIRE_SKEW_MS of clock skew. */
export const isFutureFire = (fireAt: number, now: number): boolean => fireAt >= now - SCHEDULE_FIRE_SKEW_MS;

/** The timeline kind of a schedule's runs. */
export const runKindOf = (action: ScheduleActionKind, repeatEveryMs: number | null): ScheduleRunKindName =>
  action === "launch" && repeatEveryMs !== null ? "interval" : "timer";

/** Focus Queue's scheduleRunHistory mapping from a resume's state to the run outcome; null while pending. */
export function runOutcomeForState(state: ScheduleStateName): ScheduleRunOutcomeName | null {
  switch (state) {
    case "pending":
      return null;
    case "claimed":
      return "interrupted";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "expired":
      return "skipped";
  }
}

/** Every state change a schedule may make. A launch never claims or expires. */
const TRANSITIONS: Record<ScheduleActionKind, Record<ScheduleStateName, readonly ScheduleStateName[]>> = {
  // A one-shot is marked completed when it fires (before the launch), and failed if the launch then fails.
  launch: { pending: ["pending", "completed", "failed"], claimed: [], completed: ["failed"], failed: [], expired: [] },
  resume: { pending: ["claimed", "expired"], claimed: ["completed", "failed"], completed: [], failed: [], expired: [] },
};

export const canTransition = (action: ScheduleActionKind, from: ScheduleStateName, to: ScheduleStateName): boolean => TRANSITIONS[action][from].includes(to);
export const isTerminalState = (state: ScheduleStateName): boolean => state === "completed" || state === "failed" || state === "expired";
/** Only a pending schedule may be cancelled or retimed. */
export const isChangeable = (state: ScheduleStateName): boolean => state === "pending";

/**
 * Which of `rows` retention keeps: those `at` within SCHEDULE_RETENTION_MS of `now`, then at most
 * `max`, newest `order` first (Focus Queue ScheduleRunHistoryStore.pruned). Answers the ids to drop.
 */
export function retentionDrops(rows: readonly { id: string; at: number; order: number }[], now: number, max: number): string[] {
  const cutoff = now - SCHEDULE_RETENTION_MS;
  const drop: string[] = [];
  const kept: { id: string; order: number }[] = [];
  for (const row of rows) {
    if (row.at < cutoff) drop.push(row.id);
    else kept.push(row);
  }
  kept.sort((a, b) => b.order - a.order || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  for (const row of kept.slice(max)) drop.push(row.id);
  return drop;
}

/** The CLI's promptArgs (apps/cli/src/bodies.ts): the first prompt as start_args; "--" first when it starts with "-". */
export function promptArgs(prompt: string, provider?: string): string[] {
  const text = prompt.trim();
  if (text === "") return [];
  if (provider === "copilot" || provider === "gemini" || provider === "antigravity") return ["-i", text];
  if (provider === "grok") return ["--", text];
  if (provider === "opencode") return ["--prompt", text];
  return text.startsWith("-") ? ["--", text] : [text];
}

/** Why a prompt cannot ride start_args (NUL, or over 64 KiB in UTF-8), or null. */
export function startArgsProblem(prompt: string, provider?: string): string | null {
  if (prompt.includes("\0")) return "the prompt must not contain NUL";
  const bytes = promptArgs(prompt, provider).reduce((n, a) => n + new TextEncoder().encode(a).length, 0);
  return bytes > SCHEDULE_START_ARGS_MAX_BYTES ? `the prompt is ${bytes} bytes in UTF-8; a launch prompt may be at most ${SCHEDULE_START_ARGS_MAX_BYTES}` : null;
}

/**
 * The session.create provider body a scheduled launch sends (M4 section 6.3, KAI-124's CLI shape):
 * a new agent (agent_id null) titled from the schedule, the stored options plus start_args from the
 * prompt for argv-prompt providers. The prompt is never stored in provider_options (KAI-128 rule).
 */
export function launchBody(input: { command_id: string; task_id: string; provider: string; provider_options: Record<string, unknown>; prompt: string; title: string; log_path?: string | null; platform?: string }): Record<string, unknown> {
  // KAI-156: a command schedule's stored { argv, cwd } becomes the generic adapter's argv (window.ts commandArgv).
  const options: Record<string, unknown> = input.provider === SCHEDULE_COMMAND_PROVIDER
    ? { argv: commandArgv(input.provider_options as CommandOptions, input.log_path ?? null, input.platform) }
    : { ...input.provider_options };
  if (ARGV_PROMPT_PROVIDERS.includes(input.provider)) options["start_args"] = promptArgs(input.prompt, input.provider);
  const title = [...input.title.trim()].slice(0, SCHEDULE_AGENT_TITLE_MAX).join("").trim();
  return {
    command_id: input.command_id,
    task_id: input.task_id,
    agent_id: null,
    provider: input.provider,
    provider_options: options,
    cols: SCHEDULE_LAUNCH_COLS,
    rows: SCHEDULE_LAUNCH_ROWS,
    ...(title === "" ? {} : { title }),
  };
}

/** Cuts a detail to SCHEDULE_DETAIL_MAX characters, ending in "…" when cut. */
export function capDetail(text: string): string {
  const chars = [...text];
  return chars.length <= SCHEDULE_DETAIL_MAX ? text : `${chars.slice(0, SCHEDULE_DETAIL_MAX - 1).join("")}…`;
}

const PROVIDER_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor", generic: "Generic" };
/** Focus Queue's ProviderKind.displayName; an unknown provider keeps its own name. */
export const providerDisplayName = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;

/** Focus Queue's detail and refusal texts, with "any dashboard" read as "this Kairos". */
export const SCHEDULE_TEXT = {
  launched: (provider: string, key: string) => `Launched the ${providerDisplayName(provider)} agent for ${key}.`,
  launchDropped: (key: string) => `${key} is no longer in this Kairos; the launch was dropped.`,
  launchTaskClosed: (key: string) => `${key} is resolved; the launch was dropped.`,
  launchFailed: (reason: string) => capDetail(`The launch failed: ${reason}`),
  launchInterrupted: "The launch was recorded, but kairosd stopped before it finished. It will not retry.",
  /** A pasted-prompt launch (Kimi) that started but whose prompt was refused before any byte was sent. */
  launchPromptNotSent: (provider: string, key: string, reason: string) =>
    capDetail(`Launched the ${providerDisplayName(provider)} agent for ${key}, but its prompt was not sent: ${reason}`),
  /** A pasted-prompt launch whose prompt may have been typed in part: never sent again. */
  launchPromptUnknown: (provider: string, key: string) =>
    `Launched the ${providerDisplayName(provider)} agent for ${key}, but whether its prompt was submitted is unknown. It will not retry.`,
  promptHasNul: "the prompt must not contain NUL",
  sent: (provider: string, agent: string) => `Sent the scheduled prompt to existing ${providerDisplayName(provider)} agent ${agent}.`,
  notSent: (reason: string) => capDetail(`Prompt was not sent: ${reason}`),
  expired: "Latest delivery passed before dispatch.",
  /** KAI-159: a resume whose agent was busy stays pending and is checked again until its latest delivery time. */
  waitingReady: "The agent was not ready for input yet; kairosd checks again until the latest delivery time.",
  /** KAI-159: the latest delivery time passed while the agent stayed busy. */
  expiredNotReady: "Prompt was not sent: the agent was not ready for input before the latest delivery time.",
  /** KAI-240: a person's unsent text is in the agent's input box; Enter would send it with the prompt. */
  waitingDraft: "The agent's input box holds text that was not sent; kairosd checks again until the latest delivery time.",
  /** KAI-240: the latest delivery time passed while that text stayed there. */
  expiredDraft: "Prompt was not sent: the agent's input box held text that was not sent until the latest delivery time.",
  /** KAI-240: agent.get `messages_waiting`, shown on the agent. */
  messagesWaiting: (count: number) =>
    `${count === 1 ? "A message is" : `${count} messages are`} waiting for this agent, because its input box holds text that was not sent. Send or clear that text, and Kairos delivers ${count === 1 ? "the message" : "them"}.`,
  interrupted: "Delivery was claimed, but the final submission outcome is unknown. It will not retry.",
  noTask: (key: string) => `No task named ${key} exists in this Kairos.`,
  taskClosed: (key: string) => `Task ${key} is resolved; reopen it before scheduling.`,
  fireInPast: (at: string) => `The fire time must be in the future, not ${at}.`,
  expiresBeforeFire: "The latest delivery time must be at or after the fire time.",
  retimeAfterExpiry: "The new fire time is after this resume's latest delivery time.",
  agentIneligible: (agent: string) => `Agent ${agent} is completed, closed, archived, or no longer on this task.`,
  agentNoSession: (agent: string) => `Agent ${agent} lacks a pinned session: it has no live session to send to.`,
  /** KAI-166: the agent's last session ended through an idle exit (Settings › Suspend idle agents or --exit-when-idle). */
  agentSuspended: (agent: string, session: string) => `Agent ${agent} lacks a pinned session: Kairos suspended it after it sat idle. Resume it first (Resume in Kairos, or kairos session resume ${session}), then send the message.`,
  notPending: (action: ScheduleActionKind, id: string, state: ScheduleStateName) =>
    `Scheduled ${action === "resume" ? "agent resume" : "launch"} ${id} is ${state} and can no longer be changed.`,
  startArgsGiven: "provider_options.start_args is set from the prompt when the launch fires.",
  binaryGiven: "provider_options.binary is not taken: kairosd uses the installed CLI when the launch fires.",
  scheduleRemoved: "The schedule was removed before its launch finished; the launch was not re-driven.",
  /** Only a kairosd built without its input path (a test seam, `deliver: null`) refuses resumes. */
  resumeUnavailable: "Scheduled resumes are not available in this kairosd: it cannot type into a live session on its own.",
  /** KAI-156: a generic launch is a command schedule: no prompt, provider_options { argv, cwd? }. */
  commandTakesNoPrompt: "A command schedule (provider generic) runs provider_options.argv and takes no prompt.",
  providerNotSchedulable: (provider: string) =>
    `A scheduled launch needs provider claude, codex, kimi, copilot, gemini, antigravity, openrouter, or opencode: kairosd cannot deliver a first prompt to ${providerDisplayName(provider)} unattended.`,
} as const;
