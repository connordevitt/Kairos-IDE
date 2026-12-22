// KAI-107: the Supervise multiplexer panel. Agent terminals side by side,
// Mobile counterpart: mobile/SessionGrid.tsx, the Agent tab's pinch-out grid (KAI-186).
// each its own kairosd session view (TerminalView, its own writer lease):
//   tasks level: each task's lead agent; a tile's header opens the task;
//   agents level: every agent of that task, with a back button in the toolbar.
// More than six tiles become pages shown as tabs, so at most six terminals
// attach at once. Navigation lives in the workbench controller; every call
// here is a user action, and status changes never move focus (M14 rule B).
// KAI-123 (the maintainer, 2026-12-03): at most two bars above the tiles. The counts
// and the back button sit in the window toolbar (SuperviseSummary), and the
// page tabs take the row of Dockview's tab strip, which Supervise hides.
//
// KAI-125: tmux-style layouts (supervise/layout.ts). Tiles are positioned
// siblings keyed by agent, so a moved pane keeps its terminal mounted. A pane
// dragged by its header shows an overlay preview: the other panes' boxes
// slide to where they would land and the dragged pane's box marks its spot.
// The real terminals move once, on drop, so a hover never resizes a PTY. The
// View menu picks a page's layout (SuperviseViewMenu). Each pane's resolve
// button ends the agent (supervise/resolve.ts); at the tasks level a
// double-click on a pane's header opens its task, like the header's button.
// KAI-127: status, count bubble, and page dot take the shared status colors,
// and the focused pane of a shown multiplexer marks its agent's finished turn viewed.
// KAI-165 (the maintainer, 2026-12-07): the pane the QChat Orchestrator is looking at
// wears the Orchestrator's color and an "Orchestrator" chip while its turn names
// that agent, its session, or its task (qchat/model.ts: the looking store, fed by
// the QChat panel's and the notifier's own polls; this panel sends no request).
// KAI-175 (the maintainer, 2026-12-08): inside a task, a double-click on a pane zooms it
// to fill the multiplexer, as if the task had only that agent; the toolbar's
// "‹ Agents" button (or a double-click on the zoomed pane's header) brings the
// grid back on the page the user left. The zoomed pane keeps its terminal.
// KAI-220 (the maintainer, 2026-12-15): each pane has the agent's Pause or Play (agent-run.ts), on its
// provider glyph (KAI-231), as the first item of its menu, and large in the body of a pane whose agent has ended.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { formatAge, formatStateAge, formatStatus, joinDisplayParts, statusTone, type StatusTone } from "@kairos/domain/format-status";
import { useBridge, type KairosBridge } from "../bridge.js";
import { RUN_WORD, runAgent, runControl, runFailure, useRunState } from "../agent-run.js"; // KAI-220
import { RoleBadge, isOrchestrator, roleMenuItems, useRoleDropClass } from "../agent-role.js"; // KAI-236
import { pausedCause, pausedText } from "../session-end-cause.js";
import { useNow } from "../hooks.js";
import { AgentNoticeLines, useAgentNotices } from "../agent-notices.js";
import type { TerminalViewHandle } from "../TerminalView.js";
import { AgentTerminal } from "../chat/AgentTerminal.js"; // KAI-299: Settings › Appearance › Agent view
import { useChatFileLinkOpener } from "../chat/useChatFileLink.js"; // KAI-338
import { useWorkbenchIntents } from "../workbench/intents.js";
import { useMarkViewed } from "../viewed.js";
import type { ListModel, ListState } from "../load.js";
import type { QueueAgent } from "../api/tasks.js";
import { agentTitle } from "../queue/AgentRow.js";
import { agentDevice, DeviceTag, runsOnText, useThisDeviceLabel } from "../device-origin.js"; // KAI-300
import { IconChevronDown, IconChevronRight, IconSearch, ProviderGlyph, RunIcon } from "../queue/icons.js";
import { agentGlyphKey, agentLabel } from "../queue/agent-labels.js";
import { MenuButton, type MenuItem } from "../queue/Menu.js";
import type { ControllerSnapshot, WorkbenchController } from "../workbench/controller.js";
import { useWorkbenchServices } from "../workbench/services.js";
import { ViewMenu, useViewPrefs } from "../shell/ViewMenu.js";
import { getLooking, subscribeLooking, type OrchestratorLooking } from "../qchat/model.js";
import { isLive, lookedAt, settleNav, superviseAgents, superviseScreen, superviseTasks, tileGlance, zoomScreen, type SuperviseLevel, type SuperviseScreen, type SuperviseTile } from "./model.js";
import {
  PRESET_LABELS, PRESETS, autoLayout, applyDrop, dropCaption, dropTarget, layoutOrder, layoutTree, leafRects, pageKey, reconcile,
  type DropTarget, type PaneLayout, type Rect,
} from "./layout.js";
import { otherLiveAgents, resolveFailure, resolveItems, resolveMenu, runResolve, type ResolveMenuProps, type ResolvePlan } from "./resolve.js";
import { resolveSteps } from "./resolve-steps.js";

