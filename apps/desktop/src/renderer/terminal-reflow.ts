// "Wrap for this phone" (KAI-094 lane D round 4): the phone's agent terminal
// shows the text re-wrapped at the phone's width, at one fixed font size.
//
// The PTY is never resized for this. The phone's xterm keeps emulating at the
// Mac's columns and rows, so cursor moves, in-place redraws, and spinners stay
// exactly as on the Mac and in the CLI. Only the presentation changes: this
// layer reads xterm's active buffer (cells and their attributes) and renders
// it as DOM text with `white-space: pre-wrap`, so lines break at the phone's
// width. TerminalView keeps the grid (KAI-122's follow mode, scaled to fit the
// Mac's columns) underneath and shows it instead while a person types raw keys
// into the terminal (followLayout).
//
// KAI-157: full-screen agent TUIs reflow too. Codex 0.165 and Kimi Code 2.9
// draw on the alternate screen (?1049h / ?1047h), where Claude Code draws on
// the normal one; the grid fallback showed them at the Mac's columns, shrunk
// to the 5 px floor. The layer re-wraps that screen, with runs of blank rows (the
// padding between a transcript and a bottom-docked input box) cut to one.
//
// KAI-158: the alternate screen has no scrollback, so terminal-alt-history.ts keeps the
// rows that scroll off it and drops the scrollbar a CLI draws in its last column.
//
// Rows become logical lines before rendering (joinRows):
// - Rows xterm itself wrapped (isWrapped) always join.
// - TUIs such as Claude Code, Codex, and Kimi wrap their own text at the Mac's
//   width, so those breaks are hard rows in the buffer. They join by a heuristic
//   that keeps art, tables, lists, prompts, and diffs as they are.
// - Box-drawing and table rows never wrap on the phone: each stays one line and
//   scrolls sideways (the .art class), so a panel or input box drawn at the
//   Mac's width does not turn into stacks of broken rules.
import { remoteHost } from "@kairos/domain/host";

import { AltHistory, withoutScrollbar } from "./terminal-alt-history.js";

