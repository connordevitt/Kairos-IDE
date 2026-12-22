// KAI-299: the Chat view of an agent's terminal (Settings › Appearance › Agent view). Pure, apart
// from reading an xterm buffer.
//
// The agent runs in its terminal exactly as before; this only changes what a person reads. Like the
// phone's wrap layer (terminal-reflow.ts, KAI-094), it reads xterm's buffer, joins the TUI's own
// hard-wrapped rows into logical lines (joinRows), and for agents on the alternate screen keeps the
// rows that scrolled off it (AltHistory, KAI-158). Then chatTranscript turns the lines into turns:
// what the person typed and what the agent said. Everything else drops out:
//
// - tool calls and their output: Claude Code `⏺ Bash(…)`, `⏺ Read 3 files (ctrl+o to expand)` and
//   their `⎿` lines; Codex `▸ Ran 3 commands` groups, `• Ran …`/`• Explored` with `└` lines; Kimi's
//   and Antigravity's `Thought for …, read 7 files` summaries; Gemini's tool boxes;
// - the banner, the input box, the footer and status bars, and tips;
// - the spinner line, which becomes `working` (shown as a typing indicator) while it says
//   "esc to interrupt".
//
// A reply is a block that starts with the agent's reply marker (Claude `⏺`, Codex `•`, Kimi and
// Antigravity `●`, Gemini `✦`) and whose head is not a tool call. Rows indented under it continue it.
// A user turn starts with the prompt marker (`❯`, `›`, `>`). Nothing here sets an agent's status
// (master plan decision B: terminal text never establishes state); it is presentation only.
//
// Recorded sessions of Claude Code 2.1.35x, Codex (2026-12 builds), Kimi Code 2.10 and Antigravity
// CLI 1.5.30 set the markers below (KAI-299 agent log).
import { joinDisplayParts } from "@kairos/domain/format-status";
import { AltHistory, withoutScrollbar } from "./terminal-alt-history.js";
import { findInputRow, joinRows, readRow, rowFromText, type BufferLike, type CellLike, type LogicalLine, type Row, type Run, type TerminalLike } from "./terminal-reflow.js";

/** A styled piece of a chat line. code: drawn in a color of its own inside plain text (inline code, a path). */
export type ChatRun = { text: string; bold: boolean; italic: boolean; code: boolean };
/** One logical line of a turn. indent counts the spaces left after the block's own indent; mono keeps its columns (a table, code). */
export type ChatLine = { runs: ChatRun[]; text: string; indent: number; mono: boolean };
export type ChatEntry = { role: "user" | "agent"; lines: ChatLine[]; key: string };
export type ChatTranscript = {
  entries: ChatEntry[];
  /** The agent's spinner line while it works ("Cogitating… · 2m 14s"), else null. */
  working: string | null;
  /** True when unrecognized text appeared after the last user turn with no formatted agent reply yet. */
  unparsedOutput?: boolean;
};

/** What the chat view reads from a terminal: logical lines, the agent's input row, and the screen's rows as text. */
export type ChatSnapshot = {
  lines: LogicalLine[];
  /** The input row, as an index into the source rows the lines count (LogicalLine.row); null when none shows. */
  inputRow: number | null;
  /** The rows the screen shows now, as text (for the permission dialog). */
  screen: string[];
  /** The lines start at the session's first row (nothing older was cut). */
  fromStart: boolean;
  /** A screen row's index among the source rows. */
  screenRow: (y: number) => number;
  cols: number;
};

// ---- Markers ---------------------------------------------------------------

const USER = new Set(["❯", "›", ">"]);
const REPLY = new Set(["⏺", "●", "•", "✦"]);
/** Tool rows and their output: Claude `⎿`, Codex `└` and `▸`, Antigravity `○`, check marks of finished steps. */
const TOOL = new Set(["⎿", "└", "▸", "▹", "○", "✓", "✔", "✗", "✘", "⏵", "⏸"]);
/** Spinner glyphs a TUI draws before its working line. */
const SPINNER = /^[✻✶✳✢✽✺❋*·⠀-⣿◐◓◑◒🌑-🌘]$/u;
/** The longest indent a block's marker may have: Kimi and Antigravity draw theirs one column in. */
const MARKER_LEAD = 2;

