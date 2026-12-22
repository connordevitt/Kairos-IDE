// KAI-299: the Chat view's reading of an agent terminal (renderer/terminal-chat.ts). The screens
// below are drawn in each CLI's layout (Claude Code 2.1.35x, Codex 2026-12 builds, Kimi Code 2.10,
// Antigravity CLI 1.5.30), from recorded sessions, with invented text; the permission dialogs are
// the captured ones in packages/domain/test/fixtures/approval-screens.json.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseApprovalDialog } from "@kairos/domain/approval-dialog";
import { joinRows, rowFromText } from "../dist/renderer/terminal-reflow.js";
import { ChatSource, chatText, chatTranscript, dialogRow } from "../dist/renderer/terminal-chat.js";
import { CHAT_FONTS, ChatPrefsStore, DEFAULT_CHAT_PREFS, chatStyle, parseChatPrefs } from "../dist/renderer/chat/chat-prefs.js";
import { sendChat } from "../dist/renderer/chat/AgentTerminal.js";
import { ChatView, ReplyBody } from "../dist/renderer/chat/ChatView.js";

const lines = (texts, cols = 80) => joinRows(texts.map((t) => rowFromText(t)), cols);
const said = (transcript) => transcript.entries.map((e) => `${e.role}: ${chatText(e)}`);

const CLAUDE = [
  " ▐▛███▜▌   Claude Code v2.1.352",
  "▝▜█████▛▘  Opus with high effort",
  "  ▘▘ ▝▝    ~/projects/demo",
  "",
  "❯ Fix the build, please. It fails on the missing module that the last refactor",
  "  moved.",
  "",
  "⏺ I'll run the build first to see the error.",
  "",
  "⏺ Bash(pnpm run build)",
  "  ⎿  error TS2307: Cannot find module './paths'",
  "     … +12 lines (ctrl+o to expand)",
  "",
  "⏺ Read 2 files (ctrl+o to expand)",
  "",
  "⏺ Update(src/index.ts)",
  "  ⎿  Updated src/index.ts with 1 addition and 1 removal",
  "       1 - import { paths } from './paths';",
  "       1 + import { paths } from './lib/paths';",
  "",
  "⏺ The build failed because the import pointed at a folder that moved.",
  "",
  "  1. Updated the import in src/index.ts.",
  "  2. Re-ran the build: it passes.",
  "",
  "  ┌──────────┬────────┐",
  "  │ Check    │ Result │",
  "  ├──────────┼────────┤",
  "  │ build    │ pass   │",
  "  └──────────┴────────┘",
  "",
  "✻ Cogitated for 1m 12s",
  "",
  "────────────────────────────────────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
];

