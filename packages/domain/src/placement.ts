// Agent placement (plan.md "Focus Queue-style agent placement and Git lifecycle", KAI-088;
// M8 section 3.6). A launch may omit its task: placement names the project from the working
// directory's repository and the task from a resumed session, an explicit ID, a ticket in the
// prompt, or a new `<PREFIX>-NNN` task made from the prompt.
//
// kairosd runs the Git reads first (they cannot run in a storage transaction) and hands their
// results in as facts. `decidePlacement` is the pure rule; the `placement.resolve` handler reads
// rows, asks it, and writes the inbox project and the new task in one receipted transaction, so
// a retry with the same command_id replays the same placement and never creates a second task.
import { refuse } from "./errors.js";
import { isAbsolutePath, isId } from "./ids.js";
import { taskView, type TaskView } from "./identity.js";
import { OPEN_TASK_STATUSES, taskTransition } from "./states.js";
import { nextProjectTaskKey, taskRowByKey, taskRowsByKeys } from "./task-keys.js";
import type { DomainQueryDb, DomainTx } from "./tx.js";

export const PLACEMENT_STATUSES = ["placed", "project-inbox", "blocked-conflict"] as const;
export type PlacementStatus = (typeof PLACEMENT_STATUSES)[number];

/**
 * Why placement answered as it did. `placed` carries how the task was found; `project-inbox`
 * carries why nothing can launch yet; `blocked-conflict` carries which conflict stopped it.
 */
export const PLACEMENT_REASONS = {
  "session-match": "placed",
  "explicit-task": "placed",
  "prompt-ticket": "placed",
  // KAI-152: the task matching strategy (Settings) chose an open task of the project for the prompt.
  "matched-task": "placed",
  "created-task": "placed",
  "no-repository": "project-inbox",
  "unregistered-repository": "project-inbox",
  "no-task": "project-inbox",
  ambiguous: "blocked-conflict",
  conflicting: "blocked-conflict",
} as const satisfies Record<string, PlacementStatus>;
export type PlacementReason = keyof typeof PLACEMENT_REASONS;

/** The inbox project, where unplaceable work waits: since KAI-187 the built-in All project. */
export const INBOX_PROJECT_NAME = APP_PROJECT_NAME;

/** What kairosd learned from Git about the working directory, every path a realpath. */
export interface CwdRepository {
  toplevel: string;
  common_dir: string;
  /** `remote.origin.url` as Git printed it, or null. */
  origin: string | null;
}

export interface PlacementInput {
  cwd: string;
  /**
   * KAI-099 (I3): the project the caller selected, or null. When set, placement stays inside it:
   * a task of another project, or a checkout only other projects use, answers `blocked-conflict`.
   * KAI-323: a checkout the selected project uses places there, however many other projects share it.
   */
  project_id: string | null;
  /** KAI-099 (N2): the caller sent `cwd` itself; with `project_id`, the cwd must be that project's. */
  cwd_given: boolean;
  /** Explicit task: a task_id or a task key (keys match ignoring case). */
  task: string | null;
  provider_session_id: string | null;
  prompt: string;
  create: boolean;
  cwd_repository: CwdRepository | null;
  /** `remote.origin.url` of each registered repository's primary checkout, by repository_id. */
  repository_origins: Record<string, string | null>;
  /**
   * KAI-152: the open task kairosd's task matcher chose for this prompt (a task_id), or null. It is
   * used only when nothing else names a task, and only while that task is still open in the project
   * placement would create the task in; otherwise placement creates the task as before.
   */
  matched_task: string | null;
  /**
   * KAI-327 (M8 section 3.6 step 6): the launch names a plain folder (`cwd`) for a folder
   * workspace. Placement stays in `project_id`, finds or creates the task as usual, and matches
   * no repository. Requires `project_id`.
   */
  folder?: boolean;
}

export interface PlacementRepository {
  repository_id: string;
  primary_path: string;
  common_dir: string;
  integration_ref: string;
  remote: string | null;
}

