// The shared Appearance settings (KAI-161): their values and the checks on them. kairosd uses these for
// `settings.update` and for a paired phone's own settings (device-settings.ts), and the apps use the
// same file before they apply a value, so both sides accept exactly the same thing (KAI-306).
// Pure and browser-safe.

export const APPEARANCE_THEMES = ["system", "light", "dark"] as const;
export type AppearanceTheme = (typeof APPEARANCE_THEMES)[number];
export const APPEARANCE_ACCENTS = ["muted", "pastel", "monochrome", "vibrant"] as const;
export type AppearanceAccent = (typeof APPEARANCE_ACCENTS)[number];
export const APPEARANCE_BACKGROUND_PRESETS = ["sage", "neutral", "glass", "graphite", "slate", "zinc", "steel", "midnight", "mauve", "stone", "sand", "black", "custom"] as const;
export type AppearanceBackgroundPreset = (typeof APPEARANCE_BACKGROUND_PRESETS)[number];
export interface AppearanceBackgroundSetting {
  preset: AppearanceBackgroundPreset;
  custom: { dark: string | null; light: string | null };
  glassOpacity?: number;
}
export const APPEARANCE_HIGHLIGHT_PRESETS = ["blue", "indigo", "purple", "pink", "red", "orange", "yellow", "green", "teal", "graphite", "custom"] as const;
export type AppearanceHighlightPreset = (typeof APPEARANCE_HIGHLIGHT_PRESETS)[number];
export interface AppearanceHighlightSetting {
  preset: AppearanceHighlightPreset;
  custom: string | null;
}
export const APPEARANCE_TERMINAL_THEMES = ["kairos", "midnight", "paper", "contrast", "dracula", "nord", "solarized-dark", "solarized-light", "gruvbox-dark", "one-dark", "tokyo-night"] as const;
export type AppearanceTerminalTheme = (typeof APPEARANCE_TERMINAL_THEMES)[number];
export const APPEARANCE_CURSOR_STYLES = ["block", "bar", "underline"] as const;
export type AppearanceCursorStyle = (typeof APPEARANCE_CURSOR_STYLES)[number];
export interface AppearanceTerminalSetting {
  theme: AppearanceTerminalTheme;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  cursorStyle: AppearanceCursorStyle;
  cursorBlink: boolean;
  clickMovesCursor: boolean;
  colors: { background: string | null; foreground: string | null; cursor: string | null; selection: string | null };
}
export const APPEARANCE_VIEW_STYLES = ["minimal", "custom", "maximal"] as const;
export type AppearanceViewStyle = (typeof APPEARANCE_VIEW_STYLES)[number];
export const APPEARANCE_CARD_MODES = ["maximal", "minimal"] as const;
export type AppearanceCardMode = (typeof APPEARANCE_CARD_MODES)[number];

const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const isNullableHex = (value: unknown): boolean => value === null || (typeof value === "string" && HEX_COLOR_PATTERN.test(value));
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function appearanceBackgroundProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return "appearance.background must be an object or null";
  if (!(APPEARANCE_BACKGROUND_PRESETS as readonly unknown[]).includes(value["preset"])) {
    return `appearance.background.preset must be one of ${APPEARANCE_BACKGROUND_PRESETS.join(", ")}`;
  }
  const custom = value["custom"];
  if (!isPlainObject(custom) || !isNullableHex(custom["dark"]) || !isNullableHex(custom["light"])) {
    return "appearance.background.custom must have dark and light #rrggbb colors or null";
  }
  if (value["glassOpacity"] !== undefined && (typeof value["glassOpacity"] !== "number" || !Number.isFinite(value["glassOpacity"]) || value["glassOpacity"] < 0.1 || value["glassOpacity"] > 1)) {
    return "appearance.background.glassOpacity must be a number from 0.1 to 1";
  }
  return null;
}

