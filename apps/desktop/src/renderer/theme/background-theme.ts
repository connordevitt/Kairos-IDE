// KAI-131: Settings › Appearance › Background. The app's neutral colors (the window, sidebar,
// cards, chrome, and gray text) come from one background color per appearance. A preset names
// a background for dark and one for light; Custom takes any color for each. Every other neutral
// token is derived from that color in OKLCH: the same lightness steps Kairos's own palette uses
// (theme/tokens.css), in the background's hue, so a blue-gray background gives blue-gray cards
// and text. Accent, status, and semantic colors are left alone.
//
// "Sage" is Kairos's palette as tokens.css writes it, so it emits no CSS at all. Any other
// choice is written as one <style> element whose selectors outrank tokens.css's (doubled
// :root), plus data-background on <html> so the terminal's "Match Kairos" theme (watchAppTheme)
// restyles. Everything here but BackgroundStore's sinks is pure, so node tests drive it.
//
// KAI-223: "Liquid Glass" is Neutral as tinted glass: one window layer (--fq-window) in Neutral's
// background color, at the opacity Settings sets, over a transparent native window
// (theme/glass-window.ts). Nothing else carries the tint: cards and chrome are faint white or
// black steps on it (glassTokens), terminals paint no background, and menus are solid. No blur,
// filter, or text shadow, so it costs one blended window, the same on every platform.

export type Mode = "dark" | "light";
export type BackgroundPresetId =
  | "sage" | "neutral" | "glass" | "graphite" | "slate" | "zinc" | "steel" | "midnight" | "mauve" | "stone" | "sand" | "black";
export type BackgroundChoice = {
  preset: BackgroundPresetId | "custom";
  /** Custom's colors, as #rrggbb; null keeps Sage for that appearance. Kept while a preset is chosen. */
  custom: Record<Mode, string | null>;
  /** KAI-223: Liquid Glass's opacity (GLASS_OPACITY_MIN to 1); absent means GLASS_OPACITY_DEFAULT. Kept while another preset is chosen. */
  glassOpacity?: number;
};

export const DEFAULT_BACKGROUND: BackgroundChoice = { preset: "neutral", custom: { dark: null, light: null } };
export const BACKGROUND_KEY = "kairos.appearance.background";

// ---------------------------------------------------------------- OKLCH

type Lch = { L: number; C: number; h: number };
const HEX = /^#[0-9a-f]{6}$/i;
export const isHex = (value: unknown): value is string => typeof value === "string" && HEX.test(value);

const toLinear = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function hexToOklch(hex: string): Lch {
  const n = [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16)));
  const [r, g, b] = n as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const C = Math.hypot(A, B);
  return { L, C: C < 1e-4 ? 0 : C, h: C < 1e-4 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

function rgbOf({ L, C, h }: Lch): [number, number, number] {
  const A = C * Math.cos((h * Math.PI) / 180);
  const B = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0040720418 * l - 0.7034186147 * m + 1.707612719 * s,
  ];
}

/** OKLCH to #rrggbb. Out-of-gamut colors lose chroma until they fit, so the hue and lightness hold. */
export function oklchToHex(lch: Lch): string {
  const L = Math.min(1, Math.max(0, lch.L));
  let C = Math.max(0, lch.C);
  let rgb = rgbOf({ L, C, h: lch.h });
  for (let i = 0; i < 24 && rgb.some((v) => v < -1e-4 || v > 1 + 1e-4); i += 1) { C *= 0.85; rgb = rgbOf({ L, C, h: lch.h }); }
  return `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, toGamma(Math.min(1, Math.max(0, v))))) * 255).toString(16).padStart(2, "0")).join("")}`;
}

export const rgba = (hex: string, alpha: number) =>
  `rgba(${[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ")}, ${alpha})`;

// ---------------------------------------------------------------- tokens

