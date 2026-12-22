// kairosd's glue for Phase 1 sessions (outline 1.7). The spike daemon keeps one in-memory
// SessionRecord per runtime for attach, leases, input, and views; a Phase 1 (durable) record
// lives in SQLite instead, so it is mirrored here, never written to spike-sessions.json, and every
// state change the daemon makes to it becomes a section 6.2 runtime trigger in M5.
import { realpathSync } from "node:fs";
import { tmpdir, totalmem } from "node:os";
import { basename, join, win32 } from "node:path";
import { resolveGenericArgv } from "./resolve-binary.js";
import { DEFAULT_TMP_ROOTS, genericAdapter, hookClientProblems, inspectHookClient, kimiAdoptedStatusEntry, loadManifest, onLaunchOutput, opencodeAdapter, selectEntry, startHookHealth, unknownEntry, type HookClientPaths, type HookHealthState, type LaunchSpec, type ManifestEntry, type ProviderAdapter } from "@kairos/providers";
import { isNodeName, nodeTerminalArgv } from "@kairos/remote";
import { Git, RepoMutex, gitChildEnvironment, locateGit, inspectWorkspace as inspectWorkspaceGit, type CapturedEnvironment, type WorkspaceView } from "@kairos/git";
import type { CapturedStatusInputs } from "@kairos/domain";
import { statusCommitResult } from "../ksp/attention.js";
import type { CommittedStatusObserver } from "../ksp/status-source.js";
import type { SessionRecord, SessionState } from "../state.js";
import { codexBinding, installHookClient } from "./codex.js";
import { copilotBinding } from "./copilot.js";
import { geminiBinding } from "./gemini.js";
import { openrouterBinding } from "./openrouter.js";
import { grokBinding } from "./grok.js";
import { opencodeBinding } from "./opencode.js";
import { cursorBinding } from "./cursor.js";
import { antigravityBinding } from "./antigravity.js";
import { kimiBinding } from "./kimi.js";
import { claudeBinding } from "./claude.js";
import { isDir } from "./project-workspace.js";
import { DurableTerminator } from "./terminate.js";
import { probeOwnRollout, type OwnRuntimeKey } from "./own-rollout-identity.js";
import { OwnRolloutIdentityCoordinator } from "./own-rollout-coordinator.js";
import { effectiveLaunchEntry, LaunchPipeline, type ContextSource, type HostPort, type LaunchLifecycle, type LaunchStorage, type ProviderBinding, type SessionRow } from "./pipeline.js";
import { offerLaunchUsage, readLaunchUsage, type LaunchUsagePort, type LaunchUsageRef, type RecordedLaunchVersion } from "./usage.js";
import { RuntimeTokenCache, type DurableTokenRow } from "./tokens.js";
import { permissionDefault, readCoreSettings } from "../core-agents/settings.js";
import { localComputerName } from "../launch-devices.js";
import { autoMaxAgents } from "./slots.js";

/** The storage handler module both workers load beside M8's (M5 section 5.1). */
/** Until install records a Git path (M9 section 4.2): KAIROS_GIT, or what locateGit finds (the system Git on macOS). */
export const DEFAULT_GIT = process.env["KAIROS_GIT"] ?? locateGit();

export const LAUNCH_HANDLER_MODULE = new URL("./module.js", import.meta.url).href;

export type DurableRow = SessionRow & DurableTokenRow & { provider: string; cwd: string; spawn_payload: string | null; idle_exit_json?: string | null; suspend_json?: string | null };

/** M8 runtime state to the M1 section 8 view vocabulary the spike record carries. */
export function viewState(row: { state: string; terminating: number; ended: string | null; exit_json: string | null }): SessionState {
  if (row.state === "failed") return "failed";
  if (row.exit_json !== null || row.ended !== null || row.state === "completed" || row.state === "cancelled" || row.state === "sleeping") return "exited";
  if (row.state === "created" || row.state === "starting") return "starting";
  return row.terminating === 1 ? "terminating" : "running";
}

/** A daemon-side view change on a durable record, as a section 6.2 trigger (null: none applies). */
export function triggerFor(state: SessionState): Record<string, unknown> | null {
  switch (state) {
    case "running":
      return { kind: "host_running" };
    case "terminating":
      return { kind: "terminate_requested" };
    case "exited":
      return { kind: "exit", reason: "exited" };
    case "failed":
      return { kind: "host_failed" };
    case "orphaned":
      return { kind: "host_lost" };
    default:
      return null;
  }
}

