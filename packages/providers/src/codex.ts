// M8 section 7.2: the Codex adapter, v1's only full adapter [MP]. Launch in the assigned worktree,
// capture the conversation id from inside the session, resume by recorded id. Every flag comes
// from its own manifest fact and is added only when that fact is verified (section 7.3 rule 1).
// Codex hooks (the maintainer E2 = B, 2026-11-15): enabled once live tests E1 to E4 passed (2026-11-18) and
// the trust review's mitigations exist (codex-hooks.ts). A launch carries Kairos's hooks only when the
// policy is enabled, the table shape is verified, and the hook client passes its M3 checks; otherwise
// the launch runs without them and says why. Under a gated policy, hook observations are recorded but
// never change state (M8-C14).
import { UUID_V7_PATTERN, isAbsolutePath, makeObservation, type Observation, type StatusSource } from "@kairos/domain";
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
import {
  CODEX_HOOK_TABLE_SHAPE,
  DEFAULT_TMP_ROOTS,
  codexHomeProblem,
  codexHookCommand,
  codexHookShell,
  hookClientProblems,
  timeoutFor,
  type CodexHookDeclaration,
  type CodexHookEvent,
  type WritableRoots,
} from "./codex-hooks.js";
import { gatedValue, gates, hookPolicy, loadManifest, selectEntry, stateMapFor, statusPolicyFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan, type PermissionMode } from "./permissions.js";

/** The 14 hook events of codex 0.165.0, unchanged on 0.177.4 (`codex-rs/hooks/src/lib.rs:29-44`, KAI-026 trust review 2.4). */
export const CODEX_HOOK_EVENTS = [
  "SessionStart",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PreCompact",
  "PostCompact",
  "PreModelRequest",
  "PostModelRequest",
  "Stop",
  "Interrupt",
] as const;

/** Section 11: an `agent.report` body over 64 KiB is refused; hook payloads get the same cap (mitigation M5). */
export const MAX_HOOK_BYTES = 64 * 1024;
const VERSION_OUTPUT = /^codex-cli (\d+\.\d+\.\d+)\s*$/m;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
const reject = (reason: string): Rejection => ({ rejected: true, reason });

/**
 * Flags refused for Codex in any version. A refusal never turns a feature on, so a flag that any
 * reviewed entry lists as forbidden stays refused under an unreviewed version too.
 */
export function knownForbiddenFlags(entries: readonly ManifestEntry[] = loadManifest()): string[] {
  const out = new Set<string>();
  for (const e of entries) if (e.provider === "codex") for (const f of gatedValue(e.launch.forbidden_flags) ?? []) out.add(f);
  return [...out].sort();
}

function forbiddenIn(args: readonly string[], forbidden: readonly string[]): string | null {
  for (const arg of args) for (const flag of forbidden) if (arg === flag || arg.startsWith(`${flag}=`)) return flag;
  return null;
}

/**
 * Kairos flags, each from its own verified fact. Unknown, inferred, or documented facts add nothing.
 * A verified YOLO or bypass permission mode (permissions.ts) replaces the sandbox and approval pair.
 */
function kairosFlags(m: ManifestEntry, cwd: string, permissions?: PermissionMode): string[] {
  const out: string[] = [];
  const cd = gatedValue(m.launch.cwd_flag);
  if (cd !== null) out.push(cd, cwd);
  const perms = permissionPlan(m, permissions, "Codex");
  if (perms.mode !== "ask") {
    out.push(...perms.args);
    const noAlt = gatedValue(m.launch.no_alt_screen_flag);
    if (noAlt !== null) out.push(noAlt);
    return out;
  }
  const sandboxFlag = gatedValue(m.launch.sandbox_flag);
  const mode = gatedValue(m.launch.sandbox_mode);
  const modes = gatedValue(m.sandbox.modes) ?? [];
  if (sandboxFlag !== null && mode !== null && modes.includes(mode)) out.push(sandboxFlag, mode);
  const approvalFlag = gatedValue(m.launch.approval_flag);
  const policy = gatedValue(m.launch.approval_policy);
  if (approvalFlag !== null && policy !== null) out.push(approvalFlag, policy);
  const noAlt = gatedValue(m.launch.no_alt_screen_flag);
  if (noAlt !== null) out.push(noAlt);
  return out;
}

export interface HookPlan {
  args: ArgPart[];
  /** "enabled": this launch carries Kairos hooks. "off": the policy is enabled but a check failed. */
  state: "enabled" | "gated" | "off";
  problems: string[];
}

