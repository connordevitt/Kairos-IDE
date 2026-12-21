// Followup to the verified launch checkpoint: durable resume intent and ordinary terminate mutation.
// This module does no I/O. Storage executes each handler in its existing transaction/receipt core.
import { applyRuntimeTrigger, isId, isLive, resumeSession } from "@kairos/domain";
import { CLAUDE_SESSION_ID, gatedValue, gates, reviewedResumeEntry, type LaunchSpec, type ManifestEntry } from "@kairos/providers";
import { CLAIM_STALE_MS } from "./idle-exit.js";
import type { LaunchTx, QueryDb } from "./module.js";

class LifecycleRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => { throw new LifecycleRefusal(code, message, details); };

interface RuntimeRow {
  id: string; task_id: string; agent_id: string; workspace_id: string; runtime_id: string; epoch: number;
  state: string; terminating: number; ended: string | null; exit_json: string | null;
}

export interface ResumeSource {
  session: RuntimeRow;
  agent: { id: string; provider: string; provider_session_id: string | null };
  workspace: { id: string; state: string; immutable_path: string };
  source: { operation_id: string; provider_options: Record<string, unknown>; cols: number; rows: number; manifest_entry: ManifestEntry | null; runtime: LaunchSpec["runtime"] | null } | null;
}

/**
 * Recorded capabilities choose conversation resume or an explicitly labeled generic relaunch. KAI-159:
 * a recording whose version range review has since verified for resume by conversation id resumes
 * by id (reviewedResumeEntry), so sessions launched before that review continue their conversation.
 */
export function resumeMode(recorded: ManifestEntry | null, provider: string): "conversation_id" | "relaunch" | null {
  const entry = recorded === null ? null : reviewedResumeEntry(recorded);
  if (entry === null || entry.provider !== provider || !gates(entry.resume.supported) || entry.resume.supported.value !== true) return null;
  const by = gatedValue(entry.resume.by);
  if (provider === "generic") return entry.adapter === "generic-pty" && by === "relaunch" ? "relaunch" : null;
  return entry.adapter === "full" && by === "conversation_id" ? "conversation_id" : null;
}

/**
 * KAI-159: the conversation a resume continues. Claude's `/clear` starts a new conversation inside one
 * runtime and its SessionStart hook names it, so a Claude agent resumes the newest conversation its
 * own token-bound Kairos hooks reported (subagent events excluded). Every other provider, and a Claude
 * agent with no such report, resumes the bound provider_session_id, which stays set once (M8 section 3.4).
 */
export function latestConversation(db: QueryDb, agent: ResumeSource["agent"]): string | null {
  if (agent.provider !== "claude" || agent.provider_session_id === null) return agent.provider_session_id;
  const row = db.get(`SELECT json_extract(payload_json, '$.detail.provider_session_id') AS id FROM observations
    WHERE agent_id = ? AND source = 'hook' AND json_extract(payload_json, '$.channel') LIKE 'claude:hook:%'
      AND json_extract(payload_json, '$.detail.subagent') IS NULL AND json_type(payload_json, '$.detail.provider_session_id') = 'text'
    ORDER BY observed_at DESC, id DESC LIMIT 1`, agent.id) as { id: string } | undefined;
  return row !== undefined && CLAUDE_SESSION_ID.test(row.id) ? row.id : agent.provider_session_id;
}

