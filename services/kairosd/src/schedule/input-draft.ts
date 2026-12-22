// KAI-240: never submit a person's draft. kairosd types a message as a paste and then Enter, so text a
// person left in the agent's input box would be sent with it, as one prompt. Before it types, kairosd
// reads that box off its own copy of the screen. Where it finds no box it knows, what people typed into
// the session since the last Enter decides. It only ever waits: it never deletes or rewrites a draft.

/** A key newer than this may not be on the screen yet, so the delivery waits. */
export const TYPING_SETTLE_MS = 1_000;

const ESC = "\u001b";
/** A sequence cut off at a frame's end is kept up to this length; longer ones are dropped. */
const CARRY_MAX = 4_096;

/** One session's unsent typing, as the lengths of its lines; [0] is an empty box. */
interface Typed {
  at: number;
  lines: number[];
  /** An escape sequence the last frame cut off. */
  carry: string;
  pasting: boolean;
  /** The last key was a backslash (Enter then adds a line in Claude) or a lone Esc. */
  last: "backslash" | "esc" | null;
}

/**
 * What people typed into each session since the last Enter, from the input frames clients send. A
 * guess at the box, not a copy of it (a moved cursor, a completed word and an older session than this
 * kairosd are unknown to it), so it decides only when the screen shows no box. It keeps lengths, never text.
 */
export class TypedInput {
  readonly #typed = new Map<string, Typed>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) { this.#now = now; }

