// KAI-191 (M12 section 13): what the sheet reads from a cluster node it has selected, and Open screen.
// `node.status` is one SSH round trip, read when the node is selected and on Refresh, never on a timer.
// `node.screen.open` holds an SSH tunnel on this Mac's loopback; the desktop shell then opens its
// `vnc://127.0.0.1:<port>` in Screen Sharing, and refuses any other address.
import type { KairosBridge } from "../bridge.js";
import { errorCode, isUnavailable } from "../api/analytics.js";
import { uuidv7 } from "../uuid.js";
import { remoteHost } from "@kairos/domain/host";

export type NodeScreenView = { label: string; kind: "node" | "vm"; port: number; available: boolean; note: string | null };
export type NodeScreensState =
  | { phase: "loading" }
  | { phase: "ready"; screens: NodeScreenView[] }
  | { phase: "failed"; note: string };

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** One sentence for a node request that failed. */
export function nodeFailure(node: string, error: unknown): string {
  if (errorCode(error) === "E_NODE_UNREACHABLE") return `Kairos cannot reach ${node} over SSH right now.`;
  if (isUnavailable(error)) return `Update Kairos to open screens on ${node}.`;
  return error instanceof Error && error.message !== "" ? error.message : `Kairos could not read ${node}.`;
}

/** A `node.status` body as the Screens list. Unknown rows are skipped. */
export function parseNodeScreens(node: string, body: unknown): NodeScreensState {
  const b = typeof body === "object" && body !== null ? body as Record<string, unknown> : {};
  if (b["reachable"] === false) return { phase: "failed", note: text(b["note"]) ?? `Kairos cannot reach ${node} over SSH right now.` };
  if (!Array.isArray(b["screens"])) return { phase: "failed", note: `Kairos could not read ${node}'s screens.` };
  return {
    phase: "ready",
    screens: b["screens"].flatMap((raw): NodeScreenView[] => {
      if (typeof raw !== "object" || raw === null) return [];
      const s = raw as Record<string, unknown>;
      const label = text(s["label"]);
      const port = s["port"];
      if (label === null || typeof port !== "number" || !Number.isInteger(port)) return [];
      return [{ label, kind: s["kind"] === "vm" ? "vm" : "node", port, available: s["available"] === true, note: text(s["note"]) }];
    }),
  };
}

export async function readNodeScreens(bridge: KairosBridge, node: string): Promise<NodeScreensState> {
  try { return parseNodeScreens(node, await bridge.ksp.call("node.status", { node })); }
  catch (error) { return { phase: "failed", note: nodeFailure(node, error) }; }
}

/** Opens the tunnel, then Screen Sharing. Null when it opened, else the sentence to show. */
export async function openNodeScreen(bridge: KairosBridge, node: string, screen: NodeScreenView): Promise<string | null> {
  const shell = bridge.shell;
  if (shell === undefined) return `Screens open only in the Kairos app on this ${remoteHost()}.`;
  try {
    const body = await bridge.ksp.call("node.screen.open", { command_id: uuidv7(), node, port: screen.port }) as { url?: unknown };
    if (typeof body.url !== "string") return `Kairos could not open ${screen.label}.`;
    await shell.openExternal(body.url);
    return null;
  } catch (error) {
    return nodeFailure(node, error);
  }
}
