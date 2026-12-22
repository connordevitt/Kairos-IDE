// KAI-130: pure view logic for the task map views (dependency tree, Kanban
// board, grid list, and the KAI-307 board by device) that open over the workbench from the queue rail. No
// React and no I/O beyond small remembered preferences (guarded
// localStorage), so node tests cover it directly.
import { remoteHost } from "@kairos/domain/host";
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import { clockText, hostTagOf } from "../peer-host.js";
import type { LaunchDevice } from "../queue/LaunchDevices.js";
import { CLOSED_STATUSES, OPEN_STATUSES, isArchived, isOpenStatus, matchesSearch, sortTasks, statusLabel } from "../queue/queue-view.js";
import type { GraphEdge, Orientation } from "./tree-layout.js";

export type TaskMapView = "tree" | "board" | "grid" | "devices";
export const TASK_MAP_VIEWS: readonly TaskMapView[] = ["tree", "board", "grid", "devices"];
/** KAI-325: unified Process view tabs (Tree, Board, Grid, Schedule, Devices, Dev plan). */
export type ProcessViewTab = TaskMapView | "schedule" | "devplan";
export const PROCESS_VIEWS: readonly ProcessViewTab[] = ["tree", "board", "grid", "schedule", "devices", "devplan"];
/** @deprecated Rail map row removed in KAI-325; views live under Process. */
export const RAIL_MAP_VIEWS: readonly TaskMapView[] = ["tree", "board", "grid"];
/** Short tab labels. */
export const TASK_MAP_LABELS: Record<TaskMapView, string> = { tree: "Tree", board: "Board", grid: "Grid", devices: "Devices" };
export const TASK_MAP_TITLES: Record<TaskMapView, string> = { tree: "Dependency tree", board: "Kanban board", grid: "Grid list", devices: "Tasks by device" };
export const TASK_MAP_HINTS: Record<TaskMapView, string> = {
  tree: "Dependency tree: tasks laid out by what they wait on",
  board: "Kanban board: tasks in status columns; drag a card to change its status",
  grid: "Grid list: every task as a card, grouped by status",
  devices: "Tasks by device: one column for each Mac and cluster node, with the tasks whose agents work there",
};
export const PROCESS_VIEW_LABELS: Record<ProcessViewTab, string> = {
  ...TASK_MAP_LABELS,
  schedule: "Schedule",
  devplan: "Dev plan",
};
export const PROCESS_VIEW_TITLES: Record<ProcessViewTab, string> = {
  ...TASK_MAP_TITLES,
  schedule: "Schedule",
  devplan: "Dev plan",
};
export const PROCESS_VIEW_HINTS: Record<ProcessViewTab, string> = {
  ...TASK_MAP_HINTS,
  schedule: "Schedule: timeline of scheduled launches, resumes, reports, and heavy builds",
  devplan: "Dev plan: development phases, steps, modules, steward, and agent contracts",
};

/** Which tasks a view shows: open ones, or open and closed (closed ones dimmed). */
export type MapScope = "open" | "all";

// ----------------------------------------------------------------------- remembered choices

export type TaskMapPrefs = { scope: MapScope; orientation: Orientation };
const PREFS_KEY = "kairos.taskmap.prefs";
export const DEFAULT_PREFS: TaskMapPrefs = { scope: "all", orientation: "lr" };

