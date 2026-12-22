// KAI-105 (the maintainer 2026-11-30): each adapter's wait-reason map (packages/providers/src/wait-reasons.ts).
//   - Every key names a raw provider_state its adapter really emits, mapped to waiting_input by the
//     reviewed manifest, so no entry is dead. The named exceptions are listed with their reason.
//   - Through statusPolicyFor and the resolver, each provider's turn end reads turn_end (Idle) and
//     each question reads question; non-waiting states read null.
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyProcessTrigger, makeObservation, observationWaitReason, recordObservation, startTracker, statusAt } from "@kairos/domain";
import {
  AGENT_REPORT_WAIT_REASONS,
  CLAUDE_WAIT_REASONS,
  CODEX_WAIT_REASONS,
  KIMI_WAIT_REASONS,
  agentReportObservation,
  claudeAdapter,
  codexAdapter,
  kimiAdapter,
  loadManifest,
  stateMapFor,
  statusPolicyFor,
  waitReasonsFor,
} from "@kairos/providers";

const SID = "0193a0c0-0000-7000-8000-0000000000b5";
const CONV = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const binding = { session_id: SID, runtime_epoch: 1, received_at: 100_000 };
const claude = claudeAdapter.entries[0];
const codex = codexAdapter.entries.find((e) => e.version_range === ">=0.165.0 <0.166.0");
const kimi = kimiAdapter.entries.find((e) => e.version_range === ">=2.8.1 <2.9.0");
const generic = loadManifest().find((e) => e.provider === "generic");

/** Keys that propose no state in the reviewed manifest today, with why they are mapped anyway. */
const UNMAPPED_BY_DESIGN = {
  claude: { "assistant:end_turn": "the transcript's end_turn record proposes no state (system:turn_duration ends the turn); kept so the kind is labeled once mapped" },
  codex: { request_user_input: "Codex 0.165's reviewed manifest maps no request-user-input event yet; it labels a wait once mapped" },
};

for (const [provider, map, entry] of [["claude", CLAUDE_WAIT_REASONS, claude], ["codex", CODEX_WAIT_REASONS, codex], ["kimi", KIMI_WAIT_REASONS, kimi]]) {
  test(`${provider}: every wait-reason key is a provider state the manifest maps to waiting_input`, () => {
    const states = stateMapFor(entry);
    for (const key of Object.keys(map)) {
      if (Object.hasOwn(AGENT_REPORT_WAIT_REASONS, key) || Object.hasOwn(UNMAPPED_BY_DESIGN[provider] ?? {}, key)) continue;
      assert.equal(states[key], "waiting_input", `${provider} ${key}`);
    }
    // And the reverse: every waiting_input provider state has a reason, so none falls to the default.
    for (const [key, state] of Object.entries(states)) if (state === "waiting_input") assert.ok(Object.hasOwn(map, key), `${provider} ${key} has no wait reason`);
  });
}

test("statusPolicyFor attaches the entry's provider map; an unknown provider gets the agent.report names only", () => {
  assert.equal(statusPolicyFor(claude).waitReasons, CLAUDE_WAIT_REASONS);
  assert.equal(statusPolicyFor(codex).waitReasons, CODEX_WAIT_REASONS);
  assert.equal(statusPolicyFor(kimi).waitReasons, KIMI_WAIT_REASONS);
  assert.equal(statusPolicyFor(generic).waitReasons, AGENT_REPORT_WAIT_REASONS);
  assert.equal(waitReasonsFor("nosuchcli"), AGENT_REPORT_WAIT_REASONS);
});

test("Claude: Stop, idle_prompt, and Esc are turn ends; AskUserQuestion, ExitPlanMode, and elicitation are questions", () => {
  const q = (key) => CLAUDE_WAIT_REASONS[key];
  assert.deepEqual(
    ["Stop", "Notification[notification_type=idle_prompt]", "PostToolUseFailure[is_interrupt=true]", "assistant:end_turn", "system:turn_duration", "user:interrupted"].map(q),
    Array(6).fill("turn_end"),
  );
  assert.deepEqual(
    ["PreToolUse[tool_name=AskUserQuestion]", "PermissionRequest[tool_name=AskUserQuestion]", "assistant:ask_user", "Notification[notification_type=elicitation_dialog]", "PreToolUse[tool_name=ExitPlanMode]"].map(q),
    Array(5).fill("question"),
  );
  assert.deepEqual(["task_complete", "turn_aborted", "Stop", "Interrupt", "request_user_input"].map((k) => CODEX_WAIT_REASONS[k]), ["turn_end", "turn_end", "turn_end", "turn_end", "question"]);
  assert.deepEqual(["turn.ended.completed", "turn.ended.cancelled", "interaction.request.question"].map((k) => KIMI_WAIT_REASONS[k]), ["turn_end", "turn_end", "question"]);
});

