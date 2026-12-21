// Outline 1.7's storage handler module: the writer and reader halves of pipeline P1. The storage
// workers import it by URL beside @kairos/domain's module (M5 section 5.1). Every function here is
// synchronous SQL inside one transaction; Git, the PTY host, and the clock outside SQLite are
// kairosd's (launch/pipeline.ts). Journal rules: M5 section 6.3; kinds: M5 section 6.5.
//
// Handlers (writer):
//   launch.intent       command, journaled: agent.launch + workspace.provision + session.spawn, in `intended`
//   workspace.create    command: M9 section 7.1's fragment for an existing agent (M9-C2)
//   launch.advance      apply: an operation's phase and step before an external call (rule 2)
//   workspace.provision_done  apply: provision ends; the workspace becomes ready or failed
//   launch.spawn_start  apply: session.spawn `applying`, runtime row 2, token hashes set
//   launch.finish       apply: the terminal transaction, with the receipt (rule 4)
//   launch.review       apply: an operation (and its parent) to `review`
//   session.trigger     apply: one runtime trigger; an ended generation nulls both token hashes
//   workspace.observe_missing  apply: M9 section 7.2's `ready` to `missing` observation
//   launch.idle_exit    apply: KAI-156 the generation ended for idle (lifecycle-module.ts)
//   restart.*           KAI-159: OS-stop reclassification and suspend records (restart-module.ts)
import { applyRuntimeTrigger, createLaunchIntent, isId, isLive, withStatusCapture, type DomainTx } from "@kairos/domain";
import { branchName, taskSlug, worktreePath } from "@kairos/git";
import { handlers as lifecycleHandlers, queries as lifecycleQueries } from "./lifecycle-module.js";
import { handlers as ownIdentityHandlers, queries as ownIdentityQueries } from "./own-rollout-identity.js";
import { queries as hooksOffQueries } from "./hooks-off.js";
import { handlers as restartHandlers, queries as restartQueries } from "./restart-module.js";

import { prepareLaunchUsage, readLaunchUsage, validUsageRef, type LaunchUsageManifest, type LaunchUsageRef } from "./usage.js";

type Args = Record<string, unknown>;

/** A refusal with a KSP code; the storage worker keeps it across the boundary (M5 section 5.3). */
export class LaunchRefusal extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "LaunchRefusal";
    this.code = code;
    this.details = details;
  }
}
const refuse = (code: string, message: string, details?: Record<string, unknown>): never => {
  throw new LaunchRefusal(code, message, details);
};

/** Storage's Tx, as this module uses it: DomainTx plus the journal (M5 section 5.2). */
export interface LaunchTx extends DomainTx {
  openOperation(kind: string, resource_id: string, payload: unknown, options?: { parent_id?: string; task_id?: string; command_id?: string }): string;
  advanceOperation(id: string, phase: string, options?: { step?: string; payload_patch?: Record<string, unknown>; outcome?: unknown }): void;
  finishCommand(operation_id: string, result: unknown): void;
}

export interface QueryDb {
  get(sql: string, ...params: unknown[]): unknown;
  all(sql: string, ...params: unknown[]): unknown[];
}

export const WORKSPACE_UNAVAILABLE_REMEDIATION = "This agent's workspace can no longer be used. Its assignment is immutable, so create a new agent for this task.";

const MAX_DIM = 1000;

function dims(args: Args): { cols: number; rows: number } {
  const cols = args["cols"];
  const rows = args["rows"];
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || (cols as number) < 1 || (rows as number) < 1 || (cols as number) > MAX_DIM || (rows as number) > MAX_DIM) {
    return refuse("E_INVALID_ARGUMENT", "cols and rows must be positive integers", { field: "cols" });
  }
  return { cols: cols as number, rows: rows as number };
}

interface WorkspaceRow {
  id: string;
  /** Null for a KAI-327 folder workspace. */
  repository_id: string | null;
  task_id: string | null;
  kind: string;
  machine_id: string;
  immutable_path: string;
  branch: string | null;
  base_oid: string | null;
  state: string;
  trash_path: string | null;
  revision: number;
}

interface RepositoryRow {
  id: string;
  machine_id: string;
  common_dir: string;
  primary_path: string;
  integration_ref: string;
}

interface OperationRow {
  id: string;
  kind: string;
  phase: string;
  resource_id: string;
  recovery_payload: string;
  step: string | null;
  parent_id: string | null;
  command_id: string | null;
  task_id: string | null;
  outcome_json: string | null;
}

const OPEN = ["intended", "applying", "compensating", "review"];
const opRow = (tx: Pick<DomainTx, "get">, id: string) => tx.get("SELECT * FROM operations WHERE id = ?", id) as OperationRow | undefined;

/**
 * The M9 fragment: a `provisioning` linked workspace for a new agent, its immutable assignment,
 * and the `workspace.provision` child in `intended` (M9 section 6.2; M5 section 6.3 rule 1).
 */
