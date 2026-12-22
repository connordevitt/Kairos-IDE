// OpenCode V2 native CLI. Pure translation: the coordinator owns files and process creation.
import { isAbsolute, join } from "node:path";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal } from "./adapter.js";
import { gatedValue, inRange, loadManifest, selectEntry, unknownEntry, type ManifestEntry } from "./manifest.js";
import { opencodeSessionId, OPENCODE_SESSION_ID, opencodeTranscriptSource } from "./opencode-transcript.js";

export const OPENCODE_CONTEXT_FILE = "opencode-context.md";
export const OPENCODE_CONTEXT_DESCRIPTION = "Scoped Kairos rules, identity, facts and signed role contract; refreshed on every launch and resume.";
export const OPENCODE_PERMISSION_MODES = ["ask", "plan", "auto"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
const unsupported = "Kairos supports OpenCode CLI 2.6.6 on macOS; review this binary before launching it.";

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.provider !== "opencode" || m.os !== "macos" || m.adapter !== "full" || gatedValue(m.launch.supported) !== true || !req.runtime_version || !inRange(req.runtime_version, ">=2.6.6 <2.6.7")) return refuse("E_LAUNCH_UNSUPPORTED", unsupported);
  if (!req.binary || !isAbsolute(req.binary) || req.binary.includes("\0") || !isAbsolute(req.cwd) || req.cwd.includes("\0") || !UUID.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "OpenCode requires absolute binary/cwd and a valid runtime identity");
  if (req.context) {
    const dir = req.runtime_dir;
    if (typeof req.context.text !== "string" || typeof req.context.path !== "string" || !isAbsolute(req.context.path) || req.context.path.includes("\0") || !dir || !isAbsolute(dir) || dir.includes("\0") || dir === req.cwd || dir.startsWith(req.cwd + "/") || req.cwd.startsWith(dir + "/")) return refuse("E_INVALID_ARGUMENT", "OpenCode context requires an owned runtime folder outside the worktree");
  }
  if (!(OPENCODE_PERMISSION_MODES as readonly string[]).includes(req.permissions ?? "ask")) return refuse("E_LAUNCH_UNSUPPORTED", "OpenCode supports Ask, Plan and Auto. Accept edits and Bypass have no qualified equivalent; Auto preserves explicit denies.");
  const args = req.argv ?? [];
  if (!Array.isArray(args) || args.some(a => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "OpenCode arguments must be NUL-free strings");
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.split("=", 1)[0] !== "--model") return refuse("E_FORBIDDEN_FLAG", `Unreviewed or Kairos-owned OpenCode argument: ${arg.split("=", 1)[0]}`);
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
    if (!value || value.startsWith("-") || !/^[^\s/]+\/[^\s#]+$/.test(value)) return refuse("E_INVALID_ARGUMENT", "OpenCode --model needs provider/model (variants are not qualified for the root TUI)");
  }
  if (fresh) {
    const problem = startArgsProblem(req.start_args);
    if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    if (req.start_args && !(req.start_args.length === 2 && req.start_args[0] === "--prompt" && req.start_args[1]!.trim())) return refuse("E_INVALID_ARGUMENT", "OpenCode start_args must be [--prompt, text]");
  }
  return null;
}

function spec(req: LaunchRequest, conversation: string, fresh: boolean): LaunchSpec {
  const mode = req.permissions ?? "ask";
  // V2 config arrays merge with the user's instructions. Last matching permission rule wins.
  // Plan also uses OpenCode's built-in plan agent; explicit denies survive --auto.
  const permissions = mode === "ask" ? [{ action: "*", resource: "*", effect: "ask" }] : mode === "plan" ? [
    { action: "*", resource: "*", effect: "ask" },
    { action: "edit", resource: "*", effect: "deny" },
    { action: "shell", resource: "*", effect: "deny" },
  ] : [];
  const extra = req.argv ?? [];
  const modelArg = extra.find(a => a.startsWith("--model="));
  const model = modelArg ? modelArg.slice(8) : extra[extra.indexOf("--model") + 1];
  const config = { default_agent: mode === "plan" ? "plan" : "build", ...(model ? { model } : {}), ...(permissions.length ? { permissions } : {}), ...(req.context ? { instructions: [join(req.runtime_dir!, OPENCODE_CONTEXT_FILE)] } : {}) };
  return {
    argv: [req.binary!, "--standalone", "--session", conversation, ...(mode === "auto" ? ["--auto"] : []), ...(fresh && req.start_args ? [`--prompt=${req.start_args[1]!}`] : [])].map(literal => ({ literal })),
    cwd: req.cwd,
    env: { ...reportEnvironment(req), OPENCODE_DISABLE_AUTOUPDATE: { literal: "true" }, OPENCODE_CONFIG_CONTENT: { literal: JSON.stringify(config) }, OPENCODE_CLI_CONFIG_CONTENT: { literal: JSON.stringify({ highlights: false }) } },
    files: req.context ? [{ name: OPENCODE_CONTEXT_FILE, contents: req.context.text, mode: 0o600 }] : [],
    expects: { identity: ["sqlite:session_v2.id"], status: ["transcript", "process"] },
    runtime: { provider: "opencode", version: req.runtime_version ?? null, hooks: "none", hook_problems: [] },
    notices: ["OpenCode uses the alternate terminal screen. Live approval and question status are not yet qualified; SQLite supplies turns and exact identity.", ...(mode === "auto" ? ["Auto approves requests except explicit provider denies; it is not Bypass."] : [])],
  };
}

export const OPENCODE_PROMPT_REJECT = /Permission required|Free limit reached|OpenCode account|Waiting for authorization|What's new|Thinking|esc interrupt/i;
/** True only when the bottom parsed screen shows OpenCode's empty bordered prompt box with no dialog/draft. */
export function opencodeInputIsReady(lines: readonly string[]): boolean {
  const rows = [...lines];
  if (OPENCODE_PROMPT_REJECT.test(rows.join("\n"))) return false;
  while (rows.length > 0 && rows.at(-1)!.trim() === "") rows.pop();
  const border = rows.findLastIndex((line) => /^[\s╹▀]+$/u.test(line) && line.includes("▀"));
  if (border < 1) return false;
  let boxRows = 0;
  for (let i = border - 1; i >= 0 && boxRows < 6; i -= 1) {
    const line = rows[i]!;
    if (/^\s*┃\s*$/u.test(line)) { boxRows += 1; continue; }
    if (line.includes("┃")) return false;
    break;
  }
  return boxRows > 0;
}

export const opencodeAdapter: ProviderAdapter = {
  provider: "opencode", stateMap: { user: "running", idle: "waiting_input", idle_error: "waiting_input", "resume:idle": "waiting_input" },
  async probe(ctx) {
    const result = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = result?.code === 0 && !result.timedOut ? /^opencode v(\d+\.\d+\.\d+)\s*$/.exec(result.stdout)?.[1] ?? null : null;
    const entry = selectEntry(loadManifest(), "opencode", version, ctx.os);
    return { version, entry: entry ?? unknownEntry("opencode", version, ctx.os), matched: entry !== null, notice: entry ? null : unsupported };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, opencodeSessionId(req.session_id), true); },
  resumeSpec(req, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !OPENCODE_SESSION_ID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "OpenCode resume requires the recorded exact ses_ conversation ID");
    return spec(req, req.provider_session_id, false);
  },
  transcriptSource(m) { return gatedValue(m.status_sources.find(s => s.kind === "transcript")?.available) === true ? opencodeTranscriptSource(m) : null; },
  normalizeHook() { return { rejected: true, reason: "OpenCode has no qualified Kairos hook transport" }; },
};
