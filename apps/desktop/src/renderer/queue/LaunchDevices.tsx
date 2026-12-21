// KAI-190 (the maintainer, 2026-12-11): New Task's Device box, under the Agent box. kairosd's
// `launch.devices` lists this Mac and the tailnet's desktops (never a phone) with Tailscale's
// online state. A device is selectable only while it is online and launchable. The default is the
// device this Mac last launched on, remembered per device like the provider choice.
// KAI-193 L5 (M21 section 8): another Mac is launchable when it is online, in the peer set, and has
// the sheet's project installed; kairosd says why not otherwise ("Kairos project isn't on Mac Mini:
// Add it in Settings › Devices"). A launch there goes through this Mac's kairosd (`owner.request`).
// KAI-191 (M12 section 13): under a desktop, its `nodes` are the computers Kairos reaches only over SSH.
// A launch for a node stays with this Mac's kairosd and names it in provider_options.node.
import { Fragment, useCallback, useEffect, useState, type KeyboardEvent } from "react";
import type { KairosBridge } from "../bridge.js";
import { errorCode, isUnavailable } from "../api/analytics.js";
import { NodeScreens } from "../nodes/NodeScreens.js";
import { uuidv7 } from "../uuid.js";
import { LOCAL_HOST, THIS_HOST, remoteHost } from "@kairos/domain/host";

/** KAI-191: one SSH node. `gateway`: reached through the desktop it is listed under; false when it is that desktop. */
export type NodeLink = { state: "connecting" | "waiting_for_approval" | "connected" | "failed"; note: string | null; hostId: string | null; launchReason: string | null };
export type ClusterNode = { node: string; gateway: boolean; host: string; launchable: boolean; reason: string | null; /** KAI-191: this Mac's link to the node's own Kairos; absent without one. */ link?: NodeLink };

export type LaunchDevice = {
  deviceId: string; name: string; dnsName: string | null; os: string; online: boolean; self: boolean;
  lastSeen: string | null; launchable: boolean; reason: string | null;
  /** KAI-193 L5: the Kairos host behind another Mac in the peer set; null for this Mac or a non-member. */
  hostId?: string | null;
  /** KAI-191: the SSH nodes behind (or at) this desktop; absent when there are none. */
  nodes?: ClusterNode[];
};
export type TailscaleState = "running" | "stopped" | "logged_out" | "needs_approval" | "not_installed" | "unavailable";
export type LaunchDevicesState =
  | { phase: "loading"; devices: LaunchDevice[]; tailscale: null }
  | { phase: "ready"; devices: LaunchDevice[]; tailscale: { state: TailscaleState; note: string | null } }
  | { phase: "failed"; devices: LaunchDevice[]; tailscale: null; note: string }
  /** A paired phone's connection may not read this Mac's tailnet: the box is left out. */
  | { phase: "hidden"; devices: LaunchDevice[]; tailscale: null };

export const DEVICE_KEY = "kairos.launch.device";
/** The row shown before the first answer, and alone when kairosd cannot list devices. */
export const THIS_MAC: LaunchDevice = { deviceId: "local", name: `This ${THIS_HOST}`, dnsName: null, os: LOCAL_HOST, online: true, self: true, lastSeen: null, launchable: true, reason: null };

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function parseLink(value: unknown): NodeLink | null {
  if (typeof value !== "object" || value === null) return null;
  const l = value as Record<string, unknown>;
  const state = (["connecting", "waiting_for_approval", "connected", "failed"] as const).find((s) => s === l["state"]);
  return state === undefined ? null : { state, note: str(l["note"]), hostId: str(l["host_id"]), launchReason: str(l["launch_reason"]) };
}

/** KAI-191: the node's own Kairos when a launch can run on it now, else null: then this Mac runs the agent. */
export const nodeHost = (node: ClusterNode): string | null =>
  (node.link?.state === "connected" && node.link.launchReason === null ? node.link.hostId : null);

