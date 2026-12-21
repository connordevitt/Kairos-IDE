// Mobile counterpart of AgentPane.tsx and TerminalView.tsx (M15), rebuilt for
// the phone in KAI-094 lane D round 2. It reads through the same AgentModel
// (agent.get, then task.get, inside the list's load) and the shared status
// formatter, and renders the shared TerminalView, so status, attention, and
// terminal rules cannot drift from the desktop. What differs is the phone's
// access model (strategy 4.3 item 3, 6.3 role rows):
//
// - Status and the latest summary (activity, or the completion) with source and age.
// - Open attention for this agent; Dismiss (attention.set acknowledge) needs Respond.
// - The terminal opens read-only and never asks for the writer lease by itself.
// - Operate: the prompt line (⏎, "Send to agent") types the message, then
//   Enter as a separate write (KAI-122), under the writer lease, taking it over
//   from the Mac when needed; Take control hands the terminal the keyboard.
//   KAI-176: the prompt line lies over the agent's own input row (or is the
//   terminal's last line), at the Settings › Terminal text size, and follows a
//   change there at once.
// - Round 4: by default the terminal's text wraps at the phone's width at the
//   text size from Settings › Terminal (terminal-reflow.ts); "Match the Mac"
//   shows KAI-122's grid scaled to the Mac's columns. Neither resizes the PTY
//   while reading; only Match the Mac with the lease held does, as before.
// - KAI-122: the terminal follows the newest line unless scrolled up, and a
//   scroll expands it over the task info until the person taps the strip. KAI-158: the up arrow
//   in the first line, or a swipe up on the task info, does the same; a swipe down on the strip undoes it.
// - KAI-158: the first line is the screen's own top bar: back, the task's name and the agent's name
//   on one line, and the up arrow. MobileShell draws no bar over this tab.
// - A control the device cannot use is hidden, leaving one line that says why.
// - KAI-158: the Chat | Terminal switch shows the desktop's Chat view (KAI-299, chat/AgentTerminal.tsx)
//   over the terminal; Settings › Appearance › Agent view sets this phone's default. Chat has its own
//   composer in place of the prompt line, needs Operate to send, and never resizes the PTY.
// - KAI-186: a two-finger pinch in (zoom out), or the Sessions button, shows every
//   session of the task, Orchestrator included, as a grid of previews (SessionGrid.tsx).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type TouchEvent as ReactTouchEvent } from "react";
import type { AttentionRecord } from "@kairos/ksp/ksp";
import { attentionRecordWord, attentionTone, attentionUnread, formatAge, formatStateAge, joinDisplayParts, statusTone } from "@kairos/domain/format-status";
import { agentSummary } from "@kairos/domain/notifications";
import type { KairosBridge } from "../bridge.js";
import { runCommand, type CommandPhase } from "../commands.js";
import { completionLabel } from "../completion.js";
import { AgentModel, type AgentState } from "../agent-state.js";
import { useNow } from "../hooks.js";
import type { ListModel } from "../load.js";
import { AgentNoticeLines } from "../agent-notices.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import { AgentTerminal, AgentViewSwitch, chatSupported } from "../chat/AgentTerminal.js";
import { useChatPrefs, type AgentView } from "../chat/chat-prefs.js";
import { Empty } from "./common.js";
import { accessReason, allows, controlOf, useDeviceAccess, type DeviceAccess } from "./device-access.js";
import { TEXT_SIZE_DEFAULT, onTerminalPrefs, terminalPrefsSnapshot, type TerminalPrefs } from "./preferences.js";
import { terminalColorVars, useTerminalTheme } from "./terminal-theme.js";
import { cliLabel } from "../queue/agent-labels.js";
import { useMarkViewed } from "../viewed.js";
import { GridIcon, usePinch } from "./SessionGrid.js";
import { swipeVerdict } from "./review-model.js";
import { hostBadge, hostStateText, hostTagOf, ownerBlocked } from "../peer-host.js"; // KAI-193 L5
import { remoteHost } from "@kairos/domain/host";

/** The send button's text; its accessible name is SEND_NAME. */
export const SEND_LABEL = "⏎";
export const SEND_NAME = "Send to agent";

function ageSince(at: string | null | undefined, now: number): string | null {
  if (at == null) return null;
  const t = Date.parse(at);
  return Number.isNaN(t) ? null : formatAge(Math.max(0, now - t));
}

