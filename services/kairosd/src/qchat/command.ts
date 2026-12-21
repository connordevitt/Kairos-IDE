// KAI-130: one QChat turn's provider command and its reply, ported from Focus Queue's chat harness
// (`focus-queue-harness chat --fresh`, which runs `claude -p` or `codex exec` once per message with
// the prompt on stdin). Kairos runs the CLI directly. The turn reaches Kairos only through the
// `kairos` CLI, which connects with the user's own KSP token, so a turn's reach into Kairos is what
// its `kairos` commands allow. Each permission mode maps to the least each provider can enforce:
//
// Copilot uses only the owned kairos_qchat MCP gateway: the same mode-specific command prefixes,
// file readers, task-only edits, and Orchestrator research fetch. Its native builtin/custom tools
// and other MCP tools are excluded regardless of saved approval rules. Native auto/bypass flags
// cannot widen the gateway's authority.
//
//   ask     Claude: dontAsk (headless: only the allowed tools run, nothing prompts) with Read, Glob,
//           Grep, edits under <support>/tasks, and only the `kairos` commands QChat's prompt names
//           (QCHAT_KAIROS_COMMANDS, QCHAT_ORCHESTRATOR_COMMANDS): no cleanup, repository setup, or
//           session termination. No setting sources load, so allow rules and hooks in the user's or
//           the repository's Claude settings cannot widen that. Its `session create` starts only Claude
//           or Codex agents in a QChat turn (KAIROS_QCHAT_CHILD, apps/cli): no command, other binary,
//           or provider arguments.
//           Codex: never asks, in its workspace-write sandbox rooted at the turn folder, with
//           <support>/tasks and <support>/cli writable and network on (the CLI's Unix socket needs it;
//           codex 0.165 has no narrower key). The sandbox limits file writes only: a Codex turn can
//           run any command and reach kairosd with the user's full rights, as Focus Queue's chat could.
//   auto    Claude: auto mode with the same allowed tools; any other command goes to Claude's auto-mode
//           classifier instead of being denied. Codex: the same sandbox rooted at the working folder,
//           so the project's repository is writable too.
//   bypass  Claude: --dangerously-skip-permissions. Codex: --dangerously-bypass-approvals-and-sandbox.
// Claude's other modes (acceptEdits, plan, dontAsk) run as ask: a headless turn cannot prompt.
//
// KAI-165 (the maintainer, 2026-12-07): the Orchestrator runs in bypass by default (qchat.orchestrator.permission,
// null): under ask and auto the sandbox denied many of its `kairos` commands and reads of agents'
// worktrees. The App assistant keeps the provider's permissions.<provider> default.
//
// KAI-154: the allowed `kairos` commands depend on the mode. The App assistant adds settings,
// reports, and project creation; the Orchestrator adds messaging, resuming, and starting agents
// (handoffs and second agents), reading contracts, and web search for "simple research". Claude
// streams its events (`stream-json`), so the panel shows the running turn live; the last line is
// still the result envelope.
import { copilotEnvironment, copilotPrompt, copilotText } from "../core-agents/copilot.js";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { PermissionMode } from "@kairos/providers";
import { QCHAT_LIMITS, type QChatMode, type QChatProvider } from "@kairos/domain/qchat";
import { COPILOT_QCHAT_TOOL_RULES } from "@kairos/domain/builtin-agent-instructions";

export interface QChatCommandInput {
  provider: QChatProvider;
  /** Native Copilot ignores stdin in ordinary -p mode; its complete prompt must be explicit. */
  prompt?: string;
  /** Resolved owned Kairos CLI for the restricted MCP server. */
  kairos?: string;
  /** KAI-154: default assistant. */
  mode?: QChatMode;
  executable: string;
  model: string | null;
  effort: string | null;
  permission: PermissionMode;
  /** The project's repository, or the home folder. */
  cwd: string;
  support: string;
  turnDir: string;
}

export interface QChatCommand {
  argv: string[];
  cwd: string;
}

export const REPLY_FILE = "reply.txt";
export const STDOUT_FILE = "stdout.log";
export const STDERR_FILE = "stderr.log";
export const PROMPT_FILE = "prompt.txt";
export const COPILOT_USAGE_FILE = "usage.json";