function sourceFor(db: QueryDb, sessionId: string): ResumeSource | null {
  const session = db.get("SELECT * FROM sessions WHERE id = ?", sessionId) as RuntimeRow | undefined;
  if (session === undefined) return null;
  const agent = db.get("SELECT id, provider, provider_session_id FROM agents WHERE id = ?", session.agent_id) as ResumeSource["agent"];
  const workspace = db.get("SELECT id, state, immutable_path FROM workspaces WHERE id = ?", session.workspace_id) as ResumeSource["workspace"];
  const spawn = db.get("SELECT id, parent_id, kind, recovery_payload FROM operations WHERE kind IN ('session.spawn','session.resume') AND resource_id = ? AND json_extract(recovery_payload, '$.runtime_id') = ? ORDER BY created_at DESC, id DESC LIMIT 1", sessionId, session.runtime_id) as { id: string; parent_id: string | null; kind: string; recovery_payload: string } | undefined;
  if (spawn === undefined) return { session, agent, workspace, source: null };
  const payload = JSON.parse(spawn.recovery_payload) as Record<string, unknown>;
  const parent = spawn.parent_id === null ? payload : JSON.parse((db.get("SELECT recovery_payload FROM operations WHERE id = ?", spawn.parent_id) as { recovery_payload: string }).recovery_payload) as Record<string, unknown>;
  const launch = payload["launch"] as { manifest_entry?: ManifestEntry; runtime?: LaunchSpec["runtime"] } | undefined;
  return { session, agent, workspace, source: {
    operation_id: spawn.id,
    provider_options: (parent["provider_options"] ?? {}) as Record<string, unknown>,
    cols: Number(payload["cols"] ?? 80), rows: Number(payload["rows"] ?? 24),
    manifest_entry: launch?.manifest_entry ?? (parent["prior_manifest_entry"] as ManifestEntry | undefined) ?? null, runtime: launch?.runtime ?? null,
  } };
}

function resumeIntent(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { session_id: string; expected_epoch: number; source_operation_id: string };
  const meta = tx.commandMeta;
  if (meta === null || meta.command_type !== "session.resume") throw new Error("resume intent needs session.resume command metadata");
  const found = sourceFor(tx, args.session_id) ?? refuse("E_NOT_FOUND", "no session with that session_id");
  const { session, agent, workspace, source } = found;
  if (session.epoch >= 0xffff_ffff) refuse("E_RESUME_NOT_AVAILABLE", "the runtime epoch has reached the protocol limit");
  if (session.epoch !== args.expected_epoch || source?.operation_id !== args.source_operation_id) refuse("E_RESUME_NOT_AVAILABLE", "the runtime changed while resume was prepared");
  if (source === null) return refuse("E_RESUME_NOT_AVAILABLE", "this session has no recorded launch source");
  const entry = source.manifest_entry;
  const mode = resumeMode(entry, agent.provider);
  if (mode === null) {
    return refuse("E_RESUME_NOT_AVAILABLE", "no recorded verified provider resume or generic relaunch capability");
  }
  if (isLive(session) || !["sleeping", "failed", "cancelled", "completed"].includes(session.state)) return refuse("E_RESUME_NOT_AVAILABLE", "the current runtime has not ended");
  if (mode === "conversation_id" && agent.provider_session_id === null) return refuse("E_RESUME_NOT_AVAILABLE", "there is no recorded provider conversation");
  if (workspace.state !== "ready") refuse("E_WORKSPACE_UNAVAILABLE", `the workspace is ${workspace.state}`, { remediation: "Create a new agent; this workspace assignment cannot move." });
  const other = (tx.all("SELECT * FROM sessions WHERE agent_id = ? AND id <> ?", agent.id, session.id) as RuntimeRow[]).find((row) => row.state === "created" || row.state === "starting" || isLive(row));
  if (other !== undefined) refuse("E_SPAWN_CONFLICT", "another runtime holds this agent");
  if (tx.get("SELECT 1 FROM operations WHERE resource_id = ? AND phase IN ('intended','applying','compensating','review')", agent.id) !== undefined) refuse("E_SPAWN_CONFLICT", "the agent has an open launch");
  // The existing registry kind itself is the spawn operation, not a parent plus another session child.
  // KAI-099 (I1): the first launch's start_args (its prompt) never ride a resume or a later one.
  const { start_args: _launchOnly, ...replayed } = source.provider_options;
  const payload = { session_id: session.id, agent_id: agent.id, task_id: session.task_id, workspace_id: workspace.id, provider: agent.provider, provider_options: replayed, prior_manifest_entry: entry, cols: source.cols, rows: source.rows, provider_session_id: mode === "relaunch" ? null : latestConversation(tx, agent), resumed: true, resume_mode: mode, previous_epoch: session.epoch };
  const operationId = tx.openOperation("session.resume", session.id, payload, { command_id: meta.command_id, task_id: session.task_id });
  const resumed = resumeSession(tx, { session_id: session.id, resume: mode === "relaunch" ? "relaunch" : "supported" }, { operation_id: operationId });
  tx.run("UPDATE sessions SET hook_token_hash = NULL, report_token_hash = NULL WHERE id = ?", session.id);
  tx.run("UPDATE operations SET recovery_payload = ?, updated_at = ? WHERE id = ?", JSON.stringify({ ...payload, runtime_id: resumed.runtime_id, runtime_epoch: resumed.runtime_epoch }), tx.now(), operationId);
  return { operation_id: operationId, ...resumed };
}