/** The parts of an xterm IBufferCell this reads (@xterm/xterm 6). */
export type CellLike = {
  getChars(): string;
  getWidth(): number;
  isBold(): number;
  isDim(): number;
  isItalic(): number;
  isUnderline(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isFgRGB(): boolean;
  isFgPalette(): boolean;
  isBgRGB(): boolean;
  isBgPalette(): boolean;
  getFgColor(): number;
  getBgColor(): number;
};
export type LineLike = { readonly isWrapped: boolean; getCell(x: number, cell?: CellLike): CellLike | undefined; translateToString(trimRight?: boolean): string };
export type BufferLike = {
  readonly type: "normal" | "alternate";
  readonly length: number;
  readonly baseY: number;
  readonly cursorY: number;
  readonly cursorX: number;
  getLine(y: number): LineLike | undefined;
  getNullCell(): CellLike;
};
export type TerminalLike = {
  readonly cols: number;
  readonly buffer: { readonly active: BufferLike };
  /** xterm's modes; synchronizedOutputMode is on while a program is in the middle of drawing a frame (?2026h). */
  readonly modes?: { readonly synchronizedOutputMode: boolean };
};

/** A styled piece of one row: its text and the CSS for it ("" for the terminal's defaults). */
export type Run = { text: string; css: string };
/** One buffer row with trailing blanks cut. width and lead count cells, so wide characters count twice. */
export type Row = { runs: Run[]; text: string; width: number; lead: number; wrapped: boolean };
/** Rows joined for display. indent is where continuation text starts (the hanging indent). */
export type LogicalLine = { runs: Run[]; text: string; indent: number; row: number; art: boolean };

// xterm.js's default theme, the colors when no palette is given.
export const DEFAULT_FG = "#ffffff";
export const DEFAULT_BG = "#000000";
const ANSI: readonly string[] = [
  "#2e3436", "#cc0000", "#4e9a06", "#c4a000", "#3465a4", "#75507b", "#06989a", "#d3d7cf",
  "#555753", "#ef2929", "#8ae234", "#fce94f", "#729fcf", "#ad7fa8", "#34e2e2", "#eeeeec",
];
const hex = (n: number) => `#${(n & 0xffffff).toString(16).padStart(6, "0")}`;

/** The colors the text layer draws with: the terminal theme's default text and background, and its 16 ANSI colors. */
export type ReflowPalette = { foreground: string; background: string; ansi: readonly string[] };
export const XTERM_PALETTE: ReflowPalette = { foreground: DEFAULT_FG, background: DEFAULT_BG, ansi: ANSI };

/** The text layer's palette for an xterm theme (KAI-176: the phone's light or dark terminal). */
export function reflowPalette(theme: {
  foreground: string; background: string;
  black: string; red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string; brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
}): ReflowPalette {
  const t = theme;
  return { foreground: t.foreground, background: t.background, ansi: [
    t.black, t.red, t.green, t.yellow, t.blue, t.magenta, t.cyan, t.white,
    t.brightBlack, t.brightRed, t.brightGreen, t.brightYellow, t.brightBlue, t.brightMagenta, t.brightCyan, t.brightWhite,
  ] };
}

/** The xterm 256-color palette: 16 theme colors, the 6x6x6 cube, then 24 grays. */
export function paletteColor(index: number, palette: ReflowPalette = XTERM_PALETTE): string {
  if (index < 16) return palette.ansi[index] ?? palette.foreground;
  if (index < 232) {
    const n = index - 16;
    const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return hex((level(Math.floor(n / 36)) << 16) | (level(Math.floor(n / 6) % 6) << 8) | level(n % 6));
  }
  const gray = 8 + (index - 232) * 10;
  return hex((gray << 16) | (gray << 8) | gray);
}

function cellCss(cell: CellLike, palette: ReflowPalette): string {
  const bold = cell.isBold() !== 0;
  let fg: string | null = null;
  let bg: string | null = null;
  if (cell.isFgRGB()) fg = hex(cell.getFgColor());
  else if (cell.isFgPalette()) {
    const index = cell.getFgColor();
    // xterm draws bold text in the bright colors by default (drawBoldTextInBrightColors).
    fg = paletteColor(bold && index < 8 ? index + 8 : index, palette);
  }
  if (cell.isBgRGB()) bg = hex(cell.getBgColor());
  else if (cell.isBgPalette()) bg = paletteColor(cell.getBgColor(), palette);
  if (cell.isInverse() !== 0) [fg, bg] = [bg ?? palette.background, fg ?? palette.foreground];
  const parts: string[] = [];
  if (cell.isInvisible() !== 0) parts.push("color:transparent");
  else if (fg !== null) parts.push(`color:${fg}`);
  if (bg !== null) parts.push(`background:${bg}`);
  if (bold) parts.push("font-weight:700");
  if (cell.isDim() !== 0) parts.push("opacity:.6");
  if (cell.isItalic() !== 0) parts.push("font-style:italic");
  const lines = [cell.isUnderline() !== 0 ? "underline" : "", cell.isStrikethrough() !== 0 ? "line-through" : ""].filter((d) => d !== "");
  if (lines.length > 0) parts.push(`text-decoration:${lines.join(" ")}`);
  return parts.join(";");
}

/** Reads one buffer row as styled runs, trailing blanks cut. `cell` is reused across calls. */
export function readRow(line: LineLike, cols: number, cell: CellLike, palette: ReflowPalette = XTERM_PALETTE): Row {
  const chars: string[] = [];
  const styles: string[] = [];
  let width = 0; // cells up to the last non-blank one
  let lead = -1;
  let cells = 0;
  for (let x = 0; x < cols; x += 1) {
    const c = line.getCell(x, cell);
    if (c === undefined) break;
    const w = c.getWidth();
    if (w === 0) continue; // the second half of a wide character
    const ch = c.getChars();
    const blank = ch === "" || ch === " ";
    chars.push(ch === "" ? " " : ch);
    styles.push(cellCss(c, palette));
    cells += w;
    if (!blank) {
      width = cells;
      if (lead < 0) lead = cells - w;
    }
  }
  // Keep characters up to the last non-blank cell.
  let keep = chars.length;
  while (keep > 0 && chars[keep - 1] === " ") keep -= 1;
  const runs: Run[] = [];
  let text = "";
  for (let i = 0; i < keep; i += 1) {
    const ch = chars[i] as string;
    const css = styles[i] as string;
    text += ch;
    const last = runs[runs.length - 1];
    if (last !== undefined && last.css === css) last.text += ch;
    else runs.push({ text: ch, css });
  }
  return { runs, text, width, lead: lead < 0 ? 0 : lead, wrapped: line.isWrapped };
}

/** A plain row for tests and for callers without a buffer. Widths count one cell per character. */
export function rowFromText(text: string, wrapped = false): Row {
  const trimmed = text.replace(/[  ]+$/u, "");
  const lead = trimmed.length - trimmed.replace(/^ +/u, "").length;
  return { runs: trimmed === "" ? [] : [{ text: trimmed, css: "" }], text: trimmed, width: [...trimmed].length, lead, wrapped };
}

// ---- The join heuristic -------------------------------------------------

/** Box drawing and block elements (U+2500-U+259F): panels, rules, logos, tree lines. */
const ART = /[─-▟]/u;
/** A pipe-table row: starts with |, or has two or more | between text. */
const TABLE = /^\s*\||\|.*\|/u;
/** A list item, prompt, status line, or tool-output marker at the start of a row (after its indent). */
const MARKER = /^(?:[-*+•●◦▪‣⏺⎿❯›»>$%✻✶✳✢·⏵]|\d{1,3}[.)])[  ]+/u;
const HEADING = /^#{1,6} /u;
/** Diff lines: unified-diff headers, and +/- lines without a space after the sign. */
const DIFF_START = /^(?:@@|\+\+\+ |--- |diff --git |[+-]\S)/u;
/** A numbered code or diff line as Claude Code shows edits: "  12 +  code", "  13    code". */
const NUMBERED_CODE = /^\s*\d+ (?:[+-] | {2})/u;