function AttentionItem(props: { bridge: KairosBridge; record: AttentionRecord; canDismiss: boolean; now: number; onDone: () => void }) {
  const [phase, setPhase] = useState<CommandPhase | null>(null);
  const { record } = props;
  const busy = phase?.phase === "running";
  const dismiss = () => {
    if (busy) return;
    void runCommand({
      type: "attention.set",
      progressLabel: "Dismissing…",
      call: (type, body) => props.bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] }),
      onPhase: (p) => { setPhase(p); if (p.phase === "done") props.onDone(); },
    }).catch((error: unknown) => setPhase({ phase: "failed", message: (error as Error).message }));
  };
  const age = ageSince(record["raised_at"] as string | undefined, props.now);
  // KAI-127: a record reopened after its acknowledgment is unread again.
  const acknowledged = !attentionUnread(record);
  const summary = agentSummary(record);
  return (
    <li className={`m-att-item tone-${attentionTone(record)}`} data-attention-id={String(record["attention_id"])}>
      <div className="m-att-head">
        <span className="m-att-kind">{attentionRecordWord(record)}</span>
        <span className="m-dim">{joinDisplayParts([String(record["source"] ?? ""), ...(age === null ? [] : [age]), ...(acknowledged ? ["seen"] : [])].filter((p) => p !== ""))}</span>
      </div>
      {/* KAI-127: Kairos's own summary would only repeat the word above; the agent's is shown. */}
      {summary !== null ? <p className="m-att-summary">{summary}</p> : null}
      {props.canDismiss && !acknowledged ? (
        <button onClick={dismiss} disabled={busy}>{phase?.phase === "running" ? phase.label : "Dismiss"}</button>
      ) : null}
      {phase?.phase === "failed" ? <p className="m-native-error" role="alert">{phase.message}</p> : null}
    </li>
  );
}

/**
 * KAI-176: the font size of the prompt line inside the terminal, from Settings › Terminal.
 * Wrap mode uses the chosen text size. Match the Mac's grid is at most 13 px, and the
 * text size setting is off in that mode, so the prompt uses the default 13 px there.
 */
export function promptTextSize(prefs: TerminalPrefs): number {
  return prefs.lineBreaks === "wrap" ? prefs.textSize : TEXT_SIZE_DEFAULT;
}

/**
 * iOS zooms the page into a focused text field whose font is under 16 px. So the field
 * keeps a 16 px font and is drawn at the terminal's size with a scale transform, which
 * WebKit leaves out of that check. Returns the field's font size and the scale.
 */
export function promptInputScale(size: number): { font: number; scale: number } {
  const font = Math.max(IOS_NO_ZOOM_PX, size);
  return { font, scale: size / font };
}
const IOS_NO_ZOOM_PX = 16;

/**
 * The prompt line (KAI-176): ❯, the message, and ⏎ on the terminal's own background, in its
 * monospace font and Settings › Terminal size. TerminalView lays it over the agent's own input
 * row (Claude Code's ❯), so it scrolls with the terminal and the lines below that row (the
 * permission mode, status) stay visible; with no such row it is the terminal's last line. It
 * stays a native text field so autocorrect, dictation, and paste work. A draft typed on the Mac
 * shows as the placeholder. Sending writes the message and then Enter on its own (agent-message.ts).
 */