function assignWorkspace(tx: LaunchTx, input: { agent_id: string; task_id: string; repository_id: string }, ctx: { base_oid: string; parent_id: string | null }): { workspace_id: string; provision_operation_id: string } {
  const repo = tx.get("SELECT * FROM repositories WHERE id = ?", input.repository_id) as RepositoryRow | undefined;
  if (repo === undefined) return refuse("E_NOT_FOUND", "no repository with that repository_id", { repository_id: input.repository_id });
  const task = tx.get("SELECT key FROM tasks WHERE id = ?", input.task_id) as { key: string };
  const slug = taskSlug(task.key, input.task_id);
  const path = worktreePath(repo.primary_path, slug, input.agent_id);
  const branch = branchName(slug, input.agent_id);
  const workspaceId = tx.newId();
  const now = tx.now();
  tx.run(
    `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, created_at, updated_at)
     VALUES (?, ?, ?, 'linked', ?, ?, ?, ?, 'provisioning', ?, ?)`,
    workspaceId,
    repo.id,
    input.task_id,
    repo.machine_id,
    path,
    branch,
    ctx.base_oid,
    now,
    now,
  );
  tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", input.agent_id, workspaceId, now);
  const provision = tx.openOperation(
    "workspace.provision",
    workspaceId,
    { repository_id: repo.id, common_dir: repo.common_dir, primary_path: repo.primary_path, path, branch, base_oid: ctx.base_oid, agent_id: input.agent_id, task_id: input.task_id },
    ctx.parent_id === null ? { task_id: input.task_id } : { parent_id: ctx.parent_id, task_id: input.task_id },
  );
  const payload = { workspace_id: workspaceId, agent_id: input.agent_id, task_id: input.task_id, repository_id: repo.id, path, branch, base_oid: ctx.base_oid, state: "provisioning" };
  tx.appendEvent("workspace.created", { type: "workspace", id: workspaceId }, payload, { operation_id: provision });
  return { workspace_id: workspaceId, provision_operation_id: provision };
}

/**
 * KAI-327 (M9 section 3.3, "Folder workspaces"): a `ready` folder workspace for a new agent and
 * its immutable assignment. No Git, so no `workspace.provision` operation.
 */
function assignFolder(tx: LaunchTx, input: { agent_id: string; task_id: string }, folder: { path: string; machine_id: string }, parentId: string | null): string {
  const workspaceId = tx.newId();
  const now = tx.now();
  tx.run(
    `INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, created_at, updated_at)
     VALUES (?, NULL, ?, 'folder', ?, ?, NULL, NULL, 'ready', ?, ?)`,
    workspaceId, input.task_id, folder.machine_id, folder.path, now, now,
  );
  tx.run("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", input.agent_id, workspaceId, now);
  const payload = { workspace_id: workspaceId, agent_id: input.agent_id, task_id: input.task_id, repository_id: null, kind: "folder", path: folder.path, branch: null, base_oid: null, state: "ready" };
  tx.appendEvent("workspace.created", { type: "workspace", id: workspaceId }, payload, parentId === null ? {} : { operation_id: parentId });
  return workspaceId;
}

/** What kairosd resolved before the intent: a repository and base commit, or a KAI-327 folder (realpath). */
type Resolved = { repository_id: string; base_oid: string | null } | { folder: string; machine_id: string };

/** Relaunch checks, M9 section 3.3's table: before any write. */
function checkRelaunch(tx: LaunchTx, agentId: string, args: Args, resolved: Resolved | null): WorkspaceRow | null {
  const assignment = tx.get("SELECT workspace_id FROM workspace_assignments WHERE agent_id = ?", agentId) as { workspace_id: string } | undefined;
  if (assignment === undefined) return null;
  const ws = tx.get("SELECT * FROM workspaces WHERE id = ?", assignment.workspace_id) as WorkspaceRow;
  if (ws.state === "provisioning") refuse("E_SPAWN_CONFLICT", "the agent's first launch is still provisioning its workspace", { workspace_id: ws.id });
  if (ws.state !== "ready") refuse("E_WORKSPACE_UNAVAILABLE", `the agent's workspace is ${ws.state}`, { workspace_id: ws.id, state: ws.state, remediation: WORKSPACE_UNAVAILABLE_REMEDIATION });
  if (args["repository_id"] !== undefined && args["repository_id"] !== null && args["repository_id"] !== ws.repository_id) {
    refuse("E_INVALID_ARGUMENT", "a relaunch never moves an agent to another repository", { field: "repository_id" });
  }
  if (args["base"] !== undefined && args["base"] !== null && (resolved === null || !("base_oid" in resolved) || resolved.base_oid !== ws.base_oid)) {
    refuse("E_INVALID_ARGUMENT", "a relaunch never moves an agent to another base", { field: "base" });
  }
  return ws;
}

/**
 * `launch.intent`: the P1 intent transaction (M5 section 6.3 rule 1). For a new agent: the agent,
 * workspace, assignment, session, and `agent.launch` with its `workspace.provision` and
 * `session.spawn` children. For a relaunch: the session and `agent.launch` with one
 * `session.spawn`. Journaled, so the writer returns `pending` and no receipt is written here.
 *
 * kairosd supplies, beside the KSP body: `new_agent_id` (minted by kairosd so the operation can
 * name its resource before M8 writes the agent) and `resolved` (the repository and base commit
 * it resolved with Git before the transaction).
 */
