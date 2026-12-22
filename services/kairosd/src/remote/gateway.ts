// The M12 remote gateway (KAI-094 strategy section 6.4): plain HTTP and WebSocket on
// 127.0.0.1:<ephemeral>, published to the tailnet by `tailscale serve`. It never binds a tailnet
// address itself, and its handler does not care how it is published, so a direct TLS bind could
// replace the Serve step (strategy section 2 decision 1 fallback).
//
// Every request passes the filters in order (Host, owner login, Origin for writes and upgrades)
// before any route. Pairing is the login; the owner filter only narrows who may try.
//
// Two page origins may write: the gateway's own (the PWA it serves) and the native Kairos app's
// webview (APP_ORIGINS, KAI-094 lane D). The app's POSTs are cross-origin, so its /api/ routes
// answer CORS for exactly those origins: no wildcard and no credentials. Signatures still bind
// the gateway origin, whichever page made the request.
//
// KAI-119: GET /canvas/frame/<token>/index.html serves a canvas mockup for the phone's sandboxed
// iframe, after the same filters. It is the one response that does not carry the gateway's CSP:
// it carries the frame's own (`sandbox allow-scripts`, connect-src 'none'), so the mockup runs in
// an opaque origin and never shares the PWA's or the app's origin.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { chmod, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, extname, join, sep } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { FRAME_HEADER, SENT_LIMITS } from "@kairos/ksp/ksp";
import type { RemoteGrant } from "../ksp/handlers.js";
import type { KspConnection, PeerBinding, RemoteBinding } from "../ksp/server.js";
import { canonicalJwk, publicJwk, randomToken, sameSecret, thumbprint, verifySignature } from "./crypto.js";
import { peerTicketMessage, verifyEs256 } from "./peer/crypto.js";
import { deviceOf, type DeviceRecord, type RemoteStore } from "./store.js";
import { CLOSE, KspFrameSplitter, WebSocketConnection, acceptKey, validKey } from "./websocket.js";
import { THIS_HOST } from "@kairos/domain/host";

/** Where the gateway is published right now; null while it is not (every request then gets 503). */
export type Publication = { dnsName: string; httpsPort: number; ownerLogin: string | null; ownerOnly: boolean };

export type GatewayLimits = {
  challengeMs: number; ticketMs: number; pairFailuresPerMinute: number; perDeviceRequestsPerMinute: number;
  connectionsPerDevice: number; connectionsTotal: number; pingMs: number; maxBodyBytes: number;
};
/** Strategy sections 5 and 6.4. */
export const GATEWAY_LIMITS: Readonly<GatewayLimits> = Object.freeze({
  challengeMs: 60_000, ticketMs: 30_000, pairFailuresPerMinute: 20, perDeviceRequestsPerMinute: 60,
  connectionsPerDevice: 8, connectionsTotal: 32, pingMs: 30_000, maxBodyBytes: 16_384,
});

/**
 * M21 section 6 (KAI-193): what the gateway asks the peer service. While sync is off `wellKnown()`
 * is null, and then /.well-known/kairos carries no host fields and every /api/peer/* route answers
 * 404, so a Mac with sync off shows no peer surface at all.
 */
export interface PeerGatewayHooks {
  /** `host { host_id, label, github_user_id, sync_protocol, peer_set_id }`, or null while sync is off. */
  wellKnown(): Record<string, unknown> | null;
  /** POST /api/peer/join: a joining Mac's request; answers the member's half of the join. */
  join(body: Record<string, unknown>, context: { origin: string; login: string }): Promise<object>;
  /** POST /api/peer/join_status: the joining Mac polls its join's outcome. */
  joinStatus(body: Record<string, unknown>, context: { origin: string; login: string }): Promise<object>;
  /** An approved, unrevoked member's current key, or null. */
  member(hostId: string): { hostId: string; label: string; publicKeyJwk: string } | null;
}

/** The gateway's id for a peer Mac's sockets and tickets: never a device_id (devices are UUIDv7). */
export const peerSocketId = (hostId: string) => `peer:${hostId}`;
export const isPeerSocketId = (id: string) => id.startsWith("peer:");

/** A canvas frame page (canvas/frame.ts): served with exactly its own headers. */
export type CanvasFrameAnswer = { status: number; headers: Record<string, string>; body: string | Buffer };
const CANVAS_FRAME_PATH = /^\/canvas\/frame\/([A-Za-z0-9_-]{43})\/index\.html$/;

