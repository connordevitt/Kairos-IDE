// M8 sections 3 to 6: the identity spine's write handlers. Each runs inside the storage writer
// as one P3 transaction (state change, then events; the worker adds the receipt). Each refuses
// with a DomainError before its first write, so a refusal leaves no side effect (M4 section 7
// rule 7). State logic lives in states.ts; this file only reads rows, asks it, and writes.
import { agentLabel } from "./agent-label.js";
import { launchLabels } from "./agent-fields.js";
import { attentionForTransition, supersedeEarlierGenerations, type TransitionAttentionResult } from "./attention/store.js";
import { refuse } from "./errors.js";
import { TASK_KEY_PATTERN, isAbsolutePath, isId, mintTaskKey } from "./ids.js";
import { keyInUse, nextProjectTaskKey, prefixTakenElsewhere } from "./task-keys.js";
import { TASK_PREFIX_INPUT } from "./project-rules.js";
import {
  type RuntimeOutcome,
  type RuntimeTrigger,
  type Stage,
  type StageEvidence,
  type TaskStatus,
  isStage,
  isTaskStatus,
  runtimeTransition,
  snapshotOf,
  stageToStatus,
  stageTransition,
  taskTransition,
  triggerVariants,
} from "./states.js";
import type { DomainTx } from "./tx.js";

// ---------------------------------------------------------------- rows and views

export interface ProjectRow {
  id: string;
  name: string;
  settings_scope: string | null;
  created_at: number;
  revision: number;
  /** Migration 0013 (KAI-110 lane 3): 2 to 5 uppercase letters, unique when set; null before the wizard. */
  task_prefix: string | null;
}
export interface TaskRow {
  id: string;
  project_id: string;
  key: string;
  title: string;
  status: string;
  order_key: string;
  created_at: number;
  updated_at: number;
  revision: number;
  /** Migration 0010 (KAI-091): the task card's What/Why/How text, at most 2,000 characters. */
  summary: string | null;
  /** Migration 0010 (KAI-091): one of TASK_PRIORITIES; existing rows are `medium`. */
  priority: string;
  /** Migration 0010 (KAI-091): 0 or 1. */
  pinned: number;
  /** Migration 0017 (KAI-119): 0 or 1; absent on rows read before the migration in tests. */
  archived?: number;
}
export interface AgentRow {
  id: string;
  task_id: string;
  provider: string;
  provider_session_id: string | null;
  title: string | null;
  description: string | null;
  stage: string;
  created_at: number;
  updated_at: number;
  revision: number;
  /** Migration 0011 (KAI-104): what the agent runs, from its launch (launch-labels.ts). */
  cli: string | null;
  model: string | null;
  effort: string | null;
  /** Migration 0011 (KAI-104): the live activity line (agent.activity) and its write time in ms. */
  activity: string | null;
  activity_at: number | null;
  /** Migration 0019 (KAI-125): how the user finished the agent, and when (RFC 3339); absent on rows read before the migration in tests. */
  resolution?: string | null;
  resolved_at?: string | null;
  /** Migration 0030 (KAI-236): the task role, why, and what the agent has not been told yet (agent-role.ts). */
  role?: string | null;
  role_source?: string | null;
  role_notice?: string | null;
  role_notice_at?: number | null;
}
export interface SessionRow {
  id: string;
  task_id: string;
  agent_id: string;
  workspace_id: string;
  runtime_id: string;
  epoch: number;
  state: string;
  terminating: number;
  ended: string | null;
  host_instance_id: string | null;
  exit_json: string | null;
  remediation: string | null;
  created_at: number;
  updated_at: number;
  revision: number;
}

/** Task card priority (KAI-091 additive field, pending the maintainer's confirmation). */
export const TASK_PRIORITIES = ["critical", "high", "medium", "low"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
export const isTaskPriority = (value: unknown): value is TaskPriority => (TASK_PRIORITIES as readonly unknown[]).includes(value);
/** The longest task summary, in Unicode code points (JSON Schema maxLength and SQLite length() count those). */
export const TASK_SUMMARY_MAX = 2000;

/**
 * M4 section 6.2 TaskView, plus `key` (M8 section 4), plus the KAI-091 task-card fields
 * (`summary`, `priority`, `pinned`, and the RFC 3339 `created_at` and `updated_at`).
 */
export interface TaskView {
  task_id: string;
  project_id: string;
  key: string;
  title: string;
  status: string;
  order_key: string;
  revision: number;
  summary: string | null;
  priority: string;
  pinned: boolean;
  /** KAI-119 (M16 queue operations): hidden from the rail's lists; status unchanged. */
  archived: boolean;
  created_at: string;
  updated_at: string;
}

export const taskView = (row: TaskRow): TaskView => ({
  task_id: row.id,
  project_id: row.project_id,
  key: row.key,
  title: row.title,
  status: row.status,
  order_key: row.order_key,
  revision: row.revision,
  summary: row.summary,
  priority: row.priority,
  pinned: row.pinned === 1,
  archived: row.archived === 1,
  created_at: new Date(row.created_at).toISOString(),
  updated_at: new Date(row.updated_at).toISOString(),
});

// ---------------------------------------------------------------- argument checks

type Args = Record<string, unknown>;

function argsOf(args: unknown): Args {
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return refuse("E_INVALID_ARGUMENT", "the request body must be an object");
  }
  return args as Args;
}

function text(args: Args, field: string, max = 1024): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    return refuse("E_INVALID_ARGUMENT", `${field} must be a non-empty string of at most ${max} characters`, { field });
  }
  return value;
}

function optionalText(args: Args, field: string, max = 1024): string | null {
  return args[field] === undefined || args[field] === null ? null : text(args, field, max);
}

function id(args: Args, field: string): string {
  const value = args[field];
  if (!isId(value)) {
    return refuse("E_INVALID_ARGUMENT", `${field} must be a UUIDv7`, { field });
  }
  return value;
}