/** The `kairos` command prefixes every Claude turn may run outside bypass. */
const QCHAT_BASE_COMMANDS = [
  "kairos --help", "kairos task", "kairos project list", "kairos context read", "kairos data place",
  "kairos session list", "kairos schedule", "kairos workspace inspect", "kairos library list", "kairos library show",
  "kairos vault list", "kairos vault run", "kairos vault request",
] as const;
/** The App assistant's: the base, plus settings, reports, project creation, and agents the user asks for. */
export const QCHAT_KAIROS_COMMANDS = [...QCHAT_BASE_COMMANDS, "kairos project create", "kairos session create", "kairos settings", "kairos report list", "kairos report show"] as const;
/** KAI-154: the Orchestrator's: the base, plus messaging, approving, resuming, and starting agents, and reading contracts. KAI-227: and the other Orchestrators (only All's turns may message them; apps/cli refuses the rest). */
export const QCHAT_ORCHESTRATOR_COMMANDS = [...QCHAT_BASE_COMMANDS, "kairos session create", "kairos session resume", "kairos agent message", "kairos agent approvals", "kairos agent approve", "kairos contract show", "kairos orchestrator", "kairos notify"] as const;

/** Claude's allowed tools outside bypass. Its path rules take `//` for an absolute path. */
export function claudeAllowedTools(support: string, mode: QChatMode = "assistant"): string[] {
  const tasks = `/${join(support, "tasks")}/**`;
  const commands = mode === "orchestrator" ? QCHAT_ORCHESTRATOR_COMMANDS : QCHAT_KAIROS_COMMANDS;
  return ["Read", "Glob", "Grep", ...commands.map((c) => `Bash(${c}:*)`), `Edit(${tasks})`, `Write(${tasks})`, ...(mode === "orchestrator" ? ["WebSearch", "WebFetch"] : [])];
}

/** Provider-specific environment additions for a QChat turn (workspace trust, thinking effort, credential helpers). */
export function qchatProviderEnv(provider: QChatProvider, baseEnv: Record<string, string>, executable: string, effort: string | null): Record<string, string> {
  if (provider === "copilot") return copilotEnvironment(baseEnv, executable);
  if (provider === "kimi") {
    return {
      ...baseEnv,
      KIMI_CODE_TRUST_WORKSPACE: "1",
      ...(effort !== null && effort !== "" ? { KIMI_MODEL_THINKING_EFFORT: effort } : {}),
    };
  }
  return baseEnv;
}

