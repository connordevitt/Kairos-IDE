// Native macOS Antigravity CLI, `agy` (KAI-218). Pure specs; the user's settings, trusted folders and
// conversations are never written here.
//
// Everything per launch rides one `--settings` value, which agy never saves: the worktree's trust, the
// permission mode, and a status line command. agy runs that command on every state change with its
// state as JSON, so Kairos's hook client reports working, idle and approval waits from it. agy's own
// hooks need a file in the worktree, the user's home, or a token on disk, so Kairos uses none.
import { isAbsolute, join } from "node:path";
import { ANTIGRAVITY_CONTEXT_FILE, ANTIGRAVITY_CONTEXT_FOLDER, ANTIGRAVITY_RULE_MAX_BYTES } from "@kairos/domain/builtin-agent-instructions";
import { makeObservation } from "@kairos/domain";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type ArgPart, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal, type ResumeRequest } from "./adapter.js";
import { cmdHookProblem, codexHookCommand, DEFAULT_TMP_ROOTS, hookClientProblems, within } from "./codex-hooks.js";
import { gatedValue, hookPolicy, loadManifest, reviewedVersions, selectEntry, stateMapFor, statusPolicyFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan, type PermissionMode } from "./permissions.js";
import { ANTIGRAVITY_CONVERSATION_ID, antigravityTranscriptSource } from "./antigravity-transcript.js";

const SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
// These pick another conversation, replay a prompt, leave the interactive TUI, or override what Kairos's
// own `--settings` and permission flags set.
const FORBIDDEN = new Set(["-c", "--continue", "--conversation", "-r", "--resume", "-i", "--prompt-interactive", "-p", "--print", "--prompt", "--print-timeout", "--input-format", "--output-format", "--json-schema", "--mode", "--dangerously-skip-permissions", "--settings", "--add-dir", "--remote-agent", "--remote-control", "--new-project", "--project", "--log-file", "--server", "--no-server", "--hub", "--hub-port"]);
const VALUES = new Set(["--model", "--effort", "--agent"]);

/** Why a version is refused; the supported versions come from the reviewed manifest entries. */
const unsupported = (version: string | null): string =>
  `Kairos supports Antigravity CLI ${reviewedVersions(loadManifest(), "antigravity", "macos")} on macOS; ${version === null ? "this binary's version could not be read" : `this one is ${version}`}.`;

/**
 * Splits the Kairos context at line ends into parts agy reads whole: it cuts a rule file at 24,000
 * bytes. A single line over the limit stays whole, and agy truncates it.
 */