/** A tool call's head after the marker. Anything else after a reply marker is the agent talking. */
const TOOL_HEADS: readonly RegExp[] = [
  /^[A-Z][A-Za-z]*(?: [A-Z][A-Za-z]*)*\(/u, // Bash(…), Read(…), Web Search(…), Update(…)
  /\(MCP\)/u, // kairos - task.get (MCP)(…)
  /\((?:ctrl|ctrl\+o|ctrl\+r)[^)]*to expand\)/iu, // collapsed groups
  /^(?:Read|Searched|Listed|Explored|Wrote|Edited|Updated|Ran|Called|Fetched|Created|Deleted|Found|Viewed|Checked|Used)\s+\d/u, // "Read 3 files"
  /^(?:Explored|Exploring|Update Todos|Updated Plan|Updating Plan|Waited|Waiting for|Running \d|Thinking…?$|Hook (?:failed|succeeded|ran|blocked)\b)/u,
  /^(?:Edited|Wrote|Created|Deleted|Read|Viewed)\s+\S+(?:\s+\(\+\d+ -\d+\))?$/u, // one file
  /^Ran\s+\(/u, // Antigravity "Ran (git status …)"
  /^\S+ task (?:started|finished|completed|failed) in (?:the )?background\b/u, // Kimi background tasks
];
/** A summary row under a reply (Kimi, Antigravity): what the turn did, not what it said. */
const SUMMARY = /^(?:Thought for \d|Thinking\b|(?:Ran|Read|Reading|Searched|Searching|Explored|Running|Edited|Wrote|Updated|Called|Checked|Used) \d+ |… \+\d+|… \d+ more actions\b|\S+ task (?:started|finished|completed|failed) in (?:the )?background)/u;
/** Words that make a summary row a count of actions rather than prose. */
const SUMMARY_WORDS = /\d+ (?:files?|patterns?|commands?|tools?|tasks?|searches|directories)\b|more actions\b|Thought for|in (?:the )?background/u;
/** The spinner's own words for "working": the line counts as the working status only with them. */
const INTERRUPT = /\b(?:esc|ctrl\+c) to (?:interrupt|cancel|stop)\b/iu;
/** Chrome in plain rows: tips, recaps, hints, update notices, collapsed action counters. */
const CHROME = /^(?:Tip:|※|⎿|\?\s+for shortcuts|⏵⏵|Press |Update available|context left|esc to|… \d+ more actions\b)/iu;
/** A permission dialog's option row; never a user turn. */
const OPTION = /^\s*(?:[❯›>]\s*)?\d\.\s/u;
/** A code line as Claude Code shows edits: "  12 +  code". */
const NUMBERED_CODE = /^\s*\d+ (?:[+-] | {2})/u;
const LIST_ITEM = /^(?:[-*•◦▪‣]|\d{1,3}[.)])\s/u;

const chars = (text: string) => [...text];
const leadOf = (text: string) => text.length - text.replace(/^[ \u00a0]+/u, "").length;

type Block = { kind: "user" | "reply" | "tool" | "status" | "plain"; lines: LogicalLine[]; lead: number; textAt: number; row: number; hasToolOutput?: boolean };

/** The marker that starts a block on this line, and where its text starts; null for a continuation or a plain line. */
function markerOf(text: string): { kind: Block["kind"]; lead: number; textAt: number } | null {
  const lead = leadOf(text);
  if (lead > MARKER_LEAD) return null;
  const cs = chars(text.slice(lead));
  const mark = cs[0];
  if (mark === undefined) return null;
  // Indented `•` (lead 2) inside an unmarked reply (Antigravity CLI 1.6.0) is a bullet item, not a Codex reply marker.
  if (mark === "•" && lead >= 2) return null;
  const after = cs[1];
  if (after !== undefined && after !== " " && after !== "\u00a0") return null;
  let textAt = lead + mark.length;
  while (text[textAt] === " " || text[textAt] === "\u00a0") textAt += 1;
  if (USER.has(mark)) return OPTION.test(text) ? { kind: "tool", lead, textAt } : { kind: "user", lead, textAt };
  if (REPLY.has(mark)) return { kind: "reply", lead, textAt };
  if (TOOL.has(mark)) return { kind: "tool", lead, textAt };
  if (SPINNER.test(mark)) return { kind: "status", lead, textAt };
  return null;
}

