import type { KairosBridge } from "./bridge.js";
import { COPILOT_MODEL_CHOICES } from "./copilot-models.js";
import { ANTIGRAVITY_MODEL_CHOICES } from "./antigravity-models.js";
import { OPENROUTER_MODEL_CHOICES } from "./openrouter-models.js";
import { GROK_MODEL_CHOICES } from "./grok-models.js";
import { OPENCODE_MODEL_CHOICES } from "./opencode-models.js";
import { GEMINI_MODEL_CHOICES } from "./gemini-models.js";
import { liveModels, type ModelChoice } from "./model-catalog.js";
export type { ModelChoice } from "./model-catalog.js";
import { isProviderPermissionMode, type PermissionMode, type PermissionProvider } from "@kairos/domain/agent-permissions";
export { PERMISSION_MODES, PERMISSION_LABELS, PERMISSION_HELP, PERMISSION_PROVIDERS, PROVIDER_PERMISSION_MODES, isPermissionMode, isProviderPermissionMode, type PermissionMode, type PermissionProvider } from "@kairos/domain/agent-permissions";
// What Launch sends as session.create's provider_options (M16 section 5; M4
// section 6.3), matching the CLI contract (apps/cli/src/bodies.ts
// providerCreateBody). The adapters need explicit values: generic refuses an
// empty argv, and codex launches only from an absolute binary path, never a
// shell function (services/kairosd/src/launch/codex.ts). The app does not
// resolve PATH (KAI-075, 2026-11-23: provider resolution is a later design
// question), so codex takes a required absolute path. No machine path is
// built in; the renderer remembers the last value per provider.

export type LaunchProvider = "codex" | "generic" | "kimi" | "claude" | "copilot" | "gemini" | "antigravity" | "openrouter" | "grok" | "opencode";

/** Per-device starting values; the field remembers what the user last launched with. */
export const LAUNCH_DEFAULTS: Record<LaunchProvider, string> = {
  generic: "/bin/zsh -l",
  codex: "",
  kimi: "",
  claude: "",
  copilot: "",
  gemini: "",
  antigravity: "",
  openrouter: "",
  grok: "",
  opencode: "",
};

export const LAUNCH_FIELD_LABEL: Record<LaunchProvider, string> = {
  generic: "Command",
  codex: "Codex binary (absolute path)",
  kimi: "Kimi binary (absolute path)",
  claude: "Claude binary (absolute path)",
  copilot: "Copilot binary (absolute path)",
  gemini: "Gemini binary (absolute path)",
  antigravity: "Antigravity binary (absolute path)",
  openrouter: "Ori binary (absolute path)",
  grok: "Grok binary (absolute path)",
  opencode: "OpenCode binary (absolute path)",
};

export const LAUNCH_FIELD_PLACEHOLDER: Record<LaunchProvider, string> = {
  generic: "Command to run",
  codex: "/absolute/path/to/codex",
  kimi: "/absolute/path/to/kimi",
  claude: "/absolute/path/to/claude",
  copilot: "/absolute/path/to/copilot",
  gemini: "/absolute/path/to/gemini",
  antigravity: "/absolute/path/to/agy",
  openrouter: "/absolute/path/to/ori",
  grok: "/absolute/path/to/grok",
  opencode: "/Users/<user>/.opencode/bin/opencode",
};

/**
 * Splits a command line into argv: whitespace separates words, double quotes
 * group a word that contains spaces, and a backslash escapes the next
 * character. No shell runs, so there is no expansion or globbing.
 */
export function splitCommand(text: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "\\" && i + 1 < text.length) { word += text[++i]; inWord = true; continue; }
    if (ch === '"') { quoted = !quoted; inWord = true; continue; }
    if (!quoted && /\s/.test(ch)) {
      if (inWord) { words.push(word); word = ""; inWord = false; }
      continue;
    }
    word += ch;
    inWord = true;
  }
  if (quoted) return null;
  if (inWord) words.push(word);
  return words;
}

export type LaunchOptions = { ok: true; options: Record<string, unknown> } | { ok: false; message: string };

const fieldKey = (provider: string) => `kairos.launch.${provider}`;
/** The last value this device launched or relaunched the provider with (Launch and Relaunch share it). */
export function rememberedField(provider: string): string {
  const fallback = provider === "generic" ? LAUNCH_DEFAULTS.generic : "";
  try { return globalThis.localStorage?.getItem(fieldKey(provider)) ?? fallback; }
  catch { return fallback; }
}
export function rememberField(provider: string, value: string): void {
  try { globalThis.localStorage?.setItem(fieldKey(provider), value); } catch { /* per-device convenience only */ }
}

