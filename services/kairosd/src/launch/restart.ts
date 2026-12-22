// KAI-159 lane 2: sessions survive a Mac restart (decisions D1, D3, D4, D5 in the task plan).
//
// Three pieces live here, each behind ports so tests drive them without a host or a provider:
//
// 1. Restart evidence. kairosd writes a stop marker first thing on SIGTERM (`kairosd.stop-marker`),
//    because the OS may kill it before its clean stop ends. At the next start, the marker, the
//    machine's boot time (kern.boottime, through os.uptime), the host's loss, and suspend records
//    (session.suspended events) say which ended generations were live when the machine stopped.
// 2. Classification. A signal death in that window (macOS signals agent processes directly, in no
//    fixed order, before kairos-pty drains them) was row 11's `failed`; it becomes `sleeping`.
// 3. Auto-resume (D1) and the suspend before a restart (D4). Eligible sessions resume as a new
//    generation of the same session, staggered. Nothing is replayed (D3): an agent that was
//    mid-turn gets one note (D5), read from its provider transcript, never from sessions.state.
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { join } from "node:path";
import { grokSessionIdFor, grokTranscriptPath, grokTurnState, antigravityOpenQuestion, antigravityQuestionShown, antigravityTranscriptPath, classifyAntigravityRecord, classifyClaudeRecord, classifyGeminiRecord, classifyKimiRecord, copilotTranscriptPath, claudeSessionIdFor, claudeTranscriptPath, geminiTranscriptPath, locateKimiWire, type ManifestEntry } from "@kairos/providers";
import { resumeMode } from "./lifecycle-module.js";
import { HOST_MAX_SESSIONS } from "./slots.js";
import type { StopMarker } from "../state.js";
import { THIS_HOST } from "@kairos/domain/host";

// ---------------------------------------------------------------- constants

/** A generation that ended this close to the stop was live at the stop (OS signal order is loose). */
export const RESTART_WINDOW_MS = 30_000;
/** Pause between two auto-resumes, so 50 agents do not start in the same second. */
/**
 * The cap when no host states one. Auto-resume never asks past the cap in force (slots.ts, which the
 * launch pipeline's room check shares); what does not fit waits in a queue.
 */
export { HOST_MAX_SESSIONS } from "./slots.js";
/** A queued resume is retried this often while a slot may have freed. */
export const QUEUE_RETRY_MS = 30_000;
/** A queued resume still waiting after this long is dropped (manual Resume stays). */
export const QUEUE_GIVE_UP_MS = 24 * 60 * 60_000;
export const RESUME_STAGGER_MS = 2_000;
/** After a host loss while kairosd runs, wait this long before resuming (the host restarts on demand). */
export const HOST_LOSS_RESUME_DELAY_MS = 5_000;
/** How long a resumed agent's TUI gets to settle before the D5 note is typed. */
export const NOTE_READY_TIMEOUT_MS = 120_000;
/** A D5 note that was not sent (the agent never became ready) is tried this many times in all... */
export const NOTE_ATTEMPTS = 3;
/** ...this long apart. An `unknown` outcome (it may have been typed) is never retried. */
export const NOTE_RETRY_MS = 15_000;
/** Output quiet this long (and at least NOTE_MIN_WAIT_MS after the resume) means the TUI is drawn. */
export const NOTE_QUIET_MS = 3_000;
export const NOTE_MIN_WAIT_MS = 5_000;
/** A suspend whose machine did not stop within this time was a cancelled restart: resume what it closed. */
export const SUSPEND_CANCELLED_AFTER_MS = 120_000;
/** session.suspend_for_restart's deadline bounds (milliseconds). */
export const SUSPEND_DEADLINE = { min: 1_000, max: 15_000, default: 10_000 } as const;
/** The suspend answers this long before its deadline, so the reply reaches the app in time. */
export const SUSPEND_ANSWER_MARGIN_MS = 250;
/** How the tail of a provider transcript is read: the last bytes first, then (KAI-247) this many times more until they say the turn. */
export const TRANSCRIPT_TAIL_BYTES = 512 * 1024;
export const TRANSCRIPT_TAIL_GROWTH = 4;

/**
 * `pause` (KAI-220) closes agents the same safe way, but no restart follows on its own: what it
 * closed stays paused while kairosd runs, and resumes when kairosd next starts (a drain, a Mac
 * restart), on `session.resume_paused`, or when the pause's optional hold expires.
 */
export const SUSPEND_REASONS = ["restart", "logout", "shutdown", "pause"] as const;
/**
 * KAI-220: `session.pause`, the user's own pause of one agent. It never resumes on its own (no
 * startup, hold, queue or resume_paused pass takes it); only session.resume (Play) continues it.
 */
export const USER_PAUSE = "user_pause";
export type SuspendReason = (typeof SUSPEND_REASONS)[number] | typeof USER_PAUSE;
/** KAI-220: a pause still in effect when kairosd starts resumes if it is at most this old; an older one keeps the manual Resume. */
export const PAUSE_RESUME_MAX_AGE_MS = 24 * 60 * 60_000;
/** KAI-220: a pause's optional `hold_ms`: once it expires with kairosd still running, what the pause closed resumes. */
export const PAUSE_HOLD = { min: 60_000, max: PAUSE_RESUME_MAX_AGE_MS } as const;
/** KAI-220: a pause closes agent sessions only; shells and command sessions (this provider) keep running. */
export const PAUSE_SPARES_PROVIDER = "generic";

