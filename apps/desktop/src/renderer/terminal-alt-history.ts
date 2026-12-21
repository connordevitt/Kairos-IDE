// KAI-158: scrolling back through an agent that draws on the alternate screen.
//
// Copilot, Codex and Kimi Code own the whole screen (?1049h): the terminal keeps no scrollback, the
// CLI scrolls its own transcript, and it shows only as many rows as the Mac's pane has. On the phone
// that was a short block of text that could not scroll. Nothing here knows a provider's name:
//
// - withoutScrollbar drops the scrollbar a CLI draws in the last column. It is a box-drawing glyph on
//   every row, so the wrap layer took each row for a panel and wrapped none of them.
// - AltHistory compares each screen with the last one. Rows that left at the top are kept, so output
//   that scrolls by while the phone watches stays readable.
// - EarlierOutput asks the CLI for rows it printed before: it sends the mouse wheel reports the CLI
//   asked for, up and then back down to the newest line, and AltHistory keeps what went by. The Mac's
//   view ends where it was.
//
// A screen that cannot be matched with the last one (a dialog, another tab, a jump longer than the
// screen) never joins the history, so it can have a missing start but never wrong or doubled rows.
import type { Row } from "./terminal-reflow.js";

/** Rows kept above the screen; the oldest go first. */
export const ALT_HISTORY_ROWS = 2_000;

// ---- The CLI's own scrollbar ---------------------------------------------

const BAR = /[│┃║█▐▕]$/u;
/** Corners and tees that end a panel's right border; a scrollbar has none. */
const BORDER_END = /[╮╯┐┘┓┛┤┬┴]$/u;
const BAR_MIN_ROWS = 3;

/** The rows without a scrollbar drawn in the terminal's last column; a full-width panel keeps its border. */
export function withoutScrollbar(rows: readonly Row[], cols: number): Row[] {
  const out = [...rows];
  const full = (row: Row | undefined, shape: RegExp) => row !== undefined && row.width === cols && shape.test(row.text);
  for (let i = 0; i < rows.length; i += 1) {
    if (!full(rows[i], BAR)) continue;
    let end = i;
    while (full(rows[end], BAR)) end += 1;
    if (end - i >= BAR_MIN_ROWS && !full(rows[i - 1], BORDER_END) && !full(rows[end], BORDER_END)) {
      for (let y = i; y < end; y += 1) out[y] = cutLast(rows[y]!);
    }
    i = end;
  }
  return out;
}

/** A row without its last character (one cell wide) and the blanks before it. */
function cutLast(row: Row): Row {
  const text = row.text.slice(0, -1).replace(/[ \u00a0]+$/u, "");
  const cut = row.text.length - text.length;
  let left = text.length;
  const runs: Row["runs"] = [];
  for (const run of row.runs) {
    if (left <= 0) break;
    runs.push(run.text.length <= left ? run : { text: run.text.slice(0, left), css: run.css });
    left -= run.text.length;
  }
  return { ...row, runs, text, width: row.width - cut, lead: text === "" ? 0 : row.lead };
}

// ---- Rows that scrolled away ---------------------------------------------

/** Text worth comparing: blank rows, rules and lone glyphs are on every screen. */
const TELLING = /[\p{L}\p{N}]{2}/u;

/** Rows with telling text that appears once, by text. */
function landmarks(rows: readonly Row[]): Map<string, number> {
  const at = new Map<string, number>();
  const repeated = new Set<string>();
  rows.forEach((row, i) => {
    if (!TELLING.test(row.text)) return;
    if (at.has(row.text)) repeated.add(row.text); else at.set(row.text, i);
  });
  for (const text of repeated) at.delete(text);
  return at;
}

/** by > 0: the text moved up by that many rows (newer output came in below). from and to bound the rows that moved, on the new screen. */
export type Shift = { by: number; from: number; to: number };
export type Match = { kind: "scroll"; shift: Shift } | { kind: "same" } | { kind: "other" };

/** Telling rows that must agree before a single unmistakable one counts as a scroll. */
const MIN_AGREE = 3;

