// KAI-128: how desktop terminals look. A per-device preference, kept in
// localStorage like the force-DOM switch (terminal-renderer.ts): the color
// theme, the font, the line height, and the cursor. The default theme,
// "Match Kairos", takes its colors from the app's --fq-* tokens
// (theme/tokens.css), with a background a little darker than the app's own,
// and follows light and dark mode. Every open terminal switches at once
// through onAppearanceChange. The DOM is touched only by readAppTokens and
// watchAppTheme; the rest is pure, so node tests drive it.

export type CursorStyle = "block" | "bar" | "underline";
export type ThemeId = "kairos" | "midnight" | "paper" | "contrast"
  | "dracula" | "nord" | "solarized-dark" | "solarized-light" | "gruvbox-dark" | "one-dark" | "tokyo-night";
export type ColorKey = "background" | "foreground" | "cursor" | "selection";

export type TerminalAppearance = {
  theme: ThemeId;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: CursorStyle;
  cursorBlink: boolean;
  /** A plain click on the cursor's line moves the cursor there (terminal-click-cursor.ts). */
  clickMovesCursor: boolean;
  /** Per-color overrides on top of the theme, as #rrggbb; null keeps the theme's color. */
  colors: Record<ColorKey, string | null>;
};

/** The xterm ITheme fields this file sets. */
export type TerminalTheme = {
  background: string; foreground: string; cursor: string; cursorAccent: string;
  selectionBackground: string; selectionInactiveBackground: string;
  black: string; red: string; green: string; yellow: string; blue: string; magenta: string; cyan: string; white: string;
  brightBlack: string; brightRed: string; brightGreen: string; brightYellow: string;
  brightBlue: string; brightMagenta: string; brightCyan: string; brightWhite: string;
};

export const FONT_SIZE_MIN = 9;
export const FONT_SIZE_MAX = 24;
export const LINE_HEIGHT_MIN = 1;
export const LINE_HEIGHT_MAX = 1.6;

/** Menlo first: it is on every Mac and draws the same in the DOM and WebGL renderers. */
export const DEFAULT_FONT_FAMILY = "Menlo, monospace";

export const DEFAULT_APPEARANCE: TerminalAppearance = {
  theme: "kairos",
  fontFamily: DEFAULT_FONT_FAMILY,
  fontSize: 13,
  lineHeight: 1,
  cursorStyle: "block",
  cursorBlink: false,
  clickMovesCursor: true,
  colors: { background: null, foreground: null, cursor: null, selection: null },
};

/** The font menu. `value` is the CSS stack handed to xterm; anything else is a custom family. */
export const FONT_CHOICES: readonly { label: string; value: string }[] = [
  { label: "Menlo", value: DEFAULT_FONT_FAMILY },
  { label: "SF Mono (system)", value: "ui-monospace, \"SF Mono\", Menlo, monospace" },
  { label: "Monaco", value: "Monaco, Menlo, monospace" },
  { label: "Courier New", value: "\"Courier New\", Courier, monospace" },
  { label: "JetBrains Mono", value: "\"JetBrains Mono\", Menlo, monospace" },
  { label: "Fira Code", value: "\"Fira Code\", Menlo, monospace" },
  { label: "Source Code Pro", value: "\"Source Code Pro\", Menlo, monospace" },
  { label: "Cascadia Code", value: "\"Cascadia Code\", Menlo, monospace" },
];

export const THEME_CHOICES: readonly { id: ThemeId; label: string }[] = [
  { id: "kairos", label: "Match Kairos" },
  { id: "midnight", label: "Midnight" },
  { id: "paper", label: "Paper" },
  { id: "contrast", label: "High contrast" },
  { id: "dracula", label: "Dracula" },
  { id: "nord", label: "Nord" },
  { id: "solarized-dark", label: "Solarized Dark" },
  { id: "solarized-light", label: "Solarized Light" },
  { id: "gruvbox-dark", label: "Gruvbox Dark" },
  { id: "one-dark", label: "One Dark" },
  { id: "tokyo-night", label: "Tokyo Night" },
];

/** Measures `text` drawn in a CSS font shorthand; null when nothing can measure (no canvas). */
export type FontMeasure = (font: string) => number | null;

const GENERIC_FAMILIES = new Set(["monospace", "ui-monospace", "serif", "sans-serif", "system-ui", "cursive", "fantasy"]);

