// KAI-190 (the maintainer, 2026-12-11): the devices New Task can launch on, served as `launch.devices`
// (remote.schema.json). kairosd lists this Mac and every desktop on the tailnet (macOS, Linux,
// Windows; phones and tablets are left out) with Tailscale's online state and last-seen time.
//
// KAI-193 L5 (M21 section 8, the KAI-190 follow-up): another Mac is launchable when it is online, a
// connected member of the peer set, and has the request's project installed. Its row then carries
// `host_id`, and New Task sends the launch through `owner.request`. Any other desktop answers
// launchable false with the reason. When Tailscale is missing, stopped, or logged out, the list is
// this Mac alone and `tailscale.note` says why. The CLI runs only on request (never on a timer) and a reading is reused for
// `max_age_ms` (default 5 s), so several open sheets share one `tailscale status`.
//
// KAI-191 (M12 section 13): a desktop also lists the SSH nodes behind it (`nodes`). A node may take a
// launch while its desktop may not. They never change the desktop's own row.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { kspError } from "@kairos/ksp/ksp";
import { isRemoteError, locateTailscale, readDevices, type Runner, type TailnetDevice, type TailnetDevices, type TailscaleBinary } from "@kairos/remote";
import { failWith, type HandlerRegistry } from "./ksp/handlers.js";
import type { ClusterNode } from "./nodes/service.js";
import { THIS_HOST } from "@kairos/domain/host";

export type TailscaleState = "running" | "stopped" | "logged_out" | "needs_approval" | "not_installed" | "unavailable";

export interface LaunchDevice {
  device_id: string;
  name: string;
  dns_name: string | null;
  os: string;
  online: boolean;
  self: boolean;
  last_seen: string | null;
  launchable: boolean;
  reason: string | null;
  /** KAI-193 L5: the Kairos host behind the device when it is in the peer set. */
  host_id?: string | null;
  /** KAI-191: the SSH nodes behind (or at) the device; absent when there are none. */
  nodes?: ClusterNode[];
}

/** KAI-191: the SSH nodes of the tailnet's desktops by device id (nodes/service.ts), as a seam tests fake. */
export interface NodeSource {
  behind(devices: readonly TailnetDevice[], options: { fresh: boolean; budgetMs: number }): Promise<ReadonlyMap<string, ClusterNode[]>>;
}
export const NO_NODES: NodeSource = { behind: async () => new Map() };
/** How long the whole answer may take when a node is down, and the least a node gets after a slow Tailscale read. */
const ANSWER_MS = 5_000;
const MIN_NODE_MS = 1_000;

/** Whether a peer has a project: installed (agents can launch), data only (no clone), or not there. */
export type PeerInstallState = "installed" | "data_only" | "not_installed" | "unknown";

/** KAI-193 L5: one connected or known peer, as New Task's Device box needs it. */
export type PeerLaunchTarget = {
  host_id: string;
  label: string;
  dns_name: string | null;
  online: boolean;
  install: PeerInstallState;
};

/** KAI-193 L5: the peers for one project (null: no project named), as a seam tests fake. */
export interface PeerLaunchSource {
  targets(projectId: string | null): Promise<{ targets: PeerLaunchTarget[]; projectName: string | null }>;
}
export const NO_PEER_TARGETS: PeerLaunchSource = { targets: async () => ({ targets: [], projectName: null }) };

export interface LaunchDevicesView {
  tailscale: { state: TailscaleState; note: string | null };
  devices: LaunchDevice[];
  observed_at: string;
}

/** The id this Mac answers with when Tailscale cannot name it. */
export const LOCAL_DEVICE_ID = "local";
export const DEFAULT_MAX_AGE_MS = 5_000;
export const REMOTE_NOT_READY = `Not syncing with this ${THIS_HOST}: set it up in Settings › Devices`;
/** KAI-191: a machine shared from another Tailscale account cannot join this Mac's peer set. */
export const REMOTE_FOREIGN = "Shared from another Tailscale account: Kairos launches only on your own devices";

/** The Tailscale reads, as a seam: tests pass a fake, kairosd the CLI. */
export interface TailnetSource {
  read(): Promise<{ state: TailscaleState; note: string | null; tailnet: TailnetDevices | null }>;
}

/** Section 6.1's Runner over execFile, never a shell (as remote/adapter.ts). */
const runner: Runner = (file, args, opts) => new Promise((resolve) => {
  execFile(file, args, { timeout: opts.timeoutMs, env: { ...process.env, ...opts.env }, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
    const e = error as (NodeJS.ErrnoException & { killed?: boolean; code?: number | string }) | null;
    resolve({ code: e === null ? 0 : typeof e.code === "number" ? e.code : null, stdout, stderr, timedOut: e?.killed === true });
  });
});