/** The field a provider needs: a command for generic, an absolute binary for every other adapter. */
export function fieldLabel(provider: string): string {
  return provider === "generic" ? LAUNCH_FIELD_LABEL.generic : `${provider === "codex" ? "Codex" : provider === "kimi" ? "Kimi" : provider === "claude" ? "Claude" : provider === "copilot" ? "Copilot" : provider === "gemini" ? "Gemini" : provider === "antigravity" ? "Antigravity" : provider === "openrouter" ? "OpenRouter" : provider === "grok" ? "Grok" : provider === "opencode" ? "OpenCode" : provider === "cursor" ? "Cursor" : provider} binary (absolute path)`;
}

/** provider_options for one launch, or the message Launch shows instead of sending. */
export function launchOptions(provider: LaunchProvider | string, field: string): LaunchOptions {
  if (provider === "generic") {
    const argv = splitCommand(field.trim());
    if (argv === null) return { ok: false, message: "The command has an unclosed quote." };
    if (argv.length === 0 || argv[0] === "") return { ok: false, message: "Enter the command to run." };
    if (argv.some((word) => word.includes("\0"))) return { ok: false, message: "The command contains a NUL character." };
    return { ok: true, options: { argv } };
  }
  const binary = field.trim();
  const name = provider === "codex" ? "Codex" : provider === "kimi" ? "Kimi" : provider === "claude" ? "Claude" : provider === "copilot" ? "Copilot" : provider === "gemini" ? "Gemini" : provider === "antigravity" ? "Antigravity" : provider === "openrouter" ? "OpenRouter" : provider === "grok" ? "Grok" : provider === "opencode" ? "OpenCode" : provider === "cursor" ? "Cursor" : provider;
  // KAI-099: blank means the installed CLI, which kairosd finds itself.
  if (binary === "") return { ok: true, options: { argv: [] } };
  if (!binary.startsWith("/")) return { ok: false, message: `The ${name} binary must be an absolute path, never a command name or shell function.` };
  return { ok: true, options: { binary, argv: [] } };
}

export type RelaunchInput = {
  provider: string;
  taskId: string;
  agentId: string;
  runtime: { session_id: string; runtime_epoch: number } | null;
  field: string;
  /** Model and effort flags for a Codex or Kimi relaunch (choiceFlags); the first prompt is never replayed. */
  flags?: string[];
};
export type RelaunchPlan =
  | { ok: true; type: "session.resume" | "session.create"; viaResume: boolean; body: (commandId: string, dims: { cols: number; rows: number }) => Record<string, unknown> }
  | { ok: false; message: string };

/**
 * Relaunch (M15 section 6.3, aligned to M8 section 6.3, which kairosd
 * implements: services/kairosd/src/launch/pipeline.ts resume_mode "relaunch",
 * lifecycle-module.ts). A generic agent with a recorded session relaunches
 * through session.resume, which reruns the recorded argv as a new runtime; the
 * app never sees that argv. Every other case relaunches through session.create
 * with agent_id and the same required field as Launch.
 */
export function relaunchPlan(input: RelaunchInput): RelaunchPlan {
  if (input.provider === "generic" && input.runtime !== null) {
    const sessionId = input.runtime.session_id;
    return { ok: true, type: "session.resume", viaResume: true, body: (commandId) => ({ command_id: commandId, session_id: sessionId }) };
  }
  const base = launchOptions(input.provider, input.field);
  if (!base.ok) return base;
  // KAI-099: a Codex or Kimi relaunch keeps the model and effort this device last launched with.
  const options = input.flags !== undefined && input.flags.length > 0 && input.provider !== "generic" ? { ok: true as const, options: { ...base.options, argv: input.flags } } : base;
  return {
    ok: true,
    type: "session.create",
    viaResume: false,
    body: (commandId, dims) => ({ command_id: commandId, task_id: input.taskId, agent_id: input.agentId, provider: input.provider, provider_options: options.options, ...dims }),
  };
}

type RuntimeKey = { session_id: string; runtime_epoch: number };

/**
 * The session a generic Relaunch resumes (M8 section 6.3): the agent's runtime,
 * or, once that is cleared (an orphaned or ended agent), the session its status
 * names. Null after kairosd refused to resume that session
 * (E_RESUME_NOT_AVAILABLE, recorded as `refusedKey`), so the pane falls back to
 * session.create with the command field.
 */
