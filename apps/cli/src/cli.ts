// The `kairos` command line (outline 1.10): session create, attach, list and
// terminate over KSP, with command receipts. `run` takes argv and returns the
// exit code, so tests drive it in-process as well as through the binary.
import { APPROVALS_USAGE, agentApprovals, agentApprove, type ApprovalsDeps } from "./approvals.js";
import { ORCHESTRATOR_USAGE, orchestrator, type OrchestratorDeps } from "./orchestrator.js"; // KAI-227
import { randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { UUID_V7, uuidv7 } from "@kairos/storage";
import { type Parsed, UsageError, intFlag, parseArgs } from "./args.js";
import { attach, type Key } from "./attach.js";
import { createBody, environmentFlags, providerCreateBody } from "./bodies.js";
import { open, type Connection, type RuntimeAuth } from "./connect.js";
import { agentIdentity, contextText, ensureLines, placeBody, placementExit, placementLines, reportAuth, scopeOf, targetFor } from "./data.js";
import { type Endpoint, EndpointError, readToken, resolveEndpoint } from "./endpoint.js";
import { EXIT, OWNER_CODES, type ExitCode, KspRequestError, TransportError, explainError, ownerVerb } from "./errors.js";
import { Journal, factRedacted, restore } from "./journal.js";
import { type Io, journalDetail, journalRow, printResult, receiptLines } from "./render.js";
import { DEFAULT_RETRIES, DEFAULT_TIMEOUT_MS, receiptOf, resendMutation, runMutation, type RunOptions, type RunResult } from "./runner.js";
import { formatStatus, sessionStatusKey, type SessionStatusInput } from "./status.js";
import { readTaskStatuses } from "./status-read.js";
import { CLI_VERSION } from "./version.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";
import { WORKSPACE_USAGE, configureRepository, workspaceCommand, workspaceLines, type WorkspaceDeps } from "./workspace.js";
import { REMOTE_USAGE, remoteCommand, remoteLines } from "./remote.js";
import { PEER_USAGE, peerCommand, peerLines } from "./peer.js";
import { NODE_USAGE, nodeCommand, type NodeDeps } from "./node.js"; // KAI-191
// KAI-193 L6: the CLI across your Macs (host tags, --host, plain owner errors).
import { ACROSS_MACS_HELP, agentHostLine, hostOf, launchRefusal, mirroredSessionRow, onHost, ownerInner, ownerResult, pickHost, readMembers, reportedState, type HostTag, type ResolvedHost } from "./hosts.js";
// KAI-110 lane 1: kairos development (Focus Queue's development command).
import { DEVELOPMENT_USAGE, developmentCommand, developmentLines } from "./development.js";
// KAI-117: kairos report (M11 Reports).
import { REPORT_USAGE, reportCommand, reportLines } from "./report.js";
// KAI-193 L1: kairos sync (M21 multi-host sync).
import { SYNC_USAGE, syncCommand, syncLines } from "./sync.js";
// KAI-110 lane 5: kairos development fq-projects | import-fq (Import from Focus Queue).
import { DEVELOPMENT_FQ_USAGE, DEVELOPMENT_FQ_VERBS, developmentFqCommand, importFqLines } from "./development-fq.js";
// KAI-110 lane 2: development sync and map, agent contracts.
import { DEVELOPMENT_TOOLS_USAGE, contractCommand, developmentToolsCommand, developmentToolsLines } from "./development-tools.js";
// KAI-115: kairos library (the M7 agent resource library).
import { LIBRARY_USAGE, LIBRARY_TEXT_TYPES, type LibraryDeps, libraryCommand, libraryLines } from "./library.js";
// KAI-116: kairos canvas (M19 prototype canvas).
import { CANVAS_USAGE, canvasCommand, type CanvasDeps } from "./canvas.js";
import { NOTIFY_USAGE, notifyCommand } from "./notify.js"; // KAI-156
// KAI-128 lane 2: kairos schedule (Focus Queue's scheduled launches and resumes, M8 section 3.7).
import { SCHEDULE_USAGE, scheduleCommand, scheduleLines, type ScheduleDeps } from "./schedule.js";
// KAI-298: kairos vault (the per-project Vault; no command prints a value).
import { VAULT_USAGE, vaultCommand, type VaultDeps } from "./vault.js";

export type RunContext = {
  io: Io;
  env?: NodeJS.ProcessEnv;
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  cwd?: string;
  /** For tests: replaces real sleeping between retries. */
  sleep?: (ms: number) => Promise<void>;
  /** For tests: stands in for Ctrl-C while `kairos remote pair` waits. */
  signal?: AbortSignal;
  /** For tests: the clock and the IANA zone `kairos schedule` reads --at in. */
  now?: () => number;
  timeZone?: string;
  /** For tests: stand in for ssh in `kairos node`. */
  nodes?: NodeDeps["nodes"];
};

const GLOBAL = { value: ["support", "socket"], boolean: ["json", "help"] } as const;
const MUTATION = { value: ["command-id", "retries", "timeout-ms"] } as const;

export const USAGE = `kairos ${CLI_VERSION}: the Kairos command line over KSP

Usage:
  kairos project create --name <name> [--settings-scope <scope>]
  kairos project list [--limit N] [--cursor C] [--all]
  kairos project add-repository <project_id> --path <dir> [--integration-ref <ref>]
  kairos project setup --name <name> --prefix <ABC> --purpose <text>
                       (--folder <dir> | --parent <dir> --new-folder <name> | --managed-folder)
                       [--remote <url> | --create-repository <name|owner/name>] [--audience <text>]
                       [--success <text>] [--document <file>]... [--prd]
                       [--no-development-process] [--planning-guidelines]
  kairos project discover <dir>          the folder's Git root, remotes and documentation
  kairos project github-check --directory <dir> [--repository <name|url>] [--create]
  kairos project update <project_id> --prefix <ABC> [--rekey]
                                         change the task prefix; --rekey renames the project's
                                         tasks (ECC-005 -> ECX-005) and keeps old keys as aliases
  kairos project archived                list projects archived in cold storage
  kairos project archive <project_id>    stop agents/schedules and condense into cold storage
  kairos project restore <project_id> [--prefix <ABC>]
                                         restore an archived project from cold storage
  kairos project delete <project_id> --confirm "<name>" [--everywhere]
                                         permanently delete Kairos app data and vault secrets
                                         (repos, worktrees, and non-empty workspace/ stay untouched)
  kairos task create --project <project_id> --title <title> [--key <key>]
                     [--summary <text>] [--priority critical|high|medium|low]
  kairos task update <task_id> --revision N [--title <title>] [--status <state>]
                     [--summary <text> | --clear-summary] [--priority <p>] [--pin | --unpin] [--order-key <key>]
                     [--archive | --unarchive]
  kairos agent get <agent_id>   the agent: task, provider, role, state, revision, resolution, session
                                (its revision is what agent update --revision takes)
  kairos agent update <agent_id> --revision N [--title <title> | --clear-title]
                      [--description <text> | --clear-description]
                      [--resolve completed|closed|archived | --reopen]
  kairos agent role <agent_id> orchestrator|engineering [--from <agent_id>]
                      make an agent its task's orchestrator, or take the role away; --from names the
                      orchestrator that hands it over. Kairos tells every open agent of the task
  kairos agent activity <agent_id> "<phrase>"   set the agent's live status line (1 to 60 characters)
  kairos agent activity <agent_id> --clear      clear it
  kairos agent message <agent_id> "<text>" [--grace-minutes N]
                      type a message into the agent's live session as soon as it waits for input
                      (a resume schedule that fires now; it waits up to N minutes, default 30)
${APPROVALS_USAGE}
${ORCHESTRATOR_USAGE}
  kairos settings show [--json]                  every kairosd setting with its value
  kairos settings set <key> <value>              change one (true, false, null, a number, or text)
  kairos task list [--project <project_id>] [--status <state>]... [--limit N] [--cursor C] [--all]
  kairos task status <task_id|key> backlog|in-progress|qa|resolved|cancelled
  kairos cleanup preview (--task <task_id|key> | --repository <repository_id>)
  kairos cleanup execute (--task <task_id|key> | --plan <plan_id> --hash <plan_hash>)
  kairos cleanup purge
  kairos session create --task <id> --agent <id> [--cwd <dir>] [--cols N] [--rows N]
                        [--env NAME[=VALUE]]... [--resume-arg <arg>]... -- <command> [args...]
  kairos session list [--task <task_id|key>] [--state <state>]... [--host <host_id|label|this>]
                     [--limit N] [--cursor C] [--all]
  kairos session create --task <id> --provider generic [--agent <id>]
                        [--repository <id>] [--base <ref>] [--cols N] [--rows N] -- <command> [args...]
  kairos session create --task <id> --provider codex --binary <absolute-path>
                        [--codex-home <dir>] [--agent <id>] [--repository <id>] [--base <ref>]
                        [--cols N] [--rows N] [-- <provider args...>]
  kairos session create --task <id> --provider kimi --binary <absolute-path>
                        [--agent <id>] [--repository <id>] [--base <ref>]
                        [--cols N] [--rows N] [-- <provider args...>]
  kairos session create --task <id> --provider claude|copilot|gemini|antigravity [--binary <absolute-path>]
                        [--agent <id>] [--repository <id>] [--base <ref>]
                        [--cols N] [--rows N] [-- <provider args...>]
                        (claude, codex, copilot, gemini and antigravity: --prompt <text> is the new agent's first prompt;
                        any provider: --role engineering|orchestrator picks its contract;
                        --permissions <mode> overrides its provider permission setting;
                        --exit-when-idle <minutes> (0 to 1440) ends the session once the agent's
                        turn has ended and nothing was sent to it for that long; --exit-when-done
                        ends it after its first finished turn; --task also takes the task key;
                        --node <name> launches for a cluster node: an agent runs here and sends its
                        heavy work there, a generic command runs there, and none is a login shell;
                        --worktree gives a new agent its own Git worktree, --no-worktree makes it work
                        directly in the project's checkout or folder, --folder <dir> in that folder;
                        none of them: a worktree exactly when the project has a repository;
                        --host <host_id|label> launches on another of your ${THIS_HOST_PLURAL} that has the project)
  kairos session create --provider <name> --prompt <text> [--provider-session <id>] ...
                        (no --task: kairosd places the launch from this directory and the prompt)
  kairos placement --prompt <text> [--task <id|key>] [--cwd <dir>] [--provider-session <id>]
                   [--no-create]
  kairos session resume <session_id>
  kairos session pause <session_id> [--deadline-ms N]
                        (closes one agent safely; it stays paused until session resume <session_id>)
  kairos session pause-all [--hold-minutes N] [--deadline-ms N]
                        (closes every agent safely, not shells; they stay paused until Kairos
                        next starts, session resume-paused, or the hold of 1 to 1440 min ends)
  kairos session resume-paused
  kairos session terminate <session_id> [--epoch N] [--grace-ms N]
  kairos session attach <session_id> [--epoch N] [--read-only] [--takeover] [--view-id ID]
  kairos data place --scope user|project|task [--target <id>] --text <fact>
  kairos data ensure
  kairos context read --scope user|project|task [--target <id>]
${WORKSPACE_USAGE}
${REMOTE_USAGE}
${PEER_USAGE}
${NODE_USAGE}
${DEVELOPMENT_USAGE}
${DEVELOPMENT_FQ_USAGE}
${DEVELOPMENT_TOOLS_USAGE}
${REPORT_USAGE}
${SCHEDULE_USAGE}
${SYNC_USAGE}
${LIBRARY_USAGE}
${CANVAS_USAGE}
${NOTIFY_USAGE}
${VAULT_USAGE}
  kairos receipt list
  kairos receipt show <command_id>
  kairos retry <command_id> [--text <fact>]

Every command: --json (one object on stdout), --support <dir>, --socket <path>.
Setup mutations, session create, resume and terminate: --command-id <uuidv7>, --retries N (default ${DEFAULT_RETRIES}), --timeout-ms N.
Provider launches let kairosd choose the workspace; omitting --agent creates a new agent.
Workspace remote commands run only when you type them: push sends only the agent's own
kairos/... branch and never forces; remote-delete needs the repository's opt-in and an
integrated branch, and deletes with a lease; pr and pr-view use the logged-in gh.
Setting a task to resolved or cancelled, or archiving it, deletes its agents' worktrees at once.
Commits not in main stay on their branch and under refs/kairos/archive/. Uncommitted changes are
saved there too, and the folder goes to the Mac Trash. Only integrated branches are deleted.
Moving the task back to the queue restores the worktrees whose work was not integrated. A
worktree with a live session waits until the session ends; an idle agent of a finished task exits
on its own.
Resume requires a recorded resume target and a runtime that has ended.
Remote access publishes Kairos to your own Tailscale devices only (never Funnel). pair prints
a URL and a one-time code (10 minutes) and waits for the phone; the code is never journaled.
Peer sync (M21) keeps your ${THIS_HOST_PLURAL} in step over Tailscale. enable turns sync and remote access
on; join asks a ${THIS_HOST} on the same GitHub account; approve it on that ${THIS_HOST} after both show the
same six-digit code. revoke removes a ${THIS_HOST} at once; rejoining needs a new approval.
${ACROSS_MACS_HELP}
Scope targets: user is "user", project is a project_id, task is a task key. In an
agent's tool shell (KAIROS_REPORT_TOKEN set) the CLI connects with that token and
--target defaults to the agent's own project or task; data ensure needs ksp.token.
A placement receipt with outcome rejected or failed exits 1.

A lost answer is retried with the same command_id, so kairosd replays its
receipt and the command never runs twice. Each command is journaled under
<support>/cli/commands before it is sent; env values never are.

Exit codes: 0 ok, 1 the command failed (receipted) or the ${THIS_HOST} that runs it is offline, 2 usage,
3 refused before any effect, 4 outcome unknown (run: kairos retry <command_id>), 5 kairosd unreachable.
Detach from an attached session with Ctrl-b then d (Ctrl-] also works); the session keeps running.
`;

function spec(extra: { value?: readonly string[]; boolean?: readonly string[]; repeat?: readonly string[] }) {
  return { value: [...GLOBAL.value, ...(extra.value ?? [])], boolean: [...GLOBAL.boolean, ...(extra.boolean ?? [])], repeat: extra.repeat ?? [] };
}

function endpointOf(args: Parsed, env: NodeJS.ProcessEnv): Endpoint {
  return resolveEndpoint({ support: args.value("support"), socket: args.value("socket"), env });
}

function runOptions(args: Parsed, endpoint: Endpoint, ctx: RunContext, auth: RuntimeAuth | null = null): RunOptions {
  const given = args.value("command-id");
  if (given !== undefined && !UUID_V7.test(given)) throw new UsageError(`--command-id must be a lowercase UUIDv7 (M4 section 7.2), got ${JSON.stringify(given)}`);
  if (auth === null) readToken(endpoint); // Fail before journaling anything when kairosd's files are not there.
  return {
    endpoint,
    ...(auth === null ? {} : { auth }),
    journal: new Journal(endpoint.journalDir),
    commandId: args.value("command-id"),
    retries: intFlag(args, "retries", DEFAULT_RETRIES, 0, 20),
    timeoutMs: intFlag(args, "timeout-ms", DEFAULT_TIMEOUT_MS, 100, 600_000),
    ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
    log: (line) => ctx.io.err(`${line}\n`),
  };
}

const keyLines = (body: Record<string, unknown>) => [`session     ${String(body["session_id"])} epoch ${String(body["runtime_epoch"])}`];
const resumeLines = (body: Record<string, unknown>, result: RunResult): string[] => {
  const lines = keyLines(body);
  if (result.receipt !== null && result.receipt_problems.length === 0 && typeof body["relaunch_label"] === "string") lines.push(body["relaunch_label"]);
  return lines;
};

function workspaceDeps(ctx: RunContext, env: NodeJS.ProcessEnv): WorkspaceDeps {
  return {
    parse: (argv, extra) => parseArgs(argv, spec(extra)),
    endpointOf: (args) => endpointOf(args, env),
    runOptions: (args, endpoint) => runOptions(args, endpoint, ctx),
    query: (endpoint, io, work) => query(endpoint, io, work),
    mutationFlags: MUTATION.value,
  };
}

/** KAI-128 lane 2: what `kairos schedule` needs from this file. */
function scheduleDeps(ctx: RunContext, env: NodeJS.ProcessEnv): ScheduleDeps {
  return { ...workspaceDeps(ctx, env), findTask, env, now: ctx.now, timeZone: ctx.timeZone };
}

/** KAI-115: the library commands' dependencies; the report token, when set, authenticates as hook. */
function libraryDeps(ctx: RunContext, env: NodeJS.ProcessEnv): LibraryDeps {
  return {
    parse: (argv, extra) => parseArgs(argv, spec(extra)),
    endpointOf: (args) => endpointOf(args, env),
    runOptions: (args, endpoint, auth) => runOptions(args, endpoint, ctx, auth),
    query: (endpoint, io, work, auth) => query(endpoint, io, work, auth),
    findTask,
    findProject,
    auth: reportAuth(env),
    mutationFlags: MUTATION.value,
  };
}

/** ECX-030: what `kairos agent approvals|approve` needs from this file. */
function approvalsDeps(ctx: RunContext, env: NodeJS.ProcessEnv): ApprovalsDeps {
  return { ...workspaceDeps(ctx, env), findTask: findTaskAnyCase, findProject, env };
}

/** KAI-227: what `kairos orchestrator` needs from this file. */
function orchestratorDeps(ctx: RunContext, env: NodeJS.ProcessEnv): OrchestratorDeps {
  return { ...workspaceDeps(ctx, env), env, now: ctx.now, sleep: ctx.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))) };
}

