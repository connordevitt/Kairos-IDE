// `kairos vault ...` (KAI-298): the per-project Vault of secrets and env vars, from a shell.
//
// The CLI never shows a value. Values are set, viewed, and deleted only in the desktop app (Project
// Review › Vault, `vault.reveal`/`set`/`delete` are desktop-only KSP requests); here `list` shows
// names, `run` executes a command inside kairosd with the values injected and its output scrubbed,
// and `request` asks the user for a missing key. There is deliberately no get/reveal/show/read/export
// verb: those answer with a refusal that says where values can be seen.
//
// In an agent's tool shell (KAIROS_REPORT_TOKEN set) the CLI connects as `hook` with that token and
// kairosd confines it to the agent's own project, so `--project` is optional there. `lock`, `unlock`,
// and `audit` are for a person at a terminal and refuse inside an agent's shell or a QChat turn.
//
// Nothing secret is journaled: `vault.exec` is a Query (no journal entry), and `vault.unlock`, the one
// request that carries a password, is sent directly with a fresh command_id instead of through
// runMutation, whose journal under <support>/cli/commands keeps request bodies. The password is read
// from a hidden TTY prompt or stdin, never from a flag, so it reaches neither shell history nor `ps`.
import { resolve } from "node:path";
import { uuidv7 } from "@kairos/storage";
import {
  VAULT_KIND_LABELS,
  VAULT_LIMITS,
  VAULT_PROTECTION_LABELS,
  extractVaultPlaceholders,
  isValidVaultKey,
  isVaultEntryKind,
  isVaultProtectionMode,
} from "@kairos/domain/vault";
import { type Parsed, UsageError, intFlag } from "./args.js";
import type { Connection, RuntimeAuth } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";
import { pickProject } from "./orchestrator.js";

export const VAULT_USAGE = `  kairos vault status [--project <id|name>]
                      the project's Vault: protection, locked or not, entry counts, pending requests
  kairos vault list [--project <id|name>] [--kind secret|env]
                      names only: KEY, KIND, DESCRIPTION, USED, UPDATED. No command prints a value.
  kairos vault run [--project <id|name>] [--keys K1,K2 | --all] [--cwd <dir>] [--timeout-ms N]
                   (-- <command> [args...] | --sh "<command>")      (alias: exec)
                      runs the command inside kairosd with the keys as env vars; {{VAULT:KEY}} in an
                      argument is replaced by the value. With no --keys and no {{VAULT:KEY}}, every
                      key is injected. Output comes back with every injected value scrubbed, and the
                      exit code is the command's (124 on timeout, 1 if killed by a signal).
  kairos vault request <KEY> --reason "<why>" [--kind secret|env] [--project <id|name>]
                      asks the user to add a missing key; they get a notice and add it in the app
  kairos vault lock --project <id|name>
  kairos vault unlock --project <id|name>
                      reads the Vault password from a hidden prompt, or from stdin when piped
  kairos vault audit --project <id|name> [--limit N]
    Values are viewed and changed only in the desktop app: Project Review › Vault. In an agent's
    tool shell --project defaults to the agent's own project; lock, unlock and audit are for a
    person and refuse there.`;

/** Verbs that would print a value. Refused with where to look instead (KAI-298 security rule). */
const READ_VERBS: ReadonlySet<string> = new Set(["get", "reveal", "show", "read", "export", "print", "cat", "dump", "value", "values", "decrypt", "copy", "env"]);
/** Verbs that change values: desktop-only KSP requests. */
const DESKTOP_VERBS: ReadonlySet<string> = new Set(["set", "add", "put", "edit", "update", "delete", "remove", "rm", "unset", "import", "import-env", "configure", "password", "dismiss"]);

type Row = Record<string, unknown>;

export interface VaultDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint, auth: RuntimeAuth | null): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>, auth: RuntimeAuth | null): Promise<T | ExitCode>;
  /** The report token from an agent's tool shell, or null. */
  auth: RuntimeAuth | null;
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin?: NodeJS.ReadableStream | undefined;
  mutationFlags: readonly string[];
  now?: (() => number) | undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function allProjects(c: Connection): Promise<Row[]> {
  const rows: Row[] = [];
  let cursor: string | null = null;
  do {
    const page = await c.call("project.list", { limit: 500, cursor });
    rows.push(...(page["projects"] as Row[]));
    cursor = (page["next_cursor"] as string | null | undefined) ?? null;
  } while (cursor !== null);
  return rows;
}