function roots(req: LaunchRequest): WritableRoots {
  return { worktree: req.cwd, codexHome: req.codex_home ?? "", tmpRoots: [...new Set([...DEFAULT_TMP_ROOTS, ...(req.tmp_roots ?? [])])] };
}

/**
 * Kairos-owned hook definitions for one launch (trust review M1, E1): ONE `-c` flag whose value is an
 * inline table holding every hook and its trust entry, rendered at spawn because the trust hash covers
 * the command and the command holds the hook token. Empty unless the hook policy is enabled, the flag,
 * table shape, and hook map are verified, and the installed hook client passes M3. Status-only (M4):
 * the client exits 0 with empty stdout, with a 2 s timeout (1 s for SessionEnd and Interrupt).
 */
export function hookPlan(m: ManifestEntry, req?: LaunchRequest): HookPlan {
  if (hookPolicy(m) !== "enabled") return { args: [], state: "gated", problems: [] };
  const problems: string[] = [];
  const flag = gatedValue(m.launch.config_flag);
  const shape = gatedValue(m.hooks.config_override_shape);
  const map = gatedValue(m.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states);
  if (flag === null) problems.push("the -c flag is not verified for this Codex version");
  if (shape !== CODEX_HOOK_TABLE_SHAPE) problems.push("the hook table shape is not the verified inline table");
  if (map === null) problems.push("the hook event map is not verified");
  const client = req?.hook_client ?? null;
  if (req === undefined || client === null) problems.push("no installed hook client was inspected at launch");
  else problems.push(...hookClientProblems(client, roots(req)));
  if (problems.length > 0 || req === undefined || client === null || flag === null || map === null) return { args: [], state: "off", problems };
  const events = ["SessionStart", ...Object.keys(map), "SessionEnd"].filter((e, i, all): e is CodexHookEvent => all.indexOf(e) === i && (CODEX_HOOK_EVENTS as readonly string[]).includes(e));
  const command = codexHookCommand({ node: client.node.realpath, script: client.script.realpath, socket: client.socket }, req.session_id, req.runtime_epoch, codexHookShell());
  const table: CodexHookDeclaration[] = events.map((event) => ({ event, command, timeout: timeoutFor(event) }));
  return { args: [{ literal: flag }, { codex_hook_table: table }], state: "enabled", problems: [] };
}

/** The hook arguments alone (see `hookPlan`). */
export const hookArgs = (m: ManifestEntry, req?: LaunchRequest): ArgPart[] => hookPlan(m, req).args;

function expects(m: ManifestEntry, hooks: HookPlan): LaunchSpec["expects"] {
  const policy = statusPolicyFor(m);
  const status = (["hook", "transcript", "process", "heuristic"] as StatusSource[]).filter((s) => policy.sources[s].enabled && (s !== "hook" || hooks.state === "enabled"));
  const identity: string[] = [];
  if (hooks.state === "enabled") identity.push("hook:SessionStart.session_id");
  if (gates(m.identity.rollout_session_meta_is_thread_id) && m.identity.rollout_session_meta_is_thread_id.value === true) identity.push("rollout:session_meta.payload.id");
  return { identity, status };
}

/** A permission mode this entry does not verify, or a bypass that leaves Codex unsandboxed. */
function permissionNotices(m: ManifestEntry, req: LaunchRequest): string[] {
  const perms = permissionPlan(m, req.permissions, "Codex");
  if (perms.notice !== null) return [perms.notice];
  return perms.mode === "bypass" ? ["Permissions are skipped: Codex runs without approvals or a sandbox, so the agent can write anywhere, its CODEX_HOME included."] : [];
}

function notices(m: ManifestEntry, hooks: HookPlan): string[] {
  const out: string[] = [];
  if (hooks.state === "gated") out.push(`Codex hooks are ${m.hooks.kairos_policy.value === "unknown" ? "unknown" : "gated"}: hook observations are recorded and change no state.`);
  if (hooks.state === "off") out.push(`Kairos hooks are off for this launch: ${hooks.problems.join("; ")}. Status comes from the transcript and the process.`);
  if (!gates(m.sandbox.default_mode)) out.push("Codex's default sandbox mode is unknown (live test E6).");
  return out;
}

/** Keep the user's provider home intact; the scoped block is a session-only config override. */
function contextArgs(req: LaunchRequest, m: ManifestEntry): ArgPart[] {
  if (!req.context?.text) return [];
  const flag = gatedValue(m.launch.config_flag);
  const key = gatedValue(m.launch.context_config_key);
  if (flag === null || key === null) return [];
  return [{ literal: flag }, { literal: `${key}=${JSON.stringify(req.context.text)}` }];
}