/** D5: the one note an agent that was mid-turn receives after its auto-resume. */
export const MID_TURN_NOTE = `A ${THIS_HOST} restart interrupted your last turn; check what was running (tests, builds, git state) and continue.`;
/** An agent that was waiting on the user's answer to its question asks again. */
export const QUESTION_NOTE = `A ${THIS_HOST} restart interrupted your session while you were waiting for the user's answer to your question; ask the question again.`;
/** KAI-220: the same two notes after a pause. */
export const PAUSE_MID_TURN_NOTE = "Kairos paused your session during your last turn (an install drain or a pause); check what was running (tests, builds, git state) and continue.";
export const PAUSE_QUESTION_NOTE = "Kairos paused your session while you were waiting for the user's answer to your question; ask the question again.";

/**
 * Each provider's interrupt key, verified 2026-12-07 in a PTY (KAI-159 agent-log, lane 2): Codex
 * 0.165 Esc ("Conversation interrupted"), Kimi 2.9 Ctrl-C ("Interrupted by user"; at an idle prompt
 * it only arms "Press Ctrl+C again to exit"), Claude Code 2.1 Esc (its status line: "esc to
 * interrupt"; at an idle prompt Esc does nothing). Gemini CLI 0.73 Esc (its spinner: "esc to cancel";
 * at an idle prompt Ctrl-C would only arm "Press Ctrl+C again to exit"; KAI-218 evidence), and
 * Antigravity CLI 1.5 and 1.6 the same, except at an edit approval, which Esc does not close.
 */
export const INTERRUPT_KEYS: Readonly<Record<string, string>> = Object.freeze({ claude: "\u001b", codex: "\u001b", kimi: "\u0003", copilot: "\u0003", gemini: "\u001b", antigravity: "\u001b", grok: "\u0003" });
/**
 * Each provider's own quit, typed as a prompt. Claude asks "Background work is running" when a
 * background shell lives; its default choice is "Exit and stop tasks", so one more Enter confirms.
 * Antigravity's edit approval ignores Esc, and the Enter after a typed quit would accept the edit (KAI-305,
 * 1.5.30 and 1.6.0), so its quit is typed only once the agent is back at its prompt.
 */
export const QUIT_KEYS: Readonly<Record<string, { text: string; confirm: boolean; prompt_only?: true }>> = Object.freeze({
  claude: { text: "/exit", confirm: true },
  codex: { text: "/quit", confirm: false },
  kimi: { text: "/exit", confirm: false },
  copilot: { text: "/exit", confirm: false },
  gemini: { text: "/quit", confirm: false },
  antigravity: { text: "/quit", confirm: false, prompt_only: true },
  grok: { text: "/quit", confirm: false, prompt_only: true },
});

const SIGNAL_EXIT_CODES = new Set([129, 130, 137, 143]);
const OS_SIGNALS = new Set(["SIGTERM", "SIGHUP", "SIGKILL", "SIGINT"]);

// ---------------------------------------------------------------- the stop marker

// writeStopMarker and takeStopMarker live in state.ts: kairosd reads the marker before its crash-loop
// check, ahead of the lazy imports this module needs.
export type { StopMarker } from "../state.js";

/** kern.boottime as Unix ms: os.uptime() reads it on macOS. */
export function bootTime(now = Date.now()): number {
  return now - Math.round(uptime() * 1000);
}

// ---------------------------------------------------------------- restart context and candidates

export interface RestartContext {
  /** This kairosd's start (Unix ms). */
  startedAt: number;
  bootAt: number;
  marker: StopMarker | null;
  /** When the machine (or the last kairosd) stopped: the marker's time, else the last journal write before this start. */
  stopAt: number | null;
  /**
   * KAI-220: this pass resumes pauses taken at or after `since`. Absent: every pause stays in effect.
   * `explicit` (session.resume_paused, the user's own command): the pass resumes pauses and nothing
   * else, and a paused agent resumes whatever the auto-resume setting says.
   */
  pauses?: { since: number; explicit?: boolean };
}

/** One ended generation near the stop, as `restart.candidates` reads it. */
export interface RestartCandidate {
  session_id: string;
  runtime_epoch: number;
  runtime_id: string;
  agent_id: string;
  task_id: string;
  state: string;
  ended: string | null;
  exit_json: string | null;
  terminating: number;
  updated_at: number;
  provider: string;
  provider_session_id: string | null;
  task_status: string | null;
  agent_resolution: string | null;
  workspace_state: string | null;
  cwd: string;
  /** From the generation's spawn payload. */
  provider_home: string | null;
  version: string | null;
  entry: ManifestEntry | null;
  /** The newest session.suspended event of this generation. */
  suspend: { at: number; reason: SuspendReason; turn: TurnState } | null;
}

export type LiveAtStopWhy = "host_lost" | "host_drain" | "signal" | "suspended";

const parseExit = (json: string | null): { reason?: string; signal?: string | null; exit_code?: number | null } | null => {
  if (json === null) return null;
  try { return JSON.parse(json) as { reason?: string; signal?: string | null; exit_code?: number | null }; } catch { return null; }
};

const near = (at: number, stopAt: number | null): boolean => stopAt !== null && Math.abs(at - stopAt) <= RESTART_WINDOW_MS;

