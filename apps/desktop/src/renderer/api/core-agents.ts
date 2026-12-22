// KAI-103: the desktop's side of kairosd's core agents. Settings are Focus Queue's Settings › Core
// agents (task placement agent, data placement agent, prompt history) in `<support>/settings.json`,
// read with settings.get and written with settings.update. prompt.record hands kairosd the prompt a
// New Task or New Agent sheet launched with, the Advanced features choice, and the fields the user
// left blank for the task placement agent to fill.
import { COPILOT_MODEL_CHOICES } from "../copilot-models.js";
import type { KairosBridge } from "../bridge.js";
import type { NotifySettings } from "@kairos/domain/notifications";
import type { QChatProvider } from "@kairos/domain/qchat";
import type { ScopeAutoStructure, ScopeMaxDepth } from "@kairos/domain/scopes";
import type { StrategyId } from "@kairos/domain/task-matching";
import { uuidv7 } from "../uuid.js";
import { orchestratorSettingsChanged } from "../qchat/model.js";
import { isProviderPermissionMode, type PermissionMode, type PermissionProvider } from "../launch-options.js";
import type { AccentStyle, ThemeChoice } from "../theme/appearance-prefs.js";
import type { BackgroundChoice } from "../theme/background-theme.js";
import type { HighlightChoice } from "../theme/highlight-color.js";
import type { TerminalAppearance } from "../terminal-appearance.js";
import type { ViewStyle } from "../shell/view-prefs.js";
import type { CardMode } from "../queue/density-prefs.js";