export type GatewayOptions = {
  environmentId: string;
  protocol: { major: number; minor: number };
  webDir: string;
  store: RemoteStore;
  publication: () => Publication | null;
  /** The current grant of a non-revoked device, from the service's cache. */
  grant: (deviceId: string) => RemoteGrant | null;
  /** Fresh device row (revoked included), for challenge and ticket checks. */
  device: (deviceId: string) => Promise<DeviceRecord | null>;
  /** Hands one in-process duplex to the KSP server, bound to a device. */
  accept: (socket: Duplex, binding: RemoteBinding) => KspConnection | null;
  paired: (device: DeviceRecord) => void;
  seen: (deviceId: string) => void;
  connectionsChanged: () => void;
  trace: (event: string, fields: object) => void;
  now?: () => number;
  limits?: Partial<GatewayLimits>;
  /** KAI-119: the canvas frame page for a frame token; absent, the route answers 404. */
  canvasFrame?: (token: string) => Promise<CanvasFrameAnswer>;
  /** KAI-193: the peer service, when this kairosd has one (null or absent: no peer surface). */
  peer?: () => PeerGatewayHooks | null;
  /**
   * KAI-191 (M21 section 6.2): this gateway listens on a private socket that SSH carries, not behind
   * Tailscale Serve. It answers only the peer surface (.well-known, /api/peer/* and a peer's /ksp),
   * at this origin. File permissions replace the Tailscale filters; the host keys still decide.
   */
  peerOnly?: { origin: () => string | null };
};

const CSP = "default-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".map": "application/json", ".txt": "text/plain; charset=utf-8",
};
/**
 * Page origins of Kairos's own native apps, allowed to POST and upgrade beside the gateway's
 * origin. `tauri://localhost` is the Tauri iOS webview (KAI-097's app, KAI-094 lane D). Android
 * would add `http://tauri.localhost`; it is out of scope until there is an Android app.
 */
export const APP_ORIGINS: ReadonlySet<string> = new Set(["tauri://localhost"]);
const PREFLIGHT_MAX_AGE_S = 600;
const SUBPROTOCOL = "kairos.ksp.v1";
const TICKET_PREFIX = "kairos.ticket.";
/** One KSP frame at the binary limit: the largest WebSocket message either side sends. */
export const MAX_MESSAGE = FRAME_HEADER + Math.max(SENT_LIMITS.max_binary_body, SENT_LIMITS.max_control_body);

export class HttpRefusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** A sliding one-minute window of timestamps. */
class Window {
  readonly #times: number[] = [];
  count(now: number): number {
    while (this.#times.length > 0 && this.#times[0]! <= now - 60_000) this.#times.shift();
    return this.#times.length;
  }
  add(now: number): void {
    this.#times.push(now);
  }
}

function isAppOrigin(origin: string | undefined): origin is string {
  return origin !== undefined && APP_ORIGINS.has(origin);
}

/** A refused request's Origin, for the trace: a page origin, never a credential. */
function originForTrace(req: IncomingMessage): string | null {
  const origin = req.headers.origin;
  return typeof origin === "string" ? origin.slice(0, 128) : null;
}

type Socketed = { ws: WebSocketConnection; deviceId: string; connection: KspConnection; ksp: Duplex };

export class RemoteGateway {
  readonly #options: GatewayOptions;
  readonly #limits: GatewayLimits;
  readonly #now: () => number;
  readonly #server: Server;
  readonly #challenges = new Map<string, { deviceId: string; expires: number; peer?: true }>();
  readonly #tickets = new Map<string, { deviceId: string; expires: number; peer?: true }>();
  readonly #pairFailures = new Window();
  readonly #joinTries = new Window();
  /** Status polls, one window per join_id, apart from #joinTries: a flood of joins cannot starve a real join's polls (R2 #2). */
  readonly #statusTries = new Map<string, Window>();
  readonly #perDevice = new Map<string, Window>();
  readonly #sockets = new Set<Socketed>();
  #port: number | null = null;

  constructor(options: GatewayOptions) {
    this.#options = options;
    this.#limits = { ...GATEWAY_LIMITS, ...options.limits };
    this.#now = options.now ?? Date.now;
    this.#server = createServer((req, res) => void this.#request(req, res));
    this.#server.on("upgrade", (req: IncomingMessage, socket: Socket) => this.#upgrade(req, socket));
    this.#server.on("clientError", (_error, socket) => socket.destroy());
  }

