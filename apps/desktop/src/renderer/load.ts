// One subscribe-before-read boundary for the sidebar and agent header. Every
// asynchronous read is fenced by its load generation, including queued reads.
import { memoryStrained } from "@kairos/domain/capacity";
import { parseCapacity } from "./capacity/model.js";
import type { AttentionRecord, ProjectView } from "@kairos/ksp/ksp";
import type { KairosBridge, LoadMessage } from "./bridge.js";
import type { QueueAgent, QueueTask } from "./api/tasks.js";
import { errorCode } from "./api/analytics.js";
import { isAppProject } from "@kairos/domain/project-rules";

/** task.get's view: KAI-091 adds summary, priority, pinned, key, created_at, updated_at (Lane 1). */
type TaskView = QueueTask;

export const EVENT_QUEUE_MAX = 1_024;
export const MAX_READS_IN_FLIGHT = 8;
export const MAX_OPEN_TASKS = 200;
/** KAI-187: All shows every project's open tasks; each project keeps its own MAX_OPEN_TASKS. */
export const MAX_ALL_OPEN_TASKS = 500;
/** task.list's scope for a shown project: All (the app-scope project) lists every project's tasks. */
const listScope = (projectId: string): { project_id?: string } => isAppProject(projectId) ? {} : { project_id: projectId };
const openTaskLimit = (projectId: string | null): number => isAppProject(projectId) ? MAX_ALL_OPEN_TASKS : MAX_OPEN_TASKS;
const PAGE_LIMIT = 100;
const PROJECT_KEY = "kairos.queue.project";
/** The project this device last showed; a fresh launch reopens it instead of the first. */
export function rememberedProject(): string | null {
  try { return globalThis.localStorage?.getItem(PROJECT_KEY) ?? null; } catch { return null; }
}
function rememberProject(projectId: string): void {
  try { globalThis.localStorage?.setItem(PROJECT_KEY, projectId); } catch { /* a per-device convenience */ }
}
const OPEN_STATUSES = ["backlog", "in-progress", "qa"];
const CLOSED_STATUSES = ["resolved", "cancelled"];
const byOrderKey = (a: TaskView, b: TaskView): number => a.order_key < b.order_key ? -1 : a.order_key > b.order_key ? 1 : 0;
export type ListPhase = "idle" | "loading" | "ready" | "failed";
/**
 * KAI-166: the PTY host's session slots (capacity.get `session_slots`): at used >= max no agent can
 * start. KAI-178: `max` is the cap in force, `auto` what Auto allows on that computer, and `hostMax`
 * the running host's ceiling; both are absent from an older kairosd. `memoryStrained` is set when the
 * same reading shows memory under pressure: a warning, never a refusal.
 */
export type HostSlots = { used: number; max: number; auto?: number; hostMax?: number; memoryStrained?: true };
/**
 * Events after which the host's slot count may have changed: a generation began or ended, or its
 * spawn landed (starting to anything). Other session.state_changed rows are status changes.
 */
