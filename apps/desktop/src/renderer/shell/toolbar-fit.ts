// KAI-240: keeps the window toolbar on one line. Text widths depend on the system's font and on
// what the bar shows (a task title, the updates pill), so the bar measures itself instead of using
// fixed window widths: while something does not fit, the next step below shortens or hides one
// part. shell.css hides it; a hidden control is in the "⋯" menu (ToolbarMore.tsx).
import { useLayoutEffect, type RefObject } from "react";

/**
 * In order: the Experimental tag, Reset layout, the mode's name (the mode switcher shows it too),
 * Process, the walkthrough, Supervise's counts, the mode switcher as one menu button, the pills as dots,
 * and last (beside an open inspector in a small window) the task's title, with tighter spacing.
 */
export const FIT_STEPS = ["tag", "reset", "title", "process", "help", "counts", "modes", "pills", "compact"] as const;
export type FitStep = (typeof FIT_STEPS)[number];

/**
 * Takes steps in order until the bar fits, then undoes each one that turns out not to be needed,
 * the last taken first (a wide part given up late can leave room for a small one). Every step when
 * the bar never fits.
 */
export function stepsToFit(fits: (steps: readonly FitStep[]) => boolean): readonly FitStep[] {
  const taken = FIT_STEPS.findIndex((_, n) => fits(FIT_STEPS.slice(0, n)));
  if (taken === -1 && !fits(FIT_STEPS)) return FIT_STEPS;
  let steps: readonly FitStep[] = taken === -1 ? FIT_STEPS : FIT_STEPS.slice(0, taken);
  for (const step of [...steps].reverse()) {
    const without = steps.filter((s) => s !== step);
    if (fits(without)) steps = without;
  }
  return steps;
}

/** Parts whose content spills out when they get too little room. */
const SHRINKING = ".sv-summary, .task-badge";
/** Titles that shorten with an ellipsis, and the width a longer one must keep. */
const TITLES = ".sv-task, .task-badge-title";
const TITLE_MIN_PX = 96;

function overflows(bar: HTMLElement): boolean {
  const right = bar.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(bar).paddingRight);
  for (const child of bar.children) {
    // An open menu is a fixed-position child.
    if (!child.classList.contains("fq-menu") && child.getBoundingClientRect().right > right + 0.5) return true;
  }
  return [...bar.querySelectorAll(SHRINKING)].some((el) => el.scrollWidth > el.clientWidth + 1)
    || [...bar.querySelectorAll(TITLES)].some((el) => el.clientWidth < Math.min(TITLE_MIN_PX, el.scrollWidth) - 1);
}

export function fitToolbar(bar: HTMLElement): void {
  const apply = (steps: readonly FitStep[]) => { bar.dataset["fit"] = steps.join(" "); };
  apply(stepsToFit((steps) => { apply(steps); return !overflows(bar); }));
  // The control that had the keyboard focus may be hidden now: the one that stands in for it gets the focus.
  const focused = document.activeElement;
  if (focused === null || !bar.contains(focused) || focused.getClientRects().length > 0) return;
  const within = (selector: string) => focused.closest(selector) !== null;
  const standIn = within(".wb-mode-menu") ? ".wb-segmented [aria-checked=true]" : within(".wb-segmented") ? ".wb-mode-menu button" : within(".toolbar-more") ? "[data-fit-hide=reset]" : ".toolbar-more button";
  bar.querySelector<HTMLElement>(standIn)?.focus({ preventScroll: true });
}

/** Fits the bar before it is first painted, and again when its width, its content or the fonts change. */
export function useToolbarFit(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const bar = ref.current;
    if (bar === null || typeof ResizeObserver === "undefined") return;
    const unmounted = new AbortController();
    const fit = () => { if (!unmounted.signal.aborted) fitToolbar(bar); };
    fit();
    const size = new ResizeObserver(fit);
    // The last step changes the padding, which must not count as a new size.
    size.observe(bar, { box: "border-box" });
    // Trying the steps hides a menu button for a moment, and an open menu inside it could lose the keyboard
    // focus. A menu that closes is a change too, so the bar fits then.
    const content = new MutationObserver(() => { if (bar.querySelector(".fq-menu") === null) fit(); });
    content.observe(bar, { childList: true, characterData: true, subtree: true });
    void document.fonts?.ready.then(fit);
    return () => { unmounted.abort(); size.disconnect(); content.disconnect(); };
  }, [ref]);
}
