// KAI-190: the tailnet's devices from `tailscale status --json`, for New Task's Device box. Self
// and every peer become one TailnetDevice; `desktop` marks the operating systems an agent can run
// on (macOS, Linux, Windows), so a phone or tablet is listed by nobody downstream.
import { RemoteError, keepOutput } from "./errors.js";
import { isObject, parseCliJson, str, strings } from "./json.js";
import type { TailscaleBinary } from "./locate.js";
import type { Runner } from "./runner.js";
import { STATUS_TIMEOUT_MS, cliFailure } from "./status.js";

export type TailnetDevice = {
  /** Tailscale's stable node ID (`nXXXXCNTRL`): it survives renames and IP changes. */
  id: string;
  /** The machine's host name as Tailscale reports it (may carry spaces and curly quotes). */
  name: string;
  /** MagicDNS name without the trailing dot, or null. */
  dnsName: string | null;
  /** Tailscale's OS string: macOS, linux, windows, iOS, android, tvOS, ... */
  os: string;
  desktop: boolean;
  online: boolean;
  self: boolean;
  /** True when the machine belongs to another Tailscale account and was shared into this tailnet. */
  foreign: boolean;
  /** ISO time the control plane last saw it; null while online or when never reported. */
  lastSeen: string | null;
  tailscaleIps: string[];
};

export type TailnetDevices = { backendState: string; devices: TailnetDevice[] };

const DESKTOP_OS = new Set(["macos", "linux", "windows", "freebsd", "openbsd"]);

/** True for an OS an agent's CLI runs on; iOS, iPadOS, tvOS, and Android are not. */
export function isDesktopOs(os: string): boolean {
  return DESKTOP_OS.has(os.trim().toLowerCase());
}

/** Go's zero time, which `status --json` prints for "never" and for a node that is online now. */
const ZERO_TIME = /^0001-01-01/;

/** Go prints RFC 3339 with up to nanoseconds; callers get the canonical millisecond ISO form. */
function isoTime(text: string): string | null {
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** WireGuard drops a session 180 s after its handshake, so a newer one means the peer answered just now. */
export const LIVE_HANDSHAKE_MS = 180_000;

/**
 * The control plane's `Online` goes stale for a machine shared from another tailnet: it can read
 * false, with an old LastSeen, while traffic flows (KAI-191). A live WireGuard session settles it.
 */
function reachedLately(node: Record<string, unknown>, now: number): boolean {
  const at = Date.parse(str(node["LastHandshake"]) ?? "");
  return Number.isFinite(at) && Math.abs(now - at) < LIVE_HANDSHAKE_MS;
}

function device(node: Record<string, unknown>, self: boolean, owner: unknown, now: number): TailnetDevice | null {
  const id = str(node["ID"]);
  if (id === null) return null;
  const dns = str(node["DNSName"]);
  const dnsName = dns === null ? null : dns.replace(/\.$/, "") || null;
  const os = str(node["OS"]) ?? "";
  // A host name of "localhost" (an iPhone reports this) says nothing; the DNS label is better.
  const host = str(node["HostName"]);
  const name = host !== null && host !== "localhost" ? host : dnsName?.split(".")[0] ?? host ?? id;
  const seen = str(node["LastSeen"]);
  const online = self ? node["Online"] !== false : node["Online"] === true || reachedLately(node, now);
  return {
    id, name, dnsName, os, desktop: isDesktopOs(os), online, self,
    foreign: !self && typeof owner === "number" && typeof node["UserID"] === "number" && node["UserID"] !== owner,
    lastSeen: online || seen === null || ZERO_TIME.test(seen) ? null : isoTime(seen),
    tailscaleIps: strings(node["TailscaleIPs"]),
  };
}

/** Self first, then peers by name. A peer without an ID is skipped. */
export function parseDevices(stdout: string, now: number = Date.now()): TailnetDevices {
  const root = parseCliJson(stdout);
  if (!isObject(root)) throw new RemoteError("E_TAILSCALE_STOPPED", "tailscale status --json printed no JSON", { output: keepOutput(stdout) });
  const backendState = str(root["BackendState"]) ?? "NoState";
  const owner = isObject(root["Self"]) ? root["Self"]["UserID"] : undefined;
  const devices: TailnetDevice[] = [];
  if (isObject(root["Self"])) {
    const own = device(root["Self"], true, owner, now);
    if (own !== null) devices.push({ ...own, online: own.online && backendState === "Running" });
  }
  const peers = isObject(root["Peer"]) ? Object.values(root["Peer"]) : [];
  const listed = peers.flatMap((p) => (isObject(p) ? [device(p, false, owner, now)] : [])).filter((d): d is TailnetDevice => d !== null);
  // Peer status is stale while this node is not connected, so nobody counts as online then.
  const live = backendState === "Running" ? listed : listed.map((d) => ({ ...d, online: false }));
  live.sort((a, b) => a.name.localeCompare(b.name));
  return { backendState, devices: [...devices, ...live] };
}

export async function readDevices(bin: TailscaleBinary, runner: Runner): Promise<TailnetDevices> {
  const result = await runner(bin.path, ["status", "--json"], { timeoutMs: STATUS_TIMEOUT_MS, env: bin.env });
  if (result.timedOut || result.code !== 0) throw cliFailure(result, "status", "E_TAILSCALE_STOPPED");
  return parseDevices(result.stdout);
}
