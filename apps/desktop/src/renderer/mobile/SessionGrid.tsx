// KAI-186 (the maintainer, 2026-12-10): the Agent tab's pinch-out grid. A two-finger pinch in (zoom out)
// on an agent shows every session of its task as a grid of previews: the task's Orchestrator (its
// QChat task chat) first, then each agent with a live, read-only miniature of its terminal (at
// most LIVE_PREVIEW_LIMIT attach at once, as Supervise pages its panes). Tapping a tile opens that
// session; a pinch out or Done goes back. The Orchestrator opens read-only (OrchestratorView):
// the phone reads `qchat.get` (remote observe) but does not send to it.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { TaskView } from "@kairos/ksp/ksp";
import { formatStateAge, joinDisplayParts, statusTone } from "@kairos/domain/format-status";
import { QCHAT_ORCHESTRATOR_COLOR_DEFAULT } from "@kairos/domain/qchat";
import type { KairosBridge } from "../bridge.js";
import { useNow } from "../hooks.js";
import { agentTitle } from "../queue/AgentRow.js";
import { qchatFeedFor, type QChatView } from "../qchat/model.js";
import { noticeWords, useAgentNotices } from "../agent-notices.js";
import type { ListModel } from "../load.js";
import { AgentTerminal } from "../chat/AgentTerminal.js"; // KAI-158: tiles follow Settings › Appearance › Agent view
import { MarkdownView } from "../viewers/MarkdownView.js";
import { Empty } from "./common.js";
import { isDemoBridge } from "./demo-bridge.js";
import { gridTiles, pinchVerdict, taskContext, touchDistance, type GridTile } from "./review-model.js";
import { terminalColorVars, useTerminalTheme } from "./terminal-theme.js";
import { cliLabel } from "../queue/agent-labels.js";
import { remoteHost } from "@kairos/domain/host";

/**
 * Calls onIn when two fingers close (zoom out) and onOut when they spread, once per gesture.
 * Returns a callback ref for the element to watch. Listens in the capture phase, so the
 * terminal's own touch handling cannot hide the gesture, and cancels the browser's page zoom
 * while two fingers are down.
 */
export function usePinch(handlers: { onIn?: () => void; onOut?: () => void }): (el: HTMLElement | null) => void {
  const latest = useRef(handlers);
  useEffect(() => { latest.current = handlers; });
  const [el, setEl] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (el === null) return;
    const gesture = { start: 0, fired: false };
    const pair = (e: TouchEvent) => (e.touches.length === 2 ? touchDistance(e.touches[0]!, e.touches[1]!) : null);
    const onStart = (e: TouchEvent) => {
      const d = pair(e);
      if (d !== null) { gesture.start = d; gesture.fired = false; }
    };
    const onMove = (e: TouchEvent) => {
      const d = pair(e);
      if (d === null || gesture.start === 0) return;
      if (e.cancelable) e.preventDefault();
      if (gesture.fired) return;
      const verdict = pinchVerdict(gesture.start, d);
      if (verdict === "in" && latest.current.onIn !== undefined) { gesture.fired = true; latest.current.onIn(); }
      else if (verdict === "out" && latest.current.onOut !== undefined) { gesture.fired = true; latest.current.onOut(); }
    };
    const onEnd = (e: TouchEvent) => { if (e.touches.length < 2) gesture.start = 0; };
    // WebKit's own pinch events: cancelling them keeps the page from zooming.
    const onGesture = (e: Event) => { if (e.cancelable) e.preventDefault(); };
    el.addEventListener("touchstart", onStart, { capture: true, passive: true });
    el.addEventListener("touchmove", onMove, { capture: true, passive: false });
    el.addEventListener("touchend", onEnd, { capture: true, passive: true });
    el.addEventListener("touchcancel", onEnd, { capture: true, passive: true });
    el.addEventListener("gesturestart", onGesture, { capture: true, passive: false } as AddEventListenerOptions);
    el.addEventListener("gesturechange", onGesture, { capture: true, passive: false } as AddEventListenerOptions);
    return () => {
      el.removeEventListener("touchstart", onStart, { capture: true });
      el.removeEventListener("touchmove", onMove, { capture: true });
      el.removeEventListener("touchend", onEnd, { capture: true });
      el.removeEventListener("touchcancel", onEnd, { capture: true });
      el.removeEventListener("gesturestart", onGesture, { capture: true });
      el.removeEventListener("gesturechange", onGesture, { capture: true });
    };
  }, [el]);
  return setEl;
}

/** The grid button's icon: four tiles. */
export function GridIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" /><rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
    </svg>
  );
}

