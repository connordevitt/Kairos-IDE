// `kairos canvas` (M19, docs/modules/m19-canvas.md section 5; KAI-116): the agent side of the
// prototype canvas. Arguments, output fields and next steps mirror Focus Queue's
// `focus-queue-session canvas` (itself ECC's `ecc-ui-canvas`), so an agent's ui-canvas loop works
// by swapping the command name. kairosd owns the session files; this file only talks KSP.
//
//   open    canvas.open (receipted)            await   canvas.reply?, canvas.await loop, canvas.ack
//   typing  canvas.typing (telemetry)          end     canvas.end (receipted)
//   list | pending   canvas.list
//   browser canvas.browser (receipted; KAI-119): the canvas in the user's browser, served by kairosd
import { canvasNextStep as nextStep } from "@kairos/domain/canvas";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { type Parsed, UsageError, intFlag } from "./args.js";
import type { Connection, RuntimeAuth } from "./connect.js";
import { reportAuth } from "./data.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode, KspRequestError, TransportError, describeError } from "./errors.js";
import type { Io } from "./render.js";
import type { RunOptions, RunResult } from "./runner.js";
import { runMutation } from "./runner.js";
import { THIS_HOST } from "@kairos/domain/host";

export const CANVAS_USAGE = `  kairos canvas open <file.html> [--viewport mobile|desktop|custom|WxH] [--title <text>] [--reopen] [--task <KEY>]
  kairos canvas await <file.html> [--reply <message>] [--timeout-ms <n>] [--task <KEY>]
  kairos canvas typing <file.html> [--state thinking|typing|idle] [--task <KEY>]
  kairos canvas end <file.html> [--task <KEY>]
  kairos canvas list | pending [--task <KEY>]
  kairos canvas browser <file.html> [--task <KEY>] [--no-open]`;