/** How `next` follows from `prev`: its text scrolled, it is the same place (perhaps edited), or it is something else. */
export function matchScreens(prev: readonly Row[], next: readonly Row[]): Match {
  const before = landmarks(prev), after = landmarks(next);
  const votes = new Map<number, number[]>();
  for (const [text, i] of after) {
    const j = before.get(text);
    if (j === undefined) continue;
    const rows = votes.get(j - i);
    if (rows === undefined) votes.set(j - i, [i]); else rows.push(i);
  }
  const still = votes.get(0) ?? [];
  let best: { by: number; rows: number[] } | null = null;
  for (const [by, rows] of votes) {
    if (by === 0) continue;
    if (best === null || rows.length > best.rows.length || (rows.length === best.rows.length && Math.abs(by) < Math.abs(best.by))) best = { by, rows };
  }
  if (best !== null) {
    const { by, rows } = best;
    const moved = (i: number) => next[i] !== undefined && prev[i + by] !== undefined && next[i]!.text === prev[i + by]!.text;
    // A blank row that is blank on both screens may as well be a fixed one, so it never ends the range.
    const blankInBoth = (i: number) => next[i]!.width === 0 && prev[i]?.width === 0;
    let from = Math.min(...rows), to = Math.max(...rows) + 1;
    for (let i = from - 1; i >= 0 && moved(i); i -= 1) if (!blankInBoth(i)) from = i;
    while (moved(to)) to += 1;
    let agree = 0;
    for (let i = from; i < to; i += 1) if (moved(i) && TELLING.test(next[i]!.text)) agree += 1;
    // Rows inside the range that did not move speak against a scroll.
    const against = still.filter((i) => i >= from && i < to).length;
    if (agree >= (rows.length > 1 ? 2 : MIN_AGREE) && against * 3 < agree) return { kind: "scroll", shift: { by, from, to } };
  }
  const telling = Math.min(before.size, after.size); // A near-empty screen (a redraw, a reconnect) proves nothing.
  return { kind: telling >= 3 && still.length * 2 >= telling ? "same" : "other" };
}

export class AltHistory {
  /** The transcript as far as it was seen; a row no screen has shown is undefined. doc[at + y] is the screen's row y. */
  private doc: (Row | undefined)[] = [];
  private at = 0;
  private last: readonly Row[] | null = null;
  private cols = 0;
  /** The screen's first row of transcript. Above it: a tab bar, or the prompt Codex and Kimi pin there. */
  private top = 0;
  /** A screen that does not follow from `last`: a dialog or another tab, until the old one is back. */
  private aside: readonly Row[] | null = null;
  /** Rows of transcript one screen shows, once a scroll has been seen. */
  height = 0;
  /** The kept rows reach back to the transcript's first one; whoever scrolled that far sets it. */
  complete = false;

  /** Rows kept above the screen's transcript. */
  get length(): number { return this.above().length; }

  clear(): void {
    this.forget();
    this.last = null; this.aside = null; this.height = 0;
  }

  private forget(): void {
    this.doc = []; this.at = 0; this.top = 0; this.complete = false;
  }

  private above(): Row[] {
    const rows: Row[] = [];
    for (let i = 0; i < this.at + this.top; i += 1) { const row = this.doc[i]; if (row !== undefined) rows.push(row); }
    return rows;
  }

  /** Takes the next screen. The rows it scrolled by (more than 0: toward newer output), or null when it does not follow from the last one. */
  update(screen: readonly Row[], cols: number): number | null {
    if (this.last === null || cols !== this.cols || screen.length !== this.last.length) {
      this.clear();
      this.last = screen; this.cols = cols;
      return 0;
    }
    const match = matchScreens(this.last, screen);
    if (match.kind !== "other") {
      this.aside = null;
      return this.follow(this.last, screen, match);
    }
    if (this.aside !== null) {
      const next = matchScreens(this.aside, screen);
      if (next.kind === "scroll") { // Output goes on from there: rows between the two were never seen.
        const from = this.aside;
        this.forget();
        this.aside = null;
        return this.follow(from, screen, next);
      }
    }
    this.aside = screen;
    return null;
  }

  private follow(prev: readonly Row[], screen: readonly Row[], match: Exclude<Match, { kind: "other" }>): number {
    this.last = screen;
    if (match.kind === "same") return 0;
    const { by, from, to } = match.shift;
    if (this.at + by < 0) {
      this.doc = [...Array.from<undefined>({ length: -by - this.at }), ...this.doc];
      this.at = -by;
    }
    const before = this.at;
    this.at += by;
    // Above the moving rows of the screen that shows the older ones: fixed rows, or rows a header covers on
    // the other screen. Those are kept only until the transcript scrolls them into plain sight.
    const [edge, other, base] = by > 0 ? [prev, screen, before] : [screen, prev, this.at];
    for (let y = 0; y < from; y += 1) if (edge[y]!.text !== other[y]!.text) this.doc[base + y] ??= edge[y]!;
    for (let y = from; y < from + by; y += 1) if (y >= this.top) this.doc[before + y] = prev[y]!; else this.doc[before + y] ??= prev[y]!;
    for (let y = from; y < to; y += 1) this.doc[this.at + y] = screen[y]!;
    if (by > 0) this.top = from;
    else for (this.top = 0; this.top < from && screen[this.top]!.text === prev[this.top]!.text;) this.top += 1;
    const extra = this.at + this.top - ALT_HISTORY_ROWS;
    if (extra > 0) { this.doc.splice(0, extra); this.at -= extra; this.complete = false; }
    this.height = to - from + Math.abs(by);
    return by;
  }