  get port(): number | null {
    return this.#port;
  }

  /** Live WebSockets, all devices. */
  get connections(): number {
    return this.#sockets.size;
  }

  /** Phones with a live WebSocket (peer Macs are left out: see connectedPeers). */
  connectedDevices(): Set<string> {
    return new Set([...this.#sockets].map((s) => s.deviceId).filter((id) => !isPeerSocketId(id)));
  }

  /** M21: host_ids of peer Macs with a live inbound WebSocket. */
  connectedPeers(): Set<string> {
    return new Set([...this.#sockets].map((s) => s.deviceId).filter(isPeerSocketId).map((id) => id.slice("peer:".length)));
  }

  /**
   * Closes one device's WebSockets with `code` (KAI-094 lane D round 3: 4409 when its grant
   * changed). Its KSP connections end with them. Returns how many closed.
   */
  closeDevice(deviceId: string, code: number, reason: string): number {
    let closed = 0;
    for (const s of [...this.#sockets]) {
      if (s.deviceId !== deviceId) continue;
      s.ws.close(code, reason);
      s.ksp.destroy();
      closed += 1;
    }
    return closed;
  }

  /** Binds 127.0.0.1 only, on an ephemeral port (strategy section 1 lesson 1). */
  async listen(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(0, "127.0.0.1", () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    const address = this.#server.address();
    if (address === null || typeof address === "string") throw new Error("gateway has no TCP address");
    this.#port = address.port;
    this.#options.trace("remote.gateway.listening", { port: this.#port });
    return this.#port;
  }

  /** KAI-191: listens on a Unix socket only this account can open. The folder must be private already. */
  async listenPrivately(path: string): Promise<void> {
    if (this.#options.peerOnly === undefined) throw new Error("only a peer-only gateway may listen on a private socket");
    if (((await stat(dirname(path))).mode & 0o077) !== 0) throw new Error("the folder of the private socket must be mode 0700");
    await rm(path, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.#server.once("error", reject);
      this.#server.listen(path, () => {
        this.#server.off("error", reject);
        resolve();
      });
    });
    await chmod(path, 0o600);
    this.#options.trace("remote.peer_socket.listening", {});
  }

  /** Disable: every WebSocket closes with 1001, then the listener closes. */
  async close(): Promise<void> {
    for (const s of [...this.#sockets]) {
      s.ws.close(CLOSE.goingAway, "remote access turned off");
      s.ksp.destroy();
    }
    this.#challenges.clear();
    this.#tickets.clear();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections();
    });
    this.#port = null;
  }

  /** The origin a device signs (strategy section 6.4); null while unpublished. */
  origin(): string | null {
    if (this.#options.peerOnly !== undefined) return this.#options.peerOnly.origin();
    const p = this.#options.publication();
    return p === null ? null : `https://${p.dnsName}:${p.httpsPort}`;
  }

  #headers(res: ServerResponse, api: boolean): void {
    res.setHeader("Content-Security-Policy", CSP);
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (api) res.setHeader("Cache-Control", "no-store");
  }

  #json(res: ServerResponse, status: number, body: object): void {
    this.#headers(res, true);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  }

  #error(res: ServerResponse, status: number, code: string, message: string): void {
    this.#json(res, status, { error: { code, message } });
  }

  #page(res: ServerResponse, status: number, title: string, text: string): void {
    this.#headers(res, true);
    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
    const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title></head><body><h1>${escape(title)}</h1><p>${escape(text)}</p></body></html>`);
  }

  /**
   * The three filters, in order. Returns the refusal, or null to continue. The peer is always
   * loopback (we bind 127.0.0.1), so X-Forwarded-Host from Serve is trusted for the host check.
   */
  #filter(req: IncomingMessage, write: boolean): { status: number; title: string; text: string } | null {
    if (this.#options.peerOnly !== undefined) return this.#peerOnlyFilter(req, write);
    const p = this.#options.publication();
    if (p === null) return { status: 503, title: "Remote access is starting", text: "Kairos is not reachable on your tailnet yet. Try again in a moment." };
    const expected = `${p.dnsName}:${p.httpsPort}`;
    const forwarded = req.headers["x-forwarded-host"];
    const host = (typeof forwarded === "string" ? forwarded : req.headers.host ?? "").toLowerCase();
    if (host !== expected) return { status: 421, title: "Wrong address", text: `This Kairos answers only at https://${expected}/.` };
    const login = req.headers["tailscale-user-login"];
    if (typeof login !== "string" || login.length === 0) {
      return { status: 403, title: "Tailscale identity required", text: "This request did not come through Tailscale from a signed-in user (a tagged device or a public Funnel cannot reach Kairos)." };
    }
    if (p.ownerOnly && login !== p.ownerLogin) {
      return { status: 403, title: `Not this ${THIS_HOST}'s owner`, text: `Only the Tailscale account signed in on this ${THIS_HOST} can reach Kairos. Turn on "Allow other people on my tailnet" in the ${THIS_HOST}'s Remote access settings to change that.` };
    }
    const origin = req.headers.origin;
    if (write && origin !== `https://${expected}` && !isAppOrigin(origin)) return { status: 403, title: "Cross-site request refused", text: "Kairos accepts changes only from its own page." };
    return null;
  }

  /** KAI-191: a private socket serves another Kairos, never a browser or a phone. */
  #peerOnlyFilter(req: IncomingMessage, write: boolean): { status: number; title: string; text: string } | null {
    const origin = this.origin();
    if (origin === null) return { status: 503, title: "Sync is starting", text: `This ${THIS_HOST} is not ready to sync yet. Try again in a moment.` };
    const path = new URL(req.url ?? "/", "http://gateway").pathname;
    if (path !== "/.well-known/kairos" && path !== "/ksp" && !path.startsWith("/api/peer/")) return { status: 404, title: "Not found", text: "There is nothing at this address." };
    if (write && req.headers.origin !== origin) return { status: 403, title: "Wrong address", text: "That request was made for another Kairos." };
    return null;
  }