const STATE_NOTES: Record<string, { state: TailscaleState; note: string }> = {
  NeedsLogin: { state: "logged_out", note: `Tailscale is logged out; only this ${THIS_HOST} is listed` },
  NeedsMachineAuth: { state: "needs_approval", note: `Tailscale waits for admin approval; only this ${THIS_HOST} is listed` },
  Stopped: { state: "stopped", note: `Tailscale is disconnected; only this ${THIS_HOST} is listed` },
};

export function cliTailnetSource(env: NodeJS.ProcessEnv = process.env): TailnetSource {
  let bin: TailscaleBinary | null = null;
  return {
    async read() {
      bin ??= await locateTailscale({ runner, env, exists: existsSync });
      if (bin === null) return { state: "not_installed", note: `Tailscale is not installed; only this ${THIS_HOST} is listed`, tailnet: null };
      try {
        const tailnet = await readDevices(bin, runner);
        const known = STATE_NOTES[tailnet.backendState];
        if (known !== undefined) return { ...known, tailnet };
        if (tailnet.backendState !== "Running") return { state: "unavailable", note: `Tailscale is ${tailnet.backendState}; only this ${THIS_HOST} is listed`, tailnet };
        return { state: "running", note: null, tailnet };
      } catch (error) {
        bin = null; // A reinstall or a switch between the app and Homebrew is found again next time.
        if (isRemoteError(error) && error.code === "E_TAILSCALE_LOGGED_OUT") return { state: "logged_out", note: STATE_NOTES["NeedsLogin"]!.note, tailnet: null };
        return { state: "unavailable", note: `Tailscale is not running; only this ${THIS_HOST} is listed`, tailnet: null };
      }
    },
  };
}

const dnsKey = (name: string | null): string | null => (name === null ? null : name.replace(/\.$/, "").toLowerCase());

/** The peer behind a tailnet desktop: by MagicDNS name, else by its name matching the host label. */
export function peerFor(device: { name: string; dns_name: string | null }, targets: readonly PeerLaunchTarget[]): PeerLaunchTarget | null {
  const dns = dnsKey(device.dns_name);
  return targets.find((t) => dns !== null && dnsKey(t.dns_name) === dns)
    ?? targets.find((t) => t.label.toLowerCase() === device.name.toLowerCase())
    ?? null;
}

/** Why a peer cannot take this launch, or null when it can. */
export function peerReason(target: PeerLaunchTarget, deviceOnline: boolean, project: { id: string | null; name: string | null }): string | null {
  if (!deviceOnline) return "Offline";
  if (!target.online) return `Kairos on ${target.label} is not connected`;
  if (project.id === null) return `Choose a project to launch on ${target.label}`;
  const name = project.name ?? "This";
  switch (target.install) {
    case "installed": return null;
    case "data_only": return `${name} project has no repository clone on ${target.label}: Add it in Settings › Devices`;
    case "not_installed": return `${name} project isn't on ${target.label}: Add it in Settings › Devices`;
    default: return `Kairos could not read ${target.label}'s projects`;
  }
}

/** This machine's OS, named as Tailscale names it, for when Tailscale does not list this machine. */
export const LOCAL_OS = ({ darwin: "macOS", win32: "windows", linux: "linux" } as Record<string, string>)[process.platform] ?? process.platform;

/** One reading as the KSP view: this Mac first and always launchable, then other desktops. */
export function devicesView(read: Awaited<ReturnType<TailnetSource["read"]>>, localName: string, now: Date,
  peers: { targets: readonly PeerLaunchTarget[]; projectId: string | null; projectName: string | null } = { targets: [], projectId: null, projectName: null }): LaunchDevicesView {
  const desktops = read.tailnet?.devices.filter((d) => d.desktop) ?? [];
  const own = read.tailnet?.devices.find((d) => d.self) ?? null;
  const self: LaunchDevice = {
    device_id: own?.id ?? LOCAL_DEVICE_ID,
    name: own?.name ?? localName,
    dns_name: own?.dnsName ?? null,
    os: own?.os ?? LOCAL_OS,
    // This Mac runs kairosd, so it can always launch, even while Tailscale is down.
    online: true,
    self: true,
    last_seen: null,
    launchable: true,
    reason: null,
  };
  const others = desktops.filter((d) => !d.self).map((d): LaunchDevice => {
    const base = { device_id: d.id, name: d.name, dns_name: d.dnsName, os: d.os, online: d.online, self: false, last_seen: d.lastSeen };
    const target = peerFor({ name: d.name, dns_name: d.dnsName }, peers.targets);
    if (target === null) return { ...base, launchable: false, reason: !d.online ? "Offline" : d.foreign ? REMOTE_FOREIGN : REMOTE_NOT_READY };
    const reason = peerReason(target, d.online, { id: peers.projectId, name: peers.projectName });
    return { ...base, launchable: reason === null, reason, host_id: target.host_id };
  });
  return { tailscale: { state: read.state, note: read.note }, devices: [self, ...others], observed_at: now.toISOString() };
}