function launchIntent(tx: LaunchTx, raw: unknown): unknown {
  const args = (raw ?? {}) as Args;
  const meta = tx.commandMeta;
  if (meta === null) throw new Error("launch.intent runs as a command");
  const { cols, rows } = dims(args);
  let options = args["provider_options"];
  if (typeof options !== "object" || options === null || Array.isArray(options)) refuse("E_INVALID_ARGUMENT", "provider_options must be an object", { field: "provider_options" });
  const resolved = (args["resolved"] ?? null) as Resolved | null;
  const relaunch = args["agent_id"] !== undefined && args["agent_id"] !== null;
  let agentId: string;
  if (relaunch) {
    if (!isId(args["agent_id"])) refuse("E_INVALID_ARGUMENT", "agent_id must be a UUIDv7", { field: "agent_id" });
    agentId = args["agent_id"] as string;
    if (tx.get("SELECT 1 FROM agents WHERE id = ?", agentId) !== undefined) {
      // KAI-159 (lead decision): a relaunch never starts a second runtime beside a live one, as
      // session.resume refuses (lifecycle-module.ts). After a restart, auto-resume may already have
      // brought the agent back; a reopen script's `session create --agent` must not double-start it.
      const holder = (tx.all("SELECT id, epoch, state, ended, exit_json FROM sessions WHERE agent_id = ?", agentId) as { id: string; epoch: number; state: string; ended: string | null; exit_json: string | null }[])
        .find((row) => row.ended === null && row.exit_json === null && (row.state === "created" || row.state === "starting" || isLive(row)));
      checkRelaunch(tx, agentId, args, resolved);
      if (holder !== undefined) refuse("E_SPAWN_CONFLICT", "another runtime holds this agent", { session_id: holder.id, runtime_epoch: holder.epoch, state: holder.state });
      options = { ...neverStartedOptions(tx, agentId), ...(options as Args) };
      // KAI-191: a relaunch that names no node keeps the agent's own, so a node agent never comes back as a
      // local one. `node: null` takes it away.
      if (!("node" in (options as Args))) {
        const saved = savedNode(tx, agentId);
        if (saved !== null) options = { ...(options as Args), node: saved };
      }
    }
  } else {
    if (!isId(args["new_agent_id"])) throw new Error("kairosd must mint new_agent_id for a new agent");
    agentId = args["new_agent_id"] as string;
  }
  const open = tx.get(`SELECT id FROM operations WHERE resource_id = ? AND phase IN ('intended','applying','compensating','review')`, agentId) as { id: string } | undefined;
  if (open !== undefined) refuse("E_SPAWN_CONFLICT", "the agent has a launch in progress", { operation_id: open.id });

  if ((options as Args)["node"] === null) {
    const { node: _cleared, ...rest } = options as Args;
    options = rest;
  }
  const taskId = typeof args["task_id"] === "string" ? args["task_id"] : null;
  const parent = tx.openOperation(
    "agent.launch",
    agentId,
    { task_id: taskId, provider: args["provider"] ?? null, provider_options: options, cols, rows, relaunch, agent_id: agentId },
    { command_id: meta.command_id, ...(isId(taskId) && tx.get("SELECT 1 FROM tasks WHERE id = ?", taskId) !== undefined ? { task_id: taskId } : {}) },
  );

  // kairosd mints the new agent's ID before the intent so `agent.launch` can name its resource;
  // createLaunchIntent's new_agent_id option makes that contract explicit (KAI-021, 2026-11-19).
  let provisionOp: string | null = null;
  const intent = createLaunchIntent(
    tx,
    { task_id: args["task_id"], agent_id: relaunch ? agentId : null, repository_id: args["repository_id"] ?? null, folder: args["folder"] ?? null, provider: args["provider"], title: args["title"] ?? null, description: args["description"] ?? null,
      // KAI-104: the launch's argv labels the agent's CLI, model, and effort (launch-labels.ts).
      provider_options: options },
    {
      assignWorkspace: (_tx, input) => {
        if (input.folder !== undefined) {
          if (resolved === null || !("folder" in resolved)) throw new Error("kairosd resolves the folder before the intent");
          return assignFolder(tx, input, { path: resolved.folder, machine_id: resolved.machine_id }, parent);
        }
        if (resolved === null || !("repository_id" in resolved) || resolved.repository_id !== input.repository_id || resolved.base_oid === null) {
          return refuse("E_INVALID_ARGUMENT", "the repository choice changed while the launch was prepared; retry with a new command_id", { field: "repository_id" });
        }
        const out = assignWorkspace(tx, { agent_id: input.agent_id, task_id: input.task_id, repository_id: resolved.repository_id }, { base_oid: resolved.base_oid, parent_id: parent });
        provisionOp = out.provision_operation_id;
        return out.workspace_id;
      },
    },
    { operation_id: parent, ...(relaunch ? {} : { new_agent_id: agentId }) },
  );
  if (intent.agent_id !== agentId) throw new Error("createLaunchIntent did not use kairosd's agent ID");
  const spawn = tx.openOperation(
    "session.spawn",
    intent.session_id,
    { session_id: intent.session_id, runtime_id: intent.runtime_id, runtime_epoch: 1, cols, rows, agent_id: agentId, task_id: intent.task_id },
    { parent_id: parent, task_id: intent.task_id },
  );
  // The parent stays `intended` (no step ran), so its payload is patched in place: a phase update
  // to the same phase is not a legal transition (M5 section 6.2).
  const patch = { session_id: intent.session_id, workspace_id: intent.workspace_id, runtime_id: intent.runtime_id, created: intent.created, provision_operation_id: provisionOp, spawn_operation_id: spawn };
  tx.run("UPDATE operations SET recovery_payload = json_patch(recovery_payload, ?), updated_at = ? WHERE id = ?", JSON.stringify(patch), tx.now(), parent);
  return { operation_id: parent, ...intent, provision_operation_id: provisionOp, spawn_operation_id: spawn };
}

