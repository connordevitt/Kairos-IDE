// KAI-107: the Supervise multiplexer's pure model. The workbench's Supervise
// mode shows agent terminals side by side, two levels deep:
//   tasks level: one tile per task with agents, showing its lead agent;
//   agents level: every agent of one task, with a back button to the tasks.
// Kairos records no orchestrator-to-subagent link yet (the agents table and
// AgentView carry no parent), so tiles group per task, the request's stated
// fallback. More than TILES_PER_PAGE tiles split into pages, shown as tabs.
// KAI-125: a page's tiles are arranged by supervise/layout.ts; an agent the
// user resolved (agent.update `resolution`) leaves once its session ended,
// and an archived task leaves with its agents.
// No React and no Dockview here, so the controller and tests use it directly.
import type { AttentionRecord } from "@kairos/ksp/ksp";
import { attentionCounts, attentionTone, leadAttention, statusStateWord, statusTone, urgentTone, type StatusTone } from "@kairos/domain/format-status";
import type { QueueAgent, QueueTask } from "../api/tasks.js";
import { agentDisplayTitle, agentLabel } from "../queue/agent-labels.js";
import { pausedCause } from "../session-end-cause.js";

/** The default most terminals one view shows; more become tabs (KAI-107 request). */
export const TILES_PER_PAGE = 6;

/** KAI-124: the per-page limits the View menu offers (supervise/layout.ts tiles each, KAI-125). */
export const TILES_PER_PAGE_CHOICES = [1, 2, 3, 4, 6, 8, 9] as const;

/** A stored or passed limit, or the default when it is not one of the choices. */
export function tilesPerPage(value: unknown): number {
  return typeof value === "number" && (TILES_PER_PAGE_CHOICES as readonly number[]).includes(value) ? value : TILES_PER_PAGE;
}

/**
 * Where the multiplexer is. `taskId` null is the tasks level. `reveal` names
 * an item (a task at the tasks level, an agent at the agents level) whose page
 * wins over `page` until the user picks a tab or navigates.
 */
export type SuperviseNav = { taskId: string | null; page: number; reveal: string | null };

/** A temporary filter and its own page; clearing it restores the unfiltered place. */
export type SuperviseSearch = { query: string; page: number };

export const SUPERVISE_HOME: SuperviseNav = { taskId: null, page: 0, reveal: null };

export type SuperviseLevel = "tasks" | "agents";

export type SuperviseTile = {
  /** The task ID for a lead-agent tile; the agent ID inside a task or in search results. */
  key: string;
  task: QueueTask;
  agent: QueueAgent;
  /** How many agents the task has when its header is shown; null inside a task. */
  agentCount: number | null;
  /**
   * Open attention records that still call for the user, for this tile's agent, or for every agent
   * of the task at the tasks level (KAI-127: a finished turn the user has viewed does not count).
   */
  attention: number;
  /** KAI-127: the color of the most urgent of those records (error, then needs-you, then review); null when none counts. */
  attentionTone: StatusTone | null;
  /** The shown agent's attention records: its status color, and what viewing the tile marks read (KAI-127). */
  records: readonly AttentionRecord[];
};

/** `attentionTone` is the most urgent tile color on the page (KAI-127), null when no tile has attention. */
export type SuperviseTab = { index: number; label: string; attention: boolean; attentionTone: StatusTone | null };

export type SuperviseScreen = {
  level: SuperviseLevel;
  /** The task whose agents are shown; null at the tasks level. */
  task: QueueTask | null;
  /** Items at this level across every page. */
  total: number;
  page: number;
  /** One per page; the view shows them as tabs only when there are two or more. */
  tabs: SuperviseTab[];
  /** This page's tiles, at most the per-page limit (TILES_PER_PAGE unless the View menu set another), in queue order (supervise/layout.ts arranges them). */
  tiles: SuperviseTile[];
  /** True when nav.reveal named an item at this level (its page is shown). */
  revealed: boolean;
  /** KAI-175: one agent's pane fills the multiplexer (zoomScreen); no page tabs then. */
  zoomed: boolean;
};