export class LaunchDevicesMonitor {
  #last: { at: number; read: Awaited<ReturnType<TailnetSource["read"]>> } | null = null;
  #inflight: Promise<{ at: number; read: Awaited<ReturnType<TailnetSource["read"]>> }> | null = null;
  readonly #source: TailnetSource;
  readonly #now: () => number;
  readonly #localName: () => string;
  #peers: PeerLaunchSource = NO_PEER_TARGETS;
  #nodes: NodeSource = NO_NODES;
  constructor(source: TailnetSource = cliTailnetSource(), now: () => number = Date.now, localName: () => string = localComputerName) {
    this.#source = source;
    this.#now = now;
    this.#localName = localName;
  }

  /** KAI-193 L5: where the peer set's launch targets come from (kairosd wires PeerAgents). */
  usePeers(peers: PeerLaunchSource): void {
    this.#peers = peers;
  }

  /** KAI-191: where the SSH nodes come from (kairosd wires its NodeService). */
  useNodes(nodes: NodeSource): void {
    this.#nodes = nodes;
  }

  /** The Tailscale reading is shared for max_age_ms; the peer part is read for each request's project. */
  async devices(maxAgeMs: number = DEFAULT_MAX_AGE_MS, projectId: string | null = null): Promise<LaunchDevicesView> {
    const started = Date.now();
    let reading = this.#last;
    if (reading === null || this.#now() - reading.at > maxAgeMs) {
      this.#inflight ??= this.#source.read().then((read) => {
        const fresh = { at: this.#now(), read };
        this.#last = fresh;
        return fresh;
      }).finally(() => { this.#inflight = null; });
      reading = await this.#inflight;
    }
    const [peers, nodes] = await Promise.all([
      this.#peers.targets(projectId).catch(() => ({ targets: [], projectName: null })),
      // max_age_ms 0 is the sheet's Refresh, so it asks the nodes again too.
      this.#nodes.behind(reading.read.tailnet?.devices ?? [], { fresh: maxAgeMs === 0, budgetMs: Math.max(MIN_NODE_MS, ANSWER_MS - (Date.now() - started)) })
        .catch((): ReadonlyMap<string, ClusterNode[]> => new Map()),
    ]);
    const view = devicesView(reading.read, this.#localName(), new Date(reading.at), { targets: peers.targets, projectId, projectName: peers.projectName });
    return { ...view, devices: view.devices.map((d) => {
      // KAI-191: a node with a linked Kairos of its own can run the launch, if it has the project.
      const behind = (nodes.get(d.device_id) ?? []).map((n): ClusterNode => {
        if (n.link?.state !== "connected") return n;
        const target = peers.targets.find((t) => t.host_id === n.link!.host_id);
        return { ...n, link: { ...n.link, launch_reason: target === undefined ? `Kairos on ${n.node} is not connected` : peerReason({ ...target, label: n.node }, true, { id: projectId, name: peers.projectName }) } };
      });
      return behind.length === 0 ? d : { ...d, nodes: behind };
    }) };
  }
}

/** This computer's own name, without macOS's ".local". */
export function localComputerName(): string {
  return hostname().replace(/\.local$/, "") || `This ${THIS_HOST}`;
}

export function registerLaunchDevices(handlers: HandlerRegistry, monitor: LaunchDevicesMonitor = new LaunchDevicesMonitor()): LaunchDevicesMonitor {
  handlers.register("launch.devices", async (_request, body) => {
    const maxAge = body["max_age_ms"];
    if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && (maxAge as number) >= 0 && (maxAge as number) <= 60_000)) {
      failWith(kspError("E_INVALID_ARGUMENT", "max_age_ms must be an integer from 0 to 60000"));
    }
    const projectId = body["project_id"];
    if (projectId !== undefined && (typeof projectId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(projectId))) {
      failWith(kspError("E_INVALID_ARGUMENT", "project_id must be a UUID"));
    }
    return monitor.devices(typeof maxAge === "number" ? maxAge : undefined, typeof projectId === "string" ? projectId : null);
  });
  return monitor;
}