function useTaskChat(bridge: KairosBridge, key: string): QChatView {
  const feed = useMemo(() => qchatFeedFor(bridge, { kind: "task", key }), [bridge, key]);
  return useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
}

/** Markdown as plain text for a tile: no emphasis, code ticks, heading marks, or link targets. */
export function plainPreview(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .trim();
}

/** The newest thing the Orchestrator said or is doing, for its tile. */
export function orchestratorPreview(view: QChatView): { text: string; working: boolean } {
  const c = view.state?.conversation;
  if (c?.responding === true) {
    const live = c.live;
    const last = live?.lines[live.lines.length - 1]?.text;
    return { text: live?.headline ?? last ?? "Working…", working: true };
  }
  const message = [...view.messages].reverse().find((m) => m.role !== "user") ?? view.messages[view.messages.length - 1];
  if (message !== undefined) return { text: plainPreview(message.text), working: false };
  if (view.unavailable || view.note !== null) return { text: view.note ?? "The Orchestrator chat is unavailable.", working: false };
  return { text: view.state === null ? "Loading…" : "No messages yet. The Orchestrator writes here when it supervises this task.", working: false };
}

function Tile(props: { label: string; current: boolean; tone?: string; accent?: string; title: string; meta: string; onOpen: () => void; children: ReactNode; testId: string }) {
  return (
    <div role="button" tabIndex={0} aria-label={props.label} data-testid={props.testId}
      className={`m-grid-tile${props.current ? " current" : ""}`} style={props.accent === undefined ? undefined : { ["--m-tile-accent" as string]: props.accent }}
      onClick={props.onOpen} onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); props.onOpen(); } }}>
      <div className="m-grid-head">
        <span className={`m-grid-dot${props.tone === undefined ? "" : ` tone-${props.tone}`}`} aria-hidden="true" />
        <span className="m-grid-title">{props.title}</span>
      </div>
      <div className="m-grid-body">{props.children}</div>
      <div className="m-grid-meta m-dim">{props.meta}</div>
    </div>
  );
}

function OrchestratorTile(props: { bridge: KairosBridge; tile: Extract<GridTile, { kind: "orchestrator" }>; onOpen: () => void }) {
  const view = useTaskChat(props.bridge, props.tile.key);
  const preview = orchestratorPreview(view);
  const color = view.state?.orchestrator?.color ?? QCHAT_ORCHESTRATOR_COLOR_DEFAULT;
  return (
    <Tile label={`Open the Orchestrator of ${props.tile.key}`} current={false} accent={color} title="Orchestrator" testId="grid-orchestrator"
      meta={joinDisplayParts([props.tile.key, preview.working ? "working" : `${view.state?.conversation.total ?? 0} messages`])} onOpen={props.onOpen}>
      <p className={`m-grid-chat${preview.working ? " working" : ""}`}>{preview.text}</p>
    </Tile>
  );
}

function AgentTile(props: { bridge: KairosBridge; task: TaskView; tile: Extract<GridTile, { kind: "agent" }>; model: ListModel; now: number; demo: boolean; onOpen: () => void }) {
  const { agent } = props.tile;
  const termTheme = useTerminalTheme();
  const status = agent.status ?? null;
  const records = agent.attention ?? [];
  const statusText = status === null ? "status unknown" : formatStateAge(status, props.now, records);
  const runtime = agent.runtime;
  const notices = useAgentNotices(props.model, agent);
  const live = props.tile.live && runtime != null && !props.demo;
  return (
    <Tile label={`Open ${agentTitle(agent, taskContext(props.task))}`} current={props.tile.current} tone={statusTone(status, records)} title={agentTitle(agent, taskContext(props.task))}
      meta={joinDisplayParts([...noticeWords(notices), cliLabel(agent), statusText])} onOpen={props.onOpen} testId={`grid-agent-${agent.agent_id}`}>
      {live ? (
        <div className="m-terminal m-grid-term" style={terminalColorVars(termTheme)} aria-hidden="true">
          <div className="m-grid-scaled">
            <AgentTerminal key={`${runtime.session_id}/${runtime.runtime_epoch}`} bridge={props.bridge} viewKey={runtime}
              provider={agent.provider} busy={statusTone(status, records) === "working"} compact composer={false}
              leaseOnOpen={false} readOnly follow reflow={{ fontSize: 10 }} />
          </div>
        </div>
      ) : (
        <p className="m-grid-chat">{agent.activity != null && agent.activity !== "" ? agent.activity : runtime == null ? "Not running." : "Open to watch its terminal."}</p>
      )}
    </Tile>
  );
}