/** The neutral tokens a background sets, by name without the --fq- prefix. */
export type NeutralTokens = {
  bg: string; chrome: string; "chrome-solid": string; "sidebar-bg": string;
  surface: string; "surface-2": string; "surface-hover": string; "surface-sunken": string;
  text: string; "text-muted": string; "text-faint": string;
  "agent-idle": string; "agent-idle-soft": string; "priority-low": string;
  "status-backlog": string; "status-cancelled": string;
};

/**
 * A background reads as dark below this OKLCH lightness: its text is light and its cards step up.
 * 0.565 is where white and black text have the same contrast (relative luminance about 0.18), so
 * a mid gray gets whichever text reads better.
 */
export const DARK_BELOW = 0.565;
export const isDarkBackground = (hex: string) => hexToOklch(hex).L < DARK_BELOW;

/**
 * Every neutral token for a background. The steps are tokens.css's (measured in OKLCH from
 * #141816 and #eef2f0); the tint is the background's hue at about its chroma, a little stronger
 * on mid grays as Kairos's own are, and capped on text so a saturated background still gives
 * readable, near-gray text. Text lightness moves away from a mid-tone background to keep contrast.
 */
export function neutralTokens(background: string): NeutralTokens {
  const { L, C, h } = hexToOklch(background);
  const dark = L < DARK_BELOW;
  const surfaceC = (k: number) => Math.min(C * k, 0.08);
  const textC = (k: number) => Math.min(C * k, 0.022);
  const at = (l: number, c: number) => oklchToHex({ L: l, C: c, h });
  const tokens = dark
    ? {
      bg: background,
      chromeSolid: at(L + 0.021, surfaceC(1.15)),
      sidebar: at(L + 0.025, surfaceC(1.15)),
      surface: at(L + 0.05, surfaceC(1.12)),
      surface2: at(L + 0.098, surfaceC(1.35)),
      hover: at(L + 0.137, surfaceC(1.48)),
      sunken: at(L + 0.013, surfaceC(1)),
      text: at(Math.max(0.967, L + 0.6), textC(0.56)),
      muted: at(Math.min(0.95, Math.max(0.722, L + 0.47)), textC(1.84)),
      faint: at(Math.min(0.9, Math.max(0.552, L + 0.33)), textC(1.95)),
      backlog: at(Math.min(0.95, Math.max(0.87, L + 0.55)), textC(1.27)),
      cancelled: at(Math.min(0.92, Math.max(0.657, L + 0.42)), textC(1.88)),
    }
    : {
      bg: background,
      chromeSolid: at(L + 0.016, surfaceC(0.82)),
      sidebar: at(L - 0.022, surfaceC(1.34)),
      surface: at(Math.min(1, L + 0.042), L + 0.042 >= 1 ? 0 : surfaceC(0.5)),
      surface2: at(L - 0.019, surfaceC(1.34)),
      hover: at(L - 0.045, surfaceC(1.84)),
      sunken: at(L + 0.013, surfaceC(0.82)),
      text: at(Math.min(0.237, L - 0.55), textC(1.86)),
      muted: at(Math.min(0.5385, L - 0.4), textC(2.86)),
      faint: at(Math.min(0.719, L - 0.22), textC(2.68)),
      backlog: at(Math.min(0.363, L - 0.5), textC(2.52)),
      cancelled: at(Math.min(0.657, L - 0.27), textC(2.74)),
    };
  return {
    bg: tokens.bg,
    chrome: rgba(tokens.chromeSolid, 0.92),
    "chrome-solid": tokens.chromeSolid,
    "sidebar-bg": tokens.sidebar,
    surface: tokens.surface,
    "surface-2": tokens.surface2,
    "surface-hover": tokens.hover,
    "surface-sunken": tokens.sunken,
    text: tokens.text,
    "text-muted": tokens.muted,
    "text-faint": tokens.faint,
    "agent-idle": tokens.muted,
    "agent-idle-soft": rgba(tokens.muted, dark ? 0.14 : 0.12),
    "priority-low": tokens.muted,
    "status-backlog": tokens.backlog,
    "status-cancelled": tokens.cancelled,
  };
}

