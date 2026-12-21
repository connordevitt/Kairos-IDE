// M21 section 6 "Connections" (KAI-193): this Mac dials every approved, online member of its
// peer set through that member's M12 gateway, the way a phone connects: POST /api/peer/challenge,
// sign it with the host key, POST /api/peer/ticket, then a WebSocket to /ksp offering the ticket,
// and a KSP hello with role `peer`. Each Mac dials each other one, so every link is a client
// connection whose requests the other side serves (KSP has no server-to-client requests); the
// other Mac's own outbound link carries its requests the other way.
//
// Backoff after a failed dial: 1, 2, 5, 10, 30, 60 s. A tick every 5 s re-dials when a backoff is
// due; a tick that arrives far late means the Mac slept, so every backoff resets and every member
// is dialed again at once, as it is when Tailscale reports a member online again.
import { BIN, KspClient, PROTOCOL, kspRegistry, type KspEvent, type KspRegistry, type KspTransport, type TransportSink } from "@kairos/ksp/ksp";
import type { HostKey } from "../../sync/contract.js";
import { peerTicketMessage } from "./crypto.js";
import type { PeerBinaryFrame, PeerHandle, PeerLinks } from "./contract.js";
import { unixFetch, unixWebSocket } from "./unix-route.js";
import { THIS_HOST } from "@kairos/domain/host";

/** Where and how to reach one member's gateway. Production: `https://<dns>:<port>`, every value equal. */
export type PeerRoute = {
  /** The origin its gateway answers at; signatures and the Origin header bind it. */
  origin: string;
  /** Base URL for the HTTP API (tests point it at 127.0.0.1). */
  http: string;
  /** The WebSocket URL of /ksp. */
  ws: string;
  /** Extra request headers (tests stand in for Tailscale Serve's identity headers). */
  headers?: Record<string, string>;
  /** KAI-191: a local Unix socket that SSH forwards to the member. Absent: dial the URLs. */
  socketPath?: string;
};

/** The HTTP client for a route: its private socket when it has one. */
export const routeFetch = (route: PeerRoute, fallback: typeof fetch = fetch): typeof fetch => (route.socketPath === undefined ? fallback : unixFetch(route.socketPath));

export type DialTarget = { hostId: string; label: string };

export type PeerDialerOptions = {
  /** This Mac's host_id and key, or null while it has none (nothing is dialed). */
  self: () => { hostId: string; key: HostKey } | null;
  /** The members to keep links to right now: approved, unrevoked, not this Mac, sync on. */
  targets: () => DialTarget[];
  /** The route to a member, or null when it is not reachable now (offline, not found). */
  route: (hostId: string) => Promise<PeerRoute | null>;
  /** A peer link failed authentication with 401: the member no longer accepts this Mac. */
  refused?: (hostId: string, code: string) => void;
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  registry?: KspRegistry;
  clientVersion?: string;
  now?: () => number;
  trace?: (event: string, fields: object) => void;
  backoffMs?: readonly number[];
  tickMs?: number;
  /** A tick this late (beyond tickMs) means the Mac slept. */
  wakeGapMs?: number;
  requestTimeoutMs?: number;
};

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000, 60_000];
const TICK_MS = 5_000;
const WAKE_GAP_MS = 15_000;
const REQUEST_TIMEOUT_MS = 60_000;
const DIAL_TIMEOUT_MS = 10_000;

/** A KSP transport over a client WebSocket: each binary message carries whole KSP frames. */
export class WebSocketTransport implements KspTransport {
  readonly #ws: WebSocket;
  #sink: TransportSink | null = null;
  #early: Uint8Array[] = [];
  #closed = false;
  #reason: string | undefined;

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (event: MessageEvent) => {
      const data = event.data;
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : typeof data === "string" ? null : new Uint8Array(data as ArrayBuffer);
      if (bytes === null) return;
      if (this.#sink === null) this.#early.push(bytes);
      else this.#sink.data(bytes);
    });
    ws.addEventListener("close", (event: CloseEvent) => this.#end(`${event.code}${event.reason ? ` ${event.reason}` : ""}`));
    ws.addEventListener("error", () => this.#end("error"));
  }

  #end(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#reason = reason;
    this.#sink?.close(reason);
  }

