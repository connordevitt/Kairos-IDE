// M2 section 3: the command line both candidates accept, and its exit codes.
import { isAbsolute } from "node:path";
import { LIMITS, MAX_ROWS } from "@kairos/ksp/pty";

export const EXIT = Object.freeze({ drained: 0, endpointServed: 10, tokenUnreadable: 11, invalidConfig: 12, internal: 70 });

export type Config = {
  endpoint: string;
  tokenFile: string;
  model: "process" | "none";
  modelEntry: string | null;
  nodePath: string | null;
  logFile: string | null;
  /** The live-session cap (KAI-178): LIMITS.max_sessions, or a lower `--max-sessions`. */
  maxSessions: number;
  /** Live rows plus exit records (KAI-178): MAX_ROWS, or a lower `--max-rows`. */
  maxRows: number;
};

const FLAGS = new Set(["--endpoint", "--token-file", "--model", "--model-entry", "--node-path", "--log-file", "--max-sessions", "--max-rows"]);
const MAX_SOCKET_PATH = 100;

/** A limit a flag may lower, never raise: the number, or why the value is refused. */
function lowered(flag: string, text: string | undefined, ceiling: number): number | string {
  if (text === undefined) return ceiling;
  const value = /^[0-9]+$/.test(text) ? Number(text) : 0;
  return value >= 1 && value <= ceiling ? value : `${flag} must be a whole number from 1 to ${ceiling}, got ${text}`;
}

export function parseConfig(argv: readonly string[], platform: NodeJS.Platform = process.platform): Config | string {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    if (!FLAGS.has(flag)) {
      return `unknown flag ${flag}`;
    }
    if (value === undefined) {
      return `${flag} needs a value`;
    }
    if (values.has(flag)) {
      return `${flag} given twice`;
    }
    values.set(flag, value);
  }
  const endpoint = values.get("--endpoint");
  const tokenFile = values.get("--token-file");
  const model = values.get("--model") ?? "process";
  if (endpoint === undefined || tokenFile === undefined) {
    return "--endpoint and --token-file are required";
  }
  if (model !== "process" && model !== "none") {
    return `--model must be process or none, got ${model}`;
  }
  if (platform !== "win32") {
    if (!isAbsolute(endpoint)) {
      return "--endpoint must be an absolute socket path";
    }
    if (Buffer.byteLength(endpoint) > MAX_SOCKET_PATH) {
      return `--endpoint is ${Buffer.byteLength(endpoint)} bytes; the limit is ${MAX_SOCKET_PATH}`;
    }
  } else if (!/^\\\\\.\\pipe\\[^\\]+$/.test(endpoint)) {
    return "--endpoint must be a \\\\.\\pipe\\<name> path on Windows";
  }
  const modelEntry = values.get("--model-entry") ?? null;
  const nodePath = values.get("--node-path") ?? null;
  if (model === "process" && (modelEntry === null || nodePath === null)) {
    return "--model process needs --model-entry and --node-path";
  }
  const maxSessions = lowered("--max-sessions", values.get("--max-sessions"), LIMITS.max_sessions);
  if (typeof maxSessions === "string") return maxSessions;
  const maxRows = lowered("--max-rows", values.get("--max-rows"), MAX_ROWS);
  if (typeof maxRows === "string") return maxRows;
  return { endpoint, tokenFile, model, modelEntry, nodePath, logFile: values.get("--log-file") ?? null, maxSessions, maxRows };
}
