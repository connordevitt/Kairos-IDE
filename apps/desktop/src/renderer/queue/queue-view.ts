// Pure view logic for the queue rail: search, sort, counts, and labels. No
// React and no I/O beyond the remembered sort (guarded localStorage), so node
// tests cover it directly.
import { agentRecords, isArchivedAgent, leadAgent } from "../supervise/model.js";
import type { AgentView } from "@kairos/ksp/ksp";
import { phaseOrdered, type DevelopmentProcess } from "@kairos/domain/development";
import { statusTone, type StatusTone } from "@kairos/domain/format-status";
import { isAppProject } from "@kairos/domain/project-rules";
import type { QueueTask, TaskPriority } from "../api/tasks.js";

export const PRIORITIES: readonly TaskPriority[] = ["critical", "high", "medium", "low"];
const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };
export const OPEN_STATUSES = ["backlog", "in-progress", "qa"] as const;
export const CLOSED_STATUSES = ["resolved", "cancelled"] as const;

// KAI-110 lane 4: "phase" is Focus Queue's Phase order, offered only while the shown project's process is enabled.
// KAI-185: "state" ranks tasks by their agents' live state (agentStateRank), not by task priority.
export type SortMode = "queue" | "priority" | "state" | "updated" | "phase";
export const SORT_LABELS: Record<SortMode, string> = { queue: "Queue order", priority: "Priority", state: "Agent state", updated: "Recently updated", phase: "Phase order" };
export const SORT_CAPTIONS: Record<SortMode, string> = {
  queue: "Pinned first · then queue order",
  priority: "Highest priority first · then queue order",
  state: "Needs input · review · idle · running",
  updated: "Most recently updated first",
  phase: "By development phase · then waits-on order",
};

/** The sort modes the menu offers: Phase order only where phases exist (Focus Queue availableQueueSortModes). */
export function availableSortModes(hasPhases: boolean): SortMode[] {
  return (Object.keys(SORT_LABELS) as SortMode[]).filter((mode) => mode !== "phase" || hasPhases);
}

const SORT_KEY = "kairos.queue.sort";
/** KAI-187: All keeps its own sort, Priority until the user picks another (the maintainer: All's tasks and agents show by priority). */
const ALL_SORT_KEY = "kairos.queue.sort.all";
export type SortScope = "project" | "all";
const SORT_DEFAULTS: Record<SortScope, SortMode> = { project: "queue", all: "priority" };
const isSortMode = (value: unknown): value is SortMode => typeof value === "string" && value in SORT_LABELS;
/** The sort this device last chose for projects, or for All; the desktop rail and the phone's Tasks screen share it. */
export function rememberedSort(scope: SortScope = "project"): SortMode {
  try {
    const value = globalThis.localStorage?.getItem(scope === "all" ? ALL_SORT_KEY : SORT_KEY);
    return isSortMode(value) ? value : SORT_DEFAULTS[scope];
  } catch { return SORT_DEFAULTS[scope]; }
}
export function rememberSort(mode: SortMode, scope: SortScope = "project"): void {
  try { globalThis.localStorage?.setItem(scope === "all" ? ALL_SORT_KEY : SORT_KEY, mode); } catch { /* a per-device convenience */ }
}

/**
 * KAI-187: while All is shown, a card names the project its task belongs to; All's own tasks and
 * every card inside a single project need no label.
 */
export function cardProjectName(task: Pick<QueueTask, "project_id">, selectedProjectId: string | null, projects: readonly { project_id: string; name: string }[]): string | null {
  if (!isAppProject(selectedProjectId) || isAppProject(task.project_id)) return null;
  return projects.find((p) => p.project_id === task.project_id)?.name ?? null;
}

/** A saved Phase order applies only while a process is shown; otherwise the queue order. */
export function resolvedSort(mode: SortMode, hasPhases: boolean): SortMode {
  return mode === "phase" && !hasPhases ? "queue" : mode;
}

/**
 * Completed and Archived have no queue or phase order, and their agents have ended, so an
 * agent-state order says nothing there: they show the most recently updated first.
 */
export function closedSortFor(mode: SortMode): SortMode {
  return mode === "queue" || mode === "phase" || mode === "state" ? "updated" : mode;
}

export const STATUS_LABELS: Record<string, string> = {
  backlog: "Backlog",
  "in-progress": "In progress",
  qa: "QA",
  resolved: "Resolved",
  cancelled: "Cancelled",
};
export const statusLabel = (status: string): string => STATUS_LABELS[status] ?? status;

