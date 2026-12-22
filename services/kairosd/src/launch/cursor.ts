// Cursor binding: resolve cursor-agent explicitly, never the colliding `agent` or IDE `cursor`.
import { homedir } from "node:os";
import { join } from "node:path";
import { cursorAdapter, CURSOR_PROGRAM, isCursorAgentBinary } from "@kairos/providers";
import { probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

export const cursorHome = (env: Record<string, string | undefined>): string => env["CURSOR_DATA_DIR"]?.trim() || join(env["HOME"] ?? homedir(), ".cursor");
export interface CursorBindingOptions {
  env: Record<string, string | undefined>;
  resolveBinary?: (given: unknown) => string;
}
export function cursorBinding(options: CursorBindingOptions): ProviderBinding {
  return { adapter: cursorAdapter, async prepare(input) {
    // Passing the program itself prevents the unmodified shared registry from selecting Cursor.app.
    const binary = (options.resolveBinary ?? (given => providerBinary(CURSOR_PROGRAM, given, options.env)))(input.options["binary"]);
    if (!isCursorAgentBinary(binary)) throw new Error("Cursor requires cursor-agent; agent and the Cursor IDE launcher are excluded");
    const env: Record<string, string> = {};
    for (const key of ["HOME", "PATH", "AGENT_CLI_CREDENTIAL_STORE", "CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR"]) if (options.env[key] !== undefined) env[key] = options.env[key]!;
    const probe = await cursorAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }) });
    // No credentials copied into prepared launch metadata. Provider-owned stored login remains
    // available through HOME. Env-only auth needs a spawn-time secret_ref integration (handoff).
    const launchEnv = Object.fromEntries(["AGENT_CLI_CREDENTIAL_STORE", "CURSOR_CONFIG_DIR", "CURSOR_DATA_DIR"].flatMap(key => options.env[key] === undefined ? [] : [[key, { literal: options.env[key]! }]]));
    return { entry: probe.entry, version: probe.version, provider_home: cursorHome(options.env), env: launchEnv, request: { binary, runtime_version: probe.version } };
  } };
}
