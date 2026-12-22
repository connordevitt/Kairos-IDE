// M21 section 6 in kairosd (KAI-193 lane L2): the sync switch, GitHub identity, discovery, joins
// with a six-digit code, membership (peer_hosts), the gateway's peer hooks, outbound links, and
// revocation.
//
// Ships dark: with sync off (the default) this Mac runs no discovery, dials nobody, accepts no
// peer connection, answers /api/peer/* with 404, and adds no host fields to /.well-known/kairos.
// Membership lives in a cache read synchronously by the gateway on every peer request, refreshed
// after every local write and after every peer_hosts change the sync engine applies, so a
// revocation from any member closes the revoked host's sockets at once (target: within 1 s).
import { hostname } from "node:os";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "../../ksp/handlers.js";
import type { Receipt } from "../../ksp/receipted.js";
import type { HostKey } from "../../sync/contract.js";
import { canonicalJwk, publicJwk, thumbprint, type PublicJwk } from "../crypto.js";
import { HttpRefusal, type PeerGatewayHooks } from "../gateway.js";
import { NONCE, newNonce, peerApprovalMessage, peerJoinMessage, peerStatusMessage, shortAuthString, verifyEs256 } from "./crypto.js";
import type { PeerLinks } from "./contract.js";
import { PeerDiscovery, type Located } from "./discovery.js";
import { GithubIdentity, type GithubAccount } from "./github.js";
import { PeerDialer, type PeerRoute, routeFetch } from "./links.js";
import type { PeerHostRow, PeerJoinRow, PeerSettingsRow, PeerStore } from "./store.js";
import { capital, THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";
import { peerOrigin, socketRoute } from "./socket.js";

/** L1's host identity (sync/contract.ts HostKey plus the host_id), or null until the engine exists. */
export interface PeerIdentity {
  hostId(): string;
  key(): HostKey;
  /** Replaces the host key, same host_id (L1's engine.rotateHostKey): rejoining after a revocation needs a new one. */
  rotateKey(): Promise<HostKey>;
}

/** What the peer service needs of M12's RemoteService. */
export interface RemoteFacade {
  status(): { enabled: boolean; phase: "off" | "starting" | "on" | "degraded" | "stopping"; https_port: number };
  /** Turns M12 remote access on through its own switch and checklist. */
  enable(role: string): Promise<void>;
  attachPeer(hooks: PeerGatewayHooks | null): void;
  origin(): string | null;
  closePeer(hostId: string): number;
  connectedPeers(): Set<string>;
}

export type PeerServiceOptions = {
  store: PeerStore;
  remote: RemoteFacade;
  identity: () => PeerIdentity | null;
  github: GithubIdentity;
  discovery: PeerDiscovery;
  /** L1's sync protocol major, announced on .well-known. */
  syncProtocol: number;
  newId: () => string;
  label?: () => string;
  /** KAI-191: the private socket an SSH-carried link uses, open while sync is on. */
  socket?: { set(open: boolean): Promise<void> };
  /** Production: `https://<dns>:<port>` everywhere. Tests map an origin to 127.0.0.1. */
  routeFor?: (origin: string) => PeerRoute;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  clientVersion?: string;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
  /**
   * Loads this Mac's identity (L1's engine host key, from the Keychain) on first need: when sync is
   * on at start or is being turned on. Absent: identity() is all there is. A Mac with sync off never
   * reads or creates a host key.
   */
  loadIdentity?: () => Promise<void>;
  /** Pushes a KSP event to local desktop and cli clients (`peer.state`). */
  broadcast?: (type: string, body: object) => void;
  /** A join request lives this long (M12's pairing code lives 10 minutes too). */
  joinTtlMs?: number;
  joinPollMs?: number;
  discoveryMs?: number;
  dialer?: { backoffMs?: readonly number[]; tickMs?: number; wakeGapMs?: number };
};

export type PeerMemberView = {
  host_id: string; label: string; github_user_id: number; self: boolean; approved_by: string; approved_at: string; revoked_at: string | null;
  online: boolean | null; connected: boolean; dns_name: string | null;
};
export type PeerJoinView = {
  join_id: string; direction: "in" | "out"; host_id: string; label: string; member_host_id: string; member_label: string; code: string;
  state: PeerJoinRow["state"]; attention_id: string | null; created_at: string; expires_at: string; decided_at: string | null;
};
export type SyncSwitchView = {
  enabled: boolean; available: boolean; note: string | null; host_id: string | null; label: string; peer_set_id: string | null;
  remote_phase: "off" | "starting" | "on" | "degraded" | "stopping";
  /** L3 (M21 section 7): sync every evidence file, not just the recent ones. */
  keep_all_evidence: boolean;
  /** KAI-343: automatically update connected peers/nodes after a drain succeeds (default true). */
  auto_update_peers: boolean;
};

/** The sync switch as in-process consumers read it. */
export type SyncSettings = { enabled: boolean; keep_all_evidence: boolean; auto_update_peers: boolean };

const JOIN_TTL_MS = 10 * 60_000;
const JOIN_POLL_MS = 2_000;
const DISCOVERY_MS = 30_000;
const NOT_AVAILABLE = "Sync is not available in this Kairos build yet (the sync engine or host key is missing).";

const PEER_ORIGIN = peerOrigin("");
const defaultRoute = (origin: string): PeerRoute => ({ origin, http: origin, ws: `${origin.replace(/^https:/, "wss:")}/ksp` });
const label64 = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, 64) : "");

