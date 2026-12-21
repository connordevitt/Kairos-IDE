// Mobile counterpart of the desktop queue rail (M16 task tracker) and its M20
// attention badges. KAI-114: the phone renders the rail's own TaskCard, so a
// task looks and acts the same on both: the completion circle (Mark as
// complete), priority and status badges, the key and its `...` menu (pin,
// rename, priority, status, move, archive, complete, cancel), the summary,
// View Context, the Agents list with New Agent, and Task details. The cards sit
// in a `.queue-rail` container, so the rail's stylesheet applies; mobile.css
// only widens them to the screen and enlarges touch targets.
// Phone-specific: the project picker lives in the shell's top bar, New task
// and the rail's sort modes form this screen's toolbar, View Context opens the
// Plans tab for that task (the phone has no live file browser yet), and a
// paired phone shows why it may not create (Respond) or launch (Operate).
import { useMemo, useState } from "react";
import type { AttentionRecord } from "@kairos/ksp/ksp";
import { attentionCounts, attentionTone, leadAttention, urgentTone, type StatusTone } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import { useListState } from "../hooks.js";
import type { ListModel } from "../load.js";
import { HostBanner } from "../Sidebar.js";
import { SlotsBanner } from "../queue/SessionSlots.js";
import { PlacementList } from "../queue/PlacementList.js"; // KAI-239
import { Empty } from "./common.js";
import { NewTaskSheet, PromptDraftEntry } from "../queue/Sheets.js";
import type { TaskPromptDraft } from "../queue/task-drafts.js";
import { TaskCard, type CardMove } from "../queue/TaskCard.js";
import { orderKeyFor, type Placement } from "../queue/order-key.js";
import { availableSortModes, canReorder, cardProjectName, closedSortFor, isArchived, neighbors, resolvedSort, SORT_LABELS, unarchived, visibleTasks, type SortMode } from "../queue/queue-view.js";
import { useScopedSort } from "../queue/scoped-sort.js";
import { developmentFor, useDevelopment } from "../development/model.js";
import type { CardDevelopment } from "../development/queue-hooks.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { accessReason, allows, useDeviceAccess } from "./device-access.js";

function SortIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 4v16M3.5 16.5 7 20l3.5-3.5M17 20V4M13.5 7.5 17 4l3.5 3.5" />
    </svg>
  );
}

/** The sort button: a native picker over the icon, so the phone shows its own menu. */
function SortPicker(props: { value: SortMode; modes: readonly SortMode[]; onChange: (mode: SortMode) => void }) {
  return (
    <label className="m-sort" title="Sort tasks">
      <SortIcon />
      <span className="m-sort-label">{SORT_LABELS[props.value]}</span>
      <select aria-label={`Sort: ${SORT_LABELS[props.value]}`} value={props.value} onChange={(e) => props.onChange(e.target.value as SortMode)}>
        {props.modes.map((mode) => <option key={mode} value={mode}>{SORT_LABELS[mode]}</option>)}
      </select>
    </label>
  );
}

/** KAI-127: open records that still call for the user; a finished turn the user has viewed does not. */
const open = (records: AttentionRecord[] | undefined): AttentionRecord[] => (records ?? []).filter(attentionCounts);

/** Open attention across every agent of the loaded tasks; the tab badge shows it. */
export function openAttentionCount(model: ListModel): number {
  return model.current.tasks.reduce((n, t) => n + (t.agents ?? []).reduce((m, a) => m + open(a.attention).length, 0), 0);
}

/** KAI-127: the tab badge's color, the most urgent of those records (error, then needs-you, then review). */
export function openAttentionTone(model: ListModel): StatusTone | null {
  let tone: StatusTone | null = null;
  for (const task of model.current.tasks) {
    for (const agent of task.agents ?? []) {
      const lead = leadAttention(agent.attention);
      if (lead !== null) tone = urgentTone(tone, attentionTone(lead));
    }
  }
  return tone;
}