export interface PlacementDecision {
  status: PlacementStatus;
  /** KAI-099 (N1): the realpath placement ran from, so a replay writes the same record cwd. */
  cwd?: string;
  reason: PlacementReason;
  message: string;
  remediation: string | null;
  project: { project_id: string; name: string; task_prefix: string; inbox: boolean; created: boolean } | null;
  /** Projects the working directory matched when the answer is `ambiguous` (no project was selected). */
  candidates: string[];
  task: (TaskView & { created: boolean }) | null;
  agent_id: string | null;
  repository: PlacementRepository | null;
  workspace: { workspace_id: string; path: string; branch: string | null; state: string } | null;
}

// ---------------------------------------------------------------- pure helpers

export { normalizeRemote } from "./project-rules.js";
import { APP_PROJECT_ID, APP_PROJECT_NAME, normalizeRemote } from "./project-rules.js";

/**
 * A project's task prefix: its stored `projects.task_prefix` when set (migration 0013, the
 * project wizard, KAI-110 lane 3), else Focus Queue's suggested prefix: the name's first three
 * letters or digits, uppercase, starting with a letter.
 */
export function taskPrefixFor(name: string, stored: string | null = null): string {
  if (stored !== null && /^[A-Z]{2,5}$/.test(stored)) return stored;
  const letters = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const start = letters.search(/[A-Z]/);
  const prefix = start < 0 ? "" : letters.slice(start, start + 3);
  return /^[A-Z][A-Z0-9]{1,4}$/.test(prefix) ? prefix : "TSK";
}

/** Ticket-shaped tokens in a prompt (`KAI-088`), uppercase, distinct, in order. */
export function promptTickets(prompt: string): string[] {
  const found = prompt.match(/(?<![A-Za-z0-9_-])[A-Z][A-Z0-9]{1,9}-\d{1,6}(?![A-Za-z0-9_-])/g) ?? [];
  return [...new Set(found.map((t) => t.toUpperCase()))];
}

/** A task title from the prompt's first nonblank line, at most 80 characters, cut at a word. */
export function titleFromPrompt(prompt: string): string {
  const line = prompt.split(/\r?\n/).map((l) => l.replace(/\s+/g, " ").trim()).find((l) => l.length > 0) ?? "";
  if (line.length <= 80) return line;
  const cut = line.slice(0, 80);
  const space = cut.lastIndexOf(" ");
  return `${(space >= 40 ? cut.slice(0, space) : cut).replace(/[\s.,;:-]+$/, "")}…`;
}

/** The next `<PREFIX>-NNN` key over every task key in the install (keys are unique per install). */
export function nextTaskKey(prefix: string, keys: readonly string[]): string {
  const head = `${prefix}-`;
  let last = 0;
  for (const key of keys) {
    const upper = key.toUpperCase();
    if (!upper.startsWith(head)) continue;
    const rest = upper.slice(head.length);
    if (/^\d{1,9}$/.test(rest)) last = Math.max(last, Number.parseInt(rest, 10));
  }
  return `${prefix}-${String(last + 1).padStart(3, "0")}`;
}

// ---------------------------------------------------------------- the rule

interface ProjectFacts {
  project_id: string;
  name: string;
  /** Migration 0013 (KAI-110 lane 3): the stored prefix, or null. */
  task_prefix?: string | null;
  repositories: PlacementRepository[];
}

export interface PlacementFacts {
  input: PlacementInput;
  projects: ProjectFacts[];
  /** The task found by session, explicit ID or prompt ticket, with how it was found. */
  found: { task: TaskView; via: "session-match" | "explicit-task" | "prompt-ticket" | "matched-task"; agent_id: string | null } | null;
}

/** What the rule decided, before the handler writes. `create` names the task to make, if any. */
export interface PlacementPlan {
  status: PlacementStatus;
  reason: PlacementReason;
  project: ProjectFacts | "inbox" | null;
  candidates: string[];
  repository: PlacementRepository | null;
  create: { title: string } | null;
  /** KAI-099 (I3): the other projects that a project-scoped placement collided with. */
  conflict?: { selected: string; others: string[]; via: "task" | "checkout" };
}

