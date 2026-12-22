// OpenCode 2.6.6 stores V2 session messages in SQLite, not V1 JSON session files.
// Reads only session_v2 and session_message: credential/account/env_secret tables are never queried.
import { DatabaseSync } from "node:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { makeObservation } from "@kairos/domain";
import type { TranscriptContext, TranscriptSource } from "./adapter.js";
import { statusPolicyFor, type ManifestEntry } from "./manifest.js";

export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]{20,64}$/;
export const opencodeSessionId = (kairosId: string): string => `ses_${kairosId.replaceAll("-", "").toLowerCase()}`;
const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;
const expectedId = (ctx: TranscriptContext): string => ctx.provider_session_id ?? opencodeSessionId(ctx.binding.session_id);
const dbPath = (ctx: TranscriptContext): string => join(ctx.provider_home, "opencode.db");

/** Confined, regular SQLite database outside the agent worktree; read-only and short-lived. */
function read<T>(path: string, ctx: TranscriptContext, fn: (db: DatabaseSync) => T): T {
  if (resolve(path) !== resolve(dbPath(ctx))) throw new Error("path");
  const home = realpathSync(ctx.provider_home), cwd = realpathSync(ctx.cwd);
  if (home === cwd || home.startsWith(cwd + "/")) throw new Error("worktree");
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || realpathSync(path) !== join(home, "opencode.db")) throw new Error("file");
  const db = new DatabaseSync(path, { readOnly: true, enableForeignKeyConstraints: false, enableDoubleQuotedStringLiterals: false, allowExtension: false });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0;");
    const result = fn(db), after = lstatSync(path);
    if (before.dev !== after.dev || before.ino !== after.ino || after.isSymbolicLink()) throw new Error("replaced");
    return result;
  } finally { db.close(); }
}
function bound(db: DatabaseSync, ctx: TranscriptContext): boolean {
  const id = expectedId(ctx);
  if (!OPENCODE_SESSION_ID.test(id)) return false;
  const row = db.prepare("SELECT directory, parent_id FROM session_v2 WHERE id = ?").get(id);
  if (!row || row["parent_id"] !== null || typeof row["directory"] !== "string") return false;
  return realpathSync(row["directory"]) === realpathSync(ctx.cwd);
}

