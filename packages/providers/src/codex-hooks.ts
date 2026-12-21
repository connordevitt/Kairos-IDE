// Codex hook enablement (outline 1.6; KAI-026 trust review section 4, live tests E1 to E9 on
// codex-cli 0.165.0, 2026-11-18). Kairos-owned, status-only hooks travel as ONE `-c` inline table
// that also carries their trust entries (M1, E1). The hook client script lives outside every
// agent-writable root and is hash-checked at launch (M3, E7). Codex's home stays outside every
// agent-writable root (M11, E8). Pure functions, except `inspectHookClient` and the packaged
// client's hash, which only read files.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HOOK_TOKEN_PLACEHOLDER } from "./placeholders.js";
import { accessProblems, readWindowsAccess, type AccessReader, type WindowsAccess } from "./windows-access.js";

/** Codex's snake_case event labels (`codex-rs/protocol/src/hooks.rs:8-38`; E1 `hooks/list` keys). */
export const CODEX_EVENT_LABELS = {
  SessionStart: "session_start",
  SessionEnd: "session_end",
  SubagentStart: "subagent_start",
  SubagentStop: "subagent_stop",
  UserPromptSubmit: "user_prompt_submit",
  PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request",
  PostToolUse: "post_tool_use",
  PreCompact: "pre_compact",
  PostCompact: "post_compact",
  PreModelRequest: "pre_model_request",
  PostModelRequest: "post_model_request",
  Stop: "stop",
  Interrupt: "interrupt",
} as const;
export type CodexHookEvent = keyof typeof CODEX_EVENT_LABELS;

/** The manifest value of `hooks.config_override_shape` that this code renders (E1). Any other value turns hooks off. */
export const CODEX_HOOK_TABLE_SHAPE = "inline-table:hooks+state:session-flags";
/** The synthetic config path Codex gives `-c` session flags (`discovery.rs:472,1037`; E1 `hooks/list`). */
export const SESSION_FLAGS_PATH = "/<session-flags>/config.toml";
/**
 * The same path on Windows. Codex 0.177.4 lists and trusts `-c` hooks under `C:\<session-flags>\config.toml`,
 * whatever the working folder, CODEX_HOME, USERPROFILE or SystemDrive (`hooks/list`, 2026-12-18).
 */
export const WINDOWS_SESSION_FLAGS_PATH = "C:\\<session-flags>\\config.toml";
export const sessionFlagsPath = (platform: NodeJS.Platform = process.platform): string => (platform === "win32" ? WINDOWS_SESSION_FLAGS_PATH : SESSION_FLAGS_PATH);
/** Placeholder for a trust hash in a stored argv: the real hash covers the token, so it exists only at spawn. */
export const TRUST_HASH_PLACEHOLDER = "${KAIROS_HOOK_TRUST_HASH}";

/** Mitigation M4: short timeouts; SessionEnd and Interrupt default to 1 s in Codex and cap at 3 s. */
export const HOOK_TIMEOUT_SECONDS = 2;
export const SHORT_HOOK_TIMEOUT_SECONDS = 1;
export const timeoutFor = (event: CodexHookEvent): number => (event === "SessionEnd" || event === "Interrupt" ? SHORT_HOOK_TIMEOUT_SECONDS : HOOK_TIMEOUT_SECONDS);

export interface CodexCommandHandler {
  type: "command";
  command: string;
  timeout: number;
}

/** Sorted keys, compact, no ASCII escaping: serde_json over a BTreeMap, as `config/src/fingerprint.rs:54-66` hashes. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Codex's per-hook trust hash, the same on 0.177.4 (14 of 14, KAI-156). From 0.165.0 (`hooks/src/engine/discovery.rs:981-998`), ported from KAI-026's
 * `hookhash.py`, which reproduced Codex's `hooks/list` `currentHash` exactly. The identity is the event
 * label, the optional matcher, and the one handler, with `async: false` included and null fields omitted.
 */
export function codexHookHash(event: CodexHookEvent, handler: CodexCommandHandler, matcher?: string): string {
  const identity: Record<string, unknown> = { event_name: CODEX_EVENT_LABELS[event], hooks: [{ ...handler, async: false }] };
  if (matcher !== undefined) identity["matcher"] = matcher;
  return `sha256:${createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex")}`;
}

/** A TOML basic string (TOML 1.0 section "String"). */
export function tomlString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `${out}"`;
}

/** The trust key Codex assigns a session-flag hook: one group and one handler per event, so `:0:0`. */
export const trustKey = (event: CodexHookEvent, platform: NodeJS.Platform = process.platform): string => `${sessionFlagsPath(platform)}:${CODEX_EVENT_LABELS[event]}:0:0`;

