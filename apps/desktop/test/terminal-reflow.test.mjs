// KAI-094 lane D round 4: "Wrap for this phone" (terminal-reflow.ts).
// - The join heuristic on recorded agent output: a real Claude Code session
//   captured at 97 columns (fixtures/claude-code-97.txt), the same session
//   re-wrapped the way the TUI would wrap it at 120 and 200 columns, and a
//   Codex-style transcript at 120 and 200. Box panels, pipe tables, numbered
//   lists, and diffs must come through untouched.
// - followLayout: wrap mode never sends terminal.resize (the Mac's columns
//   stay authoritative, even while the phone holds the writer lease), and the
//   raw keyboard falls back to the Mac-width grid.
// - KAI-157: full-screen TUIs (Codex, Kimi) reflow on the alternate screen as
//   Claude Code does on the normal one: a recorded Kimi Code 2.9 screen and a
//   Codex-style screen, hyphen and slash breaks, and one-line box art.
// - ReflowLayer: the font size is the setting's and stays fixed while
//   scrolling and while output arrives; scrolling up renders older rows.
// - Settings persistence: line breaks and text size round-trip through
//   localStorage, clamped to 11-17 px, wrap by default.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  keyboardNote, REFLOW_ROWS, ReflowLayer, XTERM_PALETTE, findInputRow, continuationIndent, followLayout, isArt, joinRows, readRow, reflowPalette, reflowText,
} from "../dist/renderer/terminal-reflow.js";
import { FALLBACK_TOKENS, followTheme, kairosTheme } from "../dist/renderer/terminal-appearance.js";
import {
  DEFAULT_TERMINAL_PREFS, TEXT_SIZE_DEFAULT, TEXT_SIZE_MAX, TEXT_SIZE_MIN, clampTextSize,
  onTerminalPrefs, readTerminalPrefs, saveTerminalPrefs, terminalPrefsSnapshot,
} from "../dist/renderer/mobile/preferences.js";
import { TerminalSection } from "../dist/renderer/mobile/SettingsScreen.js";
import { THIS_HOST } from "@kairos/domain/host";

// A Claude Code session (this task's lane D lead) captured from the phone's
// own xterm buffer at the Mac's 97 columns: hard rows, as the TUI wrote them.
const CLAUDE_97 = readFileSync(new URL("./fixtures/claude-code-97.txt", import.meta.url), "utf8").split("\n");
if (CLAUDE_97[CLAUDE_97.length - 1] === "") CLAUDE_97.pop();

// The same session as logical lines: paragraphs joined, lists and tool output apart.
const CLAUDE_97_LINES = [
  "⏺ The phone has the new build. It is connected and subscribed (connection 7), and it shows New agent on each task because the device is at Operate. Reporting to the lead and asking the dev to retest.",
  "",
  // The Bash( call's continuation is indented past the marker, so the heuristic
  // keeps it apart: an accepted odd break, per the spec.
  "⏺ Bash(MSG=\"Lane D round 3 done. Commits: 92bcb96 (feature), merged to main as 6d560d6; ci:fast",
  "      PASS 25.7s (92bcb96) and 27.4s (6d560d6). Installed desktop 0.0.21 from…)",
  "  ⎿ \u00a0reported",
  "     asked",
  "",
  "⏺ Round 3 is merged to main (as 6d560d6), and both the Mac and the iPhone are running it. ci:fast passed on the feature commit and on the merge. You haven't retested on the phone yet.",
  "",
  "  1. Access changes now reach a connected phone. When you change a phone's access or project scope on the Mac, kairosd closes that phone's connections with a new close code, 4409 \"grant changed\". Renaming the device closes nothing. The phone reconnects straight away, reads its new access, and reloads its lists. As a fallback, the phone also picks up a changed access when it comes back to the foreground or after Settings › Check connection.",
  "",
  "  Tests:",
  "  - kairosd: the phone's sockets close within 1 s, another device stays connected, a rename closes nothing, and a scope change closes the sockets.",
  "  - Phone connection code: reconnects with no delay, then reloads.",
  "",
  "  The existing kairosd test \"M12 access changes apply to a live connection at once\" now expects the connection to close. It then checks the new access level on the reconnected socket, so its original check still runs.",
  "",
  "  2. The three short Operate connections were not dropped connections. They match Settings › Check connection exactly: its own socket, three access queries, then close, with no subscription. The phone's real connection (connection 3) stayed open the whole time. The check now identifies itself as kairos-ios-check, so kairosd's log tells it apart, and it updates the phone's access when it finishes. A test reproduces this on the mock gateway.",
  "",
  "",
  "  I reported to the lead and posted these retest steps for you in Focus Queue:",
  "  1. With the phone open on Tasks, switch it between Operate and Respond on the Mac. Within about a second, New agent and Launch an agent now should disappear or come back.",
  "  2. Create a New task with Launch an agent now on, choosing a provider, model and effort. Check that Create stays visible with the keyboard up.",
  "",
  "  ⎿ \u00a0# KAI-094 lane D, round 4: the phone terminal re-wraps text for the phone, at a fixed readable size",
  "     … +66 lines (ctrl+o to expand)",
  "",
  "  ⎿ \u00a0a7282ab3 fix(mobile): phone agent chat sends Enter as its own write, follows new output, expands on scroll, terminal-style prompt line (KAI-122)",
  "     commit a7282ab3d751e6469a7d8d0ea689a5b82df15f36",
  "     … +50 lines (ctrl+o to expand)",
];

