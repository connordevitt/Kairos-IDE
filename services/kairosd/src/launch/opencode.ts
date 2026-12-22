// Native OpenCode binding. Version probes never touch the user's provider data or credentials.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ProviderAdapter } from "@kairos/providers";
import { probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

export const opencodeHome = (env: Record<string, string | undefined>): string => join(env["XDG_DATA_HOME"] ?? join(env["HOME"] ?? homedir(), ".local", "share"), "opencode");
export interface OpenCodeBindingOptions {
  /** Inject the registered opencodeAdapter; keeps this lane independent of the shared export file. */
  adapter: ProviderAdapter;
  env: Record<string, string | undefined>;
  resolveBinary?: (given: unknown) => string;
}
export function opencodeBinding(options: OpenCodeBindingOptions): ProviderBinding {
  if (options.adapter.provider !== "opencode") throw new Error("OpenCode binding requires the OpenCode adapter");
  const adapter = options.adapter;
  return { adapter, async prepare(input) {
    const binary = (options.resolveBinary ?? (given => providerBinary("opencode", given, options.env)))(input.options["binary"]);
    for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) if (options.env[key] !== undefined && !isAbsolute(options.env[key]!)) throw new Error(`${key} must be absolute for OpenCode`);
    const home = options.env["HOME"] ?? homedir();
    const path = [...new Set(["/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), join(home, ".opencode", "bin"), ...(options.env["PATH"] ?? "/usr/bin:/bin").split(":")])].join(":");
    const scratch = mkdtempSync(join(tmpdir(), "kairos-opencode-probe-"));
    let probe;
    try {
      probe = await adapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env: {
        PATH: path, HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), XDG_DATA_HOME: join(scratch, "data"), XDG_STATE_HOME: join(scratch, "state"), XDG_CACHE_HOME: join(scratch, "cache"),
      } }) });
    } finally { rmSync(scratch, { recursive: true, force: true }); }
    const env = { PATH: { literal: path }, ...Object.fromEntries(["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].flatMap(key => options.env[key] === undefined ? [] : [[key, { literal: options.env[key]! }]])) };
    return { entry: probe.entry, version: probe.version, provider_home: opencodeHome(options.env), request: { binary, runtime_version: probe.version }, env };
  } };
}
