// M21 section 8 (KAI-193 lane L5): requests about another Mac's records go to the owner host.
// kairosd proxies them, so the desktop and the phone keep one connection: a handler that names a
// mirrored agent, session, attention item, or schedule sends the same KSP request over the owner's
// PeerHandle (L2), and the owner enforces it at operate level as it would for its own phone. When
// the owner is not connected the action fails at once with E_OWNER_UNAVAILABLE and the reason
// ("MacBook offline, last seen 14:02 UTC"), never a retry loop. A request that arrived from a peer
// is never forwarded again, so two hosts can never bounce one request between them.
import { kspError, kspRegistry, type KspErr } from "@kairos/ksp/ksp";
import { failWith, KspFailure, type Handler, type HandlerRegistry, type RemoteGrant, type RequestContext } from "../ksp/handlers.js";
import type { PeerLinks } from "../remote/peer/contract.js";
import { offlineReason, type PeerHostState } from "./view.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

/** The part of L2's PeerHandle (remote/peer/contract.ts) this lane calls. */
export interface PeerHandleLike {
  hostId: string;
  label: string;
  request<T>(type: string, body: unknown): Promise<T>;
  /** The terminal relay's part (L2 8ea821cc); optional so tests and older handles still fit. */
  onPush?(type: string, cb: (body: unknown) => void): () => void;
  onBinary?(cb: (frame: RelayFrame) => void): () => void;
  input?(key: { session_id: string; runtime_epoch: number }, inputSeq: number, leaseGen: number, payload: Uint8Array | string): void;
  /** A KSP event to the peer (terminal.ack); used when L2's handle offers it. */
  event?(type: string, body: object): void;
  /** Settles when the link closes (L2); the relay then resyncs its viewers. */
  readonly closed?: Promise<void>;
}
/** One terminal frame from the owner (L2's PeerBinaryFrame). */
export type RelayFrame = { readonly kind: "output" | "snapshot_chunk"; readonly sessionId: string; readonly runtimeEpoch: number; readonly position: number; readonly payload: Uint8Array };
/** The part of L2's PeerLinks this lane reads: the owners connected now. */
export interface PeerLinksLike {
  peers(): PeerHandleLike[];
}
// L2's real links satisfy these (a compile-time check, so a seam change shows up here).
const _linksFit = (links: PeerLinks): PeerLinksLike => links;
void _linksFit;

/** Sync off, or L2 not wired yet: no other Mac is connected. */
export const NO_PEER_LINKS: PeerLinksLike = { peers: () => [] };

export type OwnedKind = "agent" | "session" | "attention" | "schedule";
export type OwnedRef = { kind: OwnedKind; id: string };

/** Which record a request names, for the rows that act on another Mac's record (section 8). */
export function ownedTarget(type: string, body: Record<string, unknown>): OwnedRef | null {
  const s = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const ref = (kind: OwnedKind, v: unknown): OwnedRef | null => (s(v) === null ? null : { kind, id: s(v)! });
  switch (type) {
    case "agent.update": // rename, resolve, reopen (KAI-125)
    case "agent.activity":
      return ref("agent", body["agent_id"]);
    case "attention.set":
    case "attention.notice_file":
      return ref("attention", body["attention_id"]);
    case "session.terminate":
    case "session.resume":
    case "session.attach":
    case "terminal.snapshot":
    case "terminal.resize":
    case "lease.acquire":
      return ref("session", body["session_id"]);
    case "schedule.add": { // `kairos agent message`: a resume prompt to an existing agent.
      const schedule = (body["schedule"] ?? {}) as Record<string, unknown>;
      return schedule["action"] === "resume" ? ref("agent", schedule["agent_id"]) : null;
    }
    case "schedule.cancel":
    case "schedule.retime":
      return ref("schedule", body["schedule_id"]);
    default:
      return null;
  }
}

/** The forwarded rows: every type `ownedTarget` names. */
export const FORWARDED_TYPES = [
  "agent.update", "agent.activity", "attention.set", "attention.notice_file",
  "session.terminate", "session.resume", "session.attach", "terminal.snapshot", "terminal.resize", "lease.acquire",
  "schedule.add", "schedule.cancel", "schedule.retime",
] as const;