export function relaunchRuntime(agent: { runtime: RuntimeKey | null; status_runtime?: (RuntimeKey & { runtime_id: string }) | null }, refusedKey: string | null): { runtime: RuntimeKey | null; key: string | null } {
  const last = agent.runtime ?? (agent.status_runtime == null ? null : { session_id: agent.status_runtime.session_id, runtime_epoch: agent.status_runtime.runtime_epoch });
  const key = last === null ? null : `${last.session_id}/${last.runtime_epoch}`;
  return { runtime: key !== null && key === refusedKey ? null : last, key };
}

/**
 * KAI-091 New Agent menu (Focus Queue's provider menu). Codex, Kimi, and
 * Claude (KAI-105) use their adapters, and kairosd finds the installed CLI
 * (KAI-099); Shell uses the generic adapter with a command. Shell shares
 * the "generic" remembered value with Relaunch.
 */
export type LaunchProfile = "codex" | "claude" | "kimi" | "copilot" | "gemini" | "antigravity" | "openrouter" | "grok" | "opencode" | "shell";
export type LaunchProfileSpec = { label: string; provider: LaunchProvider; storageKey: string; defaultField: string; fieldLabel: string; placeholder: string };
export const LAUNCH_PROFILES: Record<LaunchProfile, LaunchProfileSpec> = {
  codex: { label: "Codex", provider: "codex", storageKey: "codex", defaultField: LAUNCH_DEFAULTS.codex, fieldLabel: LAUNCH_FIELD_LABEL.codex, placeholder: LAUNCH_FIELD_PLACEHOLDER.codex },
  claude: { label: "Claude", provider: "claude", storageKey: "claude", defaultField: LAUNCH_DEFAULTS.claude, fieldLabel: LAUNCH_FIELD_LABEL.claude, placeholder: LAUNCH_FIELD_PLACEHOLDER.claude },
  kimi: { label: "Kimi", provider: "kimi", storageKey: "kimi", defaultField: LAUNCH_DEFAULTS.kimi, fieldLabel: LAUNCH_FIELD_LABEL.kimi, placeholder: LAUNCH_FIELD_PLACEHOLDER.kimi },
  copilot: { label: "Copilot", provider: "copilot", storageKey: "copilot", defaultField: LAUNCH_DEFAULTS.copilot, fieldLabel: LAUNCH_FIELD_LABEL.copilot, placeholder: LAUNCH_FIELD_PLACEHOLDER.copilot },
  gemini: { label: "Gemini", provider: "gemini", storageKey: "gemini", defaultField: LAUNCH_DEFAULTS.gemini, fieldLabel: LAUNCH_FIELD_LABEL.gemini, placeholder: LAUNCH_FIELD_PLACEHOLDER.gemini },
  openrouter: { label: "OpenRouter (Ori)", provider: "openrouter", storageKey: "openrouter", defaultField: LAUNCH_DEFAULTS.openrouter, fieldLabel: LAUNCH_FIELD_LABEL.openrouter, placeholder: LAUNCH_FIELD_PLACEHOLDER.openrouter },
  grok: { label: "Grok", provider: "grok", storageKey: "grok", defaultField: LAUNCH_DEFAULTS.grok, fieldLabel: LAUNCH_FIELD_LABEL.grok, placeholder: LAUNCH_FIELD_PLACEHOLDER.grok },
  opencode: { label: "OpenCode", provider: "opencode", storageKey: "opencode", defaultField: LAUNCH_DEFAULTS.opencode, fieldLabel: LAUNCH_FIELD_LABEL.opencode, placeholder: LAUNCH_FIELD_PLACEHOLDER.opencode },
  antigravity: { label: "Antigravity", provider: "antigravity", storageKey: "antigravity", defaultField: LAUNCH_DEFAULTS.antigravity, fieldLabel: LAUNCH_FIELD_LABEL.antigravity, placeholder: LAUNCH_FIELD_PLACEHOLDER.antigravity },
  shell: { label: "Shell", provider: "generic", storageKey: "generic", defaultField: LAUNCH_DEFAULTS.generic, fieldLabel: LAUNCH_FIELD_LABEL.generic, placeholder: LAUNCH_FIELD_PLACEHOLDER.generic },
};
/**
 * The providers the sheets offer. KAI-218: Antigravity takes Gemini CLI's place, since Google serves
 * personal accounts only there. Gemini stays a provider for running agents, schedules and the CLI.
 */
export const LAUNCH_PROFILE_ORDER: readonly LaunchProfile[] = ["codex", "claude", "kimi", "copilot", "antigravity", "openrouter", "opencode", "shell"];
const PROFILE_KEY = "kairos.launch.profile";

