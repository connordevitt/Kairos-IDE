// M21 section 8 (KAI-193 lane L5): agents on another Mac, in this host's lists and actions.
//
// Lists. task.get's agents and attention, agent.get, session.list, and attention.list add the
// other Macs' rows from L1's `peer_*` mirrors, each tagged with `host` (view.ts). This host's own
// rows keep their exact shape. task.list needs no union: tasks are a shared table, so another
// Mac's tasks are already this host's rows. Reading a mirror never fails a list: a mirror error
// leaves the list as this host alone.
//
// Actions. Rows that act on a mirrored record go to its owner (forward.ts). New Task's launch on
// another Mac calls `owner.request` (owner.schema.json) with the target host, so the renderer and
// the phone keep their one connection to this kairosd.
//
// Scope. A phone paired for some projects sees a mirrored record only in those projects:
// `peerAwareResolver` finds a mirrored record's project through its (shared) task.
import { kspError, kspRegistry } from "@kairos/ksp/ksp";
import { failWith, KspFailure, type HandlerRegistry } from "../ksp/handlers.js";
import { decodeCursor, encodeCursor } from "../ksp/identity.js";
import type { ProjectResolver, Ref } from "../remote/scope.js";
import type { PeerInstallState, PeerLaunchSource, PeerLaunchTarget } from "../launch-devices.js";
import { PeerTerminalRelay } from "./relay.js";
import { installForwarding, registerOwnerAgentUpdate, servePeers, NO_PEER_LINKS, OWNER_REQUEST_TYPES, sendToOwner, type OwnedRef, type OwnerRouter, type PeerLinksLike } from "./forward.js";
import type { MirrorAgent, MirrorHost, MirrorSession } from "./queries.js";
import { agentView, attentionView, hostStates, mergePage, sessionOrder, sessionView, type PeerHostState } from "./view.js";

export { NO_PEER_LINKS, type PeerLinksLike, type PeerHandleLike, type RelayFrame } from "./forward.js";
export { PeerTerminalRelay, RELAYED_EVENTS, type TerminalSink } from "./relay.js";
export { type HostTag } from "./view.js";

/** The storage module that serves the mirror reads (queries.ts); kairosd adds it to handlerModules. */
export const PEER_AGENTS_QUERY_MODULE = new URL("./queries.js", import.meta.url).href;

export interface MirrorReader {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export type PeerAgentsOptions = {
  /** The storage reader once storage is open; null before (lists then answer with this host alone). */
  storage: () => MirrorReader | null;
  /** L2's links once wired; NO_PEER_LINKS while sync is off. */
  links?: () => PeerLinksLike;
  /** KAI-343: handles install.status / install.drain for SSH-linked headless nodes without a canonical checkout. */
  headlessUpdate?: {
    status(hostId: string, remote: unknown): Promise<object | null>;
    drain(hostId: string, expected: string): Promise<object | null>;
  };
  now?: () => Date;
  trace?: (event: string, detail: Record<string, unknown>) => void;
};

/** How long New Task waits for a peer's `sync.status` before it reports the peer's projects unknown. */
export const INSTALL_READ_TIMEOUT_MS = 3_000;

/**
 * A peer's own `sync.status` answer (L1) read for one project. Accepted shapes, so the Device box
 * does not depend on field order: `projects: [{ project_id, state | installed | repositories_cloned }]`
 * or `subscribed_projects: [project_id]`. Unknown shapes read as "unknown", never as installed.
 * KAI-193 L6: L1's answer as built (sync.schema.json) is `projects: [{ project_id, cells: [{ host_id,
 * state }] }]` with `host.subscriptions`; the peer's own cell (its `host_id`) says whether it keeps
 * the project ("not_here", "data_only", or kept), else its subscriptions do.
 */
export function installStateOf(status: unknown, projectId: string): PeerInstallState {
  if (typeof status !== "object" || status === null) return "unknown";
  const s = status as Record<string, unknown>;
  const projects = Array.isArray(s["projects"]) ? s["projects"] as Record<string, unknown>[] : null;
  const host = typeof s["host"] === "object" && s["host"] !== null ? s["host"] as Record<string, unknown> : null;
  const selfId = typeof s["host_id"] === "string" ? s["host_id"] : typeof host?.["host_id"] === "string" ? host["host_id"] : null;
  const own = projects?.find((p) => typeof p === "object" && p !== null && p["project_id"] === projectId);
  const cells = Array.isArray(own?.["cells"]) ? own["cells"] as Record<string, unknown>[] : null;
  if (own !== undefined && own["state"] === undefined && own["installed"] === undefined && cells !== null && selfId !== null) {
    const cell = cells.find((c) => typeof c === "object" && c !== null && c["host_id"] === selfId);
    if (cell !== undefined && typeof cell["state"] === "string") {
      return cell["state"] === "not_here" ? "not_installed" : cell["state"] === "data_only" ? "data_only" : "installed";
    }
  }
  if (own?.["state"] === undefined && own?.["installed"] === undefined && Array.isArray(host?.["subscriptions"])) {
    return (host["subscriptions"] as unknown[]).includes(projectId) ? "installed" : "not_installed";
  }
  if (projects !== null) {
    const row = own;
    if (row === undefined) return "not_installed";
    const state = row["state"];
    if (state === "data_only" || row["repositories_cloned"] === false) return "data_only";
    if (state === "not_installed" || state === "not_on_device" || row["installed"] === false) return "not_installed";
    if (row["installed"] === true || typeof state === "string") return "installed";
    return "unknown";
  }
  if (Array.isArray(s["subscribed_projects"])) return (s["subscribed_projects"] as unknown[]).includes(projectId) ? "installed" : "not_installed";
  return "unknown";
}

export class PeerAgents implements OwnerRouter, PeerLaunchSource {
  readonly #options: PeerAgentsOptions;
  /** The live terminal of another Mac's sessions; the daemon gives it its frame writer. */
  readonly relay: PeerTerminalRelay;
  constructor(options: PeerAgentsOptions) {
    this.#options = options;
    this.relay = new PeerTerminalRelay(this, (event, detail) => options.trace?.(event, detail as Record<string, unknown>));
  }