export function qchatCommand(input: QChatCommandInput): QChatCommand {
  const { provider, executable, model, effort, permission, cwd, support, turnDir } = input;
  const mode = input.mode ?? "assistant";
  if (provider === "claude") {
    const argv = [executable, "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config"];
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (permission === "bypass") argv.push("--dangerously-skip-permissions");
    // No user, project, or local settings: their allow rules and hooks would widen the allowed tools.
    else argv.push("--setting-sources", "", "--permission-mode", permission === "auto" ? "auto" : "dontAsk", "--allowedTools", ...claudeAllowedTools(support, mode));
    return { argv, cwd };
  }
  if (provider === "copilot") {
    if (!input.prompt || !input.kairos) throw new Error("Copilot QChat needs its complete prompt and resolved Kairos CLI");
    const names = ["kairos_command", "read_file", "list_files", "search_files", "write_task_file", "edit_task_file", ...(mode === "orchestrator" ? ["web_fetch"] : [])];
    const gateway = { mode, support, cwd, kairos: input.kairos };
    const config = { mcpServers: { kairos_qchat: { type: "local", command: process.execPath,
      args: [fileURLToPath(new URL("./copilot-gateway.js", import.meta.url)), JSON.stringify(gateway)], tools: ["*"] } } };
    // Installed 1.0.121 qualified these full MCP tool names. Other MCP servers and builtins
    // cannot enter the model's visible set, even when user settings broadly allow them.
    const argv = [executable, "--no-auto-update", "--no-custom-instructions", "--disable-builtin-mcps", "--no-ask-user",
      "--output-format", "json", "--stream", "on", "--sync-session=off", "--trust-folder",
      "--available-tools", ...names.map((name) => `mcp:kairos_qchat-${name}`), "--excluded-tools", "builtin:*", "custom:*",
      "--additional-mcp-config", JSON.stringify(config), "--allow-tool", "kairos_qchat", "--usage-output-file", join(turnDir, COPILOT_USAGE_FILE)];
    if (model) argv.push("--model", model);
    if (effort) argv.push("--reasoning-effort", effort);
    if (permission === "bypass") argv.push("--allow-all");
    else if (permission === "auto") argv.push("--assisted-approval");
    argv.push("-p", copilotPrompt(`${input.prompt}\n\n${COPILOT_QCHAT_TOOL_RULES}`));
    return { argv, cwd: turnDir };
  }
  if (provider === "antigravity") {
    if (!input.prompt) throw new Error("Antigravity QChat needs its complete prompt");
    const tasksDir = join(support, "tasks");
    const trustedWorkspaces = cwd === tasksDir ? [cwd] : [cwd, tasksDir];
    const settingsObj: Record<string, unknown> = permission === "bypass"
      ? { trustedWorkspaces }
      : { trustedWorkspaces, agentMode: permission === "acceptEdits" ? "accept-edits" : permission === "auto" || permission === "plan" ? permission : "", toolPermission: "request-review" };
    const argv = [executable, "--output-format", "stream-json", "--disable-slash-commands", "--settings", JSON.stringify(settingsObj)];
    if (model) argv.push("--model", model);
    if (effort) argv.push("--effort", effort);
    if (permission === "bypass") argv.push("--dangerously-skip-permissions");
    else if (permission === "auto") argv.push("--mode", "auto");
    else if (permission === "acceptEdits") argv.push("--mode", "accept-edits");
    else if (permission === "plan") argv.push("--mode", "plan");
    // Attached with `=` so leading `-` prompts are never parsed as flags and flags are never read as the prompt.
    argv.push(`--print=${input.prompt}`);
    return { argv, cwd };
  }
  if (provider === "kimi") {
    if (!input.prompt) throw new Error("Kimi QChat needs its complete prompt");
    // Qualified on Kimi 2.10.1: `--prompt` cannot be combined with `--auto`, `--yolo`, or `--plan`,
    // runs tools directly in non-interactive mode, and accepts `--prompt=<text>` even with a leading `-`.
    // Kimi exits 1 if `--add-dir` names a missing directory, so add `<support>/tasks` only when present.
    // Thinking effort and workspace trust ride qchatProviderEnv (`KIMI_MODEL_THINKING_EFFORT`, `KIMI_CODE_TRUST_WORKSPACE`).
    const argv = [executable, "--output-format", "stream-json"];
    const tasksDir = join(support, "tasks");
    if (tasksDir !== cwd && existsSync(tasksDir)) argv.push("--add-dir", tasksDir);
    if (model) argv.push("-m", model);
    argv.push(`--prompt=${input.prompt}`);
    return { argv, cwd };
  }
  const root = permission === "ask" ? turnDir : cwd;
  const argv = [executable, "-a", "never", "exec", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--color", "never", "--json",
    "-o", join(turnDir, REPLY_FILE), "-C", root];
  if (model) argv.push("-m", model);
  if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
  if (permission === "bypass") argv.push("--dangerously-bypass-approvals-and-sandbox");
  else argv.push("-s", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "--add-dir", join(support, "tasks"), "--add-dir", join(support, "cli"));
  argv.push("-");
  return { argv, cwd: root };
}

export type QChatReply = { ok: true; text: string } | { ok: false; error: string };

const tail = (text: string, chars = 600): string => {
  const flat = text.trim();
  return flat.length > chars ? `…${flat.slice(-chars)}` : flat;
};

const capped = (text: string): string =>
  text.length > QCHAT_LIMITS.replyChars ? `${text.slice(0, QCHAT_LIMITS.replyChars - 80)}\n\n[QChat kept the first ${QCHAT_LIMITS.replyChars - 80} characters of this reply.]` : text;