export function rememberedProfileField(profile: LaunchProfile): string {
  const spec = LAUNCH_PROFILES[profile];
  try { return globalThis.localStorage?.getItem(fieldKey(spec.storageKey)) ?? spec.defaultField; }
  catch { return spec.defaultField; }
}
export function rememberProfileField(profile: LaunchProfile, value: string): void {
  rememberField(LAUNCH_PROFILES[profile].storageKey, value);
}
/** The provider the split button's main half launches: the last one used on this device, Codex first [MP]. */
export function rememberedProfile(): LaunchProfile {
  try {
    const value = globalThis.localStorage?.getItem(PROFILE_KEY);
    // A device that last launched Gemini starts at the provider that took its place.
    return value === "gemini" ? "antigravity" : isLaunchProfile(value) ? value : "codex";
  } catch { return "codex"; }
}
export function rememberProfile(profile: LaunchProfile): void {
  try { globalThis.localStorage?.setItem(PROFILE_KEY, profile); } catch { /* per-device convenience only */ }
}
/** provider and provider_options for one New Agent launch, or the message shown instead of sending. */
export function profileLaunch(profile: LaunchProfile, field: string): { ok: true; provider: LaunchProvider; options: Record<string, unknown> } | { ok: false; message: string } {
  const spec = LAUNCH_PROFILES[profile];
  const options = launchOptions(spec.provider, field);
  return options.ok ? { ok: true, provider: spec.provider, options: options.options } : options;
}

/** M16 section 5 row messages for a failed session.create. */
export function launchFailureMessage(message: string): string {
  if (message.includes("E_INVALID_ARGUMENT") && /several|repositories/i.test(message)) return "This project has several repositories. Turn off Own worktree and pick a folder, or launch from the CLI and name one.";
  if (message.includes("E_INVALID_ARGUMENT") && /no repository/i.test(message)) return "This project has no repository. Add one first.";
  if (message.includes("E_TASK_CLOSED")) return "This task just closed.";
  return message;
}

export function isLaunchProfile(value: unknown): value is LaunchProfile {
  return value === "codex" || value === "claude" || value === "kimi" || value === "copilot" || value === "gemini" || value === "antigravity" || value === "openrouter" || value === "grok" || value === "opencode" || value === "shell";
}

// ---------------------------------------------------------------------------
// KAI-099: Focus Queue's launch options (TaskCreatorView.swift AgentLaunchOptions),
// shared by the New Task and New Agent sheets: model, effort, and "Start the agent
// with this prompt" per profile. Model and effort ride each CLI's own flags in
// provider_options.argv, so Relaunch and resume keep them. The first prompt rides
// provider_options.start_args, which kairosd appends on a fresh launch only and
// never replays on resume or relaunch (M8 section 3.6 and the launch rows).

/**
 * The built-in models per profile. KAI-242: menus use modelChoices() below, which prefers the installed
 * CLI's own list; these show only until it answers, or when it cannot. The models, as dropdowns (KAI-099, the maintainer 2026-11-30). Sources, checked
 * 2026-11-30 (Codex 2026-12-16, KAI-242): Codex from codex-cli 0.177.4's own catalog (~/.codex/models_cache.json, visibility
 * "list", with each model's supported_reasoning_levels); Claude from Focus Queue's active model
 * list (claude --effort: low, medium, high, xhigh, max); Kimi from Kimi Code's config.toml models,
 * with Focus Queue's labels (thinking effort low, high, max through KIMI_MODEL_THINKING_EFFORT).
 * KAI-184 (the maintainer, 2026-12-10): no "" (the CLI's own configured default) choice: every launch names
 * its model, because agents launched on the CLI default faulted.
 */