export type CanvasDeps = {
  parse: (argv: readonly string[], extra: { value?: readonly string[]; boolean?: readonly string[] }) => Parsed;
  endpointOf: (args: Parsed) => Endpoint;
  runOptions: (args: Parsed, endpoint: Endpoint, auth: RuntimeAuth | null) => RunOptions;
  connect: (endpoint: Endpoint, auth: RuntimeAuth | null, timeoutMs: number) => Promise<Connection>;
  env: NodeJS.ProcessEnv;
  /** For tests: replaces real sleeping between reconnects. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/** One long-poll request; the CLI loops until feedback, the end, or --timeout-ms. */
export const AWAIT_SLICE_MS = 20_000;
/** Consecutive lost connections an await rides out (a kairosd restart or install) before giving up. */
const RECONNECTS = 60;

/** The canonical artifact path, as kairosd computes it: symlinks resolved when the file exists. */
export function canonicalArtifact(file: string, cwd: string = process.cwd()): string {
  const absolute = resolve(cwd, file);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/** FQ UICanvasStore.key: the first 12 hex characters of SHA-256 over the canonical path. */
export function canvasKeyOf(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex").slice(0, 12);
}

/** Names the harness running the CLI, for the presence pill (FQ UICanvasAgentIdentity). */
export function agentName(env: NodeJS.ProcessEnv): string {
  for (const name of ["KAIROS_CANVAS_AGENT", "ECC_CANVAS_AGENT"]) {
    const value = env[name]?.trim();
    if (value) return value.slice(0, 60);
  }
  if (env["CLAUDECODE"] === "1") return "Claude Code";
  if (env["CODEX_HOME"] !== undefined || env["CODEX_SANDBOX"] !== undefined) return "Codex";
  return "Agent";
}

const quoted = (path: string) => (path.includes(" ") ? `"${path}"` : path);
type Item = Record<string, unknown> & { kind?: string; exportPath?: string; editsPath?: string; editCount?: number };

export { nextStep };

function emit(io: Io, output: Record<string, unknown>): void {
  const clean = Object.fromEntries(Object.entries(output).filter(([, value]) => value !== undefined && value !== null));
  io.out(`${JSON.stringify(clean, null, 2)}\n`);
}

function refused(io: Io, error: unknown): ExitCode {
  if (error instanceof KspRequestError) {
    io.err(`kairos canvas: ${error.message.split(":")[0]} refused: ${describeError(error.error)}\n`);
    return error.error.code === "E_AUTH" ? EXIT.unavailable : EXIT.refused;
  }
  if (error instanceof TransportError) {
    io.err(`kairos canvas: ${error.message}\n`);
    return EXIT.unavailable;
  }
  throw error;
}

/** A finished mutation's body, or the exit code after printing why it did not finish. */
function delivered(io: Io, result: RunResult): Record<string, unknown> | ExitCode {
  if (result.status === "done" && result.response?.ok) return result.response.body;
  if (result.response !== null && !result.response.ok) {
    io.err(`kairos canvas: ${result.type} refused: ${describeError(result.response.error)}\n`);
    return result.status === "failed" ? EXIT.failed : EXIT.refused;
  }
  io.err(`kairos canvas: ${result.type} ${result.command_id} has no answer yet (${result.transport ?? "unknown"}); run: kairos retry ${result.command_id}\n`);
  return EXIT.pending;
}

export async function canvasCommand(verb: string | undefined, argv: readonly string[], io: Io, deps: CanvasDeps): Promise<ExitCode> {
  const auth = reportAuth(deps.env);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const now = deps.now ?? Date.now;
  const name = agentName(deps.env);
  const common = ["task"];

  const target = (args: Parsed): { file: string; key: string; task: string | undefined } => {
    if (args.positionals.length !== 1) throw new UsageError(`canvas ${verb} takes exactly one <file.html>`);
    const file = canonicalArtifact(args.positionals[0]!);
    const task = args.value("task");
    return { file, key: canvasKeyOf(file), task };
  };
  const withTask = (body: Record<string, unknown>, task: string | undefined) => (task === undefined ? body : { ...body, task });

  switch (verb) {
    case "open": {
      const args = deps.parse(argv, { value: [...common, "viewport", "title", "command-id", "retries", "timeout-ms"], boolean: ["reopen", "no-open"] });
      const { file, task } = target(args);
      if (task === undefined && auth === null) {
        throw new UsageError("No task: run inside a Kairos agent's tool shell (KAIROS_REPORT_TOKEN) or pass --task <KEY>.");
      }
      const endpoint = deps.endpointOf(args);
      const body = withTask({ path: file, agent_name: name, ...(args.value("viewport") ? { viewport: args.value("viewport") } : {}), ...(args.value("title") ? { title: args.value("title") } : {}), ...(args.has("reopen") ? { reopen: true } : {}) }, task);
      const answer = delivered(io, await runMutation("canvas.open", body, deps.runOptions(args, endpoint, auth)));
      if (typeof answer === "number") return answer;
      const session = answer["session"] as Record<string, unknown>;
      if (answer["status"] === "user-ended") {
        emit(io, { status: "user-ended", key: session["key"], file: session["file"], task: session["task_key"], next_step: "The user ended this canvas in Kairos. Do not reopen it unless they ask; pass --reopen when they do." });
        return EXIT.ok;
      }
      emit(io, {
        status: "open", key: session["key"], file: session["file"], task: session["task_key"], viewer: "Kairos", viewport: session["viewport"],
        next_step: `Run \`kairos canvas await ${quoted(String(session["file"]))}\` in the background and leave it running; it returns when the human chats, applies edits, or clicks Save and Finish.`,
      });
      return EXIT.ok;
    }

    case "await": {
      const args = deps.parse(argv, { value: [...common, "reply", "timeout-ms"] });
      const { file, key, task } = target(args);
      const limit = args.has("timeout-ms") ? intFlag(args, "timeout-ms", 0, 0, 7 * 24 * 3_600_000) : null;
      const endpoint = deps.endpointOf(args);
      const mutationArgs = deps.parse([], {});
      const reply = args.value("reply")?.trim();
      if (reply) {
        const answer = delivered(io, await runMutation("canvas.reply", withTask({ key, text: reply.slice(0, 4_000) }, task), deps.runOptions(mutationArgs, endpoint, auth)));
        if (typeof answer === "number") return answer;
      }
      const started = now();
      let connection: Connection | null = null;
      let lost = 0;
      try {
        for (;;) {
          const remaining = limit === null ? AWAIT_SLICE_MS : Math.max(0, limit - (now() - started));
          const wait = Math.min(AWAIT_SLICE_MS, remaining);
          let answer: Record<string, unknown>;
          try {
            connection ??= await deps.connect(endpoint, auth, wait + 15_000);
            answer = await connection.call("canvas.await", withTask({ key, wait_ms: wait, agent_name: name }, task), wait + 15_000);
            lost = 0;
          } catch (error) {
            if (!(error instanceof TransportError) || (lost += 1) > RECONNECTS) return refused(io, error);
            connection?.close();
            connection = null;
            await sleep(1_000);
            continue;
          }
          const status = answer["status"];
          if (status === "feedback") {
            const ack = delivered(io, await runMutation("canvas.ack", withTask({ key, through: answer["through"] }, task), deps.runOptions(mutationArgs, endpoint, auth)));
            if (typeof ack === "number") return ack;
            const items = answer["items"] as Item[];
            const ended = answer["session_ended"] === true;
            emit(io, { status: "feedback", items, sessionEnded: ended ? true : undefined, endedBy: ended ? answer["ended_by"] : undefined, next_step: nextStep(items, ended, String(answer["file"] ?? file)) });
            return EXIT.ok;
          }
          if (status === "ended") {
            emit(io, {
              status: "ended", endedBy: answer["ended_by"],
              next_step: answer["ended_by"] === "user" ? "The human ended the canvas without saving. Stop polling and report in chat; do not reopen uninvited." : "Session ended. Stop polling.",
            });
            return EXIT.ok;
          }
          if (limit !== null && now() - started >= limit) {
            emit(io, { status: "waiting" });
            return EXIT.ok;
          }
        }
      } finally {
        connection?.close();
      }
    }

    case "typing": {
      const args = deps.parse(argv, { value: [...common, "state"] });
      const { key, task } = target(args);
      const state = args.value("state") ?? "typing";
      if (!["thinking", "typing", "idle"].includes(state)) throw new UsageError(`state must be thinking, typing, or idle (got ${state})`);
      const endpoint = deps.endpointOf(args);
      let connection: Connection | null = null;
      try {
        connection = await deps.connect(endpoint, auth, 15_000);
        const answer = await connection.call("canvas.typing", withTask({ key, state }, task));
        emit(io, { status: "ok", presence: answer["presence"] });
        return EXIT.ok;
      } catch (error) {
        return refused(io, error);
      } finally {
        connection?.close();
      }
    }

    case "end": {
      const args = deps.parse(argv, { value: [...common, "command-id", "retries", "timeout-ms"] });
      const { key, task } = target(args);
      const endpoint = deps.endpointOf(args);
      const answer = delivered(io, await runMutation("canvas.end", withTask({ key, by: "agent" }, task), deps.runOptions(args, endpoint, auth)));
      if (typeof answer === "number") return answer;
      emit(io, { status: "ended", endedBy: "agent" });
      return EXIT.ok;
    }

    case "list":
    case "pending": {
      const args = deps.parse(argv, { value: common });
      if (args.positionals.length > 0) throw new UsageError(`canvas ${verb} takes no file`);
      const endpoint = deps.endpointOf(args);
      let connection: Connection | null = null;
      try {
        connection = await deps.connect(endpoint, auth, 15_000);
        const answer = await connection.call("canvas.list", withTask(verb === "pending" ? { pending_only: true } : {}, args.value("task")));
        const sessions = (answer["sessions"] as Record<string, unknown>[]).map((s) => ({
          key: s["key"], file: s["file"], task: s["task_key"], title: s["title"] === "" ? String(s["file"]).split("/").pop() : s["title"],
          status: s["status"], pending: s["pending"], presence: s["presence"], viewer: s["viewer"],
        }));
        emit(io, {
          status: "ok", sessions,
          next_step: verb === "pending" && sessions.length > 0 ? "Feedback is waiting. Run `kairos canvas await <file>` for each session to receive it." : undefined,
        });
        return EXIT.ok;
      } catch (error) {
        return refused(io, error);
      } finally {
        connection?.close();
      }
    }

    case "browser": {
      // KAI-119: canvas.browser is a desktop and CLI row (never an agent's hook token, never
      // remote), so this connects with the CLI's own credentials even in an agent's tool shell.
      const args = deps.parse(argv, { value: [...common, "command-id", "retries", "timeout-ms"], boolean: ["no-open"] });
      const { file, key, task } = target(args);
      const endpoint = deps.endpointOf(args);
      const open = !args.has("no-open");
      const answer = delivered(io, await runMutation("canvas.browser", withTask({ key, open }, task), deps.runOptions(args, endpoint, null)));
      if (typeof answer === "number") return answer;
      emit(io, {
        status: "ok", key, file, url: answer["url"], opened: open ? answer["opened"] === true : undefined,
        next_step: open && answer["opened"] !== true ? `Open the url in a browser on this ${THIS_HOST}.` : undefined,
      });
      return EXIT.ok;
    }

    default:
      throw new UsageError(`canvas needs open, await, typing, end, list, pending, or browser\n${CANVAS_USAGE}`);
  }
}
