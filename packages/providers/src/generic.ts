// M8 section 7.2: the generic PTY adapter. Any argv. No identity, no resume (relaunch only), no
// approvals. Status is `process`, a `heuristic` activity annotation, and, from outline 1.10, the
// agent's own hook-ranked reports through the Kairos CLI with its report token (section 8.4).
import { DEFAULT_STATUS_POLICY, isRuntimeState, makeObservation, type Observation } from "@kairos/domain";
import {
  reportEnvironment,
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
import { codexHookCommand, type HookClientPaths } from "./codex-hooks.js";
import { HOOK_TOKEN_PLACEHOLDER } from "./placeholders.js";
import { gatedValue, gates, loadManifest, selectEntry, statusPolicyFor, unknownEntry, type ManifestEntry } from "./manifest.js";

/** Section 6.3: shown wherever the generic adapter's resume is offered. */
export const RELAUNCH_LABEL = "relaunch: no conversation continuity";

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });

function genericSpec(req: LaunchRequest, notices: string[], fresh: boolean): LaunchSpec | Refusal {
  const argv = req.argv ?? [];
  if (argv.length === 0 || argv.some((a) => typeof a !== "string" || a.includes("\0")) || argv[0] === "") {
    return refuse("E_INVALID_ARGUMENT", "the generic adapter needs a non-empty argv");
  }
  // KAI-099 (I1): start_args ride a fresh launch only; a relaunch reruns argv alone.
  const problem = fresh ? startArgsProblem(req.start_args) : null;
  if (problem !== null) return refuse("E_INVALID_ARGUMENT", problem);
  const start = fresh ? (req.start_args ?? []) : [];
  // KAI-103: Claude's prompt-only hook rides every launch and relaunch (each runtime has its own
  // hook token), after the user's argv and before the launch-only prompt.
  const hook = req.prompt_hook ? [{ literal: "--settings" }, { with_hook_token: claudePromptHookSettings(req.prompt_hook, req.session_id, req.runtime_epoch) }] : [];
  return {
    argv: [...argv.map((literal) => ({ literal })), ...hook, ...start.map((literal) => ({ literal }))],
    cwd: req.cwd,
    env: reportEnvironment(req),
    files: [],
    expects: { identity: [], status: ["process", "heuristic"] },
    notices,
    runtime: { provider: "generic", version: req.runtime_version ?? null, hooks: "none", hook_problems: [] },
  };
}

/** Claude Code's hook timeout is in seconds; the client gives up after 0.8 s (M4). */
export const CLAUDE_PROMPT_HOOK_TIMEOUT_SECONDS = 2;

/**
 * Claude Code's `--settings` JSON with one command hook on UserPromptSubmit (KAI-103). The command
 * is the Codex hook client (packages/providers/hooks/codex-hook-client.mjs): it forwards only the
 * event name, ids, and the typed `prompt` as `user_prompt`, always exits 0, and prints nothing, so it
 * never blocks a prompt or adds context. The token stays the `${KAIROS_HOOK_TOKEN}` placeholder here.
 *
 * KAI-104: `disableAllHooks: false`. A user's `~/.claude/settings.json` may set `disableAllHooks: true`,
 * which otherwise switches this hook off too, so typed prompts reach neither extraction nor live
 * status. Flag-level `--settings` outrank user settings (Focus Queue's own settings file does the
 * same). It turns on only the hooks Claude already loads; the user's own disabled plugins stay off.
 */
export function claudePromptHookSettings(client: HookClientPaths, sessionId: string, runtimeEpoch: number, platform: NodeJS.Platform = process.platform): string {
  // On Windows, Claude Code runs a command string in Git Bash, whose path conversion turns the pipe
  // name `\\.\pipe\…` into `\.\pipe\…`. The exec form (command and args, as claude.ts uses) has no shell.
  const handler = platform === "win32"
    ? { type: "command", command: client.node, args: [client.script, "--socket", client.socket, "--token", HOOK_TOKEN_PLACEHOLDER, "--session", sessionId, "--epoch", String(runtimeEpoch)], timeout: CLAUDE_PROMPT_HOOK_TIMEOUT_SECONDS }
    : { type: "command", command: codexHookCommand(client, sessionId, runtimeEpoch), timeout: CLAUDE_PROMPT_HOOK_TIMEOUT_SECONDS };
  return JSON.stringify({ disableAllHooks: false, hooks: { UserPromptSubmit: [{ hooks: [handler] }] } });
}