// KAI-296: the steps moved beside the queue's agent rows, which resolve agents too.
export { resolveSteps };

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The toolbar's count line: the tasks and agents the multiplexer holds, and how many run. */
export function screenSummary(screen: SuperviseScreen, tasks: ListState["tasks"]): string {
  // KAI-125: agents that have panes (a resolved agent whose session ended has left).
  const agents = screen.level === "agents" ? (screen.task === null ? [] : superviseAgents(screen.task)) : superviseTasks(tasks).flatMap(superviseAgents);
  const counts = [plural(agents.length, "agent", "agents"), `${agents.filter(isLive).length} live`];
  return joinDisplayParts(screen.level === "agents" ? counts : [plural(screen.total, "task", "tasks"), ...counts]);
}

function useList(model: ListModel): ListState {
  return useSyncExternalStore(
    useCallback((notify: () => void) => model.subscribe(() => notify()), [model]),
    () => model.current, () => model.current,
  );
}

function useNav(controller: WorkbenchController): ControllerSnapshot {
  return useSyncExternalStore(
    useCallback((notify: () => void) => controller.subscribe(() => notify()), [controller]),
    () => controller.current, () => controller.current,
  );
}

/**
 * KAI-123: Supervise's place and counts in the window toolbar, right of the
 * mode title. Inside a task: a back button and the task's title first.
 */
export function SuperviseSummary() {
  const { model, controller } = useWorkbenchServices();
  const list = useList(model);
  const wb = useNav(controller);
  const { panesPerPage } = useViewPrefs();
  const searching = wb.superviseSearch.query.trim() !== "";
  const screen = zoomScreen(superviseScreen(wb.supervise, list.tasks, panesPerPage, wb.superviseSearch, list.stale), wb.superviseZoom, searching);
  const loading = list.phase === "loading" || list.phase === "idle";
  const zoomedAgent = screen.zoomed ? screen.tiles[0]?.agent ?? null : null;
  return (
    <span className="sv-summary">
      {screen.level === "agents" && screen.task !== null ? (
        <>
          {zoomedAgent !== null ? (
            <button type="button" className="sv-back" title="Back to every agent of this task" onClick={() => controller.superviseBack()}>‹ Agents</button>
          ) : (
            <button type="button" className="sv-back" title="Back to every task's lead agent" onClick={() => controller.superviseBack()}>‹ Tasks</button>
          )}
          <span className="sv-task" title={screen.task.title}>{screen.task.title}</span>
          {zoomedAgent !== null ? <span className="sv-task sv-zoomed-agent" title={agentTitle(zoomedAgent)}>› {agentTitle(zoomedAgent)}</span> : null}
        </>
      ) : null}
      <span className="sv-counts" role={wb.superviseSearch.query.trim() !== "" ? "status" : undefined}>
        {loading ? "Loading tasks…" : searching ? plural(screen.total, "matching agent", "matching agents") : screenSummary(screen, list.tasks)}
      </span>
    </span>
  );
}

/** Pixels a pointer moves with the button held before a press becomes a drag. */
export const DRAG_THRESHOLD_PX = 6;

const pct = (n: number): string => `${(n * 100).toFixed(4)}%`;

/** A pane's box inside the stage, 2px in from its layout rect so neighbours sit 4px apart. */
export function placeStyle(r: Rect): CSSProperties {
  return { left: `calc(${pct(r.x)} + 2px)`, top: `calc(${pct(r.y)} + 2px)`, width: `calc(${pct(r.w)} - 4px)`, height: `calc(${pct(r.h)} - 4px)` };
}

const FULL: Rect = { x: 0, y: 0, w: 1, h: 1 };

/** A double-click on these keeps its own meaning and does not open the pane's task. */
export function opensNothing(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("button, input, textarea, select, a, [role='menu'], [role='alertdialog'], [role='dialog']") !== null;
}

/** The pane header's tooltip: what dragging and double-clicking it do. */
export function headTitle(level: SuperviseLevel, canDrag: boolean, zoomed = false): string | undefined {
  const drag = canDrag ? "Drag to move this pane: onto a pane to swap or split it, to a side or corner to change the layout" : null;
  const open = level === "tasks" ? "Double-click the pane to show this task's agents"
    : zoomed ? "Double-click this header to show every agent of the task again"
    : "Double-click the pane to show this agent alone";
  const parts = [drag, open].filter((part): part is string => part !== null);
  return parts.length === 0 ? undefined : parts.join(". ");
}

/**
 * KAI-125: the View menu's section for the Supervise page on screen: the tmux
 * presets (checked when the page follows one) and a reset to queue order.
 * Empty for a page of one pane, which has nothing to arrange.
 */
