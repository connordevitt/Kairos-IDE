// KAI-118, M20 device delivery (master plan F2, P11 step 4; outline 3.10). Pure and browser-safe:
// the desktop renderer, the phone, and kairosd all import it, so every channel classifies a record
// and words its text the same way.
//
//   Event classes  M20's per-event-class preferences: completed, blocked (waiting on approval, a
//                  question, blocked, failed), idle (a turn ended; KAI-105 split it from question so
//                  the user can mute per-turn notices), requested (attention.set raises and
//                  Kairos's own supervision faults), orchestrator (KAI-154: the QChat
//                  orchestrator needs the user; no attention record maps to it), and notice
//                  (KAI-156: `kairos notify`, a message an agent or script sends the user).
//   Channels       os (native notification from the Tauri app), email (SMTP), imessage (macOS
//                  Messages). Defaults: os on for every class but requested; email and iMessage off.
//                  Email and iMessage stay off until an address is configured ("nothing leaves the
//                  machine until configured").
//   Text           M20 section 7 rules through format-status: the KAI-105 state words, the record's
//                  source, rule 4's claimed outcome beside its evidence, and every separator from
//                  joinDisplayParts (M20-C14).
//   Floods         FloodGate delivers a short burst at once and folds the rest of a window into one
//                  summary, so a flood never becomes a wall of banners ("floods coalesce").
import { attentionWord, formatCompletion, isProviderErrorChannel, joinDisplayParts, type CompletionDetail } from "./format-status.js";
import { THIS_HOST } from "./host.js";

export const NOTIFY_CLASSES = ["completed", "blocked", "idle", "requested", "orchestrator", "notice"] as const;
export type NotifyClass = (typeof NOTIFY_CLASSES)[number];
/** The classes an attention record falls under (notifyClassOf); the orchestrator's escalations are not records. */
export const RECORD_NOTIFY_CLASSES: readonly NotifyClass[] = ["completed", "blocked", "idle", "requested", "notice"];
export const NOTIFY_CHANNELS = ["os", "email", "imessage"] as const;
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number];
export const isNotifyChannel = (value: unknown): value is NotifyChannel => (NOTIFY_CHANNELS as readonly unknown[]).includes(value);

export const NOTIFY_CLASS_LABELS: Readonly<Record<NotifyClass, string>> = {
  completed: "Completed with evidence",
  blocked: "Blocked or waiting on you",
  idle: "Ready for review: a turn ended",
  requested: "Attention requested and Kairos faults",
  orchestrator: "Orchestrator needs you",
  notice: "Notices sent with kairos notify",
};
export const NOTIFY_CLASS_HELP: Readonly<Record<NotifyClass, string>> = {
  completed: "An agent reported completion and its evidence checked out.",
  blocked: "Needs approval, asked a question, is blocked, or failed.",
  idle: "A turn ended; the agent's output waits for your review or your next prompt.",
  requested: "An agent asked for attention, or Kairos lost track of a runtime.",
  orchestrator: "The QChat orchestrator watching your agents needs a decision, an answer, or help it cannot give.",
  notice: "An agent or a script sent you a message with kairos notify, often with a report attached.",
};
export const NOTIFY_CHANNEL_LABELS: Readonly<Record<NotifyChannel, string>> = { os: `This ${THIS_HOST}`, email: "Email", imessage: "iMessage" };

/** The fields of an AttentionRecord (M20 section 3.5) that device delivery reads. */
export interface NotifyRecord {
  attention_id: string;
  scope: "agent" | "host";
  agent_id: string | null;
  task_id: string | null;
  kind: string;
  reason: string | null;
  summary: string;
  source: string;
  raised_at: string;
  /** KAI-127: the observation channel; a provider error event's record reads "error". */
  channel?: string;
  /** KAI-156: a `kairos notify` record's title, body, and attached file. */
  notice?: { title: string; body: string; file: { name: string; path: string } | null } | null;
}

/** KAI-156: a `kairos notify` record (kind requested, reason notify). Mirrors attention/record.ts isNoticeRecord, which this browser-safe module cannot import. */
export const isNotice = (record: { kind?: unknown; reason?: unknown }): boolean => record.kind === "requested" && record.reason === "notify";