export const genericAdapter: ProviderAdapter = {
  provider: "generic",
  stateMap: {},
  async probe(ctx: ProbeContext): Promise<ProbeResult> {
    const entry = selectEntry(loadManifest(), "generic", null, ctx.os) ?? unknownEntry("generic", null, ctx.os);
    return { version: null, entry, matched: entry.reviewed.by_task !== "none", notice: null };
  },
  launchSpec(req: LaunchRequest, _m: ManifestEntry) {
    return genericSpec(req, [], true);
  },
  /** Section 6.3: no conversation to resume, so the same argv runs as a new runtime, labeled. */
  resumeSpec(req: ResumeRequest, _m: ManifestEntry) {
    return genericSpec(req, [RELAUNCH_LABEL], false);
  },
  /**
   * The generic adapter has no Kairos-owned hooks. Its hook-ranked source is the agent's own
   * `agent.report` `observation` body; the body is validated here and never trusted for identity.
   */
  normalizeHook(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection {
    return agentReportObservation(raw, m, binding);
  },
};

/**
 * The hook-ranked source of every adapter without Kairos-owned hooks (generic, kimi): the agent's
 * own `agent.report` `observation` body, validated here and never trusted for identity.
 */
export function agentReportObservation(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection {
  if (typeof raw !== "object" || raw === null) return { rejected: true, reason: "not an object" };
  const body = raw as Record<string, unknown>;
  if (body["kind"] !== "observation") return { rejected: true, reason: "not an observation report" };
  if (body["session_id"] !== binding.session_id || body["runtime_epoch"] !== binding.runtime_epoch) return { rejected: true, reason: "names another session or epoch" };
  const observedAt = typeof body["observed_at"] === "string" ? Date.parse(body["observed_at"]) : Number.NaN;
  if (!Number.isFinite(observedAt)) return { rejected: true, reason: "observed_at is not a time" };
  const state = body["state"] ?? null;
  if (state !== null && (!isRuntimeState(state) || state === "completed")) return { rejected: true, reason: `state ${String(state)} cannot be observed` };
  const providerState = typeof body["provider_state"] === "string" ? body["provider_state"] : null;
  const channel = typeof body["channel"] === "string" && body["channel"] !== "" ? body["channel"] : "ksp:agent.report";
  return makeObservation(
    { session_id: binding.session_id, runtime_epoch: binding.runtime_epoch, source: "hook", channel, observed_at: Math.min(observedAt, binding.received_at), received_at: binding.received_at, state, provider_state: providerState },
    statusPolicyFor(m),
  );
}

/**
 * Section 8.3: the heuristic sampler reads `session.list` every 30 s, only for agents whose best
 * source is `process`, and turns a `head_seq` change into an activity annotation. Never a state.
 */
export function heuristicObservation(binding: { session_id: string; runtime_epoch: number }, previousHeadSeq: number | null, headSeq: number, at: number, policy = DEFAULT_STATUS_POLICY): Observation {
  const activity = previousHeadSeq !== null && headSeq > previousHeadSeq ? "output_recent" : "quiet";
  return makeObservation({ ...binding, source: "heuristic", channel: "pty:head_seq", observed_at: at, activity, detail: { head_seq: headSeq } }, policy);
}

/** What an agent header shows about its adapter (section 7.3 rule 2, section 6.3). */
export interface ProviderView {
  provider: string;
  adapter: "full" | "generic-pty";
  resume: { by: "conversation_id" | "relaunch" | "unknown"; label: string };
  notices: string[];
}

export function providerView(probe: ProbeResult): ProviderView {
  const e = probe.entry;
  const notices = probe.notice ? [probe.notice] : [];
  if (e.adapter === "generic-pty") {
    return { provider: e.provider, adapter: "generic-pty", resume: { by: "relaunch", label: RELAUNCH_LABEL }, notices };
  }
  const by = gates(e.resume.supported) && e.resume.supported.value === true ? (gatedValue(e.resume.by) ?? "unknown") : "unknown";
  return { provider: e.provider, adapter: "full", resume: { by, label: by === "conversation_id" ? "resume this conversation" : by === "relaunch" ? RELAUNCH_LABEL : "resume: unknown" }, notices };
}