function runtime(req: LaunchRequest, hooks: HookPlan["state"], problems: string[]): LaunchSpec["runtime"] {
  return { provider: "codex", version: req.runtime_version ?? null, hooks, hook_problems: problems };
}

function genericBehavior(req: LaunchRequest & { binary: string }, extra: string[], notice: string): LaunchSpec {
  return {
    argv: [req.binary, ...extra].map((literal) => ({ literal })),
    cwd: req.cwd,
    env: reportEnvironment(req),
    files: [],
    expects: { identity: [], status: ["process", "heuristic"] },
    notices: [notice, ...(req.permissions !== undefined && req.permissions !== "ask" ? ["Permission modes are not verified for this Codex version, so Kairos adds no permission flags."] : [])],
    runtime: runtime(req, "gated", []),
  };
}

/**
 * `extra` is the user's argv; `start` is `start_args` on a fresh launch (appended last) and empty
 * on a resume, so a resume never re-sends the first prompt (KAI-099 I1). Both pass the same checks.
 */
function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): { binary: string; extra: string[]; start: string[] } | Refusal {
  if (typeof req.binary !== "string" || !isAbsolutePath(req.binary)) return refuse("E_INVALID_ARGUMENT", "Codex launches from a resolved absolute binary path, never a shell function");
  const problem = fresh ? startArgsProblem(req.start_args) : null;
  if (problem !== null) return refuse("E_INVALID_ARGUMENT", problem);
  const extra = req.argv ?? [];
  const start = fresh ? (req.start_args ?? []) : [];
  const forbidden = [...new Set([...knownForbiddenFlags(), ...(gatedValue(m.launch.forbidden_flags) ?? [])])];
  const hit = forbiddenIn([...extra, ...start], forbidden);
  if (hit !== null) return refuse("E_FORBIDDEN_FLAG", `${hit} is forbidden for Codex launches`);
  // M11 (E8), for every Codex launch, hooks or not: the agent must not be able to write Codex's home.
  if (typeof req.codex_home !== "string" || req.codex_home === "") return refuse("E_INVALID_ARGUMENT", "a Codex launch names the realpath of its CODEX_HOME (trust review M11)");
  const home = codexHomeProblem(roots(req), [...extra, ...start]);
  if (home !== null) return refuse("E_LAUNCH_UNSUPPORTED", home);
  return { binary: req.binary, extra, start };
}

