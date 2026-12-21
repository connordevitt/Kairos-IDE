// B2 layout (master plan M6, M6 section 8): the central context files under `<support>`.
// Creation only ever adds what is missing. It opens each file with an exclusive create, so it
// cannot overwrite a byte a person or an agent wrote.

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";
import { checkPath, MAX_WRITE_ATTEMPTS, withPathLock } from "../placement/pipeline.js";
import { renderContextJson, renderDashboardJson } from "./generated.js";

export type FileScope = "user" | "project" | "task";
export type FileKind = "data" | "plan" | "prd" | "agent-log" | "context" | "dashboard" | "evidence" | "canvas";
export type FileClass = "authored" | "generated";

/** M6 section 8 table: `context.json`, `dashboard.json` and `canvas/` files are generated. */
export const GENERATED_KINDS: readonly FileKind[] = ["context", "dashboard", "canvas"];

/** IDs become path segments, so they are checked before any path is built. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export class LayoutError extends Error {
  readonly code: "E_BAD_ID" | "E_UNSAFE_PATH" | "E_IO";
  constructor(code: LayoutError["code"], message: string) {
    super(message);
    this.name = "LayoutError";
    this.code = code;
  }
}

export function assertId(kind: string, id: string): void {
  if (typeof id !== "string" || !ID_PATTERN.test(id) || id === "." || id === "..") {
    throw new LayoutError("E_BAD_ID", `${kind} ID ${JSON.stringify(id)} is not a safe path segment`);
  }
}

export interface ProjectInput {
  projectId: string;
}

export interface TaskInput {
  taskId: string;
  projectId: string;
  title?: string;
}

export interface LayoutInput {
  projects: ProjectInput[];
  tasks: TaskInput[];
}

/** One expected file: its path under `<support>` (POSIX separators) and how it is classified. */
export interface LayoutEntry {
  path: string;
  scope: FileScope;
  ownerId: string | null;
  kind: FileKind;
  class: FileClass;
}

const entry = (path: string, scope: FileScope, ownerId: string | null, kind: FileKind): LayoutEntry => ({
  path,
  scope,
  ownerId,
  kind,
  class: GENERATED_KINDS.includes(kind) ? "generated" : "authored",
});

export function userEntries(): LayoutEntry[] {
  return [entry("user/data.md", "user", null, "data")];
}

export function projectEntries(projectId: string): LayoutEntry[] {
  assertId("project", projectId);
  const base = posix.join("projects", projectId);
  return [
    entry(posix.join(base, "plan.md"), "project", projectId, "plan"),
    entry(posix.join(base, "prd.md"), "project", projectId, "prd"),
    entry(posix.join(base, "data.md"), "project", projectId, "data"),
    entry(posix.join(base, "dashboard.json"), "project", projectId, "dashboard"),
  ];
}

export function taskEntries(taskId: string): LayoutEntry[] {
  assertId("task", taskId);
  const base = posix.join("tasks", taskId);
  return [
    entry(posix.join(base, "plan.md"), "task", taskId, "plan"),
    entry(posix.join(base, "data.md"), "task", taskId, "data"),
    entry(posix.join(base, "agent-log.md"), "task", taskId, "agent-log"),
    entry(posix.join(base, "context.json"), "task", taskId, "context"),
  ];
}

export function evidenceDirectory(taskId: string): string {
  assertId("task", taskId);
  return posix.join("tasks", taskId, "evidence");
}

/** Every file the layout expects for this input, in a stable order. */
export function expectedEntries(input: LayoutInput): LayoutEntry[] {
  return [
    ...userEntries(),
    ...input.projects.flatMap((project) => projectEntries(project.projectId)),
    ...input.tasks.flatMap((task) => taskEntries(task.taskId)),
  ];
}

/** Maps a path under `<support>` to its classification, or null when it is not a context file. */
export function classifyPath(relativePath: string): LayoutEntry | null {
  const parts = relativePath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  const [top, id, name, ...rest] = parts;
  if (top === "user" && id === "data.md" && parts.length === 2) {
    return entry(relativePath, "user", null, "data");
  }
  if (top === "projects" && id !== undefined && name !== undefined && rest.length === 0) {
    const kinds: Record<string, FileKind> = { "plan.md": "plan", "prd.md": "prd", "data.md": "data", "dashboard.json": "dashboard" };
    const kind = kinds[name];
    return kind ? entry(relativePath, "project", id, kind) : null;
  }
  if (top === "tasks" && id !== undefined && name !== undefined) {
    if (rest.length === 0) {
      const kinds: Record<string, FileKind> = {
        "plan.md": "plan",
        "data.md": "data",
        "agent-log.md": "agent-log",
        "context.json": "context",
      };
      const kind = kinds[name];
      return kind ? entry(relativePath, "task", id, kind) : null;
    }
    if (name === "evidence") {
      return entry(relativePath, "task", id, "evidence");
    }
    if (name === "canvas" && rest.length === 1 && rest[0]!.endsWith(".json")) {
      return entry(relativePath, "task", id, "canvas");
    }
  }
  return null;
}

