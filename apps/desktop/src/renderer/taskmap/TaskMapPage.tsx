// KAI-130 / KAI-325: the unified Process view over the workbench (the larger pane),
// hosting Tree, Board, Grid, Schedule, Devices, and Dev plan in one sub-pane tab bar.
// Escape, the back button, clicking Process again, or any workbench action (a mode, an agent)
// returns to the workbench. It is not a Dockview panel: Supervise holds agents only (KAI-123).
//
// It reads the same loaded list as the rail (subscribe, then snapshot; no
// polling) and the development process's dependencies (the data behind
// Phase order and a card's Dependencies…). Selecting a task selects it in
// the rail; double-click opens its lead agent.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PHASE_TITLES } from "@kairos/domain/development";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { isAppProject } from "@kairos/domain/project-rules";
import type { KairosBridge } from "../bridge.js";
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import { useThisDeviceLabel } from "../device-origin.js";
import { useListState, useNow } from "../hooks.js";
import type { ListModel } from "../load.js";
import { requestReveal, tasksByKey, useProcess } from "../development/context.js";
import { developmentFor, useDevelopment } from "../development/model.js";
import { IconMap } from "../development/parts.js";
import { ProcessHeading, ProcessOff } from "../development/ProcessTab.js";
import { ProcessBoard } from "../development/ProcessView.js";
import { IconSearch } from "../queue/icons.js";
import { useLaunchDevices } from "../queue/LaunchDevices.js";
import { taskHandle } from "../queue/queue-view.js";
import { useQueueSelection } from "../queue/selection.js";
import type { ScheduleActions, ScheduleData } from "../schedule/contract.js";
import { IconSchedule } from "../schedule/entry.js";
import { SchedulePage } from "../schedule/SchedulePage.js";
import { leadAgent } from "../supervise/model.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { Board } from "./Board.js";
import { DependencyTree } from "./DependencyTree.js";
import { DeviceBoard } from "./DeviceBoard.js";
import { GridList } from "./GridList.js";
import {
  boardColumns, deviceColumns, gridGroups, mapTasks, openPrerequisites, readPrefs, savePrefs,
  PROCESS_VIEWS, PROCESS_VIEW_HINTS, PROCESS_VIEW_LABELS, PROCESS_VIEW_TITLES, treeGraph,
  type MapScope, type ProcessViewTab, type TaskMapPrefs,
} from "./model.js";
import { IconDevPlan, IconFlowDown, IconFlowRight, VIEW_ICONS } from "./parts.js";
import type { Orientation } from "./tree-layout.js";

export type EmbeddedScheduleProps = {
  data: ScheduleData;
  actions: ScheduleActions;
  projects: readonly { id: string; name: string }[];
  scheduledCount?: number;
  openTask: (taskId: string) => void;
  openReportSettings?: () => void;
};

const PROCESS_ICONS: Record<ProcessViewTab, () => ReactNode> = {
  ...VIEW_ICONS,
  schedule: () => <IconSchedule />,
  devplan: IconDevPlan,
};

function DevPlanBody(props: { bridge: KairosBridge; model: ListModel; intents: WorkbenchIntents; appScope: boolean }) {
  const { dev, snap, ctx, projectName } = useProcess(props.bridge, props.model, props.intents);
  if (props.appScope) {
    return <div className="pane-empty">All spans every project and has no development plan. Choose a project in the queue.</div>;
  }
  if (ctx === null || !ctx.process.enabled) {
    return (
      <div className="dev-full embedded">
        <section className="fq-card dev-card dev-off-card">
          <ProcessHeading detail={snap.phase === "ready" ? "off" : ""} />
          {snap.phase === "failed" ? <div className="dev-error"><span>{snap.error}</span><button type="button" className="dev-link" onClick={() => void dev.refresh()}>Retry</button></div>
            : snap.projectId === null ? <p className="dev-caption">Choose a project in the queue to see its development plan.</p>
            : snap.data === null ? <p className="dev-caption">Loading…</p>
            : <ProcessOff dev={dev} snap={snap} projectName={projectName} />}
        </section>
      </div>
    );
  }
  return <ProcessBoard ctx={ctx} maximized={null} embedded />;
}

