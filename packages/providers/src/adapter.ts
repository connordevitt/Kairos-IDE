// M8 section 7.1: the provider adapter interface. An adapter is a pure translation layer: it
// spawns nothing and writes nothing; the coordinator does both through M2 and M5. `probe` takes
// an injected runner, so the adapter itself never starts a process.
import type { Observation, RuntimeState, StatusSource } from "@kairos/domain";
import { renderCodexHookTable, type CodexHookDeclaration, type HookClientFacts, type HookClientPaths } from "./codex-hooks.js";
import { gatedValue, type ManifestEntry, type Os } from "./manifest.js";

/** Values resolve at spawn; a launch spec never holds a secret or a token (section 7.1). */
export type EnvValue = { literal: string } | { secret_ref: string } | { runtime_report_token: true };
/**
 * `with_hook_token` is a template; `${KAIROS_HOOK_TOKEN}` is filled in at spawn and never stored.
 * `codex_hook_table` renders Codex's single `-c` hooks table at spawn: its trust hashes cover the
 * command, which holds the token, so they too exist only at spawn (KAI-026 E1).
 */
export type ArgPart = { literal: string } | { with_hook_token: string } | { codex_hook_table: CodexHookDeclaration[] };
import { HOOK_TOKEN_PLACEHOLDER } from "./placeholders.js";
export { HOOK_TOKEN_PLACEHOLDER };

/** Kairos-owned provider configuration, in `<support>/runtimes/<runtime_id>/` (mode 0700), never a worktree. */
export interface GeneratedFile {
  /** A plain file name, or one plain subfolder and a file name (`gemini/GEMINI.md`, `antigravity/AGENTS.md`). */
  name: string;
  contents: string;
  mode: number;
}

export interface LaunchSpec {
  argv: ArgPart[];
  cwd: string;
  env: Record<string, EnvValue>;
  files: GeneratedFile[];
  expects: { identity: string[]; status: StatusSource[] };
  /**
   * Always present, for the session record (trust review M13): the provider version the probe found,
   * which names the code that runs the agent, its hooks, and its sandbox, and whether Kairos hooks ride
   * this launch. `hooks` is "off" with reasons when the policy is enabled but a launch check failed.
   */
  runtime: { provider: string; version: string | null; hooks: "enabled" | "gated" | "off" | "none"; hook_problems: string[] };
  /** Shown in the agent header: why this launch runs with less than the full adapter. */
  notices: string[];
  /**
   * KAI-159: set when this generation continues a conversation that already holds its launch context,
   * so the spec delivers none (a Codex resume: the first launch's developer_instructions sit in the
   * rollout as a developer message and come back with it). kairosd then writes no kairos-context.md,
   * exports no KAIROS_CONTEXT_FILE, and counts no context characters for this generation.
   */
  context_in_conversation?: true;
}

export interface Refusal {
  refused: true;
  code: "E_LAUNCH_UNSUPPORTED" | "E_FORBIDDEN_FLAG" | "E_RESUME_NOT_AVAILABLE" | "E_INVALID_ARGUMENT";
  reason: string;
}
export interface Rejection {
  rejected: true;
  reason: string;
}

/** KAI-099: the most bytes `start_args` may carry, summed over its UTF-8 words. */
export const START_ARGS_MAX_BYTES = 65_536;

/** Why `start_args` is malformed, or null: an array of NUL-free strings of at most 64 KiB in total. */
export function startArgsProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((a) => typeof a !== "string")) return "start_args must be an array of strings";
  if (value.some((a: string) => a.includes("\0"))) return "start_args must not contain NUL";
  const bytes = value.reduce((n: number, a: string) => n + Buffer.byteLength(a, "utf8"), 0);
  if (bytes > START_ARGS_MAX_BYTES) return `start_args carries ${bytes} bytes; the limit is ${START_ARGS_MAX_BYTES}`;
  return null;
}

export const isRefusal = (value: unknown): value is Refusal => typeof value === "object" && value !== null && (value as Refusal).refused === true;
export const isRejection = (value: unknown): value is Rejection => typeof value === "object" && value !== null && (value as Rejection).rejected === true;

