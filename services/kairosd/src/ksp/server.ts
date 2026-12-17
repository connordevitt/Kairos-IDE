// The KSP v1 endpoint (M4 sections 4 and 5): frames, envelope and body
// validation, the versioned handshake, roles, capabilities, the read-only
// compatibility core after a major mismatch, and connection and request
// bounds. Every check reads the registry (messages.json), so the code cannot
// disagree with it. Handlers live in the HandlerRegistry.
import { createHash } from "node:crypto";
import type { Socket } from "node:net";
import {
  ERROR_CODES,
  FRAME_BINARY,
  FrameDecoder,
  FrameError,
  KSP_LIMITS,
  PROTOCOL,
  SENT_LIMITS,
  checkKspBinary,
  expectedRetryable,
  effectiveMinor,
  encodeBinary,
  encodeControl,
  kspError,
  majorMismatch,
  negotiateCapabilities,
  parseBinary,
  parseControlBody,
  PEER_CALLABLE,
  remoteAccessAllows,
  type RemoteAccessLevel,
  type BinaryFrame,
  type KspErr,
  type KspRegistry,
  type MajorMismatch,
  type RegistryRow,
  type Role,
} from "@kairos/ksp/ksp";
import { LOCAL_HOST, THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";
import { EventPriorityQueue } from "./priority.js";
import { tokenMatches } from "../files.js";
import { KspFailure, type HandlerRegistry, type RemoteGrant, type RequestContext, type RuntimeBinding } from "./handlers.js";

/** M21 (KAI-193 R2 #5): a peer Mac is held to M12's row levels as an operate-level device for every project. */
export const PEER_ACCESS: RemoteAccessLevel = "operate";

/**
 * M21 (KAI-193 R2 #5): the connection-level check for a peer Mac's request, terminal input, or event,
 * applied before dispatch like M12's `remoteRefusal`. The row must be peer-callable; a sync.* or owner.*
 * row is peer-only (its remote_access is null by design); any other row must pass M12's remote_access
 * level at operate. Project scope is "all" for a peer (the same user's Mac), so no scope check applies.
 * Capabilities are checked by the caller for every role.
 */
export function peerRefusal(row: RegistryRow, access: RemoteAccessLevel = PEER_ACCESS): KspErr | null {
  if (row.peer !== true) return kspError("E_ROLE_FORBIDDEN", `${row.type} is not available to a peer ${THIS_HOST}`);
  if (PEER_CALLABLE.test(row.type)) return null;
  if (row.remote_access === null) return kspError("E_ROLE_FORBIDDEN", `${row.type} is not available to a remote device`);
  if (!remoteAccessAllows(access, row.remote_access)) {
    return kspError("E_ACCESS_LEVEL", `${row.type} needs access ${row.remote_access}; a peer ${THIS_HOST} has ${access}`, { needed: row.remote_access, access });
  }
  return null;
}

/**
 * M12: what the remote gateway binds a connection to. The ticket is the only token its hello may
 * present; `grant()` is read on every request and event, so an access or scope change applies at
 * once and a revoked device (null) is closed with E_DEVICE_REVOKED.
 */
export type RemoteBinding = {
  readonly deviceId: string;
  readonly ticket: string;
  grant(): RemoteGrant | null;
  /**
   * M21 section 6 (KAI-193): set when the ticket belongs to an approved peer Mac, not a phone. The
   * hello must then say role `peer`, only rows marked `"peer": true` are served, and `live()` is read
   * on every request and event, so a revocation closes the connection with E_DEVICE_REVOKED.
   */
  readonly peer?: PeerBinding;
};

/** M21: the peer Mac a gateway connection is bound to. */
export type PeerBinding = {
  readonly hostId: string;
  readonly label: string;
  live(): boolean;
};

/** M12 project scope (strategy section 6.3): checks a request before its handler and filters what it returns and pushes. */
export interface RemoteScope {
  /** Null to proceed; an error (E_NOT_FOUND for out-of-scope records) to refuse. */
  request(grant: RemoteGrant, type: string, body: Record<string, unknown>): Promise<KspErr | null>;
  /** The result with out-of-scope records removed. */
  result(grant: RemoteGrant, type: string, body: Record<string, unknown>, result: object): Promise<object>;
  /** Whether a pushed event may reach this device. Synchronous: it runs on the send path. */
  event(grant: RemoteGrant, type: string, body: object): boolean;
}

export type HostLinkState = "absent" | "starting" | "attached" | "readonly" | "reconnecting" | "unresponsive" | "draining" | "lost";

export type KspServerOptions = {
  registry: KspRegistry;
  handlers: HandlerRegistry;
  kspToken: string;
  daemonEpoch: number;
  daemonState: () => "recovering" | "ready";
  hostLink: () => HostLinkState;
  /** M4 section 5.2: the binding for a runtime token's SHA-256, or null when no live runtime holds it. */
  runtimeToken: (sha256: string) => RuntimeBinding | null;
  /** A validated `input` frame from an `active` connection with `terminal.stream`. */
  onInput: (connection: KspConnection, frame: BinaryFrame) => void;
  /** A validated client event (such as `terminal.ack`). */
  onEvent: (connection: KspConnection, type: string, body: Record<string, unknown>) => void;
  onClose: (connection: KspConnection) => void;
  /** Called only after a successful response is accepted by the transport. Must not throw. */
  onResponseQueued?: (connection: KspConnection, type: string, body: object) => void;
  /** M12: project-scope checks for gateway connections. Without it, every remote request is refused and nothing is pushed to one. */
  remoteScope?: RemoteScope;
  /** A connection's hello was accepted (it is `active`). A hook for work that follows a client (re)connecting; it must not throw. */
  onHello?: (connection: KspConnection) => void;
  trace: (event: string, fields: object) => void;
  /** Validate every send against its schema; a bad response becomes E_INTERNAL (M4 section 4.4, tests and debug builds). */
  strictSends: boolean;
  /** Test hook: delay every handler this long, so request bounds can be exercised deterministically. */
  testRequestDelayMs?: number | undefined;
  /** Test hook: override M4 section 8.1 values the tests must reach quickly. */
  limits?: Partial<{ hello_timeout_ms: number; max_connections: number; max_requests_in_flight: number }>;
};

type Phase = "connected" | "active" | "readonly" | "closed";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The short-lived client that agents' hooks run (packages/providers/hooks). An agent's own CLI can have the hook role too. */
export const isHookClient = (connection: KspConnection): boolean => connection.role === "hook" && connection.clientName.startsWith("kairos-codex-hook ");

export class KspConnection {
  readonly id: number;
  readonly socket: Socket;
  phase: Phase = "connected";
  role: Role | null = null;
  capabilities: ReadonlySet<string> = new Set();
  binding: RuntimeBinding | null = null;
  /** M12: set only for a connection the remote gateway created; never for the local endpoint. */
  readonly remote: RemoteBinding | null;
  /** The code of the connection.error that closed this connection, if one did (the gateway maps E_DEVICE_REVOKED to close code 4401). */
  fatalCode: string | null = null;
  private tokenHash: string | null = null;
  clientName = "unknown client";
  clientProtocol = { major: 0, minor: 0 };
  minor: number = PROTOCOL.minor;
  mismatch: MajorMismatch | null = null;
  inFlight = 0;
  /** Events and frames withheld because the connection lacks their capability (M4-C5 counts them). */
  withheld = 0;
  private readonly server: KspServer;
  private readonly decoder = new FrameDecoder(SENT_LIMITS.max_control_body, SENT_LIMITS.max_binary_body);
  private chain: Promise<void> = Promise.resolve();
  private helloTimer: NodeJS.Timeout | null;
  private readonly eventQueue: EventPriorityQueue;
  private controlOverflow = false;
  /** Accepted control/event bytes awaiting their own write callbacks, excluding binary backlog. */
  private pendingControlBytes = 0;

  constructor(server: KspServer, id: number, socket: Socket, helloTimeoutMs: number, remote: RemoteBinding | null = null) {
    this.server = server;
    this.id = id;
    this.socket = socket;
    this.remote = remote;
    const writable = () => this.writable;
    this.eventQueue = new EventPriorityQueue({
      get writable() { return writable(); },
      get bufferedBytes() { return socket.writableLength; },
      write: (frame) => this.writeEncoded(frame),
      fail: (reason) => this.fatal(kspError("E_TOO_MANY_REQUESTS", reason)),
    }, KSP_LIMITS.socket_send_budget);
    socket.on("drain", () => this.eventQueue.flush());
    this.helloTimer = setTimeout(() => this.fatal(kspError("E_HELLO_TIMEOUT", `no hello within ${helloTimeoutMs} ms`)), helloTimeoutMs);
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      this.clearHelloTimer();
      this.eventQueue.close();
      const was = this.phase;
      this.phase = "closed";
      server.closed(this, was);
    });
  }

  get context(): RequestContext {
    const remote = this.role === "remote" ? this.remote?.grant() ?? null : null;
    const peerBinding = this.role === "peer" ? this.remote?.peer ?? null : null;
    const peer = peerBinding === null ? null : { host_id: peerBinding.hostId, label: peerBinding.label };
    return { connectionId: this.id, socket: this.socket, role: this.role ?? "cli", capabilities: this.capabilities, binding: this.binding, readonly: this.phase === "readonly", remote, peer };
  }

  /** M12: the remote grant, or null after closing a revoked device's connection. */
  private liveGrant(): RemoteGrant | null {
    const grant = this.remote?.grant() ?? null;
    if (grant === null) this.fatal(kspError("E_DEVICE_REVOKED", `this device's access was removed; pair it again from your ${THIS_HOST}`));
    return grant;
  }

  /** M21: whether the peer Mac is still an approved member; closes the connection when it is not. */
  private livePeer(): boolean {
    if (this.remote?.peer?.live() === true) return true;
    this.fatal(kspError("E_DEVICE_REVOKED", `this ${THIS_HOST}'s sync membership was revoked; it needs a new key and a new approval`));
    return false;
  }

  /** M12: a row's remote_access against the device's level; null rows are never remote. */
  private remoteRefusal(row: RegistryRow, grant: RemoteGrant): KspErr | null {
    if (row.remote_access === null) return kspError("E_ROLE_FORBIDDEN", `${row.type} is not available to a remote device`);
    if (!remoteAccessAllows(grant.access, row.remote_access)) {
      return kspError("E_ACCESS_LEVEL", `${row.type} needs access ${row.remote_access}; this device has ${grant.access}`, { needed: row.remote_access, access: grant.access });
    }
    return null;
  }

  has(capability: string | null): boolean {
    return capability === null || this.capabilities.has(capability);
  }

  private clearHelloTimer() {
    if (this.helloTimer) clearTimeout(this.helloTimer);
    this.helloTimer = null;
  }

  private get writable() {
    return !this.socket.destroyed && !this.socket.writableEnded && this.phase !== "closed";
  }

  /** Sends one control message, validating it first when strict. */
  private writeEncoded(frame: Buffer): boolean {
    if (!this.writable) return false;
    if (!this.controlOverflow && this.pendingControlBytes + frame.byteLength > KSP_LIMITS.socket_send_budget + KSP_LIMITS.control_reserve) {
      this.controlOverflow = true;
      this.fatal(kspError("E_TOO_MANY_REQUESTS", "connection send reserve exhausted"));
      return false;
    }
    // Control has its own reservation: legacy binary backlog cannot consume it.
    // socket.write(false) accepted these bytes. Only its callback releases the charge.
    this.pendingControlBytes += frame.byteLength;
    let pending = true;
    const release = () => {
      if (!pending) return;
      pending = false;
      this.pendingControlBytes -= frame.byteLength;
    };
    try {
      this.socket.write(frame, release);
    } catch (error) {
      release();
      throw error;
    }
    return true;
  }

  sendControl(message: Record<string, unknown>): boolean {
    if (!this.writable) return false;
    const checked = this.server.checkedSend(message);
    return checked !== null && this.writeEncoded(encodeControl(checked));
  }

  get eventSendStats(): { coalesced: number; dropped: number; pendingBytes: number; pendingCount: number } {
    return { ...this.eventQueue.stats, pendingBytes: this.eventQueue.pendingBytes, pendingCount: this.eventQueue.pendingCount };
  }

  /** Sends an event if this connection accepted the capability its row needs. */
  sendEvent(type: string, body: object): boolean {
    const row = this.server.registry.lookup(type);
    if (this.phase !== "active" && type !== "connection.error") return false;
    if (row !== undefined && !this.has(row.capability)) {
      this.withheld += 1;
      return false;
    }
    if (this.role === "peer" && type !== "connection.error" && (row?.peer !== true || this.remote?.peer?.live() !== true)) {
      // M21: a peer Mac receives only peer-callable pushes (sync.changed and the like).
      this.withheld += 1;
      return false;
    }
    if (this.role === "remote" && type !== "connection.error") {
      // M12: a never-remote push (remote.state) and anything outside the device's projects stay home.
      const grant = this.remote?.grant() ?? null;
      const scope = this.server.options.remoteScope;
      if (grant === null || row === undefined || this.remoteRefusal(row, grant) !== null || scope === undefined || !scope.event(grant, type, body)) {
        this.withheld += 1;
        return false;
      }
    }
    if (!this.writable) return false;
    const checked = this.server.checkedSend({ v: 1, kind: "evt", type, body });
    if (checked === null) {
      this.fatal(kspError("E_INTERNAL", "event failed its wire schema"));
      return false;
    }
    const result = this.eventQueue.offer(type, body, encodeControl(checked));
    if (result === "dropped") this.server.options.trace("ksp.event.dropped", { connection: this.id, type, dropped: this.eventQueue.stats.dropped });
    return result === "sent" || result === "queued";
  }

  /** Sends an output or snapshot_chunk frame; only a `terminal.stream` connection ever gets one (M4 section 4.3). */
  sendBinary(bytes: Buffer): boolean {
    if (!this.writable || this.phase !== "active") return false;
    if (!this.capabilities.has("terminal.stream")) {
      this.withheld += 1;
      return false;
    }
    this.socket.write(bytes);
    return true;
  }

  /** `connection.error`, then close (M4 section 4.2). */
  fatal(error: KspErr): void {
    if (this.phase === "closed") return;
    this.clearHelloTimer();
    this.fatalCode = error.code;
    this.server.options.trace("ksp.connection.fatal", { connection: this.id, role: this.role, code: error.code });
    this.sendControl({ v: 1, kind: "evt", type: "connection.error", body: error });
    this.phase = "closed";
    this.socket.end();
    this.socket.destroySoon?.();
  }

  private respond(id: string, type: string, result: { ok: true; body: object } | { ok: false; error: KspErr }) {
    if (result.ok) {
      if (this.sendControl({ v: 1, kind: "res", id, type, ok: true, body: result.body })) this.server.options.onResponseQueued?.(this, type, result.body);
    } else this.sendControl({ v: 1, kind: "res", id, type, ok: false, error: result.error });
  }

  private refuse(id: string, type: string, error: KspErr, pointer?: string) {
    this.server.options.trace("ksp.request.refused", { connection: this.id, role: this.role, type, code: error.code, ...(pointer !== undefined ? { pointer } : {}) });
    this.respond(id, type, { ok: false, error });
  }

  private onData(chunk: Buffer): void {
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.fatal(kspError("E_FRAME", (error as Error).message));
      return;
    }
    for (const frame of frames) {
      if (this.phase === "closed" || !this.writable) return;
      if (frame.frameType === FRAME_BINARY) this.onBinary(frame.body);
      else this.onControl(frame.body);
    }
  }

  private onBinary(body: Buffer): void {
    if (this.phase === "connected") {
      this.fatal(kspError("E_FRAME", "only a hello request is allowed before the handshake"));
      return;
    }
    let frame: BinaryFrame;
    try {
      frame = parseBinary(body);
      checkKspBinary(frame, "daemon");
    } catch (error) {
      this.fatal(kspError("E_FRAME", error instanceof FrameError ? error.message : String(error)));
      return;
    }
    if (this.phase === "readonly") {
      // M4 section 4.4: a binary frame has no request id to answer, and a mismatched client has no business writing terminal input.
      this.fatal(kspError("E_PROTOCOL_MAJOR", "this connection is read-only after a protocol major mismatch; terminal input is refused", { ...this.mismatch }));
      return;
    }
    const row = this.server.registry.lookup("terminal.input");
    if (this.role === "remote" && row !== undefined) {
      const grant = this.liveGrant();
      if (grant === null) return;
      const refusal = this.remoteRefusal(row, grant);
      if (refusal !== null) {
        // A binary frame has no request id to answer; the frame is dropped and the connection stays (strategy section 6.3).
        this.server.options.trace("ksp.remote.input_refused", { connection: this.id, device: grant.device_id, code: refusal.code });
        return;
      }
    } else if (this.role === "peer") {
      // M21: a peer Mac types into a terminal only while terminal.input is peer-callable.
      if (!this.livePeer()) return;
      if (row?.peer !== true) {
        this.fatal(kspError("E_ROLE_FORBIDDEN", `terminal input is not available to a peer ${THIS_HOST}`));
        return;
      }
      const refusal = peerRefusal(row);
      if (refusal !== null) {
        // Like a phone's refused frame: dropped, the link stays (strategy section 6.3).
        this.server.options.trace("ksp.peer.input_refused", { connection: this.id, code: refusal.code });
        return;
      }
    } else if (row !== undefined && this.role !== null && !row.roles.includes(this.role)) {
      this.fatal(kspError("E_ROLE_FORBIDDEN", `role ${this.role} may not send terminal input`));
      return;
    }
    if (!this.capabilities.has("terminal.stream")) {
      // The client could never receive its terminal.input_ack (M4 section 4.4).
      this.fatal(kspError("E_CAPABILITY_REQUIRED", "terminal input needs the terminal.stream capability", { capability: "terminal.stream" }));
      return;
    }
    const payload = Buffer.from(frame.payload); // The decoder's buffer is reused; keep this frame's bytes.
    this.serial(() => this.server.options.onInput(this, { ...frame, payload }));
  }

  private serial(task: () => void | Promise<void>): void {
    this.chain = this.chain.then(task).catch((error: unknown) => this.server.options.trace("ksp.internal", { connection: this.id, message: (error as Error).message }));
  }

  private onControl(body: Buffer): void {
    const registry = this.server.registry;
    const message = parseControlBody(body);
    const violation = message === undefined ? { pointer: "", keyword: "type" } : registry.validateEnvelope(message);
    if (message === undefined || violation !== null) {
      this.fatal(kspError("E_SCHEMA", "the control body is not a valid KSP envelope", { pointer: violation?.pointer ?? "", keyword: violation?.keyword ?? "type" }));
      return;
    }
    const kind = message["kind"];
    const type = message["type"] as string;
    if (this.phase === "connected" && !(kind === "req" && type === "hello")) {
      this.fatal(kspError("E_FRAME", "only a hello request is allowed before the handshake"));
      return;
    }
    if (kind === "evt") {
      this.onClientEvent(type, message["body"] as Record<string, unknown>);
      return;
    }
    if (kind !== "req") {
      return; // A client never sends responses; one is ignored like an unknown event.
    }
    const id = message["id"] as string;
    const requestBody = message["body"] as Record<string, unknown>;
    const maxInFlight = this.server.limit("max_requests_in_flight");
    if (this.inFlight >= maxInFlight) {
      this.refuse(id, type, kspError("E_TOO_MANY_REQUESTS", `over max_requests_in_flight (${maxInFlight}) on this connection`));
      return;
    }
    if (type === "hello") {
      this.onHello(id, requestBody);
      return;
    }
    this.dispatch(id, type, requestBody);
  }

  private onClientEvent(type: string, body: Record<string, unknown>): void {
    if (this.phase !== "active") return;
    const row = this.server.registry.lookup(type, body);
    if (row === undefined || row.kind !== "evt" || row.direction !== "to_daemon") return; // Unknown events are ignored (M4 section 4.2).
    if (this.role === "remote") {
      const grant = this.liveGrant();
      if (grant === null || this.remoteRefusal(row, grant) !== null || !this.has(row.capability)) return;
    } else if (this.role === "peer") {
      if (!this.livePeer() || peerRefusal(row) !== null || !this.has(row.capability)) return;
    } else if ((this.role !== null && !row.roles.includes(this.role)) || !this.has(row.capability)) return;
    const violation = this.server.registry.validateBody(type, "event", body);
    if (violation !== null) {
      this.fatal(kspError("E_SCHEMA", `${type} body does not match its schema`, { pointer: violation.pointer, keyword: violation.keyword }));
      return;
    }
    this.server.options.onEvent(this, type, body);
  }

  private onHello(id: string, body: Record<string, unknown>): void {
    const registry = this.server.registry;
    const options = this.server.options;
    if (this.phase !== "connected") {
      this.refuse(id, "hello", kspError("E_SCHEMA", "hello was already accepted on this connection", { pointer: "", keyword: "const" }));
      return;
    }
    // Check order (M4 section 5.1): schema, token, major, role, capabilities.
    const violation = registry.validateBody("hello", "request", body);
    if (violation !== null) {
      this.refuse(id, "hello", kspError("E_SCHEMA", "hello body does not match its schema", { pointer: violation.pointer, keyword: violation.keyword }), violation.pointer);
      return;
    }
    const token = body["token"] as string;
    if (this.remote !== null) {
      this.onRemoteHello(id, body, token);
      return;
    }
    let binding: RuntimeBinding | null = null;
    const isKspToken = tokenMatches(options.kspToken, token);
    let tokenHash: string | null = null;
    if (!isKspToken) {
      tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
      binding = options.runtimeToken(tokenHash);
    }
    if (!isKspToken && binding === null) {
      options.trace("ksp.auth.failed", { connection: this.id });
      this.refuseHello(id, kspError("E_AUTH", "authentication failed"));
      return;
    }
    const protocol = body["protocol"] as { major: number; minor: number };
    const client = body["client"] as { name: string; version: string };
    this.clientName = `${client.name} ${client.version}`;
    this.clientProtocol = { major: protocol.major, minor: protocol.minor };
    this.clearHelloTimer();
    if (protocol.major !== PROTOCOL.major) {
      this.phase = "readonly";
      this.mismatch = majorMismatch(protocol, client.name);
      this.binding = binding;
      this.tokenHash = tokenHash;
      options.trace("ksp.connection.readonly", { connection: this.id, client: this.clientName, protocol, action: this.mismatch.action });
      this.respond(id, "hello", { ok: false, error: kspError("E_PROTOCOL_MAJOR", `KSP major ${protocol.major} differs from this kairosd's ${PROTOCOL.major}; this connection is read-only`, { ...this.mismatch }) });
      return;
    }
    const role = body["role"] as string;
    if (!registry.roles.includes(role)) {
      this.refuseHello(id, kspError("E_ROLE_FORBIDDEN", `role ${role} is not allowed on the local endpoint`));
      return;
    }
    if ((role === "hook") !== (binding !== null)) {
      // desktop and cli need ksp.token; hook needs a runtime token (M4 section 5.1).
      this.refuseHello(id, kspError("E_ROLE_FORBIDDEN", "the hello role does not fit its token"));
      return;
    }
    this.role = role as Role;
    this.binding = binding;
    this.tokenHash = tokenHash;
    this.capabilities = new Set(negotiateCapabilities(body["capabilities"] as string[]));
    this.minor = effectiveMinor(protocol.minor);
    this.phase = "active";
    options.trace("ksp.connection.opened", { connection: this.id, role, client: this.clientName, protocol: { major: PROTOCOL.major, minor: this.minor }, capabilities: [...this.capabilities], ...(binding ? { token_kind: binding.kind } : {}) });
    this.respond(id, "hello", {
      ok: true,
      body: {
        protocol: { major: PROTOCOL.major, minor: this.minor },
        daemon_epoch: options.daemonEpoch,
        daemon_state: options.daemonState(),
        capabilities: [...this.capabilities],
        limits: { ...SENT_LIMITS },
        host_link: options.hostLink(),
        host_os: LOCAL_HOST,
      },
    });
    options.onHello?.(this);
  }

  /**
   * M12 gateway hello (strategy section 6.4): role `remote` with the connection's single-use
   * ticket as `token`. ksp.token and runtime tokens are never accepted here, and the local
   * endpoint never reaches this path, so it keeps refusing role `remote`.
   */
  private onRemoteHello(id: string, body: Record<string, unknown>, token: string): void {
    const options = this.server.options;
    const remote = this.remote!;
    if (!tokenMatches(remote.ticket, token)) {
      options.trace("ksp.auth.failed", { connection: this.id, remote: true });
      this.refuseHello(id, kspError("E_AUTH", "authentication failed"));
      return;
    }
    const protocol = body["protocol"] as { major: number; minor: number };
    const client = body["client"] as { name: string; version: string };
    this.clientName = `${client.name} ${client.version}`;
    this.clientProtocol = { major: protocol.major, minor: protocol.minor };
    this.clearHelloTimer();
    if (remote.peer !== undefined) {
      this.onPeerHello(id, body, remote.peer);
      return;
    }
    if (body["role"] !== "remote") {
      this.refuseHello(id, kspError("E_ROLE_FORBIDDEN", "a gateway connection must say hello with role remote"));
      return;
    }
    const grant = remote.grant();
    if (grant === null) {
      this.refuseHello(id, kspError("E_DEVICE_REVOKED", `this device's access was removed; pair it again from your ${THIS_HOST}`));
      return;
    }
    if (protocol.major !== PROTOCOL.major) {
      this.role = "remote";
      this.phase = "readonly";
      this.mismatch = majorMismatch(protocol, client.name);
      this.respond(id, "hello", { ok: false, error: kspError("E_PROTOCOL_MAJOR", `KSP major ${protocol.major} differs from this kairosd's ${PROTOCOL.major}; this connection is read-only`, { ...this.mismatch }) });
      return;
    }
    this.role = "remote";
    this.capabilities = new Set(negotiateCapabilities(body["capabilities"] as string[]));
    this.minor = effectiveMinor(protocol.minor);
    this.phase = "active";
    options.trace("ksp.connection.opened", { connection: this.id, role: "remote", device: remote.deviceId, access: grant.access, client: this.clientName, protocol: { major: PROTOCOL.major, minor: this.minor }, capabilities: [...this.capabilities] });
    this.respond(id, "hello", {
      ok: true,
      body: {
        protocol: { major: PROTOCOL.major, minor: this.minor },
        daemon_epoch: options.daemonEpoch,
        daemon_state: options.daemonState(),
        capabilities: [...this.capabilities],
        limits: { ...SENT_LIMITS },
        host_link: options.hostLink(),
        host_os: LOCAL_HOST,
      },
    });
    options.onHello?.(this);
  }

  /**
   * M21 section 6 (KAI-193): a peer Mac's hello on a gateway connection whose single-use ticket it
   * earned by signing the gateway's challenge with its host key. Role `peer` only; a major mismatch
   * refuses outright (sync needs both Macs on one protocol), so a peer never sits read-only.
   */
  private onPeerHello(id: string, body: Record<string, unknown>, peer: PeerBinding): void {
    const options = this.server.options;
    if (body["role"] !== "peer") {
      this.refuseHello(id, kspError("E_ROLE_FORBIDDEN", `a peer ${THIS_HOST}'s gateway connection must say hello with role peer`));
      return;
    }
    if (!peer.live()) {
      this.refuseHello(id, kspError("E_DEVICE_REVOKED", `this ${THIS_HOST}'s sync membership was revoked; it needs a new key and a new approval`));
      return;
    }
    const protocol = body["protocol"] as { major: number; minor: number };
    if (protocol.major !== PROTOCOL.major) {
      this.refuseHello(id, kspError("E_PROTOCOL_MAJOR", `KSP major ${protocol.major} differs from this kairosd's ${PROTOCOL.major}; update Kairos on both ${THIS_HOST_PLURAL}`, { ...majorMismatch(protocol, this.clientName) }));
      return;
    }
    this.role = "peer";
    this.capabilities = new Set(negotiateCapabilities(body["capabilities"] as string[]));
    this.minor = effectiveMinor(protocol.minor);
    this.phase = "active";
    options.trace("ksp.connection.opened", { connection: this.id, role: "peer", host: peer.hostId, client: this.clientName, protocol: { major: PROTOCOL.major, minor: this.minor }, capabilities: [...this.capabilities] });
    this.respond(id, "hello", {
      ok: true,
      body: {
        protocol: { major: PROTOCOL.major, minor: this.minor },
        daemon_epoch: options.daemonEpoch,
        daemon_state: options.daemonState(),
        capabilities: [...this.capabilities],
        limits: { ...SENT_LIMITS },
        host_link: options.hostLink(),
        host_os: LOCAL_HOST,
      },
    });
    options.onHello?.(this);
  }

  /** A hello refusal that closes (E_AUTH, E_ROLE_FORBIDDEN): the answer goes to the hello's id, then the connection closes. */
  private refuseHello(id: string, error: KspErr): void {
    this.respond(id, "hello", { ok: false, error });
    this.phase = "closed";
    this.clearHelloTimer();
    this.socket.end();
    this.socket.destroySoon?.();
  }

  /** M4 section 5.2: a bound hook connection may send only what its token kind allows, for its own runtime. */
  private runtimeTokenRefusal(row: RegistryRow, body: Record<string, unknown>): string | null {
    const binding = this.binding;
    if (binding === null || this.role !== "hook") return null;
    if (this.tokenHash === null || this.server.options.runtimeToken(this.tokenHash) === null) return "revoked";
    if (!row.hook_tokens.includes(binding.kind)) return "token kind";
    if (typeof body["session_id"] === "string" && body["session_id"] !== binding.session_id) return "session";
    if (typeof body["runtime_epoch"] === "number" && body["runtime_epoch"] !== binding.runtime_epoch) return "epoch";
    return null;
  }

  /** M12: scope check, handler, then the scope filter on its result. Without a RemoteScope nothing remote is served. */
  private async remoteRun(type: string, body: Record<string, unknown>, handler: (request: RequestContext, body: Record<string, unknown>) => object | Promise<object>): Promise<{ ok: true; body: object } | { ok: false; error: KspErr }> {
    const scope = this.server.options.remoteScope;
    const grant = this.remote?.grant() ?? null;
    if (grant === null) return { ok: false, error: kspError("E_DEVICE_REVOKED", `this device's access was removed; pair it again from your ${THIS_HOST}`) };
    if (scope === undefined) return { ok: false, error: kspError("E_ROLE_FORBIDDEN", "this kairosd serves no remote requests") };
    const denied = await scope.request(grant, type, body);
    if (denied !== null) return { ok: false, error: denied };
    const result = await handler(this.context, body);
    return { ok: true, body: await scope.result(grant, type, body, result) };
  }

  private dispatch(id: string, type: string, body: Record<string, unknown>): void {
    const server = this.server;
    const registry = server.registry;
    const row = registry.lookup(type, body);
    if (this.phase === "readonly") {
      if (row === undefined || !row.core) {
        // M4 section 5.4: every request outside the compatibility core, known or not, gets the same guidance.
        this.refuse(id, type, kspError("E_PROTOCOL_MAJOR", `${type} is refused on a read-only connection; only the compatibility core is served`, { ...this.mismatch }));
        return;
      }
    } else {
      if (row === undefined || row.kind !== "req") {
        this.refuse(id, type, kspError("E_UNKNOWN_TYPE", `unknown request type ${type}`));
        return;
      }
      if (row.since_minor > this.minor) {
        this.refuse(id, type, kspError("E_UNKNOWN_TYPE", `${type} needs KSP 1.${row.since_minor}; this connection runs 1.${this.minor}`));
        return;
      }
      if (this.role === "remote") {
        const grant = this.liveGrant();
        if (grant === null) return;
        const refusal = this.remoteRefusal(row, grant);
        if (refusal !== null) {
          this.refuse(id, type, refusal);
          return;
        }
      } else if (this.role === "peer") {
        if (!this.livePeer()) return;
        const refusal = peerRefusal(row);
        if (refusal !== null) {
          this.refuse(id, type, refusal);
          return;
        }
      } else if (this.role === null || !row.roles.includes(this.role)) {
        this.refuse(id, type, kspError("E_ROLE_FORBIDDEN", `role ${this.role} may not send ${type}`));
        return;
      }
      const tokenRefusal = this.runtimeTokenRefusal(row, body);
      if (tokenRefusal !== null) {
        server.options.trace("ksp.auth.runtime_token_refused", { connection: this.id, type, token_kind: this.binding?.kind, check: tokenRefusal });
        this.respond(id, type, { ok: false, error: kspError("E_RUNTIME_TOKEN", "this runtime token does not allow that request") });
        return;
      }
      if (!this.has(row.capability)) {
        this.refuse(id, type, kspError("E_CAPABILITY_REQUIRED", `${type} needs the ${row.capability} capability`, { capability: row.capability as string }));
        return;
      }
    }
    // Domain mutations and acknowledged label appends write only while ready.
    // A label has no receipt or automatic retry; refusal happens before its handler can append.
    if ((row!.class === "Mutation" || row!.class === "Control") && server.options.daemonState() !== "ready") {
      this.refuse(id, type, kspError("E_NOT_READY", "kairosd is not ready; reads work, writes do not"));
      return;
    }
    const violation = registry.validateBody(type, "request", body);
    if (violation !== null) {
      this.refuse(id, type, kspError("E_SCHEMA", `${type} body does not match its schema`, { pointer: violation.pointer, keyword: violation.keyword }), violation.pointer);
      return;
    }
    const entry = server.options.handlers.get(type);
    if (entry === undefined) {
      this.refuse(id, type, kspError("E_UNKNOWN_TYPE", `${type} is registered for outline ${row!.phase}; this kairosd build has no handler for it yet`));
      return;
    }
    this.inFlight += 1;
    const run = async () => {
      let result: { ok: true; body: object } | { ok: false; error: KspErr };
      try {
        if (server.options.testRequestDelayMs) await sleep(server.options.testRequestDelayMs);
        if (this.role === "remote") result = await this.remoteRun(type, body, entry.handler);
        else result = { ok: true, body: await entry.handler(this.context, body) };
      } catch (error) {
        result = { ok: false, error: error instanceof KspFailure ? error.error : kspError("E_INTERNAL", (error as Error).message) };
      } finally {
        this.inFlight -= 1;
      }
      this.respond(id, type, result);
    };
    if (entry.serial) this.serial(run);
    else void run();
  }
}

