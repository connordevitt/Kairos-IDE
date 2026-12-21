// The demo stand-in for bridge/tauri-entry.ts (KAI-091 lane 7). The dev-only
// vite.demo.config.mjs resolves main.tsx's import of that module here, so the
// real entry renders the real App, with its own CSS, against the in-memory
// daemon. URL query parameters pick the scenario (see README.md).
import { kspBrowserRegistry } from "@kairos/ksp/browser/schemas";
import { installHostBridge } from "../../../src/renderer/bridge.js";
import { ControlConnection } from "../../../src/renderer/bridge/control.js";
import { CALLABLE_TYPES } from "../../../src/renderer/bridge/create.js";
import { TerminalViews } from "../../../src/renderer/bridge/terminal.js";
import { viewPrefs } from "../../../src/renderer/shell/view-prefs.js";
import { createDemoBridge, DEMO_MARKER } from "./demo-bridge.mjs";

/** The demo stand-in for tauri-entry's currentSurface (KAI-119): `?surface=queue` renders the compact queue window. */
export function currentSurface(): "workbench" | "queue" {
  return new URLSearchParams(globalThis.location.search).get("surface") === "queue" ? "queue" : "workbench";
}

/** The demo stand-in for tauri-entry's currentLabel (KAI-330): the demo is always the first window. */
export const currentLabel = (): string => currentSurface();

export function installTauriBridge(): boolean {
  const query = new URLSearchParams(globalThis.location.search);
  const still = query.get("live") === "0";
  const warnings: string[] = [];
  const opened: string[] = [];
  const demo = createDemoBridge({
    ControlConnection, TerminalViews, allowlist: CALLABLE_TYPES, registry: kspBrowserRegistry(),
    warn: (message: string) => { warnings.push(message); console.warn(message); },
    daemonState: query.get("daemon") ?? "ready",
    empty: query.get("empty") === "1",
    hostAttention: query.get("host") === "1",
    // KAI-119: `?sessions=30` seeds running agents up to that many live sessions (F3 no-polling check).
    sessions: Number(query.get("sessions") ?? 0),
    // KAI-127: `?tones=1` adds the records behind each status color (green unread turn end and
    // completion, red provider API error).
    tones: query.get("tones") === "1",
    allProject: query.get("allproject") === "1",
    // KAI-203: `?providers=1` gives three agents Claude, Kimi, and Copilot, so the status bar's
    // usage meters (which show the open project's providers) show four.
    providers: query.get("providers") === "1",
    // KAI-195: `?drain=1` owes a drain, so the Drain now notice tops Focus.
    drain: query.get("drain") === "1",
    // KAI-246: `?builds=1` fills the heavy-build queue; with `drain=1`, a pressed drain waits in it.
    builds: query.get("builds") === "1",
    // KAI-191: `?nodes=1` adds SSH nodes behind a gateway, turns the capacity panel on, and records Open screen.
    nodes: query.get("nodes") === "1",
    // KAI-220: `?pause=<ms>` sets how long an agent's Pause takes; `?pause=fail` refuses it.
    pauseMs: Number(query.get("pause") ?? 2_000) || 0,
    pauseFails: query.get("pause") === "fail",
    latencyMs: Number(query.get("latency") ?? 0),
    streamMs: still ? 0 : 150,
    transitionMs: still ? 50 : 900,
  });
  try {
    // A scenario starts from no saved view state; plain reloads keep the layout.
    if (query.get("fresh") === "1") globalThis.localStorage.clear();
    const select = query.get("agent");
    const agentId = select === null ? undefined : (demo.daemon.ids.agents as Record<string, string>)[select];
    // The 1.9a shell restores the selected agent from this key (App.tsx).
    if (agentId !== undefined) globalThis.localStorage.setItem("kairos.selectedAgent", agentId);
    // KAI-128 lane 3: `?schedule=1` defaults the Schedule page to every project so the demo's
    // two projects both draw, and skips the first-run walkthrough so the page is unobstructed.
    if (query.get("nodes") === "1") viewPrefs.update({ capacityPanel: true });
    if (query.get("schedule") === "1") {
      globalThis.localStorage.setItem("kairos.schedule.prefs", JSON.stringify({ rangeHours: 72, allProjects: true, zone: "" }));
      globalThis.localStorage.setItem("kairos.walkthrough.completedAt", new Date().toISOString());
    }
  } catch {
    // Blocked storage only loses the preselection.
  }
  // KAI-128 lane 3: `?schedule=1` mounts the Schedule page over the workbench (lane 4 owns the
  // real mount in App.tsx).
  if (query.get("schedule") === "1") void import("./demo-schedule.js").then((m) => m.mountScheduleDemo());
  (globalThis as { __kairosDemo?: unknown }).__kairosDemo = {
    marker: DEMO_MARKER, ids: demo.daemon.ids, daemon: demo.daemon, bridge: demo.bridge, warnings, opened,
  };
  installHostBridge(query.get("nodes") === "1" ? Object.assign(demo.bridge, { shell: { openExternal: async (target: string) => { opened.push(target); } } }) : demo.bridge);
  addEventListener("pagehide", () => demo.dispose());
  return true;
}
