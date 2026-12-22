// M15 section 6: the agent header over the terminal view. Mobile counterpart:
// mobile/AgentScreen.tsx (mobile/parity.ts) wraps this pane; keep both working. Identity, stage,
// the shared formatStatus line with source and age ticking once a second,
// open attention records with Acknowledge, the latest completion, daemon
// state, and the actions of section 6.3 under the command rule (section 6.5).
// The header re-reads agent.get and task.get after every load restart
// (section 6.4). Status changes never move keyboard focus (section 6.6).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AttentionRecord, StatusView } from "@kairos/ksp/ksp";
import { attentionRecordWord, attentionTone, formatStateAge, formatStatus, statusTone } from "@kairos/domain/format-status";
import { agentSummary } from "@kairos/domain/notifications";
import type { KairosBridge } from "./bridge.js";
import { runCommand, type CommandPhase } from "./commands.js";
import { useNow } from "./hooks.js";
import { sendFeedback, StatusMarkerPopover } from "./StatusMarker.js";
import { AgentNotices } from "./agent-notices.js";
import type { TerminalViewHandle } from "./TerminalView.js";
import { AgentModel } from "./agent-state.js";
import { completionLabel } from "./completion.js";
import { fieldLabel, relaunchFlags, relaunchPlan, relaunchRuntime, rememberField, rememberedField } from "./launch-options.js";
import type { ListModel } from "./load.js";
import { useMarkViewed } from "./viewed.js";
import { endCauseText, loadEndCause, pausedCause, pausedText, type SessionEndCause } from "./session-end-cause.js";
import { RUN_WORD, resumableRuntime, runAgent, runControl, runFailure, useRunState } from "./agent-run.js"; // KAI-220
import { HostBadge, hostStateText, hostTagOf, ownerBlocked } from "./peer-host.js"; // KAI-193 L5
import { AgentTerminal, AgentViewSwitch, chatSupported } from "./chat/AgentTerminal.js"; // KAI-299
import { useChatPrefs, type AgentView } from "./chat/chat-prefs.js";
import { useChatFileLinkOpener } from "./chat/useChatFileLink.js"; // KAI-338
import { useWorkbenchIntents } from "./workbench/intents.js";
import { remoteHost } from "@kairos/domain/host";
import type { QueueAgent, QueueTask } from "./api/tasks.js"; // KAI-335: the status line's menu
import { isPairedClient, roleMenuItems } from "./agent-role.js";
import { agentDisplayTitle } from "./queue/agent-labels.js";
import { MenuButton, type MenuItem } from "./queue/Menu.js";
import { otherLiveAgents, resolveFailure, resolveItems, resolveMenu, runItems, runResolve, type ResolvePlan } from "./supervise/resolve.js";
import { findTask, resolveSteps, type OwnTask } from "./supervise/resolve-steps.js";

const RESUMABLE = new Set(["sleeping", "failed", "cancelled"]);
const TERMINATE_GRACE_MS = 5_000; // M15 section 8
/** After a terminate's grace, how long to wait before the degraded-mode list re-read. */
const LIST_SETTLE_MS = 1_000;

