/// <reference types="vite/client" />
import { createRoot } from "react-dom/client";
import "./styles.js";
import "./theme/appearance-boot.js"; // KAI-127: Settings › Appearance before first paint
import { App, windowIdFor } from "./App.js";
import { currentLabel, currentSurface, installTauriBridge } from "./bridge/tauri-entry.js";
import { hostBridge } from "./bridge.js";
import { CompactQueueApp } from "./queue/CompactQueue.js";
import { startGlassWindow } from "./theme/glass-window.js";

const root = document.getElementById("root");
const start = () => {
  if (!root) return;
  const installed = installTauriBridge();
  const bridge = installed ? hostBridge() : null;
  startGlassWindow(bridge?.windows); // KAI-223: Liquid Glass's native layer, in both windows
  // KAI-119 (outline 3.4): the compact queue window loads this bundle too.
  if (bridge !== null && currentSurface() === "queue") { createRoot(root).render(<CompactQueueApp bridge={bridge} />); return; }
  createRoot(root).render(installed ? <App windowId={windowIdFor(currentLabel())} /> : <div className="pane-empty">Kairos runs inside its desktop app; no bridge is available in this browser.</div>);
};
// Live-run probe (test/live/vite.probe.config.mjs only; compiled out
// otherwise). It loads before the first render so it sees every CSP violation.
if (import.meta.env.VITE_KAIROS_PROBE === "1") void import("./dev-probe.js").finally(start);
else start();
