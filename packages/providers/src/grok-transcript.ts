// Exact native Grok Build session files (KAI-344). Status metadata and the user's typed input travel
// separately; model content and tool I/O never become observations.
//
// Grok 1.0 keeps `<home>/sessions/<encoded folder>/<session id>/`. `events.jsonl` has one line per step
// of a turn, `{ts, type, ...}`: turn_started, phase_changed, tool_started, permission_requested,
// permission_resolved, tool_completed, turn_ended and a few more. It holds no message text.
// `updates.jsonl` is the conversation; its `user_message_chunk` lines are the prompts.
//
// Seen only on Grok's API-key route. A session its background service runs for a signed-in account may
// write neither file (docs/evidence/grok-native-integration-plan.md, L1); this reader then finds nothing.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, type Observation } from "@kairos/domain";
import type { TranscriptContext, TranscriptPrompt, TranscriptReader, TranscriptSource } from "./adapter.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";

export const GROK_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const GROK_EVENTS_FILE = "events.jsonl";
export const GROK_UPDATES_FILE = "updates.jsonl";
const MAX_LINE = 1 << 20;
const MAX_READ = 8 << 20;
const MAX_PROMPT = 60 * 1024;
const QUESTION_TOOL = "ask_user_question";
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;

/**
 * The session's own folder, or null until Grok makes it. Grok names the group folder after the encoded
 * working folder, or a slug and a hash when that is too long, so a miss looks for the id in each group.
 */
export function grokSessionDir(home: string, cwd: string, id: string): string | null {
  if (!GROK_SESSION_ID.test(id)) return null;
  const sessions = join(home, "sessions");
  let real = cwd;
  try { real = realpathSync(cwd); } catch { /* A removed worktree keeps its recorded path. */ }
  const named = join(sessions, encodeURIComponent(real), id);
  if (existsSync(named)) return named;
  try {
    for (const group of readdirSync(sessions, { withFileTypes: true })) {
      if (group.isDirectory() && existsSync(join(sessions, group.name, id))) return join(sessions, group.name, id);
    }
  } catch { /* No sessions yet. */ }
  return null;
}

/** The session's event log, once it exists. */
export function grokTranscriptPath(home: string, cwd: string, id: string): string | null {
  const dir = grokSessionDir(home, cwd, id);
  return dir !== null && existsSync(join(dir, GROK_EVENTS_FILE)) ? join(dir, GROK_EVENTS_FILE) : null;
}

/** A durable resume argv proves the exact recorded target; fresh launches never inherit it. */
export function grokResumedSessionId(argv: unknown, recorded: string | null): string | null {
  if (!recorded || !GROK_SESSION_ID.test(recorded) || !Array.isArray(argv)) return null;
  return argv[1] === "--resume" && argv[2] === recorded ? recorded : null;
}

export interface GrokTurn {
  /** Null before the first turn. */
  state: "running" | "approval" | "question" | "ended" | null;
  /** Approval requests without an answer; parallel tool calls can each have one. */
  approvals: number;
  question: boolean;
}
export const GROK_NO_TURN: GrokTurn = { state: null, approvals: 0, question: false };

/** The turn after one event record. An approval outranks an open question: Grok shows it first. */
export function grokTurnAfter(turn: GrokTurn, r: Record<string, unknown>): GrokTurn {
  const type = r["type"]; const asks = r["tool_name"] === QUESTION_TOOL;
  if (type === "turn_started") return { state: "running", approvals: 0, question: false };
  if (type === "turn_ended") return { state: "ended", approvals: 0, question: false };
  let { approvals, question } = turn;
  // Grok files an approval for its question tool too and answers it itself, so only the tool's own
  // start and end count.
  if (type === "tool_started" && asks) question = true;
  else if (type === "tool_completed" && asks) question = false;
  else if (type === "permission_requested" && !asks) approvals += 1;
  else if (type === "permission_resolved" && !asks) approvals = Math.max(0, approvals - 1);
  else if (typeof type !== "string" || !/^(?:loop_started|phase_changed|first_token|tool_started|tool_completed|permission_requested|permission_resolved)$/.test(type)) return turn;
  return { state: approvals > 0 ? "approval" : question ? "question" : "running", approvals, question };
}

/** The manifest key for a turn's state; a turn that did not complete names its outcome. */
function stateKey(turn: GrokTurn, r: Record<string, unknown>): string | null {
  if (turn.state === "approval") return "permission_requested";
  if (turn.state === "question") return QUESTION_TOOL;
  if (turn.state === "running") return "turn_started";
  if (turn.state !== "ended") return null;
  const outcome = r["outcome"];
  return outcome === "cancelled" || outcome === "error" || outcome === "interrupted" ? `turn_ended.${outcome}` : "turn_ended";
}

