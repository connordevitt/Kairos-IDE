// Native Grok Build CLI binding (KAI-344). Uses the real provider home; never reads credentials and
// never writes the user's settings, folder trust or sessions.
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GROK_SYSTEM_PROMPT_MAX_BYTES, grokAdapter, grokSessionDir, type GrokLaunchFacts } from "@kairos/providers";
import { probeRun } from "./codex.js";
import { stripJsonComments } from "./gemini.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/** Grok's data folder: `GROK_HOME`, else `~/.grok`. */
export function grokHome(env: Record<string, string | undefined>): string {
  const configured = env["GROK_HOME"];
  if (configured !== undefined && configured !== "" && !isAbsolute(configured)) throw new Error("GROK_HOME must be an absolute path");
  return configured ? resolve(configured) : join(env["HOME"] ?? homedir(), ".grok");
}

/** A regular file's text up to `max` bytes, or null. Nonblocking, so a FIFO never stalls the daemon. */
function readText(path: string, max: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= max ? readFileSync(fd, "utf8") : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const object = (v: unknown): Record<string, unknown> | null => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : null;

export const GROK_CLAUDE_BYPASS_NOTICE = "Your Claude Code settings default to bypassPermissions, and Grok applies that too: this agent runs tools without asking, whatever its permission mode. Run /import-claude in Grok once to stop it.";
export const GROK_CLAUDE_ALLOW_NOTICE = "Grok also applies the allow rules in your Claude Code settings, so tools they cover run without asking.";
export const GROK_SIGNED_OUT_NOTICE = "Grok has no saved sign-in on this computer. Run grok login once in a terminal if this agent asks you to sign in.";

/**
 * Grok reads Claude Code's permission settings, the user's and the trusted worktree's, and no flag or
 * variable turns that off. Kairos can only say so. Read only.
 */
export function grokClaudePermissionNotice(home: string, cwd: string): string | null {
  let allows = false;
  for (const folder of [home, cwd]) for (const name of ["settings.json", "settings.local.json"]) {
    const text = readText(join(folder, ".claude", name), 1_048_576);
    if (text === null) continue;
    let settings: Record<string, unknown> | null = null;
    try { settings = object(JSON.parse(stripJsonComments(text))); } catch { continue; }
    const permissions = object(settings?.["permissions"]);
    if ((permissions?.["defaultMode"] ?? settings?.["defaultMode"]) === "bypassPermissions") return GROK_CLAUDE_BYPASS_NOTICE;
    if (Array.isArray(permissions?.["allow"]) && permissions["allow"].length > 0) allows = true;
  }
  return allows ? GROK_CLAUDE_ALLOW_NOTICE : null;
}

export interface GrokBindingOptions {
  env: Record<string, string | undefined>;
  resolveBinary?: (given: unknown) => string;
}

export function grokBinding(options: GrokBindingOptions): ProviderBinding {
  return { adapter: grokAdapter, async prepare(input) {
    const binary = (options.resolveBinary ?? ((given) => providerBinary("grok", given, options.env)))(input.options["binary"]);
    const home = grokHome(options.env);
    const env: Record<string, string> = { GROK_DISABLE_AUTOUPDATER: "1" };
    for (const k of ["HOME", "PATH"]) if (options.env[k] !== undefined) env[k] = options.env[k]!;
    const probe = await grokAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }) });
    // The pipeline names the recorded session on a resume (shared-file handoff H4); without it the
    // resumed agent keeps its earlier context, and the adapter says so.
    const resumed = (input as { provider_session_id?: string | null }).provider_session_id ?? null;
    const dir = resumed === null ? null : grokSessionDir(home, input.cwd, resumed);
    const saved = dir === null ? null : readText(join(dir, "system_prompt.txt"), GROK_SYSTEM_PROMPT_MAX_BYTES * 2);
    // Presence only: the file is never opened. A key in config.toml signs Grok in without it.
    const signedOut = !existsSync(join(home, "auth.json"));
    const facts: GrokLaunchFacts = { saved_system_prompt: saved, claude_permission_notice: grokClaudePermissionNotice(options.env["HOME"] ?? homedir(), input.cwd), launch_notices: signedOut ? [GROK_SIGNED_OUT_NOTICE] : [] };
    return { entry: probe.entry, version: probe.version, provider_home: home,
      request: { binary, runtime_version: probe.version, ...facts },
      ...(options.env["GROK_HOME"] ? { env: { GROK_HOME: { literal: home } } } : {}) };
  } };
}