test("recorded Claude Code output at 97 columns joins prose and keeps structure apart", () => {
  assert.deepEqual(reflowText(CLAUDE_97, 97), CLAUDE_97_LINES);
});

/**
 * Hard-wraps a logical line at `cols` the way a TUI does: words wrap, a row
 * breaks when the next word no longer fits, and continuation rows start at
 * the line's continuation indent.
 */
function hardWrap(text, cols) {
  if (text === "" || [...text].length <= cols) return [text];
  const firstPad = " ".repeat(text.length - text.trimStart().length);
  const pad = " ".repeat(continuationIndent(text));
  const rows = [];
  let row = firstPad;
  for (const word of text.trimStart().split(/ +/u)) {
    const bare = row === firstPad || row === pad; // no word on this row yet
    if (!bare && [...row].length + 1 + [...word].length > cols) {
      rows.push(row);
      row = pad + word;
    } else {
      row = bare ? row + word : `${row} ${word}`;
    }
  }
  rows.push(row);
  return rows;
}

for (const cols of [120, 200]) {
  test(`the Claude Code session re-wrapped at ${cols} columns rejoins to the same lines`, () => {
    // Lines with double spaces inside (the ⎿ tool box) wrap differently; the
    // prose lines are the ones a TUI word-wraps.
    const prose = CLAUDE_97_LINES.filter((line) => !/\S {2}\S/u.test(line));
    assert.ok(prose.length >= 10, "the session has enough prose lines for the re-wrap to mean something");
    for (const line of prose) {
      assert.deepEqual(reflowText(hardWrap(line, cols), cols), [line], `line rejoins at ${cols} columns`);
    }
  });

  test(`a Codex-style transcript at ${cols} columns rejoins bullet paragraphs, not tree lines`, () => {
    const paragraph =
      "• I'll fold the wrap setting into the phone's agent screen first, then check the join heuristic against a recorded session, " +
      "keeping the Mac's terminal width untouched the whole time, and report back with the exact commits once ci:fast is green.";
    const rows = hardWrap(paragraph, cols);
    assert.ok(rows.length >= 2, "the paragraph actually wraps at this width");
    for (const row of rows) assert.ok([...row].length <= cols, "the recording is hard-wrapped, not soft");
    const tree = "└ Read terminal-reflow.ts";
    assert.deepEqual(reflowText([...rows, tree], cols), [paragraph, tree]);
  });
}

test("a box-drawn panel and a pipe table never join, even after a full-width row", () => {
  const cols = 60;
  const full = "x".repeat(cols);
  const panel = [
    "╭─ kairosd ───────────╮",
    "│ status  ok          │",
    "╰─────────────────────╯",
  ];
  const table = ["| name | size |", "|------|------|", "| plan | 4 KB |"];
  assert.deepEqual(reflowText([full, ...panel, ...table], cols), [full, ...panel, ...table]);
});

test("a numbered list never joins into one line, even when rows reach the edge", () => {
  const cols = 40;
  // Each item fills its row to the last cell, so only the marker rule keeps them apart.
  const items = ["1. ", "2. ", "3. "].map((marker) => (marker + "word ".repeat(cols)).trimEnd().slice(0, cols));
  for (const item of items) assert.equal([...item].length, cols, "each item fills the row");
  assert.deepEqual(reflowText(items, cols), items);
});

test("a unified diff stays row for row; prose joins again after the next blank row", () => {
  const cols = 60;
  const diff = [
    "diff --git a/app.ts b/app.ts",
    "--- a/app.ts",
    "+++ b/app.ts",
    "@@ -10,6 +10,7 @@ export function main",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " const d = 5;",
  ];
  const sentence = "The diff above is the whole change; everything else in the file stays as it was on main.";
  const prose = hardWrap(sentence, cols);
  assert.ok(prose.length === 2, "the trailing prose wraps once");
  assert.deepEqual(reflowText([...diff, "", ...prose], cols), [...diff, "", sentence]);
});