/** Splits lines into blocks: a marker line and what is indented under it. */
function blocksOf(lines: readonly LogicalLine[]): Block[] {
  const blocks: Block[] = [];
  let open: Block | null = null;
  let sawBlank = false;
  for (const line of lines) {
    const text = line.text;
    if (text.trim() === "") {
      open?.lines.push(line);
      sawBlank = true;
      continue;
    }
    let marker = markerOf(text);
    // Tool output (Claude `⎿`, Codex `└`) indented under a block belongs to it: it makes that block a tool call.
    if (marker !== null && open !== null && marker.kind === "tool" && leadOf(text) > open.lead && /^\s*[⎿└]/u.test(text)) {
      open.hasToolOutput = true;
      marker = null;
    }
    if (marker !== null) {
      open = { kind: marker.kind, lines: [line], lead: marker.lead, textAt: marker.textAt, row: line.row };
      blocks.push(open);
      sawBlank = false;
      continue;
    }
    const lead = leadOf(text);
    // Antigravity CLI 1.6.0 prints replies indented by 2 spaces with no `●` marker after a blank line
    // following a tool/thought header (without `⎿`/`└` output). Don't swallow that reply into the tool block.
    const afterBlankToolHeader = sawBlank && open !== null && open.lead === 0 && !open.hasToolOutput
      && (open.kind === "tool" || (open.kind === "reply" && isToolCall(open)));
    if (open !== null && lead > open.lead && !afterBlankToolHeader) {
      open.lines.push(line);
      sawBlank = false;
      continue;
    }
    open = { kind: "plain", lines: [line], lead, textAt: lead, row: line.row };
    blocks.push(open);
    sawBlank = false;
  }
  for (const block of blocks) while (block.lines.length > 1 && block.lines[block.lines.length - 1]!.text.trim() === "") block.lines.pop();
  return blocks;
}

/** Whether a reply-marked block is a tool call: its head says so, or its next row is tool output. */
function isToolCall(block: Block): boolean {
  const head = block.lines[0]!.text.slice(block.textAt).trim();
  if (TOOL_HEADS.some((re) => re.test(head))) return true;
  const next = block.lines.slice(1).find((l) => l.text.trim() !== "");
  const first = next === undefined ? "" : chars(next.text.trim())[0] ?? "";
  return first === "⎿" || first === "└";
}

/** Whether a line's every visible character is drawn dim. */
function allDim(line: LogicalLine): boolean {
  const visible = line.runs.filter((r) => r.text.trim() !== "");
  return visible.length > 0 && visible.every((r) => /opacity:\.6/u.test(r.css) || /color:#(?:[6-9a][0-9a-f]){3}\b/iu.test(r.css));
}

function cleanStatus(text: string): string {
  // "Cogitating… (12s · ↓ 1.2k tokens · esc to interrupt)" -> "Cogitating… · 12s"
  const parts: string[] = [];
  const head = text.replace(/\(([^)]*)\)/gu, (_, inner: string) => {
    for (const part of inner.split(/\s*[·•]\s*/u)) if (part !== "" && !INTERRUPT.test(part) && !/tokens?\b/iu.test(part)) parts.push(part.trim());
    return "";
  }).replace(/\s+/gu, " ").trim();
  return joinDisplayParts([head, ...parts].filter((p) => p !== ""));
}