/** Which preference row an attention record falls under. */
export function notifyClassOf(record: Pick<NotifyRecord, "kind" | "reason">): NotifyClass {
  switch (record.kind) {
    case "completed": return "completed";
    case "waiting_approval":
    case "blocked":
    case "failed": return "blocked";
    case "waiting_input": return record.reason === "question" ? "blocked" : "idle";
    case "requested": return record.reason === "notify" ? "notice" : "requested";
    default: return "requested"; // runtime_fault
  }
}

// --- Preferences ---------------------------------------------------------------------------------
// Flat keys in kairosd's settings.json beside the core-agent keys (settings.get / settings.update),
// so the daemon's channels and the app's channel read one source.

export type NotifyToggleKey = `notify.${NotifyClass}.${NotifyChannel}`;
export const notifyKey = (cls: NotifyClass, channel: NotifyChannel): NotifyToggleKey => `notify.${cls}.${channel}`;
export const EMAIL_SECURITY = ["tls", "starttls"] as const;
export type EmailSecurity = (typeof EMAIL_SECURITY)[number];

export const NOTICE_AUTO_CLEAR_DEFAULT_MINUTES = 3 * 24 * 60;
export const NOTICE_AUTO_CLEAR_MAX_MINUTES = 30 * 24 * 60;
export const NOTICE_AUTO_CLEAR_CHOICES: readonly number[] = [60, 360, 1440, 4320, 10080, 20160, 43200];

export function noticeAutoClearLabel(minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  }
  return `${minutes} min`;
}

export type NotifySettings = Record<NotifyToggleKey, boolean> & {
  /** The master switch: off sends nothing on any channel. In-app attention never turns off. */
  "notify.enabled": boolean;
  /** KAI-231: auto-clear task notices (`kairos notify`) after a delay (default on). */
  "notify.auto_clear.enabled": boolean;
  /** KAI-231: default delay in minutes before a task notice auto-clears (default 4320 = 3 days). */
  "notify.auto_clear.minutes": number;
  /** KAI-231: wait until the user views the notice / clicks the task before counting down (default on). */
  "notify.auto_clear.require_viewed": boolean;
  /** Email recipient; null means email is not configured. */
  "notify.email.to": string | null;
  /** Sender address; null uses the recipient. */
  "notify.email.from": string | null;
  "notify.email.host": string | null;
  /** Null means 465 for tls and 587 for starttls. */
  "notify.email.port": number | null;
  "notify.email.security": EmailSecurity;
  /** SMTP login. Its password lives in the macOS Keychain (service KEYCHAIN_SMTP_SERVICE), never in settings.json. */
  "notify.email.user": string | null;
  /** An iMessage handle (phone number or Apple ID email); null means iMessage is not configured. */
  "notify.imessage.to": string | null;
};
export type NotifySettingKey = keyof NotifySettings;

/** The macOS Keychain service that holds the SMTP password, under account `notify.email.user`. */
export const KEYCHAIN_SMTP_SERVICE = "Kairos SMTP";

const TOGGLE_DEFAULTS = Object.fromEntries(NOTIFY_CLASSES.flatMap((cls) => NOTIFY_CHANNELS.map((channel) =>
  [notifyKey(cls, channel), channel === "os" && cls !== "requested"]))) as Record<NotifyToggleKey, boolean>;

export const NOTIFY_DEFAULTS: Readonly<NotifySettings> = Object.freeze({
  "notify.enabled": true,
  "notify.auto_clear.enabled": true,
  "notify.auto_clear.minutes": NOTICE_AUTO_CLEAR_DEFAULT_MINUTES,
  "notify.auto_clear.require_viewed": true,
  ...TOGGLE_DEFAULTS,
  "notify.email.to": null,
  "notify.email.from": null,
  "notify.email.host": null,
  "notify.email.port": null,
  "notify.email.security": "tls",
  "notify.email.user": null,
  "notify.imessage.to": null,
});
export const NOTIFY_SETTING_KEYS = Object.keys(NOTIFY_DEFAULTS) as NotifySettingKey[];