test("xterm's own soft wraps (isWrapped) rejoin exactly, with cell attributes intact", async () => {
  // @xterm/xterm ships ESM for the browser bundle and CJS for node (tests).
  const xterm = createRequire(import.meta.url)("@xterm/xterm");
  const Terminal = xterm.Terminal ?? xterm.default.Terminal;
  const term = new Terminal({ cols: 40, rows: 6, scrollback: 20, allowProposedApi: true });
  const long = "The quick brown fox jumps over the lazy dog again and again."; // 61 cells at 40 columns
  await new Promise((resolve) => term.write(`${long}\r\n\x1b[1;31merror:\x1b[0m plain text`, resolve));
  const buffer = term.buffer.active;
  assert.equal(buffer.type, "normal");
  const cell = buffer.getNullCell();
  const rows = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (line !== undefined) rows.push(readRow(line, term.cols, cell));
  }
  assert.ok(rows[1].wrapped, "xterm marks the second row as its own wrap");
  const lines = joinRows(rows, term.cols);
  assert.equal(lines[0].text, long);
  assert.equal(lines[1].text, "error: plain text");
  const error = lines[1].runs.find((run) => run.text === "error:");
  assert.ok(error !== undefined);
  assert.match(error.css, /color:#ef2929/); // bold red draws in the bright color
  assert.match(error.css, /font-weight:700/);
  term.dispose();
});

// ---- KAI-157: full-screen TUIs on the alternate screen ------------------------

/** Replays `bytes` into a node xterm at the Mac's size and renders the wrap layer over it. */
async function renderScreen(bytes, cols, rows) {
  const xterm = createRequire(import.meta.url)("@xterm/xterm");
  const Terminal = xterm.Terminal ?? xterm.default.Terminal;
  const term = new Terminal({ cols, rows, scrollback: 200, allowProposedApi: true });
  await new Promise((resolve) => term.write(bytes, resolve));
  const doc = { createElement: () => new FakeNode(doc) };
  const host = new FakeHost(doc);
  const layer = new ReflowLayer({ host, terminal: term, fontSize: TEXT_SIZE_DEFAULT, frame: (cb) => cb() });
  layer.setActive(true);
  const lines = host.children.map((el) => ({ text: el.children.map((span) => span.textContent).join(""), art: el.className.includes("art") }));
  const type = term.buffer.active.type;
  layer.dispose();
  term.dispose();
  return { type, lines, texts: lines.map((l) => l.text) };
}

function maxBlankRun(texts) {
  let run = 0;
  let max = 0;
  for (const text of texts) { run = text === "" ? run + 1 : 0; max = Math.max(max, run); }
  return max;
}

test("a recorded Kimi Code 2.9 screen (alternate screen, 100x40) reflows like Claude Code's", async () => {
  // Captured from kimi 2.9.0 in a 100x40 PTY (KAI-157): prompt, ● reply, • bullets, list, code, table, input box.
  // Kimi keeps a one-column left margin on every row.
  const bytes = readFileSync(new URL("./fixtures/kimi-code-2.9-100x40.bin", import.meta.url));
  const { type, lines, texts } = await renderScreen(bytes, 100, 40);
  assert.equal(type, "alternate", "Kimi draws on the alternate screen");
  assert.ok(texts.includes(" ● Here is a demonstration response assembled to your exact specifications, containing an introductory sentence, a bulleted list, a numbered list, a code block, a table, and a closing paragraph for review."),
    "the ● paragraph joins across its three rows");
  const bullets = texts.filter((t) => t.startsWith("   • "));
  assert.equal(bullets.length, 3, "each bullet is one line");
  for (const bullet of bullets) assert.ok([...bullet].length > 120, `bullet joined: ${bullet}`);
  assert.ok(texts.includes("   1. First numbered item.") && texts.includes("   2. Second numbered item."), "the numbered list stays apart");
  assert.ok(texts.includes("     def greet(name):") && texts.includes("         return f\"Hello, {name}!\""), "code keeps its rows and indents");
  assert.ok(texts.includes("   That concludes the requested formatting exercise. Each structural element you asked for has been included in the order specified. Let me know if you would like any adjustments to the content or layout."),
    "the closing paragraph joins");
  const table = lines.filter((l) => /^ {3}[┌│├└]/u.test(l.text));
  assert.equal(table.length, 9, "the table keeps all nine rows");
  assert.ok(table.every((l) => l.art), "table rows are one-line art rows");
  const box = lines.filter((l) => /^ [╭│╰]/u.test(l.text));
  assert.equal(box.length, 3, "the input box keeps its three rows");
  assert.ok(box.every((l) => l.art), "the input box is art, so it never wraps into broken rules");
  assert.ok(maxBlankRun(texts) <= 1, "blank padding rows are cut to one");
});