function parseNodes(value: unknown): ClusterNode[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): ClusterNode[] => {
    if (typeof raw !== "object" || raw === null) return [];
    const n = raw as Record<string, unknown>;
    const node = str(n["node"]);
    if (node === null) return [];
    const link = parseLink(n["link"]);
    return [{ node, gateway: n["gateway"] === true, host: str(n["host"]) ?? node, launchable: n["launchable"] === true, reason: str(n["reason"]), ...(link === null ? {} : { link }) }];
  });
}

/** A `launch.devices` body as rows, or null when it is not one. Unknown rows are skipped. */
export function parseLaunchDevices(body: unknown): { devices: LaunchDevice[]; tailscale: { state: TailscaleState; note: string | null } } | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b["devices"])) return null;
  const devices = b["devices"].flatMap((raw): LaunchDevice[] => {
    if (typeof raw !== "object" || raw === null) return [];
    const d = raw as Record<string, unknown>;
    const deviceId = str(d["device_id"]);
    const name = str(d["name"]);
    if (deviceId === null || name === null) return [];
    const nodes = parseNodes(d["nodes"]);
    return [{
      deviceId, name, dnsName: str(d["dns_name"]), os: str(d["os"]) ?? "", online: d["online"] === true, self: d["self"] === true,
      lastSeen: str(d["last_seen"]), launchable: d["launchable"] === true, reason: str(d["reason"]),
      hostId: d["self"] === true ? null : str(d["host_id"]),
      ...(nodes.length === 0 ? {} : { nodes }),
    }];
  });
  if (!devices.some((d) => d.self)) devices.unshift(THIS_MAC);
  const ts = typeof b["tailscale"] === "object" && b["tailscale"] !== null ? b["tailscale"] as Record<string, unknown> : {};
  const state = (["running", "stopped", "logged_out", "needs_approval", "not_installed", "unavailable"] as const).find((s) => s === ts["state"]) ?? "unavailable";
  return { devices, tailscale: { state, note: str(ts["note"]) } };
}

export const selectable = (d: LaunchDevice): boolean => d.online && d.launchable;

/** The remembered device when it is selectable now, else this Mac. */
export function defaultDevice(devices: readonly LaunchDevice[], remembered: string | null): LaunchDevice {
  const last = remembered === null ? undefined : devices.find((d) => d.deviceId === remembered && selectable(d));
  return last ?? devices.find((d) => d.self) ?? THIS_MAC;
}

/** What the box remembers and compares for a node; a Tailscale device ID never has this prefix. */
export const nodeKey = (node: string): string => `node:${node}`;

/** The remembered node when it can launch now, else null (the choice is then a device). */
export function chosenNode(devices: readonly LaunchDevice[], remembered: string | null): { device: LaunchDevice; node: ClusterNode } | null {
  for (const device of devices) {
    const node = device.nodes?.find((n) => n.launchable && nodeKey(n.node) === remembered);
    if (node !== undefined) return { device, node };
  }
  return null;
}

export function rememberedDevice(): string | null {
  try { return globalThis.localStorage?.getItem(DEVICE_KEY) ?? null; } catch { return null; }
}
export function rememberDevice(deviceId: string): void {
  try { globalThis.localStorage?.setItem(DEVICE_KEY, deviceId); } catch { /* per-device convenience only */ }
}

