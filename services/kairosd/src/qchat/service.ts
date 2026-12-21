// KAI-130: the QChat group (qchat.schema.json), Focus Queue's QChat ported into kairosd. The central
// chat's tabs and each task's orchestrator chat keep a transcript; each message runs one fresh
// headless turn of the Settings provider with a bounded recap, a task snapshot, and the scope, and
// the turn changes Kairos only through the `kairos` CLI (FQ QueueViewModel.sendQueueAgentMessage,
// clearQueueChat, closeQueueChatTab, sweepQueueChatAutoClear, and resumePendingQueueChatTurns).
// kairosd owns the state so every window, the CLI, and a restart see the same chat.
//
// KAI-154 (the maintainer, 2026-12-06): two modes. The orchestrator tab (always first) and every task chat
// run the Orchestrator: its own model settings, the project's orchestrator contract, the agents it
// supervises, and documentation links; with watch on, the watcher (watch.ts) starts its turns when
// agents stop, and its NEEDS-YOU lines become escalations that notify. Every other tab is the App
// assistant: no contract or orchestrator rules, but the app guide, the settings with their values,
// open tasks, and documentation links. A running turn's output shows live (qchatLiveLines).
//
// KAI-227 (the maintainer, 2026-12-15): one Orchestrator per project (project:<id>), since one chat for
// every project showed ECC's work inside Kairos. The orchestrator tab is the All Orchestrator. The
// active tab stays shared by every window; the project each window shows (project_id) picks the
// Orchestrator behind that tab. All messages a project's Orchestrator with `kairos orchestrator
// message`; a reply that All's asking turn did not read is posted in All's chat, and starts no turn.
import { copilotSnapshot, type UsageEventInput } from "@kairos/analytics";
import { ProviderCooldowns } from "../core-agents/fallback.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import type { AgentView } from "@kairos/domain";
import {
  autoClearDue, clipped, conversationKey, isDirectProviderLimitReply, nextDefaultTitle, orchestratorScope, parseConversationKey, parseEscalations, QCHAT_ID_PATTERN, QCHAT_LIMITS,
  QCHAT_ORCHESTRATOR_COLOR_DEFAULT, QCHAT_ORCHESTRATOR_TAB_ID, QCHAT_PROVIDER_LABELS, QCHAT_WATCH, QCHAT_WATCH_REASON_LABELS, qchatAgentsOverview, qchatDocsCatalog,
  mergeLookingAt, qchatLiveHeadline, qchatLiveLines, qchatLookingAt, qchatModelDefaults, qchatOpenTasks, qchatOrchestratorsOverview, qchatOutsideTasks, qchatRecap, qchatSettingsCatalog, qchatSnapshot, qchatTurnPrompt, qchatWatchEvent,
  tabTitleFrom, taskKeysIn, watchNote,
  type QChatDocLink, type QChatEscalation, type QChatEscalationLine, type QChatLiveLine, type QChatMessage, type QChatMode, type QChatProvider,
  type QChatScope, type QChatSnapshotTask, type QChatTurnScope, type QChatWatchItem,
} from "@kairos/domain/qchat";
import { isAppProject } from "@kairos/domain/project-rules";
import type { PermissionMode } from "@kairos/providers";
import { failWith, type RequestContext } from "../ksp/handlers.js";
import type { IdentityStore, StorageReader } from "../identity/index.js";
import { antigravityReply, claudeReply, codexReply, copilotReply, COPILOT_USAGE_FILE, kimiReply, PROMPT_FILE, qchatCommand, qchatProviderEnv, qchatTurnUsage, REPLY_FILE, STDERR_FILE, STDOUT_FILE, type QChatReply } from "./command.js";
import { docLinkCache, type DocProject } from "./docs.js";
import type { QChatRunner } from "./runner.js";
import { conversationFile, QChatStore, scopeOfFile, type QChatConversation, type QChatTabsFile, type QChatTurnRecord } from "./store.js";
import { agentLabel, QChatWatcher, type DirectEscalation, type WatcherOptions } from "./watch.js";

/** One mode's provider, model, effort, and permission mode. */
export interface QChatModeSettings {
  provider: QChatProvider;
  model: string | null;
  effort: string | null;
  permission: PermissionMode;
}

/** KAI-154: the Orchestrator's model settings and its switches. */
export interface QChatOrchestratorSettings extends QChatModeSettings {
  watch: boolean;
  quiet: boolean;
  color: string;
}

/** The App assistant's settings (the qchat.* keys), plus the Orchestrator's. */
export interface QChatSettings extends QChatModeSettings {
  auto_clear_minutes: number | null;
  /** Absent: the orchestrator runs on the assistant's model with watch off. */
  orchestrator?: QChatOrchestratorSettings;
  /** KAI-301: Settings › Provider order (`models.provider_order`), for automatic backup switching when a provider cannot answer. */
  provider_order?: readonly QChatProvider[];
  /** KAI-301: per-provider launch permission default for fallback Assistant turns. */
  permissionFor?: (provider: QChatProvider) => PermissionMode;
}

/** One candidate provider in a QChat / Orchestrator fallback chain. */
export interface QChatFallbackCandidate {
  provider: QChatProvider;
  model: string | null;
  effort: string | null;
}

/**
 * KAI-301: the providers to try for a QChat / Orchestrator turn: the mode's chosen provider first
 * (with its configured model and effort), then every other provider in Settings › Provider order
 * (`models.provider_order`) on that mode's concrete default model and effort. Cooling providers are
 * skipped unless every candidate is cooling.
 */
export function qchatFallbackChain(
  primary: QChatFallbackCandidate,
  mode: QChatMode,
  order: readonly QChatProvider[] | undefined,
  cooldowns: ProviderCooldowns,
): QChatFallbackCandidate[] {
  const seen = new Set<QChatProvider>([primary.provider]);
  const chain: QChatFallbackCandidate[] = [primary];
  for (const provider of order ?? []) {
    if (seen.has(provider)) continue;
    seen.add(provider);
    chain.push({ provider, ...qchatModelDefaults(mode, provider) });
  }
  const ready = chain.filter((c) => !cooldowns.cooling(c.provider));
  return ready.length > 0 ? ready : chain;
}

export interface QChatServiceOptions {
  support: string;
  storage: StorageReader;
  identity: IdentityStore;
  /** The project's signed orchestrator contract text, or null. */
  contract(projectId: string): Promise<string | null>;
  /** Settings, read again for every turn (M6-C11). */
  settings(): QChatSettings;
  /** KAI-154: every kairosd setting with its value, for the App assistant's settings block. */
  values?(): Record<string, unknown>;
  /** KAI-154: the last rows of an agent's terminal for a watch turn, or null. */
  screen?(agent: AgentView): Promise<string | null>;
  /** ECX-030: the permission prompts open on live agents' screens, for the watch. */
  approvals?: WatcherOptions["approvals"];
  /** KAI-154: new escalations, for the daemon's Email and iMessage channels. */
  notify?(escalations: readonly QChatEscalation[]): void;
  /** KAI-154: documentation links for projects (default: their Kairos folders and repositories' docs). */
  docs?(projects: readonly DocProject[]): QChatDocLink[];
  runner: QChatRunner;
  /** The provider executable, or null when it is not installed. */
  resolve(name: string): string | null;
  /** kairosd's environment; the turn gets childEnvironment(env) plus KAIROS_SUPPORT. */
  env: Record<string, string>;
  now?: () => number;
  trace?: (event: string, data: Record<string, unknown>) => void;
  /** KAI-301: shared memory of providers that recently hit limits or failed. */
  cooldowns?: ProviderCooldowns;
  /** Off in tests: no auto-clear, recovery, live, or watch timers. */
  timers?: boolean;
  /**
   * KAI-180: each started turn's usage rows, for Token analytics; never blocks or fails a turn.
   * KAI-148: also Copilot's one owned final usage snapshot per turn, IDs stable across restart collection.
   */
  recordUsage?(event: QChatUsageEvent | UsageEventInput): void;
}