/**
 * Whether this ended generation was live when the machine or the host stopped, and why. Null: it
 * ended for its own reasons (a user stop, a normal exit, an older restart) and stays as it is.
 * - host_lost: startup reconcile found no host for it (row 14), in this start.
 * - host_drain: the host drained it (os_stop, or an install drain) close to the stop.
 * - signal: it died of a signal close to the stop, with restart evidence (a reboot since, or
 *   kairosd's own stop marker). macOS signals agents directly, before kairos-pty drains them.
 * - suspended: session.suspend_for_restart closed it before the stop. A pause (KAI-220) counts
 *   only in a pass that resumes pauses (`ctx.pauses`); in any other pass it stays paused. The
 *   user's own pause of one agent (USER_PAUSE) never counts.
 */
export function liveAtStop(c: RestartCandidate, ctx: RestartContext): LiveAtStopWhy | null {
  if (c.suspend?.reason === USER_PAUSE) return null;
  if (c.suspend?.reason === "pause") return ctx.pauses !== undefined && c.suspend.at >= ctx.pauses.since ? "suspended" : null;
  if (ctx.pauses?.explicit === true) return null;
  if (c.suspend !== null && (ctx.stopAt === null || c.suspend.at >= ctx.stopAt - SUSPEND_CANCELLED_AFTER_MS)) return "suspended";
  if (c.ended === "runtime_lost" && c.updated_at >= ctx.startedAt) return "host_lost";
  const exit = parseExit(c.exit_json);
  if (exit === null || c.terminating === 1) return null;
  if (exit.reason === "host_drain" && near(c.updated_at, ctx.stopAt)) return "host_drain";
  const rebooted = ctx.bootAt > c.updated_at;
  const evidence = rebooted || ctx.marker !== null;
  if (!evidence || !near(c.updated_at, ctx.stopAt)) return null;
  const bySignal = (typeof exit.signal === "string" && OS_SIGNALS.has(exit.signal)) || (typeof exit.exit_code === "number" && SIGNAL_EXIT_CODES.has(exit.exit_code));
  if ((exit.reason === "killed" || exit.reason === "exited") && bySignal) return "signal";
  return null;
}

/**
 * When the process ended, as far as anything saw it end: its recorded exit, kairosd's own stop marker,
 * or the host loss a running kairosd watched. Infinity otherwise: after a power loss `stopAt` is only
 * the last journal write, which can be the agent's own last report.
 */
export function seenEndOf(c: Pick<RestartCandidate, "ended" | "exit_json" | "updated_at">, ctx: RestartContext): number {
  const exit = c.ended !== "runtime_lost" && c.exit_json !== null ? c.updated_at : Infinity;
  const stop = ctx.stopAt !== null && (ctx.marker !== null || ctx.stopAt >= ctx.startedAt) ? ctx.stopAt : Infinity;
  return Math.min(exit, stop);
}

/** Row 11 labeled this OS-stop signal death `failed`; it becomes `sleeping` (criterion 3). */
export function needsReclassify(c: RestartCandidate, why: LiveAtStopWhy | null): boolean {
  return why !== null && c.state === "failed" && parseExit(c.exit_json)?.reason === "killed";
}

/**
 * Whether resume into the same conversation is verified for this generation. It is the resume
 * intent's own check (lane 1's resumeMode: the entry recorded at launch, upgraded by the reviewed
 * resume facts for the same provider and version), so auto-resume never tries what session.resume refuses.
 */
export function resumeVerified(c: Pick<RestartCandidate, "provider" | "entry">): boolean {
  return resumeMode(c.entry, c.provider) === "conversation_id";
}

export type Ineligible = "not_live_at_stop" | "setting_off" | "task_closed" | "agent_resolved" | "workspace_not_ready" | "resume_unverified" | "no_conversation" | "not_resumable";

/** Criterion 3's eligibility. Ineligible sessions keep today's manual Resume. */
export function eligibility(c: RestartCandidate, why: LiveAtStopWhy | null, settingOn: boolean, verified: boolean, queued = false): { eligible: true } | { eligible: false; reason: Ineligible } {
  if (why === null) return { eligible: false, reason: "not_live_at_stop" };
  if (!settingOn) return { eligible: false, reason: "setting_off" };
  if (c.task_status === "resolved" || c.task_status === "cancelled") return { eligible: false, reason: "task_closed" };
  if (c.agent_resolution !== null) return { eligible: false, reason: "agent_resolved" };
  if (c.workspace_state !== "ready") return { eligible: false, reason: "workspace_not_ready" };
  if (!verified) return { eligible: false, reason: "resume_unverified" };
  if (c.provider_session_id === null) return { eligible: false, reason: "no_conversation" };
  // After reclassification a signal death is sleeping; anything else (cancelled by a user stop) is not ours.
  // A queued resume the host refused at its session cap left its own generation `failed`.
  if (c.state !== "sleeping" && !(c.state === "failed" && (why === "signal" || queued))) return { eligible: false, reason: "not_resumable" };
  return { eligible: true };
}

// ---------------------------------------------------------------- the provider transcript tail (D5)

export type TurnState = "idle" | "mid_turn" | "question" | "unknown";

/** The last `bytes` of a file as whole lines (the first, partial line is dropped). */
export function readTailLines(path: string, bytes = TRANSCRIPT_TAIL_BYTES): string[] {
  return readTail(path, bytes).lines;
}

