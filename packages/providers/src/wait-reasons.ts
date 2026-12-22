// KAI-105 (the maintainer 2026-11-30): each adapter's map from a raw `provider_state` to why a
// `waiting_input` agent waits (M8 section 8.5 `wait_reason`). `turn_end` renders Idle and `question`
// renders Question. The maps label the view only: runtime states, ranking, expiries, and attention
// (Q2 A) are unchanged. The resolver reads a map through `StatusPolicy.waitReasons`, which
// `statusPolicyFor` attaches for the entry's provider, so every surface gets the same reason.
import type { WaitReason } from "@kairos/domain";

/**
 * Every adapter's `agent.report` observation (generic, Kimi): an agent that reports its own wait may
 * name it with `provider_state` `question` or `turn_end`. `attention.set` reason `question` is read
 * by the resolver itself (channel `ksp:attention.set`).
 */
export const AGENT_REPORT_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  question: "question",
  turn_end: "turn_end",
});

/**
 * Claude Code 2.1.x. Hook keys are the verified hook map's keys (manifest claude-macos-2.1.json);
 * transcript keys are claude-transcript.ts's record kinds.
 * - Turn ends: `Stop`, an Esc interrupt (`PostToolUseFailure[is_interrupt=true]`), the 60 s
 *   `idle_prompt` reminder, and transcript `assistant:end_turn`, `system:turn_duration`, `user:interrupted`.
 * - Questions: `AskUserQuestion` (hook and transcript), an MCP elicitation dialog, and `ExitPlanMode`.
 *   ExitPlanMode is a question (KAI-105 choice): Claude shows its plan and waits on the user's
 *   answer to "proceed?", which is a decision the user must make, not a finished turn.
 * - Claude 2.1.x also routes AskUserQuestion through its permission system: a
 *   `PermissionRequest[tool_name=AskUserQuestion]` hook fires with the question shown. Decision D1
 *   (KAI-105, 2026-12-01, option A) maps it to waiting_input with reason question; its follow-up
 *   `permission_prompt` notification proposes no state, so a real approval is still waiting_approval.
 */
export const CLAUDE_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  Stop: "turn_end",
  "PostToolUseFailure[is_interrupt=true]": "turn_end",
  "Notification[notification_type=idle_prompt]": "turn_end",
  // KAI-159: a resumed or cleared conversation starts at its prompt; Kairos sends no prompt on resume.
  "SessionStart[source=resume]": "turn_end",
  "SessionStart[source=clear]": "turn_end",
  "assistant:end_turn": "turn_end",
  "system:turn_duration": "turn_end",
  "user:interrupted": "turn_end",
  "PreToolUse[tool_name=AskUserQuestion]": "question",
  "PreToolUse[tool_name=ExitPlanMode]": "question",
  "PermissionRequest[tool_name=AskUserQuestion]": "question",
  "Notification[notification_type=elicitation_dialog]": "question",
  "assistant:ask_user": "question",
});

/**
 * Codex 0.165 and 0.177. Turn ends: the `Stop` and `Interrupt` hooks and the rollout's `task_complete`,
 * `turn_complete`, `turn_aborted`. Questions: the request-user-input event (`request_user_input`),
 * which the reviewed manifest does not map to a state yet, so it labels a wait once it is mapped.
 */
export const CODEX_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  Stop: "turn_end",
  Interrupt: "turn_end",
  task_complete: "turn_end",
  turn_complete: "turn_end",
  turn_aborted: "turn_end",
  request_user_input: "question",
});

/** Kimi Code 2.8 wire log (kimi-wire.ts): its turn ends, and its question and user-tool requests. */
export const KIMI_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  "turn.ended.completed": "turn_end",
  "turn.ended.cancelled": "turn_end",
  "turn.ended.blocked": "turn_end",
  "interaction.request.question": "question",
  "interaction.request.user_tool": "question",
});

/**
 * Gemini CLI 0.73 chat transcript (gemini-transcript.ts): a reply without tool calls, a cancelled tool
 * call or request, an error shown at the prompt, and a resumed idle conversation end the turn. Its
 * transcript records no question or approval wait.
 */
export const GEMINI_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  gemini: "turn_end",
  "gemini.tool_calls.cancelled": "turn_end",
  "info.cancelled": "turn_end",
  error: "turn_end",
  "resume:idle": "turn_end",
});

/**
 * Antigravity CLI 1.5: the status line's idle state, and its transcript's finished reply, cancelled
 * step and resumed idle conversation; an unanswered `ask_question` call is a question.
 */
export const ANTIGRAVITY_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  idle: "turn_end",
  reply: "turn_end",
  cancelled: "turn_end",
  "resume:idle": "turn_end",
  ask_question: "question",
});

/** Ori Code 0.20 (openrouter-transcript.ts): each finished turn, and a turn that waits for an answer. */
export const OPENROUTER_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  "turn.completed": "turn_end",
  "turn.cancelled": "turn_end",
  "turn.failed": "turn_end",
  "wait.ask_user": "question",
  "wait.other": "question",
});

/** Grok Build CLI 1.0.116 (grok-transcript.ts): each finished turn, and an unanswered ask_user_question. */
export const GROK_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  turn_ended: "turn_end",
  "turn_ended.cancelled": "turn_end",
  "turn_ended.error": "turn_end",
  "turn_ended.interrupted": "turn_end",
  "resume:idle": "turn_end",
  ask_user_question: "question",
});

/** OpenCode 2.6.6 SQLite transcript: idle ends a turn; resume:idle and idle_error do not. */
export const OPENCODE_WAIT_REASONS: Readonly<Record<string, WaitReason>> = Object.freeze({
  ...AGENT_REPORT_WAIT_REASONS,
  idle: "turn_end",
});

/** The map for a provider; any other provider has only the `agent.report` names. */
export function waitReasonsFor(provider: string): Readonly<Record<string, WaitReason>> {
  switch (provider) {
    case "claude":
      return CLAUDE_WAIT_REASONS;
    case "codex":
      return CODEX_WAIT_REASONS;
    case "copilot":
      return { ...AGENT_REPORT_WAIT_REASONS, Stop: "turn_end", "assistant.turn_end": "turn_end", "resume:idle": "turn_end", abort: "turn_end", "user_input.requested": "question", "tool.execution_start:ask_user": "question", "PermissionRequest[tool_name=ask_user]": "question", "PreToolUse[tool_name=ask_user]": "question" };
    case "kimi":
      return KIMI_WAIT_REASONS;
    case "gemini":
      return GEMINI_WAIT_REASONS;
    case "antigravity":
      return ANTIGRAVITY_WAIT_REASONS;
    case "openrouter":
      return OPENROUTER_WAIT_REASONS;
    case "grok":
      return GROK_WAIT_REASONS;
    case "opencode":
      return OPENCODE_WAIT_REASONS;
    default:
      return AGENT_REPORT_WAIT_REASONS;
  }
}