/** This device's last choices (a convenience: a lost value falls back to the defaults). */
export function readPrefs(): TaskMapPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    const value = raw == null ? {} : JSON.parse(raw) as Record<string, unknown>;
    return {
      scope: value["scope"] === "open" ? "open" : "all",
      orientation: value["orientation"] === "tb" ? "tb" : "lr",
    };
  } catch { return DEFAULT_PREFS; }
}
export function savePrefs(prefs: TaskMapPrefs): void {
  try { globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch { /* a per-device convenience */ }
}

// ----------------------------------------------------------------------- shared

/** "KAI-7" before "KAI-12": the key's prefix, then its number; tasks without a key last, by id. */
export function byKey(a: QueueTask, b: QueueTask): number {
  const parse = (t: QueueTask) => {
    const m = /^(.*?)(\d+)$/.exec(t.key ?? "");
    return m === null ? { prefix: t.key ?? "￿", n: Number.MAX_SAFE_INTEGER } : { prefix: m[1]!, n: Number(m[2]) };
  };
  const pa = parse(a), pb = parse(b);
  return pa.prefix < pb.prefix ? -1 : pa.prefix > pb.prefix ? 1 : pa.n - pb.n || (a.task_id < b.task_id ? -1 : a.task_id > b.task_id ? 1 : 0);
}

/** Every unarchived task the view can show: open ones, then (once loaded) closed ones; one entry per id. */
export function mapTasks(open: readonly QueueTask[], closed: readonly QueueTask[] | null, scope: MapScope): QueueTask[] {
  const seen = new Set<string>();
  const out: QueueTask[] = [];
  for (const task of [...open, ...(scope === "all" ? closed ?? [] : [])]) {
    if (seen.has(task.task_id) || isArchived(task)) continue;
    if (scope === "open" && !isOpenStatus(task.status)) continue;
    seen.add(task.task_id);
    out.push(task);
  }
  return out;
}

const upperKey = (task: QueueTask): string | null => (typeof task.key === "string" && task.key !== "" ? task.key.toUpperCase() : null);

/**
 * What blocks each task: the prerequisites (by task id) it waits on that are
 * still open. Dependencies are keyed by task key (development process).
 */
export function openPrerequisites(all: readonly QueueTask[], dependencies: Readonly<Record<string, readonly string[]>> | null): Map<string, QueueTask[]> {
  const byKeyMap = new Map<string, QueueTask>();
  for (const t of all) { const k = upperKey(t); if (k !== null) byKeyMap.set(k, t); }
  const out = new Map<string, QueueTask[]>();
  if (dependencies === null) return out;
  for (const task of all) {
    const key = upperKey(task);
    if (key === null) continue;
    const open = (dependencies[key] ?? []).map((k) => byKeyMap.get(k.toUpperCase())).filter((t): t is QueueTask => t !== undefined && isOpenStatus(t.status) && !isArchived(t));
    if (open.length > 0) out.set(task.task_id, open);
  }
  return out;
}

// ----------------------------------------------------------------------- dependency tree

export type TreeGraph = {
  /** Shown tasks in key order (the layout's tie-break order). */
  tasks: QueueTask[];
  /** Prerequisite → dependent, by task id, between shown tasks. */
  edges: GraphEdge[];
  /** Prerequisites (by key) that are not shown: closed (in Open scope), archived, or not loaded. */
  hidden: Map<string, string[]>;
};

/**
 * The tree's graph. In "all" scope a closed task joins only when it has an
 * edge; closed tasks without dependencies would bury the open ones. Search
 * highlights in the view rather than filtering, so the graph stays whole.
 */
export function treeGraph(open: readonly QueueTask[], closed: readonly QueueTask[] | null, dependencies: Readonly<Record<string, readonly string[]>> | null, scope: MapScope): TreeGraph {
  const candidates = mapTasks(open, closed, scope);
  const byKeyMap = new Map<string, QueueTask>();
  for (const t of candidates) { const k = upperKey(t); if (k !== null) byKeyMap.set(k, t); }
  const edges: GraphEdge[] = [];
  const hidden = new Map<string, string[]>();
  const linked = new Set<string>();
  for (const [dependentKey, prereqs] of Object.entries(dependencies ?? {})) {
    const dependent = byKeyMap.get(dependentKey.toUpperCase());
    for (const prereqKey of prereqs) {
      const prereq = byKeyMap.get(prereqKey.toUpperCase());
      if (dependent !== undefined && prereq !== undefined && prereq.task_id !== dependent.task_id) {
        edges.push({ from: prereq.task_id, to: dependent.task_id });
        linked.add(prereq.task_id); linked.add(dependent.task_id);
      } else if (dependent !== undefined && prereq === undefined) {
        if (!hidden.has(dependent.task_id)) hidden.set(dependent.task_id, []);
        hidden.get(dependent.task_id)!.push(prereqKey.toUpperCase());
      }
    }
  }
  const shown = candidates.filter((t) => isOpenStatus(t.status) || linked.has(t.task_id));
  const ids = new Set(shown.map((t) => t.task_id));
  return {
    tasks: shown.sort(byKey),
    edges: edges.filter((e) => ids.has(e.from) && ids.has(e.to)),
    hidden,
  };
}

/** Every task upstream (what it waits on) and downstream (what waits on it) of one task, through the given edges. */
export function lineage(taskId: string, edges: readonly GraphEdge[]): { up: Set<string>; down: Set<string> } {
  const walk = (start: string, next: (id: string) => string[]) => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) for (const n of next(stack.pop()!)) if (!seen.has(n) && n !== taskId) { seen.add(n); stack.push(n); }
    return seen;
  };
  const preds = new Map<string, string[]>(), succs = new Map<string, string[]>();
  for (const e of edges) {
    if (!preds.has(e.to)) preds.set(e.to, []);
    if (!succs.has(e.from)) succs.set(e.from, []);
    preds.get(e.to)!.push(e.from); succs.get(e.from)!.push(e.to);
  }
  return { up: walk(taskId, (id) => preds.get(id) ?? []), down: walk(taskId, (id) => succs.get(id) ?? []) };
}