test("Claude Code: prompts and replies only; tool calls, their output, banner, input box and footer drop out", () => {
  const input = CLAUDE.indexOf("❯ ");
  const t = chatTranscript(lines(CLAUDE), { inputRow: input, fromStart: true });
  assert.deepEqual(t.entries.map((e) => e.role), ["user", "agent"]);
  assert.equal(chatText(t.entries[0]), "Fix the build, please. It fails on the missing module that the last refactor moved.");
  const reply = chatText(t.entries[1]);
  assert.match(reply, /^I'll run the build first to see the error\.\n\nThe build failed because the import pointed at a folder that moved\./u);
  assert.match(reply, /\n1\. Updated the import in src\/index\.ts\.\n/u);
  assert.match(reply, /│ build {4}│ pass {3}│/u, "a table keeps its columns");
  for (const gone of ["Bash(", "TS2307", "ctrl+o", "Read 2 files", "Update(", "import { paths }", "Cogitated", "Claude Code v", "bypass permissions", "────────────────"]) {
    assert.ok(!reply.includes(gone) && !chatText(t.entries[0]).includes(gone), `${gone} is not shown`);
  }
  assert.equal(t.working, null, "a finished spinner line is not working");
  const table = t.entries[1].lines.filter((l) => l.mono);
  assert.equal(table.length, 5, "the table is monospace");
});

test("Claude Code: the spinner while it works becomes the working line, without its key hint", () => {
  const working = [...CLAUDE.slice(0, 9), "✻ Cogitating… (12s · ↓ 1.2k tokens · esc to interrupt)", "", "─".repeat(80), "❯ ", "─".repeat(80)];
  const t = chatTranscript(lines(working), { inputRow: working.indexOf("❯ ") });
  assert.equal(t.working, "Cogitating… · 12s");
  assert.deepEqual(t.entries.map((e) => e.role), ["user", "agent"]);
});

test("a reply marker whose next row is tool output is a tool call, whatever its head says", () => {
  const t = chatTranscript(lines(["❯ go", "", "⏺ kairos - task.get (MCP)(id: \"KAI-1\")", "  ⎿  {\"ok\":true}", "", "⏺ Custom thing", "  ⎿  done", "", "⏺ Done."]));
  assert.deepEqual(said(t), ["user: go", "agent: Done."]);
});

const CODEX = [
  "╭───────────────────────────────────────────╮",
  "│ >_ OpenAI Codex (v0.177.4)                │",
  "│ model:     gpt high   /model to change    │",
  "╰───────────────────────────────────────────╯",
  "",
  "› Summarize the open pull requests and say which ones can merge.",
  "",
  "    ▸ Explored files · ran 11 commands",
  "",
  "• Main is green, and two of the five open pull requests are ready to merge.",
  "",
  "  Three still wait on review.",
  "",
  "• Ran gh pr list --state open",
  "  └ #12 Fix login",
  "    #13 Docs",
  "",
  "• Explored",
  "  └ Read README.md",
  "",
  "• Edited src/app.ts (+3 -1)",
  "",
  "• Checking CI status (2m 03s • esc to interrupt)",
  "  └ Tip: Use /status to see the current model.",
  "",
  "› Ask Codex to do anything",
  "",
  "  gpt high · ~/projects/demo · Summarize PRs",
  "  ← for agents · ? for shortcuts",
];

test("Codex: tool groups, Ran/Explored/Edited with their output, the tip and footer drop out; the spinner is working", () => {
  const t = chatTranscript(lines(CODEX, 100), { inputRow: CODEX.indexOf("› Ask Codex to do anything") });
  assert.deepEqual(said(t), [
    "user: Summarize the open pull requests and say which ones can merge.",
    "agent: Main is green, and two of the five open pull requests are ready to merge.\n\nThree still wait on review.",
  ]);
  assert.equal(t.working, "Checking CI status · 2m 03s");
});

test("Kimi and Antigravity: a reply's action summary rows drop out; startup notices before the first prompt too", () => {
  const kimi = [
    " ● K3 will be retired on 2026-12-18 - Switch models before then",
    "",
    " ❯ Read the brief and start.",
    "   Thought for 1s",
    " ● I'll read the run brief and then follow it.",
    "   Thought for 15s, read 7 files, updated todos",
    " ● The scope brief is ready. Launching two workers.",
    "   Running 2 commands",
    " ● bash task started in background (Bash: ./run.sh)",
  ];
  assert.deepEqual(said(chatTranscript(lines(kimi), { fromStart: true })), [
    "user: Read the brief and start.",
    "agent: I'll read the run brief and then follow it.\n\nThe scope brief is ready. Launching two workers.",
  ]);
  const antigravity = ["> Add a vault for secrets.", "○ Thought for 7m 54s (Type narrowing r...)", "● Explored 4 files (plan.md, agent-log...)", "● Ran (git status && ls -la)", "● Checked 1 task (task-203)", "● The vault is in place, behind your login password."];
  assert.deepEqual(said(chatTranscript(lines(antigravity))), ["user: Add a vault for secrets.", "agent: The vault is in place, behind your login password."]);
});

test("Antigravity CLI 1.6.0: unmarked replies indented under tool/thought headers still appear", () => {
  const withThought = [
    "> Explain the sync warnings.",
    "",
    "○ Thought for 48.3s (Checking sync status...)",
    "● Explored 3 files (plan.md, data.md)",
    "● Ran 4 commands (git grep · kairos peer list)",
    "… 59 more actions (31 reads, 28 commands: 6 failed) …",
    "● Explored 2 files (pairing.ts, engine.ts) (ctrl+o to expand)",
    "",
    "▸ Thought for 15s, 4.4k tokens",
    "",
    "  What is actually going on",
    "",
    "  1. NODE2 is behind on a headless runtime, not paused on sync",
    "      • This Mac runs schema 32.",
    "      • NODE2 runs schema 31.",
    "",
    "  • Bullet at column 2 stays inside the reply.",
    "",
    "─────────────────────────────────────────────────────────────────",
    "> ",
    "─────────────────────────────────────────────────────────────────",
    "? for shortcuts                      auto · Gemini Helium · xhigh",
  ];
  const t = chatTranscript(lines(withThought), { inputRow: withThought.indexOf("> ") });
  assert.deepEqual(t.entries.map((e) => e.role), ["user", "agent"]);
  const reply = chatText(t.entries[1]);
  assert.match(reply, /^What is actually going on\n\n1\. NODE2 is behind/u);
  assert.match(reply, /• This Mac runs schema 32\./u);
  assert.match(reply, /• Bullet at column 2 stays inside the reply\./u);
  assert.ok(!reply.includes("more actions") && !reply.includes("Thought for"), "tool and summary lines stay out");
  assert.equal(t.unparsedOutput, undefined);

  // Without a `▸ Thought` header: reply directly after `● Explored` + blank line.
  const noThought = [
    "> Run the checks.",
    "",
    "● Explored 1 file (package.json)",
    "",
    "  Running lint, typecheck, and targeted tests now.",
  ];
  const t2 = chatTranscript(lines(noThought));
  assert.deepEqual(said(t2), ["user: Run the checks.", "agent: Running lint, typecheck, and targeted tests now."]);
});

test("Chat transcript flags unrecognized output after a prompt and ChatView renders the fallback and choice card", () => {
  const unrecognized = chatTranscript(lines(["> hello", "", "some future cli output at margin"]));
  assert.deepEqual(unrecognized.entries.map((e) => e.role), ["user"]);
  assert.equal(unrecognized.unparsedOutput, true);

  const toolOnly = chatTranscript(lines(["> hello", "", "● Ran 1 command (ls)", "… 2 more actions (2 reads) …"]));
  assert.equal(toolOnly.unparsedOutput, undefined);

  const html = renderToStaticMarkup(createElement(ChatView, {
    transcript: unrecognized, agentName: "Antigravity", dialog: null, working: null,
    canSend: true, draft: "", onDraft() {}, onSend: () => null, onOption() {}, onStop() {}, onShowTerminal() {},
  }));
  assert.match(html, /couldn&#x27;t be formatted for Chat/u);
  assert.match(html, /View in Terminal/u);

  const choiceHtml = renderToStaticMarkup(createElement(ChatView, {
    transcript: { entries: [], working: null }, agentName: "Claude", dialog: null,
    choice: { detail: ["This session is 3d 1h old."], options: ["Resume from summary", "Resume full session"], selected: 0, cancelable: true },
    working: null, canSend: true, draft: "", onDraft() {}, onSend: () => null, onOption() {}, onStop() {},
  }));
  assert.match(choiceHtml, /Choose an option to continue/u);
  assert.match(choiceHtml, /class="primary">1\. Resume from summary/u);
  assert.match(choiceHtml, /Cancel \(Esc\)/u);
});

test("an open permission dialog is cut from the text; the view shows it as a card (Claude and Codex)", () => {
  const screens = JSON.parse(readFileSync(new URL("../../../packages/domain/test/fixtures/approval-screens.json", import.meta.url), "utf8"));
  for (const [provider, name] of [["claude", "claude_42"], ["codex", "codex_100"]]) {
    const screen = screens[name];
    const dialog = parseApprovalDialog(provider, screen);
    assert.ok(dialog !== null, name);
    const snapshot = { lines: lines(screen, 100), inputRow: null, screen, screenRow: (y) => y, cols: 100, fromStart: true };
    const at = dialogRow(snapshot, dialog.detail);
    assert.ok(at !== null, `${name}: the dialog is found`);
    const t = chatTranscript(snapshot.lines, { dialogAt: at });
    const all = t.entries.map(chatText).join("\n");
    assert.ok(!/Do you want to proceed|Would you like to run|1\. Yes/u.test(all), `${name}: no dialog text in the chat`);
    assert.equal(t.entries[0]?.role, "user", name);
  }
});

test("ChatSource reads a live xterm: Claude on the normal screen, Codex on the alternate screen with what scrolled off", async () => {
  const xterm = createRequire(import.meta.url)("@xterm/xterm");
  const Terminal = xterm.Terminal ?? xterm.default.Terminal;
  const write = (term, data) => new Promise((resolve) => term.write(data, resolve));

  const claude = new Terminal({ cols: 80, rows: 40, allowProposedApi: true });
  const source = new ChatSource(claude);
  const inputAt = CLAUDE.indexOf("❯ ");
  await write(claude, `${CLAUDE.join("\r\n")}\x1b[${inputAt + 1};3H`);
  const snap = source.snapshot();
  assert.equal(snap.inputRow, inputAt);
  const t = chatTranscript(snap.lines, { inputRow: snap.inputRow, fromStart: snap.fromStart });
  assert.deepEqual(t.entries.map((e) => e.role), ["user", "agent"]);

  // Codex owns the alternate screen; ten replies scroll through an 8-row window above its input and
  // footer, each frame framed by ?2026h/l.
  const codex = new Terminal({ cols: 60, rows: 12, allowProposedApi: true });
  const alt = new ChatSource(codex);
  codex.parser.registerCsiHandler({ prefix: "?", final: "l" }, (p) => { if (p.includes(2026)) alt.capture(); return false; });
  await write(codex, "\x1b[?1049h");
  const transcript = ["› Count to ten.", ""];
  for (let n = 1; n <= 10; n += 1) {
    transcript.push(`• Reply number ${n}.`, "");
    const shown = transcript.slice(-8);
    while (shown.length < 8) shown.push("");
    await write(codex, `\x1b[?2026h\x1b[H\x1b[2J${[...shown, "› Ask Codex to do anything", "", "  footer"].join("\r\n")}\x1b[9;3H\x1b[?2026l`);
  }
  const altSnap = alt.snapshot();
  const altChat = chatTranscript(altSnap.lines, { inputRow: altSnap.inputRow });
  assert.equal(altChat.entries[0]?.role, "user", "the prompt that scrolled off is kept");
  const replies = altChat.entries.filter((e) => e.role === "agent").map(chatText).join("\n");
  for (let n = 1; n <= 10; n += 1) assert.match(replies, new RegExp(`Reply number ${n}\\.`, "u"), `reply ${n} kept`);
  assert.ok(!replies.includes("footer"));
});

test("Agent view prefs: Terminal by default, 1.5 spacing, clamped sizes, and malformed storage reads as the defaults", () => {
  assert.deepEqual(DEFAULT_CHAT_PREFS, { view: "terminal", font: "system", size: 15, leading: 1.5 });
  assert.deepEqual(parseChatPrefs("{nope"), DEFAULT_CHAT_PREFS);
  assert.deepEqual(parseChatPrefs(JSON.stringify({ view: "chat", font: "serif", size: 99, leading: 0 })), { view: "chat", font: "serif", size: 22, leading: 1.1 });
  const map = new Map();
  const storage = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: (k) => map.delete(k) };
  const store = new ChatPrefsStore(storage);
  let calls = 0;
  store.subscribe(() => { calls += 1; });
  store.update({ view: "chat", font: "arial" });
  assert.equal(calls, 1);
  assert.equal(new ChatPrefsStore(storage).current.font, "arial", "persisted");
  store.update({ view: "terminal", font: "system" });
  assert.equal(map.size, 0, "the defaults leave nothing in storage");
  assert.deepEqual(chatStyle({ ...DEFAULT_CHAT_PREFS, font: "arial", size: 16, leading: 1.75 }), { "--chat-font": CHAT_FONTS.arial.stack, "--chat-size": "16px", "--chat-leading": "1.75" });
});

test("ChatView: bubbles, reply text, the permission card, and a composer with no prompt marker and an up-arrow send", () => {
  const t = chatTranscript(lines(CLAUDE), { inputRow: CLAUDE.indexOf("❯ "), fromStart: true });
  const dialog = parseApprovalDialog("claude", JSON.parse(readFileSync(new URL("../../../packages/domain/test/fixtures/approval-screens.json", import.meta.url), "utf8")).claude_42);
  const html = renderToStaticMarkup(createElement(ChatView, {
    transcript: t, agentName: "Claude", dialog, working: null, canSend: true, draft: "", onDraft() {}, onSend: () => null, onOption() {}, onStop() {},
  }));
  assert.match(html, /class="chat-user">Fix the build/u);
  assert.match(html, /class="chat-who">.*Claude/u);
  assert.match(html, /<pre>┌/u);
  assert.match(html, /class="chat-li"><span class="chat-li-mark">1\.<\/span>/u);
  assert.match(html, /The agent is asking for permission/u);
  assert.match(html, /<button type="button" class="primary">1\. Yes<\/button>/u);
  assert.match(html, /<textarea[^>]*placeholder="Message the agent"/u);
  assert.match(html, /class="chat-send" disabled="" aria-label="Send"/u, "nothing typed: send is off");
  assert.ok(!/[>❯›]\s*<\/span><textarea/u.test(html), "no prompt marker before the box");
  // While the agent works and nothing is typed, the button stops it.
  const working = renderToStaticMarkup(createElement(ChatView, { transcript: t, agentName: "Claude", dialog: null, working: "Cogitating…", canSend: true, draft: "", onDraft() {}, onSend: () => null, onOption() {}, onStop() {} }));
  assert.match(working, /class="chat-send stop" aria-label="Stop the agent"/u);
  assert.match(working, /class="chat-working"/u);
});

test("ReplyBody: bold and inline code from the terminal's styles", () => {
  const html = renderToStaticMarkup(createElement(ReplyBody, { lines: [
    { text: "Use the fix now", indent: 0, mono: false, runs: [{ text: "Use the ", bold: false, italic: false, code: false }, { text: "fix", bold: true, italic: false, code: false }, { text: " now", bold: false, italic: false, code: false }] },
    { text: "- run tests", indent: 0, mono: false, runs: [{ text: "- run ", bold: false, italic: false, code: false }, { text: "tests", bold: false, italic: false, code: true }] },
  ] }));
  assert.equal(html, '<p>Use the <strong>fix</strong> now</p><div class="chat-li"><span class="chat-li-mark" aria-hidden="true">•</span><span>run <code>tests</code></span></div>');
});

test("KAI-158: a read-only chat has no composer and its permission options are off; earlier messages are offered", () => {
  const base = { transcript: { entries: [], working: null }, agentName: "Codex", working: null, canSend: true, draft: "", onSend: () => null, onOption() {}, onStop() {}, onDraft() {} };
  const dialog = { detail: ["Run it?"], options: ["Yes", "No"], selected: 0, once: 0 };
  const reader = renderToStaticMarkup(createElement(ChatView, { ...base, dialog, composer: false }));
  assert.doesNotMatch(reader, /<textarea/);
  assert.equal([...reader.matchAll(/<button[^>]* disabled=""[^>]*>\d\. /g)].length, 2);
  const writer = renderToStaticMarkup(createElement(ChatView, { ...base, dialog: null, earlier: "offered", placeholder: "On the Mac: half a line" }));
  assert.match(writer, /Show earlier messages<\/button>/);
  assert.match(writer, /placeholder="On the Mac: half a line"/);
  assert.match(renderToStaticMarkup(createElement(ChatView, { ...base, dialog: null, earlier: "loading" })), /<button[^>]*disabled=""[^>]*>Loading earlier messages…/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ChatView, { ...base, dialog: null })), /chat-earlier/);
});