/** Where continuation text of a row starts: its indent plus any list or tool marker, and a number after it ("• 1. "). */
export function continuationIndent(text: string): number {
  const lead = text.length - text.replace(/^ +/u, "").length;
  const marker = MARKER.exec(text.slice(lead))?.[0] ?? "";
  const number = /^\d/u.test(marker) ? "" : /^\d{1,3}[.)][ \u00a0]+/u.exec(text.slice(lead + marker.length))?.[0] ?? "";
  return lead + [...marker].length + (marker === "" ? 0 : number.length);
}

function firstWordLength(text: string): number {
  const word = /^\S+/u.exec(text.trimStart());
  return word === null ? 0 : [...word[0]].length;
}

/** Box drawing, block art, or a table row: kept on one line, never joined. */
export function isArt(text: string): boolean {
  return ART.test(text) || TABLE.test(text);
}

/**
 * A row that ends inside a word after a hyphen or slash: Codex's wrapper
 * breaks there ("batch-" / "handoff.md", "github.com/" / "pull/109"), and
 * Claude Code breaks a word too long for the row anywhere. Its continuation
 * joins with nothing between, where a break at a space gets the space back.
 */
const WORD_BREAK = /[\p{L}\p{N}_.)\]][-/]$/u;

/** A time set against the right edge, apart from the text: "fix the build      16:24". */
const RIGHT_TIME = /\S {2,}\d{1,2}:\d{2}$/u;

type Open = { line: LogicalLine; lead: number; contIndent: number; listItem: boolean; toolOutput: boolean; last: Row };

/**
 * Whether hard row `next` continues the logical line whose last row is
 * `open.last`, at `cols` columns. Row N joins N+1 when all hold:
 * - N reaches far enough right that N+1's first word would not have fit:
 *   trimmed width >= cols - (first word of N+1) - 1, where tool output (⎿)
 *   counts cols less its indent, the right margin Claude Code gives that box;
 * - N+1 is not blank and starts at the line's continuation indent, or, after a number or "•",
 *   between it and the marker's own: Claude Code wraps a bold "1." paragraph at the marker, as
 *   Antigravity does every list item, whose rows it also ends that much short of the edge, and
 *   Codex wraps "10." where it wraps "1." (KAI-158);
 * - neither row is box-drawing, table, or rule art, or a numbered code line;
 * - N does not end in an ellipsis (a TUI's truncation, KAI-157) or a time at the right edge;
 * - N+1 does not start a list item, prompt, status line, heading, or diff line.
 */