/**
 * The project_id a request names: `--project` as a UUID, task prefix, or name; absent, the agent's own
 * project (left out of the body: kairosd binds a hook connection to it). Outside an agent's shell a
 * project is required.
 */
async function projectOf(c: Connection, args: Parsed, deps: VaultDeps): Promise<string | undefined> {
  const given = args.value("project")?.trim();
  if (given === undefined || given === "") {
    if (deps.auth !== null) return undefined;
    throw new UsageError("--project <id|name> is required outside an agent's tool shell");
  }
  if (UUID.test(given)) return given;
  return String(pickProject(await allProjects(c), given)["project_id"]);
}

const withProject = (projectId: string | undefined): Row => (projectId === undefined ? {} : { project_id: projectId });

/** lock, unlock and audit are a person's: an agent's tool shell or a QChat turn is refused. */
function humanOnly(verb: string, deps: VaultDeps): void {
  if (deps.env["KAIROS_REPORT_TOKEN"]) throw new UsageError(`vault ${verb} is for a person at a terminal, not an agent's tool shell; ask the user to ${verb === "audit" ? "open Project Review › Vault" : `run kairos vault ${verb}`}`);
  if (deps.env["KAIROS_QCHAT_CHILD"] === "1") throw new UsageError(`vault ${verb} is for a person at a terminal, not a QChat turn; tell the user to use Project Review › Vault`);
}

function noArgs(args: Parsed, verb: string): void {
  if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError(`vault ${verb} takes no arguments besides its flags`);
}

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const when = (iso: unknown): string => (typeof iso === "string" && iso !== "" ? iso.replace("T", " ").replace(/:\d\d(?:\.\d+)?Z$/, "Z") : "-");

// ---------------------------------------------------------------- rendering

/** The status block: protection, lock state, counts, and pending requests. Never a value. */
export function statusLines(status: Row): string[] {
  const protection = isVaultProtectionMode(status["protection"]) ? VAULT_PROTECTION_LABELS[status["protection"]] : String(status["protection"]);
  const requests = Array.isArray(status["pending_requests"]) ? (status["pending_requests"] as Row[]) : [];
  return [
    `project     ${String(status["project_id"])}`,
    `protection  ${protection}`,
    `state       ${status["locked"] === true ? "locked (kairos vault unlock, or unlock it in Project Review › Vault)" : `unlocked${typeof status["unlocked_until"] === "string" ? ` until ${when(status["unlocked_until"])}` : ""}`}`,
    `auto-lock   ${Number(status["auto_lock_minutes"]) > 0 ? `${String(status["auto_lock_minutes"])} min` : "off"}`,
    `entries     ${String(status["entry_count"] ?? 0)} (${String(status["secret_count"] ?? 0)} secrets, ${String(status["env_count"] ?? 0)} env vars)`,
    `requests    ${requests.length === 0 ? "none pending" : `${requests.length} pending`}`,
    ...requests.map((r) => `  ${String(r["key"])} (${String(r["kind"])}) ${when(r["requested_at"])}${r["task_key"] ? ` ${String(r["task_key"])}` : ""}: ${clip(String(r["reason"]), 120)}`),
  ];
}

/** Only the metadata fields: a stray value in an answer never reaches the terminal or --json. */
export function entryMeta(e: Row): Row {
  return {
    key: e["key"], kind: e["kind"], description: e["description"] ?? "", has_value: e["has_value"], value_length: e["value_length"],
    created_at: e["created_at"], updated_at: e["updated_at"], last_used_at: e["last_used_at"] ?? null, use_count: e["use_count"] ?? 0,
  };
}

