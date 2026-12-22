// KAI-128 lane 1: the pure schedule rules kairosd applies (M8 section 3.7), ported from Focus
// Queue's LaunchScheduler.swift, ScheduledAgentResume.swift and ScheduleRunHistory.swift. Covers
// the anchored next fire (including across DST), retention pruning, the state transitions, the run
// outcome of each state, the launch body, and Focus Queue's detail texts.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ARGV_PROMPT_PROVIDERS,
  SCHEDULED_LAUNCH_PROVIDERS,
  SCHEDULE_AGENT_TITLE_MAX,
  SCHEDULE_DETAIL_MAX,
  SCHEDULE_FIRE_SKEW_MS,
  SCHEDULE_MAX_RUNS,
  SCHEDULE_MAX_TERMINAL,
  SCHEDULE_REPEAT_MAX_MS,
  SCHEDULE_REPEAT_MIN_MS,
  SCHEDULE_RETENTION_MS,
  SCHEDULE_TEXT,
  SCHEDULE_TIMER_CAP_MS,
  canTransition,
  capDetail,
  isChangeable,
  isClosedTaskStatus,
  isFutureFire,
  isLiveSessionState,
  isTerminalState,
  launchBody,
  nextAnchoredFire,
  promptArgs,
  providerDisplayName,
  retentionDrops,
  runKindOf,
  runOutcomeForState,
  startArgsProblem,
} from "@kairos/domain/schedule";

const HOUR = 3_600_000;
const DAY = 86_400_000;

test("the anchored next fire lands fire_at + k * interval, smallest k strictly after now", () => {
  const t0 = Date.parse("2026-12-01T07:00:00.000Z");
  // Not yet due: one interval out.
  assert.equal(nextAnchoredFire(t0, DAY, t0 - 1), t0 + DAY);
  // Exactly at the fire time: the next one (a fire is happening now).
  assert.equal(nextAnchoredFire(t0, DAY, t0), t0 + DAY);
  // A minute late: still the next slot.
  assert.equal(nextAnchoredFire(t0, DAY, t0 + 60_000), t0 + DAY);
  // A long sleep: one fire, at the first slot after now; never a burst.
  assert.equal(nextAnchoredFire(t0, DAY, t0 + 3 * DAY + HOUR), t0 + 4 * DAY);
  // Landing exactly on a later slot moves to the one after it.
  assert.equal(nextAnchoredFire(t0, DAY, t0 + 3 * DAY), t0 + 4 * DAY);
  // A non-integral multiple lands on the next slot boundary.
  assert.equal(nextAnchoredFire(t0, 90_000, t0 + 100_000), t0 + 180_000);
  assert.throws(() => nextAnchoredFire(t0, 0, t0), RangeError);
  assert.throws(() => nextAnchoredFire(t0, Number.NaN, t0), RangeError);
});

test("the interval is fixed milliseconds, so a daily series keeps its UTC instant across DST", () => {
  // America/New_York springs forward 2026-03-08 02:00 local. A 07:00 EST daily anchored before the
  // change keeps firing at 12:00 UTC, which reads 08:00 local (EDT) after it: the fixed-ms rule,
  // stated in M8 section 3.7. No wall-clock re-anchoring.
  const before = Date.parse("2026-03-07T12:00:00.000Z"); // 2026-03-07 07:00 EST
  const after = nextAnchoredFire(before, DAY, before + HOUR);
  assert.equal(after - before, DAY);
  assert.equal(new Date(after).toISOString(), "2026-03-08T12:00:00.000Z");
});

test("isFutureFire allows exactly SCHEDULE_FIRE_SKEW_MS of clock skew", () => {
  const now = 1_800_000_000_000;
  assert.equal(SCHEDULE_FIRE_SKEW_MS, 5_000);
  assert.equal(isFutureFire(now + 1, now), true);
  assert.equal(isFutureFire(now - SCHEDULE_FIRE_SKEW_MS, now), true);
  assert.equal(isFutureFire(now - SCHEDULE_FIRE_SKEW_MS - 1, now), false);
});

test("runKindOf: a repeating launch is interval, everything else timer", () => {
  assert.equal(runKindOf("launch", null), "timer");
  assert.equal(runKindOf("launch", DAY), "interval");
  assert.equal(runKindOf("resume", null), "timer");
});

test("runOutcomeForState maps each state to Focus Queue's run outcome; pending has none", () => {
  assert.equal(runOutcomeForState("pending"), null);
  assert.equal(runOutcomeForState("claimed"), "interrupted");
  assert.equal(runOutcomeForState("completed"), "completed");
  assert.equal(runOutcomeForState("failed"), "failed");
  assert.equal(runOutcomeForState("expired"), "skipped");
});