  get links(): PeerLinksLike {
    return this.#options.links?.() ?? NO_PEER_LINKS;
  }
  now(): Date {
    return this.#options.now?.() ?? new Date();
  }

  async #query<T>(name: string, params: unknown, fallback: T): Promise<T> {
    const storage = this.#options.storage();
    if (storage === null) return fallback;
    try {
      return await storage.query<T>(name, params);
    } catch (error) {
      this.#options.trace?.("peer_agents.read_failed", { query: name, message: String((error as Error)?.message ?? error).slice(0, 300) });
      return fallback;
    }
  }

  /**
   * The mirrored rows this host can send: each one passes the wire schema of the list it joins. One
   * refused row would fail the whole answer (E_INTERNAL), this host's own rows included, so it is
   * left out and traced. Another Mac's rows can come from a newer Kairos.
   */
  #sendable(rows: Record<string, unknown>[], type: "session.list" | "agent.get", idField: "session_id" | "agent_id"): Record<string, unknown>[] {
    const registry = kspRegistry();
    return rows.filter((row) => {
      const violation = registry.validateBody(type, "response", type === "agent.get" ? { agent: row } : { sessions: [row], next_cursor: null });
      if (violation !== null) this.#options.trace?.("peer_agents.row_refused", { type, id: row[idField], host_id: (row["host"] as { host_id?: unknown } | undefined)?.host_id, pointer: violation.pointer, keyword: violation.keyword });
      return violation === null;
    });
  }

  async hosts(): Promise<Map<string, PeerHostState>> {
    const known = await this.#query<MirrorHost[]>("peer_agents.hosts", {}, []);
    return hostStates(known, this.links.peers());
  }

  async ownerOf(ref: OwnedRef): Promise<string | null> {
    if (!/^[0-9a-f-]{36}$/.test(ref.id)) return null;
    const found = await this.#query<{ host_id: string } | null>("peer_agents.owner", { kind: ref.kind, id: ref.id }, null);
    return found?.host_id ?? null;
  }

  async taskAgents(taskId: string): Promise<{ agents: Record<string, unknown>[]; attention: Record<string, unknown>[] }> {
    const [agents, attention] = await Promise.all([
      this.#query<MirrorAgent[]>("peer_agents.of_task", { task_id: taskId }, []),
      this.#query<Record<string, unknown>[]>("peer_agents.task_attention", { task_id: taskId }, []),
    ]);
    if (agents.length === 0 && attention.length === 0) return { agents: [], attention: [] };
    const hosts = await this.hosts();
    const now = this.now();
    return { agents: this.#sendable(agents.map((a) => agentView(a, hosts, now, this.relay.active)), "agent.get", "agent_id"), attention: attention.map((r) => attentionView(r, hosts, now)) };
  }

  async agent(agentId: string): Promise<Record<string, unknown> | null> {
    const agent = await this.#query<MirrorAgent | null>("peer_agents.agent", { agent_id: agentId }, null);
    if (agent === null) return null;
    return this.#sendable([agentView(agent, await this.hosts(), this.now(), this.relay.active)], "agent.get", "agent_id")[0] ?? null;
  }

  async sessions(taskId: string | null, states: unknown): Promise<Record<string, unknown>[]> {
    const rows = await this.#query<MirrorSession[]>("peer_agents.sessions", { task_id: taskId }, []);
    if (rows.length === 0) return [];
    const hosts = await this.hosts();
    const now = this.now();
    const wanted = Array.isArray(states) && states.length > 0 ? new Set<unknown>(states) : null;
    const views = rows.map((s) => sessionView(s, hosts, now)).filter((v) => wanted === null || wanted.has(v["state"]));
    return this.#sendable(views, "session.list", "session_id");
  }

  async hostAttention(after: { raised_at: number; attention_id: string } | null, limit: number): Promise<Record<string, unknown>[]> {
    const rows = await this.#query<Record<string, unknown>[]>("peer_agents.host_attention", { after, limit }, []);
    if (rows.length === 0) return [];
    const hosts = await this.hosts();
    const now = this.now();
    return rows.map((r) => attentionView(r, hosts, now));
  }

  /** New Task's Device box: every known peer, whether it is connected, and whether it has the project. */
  async targets(projectId: string | null): Promise<{ targets: PeerLaunchTarget[]; projectName: string | null }> {
    const hosts = await this.hosts();
    if (hosts.size === 0) return { targets: [], projectName: null };
    const linked = new Map(this.links.peers().map((p) => [p.hostId, p]));
    const projectName = projectId === null ? null
      : (await this.#query<{ project_id: string; name: string }[]>("project.list", { after: null, limit: 1_000 }, [])).find((p) => p.project_id === projectId)?.name ?? null;
    const targets = await Promise.all([...hosts.values()].map(async (host): Promise<PeerLaunchTarget> => {
      const peer = linked.get(host.host_id);
      const dnsName = (peer as { dnsName?: unknown } | undefined)?.dnsName;
      let install: PeerInstallState = "unknown";
      if (peer !== undefined && projectId !== null) {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), INSTALL_READ_TIMEOUT_MS); timer.unref?.(); });
        const status = await Promise.race([peer.request<unknown>("sync.status", {}).catch(() => null), timeout]).finally(() => clearTimeout(timer));
        install = installStateOf(status, projectId);
      }
      return { host_id: host.host_id, label: host.label, dns_name: typeof dnsName === "string" ? dnsName : null, online: peer !== undefined, install };
    }));
    return { targets, projectName };
  }

  async projectsOf(refs: readonly Ref[]): Promise<(string | null)[]> {
    return this.#query<(string | null)[]>("peer_agents.projects_of", { refs }, refs.map(() => null));
  }

  get headlessUpdate(): PeerAgentsOptions["headlessUpdate"] {
    return this.#options.headlessUpdate;
  }
}