  /**
   * CORS for the native app on /api/ routes, refusals included, so the app reads the gateway's
   * error instead of an opaque network failure. Any other origin gets no CORS header at all.
   */
  #cors(req: IncomingMessage, res: ServerResponse, path: string): void {
    if (!path.startsWith("/api/")) return;
    res.setHeader("Vary", "Origin");
    const origin = req.headers.origin;
    if (isAppOrigin(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  }

  /** The app's preflight for a JSON POST: answered only for /api/ routes, POST, and Content-Type. */
  #preflight(req: IncomingMessage, res: ServerResponse, path: string): void {
    const method = req.headers["access-control-request-method"];
    const asked = (req.headers["access-control-request-headers"] ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => h !== "");
    if (!path.startsWith("/api/") || !isAppOrigin(req.headers.origin) || method !== "POST" || asked.some((h) => h !== "content-type")) {
      this.#error(res, 403, "E_FORBIDDEN", "Kairos answers preflights only for its app's JSON POSTs.");
      return;
    }
    this.#headers(res, true);
    res.writeHead(204, {
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_S),
    });
    res.end();
  }

  async #request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const write = req.method === "POST";
      const preflight = req.method === "OPTIONS";
      const path = new URL(req.url ?? "/", "http://gateway").pathname;
      this.#cors(req, res, path);
      // A preflight passes the write filters too: it asks whether a write may follow.
      const refused = this.#filter(req, write || preflight);
      if (refused !== null) {
        this.#options.trace("remote.gateway.filtered", { status: refused.status, path, origin: originForTrace(req) });
        if ((req.url ?? "").startsWith("/api/")) this.#error(res, refused.status, "E_FORBIDDEN", refused.text);
        else this.#page(res, refused.status, refused.title, refused.text);
        return;
      }
      if (preflight) return this.#preflight(req, res, path);
      if (req.method === "GET" && path === "/.well-known/kairos") {
        const host = this.#peerHooks()?.wellKnown() ?? null;
        this.#json(res, 200, { service: "kairos", environment_id: this.#options.environmentId, protocol: this.#options.protocol, ...(host === null ? {} : { host }) });
        return;
      }
      if (write && path.startsWith("/api/")) {
        const body = await this.#body(req);
        const login = this.#options.peerOnly === undefined ? (req.headers["tailscale-user-login"] as string) : "ssh";
        if (path === "/api/pair") return this.#json(res, 200, await this.#pair(body, login));
        if (path === "/api/challenge") return this.#json(res, 200, await this.#challenge(body));
        if (path === "/api/ticket") return this.#json(res, 200, await this.#ticket(body));
        if (path.startsWith("/api/peer/")) return this.#json(res, 200, await this.#peerRoute(path, body, login));
        this.#error(res, 404, "E_NOT_FOUND", "no such API route");
        return;
      }
      const frame = req.method === "GET" || req.method === "HEAD" ? CANVAS_FRAME_PATH.exec(path) : null;
      if (frame !== null) {
        if (this.#options.canvasFrame === undefined) return this.#error(res, 404, "E_NOT_FOUND", "canvas frames are not served here");
        const answer = await this.#options.canvasFrame(frame[1]!);
        res.writeHead(answer.status, answer.headers);
        res.end(req.method === "HEAD" ? undefined : answer.body);
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") return await this.#static(path, res);
      this.#error(res, 405, "E_INVALID_ARGUMENT", "method not allowed");
    } catch (error) {
      if (error instanceof HttpRefusal) {
        this.#error(res, error.status, error.code, error.message);
        return;
      }
      this.#options.trace("remote.gateway.error", { message: (error as Error).message.slice(0, 300) });
      if (!res.headersSent) this.#error(res, 500, "E_INTERNAL", "the gateway failed this request");
      else res.destroy();
    }
  }