export type CoreProvider = "claude" | "codex" | "copilot";
export type CoreSettings = {
  "capture.enabled": boolean;
  "capture.store_user_prompts": boolean;
  "placement.enabled": boolean;
  "placement.provider": CoreProvider;
  "placement.model": string | null;
  "placement.effort": string | null;
  /** KAI-152: the task matching strategy (Settings › Task matching). Absent from an older kairosd, read as the default. */
  "placement.strategy"?: StrategyId;
  /** KAI-152: Settings › Join at, the confidence a match needs to join. Absent from an older kairosd. */
  "placement.match_confidence"?: number | null;
  /** KAI-152 / KAI-301: Settings › Provider order. Absent from an older kairosd, which has no fallback. */
  "models.provider_order"?: QChatProvider[] | null;
  "extraction.provider": CoreProvider | null;
  "extraction.model": string | null;
  "extraction.effort": string | null;
  /** KAI-295: the task cleaner. Absent from an older kairosd, which has no cleaner. */
  "cleaner.provider"?: CoreProvider;
  "cleaner.model"?: string | null;
  "cleaner.effort"?: string | null;
  /**
   * KAI-104: Live agent status. Each user prompt updates the agent's one-phrase status in its task
   * card. Absent from a kairosd without agent B's setting, which the sheets read as on.
   */
  "activity.enabled"?: boolean;
  /** KAI-255: launches carry the structured report format. Absent from an older kairosd, read as off. */
  "output.structured"?: boolean;
  /** KAI-317: one daily copy of the database stays beside the live one. Absent from an older kairosd, read as off. */
  "backups.enabled"?: boolean;
  /** KAI-316: Hybrid Dynamic 3-Tier Scopes master switch, max tier depth (1..3), and dynamic structure mode. */
  "scopes.enabled"?: boolean;
  "scopes.max_depth"?: ScopeMaxDepth;
  "scopes.auto_structure"?: ScopeAutoStructure;
  /** Settings › Agent permissions: each provider's launch default. Absent from an older kairosd, read as "ask". */
  "permissions.claude"?: PermissionMode;
  "permissions.codex"?: PermissionMode;
  "permissions.kimi"?: PermissionMode;
  "permissions.copilot"?: PermissionMode;
  "permissions.gemini"?: PermissionMode;
  "permissions.antigravity"?: PermissionMode;
  "permissions.openrouter"?: PermissionMode;
  "permissions.grok"?: PermissionMode;
  "permissions.opencode"?: PermissionMode;
  /**
   * KAI-130 QChat port: the agent that answers in QChat and every task chat. Absent from a kairosd
   * before QChat; read as Claude on its default model and effort, auto-clear off.
   */
  "qchat.provider"?: QChatProvider;
  "qchat.model"?: string | null;
  "qchat.effort"?: string | null;
  /** Minutes a QChat tab may idle before it is cleared; null never clears. */
  "qchat.auto_clear_minutes"?: number | null;
  /**
   * KAI-154 / KAI-301: QChat's Orchestrator (its first tab and every task chat): its own provider, model, and
   * effort (null: provider default), Watch agents (it acts when supervised agents stop;
   * default off), Quiet (it holds per-agent notices for records it handles; default on), and its
   * panel color (null: purple). Absent from a kairosd before KAI-154.
   */
  "qchat.orchestrator.provider"?: QChatProvider;
  "qchat.orchestrator.model"?: string | null;
  "qchat.orchestrator.effort"?: string | null;
  "qchat.orchestrator.watch"?: boolean;
  "qchat.orchestrator.quiet"?: boolean;
  "qchat.orchestrator.color"?: string | null;
  /** KAI-165: the Orchestrator's turns' permission mode; null is bypass. */
  "qchat.orchestrator.permission"?: PermissionMode | null;
  /**
   * KAI-159 (D1): after a Mac restart, logout, or terminal-host loss, kairosd resumes every
   * eligible session in its own conversation and pane. Absent from a kairosd before KAI-159.
   */
  "sessions.resume_after_restart"?: boolean;
  /**
   * KAI-166: Settings › Suspend idle agents, in minutes (1 to 1440); null or absent is off. Absent
   * from a kairosd before KAI-166.
   */
  "sessions.idle_suspend_minutes"?: number | null;
  /** KAI-178: Settings › Maximum agents (1 to 400); null or absent is Auto. Absent from a kairosd before KAI-178. */
  "sessions.max_agents"?: number | null;
  /** KAI-161: shared Appearance settings synced between Mac and paired phones. Absent from an older kairosd. */
  "appearance.theme"?: ThemeChoice;
  "appearance.accent"?: AccentStyle;
  "appearance.opaque"?: boolean;
  "appearance.background"?: BackgroundChoice | null;
  "appearance.highlight"?: HighlightChoice | null;
  "appearance.terminal"?: TerminalAppearance | null;
  "appearance.view_style"?: ViewStyle;
  "appearance.task_layout"?: CardMode;
  "appearance.task_view"?: CardMode;
  "appearance.supervise_panes"?: CardMode;
  "appearance.task_notices"?: boolean;
  "appearance.capacity_panel"?: boolean;
} & Partial<NotifySettings>;
/** A provider's launch permission default from Settings; "ask" when kairosd does not report it. */
export const permissionSetting = (settings: Partial<CoreSettings> | null | undefined, provider: PermissionProvider): PermissionMode => {
  const value = settings?.[`permissions.${provider}`];
  return isProviderPermissionMode(provider, value) ? value : "ask";
}; // KAI-118: absent from a kairosd before M20 device delivery; read through readNotifySettings.
/** The Live agent status default when kairosd does not report the key (before KAI-104's backend lands). */
export const ACTIVITY_DEFAULT = true;
export const activityEnabled = (settings: Partial<CoreSettings> | null | undefined): boolean => {
  const value = settings?.["activity.enabled"];
  return typeof value === "boolean" ? value : ACTIVITY_DEFAULT;
};
/** KAI-159 D1: Resume after restart defaults to on. */
export const RESUME_AFTER_RESTART_DEFAULT = true;
export const resumeAfterRestart = (settings: Partial<CoreSettings> | null | undefined): boolean => {
  const value = settings?.["sessions.resume_after_restart"];
  return typeof value === "boolean" ? value : RESUME_AFTER_RESTART_DEFAULT;
};
/** KAI-166: the longest idle time the setting takes (kairosd's IDLE_SUSPEND_MAX_MINUTES). */
export const IDLE_SUSPEND_MAX_MINUTES = 1_440;
/** Settings › Suspend idle agents, in minutes, or null when it is off (the default). */
export const idleSuspendMinutes = (settings: Partial<CoreSettings> | null | undefined): number | null => {
  const value = settings?.["sessions.idle_suspend_minutes"];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= IDLE_SUSPEND_MAX_MINUTES ? value : null;
};
/** The choices the Settings control offers; null is Off. A value set elsewhere is shown too. */
export const IDLE_SUSPEND_CHOICES: readonly (number | null)[] = [null, 15, 30, 60, 120, 240, 480, 1_440];
/** "Off", "15 min", "1 hour", "2 hours", "1 day", or "90 min" for minutes that are not whole hours. */
export function idleDurationText(minutes: number | null): string {
  if (minutes === null) return "Off";
  if (minutes === 1_440) return "1 day";
  if (minutes >= 60 && minutes % 60 === 0) return minutes === 60 ? "1 hour" : `${String(minutes / 60)} hours`;
  return `${String(minutes)} min`;
}
/** KAI-178: the most Settings › Maximum agents takes (kairosd's MAX_AGENTS_CEILING, the terminal host's ceiling). */
export const MAX_AGENTS_CEILING = 400;
/** Settings › Maximum agents, or null for Auto (the default). */
export const maxAgentsSetting = (settings: Partial<CoreSettings> | null | undefined): number | null => {
  const value = settings?.["sessions.max_agents"];
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_AGENTS_CEILING ? value : null;
};
/** The choices the Settings control offers; null is Auto. A value set elsewhere is shown too. */
export const MAX_AGENTS_CHOICES: readonly (number | null)[] = [null, 32, 64, 96, 128, 192, 256, MAX_AGENTS_CEILING];
export type SettingsView = { settings: CoreSettings; malformed: boolean };