export function appearanceHighlightProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return "appearance.highlight must be an object or null";
  if (!(APPEARANCE_HIGHLIGHT_PRESETS as readonly unknown[]).includes(value["preset"])) {
    return `appearance.highlight.preset must be one of ${APPEARANCE_HIGHLIGHT_PRESETS.join(", ")}`;
  }
  if (!isNullableHex(value["custom"])) return "appearance.highlight.custom must be a #rrggbb color or null";
  return null;
}

export function appearanceTerminalProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return "appearance.terminal must be an object or null";
  if (!(APPEARANCE_TERMINAL_THEMES as readonly unknown[]).includes(value["theme"])) {
    return `appearance.terminal.theme must be one of ${APPEARANCE_TERMINAL_THEMES.join(", ")}`;
  }
  const font = value["fontFamily"];
  if (typeof font !== "string" || font.trim().length === 0 || font.length > 200 || /[;{}<>]/.test(font)) {
    return "appearance.terminal.fontFamily must be a valid font family string";
  }
  const fontSize = value["fontSize"];
  if (typeof fontSize !== "number" || !Number.isInteger(fontSize) || fontSize < 9 || fontSize > 24) {
    return "appearance.terminal.fontSize must be an integer from 9 to 24";
  }
  const lineHeight = value["lineHeight"];
  if (typeof lineHeight !== "number" || !Number.isFinite(lineHeight) || lineHeight < 1 || lineHeight > 1.6) {
    return "appearance.terminal.lineHeight must be a number from 1 to 1.6";
  }
  if (!(APPEARANCE_CURSOR_STYLES as readonly unknown[]).includes(value["cursorStyle"])) {
    return `appearance.terminal.cursorStyle must be one of ${APPEARANCE_CURSOR_STYLES.join(", ")}`;
  }
  if (typeof value["cursorBlink"] !== "boolean" || typeof value["clickMovesCursor"] !== "boolean") {
    return "appearance.terminal.cursorBlink and clickMovesCursor must be booleans";
  }
  const colors = value["colors"];
  if (!isPlainObject(colors) || !isNullableHex(colors["background"]) || !isNullableHex(colors["foreground"]) || !isNullableHex(colors["cursor"]) || !isNullableHex(colors["selection"])) {
    return "appearance.terminal.colors must have background, foreground, cursor, and selection as #rrggbb or null";
  }
  return null;
}

const oneOf = (key: string, value: unknown, choices: readonly unknown[]): string | null =>
  choices.includes(value) ? null : `${key} must be one of ${choices.join(", ")} or null`;

/** The `appearance.*` keys of CoreSettings, in the order Settings shows them. */
export const APPEARANCE_SETTING_KEYS = [
  "appearance.theme", "appearance.accent", "appearance.opaque", "appearance.background", "appearance.highlight", "appearance.terminal",
  "appearance.view_style", "appearance.task_layout", "appearance.task_view", "appearance.supervise_panes", "appearance.task_notices", "appearance.capacity_panel",
] as const;
export type AppearanceSettingKey = (typeof APPEARANCE_SETTING_KEYS)[number];

/** Why an `appearance.*` value is refused, or null when the key may take it. Null always clears to the default. */
export function appearanceSettingProblem(key: AppearanceSettingKey, value: unknown): string | null {
  if (value === null) return null;
  switch (key) {
    case "appearance.theme": return oneOf(key, value, APPEARANCE_THEMES);
    case "appearance.accent": return oneOf(key, value, APPEARANCE_ACCENTS);
    case "appearance.view_style": return oneOf(key, value, APPEARANCE_VIEW_STYLES);
    case "appearance.task_layout":
    case "appearance.task_view":
    case "appearance.supervise_panes": return oneOf(key, value, APPEARANCE_CARD_MODES);
    case "appearance.background": return appearanceBackgroundProblem(value);
    case "appearance.highlight": return appearanceHighlightProblem(value);
    case "appearance.terminal": return appearanceTerminalProblem(value);
    case "appearance.opaque":
    case "appearance.task_notices":
    case "appearance.capacity_panel": return typeof value === "boolean" ? null : `${key} must be true or false`;
  }
}