  /** What to show for the newest screen: the kept rows and the screen below them, without its fixed top rows. `screenRow` finds a screen row in it. */
  compose(screen: readonly Row[]): { rows: Row[]; screenRow: (y: number) => number } {
    const kept = this.aside === null ? this.above() : [];
    if (kept.length === 0) return { rows: [...screen], screenRow: (y) => y };
    const { top } = this;
    return { rows: [...kept, ...screen.slice(top)], screenRow: (y) => Math.max(0, y - top) + kept.length };
  }
}

// ---- Earlier output on request -------------------------------------------

/** One mouse wheel report (SGR, ?1006h) at a cell, counted from 1. */
export const wheelReport = (up: boolean, col: number, row: number): string => `\u001b[<${up ? 64 : 65};${col};${row}M`;

/** Rows one request adds at least; it doubles with what is already there, so a long read takes few requests. */
export const EARLIER_ROWS = 60;
/** A wheel report with no scroll after this long changed nothing: the transcript's start or end. */
export const WHEEL_WAIT_MS = 700;
/** Frames of one scroll follow each other closely; after this long without one it is over. */
const WHEEL_SETTLE_MS = 50;
/** The part of the transcript's rows one step may move: the rest must match, also where the text repeats itself. */
const STEP_PART = 0.55;
const MAX_TICKS = 20;
/** Steps up in one request. */
const MAX_STEPS = 400;
/** Steps down past the rows it went up: output that arrived meanwhile. An agent that never stops writing does not hold the request. */
const EXTRA_STEPS = 20;

export type EarlierPort = {
  history: Pick<AltHistory, "length" | "height" | "complete">;
  /** Types `ticks` wheel reports; up is toward older output. */
  wheel(up: boolean, ticks: number): void;
};

/** One request at a time: wheels up past the known rows, then back down to the newest line. */
export class EarlierOutput {
  private readonly port: EarlierPort;
  private readonly waits: { wheel: number; settle: number };
  private moved = 0;
  private lost = false;
  private notify: (() => void) | null = null;
  private stopped = false;
  running = false;

  constructor(port: EarlierPort, waits = { wheel: WHEEL_WAIT_MS, settle: WHEEL_SETTLE_MS }) { this.port = port; this.waits = waits; }

  /** AltHistory.update's answer for each screen while a request runs. */
  frame(by: number | null): void {
    if (!this.running || by === 0) return;
    if (by === null) this.lost = true; else this.moved += by;
    this.notify?.();
  }

  stop(): void { this.stopped = true; this.notify?.(); }

  /** Resolves when the view is back at the newest line; sets history.complete when there was nothing older. */
  async fetch(rows = EARLIER_ROWS): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.stopped = false;
    const { history } = this.port;
    const goal = history.length + Math.max(rows, history.length);
    // Rows one report moves, the most seen: the last step before either end moves fewer.
    let perTick = 0, up = 0, down = 0, start = false;
    /** Rows moved by one step, counted from 0; null when the new screen did not follow from the last one. */
    const step = async (older: boolean): Promise<number | null> => {
      const ticks = perTick === 0 ? 1 : Math.max(1, Math.min(MAX_TICKS, Math.floor(history.height * STEP_PART / perTick)));
      const by = await this.step(older, ticks);
      if (by !== null) perTick = Math.max(perTick, by / ticks);
      return by;
    };
    try {
      for (let i = 0; i < MAX_STEPS && up < goal && !this.stopped; i += 1) {
        const by = await step(true);
        if (by === 0) start = true;
        if (by === 0 || by === null) break;
        up += by;
      }
      // Back down until a step moves nothing: new output may have come in below.
      const lost = this.lost;
      for (let extra = 0; (up > 0 || lost) && extra < EXTRA_STEPS && !this.stopped;) {
        const by = await step(false);
        if (by === 0) break;
        down += by ?? 0;
        if (down >= up) extra += 1;
      }
      if (start && !this.stopped) history.complete = true;
    } finally {
      this.running = false;
    }
  }

  private async step(older: boolean, ticks: number): Promise<number | null> {
    this.moved = 0;
    this.lost = false;
    this.port.wheel(older, ticks);
    if (!await this.next(this.waits.wheel)) return 0;
    while (!this.stopped && await this.next(this.waits.settle)) { /* another frame of the same scroll */ }
    return this.lost ? null : Math.abs(this.moved);
  }

  private next(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (arrived: boolean) => { clearTimeout(timer); this.notify = null; resolve(arrived); };
      const timer = setTimeout(() => done(false), ms);
      this.notify = () => done(true);
    });
  }
}
