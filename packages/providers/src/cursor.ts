// Cursor Agent CLI qualification (KAI-344). Pure translation; never spawns or writes.
import { basename, isAbsolute } from "node:path";
import { PROBE_TIMEOUT_MS, reportEnvironment, startArgsProblem, type LaunchRequest, type LaunchSpec, type ProviderAdapter, type Refusal, type ResumeRequest } from "./adapter.js";
import { gatedValue, loadManifest, selectEntry, stateMapFor, unknownEntry, type ManifestEntry } from "./manifest.js";

export const CURSOR_REVIEWED_BUILD = "2026.12.15-99da7c2";
export const CURSOR_PROGRAM = "cursor-agent";
export const CURSOR_RULE_MAX_BYTES = 102_400;
/** Guard before even the version probe: the shared `agent` alias can belong to Grok. */
export const isCursorAgentBinary = (binary: unknown): binary is string => typeof binary === "string" && isAbsolute(binary) && !binary.includes("\0") && basename(binary) === CURSOR_PROGRAM;
export const CURSOR_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (code: Refusal["code"], reason: string): Refusal => ({ refused: true, code, reason });
const unsupported = (version: string | null) => `Kairos reviewed Cursor Agent CLI ${CURSOR_REVIEWED_BUILD} on macOS; ${version ?? "unreadable version"} is not qualified for native launches.`;

/** Lossless UTF-8 chunks, including a single line larger than the cap. */
export function cursorContextParts(text: string, max = CURSOR_RULE_MAX_BYTES): string[] {
  if (!Number.isSafeInteger(max) || max < 4) throw new RangeError("Cursor rule cap must be at least four bytes");
  const parts: string[] = []; let part = ""; let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char);
    if (bytes + size > max) { parts.push(part); part = ""; bytes = 0; }
    part += char; bytes += size;
  }
  if (part) parts.push(part);
  return parts;
}

/** Exact build suffix matters: the shared manifest range parser understands only numeric triplets. */
export function cursorManifest(version: string | null, os: string, entries = loadManifest()): ManifestEntry | null {
  return version === CURSOR_REVIEWED_BUILD && os === "macos" ? selectEntry(entries, "cursor", "2026.12.15", "macos") : null;
}

