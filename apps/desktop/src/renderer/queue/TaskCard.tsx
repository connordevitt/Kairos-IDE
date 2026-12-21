// A Focus Queue task card (QueueView.swift TicketCard): completion circle,
// title (double-click renames), priority and status badges, key, `...` menu,
// summary, View Context (the plan is the first row of that tree, KAI-112), the Agents disclosure with New Agent,
// and Task details. KAI-172: archived agents (sleeping or cancelled for a while,
// or resolved) fold away; the ⋯ menu or a right-click on Agents shows them.
// Every action uses IDs (M16-C1). Mutations go through
// task.update with the revision the user saw (task-commands.ts).
import { useRef, useState, useSyncExternalStore, type DragEvent } from "react";
import { attentionCounts } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import type { ListModel } from "../load.js";
import type { QueueTask } from "../api/tasks.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { AgentRow, agentTitle } from "./AgentRow.js";
import { uuidV7Time } from "./agent-labels.js";
import { useNow } from "../hooks.js";
import { isArchivedAgent } from "../supervise/model.js";
import { useViewPrefs } from "../shell/view-prefs.js";
import { cardCompressed, cardLayout, densityPrefs } from "./density-prefs.js";
import { MenuButton, type MenuItem } from "./Menu.js";
import { DependenciesSheet, LinkStepSheet, StepChip, WaitsOnLine, type CardDevelopment } from "../development/queue-hooks.js"; // KAI-110 lane 4
import { NewAgentButton } from "./NewAgentButton.js";
import { NoticeList, markTaskNoticesViewed, openNotices } from "./NoticeList.js"; // KAI-156
import type { Placement } from "./order-key.js";
import { agentsDone, formatCreatedDate, formatTimestamp, OPEN_STATUSES, PRIORITIES, statusLabel, SUMMARY_PLACEHOLDER, taskHandle, taskPriority } from "./queue-view.js";
import { resumeRevision, useTaskUpdate } from "./task-commands.js";
import { CompletionCircle, IconChevronDown, IconChevronRight, IconEllipsis, IconFolder, IconPin } from "./icons.js";
import { ChangesIcon as IconChanges } from "../review/icons.js";

export const DRAG_TYPE = "application/x-kairos-task";
const SUMMARY_CLAMP = 220;

const densitySubscribe = (listener: () => void) => densityPrefs.subscribe(listener);
const densitySnapshot = () => densityPrefs.current;

export type CardDrag = {
  enabled: boolean;
  hint: "before" | "after" | null;
  onStart: (taskId: string) => void;
  onOver: (taskId: string, position: "before" | "after") => void;
  /** movedId comes from the drag's dataTransfer, so a drop never depends on a pending state update. */
  onDrop: (targetId: string, position: "before" | "after", movedId: string) => void;
  onEnd: () => void;
};

export type CardMove = {
  /** The order_key for a placement, or null when the task is already there. Throws OrderKeyError. */
  keyFor: (placement: Placement) => string | null;
  prevId: string | null;
  nextId: string | null;
};