export class KspServer {
  readonly options: KspServerOptions;
  readonly registry: KspRegistry;
  readonly connections = new Set<KspConnection>();
  private readonly bySocket = new Map<Socket, KspConnection>();
  private nextId = 1;

  constructor(options: KspServerOptions) {
    this.options = options;
    this.registry = options.registry;
  }

  limit(name: "hello_timeout_ms" | "max_connections" | "max_requests_in_flight"): number {
    return this.options.limits?.[name] ?? KSP_LIMITS[name];
  }

  /** Accepts one socket; over max_connections it gets E_LIMIT_CONNECTIONS and closes (M4 section 8.1). */
  accept(socket: Socket, remote: RemoteBinding | null = null): KspConnection | null {
    if (this.connections.size >= this.limit("max_connections")) {
      this.options.trace("ksp.connection.refused", { code: "E_LIMIT_CONNECTIONS", open: this.connections.size });
      socket.on("error", () => socket.destroy());
      socket.end(encodeControl({ v: 1, kind: "evt", type: "connection.error", body: kspError("E_LIMIT_CONNECTIONS", `kairosd is at max_connections (${this.limit("max_connections")})`) }));
      return null;
    }
    const connection = new KspConnection(this, this.nextId++, socket, this.limit("hello_timeout_ms"), remote);
    this.connections.add(connection);
    this.bySocket.set(socket, connection);
    return connection;
  }

