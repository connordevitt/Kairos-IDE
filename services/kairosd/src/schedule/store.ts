// KAI-128 lane 1: the storage handler module for scheduled agent actions (M8 section 3.7,
// migration 0020-schedules). It runs inside the storage writer and reader workers, so it imports
// nothing from kairosd. Every write appends `schedule.updated` on the `schedule` aggregate with
// { schedule_id, task_id, action, state, revision } in the same transaction as the change.
//
// Writer handlers:
// - schedule.add        command: checks the task (and for a resume the agent and its live session,
//                       whose target it copies), inserts a pending row. Answers the wire form.
// - schedule.cancel     command: deletes a pending row; answers the row as it was.
// - schedule.retime     command: moves a pending row's fire_at.
// - schedule.claim_due  apply: in one transaction, every due pending row fires. A resume is claimed
//                       (or expired) and a launch advanced (or marked completed) before any side
//                       effect, each with its run row recorded `interrupted` until it finishes.
// - schedule.finish     apply: records a fire's outcome on its schedule and its run.
// - schedule.command_exit apply (KAI-156): records a command run's exit once its session ended.
// - schedule.prune      apply: drops terminal schedules and runs past retention (2 days, 300 each).
// Reader queries: schedule.receipt, schedule.list, schedule.get, schedule.target, schedule.next_due,
// schedule.running_commands.
import { DomainError, type DomainCode, type DomainQueryDb, type DomainTx } from "@kairos/domain";
import {
  SCHEDULE_MAX_RUNS,
  SCHEDULE_MAX_TERMINAL,
  SCHEDULE_RETENTION_MS,
  SCHEDULE_TEXT,
  SCHEDULE_LIVE_SESSION_STATES,
  capDetail,
  isClosedTaskStatus,
  lateDecision,
  lateText,
  launchBody,
  SCHEDULE_COMMAND_PROVIDER,
  nextAnchoredFire,
  retentionDrops,
  runKindOf,
  type ScheduleActionKind,
  type ScheduleOnLate,
  type ScheduleRunOutcomeName,
  type ScheduleStateName,
} from "@kairos/domain/schedule";

/** Pass this in `openStorage`'s `handlerModules`. */
import type { BuildOwners, BuildOwnersQuery } from "./builds.js";

export const SCHEDULE_HANDLER_MODULE = new URL("./store.js", import.meta.url).href;
export const SCHEDULE_UPDATED_EVENT = "schedule.updated";
/** KAI-246: the aggregate of a schedule.updated event for this Mac's heavy-build queue (no schedule row changed). */
export const BUILD_QUEUE_ID = "00000000-0000-7000-8000-000000000246";

export interface ScheduleRow {
  id: string;
  action: ScheduleActionKind;
  task_id: string;
  title: string;
  prompt: string;
  provider: string;
  provider_options_json: string | null;
  fire_at: number;
  repeat_every_ms: number | null;
  expires_at: number | null;
  agent_id: string | null;
  session_id: string | null;
  runtime_epoch: number | null;
  runtime_id: string | null;
  provider_session_id: string | null;
  workspace_path: string | null;
  state: ScheduleStateName;
  last_fired_at: number | null;
  claimed_at: number | null;
  finished_at: number | null;
  outcome_detail: string | null;
  created_at: number;
  updated_at: number;
  revision: number;
  /** KAI-156 (migration 0021): a launch window's length, and what a late fire does. */
  window_ms: number | null;
  on_late: ScheduleOnLate | null;
}
/** A schedule row with its task's key, title, project, and the agent's title (resume). */
export interface ScheduleView extends ScheduleRow {
  task_key: string;
  task_title: string;
  project_id: string;
  agent_title: string | null;
}
export interface RunView {
  id: string;
  schedule_id: string | null;
  action: ScheduleActionKind;
  kind: "timer" | "interval" | "cron";
  title: string;
  detail: string;
  task_id: string | null;
  task_key: string | null;
  project_id: string | null;
  agent_id: string | null;
  scheduled_at: number;
  recorded_at: number;
  outcome: ScheduleRunOutcomeName;
  /** KAI-156 (migration 0021): a command run's session and exit. */
  is_command: number;
  session_id: string | null;
  exit_code: number | null;
  exit_signal: string | null;
  output_tail: string | null;
  ended_at: number | null;
}

export interface AddArgs {
  action: ScheduleActionKind;
  task_id: string;
  title: string;
  prompt: string;
  /** launch only; a resume's provider is pinned from the agent. */
  provider: string | null;
  provider_options_json: string | null;
  fire_at: number;
  repeat_every_ms: number | null;
  expires_at: number | null;
  agent_id: string | null;
  /** KAI-156: launch only; both null or both set. */
  window_ms?: number | null;
  on_late?: ScheduleOnLate | null;
  now: number;
  /** SCHEDULE_REFUSE_CLOSED_TASKS, passed so the rule stays one constant. */
  refuse_closed: boolean;
}

/** One fire `schedule.claim_due` started: the schedule as it is after the claim, and its run. */
export interface Fire {
  schedule: ScheduleView;
  run_id: string;
  /** The fire time this run answers (the schedule's fire_at before a repeat advanced it). */
  scheduled_at: number;
  /** launch: the session.create body, with the command_id recorded on the run. */
  launch: Record<string, unknown> | null;
}

