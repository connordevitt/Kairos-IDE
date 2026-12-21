// KAI-176 / KAI-161: the phone terminal's colors, followed live. Reads the shared (or separate
// phone) TerminalAppearance (theme, color overrides) over the current app tokens, so changing
// Settings > Appearance or Settings > Terminal on either Mac (when synced) or phone recolors
// the terminal, its prompt line, and the Settings preview at once.
import { useSyncExternalStore, type CSSProperties } from "react";
import { onAppearanceChange, readAppTokens, readAppearance, resolveTheme, watchAppTheme, type TerminalTheme } from "../terminal-appearance.js";

let cached: { key: string; theme: TerminalTheme } | null = null;

function currentTheme(): TerminalTheme {
  const appearance = readAppearance();
  const tokens = readAppTokens();
  const key = `${JSON.stringify(appearance)}|${tokens.bg}|${tokens.text}|${tokens.accent}`;
  if (cached?.key !== key) cached = { key, theme: resolveTheme(appearance, tokens) };
  return cached.theme;
}

const subscribe = (notify: () => void) => {
  const watch = watchAppTheme(notify);
  const appearance = onAppearanceChange(notify);
  return () => { watch.dispose(); appearance.dispose(); };
};

export function useTerminalTheme(): TerminalTheme {
  return useSyncExternalStore(subscribe, currentTheme, currentTheme);
}

/** The custom properties mobile.css reads for the terminal's background, text, and dim text. */
export function terminalColorVars(theme: TerminalTheme): CSSProperties {
  return { "--m-term-bg": theme.background, "--m-term-fg": theme.foreground, "--m-term-dim": theme.brightBlack } as CSSProperties;
}