/** A run's style for the chat: weight, slant, and whether it is a colored stretch inside plain text. */
function chatRuns(runs: readonly Run[], skip: number): ChatRun[] {
  const out: ChatRun[] = [];
  let left = skip;
  const plain = runs.some((r) => r.text.trim() !== "" && !/(?:^|;)color:/u.test(r.css));
  for (const run of runs) {
    let text = run.text;
    if (left > 0) {
      const cs = chars(text);
      if (cs.length <= left) { left -= cs.length; continue; }
      text = cs.slice(left).join("");
      left = 0;
    }
    if (/color:transparent/u.test(run.css)) continue;
    const bold = /font-weight:700/u.test(run.css);
    const italic = /font-style:italic/u.test(run.css);
    const colored = /(?:^|;)color:/u.test(run.css) && !/opacity:\.6/u.test(run.css);
    const code = plain && colored && text.trim() !== "" && chars(text).length <= 120;
    const last = out[out.length - 1];
    if (last !== undefined && last.bold === bold && last.italic === italic && last.code === code) last.text += text;
    else out.push({ text, bold, italic, code });
  }
  return out;
}

/** The input box above the input: its top edge (a rule, maybe with a title in it) or an empty row between its sides. */
const BOX_TOP = /^(?:[─━═▔▁▀▄╭┌┏][^┬┴┼└┘├┤│]*|[│┃]\s*[│┃]?)$/u;

/** A block's lines as chat lines: the marker and the block's indent removed, tool rows and summaries dropped. */
function chatLines(block: Block): ChatLine[] {
  const out: ChatLine[] = [];
  const base = block.textAt;
  block.lines.forEach((line, i) => {
    const text = line.text;
    if (text.trim() === "") { out.push({ runs: [], text: "", indent: 0, mono: false }); return; }
    // Tool rows under a reply; a table's bottom edge ("└──┴──┘") starts with the same corner and stays.
    if (i > 0 && /^[⎿└▸]\s/u.test(text.trim())) return;
    if (i > 0 && SUMMARY.test(text.trim()) && (allDim(line) || SUMMARY_WORDS.test(text))) return;
    const lead = leadOf(text);
    const skip = i === 0 ? base : Math.min(lead, base);
    const rest = chars(text).slice(skip).join("");
    const indent = leadOf(rest);
    const mono = line.art || NUMBERED_CODE.test(text) || (indent >= 4 && !LIST_ITEM.test(rest.trimStart()));
    const runs = chatRuns(line.runs, skip + (mono ? 0 : indent));
    out.push({ runs, text: mono ? rest : rest.trimStart(), indent: mono ? 0 : indent, mono });
  });
  while (out.length > 0 && out[out.length - 1]!.text === "") out.pop();
  while (out.length > 0 && out[0]!.text === "") out.shift();
  return out;
}

/**
 * The turns in an agent's terminal lines. `inputRow` cuts the input box and everything below it
 * (the footer); `dialogAt` cuts an open permission dialog, which the view shows on its own.
 */