export function TaskMapPage(props: {
  bridge: KairosBridge;
  model: ListModel;
  intents: WorkbenchIntents;
  view: ProcessViewTab;
  onView: (view: ProcessViewTab) => void;
  onClose: () => void;
  schedule?: EmbeddedScheduleProps;
}) {
  const { bridge, model, intents, view, onClose } = props;
  const state = useListState(model);
  const dev = useMemo(() => developmentFor(bridge, model), [bridge, model]);
  const devState = useDevelopment(dev);
  const now = useNow(60_000);
  const [prefs, setPrefsState] = useState<TaskMapPrefs>(readPrefs);
  const setPrefs = (patch: Partial<TaskMapPrefs>) => setPrefsState((p) => { const next = { ...p, ...patch }; savePrefs(next); return next; });
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId) ?? null;
  const appScope = isAppProject(state.selectedProjectId);

  // The enabled process of the shown project, as Phase order uses it.
  const processOn = devState.data?.process?.enabled === true && devState.projectId === state.selectedProjectId;
  const dependencies = processOn ? devState.data!.process!.dependencies : null;
  const isTaskMapView = view === "tree" || view === "board" || view === "grid" || view === "devices";

  // Completed tasks load on demand (as the rail's Completed tab does); the board and "All" need them.
  const needClosed = isTaskMapView && (view === "board" || prefs.scope === "all");
  useEffect(() => {
    if (needClosed && state.phase === "ready" && state.closedTasks === null && state.closedError === null) void model.expandClosed();
  }, [needClosed, state.phase, state.closedTasks, state.closedError, model]);
  const closedState: "loading" | "ready" | { error: string } = state.closedTasks !== null ? "ready" : state.closedError !== null ? { error: state.closedError } : "loading";

  const byKey = useMemo(() => tasksByKey(state.tasks, state.closedTasks), [state.tasks, state.closedTasks]);
  const blocked = useMemo(() => openPrerequisites([...state.tasks, ...(state.closedTasks ?? [])], dependencies), [state.tasks, state.closedTasks, dependencies]);
  const graph = useMemo(() => treeGraph(state.tasks, state.closedTasks, dependencies, prefs.scope), [state.tasks, state.closedTasks, dependencies, prefs.scope]);
  const columns = useMemo(() => boardColumns(state.tasks, state.closedTasks, query), [state.tasks, state.closedTasks, query]);
  const groups = useMemo(() => gridGroups(state.tasks, state.closedTasks, prefs.scope, query), [state.tasks, state.closedTasks, prefs.scope, query]);
  // KAI-307: launch.devices is read once, when the view opens; agents carry their own device.
  const thisMac = useThisDeviceLabel();
  const { state: known } = useLaunchDevices(bridge, view === "devices");
  const devices = useMemo(() => view !== "devices" ? [] : deviceColumns(mapTasks(state.tasks, state.closedTasks, prefs.scope), known.devices, thisMac, query, now),
    [view, state.tasks, state.closedTasks, prefs.scope, known.devices, thisMac, query, now]);

  // Selection: the rail's selected task, or the one picked here until the rail's changes again.
  const rail = useQueueSelection();
  const railTaskId = rail.model === model ? rail.taskId : null;
  const [picked, setPicked] = useState<{ id: string | null; rail: string | null } | null>(null);
  const selectedId = picked !== null && picked.rail === railTaskId ? picked.id : railTaskId;
  const select = useCallback((task: QueueTask | null) => {
    setPicked({ id: task?.task_id ?? null, rail: railTaskId });
    // The rail shows the task too (its tab, selected, scrolled to), where its actions are.
    if (task !== null && typeof task.key === "string" && task.key !== "") requestReveal(task.key);
  }, [railTaskId]);
  const open = useCallback((task: QueueTask, agents: readonly QueueAgent[] = task.agents ?? []) => {
    const lead = leadAgent(agents);
    if (lead !== null) intents.openAgent(lead.agent_id);
    else intents.openDocument({ kind: "task", task_id: task.task_id }, "plan.md", `${taskHandle(task)} plan`);
  }, [intents]);

  // Opening the page is the user's act, so it takes focus; Escape returns to the workbench
  // unless a menu, a sheet, or the palette claimed it first (as Settings does).
  const pageRef = useRef<HTMLDivElement>(null);
  useEffect(() => { pageRef.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (view === "schedule") return; // ScheduleView handles Escape (closing its popover/nudge first).
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') !== null) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && target !== document.body && pageRef.current?.contains(target) !== true) return;
      if (target instanceof HTMLInputElement && target.value !== "") return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, view]);

  const counts = view === "tree"
    ? joinDisplayParts([`${graph.tasks.length} task${graph.tasks.length === 1 ? "" : "s"}`, `${graph.edges.length} dependenc${graph.edges.length === 1 ? "y" : "ies"}`])
    : view === "board" ? `${columns.reduce((n, c) => n + c.tasks.length, 0)} tasks`
    : view === "devices" ? joinDisplayParts([`${devices.filter((d) => d.kind !== "none").length} device${devices.filter((d) => d.kind !== "none").length === 1 ? "" : "s"}`, `${groups.reduce((n, g) => n + g.tasks.length, 0)} tasks`])
    : view === "schedule" ? (props.schedule?.scheduledCount !== undefined ? `${props.schedule.scheduledCount} scheduled` : "")
    : view === "devplan" ? (processOn ? PHASE_TITLES[devState.data!.process!.currentPhase] : "")
    : `${groups.reduce((n, g) => n + g.tasks.length, 0)} tasks`;
  const scopeChoices: { value: MapScope; label: string; title: string }[] = [
    { value: "open", label: "Open", title: "Only open tasks: Backlog, In progress, QA" },
    { value: "all", label: "All", title: view === "tree" ? "Open tasks, and completed tasks that have dependencies (dimmed)" : "Open and completed tasks" },
  ];
  const directions: { value: Orientation; label: string; title: string; Icon: typeof IconFlowDown }[] = [
    { value: "lr", label: "Horizontal", title: "Prerequisites left, dependents right", Icon: IconFlowRight },
    { value: "tb", label: "Vertical", title: "Prerequisites above, dependents below; fits the width and scrolls down", Icon: IconFlowDown },
  ];
  const dependencyNote = view !== "tree" || project === null || devState.phase !== "ready" ? null
    : !processOn ? "Dependencies come from the development plan, which is off for this project."
    : graph.edges.length === 0 ? "No dependencies between these tasks yet. Set them from a task's ⋯ menu › Dependencies… in the queue."
    : null;

  return (
    <div className="taskmap-page" ref={pageRef} tabIndex={-1} aria-label={PROCESS_VIEW_TITLES[view]}>
      <header className="taskmap-header">
        <button type="button" className="tm-back" aria-label="Back to the workbench" title="Back to the workbench (Esc)" onClick={onClose}>‹</button>
        <div className="fq-segmented tm-views" role="tablist" aria-label="Process views">
          {PROCESS_VIEWS.map((v) => {
            const Icon = PROCESS_ICONS[v];
            return (
              <button key={v} type="button" role="tab" aria-selected={v === view} className={v === view ? "on" : ""} title={PROCESS_VIEW_HINTS[v]} onClick={() => props.onView(v)}>
                <Icon /> {PROCESS_VIEW_LABELS[v]}
              </button>
            );
          })}
        </div>
        {counts !== "" ? <span className="tm-meta">{counts}</span> : null}
        <span className="tm-spacer" />
        {isTaskMapView ? (
          <label className="fq-search tm-search">
            <IconSearch />
            <input type="search" value={query} placeholder={view === "tree" ? "Highlight tasks" : "Filter tasks"} aria-label="Search tasks by title, key, or summary" spellCheck={false}
              onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape" && query !== "") { e.preventDefault(); setQuery(""); } }} />
          </label>
        ) : null}
        {isTaskMapView && view !== "board" ? (
          <div className="fq-segmented tm-scope" role="radiogroup" aria-label="Tasks shown">
            {scopeChoices.map((c) => (
              <button key={c.value} type="button" role="radio" aria-checked={prefs.scope === c.value} className={prefs.scope === c.value ? "on" : ""} title={c.title} onClick={() => setPrefs({ scope: c.value })}>{c.label}</button>
            ))}
          </div>
        ) : null}
        {view === "tree" && graph.edges.length > 0 ? (
          <div className="fq-segmented tm-orient" role="radiogroup" aria-label="Layout direction">
            {directions.map(({ value, label, title, Icon }) => (
              <button key={value} type="button" role="radio" aria-checked={prefs.orientation === value} className={prefs.orientation === value ? "on" : ""} title={title} onClick={() => setPrefs({ orientation: value })}><Icon /> {label}</button>
            ))}
          </div>
        ) : null}
        {view === "devplan" && processOn && !appScope && intents.openProjectMap !== undefined ? (
          <button type="button" className="dev-small-button" onClick={() => intents.openProjectMap?.()}
            title="Open the task dependency map: every task with its status and agents, plus dotted ghost tasks for planned work no task covers yet"><IconMap /> Project map</button>
        ) : null}
      </header>
      {state.stale && isTaskMapView ? <div className="banner warn tm-banner">Live updates unavailable; values may be stale.</div> : null}
      {message !== null && isTaskMapView ? <div className="banner tm-banner" role="status">{message} <button type="button" className="fq-link" onClick={() => setMessage(null)}>Dismiss</button></div> : null}
      {dependencyNote !== null ? (
        <div className="tm-note" role="note">
          {dependencyNote}
          {!processOn && !appScope ? <button type="button" className="fq-link" onClick={() => props.onView("devplan")}>Enable in Dev plan</button> : null}
        </div>
      ) : null}
      {view === "devices" && known.phase === "failed" ? <div className="tm-note" role="note">{known.note}, so only devices with tasks are shown.</div> : null}
      <div className="taskmap-body">
        {view === "schedule" ? (
          props.schedule !== undefined ? (
            <SchedulePage embedded data={props.schedule.data} actions={props.schedule.actions} projects={props.schedule.projects}
              selectedProjectId={state.selectedProjectId ?? null} openTask={props.schedule.openTask} close={onClose}
              {...(props.schedule.openReportSettings !== undefined ? { openReportSettings: props.schedule.openReportSettings } : {})} />
          ) : <div className="pane-empty">Schedule unavailable.</div>
        ) : view === "devplan" ? (
          <DevPlanBody bridge={bridge} model={model} intents={intents} appScope={appScope} />
        ) : project === null ? <div className="pane-empty">Choose a project in the queue.</div>
          : state.phase === "loading" && state.tasks.length === 0 ? <div className="pane-empty">Loading…</div>
          : view === "tree" ? (
            graph.tasks.length === 0 ? <div className="pane-empty">{prefs.scope === "open" ? "No open tasks." : closedState === "loading" ? "Loading…" : "No tasks yet."}</div>
              : <DependencyTree graph={graph} byKey={byKey} dependencies={dependencies} blocked={blocked} orientation={prefs.orientation} loading={devState.phase === "idle" || devState.phase === "loading"}
                selectedId={selectedId} query={query} onSelect={select} onOpen={open} />
          ) : view === "board" ? (
            <Board bridge={bridge} model={model} columns={columns} closedState={closedState} blocked={blocked} selectedId={selectedId} now={now} stale={state.stale}
              onSelect={select} onOpen={open} onRetryClosed={() => void model.expandClosed()} onMessage={setMessage} />
          ) : view === "devices" ? (
            <DeviceBoard columns={devices} blocked={blocked} selectedId={selectedId} now={now} filtered={query.trim() !== ""} onSelect={select} onOpen={open}
              closedNote={prefs.scope !== "all" ? null : closedState === "loading" ? "Loading completed tasks…" : typeof closedState === "object" ? closedState.error : null} />
          ) : (
            groups.length === 0 ? <div className="pane-empty">{query.trim() !== "" ? `No tasks match “${query.trim()}”.` : prefs.scope === "open" ? "No open tasks." : "No tasks yet."}</div>
              : <GridList groups={groups} blocked={blocked} selectedId={selectedId} now={now} onSelect={select} onOpen={open}
                closedNote={prefs.scope === "all" && closedState === "loading" ? "Loading completed tasks…" : typeof closedState === "object" && prefs.scope === "all" ? closedState.error : null} />
          )}
      </div>
    </div>
  );
}