export function continues(open: { last: Row; lead: number; contIndent: number; listItem: boolean; toolOutput?: boolean }, next: Row, cols: number): boolean {
  const prev = open.last;
  if (prev.width === 0 || next.width === 0) return false;
  if (isArt(prev.text) || isArt(next.text)) return false;
  if (NUMBERED_CODE.test(prev.text) || NUMBERED_CODE.test(next.text)) return false;
  // A row the TUI cut short with an ellipsis (Codex's footer, a long prompt) was truncated, not wrapped.
  if (prev.text.endsWith("…")) return false;
  // Copilot sets a prompt's time at the right edge of its first row: joined, it would stand in mid-sentence.
  if (RIGHT_TIME.test(prev.text)) return false;
  // How far left of the item's own text its next row starts (0 for anything but a list item).
  const back = open.contIndent - next.lead;
  if (back !== 0 && !(open.listItem && back > 0 && next.lead >= open.lead)) return false;
  const body = next.text.slice(next.lead);
  if (MARKER.test(body) || HEADING.test(body) || DIFF_START.test(body)) return false;
  // Claude Code's tool output (⎿) box ends as far from the right edge as its text is indented.
  const right = open.toolOutput === true ? cols - open.contIndent : cols - back;
  return prev.width >= right - firstWordLength(body) - 1;
}

/**
 * Joins buffer rows into logical lines at `cols` columns. `first` is the
 * buffer index of rows[0]; each line records the index of its first row.
 * `right` is the column the program wraps its own text at, when that is less than `cols`.
 */
export function joinRows(rows: readonly Row[], cols: number, first = 0, right = cols): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let open: Open | null = null;
  let inDiff = false;
  const start = (row: Row, index: number) => {
    const contIndent = continuationIndent(row.text);
    const line: LogicalLine = { runs: row.runs.map((r) => ({ ...r })), text: row.text, indent: contIndent, row: first + index, art: isArt(row.text) };
    lines.push(line);
    const body = row.text.slice(row.lead);
    open = { line, lead: row.lead, contIndent, listItem: /^[\d•]/u.test(body) && contIndent > row.lead, toolOutput: body.startsWith("⎿"), last: row };
  };
  const append = (line: LogicalLine, runs: readonly Run[], text: string) => {
    for (const run of runs) {
      const last = line.runs[line.runs.length - 1];
      if (last !== undefined && last.css === run.css) last.text += run.text;
      else line.runs.push({ ...run });
    }
    line.text += text;
  };
  rows.forEach((row, index) => {
    const current = open as Open | null;
    if (row.width === 0) {
      inDiff = false;
      start(row, index);
      return;
    }
    const body = row.text.slice(row.lead);
    if (DIFF_START.test(body)) inDiff = true;
    if (current !== null && row.wrapped) {
      // xterm's own wrap: the row continues exactly, including blanks the cut removed.
      const pad = Math.max(0, cols - current.last.width);
      if (pad > 0) append(current.line, [{ text: " ".repeat(pad), css: "" }], " ".repeat(pad));
      append(current.line, row.runs, row.text);
      current.last = row;
      return;
    }
    if (current !== null && !inDiff && continues(current, row, right)) {
      // Drop the continuation's indent. Prose wraps at a space the TUI removed,
      // so a space goes back; Claude Code's tool output (⎿) breaks mid-word
      // when a row is full, and a break after a hyphen or slash (WORD_BREAK)
      // removed nothing, so those join with nothing between.
      const fullToolRow = current.toolOutput && current.last.width >= cols - current.contIndent;
      const joiner = fullToolRow || WORD_BREAK.test(current.last.text) ? "" : " ";
      const runs = trimLeading(row.runs, row.lead);
      append(current.line, joiner === "" ? runs : [{ text: " ", css: "" }, ...runs], joiner + row.text.slice(row.lead));
      current.last = row;
      return;
    }
    start(row, index);
  });
  return lines;
}

function trimLeading(runs: readonly Run[], count: number): Run[] {
  const out: Run[] = [];
  let left = count;
  for (const run of runs) {
    if (left <= 0) { out.push(run); continue; }
    const chars = [...run.text];
    if (chars.length <= left) { left -= chars.length; continue; }
    out.push({ text: chars.slice(left).join(""), css: run.css });
    left = 0;
  }
  return out;
}

/** The logical lines' text, for tests and logs. */
export function reflowText(texts: readonly string[], cols: number, wrapped: readonly boolean[] = []): string[] {
  return joinRows(texts.map((t, i) => rowFromText(t, wrapped[i] === true)), cols).map((l) => l.text);
}

// ---- Which view the phone shows ----------------------------------------