export function layoutMenuItems(layout: PaneLayout, ids: readonly string[], set: (layout: PaneLayout) => void): MenuItem[] {
  if (ids.length < 2) return [];
  return [
    { kind: "separator" },
    { kind: "section", label: "Supervise: this page's layout" },
    ...(layout.preset === "custom" ? [{ kind: "note" as const, label: "Custom: a pane was dropped on another's edge." }] : []),
    ...PRESETS.map((p): MenuItem => ({ label: PRESET_LABELS[p], checked: p === layout.preset, onSelect: () => set({ preset: p, order: layoutOrder(layout) }) })),
    // The pane header's tooltip explains dragging; one more line here would clip the menu on a short window.
    { label: "Reset to queue order", onSelect: () => set(autoLayout(ids)) },
  ];
}

/** KAI-124's View menu with the current Supervise page's layout section (rendered in Supervise mode). */
export function SuperviseViewMenu() {
  const { model, controller } = useWorkbenchServices();
  const list = useList(model);
  const wb = useNav(controller);
  const layouts = controller.superviseLayouts;
  useSyncExternalStore(
    useCallback((notify: () => void) => layouts.subscribe(notify), [layouts]),
    () => layouts.current, () => layouts.current,
  );
  const { panesPerPage } = useViewPrefs();
  const searching = wb.superviseSearch.query.trim() !== "";
  // KAI-175: a zoomed pane is a page of one, which has nothing to arrange.
  const screen = zoomScreen(superviseScreen(wb.supervise, list.tasks, panesPerPage, wb.superviseSearch, list.stale), wb.superviseZoom, searching);
  const key = `${searching ? "search:" : ""}${pageKey(screen.task?.task_id ?? null, screen.page)}`;
  const ids = screen.tiles.map((tile) => tile.key);
  const layout = reconcile(layouts.get(key), ids);
  return <ViewMenu extraItems={() => layoutMenuItems(layout, ids, (next) => layouts.set(key, next))} />;
}

type DragHandlers = {
  down: (key: string, event: ReactPointerEvent<HTMLElement>) => void;
  move: (event: ReactPointerEvent<HTMLElement>) => void;
  up: (event: ReactPointerEvent<HTMLElement>) => void;
  cancel: (event: ReactPointerEvent<HTMLElement>) => void;
};

export function ResolveButton(props: ResolveMenuProps & { name: string; busy: string | null }) {
  const [primary] = props.plans;
  if (primary === undefined) return null;
  const { control } = props;
  return (
    <span className="sv-resolve" onPointerDown={(e) => e.stopPropagation()}>
      <button type="button" className="sv-resolve-main" title={primary.detail} disabled={props.busy !== null} onClick={() => props.onRequest(primary)}>
        {props.busy ?? primary.label}
      </button>
      <MenuButton className="sv-resolve-more" align="end" ariaLabel={`More options for ${props.name}`} title={`More options: ${control === null ? "" : `${control.action} this agent, `}make ${control === null ? "this agent" : "it"} the orchestrator, archive or cancel it, or finish the whole task`} label={<IconChevronDown size={10} />}
        disabled={props.busy !== null} items={() => resolveItems(props)} />
    </span>
  );
}

/** KAI-165: the Orchestrator's current look, from the window's looking store. */
function useOrchestratorLooking(): OrchestratorLooking | null {
  return useSyncExternalStore(subscribeLooking, getLooking, getLooking);
}

