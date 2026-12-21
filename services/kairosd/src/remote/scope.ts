// M12 project scope (KAI-094 strategy section 6.3): a device paired for some projects sees only
// their records. A request naming an out-of-scope project, task, agent, session, or attention
// record answers E_NOT_FOUND, so existence is not leaked; lists and pushes are filtered. An
// "all" device skips the project checks, but device and remote administration events never
// reach any remote connection.
import { QCHAT_ORCHESTRATOR_TAB_ID } from "@kairos/domain/qchat";
import { kspError, type KspErr } from "@kairos/ksp/ksp";
import type { EventAdmit, EventRow } from "../ksp/events.js";
import type { RemoteGrant } from "../ksp/handlers.js";
import type { RemoteScope } from "../ksp/server.js";

export type RefKind = "project" | "task" | "task_key" | "agent" | "session" | "workspace" | "attention" | "schedule";
export type Ref = { kind: RefKind; id: string };

export interface ProjectResolver {
  /** The project of each reference, in order; null when unknown or host-scoped. */
  projectsOf(refs: readonly Ref[]): Promise<(string | null)[]>;
}

/** Semantic events about remote access itself; they are desktop business only. */
// KAI-193: peer-set administration (joins, approvals, revocations) stays off phones too.
const ADMIN_EVENT = /^(remote|device|pairing|peer)\./;
const AGGREGATE_KINDS: ReadonlySet<string> = new Set(["project", "task", "agent", "session", "workspace", "attention", "schedule"]);

const notFound = (what: string): KspErr => kspError("E_NOT_FOUND", `no ${what} with that ID`);
const inScope = (grant: RemoteGrant, projectId: string | null) => grant.project_scope === "all" || (projectId !== null && grant.project_scope.includes(projectId));
const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** M19 canvas rows (KAI-119) name their task by ID or key in `task`; a canvas belongs to its task's project. */
const CANVAS_KEYED = new Set(["canvas.get", "canvas.read", "canvas.watch", "canvas.draft.get", "canvas.draft.put", "canvas.frame", "canvas.feedback", "canvas.upload", "canvas.end"]);
const taskRef = (ref: string): Ref => (UUID.test(ref) ? { kind: "task", id: ref.toLowerCase() } : { kind: "task_key", id: ref });

