// QChat (KAI-130 QChat port; the maintainer, 2026-12-05): Focus Queue's QueueChatTabs and task chat
// state for the desktop. kairosd owns the conversations (services/kairosd/src/qchat); a feed per
// conversation target reads `qchat.get` and then long-polls it with the last revision while a
// QChat panel is mounted, so the window sends nothing while QChat is hidden (M16-C4). The central
// target follows kairosd's active tab; a task target is that task's orchestrator chat. Every
// command answers a QChatState, which the feed adopts at once.
//
// KAI-154: two modes. The orchestrator tab (always first) and every task chat run the Orchestrator;
// the other tabs are the App assistant. A state carries each mode's model, the Orchestrator's
// switches and open escalations (Needs-you cards), and a running turn's live output.
//
// KAI-227: one Orchestrator per project. The central target names the project this window shows, so
// each project has its own feed and the orchestrator tab shows that project's chat; without a
// project (All) it is the All Orchestrator. What a panel says it shows comes from the conversation
// kairosd answered with, never from the project asked for (an older kairosd still has one chat).
import {
  QCHAT_ORCHESTRATOR_COLOR_DEFAULT, QCHAT_ORCHESTRATOR_TAB_ID, QCHAT_PROVIDER_LABELS, qchatModelDefaults,
  type QChatEscalationReason, type QChatLiveKind, type QChatMode, type QChatProvider, type QChatSender,
} from "@kairos/domain/qchat";
import { errorCode } from "../api/analytics.js";
import { uuidv7 } from "../uuid.js";
import { remoteHost } from "@kairos/domain/host";

/** Under the bridge's 10 s request timeout, and kairosd's 8000 ms cap. */
export const QCHAT_WAIT_MS = 8_000;
/** The pause before a failed read is tried again, and after an answer that did not wait. */
export const QCHAT_RETRY_MS = 3_000;
/** An unchanged answer faster than this did not wait, so the next read pauses first. */
const MIN_WAITED_MS = 1_000;

export type QChatNeedsYou = { task_key: string | null; agent_id: string | null; reason: QChatEscalationReason; text: string };
export type QChatMessageView = { message_id: string; role: "user" | "agent" | "watch"; text: string; at: string; failed?: boolean; needs_you?: QChatNeedsYou[]; from?: QChatSender };
/** KAI-227: one project's Orchestrator in the All Orchestrator's strip. */
export type QChatProjectRow = { project_id: string; responding: boolean; escalation_count: number; last_activity_at: string | null };
export type QChatTabView = { tab_id: string; title: string; title_is_automatic: boolean; mode: QChatMode; responding: boolean; has_user_message: boolean; last_activity_at: string | null };
export type QChatAnalyzing = { task_key: string; agent_id: string; label: string; reason: string };
export type QChatLiveView = { headline: string | null; lines: { kind: QChatLiveKind; text: string }[] };
export type QChatConversationView = {
  conversation: string; mode: QChatMode; responding: boolean; turn_provider: QChatProvider | null; turn_started_at: string | null;
  turn_kind: "user" | "watch" | null; analyzing: QChatAnalyzing[]; live: QChatLiveView | null;
  total: number; first_index: number; messages: QChatMessageView[];
};
export type QChatModeModel = { provider: QChatProvider; model: string | null; effort: string | null };
export type QChatEscalationView = QChatNeedsYou & { escalation_id: string; at: string; attention_id: string | null; source: "orchestrator" | "kairos" };
/** KAI-165: the agent or session ids and task keys the Orchestrator's running turns name, raw. */
export type QChatLooking = { ids: string[]; keys: string[] };
export type QChatOrchestratorView = {
  watch: boolean; quiet: boolean; color: string; escalations: QChatEscalationView[]; escalation_count: number;
  watching: number | null; pending: number; paused: string | null; last_watch_at: string | null;
  /** KAI-165: what its running turns look at; null while none runs (or from a kairosd before KAI-165). */
  looking: QChatLooking | null;
  /** KAI-227: the project Orchestrators with a chat or an open item; empty from an older kairosd. */
  projects: QChatProjectRow[];
};
export type QChatState = {
  revision: number;
  /** The shown conversation's mode; provider, model, and effort are that mode's. */
  mode: QChatMode;
  provider: QChatProvider; model: string | null; effort: string | null; auto_clear_minutes: number | null;
  modes: Record<QChatMode, QChatModeModel>;
  tabs: QChatTabView[]; active_tab_id: string;
  /** Null from a kairosd before KAI-154. */
  orchestrator: QChatOrchestratorView | null;
  conversation: QChatConversationView;
};