function PromptLine(props: { handle: TerminalViewHandle | null; provider: string; ended: boolean; size: number; macDraft?: string | null; onSent: (note: SendNote | null) => void }) {
  const [text, setText] = useState("");
  const boxRef = useRef<HTMLSpanElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const { font, scale } = promptInputScale(props.size);
  // The transform does not change layout, so the box takes the field's drawn height itself.
  useEffect(() => {
    const box = boxRef.current, field = fieldRef.current;
    if (box === null || field === null) return;
    const fit = () => { box.style.height = scale === 1 ? "" : `${field.offsetHeight * scale}px`; };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(field);
    return () => observer.disconnect();
  }, [scale]);
  const send = (event: { preventDefault(): void }) => {
    event.preventDefault();
    const message = text.trim();
    if (message === "" || props.handle === null || props.ended) return;
    const refused = props.handle.sendMessage(message, props.provider);
    props.onSent({ sent: refused === null, text: refused ?? message });
    if (refused === null) setText("");
  };
  return (
    <form className="m-send" onSubmit={send} style={{ fontSize: `${props.size}px` }}>
      <span className="m-prompt" aria-hidden="true">❯</span>
      <span ref={boxRef} className="m-send-box">
        <textarea ref={fieldRef} value={text} onChange={(e) => { setText(e.target.value); props.onSent(null); }}
          placeholder={props.ended ? "The session ended" : props.macDraft != null ? `On the ${remoteHost()}: ${props.macDraft}` : "Message the agent"} aria-label="Message to the agent"
          rows={1} autoCapitalize="sentences" disabled={props.ended} enterKeyHint="send"
          style={scale === 1 ? { fontSize: `${font}px` } : { fontSize: `${font}px`, width: `${100 / scale}%`, transform: `scale(${scale})` }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) send(e); }} />
      </span>
      <button className="m-enter" type="submit" aria-label={SEND_NAME} title={SEND_NAME} disabled={text.trim() === "" || props.handle === null || props.ended}>{SEND_LABEL}</button>
    </form>
  );
}

/** What became of the last message: its text once sent, else why it was not. */
export type SendNote = { sent: boolean; text: string };

/** Below the terminal: what was last sent, and Take control or Release. The Chat view shows both itself and takes no raw keys, so only Release is left. */
function OperateBar(props: { handle: TerminalViewHandle | null; leaseHeld: boolean; ended: boolean; note: SendNote | null; chat: boolean }) {
  const { note } = props;
  if (props.chat && !props.leaseHeld) return null;
  return (
    <div className="m-operate">
      {note === null || props.chat ? null : note.sent ? <p className="m-dim" role="status">Sent: {note.text.length > 60 ? `${note.text.slice(0, 60)}…` : note.text}</p>
        : <p className="m-native-error" role="alert">{note.text}</p>}
      <div className="m-control-row">
        {props.leaseHeld ? (
          <>
            <span className="m-dim">You have the keyboard. The {remoteHost()}'s terminal can take it back.</span>
            <button onClick={() => props.handle?.release()}>Release</button>
          </>
        ) : (
          <button onClick={() => { props.handle?.takeControl(false); props.handle?.focus(); }} disabled={props.handle === null || props.ended}>Take control</button>
        )}
      </div>
    </div>
  );
}

export function AgentScreen(props: {
  bridge: KairosBridge;
  model: ListModel;
  agentId: string | null;
  onBack: () => void;
  onClose: () => void;
  onTerminalHandle?: (handle: TerminalViewHandle | null) => void;
  /** KAI-186: a pinch in or the grid button shows the task's sessions. */
  onZoomOut?: () => void;
}) {
  if (props.agentId === null) return <div className="m-screen"><Empty>Pick an agent on the Tasks tab to watch its terminal.</Empty></div>;
  return <AgentDetail key={props.agentId} {...props} agentId={props.agentId} />;
}

function AgentDetail(props: {
  bridge: KairosBridge;
  model: ListModel;
  agentId: string;
  onBack: () => void;
  onTerminalHandle?: (handle: TerminalViewHandle | null) => void;
  onZoomOut?: () => void;
}) {
  const { bridge, agentId } = props;
  const model = useMemo(() => new AgentModel(props.model, agentId), [props.model, agentId]);
  const state = useSyncExternalStore((notify) => model.subscribe(notify), () => model.current, () => model.current);
  const device = useDeviceAccess(bridge);
  const now = useNow();
  // KAI-127: the open agent screen of the app in front is the agent the person is looking at.
  // Marking it viewed is an acknowledge, so it needs Respond, as Dismiss does.
  const vm = state.vm;
  const viewedRecords = vm === null ? null : vm.agent.attention ?? vm.task.attention?.filter((r) => r["agent_id"] === agentId) ?? [];
  useMarkViewed(allows(device, "respond") ? bridge : null, viewedRecords, true, false);
  const [handle, setHandle] = useState<TerminalViewHandle | null>(null);
  const [leaseHeld, setLeaseHeld] = useState(false);
  const [ended, setEnded] = useState(false);
  const onTerminalHandle = useRef(props.onTerminalHandle);
  useEffect(() => { onTerminalHandle.current = props.onTerminalHandle; });
  const terminalHandle = useCallback((h: TerminalViewHandle | null) => { setHandle(h); onTerminalHandle.current?.(h); }, []);

  useEffect(() => {
    model.start();
    return () => model.dispose();
  }, [model]);

  // A read that failed while the link was down is read again once it is back:
  // a resumed connection replays events instead of starting a new load, so
  // nothing else would (KAI-094 lane D round 2, the "Not connected" agent view).
  useEffect(() => {
    const control = controlOf(bridge);
    if (control === null) return;
    return control.onState(() => {
      if (control.state.state === "online" && model.current.error !== null) void model.refresh();
    });
  }, [bridge, model]);

  return (
    <AgentBody bridge={bridge} agentId={agentId} state={state} device={device} now={now} onBack={props.onBack} onRetry={() => void model.refresh()}
      {...(props.onZoomOut === undefined ? {} : { onZoomOut: props.onZoomOut })}
      terminal={{ handle, leaseHeld, ended, handleRef: terminalHandle, onLeaseChange: setLeaseHeld, onExit: () => setEnded(true) }} />
  );
}