/** The list table: KEY, KIND, DESCRIPTION, USED, UPDATED. */
export function listTable(entries: readonly Row[]): string[] {
  if (entries.length === 0) return ["No vault entries. Add them in the desktop app: Project Review › Vault."];
  const rows = entries.map((e) => [
    String(e["key"]),
    isVaultEntryKind(e["kind"]) ? VAULT_KIND_LABELS[e["kind"]] : String(e["kind"]),
    clip(`${String(e["description"] ?? "")}${e["has_value"] === false ? " (no value yet)" : ""}`.trim() || "-", 60),
    Number(e["use_count"] ?? 0) > 0 ? `${String(e["use_count"])}× ${when(e["last_used_at"])}` : "never",
    when(e["updated_at"]),
  ]);
  const head = ["KEY", "KIND", "DESCRIPTION", "USED", "UPDATED"];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i]!))).join("  ");
  return [line(head), ...rows.map(line)];
}

export function auditLines(entries: readonly Row[]): string[] {
  if (entries.length === 0) return ["No vault activity yet."];
  return entries.map((a) => {
    const who = [String(a["actor_role"]), ...(a["task_key"] ? [String(a["task_key"])] : []), ...(a["agent_id"] ? [`agent ${String(a["agent_id"])}`] : [])].join(" ");
    const keys = Array.isArray(a["keys"]) && a["keys"].length > 0 ? ` keys ${(a["keys"] as string[]).join(",")}` : "";
    const command = typeof a["command"] === "string" ? ` \`${clip(a["command"], 80)}\`` : "";
    const exit = a["exit_code"] === null || a["exit_code"] === undefined ? "" : ` exit ${String(a["exit_code"])}`;
    const redacted = Number(a["redactions"] ?? 0) > 0 ? ` redacted ${String(a["redactions"])}` : "";
    const denied = a["denied_reason"] ? ` denied: ${String(a["denied_reason"])}` : "";
    return `${when(a["at"])}  ${String(a["action"]).padEnd(15)} ${who}${keys}${command}${exit}${redacted}${denied}`;
  });
}

// ---------------------------------------------------------------- verbs

async function status(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["project"] });
  noArgs(args, "status");
  const got = await deps.query(deps.endpointOf(args), io, async (c) => c.call("vault.status", withProject(await projectOf(c, args, deps))), deps.auth);
  if (typeof got === "number") return got;
  io.out(args.has("json") ? `${JSON.stringify({ status: got["status"] })}\n` : `${statusLines(got["status"] as Row).join("\n")}\n`);
  return EXIT.ok;
}

async function list(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["project", "kind"] });
  noArgs(args, "list");
  const kind = args.value("kind");
  if (kind !== undefined && !isVaultEntryKind(kind)) throw new UsageError("--kind must be secret or env");
  const got = await deps.query(deps.endpointOf(args), io, async (c) => c.call("vault.list", { ...withProject(await projectOf(c, args, deps)), ...(kind === undefined ? {} : { kind }) }), deps.auth);
  if (typeof got === "number") return got;
  const entries = ((got["entries"] ?? []) as Row[]).map(entryMeta);
  const state = (got["status"] ?? {}) as Row;
  if (args.has("json")) {
    io.out(`${JSON.stringify({ status: state, entries })}\n`);
    return EXIT.ok;
  }
  io.out(`${listTable(entries).join("\n")}\n`);
  if (state["locked"] === true) io.err("The Vault is locked: kairos vault run fails until the user unlocks it (Project Review › Vault, or kairos vault unlock).\n");
  return EXIT.ok;
}