/** KAI-298: what `kairos vault` needs from this file; the report token, when set, authenticates as hook. */
function vaultDeps(ctx: RunContext, env: NodeJS.ProcessEnv): VaultDeps {
  return {
    parse: (argv, extra) => parseArgs(argv, spec(extra)),
    endpointOf: (args) => endpointOf(args, env),
    runOptions: (args, endpoint, auth) => runOptions(args, endpoint, ctx, auth),
    query: (endpoint, io, work, auth) => query(endpoint, io, work, auth),
    auth: reportAuth(env),
    env,
    cwd: ctx.cwd ?? process.cwd(),
    stdin: ctx.stdin,
    mutationFlags: MUTATION.value,
    now: ctx.now,
  };
}

/** KAI-116: what `kairos canvas` needs from this file. */
function canvasDeps(ctx: RunContext, env: NodeJS.ProcessEnv): CanvasDeps {
  return {
    parse: (argv, extra) => parseArgs(argv, spec(extra)),
    endpointOf: (args) => endpointOf(args, env),
    runOptions: (args, endpoint, auth) => runOptions(args, endpoint, ctx, auth),
    connect: (endpoint, auth, timeoutMs) => open(endpoint, { timeoutMs, ...(auth === null ? {} : { auth }) }),
    env,
    ...(ctx.sleep ? { sleep: ctx.sleep } : {}),
  };
}

/** A query with one connection; maps failures to exit codes. */
async function query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>, auth: RuntimeAuth | null = null): Promise<T | ExitCode> {
  let connection: Connection | null = null;
  try {
    connection = await open(endpoint, auth === null ? {} : { auth });
    return await work(connection);
  } catch (error) {
    if (error instanceof KspRequestError) {
      io.err(`${error.message.split(":")[0]} ${OWNER_CODES.has(error.error.code) ? ownerVerb(error.error) : "refused"}: ${explainError(error.error)}\n`);
      if (OWNER_CODES.has(error.error.code)) return EXIT.failed; // KAI-193 L6
      return error.error.code === "E_AUTH" ? EXIT.unavailable : EXIT.refused;
    }
    if (error instanceof TransportError) {
      io.err(`${error.message}\n`);
      return EXIT.unavailable;
    }
    throw error;
  } finally {
    connection?.close();
  }
}

/**
 * The newest runtime_epoch kairosd holds for a session, paging through `session.list`, with its
 * owner tag when another Mac runs it (KAI-193 L6).
 */
async function latestEpoch(connection: Connection, sessionId: string): Promise<{ epoch: number; host: HostTag | null } | null> {
  let cursor: string | null = null;
  let best: { epoch: number; host: HostTag | null } | null = null;
  do {
    const page: Record<string, unknown> = await connection.call("session.list", cursor === null ? {} : { cursor });
    for (const view of page["sessions"] as (Record<string, unknown> & { session_id: string; runtime_epoch: number })[]) {
      if (view.session_id === sessionId && (best === null || view.runtime_epoch > best.epoch)) best = { epoch: view.runtime_epoch, host: hostOf(view) };
    }
    cursor = (page["next_cursor"] as string | null) ?? null;
  } while (cursor !== null);
  return best;
}

async function keyFor(args: Parsed, endpoint: Endpoint, io: Io): Promise<{ session_id: string; runtime_epoch: number; host?: HostTag | null } | ExitCode> {
  const sessionId = args.positionals[0];
  if (sessionId === undefined || args.positionals.length > 1) throw new UsageError("name exactly one session_id");
  if (args.has("epoch")) return { session_id: sessionId, runtime_epoch: intFlag(args, "epoch", 1, 1, 2 ** 32 - 1) };
  const found = await query(endpoint, io, async (c) => ({ latest: await latestEpoch(c, sessionId) }));
  if (typeof found === "number") return found;
  if (found.latest === null) {
    io.err(`no session ${sessionId} in kairosd\n`);
    return EXIT.refused;
  }
  return { session_id: sessionId, runtime_epoch: found.latest.epoch, host: found.latest.host };
}

/** Composable first-project setup, using the same journal/receipt runner as sessions. */
async function setupMutation(group: string, verb: string, argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const fields = group === "task" ? ["project", "title", "key", "summary", "priority"] : verb === "create" ? ["name", "settings-scope"] : ["path", "integration-ref"];
  const args = parseArgs(argv, spec({ value: [...fields, ...MUTATION.value] }));
  if (args.rest.length) throw new UsageError("setup commands do not take a child command after --");
  const required = (flag: string) => {
    const value = args.value(flag);
    if (!value?.trim()) throw new UsageError(`--${flag} is required`);
    return value;
  };
  let body: Record<string, unknown>;
  let type: string;
  let summary: (body: Record<string, unknown>) => string[];
  if (group === "task") {
    if (args.positionals.length) throw new UsageError("task create takes --project and --title");
    type = "task.create";
    body = { project_id: required("project"), title: required("title"), ...(args.has("key") ? { key: args.value("key") } : {}),
      ...(args.has("summary") ? { summary: args.value("summary") } : {}), ...(args.has("priority") ? { priority: args.value("priority") } : {}) };
    summary = (b) => taskCreateLines(b, endpointOf(args, env).support);
  } else if (verb === "create") {
    if (args.positionals.length) throw new UsageError("project create takes --name");
    type = "project.create";
    body = { name: required("name"), ...(args.has("settings-scope") ? { settings_scope: args.value("settings-scope") } : {}) };
    summary = (b) => [`project     ${String(b["project_id"])}`, `name        ${String(b["name"])}`];
  } else {
    if (args.positionals.length !== 1) throw new UsageError("project add-repository needs exactly one project_id");
    type = "project.add_repository";
    body = { project_id: args.positionals[0], path: resolve(ctx.cwd ?? process.cwd(), required("path")), ...(args.has("integration-ref") ? { integration_ref: args.value("integration-ref") } : {}) };
    summary = (b) => [`project     ${String(b["project_id"])}`, `repository  ${String(b["repository_id"])}`, `added       ${String(b["added"])}`];
  }
  const endpoint = endpointOf(args, env);
  return printResult(ctx.io, await runMutation(type, body, runOptions(args, endpoint, ctx)), args.has("json"), summary);
}

/**
 * KAI-179 (the maintainer, 2026-12-09): however a task is made, its context comes next. A task with an
 * empty plan (often one a planning agent created) gives Review and every agent nothing to go on,
 * so task create ends with that step and the plan's path. The task folder is named by the key.
 */
function taskCreateLines(b: Record<string, unknown>, support: string): string[] {
  const key = String(b["key"]);
  return [`task        ${String(b["task_id"])}`, `key         ${key}`, `title       ${String(b["title"])}`,
    `next        write the task's context before work starts: What, Why, How, and Success criteria in ${join(support, "tasks", key, "plan.md")}`];
}

// ---- KAI-110 lane 3: the project wizard (project.setup, project.discover, project.github_check)

const projectSetupLines = (b: Record<string, unknown>) => [`project     ${String(b["project_id"])}`, `folder      ${String(b["project_dir"])}`,
  ...(b["repository_id"] === undefined ? [] : [`repository  ${String(b["repository_id"])}`])];

/** `kairos project setup`: Focus Queue's project wizard in one command (project.setup). */
async function projectSetup(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({
    value: ["name", "prefix", "purpose", "folder", "parent", "new-folder", "remote", "create-repository", "audience", "success", ...MUTATION.value],
    boolean: ["managed-folder", "prd", "no-development-process", "planning-guidelines"], repeat: ["document"],
  }));
  if (args.positionals.length || args.rest.length) throw new UsageError("project setup takes flags only");
  const required = (flag: string) => {
    const value = args.value(flag);
    if (!value?.trim()) throw new UsageError(`--${flag} is required`);
    return value;
  };
  const here = (path: string) => resolve(ctx.cwd ?? process.cwd(), path);
  const folders = [args.has("folder"), args.has("parent"), args.has("managed-folder")].filter(Boolean).length;
  if (folders !== 1) throw new UsageError("choose one of --folder, --parent with --new-folder, or --managed-folder");
  if (args.has("parent") !== args.has("new-folder")) throw new UsageError("--parent and --new-folder go together");
  if (args.has("remote") && args.has("create-repository")) throw new UsageError("choose --remote or --create-repository, not both");
  const draft: Record<string, unknown> = {
    project_id: uuidv7(Date.now()), name: required("name"), task_prefix: required("prefix"), purpose: required("purpose"),
    folder_mode: args.has("folder") ? "existing" : "new",
    folder_path: args.has("folder") ? here(args.value("folder")!) : args.has("parent") ? here(args.value("parent")!) : "",
    new_folder_name: args.value("new-folder") ?? "",
    remote: args.value("remote") ?? "", create_repository: args.has("create-repository"), repository_name: args.value("create-repository") ?? "",
    audience: args.value("audience") ?? "", success_criteria: args.value("success") ?? "",
    documents: args.values("document").map(here), create_prd: args.has("prd"),
    enable_development_process: !args.has("no-development-process"), planning_guidelines: args.has("planning-guidelines"),
  };
  // The folder's Git root, as the wizard's discovery step fills it.
  if (draft["folder_mode"] === "existing") {
    const found = await query(endpointOf(args, env), ctx.io, (c) => c.call("project.discover", { path: draft["folder_path"] }));
    if (typeof found === "number") return found;
    draft["repository_path"] = (found["repository_path"] as string | null | undefined) ?? "";
  }
  return printResult(ctx.io, await runMutation("project.setup", { draft }, runOptions(args, endpointOf(args, env), ctx)), args.has("json"), projectSetupLines);
}