export function joinView(row: PeerJoinRow): PeerJoinView {
  const code = shortAuthString({ joiner_key: JSON.parse(row.public_key_jwk) as PublicJwk, member_key: JSON.parse(row.member_key_jwk) as PublicJwk, joiner_nonce: row.joiner_nonce, member_nonce: row.member_nonce });
  return {
    join_id: row.join_id, direction: row.direction, host_id: row.host_id, label: row.label, member_host_id: row.member_host_id, member_label: row.member_label,
    code, state: row.state, attention_id: row.attention_id, created_at: row.created_at, expires_at: row.expires_at, decided_at: row.decided_at,
  };
}

export class PeerService {
  readonly #o: PeerServiceOptions;
  readonly #now: () => number;
  readonly #dialer: PeerDialer;
  #settings: PeerSettingsRow = { enabled: 0, keep_all_evidence: 0, auto_update_peers: 1, peer_set_id: null, updated_at: null };
  #hosts: PeerHostRow[] = [];
  readonly #knownDns = new Map<string, string>();
  #discoveryTimer: NodeJS.Timeout | null = null;
  #sweepTimer: NodeJS.Timeout | null = null;
  readonly #polls = new Map<string, NodeJS.Timeout>();
  #started = false;
  #closed = false;

  constructor(options: PeerServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#dialer = new PeerDialer({
      self: () => {
        const id = this.#o.identity();
        return id === null ? null : { hostId: id.hostId(), key: id.key() };
      },
      targets: () => this.#dialTargets(),
      route: async (hostId) => {
        // A member not found (or offline) in the last reading: look again, at most every 5 s.
        let located = this.#o.discovery.located(hostId);
        if (located === null || !located.online) {
          await this.#o.discovery.scan(5_000).catch(() => null);
          located = this.#o.discovery.located(hostId);
        }
        return located === null || !located.online ? null : this.#route(located.origin);
      },
      refused: () => void this.reload(),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.WebSocket === undefined ? {} : { WebSocket: options.WebSocket }),
      ...(options.clientVersion === undefined ? {} : { clientVersion: options.clientVersion }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.trace === undefined ? {} : { trace: options.trace }),
      ...options.dialer,
    });
    // A link up or down changes members' `connected`: tell the desktop.
    this.#dialer.onPeer((link) => {
      this.#pushState();
      void link.closed.then(() => this.#pushState());
    });
  }

  /** M21: the `peer.state` push: the switch, this Mac's own join and live links, sent when it changes. */
  async stateView(): Promise<Record<string, unknown>> {
    const sync = this.switchView();
    const joins = await this.#o.store.joins();
    const identity = this.#o.identity();
    const self = identity?.hostId() ?? null;
    const set = this.#settings.peer_set_id;
    const others = set === null ? [] : this.#liveMembers().filter((h) => h.host_id !== self && h.peer_set_id === set).map((h) => h.host_id);
    const inbound = this.#o.remote.connectedPeers();
    return {
      enabled: sync.enabled, member: others.length > 0, peer_set_id: sync.peer_set_id, sync,
      my_join: this.#myJoin(joins), pending_joins: joins.filter((j) => j.direction === "in" && j.state === "pending").length,
      connected: [...new Set(others.filter((h) => this.#dialer.connected(h) || inbound.has(h)))].sort(),
    };
  }

  #lastState = "";
  #stateQueued = false;

  #pushState(): void {
    if (this.#o.broadcast === undefined || this.#stateQueued || this.#closed) return;
    this.#stateQueued = true;
    setImmediate(() => {
      this.#stateQueued = false;
      void this.stateView().then((body) => {
        const text = JSON.stringify(body);
        if (text === this.#lastState || this.#closed) return;
        this.#lastState = text;
        this.#o.broadcast!("peer.state", { ...body, observed_at: new Date(this.#now()).toISOString() });
      }).catch(() => { /* the next change pushes again */ });
    });
  }

  /** This Mac's newest outbound join while it is pending or was decided in the last ten minutes. */
  #myJoin(joins: PeerJoinRow[]): PeerJoinView | null {
    const out = joins.filter((j) => j.direction === "out").sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
    if (out === undefined) return null;
    if (out.state !== "pending" && Date.parse(out.decided_at ?? out.created_at) < this.#now() - 10 * 60_000) return null;
    return joinView(out);
  }

  /** The PeerLinks seam (L1, L3, L5): outbound links to every connected member. */
  get links(): PeerLinks {
    return this.#dialer;
  }

  #trace(event: string, fields: object = {}): void {
    this.#o.trace?.(event, fields);
  }

  /** Over SSH an origin names a host, not an address: discovery knows the socket it answers on now. */
  #route(origin: string): PeerRoute {
    if (!origin.startsWith(PEER_ORIGIN)) return (this.#o.routeFor ?? defaultRoute)(origin);
    const socketPath = this.#o.discovery.located(origin.slice(PEER_ORIGIN.length))?.socketPath;
    return socketPath === undefined ? failWith(kspError("E_NOT_FOUND", `the link to the other ${THIS_HOST} is down`)) : socketRoute(origin, socketPath);
  }

  #label(): string {
    return label64(this.#o.label?.() ?? (hostname().replace(/\.local$/, "") || capital(THIS_HOST))) || capital(THIS_HOST);
  }

  get enabled(): boolean {
    return this.#settings.enabled === 1;
  }

  /** This Mac's live (unrevoked) row in its peer set, or null. */
  #selfRow(): PeerHostRow | null {
    const identity = this.#o.identity();
    if (identity === null || this.#settings.peer_set_id === null) return null;
    const thumb = identity.key().thumbprint();
    return this.#hosts.find((h) => h.key_thumbprint === thumb && h.revoked_at === null && h.peer_set_id === this.#settings.peer_set_id) ?? null;
  }

  /** Live rows of this Mac's peer set, one per host (a host's current key). */
  #liveMembers(): PeerHostRow[] {
    const set = this.#settings.peer_set_id;
    return set === null ? [] : this.#hosts.filter((h) => h.revoked_at === null && h.peer_set_id === set);
  }

  #dialTargets(): { hostId: string; label: string }[] {
    if (!this.enabled || this.#selfRow() === null) return [];
    const self = this.#o.identity()!.hostId();
    return this.#liveMembers().filter((h) => h.host_id !== self).map((h) => ({ hostId: h.host_id, label: h.label }));
  }

  // ---- lifecycle ----

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    await this.reload();
    if (this.enabled) await this.#loadIdentity();
    // A join this Mac asked for before a restart keeps polling its member.
    this.#pendingOut = (await this.#o.store.joins(true)).filter((j) => j.direction === "out");
    this.#o.remote.attachPeer(this.hooks);
    this.#sweepTimer = setInterval(() => void this.#o.store.sweep().then((expired) => (expired.length > 0 ? this.reload() : undefined)).catch(() => {}), 60_000);
    this.#sweepTimer.unref();
    if (this.enabled) this.#begin();
  }

  /**
   * Re-reads settings and membership. Called after this service's writes and by the sync engine
   * after it applies a peer_hosts change from another Mac (onApplied), so revocations close links.
   */
  /** M21: `sync.enabled`, `sync.keep_all_evidence`, and `sync.auto_update_peers` for in-process consumers. */
  syncSettings(): SyncSettings {
    return { enabled: this.enabled, keep_all_evidence: this.#settings.keep_all_evidence === 1, auto_update_peers: (this.#settings.auto_update_peers ?? 1) === 1 };
  }

  /**
   * KAI-343: current host IDs to list in `sync.status` / `sync.catalog`. Returns null until
   * Tailnet discovery has scanned once (so startup doesn't blink empty). Afterwards, keeps self,
   * live members currently connected (covers Tailscale and SSH-linked nodes), and live members
   * still present on Tailnet (including sleeping ones via cached DNS name).
   */
  currentHostIds(): ReadonlySet<string> | null {
    const reading = this.#o.discovery.cached();
    if (reading === null) return null;
    const self = this.#o.identity()?.hostId() ?? null;
    const inbound = this.#o.remote.connectedPeers();
    for (const found of reading.hosts) {
      if (found.dnsName !== "") this.#knownDns.set(found.host.host_id, found.dnsName);
    }
    const ids = new Set<string>();
    if (self !== null) ids.add(self);
    for (const h of this.#liveMembers()) {
      const id = h.host_id;
      const connected = this.#dialer.connected(id) || inbound.has(id);
      const located = this.#o.discovery.located(id);
      const dns = located?.dnsName || this.#knownDns.get(id) || "";
      if (id === self || connected || located !== null || (dns !== "" && reading.tailnet.has(dns))) ids.add(id);
    }
    return ids;
  }

  readonly #settingsListeners = new Set<(settings: SyncSettings) => void>();

  /** Called after either setting changes (here or at start-up). Returns unsubscribe. */
  onSettings(cb: (settings: SyncSettings) => void): () => void {
    this.#settingsListeners.add(cb);
    return () => void this.#settingsListeners.delete(cb);
  }

  async reload(): Promise<void> {
    const [settings, hosts] = await Promise.all([this.#o.store.settings(), this.#o.store.hosts()]);
    const changed = settings.enabled !== this.#settings.enabled || settings.keep_all_evidence !== this.#settings.keep_all_evidence || (settings.auto_update_peers ?? 1) !== (this.#settings.auto_update_peers ?? 1);
    this.#settings = settings;
    if (changed) {
      const view = this.syncSettings();
      for (const cb of this.#settingsListeners) {
        try {
          cb(view);
        } catch { /* a listener's failure never blocks the switch */ }
      }
    }
    this.#hosts = hosts;
    this.#enforce();
    this.#pushState();
  }

  /** Closes every inbound and outbound link that membership no longer allows. */
  #enforce(): void {
    const live = new Set(this.enabled && this.#selfRow() !== null ? this.#liveMembers().map((h) => h.host_id) : []);
    for (const hostId of this.#o.remote.connectedPeers()) if (!live.has(hostId)) this.#o.remote.closePeer(hostId);
    if (!this.enabled) this.#dialer.stop();
    else this.#dialer.reconcile();
  }

  #begin(): void {
    if (this.#closed) return;
    void this.#o.socket?.set(true);
    this.#dialer.start();
    if (this.#discoveryTimer === null) {
      // Each scan also reports members online again, so their backoff resets (a network change).
      this.#discoveryTimer = setInterval(() => void this.#rescan(), this.#o.discoveryMs ?? DISCOVERY_MS);
      this.#discoveryTimer.unref();
    }
    void this.#rescan();
    for (const join of this.#pendingOut) this.#pollJoin(join);
  }

  #pendingOut: PeerJoinRow[] = [];

  async #rescan(): Promise<void> {
    if (!this.enabled) return;
    const before = new Set(this.#o.discovery.cached()?.hosts.filter((h) => h.online).map((h) => h.host.host_id) ?? []);
    const reading = await this.#o.discovery.scan(0).catch(() => null);
    if (reading === null) return;
    const appeared = reading.hosts.some((h) => h.online && !before.has(h.host.host_id) && !this.#dialer.connected(h.host.host_id));
    if (appeared) this.#dialer.wake();
    else this.#dialer.reconcile();
  }

  #end(): void {
    if (this.#discoveryTimer !== null) clearInterval(this.#discoveryTimer);
    this.#discoveryTimer = null;
    for (const timer of this.#polls.values()) clearTimeout(timer);
    this.#polls.clear();
    void this.#o.socket?.set(false);
    this.#dialer.stop();
    for (const hostId of this.#o.remote.connectedPeers()) this.#o.remote.closePeer(hostId);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#sweepTimer !== null) clearInterval(this.#sweepTimer);
    this.#o.remote.attachPeer(null);
    this.#end();
  }

  // ---- gateway hooks ----

  readonly hooks: PeerGatewayHooks = {
    wellKnown: () => this.#wellKnown(),
    join: (body, context) => this.#receiveJoin(body, context.origin),
    joinStatus: (body, context) => this.#joinStatus(body, context.origin),
    member: (hostId) => {
      if (!this.enabled || this.#selfRow() === null) return null;
      const row = this.#liveMembers().find((h) => h.host_id === hostId && h.host_id !== this.#o.identity()?.hostId());
      return row === undefined ? null : { hostId: row.host_id, label: row.label, publicKeyJwk: row.public_key_jwk };
    },
  };

  #wellKnown(): Record<string, unknown> | null {
    const identity = this.#o.identity();
    if (!this.enabled || identity === null || this.#settings.peer_set_id === null) return null;
    return {
      host_id: identity.hostId(), label: this.#label(), github_user_id: this.#o.github.cached()?.user_id ?? null,
      sync_protocol: this.#o.syncProtocol, peer_set_id: this.#settings.peer_set_id,
    };
  }

  /** POST /api/peer/join on a member. Refusals are HttpRefusals, answered as JSON errors. */
  async #receiveJoin(body: Record<string, unknown>, origin: string): Promise<object> {
    const identity = this.#o.identity();
    const self = this.#selfRow();
    if (identity === null || self === null) throw new HttpRefusal(409, "E_REFUSED", `this ${THIS_HOST} is not a member of a peer set`);
    const hostId = body["host_id"];
    const label = label64(body["label"]);
    const key = publicJwk(body["public_key_jwk"]);
    const githubUserId = body["github_user_id"];
    const nonce = body["nonce"];
    const signature = body["signature"];
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 64 || label === "" || key === null || !Number.isSafeInteger(githubUserId) || (githubUserId as number) <= 0
        || typeof nonce !== "string" || !NONCE.test(nonce) || typeof signature !== "string") {
      throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "send host_id, label, a P-256 public_key_jwk, github_user_id, nonce, and signature");
    }
    if (hostId === identity.hostId()) throw new HttpRefusal(400, "E_INVALID_ARGUMENT", `a ${THIS_HOST} cannot join itself`);
    const thumb = thumbprint(key);
    if (!verifyEs256(key, peerJoinMessage(origin, hostId, githubUserId as number, nonce, thumb), signature)) {
      this.#trace("peer.join.bad_signature", { host: hostId });
      throw new HttpRefusal(401, "E_PAIRING_INVALID", "the join signature does not match the key it offers");
    }
    const account = await this.#o.github.read();
    if (account.user_id === null) throw new HttpRefusal(409, "E_GH_AUTH", `this ${THIS_HOST} cannot read its GitHub account now, so it cannot check yours`);
    if (account.user_id !== githubUserId) {
      this.#trace("peer.join.other_account", { host: hostId });
      throw new HttpRefusal(403, "E_REFUSED", `this ${THIS_HOST} syncs with a different GitHub account; sign in to the same account on both ${THIS_HOST_PLURAL}`);
    }
    const memberNonce = newNonce();
    let join: PeerJoinRow;
    try {
      join = await this.#o.store.joinReceive({
        host_id: hostId, label, public_key_jwk: canonicalJwk(key), key_thumbprint: thumb, github_user_id: githubUserId, joiner_nonce: nonce, member_nonce: memberNonce,
        member_host_id: identity.hostId(), member_label: self.label, member_key_jwk: canonicalJwk(identity.key().publicJwk()), peer_set_id: self.peer_set_id, ttl_ms: this.#o.joinTtlMs ?? JOIN_TTL_MS,
      });
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === "E_DEVICE_REVOKED") throw new HttpRefusal(403, "E_DEVICE_REVOKED", "this host key was revoked; rejoining needs a new key");
      if (code === "E_INVALID_ARGUMENT") throw new HttpRefusal(409, "E_INVALID_ARGUMENT", (error as Error).message);
      throw error;
    }
    this.#trace("peer.join.received", { join: join.join_id, host: hostId });
    this.#pushState();
    return {
      join_id: join.join_id, member: { host_id: identity.hostId(), label: self.label, public_key_jwk: identity.key().publicJwk() },
      member_nonce: memberNonce, peer_set_id: self.peer_set_id, expires_at: join.expires_at,
    };
  }

  async #joinStatus(body: Record<string, unknown>, origin: string): Promise<object> {
    const joinId = body["join_id"];
    const hostId = body["host_id"];
    const signature = body["signature"];
    if (typeof joinId !== "string" || typeof hostId !== "string" || typeof signature !== "string") throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "send join_id, host_id, and signature");
    const join = await this.#o.store.join(joinId);
    if (join === null || join.direction !== "in" || join.host_id !== hostId || !verifyEs256(join.public_key_jwk, peerStatusMessage(origin, hostId, joinId), signature)) {
      throw new HttpRefusal(404, "E_NOT_FOUND", "no such join request");
    }
    const state = join.state === "pending" && Date.parse(join.expires_at) <= this.#now() ? "expired" : join.state;
    if (state !== "approved") return { state };
    // Every live member row of the set, so the new Mac trusts the others before sync catches up.
    return { state, peer_set_id: join.peer_set_id, hosts: this.#liveMembers().filter((h) => h.peer_set_id === join.peer_set_id) };
  }

  // ---- KSP operations (peer/register.ts) ----

  /** KAI-191: the sync key became readable after start (own-keychain.ts): load it, and link at once. */
  async identityReady(): Promise<void> {
    await this.#loadIdentity();
    await this.reload();
    await this.rescan();
  }

  /** KAI-191: looks for members now, and dials those that are back. */
  async rescan(): Promise<void> {
    if (!this.enabled) return;
    await this.#rescan();
  }

  /** KAI-191: another host as an SSH-carried link needs it: approved, linked from here, or waiting with a code. */
  async far(hostId: string): Promise<{ member: boolean; connected: boolean; code: string | null }> {
    const member = this.#selfRow() !== null && this.#liveMembers().some((h) => h.host_id === hostId);
    const waiting = member ? undefined : (await this.#o.store.joins(true)).find((j) => j.direction === "in" && j.state === "pending" && j.host_id === hostId);
    return { member, connected: member && this.#dialer.connected(hostId), code: waiting === undefined ? null : joinView(waiting).code };
  }

  async #loadIdentity(): Promise<void> {
    if (this.#o.identity() !== null || this.#o.loadIdentity === undefined) return;
    try {
      await this.#o.loadIdentity();
    } catch (error) {
      this.#trace("peer.identity_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }

  #available(): PeerIdentity {
    const identity = this.#o.identity();
    return identity ?? failWith(kspError("E_REFUSED", NOT_AVAILABLE));
  }

  switchView(): SyncSwitchView {
    const identity = this.#o.identity();
    const revoked = identity !== null && this.#hosts.some((h) => h.key_thumbprint === identity.key().thumbprint() && h.revoked_at !== null);
    // Not loaded yet (sync off) but loadable: available, and the key is read when sync turns on.
    const note = identity === null && this.#o.loadIdentity === undefined ? NOT_AVAILABLE
      : revoked ? `Another ${THIS_HOST} removed this ${THIS_HOST} from the peer set. Join again to sync; that needs a new approval.`
      : null;
    return {
      enabled: this.enabled, available: identity !== null || this.#o.loadIdentity !== undefined, note, host_id: identity?.hostId() ?? null, label: this.#label(),
      peer_set_id: this.#settings.peer_set_id, remote_phase: this.#o.remote.status().phase,
      keep_all_evidence: this.#settings.keep_all_evidence === 1,
      auto_update_peers: (this.#settings.auto_update_peers ?? 1) === 1,
    };
  }

  async github(force: boolean): Promise<GithubAccount> {
    return this.#o.github.read(force);
  }

  /** The account a join or a first Mac needs: E_GH_MISSING or E_GH_AUTH with the sign-in guidance otherwise. */
  async #signedIn(): Promise<number> {
    const account = await this.#o.github.read(true);
    if (account.user_id !== null) return account.user_id;
    return failWith(kspError(account.state === "missing" ? "E_GH_MISSING" : account.state === "signed_out" ? "E_GH_AUTH" : "E_GH_FAILED", account.guidance ?? "GitHub is not available"));
  }

  #selfRowArgs(identity: PeerIdentity, githubUserId: number, peerSetId: string): Record<string, unknown> {
    const key = identity.key();
    const approvedAt = new Date(this.#now()).toISOString();
    const fields = { peer_set_id: peerSetId, host_id: identity.hostId(), key_thumbprint: key.thumbprint(), github_user_id: githubUserId, approved_by: identity.hostId(), approved_at: approvedAt };
    return { ...fields, label: this.#label(), public_key_jwk: canonicalJwk(key.publicJwk()), approver_signature: key.sign(peerApprovalMessage(fields)) };
  }

  async configure(body: Record<string, unknown>, role: string): Promise<{ sync: SyncSwitchView; receipt: Receipt }> {
    const { receipt } = await this.#o.store.configure(body, role, async (picked) => {
      if (picked["enabled"] !== true) return picked;
      await this.#loadIdentity();
      const identity = this.#available();
      if (this.#settings.peer_set_id !== null) return picked;
      // The first Mac to turn sync on creates the peer set and approves itself.
      return { ...picked, self: this.#selfRowArgs(identity, await this.#signedIn(), this.#o.newId()) };
    });
    const was = this.enabled;
    await this.reload();
    if (this.enabled) {
      // Without the gateway a Mac can neither be reached nor join (M21 section 6 "The sync switch").
      if (!this.#o.remote.status().enabled) await this.#o.remote.enable(role);
      if (!was) this.#begin();
      void this.#o.github.read();
    } else if (was) this.#end();
    this.#trace("peer.configured", { enabled: this.enabled });
    this.#pushState();
    return { sync: this.switchView(), receipt };
  }

  async list(refresh: boolean): Promise<object> {
    await this.reload();
    const identity = this.#o.identity();
    const github = await this.#o.github.read();
    const reading = this.enabled ? await this.#o.discovery.scan(refresh ? 0 : undefined).catch(() => this.#o.discovery.cached()) : null;
    const set = this.#settings.peer_set_id;
    const members = set === null ? [] : this.#memberViews(set);
    const memberIds = new Set(this.#liveMembers().map((h) => h.host_id));
    const candidates = (reading?.hosts ?? []).filter((h) => h.host.host_id !== identity?.hostId()).map((h: Located) => ({
      host_id: h.host.host_id, label: h.host.label, dns_name: h.dnsName, github_user_id: h.host.github_user_id,
      same_account: github.user_id !== null && h.host.github_user_id === github.user_id,
      peer_set_id: h.host.peer_set_id, member: memberIds.has(h.host.host_id), sync_protocol: h.host.sync_protocol,
    }));
    const rows = await this.#o.store.joins();
    const joins = rows.map(joinView);
    const pendingJoins = rows.filter((j) => j.direction === "in" && j.state === "pending").map(joinView);
    return { sync: this.switchView(), github, members, candidates, joins, my_join: this.#myJoin(rows), pending_joins: pendingJoins, observed_at: new Date(this.#now()).toISOString() };
  }

  #memberViews(set: string): PeerMemberView[] {
    const identity = this.#o.identity();
    const inbound = this.#o.remote.connectedPeers();
    // One row per host: its live key, else its latest revoked one.
    const byHost = new Map<string, PeerHostRow>();
    for (const row of this.#hosts.filter((h) => h.peer_set_id === set)) {
      const held = byHost.get(row.host_id);
      if (held === undefined || (held.revoked_at !== null && (row.revoked_at === null || row.approved_at > held.approved_at))) byHost.set(row.host_id, row);
    }
    return [...byHost.values()].map((h) => {
      const located = this.#o.discovery.located(h.host_id);
      const self = h.host_id === identity?.hostId();
      return {
        host_id: h.host_id, label: h.label, github_user_id: h.github_user_id, self, approved_by: h.approved_by, approved_at: h.approved_at, revoked_at: h.revoked_at,
        online: self ? true : located === null ? (this.#o.discovery.cached() === null ? null : false) : located.online,
        connected: !self && (this.#dialer.connected(h.host_id) || inbound.has(h.host_id)),
        dns_name: located?.dnsName || null,
      };
    });
  }

  /** peer.join_request on a joining Mac: asks a member found by discovery, and shows the code. */
  async joinRequest(body: Record<string, unknown>, role: string): Promise<{ join: PeerJoinView; receipt: Receipt }> {
    const { result, receipt } = await this.#o.store.joinRequest(body, role, async (picked) => {
      let identity = this.#available();
      if (!this.enabled) return failWith(kspError("E_REFUSED", `turn sync on before joining another ${THIS_HOST}`));
      const githubUserId = await this.#signedIn();
      // A member named directly, or any reachable same-account member of the named peer set.
      let hostId = typeof picked["host_id"] === "string" ? picked["host_id"] : null;
      if (hostId === null) {
        const setId = picked["peer_set_id"];
        if (typeof setId !== "string") return failWith(kspError("E_INVALID_ARGUMENT", "send host_id or peer_set_id"));
        const reading = await this.#o.discovery.scan(0).catch(() => this.#o.discovery.cached());
        const self = identity.hostId();
        const pick = (reading?.hosts ?? []).find((h) => h.online && h.host.peer_set_id === setId && h.host.github_user_id === githubUserId && h.host.host_id !== self);
        if (pick === undefined) return failWith(kspError("E_NOT_FOUND", `no ${THIS_HOST} of that peer set is reachable with sync on; check that one is awake, on Tailscale, and has sync turned on`));
        hostId = pick.host.host_id;
      }
      const located = this.#o.discovery.located(hostId) ?? ((await this.#o.discovery.scan(0)), this.#o.discovery.located(hostId));
      if (located === null || !located.online) return failWith(kspError("E_NOT_FOUND", `that ${THIS_HOST} is not reachable with sync on; check that it is awake, on Tailscale, and has sync turned on`));
      if (located.host.github_user_id !== githubUserId) return failWith(kspError("E_REFUSED", `that ${THIS_HOST} syncs with a different GitHub account; sign in to the same account on both ${THIS_HOST_PLURAL}`));
      if (located.host.peer_set_id === null) return failWith(kspError("E_REFUSED", `that ${THIS_HOST} is not in a peer set yet`));
      // A Mac another member revoked does not learn it (its links are gone), so asking a Mac of its
      // own set again is a rejoin; only a live link proves it is still a member.
      if (this.#dialer.connected(hostId)) return failWith(kspError("E_REFUSED", `that ${THIS_HOST} is already in this ${THIS_HOST}'s peer set`));
      const self = identity.hostId();
      if (located.host.peer_set_id !== this.#settings.peer_set_id && this.#liveMembers().some((h) => h.host_id !== self)) {
        return failWith(kspError("E_REFUSED", `this ${THIS_HOST} already syncs with other ${THIS_HOST_PLURAL}; remove it from that peer set (or turn their sync off) before joining another`));
      }
      // A key another member revoked never comes back: rejoining needs a new one.
      if (this.#hosts.some((h) => h.key_thumbprint === identity.key().thumbprint() && h.revoked_at !== null)) {
        await identity.rotateKey();
        identity = this.#available();
      }
      const route = this.#route(located.origin);
      const ask = (key: HostKey, nonce: string) => this.#post(route, "/api/peer/join", {
        host_id: identity.hostId(), label: this.#label(), public_key_jwk: key.publicJwk(), github_user_id: githubUserId, nonce,
        signature: key.sign(peerJoinMessage(located.origin, identity.hostId(), githubUserId, nonce, key.thumbprint())),
      });
      let key = identity.key();
      let nonce = newNonce();
      let answer: Record<string, unknown>;
      try {
        answer = await ask(key, nonce);
      } catch (error) {
        // The member says this key was revoked: rejoining needs a new key, made once, here.
        if ((error as { error?: { code?: string } }).error?.code !== "E_DEVICE_REVOKED") throw error;
        this.#trace("peer.join.rotating_key", { member: hostId });
        key = await identity.rotateKey();
        nonce = newNonce();
        answer = await ask(key, nonce);
      }
      const member = answer["member"] as { host_id?: unknown; label?: unknown; public_key_jwk?: unknown } | undefined;
      const memberKey = publicJwk(member?.public_key_jwk);
      const memberNonce = answer["member_nonce"];
      if (member?.host_id !== hostId || memberKey === null || typeof memberNonce !== "string" || !NONCE.test(memberNonce) || typeof answer["join_id"] !== "string" || typeof answer["expires_at"] !== "string") {
        return failWith(kspError("E_REFUSED", `the other ${THIS_HOST} answered the join request with something Kairos cannot use`));
      }
      return {
        join_id: answer["join_id"], host_id: identity.hostId(), label: this.#label(), public_key_jwk: canonicalJwk(key.publicJwk()), key_thumbprint: key.thumbprint(),
        github_user_id: githubUserId, joiner_nonce: nonce, member_nonce: memberNonce, member_host_id: hostId, member_label: label64(member.label) || located.host.label,
        member_key_jwk: canonicalJwk(memberKey), member_origin: located.origin, peer_set_id: answer["peer_set_id"] ?? located.host.peer_set_id, expires_at: answer["expires_at"],
      };
    });
    this.#pendingOut = this.#pendingOut.filter((j) => j.join_id !== result.join.join_id).concat(result.join.state === "pending" ? [result.join] : []);
    if (result.join.state === "pending") this.#pollJoin(result.join);
    return { join: joinView(result.join), receipt };
  }

  async #post(route: PeerRoute, path: string, body: object): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await routeFetch(route, this.#o.fetch)(`${route.http}${path}`, {
        method: "POST", headers: { "Content-Type": "application/json", Origin: route.origin, ...route.headers }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000),
      });
    } catch (error) {
      return failWith(kspError("E_NOT_FOUND", `the other ${THIS_HOST} did not answer: ${(error as Error).message.slice(0, 200)}`));
    }
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return answer;
    const error = (answer["error"] ?? {}) as { code?: unknown; message?: unknown };
    const message = typeof error.message === "string" ? error.message : `the other ${THIS_HOST} refused (HTTP ${res.status})`;
    const code = error.code === "E_GH_AUTH" || error.code === "E_PAIRING_INVALID" || error.code === "E_NOT_FOUND" || error.code === "E_TOO_MANY_REQUESTS" || error.code === "E_DEVICE_REVOKED" ? error.code : "E_REFUSED";
    return failWith(kspError(code, message));
  }

  /** Polls a pending outbound join until the member decides or it expires. */
  #pollJoin(join: PeerJoinRow): void {
    if (this.#polls.has(join.join_id) || this.#closed || join.member_origin === null) return;
    const tick = async () => {
      this.#polls.delete(join.join_id);
      if (this.#closed || !this.enabled) return;
      const identity = this.#o.identity();
      if (identity === null) return;
      let state: string | null = null;
      let hosts: unknown[] = [];
      try {
        const answer = await this.#post(this.#route(join.member_origin!), "/api/peer/join_status", {
          join_id: join.join_id, host_id: join.host_id, signature: identity.key().sign(peerStatusMessage(join.member_origin!, join.host_id, join.join_id)),
        });
        state = typeof answer["state"] === "string" ? answer["state"] : null;
        hosts = Array.isArray(answer["hosts"]) ? answer["hosts"] : [];
      } catch {
        state = null; // Unreachable for now: try again until the join expires.
      }
      if (state === null && Date.parse(join.expires_at) <= this.#now()) state = "expired";
      if (state === "approved" || state === "denied" || state === "expired") {
        const checked = state === "approved" ? this.#checkedRows(hosts, join) : [];
        if (state === "approved" && checked === null) state = "denied";
        await this.#o.store.joinOutcome({ join_id: join.join_id, state, hosts: checked ?? [] });
        this.#pendingOut = this.#pendingOut.filter((j) => j.join_id !== join.join_id);
        this.#trace("peer.join.outcome", { join: join.join_id, state });
        await this.reload();
        return;
      }
      this.#polls.set(join.join_id, setTimeout(() => void tick(), this.#o.joinPollMs ?? JOIN_POLL_MS));
    };
    this.#polls.set(join.join_id, setTimeout(() => void tick(), this.#o.joinPollMs ?? JOIN_POLL_MS));
  }

  /**
   * The member rows an approval sent: each must carry a valid approver signature by a key in the
   * same answer (the first Mac signs its own), and this Mac's own row must be among them. Null when
   * they do not check out, and then the join counts as denied.
   */
  #checkedRows(raw: unknown[], join: PeerJoinRow): PeerHostRow[] | null {
    const rows = raw.filter((r): r is PeerHostRow => typeof r === "object" && r !== null && typeof (r as PeerHostRow).key_thumbprint === "string" && typeof (r as PeerHostRow).public_key_jwk === "string");
    // An approver may have had more than one key over time (rotation, R2 #3): any of its keys in the answer may verify.
    const keys = new Map<string, string[]>();
    for (const r of rows) keys.set(r.host_id, [...(keys.get(r.host_id) ?? []), r.public_key_jwk]);
    const valid = rows.filter((r) => {
      const approverKeys = keys.get(r.approved_by) ?? [];
      return r.peer_set_id === join.peer_set_id && approverKeys.length > 0 && publicJwk(JSON.parse(r.public_key_jwk)) !== null
        && thumbprint(JSON.parse(r.public_key_jwk) as PublicJwk) === r.key_thumbprint
        && approverKeys.some((key) => verifyEs256(key, peerApprovalMessage(r), r.approver_signature));
    });
    // R2 #4: the member must be there with the very key that went into the six-digit code, not just its host_id.
    const memberKey = publicJwk(JSON.parse(join.member_key_jwk));
    const memberThumbprint = memberKey === null ? null : thumbprint(memberKey);
    if (!valid.some((r) => r.key_thumbprint === join.key_thumbprint) || !valid.some((r) => r.host_id === join.member_host_id && r.key_thumbprint === memberThumbprint)) return null;
    return valid;
  }

  async decide(type: "peer.join_approve" | "peer.join_deny", body: Record<string, unknown>, role: string): Promise<object> {
    const { result, receipt } = await this.#o.store.joinDecide(type, body, role, async (picked) => {
      if (type === "peer.join_deny") return { ...picked, decision: "deny" };
      const identity = this.#available();
      const self = this.#selfRow();
      if (!this.enabled || self === null) return failWith(kspError("E_REFUSED", `only a ${THIS_HOST} in the peer set, with sync on, can approve a join`));
      const join = await this.#o.store.join(picked["join_id"] as string);
      if (join === null || join.direction !== "in") return failWith(kspError("E_NOT_FOUND", "no join request with that join_id"));
      // Approving a new key for a host_id supersedes its older live key (R2 #3). Never for this Mac's own
      // host_id, and never while that Mac is linked with its current key: a request that claims a working
      // member's host_id is not that Mac losing its key (R2 review of ef3bcf97).
      if (join.host_id === identity.hostId()) return failWith(kspError("E_REFUSED", `this join request claims this ${THIS_HOST}'s own host ID; deny it`));
      const live = this.#liveMembers().find((h) => h.host_id === join.host_id && h.key_thumbprint !== join.key_thumbprint);
      if (live !== undefined && this.#dialer.connected(join.host_id)) {
        return failWith(kspError("E_REFUSED", `${live.label} is connected with its current key, so this request is not from it; deny it`));
      }
      const fields = { peer_set_id: self.peer_set_id, host_id: join.host_id, key_thumbprint: join.key_thumbprint, github_user_id: join.github_user_id, approved_by: identity.hostId(), approved_at: new Date(this.#now()).toISOString() };
      return { ...picked, decision: "approve", host: { ...fields, label: join.label, public_key_jwk: join.public_key_jwk, approver_signature: identity.key().sign(peerApprovalMessage(fields)) } };
    });
    await this.reload();
    this.#trace("peer.join.decided", { join: result.join.join_id, state: result.join.state });
    if (type === "peer.join_deny") return { join: joinView(result.join), receipt };
    const set = this.#settings.peer_set_id ?? result.host?.peer_set_id ?? "";
    const member = this.#memberViews(set).find((m) => m.host_id === result.join.host_id);
    return { join: joinView(result.join), member, receipt };
  }

  async revoke(body: Record<string, unknown>, role: string): Promise<object> {
    const identity = this.#available();
    const { result, receipt } = await this.#o.store.revoke(body, role, async (picked) => {
      if (this.#selfRow() === null) return failWith(kspError("E_REFUSED", `only a ${THIS_HOST} in the peer set can remove another`));
      if (picked["host_id"] === identity.hostId()) return failWith(kspError("E_INVALID_ARGUMENT", `a ${THIS_HOST} cannot remove itself; turn sync off instead`));
      return { ...picked, revoked_by: identity.hostId() };
    });
    const hostId = body["host_id"] as string;
    // Close first, then reload: the gateway's live() check already fails once the cache drops it.
    this.#hosts = this.#hosts.map((h) => (h.host_id === hostId && h.revoked_at === null ? { ...h, revoked_at: new Date(this.#now()).toISOString() } : h));
    this.#o.remote.closePeer(hostId);
    this.#dialer.drop(hostId);
    await this.reload();
    this.#trace("peer.revoked", { host: hostId, rows: result.hosts.length });
    const member = this.#memberViews(this.#settings.peer_set_id ?? "").find((m) => m.host_id === hostId);
    return { member, receipt };
  }
}
