// M21 section 6 discovery (KAI-193): the tailnet's desktops come from `tailscale status --json`
// through launch-devices.ts's TailnetSource (KAI-190), and each online one is probed with
// GET https://<dns-name>:<port>/.well-known/kairos. A Mac with sync on answers with
// `host { host_id, label, github_user_id, sync_protocol, peer_set_id }`; one with sync off, or no
// Kairos at all, is not a candidate. M12's gateway filters already limit that route to the same
// Tailscale owner. Probes run only while sync is on, at most every 30 s, or on a user's request.
import type { TailnetSource } from "../../launch-devices.js";
import { peerOrigin, type FarHost } from "./socket.js";

export type WellKnownHost = { host_id: string; label: string; github_user_id: number | null; sync_protocol: number; peer_set_id: string | null };

export type Located = {
  host: WellKnownHost;
  /** Tailscale's device: its MagicDNS name and online state. Empty for a host reached over SSH. */
  dnsName: string;
  online: boolean;
  /** The origin its gateway answers at and peers sign for: `https://<dns-name>:<port>`. */
  origin: string;
  /** KAI-191: the forwarded socket this host answers on, when SSH carries the link. */
  socketPath?: string;
  observedAt: number;
};

export type DiscoveryReading = { hosts: Located[]; tailnet: Map<string, { online: boolean; dnsName: string }>; note: string | null; at: number };

/** GET a .well-known URL; resolves its parsed `host` fields, or null (no Kairos, sync off, unreachable). */
export type WellKnownProbe = (origin: string) => Promise<WellKnownHost | null>;

export const DISCOVERY_MAX_AGE_MS = 30_000;
const PROBE_TIMEOUT_MS = 4_000;

/** Validates the `host` member of a .well-known answer. */
export function wellKnownHost(body: unknown): WellKnownHost | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b["service"] !== "kairos") return null;
  const h = b["host"] as Record<string, unknown> | undefined;
  if (typeof h !== "object" || h === null) return null;
  const id = h["host_id"];
  const label = h["label"];
  const gh = h["github_user_id"];
  const protocol = h["sync_protocol"];
  const set = h["peer_set_id"];
  if (typeof id !== "string" || id.length === 0 || id.length > 64 || typeof label !== "string" || label.length === 0) return null;
  if (!Number.isSafeInteger(protocol)) return null;
  return {
    host_id: id, label: label.slice(0, 64), sync_protocol: protocol as number,
    github_user_id: Number.isSafeInteger(gh) && (gh as number) > 0 ? (gh as number) : null,
    peer_set_id: typeof set === "string" && set.length > 0 && set.length <= 64 ? set : null,
  };
}

export const fetchWellKnown: WellKnownProbe = async (origin) => {
  try {
    const res = await fetch(`${origin}/.well-known/kairos`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) return null;
    return wellKnownHost(await res.json());
  } catch {
    return null;
  }
};

export class PeerDiscovery {
  readonly #tailnet: TailnetSource;
  readonly #probe: WellKnownProbe;
  readonly #port: () => number;
  readonly #now: () => number;
  readonly #far: () => Promise<FarHost[]>;
  #last: DiscoveryReading | null = null;
  #inflight: Promise<DiscoveryReading> | null = null;

  constructor(options: { tailnet: TailnetSource; probe?: WellKnownProbe; port: () => number; now?: () => number; far?: () => Promise<FarHost[]> }) {
    this.#tailnet = options.tailnet;
    this.#probe = options.probe ?? fetchWellKnown;
    this.#port = options.port;
    this.#now = options.now ?? Date.now;
    this.#far = options.far ?? (async () => []);
  }

  cached(): DiscoveryReading | null {
    return this.#last;
  }

  /** Where a host was last found, without probing. */
  located(hostId: string): Located | null {
    return this.#last?.hosts.find((h) => h.host.host_id === hostId) ?? null;
  }

  async scan(maxAgeMs = DISCOVERY_MAX_AGE_MS): Promise<DiscoveryReading> {
    if (this.#last !== null && this.#now() - this.#last.at <= maxAgeMs) return this.#last;
    this.#inflight ??= this.#read().then((reading) => {
      this.#last = reading;
      return reading;
    }).finally(() => { this.#inflight = null; });
    return this.#inflight;
  }

  async #read(): Promise<DiscoveryReading> {
    const [read, far] = await Promise.all([this.#tailnet.read(), this.#far().catch(() => [] as FarHost[])]);
    const port = this.#port();
    const desktops = (read.tailnet?.devices ?? []).filter((d) => d.desktop && !d.self && d.dnsName !== null);
    const tailnet = new Map(desktops.map((d) => [d.dnsName!, { online: d.online, dnsName: d.dnsName! }]));
    const hosts = (await Promise.all(desktops.filter((d) => d.online).map(async (d): Promise<Located | null> => {
      const origin = `https://${d.dnsName!}:${port}`;
      const host = await this.#probe(origin);
      return host === null ? null : { host, dnsName: d.dnsName!, online: d.online, origin, observedAt: this.#now() };
    }))).filter((h): h is Located => h !== null);
    // A Mac on the tailnet as well keeps its Tailscale route: SSH carries only those without one.
    const direct = new Set(hosts.map((h) => h.host.host_id));
    for (const { host, socketPath } of far) {
      if (direct.has(host.host_id)) continue;
      direct.add(host.host_id);
      hosts.push({ host, dnsName: "", online: true, origin: peerOrigin(host.host_id), socketPath, observedAt: this.#now() });
    }
    return { hosts, tailnet, note: read.note, at: this.#now() };
  }
}
