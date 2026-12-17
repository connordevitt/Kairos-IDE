// What this phone may do on the Mac (KAI-094 lane D round 2). The native
// app's bridge is the gateway bridge from @kairos/remote-web, whose control
// connection knows the device's access level from remote.whoami (strategy
// 6.3 "Remote role rows"). kairosd is the gate; this only hides controls the
// device cannot use and says why in one line. The demo bridge has no Mac,
// and a desktop bridge in the mobile layout (development) has full access.
//
// Duck-typed on `bridge.control`, so the desktop bundle does not pull in the
// remote client to answer the question.
import { useSyncExternalStore } from "react";
import type { KairosBridge } from "../bridge.js";
import { isDemoBridge } from "./demo-bridge.js";
import { remoteHost } from "@kairos/domain/host";

export type AccessLevel = "observe" | "respond" | "operate";

/** The parts of RemoteControl this reads. */
type ControlLike = {
  readonly state: { state: string; whoami?: { access: AccessLevel; project_scope: "all" | string[] } };
  readonly lastWhoami: { access: AccessLevel; project_scope: "all" | string[] } | null;
  onState(listener: (state: unknown) => void): () => void;
};

export type DeviceAccess = {
  /** "local": the desktop's own bridge; "demo": no Mac at all. */
  kind: "remote" | "local" | "demo";
  /** The device's level; null until the first connection answered remote.whoami. */
  access: AccessLevel | null;
  /** The projects this device may see and create tasks in, or "all". */
  projectScope: "all" | string[];
  /** True while the control connection is up. */
  online: boolean;
};

const RANK: Record<AccessLevel, number> = { observe: 0, respond: 1, operate: 2 };

export function controlOf(bridge: KairosBridge): ControlLike | null {
  const control = (bridge as { control?: unknown }).control;
  if (typeof control !== "object" || control === null) return null;
  return typeof (control as ControlLike).onState === "function" ? (control as ControlLike) : null;
}

export function deviceAccess(bridge: KairosBridge): DeviceAccess {
  if (isDemoBridge(bridge)) return { kind: "demo", access: null, projectScope: "all", online: false };
  const control = controlOf(bridge);
  if (control === null) return { kind: "local", access: "operate", projectScope: "all", online: true };
  const whoami = control.state.whoami ?? control.lastWhoami;
  return { kind: "remote", access: whoami?.access ?? null, projectScope: whoami?.project_scope ?? "all", online: control.state.state === "online" };
}

/** True when the device may do what needs `needed`; the demo bridge never may, the desktop always may. */
export function allows(device: DeviceAccess, needed: AccessLevel): boolean {
  if (device.kind === "local") return true;
  if (device.access === null) return false;
  return RANK[device.access] >= RANK[needed];
}

const LEVEL_NAME: Record<AccessLevel, string> = { observe: "Observe", respond: "Respond", operate: "Operate" };

/**
 * The one line a hidden control leaves behind, or null when nothing is
 * hidden: "Needs Operate access: change it under Devices on your Mac.", or
 * with `what`, "Starting an agent needs Operate access: …".
 */
export function accessReason(device: DeviceAccess, needed: AccessLevel, what?: string): string | null {
  if (allows(device, needed)) return null;
  if (device.kind === "demo") return `Demo data: pair with your ${remoteHost()} to use this.`;
  if (device.access === null) return `Connecting to your ${remoteHost()}…`;
  return `${what === undefined ? "Needs" : `${what} needs`} ${LEVEL_NAME[needed]} access: change it under Devices on your ${remoteHost()}.`;
}

/** Projects a device may pick from: the loaded list, cut to its scope. */
export function scopedProjects<P extends { project_id: string }>(projects: readonly P[], scope: "all" | string[]): P[] {
  return scope === "all" ? [...projects] : projects.filter((p) => scope.includes(p.project_id));
}

/** Re-renders on every link change; stable otherwise. */
export function useDeviceAccess(bridge: KairosBridge): DeviceAccess {
  const control = controlOf(bridge);
  const key = useSyncExternalStore(
    (notify) => (control === null ? () => {} : control.onState(() => notify())),
    () => { if (control === null) return ""; const w = control.state.whoami ?? control.lastWhoami; return `${control.state.state}:${w?.access ?? ""}:${JSON.stringify(w?.project_scope ?? null)}`; },
    () => "",
  );
  void key;
  return deviceAccess(bridge);
}