/** Everything after the heading in the task plan `ensureLayout` seeds. */
const TASK_PLAN_SEED_BODY = "\n\n- **What:** \n- **Why:** \n- **How:** \n\n## Success criteria\n\n## Progress\n";
const TASK_PLAN = (task: TaskInput) => `# ${task.taskId}: ${task.title ?? "Untitled task"}${TASK_PLAN_SEED_BODY}`;

/**
 * True when `content` is still exactly the plan.md `ensureLayout` seeded for `taskId`. The seed's
 * heading carries the task title as it was at seeding (often the raw prompt title, renamed since),
 * so any one-line title matches; every other byte must equal the seed.
 */
export function isSeededTaskPlan(taskId: string, content: string): boolean {
  const head = `# ${taskId}: `;
  if (content.length < head.length + TASK_PLAN_SEED_BODY.length) return false;
  if (!content.startsWith(head) || !content.endsWith(TASK_PLAN_SEED_BODY)) return false;
  return !content.slice(head.length, content.length - TASK_PLAN_SEED_BODY.length).includes("\n");
}
const TASK_LOG = (taskId: string) =>
  `# ${taskId} agent log\n\nAppend-only decisions, configuration, progress, and evidence.\n`;
const PROJECT_PLAN = (projectId: string) => `# ${projectId}: project plan\n\n## Current focus\n`;
const PROJECT_PRD = (projectId: string) => `# ${projectId}: product requirements\n\n## Requirements\n`;

/**
 * True when `content` is still exactly what `ensureLayout` creates at `path` (relative to the scope
 * folder), so nobody has written anything there. File sync (M21 section 7) never lets such a starter
 * file replace a real one. The ID, key and title a starter file carries may be another Mac's or an
 * older one's, so any will do; every other byte must match.
 */
export function isSeedContent(scope: FileScope, path: string, content: string): boolean {
  if (path === "data.md") return content === "";
  if (scope === "user") return false;
  if (path === "dashboard.json" || path === "context.json") return isGeneratedSeed(scope, path, content);
  const id = /^# ([^\s:]+)(?::| agent log\n)/.exec(content)?.[1];
  if (id === undefined) return false;
  if (scope === "project") return (path === "plan.md" && content === PROJECT_PLAN(id)) || (path === "prd.md" && content === PROJECT_PRD(id));
  return (path === "plan.md" && isSeededTaskPlan(id, content)) || (path === "agent-log.md" && content === TASK_LOG(id));
}

/** A dashboard.json or context.json that renders back to the same bytes is Kairos's own output. */
function isGeneratedSeed(scope: FileScope, path: string, content: string): boolean {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (value === null || typeof value !== "object" || typeof value["project_id"] !== "string") return false;
  const projectId = value["project_id"];
  if (scope === "project" && path === "dashboard.json") {
    const tasks = value["tasks"];
    if (!Array.isArray(tasks) || !tasks.every((key) => typeof key === "string")) return false;
    return content === renderDashboardJson(projectId, (tasks as string[]).map((taskId) => ({ taskId, projectId })));
  }
  if (scope !== "task" || path !== "context.json" || typeof value["task_id"] !== "string") return false;
  const title = value["title"];
  return content === renderContextJson({ taskId: value["task_id"], projectId, ...(typeof title === "string" ? { title } : {}) });
}

/** Seed content for authored files. Scope data files start empty, as M6 section 7 `data.ensure` says. */
function seed(item: LayoutEntry, input: LayoutInput): string {
  if (item.kind === "data") {
    return "";
  }
  const task = item.scope === "task" ? input.tasks.find((candidate) => candidate.taskId === item.ownerId) : undefined;
  const project = item.scope === "project" ? input.projects.find((candidate) => candidate.projectId === item.ownerId) : undefined;
  switch (item.kind) {
    case "plan":
      return task ? TASK_PLAN(task) : PROJECT_PLAN(project!.projectId);
    case "prd":
      return PROJECT_PRD(project!.projectId);
    case "agent-log":
      return TASK_LOG(task!.taskId);
    case "context":
      return renderContextJson(task!);
    case "dashboard":
      return renderDashboardJson(project!.projectId, input.tasks.filter((candidate) => candidate.projectId === project!.projectId));
    default:
      return "";
  }
}

