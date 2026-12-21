// KAI-231 (the maintainer, 2026-12-16): Settings › Appearance › Task appearance › Style. Minimal and Maximal set the
// task cards, the Supervise panes, and the capacity panel together; changing one of those makes it Custom.
// KAI-334 (the maintainer, 2026-12-21): both styles open cards expanded, so their agents show at startup. Cards open
// compressed only when the user picks Task view: Minimal.
import { densityPrefs, type DensityPrefs } from "../queue/density-prefs.js";
import { viewPrefs, type ViewPrefs, type ViewStyle } from "./view-prefs.js";

export function applyViewStyle(style: ViewStyle): void {
  if (style !== "custom") {
    densityPrefs.update({ layout: style, view: "maximal" });
    viewPrefs.update({ viewStyle: style, supervisePanes: style, capacityPanel: style === "maximal" });
  } else viewPrefs.update({ viewStyle: "custom" });
}

/** One control of a style changed on its own. */
export function customizeView(patch: Partial<DensityPrefs & Pick<ViewPrefs, "supervisePanes" | "capacityPanel">>): void {
  const { layout, view, ...rest } = patch;
  densityPrefs.update({ ...(layout === undefined ? {} : { layout }), ...(view === undefined ? {} : { view }) });
  viewPrefs.update({ ...rest, viewStyle: "custom" });
}