/** The `vault.exec` body from the command line, without project_id. Exported for tests. */
export function execBody(args: Parsed, cwd: string): Row {
  const shell = args.value("sh");
  const argv = args.rest;
  if (args.positionals.length > 0) throw new UsageError(`put the command after --, as in: kairos vault run --keys API_KEY -- ${args.positionals.join(" ")}`);
  if ((shell === undefined) === (argv.length === 0)) throw new UsageError('vault run needs the command after -- or in --sh "<command>", not both');
  if (shell !== undefined && (shell.trim() === "" || shell.length > VAULT_LIMITS.maxExecShellChars)) throw new UsageError(`--sh must be 1 to ${VAULT_LIMITS.maxExecShellChars} characters`);
  if (argv.length > VAULT_LIMITS.maxExecArgv) throw new UsageError(`a command takes at most ${VAULT_LIMITS.maxExecArgv} arguments`);
  if (argv.some((a) => a.length > VAULT_LIMITS.maxExecArgChars)) throw new UsageError(`each argument is at most ${VAULT_LIMITS.maxExecArgChars} characters`);
  if (argv[0] === "") throw new UsageError("the command after -- is empty");

  const all = args.has("all");
  const listed = args.values("keys").flatMap((v) => v.split(",")).map((k) => k.trim()).filter((k) => k !== "");
  if (all && listed.length > 0) throw new UsageError("use --keys or --all, not both");
  const bad = listed.filter((k) => !isValidVaultKey(k));
  if (bad.length > 0) throw new UsageError(`not a vault key name: ${bad.map((k) => JSON.stringify(k)).join(", ")} (letters, digits and _, not starting with a digit)`);
  const placeholders = extractVaultPlaceholders(shell === undefined ? argv : [shell]);
  const keys = [...new Set([...listed, ...placeholders])];
  if (keys.length > VAULT_LIMITS.maxExecKeys) throw new UsageError(`at most ${VAULT_LIMITS.maxExecKeys} keys per run`);

  const timeout = args.value("timeout-ms") === undefined ? undefined : intFlag(args, "timeout-ms", VAULT_LIMITS.defaultExecTimeoutMs, 1_000, VAULT_LIMITS.maxExecTimeoutMs);
  return {
    // No key chosen at all: every key, as the usage says. Placeholders alone name their keys.
    ...(all || keys.length === 0 ? { all: true } : { keys }),
    ...(shell === undefined ? { argv } : { shell_command: shell }),
    cwd: resolve(cwd, args.value("cwd") ?? "."),
    ...(timeout === undefined ? {} : { timeout_ms: timeout }),
  };
}

/** The child's exit code as the CLI's: its own, 124 on timeout, 1 when a signal or nothing ended it. */
export function execExitCode(result: Row): number {
  if (result["timed_out"] === true) return 124;
  const code = result["exit_code"];
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255) return code;
  return 1;
}

async function exec(argv: string[], io: Io, deps: VaultDeps): Promise<number> {
  const args = deps.parse(argv, { value: ["project", "keys", "cwd", "timeout-ms", "sh"], boolean: ["all"] });
  const body = execBody(args, deps.cwd);
  // The call waits for the child: its timeout plus room for kairosd to start, kill, and scrub.
  const wait = Number(body["timeout_ms"] ?? VAULT_LIMITS.defaultExecTimeoutMs) + 30_000;
  const got = await deps.query(deps.endpointOf(args), io, async (c) => c.call("vault.exec", { ...withProject(await projectOf(c, args, deps)), ...body }, wait), deps.auth);
  if (typeof got === "number") return got;
  if (args.has("json")) {
    io.out(`${JSON.stringify(got)}\n`);
    return execExitCode(got);
  }
  if (typeof got["stdout"] === "string" && got["stdout"] !== "") io.out(got["stdout"]);
  if (typeof got["stderr"] === "string" && got["stderr"] !== "") io.err(got["stderr"]);
  const notes = [
    ...(got["truncated"] === true ? [`output cut at ${VAULT_LIMITS.maxOutputBytes} bytes`] : []),
    ...(got["timed_out"] === true ? [`timed out after ${String(body["timeout_ms"] ?? VAULT_LIMITS.defaultExecTimeoutMs)} ms and was stopped`] : []),
    ...(typeof got["signal"] === "string" && got["timed_out"] !== true ? [`ended by ${got["signal"]}`] : []),
  ];
  if (notes.length > 0) io.err(`kairos vault run: ${notes.join("; ")}\n`);
  return execExitCode(got);
}