/** The record a request names, by its body (sessions by `session_id`, as Key bodies carry it at the top level). */
function targetOf(type: string, body: Record<string, unknown>): Ref | null | "none" {
  switch (type) {
    case "task.get":
    case "task.update":
    case "prompt.record":
      return str(body["task_id"]) === null ? null : { kind: "task", id: body["task_id"] as string };
    case "file.outputs.list": // KAI-156 lane D: the task's outputs/ folder, by its task.
    case "file.outputs.read":
      return str(body["task_id"]) === null ? null : { kind: "task", id: body["task_id"] as string };
    case "file.diff": { // KAI-186: the phone's Review lists an agent's changes; only a workspace root, by its agent.
      const root = body["root"] as Record<string, unknown> | undefined;
      return root?.["kind"] === "workspace" && str(root["agent_id"]) !== null ? { kind: "agent", id: root["agent_id"] as string } : null;
    }
    case "qchat.get": { // KAI-186: the phone's session grid reads a task's Orchestrator chat, by its task key.
      const conversation = str(body["conversation"]);
      return conversation !== null && conversation.startsWith("task:") && conversation.length > 5 ? { kind: "task_key", id: conversation.slice(5) } : null;
    }
    case "library.list": // M7 section 5 (KAI-115): a task's view, or a project's library.
      if (str(body["task_id"]) !== null) return { kind: "task", id: body["task_id"] as string };
      return str(body["project_id"]) === null ? null : { kind: "project", id: body["project_id"] as string };
    case "agent.get":
    case "status.feedback":
      return str(body["agent_id"]) === null ? null : { kind: "agent", id: body["agent_id"] as string };
    case "attention.set":
    case "attention.notice_file": // KAI-156
      return str(body["attention_id"]) === null ? null : { kind: "attention", id: body["attention_id"] as string };
    case "session.attach":
    case "session.resume":
    case "session.terminate":
    case "terminal.snapshot":
    case "terminal.resize":
    case "lease.acquire":
      return str(body["session_id"]) === null ? null : { kind: "session", id: body["session_id"] as string };
    case "project.repositories": // KAI-327: New Task's worktree field reads one project's checkouts.
    case "task.create":
      // KAI-094 round 2: a device creates tasks only in a project it may see.
      return str(body["project_id"]) === null ? null : { kind: "project", id: body["project_id"] as string };
    case "task.list":
    case "session.list": {
      const field = type === "task.list" ? "project_id" : "task_id";
      const id = str(body[field]);
      return id === null ? "none" : { kind: type === "task.list" ? "project" : "task", id };
    }
    case "session.create": {
      // Phase 1 names the task inside placement; Phase 0 at the top level.
      const placement = body["placement"] as Record<string, unknown> | undefined;
      const id = str(placement?.["task_id"]) ?? str(body["task_id"]);
      if (id !== null) return { kind: "task", id };
      // New Task's placed launch names only its project; placement stays inside it (KAI-094 round 2).
      const project = str(placement?.["project_id"]);
      return project === null ? null : { kind: "project", id: project };
    }
    case "canvas.list": {
      // Without a task the answer is filtered by each canvas's task (result below).
      const ref = str(body["task"]);
      return ref === null ? "none" : taskRef(ref);
    }
    // KAI-128: schedule.list by its task or project (else filtered below); add by its task; the rest by the schedule.
    case "schedule.list":
      if (str(body["task_id"]) !== null) return { kind: "task", id: body["task_id"] as string };
      return str(body["project_id"]) === null ? "none" : { kind: "project", id: body["project_id"] as string };
    case "schedule.add": {
      const id = str((body["schedule"] as Record<string, unknown> | undefined)?.["task_id"]);
      return id === null ? null : { kind: "task", id };
    }
    case "schedule.cancel":
    case "schedule.retime":
      return str(body["schedule_id"]) === null ? null : { kind: "schedule", id: body["schedule_id"] as string };
    case "usage.query": {
      const filter = (body["filter"] ?? {}) as Record<string, unknown>;
      if (str(filter["task_id"]) !== null) return { kind: "task", id: filter["task_id"] as string };
      if (str(filter["project_id"]) !== null) return { kind: "project", id: filter["project_id"] as string };
      return null;
    }
    // KAI-161: host-wide reports span every project, so project-scoped devices cannot call them.
    case "report.schedules":
    case "report.list":
    case "report.get":
    case "report.generate":
    case "report.cancel":
    case "report.mark_read":
    case "report.schedule_set":
    case "report.schedule_delete":
      return null;
    default:
      if (CANVAS_KEYED.has(type)) {
        // A key alone makes kairosd search every task's canvases, so a scoped device names the task.
        const ref = str(body["task"]);
        return ref === null ? null : taskRef(ref);
      }
      return "none";
  }
}

export class RemoteProjectScope implements RemoteScope {
  readonly #resolver: ProjectResolver;
  /** Sessions this process has resolved, so the synchronous session.state push can be filtered. */
  readonly #sessionProjects = new Map<string, string | null>();

  constructor(resolver: ProjectResolver) {
    this.#resolver = resolver;
  }

