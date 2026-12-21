// The node-pty candidate host (M2). It owns PTYs, the per-session ring, the
// controller link, and kairos-term supervision. It holds no domain logic, no
// database access, and no provider awareness, and it never parses terminal bytes.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { delimiter, isAbsolute, join, resolve as resolvePath } from "node:path";
import {
  BIN,
  BIN_FLAG_REPLAY,
  FRAME_BINARY,
  FrameDecoder,
  FrameError,
  LIMITS,
  retainedExits,
  PROTOCOL,
  checkBinaryRules,
  encodeBinaryParts,
  encodeControl,
  parseBinary,
  parseControlBody,
  type BinaryFrame,
  type SchemaRegistry,
} from "@kairos/ksp/pty";
import type { Config } from "./config.js";
import type { Log } from "./log.js";
import { ModelError, ModelSupervisor, type ModelState } from "./model.js";
import { processTable, sessionTree, signalAll, signalGroup, ttyOf } from "./proc.js";
import type { Dims, ExitRecord, RingEvent } from "./ring.js";
import { Session, signalName, type ModelSpec } from "./session.js";

type Body = Record<string, unknown>;
type Key = { session_id: string; runtime_epoch: number };

class HostError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details: Body | undefined;
  constructor(code: string, message: string, retryable = false, details?: Body) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

const RETRYABLE = new Set(["E_TOO_MANY_REQUESTS", "E_LIMIT_SESSIONS", "E_INPUT_WINDOW"]);
function fail(code: string, message: string, details?: Body): never {
  throw new HostError(code, message, RETRYABLE.has(code), details);
}

const READONLY_ALLOWED = new Set(["host.ping", "session.list", "host.drain"]);
const TREE_POLL_MS = 50;
const FORCE_DEADLINE_MS = 1_000;

type Subscription = {
  conn: Conn;
  session: Session;
  mode: "lossy" | "lossless";
  priority: "focused" | "normal";
  /** Next seq to send. */
  next: number;
  /** Lossless: events through this seq are acknowledged. */
  acked: number;
};

type SnapshotFlight = { remaining: number; index: number; timer: NodeJS.Timeout };

class Conn {
  readonly socket: Socket;
  readonly decoder = new FrameDecoder();
  state: "connected" | "active" | "readonly" | "closed" = "connected";
  controller = false;
  inflight = 0;
  readonly subs = new Map<string, Subscription>();
  readonly snapshots = new Map<string, SnapshotFlight>();
  readonly acks = new Map<string, { key: Key; through: number; timer: NodeJS.Timeout }>();
  pumpQueued = false;
  preferFocused = true;
  rr = { focused: 0, normal: 0 };
  helloTimer: NodeJS.Timeout | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
  }

  get open(): boolean {
    return this.state !== "closed";
  }
}

export class Host {
  readonly instanceId = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private readonly startedMono = performance.now();
  private readonly sessions = new Map<string, Session>();
  /** Per session_id: the highest epoch ever seen, kept after release, and its rows. */
  private readonly ids = new Map<string, { highest: number; rows: Map<number, Session> }>();
  private readonly spawnWaiters = new Map<string, ((session: Session) => void)[]>();
  private readonly conns = new Set<Conn>();
  private controller: Conn | null = null;
  private highestEpoch = 0;
  private server: Server | null = null;
  private draining: { response: Body; graceMs: number } | null = null;
  private streamTrimQueued = false;
  private stopped = false;
  private readonly model: ModelSupervisor;
  private modelPumpQueued = false;
  private readonly token: Buffer;

  private readonly config: Config;
  private readonly log: Log;
  private readonly schemas: SchemaRegistry;
  private readonly version: string;
  private readonly onExitProcess: (code: number) => void;

  constructor(config: Config, token: string, log: Log, schemas: SchemaRegistry, version: string, onExitProcess: (code: number) => void) {
    this.config = config;
    this.token = Buffer.from(token, "utf8");
    this.log = log;
    this.schemas = schemas;
    this.version = version;
    this.onExitProcess = onExitProcess;
    this.model = new ModelSupervisor(
      { entry: config.model === "process" ? config.modelEntry : null, nodePath: config.nodePath, hostInstanceId: this.instanceId },
      log,
      schemas,
      {
        state: (state, restarts) => this.onModelState(state, restarts),
        ready: (afterCrash) => this.onModelReady(afterCrash),
        outage: () => this.onModelOutage(),
        applied: (keyStr, through) => this.onModelApplied(keyStr, through),
        status: (keyStr, fidelity) => this.onModelStatus(keyStr, fidelity),
        reply: (keyStr, afterSeq, payload) => this.onModelReply(keyStr, afterSeq, payload),
        chunk: (keyStr, index, payload) => this.onModelChunk(keyStr, index, payload),
        writable: () => this.queueModelPump(),
      },
    );
  }

  // ---------------------------------------------------------------- endpoint