/** A launch run recorded with a command_id and no outcome yet: re-driven with the same body at start. */
export interface OpenLaunch {
  run_id: string;
  schedule_id: string | null;
  task_id: string | null;
  provider: string | null;
  launch: Record<string, unknown>;
}

export interface FinishArgs {
  id: string;
  run_id: string;
  /** interrupted: a launch whose pasted prompt may have been typed (KAI-128 lane 5); the run keeps that outcome and loses its command_id, so start never re-drives it. */
  outcome: "completed" | "failed" | "interrupted";
  detail: string;
  /** launch: the agent it started; resume: unchanged. */
  agent_id?: string | null;
  /** KAI-156: a command run's session, watched until it ends. */
  session_id?: string | null;
  now: number;
}

/** KAI-156: a command run whose session kairosd watches, with that session as it is now. */
export interface RunningCommand {
  run_id: string;
  schedule_id: string | null;
  session_id: string;
  log_path: string | null;
  /** When the command started (the run's recorded_at at its launch). */
  started_at: number;
  /** The session row; all null when it is gone. */
  session_found: number;
  state: string | null;
  ended: string | null;
  exit_json: string | null;
}

/** What `schedule.claim_due` takes: the clock, kairosd's zone (next-day moves), and the command log folder. */
export interface ClaimArgs {
  now: number;
  zone?: string;
  /** Command runs log to `<log_dir>/<command_id>.log`; null runs them without a log (tests). */
  log_dir?: string | null;
  /** KAI-240: sessions a message is being sent to now; their other messages stay pending. */
  held?: string[];
  /** KAI-240: claim only this session's next message. */
  session?: string;
}

export interface CommandExitArgs {
  run_id: string;
  outcome: "completed" | "failed";
  detail: string;
  exit_code: number | null;
  signal: string | null;
  output_tail: string | null;
  now: number;
}

/** What `schedule.target` reads to re-validate a resume right before it sends. */
export interface TargetState {
  task: { id: string; key: string; status: string } | null;
  agent: { id: string; task_id: string; provider: string; provider_session_id: string | null; resolution: string | null; title: string | null } | null;
  /** The pinned session, as it is now. */
  session: { id: string; agent_id: string; epoch: number; runtime_id: string; state: string; terminating: number; ended: string | null; exit_json: string | null; workspace_path: string | null } | null;
}

const refuse = (code: DomainCode, message: string, details?: Record<string, unknown>): never => {
  throw new DomainError(code, message, details);
};
const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

const VIEW_SQL = `SELECT s.*, t.key AS task_key, t.title AS task_title, t.project_id AS project_id, a.title AS agent_title
  FROM schedules s JOIN tasks t ON t.id = s.task_id LEFT JOIN agents a ON a.id = s.agent_id`;
const viewOf = (db: DomainQueryDb, id: string): ScheduleView | null => (db.get(`${VIEW_SQL} WHERE s.id = ?`, id) as ScheduleView | undefined) ?? null;

/** The wire Schedule (schedules.schema.json#/$defs/Schedule). `promptChars` cuts the prompt (schedule.list). */
export function scheduleOf(v: ScheduleView, promptChars?: number): Record<string, unknown> {
  const chars = promptChars === undefined ? null : [...v.prompt];
  const cut = chars !== null && chars.length > (promptChars as number);
  return {
    id: v.id,
    action: v.action,
    task_id: v.task_id,
    task_key: v.task_key,
    task_title: v.task_title,
    project_id: v.project_id,
    title: v.title,
    prompt: cut ? (chars as string[]).slice(0, promptChars).join("") : v.prompt,
    prompt_truncated: cut,
    provider: v.provider,
    provider_options: v.provider_options_json === null ? null : (JSON.parse(v.provider_options_json) as object),
    fire_at: iso(v.fire_at),
    repeat_every_ms: v.repeat_every_ms,
    expires_at: iso(v.expires_at),
    window_end: v.window_ms === null || v.window_ms === undefined ? null : iso(v.fire_at + v.window_ms),
    on_late: v.on_late ?? null,
    target: v.action === "resume" && v.agent_id !== null && v.session_id !== null
      ? {
          agent_id: v.agent_id,
          agent_title: v.agent_title,
          session_id: v.session_id,
          runtime_epoch: v.runtime_epoch,
          provider_session_id: v.provider_session_id,
          workspace_path: v.workspace_path,
        }
      : null,
    state: v.state,
    last_fired_at: iso(v.last_fired_at),
    claimed_at: iso(v.claimed_at),
    finished_at: iso(v.finished_at),
    outcome_detail: v.outcome_detail,
    created_at: iso(v.created_at),
    updated_at: iso(v.updated_at),
    revision: v.revision,
  };
}

export function runOf(r: RunView): Record<string, unknown> {
  return {
    id: r.id,
    schedule_id: r.schedule_id,
    action: r.action,
    kind: r.kind,
    title: r.title,
    detail: r.detail,
    task_id: r.task_id,
    task_key: r.task_key,
    project_id: r.project_id,
    agent_id: r.agent_id,
    scheduled_at: iso(r.scheduled_at),
    recorded_at: iso(r.recorded_at),
    outcome: r.outcome,
    command: r.is_command === 1,
    session_id: r.session_id ?? null,
    exit_code: r.exit_code ?? null,
    signal: r.exit_signal ?? null,
    output_tail: r.output_tail ?? null,
    ended_at: iso(r.ended_at ?? null),
  };
}