  async #projects(refs: readonly Ref[]): Promise<(string | null)[]> {
    const out = await this.#resolver.projectsOf(refs);
    refs.forEach((ref, i) => {
      if (ref.kind === "session") this.#sessionProjects.set(ref.id, out[i] ?? null);
    });
    return out;
  }

  async request(grant: RemoteGrant, type: string, body: Record<string, unknown>): Promise<KspErr | null> {
    if (grant.project_scope === "all") return null;
    const target = targetOf(type, body);
    if (target === "none") return null;
    if (target === null) {
      // Without a named record a scoped device could reach every project (placement by cwd, usage totals).
      return kspError("E_INVALID_ARGUMENT", `${type} from a device paired for some projects must name its task${type === "usage.query" ? " or project in filter" : ""}`);
    }
    if (target.kind === "task_key") {
      const [project] = await this.#projects([target]);
      return inScope(grant, project ?? null) ? null : notFound("task");
    }
    const [project] = await this.#projects([target]);
    return inScope(grant, project ?? null) ? null : notFound(target.kind);
  }

  async result(grant: RemoteGrant, type: string, _body: Record<string, unknown>, result: object): Promise<object> {
    const r = result as Record<string, unknown>;
    switch (type) {
      case "session.list": {
        if (grant.project_scope === "all") return result;
        const sessions = (r["sessions"] as { session_id: string }[] | undefined) ?? [];
        const projects = await this.#projects(sessions.map((s) => ({ kind: "session", id: s.session_id })));
        return { ...r, sessions: sessions.filter((_s, i) => inScope(grant, projects[i] ?? null)) };
      }
      case "project.list":
        if (grant.project_scope === "all") return result;
        return { ...r, projects: ((r["projects"] as { project_id: string }[] | undefined) ?? []).filter((p) => inScope(grant, p.project_id)) };
      case "task.list":
        if (grant.project_scope === "all") return result;
        return { ...r, tasks: ((r["tasks"] as { project_id: string }[] | undefined) ?? []).filter((t) => inScope(grant, t.project_id)) };
      case "canvas.list": {
        if (grant.project_scope === "all") return result;
        const sessions = (r["sessions"] as { task_id: string }[] | undefined) ?? [];
        const projects = await this.#projects(sessions.map((s) => ({ kind: "task", id: s.task_id })));
        return { ...r, sessions: sessions.filter((_s, i) => inScope(grant, projects[i] ?? null)) };
      }
      case "schedule.list": {
        if (grant.project_scope === "all") return result;
        const keep = (row: { project_id: string | null }) => inScope(grant, row.project_id);
        return { ...r, ...(r["builds"] === undefined ? {} : { builds: (r["builds"] as { project_id: string | null }[]).filter(keep) }), schedules: ((r["schedules"] as { project_id: string }[] | undefined) ?? []).filter(keep), runs: ((r["runs"] as { project_id: string | null }[] | undefined) ?? []).filter(keep) };
      }
      case "qchat.get": {
        // KAI-186: the request named an in-scope task's chat. The other tabs' titles and the
        // Orchestrator's escalations and looking span every project, so a scoped device keeps only
        // the fixed Orchestrator tab (clients need one tab) and no escalations.
        if (grant.project_scope === "all") return result;
        const orchestrator = r["orchestrator"] as Record<string, unknown> | null | undefined;
        const tabs = ((r["tabs"] as { tab_id: string }[] | undefined) ?? []).filter((tab) => tab.tab_id === QCHAT_ORCHESTRATOR_TAB_ID);
        return { ...r, tabs, active_tab_id: QCHAT_ORCHESTRATOR_TAB_ID, ...(orchestrator == null ? {} : { orchestrator: { ...orchestrator, escalations: [], escalation_count: 0, looking: null, projects: [] } }) };
      }
      case "attention.list": {
        if (grant.project_scope === "all") return result;
        // Host-scoped records belong to no project, so a scoped device does not see them.
        const records = (r["records"] as { task_id: string | null }[] | undefined) ?? [];
        const projects = await this.#projects(records.map((a) => ({ kind: "task", id: a.task_id ?? "" })));
        return { ...r, records: records.filter((a, i) => a.task_id !== null && inScope(grant, projects[i] ?? null)) };
      }
      default:
        return result;
    }
  }

  event(grant: RemoteGrant, type: string, body: object): boolean {
    const b = body as Record<string, unknown>;
    if (type === "event") return typeof b["type"] === "string" && !ADMIN_EVENT.test(b["type"]);
    // KAI-306: a phone hears only about its own settings record.
    if (type === "settings.device.changed") return b["device_id"] === grant.device_id;
    if (grant.project_scope === "all") return true;
    if (type === "session.state") {
      const id = str(b["session_id"]);
      return id !== null && inScope(grant, this.#sessionProjects.get(id) ?? null);
    }
    return true;
  }

  /** The event.subscribe filter for one device: admin events never, others by their aggregate's project. */
  admit(grant: () => RemoteGrant | null): EventAdmit {
    return async (rows: readonly EventRow[]) => {
      const current = grant();
      const visible = rows.filter((row) => current !== null && !ADMIN_EVENT.test(row.type));
      if (current === null) return new Set();
      if (current.project_scope === "all") return new Set(visible.map((row) => row.seq));
      const known = visible.filter((row) => AGGREGATE_KINDS.has(row.aggregate_type));
      const projects = await this.#projects(known.map((row) => ({ kind: row.aggregate_type as RefKind, id: row.aggregate_id })));
      return new Set(known.filter((_row, i) => inScope(current, projects[i] ?? null)).map((row) => row.seq));
    };
  }
}

/** The resolver over storage, plus kairosd's in-memory Phase 0 sessions (spike-sessions.json). */
export function storageProjectResolver(storage: { query<T = unknown>(name: string, params?: unknown): Promise<T> }, phase0SessionTask: (sessionId: string) => string | null): ProjectResolver {
  return {
    async projectsOf(refs) {
      if (refs.length === 0) return [];
      // A Phase 0 session names its task in memory only; resolve it through the task.
      const mapped = refs.map((ref) => {
        if (ref.kind !== "session") return ref;
        const task = phase0SessionTask(ref.id);
        return task === null ? ref : { kind: "task" as const, id: task };
      });
      return storage.query<(string | null)[]>("remote.project_of", { refs: mapped });
    },
  };
}