async function request(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["project", "reason", "kind", ...deps.mutationFlags] });
  const [key, ...extra] = args.positionals;
  if (key === undefined || extra.length > 0 || args.rest.length > 0) throw new UsageError('vault request needs one KEY, as in: kairos vault request STRIPE_API_KEY --reason "run the billing tests"');
  if (!isValidVaultKey(key)) throw new UsageError(`not a vault key name: ${JSON.stringify(key)} (letters, digits and _, not starting with a digit)`);
  const reason = args.value("reason")?.trim();
  if (reason === undefined || reason === "") throw new UsageError('--reason "<why you need it>" is required');
  if (reason.length > VAULT_LIMITS.maxReasonChars) throw new UsageError(`--reason is at most ${VAULT_LIMITS.maxReasonChars} characters`);
  const kind = args.value("kind");
  if (kind !== undefined && !isVaultEntryKind(kind)) throw new UsageError("--kind must be secret or env");
  const endpoint = deps.endpointOf(args);
  let projectId: string | undefined;
  if (args.value("project") !== undefined || deps.auth === null) {
    const got = await deps.query(endpoint, io, async (c) => ({ id: await projectOf(c, args, deps) }), deps.auth);
    if (typeof got === "number") return got;
    projectId = got.id;
  }
  const body = { ...withProject(projectId), key, reason, ...(kind === undefined ? {} : { kind }) };
  return printResult(io, await runMutation("vault.request", body, deps.runOptions(args, endpoint, deps.auth)), args.has("json"), requestLines);
}

export function requestLines(b: Row): string[] {
  const r = (b["request"] ?? {}) as Row;
  return [
    `requested   ${String(r["key"])} (${String(r["kind"])})`,
    `reason      ${String(r["reason"])}`,
    `user        ${b["notified"] === true ? "notified: they add it in Project Review › Vault" : "not notified (notifications are off); it waits in Project Review › Vault"}`,
    "next        once it is added, use it with kairos vault run --keys " + String(r["key"]) + " -- <command>",
  ];
}

async function lock(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  humanOnly("lock", deps);
  const args = deps.parse(argv, { value: ["project", ...deps.mutationFlags] });
  noArgs(args, "lock");
  const endpoint = deps.endpointOf(args);
  const got = await deps.query(endpoint, io, async (c) => ({ id: await projectOf(c, args, deps) }), null);
  if (typeof got === "number") return got;
  return printResult(io, await runMutation("vault.lock", { project_id: got.id }, deps.runOptions(args, endpoint, null)), args.has("json"), (b) => statusLines((b["status"] ?? {}) as Row));
}

async function unlock(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  humanOnly("unlock", deps);
  const args = deps.parse(argv, { value: ["project"] });
  noArgs(args, "unlock");
  const endpoint = deps.endpointOf(args);
  const before = await deps.query(endpoint, io, async (c) => {
    const id = (await projectOf(c, args, deps))!;
    return { id, status: (await c.call("vault.status", { project_id: id }))["status"] as Row };
  }, null);
  if (typeof before === "number") return before;
  if (before.status["locked"] !== true) {
    io.out(args.has("json") ? `${JSON.stringify({ status: before.status, unlocked: false })}\n` : "The Vault is already unlocked.\n");
    return EXIT.ok;
  }
  const label = isVaultProtectionMode(before.status["protection"]) && before.status["protection"] === "system_password" ? "Mac login password" : "Vault password";
  const password = await readPassword(deps.stdin, io, `${label}: `);
  if (password.length > VAULT_LIMITS.maxPassphraseLength) throw new UsageError(`the password is at most ${VAULT_LIMITS.maxPassphraseLength} characters`);
  // Sent directly, not through runMutation: its journal would keep the password on disk.
  const after = await deps.query(endpoint, io, async (c) => c.call("vault.unlock", { command_id: uuidv7((deps.now ?? Date.now)()), project_id: before.id, password }), null);
  if (typeof after === "number") return after;
  io.out(args.has("json") ? `${JSON.stringify({ status: after["status"], unlocked: true })}\n` : `vault.unlock done\n${statusLines((after["status"] ?? {}) as Row).map((l) => `  ${l}`).join("\n")}\n`);
  return EXIT.ok;
}