const exitWords = (code: number | null): string => (code === null ? "" : ` (exit ${code})`);

/**
 * Claude's result envelope: `result` on success; `is_error` or a non-success subtype otherwise. It is
 * the whole `--output-format json` output, or the last `"type":"result"` line of `stream-json`.
 */
export function claudeReply(stdout: string, stderr: string, code: number | null): QChatReply {
  let envelope: Record<string, unknown> | null = null;
  const trimmed = stdout.trim();
  const lines = trimmed.split("\n");
  const resultLine = [...lines].reverse().find((line) => line.startsWith("{") && line.includes('"type":"result"')) ?? "";
  for (const candidate of [resultLine, trimmed, lines.at(-1) ?? ""]) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      // A stream event other than the result (a turn cut off mid-stream) is not a reply.
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) && ((parsed as { type?: unknown }).type ?? "result") === "result") { envelope = parsed as Record<string, unknown>; break; }
    } catch { /* not this candidate */ }
  }
  if (envelope === null) {
    const detail = tail(stderr) || tail(stdout);
    return { ok: false, error: `Claude stopped without a reply${exitWords(code)}${detail ? `: ${detail}` : "."}` };
  }
  const result = typeof envelope["result"] === "string" ? (envelope["result"] as string).trim() : "";
  const failed = envelope["is_error"] === true || (typeof envelope["subtype"] === "string" && envelope["subtype"] !== "success");
  if (failed) {
    const errors = Array.isArray(envelope["errors"]) ? (envelope["errors"] as unknown[]).filter((e) => typeof e === "string").join("; ") : "";
    const detail = result || errors || String(envelope["subtype"] ?? "") || tail(stderr);
    return { ok: false, error: `Claude failed${exitWords(code)}: ${tail(detail)}` };
  }
  if (result === "") return { ok: false, error: "Claude returned an empty reply." };
  return { ok: true, text: capped(result) };
}

/** Codex writes the last message to reply.txt; failures arrive as `error` and `turn.failed` events on stdout. */
export function codexReply(reply: string | null, stdout: string, stderr: string, code: number | null): QChatReply {
  const text = (reply ?? "").trim();
  if (text !== "") return { ok: true, text: capped(text) };
  let error = "";
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      if (event["type"] === "error" && typeof event["message"] === "string") error = event["message"];
      if (event["type"] === "turn.failed") {
        const inner = event["error"] as Record<string, unknown> | undefined;
        if (typeof inner?.["message"] === "string") error = inner["message"];
      }
    } catch { /* a partial line */ }
  }
  const detail = error || tail(stderr);
  return { ok: false, error: `Codex ${detail ? `failed${exitWords(code)}: ${tail(detail)}` : `returned an empty reply${exitWords(code)}.`}` };
}

/**
 * KAI-180: the tokens a turn's provider reported, in @kairos/analytics' accounting: Claude's input
 * leaves out cache reads and writes (they are in `cached`); Codex's input already counts them.
 * `complete` is false when the turn ended before its final report (stopped, or cut off), so the
 * counts are what the provider reported up to then.
 */
export interface QChatTurnUsage {
  input: number;
  output: number;
  cached: number;
  model: string | null;
  complete: boolean;
  /** Claude's own figures, when its result envelope reported them. */
  costUsd: number | null;
  modelTurns: number | null;
}

const tokens = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0);
const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function jsonLines(stdout: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed = record(JSON.parse(line));
      if (parsed !== null) out.push(parsed);
    } catch { /* a partial line */ }
  }
  return out;
}