// ---- KAI-156 lane F: a project's task prefix after creation (project.update)

const projectUpdateLines = (b: Record<string, unknown>) => {
  const rekeyed = (b["rekeyed"] as { from: string; to: string }[] | undefined) ?? [];
  const folders = (b["folders"] as { from: string; to: string; outcome: string; detail?: string }[] | undefined) ?? [];
  return [`project     ${String(b["project_id"])}`, `prefix      ${String(b["task_prefix"])}${b["previous_prefix"] !== b["task_prefix"] ? ` (was ${String(b["previous_prefix"] ?? "none")})` : " (unchanged)"}`,
    `next key    ${String(b["next_key"])}`, `rekeyed     ${rekeyed.length}`,
    ...rekeyed.map((r) => `  ${r.from} -> ${r.to}`),
    ...folders.filter((f) => f.outcome !== "moved" && f.outcome !== "already").map((f) => `folder      tasks/${f.from}: ${f.outcome}${f.detail === undefined ? "" : ` (${f.detail})`}`)];
};

/** `kairos project update <project_id> --prefix <ABC> [--rekey]`: receipted and journaled like project setup. */
async function projectUpdate(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["prefix", ...MUTATION.value], boolean: ["rekey"] }));
  if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("project update needs exactly one project_id");
  const prefix = args.value("prefix")?.trim() ?? "";
  // project.setup's rule (TASK_PREFIX_INPUT); kairosd checks it again with every collision.
  if (!/^[A-Za-z]{2,5}$/.test(prefix)) throw new UsageError("--prefix must be 2 to 5 letters, without spaces or numbers");
  const body = { project_id: args.positionals[0], task_prefix: prefix.toUpperCase(), ...(args.has("rekey") ? { rekey: true } : {}) };
  return printResult(ctx.io, await runMutation("project.update", body, runOptions(args, endpointOf(args, env), ctx)), args.has("json"), projectUpdateLines);
}

// ---- KAI-340: project archive, restore, list, and permanent deletion

const projectArchiveLines = (b: Record<string, unknown>) => [
  `archived    ${String(b["name"])} (${String(b["project_id"])})`,
  `bundle      ${String(b["archive_path"])} (${String(b["archive_bytes"])} bytes)`,
  `stopped     ${String(b["stopped_agents"] ?? 0)} agent(s), cancelled ${String(b["cancelled_schedules"] ?? 0)} schedule(s)`,
  ...(typeof b["preserved_workspace_path"] === "string" ? [`preserved   ${b["preserved_workspace_path"]}`] : []),
];

const projectRestoreLines = (b: Record<string, unknown>) => [
  `restored    ${String(b["name"])} (${String(b["project_id"])})`,
  `prefix      ${String(b["task_prefix"] ?? "none")}`,
];

const projectDeleteLines = (b: Record<string, unknown>) => [
  `deleted     ${String(b["name"])} (${String(b["project_id"])}, ${String(b["scope"])})`,
  `vault       ${b["vault_deleted"] ? "removed" : "none"}`,
  ...(typeof b["preserved_workspace_path"] === "string" ? [`preserved   ${b["preserved_workspace_path"]}`] : []),
];

async function projectArchived(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({}));
  if (args.positionals.length || args.rest.length) throw new UsageError("project archived takes no arguments");
  const res = await query(endpointOf(args, env), ctx.io, (c) => c.call("project.archive.list", {}));
  if (typeof res === "number") return res;
  if (args.has("json")) { ctx.io.out(`${JSON.stringify(res)}\n`); return EXIT.ok; }
  const items = (res["archived"] as Record<string, unknown>[] | undefined) ?? [];
  if (items.length === 0) { ctx.io.out("No archived projects.\n"); return EXIT.ok; }
  ctx.io.out(items.map((it) => `${String(it["project_id"])}  ${String(it["name"])}  ${String(it["archive_bytes"] ?? 0)}B`).join("\n") + "\n");
  return EXIT.ok;
}

async function projectArchive(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: [...MUTATION.value] }));
  if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("project archive takes exactly one project_id");
  return printResult(ctx.io, await runMutation("project.archive", { project_id: args.positionals[0] }, runOptions(args, endpointOf(args, env), ctx)), args.has("json"), projectArchiveLines);
}

async function projectRestore(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["prefix", ...MUTATION.value] }));
  if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("project restore takes exactly one project_id");
  const prefix = args.value("prefix")?.trim();
  const body = { project_id: args.positionals[0], ...(prefix === undefined ? {} : { task_prefix: prefix === "" ? null : prefix.toUpperCase() }) };
  return printResult(ctx.io, await runMutation("project.restore", body, runOptions(args, endpointOf(args, env), ctx)), args.has("json"), projectRestoreLines);
}

async function projectDelete(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["confirm", ...MUTATION.value], boolean: ["everywhere"] }));
  if (args.positionals.length !== 1 || args.rest.length) throw new UsageError("project delete takes exactly one project_id");
  const confirmName = args.value("confirm");
  if (confirmName === undefined || confirmName === "") throw new UsageError('project delete requires --confirm "<project name>"');
  const body = { project_id: args.positionals[0], scope: args.has("everywhere") ? "everywhere" : "local", confirm_name: confirmName };
  return printResult(ctx.io, await runMutation("project.delete", body, runOptions(args, endpointOf(args, env), ctx)), args.has("json"), projectDeleteLines);
}

async function projectDiscover(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({}));
  if (args.positionals.length !== 1) throw new UsageError("project discover needs exactly one folder");
  const found = await query(endpointOf(args, env), ctx.io, (c) => c.call("project.discover", { path: resolve(ctx.cwd ?? process.cwd(), args.positionals[0]!) }));
  if (typeof found === "number") return found;
  if (args.has("json")) { ctx.io.out(`${JSON.stringify(found)}
`); return EXIT.ok; }
  const remotes = found["remotes"] as { name: string; url: string }[];
  ctx.io.out([`repository  ${String(found["repository_path"] ?? "none")}`, ...remotes.map((r) => `remote      ${r.name}  ${r.url}`),
    ...(found["documents"] as string[]).map((d) => `document    ${d}`)].join("\n") + "\n");
  return EXIT.ok;
}

async function projectGithubCheck(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["directory", "repository"], boolean: ["create"] }));
  if (args.positionals.length || !args.value("directory")) throw new UsageError("project github-check takes --directory");
  const body = { directory: resolve(ctx.cwd ?? process.cwd(), args.value("directory")!), repository: args.value("repository") ?? "", create: args.has("create") };
  const found = await query(endpointOf(args, env), ctx.io, (c) => c.call("project.github_check", body));
  if (typeof found === "number") return found;
  if (args.has("json")) { ctx.io.out(`${JSON.stringify(found)}
`); return EXIT.ok; }
  const check = found["check"] as { full_name: string; is_available: boolean } | undefined;
  const error = found["error"] as { message: string } | undefined;
  ctx.io.out([`account     ${String(found["account"] ?? "not signed in")}`, ...(check ? [`repository  ${check.full_name}  ${check.is_available ? "available" : "exists"}`] : []),
    ...(error ? [`error       ${error.message}`] : [])].join("\n") + "\n");
  return error ? EXIT.refused : EXIT.ok;
}

/** One task card's receipt lines (task.update answers { task, receipt }). */
const taskUpdateLines = (b: Record<string, unknown>) => {
  const t = (b["task"] ?? {}) as Record<string, unknown>;
  return [`task        ${String(t["task_id"])}`, `key         ${String(t["key"])}`, `title       ${String(t["title"])}`, `status      ${String(t["status"])}`,
    `priority    ${String(t["priority"])}`, `pinned      ${t["pinned"] === true ? "yes" : "no"}`, `archived    ${t["archived"] === true ? "yes" : "no"}`, `revision    ${String(t["revision"])}`, ...taskCleanupLines(b["cleanup"])];
};
/** The cleanup a task.update to resolved or cancelled started (KAI-088 lane B), if any. */
function taskCleanupLines(cleanup: unknown): string[] {
  if (cleanup === undefined || cleanup === null) return [];
  const c = cleanup as { items: Record<string, unknown>[]; error?: { code: string; message: string } | null };
  return c.error ? [`cleanup     failed: ${c.error.code} ${c.error.message}`] : cleanupLines(c.items);
}

/** `kairos task update` (KAI-091): task.update with the expected revision the caller read. */
async function taskUpdate(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["revision", "title", "status", "summary", "priority", "order-key", ...MUTATION.value], boolean: ["clear-summary", "pin", "unpin", "archive", "unarchive"] }));
  if (args.rest.length) throw new UsageError("task update does not take a child command after --");
  if (args.positionals.length !== 1) throw new UsageError("task update needs exactly one task_id");
  if (!args.has("revision")) throw new UsageError("--revision is required: pass the revision you read (the rev column of kairos task list)");
  if (args.has("summary") && args.has("clear-summary")) throw new UsageError("use --summary or --clear-summary, not both");
  if (args.has("pin") && args.has("unpin")) throw new UsageError("use --pin or --unpin, not both");
  if (args.has("archive") && args.has("unarchive")) throw new UsageError("use --archive or --unarchive, not both");
  const body: Record<string, unknown> = { task_id: args.positionals[0], expected_revision: intFlag(args, "revision", 0, 0, Number.MAX_SAFE_INTEGER) };
  for (const [flag, field] of [["title", "title"], ["status", "status"], ["summary", "summary"], ["priority", "priority"], ["order-key", "order_key"]] as const)
    if (args.has(flag)) body[field] = args.value(flag);
  if (args.has("clear-summary")) body["summary"] = null;
  if (args.has("pin")) body["pinned"] = true;
  if (args.has("unpin")) body["pinned"] = false;
  if (args.has("archive")) body["archived"] = true;
  if (args.has("unarchive")) body["archived"] = false;
  if (Object.keys(body).length === 2) throw new UsageError("task update needs at least one field to change");
  const endpoint = endpointOf(args, env);
  return printResult(ctx.io, await runMutation("task.update", body, runOptions(args, endpoint, ctx)), args.has("json"), taskUpdateLines);
}

/** One agent's receipt lines (agent.update answers { agent, receipt }; KAI-091 lane 10). */
const agentUpdateLines = (b: Record<string, unknown>) => {
  const a = (b["agent"] ?? {}) as Record<string, unknown>;
  return [`agent       ${String(a["agent_id"])}`, `title       ${a["title"] == null ? "(none)" : String(a["title"])}`,
    `description ${a["description"] == null ? "(none)" : String(a["description"])}`,
    `resolution  ${a["resolution"] == null ? "(open)" : String(a["resolution"])}`, ...(a["resolved_at"] == null ? [] : [`resolved_at ${String(a["resolved_at"])}`]),
    `revision    ${String(a["revision"])}`];
};
/** KAI-125: the resolutions `kairos agent update --resolve` takes (agent.update `resolution`). */
const AGENT_RESOLUTIONS = ["completed", "closed", "archived"] as const;

