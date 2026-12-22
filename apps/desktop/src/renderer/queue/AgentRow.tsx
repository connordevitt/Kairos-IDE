// An agent row inside a task card (M16 section 4.2): CLI glyph, title,
// stage, the KAI-104 label line (CLI · model · effort), scope, and live
// activity phrase (rules in agent-labels.ts), status pill with source and age from the shared formatter, open
// attention as count plus newest kind, completion, and the M15 status marker
// ("Status wrong?" / "Status is right", surface "sidebar"). Clicking opens the
// agent through WorkbenchIntents; attention styles the row but never selects
// or opens it (M16 section 6). KAI-296: a right-click on the row (its status pill
// included) and its ⋯ menu offer one menu: Play or Pause, rename, scope, the
// Supervise pane's agent and task actions (Agent done, Archive agent, Complete
// task, …; supervise/resolve.ts), the role, and the status marker. It closes on
// any click outside it.
import { useRef, useState } from "react";
import type { AgentView, AttentionRecord, StatusView } from "@kairos/ksp/ksp";
import { attentionCounts, attentionRecordWord, attentionTone, formatStateAge, formatStatus, joinDisplayParts, leadAttention, statusTone, type StatusTone } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import { completionLabel, completionTone } from "../completion.js";
import { useNow } from "../hooks.js";
import { sendFeedback, StatusMarkerPopover } from "../StatusMarker.js";
import type { ListModel } from "../load.js";
import { AGENT_DESCRIPTION_MAX, AGENT_TITLE_MAX, type QueueAgent, type QueueTask } from "../api/tasks.js";
import { ContextMenu, MenuButton, type MenuItem } from "./Menu.js";
import { otherLiveAgents, resolveFailure, resolveItems, resolveMenu, runItems, runResolve, type ResolvePlan } from "../supervise/resolve.js";
import { resolveSteps } from "../supervise/resolve-steps.js";
import { resumeRevision, runAgentUpdate } from "./task-commands.js";
import { IconEllipsis, ProviderGlyph, RunIcon } from "./icons.js";
import { RUN_WORD, runAgent, runControl, runFailure, useRunState } from "../agent-run.js"; // KAI-220
import { RoleBadge, isOrchestrator, roleMenuItems, useRoleDropClass } from "../agent-role.js"; // KAI-236
import { pausedCause, pausedText } from "../session-end-cause.js";
import { HostBadge, hostStateText, hostTagOf } from "../peer-host.js"; // KAI-193 L5
import { agentDevice, DeviceTag, runsOnText, useThisDeviceLabel } from "../device-origin.js"; // KAI-300
import { agentActivity, agentDisplayTitle, agentGlyphKey, agentLabel, agentLabelParts, agentScope, agentSpecParts, agentStartedAt, formatShortTime, type AgentTaskContext } from "./agent-labels.js";
import { formatTimestamp } from "./queue-view.js";

/**
 * KAI-127: the status colors come from the shared rule in @kairos/domain (statusTone), re-exported
 * here so the compact queue and Supervise keep importing it beside the row.
 */
export { statusTone };

export type AttentionSummary = { text: string; tone: StatusTone };

/**
 * The open-attention badge: how many records still call for the user, and the most urgent one's word
 * in the status line's words (KAI-105/KAI-118's attentionWord), so the badge never reads
 * "waiting_input" beside a pill that says "idle" — one agent, one status wording. KAI-127: a finished
 * turn the user has viewed no longer counts, and the badge takes its lead record's color (error, then
 * needs-you, then review).
 */
export function attentionSummary(records: readonly AttentionRecord[] | undefined): AttentionSummary | null {
  const counted = (records ?? []).filter(attentionCounts);
  const lead = leadAttention(counted);
  if (lead === null) return null;
  return { text: joinDisplayParts([String(counted.length), attentionRecordWord(lead)]), tone: attentionTone(lead) };
}

/**
 * The agent's main label (KAI-104): its title (KAI-091 lane 10 agent.update), else the task's
 * title when it is the task's only agent, else "<CLI> agent". A blank title counts as none.
 */
export const agentTitle = (agent: AgentView, task?: AgentTaskContext): string => agentDisplayTitle(agent, task);
/** The agent's one-line description, or null (KAI-091 lane 10). */
export const agentDescription = (agent: AgentView): string | null => {
  const description = (agent as Record<string, unknown>)["description"];
  return typeof description === "string" && description.trim() !== "" ? description : null;
};

