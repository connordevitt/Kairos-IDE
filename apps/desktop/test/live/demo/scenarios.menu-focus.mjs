// KAI-240 (bug 19): after a choice in a menu the keyboard focus is back on the menu's button, unless
// the choice opened a field or dialog that takes it, and the toolbar keeps the focus when it swaps a
// control for another. A failed check fails the scenario.
// Run: node apps/desktop/test/live/demo/screenshot.mjs --scenarios <this file> --out <folder>

const skipTour = { clickText: "Skip" };
const openTask = [{ waitFor: ".sv-tile-head" }, { eval: `document.querySelector(".sv-tile-head").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }))` }, { waitFor: ".sv-back" }];
const wait = (ms) => ({ eval: `new Promise((r) => setTimeout(r, ${ms}))` });

/** Opens the menu at `button`, chooses the item that starts with `label`, and checks where the focus is, at once and later. */
const choose = (button, label, focused) => ({ eval: `(async () => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const name = (el) => el === null || el === document.body ? "the page" : (el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.textContent).trim();
  const trigger = document.querySelector(${JSON.stringify(button)});
  if (trigger === null || trigger.getClientRects().length === 0) throw new Error("no menu button");
  trigger.click();
  await pause(150);
  const item = [...document.querySelectorAll(".fq-menu-item:not(:disabled)")].find((el) => el.querySelector(".fq-menu-label").textContent.startsWith(${JSON.stringify(label)}));
  if (item === undefined) throw new Error("no item, only: " + [...document.querySelectorAll(".fq-menu-label")].map((el) => el.textContent).join(" | "));
  item.focus();
  item.click();
  for (const ms of [50, 600]) {
    await pause(ms);
    if (document.querySelector(".fq-menu") !== null) throw new Error("the menu is still open");
    const want = document.querySelector(${JSON.stringify(focused)});
    if (want === null) throw new Error("what should have the focus is not there");
    if (document.activeElement !== want) throw new Error("the focus is on " + name(document.activeElement) + ", not on " + name(want));
  }
})()` });

const scenario = (name, steps, width = 1440, query = {}) => ({ name: `menu-focus-${name}`, width, colorScheme: "dark", query: { fresh: 1, ...query }, steps: [skipTour, ...steps] });
const VIEW = "[aria-label^='View options']";
const PRIORITY = ".fq-badge.priority";
const TASK = "[aria-label^='More options for ']:not([aria-label^='More options for agent'])";
const PROJECT = "[aria-label^='Project: ']";

/** Narrows the bar step by step and widens it again: the focus never falls back to the page. */
const refit = (button, widths) => ({ eval: `(async () => {
  const bar = document.querySelector(".shell-toolbar");
  document.querySelector(${JSON.stringify(button)}).focus();
  const seen = [];
  for (const width of ${JSON.stringify(widths)}) {
    bar.style.width = width;
    await new Promise((r) => setTimeout(r, 200));
    const on = document.activeElement;
    seen.push((width || "full") + " [" + bar.dataset.fit + "]: " + (on === document.body ? "the page" : (on.getAttribute("aria-label") ?? on.textContent)));
    if (!bar.contains(on)) throw new Error("the bar lost the focus: " + seen.join("; "));
  }
})()` });
const WIDTHS = ["800px", "700px", "600px", "520px", "600px", "700px", "800px", ""];

export const SCENARIOS = [
  scenario("view", [...openTask, wait(300), choose(VIEW, "2 panes", VIEW)]),
  // An agent's Review leaves room for all three mode buttons, so the chosen one stands in for the menu's button.
  scenario("mode", [...openTask, wait(300), choose(".wb-mode-menu button", "Review", ".wb-segmented [aria-checked=true]")], 900, { agent: "working" }),
  // A project's Review docks QChat on the right (KAI-298): the bar stays narrow and the menu's button keeps the focus.
  scenario("mode-project", [...openTask, wait(300), choose(".wb-mode-menu button", "Review", ".wb-mode-menu button")], 900),
  scenario("refit-view", [...openTask, wait(300), refit(VIEW, WIDTHS)]),
  scenario("refit-reset", [...openTask, wait(300), refit("[data-fit-hide=reset]", WIDTHS)]),
  scenario("refit-mode", [...openTask, wait(300), refit(".wb-segmented [aria-checked=true]", WIDTHS)]),
  scenario("priority", [{ waitFor: PRIORITY }, choose(PRIORITY, "Low", PRIORITY)]),
  scenario("rename-task", [{ waitFor: TASK }, choose(TASK, "Rename", ".fq-title-input")]),
  scenario("rename-agent", [{ waitFor: "[aria-label^='More options for agent']" }, choose("[aria-label^='More options for agent']", "Rename agent", "[aria-label='Agent name']")]),
  scenario("new-project", [{ waitFor: PROJECT }, choose(PROJECT, "New", "[placeholder='Project name']")]),
];
