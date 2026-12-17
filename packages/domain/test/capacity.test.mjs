// KAI-129: Focus Queue's capacity advisor (Tests/FocusQueueCoreTests/SystemCapacityTests.swift),
// ported case for case so Kairos's panel reads the same numbers the same way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentBudget, capacityTrend, compactTokens, gigabytes, headroomOf, launchAdvice, launchReadiness, meterTone, READINESS_HEADLINES } from "../dist/capacity.js";
import { THIS_HOST } from "../dist/host.js";

const snapshot = ({ cpu, memory, cores = 12, totalGB = 24, swapGB = 0, agents = 2, tokens = 100_000 }) => {
  const total = totalGB * 1_000_000_000;
  return { cpuUsedFraction: cpu, cpuCoreCount: cores, memoryUsedFraction: memory, memoryUsedBytes: Math.floor(memory * total),
    memoryTotalBytes: total, swapUsedBytes: swapGB * 1_000_000_000, liveAgentCount: agents, tokensLast5Hours: tokens };
};

test("readiness follows CPU, memory, and swap pressure; strained reads Overloaded", () => {
  assert.equal(launchReadiness(snapshot({ cpu: 0.3, memory: 0.5 })), "comfortable");
  assert.equal(launchReadiness(snapshot({ cpu: 0.75, memory: 0.5 })), "cautious");
  assert.equal(launchReadiness(snapshot({ cpu: 0.3, memory: 0.8 })), "cautious");
  assert.equal(launchReadiness(snapshot({ cpu: 0.95, memory: 0.5 })), "strained");
  assert.equal(launchReadiness(snapshot({ cpu: 0.3, memory: 0.92 })), "strained");
  // High memory alone is cautious; heavy swap on top of it is strained.
  assert.equal(launchReadiness(snapshot({ cpu: 0.3, memory: 0.85 })), "cautious");
  assert.equal(launchReadiness(snapshot({ cpu: 0.3, memory: 0.85, swapGB: 6 })), "strained");
  // The boundaries are inclusive, as in FQ.
  assert.equal(launchReadiness(snapshot({ cpu: 0.9, memory: 0 })), "strained");
  assert.equal(launchReadiness(snapshot({ cpu: 0.72, memory: 0 })), "cautious");
  assert.equal(READINESS_HEADLINES.strained, "Overloaded");
});

test("agent budget shrinks as CPU and memory fill", () => {
  assert.equal(agentBudget(snapshot({ cpu: 0, memory: 0 })), 6);
  assert.equal(agentBudget(snapshot({ cpu: 0, memory: 0.5 })), 6);
  assert.equal(agentBudget(snapshot({ cpu: 0, memory: 0.75 })), 4);
  assert.equal(agentBudget(snapshot({ cpu: 0.75, memory: 0 })), 1);
  assert.equal(agentBudget(snapshot({ cpu: 1, memory: 1 })), 0);
  assert.equal(agentBudget(snapshot({ cpu: 0, memory: 0, cores: 64, totalGB: 512 })), 8, "capped at 8");
});

test("trend follows the recent third of the headroom series", () => {
  assert.equal(capacityTrend([]), "steady");
  assert.equal(capacityTrend([0.5, 0.5, 0.5]), "steady");
  assert.equal(capacityTrend([0.8, 0.8, 0.8, 0.3, 0.3]), "rising");
  assert.equal(capacityTrend([0.2, 0.2, 0.2, 0.7, 0.7]), "easing");
  assert.equal(capacityTrend([0.5, 0.5, 0.5, 0.52, 0.48]), "steady");
  assert.equal(headroomOf(0.3, 0.6), 0.4);
});

test("advice always carries a recommendation and detail tips", () => {
  const advice = launchAdvice(snapshot({ cpu: 0.2, memory: 0.4, agents: 3, tokens: 2_500_000 }), "steady");
  assert.equal(advice.readiness, "comfortable");
  assert.ok(advice.agentBudget > 0);
  assert.deepEqual(advice.tips, [
    "Room for about 4 more agents.",
    "CPU 20% of 12 cores.",
    "Memory 9.6 of 24 GB used.",
    `3 agents are live on this ${THIS_HOST}.`,
    "About 2.5M tokens used in the last 5 hours.",
  ]);
  const strained = launchAdvice(snapshot({ cpu: 0.97, memory: 0.95, swapGB: 2, agents: 1, tokens: 0 }), "rising");
  assert.deepEqual(strained.tips, [
    "Saturated right now. Wait, or schedule the launch for later.",
    "CPU 97% of 12 cores and climbing.",
    "Memory 23 of 24 GB used; swap 2.0 GB.",
    `1 agent is live on this ${THIS_HOST}.`,
  ]);
});

test("formatting stays compact for the panel; meters turn orange at 75% and red at 90%", () => {
  assert.equal(gigabytes(24_000_000_000), "24");
  assert.equal(gigabytes(1_500_000_000), "1.5");
  assert.equal(compactTokens(2_500_000), "2.5M");
  assert.equal(compactTokens(42_000), "42k");
  assert.equal(compactTokens(900), "900");
  assert.deepEqual([0.5, 0.75, 0.89, 0.9, 1].map(meterTone), ["ok", "busy", "busy", "full", "full"]);
});
