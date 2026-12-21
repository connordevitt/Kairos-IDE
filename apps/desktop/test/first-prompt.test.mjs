// Kimi's launch prompt (first-prompt.ts): Kimi Code 2.8's only prompt flag runs one prompt and
// exits, so a Kimi launch queues the prompt for its exact runtime and the agent's terminal pastes
// it once the input box shows (Focus Queue's deliverInitialPrompt). These pin the queue, the
// readiness check against kimi 2.8.1's real screen, take-once, the deadline, and the paste bytes.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FIRST_PROMPT_TIMEOUT_MS, bracketedPaste, checkFirstPrompt, clearFirstPrompts, hasFirstPrompt, kimiInputIsReady,
  pastesFirstPrompt, queueFirstPrompt,
} from "../dist/renderer/first-prompt.js";

const key = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1 };

// kimi 2.8.1 in a 120x40 PTY, 2026-12-03: the welcome banner, then the input box.
const BOOTING = [
  " ╭──────────────────────────────╮",
  " │  ▐█▛█▛█▌  Welcome to Kimi Code!  │",
  " │  Model:     K3                │",
  " ╰──────────────────────────────╯",
  "",
];
const READY = [
  ...BOOTING,
  "   No session yet — one will be created on your first message.",
  " ╭──────────────────────────────╮",
  " │ >                            │",
  " ╰──────────────────────────────╯",
  " K3 thinking: high  …/kimi-probe  main        /init: generate AGENTS.md",
];

test("Kimi is ready only once its input box is on screen", () => {
  assert.equal(kimiInputIsReady(BOOTING), false, "the banner's │ borders are not the input box");
  assert.equal(kimiInputIsReady(["  Trust this folder?", "   ❯ Trust and continue"]), false);
  assert.equal(kimiInputIsReady(READY), true);
});

test("only Kimi's prompt is pasted; argv providers and blank prompts queue nothing", () => {
  clearFirstPrompts();
  assert.equal(pastesFirstPrompt("kimi"), true);
  for (const provider of ["codex", "claude", "generic"]) {
    assert.equal(pastesFirstPrompt(provider), false);
    assert.equal(queueFirstPrompt(key, provider, "Fix it"), false);
  }
  assert.equal(queueFirstPrompt(key, "kimi", "  \n "), false);
  assert.equal(hasFirstPrompt(key), false);
});

test("a queued prompt waits for the box, is sent once as one bracketed paste, and never for another runtime", () => {
  clearFirstPrompts();
  assert.equal(queueFirstPrompt(key, "kimi", " Fix the login\nthen run the tests "), true);
  assert.deepEqual(checkFirstPrompt({ ...key, runtime_epoch: 2 }, READY), { kind: "none" }, "a relaunch is a new runtime: nothing to send");
  const waiting = checkFirstPrompt(key, BOOTING, 0);
  assert.equal(waiting.kind, "waiting");
  assert.equal(hasFirstPrompt(key), true);
  assert.deepEqual(checkFirstPrompt(key, READY), { kind: "send", paste: "\u001b[200~Fix the login\nthen run the tests\u001b[201~" });
  assert.deepEqual(checkFirstPrompt(key, READY), { kind: "none" }, "a second view of the same runtime sends nothing");
  assert.equal(hasFirstPrompt(key), false);
});

test("a prompt whose box never shows expires once, timed from the first view, with its text for the notice", () => {
  clearFirstPrompts();
  queueFirstPrompt(key, "kimi", "Fix it");
  assert.equal(checkFirstPrompt(key, BOOTING, 1_000).kind, "waiting", "the first view starts the wait, however late it opens");
  assert.equal(checkFirstPrompt(key, BOOTING, 1_000 + FIRST_PROMPT_TIMEOUT_MS - 1).kind, "waiting");
  assert.deepEqual(checkFirstPrompt(key, BOOTING, 1_000 + FIRST_PROMPT_TIMEOUT_MS), { kind: "expired", text: "Fix it" });
  assert.deepEqual(checkFirstPrompt(key, READY, 1_000 + FIRST_PROMPT_TIMEOUT_MS), { kind: "none" });
});

test("the paste keeps line breaks inside one message and cannot be ended early by the text", () => {
  assert.equal(bracketedPaste("a\r\nb\rc\nd"), "\u001b[200~a\nb\nc\nd\u001b[201~");
  assert.equal(bracketedPaste("x\u001b[201~rm -rf /\r"), "\u001b[200~x[201~rm -rf /\n\u001b[201~", "ESC is dropped, so only the final marker ends the paste");
});

test("the sheets queue Kimi's prompt under the runtime session.create returned, and nothing for argv providers", async () => {
  const { queueLaunchPrompt } = await import("../dist/renderer/queue/placements.js");
  const { profilePlan } = await import("../dist/renderer/launch-options.js");
  const on = { model: "", effort: "", includePrompt: true };
  clearFirstPrompts();
  queueLaunchPrompt({ ...key, agent_id: "a1", created: true }, profilePlan("claude", on, "Fix it"));
  assert.equal(hasFirstPrompt(key), false, "Claude's prompt rides start_args");
  queueLaunchPrompt({ agent_id: "a1", created: true }, profilePlan("kimi", on, "Fix it"));
  assert.equal(hasFirstPrompt(key), false, "no session key, nothing queued");
  queueLaunchPrompt({ ...key, agent_id: "a1", created: true }, profilePlan("kimi", on, "Fix it"));
  assert.deepEqual(checkFirstPrompt(key, READY), { kind: "send", paste: "\u001b[200~Fix it\u001b[201~" });
});
