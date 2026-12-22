// Core agent settings (KAI-103): the keys of `<support>/settings.json` that Kairos's own model
// calls read, ported from Focus Queue's Settings › Core agents (QueueSettingsView.swift: "Task
// placement agent" and "Data placement agent"). One flat JSON object; a missing file or key means
// the default. Every reader reads the file again, so a change takes effect on the next prompt or
// launch with no restart (M6-C11).
//
// `capture.enabled` keeps M6's meaning and its fail-closed rule: a malformed file turns extraction
// off (readCaptureSetting throws, the gate treats a throw as off). The model settings fall back to
// their defaults instead, because a wrong model only costs one failed call.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPEARANCE_SETTING_KEYS, appearanceSettingProblem,
  type AppearanceAccent, type AppearanceBackgroundSetting, type AppearanceCardMode, type AppearanceHighlightSetting, type AppearanceSettingKey,
  type AppearanceTerminalSetting, type AppearanceTheme, type AppearanceViewStyle,
} from "@kairos/domain/appearance-settings";
import { MAX_AGENTS_CEILING } from "../launch/slots.js";
import { NOTIFY_DEFAULTS, NOTIFY_SETTING_KEYS, notifySettingProblem, type NotifySettings } from "@kairos/domain/notifications";
import { AUTO_CLEAR_MAX_MINUTES, isQChatColor, isQChatProvider, qchatModelDefaults, QCHAT_ORCHESTRATOR_COLOR_DEFAULT, QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT, QCHAT_PROVIDERS, type QChatMode, type QChatProvider } from "@kairos/domain/qchat";
import { isPermissionMode, isProviderPermissionMode, PERMISSION_MODES, permissionModes, type PermissionMode } from "@kairos/providers";
import { DEFAULT_MATCH_CONFIDENCE, DEFAULT_STRATEGY, isMatchConfidence, isStrategyId, MATCH_CONFIDENCE_MAX, MATCH_CONFIDENCE_MIN, STRATEGY_IDS, type StrategyId } from "@kairos/domain/task-matching";
import { isScopeAutoStructure, isScopeMaxDepth, MAX_SCOPE_DEPTH, SCOPE_AUTO_STRUCTURES, SCOPE_DEPTH_LIMITS, type ScopeAutoStructure, type ScopeMaxDepth } from "@kairos/domain/scopes";

export const SETTINGS_FILE = "settings.json";

export const CORE_PROVIDERS = ["claude", "codex", "copilot"] as const;
export type CoreProvider = (typeof CORE_PROVIDERS)[number];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
/** Focus Queue's placement defaults (focus_queue_placement.py DEFAULT_MODELS, DEFAULT_EFFORTS). */
export const DEFAULT_MODELS: Readonly<Record<CoreProvider, string>> = { claude: "haiku", codex: "gpt-6-luna", copilot: "auto" };
export const DEFAULT_EFFORTS: Readonly<Record<CoreProvider, string | null>> = { claude: "low", codex: "low", copilot: null };

/**
 * The small model a fallback runs on (core-agents/fallback.ts). Copilot's is a named small model,
 * not DEFAULT_MODELS' "auto", which may pick a large one.
 */
export const FALLBACK_MODELS: Readonly<Record<CoreProvider, { model: string; effort: string | null }>> = {
  claude: { model: "haiku", effort: "low" }, codex: { model: "gpt-6-luna", effort: "low" }, copilot: { model: "claude-haiku-5.5", effort: "low" },
};

/** KAI-295: the task cleaner's defaults (the maintainer, 2026-12-17: "Claude Sonnet 5.5 on medium"). */
export const CLEANER_MODELS: Readonly<Record<CoreProvider, { model: string; effort: string | null }>> = {
  claude: { model: "claude-sonnet-5-5", effort: "medium" }, codex: { model: "gpt-6-luna", effort: "medium" }, copilot: { model: "claude-sonnet-5.5", effort: "medium" },
};