/**
 * Terminal rows stream byte frames after their answer, so they go through the live relay (relay.ts)
 * once the daemon has wired it; without it they answer relay_unavailable with the reason instead of
 * a blank terminal.
 */
export const TERMINAL_TYPES: ReadonlySet<string> = new Set(["session.attach", "terminal.snapshot", "terminal.resize", "lease.acquire"]);

/** `owner.request`'s allowed types: New Task's launch on another device, that device's Settings (KAI-306), and its update/drain controls (KAI-343). */
export const OWNER_REQUEST_TYPES: ReadonlySet<string> = new Set(["session.create", "task.update", "prompt.record", "task.get", "agent.get", "settings.get", "settings.update", "install.status", "install.drain"]);

export interface OwnerRouter {
  /** The owner of a mirrored record, or null when the record is this host's own (or unknown). */
  ownerOf(ref: OwnedRef): Promise<string | null>;
  /** What this host knows about every other Mac now (label, online, last seen). */
  hosts(): Promise<Map<string, PeerHostState>>;
  links: PeerLinksLike;
  now(): Date;
  /** The live terminal relay, once the daemon wired its frame writer (relay.ts). */
  relay?: { readonly active: boolean; request(type: string, socket: import("node:net").Socket, body: Record<string, unknown>, hostId: string): Promise<object> };
}

const unavailable = (host: PeerHostState, reason: "offline" | "relay_unavailable", message: string): KspErr =>
  kspError("E_OWNER_UNAVAILABLE", message, { reason, host_id: host.host_id, label: host.label });

/** An owner's refusal keeps its code; anything that is not a KSP error means the link dropped. */
function asOwnerError(error: unknown, host: PeerHostState, now: Date): KspErr {
  if (error instanceof KspFailure) return error.error;
  const e = error as Partial<KspErr> | null;
  if (e !== null && typeof e === "object" && typeof e.code === "string" && typeof e.message === "string") {
    return { code: e.code, message: e.message, retryable: e.retryable === true, ...(e.details === undefined ? {} : { details: e.details }) };
  }
  return unavailable({ ...host, last_seen: now.toISOString() }, "offline", `Lost the connection to ${host.label} while it answered`);
}

/**
 * Sends one request to a host's kairosd with the peer-callable row itself (`servePeers` on the owner),
 * so it answers with that row's response or its refusal.
 */
export async function sendToOwner(router: OwnerRouter, hostId: string, type: string, body: Record<string, unknown>): Promise<object> {
  const hosts = await router.hosts();
  const now = router.now();
  const peer = router.links.peers().find((p) => p.hostId === hostId);
  const host = hosts.get(hostId) ?? { host_id: hostId, label: peer?.label ?? `another ${THIS_HOST}`, online: peer !== undefined, last_seen: null };
  if (peer === undefined) return failWith(unavailable(host, "offline", offlineReason(host, now)));
  try {
    // agent.update has remote_access null, so it is not peer-callable; a peer renames, resolves, or
    // reopens through its own peer-only row (orchestrator decision (a), 2026-12-11).
    if (type === "agent.update") return await peer.request<object>("owner.agent_update", body);
    return await peer.request<object>(type, body);
  } catch (error) {
    return failWith(asOwnerError(error, host, now));
  }
}

