// M21 section 8 (KAI-193 lane L5): how another Mac's mirrored records look in this host's lists.
// Every mirrored row carries `host`: the owner's host_id and label, whether the owner is connected
// now, when this host last heard from it, and the state the owner last sent with its time. A
// mirrored agent never carries a live status, runtime, or attach key of its own: the owner is the
// only host that may claim a live process (the M12 and Focus Queue rule M21 keeps).
import type { MirrorAgent, MirrorHost, MirrorSession } from "./queries.js";
import { THIS_HOST } from "@kairos/domain/host";
import { kspSessionState, type KspSessionState } from "@kairos/domain";

/** The owner tag on every mirrored row (identity.schema.json HostTag). */
export type HostTag = {
  host_id: string;
  label: string;
  online: boolean;
  /** When this host last heard from the owner (ISO-8601), or null. */
  last_seen: string | null;
  /** The owner's last-sent session state for the row, or null when it sent none. */
  state: string | null;
  /** When the owner's state was recorded here (ISO-8601). */
  state_at: string | null;
  /** Why actions on the row are off ("MacBook offline, last seen 14:02 UTC"), null while the owner is connected. */
  disabled_reason: string | null;
};

/** What this host knows about one other Mac right now. */
export type PeerHostState = { host_id: string; label: string; online: boolean; last_seen: string | null };

export const UNKNOWN_HOST_LABEL = `another ${THIS_HOST}`;

/** Merge the known hosts (peer_hosts and mirror owners) with the live links. */
export function hostStates(known: readonly MirrorHost[], online: readonly { hostId: string; label: string }[]): Map<string, PeerHostState> {
  const out = new Map<string, PeerHostState>();
  for (const host of known) if (!host.revoked) out.set(host.host_id, { host_id: host.host_id, label: host.label ?? UNKNOWN_HOST_LABEL, online: false, last_seen: host.last_seen });
  for (const peer of online) {
    const known = out.get(peer.hostId);
    out.set(peer.hostId, { host_id: peer.hostId, label: peer.label || known?.label || UNKNOWN_HOST_LABEL, online: true, last_seen: known?.last_seen ?? null });
  }
  return out;
}

/** "14:02 UTC" for a time today, else "2026-12-10 14:02 UTC": kairosd does not know the viewer's zone, clients restyle from last_seen. */
export function seenText(iso: string | null, now: Date): string {
  if (iso === null) return "never";
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "never";
  const time = at.toISOString().slice(11, 16);
  return at.toISOString().slice(0, 10) === now.toISOString().slice(0, 10) ? `${time} UTC` : `${at.toISOString().slice(0, 10)} ${time} UTC`;
}

export function offlineReason(host: PeerHostState, now: Date): string {
  return `${host.label} offline, last seen ${seenText(host.last_seen, now)}`;
}

export function tagFor(hostId: string, hosts: ReadonlyMap<string, PeerHostState>, state: { state: string | null; at: string | null }, now: Date): HostTag {
  const host = hosts.get(hostId) ?? { host_id: hostId, label: UNKNOWN_HOST_LABEL, online: false, last_seen: null };
  const lastSeen = host.last_seen ?? state.at;
  return {
    host_id: hostId, label: host.label, online: host.online, last_seen: lastSeen,
    state: state.state, state_at: state.at,
    disabled_reason: host.online ? null : offlineReason({ ...host, last_seen: lastSeen }, now),
  };
}

/** Runtime states that exist only while the owner's process is live (M8 section 6.2). */
const ACTIVE_STATES: ReadonlySet<string> = new Set(["running", "waiting_input", "waiting_approval", "blocked"]);

/**
 * The KSP SessionState of a mirrored session. Mirrors hold the owner's stored runtime state, and KSP
 * has no created, waiting_input, or sleeping. The mirror also has no exit record, so a completed or
 * failed session may have exited: it reads as exited, never as a live process.
 */
