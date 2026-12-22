// Request bodies for both the Phase 0 command path and outline 1.7's
// provider launch contract. Provider launches carry no client-selected cwd
// or environment; kairosd provisions the immutable workspace and adapter.
import { isProviderPermissionMode, permissionModes } from "@kairos/domain/agent-permissions";
import { isAbsolute, resolve } from "node:path";
import { isNodeName } from "@kairos/remote";
import { type Parsed, UsageError } from "./args.js";

export type CreateInput = {
  task: string;
  agent: string;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  /** `NAME` takes the value from the CLI's own environment; `NAME=VALUE` is literal. */
  env: string[];
  resumeArgv: string[];
};

export function parseEnv(specs: readonly string[], from: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const spec of specs) {
    const eq = spec.indexOf("=");
    const name = eq === -1 ? spec : spec.slice(0, eq);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`--env needs NAME or NAME=VALUE with a shell variable name, got ${JSON.stringify(spec)}`);
    if (Object.hasOwn(env, name)) throw new UsageError(`--env ${name} given twice`);
    const value = eq === -1 ? from[name] : spec.slice(eq + 1);
    if (value === undefined) throw new UsageError(`--env ${name}: ${name} is not set in this shell`);
    env[name] = value;
  }
  return env;
}

/** The `session.create` body without command_id. */
export function createBody(input: CreateInput, from: NodeJS.ProcessEnv): Record<string, unknown> {
  if (input.argv.length === 0) throw new UsageError("session create needs the command to run after --, such as: kairos session create --task T --agent A -- /bin/zsh -l");
  return {
    cols: input.cols,
    rows: input.rows,
    argv: input.argv,
    cwd: input.cwd,
    env: parseEnv(input.env, from),
    task_id: input.task,
    agent_id: input.agent,
    resume_argv: input.resumeArgv.length > 0 ? input.resumeArgv : null,
  };
}

export type ProviderCreateInput = {
  /** Null with `placement`: kairosd places the launch (KAI-088). */
  task: string | null;
  agent: string | null;
  provider: string;
  argv: string[];
  cols: number;
  rows: number;
  repository?: string | undefined;
  base?: string | undefined;
  binary?: string | undefined;
  codexHome?: string | undefined;
  placement?: { cwd: string; prompt: string; provider_session_id?: string | undefined } | undefined;
  /** KAI-124: the new agent's first prompt (provider_options.start_args: a fresh launch only, never replayed). */
  prompt?: string | undefined;
  permissions?: string | undefined;
  /** KAI-124: the contract role (provider_options.role); omitted, kairosd decides. */
  role?: "engineering" | "orchestrator" | undefined;
  /** KAI-156: provider_options.idle_exit_minutes (`--exit-when-idle N`, `--exit-when-done` = 0). */
  idleExitMinutes?: number | undefined;
  /** KAI-191: provider_options.node, a cluster node's ssh Host alias. */
  node?: string | undefined;
  /** KAI-327: provider_options.worktree and .folder, where a new agent works (environmentFlags). */
  environment?: { worktree?: boolean; folder?: string };
};

/** A prompt as the CLI's last words; "--" first when it starts with "-", so it is never read as a flag (the desktop's promptArgs). */
export function promptArgs(prompt: string, provider?: string): string[] {
  const text = prompt.trim();
  if (text === "") return [];
  if (provider === "copilot" || provider === "gemini" || provider === "antigravity") return ["-i", text];
  if (provider === "grok") return ["--", text];
  if (provider === "opencode") return ["--prompt", text];
  return text.startsWith("-") ? ["--", text] : [text];
}

/** KAI-327: `--worktree`, `--no-worktree`, or `--folder <dir>` as provider options; none leaves it to the project. */
export function environmentFlags(args: Pick<Parsed, "has" | "value">, cwd: string): { worktree?: boolean; folder?: string } {
  const named = ["worktree", "no-worktree", "folder"].filter((flag) => args.has(flag));
  if (named.length > 1) throw new UsageError(`--${named[0]} and --${named[1]} contradict each other`);
  if (args.has("folder")) return { folder: resolve(cwd, args.value("folder")!) };
  return named.length === 0 ? {} : { worktree: args.has("worktree") };
}

/** Provider-owned option shapes from the launch contract; secrets are never options. */
export function providerCreateBody(input: ProviderCreateInput): Record<string, unknown> {
  let options: Record<string, unknown>;
  if (input.provider === "generic") {
    // With a node, no command means a login shell there.
    if (input.argv.length === 0 && input.node === undefined) throw new UsageError("--provider generic needs the command to run after --");
    if (input.binary !== undefined || input.codexHome !== undefined) throw new UsageError("--binary and --codex-home need --provider codex, kimi, or claude");
    options = { argv: input.argv };
  } else if (input.provider === "codex") {
    if (!input.binary || !isAbsolute(input.binary)) throw new UsageError("--provider codex needs --binary with an absolute path");
    options = { binary: input.binary, argv: input.argv, ...(input.codexHome === undefined ? {} : { codex_home: input.codexHome }) };
  } else if (input.provider === "kimi") {
    if (!input.binary || !isAbsolute(input.binary)) throw new UsageError("--provider kimi needs --binary with an absolute path");
    if (input.codexHome !== undefined) throw new UsageError("--codex-home needs --provider codex");
    options = { binary: input.binary, argv: input.argv };
  } else if (input.provider === "claude" || input.provider === "copilot" || input.provider === "gemini" || input.provider === "antigravity" || input.provider === "openrouter" || input.provider === "grok" || input.provider === "opencode") {
    // KAI-105: the Claude adapter. No --binary means the installed Claude Code (kairosd finds it).
    if (input.binary !== undefined && !isAbsolute(input.binary)) throw new UsageError("this provider takes --binary only as an absolute path");
    if (input.codexHome !== undefined) throw new UsageError("--codex-home needs --provider codex");
    options = { ...(input.binary === undefined ? {} : { binary: input.binary }), argv: input.argv };
  } else {
    throw new UsageError(`unsupported --provider ${JSON.stringify(input.provider)}; choose generic, codex, kimi, claude, copilot, gemini, antigravity, openrouter, grok, or opencode`);
  }
  if (input.prompt !== undefined && input.prompt.trim() !== "") options["start_args"] = promptArgs(input.prompt, input.provider);
  if (input.role !== undefined) options["role"] = input.role;
  if (input.permissions !== undefined) {
    if (!isProviderPermissionMode(input.provider, input.permissions)) throw new UsageError(`--permissions for ${input.provider} must be one of ${permissionModes(input.provider).join(", ")}`);
    options["permissions"] = input.permissions;
  }
  // KAI-156: kairosd ends the session once the agent has been idle this long (0: after its first finished turn).
  if (input.idleExitMinutes !== undefined) options["idle_exit_minutes"] = input.idleExitMinutes;
  if (input.node !== undefined) {
    if (!isNodeName(input.node)) throw new UsageError("--node takes a Host name from ~/.ssh/config; kairos node list shows them");
    options["node"] = input.node;
  }
  Object.assign(options, input.environment);
  return {
    ...(input.task === null ? {} : { task_id: input.task }),
    ...(input.placement === undefined ? {} : { placement: input.placement }),
    agent_id: input.agent,
    provider: input.provider,
    provider_options: options,
    cols: input.cols,
    rows: input.rows,
    ...(input.repository === undefined ? {} : { repository_id: input.repository }),
    ...(input.base === undefined ? {} : { base: input.base }),
  };
}