export interface CoreSettings extends NotifySettings {
  /**
   * Settings › Harness Configs › Provider order (the maintainer, 2026-12-16, KAI-152; KAI-301): the backup
   * provider chain, best first. Task matching starts at the top core provider; QChat, the Orchestrator
   * watcher, and the other core agents start with the provider chosen in their own section, then follow this list.
   */
  "models.provider_order": QChatProvider[];
  /** Proactive data extraction: durable facts from user prompts go to user, project, or task data. Default on. */
  "capture.enabled": boolean;
  /** Each user prompt is saved to the task's prompts.md and the user_prompts table. Default on. */
  "capture.store_user_prompts": boolean;
  /** Task placement agent: names new tasks and agents (title, summary, priority) with one model call. Default on. */
  "placement.enabled": boolean;
  /** Live agent status (KAI-104): each user prompt updates its agent's one-phrase activity line on the extraction model. Default on. */
  "activity.enabled": boolean;
  /** KAI-110 lane 2: the background development steward (one placement-model pass when a project's tasks or files change). Default on. */
  "development.steward": boolean;
  /** KAI-255: agents launch with the structured report format (STRUCTURED_OUTPUT_RULES in @kairos/domain). Default off. */
  "output.structured": boolean;
  /** KAI-317: one daily copy of kairos.db stays beside the live one (backups.ts). Default off: the live database is the only copy. */
  "backups.enabled": boolean;
  /** KAI-316: Hybrid Dynamic 3-Tier Scopes master toggle, max tier depth (1..3), and steward mode. */
  "scopes.enabled": boolean;
  "scopes.max_depth": ScopeMaxDepth;
  "scopes.auto_structure": ScopeAutoStructure;
  "placement.provider": CoreProvider;
  /** Null: the provider's default (DEFAULT_MODELS). */
  "placement.model": string | null;
  "placement.effort": string | null;
  /** KAI-152: the task matching strategy a launch with no task runs before placement creates one. Default strict (one pick). */
  "placement.strategy": StrategyId;
  /** KAI-152: the confidence a match needs to join, for every strategy (Settings › Join at). Default 0.6. */
  "placement.match_confidence": number;
  /** Null: the placement provider (Focus Queue's "Prompting agent's provider" follows placement here). */
  "extraction.provider": CoreProvider | null;
  /** Null: the placement model and effort, as Focus Queue's extractorModel falls back to placementModel. */
  "extraction.model": string | null;
  "extraction.effort": string | null;
  /** KAI-295: the task cleaner (Settings › Clean up tasks). Null model or effort: CLEANER_MODELS. */
  "cleaner.provider": CoreProvider;
  "cleaner.model": string | null;
  "cleaner.effort": string | null;
  /**
   * Settings › Agent permissions: the mode each provider's agents launch in when New Task or New Agent
   * leaves it to Settings (permissions.ts in @kairos/providers). Default "ask", Kairos's earlier behavior.
   */
  "permissions.claude": PermissionMode;
  "permissions.codex": PermissionMode;
  "permissions.kimi": PermissionMode;
  "permissions.copilot": PermissionMode;
  "permissions.gemini": PermissionMode;
  "permissions.antigravity": PermissionMode;
  "permissions.openrouter": PermissionMode;
  "permissions.grok": PermissionMode;
  "permissions.opencode": PermissionMode;
  /** KAI-130 / KAI-301: the QChat agent's provider (Focus Queue's chatProvider). Default claude. */
  "qchat.provider": QChatProvider;
  /** Null: the App assistant's concrete default (QCHAT_MODEL_DEFAULTS in @kairos/domain/qchat). */
  "qchat.model": string | null;
  "qchat.effort": string | null;
  /** Idle minutes before a QChat tab is cleared (FQ chatAutoClearMinutes); null never clears. */
  "qchat.auto_clear_minutes": number | null;
  /** KAI-154 / KAI-301: the QChat Orchestrator's provider, model, and effort (null: QCHAT_ORCHESTRATOR_MODEL_DEFAULTS). The qchat.* keys above are the App assistant's. */
  "qchat.orchestrator.provider": QChatProvider;
  "qchat.orchestrator.model": string | null;
  "qchat.orchestrator.effort": string | null;
  /** KAI-154: the orchestrator watches agents in open tasks and starts its own turns when they stop. Default off. */
  "qchat.orchestrator.watch": boolean;
  /** KAI-154: while watching, hold the per-agent notifications the orchestrator handles. Default on. */
  "qchat.orchestrator.quiet": boolean;
  /** KAI-154: the orchestrator's theme color, #rrggbb; null is QCHAT_ORCHESTRATOR_COLOR_DEFAULT. */
  "qchat.orchestrator.color": string | null;
  /** KAI-165: the permission mode the Orchestrator's turns run in; null is QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT (bypass). */
  "qchat.orchestrator.permission": PermissionMode | null;
  /** KAI-159 D1: sessions a Mac restart, logout, or PTY host loss ended resume on their own. Default on. */
  "sessions.resume_after_restart": boolean;
  /**
   * KAI-166: Settings › Suspend idle agents. An agent that has waited for input this many minutes is
   * closed (its provider's own quit) to free its session slot and memory; a resume continues its
   * conversation. Only agents a resume brings back into the same conversation (launch.idle_candidates).
   * Null (the default) is off; an agent launched with its own idle_exit_minutes keeps that.
   */
  "sessions.idle_suspend_minutes": number | null;
  /**
   * KAI-178: Settings › Maximum agents: how many agent sessions this computer runs at once. Null (the
   * default) is Auto, scaled to its memory (launch/slots.ts). Lowering it stops nothing that runs.
   */
  "sessions.max_agents": number | null;
  /** KAI-161: shared Appearance settings synced between Mac and paired phones unless the phone opts into a separate theme. */
  "appearance.theme": AppearanceTheme;
  "appearance.accent": AppearanceAccent;
  "appearance.opaque": boolean;
  "appearance.background": AppearanceBackgroundSetting | null;
  "appearance.highlight": AppearanceHighlightSetting | null;
  "appearance.terminal": AppearanceTerminalSetting | null;
  "appearance.view_style": AppearanceViewStyle;
  "appearance.task_layout": AppearanceCardMode;
  "appearance.task_view": AppearanceCardMode;
  "appearance.supervise_panes": AppearanceCardMode;
  "appearance.task_notices": boolean;
  "appearance.capacity_panel": boolean;
}