/** KAI-165: what the Orchestrator's running turns name (qchat/model.ts OrchestratorLooking), as sets. */
export type LookingRefs = { ids: ReadonlySet<string>; keys: ReadonlySet<string> };

const agentIsLookedAt = (agent: QueueAgent, refs: LookingRefs): boolean =>
  refs.ids.has(agent.agent_id.toLowerCase()) || (agent.runtime !== null && refs.ids.has(agent.runtime.session_id.toLowerCase()));

/**
 * KAI-165: whether the Orchestrator is looking at this tile. A tile is looked at when its agent (by
 * id or live session) is named; at the tasks level, when any agent of its task is; and when only its
 * task is named and no named agent belongs to that task (a task-wide look). A named agent of another
 * task never lights the whole task.
 */
export function lookedAt(tile: Pick<SuperviseTile, "task" | "agent">, level: SuperviseLevel, refs: LookingRefs | null): boolean {
  if (refs === null || (refs.ids.size === 0 && refs.keys.size === 0)) return false;
  if (agentIsLookedAt(tile.agent, refs)) return true;
  const agents = tile.task.agents ?? [];
  const namedInTask = agents.some((a) => agentIsLookedAt(a, refs));
  if (namedInTask) return level === "tasks";
  const key = tile.task.key ?? null;
  return key !== null && refs.keys.has(key.toUpperCase());
}

/** A session that still runs: it has a runtime and its status names no end. */
export function isLive(agent: QueueAgent): boolean {
  return agent.runtime !== null && (agent.status?.ended ?? null) === null;
}

/**
 * KAI-172: how long an agent stays shown after its session ended sleeping or cancelled. A drain or
 * reinstall puts live agents to sleep and auto-resume wakes them a minute or two later; the grace
 * keeps their panes and rows in place through that instead of hiding and reshowing them.
 */
export const AUTO_ARCHIVE_AFTER_MS = 10 * 60_000;

const AUTO_ARCHIVED_STATES: ReadonlySet<string> = new Set(["sleeping", "cancelled"]);

/**
 * KAI-172 (the maintainer, 2026-12-07): an agent whose session ended sleeping (it exited) or cancelled
 * (it was stopped) is archived automatically once AUTO_ARCHIVE_AFTER_MS has passed. A view rule
 * only: kairosd's record is unchanged, so Resume, auto-resume and scheduled resumes still reach the
 * agent, and a resume (a new live session) shows it again. A failed agent stays: it needs a look.
 * A status without a readable `since` counts as old.
 * KAI-220: an agent the user paused waits for Play, so it stays however long that takes. A drain's
 * pause gets the grace only, like any sleep a drain causes.
 */
export function isAutoArchived(agent: QueueAgent, now: number = Date.now()): boolean {
  if (isLive(agent)) return false;
  const status = agent.status ?? null;
  if (status === null || !AUTO_ARCHIVED_STATES.has(status.state)) return false;
  if (pausedCause(agent)?.by === "user") return false;
  const since = Date.parse(status.since);
  return !Number.isFinite(since) || now - since >= AUTO_ARCHIVE_AFTER_MS;
}

/**
 * KAI-125 and KAI-172: an agent is archived — out of the Supervise panes and folded away in its
 * task card — once its session ended and the user resolved it (agent.update `resolution`), or it
 * is auto-archived. A live session never hides, whatever its record says.
 */
export function isArchivedAgent(agent: QueueAgent, now: number = Date.now()): boolean {
  if (isLive(agent)) return false;
  return ((agent as { resolution?: unknown }).resolution ?? null) !== null || isAutoArchived(agent, now);
}

/** KAI-125: an agent keeps its pane while it is live or not archived (KAI-172). */
export function shownInSupervise(agent: QueueAgent, now: number = Date.now()): boolean {
  return !isArchivedAgent(agent, now);
}

/** The task's agents that have panes, in the task's order. */
export function superviseAgents(task: QueueTask): QueueAgent[] {
  const now = Date.now();
  return (task.agents ?? []).filter((agent) => shownInSupervise(agent, now));
}

/**
 * The agent a task's tile shows: its first agent that is live or that the user paused, else its first
 * agent. KAI-220: Pause must not swap the pane for another agent's, or its Play goes with it.
 */
