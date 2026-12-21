// KAI-158: how a message from the phone's prompt line is typed into an agent's terminal, for every
// provider alike. Pure; TerminalView does the writing.
//
// - A message goes in as one bracketed paste and Enter follows on its own after the pause kairosd
//   uses too. As typed text with Enter 120 ms later, Kimi 2.10 took the Enter for part of a paste and
//   kept the message in its box, and an "@name" could open a file list that the Enter then picked from.
// - A command ("/model", "!ls") is typed, not pasted: a CLI reads its first character as a key.
// - A permission dialog takes the Enter for its highlighted option, which is usually "Yes". So a
//   message is refused while one is open, and an option's number picks that option alone.
import { isApprovalProvider, parseApprovalDialog } from "@kairos/domain/approval-dialog";
import { FIRST_PROMPT_ENTER_GAP_MS, bracketedPaste } from "./first-prompt.js";

/** Text to write, and the pause after it. */
export type Write = { text: string; gap: number };
export type MessagePlan = { writes: Write[]; refused: null } | { writes: null; refused: string };

export const DIALOG_REFUSAL = "Not sent: the agent is asking for permission. Send an option's number, or tap Take control.";

const UP = "\u001b[A", DOWN = "\u001b[B";
const COMMAND = /^[/!][^\n]*$/u;

export function planMessage(o: { text: string; provider: string; screen: readonly string[]; bracketedPaste: boolean; gap: number }): MessagePlan {
  const { text, provider, gap } = o;
  const dialog = isApprovalProvider(provider) ? parseApprovalDialog(provider, o.screen) : null;
  if (dialog !== null) {
    const option = /^\d$/u.test(text) ? Number(text) - 1 : -1;
    if (option < 0 || option >= dialog.options.length) return { writes: null, refused: DIALOG_REFUSAL };
    // The digit acts at once, so no Enter follows. Copilot's dialog takes arrows and Enter only.
    if (provider !== "copilot") return { writes: [{ text, gap }], refused: null };
    const step = option > dialog.selected ? DOWN : UP;
    const moves = Array.from({ length: Math.abs(option - dialog.selected) }, () => ({ text: step, gap }));
    return { writes: [...moves, { text: "\r", gap }], refused: null };
  }
  const body = o.bracketedPaste && !COMMAND.test(text) ? bracketedPaste(text) : text;
  return { writes: [{ text: body, gap: FIRST_PROMPT_ENTER_GAP_MS }, { text: "\r", gap }], refused: null };
}