function ActionButton(props: {
  label: string;
  progressLabel: string;
  danger?: boolean;
  confirm?: string;
  disabled?: boolean;
  onRun: (onPhase: (p: CommandPhase) => void) => Promise<CommandPhase>;
}) {
  const [phase, setPhase] = useState<CommandPhase | null>(null);
  // In-app confirmation: window.confirm is a no-op in WKWebView (KAI-073
  // inventory risk 13), so a destructive action asks inline instead.
  const [asking, setAsking] = useState(false);
  const locked = useRef(false);
  const busy = phase?.phase === "running" || phase?.phase === "review";
  const run = () => {
    if (locked.current) return;
    locked.current = true;
    void props.onRun(setPhase).then((result) => {
      if (result.phase !== "review") locked.current = false;
    }).catch((error: unknown) => {
      locked.current = false;
      setPhase({ phase: "failed", message: (error as Error).message });
    });
  };
  if (asking && props.confirm !== undefined) {
    return (
      <span className="confirm" role="group" aria-label={props.confirm}
        onKeyDown={(event) => { if (event.key === "Escape") setAsking(false); }}>
        <span>{props.confirm} </span>
        <button className={props.danger === true ? "danger" : ""} disabled={busy || props.disabled === true}
          onClick={() => { setAsking(false); run(); }}>{props.label}</button>
        {" "}
        <button autoFocus onClick={() => setAsking(false)}>Cancel</button>
      </span>
    );
  }
  return (
    <span>
      <button
        className={props.danger === true ? "danger" : ""}
        disabled={busy || props.disabled === true}
        onClick={() => {
          if (locked.current) return;
          if (props.confirm !== undefined) setAsking(true);
          else run();
        }}
      >
        {phase?.phase === "running" ? phase.label : phase?.phase === "review" ? "Needs a human" : props.label}
      </button>
      {phase?.phase === "failed" ? <span className="mark-error"> {phase.message}</span> : null}
    </span>
  );
}