export const codexAdapter: ProviderAdapter & { readonly entries: ManifestEntry[] } = {
  provider: "codex",
  entries: loadManifest().filter((e) => e.provider === "codex"),
  get stateMap() {
    const inRange = this.entries[0];
    return inRange ? stateMapFor(inRange) : {};
  },

  async probe(ctx: ProbeContext): Promise<ProbeResult> {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run && !run.timedOut && run.code === 0 ? (VERSION_OUTPUT.exec(run.stdout)?.[1] ?? null) : null;
    const entry = version === null ? null : selectEntry(this.entries, "codex", version, ctx.os);
    if (entry !== null) return { version, entry, matched: true, notice: null };
    const notice =
      version === null
        ? `The Codex version probe ${run?.timedOut ? "timed out" : "failed"}: every capability is unknown, and the agent runs with generic behavior.`
        : `codex-cli ${version} is outside every reviewed range (${this.entries.map((e) => e.version_range).join(", ") || "none"}): every capability is unknown, and the agent runs with generic behavior.`;
    return { version, entry: unknownEntry("codex", version, ctx.os), matched: false, notice };
  },

  launchSpec(req: LaunchRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, true);
    if ("refused" in ok) return ok;
    if (m.adapter !== "full") return genericBehavior({ ...req, binary: ok.binary }, [...ok.extra, ...ok.start], "No reviewed manifest entry covers this Codex version: generic behavior.");
    if (!gates(m.launch.supported) || m.launch.supported.value !== true) return refuse("E_LAUNCH_UNSUPPORTED", "the manifest does not mark this Codex launch supported");
    const hooks = hookPlan(m, req);
    return {
      argv: [{ literal: ok.binary }, ...kairosFlags(m, req.cwd, req.permissions).map((literal) => ({ literal })), ...hooks.args, ...contextArgs(req, m), ...[...ok.extra, ...ok.start].map((literal) => ({ literal }))],
      cwd: req.cwd,
      env: reportEnvironment(req),
      files: [],
      expects: expects(m, hooks),
      notices: [...notices(m, hooks), ...permissionNotices(m, req), ...(req.context?.text && contextArgs(req, m).length === 0 ? ["Scoped context injection is not verified for this Codex version."] : [])],
      runtime: runtime(req, hooks.state, hooks.problems),
    };
  },

  /** Section 6.3: always by the recorded id, never `--last` or the picker. */
  resumeSpec(req: ResumeRequest, m: ManifestEntry): LaunchSpec | Refusal {
    const ok = check(req, m, false);
    if ("refused" in ok) return ok;
    if (m.adapter !== "full" || !gates(m.resume.supported) || m.resume.supported.value !== true || gatedValue(m.resume.by) !== "conversation_id") {
      return refuse("E_RESUME_NOT_AVAILABLE", "resume is not verified for this Codex version");
    }
    const id = req.provider_session_id;
    if (typeof id !== "string" || !UUID.test(id)) return refuse("E_RESUME_NOT_AVAILABLE", "no recorded conversation id");
    if (ok.extra.includes("--last")) return refuse("E_FORBIDDEN_FLAG", "--last is never used; resume names the recorded id");
    const flags = gates(m.resume.argv_template) ? kairosFlags(m, req.cwd, req.permissions) : [];
    const hooks = hookPlan(m, req);
    return {
      argv: [{ literal: ok.binary }, { literal: "resume" }, { literal: id }, ...flags.map((literal) => ({ literal })), ...hooks.args, ...ok.extra.map((literal) => ({ literal }))],
      cwd: req.cwd,
      env: reportEnvironment(req),
      files: [],
      expects: expects(m, hooks),
      notices: [...notices(m, hooks), ...permissionNotices(m, req)],
      runtime: runtime(req, hooks.state, hooks.problems),
      // The first launch's developer_instructions are in the rollout this resumes (KAI-159 evidence).
      context_in_conversation: true,
    };
  },

  /**
   * Trust review mitigation M5: validate, size-cap, and keep only event name, ids, timestamps, and
   * tool name. Prompt, message, and tool I/O text are dropped. The proposed state comes from the
   * hook map only when that map is verified; otherwise the raw event stays visible (rule 6).
   *
   * M5 amendment (KAI-088 decision D1, the maintainer 2026-11-24): the hook client also forwards the user's
   * typed UserPromptSubmit input as `user_prompt` (`user_prompt_truncated` when cut). kairosd's sink
   * peels both off before this function, stores the text under `capture.store_user_prompts`, and
   * feeds it to scoped-data capture (M6). Observations never carry it: this function still drops it.
   */
  normalizeHook(raw: unknown, m: ManifestEntry, binding: ReportBinding): Observation | Rejection {
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(raw) ?? "");
    } catch {
      return reject("not serializable");
    }
    if (bytes > MAX_HOOK_BYTES) return reject(`payload is ${bytes} bytes, over ${MAX_HOOK_BYTES}`);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return reject("not an object");
    const p = raw as Record<string, unknown>;
    const event = p["hook_event_name"];
    if (typeof event !== "string" || !(CODEX_HOOK_EVENTS as readonly string[]).includes(event)) return reject(`unknown hook event ${String(event)}`);
    const thread = p["session_id"];
    if (typeof thread !== "string" || !UUID_V7_PATTERN.test(thread)) return reject("session_id is not a UUIDv7 thread id");
    if (binding.provider_session_id && binding.provider_session_id !== thread) return reject("names a different conversation than the one recorded");
    const stamped = typeof p["kairos_observed_at"] === "number" ? p["kairos_observed_at"] : Number.NaN;
    const observedAt = Number.isFinite(stamped) ? Math.min(stamped, binding.received_at) : binding.received_at;
    const map = gatedValue(m.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states) ?? {};
    const state = Object.hasOwn(map, event) ? map[event]! : null;
    const detail: Record<string, unknown> = { thread_id: thread };
    for (const key of ["turn_id", "tool_name", "source", "agent_type"]) if (typeof p[key] === "string") detail[key] = p[key];
    if (typeof p["agent_id"] === "string") detail["subagent"] = true; // Section 3.4: attaches to the parent agent.
    return makeObservation(
      {
        session_id: binding.session_id,
        runtime_epoch: binding.runtime_epoch,
        source: "hook",
        channel: `codex:hook:${event}`,
        observed_at: observedAt,
        received_at: binding.received_at,
        state,
        provider_state: event,
        ends: event === "Stop" || event === "Interrupt" ? "turn" : event === "SessionEnd" ? "session" : null,
        detail,
      },
      statusPolicyFor(m),
    );
  },
};