function claudeUsage(stdout: string): QChatTurnUsage | null {
  const events = jsonLines(stdout);
  const result = [...events].reverse().find((e) => e["type"] === "result" && record(e["usage"]) !== null);
  if (result !== undefined) {
    // The result envelope's usage covers every model call of the turn's tool loop.
    const usage = record(result["usage"])!;
    const byModel = Object.entries(record(result["modelUsage"]) ?? {})
      .map(([name, u]) => ({ name, size: tokens(record(u)?.["inputTokens"]) + tokens(record(u)?.["outputTokens"]) + tokens(record(u)?.["cacheReadInputTokens"]) + tokens(record(u)?.["cacheCreationInputTokens"]) }))
      .sort((a, b) => b.size - a.size);
    const cost = result["total_cost_usd"];
    const turns = result["num_turns"];
    return {
      input: tokens(usage["input_tokens"]), output: tokens(usage["output_tokens"]),
      cached: tokens(usage["cache_read_input_tokens"]) + tokens(usage["cache_creation_input_tokens"]),
      model: byModel[0]?.name ?? null, complete: true,
      costUsd: typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null,
      modelTurns: typeof turns === "number" && Number.isSafeInteger(turns) && turns >= 0 ? turns : null,
    };
  }
  // No result yet: each model call's usage, once per message id (stream-json repeats a message's
  // usage on every content block it streams; the last copy is the fullest).
  const messages = new Map<string, { usage: Record<string, unknown>; model: string | null }>();
  for (const e of events) {
    if (e["type"] !== "assistant") continue;
    const message = record(e["message"]);
    const usage = record(message?.["usage"]);
    if (message === null || usage === null) continue;
    const id = typeof message["id"] === "string" ? message["id"] : `#${messages.size}`;
    messages.set(id, { usage, model: typeof message["model"] === "string" ? message["model"] : null });
  }
  if (messages.size === 0) return null;
  const all = [...messages.values()];
  return {
    input: all.reduce((s, m) => s + tokens(m.usage["input_tokens"]), 0),
    output: all.reduce((s, m) => s + tokens(m.usage["output_tokens"]), 0),
    cached: all.reduce((s, m) => s + tokens(m.usage["cache_read_input_tokens"]) + tokens(m.usage["cache_creation_input_tokens"]), 0),
    model: all.at(-1)?.model ?? null, complete: false, costUsd: null, modelTurns: all.length,
  };
}

function codexUsage(stdout: string): QChatTurnUsage | null {
  const reports = jsonLines(stdout).filter((e) => e["type"] === "turn.completed").map((e) => record(e["usage"])).filter((u): u is Record<string, unknown> => u !== null);
  if (reports.length === 0) return null;
  return {
    input: reports.reduce((s, u) => s + tokens(u["input_tokens"]), 0),
    output: reports.reduce((s, u) => s + tokens(u["output_tokens"]), 0),
    cached: reports.reduce((s, u) => s + tokens(u["cached_input_tokens"]) + tokens(u["cache_write_input_tokens"]), 0),
    model: null, complete: true, costUsd: null, modelTurns: null,
  };
}

function antigravityUsage(stdout: string): QChatTurnUsage | null {
  const events = jsonLines(stdout);
  const init = events.find((e) => e["event"] === "init");
  const initObj = record(init?.["init"]);
  const model = typeof initObj?.["model"] === "string" ? initObj["model"] : null;
  const resultEvent = [...events].reverse().find((e) => e["event"] === "result");
  const result = record(resultEvent?.["result"]);
  const resultUsage = record(result?.["usage"]);
  if (result !== null && resultUsage !== null) {
    const turns = result["num_turns"];
    return {
      input: tokens(resultUsage["input_tokens"]),
      output: tokens(resultUsage["output_tokens"]),
      cached: tokens(resultUsage["cache_read_tokens"]),
      model,
      complete: result["status"] === "SUCCESS",
      costUsd: null,
      modelTurns: typeof turns === "number" && Number.isSafeInteger(turns) && turns >= 0 ? turns : null,
    };
  }
  const steps = events
    .filter((e) => e["event"] === "step_update")
    .map((e) => record(e["step_update"]))
    .filter((s): s is Record<string, unknown> => s !== null && s["step_type"] === "agent_response" && s["state"] === "DONE" && record(s["usage"]) !== null);
  if (steps.length === 0) return null;
  return {
    input: steps.reduce((sum, s) => sum + tokens(record(s["usage"])?.["input_tokens"]), 0),
    output: steps.reduce((sum, s) => sum + tokens(record(s["usage"])?.["output_tokens"]), 0),
    cached: steps.reduce((sum, s) => sum + tokens(record(s["usage"])?.["cache_read_tokens"]), 0),
    model,
    complete: false,
    costUsd: null,
    modelTurns: steps.length,
  };
}