/** The Settings keys a mode's provider, model, and effort live in. */
export const qchatSettingKeys = (mode: QChatMode) => {
  const prefix = mode === "orchestrator" ? "qchat.orchestrator" : "qchat";
  return { provider: `${prefix}.provider`, model: `${prefix}.model`, effort: `${prefix}.effort` } as const;
};

/** The central chat (kairosd's active tab, for the project this window shows), or one task's orchestrator chat by its key. */
export type QChatTarget = { kind: "central"; projectId?: string | null } | { kind: "task"; key: string };
export const targetId = (target: QChatTarget): string => (target.kind === "central" ? `central:${target.projectId ?? ""}` : `task:${target.key.toUpperCase()}`);
/** KAI-227: the project whose Orchestrator a conversation is, or null (the All Orchestrator, a tab, a task). */
export const conversationProject = (conversation: string | null | undefined): string | null => (conversation?.startsWith("project:") === true ? conversation.slice("project:".length) : null);

export type QChatAction = "send" | "stop" | "clear" | "tab" | "settings" | "earlier";
export type QChatView = {
  state: QChatState | null;
  /** The shown transcript: the latest window plus any earlier pages loaded with Show earlier. */
  messages: QChatMessageView[];
  /** The index of messages[0] among the conversation's kept messages; above 0, Show earlier can load more. */
  firstIndex: number;
  /** Show earlier loaded a page, so new windows merge onto the loaded messages. */
  paged: boolean;
  /** Why no live state shows: kairosd lacks QChat, or it is not reachable. */
  note: string | null;
  /** True when retrying cannot help until Kairos updates. */
  unavailable: boolean;
  /** A command waiting for kairosd's answer. */
  pending: QChatAction | null;
  /** The last command's failure, shown above the composer until dismissed. */
  error: string | null;
};

export const INITIAL_QCHAT: QChatView = { state: null, messages: [], firstIndex: 0, paged: false, note: null, unavailable: false, pending: null, error: null };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const whole = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);
const provider = (value: unknown): QChatProvider | null => (value === "claude" || value === "codex" || value === "copilot" ? value : null);
const mode = (value: unknown): QChatMode | null => (value === "orchestrator" || value === "assistant" ? value : null);
const REASONS = new Set(["question", "decision", "failure", "design", "approval", "other"]);
const LIVE_KINDS = new Set(["command", "output", "tool", "text", "thinking", "error"]);

function parseNeedsYou(value: unknown): QChatNeedsYou | null {
  if (!isObject(value)) return null;
  const text = str(value["text"]);
  if (text === null) return null;
  const reason = typeof value["reason"] === "string" && REASONS.has(value["reason"]) ? value["reason"] as QChatEscalationReason : "other";
  return { task_key: str(value["task_key"]), agent_id: str(value["agent_id"]), reason, text };
}

function parseEscalation(value: unknown): QChatEscalationView | null {
  const line = parseNeedsYou(value);
  if (line === null || !isObject(value)) return null;
  const id = str(value["escalation_id"]);
  if (id === null) return null;
  return { ...line, escalation_id: id, at: str(value["at"]) ?? "", attention_id: str(value["attention_id"]), source: value["source"] === "kairos" ? "kairos" : "orchestrator" };
}

function parseMessage(value: unknown): QChatMessageView | null {
  if (!isObject(value)) return null;
  const id = str(value["message_id"]);
  const role = value["role"] === "user" || value["role"] === "agent" || value["role"] === "watch" ? value["role"] : null;
  const text = str(value["text"]);
  const at = str(value["at"]);
  if (id === null || role === null || text === null || at === null) return null;
  const needs = Array.isArray(value["needs_you"]) ? value["needs_you"].map(parseNeedsYou).filter((n): n is QChatNeedsYou => n !== null) : [];
  const sender = isObject(value["from"]) ? str(value["from"]["name"]) : null;
  return {
    message_id: id, role, text, at, ...(value["failed"] === true ? { failed: true } : {}), ...(needs.length > 0 ? { needs_you: needs } : {}),
    ...(sender === null ? {} : { from: { project_id: str((value["from"] as Record<string, unknown>)["project_id"]), name: sender } }),
  };
}

