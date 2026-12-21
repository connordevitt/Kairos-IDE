// KAI-131 (the maintainer 2026-12-04): Settings › Appearance › Highlight color, the app's accent. It is the
// blue every surface reads through --fq-accent and its family: primary buttons (the queue's New Agent
// button among them), selection, toggles, links, focus rings, and the "Match Kairos" terminal's
// selection. The agent status colors (Working's blue, and the rest) are not part of it: Accent
// colors (appearance-prefs.ts) sets those.
//
// Blue is tokens.css's own accent and emits nothing. Any other choice is one base color per
// appearance; the link and label color (--fq-accent-text) is the base, moved in OKLCH lightness where
// needed until it reads at 4.5:1 on the window and on cards of the chosen background (background-theme.ts), so the
// sheet is rewritten whenever the background changes. Per device, like the rest of Appearance.
import {
  backgroundPrefs, browserStorage, documentRoot, documentSink, hexToOklch, isHex, oklchToHex, rgba, tokensFor,
  type BackgroundChoice, type Mode, type Root, type Storage, type StyleSink,
} from "./background-theme.js";

export type HighlightPresetId =
  "blue" | "indigo" | "purple" | "pink" | "red" | "orange" | "yellow" | "green" | "teal" | "graphite";
export type HighlightChoice = { preset: HighlightPresetId | "custom"; custom: string | null };

export const DEFAULT_HIGHLIGHT: HighlightChoice = { preset: "blue", custom: null };
export const HIGHLIGHT_KEY = "kairos.appearance.highlight";

export type HighlightPreset = { id: HighlightPresetId; label: string; dark: string; light: string };

/** Apple's system colors, dark and light (Blue's are tokens.css's --fq-accent). */
export const HIGHLIGHT_PRESETS: readonly HighlightPreset[] = [
  { id: "blue", label: "Blue", dark: "#0a84ff", light: "#007aff" },
  { id: "indigo", label: "Indigo", dark: "#5e5ce6", light: "#5856d6" },
  { id: "purple", label: "Purple", dark: "#bf5af2", light: "#af52de" },
  { id: "pink", label: "Pink", dark: "#ff375f", light: "#ff2d55" },
  { id: "red", label: "Red", dark: "#ff453a", light: "#ff3b30" },
  { id: "orange", label: "Orange", dark: "#ff9f0a", light: "#ff9500" },
  { id: "yellow", label: "Yellow", dark: "#ffd60a", light: "#ffcc00" },
  { id: "green", label: "Green", dark: "#30d158", light: "#28cd41" },
  { id: "teal", label: "Teal", dark: "#40c8e0", light: "#30b0c7" },
  { id: "graphite", label: "Graphite", dark: "#8e8e93", light: "#8e8e93" },
];

/** The accent tokens a highlight sets, by name without the --fq- prefix. */
export type HighlightTokens = { accent: string; "accent-text": string; "accent-soft": string; "on-accent": string; "focus-ring": string };

/** tokens.css's own Blue accent tokens, per appearance. */
export const BLUE_TOKENS: Readonly<Record<Mode, HighlightTokens>> = {
  dark: { accent: "#0a84ff", "accent-text": "#4aa3ff", "accent-soft": "rgba(10, 132, 255, 0.18)", "on-accent": "#ffffff", "focus-ring": "0 0 0 1px rgba(10, 132, 255, 0.5)" },
  light: { accent: "#007aff", "accent-text": "#0066d6", "accent-soft": "rgba(0, 122, 255, 0.12)", "on-accent": "#ffffff", "focus-ring": "0 0 0 1px rgba(0, 122, 255, 0.42)" },
};

// ---------------------------------------------------------------- contrast

const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => channel(parseInt(hex.slice(i, i + 2), 16))) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** WCAG contrast ratio of two #rrggbb colors. */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p) as [number, number];
  return (x + 0.05) / (y + 0.05);
}

/** Text on the base color: white where it reads at 3:1 (Apple's own buttons), else near-black. */
export const ON_DARK_TEXT = "#1c1c1e";
const onAccent = (base: string) => (contrast("#ffffff", base) >= 3 ? "#ffffff" : ON_DARK_TEXT);

/** Text contrast the link color must reach on the window and on cards. */
export const TEXT_CONTRAST = 4.5;

/**
 * The accent tokens for a base color on a background. The text color is the base itself where it
 * already reads on both the window and the cards; otherwise it moves lighter (dark) or darker
 * (light) only as far as it must, so a bright hue keeps its color; hue holds, and chroma gives way
 * only where the gamut runs out.
 */
export function highlightTokens(base: string, mode: Mode, surfaces: { bg: string; surface: string }): HighlightTokens {
  const lch = hexToOklch(base);
  const step = mode === "dark" ? 0.01 : -0.01;
  let L = lch.L;
  let text = base;
  while (Math.min(contrast(text, surfaces.bg), contrast(text, surfaces.surface)) < TEXT_CONTRAST) {
    const next = Math.min(1, Math.max(0, L + step));
    if (next === L) break; // White or black already: as far as it goes.
    L = next;
    text = oklchToHex({ ...lch, L });
  }
  return {
    accent: base,
    "accent-text": text,
    "accent-soft": rgba(base, mode === "dark" ? 0.18 : 0.12),
    "on-accent": onAccent(base),
    "focus-ring": `0 0 0 1px ${rgba(base, mode === "dark" ? 0.5 : 0.42)}`,
  };
}

export const highlightPresetById = (id: string): HighlightPreset | undefined => HIGHLIGHT_PRESETS.find((p) => p.id === id);