export function opencodeTranscriptSource(m: ManifestEntry): TranscriptSource {
  return {
    watchDir: ctx => ctx.provider_home,
    locate(ctx) {
      try { return read(dbPath(ctx), ctx, db => bound(db, ctx)) ? { ok: true, path: dbPath(ctx), provider_session_id: expectedId(ctx) } : { ok: false, reason: "OpenCode exact main session/worktree binding not found" }; }
      catch { return { ok: false, reason: "OpenCode session database unavailable" }; }
    },
    open(path, ctx) {
      // No newest-session inference: the preallocated ses_ identity is exact even before any report.
      let sequence = -1;
      let fileIdentity: string | null = null;
      let initial = true;
      return { poll(now) {
        const observations: ReturnType<typeof makeObservation>[] = [], prompts: { provider_session_id: string; event_id: string; observed_at: number; text: string; truncated: boolean }[] = [];
        try {
          const stat = lstatSync(path);
          const signature = `${stat.dev}:${stat.ino}`;
          if (fileIdentity !== null && fileIdentity !== signature) throw new Error("replaced");
          fileIdentity = signature;
          const rows = read(path, ctx, db => {
            if (!bound(db, ctx)) throw new Error("binding");
            if (initial) {
              const old = db.prepare("SELECT MAX(seq) AS seq FROM session_message WHERE session_id = ? AND time_created < ?").get(expectedId(ctx), ctx.spawned_at);
              if (typeof old?.["seq"] === "number") sequence = old["seq"];
              if (ctx.resumed_provider_session_id === expectedId(ctx)) {
                const last = db.prepare("SELECT type FROM session_message WHERE session_id = ? AND type IN ('user','idle') AND time_created < ? ORDER BY seq DESC LIMIT 1").get(expectedId(ctx), ctx.spawned_at);
                if (last?.["type"] === "idle") observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: "opencode:sqlite", observed_at: ctx.spawned_at, received_at: now, state: "waiting_input", provider_state: "resume:idle", detail: { provider_session_id: expectedId(ctx) } }, statusPolicyFor(m)));
              }
              initial = false;
            }
            return db.prepare("SELECT id, type, seq, time_created, CASE WHEN length(CAST(data AS BLOB)) <= 1048576 THEN data ELSE NULL END AS data FROM session_message WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT 512").all(expectedId(ctx), sequence);
          });
          for (const row of rows) {
            const seq = row["seq"], at = row["time_created"], kind = row["type"], raw = row["data"];
            if (typeof seq !== "number" || typeof at !== "number") continue;
            sequence = Math.max(sequence, seq);
            if (at < ctx.spawned_at || at > now || typeof raw !== "string" || Buffer.byteLength(raw) > 1_048_576) continue;
            if (kind !== "user" && kind !== "idle") continue;
            let data: Record<string, unknown> | null;
            try { data = object(JSON.parse(raw)); } catch { continue; }
            if (!data) continue;
            if (kind === "user" && typeof data["text"] === "string") {
              const bytes = Buffer.from(data["text"]);
              prompts.push({ provider_session_id: expectedId(ctx), event_id: String(row["id"]), observed_at: at, text: bytes.length > 65_536 ? new StringDecoder("utf8").write(bytes.subarray(0, 65_536)) : data["text"], truncated: bytes.length > 65_536 });
            }
            const outcome = data["outcome"];
            const state = kind === "user" ? "running" : "waiting_input";
            // An idle record with failed/cancelled outcome is never labelled a successful turn end.
            const providerState = kind === "user" ? "user" : outcome === "succeeded" ? "idle" : "idle_error";
            observations.push(makeObservation({ ...ctx.binding, source: "transcript", channel: "opencode:sqlite", observed_at: at, received_at: now, state, provider_state: providerState, detail: { provider_session_id: expectedId(ctx) } }, statusPolicyFor(m)));
          }
          return { observations, prompts, identity: expectedId(ctx), problems: [] };
        } catch { return { observations: [], prompts: [], identity: null, problems: ["OpenCode transcript unavailable or invalid"] }; }
      } };
    },
  };
}

/** Prompt-mode stream fields shared with the QChat/usage wiring; unknown counters stay absent. */
export function opencodeStreamEvent(raw: unknown): { text?: string; tool?: string; error?: string; session_id?: string; usage?: { input?: number; output?: number; reasoning?: number; cache_read?: number; cache_write?: number; cost?: number } } | null {
  const event = object(raw); if (!event) return null;
  const part = object(event["part"]), type = event["type"];
  const session = typeof event["sessionID"] === "string" && OPENCODE_SESSION_ID.test(event["sessionID"]) ? { session_id: event["sessionID"] } : {};
  if (type === "text" && typeof part?.["text"] === "string") return { ...session, text: part["text"] };
  if (type === "tool_use" && typeof part?.["tool"] === "string") return { ...session, tool: part["tool"] };
  if (type === "error") {
    const error = object(event["error"]), code = error?.["type"];
    return { ...session, error: typeof code === "string" && ["provider.free-limit", "provider.rate-limit", "provider.auth", "provider.quota", "provider.model-not-found"].includes(code) ? code : "provider.error" };
  }
  if (type !== "step_finish" || !part) return null;
  const tokens = object(part["tokens"]), cache = object(tokens?.["cache"]);
  const usage: { input?: number; output?: number; reasoning?: number; cache_read?: number; cache_write?: number; cost?: number } = {};
  for (const [key, value] of [["input", tokens?.["input"]], ["output", tokens?.["output"]], ["reasoning", tokens?.["reasoning"]], ["cache_read", cache?.["read"]], ["cache_write", cache?.["write"]], ["cost", part["cost"]]] as const) if (typeof value === "number" && Number.isFinite(value) && value >= 0) usage[key] = value;
  return { ...session, usage };
}