export function mirroredSessionState(session: { state: string; ended: string | null; terminating: boolean }): KspSessionState {
  return kspSessionState({ state: session.state, ended: session.ended, exit_json: null, terminating: session.terminating ? 1 : 0 }, ACTIVE_STATES.has(session.state));
}

/** A spawned session the owner still runs: its terminal can be relayed while the owner is online. */
const attachableState = (session: { state: string; ended: string | null }): boolean =>
  session.ended === null && (session.state === "starting" || ACTIVE_STATES.has(session.state));

/**
 * A mirrored agent as an AgentView row: the owner's labels and activity, no live status.
 * `relaying`: this Mac's terminal relay is wired (relay.ts). Then a live session of an online owner
 * reports its runtime key, so the pane attaches through this kairosd to the owner; otherwise the
 * runtime is null and the pane shows the owner's last state instead of a terminal.
 */
export function agentView(agent: MirrorAgent, hosts: ReadonlyMap<string, PeerHostState>, now: Date, relaying = false): Record<string, unknown> {
  const session = agent.session;
  const attachable = relaying && hosts.get(agent.host_id)?.online === true && session !== null && attachableState(session);
  return {
    agent_id: agent.agent_id, task_id: agent.task_id, provider: agent.provider, provider_session_id: agent.provider_session_id,
    runtime: attachable ? { session_id: session.session_id, runtime_epoch: session.runtime_epoch } : null,
    title: agent.title, description: agent.description, revision: agent.revision,
    cli: agent.cli, model: agent.model, effort: agent.effort, activity: agent.activity, activity_at: agent.activity_at,
    resolution: agent.resolution, resolved_at: agent.resolved_at,
    // KAI-236: no role_notice; only the Mac that runs the agent knows what it has been told.
    role: agent.role, role_source: agent.role_source,
    status: null, status_runtime: null, attention: [], latest_completion: null,
    host: tagFor(agent.host_id, hosts, { state: agent.session?.state ?? null, at: agent.session?.at ?? agent.heard_at }, now),
  };
}

/** session.list's order key, the same one kairosd uses for its own sessions. */
export const sessionOrder = (s: { session_id: string; runtime_epoch: number }): string => `${s.session_id}\u0000${String(s.runtime_epoch).padStart(10, "0")}`;

/** A mirrored session as a SessionView: the owner's last state, no stream (fidelity none, no head, no lease). */
export function sessionView(session: MirrorSession, hosts: ReadonlyMap<string, PeerHostState>, now: Date): Record<string, unknown> {
  return {
    session_id: session.session_id, runtime_epoch: session.runtime_epoch,
    cols: 80, rows: 24,
    state: mirroredSessionState(session), head_seq: null, fidelity: "none", lease_gen: null, exit: null, remediation: null,
    task_id: session.task_id, agent_id: session.agent_id,
    host: tagFor(session.host_id, hosts, { state: session.state, at: session.updated_at ?? session.heard_at }, now),
  };
}

/** A mirrored attention record keeps its shape; `host_id` becomes the `host` tag. */
export function attentionView(record: Record<string, unknown>, hosts: ReadonlyMap<string, PeerHostState>, now: Date): Record<string, unknown> {
  const { host_id: hostId, ...rest } = record;
  return { ...rest, host: tagFor(String(hostId), hosts, { state: null, at: typeof rest["updated_at"] === "string" ? rest["updated_at"] : null }, now) };
}

/**
 * Merge two lists that are each sorted by `key` and each start after the same cursor position into
 * the first `limit` rows of their union. `more` is true when either source said it has more.
 */
export function mergePage<T>(local: readonly T[], mirrored: readonly T[], key: (row: T) => string, limit: number, localMore: boolean): { page: T[]; more: boolean } {
  const all = [...local, ...mirrored].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { page: all.slice(0, limit), more: all.length > limit || localMore };
}