export function changesHostSlots(type: string, payload: Record<string, unknown>): boolean {
  if (type === "runtime.started" || type === "runtime.ended") return true;
  return type === "session.state_changed" && payload["from"] === "starting";
}
/** capacity.get's `session_slots`, or null when absent or malformed. */
export function parseHostSlots(body: unknown): HostSlots | null {
  const slots = (body as Record<string, unknown> | null | undefined)?.["session_slots"] as Record<string, unknown> | undefined;
  const used = slots?.["used"];
  const max = slots?.["max"];
  if (typeof used !== "number" || typeof max !== "number" || !Number.isSafeInteger(used) || !Number.isSafeInteger(max) || used < 0 || max < 1) return null;
  const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined);
  const auto = count(slots?.["auto"]);
  const hostMax = count(slots?.["host_max"]);
  const memory = parseCapacity(body, 0);
  return {
    used, max, ...(auto === undefined ? {} : { auto }), ...(hostMax === undefined ? {} : { hostMax }),
    ...(memory !== null && memoryStrained(memory.snapshot) ? { memoryStrained: true as const } : {}),
  };
}
/** Codes that mean this connection never answers capacity.get (an older kairosd or app, or a phone): stop asking. */
const SLOTS_UNSUPPORTED = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED", "E_ROLE_FORBIDDEN", "E_ACCESS_LEVEL", "E_CAPABILITY_REQUIRED"]);
export interface ListState {
  phase: ListPhase;
  loadId: string | null;
  generation: number;
  subscriptionActive: boolean;
  projects: ProjectView[];
  selectedProjectId: string | null;
  tasks: TaskView[];
  closedTasks: TaskView[] | null;
  hostRecords: AttentionRecord[];
  /** KAI-166: null until read, when no host is attached, or when this connection cannot read capacity.get. */
  hostSlots: HostSlots | null;
  stale: boolean;
  error: string | null;
  /** Why the last Completed load failed; cleared by the next attempt. */
  closedError: string | null;
  /** Local time of the last snapshot or applied event: the rail's "synced" age. Never a request trigger. */
  syncedAt: number | null;
}
export function eventMeaning(msg: LoadMessage & { kind: "event" }): { type: string; body: Record<string, unknown>; payload: Record<string, unknown> } {
  const body = msg.event.body as Record<string, unknown>;
  return { type: typeof body["type"] === "string" ? body["type"] : msg.event.type,
    body, payload: (body["payload"] as Record<string, unknown> | undefined) ?? body };
}
class SupersededLoad extends Error {}
/** A task.updated payload whose status change lands on an open status. */
const changedToOpen = (payload: Record<string, unknown>): boolean => {
  const changed = payload["changed"];
  const status = typeof changed === "object" && changed !== null ? (changed as Record<string, unknown>)["status"] : payload["status"];
  return typeof status === "string" && OPEN_STATUSES.includes(status);
};
type Reread = { generation: number; pending: boolean; dirty: boolean; run: () => Promise<void> };