/** Decode launch-only prompt words for context/role selection, without provider control flags. */
export function launchPromptText(provider: string, value: unknown): string | null {
  if (!Array.isArray(value) || value.some(a => typeof a !== "string")) return null;
  const words = provider === "antigravity" ? (value.length === 2 && value[0] === "-i" ? value.slice(1) : [])
    : provider === "copilot" ? (value.length === 2 && value[0] === "-i" ? value.slice(1) : value.length === 1 && value[0]?.startsWith("--interactive=") ? [value[0].slice("--interactive=".length)] : [])
    : provider === "gemini" ? (value.length === 2 && (value[0] === "-i" || value[0] === "--prompt-interactive") ? value.slice(1) : value.length === 1 && value[0]?.startsWith("--prompt-interactive=") ? [value[0].slice("--prompt-interactive=".length)] : [])
    : provider === "opencode" ? (value.length === 2 && value[0] === "--prompt" ? value.slice(1) : value.length === 1 && value[0]?.startsWith("--prompt=") ? [value[0].slice("--prompt=".length)] : [])
    : value.filter(a => a !== "--");
  return words.length === 0 ? null : words.join(" ");
}

export interface LaunchRequest {
  session_id: string;
  runtime_epoch: number;
  /** The agent's assigned worktree (M9). */
  cwd: string;
  /** Generic adapter: the argv to run. Full adapters: extra user arguments, checked against forbidden flags. */
  argv?: string[];
  /**
   * KAI-099 (I1): launch-only arguments, such as the first prompt. A fresh launch appends them
   * after every other argument; a resume or relaunch never sees them, so a prompt is never re-sent.
   */
  start_args?: string[];
  /** The agent permission mode (permissions.ts); absent is "ask". Full adapters map it to verified flags. */
  permissions?: import("./permissions.js").PermissionMode;
  /** Full adapters: the resolved absolute binary, never a shell function (KAI-026 wrapper warning). */
  binary?: string;
  /** The version the probe read (`ProbeResult.version`), recorded on every launch (M13). */
  runtime_version?: string | null;
  /** Copilot, Gemini and Antigravity: the owned runtime folder (`<support>/runtimes/<runtime_id>`), allocated by the launch coordinator. */
  runtime_dir?: string;
  /** Copilot: whether its saved folder trust covers `cwd` (the binding reads it; null when unknown). */
  folder_trusted?: boolean | null;
  /** Gemini: the effective `context.fileName` setting the binding read, or null when unset or unreadable (GEMINI.md). */
  context_file_names?: string[] | null;
  /** Codex: the realpath of the CODEX_HOME the agent gets (M11). Required for a full Codex launch. */
  codex_home?: string;
  /** Codex: realpaths of `/tmp` and `$TMPDIR`; DEFAULT_TMP_ROOTS are always added (M11, M3). */
  tmp_roots?: string[];
  /** Codex and Antigravity (its status line command): the installed hook client, as `inspectHookClient` read it at launch (M3). Absent: no Kairos hooks. */
  hook_client?: HookClientFacts | null;
  /** The coordinator's selected scoped facts, plus their owner-only file outside the worktree. */
  context?: { text: string; path: string };
  /**
   * Generic adapter running Claude Code (KAI-103): the installed hook client, M3-checked at launch.
   * Present: the launch gains `--settings` with one prompt-only UserPromptSubmit command hook that
   * reports the user's typed prompt as role `hook`. Absent: no Kairos hook.
   */
  prompt_hook?: HookClientPaths | null;
  /**
   * Claude adapter (KAI-105): what kairosd read at launch for Kairos's status hooks. `client` is the
   * installed hook client as `inspectHookClient` read it (M3); null turns hooks off. `plugin_overrides`
   * turns off, for this agent only, enabled plugins that declare hooks while the user's settings
   * disable all hooks. `problems` are launch facts that turn hooks off (for example a worktree whose
   * own `.claude` settings declare hooks that `disableAllHooks: false` would wake).
   */
  claude_hooks?: { client: HookClientFacts | null; home: string; plugin_overrides: Record<string, boolean>; problems: string[] } | null;
}