export type FollowLayout = {
  /** wrap: this layer; grid: KAI-122's xterm grid. */
  view: "wrap" | "grid";
  /** The one line under the grid when wrap mode had to give way, else null. */
  note: string | null;
  /** The grid's font scales so the Mac's columns fit the phone (KAI-122). */
  fitMac: boolean;
  /** Whether the view may send terminal.resize. Never in wrap mode: the Mac's columns stay authoritative. */
  resizePty: boolean;
};

export const keyboardNote = (): string => `Typing into the terminal: showing the ${remoteHost()}'s layout until you release it.`;

/**
 * The phone's follow-mode layout for the Line breaks setting (wrap: "Wrap for
 * this phone"; otherwise "Match the Mac", KAI-122 unchanged).
 * - Wrap never resizes the PTY, whether or not the phone holds the writer
 *   lease (Send takes it), and keeps the grid scaled to the Mac's columns.
 * - Wrap covers the alternate screen as well (KAI-157): Codex and Kimi run
 *   there, and their screens are text like Claude Code's.
 * - Raw keys (Take control) type at xterm's cursor, which only the grid
 *   shows, so the grid shows until the person releases the keyboard.
 */
export function followLayout(o: { wrap: boolean; leaseHeld: boolean; keyboard: boolean }): FollowLayout {
  if (!o.wrap) return { view: "grid", note: null, fitMac: !o.leaseHeld, resizePty: o.leaseHeld };
  if (o.keyboard) return { view: "grid", note: keyboardNote(), fitMac: true, resizePty: false };
  return { view: "wrap", note: null, fitMac: true, resizePty: false };
}

// ---- The DOM layer -------------------------------------------------------

/** Newest buffer rows rendered while following; scrolling near the top adds REFLOW_STEP more. */
export const REFLOW_ROWS = 300;
export const REFLOW_STEP = 300;
/** Hanging indents wider than this many characters are cut to it: a phone line is short. */
export const MAX_HANG = 8;
const PIN_SLACK = 8;

export type ReflowHost = {
  style: { fontSize: string };
  scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  hidden: boolean;
  readonly firstChild: ChildNode | null;
  readonly classList: Pick<DOMTokenList, "add" | "remove">;
  appendChild<T extends Node>(node: T): T;
  insertBefore<T extends Node>(node: T, ref: Node | null): T;
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: string, listener: () => void): void;
  readonly ownerDocument: Document;
};

function lineKey(line: LogicalLine): string {
  let key = `${line.indent}${line.art ? "a" : ""}`;
  for (const run of line.runs) key += `\u0001${run.css}\u0002${run.text}`;
  return key;
}

/**
 * KAI-176: the agent's own input row. Claude Code, Codex and Kimi park the terminal cursor
 * in their prompt (Claude Code "❯ ", Codex "› ", Kimi "│ > " inside a box), so the input row
 * is the cursor's row when it starts with a prompt marker and the cursor sits after it.
 * `draft` is what the row holds after the marker: text typed on the Mac, not yet sent. An empty
 * prompt's own hint (Codex "Ask Codex to do anything", Antigravity's mode line) is not a draft: it
 * is dim or gray, and the cursor sits before it (KAI-158).
 */
export const INPUT_MARKER = /^(\s*[│┃|]?\s*)([❯›>])(?=\s|$)/u;

export function findInputRow(buffer: BufferLike): { row: number; draft: string } | null {
  const row = buffer.baseY + buffer.cursorY;
  const text = buffer.getLine(row)?.translateToString(true) ?? "";
  const match = INPUT_MARKER.exec(text);
  if (match === null) return null;
  const markerEnd = match[0].length;
  if (!(buffer.cursorX >= markerEnd)) return null;
  const rest = text.slice(markerEnd).replace(/[│┃|]\s*$/u, "").trimEnd();
  const draft = rest.trim();
  if (draft !== "" && buffer.cursorX <= markerEnd + 1 && isHint(buffer, row, markerEnd + rest.length - 1)) return { row, draft: "" };
  return { row, draft };
}

/** Whether a cell is drawn as a prompt's hint is: dim, or in a color. Typed text has the terminal's own color. */
function isHint(buffer: BufferLike, row: number, x: number): boolean {
  const cell = buffer.getLine(row)?.getCell(x);
  return cell !== undefined && (cell.isDim() !== 0 || cell.isFgPalette() || cell.isFgRGB());
}

/** Columns a full-screen agent keeps free at the right edge, for its scrollbar. */
const ALT_MARGIN = 2;