/** KAI-156: `kairos agent get` lines; `revision` is what `kairos agent update --revision` takes. */
export function agentGetLines(agent: Record<string, unknown>, taskKey: string | null, role: Record<string, unknown> | null, session: Record<string, unknown> | null, now = Date.now()): string[] {
  const status = (agent["status"] ?? null) as Record<string, unknown> | null;
  const host = hostOf(agent); // KAI-193 L6: another Mac runs it; kairosd sent its last report, never a live status.
  const runtime = (agent["runtime"] ?? null) as Record<string, unknown> | null;
  const hooksOff = agent["hooks_off"] as Record<string, unknown> | undefined; // KAI-240
  const waiting = (agent["messages_waiting"] ?? null) as Record<string, unknown> | null;
  return [
    `agent       ${String(agent["agent_id"])}`,
    `title       ${agent["title"] == null ? "(none)" : String(agent["title"])}`,
    `task        ${taskKey ?? "(key unknown)"} ${String(agent["task_id"])}`,
    ...(host === null ? [] : [agentHostLine(host, now)]),
    `provider    ${String(agent["provider"])}${agent["model"] ? ` ${String(agent["model"])}` : ""}${agent["effort"] ? ` (${String(agent["effort"])})` : ""}`,
    `role        ${role === null ? "(unknown: this kairosd does not report it)" : `${String(role["role"])} (${String(role["source"])})`}`,
    `state       ${status === null ? (host === null ? "(no status)" : reportedState(host, null, now)) : `${String(status["state"])}${status["since"] ? ` since ${String(status["since"])}` : ""}`}`,
    ...(hooksOff == null ? [] : [`messages    ${String(hooksOff["text"])}`]),
    `revision    ${String(agent["revision"] ?? "(unknown)")}`,
    `resolution  ${agent["resolution"] == null ? "(open)" : String(agent["resolution"])}${agent["resolved_at"] == null ? "" : ` at ${String(agent["resolved_at"])}`}`,
    `session     ${runtime === null ? "(none)" : `${String(runtime["session_id"])} epoch ${String(runtime["runtime_epoch"])}${session === null ? "" : ` ${String(session["state"])}`}`}`,
    ...(typeof waiting?.["text"] === "string" ? [`waiting     ${waiting["text"]}`] : []),
  ];
}

/** `kairos agent get` (KAI-156): one agent as kairosd holds it, with the revision `agent update` needs. */
async function agentGet(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({}));
  if (args.rest.length) throw new UsageError("agent get does not take a child command after --");
  if (args.positionals.length !== 1) throw new UsageError("agent get needs exactly one agent_id");
  const agentId = args.positionals[0]!;
  if (!ANY_UUID.test(agentId)) throw new UsageError("agent get takes an agent_id (a lowercase UUID)");
  const endpoint = endpointOf(args, env);
  const found = await query(endpoint, ctx.io, async (c) => {
    const answer = await c.call("agent.get", { agent_id: agentId });
    const agent = answer["agent"] as Record<string, unknown>;
    let taskKey: string | null = null;
    try {
      taskKey = (((await c.call("task.get", { task_id: agent["task_id"] }))["task"] as Record<string, unknown>)["key"] as string | undefined) ?? null;
    } catch (error) {
      if (!(error instanceof KspRequestError)) throw error;
    }
    // The current session's own state, from the task's session list (a spike session has none).
    const runtime = (agent["runtime"] ?? null) as Key | null;
    let session: Record<string, unknown> | null = null;
    if (runtime !== null) {
      let cursor: string | null = null;
      do {
        const page: Record<string, unknown> = await c.call("session.list", { task_id: agent["task_id"], ...(cursor === null ? {} : { cursor }) });
        session = (page["sessions"] as Record<string, unknown>[]).find((s) => s["session_id"] === runtime.session_id && s["runtime_epoch"] === runtime.runtime_epoch) ?? null;
        cursor = session === null ? ((page["next_cursor"] as string | null) ?? null) : null;
      } while (cursor !== null);
    }
    return { answer, agent, taskKey, session };
  });
  if (typeof found === "number") return found;
  if (args.has("json")) {
    ctx.io.out(`${JSON.stringify({ ...found.answer, task_key: found.taskKey, session: found.session })}\n`);
    return EXIT.ok;
  }
  ctx.io.out(`${agentGetLines(found.agent, found.taskKey, (found.answer["launch_role"] ?? null) as Record<string, unknown> | null, found.session).join("\n")}\n`);
  return EXIT.ok;
}

/** `kairos agent update` (KAI-091 lane 10): agent.update with the expected revision the caller read. */
async function agentUpdate(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["revision", "title", "description", "resolve", ...MUTATION.value], boolean: ["clear-title", "clear-description", "reopen"] }));
  if (args.rest.length) throw new UsageError("agent update does not take a child command after --");
  if (args.positionals.length !== 1) throw new UsageError("agent update needs exactly one agent_id");
  if (!args.has("revision")) throw new UsageError("--revision is required: pass the agent revision you read");
  if (args.has("title") && args.has("clear-title")) throw new UsageError("use --title or --clear-title, not both");
  if (args.has("description") && args.has("clear-description")) throw new UsageError("use --description or --clear-description, not both");
  if (args.has("resolve") && args.has("reopen")) throw new UsageError("use --resolve or --reopen, not both");
  if (args.has("resolve") && !(AGENT_RESOLUTIONS as readonly string[]).includes(args.value("resolve")!))
    throw new UsageError(`--resolve takes ${AGENT_RESOLUTIONS.join(", ")}`);
  const body: Record<string, unknown> = { agent_id: args.positionals[0], expected_revision: intFlag(args, "revision", 0, 0, Number.MAX_SAFE_INTEGER) };
  if (args.has("title")) body["title"] = args.value("title");
  if (args.has("clear-title")) body["title"] = null;
  if (args.has("description")) body["description"] = args.value("description");
  if (args.has("clear-description")) body["description"] = null;
  if (args.has("resolve")) body["resolution"] = args.value("resolve");
  if (args.has("reopen")) body["resolution"] = null;
  if (Object.keys(body).length === 2) throw new UsageError("agent update needs --title, --description, --resolve, --reopen, or a --clear flag");
  const endpoint = endpointOf(args, env);
  return printResult(ctx.io, await runMutation("agent.update", body, runOptions(args, endpoint, ctx)), args.has("json"), agentUpdateLines);
}

/**
 * `kairos agent role` (KAI-236): agent.update `role`, at the revision read now: the command names the
 * whole change, so there is nothing for the caller to have read first.
 */
async function agentRole(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["from", ...MUTATION.value] }));
  const [agentId, role] = args.positionals;
  if (args.rest.length || args.positionals.length !== 2 || !ANY_UUID.test(agentId!)) throw new UsageError("agent role takes an agent_id and orchestrator or engineering");
  if (role !== "orchestrator" && role !== "engineering") throw new UsageError("the role is orchestrator or engineering");
  const from = args.value("from");
  if (from !== undefined && role !== "orchestrator") throw new UsageError("--from goes with orchestrator");
  if (from !== undefined && !ANY_UUID.test(from)) throw new UsageError("--from takes an agent_id (a lowercase UUID)");
  const endpoint = endpointOf(args, env);
  const read = await query(endpoint, ctx.io, async (c) => (await c.call("agent.get", { agent_id: agentId }))["agent"] as Record<string, unknown>);
  if (typeof read === "number") return read;
  const body = { agent_id: agentId, expected_revision: read["revision"], role, ...(from === undefined ? {} : { role_from: from }) };
  return printResult(ctx.io, await runMutation("agent.update", body, runOptions(args, endpoint, ctx)), args.has("json"), (b) => {
    const a = (b["agent"] ?? {}) as Record<string, unknown>;
    return [`agent       ${String(a["agent_id"])}`, `title       ${a["title"] == null ? "(none)" : String(a["title"])}`, `role        ${String(a["role"])}`, `revision    ${String(a["revision"])}`];
  });
}

/** One agent's activity lines (agent.activity answers { agent, receipt }; KAI-104). */
const agentActivityLines = (b: Record<string, unknown>) => {
  const a = (b["agent"] ?? {}) as Record<string, unknown>;
  return [`agent       ${String(a["agent_id"])}`, `activity    ${a["activity"] == null ? "(none)" : String(a["activity"])}`,
    ...(a["activity_at"] == null ? [] : [`activity_at ${String(a["activity_at"])}`])];
};

/**
 * `kairos agent activity` (KAI-104): agent.activity sets or clears an agent's live status line.
 * No revision: the line is an observation, not a label. A phrase that starts with "-" goes after `--`.
 */
async function agentActivity(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: [...MUTATION.value], boolean: ["clear"] }));
  const [agentId, ...words] = args.positionals;
  if (agentId === undefined) throw new UsageError("agent activity needs an agent_id");
  const phrase = [...words, ...args.rest];
  if (args.has("clear") && phrase.length > 0) throw new UsageError("use a phrase or --clear, not both");
  if (!args.has("clear") && phrase.length === 0) throw new UsageError("agent activity needs a phrase in quotes, or --clear");
  if (phrase.length > 1) throw new UsageError("agent activity takes one phrase; quote it, as in: kairos agent activity <agent_id> \"creating pipeline filter…\"");
  const body: Record<string, unknown> = { agent_id: agentId, text: args.has("clear") ? null : phrase[0] };
  const endpoint = endpointOf(args, env);
  return printResult(ctx.io, await runMutation("agent.activity", body, runOptions(args, endpoint, ctx)), args.has("json"), agentActivityLines);
}

/** KAI-154: how long `kairos agent message` waits for the agent to want input, by default. */
const AGENT_MESSAGE_GRACE_MINUTES = 30;

/**
 * `kairos agent message` (KAI-154): types one message into an agent's live session. It is a resume
 * schedule (KAI-128) that fires now: kairosd delivers it when the session waits for input, refuses a
 * session that is gone, and gives up after the grace period. The QChat Orchestrator answers agents with it.
 */
async function agentMessage(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["grace-minutes", ...MUTATION.value] }));
  const [agentId, ...words] = args.positionals;
  if (agentId === undefined || !UUID_V7.test(agentId)) throw new UsageError("agent message needs the agent's id (a lowercase UUIDv7)");
  const text = [...words, ...args.rest].join(" ").trim();
  if (text === "") throw new UsageError("agent message needs the message text in quotes");
  const grace = intFlag(args, "grace-minutes", AGENT_MESSAGE_GRACE_MINUTES, 1, 24 * 60);
  const endpoint = endpointOf(args, env);
  const agent = await query(endpoint, ctx.io, async (c) => (await c.call("agent.get", { agent_id: agentId }))["agent"] as Record<string, unknown> | null);
  if (typeof agent === "number") return agent;
  if (agent === null || typeof agent["task_id"] !== "string") {
    ctx.io.err(`No agent ${agentId} exists in this Kairos.\n`);
    return EXIT.failed;
  }
  const now = ctx.now?.() ?? Date.now();
  const schedule = {
    action: "resume", task_id: agent["task_id"], agent_id: agentId, title: "Message from QChat", prompt: text,
    fire_at: new Date(now).toISOString(), expires_at: new Date(now + grace * 60_000).toISOString(),
  };
  // KAI-193 L6: another Mac's agent: kairosd sends the message to that Mac, which delivers it.
  const host = hostOf(agent);
  return printResult(ctx.io, await runMutation("schedule.add", { schedule }, runOptions(args, endpoint, ctx)), args.has("json"),
    (b) => [...(host === null ? [] : [`sent to     ${host.label}, which runs the agent`]), ...scheduleLines("schedule.add", b, ctx.timeZone)]);
}

/** A `kairos settings set` value: JSON when it parses (true, false, null, numbers, quoted text), else the text itself. */
export function settingValue(raw: string): unknown {
  const text = raw.trim();
  try { return JSON.parse(text); } catch { return text; }
}

/** `kairos settings show|set` (KAI-154): settings.get and settings.update, so the QChat App assistant changes settings the way Settings does. */
async function settingsCommand(verb: string | undefined, argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: [...MUTATION.value] }));
  const endpoint = endpointOf(args, env);
  const show = (b: Record<string, unknown>): string[] => {
    const settings = (b["settings"] ?? {}) as Record<string, unknown>;
    return [...Object.keys(settings).sort().map((key) => `${key.padEnd(30)} ${JSON.stringify(settings[key])}`), ...(b["malformed"] === true ? ["settings.json does not parse; fix it before changing settings"] : [])];
  };
  if (verb === "show" || verb === "get") {
    if (args.positionals.length > 1 || args.rest.length) throw new UsageError("settings show takes at most one key");
    const got = await query(endpoint, ctx.io, (c) => c.call("settings.get", {}));
    if (typeof got === "number") return got;
    const key = args.positionals[0];
    if (key !== undefined) {
      const settings = (got["settings"] ?? {}) as Record<string, unknown>;
      if (!(key in settings)) { ctx.io.err(`No setting ${key}; run kairos settings show for the list.\n`); return EXIT.failed; }
      ctx.io.out(args.has("json") ? `${JSON.stringify(settings[key])}\n` : `${key} ${JSON.stringify(settings[key])}\n`);
      return EXIT.ok;
    }
    ctx.io.out(args.has("json") ? `${JSON.stringify(got)}\n` : `${show(got).join("\n")}\n`);
    return EXIT.ok;
  }
  if (verb === "set") {
    const words = [...args.positionals, ...args.rest];
    if (words.length !== 2) throw new UsageError("settings set takes <key> <value>; quote text with spaces");
    const [key, raw] = words as [string, string];
    const got = await query(endpoint, ctx.io, (c) => c.call("settings.get", {}));
    if (typeof got === "number") return got;
    if (!(key in ((got["settings"] ?? {}) as Record<string, unknown>))) {
      ctx.io.err(`No setting ${key}; run kairos settings show for the list.\n`);
      return EXIT.failed;
    }
    const changed = await query(endpoint, ctx.io, (c) => c.call("settings.update", { command_id: args.value("command-id") ?? uuidv7(Date.now()), changes: { [key]: settingValue(raw) } }));
    if (typeof changed === "number") return changed;
    const value = ((changed["settings"] ?? {}) as Record<string, unknown>)[key];
    ctx.io.out(args.has("json") ? `${JSON.stringify(changed)}\n` : `settings.update done\n  ${key} ${JSON.stringify(value)}\n`);
    return EXIT.ok;
  }
  throw new UsageError(`unknown settings command ${verb ?? "(none)"}; use show or set`);
}