/** "3 days ago" style text for an offline device's last-seen time. */
export function lastSeenText(iso: string | null, now: number): string | null {
  const at = iso === null ? NaN : Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export const TAILSCALE_LABELS: Record<TailscaleState, string> = {
  running: "Tailscale connected",
  stopped: "Tailscale disconnected",
  logged_out: "Tailscale logged out",
  needs_approval: "Tailscale awaiting approval",
  not_installed: "Tailscale not installed",
  unavailable: "Tailscale not running",
};

/** The sheet's device read: once on open and on Refresh (never polled), plus the chosen row. `selected` is a chosen node's desktop. */
export function useLaunchDevices(bridge: KairosBridge, enabled: boolean, projectId: string | null = null): {
  state: LaunchDevicesState; selected: LaunchDevice; select(deviceId: string): void; refresh(): void;
  /** KAI-191: the chosen node, or null when a device is chosen. */
  node?: ClusterNode | null;
  /** Counts Refresh, so the chosen node's screens are read again with the list. */
  refreshes?: number;
} {
  const [state, setState] = useState<LaunchDevicesState>({ phase: "loading", devices: [THIS_MAC], tailscale: null });
  const [chosen, setChosen] = useState<string | null>(() => rememberedDevice());
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const project = projectId === null ? {} : { project_id: projectId };
    bridge.ksp.call("launch.devices", nonce === 0 ? project : { ...project, max_age_ms: 0 }).then((body) => {
      if (!live) return;
      const parsed = parseLaunchDevices(body);
      setState(parsed === null
        ? { phase: "failed", devices: [THIS_MAC], tailscale: null, note: "Kairos could not read the device list" }
        : { phase: "ready", ...parsed });
    }, (error: unknown) => {
      if (!live) return;
      const code = errorCode(error);
      if (code === "E_ROLE_FORBIDDEN" || code === "E_ACCESS_LEVEL") { setState({ phase: "hidden", devices: [THIS_MAC], tailscale: null }); return; }
      setState({ phase: "failed", devices: [THIS_MAC], tailscale: null, note: isUnavailable(error) ? "Update Kairos to list other devices" : "Kairos could not read the device list" });
    });
    return () => { live = false; };
  }, [bridge, enabled, nonce, projectId]);
  const picked = chosenNode(state.devices, chosen);
  return {
    state, selected: picked?.device ?? defaultDevice(state.devices, chosen), node: picked?.node ?? null, refreshes: nonce,
    select: useCallback((deviceId: string) => setChosen(deviceId), []),
    refresh: useCallback(() => setNonce((n) => n + 1), []),
  };
}

/** The choice to remember after a launch: the node's key, or the device's ID. */
export const choiceKey = (devices: { selected: LaunchDevice; node?: ClusterNode | null }): string =>
  (devices.node != null ? nodeKey(devices.node.node) : devices.selected.deviceId);

/**
 * KAI-193 L5: the launch target the sheet's Device box chose. Another Mac gets a bridge whose calls go
 * to that Mac's kairosd through this Mac's (`owner.request`), so the launch, the new task's fields,
 * and the prompt record land on the Mac that runs the agent. This Mac (or no box) keeps the bridge.
 * KAI-191: so does a cluster node, which `node` names for provider_options, unless it has a linked
 * Kairos of its own with the project: that one runs the launch.
 */
export type LaunchTarget = { remote: false; bridge: KairosBridge; node?: string } | { remote: true; bridge: KairosBridge; hostId: string; name: string; node?: string };

export function launchTarget(bridge: KairosBridge, devices: { state: LaunchDevicesState; selected: LaunchDevice; node?: ClusterNode | null } | null): LaunchTarget {
  if (devices !== null && devices.state.phase !== "hidden" && devices.node != null) {
    const { node } = devices.node;
    const hostId = nodeHost(devices.node);
    return hostId === null ? { remote: false, bridge, node } : { remote: true, bridge: ownerBridge(bridge, hostId), hostId, name: node, node };
  }
  const chosen = devices === null || devices.state.phase === "hidden" ? null : devices.selected;
  if (chosen === null || chosen.self || typeof chosen.hostId !== "string" || !selectable(chosen)) return { remote: false, bridge };
  return { remote: true, bridge: ownerBridge(bridge, chosen.hostId), hostId: chosen.hostId, name: chosen.name };
}

/** A bridge whose KSP calls run on another Mac through this Mac's kairosd (owner.request). */
export function ownerBridge(bridge: KairosBridge, hostId: string): KairosBridge {
  const ksp = {
    ...bridge.ksp,
    call: (type: string, body: object) => {
      const inner = body as Record<string, unknown>;
      const commandId = typeof inner["command_id"] === "string" ? inner["command_id"] : uuidv7();
      return bridge.ksp.call("owner.request", { command_id: commandId, host_id: hostId, type, body: inner });
    },
  };
  // Everything else (daemon, shell, ...) stays the bridge's own, whether it is a plain object or a class.
  const routed = Object.create(bridge) as KairosBridge;
  Object.defineProperty(routed, "ksp", { value: ksp, enumerable: true });
  return routed;
}

