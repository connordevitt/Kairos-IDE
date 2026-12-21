// M16 section 4.3: host-scoped attention (host_unresponsive, unmanaged) in one
// banner above the list, with the count, the newest summary, and Acknowledge.
// No Terminate: an unmanaged session has no durable record (M1 section 7).
// KAI-193 L5: a Mac asking to join (reason peer_join) gets Review, which opens Settings › Devices on
// its approval sheet through L4's SyncStore.requestApproval.
// KAI-333: a record that acknowledging resolves (a sync-conflict notice, say) gets Dismiss, which
// clears it, and Dismiss all when several are open; a standing fault keeps Acknowledge, since it
// clears only when its condition ends (Dismiss N others then clears the notices behind it).
import { useRef, useState } from "react";
import type { AttentionRecord } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { runCommand } from "../commands.js";
import { isPeerJoinAttention } from "../devices-sync/store.js";

/** Review's message when no pending join matches the item any more (approved or denied elsewhere). */
export const JOIN_GONE = "This request has expired";

/** Review on a peer_join item: false from requestApproval means the join is gone, said in the banner. */
export async function reviewJoin(onReviewJoin: (attentionId: string) => Promise<boolean>, attentionId: string): Promise<string | null> {
  try {
    return (await onReviewJoin(attentionId)) ? null : JOIN_GONE;
  } catch (reason) {
    return (reason as Error).message;
  }
}

const OPEN_RECORD = (r: AttentionRecord): boolean => r["resolved_at"] == null;

/** The kinds kairosd resolves on acknowledge (domain attention/record.ts ACK_RESOLVES). */
const ACK_RESOLVES: ReadonlySet<string> = new Set(["completed", "failed", "requested", "runtime_fault"]);

/** True when acknowledging the record also resolves it, so the banner offers Dismiss. */
export const dismissible = (r: AttentionRecord): boolean => ACK_RESOLVES.has(String(r["kind"] ?? ""));

/** Acknowledges the records one after another, stopping at the first that does not finish. */
export async function acknowledgeInOrder(records: readonly AttentionRecord[], acknowledgeOne: (record: AttentionRecord) => Promise<{ phase: string }>): Promise<number> {
  let done = 0;
  for (const record of records) {
    if ((await acknowledgeOne(record)).phase !== "done") break;
    done += 1;
  }
  return done;
}

export function HostBanner(props: { bridge: KairosBridge; records: AttentionRecord[]; onReviewJoin?: ((attentionId: string) => Promise<boolean>) | undefined }) {
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState<"one" | "all" | null>(null);
  const locked = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const open = props.records.filter((r) => OPEN_RECORD(r) && !(dismissible(r) && acked.has(String(r["attention_id"]))));
  if (open.length === 0) return null;
  const newest = open[open.length - 1]!;
  const kind = String(newest["kind"] ?? "attention");
  const summary = String(newest["summary"] ?? "");
  const id = String(newest["attention_id"]);
  const canDismiss = dismissible(newest);
  const others = open.filter(dismissible);
  const done = !canDismiss && (acked.has(id) || newest["acknowledged_at"] != null);
  const acknowledgeOne = (record: AttentionRecord) => runCommand({
    type: "attention.set",
    progressLabel: dismissible(record) ? "Dismissing…" : "Acknowledging…",
    call: (type, body) => props.bridge.ksp.call(type, body),
    body: (commandId) => ({ command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] }),
    onPhase: (p) => {
      if (p.phase === "done") setAcked((s) => new Set(s).add(String(record["attention_id"])));
      else if (p.phase === "failed") setError(p.message);
      else if (p.phase === "review") setError("Needs a human");
    },
  });
  const act = async (records: AttentionRecord[], which: "one" | "all") => {
    if (locked.current) return;
    locked.current = true; setPending(which); setError(null);
    try {
      await acknowledgeInOrder(records, acknowledgeOne);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      locked.current = false; setPending(null);
    }
  };
  const label = canDismiss
    ? pending === "one" ? "Dismissing…" : "Dismiss"
    : done ? "Acknowledged" : pending === "one" ? "Acknowledging…" : "Acknowledge";
  return (
    <div className="banner fq-banner warn">
      <div>
        {open.length} host {open.length === 1 ? "record" : "records"} · {newest["reason"] === "notify" ? summary : `${kind}: ${summary}`}
        <button type="button" className={canDismiss ? "fq-dismiss" : undefined} disabled={pending !== null || done} onClick={() => void act([newest], "one")}>{label}</button>
        {others.length > (canDismiss ? 1 : 0)
          ? <button type="button" className="fq-dismiss-all" disabled={pending !== null} onClick={() => void act(others, "all")}>{pending === "all" ? "Dismissing…" : canDismiss ? `Dismiss all ${others.length}` : `Dismiss ${others.length} ${others.length === 1 ? "other" : "others"}`}</button>
          : null}
        {props.onReviewJoin !== undefined && isPeerJoinAttention(newest)
          ? <button type="button" className="fq-review-join" onClick={() => { setError(null); void reviewJoin(props.onReviewJoin!, id).then(setError); }}>Review</button>
          : null}
        {error !== null ? <span className="mark-error">{error}</span> : null}
      </div>
      {kind === "unmanaged" ? <div className="muted">Unmanaged session {String(newest["session_id"] ?? "")}: inspect or end it from the CLI.</div> : null}
    </div>
  );
}