/** readTailLines, and whether those lines are the whole file. */
function readTail(path: string, bytes: number): { lines: string[]; whole: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    // One byte before the window says whether its first line is whole.
    const start = Math.max(0, size - bytes - 1);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (start > 0) lines.shift(); // A partial line, or the empty rest of the byte before a whole one.
    return { lines: lines.filter((l) => l.trim() !== ""), whole: start === 0 };
  } finally {
    closeSync(fd);
  }
}

function records(lines: readonly string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const value = JSON.parse(line) as unknown;
      if (typeof value === "object" && value !== null) out.push(value as Record<string, unknown>);
    } catch {
      // A half-written last line (an abrupt kill) is skipped.
    }
  }
  return out;
}

/** Claude: the last classified main-conversation record decides. */
export function claudeTurnState(lines: readonly string[]): TurnState {
  const all = records(lines);
  for (let i = all.length - 1; i >= 0; i--) {
    const kind = classifyClaudeRecord(all[i]!);
    if (kind === null) continue;
    if (kind === "assistant:ask_user") return "question";
    if (kind === "assistant:end_turn" || kind === "system:turn_duration" || kind === "user:interrupted" || kind === "assistant:api_error") return "idle";
    return "mid_turn";
  }
  return "unknown";
}

/**
 * Copilot's last parent model iteration; a tool-request iteration is still mid-turn. `whole`: the
 * lines are the whole file. Otherwise an iteration cut before its message may have asked for tools.
 */
export function copilotTurnState(lines: readonly string[], whole = true): TurnState {
  let state: TurnState = "unknown";
  let tools = false;
  let known = whole;
  let interrupted = false;
  for (const e of records(lines)) {
    if (e["agentId"] !== undefined || e["checkpoint"] === true || e["ephemeral"] === true) continue;
    const d = e["data"] as Record<string, unknown> | undefined;
    if (!d || typeof d !== "object") continue;
    const type = e["type"];
    if (type === "assistant.message" || type === "assistant.turn_start" || type === "abort") known = true;
    if (type === "assistant.message") tools = Array.isArray(d["toolRequests"]) && d["toolRequests"].length > 0;
    if (type === "assistant.turn_start" || type === "user.message" && d["source"] === undefined) { state = "mid_turn"; interrupted = false; }
    if (type === "tool.execution_start") state = d["toolName"] === "ask_user" ? "question" : "mid_turn";
    if (type === "permission.requested" && d["resolvedByHook"] !== true) state = "question";
    if (type === "abort") { state = "idle"; tools = false; interrupted = true; }
    if (type === "assistant.turn_end" && (!tools || interrupted)) state = known ? "idle" : "unknown";
  }
  return state;
}

/**
 * Gemini: the chat's newest status record. A model reply without tool calls, a cancel, or an error
 * ended the turn; a pending `ask_user` call is a question; a prompt or other tool calls are mid-turn
 * (a tool awaiting approval is recorded as "scheduled", the same as one about to run).
 */
export function geminiTurnState(lines: readonly string[]): TurnState {
  const all = records(lines);
  for (let i = all.length - 1; i >= 0; i--) {
    const kind = classifyGeminiRecord(all[i]!);
    if (kind === null) continue;
    if (kind === "user") return "mid_turn";
    if (kind !== "gemini.tool_calls") return "idle";
    const calls = all[i]!["toolCalls"] as Array<Record<string, unknown> | null>;
    const open = (c: Record<string, unknown> | null) => c !== null && typeof c === "object" && !["success", "error", "cancelled"].includes(String(c["status"]));
    return calls.some((c) => open(c) && c!["name"] === "ask_user") ? "question" : "mid_turn";
  }
  return "unknown";
}

/**
 * Antigravity: the transcript's newest step; an `ask_question` call with no result yet is a question.
 * A turn cancelled or failed while the model answers leaves no line, so `mid_turn` here can be a
 * finished turn: the daemon also asks HookObservationSink.reportedIdle.
 */
export function antigravityTurnState(lines: readonly string[]): TurnState {
  let state: TurnState = "unknown";
  let open: number | null = null;
  for (const record of records(lines)) {
    const kind = classifyAntigravityRecord(record);
    if (kind === null) continue;
    open = antigravityOpenQuestion(open, record, kind);
    state = open !== null ? (antigravityQuestionShown(open, Number(record["step_index"])) ? "question" : "mid_turn") : kind === "reply" || kind === "cancelled" ? "idle" : "mid_turn";
  }
  return state;
}

/**
 * Codex: the rollout's last turn event (task_started/turn_started vs task_complete/turn_complete/turn_aborted).
 * Nothing else in it says the turn is open, so a long turn's start can lie many megabytes back; only
 * event lines are parsed on the way there.
 */
export function codexTurnState(lines: readonly string[]): TurnState {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes('"event_msg"')) continue;
    const r = records([lines[i]!])[0];
    if (r?.["type"] !== "event_msg") continue;
    const kind = (r["payload"] as Record<string, unknown> | undefined)?.["type"];
    if (kind === "task_complete" || kind === "turn_complete" || kind === "turn_aborted") return "idle";
    if (kind === "task_started" || kind === "turn_started") return "mid_turn";
    if (kind === "request_user_input") return "question";
  }
  return "unknown";
}

