// KAI-127 lane 2: applies Settings › Appearance before the first render, in every window this
// bundle loads (the workbench and the compact queue), and follows a change made in another
// window: localStorage's storage event fires in the windows that did not write it.
// KAI-131: the background colors (background-theme.ts) and the highlight color (highlight-color.ts)
// apply and follow the same way; the highlight's link color is fitted to the background, so it is
// rewritten whenever the background changes.
import { appearancePrefs } from "./appearance-prefs.js";
import { backgroundPrefs } from "./background-theme.js";
import { highlightPrefs } from "./highlight-color.js";
import { surfaceStylePrefs } from "./surface-style.js";

appearancePrefs.apply();
surfaceStylePrefs.apply();
backgroundPrefs.setGlassStyle(surfaceStylePrefs.current === "glass");
backgroundPrefs.apply();
highlightPrefs.apply();
surfaceStylePrefs.subscribe(() => backgroundPrefs.setGlassStyle(surfaceStylePrefs.current === "glass"));
backgroundPrefs.subscribe(() => highlightPrefs.apply());
try {
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key.startsWith("kairos.appearance")) {
      appearancePrefs.refresh();
      surfaceStylePrefs.refresh();
      backgroundPrefs.refresh();
      highlightPrefs.refresh();
    }
  });
} catch { /* No window: nothing to follow. */ }
