// KAI-129: Focus Queue's capacity panel logic, ported from ECCFocusQueue
// Sources/FocusQueueCore/SystemCapacity.swift (SystemCapacitySnapshot, CapacityTrend, LaunchAdvisor).
// Pure and browser-safe: kairosd computes the trend from its sample history, and the desktop
// words the readiness, agent budget, and tips from one snapshot. Every threshold is FQ's.
//
// Fractions run 0..1 across the whole machine, not just Kairos's own processes: the user streams,
// builds, and browses alongside the agents, and all of it shares the hardware. The advice is
// orientation only and never blocks a launch.
import { THIS_HOST } from "./host.js";

export interface CapacitySnapshot {
  /** Busy CPU across all cores since the previous sample; 0 until primed. */
  cpuUsedFraction: number;
  cpuCoreCount: number;
  /** Active + wired + compressed memory over physical memory. */
  memoryUsedFraction: number;
  memoryUsedBytes: number;
  memoryTotalBytes: number;
  swapUsedBytes: number;
  /** Agents with a live session on this machine. */
  liveAgentCount: number;
  /** Provider-reported (or estimated) tokens in the trailing 5-hour window. */
  tokensLast5Hours: number;
}

export const CAPACITY_TRENDS = ["rising", "steady", "easing"] as const;
/** Direction of recent load: rising means headroom is shrinking. */
export type CapacityTrend = (typeof CAPACITY_TRENDS)[number];

/** Samples kept for the trend (FQ's historyLimit). */
export const CAPACITY_HISTORY_LIMIT = 12;
/** FQ samples every two seconds while the panel shows. */
export const CAPACITY_SAMPLE_MS = 2_000;

/** Headroom of one sample: what the busier of CPU and memory leaves free. */
export const headroomOf = (cpuUsedFraction: number, memoryUsedFraction: number): number => 1 - Math.max(cpuUsedFraction, memoryUsedFraction);

/** Compares the recent third of the headroom series against the earlier part. */
export function capacityTrend(headroomSeries: readonly number[], sensitivity = 0.04): CapacityTrend {
  if (headroomSeries.length < 4) return "steady";
  const recentCount = Math.max(1, Math.floor(headroomSeries.length / 3));
  const recent = headroomSeries.slice(-recentCount);
  const earlier = headroomSeries.slice(0, headroomSeries.length - recentCount);
  const average = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
  const recentAverage = average(recent);
  const earlierAverage = average(earlier);
  if (recentAverage < earlierAverage - sensitivity) return "rising";
  if (recentAverage > earlierAverage + sensitivity) return "easing";
  return "steady";
}

export const LAUNCH_READINESS = ["comfortable", "cautious", "strained"] as const;
/** How welcoming the machine looks for one more agent right now. */
export type LaunchReadiness = (typeof LAUNCH_READINESS)[number];

export const READINESS_HEADLINES: Readonly<Record<LaunchReadiness, string>> = {
  comfortable: "Comfortable",
  cautious: "Getting busy",
  strained: "Overloaded",
};

/** A heavy local agent (builds, test servers, large reads) tends to hold about this much memory. */
export const ESTIMATED_AGENT_MEMORY_BYTES = 1_500_000_000;
/** Cores one busy agent can keep warm during builds and test runs. */
export const ESTIMATED_AGENT_CORES = 2;
export const AGENT_BUDGET_CAP = 8;
/** Swap above this with memory at 80% or more means the next launch likely page-thrashes. */
export const HEAVY_SWAP_BYTES = 4_000_000_000;

/** Rough count of additional heavy agents the machine could absorb, 0 to AGENT_BUDGET_CAP. */
export function agentBudget(snapshot: CapacitySnapshot): number {
  const freeCores = (1 - snapshot.cpuUsedFraction) * snapshot.cpuCoreCount;
  const cpuBudget = freeCores / ESTIMATED_AGENT_CORES;
  const freeBytes = snapshot.memoryTotalBytes * (1 - snapshot.memoryUsedFraction);
  const memoryBudget = freeBytes / ESTIMATED_AGENT_MEMORY_BYTES;
  return Math.max(0, Math.min(Math.floor(Math.min(cpuBudget, memoryBudget)), AGENT_BUDGET_CAP));
}

/** Memory alone makes the next launch likely to page-thrash. */
export function memoryStrained(snapshot: Pick<CapacitySnapshot, "memoryUsedFraction" | "swapUsedBytes">): boolean {
  return snapshot.memoryUsedFraction >= 0.9 || (snapshot.memoryUsedFraction >= 0.8 && snapshot.swapUsedBytes > HEAVY_SWAP_BYTES);
}

export function launchReadiness(snapshot: CapacitySnapshot): LaunchReadiness {
  if (snapshot.cpuUsedFraction >= 0.9 || memoryStrained(snapshot)) return "strained";
  if (snapshot.cpuUsedFraction >= 0.72 || snapshot.memoryUsedFraction >= 0.78) return "cautious";
  return "comfortable";
}

export interface LaunchAdvice {
  readiness: LaunchReadiness;
  agentBudget: number;
  /** Short lines the panel cycles through every few seconds; each must fit one line of the rail. */
  tips: string[];
}

const percent = (fraction: number): number => Math.round(fraction * 100);

export function launchAdvice(snapshot: CapacitySnapshot, trend: CapacityTrend): LaunchAdvice {
  const readiness = launchReadiness(snapshot);
  const budget = agentBudget(snapshot);
  const tips: string[] = [];
  switch (readiness) {
    case "comfortable":
      tips.push(budget > 0 ? `Room for about ${budget} more agent${budget === 1 ? "" : "s"}.` : "Light load, but no room for a heavy agent.");
      break;
    case "cautious":
      tips.push("One more agent is fine; avoid a batch.");
      break;
    case "strained":
      tips.push("Saturated. Wait, or schedule for later.");
      break;
  }
  tips.push(`CPU ${percent(snapshot.cpuUsedFraction)}% of ${snapshot.cpuCoreCount} cores${trend === "rising" ? " and climbing." : trend === "easing" ? " and easing." : "."}`);
  tips.push(`Memory ${gigabytes(snapshot.memoryUsedBytes)} of ${gigabytes(snapshot.memoryTotalBytes)} GB used${snapshot.swapUsedBytes > 0 ? `; swap ${gigabytes(snapshot.swapUsedBytes)} GB.` : "."}`);
  if (snapshot.liveAgentCount > 0) tips.push(`${snapshot.liveAgentCount} agent${snapshot.liveAgentCount === 1 ? " is" : "s are"} live on this ${THIS_HOST}.`);
  if (snapshot.tokensLast5Hours > 0) tips.push(`About ${compactTokens(snapshot.tokensLast5Hours)} tokens used in the last 5 hours.`);
  return { readiness, agentBudget: budget, tips };
}

/** Decimal gigabytes: no decimals from 10 GB, one below. */
export function gigabytes(bytes: number): string {
  const gb = bytes / 1_000_000_000;
  return gb >= 10 ? gb.toFixed(0) : gb.toFixed(1);
}

export function compactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(0)}k`;
  return String(tokens);
}

/** The meter bar's color band: green below 75%, orange from 75%, red from 90%. */
export function meterTone(fraction: number): "ok" | "busy" | "full" {
  if (fraction >= 0.9) return "full";
  if (fraction >= 0.75) return "busy";
  return "ok";
}