test("state transitions: a resume claims, expires, then finishes; a launch never claims or expires", () => {
  // resume
  assert.equal(canTransition("resume", "pending", "claimed"), true);
  assert.equal(canTransition("resume", "pending", "expired"), true);
  assert.equal(canTransition("resume", "pending", "completed"), false);
  assert.equal(canTransition("resume", "claimed", "completed"), true);
  assert.equal(canTransition("resume", "claimed", "failed"), true);
  assert.equal(canTransition("resume", "claimed", "pending"), false, "a claimed resume is never eligible again");
  for (const terminal of ["completed", "failed", "expired"]) {
    for (const to of ["pending", "claimed", "completed", "failed", "expired"]) {
      assert.equal(canTransition("resume", terminal, to), false, `resume ${terminal} -> ${to}`);
    }
  }
  // launch
  assert.equal(canTransition("launch", "pending", "pending"), true, "a repeat advances, staying pending");
  assert.equal(canTransition("launch", "pending", "completed"), true, "a one-shot completes at its fire");
  assert.equal(canTransition("launch", "pending", "failed"), true);
  assert.equal(canTransition("launch", "pending", "claimed"), false);
  assert.equal(canTransition("launch", "pending", "expired"), false);
  assert.equal(canTransition("launch", "completed", "failed"), true, "a completed one-shot fails when its launch fails");
  assert.equal(canTransition("launch", "failed", "pending"), false, "a failed one-shot never retries");
});

test("terminal and changeable states", () => {
  assert.deepEqual(["pending", "claimed", "completed", "failed", "expired"].map(isTerminalState), [false, false, true, true, true]);
  assert.deepEqual(["pending", "claimed", "completed", "failed", "expired"].map(isChangeable), [true, false, false, false, false]);
});

test("retention drops rows past 2 days, then caps the survivors at the newest 300", () => {
  const now = Date.parse("2026-12-04T00:00:00.000Z");
  assert.equal(SCHEDULE_RETENTION_MS, 2 * DAY);
  assert.equal(SCHEDULE_MAX_TERMINAL, 300);
  assert.equal(SCHEDULE_MAX_RUNS, 300);
  const row = (id, at, order = at) => ({ id, at, order });
  // Age alone: inside the window stays, outside goes.
  assert.deepEqual(retentionDrops([row("a", now - DAY), row("b", now - 2 * DAY - 1), row("c", now)], now, 300).sort(), ["b"]);
  // Cap: the newest 300 by order stay; the rest drop even inside the window.
  const many = Array.from({ length: 305 }, (_, i) => row(`r${String(i).padStart(3, "0")}`, now - 1000, i));
  const drops = retentionDrops(many, now, 300);
  assert.equal(drops.length, 5);
  assert.deepEqual(drops.sort(), ["r0", "r1", "r2", "r3", "r4"].map((r) => `r00${r.at(-1)}`).sort());
  // A tie on order keeps the lexicographically larger id first (the later row), so the smaller drops.
  assert.deepEqual(retentionDrops([row("a", now, 5), row("b", now, 5), row("c", now, 5)], now, 2), ["a"]);
  // Nothing to drop.
  assert.deepEqual(retentionDrops([], now, 300), []);
});

test("promptArgs: the first prompt as start_args, '--' first when it starts with '-'", () => {
  assert.deepEqual(promptArgs("run the checks"), ["run the checks"]);
  assert.deepEqual(promptArgs("  padded  "), ["padded"]);
  assert.deepEqual(promptArgs("-n flag"), ["--", "-n flag"]);
  assert.deepEqual(promptArgs(""), []);
  assert.deepEqual(promptArgs("   "), []);
  assert.deepEqual(promptArgs(" -x review ", "gemini"), ["-i", "-x review"]);
  assert.deepEqual(promptArgs(" -x review ", "antigravity"), ["-i", "-x review"]);
});

test("startArgsProblem: NUL and the 64 KiB UTF-8 limit", () => {
  assert.equal(startArgsProblem("fine"), null);
  assert.match(startArgsProblem("has\0nul") ?? "", /NUL/);
  const over = "x".repeat(64 * 1024 + 1);
  assert.match(startArgsProblem(over) ?? "", /65537/);
  // Multibyte characters count as bytes: 20,000 4-byte characters fit the character limit, not the byte limit.
  assert.notEqual(startArgsProblem("🙂".repeat(20_000)), null);
  // Exactly at the limit passes.
  assert.equal(startArgsProblem("x".repeat(64 * 1024)), null);
});