/** Focus Queue's defaults for the core agents (focus_queue_placement.py DEFAULT_MODELS). */
export const CORE_DEFAULT_MODELS: Record<CoreProvider, string> = { claude: "haiku", codex: "gpt-6-luna", copilot: "auto" };
export const CORE_MODEL_CHOICES: Record<CoreProvider, { label: string; model: string }[]> = {
  claude: [
    { label: "Haiku (latest)", model: "haiku" },
    { label: "Sonnet (latest)", model: "sonnet" },
    { label: "Haiku 5.5", model: "claude-haiku-5-5" },
    { label: "Sonnet 5.5", model: "claude-sonnet-5-5" },
  ],
  codex: [
    { label: "GPT-6 Luna", model: "gpt-6-luna" },
  ],
  copilot: COPILOT_MODEL_CHOICES.map(({ label, model }) => ({ label, model })),
};
export const CORE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export async function loadCoreSettings(bridge: KairosBridge): Promise<SettingsView> {
  return await bridge.ksp.call("settings.get", {}) as SettingsView;
}

export async function saveCoreSettings(bridge: KairosBridge, changes: Partial<CoreSettings>): Promise<SettingsView> {
  const view = await bridge.ksp.call("settings.update", { command_id: uuidv7(), changes }) as SettingsView;
  // KAI-154: the Orchestrator's banner notifier rereads its switches only when they may have changed.
  if (Object.keys(changes).some((key) => key.startsWith("qchat.orchestrator.") || key.startsWith("notify."))) orchestratorSettingsChanged();
  return view;
}

export type PromptRecord = {
  taskId: string;
  agentId: string | null;
  prompt: string;
  taskCreated: boolean;
  /** Advanced features: sent only when the user changed it, so the Settings switch stays the default. */
  proactiveExtraction: boolean | undefined;
  /** KAI-104 Advanced features: Live agent status for this agent, sent only when it differs from Settings. */
  agentActivity?: boolean | undefined;
  nameTask: ("title" | "summary" | "priority")[];
  nameAgent: ("title" | "description")[];
};

export function promptRecordBody(commandId: string, record: PromptRecord): Record<string, unknown> {
  return {
    command_id: commandId,
    task_id: record.taskId,
    agent_id: record.agentId,
    prompt: record.prompt.slice(0, 61_440),
    task_created: record.taskCreated,
    ...(record.proactiveExtraction === undefined ? {} : { proactive_extraction: record.proactiveExtraction }),
    ...(record.agentActivity === undefined || record.agentId === null ? {} : { agent_activity: record.agentActivity }),
    ...(record.nameTask.length === 0 ? {} : { name_task: record.nameTask }),
    ...(record.nameAgent.length === 0 || record.agentId === null ? {} : { name_agent: record.nameAgent }),
  };
}

/**
 * Hands one launch prompt to kairosd. Best effort: the launch already succeeded, so a failure here
 * only returns a note for the sheet's status line.
 */
export async function recordPrompt(bridge: KairosBridge, record: PromptRecord): Promise<string | null> {
  try {
    await bridge.ksp.call("prompt.record", promptRecordBody(uuidv7(), record));
    return null;
  } catch (error) {
    return `Kairos did not record the prompt for naming and extraction: ${(error as Error).message}`;
  }
}
