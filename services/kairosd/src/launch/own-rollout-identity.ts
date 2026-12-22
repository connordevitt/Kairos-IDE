// EVIDENCE-ONLY PROPOSAL. Apply only after the frozen same-daemon checkpoint and review.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { basename, resolve } from "node:path";
import { attentionRaiseFault, bindProviderIdentity, makeObservation, recordSessionObservation, UUID_V7_PATTERN } from "@kairos/domain";
import { gates, antigravityResumedSessionId, openrouterResumedSessionId, grokResumedSessionId, copilotResumedSessionId, geminiResumedSessionId, kimiResumedSessionId, locateRollout, OPENCODE_SESSION_ID, parseRolloutLine, statusPolicyFor, type ManifestEntry, type RolloutLocation } from "@kairos/providers";
import type { LaunchTx, QueryDb } from "./module.js";
import type { LaunchStorage } from "./pipeline.js";

export type OwnRuntimeKey = { session_id: string; runtime_epoch: number; runtime_id: string };
export type OwnIdentityResult = { bound: boolean; unknown?: boolean; stale?: boolean; already_recorded?: boolean; conflict?: string | null };
export interface OwnIdentitySource extends OwnRuntimeKey {
  agent_id: string; operation_id: string; provider: string; provider_session_id: string | null;
  cwd: string; provider_home: string | null; started_at: number | null; entry: ManifestEntry | null;
  resumed_provider_session_id: string | null;
}
function source(db: QueryDb, id: string): OwnIdentitySource | null {
  const row = db.get(`SELECT s.id AS session_id, s.epoch AS runtime_epoch, s.runtime_id, s.agent_id,
    a.provider, a.provider_session_id, w.immutable_path AS cwd FROM sessions s
    JOIN agents a ON a.id = s.agent_id JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?`, id) as Omit<OwnIdentitySource, "operation_id" | "provider_home" | "started_at" | "entry" | "resumed_provider_session_id"> | undefined;
  if (row === undefined) return null;
  const op = db.get(`SELECT id, recovery_payload FROM operations WHERE resource_id = ?
    AND kind IN ('session.spawn','session.resume') AND json_extract(recovery_payload,'$.runtime_id') = ?
    ORDER BY created_at DESC, id DESC LIMIT 1`, row.session_id, row.runtime_id) as { id: string; recovery_payload: string } | undefined;
  if (op === undefined) return null;
  const stored = (JSON.parse(op.recovery_payload) as { launch?: { manifest_entry?: ManifestEntry; provider_home?: string | null; cwd?: string; argv?: string[] } }).launch;
  if (stored?.cwd !== row.cwd) return null;
  const start = db.get(`SELECT occurred_at FROM events WHERE aggregate_id = ? AND type = 'runtime.started'
    AND json_extract(payload_json,'$.runtime_id') = ? ORDER BY seq DESC LIMIT 1`, row.session_id, row.runtime_id) as { occurred_at: number } | undefined;
  return { ...row, operation_id: op.id, entry: stored.manifest_entry ?? null,
    provider_home: typeof stored.provider_home === "string" ? stored.provider_home : null, started_at: start?.occurred_at ?? null,
    resumed_provider_session_id: row.provider === "kimi" ? kimiResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "copilot" ? copilotResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "gemini" ? geminiResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "antigravity" ? antigravityResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "openrouter" ? openrouterResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "grok" ? grokResumedSessionId(stored.argv, row.provider_session_id) : row.provider === "opencode" && typeof row.provider_session_id === "string" && OPENCODE_SESSION_ID.test(row.provider_session_id) ? row.provider_session_id : null };
}
function eligible(s: OwnIdentitySource): boolean {
  return s.provider === "codex" && s.entry?.provider === "codex" && s.entry.adapter === "full"
    && gates(s.entry.identity.transcript_path_pattern)
    && gates(s.entry.identity.rollout_session_meta_is_thread_id)
    && s.entry.identity.rollout_session_meta_is_thread_id.value === true;
}
export const handlers = {
  "launch.bind_own_rollout_identity": (tx: LaunchTx, raw: unknown): OwnIdentityResult => {
    const a = raw as OwnRuntimeKey & { operation_id: string; provider_session_id: string };
    const s = source(tx, a.session_id);
    if (s === null || s.runtime_epoch !== a.runtime_epoch || s.runtime_id !== a.runtime_id || s.operation_id !== a.operation_id) return { bound: false, stale: true };
    if (s.entry === null || !eligible(s) || !UUID_V7_PATTERN.test(a.provider_session_id)) return { bound: false, unknown: true };
    // Identity evidence and the set-once bind/conflict attention commit in this same writer
    // transaction. This is not a status proposal: no resolver, transition or watermark.
    const at = tx.now();
    const observation = makeObservation({
      session_id: s.session_id, runtime_epoch: s.runtime_epoch,
      source: "transcript", channel: "codex:rollout:session_meta", observed_at: at, received_at: at,
      state: null, provider_state: null, ends: null, activity: null,
      detail: { thread_id: a.provider_session_id },
    }, statusPolicyFor(s.entry));
    recordSessionObservation(tx, { observation, transition: null });
    const result = bindProviderIdentity(tx, { agent_id: s.agent_id, provider_session_id: a.provider_session_id });
    if (result.conflict !== null) attentionRaiseFault(tx, { session_id: s.session_id,
      reason: "identity_conflict", channel: "kairosd:own-rollout", summary: "The runtime's own rollout conflicts with its recorded provider conversation." });
    return result;
  },
};
export const queries = { "launch.own_identity_source": (db: QueryDb, raw: unknown) => source(db, (raw as { session_id: string }).session_id) };

