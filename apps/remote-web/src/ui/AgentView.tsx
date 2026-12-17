// Agent view (strategy 4.3 item 3): status, latest summary, and the
// terminal, read-only by default. An `operate` device sees Take control,
// which asks for the writer lease; while held, a key bar (Esc, Tab, Ctrl-C,
// arrows, Enter) and an input line sit above the system keyboard. Losing
// the lease shows "Control returned to your Mac".
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AgentView as AgentRecord, AttentionRecord, TaskView } from "@kairos/ksp/browser";
import { attentionTone, type StatusTone } from "@kairos/domain/format-status";
import { agentSummary } from "@kairos/domain/notifications";
import { abilities } from "../access.js";
import { kindLabel, markViewed, recordsToMarkViewed, VIEW_DWELL_MS, viewKey } from "../attention.js";
import type { KairosBridge } from "../bridge-types.js";
import type { Access } from "../gateway.js";
import { ageSince, StatusLine, useNow } from "./common.js";
import { TerminalPane, type ControlState, type TerminalHandle } from "./TerminalPane.js";
import { remoteHost } from "@kairos/domain/host";

export const KEYS: readonly { label: string; bytes: string; aria: string }[] = [
  { label: "Esc", bytes: "\x1b", aria: "Escape" },
  { label: "Tab", bytes: "\t", aria: "Tab" },
  { label: "^C", bytes: "\x03", aria: "Control C" },
  { label: "←", bytes: "\x1b[D", aria: "Left arrow" },
  { label: "↑", bytes: "\x1b[A", aria: "Up arrow" },
  { label: "↓", bytes: "\x1b[B", aria: "Down arrow" },
  { label: "→", bytes: "\x1b[C", aria: "Right arrow" },
  { label: "⏎", bytes: "\r", aria: "Enter" },
];

/**
 * The newest open attention summary, else the latest completion's claim, else null. KAI-127: with
 * its color, and the agent's own words only (Kairos's summary would repeat the label).
 */
export function latestSummary(agent: AgentRecord): { label: string; text: string; at: unknown; tone: StatusTone } | null {
  const open = (agent.attention ?? []).filter((r: AttentionRecord) => (r["resolved_at"] ?? null) === null);
  const newest = open.sort((a, b) => String(b["raised_at"]).localeCompare(String(a["raised_at"])))[0];
  if (newest !== undefined) return { label: kindLabel(newest), text: agentSummary(newest) ?? "", at: newest["raised_at"], tone: attentionTone(newest) };
  const completion = agent.latest_completion as { claimed_outcome?: unknown; created_at?: unknown } | null | undefined;
  if (completion != null && typeof completion.claimed_outcome === "string") return { label: "Completion", text: completion.claimed_outcome, at: completion.created_at, tone: "idle" };
  return null;
}

const subscribeVisibility = (notify: () => void): (() => void) => {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
};
const pageVisible = (): boolean => document.visibilityState === "visible";

/**
 * KAI-127: an open agent screen in a visible page is the agent the person is looking at. After
 * VIEW_DWELL_MS its unread finished turn or completion is acknowledged (viewed: gray). It needs
 * Respond, as Dismiss does. The effect re-runs only when the records change or the page shows
 * again, so a failed send waits for the next view.
 */
function useMarkViewed(bridge: KairosBridge, records: readonly AttentionRecord[] | null | undefined, allowed: boolean): void {
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible, () => false);
  const latest = useRef(records);
  useEffect(() => { latest.current = records; }); // before the send below, which runs after its dwell
  const pending = allowed ? recordsToMarkViewed(records).map(viewKey).join(" ") : "";
  useEffect(() => {
    if (pending === "" || !visible) return;
    const timer = setTimeout(() => { markViewed((type, body) => bridge.ksp.call(type, body), latest.current); }, VIEW_DWELL_MS);
    return () => clearTimeout(timer);
  }, [bridge, pending, visible]);
}

const CONTROL_NOTICE: Partial<Record<ControlState, string>> = {
  get "held-elsewhere"() { return `Your ${remoteHost()} is using this terminal.`; },
  get returned() { return `Control returned to your ${remoteHost()}.`; },
  unavailable: "Typing is not available for this terminal.",
};

export function AgentScreen(props: {
  bridge: KairosBridge;
  agent: AgentRecord | null;
  task: TaskView | null;
  access: Access;
  linkGeneration: number | null;
  onBack: () => void;
  now?: number;
}) {
  const liveNow = useNow();
  const now = props.now ?? liveNow;
  const terminal = useRef<TerminalHandle>(null);
  const [control, setControl] = useState<ControlState>("read-only");
  const [line, setLine] = useState("");
  const can = abilities(props.access);
  const agent = props.agent;
  const summary = agent === null ? null : latestSummary(agent);
  const holding = control === "held";
  useMarkViewed(props.bridge, agent?.attention, can.dismiss && agent !== null);

  return (
    <main className="screen agent">
      <header className="bar">
        <button className="back" onClick={props.onBack} aria-label="Back to tasks">‹ Tasks</button>
        <div className="bar-title">
          <span className="title">{props.task?.title ?? "Agent"}</span>
          {agent !== null ? <span className="dim">{agent.provider}</span> : null}
        </div>
      </header>
      {agent === null ? <p className="placeholder dim">This agent is no longer listed.</p> : (
        <>
          <section className="agent-head">
            <StatusLine status={agent.status} now={now} records={agent.attention} />
            {summary !== null ? (
              <div className="summary-box">
                <span className={`kind tone-${summary.tone}`}>{summary.label}</span> <span className="dim">{ageSince(summary.at, now)}</span>
                {summary.text !== "" ? <p>{summary.text}</p> : null}
              </div>
            ) : null}
          </section>
          {agent.runtime !== null ? (
            <TerminalPane ref={terminal} bridge={props.bridge} viewKey={agent.runtime} linkGeneration={props.linkGeneration} onControl={setControl} />
          ) : <p className="placeholder dim">No live terminal for this agent.</p>}
          {agent.runtime !== null && can.takeControl ? (
            <div className={`control ${holding ? "holding" : ""}`}>
              {CONTROL_NOTICE[control] !== undefined ? <p className="notice-line">{CONTROL_NOTICE[control]}</p> : null}
              {holding ? (
                <>
                  <div className="keybar" role="toolbar" aria-label="Terminal keys">
                    {KEYS.map((key) => <button key={key.label} aria-label={key.aria} onClick={() => terminal.current?.send(key.bytes)}>{key.label}</button>)}
                  </div>
                  <form className="input-line" onSubmit={(e) => { e.preventDefault(); terminal.current?.send(`${line}\r`); setLine(""); }}>
                    <input value={line} onChange={(e) => setLine(e.target.value)} placeholder="Type a reply, Return sends" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="send" aria-label="Terminal input" />
                    <button type="submit" className="primary">Send</button>
                  </form>
                  <button className="link" onClick={() => terminal.current?.release()}>Give control back</button>
                </>
              ) : control === "held-elsewhere" ? (
                <button className="primary wide" onClick={() => terminal.current?.takeControl(true)}>Take over from your {remoteHost()}</button>
              ) : (
                <button className="primary wide" disabled={control === "requesting" || control === "unavailable" || props.linkGeneration === null} onClick={() => terminal.current?.takeControl(false)}>
                  {control === "requesting" ? "Taking control…" : "Take control"}
                </button>
              )}
            </div>
          ) : agent.runtime !== null ? <p className="fine dim read-only">Read-only. Typing needs Operate access.</p> : null}
        </>
      )}
    </main>
  );
}