/**
 * KAI-233: the recorded launch of an agent none of whose launches ever ran, else nothing. Restarting it
 * sends the launch the user asked for, its first prompt (`start_args`) included: no agent has seen that
 * prompt. Once any launch ran, a relaunch carries only what its caller gives. The caller's options win.
 */
function neverStartedOptions(tx: LaunchTx, agentId: string): Args {
  if (tx.get("SELECT 1 FROM sessions WHERE agent_id = ? AND (epoch > 1 OR state <> 'failed' OR ended IS NOT 'launch_failed')", agentId) !== undefined) return {};
  const row = tx.get("SELECT json_extract(recovery_payload, '$.provider_options') AS options FROM operations WHERE kind = 'agent.launch' AND resource_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", agentId) as { options: string | null } | undefined;
  return row?.options == null ? {} : JSON.parse(row.options) as Args;
}

/** KAI-191: the node of the agent's latest launch, or null. */
function savedNode(tx: LaunchTx, agentId: string): string | null {
  const row = tx.get("SELECT json_extract(recovery_payload, '$.provider_options.node') AS node FROM operations WHERE kind = 'agent.launch' AND resource_id = ? ORDER BY created_at DESC, id DESC LIMIT 1", agentId) as { node: unknown } | undefined;
  return typeof row?.node === "string" ? row.node : null;
}

/**
 * `workspace.create` (M9 section 7.1): the shared fragment for an agent that already exists.
 * Idempotent by agent: the same repository and base returns the workspace with `created: false`;
 * other parameters are E_WORKSPACE_CONFLICT. The assignment's primary key is the race arbiter.
 */
function workspaceCreate(tx: LaunchTx, raw: unknown): unknown {
  const args = (raw ?? {}) as Args;
  if (!isId(args["agent_id"]) || !isId(args["task_id"]) || !isId(args["repository_id"])) refuse("E_INVALID_ARGUMENT", "agent_id, task_id, and repository_id must be UUIDv7s");
  const agentId = args["agent_id"] as string;
  const taskId = args["task_id"] as string;
  const repositoryId = args["repository_id"] as string;
  const baseOid = typeof args["base_oid"] === "string" ? args["base_oid"] : refuse("E_INVALID_ARGUMENT", "kairosd resolves base_oid first");
  const agent = tx.get("SELECT task_id FROM agents WHERE id = ?", agentId) as { task_id: string } | undefined;
  if (agent === undefined) refuse("E_NOT_FOUND", "no agent with that agent_id", { agent_id: agentId });
  if (agent!.task_id !== taskId) refuse("E_INVALID_ARGUMENT", "the agent belongs to another task", { field: "task_id" });
  const task = tx.get("SELECT project_id FROM tasks WHERE id = ?", taskId) as { project_id: string };
  if (tx.get("SELECT 1 FROM project_repositories WHERE project_id = ? AND repository_id = ?", task.project_id, repositoryId) === undefined) {
    refuse("E_INVALID_ARGUMENT", "the repository is not a member of the task's project", { field: "repository_id" });
  }
  const existing = tx.get("SELECT w.* FROM workspace_assignments a JOIN workspaces w ON w.id = a.workspace_id WHERE a.agent_id = ?", agentId) as WorkspaceRow | undefined;
  if (existing !== undefined) {
    if (existing.repository_id === repositoryId && existing.base_oid === baseOid) return { workspace_id: existing.id, created: false, state: existing.state };
    return refuse("E_WORKSPACE_CONFLICT", "the agent already has a workspace with other parameters", { workspace_id: existing.id });
  }
  const out = assignWorkspace(tx, { agent_id: agentId, task_id: taskId, repository_id: repositoryId }, { base_oid: baseOid, parent_id: null });
  return { workspace_id: out.workspace_id, created: true, state: "provisioning", provision_operation_id: out.provision_operation_id };
}

function launchAdvance(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; phase: string; step?: string; payload_patch?: Record<string, unknown>; parent_phase?: string };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.phase !== args.phase || args.phase === "applying") {
    tx.advanceOperation(op.id, args.phase, { ...(args.step !== undefined ? { step: args.step } : {}), ...(args.payload_patch !== undefined ? { payload_patch: args.payload_patch } : {}) });
  }
  if (args.parent_phase !== undefined && op.parent_id !== null) {
    const parent = opRow(tx, op.parent_id)!;
    if (parent.phase !== args.parent_phase) tx.advanceOperation(parent.id, args.parent_phase, { step: op.kind });
  }
  return { phase: args.phase };
}

/** Provision ends (M9 section 6.2): `applied` makes the workspace `ready`; `failed` or `compensated` makes it `failed` for good. */
function provisionDone(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; outcome: "applied" | "failed" | "compensated"; cause?: unknown; step?: string };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.kind !== "workspace.provision") throw new Error(`${op.kind} is not workspace.provision`);
  if (args.outcome === "compensated" && op.phase === "applying") tx.advanceOperation(op.id, "compensating", { step: "compensate" });
  tx.advanceOperation(op.id, args.outcome, { ...(args.step !== undefined ? { step: args.step } : {}), outcome: { cause: args.cause ?? null } });
  const ws = tx.get("SELECT * FROM workspaces WHERE id = ?", op.resource_id) as WorkspaceRow;
  const to = args.outcome === "applied" ? "ready" : "failed";
  tx.run("UPDATE workspaces SET state = ?, revision = revision + 1, updated_at = ? WHERE id = ?", to, tx.now(), ws.id);
  tx.appendEvent("workspace.state_changed", { type: "workspace", id: ws.id }, { workspace_id: ws.id, from: ws.state, to, cause: args.cause ?? null }, { operation_id: op.id });
  return { workspace_id: ws.id, state: to };
}