  /** Binds the endpoint (M2 section 3, singleton). Resolves to an exit code on refusal. */
  async listen(): Promise<number | null> {
    const endpoint = this.config.endpoint;
    const live = await new Promise<boolean | "stale">((resolve) => {
      const probe = createConnection(endpoint);
      probe.once("connect", () => {
        probe.destroy();
        resolve(true);
      });
      probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "ECONNREFUSED" ? "stale" : false));
    });
    if (live === true) {
      this.log.write("endpoint_served", {});
      return 10;
    }
    if (live === "stale" && process.platform !== "win32") {
      const { rmSync } = await import("node:fs");
      rmSync(endpoint, { force: true });
      this.log.write("endpoint_stale_unlinked", {});
    }
    const server = createServer((socket) => this.accept(socket));
    this.server = server;
    const previous = process.platform === "win32" ? 0 : process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(endpoint, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } catch (error) {
      this.log.write("endpoint_bind_failed", { code: (error as NodeJS.ErrnoException).code ?? "unknown" });
      return (error as NodeJS.ErrnoException).code === "EADDRINUSE" ? 10 : 12;
    } finally {
      if (process.platform !== "win32") {
        process.umask(previous);
      }
    }
    this.log.write("serving", { host_instance_id: this.instanceId, pid: process.pid, model: this.config.model });
    // Sizes only: lets a memory gate tell live heap from allocator high-water (M2-C4).
    setInterval(() => {
      const usage = process.memoryUsage();
      this.log.write("memory", {
        rss_mib: Math.round(usage.rss / 1_048_576),
        heap_used_mib: Math.round(usage.heapUsed / 1_048_576),
        heap_total_mib: Math.round(usage.heapTotal / 1_048_576),
        external_mib: Math.round(usage.external / 1_048_576),
        array_buffers_mib: Math.round(usage.arrayBuffers / 1_048_576),
        sessions: this.liveCount(),
      });
    }, 30_000).unref();
    if (this.model.enabled) {
      this.model.start();
    }
    return null;
  }

  // -------------------------------------------------------------- connections

  private accept(socket: Socket): void {
    const conn = new Conn(socket);
    this.conns.add(conn);
    socket.setNoDelay(true);
    conn.helloTimer = setTimeout(() => {
      if (conn.state === "connected") {
        this.log.write("hello_timeout", {});
        this.close(conn);
      }
    }, LIMITS.hello_timeout_ms);
    socket.on("data", (chunk: Buffer) => this.onSocketData(conn, chunk));
    socket.on("drain", () => this.queuePump(conn));
    socket.on("error", () => {});
    socket.on("close", () => this.close(conn));
  }

  private close(conn: Conn): void {
    if (conn.state === "closed") {
      return;
    }
    conn.state = "closed";
    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
    }
    for (const flight of conn.snapshots.values()) {
      clearTimeout(flight.timer);
    }
    for (const ack of conn.acks.values()) {
      clearTimeout(ack.timer);
    }
    this.conns.delete(conn);
    const touched = [...conn.subs.values()].map((sub) => sub.session);
    conn.subs.clear();
    // Rule F4: a closed connection removes its pointers at once.
    for (const session of touched) {
      this.reviewFlow(session);
    }
    if (this.controller === conn) {
      this.controller = null;
      this.log.write("controller_detached", {});
      this.maybeFinishDrain();
    }
    conn.socket.destroy();
  }

  private sendControl(conn: Conn, message: Body): void {
    if (!conn.open) {
      return;
    }
    // Rule 8.3.4: a controller that stops reading long enough to exhaust the
    // control reserve is closed. Sessions keep running.
    if (conn.socket.writableLength > LIMITS.socket_send_budget + LIMITS.control_reserve) {
      this.log.write("control_reserve_exhausted", {});
      this.close(conn);
      return;
    }
    conn.socket.write(encodeControl({ v: 1, ...message }));
  }

  private respond(conn: Conn, id: string, type: string, body: Body): void {
    this.sendControl(conn, { kind: "res", id, type, ok: true, body });
  }

  private respondError(conn: Conn, id: string, type: string, error: HostError): void {
    const err: Body = { code: error.code, message: error.message, retryable: error.retryable };
    if (error.details !== undefined) {
      err.details = error.details;
    }
    this.sendControl(conn, { kind: "res", id, type, ok: false, error: err });
  }

  private connectionError(conn: Conn, code: string, message: string): void {
    this.log.write("connection_error", { code });
    this.sendControl(conn, { kind: "evt", type: "connection.error", body: { code, message, retryable: false } });
    conn.socket.end();
    this.close(conn);
  }

  private event(conn: Conn | null, type: string, body: Body): void {
    if (conn !== null) {
      this.sendControl(conn, { kind: "evt", type, body });
    }
  }

  private onSocketData(conn: Conn, chunk: Buffer): void {
    if (!conn.open) {
      return;
    }
    let frames;
    try {
      frames = conn.decoder.push(chunk);
    } catch (error) {
      this.connectionError(conn, "E_FRAME", (error as Error).message);
      return;
    }
    for (const frame of frames) {
      if (!conn.open) {
        return;
      }
      try {
        if (frame.frameType === FRAME_BINARY) {
          this.onBinary(conn, frame.body);
        } else {
          this.onControl(conn, frame.body);
        }
      } catch (error) {
        if (error instanceof FrameError) {
          this.connectionError(conn, "E_FRAME", error.message);
          return;
        }
        this.log.write("internal_error", { message: (error as Error).message });
        this.connectionError(conn, "E_INTERNAL", "internal error");
        return;
      }
    }
  }

  private onControl(conn: Conn, raw: Buffer): void {
    const message = parseControlBody(raw);
    if (message === undefined || this.schemas.validate("envelope.schema.json#/$defs/Envelope", message) !== null) {
      this.connectionError(conn, "E_SCHEMA", "body is not a valid envelope");
      return;
    }
    if (message.kind === "res") {
      return;
    }
    const type = message.type as string;
    const body = message.body as Body;
    if (conn.state === "connected" && !(message.kind === "req" && type === "host.hello")) {
      throw new FrameError(`${type} before host.hello`);
    }
    if (message.kind === "evt") {
      if (type === "stream.ack" && conn.state === "active") {
        this.onStreamAck(conn, body);
      }
      return;
    }
    const id = message.id as string;
    if (type !== "host.hello" && conn.inflight >= LIMITS.max_requests_in_flight) {
      this.respondError(conn, id, type, new HostError("E_TOO_MANY_REQUESTS", "too many requests in flight", true));
      return;
    }
    conn.inflight += 1;
    let settled = false;
    const done = (): void => {
      if (!settled) {
        settled = true;
        conn.inflight -= 1;
      }
    };
    try {
      const ref = `requests.schema.json#/$defs/${type}`;
      if (!this.schemas.has(ref)) {
        fail("E_UNKNOWN_TYPE", `unknown request type ${type}`);
      }
      const schemaError = this.schemas.validate(ref, body);
      if (schemaError !== null) {
        fail("E_SCHEMA", schemaError);
      }
      if (conn.state === "readonly" && !READONLY_ALLOWED.has(type)) {
        fail("E_PROTOCOL_MAJOR", `${type} is not allowed on a read-only link`, { host_major: PROTOCOL.major, guidance: "drain this host" });
      }
      const result = this.dispatch(conn, type, body, id);
      if (result instanceof Promise) {
        result
          .then((response) => {
            done();
            if (response !== null) {
              this.respond(conn, id, type, response);
            }
          })
          .catch((error: unknown) => {
            done();
            this.respondError(conn, id, type, this.asHostError(error));
          });
        return;
      }
      done();
      if (result !== null) {
        this.respond(conn, id, type === "host.hello" ? "host.welcome" : type, result);
      }
    } catch (error) {
      done();
      if (error instanceof FrameError) {
        throw error;
      }
      this.respondError(conn, id, type, this.asHostError(error));
      if (error instanceof HostError && (error.code === "E_AUTH" || error.code === "E_FENCED")) {
        conn.socket.end();
        this.close(conn);
      }
    }
  }

  private asHostError(error: unknown): HostError {
    if (error instanceof HostError) {
      return error;
    }
    if (error instanceof ModelError) {
      return new HostError(error.code, error.message, error.retryable, error.details);
    }
    this.log.write("internal_error", { message: (error as Error).message });
    return new HostError("E_INTERNAL", "internal error");
  }

  private dispatch(conn: Conn, type: string, body: Body, id: string): Body | null | Promise<Body | null> {
    switch (type) {
      case "host.hello":
        return this.hello(conn, body, id);
      case "host.ping":
        return {
          host_instance_id: this.instanceId,
          uptime_ms: Math.round(performance.now() - this.startedMono),
          mono_ms: performance.now(),
          sessions: this.liveCount(),
          model_state: this.model.state,
        };
      case "host.drain":
        return this.drain(body.approval_id as string, body.grace_ms as number);
      case "session.list":
        return { host_instance_id: this.instanceId, sessions: [...this.sessions.values()].map((session) => this.summary(session)) };
      case "session.release":
        return this.release(body as Key);
      case "pty.spawn":
        return this.spawn(body);
      case "pty.resize":
        return this.resize(body);
      case "pty.terminate":
        return this.terminate(body);
      case "lease.set":
        return this.leaseSet(body);
      case "stream.subscribe":
        return this.subscribe(conn, body);
      case "stream.unsubscribe":
        return this.unsubscribe(conn, body as Key);
      case "stream.snapshot":
        return this.snapshot(conn, body);
      default:
        return fail("E_UNKNOWN_TYPE", `unknown request type ${type}`);
    }
  }

  // ---------------------------------------------------------------- handshake

  private hello(conn: Conn, body: Body, id: string): Body | null {
    if (conn.state !== "connected") {
      fail("E_INVALID_ARGUMENT", "host.hello already completed on this connection");
    }
    // Constant-time compare; a wrong length compares the token with itself so timing does not reveal it.
    const presented = Buffer.from(String(body.token), "utf8");
    const sameLength = presented.length === this.token.length;
    const equal = timingSafeEqual(sameLength ? presented : this.token, this.token) && sameLength;
    if (!equal) {
      this.log.write("auth_refused", {});
      fail("E_AUTH", "token refused");
    }
    if (conn.helloTimer !== null) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    const epoch = body.controller_epoch as number;
    const protocol = body.protocol as { major: number };
    const major = protocol.major === PROTOCOL.major;
    if (!Number.isSafeInteger(epoch) || epoch < 1) {
      fail("E_INVALID_ARGUMENT", "controller_epoch must be 1 or higher");
    }
    if (!major) {
      if (epoch < this.highestEpoch) {
        fail("E_FENCED", "controller_epoch is below the highest seen", { highest_seen: this.highestEpoch });
      }
      this.highestEpoch = Math.max(this.highestEpoch, epoch);
      conn.state = "readonly";
      this.log.write("hello_readonly", { major: protocol.major, controller_epoch: epoch });
      this.respondError(
        conn,
        id,
        "host.hello",
        new HostError("E_PROTOCOL_MAJOR", `host speaks major ${PROTOCOL.major}`, false, {
          host_major: PROTOCOL.major,
          guidance: "list sessions and request an approved drain, then start a matching host",
        }),
      );
      return null;
    }
    if (epoch < this.highestEpoch) {
      this.log.write("hello_fenced", { controller_epoch: epoch, highest_seen: this.highestEpoch });
      fail("E_FENCED", "controller_epoch is below the highest seen", { highest_seen: this.highestEpoch });
    }
    this.highestEpoch = epoch;
    const previous = this.controller;
    if (previous !== null && previous !== conn) {
      this.event(previous, "host.superseded", { by_epoch: epoch });
      previous.socket.end();
      this.close(previous);
    }
    conn.state = "active";
    conn.controller = true;
    this.controller = conn;
    this.log.write("controller_attached", { controller_epoch: epoch });
    return {
      protocol: PROTOCOL,
      host_instance_id: this.instanceId,
      host: { impl: "node-pty", version: this.version, pid: process.pid, started_at: this.startedAt, build: `node-${process.versions.node}` },
      capabilities: [],
      limits: { ...LIMITS, max_sessions: this.config.maxSessions },
      highest_controller_epoch: this.highestEpoch,
      model_state: this.model.state,
    };
  }

  // ----------------------------------------------------------- session table

  private lookup(key: Key): Session {
    const entry = this.ids.get(key.session_id);
    if (entry === undefined) {
      fail("E_SESSION_UNKNOWN", "no such session_id");
    }
    const row = entry.rows.get(key.runtime_epoch);
    if (row === undefined) {
      fail("E_STALE_EPOCH", "runtime_epoch does not match a row", { highest_epoch: entry.highest });
    }
    return row;
  }

  private liveCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.live) {
        count += 1;
      }
    }
    return count;
  }

  private summary(session: Session): Body {
    const ring = session.ring;
    return {
      ...session.key,
      cols: session.dims.cols,
      rows: session.dims.rows,
      state: session.state,
      pid: session.pid,
      started_at: session.startedAt,
      lease_gen: session.leaseGen,
      last_input_seq: session.lastInputSeq,
      head_seq: ring?.head ?? session.exit?.final_seq ?? 0,
      oldest_seq: ring?.oldest ?? (session.exit?.final_seq ?? 0) + 1,
      model_applied_seq: session.model.open ? session.model.applied : null,
      fidelity: session.fidelity,
      reads_paused: session.readsPaused,
      exit: session.exit,
    };
  }

  private publishState(session: Session): void {
    this.event(this.controller, "session.state", this.summary(session));
  }

  private release(key: Key): Body {
    const session = this.lookup(key);
    if (session.live) {
      fail("E_SESSION_RUNNING", `session is ${session.state}`);
    }
    this.removeRow(session, "release");
    return {};
  }

  private removeRow(session: Session, why: string): void {
    this.sessions.delete(session.keyStr);
    const entry = this.ids.get(session.sessionId);
    entry?.rows.delete(session.epoch);
    if (why === "evicted" && entry !== undefined && entry.rows.size === 0) {
      // Eviction forgets the session entirely (M2 section 6).
      this.ids.delete(session.sessionId);
    }
    this.dropStream(session);
    this.log.write("session_removed", { session_id: session.sessionId, runtime_epoch: session.epoch, why });
  }

  private enforceRetention(): void {
    const ended = [...this.sessions.values()].filter((session) => !session.live).sort((a, b) => a.endedAt - b.endedAt);
    // Fewer records while many sessions live, so session.list stays inside one frame (KAI-178).
    const keep = retainedExits(this.liveCount(), this.config.maxRows);
    while (ended.length > keep) {
      this.removeRow(ended.shift() as Session, "evicted");
    }
    // Streams are trimmed after the pumps already queued this turn, so a burst of exits
    // (many sessions resolving from one process-table snapshot) reaches subscribers first.
    if (!this.streamTrimQueued) {
      this.streamTrimQueued = true;
      setImmediate(() => {
        this.streamTrimQueued = false;
        this.trimStreams();
      });
    }
  }

  /** Only the newest max_retained_streams exited sessions keep a ring (M2 section 6). */
  private trimStreams(): void {
    const withStream = [...this.sessions.values()].filter((session) => !session.live && session.ring !== null).sort((a, b) => a.endedAt - b.endedAt);
    for (const session of withStream.slice(0, Math.max(0, withStream.length - LIMITS.max_retained_streams))) {
      this.dropStream(session);
    }
  }

  /** Frees an exited session's ring and ends its subscriptions. */
  private dropStream(session: Session): void {
    const ring = session.ring;
    for (const conn of this.conns) {
      const sub = conn.subs.get(session.keyStr);
      if (sub === undefined) {
        continue;
      }
      conn.subs.delete(session.keyStr);
      // Rule O4: a subscription that has not reached stream.exit ends with an explicit
      // overrun, never silently.
      if (ring !== null && sub.next <= ring.head) {
        this.event(conn, "stream.overrun", { ...session.key, lost_from_seq: sub.next, lost_through_seq: ring.head, head_seq: ring.head });
      }
    }
    ring?.clear();
    session.ring = null;
    this.closeModel(session);
  }

  // -------------------------------------------------------------------- spawn

  private spawn(body: Body): Body | Promise<Body> {
    const key = { session_id: body.session_id as string, runtime_epoch: body.runtime_epoch as number };
    const dims = { cols: body.cols as number, rows: body.rows as number };
    const argv = body.argv as string[];
    const cwd = body.cwd as string;
    const env = body.env as Record<string, string>;
    const leaseGen = body.lease_gen as number;
    const modelSpec = this.config.model === "process" ? ((body.model ?? null) as ModelSpec | null) : null;
    checkEpoch(key.runtime_epoch);
    checkDims(dims);
    checkU32(leaseGen, "lease_gen");
    if (argv.length === 0) {
      fail("E_INVALID_ARGUMENT", "argv is empty");
    }
    for (const value of [...argv, cwd, ...Object.keys(env), ...Object.values(env)]) {
      if (!value.isWellFormed() || value.includes("\u0000")) {
        fail("E_INVALID_ARGUMENT", "argv, cwd, and env must be valid UTF-8 without NUL");
      }
    }
    if (argv[0] === "") {
      fail("E_INVALID_ARGUMENT", "argv[0] is empty");
    }
    if (!isAbsolute(cwd)) {
      fail("E_INVALID_ARGUMENT", "cwd must be absolute");
    }
    if (typeof env.TERM !== "string" || env.PWD !== cwd) {
      fail("E_INVALID_ARGUMENT", "env must include TERM and a PWD equal to cwd");
    }
    for (const name of Object.keys(env)) {
      if (name === "" || name.includes("=")) {
        fail("E_INVALID_ARGUMENT", "env names must be non-empty and contain no '='");
      }
    }
    const hash = createHash("sha256")
      .update(JSON.stringify([key, dims, argv, cwd, Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)), leaseGen, modelSpec]))
      .digest("hex");
    const entry = this.ids.get(key.session_id);
    if (entry !== undefined && key.runtime_epoch < entry.highest) {
      fail("E_STALE_EPOCH", "runtime_epoch is below the highest recorded", { highest_epoch: entry.highest });
    }
    const existing = entry?.rows.get(key.runtime_epoch);
    if (existing !== undefined && existing.state !== "failed") {
      if (existing.hash !== hash) {
        fail("E_SPAWN_CONFLICT", "same key with different parameters");
      }
      if (existing.state === "spawning") {
        return new Promise((resolve) => {
          const list = this.spawnWaiters.get(existing.keyStr) ?? [];
          list.push((session) => resolve(this.spawnResult(session, false)));
          this.spawnWaiters.set(existing.keyStr, list);
        });
      }
      return this.spawnResult(existing, false);
    }
    if (entry !== undefined) {
      for (const row of entry.rows.values()) {
        if (row.live) {
          fail("E_SPAWN_CONFLICT", `runtime ${row.epoch} of this session is still ${row.state}`);
        }
      }
    }
    if (this.draining !== null) {
      fail("E_DRAINING", "host is draining");
    }
    if (this.liveCount() >= this.config.maxSessions) {
      fail("E_LIMIT_SESSIONS", `at max_sessions ${this.config.maxSessions}`);
    }
    if (existing !== undefined) {
      this.removeRow(existing, "retry_after_failed");
    }
    if (this.model.state === "failed") {
      this.model.reset("pty.spawn while failed");
    }
    const wanted = modelSpec !== null && this.model.enabled;
    const session = new Session(key.session_id, key.runtime_epoch, dims, leaseGen, hash, LIMITS.ring_bytes, {
      wanted,
      spec: modelSpec,
      open: false,
      applied: 0,
      sent: 0,
      replayThrough: 0,
    });
    session.fidelity = wanted && this.model.state !== "failed" ? "declared" : "none";
    const ids = entry ?? { highest: 0, rows: new Map<number, Session>() };
    ids.highest = Math.max(ids.highest, key.runtime_epoch);
    ids.rows.set(key.runtime_epoch, session);
    this.ids.set(key.session_id, ids);
    this.sessions.set(session.keyStr, session);
    this.enforceRetention(); // One more live row may leave room for one exit record fewer.
    this.log.write("spawn", { session_id: key.session_id, runtime_epoch: key.runtime_epoch, cols: dims.cols, rows: dims.rows, argc: argv.length });

    const failSpawn = (osError: string): never => {
      session.state = "failed";
      session.endedAt = Date.now();
      session.ring = null;
      this.log.write("spawn_failed", { session_id: key.session_id, runtime_epoch: key.runtime_epoch, os_error: osError });
      this.publishState(session);
      this.settleSpawn(session);
      this.enforceRetention();
      fail("E_SPAWN_FAILED", "spawn refused", { os_error: osError });
    };
    // Rule 5: cwd must be a directory, and argv[0] must resolve through env.PATH.
    try {
      if (!statSync(cwd).isDirectory()) {
        failSpawn("ENOTDIR");
      }
    } catch (error) {
      if (error instanceof HostError) {
        throw error;
      }
      failSpawn((error as NodeJS.ErrnoException).code ?? "ENOENT");
    }
    const resolved = resolveExecutable(argv[0] as string, cwd, env.PATH);
    if (typeof resolved !== "string") {
      failSpawn(resolved.error);
    }
    try {
      session.start(
        argv[0] as string,
        argv.slice(1),
        cwd,
        env,
        (data) => this.onPtyData(session, data),
        (exitCode, signal) => this.onPtyExit(session, exitCode, signal),
      );
    } catch (error) {
      failSpawn((error as NodeJS.ErrnoException).code ?? (error as Error).message.slice(0, 80));
    }
    session.state = "running";
    session.tty = ttyOf(session.pid as number);
    if (wanted && this.model.state === "ready") {
      this.openModel(session, false);
    }
    this.publishState(session);
    this.settleSpawn(session);
    return this.spawnResult(session, true);
  }

  private settleSpawn(session: Session): void {
    const waiters = this.spawnWaiters.get(session.keyStr) ?? [];
    this.spawnWaiters.delete(session.keyStr);
    for (const waiter of waiters) {
      waiter(session);
    }
  }

  private spawnResult(session: Session, created: boolean): Body {
    return { created, state: session.state, pid: session.pid, started_at: session.startedAt };
  }

  // -------------------------------------------------------------- PTY output

  /**
   * macOS PTY reads arrive 1 KiB at a time. Reads are coalesced into one output event per
   * event-loop turn, up to max_output_chunk, so the ring holds a few large events instead
   * of thousands of small ones (M2-C4 memory). Order is kept: every resize and exit
   * flushes pending bytes first, and a flush happens before the turn ends.
   */
  private onPtyData(session: Session, data: Buffer): void {
    session.bytesRead += data.length;
    if (session.ring === null) {
      return;
    }
    session.pending.push(data);
    session.pendingBytes += data.length;
    if (session.pendingBytes >= LIMITS.max_output_chunk) {
      this.flushPending(session);
    } else if (!session.flushQueued) {
      session.flushQueued = true;
      setImmediate(() => {
        session.flushQueued = false;
        this.flushPending(session);
      });
    }
  }

  private flushPending(session: Session): void {
    if (session.pendingBytes === 0 || session.ring === null) {
      return;
    }
    const data = session.pending.length === 1 ? (session.pending[0] as Buffer) : Buffer.concat(session.pending, session.pendingBytes);
    session.pending = [];
    session.pendingBytes = 0;
    for (let offset = 0; offset < data.length; offset += LIMITS.max_output_chunk) {
      this.append(session, { kind: "output", payload: data.subarray(offset, offset + LIMITS.max_output_chunk) });
    }
  }

  /** Lowest pausing pointer: events after it must not be evicted (rule F1). */
  private pausingPointer(session: Session): { seq: number; reason: "model" | "subscriber" } | null {
    let best: { seq: number; reason: "model" | "subscriber" } | null = null;
    if (this.modelPointerActive(session)) {
      best = { seq: session.model.applied, reason: "model" };
    }
    for (const conn of this.conns) {
      const sub = conn.subs.get(session.keyStr);
      if (sub !== undefined && sub.mode === "lossless" && (best === null || sub.acked < best.seq)) {
        best = { seq: sub.acked, reason: "subscriber" };
      }
    }
    return best;
  }

  private modelPointerActive(session: Session): boolean {
    return session.model.wanted && this.model.holdsPointer && (session.model.open || this.model.state === "starting");
  }

  private append(session: Session, event: { kind: "output"; payload: Buffer } | { kind: "resize"; dims: Dims } | { kind: "exit"; exit: ExitRecord }): number {
    const ring = session.ring;
    if (ring === null) {
      return 0;
    }
    const pointer = this.pausingPointer(session);
    const { seq } = ring.append(event, pointer === null ? Number.MAX_SAFE_INTEGER : pointer.seq);
    for (const conn of this.conns) {
      const sub = conn.subs.get(session.keyStr);
      if (sub !== undefined) {
        if (sub.mode === "lossy" && sub.next < ring.oldest) {
          this.overrun(sub);
        } else {
          this.queuePump(conn);
        }
      }
    }
    this.queueModelPump();
    this.reviewFlow(session);
    return seq;
  }

  /** Rule F2: pause reads at ring_high, resume at ring_low. Only this session pauses. */
  private reviewFlow(session: Session): void {
    const ring = session.ring;
    const pointer = ring === null ? null : this.pausingPointer(session);
    const unapplied = ring === null || pointer === null ? 0 : ring.distance(pointer.seq);
    if (!session.readsPaused && pointer !== null && unapplied >= LIMITS.ring_high && session.state !== "exited") {
      session.readsPaused = true;
      session.pauseReason = pointer.reason;
      session.pauseReads();
      this.flowEvent(session, unapplied);
    } else if (session.readsPaused && (pointer === null || unapplied <= LIMITS.ring_low)) {
      session.readsPaused = false;
      session.pauseReason = "none";
      session.resumeReads();
      this.flowEvent(session, unapplied);
    }
  }

  private flowEvent(session: Session, unapplied: number): void {
    this.log.write("flow", { session_id: session.sessionId, paused: session.readsPaused, reason: session.pauseReason, unapplied });
    this.event(this.controller, "flow.state", {
      ...session.key,
      reads_paused: session.readsPaused,
      reason: session.pauseReason,
      unapplied_bytes: unapplied,
    });
  }

  // ----------------------------------------------------------------- streams

  private subscribe(conn: Conn, body: Body): Body {
    const session = this.lookup(body as Key);
    if (session.state === "failed" || session.ring === null) {
      fail("E_SEQ_EXPIRED", "this session keeps no stream", { oldest_seq: 0, head_seq: session.exit?.final_seq ?? 0 });
    }
    const ring = session.ring;
    const from = body.from_seq as number | "latest" | "oldest";
    let first: number;
    if (from === "latest") {
      first = ring.head + 1;
    } else if (from === "oldest") {
      first = ring.oldest;
    } else {
      if (!Number.isSafeInteger(from) || from < 1) {
        fail("E_INVALID_ARGUMENT", "from_seq must be 1 or higher");
      }
      if (from < ring.oldest) {
        fail("E_SEQ_EXPIRED", "from_seq has left the ring", { oldest_seq: ring.oldest, head_seq: ring.head });
      }
      if (from > ring.head + 1) {
        fail("E_INVALID_ARGUMENT", "from_seq is beyond head_seq + 1");
      }
      first = from;
    }
    const sub: Subscription = {
      conn,
      session,
      mode: body.mode as "lossy" | "lossless",
      priority: body.priority as "focused" | "normal",
      next: first,
      acked: first - 1,
    };
    conn.subs.set(session.keyStr, sub);
    this.reviewFlow(session);
    const dims = this.dimsAt(session, first);
    queueMicrotask(() => this.queuePump(conn));
    return { first_seq: first, head_seq: ring.head, oldest_seq: ring.oldest, dims, state: session.state };
  }

  /** Dimensions in force just before `seq`. */
  private dimsAt(session: Session, seq: number): Dims {
    const ring = session.ring;
    if (ring === null) {
      return session.dims;
    }
    let dims = ring.dimsAtOldest;
    for (let at = ring.oldest; at < seq && at <= ring.head; at += 1) {
      const event = ring.get(at);
      if (event?.kind === "resize") {
        dims = event.dims;
      }
    }
    return dims;
  }

  private unsubscribe(conn: Conn, key: Key): Body {
    const session = this.lookup(key);
    conn.subs.delete(session.keyStr);
    this.reviewFlow(session);
    return {};
  }

  private onStreamAck(conn: Conn, body: Body): void {
    if (this.schemas.validate("events.schema.json#/$defs/stream.ack", body) !== null) {
      return;
    }
    const sub = conn.subs.get(`${body.session_id as string}/${body.runtime_epoch as number}`);
    if (sub === undefined) {
      return;
    }
    const through = Math.min(body.through_seq as number, sub.next - 1);
    if (through > sub.acked) {
      sub.acked = through;
      if (sub.mode === "lossless") {
        this.reviewFlow(sub.session);
      }
    }
  }

  private overrun(sub: Subscription): void {
    const ring = sub.session.ring;
    sub.conn.subs.delete(sub.session.keyStr);
    this.event(sub.conn, "stream.overrun", {
      ...sub.session.key,
      lost_from_seq: sub.next,
      lost_through_seq: (ring?.oldest ?? sub.next + 1) - 1,
      head_seq: ring?.head ?? 0,
    });
  }

  private queuePump(conn: Conn): void {
    if (!conn.pumpQueued && conn.open) {
      conn.pumpQueued = true;
      setImmediate(() => {
        conn.pumpQueued = false;
        this.pump(conn);
      });
    }
  }

  private pick(conn: Conn): Subscription | null {
    const ready = (sub: Subscription): boolean => sub.session.ring !== null && sub.next <= sub.session.ring.head;
    const all = [...conn.subs.values()];
    const classes: ("focused" | "normal")[] = conn.preferFocused ? ["focused", "normal"] : ["normal", "focused"];
    for (const priority of classes) {
      const members = all.filter((sub) => sub.priority === priority);
      for (let step = 0; step < members.length; step += 1) {
        const index = (conn.rr[priority] + step) % members.length;
        const sub = members[index] as Subscription;
        if (ready(sub)) {
          conn.rr[priority] = index + 1;
          conn.preferFocused = priority !== "focused";
          return sub;
        }
      }
    }
    return null;
  }

  /** Section 8.3: focused and normal subscriptions take turns, one event each, within socket_send_budget. */
  private pump(conn: Conn): void {
    if (!conn.open) {
      return;
    }
    conn.socket.cork();
    try {
      while (conn.socket.writableLength < LIMITS.socket_send_budget) {
        const sub = this.pick(conn);
        if (sub === null) {
          break;
        }
        const ring = sub.session.ring as NonNullable<Session["ring"]>;
        if (sub.next < ring.oldest) {
          this.overrun(sub);
          continue;
        }
        const event = ring.get(sub.next) as RingEvent;
        this.writeStreamEvent(conn, sub.session, event);
        sub.next += 1;
      }
    } finally {
      conn.socket.uncork();
    }
  }

  private writeStreamEvent(conn: Conn, session: Session, event: RingEvent): void {
    if (event.kind === "output") {
      const frame: Omit<BinaryFrame, "payload"> = {
        binType: BIN.output,
        flags: 0,
        sessionId: session.sessionId,
        runtimeEpoch: session.epoch,
        position: event.seq,
        leaseGen: 0,
      };
      conn.socket.write(encodeBinaryParts(frame, event.payload.length));
      conn.socket.write(event.payload);
    } else if (event.kind === "resize") {
      conn.socket.write(encodeControl({ v: 1, kind: "evt", type: "stream.resize", body: { ...session.key, ...event.dims, seq: event.seq } }));
    } else {
      conn.socket.write(encodeControl({ v: 1, kind: "evt", type: "stream.exit", body: { ...session.key, seq: event.seq, exit: event.exit } }));
    }
  }

  // ------------------------------------------------------------------- input

  private onBinary(conn: Conn, body: Buffer): void {
    if (conn.state === "connected") {
      throw new FrameError("binary frame before host.hello");
    }
    const frame = parseBinary(body);
    checkBinaryRules(frame, [BIN.input]);
    const key = { session_id: frame.sessionId, runtime_epoch: frame.runtimeEpoch };
    if (conn.state !== "active") {
      this.inputAck(conn, key, 0, "E_PROTOCOL_MAJOR");
      return;
    }
    let session: Session;
    try {
      session = this.lookup(key);
    } catch (error) {
      this.inputAck(conn, key, 0, (error as HostError).code);
      return;
    }
    const reject = (code: string): void => this.inputAck(conn, key, session.lastInputSeq, code);
    if (session.state !== "running") {
      reject("E_SESSION_EXITED");
      return;
    }
    if (frame.position <= session.lastInputSeq) {
      this.inputAck(conn, key, session.lastInputSeq, null);
      return;
    }
    if (frame.leaseGen !== session.leaseGen) {
      reject("E_LEASE_FENCED");
      return;
    }
    if (frame.position !== session.lastInputSeq + 1) {
      reject("E_INPUT_GAP");
      return;
    }
    if (session.heldInputBytes() + frame.payload.length > LIMITS.input_window) {
      reject("E_INPUT_WINDOW");
      return;
    }
    session.lastInputSeq = frame.position;
    session.write(Buffer.from(frame.payload));
    this.inputAck(conn, key, session.lastInputSeq, null);
  }

  /** pty.input_ack, batched at most every 10 ms; an error is sent at once with the batch before it. */
  private inputAck(conn: Conn, key: Key, through: number, error: string | null): void {
    const keyStr = `${key.session_id}/${key.runtime_epoch}`;
    const pending = conn.acks.get(keyStr);
    if (error === null) {
      if (pending !== undefined) {
        pending.through = through;
        return;
      }
      const timer = setTimeout(() => {
        const batch = conn.acks.get(keyStr);
        conn.acks.delete(keyStr);
        if (batch !== undefined) {
          this.event(conn, "pty.input_ack", { ...batch.key, through_input_seq: batch.through });
        }
      }, 10);
      conn.acks.set(keyStr, { key, through, timer });
      return;
    }
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      conn.acks.delete(keyStr);
    }
    this.log.write("input_refused", { session_id: key.session_id, code: error });
    this.event(conn, "pty.input_ack", { ...key, through_input_seq: through, error });
  }

  // ------------------------------------------------------- resize and lease

  private resize(body: Body): Body {
    const session = this.lookup(body as Key);
    const dims = { cols: body.cols as number, rows: body.rows as number };
    if (session.state !== "running") {
      fail("E_SESSION_EXITED", `session is ${session.state}`);
    }
    if (body.lease_gen !== session.leaseGen) {
      fail("E_LEASE_FENCED", "lease_gen is stale", { lease_gen: session.leaseGen });
    }
    checkDims(dims);
    // Rule O2: apply and append in one step, so later reads follow the resize.
    this.flushPending(session);
    session.resize(dims);
    const seq = this.append(session, { kind: "resize", dims });
    if (session.model.open) {
      this.queueModelPump();
    }
    return { seq };
  }

  private leaseSet(body: Body): Body {
    const session = this.lookup(body as Key);
    const leaseGen = body.lease_gen as number;
    if (session.state !== "running") {
      fail("E_SESSION_EXITED", `session is ${session.state}`);
    }
    checkU32(leaseGen, "lease_gen");
    if (leaseGen < session.leaseGen) {
      fail("E_LEASE_FENCED", "lease_gen is below the current generation", { lease_gen: session.leaseGen });
    }
    session.leaseGen = leaseGen;
    return { lease_gen: leaseGen };
  }

  // ------------------------------------------------------------- termination

  private terminate(body: Body): Body {
    const session = this.lookup(body as Key);
    const graceMs = (body.grace_ms as number | undefined) ?? 1_000;
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 30_000) {
      fail("E_INVALID_ARGUMENT", "grace_ms must be 0 to 30,000");
    }
    if (session.state === "exited" || session.state === "failed") {
      fail("E_SESSION_EXITED", `session is ${session.state}`);
    }
    if (session.state === "running") {
      this.beginTerminate(session, graceMs, this.draining !== null ? "host_drain" : "terminated");
    }
    return { state: "terminating" };
  }

  private beginTerminate(session: Session, graceMs: number, reason: "terminated" | "host_drain"): void {
    if (session.terminate !== null || !session.live) {
      return;
    }
    session.terminate = { graceMs, reason, askedAt: performance.now(), forced: false };
    if (session.state === "running") {
      session.state = "terminating";
      this.publishState(session);
    }
    this.log.write("terminate", { session_id: session.sessionId, runtime_epoch: session.epoch, grace_ms: graceMs, reason });
    const pid = session.pid as number;
    // Step 1: SIGHUP then SIGTERM to the process group.
    signalGroup(pid, "SIGHUP");
    signalGroup(pid, "SIGTERM");
    if (process.platform === "win32") {
      signalAll([pid], "SIGTERM");
    }
    void this.watchTerminate(session);
  }

  private async watchTerminate(session: Session): Promise<void> {
    // Hold the master for the watcher's whole life, so its tty walks can never
    // match a session that later gets the same device.
    const release = session.shareMaster();
    try {
      await this.runTerminate(session);
    } finally {
      release();
    }
  }

  private async runTerminate(session: Session): Promise<void> {
    const state = session.terminate as NonNullable<Session["terminate"]>;
    const pid = session.pid as number;
    const tty = await session.tty;
    const graceEnd = state.askedAt + state.graceMs;
    // Step 2: wait up to grace_ms, reading output throughout.
    while (performance.now() < graceEnd) {
      if (session.state === "exited") {
        return;
      }
      if (session.state === "exiting" && (await this.tree(session, pid, tty)).length === 0) {
        return;
      }
      await delay(Math.min(TREE_POLL_MS, Math.max(1, graceEnd - performance.now())));
    }
    // Step 3: SIGKILL every process in the session.
    state.forced = true;
    const deadline = graceEnd + FORCE_DEADLINE_MS;
    while (session.state !== "exited" && performance.now() < deadline) {
      const members = await this.tree(session, pid, tty);
      if (session.exit !== null) {
        // The exit order finished during the walk (it sets `exit`, then `exited`); nothing is left to kill.
        break;
      }
      signalGroup(pid, "SIGKILL");
      signalAll(members, "SIGKILL");
      if (members.length === 0 && session.state === "exiting") {
        break;
      }
      await delay(TREE_POLL_MS);
    }
    this.log.write("terminate_forced", { session_id: session.sessionId, runtime_epoch: session.epoch });
  }

  private async tree(session: Session, pid: number, tty: string | null): Promise<number[]> {
    try {
      const table = await processTable();
      // The tty match is sound only while the device is still this session's (Session.deviceHeld).
      return sessionTree(table, pid, session.deviceHeld() ? tty : null, process.pid);
    } catch {
      this.log.write("tree_walk_failed", { session_id: session.sessionId });
      return [];
    }
  }

  private onPtyExit(session: Session, exitCode: number, signal: number | undefined): void {
    session.state = "exiting";
    this.publishState(session);
    void this.finishExit(session, exitCode, signal);
  }

  /** Exit order (M2 section 7.6): walk the tree, append stream.exit last, then close. */
  private async finishExit(session: Session, exitCode: number, signal: number | undefined): Promise<void> {
    const pid = session.pid as number;
    const tty = await session.tty;
    let survivors = await this.tree(session, pid, tty);
    const term = session.terminate;
    if (term !== null && survivors.length > 0) {
      const deadline = term.askedAt + term.graceMs + FORCE_DEADLINE_MS;
      while (survivors.length > 0 && performance.now() < deadline) {
        await delay(TREE_POLL_MS);
        survivors = await this.tree(session, pid, tty);
      }
    }
    const signalText = signalName(signal);
    const reason: ExitRecord["reason"] = term !== null ? term.reason : signalText !== null ? "killed" : "exited";
    const ring = session.ring;
    const exit: ExitRecord = {
      reason,
      exit_code: signalText !== null ? null : exitCode,
      signal: signalText,
      // M2 section 7.6 rule 4: EOF counts only if reads were never paused; this host cannot verify the queue.
      output_complete: session.sawEof && !session.everPaused ? true : null,
      tree_clean: survivors.length === 0,
      survivors,
      final_seq: (ring?.head ?? 0) + 1,
    };
    if (session.readsPaused) {
      session.readsPaused = false;
      session.pauseReason = "none";
    }
    this.flushPending(session);
    exit.final_seq = (session.ring?.head ?? 0) + 1;
    this.append(session, { kind: "exit", exit });
    session.exit = exit;
    session.state = "exited";
    session.endedAt = Date.now();
    this.log.write("exit", {
      session_id: session.sessionId,
      runtime_epoch: session.epoch,
      reason,
      exit_code: exit.exit_code,
      signal: exit.signal,
      output_complete: exit.output_complete,
      tree_clean: exit.tree_clean,
      survivors: survivors.length,
      // Lets a reader tell bytes the host never read from bytes it lost after reading (M2-C22).
      bytes_read: session.bytesRead,
      saw_eof: session.sawEof,
      ever_paused: session.everPaused,
    });
    session.releaseMaster();
    this.publishState(session);
    this.enforceRetention();
    if (this.draining !== null) {
      this.event(this.controller, "host.draining", { remaining: this.liveCount() });
      this.maybeFinishDrain();
    }
    if (this.liveCount() === 0 && this.model.state === "failed") {
      this.model.reset("last session ended");
    }
  }

  // ------------------------------------------------------------------- drain

  drain(approvalId: string, graceMs: number): Body {
    if (this.draining !== null) {
      return this.draining.response;
    }
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || graceMs > 30_000) {
      fail("E_INVALID_ARGUMENT", "grace_ms must be 0 to 30,000");
    }
    const live = [...this.sessions.values()].filter((session) => session.live);
    this.draining = { response: { sessions: live.length }, graceMs };
    this.log.write("drain", { approval_id: approvalId, grace_ms: graceMs, sessions: live.length });
    for (const session of live) {
      this.beginTerminate(session, graceMs, "host_drain");
    }
    setImmediate(() => this.maybeFinishDrain());
    return this.draining.response;
  }

  private maybeFinishDrain(): void {
    if (this.draining === null || this.stopped || this.liveCount() > 0) {
      return;
    }
    const controller = this.controller;
    if (controller !== null && controller.socket.writableLength > 0) {
      controller.socket.once("drain", () => this.maybeFinishDrain());
      return;
    }
    // A stream subscriber may still be catching up on stream.exit events.
    if (controller !== null && [...controller.subs.values()].some((sub) => sub.session.ring !== null && sub.next <= sub.session.ring.head)) {
      setTimeout(() => this.maybeFinishDrain(), 10);
      return;
    }
    this.stopped = true;
    void this.model.stop(1_000).then(() => {
      this.log.write("stopped", { code: 0 });
      for (const conn of [...this.conns]) {
        conn.socket.end();
      }
      this.server?.close();
      if (process.platform !== "win32") {
        void import("node:fs").then(({ rmSync }) => {
          rmSync(this.config.endpoint, { force: true });
          this.onExitProcess(0);
        });
      } else {
        this.onExitProcess(0);
      }
    });
  }

  osStop(signal: string): void {
    this.log.write("os_stop", { signal, approval_id: "os_stop" });
    this.drain("os_stop", 1_000);
  }

  // ------------------------------------------------------------------- model

  private onModelState(state: ModelState, restarts: number): void {
    this.event(this.controller, "model.state", { state, restarts });
    for (const session of this.sessions.values()) {
      if (session.live && session.model.wanted && state === "failed" && session.fidelity !== "none") {
        session.fidelity = "none";
        session.model.open = false;
        this.publishState(session);
      }
    }
  }

  /** Crash recovery steps 3 to 5, or the first open of sessions queued while starting. */
  private onModelReady(afterCrash: boolean): void {
    for (const session of this.sessions.values()) {
      if (session.model.wanted && session.ring !== null && !session.model.open && (session.live || afterCrash)) {
        this.openModel(session, afterCrash);
      }
    }
    this.queueModelPump();
  }

  private openModel(session: Session, afterCrash: boolean): void {
    const ring = session.ring;
    const spec = session.model.spec;
    if (ring === null || spec === null) {
      return;
    }
    const first = ring.oldest;
    const gap = first > 1 || session.fidelity === "gap";
    const fidelity = gap ? "gap" : "declared";
    const dims = ring.dimsAtOldest;
    session.model.open = true;
    session.model.applied = first - 1;
    session.model.sent = first - 1;
    session.model.replayThrough = afterCrash ? ring.head : 0;
    const before = session.fidelity;
    session.fidelity = fidelity;
    this.model
      .request("model.open", { ...session.key, ...dims, first_seq: first, fidelity, scrollback_lines: spec.scrollback_lines, palette: spec.palette }, 5_000)
      .catch(() => {
        session.model.open = false;
        session.fidelity = "none";
        this.publishState(session);
        this.reviewFlow(session);
      });
    if (gap && afterCrash) {
      this.event(this.controller, "model.reset", { ...session.key, lost_through_seq: first - 1, fidelity: "gap" });
    }
    if (before !== session.fidelity) {
      this.publishState(session);
    }
  }

  private closeModel(session: Session): void {
    if (session.model.open) {
      session.model.open = false;
      this.model.request("model.close", session.key, 5_000).catch(() => {});
    }
  }

  private onModelOutage(): void {
    // Rule F6: release the model pointer, so PTY reads continue.
    for (const session of this.sessions.values()) {
      session.model.open = false;
      this.reviewFlow(session);
    }
  }

  private onModelApplied(keyStr: string, through: number): void {
    const session = this.sessions.get(keyStr);
    if (session === undefined || !session.model.open) {
      return;
    }
    session.model.applied = Math.max(session.model.applied, Math.min(through, session.model.sent));
    // stream.exit has no model message, so it counts as applied with the event before it.
    if (session.model.applied === session.model.sent - 1 && session.ring?.get(session.model.sent)?.kind === "exit") {
      session.model.applied = session.model.sent;
    }
    this.reviewFlow(session);
  }

  private onModelStatus(keyStr: string, fidelity: "declared" | "gap"): void {
    const session = this.sessions.get(keyStr);
    if (session === undefined || !session.model.open || session.fidelity === fidelity || session.fidelity === "gap") {
      return;
    }
    session.fidelity = fidelity;
    this.publishState(session);
  }

  private onModelReply(keyStr: string, afterSeq: number, payload: Buffer): void {
    const session = this.sessions.get(keyStr);
    if (session === undefined || session.state !== "running" || afterSeq <= session.model.replayThrough) {
      return;
    }
    session.write(Buffer.from(payload));
  }

  private onModelChunk(keyStr: string, index: number, payload: Buffer): void {
    const conn = this.controller;
    const flight = conn?.snapshots.get(keyStr);
    const session = this.sessions.get(keyStr);
    if (conn === null || conn === undefined || flight === undefined || session === undefined || index !== flight.index) {
      return;
    }
    const frame: Omit<BinaryFrame, "payload"> = {
      binType: BIN.snapshot_chunk,
      flags: 0,
      sessionId: session.sessionId,
      runtimeEpoch: session.epoch,
      position: index,
      leaseGen: 0,
    };
    conn.socket.write(encodeBinaryParts(frame, payload.length));
    conn.socket.write(payload);
    flight.index += 1;
    flight.remaining -= payload.length;
    if (flight.remaining <= 0) {
      clearTimeout(flight.timer);
      conn.snapshots.delete(keyStr);
    }
  }

  private queueModelPump(): void {
    if (!this.modelPumpQueued && this.model.state === "ready") {
      this.modelPumpQueued = true;
      setImmediate(() => {
        this.modelPumpQueued = false;
        this.pumpModel();
      });
    }
  }

  /** Feeds every ring event in order (section 9, feed rules). */
  private pumpModel(): void {
    let progress = true;
    while (progress && this.model.writable) {
      progress = false;
      for (const session of this.sessions.values()) {
        const ring = session.ring;
        if (!session.model.open || ring === null || session.model.sent >= ring.head || !this.model.writable) {
          continue;
        }
        const seq = session.model.sent + 1;
        const event = ring.get(seq);
        session.model.sent = seq;
        progress = true;
        if (event === undefined) {
          continue;
        }
        if (event.kind === "output") {
          const flags = seq <= session.model.replayThrough ? BIN_FLAG_REPLAY : 0;
          this.model.writeFrame(
            encodeBinaryParts(
              { binType: BIN.model_feed, flags, sessionId: session.sessionId, runtimeEpoch: session.epoch, position: seq, leaseGen: 0 },
              event.payload.length,
            ),
            event.payload,
          );
        } else if (event.kind === "resize") {
          this.model.event("model.resize", { ...session.key, ...event.dims, seq });
        } else {
          // stream.exit has no model message; it counts as applied once sent.
          if (session.model.applied === seq - 1) {
            session.model.applied = seq;
          }
        }
      }
    }
  }

  private snapshot(conn: Conn, body: Body): Promise<Body | null> | Body {
    const session = this.lookup(body as Key);
    const maxBytes = body.max_bytes as number;
    const waitMs = body.wait_ms as number;
    if (maxBytes < 1 || maxBytes > 8_388_608 || waitMs < 0 || waitMs > 500) {
      fail("E_INVALID_ARGUMENT", "max_bytes must be 1 to 8,388,608 and wait_ms 0 to 500");
    }
    if (session.state === "failed") {
      fail("E_SEQ_EXPIRED", "a failed session keeps no stream", { oldest_seq: 0, head_seq: 0 });
    }
    if (!session.model.open || !this.model.enabled) {
      throw new HostError("E_MODEL_UNAVAILABLE", `no model for this session (model ${this.model.state})`, this.model.state === "restarting");
    }
    if (conn.snapshots.has(session.keyStr)) {
      fail("E_TOO_MANY_REQUESTS", "a snapshot is already in flight for this session");
    }
    const flight: SnapshotFlight = { remaining: 0, index: 0, timer: setTimeout(() => conn.snapshots.delete(session.keyStr), waitMs + 10_000) };
    conn.snapshots.set(session.keyStr, flight);
    return this.model
      .request("model.snapshot", { ...session.key, max_bytes: maxBytes, wait_ms: waitMs }, waitMs + 5_000)
      .then((response) => {
        const meta = response.snapshot as { bytes: number };
        flight.remaining = meta.bytes;
        if (meta.bytes <= 0) {
          clearTimeout(flight.timer);
          conn.snapshots.delete(session.keyStr);
        }
        return { snapshot: response.snapshot } as Body;
      })
      .catch((error: unknown) => {
        clearTimeout(flight.timer);
        conn.snapshots.delete(session.keyStr);
        throw error;
      });
  }
}