/** Kimi: the main agent's last turn record in its wire log. */
export function kimiTurnState(lines: readonly string[]): TurnState {
  const all = records(lines);
  for (let i = all.length - 1; i >= 0; i--) {
    const kind = classifyKimiRecord(all[i]!);
    if (kind === null) continue;
    if (kind === "interaction.request.question" || kind === "interaction.request.user_tool") return "question";
    if (kind.startsWith("turn.ended.")) return "idle";
    return "mid_turn";
  }
  return "unknown";
}

/** Codex rollouts are named `rollout-<time>-<thread id>.jsonl` under sessions/YYYY/MM/DD; newest folders first. */
export function findCodexRollout(codexHome: string, threadId: string): string | null {
  const root = join(codexHome, "sessions");
  const desc = (dir: string): string[] => {
    try { return readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; }
  };
  const suffix = `-${threadId}.jsonl`;
  for (const y of desc(root)) for (const m of desc(join(root, y))) for (const d of desc(join(root, y, m))) {
    let names: string[];
    try { names = readdirSync(join(root, y, m, d)); } catch { continue; }
    const hit = names.find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
    if (hit !== undefined) return join(root, y, m, d, hit);
  }
  return null;
}

/** Where this agent's conversation is on disk, or null when it cannot be found. */
export function transcriptPathFor(c: Pick<RestartCandidate, "provider" | "provider_session_id" | "provider_home" | "cwd" | "session_id" | "runtime_epoch">, home = homedir()): string | null {
  try {
    if (c.provider === "claude") {
      const id = c.provider_session_id ?? claudeSessionIdFor(c.session_id, c.runtime_epoch);
      const path = claudeTranscriptPath(c.provider_home ?? join(home, ".claude"), c.cwd, id);
      return path !== null && existsSync(path) ? path : null;
    }
    if (c.provider === "copilot") {
      const path = c.provider_session_id === null ? null : copilotTranscriptPath(c.provider_home ?? join(home, ".copilot"), c.provider_session_id);
      return path !== null && existsSync(path) ? path : null;
    }
    if (c.provider === "gemini") {
      return c.provider_session_id === null ? null : geminiTranscriptPath(c.provider_home ?? join(home, ".gemini"), c.cwd, c.provider_session_id);
    }
    if (c.provider === "antigravity") {
      const path = c.provider_session_id === null ? null : antigravityTranscriptPath(c.provider_home ?? join(home, ".gemini", "antigravity-cli"), c.provider_session_id);
      return path !== null && existsSync(path) ? path : null;
    }
    if (c.provider === "grok") return grokTranscriptPath(c.provider_home ?? join(home, ".grok"), c.cwd, c.provider_session_id ?? grokSessionIdFor(c.session_id, c.runtime_epoch));
    if (c.provider === "codex") {
      return c.provider_session_id === null ? null : findCodexRollout(c.provider_home ?? join(home, ".codex"), c.provider_session_id);
    }
    if (c.provider === "kimi") {
      if (c.provider_session_id === null) return null;
      const found = locateKimiWire({ cwd: c.cwd, provider_home: c.provider_home ?? join(home, ".kimi-code"), spawned_at: 0, provider_session_id: c.provider_session_id, resumed_provider_session_id: c.provider_session_id });
      return found.ok ? found.path : null;
    }
  } catch {
    return null;
  }
  return null;
}

const TURN_READERS: Readonly<Record<string, (lines: readonly string[], whole: boolean) => TurnState>> = {
  claude: claudeTurnState, codex: codexTurnState, kimi: kimiTurnState, copilot: copilotTurnState, gemini: geminiTurnState, antigravity: antigravityTurnState, grok: grokTurnState,
};

/**
 * D5: the agent's turn state at the stop, from its provider transcript. Never throws. KAI-247: a tail
 * that does not say (a long Codex turn, or one record larger than the tail) is read further back, to
 * the file's start if need be; an `unknown` turn would leave a played agent idle without its note.
 */
export function turnStateOf(c: Parameters<typeof transcriptPathFor>[0], home = homedir()): TurnState {
  const path = transcriptPathFor(c, home);
  if (path === null) return "unknown";
  try {
    const read = TURN_READERS[c.provider];
    if (read === undefined) return "unknown";
    for (let bytes = TRANSCRIPT_TAIL_BYTES; ; bytes *= TRANSCRIPT_TAIL_GROWTH) {
      const { lines, whole } = readTail(path, bytes);
      const turn = read(lines, whole);
      if (turn !== "unknown" || whole) return turn;
    }
  } catch {
    return "unknown";
  }
}

/** The note an auto-resumed agent receives, or null: an idle agent resumes at its prompt and spends nothing. */
export function noteFor(turn: TurnState, reason?: SuspendReason): string | null {
  const paused = reason === "pause" || reason === USER_PAUSE;
  return turn === "mid_turn" ? (paused ? PAUSE_MID_TURN_NOTE : MID_TURN_NOTE) : turn === "question" ? (paused ? PAUSE_QUESTION_NOTE : QUESTION_NOTE) : null;
}

/**
 * When a resumed generation may be typed its note: its durable state is waiting_input (row 4 of a
 * resume lands there once the process runs) and its TUI is drawn, so its output has been quiet for
 * NOTE_QUIET_MS and NOTE_MIN_WAIT_MS have passed. `box`: the provider's input box must show as well
 * (Kimi). KAI-247: the box alone is no sign, because a resumed screen starts as the last screen of
 * the generation before, box included; a note typed then reaches a TUI that does not read yet.
 */
