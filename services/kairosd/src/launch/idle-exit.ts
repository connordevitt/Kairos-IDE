// KAI-156 lane E: idle exit. A launch whose provider_options carry `idle_exit_minutes` ends once its
// agent has been idle that long: kairosd types the provider's own quit command, waits for the
// process to leave, and falls back to the ordinary terminate path (terminate.ts) if it stays. The
// session's end is recorded as an idle exit (event `session.idle_exit`), which session views carry
// as `end_cause`.
//
// "Idle" reuses the status engine's wait detection, never output silence:
// - the session's durable runtime state is `waiting_input` (a turn ended: Codex's Stop hook or its
//   rollout's task_complete, Claude's Stop, ...), and its open attention record does not say the
//   agent asked a question (KAI-105 wait reason `question`): a question is not finished work;
// - no `kairos agent message` or other resume schedule for the agent is pending or being delivered;
// - nobody typed into the session meanwhile (touch()).
// The idle clock starts when the session entered `waiting_input` (sessions.updated_at, which every
// state transition bumps), so a new turn or a delivered message restarts it. Sessions without the
// option are candidates only through KAI-166's Settings › Suspend idle agents
// (`sessions.idle_suspend_minutes`), and only when a resume continues their conversation
// (launch.idle_candidates, settingApplies). The launch's own option always wins, except that
// KAI-189 makes a resolved or cancelled task's idle agent (ready linked worktree) exit when done
// (`source: task_closed`, 0 minutes), so its worktree cleanup can run; `exited` then reruns it.
//
// `idle_exit_minutes: 0` is "exit when done": the first finished turn with nothing pending ends the
// session (after INPUT_QUIET_MS without typed input).

/** The option's bounds: 0 (exit when done) to one day. */
export const IDLE_EXIT_MAX_MINUTES = 1_440;
/** How often kairosd looks for idle sessions. */
export const IDLE_SWEEP_MS = 15_000;
/** Typed input this recent keeps a session open, even with `idle_exit_minutes: 0`. */
export const INPUT_QUIET_MS = 60_000;
/** How long the provider's own quit gets before the terminate path. */
export const QUIT_WAIT_MS = 15_000;
/** How long the quit command waits for the agent to be ready for input. */
export const QUIT_READY_MS = 5_000;
/** Poll interval while waiting for the quit to end the process. */
export const QUIT_POLL_MS = 500;
/** The terminate fallback's grace before the host kills the process tree. */
export const IDLE_TERMINATE_GRACE_MS = 5_000;
/** A resume delivery claimed longer ago than this is a crashed one (it never retries), so it no longer blocks. */
export const CLAIM_STALE_MS = 2 * 3_600_000;

/**
 * Each provider's normal quit, typed as a prompt (bracketed paste, then Enter). Codex 0.165 and 0.177 exit 0 on
 * a pasted `/quit` (KAI-156 evidence, agent-log lane E); Claude Code's command is `/exit`; Gemini CLI
 * 0.73 and Antigravity CLI 1.5 exit 0 on a `/quit` (KAI-218 evidence, stub-driven TUIs). Other
 * providers have no typed quit here and go straight to the terminate path.
 */
export const QUIT_INPUT: Readonly<Record<string, string>> = Object.freeze({ codex: "/quit", claude: "/exit", copilot: "/exit", gemini: "/quit", antigravity: "/quit", grok: "/quit" });

/** Why `idle_exit_minutes` is unusable, or null when it is absent or valid. */
export function idleExitProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > IDLE_EXIT_MAX_MINUTES) {
    return `idle_exit_minutes must be a whole number of minutes from 0 (exit when done) to ${IDLE_EXIT_MAX_MINUTES}`;
  }
  return null;
}