export function chatTranscript(lines: readonly LogicalLine[], o: { inputRow?: number | null; dialogAt?: number | null; fromStart?: boolean } = {}): ChatTranscript {
  let end = lines.length;
  const cutAt = (row: number) => {
    // The line holding the row: the last line that starts at or before it.
    let at = -1;
    for (let i = 0; i < end; i += 1) if (lines[i]!.row <= row) at = i;
    if (at >= 0) end = at;
  };
  if (o.inputRow != null) cutAt(o.inputRow);
  if (o.dialogAt != null) cutAt(o.dialogAt);
  // The box's top edge and the blank rows above the input go with it. Not every drawn row does: the
  // reply may end with a table, and a command with its output ("└ ok").
  while (end > 0 && (lines[end - 1]!.text.trim() === "" || BOX_TOP.test(lines[end - 1]!.text.trim()))) end -= 1;

  const blocks = blocksOf(lines.slice(0, end));
  const entries: ChatEntry[] = [];
  let working: string | null = null;
  let seen = false; // a user or reply block came before: plain rows before it are the banner
  let sawTool = false; // a tool/thought block came since the last user prompt
  let droppedProse = false; // unrecognized non-chrome plain text dropped since the last user prompt
  for (const block of blocks) {
    const head = block.lines[0]!.text.slice(block.textAt).trim();
    let kind = block.kind;
    // Codex "• Working (12s • esc to interrupt)", before the tool check: a "└ Tip: …" row may sit under it.
    if (kind === "reply" && INTERRUPT.test(head) && !TOOL_HEADS.some((re) => re.test(head))) kind = "status";
    if (kind === "reply" && isToolCall(block)) kind = "tool";
    if (kind === "status") {
      working = INTERRUPT.test(head) ? cleanStatus(head) : null;
      continue;
    }
    if (kind === "tool") {
      if (seen) sawTool = true;
      continue;
    }
    if (kind === "plain") {
      if (!seen || block.lines[0]!.art || CHROME.test(head) || BOX_TOP.test(head)) continue;
      if (SUMMARY.test(head) && (allDim(block.lines[0]!) || SUMMARY_WORDS.test(head))) continue;
      const last = entries[entries.length - 1];
      // Text a provider prints with no marker after a reply joins the reply; indented prose after a
      // tool/thought block (Antigravity CLI 1.6.0 dropped the leading `●`) starts the reply.
      const unmarkedReply = sawTool && block.lead > 0 && !/^\s*[⎿└]/u.test(block.lines[0]!.text) && !NUMBERED_CODE.test(block.lines[0]!.text);
      if (last?.role !== "agent" && !unmarkedReply) {
        if (last?.role === "user" && head !== "") droppedProse = true;
        continue;
      }
      kind = "reply";
    }
    seen = true;
    working = null;
    const role = kind === "user" ? "user" : "agent";
    if (role === "user") { sawTool = false; droppedProse = false; }
    else droppedProse = false;
    const lines = chatLines(block);
    if (lines.length === 0) continue;
    const last = entries[entries.length - 1];
    if (role === "agent" && last?.role === "agent") {
      last.lines.push({ runs: [], text: "", indent: 0, mono: false }, ...lines);
      continue;
    }
    entries.push({ role, lines, key: `${role}:${block.row}` });
  }
  // Text before the first prompt of a session is the CLI's own notices (a model retiring, a login hint).
  if (o.fromStart === true) {
    const firstUser = entries.findIndex((e) => e.role === "user");
    if (firstUser > 0) entries.splice(0, firstUser);
  }
  const unparsedOutput = droppedProse && entries.length > 0 && entries[entries.length - 1]!.role === "user";
  return unparsedOutput ? { entries, working, unparsedOutput: true } : { entries, working };
}

/** A chat line's plain text, for tests and copying. */
export const chatText = (entry: ChatEntry): string => entry.lines.map((l) => (l.mono ? l.text : `${" ".repeat(l.indent)}${l.text}`)).join("\n");

// ---- Reading the terminal ------------------------------------------------

/** Rows read for the chat, newest last: enough for a long session without slowing a frame. */
export const CHAT_ROWS = 4_000;
/** Columns a full-screen agent keeps free at the right edge, for its scrollbar (as the wrap layer). */
const ALT_MARGIN = 2;

/**
 * Reads a terminal for the chat view. Holds the alternate screen's history, so call capture() at the
 * end of each synchronized frame (?2026l) while the view shows, as the wrap layer does.
 */
export class ChatSource {
  readonly history = new AltHistory();
  private cell: CellLike | null = null;
  private shown: { rows: Row[]; cursor: number; input: { row: number; draft: string } | null } | null = null;
  private rowCache = new Map<string, Row>();
  private cachedCols = 0;

  private readonly terminal: TerminalLike;

  constructor(terminal: TerminalLike) {
    this.terminal = terminal;
  }

  /** A whole frame of the alternate screen: keep it, and the rows that scrolled off it. Returns the rows it scrolled by (AltHistory.update). */
  capture(): number | null {
    const buffer = this.terminal.buffer.active;
    if (buffer.type !== "alternate") return 0;
    const cols = this.terminal.cols;
    const cell = (this.cell ??= buffer.getNullCell());
    const rows: Row[] = [];
    for (let y = buffer.baseY; y < buffer.length; y += 1) {
      const line = buffer.getLine(y);
      rows.push(line === undefined ? rowFromText("") : readRow(line, cols, cell));
    }
    const screen = withoutScrollbar(rows, cols);
    const input = findInputRow(buffer);
    this.shown = { rows: screen, cursor: buffer.cursorY, input: input === null ? null : { ...input, row: input.row - buffer.baseY } };
    return this.history.update(screen, cols);
  }

