// KAI-306: the devices whose settings the desktop's Settings can show: this computer, each paired phone,
// each other computer in the sync set, and each SSH node. Every fact comes from rows the app already
// reads (devices-sync/store.ts and launch.devices).
import { remoteHost } from "@kairos/domain/host";
import type { SyncView } from "../../devices-sync/store.js";
import { lastSeenText, type LaunchDevice } from "../../queue/LaunchDevices.js";

export type SettingsTarget =
  | { kind: "this"; key: string; label: string; status: null }
  | { kind: "phone"; key: string; label: string; status: string; deviceId: string; connected: boolean }
  | { kind: "host"; key: string; label: string; status: string; hostId: string; online: boolean }
  | { kind: "node"; key: string; label: string; status: string; node: string };

export const THIS_KEY = "this";
export const thisTarget = (): SettingsTarget => ({ kind: "this", key: THIS_KEY, label: `This ${remoteHost()}`, status: null });

const away = (word: string, lastSeenAt: string | null, now: number): string => {
  const seen = lastSeenText(lastSeenAt, now);
  return seen === null ? word : `${word}, last seen ${seen}`;
};

/** This computer first, then phones, other computers, and nodes, each in the order kairosd lists them. */
export function settingsTargets(sync: Pick<SyncView, "status" | "phones"> | null, devices: readonly LaunchDevice[], now: number): SettingsTarget[] {
  const targets: SettingsTarget[] = [thisTarget()];
  for (const phone of sync?.phones ?? []) {
    targets.push({ kind: "phone", key: `phone:${phone.deviceId}`, label: phone.label, deviceId: phone.deviceId, connected: phone.connected, status: phone.connected ? "connected" : away("not connected", phone.lastSeenAt, now) });
  }
  for (const host of sync?.status?.hosts ?? []) {
    if (host.kind !== "mac") continue;
    const online = host.online === true;
    targets.push({ kind: "host", key: `host:${host.hostId}`, label: host.label, hostId: host.hostId, online, status: online ? "online" : away("offline", host.lastSeenAt, now) });
  }
  const nodes = new Set<string>();
  for (const { node, reason, launchable } of devices.flatMap((device) => device.nodes ?? [])) {
    if (nodes.has(node)) continue;
    nodes.add(node);
    targets.push({ kind: "node", key: `node:${node}`, label: node, node, status: launchable ? "ready" : reason ?? "not available" });
  }
  return targets;
}

const GROUPS: readonly { kind: SettingsTarget["kind"]; title: () => string }[] = [
  { kind: "phone", title: () => "Mobile devices (iPhone & Android)" },
  { kind: "host", title: () => "Other devices" },
  { kind: "node", title: () => "Cluster nodes" },
];

/** The menu's groups after this computer; a kind with no device is left out. */
export function targetGroups(targets: readonly SettingsTarget[]): { title: string; targets: SettingsTarget[] }[] {
  return GROUPS.map(({ kind, title }) => ({ title: title(), targets: targets.filter((t) => t.kind === kind) })).filter((g) => g.targets.length > 0);
}

/** The line under the header while another device's settings are on screen. */
export function whoseSettings(target: SettingsTarget): string | null {
  switch (target.kind) {
    case "this": return null;
    case "phone": return `${target.label} is a mobile companion device (${target.status}). It cannot run a session persistence daemon or host its own agent jobs.`;
    case "host": return `These are ${target.label}'s settings (${target.status}). Changes are saved on ${target.label}, not on this ${remoteHost()}.`;
    case "node": return `${target.label} is a cluster node (${target.status}).`;
  }
}

/** Shown when the chosen device left the list: revoked, removed, or no longer reported. */
export const goneText = (label: string): string => `${label} is no longer listed, so this ${remoteHost()}'s settings are shown.`;
