// M8 section 7.2 pattern, KAI-105 (the maintainer 2026-11-30, outline C1 pulled forward): the Claude Code
// adapter. Launches the resolved `claude` binary in the assigned worktree with the user's own
// arguments. Status comes from Kairos-owned hooks that ride ONE `--settings` JSON value (never the
// user's settings files, never a replacement `~/.claude`), from Claude's transcript, from the
// process, and from the heuristic sampler. Every hook is status-only: async (it never blocks a
// turn), exec form (no shell), exit 0, empty stdout (trust review M4). Resume continues the agent's
// latest conversation with `--resume <id>` where the manifest verifies it (KAI-159), else a labeled
// relaunch. Every Kairos flag comes from its own verified manifest fact.
import { isAbsolute } from "node:path";
import { makeObservation, type Observation, type StatusSource } from "@kairos/domain";
import {
  PROBE_TIMEOUT_MS,
  reportEnvironment,
  type ArgPart,
  type LaunchRequest,
  type LaunchSpec,
  type ProbeContext,
  type ProbeResult,
  type ProviderAdapter,
  type Refusal,
  type Rejection,
  type ReportBinding,
  type ResumeRequest,
  startArgsProblem,
} from "./adapter.js";
import { CLAUDE_SESSION_ID, claudeSessionIdFor, claudeTranscriptSource } from "./claude-transcript.js";
import { hookClientProblems, DEFAULT_TMP_ROOTS } from "./codex-hooks.js";
import { RELAUNCH_LABEL } from "./generic.js";
import { hookEventMap, resolveHookRule, type HookEventMap } from "./hook-map.js";
import { HOOK_TOKEN_PLACEHOLDER } from "./placeholders.js";
import { gatedValue, gates, hookPolicy, loadManifest, selectEntry, stateMapFor, statusPolicyFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan } from "./permissions.js";

/** `claude --version` prints `2.1.332 (Claude Code)`. */
const VERSION_OUTPUT = /^(\d+\.\d+\.\d+) \(Claude Code\)\s*$/;
/** Section 11 and mitigation M5: hook payloads over 64 KiB are refused. */
export const MAX_CLAUDE_HOOK_BYTES = 64 * 1024;

/** The hook events Kairos registers (binary 2.1.332). There is no Interrupt event; the transcript covers Esc. */
export const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Notification",
  "Stop",
  "StopFailure",
  "SessionEnd",
] as const;
export type ClaudeHookEvent = (typeof CLAUDE_HOOK_EVENTS)[number];

/** Events that end activity (rule 8). The states come from the manifest's verified map. */
export const CLAUDE_HOOK_ENDS: Readonly<Record<string, "turn" | "session">> = {
  Stop: "turn",
  StopFailure: "turn",
  "PostToolUseFailure[is_interrupt=true]": "turn",
  SessionEnd: "session",
};

/** Notification types that change status; the rest (auth_success, ...) never spawn the client. */
export const CLAUDE_NOTIFICATION_MATCHER = "permission_prompt|elicitation_dialog|idle_prompt";

/**
 * A subagent's own events reach the parent's hooks, including a background subagent's after the
 * parent's turn ended (Focus Queue AgentHookStatus.event). They never move the parent's state,
 * except an approval prompt, which waits on the user whoever asked.
 */
const SUBAGENT_STATEFUL: ReadonlySet<string> = new Set(["PermissionRequest", "Notification"]);

/** Flags that pick or fork a conversation themselves; with any of them Kairos adds no `--session-id`. */
const PICKS_SESSION = ["--session-id", "-r", "--resume", "-c", "--continue", "--fork-session", "--from-pr", "--teleport"];
/** Flags under which Claude skips Kairos's hooks, or replaces its `--settings` (only the last one counts). */
const DISABLES_HOOKS = ["--bare", "--safe-mode", "--settings"];
/** Claude's async hook timeout, seconds. The client gives up after 0.8 s anyway (M4). */
export const CLAUDE_HOOK_TIMEOUT_SECONDS = 2;

/** Claude 2.1 options that take one value (`claude --help`, 2.1.337); `--flag=value` is one word. */
const VALUE_FLAGS = new Set(["--agent", "--agents", "--append-system-prompt", "--append-system-prompt-file", "--autocompact", "--debug-file", "--effort",
  "--environment", "--fallback-model", "--input-format", "--json-schema", "--max-budget-usd", "--model", "-n", "--name", "--output-format", "--permission-mode",
  "--permission-prompts", "--plugin-dir", "--plugin-url", "--remote-control-session-name-prefix", "--session-id", "--setting-sources", "--settings",
  "--system-prompt", "--system-prompt-file", "--system-prompt-snapshot"]);