/** One live session whose launch carries the option (launch.idle_candidates). */
export interface IdleCandidate {
  session_id: string;
  runtime_epoch: number;
  agent_id: string;
  provider: string;
  state: string;
  revision: number;
  /** When the row last changed state: the idle clock's start while `waiting_input`. */
  updated_at: number;
  idle_exit_minutes: number;
  /** KAI-166: where the minutes came from: the launch's own option, or Settings › Suspend idle agents; KAI-189: the task closed. */
  source?: "launch" | "setting" | "task_closed";
  /** The session's task (KAI-189: the cleanup to rerun after a `task_closed` exit). */
  task_id?: string | null;
  /** An open waiting_input attention record with reason `question`. */
  question: boolean;
  /** Resume schedules (agent messages) for this agent that are pending or being delivered. */
  pending_messages: number;
  /** A `session.idle_exit` event already exists for this generation (a quit already started). */
  recorded: boolean;
}

/** `draft` (KAI-240): not sent, because a person's unsent text is in the input box. */
export type QuitOutcome = "sent" | "not_sent" | "unknown" | "draft";

export interface IdleExitPorts {
  /** launch.idle_candidates at `now`. */
  candidates(now: number): Promise<IdleCandidate[]>;
  /** Appends the generation's `session.idle_exit` event; false when the generation is gone. */
  record(candidate: IdleCandidate, info: { idle_since: number; idle_minutes: number }): Promise<boolean>;
  /** Types `text` into the session once `waiting_input`; `authorize` runs before the first byte. */
  quit(candidate: IdleCandidate, text: string, authorize: () => Promise<string | null>): Promise<QuitOutcome>;
  /** True once the generation is no longer live (exited, or a newer epoch). */
  ended(candidate: IdleCandidate): Promise<boolean>;
  /** The ordinary terminate path (session.terminate, receipted). */
  terminate(candidate: IdleCandidate, graceMs: number): Promise<void>;
  /** KAI-189: an idle exit finished (the process left, or the terminate path ran). */
  exited?(candidate: IdleCandidate): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A one-shot timer; returns its cancel. */
  timer(fn: () => void, ms: number): () => void;
  trace(event: string, fields: object): void;
}

export interface IdleExitOptions {
  sweepMs?: number;
  quitWaitMs?: number;
  inputQuietMs?: number;
}

const keyOf = (k: { session_id: string; runtime_epoch: number }) => `${k.session_id}\u0000${k.runtime_epoch}`;

export class IdleExitWatcher {
  readonly #ports: IdleExitPorts;
  readonly #sweepMs: number;
  readonly #quitWaitMs: number;
  readonly #inputQuietMs: number;
  /** Last typed input per generation (kairosd memory; a restart only delays an exit). */
  readonly #typed = new Map<string, number>();
  readonly #ending = new Set<string>();
  #cancel: (() => void) | null = null;
  #sweeping: Promise<void> | null = null;
  #stopped = false;

  constructor(ports: IdleExitPorts, options: IdleExitOptions = {}) {
    this.#ports = ports;
    this.#sweepMs = options.sweepMs ?? IDLE_SWEEP_MS;
    this.#quitWaitMs = options.quitWaitMs ?? QUIT_WAIT_MS;
    this.#inputQuietMs = options.inputQuietMs ?? INPUT_QUIET_MS;
  }