export function TaskCard(props: {
  bridge: KairosBridge;
  model: ListModel;
  task: QueueTask;
  intents: WorkbenchIntents;
  selectedAgentId: string | null;
  stale: boolean;
  closed?: boolean;
  /** The task the Inspector shows; styling only. */
  selected?: boolean;
  /** A user click anywhere on the card selects it for the Inspector. Never called by events. */
  onSelect?: () => void;
  drag?: CardDrag;
  move?: CardMove;
  restoreTerminalFocus?: (() => void) | undefined;
  dimensions?: (() => { cols: number; rows: number }) | undefined;
  /** KAI-110 lane 4: the project's enabled development process (step chip, Waits on, Link to step…, Dependencies…). */
  development?: CardDevelopment | null;
  /** KAI-114 (phone): false hides "Open workspace files", which the phone cannot open yet. */
  workspaceFiles?: boolean;
  /** KAI-114 (phone): shown in place of New Agent when this device may not launch (the access reason). */
  newAgentNote?: string | null;
  /** KAI-187: the task's project, named while All shows every project's tasks; null or absent shows none. */
  projectName?: string | null;
}) {
  const { task, intents } = props;
  const closed = props.closed === true;
  const { update, busy, message, setMessage } = useTaskUpdate(props.bridge, props.model, task);
  // KAI-133: Settings › Appearance › Task cards gives the defaults (layout and
  // view, each Maximal or Minimal); this card's ⋯ menu overrides either for it
  // alone. Minimal layout is the condensed card; minimal view starts compressed.
  // The chevron compresses or expands every card at once.
  const density = useSyncExternalStore(densitySubscribe, densitySnapshot, densitySnapshot);
  // KAI-231: Settings can hide notices; a hidden one is never marked viewed, so it does not auto-clear unseen.
  const { taskNotices } = useViewPrefs();
  const markNoticesViewed = () => { if (taskNotices) markTaskNoticesViewed(props.bridge, task); };
  const layout = cardLayout(density, task.task_id);
  const condensed = layout === "minimal";
  const collapsed = cardCompressed(density, task.task_id);
  const expand = () => { if (collapsed) densityPrefs.setTaskCompressed(task.task_id, false); };
  const toggleCollapse = () => densityPrefs.setCompressedAll(!collapsed);
  const [summaryOpen, setSummaryOpen] = useState(false);
  // Condensed: the summary hides behind the badge row's ▸ Summary disclosure (KAI-133).
  const [summaryShown, setSummaryShown] = useState(false);
  const [agentsOpen, setAgentsOpen] = useState(true);
  const [showArchived, setShowArchived] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  // KAI-331: in minimalist mode, clicking a task expands it to maximalist details; clicking an agent expands that agent.
  // When a host (such as mobile TasksScreen) does not control `selected`, tapping toggles local selection.
  const [localSelected, setLocalSelected] = useState(false);
  const isSelected = props.selected !== undefined ? props.selected : localSelected;
  const [clickedAgentId, setClickedAgentId] = useState<string | null>(null);
  if (!isSelected && clickedAgentId !== null) setClickedAgentId(null);
  const expandedMinimal = condensed && isSelected;
  const ultraMinimal = condensed && !expandedMinimal;
  const [editingTitle, setEditingTitle] = useState<string | null>(null);
  const [editingSummary, setEditingSummary] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [devSheet, setDevSheet] = useState<null | "link" | "dependencies">(null);
  const development = props.development != null && typeof task.key === "string" && task.key !== "" ? props.development : null;
  // One commit per rename: Enter or blur saves, Escape discards, and the
  // finished mark stops a blur during unmount from saving a second time.
  const titleFinished = useRef(false);
  // Each edit sends the revision it started from, so a change made elsewhere
  // while the user types is a conflict, never silently overwritten.
  const titleRevision = useRef(task.revision);
  const summaryRevision = useRef(task.revision);
  // After a conflict the editor reopens with the user's text and the fresh
  // revision, beside the latest saved version, so nothing typed is lost and
  // saving again is a deliberate choice.
  const [titleConflict, setTitleConflict] = useState(false);
  const [summaryConflict, setSummaryConflict] = useState(false);
  const beginRename = () => { titleFinished.current = false; titleRevision.current = task.revision; setTitleConflict(false); expand(); setEditingTitle(task.title); };
  const beginSummaryEdit = () => { summaryRevision.current = task.revision; setSummaryConflict(false); expand(); setSummaryShown(true); setEditingSummary(summary); };
  const priority = taskPriority(task);
  const handle = taskHandle(task);
  const agents = task.agents ?? [];
  const { done, total } = agentsDone(agents);
  // KAI-172: archived agents fold away. A minute's tick lets the auto-archive grace end on time;
  // the selected agent always stays in the list, so opening an archived one never hides it.
  const now = useNow(60_000);
  const archivedAgents = agents.filter((a) => a.agent_id !== props.selectedAgentId && isArchivedAgent(a, now));
  const activeAgents = archivedAgents.length === 0 ? agents : agents.filter((a) => !archivedAgents.includes(a));
  const listedAgents = showArchived ? agents : activeAgents;
  const summary = task.summary ?? "";
  // KAI-104: a lone agent takes the task's title and summary as its own label and scope.
  const agentContext = { title: task.title, summary: task.summary ?? null, agentCount: agents.length };
  const longSummary = summary.length > SUMMARY_CLAMP;
  const editing = editingTitle !== null || editingSummary !== null;
  const createdIso = task.created_at ?? (() => { const ms = uuidV7Time(task.task_id); return ms === null ? null : new Date(ms).toISOString(); })();
  const createdLabel = formatCreatedDate(createdIso, now);

  const saveTitle = async () => {
    if (titleFinished.current) return;
    titleFinished.current = true;
    const next = (editingTitle ?? "").trim();
    setEditingTitle(null);
    setTitleConflict(false);
    if (next === "" || next === task.title) return;
    const outcome = await update({ title: next }, "Renaming…", titleRevision.current);
    if (outcome.ok) return;
    // Busy (nothing sent) or a conflict: keep the user's text open, not dropped.
    const resume = resumeRevision(outcome, task.revision);
    if (outcome.busy === true || resume !== null) {
      if (resume !== null) { titleRevision.current = resume; setTitleConflict(true); setMessage(null); }
      titleFinished.current = false;
      setEditingTitle(next);
    }
  };
  const saveSummary = async () => {
    const next = (editingSummary ?? "").trim();
    setEditingSummary(null);
    setSummaryConflict(false);
    if (next === summary.trim()) return;
    const outcome = await update({ summary: next === "" ? null : next }, "Saving summary…", summaryRevision.current);
    if (outcome.ok) return;
    const resume = resumeRevision(outcome, task.revision);
    if (outcome.busy === true || resume !== null) {
      if (resume !== null) { summaryRevision.current = resume; setSummaryConflict(true); setMessage(null); }
      setEditingSummary(next);
    }
  };
  const move = (placement: Placement) => {
    if (props.move === undefined) return;
    let key: string | null;
    try { key = props.move.keyFor(placement); } catch (error) { setMessage((error as Error).message); return; }
    if (key !== null) void update({ order_key: key }, "Moving…");
  };
  const complete = () => void update({ status: closed ? "backlog" : "resolved" }, closed ? "Reopening…" : "Completing…");

  const priorityItems = (): MenuItem[] => PRIORITIES.map((p) => ({ label: p[0]!.toUpperCase() + p.slice(1), checked: p === priority, onSelect: () => { if (p !== priority) void update({ priority: p }, "Saving…"); } }));
  const statusItems = (): MenuItem[] => OPEN_STATUSES.map((s) => ({ label: statusLabel(s), checked: s === task.status, onSelect: () => { if (s !== task.status) void update({ status: s }, "Saving…"); } }));
  // KAI-133: this card's layout and view, overriding Settings › Appearance › Task cards.
  const viewItems = (): MenuItem[] => [
    { kind: "section", label: "Layout" },
    { label: "Maximal", checked: layout === "maximal", onSelect: () => densityPrefs.setTaskLayout(task.task_id, "maximal") },
    { label: "Minimal", checked: layout === "minimal", onSelect: () => densityPrefs.setTaskLayout(task.task_id, "minimal") },
    { kind: "section", label: "View" },
    { label: "Maximal", checked: !collapsed, onSelect: () => densityPrefs.setTaskCompressed(task.task_id, false) },
    { label: "Minimal", checked: collapsed, onSelect: () => densityPrefs.setTaskCompressed(task.task_id, true) },
  ];
  const archivedToggle = (): MenuItem => ({
    label: showArchived ? "Hide archived agents" : "Show archived agents", checked: showArchived, hint: String(archivedAgents.length),
    disabled: archivedAgents.length === 0 && !showArchived,
    onSelect: () => { if (!showArchived) { expand(); setAgentsOpen(true); } setShowArchived((v) => !v); },
  });
  const moreItems = (): MenuItem[] => {
    const archiveItem: MenuItem = task.archived === true
      ? { label: "Unarchive", onSelect: () => void update({ archived: false }, "Unarchiving…") }
      : { label: "Archive", onSelect: () => void update({ archived: true }, "Archiving…") };
    if (closed) {
      return [
        { label: "Reopen", onSelect: complete },
        archiveItem,
        { kind: "separator" },
        { label: "View details", onSelect: () => setDetailsOpen(true) },
        ...viewItems(),
      ];
    }
    const items: MenuItem[] = [
      // KAI-133: a toggle — in the condensed card this menu is the only way to the details.
      { label: detailsOpen ? "Hide details" : "View details", checked: detailsOpen, onSelect: () => { if (!detailsOpen) expand(); setDetailsOpen((v) => !v); } },
      archivedToggle(),
      { label: task.pinned === true ? "Unpin" : "Pin", onSelect: () => void update({ pinned: task.pinned !== true }, task.pinned === true ? "Unpinning…" : "Pinning…") },
      { label: "Rename…", onSelect: beginRename },
      { label: "Edit summary…", onSelect: beginSummaryEdit },
      ...(development !== null ? [
        { label: "Link to step…", onSelect: () => setDevSheet("link") },
        { label: "Dependencies…", onSelect: () => setDevSheet("dependencies") },
      ] : []),
      ...viewItems(),
      { kind: "section", label: "Priority" },
      ...priorityItems(),
      { kind: "section", label: "Status" },
      ...statusItems(),
    ];
    if (props.move !== undefined) {
      items.push(
        { kind: "separator" },
        { label: "Move to top", onSelect: () => move({ kind: "top" }), disabled: props.move.prevId === null },
        { label: "Move up", onSelect: () => move({ kind: "before", targetId: props.move!.prevId! }), disabled: props.move.prevId === null },
        { label: "Move down", onSelect: () => move({ kind: "after", targetId: props.move!.nextId! }), disabled: props.move.nextId === null },
        { label: "Move to bottom", onSelect: () => move({ kind: "bottom" }), disabled: props.move.nextId === null },
      );
    }
    items.push(
      { kind: "separator" },
      archiveItem,
      { label: "Mark as complete", onSelect: complete },
      { label: "Cancel task…", danger: true, onSelect: () => setConfirmCancel(true) },
    );
    return items;
  };

  const drag = props.drag;
  const dragProps = drag === undefined || !drag.enabled || closed ? {} : {
    draggable: !editing && busy === null,
    onDragStart: (e: DragEvent<HTMLDivElement>) => {
      e.dataTransfer.setData(DRAG_TYPE, task.task_id);
      e.dataTransfer.effectAllowed = "move";
      drag.onStart(task.task_id);
    },
    onDragOver: (e: DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = e.currentTarget.getBoundingClientRect();
      drag.onOver(task.task_id, e.clientY < rect.top + rect.height / 2 ? "before" : "after");
    },
    onDrop: (e: DragEvent<HTMLDivElement>) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      const rect = e.currentTarget.getBoundingClientRect();
      drag.onDrop(task.task_id, e.clientY < rect.top + rect.height / 2 ? "before" : "after", e.dataTransfer.getData(DRAG_TYPE));
    },
    onDragEnd: () => drag.onEnd(),
  };
  // KAI-127: a finished turn the user has viewed no longer marks the card.
  // KAI-172: only the agents the card lists mark it; archived ones count while shown.
  const openAttention = listedAgents.some((a) => (a.attention ?? []).some(attentionCounts)) || (taskNotices && openNotices(task).length > 0);

  // The summary, editor or text. Comfortable renders it in the title column;
  // condensed renders it edge to edge below the head, and only once its ▸
  // Summary disclosure (or an edit) opens it (KAI-133).
  const summaryBlock = editingSummary !== null ? (
    <div className="fq-summary-edit">
      {summaryConflict ? (
        <div className="fq-conflict-note" role="status">
          Changed elsewhere. Latest summary: “{summary === "" ? "(empty)" : summary.length > 160 ? `${summary.slice(0, 160)}…` : summary}”. Your text is kept below: Save writes it over that change, Keep theirs discards it.
        </div>
      ) : null}
      <textarea aria-label="Task summary" value={editingSummary} placeholder={SUMMARY_PLACEHOLDER} maxLength={2000} rows={4} autoFocus
        onChange={(e) => setEditingSummary(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setSummaryConflict(false); setEditingSummary(null); } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void saveSummary(); }} />
      <div className="fq-row-end">
        <button type="button" onClick={() => { setSummaryConflict(false); setEditingSummary(null); }}>{summaryConflict ? "Keep theirs" : "Cancel"}</button>
        <button type="button" className="primary" onClick={() => void saveSummary()}>Save</button>
      </div>
    </div>
  ) : summary !== "" ? (
    <div className="fq-summary-wrap">
      <p className={`fq-summary${longSummary && !summaryOpen ? " clamped" : ""}`} onDoubleClick={() => { if (!closed) beginSummaryEdit(); }} title={closed ? undefined : "Double-click to edit"}>{summary}</p>
      {longSummary ? <button type="button" className="fq-link" onClick={() => setSummaryOpen((v) => !v)}>{summaryOpen ? "Less" : "More"}</button> : null}
    </div>
  ) : null;

  return (
    <div
      className={`task fq-card${closed ? " closed" : ""}${condensed ? " condensed" : ""}${drag?.hint ? ` drop-${drag.hint}` : ""}${openAttention ? " needs-attention" : ""}${busy !== null ? " busy" : ""}${isSelected ? " selected" : ""}`}
      data-task-id={task.task_id}
      onClickCapture={(e) => {
        if (e.target instanceof Element) {
          // KAI-331: View Context and ▸ Summary let the user peek without selecting/expanding the task.
          if (e.target.closest(".fq-summary-toggle, .fq-view-context-inline, .fq-summary-wrap .fq-link") !== null) return;
          if (e.target.closest(".fq-agent") === null && clickedAgentId !== null) setClickedAgentId(null);
        }
        if (props.onSelect !== undefined) props.onSelect();
        else if (props.selected === undefined) setLocalSelected((v) => !v);
      }}
      {...dragProps}
    >
      <div className="fq-card-head">
        <div className="fq-card-gutter">
          <button type="button" className={`fq-check${closed ? " checked" : ""}${task.status === "cancelled" ? " cancelled" : ""}`} onClick={complete} disabled={busy !== null}
            aria-label={closed ? `Reopen ${handle}` : `Mark ${handle} complete`} title={closed ? "Reopen this task" : "Mark this task complete"}>
            <CompletionCircle checked={closed} cancelled={task.status === "cancelled"} />
          </button>
          <button type="button" className="fq-collapse" onClick={toggleCollapse} aria-label={collapsed ? `Expand task ${handle}` : `Collapse task ${handle}`}
            title={collapsed ? "Expand every card" : "Compress every card"}>
            {collapsed ? <IconChevronRight /> : <IconChevronDown />}
          </button>
        </div>
        <div className="fq-card-main">
          <div className="fq-card-titlerow">
            {editingTitle !== null ? (
              <input className="fq-title-input" aria-label="Task title" value={editingTitle} autoFocus maxLength={200}
                onChange={(e) => setEditingTitle(e.target.value)} onBlur={() => void saveTitle()}
                onKeyDown={(e) => { if (e.key === "Enter") void saveTitle(); else if (e.key === "Escape") { titleFinished.current = true; setTitleConflict(false); setEditingTitle(null); } }} />
            ) : (
              <span className="task-title fq-title" title={closed ? task.title : "Double-click to rename"} onDoubleClick={() => { if (!closed) beginRename(); }}>{task.title}</span>
            )}
            {task.pinned === true ? <span className="fq-pinned" title="Pinned to the top">
              <IconPin />
            </span> : null}
            <div className="fq-card-corner">
              <MenuButton className="fq-more" align="end" ariaLabel={`More options for ${handle}`} title="Pin, prioritize, move, complete, or cancel this task" label={<IconEllipsis />} items={moreItems} />
              <span className={condensed ? "fq-key" : `fq-key priority-${priority}`}>{handle}</span>
            </div>
          </div>
          {editingTitle !== null && titleConflict ? (
            <div className="fq-conflict-note" role="status">
              Changed elsewhere. Latest title: “{task.title}”. Your text is kept above: Enter saves it over that change, Escape keeps the latest.
            </div>
          ) : null}
          <div className="fq-badges">
            {props.projectName != null ? <span className="fq-badge project" title={`Project: ${props.projectName}`}>{props.projectName}</span> : null}
            {!ultraMinimal ? (
              <>
                {closed ? <span className={`fq-badge priority priority-${priority}`}>{priority}</span> : (
                  <MenuButton className={`fq-badge priority priority-${priority}`} ariaLabel={`Priority: ${priority}`} title="Change task priority" label={priority} items={priorityItems} disabled={busy !== null} />
                )}
                {closed ? <span className={`fq-badge status status-${task.status}`}>{statusLabel(task.status)}</span> : (
                  <MenuButton className={`fq-badge status status-${task.status}`} ariaLabel={`Status: ${statusLabel(task.status)}`} title="Change task status" label={statusLabel(task.status)} items={statusItems} disabled={busy !== null} />
                )}
                {development !== null && !closed ? <StepChip task={task} development={development} disabled={busy !== null} /> : null}
              </>
            ) : null}
            {/* KAI-133 / KAI-331 condensed: View Context and ▸ Summary stay available without selecting the task. */}
            {condensed ? (
              <button type="button" className="fq-view-context-inline" title="Open this task's context (the plan tree)"
                onClick={() => { markNoticesViewed(); intents.openFiles({ kind: "task", task_id: task.task_id }, `${handle} context`); }}>
                <IconFolder /> View Context
              </button>
            ) : null}
            {ultraMinimal && summary !== "" ? (
              <button type="button" className={`fq-summary-toggle${summaryShown ? " open" : ""}`} aria-expanded={summaryShown}
                onClick={() => setSummaryShown((v) => !v)} title={summaryShown ? "Hide the summary" : "Show the summary"}>
                <IconChevronRight size={10} />Summary
              </button>
            ) : null}
            {busy !== null ? <span className="fq-busy">{busy}</span> : null}
          </div>
          {expandedMinimal && createdLabel !== null ? (
            <div className="fq-card-created" title={formatTimestamp(createdIso)}>Created {createdLabel}</div>
          ) : null}
          {development !== null && !closed && !ultraMinimal ? <WaitsOnLine task={task} development={development} /> : null}
          {!collapsed && !condensed ? summaryBlock : null}
        </div>
      </div>
      {condensed && (expandedMinimal || editingSummary !== null || summaryShown) && summaryBlock !== null ? (
        <div className="fq-summary-full">{summaryBlock}</div>
      ) : null}
      {confirmCancel ? (
        <div className="fq-confirm" role="alertdialog" aria-label="Cancel this task?">
          <span>Cancel this task? Its agents and files stay available.</span>
          <button type="button" onClick={() => setConfirmCancel(false)}>Keep</button>
          <button type="button" className="danger" onClick={() => { setConfirmCancel(false); void update({ status: "cancelled" }, "Cancelling…"); }}>Cancel task</button>
        </div>
      ) : null}
      {message !== null ? <div className="fq-card-message" role="status">{message} <button type="button" className="fq-link" onClick={() => setMessage(null)}>Dismiss</button></div> : null}
      {devSheet === "link" && development !== null ? <LinkStepSheet task={task} development={development} onClose={() => setDevSheet(null)} /> : null}
      {devSheet === "dependencies" && development !== null ? <DependenciesSheet task={task} development={development} onClose={() => setDevSheet(null)} /> : null}
      {/* KAI-156: notices from kairos notify stay visible on a collapsed card until dismissed. */}
      {taskNotices ? <NoticeList bridge={props.bridge} task={task} intents={intents} inlineFiles={props.workspaceFiles === false} /> : null}
      {!collapsed ? (
        <>
          {condensed ? null : (
            <div className="fq-card-actions">
              <button type="button" onClick={() => { markNoticesViewed(); intents.openFiles({ kind: "task", task_id: task.task_id }, `${handle} context`); }}>
                <IconFolder /> View Context
              </button>
            </div>
          )}
          {!closed && (!ultraMinimal || activeAgents.length > 0 || showArchived) ? (
            <div className="fq-agents">
              {/* KAI-172: a click opens or closes the list; a right-click offers the archived agents. KAI-331: hidden in unselected minimalist cards. */}
              {!ultraMinimal ? (
                <MenuButton className="fq-agents-toggle" ariaLabel={`Agents (${activeAgents.length})${archivedAgents.length > 0 ? `, ${archivedAgents.length} archived` : ""}`}
                  title={archivedAgents.length > 0 || showArchived ? "Right-click to show or hide archived agents" : "Show or hide this task's agents"}
                  onPrimary={() => setAgentsOpen((v) => !v)} items={() => [archivedToggle()]}
                  label={<>
                    {agentsOpen ? <IconChevronDown size={10} /> : <IconChevronRight size={10} />}
                    <span>Agents ({activeAgents.length})</span>
                    {archivedAgents.length > 0 ? <span className="fq-archived-count">{archivedAgents.length} archived</span> : null}
                    <span className="spacer" />
                    {total > 0 ? <span className="fq-done-count">{done}/{total} done</span> : null}
                  </>} />
              ) : null}
              {ultraMinimal || agentsOpen ? (
                <>
                  {activeAgents.map((agent) => (
                    <AgentRow key={agent.agent_id} bridge={props.bridge} model={props.model} agent={agent} selected={agent.agent_id === props.selectedAgentId} stale={props.stale}
                      task={agentContext} queueTask={task} compact={condensed} expanded={condensed ? agent.agent_id === clickedAgentId : undefined} restoreTerminalFocus={props.restoreTerminalFocus}
                      onOpen={() => { if (condensed) setClickedAgentId(agent.agent_id); markNoticesViewed(); intents.openAgent(agent.agent_id); }} />
                  ))}
                  {!ultraMinimal && activeAgents.length === 0 ? <div className="fq-empty">No active agents</div> : null}
                  {/* KAI-220: the way back to an agent that ended a while ago; its row has Play. */}
                  {!ultraMinimal && !showArchived && archivedAgents.length > 0 ? (
                    <button type="button" className="fq-link fq-show-archived" title="Show this task's ended agents, each with Play to continue it" onClick={() => setShowArchived(true)}>Show {archivedAgents.length} archived</button>
                  ) : null}
                  {showArchived && archivedAgents.length > 0 ? (
                    <div className="fq-agents-archived" aria-label="Archived agents">
                      <div className="fq-agents-archived-head">
                        <span>Archived ({archivedAgents.length})</span>
                        <button type="button" className="fq-link" onClick={() => setShowArchived(false)}>Hide</button>
                      </div>
                      {archivedAgents.map((agent) => (
                        <AgentRow key={agent.agent_id} bridge={props.bridge} model={props.model} agent={agent} selected={false} stale={props.stale}
                          task={agentContext} queueTask={task} compact={condensed} expanded={condensed ? agent.agent_id === clickedAgentId : undefined} restoreTerminalFocus={props.restoreTerminalFocus}
                          onOpen={() => { if (condensed) setClickedAgentId(agent.agent_id); markNoticesViewed(); intents.openAgent(agent.agent_id); }} />
                      ))}
                    </div>
                  ) : null}
                  {!ultraMinimal ? (
                    props.newAgentNote != null ? <div className="fq-empty fq-access-note">New Agent: {props.newAgentNote}</div> : (
                      <NewAgentButton bridge={props.bridge} task={task} onLaunched={(id) => intents.openAgent(id)} onSucceeded={() => props.model.commandSucceeded(task.task_id)} dimensions={props.dimensions} />
                    )
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
          {/* KAI-133 condensed: no details row — Task details is the ⋯ menu's first item. */}
          {condensed ? null : (
            <button type="button" className="fq-details-toggle" aria-expanded={detailsOpen} onClick={() => setDetailsOpen((v) => !v)}>
              <span>{detailsOpen ? "Hide task details" : "Task details"}</span>
              {detailsOpen ? <span className="fq-flip"><IconChevronDown /></span> : <IconChevronDown />}
            </button>
          )}
          {detailsOpen ? (
            <div className="fq-details">
              <dl>
                <dt>Key</dt><dd>{task.key ?? "none"}</dd>
                <dt>Task ID</dt><dd className="mono">{task.task_id}</dd>
                <dt>Project ID</dt><dd className="mono">{task.project_id}</dd>
                <dt>Revision</dt><dd>{task.revision}</dd>
                <dt>Created</dt><dd>{formatTimestamp(task.created_at)}</dd>
                <dt>Updated</dt><dd>{formatTimestamp(task.updated_at)}</dd>
                <dt>Order key</dt><dd className="mono">{task.order_key}</dd>
              </dl>
              {agents.map((agent) => (
                <div className="fq-detail-agent" key={agent.agent_id}>
                  <span title={agent.agent_id}>{agentTitle(agent, agentContext)} <span className="mono muted">{agent.agent_id.slice(0, 8)}</span></span>
                  {props.workspaceFiles !== false ? (
                    <button type="button" onClick={() => intents.openFiles({ kind: "workspace", agent_id: agent.agent_id }, `${agentTitle(agent, agentContext)} workspace`)}>
                      <IconFolder /> Open workspace files
                    </button>
                  ) : null}
                  {intents.openChanges !== undefined ? (
                    <button type="button" onClick={() => intents.openChanges?.(agent.agent_id)}>
                      <IconChanges /> Review changes
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