/** Options that take every following word up to the next option (`<values...>`). */
const VARIADIC_FLAGS = new Set(["--add-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools", "--betas", "--file", "--mcp-config", "--tools"]);
/** Options whose value is optional (`[value]`): like Claude's parser, they take the next word unless it is an option. */
const OPTIONAL_VALUE_FLAGS = new Set(["-r", "--resume", "-d", "--debug", "--cloud", "--from-pr", "--prompt-suggestions", "--remote-control", "--teleport", "-w", "--worktree"]);
/** Never replayed by a resume: they would pick, fork or start another conversation. */
const RESUME_DROPS = new Set(["--session-id", "-r", "--resume", "-c", "--continue", "--fork-session", "--from-pr", "--teleport", "-p", "--print"]);

/**
 * KAI-159: the launch's own arguments as a resume replays them. Options that pick a conversation
 * (`--resume <old id>`, `--session-id`, `--continue`, ...) and every positional word, which Claude
 * takes as a prompt, are dropped, so a resume never re-sends a prompt (an idle agent costs no tokens)
 * and always continues the conversation Kairos names.
 */
export function claudeResumeArgs(args: readonly string[]): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  const isOption = (word: string | undefined) => word !== undefined && word.startsWith("-") && word !== "-";
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === "--") {
      dropped.push(...args.slice(i)); // Everything after `--` is positional: a prompt.
      break;
    }
    if (!isOption(word)) {
      dropped.push(word);
      continue;
    }
    const name = word.includes("=") ? word.slice(0, word.indexOf("=")) : word;
    const group = [word];
    if (!word.includes("=")) {
      if (VALUE_FLAGS.has(name) && i + 1 < args.length) group.push(args[++i]!);
      else if (OPTIONAL_VALUE_FLAGS.has(name) && i + 1 < args.length && !isOption(args[i + 1])) group.push(args[++i]!);
      else if (VARIADIC_FLAGS.has(name)) while (i + 1 < args.length && !isOption(args[i + 1]) && args[i + 1] !== "--") group.push(args[++i]!);
    }
    (RESUME_DROPS.has(name) ? dropped : kept).push(...group);
  }
  return { kept, dropped };
}

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
const reject = (reason: string): Rejection => ({ rejected: true, reason });

const hasFlag = (args: readonly string[], flags: readonly string[]): string | null => {
  for (const arg of args) for (const flag of flags) if (arg === flag || arg.startsWith(`${flag}=`)) return flag;
  return null;
};

/** The adapter's hook map: states from the manifest's verified hook map, `ends` from this file. */
export function claudeHookMap(m: ManifestEntry): HookEventMap {
  return hookEventMap(gatedValue(m.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states), CLAUDE_HOOK_ENDS);
}

export interface ClaudeHookPlan {
  args: ArgPart[];
  state: "enabled" | "gated" | "off";
  problems: string[];
}

/**
 * Claude's `--settings` value: `disableAllHooks: false` (the user's own settings may turn hooks off;
 * this re-enables them for this agent only), per-plugin overrides, and one async exec-form command
 * hook per status event. The token stays the `${KAIROS_HOOK_TOKEN}` placeholder here.
 */
export function claudeHookSettings(client: { node: string; script: string; socket: string }, sessionId: string, runtimeEpoch: number, pluginOverrides: Readonly<Record<string, boolean>> = {}, extra: Readonly<Record<string, unknown>> = {}): string {
  const handler = {
    type: "command",
    command: client.node,
    args: [client.script, "--socket", client.socket, "--token", HOOK_TOKEN_PLACEHOLDER, "--session", sessionId, "--epoch", String(runtimeEpoch)],
    async: true,
    timeout: CLAUDE_HOOK_TIMEOUT_SECONDS,
  };
  const hooks: Record<string, unknown[]> = {};
  for (const event of CLAUDE_HOOK_EVENTS) hooks[event] = [{ ...(event === "Notification" ? { matcher: CLAUDE_NOTIFICATION_MATCHER } : {}), hooks: [handler] }];
  return JSON.stringify({ disableAllHooks: false, ...(Object.keys(pluginOverrides).length > 0 ? { enabledPlugins: pluginOverrides } : {}), ...extra, hooks });
}