export interface LaunchRuntimeOptions {
  storage: LaunchStorage;
  installId: string;
  runtimesDir: string;
  /** `<support>`: the Codex hook client installs under it (KAI-036 handoff). */
  supportDir: string;
  /** kairosd's KSP socket: the Codex hook client's hello target. */
  socketPath: string;
  /** The daemon's host: `start: false` returns only an attached host, or throws. */
  host(options: { start: boolean }): Promise<HostPort>;
  /** Upserts a durable record into the daemon's list and publishes its view. */
  publish(record: SessionRecord): void;
  trace(event: string, fields: object): void;
  newId(): string;
  /** M9 section 4.2: resolved at install, never looked up on PATH at run time. */
  gitPath?: string;
  env?: Record<string, string | undefined>;
  /** M9 section 4.4: the login shell's captured allowlist, when kairosd has captured it. */
  captured?: CapturedEnvironment;
  providers?: Readonly<Record<string, ProviderBinding>>;
  context?: ContextSource;
  /** KAI-236: pipeline.ts LaunchDeps.recordRole. */
  recordRole?: (launched: { agent_id: string; role: string; source: string; read_at: number; told: boolean }) => Promise<void>;
  usage?: LaunchUsagePort;
  /** Inject the lifecycle observation sink itself, not a second resolver or analytics queue. */
  statusObserver?: CommittedStatusObserver;
  lifecycle?: LaunchLifecycle;
  waitMs?: number;
  /** The node the Codex hook client runs under; default: kairosd's own. */
  node?: string;
  /** KAI-159: a generation session.suspend_for_restart closed; its terminate or kill exit sleeps (row 12). */
  suspended?: (ref: { session_id: string; runtime_epoch: number }) => boolean;
}

/** The generic adapter needs no probe run: its manifest entry is static (M8 section 7.3). */
export function adapterBinding(adapter: ProviderAdapter): ProviderBinding {
  return {
    adapter,
    async prepare() {
      const probe = await adapter.probe({
        os: "macos",
        binary: "",
        run: () => Promise.reject(new Error("this adapter's probe runs no process")),
      });
      return { entry: probe.entry, version: probe.version };
    },
  };
}

/** Whether a resolved program is Claude Code: `claude`, or on Windows `claude.exe` or npm's `claude.cmd`, in any case. */
export function isClaudeProgram(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return basename(path) === "claude";
  return /^claude(?:\.exe|\.cmd)?$/i.test(win32.basename(path));
}

/**
 * The generic adapter with KAI-099's program lookup: a command whose first word is a bare name
 * (the Claude profile sends `claude ...`) runs that program's installed absolute path.
 */
export function genericBinding(env: Record<string, string | undefined>, hooks?: PromptHookOptions): ProviderBinding {
  const base = adapterBinding(genericAdapter);
  let script: string | null = null;
  return {
    adapter: genericAdapter,
    async prepare(input) {
      const prepared = await base.prepare(input);
      const argv = input.options["argv"];
      // KAI-191: a terminal for a cluster node runs there through ssh: its command, or a login shell.
      const node = input.options["node"];
      if (isNodeName(node)) {
        const words = Array.isArray(argv) && argv.every((word) => typeof word === "string") ? argv as string[] : [];
        return { ...prepared, request: { argv: nodeTerminalArgv(node, words) } };
      }
      if (!Array.isArray(argv) || argv.length === 0 || argv.some((word) => typeof word !== "string")) return prepared;
      const resolved = resolveGenericArgv(argv as string[], env);
      // KAI-103: Claude Code gets Kairos's prompt-only UserPromptSubmit hook, so its typed prompts
      // reach the core agents (prompts.md, data extraction). Anything wrong turns the hook off only.
      let promptHook: HookClientPaths | null = null;
      if (hooks !== undefined && isClaudeProgram(resolved[0]!)) {
        try {
          script ??= installHookClient(hooks.supportDir);
          const facts = inspectHookClient({ node: realpathSync(hooks.node ?? process.execPath), script, socket: hooks.socketPath });
          const home = env["HOME"] ?? "";
          const problems = hookClientProblems(facts, { worktree: input.cwd, codexHome: join(home, ".claude"), tmpRoots: [...DEFAULT_TMP_ROOTS, realpathSync(env["TMPDIR"] ?? tmpdir())] });
          if (problems.length === 0) promptHook = { node: facts.node.path, script: facts.script.path, socket: facts.socket };
          else hooks.trace?.("launch.prompt_hook_off", { problems: problems.slice(0, 5) });
        } catch (error) {
          script = null;
          hooks.trace?.("launch.prompt_hook_off", { problems: [(error as Error).message.slice(0, 200)] });
        }
      }
      return { ...prepared, request: { argv: resolved, ...(promptHook === null ? {} : { prompt_hook: promptHook }) } };
    },
  };
}