function parseTab(value: unknown): QChatTabView | null {
  if (!isObject(value)) return null;
  const id = str(value["tab_id"]);
  const title = str(value["title"]);
  if (id === null || title === null) return null;
  return {
    tab_id: id, title, title_is_automatic: value["title_is_automatic"] === true,
    mode: mode(value["mode"]) ?? (id === QCHAT_ORCHESTRATOR_TAB_ID ? "orchestrator" : "assistant"), responding: value["responding"] === true,
    has_user_message: value["has_user_message"] === true, last_activity_at: str(value["last_activity_at"]),
  };
}

function parseModeModel(value: unknown, fallback: QChatModeModel): QChatModeModel {
  if (!isObject(value)) return fallback;
  const p = provider(value["provider"]);
  return p === null ? fallback : { provider: p, model: str(value["model"]), effort: str(value["effort"]) };
}

function parseLooking(value: unknown): QChatLooking | null {
  if (!isObject(value)) return null;
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((v): v is string => typeof v === "string" && v !== "") : []);
  const ids = strings(value["ids"]).map((id) => id.toLowerCase());
  const keys = strings(value["keys"]).map((key) => key.toUpperCase());
  return ids.length === 0 && keys.length === 0 ? null : { ids, keys };
}

function parseOrchestrator(value: unknown): QChatOrchestratorView | null {
  if (!isObject(value)) return null;
  const color = str(value["color"]);
  return {
    watch: value["watch"] === true, quiet: value["quiet"] !== false,
    color: color !== null && /^#[0-9a-fA-F]{6}$/.test(color) ? color : QCHAT_ORCHESTRATOR_COLOR_DEFAULT,
    escalations: Array.isArray(value["escalations"]) ? value["escalations"].map(parseEscalation).filter((e): e is QChatEscalationView => e !== null) : [],
    escalation_count: whole(value["escalation_count"]) ?? 0,
    watching: whole(value["watching"]), pending: whole(value["pending"]) ?? 0, paused: str(value["paused"]), last_watch_at: str(value["last_watch_at"]),
    looking: parseLooking(value["looking"]),
    projects: Array.isArray(value["projects"]) ? value["projects"].map(parseProjectRow).filter((p): p is QChatProjectRow => p !== null) : [],
  };
}

function parseProjectRow(value: unknown): QChatProjectRow | null {
  if (!isObject(value)) return null;
  const id = str(value["project_id"]);
  return id === null ? null : { project_id: id, responding: value["responding"] === true, escalation_count: whole(value["escalation_count"]) ?? 0, last_activity_at: str(value["last_activity_at"]) };
}

function parseLive(value: unknown): QChatLiveView | null {
  if (!isObject(value) || !Array.isArray(value["lines"])) return null;
  const lines = value["lines"].filter((l): l is { kind: QChatLiveKind; text: string } => isObject(l) && typeof l["text"] === "string" && typeof l["kind"] === "string" && LIVE_KINDS.has(l["kind"]))
    .map((l) => ({ kind: l.kind, text: l.text }));
  return { headline: str(value["headline"]), lines };
}

function parseAnalyzing(value: unknown): QChatAnalyzing[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((a) => ({ task_key: str(a["task_key"]) ?? "", agent_id: str(a["agent_id"]) ?? "", label: str(a["label"]) ?? "agent", reason: str(a["reason"]) ?? "" }))
    .filter((a) => a.task_key !== "");
}