/** The state a session's event log ends in, for a restart that has to say what was interrupted. */
export function grokTurnState(lines: readonly string[]): "idle" | "mid_turn" | "question" | "unknown" {
  let turn = GROK_NO_TURN;
  for (const line of lines) {
    if (line.trim() === "") continue;
    try { const r = object(JSON.parse(line)); if (r !== null) turn = grokTurnAfter(turn, r); } catch { /* A torn last line says nothing. */ }
  }
  return turn.state === null ? "unknown" : turn.state === "ended" ? "idle" : turn.state === "question" ? "question" : "mid_turn";
}

function eventId(...parts: (string | number)[]): string {
  const h = createHash("sha256").update(`kairos:grok:${parts.join(":")}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Tails one JSONL file inside the session folder: whole lines only, bounded, never through a link. */
class Tail {
  readonly #path: string;
  #offset = 0; #pending = ""; #decoder = new StringDecoder("utf8"); #dropping = false; #file: string | null = null;
  constructor(path: string) { this.#path = path; }
  /** `restarted`: the file was replaced or cut, and is read from its start again. */
  read(problem: (text: string) => void): { records: Record<string, unknown>[]; caughtUp: boolean; restarted: boolean } {
    const records: Record<string, unknown>[] = []; let restarted = false; let fd: number | undefined;
    try {
      // NONBLOCK avoids hanging on a planted FIFO; NOFOLLOW and the descriptor check fence replacement races.
      fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd); const named = lstatSync(this.#path);
      if (!stat.isFile() || stat.dev !== named.dev || stat.ino !== named.ino) throw Object.assign(new Error("replaced while opening"), { code: "E_JOURNAL_PATH" });
      const current = `${stat.dev}:${stat.ino}`;
      if (stat.size < this.#offset || (this.#file !== null && this.#file !== current)) {
        this.#offset = 0; this.#pending = ""; this.#decoder = new StringDecoder("utf8"); this.#dropping = false; restarted = true;
      }
      this.#file = current;
      const bytes = Buffer.alloc(Math.min(stat.size - this.#offset, MAX_READ));
      const n = bytes.length > 0 ? readSync(fd, bytes, 0, bytes.length, this.#offset) : 0;
      this.#offset += n;
      let chunk = this.#decoder.write(bytes.subarray(0, n));
      if (this.#dropping) { const end = chunk.indexOf("\n"); chunk = end < 0 ? "" : chunk.slice(end + 1); if (end >= 0) this.#dropping = false; }
      const lines = (this.#pending + chunk).split("\n"); this.#pending = lines.pop() ?? "";
      if (this.#pending.length > MAX_LINE) { this.#pending = ""; this.#dropping = true; problem("oversize transcript line"); }
      for (const line of lines) {
        if (line.trim() === "") continue;
        if (line.length > MAX_LINE) { problem("oversize transcript line"); continue; }
        let r: Record<string, unknown> | null = null;
        try { r = object(JSON.parse(line)); } catch { /* Reported below. */ }
        if (r === null) problem("malformed transcript JSON"); else records.push(r);
      }
      return { records, restarted, caughtUp: this.#offset === stat.size && this.#pending === "" && !this.#dropping };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") problem(`transcript read failed: ${code ?? "unknown"}`);
      return { records, restarted, caughtUp: false };
    } finally { if (fd !== undefined) closeSync(fd); }
  }
}

/** The prompt a `user_message_chunk` update carries, or null for any other line. */
export function grokUserPrompt(r: Record<string, unknown>, session: string): { id: string; at: number; text: string } | null {
  const params = object(r["params"]); const update = object(params?.["update"]); const meta = object(params?.["_meta"]);
  if (r["method"] !== "session/update" || params?.["sessionId"] !== session || update?.["sessionUpdate"] !== "user_message_chunk") return null;
  const content = object(update["content"]); const id = meta?.["eventId"]; const at = meta?.["agentTimestampMs"];
  if (content?.["type"] !== "text" || typeof content["text"] !== "string" || content["text"].trim() === "" || typeof id !== "string" || typeof at !== "number" || !Number.isFinite(at)) return null;
  return { id, at, text: content["text"] };
}

export function createGrokTranscriptReader(path: string, ctx: TranscriptContext, entry: ManifestEntry, expected: string): TranscriptReader {
  const events = new Tail(path); const updates = new Tail(join(dirname(path), GROK_UPDATES_FILE));
  const policy = statusPolicyFor(entry);
  const map = gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
  let turn = GROK_NO_TURN; let bootstrapped = false;
  const captured = new Set<string>();
  return { poll(now) {
    const observations: Observation[] = []; const prompts: TranscriptPrompt[] = []; const problems: string[] = [];
    const problem = (text: string) => { if (problems.length < 5) problems.push(text); };
    let identity: string | null = null;
    const observe = (key: string, at: number, id: string | null, ends: boolean) => {
      const state = key === "resume:idle" ? "waiting_input" as const : map[key];
      if (state === undefined) return;
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: `grok:transcript:${key}`, observed_at: Math.min(at, now), received_at: now, state, provider_state: key,
        ends: ends ? "turn" : null, detail: { provider_session_id: expected, ...(id === null ? {} : { event_id: id }) } }, policy));
      identity = expected;
    };
    try {
      // `<home>/sessions/<group>/<id>/events.jsonl`, with no link on the way out of the provider's home.
      const dir = realpathSync(dirname(path));
      if (basename(path) !== GROK_EVENTS_FILE || basename(dir) !== expected || dirname(dirname(dir)) !== join(realpathSync(ctx.provider_home), "sessions")) throw Object.assign(new Error("unconfined transcript"), { code: "E_JOURNAL_PATH" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") problem(`transcript read failed: ${code ?? "unknown"}`);
      return { observations, identity, problems, prompts };
    }
    const log = events.read(problem);
    if (log.restarted) turn = GROK_NO_TURN;
    for (const [i, r] of log.records.entries()) {
      const at = typeof r["ts"] === "string" ? Date.parse(r["ts"]) : NaN;
      if (!Number.isFinite(at) || at > now + 5_000) continue;
      const before = turn; turn = grokTurnAfter(turn, r);
      const key = turn === before ? null : stateKey(turn, r);
      // Records from before this runtime set the turn's state but are never reported again.
      if (key === null || at < ctx.spawned_at) continue;
      // A step that changes nothing still shows the turn is alive; the newest one of a poll is enough.
      const next = log.records[i + 1];
      if (next !== undefined && before.state === turn.state && turn.state !== "ended") {
        const then = grokTurnAfter(turn, next);
        if (then !== turn && then.state === turn.state) continue;
      }
      observe(key, at, eventId(expected, key, String(r["ts"])), turn.state === "ended" || turn.state === "question");
    }
    // A resume restores an idle TUI. When the last process was cut off mid-turn, Grok writes its
    // turn_ended itself, reported above; otherwise only the history says the turn is over.
    if (!bootstrapped && ctx.resumed_provider_session_id === expected && log.caughtUp && turn.state === "ended" && observations.length === 0) observe("resume:idle", ctx.spawned_at, null, false);
    if (observations.length > 0) bootstrapped = true;
    for (const r of updates.read(problem).records) {
      const typed = grokUserPrompt(r, expected);
      if (typed === null || typed.at < ctx.spawned_at || typed.at > now + 5_000 || captured.has(typed.id)) continue;
      captured.add(typed.id);
      if (captured.size > 20_000) captured.delete(captured.values().next().value!);
      const bytes = Buffer.from(typed.text.toWellFormed()); const capped = bytes.subarray(0, MAX_PROMPT);
      prompts.push({ provider_session_id: expected, event_id: eventId(expected, "prompt", typed.id), observed_at: Math.min(typed.at, now), text: new StringDecoder("utf8").write(capped), truncated: capped.length < bytes.length });
      identity = expected;
    }
    return { observations, identity, problems, prompts };
  } };
}

/** `idFor` derives the id a fresh launch passed with `--session-id`. */
export function grokTranscriptSource(entry: ManifestEntry, idFor: (sessionId: string, epoch: number) => string): TranscriptSource {
  const target = (ctx: TranscriptContext) => ctx.provider_session_id ?? idFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
  return {
    // The session's own folder once Grok has made it; until then the folder where it, or its group, appears.
    watchDir(ctx) {
      const sessions = join(ctx.provider_home, "sessions"); const group = join(sessions, encodeURIComponent(ctx.cwd));
      return grokSessionDir(ctx.provider_home, ctx.cwd, target(ctx)) ?? [group, sessions].find((dir) => existsSync(dir)) ?? ctx.provider_home;
    },
    locate(ctx) {
      const id = target(ctx); const path = grokTranscriptPath(ctx.provider_home, ctx.cwd, id);
      return path !== null ? { ok: true, path, provider_session_id: id } : { ok: false, reason: "no Grok event log for this session yet" };
    },
    open(path, ctx) { return createGrokTranscriptReader(path, ctx, entry, target(ctx)); },
  };
}