/** KAI-166: the longest idle time the setting takes, as the launch option (idle-exit.ts IDLE_EXIT_MAX_MINUTES). */
export const IDLE_SUSPEND_MAX_MINUTES = 1_440;

/** The providers with an agent permission setting. */
export const PERMISSION_PROVIDERS = ["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "grok", "opencode"] as const;

/** The launch default for `provider`: its setting, or "ask" for a provider without one. */
export function permissionDefault(settings: CoreSettings, provider: string): PermissionMode {
  const key = `permissions.${provider}` as keyof CoreSettings;
  const value = (PERMISSION_PROVIDERS as readonly string[]).includes(provider) ? settings[key] : undefined;
  return isProviderPermissionMode(provider, value) ? value : "ask";
}

export const SETTING_DEFAULTS: Readonly<CoreSettings> = {
  "models.provider_order": ["claude", "codex", "copilot"],
  "capture.enabled": true,
  "capture.store_user_prompts": true,
  "placement.enabled": true,
  "activity.enabled": true,
  "development.steward": true,
  "output.structured": false,
  "backups.enabled": false,
  "scopes.enabled": false,
  "scopes.max_depth": MAX_SCOPE_DEPTH,
  "scopes.auto_structure": "propose",
  "placement.provider": "claude",
  "placement.model": null,
  "placement.effort": null,
  "placement.strategy": DEFAULT_STRATEGY,
  "placement.match_confidence": DEFAULT_MATCH_CONFIDENCE,
  "extraction.provider": null,
  "extraction.model": null,
  "extraction.effort": null,
  "cleaner.provider": "claude",
  "cleaner.model": null,
  "cleaner.effort": null,
  "permissions.claude": "ask",
  "permissions.codex": "ask",
  "permissions.kimi": "ask",
  "permissions.copilot": "ask",
  "permissions.gemini": "ask",
  "permissions.antigravity": "ask",
  "permissions.openrouter": "bypass",
  "permissions.grok": "ask",
  "permissions.opencode": "ask",
  "qchat.provider": "claude",
  "qchat.model": null,
  "qchat.effort": null,
  "qchat.auto_clear_minutes": null,
  "qchat.orchestrator.provider": "claude",
  "qchat.orchestrator.model": null,
  "qchat.orchestrator.effort": null,
  "qchat.orchestrator.watch": false,
  "qchat.orchestrator.quiet": true,
  "qchat.orchestrator.color": null,
  "qchat.orchestrator.permission": null,
  "sessions.resume_after_restart": true,
  "sessions.idle_suspend_minutes": null,
  "sessions.max_agents": null,
  // KAI-161: shared Appearance defaults (match desktop theme/appearance-prefs, background-theme, highlight-color, view-prefs, density-prefs).
  "appearance.theme": "system",
  "appearance.accent": "vibrant",
  "appearance.opaque": false,
  "appearance.background": null,
  "appearance.highlight": null,
  "appearance.terminal": null,
  "appearance.view_style": "custom",
  "appearance.task_layout": "maximal",
  "appearance.task_view": "maximal",
  "appearance.supervise_panes": "maximal",
  "appearance.task_notices": true,
  "appearance.capacity_panel": false,
  // KAI-118: M20 device delivery preferences (per event class and channel) and channel addresses.
  ...NOTIFY_DEFAULTS,
};

export const SETTING_KEYS = Object.keys(SETTING_DEFAULTS) as (keyof CoreSettings)[];
const BOOLEAN_KEYS = new Set<keyof CoreSettings>(["capture.enabled", "capture.store_user_prompts", "placement.enabled", "activity.enabled", "development.steward", "output.structured", "backups.enabled", "scopes.enabled", "qchat.orchestrator.watch", "qchat.orchestrator.quiet", "sessions.resume_after_restart"]);
const CORE_PROVIDER_KEYS = new Set<keyof CoreSettings>(["placement.provider", "extraction.provider", "cleaner.provider"]);
const QCHAT_PROVIDER_KEYS = new Set<keyof CoreSettings>(["qchat.provider", "qchat.orchestrator.provider"]);
const PERMISSION_KEYS = new Set<keyof CoreSettings>(["permissions.claude", "permissions.codex", "permissions.kimi", "permissions.copilot", "permissions.gemini", "permissions.antigravity", "permissions.openrouter", "permissions.grok", "permissions.opencode"]);
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
/** The model and effort one core agent runs on. */
export interface ModelSettings {
  provider: CoreProvider;
  model: string;
  effort: string | null;
}

/** Why a value is refused, or null when the key may take it. */
export function settingProblem(key: string, value: unknown): string | null {
  if (!(SETTING_KEYS as string[]).includes(key)) return `unknown setting ${key.slice(0, 80)}`;
  if ((NOTIFY_SETTING_KEYS as string[]).includes(key)) {
    // notifySettingProblem answers null for a valid value and undefined only for a key it does not
    // know; `??` would turn null into a refusal (every notify.* write failed from KAI-118 to KAI-159).
    const problem = notifySettingProblem(key, value);
    return problem === undefined ? `unknown setting ${key.slice(0, 80)}` : problem;
  }
  const k = key as keyof CoreSettings;
  if ((APPEARANCE_SETTING_KEYS as readonly string[]).includes(key)) return appearanceSettingProblem(key as AppearanceSettingKey, value);
  if (BOOLEAN_KEYS.has(k)) return typeof value === "boolean" ? null : `${key} must be true or false`;
  if (CORE_PROVIDER_KEYS.has(k)) {
    if (value === null && k === "extraction.provider") return null;
    return (CORE_PROVIDERS as readonly unknown[]).includes(value) ? null : `${key} must be one of ${CORE_PROVIDERS.join(", ")}`;
  }
  if (QCHAT_PROVIDER_KEYS.has(k)) {
    return isQChatProvider(value) ? null : `${key} must be one of ${QCHAT_PROVIDERS.join(", ")}`;
  }
  // Null clears the key back to "ask".
  if (PERMISSION_KEYS.has(k)) return value === null || isProviderPermissionMode(key.slice("permissions.".length), value) ? null : `${key} must be one of ${permissionModes(key.slice("permissions.".length)).join(", ")}`;
  if (k === "placement.strategy") return isStrategyId(value) ? null : `${key} must be one of ${STRATEGY_IDS.join(", ")}`;
  if (k === "scopes.max_depth") return value === null || isScopeMaxDepth(value) ? null : `${key} must be one of ${SCOPE_DEPTH_LIMITS.join(", ")} or null`;
  if (k === "scopes.auto_structure") return value === null || isScopeAutoStructure(value) ? null : `${key} must be one of ${SCOPE_AUTO_STRUCTURES.join(", ")} or null`;
  if (k === "sessions.idle_suspend_minutes") {
    return value === null || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= IDLE_SUSPEND_MAX_MINUTES) ? null : `${key} must be whole minutes from 1 to ${IDLE_SUSPEND_MAX_MINUTES}, or null (off)`;
  }
  if (k === "sessions.max_agents") {
    return value === null || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_AGENTS_CEILING) ? null : `${key} must be a whole number from 1 to ${MAX_AGENTS_CEILING}, or null (Auto)`;
  }
  if (k === "qchat.auto_clear_minutes") {
    return value === null || (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= AUTO_CLEAR_MAX_MINUTES) ? null : `${key} must be whole minutes from 1 to ${AUTO_CLEAR_MAX_MINUTES}, or null`;
  }
  if (value === null) return null;
  if (k === "placement.match_confidence") return isMatchConfidence(value) ? null : `${key} must be a number from ${MATCH_CONFIDENCE_MIN} to ${MATCH_CONFIDENCE_MAX}, or null`;
  if (k === "models.provider_order") {
    return Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every((p) => isQChatProvider(p))
      ? null : `${key} must list one or more of ${QCHAT_PROVIDERS.join(", ")}, each once, or null`;
  }
  if (k === "qchat.orchestrator.color") return isQChatColor(value) ? null : `${key} must be a #rrggbb color or null`;
  // KAI-165: any provider's mode, since the Orchestrator's provider can change; qchatCommand maps a mode the provider lacks to ask.
  if (k === "qchat.orchestrator.permission") return isPermissionMode(value) ? null : `${key} must be one of ${PERMISSION_MODES.join(", ")} or null`;
  if (k.endsWith(".effort")) return (EFFORT_LEVELS as readonly unknown[]).includes(value) ? null : `${key} must be one of ${EFFORT_LEVELS.join(", ")} or null`;
  return typeof value === "string" && MODEL_PATTERN.test(value) ? null : `${key} must be a model name or null`;
}

