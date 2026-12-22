// Ori Code's own conversation store (KAI-344), read only. Kairos gives each conversation a JSONL store:
//   <provider_home>/<conversation id>/sessions/<conversation id>.json   summary, with default_thread_id
//   <provider_home>/<conversation id>/threads/<thread id>/state.json    live run state and user inputs
// `state.json` is rewritten on every change. Its `core.run` document says whether a turn runs, what it
// waits for, and how the last one ended, so status needs no guess from message text. Model output and
// tool I/O never become observations; the user's own inputs travel only as prompts.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation, type Observation } from "@kairos/domain";
import type { TranscriptContext, TranscriptPrompt, TranscriptReader, TranscriptSource } from "./adapter.js";
import { gatedValue, statusPolicyFor, type ManifestEntry } from "./manifest.js";
import { oriConversationIdFor } from "./openrouter.js";

export const ORI_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const THREAD = /^thr_[0-9a-z]{8,64}$/;
const MAX_STATE_BYTES = 32 << 20;
const PROMPT_BYTES = 60 * 1024;
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;

/** A regular file's JSON object. No-follow and nonblocking, so a planted link or FIFO never redirects or stalls the read. */
function readJson(path: string): { ok: true; value: Record<string, unknown> } | { ok: false; code: string } {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { ok: false, code: "E_NOT_FILE" };
    if (stat.size > MAX_STATE_BYTES) return { ok: false, code: "E_TOO_LARGE" };
    const data = Buffer.alloc(stat.size);
    let read = 0;
    while (read < data.length) { const n = readSync(fd, data, read, data.length - read, read); if (n === 0) break; read += n; }
    const value = object(JSON.parse(data.subarray(0, read).toString("utf8")));
    return value ? { ok: true, value } : { ok: false, code: "E_JSON" };
  } catch (error) {
    return { ok: false, code: error instanceof SyntaxError ? "E_JSON" : (error as NodeJS.ErrnoException).code ?? "unknown" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The conversation's main thread folder, once Ori has created it, or null. */
export function oriThreadDir(home: string, conversation: string): string | null {
  if (!ORI_CONVERSATION_ID.test(conversation)) return null;
  const store = join(home, conversation);
  const session = readJson(join(store, "sessions", `${conversation}.json`));
  const summary = session.ok ? object(session.value["summary"]) : null;
  const thread = summary?.["id"] === conversation ? summary["default_thread_id"] : null;
  return typeof thread === "string" && THREAD.test(thread) ? join(store, "threads", thread) : null;
}

/** The run state's key and time, or null when it says nothing about a turn. */
export function classifyOriRun(run: Record<string, unknown>): { key: string; at: number; ends: boolean } | null {
  const turn = object(run["turn"]);
  const time = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
  if (turn !== null) {
    const started = time(turn["started_at_ms"]);
    if (started === null) return null;
    const tools = (Array.isArray(run["running_tools"]) ? run["running_tools"] : []).map((t) => time(object(t)?.["started_at_ms"])).filter((t): t is number => t !== null);
    const at = Math.max(started, ...tools);
    const waits = Array.isArray(run["waits"]) ? run["waits"] : [];
    // Any wait needs the person; only ask_user was seen live, so another kind keeps its own key.
    if (waits.length > 0) return { key: waits.every((w) => object(object(w)?.["prompt"])?.["type"] === "ask_user") ? "wait.ask_user" : "wait.other", at, ends: false };
    return { key: "turn", at, ends: false };
  }
  const last = object(run["last_turn"]);
  const at = time(last?.["ended_at_ms"]);
  const type = object(last?.["result"])?.["type"];
  if (at === null || typeof type !== "string") return null;
  return { key: type === "completed" || type === "cancelled" ? `turn.${type}` : "turn.failed", at, ends: true };
}

/** Kairos takes UUID-shaped event ids; Ori's are `inp_…`, unique in a conversation. */
function promptEventId(conversation: string, input: string): string {
  const h = createHash("sha256").update(`${conversation}:${input}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** A user input's text, or null for another author or a non-text input. */
function inputText(input: Record<string, unknown>): string | null {
  if (object(input["author"])?.["kind"] !== "user" || !Array.isArray(input["content"])) return null;
  const parts = input["content"].map((p) => object(p)).filter((p) => p?.["type"] === "input_text" && typeof p["text"] === "string").map((p) => p!["text"] as string);
  const text = parts.join("");
  return text.trim() === "" ? null : text;
}

export function createOriTranscriptReader(path: string, conversation: string, ctx: TranscriptContext, entry: ManifestEntry): TranscriptReader {
  const policy = statusPolicyFor(entry);
  const map = gatedValue(entry.status_sources.find((s) => s.kind === "transcript")?.maps_to_runtime_states) ?? {};
  const seenInputs = new Set<string>();
  let lastSignature: string | null = null;
  return { poll(now) {
    const observations: Observation[] = []; const prompts: TranscriptPrompt[] = [];
    const file = readJson(path);
    // A read can land in the middle of a rewrite; the next change is polled again.
    if (!file.ok) return { observations, identity: null, prompts, problems: file.code === "ENOENT" ? [] : [`transcript read failed: ${file.code}`] };
    if (object(file.value["thread"])?.["session_id"] !== conversation) return { observations, identity: null, prompts, problems: ["transcript names another conversation"] };
    const documents = Array.isArray(file.value["documents"]) ? file.value["documents"] : [];
    const run = object(object(documents.find((d) => object(d)?.["kind"] === "core.run"))?.["value"]);
    const state = run === null ? null : classifyOriRun(run);
    const history = state !== null && state.at < ctx.spawned_at;
    // An explicit resume starts from the saved state: Ori writes nothing when it reopens an idle
    // conversation, and it continues a turn that was cut off by itself.
    const resumed = history && ctx.resumed_provider_session_id === conversation;
    const signature = state === null ? null : `${state.key}:${state.at}`;
    if (state !== null && signature !== lastSignature && (!history || resumed) && state.at <= now + 5_000 && Object.hasOwn(map, state.key)) {
      observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: resumed ? "ori:run:resume" : "ori:run", observed_at: resumed ? ctx.spawned_at : Math.min(state.at, now), received_at: now,
        state: map[state.key]!, provider_state: state.key, ends: state.ends && !resumed ? "turn" : null, detail: { provider_session_id: conversation } }, policy));
    }
    lastSignature = signature ?? lastSignature;
    const inputs = Object.values(object(file.value["inputs"]) ?? {}).map((i) => object(i)).filter((i): i is Record<string, unknown> => i !== null)
      .sort((a, b) => Number(a["created_at_ms"]) - Number(b["created_at_ms"]));
    for (const input of inputs) {
      const id = input["id"]; const at = input["created_at_ms"];
      if (typeof id !== "string" || id.length > 128 || typeof at !== "number" || !Number.isFinite(at) || at < ctx.spawned_at || seenInputs.has(id)) continue;
      seenInputs.add(id);
      const text = inputText(input);
      if (text === null) continue;
      const whole = Buffer.from(text.toWellFormed()); const capped = whole.subarray(0, PROMPT_BYTES);
      prompts.push({ provider_session_id: conversation, event_id: promptEventId(conversation, id), observed_at: Math.min(at, now), text: new StringDecoder("utf8").write(capped), truncated: capped.length < whole.length });
    }
    return { observations, identity: conversation, problems: [], prompts };
  } };
}

export function openrouterTranscriptSource(entry: ManifestEntry): TranscriptSource {
  const idFor = (ctx: TranscriptContext) => ctx.provider_session_id ?? oriConversationIdFor(ctx.binding.session_id, ctx.binding.runtime_epoch);
  return {
    // The thread's folder once it exists; until then the store root, where the conversation's folder appears.
    watchDir(ctx) { return oriThreadDir(ctx.provider_home, idFor(ctx)) ?? ctx.provider_home; },
    watchRecursive: true,
    locate(ctx) {
      const id = idFor(ctx);
      const dir = oriThreadDir(ctx.provider_home, id);
      return dir === null ? { ok: false, reason: "no Ori conversation file yet" } : { ok: true, path: join(dir, "state.json"), provider_session_id: id };
    },
    open(path, ctx) { return createOriTranscriptReader(path, idFor(ctx), ctx, entry); },
  };
}