test("a Codex-style alternate screen joins hyphen and slash breaks with nothing between", async () => {
  // Codex 0.165 draws on the alternate screen and wraps inside words after "-" and "/" (seen live, KAI-157).
  const rows = [
    "› Is the change live?",
    "",
    "• No. The change is on a branch: PR #12 (https://github.com/example/",
    "  repo/pull/12) is open, and the handoff note is at /tmp/KAI-0-batch-",
    "  handoff.md for review.",
    "",
    "› Ask Codex to do anything",
    "",
    "  gpt xhigh · ~/Library/Application Support/Kairos/scratchpad/a-long…",
    "  enter/esc latest · ? shortcuts",
  ];
  const cols = Math.max(...rows.map((r) => [...r].length)) + 1;
  const bytes = `\x1b[?1049h\x1b[H${rows.join("\r\n")}\x1b[7;3H`;
  const { type, texts } = await renderScreen(bytes, cols, 24);
  assert.equal(type, "alternate");
  assert.deepEqual(texts, [
    "› Is the change live?",
    "",
    "• No. The change is on a branch: PR #12 (https://github.com/example/repo/pull/12) is open, and the handoff note is at /tmp/KAI-0-batch-handoff.md for review.",
    "",
    "› Ask Codex to do anything",
    "",
    // The footer's first row was cut short with "…", so the second never joins it.
    "  gpt xhigh · ~/Library/Application Support/Kairos/scratchpad/a-long…",
    "  enter/esc latest · ? shortcuts",
  ]);
});

test("a break after a hyphen or slash joins tight; a break at a space gets its space back", () => {
  const cols = 32;
  assert.deepEqual(reflowText(["The state-of-the-art wrap is a", "simple heuristic."], cols), ["The state-of-the-art wrap is a simple heuristic."]);
  assert.deepEqual(reflowText(["See the docs at docs/modules/m3-", "terminal-state.md please."], cols), ["See the docs at docs/modules/m3-terminal-state.md please."]);
  // A spaced dash ends a clause, not a word.
  assert.deepEqual(reflowText(["Wrap the text first, then it -", "keeps going."], cols), ["Wrap the text first, then it - keeps going."]);
});

// ---- Which view the phone shows ------------------------------------------

test("wrap mode never resizes the PTY, including while the phone holds the writer lease", () => {
  // Match the Mac keeps KAI-122: the PTY resizes only while the phone holds the lease.
  assert.deepEqual(followLayout({ wrap: false, leaseHeld: false, keyboard: false }),
    { view: "grid", note: null, fitMac: true, resizePty: false });
  assert.deepEqual(followLayout({ wrap: false, leaseHeld: true, keyboard: false }),
    { view: "grid", note: null, fitMac: false, resizePty: true });
  // Wrap for this phone: resizePty is false in every state.
  for (const state of [
    { wrap: true, leaseHeld: false, keyboard: false },
    { wrap: true, leaseHeld: true, keyboard: false },
    { wrap: true, leaseHeld: true, keyboard: true },
  ]) {
    assert.equal(followLayout(state).resizePty, false, `no resize for ${JSON.stringify(state)}`);
  }
});

test("the raw keyboard falls back to the Mac-width grid with a note", () => {
  const keyboard = followLayout({ wrap: true, leaseHeld: true, keyboard: true });
  assert.equal(keyboard.view, "grid");
  assert.equal(keyboard.note, keyboardNote());
  // Back to reading: the wrap layer returns.
  assert.equal(followLayout({ wrap: true, leaseHeld: false, keyboard: false }).view, "wrap");
});

test("TerminalView sends terminal.resize only when followLayout allows it", () => {
  const source = readFileSync(new URL("../src/renderer/TerminalView.tsx", import.meta.url), "utf8");
  const fitWithLease = /const fitWithLease = \(\) => \{([\s\S]*?)\n    \};/u.exec(source);
  assert.ok(fitWithLease !== null, "fitWithLease exists");
  assert.match(fitWithLease[1], /follow && !layout\(\)\.resizePty/u, "the resize path is gated on resizePty");
});

// ---- The DOM layer ---------------------------------------------------------