export function leadAgent(agents: readonly QueueAgent[]): QueueAgent | null {
  return agents.find((agent) => isLive(agent) || pausedCause(agent)?.by === "user") ?? agents[0] ?? null;
}

/** One agent's attention records: its own, else the task's records naming it (as AgentPane reads them). */
export function agentRecords(task: QueueTask, agent: QueueAgent): readonly AttentionRecord[] {
  return agent.attention ?? task.attention?.filter((r) => r["agent_id"] === agent.agent_id) ?? [];
}

/** Open attention for one agent that still calls for the user (KAI-127: a viewed finished turn does not). */
export function agentAttention(task: QueueTask, agent: QueueAgent): number {
  return agentRecords(task, agent).filter(attentionCounts).length;
}

/** KAI-127: the color of an agent's most urgent counted record, or null. */
function agentAttentionTone(task: QueueTask, agent: QueueAgent): StatusTone | null {
  const lead = leadAttention(agentRecords(task, agent));
  return lead === null ? null : attentionTone(lead);
}

/** The attention of a task's agents that have panes (KAI-125), with its most urgent color (KAI-127). */
function taskAttention(task: QueueTask): { count: number; tone: StatusTone | null } {
  const agents = superviseAgents(task);
  return {
    count: agents.reduce((sum, agent) => sum + agentAttention(task, agent), 0),
    tone: agents.reduce<StatusTone | null>((tone, agent) => urgentTone(tone, agentAttentionTone(task, agent)), null),
  };
}

/** KAI-231 (the maintainer, 2026-12-16): the minimal pane's states, most urgent first. */
const GLANCE: readonly { tone: StatusTone; word: string }[] = [
  { tone: "needs-you", word: "blocked" },
  { tone: "error", word: "failed" },
  { tone: "working", word: "running" },
  { tone: "review", word: "review" },
  { tone: "idle", word: "idle" },
];

export type TileGlance = { word: string; tone: StatusTone; since: number | null };

/**
 * KAI-231: a minimal pane's one state: the most urgent among the agents the tile stands for (a task's
 * tile, all of its shown agents; any other, its own agent), and when an agent last entered it.
 */
export function tileGlance(tile: Pick<SuperviseTile, "key" | "task" | "agent">, stale = false): TileGlance {
  const agents = tile.key === tile.task.task_id ? superviseAgents(tile.task) : [tile.agent];
  let best = GLANCE.length, since: number | null = null, isStale = false;
  for (const agent of agents) {
    const status = agent.status ?? null;
    if (status === null) continue;
    const tone = statusTone({ ...status, stale: false }, agentRecords(tile.task, agent));
    const rank = GLANCE.findIndex((g) => g.tone === tone);
    if (rank < 0 || rank > best) continue;
    const at = Date.parse(status.since);
    if (rank < best) { best = rank; since = null; isStale = false; }
    if (!Number.isNaN(at) && (since === null || at > since)) since = at;
    isStale ||= stale || status.stale;
  }
  const found = GLANCE[best];
  if (found === undefined) return { word: "idle", tone: "idle", since: null };
  return isStale ? { word: `${found.word}, stale`, tone: "stale", since } : { ...found, since };
}

/** Unarchived tasks with an agent that has a pane, in queue order (the list's order is the user's). */
export function superviseTasks(tasks: readonly QueueTask[]): QueueTask[] {
  return tasks.filter((task) => task.archived !== true && superviseAgents(task).length > 0);
}

const normalizeSearch = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();

// Work-state language comes from the shared status rules, including stale and
// unread review states. These are search aliases, not inferred emotional labels.
const SEARCH_TONES: Record<StatusTone, string> = {
  working: "working active busy in progress",
  "needs-you": "needs you needs help attention waiting",
  review: "ready for review finished done",
  idle: "idle",
  error: "error failed failure problem",
  stale: "stale",
  unknown: "unknown",
};

