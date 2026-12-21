// M12 remote access in kairosd (KAI-094 strategy section 6.4 "Lifecycle"): the saved switch,
// preflight, the loopback gateway, the supervised foreground `tailscale serve`, the self-probe,
// keep-awake, device grants, revocation, and the remote.state push.
//
// The switch is saved intent and never flips because a check failed (strategy section 1 lesson 4).
// The Tailscale CLI runs only while remote access is on (every 30 s) or on a user's request
// (lesson 3): remote.status refreshes at most once per 10 s while off.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type RemoteGrant } from "../ksp/handlers.js";
import type { KspConnection, RemoteBinding } from "../ksp/server.js";
import { LIVE_IDS, PREFLIGHT_IDS, type Check, type CheckId, type ServeSession, type TailscaleAdapter, type TailscaleBinary, type TailscaleStatus } from "./adapter.js";
import { peerSocketId, RemoteGateway, type CanvasFrameAnswer, type GatewayLimits, type PeerGatewayHooks, type Publication } from "./gateway.js";
import { deviceView, type DeviceRecord, type RemoteStore, type Settings } from "./store.js";
import { CLOSE } from "./websocket.js";
import { THIS_HOST } from "@kairos/domain/host";

export type RemoteStatus = {
  enabled: boolean;
  phase: "off" | "starting" | "on" | "degraded" | "stopping";
  url: string | null;
  https_port: number; owner_only: boolean; keep_awake: boolean; ack_ct_notice: boolean;
  owner_login: string | null;
  checks: Check[];
  active_connections: number;
  checked_at: string;
};

export interface RemoteKsp {
  accept(socket: Duplex, binding: RemoteBinding): KspConnection | null;
  closeDevice(deviceId: string): number;
  broadcast(type: string, body: object): void;
}

export type RemoteServiceOptions = {
  store: RemoteStore;
  adapter: () => Promise<TailscaleAdapter | null>;
  environmentId: string;
  protocol: { major: number; minor: number };
  webDir: string;
  ksp: RemoteKsp;
  trace: (event: string, fields: object) => void;
  /** GET the self-probe URL; resolves the environment_id it answered, or null. */
  probe?: (url: string) => Promise<string | null>;
  spawn?: typeof nodeSpawn;
  pid?: number;
  now?: () => number;
  recheckMs?: number;
  sweepMs?: number;
  /** Serve restart backoff (strategy section 6.4). */
  backoffMs?: readonly number[];
  gatewayLimits?: Partial<GatewayLimits>;
  /** KAI-119: the canvas frame page for a frame token (canvas/frame.ts); without it the route answers 404. */
  canvasFrame?: (token: string) => Promise<CanvasFrameAnswer>;
};

/** Whether a device.update changed what the device may do or see (not just its label). */
function grantChanged(before: DeviceRecord, after: DeviceRecord): boolean {
  return before.access !== after.access || JSON.stringify(before.project_scope) !== JSON.stringify(after.project_scope);
}

const RECHECK_MS = 30_000;
const SWEEP_MS = 3_600_000;
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const OFF_REFRESH_MS = 10_000;
const TOUCH_MS = 60_000;

async function defaultProbe(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: "error" });
    if (!res.ok) return null;
    const body = (await res.json()) as { service?: unknown; environment_id?: unknown };
    return body.service === "kairos" && typeof body.environment_id === "string" ? body.environment_id : null;
  } catch {
    return null;
  }
}

const check = (id: CheckId, state: Check["state"], summary: string): Check => ({ id, state, summary, fix: null });
const firstFailure = (checks: readonly Check[]) => checks.find((c) => c.state === "fail") ?? null;