class FakeNode {
  constructor(doc) {
    this.ownerDocument = doc;
    this.children = [];
    this.parent = null;
    this.style = {};
    this.className = "";
    this.textContent = "";
  }
  get classList() {
    const names = () => this.className.split(" ").filter((c) => c !== "");
    return {
      add: (c) => { if (!names().includes(c)) this.className = [...names(), c].join(" "); },
      remove: (c) => { this.className = names().filter((n) => n !== c).join(" "); },
      contains: (c) => names().includes(c),
    };
  }
  appendChild(node) { node.remove(); node.parent = this; this.children.push(node); return node; }
  insertBefore(node, ref) {
    node.remove();
    node.parent = this;
    const index = ref === null ? -1 : this.children.indexOf(ref);
    if (index === -1) this.children.push(node);
    else this.children.splice(index, 0, node);
    return node;
  }
  remove() {
    const parent = this.parent;
    if (parent === null) return;
    const index = parent.children.indexOf(this);
    if (index !== -1) parent.children.splice(index, 1);
    this.parent = null;
  }
  get firstChild() { return this.children.length === 0 ? null : this.children[0]; }
  get nextSibling() {
    const parent = this.parent;
    if (parent === null) return null;
    return parent.children[parent.children.indexOf(this) + 1] ?? null;
  }
}

class FakeHost extends FakeNode {
  constructor(doc, lineHeight = 16, clientHeight = 160) {
    super(doc);
    this.lineHeight = lineHeight;
    this.clientHeight = clientHeight;
    this.scrollTop = 0;
    this.hidden = false;
    this.listeners = new Map();
  }
  get scrollHeight() { return this.children.length * this.lineHeight; }
  addEventListener(type, listener) { this.listeners.set(type, [...this.listeners.get(type) ?? [], listener]); }
  removeEventListener(type, listener) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== listener)); }
  fire(type) { for (const listener of this.listeners.get(type) ?? []) listener(); }
}

function fakeCell(chars) {
  return {
    getChars: () => chars, getWidth: () => 1,
    isBold: () => 0, isDim: () => 0, isItalic: () => 0, isUnderline: () => 0,
    isInverse: () => 0, isInvisible: () => 0, isStrikethrough: () => 0,
    isFgRGB: () => false, isFgPalette: () => false, isBgRGB: () => false, isBgPalette: () => false,
    getFgColor: () => 0, getBgColor: () => 0,
  };
}

function fakeTerminal(texts, type = "normal") {
  return {
    cols: 80,
    buffer: {
      active: {
        type,
        length: texts.length,
        baseY: 0,
        cursorY: texts.length - 1,
        getLine: (y) => ({
          isWrapped: false,
          translateToString: (trim = false) => (trim ? texts[y].replace(/ +$/u, "") : texts[y]),
          getCell: (x) => fakeCell(texts[y][x] ?? ""),
        }),
        getNullCell: () => fakeCell(""),
      },
    },
  };
}

function fakeLayer(texts, fontSize = TEXT_SIZE_DEFAULT) {
  const doc = { createElement: () => new FakeNode(doc) };
  const host = new FakeHost(doc);
  const frames = [];
  const layer = new ReflowLayer({ host, terminal: fakeTerminal(texts), fontSize, frame: (cb) => frames.push(cb) });
  const flush = () => { while (frames.length > 0) frames.shift()(); };
  return { doc, host, layer, flush };
}

test("the wrap layer holds the chosen font size fixed while scrolling and while output arrives", () => {
  const texts = Array.from({ length: 50 }, (_, i) => `row ${i}`);
  const { host, layer, flush } = fakeLayer(texts, 13);
  assert.equal(host.style.fontSize, "13px");
  layer.setActive(true);
  assert.equal(host.hidden, false);
  assert.equal(host.children.length, 50);
  assert.equal(host.style.fontSize, "13px");
  // Scroll up, render more output: the font size is the setting's, nothing else's.
  host.scrollTop = 0;
  host.fire("scroll");
  layer.schedule();
  flush();
  assert.equal(host.style.fontSize, "13px");
  layer.setFontSize(17);
  assert.equal(host.style.fontSize, "17px");
  layer.schedule();
  flush();
  assert.equal(host.style.fontSize, "17px");
  layer.dispose();
});