/** A task summary: null, or a string of at most TASK_SUMMARY_MAX code points (blank is allowed and kept as sent). */
function summaryOf(args: Args): string | null {
  const value = args["summary"];
  if (value === null) return null;
  if (typeof value !== "string" || [...value].length > TASK_SUMMARY_MAX) {
    return refuse("E_INVALID_ARGUMENT", `summary must be null or a string of at most ${TASK_SUMMARY_MAX} characters`, { field: "summary" });
  }
  return value;
}

function priorityOf(args: Args): TaskPriority {
  const value = args["priority"];
  return isTaskPriority(value) ? value : refuse("E_INVALID_ARGUMENT", `priority must be one of ${TASK_PRIORITIES.join(", ")}`, { field: "priority" });
}

const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

// ---------------------------------------------------------------- reads inside a transaction

export const getProject = (tx: Pick<DomainTx, "get">, projectId: string): ProjectRow | undefined =>
  tx.get("SELECT * FROM projects WHERE id = ?", projectId) as ProjectRow | undefined;
export const getTask = (tx: Pick<DomainTx, "get">, taskId: string): TaskRow | undefined =>
  tx.get("SELECT * FROM tasks WHERE id = ?", taskId) as TaskRow | undefined;
export const getAgent = (tx: Pick<DomainTx, "get">, agentId: string): AgentRow | undefined =>
  tx.get("SELECT * FROM agents WHERE id = ?", agentId) as AgentRow | undefined;
export const getSession = (tx: Pick<DomainTx, "get">, sessionId: string): SessionRow | undefined =>
  tx.get("SELECT * FROM sessions WHERE id = ?", sessionId) as SessionRow | undefined;

function requireTask(tx: DomainTx, taskId: string): TaskRow & { status: TaskStatus } {
  const task = getTask(tx, taskId) ?? refuse("E_NOT_FOUND", "no task with that task_id", { task_id: taskId });
  if (!isTaskStatus(task.status)) {
    throw new Error(`tasks.status ${task.status} is not an M8 task status`);
  }
  return task as TaskRow & { status: TaskStatus };
}

// ---------------------------------------------------------------- projects (P-1, AM4-02)

/** `project.create` (P-1). Returns ProjectView with its revision. */
export function createProject(tx: DomainTx, raw: unknown): { project_id: string; name: string; revision: number; task_prefix?: string } {
  const args = argsOf(raw);
  const name = text(args, "name", 200);
  const settingsScope = optionalText(args, "settings_scope", 200);
  // KAI-110 lane 3: an optional task prefix (migration 0013); absent keeps the pre-wizard shape.
  const prefix = args["task_prefix"] === undefined || args["task_prefix"] === null ? null : taskPrefixOf(tx, args["task_prefix"]);
  const projectId = tx.newId();
  tx.run("INSERT INTO projects (id, name, settings_scope, created_at, task_prefix) VALUES (?, ?, ?, ?, ?)", projectId, name, settingsScope, tx.now(), prefix);
  tx.appendEvent("project.created", { type: "project", id: projectId }, { project_id: projectId, name, settings_scope: settingsScope, ...(prefix === null ? {} : { task_prefix: prefix }) });
  return { project_id: projectId, name, revision: 0, ...(prefix === null ? {} : { task_prefix: prefix }) };
}

// ---- KAI-110 lane 3: the project wizard (Focus Queue ProjectSetupService.prepare's project half)

/** Focus Queue's refusals, word for word (ProjectSetup.swift, ProjectCreationWizard.swift). */
export const PROJECT_SETUP_MESSAGES = {
  prefix: "Choose a task prefix with 2 to 5 letters, without spaces or numbers.",
  name: "A project with this name already exists. Choose another name.",
  inUse: "This project name or task prefix is already in use. Choose a unique name and prefix.",
} as const;

/** A valid, unused prefix, uppercased; refuses with Focus Queue's text before any write. */
function taskPrefixOf(tx: Pick<DomainTx, "get">, value: unknown): string {
  if (typeof value !== "string" || !TASK_PREFIX_INPUT.test(value)) return refuse("E_INVALID_ARGUMENT", PROJECT_SETUP_MESSAGES.prefix, { field: "task_prefix" });
  const prefix = value.toUpperCase();
  // KAI-156: a prefix another project used before is reserved too, so its old keys stay unambiguous.
  if (prefixTakenElsewhere(tx, prefix, null)) {
    return refuse("E_INVALID_ARGUMENT", PROJECT_SETUP_MESSAGES.inUse, { field: "task_prefix" });
  }
  return prefix;
}

/**
 * `project.setup` (KAI-110 lane 3): the wizard's project row, task prefix and optional repository
 * membership in one transaction under one receipt. kairosd writes the project's documents before
 * this runs (the effect first, then the receipt) and passes the `project_id` it wrote them under.
 * The repository facts are kairosd's Git checks, as `project.add_repository` hands them over.
 */
export function setupProject(
  tx: DomainTx,
  raw: unknown,
): { project_id: string; name: string; task_prefix: string; revision: number; repository_id: string | null } {
  const args = argsOf(raw);
  const projectId = id(args, "project_id");
  const name = text(args, "name", 200).trim();
  if (getProject(tx, projectId) !== undefined) refuse("E_INVALID_ARGUMENT", "a project with that project_id already exists", { field: "project_id" });
  if (tx.get("SELECT 1 FROM projects WHERE lower(name) = lower(?) AND state <> 'deleted'", name) !== undefined) {
    refuse("E_INVALID_ARGUMENT", PROJECT_SETUP_MESSAGES.name, { field: "name" });
  }
  const prefix = taskPrefixOf(tx, args["task_prefix"]);
  tx.run("INSERT INTO projects (id, name, settings_scope, created_at, task_prefix) VALUES (?, ?, NULL, ?, ?)", projectId, name, tx.now(), prefix);
  tx.appendEvent("project.created", { type: "project", id: projectId }, { project_id: projectId, name, settings_scope: null, task_prefix: prefix });
  let repositoryId: string | null = null;
  let revision = 0;
  if (args["repository"] !== undefined && args["repository"] !== null) {
    const added = addProjectRepository(tx, { project_id: projectId, repository: args["repository"] });
    repositoryId = added.repository_id;
    revision = added.revision;
  }
  // KAI-327: agents of a project without a repository work in the folder it was set up in.
  const folder = optionalText(args, "folder", 4096);
  if (repositoryId === null && folder !== null) tx.run("INSERT INTO project_folders (project_id, path) VALUES (?, ?)", projectId, folder);
  return { project_id: projectId, name, task_prefix: prefix, revision, repository_id: repositoryId };
}