test("launchBody: a new agent titled from the schedule; start_args only for argv-prompt providers", () => {
  const base = { command_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708101", task_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708111", provider_options: { argv: ["claude"], permissions: "auto" }, prompt: "run it", title: "Nightly" };
  const claude = launchBody({ ...base, provider: "claude" });
  assert.equal(claude.command_id, base.command_id);
  assert.equal(claude.task_id, base.task_id);
  assert.equal(claude.agent_id, null);
  assert.equal(claude.provider, "claude");
  assert.deepEqual(claude.provider_options, { argv: ["claude"], permissions: "auto", start_args: ["run it"] });
  assert.deepEqual([claude.cols, claude.rows], [200, 50]);
  assert.equal(claude.title, "Nightly");
  // The stored options object is not mutated.
  assert.deepEqual(base.provider_options, { argv: ["claude"], permissions: "auto" });
  assert.deepEqual([...ARGV_PROMPT_PROVIDERS].sort(), ["antigravity", "claude", "codex", "copilot", "gemini", "opencode", "openrouter"]);
  assert.deepEqual([...SCHEDULED_LAUNCH_PROVIDERS].sort(), ["antigravity", "claude", "codex", "copilot", "gemini", "kimi", "opencode", "openrouter"]);
  assert.deepEqual(launchBody({ ...base, provider: "gemini", prompt: "-n go" }).provider_options.start_args, ["-i", "-n go"]);
  // The prompt is never written into provider_options for other providers: Kimi's is pasted once
  // its TUI is ready (KAI-128 lane 5), so its launch body carries no start_args.
  assert.equal("start_args" in launchBody({ ...base, provider: "kimi" }).provider_options, false);
  const title80 = launchBody({ ...base, provider: "codex", title: `  ${"t".repeat(200)}  ` });
  assert.equal([...title80.title].length, SCHEDULE_AGENT_TITLE_MAX);
  assert.equal(SCHEDULE_AGENT_TITLE_MAX, 80);
  // A blank title is omitted (the launch pipeline names the agent itself).
  assert.equal("title" in launchBody({ ...base, provider: "codex", title: "   " }), false);
});

test("capDetail cuts at 500 characters, multibyte-safe, ending in …", () => {
  assert.equal(SCHEDULE_DETAIL_MAX, 500);
  assert.equal(capDetail("short"), "short");
  const exact = "x".repeat(500);
  assert.equal(capDetail(exact), exact);
  const cut = capDetail("x".repeat(600));
  assert.equal([...cut].length, 500);
  assert.ok(cut.endsWith("…"));
  const emoji = capDetail("🙂".repeat(600));
  assert.equal([...emoji].length, 500);
});

test("providerDisplayName is Focus Queue's display name; unknown providers keep their own", () => {
  assert.equal(providerDisplayName("claude"), "Claude");
  assert.equal(providerDisplayName("codex"), "Codex");
  assert.equal(providerDisplayName("kimi"), "Kimi");
  assert.equal(providerDisplayName("other"), "other");
});

test("the live-session and closed-task vocabularies (M8 section 6.1)", () => {
  for (const state of ["running", "waiting_input", "waiting_approval", "blocked"]) assert.equal(isLiveSessionState(state), true, state);
  for (const state of ["spawning", "ended", "cancelled", "failed"]) assert.equal(isLiveSessionState(state), false, state);
  assert.deepEqual([...["resolved", "cancelled"].map(isClosedTaskStatus)], [true, true]);
  assert.equal(isClosedTaskStatus("backlog"), false);
});

test("Focus Queue's detail and refusal texts, with Kairos's name", () => {
  assert.equal(SCHEDULE_TIMER_CAP_MS, 60_000);
  assert.equal(SCHEDULE_REPEAT_MIN_MS, 60_000);
  assert.equal(SCHEDULE_REPEAT_MAX_MS, 31 * DAY);
  assert.equal(SCHEDULE_TEXT.launched("claude", "KAI-128"), "Launched the Claude agent for KAI-128.");
  assert.equal(SCHEDULE_TEXT.launchDropped("KAI-128"), "KAI-128 is no longer in this Kairos; the launch was dropped.");
  assert.equal(SCHEDULE_TEXT.launchTaskClosed("KAI-128"), "KAI-128 is resolved; the launch was dropped.");
  assert.equal(SCHEDULE_TEXT.sent("codex", "Lane A"), "Sent the scheduled prompt to existing Codex agent Lane A.");
  assert.equal(SCHEDULE_TEXT.expired, "Latest delivery passed before dispatch.");
  assert.equal(SCHEDULE_TEXT.interrupted, "Delivery was claimed, but the final submission outcome is unknown. It will not retry.");
  assert.equal(SCHEDULE_TEXT.noTask("KAI-128"), "No task named KAI-128 exists in this Kairos.");
  assert.equal(SCHEDULE_TEXT.taskClosed("KAI-128"), "Task KAI-128 is resolved; reopen it before scheduling.");
  assert.equal(SCHEDULE_TEXT.retimeAfterExpiry, "The new fire time is after this resume's latest delivery time.");
  assert.equal(SCHEDULE_TEXT.expiresBeforeFire, "The latest delivery time must be at or after the fire time.");
  assert.match(SCHEDULE_TEXT.fireInPast("2026-12-03T00:00:00.000Z"), /^The fire time must be in the future, not /);
  assert.equal(SCHEDULE_TEXT.notPending("resume", "abc", "claimed"), "Scheduled agent resume abc is claimed and can no longer be changed.");
  assert.equal(SCHEDULE_TEXT.notPending("launch", "abc", "completed"), "Scheduled launch abc is completed and can no longer be changed.");
  // Long failure reasons are capped at the detail limit.
  assert.equal([...SCHEDULE_TEXT.launchFailed("x".repeat(1000))].length, SCHEDULE_DETAIL_MAX);
  assert.equal([...SCHEDULE_TEXT.notSent("x".repeat(1000))].length, SCHEDULE_DETAIL_MAX);
});