function matches(repo: PlacementRepository, cwd: CwdRepository | null): "common-dir" | "origin" | null {
  if (cwd === null) return null;
  if (repo.common_dir === cwd.common_dir) return "common-dir";
  const theirs = normalizeRemote(repo.remote);
  return theirs !== null && theirs === normalizeRemote(cwd.origin) ? "origin" : null;
}

/** The repository of `project` the working directory belongs to; a common-dir match beats an origin match. */
function matchingRepository(project: ProjectFacts, cwd: CwdRepository | null): PlacementRepository | null {
  let byOrigin: PlacementRepository | null = null;
  for (const repo of project.repositories) {
    const how = matches(repo, cwd);
    if (how === "common-dir") return repo;
    if (how === "origin" && byOrigin === null) byOrigin = repo;
  }
  return byOrigin;
}

/** M8 section 3.6's placement rule. Pure: the same facts always give the same plan. */
export function decidePlacement(facts: PlacementFacts): PlacementPlan {
  const { input } = facts;
  const cwd = input.cwd_repository;
  const noRepo: PlacementReason = cwd === null ? "no-repository" : "unregistered-repository";
  // KAI-099 (I3): a selected project scopes the whole rule; nothing routes outside it.
  const selectedId = input.project_id ?? null;
  const scope = selectedId === null ? null : (facts.projects.find((p) => p.project_id === selectedId) ?? null);
  if (selectedId !== null && scope === null) throw new Error("the selected project is missing");
  if (facts.found !== null) {
    const project = facts.projects.find((p) => p.project_id === facts.found!.task.project_id);
    if (project === undefined) throw new Error("the found task's project is missing");
    if (scope !== null && project.project_id !== scope.project_id) {
      return { status: "blocked-conflict", reason: "conflicting", project: scope, candidates: [], repository: null, create: null, conflict: { selected: scope.name, others: [project.name], via: "task" } };
    }
    // KAI-327: a folder launch joins the found task of its project without a repository.
    if (input.folder === true) return { status: "placed", reason: facts.found.via, project, candidates: [], repository: null, create: null };
    if (project.repositories.length === 0) return { status: "project-inbox", reason: "no-repository", project, candidates: [], repository: null, create: null };
    const repo = matchingRepository(project, cwd);
    if (repo === null) return { status: "blocked-conflict", reason: "conflicting", project, candidates: [], repository: null, create: null };
    return { status: "placed", reason: facts.found.via, project, candidates: [], repository: repo, create: null };
  }
  const prompt = input.prompt.trim();
  const create = input.create && prompt.length > 0 ? { title: titleFromPrompt(prompt) } : null;
  if (input.folder === true && scope !== null) {
    // KAI-327: a folder launch needs no repository match; the task is the selected project's.
    return create === null
      ? { status: "project-inbox", reason: "no-task", project: scope, candidates: [], repository: null, create: null }
      : { status: "placed", reason: "created-task", project: scope, candidates: [], repository: null, create };
  }
  const hits = facts.projects.flatMap((p) => {
    const repo = matchingRepository(p, cwd);
    return repo === null ? [] : [{ project: p, repo }];
  });
  // KAI-323: the selection settles which project a shared checkout means, so other matches don't count.
  const own = scope === null ? undefined : hits.find((h) => h.project.project_id === scope.project_id);
  if (scope !== null && own === undefined) {
    // The selected project's own checkout should match it; anything else never routes to the inbox.
    if (hits.length === 0) return { status: "project-inbox", reason: noRepo, project: scope, candidates: [], repository: null, create: null };
    const others = hits.map((h) => h.project.name).sort();
    return { status: "blocked-conflict", reason: "conflicting", project: scope, candidates: [], repository: null, create: null, conflict: { selected: scope.name, others, via: "checkout" } };
  }
  if (own === undefined && hits.length > 1) {
    return { status: "blocked-conflict", reason: "ambiguous", project: null, candidates: hits.map((h) => h.project.project_id).sort(), repository: null, create: null };
  }
  if (hits.length === 0) return { status: "project-inbox", reason: noRepo, project: "inbox", candidates: [], repository: null, create };
  const hit = own ?? hits[0]!;
  if (create === null) return { status: "project-inbox", reason: "no-task", project: hit.project, candidates: [], repository: hit.repo, create: null };
  return { status: "placed", reason: "created-task", project: hit.project, candidates: [], repository: hit.repo, create };
}