  /** The terminal switched screens: the alternate screen's history belongs to the one that ended. */
  bufferChanged(): void {
    this.shown = null;
  }

  snapshot(maxRows = CHAT_ROWS): ChatSnapshot {
    const buffer: BufferLike = this.terminal.buffer.active;
    const cols = this.terminal.cols;
    if (buffer.type === "alternate") {
      if (this.shown === null || this.terminal.modes?.synchronizedOutputMode !== true) this.capture();
      const { rows: screenRows, input } = this.shown!;
      const { rows, screenRow } = this.history.compose(screenRows);
      const start = Math.max(0, rows.length - maxRows);
      const kept: Row[] = [];
      const firsts: number[] = [];
      for (let y = start; y < rows.length; y += 1) {
        const row = rows[y]!;
        // Blank padding between the transcript and a docked input box: one blank row is enough.
        if (row.width === 0 && kept.length > 0 && kept[kept.length - 1]!.width === 0) continue;
        kept.push(row);
        firsts.push(y);
      }
      const lines = joinRows(kept, cols, 0, cols - ALT_MARGIN);
      for (const line of lines) line.row = firsts[line.row] ?? line.row;
      return { lines, inputRow: input === null ? null : screenRow(input.row), screen: screenRows.map((r) => r.text), screenRow, cols, fromStart: start === 0 && this.history.complete };
    }
    this.shown = null;
    const cell = (this.cell ??= buffer.getNullCell());
    let end = buffer.length;
    while (end > 0 && (buffer.getLine(end - 1)?.translateToString(true) ?? "") === "" && end - 1 > buffer.baseY + buffer.cursorY) end -= 1;
    let start = Math.max(0, end - maxRows);
    while (start > 0 && buffer.getLine(start)?.isWrapped === true) start -= 1;
    // Reading a row's cells is the cost; scrollback rarely changes, so rows are reused by their text.
    if (cols !== this.cachedCols) { this.rowCache = new Map(); this.cachedCols = cols; }
    const cache = new Map<string, Row>();
    const rows: Row[] = [];
    for (let y = start; y < end; y += 1) {
      const line = buffer.getLine(y);
      if (line === undefined) { rows.push(rowFromText("")); continue; }
      const key = `${line.isWrapped ? "w" : ""}\u0000${line.translateToString(true)}`;
      const row = cache.get(key) ?? this.rowCache.get(key) ?? readRow(line, cols, cell);
      cache.set(key, row);
      rows.push(row);
    }
    this.rowCache = cache;
    const lines = joinRows(rows, cols, start);
    const input = findInputRow(buffer);
    const screen: string[] = [];
    for (let y = buffer.baseY; y < buffer.length; y += 1) screen.push(buffer.getLine(y)?.translateToString(true) ?? "");
    const base = buffer.baseY;
    return { lines, inputRow: input?.row ?? null, screen, screenRow: (y) => base + y, cols, fromStart: start === 0 };
  }
}

/** Where an open permission dialog starts among the snapshot's rows: the screen row holding its first detail line. */
export function dialogRow(snapshot: ChatSnapshot, detail: readonly string[]): number | null {
  const first = detail.find((d) => d.trim() !== "")?.trim();
  if (first === undefined) return null;
  for (let i = snapshot.screen.length - 1; i >= 0; i -= 1) {
    if (snapshot.screen[i]!.includes(first)) {
      // A rule or box edge just above it belongs to the dialog too.
      let at = i;
      while (at > 0 && /^[\s─━╌╭╮╰╯┌┐└┘├┤│]+$/u.test(snapshot.screen[at - 1]!) && snapshot.screen[at - 1]!.trim() !== "") at -= 1;
      return snapshot.screenRow(at);
    }
  }
  return null;
}
