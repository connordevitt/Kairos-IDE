// A launch prompt typed into a provider TUI that takes none in argv (Focus Queue's
// AgentLauncher.deliverInitialPrompt and TmuxController.submitPrompt). Kimi Code 2.8's
// only prompt flag, -p, runs one prompt non-interactively and exits, so a Kimi launch
// starts the TUI bare; the sheet that launched it queues the prompt here under the new
// runtime's exact key, and the first TerminalView of that runtime types it once Kimi's
// input box is on screen: a bracketed paste (Kimi turns on mode 2004), then Enter as a
// separate write. Verified 2026-12-03 against kimi 2.8.1 in a raw PTY: a two-line paste
// followed by "\r" logged exactly one turn.prompt holding both lines.
//
// The prompt is taken once per runtime, so several views of one session (Supervise)
// never send it twice, and a resume or relaunch (a new runtime_epoch, no queue entry)
// never re-sends it.

export type FirstPromptKey = { session_id: string; runtime_epoch: number };

/**
 * How long a queued prompt waits for the input box, from the first view of the runtime (KAI-239: a
 * launch placed in the background may be opened much later), before the view reports it unsent.
 */
export const FIRST_PROMPT_TIMEOUT_MS = 120_000;
/** Pause between the paste and Enter, so the TUI has read the paste (Focus Queue waits 400 ms). */
export const FIRST_PROMPT_ENTER_GAP_MS = 400;

type Pending = { text: string; ready: (lines: readonly string[]) => boolean; deadline: number | null };
const pending = new Map<string, Pending>();
const id = (key: FirstPromptKey) => `${key.session_id}\u0000${key.runtime_epoch}`;

/**
 * Kimi's interactive input box: a bordered row starting "│ >". The welcome banner
 * above it also uses "│" borders but never "│ >" (kimi 2.8.1 screen, 2026-12-03).
 */
export function kimiInputIsReady(lines: readonly string[]): boolean {
  return lines.some((line) => line.trimStart().startsWith("│ >"));
}

/** Readiness checks for the providers whose prompt is pasted rather than passed in argv. */
const READY: Record<string, (lines: readonly string[]) => boolean> = { kimi: kimiInputIsReady };

/** Whether this provider's first prompt is typed into its TUI (true) instead of riding argv. */
export function pastesFirstPrompt(provider: string): boolean {
  return READY[provider] !== undefined;
}

/** Queues `prompt` for the runtime `key`; a blank prompt or an argv provider queues nothing. */
export function queueFirstPrompt(key: FirstPromptKey, provider: string, prompt: string): boolean {
  const ready = READY[provider];
  const text = prompt.trim();
  if (ready === undefined || text === "") return false;
  pending.set(id(key), { text, ready, deadline: null });
  return true;
}

/** Whether a prompt still waits for this runtime (the view keeps checking only while one does). */
export function hasFirstPrompt(key: FirstPromptKey): boolean {
  return pending.has(id(key));
}

export type FirstPromptCheck =
  | { kind: "none" }
  | { kind: "waiting"; deadline: number }
  | { kind: "send"; paste: string }
  | { kind: "expired"; text: string };

/**
 * Called with the view's visible lines whenever its screen changes. Returns "send" once, with the
 * bracketed paste to type, when the input box shows; "expired" once when the deadline passed first.
 * Either outcome removes the entry, so no other view of the runtime sends it again.
 */
export function checkFirstPrompt(key: FirstPromptKey, lines: readonly string[], now = Date.now()): FirstPromptCheck {
  const entry = pending.get(id(key));
  if (entry === undefined) return { kind: "none" };
  if (entry.ready(lines)) {
    pending.delete(id(key));
    return { kind: "send", paste: bracketedPaste(entry.text) };
  }
  entry.deadline ??= now + FIRST_PROMPT_TIMEOUT_MS;
  if (now >= entry.deadline) {
    pending.delete(id(key));
    return { kind: "expired", text: entry.text };
  }
  return { kind: "waiting", deadline: entry.deadline };
}

const ESC = "\u001b";

/**
 * One message, line breaks kept: ESC[200~ … ESC[201~. ESC characters are dropped from the text so
 * a pasted ESC[201~ cannot end the paste early and turn the rest into keystrokes; CRLF and CR
 * become LF, which a TUI inside a paste reads as a newline, not Enter. A text that ends in an
 * "@name" gets a space after it: Codex and Antigravity list files for the word at the cursor, even
 * a pasted one, and the Enter then picks a file instead of sending (KAI-158).
 */
export function bracketedPaste(text: string): string {
  const body = text.replace(/\r\n?/g, "\n").split(ESC).join("");
  return `${ESC}[200~${body}${/@\S*$/.test(body) ? " " : ""}${ESC}[201~`;
}

/** Test seam: forget every queued prompt. */
export function clearFirstPrompts(): void {
  pending.clear();
}
