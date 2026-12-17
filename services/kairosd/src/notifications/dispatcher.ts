// KAI-118, M20 device delivery from kairosd: the email and iMessage channels. They live in the
// daemon, not the app, so the walk-away case works with the app closed (master plan M20: "the
// operator leaves during a long job and gets told, on the devices they chose").
//
// The dispatcher follows committed `attention.raised` events (P11 step 4; the event table is
// authoritative, so nothing here polls agent state). For each record and each channel its
// preferences enable, it claims the record (notification.claim: one receipt per record and
// channel, durable), and only a winning claim sends. A restart re-reads the last 10 minutes of
// raises, so a raise committed just before a crash still goes out, and the claims keep anything
// already sent from going out twice. The app's OS channel claims the same way (KSP
// notification.claim), so all three channels share one at-most-once rule.
import {
  FloodGate,
  channelsFor,
  emailMessage,
  floodText,
  imessageText,
  notifyContextFrom,
  type NotifyChannel,
  type NotifyContext,
  type NotifyRecord,
  type NotifySettings,
} from "@kairos/domain/notifications";
import { THIS_HOST } from "@kairos/domain/host";

/** The storage calls the dispatcher makes: reads on the reader worker, writes through `apply`. */
export interface DispatchStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
}

/** What one daemon channel delivers: a subject (email only) and the text. */
export interface OutboundMessage { subject: string; text: string }
export interface ChannelSender {
  send(settings: NotifySettings, message: OutboundMessage): Promise<void>;
}
export type DaemonChannel = Exclude<NotifyChannel, "os">;
export const DAEMON_CHANNELS: readonly DaemonChannel[] = ["email", "imessage"];

export interface DispatcherOptions {
  storage: DispatchStorage;
  /** Read again for every record, so a Settings change applies to the next raise with no restart. */
  settings: () => NotifySettings;
  /** KAI-154: a record the QChat orchestrator handles while it watches (qchat.orchestrator.quiet); it notifies itself when it needs the user. */
  held?: (record: NotifyRecord) => boolean;
  channels: Readonly<Record<DaemonChannel, ChannelSender>>;
  trace: (event: string, fields: object) => void;
  pollMs?: number;
  /** How far back a fresh start looks for raises that may not have gone out. */
  catchUpMs?: number;
  now?: () => number;
  /** Flood gate clock and timer, for tests. */
  schedule?: (run: () => void, ms: number) => () => void;
}

type EventPage = { floor: number; head: number; pending: number; events: { seq: number; type: string; occurred_at: number; payload_json: string }[] };
type Item = { record: NotifyRecord; settings: NotifySettings };

export const DISPATCH_POLL_MS = 1_000;
export const DISPATCH_CATCH_UP_MS = 10 * 60_000;
/** The furthest back, in events, a start looks for unsent raises. */
const CATCH_UP_EVENTS = 1_000;
const PAGE = 100;

export class NotificationDispatcher {
  readonly #o: DispatcherOptions;
  readonly #now: () => number;
  readonly #gates = new Map<DaemonChannel, FloodGate<Item>>();
  #cursor = 0;
  #since = 0;
  #timer: NodeJS.Timeout | null = null;
  #stopped = false;
  #idle: Promise<void> = Promise.resolve();
  readonly stats = { claimed: 0, sent: 0, failed: 0, skipped: 0 };

