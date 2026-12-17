// The PWA's KairosBridge (strategy 6.6): the renderer's interface over the
// gateway WebSocket instead of the Rust relay. ksp.call refuses, locally,
// anything the device's access level (from remote.whoami) does not allow;
// kairosd enforces the same rows, so this only saves a round trip and keeps
// the error message plain.
import type { KspEvent } from "@kairos/ksp/browser";
import { callableTypes } from "./access.js";
import { BridgeError, type DaemonStatus, type KairosBridge, type LoadMessage } from "./bridge-types.js";
import type { OpenConnection } from "./connect.js";
import type { RemoteControl } from "./control.js";
import { openTerminal } from "./terminal.js";
import { remoteHost } from "@kairos/domain/host";

export type { KspEvent };

export type RemoteBridge = KairosBridge & { readonly control: RemoteControl };

/**
 * How long a call made while the link is coming back waits for it (KAI-094
 * lane D round 2). iOS drops the phone's sockets whenever the app leaves the
 * foreground, so a screen that opens during the reconnect (the agent view's
 * agent.get, say) would otherwise fail at once with "Not connected" and,
 * since a resumed link replays events instead of starting a new load, never
 * read again.
 */
export const RECONNECT_WAIT_MS = 15_000;

/** Online, or the link's state once it settles or `waitMs` passes. Nudges a waiting retry. */
async function settledLink(control: RemoteControl, waitMs: number): Promise<RemoteControl["state"]> {
  const link = control.state;
  if (link.state !== "connecting" && link.state !== "reconnecting") return link;
  // Someone is waiting on the Mac now: skip the backoff wait (one attempt; retryNow ignores a running one).
  control.retryNow();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([control.whenOnline(), new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); })]);
  clearTimeout(timer);
  return control.state;
}

function daemonStatus(control: RemoteControl): DaemonStatus {
  const link = control.state;
  if (link.state === "online") return { state: "ready", remediation: null };
  if (link.state === "revoked") return { state: "failed", remediation: `This device's access was removed. Pair again from your ${remoteHost()}.` };
  if (link.state === "reconnecting" && link.unreachable) return { state: "failed", remediation: `Your ${remoteHost()} is unreachable. It may be asleep or off Tailscale.` };
  return { state: "starting", remediation: null };
}

export function createRemoteBridge(control: RemoteControl, open: OpenConnection, options: { reconnectWaitMs?: number } = {}): RemoteBridge {
  const waitMs = options.reconnectWaitMs ?? RECONNECT_WAIT_MS;
  return {
    control,
    daemon: {
      status: async () => daemonStatus(control),
      ensureStarted: async () => { control.retryNow(); await control.whenOnline(); return daemonStatus(control); },
    },
    ksp: {
      call: async (type, body) => {
        const link = await settledLink(control, waitMs);
        if (link.state !== "online") throw new BridgeError("E_DISCONNECTED", `Not connected to your ${remoteHost()}`, true);
        if (!callableTypes(link.whoami.access).has(type)) {
          throw new BridgeError("E_ACCESS_LEVEL", `${type} needs more access than this device has (${link.whoami.access})`);
        }
        if (type === "attention.set" && (body as { op?: unknown }).op !== "acknowledge") {
          // M20 section 4: a device may only acknowledge; raise stays with agents.
          throw new BridgeError("E_ACCESS_LEVEL", "attention.set allows only op acknowledge from a device");
        }
        return control.call(type, body as Record<string, unknown>);
      },
      beginLoad: () => control.beginLoad(),
      onEvent: (listener: (msg: LoadMessage) => void) => control.onEvent(listener),
      openTerminal: (key) => openTerminal(open, key),
    },
    // The desktop's security report covers the Tauri shell; a browser has none.
    security: { report: async () => ({ surface: "remote-web" }) },
  };
}