// ----------------------------------------------------------------------- Kanban board

export type BoardStatus = (typeof OPEN_STATUSES)[number] | (typeof CLOSED_STATUSES)[number];
export const BOARD_STATUSES: readonly BoardStatus[] = [...OPEN_STATUSES, ...CLOSED_STATUSES];
export type BoardColumn = { status: BoardStatus; title: string; tasks: QueueTask[]; closed: boolean };

/**
 * Status columns. Open columns keep the queue order (pinned first), so the
 * board reads like the Focus list; closed columns show the latest change first.
 */
export function boardColumns(open: readonly QueueTask[], closed: readonly QueueTask[] | null, query: string): BoardColumn[] {
  const tasks = mapTasks(open, closed, "all").filter((t) => matchesSearch(t, query));
  return BOARD_STATUSES.map((status) => {
    const isClosed = !isOpenStatus(status);
    const inColumn = tasks.filter((t) => t.status === status);
    return { status, title: statusLabel(status), tasks: sortTasks(inColumn, isClosed ? "updated" : "queue"), closed: isClosed };
  });
}

export type BoardMove =
  | { kind: "none" }
  | { kind: "update"; status: BoardStatus; label: string }
  /** Cancelling asks first, as the card's Cancel task does. */
  | { kind: "confirm-cancel"; label: string }
  | { kind: "refused"; reason: string };

/**
 * What dropping a card on a column does, by kairosd's task rules
 * (domain/states.ts taskTransition): an open task moves anywhere; a closed
 * task only reopens (to an open status); closed to the other closed status is
 * refused.
 */
export function boardMove(task: QueueTask, to: BoardStatus): BoardMove {
  if (task.status === to) return { kind: "none" };
  const fromOpen = isOpenStatus(task.status);
  if (!fromOpen && !isOpenStatus(to)) return { kind: "refused", reason: `${statusLabel(task.status)} tasks only reopen; drag it to Backlog, In progress, or QA first.` };
  if (to === "cancelled") return { kind: "confirm-cancel", label: "Cancelling…" };
  const label = !fromOpen ? "Reopening…" : to === "resolved" ? "Completing…" : "Moving…";
  return { kind: "update", status: to, label };
}

// ----------------------------------------------------------------------- grid list

export type GridGroup = { status: BoardStatus; title: string; tasks: QueueTask[] };

/** Grid sections in working order: In progress, QA, Backlog, then (All scope) Resolved and Cancelled. */
export function gridGroups(open: readonly QueueTask[], closed: readonly QueueTask[] | null, scope: MapScope, query: string): GridGroup[] {
  return statusGroups(mapTasks(open, closed, scope).filter((t) => matchesSearch(t, query)));
}

const WORKING_ORDER: readonly BoardStatus[] = ["in-progress", "qa", "backlog", "resolved", "cancelled"];
function statusGroups(tasks: readonly QueueTask[]): GridGroup[] {
  return WORKING_ORDER
    .map((status) => ({ status, title: statusLabel(status), tasks: sortTasks(tasks.filter((t) => t.status === status), isOpenStatus(status) ? "queue" : "updated") }))
    .filter((g) => g.tasks.length > 0);
}

// ----------------------------------------------------------------------- board by device (KAI-307)

export type DeviceKind = "this-mac" | "mac" | "node" | "none";
export type DeviceColumn = {
  id: string;
  kind: DeviceKind;
  title: string;
  /** What the device is, or why it is offline. */
  note: string;
  offline: boolean;
  /** The column's tasks in working order. A task is in the column of every device its agents work on. */
  groups: GridGroup[];
  count: number;
  /** The agents that put each task here, by task id. */
  agents: ReadonlyMap<string, readonly QueueAgent[]>;
  /** The other devices each task's agents work on, by task id. */
  alsoOn: ReadonlyMap<string, readonly string[]>;
};