export class ListModel {
  private state: ListState = {
    phase: "idle", loadId: null, generation: 0, subscriptionActive: false,
    projects: [], selectedProjectId: null, tasks: [], closedTasks: null,
    hostRecords: [], hostSlots: null, stale: false, error: null, syncedAt: null, closedError: null,
  };
  /** KAI-166: capacity.get answered a code that will not change on this connection. */
  private hostSlotsUnsupported = false;
  /** The last `sessions.max_agents` a settings.changed event carried; undefined before the first. */
  private maxAgents: unknown = undefined;
  private queue: LoadMessage[] = [];
  private overflow = false;
  private inFlight = 0;
  private readonly slots: (() => void)[] = [];
  private readonly rereads = new Map<string, Reread>();
  private generation = 0;
  /** The generation whose Completed load is in flight, or -1. */
  private closedLoading = -1;
  private disposed = false;
  private readonly listeners = new Set<(state: ListState) => void>();
  private readonly eventListeners = new Set<(msg: LoadMessage & { kind: "event" }) => void>();
  private readonly bridge: KairosBridge;
  constructor(bridge: KairosBridge, options: { hostSlots?: boolean } = {}) { this.bridge = bridge; this.hostSlotsUnsupported = options.hostSlots === false; }
  get current(): ListState { return this.state; }
  isCurrent(generation: number): boolean { return !this.disposed && generation === this.generation; }
  subscribe(listener: (state: ListState) => void): () => void {
    this.listeners.add(listener); listener(this.state);
    return () => this.listeners.delete(listener);
  }
  onEvent(listener: (msg: LoadMessage & { kind: "event" }) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  private patch(part: Partial<ListState>): void {
    if (this.disposed) return;
    this.state = { ...this.state, ...part };
    for (const listener of this.listeners) listener(this.state);
  }
  /** Shared eight-read budget, also used by the mounted agent header. */
  async read(type: string, body: object, generation = this.generation): Promise<Record<string, unknown>> {
    while (this.inFlight >= MAX_READS_IN_FLIGHT) {
      await new Promise<void>((resolve) => this.slots.push(resolve));
      if (!this.isCurrent(generation)) { this.slots.shift()?.(); throw new SupersededLoad(); }
    }
    if (!this.isCurrent(generation)) throw new SupersededLoad();
    this.inFlight += 1;
    try {
      const result = await this.bridge.ksp.call(type, body);
      if (!this.isCurrent(generation)) throw new SupersededLoad();
      return result;
    } finally {
      this.inFlight -= 1;
      this.slots.shift()?.();
    }
  }
  async load(): Promise<void> {
    if (this.disposed) return;
    const generation = ++this.generation;
    this.queue = []; this.overflow = false; this.rereads.clear();
    this.patch({ phase: "loading", loadId: null, generation, stale: true, error: null });
    try {
      const result = await this.bridge.ksp.beginLoad();
      if (!this.isCurrent(generation)) return;
      const queued = this.queue.filter((msg) => msg.load_id === result.load_id);
      this.queue = queued;
      if (this.overflow || queued.some((msg) => msg.kind === "reload_required")) {
        await this.load(); return;
      }
      this.patch({ loadId: result.load_id, subscriptionActive: result.subscribed !== false });
      await this.snapshot(generation);
      if (!this.isCurrent(generation)) return;
      this.patch({ phase: "ready", stale: !this.state.subscriptionActive, syncedAt: Date.now() });
      const messages = this.queue; this.queue = [];
      for (const msg of messages) {
        if (!this.isCurrent(generation)) return;
        if (msg.kind === "event" && msg.load_id === this.state.loadId) this.route(msg);
      }
    } catch (error) {
      if (this.isCurrent(generation)) this.patch({ phase: "failed", stale: true, subscriptionActive: false, error: `Coordinator unavailable: ${(error as Error).message}` });
    }
  }
  private async projects(generation: number): Promise<ProjectView[]> {
    const projects: ProjectView[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.read("project.list", { cursor, limit: PAGE_LIMIT }, generation) as unknown as { projects: ProjectView[]; next_cursor: string | null };
      projects.push(...page.projects); cursor = page.next_cursor;
    } while (cursor !== null);
    return projects;
  }
  private async snapshot(generation: number): Promise<void> {
    const projects = await this.projects(generation);
    if (!this.isCurrent(generation)) return;
    const wanted = this.state.selectedProjectId ?? rememberedProject();
    const selected = wanted !== null && projects.some((p) => p.project_id === wanted) ? wanted : projects[0]?.project_id ?? null;
    this.patch({ projects, selectedProjectId: selected });
    if (selected !== null) await this.loadTasks(selected, generation);
    else this.patch({ tasks: [], closedTasks: null });
    await this.loadHostRecords(generation);
    await this.loadHostSlots(generation);
  }
  private async loadTasks(projectId: string, generation: number): Promise<void> {
    const listed: TaskView[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.read("task.list", { ...listScope(projectId), statuses: OPEN_STATUSES, cursor, limit: PAGE_LIMIT }, generation) as unknown as { tasks: TaskView[]; next_cursor: string | null };
      listed.push(...page.tasks); cursor = page.next_cursor;
      const max = openTaskLimit(projectId);
      if (listed.length > max || (cursor !== null && listed.length === max)) throw new Error("Project exceeds the Phase 1 open-task limit");
    } while (cursor !== null);
    const tasks: TaskView[] = [];
    for (let i = 0; i < listed.length; i += MAX_READS_IN_FLIGHT) {
      const chunk = await Promise.all(listed.slice(i, i + MAX_READS_IN_FLIGHT).map(async (row) =>
        (await this.read("task.get", { task_id: row.task_id }, generation) as unknown as { task: TaskView }).task));
      tasks.push(...chunk);
    }
    if (this.isCurrent(generation) && projectId === this.state.selectedProjectId) this.patch({ tasks: tasks.sort(byOrderKey), closedTasks: null, closedError: null });
  }
  private async loadHostRecords(generation: number): Promise<void> {
    const records: AttentionRecord[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.read("attention.list", { scope: "host", open: true, cursor, limit: PAGE_LIMIT }, generation) as unknown as { records: AttentionRecord[]; next_cursor: string | null };
      records.push(...page.records); cursor = page.next_cursor;
    } while (cursor !== null);
    if (this.isCurrent(generation)) this.patch({ hostRecords: records });
  }
  /**
   * KAI-166: the host's session slots for the "Agents N/M" count. capacity.get's machine sample is
   * reused for up to a minute, so this spawns no extra sampling; the slot count is always fresh.
   * Never fails the load: a connection without capacity.get shows no count.
   */
  private async loadHostSlots(generation: number): Promise<void> {
    if (this.hostSlotsUnsupported) return;
    try {
      const body = await this.read("capacity.get", { max_age_ms: 60_000 }, generation);
      if (this.isCurrent(generation)) this.patch({ hostSlots: parseHostSlots(body) });
    } catch (error) {
      if (error instanceof SupersededLoad) return;
      const code = errorCode(error);
      if (code !== null && SLOTS_UNSUPPORTED.has(code)) this.hostSlotsUnsupported = true;
      if (this.isCurrent(generation)) this.patch({ hostSlots: null });
    }
  }
  handleMessage(msg: LoadMessage): void {
    if (this.disposed) return;
    if (this.state.phase === "failed" && this.state.loadId === null && msg.kind === "reload_required") {
      void this.load(); return;
    }
    // beginLoad can deliver events before its IPC promise resolves. Keep them
    // bounded and adopt only the returned load ID, never the old generation.
    if (this.state.phase === "loading" && this.state.loadId === null) {
      if (this.queue.length >= EVENT_QUEUE_MAX) this.overflow = true;
      else this.queue.push(msg);
      return;
    }
    if (msg.load_id !== this.state.loadId) return;
    if (msg.kind === "reload_required") { void this.load(); return; }
    if (this.state.phase !== "ready") {
      if (this.queue.length >= EVENT_QUEUE_MAX) { void this.load(); return; }
      this.queue.push(msg); return;
    }
    this.route(msg);
  }
  private changesMaxAgents(msg: LoadMessage & { kind: "event" }): boolean {
    if (msg.event.type !== "settings.changed") return false;
    const settings = (msg.event.body as { settings?: Record<string, unknown> } | null)?.settings;
    const value = settings?.["sessions.max_agents"] ?? null;
    if (settings === undefined || value === this.maxAgents) return false;
    this.maxAgents = value;
    return true;
  }
  private route(msg: LoadMessage & { kind: "event" }): void {
    const { type, body, payload } = eventMeaning(msg);
    const taskId = payload["task_id"] as string | undefined;
    for (const listener of this.eventListeners) listener(msg);
    this.patch({ syncedAt: Date.now() });
    // KAI-166: any project's session start or end moves the host's slot count.
    // KAI-178: a changed Settings › Maximum agents moves the cap with no session starting or ending.
    if ((changesHostSlots(type, payload) || this.changesMaxAgents(msg)) && !this.hostSlotsUnsupported) this.coalesce("host-slots", () => this.loadHostSlots(this.generation));
    if (body["aggregate_type"] === "project") {
      this.coalesce("projects", async () => {
        const generation = this.generation;
        const projects = await this.projects(generation);
        if (this.isCurrent(generation)) this.patch({ projects });
      }); return;
    }
    if (type.startsWith("attention.") && payload["scope"] === "host") {
      this.coalesce("host", () => this.loadHostRecords(this.generation)); return;
    }
    if (type === "agent.status_confirmed") {
      const id = payload["agent_id"];
      const at = payload["confirmed_at"];
      if (typeof id === "string" && typeof at === "string") this.patch({ tasks: this.state.tasks.map((task) => task.agents === undefined ? task : { ...task,
        agents: task.agents.map((agent) => agent.agent_id === id && agent.status != null && at >= agent.status.confirmed_at
          ? { ...agent, status: { ...agent.status, confirmed_at: at } } : agent),
      }) });
      return;
    }
    if (type === "agent.updated" && typeof payload["agent_id"] === "string") {
      // Wave 2 (Lane 10): a renamed agent. agent.get for that agent only, and
      // only when it is shown (other projects' agents are ignored).
      const agentId = payload["agent_id"] as string;
      if (this.ownerOf(agentId) !== null) this.coalesce(`agent:${agentId}`, () => this.rereadAgent(agentId, this.generation));
      return;
    }
    const known = (rows: TaskView[] | null) => rows !== null && rows.some((task) => task.task_id === taskId);
    if (taskId !== undefined && (known(this.state.tasks) || known(this.state.closedTasks))) {
      this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
    } else if (type === "task.updated" && typeof taskId === "string" && this.state.closedTasks === null && changedToOpen(payload)) {
      // M16 section 3.3 ignores other projects. task.updated has no
      // project_id, so the only unseen task worth a read is a reopen while
      // Completed is not loaded (a loaded Completed list already knows every
      // closed task of this project). The re-read verifies the project.
      this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
    } else if (type === "task.created" && typeof taskId === "string" && this.shows(payload["project_id"])) {
      // M16 section 3.3: task.get for the new ID in the selected project.
      this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
    } else if (type === "task.created" && taskId === undefined && this.shows(payload["project_id"])) {
      // A payload without task_id: task.list for the selected project, then task.get for new IDs only.
      const selected = this.state.selectedProjectId;
      if (selected !== null) this.coalesce("tasks", () => this.loadNewTasks(selected, this.generation));
    } else if (type === "agent.created" && typeof taskId === "string") {
      // agent.created has task_id but no project_id. Read the named task and
      // verify its project before publishing an unseen task or its agents.
      this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
    }
  }
  private async loadNewTasks(projectId: string, generation: number): Promise<void> {
    const seen = new Set([...this.state.tasks, ...(this.state.closedTasks ?? [])].map((task) => task.task_id));
    const fresh: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await this.read("task.list", { ...listScope(projectId), statuses: OPEN_STATUSES, cursor, limit: PAGE_LIMIT }, generation) as unknown as { tasks: TaskView[]; next_cursor: string | null };
      for (const row of page.tasks) if (!seen.has(row.task_id)) fresh.push(row.task_id);
      cursor = page.next_cursor;
    } while (cursor !== null);
    for (let i = 0; i < fresh.length; i += MAX_READS_IN_FLIGHT) {
      await Promise.all(fresh.slice(i, i + MAX_READS_IN_FLIGHT).map((id) => this.rereadTask(id, generation)));
    }
  }
  private coalesce(key: string, run: () => Promise<void>): void {
    const entry = this.rereads.get(key) ?? { generation: this.generation, pending: false, dirty: false, run };
    entry.run = run; this.rereads.set(key, entry);
    if (entry.pending) { entry.dirty = true; return; }
    entry.pending = true;
    void (async () => {
      try {
        do {
          entry.dirty = false;
          await entry.run();
        } while (entry.dirty && this.isCurrent(entry.generation));
      } catch (error) {
        if (this.isCurrent(entry.generation) && !(error instanceof SupersededLoad)) this.patch({ stale: true, error: (error as Error).message });
      } finally {
        entry.pending = false;
        // Drop the finished entry so the map holds only in-flight keys.
        if (this.rereads.get(key) === entry) this.rereads.delete(key);
      }
    })();
  }
  private async rereadTask(taskId: string, generation: number): Promise<void> {
    const { task } = await this.read("task.get", { task_id: taskId }, generation) as unknown as { task: TaskView };
    if (!this.isCurrent(generation) || !this.shows(task.project_id)) return;
    this.place(task);
  }
  /** KAI-187: whether a task of this project belongs in the shown list; All shows every project's. */
  private shows(projectId: unknown): boolean {
    const selected = this.state.selectedProjectId;
    return selected !== null && (projectId === selected || (isAppProject(selected) && typeof projectId === "string"));
  }
  /** The shown task that lists this agent, or null. */
  private ownerOf(agentId: string): TaskView | null {
    return [...this.state.tasks, ...(this.state.closedTasks ?? [])].find((task) => (task.agents ?? []).some((agent) => agent.agent_id === agentId)) ?? null;
  }
  private async rereadAgent(agentId: string, generation: number): Promise<void> {
    const { agent } = await this.read("agent.get", { agent_id: agentId }, generation) as unknown as { agent: QueueAgent };
    if (this.isCurrent(generation)) this.applyAgent(agent);
  }
  /**
   * Replaces one agent row in its task (an agent.get or an agent.update
   * response). A row with a higher revision than the incoming one stays.
   */
  applyAgent(agent: QueueAgent): void {
    if (this.disposed) return;
    const patchRows = (rows: TaskView[]) => rows.map((task) => !(task.agents ?? []).some((a) => a.agent_id === agent.agent_id) ? task : {
      ...task,
      agents: task.agents!.map((a) => {
        if (a.agent_id !== agent.agent_id) return a;
        const shown = a as QueueAgent;
        if (typeof shown.revision === "number" && typeof agent.revision === "number" && shown.revision > agent.revision) return a;
        return { ...a, ...agent };
      }),
    });
    this.patch({ tasks: patchRows(this.state.tasks), ...(this.state.closedTasks !== null ? { closedTasks: patchRows(this.state.closedTasks) } : {}) });
  }
  /**
   * Whether a user action may re-read one row. KAI-233: also after a load that failed, which keeps the
   * rows it had: there no event comes either, so Play showed no terminal until some reply patched the row.
   */
  private mayReread(): boolean {
    return !this.disposed && (this.state.phase === "ready" || this.state.phase === "failed");
  }
  /** A user-action re-read of one agent (after an agent.update conflict). */
  refreshAgent(agentId: string): void {
    if (!this.mayReread()) return;
    this.coalesce(`agent:${agentId}`, () => this.rereadAgent(agentId, this.generation));
  }
  /** Puts a task in the open list or, once loaded, the closed list, by its status. */
  private place(task: TaskView): void {
    const taskId = task.task_id;
    // A late read must not revert a newer view (an applied task.update
    // response, or a later read). Equal revisions still apply: agent rows
    // change without a task revision.
    const shown = [...this.state.tasks, ...(this.state.closedTasks ?? [])].find((row) => row.task_id === taskId);
    if (shown !== undefined && shown.revision > task.revision) return;
    if (OPEN_STATUSES.includes(task.status)) {
      const tasks = this.state.tasks.some((row) => row.task_id === taskId) ? this.state.tasks.map((row) => row.task_id === taskId ? task : row) : [...this.state.tasks, task];
      if (tasks.length > openTaskLimit(this.state.selectedProjectId)) throw new Error("Project exceeds the Phase 1 open-task limit");
      // A reopened task leaves the loaded Completed list in the same publish.
      const closedTasks = this.state.closedTasks?.some((row) => row.task_id === taskId) ? this.state.closedTasks.filter((row) => row.task_id !== taskId) : this.state.closedTasks;
      this.patch({ tasks: tasks.sort(byOrderKey), closedTasks });
    } else {
      this.patch({ tasks: this.state.tasks.filter((row) => row.task_id !== taskId) });
      if (this.state.closedTasks !== null) this.patch({ closedTasks: [...this.state.closedTasks.filter((row) => row.task_id !== taskId), task].sort(byOrderKey) });
    }
  }
  /**
   * A command this window ran succeeded on a task (session.create,
   * session.terminate, session.resume). With a live subscription its events
   * update the list, so nothing changes (M16 section 3.1). Without one
   * (degraded mode: a kairosd without event.subscribe) no event would come,
   * so the task is re-read once now and, when settleMs is given, once more
   * after it, for a state that lands later (a terminate's ended state). The
   * re-reads are user-action reads, never polling (M16-C4).
   */
  commandSucceeded(taskId: string, settleMs?: number): void {
    if (this.state.subscriptionActive || !this.mayReread()) return;
    const generation = this.generation;
    const reread = () => {
      if (this.isCurrent(generation) && !this.state.subscriptionActive) {
        this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
        if (!this.hostSlotsUnsupported) this.coalesce("host-slots", () => this.loadHostSlots(this.generation));
      }
    };
    reread();
    if (settleMs !== undefined) setTimeout(reread, settleMs);
  }
  /**
   * A task.update this window ran answered with the new TaskView. It carries
   * no agent rows, so the current rows stay until the event's re-read. An
   * older revision than the one shown is ignored (an event already won).
   */
  applyTask(task: TaskView): void {
    if (this.disposed || this.state.phase !== "ready" || !this.shows(task.project_id)) return;
    const current = [...this.state.tasks, ...(this.state.closedTasks ?? [])].find((row) => row.task_id === task.task_id);
    if (current !== undefined && current.revision >= task.revision) return;
    const merged: TaskView = { ...task };
    if (current?.agents !== undefined && task.agents === undefined) merged.agents = current.agents;
    if (current?.attention !== undefined && task.attention === undefined) merged.attention = current.attention;
    this.place(merged);
  }
  /**
   * A user-action re-read of one task, such as after E_REVISION_CONFLICT, so
   * the card shows what changed before the user tries again. Never polling.
   */
  refreshTask(taskId: string): void {
    if (!this.mayReread()) return;
    this.coalesce(`task:${taskId}`, () => this.rereadTask(taskId, this.generation));
  }
  async selectProject(projectId: string): Promise<void> {
    rememberProject(projectId);
    this.patch({ selectedProjectId: projectId, tasks: [], closedTasks: null, closedError: null });
    await this.load();
  }
  /**
   * Loads the Completed list on demand (M16 section 4.1). One load at a time;
   * a failure is kept in closedError for the rail to show with a retry.
   */
  async expandClosed(): Promise<void> {
    if (this.state.closedTasks !== null || this.state.selectedProjectId === null || this.closedLoading === this.generation) return;
    const generation = this.generation;
    this.closedLoading = generation;
    const project = this.state.selectedProjectId;
    this.patch({ closedError: null });
    try {
      const listed: TaskView[] = [];
      let cursor: string | null = null;
      do {
        const page = await this.read("task.list", { ...listScope(project), statuses: CLOSED_STATUSES, cursor, limit: PAGE_LIMIT }, generation) as unknown as { tasks: TaskView[]; next_cursor: string | null };
        listed.push(...page.tasks); cursor = page.next_cursor;
      } while (cursor !== null);
      if (!this.isCurrent(generation) || project !== this.state.selectedProjectId) return;
      // A task reopened or closed while the list loaded is in both lists: the
      // higher revision wins and the other row goes, so it shows once.
      const open = new Map(this.state.tasks.map((task) => [task.task_id, task]));
      const closedTasks: TaskView[] = [];
      const leftOpen = new Set<string>();
      for (const row of listed) {
        const shown = open.get(row.task_id);
        if (shown === undefined) closedTasks.push(row);
        else if (row.revision > shown.revision) { closedTasks.push(row); leftOpen.add(row.task_id); }
      }
      this.patch({ closedTasks: closedTasks.sort(byOrderKey), ...(leftOpen.size > 0 ? { tasks: this.state.tasks.filter((task) => !leftOpen.has(task.task_id)) } : {}) });
    } catch (error) {
      if (this.isCurrent(generation) && !(error instanceof SupersededLoad)) this.patch({ closedError: `Completed tasks did not load: ${(error as Error).message}` });
    } finally {
      if (this.closedLoading === generation) this.closedLoading = -1;
    }
  }
  dispose(): void {
    this.disposed = true; this.generation += 1;
    this.queue = []; this.rereads.clear(); this.listeners.clear(); this.eventListeners.clear();
    for (const release of this.slots.splice(0)) release();
  }
}