/**
 * KAI-180: Token analytics' QChat sources. The watcher's turns are Orchestrator turns kairosd starts
 * itself, so they get a source of their own; the Orchestrator source is the turns the user sends in
 * the Orchestrator tab or a task chat, and the App assistant source is every other tab.
 */
export const QCHAT_USAGE_SOURCES = { watch: "qchat_watch", orchestrator: "qchat_orchestrator", assistant: "qchat_assistant" } as const;
export type QChatUsageSource = (typeof QCHAT_USAGE_SOURCES)[keyof typeof QCHAT_USAGE_SOURCES];

/**
 * One usage row, in @kairos/analytics UsageEventInput's shape (the development steward's pattern):
 * `turn_prompt` measures the prompt Kairos built, `provider_usage` the tokens the provider reported.
 * Ids derive from the turn id, so a turn a restarted kairosd collects again is not counted twice.
 */
export interface QChatUsageEvent {
  id: string;
  ts: number;
  source: QChatUsageSource;
  component: "turn_prompt" | "provider_usage";
  provider: QChatProvider;
  model: string | null;
  run_id: string;
  scope: "tab" | "task";
  characters: number;
  actual_input_tokens?: number;
  actual_output_tokens?: number;
  cached_input_tokens?: number;
  component_detail?: Record<string, number | boolean>;
}

/** The stdout a usage read looks at: Claude's result envelope is the last line, but a stopped turn sums every message. */
const USAGE_STDOUT_BYTES = 16 * 1_048_576;

/** A model name as analytics accepts it (`claude-opus-5-5[1m]` → `claude-opus-5-5`), or null. */
function usageModel(model: string | null): string | null {
  const name = (model ?? "").replace(/\[[^\]]*\]/g, "").replace(/[^A-Za-z0-9._:/@+-]/g, "").slice(0, 128);
  return /^[A-Za-z0-9]/.test(name) ? name : null;
}