function canvasMeasure(): FontMeasure {
  let context: CanvasRenderingContext2D | null = null;
  try { context = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d"); } catch { context = null; }
  return (font) => {
    if (context === null) return null;
    context.font = font;
    return context.measureText("mmmmmmmmmmlli1WW@#").width;
  };
}

/** The first family of a CSS font list, unquoted: the one the person asked for. */
export function primaryFontFamily(stack: string): string {
  return (stack.split(",")[0] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
}

/**
 * Whether the webview can draw the first family of a font list, so the preview
 * and terminals use it rather than the fallback. It draws sample text in that
 * family over each generic family; a family the webview cannot reach measures
 * the same as the generic every time. A FontFace local() probe is not enough:
 * in WKWebView it finds fonts in ~/Library/Fonts that CSS families cannot use
 * (KAI-146). With no canvas, it answers true so the menu stays usable.
 */
export function fontRenders(stack: string, measure: FontMeasure = canvasMeasure()): boolean {
  const family = primaryFontFamily(stack);
  if (family === "" || GENERIC_FAMILIES.has(family.toLowerCase())) return true;
  for (const generic of ["monospace", "serif", "sans-serif"]) {
    const fallback = measure(`40px ${generic}`);
    const chosen = measure(`40px ${JSON.stringify(family)}, ${generic}`);
    if (fallback === null || chosen === null) return true;
    if (Math.abs(chosen - fallback) > 0.01) return true;
  }
  return false;
}

/** The font menu values this webview cannot draw, so the menu can mark them. */
export function unavailableFontChoices(measure: FontMeasure = canvasMeasure()): ReadonlySet<string> {
  return new Set(FONT_CHOICES.filter((choice) => !fontRenders(choice.value, measure)).map((choice) => choice.value));
}

// ---------------------------------------------------------------- colors

const HEX = /^#[0-9a-f]{6}$/i;
export const isHexColor = (value: unknown): value is string => typeof value === "string" && HEX.test(value);

type Rgb = [number, number, number];

/** Parses #rgb, #rrggbb, rgb() and rgba(); null for anything else. */
export function parseColor(text: string): Rgb | null {
  const s = text.trim().toLowerCase();
  let m = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (m !== null) return [parseInt(m[1]! + m[1]!, 16), parseInt(m[2]! + m[2]!, 16), parseInt(m[3]! + m[3]!, 16)];
  m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(s);
  if (m !== null) return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
  m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(s);
  if (m !== null) return [Number(m[1]), Number(m[2]), Number(m[3])].map((v) => Math.max(0, Math.min(255, Math.round(v)))) as Rgb;
  return null;
}

const hex = ([r, g, b]: Rgb): string => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;

/** Moves a color toward black by `amount` (0 to 1). */
export function darken(color: string, amount: number): string {
  const rgb = parseColor(color);
  if (rgb === null) return color;
  return hex(rgb.map((v) => v * (1 - amount)) as Rgb);
}

/** The color with an alpha, as rgba(). */
export function withAlpha(color: string, alpha: number): string {
  const rgb = parseColor(color);
  if (rgb === null) return color;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
export function luminance(color: string): number {
  const rgb = parseColor(color);
  if (rgb === null) return 0;
  const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

type Ansi = Pick<TerminalTheme, "black" | "red" | "green" | "yellow" | "blue" | "magenta" | "cyan" | "white"
  | "brightBlack" | "brightRed" | "brightGreen" | "brightYellow" | "brightBlue" | "brightMagenta" | "brightCyan" | "brightWhite">;

/** The ANSI colors on a dark background: the app's dark status colors (tokens.css), brightened for the bright set. */
const ANSI_DARK: Ansi = {
  black: "#2a302d", red: "#ff6961", green: "#30d158", yellow: "#ffd60a", blue: "#4aa3ff", magenta: "#bf5af2", cyan: "#64d2ff", white: "#cfd6d2",
  brightBlack: "#6b7570", brightRed: "#ff8a82", brightGreen: "#5de07c", brightYellow: "#ffe45c", brightBlue: "#7dbdff", brightMagenta: "#d48af7", brightCyan: "#8fe0ff", brightWhite: "#f2f5f3",
};

/** The ANSI colors on a light background: the app's light status colors, dark enough to read on white. */
const ANSI_LIGHT: Ansi = {
  black: "#1b201d", red: "#d70015", green: "#248a3d", yellow: "#a05a00", blue: "#0066d6", magenta: "#8944ab", cyan: "#0e7c86", white: "#9da7a2",
  brightBlack: "#67716c", brightRed: "#ff3b30", brightGreen: "#2fa84f", brightYellow: "#c77c02", brightBlue: "#007aff", brightMagenta: "#a550c9", brightCyan: "#1597a3", brightWhite: "#38403c",
};

/**
 * The app tokens the "Match Kairos" theme reads. `glass` is Liquid Glass's opacity (KAI-223,
 * --fq-glass-terminal); absent or 1 keeps terminals solid.
 */
export type AppTokens = { bg: string; text: string; accent: string; glass?: number };

/** The app's dark tokens, for when the document is unavailable (tests, a detached view). */
export const FALLBACK_TOKENS: AppTokens = { bg: "#141816", text: "#f2f5f3", accent: "#0a84ff" };

/**
 * How much darker than --fq-bg the terminal is. Subtle step so terminals keep the chosen
 * background theme's hue and brightness instead of crushing dark themes toward black.
 */
export const DARKEN_DARK = 0.06;
export const DARKEN_LIGHT = 0.03;

/** The "Match Kairos" theme for the given app tokens. */
export function kairosTheme(tokens: AppTokens): TerminalTheme {
  const dark = luminance(tokens.bg) < 0.4;
  const background = darken(tokens.bg, dark ? DARKEN_DARK : DARKEN_LIGHT);
  return {
    background,
    foreground: tokens.text,
    cursor: tokens.text,
    cursorAccent: background,
    selectionBackground: withAlpha(tokens.accent, dark ? 0.45 : 0.3),
    selectionInactiveBackground: withAlpha(tokens.accent, dark ? 0.25 : 0.18),
    ...(dark ? ANSI_DARK : ANSI_LIGHT),
  };
}

/** ANSI order: black, red, green, yellow, blue, magenta, cyan, white, then their bright variants. */
function presetTheme(background: string, foreground: string, selection: string,
  ansi: readonly [string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string],
  cursor = foreground): TerminalTheme {
  const [black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] = ansi;
  return {
    background, foreground, cursor, cursorAccent: background,
    selectionBackground: withAlpha(selection, 0.45), selectionInactiveBackground: withAlpha(selection, 0.25),
    black, red, green, yellow, blue, magenta, cyan, white,
    brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite,
  };
}

// Palette sources are recorded in evidence/kai-146/verification.md.
const PRESETS: Record<Exclude<ThemeId, "kairos">, TerminalTheme> = {
  midnight: {
    background: "#0b0e14", foreground: "#d8dee9", cursor: "#d8dee9", cursorAccent: "#0b0e14",
    selectionBackground: "rgba(88, 140, 255, 0.4)", selectionInactiveBackground: "rgba(88, 140, 255, 0.22)", ...ANSI_DARK,
  },
  paper: {
    background: "#fbfaf6", foreground: "#24292f", cursor: "#24292f", cursorAccent: "#fbfaf6",
    selectionBackground: "rgba(0, 122, 255, 0.25)", selectionInactiveBackground: "rgba(0, 122, 255, 0.14)", ...ANSI_LIGHT,
  },
  contrast: {
    background: "#000000", foreground: "#ffffff", cursor: "#ffff00", cursorAccent: "#000000",
    selectionBackground: "rgba(255, 255, 255, 0.45)", selectionInactiveBackground: "rgba(255, 255, 255, 0.25)",
    ...ANSI_DARK, white: "#e6e6e6", brightWhite: "#ffffff",
  },
  dracula: presetTheme("#282a36", "#f8f8f2", "#bd93f9", [
    "#000000", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#bfbfbf",
    "#4d4d4d", "#ff6e67", "#5af78e", "#f4f99d", "#caa9fa", "#ff92d0", "#9aedfe", "#e6e6e6",
  ]),
  nord: presetTheme("#2e3440", "#d8dee9", "#81a1c1", [
    "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
    "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
  ]),
  "solarized-dark": presetTheme("#002b36", "#839496", "#93a1a1", [
    "#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
    "#002b36", "#cb4b16", "#586e75", "#657b83", "#839496", "#6c71c4", "#93a1a1", "#fdf6e3",
  ], "#93a1a1"),
  "solarized-light": presetTheme("#fdf6e3", "#657b83", "#586e75", [
    "#eee8d5", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#073642",
    "#fdf6e3", "#cb4b16", "#93a1a1", "#839496", "#657b83", "#6c71c4", "#586e75", "#002b36",
  ], "#586e75"),
  "gruvbox-dark": presetTheme("#282828", "#ebdbb2", "#a89984", [
    "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
    "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
  ]),
  "one-dark": presetTheme("#282c34", "#abb2bf", "#61afef", [
    "#282c34", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#abb2bf",
    "#5c6370", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#ffffff",
  ], "#61afef"),
  "tokyo-night": presetTheme("#1a1b26", "#c0caf5", "#7aa2f7", [
    "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
    "#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
  ]),
};

/** The xterm theme for an appearance: the chosen theme, then the person's color overrides. */
export function resolveTheme(appearance: TerminalAppearance, tokens: AppTokens): TerminalTheme {
  const base = appearance.theme === "kairos" ? kairosTheme(tokens) : PRESETS[appearance.theme];
  const { background, foreground, cursor, selection } = appearance.colors;
  const theme = { ...base };
  if (background !== null) { theme.background = background; theme.cursorAccent = background; }
  if (foreground !== null) theme.foreground = foreground;
  if (cursor !== null) theme.cursor = cursor;
  if (selection !== null) {
    theme.selectionBackground = withAlpha(selection, 0.45);
    theme.selectionInactiveBackground = withAlpha(selection, 0.25);
  }
  return theme;
}

/** The xterm options an appearance sets. `fontSize` is left out when the host controls it (the phone's follow mode). */
export function terminalOptions(appearance: TerminalAppearance, tokens: AppTokens, opts: { fontSize?: boolean } = {}) {
  const theme = resolveTheme(appearance, tokens);
  const alpha = tokens.glass;
  const glass = alpha !== undefined && alpha < 1;
  // KAI-223: a terminal paints no background, so the window's one tint shows and the slider
  // never restyles it. A light theme in a dark window (or the reverse) keeps its own at that
  // opacity, because its text would not read on the window's gray.
  if (glass) {
    const fits = (luminance(theme.background) < 0.4) === (luminance(tokens.bg) < 0.4);
    theme.background = withAlpha(theme.background, fits ? 0 : alpha);
  }
  return {
    theme,
    // KAI-223: xterm paints a translucent background only with this on; text stays opaque.
    allowTransparency: glass,
    fontFamily: appearance.fontFamily,
    ...(opts.fontSize === false ? {} : { fontSize: appearance.fontSize }),
    lineHeight: appearance.lineHeight,
    cursorStyle: appearance.cursorStyle,
    cursorBlink: appearance.cursorBlink,
    cursorInactiveStyle: "outline" as const,
    // Option-drag selects text even inside an app that turned on mouse reporting (iTerm and Terminal.app do the same).
    macOptionClickForcesSelection: true,
  };
}

// ---------------------------------------------------------------- validation and storage

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** A complete, valid appearance from anything (a stored JSON value, a partial update). */
export function normalizeAppearance(raw: unknown): TerminalAppearance {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_APPEARANCE;
  const num = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  const colors = (typeof r["colors"] === "object" && r["colors"] !== null ? r["colors"] : {}) as Record<string, unknown>;
  const color = (key: ColorKey) => (isHexColor(colors[key]) ? (colors[key] as string).toLowerCase() : null);
  const family = typeof r["fontFamily"] === "string" ? r["fontFamily"].trim().slice(0, 200) : "";
  return {
    theme: THEME_CHOICES.some((t) => t.id === r["theme"]) ? r["theme"] as ThemeId : d.theme,
    // A family with characters that could close the CSS font shorthand is refused.
    fontFamily: family !== "" && !/[;{}<>]/.test(family) ? family : d.fontFamily,
    fontSize: Math.round(clamp(num(r["fontSize"], d.fontSize), FONT_SIZE_MIN, FONT_SIZE_MAX)),
    lineHeight: Math.round(clamp(num(r["lineHeight"], d.lineHeight), LINE_HEIGHT_MIN, LINE_HEIGHT_MAX) * 20) / 20,
    cursorStyle: r["cursorStyle"] === "bar" || r["cursorStyle"] === "underline" || r["cursorStyle"] === "block" ? r["cursorStyle"] : d.cursorStyle,
    cursorBlink: typeof r["cursorBlink"] === "boolean" ? r["cursorBlink"] : d.cursorBlink,
    clickMovesCursor: typeof r["clickMovesCursor"] === "boolean" ? r["clickMovesCursor"] : d.clickMovesCursor,
    colors: { background: color("background"), foreground: color("foreground"), cursor: color("cursor"), selection: color("selection") },
  };
}

export const APPEARANCE_KEY = "kairos.terminal.appearance";
const listeners = new Set<(appearance: TerminalAppearance) => void>();

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function readAppearance(): TerminalAppearance {
  try {
    const text = storage()?.getItem(APPEARANCE_KEY);
    return normalizeAppearance(text ? JSON.parse(text) : null);
  } catch { return normalizeAppearance(null); }
}

/** Merges a change into the saved appearance, saves it, and restyles every open terminal. Returns the result. */
export function writeAppearance(change: Partial<Omit<TerminalAppearance, "colors">> & { colors?: Partial<TerminalAppearance["colors"]> }): TerminalAppearance {
  const current = readAppearance();
  const next = normalizeAppearance({ ...current, ...change, colors: { ...current.colors, ...change.colors } });
  try { storage()?.setItem(APPEARANCE_KEY, JSON.stringify(next)); } catch { /* a per-device convenience; live terminals still switch */ }
  for (const listener of [...listeners]) listener(next);
  return next;
}

/** Back to the defaults. */
export function resetAppearance(): TerminalAppearance {
  try { storage()?.removeItem(APPEARANCE_KEY); } catch { /* as above */ }
  const next = normalizeAppearance(null);
  for (const listener of [...listeners]) listener(next);
  return next;
}

export function onAppearanceChange(listener: (appearance: TerminalAppearance) => void): { dispose(): void } {
  listeners.add(listener);
  return { dispose: () => { listeners.delete(listener); } };
}

// ---------------------------------------------------------------- the app's live theme

/** The app's current tokens, read from the document (tokens.css). */
export function readAppTokens(): AppTokens {
  try {
    const style = globalThis.getComputedStyle?.(document.documentElement);
    if (style === undefined) return FALLBACK_TOKENS;
    const read = (name: string, fallback: string) => {
      const value = style.getPropertyValue(name).trim();
      return value !== "" && parseColor(value) !== null ? value : fallback;
    };
    const tokens: AppTokens = { bg: read("--fq-bg", FALLBACK_TOKENS.bg), text: read("--fq-text", FALLBACK_TOKENS.text), accent: read("--fq-accent", FALLBACK_TOKENS.accent) };
    const glass = Number.parseFloat(style.getPropertyValue("--fq-glass-terminal"));
    if (Number.isFinite(glass) && glass >= 0 && glass < 1) tokens.glass = glass;
    return tokens;
  } catch { return FALLBACK_TOKENS; }
}

/**
 * KAI-176: the phone's terminal colors. The phone has no terminal theme setting, so its
 * terminal, the prompt line inside it, and the Settings sample use "Match Kairos" for the
 * app's light or dark mode (Settings › Appearance). The same tokens give the same object,
 * so a caller can tell a real change from a repeat by identity.
 */
export function followTheme(tokens: AppTokens = readAppTokens()): TerminalTheme {
  const key = `${tokens.bg}|${tokens.text}|${tokens.accent}`;
  if (followCache?.key !== key) followCache = { key, theme: kairosTheme(tokens) };
  return followCache.theme;
}
let followCache: { key: string; theme: TerminalTheme } | null = null;

/** Calls `listener` when the app switches between light and dark: the OS appearance, or a forced data-theme. */
export function watchAppTheme(listener: () => void): { dispose(): void } {
  const disposers: (() => void)[] = [];
  try {
    const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    if (media !== undefined) {
      media.addEventListener("change", listener);
      disposers.push(() => media.removeEventListener("change", listener));
    }
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      const observer = new MutationObserver(listener);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-background", "data-style", "data-glass-opacity", "data-opaque", "data-highlight", "class", "style"] });
      disposers.push(() => observer.disconnect());
    }
  } catch { /* no document: nothing to watch */ }
  return { dispose: () => { for (const dispose of disposers) dispose(); } };
}