/** The rows the layer draws from: the normal buffer as it is, or the alternate screen with the rows that scrolled off it. */
type Source = {
  length: number;
  row(y: number): Row;
  wrapped(y: number): boolean;
  blank(y: number): boolean;
  /** The cursor's row among these, and the agent's input row. */
  cursor: number;
  input: { row: number; draft: string } | null;
};
/** One whole frame of the alternate screen; rows count from its top. */
type Frame = { rows: Row[]; cursor: number; input: { row: number; draft: string } | null };

/**
 * Renders the terminal's active buffer as wrapped text in `host` (a scroll
 * box). The font size is the setting's and nothing else changes it: not the
 * Mac's columns, not scrolling, not new output.
 */
export class ReflowLayer {
  private readonly host: ReflowHost;
  private readonly terminal: TerminalLike;
  private readonly frame: (cb: () => void) => unknown;
  private readonly onUserScroll: () => void;
  private active = false;
  private pending = false;
  private disposed = false;
  /** Following the newest line (the person has not scrolled up). */
  pinned = true;
  /** The first buffer row rendered while scrolled up; null while following. */
  private from: number | null = null;
  private start = 0;
  /** Rows from the first rendered one to the end. */
  private drawn = 0;
  private byKey = new Map<string, HTMLElement[]>();
  private cell: CellLike | null = null;
  private palette: ReflowPalette;
  private readonly findInput: boolean;
  private readonly onLayout: () => void;
  private inputAt: { el: HTMLElement; draft: string } | null = null;
  private inputHeight = 0;
  /** KAI-158: what scrolled off the alternate screen. */
  readonly history = new AltHistory();
  private shown: Frame | null = null;
  private held = false;
  private topEl: HTMLElement | null = null;

  constructor(o: {
    host: ReflowHost; terminal: TerminalLike; fontSize: number; palette?: ReflowPalette;
    frame?: (cb: () => void) => unknown; onUserScroll?: () => void;
    /** KAI-176: mark the agent's input row (findInputRow) for an input laid over it. */
    findInput?: boolean;
    /** After each render and scroll: the input row may have moved. */
    onLayout?: () => void;
  }) {
    this.host = o.host;
    this.palette = o.palette ?? XTERM_PALETTE;
    this.findInput = o.findInput === true;
    this.onLayout = o.onLayout ?? (() => {});
    this.terminal = o.terminal;
    this.frame = o.frame ?? ((cb) => requestAnimationFrame(cb));
    this.onUserScroll = o.onUserScroll ?? (() => {});
    this.host.hidden = true;
    this.setFontSize(o.fontSize);
    this.host.addEventListener("scroll", this.onScroll, { passive: true });
    this.host.addEventListener("touchmove", this.onGesture, { passive: true });
    this.host.addEventListener("wheel", this.onGesture, { passive: true });
  }

  get fontSize(): string { return this.host.style.fontSize; }

  setFontSize(px: number): void {
    this.host.style.fontSize = `${px}px`;
    this.stick();
  }

  /** New colors (KAI-176: the app switched between light and dark). Lines key on their CSS, so every colored line is rebuilt. */
  setPalette(palette: ReflowPalette): void {
    if (palette === this.palette) return;
    this.palette = palette;
    this.history.clear(); // Its rows are drawn in the old colors.
    this.shown = null;
    if (this.active) this.render();
  }

  /** Shown above the first row, and only there: the control that loads earlier output. */
  setTop(el: HTMLElement | null): void {
    if (el === this.topEl) return;
    this.topEl?.remove();
    this.topEl = el;
    if (this.active) this.render();
  }

  /**
   * A whole frame is on the alternate screen: the layer shows it, and keeps the rows it scrolled off.
   * Returns the rows it scrolled by (AltHistory.update), or 0 on the normal screen.
   */
  capture(): number | null {
    const buffer = this.terminal.buffer.active;
    if (this.disposed || buffer.type !== "alternate") return 0;
    const cols = this.terminal.cols, rows: Row[] = [];
    const cell = (this.cell ??= buffer.getNullCell());
    for (let y = buffer.baseY; y < buffer.length; y += 1) {
      const line = buffer.getLine(y);
      rows.push(line === undefined ? rowFromText("") : readRow(line, cols, cell, this.palette));
    }
    const screen = withoutScrollbar(rows, cols);
    const input = this.findInput ? findInputRow(buffer) : null;
    this.shown = { rows: screen, cursor: buffer.cursorY, input: input === null ? null : { ...input, row: input.row - buffer.baseY } };
    return this.history.update(screen, cols);
  }