const EMAIL = /^[^\s@<>()",;:\\]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const PHONE = /^\+?[0-9][0-9 ()-]{5,30}$/;
const LOGIN = /^[^\s\0]{1,254}$/;

/** Why a notification setting refuses a value, or null when the key takes it. Unknown keys return undefined. */
export function notifySettingProblem(key: string, value: unknown): string | null | undefined {
  if (!(NOTIFY_SETTING_KEYS as string[]).includes(key)) return undefined;
  const k = key as NotifySettingKey;
  if (typeof NOTIFY_DEFAULTS[k] === "boolean") return typeof value === "boolean" ? null : `${key} must be true or false`;
  if (k === "notify.auto_clear.minutes") {
    return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= NOTICE_AUTO_CLEAR_MAX_MINUTES
      ? null
      : `${key} must be whole minutes from 1 to ${NOTICE_AUTO_CLEAR_MAX_MINUTES}`;
  }
  if (k === "notify.email.security") return (EMAIL_SECURITY as readonly unknown[]).includes(value) ? null : `${key} must be one of ${EMAIL_SECURITY.join(", ")}`;
  if (value === null) return null;
  switch (k) {
    case "notify.email.to":
    case "notify.email.from":
      return typeof value === "string" && value.length <= 254 && EMAIL.test(value) ? null : `${key} must be an email address or null`;
    case "notify.email.host":
      return typeof value === "string" && value.length <= 253 && HOST.test(value) ? null : `${key} must be a host name or null`;
    case "notify.email.port":
      return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 65_535 ? null : `${key} must be a port from 1 to 65535 or null`;
    case "notify.email.user":
      return typeof value === "string" && LOGIN.test(value) ? null : `${key} must be a login without spaces or null`;
    case "notify.imessage.to":
      return typeof value === "string" && value.length <= 254 && (EMAIL.test(value) || PHONE.test(value)) ? null : `${key} must be a phone number, an Apple ID email, or null`;
    default:
      return `${key} is not a notification setting`;
  }
}

/** Every notification setting, defaults filled in, from a raw settings object; invalid values read as defaults. */
export function readNotifySettings(raw: Record<string, unknown> | null | undefined): NotifySettings {
  const out: Record<string, unknown> = { ...NOTIFY_DEFAULTS };
  for (const key of NOTIFY_SETTING_KEYS) {
    if (raw != null && Object.hasOwn(raw, key) && notifySettingProblem(key, raw[key]) === null) out[key] = raw[key];
  }
  return out as NotifySettings;
}

/** Whether a channel can deliver at all. The OS channel needs nothing; email needs a server and a recipient. */
export function channelConfigured(settings: NotifySettings, channel: NotifyChannel): boolean {
  switch (channel) {
    case "os": return true;
    case "email": return settings["notify.email.to"] !== null && settings["notify.email.host"] !== null;
    case "imessage": return settings["notify.imessage.to"] !== null;
  }
}

/** The channels a record fires on: master switch, class toggle, and configuration all agree. */
export function channelsFor(record: Pick<NotifyRecord, "kind" | "reason">, settings: NotifySettings): NotifyChannel[] {
  return channelsForClass(notifyClassOf(record), settings);
}

/** The channels one event class fires on (KAI-154: the orchestrator's escalations have a class but no record). */
export function channelsForClass(cls: NotifyClass, settings: NotifySettings): NotifyChannel[] {
  if (!settings["notify.enabled"]) return [];
  return NOTIFY_CHANNELS.filter((channel) => settings[notifyKey(cls, channel)] && channelConfigured(settings, channel));
}

// --- Text ----------------------------------------------------------------------------------------

/** What a surface knows about a record's task and agent when it words a notification. */
export interface NotifyContext {
  task_title?: string | null;
  /** The agent's label (agentLabel in queue/agent-labels or the provider name). */
  agent_label?: string | null;
  /** For a completed record: the completion.get detail, shown as rule 4 says. */
  completion?: CompletionDetail | null;
}

export interface NotifyText { title: string; body: string }

const CLI_NAMES: Readonly<Record<string, string>> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor", shell: "Shell", generic: "Command" };
type ContextTask = { title: string; agents?: readonly { agent_id: string; title?: string | null; provider: string; cli?: string | null }[] } | null;
type ContextCompletion = { claimed_outcome: string; validation_artifacts: readonly { path?: unknown }[] } | null;

/**
 * A NotifyContext from task.get and completion.get answers: the task title, the agent's title or
 * else its CLI name, and a completion's claimed outcome with its resolved evidence paths.
 */
export function notifyContextFrom(task: ContextTask, agentId: string | null, completion: ContextCompletion = null): NotifyContext {
  const agent = task?.agents?.find((a) => a.agent_id === agentId) ?? null;
  const own = agent?.title?.trim() ?? "";
  const cli = agent === null ? "" : agent.cli ?? agent.provider;
  // A lone agent's title often repeats the task's; the CLI name then says more.
  const name = agent === null ? null : own !== "" && own !== task?.title ? own : CLI_NAMES[cli.toLowerCase()] ?? cli;
  return {
    task_title: task?.title ?? null,
    agent_label: name,
    completion: completion === null ? null : {
      claimed_outcome: completion.claimed_outcome,
      validation_artifacts: completion.validation_artifacts.filter((a): a is { path: string } => typeof a.path === "string"),
    },
  };
}

/** The record's own summary, unless it only repeats what the state word already says (Kairos-authored). */
const KAIROS_SUMMARIES = new Set(["Idle, ready for the next prompt", "Asked a question", "Waiting for input", "Waiting for approval", "Blocked", "Completed with evidence", "Failed", "Attention requested"]);
/**
 * What the agent said in a record, or null when the summary is Kairos's own words for the state
 * (KAI-127: surfaces show the state word instead, so a green "ready for review" record never also
 * reads "Idle, ready for the next prompt").
 */
export function agentSummary(record: { summary?: unknown }): string | null {
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  if (summary === "" || KAIROS_SUMMARIES.has(summary) || summary.startsWith("Runtime fault: ")) return null;
  return summary;
}

/**
 * KAI-127: a notified record's state word. A notice goes out when a record is raised, so a finished
 * turn is unread: "ready for review", as the pane it opens says; a provider error event reads "error".
 */
function noticeWord(record: Pick<NotifyRecord, "kind" | "reason" | "channel">): string {
  if (record.kind === "blocked" && isProviderErrorChannel(record.channel)) return "error";
  return attentionWord(record.kind, record.reason, true);
}

/**
 * Title: the task and agent it is about. Body: the state word, what the agent said (or, for a
 * verified completion, its claimed outcome beside its evidence), and the source. Host-scoped
 * records have no task, so they are titled Kairos.
 */
export function notificationText(record: NotifyRecord, context: NotifyContext = {}): NotifyText {
  const notice = noticeText(record, context);
  if (notice !== null) return notice;
  const title = joinDisplayParts([context.task_title ?? (record.scope === "host" ? "Kairos" : "Agent"), ...(context.agent_label ? [context.agent_label] : [])]);
  const said = record.kind === "completed" && context.completion != null ? formatCompletion(context.completion) : agentSummary(record);
  const body = joinDisplayParts([noticeWord(record), ...(said === null ? [] : [said]), record.source]);
  return { title, body };
}

/**
 * KAI-156: a `kairos notify` record reads as its sender wrote it: the notice title, then its body
 * (or, with no body, the attached file's name, else where it came from). Null for any other record.
 */
export function noticeText(record: NotifyRecord, context: NotifyContext = {}): NotifyText | null {
  const notice = record.notice;
  if (!isNotice(record) || notice == null) return null;
  const from = joinDisplayParts([context.task_title ?? "Kairos", ...(context.agent_label ? [context.agent_label] : [])]);
  const body = notice.body.trim() !== "" ? notice.body.trim() : notice.file !== null ? `Attached: ${notice.file.name}` : from;
  return { title: notice.title, body };
}

/** The one notification a coalesced flood becomes: how many, and of which classes. */
export function floodText(records: readonly NotifyRecord[]): NotifyText {
  const counts = new Map<string, number>();
  for (const record of records) {
    const word = noticeWord(record);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const parts = [...counts].map(([word, n]) => `${n} ${word}`);
  return { title: joinDisplayParts(["Kairos", `${records.length} agents need you`]), body: joinDisplayParts(parts) };
}

/** Email: the notification text as the subject, then the details a phone reader needs. */
export function emailMessage(record: NotifyRecord, context: NotifyContext = {}): { subject: string; text: string } {
  const notice = noticeText(record, context);
  if (notice !== null) {
    const file = record.notice?.file ?? null;
    const lines = [
      ...(record.notice!.body.trim() === "" ? [] : [record.notice!.body.trim(), ""]),
      ...(context.task_title ? [`Task: ${context.task_title}`] : []),
      ...(context.agent_label ? [`From: ${context.agent_label}`] : []),
      ...(file !== null ? [`Attached: ${file.name} (open it from the notice in Kairos)`] : []),
      `Sent: ${record.raised_at}`,
    ];
    return { subject: notice.title, text: lines.join("\n") };
  }
  const { title, body } = notificationText(record, context);
  const lines = [
    body,
    "",
    ...(context.task_title ? [`Task: ${context.task_title}`] : []),
    ...(context.agent_label ? [`Agent: ${context.agent_label}`] : []),
    `Raised: ${record.raised_at}`,
    "",
    `Open Kairos on your ${THIS_HOST} to answer or review it.`,
  ];
  return { subject: joinDisplayParts([title, noticeWord(record)]), text: lines.join("\n") };
}

/** iMessage: one short message, title then body. */
export function imessageText(record: NotifyRecord, context: NotifyContext = {}): string {
  const { title, body } = notificationText(record, context);
  return `${title}\n${body}`;
}

// --- Floods ----------------------------------------------------------------------------------------

export interface FloodGateOptions<T> {
  /** Deliveries allowed at once in one window. */
  burst?: number;
  windowMs?: number;
  now?: () => number;
  /** Schedules the end-of-window flush; returns a cancel function. */
  schedule?: (run: () => void, ms: number) => () => void;
  deliver: (item: T) => void;
  /** Delivers everything held back in one window as a single notification. */
  deliverMany: (items: T[]) => void;
}

/** M20 "floods coalesce", [Proposed]: at most 3 separate notifications per 10 s window per channel. */
export const FLOOD_BURST = 3;
export const FLOOD_WINDOW_MS = 10_000;

/**
 * Delivers the first `burst` items of a window as they come and folds the rest into one
 * deliverMany at the window's end. Every item is delivered exactly once, alone or in the fold.
 */
export class FloodGate<T> {
  readonly #burst: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  readonly #schedule: (run: () => void, ms: number) => () => void;
  readonly #deliver: (item: T) => void;
  readonly #deliverMany: (items: T[]) => void;
  #sent: number[] = [];
  #held: T[] = [];
  #cancel: (() => void) | null = null;

  constructor(options: FloodGateOptions<T>) {
    this.#burst = options.burst ?? FLOOD_BURST;
    this.#windowMs = options.windowMs ?? FLOOD_WINDOW_MS;
    this.#now = options.now ?? Date.now;
    this.#schedule = options.schedule ?? ((run, ms) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); });
    this.#deliver = options.deliver;
    this.#deliverMany = options.deliverMany;
  }

  offer(item: T): "sent" | "held" {
    const now = this.#now();
    this.#sent = this.#sent.filter((at) => now - at < this.#windowMs);
    if (this.#held.length === 0 && this.#sent.length < this.#burst) {
      this.#sent.push(now);
      this.#deliver(item);
      return "sent";
    }
    this.#held.push(item);
    if (this.#cancel === null) {
      const oldest = this.#sent[0] ?? now;
      this.#cancel = this.#schedule(() => this.flush(), Math.max(0, oldest + this.#windowMs - now));
    }
    return "held";
  }

  /** Delivers what is held now (window end, or shutdown). */
  flush(): void {
    this.#cancel?.();
    this.#cancel = null;
    const held = this.#held;
    this.#held = [];
    if (held.length === 0) return;
    this.#sent.push(this.#now());
    if (held.length === 1) this.#deliver(held[0]!);
    else this.#deliverMany(held);
  }

  get pending(): number { return this.#held.length; }
}