/** Kairos's own neutral palette (tokens.css), which Sage stands for. Used by the previews only. */
export const SAGE_TOKENS: Readonly<Record<Mode, NeutralTokens>> = {
  dark: {
    bg: "#141816", chrome: "rgba(24, 29, 27, 0.92)", "chrome-solid": "#181d1b", "sidebar-bg": "#191e1c",
    surface: "#1f2422", "surface-2": "#2a302d", "surface-hover": "#333a37", "surface-sunken": "#171b19",
    text: "#f2f5f3", "text-muted": "#9ea8a3", "text-faint": "#6b7570",
    "agent-idle": "#9ea8a3", "agent-idle-soft": "rgba(158, 168, 163, 0.14)", "priority-low": "#9ea8a3",
    "status-backlog": "#cfd6d2", "status-cancelled": "#8a948f",
  },
  light: {
    bg: "#eef2f0", chrome: "rgba(244, 247, 245, 0.92)", "chrome-solid": "#f4f7f5", "sidebar-bg": "#e6ebe8",
    surface: "#ffffff", "surface-2": "#e7ece9", "surface-hover": "#dde4e0", "surface-sunken": "#f3f6f4",
    text: "#1b201d", "text-muted": "#67716c", "text-faint": "#9da7a2",
    "agent-idle": "#67716c", "agent-idle-soft": "rgba(103, 113, 108, 0.12)", "priority-low": "#67716c",
    "status-backlog": "#38403c", "status-cancelled": "#8a948f",
  },
};

// ---------------------------------------------------------------- presets

/** Sage's background lightness in each appearance; most presets keep it and change only the tint. */
const L_DARK = 0.204;
const L_LIGHT = 0.9576;

export type BackgroundPreset = {
  id: BackgroundPresetId; label: string; detail: string; dark: string; light: string;
  /** KAI-223: translucent surfaces over the desktop (glassTokens). */
  glass?: true;
};

const tint = (L: number, C: number, h: number) => oklchToHex({ L, C, h });

/** The presets, in the picker's order: Neutral (default), Sage, Slate, Midnight, and Black and white. */
export const BACKGROUND_PRESETS: readonly BackgroundPreset[] = [
  { id: "neutral", label: "Neutral", detail: "Default pure gray, no tint", dark: tint(L_DARK, 0, 0), light: tint(L_LIGHT, 0, 0) },
  { id: "sage", label: "Sage", detail: "Faint green tint", dark: "#141816", light: "#eef2f0" },
  { id: "slate", label: "Slate", detail: "Blue-gray", dark: tint(L_DARK, 0.014, 255), light: tint(L_LIGHT, 0.009, 255) },
  { id: "midnight", label: "Midnight", detail: "Muted deep midnight; soft cool white in light", dark: tint(0.192, 0.018, 258), light: tint(0.96, 0.006, 255) },
  { id: "black", label: "Black and white", detail: "Almost-black dark gray in dark, white in light", dark: "#0d0d0d", light: "#ffffff" },
];

export const presetById = (id: string): BackgroundPreset | undefined => BACKGROUND_PRESETS.find((p) => p.id === id);

/** The background color a choice gives an appearance; null means Sage (tokens.css as written). */
export function backgroundFor(choice: BackgroundChoice, mode: Mode): string | null {
  if (choice.preset === "custom") return choice.custom[mode];
  if (choice.preset === "sage") return null;
  return presetById(choice.preset)?.[mode] ?? null;
}

/**
 * The neutral tokens a choice gives an appearance, always opaque: Sage's own when it emits none.
 * Color math (the highlight's link color, QChat's orchestrator) reads these.
 */
