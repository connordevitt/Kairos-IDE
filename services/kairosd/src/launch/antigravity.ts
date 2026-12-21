// Native Antigravity CLI binding (KAI-218). Uses the real provider home; never copies credentials or
// writes the user's settings, trusted folders or hooks.
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityAdapter, inspectHookClient, type HookClientFacts } from "@kairos/providers";
import { antigravitySignIn } from "./antigravity-sign-in.js";
import { installHookClient, probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/** agy's own data folder; it documents no variable that moves it. */
export const antigravityHome = (env: Record<string, string | undefined>): string => join(env["HOME"] ?? homedir(), ".gemini", "antigravity-cli");

export interface AntigravityBindingOptions {
  /** `<support>`: the shared hook client installs under it, owner-only. */
  supportDir: string;
  /** kairosd's KSP socket, where the status line command reports. */
  socketPath: string;
  env: Record<string, string | undefined>;
  /** The node the status line command runs under; default: kairosd's own. */
  node?: string;
  resolveBinary?: (given: unknown) => string;
  trace?: (event: string, fields: object) => void;
}

export function antigravityBinding(options: AntigravityBindingOptions): ProviderBinding {
  return { adapter: antigravityAdapter, async prepare(input) {
    const binary = (options.resolveBinary ?? ((given) => providerBinary("antigravity", given, options.env)))(input.options["binary"]);
    const env: Record<string, string> = {};
    for (const k of ["HOME", "PATH"]) if (options.env[k] !== undefined) env[k] = options.env[k]!;
    const probe = await antigravityAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env }) });
    let client: HookClientFacts | null = null;
    try {
      client = inspectHookClient({ node: realpathSync(options.node ?? process.execPath), script: installHookClient(options.supportDir), socket: options.socketPath });
    } catch (error) {
      // No installed client: status reports are off for this launch, never a failed launch (M3).
      options.trace?.("launch.antigravity_status_off", { problem: (error as Error).message.slice(0, 200) });
    }
    const signIn = Object.entries(antigravitySignIn(options.env)).map(([name, literal]) => [name, { literal }] as const);
    return { entry: probe.entry, version: probe.version, provider_home: antigravityHome(options.env), env: Object.fromEntries(signIn),
      request: { binary, runtime_version: probe.version, hook_client: client, tmp_roots: [realpathSync(options.env["TMPDIR"] ?? tmpdir())] } };
  } };
}