/**
 * `project.add_repository` (AM4-02): M8's half, the project membership. M9 section 7.5's checks
 * (repoInfo, bare refusal, --git-common-dir, integration_ref, Git version) run in kairosd before
 * this call and hand over the validated row. Registering the same (machine_id, common_dir)
 * twice reuses the row and adds only a membership. `origin_url` is the normalized key other Macs
 * match the repository by (M21 section 4): written with the row, because a peer reads a clone
 * without it as missing, and refreshed when the repository is added again.
 */
export function addProjectRepository(
  tx: DomainTx,
  raw: unknown,
): { project_id: string; repository_id: string; created_repository: boolean; added: boolean; revision: number } {
  const args = argsOf(raw);
  const projectId = id(args, "project_id");
  const project = getProject(tx, projectId) ?? refuse("E_NOT_FOUND", "no project with that project_id", { project_id: projectId });
  const repo = argsOf(args["repository"]);
  const machineId = text(repo, "machine_id", 200);
  const commonDir = text(repo, "common_dir", 4096);
  const primaryPath = text(repo, "primary_path", 4096);
  const integrationRef = optionalText(repo, "integration_ref", 1024) ?? "refs/heads/main";
  const originUrl = optionalText(repo, "origin_url", 2048);
  if (!isAbsolutePath(commonDir) || !isAbsolutePath(primaryPath)) {
    refuse("E_INVALID_ARGUMENT", "common_dir and primary_path must be absolute", { field: "repository" });
  }
  const now = tx.now();
  const existing = tx.get("SELECT id FROM repositories WHERE machine_id = ? AND common_dir = ?", machineId, commonDir) as { id: string } | undefined;
  let repositoryId: string;
  if (existing === undefined) {
    repositoryId = tx.newId();
    tx.run(
      "INSERT INTO repositories (id, machine_id, common_dir, primary_path, integration_ref, created_at, origin_url) VALUES (?, ?, ?, ?, ?, ?, ?)",
      repositoryId,
      machineId,
      commonDir,
      primaryPath,
      integrationRef,
      now,
      originUrl,
    );
  } else {
    repositoryId = existing.id;
    if (originUrl !== null) tx.run("UPDATE repositories SET origin_url = ? WHERE id = ? AND origin_url IS NOT ?", originUrl, repositoryId, originUrl);
  }
  const member = tx.get("SELECT 1 FROM project_repositories WHERE project_id = ? AND repository_id = ?", projectId, repositoryId) !== undefined;
  if (member) {
    return { project_id: projectId, repository_id: repositoryId, created_repository: false, added: false, revision: project.revision };
  }
  tx.run("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", projectId, repositoryId);
  tx.run("UPDATE projects SET revision = revision + 1 WHERE id = ?", projectId);
  tx.appendEvent(
    "project.repository_added",
    { type: "project", id: projectId },
    { project_id: projectId, repository_id: repositoryId, created_repository: existing === undefined, revision: project.revision + 1 },
  );
  return { project_id: projectId, repository_id: repositoryId, created_repository: existing === undefined, added: true, revision: project.revision + 1 };
}

// ---------------------------------------------------------------- tasks (section 5.1)

const KEY_DRAWS = 8;

/** `task.create` (P-1). Status starts at `backlog`; `key` is minted when absent (section 3.1 rule 1). */
export function createTask(tx: DomainTx, raw: unknown): TaskView {
  const args = argsOf(raw);
  const projectId = id(args, "project_id");
  const title = text(args, "title", 200);
  const requestedKey = optionalText(args, "key", 64);
  const summary = args["summary"] === undefined ? null : summaryOf(args);
  const priority: TaskPriority = args["priority"] === undefined || args["priority"] === null ? "medium" : priorityOf(args);
  const project = getProject(tx, projectId) ?? refuse("E_NOT_FOUND", "no project with that project_id", { project_id: projectId });
  let key: string | null = null;
  if (requestedKey !== null) {
    if (!TASK_KEY_PATTERN.test(requestedKey)) {
      refuse("E_INVALID_ARGUMENT", "key must be 1 to 64 letters, digits, '.', '_' or '-', starting with a letter or digit", { field: "key" });
    }
    // KAI-156: a former key (task_key_aliases) still names its task, so it is taken too.
    if (tx.get("SELECT 1 FROM tasks WHERE key = ?", requestedKey) !== undefined || keyInUse(tx, requestedKey)) {
      refuse("E_INVALID_ARGUMENT", "another task already has that key; keys are unique per install", { field: "key" });
    }
    key = requestedKey;
  } else if (project.task_prefix !== null && project.task_prefix !== undefined) {
    // KAI-110 lane 3: a project with a stored prefix numbers its tasks <PREFIX>-NNN, as placement does.
    // KAI-156: numbering continues across a prefix change (ECX-007 after ECC-006).
    key = nextProjectTaskKey(tx, projectId, project.task_prefix);
  } else {
    for (let draw = 0; draw < KEY_DRAWS && key === null; draw += 1) {
      const candidate = mintTaskKey();
      if (!keyInUse(tx, candidate)) key = candidate;
    }
    if (key === null) throw new Error(`no free task key after ${KEY_DRAWS} draws`);
  }
  const status = taskTransition(null, { kind: "create" });
  if (!status.ok) throw new Error(status.reason);
  const taskId = tx.newId();
  // A UUIDv7 sorts by creation time, so a new task's default place is the end of its project.
  const orderKey = optionalText(args, "order_key", 200) ?? taskId;
  const now = tx.now();
  tx.run(
    "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at, summary, priority, pinned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
    taskId,
    projectId,
    key,
    title,
    status.to,
    orderKey,
    now,
    now,
    summary,
    priority,
  );
  const view = taskView({ id: taskId, project_id: projectId, key, title, status: status.to, order_key: orderKey, created_at: now, updated_at: now, revision: 0, summary, priority, pinned: 0, archived: 0 });
  tx.appendEvent("task.created", { type: "task", id: taskId }, view);
  return view;
}