const MESSAGES: Record<PlacementReason, { message: string; remediation: string | null }> = {
  "session-match": { message: "The resumed provider session names the task.", remediation: null },
  "explicit-task": { message: "The task was named explicitly.", remediation: null },
  "prompt-ticket": { message: "The prompt names exactly one existing task.", remediation: null },
  "matched-task": { message: "Task matching found an open task for the prompt.", remediation: null },
  "created-task": { message: "A new task was created from the prompt.", remediation: null },
  "no-repository": {
    message: "The working directory is not in a Git repository the task's project uses, so the work waits in the Other project.",
    remediation: "Run the launch from a checkout of a registered repository, or register one with: kairos project add-repository <project_id> --path <dir>.",
  },
  "unregistered-repository": {
    message: "The working directory's repository belongs to no project, so the work waits in the Other project.",
    remediation: "Register it with: kairos project add-repository <project_id> --path <dir>, then launch again.",
  },
  "no-task": {
    message: "Project identified. Waiting for a task objective.",
    remediation: "Pass --task <id>, name a task key in the prompt, or give a prompt and allow task creation.",
  },
  ambiguous: {
    message: "The working directory matches more than one project.",
    remediation: "Choose the task explicitly with --task <id> before writing.",
  },
  conflicting: {
    message: "The task and the working directory identify different projects.",
    remediation: "Open a checkout of the task's repository and launch from there.",
  },
};

/** KAI-099 (I3): a project-scoped conflict names the selected project and the others. */
function conflictText(conflict: NonNullable<PlacementPlan["conflict"]>): { message: string; remediation: string } {
  const what = conflict.via === "task" ? "the named task belongs to" : "the working directory belongs to";
  return {
    message: `The selected project is ${conflict.selected}, but ${what} ${conflict.others.join(" and ")}.`,
    remediation: `Pick ${conflict.others.join(" or ")} as the project, or name a task of ${conflict.selected}.`,
  };
}

// ---------------------------------------------------------------- reads

type RepoRow = { project_id: string; id: string; primary_path: string; common_dir: string; integration_ref: string };

function projectFacts(db: Pick<DomainQueryDb, "all">, origins: Record<string, string | null>): ProjectFacts[] {
  const projects = db.all("SELECT id, name, task_prefix FROM projects WHERE state = 'active' ORDER BY id") as { id: string; name: string; task_prefix: string | null }[];
  const repos = db.all(
    "SELECT pr.project_id, r.id, r.primary_path, r.common_dir, r.integration_ref FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id ORDER BY r.id",
  ) as RepoRow[];
  return projects.map((p) => ({
    project_id: p.id,
    name: p.name,
    task_prefix: p.task_prefix,
    repositories: repos
      .filter((r) => r.project_id === p.id)
      .map((r) => ({ repository_id: r.id, primary_path: r.primary_path, common_dir: r.common_dir, integration_ref: r.integration_ref, remote: origins[r.id] ?? null })),
  }));
}