export interface QChatService {
  get(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  send(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  stop(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  clear(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  tabCreate(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  tabClose(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  tabSelect(request: RequestContext, body: Record<string, unknown>): Promise<object>;
  /** Collects turns left running by the last kairosd and starts the auto-clear sweep and the watch. */
  start(): void;
  /** Stops timers; running turns keep running and the next kairosd collects them. */
  close(): void;
  /** Settles when every turn this service started has finished (tests). */
  idle(): Promise<void>;
  /** The auto-clear sweep, run now (tests). */
  sweep(): void;
  /** KAI-154: one watch pass now (tests). */
  watchTick(): Promise<void>;
  /** KAI-154: the watcher (tests). */
  readonly watcher: QChatWatcher;
}

/** A state answer stays under the 256 KiB control body (M4 section 8.1) with room for the tabs. */
export const WINDOW_BYTES = 196_608;
/** KAI-154: the live view and the escalation cards share the rest, bounded. */
const LIVE_BYTES = 16_384;
const ESCALATIONS_SHOWN = 20;
const LIVE_TAIL_BYTES = 262_144;
const LIVE_TICK_MS = 1_000;
const SWEEP_MS = 60_000;
const RECOVERY_POLL_MS = 1_000;
const RECENT_COMMANDS = 256;
const PROJECT_TASK_KEYS = 80;
/** KAI-227: project Orchestrators in one state's strip (the schema's bound). */
const PROJECTS_SHOWN = 200;
const OVERVIEW_TASKS = 30;
const OPEN_STATUSES = new Set(["backlog", "in-progress", "qa"]);
/** KAI-227: the All Orchestrator's conversation. */
const ALL: QChatScope = { kind: "tab", tab_id: QCHAT_ORCHESTRATOR_TAB_ID };
/** The project a request shows, or null for All. */
const shownProject = (body: Record<string, unknown>): string | null => {
  const id = body["project_id"];
  return typeof id === "string" && QCHAT_ID_PATTERN.test(id) && !isAppProject(id) ? id : null;
};

const invalid = (message: string): never => failWith(kspError("E_INVALID_ARGUMENT", message));
const notFound = (message: string): never => failWith(kspError("E_NOT_FOUND", message));
const shortId = (): string => randomBytes(6).toString("base64url").replace(/[^A-Za-z0-9]/g, "x").slice(0, 8);
const messageId = (): string => `m-${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9_-]/g, "x")}`;
const escalationId = (): string => `esc-${randomBytes(8).toString("hex")}`;
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");
const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };

/** childEnvironment's rule (core-agents/model-call.ts) without its core-agent marker: no agent identity, KAIROS_*, or FOCUS_QUEUE_*. */
const SESSION_VARIABLES = new Set([
  "CLAUDECODE", "CLAUDE_SESSION_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_PID", "CLAUDE_EFFORT", "CODEX_SESSION_ID", "CODEX_THREAD_ID",
  "ANTIGRAVITY_SOURCE_METADATA", "KIMI_SESSION_ID", "TMUX", "TMUX_PANE", "WEZTERM_PANE",
]);

/**
 * KAI-154: the `kairos` CLI a QChat turn runs. An installed kairosd runs `<runtime>/kairosd/main.js`
 * beside `<runtime>/bin/kairos`, the CLI built with it, so the commands a turn's prompt names always
 * match this daemon, even when PATH's CLI is older (a coordinator-only upgrade). Elsewhere (the
 * repository, tests) it is null and the caller falls back to PATH.
 */
export function runtimeCli(entry: string | undefined, executable: (path: string) => boolean): string | null {
  if (entry === undefined || basename(entry) !== "main.js" || basename(dirname(entry)) !== "kairosd") return null;
  const cli = join(dirname(dirname(entry)), "bin", "kairos");
  return executable(cli) ? cli : null;
}

export function turnEnvironment(env: Record<string, string | undefined>, support: string, kairosBin: string | null, scope?: QChatScope): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || ["COPILOT_SESSION_ID", "COPILOT_SESSION_CWD", "COPILOT_CUSTOM_INSTRUCTIONS_DIRS", "COPILOT_ALLOW_ALL", "COPILOT_ASSISTED_APPROVAL"].includes(key) || SESSION_VARIABLES.has(key) || key.startsWith("KAIROS_") || key.startsWith("FOCUS_QUEUE_")) continue;
    out[key] = value;
  }
  out["KAIROS_SUPPORT"] = support;
  out["KAIROS_QCHAT_CHILD"] = "1";
  // KAI-227: which chat the turn is, so the CLI knows the All Orchestrator from a project's.
  if (scope !== undefined) out["KAIROS_QCHAT_CONVERSATION"] = conversationKey(scope);
  if (kairosBin !== null) {
    const dir = dirname(kairosBin);
    const path = (out["PATH"] ?? "/usr/bin:/bin").split(delimiter);
    if (!path.includes(dir)) out["PATH"] = [dir, ...path].join(delimiter);
  }
  return out;
}

/** One message as the wire shows it (qchat.schema.json QChatMessage). */
function messageView(m: QChatMessage): Record<string, unknown> {
  return {
    message_id: m.id, role: m.role, text: m.text, at: m.at,
    ...(m.failed === true ? { failed: true } : {}),
    ...(m.needs_you !== undefined && m.needs_you.length > 0 ? { needs_you: m.needs_you } : {}),
    ...(m.from === undefined ? {} : { from: m.from }),
  };
}

/** The newest messages before `before` that fit WINDOW_BYTES; one message too long for it is clipped. */
export function messageWindow(messages: readonly QChatMessage[], before: number | undefined, budget = WINDOW_BYTES): { first_index: number; messages: object[] } {
  const end = Math.min(before ?? messages.length, messages.length);
  const out: object[] = [];
  let used = 0;
  let index = end;
  while (index > 0) {
    const m = messages[index - 1]!;
    let view: Record<string, unknown> = messageView(m);
    const size = bytes(view);
    if (used + size > budget) {
      if (out.length > 0) break;
      const note = "\n\n[QChat shows the first part of this message.]";
      let keep = Math.max(0, budget - bytes({ ...view, text: "" }) - note.length * 2);
      let text = m.text.slice(0, keep);
      while (keep > 0 && bytes({ ...view, text: `${text}${note}` }) > budget) { keep = Math.floor(keep * 0.9); text = m.text.slice(0, keep); }
      view = { ...view, text: `${text}${note}` };
    }
    used += bytes(view);
    out.unshift(view);
    index -= 1;
  }
  return { first_index: index, messages: out };
}

/** The live lines that fit LIVE_BYTES, newest kept. */
function boundedLive(lines: QChatLiveLine[]): QChatLiveLine[] {
  let used = 0;
  let start = lines.length;
  while (start > 0 && used + bytes(lines[start - 1]) <= LIVE_BYTES) { used += bytes(lines[start - 1]); start -= 1; }
  return lines.slice(start);
}

/** A Needs-you item on its way in: no id or time yet. */
type RaisedEscalation = Omit<QChatEscalation, "escalation_id" | "at">;

interface Live {
  conversation: QChatConversation;
}

export function createQChatService(options: QChatServiceOptions): QChatService {
  const { support, storage, identity, runner } = options;
  const now = options.now ?? Date.now;
  const trace = options.trace ?? (() => {});
  const cooldowns = options.cooldowns ?? new ProviderCooldowns(now);
  const docs = options.docs ?? docLinkCache(support, now);
  const store = new QChatStore(support);
  let tabs: QChatTabsFile = store.loadTabs();
  const watchState = store.loadWatch();
  const cache = new Map<string, Live>();
  let revision = now();
  let waiters: (() => void)[] = [];
  const recent = new Map<string, true>();
  const pending = new Set<Promise<void>>();
  const timers: NodeJS.Timeout[] = [];
  const liveCache = new Map<string, { size: number; lines: QChatLiveLine[] }>();
  const liveSizes = new Map<string, number>();
  let lastWatchAt: string | null = null;
  let closed = false;
  /** KAI-227: projects whose Orchestrator has a chat. */
  const projectChats = new Set<string>();
  for (const name of store.names()) {
    const scope = scopeOfFile(name);
    if (scope?.kind === "project") projectChats.add(scope.project_id);
  }

  const iso = () => new Date(now()).toISOString();

  function bump(): void {
    revision += 1;
    const wake = waiters;
    waiters = [];
    for (const w of wake) w();
  }

  function track(work: Promise<void>): void {
    pending.add(work);
    void work.finally(() => pending.delete(work));
  }

  function conversation(scope: QChatScope): QChatConversation {
    const name = conversationFile(scope);
    let live = cache.get(name);
    if (live === undefined) {
      live = { conversation: store.load(name) };
      cache.set(name, live);
    }
    return live.conversation;
  }

  function save(scope: QChatScope): void {
    if (scope.kind === "project") projectChats.add(scope.project_id);
    const name = conversationFile(scope);
    const live = cache.get(name);
    if (live !== undefined) store.save(name, live.conversation);
  }

  function saveTabs(): void {
    store.saveTabs(tabs);
  }

  function saveWatch(): void {
    store.saveWatch(watchState);
  }

  function scopeOf(key: unknown): QChatScope {
    const scope = typeof key === "string" ? parseConversationKey(key) : null;
    if (scope === null) return invalid("conversation must be tab:<tab_id>, project:<project_id>, or task:<KEY>");
    return scope;
  }

  /** KAI-156 lane F: a task conversation named by a former key (ECC-005 after a rekey) is its task's current one. */
  async function scopeFor(key: unknown): Promise<QChatScope> {
    const scope = scopeOf(key);
    if (scope.kind !== "task") return scope;
    const found = await storage.query<{ key: string } | null>("task.resolve", { key: scope.task_key }).catch(() => null);
    return typeof found?.key === "string" && found.key.toUpperCase() !== scope.task_key ? { kind: "task", task_key: found.key.toUpperCase() } : scope;
  }

  function requireTab(scope: QChatScope): void {
    if (scope.kind === "tab" && !tabs.tabs.some((t) => t.id === scope.tab_id)) notFound(`QChat has no tab ${scope.tab_id}`);
  }

  /** KAI-154: a task chat, a project's chat, and the orchestrator tab run the Orchestrator; every other tab the App assistant. */
  function modeOf(scope: QChatScope): QChatMode {
    if (scope.kind !== "tab") return "orchestrator";
    return tabs.tabs.find((t) => t.id === scope.tab_id)?.mode ?? "assistant";
  }

  function orchestratorSettings(s: QChatSettings): QChatOrchestratorSettings {
    return s.orchestrator ?? { provider: s.provider, model: s.model, effort: s.effort, permission: s.permission, watch: false, quiet: true, color: QCHAT_ORCHESTRATOR_COLOR_DEFAULT };
  }

  function modeSettings(s: QChatSettings, mode: QChatMode): QChatModeSettings {
    return mode === "orchestrator" ? orchestratorSettings(s) : s;
  }

  const assistantTabs = () => tabs.tabs.filter((t) => t.mode === "assistant");

  /** A replayed command answers the current state with no second effect. */
  function replayed(body: Record<string, unknown>): boolean {
    const id = body["command_id"];
    if (typeof id !== "string") return false;
    if (recent.has(id)) return true;
    recent.set(id, true);
    if (recent.size > RECENT_COMMANDS) recent.delete(recent.keys().next().value!);
    return false;
  }

  /** KAI-154: the running turn's output as live lines, re-parsed only when its stdout grew. */
  function live(turn: QChatTurnRecord): { headline: string | null; lines: QChatLiveLine[] } {
    if (turn.pid === null) return { headline: "Preparing the turn", lines: [] };
    const path = join(store.turnDir(turn.turn_id), STDOUT_FILE);
    let size = 0;
    try { size = statSync(path).size; } catch { return { headline: "Starting", lines: [] }; }
    let hit = liveCache.get(turn.turn_id);
    if (hit === undefined || hit.size !== size) {
      let text = store.readTurnFile(turn.turn_id, STDOUT_FILE, LIVE_TAIL_BYTES) ?? "";
      if (size > LIVE_TAIL_BYTES) text = text.slice(text.indexOf("\n") + 1);
      hit = { size, lines: boundedLive(qchatLiveLines(turn.provider, text)) };
      liveCache.set(turn.turn_id, hit);
      if (liveCache.size > 8) liveCache.delete(liveCache.keys().next().value!);
    }
    return { headline: qchatLiveHeadline(hit.lines) ?? "Thinking", lines: hit.lines };
  }

  /**
   * KAI-165: what the Orchestrator's running turns look at, for the Supervise pane's highlight: the
   * newest agent, session, or task each turn's commands name (qchatLookingAt), merged over every
   * Orchestrator and task chat with a turn. Null while no orchestrator turn runs. Cheap: the
   * live lines are cached by stdout size, and conversations without a turn cost nothing.
   */
  function looking(): { ids: string[]; keys: string[] } | null {
    const looks = [];
    for (const { conversation: c } of cache.values()) {
      const turn = c.turn;
      if (turn === null || (turn.mode ?? "assistant") !== "orchestrator") continue;
      looks.push(qchatLookingAt(live(turn).lines, turn.analyzing ?? []));
    }
    return mergeLookingAt(looks);
  }

  /** KAI-227: what the All Orchestrator's strip shows of each project's Orchestrator. */
  function projectRows(): object[] {
    const ids = new Set(projectChats);
    for (const e of watchState.escalations) if (e.project_id != null) ids.add(e.project_id);
    return [...ids].sort().slice(0, PROJECTS_SHOWN).map((id) => {
      const c = conversation({ kind: "project", project_id: id });
      return { project_id: id, responding: c.turn !== null, escalation_count: watchState.escalations.filter((e) => e.project_id === id).length, last_activity_at: c.last_activity };
    });
  }

  /** KAI-227: `shown` is the project the client shows; a project's own chat always answers for that project, and All's for every one. */
  function view(scope: QChatScope, shownId: string | null, before?: number, summary = false): object {
    const project = scope.kind === "project" ? scope.project_id : modeOf(scope) === "orchestrator" ? null : shownId;
    const settings = options.settings();
    const mode = modeOf(scope);
    const shown = modeSettings(settings, mode);
    const orchestrator = orchestratorSettings(settings);
    const tabViews = tabs.tabs.map((tab) => {
      // The orchestrator tab stands for the shown project's Orchestrator.
      const c = conversation(tab.id === QCHAT_ORCHESTRATOR_TAB_ID ? orchestratorScope(project) : { kind: "tab", tab_id: tab.id });
      return {
        tab_id: tab.id, title: tab.title, title_is_automatic: tab.title_is_automatic, mode: tab.mode, responding: c.turn !== null,
        has_user_message: c.messages.some((m) => m.role === "user"), last_activity_at: c.last_activity,
      };
    });
    const c = conversation(scope);
    const window = summary ? { first_index: c.messages.length, messages: [] } : messageWindow(c.messages, before);
    const turn = c.turn;
    const liveView = turn !== null && !summary ? live(turn) : null;
    const open = project === null ? watchState.escalations : watchState.escalations.filter((e) => e.project_id === project);
    const escalations = [...open].reverse().slice(0, ESCALATIONS_SHOWN);
    return {
      revision,
      mode,
      provider: shown.provider,
      model: shown.model,
      effort: shown.effort,
      auto_clear_minutes: settings.auto_clear_minutes,
      modes: {
        orchestrator: { provider: orchestrator.provider, model: orchestrator.model, effort: orchestrator.effort },
        assistant: { provider: settings.provider, model: settings.model, effort: settings.effort },
      },
      tabs: tabViews,
      active_tab_id: tabs.active,
      orchestrator: {
        watch: orchestrator.watch,
        quiet: orchestrator.quiet,
        color: orchestrator.color,
        escalations,
        escalation_count: open.length,
        watching: orchestrator.watch ? watcher.watchingTasks(project) : null,
        pending: watcher.waiting(project),
        paused: watcher.paused,
        last_watch_at: lastWatchAt,
        projects: projectRows(),
        looking: looking(),
      },
      conversation: {
        conversation: conversationKey(scope),
        mode,
        responding: turn !== null,
        turn_provider: turn?.provider ?? null,
        turn_started_at: turn?.started_at ?? null,
        turn_kind: turn === null ? null : turn.kind ?? "user",
        analyzing: turn?.analyzing?.map(({ task_key, agent_id, label, reason }) => ({ task_key, agent_id, label, reason })) ?? [],
        live: liveView,
        total: c.messages.length,
        first_index: window.first_index,
        messages: window.messages,
      },
    };
  }

  function append(c: QChatConversation, message: Omit<QChatMessage, "id" | "at">): void {
    const at = iso();
    c.messages.push({ id: messageId(), at, ...message });
    if (c.messages.length > QCHAT_LIMITS.messages) c.messages.splice(0, c.messages.length - QCHAT_LIMITS.messages);
    c.last_activity = at;
  }

  /**
   * KAI-180: a started turn's usage rows: its prompt, and the tokens its provider reported, partial
   * when the turn was stopped. A turn that never started (no prompt file) records nothing.
   */
  function recordUsage(scope: QChatScope, turn: QChatTurnRecord): void {
    if (options.recordUsage === undefined) return;
    try {
      const prompt = store.readTurnFile(turn.turn_id, PROMPT_FILE, USAGE_STDOUT_BYTES);
      if (prompt === null) return;
      const mode = turn.mode ?? modeOf(scope);
      const source = turn.kind === "watch" ? QCHAT_USAGE_SOURCES.watch : QCHAT_USAGE_SOURCES[mode];
      const usage = qchatTurnUsage(turn.provider, store.readTurnFile(turn.turn_id, STDOUT_FILE, USAGE_STDOUT_BYTES) ?? "");
      const base = { ts: now(), source, provider: turn.provider, model: usageModel(usage?.model ?? null), run_id: turn.turn_id, scope: scope.kind === "task" ? "task" as const : "tab" as const };
      options.recordUsage({ ...base, id: `${turn.turn_id}.prompt`, component: "turn_prompt", characters: prompt.length });
      if (usage !== null) {
        options.recordUsage({
          ...base, id: `${turn.turn_id}.usage`, component: "provider_usage", characters: 0,
          actual_input_tokens: usage.input, actual_output_tokens: usage.output, cached_input_tokens: usage.cached,
          component_detail: {
            complete: usage.complete,
            ...(usage.costUsd === null ? {} : { cost_usd: usage.costUsd }),
            ...(usage.modelTurns === null ? {} : { model_turns: usage.modelTurns }),
          },
        });
      }
    } catch (error) {
      trace("qchat.usage_failed", { turn_id: turn.turn_id, message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }

  /** Ends the conversation's running turn, if any, and forgets it. Returns whether one ran. */
  function endTurn(c: QChatConversation, scope: QChatScope): boolean {
    const turn = c.turn;
    if (turn === null) return false;
    if (turn.pid !== null) runner.kill(turn.pid);
    c.turn = null;
    recordUsage(scope, turn);
    store.removeTurn(turn.turn_id);
    trace("qchat.turn_ended", { turn_id: turn.turn_id });
    return true;
  }

  /** KAI-154: keeps new escalations (an open one for the same agent and record is updated instead) and notifies. */
  function raiseEscalations(entries: readonly RaisedEscalation[]): void {
    if (entries.length === 0) return;
    const fresh: QChatEscalation[] = [];
    for (const entry of entries) {
      const same = watchState.escalations.find((e) => e.agent_id !== null && e.agent_id === entry.agent_id && e.attention_id === entry.attention_id && e.reason === entry.reason);
      if (same !== undefined) {
        same.text = entry.text;
        same.at = iso();
        continue;
      }
      const escalation: QChatEscalation = { ...entry, escalation_id: escalationId(), at: iso() };
      watchState.escalations.push(escalation);
      fresh.push(escalation);
    }
    if (watchState.escalations.length > QCHAT_WATCH.escalations) watchState.escalations.splice(0, watchState.escalations.length - QCHAT_WATCH.escalations);
    saveWatch();
    bump();
    trace("qchat.escalated", { count: fresh.length });
    if (fresh.length > 0) {
      try { options.notify?.(fresh); } catch (error) { trace("qchat.notify_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }); }
    }
  }

  /**
   * KAI-227: a project's reply to the All Orchestrator. While the turn that asked runs, it can read
   * the reply itself (markRead), so the reply waits as unread; else it is posted in All's chat.
   */
  function replyToAll(projectId: string, askedBy: { turn_id: string | null }, message: QChatMessage): void {
    const turn = conversation(ALL).turn;
    if (turn === null || turn.turn_id !== askedBy.turn_id) return postToAll([{ project_id: projectId, message }]);
    turn.unread = [...(Array.isArray(turn.unread) ? turn.unread : []), { project_id: projectId, message_id: message.id }];
    save(ALL);
  }

  /** Posts replies in All's chat. It starts no turn, so Orchestrators cannot loop. */
  function postToAll(replies: readonly { project_id: string; message: QChatMessage }[]): void {
    if (replies.length === 0) return;
    track((async () => {
      const names = new Map((await identity.projectsAfter(null, 500).catch(() => [])).map((p) => [p.project_id, p.name]));
      if (closed) return;
      const all = conversation(ALL);
      for (const { project_id, message: { text, failed, needs_you } } of replies) {
        append(all, { role: "watch", text, ...(failed === true ? { failed } : {}), ...(needs_you === undefined ? {} : { needs_you }), from: { project_id, name: names.get(project_id) ?? project_id } });
        trace("qchat.reply_posted", { project_id });
      }
      save(ALL);
      bump();
    })().catch((error: unknown) => trace("qchat.reply_not_posted", { message: String((error as Error)?.message ?? error).slice(0, 300) })));
  }

  /** An All turn ended: the replies it never read are posted after its own. */
  function postUnread(turn: QChatTurnRecord): void {
    postToAll((Array.isArray(turn.unread) ? turn.unread : []).flatMap(({ project_id, message_id }) => {
      const message = conversation({ kind: "project", project_id }).messages.find((m) => m.id === message_id);
      return message === undefined ? [] : [{ project_id, message }];
    }));
  }

  /** The All Orchestrator's running turn read this project's chat. */
  function markRead(projectId: string): void {
    const turn = conversation(ALL).turn;
    if (turn === null || !Array.isArray(turn.unread) || !turn.unread.some((u) => u.project_id === projectId)) return;
    turn.unread = turn.unread.filter((u) => u.project_id !== projectId);
    save(ALL);
  }

  function finish(scope: QChatScope, turnId: string, reply: QChatReply): void {
    // A closed service writes nothing: the next kairosd recovers the turn from its files.
    if (closed) return;
    const c = conversation(scope);
    const turn = c.turn;
    if (turn?.turn_id !== turnId) return;
    c.turn = null;
    const mode = turn.mode ?? modeOf(scope);
    const project_id = scope.kind === "project" ? scope.project_id : turn.project_id ?? null;
    let escalations: RaisedEscalation[] = [];
    if (reply.ok) {
      let text = reply.text;
      let needs: QChatEscalationLine[] = [];
      if (mode === "orchestrator") {
        const parsed = parseEscalations(text);
        needs = parsed.escalations;
        text = parsed.text !== "" ? parsed.text : "The orchestrator needs you on the items below.";
      }
      append(c, { role: "agent", text, ...(needs.length > 0 ? { needs_you: needs } : {}) });
      escalations = needs.map((e) => ({
        ...e, project_id, source: "orchestrator",
        attention_id: turn.analyzing?.find((a) => a.agent_id === e.agent_id || (e.agent_id === null && a.task_key === e.task_key))?.attention_id ?? null,
      }));
    } else {
      // A watch turn that failed leaves its agents with the user, never silently stopped.
      escalations = (turn.analyzing ?? []).map((a) => ({
        project_id, task_key: a.task_key, agent_id: a.agent_id, attention_id: a.attention_id, reason: "failure", source: "kairos",
        text: `The orchestrator could not handle this stop (${a.label} ${QCHAT_WATCH_REASON_LABELS[a.reason]}): ${clipped(reply.error, 200)}`,
      }));
      // KAI-165: the chat is where Needs-you shows now, so the failed reply carries them.
      append(c, { role: "agent", text: reply.error, failed: true, ...(escalations.length > 0 ? { needs_you: escalations.map(({ task_key, agent_id, reason, text }) => ({ task_key, agent_id, reason, text })) } : {}) });
    }
    save(scope);
    recordUsage(scope, turn);
    store.removeTurn(turnId);
    liveCache.delete(turnId);
    liveSizes.delete(turnId);
    trace("qchat.turn_finished", { turn_id: turnId, ok: reply.ok, mode, kind: turn.kind ?? "user" });
    bump();
    raiseEscalations(escalations);
    const last = c.messages.at(-1);
    if (scope.kind === "project" && turn.asked_by_all !== undefined && last !== undefined) replyToAll(scope.project_id, turn.asked_by_all, last);
    postUnread(turn);
  }

  function collect(provider: QChatProvider, turnId: string, code: number | null): QChatReply {
    if (provider === "copilot") {
      try {
        const rows = copilotSnapshot(JSON.parse(store.readTurnFile(turnId, COPILOT_USAGE_FILE) ?? "null"));
        rows?.forEach((row, index) => options.recordUsage?.({ id: `${turnId}.copilot.${index}`, ts: now(), source: "qchat",
          component: "provider_usage", provider: "copilot", model: row.model, task_id: null, run_id: null, scope: "provider", characters: 0, ...row.counts }));
      } catch { /* no provider snapshot: counts remain unknown */ }
    }
    const stdout = store.readTurnFile(turnId, STDOUT_FILE) ?? "";
    const stderr = store.readTurnFile(turnId, STDERR_FILE) ?? "";
    const reply = provider === "copilot" ? copilotReply(stdout, stderr, code)
      : provider === "claude" ? claudeReply(stdout, stderr, code)
      : provider === "antigravity" ? antigravityReply(stdout, stderr, code)
      : provider === "kimi" ? kimiReply(stdout, stderr, code)
      : codexReply(store.readTurnFile(turnId, REPLY_FILE), stdout, stderr, code);
    if (reply.ok && isDirectProviderLimitReply(reply.text)) {
      const ranTool = qchatLiveLines(provider, stdout).some((line) => line.kind === "command" || line.kind === "tool");
      if (!ranTool) return { ok: false, error: `${QCHAT_PROVIDER_LABELS[provider]} reached a usage or rate limit: ${reply.text}` };
    }
    return reply;
  }

  type TaskRow = { task_id: string; project_id: string; key: string; title: string; status: string; priority: string; revision: number; order_key: string; pinned: boolean; archived: boolean };
  async function allTasks(): Promise<TaskRow[]> {
    const out = [];
    let after: string | null = null;
    for (;;) {
      const page = await identity.tasksAfter(null, after, 500);
      out.push(...page);
      if (page.length < 500) return out;
      after = page.at(-1)!.task_id;
    }
  }

  async function usableRepository(target: { project_id?: string; task_id?: string }): Promise<string | null> {
    try {
      const project = await storage.query<{ repositories: { primary_path: string }[] } | null>("project.repositories", target);
      return project?.repositories.find((r) => isDir(r.primary_path))?.primary_path ?? null;
    } catch {
      return null;
    }
  }

  const taskDir = (key: string): string => join(support, "tasks", key);
  const queueOrder = (a: TaskRow, b: TaskRow): number => (a.pinned === b.pinned ? (a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0) : a.pinned ? -1 : 1);

  async function snapshotTask(task: { task_id: string; key: string; title: string; status: string; priority: string; revision: number }): Promise<QChatSnapshotTask> {
    const full = await identity.task(task.task_id).catch(() => null);
    const plan = join(taskDir(task.key), "plan.md");
    return {
      key: task.key, task_id: task.task_id, title: task.title, status: task.status, priority: task.priority, revision: task.revision,
      plan_path: existsSync(plan) ? plan : null,
      agents: (full?.agents ?? []).map((a) => ({
        agent_id: a.agent_id, title: a.title, provider: a.provider, status: a.stage, description: a.description, summary: a.activity,
        resolved: a.resolution !== null && a.resolution !== undefined,
      })),
    };
  }

  /** The documentation block for some projects, or "" when there is nothing to link. */
  function docsBlock(projects: readonly DocProject[]): string {
    try { return qchatDocsCatalog(docs(projects)); } catch { return ""; }
  }

  /**
   * The prompt and working folder for one turn (FQ sendQueueAgentMessage's scope, snapshot, and
   * recap). KAI-154: the blocks differ by mode, and a watch turn's message is its watch event.
   * KAI-227: a project's Orchestrator gets its own project only; All's gets every project, with the
   * state of each one's Orchestrator.
   */
  async function buildTurn(scope: QChatScope, mode: QChatMode, provider: QChatProvider, text: string, recap: string, projectId: string | null, watch: readonly QChatWatchItem[] | null): Promise<{ prompt: string; cwd: string }> {
    const tasks = await allTasks();
    const byKey = new Map(tasks.map((t) => [t.key.toUpperCase(), t]));
    const projects = await identity.projectsAfter(null, 500);
    let turnScope: QChatTurnScope;
    let cwd: string | null;
    const blocks: string[] = [];
    const named: TaskRow[] = [];
    const openIn = (id: string | null) => tasks.filter((t) => OPEN_STATUSES.has(t.status) && !t.archived && (id === null || t.project_id === id)).sort(queueOrder);
    if (scope.kind === "project") {
      const project = projects.find((p) => p.project_id === scope.project_id);
      if (project === undefined) throw new Error("this project no longer exists");
      const repository = await usableRepository({ project_id: project.project_id });
      const open = openIn(project.project_id);
      turnScope = {
        kind: "project", project_id: project.project_id, name: project.name, workspace: repository,
        task_keys: (watch === null ? open.slice(0, PROJECT_TASK_KEYS).map((t) => t.key) : [...new Set(watch.map((i) => i.task_key))]),
        contract: await options.contract(project.project_id).catch(() => null),
      };
      cwd = repository;
      if (watch === null) {
        blocks.push(qchatAgentsOverview(await Promise.all(open.slice(0, OVERVIEW_TASKS).map(snapshotTask)), OVERVIEW_TASKS));
        const outside = taskKeysIn(text, byKey.keys()).map((key) => byKey.get(key)!).filter((t) => t.project_id !== project.project_id);
        blocks.push(qchatOutsideTasks(outside.map((t) => ({ key: t.key, project_name: projects.find((p) => p.project_id === t.project_id)?.name ?? t.project_id }))));
      }
      blocks.push(docsBlock([{ project_id: project.project_id, name: project.name, repository }]));
    } else if (scope.kind === "task") {
      const task = byKey.get(scope.task_key);
      if (task === undefined) throw new Error(`task ${scope.task_key} no longer exists`);
      named.push(task);
      const project = projects.find((p) => p.project_id === task.project_id);
      turnScope = {
        kind: "task", task_key: task.key, task_id: task.task_id, task_dir: taskDir(task.key), project_name: project?.name ?? task.project_id,
        contract: await options.contract(task.project_id).catch(() => null),
      };
      cwd = await usableRepository({ task_id: task.task_id });
      blocks.push(docsBlock([{ project_id: task.project_id, name: project?.name ?? task.project_id, repository: await usableRepository({ project_id: task.project_id }) }]));
    } else {
      const lines: { project_id: string; name: string; workspace: string | null }[] = [];
      for (const p of projects) lines.push({ project_id: p.project_id, name: p.name, workspace: await usableRepository({ project_id: p.project_id }) });
      const docProject = (id: string): DocProject => {
        const line = lines.find((l) => l.project_id === id);
        return { project_id: id, name: line?.name ?? id, repository: line?.workspace ?? null };
      };
      const selected = mode === "orchestrator" || projectId === null ? undefined : projects.find((p) => p.project_id === projectId);
      const open = openIn(selected?.project_id ?? null);
      turnScope = {
        kind: "tab",
        selected: selected === undefined ? null : { project_id: selected.project_id, name: selected.name, task_keys: open.slice(0, PROJECT_TASK_KEYS).map((t) => t.key) },
        projects: lines,
        // Each project's contract belongs to its own Orchestrator; All has none.
        contract: null,
      };
      cwd = selected === undefined ? null : docProject(selected.project_id).repository;
      if (mode === "orchestrator") {
        if (watch === null) {
          blocks.push(qchatOrchestratorsOverview(projects.filter((p) => !isAppProject(p.project_id)).map((p) => {
            const c = conversation({ kind: "project", project_id: p.project_id });
            return {
              project_id: p.project_id, name: p.name, task_prefix: p.task_prefix ?? null, open_tasks: openIn(p.project_id).length, responding: c.turn !== null, last_activity_at: c.last_activity,
              last_reply: c.messages.findLast((m) => m.role === "agent")?.text ?? null,
              needs_you: watchState.escalations.filter((e) => e.project_id === p.project_id).map((e) => `${e.task_key === null ? "" : `${e.task_key}: `}${e.text}`),
            };
          })));
          blocks.push(qchatAgentsOverview(await Promise.all(open.slice(0, OVERVIEW_TASKS).map(snapshotTask)), OVERVIEW_TASKS));
        }
      } else {
        if (selected !== undefined) blocks.push(qchatOpenTasks(selected.name, open));
        let values: Record<string, unknown> = {};
        try { values = options.values?.() ?? {}; } catch { values = {}; }
        blocks.push(qchatSettingsCatalog(values));
      }
      blocks.push(docsBlock(selected === undefined ? lines.map((l) => docProject(l.project_id)) : [docProject(selected.project_id)]));
    }
    if (watch === null) {
      for (const key of taskKeysIn(text, byKey.keys())) {
        const task = byKey.get(key)!;
        // KAI-227: a project's Orchestrator gets no snapshot of another project's task.
        if (scope.kind === "project" && task.project_id !== scope.project_id) continue;
        if (!named.includes(task)) named.push(task);
      }
    }
    const snapshot = qchatSnapshot(await Promise.all(named.slice(0, QCHAT_LIMITS.snapshotTasks).map(snapshotTask)));
    const prompt = qchatTurnPrompt({ provider, mode, supportDir: support, scope: turnScope, blocks, snapshot, recap, message: text, watch: watch !== null, fromAll: conversation(scope).turn?.asked_by_all !== undefined });
    return { prompt, cwd: cwd ?? options.env["HOME"] ?? homedir() };
  }

  function planChain(mode: QChatMode, settings: QChatSettings): QChatFallbackCandidate[] {
    const current = modeSettings(settings, mode);
    return qchatFallbackChain({ provider: current.provider, model: current.model, effort: current.effort }, mode, settings.provider_order, cooldowns);
  }

  async function runTurn(scope: QChatScope, turnId: string, text: string, recap: string, projectId: string | null, watch: readonly QChatWatchItem[] | null = null, planned?: readonly QChatFallbackCandidate[]): Promise<void> {
    const c = conversation(scope);
    const mode = c.turn?.mode ?? modeOf(scope);
    const initialSettings = options.settings();
    const chain = planned && planned.length > 0 ? planned : planChain(mode, initialSettings);
    const errors: string[] = [];
    try {
      for (let i = 0; i < chain.length; i += 1) {
        if (closed || c.turn?.turn_id !== turnId) return;
        const candidate = chain[i]!;
        const provider = candidate.provider;
        if (i > 0) {
          store.removeTurn(turnId);
          liveCache.delete(turnId);
          liveSizes.delete(turnId);
          c.turn = { ...c.turn, provider, pid: null, executable: null };
          save(scope);
          bump();
          trace("qchat.provider_fallback", { turn_id: turnId, from: chain[i - 1]!.provider, provider, model: candidate.model, mode, kind: c.turn.kind ?? "user" });
        }
        const executable = options.resolve(provider);
        if (executable === null) {
          const message = `${QCHAT_PROVIDER_LABELS[provider]} is not installed, or kairosd cannot find it. Install it, or pick another provider in Settings › Harness › QChat.`;
          cooldowns.refused(provider);
          errors.push(message);
          trace("qchat.provider_failed", { turn_id: turnId, provider, message });
          continue;
        }
        const latest = options.settings();
        const current = modeSettings(latest, mode);
        const permission = mode === "orchestrator" ? current.permission : (latest.permissionFor?.(provider) ?? current.permission);
        const { prompt, cwd } = await buildTurn(scope, mode, provider, text, recap, projectId, watch);
        if (closed || c.turn?.turn_id !== turnId) return;
        const dir = store.makeTurnDir(turnId);
        const stdinFile = store.writeTurnFile(turnId, PROMPT_FILE, prompt);
        if (provider === "copilot") {
          mkdirSync(join(dir, ".github", "copilot"), { recursive: true });
          writeFileSync(join(dir, ".github", "copilot", "settings.json"), JSON.stringify({ disableAllHooks: true }), { mode: 0o600 });
        } else if (provider === "kimi") {
          mkdirSync(join(support, "tasks"), { recursive: true, mode: 0o700 });
        }
        const kairosBin = options.resolve("kairos");
        const command = qchatCommand({
          provider, mode, executable, model: candidate.model, effort: candidate.effort,
          permission, cwd, support, turnDir: dir, prompt, ...(provider === "copilot" && kairosBin !== null ? { kairos: kairosBin } : {}),
        });
        let started;
        try {
          started = await runner.start({
            argv: command.argv, cwd: command.cwd,
            env: qchatProviderEnv(provider, turnEnvironment(options.env, support, kairosBin, scope), executable, candidate.effort),
            stdinFile, stdoutFile: join(dir, STDOUT_FILE), stderrFile: join(dir, STDERR_FILE),
          });
        } catch (error) {
          if (closed || c.turn?.turn_id !== turnId) return;
          const message = String((error as Error)?.message ?? error).slice(0, 600);
          cooldowns.refused(provider);
          errors.push(message);
          trace("qchat.provider_failed", { turn_id: turnId, provider, message });
          continue;
        }
        if (closed) {
          runner.kill(started.pid);
          return;
        }
        if (c.turn?.turn_id !== turnId) {
          runner.kill(started.pid);
          store.removeTurn(turnId);
          return;
        }
        c.turn = { ...c.turn, provider, pid: started.pid, executable };
        save(scope);
        bump();
        trace("qchat.turn_started", { turn_id: turnId, provider, mode, kind: c.turn.kind ?? "user", permission });
        const { code } = await started.exited;
        if (closed || c.turn?.turn_id !== turnId) return;
        const reply = collect(provider, turnId, code);
        if (reply.ok) {
          cooldowns.answered(provider);
          finish(scope, turnId, reply);
          return;
        }
        cooldowns.refused(provider);
        errors.push(reply.error);
        trace("qchat.provider_failed", { turn_id: turnId, provider, message: reply.error.slice(0, 300) });
      }
      if (closed || c.turn?.turn_id !== turnId) return;
      const lastError = errors.at(-1) ?? "No configured QChat provider could answer.";
      const finalError = errors.length <= 1 ? lastError : `All configured providers failed (${chain.map((x) => QCHAT_PROVIDER_LABELS[x.provider]).join(" → ")}). Last error: ${lastError}`;
      finish(scope, turnId, { ok: false, error: finalError.slice(0, 2_000) });
    } catch (error) {
      trace("qchat.turn_failed", { turn_id: turnId, message: String((error as Error)?.message ?? error).slice(0, 300) });
      finish(scope, turnId, { ok: false, error: String((error as Error)?.message ?? error).slice(0, 2_000) });
    }
  }

  /** KAI-154: the watcher's turn in the project's Orchestrator: a watch note, then the orchestrator's reply. */
  function startWatchTurn(projectId: string, items: QChatWatchItem[]): boolean {
    if (closed) return false;
    const scope = orchestratorScope(projectId);
    const c = conversation(scope);
    if (c.turn !== null) return false;
    const recap = qchatRecap(c.messages);
    append(c, { role: "watch", text: watchNote(items) });
    const allSettings = options.settings();
    const chain = planChain("orchestrator", allSettings);
    const turnId = `t${shortId()}${randomBytes(4).toString("hex")}`;
    c.turn = {
      turn_id: turnId, provider: chain[0]!.provider, started_at: iso(), pid: null, executable: null, mode: "orchestrator", kind: "watch",
      analyzing: items.map((i) => ({ task_key: i.task_key, agent_id: i.agent_id, label: agentLabel({ title: i.agent_title, provider: i.provider }), reason: i.reason, attention_id: i.attention_id })),
    };
    lastWatchAt = iso();
    save(scope);
    bump();
    track(runTurn(scope, turnId, qchatWatchEvent(items), recap, null, items, chain));
    return true;
  }

  const watcher = new QChatWatcher({
    storage, identity, support,
    enabled: () => { try { return orchestratorSettings(options.settings()).watch; } catch { return false; } },
    state: watchState,
    save: saveWatch,
    idle: (projectId) => !closed && conversation(orchestratorScope(projectId)).turn === null,
    start: startWatchTurn,
    escalate: (entries: DirectEscalation[]) => {
      if (entries.length === 0) return;
      // KAI-165: the watcher's own escalations show in the Orchestrator's chat as a watch note with Needs-you lines.
      // KAI-227: in each project's own.
      for (const projectId of new Set(entries.map((e) => e.project_id))) {
        const mine = entries.filter((e) => e.project_id === projectId);
        const scope = orchestratorScope(projectId);
        append(conversation(scope), { role: "watch", text: mine.length === 1 ? "Kairos brings this to you directly." : `Kairos brings these ${mine.length} items to you directly.`, needs_you: mine.map(({ task_key, agent_id, reason, text }) => ({ task_key, agent_id, reason, text })) });
        save(scope);
      }
      raiseEscalations(entries.map((e) => ({ ...e, project_id: isAppProject(e.project_id) ? null : e.project_id, source: "kairos" as const })));
    },
    screen: options.screen ?? (async () => null),
    approvals: options.approvals ?? (async () => null),
    changed: bump,
    now,
    trace,
  });

  /** A turn the last kairosd left running: wait for its process, then collect its files (FQ resumePendingQueueChatTurns). */
  function recover(scope: QChatScope): void {
    const c = conversation(scope);
    const turn = c.turn;
    if (turn === null) return;
    if (turn.pid === null || turn.executable === null) {
      finish(scope, turn.turn_id, { ok: false, error: "Kairos stopped before this turn started. Send the message again." });
      return;
    }
    const { pid, executable, provider, turn_id } = turn;
    if (!runner.alive(pid, executable)) {
      finish(scope, turn_id, collect(provider, turn_id, null));
      return;
    }
    trace("qchat.turn_recovered", { turn_id, provider });
    track(new Promise<void>((resolve) => {
      const poll = () => {
        if (closed || c.turn?.turn_id !== turn_id) { resolve(); return; }
        if (runner.alive(pid, executable)) { setTimeout(poll, RECOVERY_POLL_MS).unref(); return; }
        finish(scope, turn_id, collect(provider, turn_id, null));
        resolve();
      };
      poll();
    }));
  }

  function sweep(): void {
    const minutes = options.settings().auto_clear_minutes;
    if (minutes === null) return;
    let changed = false;
    // The orchestrator keeps its history, as task chats do.
    for (const tab of assistantTabs()) {
      const scope: QChatScope = { kind: "tab", tab_id: tab.id };
      const c = conversation(scope);
      if (c.turn !== null || !c.messages.some((m) => m.role === "user") || c.last_activity === null) continue;
      const last = Date.parse(c.last_activity);
      if (!Number.isFinite(last) || !autoClearDue(last, now(), minutes)) continue;
      c.messages = [];
      c.last_activity = null;
      save(scope);
      changed = true;
      trace("qchat.auto_cleared", { tab_id: tab.id, minutes });
    }
    if (changed) bump();
  }

  /** KAI-154: wakes long polls once a second while a running turn's output grows, so the live view moves. */
  function liveTick(): void {
    if (waiters.length === 0) return;
    let grew = false;
    for (const { conversation: c } of cache.values()) {
      const turn = c.turn;
      if (turn === null || turn.pid === null) continue;
      let size = 0;
      try { size = statSync(join(store.turnDir(turn.turn_id), STDOUT_FILE)).size; } catch { continue; }
      if (liveSizes.get(turn.turn_id) !== size) { liveSizes.set(turn.turn_id, size); grew = true; }
    }
    if (grew) bump();
  }

  const state = (scope: QChatScope, body: Record<string, unknown>): object => view(scope, shownProject(body));
  /** The active tab; the orchestrator tab is the shown project's Orchestrator. */
  const tabScope = (tabId: string, body: Record<string, unknown>): QChatScope => (tabId === QCHAT_ORCHESTRATOR_TAB_ID ? orchestratorScope(shownProject(body)) : { kind: "tab", tab_id: tabId });

  return {
    watcher,

    async get(_request, body) {
      const asked: QChatScope | null = body["conversation"] === undefined ? null : await scopeFor(body["conversation"]);
      // Without a conversation, or for a closed tab (another window, the CLI), the active tab answers, and the caller adopts it.
      const current = (): QChatScope => (asked === null || (asked.kind === "tab" && !tabs.tabs.some((t) => t.id === asked.tab_id)) ? tabScope(tabs.active, body) : asked);
      const wait = typeof body["wait_ms"] === "number" ? body["wait_ms"] : 0;
      if (typeof body["revision"] === "number" && body["revision"] === revision && wait > 0 && !closed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { waiters = waiters.filter((w) => w !== wake); resolve(); }, wait);
          const wake = () => { clearTimeout(timer); resolve(); };
          waiters.push(wake);
        });
      }
      const before = typeof body["before"] === "number" ? body["before"] : undefined;
      const answering = current();
      if (body["sender"] === "all_orchestrator" && answering.kind === "project" && body["summary"] !== true) markRead(answering.project_id);
      return view(answering, shownProject(body), before, body["summary"] === true);
    },

    async send(_request, body) {
      const scope = await scopeFor(body["conversation"]);
      if (replayed(body)) return state(scope, body);
      const text = typeof body["text"] === "string" ? body["text"].trim() : "";
      if (text === "") return invalid("QChat needs a message");
      if ([...text].length > QCHAT_LIMITS.messageChars) return invalid(`a QChat message has at most ${QCHAT_LIMITS.messageChars} characters`);
      requireTab(scope);
      const fromAll = body["sender"] === "all_orchestrator";
      if (fromAll && scope.kind !== "project") return invalid("the All Orchestrator messages project Orchestrators only (project:<project_id>)");
      let taskProject: string | undefined;
      if (scope.kind === "task") {
        taskProject = (await allTasks()).find((t) => t.key.toUpperCase() === scope.task_key)?.project_id;
        if (taskProject === undefined) return notFound(`no task ${scope.task_key}`);
      }
      if (scope.kind === "project" && !(await identity.projectsAfter(null, 500)).some((p) => p.project_id === scope.project_id)) return notFound(`no project ${scope.project_id}`);
      const c = conversation(scope);
      if (c.turn !== null) return failWith(kspError("E_BUSY", "QChat is still answering in this conversation; wait, or press Stop", undefined, true));
      const recap = qchatRecap(c.messages);
      if (scope.kind === "tab") {
        const tab = tabs.tabs.find((t) => t.id === scope.tab_id)!;
        if (tab.title_is_automatic && !c.messages.some((m) => m.role === "user")) {
          tab.title = tabTitleFrom(text) ?? tab.title;
          tab.title_is_automatic = false;
          saveTabs();
        }
      }
      append(c, { role: "user", text, ...(fromAll ? { from: { project_id: null, name: "All" } } : {}) });
      const mode = modeOf(scope);
      const chain = planChain(mode, options.settings());
      const turnId = `t${shortId()}${randomBytes(4).toString("hex")}`;
      c.turn = {
        turn_id: turnId, provider: chain[0]!.provider, started_at: iso(), pid: null, executable: null, mode, kind: "user",
        ...(taskProject === undefined || isAppProject(taskProject) ? {} : { project_id: taskProject }),
        ...(fromAll ? { asked_by_all: { turn_id: conversation(ALL).turn?.turn_id ?? null } } : {}),
      };
      save(scope);
      bump();
      track(runTurn(scope, turnId, text, recap, shownProject(body), null, chain));
      return state(scope, body);
    },

    async stop(_request, body) {
      const scope = await scopeFor(body["conversation"]);
      if (replayed(body)) return state(scope, body);
      requireTab(scope);
      const c = conversation(scope);
      const turn = c.turn;
      if (endTurn(c, scope)) {
        save(scope);
        bump();
        if (turn !== null) postUnread(turn);
      }
      return state(scope, body);
    },

    async clear(_request, body) {
      const scope = await scopeFor(body["conversation"]);
      if (replayed(body)) return state(scope, body);
      requireTab(scope);
      // KAI-154: with escalation_id, dismiss that Needs-you card instead of erasing the transcript.
      if (typeof body["escalation_id"] === "string") {
        const before = watchState.escalations.length;
        watchState.escalations = watchState.escalations.filter((e) => e.escalation_id !== body["escalation_id"]);
        if (watchState.escalations.length !== before) {
          saveWatch();
          bump();
        }
        return state(scope, body);
      }
      const c = conversation(scope);
      endTurn(c, scope);
      c.messages = [];
      c.last_activity = null;
      save(scope);
      bump();
      return state(scope, body);
    },

    async tabCreate(_request, body) {
      if (replayed(body)) return state(tabScope(tabs.active, body), body);
      if (tabs.tabs.length >= QCHAT_LIMITS.tabs) return invalid(`QChat keeps at most ${QCHAT_LIMITS.tabs} tabs; close one first`);
      let id = shortId();
      while (tabs.tabs.some((t) => t.id === id) || id === "main" || id === QCHAT_ORCHESTRATOR_TAB_ID) id = shortId();
      tabs.tabs.push({ id, title: nextDefaultTitle(assistantTabs()), title_is_automatic: true, mode: "assistant" });
      tabs.active = id;
      saveTabs();
      bump();
      return state({ kind: "tab", tab_id: id }, body);
    },

    async tabClose(_request, body) {
      const id = String(body["tab_id"] ?? "");
      if (replayed(body)) return state(tabScope(tabs.active, body), body);
      const index = tabs.tabs.findIndex((t) => t.id === id);
      if (index < 0) return notFound(`QChat has no tab ${id.slice(0, 40)}`);
      if (id === QCHAT_ORCHESTRATOR_TAB_ID) return invalid("The orchestrator tab stays open; Clear Chat erases its transcript");
      const scope: QChatScope = { kind: "tab", tab_id: id };
      const c = conversation(scope);
      endTurn(c, scope);
      if (assistantTabs().length === 1) {
        // The last App-assistant tab is cleared, not closed, so QChat always has one.
        c.messages = [];
        c.last_activity = null;
        save(scope);
      } else {
        tabs.tabs.splice(index, 1);
        cache.delete(conversationFile(scope));
        store.remove(conversationFile(scope));
        if (tabs.active === id) {
          const rest = assistantTabs();
          const at = Math.min(Math.max(0, index - 1), rest.length - 1);
          tabs.active = rest[at]!.id;
        }
        saveTabs();
      }
      bump();
      return state(tabScope(tabs.active, body), body);
    },

    async tabSelect(_request, body) {
      const id = String(body["tab_id"] ?? "");
      if (replayed(body)) return state(tabScope(tabs.active, body), body);
      if (!tabs.tabs.some((t) => t.id === id)) return notFound(`QChat has no tab ${id.slice(0, 40)}`);
      if (tabs.active !== id) {
        tabs.active = id;
        saveTabs();
        bump();
      }
      return state(tabScope(id, body), body);
    },

    start() {
      const live = new Set<string>();
      for (const name of store.names()) {
        const scope = scopeOfFile(name);
        if (scope === null) continue;
        const c = conversation(scope);
        if (c.turn !== null) { live.add(c.turn.turn_id); recover(scope); }
      }
      for (const orphan of store.orphanTurns(live)) store.removeTurn(orphan);
      sweep();
      if (options.timers !== false) {
        const timer = setInterval(sweep, SWEEP_MS);
        timer.unref();
        timers.push(timer);
        const ticker = setInterval(liveTick, LIVE_TICK_MS);
        ticker.unref();
        timers.push(ticker);
        watcher.start();
      }
    },

    close() {
      closed = true;
      watcher.stop();
      for (const t of timers) clearInterval(t);
      const wake = waiters;
      waiters = [];
      for (const w of wake) w();
    },

    async idle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },

    sweep,

    watchTick: () => watcher.tick(),
  };
}
