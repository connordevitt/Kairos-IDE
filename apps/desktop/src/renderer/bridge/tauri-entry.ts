/// <reference types="vite/client" />
// Installs the Tauri bridge before the app renders (M13 section 9.3): the
// views' KairosBridge on the Rust relay's commands and channels, with the
// browser-safe KSP client (KAI-078). Outside Tauri (a plain browser on the
// Vite dev server) nothing is installed and main.tsx says so.
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { installHostBridge } from "../bridge.js";
import { createBridge } from "./create.js";
import { kspWeb } from "./ksp-web.js";
import { tauriHost, type RelayMessage, type TauriCore } from "./tauri.js";

/** Probe builds only: report each relay message's arrival type to dev-probe.ts. Compiled out otherwise. */
function tapped(channel: Channel<RelayMessage>): Channel<RelayMessage> {
  const accessor = Object.getOwnPropertyDescriptor(Channel.prototype, "onmessage");
  if (accessor?.set === undefined || accessor.get === undefined) return channel;
  const { get, set } = accessor;
  Object.defineProperty(channel, "onmessage", {
    get: () => get.call(channel),
    set: (handler: (message: RelayMessage) => void) => {
      set.call(channel, (message: RelayMessage) => {
        (globalThis as { __kairosChannelTap?: (message: unknown) => void }).__kairosChannelTap?.(message);
        handler(message);
      });
    },
  });
  return channel;
}

/**
 * Probe builds only: decode every frame ksp_send carries and report its kind
 * (control `req:<type>` or `evt:<type>`, binary `bin:<binType>`) to
 * dev-probe.ts, so a live run can prove what left the webview (M15-C3: 0 input
 * frames without the lease; M16-C4: no request without a cause).
 */
const tappedInvoke: TauriCore["invoke"] = (cmd, args, options) => {
  if (cmd === "ksp_open") {
    // KAI-062: when the renderer opens each KSP connection (the UI-kill run's start point, as SC6's client connect).
    const tap = (globalThis as { __kairosOpenTap?: (event: Record<string, unknown>) => void }).__kairosOpenTap;
    const kind = (args as { kind?: unknown } | undefined)?.kind;
    tap?.({ kind, phase: "start", at: performance.timeOrigin + performance.now() });
    const opened = invoke(cmd, args, options);
    void opened.then(() => tap?.({ kind, phase: "open", at: performance.timeOrigin + performance.now() }), () => tap?.({ kind, phase: "failed", at: performance.timeOrigin + performance.now() }));
    return opened as never;
  }
  if (cmd === "ksp_send" && args instanceof Uint8Array) {
    const tap = (globalThis as { __kairosSendTap?: (kind: string) => void }).__kairosSendTap;
    if (tap !== undefined) {
      try {
        for (const frame of new kspWeb.FrameDecoder().push(args)) {
          if (frame.frameType === kspWeb.FRAME_BINARY) tap(`bin:${kspWeb.parseBinary(frame.body).binType === kspWeb.BIN.input ? "input" : "other"}`);
          else { const msg = kspWeb.parseControlBody(frame.body); tap(`${String(msg?.["kind"])}:${String(msg?.["type"])}`); }
        }
      } catch { tap("undecodable"); }
    }
  }
  return invoke(cmd, args, options);
};

const core: TauriCore = {
  invoke: import.meta.env.VITE_KAIROS_PROBE === "1" ? tappedInvoke : invoke,
  channel: () => import.meta.env.VITE_KAIROS_PROBE === "1" ? tapped(new Channel<RelayMessage>()) : new Channel<RelayMessage>(),
};

/**
 * Which window this webview is (KAI-119): "queue" for the compact queue window, else the
 * workbench. Read from Tauri's injected metadata, no IPC. It only picks the view; Rust gives
 * the queue webview a read-only relay whatever it renders.
 */
export function currentSurface(): "workbench" | "queue" {
  return currentLabel() === "queue" ? "queue" : "workbench";
}

/** This webview's label: "workbench", "workbench-2" (File › New Window, KAI-330), or "queue". */
export function currentLabel(): string | null {
  if (!isTauri()) return null;
  return (globalThis as { __TAURI_INTERNALS__?: { metadata?: { currentWebview?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWebview?.label ?? null;
}

export function installTauriBridge(): boolean {
  if (!isTauri()) return false;
  const bridge = createBridge(tauriHost(core, kspWeb));
  installHostBridge(bridge);
  // The relay also closes this webview's connections on reload (relay rule 6);
  // closing them here first ends leases without waiting for that.
  addEventListener("pagehide", () => bridge.dispose());
  return true;
}
