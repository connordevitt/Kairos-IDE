// Phone preferences (Settings > Appearance, KAI-111; Settings > Terminal). Kept in this
// webview's localStorage: they are per-device conveniences, never state the
// Mac needs. The theme uses the token file's switch (theme/tokens.css):
// data-theme on <html> forces light or dark; no attribute follows iOS.
import { DEVICE_TEXT_SIZE_MAX, DEVICE_TEXT_SIZE_MIN } from "@kairos/domain/device-settings";

export type ThemeChoice = "system" | "dark" | "light";

export const THEME_KEY = "kairos.theme";
export const CHECK_GATEWAY_KEY = "kairos.checkGateway";

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function readTheme(store: Storage | null = storage()): ThemeChoice {
  try {
    const saved = store?.getItem(THEME_KEY);
    return saved === "dark" || saved === "light" ? saved : "system";
  } catch {
    return "system";
  }
}

/** Sets <html data-theme> for the choice. */
export function applyTheme(choice: ThemeChoice, root: { dataset: Record<string, string | undefined> } | null = globalThis.document?.documentElement ?? null): void {
  if (root === null) return;
  if (choice === "system") delete root.dataset["theme"];
  else root.dataset["theme"] = choice;
}

export function saveTheme(choice: ThemeChoice, store: Storage | null = storage()): void {
  applyTheme(choice);
  try {
    if (choice === "system") store?.removeItem(THEME_KEY);
    else store?.setItem(THEME_KEY, choice);
  } catch { /* A lost preference only falls back to the iOS appearance. */ }
}

/** The last address an unpaired check used, so the next check needs no retyping. Not a secret. */
export function readCheckGateway(store: Storage | null = storage()): string {
  try { return store?.getItem(CHECK_GATEWAY_KEY) ?? ""; } catch { return ""; }
}

export function saveCheckGateway(origin: string, store: Storage | null = storage()): void {
  try { store?.setItem(CHECK_GATEWAY_KEY, origin); } catch { /* Retyping is the only cost. */ }
}

// Terminal line breaks and text size (KAI-094 lane D round 4, Settings >
// Terminal). Per phone like the theme: the Mac never sees them, and the
// phone never resizes the Mac's terminal for them (terminal-reflow.ts).
// KAI-306: the Mac can show and change them too (mobile/device-settings.ts).
export type LineBreaks = "wrap" | "mac";
export type TerminalPrefs = { lineBreaks: LineBreaks; textSize: number };

export const LINE_BREAKS_KEY = "kairos.terminal.lineBreaks";
export const TEXT_SIZE_KEY = "kairos.terminal.textSize";
export const TEXT_SIZE_MIN = DEVICE_TEXT_SIZE_MIN;
export const TEXT_SIZE_MAX = DEVICE_TEXT_SIZE_MAX;
export const TEXT_SIZE_DEFAULT = 13;
export const DEFAULT_TERMINAL_PREFS: TerminalPrefs = { lineBreaks: "wrap", textSize: TEXT_SIZE_DEFAULT };

export function clampTextSize(value: number): number {
  return Number.isFinite(value) ? Math.min(TEXT_SIZE_MAX, Math.max(TEXT_SIZE_MIN, Math.round(value))) : TEXT_SIZE_DEFAULT;
}

export function readTerminalPrefs(store: Storage | null = storage()): TerminalPrefs {
  try {
    const breaks = store?.getItem(LINE_BREAKS_KEY);
    const size = store?.getItem(TEXT_SIZE_KEY);
    return {
      lineBreaks: breaks === "mac" ? "mac" : "wrap",
      textSize: size == null ? TEXT_SIZE_DEFAULT : clampTextSize(Number(size)),
    };
  } catch {
    return DEFAULT_TERMINAL_PREFS;
  }
}

// The open agent screen follows a change made in Settings at once.
const terminalListeners = new Set<() => void>();
let terminalSnapshot: TerminalPrefs | null = null;

export function saveTerminalPrefs(prefs: TerminalPrefs, store: Storage | null = storage()): void {
  const next = { lineBreaks: prefs.lineBreaks, textSize: clampTextSize(prefs.textSize) };
  try {
    store?.setItem(LINE_BREAKS_KEY, next.lineBreaks);
    store?.setItem(TEXT_SIZE_KEY, String(next.textSize));
  } catch { /* A lost preference only falls back to the default. */ }
  terminalSnapshot = next;
  for (const listener of terminalListeners) listener();
}

/** useSyncExternalStore's pair: a stable snapshot, and change notices. */
export function terminalPrefsSnapshot(): TerminalPrefs {
  terminalSnapshot ??= readTerminalPrefs();
  return terminalSnapshot;
}

export function onTerminalPrefs(listener: () => void): () => void {
  terminalListeners.add(listener);
  return () => { terminalListeners.delete(listener); };
}