/** The base color for an appearance, or null for Blue (tokens.css's own). */
export function highlightBase(choice: HighlightChoice, mode: Mode): string | null {
  if (choice.preset === "custom") return choice.custom;
  if (choice.preset === "blue") return null;
  return highlightPresetById(choice.preset)?.[mode] ?? null;
}

/** The tokens in force for a choice on a background: Blue's own, or derived. */
export function highlightTokensFor(choice: HighlightChoice, mode: Mode, background: BackgroundChoice): HighlightTokens {
  const base = highlightBase(choice, mode);
  if (base === null) return BLUE_TOKENS[mode];
  const t = tokensFor(background, mode);
  return highlightTokens(base, mode, { bg: t.bg, surface: t.surface });
}

/** The swatch color a choice shows for an appearance. */
export const highlightSwatch = (choice: HighlightChoice, mode: Mode) => highlightBase(choice, mode) ?? BLUE_TOKENS[mode].accent;

const declarations = (t: HighlightTokens) =>
  Object.entries(t).map(([k, v]) => `--fq-${k}: ${v};`).join(" ");

/**
 * The stylesheet: each appearance's tokens, scoped as the background's are (by the OS appearance
 * unless forced the other way, and by the forced theme), so neither reaches the other.
 */
export function highlightCss(choice: HighlightChoice, background: BackgroundChoice): string {
  const rules: string[] = [];
  for (const mode of ["dark", "light"] as const) {
    if (highlightBase(choice, mode) === null) continue;
    const body = declarations(highlightTokensFor(choice, mode, background));
    const other = mode === "dark" ? "light" : "dark";
    rules.push(`@media (prefers-color-scheme: ${mode}) { :root:root:not([data-theme="${other}"]) { ${body} } }`);
    rules.push(`:root:root[data-theme="${mode}"] { ${body} }`);
  }
  return rules.join("\n");
}

/** data-highlight on <html>: null for Blue, else the preset or the custom color, for the terminal's observer. */
export function highlightAttribute(choice: HighlightChoice): string | null {
  if (choice.preset === "blue" || (choice.preset === "custom" && choice.custom === null)) return null;
  return choice.preset === "custom" ? `custom ${choice.custom}` : choice.preset;
}

// ---------------------------------------------------------------- storage

/** A valid choice from a stored value; anything malformed reads as Blue. Custom without a color is Blue. */
export function parseHighlight(raw: string | null | undefined): HighlightChoice {
  if (typeof raw !== "string" || raw === "") return DEFAULT_HIGHLIGHT;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return DEFAULT_HIGHLIGHT; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return DEFAULT_HIGHLIGHT;
  const r = value as Record<string, unknown>;
  const custom = isHex(r["custom"]) ? (r["custom"] as string).toLowerCase() : null;
  const preset = r["preset"];
  if (preset === "custom") return custom === null ? { preset: "blue", custom: null } : { preset: "custom", custom };
  if (typeof preset === "string" && highlightPresetById(preset) !== undefined) return { preset: preset as HighlightPresetId, custom };
  return DEFAULT_HIGHLIGHT;
}

const isDefault = (c: HighlightChoice) => c.preset === "blue" && c.custom === null;
export const sameHighlight = (a: HighlightChoice, b: HighlightChoice) => a.preset === b.preset && a.custom === b.custom;

export function readHighlight(storage: Pick<Storage, "getItem"> | null): HighlightChoice {
  try { return parseHighlight(storage?.getItem(HIGHLIGHT_KEY)); } catch { return DEFAULT_HIGHLIGHT; }
}

export type HighlightPatch = { preset?: HighlightChoice["preset"]; custom?: string };

/** `current` with the patch's parts changed, checked like a stored choice. */
export const mergeHighlight = (current: HighlightChoice, patch: HighlightPatch): HighlightChoice =>
  parseHighlight(JSON.stringify({ preset: patch.preset ?? current.preset, custom: patch.custom ?? current.custom }));

export class HighlightStore {
  #current: HighlightChoice;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  readonly #sink: StyleSink | null;
  readonly #background: () => BackgroundChoice;
  constructor(storage: Storage | null, root: Root | null, sink: StyleSink | null, background: () => BackgroundChoice) {
    this.#storage = storage;
    this.#root = root;
    this.#sink = sink;
    this.#background = background;
    this.#current = readHighlight(storage);
  }
  get current(): HighlightChoice { return this.#current; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** Writes the stylesheet for the current background, then the attribute. Call again after the background changes. */
  apply(): void {
    try { this.#sink?.(highlightCss(this.#current, this.#background())); } catch { /* No document. */ }
    try {
      const attribute = highlightAttribute(this.#current);
      if (attribute === null) this.#root?.removeAttribute("data-highlight");
      else this.#root?.setAttribute("data-highlight", attribute);
    } catch { /* No document. */ }
  }
  update(patch: HighlightPatch): void {
    const next = mergeHighlight(this.#current, patch);
    if (sameHighlight(next, this.#current)) return;
    this.#current = next;
    try {
      if (isDefault(next)) this.#storage?.removeItem(HIGHLIGHT_KEY);
      else this.#storage?.setItem(HIGHLIGHT_KEY, JSON.stringify(next));
    } catch { /* Applied for this run only. */ }
    this.apply();
    this.#notify();
  }
  /** Re-reads storage after another window changed it. */
  refresh(): void {
    const next = readHighlight(this.#storage);
    if (sameHighlight(next, this.#current)) return;
    this.#current = next;
    this.apply();
    this.#notify();
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

/** The window's one store, reading the window's background. */
export const highlightPrefs = new HighlightStore(browserStorage(), documentRoot(), documentSink("kairos-highlight-color"), () => backgroundPrefs.current);
