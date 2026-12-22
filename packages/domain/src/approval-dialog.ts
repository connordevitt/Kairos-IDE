// ECX-030: recognises a provider's permission dialog on an agent's screen and names the key that
// answers it. Pure: kairosd reads the screen (its own M3 snapshot) and types the key.
//
// It reads the screen, not the agent's status, because a provider version outside Kairos's reviewed
// manifests runs with no hooks: its state stays `running` while a dialog is open (Codex 0.177.4,
// 2026-12-15). Only a dialog whose options are the provider's own permission options counts. A
// question to the user, a plan review, a folder-trust or sign-in prompt is never one of these.
//
// Verified in the real TUIs on 2026-12-15: Claude Code 2.1.348, Codex 0.177.4, Kimi 2.10.0, and (against
// a local API stub) Gemini CLI 0.73.0 and Antigravity CLI 1.5.30 act on an option's digit at once.
// Copilot 1.0.121 comes from recorded sessions; its footer offers only arrows and Enter.

export const APPROVAL_PROVIDERS = ["claude", "codex", "copilot", "gemini", "antigravity", "kimi"] as const;
export type ApprovalProvider = (typeof APPROVAL_PROVIDERS)[number];
export const isApprovalProvider = (value: unknown): value is ApprovalProvider => (APPROVAL_PROVIDERS as readonly unknown[]).includes(value);

/** once: this action only. always: the provider's own "don't ask again" option for this kind of action. */
export const APPROVAL_CHOICES = ["once", "always"] as const;
export type ApprovalChoice = (typeof APPROVAL_CHOICES)[number];

export interface ApprovalDialog {
  /** The dialog's text above its options, borders removed, one entry per row. */
  detail: string[];
  options: string[];
  /** Index of the highlighted option. */
  selected: number;
  once: number;
  /** The "don't ask again" option, or null when the provider offers none here. */
  always: number | null;
  /** Why a bulk approval leaves this one for a person, or null. */
  risk: string | null;
  /** The provider cut the command short on this screen. */
  truncated: boolean;
  /** The dialog's identity text: equal for one dialog redrawn at another width or countdown. */
  identity: string;
}