/** A QChatState body, or null when a required field is missing. Unreadable messages and tabs drop. */
export function parseQChatState(body: unknown): QChatState | null {
  if (!isObject(body) || !isObject(body["conversation"])) return null;
  const c = body["conversation"];
  const revision = whole(body["revision"]);
  const chosen = provider(body["provider"]);
  const active = str(body["active_tab_id"]);
  const key = str(c["conversation"]);
  if (revision === null || chosen === null || active === null || key === null || !Array.isArray(body["tabs"]) || !Array.isArray(c["messages"])) return null;
  const tabs = body["tabs"].map(parseTab).filter((t): t is QChatTabView => t !== null);
  if (tabs.length === 0) return null;
  const messages = c["messages"].map(parseMessage).filter((m): m is QChatMessageView => m !== null);
  const minutes = whole(body["auto_clear_minutes"]);
  const shownMode = mode(body["mode"]) ?? mode(c["mode"]) ?? (key.startsWith("task:") || key.startsWith("project:") || key === `tab:${QCHAT_ORCHESTRATOR_TAB_ID}` ? "orchestrator" : "assistant");
  const shown: QChatModeModel = { provider: chosen, model: str(body["model"]), effort: str(body["effort"]) };
  const modes = isObject(body["modes"]) ? body["modes"] : {};
  const fallback = (m: QChatMode): QChatModeModel => (m === shownMode ? shown : { provider: "claude", ...qchatModelDefaults(m, "claude") });
  const turnKind = c["turn_kind"] === "watch" ? "watch" : c["turn_kind"] === "user" ? "user" : null;
  return {
    revision, mode: shownMode, provider: chosen, model: shown.model, effort: shown.effort, auto_clear_minutes: minutes === 0 ? null : minutes,
    modes: { orchestrator: parseModeModel(modes["orchestrator"], fallback("orchestrator")), assistant: parseModeModel(modes["assistant"], fallback("assistant")) },
    tabs, active_tab_id: active, orchestrator: parseOrchestrator(body["orchestrator"]),
    conversation: {
      conversation: key, mode: shownMode, responding: c["responding"] === true, turn_provider: provider(c["turn_provider"]), turn_started_at: str(c["turn_started_at"]),
      turn_kind: c["responding"] === true ? turnKind ?? "user" : null, analyzing: parseAnalyzing(c["analyzing"]), live: parseLive(c["live"]),
      total: whole(c["total"]) ?? messages.length, first_index: whole(c["first_index"]) ?? 0, messages,
    },
  };
}

/** A read failure as the panel's note; `stop` means retrying cannot help until Kairos updates. */
export function qchatNote(error: unknown): { text: string; stop: boolean } {
  switch (errorCode(error)) {
    case "E_UNKNOWN_TYPE": return { text: "This kairosd has no QChat. Update Kairos to use QChat.", stop: true };
    case "E_IPC_DENIED": return { text: "This Kairos app does not pass QChat requests to kairosd. Update Kairos to use QChat.", stop: true };
    case "E_ROLE_FORBIDDEN": case "E_ACCESS_LEVEL": return { text: `QChat runs only in the Kairos app on the ${remoteHost()} that runs kairosd.`, stop: true };
    default: return { text: "Kairos is not connected to kairosd. QChat reconnects on its own.", stop: false };
  }
}

/** A command failure in the words the composer shows. */
export function qchatCommandError(error: unknown): string {
  if (errorCode(error) === "E_BUSY") return "QChat is still answering in this conversation. Wait, or press Stop.";
  const note = qchatNote(error);
  if (note.stop) return note.text;
  return error instanceof Error ? error.message : String(error);
}

/**
 * The view after kairosd answers `state`. A new window of the same conversation keeps the earlier
 * pages Show earlier loaded when its first message is among them (messages only append); anything
 * else (another tab, a cleared chat) shows the window alone.
 */
export function adoptState(view: QChatView, state: QChatState): QChatView {
  const same = view.state?.conversation.conversation === state.conversation.conversation;
  const window = state.conversation.messages;
  const base = { ...view, state, note: null, unavailable: false };
  if (same && view.paged && window.length > 0) {
    const at = view.messages.findIndex((m) => m.message_id === window[0]!.message_id);
    if (at >= 0) return { ...base, messages: [...view.messages.slice(0, at), ...window], firstIndex: view.firstIndex, paged: true };
  }
  return { ...base, messages: window, firstIndex: state.conversation.first_index, paged: false };
}