/** Calls `act` once when one finger swipes `wanted` on the element. A list that scrolls keeps its own swipes. */
function useSwipe(wanted: "up" | "down", act: () => void) {
  const start = useRef<{ x: number; y: number } | null>(null);
  const end = () => { start.current = null; };
  return {
    onTouchStart: (e: ReactTouchEvent<HTMLElement>) => {
      const touch = e.touches[0], el = e.currentTarget;
      const scrolls = getComputedStyle(el).overflowY === "auto" && el.scrollHeight > el.clientHeight + 1;
      start.current = touch === undefined || e.touches.length !== 1 || scrolls ? null : { x: touch.clientX, y: touch.clientY };
    },
    onTouchMove: (e: ReactTouchEvent<HTMLElement>) => {
      const from = start.current, touch = e.touches[0];
      if (from === null || touch === undefined) return;
      if (e.touches.length !== 1) return end(); // a pinch
      if (swipeVerdict(touch.clientX - from.x, touch.clientY - from.y) !== wanted) return;
      end();
      act();
    },
    onTouchEnd: end,
    onTouchCancel: end,
  };
}

const CHEVRON = { up: "M5 15l7-7 7 7", down: "M5 9l7 7 7-7", left: "M15 5l-7 7 7 7" } as const;

function Chevron(props: { to: keyof typeof CHEVRON }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={CHEVRON[props.to]} />
    </svg>
  );
}

const SLIDE_MS = 180;

export type TerminalSlot = {
  handle: TerminalViewHandle | null;
  leaseHeld: boolean;
  ended: boolean;
  handleRef: (handle: TerminalViewHandle | null) => void;
  onLeaseChange: (held: boolean) => void;
  onExit: () => void;
};