const OPTION = /^([❯›●▶>]\s*)?(\d)\.\s+(\S.*)$/;
const RULE = /^[─━╌╭╮╰╯┌┐└┘├┤\s]+$/;
const ONCE = /^(?:Yes|Yes, proceed|Yes, just this once|Yes, run command|Yes, accept this change|Yes, allow creation|Allow once|Approve once)(?: \([a-z]\))?$/i;
const DENY = /^(?:No\b|Reject\b)/i;
const ALWAYS = /don['’]t ask again|always allow|remember these|for this session|during this session/i;
/** Options that widen more than this kind of action: never picked as "always". */
const WIDER = /non-workspace access|persist to settings|auto mode|sandbox|future sessions|bypass/i;
/** The text that marks the provider's own permission dialog, searched in the rows above and the options. */
const SIGNATURE: Readonly<Record<ApprovalProvider, RegExp>> = {
  claude: /Do you want to [^?]*\?$/i, // the question is the last text above the options
  codex: /tell Codex what to do differently/i,
  copilot: /tell Copilot what to do differently|Do you want to allow this\?$/i,
  gemini: /No, suggest changes/i,
  antigravity: /(?:Run this command|Accept this file edit|Allow creation of this file)\?$/i,
  kimi: /Approve once.*Reject/i,
};
/** The row a dialog starts at, searched upward from the options; the options' own box rule does not count. */
const START: Readonly<Record<Exclude<ApprovalProvider, "copilot" | "antigravity">, RegExp>> = {
  claude: /^─{8,}$/,
  codex: /^(?:Would you like|Do you want|Allow )/i,
  gemini: /^\?\s/,
  kimi: /^─{8,}$/,
};
/** A selection list that is the agent asking the user something, not asking permission. */
const QUESTION = /Type something|Chat about this/i;
const TRUNCATED = /\[… \d+ lines\]|\d+ more lines|\+\d+ lines|\d+ lines? hidden/;
/**
 * Antigravity's dialogs: the question that ends one and the header that opens it. The header starts in
 * the pane's first column; a command's own rows are indented, but their wrapped ends are not.
 */
const ANTIGRAVITY_DIALOGS: readonly (readonly [question: RegExp, header: RegExp])[] = [
  [/^Run this command\?$/i, /^Requesting permission for:\s*$/],
  [/^Accept this file edit\?$/i, /^Pending edit\s*$/],
  [/^Allow creation of this file\?$/i, /^Create file\s*$/],
];
/** A command dialog's first two rows: this title, then a rule. Its header follows them. */
const COMMAND_TITLE = /^Command\s*$/;
/** Its file row ends with the line counts; a pane too narrow for the path cuts them off unmarked. */
const WHOLE_PATH = /\s[+-]\d+$/;
const MAX_DETAIL_ROWS = 60;
/** Rows allowed under the options: continuation lines, the key hints, a border, a short notice. */
const MAX_FOOTER_ROWS = 8;

const RISKS: readonly (readonly [RegExp, string])[] = [
  [/\brm\s+(?:-\S+\s+)*(?:-[a-z]*r[a-z]*|--recursive)\b/i, "recursive delete"],
  [/\bfind\b.*\s-delete\b/i, "bulk delete"],
  [/\bsudo\b/i, "sudo"],
  [/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/i, "pipes a download to a shell"],
  [/\bdd\b[^|]*\bof=|\bmkfs\b|\bdiskutil\s+erase/i, "raw disk write"],
  [/\bgit\b.*\bpush\b.*(?:\s--force\b|\s--force-with-lease\b|\s-f\b|\s--delete\b|\s--mirror\b)/i, "force push or remote delete"],
  [/\bgit\b.*\b(?:reset\s+--hard|clean\s+-\S*f)/i, "discards local work"],
  [/\bgh\s+repo\s+delete\b/i, "deletes a repository"],
  [/\bdrop\s+(?:table|database|schema)\b/i, "drops a database object"],
];

/** A row without its box sides and padding. */
const bare = (row: string): string => row.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "");
const flat = (rows: readonly string[]): string => rows.join(" ").replace(/\s+/g, " ").trim();

