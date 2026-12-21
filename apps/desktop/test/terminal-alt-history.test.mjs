// KAI-158: agents that fill the alternate screen (Copilot, Codex, Kimi Code) on the phone.
// - AltHistory keeps the rows that scroll off and places each row once, under a tab bar (Copilot), a
//   pinned prompt (Codex, Kimi) and the "Jump to latest" label the CLI lays over its last row.
// - EarlierOutput reads a whole transcript back with mouse wheel reports and leaves the agent's view
//   where it was, also while the agent writes.
// - ReflowLayer wraps the text at the phone's width without the scrollbar the CLI draws.
// The agent here is a stand-in that draws what Copilot 1.0.121, Codex 0.177.4 and Kimi Code 2.10.1
// were seen to draw on 2026-12-17; its text is made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { ALT_HISTORY_ROWS, AltHistory, EarlierOutput, matchScreens, wheelReport, withoutScrollbar } from "../dist/renderer/terminal-alt-history.js";
import { ReflowLayer, rowFromText } from "../dist/renderer/terminal-reflow.js";

const require = createRequire(new URL("../../../packages/terminal-state/package.json", import.meta.url));
const { Terminal } = require("@xterm/headless");

const COLS = 44;
const rows = (texts) => texts.map((t) => rowFromText(t));
const texts = (list) => list.map((r) => r.text);

/** A transcript of `n` turns: a prompt, a blank, a two-row answer, a blank, and a line every turn repeats. */
const transcript = (n, from = 1) => Array.from({ length: n }, (_, i) => [
  `❯ question ${i + from}`, "", `● answer ${i + from} fills the row to its end and`, `  ends here, number ${i + from}`, "", "  Worked for 1s", "",
]).flat();

/** An agent on the alternate screen: `body` rows of transcript between a header and the input box. */
class Agent {
  constructor({ lines, body = 14, header = "tabs", step = 3, cols = COLS }) {
    Object.assign(this, { lines: [...lines], body, header, step, cols });
    this.offset = this.max; // rows above the view
  }
  get max() { return Math.max(0, this.lines.length - this.body); }
  wheel(up, ticks) { this.offset = Math.min(this.max, Math.max(0, this.offset + (up ? -1 : 1) * ticks * this.step)); }
  print(lines) { const follow = this.offset === this.max; this.lines.push(...lines); if (follow) this.offset = this.max; }
  screen() {
    const bar = (text) => `${text.padEnd(this.cols - 1)}┃`;
    const view = Array.from({ length: this.body }, (_, i) => this.lines[this.offset + i] ?? "");
    if (this.header === "pinned" && this.offset > 0) {
      // The prompt this part answers stays on the first row, over the transcript.
      const at = this.lines.slice(0, this.offset + 1).findLastIndex((l) => l.startsWith("❯"));
      if (at >= 0 && at < this.offset) view[0] = `${this.lines[at]} …`;
    }
    if (this.offset < this.max) view[this.body - 1] = "                Jump to latest ↓";
    return [
      ...(this.header === "tabs" ? [" [Current]  Sessions   Issues", ""] : []),
      ...view.map(bar),
      " ~/work                    Session: 0 used", "─".repeat(this.cols), "❯", "─".repeat(this.cols), " Interactive              Some Model",
    ];
  }
  rows() { return withoutScrollbar(rows(this.screen()), this.cols); }
}

/** History and EarlierOutput on an agent whose frames come back a moment after each write. */
function watch(agent, onWheel = () => {}) {
  const history = new AltHistory();
  const look = () => history.update(agent.rows(), agent.cols);
  const sent = [];
  const earlier = new EarlierOutput({ history, wheel: (up, ticks) => {
    sent.push(up ? ticks : -ticks);
    agent.wheel(up, ticks);
    onWheel(agent, sent.length);
    setTimeout(() => earlier.frame(look()), 1);
  } }, { wheel: 40, settle: 4 });
  look();
  return { history, earlier, sent, look, shown: () => texts(history.compose(agent.rows()).rows) };
}

test("a scrollbar in the last column goes; a panel's right border stays", () => {
  const screen = new Agent({ lines: transcript(9) }).screen();
  assert.ok(screen[4].endsWith("┃"));
  assert.ok(texts(withoutScrollbar(rows(screen), COLS)).every((t) => !t.includes("┃")));
  const panel = [`╭${"─".repeat(42)}╮`, ...["one", "two", "three", "four"].map((t) => `│ ${t.padEnd(41)}│`), `╰${"─".repeat(42)}╯`];
  assert.deepEqual(texts(withoutScrollbar(rows(panel), COLS)), panel);
  // A panel inside the scrolled part keeps its own border and loses only the bar.
  const inside = [`╭${"─".repeat(41)}╮┃`, `│ ${"one".padEnd(40)}│┃`, `╰${"─".repeat(41)}╯┃`];
  assert.deepEqual(texts(withoutScrollbar(rows(inside), COLS)), inside.map((t) => t.slice(0, -1)));
  // Two rows prove nothing.
  assert.deepEqual(texts(withoutScrollbar(rows(panel.slice(1, 3)), COLS)), panel.slice(1, 3));
});

