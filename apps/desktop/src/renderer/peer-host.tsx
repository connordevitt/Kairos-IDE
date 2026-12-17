// KAI-193 L5 (M21 section 8): another Mac's agent, session, or attention item carries `host`
// (owner.schema.json HostTag). One helper reads it for the desktop task tracker, the agent pane, and
// the phone's task and agent screens: the badge ("on MacBook"), the owner's last-sent state with its
// age (never a live claim), and why actions are off while the owner is offline.
import { lastSeenText } from "./queue/LaunchDevices.js";
import { remoteHost } from "@kairos/domain/host";

export type HostTag = {
  host_id: string;
  label: string;
  online: boolean;
  last_seen: string | null;
  state: string | null;
  state_at: string | null;
  disabled_reason: string | null;
};

const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/** The row's host tag, or null for this Mac's own rows. */
export function hostTagOf(row: unknown): HostTag | null {
  if (typeof row !== "object" || row === null) return null;
  const raw = (row as Record<string, unknown>)["host"];
  if (typeof raw !== "object" || raw === null) return null;
  const h = raw as Record<string, unknown>;
  const hostId = str(h["host_id"]);
  if (hostId === null) return null;
  return {
    host_id: hostId, label: str(h["label"]) ?? `another ${remoteHost()}`, online: h["online"] === true,
    last_seen: str(h["last_seen"]), state: str(h["state"]), state_at: str(h["state_at"]), disabled_reason: str(h["disabled_reason"]),
  };
}

/** "14:02" today, else "Dec 10 14:02", in the viewer's zone. */
export function clockText(iso: string | null, now: number): string | null {
  const at = iso === null ? NaN : Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const date = new Date(at);
  const time = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? time : `${date.toLocaleString("en-US", { month: "short" })} ${date.getDate()} ${time}`;
}

export type HostBadgeView = { text: string; title: string; offline: boolean };

/** The badge: "on MacBook" while connected, "MacBook offline" otherwise, with the details in its title. */
export function hostBadge(tag: HostTag, now: number): HostBadgeView {
  const state = hostStateText(tag, now);
  if (tag.online) return { text: `on ${tag.label}`, title: `Runs on ${tag.label}.${state === null ? "" : ` Last reported: ${state}.`}`, offline: false };
  return { text: `${tag.label} offline`, title: `${offlineText(tag, now)}.${state === null ? "" : ` Last reported: ${state}.`}`, offline: true };
}

/** "MacBook offline, last seen 14:02". */
export function offlineText(tag: HostTag, now: number): string {
  return `${tag.label} offline, last seen ${clockText(tag.last_seen, now) ?? "never"}`;
}

/** The owner's last-sent state and its age: "running, 2 min ago". Null when it sent none. */
export function hostStateText(tag: HostTag, now: number): string | null {
  if (tag.state === null) return null;
  const age = lastSeenText(tag.state_at, now);
  return age === null ? tag.state : `${tag.state}, ${age}`;
}

/** Why an action on this row is off, or null when it may run (this Mac's row, or a connected owner). */
export function ownerBlocked(row: unknown, now: number): string | null {
  const tag = hostTagOf(row);
  if (tag === null || tag.online) return null;
  return offlineText(tag, now);
}

export function HostBadge(props: { tag: HostTag; now: number; className?: string }) {
  const badge = hostBadge(props.tag, props.now);
  return (
    <span className={`fq-badge fq-host-badge${badge.offline ? " offline" : ""}${props.className === undefined ? "" : ` ${props.className}`}`} title={badge.title}>
      {badge.text}
    </span>
  );
}