  start(): void {
    if (this.#stopped || this.#cancel !== null) return;
    this.#arm();
  }

  stop(): void {
    this.#stopped = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  /** A client typed into the session: its idle clock restarts. */
  touch(key: { session_id: string; runtime_epoch: number }): void {
    this.#typed.set(keyOf(key), this.#ports.now());
  }

  /** One pass; resolves when every exit it started has finished (tests await it). */
  sweep(): Promise<void> {
    this.#sweeping ??= this.#sweep().finally(() => { this.#sweeping = null; });
    return this.#sweeping;
  }

  #arm(): void {
    this.#cancel = this.#ports.timer(() => {
      this.#cancel = null;
      void this.sweep().finally(() => { if (!this.#stopped) this.#arm(); });
    }, this.#sweepMs);
  }

  /** When a candidate's idle time is up, or null while it is not idle. */
  dueAt(c: IdleCandidate): number | null {
    if (c.state !== "waiting_input" || c.question || c.pending_messages > 0) return null;
    const typed = this.#typed.get(keyOf(c));
    const since = Math.max(c.updated_at, typed ?? Number.NEGATIVE_INFINITY);
    const due = since + c.idle_exit_minutes * 60_000;
    return typed === undefined ? due : Math.max(due, typed + this.#inputQuietMs);
  }

  async #sweep(): Promise<void> {
    let candidates: IdleCandidate[];
    try {
      candidates = await this.#ports.candidates(this.#ports.now());
    } catch (error) {
      this.#ports.trace("launch.idle_exit_sweep_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) });
      return;
    }
    const live = new Set(candidates.map(keyOf));
    for (const k of this.#typed.keys()) if (!live.has(k)) this.#typed.delete(k);
    const ends: Promise<void>[] = [];
    for (const c of candidates) {
      if (this.#stopped || this.#ending.has(keyOf(c))) continue;
      // A quit that started (event recorded) but left the process running goes on to terminate.
      const due = c.recorded ? this.#ports.now() : this.dueAt(c);
      if (due === null || this.#ports.now() < due) continue;
      this.#ending.add(keyOf(c));
      ends.push(this.#end(c).catch((error: unknown) => {
        this.#ports.trace("launch.idle_exit_failed", { session_id: c.session_id, runtime_epoch: c.runtime_epoch, message: String((error as Error)?.message ?? error).slice(0, 300) });
      }).finally(() => this.#ending.delete(keyOf(c))));
    }
    await Promise.all(ends);
  }

  /** Null while `c` still qualifies with the same revision; otherwise why it no longer does. */
  async #stillIdle(c: IdleCandidate): Promise<string | null> {
    const now = this.#ports.now();
    const fresh = (await this.#ports.candidates(now)).find((x) => keyOf(x) === keyOf(c));
    if (fresh === undefined) return "the session is no longer live";
    if (fresh.revision !== c.revision) return "the session changed state";
    const due = this.dueAt(fresh);
    if (due === null || now < due) return "the session is no longer idle";
    return null;
  }

  async #end(c: IdleCandidate): Promise<void> {
    if (await this.#endSession(c)) this.#ports.exited?.(c);
  }

  /** True once this pass ended the session (quit or terminate); false when it stopped short. */
  async #endSession(c: IdleCandidate): Promise<boolean> {
    const ports = this.#ports;
    const ref = { session_id: c.session_id, runtime_epoch: c.runtime_epoch };
    const info = { idle_since: Math.max(c.updated_at, this.#typed.get(keyOf(c)) ?? 0), idle_minutes: c.idle_exit_minutes };
    if (!c.recorded) {
      const text = QUIT_INPUT[c.provider];
      let typed = false;
      if (text !== undefined) {
        let outcome: QuitOutcome;
        try {
          outcome = await ports.quit(c, text, () => this.#stillIdle(c));
        } catch {
          outcome = "not_sent";
        }
        ports.trace("launch.idle_exit_quit", { ...ref, provider: c.provider, outcome });
        // Not sent: either the agent got busy (a message, a new turn: nothing to do) or the input
        // path failed; only a session that still qualifies goes on to the terminate path.
        if (outcome === "not_sent" && (await this.#stillIdle(c)) !== null) return false;
        // KAI-240: an agent that holds a person's draft is not left idle; once its task is closed, it ends.
        if (outcome === "draft" && c.source !== "task_closed") return false;
        typed = outcome !== "not_sent" && outcome !== "draft";
      } else if ((await this.#stillIdle(c)) !== null) {
        return false;
      }
      if (!(await ports.record(c, info))) return false;
      ports.trace("launch.idle_exit", { ...ref, ...info, source: c.source ?? "launch" });
      // Only a typed quit gets time to work; otherwise the terminate path runs now.
      const deadline = ports.now() + (typed ? this.#quitWaitMs : 0);
      while (ports.now() < deadline) {
        if (await ports.ended(c)) return true;
        await ports.sleep(Math.min(QUIT_POLL_MS, Math.max(1, deadline - ports.now())));
      }
    }
    if (await ports.ended(c)) return true;
    ports.trace("launch.idle_exit_terminate", ref);
    await ports.terminate(c, IDLE_TERMINATE_GRACE_MS);
    return true;
  }
}