test("scrolling up renders older rows and holds the view; the bottom re-pins", () => {
  const texts = Array.from({ length: REFLOW_ROWS * 4 }, (_, i) => `row ${i}`);
  const { host, layer, flush } = fakeLayer(texts);
  layer.setActive(true);
  assert.equal(host.children.length, REFLOW_ROWS, "the newest window renders while following");
  assert.equal(host.scrollTop, host.scrollHeight, "following pins to the newest line");
  host.scrollTop = 0;
  host.fire("scroll");
  assert.equal(layer.pinned, false);
  assert.equal(host.children.length, REFLOW_ROWS * 2, "near the top, older rows render above");
  assert.ok(host.scrollTop > 0, "the view stays where the person left it");
  host.scrollTop = host.scrollHeight - host.clientHeight;
  host.fire("scroll");
  flush();
  assert.equal(layer.pinned, true);
  assert.equal(host.children.length, REFLOW_ROWS, "following again renders just the newest window");
  layer.dispose();
});

test("the alternate screen renders in the wrap layer, with blank-row runs cut to one (KAI-157)", () => {
  const screen = ["› question", "", "• answer", "", "", "", "", "", "› Ask anything", "", "  footer"];
  const alt = fakeLayer(screen);
  alt.layer.terminal.buffer.active.type = "alternate";
  alt.layer.setActive(true);
  assert.deepEqual(alt.host.children.map((el) => el.children.map((span) => span.textContent).join("")),
    ["› question", "", "• answer", "", "› Ask anything", "", "  footer"]);
  // Back on the normal screen, blank rows are the program's own and all stay.
  alt.layer.terminal.buffer.active.type = "normal";
  alt.layer.bufferChanged();
  alt.flush();
  assert.equal(alt.host.children.length, screen.length);
  assert.equal(alt.layer.pinned, true);
  alt.layer.dispose();
});

test("box-drawing and table rows render as one-line .art rows; prose does not", () => {
  const { host, layer } = fakeLayer(["╭────────╮", "│ > hi   │", "╰────────╯", "| a | b |", "plain prose", "• a bullet"]);
  layer.setActive(true);
  assert.deepEqual(host.children.map((el) => el.className), ["rl art", "rl art", "rl art", "rl art", "rl", "rl"]);
  assert.equal(isArt("● Here is a demonstration"), false);
  layer.dispose();
});

// ---- Settings ---------------------------------------------------------------

const fakeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
};

test("terminal preferences persist per device: wrap and 13 px by default, clamped to 11-17", () => {
  assert.deepEqual(readTerminalPrefs(fakeStorage()), DEFAULT_TERMINAL_PREFS);
  assert.deepEqual(readTerminalPrefs(null), DEFAULT_TERMINAL_PREFS);
  const store = fakeStorage();
  saveTerminalPrefs({ lineBreaks: "mac", textSize: 15 }, store);
  assert.deepEqual(readTerminalPrefs(store), { lineBreaks: "mac", textSize: 15 });
  saveTerminalPrefs({ lineBreaks: "wrap", textSize: 99 }, store);
  assert.deepEqual(readTerminalPrefs(store), { lineBreaks: "wrap", textSize: TEXT_SIZE_MAX });
  assert.equal(clampTextSize(1), TEXT_SIZE_MIN);
  assert.equal(clampTextSize(Number.NaN), TEXT_SIZE_DEFAULT);
  assert.deepEqual(readTerminalPrefs(fakeStorage({ "kairos.terminal.lineBreaks": "surprise" })).lineBreaks, "wrap");
});

test("a settings change notifies the open agent screen, with a stable snapshot between changes", () => {
  const before = terminalPrefsSnapshot();
  assert.equal(terminalPrefsSnapshot(), before, "useSyncExternalStore needs a stable snapshot");
  let heard = 0;
  const off = onTerminalPrefs(() => { heard += 1; });
  const store = fakeStorage();
  saveTerminalPrefs({ lineBreaks: before.lineBreaks === "wrap" ? "mac" : "wrap", textSize: before.textSize }, store);
  assert.equal(heard, 1);
  assert.notEqual(terminalPrefsSnapshot(), before);
  assert.deepEqual(terminalPrefsSnapshot(), readTerminalPrefs(store));
  off();
});