const CODEX_FULL = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
const CODEX_LUNA = ["low", "medium", "high", "xhigh", "max"] as const;
export const MODEL_CHOICES: Record<LaunchProfile, readonly ModelChoice[]> = {
  codex: [
    { label: "GPT-6.3 Astra", model: "gpt-6.3-astra", efforts: [...CODEX_FULL, "persistent"] },
    { label: "GPT-6.2 Astra", model: "gpt-6.2-astra", efforts: CODEX_FULL },
    { label: "GPT-6.2 Sol", model: "gpt-6.2-sol", efforts: CODEX_FULL },
    { label: "GPT-6.1 Terra", model: "gpt-6.1-terra", efforts: CODEX_FULL },
    { label: "GPT-6.1 Sol", model: "gpt-6.1-sol", efforts: CODEX_FULL },
    { label: "GPT-6 Astra", model: "gpt-6-astra", efforts: CODEX_FULL },
    { label: "GPT-6 Sol", model: "gpt-6-sol", efforts: CODEX_FULL },
    { label: "GPT-6 Luna", model: "gpt-6-luna", efforts: CODEX_LUNA },
    { label: "GPT-5.6 Sol", model: "gpt-5.6-sol", efforts: CODEX_FULL },
    { label: "GPT-5.6 Terra", model: "gpt-5.6-terra", efforts: CODEX_FULL },
    { label: "GPT-5.6 Luna", model: "gpt-5.6-luna", efforts: CODEX_LUNA },
  ],
  claude: [
    { label: "Fable 5.2", model: "claude-fable-5-2" },
    { label: "Fable 5.1", model: "claude-fable-5-1" },
    { label: "Opus 5.5", model: "claude-opus-5-5" },
    { label: "Sonnet 5.5", model: "claude-sonnet-5-5" },
    { label: "Haiku 5.5", model: "claude-haiku-5-5" },
    { label: "Fable 5", model: "claude-fable-5" },
    { label: "Opus 5", model: "claude-opus-5" },
    { label: "Sonnet 5", model: "claude-sonnet-5" },
    { label: "Haiku 4.5", model: "claude-haiku-4-5" },
    { label: "Fable (latest)", model: "fable" },
    { label: "Opus (latest)", model: "opus" },
    { label: "Sonnet (latest)", model: "sonnet" },
    { label: "Haiku (latest)", model: "haiku" },
  ],
  kimi: [
    { label: "K3.1 Pro", model: "kimi-code/k3.1-pro" },
    { label: "K3.1 Pro Highspeed", model: "kimi-code/k3.1-pro-highspeed" },
    { label: "K3", model: "kimi-code/k3" },
    { label: "K3-256k", model: "kimi-code/k3-256k" },
    { label: "K2.8 Preview", model: "kimi-code/kimi-for-coding" },
    { label: "K2.7 Code Highspeed", model: "kimi-code/kimi-for-coding-highspeed" },
  ],
  // Installed CLI native catalog, including per-model efforts; Auto stays the router.
  copilot: COPILOT_MODEL_CHOICES,
  // KAI-218: Gemini CLI 0.73.0's accepted ids and aliases (gemini-models.ts); Auto is the start.
  gemini: GEMINI_MODEL_CHOICES,
  // KAI-218: Antigravity CLI's documented models (antigravity-models.ts).
  antigravity: ANTIGRAVITY_MODEL_CHOICES,
  // KAI-344: a pick from OpenRouter's public list (openrouter-models.ts).
  openrouter: OPENROUTER_MODEL_CHOICES,
  grok: GROK_MODEL_CHOICES,
  opencode: OPENCODE_MODEL_CHOICES,
  shell: [],
};

/** The models a profile's menus offer: the installed CLI's own list (KAI-242), else the built-in one. */
export function modelChoices(profile: LaunchProfile): readonly ModelChoice[] {
  return liveModels()[profile] ?? MODEL_CHOICES[profile];
}
/** A model's menu label, also for a model the CLI no longer lists; undefined for one never listed. */
export function modelChoiceLabel(profile: LaunchProfile, model: string): string | undefined {
  return (modelChoices(profile).find((c) => c.model === model) ?? MODEL_CHOICES[profile].find((c) => c.model === model))?.label;
}

/** What each profile's CLI accepts. `efforts` is the list when no model (or one without its own list) is chosen. */
export type ProfileCaps = { efforts: readonly string[] | null; prompt: boolean; note: string | null };
export const PROFILE_CAPS: Record<LaunchProfile, ProfileCaps> = {
  // codex-cli 0.165: -m, -c model_reasoning_effort, positional [PROMPT].
  codex: { efforts: CODEX_LUNA, prompt: true, note: null },
  // claude --help: --model, --effort, positional prompt.
  claude: { efforts: ["low", "medium", "high", "xhigh", "max"], prompt: true, note: null },
  // kimi --help: -m; effort through KIMI_MODEL_THINKING_EFFORT; its only prompt flag, -p, runs one prompt and exits,
  // so the prompt stays out of argv and the agent's terminal pastes it once Kimi's input box shows (first-prompt.ts).
  kimi: { efforts: ["low", "high", "max"], prompt: true, note: null },
  copilot: { efforts: [], prompt: true, note: "Copilot model access follows your account and organization policy. Auto lets Copilot route each request." },
  // gemini --help: -m/--model, no effort flag; -i/--prompt-interactive runs the first prompt and stays interactive.
  gemini: { efforts: [], prompt: true, note: "Gemini CLI serves Gemini Code Assist Standard or Enterprise, Vertex AI and paid Gemini API keys, not personal Google accounts (free, AI Pro or Ultra) since 2026-06-18. Auto lets Gemini CLI pick a model per request." },
  // agy --help: --model, --effort; -i/--prompt-interactive runs the first prompt and stays interactive.
  openrouter: { efforts: [], prompt: true, note: "Sign in once with ori login. Ori Code never asks before it runs a command or edits a file. OpenRouter bills each request to your credits." },
  grok: { efforts: [], prompt: true, note: "Sign in to Grok once (grok login). API-key route verified against local stub; signed-in daemon route live QA (L1–L4) pending." },
  opencode: { efforts: [], prompt: true, note: "Connect OpenRouter (opencode auth login or /connect) or use available free models. Free quota may be limited." },
  antigravity: { efforts: [], prompt: true, note: "Sign in to Antigravity once in the walkthrough first. Models and limits follow your Google plan; Antigravity uses another model when yours doesn't include the one you pick." },
  shell: { efforts: null, prompt: false, note: "Shell opens your login shell in the agent's worktree; the prompt is not sent to it." },
};