  closed(connection: KspConnection, was: Phase): void {
    if (!this.connections.delete(connection)) return;
    this.bySocket.delete(connection.socket);
    if (was !== "connected") this.options.trace("ksp.connection.closed", { connection: connection.id, role: connection.role, was });
    this.options.onClose(connection);
  }

  /** M12 revocation: every live connection of the device gets `connection.error` E_DEVICE_REVOKED and closes. */
  closeDevice(deviceId: string): number {
    let closed = 0;
    for (const connection of this.connections) {
      if (connection.remote?.deviceId !== deviceId) continue;
      connection.fatal(kspError("E_DEVICE_REVOKED", `this device's access was removed; pair it again from your ${THIS_HOST}`));
      closed += 1;
    }
    return closed;
  }

  /** Remote connections, for status and per-device counts. */
  remoteConnections(): KspConnection[] {
    return [...this.connections].filter((connection) => connection.remote !== null);
  }

  of(socket: Socket): KspConnection | undefined {
    return this.bySocket.get(socket);
  }

  /** Sends an event to every active connection that accepted its row's capability. */
  broadcast(type: string, body: object): void {
    for (const connection of this.connections) connection.sendEvent(type, body);
  }

  /** Strict mode: a send that fails its own schema becomes E_INTERNAL (responses) or is dropped (events), and is traced. */
  checkedSend(message: Record<string, unknown>): Record<string, unknown> | null {
    if (!this.options.strictSends) return message;
    const kind = message["kind"];
    const type = message["type"] as string;
    let violation = this.registry.validateEnvelope(message);
    if (violation === null && kind === "res" && message["ok"] === true) violation = this.registry.validateBody(type, "response", message["body"]);
    const error = kind === "res" && message["ok"] === false ? (message["error"] as KspErr) : kind === "evt" && type === "connection.error" ? (message["body"] as KspErr) : null;
    if (violation === null && error !== null) {
      if (error.details !== undefined) violation = this.registry.validateErrorDetails(error.code, error.details);
      // M4-C10: every error kairosd sends is in the M4 section 9 table, with the table's retryable value.
      const row = ERROR_CODES[error.code];
      if (violation === null && row === undefined) violation = { pointer: "/error/code", keyword: "enum", path: "$.error.code", reason: `${error.code} is not in the M4 section 9 table` };
      else if (violation === null && row !== undefined) {
        // The table's value, or a documented exception keyed to its cause in details (RETRYABLE_EXCEPTIONS); never a blanket skip.
        const expected = expectedRetryable(error.code, error.details);
        if (expected !== null && expected !== error.retryable) {
          violation = { pointer: "/error/retryable", keyword: "const", path: "$.error.retryable", reason: `${error.code} must have retryable ${String(expected)} here` };
        }
      }
    }
    if (violation === null && kind === "evt" && this.registry.lookup(type) !== undefined) violation = this.registry.validateBody(type, "event", message["body"]);
    if (violation === null) return message;
    this.options.trace("ksp.send.invalid", { kind, type, pointer: violation.pointer, keyword: violation.keyword, reason: violation.reason });
    if (kind === "res") {
      return { v: 1, kind: "res", id: message["id"], type, ok: false, error: kspError("E_INTERNAL", `kairosd built an invalid ${type} response at ${violation.pointer} (${violation.keyword})`) };
    }
    return null;
  }

  /** Encodes a binary frame for clients (output or snapshot_chunk). */
  static binary(frame: BinaryFrame): Buffer {
    return encodeBinary(frame);
  }
}