test("KAI-158: a reply that ends with a table keeps it, a last command with output stays out, and the input box still drops", () => {
  const table = ["  ┌───────┬──────┐", "  │ build │ pass │", "  └───────┴──────┘"];
  const rule = "─".repeat(60);
  for (const top of [rule, `──── my session ${"─".repeat(20)}`, `╭${rule}╮`]) {
    const rows = ["❯ Check it?", "", "⏺ All good.", "", ...table, "", top, "❯ "];
    const read = chatTranscript(lines(rows), { inputRow: rows.length - 1 });
    assert.deepEqual(said(read), ["user: Check it?", `agent: All good.\n\n${table.map((r) => r.slice(2)).join("\n")}`], top);
  }
  const codex = ["› Run it?", "", "• On it.", "", "• Ran step.sh", "  └ ok", "", "› "];
  assert.deepEqual(said(chatTranscript(lines(codex), { inputRow: codex.length - 1 })), ["user: Run it?", "agent: On it."]);
});

test("KAI-158: a message that was sent is no error, so the composer clears", () => {
  const typed = [];
  assert.equal(sendChat({ sendMessage: (text, provider) => { typed.push([text, provider]); return null; } }, "hi", "claude"), null);
  assert.deepEqual(typed, [["hi", "claude"]]);
  assert.equal(sendChat({ sendMessage: () => "Not sent." }, "hi", "claude"), "Not sent.");
  assert.match(sendChat(null, "hi", "claude"), /not connected/);
});