/** Whether this launch carries Kairos hooks, and why not. Off never fails the launch. */
export function claudeHookPlan(m: ManifestEntry, req: LaunchRequest, userArgs: readonly string[], extraSettings: Readonly<Record<string, unknown>> = {}): ClaudeHookPlan {
  if (hookPolicy(m) !== "enabled") return { args: [], state: "gated", problems: [] };
  const problems: string[] = [];
  const flag = gatedValue(m.launch.config_flag);
  if (flag === null) problems.push("the --settings flag is not verified for this Claude version");
  if (gatedValue(m.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states) === null) problems.push("the hook event map is not verified");
  const blocked = hasFlag(userArgs, DISABLES_HOOKS);
  if (blocked !== null) problems.push(`${blocked} in the launch arguments would drop Kairos's hooks`);
  const facts = req.claude_hooks ?? null;
  if (facts === null || facts.client === null) problems.push("no installed hook client was inspected at launch");
  else {
    problems.push(...facts.problems);
    const tmp = [...DEFAULT_TMP_ROOTS];
    problems.push(...hookClientProblems(facts.client, { worktree: req.cwd, codexHome: facts.home, tmpRoots: tmp }).map((p) => p.replace("CODEX_HOME", "the Claude home")));
  }
  if (problems.length > 0 || facts === null || facts.client === null || flag === null) return { args: [], state: "off", problems: [...new Set(problems)] };
  const settings = claudeHookSettings({ node: facts.client.node.realpath, script: facts.client.script.realpath, socket: facts.client.socket }, req.session_id, req.runtime_epoch, facts.plugin_overrides, extraSettings);
  return { args: [{ literal: flag }, { with_hook_token: settings }], state: "enabled", problems: [] };
}

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): { binary: string; extra: string[]; start: string[] } | Refusal {
  if (typeof req.binary !== "string" || !isAbsolute(req.binary)) return refuse("E_INVALID_ARGUMENT", "Claude launches from a resolved absolute binary path, never a shell function");
  const problem = fresh ? startArgsProblem(req.start_args) : null;
  if (problem !== null) return refuse("E_INVALID_ARGUMENT", problem);
  const extra = req.argv ?? [];
  const start = fresh ? (req.start_args ?? []) : [];
  const hit = hasFlag([...extra, ...start], gatedValue(m.launch.forbidden_flags) ?? []);
  if (hit !== null) return refuse("E_FORBIDDEN_FLAG", `${hit} is forbidden for Claude launches`);
  return { binary: req.binary, extra, start };
}

function expects(m: ManifestEntry, hooks: ClaudeHookPlan, sessionFlag: boolean): LaunchSpec["expects"] {
  const policy = statusPolicyFor(m);
  const status = (["hook", "transcript", "process", "heuristic"] as StatusSource[]).filter((s) => policy.sources[s].enabled && (s !== "hook" || hooks.state === "enabled"));
  const identity: string[] = [];
  if (sessionFlag) identity.push("kairos:--session-id");
  if (hooks.state === "enabled") identity.push("hook:SessionStart.session_id");
  return { identity, status };
}

/**
 * `newConversation`: a fresh launch or a relaunch, both of which start a new Claude conversation.
 * `resumeId`: a resume, which continues that conversation with `--resume <id>` (KAI-159).
 */