  /** While held, the text stays as it is: the agent's view is being scrolled to read earlier output. */
  hold(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    if (held || !this.active) return;
    const before = this.host.scrollHeight, rows = this.drawn;
    this.from = this.pinned ? null : Math.max(0, this.source(this.terminal.buffer.active).length - rows - REFLOW_STEP);
    this.render();
    // The rows read before stay where they were on the phone; the earlier ones are above them.
    if (!this.pinned) this.host.scrollTop += this.host.scrollHeight - before;
  }

  private source(buffer: BufferLike): Source {
    if (buffer.type === "alternate") {
      // Between a frame's start and its end the screen is half drawn: the last whole one shows.
      if (this.shown === null || this.terminal.modes?.synchronizedOutputMode !== true) this.capture();
      const { rows: screen, cursor, input } = this.shown!;
      const { rows, screenRow } = this.history.compose(screen);
      return {
        length: rows.length, row: (y) => rows[y]!, wrapped: (y) => rows[y]?.wrapped === true, blank: (y) => rows[y]?.width === 0,
        cursor: screenRow(cursor), input: input === null ? null : { ...input, row: screenRow(input.row) },
      };
    }
    this.shown = null;
    const cols = this.terminal.cols;
    const cell = (this.cell ??= buffer.getNullCell());
    return {
      length: buffer.length,
      row: (y) => { const line = buffer.getLine(y); return line === undefined ? rowFromText("") : readRow(line, cols, cell, this.palette); },
      wrapped: (y) => buffer.getLine(y)?.isWrapped === true,
      blank: (y) => (buffer.getLine(y)?.translateToString(true) ?? "") === "",
      cursor: buffer.baseY + buffer.cursorY, input: this.findInput ? findInputRow(buffer) : null,
    };
  }

  /** Shown or not; a hidden layer draws nothing. */
  setActive(active: boolean): void {
    if (this.disposed || active === this.active) return;
    this.active = active;
    this.host.hidden = !active;
    if (active) { this.pinned = true; this.from = null; this.render(); }
    else { this.markInput(null); this.onLayout(); }
  }

  /** The agent's input row as rendered, while the layer shows and the row is in the rendered window. */
  input(): { el: HTMLElement; draft: string } | null {
    return this.active ? this.inputAt : null;
  }

  /** The input laid over the row is this tall; the row keeps that height, so the lines below it stay visible. */
  setInputHeight(px: number): void {
    if (px === this.inputHeight) return;
    this.inputHeight = px;
    if (this.inputAt !== null) this.inputAt.el.style.minHeight = px > 0 ? `${px}px` : "";
    this.stick();
  }

  private markInput(next: { el: HTMLElement; draft: string } | null): void {
    const prev = this.inputAt;
    if (prev !== null && prev.el !== next?.el) {
      prev.el.classList.remove("rl-input");
      prev.el.style.minHeight = "";
    }
    if (next !== null && prev?.el !== next.el) {
      next.el.classList.add("rl-input");
      next.el.style.minHeight = this.inputHeight > 0 ? `${this.inputHeight}px` : "";
    }
    this.inputAt = next;
  }

  /**
   * The terminal switched between its normal and alternate screens. Their rows
   * are unrelated, so a held scroll position means nothing on the other one.
   */
  bufferChanged(): void {
    this.pinned = true;
    this.from = null;
    this.schedule();
  }

  /** Re-render on the next animation frame (at most one per frame). */
  schedule(): void {
    if (!this.active || this.pending || this.disposed) return;
    this.pending = true;
    this.frame(() => { this.pending = false; this.render(); });
  }