type AgentEdit = { field: "title" | "description"; value: string; conflict: boolean };

export function AgentRow(props: {
  bridge: KairosBridge;
  agent: AgentView;
  selected: boolean;
  onOpen: () => void;
  stale?: boolean;
  restoreTerminalFocus?: (() => void) | undefined;
  /** With a model, the row offers Rename agent and Edit description (agent.update). */
  model?: ListModel | undefined;
  /** KAI-133/KAI-331: the condensed card's minimalist row — one line without provider until clicked. */
  compact?: boolean | undefined;
  /** KAI-331: when compact, expands the agent component into full details (only when clicked). Defaults to `selected`. */
  expanded?: boolean | undefined;
  /** The owning task's title, summary, and agent count, for the title and scope fallbacks (KAI-104). */
  task?: AgentTaskContext | undefined;
  /** KAI-296: the owning task, which with a model adds the agent and task actions (Archive agent, Complete task, …) to the menus. */
  queueTask?: QueueTask | undefined;
}) {
  const { agent } = props;
  const named = agent as QueueAgent;
  const [edit, setEdit] = useState<AgentEdit | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editMessage, setEditMessage] = useState<string | null>(null);
  // The revision the edit started from (Lane 10 AgentView.revision; 0 before it lands).
  const editRevision = useRef(0);
  const finished = useRef(false);
  // KAI-193 L5: another Mac's agent (M21 section 8). Edits go to its owner as owner.agent_update,
  // so they are off while it is offline (the badge says "<Mac> offline").
  const host = hostTagOf(agent);
  const canEdit = props.model !== undefined && (host === null || host.online);
  // KAI-300: the computer the agent runs on. Minimal: in the status tooltip. Maximal: in the row's bottom right corner.
  const device = agentDevice(agent, useThisDeviceLabel());
  const begin = (field: AgentEdit["field"]) => {
    if (!canEdit) return;
    finished.current = false;
    editRevision.current = named.revision ?? 0;
    setEditMessage(null);
    setEdit({ field, value: field === "title" ? (named.title ?? "") : (named.description ?? ""), conflict: false });
  };
  const save = async () => {
    if (edit === null || finished.current || props.model === undefined) return;
    finished.current = true;
    const value = edit.value.trim();
    setEdit(null);
    if (edit.field === "title" && value === "") return;
    const changes = edit.field === "title" ? { title: value } : { description: value === "" ? null : value };
    setEditBusy(true);
    const outcome = await runAgentUpdate(props.bridge, props.model, named, changes, editRevision.current);
    setEditBusy(false);
    if (outcome.ok) return;
    setEditMessage(outcome.message);
    const resume = resumeRevision(outcome, named.revision ?? 0);
    if (outcome.busy === true || resume !== null) {
      if (resume !== null) editRevision.current = resume;
      finished.current = false;
      setEdit({ field: edit.field, value, conflict: resume !== null });
    }
  };
  const cancel = () => { finished.current = true; setEdit(null); setEditMessage(null); };
  const now = useNow();
  const [marker, setMarker] = useState<null | { x: number; y: number; shown: StatusView }>(null);
  const [menu, setMenu] = useState<null | { x: number; y: number; shown: StatusView }>(null);
  const [markError, setMarkError] = useState(false);
  const [pendingResolve, setPendingResolve] = useState<ResolvePlan | null>(null);
  const [resolving, setResolving] = useState<string | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const status = agent.status == null ? null : props.stale ? { ...agent.status, stale: true } : agent.status;
  // KAI-127: the records decide ready for review (unread) or idle (viewed) for a finished turn.
  const records = agent.attention;
  const attention = attentionSummary(records);
  const completion = completionLabel(status, agent.latest_completion, now);
  const stage = (agent as Record<string, unknown>)["stage"] as string | undefined;
  const title = agentTitle(agent, props.task);
  const [cliName, ...labelRest] = agentLabelParts(agent);
  const label = agentLabel(agent);
  const scope = agentScope(agent, props.task);
  const activity = agentActivity(agent, now, props.stale === true);
  // KAI-220: Pause while the agent is live, Play while it sleeps; the row and both menus share one command.
  const run = useRunState(props.bridge, agent.agent_id);
  const control = runControl(agent, props.bridge, run);
  const runError = runFailure(agent, props.bridge, run);
  const toggleRun = () => {
    if (control === null || control.busy || control.blocked !== null) return;
    void runAgent(props.bridge, agent, control.action, () => props.model?.refreshTask(agent.task_id)); // end_cause and runtime as they are once it answered
  };
  // Another Mac's agent shows the state its owner last sent, with its age; never a live status.
  const hostState = host === null ? null : hostStateText(host, now);
  // KAI-220: a running command and a pause name themselves; kairosd's state for a pause is the plain "sleeping".
  const paused = pausedCause(agent);
  const statusText = control?.note != null ? control.note : paused !== null ? pausedText(paused, now) : status === null ? (host === null ? "status unknown" : hostState === null ? `last state unknown (${host.label})` : `${hostState} (${host.label})`) : formatStateAge(status, now, records);
  // The source, activity, and markers stay in the tooltip (KAI-231).
  const fullStatus = status === null ? statusText : formatStatus(status, now, undefined, records);
  const tone = control?.note != null ? "idle" : statusTone(status, records);
  const statusPill = (
    <span
      className={`status fq-status-pill tone-${tone}`}
      title={`${fullStatus}\nStatus, source, and age. Click to mark it wrong.`}
      onClick={(e) => {
        if (status === null) return;
        e.stopPropagation();
        setMarker({ x: e.clientX, y: e.clientY, shown: structuredClone(status) });
      }}
    >
      {resolving ?? statusText}
    </span>
  );

  // KAI-231: the provider glyph is the Pause or Play button. It shows the glyph at rest and the action
  // under the pointer, with keyboard focus, or while a command runs (queue.css), so the button takes no
  // room of its own. The wrapper also takes clicks on the disabled button, so none of them opens the agent.
  const glyph = <ProviderGlyph provider={agentGlyphKey(agent)} />;
  const agentIcon = control === null ? <span className="fq-agent-glyph">{glyph}</span> : (
    <span className="fq-agent-run-slot" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
      <button type="button" className={`fq-agent-run${control.busy ? " busy" : ""}`} disabled={control.busy || control.blocked !== null} aria-busy={control.busy}
        aria-label={control.busy ? `${control.label} ${title}` : `${RUN_WORD[control.action]} agent ${title}`} title={control.title}
        onClick={toggleRun}>
        <span className="fq-run-glyph">{glyph}</span>
        <span className="fq-run-action"><RunIcon action={control.action} /></span>
      </button>
    </span>
  );
  const runErrorNote = runError === null ? null : <div className="fq-agent-run-error" role="alert">{runError}</div>;
  // KAI-236: the orchestrator's icon in the row's bottom right corner, the row as a place to drop it, and the role in both menus.
  const roleItems = canEdit ? roleMenuItems(props.bridge, props.model, named) : [];
  const roleBadge = <RoleBadge bridge={props.bridge} model={canEdit ? props.model : undefined} agent={named} />;
  const roleClass = `${isOrchestrator(named) ? " orchestrates" : ""}${useRoleDropClass(agent.agent_id)}`;
  // KAI-296: the Supervise pane's resolve actions, for an agent of this Mac (another Mac's session ends on its owner).
  const resolveTask = props.model !== undefined && props.queueTask !== undefined && host === null ? props.queueTask : null;
  const resolve = (plan: ResolvePlan) => {
    if (resolveTask === null || props.model === undefined) return;
    setResolveError(null);
    setResolving(plan.progress);
    void runResolve(plan, resolveTask, named, resolveSteps(props.bridge, props.model)).then((result) => {
      setResolving(null);
      if (!result.ok) setResolveError(resolveFailure(result, title));
    });
  };
  const requestResolve = (plan: ResolvePlan) => { if (plan.confirm !== null) setPendingResolve(plan); else resolve(plan); };
  const editItems: MenuItem[] = canEdit ? [{ label: "Rename agent…", onSelect: () => begin("title") }, { label: "Edit scope…", onSelect: () => begin("description") }] : [];
  /** The one menu of the row's right-click and its ⋯ button; `at` places the status marker. */
  const menuItems = (at: { x: number; y: number; shown: StatusView } | null): MenuItem[] => {
    const statusItems: MenuItem[] = status === null || at === null ? [] : [
      { kind: "separator" },
      { label: "Status wrong?", onSelect: () => setMarker(at) },
      { label: "Status is right", onSelect: () => void markRight(at.shown) },
    ];
    if (resolveTask !== null && resolving === null) {
      return [...resolveItems({
        plans: resolveMenu(resolveTask, named, title, now), roleItems, othersLive: otherLiveAgents(resolveTask, named),
        control, onRun: toggleRun, onRequest: requestResolve, agentItems: editItems,
      }), ...statusItems];
    }
    return [...runItems(control, toggleRun), ...editItems, ...roleItems, ...statusItems];
  };
  const hasMenu = status !== null || canEdit || control !== null || resolveTask !== null;

  const markRight = async (shown: StatusView) => {
    if (status === null) return;
    try {
      await sendFeedback(props.bridge, { agent_id: agent.agent_id, verdict: "right", correct: null, note: null, surface: "sidebar", shown });
      setMarkError(false);
    } catch {
      setMarkError(true);
    } finally { props.restoreTerminalFocus?.(); }
  };

  const resolveNotes = (
    <>
      {pendingResolve !== null ? (
        <div className="fq-confirm" role="alertdialog" aria-label={pendingResolve.label} onClick={(e) => e.stopPropagation()}>
          <span>{pendingResolve.confirm}</span>
          <button type="button" onClick={() => setPendingResolve(null)}>Keep</button>
          <button type="button" className={pendingResolve.danger ? "danger" : "primary"} onClick={() => { const plan = pendingResolve; setPendingResolve(null); resolve(plan); }}>{pendingResolve.label}</button>
        </div>
      ) : null}
      {resolveError !== null ? <div className="fq-agent-run-error" role="alert">{resolveError} <button type="button" className="fq-link" onClick={(e) => { e.stopPropagation(); setResolveError(null); }}>Dismiss</button></div> : null}
    </>
  );
  const popovers = (
    <>
      {menu !== null ? <ContextMenu x={menu.x} y={menu.y} ariaLabel={`Actions for agent ${title}`} items={() => menuItems(menu)} onClose={() => setMenu(null)} /> : null}
      {marker !== null && status !== null ? (
        <div className="context-menu" style={{ left: marker.x, top: marker.y, position: "fixed" }} onClick={(event) => event.stopPropagation()}>
          <StatusMarkerPopover bridge={props.bridge} agentId={agent.agent_id} surface="sidebar" shown={marker.shown} onClose={() => { setMarker(null); props.restoreTerminalFocus?.(); }} />
        </div>
      ) : null}
    </>
  );

  // KAI-133 / KAI-331: in minimalist mode, an unclicked agent is a single clean line
  // (title + plain status word and time, no provider). Clicking it expands into a larger
  // component showing the full title, provider/model, effort, and start time.
  const agentExpanded = props.expanded ?? props.selected;
  const compactRow = props.compact === true && !agentExpanded && editMessage === null && runError === null && resolveError === null && pendingResolve === null && (edit === null || (edit.field === "title" && !edit.conflict));
  if (compactRow) {
    return (
      <div
        data-agent-id={agent.agent_id}
        className={`agent-row fq-agent compact${roleClass}${props.selected ? " selected" : ""}${attention !== null ? " needs-attention" : ""}`}
        onClick={() => { if (edit === null) props.onOpen(); }}
        onContextMenu={(e) => {
          if (!hasMenu) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, shown: structuredClone(status ?? ({} as StatusView)) });
        }}
        title={host === null ? "Click to expand agent details and open terminal" : `Click to expand agent details (runs on ${host.label})`}
      >
        <div className="fq-agent-body">
          {edit !== null && edit.field === "title" ? (
            <input className="fq-agent-input" aria-label="Agent name" value={edit.value} maxLength={AGENT_TITLE_MAX} autoFocus placeholder="Agent name"
              onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onBlur={() => void save()}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void save(); else if (e.key === "Escape") cancel(); }} />
          ) : (
            <span className="agent-title" title={canEdit ? `${title}\nDouble-click to rename` : title} onDoubleClick={(e) => { e.stopPropagation(); begin("title"); }}>{title}</span>
          )}
          {host !== null ? <HostBadge tag={host} now={now} /> : null}
          <span
            className={`status fq-status-pill tone-${tone}`}
            title={`${runsOnText(device)}\n${fullStatus}\nStatus, source, and age. Click to mark it wrong.`}
            onClick={(e) => {
              if (status === null) return;
              e.stopPropagation();
              setMarker({ x: e.clientX, y: e.clientY, shown: structuredClone(status) });
            }}
          >
            {resolving ?? statusText}
          </span>
        </div>
        {roleBadge}
        {popovers}
      </div>
    );
  }

  // KAI-331: clicked agent in minimalist mode expands to full title + started time, model, effort, and controls.
  if (props.compact === true) {
    const spec = agentSpecParts(agent);
    const startedAt = agentStartedAt(agent);
    const modelDisplay = spec.model !== null ? joinDisplayParts([spec.cli, spec.model]) : spec.cli;
    return (
      <div
        data-agent-id={agent.agent_id}
        className={`agent-row fq-agent compact-expanded${roleClass}${props.selected ? " selected" : ""}${attention !== null ? " needs-attention" : ""}`}
        onClick={() => { if (edit === null) props.onOpen(); }}
        onContextMenu={(e) => {
          if (!hasMenu) return;
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY, shown: structuredClone(status ?? ({} as StatusView)) });
        }}
        title={host === null ? "Open this agent's terminal" : `Open this agent (runs on ${host.label})`}
      >
        {agentIcon}
        <div className="fq-agent-body">
          <div className="fq-agent-line">
            {edit !== null && edit.field === "title" ? (
              <input className="fq-agent-input" aria-label="Agent name" value={edit.value} maxLength={AGENT_TITLE_MAX} autoFocus placeholder="Agent name"
                onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onBlur={() => void save()}
                onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void save(); else if (e.key === "Escape") cancel(); }} />
            ) : (
              <span className="agent-title" title={canEdit ? `${title}\nDouble-click to rename` : title} onDoubleClick={(e) => { e.stopPropagation(); begin("title"); }}>{title}</span>
            )}
            {stage !== undefined ? <span className="fq-badge stage" title={`Stage: ${stage}`}>{stage}</span> : null}
            {canEdit ? (
              <span className="fq-agent-more" onClick={(e) => e.stopPropagation()}>
                <MenuButton className="fq-more" align="end" ariaLabel={`More options for agent ${title}`} title={joinDisplayParts([control === null ? "Rename or describe this agent, or change its role" : "Pause or play, rename or describe this agent, or change its role", ...(resolveTask === null ? [] : ["archive or finish it, or complete the task"])])} label={<IconEllipsis />} disabled={editBusy}
                  items={() => menuItems(null)} />
              </span>
            ) : null}
          </div>
          <div className="fq-agent-meta">
            {statusPill}
            {completion !== null ? <span className={`fq-badge completion${completion.attentionStyling ? ` attention-styled tone-${completionTone(completion, records)}` : ""}`}>{completion.text}</span> : null}
            {markError ? <span className="mark-error">Mark not saved</span> : null}
          </div>
          <dl className="fq-agent-specs">
            {startedAt !== null ? (
              <>
                <dt>Started</dt>
                <dd title={formatTimestamp(new Date(startedAt).toISOString())}>{formatShortTime(startedAt, now)}</dd>
              </>
            ) : null}
            <dt>Model</dt>
            <dd title={label}>{modelDisplay}</dd>
            {spec.effort !== null ? (
              <>
                <dt>Effort</dt>
                <dd>{spec.effort}</dd>
              </>
            ) : null}
          </dl>
          {runErrorNote}
          {resolveNotes}
          {edit !== null && edit.field === "description" ? (
            <input className="fq-agent-input" aria-label="Agent scope" value={edit.value} maxLength={AGENT_DESCRIPTION_MAX} autoFocus placeholder="This agent's scope in the task"
              onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onBlur={() => void save()}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void save(); else if (e.key === "Escape") cancel(); }} />
          ) : scope !== null ? (
            <div className={`fq-agent-desc${scope.wholeTask ? " whole-task" : ""}`} title={scope.wholeTask ? `Whole task: ${scope.text}` : scope.text}>
              {scope.wholeTask ? <span className="fq-agent-scope-tag">Whole task: </span> : null}{scope.text}
            </div>
          ) : null}
          <div className="fq-agent-tail">
            {activity !== null ? (
              <div className={`fq-agent-activity ${activity.live ? "live" : "idle"}`} title={activity.tooltip}>
                <span className="fq-activity-dot" aria-hidden="true" />
                <span className="fq-activity-text">{activity.text}</span>
              </div>
            ) : null}
            <span className="fq-agent-corner">
              <DeviceTag device={device} now={now} />
              {roleBadge}
            </span>
          </div>
          {edit !== null && edit.conflict ? (
            <div className="fq-conflict-note" role="status">
              Changed elsewhere. Latest {edit.field === "title" ? "name" : "scope"}: “{(edit.field === "title" ? named.title : named.description) ?? "(none)"}”. Enter saves yours over it, Escape keeps the latest.
            </div>
          ) : editMessage !== null ? <div className="fq-card-message">{editMessage}</div> : null}
        </div>
        {popovers}
      </div>
    );
  }

  return (
    <div
      data-agent-id={agent.agent_id}
      className={`agent-row fq-agent${roleClass}${props.selected ? " selected" : ""}${attention !== null ? " needs-attention" : ""}`}
      onClick={() => { if (edit === null) props.onOpen(); }}
      onContextMenu={(e) => {
        if (!hasMenu) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, shown: structuredClone(status ?? ({} as StatusView)) });
      }}
      title={host === null ? "Open this agent's terminal" : `Open this agent (runs on ${host.label})`}
    >
      {agentIcon}
      <div className="fq-agent-body">
        <div className="fq-agent-line">
          {edit !== null && edit.field === "title" ? (
            <input className="fq-agent-input" aria-label="Agent name" value={edit.value} maxLength={AGENT_TITLE_MAX} autoFocus placeholder="Agent name"
              onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onBlur={() => void save()}
              onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void save(); else if (e.key === "Escape") cancel(); }} />
          ) : (
            <span className="agent-title" title={canEdit ? `${title}\nDouble-click to rename` : title} onDoubleClick={(e) => { e.stopPropagation(); begin("title"); }}>{title}</span>
          )}
          {stage !== undefined ? <span className="fq-badge stage" title={`Stage: ${stage}`}>{stage}</span> : null}
          {canEdit ? (
            <span className="fq-agent-more" onClick={(e) => e.stopPropagation()}>
              <MenuButton className="fq-more" align="end" ariaLabel={`More options for agent ${title}`} title={joinDisplayParts([control === null ? "Rename or describe this agent, or change its role" : "Pause or play, rename or describe this agent, or change its role", ...(resolveTask === null ? [] : ["archive or finish it, or complete the task"])])} label={<IconEllipsis />} disabled={editBusy}
                items={() => menuItems(null)} />
            </span>
          ) : null}
        </div>
        <div className="fq-agent-meta">
          <span className="fq-agent-label" title={label}><span className="fq-agent-cli">{cliName}</span>{labelRest.map((part) => ` · ${part}`).join("")}</span>
          {statusPill}
          {completion !== null ? <span className={`fq-badge completion${completion.attentionStyling ? ` attention-styled tone-${completionTone(completion, records)}` : ""}`}>{completion.text}</span> : null}
          {markError ? <span className="mark-error">Mark not saved</span> : null}
        </div>
        {runErrorNote}
        {resolveNotes}
        {edit !== null && edit.field === "description" ? (
          <input className="fq-agent-input" aria-label="Agent scope" value={edit.value} maxLength={AGENT_DESCRIPTION_MAX} autoFocus placeholder="This agent's scope in the task"
            onClick={(e) => e.stopPropagation()} onChange={(e) => setEdit({ ...edit, value: e.target.value })} onBlur={() => void save()}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") void save(); else if (e.key === "Escape") cancel(); }} />
        ) : scope !== null ? (
          <div className={`fq-agent-desc${scope.wholeTask ? " whole-task" : ""}`} title={scope.wholeTask ? `Whole task: ${scope.text}` : scope.text}>
            {scope.wholeTask ? <span className="fq-agent-scope-tag">Whole task: </span> : null}{scope.text}
          </div>
        ) : null}
        {/* KAI-300: the last line ends in the bottom right corner: the device the agent runs on, then the orchestrator's icon. */}
        <div className="fq-agent-tail">
          {activity !== null ? (
            <div className={`fq-agent-activity ${activity.live ? "live" : "idle"}`} title={activity.tooltip}>
              <span className="fq-activity-dot" aria-hidden="true" />
              <span className="fq-activity-text">{activity.text}</span>
            </div>
          ) : null}
          <span className="fq-agent-corner">
            <DeviceTag device={device} now={now} />
            {roleBadge}
          </span>
        </div>
        {edit !== null && edit.conflict ? (
          <div className="fq-conflict-note" role="status">
            Changed elsewhere. Latest {edit.field === "title" ? "name" : "scope"}: “{(edit.field === "title" ? named.title : named.description) ?? "(none)"}”. Enter saves yours over it, Escape keeps the latest.
          </div>
        ) : editMessage !== null ? <div className="fq-card-message">{editMessage}</div> : null}
      </div>
      {popovers}
    </div>
  );
}
