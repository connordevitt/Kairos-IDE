// The phone's one control connection (strategy 4.3 items 4 and 5, 6.3). It
// carries every query and mutation and the app's one event subscription, and
// it owns reconnecting for the whole app: terminal views wait for it to come
// back online rather than running backoff schedules of their own, so a
// sleeping Mac costs one ticket per step, not one per open view.
//
// Resume: the subscription's cursor advances with every event. After a drop,
// the next connection subscribes `after` that cursor, so the screen keeps its
// snapshot and replays only what it missed. The model reloads only when that
// cannot work: the cursor expired, kairosd restarted (a new daemon_epoch), or
// the gap overflowed what kairosd kept (event.overrun with no resume point).
//
// Grant changes (KAI-094 lane D round 3): when the Mac changes this device's
// access or project scope, kairosd closes its sockets with 4409. The control
// reconnects at once (no backoff), reads the new grant from remote.whoami, and
// asks the model to reload, since the scope decides what the lists hold. A
// foreground probe also applies a whoami that differs, as a backstop.
//
// Revocation: `connection.error` E_DEVICE_REVOKED, WebSocket close 4401, or
// a ticket refusal for the device all end the connection for good; the app
// then deletes the local key (strategy 4.3 item 5).
import { setRemoteHost, remoteHost } from "@kairos/domain/host";
import type { KspEvent, KspResponse } from "@kairos/ksp/browser";
import { backoffDelay, isUnreachable, realTimers, type Timers } from "./backoff.js";
import { BridgeError, type LoadMessage } from "./bridge-types.js";
import { ConnectError, isRevoked, type KspConnection, type OpenConnection } from "./connect.js";
import type { Access, ProjectScope } from "./gateway.js";
import { uuidv7 } from "./ids.js";
import { CLOSE_GRANT_CHANGED, CLOSE_REVOKED, parseCloseReason } from "./ws-transport.js";

export type Whoami = { device_id: string; label: string; access: Access; project_scope: ProjectScope };

export type LinkState =
  | { state: "connecting"; attempt: number }
  | { state: "online"; whoami: Whoami; daemon_epoch: number; generation: number }
  | { state: "reconnecting"; attempt: number; retry_at: number; unreachable: boolean; error: string }
  | { state: "revoked" }
  | { state: "stopped" };

const CALL_TIMEOUT_MS = 30_000;
/** How long a foreground probe waits for remote.whoami before replacing the connection. */
const PROBE_TIMEOUT_MS = 5_000;
const PENDING_EVENT_CAP = 1_024;

/** A gateway that predates remote.whoami gets the least access, never more. */
const FALLBACK_ACCESS: Access = "observe";

function parseWhoami(response: KspResponse, fallback: string): Whoami {
  if (!response.ok) return { device_id: fallback, label: "This device", access: FALLBACK_ACCESS, project_scope: "all" };
  const body = response.body;
  const access = body["access"] === "observe" || body["access"] === "respond" || body["access"] === "operate" ? body["access"] : FALLBACK_ACCESS;
  const scope = body["project_scope"];
  return {
    device_id: typeof body["device_id"] === "string" ? body["device_id"] : fallback,
    label: typeof body["label"] === "string" ? body["label"] : "This device",
    access,
    project_scope: Array.isArray(scope) ? scope.filter((id): id is string => typeof id === "string") : "all",
  };
}

