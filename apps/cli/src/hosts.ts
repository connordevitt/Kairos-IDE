// KAI-193 lane L6 (M21 section 8): the CLI across the user's Macs. The CLI always talks to this
// Mac's kairosd. kairosd adds other Macs' agents, sessions and attention to its lists (each such
// row carries `host`, owner.schema.json HostTag) and forwards actions on them to the Mac that runs
// them. This file renders that tag, resolves `--host <host_id|label|this>` against `peer.list`'s
// members, puts E_OWNER_UNAVAILABLE in plain words, and counts each Mac's live agents and open
// attention for `kairos peer list`.
import { inputHash } from "@kairos/ksp/ksp";
import { UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import { KspRequestError } from "./errors.js";
import type { RunResult } from "./runner.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

export const ACROSS_MACS_HELP = `Across your ${THIS_HOST_PLURAL} (M21): the CLI always talks to this ${THIS_HOST}'s kairosd, and kairosd forwards to the
${THIS_HOST} that runs an agent. Lists show another ${THIS_HOST}'s agents and sessions with that ${THIS_HOST} ("on Mac Mini",
or "Mac Mini offline, last seen 14:02 UTC"); --host <host_id|label|this> on session list keeps one
${THIS_HOST}'s rows. agent message, agent update, session attach, terminate and resume work on another
${THIS_HOST}'s agent the same way; while that ${THIS_HOST} is offline they send nothing and exit 1 with the reason.
session create --task <id|key> --provider <name> --host <host_id|label> launches on that ${THIS_HOST}, which
needs the project installed (Settings > Devices). kairos peer list shows each ${THIS_HOST}'s live agents
and open attention.`;

/** owner.schema.json HostTag: on a row this Mac mirrors from another Mac. Absent on this Mac's own rows. */
export type HostTag = {
  host_id: string;
  label: string;
  online: boolean;
  last_seen: string | null;
  state: string | null;
  state_at: string | null;
  disabled_reason: string | null;
};

/** The row's owner tag, or null for this Mac's own row. */
export function hostOf(row: Record<string, unknown> | null | undefined): HostTag | null {
  const tag = row?.["host"];
  if (typeof tag !== "object" || tag === null) return null;
  const t = tag as Record<string, unknown>;
  if (typeof t["host_id"] !== "string") return null;
  const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return {
    host_id: t["host_id"], label: text(t["label"]) ?? `another ${THIS_HOST}`, online: t["online"] === true,
    last_seen: text(t["last_seen"]), state: text(t["state"]), state_at: text(t["state_at"]), disabled_reason: text(t["disabled_reason"]),
  };
}

/** "14:02 UTC" today, else "2026-12-10 14:02 UTC" (kairosd's own style for the offline reason). */
export function seenText(iso: string | null, now: number): string {
  if (iso === null) return "never";
  const at = new Date(iso);
  if (!Number.isFinite(at.getTime())) return "never";
  const stamp = at.toISOString();
  return stamp.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? `${stamp.slice(11, 16)} UTC` : `${stamp.slice(0, 10)} ${stamp.slice(11, 16)} UTC`;
}

/** "on Mac Mini" while the owner is connected, else kairosd's reason ("Mac Mini offline, last seen 14:02 UTC"). */
export function hostText(tag: HostTag, now: number): string {
  if (tag.online) return `on ${tag.label}`;
  return tag.disabled_reason ?? `${tag.label} offline, last seen ${seenText(tag.last_seen, now)}`;
}

/** What the owner last reported for a mirrored row: "running (Mac Mini's last report, 14:05 UTC)". */
export function reportedState(tag: HostTag, fallback: string | null, now: number): string {
  const state = tag.state ?? fallback;
  if (state === null) return `no report from ${tag.label} yet`;
  return `${state} (${tag.label}'s last report${tag.state_at === null ? "" : `, ${seenText(tag.state_at, now)}`})`;
}

/** One `kairos session list` row for a mirrored session: no size (the owner sends none), the owner's state, then where it runs. */
export function mirroredSessionRow(s: Record<string, unknown>, tag: HostTag, now: number): string {
  const head = [String(s["session_id"]), String(s["runtime_epoch"]).padStart(5), "-".padEnd(7), `on ${tag.label}: ${reportedState(tag, typeof s["state"] === "string" ? s["state"] : null, now)}`].join("  ");
  return tag.online ? head : `${head}\n    ${hostText(tag, now)}; actions on it are refused until it is back`;
}

/** `kairos agent get`'s host line for a mirrored agent. */
export function agentHostLine(tag: HostTag, now: number): string {
  return `host        ${hostText(tag, now)}${tag.online ? "" : " (actions on it are refused until it is back)"}`;
}

// ---- --host <host_id|label|this> ----

export type Member = { host_id: string; label: string; self: boolean; revoked_at: string | null; online: boolean | null; connected: boolean };
export type ResolvedHost = { self: true; host_id: string | null; label: string } | { self: false; host_id: string; label: string; connected: boolean };

/** The approved Macs of this peer set (`peer.list` members, revoked ones left out); empty when this kairosd has no sync. */
export async function readMembers(c: Connection): Promise<{ members: Member[]; selfLabel: string; available: boolean }> {
  try {
    const list = await c.call("peer.list", {});
    const sync = (list["sync"] ?? {}) as Record<string, unknown>;
    const members = ((list["members"] ?? []) as Member[]).filter((m) => m.revoked_at === null);
    return { members, selfLabel: typeof sync["label"] === "string" ? sync["label"] : `this ${THIS_HOST}`, available: sync["available"] !== false };
  } catch (error) {
    if (error instanceof KspRequestError && (error.error.code === "E_UNKNOWN_TYPE" || error.error.code === "E_NOT_READY")) return { members: [], selfLabel: `this ${THIS_HOST}`, available: false };
    throw error;
  }
}

/**
 * `--host` against the members: "this" (or this Mac's own host_id or label) is this Mac; otherwise an
 * exact host_id, else a label in any case. An unknown or ambiguous name is a usage error that lists
 * the members, so nothing is sent.
 */
export function pickHost(value: string, members: readonly Member[], selfLabel: string): ResolvedHost {
  const wanted = value.trim();
  const self = members.find((m) => m.self);
  if (wanted === "this" || (self !== undefined && wanted === self.host_id)) return { self: true, host_id: self?.host_id ?? null, label: self?.label ?? selfLabel };
  const byId = members.find((m) => m.host_id === wanted);
  const byLabel = members.filter((m) => m.label.toLowerCase() === wanted.toLowerCase());
  const found = byId ?? (byLabel.length === 1 ? byLabel[0] : undefined);
  if (byId === undefined && byLabel.length > 1) {
    throw new UsageError(`${byLabel.length} of your ${THIS_HOST_PLURAL} are named ${JSON.stringify(wanted)}; name one by host_id:\n${memberList(members)}`);
  }
  if (found === undefined) {
    const known = members.length === 0 ? `This ${THIS_HOST} syncs with no other ${THIS_HOST} (kairos peer list).` : `Your ${THIS_HOST_PLURAL} (kairos peer list):\n${memberList(members)}`;
    throw new UsageError(`--host ${JSON.stringify(wanted)} names none of your ${THIS_HOST_PLURAL}. ${known}`);
  }
  if (found.self) return { self: true, host_id: found.host_id, label: found.label };
  return { self: false, host_id: found.host_id, label: found.label, connected: found.connected };
}

function memberList(members: readonly Member[]): string {
  return members.map((m) => `  ${m.self ? "this" : m.host_id}  ${m.label}${m.self ? ` (this ${THIS_HOST}, ${m.host_id})` : m.connected ? "" : " (not connected)"}`).join("\n");
}

/** Whether a row belongs to the Mac `--host` named: this Mac's rows carry no host tag. */
export function onHost(row: Record<string, unknown>, host: ResolvedHost): boolean {
  const tag = hostOf(row);
  return host.self ? tag === null || tag.host_id === host.host_id : tag?.host_id === host.host_id;
}

// ---- kairos peer list: live agents and open attention per Mac ----

/** Session states that mean the agent's process is live (kairosd's and the mirrors' LIVE_STATES). */
const LIVE = new Set(["spawning", "starting", "running"]);
export type Activity = { live_agents: number; open_attention: number };

/** Counts per host_id ("" for this Mac): agents with a live session, and open host-scope attention. */
export function countActivity(sessions: readonly Record<string, unknown>[], attention: readonly Record<string, unknown>[]): Map<string, Activity> {
  const agents = new Map<string, Set<string>>();
  const out = new Map<string, Activity>();
  const slot = (id: string) => out.get(id) ?? (out.set(id, { live_agents: 0, open_attention: 0 }), out.get(id)!);
  for (const s of sessions) {
    if (!LIVE.has(String(s["state"]))) continue;
    const host = hostOf(s)?.host_id ?? "";
    const set = agents.get(host) ?? new Set<string>();
    set.add(typeof s["agent_id"] === "string" ? s["agent_id"] : `${String(s["session_id"])}/${String(s["runtime_epoch"])}`);
    agents.set(host, set);
  }
  for (const [host, set] of agents) slot(host).live_agents = set.size;
  for (const r of attention) slot(hostOf(r)?.host_id ?? "").open_attention += 1;
  return out;
}

/** Reads every session and every open host-scope attention record and counts them per Mac; null when this kairosd cannot list them. */
export async function readActivity(c: Connection): Promise<Map<string, Activity> | null> {
  try {
    const sessions: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const page: Record<string, unknown> = await c.call("session.list", { limit: 500, ...(cursor === null ? {} : { cursor }) });
      sessions.push(...(page["sessions"] as Record<string, unknown>[]));
      cursor = (page["next_cursor"] as string | null) ?? null;
    } while (cursor !== null);
    const attention: Record<string, unknown>[] = [];
    cursor = null;
    do {
      const page: Record<string, unknown> = await c.call("attention.list", { scope: "host", open: true, cursor, limit: 500 });
      attention.push(...(page["records"] as Record<string, unknown>[]));
      cursor = (page["next_cursor"] as string | null) ?? null;
    } while (cursor !== null);
    return countActivity(sessions, attention);
  } catch (error) {
    if (error instanceof KspRequestError) return null;
    throw error;
  }
}

