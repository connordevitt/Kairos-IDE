// KAI-128 lane 5: kairosd types a scheduled prompt into a live session by itself (M8 section 3.7,
// lane 1 addendum decision 4). Focus Queue's TmuxController.submitPrompt, ported to Kairos's input
// path: wait for the agent to be ready, re-validate the target, take the writer lease with an
// audited takeover, send a bracketed paste and then Enter 400 ms later through the session's own
// input stream, and release the lease. The daemon closure supplies the port (daemon.ts
// deliverPrompt); everything here is testable with a fake port and an injected clock.
//
// The never-retry rule: once a frame may have left kairosd, any error makes the delivery
// `unknown`, which the scheduler records as `interrupted` and never sends again.
import type { DeliveryResult } from "./service.js";

/** How long a resume waits for its agent to be ready (Focus Queue submitPrompt `timeout: .seconds(15)`). */
export const DELIVERY_READY_TIMEOUT_MS = 15_000;
/** How long a Kimi launch waits for its new TUI's input box (first-prompt.ts FIRST_PROMPT_TIMEOUT_MS). */
export const LAUNCH_READY_TIMEOUT_MS = 120_000;
/** Pause between the paste and Enter, so the TUI has read the paste (first-prompt.ts, Focus Queue: 400 ms). */
export const DELIVERY_ENTER_GAP_MS = 400;
/** Pause between separate keys (sendKeysWith). */
export const KEY_GAP_MS = 60;
/** How often readiness is polled. */
export const DELIVERY_POLL_MS = 250;
/**
 * How often a Kimi launch snapshots the screen. The snapshot bridge allows one capture in flight per
 * session, so a slower poll leaves room for a desktop attach's own snapshot (it retries a collision).
 */
export const LAUNCH_POLL_MS = 1_000;
/** How long one written frame may wait for the host's ack before delivery is unknown. */
export const DELIVERY_ACK_TIMEOUT_MS = 15_000;
/** One input frame's payload limit (host-link.ts MAX_INPUT_PAYLOAD): a long paste goes as several frames. */
export const DELIVERY_FRAME_BYTES = 65_536;
/** Focus Queue's PauseError.inputNotReady, as the run's detail reads it after "Prompt was not sent: ". */
export const NOT_READY_REASON = "the agent was not ready for input.";
/** KAI-240: a person's unsent text is in the agent's input box (input-draft.ts); Enter would send it too. */
export const DRAFT_REASON = "the agent's input box holds text that was not sent.";
/** How often a box that holds a draft is read again: each read is a screen snapshot. */
export const DRAFT_POLL_MS = 1_000;

/**
 * Which Kairos signal says an agent is ready for typed input (logged per delivery):
 * - `waiting_input`: the session's durable runtime state (packages/domain/src/states.ts), which the
 *   status engine moves on hook turn ends. Used for Claude and Codex resumes. Never `waiting_approval`
 *   or `blocked`: a paste there would answer the dialog. Stricter than Focus Queue, which types into
 *   Claude and Codex at any time; so a resume that fires mid-turn fails as not ready.
 * - `antigravity_prompt`: the same state with no open question, plus its empty prompt on the screen.
 * - `kimi_input_box`: first-prompt.ts's kimiInputIsReady on kairosd's own M3 snapshot of the screen,
 *   which is Focus Queue's inputIsReady(.kimi) for launches and resumes alike. Used for every Kimi
 *   delivery. A fresh Kimi TUI has no turn yet. And Kimi's wire log moves the durable state only while
 *   Kimi matches a verified provider manifest (2.8.x and 2.9.x after KAI-139); unreviewed versions
 *   retain process-only status. A Kimi resume still never
 *   types while kairosd knows the session is at a dialog (readinessCheck).
 */
export type ReadinessSignal = "waiting_input" | "kimi_input_box" | "copilot_prompt" | "gemini_prompt" | "antigravity_prompt" | "openrouter_prompt" | "grok_prompt" | "opencode_prompt";
export type DeliveryMode = "resume" | "launch";

