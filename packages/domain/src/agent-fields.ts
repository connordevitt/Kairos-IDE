// KAI-104: the pure agent fields of migration 0011, browser-safe (subpath @kairos/domain/agent-fields,
// also used by the desktop demo daemon): launch labels (`cli`, `model`, `effort`) and the activity
// line's stored form. What an agent runs is read from its launch.
// Pure and total: any provider_options shape yields labels, never a refusal, because the
// adapters (packages/providers) own argv validation. The flags follow what the launch surfaces
// build: apps/desktop/src/renderer/launch-options.ts choiceFlags and profilePlan, and
// apps/cli/src/bodies.ts providerCreateBody. The last occurrence of a flag wins, as in each CLI.
import { refuse } from "./errors.js";

export type LaunchLabels = { cli: string | null; model: string | null; effort: string | null };

/** The longest stored label, in code points; a longer value is not a label anyone typed, so it is dropped. */
export const LAUNCH_LABEL_MAX = 80;

/** Login shells the generic adapter may run: alone they label "shell"; with `-c` the command inside them labels. */
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh"]);

const label = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = unquote(value.trim());
  return text === "" || /[\r\n\0]/.test(text) || [...text].length > LAUNCH_LABEL_MAX ? null : text;
};
const unquote = (text: string): string => (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0] ? text.slice(1, -1).trim() : text);
const basename = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const argvOf = (options: unknown): string[] => {
  const argv = typeof options === "object" && options !== null && !Array.isArray(options) ? (options as Record<string, unknown>)["argv"] : undefined;
  return Array.isArray(argv) ? argv.filter((a): a is string => typeof a === "string") : [];
};

/** The value of the last `-m X`, `--model X`, or `--model=X` (whichever names are given) before `--`. */
function flagValue(argv: readonly string[], names: readonly string[]): string | null {
  let found: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i]!;
    if (word === "--") break;
    if (names.includes(word) && i + 1 < argv.length) { found = argv[i + 1]!; i += 1; continue; }
    const long = names.find((name) => name.startsWith("--") && word.startsWith(`${name}=`));
    if (long !== undefined) found = word.slice(long.length + 1);
  }
  return found;
}

/** Codex's `-c model_reasoning_effort="X"` (also `--config`, and `-c=`/`--config=` forms); quotes stripped. */
function codexEffort(argv: readonly string[]): string | null {
  let found: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const word = argv[i]!;
    if (word === "--") break;
    let setting: string | undefined;
    if ((word === "-c" || word === "--config") && i + 1 < argv.length) { setting = argv[i + 1]; i += 1; }
    else if (word.startsWith("-c=") || word.startsWith("--config=")) setting = word.slice(word.indexOf("=") + 1);
    const match = setting === undefined ? null : /^\s*model_reasoning_effort\s*=\s*(.*)$/.exec(setting);
    if (match !== null) found = match[1]!;
  }
  return found;
}

/** The command string a shell runs with `-c` (as in `/bin/zsh -lc "claude --model opus"`), or null. */
function shellCommand(argv: readonly string[]): string | null {
  for (let i = 1; i < argv.length; i += 1) {
    const word = argv[i]!;
    if (word === "--" || !word.startsWith("-") || word.startsWith("--")) return null;
    if (word.slice(1).includes("c")) return argv[i + 1] ?? null;
  }
  return null;
}

function genericLabels(argv: readonly string[], depth: number): LaunchLabels {
  const program = argv[0] === undefined ? "" : basename(argv[0]);
  if (program === "") return { cli: null, model: null, effort: null };
  if (program === "claude") return { cli: "claude", model: label(flagValue(argv, ["--model"])), effort: label(flagValue(argv, ["--effort"])) };
  if (SHELLS.has(program)) {
    const command = shellCommand(argv);
    if (command === null) return { cli: "shell", model: null, effort: null };
    // The shell's own words are not parsed here; whitespace-split is enough to find a CLI and its flags.
    const inner = command.trim().split(/\s+/).filter((w) => w !== "");
    return depth === 0 && inner.length > 0 ? genericLabels(inner.map(unquote), 1) : { cli: "shell", model: null, effort: null };
  }
  return { cli: label(program), model: null, effort: null };
}

/**
 * `launchLabels(provider, provider_options)`: the CLI, model, and effort a launch runs, each
 * null when the launch does not say (the CLI's own default). `start_args` (the first prompt) is
 * never read, so a prompt that mentions `--model` cannot mislabel the agent.
 */
export function launchLabels(provider: string, options: unknown): LaunchLabels {
  const argv = argvOf(options);
  switch (provider) {
    case "codex":
      return { cli: "codex", model: label(flagValue(argv, ["-m", "--model"])), effort: label(codexEffort(argv)) };
    case "kimi": {
      const effort = typeof options === "object" && options !== null && !Array.isArray(options) ? (options as Record<string, unknown>)["effort"] : undefined;
      return { cli: "kimi", model: label(flagValue(argv, ["-m", "--model"])), effort: label(effort) };
    }
    case "claude":
      // KAI-105: the Claude adapter's argv is the user's flags alone; kairosd adds the binary.
      return { cli: "claude", model: label(flagValue(argv, ["--model"])), effort: label(flagValue(argv, ["--effort"])) };
    case "copilot":
      return { cli: "copilot", model: label(flagValue(argv, ["--model"])), effort: label(flagValue(argv, ["--reasoning-effort"])) };
    case "gemini":
      return { cli: "gemini", model: label(flagValue(argv, ["-m", "--model"])), effort: null };
    case "antigravity":
      return { cli: "antigravity", model: label(flagValue(argv, ["--model"])), effort: label(flagValue(argv, ["--effort"])) };
    case "openrouter":
      return { cli: "openrouter", model: label(flagValue(argv, ["--model"])), effort: label(flagValue(argv, ["--effort"])) };
    case "grok":
      return { cli: "grok", model: label(flagValue(argv, ["-m", "--model"])), effort: label(flagValue(argv, ["--effort", "--reasoning-effort"])) };
    case "opencode":
      return { cli: "opencode", model: label(flagValue(argv, ["--model"])), effort: null };
    case "cursor":
      return { cli: "cursor", model: label(flagValue(argv, ["--model"])), effort: null };
    case "generic":
      return genericLabels(argv, 0);
    default:
      return { cli: label(provider), model: null, effort: null };
  }
}

/** The longest activity line, in Unicode code points. */
export const AGENT_ACTIVITY_MAX = 60;

/** C0 and C1 controls, line and paragraph separators: an activity line is one printable line. */
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;

/** The stored form of `text`: trimmed, one line, 1 to 60 code points; null clears. Refuses anything else. */
export function activityText(value: unknown): string | null {
  if (value === null) return null;
  const fail = () => refuse("E_INVALID_ARGUMENT", `text must be null or one line of 1 to ${AGENT_ACTIVITY_MAX} characters`, { field: "text" });
  if (typeof value !== "string") return fail();
  const text = value.trim();
  if (text === "" || NOT_ONE_LINE.test(text) || [...text].length > AGENT_ACTIVITY_MAX) return fail();
  return text;
}