function check(req: LaunchRequest, m: ManifestEntry, fresh: boolean): Refusal | null {
  if (m.provider !== "cursor" || m.os !== "macos" || m.adapter !== "full" || req.runtime_version !== CURSOR_REVIEWED_BUILD) return refuse("E_LAUNCH_UNSUPPORTED", unsupported(req.runtime_version ?? null));
  if (gatedValue(m.launch.supported) !== true) return refuse("E_LAUNCH_UNSUPPORTED", "Cursor native launch is gated pending owned instruction delivery, permission reset and lifecycle qualification; see docs/evidence/cursor-native-integration-plan.md");
  if (!isCursorAgentBinary(req.binary) || !isAbsolute(req.cwd) || req.cwd.includes("\0") || !CURSOR_SESSION_ID.test(req.session_id) || !Number.isSafeInteger(req.runtime_epoch) || req.runtime_epoch < 1) return refuse("E_INVALID_ARGUMENT", "Cursor needs an absolute cursor-agent binary/cwd and valid runtime identity; agent and the Cursor IDE launcher are excluded");
  const extra = req.argv ?? [];
  if (!Array.isArray(extra) || extra.some(a => typeof a !== "string" || a.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Cursor argv must be NUL-free strings");
  // Every other option can select a conversation, widen permissions, inject plugins/credentials,
  // move the worktree, or change the prompt transport. Review before expanding this allowlist.
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i]!;
    if (arg.startsWith("--model=")) { if (!arg.slice(8).trim()) return refuse("E_INVALID_ARGUMENT", "--model needs a value"); continue; }
    if (arg !== "--model") return refuse("E_FORBIDDEN_FLAG", `unreviewed or Kairos-owned Cursor argument ${arg}`);
    if (!extra[i + 1] || extra[i + 1]!.startsWith("-") || !extra[i + 1]!.trim()) return refuse("E_INVALID_ARGUMENT", "--model needs a value");
    i++;
  }
  const mode = req.permissions ?? "ask";
  if (!gatedValue(m.launch.permission_modes)?.[mode]) return refuse("E_LAUNCH_UNSUPPORTED", `Cursor permission mode ${mode} is not qualified; no silent permission fallback`);
  if (req.context?.text) return refuse("E_LAUNCH_UNSUPPORTED", "Cursor needs coordinator-owned worktree rule links for scoped instructions; --add-dir does not load them. Refusing to omit the selected contract");
  if (req.context && (typeof req.context.text !== "string" || !isAbsolute(req.context.path) || req.context.path.includes("\0"))) return refuse("E_INVALID_ARGUMENT", "Cursor context needs an absolute owned path and text");
  if (req.context?.text && (!req.runtime_dir || !isAbsolute(req.runtime_dir) || req.runtime_dir.includes("\0") || req.runtime_dir === req.cwd || req.runtime_dir.startsWith(`${req.cwd}/`) || req.cwd.startsWith(`${req.runtime_dir}/`))) return refuse("E_INVALID_ARGUMENT", "Cursor context needs an owned runtime folder outside the worktree");
  if (fresh) {
    const problem = startArgsProblem(req.start_args); if (problem) return refuse("E_INVALID_ARGUMENT", problem);
    const args = req.start_args ?? [];
    if (args.length !== 0 && !(args.length === 2 && args[0] === "--" && args[1]!.trim())) return refuse("E_INVALID_ARGUMENT", "Cursor start_args must be [--, first prompt]");
  }
  return null;
}
function spec(req: LaunchRequest, m: ManifestEntry, id: string | null): LaunchSpec {
  const args = gatedValue(m.launch.permission_modes)?.[req.permissions ?? "ask"] ?? [];
  return { argv: [req.binary!, "--trust", ...args, ...(req.argv ?? []), ...(id ? ["--resume", id] : req.start_args ?? [])].map(literal => ({ literal })),
    cwd: req.cwd, env: reportEnvironment(req), files: [], expects: { identity: [], status: ["process", "heuristic"] },
    runtime: { provider: "cursor", version: req.runtime_version ?? null, hooks: "off", hook_problems: ["No isolated per-run lifecycle hook channel qualified"] },
    notices: ["Cursor lifecycle, native transcript and usage capture await qualification. Process exit is not proof of turn completion."],
  };
}
export const cursorAdapter: ProviderAdapter = {
  provider: "cursor",
  get stateMap() { const m = loadManifest().find(e => e.provider === "cursor"); return m ? stateMapFor(m) : {}; },
  async probe(ctx) {
    if (!isCursorAgentBinary(ctx.binary)) return { version: null, entry: unknownEntry("cursor", null, ctx.os), matched: false, notice: "Cursor requires an absolute cursor-agent binary; agent and the Cursor IDE launcher are excluded before probing." };
    const out = await ctx.run([ctx.binary, "--version"], { timeoutMs: PROBE_TIMEOUT_MS }).catch(() => null);
    const version = out?.code === 0 && !out.timedOut ? /^(\d{4}\.\d{2}\.\d{2}-[a-f0-9]+)\r?\n?$/.exec(out.stdout)?.[1] ?? null : null;
    const entry = cursorManifest(version, ctx.os);
    return { version, entry: entry ?? unknownEntry("cursor", version, ctx.os), matched: entry !== null, notice: entry ? null : unsupported(version) };
  },
  launchSpec(req, m) { return check(req, m, true) ?? spec(req, m, null); },
  resumeSpec(req: ResumeRequest, m) {
    const bad = check(req, m, false); if (bad) return bad;
    if (gatedValue(m.resume.supported) !== true || !req.provider_session_id || !CURSOR_SESSION_ID.test(req.provider_session_id)) return refuse("E_RESUME_NOT_AVAILABLE", "Cursor resume requires a qualified exact chat UUID; never --continue");
    return spec(req, m, req.provider_session_id);
  },
  normalizeHook() { return { rejected: true, reason: "Cursor lifecycle hooks are not qualified" }; },
};