export interface CodexHookDeclaration {
  event: CodexHookEvent;
  /** The command, with `${KAIROS_HOOK_TOKEN}` where the token goes. */
  command: string;
  timeout: number;
}

/**
 * The single `-c` value (E1): `hooks={<Event>=[{hooks=[{type="command",command="…",timeout=N}]}],…,
 * state={"/<session-flags>/config.toml:<event>:0:0"={trusted_hash="sha256:…"},…}}`. A dotted
 * `hooks.state."<key>"` path is silently dropped by Codex, and untrusted hooks are skipped without a
 * warning, so the trust entries must sit in this same inline table. With `token` null, the stored form:
 * the token and every hash stay placeholders.
 */
export function renderCodexHookTable(hooks: readonly CodexHookDeclaration[], token: string | null, platform: NodeJS.Platform = process.platform): string {
  const events: string[] = [];
  const state: string[] = [];
  for (const h of hooks) {
    const command = token === null ? h.command : h.command.split(HOOK_TOKEN_PLACEHOLDER).join(token);
    const handler: CodexCommandHandler = { type: "command", command, timeout: h.timeout };
    events.push(`${h.event}=[{hooks=[{type="command",command=${tomlString(command)},timeout=${h.timeout}}]}]`);
    const hash = token === null ? `sha256:${TRUST_HASH_PLACEHOLDER}` : codexHookHash(h.event, handler);
    state.push(`${tomlString(trustKey(h.event, platform))}={trusted_hash=${tomlString(hash)}}`);
  }
  return `hooks={${events.join(",")},state={${state.join(",")}}}`;
}

/** POSIX single quotes; Codex runs a command hook through `$SHELL -lc` or `/bin/sh -lc` (trust review 2.1). */
export const shellQuote = (s: string): string => `'${s.split("'").join(`'\\''`)}'`;

/**
 * PowerShell single quotes: a quote inside is doubled. PowerShell also takes the curly quotes
 * U+2018 to U+201B as single quotes, so those are doubled too.
 */
export const powershellQuote = (s: string): string => `'${s.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;

/**
 * The shell a hook command string runs in. On Windows, Codex 0.177.4 runs command hooks with
 * `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command <command>`.
 */
export type HookShell = "posix" | "powershell" | "cmd";
export const codexHookShell = (platform: NodeJS.Platform = process.platform): HookShell => (platform === "win32" ? "powershell" : "posix");

export interface HookClientPaths {
  /** Absolute node binary. */
  node: string;
  /** Absolute installed hook client script (a copy of CODEX_HOOK_CLIENT_SOURCE). */
  script: string;
  /** The kairosd KSP socket the client reports to. */
  socket: string;
}

/**
 * A word `cmd.exe` reads as itself without quotes: letters, digits, and path punctuation, but no space,
 * no `% ^ & | < > ( ) " ! , ; =`. The token placeholder's `${…}` passes. Antigravity on Windows runs its
 * status line as `cmd /c "<command>"` through Go's argument quoting, which turns every `"` inside into
 * `\"`, a form cmd cannot read; so the words there cannot be quoted and must be plain.
 */