const nullTokensIfEnded = (tx: LaunchTx, sessionId: string): void => {
  const row = tx.get("SELECT state, ended, exit_json FROM sessions WHERE id = ?", sessionId) as { state: string; ended: string | null; exit_json: string | null };
  if (row.state !== "created" && row.state !== "starting" && !isLive(row)) {
    tx.run("UPDATE sessions SET hook_token_hash = NULL, report_token_hash = NULL WHERE id = ? AND hook_token_hash IS NOT NULL", sessionId);
  }
};

const HASH = /^[0-9a-f]{64}$/;

/**
 * `launch.spawn_start`: the `applying` commit before `pty.spawn` (rule 2). One transaction moves
 * session.spawn to `applying` with the stored launch spec (hook tokens as placeholders only),
 * applies runtime row 2 (`created` to `starting`, the generation's start), and sets both token
 * hashes (M5 section 4.2: in the transaction that starts the generation).
 */
function spawnStart(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; hook_token_hash: string; report_token_hash: string; stored: Record<string, unknown>; usage_seed?: unknown };
  if (!HASH.test(args.hook_token_hash) || !HASH.test(args.report_token_hash)) throw new Error("token hashes must be SHA-256 hex");
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  const resuming = op.kind === "session.resume";
  if ((!resuming && op.kind !== "session.spawn") || op.phase !== "intended") throw new Error(`spawn must be intended, not ${op.phase}`);
  const parent = resuming ? op : opRow(tx, op.parent_id!)!;
  tx.advanceOperation(parent.id, "applying", { step: "spawn" }); // intended or applying, both legal
  if (!resuming) tx.advanceOperation(op.id, "applying", { step: "spawn" });
  // M13 records runtime.version for every session, null when unknown. json_patch would drop the
  // null (RFC 7396), so the stored launch is merged here, not through advanceOperation's patch.
  const ref = tx.get("SELECT task_id, agent_id, id AS session_id, runtime_id, epoch AS runtime_epoch FROM sessions WHERE id = ?", op.resource_id) as LaunchUsageRef;
  const usage = prepareLaunchUsage(args.usage_seed, ref, args.stored["runtime"], tx);
  // The descriptor is constructed here from the canonical session, never from caller IDs.
  const merged = { ...(JSON.parse(op.recovery_payload) as Record<string, unknown>), launch: { ...args.stored, ...(usage === null ? {} : { usage }) } };
  tx.run("UPDATE operations SET recovery_payload = ?, updated_at = ? WHERE id = ?", JSON.stringify(merged), tx.now(), op.id);
  const session = tx.get("SELECT epoch FROM sessions WHERE id = ?", op.resource_id) as { epoch: number };
  // resumeSession already committed row 16 and its fresh runtime identity in the intent transaction.
  const result = resuming ? { applied: true, row: 16 } : applyRuntimeTrigger(tx, { session_id: op.resource_id, runtime_epoch: session.epoch, trigger: { kind: "spawn_sent" } }, { operation_id: op.id });
  if (!result.applied) throw new Error(`spawn_sent did not apply (row ${result.row})`);
  tx.run("UPDATE sessions SET hook_token_hash = ?, report_token_hash = ? WHERE id = ?", args.hook_token_hash, args.report_token_hash, op.resource_id);
  return result;
}

/**
 * `launch.finish`: the terminal transaction of `agent.launch` (M5 section 6.3 rules 4 and 5;
 * section 6.5's recovery column). The receipt is written first, so the events carry the command.
 * `trigger` is the runtime trigger the outcome implies (`host_running`, `host_failed`,
 * `spawn_timeout`, or `launch_refused` for a launch that ended before its spawn).
 */