function findTask(db: Pick<DomainQueryDb, "get" | "all">, input: PlacementInput): PlacementFacts["found"] {
  if (input.provider_session_id !== null) {
    const agent = db.get(
      "SELECT a.id AS agent_id, t.* FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.provider_session_id = ? ORDER BY a.updated_at DESC, a.id DESC LIMIT 1",
      input.provider_session_id,
    ) as (Parameters<typeof taskView>[0] & { agent_id: string }) | undefined;
    if (agent !== undefined) return { task: taskView(agent), via: "session-match", agent_id: agent.agent_id };
  }
  if (input.task !== null) {
    // KAI-156: a former key (task_key_aliases) names the same task as its current key.
    const row = (isId(input.task)
      ? db.get("SELECT * FROM tasks WHERE id = ?", input.task)
      : taskRowByKey(db, input.task)) as Parameters<typeof taskView>[0] | undefined;
    if (row === undefined) return refuse("E_NOT_FOUND", "no task with that task_id or key", { task: input.task });
    return { task: taskView(row), via: "explicit-task", agent_id: null };
  }
  const tickets = promptTickets(input.prompt);
  if (tickets.length > 0) {
    // KAI-099 (P1): a prompt joins open tasks only; naming a closed one makes a new task.
    // KAI-156: a ticket may be a former key; the task counts once whichever key the prompt used.
    const rows = taskRowsByKeys<Parameters<typeof taskView>[0]>(db, tickets, `t.status IN (${OPEN_TASK_STATUSES.map(() => "?").join(", ")})`, ...OPEN_TASK_STATUSES);
    if (rows.length === 1) return { task: taskView(rows[0]!), via: "prompt-ticket", agent_id: null };
  }
  return null;
}

/** KAI-152: the matcher's task, when it is still open; the project check runs in resolvePlacement. */
function matchedTask(db: Pick<DomainQueryDb, "get">, input: PlacementInput): TaskView | null {
  if (input.matched_task == null) return null;
  const row = db.get(
    `SELECT * FROM tasks WHERE id = ? AND archived = 0 AND status IN (${OPEN_TASK_STATUSES.map(() => "?").join(", ")})`,
    input.matched_task, ...OPEN_TASK_STATUSES,
  ) as Parameters<typeof taskView>[0] | undefined;
  return row === undefined ? null : taskView(row);
}

/** The workspace an agent holds, or the Kairos workspace the working directory is. */
function workspaceFor(db: Pick<DomainQueryDb, "get">, agentId: string | null, cwd: CwdRepository | null, taskId: string | null): { workspace: PlacementDecision["workspace"]; agent_id: string | null } {
  type Row = { id: string; immutable_path: string; branch: string | null; state: string; agent_id: string | null; task_id: string | null };
  const view = (row: Row | undefined) => (row === undefined ? null : { workspace_id: row.id, path: row.immutable_path, branch: row.branch, state: row.state });
  if (agentId !== null) {
    const row = db.get(
      "SELECT w.id, w.immutable_path, w.branch, w.state, wa.agent_id, w.task_id FROM workspace_assignments wa JOIN workspaces w ON w.id = wa.workspace_id WHERE wa.agent_id = ?",
      agentId,
    ) as Row | undefined;
    return { workspace: view(row), agent_id: agentId };
  }
  if (cwd === null || taskId === null) return { workspace: null, agent_id: null };
  // A launch from inside an agent's own worktree resumes that agent (M9: one immutable assignment).
  const row = db.get(
    "SELECT w.id, w.immutable_path, w.branch, w.state, wa.agent_id, w.task_id FROM workspaces w LEFT JOIN workspace_assignments wa ON wa.workspace_id = w.id WHERE w.kind = 'linked' AND w.immutable_path = ? AND w.task_id = ?",
    cwd.toplevel,
    taskId,
  ) as Row | undefined;
  return { workspace: view(row), agent_id: row?.agent_id ?? null };
}

// ---------------------------------------------------------------- input checks