export function noteReady(reads: { state(): Promise<string | null>; headSeq(): Promise<number | null>; box?(): Promise<boolean>; now(): number }): () => Promise<boolean> {
  const since = reads.now();
  let last: number | null = null;
  let quietSince = since;
  return async () => {
    if ((await reads.state()) !== "waiting_input") return false;
    const head = await reads.headSeq();
    const now = reads.now();
    if (head === null) return false;
    if (head !== last) { last = head; quietSince = now; }
    if (now - since < NOTE_MIN_WAIT_MS || now - quietSince < NOTE_QUIET_MS) return false;
    return reads.box === undefined || await reads.box();
  };
}

// ---------------------------------------------------------------- the auto-resume engine

export interface AutoResumePorts {
  /** `sessions.resume_after_restart`, read now. */
  settingOn(): boolean;
  /**
   * Ended generations whose row changed at or after `since` (restart.candidates), plus (KAI-220)
   * the sleeping ones a pause at or after `pausedSince` closed, however long ago their row changed.
   */
  candidates(since: number, pausedSince?: number): Promise<RestartCandidate[]>;
  /** row 11 to sleeping for an OS-stop signal death (restart.reclassify). */
  reclassify(c: RestartCandidate, why: LiveAtStopWhy, ctx: RestartContext): Promise<boolean>;
  /** session.resume; answers the new generation's key, or throws. */
  resume(c: RestartCandidate): Promise<{ session_id: string; runtime_epoch: number }>;
  /** D5's note, typed once the resumed generation is at waiting_input and its TUI is drawn: sent, not_sent (never ready), or unknown. */
  note(key: { session_id: string; runtime_epoch: number }, provider: string, text: string): Promise<string>;
  /** `endedAt`: seenEndOf. */
  turnState(c: RestartCandidate, endedAt: number): TurnState | Promise<TurnState>;
  sleep(ms: number): Promise<void>;
  trace(event: string, fields: object): void;
  /** Default: resumeVerified (the resume intent's own check). */
  verified?(c: RestartCandidate): boolean;
  /** Live generations on the PTY host now; with `capacity`, a resume waits for a free slot. */
  liveCount?(): Promise<number>;
  /** The cap in force, read once a pass (KAI-178: it follows Settings › Maximum agents); default HOST_MAX_SESSIONS. */
  capacity?: number | (() => Promise<number>);
}

/** A turn read by a pass, and the generation it belongs to: the one that ended, or our own refused resume of it. */
export interface KeptTurn { turn: TurnState; runtime_epoch: number }

export interface AutoResumeSummary {
  /** KAI-220: `paused` is session.resume_paused; `pause_expired` is a pause's hold running out. */
  mode: "startup" | "host_lost" | "suspend_cancelled" | "queue" | "paused" | "pause_expired";
  live_at_stop: number;
  reclassified: number;
  resumed: string[];
  noted: string[];
  skipped: Record<string, number>;
  failed: { session_id: string; message: string }[];
  /** Eligible, but the host is at its session cap: resumed later, in this order. */
  queued: ({ session_id: string; why: LiveAtStopWhy } & KeptTurn)[];
}

/** Resume order when slots are scarce: mid-turn work first, then a pending question, then idle; newest first within each. */
const TURN_PRIORITY: Record<TurnState, number> = { mid_turn: 0, question: 1, unknown: 2, idle: 3 };

/** The host refused at its cap (inside E_SPAWN_FAILED), or kairosd's room check did (KAI-166: code E_LIMIT_SESSIONS, no generation written). */
const atCap = (code: string | undefined, message: string): boolean => code === "E_LIMIT_SESSIONS" || message.includes("E_LIMIT_SESSIONS");

/** Types an agent's one note after its resume, retrying while its TUI is not ready; whether it was sent. Never throws. */
export async function typeNote(ports: Pick<AutoResumePorts, "note" | "sleep" | "trace">, key: { session_id: string; runtime_epoch: number }, provider: string, text: string, turn: TurnState): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    const outcome = await ports.note(key, provider, text).catch(() => "not_sent");
    ports.trace("restart.note", { session_id: key.session_id, runtime_epoch: key.runtime_epoch, turn, outcome, attempt });
    if (outcome === "sent") return true;
    if (outcome !== "not_sent" || attempt >= NOTE_ATTEMPTS) return false;
    await ports.sleep(NOTE_RETRY_MS);
  }
}

/**
 * One pass: classify, then resume what is eligible, highest priority first, one at a time,
 * `RESUME_STAGGER_MS` apart. Notes are typed in the background after each resume, so a slow TUI
 * never holds up the next agent. When the PTY host is at its session cap (counted before each
 * resume, or refused with E_LIMIT_SESSIONS), the rest are queued, in order, never failed.
 * `only`: restrict to these sessions (a host loss or a cancelled suspend names its own).
 * `queued`: sessions an earlier pass judged live at the stop and queued; their own row has changed since.
 * `turns`: the turn that earlier pass read for them, while the time of their end was still
 * known. A generation started since (a resume by hand) has its own turn, so it is read again.
 * `pausedSince`: also read pauses this old (a queued pause); default `ctx.pauses.since`.
 */
