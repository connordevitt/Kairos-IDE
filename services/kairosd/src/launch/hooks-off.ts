// KAI-240: what the user is told when an agent started without Kairos's hooks. Delivery (schedule/
// deliver.ts) waits until Kairos sees the agent wait for input, which the hooks report. Without them a
// message or scheduled prompt can wait until it expires, so kairosd says so on the agent (agent.get
// `hooks_off`) and in schedule.add, with the fix. Read from the generation's recorded launch, so an
// agent started before this version is covered too.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { SCHEDULE_LIVE_SESSION_STATES } from "@kairos/domain/schedule";
import { PROVIDER_NAMES, claudeSessionIdFor, looseHookFolders, shellQuote, within, type HookHealthState, type LaunchSpec, type ManifestEntry } from "@kairos/providers";
import type { QueryDb } from "./module.js";

/** The agent's live generation, as its launch recorded it. */
export interface HooksFacts {
  session_id: string;
  runtime_epoch: number;
  state: string;
  runtime: LaunchSpec["runtime"];
  hook_health: HookHealthState | null;
  argv: string[];
  /** False when the CLI's version is outside every reviewed manifest entry; null on an old record. */
  reviewed: boolean | null;
}

export interface HooksOff {
  /** none: nothing arrives. after_turn: the transcript shows finished turns, so messages arrive after one. */
  messages: "none" | "after_turn";
  /** One plain sentence: what does not work, why, and the fix. */
  text: string;
  /** The command in `text`, or null when no command fixes it. */
  command: string | null;
}

export interface HooksOffPort {
  platform: string;
  home: string;
  uid: number;
  /** A folder's owner and mode now; null when it cannot be read. */
  look(path: string): { uid: number; mode: number } | null;
}

const thisMachine = (): HooksOffPort => ({
  platform: process.platform, home: homedir(), uid: process.getuid?.() ?? 0,
  look: (path) => { try { const s = statSync(path); return { uid: s.uid, mode: s.mode }; } catch { return null; } },
});

export const queries = {
  /** `{ agent_id }` -> HooksFacts of the agent's live generation, or null. */
  "launch.hooks_facts": (db: QueryDb, raw: unknown): HooksFacts | null => {
    const agentId = (raw as { agent_id?: unknown } | null)?.agent_id;
    if (typeof agentId !== "string") return null;
    const row = db.get(`SELECT s.id AS session_id, s.epoch AS runtime_epoch, s.state, o.recovery_payload FROM sessions s
      JOIN operations o ON o.resource_id = s.id AND o.kind IN ('session.spawn','session.resume') AND json_extract(o.recovery_payload, '$.runtime_id') = s.runtime_id
      WHERE s.agent_id = ? AND s.state IN (${SCHEDULE_LIVE_SESSION_STATES.map(() => "?").join(", ")}) AND s.terminating = 0 AND s.ended IS NULL AND s.exit_json IS NULL
      ORDER BY s.updated_at DESC, s.id DESC, o.created_at DESC, o.id DESC LIMIT 1`, agentId, ...SCHEDULE_LIVE_SESSION_STATES) as { session_id: string; runtime_epoch: number; state: string; recovery_payload: string } | undefined;
    if (row === undefined) return null;
    const launch = (JSON.parse(row.recovery_payload) as { launch?: { runtime?: LaunchSpec["runtime"]; hook_health?: HookHealthState; argv?: string[]; manifest_entry?: ManifestEntry } }).launch;
    if (launch?.runtime === undefined) return null;
    return { session_id: row.session_id, runtime_epoch: row.runtime_epoch, state: row.state, runtime: launch.runtime, hook_health: launch.hook_health ?? null,
      argv: launch.argv ?? [], reviewed: launch.manifest_entry === undefined ? null : launch.manifest_entry.adapter === "full" };
  },
};

/**
 * Providers that report to Kairos through hooks. Copilot and Gemini report through their transcripts and
 * do not launch in an unreviewed version; Kimi's input box is read from the screen.
 */
const USES_HOOKS: ReadonlySet<string> = new Set(["claude", "codex", "antigravity"]);

