// KAI-295: the task cleaner (Settings › Harness Configs › Task cleaner). The user presses a button;
// one tool-free model call per project reads the open tasks with their evidence (the prompt and the
// reply rules are in @kairos/domain/task-cleaner). Tasks it is sure about are archived through
// task.update, which only hides them and can be undone; doubtful ones wait in the report for the
// user's Archive or Keep.
//
// This file, not the model, decides what may be touched: never a pinned task, one with a pending
// schedule, one changed in the last hour, or one the user kept and nobody changed since. The last
// report and the kept tasks are in <support>/task-cleaner.json. Task text is never traced.
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OPEN_TASK_STATUSES, type AgentView, type TaskView } from "@kairos/domain";
import { CLEANER_LIMITS, CLEANER_SCHEMA, CLEANER_SYSTEM_PROMPT, cleanerMessage, cleanerText, cleanerVerdicts, commitsNaming, type CleanerTask } from "@kairos/domain/task-cleaner";
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure, type HandlerRegistry } from "../ksp/handlers.js";
import { callWithFallback, ProviderCooldowns } from "./fallback.js";
import { callModel, oneLine, type ModelRequest } from "./model-call.js";
import { cleanerModel, readCoreSettings } from "./settings.js";

export const CLEANER_FILE = "task-cleaner.json";
/** A whole queue at medium effort takes longer than the 30 s of the small calls; nobody's launch waits on it. */
export const CLEANER_TIMEOUT_MS = 5 * 60_000;
/** A task touched this recently is somebody's current work. */
export const CLEANER_SETTLE_MS = 60 * 60_000;
const PAGE = 500;
const LOG_TAIL_BYTES = 4_096;

export interface CleanerItem {
  task_id: string;
  key: string;
  title: string;
  project_name: string;
  /** archived: done, Undo is offered. ask: the user decides. */
  outcome: "archived" | "ask";
  reason: string;
}

export interface CleanerReport {
  running: boolean;
  started_at: string | null;
  finished_at: string | null;
  /** The model that answered last; another one than Settings names when its provider could not answer. */
  model: string | null;
  /** Open tasks the model read. */
  checked: number;
  /** Questions left out because the project had more than CLEANER_LIMITS.questions. */
  held_back: number;
  error: string | null;
  items: CleanerItem[];
}

interface State { report: CleanerReport; /** task_id to the task's updated_at when the user kept it. */ kept: Record<string, string> }

export interface CleanerOptions {
  support: string;
  identity: {
    projectsAfter(after: string | null, limit: number): Promise<{ project_id: string; name: string }[]>;
    tasksAfter(projectId: string | null, after: string | null, limit: number): Promise<TaskView[]>;
    task(taskId: string): Promise<(TaskView & { agents: AgentView[] }) | null>;
  };
  /** setup's receipted task.update. */
  mutate(type: string, body: Record<string, unknown>, role: "desktop" | "cli"): Promise<object>;
  /** The project's main branch as "YYYY-MM-DD subject" lines, newest first; [] without a repository. */
  commits(projectId: string): Promise<string[]>;
  /** The ids of tasks with a schedule that has yet to fire. */
  scheduled(projectId: string): Promise<ReadonlySet<string>>;
  newId(): string;
  env: Record<string, string | undefined>;
  trace(event: string, fields: object): void;
  recordUsage?: (event: import("@kairos/analytics").UsageEventInput) => void;
  cooldowns?: ProviderCooldowns;
  call?: (request: ModelRequest) => Promise<Record<string, unknown>>;
  now?: () => number;
}

export interface TaskCleaner {
  /** Starts a run unless one is running; answers the report at once. */
  run(): CleanerReport;
  report(): Promise<CleanerReport>;
  /** The user's answer: archive these tasks, or keep them (which undoes an archive). Only tasks in the report. */
  decide(taskIds: readonly string[], archive: boolean, role: "desktop" | "cli"): Promise<CleanerReport>;
  /** Resolves when the run in progress ends (tests). */
  settled(): Promise<void>;
}

const EMPTY: CleanerReport = { running: false, started_at: null, finished_at: null, model: null, checked: 0, held_back: 0, error: null, items: [] };
const OPEN = new Set<string>(OPEN_TASK_STATUSES);
const messageOf = (error: unknown): string => oneLine(error instanceof KspFailure ? error.error.message : String((error as Error)?.message ?? error), 300);

function load(path: string): State {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<State>;
    // A run that a restart cut off is over.
    return { report: { ...EMPTY, ...raw.report, running: false }, kept: raw.kept ?? {} };
  } catch {
    return { report: { ...EMPTY }, kept: {} }; // missing or unreadable: the next run writes it again
  }
}