/**
 * `task.update`: status, title, order, the KAI-091 card fields (summary, priority, pinned), and
 * KAI-119's archive flag,
 * with the expected revision required (section 5.1). The event's `changed` carries wire values
 * (`pinned` as a boolean), so a subscriber can patch its TaskView without a re-read.
 */
export function updateTask(tx: DomainTx, raw: unknown): TaskView {
  const args = argsOf(raw);
  const taskId = id(args, "task_id");
  const task = requireTask(tx, taskId);
  if (tx.commandMeta?.expected_revision === undefined) {
    refuse("E_INVALID_ARGUMENT", "task.update requires expected_revision", { field: "expected_revision" });
  }
  const revision = tx.expectRevision("tasks", taskId);
  const changes: { status?: string; title?: string; order_key?: string; summary?: string | null; priority?: string; pinned?: boolean; archived?: boolean } = {};
  if (args["status"] !== undefined) {
    if (!isTaskStatus(args["status"])) refuse("E_INVALID_ARGUMENT", "status is not a task status", { field: "status" });
    const by = tx.commandMeta?.client_role === "hook" ? "agent" : "user";
    const outcome = taskTransition(task.status, { kind: "update", to: args["status"] as TaskStatus, by });
    if (!outcome.ok) refuse(outcome.code, outcome.reason, { task_id: taskId, status: task.status });
    else if (outcome.changed) changes.status = outcome.to;
  }
  // Every value is validated; only a value that differs from the row is a change.
  if (args["title"] !== undefined) { const title = text(args, "title", 200); if (title !== task.title) changes.title = title; }
  if (args["order_key"] !== undefined) { const orderKey = text(args, "order_key", 200); if (orderKey !== task.order_key) changes.order_key = orderKey; }
  if (args["summary"] !== undefined) { const summary = summaryOf(args); if (summary !== task.summary) changes.summary = summary; }
  if (args["priority"] !== undefined) { const priority = priorityOf(args); if (priority !== task.priority) changes.priority = priority; }
  if (args["pinned"] !== undefined) {
    if (typeof args["pinned"] !== "boolean") refuse("E_INVALID_ARGUMENT", "pinned must be a boolean", { field: "pinned" });
    if (args["pinned"] !== (task.pinned === 1)) changes.pinned = args["pinned"] as boolean;
  }
  if (args["archived"] !== undefined) {
    if (typeof args["archived"] !== "boolean") refuse("E_INVALID_ARGUMENT", "archived must be a boolean", { field: "archived" });
    if (args["archived"] !== (task.archived === 1)) changes.archived = args["archived"] as boolean;
  }
  if (["status", "title", "order_key", "summary", "priority", "pinned", "archived"].every((field) => args[field] === undefined)) {
    refuse("E_INVALID_ARGUMENT", "task.update names no field to change");
  }
  // KAI-091 review: an update that changes nothing (every value equals the row) is a no-op:
  // no write, no revision bump, no event. The expected revision was still checked above.
  if (Object.keys(changes).length === 0) return taskView(task);
  const { pinned, archived, ...columns } = changes;
  const now = tx.now();
  const next: TaskRow = {
    ...task, ...columns,
    ...(pinned === undefined ? {} : { pinned: pinned ? 1 : 0 }),
    archived: archived === undefined ? task.archived ?? 0 : archived ? 1 : 0,
    revision: revision + 1, updated_at: now,
  };
  tx.run(
    "UPDATE tasks SET status = ?, title = ?, order_key = ?, summary = ?, priority = ?, pinned = ?, archived = ?, revision = ?, updated_at = ? WHERE id = ?",
    next.status,
    next.title,
    next.order_key,
    next.summary,
    next.priority,
    next.pinned,
    next.archived,
    next.revision,
    now,
    taskId,
  );
  tx.appendEvent("task.updated", { type: "task", id: taskId }, { task_id: taskId, changed: changes, revision: next.revision, cause: "update" });
  return taskView(next);
}

// ---------------------------------------------------------------- agents (sections 3.2, 3.4, 5.2)

export interface StageArtifact {
  root: "workspace" | "task";
  path: string;
  sha256: string;
  command: string | null;
}

/**
 * The state half of `agent.report` `kind: "stage"`. kairosd resolves the artifact first with
 * `resolveArtifact` (section 9 containment) and passes its verdict as `evidence`; anything but
 * `resolved` is refused with E_STAGE_EVIDENCE and writes nothing.
 */