export class RemoteService {
  readonly #o: RemoteServiceOptions;
  readonly #now: () => number;
  #settings: Settings = { enabled: false, https_port: 8443, owner_only: true, keep_awake: false, ack_ct_notice: false };
  #phase: RemoteStatus["phase"] = "off";
  #checks: Check[] = [];
  #checkedAt = 0;
  #status: TailscaleStatus | null = null;
  #bin: TailscaleBinary | null = null;
  #gateway: RemoteGateway | null = null;
  #serve: ServeSession | null = null;
  #published: Publication | null = null;
  #caffeinate: ChildProcess | null = null;
  #restartAttempt = 0;
  #restartTimer: NodeJS.Timeout | null = null;
  #recheck: NodeJS.Timeout | null = null;
  #sweep: NodeJS.Timeout | null = null;
  #chain: Promise<void> = Promise.resolve();
  #lastEmitted = "";
  #closed = false;
  readonly #devices = new Map<string, DeviceRecord>();
  readonly #touched = new Map<string, number>();
  #peer: PeerGatewayHooks | null = null;

  constructor(options: RemoteServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  /** Loads saved intent and live devices, sweeps once, and starts remote access when it was on. */
  async start(): Promise<void> {
    this.#settings = await this.#o.store.settings();
    for (const device of (await this.#o.store.list(false)).devices) this.#devices.set(device.device_id, device);
    await this.#runSweep();
    this.#sweep = setInterval(() => void this.#runSweep(), this.#o.sweepMs ?? SWEEP_MS);
    this.#sweep.unref();
    if (this.#settings.enabled) this.#kick();
  }

  /** The gateway's loopback port while it listens (tests and the e2e QA script reach it directly). */
  get gatewayPort(): number | null {
    return this.#gateway?.port ?? null;
  }

  /** A device's grant while it is paired and not revoked. */
  grant(deviceId: string): RemoteGrant | null {
    const d = this.#devices.get(deviceId);
    return d === undefined ? null : { device_id: d.device_id, label: d.label, access: d.access, project_scope: d.project_scope };
  }

  status(): RemoteStatus {
    const s = this.#settings;
    return {
      enabled: s.enabled,
      phase: this.#phase,
      url: this.#phase === "on" || this.#phase === "degraded" ? this.#url() : null,
      https_port: s.https_port, owner_only: s.owner_only, keep_awake: s.keep_awake, ack_ct_notice: s.ack_ct_notice,
      owner_login: this.#status?.ownerLogin ?? null,
      checks: this.#checks,
      active_connections: this.#gateway?.connections ?? 0,
      checked_at: new Date(this.#checkedAt || this.#now()).toISOString(),
    };
  }

  /** remote.status: a user is looking, so refresh the checklist (bounded while off). */
  async refresh(): Promise<RemoteStatus> {
    if (!this.#settings.enabled && this.#now() - this.#checkedAt >= OFF_REFRESH_MS) await this.#serial(async () => { await this.#preflightOnly(); });
    return this.status();
  }

  #url(): string | null {
    const p = this.#published;
    return p === null ? null : `https://${p.dnsName}:${p.httpsPort}/`;
  }

  /** Pushes remote.state when phase, url, or a check state changed, or when forced (pairing, connection counts). */
  #emit(force = false): void {
    const status = this.status();
    const key = JSON.stringify([status.phase, status.url, status.checks.map((c) => `${c.id}:${c.state}`)]);
    if (!force && key === this.#lastEmitted) return;
    this.#lastEmitted = key;
    this.#o.ksp.broadcast("remote.state", status);
  }

  #serial(work: () => Promise<void>): Promise<void> {
    const next = this.#chain.then(work).catch((error: unknown) => this.#o.trace("remote.lifecycle_failed", { message: this.#redact((error as Error).message) }));
    this.#chain = next;
    return next;
  }

  #kick(): void {
    void this.#serial(() => this.#reconcile());
  }

  #redact(text: string): string {
    return text.replace(/tskey-[A-Za-z0-9_-]+/g, "tskey-REDACTED").slice(0, 300);
  }

  /** The nine adapter checks, or a stand-in list when the adapter itself is missing. */
  async #preflightOnly(): Promise<Check[]> {
    const adapter = await this.#o.adapter();
    this.#checkedAt = this.#now();
    if (adapter === null) {
      this.#bin = null;
      this.#status = null;
      this.#checks = [
        { id: "tailscale_installed", state: "fail", summary: "This Kairos build has no Tailscale adapter", fix: { kind: "open_url", label: "Get Tailscale", value: "https://tailscale.com/download/mac" } },
        ...[...PREFLIGHT_IDS.slice(1), ...LIVE_IDS].map((id) => check(id, "skipped", "Waiting for the checks above")),
      ];
      return this.#checks;
    }
    this.#bin = await adapter.locate();
    this.#status = this.#bin === null ? null : await adapter.readStatus(this.#bin).catch(() => null);
    const serve = this.#bin === null || this.#status === null ? [] : await adapter.readServe(this.#bin).catch(() => []);
    const ownTarget = this.#gateway?.port == null ? null : `http://127.0.0.1:${this.#gateway.port}`;
    const nine = adapter.preflight({ bin: this.#bin, status: this.#status, serve, httpsPort: this.#settings.https_port, ownTarget });
    this.#checks = [...nine, ...LIVE_IDS.map((id) => check(id, firstFailure(nine) === null ? "pending" : "skipped", firstFailure(nine) === null ? "Not started" : "Waiting for the checks above"))];
    return nine;
  }

  /** Brings the live state to the saved intent. Serialized; every step is idempotent. */
  async #reconcile(): Promise<void> {
    if (this.#closed) return;
    if (!this.#settings.enabled) {
      await this.#teardown(true);
      this.#emit();
      return;
    }
    if (this.#phase === "off" || this.#phase === "stopping") {
      this.#phase = "starting";
      this.#emit();
    }
    this.#ensureRecheck();
    const nine = await this.#preflightOnly();
    if (firstFailure(nine) !== null || this.#status?.dnsName == null) {
      await this.#teardown(false);
      this.#phase = "degraded";
      this.#emit();
      return;
    }
    const dnsName = this.#status.dnsName;
    const httpsPort = this.#settings.https_port;
    this.#published = { dnsName, httpsPort, ownerLogin: this.#status.ownerLogin, ownerOnly: this.#settings.owner_only };
    let gatewayCheck: Check;
    try {
      if (this.#gateway === null) {
        const gateway = this.#newGateway();
        await gateway.listen();
        this.#gateway = gateway;
      }
      gatewayCheck = { id: "gateway_listening", state: "ok", summary: `Listening on 127.0.0.1:${this.#gateway.port}`, fix: null };
    } catch (error) {
      gatewayCheck = { id: "gateway_listening", state: "fail", summary: `The gateway could not listen: ${(error as Error).message}`, fix: null };
    }
    const target = this.#gateway?.port == null ? null : `http://127.0.0.1:${this.#gateway.port}`;
    let routeCheck: Check;
    if (gatewayCheck.state !== "ok" || target === null) routeCheck = check("route_published", "skipped", "Waiting for the checks above");
    else if (this.#serve !== null && this.#serve.httpsPort === httpsPort && this.#serve.target === target) routeCheck = check("route_published", "ok", `Tailscale Serve publishes https://${dnsName}:${httpsPort}`);
    else {
      if (this.#serve !== null) await this.#stopServe();
      routeCheck = await this.#startServe(target, httpsPort, dnsName);
    }
    let reachCheck: Check;
    if (routeCheck.state !== "ok") reachCheck = check("route_reachable", "skipped", "Waiting for the checks above");
    else {
      const answered = await (this.#o.probe ?? defaultProbe)(`https://${dnsName}:${httpsPort}/.well-known/kairos`);
      reachCheck = answered === this.#o.environmentId
        ? check("route_reachable", "ok", `Reachable at https://${dnsName}:${httpsPort}`)
        : { id: "route_reachable", state: "fail", summary: answered === null ? `This ${THIS_HOST} could not reach its own tailnet address` : "Another service answers at this address", fix: null };
    }
    this.#checks = [...nine, gatewayCheck, routeCheck, reachCheck];
    this.#checkedAt = this.#now();
    this.#phase = reachCheck.state === "ok" ? "on" : "degraded";
    this.#keepAwake(this.#settings.keep_awake);
    this.#emit();
  }

  #newGateway(): RemoteGateway {
    return new RemoteGateway({
      environmentId: this.#o.environmentId,
      protocol: this.#o.protocol,
      webDir: this.#o.webDir,
      store: this.#o.store,
      publication: () => this.#published,
      grant: (id) => this.grant(id),
      device: (id) => this.#o.store.device(id),
      accept: (socket, binding) => this.#o.ksp.accept(socket, binding),
      paired: (device) => {
        this.#devices.set(device.device_id, device);
        this.#emit(true);
      },
      seen: (id) => this.#seen(id),
      connectionsChanged: () => this.#emit(true),
      trace: this.#o.trace,
      ...(this.#o.canvasFrame === undefined ? {} : { canvasFrame: this.#o.canvasFrame }),
      peer: () => this.#peer,
      ...(this.#o.now === undefined ? {} : { now: this.#o.now }),
      ...(this.#o.gatewayLimits === undefined ? {} : { limits: this.#o.gatewayLimits }),
    });
  }

  async #startServe(target: string, httpsPort: number, dnsName: string): Promise<Check> {
    const adapter = await this.#o.adapter();
    if (adapter === null || this.#bin === null) return { id: "route_published", state: "fail", summary: "No Tailscale adapter", fix: null };
    try {
      const session = await adapter.startServe(this.#bin, { httpsPort, target });
      this.#serve = session;
      this.#restartAttempt = 0;
      session.onExit((reason) => this.#serveExited(session, reason));
      this.#o.trace("remote.serve.started", { https_port: httpsPort });
      return check("route_published", "ok", `Tailscale Serve publishes https://${dnsName}:${httpsPort}`);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      this.#o.trace("remote.serve.failed", { code, message: adapter.redact((error as Error).message).slice(0, 300) });
      this.#scheduleRestart();
      const summary = code === "E_PORT_IN_USE" ? `Port ${httpsPort} is already published by another app` : code === "E_HTTPS_OFF" ? "HTTPS certificates are off for this tailnet" : `Tailscale Serve did not publish the route (${typeof code === "string" ? code : "E_SERVE_FAILED"})`;
      return { id: "route_published", state: "fail", summary, fix: code === "E_PORT_IN_USE" ? { kind: "action", label: "Change port", value: "change_port" } : null };
    }
  }

  /** A Serve child that exits restarts with backoff 1, 2, 5, 10, 30 s, in phase degraded. */
  #serveExited(session: ServeSession, reason: string): void {
    if (this.#serve !== session) return;
    this.#serve = null;
    this.#o.trace("remote.serve.exited", { reason: this.#redact(reason) });
    if (!this.#settings.enabled || this.#closed) return;
    this.#phase = "degraded";
    this.#checks = this.#checks.map((c) => (c.id === "route_published" ? check(c.id, "fail", "Tailscale Serve stopped; restarting") : c.id === "route_reachable" ? check(c.id, "skipped", "Waiting for the checks above") : c));
    this.#emit();
    this.#scheduleRestart();
  }

  #scheduleRestart(): void {
    if (this.#restartTimer !== null || this.#closed) return;
    const backoff = this.#o.backoffMs ?? BACKOFF_MS;
    const delay = backoff[Math.min(this.#restartAttempt, backoff.length - 1)]!;
    this.#restartAttempt += 1;
    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null;
      this.#kick();
    }, delay);
    this.#restartTimer.unref();
  }

  /** While on: every 30 s, which also catches a wake (the first tick after sleep) or a network change. */
  #ensureRecheck(): void {
    if (this.#recheck !== null) return;
    this.#recheck = setInterval(() => this.#kick(), this.#o.recheckMs ?? RECHECK_MS);
    this.#recheck.unref();
  }

  async #stopServe(): Promise<void> {
    const serve = this.#serve;
    this.#serve = null;
    if (serve !== null) await serve.stop().catch(() => {});
  }

  /** Stops Serve, closes WebSockets with 1001, closes the gateway. `off` also clears the recheck timer. */
  async #teardown(off: boolean): Promise<void> {
    if (this.#restartTimer !== null) clearTimeout(this.#restartTimer);
    this.#restartTimer = null;
    const running = this.#serve !== null || this.#gateway !== null;
    if (off && running) {
      this.#phase = "stopping";
      this.#emit();
    }
    await this.#stopServe();
    const gateway = this.#gateway;
    this.#gateway = null;
    this.#published = null;
    if (gateway !== null) await gateway.close();
    this.#keepAwake(false);
    if (off) {
      if (this.#recheck !== null) clearInterval(this.#recheck);
      this.#recheck = null;
      this.#phase = "off";
      this.#checks = [];
    }
  }

  /** `caffeinate -i -w <kairosd pid>`: it ends by itself if kairosd dies. */
  #keepAwake(on: boolean): void {
    if (on && this.#caffeinate === null) {
      // Only macOS has caffeinate; elsewhere the machine sleeps on its own power plan.
      if (this.#o.spawn === undefined && process.platform !== "darwin") {
        this.#o.trace("remote.keep_awake", { on: false, reason: `not available on ${process.platform}` });
        return;
      }
      const child = (this.#o.spawn ?? nodeSpawn)("/usr/bin/caffeinate", ["-i", "-w", String(this.#o.pid ?? process.pid)], { stdio: "ignore" });
      child.on("error", () => {});
      child.on("exit", () => {
        if (this.#caffeinate === child) this.#caffeinate = null;
      });
      this.#caffeinate = child;
      this.#o.trace("remote.keep_awake", { on: true });
    } else if (!on && this.#caffeinate !== null) {
      this.#caffeinate.kill();
      this.#caffeinate = null;
      this.#o.trace("remote.keep_awake", { on: false });
    }
  }

  #seen(deviceId: string): void {
    const last = this.#touched.get(deviceId) ?? 0;
    if (this.#now() - last < TOUCH_MS) return;
    this.#touched.set(deviceId, this.#now());
    void this.#o.store.touch(deviceId).catch(() => {});
  }

  async #runSweep(): Promise<void> {
    try {
      // A connected phone counts as used, even on a socket older than the idle window.
      for (const id of this.#gateway?.connectedDevices() ?? []) await this.#o.store.touch(id);
      const { revoked_devices } = await this.#o.store.sweep();
      for (const id of revoked_devices) this.#forget(id);
    } catch (error) {
      this.#o.trace("remote.sweep_failed", { message: (error as Error).message.slice(0, 300) });
    }
  }

  /** Revocation: drop the grant first, so every check after this sees it, then close live sockets. */
  #forget(deviceId: string): void {
    this.#devices.delete(deviceId);
    const closed = this.#o.ksp.closeDevice(deviceId);
    this.#o.trace("remote.device.revoked", { device: deviceId, closed });
  }

  // ---- KSP-facing operations (remote/register.ts) ----

  async configure(body: Record<string, unknown>, role: string): Promise<RemoteStatus & { receipt: object }> {
    const before = this.#settings;
    const { settings, receipt } = await this.#o.store.configure(body, role);
    this.#settings = settings;
    // A new port or owner rule while running: rebuild from the gateway up.
    if (this.#gateway !== null && (settings.https_port !== before.https_port || settings.owner_only !== before.owner_only)) {
      await this.#serial(() => this.#teardown(false));
      this.#phase = "starting";
    }
    if (this.#published !== null) this.#published = { ...this.#published, ownerOnly: settings.owner_only };
    if (settings.enabled && !before.enabled) this.#phase = "starting";
    if (!settings.enabled && before.enabled) this.#phase = this.#gateway !== null ? "stopping" : "off";
    if (settings.enabled || before.enabled) this.#kick();
    if (settings.keep_awake !== before.keep_awake && settings.enabled) this.#keepAwake(settings.keep_awake && this.#gateway !== null);
    this.#emit();
    return { ...this.status(), receipt };
  }

  /** The pair URL needs a published address; pairing while off or unreachable is refused with the reason. */
  pairOrigin(): string {
    if (!this.#settings.enabled) return failWith(kspError("E_REMOTE_OFF", "turn on remote access before pairing a device"));
    const url = this.#url();
    if (url === null || this.#gateway === null) {
      const failed = firstFailure(this.#checks);
      return failWith(kspError("E_TAILSCALE_UNAVAILABLE", failed?.summary ?? "remote access is still starting", { check: failed?.id ?? "route_published" }));
    }
    return url.replace(/\/$/, "");
  }

  async listView(includeRevoked: boolean): Promise<object> {
    const { devices, offers } = await this.#o.store.list(includeRevoked);
    const connected = this.#gateway?.connectedDevices() ?? new Set<string>();
    return { devices: devices.map((d) => deviceView(d, connected.has(d.device_id))), offers };
  }

  /**
   * KAI-306: a phone's settings record changed. `cause` update asks that phone to report, and its
   * answer carries the change; every cause makes an open Settings page read the record again. Other
   * phones never see it (remote/scope.ts).
   */
  deviceSettingsChanged(deviceId: string, cause: "update" | "report"): void {
    this.#o.ksp.broadcast("settings.device.changed", { device_id: deviceId, cause });
  }

  connected(deviceId: string): boolean {
    return this.#gateway?.connectedDevices().has(deviceId) ?? false;
  }

  /**
   * After device.update: the cache follows, so access and scope apply to live connections at
   * once. A changed access or project scope also closes the device's sockets with 4409 "grant
   * changed", so a connected phone reconnects, reads its new grant, and reloads at once; a
   * label change leaves them open (KAI-094 lane D round 3).
   */
  updated(device: DeviceRecord): void {
    if (device.revoked_at !== null) return;
    const before = this.#devices.get(device.device_id);
    this.#devices.set(device.device_id, device);
    if (before === undefined || !grantChanged(before, device)) return;
    const closed = this.#gateway?.closeDevice(device.device_id, CLOSE.grantChanged, "grant changed") ?? 0;
    this.#o.trace("remote.device.grant_changed", { device: device.device_id, access: device.access, closed });
  }

  revoked(deviceId: string): void {
    this.#forget(deviceId);
    this.#emit(true);
  }

  offerChanged(): void {
    this.#emit(true);
  }

  // ---- M21 peer transport (KAI-193 lane L2, remote/peer/service.ts) ----

  /** The peer service's gateway hooks; the gateway reads them on every request. */
  attachPeer(hooks: PeerGatewayHooks | null): void {
    this.#peer = hooks;
  }

  /** The origin this Mac's gateway answers at while published (`https://<dns>:<port>`), else null. */
  origin(): string | null {
    const p = this.#published;
    return p === null || this.#gateway === null ? null : `https://${p.dnsName}:${p.httpsPort}`;
  }

  /** Host_ids of peer Macs with a live inbound connection. */
  connectedPeers(): Set<string> {
    return this.#gateway?.connectedPeers() ?? new Set();
  }

  /**
   * Revocation or sync off: a peer Mac's inbound WebSockets close with 4401 and its KSP connections
   * end with E_DEVICE_REVOKED, at once. Returns how many closed.
   */
  closePeer(hostId: string): number {
    const id = peerSocketId(hostId);
    const ksp = this.#o.ksp.closeDevice(id);
    const sockets = this.#gateway?.closeDevice(id, CLOSE.revoked, "sync membership revoked") ?? 0;
    this.#o.trace("remote.peer.closed", { host: hostId, ksp, sockets });
    return Math.max(ksp, sockets);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#sweep !== null) clearInterval(this.#sweep);
    await this.#serial(() => this.#teardown(true));
  }
}
