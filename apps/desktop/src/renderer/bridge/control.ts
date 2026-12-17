// The webview's one control connection (M13 section 9.3, 1.9a addition 2;
// M15 section 3.1; M16 section 3.1). It carries every ksp.call and the
// app's one event subscription. It is long-lived, so it retains no event
// list. Moved from the pre-Tauri main process (KAI-073 inventory section
// 11.1): the token read and `hello` now happen in the Rust relay, behind
// `OpenConnection`.
//
// Load contract (M16 section 3.1): beginLoad replaces the connection when an
// earlier subscription may still be live (M4 has no event.unsubscribe; a
// subscription ends only by event.overrun or when its connection closes),
// then sends event.subscribe with after: null and resolves with a new
// load_id. From then on every forwarded event is tagged with that load_id.
// The client signals reload_required when its subscription stops being
// gap-free: connection lost, a new daemon_epoch at hello, E_CURSOR_EXPIRED,
// or event.overrun. It also signals it (daemon_ready) once a kairosd that refused
// event.subscribe with E_NOT_READY, still recovering after a restart, reports
// ready (KAI-233): the app reconnects seconds before that, and nothing else
// would load the list again.
//
// A kairosd without event.subscribe refuses it with E_UNKNOWN_TYPE; the
// connection then runs degraded, still forwarding kairosd's broadcast events
// (session.state, daemon.state) and never polling (M16-C4).
import { LOCAL_HOST, setRemoteHost } from "@kairos/domain/host";
import { BridgeError, type LoadMessage } from "../bridge.js";
import { uuidv7 } from "../uuid.js";
import type { KspConnection, KspEvent, KspResponse, OpenConnection } from "./link.js";

export type ControlState =
  | { state: "disconnected" }
  | { state: "connecting" }
  | { state: "ready"; daemon_epoch: number; daemon_state: string; subscribed: boolean };

type ReloadReason = Extract<LoadMessage, { kind: "reload_required" }>["reason"];

const BACKOFF_MIN_MS = 100;
const BACKOFF_MAX_MS = 2_000;
const PENDING_EVENT_CAP = 1_024;

const isReady = (event: KspEvent): boolean => event.type === "daemon.state" && event.body["state"] === "ready";

export class ControlConnection {
  private client: KspConnection | null = null;
  private connecting: Promise<KspConnection> | null = null;
  private loadId: string | null = null;
  private subscriptionId: string | null = null;
  private subscribed = false;
  private pendingLoad = false;
  private pendingEvents: KspEvent[] = [];
  private pendingOverflow = false;
  /** The last event.subscribe was refused because kairosd was still recovering. */
  private awaitingReady = false;
  private connectionGeneration = 0;
  private stopped = false;
  private epoch: number | null = null;
  private daemonState: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = BACKOFF_MIN_MS;
  private loadChain: Promise<unknown> = Promise.resolve();
  private readonly open: OpenConnection;
  private readonly deliver: (msg: LoadMessage) => void;
  private readonly onState: (state: ControlState) => void;