function launchFinish(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as {
    operation_id: string;
    outcome: "applied" | "failed" | "resolved";
    result: unknown;
    trigger: string | null;
    remediation?: string;
    cause?: { code: string } | null;
    host_instance_id?: string | null;
    exit?: Record<string, unknown>;
    capture_status?: boolean;
  };
  const parent = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (!OPEN.includes(parent.phase)) return { already: parent.phase };
  if (parent.command_id !== null) tx.finishCommand(parent.id, args.result);
  const children = tx.all("SELECT * FROM operations WHERE parent_id = ?", parent.id) as OperationRow[];
  const resuming = parent.kind === "session.resume";
  const spawn = resuming ? parent : children.find((c) => c.kind === "session.spawn");
  const provision = children.find((c) => c.kind === "workspace.provision");
  if (provision !== undefined && OPEN.includes(provision.phase) && provision.phase !== "review") {
    // Only reached when the provision never started (a refusal before Git); it ends with the launch.
    tx.advanceOperation(provision.id, "failed", { outcome: { cause: args.cause ?? null } });
    tx.run("UPDATE workspaces SET state = 'failed', revision = revision + 1, updated_at = ? WHERE id = ? AND state = 'provisioning'", tx.now(), provision.resource_id);
  }
  const spawnTo = args.outcome === "applied" ? "applied" : args.outcome === "resolved" ? null : "failed";
  if (!resuming && spawn !== undefined && spawnTo !== null && OPEN.includes(spawn.phase) && spawn.phase !== "review") {
    tx.advanceOperation(spawn.id, spawnTo, { outcome: { cause: args.cause ?? null } });
  }
  const sessionId = spawn?.resource_id ?? (JSON.parse(parent.recovery_payload) as { session_id?: string }).session_id;
  if (sessionId !== undefined && args.trigger !== null) {
    const session = tx.get("SELECT epoch FROM sessions WHERE id = ?", sessionId) as { epoch: number } | undefined;
    if (session !== undefined) {
      const trigger = { kind: args.trigger };
      applyRuntimeTrigger(tx, { session_id: sessionId, runtime_epoch: session.epoch, trigger, ...(args.remediation !== undefined ? { remediation: args.remediation } : {}) }, { operation_id: parent.id });
      if (args.exit !== undefined) {
        const reason = ["terminated", "killed", "exited", "host_drain"].includes(String(args.exit["reason"])) ? args.exit["reason"] : "exited";
        applyRuntimeTrigger(tx, { session_id: sessionId, runtime_epoch: session.epoch, trigger: { kind: "exit", reason }, exit: args.exit }, { operation_id: parent.id });
      }
      if (args.host_instance_id !== undefined && args.host_instance_id !== null) tx.run("UPDATE sessions SET host_instance_id = ? WHERE id = ?", args.host_instance_id, sessionId);
      nullTokensIfEnded(tx, sessionId);
    }
  }
  if (parent.phase === "review") tx.advanceOperation(parent.id, "resolved", { outcome: { cause: args.cause ?? null, resolution: args.outcome } });
  else tx.advanceOperation(parent.id, args.outcome === "resolved" ? "failed" : args.outcome, { outcome: { cause: args.cause ?? null } });
  tx.appendEvent("launch.finished", { type: "session", id: sessionId ?? parent.resource_id }, { operation_id: parent.id, outcome: args.outcome, cause: args.cause ?? null }, { operation_id: parent.id });
  let manifest: Readonly<LaunchUsageManifest> | undefined;
  if (args.outcome === "applied" && spawn !== undefined && sessionId !== undefined) {
    const ref = tx.get("SELECT task_id, agent_id, id AS session_id, runtime_id, epoch AS runtime_epoch FROM sessions WHERE id = ?", sessionId) as LaunchUsageRef;
    const payload = JSON.parse(opRow(tx, spawn.id)!.recovery_payload) as { runtime_id?: string; runtime_epoch?: number; launch?: Record<string, unknown> };
    const usage = payload.runtime_id === ref.runtime_id && payload.runtime_epoch === ref.runtime_epoch
      ? readLaunchUsage(payload.launch?.["usage"], ref) : null;
    if (usage !== null && payload.launch !== undefined) {
      payload.launch["usage"] = { ...usage, eligible: true };
      tx.run("UPDATE operations SET recovery_payload = ?, updated_at = ? WHERE id = ?", JSON.stringify(payload), tx.now(), spawn.id);
      manifest = usage.manifest;
    }
  }
  // Capture the completed transaction, including failures and terminal exits. Parent resource_id
  // is an agent for create and a session for resume; only the derived sessionId is canonical.
  // The helper isolates optional capture failures from the authoritative write/receipt above.
  return withStatusCapture(tx, { capture_status: args.capture_status, session_id: sessionId },
    () => ({ outcome: args.outcome, ...(manifest === undefined ? {} : { usage_manifest: manifest }) }));
}

/** `launch.review`: recovery stops for a human (M5 section 6.4). A child in review puts its parent in review (rule 5). */
function launchReview(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { operation_id: string; reason: string; observed?: unknown };
  const op = opRow(tx, args.operation_id) ?? refuse("E_NOT_FOUND", "no such operation");
  if (op.phase !== "review") tx.advanceOperation(op.id, "review", { outcome: { reason: args.reason, observed: args.observed ?? null } });
  if (op.parent_id !== null) {
    const parent = opRow(tx, op.parent_id)!;
    if (parent.phase !== "review" && OPEN.includes(parent.phase)) tx.advanceOperation(parent.id, "review", { outcome: { reason: `child ${op.kind} is in review`, child: op.id } });
  }
  tx.appendEvent("operation.review", { type: op.kind.startsWith("workspace") ? "workspace" : op.kind === "agent.launch" ? "agent" : "session", id: op.resource_id }, { operation_id: op.id, kind: op.kind, reason: args.reason }, { operation_id: op.id });
  return { phase: "review" };
}

/** `session.trigger`: one runtime trigger (M8 section 6.2); an ended generation's tokens die with it. */
function sessionTrigger(tx: LaunchTx, raw: unknown): unknown {
  return withStatusCapture(tx, raw, () => {
    const result = applyRuntimeTrigger(tx, raw);
    if (result.applied) nullTokensIfEnded(tx, result.session_id);
    return result;
  });
}

/** M9 section 7.2: an observation, not a repair. `ready` to `missing`, with an event. */
function observeMissing(tx: LaunchTx, raw: unknown): unknown {
  const args = raw as { workspace_id: string; failed: string[] };
  const ws = tx.get("SELECT state FROM workspaces WHERE id = ?", args.workspace_id) as { state: string } | undefined;
  if (ws === undefined || ws.state !== "ready") return { changed: false };
  tx.run("UPDATE workspaces SET state = 'missing', revision = revision + 1, updated_at = ? WHERE id = ?", tx.now(), args.workspace_id);
  tx.appendEvent("workspace.state_changed", { type: "workspace", id: args.workspace_id }, { workspace_id: args.workspace_id, from: "ready", to: "missing", failed: args.failed });
  return { changed: true };
}