export function SessionGrid(props: {
  bridge: KairosBridge;
  task: TaskView;
  model: ListModel;
  currentAgentId: string | null;
  onOpenAgent: (agentId: string) => void;
  onOpenOrchestrator: (key: string) => void;
  onClose: () => void;
}) {
  const ref = usePinch({ onOut: props.onClose });
  const now = useNow();
  const tiles = gridTiles(props.task, props.currentAgentId);
  const demo = isDemoBridge(props.bridge);
  const agents = tiles.filter((t) => t.kind === "agent").length;
  return (
    <div ref={ref} className="m-screen m-grid-screen" data-testid="session-grid">
      <div className="m-grid-bar">
        <div className="m-grid-task">
          <span className="m-strip-title">{props.task.title}</span>
          <span className="m-dim">{joinDisplayParts([...(props.task.key != null ? [props.task.key] : []), `${agents} ${agents === 1 ? "agent" : "agents"}`])}</span>
        </div>
        <button className="m-small" onClick={props.onClose}>Done</button>
      </div>
      {tiles.length === 0 ? <Empty>This task has no sessions yet.</Empty> : (
        <div className="m-grid">
          {tiles.map((tile) => tile.kind === "orchestrator"
            ? <OrchestratorTile key="orchestrator" bridge={props.bridge} tile={tile} onOpen={() => props.onOpenOrchestrator(tile.key)} />
            : <AgentTile key={tile.agent.agent_id} bridge={props.bridge} task={props.task} tile={tile} model={props.model} now={now} demo={demo} onOpen={() => props.onOpenAgent(tile.agent.agent_id)} />)}
        </div>
      )}
      <p className="m-dim m-grid-hint">Pinch out or tap a session to open it.</p>
    </div>
  );
}

const ROLE_LABEL = { user: "You", agent: "Orchestrator", watch: "Kairos" } as const;

/** A task's Orchestrator chat, read-only: the messages, and the running turn's live output. */
export function OrchestratorView(props: { bridge: KairosBridge; taskKey: string; taskTitle: string; onBack: () => void }) {
  const ref = usePinch({ onIn: props.onBack });
  const view = useTaskChat(props.bridge, props.taskKey);
  const c = view.state?.conversation ?? null;
  const color = view.state?.orchestrator?.color ?? QCHAT_ORCHESTRATOR_COLOR_DEFAULT;
  const endRef = useRef<HTMLDivElement>(null);
  const count = view.messages.length;
  useEffect(() => { endRef.current?.scrollIntoView?.({ block: "end" }); }, [count, c?.responding]);
  return (
    <div ref={ref} className="m-screen m-orch" style={{ ["--m-tile-accent" as string]: color }} data-testid="orchestrator-view">
      <button className="m-back" onClick={props.onBack}>‹ Sessions</button>
      <header className="m-agent-head">
        <h2>Orchestrator</h2>
        <p className="m-dim">{joinDisplayParts([props.taskKey, props.taskTitle])}</p>
        <p className="m-status">{c === null ? (view.note ?? "Loading…") : c.responding ? "Working…" : "Idle"}</p>
      </header>
      {view.note !== null && c !== null ? <div className="banner" role="note">{view.note}</div> : null}
      {c !== null && view.messages.length === 0 && !c.responding ? <Empty>No messages yet. The Orchestrator writes here when it supervises this task.</Empty> : null}
      <ol className="m-orch-list">
        {view.messages.map((m) => (
          <li key={m.message_id} className={`m-orch-msg ${m.role}${m.failed === true ? " failed" : ""}`}>
            <div className="m-orch-who m-dim">{ROLE_LABEL[m.role]}</div>
            {m.role === "agent" ? <div className="m-md"><MarkdownView source={m.text} documentPath="" /></div> : <p className="m-orch-text">{m.text}</p>}
          </li>
        ))}
        {c?.responding === true && c.live !== null ? (
          <li className="m-orch-msg live">
            <div className="m-orch-who m-dim">{joinDisplayParts(["Orchestrator", "working"])}</div>
            {c.live.headline !== null ? <p className="m-orch-text">{c.live.headline}</p> : null}
            {c.live.lines.slice(-6).map((line, i) => <p key={i} className="m-orch-live m-dim">{line.text}</p>)}
          </li>
        ) : null}
      </ol>
      <div ref={endRef} />
      <p className="m-access-note">Read-only on the phone. Message the Orchestrator from QChat on the {remoteHost()}.</p>
    </div>
  );
}