/** Wraps one handler: a request naming another Mac's record goes to that Mac; others run here. */
export function forwarding(type: string, router: OwnerRouter): (inner: Handler) => Handler {
  return (inner) => async (request: RequestContext, body: Record<string, unknown>) => {
    // A peer's request is always about this host's own records (or refused here); never re-forward.
    if ((request.role as string) === "peer") return inner(request, body);
    const target = ownedTarget(type, body);
    if (target === null) return inner(request, body);
    const owner = await router.ownerOf(target);
    if (owner === null) return inner(request, body);
    // Only the agent sets its own status line, on the Mac that runs it (orchestrator, 2026-12-11).
    if (type === "agent.activity") return failWith(kspError("E_ROLE_FORBIDDEN", `This agent runs on another ${THIS_HOST}; only the agent sets its status line there`));
    if (TERMINAL_TYPES.has(type)) {
      const hosts = await router.hosts();
      const host = hosts.get(owner) ?? { host_id: owner, label: `another ${THIS_HOST}`, online: false, last_seen: null };
      if (!router.links.peers().some((p) => p.hostId === owner)) return failWith(unavailable(host, "offline", offlineReason(host, router.now())));
      if (router.relay?.active === true && request.socket != null) return router.relay.request(type, request.socket, body, owner);
      return failWith(unavailable(host, "relay_unavailable", `This agent runs on ${host.label}; open its terminal on ${host.label} until this ${THIS_HOST} can relay it`));
    }
    return sendToOwner(router, owner, type, body);
  };
}

export function installForwarding(handlers: HandlerRegistry, router: OwnerRouter): void {
  for (const type of FORWARDED_TYPES) if (handlers.get(type) !== undefined) handlers.wrap(type, forwarding(type, router));
}

/** The grant a peer's request runs under: the same user, all projects, operate (M12's top level). */
export const PEER_GRANT: RemoteGrant = { device_id: "peer", label: `another of your ${THIS_HOST_PLURAL}`, access: "operate", project_scope: "all" };

/**
 * The rows another of the user's Macs may call here: `"peer": true` in messages.json (orchestrator
 * decision, 2026-12-11; peer-agents.test checks the two lists match). owner.agent_update is served by
 * its own handler below.
 */
export const PEER_SERVED_TYPES: ReadonlySet<string> = new Set([
  "task.get", "agent.get", "task.update", "session.create", "prompt.record",
  "attention.set", "attention.notice_file", "session.terminate", "session.resume",
  "schedule.add", "schedule.cancel", "schedule.retime",
  "session.attach", "terminal.snapshot", "terminal.resize", "lease.acquire",
  "settings.get", "settings.update", // KAI-306: Settings on another device.
  "install.status", "install.drain", // KAI-343: drain and update controls across devices.
]);

/**
 * The owner side: a peer's request to a peer-callable row runs as an M12 remote device at operate
 * level for every project, so each handler's own remote rules apply (for example, task.update may
 * not close a task). Installed inside the forwarding wrapper, which never re-forwards a peer's request.
 */
export function servePeers(handlers: HandlerRegistry): void {
  for (const type of PEER_SERVED_TYPES) {
    if (handlers.get(type) === undefined) continue;
    handlers.wrap(type, (inner) => (request, body) => ((request.role as string) === "peer" ? inner({ ...request, role: "remote", remote: PEER_GRANT }, body) : inner(request, body)));
  }
}

/**
 * The owner side of `owner.agent_update` (orchestrator decision (a), 2026-12-11): another of the user's
 * Macs renames, describes, resolves, or reopens an agent this Mac runs. Served only on role peer; the
 * body is checked against agent.update's schema and then runs agent.update's own handler as the
 * desktop would, with its revision check. Phones never reach it: the row's remote_access is null.
 */
export function registerOwnerAgentUpdate(handlers: HandlerRegistry, registry: ReturnType<typeof kspRegistry> = kspRegistry()): void {
  handlers.register("owner.agent_update", async (request, body) => {
    if ((request.role as string) !== "peer") return failWith(kspError("E_ROLE_FORBIDDEN", `owner.agent_update is served only to another of your ${THIS_HOST_PLURAL}`));
    const violation = registry.validateBody("agent.update", "request", body);
    if (violation !== null) return failWith(kspError("E_SCHEMA", "agent.update body does not match its schema", { pointer: violation.pointer, keyword: violation.keyword }));
    const entry = handlers.get("agent.update");
    if (entry === undefined) return failWith(kspError("E_UNKNOWN_TYPE", `this ${THIS_HOST} does not serve agent.update`));
    return entry.handler({ ...request, role: "desktop", remote: null }, body);
  }, { serial: true });
}