function emit(tx: DomainTx, row: { id: string; task_id: string; action: string; state: string; revision: number }, extra: Record<string, unknown> = {}): void {
  tx.appendEvent(SCHEDULE_UPDATED_EVENT, { type: "schedule", id: row.id }, { schedule_id: row.id, task_id: row.task_id, action: row.action, state: row.state, revision: row.revision, ...extra });
}

/** The agent's current live session (M8 section 6.1), with its workspace path; null when none is live. */
function liveSession(db: DomainQueryDb, agentId: string): { id: string; epoch: number; runtime_id: string; state: string; workspace_path: string | null } | null {
  const live = SCHEDULE_LIVE_SESSION_STATES.map(() => "?").join(", ");
  return (db.get(
    `SELECT s.id, s.epoch, s.runtime_id, s.state, w.immutable_path AS workspace_path FROM sessions s LEFT JOIN workspaces w ON w.id = s.workspace_id
     WHERE s.agent_id = ? AND s.state IN (${live}) AND s.terminating = 0 AND s.ended IS NULL AND s.exit_json IS NULL
     ORDER BY s.updated_at DESC, s.id DESC LIMIT 1`,
    agentId, ...SCHEDULE_LIVE_SESSION_STATES,
  ) as { id: string; epoch: number; runtime_id: string; state: string; workspace_path: string | null } | undefined) ?? null;
}