/** Where Claude's prompt hook client lives and reports (KAI-103); the same client Codex runs. */
export interface PromptHookOptions {
  supportDir: string;
  socketPath: string;
  node?: string | undefined;
  trace?: ((event: string, fields: object) => void) | undefined;
}

export class LaunchRuntime {
  readonly tokens = new RuntimeTokenCache();
  /** Standalone fallback only. An injected observation sink owns hook health for real launches. */
  readonly hooks: HookHealthTracker;
  readonly pipeline: LaunchPipeline;
  readonly terminator: DurableTerminator;
  /** M9 section 4.1 rule 7: one Git mutation per repository; remote commands share it (workspace/remote.ts). */
  readonly repoMutex = new RepoMutex();
  readonly #options: LaunchRuntimeOptions;
  readonly #git: Git;
  readonly #ownIdentity: OwnRolloutIdentityCoordinator;
  /** keyId -> the view state SQLite last agreed with, so only real changes become triggers. */
  readonly #known = new Map<string, SessionState>();
  readonly #registered = new Set<string>();
  readonly #unavailable = new Set<string>();
  #queue: Promise<void> = Promise.resolve();

  constructor(options: LaunchRuntimeOptions) {
    this.#options = options;
    this.hooks = new HookHealthTracker(options.trace);
    const env = options.env ?? process.env;
    const git = new Git({ gitPath: options.gitPath ?? DEFAULT_GIT, env: gitChildEnvironment(env, options.captured ?? {}, env["SSH_AUTH_SOCK"] ?? null) });
    this.#git = git;
    const providers = options.providers ?? { generic: genericBinding(env, { supportDir: options.supportDir, socketPath: options.socketPath, node: options.node, trace: options.trace }), codex: codexBinding({ supportDir: options.supportDir, socketPath: options.socketPath, env, ...(options.node === undefined ? {} : { node: options.node }) }), kimi: kimiBinding({ env }), copilot: copilotBinding({ env }), gemini: geminiBinding({ env }), openrouter: openrouterBinding({ supportDir: options.supportDir, env, ...(options.node === undefined ? {} : { node: options.node }) }), grok: grokBinding({ env }), opencode: opencodeBinding({ adapter: opencodeAdapter, env }), cursor: cursorBinding({ env }), antigravity: antigravityBinding({ supportDir: options.supportDir, socketPath: options.socketPath, env, trace: options.trace, ...(options.node === undefined ? {} : { node: options.node }) }), claude: claudeBinding({ supportDir: options.supportDir, socketPath: options.socketPath, env, trace: options.trace, ...(options.node === undefined ? {} : { node: options.node }) }) };
    this.#ownIdentity = new OwnRolloutIdentityCoordinator({
      enqueue: (work) => {
        const pending = this.#queue.then(work);
        this.#queue = pending.then(() => undefined, () => options.trace("attention.own_identity_unknown", {}));
        return pending.catch(() => ({ bound: false, unknown: true }));
      },
      probe: (key) => probeOwnRollout(options.storage, key, Date.now()),
    });
    this.pipeline = new LaunchPipeline({
      storage: options.storage,
      git,
      mutex: this.repoMutex,
      host: options.host,
      newId: options.newId,
      provider: (name) => providers[name] ?? null,
      ...(options.context === undefined ? {} : { context: options.context }),
      ...(options.usage === undefined ? {} : { usage: options.usage }),
      ...(options.statusObserver === undefined ? {} : { statusObserver: options.statusObserver }),
      tokens: this.tokens,
      installId: options.installId,
      runtimesDir: options.runtimesDir,
      baseEnv: env,
      beforeResume: (ref) => this.#ownIdentity.schedule(ref, "explicit_resume"),
      events: { session: (row, launch) => this.#mirror(row, launch) },
      trace: options.trace,
      clientRole: "desktop",
      ...(options.lifecycle === undefined ? { hookHealth: { begin: (k: { session_id: string; runtime_epoch: number }) => this.hooks.begin(k) } } : {
        lifecycle: {
          launch: (k, entry, health) => this.#register(k, entry, health),
          launchOutput: (k, output) => options.lifecycle!.launchOutput(k, output),
          end: (k) => this.#end(k),
        },
      }),
      ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
      // Settings › Agent permissions, read again at every launch (no restart). Unknown providers ask.
      permissionDefault: (provider) => permissionDefault(readCoreSettings(options.supportDir), provider),
      // KAI-178: Settings › Maximum agents, read again at every check, and what Auto allows here.
      maxAgents: () => ({ setting: readCoreSettings(options.supportDir)["sessions.max_agents"], auto: autoMaxAgents(totalmem()) }),
      computerName: localComputerName,
      ...(options.recordRole === undefined ? {} : { recordRole: options.recordRole }),
    });
    this.terminator = new DurableTerminator({
      storage: options.storage,
      host: async () => {
        const host = await options.host({ start: false });
        if (host.terminate === undefined) throw new Error("attached host has no terminate port");
        return { list: () => host.list(), terminate: (body) => host.terminate!(body) };
      },
      trace: options.trace,
      committed: async (ref) => {
        for (const record of await this.load()) {
          if (key(record) === key(ref)) options.publish(record);
        }
      },
    });
  }

  /**
   * The token cache and the durable records, from SQLite. Before launch recovery (`settledOnly`),
   * a session still `created` or `starting` is left out: its open launch decides it, not the spike
   * reconcile, so the remediation a user sees is the launch's own.
   */
  async load(options: { settledOnly?: boolean } = {}): Promise<SessionRecord[]> {
    const rows = await this.#options.storage.query<DurableRow[]>("sessions.durable");
    this.tokens.rebuild(rows);
    // A session with no session.spawn operation never started a generation (a pre-1.7 seed or a
    // stand-in intent; a journaled launch always has one), and M4 section 6.2's runtime is a
    // process generation, so kairosd never shows it as one.
    const started = rows.filter((row) => viewState(row) !== "starting" || row.spawn_payload !== null);
    const kept = options.settledOnly === true ? started.filter((row) => viewState(row) !== "starting") : started;
    return kept.map((row) => {
      this.#ownIdentity.register(identityKey(row));
      const record = this.#record(row, null);
      if (["running", "terminating"].includes(record.state) && row.spawn_payload !== null) {
        const stored = (JSON.parse(row.spawn_payload) as { launch?: { runtime?: LaunchSpec["runtime"]; manifest_entry?: ManifestEntry; hook_health?: HookHealthState } }).launch;
        if (stored?.runtime !== undefined && !this.#registered.has(key(record))) {
          // Adoption uses the recorded version, never the currently installed binary's probe.
          const runtime = stored.runtime;
          const recorded = stored.manifest_entry ?? selectEntry(loadManifest(), runtime.provider, runtime.version, "macos") ?? unknownEntry(runtime.provider, runtime.version, "macos");
          const entry = runtime.provider === "kimi" ? kimiAdoptedStatusEntry(recorded, runtime.version) : recorded;
          const unavailable = stored.hook_health?.health === "unavailable";
          // Even a port predating health restoration must not re-enable a dropped hook source.
          this.#register(record, effectiveLaunchEntry(entry, unavailable ? { ...runtime, hooks: "off" } : runtime), unavailable ? stored.hook_health : undefined);
          if (unavailable) {
            this.#unavailable.add(key(record));
          }
        }
      }
      this.#known.set(key(record), record.state);
      return record;
    });
  }

  /** After host adoption: every open launch ends as the journal and the host say (M5 section 6.4). */
  async recover(): Promise<string[]> {
    const recovered = await this.pipeline.recover();
    await this.terminator.recover();
    for (const row of await this.#options.storage.query<DurableRow[]>("sessions.durable")) {
      this.#ownIdentity.register(identityKey(row));
      if (row.spawn_payload !== null) {
        const stored = (JSON.parse(row.spawn_payload) as { launch?: { usage?: unknown } }).launch;
        const usage = readLaunchUsage(stored?.usage, row);
        if (usage?.eligible === true) offerLaunchUsage(this.#options.usage, usage.manifest, this.#options.trace);
      }
      if (["running", "terminating"].includes(viewState(row))) void this.#ownIdentity.schedule(identityKey(row), "attached");
    }
    return recovered;
  }

  /** Exact persisted generation only; no current binary probe or latest-agent fallback. */
  recordedVersion(ref: LaunchUsageRef): Promise<RecordedLaunchVersion | null> {
    return this.#options.storage.query("launch.recorded_version", ref);
  }

  /** Routes durable lifecycle requests without requiring an already-published in-memory view. */
  owns(sessionId: string): Promise<boolean> {
    return this.#options.storage.query<boolean>("launch.session_exists", { session_id: sessionId });
  }

  /** Forward output before terminal fan-out, even without an attached view. */
  launchOutput(ref: { session_id: string; runtime_epoch: number }, payload: Uint8Array): void {
    this.#ownIdentity.output(ref);
    const lifecycle = this.#options.lifecycle;
    if (lifecycle === undefined) {
      this.hooks.observe(ref, payload);
      return;
    }
    const health = lifecycle.launchOutput(ref, Buffer.from(payload).toString("utf8"));
    if (health?.health === "unavailable" && !this.#unavailable.has(key(ref))) {
      this.#unavailable.add(key(ref));
      this.#queue = this.#queue.then(() => this.#options.storage.apply("launch.hook_health", { ...ref, health,
        ...(this.#options.statusObserver === undefined ? {} : { capture_status: true }) })).then(
        (outcome) => {
          // Memory health may already be conservative; publish the durable policy snapshot
          // only after this exact health transaction committed, through the same sink port.
          statusCommitResult(outcome.result as { changed: boolean; status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean },
            this.#options.statusObserver, () => this.#options.trace("attention.status_capture_dropped", { ...ref }));
        },
        () => {
          this.#unavailable.delete(key(ref));
          this.#options.trace("attention.hook_health_persist_failed", { ...ref });
        },
      );
    }
  }

  #register(ref: { session_id: string; runtime_epoch: number }, entry: ManifestEntry, restoredHealth?: HookHealthState): void {
    this.#registered.add(key(ref));
    this.#options.lifecycle?.launch(ref, entry, restoredHealth);
  }

  #end(ref: { session_id: string; runtime_epoch: number }): void {
    this.#ownIdentity.end(ref);
    this.hooks.end(ref);
    this.#unavailable.delete(key(ref));
    if (this.#registered.delete(key(ref))) this.#options.lifecycle?.end(ref);
  }

  /** The Git child this runtime runs (M9 section 4.2), for cleanup. */
  get git(): Git {
    return this.#git;
  }

  /**
   * M9 section 7.2's KSP query: the workspace as Git and the journal show it now (reads only).
   * A `ready` workspace whose O1 or O3 fails is reported `missing`, and the transition is recorded
   * as an observation (D4-M9-6). Null: no such workspace.
   */
  async inspectWorkspace(workspaceId: string): Promise<WorkspaceView | null> {
    const found = await this.#options.storage.query<{
      workspace: { id: string; repository_id: string | null; task_id: string | null; kind: string; immutable_path: string; branch: string | null; base_oid: string | null; state: string; trash_path: string | null };
      repository: { primary_path: string; common_dir: string; integration_ref: string } | null;
      agent_id: string | null;
      open_operation: { id: string; kind: string; phase: string } | null;
    } | null>("workspace.get", { workspace_id: workspaceId });
    if (found === null) return null;
    const ws = found.workspace;
    if (ws.kind === "folder") {
      // KAI-327: no branch, base, or ownership marker to read; the folder may hold anything.
      return {
        workspace_id: ws.id, repository_id: null, task_id: ws.task_id, agent_id: found.agent_id, kind: "folder", path: ws.immutable_path, trash_path: null, branch: null, base_oid: null, head_oid: null,
        state: ws.state === "ready" && !isDir(ws.immutable_path) ? "missing" : ws.state as WorkspaceView["state"], ownership: { ok: true }, dirty: null, ahead: null, behind: null, merged: null,
        open_operation: found.open_operation, checked_at: new Date().toISOString(),
      };
    }
    if (found.repository === null || ws.repository_id === null) return null;
    const view = await inspectWorkspaceGit(
      this.#git,
      { workspace_id: ws.id, repository_id: ws.repository_id, task_id: ws.task_id, agent_id: found.agent_id, kind: ws.kind, state: ws.state, immutable_path: ws.immutable_path, trash_path: ws.trash_path, branch: ws.branch, base_oid: ws.base_oid },
      { primary_path: found.repository.primary_path, common_dir: found.repository.common_dir, integration_ref: found.repository.integration_ref },
      this.#options.installId,
      found.open_operation,
    );
    if (ws.state === "ready" && view.state === "missing") {
      await this.#options.storage.apply("workspace.observe_missing", { workspace_id: ws.id, failed: view.ownership.ok === false ? view.ownership.failed : [] });
    }
    return view;
  }

  /**
   * The daemon changed some records (host event, reconcile, terminate). Each durable record whose
   * view state moved since SQLite last agreed becomes one trigger, in order.
   */
  observe(records: readonly SessionRecord[]): void {
    for (const record of records) {
      if (record.durable !== true) continue;
      const id = key(record);
      if (this.#known.get(id) === record.state) continue;
      this.#known.set(id, record.state);
      const trigger = triggerFor(record.state);
      if (trigger === null) continue;
      if (trigger["kind"] === "exit" && record.exit !== null && typeof record.exit === "object") {
        const reason = (record.exit as Record<string, unknown>)["reason"];
        if (["terminated", "killed", "exited", "host_drain"].includes(String(reason))) trigger["reason"] = reason;
        // KAI-159 D4: a suspend's terminate is the restart's drain, not a user's stop: the session sleeps.
        if ((reason === "terminated" || reason === "killed") && this.#options.suspended?.(record) === true) trigger["reason"] = "host_drain";
      }
      const body = { session_id: record.session_id, runtime_epoch: record.runtime_epoch, trigger, ...(this.#options.statusObserver === undefined ? {} : { capture_status: true }), ...(record.exit !== undefined && record.exit !== null && typeof record.exit === "object" ? { exit: record.exit } : {}), ...(record.remediation === null ? {} : { remediation: record.remediation }) };
      this.#queue = this.#queue
        .then(() => this.#options.storage.apply("session.trigger", body))
        .then(
          (outcome) => {
            // Consume every process transaction's historical snapshot before queued successors.
            const result = statusCommitResult(outcome.result as { applied: boolean; state: string; row: number;
              status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean }, this.#options.statusObserver,
              () => this.#options.trace("attention.status_capture_dropped", { session_id: record.session_id, runtime_epoch: record.runtime_epoch }));
            if (!["running", "waiting_input", "waiting_approval", "blocked", "created", "starting"].includes(result.state)) {
              this.tokens.drop(record.session_id);
              this.#end(record);
            }
            this.#options.trace("launch.trigger", { session_id: record.session_id, runtime_epoch: record.runtime_epoch, trigger: trigger["kind"], applied: result.applied, row: result.row });
          },
          (error: unknown) => this.#options.trace("launch.trigger_failed", { session_id: record.session_id, trigger: trigger["kind"], code: (error as { code?: string }).code ?? "unknown" }),
        );
    }
  }

  /** Resolves when every queued trigger has been applied (tests, shutdown). */
  async settled(): Promise<void> {
    await this.#queue;
    await this.terminator.settled();
  }


  #mirror(row: SessionRow, launch: { argv: string[]; cwd: string; cols: number; rows: number } | null): void {
    this.#ownIdentity.register(identityKey(row));
    if (["running", "terminating"].includes(viewState(row))) void this.#ownIdentity.schedule(identityKey(row), "attached");
    const record = this.#record({ ...row, spawn_payload: null, cwd: launch?.cwd ?? "" } as DurableRow, launch);
    if (record.state === "failed" || record.state === "exited") {
      this.#end(record);
    }
    this.#known.set(key(record), record.state);
    this.#options.publish(record);
  }

  #record(row: DurableRow, launch: { argv: string[]; cwd: string; cols: number; rows: number } | null): SessionRecord {
    const spawn = row.spawn_payload === null ? null : (JSON.parse(row.spawn_payload) as { cols?: number; rows?: number; launch?: { argv?: string[] } });
    return {
      session_id: row.session_id,
      runtime_epoch: row.runtime_epoch,
      state: viewState(row),
      argv: launch?.argv ?? spawn?.launch?.argv ?? [],
      cwd: launch?.cwd ?? row.cwd,
      cols: launch?.cols ?? spawn?.cols ?? 80,
      rows: launch?.rows ?? spawn?.rows ?? 24,
      env_names: [],
      task_id: row.task_id,
      agent_id: row.agent_id,
      resume_argv: null,
      receipts: {},
      intent: null,
      remediation: row.remediation,
      ...(row.exit_json === null ? {} : { exit: JSON.parse(row.exit_json) as unknown }),
      ...(endCause(row) === null ? {} : { end_cause: endCause(row)! }),
      durable: true,
    };
  }
}

/**
 * KAI-156 lane E: why kairosd is ending (or ended) a generation: an idle exit (idle-exit.ts), recorded
 * as the quit is sent, or a pause (KAI-220: the user's, or a drain's). A restart suspend is neither:
 * it resumes by itself. Null for a generation kairosd did not end.
 */
export function endCause(row: { idle_exit_json?: string | null; suspend_json?: string | null }): SessionRecord["end_cause"] | null {
  if (row.suspend_json != null) {
    const suspend = JSON.parse(row.suspend_json) as { reason?: string; at?: number };
    const cause = pausedCause(suspend.reason, Number(suspend.at ?? 0));
    if (cause !== null) return cause;
  }
  if (row.idle_exit_json == null) return null;
  const payload = JSON.parse(row.idle_exit_json) as { idle_since?: number; idle_minutes?: number };
  return { reason: "idle_exit", idle_minutes: Number(payload.idle_minutes ?? 0), idle_since: new Date(Number(payload.idle_since ?? 0)).toISOString() };
}

/** KAI-220: the end cause of a suspend with this reason, or null when it is no pause. */
export function pausedCause(reason: string | undefined, at: number): SessionRecord["end_cause"] | null {
  return reason === "user_pause" || reason === "pause" ? { reason: "paused", by: reason === "user_pause" ? "user" : "kairos", paused_at: new Date(at).toISOString() } : null;
}

const identityKey = (r: { session_id: string; runtime_epoch: number; runtime_id: string }): OwnRuntimeKey => ({ session_id: r.session_id, runtime_epoch: r.runtime_epoch, runtime_id: r.runtime_id });
const key = (r: { session_id: string; runtime_epoch: number }) => `${r.session_id}\u0000${r.runtime_epoch}`;

/** The warning M2 scans for arrives in the first output; past this the launch is trusted to speak for itself. */
const HOOK_OUTPUT_CAP = 65_536;

/**
 * M2 (KAI-036 handoff): a hooks-enabled launch's health. `pending` until the sink's first
 * authenticated hook (outline 1.9) or until the first PTY output carries Codex's "ignoring
 * unrecognized configuration setting" warning for a hooks key (`unavailable`: the table Codex
 * runs is not the one Kairos built). Ends with the generation.
 */
export class HookHealthTracker {
  readonly #health = new Map<string, HookHealthState>();
  readonly #buffers = new Map<string, string>();
  readonly #trace: (event: string, fields: object) => void;

  constructor(trace: (event: string, fields: object) => void) {
    this.#trace = trace;
  }

  /** The pipeline marks a hooks-enabled launch before its spawn is sent. */
  begin(ref: { session_id: string; runtime_epoch: number }): void {
    this.#health.set(key(ref), startHookHealth());
    this.#buffers.set(key(ref), "");
  }

  /** kairosd feeds PTY output; only the first HOOK_OUTPUT_CAP bytes while pending are read. */
  observe(ref: { session_id: string; runtime_epoch: number }, payload: Uint8Array): void {
    const id = key(ref);
    const state = this.#health.get(id);
    if (state === undefined || state.health !== "pending") return;
    const buffer = ((this.#buffers.get(id) ?? "") + Buffer.from(payload).toString("utf8")).slice(0, HOOK_OUTPUT_CAP);
    this.#buffers.set(id, buffer);
    const next = onLaunchOutput(state, buffer);
    if (next.health !== state.health) {
      this.#health.set(id, next);
      this.#trace("launch.hook_health", { session_id: ref.session_id, runtime_epoch: ref.runtime_epoch, health: next.health, reason: next.reason });
    }
  }

  /** One runtime's health, for the agent.report sink (outline 1.9); null when hooks never rode the launch. */
  get(ref: { session_id: string; runtime_epoch: number }): HookHealthState | null {
    return this.#health.get(key(ref)) ?? null;
  }

  /** The generation ended; its health goes with it. */
  end(ref: { session_id: string; runtime_epoch: number }): void {
    this.#health.delete(key(ref));
    this.#buffers.delete(key(ref));
  }
}