export function reportStage(
  tx: DomainTx,
  raw: unknown,
): { agent_id: string; stage: Stage; task_status: { status: TaskStatus; changed: boolean } | { refused: "E_TASK_CLOSED" } } {
  const args = argsOf(raw);
  const agentId = id(args, "agent_id");
  const stage = args["stage"];
  if (!isStage(stage)) return refuse("E_INVALID_ARGUMENT", "stage is not one of the nine lifecycle stages", { field: "stage" });
  const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  const evidence = (args["evidence"] ?? "absent") as StageEvidence;
  const artifact = args["artifact"] as StageArtifact | null | undefined;
  const resolved = evidence === "resolved" && artifact != null && typeof artifact.path === "string" && /^[0-9a-f]{64}$/.test(String(artifact.sha256));
  const outcome = stageTransition(isStage(agent.stage) ? agent.stage : "backlog", { kind: "stage", stage, evidence: resolved ? "resolved" : evidence === "resolved" ? "absent" : evidence });
  if (!outcome.ok) return refuse(outcome.code, outcome.reason, { agent_id: agentId, evidence });

  const now = tx.now();
  tx.run("UPDATE agents SET stage = ?, revision = revision + 1, updated_at = ? WHERE id = ?", outcome.to, now, agentId);
  tx.appendEvent(
    "agent.stage_reported",
    { type: "agent", id: agentId },
    { agent_id: agentId, task_id: agent.task_id, stage: outcome.to, artifact: { root: artifact!.root, path: artifact!.path, sha256: artifact!.sha256, command: artifact!.command ?? null } },
  );
  // Same transaction as the stage change; the latest report on any of the task's agents wins.
  const task = requireTask(tx, agent.task_id);
  const status = taskTransition(task.status, { kind: "stage", mapped: stageToStatus(outcome.to) });
  if (!status.ok) {
    return { agent_id: agentId, stage: outcome.to, task_status: { refused: "E_TASK_CLOSED" } };
  }
  if (status.changed) {
    tx.run("UPDATE tasks SET status = ?, revision = revision + 1, updated_at = ? WHERE id = ?", status.to, now, task.id);
    tx.appendEvent(
      "task.updated",
      { type: "task", id: task.id },
      { task_id: task.id, agent_id: agentId, changed: { status: status.to }, revision: task.revision + 1, cause: "stage" },
    );
  }
  return { agent_id: agentId, stage: outcome.to, task_status: { status: status.to, changed: status.changed } };
}

/**
 * Section 3.4: `provider_session_id` is set from the first valid in-session observation and never
 * overwritten. A different value is refused as identity and reported back as a conflict, so the
 * caller records the observation (outline 1.6) and raises runtime_fault (outline 1.9).
 */
export function bindProviderIdentity(
  tx: DomainTx,
  raw: unknown,
): { agent_id: string; provider_session_id: string; bound: boolean; conflict: null | "agent_has_other" | "held_by_other_agent" } {
  const args = argsOf(raw);
  const agentId = id(args, "agent_id");
  const psid = text(args, "provider_session_id", 512);
  const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  if (agent.provider_session_id !== null) {
    return agent.provider_session_id === psid
      ? { agent_id: agentId, provider_session_id: psid, bound: true, conflict: null }
      : { agent_id: agentId, provider_session_id: agent.provider_session_id, bound: false, conflict: "agent_has_other" };
  }
  const holder = tx.get("SELECT id FROM agents WHERE provider = ? AND provider_session_id = ?", agent.provider, psid) as { id: string } | undefined;
  if (holder !== undefined) {
    return { agent_id: agentId, provider_session_id: psid, bound: false, conflict: "held_by_other_agent" };
  }
  tx.run("UPDATE agents SET provider_session_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?", psid, tx.now(), agentId);
  tx.appendEvent(
    "agent.identity_bound",
    { type: "agent", id: agentId },
    { agent_id: agentId, task_id: agent.task_id, provider: agent.provider, provider_session_id: psid },
  );
  return { agent_id: agentId, provider_session_id: psid, bound: true, conflict: null };
}

// ---------------------------------------------------------------- sessions (sections 3.2, 3.3, 6)

/** M9's half of the launch intent: returns the workspace a new agent is assigned (outline 1.7). */
/** KAI-327: `folder` (a realpath kairosd checked) names a folder workspace; `repository_id` is then null. */
export type AssignWorkspace = (tx: DomainTx, input: { agent_id: string; task_id: string; repository_id: string | null; folder?: string }) => string;

export interface LaunchIntent {
  session_id: string;
  agent_id: string;
  task_id: string;
  workspace_id: string;
  runtime_id: string;
  runtime_epoch: 1;
  created: boolean;
}

/** Sessions that still hold their agent: a launch in flight, or a live process (M4 section 6.3). */
function holdsAgent(row: SessionRow): boolean {
  return row.state === "created" || row.state === "starting" || snapshotOf(row).live;
}

/**
 * M8's fragment of `session.create` (section 6.2 row 1). It checks, in order and before any
 * write: `task_id` present and found, the task open, the provider named, a registered repository
 * (HR3 A), and for a relaunch that the agent is this task's and holds no live session. Then it
 * writes the agent (when new), asks M9 for the workspace, and writes the session in `created`.
 * Outline 1.7's composite handler opens `agent.launch` first and passes its `operation_id`.
 * `new_agent_id` names the new agent explicitly (outline 1.7: kairosd mints the ID before the
 * intent so `agent.launch` can name its resource); minting stays outside this function, which
 * only validates and uses the ID.
 */