  async #body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const type = req.headers["content-type"] ?? "";
    if (!/^application\/json\b/i.test(type)) throw new HttpRefusal(415, "E_INVALID_ARGUMENT", "send application/json");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > this.#limits.maxBodyBytes) throw new HttpRefusal(413, "E_INVALID_ARGUMENT", "request body too large");
      chunks.push(chunk);
    }
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Answered below. */ }
    throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "the body must be a JSON object");
  }

  #rate(deviceId: string): void {
    const now = this.#now();
    const window = this.#perDevice.get(deviceId) ?? new Window();
    this.#perDevice.set(deviceId, window);
    if (window.count(now) >= this.#limits.perDeviceRequestsPerMinute) throw new HttpRefusal(429, "E_TOO_MANY_REQUESTS", "too many requests from this device; wait a minute");
    window.add(now);
  }

  async #pair(body: Record<string, unknown>, login: string): Promise<object> {
    const now = this.#now();
    if (this.#pairFailures.count(now) >= this.#limits.pairFailuresPerMinute) throw new HttpRefusal(429, "E_TOO_MANY_REQUESTS", "Too many tries. Make a new code.");
    const fail = (status: number, code: string, message: string): never => {
      this.#pairFailures.add(now);
      throw new HttpRefusal(status, code, message);
    };
    const key = publicJwk(body["public_key_jwk"]);
    const label = typeof body["label"] === "string" ? body["label"].trim().slice(0, 64) : "";
    const platform = typeof body["platform"] === "string" ? body["platform"].trim().toLowerCase() : null;
    if (typeof body["code"] !== "string" || key === null || label.length === 0) return fail(400, "E_PAIRING_INVALID", "send code, a P-256 public_key_jwk, and a label");
    const outcome = await this.#options.store.pairComplete({ code: body["code"], public_key_jwk: canonicalJwk(key), key_thumbprint: thumbprint(key), label, tailscale_login: login, tailscale_node: null, platform });
    if (outcome.outcome === "invalid") return fail(400, "E_PAIRING_INVALID", `That code is not right. Check it on your ${THIS_HOST}.`);
    if (outcome.outcome === "expired") {
      return fail(410, "E_PAIRING_EXPIRED", outcome.state === "burned" ? "Too many tries. Make a new code." : `This code expired. Make a new one on your ${THIS_HOST}.`);
    }
    const device = deviceOf(outcome.device);
    this.#options.paired(device);
    this.#options.trace("remote.device.paired", { device: device.device_id, access: device.access });
    return { device_id: device.device_id, access: device.access, project_scope: device.project_scope };
  }

  /** A live device, or a 401 that tells a revoked phone to forget its key. */
  async #liveDevice(deviceId: unknown): Promise<DeviceRecord> {
    if (typeof deviceId !== "string") throw new HttpRefusal(400, "E_PAIRING_INVALID", "device_id is required");
    const device = await this.#options.device(deviceId);
    if (device === null) throw new HttpRefusal(401, "E_PAIRING_INVALID", `this device is not paired; pair it again from your ${THIS_HOST}`);
    if (device.revoked_at !== null) throw new HttpRefusal(401, "E_DEVICE_REVOKED", `This device's access was removed. Pair again from your ${THIS_HOST}.`);
    return device;
  }

  #prune(map: Map<string, { expires: number }>): void {
    const now = this.#now();
    for (const [key, value] of map) if (value.expires <= now) map.delete(key);
  }

  async #challenge(body: Record<string, unknown>): Promise<object> {
    const device = await this.#liveDevice(body["device_id"]);
    this.#rate(device.device_id);
    this.#prune(this.#challenges);
    const challenge = randomToken();
    const expires = this.#now() + this.#limits.challengeMs;
    this.#challenges.set(challenge, { deviceId: device.device_id, expires });
    return { challenge, expires_at: new Date(expires).toISOString() };
  }

  async #ticket(body: Record<string, unknown>): Promise<object> {
    const device = await this.#liveDevice(body["device_id"]);
    this.#rate(device.device_id);
    const challenge = body["challenge"];
    const signature = body["signature"];
    const origin = this.origin();
    if (typeof challenge !== "string" || typeof signature !== "string" || origin === null) throw new HttpRefusal(400, "E_PAIRING_INVALID", "send device_id, challenge, and signature");
    const held = this.#challenges.get(challenge);
    // Single use: a challenge is spent by its first ticket attempt, right or wrong.
    this.#challenges.delete(challenge);
    if (held === undefined || held.peer === true || held.deviceId !== device.device_id || held.expires <= this.#now()) throw new HttpRefusal(401, "E_PAIRING_INVALID", "that challenge is unknown or expired; ask for a new one");
    if (!verifySignature(device.public_key_jwk, origin, device.device_id, challenge, signature)) {
      this.#options.trace("remote.ticket.bad_signature", { device: device.device_id });
      throw new HttpRefusal(401, "E_PAIRING_INVALID", "the signature does not match this device's key");
    }
    this.#prune(this.#tickets);
    const ticket = randomToken();
    const expires = this.#now() + this.#limits.ticketMs;
    this.#tickets.set(ticket, { deviceId: device.device_id, expires });
    return { ticket, expires_at: new Date(expires).toISOString() };
  }

  /** The peer hooks while sync is on; null otherwise. */
  #peerHooks(): PeerGatewayHooks | null {
    const hooks = this.#options.peer?.() ?? null;
    return hooks !== null && hooks.wellKnown() !== null ? hooks : null;
  }

  /** M21 section 6: /api/peer/join, join_status, challenge, and ticket. 404 while sync is off. */
  async #peerRoute(path: string, body: Record<string, unknown>, login: string): Promise<object> {
    const hooks = this.#peerHooks();
    const origin = this.origin();
    if (hooks === null || origin === null) throw new HttpRefusal(404, "E_NOT_FOUND", `sync is off on this ${THIS_HOST}`);
    if (path === "/api/peer/join") {
      const now = this.#now();
      if (this.#joinTries.count(now) >= this.#limits.pairFailuresPerMinute) throw new HttpRefusal(429, "E_TOO_MANY_REQUESTS", "too many join requests; wait a minute");
      this.#joinTries.add(now);
      return hooks.join(body, { origin, login });
    }
    if (path === "/api/peer/join_status") {
      const now = this.#now();
      const joinId = body["join_id"];
      if (typeof joinId !== "string" || joinId.length === 0 || joinId.length > 64) throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "join_id is required");
      for (const [id, window] of this.#statusTries) if (window.count(now) === 0) this.#statusTries.delete(id);
      const window = this.#statusTries.get(joinId) ?? new Window();
      if (window.count(now) >= this.#limits.perDeviceRequestsPerMinute) throw new HttpRefusal(429, "E_TOO_MANY_REQUESTS", "too many status checks for this join; wait a minute");
      window.add(now);
      this.#statusTries.set(joinId, window);
      return hooks.joinStatus(body, { origin, login });
    }
    const hostId = body["host_id"];
    if (typeof hostId !== "string" || hostId.length === 0 || hostId.length > 64) throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "host_id is required");
    const member = hooks.member(hostId);
    // One answer for unknown, unapproved, and revoked hosts: nothing past .well-known.
    if (member === null) throw new HttpRefusal(401, "E_DEVICE_REVOKED", `this ${THIS_HOST} is not an approved member of the peer set`);
    const id = peerSocketId(hostId);
    this.#rate(id);
    if (path === "/api/peer/challenge") {
      this.#prune(this.#challenges);
      const challenge = randomToken();
      const expires = this.#now() + this.#limits.challengeMs;
      this.#challenges.set(challenge, { deviceId: id, expires, peer: true });
      return { challenge, expires_at: new Date(expires).toISOString() };
    }
    if (path === "/api/peer/ticket") {
      const challenge = body["challenge"];
      const signature = body["signature"];
      if (typeof challenge !== "string" || typeof signature !== "string") throw new HttpRefusal(400, "E_INVALID_ARGUMENT", "send host_id, challenge, and signature");
      const held = this.#challenges.get(challenge);
      this.#challenges.delete(challenge);
      if (held === undefined || held.peer !== true || held.deviceId !== id || held.expires <= this.#now()) throw new HttpRefusal(401, "E_PAIRING_INVALID", "that challenge is unknown or expired; ask for a new one");
      if (!verifyEs256(member.publicKeyJwk, peerTicketMessage(origin, hostId, challenge), signature)) {
        this.#options.trace("remote.peer.bad_signature", { host: hostId });
        throw new HttpRefusal(401, "E_PAIRING_INVALID", `the signature does not match this ${THIS_HOST}'s host key`);
      }
      this.#prune(this.#tickets);
      const ticket = randomToken();
      const expires = this.#now() + this.#limits.ticketMs;
      this.#tickets.set(ticket, { deviceId: id, expires, peer: true });
      return { ticket, expires_at: new Date(expires).toISOString() };
    }
    throw new HttpRefusal(404, "E_NOT_FOUND", "no such API route");
  }

  async #static(path: string, res: ServerResponse): Promise<void> {
    const file = path === "/" || path === "/pair" ? "index.html"
      : path === "/manifest.webmanifest" || path === "/sw.js" ? path.slice(1)
      // The PWA's hashed bundles live in /assets/; its home-screen and favicon images in /icons/ (lane C).
      : (path.startsWith("/assets/") || path.startsWith("/icons/")) && !path.includes("\0") ? path.slice(1) : null;
    if (file === null) return this.#page(res, 404, "Not found", "There is nothing at this address.");
    let root: string;
    let full: string;
    try {
      root = await realpath(this.#options.webDir);
      full = await realpath(join(root, file));
    } catch {
      return this.#page(res, 404, "Not found", file === "index.html" ? "The Kairos phone app is not installed with this kairosd." : "There is nothing at this address.");
    }
    // realpath on both sides: neither `..` nor a symlink can leave the web directory.
    if (!full.startsWith(root + sep)) return this.#page(res, 404, "Not found", "There is nothing at this address.");
    const bytes = await readFile(full);
    this.#headers(res, file === "index.html" || file === "sw.js");
    if (file !== "index.html" && file !== "sw.js" && !file.startsWith("assets/")) res.setHeader("Cache-Control", "no-cache");
    res.writeHead(200, { "Content-Type": TYPES[extname(full)] ?? "application/octet-stream" });
    res.end(bytes);
  }

  #reject(socket: Socket, status: number, text: string): void {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  #upgrade(req: IncomingMessage, socket: Socket): void {
    socket.on("error", () => socket.destroy());
    const refused = this.#filter(req, true);
    if (refused !== null) {
      this.#options.trace("remote.gateway.filtered", { status: refused.status, path: "/ksp", origin: originForTrace(req) });
      this.#reject(socket, refused.status, refused.title);
      return;
    }
    const path = new URL(req.url ?? "/", "http://gateway").pathname;
    const key = req.headers["sec-websocket-key"];
    if (path !== "/ksp" || req.method !== "GET" || (req.headers.upgrade ?? "").toLowerCase() !== "websocket" || req.headers["sec-websocket-version"] !== "13" || !validKey(key)) {
      this.#reject(socket, 400, "Bad Request");
      return;
    }
    const offered = (req.headers["sec-websocket-protocol"] ?? "").split(",").map((p) => p.trim());
    const ticketText = offered.find((p) => p.startsWith(TICKET_PREFIX))?.slice(TICKET_PREFIX.length);
    if (!offered.includes(SUBPROTOCOL) || ticketText === undefined) {
      this.#reject(socket, 400, "Bad Request");
      return;
    }
    let held: { deviceId: string; expires: number; peer?: true } | undefined;
    for (const [ticket, value] of this.#tickets) if (sameSecret(ticket, ticketText)) held = value;
    this.#tickets.delete(ticketText); // Single use, spent by its first upgrade.
    const fresh = held !== undefined && held.expires > this.#now();
    // A peer ticket needs the host to still be a member (and sync on); a phone's needs its grant.
    const peer = fresh && held!.peer === true ? this.#peerBinding(held!.deviceId.slice("peer:".length)) : null;
    const grant = fresh && held!.peer !== true ? this.#options.grant(held!.deviceId) : null;
    if (held === undefined || (peer === null && grant === null)) {
      this.#reject(socket, 401, "Unauthorized");
      return;
    }
    const perDevice = [...this.#sockets].filter((s) => s.deviceId === held.deviceId).length;
    if (perDevice >= this.#limits.connectionsPerDevice || this.#sockets.size >= this.#limits.connectionsTotal) {
      this.#reject(socket, 429, "Too Many Requests");
      return;
    }
    socket.setNoDelay(true);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\nSec-WebSocket-Protocol: ${SUBPROTOCOL}\r\n\r\n`);
    this.#bridge(socket, held.deviceId, ticketText, peer ?? undefined);
  }

  /** M21: the binding of a peer Mac's connection; `live()` re-reads membership on every request. */
  #peerBinding(hostId: string): PeerBinding | null {
    const member = this.#peerHooks()?.member(hostId) ?? null;
    if (member === null) return null;
    return { hostId, label: member.label, live: () => this.#peerHooks()?.member(hostId) != null };
  }

  /** The in-process duplex between one WebSocket and the KSP server, with backpressure both ways. */
  #bridge(socket: Socket, deviceId: string, ticket: string, peer?: PeerBinding): void {
    const [kspSide, gatewaySide] = duplexPair();
    const binding: RemoteBinding = peer === undefined
      ? { deviceId, ticket, grant: () => this.#options.grant(deviceId) }
      : { deviceId, ticket, grant: () => null, peer };
    const outbound = new KspFrameSplitter();
    const inbound = new KspFrameSplitter();
    let entry: Socketed | null = null;
    const ws = new WebSocketConnection(socket, {
      maxMessage: MAX_MESSAGE,
      pingMs: this.#limits.pingMs,
      onMessage: (payload) => {
        inbound.push(payload);
        // A message carries whole frames (strategy section 6.4); a split frame is a protocol error.
        if (inbound.leftover !== 0) {
          ws.close(CLOSE.protocolError, "a message must carry whole KSP frames");
          return;
        }
        if (!gatewaySide.write(payload)) socket.pause();
      },
      onClose: () => {
        gatewaySide.destroy();
        kspSide.destroy();
        if (entry !== null && this.#sockets.delete(entry)) this.#options.connectionsChanged();
      },
    });
    gatewaySide.on("drain", () => socket.resume());
    gatewaySide.on("error", () => {});
    gatewaySide.on("data", (chunk: Buffer) => {
      // Batch every whole frame now available into one message, at most MAX_MESSAGE bytes each.
      const frames = outbound.push(chunk);
      let batch: Buffer[] = [];
      let size = 0;
      const flush = () => {
        if (batch.length === 0) return;
        if (!ws.send(batch.length === 1 ? batch[0]! : Buffer.concat(batch))) gatewaySide.pause();
        batch = [];
        size = 0;
      };
      for (const frame of frames) {
        if (size + frame.length > MAX_MESSAGE) flush();
        batch.push(frame);
        size += frame.length;
      }
      flush();
    });
    socket.on("drain", () => gatewaySide.resume());
    gatewaySide.on("end", () => {
      // The KSP side closed: after connection.error E_DEVICE_REVOKED the close code is 4401.
      ws.close(connection?.fatalCode === "E_DEVICE_REVOKED" ? CLOSE.revoked : CLOSE.normal, connection?.fatalCode ?? "");
    });
    const connection = this.#options.accept(kspSide as unknown as Duplex, binding);
    if (connection === null) return; // E_LIMIT_CONNECTIONS was written on the duplex; it closes.
    entry = { ws, deviceId, connection, ksp: gatewaySide };
    this.#sockets.add(entry);
    if (peer === undefined) this.#options.seen(deviceId);
    this.#options.connectionsChanged();
    this.#options.trace("remote.ws.opened", { device: deviceId, open: this.#sockets.size });
  }
}
