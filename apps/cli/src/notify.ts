// KAI-156: `kairos notify`, a message to the user that goes where Kairos's own attention goes.
// It sends `attention.notify`, a receipted, journaled KSP Mutation: kairosd raises one attention
// record (kind requested, reason notify) on the task, and M20 device delivery routes it by the
// "notice" class of the notify.* settings (This Mac, email, iMessage). A lost answer is asked
// again with the same command_id, so a retry never notifies twice.
//
// In an agent's tool shell (KAIROS_REPORT_TOKEN set) the CLI connects with that token, kairosd
// names the agent on the record, and the task must be the agent's own (KAI-155: --task defaults
// to it there). --file attaches a Markdown
// file: the CLI reads it here (the caller's folder access and sandbox apply) and kairosd stores a
// copy under the task folder, so the notice keeps what was sent even if the original changes.
import { readFileSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { NOTICE_AUTO_CLEAR_MAX_MINUTES } from "@kairos/domain/notifications";
import { type Parsed, UsageError } from "./args.js";
import type { Connection, RuntimeAuth } from "./connect.js";
import { agentIdentity } from "./data.js";
import type { Endpoint } from "./endpoint.js";
import type { ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";
import { THIS_HOST } from "@kairos/domain/host";

export const NOTIFY_USAGE = `  kairos notify [--task <KEY|task_id>] --title <text> --body <text> [--file <absolute path to a .md file>] [--auto-clear <duration|off>] [--clear-unseen]
                notify the user through the notify settings (This ${THIS_HOST}, email, iMessage) and the
                app's attention list; the .md file is attached and opens from the notice. In an
                agent's tool shell the notice names the agent and must be on its own task, which
                --task defaults to; elsewhere --task is required.
                Keep --title short and --body to 1 to 3 short sentences, need-to-know only: the
                outcome, the time if it matters, and exact QA or action items. No commit hashes,
                file paths, branch names, internal IDs, test counts, or implementation detail;
                put a detailed report in the .md file and attach it with --file.
                --auto-clear <duration|off> (e.g. 30m, 6h, 3d, or off; default follows Settings,
                3 days after viewed) controls when the card clears. Keeping the default so the user
                sees the notice first is recommended (clicking a task counts as viewing it);
                --clear-unseen starts the countdown immediately.`;

/** At most this many bytes of Markdown travel with a notice (one KSP control frame). */
export const NOTIFY_FILE_MAX_BYTES = 196_608;
export const NOTIFY_TITLE_MAX = 200;
export const NOTIFY_BODY_MAX = 4000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What `kairos notify` needs from cli.ts (a subset of the library commands' dependencies). */
export interface NotifyDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint, auth: RuntimeAuth | null): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>, auth: RuntimeAuth | null): Promise<T | ExitCode>;
  findTask(connection: Connection, value: string): Promise<Record<string, unknown>>;
  auth: RuntimeAuth | null;
  mutationFlags: readonly string[];
}

export type NotifyFile = { name: string; source_path: string; text: string };

/**
 * The attached file, read and checked before anything connects: an absolute path to an existing
 * regular .md file of valid UTF-8, at most NOTIFY_FILE_MAX_BYTES. Anything else is a usage error.
 */