export interface ResumeRequest extends LaunchRequest {
  provider_session_id: string | null;
}

export interface ProbeRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}
export interface ProbeContext {
  os: Os;
  binary: string;
  /** Runs argv with no network and the given timeout; injected by the coordinator. */
  run(argv: string[], options: { timeoutMs: number }): Promise<ProbeRun>;
}
export interface ProbeResult {
  version: string | null;
  entry: ManifestEntry;
  /** False when no entry covers the version: every field unknown, generic behavior (section 7.3 rule 2). */
  matched: boolean;
  notice: string | null;
}

/** Section 7.1: the probe timeout. */
export const PROBE_TIMEOUT_MS = 5_000;

/** Who the observation is from, fixed by the KSP connection's token binding (section 8.4). */
export interface ReportBinding {
  session_id: string;
  runtime_epoch: number;
  received_at: number;
  /** The recorded provider conversation, once bound (section 3.4); a mismatch is refused. */
  provider_session_id?: string | null;
}

/** Only the displayed human input. Kept out of observations and analytics (KAI-088 decision D1). */
export interface TranscriptPrompt {
  provider_session_id: string;
  event_id: string;
  observed_at: number;
  text: string;
  truncated: boolean;
}

export interface TranscriptReader {
  /** Observations from records appended since the last poll. Read-only; never throws on bad lines. */
  poll(now: number): { observations: Observation[]; identity: string | null; problems: string[]; prompts?: TranscriptPrompt[] };
}

/** What kairosd's transcript driver knows about one runtime generation when it locates its file. */
export interface TranscriptContext {
  binding: { session_id: string; runtime_epoch: number };
  /** The agent's worktree (the provider's working directory). */
  cwd: string;
  /** The provider's own data folder as the agent sees it (Claude: `$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  provider_home: string;
  /** When the generation's process started (Unix ms); records written before it are history. */
  spawned_at: number;
  /** Set only when `spawned_at` is a restarted coordinator's resume point: the process's own start. */
  started_at?: number;
  now: number;
  /** The provider conversation the newest hook or the launch named, or null when none is known yet. */
  provider_session_id: string | null;
  /** Explicit recorded Kimi --session target, verified against its durable binding. History stays filtered by spawned_at. */
  resumed_provider_session_id?: string;
}

export type TranscriptLocation = { ok: true; path: string; provider_session_id: string | null } | { ok: false; reason: string };

/**
 * M8 section 7.1's optional transcript reader, as a driver-neutral pair (KAI-105): `locate` finds the
 * file for the generation now, and `open` returns a reader that tails it. kairosd's driver watches the
 * folder, calls `locate` again when the provider conversation changes, and polls the reader on change.
 * Read-only: neither function writes or creates anything.
 */
export interface TranscriptSource {
  /** The folder whose changes mean the file may have grown or appeared, or null when unknown. */
  watchDir(ctx: TranscriptContext): string | null;
  /**
   * Once the file is located, watch `watchDir` with its subfolders (FSEvents on macOS). Kimi (KAI-105): a subagent's approval
   * is logged only in its own folder beside the main agent's, so the watch covers both.
   */
  readonly watchRecursive?: boolean;
  locate(ctx: TranscriptContext): TranscriptLocation;
  open(path: string, ctx: TranscriptContext): TranscriptReader;
}

