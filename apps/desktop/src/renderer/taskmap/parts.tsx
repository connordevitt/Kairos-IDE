// KAI-130: small pieces the task map views share: the view icons (the rail's
// switcher uses them too) and the task card the board and the grid draw.
import { attentionCounts } from "@kairos/domain/format-status";
import type { DragEvent, MouseEvent, ReactNode } from "react";
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import { statusLabel, taskHandle, taskPriority } from "../queue/queue-view.js";
import { ageText, type DeviceKind, type TaskMapView } from "./model.js";

function Icon(props: { children: ReactNode; size?: number }) {
  const size = props.size ?? 14;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {props.children}
    </svg>
  );
}

export const IconTree = () => <Icon><rect x="1.5" y="6" width="4" height="4" rx="1" /><rect x="10.5" y="2" width="4" height="4" rx="1" /><rect x="10.5" y="10" width="4" height="4" rx="1" /><path d="M5.5 8C8 8 8 4 10.5 4M5.5 8C8 8 8 12 10.5 12" /></Icon>;
export const IconBoard = () => <Icon><rect x="1.5" y="2.5" width="3.5" height="11" rx="1" /><rect x="6.25" y="2.5" width="3.5" height="7" rx="1" /><rect x="11" y="2.5" width="3.5" height="9" rx="1" /></Icon>;
export const IconGrid = () => <Icon><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9" y="2" width="5" height="5" rx="1" /><rect x="2" y="9" width="5" height="5" rx="1" /><rect x="9" y="9" width="5" height="5" rx="1" /></Icon>;
export const IconDevices = () => <Icon><rect x="1.5" y="2.5" width="9" height="7" rx="1" /><path d="M4 12.5h4M6 9.5v3" /><rect x="10.5" y="6.5" width="4" height="7" rx="1" fill="var(--fq-surface)" /></Icon>;
export const IconDevPlan = () => <Icon><rect x="2.5" y="2" width="11" height="12" rx="1.5" /><path d="M5.2 5.5h5.6M5.2 8.2h5.6M5.2 10.9h3.4" /></Icon>;
export const IconLaptop = () => <Icon><rect x="3" y="3" width="10" height="7" rx="1" /><path d="M1.5 12.5h13" /></Icon>;
export const IconNode = () => <Icon><rect x="2" y="2.5" width="12" height="4.5" rx="1" /><rect x="2" y="9" width="12" height="4.5" rx="1" /><path d="M4.5 4.75h.01M4.5 11.25h.01" /></Icon>;
export const IconNoDevice = () => <Icon><circle cx="8" cy="8" r="5.5" strokeDasharray="2.2 2.2" /></Icon>;
export const VIEW_ICONS: Record<TaskMapView, () => ReactNode> = { tree: IconTree, board: IconBoard, grid: IconGrid, devices: IconDevices };
export const DEVICE_ICONS: Record<DeviceKind, () => ReactNode> = { "this-mac": IconLaptop, mac: IconLaptop, node: IconNode, none: IconNoDevice };
export const IconFlowRight = () => <Icon><path d="M2 8h11M10 5l3 3-3 3" /></Icon>;
export const IconFlowDown = () => <Icon><path d="M8 2v11M5 10l3 3 3-3" /></Icon>;
export const IconChevron = () => <Icon size={12}><path d="M6 3.5L10.5 8L6 12.5" /></Icon>;
export const IconFit = () => <Icon><path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" /></Icon>;

/** Open attention on any of these agents (a viewed finished turn does not count, KAI-127). */
export function needsAttention(agents: readonly QueueAgent[]): boolean {
  return agents.some((a) => (a.attention ?? []).some(attentionCounts));
}