export function antigravityContextParts(text: string, max = ANTIGRAVITY_RULE_MAX_BYTES): string[] {
  const parts: string[] = [];
  let part = "";
  for (const line of text.split(/(?<=\n)/)) {
    if (part !== "" && Buffer.byteLength(part) + Buffer.byteLength(line) > max) { parts.push(part); part = ""; }
    part += line;
  }
  if (part !== "") parts.push(part);
  return parts;
}

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.adapter !== "full" || gatedValue(m.launch.supported) !== true) return refuse("E_LAUNCH_UNSUPPORTED", unsupported(req.runtime_version ?? null));
  if (typeof req.binary !== "string" || !isAbsolute(req.binary) || req.binary.includes("\0") || typeof req.cwd !== "string" || req.cwd.includes("\0") || !isAbsolute(req.cwd) || !SESSION.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "Antigravity needs an absolute binary/cwd and a valid runtime identity");
  if (req.context && (typeof req.context.text !== "string" || typeof req.context.path !== "string" || !isAbsolute(req.context.path) || req.context.path.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Antigravity context must name an absolute owned file and text");
  if (req.context?.text && req.runtime_dir === undefined) return refuse("E_INVALID_ARGUMENT", "Antigravity context needs an owned runtime folder");
  const dir = req.runtime_dir;
  if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0") || within(dir, req.cwd) || within(req.cwd, dir))) return refuse("E_INVALID_ARGUMENT", "Antigravity context needs an owned absolute folder outside the worktree");
  const extra = req.argv ?? [];
  if (!Array.isArray(extra) || extra.some((a) => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Antigravity argv must be NUL-free strings");
  // Allow reviewed options only: an unknown word could be a subcommand, a prompt or another conversation.
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i]!; const name = a.split("=", 1)[0]!;
    if (FORBIDDEN.has(name)) return refuse("E_FORBIDDEN_FLAG", `${name} is owned by Kairos for Antigravity launches`);
    if (name === "--sandbox") return refuse("E_LAUNCH_UNSUPPORTED", "Antigravity's terminal sandbox is not qualified for Kairos launches");
    if (!VALUES.has(name)) return refuse("E_FORBIDDEN_FLAG", `unreviewed Antigravity argument ${name}`);
    if (!a.includes("=")) { if (!extra[i + 1] || extra[i + 1]!.startsWith("-")) return refuse("E_INVALID_ARGUMENT", `${name} needs a value`); i++; }
  }
  if (fresh) {
    const problem = startArgsProblem(req.start_args);
    if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    const start = req.start_args ?? [];
    if (start.length !== 0 && !(start.length === 2 && start[0] === "-i" && start[1]!.trim() !== "")) return refuse("E_INVALID_ARGUMENT", "Antigravity start_args must be [-i, interactive prompt]");
  }
  return null;
}

/** agy's settings for a mode: each names both keys, so a saved default never widens what the user picked. */
const modeSettings = (mode: PermissionMode): Record<string, string> =>
  mode === "bypass" ? {} : { agentMode: mode === "acceptEdits" ? "accept-edits" : mode === "ask" ? "" : mode, toolPermission: "request-review" };

/** The status line command, with its token still a placeholder, or why this launch has none. */
function statusCommand(req: LaunchRequest, m: ManifestEntry, platform: NodeJS.Platform = process.platform): { command: string | null; problems: string[] } {
  if (hookPolicy(m) !== "enabled") return { command: null, problems: ["the status line channel is not verified for this Antigravity version"] };
  const client = req.hook_client ?? null;
  if (client === null) return { command: null, problems: ["no installed hook client was inspected at launch"] };
  const problems = hookClientProblems(client, { worktree: req.cwd, codexHome: req.runtime_dir ?? req.cwd, tmpRoots: [...DEFAULT_TMP_ROOTS, ...(req.tmp_roots ?? [])] }).map((p) => p.replace("CODEX_HOME", "the runtime folder"));
  if (problems.length > 0) return { command: null, problems };
  const paths = { node: client.node.realpath, script: client.script.realpath, socket: client.socket };
  // Windows: agy runs the status line through cmd.exe and cannot pass quotes (see `cmdPlainWord`).
  if (platform === "win32") {
    const problem = cmdHookProblem(paths, req.session_id);
    if (problem !== null) return { command: null, problems: [problem] };
    return { command: codexHookCommand(paths, req.session_id, req.runtime_epoch, "cmd"), problems: [] };
  }
  return { command: codexHookCommand(paths, req.session_id, req.runtime_epoch), problems: [] };
}

function spec(req: LaunchRequest, m: ManifestEntry, conversation: string | null): LaunchSpec {
  const permissions = permissionPlan(m, req.permissions, "Antigravity");
  const notices = permissions.notice ? [permissions.notice] : [];
  const files: LaunchSpec["files"] = [];
  const dirs: string[] = [];
  if (req.context?.text && req.runtime_dir !== undefined && gatedValue(m.launch.context_file_flag) === "--add-dir") {
    for (const [i, contents] of antigravityContextParts(req.context.text).entries()) {
      const folder = i === 0 ? ANTIGRAVITY_CONTEXT_FOLDER : `${ANTIGRAVITY_CONTEXT_FOLDER}-${i + 1}`;
      files.push({ name: `${folder}/${ANTIGRAVITY_CONTEXT_FILE}`, contents, mode: 0o600 });
      dirs.push(join(req.runtime_dir, folder));
    }
  } else if (req.context?.text) notices.push("Scoped context injection is not verified for this Antigravity version.");
  const status = statusCommand(req, m);
  if (status.command === null) notices.push(`Kairos's status reports are off for this launch: ${status.problems.join("; ")}. Status comes from the transcript and the process.`);
  const standalone = gatedValue(m.launch.standalone);
  // Trust covers the worktree and Kairos's own folders, for this run only.
  const settings = JSON.stringify({ trustedWorkspaces: [req.cwd, ...dirs], ...modeSettings(permissions.mode), ...standalone?.settings,
    ...(status.command === null ? {} : { statusLine: { type: "command", command: status.command, stack_with_default: true } }) });
  const literal = (words: readonly string[]): ArgPart[] => words.map((word) => ({ literal: word }));
  return {
    argv: [
      ...literal([req.binary!, ...(conversation === null ? [] : ["--conversation", conversation]), "--settings"]),
      status.command === null ? { literal: settings } : { with_hook_token: settings },
      ...literal([...(standalone?.flags ?? []), ...dirs.flatMap((dir) => ["--add-dir", dir]), ...permissions.args, ...(req.argv ?? []), ...(conversation === null ? req.start_args ?? [] : [])]),
    ],
    cwd: req.cwd, env: reportEnvironment(req), files,
    expects: { identity: ["hook:status_line.conversation_id", "transcript:conversation_id"], status: [...(status.command === null ? [] : ["hook" as const]), "transcript", "process", "heuristic"] },
    runtime: { provider: "antigravity", version: req.runtime_version ?? null, hooks: status.command === null ? "off" : "enabled", hook_problems: status.problems },
    notices,
  };
}

export const antigravityAdapter: ProviderAdapter = {
  provider: "antigravity",
  get stateMap() { const m = loadManifest().find((e) => e.provider === "antigravity"); return m ? stateMapFor(m) : {}; },
  async probe(ctx) {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = run?.code === 0 && !run.timedOut ? /^(\d+\.\d+\.\d+)\r?\n?$/.exec(run.stdout)?.[1] ?? null : null;
    const entry = selectEntry(loadManifest(), "antigravity", version, ctx.os);
    return { version, entry: entry ?? unknownEntry("antigravity", version, ctx.os), matched: entry !== null, notice: entry ? null : unsupported(version) };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, m, null); },
  resumeSpec(req: ResumeRequest, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !ANTIGRAVITY_CONVERSATION_ID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "Antigravity resume needs the recorded exact conversation UUID");
    return spec(req, m, req.provider_session_id);
  },
  transcriptSource(m) { return gatedValue(m.status_sources.find((s) => s.kind === "transcript")?.available) === true ? antigravityTranscriptSource(m) : null; },
  /**
   * One status line report (hook client KEEP fields). The user can open another conversation in the
   * TUI, so a different id is recorded, not refused: the token already binds the report to this
   * runtime. It carries no turn end: "idle" also follows a cancel or an error, which the transcript
   * may not record, and it needs no second source.
   */
  normalizeHook(raw, m, binding) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { rejected: true, reason: "invalid status report" };
    const p = raw as Record<string, unknown>; const agent = p["agent_state"];
    if (typeof agent !== "string" || !/^[a-z_]{1,32}$/.test(agent)) return { rejected: true, reason: "no agent_state" };
    const id = p["conversation_id"];
    if (id !== undefined && id !== "" && (typeof id !== "string" || !ANTIGRAVITY_CONVERSATION_ID.test(id))) return { rejected: true, reason: "conversation_id is not a UUID" };
    const key = p["tool_confirmation_pending"] === true ? "tool_confirmation_pending" : agent;
    const map = gatedValue(m.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states) ?? {};
    const at = typeof p["kairos_observed_at"] === "number" && Number.isFinite(p["kairos_observed_at"]) ? Math.min(p["kairos_observed_at"], binding.received_at) : binding.received_at;
    return makeObservation({ session_id: binding.session_id, runtime_epoch: binding.runtime_epoch, source: "hook", channel: "antigravity:status_line", observed_at: at, received_at: binding.received_at,
      state: Object.hasOwn(map, key) ? map[key]! : null, provider_state: key, detail: id ? { provider_session_id: id } : {} }, statusPolicyFor(m));
  },
};