test("output that scrolls off while the phone watches is kept, each row once", () => {
  for (const header of ["tabs", "pinned"]) {
    const agent = new Agent({ lines: transcript(4), header });
    const { history, look, shown } = watch(agent);
    const first = agent.offset;
    for (let turn = 5; turn <= 12; turn += 1) for (const line of transcript(1, turn)) { agent.print([line]); assert.equal(look(), 1); }
    // Everything from the first screen on. The row a header hid there is the one that may be missing.
    const want = agent.lines.slice(first + (header === "pinned" ? 1 : 0)), got = shown();
    assert.deepEqual(got.slice(got.length - 5 - want.length, -5), want, header);
    assert.equal(history.complete, false);
  }
});

test("Show earlier output reads the whole transcript back and returns the agent's view to its newest line", async () => {
  for (const header of ["tabs", "pinned"]) for (const step of [1, 3]) {
    const agent = new Agent({ lines: transcript(20), header, step });
    const { history, earlier, shown, sent } = watch(agent);
    const before = agent.screen();
    let requests = 0;
    for (; !history.complete && requests < 5; requests += 1) {
      const known = history.length;
      await earlier.fetch();
      assert.deepEqual(agent.screen(), before, "the agent's view is where it was");
      assert.ok(history.length > known || history.complete, "a request adds rows, or finds the start");
    }
    assert.ok(history.complete);
    assert.deepEqual(shown().slice(0, -5), agent.lines, `${header}, ${step} rows per report: every row once, in order`);
    assert.equal(sent[0], 1, "the first report measures how far one goes");
    assert.ok(requests > 1 && requests <= 3, "each request doubles what is there");
  }
});

test("Show earlier output while the agent writes: no row lost, none doubled", async () => {
  const agent = new Agent({ lines: transcript(12), header: "pinned" });
  let turn = 13;
  const { history, earlier, shown } = watch(agent, (a, n) => { if (n % 3 === 0 && turn < 20) a.print(transcript(1, turn++)); });
  while (!history.complete) await earlier.fetch();
  assert.equal(agent.offset, agent.max, "back at the newest line");
  assert.deepEqual(shown().slice(0, -5), agent.lines);
});

test("a transcript that fits the screen has nothing earlier, and a stopped request ends", async () => {
  const short = watch(new Agent({ lines: transcript(2) }));
  await short.earlier.fetch();
  assert.equal(short.history.complete, true);
  assert.equal(short.history.length, 0);
  const agent = new Agent({ lines: transcript(20) });
  const long = watch(agent, (_, n) => { if (n === 3) long.earlier.stop(); });
  await long.earlier.fetch();
  assert.equal(long.sent.length, 3);
  assert.equal(long.history.complete, false, "a request cut short proves nothing about the start");
  assert.equal(long.earlier.running, false);
});

test("a dialog or another tab never joins the history; a jump drops it rather than showing a gap", () => {
  const agent = new Agent({ lines: transcript(6) });
  const { history, look, shown } = watch(agent);
  agent.print(transcript(1, 7));
  look();
  const kept = history.length;
  assert.equal(kept, 7);
  const screen = agent.screen();
  const dialog = rows(screen.map((_, i) => (i < 6 ? ["Run this command?", "  make all", "", "1. Yes", "2. No", "Enter to confirm"][i] : "")));
  assert.equal(history.update(dialog, COLS), null);
  assert.deepEqual(texts(history.compose(dialog).rows), texts(dialog), "the dialog shows alone");
  assert.equal(look(), 0, "back where it was");
  assert.equal(history.length, kept);
  // Longer than a screen at once: the rows between are unknown.
  agent.print(transcript(6, 8));
  assert.equal(look(), null);
  agent.print(transcript(1, 14));
  look();
  assert.deepEqual(shown().slice(0, -5), agent.lines.slice(-(agent.body + 7)));
  // Another size redraws everything.
  history.update(agent.rows().slice(1), COLS);
  assert.equal(history.length, 0);
});