/** All query words must match this agent's metadata, task context, or current work state. */
export function matchesAgentSearch(task: QueueTask, agent: QueueAgent, query: string, stale = false): boolean {
  const words = normalizeSearch(query).split(" ").filter(Boolean);
  if (words.length === 0) return true;
  const records = agentRecords(task, agent);
  const status = agent.status == null ? null : stale ? { ...agent.status, stale: true } : agent.status;
  const tone = statusTone(status, records);
  const text = normalizeSearch([
    agent.agent_id, agentDisplayTitle(agent), agent.description, agent.activity,
    agentLabel(agent), agent.model, task.key, task.title, task.summary,
    SEARCH_TONES[tone],
    status?.stale ? null : status?.state,
    pausedCause(agent) === null ? null : "paused",
    status === null || status.stale ? null : statusStateWord(status, records),
    status?.stale ? null : status?.wait_reason === "question" ? "question needs help" : null,
  ].filter((part): part is string => typeof part === "string").join(" "));
  return words.every((word) => text.includes(word));
}

export function pageCount(total: number, perPage: number = TILES_PER_PAGE): number {
  return Math.max(1, Math.ceil(total / tilesPerPage(perPage)));
}

/** "Tasks 1–6", "Agents 7" for a one-item last page. */
export function tabLabel(level: SuperviseLevel, index: number, total: number, perPage: number = TILES_PER_PAGE): string {
  const size = tilesPerPage(perPage);
  const first = index * size + 1;
  const last = Math.min(total, first + size - 1);
  const noun = level === "tasks" ? "Tasks" : "Agents";
  return first === last ? `${noun} ${first}` : `${noun} ${first}–${last}`;
}

/**
 * What the multiplexer shows for a navigation state and the loaded tasks.
 * A task that closed or lost its agents falls back to the tasks level, first
 * page; a page past the end clamps to the last page. Pure: the state itself is
 * not changed (settleNav says how to align it).
 */
export function superviseScreen(nav: SuperviseNav, tasks: readonly QueueTask[], perPage: number = TILES_PER_PAGE, search?: SuperviseSearch, stale = false): SuperviseScreen {
  const size = tilesPerPage(perPage);
  const withAgents = superviseTasks(tasks);
  const query = search?.query.trim() ?? "";
  const searching = query !== "";
  // A tasks-level reveal of an agent its task's tile does not show (not the lead) opens that task.
  const hidden = (task: QueueTask): boolean => {
    const agents = superviseAgents(task);
    return agents.some((agent) => agent.agent_id === nav.reveal) && leadAgent(agents)?.agent_id !== nav.reveal;
  };
  const open = nav.taskId !== null ? withAgents.find((task) => task.task_id === nav.taskId) ?? null
    : nav.reveal !== null && !searching ? withAgents.find(hidden) ?? null : null;
  let items: SuperviseTile[];
  if (searching) {
    // At home every matching agent gets a pane, including non-lead agents.
    // Inside a task the same search is scoped to that task.
    items = (open === null ? withAgents : [open]).flatMap((task) => {
      const agents = superviseAgents(task);
      return agents.filter((agent) => matchesAgentSearch(task, agent, query, stale)).map((agent) => ({
        key: agent.agent_id, task, agent, agentCount: open === null ? agents.length : null,
        attention: agentAttention(task, agent), attentionTone: agentAttentionTone(task, agent), records: agentRecords(task, agent),
      }));
    });
  } else if (open === null) {
    items = withAgents.flatMap((task) => {
      const agents = superviseAgents(task);
      const lead = leadAgent(agents);
      if (lead === null) return [];
      const attention = taskAttention(task);
      return [{ key: task.task_id, task, agent: lead, agentCount: agents.length, attention: attention.count, attentionTone: attention.tone, records: agentRecords(task, lead) }];
    });
  } else {
    items = superviseAgents(open).map((agent) => ({
      key: agent.agent_id, task: open, agent, agentCount: null,
      attention: agentAttention(open, agent), attentionTone: agentAttentionTone(open, agent), records: agentRecords(open, agent),
    }));
  }
  const level: SuperviseLevel = open === null ? "tasks" : "agents";
  const pages = pageCount(items.length, size);
  // A reveal at the tasks level may name an agent (a lead tile) or a task.
  const revealed = searching || nav.reveal === null ? -1 : items.findIndex((tile) => tile.key === nav.reveal || (level === "tasks" && tile.agent.agent_id === nav.reveal));
  // A fallback from a task's agents starts at the first page: that page number counted agents, not tasks.
  const fellBack = nav.taskId !== null && open === null;
  const wanted = searching ? search?.page ?? 0 : revealed >= 0 ? Math.floor(revealed / size) : fellBack ? 0 : nav.page;
  const page = Math.min(Math.max(0, Number.isInteger(wanted) ? wanted : 0), pages - 1);
  const tiles = items.slice(page * size, (page + 1) * size);
  const tabs: SuperviseTab[] = Array.from({ length: pages }, (_, index) => {
    const pageTiles = items.slice(index * size, (index + 1) * size);
    return {
      index,
      label: tabLabel(searching ? "agents" : level, index, items.length, size),
      attention: pageTiles.some((tile) => tile.attention > 0),
      attentionTone: pageTiles.reduce<StatusTone | null>((tone, tile) => urgentTone(tone, tile.attentionTone), null),
    };
  });
  return { level, task: open, total: items.length, page, tabs, tiles, revealed: revealed >= 0, zoomed: false };
}