function spec(req: LaunchRequest & { binary: string }, m: ManifestEntry, extra: string[], start: string[], newConversation: boolean, notices: string[], resumeId: string | null = null): LaunchSpec {
  const user = [...extra, ...start];
  // Permission mode (permissions.ts): its flags go before the user's own. Bypass also skips Claude's
  // one-time bypass warning through Kairos's --settings value, which would otherwise hold the launch.
  const perms = permissionPlan(m, req.permissions, "Claude");
  const skipWarning = perms.mode === "bypass" ? { skipDangerousModePermissionPrompt: true } : {};
  const hooks = claudeHookPlan(m, req, user, skipWarning);
  const settingsFlag = gatedValue(m.launch.config_flag);
  const ownSettings = perms.mode === "bypass" && hooks.state !== "enabled" && settingsFlag !== null && hasFlag(user, ["--settings"]) === null
    ? [{ literal: settingsFlag }, { literal: JSON.stringify(skipWarning) }] : [];
  const sessionFlag = newConversation && gates(m.identity.conversation_id_sources) && hasFlag(user, PICKS_SESSION) === null;
  const out: string[] = [...notices, ...(perms.notice === null ? [] : [perms.notice])];
  if (hooks.state === "off") out.push(`Kairos hooks are off for this launch: ${hooks.problems.join("; ")}. Status comes from the transcript and the process.`);
  // KAI-124: the launch context rides the verified file flag (the runtime's kairos-context.md), so
  // contracts, data, and the Kairos brief reach Claude without the text entering argv.
  const contextFlag = gatedValue(m.launch.context_file_flag);
  const context = req.context?.text && contextFlag !== null && hasFlag(user, [contextFlag]) === null ? [{ literal: contextFlag }, { literal: req.context.path }] : [];
  if (req.context?.text && context.length === 0) out.push(contextFlag === null ? "Scoped context injection is not verified for this Claude version." : `${contextFlag} in the launch arguments replaces Kairos's launch context.`);
  return {
    argv: [
      { literal: req.binary },
      ...(sessionFlag ? [{ literal: "--session-id" }, { literal: claudeSessionIdFor(req.session_id, req.runtime_epoch) }] : []),
      ...(resumeId !== null ? [{ literal: "--resume" }, { literal: resumeId }] : []),
      ...hooks.args,
      ...ownSettings,
      ...context,
      ...perms.args.map((literal) => ({ literal })),
      ...user.map((literal) => ({ literal })),
    ],
    cwd: req.cwd,
    env: reportEnvironment(req),
    files: [],
    expects: expects(m, hooks, sessionFlag),
    notices: out,
    runtime: { provider: "claude", version: req.runtime_version ?? null, hooks: hooks.state, hook_problems: hooks.problems },
  };
}

function genericBehavior(req: LaunchRequest & { binary: string }, user: string[], notice: string): LaunchSpec {
  return {
    argv: [req.binary, ...user].map((literal) => ({ literal })),
    cwd: req.cwd,
    env: reportEnvironment(req),
    files: [],
    expects: { identity: [], status: ["process", "heuristic"] },
    notices: [notice, ...(req.permissions !== undefined && req.permissions !== "ask" ? [`Permission modes are not verified for this Claude version, so the agent asks before acting.`] : [])],
    runtime: { provider: "claude", version: req.runtime_version ?? null, hooks: "gated", hook_problems: [] },
  };
}

