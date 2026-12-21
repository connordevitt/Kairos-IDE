// KAI-191: cluster nodes in New Task and New Agent (run with `--scenarios`, next to scenarios.mjs).
// `?nodes=1` fakes a gateway with SSH nodes; see demo-daemon.mjs.
import { THIS_HOST } from "@kairos/domain/host";

const open = [{ clickText: "Skip" }, { waitFor: "[aria-label='New task']" }, { click: "[aria-label='New task']" }, { waitFor: ".fq-node" }];
const wait = (ms) => ({ eval: `new Promise((r) => setTimeout(r, ${ms}))` });
const pick = (node) => ({ click: `.fq-node[title$='${node}']` });
const show = (selector) => ({ eval: `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "center" })` });
/** Throws in the page, which fails the scenario, unless the expression is true. */
const check = (expression) => ({ eval: `(() => { if (!(${expression})) throw new Error(${JSON.stringify(expression)}); })()` });
const text = (selector) => `document.querySelector(${JSON.stringify(selector)}).textContent`;
const key = (name) => ({ eval: `document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(name)}, bubbles: true, cancelable: true }))` });
const focused = (title) => check(`document.activeElement.title === ${JSON.stringify(title)} && document.activeElement.getAttribute("aria-checked") === "true"`);

/** The click and the look are one step, because the harness waits for requests to settle between steps. */
const pickReading = { eval: `(async () => {
  document.querySelector(".fq-node[title$='build-2']").click();
  await new Promise((r) => setTimeout(r, 300));
  const panel = document.querySelector(".fq-sheet .capacity-panel");
  if (panel.textContent !== "Reading build-2…" || panel.querySelector(".capacity-meter")) throw new Error("the panel reads: " + panel.textContent);
})()` };
const chosen = [...open, pickReading, { waitFor: ".fq-sheet .capacity-node" }, { waitFor: ".fq-node-screen" },
  check(`${text(".fq-sheet .capacity-node")} === "build-2"`), check(`${text(".fq-node-launch")} === "The agent runs on this ${THIS_HOST} and sends its heavy work to build-2."`)];
const overflow = check(`document.querySelector(".fq-sheet").scrollWidth <= document.querySelector(".fq-sheet").clientWidth`);

export const SCENARIOS = ["dark", "light"].flatMap((colorScheme) => [1440, 620].flatMap((width) => {
  const at = { query: { fresh: 1, nodes: 1 }, colorScheme, width };
  const name = `${width === 620 ? "narrow" : "wide"}-${colorScheme}`;
  return [
    { ...at, name: `nodes-panel-${name}`, steps: [...chosen, overflow] },
    { ...at, name: `nodes-box-${name}`, steps: [...chosen, overflow, show(".fq-node-screens")] },
  ];
})).concat([
  { name: "nodes-unreachable", query: { fresh: 1, nodes: 1 }, steps: [...open, pick("build-3"), wait(2_000), check(`${text(".fq-sheet .capacity-panel")} === "Kairos cannot reach build-3 over SSH, so its load is unknown."`), show(".fq-node-screens")] },
  { name: "nodes-shell", query: { fresh: 1, nodes: 1 }, steps: [...chosen, { clickText: "Shell" }, check(`${text(".fq-node-launch")} === "The terminal opens on build-2."`), show(".fq-node-screens")] },
  // Arrow keys cross both levels and wrap past the disabled rows.
  { name: "nodes-keys", query: { fresh: 1, nodes: 1 }, steps: [...open, { eval: `document.querySelector(".fq-device[aria-checked=true]").focus()` },
    key("ArrowDown"), focused("Launch for build-2"), key("ArrowDown"), focused("Launch for build-3"), key("ArrowDown"), focused("Launch on demo-mac"), key("End"), focused("Launch for build-3"), key("ArrowUp"), focused("Launch for build-2"), show(".fq-node-list")] },
  { name: "nodes-open-screen", query: { fresh: 1, nodes: 1 }, steps: [...chosen, { click: "[aria-label='Open screen: ubuntu']" }, wait(500), check(`window.__kairosDemo.opened.join() === "vnc://127.0.0.1:52291"`), show(".fq-node-screens")] },
  // A feed left behind by a changed choice sends nothing more.
  { name: "nodes-switch-back", query: { fresh: 1, nodes: 1 }, steps: [{ eval: `(() => { const ksp = window.__kairosDemo.bridge.ksp; const call = ksp.call; window.__capacity = []; ksp.call = (type, body) => { if (type === "capacity.get") window.__capacity.push(body.node ?? "here"); return call(type, body); }; })()` },
    ...chosen, { click: "[title='Launch on demo-mac']" }, wait(200), { eval: "window.__capacity.length = 0" }, wait(5_000), check(`window.__capacity.length > 0 && !window.__capacity.includes("build-2")`), check(`!document.querySelector(".fq-sheet .capacity-node")`)] },
  { name: "nodes-new-agent", query: { fresh: 1, nodes: 1 }, steps: [{ clickText: "Skip" }, { clickText: "New Agent" }, { waitFor: ".fq-node" }, pick("build-2"), { waitFor: ".fq-sheet .capacity-node" }, { waitFor: ".fq-node-screen" }] },
]);