function Tile(props: {
  bridge: KairosBridge;
  model: ListModel;
  tile: SuperviseTile;
  level: SuperviseLevel;
  focused: boolean;
  /** KAI-165: the Orchestrator's color while it looks at this pane, else null. */
  orchestrator: string | null;
  stale: boolean;
  now: number;
  place: Rect;
  canDrag: boolean;
  dragging: boolean;
  drag: DragHandlers;
  resolving: string | null;
  onResolve: (tile: SuperviseTile, plan: ResolvePlan) => void;
  onOpenTask: (taskId: string) => void;
  /** KAI-175: this pane fills the multiplexer (agents level). */
  zoomed: boolean;
  onZoom: (agentId: string) => void;
  onUnzoom: () => void;
  onFocusAgent: (agentId: string) => void;
  onTerminalHandle: (agentId: string, handle: TerminalViewHandle | null) => void;
  /** False while the multiplexer's tab is hidden: its terminals release WebGL (M15 section 5.2). */
  visible: boolean;
}) {
  const { tile, now, onTerminalHandle } = props;
  const { agent, task } = tile;
  const status = agent.status == null ? null : props.stale ? { ...agent.status, stale: true } : agent.status;
  // KAI-127: the records decide ready for review (unread) or idle (viewed) for a finished turn.
  // KAI-220: the command, then the pause, name themselves; kairosd's state for a pause is the plain "sleeping".
  const run = useRunState(props.bridge, agent.agent_id);
  const control = runControl(agent, props.bridge, run);
  const runError = runFailure(agent, props.bridge, run);
  const toggleRun = () => {
    if (control === null || control.busy || control.blocked !== null) return;
    void runAgent(props.bridge, agent, control.action, () => props.model.refreshTask(agent.task_id));
  };
  const paused = pausedCause(agent);
  const statusText = control?.note != null ? control.note : paused !== null ? pausedText(paused, now) : status === null ? "status unknown" : formatStateAge(status, now, tile.records);
  const fullStatus = status === null ? statusText : formatStatus(status, now, undefined, tile.records);
  const minimal = useViewPrefs().supervisePanes === "minimal";
  // KAI-300: the computer the agent runs on. Minimal: on the state's tooltip and in the strip below. Maximal: beside the status.
  const device = agentDevice(agent, useThisDeviceLabel());
  const glance = tileGlance(tile, props.stale);
  const name = agentTitle(agent);
  const agentId = agent.agent_id;
  const notices = useAgentNotices(props.model, agent);
  // KAI-127: the focused tile of a shown multiplexer is the agent the user is looking at.
  useMarkViewed(props.bridge, tile.records, props.visible && props.focused);
  const handleRef = useCallback((h: TerminalViewHandle | null) => onTerminalHandle(agentId, h), [onTerminalHandle, agentId]);
  const [pending, setPending] = useState<ResolvePlan | null>(null);
  const plans = resolveMenu(task, agent as QueueAgent, name, now);
  const request = (plan: ResolvePlan) => {
    if (plan.confirm !== null) setPending(plan);
    else props.onResolve(tile, plan);
  };
  // KAI-335: the status opens the same menu as the pane's ⋯ button or icon.
  const menuItems = () => resolveItems({ plans, roleItems, othersLive: otherLiveAgents(task, agent as QueueAgent), control, onRun: toggleRun, onRequest: request });
  const statusMenu = { ariaLabel: `Status and actions for ${name}`, align: "end" as const, contextMenu: true, disabled: props.resolving !== null, items: menuItems };
  // KAI-236: the role in both menus, its icon in the strip below the terminal, and the pane as a place to drop it.
  const roleItems = roleMenuItems(props.bridge, props.model, agent as QueueAgent);
  // KAI-338: clickable file links in Supervise Chat tiles open in Review (or prompt outside Kairos roots).
  const intents = useWorkbenchIntents();
  const fileLinks = useChatFileLinkOpener(props.bridge, intents, {
    agent_id: agentId,
    task_id: task.task_id,
    ...(task.project_id !== undefined ? { project_id: task.project_id } : {}),
  });
  const orchestrates = isOrchestrator(agent as QueueAgent);
  const roleDrop = useRoleDropClass(agentId).trim();
  const classes = ["sv-tile", roleDrop, props.focused ? "focused" : "", tile.attention > 0 ? "attention" : "", props.orchestrator !== null ? "orchestrator" : "", props.dragging ? "dragging" : ""].filter((c) => c !== "").join(" ");
  const style = props.orchestrator === null ? placeStyle(props.place) : { ...placeStyle(props.place), "--sv-orchestrator": props.orchestrator } as CSSProperties;
  const head = props.canDrag ? {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => props.drag.down(tile.key, e),
    onPointerMove: props.drag.move,
    onPointerUp: props.drag.up,
    onPointerCancel: props.drag.cancel,
  } : {};
  return (
    <section className={classes} data-agent={agentId} data-pane={tile.key} aria-label={joinDisplayParts([task.title, name])} style={style}
      // A click picks the tile even when it is already highlighted (KAI-121: the rail
      // then shows its task again); focus from the keyboard picks it when it is not.
      onPointerDownCapture={() => props.onFocusAgent(agentId)}
      onFocusCapture={() => { if (!props.focused) props.onFocusAgent(agentId); }}
      // the maintainer (2026-12-03): at the tasks level a double-click anywhere on the pane, its
      // terminal included, opens the task's agents like the header's button. The capture
      // phase sees it before the terminal does. Buttons, menus, and the confirm strip keep
      // their own clicks. KAI-175: inside a task the same double-click zooms the pane to
      // fill the multiplexer. A zoomed pane restores the grid only from its header, so a
      // terminal double-click there selects a word.
      onDoubleClickCapture={(e) => {
        if (opensNothing(e.target)) return;
        if (props.level === "tasks") props.onOpenTask(task.task_id);
        else if (!props.zoomed) props.onZoom(agentId);
        else if (e.target instanceof Element && e.target.closest(".sv-tile-head") !== null) props.onUnzoom();
      }}>
      {/* Tasks level: the task's open button on its own row, so its title has the tile's width.
          KAI-231 minimal: the name, the agent count, and one state with its age; the actions sit on the icon below. */}
      <header className={`sv-tile-head${minimal ? " minimal" : props.level === "tasks" ? " two-rows" : ""}${props.canDrag ? " draggable" : ""}`} {...head}
        title={headTitle(props.level, props.canDrag, props.zoomed)}>
        {minimal ? (
          <>
            <span className="sv-min-name">{tile.key === task.task_id ? task.title : props.level === "tasks" ? `${task.title} › ${name}` : name}</span>
            {tile.agentCount !== null ? <span className="sv-count">{plural(tile.agentCount, "agent", "agents")}</span> : null}
            <MenuButton {...statusMenu} className={`sv-state tone-${glance.tone}`} title={`${runsOnText(device)}\nClick for this agent's actions`}
              label={control?.note ?? joinDisplayParts([glance.word, ...(glance.since === null ? [] : [formatAge(now - glance.since)])])} />
          </>
        ) : (
          <>
        {props.level === "tasks" ? (
          <button type="button" className="sv-tile-open" title="Show this task's agents side by side" onClick={() => props.onOpenTask(task.task_id)}>
            <span className="sv-tile-task">{task.title}</span>
            <span className="sv-count">{plural(tile.agentCount ?? 0, "agent", "agents")}</span>
            <IconChevronRight />
          </button>
        ) : null}
        <div className="sv-tile-meta">
          {props.canDrag ? <span className="sv-grip" aria-hidden="true">⠿</span> : null}
          {/* The queue row's glyph and CLI label (KAI-104): a Claude run through the generic provider shows Claude's mark. */}
          <span className="sv-tile-agent" title={joinDisplayParts([name, agentLabel(agent)])}>
            {/* KAI-231: the glyph is the Pause or Play button, which shows its action on hover, focus, or while it runs. */}
            {control === null ? <ProviderGlyph provider={agentGlyphKey(agent)} /> : (
              <button type="button" className={`sv-run sv-run-icon${control.busy ? " busy" : ""}`} disabled={control.busy || control.blocked !== null} aria-busy={control.busy} title={control.title}
                aria-label={control.busy ? `${control.label} ${name}` : `${RUN_WORD[control.action]} agent ${name}`}
                onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); toggleRun(); }}>
                <span className="sv-run-glyph"><ProviderGlyph provider={agentGlyphKey(agent)} /></span>
                <span className="sv-run-action"><RunIcon action={control.action} /></span>
              </button>
            )}
            <span className="sv-tile-name">{name}</span>
          </span>
          {props.orchestrator !== null ? <span className="sv-orchestrator" title={`The Orchestrator is looking at this ${props.level === "tasks" ? "task" : "agent"}`}>Orchestrator</span> : null}
          <DeviceTag device={device} now={now} className="sv-device" />
          <MenuButton {...statusMenu} className={`sv-status tone-${statusTone(status, tile.records)}`} title={`${fullStatus}\nClick for this agent's actions`} label={statusText} />
          <ResolveButton control={control} onRun={toggleRun} plans={plans} roleItems={roleItems} name={name} othersLive={otherLiveAgents(task, agent as QueueAgent)} busy={props.resolving} onRequest={request} />
        </div>
          </>
        )}
        {runError !== null ? <div className="sv-run-error" role="alert">{runError}</div> : null}
        {pending !== null ? (
          <div className="sv-confirm" role="alertdialog" aria-label={pending.label} onPointerDown={(e) => e.stopPropagation()}>
            <span className="sv-confirm-text">{pending.confirm}</span>
            <button type="button" className={pending.danger ? "danger" : "primary"} onClick={() => { setPending(null); props.onResolve(tile, pending); }}>{pending.label}</button>
            <button type="button" onClick={() => setPending(null)}>Keep</button>
          </div>
        ) : null}
      </header>
      <div className="sv-tile-body">
        {agent.runtime !== null ? (
          <AgentTerminal provider={agent.provider} busy={statusTone(status, tile.records) === "working"} compact
            bridge={props.bridge} viewKey={agent.runtime} handleRef={handleRef} visible={props.visible} over={<AgentNoticeLines agent={notices} />}
            onOpenFileLink={fileLinks.onOpenFileLink} fileLinkNotice={fileLinks.fileLinkNotice} />
        ) : (
          <div className="pane-empty">
            <span>{status !== null ? statusText : "No runtime"}</span>
            {control !== null && control.action !== "pause" ? <button type="button" className="sv-play" disabled={control.busy || control.blocked !== null} onClick={toggleRun}><RunIcon action={control.action} /> {control.busy ? control.label : RUN_WORD[control.action]}</button> : null}
            {control?.blocked != null ? <span className="sv-play-why">{control.blocked}</span> : null}
          </div>
        )}
      </div>
      {minimal || orchestrates ? (
        // Its own strip, so an icon never covers the terminal's last line. A Maximal pane has one only for the orchestrator's.
        <footer className="sv-tile-foot">
          {minimal ? <MenuButton className={`sv-run sv-run-icon${control?.busy === true ? " busy" : ""}`} disabled={props.resolving !== null}
            ariaLabel={control === null ? `Actions for ${name}` : `${RUN_WORD[control.action]} agent ${name}`}
            title={joinDisplayParts([name, agentLabel(agent), ...(control === null ? ["click for its actions"] : [control.title, "right-click for Done and more"])])}
            {...(control === null ? {} : { onPrimary: toggleRun })}
            items={menuItems}
            label={control === null ? <ProviderGlyph provider={agentGlyphKey(agent)} /> : (
              <>
                <span className="sv-run-glyph"><ProviderGlyph provider={agentGlyphKey(agent)} /></span>
                <span className="sv-run-action"><RunIcon action={control.action} /></span>
              </>
            )} /> : null}
          {minimal && props.resolving !== null ? <span className="sv-count">{props.resolving}</span> : null}
          {minimal ? <DeviceTag device={device} now={now} className="sv-device sv-foot-device" /> : null}
          <RoleBadge bridge={props.bridge} model={props.model} agent={agent as QueueAgent} label />
        </footer>
      ) : null}
    </section>
  );
}