/** KAI-180 / KAI-301: the usage a turn's stdout reports, or null when the provider reported none. */
export function qchatTurnUsage(provider: QChatProvider, stdout: string): QChatTurnUsage | null {
  // KAI-148 merge: Copilot's provider usage comes from its own usage file (service.ts collect), never stdout.
  if (provider === "copilot" || provider === "kimi") return null;
  if (provider === "antigravity") return antigravityUsage(stdout);
  return provider === "claude" ? claudeUsage(stdout) : codexUsage(stdout);
}

/** Complete native Copilot stream; an exit failure or truncated stream never becomes success. */
export function copilotReply(stdout: string, stderr: string, code: number | null): QChatReply {
  if (code !== null && code !== 0) return { ok: false, error: `Copilot failed${exitWords(code)}${tail(stderr) ? `: ${tail(stderr)}` : "."}` };
  try { return { ok: true, text: capped(copilotText(stdout, false)) }; }
  catch (error) { return { ok: false, error: `${error instanceof Error ? error.message : "Copilot returned no reply"}${tail(stderr) ? `: ${tail(stderr)}` : ""}` }; }
}

/** Antigravity `agy --output-format stream-json` result envelope. */
export function antigravityReply(stdout: string, stderr: string, code: number | null): QChatReply {
  const events = jsonLines(stdout);
  const resultEvent = [...events].reverse().find((e) => e["event"] === "result");
  const result = record(resultEvent?.["result"]);
  if (result === null) {
    const detail = tail(stderr) || tail(stdout);
    return { ok: false, error: `Antigravity stopped without a reply${exitWords(code)}${detail ? `: ${detail}` : "."}` };
  }
  const response = typeof result["response"] === "string" ? result["response"].trim() : "";
  const errorText = typeof result["error"] === "string" ? result["error"].trim() : "";
  if (result["status"] !== "SUCCESS" || errorText !== "" || (code !== null && code !== 0)) {
    const detail = errorText || response || tail(stderr) || String(result["status"] ?? "");
    return { ok: false, error: `Antigravity failed${exitWords(code)}${detail ? `: ${tail(detail)}` : "."}` };
  }
  if (response === "") return { ok: false, error: "Antigravity returned an empty reply." };
  return { ok: true, text: capped(response) };
}

function kimiContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (record(block)?.["type"] === "text" && typeof record(block)?.["text"] === "string" ? record(block)!["text"] as string : ""))
      .filter((s) => s !== "")
      .join("\n");
  }
  return "";
}

/** Kimi `kimi --output-format stream-json` NDJSON transcript: last non-empty assistant content. */
export function kimiReply(stdout: string, stderr: string, code: number | null): QChatReply {
  if (code !== null && code !== 0) {
    const plainErrors = stdout.split("\n").filter((line) => !line.startsWith("{") && line.trim() !== "").join("\n");
    const detail = tail(stderr) || tail(plainErrors) || tail(stdout);
    return { ok: false, error: `Kimi failed${exitWords(code)}${detail ? `: ${detail}` : "."}` };
  }
  let reply = "";
  let error = "";
  for (const event of jsonLines(stdout)) {
    if (event["role"] === "assistant") {
      const text = kimiContentText(event["content"]).trim();
      if (text !== "") reply = text;
    } else if (event["role"] === "error" || event["type"] === "error") {
      const msg = typeof event["message"] === "string" ? event["message"] : typeof event["error"] === "string" ? event["error"] : "";
      if (msg !== "") error = msg;
    }
  }
  if (error !== "" && reply === "") return { ok: false, error: `Kimi failed${exitWords(code)}: ${tail(error)}` };
  if (reply !== "") return { ok: true, text: capped(reply) };
  const detail = tail(stderr) || tail(stdout);
  return { ok: false, error: `Kimi stopped without a reply${exitWords(code)}${detail ? `: ${detail}` : "."}` };
}