export const claudeAdapter: ProviderAdapter & { readonly entries: ManifestEntry[] } = {
  provider: "claude",
  entries: loadManifest().filter((e) => e.provider === "claude"),
  get stateMap() {
    const inRange = this.entries[0];
    return inRange ? stateMapFor(inRange) : {};
  },

  async probe(ctx: ProbeContext): Promise<ProbeResult> {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run && !run.timedOut && run.code === 0 ? (VERSION_OUTPUT.exec(run.stdout.trim())?.[1] ?? null) : null;
    const entry = version === null ? null : selectEntry(this.entries, "claude", version, ctx.os);
    if (entry !== null) return { version, entry, matched: true, notice: null };
    const notice =
      version === null
        ? `The Claude version probe ${run?.timedOut ? "timed out" : "failed"}: every capability is unknown, and the agent runs with generic behavior.`
        : `Claude Code ${version} is outside every reviewed range (${this.entries.map((e) => e.version_range).join(", ") || "none"}): every capability is unknown, and the agent runs with generic behavior.`;
    return { version, entry: unknownEntry("claude", version, ctx.os), matched: false, notice };
  },

  launchSpec(req: LaunchRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, true);
    if ("refused" in ok) return ok;
    if (m.adapter !== "full") return genericBehavior({ ...req, binary: ok.binary }, [...ok.extra, ...ok.start], "No reviewed manifest entry covers this Claude version: generic behavior.");
    if (!gates(m.launch.supported) || m.launch.supported.value !== true) return refuse("E_LAUNCH_UNSUPPORTED", "the manifest does not mark this Claude launch supported");
    return spec({ ...req, binary: ok.binary }, m, ok.extra, ok.start, true, []);
  },

  /**
   * Section 6.3, KAI-159: where the manifest verifies resume by conversation id, `--resume <id>` with
   * Kairos's usual flags (hooks, context file, permissions) and no prompt; the launch's own
   * conversation options and prompt words are not replayed. Else a labeled relaunch.
   */
  resumeSpec(req: ResumeRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, false);
    if ("refused" in ok) return ok;
    if (m.adapter !== "full") return genericBehavior({ ...req, binary: ok.binary }, ok.extra, RELAUNCH_LABEL);
    const by = gates(m.resume.supported) && m.resume.supported.value === true ? gatedValue(m.resume.by) : null;
    if (by === "relaunch") return spec({ ...req, binary: ok.binary }, m, ok.extra, [], true, [RELAUNCH_LABEL]);
    if (by !== "conversation_id") return refuse("E_RESUME_NOT_AVAILABLE", "resume is not verified for this Claude version");
    const id = req.provider_session_id;
    if (typeof id !== "string" || !CLAUDE_SESSION_ID.test(id)) return refuse("E_RESUME_NOT_AVAILABLE", "no recorded Claude conversation id");
    const { kept, dropped } = claudeResumeArgs(ok.extra);
    const notices = dropped.length === 0 ? [] : [`This resume does not replay ${dropped.length} launch argument${dropped.length === 1 ? "" : "s"} that would pick another conversation or send a prompt.`];
    return spec({ ...req, binary: ok.binary }, m, kept, [], false, notices, id);
  },

  /**
   * Mitigation M5: validate, size-cap, and keep only the event name, ids, the tool name, and the
   * notification type. The proposed state comes from the verified hook map. Claude's own session id
   * may change inside one runtime (`/clear` starts a new conversation and fires SessionStart), so a
   * different id is recorded, not refused: the hook token already binds the report to this runtime.
   */
  normalizeHook(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection {
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(raw) ?? "");
    } catch {
      return reject("not serializable");
    }
    if (bytes > MAX_CLAUDE_HOOK_BYTES) return reject(`payload is ${bytes} bytes, over ${MAX_CLAUDE_HOOK_BYTES}`);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return reject("not an object");
    const p = raw as Record<string, unknown>;
    const event = p["hook_event_name"];
    if (typeof event !== "string" || !(CLAUDE_HOOK_EVENTS as readonly string[]).includes(event)) return reject(`unknown hook event ${String(event)}`);
    const sid = p["session_id"];
    if (typeof sid !== "string" || !CLAUDE_SESSION_ID.test(sid)) return reject("session_id is not a UUID");
    const stamped = typeof p["kairos_observed_at"] === "number" ? p["kairos_observed_at"] : Number.NaN;
    const observedAt = Number.isFinite(stamped) ? Math.min(stamped, binding.received_at) : binding.received_at;
    const subagent = typeof p["agent_id"] === "string" && p["agent_id"] !== "";
    const fields = {
      notification_type: typeof p["notification_type"] === "string" ? p["notification_type"] : undefined,
      tool_name: typeof p["tool_name"] === "string" ? p["tool_name"] : undefined,
      is_interrupt: p["is_interrupt"] === true ? true : undefined,
      // KAI-159: SessionStart[source=resume|clear] is the TUI at its prompt (a resume sends no prompt).
      source: event === "SessionStart" && typeof p["source"] === "string" ? p["source"] : undefined,
    };
    const found = resolveHookRule(claudeHookMap(m), event, fields);
    const counts = !subagent || SUBAGENT_STATEFUL.has(event);
    const detail: Record<string, unknown> = { provider_session_id: sid };
    for (const key of ["tool_name", "notification_type", "source", "agent_type"]) if (typeof p[key] === "string") detail[key] = p[key];
    if (subagent) detail["subagent"] = true;
    if (binding.provider_session_id && binding.provider_session_id !== sid) detail["conversation_changed"] = true;
    // A subagent's event keeps a prefixed raw value, so rule 6's state map cannot map it back.
    const providerState = counts ? (found?.key ?? event) : `subagent:${event}`;
    return makeObservation(
      {
        session_id: binding.session_id,
        runtime_epoch: binding.runtime_epoch,
        source: "hook",
        channel: `claude:hook:${event}`,
        observed_at: observedAt,
        received_at: binding.received_at,
        state: counts ? (found?.rule.state ?? null) : null,
        provider_state: providerState,
        ends: counts ? (found?.rule.ends ?? null) : null,
        detail,
      },
      statusPolicyFor(m),
    );
  },

  transcriptSource(m: ManifestEntry) {
    const source = m.status_sources.find((s) => s.kind === "transcript");
    return source !== undefined && gates(source.available) && source.available.value === true ? claudeTranscriptSource(m) : null;
  },
};