/** The last lines of the task's agent log, or "" for a log that holds only its heading. */
async function logEnd(support: string, key: string): Promise<string> {
  let file;
  try { file = await open(join(support, "tasks", key, "agent-log.md"), "r"); } catch { return ""; }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - LOG_TAIL_BYTES);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start);
    const text = buffer.subarray(0, bytesRead).toString("utf8").replace(/^# .*\n+Append-only .*\n?/, "").replace(/\s+/g, " ").trim();
    return text.length <= CLEANER_LIMITS.log ? text : `…${text.slice(-CLEANER_LIMITS.log)}`.toWellFormed();
  } catch { return ""; } finally { await file.close(); }
}

export function createTaskCleaner(options: CleanerOptions): TaskCleaner {
  const { identity, trace } = options;
  const now = options.now ?? Date.now;
  const path = join(options.support, CLEANER_FILE);
  const state = load(path);
  const cooldowns = options.cooldowns ?? new ProviderCooldowns(now);
  let job: Promise<void> = Promise.resolve();
  const ask = options.call ?? ((request: ModelRequest) => callModel(request, { env: options.env, timeoutMs: CLEANER_TIMEOUT_MS, recordCopilotUsage: (rows) => {
    for (const row of rows) options.recordUsage?.({ id: options.newId(), ts: now(), source: "core_agents", component: "provider_usage",
      provider: "copilot", model: row.model, task_id: null, run_id: null, scope: "provider", characters: 0, ...row.counts });
  } }));

  function save(): void {
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      trace("core.state_write_failed", { file: CLEANER_FILE, message: messageOf(error) });
    }
  }

  async function pages<T>(page: (after: string | null) => Promise<T[]>, id: (row: T) => string): Promise<T[]> {
    const out: T[] = [];
    for (let after: string | null = null; ;) {
      const rows = await page(after);
      out.push(...rows);
      if (rows.length < PAGE) return out;
      after = id(rows[rows.length - 1]!);
    }
  }

  /** Sets the archive flag. With `revision`, null when the task changed since that revision was read. */
  async function setArchived(taskId: string, archived: boolean, role: "desktop" | "cli", revision?: number): Promise<TaskView | null> {
    for (let attempt = 0; ; attempt++) {
      const task = await identity.task(taskId);
      if (task === null || task.archived === archived) return task;
      if (revision !== undefined && task.revision !== revision) return null;
      try {
        await options.mutate("task.update", { command_id: options.newId(), task_id: taskId, expected_revision: task.revision, archived }, role);
        return await identity.task(taskId);
      } catch (error) {
        const code = (error as { error?: { code?: string } }).error?.code ?? (error as { code?: string }).code;
        if (code !== "E_REVISION_CONFLICT" || attempt === 1) throw error;
      }
    }
  }

  async function cleanProject(project: { project_id: string; name: string }): Promise<void> {
    const all = await pages((after) => identity.tasksAfter(project.project_id, after, PAGE), (t) => t.task_id);
    const at = now();
    const candidates = all.filter((t) => OPEN.has(t.status) && !t.archived && !t.pinned && at - Date.parse(t.updated_at) >= CLEANER_SETTLE_MS && state.kept[t.task_id] !== t.updated_at);
    if (candidates.length === 0) return;
    const scheduled = await options.scheduled(project.project_id);
    const tasks = candidates.filter((t) => !scheduled.has(t.task_id));
    if (tasks.length === 0) return;
    const commits = await options.commits(project.project_id).catch((error: unknown) => { trace("core.cleaner_commits_failed", { project_id: project.project_id, message: messageOf(error) }); return []; });
    const finished = all.filter((t) => t.status === "resolved").sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, CLEANER_LIMITS.finished).map((t) => ({ id: t.key, title: t.title }));
    const questions: CleanerItem[] = [];
    for (let i = 0; i < tasks.length; i += CLEANER_LIMITS.tasks) {
      const started = now();
      const batch = tasks.slice(i, i + CLEANER_LIMITS.tasks);
      const seen: CleanerTask[] = [];
      for (const t of batch) {
        const agents = (await identity.task(t.task_id))?.agents ?? [];
        seen.push({
          id: t.key, title: t.title, summary: cleanerText(t.summary ?? "", CLEANER_LIMITS.summary), status: t.status, priority: t.priority,
          created: t.created_at.slice(0, 10), changed: t.updated_at.slice(0, 10),
          agents: agents.length, running_agents: agents.filter((a) => a.runtime !== null).length, completed_agents: agents.filter((a) => a.resolution === "completed").length,
          commits: commitsNaming(t.key, commits).slice(0, CLEANER_LIMITS.taskCommits).map((c) => cleanerText(c, 160)), log_end: await logEnd(options.support, t.key),
        });
      }
      const settings = readCoreSettings(options.support);
      const { answer, model } = await callWithFallback({
        settings: cleanerModel(settings), schema: CLEANER_SCHEMA, systemPrompt: CLEANER_SYSTEM_PROMPT,
        message: cleanerMessage({ today: new Date(now()).toISOString().slice(0, 10), project: project.name, tasks: seen, finished, recent_commits: commits.slice(0, CLEANER_LIMITS.commits).map((c) => cleanerText(c, 120)) }),
      }, ask, { order: settings["models.provider_order"], cooldowns, trace });
      state.report.model = model.model;
      state.report.checked += batch.length;
      const verdicts = cleanerVerdicts(answer, seen);
      let archived = 0;
      for (const v of verdicts) {
        const task = batch.find((t) => t.key === v.id)!;
        const item = { task_id: task.task_id, key: task.key, title: task.title, project_name: project.name, reason: v.reason };
        if (v.verdict === "ask") { questions.push({ ...item, outcome: "ask" }); continue; }
        // An agent launched, or somebody edited the task, while the model read: leave it for the next run.
        const fresh = await identity.task(task.task_id);
        if (fresh === null || fresh.agents.some((a) => a.runtime !== null)) continue;
        if ((await setArchived(task.task_id, true, "desktop", task.revision)) === null) continue;
        state.report.items.push({ ...item, outcome: "archived" });
        archived += 1;
        save(); // each archive is in the report, with its Undo, before the next one
      }
      trace("core.cleaner", { project_id: project.project_id, provider: model.provider, model: model.model, tasks: batch.length, archived, asked: verdicts.filter((v) => v.verdict === "ask").length, ms: now() - started });
    }
    state.report.items.push(...questions.slice(0, CLEANER_LIMITS.questions));
    state.report.held_back += Math.max(0, questions.length - CLEANER_LIMITS.questions);
  }

  async function clean(): Promise<void> {
    try {
      for (const project of await pages((after) => identity.projectsAfter(after, PAGE), (p) => p.project_id)) {
        try {
          await cleanProject(project);
        } catch (error) {
          // One project's failure does not stop the others; the report names the first.
          state.report.error ??= `${project.name}: ${messageOf(error)}`;
          trace("core.cleaner_failed", { project_id: project.project_id, message: messageOf(error) });
        }
        save();
      }
    } catch (error) {
      state.report.error ??= messageOf(error);
    }
    state.report.running = false;
    state.report.finished_at = new Date(now()).toISOString();
    save();
  }

  return {
    run() {
      if (!state.report.running) {
        state.report = { ...EMPTY, running: true, started_at: new Date(now()).toISOString(), items: [] };
        save();
        job = clean();
      }
      return state.report;
    },
    async report() {
      if (state.report.running) return state.report;
      // A task the user closed, archived, or brought back elsewhere needs no line here any more.
      const items: CleanerItem[] = [];
      for (const item of state.report.items) {
        const task = await identity.task(item.task_id);
        if (task !== null && (item.outcome === "archived" ? task.archived : !task.archived && OPEN.has(task.status))) items.push(item);
      }
      return { ...state.report, items };
    },
    async decide(taskIds, archive, role) {
      for (const id of taskIds) {
        const item = state.report.items.find((i) => i.task_id === id);
        if (item === undefined) return failWith(kspError("E_NOT_FOUND", "that task is not in the task cleaner's report", { task_id: id }));
        const task = await setArchived(id, archive, role);
        if (archive && task !== null) {
          item.outcome = "archived";
        } else {
          if (task !== null) state.kept[id] = task.updated_at;
          state.report.items = state.report.items.filter((i) => i !== item);
        }
        save();
      }
      return this.report();
    },
    settled: () => job,
  };
}

/** `cleaner.run`, `cleaner.report`, and `cleaner.decide`: the desktop's Settings and the CLI role only. */
export function registerTaskCleaner(handlers: HandlerRegistry, cleaner: () => Promise<TaskCleaner>): void {
  const role = (request: { readonly: boolean; role: string }, type: string): "desktop" | "cli" => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", `${type} requires a compatible writable connection`));
    return request.role === "cli" ? "cli" : "desktop";
  };
  handlers.register("cleaner.report", async () => (await cleaner()).report());
  handlers.register("cleaner.run", async (request) => {
    role(request, "cleaner.run");
    return (await cleaner()).run();
  });
  handlers.register("cleaner.decide", async (request, body) => (await cleaner()).decide(body["task_ids"] as string[], body["archive"] as boolean, role(request, "cleaner.decide")));
}