export function tokensFor(choice: BackgroundChoice, mode: Mode): NeutralTokens {
  const background = backgroundFor(choice, mode);
  return background === null ? SAGE_TOKENS[mode] : neutralTokens(background);
}

// ---------------------------------------------------------------- glass (KAI-223)

export const isGlass = (choice: BackgroundChoice): boolean =>
  choice.preset !== "custom" && presetById(choice.preset)?.glass === true;

/** Liquid Glass's opacity: how much of the window's own gray covers what is behind it. */
export const GLASS_OPACITY_MIN = 0.1;
export const GLASS_OPACITY_DEFAULT = 0.8;
/** The slider's step; clampGlassOpacity rounds to it (1 / 20). */
export const GLASS_OPACITY_STEP = 0.05;

export const clampGlassOpacity = (value: number): number =>
  Math.round(Math.min(1, Math.max(GLASS_OPACITY_MIN, value)) * 20) / 20;

export const glassOpacityOf = (choice: BackgroundChoice): number => choice.glassOpacity ?? GLASS_OPACITY_DEFAULT;

/**
 * `color` as white or black over `background`: the same shade on the solid background, and the
 * same step from it at any opacity, so layers add no tint of their own.
 */
export function stepOver(background: string, color: string): string {
  const sum = (hex: string) => [1, 3, 5].reduce((total, i) => total + parseInt(hex.slice(i, i + 2), 16), 0) / 3;
  const from = sum(background), to = sum(color);
  if (Math.abs(to - from) < 0.5) return "rgba(0, 0, 0, 0)";
  const alpha = to > from ? (to - from) / (255 - from) : (from - to) / from;
  return rgba(to > from ? "#ffffff" : "#000000", Math.round(alpha * 1000) / 1000);
}

export type GlassTokens = {
  /** The neutral tokens with see-through fills; bg and every text color stay opaque. */
  tokens: NeutralTokens;
  /** The one tinted layer, on <body> over the transparent window. */
  window: string;
  /** Menus, sheets, popovers, and sticky bars, which cover text: solid. */
  float: string;
};

export function glassTokens(background: string, opacity = GLASS_OPACITY_DEFAULT): GlassTokens {
  const t = neutralTokens(background);
  const step = (color: string) => stepOver(t.bg, color);
  return {
    tokens: {
      ...t,
      chrome: step(t["chrome-solid"]),
      "sidebar-bg": step(t["sidebar-bg"]),
      surface: step(t.surface),
      "surface-2": step(t["surface-2"]),
      "surface-hover": step(t["surface-hover"]),
      "surface-sunken": step(t["surface-sunken"]),
    },
    window: rgba(t.bg, clampGlassOpacity(opacity)),
    float: t.surface,
  };
}

// ---------------------------------------------------------------- CSS

const declarations = (t: NeutralTokens) =>
  [`color-scheme: ${isDarkBackground(t.bg) ? "dark" : "light"};`,
    ...Object.entries(t).filter(([k]) => k !== "chrome-solid").map(([k, v]) => `--fq-${k}: ${v};`)].join(" ");

/**
 * The stylesheet for a choice, or "" for none (Sage in both). Each appearance gets two rules,
 * scoped so neither reaches the other: the OS appearance unless forced the other way, and the
 * forced one. :root is doubled so they outrank tokens.css's rules whatever the load order.
 * Opaque backgrounds get the same chrome, solid; for glass, every translucent fill turns solid.
 */