async function setupList(group: string, argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const task = group === "task";
  const args = parseArgs(argv, spec({ value: ["limit", "cursor", ...(task ? ["project"] : [])], boolean: ["all"], repeat: task ? ["status"] : [] }));
  if (args.positionals.length || args.rest.length) throw new UsageError(`${group} list takes flags only`);
  const limit = intFlag(args, "limit", 100, 1, 500);
  const result = await query(endpointOf(args, env), ctx.io, async (connection) => {
    const rows: Record<string, unknown>[] = [];
    let cursor = args.value("cursor") ?? null;
    const seen = new Set<string>();
    do {
      const page = await connection.call(`${group}.list`, { limit, cursor,
        ...(task && args.has("project") ? { project_id: args.value("project") } : {}),
        ...(task && args.values("status").length ? { statuses: args.values("status") } : {}),
      });
      rows.push(...page[task ? "tasks" : "projects"] as Record<string, unknown>[]);
      cursor = page["next_cursor"] as string | null;
      if (cursor !== null) {
        if (seen.has(cursor)) throw new Error(`${group}.list repeated its cursor`);
        seen.add(cursor);
      }
    } while (args.has("all") && cursor !== null);
    return { rows, next_cursor: cursor };
  });
  if (typeof result === "number") return result;
  if (args.has("json")) ctx.io.out(`${JSON.stringify({ [task ? "tasks" : "projects"]: result.rows, next_cursor: result.next_cursor })}\n`);
  else {
    // KAI-091: the revision column is what `kairos task update --revision` takes.
    ctx.io.out([task ? "task_id                               rev  key  status  title" : "project_id                            name",
      ...result.rows.map((r) => task ? [r["task_id"], r["revision"], r["key"], r["status"], r["title"]].join("  ") : [r["project_id"], r["name"]].join("  "))].join("\n") + "\n");
    if (result.next_cursor) ctx.io.out(`more: kairos ${group} list --cursor ${result.next_cursor} (or --all)\n`);
  }
  return EXIT.ok;
}

/**
 * KAI-130: the providers a QChat turn may start an agent with. KAI-154 / KAI-301: Codex, Copilot,
 * Antigravity, and Kimi too, so the Orchestrator can hand work across every installed provider.
 */
const QCHAT_PROVIDERS = ["claude", "codex", "copilot", "antigravity", "kimi"];

/** The first executable named `name` on PATH, or null. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env["PATH"] ?? "").split(":")) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const path = join(dir, name);
    try {
      accessSync(path, constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch { /* next */ }
  }
  return null;
}

async function sessionCreate(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["task", "agent", "cwd", "cols", "rows", "provider", "repository", "base", "binary", "codex-home", "prompt", "provider-session", "role", "permissions", "exit-when-idle", "node", "folder", "host", ...MUTATION.value], boolean: ["exit-when-done", "worktree", "no-worktree"], repeat: ["env", "resume-arg"] }));
  if (args.positionals.length > 0) throw new UsageError(`unexpected ${args.positionals[0]}: put the command after --`);
  let task = args.value("task");
  const agent = args.value("agent");
  const provider = args.value("provider");
  const placed = !task && provider !== undefined;
  if (placed && !args.value("prompt")?.trim()) throw new UsageError("session create --provider without --task needs --prompt, so kairosd can place the launch");
  if (!placed && args.has("provider-session")) throw new UsageError("--provider-session places a launch that has no --task");
  // KAI-124: with --task, --prompt is the new agent's first prompt (launch only, never replayed).
  const firstPrompt = !placed && args.has("prompt") ? (args.value("prompt") ?? "").trim() : "";
  if (!placed && args.has("prompt") && (provider !== "claude" && provider !== "codex" && provider !== "copilot" && provider !== "gemini" && provider !== "antigravity" && provider !== "openrouter" && provider !== "grok" && provider !== "opencode")) throw new UsageError("--prompt with --task needs --provider claude, codex, copilot, gemini, antigravity, openrouter, grok, or opencode (Kimi and generic commands take no launch prompt)");
  if (!placed && args.has("prompt") && firstPrompt === "") throw new UsageError("--prompt must not be empty");
  const role = args.value("role");
  if (role !== undefined && role !== "engineering" && role !== "orchestrator") throw new UsageError("--role must be engineering or orchestrator");
  if (role !== undefined && provider === undefined) throw new UsageError("--role needs --provider");
  if (args.has("permissions") && provider === undefined) throw new UsageError("--permissions needs --provider");
  if (args.has("node") && provider === undefined) throw new UsageError("--node needs --provider");
  // KAI-327: where a new agent works; an agent that exists keeps its workspace.
  const environment = environmentFlags(args, ctx.cwd ?? process.cwd());
  const [environmentFlag] = ["worktree", "no-worktree", "folder"].filter((flag) => args.has(flag));
  if (environmentFlag !== undefined && (provider === undefined || agent !== undefined)) throw new UsageError(`--${environmentFlag} is for a new agent: --provider without --agent`);
  // KAI-156: end the session once the agent has been idle (turn ended, nothing pending) this many minutes.
  if (args.has("exit-when-idle") && args.has("exit-when-done")) throw new UsageError("--exit-when-idle and --exit-when-done contradict each other; --exit-when-done is --exit-when-idle 0");
  const idleExitMinutes = args.has("exit-when-done") ? 0 : args.has("exit-when-idle") ? intFlag(args, "exit-when-idle", 0, 0, 1440) : undefined;
  if (idleExitMinutes !== undefined && provider === undefined) throw new UsageError(`--${args.has("exit-when-done") ? "exit-when-done" : "exit-when-idle"} needs --provider`);
  if ((!task && !placed) || (provider === undefined && !agent)) throw new UsageError("session create needs --task and --agent (or --provider for a new agent)");
  // KAI-193 L6: --host launches on another of your Macs through this Mac's kairosd (owner.request).
  const hostName = args.value("host");
  if (hostName !== undefined) {
    if (!hostName.trim()) throw new UsageError(`--host takes a host_id, a ${THIS_HOST}'s label, or this`);
    if (placed) throw new UsageError(`--host needs --task: a launch without one is placed from this ${THIS_HOST}'s folder`);
    if (provider === undefined) throw new UsageError(`--host needs --provider: a command with --cwd and --env runs on this ${THIS_HOST}`);
    if (args.has("node")) throw new UsageError(`--host and --node contradict each other: --node names a cluster node of this ${THIS_HOST}`);
  }
  // KAI-130: a QChat turn (kairosd sets KAIROS_QCHAT_CHILD=1) may start an agent of an installed provider, never
  // a command, another binary, or extra provider arguments, which would run outside the turn's permission mode.
  if (env["KAIROS_QCHAT_CHILD"] === "1") {
    if (provider === undefined || !QCHAT_PROVIDERS.includes(provider)) throw new UsageError(`QChat starts agents only with --provider ${QCHAT_PROVIDERS.join(", ")}; ask the user to launch anything else from Kairos`);
    // KAI-154: --binary for Codex is ignored (the installed codex on PATH runs; the orchestrator rules name it).
    for (const flag of provider === "codex" ? ["codex-home"] : ["binary", "codex-home"]) {
      if (args.has(flag)) throw new UsageError(`QChat cannot pass --${flag}; kairosd finds the installed provider`);
    }
    if (args.has("permissions")) throw new UsageError("QChat cannot override provider permissions; the provider Settings decide them");
    if (args.rest.length > 0) throw new UsageError("QChat cannot pass provider arguments after --; the provider's Settings decide them");
  }
  let binary = args.value("binary");
  if (env["KAIROS_QCHAT_CHILD"] === "1" && (provider === "codex" || provider === "kimi")) {
    const kimiDefault = provider === "kimi" && env["HOME"] ? join(env["HOME"], ".kimi-code", "bin", "kimi") : null;
    binary = onPath(provider, env) ?? (kimiDefault !== null && (() => { try { accessSync(kimiDefault, constants.X_OK); return statSync(kimiDefault).isFile(); } catch { return false; } })() ? kimiDefault : undefined);
    if (binary === undefined) {
      const label = provider === "codex" ? "Codex" : "Kimi";
      throw new UsageError(`${label} is not installed on this ${THIS_HOST} (no ${provider} on PATH); hand the work to another provider, or ask the user to install ${label}`);
    }
  }
  const tty = ctx.stdout as { columns?: number; rows?: number } | undefined;
  const dims = {
    cols: intFlag(args, "cols", Math.min(500, tty?.columns ?? 80), 1, 500),
    rows: intFlag(args, "rows", Math.min(200, tty?.rows ?? 24), 1, 200),
  };
  if (provider !== undefined) {
    for (const flag of ["cwd", "env", "resume-arg"]) {
      if (args.has(flag)) throw new UsageError(`--${flag} is unavailable with --provider; kairosd owns the workspace and launch environment`);
    }
  } else {
    for (const flag of ["repository", "base", "binary", "codex-home"]) {
      if (args.has(flag)) throw new UsageError(`--${flag} needs --provider`);
    }
  }
  const body = provider !== undefined ? providerCreateBody({
    task: task ?? null, agent: agent ?? null, provider, argv: args.rest, ...dims,
    ...(firstPrompt === "" ? {} : { prompt: firstPrompt }), ...(role === undefined ? {} : { role }),
    ...(idleExitMinutes === undefined ? {} : { idleExitMinutes }),
    repository: args.value("repository"), base: args.value("base"),
    binary, codexHome: args.value("codex-home"), permissions: args.value("permissions"), node: args.value("node"), environment,
    ...(placed ? { placement: {
      cwd: ctx.cwd ?? process.cwd(), prompt: args.value("prompt")!,
      ...(args.has("provider-session") ? { provider_session_id: args.value("provider-session") } : {}),
    } } : {}),
  }) : createBody(
    {
      task: task!,
      agent: agent!,
      argv: args.rest,
      cwd: args.value("cwd") ?? ctx.cwd ?? process.cwd(),
      ...dims,
      env: args.values("env"),
      resumeArgv: args.values("resume-arg"),
    },
    env,
  );
  const endpoint = endpointOf(args, env);
  // KAI-124: a provider launch takes the task's key (KAI-7) as well as its task_id. Looked up only
  // after every flag is validated, so a usage error never connects.
  if (provider !== undefined && task !== undefined && !UUID_V7.test(task)) {
    const found = await query(endpoint, ctx.io, (connection) => findTask(connection, task!));
    if (typeof found === "number") return found;
    task = found["task_id"] as string;
    body["task_id"] = task;
  }
  if (hostName !== undefined) {
    const target = await query(endpoint, ctx.io, async (c) => {
      const { members, selfLabel } = await readMembers(c);
      const host = pickHost(hostName, members, selfLabel);
      if (host.self) return { host, refusal: null };
      const taskRow = await findTask(c, task!);
      return { host, refusal: await launchRefusal(c, host, String(taskRow["project_id"])) };
    });
    if (typeof target === "number") return target;
    if (!target.host.self) {
      if (target.refusal !== null) {
        ctx.io.err(`session.create not sent to ${target.host.label}: ${target.refusal}\n`);
        return EXIT.failed;
      }
      return remoteSessionCreate(target.host, body, firstPrompt, task!, args, endpoint, ctx);
    }
  }
  const result = await runMutation("session.create", body, runOptions(args, endpoint, ctx));
  const code = printResult(ctx.io, result, args.has("json"), (b) => [...keyLines(b), ...(typeof b["agent_id"] === "string" ? [`agent       ${b["agent_id"]}`] : []), ...(b["placement"] ? placementSummary(b["placement"] as Record<string, unknown>) : [])]);
  // KAI-124: like the desktop's New Agent sheet, the first prompt goes to the task placement agent,
  // which names the new agent and records its role. A failure here never fails the launch.
  const created = result.status === "done" && result.response?.ok ? result.response.body : null;
  if (code === EXIT.ok && firstPrompt !== "" && created !== null && created["created"] === true && typeof created["agent_id"] === "string") {
    const recorded = await query(endpoint, { out: () => {}, err: (text: string) => ctx.io.err(`kairos did not record the prompt for naming: ${text}`) }, (c) => c.call("prompt.record", {
      command_id: uuidv7(Date.now()), task_id: task, agent_id: created["agent_id"], prompt: firstPrompt, task_created: false, name_agent: ["title", "description"],
    }));
    if (typeof recorded === "number") ctx.io.err("The agent runs; name it with kairos agent update.\n");
  }
  return code;
}

/** A session.create answer's lines, also for one another Mac ran (KAI-193 L6). */
const createdLines = (b: Record<string, unknown>): string[] => [...keyLines(b), ...(typeof b["agent_id"] === "string" ? [`agent       ${b["agent_id"]}`] : [])];