/** The agent screen for one AgentModel state and one device's access; no effects of its own beyond the terminal's. */
export function AgentBody(props: {
  bridge: KairosBridge;
  agentId: string;
  state: AgentState;
  device: DeviceAccess;
  now: number;
  onBack: () => void;
  onRetry: () => void;
  terminal: TerminalSlot;
  /** KAI-186: the task's session grid. */
  onZoomOut?: () => void;
}) {
  const { bridge, agentId, state, device, now, terminal } = props;
  const screenRef = usePinch(props.onZoomOut === undefined ? {} : { onIn: props.onZoomOut });
  const { vm, error } = state;
  // KAI-122: a scroll in the terminal expands it over the task info; a new
  // AgentBody (leaving the Agent tab, or another agent) starts collapsed.
  const [expanded, setExpanded] = useState(false);
  // KAI-158: folding by the arrow or a swipe slides the terminal to its new place. A scroll does
  // not: the finger is on the text, which must not move under it.
  const terminalRef = useRef<HTMLElement>(null);
  const slideFrom = useRef<number | null>(null);
  const fold = (next: boolean) => {
    slideFrom.current = terminalRef.current?.getBoundingClientRect().top ?? null;
    setExpanded(next);
  };
  useLayoutEffect(() => {
    const el = terminalRef.current, from = slideFrom.current;
    slideFrom.current = null;
    if (el === null || from === null || typeof el.animate !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    el.animate([{ transform: `translateY(${from - el.getBoundingClientRect().top}px)` }, { transform: "none" }], { duration: SLIDE_MS, easing: "ease-out" });
  }, [expanded]);
  const swipeUp = useSwipe("up", () => fold(true));
  const swipeDown = useSwipe("down", () => fold(false));
  // Round 4: Settings › Terminal line breaks and text size, followed live.
  const termPrefs = useSyncExternalStore(onTerminalPrefs, terminalPrefsSnapshot, terminalPrefsSnapshot);
  const [note, setNote] = useState<SendNote | null>(null);
  // KAI-176: text typed on the Mac sits in the agent's input row, which the prompt line covers.
  const [macDraft, setMacDraft] = useState<string | null>(null);
  // KAI-176: the terminal and its prompt line take their colors from Settings › Appearance.
  const termTheme = useTerminalTheme();
  // KAI-158: this agent's Chat or Terminal view; null follows Settings › Appearance › Agent view.
  const chatDefault = useChatPrefs().view;
  const [ownView, setOwnView] = useState<AgentView | null>(null);
  const view = ownView ?? chatDefault;
  const switchable = vm !== null && vm.agent.runtime !== null && chatSupported(vm.agent.provider);
  const chat = switchable && view === "chat";
  const back = <button className="m-back" onClick={props.onBack} aria-label="Back to Tasks"><Chevron to="left" /></button>;
  const tools = !switchable && props.onZoomOut === undefined ? null : (
    <div className="m-agent-nav" {...(vm === null ? {} : swipeUp)}>
      {switchable ? <AgentViewSwitch view={view} onChange={setOwnView} /> : null}
      {props.onZoomOut !== undefined ? (
        <button className="m-grid-open" onClick={props.onZoomOut} aria-label="All sessions of this task" title="All sessions (pinch to zoom out)"><GridIcon /><span>Sessions</span></button>
      ) : null}
    </div>
  );
  if (vm === null) {
    return (
      <div ref={screenRef} className="m-screen m-agent-screen">
        <div className="m-agent-line">{back}</div>
        {tools}
        {error !== null ? (
          <div className="banner bad" role="alert">Could not load this agent: {error} <button onClick={props.onRetry}>Retry</button></div>
        ) : <Empty>Loading…</Empty>}
      </div>
    );
  }

  const { agent, task } = vm;
  const status = agent.status == null ? null : state.stale ? { ...agent.status, stale: true } : agent.status;
  const cli = cliLabel(agent);
  const agentName = agent.title ?? cli;
  const allRecords = agent.attention ?? task.attention?.filter((r) => r["agent_id"] === agentId) ?? [];
  const records = allRecords.filter((r) => r["resolved_at"] == null);
  // KAI-127: the records decide ready for review (unread) or idle (viewed) for a finished turn.
  const statusText = status === null ? null : formatStateAge(status, now, allRecords);
  const activityAge = ageSince(agent.activity_at, now);
  const completion = completionLabel(status, agent.latest_completion, now)?.text ?? null;
  const latest = agent.activity != null && agent.activity !== ""
    ? { text: agent.activity, meta: joinDisplayParts(["activity", ...(activityAge === null ? [] : [activityAge])]) }
    : completion !== null ? { text: completion, meta: "completion" } : null;
  const runtime = agent.runtime;
  // KAI-193 L5 (M21 section 8): another Mac's agent shows its owner and the state the owner last sent.
  const host = hostTagOf(agent);
  const blocked = ownerBlocked(agent, now);
  const badge = host === null ? null : hostBadge(host, now);
  const canDismiss = allows(device, "respond") && blocked === null;
  const canOperate = allows(device, "operate");

  return (
    <div ref={screenRef} className={`m-screen m-agent-screen${state.stale ? " stale" : ""}${expanded ? " expanded" : ""}`}>
      {expanded ? (
        <button className="m-agent-strip" onClick={() => fold(false)} aria-label="Show task info" aria-expanded={false} {...swipeDown}>
          <span className="m-strip-title">{task.title}</span>
          <span className={`m-dim tone-${statusTone(status, allRecords)}`}>{statusText ?? ""}</span>
          <Chevron to="down" />
        </button>
      ) : (
        <>
          <div className="m-agent-line" {...swipeUp}>
            {back}
            <h2><span className="m-line-task">{task.title}</span><span className="m-line-agent">{joinDisplayParts(["", agentName])}</span></h2>
            <button type="button" className="m-fold" onClick={() => fold(true)} aria-label="Hide task info" title="Hide task info (or swipe up)" aria-expanded={true}><Chevron to="up" /></button>
          </div>
          {tools}
        </>
      )}
      <header className="m-agent-head" {...swipeUp}>
        {badge !== null ? <p><span className={`m-host-badge${badge.offline ? " offline" : ""}`} title={badge.title} data-testid="agent-host">{badge.text}</span></p> : null}
        <p className={`m-status tone-${statusTone(status, allRecords)}`}>{agent.title != null ? <span className="m-dim">{joinDisplayParts([cli, ""])}</span> : null}<span data-testid="agent-status">{statusText ?? (host === null ? "status unknown" : `last reported: ${hostStateText(host, now) ?? "nothing yet"}`)}</span></p>
        {latest !== null ? (
          <p className="m-latest"><span>{latest.text}</span> <span className="m-dim">{latest.meta}</span></p>
        ) : null}
        {error !== null ? <div className="banner bad" role="alert">{error} <button onClick={props.onRetry}>Retry</button></div> : null}
      </header>

      {records.length > 0 ? (
        <section className="m-att" aria-label="Needs attention" {...swipeUp}>
          <h3>Needs attention</h3>
          <ul>
            {records.map((r) => <AttentionItem key={String(r["attention_id"])} bridge={bridge} record={r} canDismiss={canDismiss} now={now} onDone={props.onRetry} />)}
          </ul>
          {!canDismiss ? <p className="m-access-note">{blocked ?? accessReason(device, "respond")}</p> : null}
        </section>
      ) : null}

      <section ref={terminalRef} className="m-terminal" aria-label="Terminal" style={terminalColorVars(termTheme)}>
        {runtime === null && host !== null ? <p className="m-host-note">{blocked ?? `This agent runs on ${host.label}. Its terminal opens on ${host.label}, or on this phone once it is paired with ${host.label}.`}</p>
          : runtime === null ? <Empty>No terminal: this agent is not running.</Empty> : (
          <AgentTerminal key={`${runtime.session_id}/${runtime.runtime_epoch}`} bridge={bridge} viewKey={runtime}
            provider={agent.provider} view={view} busy={status !== null && statusTone(status, allRecords) === "working"} ended={terminal.ended}
            composer={canOperate} placeholder={macDraft === null ? undefined : `On the ${remoteHost()}: ${macDraft}`}
            leaseOnOpen={device.kind === "local"} readOnly={!(canOperate && (terminal.leaseHeld || device.kind === "local"))}
            earlierOutput={canOperate} follow onUserScroll={() => setExpanded(true)}
            reflow={chat || termPrefs.lineBreaks === "wrap" ? { fontSize: termPrefs.textSize } : null}
            handleRef={terminal.handleRef} onLeaseChange={terminal.onLeaseChange} onExit={terminal.onExit}
            inputSlot={promptAllowed(device)
              ? <PromptLine handle={terminal.handle} provider={agent.provider} ended={terminal.ended} size={promptTextSize(termPrefs)} macDraft={macDraft} onSent={setNote} />
              : undefined}
            onInputDraft={setMacDraft} over={<AgentNoticeLines agent={agent} />} />
        )}
      </section>

      {runtime !== null ? <OperateSection device={device} handle={terminal.handle} leaseHeld={terminal.leaseHeld} ended={terminal.ended} note={note} chat={chat} /> : null}
    </div>
  );
}

/** The prompt line shows for a phone with Operate access; the desktop's own terminal already holds the keyboard. */
function promptAllowed(device: DeviceAccess): boolean {
  return device.kind !== "local" && accessReason(device, "operate") === null;
}

function OperateSection(props: { device: DeviceAccess; handle: TerminalViewHandle | null; leaseHeld: boolean; ended: boolean; note: SendNote | null; chat: boolean }) {
  if (props.device.kind === "local") return null; // The desktop's own terminal already holds the keyboard.
  const reason = accessReason(props.device, "operate");
  if (reason !== null) return <p className="m-access-note">Read-only. {reason}</p>;
  return <OperateBar handle={props.handle} leaseHeld={props.leaseHeld} ended={props.ended} note={props.note} chat={props.chat} />;
}