/** The view after Show earlier: the older page's new messages go first. */
export function adoptEarlier(view: QChatView, page: QChatState): QChatView {
  if (view.state === null || page.conversation.conversation !== view.state.conversation.conversation) return view;
  const shown = new Set(view.messages.map((m) => m.message_id));
  const older = page.conversation.messages.filter((m) => !shown.has(m.message_id));
  return { ...view, messages: [...older, ...view.messages], firstIndex: page.conversation.first_index, paged: true };
}

/** FQ's progress line under the transcript while a turn runs. */
export const progressText = (turnProvider: QChatProvider | null, fallback: QChatProvider): string =>
  `${QCHAT_PROVIDER_LABELS[turnProvider ?? fallback]} is working. It runs until finished; Stop ends it.`;

export type QChatTimers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
const browserTimers: QChatTimers = { set: (fn, ms) => setTimeout(fn, ms), clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>) };
export type QChatCall = (type: string, body: Record<string, unknown>) => Promise<unknown>;

/** One conversation target's reference-counted feed: subscribe and getSnapshot suit useSyncExternalStore. */
export class QChatFeed {
  readonly target: QChatTarget;
  #view: QChatView = INITIAL_QCHAT;
  readonly #listeners = new Set<() => void>();
  readonly #call: QChatCall;
  readonly #timers: QChatTimers;
  readonly #now: () => number;
  readonly #newId: () => string;
  #running = false;
  #generation = 0;
  #pause: { handle: unknown; resolve: () => void } | null = null;
  /** KAI-165: this feed counts as a source of the Orchestrator's looking-at while it polls. */
  #source: (() => void) | null = null;

  constructor(call: QChatCall, target: QChatTarget, options: { timers?: QChatTimers; now?: () => number; newId?: () => string } = {}) {
    this.#call = call;
    this.target = target;
    this.#timers = options.timers ?? browserTimers;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? uuidv7;
  }

  getSnapshot = (): QChatView => this.#view;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1) this.#start();
    return () => {
      if (!this.#listeners.delete(listener)) return;
      if (this.#listeners.size === 0) this.#stop();
    };
  };

  get running(): boolean { return this.#running; }

  /** The conversation key commands name: the task chat's, else the shown tab's. */
  get conversation(): string | null {
    return this.target.kind === "task" ? `task:${this.target.key}` : this.#view.state?.conversation.conversation ?? null;
  }

  #start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#generation += 1;
    this.#source = lookingSource();
    void this.#loop(this.#generation);
  }

  #stop(): void {
    this.#running = false;
    this.#generation += 1;
    const pause = this.#pause;
    this.#pause = null;
    if (pause !== null) { this.#timers.clear(pause.handle); pause.resolve(); }
    this.#source?.();
    this.#source = null;
  }

  #emit(next: QChatView): void {
    this.#view = next;
    for (const listener of [...this.#listeners]) listener();
  }

  /**
   * Adopts a state. An answer older than the shown one is skipped only when another answer moved
   * the view since this request was sent (`asked`), so a kairosd whose revision went back still wins.
   */
  #adopt(body: unknown, asked: number | undefined): boolean {
    const state = parseQChatState(body);
    if (state === null) return false;
    const shown = this.#view.state?.revision;
    if (shown !== undefined && state.revision < shown && (asked === undefined || shown > asked)) return true;
    this.#emit(adoptState(this.#view, state));
    publishLooking(state);
    return true;
  }

  #readBody(wait: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = this.target.kind === "task" ? { conversation: `task:${this.target.key}` } : this.#project();
    const revision = this.#view.state?.revision;
    if (wait && revision !== undefined) { body["revision"] = revision; body["wait_ms"] = QCHAT_WAIT_MS; }
    return body;
  }