type DragState = { key: string; pointerId: number; startX: number; startY: number; x: number; y: number; active: boolean; drop: DropTarget | null };

const sameDrop = (a: DropTarget | null, b: DropTarget | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/** KAI-127: what a page tab's dot means, in its color's words. */
function dotTitle(tone: StatusTone | null): string {
  switch (tone) {
    case "error": return "An agent on this page has an error";
    case "review": return "An agent on this page is ready for review";
    default: return "An agent on this page needs you";
  }
}

/** Search stays in the tab row, including when the current level fits on one page. */
export function AgentSearch(props: { query: string; onQuery: (query: string) => void }) {
  const [open, setOpen] = useState(props.query !== "");
  const input = useRef<HTMLInputElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const inputId = useId();
  const expanded = open || props.query !== "";
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  const close = () => {
    props.onQuery("");
    setOpen(false);
    button.current?.focus();
  };
  return (
    <div className="sv-search" onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
      <button ref={button} type="button" className="sv-search-toggle" aria-label="Search agents" title="Search agents by keywords, activity, or work state"
        aria-expanded={expanded} aria-controls={expanded ? inputId : undefined} onClick={() => expanded ? close() : setOpen(true)}><IconSearch /></button>
      {expanded ? (
        <>
          <input ref={input} id={inputId} type="search" aria-label="Search agents by keywords or work state" placeholder="Search agents, activity, status…"
            title="Match names, descriptions, task keywords, and states such as blocked, needs help, or ready for review"
            autoComplete="off" spellCheck={false} value={props.query} onChange={(event) => props.onQuery(event.target.value)} />
          <button type="button" className="sv-search-clear" aria-label={props.query === "" ? "Close agent search" : "Clear agent search"}
            title={props.query === "" ? "Close search (Escape)" : "Clear search"} onClick={() => {
              if (props.query === "") close();
              else { props.onQuery(""); input.current?.focus(); }
            }}>×</button>
        </>
      ) : null}
    </div>
  );
}

export function SupervisePanel(props: { visible?: boolean }) {
  const bridge = useBridge();
  const { model, controller, onTerminalHandle } = useWorkbenchServices();
  const list = useList(model);
  const wb = useNav(controller);
  const layouts = controller.superviseLayouts;
  useSyncExternalStore(
    useCallback((notify: () => void) => layouts.subscribe(notify), [layouts]),
    () => layouts.current, () => layouts.current,
  );
  const now = useNow();
  const looking = useOrchestratorLooking();
  // KAI-124: the View menu's panes-per-page limit; changing it re-pages, and settleNav clamps the page.
  const { panesPerPage } = useViewPrefs();
  const searching = wb.superviseSearch.query.trim() !== "";
  const screen = zoomScreen(superviseScreen(wb.supervise, list.tasks, panesPerPage, wb.superviseSearch, list.stale), wb.superviseZoom, searching);
  const onOpenTask = useCallback((taskId: string) => controller.superviseOpenTask(taskId), [controller]);
  const onZoom = useCallback((agentId: string) => controller.superviseZoom(agentId), [controller]);
  const onUnzoom = useCallback(() => controller.superviseUnzoom(), [controller]);
  // KAI-175: a zoomed agent that left (resolved, archived) gives the grid back for good,
  // so the zoom cannot come back on its own if the agent reappears.
  const zoomLeft = list.phase === "ready" && !searching && wb.superviseZoom !== null && !screen.zoomed;
  useEffect(() => {
    if (zoomLeft) controller.superviseUnzoom();
  }, [controller, zoomLeft]);
  const onFocusAgent = useCallback((agentId: string) => controller.superviseFocusAgent(agentId), [controller]);
  const levelNoun = searching || screen.level === "agents" ? "Agents" : "Tasks";
  // Keep the state matching the screen once the list is loaded, so a later
  // list change cannot move the view by itself (settleNav).
  const settled = list.phase === "ready" ? settleNav(wb.supervise, searching ? superviseScreen(wb.supervise, list.tasks, panesPerPage) : screen) : null;
  useEffect(() => {
    if (settled !== null) controller.superviseSettle(wb.supervise, settled);
  }, [controller, wb.supervise, settled]);
  useEffect(() => {
    if (list.phase === "ready" && searching) controller.superviseSearchSettle(wb.superviseSearch, screen.page);
  }, [controller, list.phase, searching, wb.superviseSearch, screen.page]);
  // The rail highlights an agent only while one of these tiles shows it.
  const shownKey = screen.tiles.map((tile) => tile.agent.agent_id).join(" ");
  useEffect(() => {
    controller.superviseShown(shownKey === "" ? [] : shownKey.split(" "));
  }, [controller, shownKey]);
  useEffect(() => () => controller.superviseShown([]), [controller]);

  // KAI-125 layout: this page's saved arrangement, aligned with the panes on it now.
  const key = `${searching ? "search:" : ""}${pageKey(screen.task?.task_id ?? null, screen.page)}`;
  const ids = screen.tiles.map((tile) => tile.key);
  const stored = layouts.get(key);
  const layout = reconcile(stored, ids);
  const rects = leafRects(layoutTree(layout));
  const titleOf = (id: string): string => {
    const tile = screen.tiles.find((t) => t.key === id);
    return tile === undefined ? "this pane" : screen.level === "tasks" ? tile.task.title : agentTitle(tile.agent);
  };

  // Drag: refs hold the live pointer so a move does not re-render the terminals;
  // state changes only when the drop target does.
  const stage = useRef<HTMLDivElement | null>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const [drag, setDrag] = useState<{ key: string; drop: DropTarget | null } | null>(null);
  const latest = useRef({ layout, ids, key, stored });
  // The handlers read the page as last drawn; the write lands after render, before any pointer event.
  useLayoutEffect(() => { latest.current = { layout, ids, key, stored }; });
  // The ghost sits in the stage (absolute), so a transformed ancestor cannot misplace it.
  const moveGhost = () => {
    const d = dragRef.current;
    const box = stage.current?.getBoundingClientRect();
    if (d !== null && ghost.current !== null && box !== undefined) ghost.current.style.transform = `translate(${d.x - box.left + 14}px, ${d.y - box.top + 14}px)`;
  };
  useLayoutEffect(moveGhost, [drag]);
  const endDrag = useCallback(() => {
    dragRef.current = null;
    setDrag(null);
  }, []);
  // Made once: the handlers read refs only, so every tile gets the same functions.
  const [handlers] = useState<DragHandlers>(() => ({
    down: (paneKey, event) => {
      if (event.button !== 0 || latest.current.ids.length < 2) return;
      if ((event.target as Element).closest("button, input, textarea, select, a, [role='menu'], [role='alertdialog']") !== null) return;
      dragRef.current = { key: paneKey, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false, drop: null };
      try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* capture is a convenience */ }
    },
    move: (event) => {
      const d = dragRef.current;
      if (d === null || d.pointerId !== event.pointerId) return;
      d.x = event.clientX;
      d.y = event.clientY;
      if (!d.active) {
        if (Math.hypot(d.x - d.startX, d.y - d.startY) < DRAG_THRESHOLD_PX) return;
        d.active = true;
        setDrag({ key: d.key, drop: null });
      }
      moveGhost();
      const box = stage.current?.getBoundingClientRect();
      if (box === undefined) return;
      const target = dropTarget(layoutTree(latest.current.layout), d.key, d.x - box.left, d.y - box.top, box.width, box.height);
      // Null only for a degenerate grid; the last target then stays, so the preview does not flicker.
      if (target !== null && !sameDrop(target, d.drop)) {
        d.drop = target;
        setDrag({ key: d.key, drop: target });
      }
    },
    up: (event) => {
      const d = dragRef.current;
      if (d === null || d.pointerId !== event.pointerId) return;
      try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
      if (d.active && d.drop !== null && d.drop.kind !== "stay") {
        const { stored: saved, ids: panes, key: page } = latest.current;
        layouts.set(page, applyDrop(saved, panes, d.key, d.drop));
      }
      dragRef.current = null;
      setDrag(null);
    },
    cancel: () => {
      dragRef.current = null;
      setDrag(null);
    },
  }));
  // Escape cancels a drag; leaving the page (navigation, tab) does too.
  useEffect(() => {
    if (drag === null) return;
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); endDrag(); } };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [drag, endDrag]);
  useEffect(() => { if (dragRef.current !== null) endDrag(); }, [key, endDrag]);
  const preview: PaneLayout | null = drag === null ? null : drag.drop === null ? layout : applyDrop(stored, ids, drag.key, drag.drop);
  const previewRects = preview === null ? null : leafRects(layoutTree(preview));

  // Resolve: progress per agent while it runs; a failure toasts over the grid, since a resolved pane leaves.
  const [resolving, setResolving] = useState<Record<string, string>>({});
  const [failures, setFailures] = useState<{ id: number; text: string }[]>([]);
  const failureSeq = useRef(0);
  const onResolve = useCallback((tile: SuperviseTile, plan: ResolvePlan) => {
    const agent = tile.agent as QueueAgent;
    const agentId = agent.agent_id;
    const name = agentTitle(agent);
    setResolving((current) => ({ ...current, [agentId]: plan.progress }));
    void runResolve(plan, tile.task, agent, resolveSteps(bridge, model)).then((result) => {
      setResolving((current) => {
        const rest = { ...current };
        delete rest[agentId];
        return rest;
      });
      if (!result.ok) {
        failureSeq.current += 1;
        const id = failureSeq.current;
        setFailures((current) => [...current.slice(-2), { id, text: resolveFailure(result, name) }]);
      }
    });
  }, [bridge, model]);

  const preset = layout.preset;

  return (
    <div className="sv">
      <div className="sv-tab-row">
        <AgentSearch query={wb.superviseSearch.query} onQuery={(query) => controller.superviseQuery(query)} />
        {screen.tabs.length > 1 ? (
          <div className="sv-tabs" role="tablist" aria-label={`${levelNoun} pages`}>
            {screen.tabs.map((tab) => (
              <button key={tab.index} type="button" role="tab" aria-selected={tab.index === screen.page} onClick={() => controller.supervisePage(tab.index)}>
                {tab.label}
                {tab.attention ? <span className={`sv-dot tone-${tab.attentionTone ?? "needs-you"}`} title={dotTitle(tab.attentionTone)} /> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      {screen.tiles.length === 0 ? (
        <div className="sv-empty">
          {list.phase === "loading" || list.phase === "idle" ? <p>Loading tasks…</p> : (
            <>
              <p>{searching ? "No agents match your search." : "No task has agents yet."}</p>
              <p className="muted">{searching ? "Try another keyword or work state, or clear search to show all agents." : "Start an agent from a task in the queue; its terminal appears here beside the others."}</p>
            </>
          )}
        </div>
      ) : (
        <div className={`sv-grid${drag !== null ? " dragging" : ""}`} data-layout={preset}>
          <div className="sv-stage" ref={stage}>
            {screen.tiles.map((tile) => (
              // Keyed by agent and never re-parented: a moved pane and the lead's
              // terminal opening its task keep their view (no reattach, no lease churn).
              <Tile key={tile.agent.agent_id} bridge={bridge} model={model} tile={tile} level={screen.level} focused={wb.focusAgentId === tile.agent.agent_id}
                orchestrator={looking !== null && lookedAt(tile, screen.level, looking) ? looking.color : null}
                stale={list.stale} now={now} place={screen.zoomed ? FULL : rects.get(tile.key) ?? FULL} canDrag={ids.length > 1} dragging={drag?.key === tile.key} drag={handlers}
                resolving={resolving[tile.agent.agent_id] ?? null} onResolve={onResolve}
                onOpenTask={onOpenTask} zoomed={screen.zoomed} onZoom={onZoom} onUnzoom={onUnzoom} onFocusAgent={onFocusAgent} onTerminalHandle={onTerminalHandle} visible={props.visible !== false} />
            ))}
            {previewRects !== null && drag !== null ? (
              <div className="sv-preview" aria-hidden="true">
                {ids.map((id) => (
                  <div key={id} className={`sv-preview-box${id === drag.key ? " landing" : ""}`} style={placeStyle(previewRects.get(id) ?? FULL)}>
                    <span className="sv-preview-label">{titleOf(id)}</span>
                  </div>
                ))}
              </div>
            ) : null}
            {drag !== null ? (
              <>
                {/* Near the top the pointer and its ghost would cover the caption, so it moves to the bottom. */}
                <div className={`sv-drop-caption${(drag.drop?.kind === "side" && drag.drop.side === "top") || (drag.drop?.kind === "corner" && drag.drop.corner.startsWith("top")) ? " at-bottom" : ""}`} role="status">
                  {dropCaption(drag.drop, titleOf)}
                </div>
                <div className="sv-ghost" ref={ghost} aria-hidden="true">{titleOf(drag.key)}</div>
              </>
            ) : null}
            {/* A resolved pane leaves, so its failure shows over the grid until dismissed (no extra bar, KAI-123). */}
            {failures.length > 0 ? (
              <div className="sv-failures" role="status">
                {failures.map((failure) => (
                  <div key={failure.id} className="sv-failure">
                    <span>{failure.text}</span>
                    <button type="button" className="fq-link" onClick={() => setFailures((current) => current.filter((f) => f.id !== failure.id))}>Dismiss</button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