/** Content Kairos writes for a generated file, as a pure function of the layout input. */
export function renderGenerated(item: LayoutEntry, input: LayoutInput): string | null {
  if (item.class !== "generated") {
    return null;
  }
  if (item.kind === "context") {
    const task = input.tasks.find((candidate) => candidate.taskId === item.ownerId);
    return task ? renderContextJson(task) : null;
  }
  if (item.kind === "dashboard") {
    const project = input.projects.find((candidate) => candidate.projectId === item.ownerId);
    return project ? renderDashboardJson(project.projectId, input.tasks.filter((candidate) => candidate.projectId === project.projectId)) : null;
  }
  return null;
}

export interface EnsureResult {
  created: string[];
  existing: string[];
}

async function ensureDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new LayoutError("E_UNSAFE_PATH", `${path} is not a plain directory`);
  }
}

/** Creates one file only if absent. `wx` fails when anything, even a symlink, already holds the path. */
async function createIfAbsent(absolute: string, content: string): Promise<boolean> {
  try {
    const handle = await open(absolute, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw new LayoutError("E_IO", `cannot create ${absolute}: ${(error as Error).message}`);
  }
}

/**
 * Creates every missing directory and file for `input` under `support`. It never rewrites,
 * truncates, or re-permissions an existing file, so authored bytes stay exactly as written.
 * Paths in `skip` are left alone even when absent (see `ContextFiles.ensure`).
 */
export async function ensureLayout(support: string, input: LayoutInput, skip: ReadonlySet<string> = new Set()): Promise<EnsureResult> {
  const result: EnsureResult = { created: [], existing: [] };
  await ensureDirectory(support);
  for (const item of expectedEntries(input)) {
    if (skip.has(item.path)) {
      result.existing.push(item.path);
      continue;
    }
    const absolute = join(support, ...item.path.split("/"));
    await ensureDirectory(join(absolute, ".."));
    (await createIfAbsent(absolute, seed(item, input)) ? result.created : result.existing).push(item.path);
  }
  for (const task of input.tasks) {
    const evidence = join(support, ...evidenceDirectory(task.taskId).split("/"));
    await ensureDirectory(evidence);
  }
  return result;
}

/** What `fillTaskPlan` did: wrote an absent plan, replaced the unedited seed, or kept a plan someone wrote. */
export type TaskPlanWrite = "created" | "replaced_seed" | "kept";

async function readPlan(absolute: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new LayoutError("E_IO", `cannot read ${absolute}: ${(error as Error).message}`);
  }
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * KAI-104: writes a task's `plan.md` with `content` when nothing holds the path or the file is still
 * exactly the unedited seed `ensureLayout` wrote (`isSeededTaskPlan`). Any other plan is kept byte for
 * byte. The write follows M6 section 4.3: the per-path mutex, path checks (no symlink, regular file),
 * an owner-only temp file, a re-read of the target just before the swap, and an atomic link (absent)
 * or rename (seed). A file that changes under it is re-judged, up to `MAX_WRITE_ATTEMPTS` times.
 */
export async function fillTaskPlan(support: string, taskId: string, content: string): Promise<TaskPlanWrite> {
  const item = taskEntries(taskId).find((entry) => entry.kind === "plan")!;
  await ensureDirectory(support);
  const checked = await checkPath(support, item.path);
  if (!checked.ok) throw new LayoutError("E_UNSAFE_PATH", checked.reason);
  const target = checked.absolute;
  return withPathLock(target, async () => {
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt++) {
      const before = await readPlan(target);
      if (before !== null && !isSeededTaskPlan(taskId, before)) return "kept";
      const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
      try {
        const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        try {
          await handle.writeFile(content, "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (before === null) {
          try {
            await link(temp, target);
            return "created";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
            throw error;
          }
        }
        if ((await readPlan(target)) !== before) continue;
        await rename(temp, target);
        return "replaced_seed";
      } catch (error) {
        throw error instanceof LayoutError ? error : new LayoutError("E_IO", `cannot write ${target}: ${(error as Error).message}`);
      } finally {
        await rm(temp, { force: true });
      }
    }
    return "kept";
  });
}

/** Re-creates a missing generated file from its pure renderer. Returns false if anything holds the path. */
export async function regenerateIfMissing(support: string, item: LayoutEntry, input: LayoutInput): Promise<string | null> {
  const content = renderGenerated(item, input);
  if (content === null) {
    return null;
  }
  const absolute = join(support, ...item.path.split("/"));
  await ensureDirectory(join(absolute, ".."));
  return (await createIfAbsent(absolute, content)) ? content : null;
}
