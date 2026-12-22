// OpenRouter binding (KAI-344): Ori Code through `ori`. Uses the user's own Ori sign-in; never reads,
// copies or writes credentials or `~/.ori`. Kairos owns only the conversation stores it creates.
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { openrouterAdapter } from "@kairos/providers";
import { probeRun } from "./codex.js";
import type { ProviderBinding } from "./pipeline.js";
import { providerBinary } from "./resolve-binary.js";

/** Where Kairos keeps each Ori conversation's store. It holds transcripts, so only its owner may read it. */
export const openrouterHome = (supportDir: string): string => join(supportDir, "openrouter");

export interface OpenRouterBindingOptions {
  /** `<support>`: the conversation stores live under it. */
  supportDir: string;
  env: Record<string, string | undefined>;
  /** The node that runs the launch script; default: kairosd's own. */
  node?: string;
  resolveBinary?: (given: unknown) => string;
}

export function openrouterBinding(options: OpenRouterBindingOptions): ProviderBinding {
  return { adapter: openrouterAdapter, async prepare(input) {
    const binary = (options.resolveBinary ?? ((given) => providerBinary("openrouter", given, options.env)))(input.options["binary"]);
    const home = options.env["HOME"] ?? homedir();
    const path = [...new Set([dirname(binary), "/opt/homebrew/bin", "/usr/local/bin", join(home, ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin", ...(options.env["PATH"] ?? "").split(delimiter).filter((p) => isAbsolute(p))])].join(delimiter);
    // Even `ori --version` writes under HOME and may report usage, so the probe runs in a scratch home.
    const scratch = mkdtempSync(join(tmpdir(), "kairos-ori-probe-"));
    let probe;
    try {
      probe = await openrouterAdapter.probe({ os: "macos", binary, run: (argv, run) => probeRun(argv, { timeoutMs: run.timeoutMs, env: { HOME: scratch, PATH: path, ORI_TELEMETRY: "0", ORI_NO_UPDATE_CHECK: "1" } }) });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    const stores = openrouterHome(options.supportDir);
    mkdirSync(stores, { recursive: true, mode: 0o700 });
    chmodSync(stores, 0o700);
    return { entry: probe.entry, version: probe.version, provider_home: stores, env: { PATH: { literal: path } },
      request: { binary, runtime_version: probe.version, ori_node: realpathSync(options.node ?? process.execPath), ori_store_root: stores } };
  } };
}