export function backgroundCss(choice: BackgroundChoice, styleGlass = false): string {
  const rules: string[] = [];
  const glass = styleGlass || isGlass(choice);
  for (const mode of ["dark", "light"] as const) {
    const background = backgroundFor(choice, mode) ?? SAGE_TOKENS[mode].bg;
    if (!glass && backgroundFor(choice, mode) === null) continue;
    const t = neutralTokens(background);
    const other = mode === "dark" ? "light" : "dark";
    let body = declarations(t);
    let opaque = `--fq-chrome: ${t["chrome-solid"]};`;
    if (glass) {
      const g = glassTokens(background, glassOpacityOf(choice));
      body = `${declarations(g.tokens)} --fq-window: ${g.window}; --fq-glass-float: ${g.float}; --fq-glass-terminal: ${glassOpacityOf(choice)};`;
      opaque = `${opaque} --fq-sidebar-bg: ${t["sidebar-bg"]}; --fq-surface: ${t.surface}; --fq-surface-2: ${t["surface-2"]}; --fq-surface-hover: ${t["surface-hover"]}; --fq-surface-sunken: ${t["surface-sunken"]}; --fq-window: ${t.bg}; --fq-glass-float: ${t.surface}; --fq-glass-terminal: 1;`;
    }
    rules.push(`@media (prefers-color-scheme: ${mode}) { :root:root:not([data-theme="${other}"]) { ${body} } :root:root[data-opaque="on"]:not([data-theme="${other}"]) { ${opaque} } }`);
    rules.push(`:root:root[data-theme="${mode}"] { ${body} }`);
    rules.push(`:root:root[data-opaque="on"][data-theme="${mode}"] { ${opaque} }`);
  }
  return rules.join("\n");
}

/**
 * data-background on <html>: absent for Sage, else the preset, or custom with its colors so a
 * new custom color is a new value. The terminal's watchAppTheme observes it to restyle.
 */
/** data-glass-opacity on <html> while Liquid Glass is chosen, as a percentage: terminals watch it (watchAppTheme). */
export function glassOpacityAttribute(choice: BackgroundChoice): string | null {
  return isGlass(choice) ? String(Math.round(glassOpacityOf(choice) * 100)) : null;
}

export function backgroundAttribute(choice: BackgroundChoice): string | null {
  if (backgroundFor(choice, "dark") === null && backgroundFor(choice, "light") === null) return null;
  if (choice.preset !== "custom") return choice.preset;
  return `custom ${choice.custom.dark ?? "sage"} ${choice.custom.light ?? "sage"}`;
}

// ---------------------------------------------------------------- storage

export function parseBackground(raw: string | null | undefined): BackgroundChoice {
  if (raw === null || raw === undefined || raw === "") return DEFAULT_BACKGROUND;
  try {
    const value = JSON.parse(raw) as { preset?: unknown; custom?: { dark?: unknown; light?: unknown }; glassOpacity?: unknown };
    const preset = value.preset === "custom" || (typeof value.preset === "string" && presetById(value.preset) !== undefined)
      ? value.preset as BackgroundChoice["preset"]
      : value.preset === "glass" ? "neutral" : "neutral";
    const custom = {
      dark: isHex(value.custom?.dark) ? value.custom.dark.toLowerCase() : null,
      light: isHex(value.custom?.light) ? value.custom.light.toLowerCase() : null,
    };
    const opacity = typeof value.glassOpacity === "number" && Number.isFinite(value.glassOpacity)
      ? clampGlassOpacity(value.glassOpacity) : GLASS_OPACITY_DEFAULT;
    return opacity === GLASS_OPACITY_DEFAULT ? { preset, custom } : { preset, custom, glassOpacity: opacity };
  } catch {
    return DEFAULT_BACKGROUND;
  }
}

const isDefault = (c: BackgroundChoice) =>
  c.preset === "neutral" && c.custom.dark === null && c.custom.light === null && glassOpacityOf(c) === GLASS_OPACITY_DEFAULT;
export const sameBackground = (a: BackgroundChoice, b: BackgroundChoice) =>
  a.preset === b.preset && a.custom.dark === b.custom.dark && a.custom.light === b.custom.light && glassOpacityOf(a) === glassOpacityOf(b);

export type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };
export type Root = { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };
/** Writes the stylesheet text; "" clears it. */
export type StyleSink = (css: string) => void;