export function readNotifyFile(path: string): NotifyFile {
  if (!isAbsolute(path)) throw new UsageError(`--file must be an absolute path, got ${JSON.stringify(path)}`);
  const name = basename(path);
  if (!/\.md$/i.test(name) || name.startsWith(".")) throw new UsageError(`--file must be a Markdown (.md) file, got ${JSON.stringify(name)}`);
  if (name.length > 120) throw new UsageError("--file's name is over 120 characters");
  let size: number;
  try {
    const info = statSync(path);
    if (!info.isFile()) throw new UsageError(`--file is not a regular file: ${path}`);
    size = info.size;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    throw new UsageError(code === "ENOENT" ? `--file does not exist: ${path}` : `--file cannot be read (${code ?? "error"}): ${path}`);
  }
  if (size > NOTIFY_FILE_MAX_BYTES) throw new UsageError(`--file is ${size} bytes; a notice attaches at most ${NOTIFY_FILE_MAX_BYTES}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  } catch (error) {
    if (error instanceof TypeError) throw new UsageError(`--file is not UTF-8 text: ${path}`);
    throw new UsageError(`--file cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}): ${path}`);
  }
  return { name, source_path: path, text };
}

/** Parse `--auto-clear <duration|off>` into minutes (1..NOTICE_AUTO_CLEAR_MAX_MINUTES) or null for never. */
export function parseAutoClear(raw: string): number | null {
  const clean = raw.trim().toLowerCase();
  if (clean === "off" || clean === "never") return null;
  const match = clean.match(/^(\d+)\s*([mhd]?)$/);
  if (match === null) {
    throw new UsageError(`--auto-clear must be <N>[m|h|d] or off (got ${JSON.stringify(raw)})`);
  }
  const amount = Number(match[1]);
  const unit = match[2] === "" ? "m" : match[2];
  const multiplier = unit === "d" ? 1440 : unit === "h" ? 60 : 1;
  const minutes = amount * multiplier;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > NOTICE_AUTO_CLEAR_MAX_MINUTES) {
    throw new UsageError(`--auto-clear must be between 1m and 30d (${NOTICE_AUTO_CLEAR_MAX_MINUTES} minutes), or off`);
  }
  return minutes;
}

/** The request body without task_id: title, body, attached file or null, and optional auto-clear fields. Throws UsageError. */
export function notifyFields(args: Parsed): {
  title: string;
  body: string;
  file: NotifyFile | null;
  auto_clear_minutes?: number | null;
  clear_unseen?: boolean;
} {
  if (args.positionals.length > 0) throw new UsageError(`kairos notify takes flags only, got ${JSON.stringify(args.positionals[0])}`);
  if (args.rest.length > 0) throw new UsageError("kairos notify takes no arguments after --");
  const title = args.value("title");
  if (title === undefined || title.trim() === "") throw new UsageError("--title is required");
  if (Array.from(title).length > NOTIFY_TITLE_MAX) throw new UsageError(`--title is over ${NOTIFY_TITLE_MAX} characters`);
  const body = args.value("body");
  if (body === undefined) throw new UsageError("--body is required");
  if (body.length > NOTIFY_BODY_MAX) throw new UsageError(`--body is over ${NOTIFY_BODY_MAX} characters`);
  const file = args.value("file");
  const autoClear = args.value("auto-clear");
  const clearUnseen = args.has("clear-unseen");
  return {
    title: title.trim(),
    body,
    file: file === undefined ? null : readNotifyFile(file),
    ...(autoClear !== undefined ? { auto_clear_minutes: parseAutoClear(autoClear) } : {}),
    ...(clearUnseen ? { clear_unseen: true } : {}),
  };
}

/**
 * KAI-155: the agent's own report token never travels in a notice (email and iMessage carry the text
 * off the Mac). kairosd also redacts known secret shapes; it cannot know this token's plain text.
 */
export function withoutToken<T extends { title: string; body: string }>(fields: T, auth: RuntimeAuth | null): T {
  const token = auth?.token ?? "";
  if (token.length < 16) return fields;
  const scrub = (text: string) => text.split(token).join("[REDACTED:report_token]");
  return { ...fields, title: scrub(fields.title), body: scrub(fields.body) };
}

export function notifyLines(body: Record<string, unknown>): string[] {
  const notice = (body["notice"] ?? {}) as { title?: unknown; file?: { path?: unknown } | null };
  return [
    `notice      ${String(body["attention_id"])}`,
    `task        ${String(body["task_id"])}${body["agent_id"] ? `  agent ${String(body["agent_id"])}` : ""}`,
    `title       ${String(notice.title ?? "")}`,
    ...(notice.file ? [`file        tasks/<KEY>/${String(notice.file.path)}`] : []),
  ];
}

export async function notifyCommand(argv: string[], io: Io, deps: NotifyDeps): Promise<ExitCode> {
  const args = deps.parse(argv, { value: ["task", "title", "body", "file", "auto-clear", ...deps.mutationFlags], boolean: ["clear-unseen"] });
  const task = args.value("task");
  const auth = deps.auth;
  if (task === undefined && auth === null) throw new UsageError("--task <KEY|task_id> is required outside an agent's tool shell (KAIROS_REPORT_TOKEN unset)");
  const fields = withoutToken(notifyFields(args), auth);
  const endpoint = deps.endpointOf(args);
  if (task === undefined) {
    // KAI-155: an agent notifies only on its own task, so its report token names the task.
    const own = await deps.query(endpoint, io, agentIdentity, auth);
    if (typeof own === "number") return own;
    const result = await runMutation("attention.notify", { task_id: own.task_id, ...fields }, deps.runOptions(args, endpoint, auth));
    return printResult(io, result, args.has("json"), notifyLines);
  }
  let taskId = task;
  if (!UUID.test(task)) {
    const found = await deps.query(endpoint, io, (c) => deps.findTask(c, task), auth);
    if (typeof found === "number") return found;
    taskId = String(found["task_id"]);
  }
  const result = await runMutation("attention.notify", { task_id: taskId, ...fields }, deps.runOptions(args, endpoint, auth));
  return printResult(io, result, args.has("json"), notifyLines);
}