function riskOf(provider: ApprovalProvider, detail: readonly string[]): string | null {
  // A pane wraps a command anywhere, so each pattern is tried with the rows joined both ways.
  const texts = [flat(detail), detail.join("").replace(/\s+/g, " ")];
  // Claude asks under bypass only when its own check fails, and says why.
  if (provider === "claude" && texts.some((text) => /Dangerous \S+ operation|can['’]t rule out a ?dangerous/i.test(text))) return "Claude flags it as a dangerous removal";
  for (const [pattern, label] of RISKS) if (texts.some((text) => pattern.test(text))) return label;
  return null;
}

/** The permission dialog that ends `rows` (an agent's screen, top to bottom), or null. */
export function parseApprovalDialog(provider: string, rows: readonly string[]): ApprovalDialog | null {
  if (!isApprovalProvider(provider)) return null;
  const screen = rows.map(bare);
  // The last option list: the rows from the last "1." on.
  let first = -1;
  for (let i = screen.length - 1; i >= 0 && first < 0; i -= 1) if (OPTION.exec(screen[i]!)?.[2] === "1") first = i;
  if (first < 0) return null;
  const options: string[] = [];
  let selected = -1;
  let footer = 0;
  let ended = false;
  for (const row of screen.slice(first)) {
    const match = ended ? null : OPTION.exec(row);
    if (match !== null) {
      if (Number(match[2]) !== options.length + 1) return null;
      if (match[1] !== undefined) {
        if (selected >= 0) return null;
        selected = options.length;
      }
      options.push(match[3]!.trim());
      continue;
    }
    if (row === "" || RULE.test(row)) {
      // A border or a gap after the last option ends the list; Codex and Copilot leave none inside it.
      if (options.length > 1 && options.some((o) => DENY.test(o))) ended = true;
      continue;
    }
    // An input prompt below the list: this is old output, not an open dialog.
    if (/^[❯›>](?:\s|$)/.test(row)) return null;
    if (ended || /\besc\b.*\bcancel\b|↑\/↓|press enter|tab to amend|more lines$/i.test(row)) {
      ended = true;
      footer += 1;
      if (footer > MAX_FOOTER_ROWS) return null;
    } else {
      options[options.length - 1] += ` ${row}`;
    }
  }
  if (selected < 0 || options.length < 2) return null;
  const once = options.findIndex((o) => ONCE.test(o));
  if (once < 0 || !options.some((o) => DENY.test(o))) return null;
  // Copilot frames its whole dialog; the command's inner box opens further right than that frame.
  const side = rows[first]!.search(/[│┃]/);
  let last = first - 1;
  while (last > 0 && (screen[last] === "" || RULE.test(screen[last]!))) last -= 1;
  const header = provider === "antigravity" ? ANTIGRAVITY_DIALOGS.find(([question]) => question.test(screen[last] ?? ""))?.[1] : undefined;
  const titled = (i: number): boolean => {
    const above = rows.slice(0, i).filter((row) => row.trim() !== "").slice(-2);
    return header !== ANTIGRAVITY_DIALOGS[0]![1] || (above.length === 2 && COMMAND_TITLE.test(above[0]!) && RULE.test(bare(above[1]!)));
  };
  const starts = (i: number): boolean => (provider === "copilot" ? side >= 0 && rows[i]![side] === "╭" : provider === "antigravity" ? header?.test(rows[i]!) === true && titled(i) : START[provider].test(screen[i]!));
  const highest = Math.max(0, first - MAX_DETAIL_ROWS);
  let top = -1;
  // Antigravity takes the highest header: the dialog's own is above anything its command could fake.
  for (let i = first - 1; i >= highest && (top < 0 || provider === "antigravity"); i -= 1) if (starts(i)) top = i;
  const found = top >= 0;
  if (!found) top = highest;
  const detail = screen.slice(top, first).filter((row) => row !== "" && !RULE.test(row));
  const above = flat(detail);
  const labels = flat(options);
  if (QUESTION.test(labels) || !(SIGNATURE[provider].test(above) || (provider !== "claude" && SIGNATURE[provider].test(labels)))) return null;
  const always = options.findIndex((o, i) => i !== once && !DENY.test(o) && ALWAYS.test(o) && !WIDER.test(o));
  const truncated = TRUNCATED.test(flat(screen.slice(top))) || (provider === "antigravity" && (!found || (screen[last] !== "Run this command?" && !WHOLE_PATH.test(detail[1] ?? ""))));
  return {
    detail, options, selected, once,
    always: always < 0 ? null : always,
    // Antigravity hides all but four rows of a command, so a risk can be among the rows nobody saw.
    risk: riskOf(provider, detail) ?? (provider === "antigravity" && truncated ? "part of it is hidden on the agent's screen" : null),
    truncated,
    // The countdown ("in 1:40") ticks while the dialog stays the same.
    identity: `${above}\n${labels}`.replace(/\bin \d+:\d\d\b/g, "").replace(/\s+/g, ""),
  };
}

/** A non-permission interactive choice menu on an agent's screen (e.g. Claude's resume-from-summary prompt). */
export interface ChoiceDialog {
  /** The dialog's text above its options, borders removed, one entry per row. */
  detail: string[];
  options: string[];
  /** Index of the highlighted option. */
  selected: number;
  /** Whether the dialog advertises Esc to cancel. */
  cancelable: boolean;
}

const CHOICE_FOOTER = /\b(?:enter|return) to (?:confirm|select)\b|\besc to cancel\b|↑\/↓ to navigate|\bselect an option\b/i;
const CHOICE_STOP = /^[─━╌╭╮╰╯┌┐└┘├┤]{8,}$|^[⏺●•✦❯›>]\s/;

/**
 * Recognises an open non-permission numbered choice menu at the bottom of `rows` (such as Claude
 * Code's "This session is … old … Resume from summary" or exit-task confirmation menus). Kept
 * separate from `parseApprovalDialog` so automated/remote approvals never treat a choice menu as a
 * permission prompt, while Chat view can render it and refuse to send a typed prompt as Enter.
 */
export function parseChoiceDialog(provider: string, rows: readonly string[]): ChoiceDialog | null {
  if (!isApprovalProvider(provider) || parseApprovalDialog(provider, rows) !== null) return null;
  const screen = rows.map(bare);
  let first = -1;
  for (let i = screen.length - 1; i >= 0 && first < 0; i -= 1) if (OPTION.exec(screen[i]!)?.[2] === "1") first = i;
  if (first < 0) return null;
  const options: string[] = [];
  let selected = -1;
  let footer = 0;
  let ended = false;
  let hasMenuFooter = false;
  let cancelable = false;
  for (const row of screen.slice(first)) {
    const match = ended ? null : OPTION.exec(row);
    if (match !== null) {
      if (Number(match[2]) !== options.length + 1) return null;
      if (match[1] !== undefined) {
        if (selected >= 0) return null;
        selected = options.length;
      }
      options.push(match[3]!.trim());
      continue;
    }
    if (row === "" || RULE.test(row)) {
      if (options.length > 1) ended = true;
      continue;
    }
    // An input prompt below the list: this is old output, not an open dialog.
    if (/^[❯›>](?:\s|$)/.test(row)) return null;
    if (CHOICE_FOOTER.test(row)) {
      hasMenuFooter = true;
      if (/\besc to cancel\b/i.test(row)) cancelable = true;
      ended = true;
      footer += 1;
      if (footer > MAX_FOOTER_ROWS) return null;
      continue;
    }
    if (ended) {
      footer += 1;
      if (footer > MAX_FOOTER_ROWS) return null;
    } else {
      options[options.length - 1] += ` ${row}`;
    }
  }
  if (!hasMenuFooter || selected < 0 || options.length < 2) return null;
  const highest = Math.max(0, first - MAX_DETAIL_ROWS);
  let top = first;
  for (let i = first - 1; i >= highest; i -= 1) {
    if (CHOICE_STOP.test(screen[i]!)) { top = i + 1; break; }
    top = i;
  }
  const detail = screen.slice(top, first).filter((row) => row !== "" && !RULE.test(row));
  return { detail, options, selected, cancelable };
}

/** The frames to type, in order, to pick option `index` (0-based) in a choice dialog. */
export function choiceKeys(_provider: ApprovalProvider, dialog: ChoiceDialog, index: number): string[] | null {
  if (index < 0 || index >= dialog.options.length) return null;
  const step = index > dialog.selected ? "\u001b[B" : "\u001b[A";
  return [...Array.from({ length: Math.abs(index - dialog.selected) }, () => step), "\r"];
}

/** The frames to type, in order, to take `choice`; null when the dialog does not offer it. */
export function approvalKeys(provider: ApprovalProvider, dialog: ApprovalDialog, choice: ApprovalChoice): string[] | null {
  const target = choice === "once" ? dialog.once : dialog.always;
  if (target === null) return null;
  if (provider !== "copilot") return [String(target + 1)];
  const step = target > dialog.selected ? "\u001b[B" : "\u001b[A";
  return [...Array.from({ length: Math.abs(target - dialog.selected) }, () => step), "\r"];
}