function terminate(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { session_id: string; runtime_epoch: number; grace_ms: number };
  if (tx.commandMeta?.command_type !== "session.terminate") throw new Error("terminate needs session.terminate command metadata");
  if (!isId(args.session_id) || !Number.isInteger(args.runtime_epoch) || args.runtime_epoch < 1 || args.runtime_epoch > 0xffff_ffff) refuse("E_SCHEMA", "terminate needs a session generation key");
  if (!Number.isInteger(args.grace_ms) || args.grace_ms < 0 || args.grace_ms > 30_000) refuse("E_INVALID_ARGUMENT", "grace_ms is outside the existing host range");
  const row = tx.get("SELECT * FROM sessions WHERE id = ?", args.session_id) as RuntimeRow | undefined;
  if (row === undefined) return refuse("E_SESSION_UNKNOWN", "no session with that session_id");
  if (row.epoch !== args.runtime_epoch) return refuse("E_STALE_EPOCH", "the runtime generation changed");
  if (row.state === "created" || row.state === "starting") {
    const open = tx.get("SELECT id, kind, phase FROM operations WHERE resource_id = ? AND kind IN ('session.spawn','session.resume') AND phase IN ('intended','applying','compensating','review') ORDER BY created_at DESC, id DESC LIMIT 1", row.id) as { id: string; kind: string; phase: string } | undefined;
    if (open !== undefined) return refuse("E_OPERATION_OPEN", "the launch operation holds this generation; retry termination after it ends", { operation_id: open.id, kind: open.kind, phase: open.phase });
    return refuse("E_INTERNAL", "a starting session has no open spawn or resume operation", { session_id: row.id, runtime_epoch: row.epoch, invariant: "starting_without_operation" });
  }
  if (isLive(row)) {
    applyRuntimeTrigger(tx, { session_id: row.id, runtime_epoch: row.epoch, trigger: { kind: "terminate_requested" } });
    // This ordinary semantic event carries the same command ID as the atomic terminating-state receipt.
    tx.appendEvent("session.terminate_requested", { type: "session", id: row.id }, { session_id: row.id, runtime_epoch: row.epoch, grace_ms: args.grace_ms });
    return { state: "terminating" };
  }
  return { state: row.state === "failed" && row.ended === "launch_failed" ? "failed" : "exited" };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type LeaseParty = { view_id: string | null; role: string; connection: number | null };
const party = (value: unknown): value is LeaseParty => {
  const p = value as LeaseParty | null;
  return p !== null && typeof p === "object" && (p.view_id === null || (typeof p.view_id === "string" && p.view_id.length <= 128))
    && typeof p.role === "string" && p.role.length <= 32 && (p.connection === null || Number.isInteger(p.connection));
};

/**
 * Outline 2.6 (master plan P12: "takeover is explicit and audited"): one append-only event per
 * writer-lease takeover, naming the new holder, the displaced one, and the new fencing generation.
 * The lease itself lives in kairosd's memory (M1 section 8); this is its durable record.
 */
function leaseAudit(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { session_id: string; runtime_epoch: number; lease_gen: number; holder: LeaseParty; displaced: LeaseParty };
  // Any UUID: Phase 0 spike sessions carry v4 IDs and hold leases too.
  if (typeof args.session_id !== "string" || !UUID.test(args.session_id) || !Number.isInteger(args.runtime_epoch) || args.runtime_epoch < 1 || !Number.isInteger(args.lease_gen) || args.lease_gen < 1
    || !party(args.holder) || !party(args.displaced)) refuse("E_SCHEMA", "a lease audit needs the generation key, lease_gen, holder and displaced");
  tx.appendEvent("session.lease_taken", { type: "session", id: args.session_id }, {
    session_id: args.session_id, runtime_epoch: args.runtime_epoch, lease_gen: args.lease_gen, holder: args.holder, displaced: args.displaced,
  });
  return { audited: true };
}

/**
 * KAI-156 lane E: kairosd ends this generation because its agent sat idle (launch/idle-exit.ts). One
 * append-only `session.idle_exit` event per generation; session views read it as `end_cause`. The
 * quit may already have ended the process, so only the generation has to match.
 */
function idleExit(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { session_id: string; runtime_epoch: number; idle_since: number; idle_minutes: number };
  if (!isId(args.session_id) || !Number.isInteger(args.runtime_epoch) || !Number.isInteger(args.idle_minutes) || !Number.isFinite(args.idle_since)) refuse("E_SCHEMA", "an idle exit needs the generation key, idle_since and idle_minutes");
  const row = tx.get("SELECT id, epoch FROM sessions WHERE id = ?", args.session_id) as { id: string; epoch: number } | undefined;
  if (row === undefined || row.epoch !== args.runtime_epoch) return { recorded: false };
  if (tx.get(IDLE_EXIT_EVENT, row.id, row.epoch) !== undefined) return { recorded: true, replayed: true };
  tx.appendEvent("session.idle_exit", { type: "session", id: row.id }, { session_id: row.id, runtime_epoch: row.epoch, idle_since: args.idle_since, idle_minutes: args.idle_minutes });
  return { recorded: true, replayed: false };
}

/** The generation's `session.idle_exit` event payload (params: session id, epoch). */
const IDLE_EXIT_EVENT = "SELECT payload_json FROM events WHERE aggregate_id = ? AND type = 'session.idle_exit' AND json_extract(payload_json, '$.runtime_epoch') = ? ORDER BY seq DESC LIMIT 1";

/**
 * KAI-156 lane E: live, non-terminating sessions whose launch (or resume) carries
 * provider_options.idle_exit_minutes, with what idle-exit.ts decides on. Sessions without the option
 * never appear.
 */
/**
 * KAI-166: Settings › Suspend idle agents (`sessions.idle_suspend_minutes`, passed in as default_minutes).
 * A session launched without its own idle_exit_minutes takes the setting's minutes only when a resume
 * continues its conversation: a verified resume by conversation id, a known conversation, and a ready
 * workspace. Suspending any other session would lose its conversation, so it is never a candidate.
 * Only sessions waiting for input pay for these checks; the watcher acts on no other state.
 */
function settingApplies(found: ResumeSource): boolean {
  if (found.source === null || found.agent.provider_session_id === null || found.workspace?.state !== "ready") return false;
  return resumeMode(found.source.manifest_entry, found.agent.provider) === "conversation_id";
}

function idleCandidates(db: QueryDb, raw: unknown): unknown[] {
  const args = raw as { now?: number; default_minutes?: unknown } | null;
  const now = Number(args?.now ?? Date.now());
  const fallback = typeof args?.default_minutes === "number" && Number.isInteger(args.default_minutes) && args.default_minutes >= 1 ? args.default_minutes : null;
  const rows = db.all(`SELECT id FROM sessions WHERE ended IS NULL AND exit_json IS NULL AND terminating = 0
    AND state IN ('running','waiting_input','waiting_approval','blocked','completed','failed') ORDER BY id`) as { id: string }[];
  const out: unknown[] = [];
  for (const { id } of rows) {
    const found = sourceFor(db, id);
    if (found === null) continue;
    const own = found.source?.provider_options["idle_exit_minutes"];
    const launchOwn = typeof own === "number" && Number.isInteger(own) && own >= 0;
    const s = found.session as RuntimeRow & { revision: number; updated_at: number; task_id: string | null };
    // KAI-189: a resolved, cancelled or archived (KAI-317) task's idle agent in a ready linked worktree exits when done,
    // so the worktree cleanup can run. Only `waiting_input` qualifies (a turn ended); the watcher
    // re-checks state and revision before typing the quit, so a session mid-turn is never ended.
    const closedTask = s.state === "waiting_input" && s.task_id !== null && db.get(
      "SELECT 1 FROM tasks t JOIN workspaces w ON w.id = ? WHERE t.id = ? AND (t.status IN ('resolved','cancelled') OR t.archived = 1) AND w.kind = 'linked' AND w.state = 'ready'",
      s.workspace_id, s.task_id,
    ) !== undefined;
    if (!closedTask && !launchOwn && (fallback === null || found.session.state !== "waiting_input" || !settingApplies(found))) continue;
    const minutes = closedTask ? 0 : launchOwn ? own : (fallback as number);
    // A closed task's open question no longer waits: closing the task answered it.
    const question = !closedTask && db.get("SELECT 1 FROM attention WHERE session_id = ? AND kind = 'waiting_input' AND reason = 'question' AND resolved_at IS NULL", id) !== undefined;
    const pending = db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schedules'") === undefined ? 0 : (db.get(
      `SELECT count(*) AS n FROM schedules WHERE action = 'resume' AND agent_id = ?
         AND ((state = 'pending' AND (expires_at IS NULL OR expires_at > ?)) OR (state = 'claimed' AND claimed_at > ?))`,
      s.agent_id, now, now - CLAIM_STALE_MS,
    ) as { n: number }).n;
    out.push({
      session_id: id, runtime_epoch: s.epoch, agent_id: s.agent_id, provider: found.agent.provider, state: s.state,
      revision: s.revision, updated_at: s.updated_at, idle_exit_minutes: minutes, source: closedTask ? "task_closed" : launchOwn ? "launch" : "setting", question, pending_messages: pending,
      task_id: s.task_id,
      recorded: db.get(IDLE_EXIT_EVENT, id, s.epoch) !== undefined,
    });
  }
  return out;
}

export const handlers = { "launch.resume_intent": resumeIntent, "launch.terminate": terminate, "launch.lease_audit": leaseAudit, "launch.idle_exit": idleExit };
export const queries = {
  "launch.idle_candidates": idleCandidates,
  // Decision D1 (2026-12-02, option A): nothing is pruned in the MVP; this is the growth health line's input.
  "launch.storage_growth": (db: QueryDb) => db.get(`SELECT (SELECT count(*) FROM events) AS events, (SELECT count(*) FROM command_receipts) AS command_receipts,
    (SELECT count(*) FROM operations) AS operations, (SELECT count(*) FROM operation_transitions) AS operation_transitions`),
  "launch.resume_source": (db: QueryDb, raw: unknown) => sourceFor(db, (raw as { session_id: string }).session_id),
  "launch.terminate_pending": (db: QueryDb) => db.all(`SELECT s.id AS session_id, s.epoch AS runtime_epoch,
    (SELECT json_extract(e.payload_json, '$.grace_ms') FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.terminate_requested' AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch ORDER BY e.seq DESC LIMIT 1) AS grace_ms
    FROM sessions s WHERE s.terminating = 1 AND s.ended IS NULL AND s.exit_json IS NULL ORDER BY s.id`),
};
