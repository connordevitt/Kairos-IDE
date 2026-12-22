import { launchPromptText } from "@kairos/providers";
// Pipeline P1, kairosd's half (outline 1.7): `session.create` with a provider body. The storage
// half is launch/module.ts. Order (M5 section 6.3): the intent transaction first; then every
// external step commits `applying` before it acts; the terminal transaction writes the receipt.
//
//   KSP body -> receipt or open operation? -> preflight (Git: base commit) -> launch.intent
//     -> provision (launch/provision.ts) -> context (M6, never blocks) -> adapter launch spec
//     -> mint tokens -> launch.spawn_start -> pty.spawn -> launch.finish -> attached event
//
// A spawn whose answer was lost is never re-sent: recovery adopts what the host reports, and a
// host that does not report the key fails the session with remediation (M1 section 7 rows 13
// and 14). The plaintext tokens live only in this process, between minting and pty.spawn.
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { environmentProblem, isDir } from "./project-workspace.js";
import { delimiter, join } from "node:path";
import { GitError, RepoMutex, type Git } from "@kairos/git";
import { isNodeName, readAliases } from "@kairos/remote";
import { homedir } from "node:os";
import { kspError, type KspErr } from "@kairos/ksp/ksp";
import { gatedValue, isProviderPermissionMode, isRefusal, launchOptionWarnings, permissionModes, startArgsProblem, RELAUNCH_LABEL, resolveLaunch, storedArgv, type EnvValue, type HookHealthState, type LaunchSpec, type ManifestEntry, type PermissionMode, type ProviderAdapter } from "@kairos/providers";
import type { CapturedStatusInputs } from "@kairos/domain";
import { faultPoint, type ApplyOutcome, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { isTransportLoss, type HostResponse } from "../host-link.js";
import { terminalModelSpec } from "../model-spec.js";
import { statusCommitResult } from "../ksp/attention.js";
import type { CommittedStatusObserver } from "../ksp/status-source.js";
import { idleExitProblem } from "./idle-exit.js";
import { KspFailure } from "../ksp/handlers.js";
import { inputHash, type HostSummary } from "../state.js";
import { provision, type Cause, type ProvisionOperation, type ProvisionPayload } from "./provision.js";
import { mintTokens, type RuntimeTokenCache } from "./tokens.js";
import { resumeMode, type ResumeSource } from "./lifecycle-module.js";
import { launchUsageSeed, offerLaunchUsage, type LaunchUsageManifest, type LaunchUsagePort } from "./usage.js";
import { RESUME_REFUSED } from "./restart-module.js";
import { THIS_HOST } from "@kairos/domain/host";
import { HOST_FULL_REMEDIATION, HOST_MAX_SESSIONS, MAX_AGENTS_CEILING, hostFullMessage, sessionSlots, usedSlots, type FullFor, type MaxAgents, type SessionSlots } from "./slots.js";

export const IN_PROGRESS_WAIT_MS = 30_000;

export const REMEDIATION = {
  provision: "Kairos could not create this agent's worktree, so the agent never started. Nothing was retried. Fix the cause shown, then launch a new agent.",
  refused: "The provider adapter refused this launch, so the agent never started. Change the launch options, then launch again.",
  spawn: "The PTY host could not start the agent. Nothing was retried. Check the cause shown, then relaunch this agent.",
  resume: RESUME_REFUSED,
  full: HOST_FULL_REMEDIATION,
  ambiguous: "Kairos lost the PTY host's answer to this spawn, and the host does not run it. It was not retried, so no second agent started. Relaunch this agent.",
  unavailable: "This agent's workspace is not ready, so the agent never started. Create a new agent for this task.",
} as const;

export interface LaunchStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<ApplyOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface HostPort {
  spawn(body: Record<string, unknown>): Promise<HostResponse>;
  /** Idempotent termination of an existing generation; optional for standalone launch fixtures. */
  terminate?(body: Record<string, unknown>): Promise<HostResponse>;
  /** The host's sessions, or null when no host can be reached or it does not answer in time. */
  list(timeoutMs?: number): Promise<HostSummary[] | null>;
  /** The host's live-session cap from its welcome (M2 `max_sessions`); HOST_MAX_SESSIONS when absent. */
  maxSessions?: number;
}

/** One adapter plus what kairosd resolved for it this launch (probe, binary, Codex inputs). */
export interface ProviderBinding {
  adapter: ProviderAdapter;
  prepare(input: { session_id: string; runtime_epoch: number; cwd: string; options: Record<string, unknown>; /** A resume's recorded provider conversation. */ provider_session_id?: string | null }): Promise<{
    entry: ManifestEntry;
    version: string | null;
    request?: Record<string, unknown>;
    /** Per-launch environment the binding resolved (Codex: CODEX_HOME, M11); joins the spec's own. */
    env?: Record<string, EnvValue>;
    /** KAI-105: the provider's data folder the agent uses (Claude: `~/.claude`), for the transcript driver. */
    provider_home?: string;
  }>;
}

/** M2: a hooks-enabled launch's first PTY output decides its hook health (KAI-036 handoff). */
export interface HookHealthPort {
  begin(key: { session_id: string; runtime_epoch: number }): void;
}

/** The observation sink's generation lifecycle. No storage or hook-report handling crosses here. */
export interface LaunchLifecycle {
  launch(key: { session_id: string; runtime_epoch: number }, entry: ManifestEntry, restoredHealth?: HookHealthState): void;
  launchOutput(key: { session_id: string; runtime_epoch: number }, output: string): HookHealthState | null;
  health?(key: { session_id: string; runtime_epoch: number }): HookHealthState | null;
  end(key: { session_id: string; runtime_epoch: number }): void;
}

/** A verified provider version cannot turn on hooks which this particular launch omitted. */
/**
 * KAI-135: the PATH a launched agent gets. Every launch brief tells the agent to run `kairos`
 * (sub-agents, scheduling), and install-cli links it into `~/.local/bin`. launchd starts kairosd
 * with `/usr/bin:/bin:/usr/sbin:/sbin`, and Claude Code's shell keeps its parent's PATH even
 * though ~/.zshenv adds the folder, so without this every `kairos` call there is "command not
 * found". The folder goes first, once; the rest of kairosd's PATH keeps its order.
 */
export function agentPath(base: Record<string, string | undefined>): string {
  const parts = (base["PATH"] ?? "").split(delimiter).filter((part) => part !== "");
  const home = base["HOME"] ?? "";
  if (home === "") return parts.join(delimiter);
  const bin = join(home, ".local", "bin");
  return [bin, ...parts.filter((part) => part !== bin)].join(delimiter);
}

export function effectiveLaunchEntry(entry: ManifestEntry, runtime: LaunchSpec["runtime"]): ManifestEntry {
  return runtime.hooks === "enabled" ? entry : {
    ...entry,
    status_sources: entry.status_sources.map((source) => source.kind !== "hook" ? source : {
      ...source,
      // Keep the normalization map: an observation may be recorded, but cannot rank as state.
      available: { value: false, state: "verified-local", source: "This runtime's recorded launch spec did not enable provider hooks." },
    }),
  };
}

export interface LaunchContextBlock {
  text: string;
  characters: number;
  estimated_tokens: number;
  /** Original selector output. Older injected sources may explicitly lack these measurements. */
  metadata_kind?: "selector";
  x_tokens?: number;
  cap_tokens?: number;
  selected?: readonly { count: number }[];
  excluded?: readonly { count: number }[];
  /** KAI-236: the contract role this context was built for, recorded on the agent once the launch is prepared. */
  launch_role?: { role: string; source: string; read_at: number };
}
/**
 * `role` is the launch's `provider_options.role` (KAI-110 lane 2: it picks the agent contract), or null.
 * `prompt` is a fresh launch's first prompt (`start_args`), which can make it an orchestrator (KAI-124).
 */
/** `node` (KAI-191): the cluster node an agent sends its heavy work to; its brief says how. */
export type ContextSource = (input: { task_id: string; task_key: string; agent_id: string; project_id: string | null; role?: string | null; prompt?: string | null; node?: string | null }) => Promise<LaunchContextBlock>;
export const EMPTY_CONTEXT: LaunchContextBlock = { text: "", characters: 0, estimated_tokens: 0 };

export interface LaunchEvents {
  /** The session row changed (spawn sent, attached, failed): kairosd mirrors and broadcasts it. */
  session(row: SessionRow, launch: { argv: string[]; cwd: string; cols: number; rows: number } | null): void;
}

export interface LaunchDeps {
  storage: LaunchStorage;
  git: Git;
  mutex: RepoMutex;
  /** `start: false` only reaches a host already running: recovery never starts one to ask it. */
  host(options: { start: boolean }): Promise<HostPort>;
  /** UUIDv7, for the new agent kairosd names before the intent (storage's uuidv7). */
  newId(): string;
  provider(name: string): ProviderBinding | null;
  context?: ContextSource;
  usage?: LaunchUsagePort;
  /** Same observation sink as lifecycle; receives only captured, already committed frames. */
  statusObserver?: CommittedStatusObserver;
  /** One queued bounded own-identity attempt before explicit resume, never on receipt replay. */
  beforeResume?(key: { session_id: string; runtime_epoch: number; runtime_id: string }): Promise<unknown>;
  tokens: RuntimeTokenCache;
  installId: string;
  /** `<support>/runtimes`: generated provider files live under `<runtime_id>/`, never in a worktree. */
  runtimesDir: string;
  /** The environment the agent's fresh environment keeps INHERITED_ENV from. */
  baseEnv: Record<string, string | undefined>;
  events?: LaunchEvents;
  trace(event: string, fields: object): void;
  clientRole?: string;
  waitMs?: number;
  hostRequestTimeoutMs?: number;
  hookHealth?: HookHealthPort;
  lifecycle?: LaunchLifecycle;
  /** Settings › Agent permissions: the mode a launch gets when provider_options names none (default "ask"). */
  permissionDefault?(provider: string): PermissionMode;
  /** KAI-178: Settings › Maximum agents and what Auto allows, read at each check. Absent: the host's own cap alone. */
  maxAgents?(): MaxAgents;
  /** KAI-308: this computer's name in the refusal while it is full; default "This Mac". */
  computerName?(): string;
  /** KAI-191: the Host aliases of the user's ~/.ssh/config, read at each launch; default readAliases of baseEnv HOME. */
  nodeAliases?(): readonly string[];
  /** KAI-236: records the contract role a launch runs with (`agent.launch_role`); `told` says its context reached the agent. */
  recordRole?(launched: { agent_id: string; role: string; source: string; read_at: number; told: boolean }): Promise<void>;
}

export interface SessionRow {
  session_id: string;
  task_id: string;
  agent_id: string;
  workspace_id: string;
  runtime_id: string;
  runtime_epoch: number;
  state: string;
  terminating: number;
  ended: string | null;
  exit_json: string | null;
  remediation: string | null;
  host_instance_id: string | null;
}

interface OperationRow {
  id: string;
  kind: string;
  phase: string;
  step: string | null;
  resource_id: string;
  parent_id: string | null;
  command_id: string | null;
  recovery_payload: string;
}

interface LaunchView {
  parent: OperationRow;
  children: OperationRow[];
  session: SessionRow | null;
  workspace: { id: string; state: string; immutable_path: string; repository_id: string | null } | null;
  agent: { id: string; task_id: string; provider: string } | null;
  task: { id: string; project_id: string; key: string } | null;
}

interface ParentPayload {
  task_id: string | null;
  provider: string | null;
  provider_options: Record<string, unknown>;
  cols: number;
  rows: number;
  relaunch: boolean;
  agent_id: string;
  session_id?: string;
  created?: boolean;
  resumed?: boolean;
  resume_mode?: "conversation_id" | "relaunch";
  provider_session_id?: string | null;
}

const OPEN = new Set(["intended", "applying", "compensating"]);
const fail = (code: string, message: string, details?: Record<string, unknown>, retryable?: boolean): never => {
  throw new KspFailure(known(code) ? kspError(code, message, details, retryable) : kspError("E_INVALID_ARGUMENT", message, { ...details, reason_code: code }));
};
const known = (code: string): boolean => {
  try {
    kspError(code, "");
    return true;
  } catch {
    return false;
  }
};

/** M4 section 6.3's Phase 1 body. The Phase 0 body (argv) stays on the spike path (D1 = A). */
export function isPhase1Body(body: Record<string, unknown>): boolean {
  return typeof body["provider"] === "string" && !("argv" in body);
}

function validate(body: Record<string, unknown>): void {
  const bad = (field: string) => fail("E_SCHEMA", `session.create: ${field} is missing or has the wrong type`, { field });
  if (typeof body["command_id"] !== "string") bad("command_id");
  if (typeof body["task_id"] !== "string") bad("task_id");
  if (body["agent_id"] !== null && typeof body["agent_id"] !== "string") bad("agent_id");
  if (typeof body["provider"] !== "string") bad("provider");
  const options = body["provider_options"];
  if (typeof options !== "object" || options === null || Array.isArray(options)) bad("provider_options");
  // KAI-099 (I1): launch-only arguments (the first prompt). Adapters check them again with forbidden flags.
  const startProblem = startArgsProblem((options as Record<string, unknown>)["start_args"]);
  if (startProblem !== null) fail("E_INVALID_ARGUMENT", `session.create: provider_options.${startProblem}`, { field: "provider_options.start_args" });
  const permissions = (options as Record<string, unknown>)["permissions"];
  if (permissions !== undefined && !isProviderPermissionMode(body["provider"] as string, permissions)) fail("E_INVALID_ARGUMENT", `session.create: provider_options.permissions must be one of ${permissionModes(body["provider"] as string).join(", ")}`, { field: "provider_options.permissions" });
  // KAI-156 lane E: end the session once its agent has been idle this many minutes (idle-exit.ts).
  const idleProblem = idleExitProblem((options as Record<string, unknown>)["idle_exit_minutes"]);
  if (idleProblem !== null) fail("E_INVALID_ARGUMENT", `session.create: provider_options.${idleProblem}`, { field: "provider_options.idle_exit_minutes" });
  // KAI-191: a cluster node's ssh Host alias. A terminal there takes its command in argv only, never as a launch prompt.
  // KAI-327: a relaunch carries its first launch's choice; kairosd has already turned a new one into `folder` or `repository_id`.
  const environment = environmentProblem(options as Record<string, unknown>);
  if (environment !== null) fail("E_INVALID_ARGUMENT", `session.create: provider_options.${environment.message}`, { field: `provider_options.${environment.field}` });
  const node = (options as Record<string, unknown>)["node"];
  if (node !== undefined && node !== null && !isNodeName(node)) fail("E_INVALID_ARGUMENT", "session.create: provider_options.node must be a Host name from ~/.ssh/config", { field: "provider_options.node" });
  const startArgs = (options as Record<string, unknown>)["start_args"];
  if (typeof node === "string" && body["provider"] === "generic" && Array.isArray(startArgs) && startArgs.length > 0) fail("E_INVALID_ARGUMENT", "session.create: a terminal on a node takes its command in provider_options.argv, not start_args", { field: "provider_options.start_args" });
  if (!Number.isInteger(body["cols"])) bad("cols");
  if (!Number.isInteger(body["rows"])) bad("rows");
  if (body["repository_id"] !== undefined && body["repository_id"] !== null && typeof body["repository_id"] !== "string") bad("repository_id");
  if (body["base"] !== undefined && body["base"] !== null && typeof body["base"] !== "string") bad("base");
}

/** What #preflight resolved: a repository and base commit, or a folder agents work in directly (KAI-327). */
type Resolved = { repository_id: string; base_oid: string | null } | { folder: string; machine_id: string };

type Outcome = { outcome: "applied" | "failed"; trigger: string | null; cause: Cause | null; remediation?: string; host_instance_id?: string | null; exit?: Record<string, unknown>; warnings?: string[] };

/** A slot held for one command from the room check until its launch settles. */
interface Place {
  /** Sends of the command that hold it: a retry joins its first send's place instead of needing another. */
  holders: number;
  operation_id: string | null;
  /** The session once it is known. From then on the host's own list may show it, and it is not counted twice. */
  session: { session_id: string; runtime_epoch: number } | null;
}

/** What a launch does with its place. `release` works once. */
export interface HeldPlace {
  started(session: { session_id: string; runtime_epoch: number }): void;
  release(): void;
}

const NO_PLACE: HeldPlace = { started() {}, release() {} };
const isRow = (row: HostSummary, session: Place["session"]): boolean => session !== null && row.session_id === session.session_id && row.runtime_epoch === session.runtime_epoch;

/** What a service unit may pass on to an agent so that it reaches the internet (scripts/service-manager/launchd.mjs). */
export const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"] as const;

export class LaunchPipeline {
  readonly #deps: LaunchDeps;
  readonly #drives = new Map<string, Promise<boolean | void>>();
  /** KAI-178: launches let in but not settled, by command_id. The host may not list them yet, so the room check counts them. */
  readonly #places = new Map<string, Place>();

  constructor(deps: LaunchDeps) {
    this.#deps = deps;
  }

  /**
   * `session.create`, Phase 1 body. Resolves with the response body or throws KspFailure.
   *
   * KAI-156: kairosd may extend the client's body before it gets here (a usable repository_id,
   * or a placement's task_id). `requestHash` is the input_hash of the body the client sent
   * (M4 section 7.3 rule 3), so the receipt names the client's request; absent, the body given is
   * the request. A receipt or open operation stored under the extended body's hash (kairosd before
   * KAI-156) still replays, so a retry across the upgrade is not an idempotency conflict.
   */
  async create(body: Record<string, unknown>, clientRole = this.#deps.clientRole ?? "desktop", requestHash?: string): Promise<object> {
    validate(body);
    // KAI-191: a node must be a Host the user's own ssh config names, so a launch never dials another host.
    const node = (body["provider_options"] as Record<string, unknown>)["node"];
    if (typeof node === "string") {
      const problem = this.#unknownNode(node);
      if (problem !== null) fail("E_NOT_FOUND", problem, { node, field: "provider_options.node" });
    }
    const commandId = body["command_id"] as string;
    const extended = inputHash(body);
    const meta: CommandMeta = { command_id: commandId, command_type: "session.create", input_hash: requestHash ?? extended, client_role: clientRole };
    const legacy = extended === meta.input_hash ? undefined : extended;
    const receipt = await this.#receipt(commandId);
    if (receipt !== null) return this.#answerReceipt(receipt, meta, true, legacy);
    const open = await this.#deps.storage.query<{ id: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: commandId });
    if (open !== null) {
      if (open.command_type !== meta.command_type || (open.input_hash !== meta.input_hash && open.input_hash !== legacy)) fail("E_IDEMPOTENCY_CONFLICT", `command_id ${commandId} was already used for a different request`);
      return this.#await(open.id, meta, false, legacy);
    }
    let place: HeldPlace;
    try {
      place = await this.#takePlace(commandId, null, body);
    } catch (error) {
      // An earlier send of this command may have got its place and settled while this one asked the host.
      if (!(await this.#known(commandId))) throw error;
      return this.create(body, clientRole, requestHash);
    }
    const { release } = place;
    const resolved = await this.#preflight(body).catch((error: unknown) => { release(); throw error; });
    let outcome: CommandOutcome;
    try {
      outcome = await this.#deps.storage.command("launch.intent", { ...body, new_agent_id: this.#deps.newId(), resolved }, meta);
    } catch (error) {
      release();
      return this.#refusal(error);
    }
    if ("result" in outcome) {
      release();
      return this.#answerReceipt((await this.#receipt(commandId))!, meta, true, legacy);
    }
    faultPoint("J1"); // M5 section 9: after the intended commit, before applying.
    this.#deps.trace("launch.intent", { operation_id: outcome.pending.operation_id, command_id: commandId });
    const held = this.#places.get(commandId);
    if (held !== undefined) held.operation_id = outcome.pending.operation_id; // #spawn names its session.
    return this.#await(outcome.pending.operation_id, meta, false, legacy, release);
  }

  /** Why `node` cannot be launched for (no such Host now), or null. */
  #unknownNode(node: string): string | null {
    let aliases: readonly string[];
    try {
      aliases = this.#deps.nodeAliases?.() ?? readAliases(this.#deps.baseEnv["HOME"] ?? homedir());
    } catch {
      aliases = [];
    }
    return aliases.includes(node) ? null : `${node} is not a Host in ~/.ssh/config`;
  }

  /** Explicit provider resume or generic relaunch. Caller supplies no conversation, options or epoch. */
  async resume(body: Record<string, unknown>, clientRole = this.#deps.clientRole ?? "desktop"): Promise<object> {
    if (typeof body["command_id"] !== "string" || typeof body["session_id"] !== "string") return fail("E_SCHEMA", "session.resume needs command_id and session_id");
    const meta: CommandMeta = { command_id: body["command_id"], command_type: "session.resume", input_hash: inputHash(body), client_role: clientRole };
    const receipt = await this.#receipt(meta.command_id);
    if (receipt !== null) return this.#answerReceipt(receipt, meta);
    const open = await this.#deps.storage.query<{ id: string; command_type: string; input_hash: string } | null>("launch.by_command", { command_id: meta.command_id });
    if (open !== null) {
      if (open.command_type !== meta.command_type || open.input_hash !== meta.input_hash) return fail("E_IDEMPOTENCY_CONFLICT", "command_id was already used for another request");
      return this.#await(open.id, meta, true);
    }
    let found = await this.#deps.storage.query<ResumeSource | null>("launch.resume_source", { session_id: body["session_id"] });
    if (found === null) return fail("E_NOT_FOUND", "no session with that session_id");
    if (found.agent.provider !== "generic" && found.agent.provider_session_id === null && this.#deps.beforeResume !== undefined) {
      await this.#deps.beforeResume({ session_id: found.session.id, runtime_epoch: found.session.epoch, runtime_id: found.session.runtime_id });
      const refreshed = await this.#deps.storage.query<ResumeSource | null>("launch.resume_source", { session_id: found.session.id });
      if (refreshed === null || refreshed.session.epoch !== found.session.epoch || refreshed.session.runtime_id !== found.session.runtime_id
        || refreshed.source?.operation_id !== found.source?.operation_id) return fail("E_RESUME_NOT_AVAILABLE", "the runtime changed during its own identity observation");
      found = refreshed;
    }
    // Query an attached host only. This is a refusal check, never a host start or a spawn.
    let reports: HostSummary[] | null = null;
    try { reports = await (await this.#deps.host({ start: false })).list(); } catch { /* absent link: recheck after the durable intent, before spawn */ }
    if (reports?.some((row) => row.session_id === found.session.id && ["running", "spawning", "terminating", "exiting"].includes(row.state))) return fail("E_RESUME_NOT_AVAILABLE", "the host still runs this session");
    let place: HeldPlace;
    try {
      place = await this.#takePlace(meta.command_id, reports, { provider: found.agent.provider, provider_options: found.source?.provider_options });
    } catch (error) {
      if (!(await this.#known(meta.command_id))) throw error;
      return this.resume(body, clientRole);
    }
    const { release } = place;
    place.started({ session_id: found.session.id, runtime_epoch: found.session.epoch + 1 });
    let outcome: CommandOutcome;
    try {
      outcome = await this.#deps.storage.command("launch.resume_intent", { session_id: found.session.id, expected_epoch: found.session.epoch, source_operation_id: found.source?.operation_id ?? null }, meta);
    } catch (error) { release(); return this.#refusal(error); }
    if ("result" in outcome) { release(); return this.#answerReceipt((await this.#receipt(meta.command_id))!, meta); }
    faultPoint("J1");
    this.#deps.tokens.drop(found.session.id);
    return this.#await(outcome.pending.operation_id, meta, true, undefined, release);
  }

  /**
   * KAI-166: the PTY host's occupied session slots, or null when no host is attached (then
   * nothing runs, and a launch starts the host). Never starts a host. KAI-178: `max` is the working
   * cap, read afresh, so a changed setting holds from the next check.
   */
  async slots(): Promise<SessionSlots | null> {
    const reading = await this.#hostReading(null);
    return reading === null || !reading.attached ? null : sessionSlots(usedSlots(reading.rows), reading.hostMax, this.#deps.maxAgents?.());
  }

  /**
   * The host's session rows and its stated cap. Null when an attached host does not answer. With no
   * host attached there is nothing to count: none runs yet, or kairosd is still reconnecting to one.
   * Then only the setting or Auto bounds the launches let in. `reports` is a list just read.
   */
  async #hostReading(reports: HostSummary[] | null, timeoutMs?: number): Promise<{ rows: HostSummary[]; hostMax: number; attached: boolean } | null> {
    let host: HostPort;
    try { host = await this.#deps.host({ start: false }); } catch { return { rows: reports ?? [], hostMax: MAX_AGENTS_CEILING, attached: false }; }
    try {
      const rows = reports ?? await host.list(timeoutMs);
      return rows === null ? null : { rows, hostMax: host.maxSessions ?? HOST_MAX_SESSIONS, attached: true };
    } catch { return null; }
  }

  /** Whether a command already has a receipt or an open operation; its retry replays or joins that. */
  async #known(commandId: string): Promise<boolean> {
    return await this.#receipt(commandId) !== null || await this.#deps.storage.query("launch.by_command", { command_id: commandId }) !== null;
  }

  /**
   * KAI-166: a launch that does work before or outside `create` takes its place first: a placed
   * launch (New Task), so a full computer refuses before placement creates the task, and a plain
   * command launch, which `create` never sees. `create` with the same command_id joins the place.
   * A command that already has a receipt or an open operation is never refused. The caller releases.
   * `timeoutMs` bounds the wait for the host's list; with no answer by then the launch goes on.
   */
  async reserve(commandId: string, launch?: Record<string, unknown>, timeoutMs?: number): Promise<HeldPlace> {
    return await this.#known(commandId) ? NO_PLACE : this.#takePlace(commandId, null, launch, timeoutMs);
  }

  /**
   * Refuses a new launch or resume while every slot is taken, before anything is written (M4 section
   * 7.3 rule 7: no receipt), else holds one until the caller releases it. E_LIMIT_SESSIONS is M2's
   * code; `details` carry the count and the computer that is full. `launch` is the request, whose
   * node (KAI-191) the refusal explains.
   */
  async #takePlace(commandId: string, reports: HostSummary[] | null, launch?: Record<string, unknown>, timeoutMs?: number): Promise<HeldPlace> {
    const reading = await this.#hostReading(reports, timeoutMs);
    // No await from here to the place being recorded, so two launches cannot both take the last slot.
    let place = this.#places.get(commandId);
    if (place === undefined) {
      if (reading !== null) this.#checkRoom(reading, launch);
      place = { holders: 0, operation_id: null, session: null };
      this.#places.set(commandId, place);
    }
    const mine = place;
    mine.holders += 1;
    let held = true;
    return {
      started: (session) => { mine.session = session; },
      release: () => {
        if (!held) return;
        held = false;
        mine.holders -= 1;
        if (mine.holders === 0) this.#places.delete(commandId);
      },
    };
  }

  /** Used is what the host lists plus the places whose session it does not list yet. */
  #checkRoom(reading: { rows: HostSummary[]; hostMax: number }, launch?: Record<string, unknown>): void {
    const unlisted = [...this.#places.values()].filter((place) => !reading.rows.some((row) => isRow(row, place.session))).length;
    const slots = sessionSlots(usedSlots(reading.rows) + unlisted, reading.hostMax, this.#deps.maxAgents?.());
    if (slots.used < slots.max) return;
    const node = (launch?.["provider_options"] as Record<string, unknown> | undefined)?.["node"];
    const full: FullFor = { computer: this.#deps.computerName?.() ?? `This ${THIS_HOST}`, node: typeof node === "string" ? node : null, terminal: launch?.["provider"] === "generic" };
    this.#deps.trace("launch.host_full", { used: slots.used, max: slots.max });
    fail("E_LIMIT_SESSIONS", hostFullMessage(slots, full), { used: slots.used, max: slots.max, computer: full.computer });
  }

  /** Startup step 5: every open launch is driven to an end, never re-spawned. Returns their IDs. */
  async recover(): Promise<string[]> {
    const open = await this.#deps.storage.query<{ launches: { id: string }[]; provisions: { id: string }[] }>("launch.open");
    for (const { id } of open.launches) {
      try {
        await this.#drive(id, true);
      } catch (error) {
        this.#deps.trace("launch.recover_failed", { operation_id: id, code: (error as { error?: KspErr }).error?.code ?? "E_INTERNAL" });
      }
    }
    return open.launches.map((l) => l.id);
  }

  // ---------------------------------------------------------------- the client side

  async #receipt(commandId: string): Promise<{ command_type: string; input_hash: string; result_json: string; committed_at: number } | null> {
    return this.#deps.storage.query("receipt.get", { command_id: commandId });
  }

  /** `legacyHash`: another input_hash this request also answers to (a receipt stored before KAI-156). */
  #answerReceipt(receipt: { command_type: string; input_hash: string; result_json: string; committed_at: number }, meta: CommandMeta, replayed = true, legacyHash?: string): object {
    if (receipt.command_type !== meta.command_type || (receipt.input_hash !== meta.input_hash && receipt.input_hash !== legacyHash)) fail("E_IDEMPOTENCY_CONFLICT", `command_id ${meta.command_id} was already used for a different request`);
    const result = JSON.parse(receipt.result_json) as Record<string, unknown>;
    const stamp = { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(receipt.committed_at).toISOString(), replayed };
    if (result["error"] !== undefined) {
      const error = result["error"] as { code: string; message: string; details?: Record<string, unknown> };
      return fail(error.code, error.message, { ...error.details, receipt: stamp });
    }
    return { ...result, receipt: stamp };
  }

  #refusal(error: unknown): never {
    if (error instanceof KspFailure) throw error;
    const e = error as { code?: unknown; message?: string; details?: Record<string, unknown> };
    if (e.code === "S_CONFLICT") return fail("E_IDEMPOTENCY_CONFLICT", e.message ?? "command_id reused");
    if (typeof e.code === "string" && e.code.startsWith("E_")) return fail(e.code, e.message ?? e.code, e.details);
    throw error;
  }

  /** Waits up to 30 s for the operation to end (M4 section 6.3); past that, E_IN_PROGRESS and the drive goes on. */
  async #await(operationId: string, meta: CommandMeta, distinguishReplay = false, legacyHash?: string, release?: () => void): Promise<object> {
    const joined = this.#drives.has(operationId);
    const drive = this.#start(operationId);
    if (release !== undefined) void drive.then(release, release); // Settled: the host lists it now, or it never started.
    let timer: NodeJS.Timeout | undefined;
    let committed = false;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), this.#deps.waitMs ?? IN_PROGRESS_WAIT_MS)));
    try {
      const done = await Promise.race([drive, late]);
      if (done === "late") return fail("E_IN_PROGRESS", "the launch is still running; retry with the same command_id", { operation_id: operationId });
      committed = done === true;
    } finally {
      clearTimeout(timer);
    }
    const receipt = await this.#receipt(meta.command_id);
    if (receipt === null) {
      const op = await this.#deps.storage.query<{ phase: string } | null>("operation.get", { operation_id: operationId });
      return fail("E_IN_PROGRESS", op?.phase === "review" ? "the launch needs a human: recovery stopped for review" : "the launch is still running; retry with the same command_id", { operation_id: operationId, phase: op?.phase ?? null });
    }
    // A new resume driver may find a receipt already committed by recovery. Only the driver
    // which actually writes the first terminal receipt owns a non-replayed response.
    return this.#answerReceipt(receipt, meta, distinguishReplay ? joined || !committed : false, legacyHash);
  }

  /** One driver per operation; concurrent callers share it. */
  #start(operationId: string): Promise<boolean | void> {
    let drive = this.#drives.get(operationId);
    if (drive === undefined) {
      drive = this.#drive(operationId, false).finally(() => this.#drives.delete(operationId));
      // A caller that already answered E_IN_PROGRESS no longer listens; the outcome is in the journal.
      drive.catch((error: unknown) => this.#deps.trace("launch.drive_stopped", { operation_id: operationId, code: (error as { error?: KspErr }).error?.code ?? "E_INTERNAL" }));
      this.#drives.set(operationId, drive);
    }
    return drive;
  }

  // ---------------------------------------------------------------- preflight

  async #preflight(body: Record<string, unknown>): Promise<Resolved | null> {
    const agentId = typeof body["agent_id"] === "string" ? body["agent_id"] : null;
    const pre = await this.#deps.storage.query<{
      task: { project_id: string } | null;
      repositories: { id: string; primary_path: string; integration_ref: string }[];
      workspace: { id: string; kind: string; state: string; immutable_path: string; machine_id: string; repository_id: string | null; base_oid: string | null } | null;
    }>("launch.preflight", { task_id: body["task_id"], agent_id: agentId });
    const ws = pre.workspace;
    if (ws !== null && ws.repository_id !== null) return { repository_id: ws.repository_id, base_oid: body["base"] === undefined || body["base"] === null ? ws.base_oid : await this.#base(pre.repositories.find((r) => r.id === ws.repository_id), body["base"] as string) };
    if (ws !== null) {
      // KAI-327: a relaunch returns to its folder, which may be back after having been away (an unmounted disk).
      if (ws.state === "ready" && !isDir(ws.immutable_path)) return fail("E_WORKSPACE_UNAVAILABLE", `the agent's folder ${ws.immutable_path} no longer exists`, { workspace_id: ws.id, remediation: "Restore the folder and launch again, or create a new agent for this task in another folder." });
      return { folder: ws.immutable_path, machine_id: ws.machine_id };
    }
    // launch.intent refuses a missing task with its own code.
    if (typeof body["folder"] === "string") return pre.task === null ? null : { folder: body["folder"], machine_id: this.#deps.installId };
    const wanted = typeof body["repository_id"] === "string" ? body["repository_id"] : null;
    const repo = wanted !== null ? pre.repositories.find((r) => r.id === wanted) : pre.repositories.length === 1 ? pre.repositories[0] : undefined;
    // No task, no repository, or an ambiguous choice: launch.intent refuses with the exact code (M9-C18).
    if (pre.task === null || repo === undefined) return null;
    const base = typeof body["base"] === "string" ? body["base"] : repo.integration_ref;
    const oid = await this.#base(repo, base);
    if (oid === null) return fail("E_INVALID_ARGUMENT", "base does not resolve to a commit in the repository", { field: "base" });
    return { repository_id: repo.id, base_oid: oid };
  }

  async #base(repo: { primary_path: string } | undefined, base: string): Promise<string | null> {
    if (repo === undefined) return null;
    if (base.startsWith("-") || base.length === 0 || base.length > 255) return fail("E_INVALID_ARGUMENT", "base is not a ref or commit", { field: "base" });
    try {
      await this.#deps.git.requireSupported();
      return await this.#deps.git.refOid(repo.primary_path, base);
    } catch (error) {
      if (error instanceof GitError) return fail(error.code, error.message, { remediation: "Install Git 2.36 or later, then launch again." });
      throw error;
    }
  }

  // ---------------------------------------------------------------- the operation side

  async #view(operationId: string): Promise<LaunchView> {
    const view = await this.#deps.storage.query<LaunchView | null>("launch.get", { operation_id: operationId });
    if (view === null) throw new Error(`no agent.launch ${operationId}`);
    return view;
  }

  async #drive(operationId: string, recovering: boolean): Promise<boolean | void> {
    let view = await this.#view(operationId);
    if (!OPEN.has(view.parent.phase)) return; // Ended, or in review: a human decides.
    const payload = JSON.parse(view.parent.recovery_payload) as ParentPayload;
    const provisionOp = view.children.find((c) => c.kind === "workspace.provision");
    const spawnOp = view.parent.kind === "session.resume" ? view.parent : view.children.find((c) => c.kind === "session.spawn");

    if (spawnOp !== undefined && spawnOp.phase === "applying") return this.#reconcileSpawn(view, spawnOp, payload);
    if (recovering && spawnOp !== undefined && spawnOp.phase === "intended" && (provisionOp === undefined || !OPEN.has(provisionOp.phase))) {
      // Nothing was sent; M5 section 6.5: an intended spawn fails at recovery, it is not started now.
      return this.#finish(view, payload, { outcome: "failed", trigger: "launch_refused", cause: { code: "E_SPAWN_FAILED", message: "kairosd stopped before the spawn was sent" }, remediation: REMEDIATION.spawn });
    }

    if (provisionOp !== undefined && OPEN.has(provisionOp.phase)) {
      const op: ProvisionOperation = { id: provisionOp.id, phase: provisionOp.phase, step: provisionOp.step, resource_id: provisionOp.resource_id, payload: JSON.parse(provisionOp.recovery_payload) as ProvisionPayload };
      const end = await provision({ git: this.#deps.git, mutex: this.#deps.mutex, store: this.#deps.storage, installId: this.#deps.installId }, op, recovering);
      faultPoint("J3"); // After the last Git or marker action, before its result commits.
      this.#deps.trace("launch.provision", { operation_id: op.id, outcome: end.outcome, ...(end.outcome === "failed" || end.outcome === "compensated" ? { cause: end.cause.code } : {}) });
      if (end.outcome === "review") {
        await this.#deps.storage.apply("launch.review", { operation_id: op.id, reason: end.reason, observed: end.observed });
        return;
      }
      await this.#deps.storage.apply("workspace.provision_done", { operation_id: op.id, outcome: end.outcome, cause: end.outcome === "applied" ? null : end.cause });
      faultPoint("J4"); // After the child's result commit, before the parent finishes.
      if (end.outcome !== "applied") {
        view = await this.#view(operationId);
        return this.#finish(view, payload, { outcome: "failed", trigger: "launch_refused", cause: end.cause, remediation: REMEDIATION.provision });
      }
      view = await this.#view(operationId);
    }

    if (view.workspace === null || view.workspace.state !== "ready") {
      return this.#finish(view, payload, { outcome: "failed", trigger: "launch_refused", cause: { code: "E_WORKSPACE_UNAVAILABLE", message: `the workspace is ${view.workspace?.state ?? "absent"}` }, remediation: REMEDIATION.unavailable });
    }
    if (recovering) {
      // M5 sections 6.4 and 6.5: recovery finishes an open provision but never proceeds to a spawn.
      // The spawn was never sent, so it fails; the ready workspace stays for an explicit relaunch.
      // (Outline 2.5's J2/J3 trials found recovery spawning here after it finished the provision.)
      return this.#finish(view, payload, { outcome: "failed", trigger: "launch_refused", cause: { code: "E_SPAWN_FAILED", message: "kairosd stopped before the spawn was sent" }, remediation: REMEDIATION.spawn });
    }
    if (spawnOp === undefined || spawnOp.phase !== "intended") throw new Error(`agent.launch ${operationId} has no intended session.spawn`);
    return this.#spawn(view, spawnOp, payload);
  }

  async #spawn(view: LaunchView, spawnOp: OperationRow, payload: ParentPayload): Promise<boolean | void> {
    const session = view.session!;
    const agent = view.agent!;
    const cwd = view.workspace!.immutable_path;
    const key = { session_id: session.session_id, runtime_epoch: session.runtime_epoch };
    for (const place of this.#places.values()) if (place.operation_id === view.parent.id) place.session = key; // The host lists it from the spawn on.
    const refused = (cause: Cause, remediation: string) => this.#finish(view, payload, { outcome: "failed", trigger: "launch_refused", cause, remediation });

    // KAI-191: checked again for the node this launch actually uses: a relaunch or resume may carry a saved one.
    const launchNode = payload.provider_options["node"];
    if (typeof launchNode === "string") {
      const problem = this.#unknownNode(launchNode);
      if (problem !== null) return refused({ code: "E_NOT_FOUND", message: problem }, REMEDIATION.refused);
    }
    const binding = this.#deps.provider(agent.provider);
    if (binding === null) return refused({ code: "E_INVALID_ARGUMENT", message: `no adapter for provider ${agent.provider}` }, REMEDIATION.refused);
    let prepared: Awaited<ReturnType<ProviderBinding["prepare"]>>;
    try {
      prepared = await binding.prepare({ ...key, cwd, options: payload.provider_options, ...(payload.resumed === true ? { provider_session_id: payload.provider_session_id ?? null } : {}) });
    } catch (error) {
      return refused({ code: "E_INVALID_ARGUMENT", message: `the provider could not be prepared: ${(error as Error).message}` }, REMEDIATION.refused);
    }
    if (payload.resume_mode === "relaunch" && (binding.adapter.provider !== "generic" || resumeMode(prepared.entry, agent.provider) !== "relaunch")) {
      return refused({ code: "E_RESUME_NOT_AVAILABLE", message: "the prepared adapter no longer supports the recorded generic relaunch" }, REMEDIATION.refused);
    }
    // M6-C12: selection never blocks a launch. A failure gives an empty block and a warning.
    let context = EMPTY_CONTEXT;
    let contextWarning: string | null = null;
    let selectionBudget: { x_tokens: number; cap_tokens: number } | undefined;
    if (this.#deps.context !== undefined) {
      try {
        const launchRole = payload.provider_options["role"];
        const prompt = payload.resumed === true ? null : launchPromptText(agent.provider, payload.provider_options["start_args"]);
        const node = agent.provider !== "generic" && typeof payload.provider_options["node"] === "string" ? payload.provider_options["node"] : null;
        context = await this.#deps.context({ task_id: agent.task_id, task_key: view.task?.key ?? agent.task_id, agent_id: agent.id, project_id: view.task?.project_id ?? null, role: typeof launchRole === "string" ? launchRole : null, prompt, ...(node === null ? {} : { node }) });
      } catch (error) {
        selectionBudget = (error as { selection_budget?: { x_tokens: number; cap_tokens: number } } | null)?.selection_budget;
        contextWarning = `launch context selection failed, so this launch has none: ${error instanceof Error ? error.message : "unknown selection failure"}`;
        this.#deps.trace("launch.context_failed", { operation_id: view.parent.id });
      }
    }
    const options = payload.provider_options;
    const contextPath = join(this.#deps.runtimesDir, session.runtime_id, "kairos-context.md");
    // KAI-099 (I1): start_args reach a fresh launch only; a resume or relaunch replays argv alone.
    const start = payload.resumed !== true && Array.isArray(options["start_args"]) ? { start_args: options["start_args"] as string[] } : {};
    // The launch's own permission mode, else Settings' default for the provider. A relaunch replays
    // provider_options, so a mode picked at launch stays; one left to Settings follows Settings.
    let permissions: PermissionMode = "ask";
    if (isProviderPermissionMode(agent.provider, options["permissions"])) permissions = options["permissions"];
    else {
      try { permissions = this.#deps.permissionDefault?.(agent.provider) ?? "ask"; } catch { permissions = "ask"; }
    }
    const request = { ...key, cwd, runtime_dir: join(this.#deps.runtimesDir, session.runtime_id), permissions, ...(Array.isArray(options["argv"]) ? { argv: options["argv"] as string[] } : {}), ...start, ...prepared.request, ...(context.text === "" ? {} : { context: { text: context.text, path: contextPath } }) };
    const spec = payload.resumed === true
      ? binding.adapter.resumeSpec({ ...request, provider_session_id: payload.provider_session_id ?? null }, prepared.entry)
      : binding.adapter.launchSpec(request, prepared.entry);
    if (isRefusal(spec)) return refused({ code: spec.code, message: spec.reason }, REMEDIATION.refused);
    // KAI-156 lane H: options this provider version cannot honor. A resume asked for none, so it answers none.
    const warnings = payload.resumed === true ? [] : this.#warnings(binding, agent.provider, options, prepared, permissions, spec.runtime.hooks);
    // KAI-159: a generation whose conversation already holds the launch context (a Codex resume)
    // delivers none, so the runtime neither writes, exports, nor counts it: no facts reach the agent.
    const launchedRole = context.launch_role;
    if (launchedRole !== undefined) {
      // KAI-236: the row says which role the agent works under. Never blocks a launch.
      const told = spec.context_in_conversation !== true && context.text !== "";
      await this.#deps.recordRole?.({ agent_id: agent.id, ...launchedRole, told }).catch((error: unknown) => this.#deps.trace("launch.role_record_failed", { agent_id: agent.id, message: String((error as Error)?.message ?? error).slice(0, 300) }));
    }
    if (spec.context_in_conversation === true) {
      context = { ...context, text: "", characters: 0, estimated_tokens: 0, ...(context.selected === undefined ? {} : { selected: context.selected.map((row) => ({ ...row, count: 0 })) }) };
    }
    if (prepared.env !== undefined) for (const [name, value] of Object.entries(prepared.env)) spec.env[name] = value;
    // Generic CLIs can explicitly read this file; full adapters also inject the selected block.
    if (context.text !== "") spec.env["KAIROS_CONTEXT_FILE"] = { literal: contextPath };
    // Both PTY hosts require these values. Derive PWD from the effective spec, never the parent.
    spec.env["PWD"] = { literal: spec.cwd };
    spec.env["TERM"] ??= { literal: this.#deps.baseEnv["TERM"] ?? "xterm-256color" };
    spec.env["PATH"] ??= { literal: agentPath(this.#deps.baseEnv) };
    // A Mac that reaches the internet only through a web proxy has it in kairosd's own unit (KAI-191).
    for (const name of PROXY_VARIABLES) {
      const value = this.#deps.baseEnv[name];
      if (value !== undefined && value !== "") spec.env[name] ??= { literal: value };
    }
    // KAI-191: launched for a cluster node. `kairos node` reads KAIROS_NODE, and ssh needs the user's
    // agent for a key with a passphrase; a terminal on the node runs ssh itself.
    if (typeof options["node"] === "string") {
      if (agent.provider !== "generic") spec.env["KAIROS_NODE"] = { literal: options["node"] };
      const agentSocket = this.#deps.baseEnv["SSH_AUTH_SOCK"];
      if (agentSocket !== undefined && agentSocket !== "") spec.env["SSH_AUTH_SOCK"] = { literal: agentSocket };
    }

    // The host before the commit: an unreachable host leaves the launch open for a retry.
    let host: HostPort;
    try {
      host = await this.#deps.host({ start: true });
    } catch (error) {
      if (error instanceof KspFailure) throw error;
      return fail("E_HOST_LOST", `no PTY host: ${(error as Error).message}`, undefined, true);
    }
    if (payload.resumed === true) {
      const reports = await host.list();
      if (reports === null) return fail("E_HOST_LOST", "the host could not confirm the prior runtime ended", undefined, true);
      if (reports.some((row) => row.session_id === session.session_id && ["running", "spawning", "terminating", "exiting"].includes(row.state))) return refused({ code: "E_RESUME_NOT_AVAILABLE", message: "the host still runs an earlier generation" }, REMEDIATION.refused);
    }

    const tokens = mintTokens();
    // M13: every adapter's spec carries runtime (provider, version, hooks, hook_problems) since 1.6.
    const runtime = spec.runtime;
    if (runtime.hooks === "enabled") this.#deps.hookHealth?.begin(key);
    const stored = {
      argv: storedArgv(spec),
      cwd: spec.cwd,
      // Only the effective resolved non-secret home; never reconstruct it during adoption.
      provider_home: prepared.entry.provider === "codex" && gatedValue(prepared.entry.launch.home_env) === "CODEX_HOME"
        && spec.env["CODEX_HOME"] !== undefined && "literal" in spec.env["CODEX_HOME"] ? spec.env["CODEX_HOME"].literal : prepared.provider_home ?? null,
      env_names: Object.keys(spec.env).sort(),
      files: [...spec.files.map((f) => f.name), ...(context.text === "" ? [] : ["kairos-context.md"])],
      runtime,
      manifest_entry: prepared.entry,
      notices: [...spec.notices, ...warnings, ...(contextWarning === null ? [] : [contextWarning])],
      context: { characters: context.characters, estimated_tokens: context.estimated_tokens },
    };
    const usageSeed = launchUsageSeed(context, this.#deps.context === undefined ? "disabled" : contextWarning === null ? "selected" : "selection_failed", selectionBudget);
    if (usageSeed === null) {
      try { this.#deps.trace("analytics.launch_metadata_invalid", { runtime_id: session.runtime_id }); } catch { /* Observer only. */ }
    }
    await this.#deps.storage.apply("launch.spawn_start", { operation_id: spawnOp.id, hook_token_hash: tokens.hook_hash, report_token_hash: tokens.report_hash, stored,
      usage_seed: usageSeed });
    faultPoint("J2"); // After the applying commit, before pty.spawn.
    // Register the probed policy before tokens authenticate or a spawned hook can report.
    this.#deps.lifecycle?.launch(key, effectiveLaunchEntry(prepared.entry, runtime));
    this.#deps.tokens.bind({ task_id: agent.task_id, agent_id: agent.id, ...key }, { hook: tokens.hook_hash, report: tokens.report_hash });
    this.#emit(view.parent.id, { argv: stored.argv, cwd, cols: payload.cols, rows: payload.rows });

    let res: HostResponse;
    try {
      this.#writeRuntimeFiles(session.runtime_id, spec, context);
      const launch = resolveLaunch(spec, prepared.entry, this.#deps.baseEnv, {
        hookToken: tokens.hook,
        reportToken: tokens.report,
        secret: (ref) => {
          throw new Error(`secret ${ref} has no broker yet`);
        },
      });
      res = await host.spawn({ ...key, cols: payload.cols, rows: payload.rows, argv: launch.argv, cwd: launch.cwd, env: launch.env, lease_gen: 1, model: terminalModelSpec() });
      faultPoint("J3"); // After pty.spawn returns, before launch.finish commits.
    } catch (error) {
      // Nothing reached the host: a local failure after the applying commit.
      return this.#finish(view, payload, { outcome: "failed", trigger: "host_failed", cause: { code: "E_SPAWN_FAILED", message: (error as Error).message }, remediation: REMEDIATION.spawn });
    }
    if (res.ok) return this.#finish(view, payload, { ...this.#fromHostState(res.body["state"], payload.resumed === true ? res.body["exit"] : undefined), warnings });
    if (isTransportLoss(res.error)) {
      // The spawn may have landed. The launch stays open; a retry or a restart reconciles it without re-sending.
      return fail("E_HOST_LOST", `the host did not answer pty.spawn (${res.error.message}); a retry with the same command_id reconciles it and never starts a second agent`, { operation_id: view.parent.id }, true);
    }
    return this.#finish(view, payload, { outcome: "failed", trigger: "host_failed", cause: { code: "E_SPAWN_FAILED", message: `${res.error.code}: ${res.error.message}` },
      remediation: res.error.code === "E_LIMIT_SESSIONS" ? REMEDIATION.full : REMEDIATION.spawn });
  }

  #warnings(binding: ProviderBinding, provider: string, options: Record<string, unknown>, prepared: { entry: ManifestEntry; version: string | null }, settings: PermissionMode, hooks?: LaunchSpec["runtime"]["hooks"]): string[] {
    return launchOptionWarnings(binding.adapter, {
      entry: prepared.entry, version: prepared.version, settings_permissions: settings, hooks,
      permissions: isProviderPermissionMode(provider, options["permissions"]) ? options["permissions"] : undefined,
      idle_exit_minutes: typeof options["idle_exit_minutes"] === "number" ? options["idle_exit_minutes"] : undefined,
    });
  }

  /**
   * KAI-156 lane H: what `schedule.add` should warn about now, from the CLI installed now; the launch
   * checks again when it fires. [] when nothing was asked for, or the CLI cannot be probed.
   */
  async optionWarnings(provider: string, options: Record<string, unknown>): Promise<string[]> {
    const binding = this.#deps.provider(provider);
    if (binding === null) return [];
    try {
      const settings = options["permissions"] === undefined ? this.#deps.permissionDefault?.(provider) ?? "ask" : "ask";
      if (options["permissions"] === undefined && options["idle_exit_minutes"] === undefined && settings === "ask") return [];
      const prepared = await binding.prepare({ session_id: this.#deps.newId(), runtime_epoch: 1, cwd: this.#deps.runtimesDir, options });
      return this.#warnings(binding, provider, options, prepared, settings);
    } catch (error) {
      this.#deps.trace("launch.option_warnings_failed", { provider, message: String((error as Error)?.message ?? error).slice(0, 300) });
      return [];
    }
  }

  #fromHostState(state: unknown, exit?: unknown): Outcome {
    if (state === "running") return { outcome: "applied", trigger: "host_running", cause: null };
    if (state === "spawning") return { outcome: "applied", trigger: null, cause: null }; // the host has it; host_running arrives as a host event
    if (state === "exited") return {
      outcome: "applied", trigger: "host_running", cause: null,
      // A recovered resume may have exited while kairosd was absent. Commit its end with the receipt.
      ...(exit === undefined ? {} : { exit: typeof exit === "object" && exit !== null ? exit as Record<string, unknown> : { reason: "exited" } }),
    };
    return { outcome: "failed", trigger: "host_failed", cause: { code: "E_SPAWN_FAILED", message: `the host reports the spawn ${String(state)}` }, remediation: REMEDIATION.spawn };
  }

  /** M1 section 7 rows 13 and 14: the host's report decides; no report means failed. Never a second pty.spawn. */
  async #reconcileSpawn(view: LaunchView, spawnOp: OperationRow, payload: ParentPayload): Promise<boolean | void> {
    const session = view.session!;
    let reports: HostSummary[] | null = null;
    try {
      reports = await (await this.#deps.host({ start: false })).list();
    } catch {
      reports = null;
    }
    const same = reports?.find((r) => r.session_id === session.session_id && r.runtime_epoch === session.runtime_epoch);
    this.#deps.trace("launch.reconcile_spawn", { operation_id: view.parent.id, spawn_operation_id: spawnOp.id, host: reports === null ? "absent" : "present", reported: same?.state ?? null });
    if (same === undefined) {
      return this.#finish(view, payload, { outcome: "failed", trigger: "spawn_timeout", cause: { code: "E_SPAWN_FAILED", message: reports === null ? "no PTY host reports the spawn" : "the PTY host does not run this spawn" }, remediation: REMEDIATION.ambiguous });
    }
    return this.#finish(view, payload, this.#fromHostState(same.state, payload.resumed === true && same.state === "exited" ? same.exit ?? { reason: "exited" } : undefined));
  }

  async #finish(view: LaunchView, payload: ParentPayload, out: Outcome): Promise<boolean> {
    const session = view.session;
    const agentId = view.agent?.id ?? payload.agent_id;
    const key = session === null ? null : { session_id: session.session_id, runtime_epoch: session.runtime_epoch };
    if (payload.resumed === true && out.trigger === "launch_refused") out = { ...out, trigger: "host_failed" };
    // KAI-233: a refused or failed resume never says the agent did not start; its conversation is intact.
    const started: readonly (string | undefined)[] = [REMEDIATION.refused, REMEDIATION.spawn, REMEDIATION.ambiguous];
    if (payload.resumed === true && payload.resume_mode !== "relaunch" && started.includes(out.remediation)) out = { ...out, remediation: REMEDIATION.resume };
    const result =
      out.outcome === "applied"
        ? payload.resumed === true ? { ...key, ...(payload.resume_mode === "relaunch" ? { relaunch_label: RELAUNCH_LABEL } : {}) } : { ...key, agent_id: agentId, created: payload.created ?? !payload.relaunch, ...(out.warnings?.length ? { warnings: out.warnings } : {}) }
        : { error: { code: "E_SPAWN_FAILED", message: out.cause?.message ?? "the launch failed", details: payload.resumed === true
          ? { session: key, cause: { code: out.cause?.code ?? null }, remediation: out.remediation ?? null }
          : { ...key, agent_id: agentId, cause: out.cause?.code ?? null, remediation: out.remediation ?? null } } };
    const finished = await this.#deps.storage.apply("launch.finish", {
      operation_id: view.parent.id,
      ...(this.#deps.statusObserver === undefined ? {} : { capture_status: true }),
      outcome: out.outcome,
      result,
      trigger: out.trigger,
      cause: out.cause,
      ...(out.exit === undefined ? {} : { exit: out.exit }),
      ...(out.remediation === undefined ? {} : { remediation: out.remediation }),
      ...(out.host_instance_id === undefined ? {} : { host_instance_id: out.host_instance_id }),
    });
    // Dispatch the exact writer snapshot before end/mirror can invalidate this generation.
    // This removes internal decoration even when an observer is absent; receipts use result above.
    const committed = statusCommitResult(finished.result as { already?: string; usage_manifest?: LaunchUsageManifest;
      status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean }, this.#deps.statusObserver,
      () => this.#deps.trace("attention.status_capture_dropped", { operation_id: view.parent.id }));
    if (committed.already !== undefined) return false;
    // The writer returned only after the successful receipt/state transaction committed.
    if (committed.usage_manifest !== undefined) offerLaunchUsage(this.#deps.usage, committed.usage_manifest, this.#deps.trace);
    if (session !== null && (out.outcome === "failed" || out.exit !== undefined)) {
      this.#deps.tokens.drop(session.session_id);
      this.#deps.lifecycle?.end({ session_id: session.session_id, runtime_epoch: session.runtime_epoch });
    }
    this.#deps.trace("launch.finished", { operation_id: view.parent.id, outcome: out.outcome, cause: out.cause?.code ?? null });
    this.#emit(view.parent.id, null);
    return true;
  }

  /** The attached event (P1's last step): the session row, as it now stands, to every view. */
  #emit(operationId: string, launch: { argv: string[]; cwd: string; cols: number; rows: number } | null): void {
    const events = this.#deps.events;
    if (events === undefined) return;
    void this.#view(operationId).then(
      (view) => {
        if (view.session === null) return;
        const spawn = view.parent.kind === "session.resume" ? view.parent : view.children.find((child) => child.kind === "session.spawn");
        const payload = spawn === undefined ? null : JSON.parse(spawn.recovery_payload) as { cols: number; rows: number; launch?: { argv: string[]; cwd: string } };
        const stored = payload?.launch;
        events.session(view.session, launch ?? (stored === undefined ? null : { argv: stored.argv, cwd: stored.cwd, cols: payload!.cols, rows: payload!.rows }));
      },
      () => {},
    );
  }

  /** Generated provider files and the launch context, in `<support>/runtimes/<runtime_id>/` (0700), never a worktree. */
  #writeRuntimeFiles(runtimeId: string, spec: LaunchSpec, context: LaunchContextBlock): void {
    if (spec.files.length === 0 && context.text === "") return;
    const dir = join(this.#deps.runtimesDir, runtimeId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    for (const file of spec.files) {
      // A plain name, or one plain folder and a plain name (Gemini reads its context from a folder of its own).
      const parts = file.name.split("/");
      if (parts.length > 2 || parts.some((p) => p === "" || p.startsWith(".") || p.includes("\\") || p.includes("\0"))) throw new Error(`generated file name ${file.name} is not a plain name`);
      if (parts.length === 2) {
        const sub = join(dir, parts[0]!);
        mkdirSync(sub, { recursive: true, mode: 0o700 });
        if (!lstatSync(sub).isDirectory()) throw new Error(`generated folder ${parts[0]} is not a plain folder`);
        chmodSync(sub, 0o700);
      }
      writeFileSync(join(dir, file.name), file.contents, { mode: file.mode & 0o700 });
    }
    if (context.text !== "") writeFileSync(join(dir, "kairos-context.md"), context.text, { mode: 0o600 });
  }
}
