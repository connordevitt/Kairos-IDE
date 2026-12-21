// KAI-307: the board by device (run with `--scenarios`, next to scenarios.mjs). `?nodes=1` puts agents
// on a cluster node and on an offline Mac; see demo-fixtures.mjs.
const check = (expression) => ({ eval: `(() => { if (!(${expression})) throw new Error(${JSON.stringify(expression)}); })()` });
const titles = `[...document.querySelectorAll(".tm-device .tm-column-title")].map((e) => e.textContent).join()`;
const open = [{ clickText: "Skip" }, { click: ".fq-map-views button[title^='Kanban']" }, { waitFor: ".tm-views" }, { click: ".tm-views button[title^='Tasks by device']" }, { waitFor: ".tm-device.kind-node .tm-card" }];
const fits = check(`document.querySelector(".taskmap-header").scrollWidth <= document.querySelector(".taskmap-header").clientWidth`);

export const SCENARIOS = ["dark", "light"].flatMap((colorScheme) => [1440, 1024].map((width) => ({
  name: `devices-${width}-${colorScheme}`, query: { fresh: 1, nodes: 1 }, colorScheme, width,
  steps: [...open, fits, check(`document.querySelector(".tm-search input").clientWidth >= 100`), check(`${titles}.includes("Mac mini,build-2,build-3")`), check(`document.querySelector(".tm-device.offline .tm-device-note").textContent.startsWith("Offline, last seen")`)],
}))).concat([
  { name: "devices-one-mac", query: { fresh: 1 }, steps: [...open.slice(0, -1), { waitFor: ".tm-device.kind-this-mac .tm-card" }] },
]);