/** The effort levels the chosen model offers, or [] when it has none. There is no "" (CLI default) choice (KAI-184). */
export function effortChoices(profile: LaunchProfile, model: string): readonly string[] {
  const base = PROFILE_CAPS[profile].efforts;
  const own = (modelChoices(profile).find((c) => c.model === model) ?? MODEL_CHOICES[profile].find((c) => c.model === model))?.efforts;
  const supported = own ?? base;
  return supported === null ? [] : supported;
}

/**
 * KAI-184: the model and effort a provider starts at on a device that has never launched it: Codex's
 * own catalog default (models_cache.json priority 1), Opus for Claude, the first Kimi model, Copilot's
 * Auto router, Gemini CLI's Auto, Antigravity's documented default. The sheets remember the last launch after that.
 */
export const LAUNCH_START: Readonly<Record<LaunchProfile, { model: string; effort: string }>> = {
  codex: { model: "gpt-6.1-terra", effort: "medium" },
  claude: { model: "claude-opus-5-5", effort: "medium" },
  kimi: { model: "kimi-code/k3.1-pro", effort: "high" },
  copilot: { model: "auto", effort: "medium" },
  gemini: { model: "auto", effort: "" },
  antigravity: { model: "gemini-4-neon", effort: "medium" },
  openrouter: { model: "openrouter/auto", effort: "" },
  grok: { model: "grok-4.6", effort: "high" },
  opencode: { model: "opencode/deepseek-v4.1-flash-free", effort: "" },
  shell: { model: "", effort: "" },
};

/** The effort a model starts at: `preferred` when the model offers it, else the profile's start effort, else the middle one it offers. */
export function startEffort(profile: LaunchProfile, model: string, preferred?: string | null): string {
  const offered = effortChoices(profile, model);
  if (offered.length === 0) return "";
  if (typeof preferred === "string" && offered.includes(preferred)) return preferred;
  const start = LAUNCH_START[profile].effort;
  return offered.includes(start) ? start : offered[Math.floor((offered.length - 1) / 2)]!;
}

/**
 * Agent permission modes (@kairos/providers permissions.ts; kairosd maps each to the CLI's verified
 * flags). "" leaves the launch to Settings › Agent permissions, so it is never sent.
 */
/** The profile's provider when it has permission modes (Shell has none). */
export const permissionProvider = (profile: LaunchProfile): PermissionProvider | null => (profile === "shell" ? null : profile);

export type LaunchChoices = { model: string; effort: string; includePrompt: boolean; permissions?: PermissionMode | "" };
const choicesKey = (profile: LaunchProfile) => `kairos.launch.${LAUNCH_PROFILES[profile].storageKey}.choices`;
/**
 * Keeps a model only when the dropdown lists it, and an effort only when that model offers it. KAI-184:
 * anything else (an old remembered "" included) becomes the profile's concrete start, never the CLI default.
 */
