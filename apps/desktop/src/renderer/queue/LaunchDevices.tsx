// KAI-190 (the maintainer, 2026-12-11): New Task's Device box, under the Agent box. kairosd's
// `launch.devices` lists this Mac and the tailnet's desktops (never a phone) with Tailscale's
// online state. A device is selectable only while it is online and launchable. The default is the
// device this Mac last launched on, remembered per device like the provider choice.
// KAI-193 L5 (M21 section 8): another Mac is launchable when it is online, in the peer set, and has
// the sheet's project installed; kairosd says why not otherwise ("Kairos project isn't on Mac Mini:
// Add it in Settings › Devices"). A launch there goes through this Mac's kairosd (`owner.request`).
import { useCallback, useEffect, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { errorCode, isUnavailable } from "../api/analytics.js";
import { uuidv7 } from "../uuid.js";

export type LaunchDevice = {
  deviceId: string; name: string; dnsName: string | null; os: string; online: boolean; self: boolean;
  lastSeen: string | null; launchable: boolean; reason: string | null;
  /** KAI-193 L5: the Kairos host behind another Mac in the peer set; null for this Mac or a non-member. */
  hostId?: string | null;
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
const NAV = `${globalThis.navigator?.platform ?? ""} ${globalThis.navigator?.userAgent ?? ""}`;
const LOCAL_OS = /Mac/i.test(NAV) ? "macOS" : /Win/i.test(NAV) ? "windows" : /Linux/i.test(NAV) ? "linux" : "";
export const THIS_MAC: LaunchDevice = { deviceId: "local", name: LOCAL_OS === "macOS" ? "This Mac" : "This computer", dnsName: null, os: LOCAL_OS, online: true, self: true, lastSeen: null, launchable: true, reason: null };

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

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
    return [{
      deviceId, name, dnsName: str(d["dns_name"]), os: str(d["os"]) ?? "", online: d["online"] === true, self: d["self"] === true,
      lastSeen: str(d["last_seen"]), launchable: d["launchable"] === true, reason: str(d["reason"]),
      hostId: d["self"] === true ? null : str(d["host_id"]),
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

/** The sheet's device read: once on open and on Refresh (never polled), plus the chosen row. */
export function useLaunchDevices(bridge: KairosBridge, enabled: boolean, projectId: string | null = null): {
  state: LaunchDevicesState; selected: LaunchDevice; select(deviceId: string): void; refresh(): void;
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
  const selected = defaultDevice(state.devices, chosen);
  return {
    state, selected,
    select: useCallback((deviceId: string) => setChosen(deviceId), []),
    refresh: useCallback(() => setNonce((n) => n + 1), []),
  };
}

/**
 * KAI-193 L5: the launch target the sheet's Device box chose. Another Mac gets a bridge whose calls go
 * to that Mac's kairosd through this Mac's (`owner.request`), so the launch, the new task's fields,
 * and the prompt record land on the Mac that runs the agent. This Mac (or no box) keeps the bridge.
 */
export type LaunchTarget = { remote: false; bridge: KairosBridge } | { remote: true; bridge: KairosBridge; hostId: string; name: string };

export function launchTarget(bridge: KairosBridge, devices: { state: LaunchDevicesState; selected: LaunchDevice } | null): LaunchTarget {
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
      title={can ? `Launch on ${device.name}` : device.reason ?? "Not available"}>
      <span className={`fq-dot${device.online ? " online" : ""}`} aria-hidden="true" />
      <span className="fq-device-name">{device.name}</span>
      <span className="fq-device-meta">{facts.map((f) => <span key={f}>{f}</span>)}</span>
      {detail !== null ? <span className="fq-device-detail">{detail}</span> : null}
    </button>
  );
}

/** The Device box: one row per desktop with its Tailscale status, Refresh, and why a row is off. */
export function LaunchDeviceField(props: { devices: ReturnType<typeof useLaunchDevices>; disabled?: boolean }) {
  const { state, selected } = props.devices;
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
      <div className="fq-device-list" role="radiogroup" aria-label="Device">
        {state.devices.map((d) => (
          <DeviceRow key={d.deviceId} device={d} checked={d.deviceId === selected.deviceId} disabled={props.disabled === true} now={now} onSelect={() => props.devices.select(d.deviceId)} />
        ))}
      </div>
      <small className="muted">{state.phase === "ready" && state.tailscale.note !== null
        ? state.tailscale.note
        : "Online desktops on your tailnet. The agent launches on the selected device; Kairos remembers the last one used."}</small>
    </div>
  );
}