export function AgentPane(props: { bridge: KairosBridge; agentId: string; loads: ListModel; stateModel?: AgentModel; onTerminalHandle?: (handle: TerminalViewHandle | null) => void; onClose?: () => void; visible?: boolean; active?: boolean }) {
  const { bridge, agentId } = props;
  const model = useMemo(() => props.stateModel ?? new AgentModel(props.loads, agentId), [props.stateModel, props.loads, agentId]);
  const state = useSyncExternalStore((notify) => model.subscribe(notify), () => model.current, () => model.current);
  const { vm, error } = state;
  const [markerStatus, setMarkerStatus] = useState<StatusView | null>(null);
  const [markFailed, setMarkFailed] = useState(false);
  // KAI-335: a resolve action from the status menu: the one waiting for its confirm, the running one's words, and the last failure.
  const [pendingResolve, setPendingResolve] = useState<ResolvePlan | null>(null);
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  const [resumeUnavailable, setResumeUnavailable] = useState<string | null>(null);
  // Relaunch's provider field, per provider; starts from what this device last launched with.
  const [relaunchFields, setRelaunchFields] = useState<Record<string, string>>({});
  const terminalHandle = useRef<TerminalViewHandle | null>(null);
  // KAI-299: this pane's Chat or Terminal view; null follows Settings › Appearance › Agent view.
  const chatDefaults = useChatPrefs();
  const [paneView, setPaneView] = useState<AgentView | null>(null);
  // KAI-338: clickable file links in the Chat view open in Review (or prompt outside Kairos roots).
  const intents = useWorkbenchIntents();
  const fileLinks = useChatFileLinkOpener(bridge, intents, {
    agent_id: agentId,
    ...(vm?.agent.task_id !== undefined ? { task_id: vm.agent.task_id } : {}),
    ...(vm?.task.project_id !== undefined ? { project_id: vm.task.project_id } : {}),
  });
  const now = useNow();
  const status = vm?.agent.status == null ? null : state.stale ? { ...vm.agent.status, stale: true } : vm.agent.status;
  // The agent's attention records: its own, else the task's records naming it.
  const records = vm === null ? [] : vm.agent.attention ?? vm.task.attention?.filter((record) => record["agent_id"] === agentId) ?? [];
  // KAI-127: the visible, active agent panel is the agent the user is looking at.
  useMarkViewed(bridge, records, props.visible !== false && props.active === true);
  const shown = useRef(status);
  useLayoutEffect(() => { shown.current = status; });
  const openMarker = () => { if (shown.current !== null) setMarkerStatus(structuredClone(shown.current)); };

  useEffect(() => {
    model.start();
    return () => model.dispose();
  }, [model]);

  const load = () => model.refresh();
  const run = useRunState(bridge, agentId);

  // KAI-156: an ended runtime may have been ended by kairosd for idle (--exit-when-idle / --exit-when-done).
  const [endCause, setEndCause] = useState<{ key: string; cause: SessionEndCause | null } | null>(null);
  // KAI-220: kairosd clears `runtime` once a session ends, so the status names the ended one.
  const endedRuntime = vm === null ? null : resumableRuntime(vm.agent);
  const endedTask = vm?.agent.task_id ?? null;
  const endedSession = endedRuntime?.session_id ?? null;
  const endedEpoch = endedRuntime?.runtime_epoch ?? null;
  const endedKey = endedSession !== null && vm?.agent.status != null && (vm.agent.status.ended != null || ["sleeping", "cancelled", "failed"].includes(vm.agent.status.state))
    ? `${endedSession}/${String(endedEpoch)}` : null;
  useEffect(() => {
    if (endedKey === null || endedTask === null || endedSession === null || endedEpoch === null) return;
    const gone = new AbortController();
    loadEndCause((type, body) => bridge.ksp.call(type, body), endedTask, { session_id: endedSession, runtime_epoch: endedEpoch })
      .then((cause) => { if (!gone.signal.aborted) setEndCause({ key: endedKey, cause }); })
      .catch(() => { /* The line is a courtesy; the status line still shows the state. */ });
    return () => { gone.abort(); };
  }, [bridge, endedKey, endedTask, endedSession, endedEpoch]);

  // ⌘⇧S opens the marker while the view has focus (M15 section 6.2).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && e.shiftKey && e.key.toLowerCase() === "s" && e.target instanceof Node && pane.current?.contains(e.target)) {
        e.preventDefault();
        openMarker();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (error !== null && vm === null) return <div className="pane"><div className="banner bad">agent.get failed: {error}</div></div>;
  if (vm === null) return <div className="pane"><div className="pane-empty">Loading…</div></div>;

  const { agent, task } = vm;
  const stage = (agent as Record<string, unknown>)["stage"] as string | undefined;
  const runtime = agent.runtime;
  const runtimeKey = runtime === null ? null : `${runtime.session_id}/${runtime.runtime_epoch}`;
  const openAttention = records.filter((r) => r["resolved_at"] == null);
  const ended = status?.ended ?? null;
  const completion = completionLabel(status, agent.latest_completion, now);
  // KAI-193 L5 (M21 section 8): another Mac's agent. Its actions go to the owner, off while it is offline.
  const host = hostTagOf(agent);
  const blocked = ownerBlocked(agent, now);

  const acknowledge = (record: AttentionRecord, onPhase: (p: CommandPhase) => void) =>
    runCommand({
      type: "attention.set",
      progressLabel: "Acknowledging…",
      call: (type, body) => bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] }),
      onPhase: (p) => {
        onPhase(p);
        if (p.phase === "done") void load();
      },
    });

  const terminate = (onPhase: (p: CommandPhase) => void) =>
    runCommand({
      type: "session.terminate",
      progressLabel: "Terminating…",
      call: (type, body) => bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, ...runtime, grace_ms: TERMINATE_GRACE_MS }),
      onPhase: (p) => {
        onPhase(p);
        if (p.phase === "done") {
          void load();
          // Degraded mode only: the list row re-reads now and after the grace, when the ended state lands.
          props.loads.commandSucceeded(agent.task_id, TERMINATE_GRACE_MS + LIST_SETTLE_MS);
        }
      },
    });

  const resume = (onPhase: (p: CommandPhase) => void) =>
    runCommand({
      type: "session.resume",
      progressLabel: "Resuming…",
      call: (type, body) => bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, session_id: runtime?.session_id }),
      onPhase: (p) => {
        onPhase(p);
        if (p.phase === "failed" && p.message.includes("E_RESUME_NOT_AVAILABLE")) setResumeUnavailable(runtimeKey);
        if (p.phase === "done") { void load(); props.loads.commandSucceeded(agent.task_id); }
      },
    });

  // Relaunch (M15 section 6.3, aligned to M8 section 6.3): see relaunchPlan.
  // An orphaned or ended generic agent may no longer carry `runtime`, but its
  // status names the last session; session.resume reruns that session's
  // recorded argv. If kairosd refuses (E_RESUME_NOT_AVAILABLE, for example a
  // launch that never spawned), the pane falls back to the command field.
  const { runtime: resumable, key: lastRuntimeKey } = relaunchRuntime(agent, resumeUnavailable);
  const relaunchViaResume = agent.provider === "generic" && resumable !== null;
  const relaunchField = agent.provider === "codex" || agent.provider === "kimi" || agent.provider === "claude" || agent.provider === "copilot" || agent.provider === "gemini" || agent.provider === "antigravity" || agent.provider === "openrouter" || agent.provider === "grok" || agent.provider === "opencode" ? "" : relaunchFields[agent.provider] ?? rememberedField(agent.provider);
  const relaunch = (onPhase: (p: CommandPhase) => void): Promise<CommandPhase> => {
    const plan = relaunchPlan({ provider: agent.provider, taskId: agent.task_id, agentId, runtime: agent.provider === "generic" ? resumable : runtime, field: relaunchField, flags: relaunchFlags(agent.provider) });
    if (!plan.ok) {
      const failed: CommandPhase = { phase: "failed", message: plan.message };
      onPhase(failed);
      return Promise.resolve(failed);
    }
    if (!plan.viaResume) rememberField(agent.provider, relaunchField);
    return runCommand({
      type: plan.type,
      progressLabel: "Relaunching…",
      call: (type, body) => bridge.ksp.call(type, body),
      body: (commandId) => plan.body(commandId, terminalHandle.current?.dimensions() ?? { cols: 80, rows: 24 }),
      onPhase: (p) => {
        onPhase(p);
        if (p.phase === "failed" && plan.viaResume && p.message.includes("E_RESUME_NOT_AVAILABLE")) setResumeUnavailable(lastRuntimeKey);
        if (p.phase === "done") { void load(); props.loads.commandSucceeded(agent.task_id); }
      },
    });
  };

  // KAI-220: Pause and Play, sharing the agent row's command.
  const control = runControl(agent, bridge, run);
  const runError = runFailure(agent, bridge, run);
  const paused = pausedCause(agent);
  const toggleRun = () => {
    if (control === null || control.busy || control.blocked !== null) return;
    void runAgent(bridge, agent, control.action, () => { void load(); props.loads.refreshTask(agent.task_id); });
  };

  // KAI-335: the status line opens the queue row's menu: Pause or Play, the agent and task actions, the role,
  // and the status marker. kairosd takes agent.update only on its own Mac, so a paired phone and another
  // Mac's agent get no agent or task actions.
  const canResolve = host === null && !isPairedClient(bridge);
  const named = agent as QueueAgent;
  const own: OwnTask = { task: () => (model.current.vm?.task ?? null) as QueueTask | null, subscribe: (listener) => model.subscribe(listener) };
  const ownTask = (): QueueTask => findTask(props.loads, agent.task_id, own) ?? (task as QueueTask);
  const nameIn = (of: QueueTask): string => agentDisplayTitle(agent, { title: of.title, summary: of.summary ?? null, agentCount: of.agents?.length ?? 0 });
  const resolve = (plan: ResolvePlan) => {
    const target = ownTask();
    setResolveError(null);
    setResolving(plan.progress);
    void runResolve(plan, target, named, resolveSteps(bridge, props.loads, own)).then((result) => {
      if (!result.ok) setResolveError(resolveFailure(result, nameIn(target)));
    }, (failure: unknown) => setResolveError((failure as Error).message)).finally(() => { setResolving(null); void load(); });
  };
  const markRight = async () => {
    if (shown.current === null) return;
    try {
      await sendFeedback(bridge, { agent_id: agentId, verdict: "right", correct: null, note: null, surface: "header", shown: shown.current });
      setMarkFailed(false);
    } catch { setMarkFailed(true); } finally { terminalHandle.current?.focus(); }
  };
  const statusItems = (): MenuItem[] => {
    const target = ownTask();
    const marks: MenuItem[] = status === null ? [] : [
      { label: "Status wrong?", onSelect: openMarker },
      { label: "Status is right", onSelect: () => void markRight() },
    ];
    const actions = !canResolve ? runItems(control, toggleRun) : resolveItems({
      plans: resolveMenu(target, named, nameIn(target), now), roleItems: roleMenuItems(bridge, props.loads, named), othersLive: otherLiveAgents(target, named),
      control, onRun: toggleRun, onRequest: (plan) => { if (plan.confirm !== null) setPendingResolve(plan); else resolve(plan); },
    });
    return [...actions, ...(actions.length > 0 && marks.length > 0 ? [{ kind: "separator" as const }] : []), ...marks];
  };
  const statusText = resolving ?? control?.note ?? (paused !== null ? pausedText(paused, now) : status === null ? "status unknown" : formatStateAge(status, now, records));

  const canRestart = status !== null && (RESUMABLE.has(status.state) || ended !== null);
  const cannotResume = agent.provider === "generic" || runtime === null || (runtimeKey !== null && resumeUnavailable === runtimeKey);
  const showResume = canRestart && !cannotResume && control === null;
  const showRelaunch = canRestart && (cannotResume || control?.blocked != null) && (control === null || control.blocked !== null || runError !== null);

  return (
    <div className="pane" ref={pane}>
      <AgentNotices agent={ended === null ? agent : agent.messages_waiting === undefined ? {} : { messages_waiting: agent.messages_waiting }} />
      {error !== null ? <div className="banner bad">Header refresh failed: {error}</div> : null}
      <div className="header">
        <h2>
          {task?.title ?? agent.task_id.slice(0, 8)} {task !== null ? <span className="badge">{task.status}</span> : null}
        </h2>
        <div className="row">
          {props.onClose !== undefined ? <button data-command="close-view" onClick={props.onClose}>Close view</button> : null}
          <span>
            {String((agent as Record<string, unknown>)["title"] ?? agentId.slice(0, 8))} · {agent.provider}
          </span>
          {stage !== undefined ? <span className="badge">{stage}</span> : null}
          {runtime !== null && chatSupported(agent.provider) ? (
            <AgentViewSwitch view={paneView ?? chatDefaults.view} onChange={setPaneView} />
          ) : null}
          {host !== null ? <HostBadge tag={host} now={now} /> : null}
          {status === null && host !== null ? (
            <span className="muted">{hostStateText(host, now) === null ? `no state from ${host.label} yet` : `last reported: ${hostStateText(host, now)}`}</span>
          ) : status !== null || canResolve || control !== null ? (
            <MenuButton className={`status-line tone-${statusTone(status, records)}`} ariaLabel={`Status: ${statusText}. Agent actions`} contextMenu disabled={resolving !== null}
              title={`${status === null ? statusText : formatStatus(status, now, undefined, records)}\nClick for this agent's actions`} items={statusItems}
              label={<>{statusText} <span aria-hidden="true">▾</span></>} />
          ) : (
            <span className="muted">status unknown</span>
          )}
          {markFailed ? <span className="mark-error" role="alert">Mark not saved</span> : null}
        </div>
        {pendingResolve !== null ? (
          <div className="fq-confirm" role="alertdialog" aria-label={pendingResolve.label}>
            <span>{pendingResolve.confirm}</span>
            <button type="button" onClick={() => setPendingResolve(null)}>Keep</button>
            <button type="button" className={pendingResolve.danger ? "danger" : "primary"} onClick={() => { setPendingResolve(null); resolve(pendingResolve); }}>{pendingResolve.label}</button>
          </div>
        ) : null}
        {resolveError !== null ? <div className="row"><span className="mark-error" role="alert">{resolveError}</span> <button type="button" onClick={() => setResolveError(null)}>Dismiss</button></div> : null}
        {endCause !== null && endCause.key === endedKey && endCauseText(endCause.cause) !== null ? (
          <div className="row">
            <span className="badge" data-end-cause={endCause.cause?.reason}>{endCauseText(endCause.cause)}</span>
          </div>
        ) : null}
        {completion !== null ? (
          <div className="row">
            <span className="badge">{completion.text}</span>
          </div>
        ) : null}
        {openAttention.map((record) => (
          <div className={`attention-item tone-${attentionTone(record)}`} key={String(record["attention_id"])}>
            {/* KAI-127: the status line's word and color; Kairos's own summary would only repeat it. */}
            <span className="attention-word">{attentionRecordWord(record)}</span>
            {agentSummary(record) !== null ? <span>{agentSummary(record)}</span> : null}
            <ActionButton label={record["acknowledged_at"] == null ? "Acknowledge" : "Acknowledged"} disabled={record["acknowledged_at"] != null || blocked !== null} progressLabel="Acknowledging…" onRun={(onPhase) => acknowledge(record, onPhase)} />
            {blocked !== null ? <span className="muted"> {blocked}</span> : null}
          </div>
        ))}
        <div className="row">
          {control !== null ? (
            <span>
              <button disabled={control.busy || control.blocked !== null} aria-busy={control.busy} title={control.title} onClick={toggleRun}>
                {control.busy ? control.label : RUN_WORD[control.action]}
              </button>
              {control.blocked !== null ? <span className="muted"> {control.blocked}</span> : null}
              {runError !== null ? <span className="mark-error" role="alert"> {runError}</span> : null}
            </span>
          ) : null}
          {runtime !== null && ended === null ? (
            <ActionButton label="Terminate" progressLabel="Terminating…" danger confirm="Terminate this session?" onRun={terminate} />
          ) : null}
          {showResume ? <ActionButton label="Resume" progressLabel="Resuming…" onRun={resume} /> : null}
          {showRelaunch ? (
            <span>
              <ActionButton label="Relaunch (fresh conversation)" progressLabel="Relaunching…" onRun={relaunch} />
              {/* KAI-099: Codex and Kimi relaunch the installed CLI; only a generic command needs typing. */}
              {relaunchViaResume || agent.provider === "codex" || agent.provider === "kimi" || agent.provider === "claude" || agent.provider === "copilot" || agent.provider === "gemini" || agent.provider === "antigravity" || agent.provider === "openrouter" || agent.provider === "grok" || agent.provider === "opencode" ? null : (
                <input className="launch-field" aria-label={fieldLabel(agent.provider)} title={fieldLabel(agent.provider)} placeholder={fieldLabel(agent.provider)}
                  value={relaunchField} spellCheck={false}
                  onChange={(e) => { const value = e.target.value; setRelaunchFields((fields) => ({ ...fields, [agent.provider]: value })); }} />
              )}
              {agent.provider === "generic" ? <span className="muted"> no conversation continuity</span> : null}
            </span>
          ) : null}
        </div>
        {markerStatus !== null ? (
          <StatusMarkerPopover
            bridge={bridge}
            agentId={agentId}
            surface="header"
            shown={markerStatus}
            onClose={() => {
              setMarkerStatus(null);
              // Keyboard focus returns to the terminal (M15 section 6.2).
              terminalHandle.current?.focus();
            }}
          />
        ) : null}
      </div>
      {runtime !== null ? (
        <AgentTerminal
          provider={agent.provider}
          view={paneView ?? chatDefaults.view}
          busy={status !== null && statusTone(status, records) === "working"}
          bridge={bridge}
          viewKey={runtime}
          visible={props.visible !== false}
          onExit={() => { void load(); }}
          onOpenFileLink={fileLinks.onOpenFileLink}
          fileLinkNotice={fileLinks.fileLinkNotice}
          onShowTerminal={() => setPaneView("terminal")}
          handleRef={(h) => {
            terminalHandle.current = h;
            props.onTerminalHandle?.(h);
          }}
        />
      ) : host !== null ? (
        <div className="pane-empty fq-host-note">{blocked ?? `This agent runs on ${host.label}. Its terminal opens on ${host.label}; this ${remoteHost()} shows the state ${host.label} last sent.`}</div>
      ) : (
        <div className="pane-empty">{status !== null ? formatStateAge(status, now, records) : "No runtime"}</div>
      )}
    </div>
  );
}