  render(): void {
    if (!this.active || this.disposed || this.held) return;
    const buffer = this.terminal.buffer.active;
    const alternate = buffer.type === "alternate";
    const cols = this.terminal.cols;
    const source = this.source(buffer);
    // One past the last row worth showing: the cursor row or the last non-blank row, whichever is lower.
    let end = source.length;
    while (end - 1 > source.cursor && source.blank(end - 1)) end -= 1;
    let start = Math.min(this.from ?? Infinity, Math.max(0, end - REFLOW_ROWS));
    // Start at the first row of a soft-wrapped line, so it is not cut in two.
    while (start > 0 && source.wrapped(start)) start -= 1;
    this.start = start;
    this.drawn = source.length - start;
    const rows: Row[] = [];
    const firsts: number[] = [];
    for (let y = start; y < end; y += 1) {
      const row = source.row(y);
      // A full-screen TUI pads the space between its transcript and its input box with blank rows.
      if (alternate && row.width === 0 && rows.length > 0 && rows[rows.length - 1]?.width === 0) continue;
      rows.push(row);
      firsts.push(y);
    }
    const lines = joinRows(rows, cols, 0, alternate ? cols - ALT_MARGIN : cols);
    for (const line of lines) line.row = firsts[line.row] ?? line.row;
    if (alternate) this.host.classList.add("docked"); else this.host.classList.remove("docked");
    if (this.topEl !== null) {
      if (start > 0) this.topEl.remove();
      else if (this.host.firstChild !== this.topEl) this.host.insertBefore(this.topEl, this.host.firstChild);
    }
    const elements = this.reconcile(lines);
    let input: { el: HTMLElement; draft: string } | null = null;
    const found = source.input;
    if (found !== null && found.row >= start && found.row < end) {
      // The rendered line holding that row: the last line starting at or before it.
      let at = -1;
      for (let i = 0; i < lines.length; i += 1) if ((lines[i]?.row ?? Infinity) <= found.row) at = i;
      const el = at >= 0 ? elements[at] : undefined;
      if (el !== undefined) input = { el, draft: found.draft };
    }
    this.markInput(input);
    this.stick();
    this.onLayout();
  }

  dispose(): void {
    this.disposed = true;
    this.host.removeEventListener("scroll", this.onScroll);
    this.host.removeEventListener("touchmove", this.onGesture);
    this.host.removeEventListener("wheel", this.onGesture);
  }

  /**
   * Lines with the same content reuse their elements, so output arriving at
   * the bottom touches only the lines that changed, even as old rows leave
   * the top of the window.
   */
  private reconcile(lines: readonly LogicalLine[]): HTMLElement[] {
    const doc = this.host.ownerDocument;
    const next = new Map<string, HTMLElement[]>();
    const elements: HTMLElement[] = [];
    for (const line of lines) {
      const key = lineKey(line);
      const pool = this.byKey.get(key);
      const el = pool !== undefined && pool.length > 0 ? pool.shift() as HTMLElement : makeLine(doc, line);
      const list = next.get(key);
      if (list === undefined) next.set(key, [el]); else list.push(el);
      elements.push(el);
    }
    for (const pool of this.byKey.values()) for (const el of pool) el.remove();
    let ref: ChildNode | null = this.host.firstChild;
    if (ref !== null && ref === this.topEl) ref = ref.nextSibling;
    for (const el of elements) {
      if (el === ref) ref = ref.nextSibling;
      else this.host.insertBefore(el, ref);
    }
    this.byKey = next;
    return elements;
  }

  private stick(): void {
    if (this.active && this.pinned) this.host.scrollTop = this.host.scrollHeight;
  }

  private readonly onGesture = () => this.onUserScroll();

  private readonly onScroll = () => {
    if (!this.active) return;
    this.onLayout();
    const host = this.host;
    const atBottom = host.scrollTop + host.clientHeight >= host.scrollHeight - PIN_SLACK;
    if (atBottom) {
      if (!this.pinned || this.from !== null) { this.pinned = true; this.from = null; this.schedule(); }
      return;
    }
    this.pinned = false;
    // Scrolled up: hold the window still while output arrives below it.
    this.from ??= this.start;
    // Near the top of what is rendered: render older rows above, keeping the view in place.
    if (host.scrollTop < host.clientHeight && this.start > 0) {
      this.from = Math.max(0, this.start - REFLOW_STEP);
      const before = host.scrollHeight;
      this.render();
      host.scrollTop += host.scrollHeight - before;
    }
  };
}

function makeLine(doc: Document, line: LogicalLine): HTMLElement {
  const el = doc.createElement("div");
  el.className = line.art ? "rl art" : "rl";
  const hang = Math.min(line.indent, MAX_HANG);
  if (hang > 0) {
    el.style.paddingLeft = `${hang}ch`;
    el.style.textIndent = `-${hang}ch`;
  }
  for (const run of line.runs) {
    const span = doc.createElement("span");
    span.textContent = run.text;
    if (run.css !== "") span.style.cssText = run.css;
    el.appendChild(span);
  }
  return el;
}