/** A live tracker fed these observations, resolved under the entry's own policy. */
function resolve(entry, observations, now = 200_000) {
  const policy = statusPolicyFor(entry);
  let t = startTracker(SID, 1, 0);
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, 1, { channel: "pty:spawn" }).tracker;
  t = applyProcessTrigger(t, { kind: "host_running" }, 2, { channel: "host:attached" }).tracker;
  for (const obs of observations) t = recordObservation(t, obs, now, policy, stateMapFor(entry)).tracker;
  return statusAt(t, now, policy).view;
}

test("Claude through its real hook normalizer: Stop reads Idle, AskUserQuestion reads Question", () => {
  const hook = (event, extra, at) => claudeAdapter.normalizeHook({ hook_event_name: event, session_id: CONV, kairos_observed_at: at, ...extra }, claude, binding);
  const idle = resolve(claude, [hook("UserPromptSubmit", {}, 10_000), hook("Stop", {}, 20_000)]);
  assert.deepEqual([idle.state, idle.wait_reason], ["waiting_input", "turn_end"]);
  const asked = resolve(claude, [hook("UserPromptSubmit", {}, 10_000), hook("PreToolUse", { tool_name: "AskUserQuestion" }, 20_000)]);
  assert.deepEqual([asked.state, asked.wait_reason], ["waiting_input", "question"]);
  // Decision D1: Claude 2.1 also fires PermissionRequest for AskUserQuestion; it stays a question, and a Bash approval does not.
  const prompted = resolve(claude, [hook("UserPromptSubmit", {}, 10_000), hook("PermissionRequest", { tool_name: "AskUserQuestion" }, 20_000), hook("Notification", { notification_type: "permission_prompt" }, 26_000)]);
  assert.deepEqual([prompted.state, prompted.wait_reason], ["waiting_input", "question"]);
  const approval = resolve(claude, [hook("UserPromptSubmit", {}, 10_000), hook("PermissionRequest", { tool_name: "Bash" }, 20_000), hook("Notification", { notification_type: "permission_prompt" }, 26_000)]);
  assert.deepEqual([approval.state, approval.wait_reason], ["waiting_approval", null]);
  const working = resolve(claude, [hook("UserPromptSubmit", {}, 99_000)], 100_000);
  assert.deepEqual([working.state, working.wait_reason], ["running", null]);
});

test("Codex and Kimi turn ends read Idle; a Kimi question reads Question", () => {
  const obs = (entry, source, provider_state, at, ends = null) => makeObservation({ session_id: SID, runtime_epoch: 1, source, channel: `${entry.provider}:${source}:${provider_state}`, observed_at: at, provider_state, ends }, statusPolicyFor(entry));
  const codexIdle = resolve(codex, [obs(codex, "transcript", "task_started", 10_000), obs(codex, "transcript", "task_complete", 20_000, "turn")]);
  assert.deepEqual([codexIdle.state, codexIdle.wait_reason], ["waiting_input", "turn_end"]);
  const kimiIdle = resolve(kimi, [obs(kimi, "transcript", "turn.prompt", 10_000), obs(kimi, "transcript", "turn.ended.completed", 20_000, "turn")]);
  assert.deepEqual([kimiIdle.state, kimiIdle.wait_reason], ["waiting_input", "turn_end"]);
  const kimiAsked = resolve(kimi, [obs(kimi, "transcript", "turn.prompt", 10_000), obs(kimi, "transcript", "interaction.request.question", 20_000)]);
  assert.deepEqual([kimiAsked.state, kimiAsked.wait_reason], ["waiting_input", "question"]);
});

test("generic agent.report: provider_state question maps to question (latent: the generic manifest gates its hook source today)", () => {
  const report = (provider_state) => agentReportObservation({ kind: "observation", session_id: SID, runtime_epoch: 1, observed_at: new Date(20_000).toISOString(), state: "waiting_input", provider_state }, generic, binding);
  assert.equal(observationWaitReason(report("question"), statusPolicyFor(generic)), "question");
  assert.equal(observationWaitReason(report("turn_end"), statusPolicyFor(generic)), "turn_end");
  assert.equal(observationWaitReason(report(undefined), statusPolicyFor(generic)), null);
});