/**
 * KAI-193 L6: `session create --host`: the launch, then the first prompt's record, run on the Mac
 * `host` names, sent through this Mac's kairosd (owner.request) as New Task does. The inner body
 * carries the same command_id, so a retry replays the owner's receipt and never launches twice.
 */
async function remoteSessionCreate(host: { host_id: string; label: string }, body: Record<string, unknown>, firstPrompt: string, taskId: string, args: Parsed, endpoint: Endpoint, ctx: RunContext): Promise<ExitCode> {
  const options = runOptions(args, endpoint, ctx);
  const commandId = options.commandId ?? uuidv7(Date.now());
  const inner = { type: "session.create", body: { ...body, command_id: commandId } };
  const result = ownerResult(await runMutation("owner.request", { host_id: host.host_id, ...inner }, { ...options, commandId }), inner);
  const code = printResult(ctx.io, result, args.has("json"), (b) => [...createdLines(b), `host        ${host.label} (the agent runs there; this ${THIS_HOST} lists it once sync brings it over)`]);
  const created = result.status === "done" && result.response?.ok ? result.response.body : null;
  if (code === EXIT.ok && firstPrompt !== "" && created !== null && created["created"] === true && typeof created["agent_id"] === "string") {
    const recordId = uuidv7(Date.now());
    const recorded = await query(endpoint, { out: () => {}, err: (text: string) => ctx.io.err(`kairos did not record the prompt for naming on ${host.label}: ${text}`) }, (c) => c.call("owner.request", {
      command_id: recordId, host_id: host.host_id, type: "prompt.record",
      body: { command_id: recordId, task_id: taskId, agent_id: created["agent_id"], prompt: firstPrompt, task_created: false, name_agent: ["title", "description"] },
    }));
    if (typeof recorded === "number") ctx.io.err("The agent runs; name it with kairos agent update.\n");
  }
  return code;
}

const placementSummary = (p: Record<string, unknown>): string[] => {
  const lines = [`status      ${String(p["status"])} (${String(p["reason"])})`, `message     ${String(p["message"])}`];
  if (p["project_id"] !== null) lines.push(`project     ${String(p["project_name"])} ${String(p["project_id"])}`);
  if (p["task_id"] !== null) lines.push(`task        ${String(p["task_key"])} ${String(p["task_title"])}${p["task_created"] ? " (created)" : ""}`);
  if (p["agent_id"] !== null) lines.push(`agent       ${String(p["agent_id"])}`);
  if (p["repository_path"] !== null) lines.push(`repository  ${String(p["repository_path"])}`);
  if (p["workspace_path"] !== null) lines.push(`workspace   ${String(p["workspace_path"])} ${String(p["branch"] ?? "")}`.trimEnd());
  if ((p["candidates"] as unknown[] | undefined)?.length) lines.push(`candidates  ${(p["candidates"] as string[]).join(", ")}`);
  if (p["remediation"] !== null) lines.push(`next        ${String(p["remediation"])}`);
  lines.push(`record      ${String(p["record_path"])}`);
  return lines;
};

/** `kairos placement`: Focus Queue-style placement (KAI-088). blocked-conflict exits 1; stop source edits then. */
async function placement(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["prompt", "task", "cwd", "provider-session", ...MUTATION.value], boolean: ["no-create"] }));
  if (args.positionals.length || args.rest.length) throw new UsageError("placement takes flags only");
  const body: Record<string, unknown> = {
    cwd: resolve(ctx.cwd ?? process.cwd(), args.value("cwd") ?? "."),
    prompt: args.value("prompt") ?? "",
    create: !args.has("no-create"),
    ...(args.has("task") ? { task_id: args.value("task") } : {}),
    ...(args.has("provider-session") ? { provider_session_id: args.value("provider-session") } : {}),
  };
  const endpoint = endpointOf(args, env);
  const result = await runMutation("placement.resolve", body, runOptions(args, endpoint, ctx));
  const code = printResult(ctx.io, result, args.has("json"), (b) => placementSummary(b["placement"] as Record<string, unknown>));
  const placed = result.status === "done" && result.response?.ok ? (result.response.body["placement"] as Record<string, unknown> | undefined) : undefined;
  return code === EXIT.ok && placed?.["status"] === "blocked-conflict" ? EXIT.failed : code;
}

async function sessionResume(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: MUTATION.value }));
  const sessionId = args.positionals[0];
  if (!sessionId || args.positionals.length !== 1 || args.rest.length > 0) throw new UsageError("session resume needs exactly one session_id");
  const endpoint = endpointOf(args, env);
  const result = await runMutation("session.resume", { session_id: sessionId }, runOptions(args, endpoint, ctx));
  return printResult(ctx.io, result, args.has("json"), (body) => resumeLines(body, result));
}

/** KAI-220: close one agent safely; only `session resume` continues it. */
async function sessionPause(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["deadline-ms", ...MUTATION.value] }));
  const sessionId = args.positionals[0];
  if (!sessionId || args.positionals.length !== 1 || args.rest.length > 0) throw new UsageError("session pause needs exactly one session_id");
  const endpoint = endpointOf(args, env);
  const body = { session_id: sessionId, deadline_ms: intFlag(args, "deadline-ms", 10_000, 1_000, 15_000) };
  const result = await runMutation("session.pause", body, runOptions(args, endpoint, ctx));
  return printResult(ctx.io, result, args.has("json"), (b) => pauseLines(body, b));
}

function pauseLines(request: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const session = String(request["session_id"]);
  const how = b["outcome"] === "suspended" ? "paused" : b["outcome"] === "forced" ? "paused (ended at the deadline)" : "had already ended; nothing to pause";
  return [`session     ${session} epoch ${String(b["runtime_epoch"])}`, `state       ${how}`, `resumes     kairos session resume ${session}`];
}

/** KAI-220: close every live agent safely and keep it paused until Kairos comes back, `session resume-paused`, or the hold ends. */
async function sessionPauseAll(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["hold-minutes", "deadline-ms", ...MUTATION.value] }));
  if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError("session pause-all takes no arguments");
  const endpoint = endpointOf(args, env);
  const hold = args.has("hold-minutes") ? intFlag(args, "hold-minutes", 60, 1, 1_440) : null;
  const body = { reason: "pause", deadline_ms: intFlag(args, "deadline-ms", 10_000, 1_000, 15_000), ...(hold === null ? {} : { hold_ms: hold * 60_000 }) };
  const result = await runMutation("session.suspend_for_restart", body, runOptions(args, endpoint, ctx));
  return printResult(ctx.io, result, args.has("json"), (b) => suspendLines(body, b));
}

/** A session.suspend_for_restart answer; for a KAI-220 pause, also when its agents resume. */
function suspendLines(request: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const counts = `${String(Number(b["suspended"]) + Number(b["forced"]))} agents (${String(b["forced"])} ended at the deadline, ${String(b["already_ended"])} had already ended)`;
  if (request["reason"] !== "pause") return [`suspended   ${counts}`];
  const hold = typeof request["hold_ms"] === "number" ? `in ${request["hold_ms"] / 60_000} min, ` : "";
  return [`paused      ${counts}`, `resumes     ${hold}when Kairos next starts, or: kairos session resume-paused`];
}

const resumePausedLines = (b: Record<string, unknown>): string[] => [`resuming    ${String(b["paused"])} paused agents, 2 s apart`];

/** KAI-220: resume every paused agent now. */
async function sessionResumePaused(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: MUTATION.value }));
  if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError("session resume-paused takes no arguments");
  const endpoint = endpointOf(args, env);
  const result = await runMutation("session.resume_paused", {}, runOptions(args, endpoint, ctx));
  return printResult(ctx.io, result, args.has("json"), resumePausedLines);
}

async function sessionTerminate(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["epoch", "grace-ms", ...MUTATION.value] }));
  const endpoint = endpointOf(args, env);
  const found = await keyFor(args, endpoint, ctx.io);
  if (typeof found === "number") return found;
  const { host, ...key } = found;
  const body = { ...key, grace_ms: intFlag(args, "grace-ms", 1_000, 0, 30_000) };
  const result = await runMutation("session.terminate", body, runOptions(args, endpoint, ctx));
  // KAI-193 L6: another Mac's session: kairosd sends the terminate to that Mac, which runs it.
  return printResult(ctx.io, result, args.has("json"), (b) => [`session     ${key.session_id} epoch ${key.runtime_epoch}`, ...(host ? [`host        ${host.label}`] : []), `state       ${String(b["state"])}`]);
}

/** KAI-156: why kairosd ended a session itself (SessionView.end_cause), as one indented line. */
export function endCauseLine(cause: unknown): string {
  const c = cause as { reason?: unknown; idle_minutes?: unknown; idle_since?: unknown; by?: unknown; paused_at?: unknown } | null | undefined;
  if (c?.reason === "paused") return `\n    paused: ${c.by === "user" ? "by you, until you resume it" : "by Kairos, until it next starts"}, since ${String(c.paused_at)}`;
  if (c?.reason !== "idle_exit") return "";
  const idle = c.idle_minutes === 0 ? "its turn ended (--exit-when-done)" : `idle ${String(c.idle_minutes)} min (--exit-when-idle)`;
  return `\n    ended: idle exit, ${idle}, idle since ${String(c.idle_since)}`;
}

async function sessionList(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["task", "limit", "cursor", "host"], boolean: ["all"], repeat: ["state"] }));
  if (args.positionals.length > 0) throw new UsageError(`unexpected ${args.positionals[0]}`);
  if (args.has("host") && !args.value("host")?.trim()) throw new UsageError(`--host takes a host_id, a ${THIS_HOST}'s label, or this`);
  const endpoint = endpointOf(args, env);
  const filter: Record<string, unknown> = {};
  if (args.values("state").length > 0) filter["states"] = args.values("state");
  if (args.has("limit")) filter["limit"] = intFlag(args, "limit", 100, 1, 500);
  const outcome = await query(endpoint, ctx.io, async (c) => {
    // KAI-193 L6: --host keeps one Mac's rows; an unknown Mac is a usage error naming the members.
    let host: ResolvedHost | null = null;
    if (args.has("host")) {
      const { members, selfLabel } = await readMembers(c);
      host = pickHost(args.value("host")!, members, selfLabel);
    }
    // KAI-156: --task takes a key (any case) or a task_id, as `kairos schedule` does.
    if (args.has("task")) {
      const taskId = await taskIdFor(c, args.value("task") ?? "");
      if (taskId === null) return null;
      filter["task_id"] = taskId;
    }
    const sessions: Record<string, unknown>[] = [];
    let cursor = args.value("cursor") ?? null;
    let next: string | null = null;
    do {
      const page: Record<string, unknown> = await c.call("session.list", { ...filter, ...(cursor === null ? {} : { cursor }) });
      sessions.push(...(page["sessions"] as Record<string, unknown>[]).filter((s) => host === null || onHost(s, host)));
      next = (page["next_cursor"] as string | null) ?? null;
      cursor = next;
    } while (args.has("all") && next !== null);
    const statuses = args.has("json") ? undefined : await readTaskStatuses(c, filter["task_id"] as string | undefined, sessions as (Record<string, unknown> & Key)[]);
    return { sessions, next_cursor: next, statuses };
  });
  if (typeof outcome === "number") return outcome;
  if (outcome === null) {
    ctx.io.err(`No task named ${args.value("task")!.toUpperCase()} exists in this Kairos.\n`);
    return EXIT.failed;
  }
  if (args.has("json")) {
    ctx.io.out(`${JSON.stringify({ sessions: outcome.sessions, next_cursor: outcome.next_cursor })}\n`);
    return EXIT.ok;
  }
  const now = Date.now();
  const rows = outcome.sessions.map((s) => {
    // KAI-193 L6: another Mac's session shows that Mac and its last report, never a live status of its own.
    const host = hostOf(s);
    if (host !== null) return mirroredSessionRow(s, host, now);
    return [String(s["session_id"]), String(s["runtime_epoch"]).padStart(5), `${String(s["cols"])}x${String(s["rows"])}`.padEnd(7), formatStatus(s as SessionStatusInput, now, outcome.statuses?.get(sessionStatusKey(s as Record<string, unknown> & Key)))].join("  ") +
    (s["remediation"] ? `\n    remediation: ${String(s["remediation"])}` : "") + endCauseLine(s["end_cause"]);
  });
  ctx.io.out(`${["session_id                            epoch  size     status", ...rows].join("\n")}\n`);
  if (outcome.next_cursor) ctx.io.out(`more: kairos session list --cursor ${outcome.next_cursor} (or --all)\n`);
  return EXIT.ok;
}

async function sessionAttach(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["epoch", "view-id"], boolean: ["read-only", "takeover"] }));
  if (args.has("read-only") && args.has("takeover")) throw new UsageError("--read-only and --takeover contradict each other");
  const endpoint = endpointOf(args, env);
  const found = await keyFor(args, endpoint, ctx.io);
  if (typeof found === "number") return found;
  const { host, ...key } = found;
  return attach({
    endpoint,
    key,
    ...(host ? { host: { label: host.label } } : {}), // KAI-193 L6: kairosd relays another Mac's terminal.
    viewId: args.value("view-id") ?? `cli-${randomUUID()}`,
    readOnly: args.has("read-only"),
    takeover: args.has("takeover"),
    stdin: (ctx.stdin ?? process.stdin) as NodeJS.ReadStream,
    stdout: (ctx.stdout ?? process.stdout) as NodeJS.WriteStream,
    err: (text) => ctx.io.err(text),
  });
}

