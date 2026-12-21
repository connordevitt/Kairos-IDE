// KAI-307: the board by device. One column for this Mac, each other Mac, and each cluster node,
// holding the tasks whose agents work there, in sections by status; tasks with no agent come last.
// Cards do not drag: an agent cannot move to another device.
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import type { DeviceColumn } from "./model.js";
import { DEVICE_ICONS, MapCard, StatusDot } from "./parts.js";

export function DeviceBoard(props: {
  columns: DeviceColumn[];
  blocked: ReadonlyMap<string, readonly QueueTask[]>;
  selectedId: string | null;
  now: number;
  filtered: boolean;
  closedNote: string | null;
  onSelect: (task: QueueTask | null) => void;
  onOpen: (task: QueueTask, agents?: readonly QueueAgent[]) => void;
}) {
  return (
    <div className="tm-board tm-devices" onClick={() => props.onSelect(null)}>
      {props.columns.map((column) => {
        const Icon = DEVICE_ICONS[column.kind];
        return (
          <section key={column.id} className={`tm-column tm-device kind-${column.kind}${column.offline ? " offline" : ""}`}
            aria-label={`${column.title}: ${column.count} task${column.count === 1 ? "" : "s"}`}>
            <header className="tm-column-head">
              <Icon />
              <div className="tm-device-name">
                <span className="tm-column-title" title={column.title}>{column.title}</span>
                {column.note !== "" ? <span className="tm-device-note" title={column.note}>{column.note}</span> : null}
              </div>
              <span className="tm-count">{column.count}</span>
            </header>
            <div className="tm-column-body">
              {column.count === 0 ? <div className="tm-empty">{props.filtered ? "No matching tasks" : "No tasks"}</div> : null}
              {column.groups.map((group) => (
                <div key={group.status} className="tm-device-group" role="group" aria-label={`${group.title}: ${group.tasks.length}`}>
                  <h3><StatusDot status={group.status} />{group.title} <span className="tm-count">{group.tasks.length}</span></h3>
                  {group.tasks.map((task) => {
                    const agents = column.agents.get(task.task_id) ?? [];
                    return (
                      <MapCard key={task.task_id} task={task} variant="board" now={props.now} selected={task.task_id === props.selectedId}
                        agents={agents} alsoOn={column.alsoOn.get(task.task_id)}
                        blockedBy={props.blocked.get(task.task_id) ?? []} onSelect={props.onSelect} onOpen={(t) => props.onOpen(t, agents)} />
                    );
                  })}
                </div>
              ))}
              {props.closedNote !== null ? <div className="tm-empty">{props.closedNote}</div> : null}
            </div>
          </section>
        );
      })}
    </div>
  );
}