const OS_LABELS: Record<string, string> = { macos: "Mac", linux: "Linux", windows: "Windows" };

function DeviceRow(props: { device: LaunchDevice; checked: boolean; disabled: boolean; onSelect(): void; now: number }) {
  const { device } = props;
  const can = selectable(device);
  const seen = device.online ? null : lastSeenText(device.lastSeen, props.now);
  const facts = [OS_LABELS[device.os.toLowerCase()] ?? device.os, device.online ? "Online" : "Offline", seen === null ? null : `seen ${seen}`].filter((f): f is string => f !== null && f !== "");
  const detail = device.self ? (device.name === THIS_MAC.name ? null : THIS_MAC.name) : can ? null : device.online ? device.reason : null;
  return (
    <button type="button" role="radio" aria-checked={props.checked} disabled={props.disabled || !can}
      className={`fq-device${props.checked ? " on" : ""}${can ? "" : " unavailable"}`} onClick={props.onSelect}
      title={can ? `Launch on ${device.name}` : device.reason ?? "Not available"} tabIndex={props.checked ? 0 : -1}>
      <span className={`fq-dot${device.online ? " online" : ""}`} aria-hidden="true" />
      <span className="fq-device-name">{device.name}</span>
      <span className="fq-device-meta">{facts.map((f) => <span key={f}>{f}</span>)}</span>
      {detail !== null ? <span className="fq-device-detail">{detail}</span> : null}
    </button>
  );
}

/** A desktop that cannot launch but leads to nodes that may: their heading, not a row that failed. */
function GatewayHeading(props: { device: LaunchDevice; now: number }) {
  const { device } = props;
  const seen = device.online ? null : lastSeenText(device.lastSeen, props.now);
  return (
    <div className="fq-device-heading">
      <span className={`fq-dot${device.online ? " online" : ""}`} aria-hidden="true" />
      <span className="fq-device-name" title={device.name}>{device.name}</span>
      <span className="fq-device-meta">{["Gateway", device.online ? "Online" : "Offline", seen === null ? null : `seen ${seen}`].filter((f) => f !== null).map((f) => <span key={f}>{f}</span>)}</span>
    </div>
  );
}

function NodeRow(props: { node: ClusterNode; device: LaunchDevice; checked: boolean; disabled: boolean; onSelect(): void }) {
  const { node } = props;
  const detail = node.launchable ? (node.gateway ? null : `${props.device.name} itself, over SSH`) : node.reason;
  return (
    <button type="button" role="radio" aria-checked={props.checked} disabled={props.disabled || !node.launchable}
      className={`fq-device fq-node${props.checked ? " on" : ""}${node.launchable ? "" : " unavailable"}`} onClick={props.onSelect}
      title={node.launchable ? `Launch for ${node.node}` : node.reason ?? "Not available"} tabIndex={props.checked ? 0 : -1}>
      <span className={`fq-dot${node.launchable ? " online" : ""}`} aria-hidden="true" />
      <span className="fq-device-name">{node.node}</span>
      <span className="fq-device-meta"><span>{node.link?.state === "connected" ? "Linked" : "SSH"}</span>{node.host === node.node ? null : <span>{node.host}</span>}</span>
      {detail !== null ? <span className="fq-device-detail">{detail}</span> : null}
    </button>
  );
}