test("blank screens and repeated lines are no proof of a scroll", () => {
  const blank = rows(Array(20).fill(""));
  assert.equal(matchScreens(blank, blank).kind, "other");
  const agent = new Agent({ lines: transcript(9) });
  assert.equal(matchScreens(agent.rows(), agent.rows()).kind, "same");
  const same = Array.from({ length: 20 }, () => "ok done");
  assert.notEqual(matchScreens(rows(same), rows([...same.slice(1), "next one"])).kind, "scroll");
});

test("the history keeps its newest rows only", () => {
  const agent = new Agent({ lines: transcript(4) });
  const { history, look } = watch(agent);
  for (let turn = 5; turn < 5 + Math.ceil(ALT_HISTORY_ROWS / 7) + 20; turn += 1) { agent.print(transcript(1, turn)); look(); }
  assert.ok(history.length <= ALT_HISTORY_ROWS && history.length > ALT_HISTORY_ROWS - 5);
});

test("wheel reports use the SGR form", () => {
  assert.equal(wheelReport(true, 30, 8), "\u001b[<64;30;8M");
  assert.equal(wheelReport(false, 30, 8), "\u001b[<65;30;8M");
});

// ---- In the wrap layer, on a real xterm buffer --------------------------------

class Node {
  constructor() { this.children = []; this.style = {}; this.className = ""; this.parent = null; this.scrollTop = 0; this.clientHeight = 160; this.hidden = false; }
  get classList() { const set = new Set(this.className.split(" ").filter(Boolean)), save = () => { this.className = [...set].join(" "); };
    return { add: (c) => { set.add(c); save(); }, remove: (c) => { set.delete(c); save(); } }; }
  insertBefore(node, ref) { node.remove(); node.parent = this; const i = ref === null ? this.children.length : this.children.indexOf(ref); this.children.splice(i, 0, node); return node; }
  appendChild(node) { return this.insertBefore(node, null); }
  remove() { if (this.parent !== null) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; } }
  get firstChild() { return this.children[0] ?? null; }
  get nextSibling() { return this.parent?.children[this.parent.children.indexOf(this) + 1] ?? null; }
  get scrollHeight() { return this.children.length * 16; }
  addEventListener() {}
  removeEventListener() {}
  get ownerDocument() { return { createElement: () => new Node() }; }
  get text() { return this.textContent ?? this.children.map((c) => c.text).join(""); }
}

const draw = (agent) => `\x1b[?2026h\x1b[H${agent.screen().map((line) => `${line}\x1b[K`).join("\r\n")}\x1b[2A\x1b[3G\x1b[?2026l`;

test("the wrap layer joins a full-screen agent's lines, keeps the ones that scrolled off, and marks the input row", async () => {
  const agent = new Agent({ lines: transcript(4) });
  const term = new Terminal({ cols: COLS, rows: agent.screen().length, allowProposedApi: true });
  const write = (data) => new Promise((resolve) => term.write(data, resolve));
  const host = new Node();
  const layer = new ReflowLayer({ host, terminal: term, fontSize: 13, frame: (cb) => cb(), findInput: true });
  term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => { if (params.includes(2026)) layer.capture(); return false; });
  await write(`\x1b[?1049h${draw(agent)}`);
  layer.setActive(true);
  const top = new Node();
  top.textContent = "Show earlier output";
  layer.setTop(top);
  assert.equal(host.firstChild, top);
  assert.match(host.className, /docked/);
  const lines = () => host.children.filter((el) => el !== top).map((el) => el.text);
  assert.ok(lines().includes("● answer 4 fills the row to its end and ends here, number 4"), "two rows of one sentence are one line");
  assert.ok(!lines().join("").includes("┃"));
  assert.ok(host.children.filter((el) => el.text.startsWith("● ")).every((el) => el.className === "rl"), "prose wraps: it is no box art");
  // Three turns arrive in one write, each a whole frame.
  let data = "";
  for (let turn = 5; turn <= 7; turn += 1) { agent.print(transcript(1, turn)); data += draw(agent); }
  await write(data);
  layer.render();
  const shown = lines();
  for (let turn = 3; turn <= 7; turn += 1) assert.equal(shown.filter((l) => l === `❯ question ${turn}`).length, 1, `turn ${turn}`);
  assert.equal(layer.input().el.text, "❯");
  // Half a frame on the screen: the last whole one stays.
  await write("\x1b[?2026h\x1b[H\x1b[2J half drawn");
  layer.render();
  assert.deepEqual(lines(), shown);
  // While earlier output loads, the text holds still.
  await write(draw(agent));
  layer.hold(true);
  agent.wheel(true, 2);
  await write(draw(agent));
  layer.render();
  assert.deepEqual(lines(), shown);
  agent.wheel(false, 2);
  await write(draw(agent));
  layer.hold(false);
  assert.deepEqual(lines(), shown);
  layer.dispose();
  term.dispose();
});
