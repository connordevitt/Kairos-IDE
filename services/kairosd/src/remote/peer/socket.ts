// KAI-191 (M21 section 6.2): the private end of a peer link that SSH carries. While sync is on,
// kairosd answers the peer surface on `<support>/run/peer.sock`. Any `peer-<name>.sock` beside it is
// the far end of another Kairos's, put there by an SSH forward. Both ends read the folder the same
// way, so neither needs Tailscale, a network port, or the other's address.
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { RemoteGateway, type GatewayOptions, type PeerGatewayHooks } from "../gateway.js";
import { CLOSE } from "../websocket.js";
import { peerSocketId } from "../gateway.js";
import { wellKnownHost, type WellKnownHost } from "./discovery.js";
import type { PeerRoute } from "./links.js";
import { unixFetch } from "./unix-route.js";

export const PEER_SOCKET = "peer.sock";
const FAR_SOCKET = /^peer-[0-9a-f]{12}\.sock$/;
const PROBE_TIMEOUT_MS = 10_000;

/** The file name of a forwarded socket. Short: a Unix socket path may have 103 bytes on macOS. */
export const farSocketName = (name: string): string => `peer-${createHash("sha256").update(name).digest("hex").slice(0, 12)}.sock`;

/** What a peer signs for over SSH. It names the host itself, so a signature fits one Kairos only. */
export const peerOrigin = (hostId: string): string => `kairos-peer://${hostId}`;

/** HTTP needs some host in the URL; the socket decides where it goes. */
export const socketRoute = (origin: string, socketPath: string): PeerRoute => ({ origin, http: "http://kairos-peer", ws: "ws://kairos-peer/ksp", socketPath });

export type FarHost = { host: WellKnownHost; socketPath: string };

/** Every other Kairos that answers on a forwarded socket in `dir`. A dead forward is skipped. */
export async function farHosts(dir: string): Promise<FarHost[]> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => FAR_SOCKET.test(name));
  const found = await Promise.all(names.map(async (name): Promise<FarHost | null> => {
    const socketPath = join(dir, name);
    try {
      const res = await unixFetch(socketPath)("http://kairos-peer/.well-known/kairos", { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      const host = res.ok ? wellKnownHost(await res.json()) : null;
      return host === null ? null : { host, socketPath };
    } catch {
      return null;
    }
  }));
  return found.filter((far): far is FarHost => far !== null);
}

export type PeerSocketOptions = Pick<GatewayOptions, "environmentId" | "protocol" | "store" | "accept" | "trace"> & {
  dir: string;
  hooks: () => PeerGatewayHooks | null;
  hostId: () => string | null;
  closeKsp: (id: string) => number;
  connectionsChanged?: () => void;
};

/** The socket itself, opened and closed with sync. */
export class PeerSocket {
  readonly #o: PeerSocketOptions;
  #gateway: RemoteGateway | null = null;
  #chain: Promise<void> = Promise.resolve();

  constructor(options: PeerSocketOptions) {
    this.#o = options;
  }

  get path(): string {
    return join(this.#o.dir, PEER_SOCKET);
  }

  far(): Promise<FarHost[]> {
    return farHosts(this.#o.dir);
  }

  /** Opens or closes the socket. Serialized, and a failure leaves the Tailscale route working. */
  set(open: boolean): Promise<void> {
    this.#chain = this.#chain.then(async () => {
      if (open === (this.#gateway !== null)) return;
      if (!open) {
        const gateway = this.#gateway!;
        this.#gateway = null;
        await gateway.close();
        return;
      }
      const gateway = new RemoteGateway({
        environmentId: this.#o.environmentId, protocol: this.#o.protocol, webDir: "", store: this.#o.store,
        publication: () => null, grant: () => null, device: async () => null, paired: () => {}, seen: () => {},
        accept: this.#o.accept, connectionsChanged: () => this.#o.connectionsChanged?.(), trace: this.#o.trace, peer: this.#o.hooks,
        peerOnly: { origin: () => { const id = this.#o.hostId(); return id === null ? null : peerOrigin(id); } },
      });
      await gateway.listenPrivately(this.path);
      this.#gateway = gateway;
    }).catch((error: unknown) => this.#o.trace("remote.peer_socket.failed", { message: String((error as Error)?.message ?? error).slice(0, 200) }));
    return this.#chain;
  }

  connectedPeers(): Set<string> {
    return this.#gateway?.connectedPeers() ?? new Set();
  }

  closePeer(hostId: string): number {
    const id = peerSocketId(hostId);
    const ksp = this.#o.closeKsp(id);
    return Math.max(ksp, this.#gateway?.closeDevice(id, CLOSE.revoked, "sync membership revoked") ?? 0);
  }
}
