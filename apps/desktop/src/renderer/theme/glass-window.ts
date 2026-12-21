// KAI-223: keeps the native window see-through or solid in step with Settings › Appearance.
// Liquid Glass (background-theme.ts, preset "glass") needs a transparent native window only while Opaque
// backgrounds is off. data-glass-window="on" on <html> tells glass.css the window is transparent,
// so the window layer turns translucent only after that, and turns opaque before the window
// does. A failed call leaves the window opaque: the theme still reads, just without the desktop.
import { appearancePrefs } from "./appearance-prefs.js";
import { backgroundPrefs, isGlass } from "./background-theme.js";
import { surfaceStylePrefs } from "./surface-style.js";

export const GLASS_WINDOW_ATTRIBUTE = "data-glass-window";

type Store = { subscribe(listener: () => void): () => void };
type Root = { setAttribute(name: string, value: string): void; removeAttribute(name: string): void };

export type GlassWindowDeps = {
  setGlass(on: boolean): Promise<void>;
  /** Whether Settings asks for glass now. */
  wanted(): boolean;
  stores: readonly Store[];
  root: Root | null;
};

/** Starts following the settings; returns the stop function. Calls run one at a time, latest wins. */
export function followGlassWindow(deps: GlassWindowDeps): () => void {
  let applied = false;
  let running = false;
  const sync = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      for (let want = deps.wanted(); want !== applied; want = deps.wanted()) {
        if (!want) deps.root?.removeAttribute(GLASS_WINDOW_ATTRIBUTE);
        try {
          await deps.setGlass(want);
          applied = want;
        } catch {
          // The window stays as it was; with glass wanted and not applied it stays opaque.
          if (!want) applied = false;
          break;
        }
        if (want) deps.root?.setAttribute(GLASS_WINDOW_ATTRIBUTE, "on");
      }
    } finally {
      running = false;
    }
  };
  const unsubscribe = deps.stores.map((store) => store.subscribe(() => { void sync(); }));
  void sync();
  return () => { for (const stop of unsubscribe) stop(); };
}

/** This window's controller, for main.tsx: a no-op on hosts without native windows. */
export function startGlassWindow(windows: { setGlass?(on: boolean): Promise<void> } | undefined): () => void {
  const setGlass = windows?.setGlass?.bind(windows);
  if (setGlass === undefined) return () => {};
  let root: Root | null = null;
  try { root = document.documentElement; } catch { /* No document. */ }
  return followGlassWindow({
    setGlass,
    wanted: () => (surfaceStylePrefs.current === "glass" || isGlass(backgroundPrefs.current)) && !appearancePrefs.current.opaque,
    stores: [backgroundPrefs, surfaceStylePrefs, appearancePrefs],
    root,
  });
}