export function readBackground(storage: Pick<Storage, "getItem"> | null): BackgroundChoice {
  try { return parseBackground(storage?.getItem(BACKGROUND_KEY)); } catch { return DEFAULT_BACKGROUND; }
}

export type BackgroundPatch = { preset?: BackgroundChoice["preset"]; custom?: Partial<Record<Mode, string | null>>; glassOpacity?: number };

/** `current` with the patch's parts changed, checked like a stored choice. */
export function mergeBackground(current: BackgroundChoice, patch: BackgroundPatch): BackgroundChoice {
  return parseBackground(JSON.stringify({
    preset: patch.preset ?? current.preset,
    custom: { ...current.custom, ...patch.custom },
    glassOpacity: patch.glassOpacity ?? glassOpacityOf(current),
  }));
}

/** One observable store per window, like AppearanceStore (appearance-prefs.ts). */
export class BackgroundStore {
  #current: BackgroundChoice;
  #glassStyle = false;
  readonly #listeners = new Set<() => void>();
  readonly #storage: Storage | null;
  readonly #root: Root | null;
  readonly #sink: StyleSink | null;
  constructor(storage: Storage | null, root: Root | null, sink: StyleSink | null) {
    this.#storage = storage;
    this.#root = root;
    this.#sink = sink;
    this.#current = readBackground(storage);
  }
  get current(): BackgroundChoice { return this.#current; }
  get glassStyle(): boolean { return this.#glassStyle; }
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }
  /** Enables or disables the translucent Liquid Glass layer from the Style picker. */
  setGlassStyle(on: boolean): void {
    if (this.#glassStyle === on) return;
    this.#glassStyle = on;
    this.apply();
    this.#notify();
  }
  /** Writes the stylesheet, then the attribute, so the terminal's observer reads the new colors. */
  apply(): void {
    try { this.#sink?.(backgroundCss(this.#current, this.#glassStyle)); } catch { /* No document. */ }
    try {
      const attribute = backgroundAttribute(this.#current);
      if (attribute === null) this.#root?.removeAttribute("data-background");
      else this.#root?.setAttribute("data-background", attribute);
      const opacity = this.#glassStyle ? String(Math.round(glassOpacityOf(this.#current) * 100)) : glassOpacityAttribute(this.#current);
      if (opacity === null) this.#root?.removeAttribute("data-glass-opacity");
      else this.#root?.setAttribute("data-glass-opacity", opacity);
    } catch { /* No document. */ }
  }
  update(patch: BackgroundPatch): void {
    const next = mergeBackground(this.#current, patch);
    if (sameBackground(next, this.#current)) return;
    this.#current = next;
    try {
      if (isDefault(next)) this.#storage?.removeItem(BACKGROUND_KEY);
      else this.#storage?.setItem(BACKGROUND_KEY, JSON.stringify(next));
    } catch { /* Applied for this run only. */ }
    this.apply();
    this.#notify();
  }
  /** Re-reads storage after another window changed it. */
  refresh(): void {
    const next = readBackground(this.#storage);
    if (sameBackground(next, this.#current)) return;
    this.#current = next;
    this.apply();
    this.#notify();
  }
  #notify(): void { for (const listener of this.#listeners) listener(); }
}

/** Writes CSS into the head's <style id={id}>, made on first use and removed when the CSS is empty. */
export function documentSink(id = "kairos-background-theme"): StyleSink | null {
  if (typeof document === "undefined") return null;
  return (css) => {
    let el = document.getElementById(id);
    if (css === "") { el?.remove(); return; }
    if (el === null) {
      el = document.createElement("style");
      el.id = id;
      document.head.appendChild(el);
    }
    if (el.textContent !== css) el.textContent = css;
  };
}

export function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

export function documentRoot(): Root | null {
  try { return typeof document === "undefined" ? null : document.documentElement; } catch { return null; }
}

/** The window's one store. */
export const backgroundPrefs = new BackgroundStore(browserStorage(), documentRoot(), documentSink());