export function readinessFor(provider: string, _mode: DeliveryMode): ReadinessSignal {
  return provider === "kimi" ? "kimi_input_box" : provider === "copilot" ? "copilot_prompt" : provider === "gemini" ? "gemini_prompt" : provider === "antigravity" ? "antigravity_prompt" : provider === "openrouter" ? "openrouter_prompt" : provider === "grok" ? "grok_prompt" : provider === "opencode" ? "opencode_prompt" : "waiting_input";
}

/** Durable states in which typing would answer a dialog instead of starting a turn. */
const DIALOG_STATES: ReadonlySet<string> = new Set(["waiting_approval", "blocked"]);

/** What kairosd reads about the pinned session while it waits (daemon.ts deliveryReady). */
export interface ReadinessReads {
  /** The session's durable row (`session.get`), or null when it is gone. */
  session(): Promise<{ epoch: number; state: string; wait_reason?: string | null; status_source?: string; stale?: boolean } | null>;
  /** Whether Kimi's input box shows on kairosd's own snapshot of the screen. */
  kimiInputBox(): Promise<boolean>;
  /** Current native Copilot prompt, never historical journal state alone. */
  copilotInputBox?(): Promise<boolean>;
  /** Current native Gemini prompt, never historical transcript state alone. */
  geminiInputBox?(): Promise<boolean>;
  /** Current native Antigravity prompt: its question dialog is also \`waiting_input\`. */
  antigravityInputBox?(): Promise<boolean>;
  /** Current native Ori Code prompt: an open question is also `waiting_input`. */
  openrouterInputBox?(): Promise<boolean>;
  /** Current native Grok Build prompt: an empty bordered prompt box after a finished turn. */
  grokInputBox?(): Promise<boolean>;
  /** Current native OpenCode root prompt: rejects dialogs (free-limit, approval, login) and drafts. */
  opencodeInputBox?(): Promise<boolean>;
}

/**
 * deliverWith's `ready` for one delivery: true once the agent may be typed to.
 * - `waiting_input`: the pinned generation's durable state is `waiting_input`.
 * - `kimi_input_box`, launch: the input box shows (the session is brand new; no state is read).
 * - `kimi_input_box`, resume: the pinned generation is still the session's, its durable state is no
 *   dialog, and the input box shows.
 */
export function readinessCheck(signal: ReadinessSignal, mode: DeliveryMode, runtimeEpoch: number, reads: ReadinessReads): () => Promise<boolean> {
  if (signal === "kimi_input_box" && mode === "launch") return () => reads.kimiInputBox();
  return async () => {
    const row = await reads.session();
    if (row === null || row.epoch !== runtimeEpoch) return false;
    if (signal === "waiting_input") return row.state === "waiting_input";
    if (signal === "antigravity_prompt") return row.state === "waiting_input" && row.wait_reason !== "question" && (await reads.antigravityInputBox?.()) === true;
    if (signal === "openrouter_prompt") return row.state === "waiting_input" && row.wait_reason !== "question" && (await reads.openrouterInputBox?.()) === true;
    if (signal === "copilot_prompt" || signal === "gemini_prompt" || signal === "grok_prompt" || signal === "opencode_prompt") {
      if (row.state !== "waiting_input" || row.wait_reason !== "turn_end" || row.status_source !== "transcript" || row.stale === true) return false;
      return (await (signal === "copilot_prompt" ? reads.copilotInputBox : signal === "gemini_prompt" ? reads.geminiInputBox : signal === "grok_prompt" ? reads.grokInputBox : reads.opencodeInputBox)?.()) === true;
    }
    return !DIALOG_STATES.has(row.state) && (await reads.kimiInputBox());
  };
}

const ESC = "\u001b";

/**
 * One message, line breaks kept: ESC[200~ … ESC[201~ (first-prompt.ts bracketedPaste, verbatim).
 * ESC characters are dropped so a pasted ESC[201~ cannot end the paste early; CRLF and CR become
 * LF, which a TUI inside a paste reads as a newline, not Enter. A text that ends in an "@name" gets
 * a space after it: Codex and Antigravity list files for the word at the cursor, even a pasted one,
 * and the Enter then picks a file instead of sending (KAI-158).
 */