/** The agents line: how many, and whether one needs the user. */
export function AgentsChip(props: { agents: readonly QueueAgent[] }) {
  const { agents } = props;
  if (agents.length === 0) return null;
  const attention = needsAttention(agents);
  return (
    <span className={`tm-agents${attention ? " attention" : ""}`} title={attention ? `${agents.length} agent${agents.length === 1 ? "" : "s"}; one needs you` : `${agents.length} agent${agents.length === 1 ? "" : "s"}`}>
      <span className="tm-agents-dot" aria-hidden="true" />{agents.length}
    </span>
  );
}

export function StatusDot(props: { status: string }) {
  return <span className={`tm-dot status-${props.status}`} aria-hidden="true" />;
}

/**
 * A task as a card (board and grid). Click selects it in the queue rail;
 * double-click (or Enter) opens its lead agent.
 */
export function MapCard(props: {
  task: QueueTask;
  variant: "board" | "grid";
  selected: boolean;
  blockedBy: readonly QueueTask[];
  now: number;
  draggable?: boolean;
  /** KAI-307: the agents this card stands for; every agent of the task unless the view shows one device's. */
  agents?: readonly QueueAgent[];
  /** KAI-307: the other devices the task's agents work on. */
  alsoOn?: readonly string[] | undefined;
  onSelect: (task: QueueTask) => void;
  onOpen: (task: QueueTask) => void;
  onDragStart?: (task: QueueTask, e: DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
}) {
  const { task } = props;
  const agents = props.agents ?? task.agents ?? [];
  const priority = taskPriority(task);
  const closed = task.status === "resolved" || task.status === "cancelled";
  const handle = taskHandle(task);
  const select = (e: MouseEvent) => { e.stopPropagation(); props.onSelect(task); };
  return (
    <div
      className={`tm-card ${props.variant}${closed ? " closed" : ""}${props.selected ? " selected" : ""}${needsAttention(agents) ? " needs-attention" : ""}`}
      data-task-id={task.task_id}
      role="button"
      tabIndex={0}
      aria-label={`${handle}: ${task.title}`}
      aria-pressed={props.selected}
      draggable={props.draggable === true}
      onDragStart={props.onDragStart !== undefined ? (e) => props.onDragStart!(task, e) : undefined}
      onDragEnd={props.onDragEnd}
      onClick={select}
      onDoubleClick={(e) => { e.stopPropagation(); props.onOpen(task); }}
      onKeyDown={(e) => { if (e.key === "Enter") props.onOpen(task); else if (e.key === " ") { e.preventDefault(); props.onSelect(task); } }}
      title={`${handle}: ${task.title}\nClick to show it in the queue; double-click to open its agent`}
    >
      <div className="tm-card-head">
        <StatusDot status={task.status} />
        <span className={`fq-key priority-${priority}`}>{handle}</span>
        {priority === "critical" || priority === "high" ? <span className={`tm-priority priority-${priority}`}>{priority}</span> : null}
        <span className="tm-spacer" />
        <AgentsChip agents={agents} />
      </div>
      <div className="tm-card-title">{task.title}</div>
      {props.variant === "grid" && typeof task.summary === "string" && task.summary.trim() !== "" ? <div className="tm-card-summary">{task.summary}</div> : null}
      {props.alsoOn !== undefined && props.alsoOn.length > 0 ? <div className="tm-card-also" title={`Agents of this task also work on ${props.alsoOn.join(", ")}`}>Also on {props.alsoOn.join(", ")}</div> : null}
      {props.blockedBy.length > 0 ? (
        <div className="tm-card-waits" title={`Waits on ${props.blockedBy.map((t) => `${taskHandle(t)} (${statusLabel(t.status)})`).join(", ")}`}>
          Waits on {props.blockedBy.slice(0, 3).map(taskHandle).join(", ")}{props.blockedBy.length > 3 ? ` +${props.blockedBy.length - 3}` : ""}
        </div>
      ) : null}
      {props.variant === "grid" && ageText(task.updated_at, props.now) !== "" ? (
        <div className="tm-card-foot"><span className="tm-age" title={task.updated_at ?? undefined}>Updated {ageText(task.updated_at, props.now)}</span></div>
      ) : null}
    </div>
  );
}
