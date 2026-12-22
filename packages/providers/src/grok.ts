// Native macOS Grok Build CLI, `grok` (KAI-344). Pure specs; the user's settings, folder trust and
// sessions are never written here.
//
// The program is always `grok`. xAI also installs it as `agent`, a name Cursor's CLI uses too, so
// Kairos never resolves that one.
//
// Everything per launch rides argv and environment: a session id Kairos picks, the permission mode,
// Kairos's context as `--rules`, and this run's folder trust. Grok's own hooks need a file in the
// user's home or the worktree, so Kairos uses none; status comes from the session's event log.
import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal, type ResumeRequest } from "./adapter.js";
import { gatedValue, loadManifest, reviewedVersions, selectEntry, stateMapFor, unknownEntry, type ManifestEntry } from "./manifest.js";
import { permissionPlan } from "./permissions.js";
import { GROK_SESSION_ID, grokTranscriptSource } from "./grok-transcript.js";

/** What kairosd's Grok binding reads before a launch, beside the common request. */
export interface GrokLaunchFacts {
  /** Resume only: the session's saved `system_prompt.txt`, or null when it could not be read. */
  saved_system_prompt?: string | null;
  /** Claude Code settings that make Grok approve on its own; shown unless the launch skips approvals anyway. */
  claude_permission_notice?: string | null;
  /** Other notices for the agent header. */
  launch_notices?: string[];
}

/** The owned file a resume's system prompt is written to, in the runtime folder. */
export const GROK_SYSTEM_PROMPT_FILE = "grok-system-prompt.txt";
/** Grok refuses a larger `--system-prompt-file`. */
export const GROK_SYSTEM_PROMPT_MAX_BYTES = 512 * 1024;
export const GROK_STALE_CONTEXT_NOTICE = "Grok's saved system prompt could not be read, so this resumed agent keeps the Kairos context from its earlier launch.";

const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
// These pick another session, replay a prompt, leave the interactive TUI, move the working folder,
// or override what Kairos sets itself.
const FORBIDDEN = new Set([
  "-p", "--single", "--prompt-file", "--prompt-json", "-c", "--continue", "-r", "--resume", "-s", "--session-id", "--fork", "--fork-session",
  "--rules", "--append-system-prompt", "--system-prompt", "--system-prompt-file", "--system-prompt-override",
  "--permission-mode", "--always-approve", "--yolo", "--allow", "--allowedTools", "--allowed-tools", "--trust",
  "--cwd", "--add-dir", "-w", "--worktree", "--minimal", "--fullscreen", "--no-alt-screen", "--output-format", "--input-format", "--leader", "--leader-socket", "--sandbox",
]);
const VALUES = new Set(["-m", "--model", "--effort", "--reasoning-effort"]);