/** The row an arrow, Home, or End key moves to among the box's selectable rows, or null for any other key. */
export function nextRow(key: string, current: number, count: number): number | null {
  if (count === 0) return null;
  switch (key) {
    case "ArrowDown": case "ArrowRight": return (current + 1) % count;
    case "ArrowUp": case "ArrowLeft": return current <= 0 ? count - 1 : current - 1;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}
function moveChoice(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  // Devices and nodes are one list in document order, so the keys cross both levels.
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button[role=radio]:not(:disabled)")];
  const next = nextRow(event.key, rows.findIndex((row) => row === event.target), rows.length);
  if (next === null) return;
  event.preventDefault();
  rows[next]!.focus();
  rows[next]!.click();
}

/** What a launch for the chosen node does: an agent needs this Mac's internet and sign-ins, a terminal does not. */
export function nodeLaunchText(node: string, terminal: boolean, at?: ClusterNode): string {
  if (at !== undefined && nodeHost(at) !== null) return terminal ? `The terminal runs in Kairos on ${node} and stays open there.` : `The agent runs on ${node}, in its own worktree there.`;
  const here = terminal ? `The terminal opens on ${node}.` : `The agent runs on this ${remoteHost()} and sends its heavy work to ${node}.`;
  const why = at?.link === undefined ? null : at.link.state === "connected" ? at.link.launchReason : at.link.note ?? "Kairos is connecting to it";
  return why === null ? here : `${here} Not in Kairos on ${node} yet: ${why}${why.endsWith(".") ? "" : "."}`;
}

/** The Device box: one row per desktop with its Tailscale status, Refresh, and why a row is off. */
export function LaunchDeviceField(props: {
  devices: ReturnType<typeof useLaunchDevices>; disabled?: boolean;
  /** KAI-191: the form launches a terminal (Shell), which runs on the node itself. */
  terminal?: boolean;
  /** KAI-191: lists the chosen node's screens. */
  bridge?: KairosBridge;
}) {
  const { state, selected } = props.devices;
  const node = props.devices.node ?? null;
  const [now] = useState(() => Date.now());
  if (state.phase === "hidden") return null;
  const headline = state.phase === "loading" ? "Reading Tailscale…" : state.phase === "failed" ? state.note : TAILSCALE_LABELS[state.tailscale.state];
  const tone = state.phase === "ready" && state.tailscale.state === "running" ? "live" : state.phase === "loading" ? "connecting" : "down";
  return (
    <div className="fq-launch-fields fq-device-box">
      <div className="fq-device-head">
        <span className="fq-device-title">Device</span>
        <span className={`fq-connection tone-${tone}`}><span className="fq-dot" aria-hidden="true" />{headline}</span>
        <span className="spacer" />
        <button type="button" className="fq-link" onClick={props.devices.refresh} disabled={props.disabled || state.phase === "loading"}>Refresh</button>
      </div>
      <div className="fq-device-list" role="radiogroup" aria-label="Device" onKeyDown={moveChoice}>
        {state.devices.map((d) => {
          const nodes = d.nodes ?? [];
          const row = nodes.length > 0 && !selectable(d) ? <GatewayHeading key={d.deviceId} device={d} now={now} />
            : <DeviceRow key={d.deviceId} device={d} checked={node === null && d.deviceId === selected.deviceId} disabled={props.disabled === true} now={now} onSelect={() => props.devices.select(d.deviceId)} />;
          if (nodes.length === 0) return row;
          return (
            <Fragment key={d.deviceId}>
              {row}
              <div className="fq-node-list" role="group" aria-label={`Computers behind ${d.name}`}>
                {nodes.map((n) => <NodeRow key={n.node} node={n} device={d} checked={node?.node === n.node} disabled={props.disabled === true} onSelect={() => props.devices.select(nodeKey(n.node))} />)}
              </div>
            </Fragment>
          );
        })}
      </div>
      {node !== null ? <small className="fq-node-launch" role="status">{nodeLaunchText(node.node, props.terminal === true, node)}</small> : null}
      {node !== null && props.bridge !== undefined
        ? <NodeScreens key={`${node.node}:${props.devices.refreshes ?? 0}`} bridge={props.bridge} node={node.node} disabled={props.disabled === true} /> : null}
      <small className="muted">{state.phase === "ready" && state.tailscale.note !== null
        ? state.tailscale.note
        : node !== null ? "Kairos remembers the last device used."
        : "Online desktops on your tailnet. The agent launches on the selected device; Kairos remembers the last one used."}</small>
    </div>
  );
}