function inputOf(raw: unknown): PlacementInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  const args = raw as Record<string, unknown>;
  const str = (field: string, max: number, nullable: boolean): string | null => {
    const v = args[field];
    if ((v === undefined || v === null) && nullable) return null;
    if (typeof v !== "string" || v.length > max || (nullable && v.trim().length === 0)) return refuse("E_INVALID_ARGUMENT", `${field} must be a string of at most ${max} characters`, { field });
    return v;
  };
  const cwd = str("cwd", 4096, false)!;
  if (!isAbsolutePath(cwd)) refuse("E_INVALID_ARGUMENT", "cwd must be absolute", { field: "cwd" });
  const repoRaw = args["cwd_repository"];
  let repo: CwdRepository | null = null;
  if (repoRaw !== null && repoRaw !== undefined) {
    const r = repoRaw as Record<string, unknown>;
    if (typeof r["toplevel"] !== "string" || typeof r["common_dir"] !== "string" || (r["origin"] !== null && typeof r["origin"] !== "string")) {
      refuse("E_INVALID_ARGUMENT", "cwd_repository must name toplevel, common_dir and origin", { field: "cwd_repository" });
    }
    repo = { toplevel: r["toplevel"] as string, common_dir: r["common_dir"] as string, origin: (r["origin"] as string | null) ?? null };
  }
  const origins = (args["repository_origins"] ?? {}) as Record<string, unknown>;
  if (typeof origins !== "object" || origins === null || Object.values(origins).some((v) => v !== null && typeof v !== "string")) {
    refuse("E_INVALID_ARGUMENT", "repository_origins must map repository IDs to strings or null", { field: "repository_origins" });
  }
  if (args["create"] !== undefined && typeof args["create"] !== "boolean") refuse("E_INVALID_ARGUMENT", "create must be a boolean", { field: "create" });
  const projectId = args["project_id"] ?? null;
  if (projectId !== null && !isId(projectId)) refuse("E_INVALID_ARGUMENT", "project_id must be a project ID", { field: "project_id" });
  if (args["cwd_given"] !== undefined && typeof args["cwd_given"] !== "boolean") refuse("E_INVALID_ARGUMENT", "cwd_given must be a boolean", { field: "cwd_given" });
  const matched = args["matched_task"] ?? null;
  if (matched !== null && !isId(matched)) refuse("E_INVALID_ARGUMENT", "matched_task must be a task ID", { field: "matched_task" });
  if (args["folder"] !== undefined && typeof args["folder"] !== "boolean") refuse("E_INVALID_ARGUMENT", "folder must be a boolean", { field: "folder" });
  if (args["folder"] === true && projectId === null) refuse("E_INVALID_ARGUMENT", "a folder placement needs project_id", { field: "project_id" });
  return {
    ...(args["folder"] === true ? { folder: true } : {}),
    cwd,
    project_id: projectId as string | null,
    // A body without project_id always named its cwd; only a project-named placement derives one.
    cwd_given: projectId === null || args["cwd_given"] === true,
    task: str("task", 64, true),
    provider_session_id: str("provider_session_id", 256, true),
    prompt: str("prompt", 65_536, false) ?? "",
    create: args["create"] !== false,
    cwd_repository: repo,
    repository_origins: origins as Record<string, string | null>,
    matched_task: matched as string | null,
  };
}

// ---------------------------------------------------------------- the handler

// KAI-187: the inbox is the built-in All project (migration 0023), so unplaceable work waits in
// the app-scope project instead of an auto-created "Other". The insert only covers a database that
// somehow lacks the row; migration 0023 makes it on every install.
function ensureInbox(tx: DomainTx): { project_id: string; name: string; task_prefix: string | null; created: boolean } {
  const existing = tx.get("SELECT name, task_prefix FROM projects WHERE id = ?", APP_PROJECT_ID) as { name: string; task_prefix: string | null } | undefined;
  if (existing !== undefined) return { project_id: APP_PROJECT_ID, name: existing.name, task_prefix: existing.task_prefix, created: false };
  tx.run("INSERT INTO projects (id, name, settings_scope, created_at) VALUES (?, ?, 'app', ?)", APP_PROJECT_ID, INBOX_PROJECT_NAME, tx.now());
  tx.appendEvent("project.created", { type: "project", id: APP_PROJECT_ID }, { project_id: APP_PROJECT_ID, name: INBOX_PROJECT_NAME, settings_scope: "app", inbox: true });
  return { project_id: APP_PROJECT_ID, name: INBOX_PROJECT_NAME, task_prefix: null, created: true };
}