export const handlers: Record<string, (tx: LaunchTx, args: unknown) => unknown> = {
  ...lifecycleHandlers,
  ...ownIdentityHandlers,
  ...restartHandlers, // KAI-159 lane 2
  "launch.intent": launchIntent,
  "workspace.create": workspaceCreate,
  "launch.advance": launchAdvance,
  "workspace.provision_done": provisionDone,
  "launch.spawn_start": spawnStart,
  // Preserve a launch warning across adoption without saving raw PTY output or token values.
  "launch.hook_health": (tx, raw) => withStatusCapture(tx, raw, () => {
    const args = raw as { session_id: string; runtime_epoch: number; health: { health: string } };
    if (args.health.health !== "unavailable") throw new Error("only the conservative unavailable downgrade is persisted");
    const row = tx.get("SELECT epoch, runtime_id FROM sessions WHERE id = ?", args.session_id) as { epoch: number; runtime_id: string } | undefined;
    if (row === undefined || row.epoch !== args.runtime_epoch) return { changed: false };
    const op = tx.get("SELECT id, recovery_payload FROM operations WHERE kind IN ('session.spawn','session.resume') AND resource_id = ? AND json_extract(recovery_payload, '$.runtime_id') = ? ORDER BY created_at DESC, id DESC LIMIT 1", args.session_id, row.runtime_id) as { id: string; recovery_payload: string } | undefined;
    if (op === undefined) return { changed: false };
    const payload = JSON.parse(op.recovery_payload) as { launch?: Record<string, unknown> };
    if (payload.launch === undefined) return { changed: false };
    payload.launch["hook_health"] = { health: "unavailable", reason: "Codex ignored a Kairos hook setting at launch; its hook source remains unavailable." };
    tx.run("UPDATE operations SET recovery_payload = ?, updated_at = ? WHERE id = ?", JSON.stringify(payload), tx.now(), op.id);
    return { changed: true };
  }),
  "launch.finish": launchFinish,
  "launch.review": launchReview,
  "session.trigger": sessionTrigger,
  "workspace.observe_missing": observeMissing,
};

// ---------------------------------------------------------------- reads (reader worker)

const SESSION_COLUMNS = `s.id AS session_id, s.task_id, s.agent_id, s.workspace_id, s.runtime_id, s.epoch AS runtime_epoch, s.state,
  s.terminating, s.ended, s.exit_json, s.remediation, s.host_instance_id, s.created_at, s.updated_at, s.revision`;