  start(sink: TransportSink): void {
    this.#sink = sink;
    for (const bytes of this.#early) sink.data(bytes);
    this.#early = [];
    if (this.#closed) sink.close(this.#reason);
  }

  write(bytes: Uint8Array): void {
    if (!this.#closed && this.#ws.readyState === 1) this.#ws.send(bytes as Uint8Array<ArrayBuffer>);
  }

  close(): void {
    try {
      this.#ws.close(1000);
    } catch { /* Already closing. */ }
    this.#end("closed");
  }

  get closed(): boolean {
    return this.#closed;
  }
}

/** One authenticated link, as the PeerHandle seam. */
class Link implements PeerHandle {
  readonly hostId: string;
  readonly label: string;
  readonly closed: Promise<void>;
  readonly #client: KspClient;
  readonly #listeners = new Map<string, Set<(body: unknown) => void>>();
  readonly #binary = new Set<(frame: PeerBinaryFrame) => void>();
  readonly #timeoutMs: number;

  constructor(target: DialTarget, transport: KspTransport, registry: KspRegistry, timeoutMs: number) {
    this.hostId = target.hostId;
    this.label = target.label;
    this.#timeoutMs = timeoutMs;
    this.#client = new KspClient(transport, {
      registry, timeoutMs,
      onEvent: (event: KspEvent) => this.#push(event),
      onBinary: (frame) => {
        const kind = frame.binType === BIN.output ? "output" : frame.binType === BIN.snapshot_chunk ? "snapshot_chunk" : null;
        if (kind === null) return; // The client already refused any other type for this direction.
        const out: PeerBinaryFrame = { kind, sessionId: frame.sessionId, runtimeEpoch: frame.runtimeEpoch, position: frame.position, payload: frame.payload };
        for (const cb of this.#binary) {
          try {
            cb(out);
          } catch { /* A listener's failure never breaks the link. */ }
        }
      },
    });
    this.closed = this.#client.closed;
  }

  get client(): KspClient {
    return this.#client;
  }

  #push(event: KspEvent): void {
    for (const cb of this.#listeners.get(event.type) ?? []) {
      try {
        cb(event.body);
      } catch { /* A listener's failure never breaks the link. */ }
    }
  }

  async request<T>(type: string, body: unknown): Promise<T> {
    const res = await this.#client.request(type, (body ?? {}) as Record<string, unknown>, { timeoutMs: this.#timeoutMs });
    if (!res.ok) throw Object.assign(new Error(res.error.message), res.error);
    return res.body as T;
  }

  onPush(type: string, cb: (body: unknown) => void): () => void {
    const set = this.#listeners.get(type) ?? new Set();
    set.add(cb);
    this.#listeners.set(type, set);
    return () => void set.delete(cb);
  }

  onBinary(cb: (frame: PeerBinaryFrame) => void): () => void {
    this.#binary.add(cb);
    return () => void this.#binary.delete(cb);
  }

  input(key: { session_id: string; runtime_epoch: number }, inputSeq: number, leaseGen: number, payload: Uint8Array | string): void {
    this.#client.input(key, inputSeq, leaseGen, payload);
  }

  close(): void {
    this.#client.close();
  }
}

type HostState = { link: Link | null; dialing: boolean; attempt: number; dueAt: number };

class DialRefused extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class PeerDialer implements PeerLinks {
  readonly #o: PeerDialerOptions;
  readonly #now: () => number;
  readonly #hosts = new Map<string, HostState>();
  readonly #listeners = new Set<(peer: PeerHandle) => void>();
  readonly #registry: KspRegistry;
  #timer: NodeJS.Timeout | null = null;
  #lastTick = 0;
  #running = false;

  constructor(options: PeerDialerOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#registry = options.registry ?? kspRegistry();
  }

  onPeer(cb: (peer: PeerHandle) => void): () => void {
    this.#listeners.add(cb);
    return () => void this.#listeners.delete(cb);
  }