function createPlacedTask(tx: DomainTx, projectId: string, prefix: string, title: string): TaskView {
  // KAI-156: numbering continues across a prefix change and skips former keys.
  const key = nextProjectTaskKey(tx, projectId, prefix);
  const status = taskTransition(null, { kind: "create" });
  if (!status.ok) throw new Error(status.reason);
  const taskId = tx.newId();
  const now = tx.now();
  tx.run(
    "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    taskId, projectId, key, title, status.to, taskId, now, now,
  );
  // The card fields take migration 0010's defaults (KAI-091): no summary, medium priority, unpinned.
  const view: TaskView = taskView({ id: taskId, project_id: projectId, key, title, status: status.to, order_key: taskId, created_at: now, updated_at: now, revision: 0, summary: null, priority: "medium", pinned: 0, archived: 0 });
  tx.appendEvent("task.created", { type: "task", id: taskId }, { ...view, placed: true });
  return view;
}

/** `placement.resolve`: the rule plus its writes, one transaction, receipted by the caller's command_id. */
export function resolvePlacement(tx: DomainTx, raw: unknown): PlacementDecision {
  const input = inputOf(raw);
  const projects = projectFacts(tx, input.repository_origins);
  const selected = input.project_id === null ? null : projects.find((p) => p.project_id === input.project_id);
  if (selected === undefined) return refuse("E_NOT_FOUND", "no project with that project_id", { field: "project_id" });
  // KAI-099 (N2): a cwd sent beside project_id must be a checkout of that project's repository.
  if (selected && input.cwd_given && input.folder !== true && matchingRepository(selected, input.cwd_repository) === null) {
    refuse("E_INVALID_ARGUMENT", `cwd is not a checkout of a repository that project ${selected.name} uses`, { field: "cwd", project_id: selected.project_id });
  }
  let found = findTask(tx, input);
  let plan = decidePlacement({ input, projects, found });
  // KAI-152: a launch that would create a task joins the matcher's task instead, when that task is
  // still open in the same project. Any other answer (inbox, conflict, a found task) stands.
  if (found === null && plan.reason === "created-task" && plan.project !== "inbox" && plan.project !== null) {
    const matched = matchedTask(tx, input);
    if (matched !== null && matched.project_id === plan.project.project_id) {
      found = { task: matched, via: "matched-task", agent_id: null };
      plan = decidePlacement({ input, projects, found });
    }
  }
  let project: PlacementDecision["project"] = null;
  if (plan.project === "inbox") {
    const inbox = ensureInbox(tx);
    project = { ...inbox, task_prefix: taskPrefixFor(inbox.name, inbox.task_prefix), inbox: true };
  } else if (plan.project !== null) {
    project = { project_id: plan.project.project_id, name: plan.project.name, task_prefix: taskPrefixFor(plan.project.name, plan.project.task_prefix ?? null), inbox: input.folder !== true && plan.project.repositories.length === 0, created: false };
  }
  let task: PlacementDecision["task"] = found === null ? null : { ...found.task, created: false };
  if (plan.create !== null && project !== null) task = { ...createPlacedTask(tx, project.project_id, project.task_prefix, plan.create.title), created: true };
  const held = plan.status === "blocked-conflict" ? { workspace: null, agent_id: found?.agent_id ?? null } : workspaceFor(tx, found?.agent_id ?? null, input.folder === true ? null : input.cwd_repository, task?.task_id ?? null);
  const text = plan.conflict === undefined ? MESSAGES[plan.reason] : conflictText(plan.conflict);
  return {
    status: plan.status,
    cwd: input.cwd,
    reason: plan.reason,
    message: text.message,
    remediation: text.remediation,
    project,
    candidates: plan.candidates,
    task,
    agent_id: held.agent_id,
    repository: plan.repository,
    workspace: held.workspace,
  };
}