/** A missing priority is "medium" (the Lane 1 default for existing rows). */
export function taskPriority(task: QueueTask): TaskPriority {
  return task.priority !== undefined && PRIORITY_RANK[task.priority] !== undefined ? task.priority : "medium";
}

export const isOpenStatus = (status: string): boolean => (OPEN_STATUSES as readonly string[]).includes(status);

/** Case-insensitive match on title, key, and summary; blank matches everything. */
export function matchesSearch(task: QueueTask, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === "") return true;
  return [task.title, task.key ?? "", task.summary ?? ""].some((field) => field.toLowerCase().includes(q));
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byQueue = (a: QueueTask, b: QueueTask): number =>
  (a.pinned === true ? 0 : 1) - (b.pinned === true ? 0 : 1) || ordinal(a.order_key, b.order_key);

/**
 * KAI-185 (the maintainer, 2026-12-10): the Agent state order, by the KAI-127 status colors. An agent
 * that needs input (a question, an approval, a block it reported) comes first, then a failed one,
 * which also needs a look; then ready for review, then idle, then running. Stale or unknown status
 * follows, since nothing is known to call for the user.
 */
const STATE_RANK: Readonly<Record<StatusTone, number>> = { "needs-you": 0, error: 1, review: 2, idle: 3, working: 4, stale: 5, unknown: 5 };
/** The rank of a task without a shown agent: after every task that has one. */
export const NO_AGENT_RANK = 6;

/**
 * A task's place in the Agent state order: the most pressing state among its shown agents (the
 * ones not archived, KAI-125 and KAI-172), read the way the card's status pill reads it.
 */
export function agentStateRank(task: QueueTask, now: number = Date.now()): number {
  let rank = NO_AGENT_RANK;
  for (const agent of task.agents ?? []) {
    if (isArchivedAgent(agent, now)) continue;
    rank = Math.min(rank, STATE_RANK[statusTone(agent.status ?? null, agentRecords(task, agent))]);
  }
  return rank;
}

export function sortTasks(tasks: readonly QueueTask[], mode: SortMode, process?: DevelopmentProcess | null, now: number = Date.now()): QueueTask[] {
  const list = tasks.slice();
  if (mode === "state") {
    // Ties keep the queue order, so manual moves inside one state stick.
    const ranks = new Map(list.map((t) => [t.task_id, agentStateRank(t, now)]));
    return list.sort((a, b) => ranks.get(a.task_id)! - ranks.get(b.task_id)! || byQueue(a, b));
  }
  // Phase order: grouped by the linked step's phase (then "No phase yet", then "Outside the process"),
  // each group in dependency order; ties keep the queue order, so manual moves inside a phase stick.
  if (mode === "phase") return process != null ? phaseOrdered(list.sort(byQueue), process, (t) => t.key ?? t.task_id) : list.sort(byQueue);
  if (mode === "priority") return list.sort((a, b) => PRIORITY_RANK[taskPriority(a)] - PRIORITY_RANK[taskPriority(b)] || byQueue(a, b));
  if (mode === "updated") {
    // RFC 3339 UTC timestamps sort ordinally; a task without one sorts last.
    return list.sort((a, b) => ordinal(b.updated_at ?? "", a.updated_at ?? "") || byQueue(a, b));
  }
  return list.sort(byQueue);
}

export function visibleTasks(tasks: readonly QueueTask[], query: string, mode: SortMode, process?: DevelopmentProcess | null): QueueTask[] {
  return sortTasks(tasks.filter((t) => matchesSearch(t, query)), mode, process);
}

/** KAI-119 (M16 queue operations): archived tasks leave Focus and Completed for the Archived tab. */
export const isArchived = (task: QueueTask): boolean => task.archived === true;
export const unarchived = (tasks: readonly QueueTask[]): QueueTask[] => tasks.filter((t) => !isArchived(t));

/** The task owning the agent: the open list first, then the closed list, else undefined. */
export function taskOfAgent(open: readonly QueueTask[], closed: readonly QueueTask[] | null, agentId: string): QueueTask | undefined {
  return open.find((t) => (t.agents ?? []).some((a) => a.agent_id === agentId))
    ?? (closed ?? []).find((t) => (t.agents ?? []).some((a) => a.agent_id === agentId));
}

/**
 * KAI-121: the tab holding an agent's task, for showing that task beside the
 * agent selected in the multiplexer; null when the task is not loaded.
 */