test("KAI-176: the wrap layer draws in the phone's light or dark terminal colors and switches live", async () => {
  const xterm = createRequire(import.meta.url)("@xterm/xterm");
  const Terminal = xterm.Terminal ?? xterm.default.Terminal;
  const term = new Terminal({ cols: 40, rows: 6, scrollback: 20, allowProposedApi: true });
  await new Promise((resolve) => term.write("\x1b[31mred\x1b[0m \x1b[7minverse\x1b[0m", resolve));
  const light = kairosTheme({ bg: "#f3f5f4", text: "#1b201d", accent: "#007aff" });
  const dark = kairosTheme(FALLBACK_TOKENS);
  const doc = { createElement: () => new FakeNode(doc) };
  const host = new FakeHost(doc);
  const layer = new ReflowLayer({ host, terminal: term, fontSize: TEXT_SIZE_DEFAULT, palette: reflowPalette(light), frame: (cb) => cb() });
  layer.setActive(true);
  const spanCss = (text) => {
    const span = host.children.flatMap((el) => el.children).find((s) => s.textContent === text);
    assert.ok(span !== undefined, `a span for ${text}`);
    return span.style.cssText;
  };
  assert.match(spanCss("red"), new RegExp(`color:${light.red}`));
  assert.match(spanCss("inverse"), new RegExp(`color:${light.background}.*background:${light.foreground}`));
  layer.setPalette(reflowPalette(dark));
  assert.match(spanCss("red"), new RegExp(`color:${dark.red}`), "the open layer redraws in the new colors");
  assert.notEqual(light.red, dark.red);
  layer.dispose();
  term.dispose();
  // No palette: xterm's defaults, as before.
  assert.equal(XTERM_PALETTE.ansi[1], "#cc0000");
  // followTheme: one object per token set, so a repeat notification changes nothing.
  assert.equal(followTheme(FALLBACK_TOKENS), followTheme({ ...FALLBACK_TOKENS }));
  assert.notEqual(followTheme(FALLBACK_TOKENS), followTheme({ bg: "#f3f5f4", text: "#1b201d", accent: "#007aff" }));
});

// KAI-176: the agent's input row, which the phone's prompt line covers.
/** A node xterm with `bytes` written; then the cursor goes to (row, col), 1-based, as the TUI leaves it. */
async function screenWithCursor(bytes, cols, rows, cursor) {
  const xterm = createRequire(import.meta.url)("@xterm/xterm");
  const Terminal = xterm.Terminal ?? xterm.default.Terminal;
  const term = new Terminal({ cols, rows, scrollback: 200, allowProposedApi: true });
  await new Promise((resolve) => term.write(bytes, resolve));
  if (cursor !== undefined) await new Promise((resolve) => term.write(`\x1b[${cursor[0]};${cursor[1]}H`, resolve));
  return term;
}

// Claude Code 2.x at 42 columns, as captured from a live Kairos session on 2026-12-09:
// the transcript, the input box between two rules, the permission line, the cursor after "❯ ".
const RULE = "─".repeat(42);
const CLAUDE_BOTTOM = [
  "✶ Choreographing… (1m 19s)", "  ⎿  Tip: ctrl+v to paste images (not ", "     cmd+v)", "",
  RULE, "❯ ", RULE, "  ⏵⏵ bypass permissions on · install gh ", "  ✔ Update installed · /restart to apply",
].join("\r\n");

test("KAI-176: the input row is the cursor's row after a prompt marker (Claude Code, Kimi), with any Mac draft", async () => {
  const claude = await screenWithCursor(CLAUDE_BOTTOM, 42, 12, [6, 3]);
  assert.deepEqual(findInputRow(claude.buffer.active), { row: 5, draft: "" });
  const draft = await screenWithCursor(CLAUDE_BOTTOM.replace("❯ ", "❯ fix the build"), 42, 12, [6, 18]);
  assert.deepEqual(findInputRow(draft.buffer.active), { row: 5, draft: "fix the build" });
  // Busy output with the cursor at its end, no prompt: nothing to cover.
  const busy = await screenWithCursor("⏺ Running the checks…\r\n  ⎿  Waiting", 42, 12);
  assert.equal(findInputRow(busy.buffer.active), null);
  // The recorded Kimi Code 2.9 screen: "│ >" inside its box, the cursor after it.
  const kimi = await screenWithCursor(readFileSync(new URL("./fixtures/kimi-code-2.9-100x40.bin", import.meta.url)), 100, 40);
  const found = findInputRow(kimi.buffer.active);
  assert.ok(found !== null, "Kimi's input row");
  assert.match(kimi.buffer.active.getLine(found.row).translateToString(true), /^ │ >/u);
  assert.equal(found.draft, "");
  for (const t of [claude, draft, busy, kimi]) t.dispose();
});

test("KAI-158: an empty prompt's own hint is no draft typed on the Mac", async () => {
  const input = async (line, col) => {
    const term = await screenWithCursor(line, 60, 4, [1, col]);
    const found = findInputRow(term.buffer.active);
    term.dispose();
    return found?.draft;
  };
  // Codex 0.177 draws its hint dim, Antigravity 1.5 in gray; the cursor waits before it.
  assert.equal(await input("\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m", 3), "");
  assert.equal(await input("\x1b[34m>\x1b[0m \x1b[90mAuto mode: edits & safe commands auto-approved\x1b[0m", 3), "");
  // Typed text has the terminal's own color, also with the cursor moved back to its start.
  assert.equal(await input("\x1b[1m›\x1b[0m fix the build", 16), "fix the build");
  assert.equal(await input("\x1b[1m›\x1b[0m fix the build", 3), "fix the build");
});