export async function runAutoResume(ports: AutoResumePorts, ctx: RestartContext, mode: AutoResumeSummary["mode"], options: { since: number; only?: ReadonlySet<string>; queued?: ReadonlyMap<string, LiveAtStopWhy>; turns?: ReadonlyMap<string, KeptTurn>; pausedSince?: number }): Promise<AutoResumeSummary> {
  const summary: AutoResumeSummary = { mode, live_at_stop: 0, reclassified: 0, resumed: [], noted: [], skipped: {}, failed: [], queued: [] };
  const pausedSince = options.pausedSince ?? ctx.pauses?.since;
  const all = await (pausedSince === undefined ? ports.candidates(options.since) : ports.candidates(options.since, pausedSince));
  const settingOn = ports.settingOn();
  const notes: Promise<void>[] = [];
  const ready: { c: RestartCandidate; why: LiveAtStopWhy; turn: TurnState }[] = [];
  for (const c of all) {
    if (options.only !== undefined && !options.only.has(c.session_id)) continue;
    // A queued session resumed by hand and then paused by the user left the queue's claim behind.
    if (c.suspend?.reason === USER_PAUSE) continue;
    const why = options.queued?.get(c.session_id) ?? liveAtStop(c, ctx);
    if (why === null) continue;
    summary.live_at_stop += 1;
    // Classification does not depend on the setting: an OS stop is never `failed` (criterion 2).
    if (needsReclassify(c, why) && (await ports.reclassify(c, why, ctx).catch(() => false))) {
      summary.reclassified += 1;
      c.state = "sleeping";
    }
    const asked = ctx.pauses?.explicit === true && c.suspend?.reason === "pause";
    const verdict = eligibility(c, why, settingOn || asked, ports.verified !== undefined ? ports.verified(c) : resumeVerified(c), options.queued?.has(c.session_id) === true);
    if (!verdict.eligible) {
      summary.skipped[verdict.reason] = (summary.skipped[verdict.reason] ?? 0) + 1;
      ports.trace("restart.resume_skipped", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, why, reason: verdict.reason });
      continue;
    }
    // A suspended agent's turn was read before its interrupt; the interrupt itself ends the turn.
    const kept = options.turns?.get(c.session_id);
    const known = [c.suspend?.turn, kept?.runtime_epoch === c.runtime_epoch ? kept.turn : undefined].find((t) => t !== undefined && t !== "unknown");
    const turn = known ?? await ports.turnState(c, seenEndOf(c, ctx));
    ready.push({ c, why, turn });
  }
  ready.sort((x, y) => TURN_PRIORITY[x.turn] - TURN_PRIORITY[y.turn] || y.c.updated_at - x.c.updated_at);
  const capacity = typeof ports.capacity === "function" ? await ports.capacity().catch(() => HOST_MAX_SESSIONS) : ports.capacity ?? HOST_MAX_SESSIONS;
  /** `refusedEpoch`: the generation the refused resume of `ready[from]` wrote, when it wrote one. */
  const queue = (from: number, live: number | null, refusedEpoch?: unknown): void => {
    for (const [i, { c, why, turn }] of ready.slice(from).entries()) {
      summary.queued.push({ session_id: c.session_id, why, turn, runtime_epoch: i === 0 && typeof refusedEpoch === "number" ? refusedEpoch : c.runtime_epoch });
      ports.trace("restart.resume_queued", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, why, turn, position: summary.queued.length, live, capacity });
    }
  };
  for (let i = 0; i < ready.length; i += 1) {
    const { c, why, turn } = ready[i]!;
    if (i > 0) await ports.sleep(RESUME_STAGGER_MS);
    const live = ports.liveCount === undefined ? null : await ports.liveCount().catch(() => null);
    if (live !== null && live >= capacity) { queue(i, live); break; }
    try {
      const key = await ports.resume(c);
      summary.resumed.push(c.session_id);
      ports.trace("restart.resumed", { session_id: c.session_id, from_epoch: c.runtime_epoch, runtime_epoch: key.runtime_epoch, why, turn });
      const text = noteFor(turn, c.suspend?.reason);
      if (text !== null) {
        notes.push(typeNote(ports, key, c.provider, text, turn).then((sent) => { if (sent) summary.noted.push(c.session_id); }));
      }
    } catch (error) {
      const message = String((error as { error?: { message?: string } })?.error?.message ?? (error as Error)?.message ?? error).slice(0, 300);
      // Another launch took the last slot between the count and the spawn: this one waits too.
      const refusal = (error as { error?: { code?: string; details?: { session?: { runtime_epoch?: unknown } | null } } })?.error;
      if (atCap(refusal?.code, message)) { queue(i, live, refusal?.details?.session?.runtime_epoch); break; }
      summary.failed.push({ session_id: c.session_id, message });
      ports.trace("restart.resume_failed", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, message });
    }
  }
  await Promise.all(notes);
  return summary;
}

// ---------------------------------------------------------------- suspend for restart (D4)

export interface SuspendTarget {
  session_id: string;
  runtime_epoch: number;
  provider: string;
}

