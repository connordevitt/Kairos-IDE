// KAI-306: whose appearance the Appearance cards edit. By default this window's own stores, applied at
// once. Inside an <AppearanceEditing.Provider> they show and change another device's values instead:
// another Mac's settings.json, or a paired phone's record. The cards themselves stay the same.
import { createContext, useContext, useSyncExternalStore } from "react";
import { densityPrefs, type DensityPrefs } from "../queue/density-prefs.js";
import { viewPrefs, type ViewPrefs, type ViewStyle } from "../shell/view-prefs.js";
import { applyViewStyle, customizeView } from "../shell/view-style.js";
import { appearancePrefs, type AppearancePrefs } from "../theme/appearance-prefs.js";
import type { AppearanceSnapshot } from "../theme/appearance-sync.js";
import { backgroundPrefs, mergeBackground, type BackgroundChoice, type BackgroundPatch } from "../theme/background-theme.js";
import { highlightPrefs, mergeHighlight, type HighlightChoice, type HighlightPatch } from "../theme/highlight-color.js";

export interface AppearanceEditor {
  /** The device's name, for the cards that name it. */
  device: string;
  value: AppearanceSnapshot;
  change(next: AppearanceSnapshot): void;
}

/** Null: this window's own appearance. */
export const AppearanceEditing = createContext<AppearanceEditor | null>(null);
export const useAppearanceEditor = (): AppearanceEditor | null => useContext(AppearanceEditing);

type Store<T> = { current: T; subscribe(listener: () => void): () => void };
function useStore<T>(store: Store<T>): T {
  const read = () => store.current;
  return useSyncExternalStore((listener) => store.subscribe(listener), read, read);
}

export function useAppearanceChoice(): [AppearancePrefs, (patch: Partial<AppearancePrefs>) => void] {
  const editor = useAppearanceEditor();
  const local = useStore<AppearancePrefs>(appearancePrefs);
  if (editor === null) return [local, (patch) => appearancePrefs.update(patch)];
  return [editor.value, (patch) => editor.change({ ...editor.value, ...patch })];
}

export function useBackgroundChoice(): [BackgroundChoice, (patch: BackgroundPatch) => void] {
  const editor = useAppearanceEditor();
  const local = useStore<BackgroundChoice>(backgroundPrefs);
  if (editor === null) return [local, (patch) => backgroundPrefs.update(patch)];
  return [editor.value.background, (patch) => editor.change({ ...editor.value, background: mergeBackground(editor.value.background, patch) })];
}

export function useHighlightChoice(): [HighlightChoice, (patch: HighlightPatch) => void] {
  const editor = useAppearanceEditor();
  const local = useStore<HighlightChoice>(highlightPrefs);
  if (editor === null) return [local, (patch) => highlightPrefs.update(patch)];
  return [editor.value.highlight, (patch) => editor.change({ ...editor.value, highlight: mergeHighlight(editor.value.highlight, patch) })];
}

export type CardsChoice = Pick<AppearanceSnapshot, "viewStyle" | "taskLayout" | "taskView" | "supervisePanes" | "taskNotices" | "capacityPanel">;
export interface CardsActions {
  style(style: ViewStyle): void;
  /** One control of a style changed on its own, which makes the style Custom. */
  customize(patch: Partial<DensityPrefs & Pick<ViewPrefs, "supervisePanes" | "capacityPanel">>): void;
  notices(on: boolean): void;
}

/** What shell/view-style.ts does to this window's stores, on another device's values. */
export function styledSnapshot(value: AppearanceSnapshot, style: ViewStyle): AppearanceSnapshot {
  if (style === "custom") return { ...value, viewStyle: "custom" };
  return { ...value, viewStyle: style, taskLayout: style, taskView: "maximal", supervisePanes: style, capacityPanel: style === "maximal" };
}

export function useCardsChoice(): [CardsChoice, CardsActions] {
  const editor = useAppearanceEditor();
  const density = useStore<DensityPrefs>(densityPrefs);
  const view = useStore<ViewPrefs>(viewPrefs);
  if (editor === null) {
    return [
      { viewStyle: view.viewStyle, taskLayout: density.layout, taskView: density.view, supervisePanes: view.supervisePanes, taskNotices: view.taskNotices, capacityPanel: view.capacityPanel },
      { style: applyViewStyle, customize: customizeView, notices: (taskNotices) => viewPrefs.update({ taskNotices }) },
    ];
  }
  const { value, change } = editor;
  return [value, {
    style: (style) => change(styledSnapshot(value, style)),
    customize: ({ layout, view: taskView, ...rest }) => change({
      ...value, ...rest, viewStyle: "custom",
      ...(layout === undefined ? {} : { taskLayout: layout }), ...(taskView === undefined ? {} : { taskView }),
    }),
    notices: (taskNotices) => change({ ...value, taskNotices }),
  }];
}