export function TasksScreen(props: {
  bridge: KairosBridge;
  model: ListModel;
  selectedAgentId: string | null;
  onOpenAgent: (agentId: string) => void;
  /** View Context on a card: the shell opens that task's Plans tab. */
  onOpenContext?: (taskId: string) => void;
}) {
  const state = useListState(props.model);
  const [closedOpen, setClosedOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [initialDraft, setInitialDraft] = useState<TaskPromptDraft | null>(null);
  const device = useDeviceAccess(props.bridge);
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId) ?? null;
  const createNote = accessReason(device, "respond");
  const launchNote = device.kind === "local" ? null : accessReason(device, "operate");
  const [sort, setSort] = useScopedSort(state.selectedProjectId);
  const dev = useMemo(() => developmentFor(props.bridge, props.model), [props.bridge, props.model]);
  const devState = useDevelopment(dev);
  const phaseProcess = devState.data?.process?.enabled === true && devState.projectId === state.selectedProjectId ? devState.data.process : null;
  const shownSort = resolvedSort(sort, phaseProcess !== null);
  // Closed tasks have no queue or phase order: most recently updated first, as on the desktop.
  const closedSort: SortMode = closedSortFor(resolvedSort(sort, phaseProcess !== null));
  const unarchivedOpen = useMemo(() => unarchived(state.tasks), [state.tasks]);
  const openTasks = useMemo(() => visibleTasks(unarchivedOpen, "", shownSort, phaseProcess), [unarchivedOpen, shownSort, phaseProcess]);
  const cardDevelopment: CardDevelopment | null = useMemo(() => (phaseProcess === null ? null : { process: phaseProcess, dev, openTasks }), [phaseProcess, dev, openTasks]);
  const reorder = canReorder(shownSort, "");
  const keyFor = (taskId: string) => (placement: Placement) => orderKeyFor(unarchivedOpen, taskId, placement);
  const { onOpenAgent, onOpenContext } = props;
  const intents: WorkbenchIntents = useMemo(() => ({
    openAgent: (agentId) => onOpenAgent(agentId),
    openFiles: (root) => { if (root.kind === "task") onOpenContext?.(root.task_id); },
    openDocument() {},
    setMode() {},
  }), [onOpenAgent, onOpenContext]);
  const card = (task: (typeof state.tasks)[number], closed: boolean, move?: CardMove) => (
    <TaskCard key={task.task_id} bridge={props.bridge} model={props.model} task={task} intents={intents} selectedAgentId={props.selectedAgentId}
      stale={state.stale} closed={closed} workspaceFiles={false} newAgentNote={launchNote} development={closed ? null : cardDevelopment}
      projectName={cardProjectName(task, state.selectedProjectId, state.projects)}
      {...(move !== undefined ? { move } : {})} />
  );
  return (
    <div className={`m-screen${state.stale ? " stale" : ""}`}>
      <div className="m-tasks-actions">
        {device.kind === "local" ? <span /> : createNote === null
          ? <PromptDraftEntry key={project?.project_id ?? "no-project"} projectId={project?.project_id ?? null}
              onChoose={(draft) => { setInitialDraft(draft); setCreating(true); }}>
              <button className="primary" onClick={() => { setInitialDraft(null); setCreating(true); }} disabled={project === null}>New task</button>
            </PromptDraftEntry>
          : <span className="m-access-note">New task: {createNote}</span>}
        <SortPicker value={shownSort} modes={availableSortModes(phaseProcess !== null)} onChange={setSort} />
      </div>
      {creating && project !== null ? (
        <NewTaskSheet key={project.project_id} bridge={props.bridge} model={props.model} projectId={project.project_id} projectName={project.name} initialDraft={initialDraft}
          onClose={() => setCreating(false)} onLaunched={(agentId) => props.onOpenAgent(agentId)}
          canLaunch={allows(device, "operate")} launchNote={accessReason(device, "operate", "Launching an agent")} capacity={false} devices={false} />
      ) : null}
      {state.phase === "failed" ? <div className="banner bad">Coordinator unavailable: {state.error} <button onClick={() => void props.model.load()}>Retry</button></div> : null}
      {state.stale && state.phase !== "failed" ? <div className="banner">{state.phase === "loading" ? "Reconnecting; values may be stale." : "Live updates unavailable; snapshot values may be stale."}</div> : null}
      <HostBanner bridge={props.bridge} records={state.hostRecords} />
      {/* KAI-166: only where this connection may read capacity.get (the Mac); a paired phone gets no count. */}
      <SlotsBanner slots={state.hostSlots} />
      <PlacementList bridge={props.bridge} />
      {state.phase === "ready" && openTasks.length === 0 ? <Empty>No open tasks in this project.</Empty> : null}
      {/* KAI-119: archived tasks (desktop rail ⋯ › Archive) stay out of the phone's lists too. */}
      <div className={`queue-rail m-queue${state.stale ? " stale" : ""}`}>
        <div className="fq-list">
          {openTasks.map((task, index) => card(task, false, reorder ? { keyFor: keyFor(task.task_id), ...neighbors(openTasks, index) } : undefined))}
        </div>
        {state.phase === "ready" ? (
          <button type="button" className="m-group" onClick={() => setClosedOpen((v) => { if (!v) void props.model.expandClosed(); return !v; })}>
            {closedOpen ? "▾ Completed" : "▸ Completed"}
          </button>
        ) : null}
        {closedOpen && state.closedTasks !== null ? (
          <div className="fq-list">
            {visibleTasks(state.closedTasks.filter((task) => !isArchived(task)), "", closedSort).map((task) => card(task, true))}
          </div>
        ) : null}
      </div>
      {state.phase === "loading" ? <div className="muted">Loading…</div> : null}
    </div>
  );
}