export function bracketedPaste(text: string): string {
  const body = text.replace(/\r\n?/g, "\n").split(ESC).join("");
  return `${ESC}[200~${body}${/@\S*$/.test(body) ? " " : ""}${ESC}[201~`;
}

/** Kimi's interactive input box: a bordered row starting "│ >" (first-prompt.ts kimiInputIsReady, verbatim). */
export function kimiInputIsReady(lines: readonly string[]): boolean {
  return lines.some((line) => line.trimStart().startsWith("│ >"));
}

/** Copilot 1.0.121's current empty interactive prompt, qualified on a native resumed TUI.
 * The footer must end the screen: history, startup/lock errors, user drafts and modal dialogs
 * cannot establish input readiness. Transcript identity/idle checks remain separately required.
 * A pane under about 80 columns drops "open sidebar", and a narrower one "/ commands" too
 * (KAI-158), so a footer of one row that begins with the mode counts as well.
 */
export function copilotInputIsReady(lines: readonly string[]): boolean {
  const rows = lines.map(line => line.trim()).filter(Boolean);
  const prompt = rows.lastIndexOf("❯");
  if (prompt < 1 || prompt + 2 >= rows.length) return false;
  const border = (line: string | undefined) => line !== undefined && /^[─━]{4,}$/.test(line);
  if (!border(rows[prompt - 1]) || !border(rows[prompt + 1])) return false;
  const footer = rows.slice(prompt + 2);
  if (footer.length === 1 && /^(?:← open sidebar · )?Interactive(?: ·| {2}|$)/.test(footer[0]!)) return true;
  return footer.length <= 2 && /open sidebar/.test(footer.join(" ")) && /Interactive/.test(footer.join(" ")) && /\/ commands/.test(footer.join(" "));
}

/**
 * Antigravity CLI 1.5's empty interactive prompt (KAI-218, stub-driven TUI): "? for shortcuts" ends the
 * screen, below a bordered ">" row. A draft, a running turn and every dialog replace that footer.
 */
export function antigravityInputIsReady(lines: readonly string[]): boolean {
  const rows = lines.map(line => line.trim()).filter(Boolean);
  const border = (line: string | undefined) => line !== undefined && /^─{10,}$/.test(line);
  // In accept-edits, plan and auto mode the empty row holds a hint, which can wrap in a narrow pane.
  const prompt = rows.findLastIndex(row => /^>(?:\s|$)/.test(row));
  return prompt > 0 && border(rows[prompt - 1]) && border(rows.at(-2)) && /^\? for shortcuts/.test(rows.at(-1)!);
}

/**
 * Gemini CLI 0.73's empty interactive prompt (KAI-218, stub-driven TUI): the placeholder row sits
 * among the last rows below a border. A streaming reply keeps that row but shows "esc to cancel"
 * just above the border; an approval dialog hides the row; a draft replaces the placeholder.
 */
export function geminiInputIsReady(lines: readonly string[]): boolean {
  const rows = lines.map(line => line.trim()).filter(Boolean);
  const prompt = rows.findLastIndex(row => /^>\s+Type your message or @path\/to\/file$/.test(row));
  if (prompt < 1 || rows.length - prompt > 4) return false;
  const above = rows.slice(Math.max(0, prompt - 4), prompt);
  return above.some(row => /^[─━]{4,}$/.test(row)) && !above.some(row => /esc to cancel/.test(row));
}

