// KAI-166: the PTY host's session slots in the queue. kairos-pty runs at most 64 agent sessions;
// on 2026-12-07 it sat at 64 of 64 and a new launch failed with an opaque E_LIMIT_SESSIONS. The
// header shows "Agents N/64" and, from 8 slots left, a banner says what happens at the cap.
// The count comes from ListModel (capacity.get, read on session start and end), never polling.
import type { HostSlots } from "../load.js";
import { remoteHost } from "@kairos/domain/host";

/** From this many free slots or fewer, the count turns amber and the banner shows. */
export const SLOTS_WARN_MARGIN = 8;

export type SlotsTone = "ok" | "warn" | "full";

export function slotsTone(slots: HostSlots): SlotsTone {
  if (slots.used >= slots.max) return "full";
  return slots.max - slots.used <= SLOTS_WARN_MARGIN ? "warn" : "ok";
}

/** The banner text, or null while there is room. */
export function slotsWarning(slots: HostSlots): string | null {
  const tone = slotsTone(slots);
  if (tone === "full") return `The terminal host is full: ${slots.used} of ${slots.max} agent sessions are running. New agents cannot start until you end ones you no longer need; Settings › Suspend idle agents can close idle ones for you.`;
  if (tone === "warn") {
    const left = slots.max - slots.used;
    return `${left} agent session ${left === 1 ? "slot" : "slots"} left (${slots.used} of ${slots.max} in use). At ${slots.max}, new agents cannot start; end agents you no longer need, or turn on Settings › Suspend idle agents.`;
  }
  return null;
}

export function SlotCount(props: { slots: HostSlots | null | undefined }) {
  if (!props.slots) return null;
  const { used, max } = props.slots;
  const tone = slotsTone(props.slots);
  const title = tone === "full"
    ? `Every agent session slot is taken (${used} of ${max}). New agents cannot start until one ends.`
    : `${used} of ${max} agent session slots in use on this ${remoteHost()}'s terminal host.`;
  return <span className={`fq-slots tone-${tone}`} title={title} aria-label={`Agents ${used} of ${max}`}>Agents {used}/{max}</span>;
}

export function SlotsBanner(props: { slots: HostSlots | null | undefined }) {
  if (!props.slots) return null;
  const text = slotsWarning(props.slots);
  if (text === null) return null;
  return <div className={`banner fq-banner ${slotsTone(props.slots) === "full" ? "bad" : "warn"}`} role="status">{text}</div>;
}