const attentionPosition = (r: Record<string, unknown>): string => `${Date.parse(String(r["raised_at"]))}:${String(r["attention_id"])}`;
/** Sortable form of an attention.list position: zero-padded ms, then the ID. */
const attentionSortKey = (r: Record<string, unknown>): string => `${String(Date.parse(String(r["raised_at"]))).padStart(16, "0")}:${String(r["attention_id"])}`;
function attentionCursor(cursor: unknown): { raised_at: number; attention_id: string } | null {
  if (typeof cursor !== "string") return null;
  const match = /^(\d+):([0-9a-f-]{36})$/.exec(decodeCursor(cursor) ?? "");
  return match === null ? null : { raised_at: Number(match[1]), attention_id: match[2]! };
}

/** Adds the mirrors to the list handlers and the owner forwarding to the action handlers. */
export function installPeerAgents(handlers: HandlerRegistry, peers: PeerAgents): void {
  handlers.wrap("task.get", (inner) => async (request, body) => {
    const answer = await inner(request, body) as { task: Record<string, unknown> };
    const taskId = answer.task["task_id"];
    if (typeof taskId !== "string") return answer;
    const mirrored = await peers.taskAgents(taskId);
    if (mirrored.agents.length === 0 && mirrored.attention.length === 0) return answer;
    const task = answer.task;
    return { ...answer, task: {
      ...task,
      agents: [...((task["agents"] as unknown[] | undefined) ?? []), ...mirrored.agents],
      attention: [...((task["attention"] as unknown[] | undefined) ?? []), ...mirrored.attention],
    } };
  });
  handlers.wrap("agent.get", (inner) => async (request, body) => {
    try {
      return await inner(request, body);
    } catch (error) {
      if (!(error instanceof KspFailure) || error.error.code !== "E_NOT_FOUND" || typeof body["agent_id"] !== "string") throw error;
      const agent = await peers.agent(body["agent_id"]);
      if (agent === null) throw error;
      return { agent };
    }
  });
  handlers.wrap("session.list", (inner) => async (request, body) => {
    const answer = await inner(request, body) as { sessions: Record<string, unknown>[]; next_cursor: string | null };
    if (request.role === "hook") return answer;
    const after = typeof body["cursor"] === "string" ? decodeCursor(body["cursor"]) : null;
    const limit = typeof body["limit"] === "number" ? body["limit"] : 500;
    const mirrored = (await peers.sessions(typeof body["task_id"] === "string" ? body["task_id"] : null, body["states"]))
      .filter((s) => after === null || sessionOrder(s as { session_id: string; runtime_epoch: number }) > after);
    if (mirrored.length === 0) return answer;
    const key = (s: Record<string, unknown>) => sessionOrder(s as { session_id: string; runtime_epoch: number });
    const { page, more } = mergePage(answer.sessions, mirrored, key, limit, answer.next_cursor !== null);
    return { sessions: page, next_cursor: more && page.length > 0 ? encodeCursor(key(page.at(-1)!)) : null };
  });
  handlers.wrap("attention.list", (inner) => async (request, body) => {
    const answer = await inner(request, body) as { records: Record<string, unknown>[]; next_cursor: string | null };
    const limit = Number.isSafeInteger(body["limit"]) ? body["limit"] as number : 500;
    const mirrored = await peers.hostAttention(attentionCursor(body["cursor"]), limit + 1);
    if (mirrored.length === 0) return answer;
    const { page, more } = mergePage(answer.records, mirrored, attentionSortKey, limit, answer.next_cursor !== null);
    return { records: page, next_cursor: more && page.length > 0 ? encodeCursor(attentionPosition(page.at(-1)!)) : null };
  });
  // The owner side first (inner), then forwarding around it, which never re-forwards a peer's request.
  servePeers(handlers);
  installForwarding(handlers, peers);
  registerOwnerAgentUpdate(handlers);
  // owner.request: one call this host makes for its client on another Mac (New Task's placed launch).
  handlers.register("owner.request", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "owner.request needs a compatible writable connection"));
    if ((request.role as string) === "peer") return failWith(kspError("E_ROLE_FORBIDDEN", "a peer sends its request to the owner directly"));
    const type = body["type"];
    const hostId = body["host_id"];
    const inner = body["body"];
    if (typeof type !== "string" || !OWNER_REQUEST_TYPES.has(type)) return failWith(kspError("E_INVALID_ARGUMENT", `owner.request serves ${[...OWNER_REQUEST_TYPES].join(", ")}`));
    if (typeof hostId !== "string" || typeof inner !== "object" || inner === null || Array.isArray(inner)) return failWith(kspError("E_INVALID_ARGUMENT", "owner.request needs host_id and an object body"));
    const bodyObj = inner as Record<string, unknown>;
    if (type === "install.status" && peers.headlessUpdate !== undefined) {
      let remote: unknown = null;
      try {
        remote = await sendToOwner(peers, hostId, type, bodyObj);
      } catch (error) {
        const overridden = await peers.headlessUpdate.status(hostId, null);
        if (overridden !== null) return overridden;
        throw error;
      }
      const overridden = await peers.headlessUpdate.status(hostId, remote);
      return overridden ?? (remote as object);
    }
    if (type === "install.drain" && peers.headlessUpdate !== undefined && typeof bodyObj["expected"] === "string") {
      const handled = await peers.headlessUpdate.drain(hostId, bodyObj["expected"]);
      if (handled !== null) return handled;
    }
    return sendToOwner(peers, hostId, type, bodyObj);
  }, { serial: true });
}

/** M12 scope over mirrors: a ref the local tables do not know is looked up in the mirrors. */
export function peerAwareResolver(base: ProjectResolver, peers: PeerAgents): ProjectResolver {
  const MIRRORED = new Set(["agent", "session", "attention", "schedule"]);
  return {
    async projectsOf(refs) {
      const local = await base.projectsOf(refs);
      const missing = refs.map((ref, i) => ({ ref, i })).filter(({ ref, i }) => local[i] === null && MIRRORED.has(ref.kind));
      if (missing.length === 0) return local;
      const found = await peers.projectsOf(missing.map(({ ref }) => ref));
      const out = [...local];
      missing.forEach(({ i }, j) => { out[i] = found[j] ?? null; });
      return out;
    },
  };
}