export function createLaunchIntent(tx: DomainTx, raw: unknown, deps: { assignWorkspace: AssignWorkspace }, options: { operation_id?: string; new_agent_id?: string } = {}): LaunchIntent {
  const args = argsOf(raw);
  if (args["task_id"] === undefined || args["task_id"] === null) {
    return refuse("E_INVALID_ARGUMENT", "session.create requires task_id: an agent is launched under exactly one task", { field: "task_id" });
  }
  const taskId = id(args, "task_id");
  const task = requireTask(tx, taskId);
  if (task.status === "resolved" || task.status === "cancelled") {
    return refuse("E_TASK_CLOSED", `the task is ${task.status}`, { task_id: taskId });
  }
  const provider = text(args, "provider", 32);
  if (!PROVIDER_PATTERN.test(provider)) refuse("E_INVALID_ARGUMENT", "provider must name an adapter, such as codex or generic", { field: "provider" });

  const repositories = (tx.all("SELECT repository_id FROM project_repositories WHERE project_id = ? ORDER BY repository_id", task.project_id) as {
    repository_id: string;
  }[]).map((r) => r.repository_id);
  // KAI-327 (M9 section 3.3, "Folder workspaces"): kairosd names a folder instead of a repository.
  const folder = optionalText(args, "folder", 4096);
  // A relaunch that holds a workspace keeps it, so an agent of a project without repositories relaunches too.
  const relaunchHolds = args["agent_id"] !== undefined && args["agent_id"] !== null && isId(args["agent_id"])
    && tx.get("SELECT 1 FROM workspace_assignments WHERE agent_id = ?", args["agent_id"]) !== undefined;
  let repositoryId: string | null = null;
  if (folder !== null || relaunchHolds) {
    // No choice to make: the folder, or the assignment below, which launch.intent checked a named repository against.
  } else if (repositories.length === 0) {
    return refuse("E_INVALID_ARGUMENT", "the task's project has no registered repository; run project.add_repository first", { project_id: task.project_id });
  } else if (args["repository_id"] === undefined || args["repository_id"] === null) {
    if (repositories.length > 1) refuse("E_INVALID_ARGUMENT", "the project has several repositories; name repository_id", { field: "repository_id" });
    repositoryId = repositories[0]!;
  } else {
    repositoryId = id(args, "repository_id");
    if (!repositories.includes(repositoryId)) refuse("E_INVALID_ARGUMENT", "repository_id is not registered to the task's project", { field: "repository_id" });
  }

  const now = tx.now();
  const agentArg = args["agent_id"];
  let agentId: string;
  let workspaceId: string;
  let created: boolean;
  if (agentArg === undefined || agentArg === null) {
    if (options.new_agent_id !== undefined && !isId(options.new_agent_id)) throw new Error("new_agent_id must be a UUIDv7");
    agentId = options.new_agent_id ?? tx.newId();
    created = true;
    // KAI-104: what the agent runs, read from the launch's provider_options (never a refusal).
    const labels = launchLabels(provider, args["provider_options"]);
    tx.run(
      "INSERT INTO agents (id, task_id, provider, title, description, cli, model, effort, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      agentId,
      taskId,
      provider,
      // KAI-091 lane 10: a new agent's label (title at most 80, description at most 200 code points).
      agentLabel(args, "title") ?? null,
      agentLabel(args, "description") ?? null,
      labels.cli,
      labels.model,
      labels.effort,
      now,
      now,
    );
    tx.appendEvent("agent.created", { type: "agent", id: agentId }, { agent_id: agentId, task_id: taskId, provider }, options);
    workspaceId = deps.assignWorkspace(tx, { agent_id: agentId, task_id: taskId, repository_id: repositoryId, ...(folder === null ? {} : { folder }) });
  } else {
    agentId = id(args, "agent_id");
    const agent = getAgent(tx, agentId) ?? refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
    if (agent.task_id !== taskId) refuse("E_INVALID_ARGUMENT", "the agent belongs to another task; moving work means a new agent", { agent_id: agentId });
    if (agent.provider !== provider) refuse("E_INVALID_ARGUMENT", "a relaunch keeps the agent's provider", { field: "provider" });
    const sessions = tx.all("SELECT * FROM sessions WHERE agent_id = ?", agentId) as SessionRow[];
    const holding = sessions.find(holdsAgent);
    if (holding !== undefined) {
      refuse("E_SPAWN_CONFLICT", "the agent still has a live session", { session_id: holding.id, state: holding.state });
    }
    const assignment = tx.get("SELECT workspace_id FROM workspace_assignments WHERE agent_id = ?", agentId) as { workspace_id: string } | undefined;
    workspaceId = assignment?.workspace_id ?? deps.assignWorkspace(tx, { agent_id: agentId, task_id: taskId, repository_id: repositoryId, ...(folder === null ? {} : { folder }) });
    created = false;
    relabel(tx, agent, args["provider_options"], options);
  }

  const row1 = runtimeTransition(null, { kind: "launch_intent" });
  const sessionId = tx.newId();
  const runtimeId = tx.newId();
  tx.run(
    `INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    sessionId,
    taskId,
    agentId,
    workspaceId,
    runtimeId,
    row1.to.state,
    now,
    now,
  );
  tx.appendEvent(
    "session.created",
    { type: "session", id: sessionId },
    { session_id: sessionId, agent_id: agentId, task_id: taskId, workspace_id: workspaceId, runtime_id: runtimeId, runtime_epoch: 1, state: row1.to.state },
    options,
  );
  // M20 section 3.4 rule 6: a relaunch is the agent's new generation; earlier ones' open records are superseded.
  if (!created) supersedeEarlierGenerations(tx, agentId, runtimeId);
  return { session_id: sessionId, agent_id: agentId, task_id: taskId, workspace_id: workspaceId, runtime_id: runtimeId, runtime_epoch: 1, created };
}

/**
 * KAI-104: a relaunch through session.create records what now runs. The labels are observations
 * of the launch, not user labels, so they never bump `revision` (agent.update's expected revision
 * stays about title and description). A relaunch without provider_options (a caller that names
 * none) keeps the stored labels.
 * KAI-125: a new session generation also reopens a resolved agent (resolution and resolved_at
 * back to null). The resolution is a user label, so clearing it bumps `revision`.
 * Any change appends one `agent.updated` event with the changed fields and `cause: "relaunch"`.
 */
function relabel(tx: DomainTx, agent: AgentRow, providerOptions: unknown, options: { operation_id?: string }): void {
  const changed: Partial<Record<"cli" | "model" | "effort" | "resolution" | "resolved_at", string | null>> = {};
  if (typeof providerOptions === "object" && providerOptions !== null && !Array.isArray(providerOptions)) {
    const labels = launchLabels(agent.provider, providerOptions);
    for (const field of ["cli", "model", "effort"] as const) if (labels[field] !== agent[field]) changed[field] = labels[field];
  }
  const reopen = agent.resolution !== null && agent.resolution !== undefined;
  if (reopen) { changed.resolution = null; changed.resolved_at = null; }
  if (Object.keys(changed).length === 0) return;
  const next = { cli: agent.cli, model: agent.model, effort: agent.effort, ...changed };
  const revision = reopen ? agent.revision + 1 : agent.revision;
  if (reopen) {
    tx.run("UPDATE agents SET cli = ?, model = ?, effort = ?, resolution = NULL, resolved_at = NULL, revision = ?, updated_at = ? WHERE id = ?",
      next.cli, next.model, next.effort, revision, tx.now(), agent.id);
  } else tx.run("UPDATE agents SET cli = ?, model = ?, effort = ? WHERE id = ?", next.cli, next.model, next.effort, agent.id);
  tx.appendEvent("agent.updated", { type: "agent", id: agent.id }, { agent_id: agent.id, task_id: agent.task_id, changed, revision, cause: "relaunch" }, options);
}

const TRIGGER_KINDS = new Set(triggerVariants().map((t) => JSON.stringify(t)));

function triggerOf(value: unknown): RuntimeTrigger {
  if (typeof value !== "object" || value === null) return refuse("E_INVALID_ARGUMENT", "trigger must be an object", { field: "trigger" });
  const t = value as Record<string, unknown>;
  // Normalize key order so the variant set can recognize it.
  const normalized =
    t["kind"] === "status"
      ? { kind: "status", to: t["to"], source: t["source"] }
      : t["kind"] === "activity" || t["kind"] === "failure_reported"
        ? { kind: t["kind"], source: t["source"] }
        : t["kind"] === "exit"
          ? { kind: "exit", reason: t["reason"] }
          : { kind: t["kind"] };
  if (!TRIGGER_KINDS.has(JSON.stringify(normalized))) return refuse("E_INVALID_ARGUMENT", "trigger is not a section 6.2 trigger", { field: "trigger" });
  return normalized as RuntimeTrigger;
}

export interface TransitionResult {
  session_id: string;
  runtime_epoch: number;
  applied: boolean;
  row: number;
  state: string;
  terminating: boolean;
  attention: string | null;
  stale?: true;
}

/**
 * Applies one section 6.2 trigger to a session's current generation. A trigger names
 * (session_id, runtime_epoch); one for another epoch changes nothing, so a reused PID or a late
 * signal from an earlier generation never touches the current one (section 3.4). Rows 1 and 16
 * belong to createLaunchIntent and resumeSession.
 */
export function applyRuntimeTrigger(tx: DomainTx, raw: unknown, options: { operation_id?: string } = {}): TransitionResult {
  const args = argsOf(raw);
  const sessionId = id(args, "session_id");
  const epoch = args["runtime_epoch"];
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch < 1) {
    return refuse("E_INVALID_ARGUMENT", "runtime_epoch must be a positive integer", { field: "runtime_epoch" });
  }
  const trigger = triggerOf(args["trigger"]);
  if (trigger.kind === "launch_intent" || trigger.kind === "resume_accepted") {
    return refuse("E_INVALID_ARGUMENT", `${trigger.kind} is session.create's or session.resume's, not a runtime trigger`, { field: "trigger" });
  }
  const session = getSession(tx, sessionId) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: sessionId });
  const from = snapshotOf(session);
  if (epoch !== session.epoch) {
    return { session_id: sessionId, runtime_epoch: session.epoch, applied: false, row: 18, state: session.state, terminating: from.terminating, attention: null, stale: true };
  }
  const observedAt = args["observed_at"];
  return transitionSession(tx, session, trigger, {
    pid: typeof args["pid"] === "number" ? args["pid"] : null,
    exit: typeof args["exit"] === "object" && args["exit"] !== null ? (args["exit"] as Record<string, unknown>) : null,
    remediation: optionalText(args, "remediation", 2000),
    channel: optionalText(args, "channel", 128),
    observed_at: typeof observedAt === "number" && Number.isFinite(observedAt) ? observedAt : null,
    summary: optionalText(args, "summary", 4000),
    ...options,
  }).result;
}

/** What a caller knows about a trigger beyond the trigger itself. */
export interface TriggerInfo {
  pid?: number | null;
  exit?: Record<string, unknown> | null;
  remediation?: string | null;
  /** The observation's channel and time, recorded on any attention record the transition raises. */
  channel?: string | null;
  observed_at?: number | null;
  /** An agent-authored summary for the record raised (M20 section 3.5); Kairos writes one otherwise. */
  summary?: string | null;
  /** The attention.set reason that carried this state, recorded on the record raised. */
  reason?: string | null;
  /** Row 8: the accepted completion the `completed` record names. */
  completion_id?: string | null;
  operation_id?: string;
}

/**
 * One section 6.2 transition of a session's current generation, with its events and its
 * attention (M20 section 5), in the caller's transaction. Rows 1 and 16 are not here.
 */
/** Whether this generation came from a generic relaunch (session.resume with resume_mode "relaunch"). */
function relaunchedGeneration(tx: DomainTx, sessionId: string, epoch: number): boolean {
  const row = tx.get(
    "SELECT json_extract(recovery_payload, '$.resume_mode') AS mode FROM operations WHERE kind = 'session.resume' AND resource_id = ? AND json_extract(recovery_payload, '$.previous_epoch') = ? ORDER BY rowid DESC LIMIT 1",
    sessionId, epoch - 1,
  ) as { mode: string | null } | undefined;
  return row?.mode === "relaunch";
}

export function transitionSession(
  tx: DomainTx,
  session: SessionRow,
  trigger: RuntimeTrigger,
  info: TriggerInfo = {},
): { result: TransitionResult; outcome: RuntimeOutcome; attention: TransitionAttentionResult } {
  const sessionId = session.id;
  const epoch = session.epoch;
  const options = info.operation_id === undefined ? {} : { operation_id: info.operation_id };
  const from = snapshotOf(session);
  // Rows 4 and 5 of a later generation: only row 16 (session.resume) mints epoch + 1, so epoch > 1 is a
  // resume. A generic relaunch (resume_mode "relaunch") runs its command again from the start: it
  // is not a conversation idle at its prompt, so it keeps row 4's running and row 5's failed.
  // `resumed` comes only from the generation, never from the caller.
  const spawnAnswer = trigger.kind === "host_running" || trigger.kind === "host_failed" || trigger.kind === "spawn_timeout";
  const resumed = spawnAnswer && epoch > 1 && !relaunchedGeneration(tx, sessionId, epoch);
  const out = runtimeTransition(from, spawnAnswer ? { kind: trigger.kind, ...(resumed ? { resumed: true } : {}) } : trigger);
  if (!out.applied) {
    return {
      result: { session_id: sessionId, runtime_epoch: epoch, applied: false, row: out.row, state: session.state, terminating: from.terminating, attention: null },
      outcome: out,
      attention: { resolved: [], raised: null },
    };
  }
  const pid = info.pid ?? null;
  const exitJson = out.exit === null ? session.exit_json : JSON.stringify({ reason: out.exit, ...(info.exit ?? {}) });
  const remediation = out.ended === "launch_failed" ? (info.remediation ?? "the launch failed before the process ran")
    : out.row === 5 ? (info.remediation ?? "the conversation could not be reopened; it is unchanged") : session.remediation;
  tx.run(
    `UPDATE sessions SET state = ?, terminating = ?, ended = ?, exit_json = ?, remediation = ?, revision = revision + 1, updated_at = ?
     WHERE id = ?`,
    out.to.state,
    out.to.terminating ? 1 : 0,
    out.ended ?? session.ended,
    exitJson,
    remediation,
    tx.now(),
    sessionId,
  );
  const base = { session_id: sessionId, agent_id: session.agent_id, task_id: session.task_id, runtime_id: session.runtime_id, runtime_epoch: epoch };
  const statusEventSeq = tx.appendEvent(
    "session.state_changed",
    { type: "session", id: sessionId },
    { ...base, from: session.state, to: out.to.state, terminating: out.to.terminating, row: out.row,
      source: "source" in trigger ? trigger.source : trigger.kind === "completion_accepted" ? "hook" : "process",
      channel: info.channel ?? "kairosd:process", observed_at: info.observed_at ?? tx.now() },
    options,
  );
  if (out.generation === "started") {
    tx.appendEvent("runtime.started", { type: "session", id: sessionId }, { ...base, pid }, options);
  } else if (out.generation === "ended") {
    tx.appendEvent(
      "runtime.ended",
      { type: "session", id: sessionId },
      { ...base, pid, state: out.to.state, ended: out.ended, exit: exitJson === null ? null : JSON.parse(exitJson) },
      options,
    );
  }
  // M20 section 5: the record the state left resolves, and the one it entered raises, in this transaction.
  const attention = attentionForTransition(tx, {
    session: { session_id: sessionId, agent_id: session.agent_id, task_id: session.task_id, runtime_id: session.runtime_id },
    from,
    trigger,
    outcome: out,
    status_event_seq: statusEventSeq,
    channel: info.channel ?? null,
    observed_at: info.observed_at ?? null,
    summary: info.summary ?? (out.ended === "launch_failed" ? remediation : null),
    reason: info.reason ?? null,
    completion_id: info.completion_id ?? null,
  });
  return {
    result: { session_id: sessionId, runtime_epoch: epoch, applied: true, row: out.row, state: out.to.state, terminating: out.to.terminating, attention: out.attention },
    outcome: out,
    attention,
  };
}

/**
 * M8's fragment of `session.resume` (sections 6.2 row 16 and 6.3): same session, task, and agent;
 * a new runtime_id at epoch + 1, in `starting`. Allowed only from an ended `sleeping`, `failed`,
 * `cancelled`, or `completed`, with the manifest's resume `supported` and the conversation bound.
 * Explicit `relaunch` for a persisted generic agent starts a new process without a conversation.
 */
export function resumeSession(
  tx: DomainTx,
  raw: unknown,
  options: { operation_id?: string } = {},
): { session_id: string; agent_id: string; task_id: string; runtime_id: string; runtime_epoch: number; provider_session_id: string | null } {
  const args = argsOf(raw);
  const sessionId = id(args, "session_id");
  const session = getSession(tx, sessionId) ?? refuse("E_NOT_FOUND", "no session with that session_id", { session_id: sessionId });
  const agent = getAgent(tx, session.agent_id)!;
  const genericRelaunch = args["resume"] === "relaunch" && agent.provider === "generic";
  if (args["resume"] !== "supported" && !genericRelaunch) {
    return refuse("E_RESUME_NOT_AVAILABLE", "the provider's manifest does not mark resume supported", { session_id: sessionId });
  }
  if (agent.provider_session_id === null && !genericRelaunch) {
    return refuse("E_RESUME_NOT_AVAILABLE", "the agent has no recorded provider conversation to resume", { session_id: sessionId });
  }
  const out = runtimeTransition(snapshotOf(session), { kind: "resume_accepted" });
  if (out.row !== 16) {
    return refuse("E_RESUME_NOT_AVAILABLE", `a ${session.state} session${snapshotOf(session).live ? " with a live process" : ""} cannot be resumed`, {
      session_id: sessionId,
      state: session.state,
    });
  }
  const runtimeId = tx.newId();
  const epoch = session.epoch + 1;
  tx.run(
    `UPDATE sessions SET runtime_id = ?, epoch = ?, state = ?, terminating = 0, ended = NULL, exit_json = NULL, remediation = NULL,
       revision = revision + 1, updated_at = ? WHERE id = ?`,
    runtimeId,
    epoch,
    out.to.state,
    tx.now(),
    sessionId,
  );
  const base = { session_id: sessionId, agent_id: session.agent_id, task_id: session.task_id, runtime_id: runtimeId, runtime_epoch: epoch };
  tx.appendEvent(
    "session.state_changed",
    { type: "session", id: sessionId },
    { ...base, from: session.state, to: out.to.state, terminating: false, row: 16 },
    options,
  );
  tx.appendEvent("runtime.started", { type: "session", id: sessionId }, { ...base, pid: null, resumed_from_epoch: session.epoch }, options);
  // M20 section 3.4 rule 6: the new generation supersedes the open records of earlier ones.
  supersedeEarlierGenerations(tx, session.agent_id, runtimeId);
  // KAI-125: a resumed generation reopens a resolved agent (launch labels are unchanged here).
  relabel(tx, agent, undefined, options);
  return { ...base, provider_session_id: agent.provider_session_id };
}