/** The scope and target for a Context command; an agent's shell asks kairosd who it is only when --target is absent. */
async function scopeTarget(args: Parsed, endpoint: Endpoint, io: Io, auth: RuntimeAuth | null): Promise<{ scope: ReturnType<typeof scopeOf>; target: string } | ExitCode> {
  const scope = scopeOf(args.value("scope"));
  const given = args.value("target");
  if (scope === "user" || given !== undefined || auth === null) return { scope, target: targetFor(scope, given, null) };
  const identity = await query(endpoint, io, agentIdentity, auth);
  if (typeof identity === "number") return identity;
  return { scope, target: targetFor(scope, undefined, identity) };
}

/** A placement prints its M6 receipt, then the command receipt; anything else prints as every Mutation does. */
function printPlacement(io: Io, result: RunResult, json: boolean): ExitCode {
  const delivered = result.status === "done" && result.response?.ok ? result.response.body : null;
  if (delivered === null) return printResult(io, result, json, () => []);
  if (json) io.out(`${JSON.stringify(result)}\n`);
  else io.out([`${result.type} ${String(delivered["outcome"] ?? "done")}`, ...placementLines(delivered).map((l) => `  ${l}`), ...receiptLines(result)].join("\n") + "\n");
  return placementExit(delivered);
}

async function dataPlace(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["scope", "target", "text", ...MUTATION.value] }));
  if (args.positionals.length || args.rest.length) throw new UsageError("data place takes --scope, --target and --text; quote the fact as one --text value");
  const text = args.value("text");
  if (text === undefined) throw new UsageError("--text is required");
  const auth = reportAuth(env);
  const endpoint = endpointOf(args, env);
  const where = await scopeTarget(args, endpoint, ctx.io, auth);
  if (typeof where === "number") return where;
  const options = runOptions(args, endpoint, ctx, auth);
  return printPlacement(ctx.io, await runMutation("data.place", placeBody(where.scope, where.target, text), options), args.has("json"));
}

async function dataEnsure(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: MUTATION.value }));
  if (args.positionals.length || args.rest.length) throw new UsageError("data ensure takes no arguments");
  const endpoint = endpointOf(args, env);
  return printResult(ctx.io, await runMutation("data.ensure", {}, runOptions(args, endpoint, ctx)), args.has("json"), ensureLines);
}

async function contextRead(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["scope", "target"] }));
  if (args.positionals.length || args.rest.length) throw new UsageError("context read takes --scope and --target");
  const auth = reportAuth(env);
  const endpoint = endpointOf(args, env);
  const where = await scopeTarget(args, endpoint, ctx.io, auth);
  if (typeof where === "number") return where;
  const body = await query(endpoint, ctx.io, (c) => c.call("context.read", { scope: where.scope, target_id: where.target, kind: "facts" }), auth);
  if (typeof body === "number") return body;
  ctx.io.out(args.has("json") ? `${JSON.stringify(body)}\n` : contextText(where.scope, where.target, body));
  return EXIT.ok;
}

async function receipt(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const [verb, ...rest] = argv;
  const args = parseArgs(rest, spec({}));
  const journal = new Journal(endpointOf(args, env).journalDir);
  if (verb === "list") {
    const { entries, unreadable } = journal.list();
    if (args.has("json")) ctx.io.out(`${JSON.stringify({ entries, unreadable })}\n`);
    else {
      ctx.io.out(`${["command_id                            type               status   outcome                 created", ...entries.map(journalRow)].join("\n")}\n`);
      for (const name of unreadable) ctx.io.err(`unreadable journal file: ${name}\n`);
    }
    return EXIT.ok;
  }
  if (verb === "show") {
    const id = args.positionals[0];
    if (id === undefined) throw new UsageError("receipt show needs a command_id");
    const entry = journal.read(id);
    if (entry === null) {
      ctx.io.err(`no journal entry for ${id} in ${journal.dir}\n`);
      return EXIT.refused;
    }
    ctx.io.out(args.has("json") ? `${JSON.stringify(entry)}\n` : journalDetail(entry));
    return EXIT.ok;
  }
  throw new UsageError("receipt needs list or show");
}

async function retry(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["retries", "timeout-ms", "text"] }));
  const id = args.positionals[0];
  if (id === undefined || args.positionals.length > 1) throw new UsageError("retry needs exactly one command_id");
  const endpoint = endpointOf(args, env);
  const peek = new Journal(endpoint.journalDir).read(id);
  if (peek !== null && args.has("text") && peek.type !== "data.place" && !LIBRARY_TEXT_TYPES.has(peek.type)) throw new UsageError("--text applies only to a data.place command (or a library commit or document)");
  if (peek !== null && factRedacted(peek) && !args.has("text")) {
    // The journal holds no fact text, so it cannot resend; a finished placement's receipt is already here.
    if (peek.status === "pending" || peek.response === null) {
      ctx.io.err(`cannot retry ${id}: its outcome is unknown and the journal keeps no fact text. Run: kairos retry ${id} --text <the same fact>\n`);
      return EXIT.refused;
    }
    ctx.io.err(`${id}: the receipt below is from the journal; pass --text <the same fact> to ask kairosd again\n`);
    const stored: RunResult = { command_id: peek.command_id, type: peek.type, input_hash: peek.input_hash, status: peek.status, response: peek.response, transport: null, attempts: peek.attempts.length, receipt: receiptOf(peek.response), receipt_problems: [], journaled: true };
    if (peek.type !== "data.place") return printResult(ctx.io, stored, args.has("json"), (b) => libraryLines(peek.type, b)); // KAI-115
    return printPlacement(ctx.io, stored, args.has("json"));
  }
  // A placement or library command sent from an agent's shell is asked again with that shell's report token.
  // library.delete (KAI-156) is sent with the CLI token everywhere, so its retry is too.
  const reported = peek?.type === "data.place" || (peek?.type.startsWith("library.") === true && peek.type !== "library.delete");
  const options = runOptions(args, endpoint, ctx, reported ? reportAuth(env) : null);
  const entry = options.journal.read(id);
  if (entry === null) {
    ctx.io.err(`no journal entry for ${id} in ${options.journal.dir}; only commands this user's CLI sent can be retried\n`);
    return EXIT.refused;
  }
  let body: Record<string, unknown>;
  try {
    body = restore(entry, env, { text: args.value("text") });
  } catch (error) {
    ctx.io.err(`cannot retry ${id}: ${(error as Error).message}\n`);
    return EXIT.refused;
  }
  const sent = await resendMutation(entry, body, options);
  const result = entry.type === "owner.request" ? ownerResult(sent, ownerInner(body)) : sent; // KAI-193 L6
  if (entry.type === "data.place") return printPlacement(ctx.io, result, args.has("json"));
  return printResult(ctx.io, result, args.has("json"), (b) => {
    if (entry.type === "project.create") return [`project     ${String(b["project_id"])}`, `name        ${String(b["name"])}`];
    if (entry.type === "project.add_repository") return [`project     ${String(b["project_id"])}`, `repository  ${String(b["repository_id"])}`];
    if (entry.type === "project.setup") return projectSetupLines(b); // KAI-110 lane 3
    if (entry.type === "project.update") return projectUpdateLines(b); // KAI-156 lane F
    if (entry.type === "project.archive") return projectArchiveLines(b); // KAI-340
    if (entry.type === "project.restore") return projectRestoreLines(b); // KAI-340
    if (entry.type === "project.delete") return projectDeleteLines(b); // KAI-340
    if (entry.type === "data.ensure") return ensureLines(b);
    if (entry.type.startsWith("workspace.") || entry.type === "repository.configure") return workspaceLines(entry.type, b);
    if (entry.type.startsWith("remote.") || entry.type.startsWith("device.")) return remoteLines(entry.type, b);
    if (entry.type.startsWith("peer.")) return peerLines(entry.type, b); // KAI-193 lane L2
    if (entry.type === "owner.request") return ownerInner(body).type === "session.create" ? createdLines(b) : []; // KAI-193 L6
    if (/^development\.(sync|map|contract_[a-z_]+)$/.test(entry.type)) return developmentToolsLines(entry.type, b); // KAI-110 lane 2
    if (entry.type === "task.create") return taskCreateLines(b, endpoint.support);
    if (entry.type === "task.update") return taskUpdateLines(b);
    if (entry.type === "agent.update") return agentUpdateLines(b);
    if (entry.type === "agent.activity") return agentActivityLines(b);
    if (entry.type === "development.mutate") return developmentLines(b); // KAI-110 lane 1
    if (entry.type === "development.import_fq") return importFqLines(b); // KAI-110 lane 5
    if (entry.type.startsWith("report.")) return reportLines(b); // KAI-117
    if (entry.type.startsWith("schedule.")) return scheduleLines(entry.type, b); // KAI-128
    if (entry.type.startsWith("sync.")) return syncLines(entry.type, b); // KAI-193 L1
    if (entry.type.startsWith("library.")) return libraryLines(entry.type, b); // KAI-115
    if (entry.type === "cleanup.execute") return cleanupLines(b["items"] as Record<string, unknown>[]);
    if (entry.type === "session.suspend_for_restart") return suspendLines(body, b); // KAI-220
    if (entry.type === "session.resume_paused") return resumePausedLines(b); // KAI-220
    if (entry.type === "session.pause") return pauseLines(body, b); // KAI-220
    if (entry.type === "workspace.purge") return (b["items"] as Record<string, unknown>[]).map((i) => `purge       ${String(i["workspace_id"])}  ${String(i["outcome"])}`);
    return entry.type === "session.terminate" ? [`state       ${String(b["state"])}`] : entry.type === "session.resume" ? resumeLines(b, result) : keyLines(b);
  });
}


const TASK_STATES = ["backlog", "in-progress", "qa", "resolved", "cancelled"];

/** A task by UUIDv7 task_id, or by key: kairosd's task.resolve (current or former key, KAI-156), else task.list (keys are unique). */
async function findTask(connection: Connection, value: string): Promise<Record<string, unknown>> {
  if (UUID_V7.test(value)) return (await connection.call("task.get", { task_id: value }))["task"] as Record<string, unknown>;
  const resolved = await resolveKey(connection, value);
  if (resolved === "unknown") throw new UsageError(`no task with key ${JSON.stringify(value)}`);
  if (resolved !== null) return (await connection.call("task.get", { task_id: resolved }))["task"] as Record<string, unknown>;
  let cursor: string | null = null;
  do {
    const page = await connection.call("task.list", { limit: 500, cursor });
    const found = (page["tasks"] as Record<string, unknown>[]).find((t) => t["key"] === value);
    if (found !== undefined) return found;
    cursor = page["next_cursor"] as string | null;
  } while (cursor !== null);
  throw new UsageError(`no task with key ${JSON.stringify(value)}`);
}

/** Any canonical lowercase UUID (KSP's Uuid): session.list filters older non-v7 task ids too. */
const ANY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * KAI-156: a task_id, or a task key in any case (Focus Queue reads keys case-insensitively; Kairos
 * keys are upper case), as `kairos schedule` resolves it. A UUID passes through unread; null means
 * no task has that key.
 */
async function taskIdFor(connection: Connection, ref: string): Promise<string | null> {
  if (ANY_UUID.test(ref)) return ref;
  for (const key of ref === ref.toUpperCase() ? [ref] : [ref, ref.toUpperCase()]) {
    try {
      return (await findTask(connection, key))["task_id"] as string;
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
    }
  }
  return null;
}

/** A task by id, or by key in any case. */
async function findTaskAnyCase(connection: Connection, ref: string): Promise<Record<string, unknown>> {
  const taskId = await taskIdFor(connection, ref);
  if (taskId === null) throw new UsageError(`no task with key ${JSON.stringify(ref)}`);
  return { task_id: taskId };
}

/** KAI-156 lane F: the task_id a current or former key names; "unknown" when none; null when kairosd predates task.resolve. */
async function resolveKey(connection: Connection, key: string): Promise<string | "unknown" | null> {
  try {
    return String((await connection.call("task.resolve", { key }))["task_id"]);
  } catch (error) {
    if (!(error instanceof KspRequestError)) throw error;
    const code = error.error.code;
    if (code === "E_NOT_FOUND") return "unknown";
    if (code === "E_UNKNOWN_TYPE" || code === "E_ROLE_FORBIDDEN" || code === "E_SCHEMA") return null;
    throw error;
  }
}

/** KAI-115: a project by project_id, or by exact name through project.list. */
async function findProject(connection: Connection, value: string): Promise<Record<string, unknown>> {
  let cursor: string | null = null;
  do {
    const page = await connection.call("project.list", { limit: 500, cursor });
    const found = (page["projects"] as Record<string, unknown>[]).find((p) => p["project_id"] === value || p["name"] === value);
    if (found !== undefined) return found;
    cursor = (page["next_cursor"] as string | null | undefined) ?? null;
  } while (cursor !== null);
  throw new UsageError(`no project named ${JSON.stringify(value)}`);
}