export function validChoices(profile: LaunchProfile, choices: Partial<LaunchChoices>): LaunchChoices {
  const offered = modelChoices(profile);
  const listed = (model: unknown): model is string => offered.some((c) => c.model === model);
  // KAI-242: a start model the CLI has since dropped gives way to the first one it lists.
  const start = LAUNCH_START[profile].model;
  const model = listed(choices.model) ? choices.model : listed(start) ? start : offered[0]?.model ?? start;
  const effort = startEffort(profile, model, choices.effort);
  const permissions = profile !== "shell" && isProviderPermissionMode(profile, choices.permissions) ? choices.permissions : "";
  return { model, effort, includePrompt: choices.includePrompt !== false, permissions };
}
/** The model, effort, and prompt toggle this device last launched the profile with. */
export function rememberedChoices(profile: LaunchProfile): LaunchChoices {
  return validChoices(profile, savedChoices(profile));
}
function savedChoices(profile: LaunchProfile): Partial<LaunchChoices> {
  try {
    const saved = JSON.parse(globalThis.localStorage?.getItem(choicesKey(profile)) ?? "null") as Partial<LaunchChoices> | null;
    // Permissions are never remembered: each launch starts at the Settings default, so one launch's
    // "Dangerously skip permissions" never carries into the next.
    return saved !== null && typeof saved === "object" ? { ...saved, permissions: "" } : {};
  } catch { return {}; }
}
export function rememberChoices(profile: LaunchProfile, choices: LaunchChoices): void {
  const { permissions: _notRemembered, ...kept } = choices;
  try { globalThis.localStorage?.setItem(choicesKey(profile), JSON.stringify(kept)); } catch { /* per-device convenience only */ }
}

/** The CLI flags a profile's model and effort become (Kimi's effort is an environment variable, not a flag). */
export function choiceFlags(profile: LaunchProfile, choices: LaunchChoices): string[] {
  return modelFlags(profile, validChoices(profile, choices));
}
function modelFlags(profile: LaunchProfile, { model, effort }: { model: string; effort: string }): string[] {
  const flags: string[] = [];
  if (model !== "") flags.push(profile === "claude" || profile === "copilot" || profile === "antigravity" || profile === "openrouter" || profile === "grok" || profile === "opencode" ? "--model" : "-m", model);
  if (effort !== "" && profile === "codex") flags.push("-c", `model_reasoning_effort="${effort}"`);
  if (effort !== "" && (profile === "claude" || profile === "antigravity" || profile === "openrouter" || profile === "grok")) flags.push("--effort", effort);
  if (effort !== "" && profile === "copilot") flags.push("--reasoning-effort", effort);
  return flags;
}

/** The prompt as the CLI's last words; "--" first when it starts with "-", so it is never read as a flag. */
export function promptArgs(prompt: string): string[] {
  const text = prompt.trim();
  if (text === "") return [];
  return text.startsWith("-") ? ["--", text] : [text];
}

/**
 * `firstPrompt`: a prompt the provider cannot take in argv (Kimi). The sheet queues it for the new
 * runtime (first-prompt.ts queueFirstPrompt), and the agent's terminal types it once the TUI is ready.
 */
export type ProfilePlan = { ok: true; provider: LaunchProvider; options: Record<string, unknown>; firstPrompt?: string } | { ok: false; message: string };

/**
 * provider and provider_options for a sheet launch. No binary or command is sent: kairosd runs the
 * installed CLI (services/kairosd/src/launch/resolve-binary.ts) and refuses with an install hint
 * when it is missing. Codex, Kimi, and Claude (KAI-105) use their adapters; Shell opens the login shell. The first prompt rides start_args (fresh launch only),
 * except Kimi's, which returns as `firstPrompt` for the terminal to paste.
 */
export function profilePlan(profile: LaunchProfile, choices: LaunchChoices, prompt: string): ProfilePlan {
  const picked = validChoices(profile, choices);
  const flags = choiceFlags(profile, picked);
  const start = PROFILE_CAPS[profile].prompt && picked.includePrompt ? promptArgs(prompt) : [];
  // A picked permission mode rides provider_options.permissions; "" leaves it to Settings in kairosd.
  const perms = picked.permissions === "" || picked.permissions === undefined ? {} : { permissions: picked.permissions };
  const withStart = (options: Record<string, unknown>) => (start.length === 0 ? { ...options, ...perms } : { ...options, ...perms, start_args: start });
  switch (profile) {
    case "codex": return { ok: true, provider: "codex", options: withStart({ argv: flags }) };
    case "kimi": {
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "kimi", options: { argv: flags, ...(picked.effort === "" ? {} : { effort: picked.effort }), ...perms }, ...(first === "" ? {} : { firstPrompt: first }) };
    }
    case "copilot": {
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "copilot", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: first.startsWith("-") ? [`--interactive=${first}`] : ["-i", first] }) } };
    }
    case "gemini": {
      // KAI-218: -i runs the first prompt and keeps Gemini interactive (domain promptArgs); a prompt that
      // starts with "-" rides --prompt-interactive=, so it is never read as a flag.
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "gemini", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: first.startsWith("-") ? [`--prompt-interactive=${first}`] : ["-i", first] }) } };
    }
    case "antigravity": {
      // KAI-218: agy reads -i's next word whole, a leading "-" included.
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "antigravity", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: ["-i", first] }) } };
    }
    case "openrouter": return { ok: true, provider: "openrouter", options: withStart({ argv: flags }) };
    case "grok": {
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "grok", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: ["--", first] }) } };
    }
    case "opencode": {
      const first = picked.includePrompt ? prompt.trim() : "";
      return { ok: true, provider: "opencode", options: { argv: flags, ...perms, ...(first === "" ? {} : { start_args: ["--prompt", first] }) } };
    }
    case "claude": return { ok: true, provider: "claude", options: withStart({ argv: flags }) };
    case "shell": return { ok: true, provider: "generic", options: { argv: ["/bin/zsh", "-l"] } };
  }
}