  /** KAI-227: the project this window shows, on every central request; absent for All. */
  #project(): { project_id?: string } {
    return this.target.kind === "central" && this.target.projectId != null ? { project_id: this.target.projectId } : {};
  }

  #sleep(generation: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (generation !== this.#generation) { resolve(); return; }
      const handle = this.#timers.set(() => { this.#pause = null; resolve(); }, QCHAT_RETRY_MS);
      this.#pause = { handle, resolve };
    });
  }

  /** Reads, then long-polls while a panel shows; a failure waits QCHAT_RETRY_MS, or stops for good. */
  async #loop(generation: number): Promise<void> {
    while (this.#running && generation === this.#generation) {
      const asked = this.#view.state?.revision;
      const started = this.#now();
      let pause = true;
      try {
        const body = await this.#call("qchat.get", this.#readBody(true));
        if (generation !== this.#generation) return;
        if (this.#adopt(body, asked)) {
          // A changed revision answers at once by design; an unchanged one should have waited.
          pause = this.#view.state?.revision === asked && this.#now() - started < MIN_WAITED_MS;
        } else {
          this.#emit({ ...this.#view, note: "kairosd sent an unreadable QChat state." });
        }
      } catch (error) {
        if (generation !== this.#generation) return;
        const note = qchatNote(error);
        this.#emit({ ...this.#view, note: note.text, unavailable: note.stop });
        if (note.stop) { this.#running = false; return; }
      }
      if (pause) await this.#sleep(generation);
    }
  }

  /** One read now, outside the long poll (after a settings change, which does not move the revision). */
  async refresh(): Promise<void> {
    const asked = this.#view.state?.revision;
    try { this.#adopt(await this.#call("qchat.get", this.#readBody(false)), asked); } catch { /* The long poll reports the connection. */ }
  }

  async #command(action: QChatAction, type: string, body: Record<string, unknown>): Promise<boolean> {
    if (this.#view.pending !== null) return false;
    const asked = this.#view.state?.revision;
    this.#emit({ ...this.#view, pending: action, error: null });
    try {
      const answer = await this.#call(type, { command_id: this.#newId(), ...body, ...(type.startsWith("qchat.") ? this.#project() : {}) });
      if (type.startsWith("qchat.")) this.#adopt(answer, asked);
      this.#emit({ ...this.#view, pending: null });
      return true;
    } catch (error) {
      this.#emit({ ...this.#view, pending: null, error: qchatCommandError(error) });
      return false;
    }
  }

  /** Sends one message to the shown conversation. True when kairosd took it. */
  send(text: string): Promise<boolean> {
    const conversation = this.conversation;
    const trimmed = text.trim();
    if (conversation === null || trimmed === "") return Promise.resolve(false);
    return this.#command("send", "qchat.send", { conversation, text: trimmed });
  }

  stop(): Promise<boolean> {
    const conversation = this.conversation;
    return conversation === null ? Promise.resolve(false) : this.#command("stop", "qchat.stop", { conversation });
  }

  clear(): Promise<boolean> {
    const conversation = this.conversation;
    return conversation === null ? Promise.resolve(false) : this.#command("clear", "qchat.clear", { conversation });
  }

  createTab(): Promise<boolean> { return this.#command("tab", "qchat.tab.create", {}); }
  closeTab(tabId: string): Promise<boolean> { return this.#command("tab", "qchat.tab.close", { tab_id: tabId }); }
  selectTab(tabId: string): Promise<boolean> {
    if (this.#view.state?.active_tab_id === tabId) return Promise.resolve(true);
    return this.#command("tab", "qchat.tab.select", { tab_id: tabId });
  }

  /** Writes QChat's provider, model, or effort (Settings' qchat.* keys), then shows the new choice. */
  async saveSettings(changes: Record<string, unknown>): Promise<boolean> {
    const ok = await this.#command("settings", "settings.update", { changes });
    if (ok) {
      orchestratorSettingsChanged();
      await this.refresh();
    }
    return ok;
  }

  /** KAI-154: dismisses one Needs-you card; the transcript stays. */
  dismissEscalation(escalationId: string): Promise<boolean> {
    const conversation = this.conversation;
    return conversation === null ? Promise.resolve(false) : this.#command("clear", "qchat.clear", { conversation, escalation_id: escalationId });
  }

  /** Show earlier: the newest page of messages before the first one shown. */
  async showEarlier(): Promise<void> {
    const conversation = this.conversation;
    if (conversation === null || this.#view.firstIndex <= 0 || this.#view.pending !== null) return;
    this.#emit({ ...this.#view, pending: "earlier" });
    try {
      const page = parseQChatState(await this.#call("qchat.get", { conversation, before: this.#view.firstIndex }));
      this.#emit({ ...(page === null ? this.#view : adoptEarlier(this.#view, page)), pending: null });
    } catch (error) {
      this.#emit({ ...this.#view, pending: null, error: qchatCommandError(error) });
    }
  }

  dismissError(): void {
    if (this.#view.error !== null) this.#emit({ ...this.#view, error: null });
  }
}

type CallingBridge = { ksp: { call(type: string, body: Record<string, unknown>): Promise<unknown> } };
const feeds = new WeakMap<CallingBridge, Map<string, QChatFeed>>();

/** The window's one feed per target, so the rail tab and the side panel share a conversation. */
export function qchatFeedFor(bridge: CallingBridge, target: QChatTarget): QChatFeed {
  let byTarget = feeds.get(bridge);
  if (byTarget === undefined) { byTarget = new Map(); feeds.set(bridge, byTarget); }
  const id = targetId(target);
  let feed = byTarget.get(id);
  if (feed === undefined) {
    feed = new QChatFeed((type, body) => bridge.ksp.call(type, body), target);
    byTarget.set(id, feed);
  }
  return feed;
}

/** Unsent text per conversation, kept while the window lives (FQ keeps a draft per tab). */
const drafts = new Map<string, string>();
export const readDraft = (conversation: string | null): string => (conversation === null ? "" : drafts.get(conversation) ?? "");
export function saveDraft(conversation: string | null, text: string): void {
  if (conversation === null) return;
  if (text === "") drafts.delete(conversation); else drafts.set(conversation, text);
}

/** KAI-154: listeners for a change to the Orchestrator's settings, so its banner notifier wakes without polling settings. */
const orchestratorListeners = new Set<() => void>();
export function onOrchestratorSettings(listener: () => void): () => void {
  orchestratorListeners.add(listener);
  return () => { orchestratorListeners.delete(listener); };
}
export function orchestratorSettingsChanged(): void {
  for (const listener of [...orchestratorListeners]) {
    try { listener(); } catch { /* A listener's failure is its own. */ }
  }
}

// --- KAI-165: what the Orchestrator looks at, for the Supervise pane --------------------------
//
// One store per window. Every parsed QChatState feeds it (each feed's long poll, and the
// orchestrator notifier's summary poll), so the Supervise pane highlights without a request of its
// own: M16-C4 (0 idle requests) holds. A source registers while it polls; when the last one stops,
// the store empties, so no highlight outlives the polls that could refresh it.

/** The Orchestrator's color and what its running turns look at; null when nothing is known. */
export type OrchestratorLooking = { color: string; ids: ReadonlySet<string>; keys: ReadonlySet<string>; revision: number };

let lookingNow: OrchestratorLooking | null = null;
let lookingSources = 0;
const lookingListeners = new Set<() => void>();

const setLooking = (next: OrchestratorLooking | null): void => {
  if (next === lookingNow) return;
  if (next !== null && lookingNow !== null && next.color === lookingNow.color && sameSet(next.ids, lookingNow.ids) && sameSet(next.keys, lookingNow.keys)) return;
  lookingNow = next;
  for (const listener of [...lookingListeners]) listener();
};
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && [...a].every((v) => b.has(v));

/** Adopts a state's orchestrator block; a state older than the shown one is ignored. */
export function publishLooking(state: QChatState): void {
  const o = state.orchestrator;
  if (o === null || lookingSources === 0) return;
  if (lookingNow !== null && state.revision < lookingNow.revision) return;
  setLooking(o.looking === null ? null : { color: o.color, ids: new Set(o.looking.ids), keys: new Set(o.looking.keys), revision: state.revision });
}

/** Registers a poll that will publish states; the returned function ends it. */
export function lookingSource(): () => void {
  lookingSources += 1;
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    lookingSources -= 1;
    if (lookingSources === 0) setLooking(null);
  };
}

export const getLooking = (): OrchestratorLooking | null => lookingNow;
export function subscribeLooking(listener: () => void): () => void {
  lookingListeners.add(listener);
  return () => { lookingListeners.delete(listener); };
}

/** Tests: forget every source and value. */
export function resetLooking(): void {
  lookingSources = 0;
  setLooking(null);
}