export interface ProviderAdapter {
  readonly provider: string;
  probe(ctx: ProbeContext): Promise<ProbeResult>;
  launchSpec(req: LaunchRequest, m: ManifestEntry): LaunchSpec | Refusal;
  resumeSpec(req: ResumeRequest, m: ManifestEntry): LaunchSpec | Refusal;
  normalizeHook(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection;
  /** Section 7.1: the transcript source, or null when the manifest does not verify one. */
  transcriptSource?(m: ManifestEntry): TranscriptSource | null;
  stateMap: Readonly<Record<string, RuntimeState>>;
}

/** Section 8.4: the report token and the runtime's identity travel only in the agent's environment. */
export function reportEnvironment(req: { session_id: string; runtime_epoch: number }): Record<string, EnvValue> {
  return {
    KAIROS_REPORT_TOKEN: { runtime_report_token: true },
    KAIROS_SESSION_ID: { literal: req.session_id },
    KAIROS_RUNTIME_EPOCH: { literal: String(req.runtime_epoch) },
  };
}

/** Inherited variables a fresh environment keeps; everything else is dropped (section 7.1). */
export const INHERITED_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TMPDIR", "COLORTERM"];

/**
 * What Windows programs need on top of INHERITED_ENV: where the user's and the system's folders
 * are, and how to run a command. They name places, never secrets. Without USERPROFILE, for one,
 * the Antigravity CLI stops at start ("%userprofile% is not defined"). Windows ignores the case
 * of a variable's name, so these match without case.
 */
export const WINDOWS_INHERITED_ENV = [
  "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
  "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "PROGRAMW6432", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "COMMONPROGRAMW6432", "ALLUSERSPROFILE", "PUBLIC",
  "COMPUTERNAME", "OS", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS",
];

/** Whether a fresh environment keeps `key` from the base environment on `platform`. */
export function inheritsVariable(key: string, platform: NodeJS.Platform = process.platform): boolean {
  if (INHERITED_ENV.includes(key) || key.startsWith("LC_")) return true;
  return platform === "win32" && WINDOWS_INHERITED_ENV.includes(key.toUpperCase());
}

export interface ResolveSecrets {
  reportToken: string;
  hookToken: string;
  secret(ref: string): string;
}

/**
 * Builds the spawn-time argv and environment. The environment starts fresh: it keeps only
 * INHERITED_ENV and `LC_*` from `base` (plus WINDOWS_INHERITED_ENV on Windows), so every inherited `KAIROS_*` and the provider identity
 * variable (`id_in_child_env`, for Codex `CODEX_THREAD_ID`) is gone before the spec's own values.
 * The result holds plaintext tokens: never log it, store it, or put it in a view.
 */
export function resolveLaunch(spec: LaunchSpec, m: ManifestEntry, base: Record<string, string | undefined>, secrets: ResolveSecrets, platform: NodeJS.Platform = process.platform): { argv: string[]; cwd: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const childId = gatedValue(m.identity.id_in_child_env);
  const home = gatedValue(m.launch.home_env);
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || key.startsWith("KAIROS_") || key === childId) continue;
    // KAI-344: OpenCode forwards OPENROUTER_API_KEY only at spawn, never in persisted launch metadata.
    if (inheritsVariable(key, platform) || key === home || (m.provider === "opencode" && key === "OPENROUTER_API_KEY")) env[key] = value;
  }
  for (const [key, value] of Object.entries(spec.env)) {
    env[key] = "literal" in value ? value.literal : "secret_ref" in value ? secrets.secret(value.secret_ref) : secrets.reportToken;
  }
  if (spec.argv.some((part) => !("literal" in part)) && !/^[0-9a-f]{64}$/.test(secrets.hookToken)) throw new Error("the hook token must be 256 bits of lowercase hex");
  const argv = spec.argv.map((part) =>
    "literal" in part ? part.literal : "with_hook_token" in part ? part.with_hook_token.split(HOOK_TOKEN_PLACEHOLDER).join(secrets.hookToken) : renderCodexHookTable(part.codex_hook_table, secrets.hookToken, platform),
  );
  return { argv, cwd: spec.cwd, env };
}

/** The only argv form that may be stored or shown: hook tokens and trust hashes stay placeholders (section 8.4). */
export const storedArgv = (spec: LaunchSpec): string[] =>
  spec.argv.map((part) => ("literal" in part ? part.literal : "with_hook_token" in part ? part.with_hook_token : renderCodexHookTable(part.codex_hook_table, null)));