export const cmdPlainWord = (word: string): boolean => /^[\p{L}\p{N}\\/:._~+@#{}$[\]-]+$/u.test(word);

/**
 * The hook command. Absolute paths only, never `$(git rev-parse …)` or anything resolved in the
 * agent's repository (M3). The hook token sits only here (section 8.4); session id and epoch are not
 * secret, and `hello` binds the connection to them anyway.
 */
export function codexHookCommand(client: HookClientPaths, sessionId: string, runtimeEpoch: number, shell: HookShell = "posix"): string {
  if (shell === "cmd") {
    // Plain words only: the caller checks each with `cmdPlainWord` (see `cmdHookProblem`).
    return [client.node, client.script, "--socket", client.socket, "--token", HOOK_TOKEN_PLACEHOLDER, "--session", sessionId, "--epoch", String(runtimeEpoch)].join(" ");
  }
  if (shell === "powershell") {
    // `&` runs the quoted path; a quoted string alone would only be a value. The token is quoted
    // too: PowerShell reads an unquoted word such as `12e3` as a number.
    const q = powershellQuote;
    return ["&", q(client.node), q(client.script), "--socket", q(client.socket), "--token", q(HOOK_TOKEN_PLACEHOLDER), "--session", q(sessionId), "--epoch", String(runtimeEpoch)].join(" ");
  }
  return [shellQuote(client.node), shellQuote(client.script), "--socket", shellQuote(client.socket), "--token", HOOK_TOKEN_PLACEHOLDER, "--session", shellQuote(sessionId), "--epoch", String(runtimeEpoch)].join(" ");
}

/** Why the `cmd` form cannot carry these paths, or null when every word is plain. */
export function cmdHookProblem(client: HookClientPaths, sessionId: string): string | null {
  const bad = [client.node, client.script, client.socket, sessionId].find((word) => !cmdPlainWord(word));
  return bad === undefined ? null : `${bad} holds a space or a character cmd.exe reads, and the status line command cannot quote it on Windows`;
}

// ------------------------------------------------------------------ M3: the hook client's integrity

/** The packaged hook client. The coordinator installs a byte-identical copy outside every agent-writable root. */
export const CODEX_HOOK_CLIENT_SOURCE = fileURLToPath(new URL("../hooks/codex-hook-client.mjs", import.meta.url));
/** SHA-256 of the packaged client: an installed copy with any other hash is refused (E7). */
export const CODEX_HOOK_CLIENT_SHA256 = createHash("sha256").update(readFileSync(CODEX_HOOK_CLIENT_SOURCE)).digest("hex");

export interface FileFacts {
  /** The path as configured, then its realpath (symlinks resolved). */
  path: string;
  realpath: string;
  uid: number;
  mode: number;
  /** Each ancestor directory of the realpath, nearest first, up to `/`. */
  dirs: { path: string; uid: number; mode: number; access?: WindowsAccess }[];
  /** Hex SHA-256 of the contents; null when not hashed (the node binary). */
  sha256: string | null;
  /** Windows: the owner and access list, which decide there instead of `uid` and `mode`. */
  access?: WindowsAccess;
}

export interface HookClientFacts {
  node: FileFacts;
  script: FileFacts;
  socket: string;
  /** The coordinator's own uid: files and their directories must belong to it or to root. */
  uid: number;
  /** Windows: the coordinator's own SID. Present exactly when the facts carry access lists. */
  user_sid?: string;
}

function fileFacts(path: string, hash: boolean): FileFacts {
  const real = realpathSync(path);
  const st = statSync(real);
  const dirs: FileFacts["dirs"] = [];
  for (let d = dirname(real); ; d = dirname(d)) {
    const ds = statSync(d);
    dirs.push({ path: d, uid: ds.uid, mode: ds.mode & 0o7777 });
    if (d === dirname(d)) break;
  }
  return { path, realpath: real, uid: st.uid, mode: st.mode & 0o7777, dirs, sha256: hash ? createHash("sha256").update(readFileSync(real)).digest("hex") : null };
}

/**
 * Reads what M3 checks, at launch. Throws when a path does not exist; the caller turns that into hooks
 * off. On Windows it also reads every path's access list (windows-access.ts), in one call.
 */
export function inspectHookClient(client: HookClientPaths, uid: number = process.getuid?.() ?? 0, platform: NodeJS.Platform = process.platform, readAccess: AccessReader = readWindowsAccess): HookClientFacts {
  const node = fileFacts(client.node, false);
  const script = fileFacts(client.script, true);
  if (platform !== "win32") return { node, script, socket: client.socket, uid };
  const paths = [...new Set([node, script].flatMap((f) => [f.realpath, ...f.dirs.map((d) => d.path)]))];
  const facts = readAccess(paths);
  const withAccess = (f: FileFacts): FileFacts => ({
    ...f,
    ...(facts.access[f.realpath] ? { access: facts.access[f.realpath] } : {}),
    dirs: f.dirs.map((d) => ({ ...d, ...(facts.access[d.path] ? { access: facts.access[d.path] } : {}) })),
  });
  return { node: withAccess(node), script: withAccess(script), socket: client.socket, uid, user_sid: facts.user };
}

/**
 * The roots a workspace-write Codex sandbox may write by default: the worktree, `/tmp`, and `$TMPDIR`
 * (E6). Windows has no `/tmp`: its temp folder is the user's own, `%TEMP%`.
 */
export const DEFAULT_TMP_ROOTS = process.platform === "win32" ? [tmpdir()] : ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];

/** `child` is `root` or inside it, compared on resolved absolute paths. Windows compares without case, as its file systems do. */
export function within(child: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = (p: string): string => (platform === "win32" ? p.toLowerCase() : p);
  const c = fold(resolve(child));
  const r = fold(resolve(root));
  return c === r || c.startsWith(r.endsWith(sep) ? r : `${r}${sep}`);
}

export interface WritableRoots {
  /** The agent's worktree (`-C`). */
  worktree: string;
  /** Codex's home: agent-writable only when M11 fails, and never a place for Kairos's hook client. */
  codexHome: string;
  /** `/tmp` and `$TMPDIR`, as realpaths when known. */
  tmpRoots: readonly string[];
}