const sameFile = (a: Stats, b: Stats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
// Same existing 64 KiB first-header bound as locateRollout. Prompt/tool/transcript bodies are not retained.
function header(fd: number): string {
  const bytes = Buffer.alloc(64 * 1024);
  const n = readSync(fd, bytes, 0, bytes.length, 0);
  return bytes.subarray(0, n).toString("utf8").split("\n")[0] ?? "";
}
/** Recheck the actual open file, not merely the identity string from a separately reopened reader. */
export function readOwnIdentity(s: OwnIdentitySource, now: number, locate: typeof locateRollout = locateRollout): string | null {
  if (!eligible(s) || s.entry === null || s.provider_home === null || s.started_at === null) return null;
  const opts = { codexHome: s.provider_home, cwd: s.cwd, spawnedAt: s.started_at, now, entry: s.entry };
  const candidate: RolloutLocation = locate(opts);
  if (!candidate.ok) return null;
  let fd: number | undefined;
  try {
    // provider_home is the recorded effective realpath. Reject alias/symlink candidates rather
    // than broadening the verified named-path contract or following a replacement elsewhere.
    if (realpathSync(candidate.path) !== resolve(candidate.path)) return null;
    const named = lstatSync(candidate.path);
    if (!named.isFile()) return null;
    fd = openSync(candidate.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = fstatSync(fd);
    if (!opened.isFile() || !sameFile(named, opened)) return null;
    const first = header(fd);
    const parsed = parseRolloutLine(first, s, s.entry, now).identity;
    if (parsed === null || parsed.cwd !== s.cwd || parsed.thread_id !== candidate.thread_id
      || !basename(candidate.path).endsWith(`-${parsed.thread_id}.jsonl`)) return null;
    // Reuse the exact existing unique-own-file and mtime rules, including its unchanged slack.
    const again = locate(opts);
    if (!again.ok || again.path !== candidate.path || again.thread_id !== parsed.thread_id) return null;
    const second = header(fd);
    const checked = parseRolloutLine(second, s, s.entry, now).identity;
    const after = fstatSync(fd);
    const stillNamed = lstatSync(candidate.path);
    if (first !== second || checked === null || checked.cwd !== s.cwd || checked.thread_id !== candidate.thread_id
      || !stillNamed.isFile() || !sameFile(opened, after) || !sameFile(after, stillNamed)
      || realpathSync(candidate.path) !== resolve(candidate.path)) return null;
    return checked.thread_id;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
export async function probeOwnRollout(storage: LaunchStorage, key: OwnRuntimeKey, now: number,
  locate: typeof locateRollout = locateRollout): Promise<OwnIdentityResult> {
  const s = await storage.query<OwnIdentitySource | null>("launch.own_identity_source", key);
  if (s === null || s.runtime_epoch !== key.runtime_epoch || s.runtime_id !== key.runtime_id) return { bound: false, stale: true };
  if (!eligible(s)) return { bound: false, unknown: true };
  if (s.provider_session_id !== null) return { bound: true, already_recorded: true };
  const id = readOwnIdentity(s, now, locate);
  if (id === null) return { bound: false, unknown: true };
  // I/O is finished before entering the writer; generation, op, verified gates and immutable
  // identity are rechecked inside the one transaction. No raw header/path/token is persisted.
  return (await storage.apply("launch.bind_own_rollout_identity", { ...key,
    operation_id: s.operation_id, provider_session_id: id })).result as OwnIdentityResult;
}