  /** When a person last pressed a key in this session, or null. */
  at(id: string): number | null { return this.#typed.get(id)?.at ?? null; }

  /** Whether text a person typed is probably still unsent. */
  pending(id: string): boolean { return this.#typed.get(id)?.lines.some((n, i) => n > 0 || i > 0) ?? false; }

  forget(id: string): void { this.#typed.delete(id); }

  note(id: string, payload: Uint8Array): void {
    const t = this.#typed.get(id) ?? { at: Number.NEGATIVE_INFINITY, lines: [0], carry: "", pasting: false, last: null };
    // One character per byte: control bytes keep their values, and UTF-8 continuation bytes are skipped below.
    let s = t.carry + Buffer.from(payload).toString("latin1");
    t.carry = "";
    let typed = false;
    const add = (n: number) => { t.lines[t.lines.length - 1]! += n; typed = true; };
    const newline = () => { t.lines.push(0); typed = true; };
    const clear = () => { t.lines = [0]; typed = true; };
    const back = () => { if (t.lines.at(-1)! > 0) t.lines[t.lines.length - 1]! -= 1; else if (t.lines.length > 1) t.lines.pop(); typed = true; };
    /** An earlier prompt or deleted text may now fill the box. */
    const recalled = () => { if (!t.lines.some((n) => n > 0)) add(1); typed = true; };
    const killLine = () => { if (t.lines.length > 1 && t.lines.at(-1) === 0) t.lines.pop(); else t.lines[t.lines.length - 1] = 0; typed = true; };
    while (s !== "") {
      if (t.pasting) {
        const end = s.indexOf(`${ESC}[201~`);
        // The end marker may be split between two frames.
        const keep = end === -1 ? Math.max(0, s.lastIndexOf(ESC) >= s.length - 5 ? s.lastIndexOf(ESC) : s.length) : end;
        for (const c of s.slice(0, keep)) { if (c === "\n" || c === "\r") newline(); else if (c >= " " && !continuation(c)) add(1); }
        if (end === -1) { t.carry = s.slice(keep); break; }
        t.pasting = false;
        s = s.slice(end + 6);
        continue;
      }
      const c = s[0]!;
      if (c !== ESC) {
        s = s.slice(1);
        const before = t.last;
        t.last = c === "\\" ? "backslash" : null;
        if (c === "\r") { if (before === "backslash") newline(); else clear(); }
        // A person's Ctrl+J comes alone and adds a line; text that ends in a line feed is a line a program submits.
        else if (c === "\n") { if (s === "" && payload.length > 1) clear(); else newline(); }
        else if (c === "\u0003") clear();
        else if (c === "\u0015") killLine();
        else if (c === "\u007f" || c === "\b") back();
        else if (c === "\u0010" || c === "\u000e" || c === "\u0012" || c === "\u0019") recalled(); // Ctrl+P, N, R, Y
        else if (c >= " " && !continuation(c)) add(1);
        continue;
      }
      if (s === ESC) { // The Esc key: a terminal sends every longer sequence in one piece. Twice clears the box.
        if (t.last === "esc") { clear(); t.last = null; } else t.last = "esc";
        break;
      }
      const seq = escapeSequence(s);
      if (seq === null) { if (s.length <= CARRY_MAX) t.carry = s; break; }
      s = s.slice(seq.length);
      t.last = null;
      if (seq === `${ESC}[200~`) { t.pasting = true; typed = true; }
      else if (seq === `${ESC}${ESC}`) clear();
      else if (seq === `${ESC}\r` || seq === `${ESC}\n`) newline();
      // oxlint-disable-next-line no-control-regex
      else if (/^\u001b(?:\[|O)[0-9;]*[AB]$/.test(seq)) recalled();
      else {
        // oxlint-disable-next-line no-control-regex
        const key = /^\u001b\[(\d+)(?:;(\d+))?[:\d]*u$/.exec(seq); // The kitty keyboard form.
        if (key !== null) {
          const code = Number(key[1]), mods = Number(key[2] ?? "1") - 1, ctrl = (mods & 4) !== 0;
          if (code === 13) { if (mods === 0) clear(); else newline(); }
          else if (code === 127) back();
          else if (ctrl && code === 99) clear();
          else if (ctrl && code === 117) killLine();
          else if (!ctrl && code >= 32 && code < 57_344) add(1);
        }
      }
    }
    if (typed) t.at = this.#now();
    this.#typed.set(id, t);
  }
}

const continuation = (c: string): boolean => c >= "\u0080" && c < "\u00c0";

/** The escape sequence `s` starts with, or null when the rest of it has not arrived. */
function escapeSequence(s: string): string | null {
  const kind = s[1]!;
  if (kind === "[") {
    for (let i = 2; i < s.length; i += 1) {
      if (s[i]! < "@" || s[i]! > "~") continue;
      const end = i === 2 && s[i] === "M" ? i + 4 : i + 1; // An old-style mouse report: three more bytes.
      return s.length < end ? null : s.slice(0, end);
    }
    return null;
  }
  if (kind === "O") return s.length < 3 ? null : s.slice(0, 3);
  if ("]P_^X".includes(kind)) { // A terminal's answer to a query, ended by BEL or ST.
    const bel = s.indexOf("\u0007"), st = s.indexOf(`${ESC}\\`, 2);
    if (bel === -1 && st === -1) return null;
    return st === -1 || (bel !== -1 && bel < st) ? s.slice(0, bel + 1) : s.slice(0, st + 2);
  }
  return s.slice(0, 2);
}

/** Drops dim text (SGR 2) from a screen's bytes: the hint an empty box shows, never a typed draft. */
export function withoutDim(vt: string): string {
  let dim = false, at = 0, out = "";
  // Text between two control sequences; a cut text leaves its line breaks and cursor moves in place.
  // oxlint-disable-next-line no-control-regex
  for (const m of vt.matchAll(/\u001b\[([0-9;:]*)m/g)) {
    out += dim ? onlyControls(vt.slice(at, m.index)) : vt.slice(at, m.index);
    at = m.index + m[0].length;
    const p = (m[1] === "" ? "0" : m[1]!).split(";");
    for (let i = 0; i < p.length; i += 1) {
      const code = p[i] === "" ? "0" : p[i]!;
      if (code === "38" || code === "48" || code === "58") i += p[i + 1] === "2" ? 4 : p[i + 1] === "5" ? 2 : 0; // A color's own numbers.
      else if (code === "2") dim = true;
      else if (code === "0" || code === "22") dim = false;
    }
  }
  return out + (dim ? onlyControls(vt.slice(at)) : vt.slice(at));
}

// oxlint-disable-next-line no-control-regex
const onlyControls = (text: string): string => (text.match(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b[^[]|[\r\n]/g) ?? []).join("");

/** Rows a box may have: a longer draft scrolls inside it. */
const BOX_ROWS = 60;

/**
 * The text in the agent's input box, "" when it is empty, or null when the screen shows no box of a
 * known shape. `rows` come from `screenLines(withoutDim(screen))`. Shapes, from the real CLIs:
 * - Claude Code 2.1 and Codex 0.177: a "❯" or "›" row between two lines of "─". Claude's "!" row runs
 *   its text as a shell command, so it counts as a draft even when empty.
 * - Ori Code 0.20: the same "❯" row, but its hint is colored, not dim, so `withoutDim` leaves it in.
 * - Kimi Code 2.9: a "│ >" row inside a box of "╭" and "╰".
 */
export function inputBoxText(rows: readonly string[]): string | null {
  const line = (row: string | undefined) => row !== undefined && /^\s*─{4,}/.test(row);
  for (let i = rows.length - 1; i > 0; i -= 1) {
    const ruled = /^\s*([❯›!])(?=\s|$)/.exec(rows[i]!);
    if (ruled !== null && line(rows[i - 1])) {
      const end = rows.slice(i + 1, i + 1 + BOX_ROWS).findIndex(line);
      if (end !== -1) return (ruled[1] === "!" ? "! " : "") + rows.slice(i, i + 1 + end).join("\n").trim().slice(1).trim().replace(/^Ask anything · @ .*$/, "");
    }
    if (/^\s*│ >/.test(rows[i]!) && /^\s*╭─{4,}/.test(rows[i - 1]!)) {
      const end = rows.slice(i + 1, i + 1 + BOX_ROWS).findIndex((row) => /^\s*╰─{4,}/.test(row));
      if (end !== -1) return rows.slice(i, i + 1 + end).map((row) => row.trim().replace(/^│/, "").replace(/│$/, "")).join("\n").trim().slice(1).trim();
    }
  }
  return null;
}

/**
 * Whether the screen asks a question instead of showing an input box: Enter would pick its marked choice.
 * Claude Code and Codex mark it with the input box's own "❯" or "›". Either the choices are numbered
 * ("❯ 2. Opus", with a row 1 or 3), or a line below says what Enter and Esc do ("❯ No, exit").
 * `rows` as for `inputBoxText`; `full` is the same screen with its dim text, where that line may be.
 */
export function showsDialog(rows: readonly string[], full: readonly string[]): boolean {
  if (inputBoxText(rows) !== null) return false;
  const at = rows.findLastIndex((row) => /^[\s│]*[❯›](?=\s|$)/.test(row));
  const marked = /^[\s│]*[❯›]\s*(\S.*)$/.exec(rows[at] ?? "")?.[1];
  if (marked === undefined) return false;
  const number = /^(\d+)\.\s/.exec(marked)?.[1];
  if (number !== undefined && rows.some((row) => {
    const other = /^[\s│]*(\d+)\.\s+\S/.exec(row)?.[1];
    return other !== undefined && Math.abs(Number(other) - Number(number)) === 1;
  })) return true;
  return full.filter((row) => row.trim() !== "").slice(-3).some((row) => /\benter\b.*\besc\b/i.test(row));
}