/** The raw settings object. Missing file: {}. Malformed: throws. */
export function readSettingsObject(support: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(join(support, SETTINGS_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${SETTINGS_FILE} is not an object`);
  return parsed as Record<string, unknown>;
}

/**
 * Every core setting, defaults filled in. A malformed file reads as defaults with
 * `capture.enabled` off (fail closed), and `malformed` says so for the Settings sheet.
 */
export function readCoreSettings(support: string): CoreSettings & { malformed: boolean } {
  let raw: Record<string, unknown>;
  try {
    raw = readSettingsObject(support);
  } catch {
    return { ...SETTING_DEFAULTS, "capture.enabled": false, malformed: true };
  }
  const out: Record<string, unknown> = { ...SETTING_DEFAULTS };
  for (const key of SETTING_KEYS) {
    if (Object.hasOwn(raw, key) && settingProblem(key, raw[key]) === null) out[key] = raw[key] ?? SETTING_DEFAULTS[key];
  }
  // M6: a present but invalid capture.enabled is off, never the default.
  if (Object.hasOwn(raw, "capture.enabled") && typeof raw["capture.enabled"] !== "boolean") out["capture.enabled"] = false;
  return { ...(out as unknown as CoreSettings), malformed: false };
}

/**
 * Merges `patch` into settings.json and writes it atomically (temp file, rename), owner-only.
 * Keys outside the core set are kept as they are. A malformed file is refused, never overwritten.
 */
export function updateCoreSettings(support: string, patch: Record<string, unknown>): CoreSettings & { malformed: boolean } {
  for (const [key, value] of Object.entries(patch)) {
    const problem = settingProblem(key, value);
    if (problem !== null) throw Object.assign(new Error(problem), { code: "E_INVALID_ARGUMENT" });
  }
  let current: Record<string, unknown>;
  try {
    current = readSettingsObject(support);
  } catch (error) {
    throw Object.assign(new Error(`${SETTINGS_FILE} is malformed (${(error as Error).message}); fix or remove it first`), { code: "E_INVALID_ARGUMENT" });
  }
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    // Null clears an optional key back to its default.
    if (value === null) delete next[key];
    else next[key] = value;
  }
  mkdirSync(support, { recursive: true, mode: 0o700 });
  const path = join(support, SETTINGS_FILE);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return readCoreSettings(support);
}

/** The task placement agent's provider, model, and effort. */
export function placementModel(settings: CoreSettings): ModelSettings {
  const provider = settings["placement.provider"];
  return { provider, model: settings["placement.model"] ?? DEFAULT_MODELS[provider], effort: settings["placement.effort"] ?? DEFAULT_EFFORTS[provider] };
}

/** Task matching's: the top core provider in the provider order (else placement's), on the placement agent's own model when that is its provider. */
export function matchingModel(settings: CoreSettings): ModelSettings {
  const provider = settings["models.provider_order"].find((p): p is CoreProvider => (CORE_PROVIDERS as readonly string[]).includes(p)) ?? settings["placement.provider"];
  return provider === settings["placement.provider"] ? placementModel(settings) : { provider, ...FALLBACK_MODELS[provider] };
}

/** The data extraction agent's: its own values, else placement's (Focus Queue's extractorModel). */
export function extractionModel(settings: CoreSettings): ModelSettings {
  const placement = placementModel(settings);
  const provider = settings["extraction.provider"] ?? placement.provider;
  const sameProvider = provider === placement.provider;
  const model = settings["extraction.model"] ?? (sameProvider ? placement.model : DEFAULT_MODELS[provider]);
  return {
    provider,
    model,
    effort: settings["extraction.effort"] ?? (sameProvider && model === placement.model ? placement.effort : DEFAULT_EFFORTS[provider]),
  };
}

/** KAI-295: the task cleaner's provider, model, and effort. */
export function cleanerModel(settings: CoreSettings): ModelSettings {
  const provider = settings["cleaner.provider"];
  return { provider, model: settings["cleaner.model"] ?? CLEANER_MODELS[provider].model, effort: settings["cleaner.effort"] ?? CLEANER_MODELS[provider].effort };
}

/**
 * KAI-130: the QChat agent's provider, model, and effort; KAI-154: per mode (the qchat.* keys are the
 * App assistant's, qchat.orchestrator.* the Orchestrator's). An unset model is the mode's concrete
 * default (KAI-184: never the CLI's own).
 */
export function qchatModel(settings: CoreSettings, mode: QChatMode = "assistant"): { provider: QChatProvider; model: string; effort: string | null } {
  const prefix = mode === "orchestrator" ? "qchat.orchestrator" : "qchat";
  const provider = settings[`${prefix}.provider` as "qchat.provider"];
  const defaults = qchatModelDefaults(mode, provider);
  return { provider, model: settings[`${prefix}.model` as "qchat.model"] ?? defaults.model, effort: settings[`${prefix}.effort` as "qchat.effort"] ?? defaults.effort };
}

/** KAI-154: the orchestrator's color, its default when unset. */
export const qchatOrchestratorColor = (settings: CoreSettings): string => settings["qchat.orchestrator.color"] ?? QCHAT_ORCHESTRATOR_COLOR_DEFAULT;

/** KAI-165: the Orchestrator's turns skip permission checks unless Settings narrows them. */
export const qchatOrchestratorPermission = (settings: CoreSettings): PermissionMode => settings["qchat.orchestrator.permission"] ?? QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT;