/**
 * Whether the transcript alone shows this generation's finished turns. Claude: a new conversation
 * under the id Kairos chose (a resumed one writes to a file Kairos learns from a hook). Antigravity:
 * a resumed one, since a new one's id comes from the status line. Codex: never.
 */
function transcriptShowsTurns(f: HooksFacts): boolean {
  if (f.runtime.provider === "claude") return f.argv[f.argv.indexOf("--session-id") + 1] === claudeSessionIdFor(f.session_id, f.runtime_epoch);
  return f.runtime.provider === "antigravity" && f.argv.includes("--conversation");
}

const listed = (words: string[]): string => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);

function shown(path: string, home: string): string {
  const short = home !== "" && path !== home && within(path, home) ? `~/${path.slice(join(home, "/").length)}` : path === home ? "~" : path;
  return /^[\w@%+=:,./~-]+$/.test(short) ? short : shellQuote(path);
}

/** Why the hooks are off and what to do, as the end of a sentence. */
function reason(f: HooksFacts, port: HooksOffPort): { why: string; command: string | null } {
  const name = PROVIDER_NAMES[f.runtime.provider as keyof typeof PROVIDER_NAMES] ?? f.runtime.provider;
  const problems = f.runtime.hook_problems;
  if (f.reviewed === false || f.runtime.hooks === "gated") {
    return { command: null, why: f.runtime.version === null ? `because Kairos could not read the installed ${name} version` : `because Kairos has not been checked with ${name} ${f.runtime.version} yet` };
  }
  if (f.runtime.hooks === "enabled") return { command: null, why: `because ${name} ignored the hooks Kairos gave it` };
  const flag = problems.map((p) => /^(--[\w-]+) in the launch arguments/.exec(p)?.[1]).find((p) => p !== undefined);
  if (flag !== undefined) return { command: null, why: `because it was started with ${flag}: start it again without ${flag}` };
  if (problems.some((p) => p.includes("disableAllHooks"))) {
    return { command: null, why: "because your Claude settings turn all hooks off while other hooks are still set up: remove disableAllHooks, or those hooks, from Claude's settings.json, then restart the agent" };
  }
  const folders = looseHookFolders(problems);
  if (folders.length === 0) return { command: null, why: `because Kairos could not set up its hooks safely (${problems[0] ?? "no reason was recorded"})` };
  // Looked at again now, so the sentence follows a fix made after the launch.
  const open = folders.map((path) => ({ path, now: port.look(path) })).filter((x) => x.now === null || (x.now.mode & 0o022) !== 0);
  if (open.length === 0) return { command: null, why: `because other accounts could change ${listed(folders.map((p) => shown(p, port.home)))} when it started: that is fixed now, so restart the agent` };
  const mine = open.filter((x) => x.now === null || x.now.uid === port.uid).map((x) => shown(x.path, port.home));
  const others = open.filter((x) => x.now !== null && x.now.uid !== port.uid).map((x) => shown(x.path, port.home));
  const command = [...(mine.length > 0 ? [`chmod go-w ${mine.join(" ")}`] : []), ...(others.length > 0 ? [`sudo chmod go-w ${others.join(" ")}`] : [])].join(" && ");
  return { command, why: `because other accounts can change ${listed(open.map((x) => shown(x.path, port.home)))}: run \`${command}\`, then restart the agent` };
}

/** The notice for one live agent, or null when Kairos can see it wait for input. */
export function hooksOff(f: HooksFacts | null, port: HooksOffPort = thisMachine()): HooksOff | null {
  if (f === null || !USES_HOOKS.has(f.runtime.provider)) return null;
  const off = f.reviewed === false || f.runtime.hooks === "off" || f.runtime.hooks === "gated" || f.hook_health?.health === "unavailable";
  if (!off) return null;
  const reviewed = f.reviewed !== false && f.runtime.hooks !== "gated";
  const messages = reviewed && transcriptShowsTurns(f) ? "after_turn" : "none";
  // The agent can also say itself that it waits (attention.set), and then a message does arrive.
  if (messages === "none" && f.state === "waiting_input") return null;
  const { why, command } = reason(f, port);
  const what = messages === "none" ? "This agent cannot receive messages or scheduled prompts" : "This agent receives messages and scheduled prompts only after it finishes a turn";
  return { messages, text: `${what}, ${why}.`, command };
}
