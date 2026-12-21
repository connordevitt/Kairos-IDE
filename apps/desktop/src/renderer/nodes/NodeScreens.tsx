// KAI-191: the Device box's Screens list for the selected cluster node, one Open screen button each.
import { useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { openNodeScreen, readNodeScreens, type NodeScreensState, type NodeScreenView } from "./node-status.js";

/** Passing over a node with the arrow keys reads nothing; resting on it does. */
export const NODE_READ_DELAY_MS = 200;

export function NodeScreensView(props: { node: string; state: NodeScreensState; opening: number | null; message: string | null; disabled?: boolean; onOpen(screen: NodeScreenView): void }) {
  const { node, state } = props;
  return (
    <section className="fq-node-screens" aria-label={`Screens on ${node}`}>
      <span className="fq-device-title">Screens on {node}</span>
      {state.phase === "loading" ? <small className="muted" role="status">Reading {node}…</small>
        : state.phase === "failed" ? <small className="muted" role="status">{state.note}</small>
        : state.screens.length === 0 ? <small className="muted">No screen to open. A virtual machine with a VNC port shows up here.</small>
        : state.screens.map((screen) => (
          <div className="fq-node-screen" key={`${screen.kind}:${screen.port}`}>
            <span className="fq-device-name" title={screen.label}>{screen.label}</span>
            <span className="fq-device-meta">{screen.kind === "vm" ? "Virtual machine" : "Screen Sharing"}</span>
            <button type="button" aria-label={`Open screen: ${screen.label}`} disabled={props.disabled === true || !screen.available || props.opening !== null}
              title={screen.note ?? `Control ${screen.label} in Screen Sharing`} onClick={() => props.onOpen(screen)}>
              {props.opening === screen.port ? "Opening…" : "Open screen"}
            </button>
            {screen.note !== null ? <span className="fq-device-detail">{screen.note}</span> : null}
          </div>
        ))}
      {props.message !== null ? <div className="fq-card-message" role="status">{props.message}</div> : null}
    </section>
  );
}

/** Mount with a key per node (and per Refresh), so one node's screens never show under another's name. */
export function NodeScreens(props: { bridge: KairosBridge; node: string; disabled?: boolean }) {
  const { bridge, node } = props;
  const [state, setState] = useState<NodeScreensState>({ phase: "loading" });
  const [opening, setOpening] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => void readNodeScreens(bridge, node).then((next) => { if (live) setState(next); }), NODE_READ_DELAY_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [bridge, node]);
  const open = async (screen: NodeScreenView) => {
    setOpening(screen.port); setMessage(null);
    const failure = await openNodeScreen(bridge, node, screen);
    setOpening(null); setMessage(failure);
  };
  return <NodeScreensView node={node} state={state} opening={opening} message={message} disabled={props.disabled === true} onOpen={(screen) => void open(screen)} />;
}