const THIS_MAC_ID = "this-mac";
const NO_DEVICE_ID = "none";

/**
 * The device an agent's work is on: its owner Mac, the cluster node it was launched for, or this Mac.
 * A node's agent runs on this Mac and sends its heavy work there (KAI-191); the user chose the node, so
 * it counts as the node's.
 */
export function agentDeviceId(agent: QueueAgent): string {
  const host = hostTagOf(agent);
  if (host !== null) return `mac:${host.host_id}`;
  return typeof agent.node === "string" && agent.node !== "" ? `node:${agent.node}` : THIS_MAC_ID;
}

/** A task's agents by device: the open ones, or every one once the user finished them all. */
export function agentsByDevice(task: QueueTask): Map<string, QueueAgent[]> {
  const all: readonly QueueAgent[] = task.agents ?? [];
  const open = all.filter((a) => (a.resolution ?? null) === null);
  const out = new Map<string, QueueAgent[]>();
  for (const agent of open.length > 0 ? open : all) {
    const id = agentDeviceId(agent);
    out.set(id, [...(out.get(id) ?? []), agent]);
  }
  return out;
}

/**
 * One column per device: this Mac, other Macs, cluster nodes, then tasks with no agent. `known` is
 * launch.devices' answer; it adds the devices no task uses now. A Mac outside the peer set, or a node
 * Kairos cannot launch for, gets a column only when a task is there.
 */
export function deviceColumns(tasks: readonly QueueTask[], known: readonly LaunchDevice[], thisMac: string, query: string, now: number): DeviceColumn[] {
  type Device = Pick<DeviceColumn, "id" | "kind" | "title" | "note" | "offline">;
  const devices = new Map<string, Device>();
  const here = `This ${remoteHost()}`;
  const add = (device: Device) => { devices.set(device.id, device); };
  add({ id: THIS_MAC_ID, kind: "this-mac", title: thisMac, note: thisMac === here ? "" : here, offline: false });
  const addNode = (node: string) => add({ id: `node:${node}`, kind: "node", title: node, note: "Cluster node", offline: false });
  const addMac = (hostId: string, title: string, online: boolean, lastSeen: string | null) =>
    add({ id: `mac:${hostId}`, kind: "mac", title, note: online ? `Another ${remoteHost()}` : `Offline, last seen ${clockText(lastSeen, now) ?? "never"}`, offline: !online });
  for (const device of known) {
    const hostId = device.hostId ?? null;
    if (!device.self && hostId !== null) {
      addMac(hostId, device.name, device.online, device.lastSeen);
    }
    for (const node of device.nodes ?? []) if (node.launchable) addNode(node.node);
  }

  const placed = tasks.map((task) => ({ task, on: agentsByDevice(task) }));
  for (const { on } of placed) {
    for (const [id, agents] of on) {
      // An agent's own tag is the live peer link, so it outranks launch.devices.
      const host = hostTagOf(agents[0]);
      if (host !== null) addMac(host.host_id, host.label, host.online, host.last_seen);
      else if (id !== THIS_MAC_ID && !devices.has(id)) addNode(id.slice("node:".length));
    }
  }
  if (placed.some(({ on }) => on.size === 0)) add({ id: NO_DEVICE_ID, kind: "none", title: "No agent", note: "Not on any device", offline: false });

  const rank: Record<DeviceKind, number> = { "this-mac": 0, mac: 1, node: 2, none: 3 };
  const shown = placed.filter(({ task }) => matchesSearch(task, query));
  return [...devices.values()]
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.title.localeCompare(b.title) || (a.id < b.id ? -1 : 1))
    .map((device) => {
      const held = shown.filter(({ on }) => (device.kind === "none" ? on.size === 0 : on.has(device.id)));
      const elsewhere = (on: ReadonlyMap<string, unknown>) => [...on.keys()].filter((id) => id !== device.id).map((id) => devices.get(id)!.title);
      return {
        ...device,
        groups: statusGroups(held.map(({ task }) => task)),
        count: held.length,
        agents: new Map(held.map(({ task, on }) => [task.task_id, on.get(device.id) ?? []])),
        alsoOn: new Map(held.filter(({ on }) => on.size > 1).map(({ task, on }) => [task.task_id, elsewhere(on)])),
      };
    });
}

/** "3h ago"-style age of an RFC 3339 time against the local clock; "" when unknown. */
export function ageText(iso: string | undefined | null, now: number): string {
  if (iso == null || iso === "") return "";
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return "";
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