/** KAI-191: the plan for a cluster node. kairosd runs an agent here with the node named in its brief, and a terminal on the node. */
export function nodePlan<P extends { options: Record<string, unknown> }>(plan: P, node: string | undefined): P {
  return node === undefined ? plan : { ...plan, options: { ...plan.options, node } };
}

/** What New Task tells the user about where the launch went. */
export function placementNote(placement: Record<string, unknown> | undefined): string | null {
  if (placement === undefined) return null;
  const key = placement["task_key"];
  const title = placement["task_title"];
  if (typeof key !== "string") return null;
  const verb = placement["task_created"] === true ? "Created" : placement["reason"] === "matched-task" ? "Matched to" : "Added to";
  return `${verb} ${key}${typeof title === "string" ? ` · ${title}` : ""}`;
}

/** A task title from a prompt's first nonblank line: the same rule as @kairos/domain placement.ts titleFromPrompt. */
export function titleFromPrompt(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l.length > 0) ?? "";
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  return `${(space >= 40 ? cut.slice(0, space) : cut).replace(/[\s.,;:-]+$/, "")}…`;
}

/**
 * The remembered model and effort flags for a provider's Relaunch (Codex and Kimi; generic resumes its own
 * argv). Relaunch shows no model menu, so a remembered model the CLI no longer lists is kept, never swapped
 * unseen (KAI-242): Codex still runs models it hides, and a retired one fails with the CLI's own message.
 */
export function relaunchFlags(provider: string): string[] {
  if (!(provider === "codex" || provider === "kimi" || provider === "copilot" || provider === "gemini" || provider === "antigravity" || provider === "openrouter" || provider === "grok" || provider === "opencode")) return [];
  const saved = savedChoices(provider);
  const choices = validChoices(provider, saved);
  if (typeof saved.model !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/[\]-]*$/.test(saved.model) || saved.model === choices.model) return modelFlags(provider, choices);
  return modelFlags(provider, { model: saved.model, effort: startEffort(provider, saved.model, saved.effort) });
}

/**
 * session.create for New Task (KAI-099): no task_id, and `placement { project_id, prompt }`, so
 * kairosd routes the launch within the selected project (M8 section 3.6).
 */
export function placedLaunchBody(commandId: string, projectId: string, prompt: string, plan: { provider: string; options: Record<string, unknown> }, dims: { cols: number; rows: number }, choice: PlacementChoice = {}): Record<string, unknown> {
  return { command_id: commandId, agent_id: null, provider: plan.provider, provider_options: plan.options, placement: { project_id: projectId, prompt: prompt.trim(), ...choice }, ...dims };
}

/** KAI-152: where New Task already decided the launch goes: an open task, or a new one (`match` false, so kairosd does not match again). */
export type PlacementChoice = { task_id?: string; match?: false };
/** The open task kairosd's task matching named for a prompt; `join` false means only likely, so the sheet asks. */
export type TaskMatch = { task_id: string; task_key: string; title: string; confidence: number; join: boolean };

/**
 * Asks kairosd which open task a prompt belongs to, creating nothing. Undefined when it could not say (an
 * older kairosd, or a paired phone, whose role may not ask): session.create then matches on its own.
 */
export async function findTaskMatch(bridge: KairosBridge, commandId: string, projectId: string, prompt: string): Promise<TaskMatch | null | undefined> {
  try {
    const body = await bridge.ksp.call("placement.resolve", { command_id: commandId, project_id: projectId, prompt: prompt.trim(), create: false, match: true }) as { placement?: { reason?: string; match?: TaskMatch } };
    if (body.placement === undefined) return undefined;
    // A task key in the prompt already names the task: session.create joins it by that rule.
    return body.placement.reason === "no-task" ? body.placement.match ?? null : undefined;
  } catch {
    return undefined;
  }
}