  constructor(open: OpenConnection, deliver: (msg: LoadMessage) => void, onState: (state: ControlState) => void = () => {}) {
    this.open = open; this.deliver = deliver; this.onState = onState;
  }
  get state(): ControlState {
    if (this.client !== null && this.epoch !== null) return { state: "ready", daemon_epoch: this.epoch, daemon_state: this.daemonState ?? "ready", subscribed: this.subscribed };
    return this.connecting !== null ? { state: "connecting" } : { state: "disconnected" };
  }
  private report(): void { this.onState(this.state); }
  private async ensureClient(): Promise<KspConnection> {
    if (this.stopped) throw new BridgeError("E_DAEMON_UNAVAILABLE", "Desktop control connection is closed");
    if (this.client !== null) return this.client;
    const pending = this.connecting ??= this.connect();
    try { return await pending; }
    finally { if (this.connecting === pending) this.connecting = null; }
  }
  private async connect(): Promise<KspConnection> {
    const generation = ++this.connectionGeneration;
    this.report();
    let client: KspConnection | null = null;
    try {
      const opened = await this.open("control", {
        onEvent: (event) => { if (!this.stopped && generation === this.connectionGeneration) this.onEvent(event); },
      });
      client = opened.conn;
      if (this.stopped || generation !== this.connectionGeneration) throw new BridgeError("E_DAEMON_UNAVAILABLE", "Obsolete desktop connection");
      const previousEpoch = this.epoch;
      this.epoch = opened.hello["daemon_epoch"] as number;
      this.daemonState = opened.hello["daemon_state"] as string;
      // The desktop app runs beside its kairosd, so a daemon too old to send host_os is on this OS, not a Mac.
      setRemoteHost(opened.hello["host_os"] ?? LOCAL_HOST);
      this.reconnectDelay = BACKOFF_MIN_MS;
      this.client = client;
      const connected = client;
      void connected.closed.then(() => {
        if (generation !== this.connectionGeneration || this.stopped || this.client !== connected) return;
        this.client = null; this.subscribed = false; this.subscriptionId = null;
        // The relay closes a control connection that ran out of credit with buffer_full (rule 5).
        this.report(); this.reload(connected.closeReason === "buffer_full" ? "buffer_full" : "connection_lost"); this.scheduleReconnect();
      });
      this.report();
      if (this.loadId !== null && !this.pendingLoad) this.reload(previousEpoch !== null && previousEpoch !== this.epoch ? "daemon_epoch" : "connection_lost");
      return client;
    } catch (error) {
      client?.close();
      if (!this.stopped && generation === this.connectionGeneration) this.scheduleReconnect();
      if (error instanceof BridgeError) throw error;
      throw new BridgeError("E_DAEMON_UNAVAILABLE", `cannot connect to kairosd: ${(error as Error).message}`);
    }
  }
  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer !== null) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureClient().catch(() => {
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, BACKOFF_MAX_MS);
        this.scheduleReconnect();
      });
    }, this.reconnectDelay);
  }
  private reload(reason: ReloadReason): void {
    if (this.loadId !== null) this.deliver({ kind: "reload_required", load_id: this.loadId, reason });
  }
  private onEvent(event: KspEvent): void {
    if (event.type === "daemon.state") { this.daemonState = event.body["state"] as string; this.report(); }
    if (this.awaitingReady && !this.pendingLoad && isReady(event)) { this.awaitingReady = false; this.reload("daemon_ready"); return; }
    if (this.pendingLoad) {
      if (this.pendingEvents.length >= PENDING_EVENT_CAP) this.pendingOverflow = true;
      else this.pendingEvents.push(event);
      return;
    }
    this.forwardEvent(event);
  }
  private forwardEvent(event: KspEvent): void {
    const subscription = event.body["subscription_id"];
    if (typeof subscription === "string" && subscription !== this.subscriptionId) return;
    if (event.type === "event.overrun") {
      if (subscription !== this.subscriptionId) return;
      this.subscribed = false; this.subscriptionId = null; this.reload("overrun");
      return;
    }
    // The durable subscription is the authority for aggregate events. The
    // daemon's session.state and daemon.state broadcasts are still snapshots.
    if (event.body["aggregate_type"] !== undefined && (!this.subscribed || typeof subscription !== "string")) return;
    if (this.loadId !== null) this.deliver({ kind: "event", load_id: this.loadId, event });
  }
  beginLoad(): Promise<{ load_id: string; subscribed: boolean }> {
    const pending = this.loadChain.then(() => this.startLoad());
    this.loadChain = pending.catch(() => {});
    return pending;
  }
  private async startLoad(): Promise<{ load_id: string; subscribed: boolean }> {
    if (this.subscribed && this.client !== null) this.replaceConnection();
    const loadId = uuidv7();
    this.loadId = loadId;
    this.pendingLoad = true; this.pendingEvents = []; this.pendingOverflow = false; this.awaitingReady = false;
    let client: KspConnection;
    try { client = await this.ensureClient(); }
    catch (error) { this.pendingLoad = false; throw error; }
    const generation = this.connectionGeneration;
    let response: KspResponse;
    try { response = await client.request("event.subscribe", { after: null, types: null }); }
    catch (error) {
      this.pendingLoad = false;
      throw new BridgeError("E_DAEMON_UNAVAILABLE", `event.subscribe: ${(error as Error).message}`);
    }
    if (this.stopped || generation !== this.connectionGeneration || client !== this.client) throw new BridgeError("E_DAEMON_UNAVAILABLE", "Obsolete load response");
    this.pendingLoad = false;
    if (response.ok) {
      if (typeof response.body["subscription_id"] !== "string" || typeof response.body["cursor"] !== "string") {
        this.replaceConnection();
        throw new BridgeError("E_DAEMON_UNAVAILABLE", "Invalid event.subscribe response: subscription_id and cursor are required");
      }
      this.subscribed = true;
      this.subscriptionId = response.body["subscription_id"];
    } else if (response.error.code === "E_UNKNOWN_TYPE") {
      this.subscribed = false; this.subscriptionId = null;
    } else {
      if (response.error.code === "E_CURSOR_EXPIRED") this.reload("cursor_expired");
      if (response.error.code === "E_NOT_READY") {
        this.awaitingReady = true;
        // `ready` can arrive in the same read as the refusal. The caller first has to see this load fail.
        if (this.pendingEvents.some(isReady)) setTimeout(() => { if (this.awaitingReady && this.loadId === loadId) { this.awaitingReady = false; this.reload("daemon_ready"); } }, 0);
      }
      throw new BridgeError(response.error.code, response.error.message, response.error.retryable, response.error.details);
    }
    const events = this.pendingEvents; this.pendingEvents = [];
    if (this.pendingOverflow) this.reload("buffer_full");
    else for (const event of events) this.forwardEvent(event);
    this.report();
    return { load_id: loadId, subscribed: this.subscribed };
  }
  async call(type: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = await this.ensureClient();
    let response: KspResponse;
    try { response = await client.request(type, body, { timeoutMs: 30_000 }); }
    catch (error) { throw new BridgeError("E_DAEMON_UNAVAILABLE", `${type}: ${(error as Error).message}`, true); }
    if (!response.ok) throw new BridgeError(response.error.code, response.error.message, response.error.retryable, response.error.details);
    return response.body;
  }
  private replaceConnection(): void {
    this.connectionGeneration += 1;
    const old = this.client; this.client = null; this.connecting = null;
    this.subscribed = false; this.subscriptionId = null; this.pendingLoad = false; this.pendingEvents = [];
    old?.close(); this.report();
  }
  reset(): void {
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null; this.loadId = null;
    this.replaceConnection();
  }
  close(): void { this.stopped = true; this.reset(); }
}