function sameScope(a: ProjectScope, b: ProjectScope): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class RemoteControl {
  private link: LinkState = { state: "connecting", attempt: 0 };
  private known: Whoami | null = null;
  private client: KspConnection | null = null;
  private attempt = 0;
  private generation = 0;
  private timer: unknown = null;
  private running = false;
  private stopped = false;
  private sawRevoked = false;
  /** The last connection closed with 4409: the next one reloads whatever its whoami says. */
  private grantChanged = false;
  private epoch: number | null = null;
  private loadId: string | null = null;
  private subscriptionId: string | null = null;
  private cursor: string | null = null;
  private subscribing = false;
  private pending: KspEvent[] = [];
  private pendingOverflow = false;
  private onlineWaiters: (() => void)[] = [];
  private readonly stateListeners = new Set<(state: LinkState) => void>();
  private readonly eventListeners = new Set<(msg: LoadMessage) => void>();
  private readonly open: OpenConnection;
  private readonly timers: Timers;
  private readonly onRevoked: () => void;

  constructor(open: OpenConnection, options: { timers?: Timers; onRevoked?: () => void } = {}) {
    this.open = open;
    this.timers = options.timers ?? realTimers;
    this.onRevoked = options.onRevoked ?? (() => {});
  }

  get state(): LinkState { return this.link; }
  /** The access this device had at its last connection, so controls do not vanish while reconnecting. */
  get lastWhoami(): Whoami | null { return this.known; }
  /** The resume point, for tests and diagnostics. Opaque (M4 section 7.5). */
  get resumeCursor(): string | null { return this.cursor; }

  onState(listener: (state: LinkState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.link);
    return () => this.stateListeners.delete(listener);
  }

  onEvent(listener: (msg: LoadMessage) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  private setState(state: LinkState): void {
    this.link = state;
    for (const listener of this.stateListeners) listener(state);
    if (state.state === "online" || state.state === "revoked" || state.state === "stopped") {
      for (const wake of this.onlineWaiters.splice(0)) wake();
    }
  }

  start(): void {
    if (this.stopped || this.running || this.client !== null) return;
    void this.connect();
  }

  /** Skip the backoff wait: the app came to the foreground or the network returned. */
  retryNow(): void {
    if (this.stopped || this.running || this.client !== null) return;
    if (this.timer !== null) { this.timers.clearTimeout(this.timer); this.timer = null; }
    void this.connect();
  }

  /**
   * Checks that the open connection still answers, and replaces it if not
   * (KAI-094 lane D round 2). A phone back from the background can hold a
   * socket that iOS has already cut but not yet reported; requests on it
   * would wait out the 30 s call timeout. A link that is down retries now.
   */
  async probe(timeoutMs = PROBE_TIMEOUT_MS): Promise<void> {
    const client = this.client;
    if (client === null || this.link.state !== "online") { this.retryNow(); return; }
    let response: KspResponse;
    try {
      response = await client.request("remote.whoami", {}, { timeoutMs });
    } catch {
      // No answer: close it; the close path reconnects (lost()), and skip its wait.
      if (this.client !== client) return;
      client.close();
      await client.closed;
      this.retryNow();
      return;
    }
    // The backstop for a grant change the close did not deliver: apply a whoami that differs.
    const link = this.link;
    if (!response.ok || this.client !== client || link.state !== "online") return;
    const whoami = parseWhoami(response, link.whoami.device_id);
    if (whoami.access === link.whoami.access && sameScope(whoami.project_scope, link.whoami.project_scope) && whoami.label === link.whoami.label) return;
    this.known = whoami;
    this.setState({ ...link, whoami });
    if (!sameScope(whoami.project_scope, link.whoami.project_scope)) this.reload("grant_changed");
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.running) return;
    this.running = true;
    this.sawRevoked = false;
    const generation = ++this.generation;
    if (this.link.state !== "reconnecting") this.setState({ state: "connecting", attempt: this.attempt });
    let client: KspConnection | null = null;
    try {
      const opened = await this.open("control", { onEvent: (event) => { if (generation === this.generation) this.receive(event); } });
      client = opened.conn;
      if (this.stopped) { client.close(); return; }
      const whoami = parseWhoami(await client.request("remote.whoami", {}, { timeoutMs: CALL_TIMEOUT_MS }), "");
      const epoch = opened.hello["daemon_epoch"] as number;
      setRemoteHost(opened.hello["host_os"]);
      const epochChanged = this.epoch !== null && this.epoch !== epoch;
      this.epoch = epoch;
      this.client = client;
      const live = client;
      void live.closed.then(() => this.lost(live, generation));
      // A new grant may change which projects this device sees: start a fresh load.
      const regrant = this.grantChanged || (this.known !== null && !sameScope(this.known.project_scope, whoami.project_scope));
      this.grantChanged = false;
      if (this.loadId !== null) {
        if (epochChanged) this.reload("daemon_epoch");
        else if (regrant) this.reload("grant_changed");
        else await this.subscribe(this.cursor);
      }
      if (this.client !== live) return; // Closed while subscribing; lost() already scheduled.
      this.attempt = 0;
      this.known = whoami;
      this.setState({ state: "online", whoami, daemon_epoch: epoch, generation });
    } catch (error) {
      client?.close();
      if (this.client === client) this.client = null;
      if (isRevoked(error) || this.sawRevoked) { this.revoke(); return; }
      if (error instanceof ConnectError && error.code === "E_NOT_PAIRED") { this.revoke(); return; }
      this.schedule((error as Error).message);
    } finally {
      this.running = false;
    }
  }

  private lost(conn: KspConnection, generation: number): void {
    if (this.client !== conn || generation !== this.generation) return;
    this.client = null;
    this.subscriptionId = null;
    if (this.stopped) return;
    const code = parseCloseReason(conn.closeReason);
    if (this.sawRevoked || code === CLOSE_REVOKED) { this.revoke(); return; }
    if (code === CLOSE_GRANT_CHANGED) {
      // The Mac changed this device's grant: reconnect now, not after a backoff step.
      this.grantChanged = true;
      this.attempt = 0;
      this.schedule(`access changed on your ${remoteHost()}`, 0);
      return;
    }
    this.schedule("connection lost");
  }

  private schedule(error: string, delayMs?: number): void {
    if (this.stopped) return;
    const delay = delayMs ?? backoffDelay(this.attempt);
    const unreachable = isUnreachable(this.attempt);
    this.attempt += 1;
    this.setState({ state: "reconnecting", attempt: this.attempt, retry_at: this.timers.now() + delay, unreachable, error });
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => { this.timer = null; void this.connect(); }, delay);
  }

  private revoke(): void {
    if (this.link.state === "revoked") return;
    this.stopTimers();
    this.client?.close();
    this.client = null;
    this.stopped = true;
    this.setState({ state: "revoked" });
    this.onRevoked();
  }

  private stopTimers(): void {
    if (this.timer !== null) { this.timers.clearTimeout(this.timer); this.timer = null; }
  }

  private receive(event: KspEvent): void {
    if (event.type === "connection.error" && event.body["code"] === "E_DEVICE_REVOKED") {
      this.sawRevoked = true;
      return;
    }
    if (this.subscribing) {
      if (this.pending.length >= PENDING_EVENT_CAP) this.pendingOverflow = true;
      else this.pending.push(event);
      return;
    }
    this.forward(event);
  }

  private forward(event: KspEvent): void {
    const subscription = event.body["subscription_id"];
    if (typeof subscription === "string" && subscription !== this.subscriptionId) return;
    if (event.type === "event.overrun") {
      // kairosd ended the subscription; it names where to pick up.
      this.subscriptionId = null;
      const resume = event.body["resume_after"];
      if (typeof resume === "string") { this.cursor = resume; void this.subscribe(resume); }
      else this.reload("overrun");
      return;
    }
    if (typeof subscription === "string" && typeof event.body["cursor"] === "string") this.cursor = event.body["cursor"];
    if (this.loadId !== null) this.emit({ kind: "event", load_id: this.loadId, event });
  }

  private emit(msg: LoadMessage): void {
    for (const listener of this.eventListeners) listener(msg);
  }

  private reload(reason: Extract<LoadMessage, { kind: "reload_required" }>["reason"]): void {
    if (this.loadId !== null) this.emit({ kind: "reload_required", load_id: this.loadId, reason });
  }

  /** Subscribes after `cursor` (null: from now). Returns whether it holds a subscription. */
  private async subscribe(cursor: string | null): Promise<boolean> {
    const client = this.client;
    if (client === null) return false;
    this.subscribing = true; this.pending = []; this.pendingOverflow = false;
    let response: KspResponse;
    try {
      response = await client.request("event.subscribe", { after: cursor, types: null }, { timeoutMs: CALL_TIMEOUT_MS });
    } catch {
      this.subscribing = false; this.pending = [];
      return false; // The close path reconnects.
    }
    this.subscribing = false;
    if (!response.ok) {
      this.pending = [];
      if (response.error.code === "E_CURSOR_EXPIRED") { this.cursor = null; this.reload("cursor_expired"); }
      else this.reload("connection_lost");
      return false;
    }
    this.subscriptionId = response.body["subscription_id"] as string;
    if (cursor === null) this.cursor = response.body["cursor"] as string;
    const events = this.pending; this.pending = [];
    if (this.pendingOverflow) { this.reload("buffer_full"); return true; }
    for (const event of events) this.forward(event);
    return true;
  }

  /** Resolves once online, revoked, or stopped. */
  whenOnline(): Promise<void> {
    if (this.link.state === "online" || this.link.state === "revoked" || this.link.state === "stopped") return Promise.resolve();
    return new Promise((resolve) => this.onlineWaiters.push(resolve));
  }

  /** M16 section 3.1's load boundary: a fresh subscription and a new load_id. */
  async beginLoad(): Promise<{ load_id: string; subscribed: boolean }> {
    await this.whenOnline();
    if (this.client === null) throw new BridgeError("E_DISCONNECTED", `Not connected to your ${remoteHost()}`, true);
    this.loadId = uuidv7();
    this.cursor = null;
    this.subscriptionId = null;
    const subscribed = await this.subscribe(null);
    return { load_id: this.loadId, subscribed };
  }

  async call(type: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const client = this.client;
    if (client === null) throw new BridgeError("E_DISCONNECTED", `Not connected to your ${remoteHost()}`, true);
    let response: KspResponse;
    try { response = await client.request(type, body, { timeoutMs: CALL_TIMEOUT_MS }); }
    catch (error) { throw new BridgeError("E_DISCONNECTED", `${type}: ${(error as Error).message}`, true); }
    if (!response.ok) {
      if (response.error.code === "E_DEVICE_REVOKED") this.revoke();
      throw new BridgeError(response.error.code, response.error.message, response.error.retryable, response.error.details);
    }
    return response.body;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.stopTimers();
    const client = this.client;
    this.client = null;
    client?.close();
    this.setState({ state: "stopped" });
  }
}