/** KAI-152: what the task matcher may choose from, read-only, before placement writes. */
export interface MatchScope {
  project_id: string;
  project_name: string;
  tasks: { task_id: string; key: string; title: string; summary: string | null; status: string; updated_at: number }[];
}

/**
 * KAI-152 `placement.match_scope`: the same rule as `placement.resolve`, read-only. When the
 * launch would create a task in a project (no session, task, or prompt key names one), the
 * project's open, unarchived tasks; otherwise null, and placement needs no matching.
 */
export function placementMatchScope(db: DomainQueryDb, raw: unknown): MatchScope | null {
  const input = inputOf(raw);
  const projects = projectFacts(db, input.repository_origins);
  if (input.project_id !== null && !projects.some((p) => p.project_id === input.project_id)) return null;
  const plan = decidePlacement({ input, projects, found: findTask(db, input) });
  if (plan.reason !== "created-task" || plan.project === "inbox" || plan.project === null) return null;
  const rows = db.all(
    `SELECT id, key, title, summary, status, updated_at FROM tasks WHERE project_id = ? AND archived = 0 AND status IN (${OPEN_TASK_STATUSES.map(() => "?").join(", ")}) ORDER BY updated_at DESC LIMIT 500`,
    plan.project.project_id, ...OPEN_TASK_STATUSES,
  ) as { id: string; key: string; title: string; summary: string | null; status: string; updated_at: number }[];
  return {
    project_id: plan.project.project_id,
    project_name: plan.project.name,
    tasks: rows.map((r) => ({ task_id: r.id, key: r.key.toUpperCase(), title: r.title, summary: r.summary, status: r.status, updated_at: r.updated_at })),
  };
}

/**
 * Registered repositories, their primary checkouts, and the projects that claim each one, so
 * kairosd can read each one's origin and resolve a placement that names a project (KAI-099).
 */
export function placementRepositories(db: DomainQueryDb): { repository_id: string; primary_path: string; project_ids: string[] }[] {
  const rows = db.all("SELECT id, primary_path FROM repositories ORDER BY id") as { id: string; primary_path: string }[];
  const links = db.all("SELECT repository_id, project_id FROM project_repositories ORDER BY project_id") as { repository_id: string; project_id: string }[];
  return rows.map((r) => ({ repository_id: r.id, primary_path: r.primary_path, project_ids: links.filter((l) => l.repository_id === r.id).map((l) => l.project_id) }));
}

/**
 * KAI-099: one project's registered repositories, named by `project_id` or by a `task_id` in it,
 * so kairosd can choose the checkout or the folder a launch uses (KAI-327: `folder`).
 * KAI-182: Kairos scratch repositories sort after real ones, so a first-usable reader skips them.
 */
export function projectRepositories(db: DomainQueryDb, raw: unknown): { project_id: string; project_name: string; repositories: { repository_id: string; primary_path: string }[]; folder: string | null } | null {
  const args = (raw ?? {}) as { project_id?: unknown; task_id?: unknown };
  const project = (typeof args.task_id === "string"
    ? db.get("SELECT p.id, p.name FROM tasks t JOIN projects p ON p.id = t.project_id WHERE t.id = ?", args.task_id)
    : typeof args.project_id === "string" ? db.get("SELECT id, name FROM projects WHERE id = ?", args.project_id) : undefined) as { id: string; name: string } | undefined;
  if (project === undefined) return null;
  const repositories = db.all("SELECT r.id, r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ? ORDER BY instr(r.primary_path, '/scratch-workspaces/') > 0, r.id", project.id) as { id: string; primary_path: string }[];
  // KAI-327: the folder the project was set up in, when it had no repository.
  const folder = (db.get("SELECT path FROM project_folders WHERE project_id = ?", project.id) as { path: string } | undefined)?.path ?? null;
  return { project_id: project.id, project_name: project.name, folder, repositories: repositories.map((r) => ({ repository_id: r.id, primary_path: r.primary_path })) };
}
