// KAI-104: what an agent box in a task card says about its agent. Pure rules,
// so the row, the Inspector, and the tests share one answer:
//   title     the agent's title; else the task's title for a lone agent; else "<CLI> agent"
//   label     CLI · model · effort ("Claude · Opus 5.5 · xhigh")
//   scope     the agent's description; else, for a lone agent, the task summary as "Whole task"
//   activity  the one-phrase live status kairosd records per prompt, with its age
// The KAI-104 AgentView fields (cli, model, effort, activity, activity_at) are
// read defensively: agents launched before agent B's change carry none of them.
import type { AgentView } from "@kairos/ksp/ksp";
import { formatAge, joinDisplayParts } from "@kairos/domain/format-status";
import { MODEL_CHOICES, modelChoiceLabel, type LaunchProfile } from "../launch-options.js";

/** AgentView plus the KAI-104 launch facts and live status line (absent until agent B lands). */
export type LabeledAgent = AgentView & {
  title?: string | null;
  description?: string | null;
  cli?: string | null;
  model?: string | null;
  effort?: string | null;
  activity?: string | null;
  activity_at?: string | null;
  created_at?: string | number | null;
};
/** The task fields the title and scope fall back to. */
export type AgentTaskContext = { title: string; summary?: string | null; agentCount: number };

/** Backend cap on the activity phrase; longer text is cut here too, so a bad writer never widens the box. */
export const ACTIVITY_MAX = 60;

const field = (agent: AgentView, key: string): string | null => {
  const value = (agent as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
};

const CLI_NAMES: Record<string, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode", cursor: "Cursor", shell: "Shell" };
/** The CLIs that take a model, so a missing model means "the CLI's default", never "no model". */
const MODEL_CLIS = new Set(["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "grok", "opencode", "cursor"]);

/** "Claude", "Codex", "Kimi", "Shell", or the command's own name; before KAI-104, the provider with generic as "Command". */
export function cliLabel(agent: AgentView): string {
  const cli = field(agent, "cli");
  if (cli !== null) return CLI_NAMES[cli.toLowerCase()] ?? cli;
  if (agent.provider === "generic") return "Command";
  return CLI_NAMES[agent.provider] ?? agent.provider;
}

/** The glyph key: the CLI when known (so Claude gets its own mark), else the provider. */
export function agentGlyphKey(agent: AgentView): string {
  return field(agent, "cli")?.toLowerCase() ?? agent.provider;
}

/** A model id's human label from the launch dropdowns (the CLI's list first), else the raw id. */
export function modelLabel(cli: string | null, model: string): string {
  const profiles = Object.keys(MODEL_CHOICES) as LaunchProfile[];
  const own = profiles.filter((p) => p === cli);
  for (const profile of [...own, ...profiles]) {
    const label = modelChoiceLabel(profile, model);
    if (label !== undefined) return label;
  }
  return model;
}

/** The label line's parts: CLI, then model ("default model" for a model CLI without one), then effort when set. */
export function agentLabelParts(agent: AgentView): string[] {
  const cli = field(agent, "cli")?.toLowerCase() ?? null;
  const model = field(agent, "model");
  const effort = field(agent, "effort");
  const parts = [cliLabel(agent)];
  if (model !== null) parts.push(modelLabel(cli, model));
  else if (cli !== null && MODEL_CLIS.has(cli)) parts.push("default model");
  if (effort !== null) parts.push(effort);
  return parts;
}

export const agentLabel = (agent: AgentView): string => joinDisplayParts(agentLabelParts(agent));

/** The agent's main label, never a bare short ID: its title, the task's title when it is the only agent, else "<CLI> agent". */
export function agentDisplayTitle(agent: AgentView, task?: AgentTaskContext): string {
  const title = field(agent, "title");
  if (title !== null) return title;
  if (task !== undefined && task.agentCount === 1 && task.title.trim() !== "") return task.title.trim();
  return `${cliLabel(agent)} agent`;
}

export type AgentScope = { text: string; wholeTask: boolean };
/** The agent's description; with none, a lone agent takes the task summary as its scope; several agents show nothing. */
export function agentScope(agent: AgentView, task?: AgentTaskContext): AgentScope | null {
  const description = field(agent, "description");
  if (description !== null) return { text: description, wholeTask: false };
  if (task === undefined || task.agentCount !== 1) return null;
  const summary = (task.summary ?? "").replace(/\s+/g, " ").trim();
  return summary === "" ? null : { text: summary, wholeTask: true };
}

export type AgentActivity = { text: string; live: boolean; tooltip: string };
/**
 * The agent's one-phrase status, or null. `live` while its status is running
 * (and not stale), which the row emphasizes; any other state mutes it. The
 * tooltip carries the full phrase and its age in the shared formatter's units.
 */
export function agentActivity(agent: AgentView, now: number, stale = false): AgentActivity | null {
  const raw = field(agent, "activity");
  if (raw === null) return null;
  const text = raw.length > ACTIVITY_MAX ? `${raw.slice(0, ACTIVITY_MAX - 1)}…` : raw;
  const at = Date.parse(field(agent, "activity_at") ?? "");
  const tooltip = Number.isNaN(at) ? raw : `${raw}\nUpdated ${formatAge(now - at)} ago`;
  const live = !stale && agent.status != null && !agent.status.stale && agent.status.state === "running";
  return { text, live, tooltip };
}

const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Extracts the Unix ms timestamp embedded in an RFC 9562 UUIDv7, or null for any other string. */
export function uuidV7Time(id: string | null | undefined): number | null {
  if (typeof id !== "string" || !UUID_V7_RE.test(id)) return null;
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * KAI-331: when the agent was started (ms since epoch), or null when unknown.
 * Reads an explicit `created_at` when present, else the UUIDv7 creation timestamp on
 * `agent_id` (or its session ID), which kairosd mints when creating the agent row.
 */
export function agentStartedAt(agent: AgentView): number | null {
  const raw = (agent as Record<string, unknown>)["created_at"];
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return uuidV7Time(agent.agent_id)
    ?? uuidV7Time(agent.runtime?.session_id)
    ?? uuidV7Time(agent.status_runtime?.session_id);
}

/**
 * Short local date/time for expanded minimalist cards and agents:
 * same day -> "2:00 PM"; same year -> "Dec 21, 2:00 PM"; earlier year -> "Dec 21, 2025".
 */
export function formatShortTime(ms: number, now: number = Date.now()): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "unknown";
  const ref = new Date(now);
  if (date.getFullYear() === ref.getFullYear() && date.getMonth() === ref.getMonth() && date.getDate() === ref.getDate()) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  if (date.getFullYear() === ref.getFullYear()) {
    return date.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

/** Structured launch metadata for an expanded minimalist agent component (KAI-331). */
export function agentSpecParts(agent: AgentView): { cli: string; model: string | null; effort: string | null } {
  const cli = field(agent, "cli")?.toLowerCase() ?? null;
  const rawModel = field(agent, "model");
  const model = rawModel !== null ? modelLabel(cli, rawModel) : cli !== null && MODEL_CLIS.has(cli) ? "default model" : null;
  const effort = field(agent, "effort");
  return { cli: cliLabel(agent), model, effort };
}
