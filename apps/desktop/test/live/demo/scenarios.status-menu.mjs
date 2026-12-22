// KAI-335: the status in an agent's pane, and in a Supervise pane, opens the agent's menu.
// Run: node apps/desktop/test/live/demo/screenshot.mjs --scenarios <this file> --out <folder>
const skipTour = { clickText: "Skip" };
const wait = (ms) => ({ eval: `new Promise((r) => setTimeout(r, ${ms}))` });
/** Clicks the status and checks that the whole menu is on top, inside the window, with the actions in it. */
const open = (selector) => ({ eval: `(async () => {
  const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.getClientRects().length > 0);
  if (button === undefined) throw new Error("no status button");
  button.click();
  await new Promise((r) => setTimeout(r, 200));
  const menu = document.querySelector(".fq-menu");
  if (menu === null) throw new Error("no menu");
  const labels = [...menu.querySelectorAll(".fq-menu-label")].map((el) => el.textContent);
  for (const label of ["Agent done", "Archive agent"]) if (!labels.includes(label)) throw new Error("no " + label + ", only: " + labels.join(" | "));
  const box = menu.getBoundingClientRect();
  if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) throw new Error("the menu leaves the window");
  for (const y of [box.top + 8, box.bottom - 8]) if (!menu.contains(document.elementFromPoint(box.left + 20, y))) throw new Error("something covers the menu");
})()` });
const choose = (label) => ({ eval: `(() => { const item = [...document.querySelectorAll(".fq-menu-item")].find((el) => el.textContent === ${JSON.stringify(label)}); if (item === undefined) throw new Error("no item"); item.click(); })()` });
const scenario = (name, steps, query = {}) => ({ name: `status-menu-${name}`, width: 1440, colorScheme: "dark", query: { fresh: 1, ...query }, steps: [skipTour, ...steps] });
const inReview = [{ agent: "working" }, { clickText: "Review" }];
const openSettings = { eval: "window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', metaKey: true, bubbles: true, cancelable: true }))" };
const PANE = ".status-line[aria-haspopup=menu]";
const TILE = ".sv-status[aria-haspopup=menu], .sv-state[aria-haspopup=menu]";

export const SCENARIOS = [
  scenario("pane", [...inReview, { waitFor: PANE }, wait(300), open(PANE)]),
  scenario("pane-confirm", [...inReview, { waitFor: PANE }, wait(300), open(PANE), choose("Archive agent"), { waitFor: ".header .fq-confirm" }]),
  scenario("supervise", [{ waitFor: TILE }, wait(300), open(TILE)]),
  scenario("supervise-minimal", [openSettings, { clickText: "Appearance" }, { click: "[aria-label='Supervise panes'] [role=radio]:nth-child(2)" }, { click: ".settings-back" }, { waitFor: TILE }, wait(300), open(".sv-state[aria-haspopup=menu]")]),
];