  constructor(options: DispatcherOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    for (const channel of DAEMON_CHANNELS) {
      this.#gates.set(channel, new FloodGate<Item>({
        now: this.#now,
        ...(options.schedule === undefined ? {} : { schedule: options.schedule }),
        deliver: (item) => this.#track(this.#deliver(channel, [item])),
        deliverMany: (items) => this.#track(this.#deliver(channel, items)),
      }));
    }
  }

  /** Starts following raises: from up to CATCH_UP_EVENTS back, keeping only the last catchUpMs. */
  async start(): Promise<void> {
    const bounds = await this.#o.storage.query<{ floor: number; head: number }>("events.bounds");
    this.#cursor = Math.max(bounds.floor - 1, bounds.head - CATCH_UP_EVENTS, 0);
    this.#since = this.#now() - (this.#o.catchUpMs ?? DISPATCH_CATCH_UP_MS);
    await this.poll();
    this.#arm();
  }

  /** Reads every raise committed since the last poll and dispatches it. Safe to call at any time. */
  async poll(): Promise<void> {
    const run = this.#idle.then(() => this.#drain());
    this.#idle = run.catch(() => undefined);
    return run;
  }

  /** Stops polling and sends what the flood gates hold. */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#idle;
    for (const gate of this.#gates.values()) gate.flush();
    await this.#inflight();
  }

  #arm(): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      this.poll().catch((error: unknown) => this.#o.trace("notify.poll_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }))
        .finally(() => this.#arm());
    }, this.#o.pollMs ?? DISPATCH_POLL_MS);
    this.#timer.unref?.();
  }

  async #drain(): Promise<void> {
    for (;;) {
      const page = await this.#o.storage.query<EventPage>("events.after", { after: this.#cursor, limit: PAGE, pendingLimit: 1, types: ["attention.raised"] });
      for (const event of page.events) {
        this.#cursor = event.seq;
        if (event.occurred_at < this.#since) continue;
        await this.#consider(JSON.parse(event.payload_json) as NotifyRecord);
      }
      if (page.events.length < PAGE) return;
    }
  }

  async #consider(record: NotifyRecord): Promise<void> {
    let settings: NotifySettings;
    try { settings = this.#o.settings(); } catch { return; } // An unreadable settings file sends nothing.
    try { if (this.#o.held?.(record) === true) { this.stats.skipped += 1; return; } } catch { /* Unreadable: deliver as usual. */ }
    for (const channel of channelsFor(record, settings)) {
      if (channel === "os") continue; // The app's channel; it claims for itself.
      const claim = await this.#o.storage.apply("notification.claim", { attention_id: record.attention_id, channel });
      if ((claim.result as { claimed?: boolean }).claimed !== true) { this.stats.skipped += 1; continue; }
      this.stats.claimed += 1;
      this.#gates.get(channel)!.offer({ record, settings });
    }
  }

  readonly #pending = new Set<Promise<void>>();
  #track(work: Promise<void>): void {
    this.#pending.add(work);
    void work.finally(() => this.#pending.delete(work));
  }
  async #inflight(): Promise<void> { await Promise.allSettled([...this.#pending]); }

  async #deliver(channel: DaemonChannel, items: Item[]): Promise<void> {
    const settings = items.at(-1)!.settings;
    let message: OutboundMessage;
    if (items.length === 1) {
      const { record } = items[0]!;
      const context = await this.#context(record);
      message = channel === "email" ? emailMessage(record, context) : { subject: "", text: imessageText(record, context) };
    } else {
      const { title, body } = floodText(items.map((i) => i.record));
      message = { subject: title, text: channel === "email" ? `${body}\n\nOpen Kairos on your ${THIS_HOST} to answer or review them.` : `${title}\n${body}` };
    }
    let outcome: "sent" | "failed" = "sent";
    let detail: string | null = null;
    try {
      await this.#o.channels[channel].send(settings, message);
      this.stats.sent += 1;
    } catch (error) {
      outcome = "failed";
      // Senders raise errors without credentials in them (smtp.ts, imessage.ts).
      detail = String((error as Error)?.message ?? error).slice(0, 300);
      this.stats.failed += 1;
      this.#o.trace("notify.send_failed", { channel, message: detail });
    }
    for (const { record } of items) {
      try {
        await this.#o.storage.apply("notification.report", { attention_id: record.attention_id, channel, outcome, detail });
      } catch (error) {
        this.#o.trace("notify.report_failed", { channel, message: String((error as Error)?.message ?? error).slice(0, 300) });
      }
    }
  }

  /** The task title, agent name, and (for a completion) its claimed outcome and evidence. */
  async #context(record: NotifyRecord): Promise<NotifyContext> {
    try {
      const task = record.task_id === null ? null
        : await this.#o.storage.query<{ title: string; agents: { agent_id: string; title: string | null; provider: string; cli?: string | null }[] } | null>("task.get", { task_id: record.task_id });
      const completionId = (record as { completion_id?: unknown }).completion_id;
      const completion = record.kind === "completed" && typeof completionId === "string"
        ? await this.#o.storage.query<{ claimed_outcome: string; validation_artifacts: { path?: unknown }[] } | null>("completion.get", { completion_id: completionId })
        : null;
      return notifyContextFrom(task, record.agent_id, completion);
    } catch {
      return {}; // The text falls back to "Agent"; a missing title never blocks a notification.
    }
  }
}