async function audit(argv: string[], io: Io, deps: VaultDeps): Promise<ExitCode> {
  humanOnly("audit", deps);
  const args = deps.parse(argv, { value: ["project", "limit"] });
  noArgs(args, "audit");
  const limit = intFlag(args, "limit", 50, 1, VAULT_LIMITS.maxAuditEntries);
  const got = await deps.query(deps.endpointOf(args), io, async (c) => c.call("vault.audit", { project_id: await projectOf(c, args, deps), limit }), null);
  if (typeof got === "number") return got;
  const entries = (got["entries"] ?? []) as Row[];
  io.out(args.has("json") ? `${JSON.stringify({ entries })}\n` : `${auditLines(entries).join("\n")}\n`);
  return EXIT.ok;
}

// ---------------------------------------------------------------- password input

/**
 * One line of password: from a TTY with echo off (raw mode), else the first line of piped stdin.
 * Ctrl-C or Ctrl-D on an empty prompt cancels. The text is never echoed, logged, or journaled.
 */
export async function readPassword(stdin: NodeJS.ReadableStream | undefined, io: Io, prompt: string): Promise<string> {
  if (stdin === undefined) throw new UsageError("vault unlock reads the password from a terminal or stdin, and neither is available");
  const tty = stdin as NodeJS.ReadStream;
  const password = tty.isTTY === true && typeof tty.setRawMode === "function" ? await readHidden(tty, io, prompt) : await readFirstLine(stdin);
  if (password === "") throw new UsageError("no password given; nothing was sent");
  return password;
}

function readHidden(tty: NodeJS.ReadStream, io: Io, prompt: string): Promise<string> {
  io.err(prompt);
  return new Promise((done, fail) => {
    let text = "";
    const finish = (error: Error | null) => {
      tty.removeListener("data", onData);
      tty.setRawMode(false);
      tty.pause();
      io.err("\n");
      if (error === null) done(text);
      else fail(error);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString("utf8")) {
        if (ch === "\r" || ch === "\n") return finish(null);
        if (ch === "\u0003") return finish(new UsageError("cancelled; nothing was sent"));
        if (ch === "\u0004") return finish(text === "" ? new UsageError("cancelled; nothing was sent") : null);
        if (ch === "\u007f" || ch === "\b") text = [...text].slice(0, -1).join("");
        else if (ch >= " ") text += ch;
      }
    };
    tty.setRawMode(true);
    tty.resume();
    tty.on("data", onData);
  });
}

async function readFirstLine(stdin: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stdin) {
    text += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
    if (text.includes("\n") || text.length > VAULT_LIMITS.maxPassphraseLength + 2) break;
  }
  return text.split(/\r?\n/)[0]!;
}

// ---------------------------------------------------------------- dispatch

/** The refusal for a verb that would print or change a value. Exported for tests. */
export function refusalFor(verb: string): string | null {
  if (READ_VERBS.has(verb)) {
    return `kairos vault ${verb}: refused. No kairos command prints a vault value. The user views values only in the Kairos desktop app (Project Review › Vault, View button).\nAgents use a value without seeing it: kairos vault run [--keys K1,K2] -- <command>, or ask for a missing one with kairos vault request <KEY> --reason "<why>".\n`;
  }
  if (DESKTOP_VERBS.has(verb)) {
    return `kairos vault ${verb}: refused. Vault entries are added, changed, imported, and deleted only in the Kairos desktop app (Project Review › Vault), so a value never passes through a shell.\nAn agent that needs a key asks for it with kairos vault request <KEY> --reason "<why>".\n`;
  }
  return null;
}

export async function vaultCommand(verb: string | undefined, argv: string[], io: Io, deps: VaultDeps): Promise<number> {
  if (verb === "status") return await status(argv, io, deps);
  if (verb === "list" || verb === "ls") return await list(argv, io, deps);
  if (verb === "run" || verb === "exec") return await exec(argv, io, deps);
  if (verb === "request") return await request(argv, io, deps);
  if (verb === "lock") return await lock(argv, io, deps);
  if (verb === "unlock") return await unlock(argv, io, deps);
  if (verb === "audit") return await audit(argv, io, deps);
  const refusal = verb === undefined ? null : refusalFor(verb.toLowerCase());
  if (refusal !== null) {
    io.err(refusal);
    return EXIT.refused;
  }
  throw new UsageError(`unknown vault command ${verb ?? "(none)"}; use status, list, run, request, lock, unlock, or audit`);
}
