// KAI-158: how the phone's prompt line types a message into any provider's agent (agent-message.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHOICE_DIALOG_REFUSAL, DIALOG_REFUSAL, planMessage } from "../dist/renderer/agent-message.js";

const PROMPT = ["● Done.", "", "────────────", "❯ ", "────────────"];
const plan = (text, o = {}) => planMessage({ text, provider: "claude", screen: PROMPT, bracketedPaste: true, gap: 120, ...o });
const paste = (text) => `\u001b[200~${text}\u001b[201~`;

test("a message is one paste, and Enter follows alone after kairosd's pause", () => {
  for (const provider of ["claude", "codex", "copilot", "kimi", "antigravity", "gemini", "generic", "a-later-one"]) {
    assert.deepEqual(plan("fix the build\nthen report", { provider }).writes, [{ text: paste("fix the build\nthen report"), gap: 400 }, { text: "\r", gap: 120 }], provider);
  }
  // A program without paste mode gets the text as typed.
  assert.deepEqual(plan("hello", { bracketedPaste: false }).writes.map((w) => w.text), ["hello", "\r"]);
});

test("a command is typed, so the CLI sees its first character as a key", () => {
  assert.equal(plan("/model").writes[0].text, "/model");
  assert.equal(plan("!ls -la").writes[0].text, "!ls -la");
  assert.equal(plan("/tmp holds the log\nread it").writes[0].text, paste("/tmp holds the log\nread it"), "two lines are no command");
});

test("a message that ends in an @name gets a space, or Enter would pick a file from the list it opens", () => {
  assert.equal(plan("read @notes").writes[0].text, paste("read @notes "));
  assert.equal(plan("read @notes.").writes[0].text, paste("read @notes. "));
  assert.equal(plan("read @notes now").writes[0].text, paste("read @notes now"));
});

const CLAUDE_DIALOG = ["────────────────────", " Bash command", "", "   make release", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for make commands", "   3. No", "", " Esc to cancel"];
const COPILOT_DIALOG = [
  "╭──────────────────────────────────────────────────────╮",
  "│ Run command                                          │",
  "│ make release                                         │",
  "│ Do you want to run this command?                     │",
  "│ ❯ 1. Yes                                             │",
  "│   2. No, and tell Copilot what to do differently     │",
  "│ ↑/↓ to navigate · enter to select · esc to cancel    │",
  "╰──────────────────────────────────────────────────────╯",
];

test("an open permission dialog never takes a message's Enter as its Yes", () => {
  for (const [provider, screen] of [["claude", CLAUDE_DIALOG], ["copilot", COPILOT_DIALOG]]) {
    for (const text of ["no, use the other script", "4", "12", "/model"]) {
      assert.deepEqual(plan(text, { provider, screen }), { writes: null, refused: DIALOG_REFUSAL }, `${provider}: ${text}`);
    }
  }
});

test("an option's number picks that option alone", () => {
  assert.deepEqual(plan("3", { screen: CLAUDE_DIALOG }).writes, [{ text: "3", gap: 120 }], "the digit acts at once");
  // Copilot's dialog ignores digits: the highlight moves there, then Enter.
  assert.deepEqual(plan("2", { provider: "copilot", screen: COPILOT_DIALOG }).writes.map((w) => w.text), ["\u001b[B", "\r"]);
  assert.deepEqual(plan("1", { provider: "copilot", screen: COPILOT_DIALOG }).writes.map((w) => w.text), ["\r"]);
  // Without a dialog a number is a message like any other.
  assert.deepEqual(plan("3").writes.map((w) => w.text), [paste("3"), "\r"]);
});

const CLAUDE_RESUME = [
  "──────────────────────────────────────────",
  "This session is 3d 1h old and 333.6k tokens.",
  "",
  "Resuming the full session uses a lot of your usage limits. Resuming from a summary uses less.",
  "",
  "❯ 1. Resume from summary (instant, recommended)",
  "  2. Resume full session as-is",
  "  3. Don't ask again",
  "",
  "enter to confirm · esc to cancel",
];

test("an open non-permission choice menu refuses typed prompts so Enter never triggers /compact", () => {
  assert.deepEqual(plan("Please continue the review", { screen: CLAUDE_RESUME }), { writes: null, refused: CHOICE_DIALOG_REFUSAL });
  assert.deepEqual(plan("4", { screen: CLAUDE_RESUME }), { writes: null, refused: CHOICE_DIALOG_REFUSAL });
  assert.deepEqual(plan("2", { screen: CLAUDE_RESUME }).writes.map((w) => w.text), ["\u001b[B", "\r"]);
  assert.deepEqual(plan("1", { screen: CLAUDE_RESUME }).writes.map((w) => w.text), ["\r"]);
});