export interface SuspendPorts {
  /** Live durable generations now. */
  live(): Promise<SuspendTarget[]>;
  /** Records the suspend (event session.suspended) before anything is sent; false when the generation is gone. */
  record(t: SuspendTarget, reason: SuspendReason, turn: TurnState): Promise<boolean>;
  turnState(t: SuspendTarget): Promise<TurnState>;
  /** Writes raw bytes to the session's input (takes the writer lease); throws when nothing was sent. */
  keys(t: SuspendTarget, bytes: string): Promise<void>;
  /** Types `text` as a bracketed paste, then Enter. */
  type(t: SuspendTarget, text: string): Promise<void>;
  /** Whether the generation's process has ended. */
  ended(t: SuspendTarget): Promise<boolean>;
  /** Whether the agent is back at its prompt (durable waiting_input, or quiet output). */
  atPrompt(t: SuspendTarget): Promise<boolean>;
  /** The terminate path (host SIGHUP, SIGTERM, then kill after `graceMs`). */
  terminate(t: SuspendTarget, graceMs: number): Promise<void>;
  /** Checkpoints storage so nothing queued is lost when the OS kills kairosd. */
  flush(): Promise<void>;
  now(): number;
  sleep(ms: number): Promise<void>;
  trace(event: string, fields: object): void;
}

export interface SuspendResult {
  suspended: number;
  forced: number;
  already_ended: number;
}

/** Phase budgets as fractions of the deadline: interrupt wait, quit wait, terminate grace. */
const PROMPT_SHARE = 0.25;
const QUIT_SHARE = 0.4;
const POLL_MS = 200;

async function until(ports: SuspendPorts, deadline: number, check: () => Promise<boolean>): Promise<boolean> {
  for (;;) {
    if (await check().catch(() => false)) return true;
    if (ports.now() >= deadline) return false;
    await ports.sleep(Math.min(POLL_MS, Math.max(1, deadline - ports.now())));
  }
}

/** One session's safe closure: interrupt, wait for the prompt, quit, wait, then terminate. */
async function closeOne(ports: SuspendPorts, t: SuspendTarget, reason: SuspendReason, start: number, deadlineMs: number): Promise<"suspended" | "forced" | "already_ended"> {
  if (await ports.ended(t).catch(() => false)) return "already_ended";
  const turn = await ports.turnState(t).catch((): TurnState => "unknown");
  if (!(await ports.record(t, reason, turn).catch(() => false))) return "already_ended";
  const interrupt = INTERRUPT_KEYS[t.provider];
  const quit = QUIT_KEYS[t.provider];
  try {
    let atPrompt = false;
    if (interrupt !== undefined) {
      await ports.keys(t, interrupt);
      atPrompt = await until(ports, start + deadlineMs * PROMPT_SHARE, () => ports.atPrompt(t));
    }
    if (quit !== undefined && (atPrompt || quit.prompt_only !== true) && !(await ports.ended(t).catch(() => false))) {
      await ports.type(t, quit.text);
      const quitBy = start + deadlineMs * (PROMPT_SHARE + QUIT_SHARE);
      const confirmAt = Math.min(quitBy, ports.now() + 1_500);
      if (!(await until(ports, confirmAt, () => ports.ended(t))) && quit.confirm) await ports.keys(t, "\r");
      if (await until(ports, quitBy, () => ports.ended(t))) return "suspended";
    }
  } catch (error) {
    ports.trace("restart.suspend_input_failed", { ...t, message: String((error as Error)?.message ?? error).slice(0, 300) });
  }
  if (await ports.ended(t).catch(() => false)) return "suspended";
  // The CLI did not leave on its own: the terminate path, with what is left of the deadline.
  const left = start + deadlineMs - SUSPEND_ANSWER_MARGIN_MS - ports.now();
  await ports.terminate(t, Math.max(0, Math.min(5_000, Math.floor(left / 2)))).catch((error: unknown) => ports.trace("restart.suspend_terminate_failed", { ...t, message: String((error as Error)?.message ?? error).slice(0, 300) }));
  return "forced";
}

/**
 * session.suspend_for_restart: every live session closes in parallel; the answer comes before the
 * deadline. A session still closing at the deadline counts as forced: the terminate path is
 * already under way, and kairos-pty's own SIGTERM drain ends anything left. A pause (KAI-220)
 * closes agent sessions only: shells and command sessions keep running.
 */
export async function suspendAll(ports: SuspendPorts, reason: SuspendReason, deadlineMs: number): Promise<SuspendResult> {
  const start = ports.now();
  const targets = (await ports.live()).filter((t) => reason !== "pause" || t.provider !== PAUSE_SPARES_PROVIDER);
  const result: SuspendResult = { suspended: 0, forced: 0, already_ended: 0 };
  const pending = new Set<string>(targets.map((t) => t.session_id));
  const work = Promise.all(targets.map(async (t) => {
    const outcome = await closeOne(ports, t, reason, start, deadlineMs).catch((): "forced" => "forced");
    pending.delete(t.session_id);
    result[outcome] += 1;
  }));
  const answerAt = start + deadlineMs - SUSPEND_ANSWER_MARGIN_MS;
  const timedOut = await Promise.race([work.then(() => false), ports.sleep(Math.max(0, answerAt - ports.now() - 500)).then(() => true)]);
  // The answer is fixed now; closures still running finish in the background.
  const answer: SuspendResult = { ...result, forced: result.forced + (timedOut ? pending.size : 0) };
  if (timedOut) {
    ports.trace("restart.suspend_deadline", { pending: pending.size });
    for (const t of targets) if (pending.has(t.session_id)) void ports.terminate(t, 0).catch(() => {});
  }
  await Promise.race([ports.flush().catch(() => {}), ports.sleep(Math.max(0, answerAt - ports.now()))]);
  ports.trace("restart.suspended", { reason, ...answer, ms: ports.now() - start });
  return answer;
}