/**
 * KAI-175 (the maintainer, 2026-12-08): inside a task, a double-clicked pane fills the
 * multiplexer, as if the task had that one agent. The screen keeps its page, so
 * settleNav leaves the navigation alone, and going back shows the same page.
 * The zoom applies only at the agents level, outside search, and only while the
 * agent still has a pane; otherwise the screen is unchanged.
 */
export function zoomScreen(screen: SuperviseScreen, zoom: string | null, searching = false): SuperviseScreen {
  if (zoom === null || searching || screen.level !== "agents" || screen.task === null) return screen;
  const task = screen.task;
  const agent = superviseAgents(task).find((a) => a.agent_id === zoom);
  if (agent === undefined) return screen;
  const tile: SuperviseTile = {
    key: agent.agent_id, task, agent, agentCount: null,
    attention: agentAttention(task, agent), attentionTone: agentAttentionTone(task, agent), records: agentRecords(task, agent),
  };
  return { ...screen, tabs: [], tiles: [tile], zoomed: true };
}

/**
 * The navigation state that matches what the screen shows, or null when it
 * already does. Review of KAI-107: a reveal or a fallback left in the state
 * would move the view later on its own, when the list changed (an agent
 * starting in a task the view fell back from, or a revealed task moving to
 * another page), and agent activity must never move the view (M14 rule B).
 *   A resolved reveal becomes a fixed page.
 *   A pending agent reveal inside a task waits for the agent (a launch the list
 *     has not caught up with); a pending task reveal at the tasks level is dropped.
 *   A task that fell back to the tasks level is left; a clamped page is fixed.
 */
export function settleNav(nav: SuperviseNav, screen: SuperviseScreen): SuperviseNav | null {
  const taskId = screen.task?.task_id ?? null;
  if (nav.reveal !== null) {
    if (screen.revealed || nav.taskId === null) return { taskId, page: screen.page, reveal: null };
    return null;
  }
  if (nav.taskId !== taskId || nav.page !== screen.page) return { taskId, page: screen.page, reveal: null };
  return null;
}

const id = (v: unknown): string | null => typeof v === "string" && v.length > 0 && v.length <= 4_096 ? v : null;

/** Navigation stored per window; anything malformed reads as the tasks level. */
export function parseSuperviseNav(raw: string | null): SuperviseNav {
  if (raw === null || raw === "") return SUPERVISE_HOME;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (typeof value !== "object" || value === null) return SUPERVISE_HOME;
    const page = value["page"];
    return {
      taskId: id(value["taskId"]),
      page: typeof page === "number" && Number.isInteger(page) && page >= 0 && page < 10_000 ? page : 0,
      reveal: id(value["reveal"]),
    };
  } catch {
    return SUPERVISE_HOME;
  }
}

export function serializeSuperviseNav(nav: SuperviseNav): string {
  return JSON.stringify({ taskId: nav.taskId, page: nav.page, reveal: nav.reveal });
}

export function superviseStorageKey(windowId: string): string {
  return `kairos.supervise.nav:${windowId}`;
}