/**
 * M3 (E7): what disqualifies the hook client. A script inside an agent-writable root can be edited by
 * the agent and then runs unsandboxed; a changed hash means it already was. Every file and directory on
 * the way must be writable by its owner only, and owned by the coordinator's user or root.
 */
export function hookClientProblems(facts: HookClientFacts, roots: WritableRoots, expectedSha256: string = CODEX_HOOK_CLIENT_SHA256): string[] {
  const problems: string[] = [];
  const agentRoots = [["the worktree", roots.worktree], ["CODEX_HOME", roots.codexHome], ...roots.tmpRoots.map((r) => [`the temp root ${r}`, r])] as const;
  for (const [name, f] of [["hook client script", facts.script], ["node binary", facts.node]] as const) {
    if (!isAbsolute(f.path)) problems.push(`the ${name} path is not absolute`);
    for (const [label, root] of agentRoots) if (within(f.realpath, root)) problems.push(`the ${name} is inside ${label}, which the agent can write`);
    const owners = [f, ...f.dirs];
    for (const o of owners) {
      const where = o === f ? `the ${name} ${f.realpath}` : o.path;
      // Windows: the owner and access list decide; Node's uid and mode are placeholders there.
      if (facts.user_sid !== undefined) {
        problems.push(...accessProblems(where, o.access, o !== f, facts.user_sid));
        continue;
      }
      if (o.uid !== facts.uid && o.uid !== 0) problems.push(`${where} belongs to uid ${o.uid}, not this user or root`);
      // A sticky world-writable directory such as /tmp is still a place others can plant files; the
      // temp roots are refused above, and every other directory must be owner-writable only.
      if ((o.mode & 0o022) !== 0) problems.push(`${where} is writable by group or others (mode ${(o.mode & 0o777).toString(8)})`);
    }
  }
  if (facts.script.sha256 !== expectedSha256) problems.push("the hook client script's hash differs from the packaged client (changed after install)");
  if (!isAbsolute(facts.socket)) problems.push("the KSP socket path is not absolute");
  for (const [label, root] of agentRoots) if (within(facts.socket, root)) problems.push(`the KSP socket is inside ${label}, where the agent could plant a listener`);
  return [...new Set(problems)];
}

/** The paths in `problems` (hookClientProblems) that `chmod go-w` fixes, so the user can be told which. */
export function looseHookFolders(problems: readonly string[]): string[] {
  return problems.map((p) => /^(?:the (?:hook client script|node binary) )?(\/.*) is writable by group or others \(mode \d+\)$/.exec(p)?.[1]).filter((p) => p !== undefined);
}

// ------------------------------------------------------------------ M11: Codex's home stays out of reach

const EXCLUDE_SLASH_TMP = "sandbox_workspace_write.exclude_slash_tmp=true";
const EXCLUDE_TMPDIR = "sandbox_workspace_write.exclude_tmpdir_env_var=true";

/** Whether `argv` passes `-c <setting>` (or `--config <setting>`) for both temp-root exclusions. */
export function excludesTmpRoots(argv: readonly string[]): boolean {
  const set = new Set<string>();
  for (let i = 0; i < argv.length - 1; i += 1) if (argv[i] === "-c" || argv[i] === "--config") set.add(argv[i + 1]!);
  for (const a of argv) if (a.startsWith("--config=")) set.add(a.slice("--config=".length));
  return set.has(EXCLUDE_SLASH_TMP) && set.has(EXCLUDE_TMPDIR);
}

/**
 * M11 (E8): a workspace-write agent whose writable roots contain CODEX_HOME can write its own hook and
 * trust hash there, and every later session runs it unsandboxed. Refuse such a launch: the worktree
 * contains CODEX_HOME (for example a cwd of `$HOME`), or CODEX_HOME is under `/tmp` or `$TMPDIR`
 * without both exclusion settings.
 */
export function codexHomeProblem(roots: WritableRoots, argv: readonly string[]): string | null {
  if (!isAbsolute(roots.codexHome)) return "CODEX_HOME must be an absolute path";
  if (within(roots.codexHome, roots.worktree)) return `the worktree ${roots.worktree} contains CODEX_HOME, so the agent could trust its own hooks (M11)`;
  const tmp = roots.tmpRoots.find((r) => within(roots.codexHome, r));
  if (tmp !== undefined && !excludesTmpRoots(argv)) return `CODEX_HOME is under ${tmp}, which a workspace-write agent can write, and the launch does not exclude the temp roots (M11)`;
  return null;
}