test("KAI-158: list items that wrap left of their text join (Antigravity bullets, Codex's two-digit numbers)", () => {
  // Antigravity 1.5 at 64 columns: a bullet's next row starts under the bullet, two columns short of the edge.
  assert.deepEqual(reflowText([
    "  • No release notes: the pull request description leaves out",
    "  the section the template asks every author to fill in.",
    "  • Next item",
    "      • A nested item keeps its own indent and runs right up to",
    "      somewhere near the edge of the pane.",
  ], 64), [
    "  • No release notes: the pull request description leaves out the section the template asks every author to fill in.",
    "  • Next item",
    "      • A nested item keeps its own indent and runs right up to somewhere near the edge of the pane.",
  ]);
  // Codex 0.177 at 60 columns: rows after "10." start where those after "1." do, and "• 1." is one marker.
  assert.deepEqual(reflowText([
    "• 1. Alpha boats carry timber up the river and come back,",
    "     loaded with salt.",
    "  10. Beta boats wait in the harbour until the tide turns,",
    "     then follow.",
  ], 60), [
    "• 1. Alpha boats carry timber up the river and come back, loaded with salt.",
    "  10. Beta boats wait in the harbour until the tide turns, then follow.",
  ]);
  // Copilot 1.0.121 at 60 columns: a prompt's time stays at the end of its row.
  assert.deepEqual(reflowText([" ❯ list the files that changed since the last build   16:46", "   and say why"], 60, []),
    [" ❯ list the files that changed since the last build   16:46", "   and say why"]);
  // A short item ends where it ends.
  assert.deepEqual(reflowText(["  • Done", "  Next, the report."], 64), ["  • Done", "  Next, the report."]);
});

test("KAI-176: the wrap layer marks the input row, keeps it at the prompt's height, and reports moves", async () => {
  const term = await screenWithCursor(CLAUDE_BOTTOM, 42, 12, [6, 3]);
  const doc = { createElement: () => new FakeNode(doc) };
  const host = new FakeHost(doc);
  let layouts = 0;
  const layer = new ReflowLayer({ host, terminal: term, fontSize: TEXT_SIZE_DEFAULT, frame: (cb) => cb(), findInput: true, onLayout: () => { layouts += 1; } });
  assert.equal(layer.input(), null, "nothing before the layer shows");
  layer.setActive(true);
  const input = layer.input();
  assert.ok(input !== null);
  assert.equal(input.el.children.map((span) => span.textContent).join(""), "❯");
  assert.ok(input.el.className.includes("rl-input"));
  // The permission line stays a line of its own below the input row.
  const texts = host.children.map((el) => el.children.map((span) => span.textContent).join(""));
  assert.ok(texts.indexOf("  ⏵⏵ bypass permissions on · install gh") > texts.indexOf("❯"));
  layer.setInputHeight(40);
  assert.equal(input.el.style.minHeight, "40px");
  assert.ok(layouts > 0);
  // The TUI moves its prompt (a new line of output above it): the mark moves with it.
  await new Promise((resolve) => term.write("\x1b[1;1H\x1b[1L⏺ Done.\x1b[7;3H", resolve));
  layer.render();
  const moved = layer.input();
  assert.ok(moved !== null);
  assert.equal(moved.el.style.minHeight, "40px");
  assert.equal(host.children.filter((el) => el.className.includes("rl-input")).length, 1, "one row marked");
  // The grid view: no input row, and the mark is gone.
  layer.setActive(false);
  assert.equal(layer.input(), null);
  assert.equal(host.children.filter((el) => el.className.includes("rl-input")).length, 0);
  layer.dispose();
  term.dispose();
});

test("Settings › Terminal offers Wrap for this phone and the text size", () => {
  const html = renderToStaticMarkup(createElement(TerminalSection));
  assert.match(html, /Wrap for this phone/u);
  assert.match(html, new RegExp(String.raw`Match the ${THIS_HOST}`, "u"));
  assert.match(html, /Text size/u);
  assert.match(html, new RegExp(`${TEXT_SIZE_DEFAULT} px`, "u"));
  // KAI-176: the sample is drawn in the terminal's own colors, so a theme change shows there too.
  assert.match(html, /class="m-text-sample" style="--m-term-bg:#[0-9a-f]{6};--m-term-fg:#[0-9a-f]{6};--m-term-dim:#[0-9a-f]{6};font-size:13px"/u);
});
