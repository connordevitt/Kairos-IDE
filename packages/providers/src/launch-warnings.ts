// KAI-156 lane H: launch options that cannot apply to the installed provider CLI. A version outside
// every reviewed manifest entry runs with generic behavior: no permission flags and no turn-end
// signal. The launch still runs; the client that asked for the option is told it has no effect
// (`warnings` in session.create's and schedule.add's answers). Pure: the caller probes the version.
import type { ProviderAdapter } from "./adapter.js";
import { gatedValue, hookPolicy, type ManifestEntry } from "./manifest.js";
import { permissionPlan, type PermissionMode, type PermissionProvider } from "./permissions.js";

export const PROVIDER_NAMES: Readonly<Record<PermissionProvider, string>> = { claude: "Claude Code", codex: "Codex", kimi: "Kimi Code", copilot: "Copilot CLI", gemini: "Gemini CLI", antigravity: "Antigravity CLI", openrouter: "OpenRouter (Ori)", grok: "Grok Build CLI", opencode: "OpenCode" };

export interface LaunchOptionInput {
  entry: ManifestEntry;
  /** The probed CLI version; null when the probe could not read it. */
  version: string | null;
  /** The launch's own `provider_options.permissions`. */
  permissions?: PermissionMode | undefined;
  /** Settings' mode for this provider, when the launch names none. */
  settings_permissions?: PermissionMode | undefined;
  idle_exit_minutes?: number | undefined;
  /** This launch's `runtime.hooks`; absent before a launch (schedule.add), when the entry's policy decides. */
  hooks?: "enabled" | "gated" | "off" | "none" | undefined;
}

/** Whether Kairos sees this launch's turns end: a ranked hook source, or a transcript it tails. */
function seesTurnEnd(adapter: ProviderAdapter, input: LaunchOptionInput): boolean {
  if (input.entry.adapter !== "full") return false;
  if (adapter.transcriptSource?.(input.entry)) return true;
  const hooks = input.hooks === undefined ? hookPolicy(input.entry) === "enabled" : input.hooks === "enabled";
  const map = gatedValue(input.entry.status_sources.find((s) => s.kind === "hook")?.maps_to_runtime_states);
  return hooks && map !== null && Object.values(map).includes("waiting_input");
}

/** One sentence or two per requested option that will not apply; [] when everything asked for does. */
export function launchOptionWarnings(adapter: ProviderAdapter, input: LaunchOptionInput): string[] {
  const { entry, version } = input;
  const generic = adapter.provider === "generic";
  const name = PROVIDER_NAMES[adapter.provider as PermissionProvider] ?? adapter.provider;
  const reviewed = entry.adapter === "full";
  const why = generic ? "Kairos runs this command as a plain terminal program"
    : reviewed ? `Kairos's hooks are off for this ${name} launch`
    : version === null ? `Kairos could not read the installed ${name} version`
    : `Kairos has not reviewed ${name} ${version}`;
  const out: string[] = [];
  const asked = input.permissions ?? (input.settings_permissions === "ask" ? undefined : input.settings_permissions);
  if (asked !== undefined && !generic) {
    const source = input.permissions === undefined ? `The Settings permission mode "${asked}" for ${name}` : `--permissions ${asked}`;
    if (!reviewed) out.push(`${source} will not apply: ${why}, so it adds no permission flags. ${name} uses its own configured default and may stop at approval prompts.`);
    else {
      const notice = permissionPlan(entry, asked, name).notice;
      if (notice !== null) out.push(`${source} will not apply: ${notice}`);
    }
  }
  const idle = input.idle_exit_minutes;
  if (idle !== undefined && !seesTurnEnd(adapter, input)) {
    out.push(`${idle === 0 ? "--exit-when-done" : `--exit-when-idle ${idle}`} will not apply${generic ? " unless the command reports its own turn ends" : ""}: ${why}, so it cannot see when a turn ends. The session stays open until you end it.`);
  }
  return out;
}
