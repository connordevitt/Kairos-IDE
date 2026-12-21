// KAI-166, KAI-178: how many agent sessions this computer runs at once, as launches and the queue see it.
//
// Two limits. kairos-pty has a hard ceiling (M2 section 4.4 `max_sessions`: 400, counting spawning to
// exiting), which its welcome states. Below it kairosd applies a working cap: Auto, scaled to the
// computer's memory, or Settings › Maximum agents. On 2026-12-07 the host sat at its cap and KAI-163's
// launch failed only after kairosd had written its agent, workspace and session and created a
// worktree, so a launch asks first and is refused, with nothing written, while every slot is taken.
import { THIS_HOST } from "@kairos/domain/host";
import type { HostSummary } from "../state.js";

/** The cap of a host whose welcome does not state `limits.max_sessions`; every host before KAI-178 ran 64. */
export const HOST_MAX_SESSIONS = 64;
/** The most Settings › Maximum agents takes: the host's ceiling (packages/ksp pty LIMITS.max_sessions). */
export const MAX_AGENTS_CEILING = 400;
/** Auto: about 4 agents per GB. An idle agent holds about 115 MB (KAI-166, 59 live sessions on a 24 GB Mac). */
export const AUTO_AGENTS_PER_GB = 4;
/** Auto never goes below the cap every computer had before KAI-178. */
export const AUTO_AGENTS_MIN = 64;

/** Auto's cap for a computer with this much memory. */
export function autoMaxAgents(totalMemoryBytes: number): number {
  const scaled = Math.floor((totalMemoryBytes / 2 ** 30) * AUTO_AGENTS_PER_GB);
  return Math.min(MAX_AGENTS_CEILING, Math.max(AUTO_AGENTS_MIN, scaled));
}

/** Host session states that hold a slot (M2: spawning to exiting). */
const OCCUPYING: ReadonlySet<string> = new Set(["spawning", "running", "terminating", "exiting"]);

export interface SessionSlots {
  used: number;
  /** The cap in force: the setting or Auto, never above `host_max`. */
  max: number;
  /** What Auto allows on this computer. */
  auto?: number;
  /** The running host's own ceiling; 64 until a host from before KAI-178 restarts. */
  host_max?: number;
}

/** Slots in use according to the host's own session.list. */
export function usedSlots(reports: readonly Pick<HostSummary, "state">[]): number {
  return reports.filter((row) => OCCUPYING.has(row.state)).length;
}

/** The host's stated cap from its welcome (`limits.max_sessions`), else HOST_MAX_SESSIONS. */
export function maxSessionsFrom(welcome: Record<string, unknown> | null | undefined): number {
  const value = (welcome?.["limits"] as Record<string, unknown> | undefined)?.["max_sessions"];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : HOST_MAX_SESSIONS;
}

/** The user's setting (null is Auto) and what Auto allows here. */
export interface MaxAgents { setting: number | null; auto: number }

/** The slots with the working cap applied; without `limit` (a standalone pipeline) the host's cap is the only one. */
export function sessionSlots(used: number, hostMax: number, limit?: MaxAgents): SessionSlots {
  if (limit === undefined) return { used, max: hostMax };
  return { used, max: Math.min(hostMax, limit.setting ?? limit.auto), auto: limit.auto, host_max: hostMax };
}

/** Who is full, and what the launch was for. */
export interface FullFor {
  /** This computer's name, as the Device box shows it. */
  computer: string;
  /** KAI-191: the cluster node the launch named. It still runs here, so it needs a slot here. */
  node?: string | null;
  /** The launch is a terminal (provider generic), which reaches its node over SSH from here. */
  terminal?: boolean;
}

/** The refusal text for a launch while every slot is taken. It names the computer that is full (KAI-308). */
export function hostFullMessage(slots: SessionSlots, full: FullFor): string {
  const node = full.node ?? null;
  const why = node === null ? ""
    : full.terminal === true ? ` A terminal on ${node} is opened from this ${THIS_HOST} over SSH, so it takes a slot here too.`
    : ` An agent launched for ${node} still runs on this ${THIS_HOST}; only its heavy work goes to ${node}.`;
  const raise = slots.host_max !== undefined && slots.max < slots.host_max ? ", or raise Settings › General › Maximum agents" : "";
  return `${full.computer} is full: ${slots.used} of ${slots.max} agent sessions are running on it, so nothing was started.${why} End agents you no longer need there${raise}, then launch again.`;
}

/** The remediation when the host itself refused a spawn at its cap (the slot went between the check and the spawn). */
export const HOST_FULL_REMEDIATION = `This ${THIS_HOST} was full (every agent session slot was taken), so the agent never started. Agents launched for a cluster node take a slot on this ${THIS_HOST} too. End agents you no longer need, then relaunch this agent.`;
