// KAI-091 lane 3 (M16, outline 3.4): the Focus Queue-style queue rail. It
// reads through ListModel (subscribe, then snapshot; no polling, M16-C4) and
// opens things only through WorkbenchIntents. Every action uses IDs, never
// labels (M16-C1). Attention styles a card or row but never selects, opens,
// scrolls to, or reorders it, and no event moves focus (M16 section 6, M14
// decision B); only user actions do.
import { isAppProject } from "@kairos/domain/project-rules";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { Fragment, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { KairosBridge } from "../bridge.js";
import { useListState } from "../hooks.js";
import type { ListModel } from "../load.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { centerRailCard } from "./center-scroll.js";
import { OPEN_MODALS, OPEN_PAGES, shouldFocusScrollTop } from "./focus-scroll.js";
import { HostBanner } from "./HostBanner.js";
import { SlotsBanner } from "./SessionSlots.js";
import { MenuButton, type MenuItem } from "./Menu.js";
import { orderKeyFor, type Placement } from "./order-key.js";
import { ProjectHeader } from "./ProjectHeader.js";
import { archivedTasks, availableSortModes, cardProjectName, closedSortFor, canReorder, isOpenStatus, neighbors, resolvedSort, SORT_CAPTIONS, SORT_LABELS, taskOfAgent, unarchived, revealForAgent, agentToHighlight, visibleTasks, type SortMode } from "./queue-view.js";
import { useScopedSort } from "./scoped-sort.js";
// KAI-110 lane 4: Phase order and the development hooks on cards. The Process
// view itself opens full-screen from the toolbar button beside the mode
// switcher (the maintainer, 2026-12-02).
import { phaseGroup, phaseGroupTitle } from "@kairos/domain/development";
import { onReveal } from "../development/context.js";
import { developmentFor, useDevelopment } from "../development/model.js";
import { PhaseHeading, type CardDevelopment } from "../development/queue-hooks.js";
import { NewProjectSheet, NewTaskSheet, PromptDraftEntry } from "./Sheets.js";
import type { TaskPromptDraft } from "./task-drafts.js";
import { runTaskUpdate } from "./task-commands.js";
import { publishSelection } from "./selection.js";
import { markTaskNoticesViewed } from "./NoticeList.js";
import { PlacementList } from "./PlacementList.js"; // KAI-239
import { TaskCard, type CardMove } from "./TaskCard.js";
import { IconPlus, IconSearch, IconSort } from "./icons.js";
// KAI-130: the task map views (dependency tree, Kanban board, grid list) open over the workbench.
import { RAIL_MAP_VIEWS, TASK_MAP_HINTS, TASK_MAP_LABELS, type TaskMapView } from "../taskmap/model.js";
import { VIEW_ICONS } from "../taskmap/parts.js";
// KAI-128: Focus Queue's Schedule panel opens over the workbench too.
import { IconSchedule, SCHEDULE_HELP } from "../schedule/entry.js";
// KAI-129: Focus Queue's capacity panel sits under the header, above the tabs, when Settings turns it on.
import { CapacityPanel } from "../capacity/CapacityPanel.js";
import { useViewPrefs, type QChatSide } from "../shell/view-prefs.js";
import type { QChatMode } from "@kairos/domain/qchat";
// KAI-130 QChat port: Focus Queue's QChat tab beside Focus and Completed.
import { QChatGrip, QChatPanel, useQChatDockDrag, type QChatDock } from "../qchat/QChatPanel.js";
import { clickTarget } from "../notifications/os-notifier.js";
import { IconArrowLeft } from "./icons.js";

export type QueueRailProps = {
  bridge: KairosBridge;
  model: ListModel;
  intents: WorkbenchIntents;
  selectedAgentId: string | null;
  /** KAI-121: the workbench's tile-pick counter (ControllerSnapshot.pickSeq); a change re-shows the selected agent's task. */
  selectionSeq?: number;
  restoreTerminalFocus?: () => void;
  dimensions?: () => { cols: number; rows: number };
  /** KAI-094: a strip pinned to the rail's bottom (the Remote access pill). Hidden while collapsed. */
  footer?: ReactNode;
  /** KAI-127: opens the full Settings page over the workbench. Without it the header shows no Settings button. */
  onOpenSettings?: () => void;
  /** KAI-130: the task map view open over the workbench, if any. */
  taskMapView?: TaskMapView | null;
  /** KAI-130: opens a task map view (null closes it). Without it the rail shows no Tree · Board · Grid row. */
  onTaskMapView?: (view: TaskMapView | null) => void;
  /** KAI-128: the Schedule page is open over the workbench. */
  scheduleOpen?: boolean;
  /** KAI-128: opens or closes the Schedule page. Without it the rail shows no Schedule toggle or "· N scheduled" link. */
  onToggleSchedule?: () => void;
  /** KAI-128: opens the Schedule page (the header link never closes it). */
  onOpenSchedule?: () => void;
  /** KAI-128: pending launches plus pending or claimed resumes, for the header link. */
  scheduledCount?: number;
  /** KAI-231: QChat is open. The qchatSide view preference says where: over this rail, or in the right side panel. */
  qchatOpen?: boolean;
  /** Opens or closes QChat. Without it the rail shows no QChat tab. */
  onQChatOpen?: (open: boolean) => void;
  /** KAI-231: dragging QChat's header to the right side. Without it the header does not drag. */
  qchatDock?: QChatDock;
  /** KAI-298: the side QChat shows on now, when the app overrides the preference (Project Review puts it left). */
  qchatSide?: QChatSide;
  /** KAI-298: the QChat mode to show once per new seq (Project Review's App Assistant). */
  qchatPreferMode?: QChatMode;
  qchatPreferSeq?: number;
  /** KAI-193 L5: Review on a Mac's join request (SyncStore.requestApproval). Without it the banner shows no Review. */
  onReviewJoin?: (attentionId: string) => Promise<boolean>;
};

type Tab = "focus" | "completed" | "archived";

export function QueueRail(props: QueueRailProps) {
  const { bridge, model, intents } = props;
  const state = useListState(model);
  const { capacityPanel, qchatSide: preferredSide } = useViewPrefs();
  const qchatSide = props.qchatSide ?? preferredSide; // KAI-298: Project Review docks the chat right.
  // KAI-231: the app owns one open flag and the preference owns the side, so switching sides moves an open chat.
  const chatLeft = props.qchatOpen === true && qchatSide === "left";
  const chatRight = props.qchatOpen === true && qchatSide === "right";
  const chatDrag = useQChatDockDrag("left", props.qchatDock);
  const [listTab, setTab] = useState<Tab>("focus");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useScopedSort(state.selectedProjectId);
  const [sheet, setSheet] = useState<null | "task" | "project" | "repository">(null);
  const [initialDraft, setInitialDraft] = useState<TaskPromptDraft | null>(null);
  const openTask = (draft: TaskPromptDraft | null = null) => { setInitialDraft(draft); setSheet("task"); };
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<null | { id: string; position: "before" | "after" }>(null);
  const [railMessage, setRailMessage] = useState<string | null>(null);
  // The inspected task: the card the user last clicked, else the open agent's task.
  const [clickedTaskId, setClickedTaskId] = useState<string | null>(null);
  const agentTaskId = props.selectedAgentId === null ? null
    : taskOfAgent(state.tasks, state.closedTasks ?? [], props.selectedAgentId)?.task_id ?? null;
  const inspectedTaskId = clickedTaskId ?? agentTaskId;
  useEffect(() => { publishSelection({ model, taskId: inspectedTaskId }); }, [model, inspectedTaskId]);
  const project = state.projects.find((p) => p.project_id === state.selectedProjectId) ?? null;
  const tab = chatLeft ? "qchat" : listTab;
  // KAI-154: a QChat Needs-you card's Open agent: the agent's project first, then the agent.
  const openAgentAnywhere = useCallback((agentId: string) => {
    const knownTask = taskOfAgent(model.current.tasks, model.current.closedTasks ?? [], agentId);
    if (knownTask !== undefined) markTaskNoticesViewed(bridge, knownTask);
    void clickTarget(bridge, agentId, null).then(async (target) => {
      if (target === null) return;
      if (target.projectId !== null && target.projectId !== model.current.selectedProjectId) await model.selectProject(target.projectId);
      intents.openAgent(target.agentId);
    }).catch(() => { /* The agent is gone; the card stays until dismissed. */ });
  }, [bridge, model, intents]);
  const dev = useMemo(() => developmentFor(bridge, model), [bridge, model]);
  const devState = useDevelopment(dev);
  // The shown project's process when it is enabled: Phase order, phase headings, and the card hooks use it.
  const phaseProcess = devState.data?.process?.enabled === true && devState.projectId === state.selectedProjectId ? devState.data.process : null;
  const shownSort = resolvedSort(sort, phaseProcess !== null);
  // Completed and Archived have no queue or phase order: they show the most recently updated first.
  const closedSort: SortMode = closedSortFor(shownSort);
  // KAI-119: archived tasks leave Focus and Completed; reorder keys come from the visible open tasks only.
  const openTasks = useMemo(() => unarchived(state.tasks), [state.tasks]);
  const focusList = useMemo(() => visibleTasks(openTasks, query, shownSort, phaseProcess), [openTasks, query, shownSort, phaseProcess]);
  const completedList = useMemo(() => (state.closedTasks === null ? [] : visibleTasks(unarchived(state.closedTasks), query, closedSort)), [state.closedTasks, query, closedSort]);
  const archivedList = useMemo(() => archivedTasks(state.tasks, state.closedTasks, query, closedSort), [state.tasks, state.closedTasks, query, closedSort]);
  const reorder = tab === "focus" && canReorder(shownSort, query);
  const cardDevelopment: CardDevelopment | null = useMemo(() => (phaseProcess === null ? null : { process: phaseProcess, dev, openTasks: focusList }), [phaseProcess, dev, focusList]);
  // KAI-168: the card to center after the next render (n makes a repeat pick a new request);
  // one centering at a time, and a newer pick, or unmounting, stops the last.
  const [scrollTo, setScrollTo] = useState<{ taskId: string; n: number } | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const stopCentering = useRef<() => void>(() => {});
  const centerCard = useCallback((taskId: string) => {
    stopCentering.current();
    stopCentering.current = centerRailCard(railRef.current, taskId);
  }, []);
  useEffect(() => () => stopCentering.current(), []);
  // A task chip in the Process surfaces shows its task here: Focus, Completed or Archived, selected, scrolled to.
  useEffect(() => onReveal((key) => {
    const upper = key.toUpperCase();
    // The model's own lists: a reveal right after a project switch comes before this rail has drawn them.
    const { tasks, closedTasks } = model.current;
    const open = tasks.find((t) => t.key?.toUpperCase() === upper);
    const closedTask = open === undefined ? (closedTasks ?? []).find((t) => t.key?.toUpperCase() === upper) : undefined;
    const task = open ?? closedTask;
    if (task === undefined) { setRailMessage(`${upper} is not among this project's loaded tasks.`); return; }
    setTab(task.archived === true ? "archived" : open !== undefined ? "focus" : "completed");
    setQuery("");
    setClickedTaskId(task.task_id);
    setScrollTo((last) => ({ taskId: task.task_id, n: (last?.n ?? 0) + 1 }));
  }), [model]);

  // KAI-121: the agent the user selects beside the rail (a multiplexer tile, the
  // open agent panel) shows its task here: selected (over an earlier card
  // click), on its tab, scrolled to, never reordered. Only a new selection or a
  // fresh tile pick (selectionSeq) moves the view. A selection that drops while
  // its tile is off screen and then returns (list events moving tiles between
  // pages) does not, so task-list events never scroll the rail (M16 section 6).
  const selectionSeq = props.selectionSeq ?? 0;
  const [seenPick, setSeenPick] = useState<{ agentId: string | null; seq: number }>({ agentId: chatLeft ? props.selectedAgentId : null, seq: selectionSeq });
  const pickedAgent = props.selectedAgentId;
  if (pickedAgent !== null && (pickedAgent !== seenPick.agentId || selectionSeq !== seenPick.seq)) {
    setSeenPick({ agentId: pickedAgent, seq: selectionSeq });
    const reveal = revealForAgent(state.tasks, state.closedTasks, pickedAgent);
    if (reveal !== null) {
      setClickedTaskId(null);
      setTab(reveal.tab);
      const shownList = reveal.tab === "focus" ? focusList : reveal.tab === "completed" ? completedList : archivedList;
      if (!shownList.some((t) => t.task_id === reveal.taskId)) setQuery("");
      setScrollTo({ taskId: reveal.taskId, n: (scrollTo?.n ?? 0) + 1 });
    }
  }
  // After the render that switched tabs: center the card, following it while cards around it resize (KAI-168).
  const leaveChat = useEffectEvent(() => { if (chatLeft) props.onQChatOpen?.(false); });
  useLayoutEffect(() => {
    if (scrollTo === null) return;
    leaveChat(); // A chat over the queue gives way to the revealed card.
    centerCard(scrollTo.taskId);
  }, [scrollTo, centerCard]);
  // KAI-231: ArrowUp on Focus returns to the top of the queue, unless something else owns the key (focus-scroll.ts).
  useEffect(() => {
    if (tab !== "focus") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const rail = railRef.current;
      if (event.key !== "ArrowUp" || rail === null) return;
      const located = (node: EventTarget | null) => (node instanceof Element && node !== document.body && node !== document.documentElement ? node : null);
      if (!shouldFocusScrollTop(event, {
        tab, scrollTop: rail.scrollTop, target: located(event.target), active: located(document.activeElement),
        modalOpen: document.querySelector(OPEN_MODALS) !== null, pageOpen: document.querySelector(OPEN_PAGES) !== null,
      })) return;
      event.preventDefault();
      if (event.repeat) return; // The first press is already scrolling.
      stopCentering.current();
      rail.scrollTo({ top: 0, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tab]);
  // KAI-121: selecting a card highlights its agent in the multiplexer (the other direction).
  const selectCard = (taskId: string) => {
    setClickedTaskId(taskId);
    const knownTask = [...state.tasks, ...(state.closedTasks ?? [])].find((t) => t.task_id === taskId);
    if (knownTask !== undefined) markTaskNoticesViewed(bridge, knownTask);
    // KAI-179: a task with no agent to highlight is still the user's pick, so Review shows it.
    intents.selectTask?.(taskId, agentToHighlight(state.tasks, taskId, props.selectedAgentId));
  };

  const openCompleted = () => { setTab("completed"); void model.expandClosed(); };
  const openArchived = () => { setTab("archived"); void model.expandClosed(); };
  // On the left, the tab puts the chat over the queue (Back returns to Focus). On the right, it toggles
  // the side panel and the queue stays.
  const pickQChat = () => { if (qchatSide === "left") setTab("focus"); props.onQChatOpen?.(!chatRight); };
  const moreViews = (): MenuItem[] => [{ label: "Archived", checked: tab === "archived", ...(state.closedTasks !== null ? { hint: String(archivedList.length) } : {}), onSelect: openArchived }];
  // A load (refresh, reconnect, reload_required, project switch) resets the
  // Completed list to "not loaded"; reload it while that tab is showing. A
  // failure waits for Retry instead of looping.
  useEffect(() => {
    if ((tab === "completed" || tab === "archived") && state.phase === "ready" && state.closedTasks === null && state.closedError === null) void model.expandClosed();
  }, [tab, state.phase, state.closedTasks, state.closedError, model]);
  const keyFor = (taskId: string) => (placement: Placement) => orderKeyFor(openTasks, taskId, placement);
  const drop = (targetId: string, position: "before" | "after", movedId: string) => {
    const moved = movedId !== "" ? movedId : dragging;
    setDragging(null); setDropAt(null);
    if (moved === null || moved === targetId) return;
    const task = openTasks.find((t) => t.task_id === moved);
    if (task === undefined) return;
    let key: string | null;
    try { key = orderKeyFor(openTasks, moved, { kind: position, targetId }); } catch (error) { setRailMessage((error as Error).message); return; }
    if (key === null) return;
    setRailMessage(null);
    void runTaskUpdate(bridge, model, task, { order_key: key }, "Moving…").then((outcome) => { if (!outcome.ok) setRailMessage(outcome.message); });
  };

  const list = tab === "focus" ? focusList : tab === "completed" ? completedList : tab === "archived" ? archivedList : [];
  return (
    <div ref={railRef} className={`queue-rail${state.stale ? " stale" : ""}`}>
      {state.phase === "failed" ? <div className="banner bad fq-banner">Coordinator unavailable: {state.error} <button type="button" onClick={() => void model.load()}>Retry</button></div> : null}
      {state.stale && state.phase !== "failed" ? (
        <div className="banner fq-banner warn">
          {state.phase === "loading" ? "Reconnecting; values may be stale." : "Live updates unavailable; snapshot values may be stale."}
          {state.phase === "ready" && !state.subscriptionActive ? <button type="button" onClick={() => void model.load()}>Retry updates</button> : null}
        </div>
      ) : null}
      <HostBanner bridge={bridge} records={state.hostRecords} onReviewJoin={props.onReviewJoin} />
      <SlotsBanner slots={state.hostSlots} />
      {tab === "qchat" ? (
        // KAI-165 (the maintainer, 2026-12-07): Queue chat takes the whole rail, from its very top. The project header, the
        // tab row and the task-map views give way to one bar: Back returns to the queue (Focus). KAI-231: dragging
        // the bar to the right docks the chat there.
        <div className={`fq-tabs fq-qchat-top${props.qchatDock !== undefined ? " qchat-draggable" : ""}`} {...chatDrag}>
          <button type="button" className="fq-back" aria-label="Back to the task queue" title="Back to the task queue" onClick={() => { setTab("focus"); props.onQChatOpen?.(false); }}><IconArrowLeft /> Back</button>
          {props.qchatDock !== undefined ? <QChatGrip from="left" /> : null}
          <span className="fq-qchat-title">Queue chat{project !== null ? <span className="fq-qchat-project"> · {project.name}</span> : null}</span>
        </div>
      ) : <>
      <ProjectHeader state={state} onSelectProject={(id) => {
        // KAI-241: picking a project, the shown one included, points Review at its main branch. All has none.
        if (!isAppProject(id)) intents.selectProject?.(id);
        setClickedTaskId(null);
        if (id === state.selectedProjectId) return;
        setTab("focus"); void model.selectProject(id);
      }} onNewProject={() => setSheet("project")} onAddRepository={() => setSheet("repository")} {...(props.onOpenSettings !== undefined ? { onSettings: props.onOpenSettings } : {})}
        scheduledCount={capacityPanel ? 0 : props.scheduledCount ?? 0} {...(props.onOpenSchedule !== undefined ? { onOpenSchedule: props.onOpenSchedule } : {})} />
      {/* With the panel on, the "· N scheduled" link moves back into it, where Focus Queue shows it. */}
      {capacityPanel ? <CapacityPanel bridge={bridge} scheduledCount={props.scheduledCount ?? 0} onOpenSchedule={props.onOpenSchedule} /> : null}
      <div className="fq-tabs">
        <PromptDraftEntry key={project?.project_id ?? "no-project"} projectId={project?.project_id ?? null} onChoose={openTask}>
          <button type="button" className="fq-tab-add" aria-label="New task" title={project === null ? "Create a project first" : "New task"} disabled={project === null} onClick={() => openTask()}><IconPlus /></button>
        </PromptDraftEntry>
        <div className="fq-tab-group" role="tablist">
          {/* Archived stays out of the tab row: right-click Focus or Completed for it. It shows as a tab only while open. */}
          <MenuButton role="tab" selected={tab === "focus"} className={tab === "focus" ? "on" : ""} ariaLabel={`Focus ${openTasks.length}`} title="Right-click for more views"
            label={`Focus ${openTasks.length}`} onPrimary={() => setTab("focus")} items={moreViews} />
          <MenuButton role="tab" selected={tab === "completed"} className={tab === "completed" ? "on" : ""} ariaLabel="Completed" title="Right-click for more views"
            label={`Completed${state.closedTasks !== null ? ` ${unarchived(state.closedTasks).length}` : ""}`} onPrimary={openCompleted} items={moreViews} />
          {tab === "archived" ? (
            <button type="button" role="tab" aria-selected className="on">
              Archived{state.closedTasks !== null ? ` ${archivedList.length}` : ""}
            </button>
          ) : null}
          {props.onQChatOpen !== undefined ? (
            <button type="button" role="tab" aria-selected={chatRight} className={chatRight ? "on" : ""} title="Queue chat: ask about order or request task changes"
              onClick={pickQChat}>QChat</button>
          ) : null}
        </div>
      </div>
      {props.onTaskMapView !== undefined || props.onToggleSchedule !== undefined ? (
        // KAI-130: views of the whole project that open in the larger pane; the open one again returns to the workbench.
        <div className="fq-map-views" role="tablist" aria-label="Task map views">
          {props.onTaskMapView === undefined ? null : RAIL_MAP_VIEWS.map((view) => {
            const Icon = VIEW_ICONS[view];
            // KAI-307: Devices is a version of the board, so Board stays lit there and goes back to the status columns.
            const open = props.taskMapView === view;
            const on = open || (view === "board" && props.taskMapView === "devices");
            return (
              <button key={view} type="button" role="tab" aria-selected={on} className={on ? "on" : ""} title={open ? "Back to the workbench" : TASK_MAP_HINTS[view]}
                disabled={project === null} onClick={() => props.onTaskMapView!(open ? null : view)}>
                <Icon /> {TASK_MAP_LABELS[view]}
              </button>
            );
          })}
          {props.onToggleSchedule !== undefined ? <ScheduleToggle open={props.scheduleOpen === true} onToggle={props.onToggleSchedule} /> : null}
        </div>
      ) : null}
      </>}
      {tab === "qchat" ? (
        <QChatPanel bridge={bridge} target={{ kind: "central", projectId: isAppProject(state.selectedProjectId) ? null : state.selectedProjectId }}
          projects={state.projects} onSelectProject={(id) => { setClickedTaskId(null); void model.selectProject(id); }} projectName={isAppProject(state.selectedProjectId) ? null : project?.name ?? null} onOpenAgent={openAgentAnywhere}
          preferMode={props.qchatPreferMode} preferSeq={props.qchatPreferSeq} />
      ) : <>
      <div className="fq-search-row">
        <label className="fq-search">
          <IconSearch />
          <input type="search" value={query} placeholder={tab === "focus" ? "Today's focus" : tab === "completed" ? "Completed tasks" : "Archived tasks"} aria-label="Search tasks by title, key, or summary"
            onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQuery(""); }} spellCheck={false} />
        </label>
        <MenuButton className="fq-sort" align="end" ariaLabel={`Sort: ${SORT_LABELS[shownSort]}`} title="Sort tasks" label={<><IconSort /></>}
          items={() => availableSortModes(phaseProcess !== null).map((mode) => ({ label: SORT_LABELS[mode], checked: mode === shownSort, onSelect: () => setSort(mode) }))} />
      </div>
      <div className="fq-caption">
        {joinDisplayParts([SORT_CAPTIONS[tab === "focus" ? shownSort : closedSort], ...(query.trim() !== "" ? [`${list.length} ${list.length === 1 ? "match" : "matches"}`] : [])])}
      </div>
      {railMessage !== null ? <div className="fq-card-message" role="status">{railMessage} <button type="button" className="fq-link" onClick={() => setRailMessage(null)}>Dismiss</button></div> : null}
      <div className="fq-list">
        {list.map((task, index) => {
          const move: CardMove | undefined = tab === "focus" && reorder ? { keyFor: keyFor(task.task_id), ...neighbors(list, index) } : undefined;
          // Phase order: a heading opens each phase group (Focus Queue QueueTicketList).
          const group = tab === "focus" && shownSort === "phase" && phaseProcess !== null ? phaseGroup(task.key ?? task.task_id, phaseProcess) : null;
          const above = index > 0 && group !== null ? phaseGroup(list[index - 1]!.key ?? list[index - 1]!.task_id, phaseProcess!) : null;
          const heading = group !== null && (above === null || phaseGroupTitle(above) !== phaseGroupTitle(group))
            ? <PhaseHeading title={phaseGroupTitle(group)} count={list.filter((t) => phaseGroupTitle(phaseGroup(t.key ?? t.task_id, phaseProcess!)) === phaseGroupTitle(group)).length} /> : null;
          return (
            <Fragment key={task.task_id}>
            {heading}
            <TaskCard
              key={task.task_id}
              bridge={bridge}
              model={model}
              task={task}
              intents={intents}
              selectedAgentId={props.selectedAgentId}
              stale={state.stale}
              closed={tab === "completed" || (tab === "archived" && !isOpenStatus(task.status))}
              projectName={cardProjectName(task, state.selectedProjectId, state.projects)}
              selected={task.task_id === inspectedTaskId}
              onSelect={() => selectCard(task.task_id)}
              {...(move !== undefined ? { move } : {})}
              drag={{
                enabled: reorder,
                hint: dropAt !== null && dropAt.id === task.task_id && dragging !== task.task_id ? dropAt.position : null,
                onStart: (id) => { setDragging(id); setRailMessage(null); },
                onOver: (id, position) => { if (dropAt?.id !== id || dropAt.position !== position) setDropAt({ id, position }); },
                onDrop: drop,
                onEnd: () => { setDragging(null); setDropAt(null); },
              }}
              restoreTerminalFocus={props.restoreTerminalFocus}
              dimensions={props.dimensions}
              development={tab === "focus" ? cardDevelopment : null}
            />
            </Fragment>
          );
        })}
        {state.phase === "ready" && state.projects.length === 0 ? (
          <div className="fq-empty-state">
            <p>No projects yet.</p>
            <button type="button" className="primary" onClick={() => setSheet("project")}>New Project</button>
          </div>
        ) : null}
        {state.phase === "ready" && project !== null && list.length === 0 ? (
          <div className="fq-empty-state">
            {query.trim() !== "" ? <p>No tasks match “{query.trim()}”.</p>
              : tab === "focus" ? <><p>No open tasks in {project.name}.</p><PromptDraftEntry key={project.project_id} projectId={project.project_id} onChoose={openTask}><button type="button" className="primary" onClick={() => openTask()}>New Task</button></PromptDraftEntry></>
              : state.closedError !== null ? <><p>{state.closedError}</p><button type="button" className="primary" onClick={() => void model.expandClosed()}>Retry</button></>
              : state.closedTasks === null ? <p>Loading {tab === "archived" ? "archived" : "completed"} tasks…</p>
              : tab === "archived" ? <p>No archived tasks. Archive a task from its ⋯ menu to clear it from Focus and Completed.</p> : <p>No completed tasks yet.</p>}
          </div>
        ) : null}
        {state.phase === "loading" ? <div className="muted fq-loading">Loading…</div> : null}
      </div>
      </>}
      {/* KAI-239: the footer stays in view while the rail scrolls, so a launch's question or failure is never scrolled away, and its rows move none of the controls above. */}
      {props.footer !== undefined ? <div className="rail-footer"><PlacementList bridge={bridge} />{props.footer}</div> : <PlacementList bridge={bridge} />}
      {sheet === "task" && project !== null ? <NewTaskSheet key={project.project_id} bridge={bridge} model={model} projectId={project.project_id} projectName={project.name} initialDraft={initialDraft} onClose={() => setSheet(null)} onLaunched={(id) => intents.openAgent(id)} dimensions={props.dimensions} scheduledCount={props.scheduledCount ?? 0} /> : null}
      {sheet === "project" ? <NewProjectSheet bridge={bridge} model={model} onClose={() => setSheet(null)} /> : null}
      {sheet === "repository" && project !== null ? <NewProjectSheet bridge={bridge} model={model} existing={project} onClose={() => setSheet(null)} /> : null}
    </div>
  );
}

/**
 * KAI-128: the rail's Schedule toggle beside Tree, Board, and Grid. It stays enabled with no project:
 * the page then shows all projects.
 */
export function ScheduleToggle(props: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" role="tab" aria-selected={props.open} className={props.open ? "on" : ""} title={props.open ? "Back to the workbench" : SCHEDULE_HELP}
      aria-label={props.open ? "Close schedule" : "Open schedule"} onClick={props.onToggle}>
      <IconSchedule /> Schedule
    </button>
  );
}