/** The indented line under a member in `kairos peer list`. */
export function activityLine(activity: Activity | undefined): string {
  const a = activity ?? { live_agents: 0, open_attention: 0 };
  return `            ${a.live_agents} live agent${a.live_agents === 1 ? "" : "s"}, ${a.open_attention} open attention item${a.open_attention === 1 ? "" : "s"}`;
}

// ---- session create --host: a launch on another Mac (owner.request) ----

/**
 * Why `host` cannot take a launch in this project now, in `launch.devices`' own words ("This project
 * isn't on Mac Mini: Add it in Settings › Devices", "Kairos on Mac Mini is not connected", "Offline"),
 * or null when it can. New Task's Device box reads the same row.
 */
export async function launchRefusal(c: Connection, host: { host_id: string; label: string; connected: boolean }, projectId: string): Promise<string | null> {
  let devices: Record<string, unknown>;
  try {
    devices = await c.call("launch.devices", { project_id: projectId });
  } catch (error) {
    // An older kairosd without the Device box: the live link is all there is to check.
    if (error instanceof KspRequestError && error.error.code === "E_UNKNOWN_TYPE") return host.connected ? null : `Kairos on ${host.label} is not connected`;
    throw error;
  }
  const rows = (devices["devices"] ?? []) as Record<string, unknown>[];
  const row = rows.find((d) => d["host_id"] === host.host_id);
  // KAI-191: a linked cluster node is listed under the gateway it sits behind, not as a device.
  const link = rows.flatMap((d) => (d["nodes"] ?? []) as { link?: { state: string; host_id: string | null; launch_reason?: string | null } }[]).find((n) => n.link?.host_id === host.host_id)?.link;
  if (row === undefined && link !== undefined) return link.state === "connected" ? link.launch_reason ?? null : `Kairos on ${host.label} is not connected`;
  if (row === undefined) {
    const tailscale = (devices["tailscale"] ?? {}) as Record<string, unknown>;
    if (tailscale["state"] !== "running") return `Tailscale on this ${THIS_HOST} is ${String(tailscale["state"] ?? "unavailable")}${typeof tailscale["note"] === "string" ? `: ${tailscale["note"]}` : ""}`;
    return host.connected ? `${host.label} is not among this ${THIS_HOST}'s Tailscale devices` : `Kairos on ${host.label} is not connected`;
  }
  if (row["online"] === true && row["launchable"] === true) return null;
  return typeof row["reason"] === "string" ? row["reason"] : row["online"] === true ? `${host.label} cannot take this launch` : "Offline";
}

/**
 * owner.request answers with the owner's response to the inner row, receipt included, so the receipt
 * names that row (its type and input hash) under the same command_id. Accept it for the inner row,
 * or for owner.request itself should this Mac's kairosd add its own.
 */
export function ownerResult(result: RunResult, inner: { type: string; body: Record<string, unknown> }): RunResult {
  const receipt = result.receipt;
  if (receipt === null || receipt.type === result.type) return result;
  const problems: string[] = [];
  if (receipt.command_id !== result.command_id) problems.push(`receipt command_id ${receipt.command_id} is not ${result.command_id}`);
  if (receipt.type !== inner.type) problems.push(`receipt type ${receipt.type} is not ${inner.type} (sent through owner.request)`);
  const hash = inputHash(inner.body);
  if (receipt.input_hash !== hash) problems.push(`receipt input_hash ${receipt.input_hash} is not the ${inner.type} request's ${hash}`);
  return { ...result, receipt_problems: problems };
}

/** The inner row of a journaled owner.request body. */
export function ownerInner(body: Record<string, unknown>): { type: string; body: Record<string, unknown> } {
  return { type: String(body["type"]), body: (body["body"] ?? {}) as Record<string, unknown> };
}