// Terminal escapes are control characters by definition; these patterns match them on purpose.
// oxlint-disable-next-line no-control-regex
const STRING_ESCAPE = /\u001b[\]P_^X][\s\S]*?(?:\u0007|\u001b\\)/g; // OSC, DCS, APC, PM, SOS: ended by BEL or ST.
// oxlint-disable-next-line no-control-regex
const CSI = /\u001b\[([0-?]*)([ -/]*)([@-~])/g;
// oxlint-disable-next-line no-control-regex
const CHARSET = /\u001b[()*+\-./][\s\S]?/g; // Charset designations take one more byte.
// oxlint-disable-next-line no-control-regex
const OTHER_ESCAPE = /\u001b[\s\S]?/g;
// oxlint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * The text rows of an M3 snapshot payload (a VT byte stream, M3 section 5.1): control sequences
 * dropped, a cursor-forward (CSI n C, which the content serializer writes for blank cells) read as
 * n spaces, and rows split at line feeds and cursor positioning. Enough for a line-start check
 * like kimiInputIsReady; not a terminal emulator.
 */
export function screenLines(vt: string): string[] {
  const text = vt
    .replace(STRING_ESCAPE, "")
    // CSI: cursor-forward keeps its spaces; a cursor move to a row starts a new line; the rest go.
    .replace(CSI, (_all, params: string, _mid: string, final: string) => {
      if (final === "C") return " ".repeat(Math.min(Math.max(Number.parseInt(params || "1", 10) || 1, 1), 1_000));
      if (final === "H" || final === "f" || final === "d") return "\n";
      return "";
    })
    .replace(CHARSET, "")
    .replace(OTHER_ESCAPE, "")
    .replace(/\r\n?/g, "\n");
  return text.split("\n").map((line) => line.replace(CONTROLS, ""));
}

/**
 * kairosd's own writer-lease holder for one delivery (lane 1 addendum decision 4.3): never a client
 * connection, so the host's input acks reach it through `ack` (the daemon's inputAck), not a socket.
 */
export class ScheduleWriter {
  /** The role the takeover audit names for this holder (lifecycle-module.ts LeaseParty, at most 32 chars). */
  readonly role = "kairosd";
  readonly view_id: string;
  #seq = 0;
  #acked = 0;
  #failed: string | null = null;
  #waits: { seq: number; resolve: () => void; reject: (e: Error) => void }[] = [];

  constructor(scheduleId: string) {
    this.view_id = `kairosd-schedule:${scheduleId}`;
  }

  /** The next input_seq of this holder's frames (1, 2, …). */
  next(): number {
    this.#seq += 1;
    return this.#seq;
  }

  /** The daemon's ack for this holder: `through` accepted, or `error` refused the next frame. */
  ack(through: number, error?: string): void {
    if (error !== undefined) {
      this.#failed ??= error;
      for (const w of this.#waits.splice(0)) w.reject(new Error(`the host refused the prompt input (${error})`));
      return;
    }
    this.#acked = Math.max(this.#acked, through);
    const done = this.#waits.filter((w) => w.seq <= this.#acked);
    this.#waits = this.#waits.filter((w) => w.seq > this.#acked);
    for (const w of done) w.resolve();
  }

  /** Resolves once frame `seq` is acknowledged; rejects on a refusal or after `timeoutMs`. */
  wait(seq: number, timeoutMs: number, schedule: (fn: () => void, ms: number) => () => void): Promise<void> {
    if (this.#failed !== null) return Promise.reject(new Error(`the host refused the prompt input (${this.#failed})`));
    if (seq <= this.#acked) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const entry = { seq, resolve: () => (cancel(), resolve()), reject: (e: Error) => (cancel(), reject(e)) };
      const cancel = schedule(() => {
        this.#waits = this.#waits.filter((w) => w !== entry);
        reject(new Error(`the host did not acknowledge the prompt input within ${timeoutMs} ms`));
      }, timeoutMs);
      this.#waits.push(entry);
    });
  }
}

/** One delivery's hold on its session's input. `waited`: another delivery wrote first. */
export interface DeliveryTurn {
  waited: boolean;
  end(): void;
}

/**
 * KAI-240: kairosd's own writes to one session happen one at a time, in the order they asked. Each
 * takes the lease over, so without this a second delivery fenced the first one's Enter and a single
 * Enter submitted both texts. Sessions never wait for each other, and a client's lease.acquire takes
 * no turn, so a person never waits.
 */
export class DeliveryTurns {
  readonly #last = new Map<string, Promise<void>>();

  async take(session: string): Promise<DeliveryTurn> {
    const before = this.#last.get(session);
    let finish!: () => void;
    const mine = new Promise<void>((resolve) => { finish = resolve; });
    this.#last.set(session, mine);
    await before;
    return {
      waited: before !== undefined,
      end: () => {
        if (this.#last.get(session) === mine) this.#last.delete(session);
        finish();
      },
    };
  }
}

/** What the daemon closure lends one delivery. */
export interface DeliveryPort {
  /** Waits for this session's turn (DeliveryTurns). Absent: nothing else types into the session. */
  turn?(): Promise<DeliveryTurn>;
  /** The readiness signal (readinessFor) read once; false or a throw means not yet. */
  ready(): Promise<boolean>;
  /** KAI-240: what on the screen keeps an idle agent from taking text: a person's unsent text, or a dialog. Absent: not checked. */
  blocked?(): Promise<"draft" | "dialog" | null>;
  /** When a person last typed into the session, or null: it changes between `blocked` and the paste when they go on. */
  typedAt?(): number | null;
  /** Focus Queue's authorizeFinalSubmission: a reason the target no longer holds, or null. */
  authorize(): Promise<string | null>;
  /** KAI-240: saves that typing starts, before the first byte. A throw sends nothing. */
  starting?(): Promise<void>;
  /** Takes the writer lease for `writer` with takeover, on the host, audited; answers its lease_gen. */
  acquire(writer: ScheduleWriter): Promise<number>;
  /** Queues one frame on the session's input stream. Throws only when nothing was queued. */
  send(writer: ScheduleWriter, leaseGen: number, seq: number, payload: Buffer): void;
  /** Ends `writer`'s lease, so a client's next acquire needs no takeover. Never throws. */
  release(writer: ScheduleWriter): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  schedule(fn: () => void, ms: number): () => void;
}

export interface DeliveryTiming {
  readyTimeoutMs: number;
  /** KAI-240: end at once when a draft is in the box, so the caller can say so; absent, wait for it as for readiness. */
  stopAtDraft?: boolean;
  enterGapMs?: number;
  pollMs?: number;
  ackTimeoutMs?: number;
}

const reasonOf = (e: unknown): string => String((e as { error?: { message?: string } })?.error?.message ?? (e as Error)?.message ?? e);

/**
 * The delivery (lane 1 addendum decision 4, steps 1 to 6). Never throws. The turn is taken only once
 * the agent is ready: a delivery waiting for readiness must not hold back the approval keys that
 * would make it ready. After waiting for a turn, readiness is read again, since the delivery before
 * may have started a turn or the agent may have opened a dialog. A person's draft in the input box is
 * waited for in the same way, and checked in the turn, since Enter would submit it with the message.
 */
export async function deliverWith(port: DeliveryPort, writer: ScheduleWriter, text: string, timing: DeliveryTiming): Promise<DeliveryResult> {
  const pollMs = timing.pollMs ?? DELIVERY_POLL_MS;
  // 1. Readiness, polled until the deadline.
  const deadline = port.now() + timing.readyTimeoutMs;
  for (;;) {
    let blocked: "draft" | "dialog" | null = null;
    if (await port.ready().catch(() => false)) {
      const turn = await port.turn?.();
      try {
        if (turn?.waited !== true || (await port.ready().catch(() => false))) {
          const typedAt = port.typedAt?.() ?? null;
          blocked = (await port.blocked?.()) ?? null;
          const result = blocked !== null ? null : await writePrompt(port, writer, text, timing, typedAt);
          if (result?.outcome === "not_sent" && result.reason === DRAFT_REASON) blocked = "draft";
          else if (result !== null) return result;
        }
      } finally {
        turn?.end();
      }
    }
    if (port.now() >= deadline || (blocked === "draft" && timing.stopAtDraft === true)) return { outcome: "not_sent", reason: blocked === "draft" ? DRAFT_REASON : NOT_READY_REASON };
    await port.sleep(Math.max(1, Math.min(blocked !== null ? Math.max(pollMs, DRAFT_POLL_MS) : pollMs, deadline - port.now())));
  }
}

/** Steps 2 to 6 of one delivery, in its session's turn. Never throws. */
async function writePrompt(port: DeliveryPort, writer: ScheduleWriter, text: string, timing: DeliveryTiming, typedAt: number | null): Promise<DeliveryResult> {
  const ackTimeoutMs = timing.ackTimeoutMs ?? DELIVERY_ACK_TIMEOUT_MS;
  // 2. The target, before the lease is taken (a stale target never displaces a view).
  try {
    const before = await port.authorize();
    if (before !== null) return { outcome: "not_sent", reason: before };
  } catch (e) {
    return { outcome: "not_sent", reason: reasonOf(e) };
  }
  // 3. The lease: takeover, applied on the host and audited.
  let leaseGen: number;
  try {
    leaseGen = await port.acquire(writer);
  } catch (e) {
    port.release(writer);
    return { outcome: "not_sent", reason: `kairosd could not take the writer lease: ${reasonOf(e)}` };
  }
  let queued = false;
  const write = async (bytes: Buffer): Promise<void> => {
    let last = 0;
    for (let at = 0; at < bytes.length; at += DELIVERY_FRAME_BYTES) {
      last = writer.next();
      port.send(writer, leaseGen, last, bytes.subarray(at, at + DELIVERY_FRAME_BYTES));
      queued = true;
    }
    await writer.wait(last, ackTimeoutMs, port.schedule);
  };
  try {
    await port.starting?.();
    // 2 again, after the async lease: immediately before the first byte.
    const reason = await port.authorize();
    if (reason !== null) return { outcome: "not_sent", reason };
    // A key typed since the box was read. From here on the lease refuses the person's keys.
    if ((port.typedAt?.() ?? null) !== typedAt) return { outcome: "not_sent", reason: DRAFT_REASON };
    // 4. The paste, then Enter as a separate write.
    await write(Buffer.from(bracketedPaste(text), "utf8"));
    await port.sleep(timing.enterGapMs ?? DELIVERY_ENTER_GAP_MS);
    await write(Buffer.from("\r", "utf8"));
    return { outcome: "sent" };
  } catch (e) {
    // 6. After any frame may have left kairosd, the outcome is unknown and never retried.
    return queued ? { outcome: "unknown", reason: reasonOf(e) } : { outcome: "not_sent", reason: reasonOf(e) };
  } finally {
    // 5. Release, so the displaced view (or any client) acquires again without a takeover.
    port.release(writer);
  }
}

/**
 * KAI-159 (D4): raw keys, such as a provider's interrupt (Esc, Ctrl-C) or a lone Enter, typed into
 * a live session with no readiness wait and no paste wrapping. Same lease, ack, and release rules
 * as deliverWith. Several frames go one at a time, KEY_GAP_MS apart, so a TUI reads each as its own
 * key (ECX-030). `port.authorize` runs once the lease is held, right before the first one. They take
 * the session's turn too, so a key never lands between a prompt's paste and its Enter. Never throws.
 */
export async function sendKeysWith(port: DeliveryPort, writer: ScheduleWriter, keys: string | readonly string[], ackTimeoutMs = DELIVERY_ACK_TIMEOUT_MS): Promise<DeliveryResult> {
  const turn = await port.turn?.();
  try {
    return await writeKeys(port, writer, keys, ackTimeoutMs);
  } finally {
    turn?.end();
  }
}

async function writeKeys(port: DeliveryPort, writer: ScheduleWriter, keys: string | readonly string[], ackTimeoutMs: number): Promise<DeliveryResult> {
  let leaseGen: number;
  try {
    leaseGen = await port.acquire(writer);
  } catch (e) {
    port.release(writer);
    return { outcome: "not_sent", reason: `kairosd could not take the writer lease: ${reasonOf(e)}` };
  }
  let queued = false;
  try {
    const reason = await port.authorize();
    if (reason !== null) return { outcome: "not_sent", reason };
    for (const frame of typeof keys === "string" ? [keys] : keys) {
      if (queued) await port.sleep(KEY_GAP_MS);
      const seq = writer.next();
      port.send(writer, leaseGen, seq, Buffer.from(frame, "utf8"));
      queued = true;
      await writer.wait(seq, ackTimeoutMs, port.schedule);
    }
    return { outcome: "sent" };
  } catch (e) {
    return queued ? { outcome: "unknown", reason: reasonOf(e) } : { outcome: "not_sent", reason: reasonOf(e) };
  } finally {
    port.release(writer);
  }
}