  peers(): PeerHandle[] {
    return [...this.#hosts.values()].flatMap((s) => (s.link === null ? [] : [s.link]));
  }

  connected(hostId: string): boolean {
    return this.#hosts.get(hostId)?.link != null;
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#lastTick = this.#now();
    const tickMs = this.#o.tickMs ?? TICK_MS;
    this.#timer = setInterval(() => this.#tick(), tickMs);
    this.#timer.unref();
    this.reconcile();
  }

  /** Sync off or shutdown: every link closes and nothing is dialed. */
  stop(): void {
    this.#running = false;
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
    for (const hostId of [...this.#hosts.keys()]) this.drop(hostId);
  }

  /** Closes the link to a host (revoked, or no longer a member) and forgets its backoff. */
  drop(hostId: string): void {
    const state = this.#hosts.get(hostId);
    this.#hosts.delete(hostId);
    state?.link?.close();
  }

  /** A wake or a network change: every backoff is due now. */
  wake(): void {
    for (const state of this.#hosts.values()) {
      state.attempt = 0;
      state.dueAt = 0;
    }
    this.reconcile();
  }

  /** Dials every target without a link whose backoff is due; drops links to non-targets. */
  reconcile(): void {
    if (!this.#running) return;
    const targets = this.#o.targets();
    const wanted = new Set(targets.map((t) => t.hostId));
    for (const hostId of [...this.#hosts.keys()]) if (!wanted.has(hostId)) this.drop(hostId);
    const now = this.#now();
    for (const target of targets) {
      const state = this.#hosts.get(target.hostId) ?? { link: null, dialing: false, attempt: 0, dueAt: 0 };
      this.#hosts.set(target.hostId, state);
      if (state.link !== null || state.dialing || state.dueAt > now) continue;
      void this.#dial(target, state);
    }
  }

  #tick(): void {
    const now = this.#now();
    const late = now - this.#lastTick > (this.#o.tickMs ?? TICK_MS) + (this.#o.wakeGapMs ?? WAKE_GAP_MS);
    this.#lastTick = now;
    if (late) {
      this.#o.trace?.("peer.link.wake", {});
      this.wake();
    } else this.reconcile();
  }

  #backoff(state: HostState): void {
    const backoff = this.#o.backoffMs ?? BACKOFF_MS;
    state.dueAt = this.#now() + backoff[Math.min(state.attempt, backoff.length - 1)]!;
    state.attempt += 1;
  }

  async #dial(target: DialTarget, state: HostState): Promise<void> {
    state.dialing = true;
    try {
      const link = await this.#connect(target);
      if (this.#hosts.get(target.hostId) !== state || !this.#running) {
        link.close();
        return;
      }
      state.link = link;
      state.attempt = 0;
      this.#o.trace?.("peer.link.open", { host: target.hostId });
      void link.closed.then(() => {
        if (state.link !== link) return;
        state.link = null;
        this.#backoff(state);
        this.#o.trace?.("peer.link.closed", { host: target.hostId });
      });
      for (const cb of this.#listeners) {
        try {
          cb(link);
        } catch (error) {
          this.#o.trace?.("peer.link.listener_failed", { message: (error as Error).message.slice(0, 200) });
        }
      }
    } catch (error) {
      this.#backoff(state);
      const code = error instanceof DialRefused ? error.code : (error as { code?: unknown }).code;
      this.#o.trace?.("peer.link.dial_failed", { host: target.hostId, code: typeof code === "string" ? code : null, message: (error as Error).message.slice(0, 200), retry_ms: state.dueAt - this.#now() });
      if (error instanceof DialRefused && error.status === 401 && error.code === "E_DEVICE_REVOKED") this.#o.refused?.(target.hostId, error.code);
    } finally {
      state.dialing = false;
    }
  }

  async #post(route: PeerRoute, path: string, body: object): Promise<Record<string, unknown>> {
    const res = await routeFetch(route, this.#o.fetch)(`${route.http}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: route.origin, ...route.headers },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(DIAL_TIMEOUT_MS),
    });
    const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const error = (answer["error"] ?? {}) as { code?: unknown; message?: unknown };
      throw new DialRefused(res.status, typeof error.code === "string" ? error.code : "E_HTTP", typeof error.message === "string" ? error.message : `HTTP ${res.status}`);
    }
    return answer;
  }

  async #connect(target: DialTarget): Promise<Link> {
    const self = this.#o.self();
    if (self === null) throw new Error(`this ${THIS_HOST} has no host key yet`);
    const route = await this.#o.route(target.hostId);
    if (route === null) throw Object.assign(new Error(`the ${THIS_HOST} is not reachable on the tailnet now`), { code: "E_UNREACHABLE" });
    const { challenge } = (await this.#post(route, "/api/peer/challenge", { host_id: self.hostId })) as { challenge: string };
    const signature = self.key.sign(peerTicketMessage(route.origin, self.hostId, challenge));
    const { ticket } = (await this.#post(route, "/api/peer/ticket", { host_id: self.hostId, challenge, signature })) as { ticket: string };
    const Ws = route.socketPath === undefined ? (this.#o.WebSocket ?? WebSocket) : unixWebSocket(route.socketPath);
    const ws = new (Ws as unknown as new (url: string, init: object) => WebSocket)(route.ws, {
      protocols: ["kairos.ksp.v1", `kairos.ticket.${ticket}`],
      headers: { Origin: route.origin, ...route.headers },
    });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the WebSocket did not open in time")), DIAL_TIMEOUT_MS);
      ws.addEventListener("open", () => (clearTimeout(timer), resolve()), { once: true });
      ws.addEventListener("error", () => (clearTimeout(timer), reject(new Error("the WebSocket upgrade failed"))), { once: true });
    });
    const link = new Link(target, new WebSocketTransport(ws), this.#registry, this.#o.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
    const hello = await link.client.hello({
      token: ticket, role: "peer", capabilities: ["event.push", "terminal.stream"],
      protocol: { major: PROTOCOL.major, minor: PROTOCOL.minor },
      client: { name: "kairosd-peer", version: this.#o.clientVersion ?? "0" },
    });
    if (!hello.ok) {
      link.close();
      throw new DialRefused(401, hello.error.code, hello.error.message);
    }
    return link;
  }
}