/** The id a fresh launch gives Grok with `--session-id`: one per runtime, so kairosd can derive it again. */
export function grokSessionIdFor(sessionId: string, epoch: number): string {
  const h = createHash("sha256").update(`kairos:grok:${sessionId}:${epoch}`).digest("hex").slice(0, 32).split("");
  h[12] = "4"; h[16] = "8";
  const s = h.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/**
 * Grok's own system prompt without the rules an earlier launch added. Grok writes `--rules` as one
 * `<human_rules>` block at the end of the prompt it saves. Its own part never holds that tag, so the
 * first one starts the block, whatever the rules' text contains. Null when nothing usable is left.
 */
export function grokBasePrompt(saved: string | null | undefined): string | null {
  if (typeof saved !== "string") return null;
  const at = saved.indexOf("<human_rules>");
  if (at >= 0 && !saved.trimEnd().endsWith("</human_rules>")) return null;
  const base = (at < 0 ? saved : saved.slice(0, at)).trimEnd();
  return base === "" || base.includes("\0") || Buffer.byteLength(base) + 1 > GROK_SYSTEM_PROMPT_MAX_BYTES ? null : `${base}\n`;
}

/** Why a version is refused; the supported versions come from the reviewed manifest entries. */
const unsupported = (version: string | null): string =>
  `Kairos supports Grok Build CLI ${reviewedVersions(loadManifest(), "grok", "macos")} on macOS; ${version === null ? "this binary's version could not be read" : `this one is ${version}`}.`;

const outside = (dir: string, cwd: string): boolean => dir !== cwd && !dir.startsWith(`${cwd}/`) && !cwd.startsWith(`${dir}/`);

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.adapter !== "full" || gatedValue(m.launch.supported) !== true) return refuse("E_LAUNCH_UNSUPPORTED", unsupported(req.runtime_version ?? null));
  if (typeof req.binary !== "string" || !isAbsolute(req.binary) || req.binary.includes("\0") || typeof req.cwd !== "string" || !isAbsolute(req.cwd) || req.cwd.includes("\0") || !GROK_SESSION_ID.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "Grok needs an absolute binary/cwd and a valid runtime identity");
  if (req.context && (typeof req.context.text !== "string" || req.context.text.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Grok context must be NUL-free text");
  const dir = req.runtime_dir;
  if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0") || !outside(dir, req.cwd))) return refuse("E_INVALID_ARGUMENT", "Grok needs an owned absolute runtime folder outside the worktree");
  const extra = req.argv ?? [];
  if (!Array.isArray(extra) || extra.some((a) => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Grok argv must be NUL-free strings");
  // Allow reviewed options only: an unknown word could be a subcommand, a prompt or another session.
  for (let i = 0; i < extra.length; i++) {
    const a = extra[i]!; const name = a.split("=", 1)[0]!;
    if (FORBIDDEN.has(name)) return refuse("E_FORBIDDEN_FLAG", `${name} is owned by Kairos for Grok launches`);
    if (!VALUES.has(name)) return refuse("E_FORBIDDEN_FLAG", `unreviewed Grok argument ${name}`);
    if (a.includes("=")) { if (a.endsWith("=")) return refuse("E_INVALID_ARGUMENT", `${name} needs a value`); }
    else if (!extra[i + 1] || extra[i + 1]!.startsWith("-")) return refuse("E_INVALID_ARGUMENT", `${name} needs a value`);
    else i++;
  }
  if (fresh) {
    const problem = startArgsProblem(req.start_args);
    if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    const start = req.start_args ?? [];
    if (start.length !== 0 && !(start.length === 2 && start[0] === "--" && start[1]!.trim() !== "")) return refuse("E_INVALID_ARGUMENT", "Grok start_args must be [--, interactive prompt]");
  }
  return null;
}

function spec(req: LaunchRequest & GrokLaunchFacts, m: ManifestEntry, id: string, fresh: boolean): LaunchSpec {
  const permissions = permissionPlan(m, req.permissions, "Grok");
  const notices = [...(permissions.notice ? [permissions.notice] : []), ...(req.claude_permission_notice && permissions.mode !== "bypass" ? [req.claude_permission_notice] : []), ...(req.launch_notices ?? [])];
  const text = req.context?.text ?? "";
  const files: LaunchSpec["files"] = [];
  const context: string[] = [];
  let inConversation = false;
  // The equals form: a value that starts with a hyphen stays one value.
  if (fresh) { if (text !== "") context.push(`--rules=${text}`); }
  else {
    // A resume keeps the saved system prompt, the old rules in it included, and ignores new `--rules`
    // unless the prompt itself is replaced. So Grok gets its own prompt back, without the old rules.
    const base = req.runtime_dir === undefined ? null : grokBasePrompt(req.saved_system_prompt);
    if (base !== null) {
      files.push({ name: GROK_SYSTEM_PROMPT_FILE, contents: base, mode: 0o600 });
      context.push("--system-prompt-file", join(req.runtime_dir!, GROK_SYSTEM_PROMPT_FILE), ...(text === "" ? [] : [`--rules=${text}`]));
    } else {
      inConversation = true;
      if (text !== "") notices.push(GROK_STALE_CONTEXT_NOTICE);
    }
  }
  const argv = [req.binary!, fresh ? "--session-id" : "--resume", id, ...permissions.args, ...context, ...(req.argv ?? []), ...(fresh ? req.start_args ?? [] : [])];
  return {
    argv: argv.map((literal) => ({ literal })), cwd: req.cwd, files,
    env: { ...reportEnvironment(req),
      // The worktree is trusted for this run and nothing is saved (`--trust` would save it).
      GROK_FOLDER_TRUST: { literal: "0" },
      // The suggestion Grok draws in its empty input box reads as a draft, and costs a model call.
      GROK_PROMPT_SUGGESTIONS: { literal: "0" },
      // An update under a running agent would leave the reviewed version range.
      GROK_DISABLE_AUTOUPDATER: { literal: "1" } },
    expects: { identity: [fresh ? "argv:--session-id" : "argv:--resume"], status: ["transcript", "process", "heuristic"] },
    runtime: { provider: "grok", version: req.runtime_version ?? null, hooks: "none", hook_problems: [] },
    notices, ...(inConversation ? { context_in_conversation: true as const } : {}),
  };
}

export const grokAdapter: ProviderAdapter = {
  provider: "grok",
  get stateMap() { const m = loadManifest().find((e) => e.provider === "grok"); return m ? stateMapFor(m) : {}; },
  async probe(ctx) {
    const run = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    // "grok 1.0.116 (d45bc0d81417)". Cursor's CLI, also installed as `agent`, prints no "grok".
    const version = run?.code === 0 && !run.timedOut ? /^grok (\d+\.\d+\.\d+)(?: \([0-9a-f]{7,40}\))?\r?\n?$/.exec(run.stdout)?.[1] ?? null : null;
    const entry = selectEntry(loadManifest(), "grok", version, ctx.os);
    return { version, entry: entry ?? unknownEntry("grok", version, ctx.os), matched: entry !== null, notice: entry ? null : unsupported(version) };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, m, grokSessionIdFor(req.session_id, req.runtime_epoch), true); },
  resumeSpec(req: ResumeRequest, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !GROK_SESSION_ID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "Grok resume needs the recorded exact session UUID");
    return spec(req, m, req.provider_session_id, false);
  },
  transcriptSource(m) { return gatedValue(m.status_sources.find((s) => s.kind === "transcript")?.available) === true ? grokTranscriptSource(m, grokSessionIdFor) : null; },
  normalizeHook() { return { rejected: true, reason: "Grok launches carry no Kairos hooks" }; },
};

/**
 * Whether the screen shows Grok 1.0's empty input box: a rounded box whose only row is a bare `❯`.
 * A draft fills the row, an approval or question replaces the box, and a running turn's footer offers
 * Ctrl+c:cancel. Needs GROK_PROMPT_SUGGESTIONS=0, or a suggestion fills the row.
 */
export function grokInputIsReady(lines: readonly string[]): boolean {
  const rows = lines.map((line) => line.trim()).filter(Boolean);
  const bottom = rows.findLastIndex((row) => /^╰─+(?: .+ ─+)?╯$/.test(row));
  if (bottom < 2 || rows.length - bottom > 3) return false;
  return /^│ ❯\s*│$/.test(rows[bottom - 1]!) && /^╭─.*─╮$/.test(rows[bottom - 2]!) && !/Ctrl\+c:/i.test(rows.slice(bottom + 1).join(" "));
}