export function revealForAgent(open: readonly QueueTask[], closed: readonly QueueTask[] | null, agentId: string): { taskId: string; tab: "focus" | "completed" | "archived" } | null {
  const openTask = taskOfAgent(open, null, agentId);
  const task = openTask ?? taskOfAgent([], closed, agentId);
  if (task === undefined) return null;
  return { taskId: task.task_id, tab: isArchived(task) ? "archived" : openTask !== undefined ? "focus" : "completed" };
}

/**
 * KAI-121: the agent to highlight in the multiplexer when the user selects a
 * card. Null when the task is not open (closed tasks have no tiles), has no
 * agents, or already holds the selected agent; else its lead agent, the one
 * its tile shows at the tasks level.
 */
export function agentToHighlight(open: readonly QueueTask[], taskId: string, selectedAgentId: string | null): string | null {
  const task = open.find((t) => t.task_id === taskId);
  const agents = task?.agents ?? [];
  if (agents.some((a) => a.agent_id === selectedAgentId)) return null;
  return leadAgent(agents)?.agent_id ?? null;
}

/** The Archived tab: archived tasks from the open list and, once loaded, the closed list; newest change first. */
export function archivedTasks(open: readonly QueueTask[], closed: readonly QueueTask[] | null, query: string, mode: SortMode): QueueTask[] {
  return visibleTasks([...open, ...(closed ?? [])].filter(isArchived), query, mode === "queue" ? "updated" : mode);
}

/** Previous and next task in the same pinned group of the shown queue order (Move up and Move down). */
export function neighbors(list: readonly QueueTask[], index: number): { prevId: string | null; nextId: string | null } {
  const task = list[index]!;
  const same = (other: QueueTask | undefined) => other !== undefined && (other.pinned === true) === (task.pinned === true);
  return { prevId: same(list[index - 1]) ? list[index - 1]!.task_id : null, nextId: same(list[index + 1]) ? list[index + 1]!.task_id : null };
}

/** Drag-to-reorder applies only to the unfiltered queue order, where neighbors are real neighbors. */
export const canReorder = (mode: SortMode, query: string): boolean => mode === "queue" && query.trim() === "";

/**
 * "x/N done": an agent is done when its completion is verified. An unverified
 * claim is not done (M20 section 7 rule 4).
 */
export function agentsDone(agents: readonly AgentView[] | undefined): { done: number; total: number } {
  const list = agents ?? [];
  const done = list.filter((a) => a.latest_completion?.verified === true || a.status?.completion?.verified === true).length;
  return { done, total: list.length };
}

/** The handle shown on the card's right: the task key, or a short ID when the key is missing. */
export function taskHandle(task: QueueTask): string {
  return typeof task.key === "string" && task.key !== "" ? task.key : task.task_id.slice(0, 8);
}

/** "Synced 3m ago"-style age from the local clock (no request, M15 section 6.2). */
export function syncAge(at: number | null, now: number): string {
  if (at === null) return "never";
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

/** Placeholder text for the summary field (FQ's What/Why/How task description). */
export const SUMMARY_PLACEHOLDER = "What: the task in a sentence. Why: why it matters. How: how it gets done.";

/** What a failed task.update tells the user. A conflict never overwrites: the card re-reads and the user decides. */
export function updateFailureMessage(message: string): { text: string; conflict: boolean } {
  if (message.includes("E_REVISION_CONFLICT")) return { text: "This task changed elsewhere. The card now shows the latest version; check it and try again.", conflict: true };
  if (message.includes("E_TASK_CLOSED")) return { text: "This task is closed. Reopen it from Completed first.", conflict: false };
  if (message.includes("E_UNKNOWN_TYPE") || message.includes("E_IPC_DENIED") || message.includes("E_CONTROL")) return { text: `The coordinator does not accept this change yet (${message}).`, conflict: false };
  return { text: message, conflict: false };
}

/** A local date-time for the details disclosure; "unknown" when absent or unparsable. */
export function formatTimestamp(value: string | undefined | null): string {
  if (value == null || value === "") return "unknown";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

/** A compact local date-time for expanded minimalist task cards, or null when absent/unparsable. */
export function formatCreatedDate(value: string | undefined | null, now: number = Date.now()): string | null {
  if (value == null || value === "") return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms);
  const ref = new Date(now);
  if (date.getFullYear() === ref.getFullYear() && date.getMonth() === ref.getMonth() && date.getDate() === ref.getDate()) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  if (date.getFullYear() === ref.getFullYear()) {
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