function cleanupLines(items: Record<string, unknown>[]): string[] {
  if (items.length === 0) return ["cleanup     nothing to retire"];
  return items.map((i) => `cleanup     ${String(i["workspace_id"])}  ${String(i["outcome"])}${i["code"] ? ` ${String(i["code"])}` : ""}`);
}

/** `kairos task status`: task.update with the current revision; a closed status also runs cleanup (plan.md, 2026-11-26). */
async function taskStatus(argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: [...MUTATION.value] }));
  if (args.positionals.length !== 2 || args.rest.length) throw new UsageError("task status needs <task_id|key> and a status");
  const [taskRef, status] = args.positionals as [string, string];
  if (!TASK_STATES.includes(status)) throw new UsageError(`status must be one of ${TASK_STATES.join(", ")}`);
  const endpoint = endpointOf(args, env);
  const task = await query(endpoint, ctx.io, (connection) => findTask(connection, taskRef));
  if (typeof task === "number") return task;
  const body = { task_id: task["task_id"], expected_revision: task["revision"], status };
  return printResult(ctx.io, await runMutation("task.update", body, runOptions(args, endpoint, ctx)), args.has("json"), (b) => {
    const t = (b["task"] ?? {}) as Record<string, unknown>;
    return [`task        ${String(t["task_id"])}`, `key         ${String(t["key"])}`, `status      ${String(t["status"])}`, `revision    ${String(t["revision"])}`, ...taskCleanupLines(b["cleanup"])];
  });
}

function previewLines(plan: Record<string, unknown>): string[] {
  const items = plan["items"] as Record<string, unknown>[];
  const lines = [`plan        ${String(plan["plan_id"])}`, `hash        ${String(plan["plan_hash"])}`, `expires     ${String(plan["expires_at"])}`];
  if (items.length === 0) lines.push("items       none");
  for (const i of items) {
    lines.push(`workspace   ${String(i["workspace_id"])}  ${i["refused"] ? `refused ${String(i["refused"])}` : (i["steps"] as string[]).join(" > ")}`);
    lines.push(`  path      ${String(i["path"])}`);
    if (i["branch"]) lines.push(`  branch    ${String(i["branch"])} (${i["merged"] ? `integrated via ${String(i["integrated_via"])}` : "not integrated"}${i["branch_kept"] ? `, kept: ${String(i["branch_kept"])}` : ""})`);
    if (i["archive_ref"]) lines.push(`  archive   ${String(i["archive_ref"])}`);
    if (i["disposal"] === "trash") lines.push(`  trash     to the ${THIS_HOST} Trash (uncommitted changes, saved in the archive ref first)`);
    else if (i["disposal"] === "remove") lines.push("  removed   at once (no uncommitted changes)");
  }
  return lines;
}

/** `kairos cleanup preview|execute|purge` (M9 section 7.3, 6.4). */
async function cleanupCommand(verb: string | undefined, argv: string[], ctx: RunContext, env: NodeJS.ProcessEnv): Promise<ExitCode> {
  const args = parseArgs(argv, spec({ value: ["task", "repository", "plan", "hash", ...MUTATION.value] }));
  if (args.positionals.length || args.rest.length) throw new UsageError(`cleanup ${verb ?? ""} takes flags only`);
  const endpoint = endpointOf(args, env);
  if (verb === "purge") {
    return printResult(ctx.io, await runMutation("workspace.purge", {}, runOptions(args, endpoint, ctx)), args.has("json"), (b) => {
      const items = b["items"] as Record<string, unknown>[];
      return items.length === 0 ? ["purge       no trashed workspaces"] : items.map((i) => `purge       ${String(i["workspace_id"])}  ${String(i["outcome"])}${i["code"] ? ` ${String(i["code"])}` : ""}`);
    });
  }
  if (verb !== "preview" && verb !== "execute") throw new UsageError(`unknown cleanup command ${verb ?? "(none)"}`);
  let plan: Record<string, unknown> | null = null;
  if (args.has("task") || args.has("repository")) {
    const got = await query(endpoint, ctx.io, async (connection) => {
      const scope = args.has("task") ? { task_id: (await findTask(connection, args.value("task")!))["task_id"] } : { repository_id: args.value("repository") };
      return connection.call("cleanup.preview", { scope });
    });
    if (typeof got === "number") return got;
    plan = got;
  } else if (verb === "preview" || !args.has("plan") || !args.has("hash")) {
    throw new UsageError(verb === "preview" ? "cleanup preview needs --task or --repository" : "cleanup execute needs --task, or --plan and --hash");
  }
  if (verb === "preview") {
    if (args.has("json")) ctx.io.out(`${JSON.stringify(plan)}
`);
    else ctx.io.out(`${previewLines(plan!).join("\n")}\n`);
    return EXIT.ok;
  }
  if (plan !== null && !args.has("json")) ctx.io.out(`${previewLines(plan).join("\n")}\n`);
  const body = plan === null ? { plan_id: args.value("plan"), plan_hash: args.value("hash") } : { plan_id: plan["plan_id"], plan_hash: plan["plan_hash"] };
  return printResult(ctx.io, await runMutation("cleanup.execute", body, runOptions(args, endpoint, ctx)), args.has("json"), (b) => cleanupLines(b["items"] as Record<string, unknown>[]));
}

export async function run(argv: readonly string[], ctx: RunContext): Promise<ExitCode> {
  const env = ctx.env ?? process.env;
  const [group, verb, ...rest] = argv;
  try {
    if (group === undefined || group === "help" || group === "--help" || group === "-h") {
      ctx.io.out(USAGE);
      return group === undefined ? EXIT.usage : EXIT.ok;
    }
    if (group === "--version" || group === "version") {
      ctx.io.out(`kairos ${CLI_VERSION}\n`);
      return EXIT.ok;
    }
    // `kairos vault run -- <cmd> --help` runs the command's own --help: only flags before `--` count.
    if ((group === "vault" && argv.indexOf("--") >= 0 ? argv.slice(0, argv.indexOf("--")) : argv).includes("--help")) {
      ctx.io.out(USAGE);
      return EXIT.ok;
    }
    if (group === "project" || group === "task") {
      // KAI-110 lane 3: the project wizard's verbs.
      if (group === "project" && verb === "setup") return await projectSetup(rest, ctx, env);
      if (group === "project" && verb === "update") return await projectUpdate(rest, ctx, env); // KAI-156 lane F
      if (group === "project" && verb === "archived") return await projectArchived(rest, ctx, env); // KAI-340
      if (group === "project" && verb === "archive") return await projectArchive(rest, ctx, env); // KAI-340
      if (group === "project" && verb === "restore") return await projectRestore(rest, ctx, env); // KAI-340
      if (group === "project" && verb === "delete") return await projectDelete(rest, ctx, env); // KAI-340
      if (group === "project" && verb === "discover") return await projectDiscover(rest, ctx, env);
      if (group === "project" && verb === "github-check") return await projectGithubCheck(rest, ctx, env);
      if (verb === "create" || (group === "project" && verb === "add-repository")) return await setupMutation(group, verb, rest, ctx, env);
      if (group === "task" && verb === "update") return await taskUpdate(rest, ctx, env);
      if (group === "project" && verb === "configure-repository") return await configureRepository(rest, ctx.io, workspaceDeps(ctx, env));
      if (verb === "list") return await setupList(group, rest, ctx, env);
      if (group === "task" && verb === "status") return await taskStatus(rest, ctx, env);
      throw new UsageError(`unknown ${group} command ${verb ?? "(none)"}`);
    }
    if (group === "agent") {
      if (verb === "get") return await agentGet(rest, ctx, env);
      if (verb === "update") return await agentUpdate(rest, ctx, env);
      if (verb === "role") return await agentRole(rest, ctx, env); // KAI-236
      if (verb === "activity") return await agentActivity(rest, ctx, env);
      if (verb === "message") return await agentMessage(rest, ctx, env);
      if (verb === "approvals") return await agentApprovals(rest, ctx.io, approvalsDeps(ctx, env)); // ECX-030
      if (verb === "approve") return await agentApprove(rest, ctx.io, approvalsDeps(ctx, env));
      throw new UsageError(`unknown agent command ${verb ?? "(none)"}`);
    }
    if (group === "orchestrator") return await orchestrator(verb, rest, ctx.io, orchestratorDeps(ctx, env)); // KAI-227
    if (group === "session") {
      if (verb === "create") return await sessionCreate(rest, ctx, env);
      if (verb === "resume") return await sessionResume(rest, ctx, env);
      if (verb === "pause") return await sessionPause(rest, ctx, env);
      if (verb === "pause-all") return await sessionPauseAll(rest, ctx, env);
      if (verb === "resume-paused") return await sessionResumePaused(rest, ctx, env);
      if (verb === "list") return await sessionList(rest, ctx, env);
      if (verb === "terminate") return await sessionTerminate(rest, ctx, env);
      if (verb === "attach") return await sessionAttach(rest, ctx, env);
      throw new UsageError(`unknown session command ${verb ?? "(none)"}`);
    }
    if (group === "placement") return await placement(verb === undefined ? rest : [verb, ...rest], ctx, env);
    if (group === "data") {
      if (verb === "place") return await dataPlace(rest, ctx, env);
      if (verb === "ensure") return await dataEnsure(rest, ctx, env);
      throw new UsageError(`unknown data command ${verb ?? "(none)"}`);
    }
    if (group === "context") {
      if (verb === "read") return await contextRead(rest, ctx, env);
      throw new UsageError(`unknown context command ${verb ?? "(none)"}`);
    }
    if (group === "workspace") return await workspaceCommand(verb, rest, ctx.io, workspaceDeps(ctx, env));
    if (group === "peer") return await peerCommand(verb, rest, ctx.io, workspaceDeps(ctx, env)); // KAI-193 lane L2
    if (group === "node") return await nodeCommand(verb, rest, ctx.io, { ...workspaceDeps(ctx, env), parse: (a, extra) => parseArgs(a, spec(extra)), env, cwd: ctx.cwd ?? process.cwd(), stdout: ctx.stdout, signal: ctx.signal, nodes: ctx.nodes }); // KAI-191
    if (group === "remote") return await remoteCommand(verb, rest, ctx.io, { ...workspaceDeps(ctx, env), ...(ctx.sleep ? { sleep: ctx.sleep } : {}), ...(ctx.signal ? { signal: ctx.signal } : {}) });
    if (group === "cleanup") return await cleanupCommand(verb, rest, ctx, env);
    if (group === "development" && verb !== undefined && DEVELOPMENT_FQ_VERBS.has(verb)) return await developmentFqCommand(verb, rest, ctx.io, workspaceDeps(ctx, env)); // KAI-110 lane 5
    // KAI-110 lane 2: kairos development <project_id> sync|map; kairos contract show|propose|generate.
    if (group === "development" && (rest[0] === "sync" || rest[0] === "map")) return await developmentToolsCommand(verb, rest[0], rest.slice(1), ctx.io, workspaceDeps(ctx, env));
    if (group === "contract") return await contractCommand(verb, rest, ctx.io, workspaceDeps(ctx, env));
    if (group === "development") return await developmentCommand(verb, rest, ctx.io, workspaceDeps(ctx, env)); // KAI-110 lane 1
    if (group === "report") return await reportCommand(verb, rest, ctx.io, workspaceDeps(ctx, env)); // KAI-117
    if (group === "schedule") return await scheduleCommand(verb, rest, ctx.io, scheduleDeps(ctx, env)); // KAI-128 lane 2
    if (group === "sync") return await syncCommand(verb, rest, ctx.io, workspaceDeps(ctx, env)); // KAI-193 L1
    if (group === "settings") return await settingsCommand(verb, rest, ctx, env); // KAI-154
    if (group === "library") return await libraryCommand(verb, rest, ctx.io, libraryDeps(ctx, env)); // KAI-115
    if (group === "canvas") return await canvasCommand(verb, rest, ctx.io, canvasDeps(ctx, env)); // KAI-116
    if (group === "notify") return await notifyCommand(verb === undefined ? rest : [verb, ...rest], ctx.io, libraryDeps(ctx, env)); // KAI-156
    // KAI-298: `vault run` exits with its child's own code, which is not one of EXIT's.
    if (group === "vault") return (await vaultCommand(verb, rest, ctx.io, vaultDeps(ctx, env))) as ExitCode;
    if (group === "receipt") return await receipt(verb === undefined ? [] : [verb, ...rest], ctx, env);
    if (group === "retry") return await retry(verb === undefined ? rest : [verb, ...rest], ctx, env);
    throw new UsageError(`unknown command ${group}`);
  } catch (error) {
    if (error instanceof UsageError) {
      ctx.io.err(`kairos: ${error.message}\nRun kairos --help for usage.\n`);
      return EXIT.usage;
    }
    if (error instanceof EndpointError) {
      ctx.io.err(`kairos: ${error.message}\n`);
      return EXIT.unavailable;
    }
    throw error;
  }
}