function checkEpoch(epoch: number): void {
  checkU32(epoch, "runtime_epoch");
}

function checkU32(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff_ffff) {
    fail("E_INVALID_ARGUMENT", `${name} must be 1 to 4294967295`);
  }
}

function checkDims(dims: Dims): void {
  if (
    !Number.isSafeInteger(dims.cols) ||
    !Number.isSafeInteger(dims.rows) ||
    dims.cols < LIMITS.cols.min ||
    dims.cols > LIMITS.cols.max ||
    dims.rows < LIMITS.rows.min ||
    dims.rows > LIMITS.rows.max
  ) {
    fail("E_INVALID_ARGUMENT", `cols must be 1 to 500 and rows 1 to 200`);
  }
}

/** Rule 5: argv[0] resolves through env.PATH, or relative to cwd when it holds a separator. */
function resolveExecutable(name: string, cwd: string, path: string | undefined): string | { error: string } {
  const candidates = name.includes("/") || (process.platform === "win32" && name.includes("\\"))
    ? [resolvePath(cwd, name)]
    : (path ?? "").split(delimiter).filter(Boolean).map((dir) => join(resolvePath(cwd, dir), name));
  let error = "ENOENT";
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) {
        error = "EACCES";
        continue;
      }
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch (caught) {
      const code = (caught as NodeJS.ErrnoException).code;
      if (code === "EACCES") {
        error = "EACCES";
      }
    }
  }
  return { error };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