export const queries: Record<string, (db: QueryDb, params: unknown) => unknown> = {
  ...lifecycleQueries,
  ...ownIdentityQueries,
  ...restartQueries, // KAI-159 lane 2
  ...hooksOffQueries, // KAI-240
  // Historical delivery keeps its original immutable spawn/resume descriptor after a newer epoch.
  "launch.recorded_version": (db, raw) => {
    if (!validUsageRef(raw)) return null;
    const ref = { task_id: raw.task_id, agent_id: raw.agent_id, session_id: raw.session_id, runtime_id: raw.runtime_id, runtime_epoch: raw.runtime_epoch };
    const row = db.get(`SELECT o.recovery_payload FROM sessions s JOIN operations o ON o.resource_id = s.id
      WHERE s.task_id = ? AND s.agent_id = ? AND s.id = ?
      AND o.kind IN ('session.spawn','session.resume') AND json_extract(o.recovery_payload, '$.runtime_id') = ?
      AND json_extract(o.recovery_payload, '$.runtime_epoch') = ? ORDER BY o.created_at DESC, o.id DESC LIMIT 1`,
      ref.task_id, ref.agent_id, ref.session_id, ref.runtime_id, ref.runtime_epoch) as { recovery_payload: string } | undefined;
    if (row === undefined) return null;
    const runtime = (JSON.parse(row.recovery_payload) as { launch?: { runtime?: { provider?: unknown; version?: unknown } } }).launch?.runtime;
    if (typeof runtime?.provider !== "string" || (runtime.version !== null && typeof runtime.version !== "string")) return null;
    if ("provider" in raw && raw.provider !== runtime.provider) return null;
    return { ...ref, provider: runtime.provider, version: runtime.version };
  },
  "launch.session_exists": (db, raw) => db.get("SELECT id FROM sessions WHERE id = ?", (raw as { session_id: string }).session_id) !== undefined,
  /** What kairosd needs before the intent: the task, its project's repositories, and a relaunch's workspace. */
  "launch.preflight": (db, raw) => {
    const p = raw as { task_id: string; agent_id: string | null };
    const task = db.get("SELECT id, project_id, key, status FROM tasks WHERE id = ?", p.task_id) as { project_id: string } | undefined;
    const repositories = task === undefined ? [] : db.all("SELECT r.* FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ? ORDER BY r.id", task.project_id);
    const agent = p.agent_id === null ? null : (db.get("SELECT id, task_id, provider FROM agents WHERE id = ?", p.agent_id) ?? null);
    const workspace = p.agent_id === null ? null : (db.get("SELECT w.* FROM workspace_assignments a JOIN workspaces w ON w.id = a.workspace_id WHERE a.agent_id = ?", p.agent_id) ?? null);
    const sessions = p.agent_id === null ? [] : db.all(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE s.agent_id = ?`, p.agent_id);
    return { task: task ?? null, repositories, agent, workspace, sessions };
  },
  /** One launch: the parent, its children, and the rows they name. */
  "launch.get": (db, raw) => {
    const { operation_id } = raw as { operation_id: string };
    const parent = db.get("SELECT * FROM operations WHERE id = ?", operation_id) as OperationRow | undefined;
    if (parent === undefined) return null;
    const children = db.all("SELECT * FROM operations WHERE parent_id = ? ORDER BY created_at, id", operation_id);
    const payload = JSON.parse(parent.recovery_payload) as { session_id?: string; workspace_id?: string; agent_id?: string };
    const session = payload.session_id === undefined ? null : (db.get(`SELECT ${SESSION_COLUMNS} FROM sessions s WHERE s.id = ?`, payload.session_id) ?? null);
    const workspace = payload.workspace_id === undefined ? null : (db.get("SELECT * FROM workspaces WHERE id = ?", payload.workspace_id) ?? null);
    const repository = workspace === null ? null : (db.get("SELECT * FROM repositories WHERE id = ?", (workspace as WorkspaceRow).repository_id) ?? null);
    const agent = db.get("SELECT id, task_id, provider, provider_session_id FROM agents WHERE id = ?", parent.kind === "session.resume" ? payload.agent_id : parent.resource_id) ?? null;
    const task = agent === null ? null : (db.get("SELECT id, project_id, key FROM tasks WHERE id = ?", (agent as { task_id: string }).task_id) ?? null);
    return { parent, children, session, workspace, repository, agent, task };
  },
  /** Open `agent.launch` operations and orphan provisions (from workspace.create), for startup recovery. */
  "launch.open": (db) => ({
    launches: db.all("SELECT id FROM operations WHERE kind IN ('agent.launch','session.resume') AND phase IN ('intended','applying','compensating','review') ORDER BY created_at, id"),
    provisions: db.all("SELECT id FROM operations WHERE kind = 'workspace.provision' AND parent_id IS NULL AND phase IN ('intended','applying','compensating','review') ORDER BY created_at, id"),
  }),
  /** The open operation holding a command_id, with the type and hash a retry must match (M5 section 5.2). */
  "launch.by_command": (db, raw) =>
    db.get("SELECT id, phase, command_type, input_hash FROM operations WHERE command_id = ? AND phase IN ('intended','applying','compensating','review')", (raw as { command_id: string }).command_id) ?? null,
  "operation.get": (db, raw) => db.get("SELECT * FROM operations WHERE id = ?", (raw as { operation_id: string }).operation_id) ?? null,
  "receipt.get": (db, raw) => db.get("SELECT * FROM command_receipts WHERE command_id = ?", (raw as { command_id: string }).command_id) ?? null,
  /** Every Phase 1 session with what kairosd's runtime registry needs; token hashes stay inside kairosd. */
  "sessions.durable": (db) => {
    // The token columns arrive with the pending runtime-token-hashes migration; before KAI-021
    // numbers it into the shipped set, a database without them has no launchable session anyway.
    const hasTokens = db.get("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'hook_token_hash'") !== undefined;
    const tokens = hasTokens ? "s.hook_token_hash, s.report_token_hash" : "NULL AS hook_token_hash, NULL AS report_token_hash";
    return db.all(
      `SELECT ${SESSION_COLUMNS}, ${tokens}, a.provider, w.immutable_path AS cwd,
         (SELECT o.recovery_payload FROM operations o WHERE o.kind IN ('session.spawn','session.resume') AND o.resource_id = s.id AND json_extract(o.recovery_payload, '$.runtime_id') = s.runtime_id ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS spawn_payload,
         (SELECT e.payload_json FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.idle_exit' AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch ORDER BY e.seq DESC LIMIT 1) AS idle_exit_json,
         (SELECT e.payload_json FROM events e WHERE e.aggregate_id = s.id AND e.type = 'session.suspended' AND json_extract(e.payload_json, '$.runtime_epoch') = s.epoch ORDER BY e.seq DESC LIMIT 1) AS suspend_json
       FROM sessions s JOIN agents a ON a.id = s.agent_id JOIN workspaces w ON w.id = s.workspace_id ORDER BY s.id`,
    );
  },
  "workspace.get": (db, raw) => {
    const { workspace_id } = raw as { workspace_id: string };
    const workspace = db.get("SELECT * FROM workspaces WHERE id = ?", workspace_id) as WorkspaceRow | undefined;
    if (workspace === undefined) return null;
    const repository = db.get("SELECT * FROM repositories WHERE id = ?", workspace.repository_id);
    const assignment = db.get("SELECT agent_id FROM workspace_assignments WHERE workspace_id = ?", workspace_id) as { agent_id: string } | undefined;
    const open = db.get("SELECT id, kind, phase FROM operations WHERE resource_id = ? AND phase IN ('intended','applying','compensating','review')", workspace_id) ?? null;
    return { workspace, repository, agent_id: assignment?.agent_id ?? null, open_operation: open };
  },
  "workspaces.linked": (db) => db.all("SELECT id FROM workspaces WHERE kind = 'linked' AND state = 'ready' ORDER BY id"),
};