function add(tx: DomainTx, raw: unknown): { schedule: Record<string, unknown> } {
  const a = raw as AddArgs;
  const task = tx.get("SELECT id, key, status FROM tasks WHERE id = ?", a.task_id) as { id: string; key: string; status: string } | undefined;
  if (task === undefined) return refuse("E_NOT_FOUND", SCHEDULE_TEXT.noTask(a.task_id), { task_id: a.task_id });
  let provider = a.provider;
  let target: { agent_id: string; session_id: string; runtime_epoch: number; runtime_id: string; provider_session_id: string | null; workspace_path: string | null } | null = null;
  if (a.action === "launch") {
    if (a.refuse_closed && isClosedTaskStatus(task.status)) refuse("E_TASK_CLOSED", SCHEDULE_TEXT.taskClosed(task.key), { task_id: task.id, status: task.status });
  } else {
    const agentId = a.agent_id as string;
    const agent = tx.get("SELECT id, task_id, provider, provider_session_id, resolution FROM agents WHERE id = ?", agentId) as
      | { id: string; task_id: string; provider: string; provider_session_id: string | null; resolution: string | null }
      | undefined;
    if (agent === undefined || agent.task_id !== task.id) return refuse("E_NOT_FOUND", SCHEDULE_TEXT.agentIneligible(agentId), { agent_id: agentId, task_id: task.id });
    if (agent.resolution !== null) refuse("E_RESUME_NOT_AVAILABLE", SCHEDULE_TEXT.agentIneligible(agentId), { agent_id: agentId, resolution: agent.resolution });
    const session = liveSession(tx, agentId);
    if (session === null) {
      // KAI-166: an agent Kairos suspended for idleness says so, and how to bring it back.
      const suspended = tx.get(`SELECT s.id FROM sessions s WHERE s.agent_id = ? AND EXISTS (SELECT 1 FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.idle_exit'
        AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch) ORDER BY s.updated_at DESC, s.id DESC LIMIT 1`, agentId) as { id: string } | undefined;
      const latest = tx.get("SELECT id FROM sessions WHERE agent_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1", agentId) as { id: string } | undefined;
      if (suspended !== undefined && latest?.id === suspended.id) return refuse("E_RESUME_NOT_AVAILABLE", SCHEDULE_TEXT.agentSuspended(agentId, suspended.id), { agent_id: agentId, session_id: suspended.id, suspended: true });
      return refuse("E_RESUME_NOT_AVAILABLE", SCHEDULE_TEXT.agentNoSession(agentId), { agent_id: agentId });
    }
    provider = agent.provider;
    target = { agent_id: agentId, session_id: session.id, runtime_epoch: session.epoch, runtime_id: session.runtime_id, provider_session_id: agent.provider_session_id, workspace_path: session.workspace_path };
  }
  const id = tx.newId();
  tx.run(
    `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, repeat_every_ms, expires_at,
       agent_id, session_id, runtime_epoch, runtime_id, provider_session_id, workspace_path, state, created_at, updated_at, window_ms, on_late)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
    id, a.action, task.id, a.title, a.prompt, provider, a.action === "launch" ? a.provider_options_json : null, a.fire_at,
    a.action === "launch" ? a.repeat_every_ms : null, a.action === "resume" ? a.expires_at : null,
    target?.agent_id ?? null, target?.session_id ?? null, target?.runtime_epoch ?? null, target?.runtime_id ?? null, target?.provider_session_id ?? null, target?.workspace_path ?? null,
    a.now, a.now, a.action === "launch" ? (a.window_ms ?? null) : null, a.action === "launch" ? (a.on_late ?? null) : null,
  );
  const view = viewOf(tx, id) as ScheduleView;
  emit(tx, view);
  return { schedule: scheduleOf(view) };
}

function changeable(tx: DomainTx, id: string, revision: number | null): ScheduleView {
  const view = viewOf(tx, id);
  if (view === null) return refuse("E_NOT_FOUND", `No scheduled action has id ${id}.`, { schedule_id: id });
  if (view.state !== "pending") refuse("E_REVISION_CONFLICT", SCHEDULE_TEXT.notPending(view.action, id, view.state), { schedule_id: id, state: view.state });
  if (revision !== null && revision !== view.revision) refuse("E_REVISION_CONFLICT", `Scheduled action ${id} is at revision ${view.revision}, not ${revision}.`, { schedule_id: id, revision: view.revision });
  return view;
}

function cancel(tx: DomainTx, raw: unknown): { schedule: Record<string, unknown> } {
  const a = raw as { id: string; revision: number | null };
  const view = changeable(tx, a.id, a.revision);
  tx.run("DELETE FROM schedules WHERE id = ? AND state = 'pending'", a.id);
  emit(tx, view, { deleted: true });
  return { schedule: scheduleOf(view) };
}

function retime(tx: DomainTx, raw: unknown): { schedule: Record<string, unknown> } {
  const a = raw as { id: string; fire_at: number; revision: number | null; now: number };
  const view = changeable(tx, a.id, a.revision);
  if (view.action === "resume" && view.expires_at !== null && a.fire_at > view.expires_at) refuse("E_INVALID_ARGUMENT", SCHEDULE_TEXT.retimeAfterExpiry, { field: "fire_at" });
  tx.run(`UPDATE schedules SET outcome_detail = CASE WHEN ${WAITING_SQL} THEN NULL ELSE outcome_detail END, fire_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`, a.fire_at, a.now, a.id); // a moved message no longer goes first
  const next = viewOf(tx, a.id) as ScheduleView;
  emit(tx, next);
  return { schedule: scheduleOf(next) };
}

function insertRun(tx: DomainTx, v: ScheduleRow, scheduledAt: number, now: number, outcome: ScheduleRunOutcomeName, detail: string, agentId: string | null, launch: Record<string, unknown> | null = null, logPath: string | null = null): string {
  const id = tx.newId();
  tx.run(
    `INSERT INTO schedule_runs (id, schedule_id, action, kind, title, detail, task_id, agent_id, scheduled_at, recorded_at, outcome, command_id, launch_json, is_command, log_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, v.id, v.action, runKindOf(v.action, v.repeat_every_ms), v.title, capDetail(detail), v.task_id, agentId, scheduledAt, now, outcome,
    launch === null ? null : launch["command_id"], launch === null ? null : JSON.stringify(launch),
    v.action === "launch" && v.provider === SCHEDULE_COMMAND_PROVIDER ? 1 : 0, logPath,
  );
  return id;
}

/**
 * KAI-156: a due launch past its window. Skip: the run is recorded `skipped` with the late text; a
 * one-shot fails, a repeat advances to its next anchored fire. Move (next_day, one-shot): fire_at
 * moves to the next day's occurrence, the row stays pending, and the move is recorded as a skipped
 * run. Answers the row to fire now (a move whose new window is already open), or null.
 */
function late(tx: DomainTx, row: ScheduleRow, now: number, zone: string): { fire: ScheduleRow | null; handled: boolean } {
  const d = lateDecision(row, now, zone);
  if (d.kind === "on_time") return { fire: row, handled: false };
  if (d.kind === "skip") {
    if (row.repeat_every_ms !== null) {
      const next = nextAnchoredFire(row.fire_at, row.repeat_every_ms, now);
      const detail = lateText.skipped(now, d.window_end, zone, next);
      tx.run("UPDATE schedules SET fire_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", next, detail, now, row.id);
      insertRun(tx, row, row.fire_at, now, "skipped", detail, null);
    } else {
      const detail = lateText.skipped(now, d.window_end, zone, null);
      tx.run("UPDATE schedules SET state = 'failed', finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", now, detail, now, row.id);
      insertRun(tx, row, row.fire_at, now, "skipped", detail, null);
    }
    return { fire: null, handled: true };
  }
  const detail = lateText.moved(now, d.window_end, d.fire_at, zone);
  tx.run("UPDATE schedules SET fire_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", d.fire_at, detail, now, row.id);
  insertRun(tx, row, row.fire_at, now, "skipped", detail, null);
  return { fire: d.due ? (tx.get("SELECT * FROM schedules WHERE id = ?", row.id) as ScheduleRow) : null, handled: true };
}

/** Longer than one delivery takes. A claimed resume older than this ended unclear: it stays claimed and is never sent again. */
const SENDING_MS = 60_000;

/** A resume that was tried and put back, because its agent was not ready or a person's text was in the way. */
const WAITING_SQL = `state = 'pending' AND action = 'resume' AND outcome_detail IN ('${SCHEDULE_TEXT.waitingReady.replaceAll("'", "''")}', '${SCHEDULE_TEXT.waitingDraft.replaceAll("'", "''")}')`;

/**
 * Every due pending schedule fires, in fire_at order, before any side effect: Focus Queue's
 * claimDue for resumes, and the launch's advance (or one-shot completion) for launches. A launch
 * whose task is resolved is dropped here (run `skipped`). Answers the fires the caller performs.
 */
function claimDue(tx: DomainTx, raw: unknown): { launches: Fire[]; resumes: Fire[]; expired: number; skipped: number } {
  const args = raw as ClaimArgs;
  const now = args.now;
  const zone = args.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const due = tx.all("SELECT * FROM schedules WHERE state = 'pending' AND fire_at <= ? AND (? IS NULL OR session_id = ?) ORDER BY fire_at, id", now, args.session ?? null, args.session ?? null) as ScheduleRow[];
  // KAI-240: one message per session at a time, in order: one put back to wait for its agent goes before
  // the later ones. Those stay pending, so each can still be cancelled and a restart keeps it.
  const waiting = new Map((tx.all(`SELECT session_id, outcome_detail, id FROM schedules WHERE ${WAITING_SQL} ORDER BY fire_at DESC, id DESC`) as ScheduleRow[]).map((w) => [w.session_id, w]));
  const taken = new Set(args.held ?? []);
  const out = { launches: [] as Fire[], resumes: [] as Fire[], expired: 0, skipped: 0 };
  for (const dueRow of due) {
    let row = dueRow;
    if (row.action === "resume") {
      if (row.expires_at !== null && now > row.expires_at) {
        // KAI-159: a resume that waited for a busy agent says so; one never fired keeps Focus Queue's text.
        const why = row.outcome_detail ?? waiting.get(row.session_id)?.outcome_detail;
        const detail = why === SCHEDULE_TEXT.waitingReady ? SCHEDULE_TEXT.expiredNotReady : why === SCHEDULE_TEXT.waitingDraft ? SCHEDULE_TEXT.expiredDraft : SCHEDULE_TEXT.expired;
        tx.run("UPDATE schedules SET state = 'expired', finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", now, detail, now, row.id);
        insertRun(tx, row, row.fire_at, now, "skipped", detail, row.agent_id);
        out.expired += 1;
        if (waiting.get(row.session_id)?.id === row.id) waiting.delete(row.session_id);
      } else if (row.session_id !== null && (taken.has(row.session_id) || (waiting.get(row.session_id)?.id ?? row.id) !== row.id)) {
        continue;
      } else {
        if (row.session_id !== null) taken.add(row.session_id);
        tx.run("UPDATE schedules SET state = 'claimed', claimed_at = ?, last_fired_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", now, now, now, row.id);
        const runId = insertRun(tx, row, row.fire_at, now, "interrupted", SCHEDULE_TEXT.interrupted, row.agent_id);
        out.resumes.push({ schedule: viewOf(tx, row.id) as ScheduleView, run_id: runId, scheduled_at: row.fire_at, launch: null });
      }
    } else {
      const task = tx.get("SELECT key, status FROM tasks WHERE id = ?", row.task_id) as { key: string; status: string } | undefined;
      if (task === undefined || isClosedTaskStatus(task.status)) {
        const detail = task === undefined ? SCHEDULE_TEXT.launchDropped(row.task_id) : SCHEDULE_TEXT.launchTaskClosed(task.key);
        tx.run("UPDATE schedules SET state = 'failed', last_fired_at = ?, finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", now, now, detail, now, row.id);
        insertRun(tx, row, row.fire_at, now, "skipped", detail, null);
        out.skipped += 1;
      } else {
        const window = late(tx, row, now, zone);
        if (window.handled) out.skipped += 1;
        if (window.fire === null) {
          emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", row.id) as ScheduleRow);
          continue;
        }
        row = window.fire;
        if (row.repeat_every_ms !== null) {
          tx.run("UPDATE schedules SET fire_at = ?, last_fired_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", nextAnchoredFire(row.fire_at, row.repeat_every_ms, now), now, now, row.id);
        } else {
          tx.run("UPDATE schedules SET state = 'completed', last_fired_at = ?, finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", now, now, SCHEDULE_TEXT.launchInterrupted, now, row.id);
        }
        // The command_id is minted here, with the run and the advance, so a crash before the outcome
        // re-drives this same launch (the pipeline replays or joins it) and never starts a second agent.
        const commandId = tx.newId();
        // KAI-156: a command run records its output with script(1) to <log_dir>/<command_id>.log.
        const logPath = row.provider === SCHEDULE_COMMAND_PROVIDER && typeof args.log_dir === "string" ? `${args.log_dir}/${commandId}.log` : null;
        const launch = launchBody({
          command_id: commandId,
          task_id: row.task_id,
          provider: row.provider,
          provider_options: JSON.parse(row.provider_options_json ?? "{}") as Record<string, unknown>,
          prompt: row.prompt,
          title: row.title,
          log_path: logPath,
          platform: process.platform,
        });
        const runId = insertRun(tx, row, row.fire_at, now, "interrupted", SCHEDULE_TEXT.launchInterrupted, null, launch, logPath);
        out.launches.push({ schedule: viewOf(tx, row.id) as ScheduleView, run_id: runId, scheduled_at: row.fire_at, launch });
      }
    }
    emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", row.id) as ScheduleRow);
  }
  return out;
}

/**
 * KAI-159: a claimed resume whose agent was not ready for input goes back to pending, due again at
 * `fire_at` (capped at its latest delivery time), and its claim's run is dropped, so a long wait
 * leaves one run, not one per check. claim_due expires it once the latest delivery time passes.
 */
function requeue(tx: DomainTx, raw: unknown): { changed: boolean } {
  const a = raw as { id: string; run_id: string; fire_at: number; now: number; draft?: boolean };
  const row = tx.get("SELECT * FROM schedules WHERE id = ? AND action = 'resume' AND state = 'claimed'", a.id) as ScheduleRow | undefined;
  if (row === undefined || row.expires_at === null) return { changed: false };
  tx.run("DELETE FROM schedule_runs WHERE id = ? AND schedule_id = ? AND outcome = 'interrupted'", a.run_id, a.id);
  tx.run(
    "UPDATE schedules SET state = 'pending', claimed_at = NULL, fire_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?",
    Math.min(a.fire_at, row.expires_at), a.draft === true ? SCHEDULE_TEXT.waitingDraft : SCHEDULE_TEXT.waitingReady, a.now, a.id,
  );
  emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", a.id) as ScheduleRow);
  return { changed: true };
}

/** KAI-240: a claimed resume's first byte goes out next. From here on its outcome may be unknown, so `recover` leaves it. */
function typing(tx: DomainTx, raw: unknown): { changed: boolean } {
  return { changed: tx.run("UPDATE schedules SET outcome_detail = ? WHERE id = ? AND action = 'resume' AND state = 'claimed'", SCHEDULE_TEXT.interrupted, (raw as { id: string }).id).changes > 0 };
}

/**
 * KAI-240: at start, every resume that the last kairosd claimed but never began to type goes back to
 * pending, due when it was, so it keeps its place before later ones. Past its latest delivery time, the
 * next claim expires it, which says so.
 */
function recover(tx: DomainTx, raw: unknown): { resumes: number } {
  const { now } = raw as { now: number };
  const rows = tx.all("SELECT * FROM schedules WHERE action = 'resume' AND state = 'claimed' AND outcome_detail IS NOT ?", SCHEDULE_TEXT.interrupted) as ScheduleRow[];
  for (const row of rows) {
    tx.run("DELETE FROM schedule_runs WHERE schedule_id = ? AND outcome = 'interrupted'", row.id);
    tx.run("UPDATE schedules SET state = 'pending', claimed_at = NULL, outcome_detail = coalesce(outcome_detail, ?), updated_at = ?, revision = revision + 1 WHERE id = ?", SCHEDULE_TEXT.waitingReady, now, row.id);
    emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", row.id) as ScheduleRow);
  }
  return { resumes: rows.length };
}

/**
 * A fire's outcome. A resume goes claimed -> completed | failed (a row no longer claimed is left
 * alone). A one-shot launch, already completed at its claim, becomes failed on a failed launch; a
 * repeating launch stays pending and keeps the detail. The run gets the outcome either way.
 */
function finish(tx: DomainTx, raw: unknown): { changed: boolean } {
  const a = raw as FinishArgs;
  const detail = capDetail(a.detail);
  const row = tx.get("SELECT * FROM schedules WHERE id = ?", a.id) as ScheduleRow | undefined;
  if (a.outcome === "interrupted") {
    // Delivery unknown after a launch: the run stays interrupted with this detail, and its command_id
    // and launch body go (migration 0020 keeps them paired), so schedule.open_launches never re-drives it.
    tx.run(
      `UPDATE schedule_runs SET detail = ?, recorded_at = ?, agent_id = coalesce(?, agent_id), command_id = NULL, launch_json = NULL WHERE id = ? AND outcome = 'interrupted'`,
      detail, a.now, a.agent_id ?? null, a.run_id,
    );
    if (row === undefined || row.action !== "launch") return { changed: false };
    tx.run("UPDATE schedules SET outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", detail, a.now, a.id);
    emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", a.id) as ScheduleRow);
    return { changed: true };
  }
  tx.run(
    `UPDATE schedule_runs SET outcome = ?, detail = ?, recorded_at = ?, agent_id = coalesce(?, agent_id), session_id = coalesce(?, session_id) WHERE id = ? AND outcome = 'interrupted'`,
    a.outcome, detail, a.now, a.agent_id ?? null, a.session_id ?? null, a.run_id,
  );
  if (row === undefined) return { changed: false };
  let changed = false;
  if (row.action === "resume") {
    changed = tx.run("UPDATE schedules SET state = ?, finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND state = 'claimed'", a.outcome, a.now, detail, a.now, a.id).changes > 0;
  } else if (row.repeat_every_ms === null) {
    changed = tx.run("UPDATE schedules SET state = ?, finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND state IN ('completed', 'failed')", a.outcome, a.now, detail, a.now, a.id).changes > 0;
  } else {
    changed = tx.run("UPDATE schedules SET outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", detail, a.now, a.id).changes > 0;
  }
  if (changed) emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", a.id) as ScheduleRow);
  return { changed };
}

/**
 * KAI-156: a command run's session ended. The run gets its outcome (completed on exit 0, else
 * failed), exit, and output tail; a one-shot schedule its final state, a repeat its latest detail.
 */
function commandExit(tx: DomainTx, raw: unknown): { changed: boolean } {
  const a = raw as CommandExitArgs;
  const detail = capDetail(a.detail);
  const run = tx.get("SELECT schedule_id FROM schedule_runs WHERE id = ? AND is_command = 1 AND ended_at IS NULL", a.run_id) as { schedule_id: string | null } | undefined;
  if (run === undefined) return { changed: false };
  tx.run(
    "UPDATE schedule_runs SET outcome = ?, detail = ?, exit_code = ?, exit_signal = ?, output_tail = ?, ended_at = ?, recorded_at = ? WHERE id = ?",
    a.outcome, detail, a.exit_code, a.signal, a.output_tail === null ? null : [...a.output_tail].slice(-2000).join(""), a.now, a.now, a.run_id,
  );
  const row = run.schedule_id === null ? undefined : (tx.get("SELECT * FROM schedules WHERE id = ?", run.schedule_id) as ScheduleRow | undefined);
  if (row === undefined) return { changed: true };
  const changed = row.repeat_every_ms === null
    ? tx.run("UPDATE schedules SET state = ?, finished_at = ?, outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ? AND state IN ('completed', 'failed')", a.outcome, a.now, detail, a.now, row.id).changes > 0
    : tx.run("UPDATE schedules SET outcome_detail = ?, updated_at = ?, revision = revision + 1 WHERE id = ?", detail, a.now, row.id).changes > 0;
  if (changed) emit(tx, tx.get("SELECT id, task_id, action, state, revision FROM schedules WHERE id = ?", row.id) as ScheduleRow);
  return { changed: true };
}

/** Retention: terminal schedules by finished_at, runs by recorded_at; 2 days, at most 300 each. Pending and claimed rows stay, and so does a command run still running. Answers the dropped runs' command logs, for kairosd to delete. */
function prune(tx: DomainTx, raw: unknown): { schedules: number; runs: number; logs: string[] } {
  const now = (raw as { now: number }).now;
  const terminal = tx.all("SELECT id, finished_at AS at, finished_at AS ord FROM schedules WHERE state IN ('completed', 'failed', 'expired')") as { id: string; at: number; ord: number }[];
  const dropSchedules = retentionDrops(terminal.map((r) => ({ id: r.id, at: r.at, order: r.ord })), now, SCHEDULE_MAX_TERMINAL);
  for (const id of dropSchedules) tx.run("DELETE FROM schedules WHERE id = ? AND state IN ('completed', 'failed', 'expired')", id);
  const runs = tx.all("SELECT id, recorded_at AS at, scheduled_at AS ord FROM schedule_runs WHERE NOT (is_command = 1 AND session_id IS NOT NULL AND ended_at IS NULL)") as { id: string; at: number; ord: number }[];
  const dropRuns = retentionDrops(runs.map((r) => ({ id: r.id, at: r.at, order: r.ord })), now, SCHEDULE_MAX_RUNS);
  const logs: string[] = [];
  for (const id of dropRuns) {
    const log = tx.get("SELECT log_path FROM schedule_runs WHERE id = ?", id) as { log_path: string | null } | undefined;
    if (typeof log?.log_path === "string") logs.push(log.log_path);
    tx.run("DELETE FROM schedule_runs WHERE id = ?", id);
  }
  return { schedules: dropSchedules.length, runs: dropRuns.length, logs };
}

export const handlers: Record<string, (tx: DomainTx, args: unknown) => unknown> = {
  "schedule.add": add,
  "schedule.cancel": cancel,
  "schedule.retime": retime,
  "schedule.claim_due": claimDue,
  "schedule.finish": finish,
  "schedule.requeue": requeue,
  "schedule.typing": typing,
  "schedule.recover": recover,
  "schedule.command_exit": commandExit,
  "schedule.prune": prune,
  "schedule.builds_changed": (tx: DomainTx): null => {
    tx.appendEvent(SCHEDULE_UPDATED_EVENT, { type: "build_queue", id: BUILD_QUEUE_ID }, { builds: true });
    return null;
  },
};

// ------------------------------------------------------------------ reader queries

export interface ListArgs {
  task_id: string | null;
  project_id: string | null;
  limit: number;
  runs_limit: number;
  now: number;
}

function list(db: DomainQueryDb, raw: unknown): { schedules: ScheduleView[]; runs: RunView[]; truncated: boolean } {
  const q = raw as ListArgs;
  const where: string[] = ["(s.state IN ('pending', 'claimed') OR s.finished_at >= ?)"];
  const args: unknown[] = [q.now - SCHEDULE_RETENTION_MS];
  if (q.task_id !== null) {
    where.push("s.task_id = ?");
    args.push(q.task_id);
  }
  if (q.project_id !== null) {
    where.push("t.project_id = ?");
    args.push(q.project_id);
  }
  // Order active schedules (pending, claimed) before terminal ones so LIMIT and the
  // response byte budget never hide upcoming work behind old expired/completed rows.
  const rows = db.all(`${VIEW_SQL} WHERE ${where.join(" AND ")} ORDER BY CASE WHEN s.state IN ('pending', 'claimed') THEN 0 ELSE 1 END, s.fire_at, s.id LIMIT ?`, ...args, q.limit + 1) as ScheduleView[];
  const runWhere: string[] = ["r.recorded_at >= ?"];
  const runArgs: unknown[] = [q.now - SCHEDULE_RETENTION_MS];
  if (q.task_id !== null) {
    runWhere.push("r.task_id = ?");
    runArgs.push(q.task_id);
  }
  if (q.project_id !== null) {
    runWhere.push("t.project_id = ?");
    runArgs.push(q.project_id);
  }
  const runs = q.runs_limit === 0 ? [] : (db.all(
    `SELECT r.*, t.key AS task_key, t.project_id AS project_id FROM schedule_runs r LEFT JOIN tasks t ON t.id = r.task_id
     WHERE ${runWhere.join(" AND ")} ORDER BY r.scheduled_at DESC, r.id DESC LIMIT ?`,
    ...runArgs, q.runs_limit,
  ) as RunView[]);
  return { schedules: rows.slice(0, q.limit), runs, truncated: rows.length > q.limit };
}

function target(db: DomainQueryDb, raw: unknown): TargetState {
  const q = raw as { task_id: string; agent_id: string; session_id: string };
  const task = (db.get("SELECT id, key, status FROM tasks WHERE id = ?", q.task_id) as TargetState["task"] | undefined) ?? null;
  const agent = (db.get("SELECT id, task_id, provider, provider_session_id, resolution, title FROM agents WHERE id = ?", q.agent_id) as TargetState["agent"] | undefined) ?? null;
  const session = (db.get(
    `SELECT s.id, s.agent_id, s.epoch, s.runtime_id, s.state, s.terminating, s.ended, s.exit_json, w.immutable_path AS workspace_path FROM sessions s
     LEFT JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = ?`,
    q.session_id,
  ) as TargetState["session"] | undefined) ?? null;
  return { task, agent, session };
}

/** KAI-246: the agents (by session or agent id) and tasks (by key) the build queue names. */
function buildOwners(db: DomainQueryDb, raw: unknown): BuildOwners {
  const q = raw as BuildOwnersQuery;
  const marks = (values: readonly string[]): string => values.map(() => "?").join(", ");
  const agentSql = "SELECT a.id AS agent_id, a.title, a.provider, t.key AS task_key";
  const agents = [
    ...(q.sessions.length === 0 ? [] : db.all(`${agentSql}, s.id AS session_id FROM sessions s JOIN agents a ON a.id = s.agent_id JOIN tasks t ON t.id = a.task_id WHERE s.id IN (${marks(q.sessions)})`, ...q.sessions)),
    ...(q.agents.length === 0 ? [] : db.all(`${agentSql}, NULL AS session_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id IN (${marks(q.agents)})`, ...q.agents)),
  ] as BuildOwners["agents"];
  const keys = [...new Set([...q.keys, ...agents.map((a) => a.task_key)])];
  const tasks = keys.length === 0 ? [] : (db.all(`SELECT id, key, title, project_id FROM tasks WHERE key IN (${marks(keys)})`, ...keys) as BuildOwners["tasks"]);
  return { agents, tasks };
}

export const queries = {
  "schedule.build_owners": buildOwners,
  "schedule.receipt": (db: DomainQueryDb, raw: unknown): unknown => db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as { command_id: string }).command_id) ?? null,
  "schedule.list": list,
  "schedule.get": (db: DomainQueryDb, raw: unknown): ScheduleView | null => viewOf(db, (raw as { id: string }).id),
  "schedule.target": target,
  "schedule.task": (db: DomainQueryDb, raw: unknown): { id: string; key: string; status: string; project_id: string } | null =>
    (db.get("SELECT id, key, status, project_id FROM tasks WHERE id = ?", (raw as { task_id: string }).task_id) as { id: string; key: string; status: string; project_id: string } | undefined) ?? null,
  "schedule.open_launches": (db: DomainQueryDb): OpenLaunch[] =>
    (db.all(
      `SELECT r.id AS run_id, r.schedule_id, r.task_id, r.launch_json FROM schedule_runs r
       WHERE r.action = 'launch' AND r.outcome = 'interrupted' AND r.command_id IS NOT NULL ORDER BY r.scheduled_at, r.id`,
    ) as { run_id: string; schedule_id: string | null; task_id: string | null; launch_json: string }[]).map((r) => {
      const launch = JSON.parse(r.launch_json) as Record<string, unknown>;
      return { run_id: r.run_id, schedule_id: r.schedule_id, task_id: r.task_id, provider: typeof launch["provider"] === "string" ? launch["provider"] : null, launch };
    }),
  /** The next pending fire (not a resume claimDue would leave: of a `held` session, or behind a waiting one), and how many command runs are still running (kairosd checks them sooner). */
  "schedule.next_due": (db: DomainQueryDb, raw?: unknown): { fire_at: number | null; running: number } => ({
    ...(db.get(`SELECT min(fire_at) AS fire_at FROM schedules s WHERE state = 'pending' AND (session_id IS NULL OR (session_id NOT IN (SELECT value FROM json_each(?))
      AND id = coalesce((SELECT id FROM schedules WHERE ${WAITING_SQL} AND session_id = s.session_id ORDER BY fire_at, id LIMIT 1), id)))`, JSON.stringify((raw as { held?: string[] } | undefined)?.held ?? [])) as { fire_at: number | null }),
    running: (db.get("SELECT count(*) AS n FROM schedule_runs WHERE is_command = 1 AND session_id IS NOT NULL AND ended_at IS NULL") as { n: number }).n,
  }),
  /** KAI-240: how many prompts wait for this agent because a person's unsent text is in its input box: the one tried, and those due behind it. */
  "schedule.waiting_for_draft": (db: DomainQueryDb, raw: unknown): number => {
    const { agent_id, now } = raw as { agent_id: string; now: number };
    const due = db.all("SELECT outcome_detail FROM schedules WHERE agent_id = ? AND action = 'resume' AND ((state = 'claimed' AND claimed_at > ?) OR (state = 'pending' AND (fire_at <= ? OR outcome_detail = ?)))", agent_id, now - SENDING_MS, now, SCHEDULE_TEXT.waitingDraft) as { outcome_detail: string | null }[];
    return due.some((row) => row.outcome_detail === SCHEDULE_TEXT.waitingDraft) ? due.length : 0;
  },
  "schedule.running_commands": (db: DomainQueryDb): RunningCommand[] =>
    db.all(
      `SELECT r.id AS run_id, r.schedule_id, r.session_id, r.log_path, r.recorded_at AS started_at,
              (s.id IS NOT NULL) AS session_found, s.state, s.ended, s.exit_json
       FROM schedule_runs r LEFT JOIN sessions s ON s.id = r.session_id
       WHERE r.is_command = 1 AND r.session_id IS NOT NULL AND r.ended_at IS NULL ORDER BY r.recorded_at, r.id`,
    ) as RunningCommand[],
};
