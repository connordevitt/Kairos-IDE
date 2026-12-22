// M21 section 5.2 (KAI-193 lane L1): the sync engine in kairosd's main thread. It owns no SQL:
// every write goes through the storage writer (sync/store.ts handlers) and every read through the
// reader. It speaks to peers only through L2's PeerHandle, so it is passive until L2 hands it a
// link, which happens only while `sync.enabled` is on.
//
// Per link: sync.hello both ways, a snapshot when a subscribed project still needs one, then
// gossip pulls until caught up. Afterwards new log entries (local or relayed) go out as sync.push,
// and a pull runs every 30 s as a backstop. Each side runs the same loop, so changes flow both ways.
import { execFile } from "node:child_process";
import { HLC_SKEW_LIMIT_MS, faultPoint, formatHlc, parseHlc, uuidv7 } from "@kairos/storage";
import type { PeerHandle, PeerLinks, RepoInstaller } from "../remote/peer/contract.js";
import type { AppliedChange, ConflictProvider, Hlc, HostKey, SyncEngine, SyncTableSpec } from "./contract.js";
import { type KeyStore, loadHostKey, rotateHostKey } from "./host-key.js";
import { ALL_PROJECT_ID, SYNC_PROTOCOL, SYNC_TABLES, captureSpecs } from "./registry.js";
import type { ApplyResult, KeyChange, SnapshotCursor, SnapshotRow, WireChange } from "./store.js";

export const SYNC_PROTOCOL_VERSION = `${SYNC_PROTOCOL.major}.${SYNC_PROTOCOL.minor}`;
const CHUNK = 500;
const CLOSED_STATUSES = new Set(["resolved", "cancelled"]);

export interface SyncStorage {
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface SyncEngineOptions {
  storage: SyncStorage;
  appVersion: string;
  links?: PeerLinks | null;
  /** Clones for `sync.project.add`, the only caller; sync, joining and starting never reach it. */
  installer?: RepoInstaller | null;
  /** KAI-343: current Tailnet/linked host IDs (null until discovery has scanned); hides removed peers. */
  activeHostIds?: () => ReadonlySet<string> | null;
  /** Test seam: how long `sync.project.add` may take before it answers E_IN_PROGRESS. */
  addAnswerMs?: number;
  keyStore?: KeyStore;
  trace?: (event: string, detail?: Record<string, unknown>) => void;
  now?: () => number;
  /** KAI-189, KAI-317: a task was resolved, cancelled or archived through a peer; clean this host's own worktrees. */
  taskClosed?: (taskId: string) => void;
  /** KAI-317: a task moved through a peer and is not closed; bring back the worktrees its closing removed, if any. */
  taskReopened?: (taskId: string) => void;
  /** KAI-340: a peer updated projects.state to 'archived' or 'deleted'. */
  projectLifecycleChanged?: (projectId: string, state: string) => void;
  /** `git config --get remote.origin.url` in a repository; null when it has none. */
  originUrlOf?: (path: string) => Promise<string | null>;
  /** How often the engine looks for new log entries to push while a peer is linked. */
  pollMs?: number;
  /** Backstop pull per linked peer. */
  pullEveryMs?: number;
  /** Log pruning cadence. */
  pruneEveryMs?: number;
}

export interface HelloBody {
  host_id: string;
  label: string;
  schema_version: number;
  protocol_version: string;
  app_version: string;
  vector: Record<string, number>;
  subscriptions: string[];
  /** Subscriptions whose snapshot is done (R1 B3); absent from an older peer means none. */
  complete?: string[];
  /** Projects with rows still parked on that host (R1 B2-2); absent means none. */
  parked?: string[];
  conflicts: Record<string, number>;
  wall_ms: number;
}

interface LocalState {
  host_id: string;
  label: string;
  schema_version: number;
  vector: Record<string, number>;
  subscriptions: string[];
  needs_snapshot: string[];
  parked_projects: string[];
  log: { entries: number; last_seq: number | null };
  pending: { reason: string; n: number }[];
  floors: Record<string, number>;
  peers: (Record<string, unknown> & { host_id: string; label: string; vector: Record<string, number> })[];
}

/** `sync.cells`: per-project numbers behind the status cells (sync/store.ts). */
interface CellCounts {
  last_change_at: Record<string, number>;
  parked: Record<string, number>;
  peer_pending: Record<string, Record<string, number>>;
  running: Record<string, Record<string, number>>;
}

interface CatalogProjectBody {
  project_id: string;
  hosts: { host_id: string; subscribed: boolean; conflicts: number | null; repositories: { origin_url: string; present: boolean }[] }[];
}

interface PeerStatusBody {
  host_id: string;
  label: string;
  online: boolean;
  app_version: string | null;
  schema_version: number | null;
  protocol_version: string | null;
  last_sync_at: number | null;
  hello_at: number | null;
  behind_by: number;
  missing_here: number;
  clock_skew_ms: number | null;
  clock_warning: boolean;
  needs_update: string | null;
  protocol_mismatch: boolean;
  schema_skew: boolean;
  last_error: string | null;
  subscriptions: string[] | null;
}

interface LinkState {
  peer: PeerHandle;
  hello: HelloBody | null;
  /** What the peer holds, as far as this host knows (its hello, then push replies). */
  vector: Record<string, number>;
  pushedAfter: number;
  running: Promise<void> | null;
  again: boolean;
  compatible: boolean;
  lastError: string | null;
  timer: NodeJS.Timeout | null;
}

/** One `sync.project.add` command: a client that asks again with its command_id joins it. */
interface AddRun {
  input: string;
  done: Promise<Record<string, unknown>>;
}
/** Below both clients' request timeouts (30 s and 35 s), so a long clone answers E_IN_PROGRESS instead of looking dead. */
const ADD_ANSWER_MS = 20_000;
/** How long a finished add answers a client that lost the first answer. */
const ADD_KEEP_MS = 10 * 60_000;

/** Normalizes a Git remote URL so one repository matches across Macs (section 4 origin_url). */
// repositories.origin_url uses L2's normalizer, so the installer and the catalog match one key.
export { normalizeOriginUrl } from "@kairos/git";
import { locateGit, normalizeOriginUrl } from "@kairos/git";

export function gitOriginUrl(gitPath = locateGit()): (path: string) => Promise<string | null> {
  return (path) =>
    new Promise((resolve) => {
      execFile(gitPath, ["-C", path, "config", "--get", "remote.origin.url"], { timeout: 5_000 }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
    });
}

const sum = (a: Record<string, number>, b: Record<string, number>): number =>
  Object.entries(a).reduce((n, [origin, seq]) => n + Math.max(0, seq - (b[origin] ?? 0)), 0);

export class SyncError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export class SyncEngineImpl implements SyncEngine {
  readonly #o: SyncEngineOptions;
  readonly #now: () => number;
  readonly #specs: (SyncTableSpec & { projectSql?: string | null; fieldSql?: Record<string, string> })[] = [...SYNC_TABLES];
  readonly #applied = new Map<string, Set<(tx: unknown, change: AppliedChange) => void>>();
  readonly #keyListeners = new Set<(taskId: string, oldKey: string, newKey: string, alias?: boolean) => void>();
  readonly #links = new Map<string, LinkState>();
  #conflicts: ConflictProvider | null = null;
  #hostId: string | null = null;
  #subscriptions: string[] = [ALL_PROJECT_ID];
  #lastHlcMs = 0;
  #lastCounter = 0;
  #head = 0;
  #poll: NodeJS.Timeout | null = null;
  #pruneTimer: NodeJS.Timeout | null = null;
  #unlink: (() => void) | null = null;
  #hostKey: Promise<HostKey> | null = null;
  #stopped = false;
  /** Every catch-up still running, including those of links already closed: stop() waits for them all. */
  readonly #catchUps = new Set<Promise<void>>();
  /** `sync.project.add` commands running or just finished, by command_id. */
  readonly #adds = new Map<string, AddRun>();
  #pushing: Promise<void> | null = null;
  #registered: Promise<void> = Promise.resolve();

  constructor(options: SyncEngineOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
  }

  #trace(event: string, detail: Record<string, unknown> = {}): void {
    this.#o.trace?.(event, detail);
  }

  /** Reads the host row, records baseline rows, starts the origin backfill, attaches to links. */
  async start(): Promise<void> {
    const state = await this.#state();
    this.#hostId = state.host_id;
    this.#subscriptions = state.subscriptions;
    this.#head = (await this.#o.storage.query<{ seq: number }>("sync.head")).seq;
    // R1 m6: now() starts past every HLC this Mac has logged, its own and its peers'.
    this.#observe((await this.#o.storage.query<{ hlc: string | null }>("sync.max_hlc")).hlc);
    await this.#o.storage.apply("sync.baseline", {});
    // Changes parked for a newer schema apply once this build's migrations ran (section 5.2).
    await this.retryPending(true);
    setImmediate(() => void this.backfillOriginUrls().catch((error: unknown) => this.#trace("sync.origin_backfill_failed", { message: String((error as Error).message) })));
    const pruneEvery = this.#o.pruneEveryMs ?? 6 * 60 * 60_000;
    this.#pruneTimer = setInterval(() => void this.prune().catch(() => {}), pruneEvery);
    this.#pruneTimer.unref();
    if (this.#o.links) this.attach(this.#o.links);
  }

  /** Attaches to L2's links (also usable later when L2 starts after the engine). */
  attach(links: PeerLinks): void {
    this.#unlink?.();
    this.#unlink = links.onPeer((peer) => void this.link(peer));
    for (const peer of links.peers()) void this.link(peer);
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#unlink?.();
    if (this.#poll) clearInterval(this.#poll);
    if (this.#pruneTimer) clearInterval(this.#pruneTimer);
    for (const link of this.#links.values()) if (link.timer) clearInterval(link.timer);
    await this.#o.installer?.close?.(); // Ends a clone that is still running.
    await Promise.allSettled([...this.#links.values()].map((l) => l.running));
    await Promise.allSettled([...this.#adds.values()].map((add) => add.done));
    // A link that closed just before stop is gone from #links, but its catch-up may still be waiting
    // on a request; kairosd's stop awaits this, so nothing logs after the daemon has stopped.
    await Promise.allSettled([...this.#catchUps]);
    this.#links.clear();
  }

  // ---------------------------------------------------------------- SyncEngine

  hostId(): string {
    if (this.#hostId === null) throw new SyncError("E_NOT_READY", "sync engine not started");
    return this.#hostId;
  }

  /**
   * An HLC newer than anything this engine has seen: this Mac's log at start and every row applied
   * since (R1 m6), so a value stamped with it wins last-writer-wins over older remote values.
   */
  now(): Hlc {
    const ms = this.#now();
    if (ms > this.#lastHlcMs) {
      this.#lastHlcMs = ms;
      this.#lastCounter = 0;
    } else this.#lastCounter += 1;
    return formatHlc(this.#lastHlcMs, this.#lastCounter, this.hostId());
  }

  /** Moves now() past a seen HLC; one more than 5 min ahead of local time is ignored (it parks as clock_ahead). */
  #observe(hlc: string | null | undefined): void {
    const seen = hlc === null || hlc === undefined ? null : parseHlc(hlc);
    if (seen === null || seen.ms > this.#now() + HLC_SKEW_LIMIT_MS) return;
    if (seen.ms > this.#lastHlcMs || (seen.ms === this.#lastHlcMs && seen.counter > this.#lastCounter)) {
      this.#lastHlcMs = seen.ms;
      this.#lastCounter = seen.counter;
    }
  }

  registerTable(spec: SyncTableSpec): void {
    const i = this.#specs.findIndex((s) => s.table === spec.table);
    if (i >= 0) this.#specs[i] = spec;
    else this.#specs.push(spec);
    if (spec.class === "shared" || spec.class === "owned") {
      const [capture] = captureSpecs([spec]);
      this.#registered = this.#registered
        .then(() => this.#o.storage.apply("sync.register", { spec: capture }))
        .then(() => this.retryPending(true))
        .then(() => undefined, (error: unknown) => this.#trace("sync.register_failed", { table: spec.table, message: String((error as Error).message) }));
    }
  }

  /** Settles once every registerTable so far reached the writer (tests, startup ordering). */
  registered(): Promise<void> {
    return this.#registered;
  }

  onApplied(table: string, cb: (tx: unknown, change: AppliedChange) => void): () => void {
    let set = this.#applied.get(table);
    if (set === undefined) this.#applied.set(table, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  onTaskKeyChanged(cb: (taskId: string, oldKey: string, newKey: string, alias?: boolean) => void): () => void {
    this.#keyListeners.add(cb);
    return () => this.#keyListeners.delete(cb);
  }

  subscribedProjects(): string[] {
    return [...this.#subscriptions];
  }

  setConflictProvider(provider: ConflictProvider): void {
    this.#conflicts = provider;
  }

  /** L2's signing key (created in the Keychain on first use). */
  hostKey(): Promise<HostKey> {
    if (this.#o.keyStore === undefined) return Promise.reject(new SyncError("E_NOT_READY", "no host key store"));
    // A failed load (Keychain error, timeout) is not cached, so the next call tries again.
    this.#hostKey ??= loadHostKey(this.hostId(), this.#o.keyStore).catch((error: unknown) => {
      this.#hostKey = null;
      throw error;
    });
    return this.#hostKey;
  }

  /** Replaces this host's key (same host_id) and returns it; later hostKey() calls answer the new key. */
  rotateHostKey(): Promise<HostKey> {
    const store = this.#o.keyStore;
    if (store === undefined) return Promise.reject(new SyncError("E_NOT_READY", "no host key store"));
    const prior: Promise<unknown> = this.#hostKey ?? Promise.resolve(null);
    // Waits for any load in flight, so a late load cannot overwrite the rotated key.
    this.#hostKey = prior.catch(() => null).then(() => rotateHostKey(this.hostId(), store));
    return this.#hostKey;
  }

  async addProject(projectId: string): Promise<void> {
    await this.#o.storage.apply("sync.subscribe", { project_id: projectId, needs_snapshot: true });
    await this.#refreshSubscriptions();
    const done = await this.#snapshotProjects([projectId]);
    if (!done.includes(projectId)) this.#trace("sync.snapshot_waiting", { project_id: projectId });
  }

  async removeProject(projectId: string): Promise<void> {
    const out = (await this.#o.storage.apply("sync.unsubscribe", { project_id: projectId })).result as { refused?: string };
    if (out.refused !== undefined) throw new SyncError("E_REFUSED", out.refused);
    await this.#refreshSubscriptions();
  }

  // ---------------------------------------------------------------- local reads

  async #state(): Promise<LocalState> {
    return this.#o.storage.query<LocalState>("sync.state");
  }

  async #refreshSubscriptions(): Promise<void> {
    this.#subscriptions = (await this.#state()).subscriptions;
  }

  #conflictCounts(projects: string[]): Record<string, number> {
    const out: Record<string, number> = {};
    if (this.#conflicts === null) return out;
    for (const p of projects) {
      try {
        const n = this.#conflicts.conflictCount(p);
        if (n > 0) out[p] = n;
      } catch {
        /* a provider failure must not stop sync */
      }
    }
    return out;
  }

  async helloBody(): Promise<HelloBody> {
    const s = await this.#state();
    this.#subscriptions = s.subscriptions;
    return {
      host_id: s.host_id,
      label: s.label,
      schema_version: s.schema_version,
      protocol_version: SYNC_PROTOCOL_VERSION,
      app_version: this.#o.appVersion,
      vector: s.vector,
      subscriptions: s.subscriptions,
      complete: s.subscriptions.filter((p) => !s.needs_snapshot.includes(p)),
      // R1 B2-2: peers do not count this Mac as keeping these for sync.project.remove. Snapshots
      // still come from here (`complete`): a project parked on every holder must not stall joiners.
      parked: s.parked_projects,
      conflicts: this.#conflictCounts(s.subscriptions),
      wall_ms: this.#now(),
    };
  }

  // ---------------------------------------------------------------- serving peers (KSP sync.*)

  /**
   * `sync.hello` from a peer: record it and answer with this host's hello. `peerHostId` is the
   * authenticated peer from L2's request context (R1 M2, M7); `body.host_id` is never trusted, and
   * a caller that is not an authenticated peer is answered without being recorded.
   */
  async serveHello(body: HelloBody, peerHostId: string | null = null): Promise<HelloBody> {
    if (peerHostId !== null) await this.#recordHello(body, peerHostId);
    return this.helloBody();
  }

  async #recordHello(body: HelloBody, hostId: string): Promise<void> {
    await this.#o.storage.apply("sync.peer_seen", {
      host_id: hostId,
      label: body.label,
      schema_version: body.schema_version,
      protocol_version: body.protocol_version,
      app_version: body.app_version,
      subscriptions: body.subscriptions,
      complete: Array.isArray(body.complete) ? body.complete.filter((p) => typeof p === "string") : [],
      parked: Array.isArray(body.parked) ? body.parked.filter((p) => typeof p === "string") : [],
      conflicts: body.conflicts,
      clock_skew_ms: Math.round(body.wall_ms - this.#now()),
      vector: body.vector,
    });
  }

  /** `sync.pull`: a page of changes the caller's vector lacks. */
  async servePull(body: { host_id?: string; vector?: Record<string, number>; after?: number; limit?: number }, peerHostId: string | null = null): Promise<unknown> {
    if (peerHostId !== null && body.vector !== undefined) {
      await this.#o.storage.apply("sync.peer_seen", { host_id: peerHostId, vector: body.vector });
    }
    return this.#o.storage.query("sync.changes", { vector: body.vector ?? {}, after: body.after ?? 0, limit: body.limit ?? CHUNK });
  }

  /** `sync.push`: changes a peer sends as they commit. Answers this host's vector afterwards. */
  async servePush(body: { host_id?: string; changes: WireChange[] }, peerHostId: string | null = null): Promise<{ applied: number; gap: boolean; vector: Record<string, number> }> {
    const result = await this.applyChanges(body.changes ?? []);
    if (result.gap && peerHostId !== null) {
      const link = this.#links.get(peerHostId);
      if (link) this.#kick(link);
    }
    return { applied: result.applied.length, gap: result.gap, vector: result.vector };
  }

  /** `sync.snapshot`: a page of current rows for the asked projects (and the catalog). */
  serveSnapshot(body: { projects?: string[]; catalog?: boolean; after?: SnapshotCursor | null }): Promise<unknown> {
    return this.#o.storage.query("sync.snapshot", { ...body, specs: captureSpecs(this.#specs) });
  }

  // ---------------------------------------------------------------- applying

  /** Applies peer changes in batches of at most 500, then runs this host's reactions. */
  async applyChanges(changes: WireChange[]): Promise<ApplyResult> {
    const total: ApplyResult = { applied: [], stored: 0, skipped: 0, parked: 0, unparked: 0, gap: false, key_changes: [], vector: {} };
    for (let i = 0; i < changes.length; i += CHUNK) {
      const result = (await this.#o.storage.apply("sync.apply", { changes: changes.slice(i, i + CHUNK) })).result as ApplyResult;
      total.applied.push(...result.applied);
      total.key_changes.push(...result.key_changes);
      total.stored += result.stored;
      total.skipped += result.skipped;
      total.parked += result.parked;
      total.unparked += result.unparked;
      total.gap ||= result.gap;
      total.vector = result.vector;
      await this.#react(result);
    }
    if (changes.length === 0) total.vector = (await this.#state()).vector;
    if (total.applied.some((a) => a.table === "tasks")) await this.#fixKeys();
    if (total.parked > 0 || total.applied.length > 0) await this.#fixUniques();
    return total;
  }

  /**
   * One pass over sync_pending. After an upgrade (start, registerTable) it goes on while passes clear
   * rows: one pass tries at most 200, and an idle Mac would keep the rest parked.
   */
  async retryPending(upgraded = false): Promise<number> {
    let total = 0;
    for (;;) {
      const result = (await this.#o.storage.apply("sync.retry", { upgraded })).result as ApplyResult;
      await this.#react(result);
      total += result.unparked;
      if (!upgraded || result.unparked === 0 || this.#stopped) return total;
    }
  }

  /** R1 B2: settles parked unique clashes (this Mac moves its own losers), then reacts. */
  async #fixUniques(): Promise<void> {
    const out = (await this.#o.storage.apply("sync.fix_uniques", {})).result as ApplyResult;
    await this.#react(out);
    // A prefix move renames tasks, which may free keys other tasks wait for provisionally.
    if (out.key_changes.length > 0 || out.applied.some((a) => a.table === "tasks" || a.table === "projects")) await this.#fixKeys();
  }

  async #fixKeys(): Promise<void> {
    const out = (await this.#o.storage.apply("sync.fix_keys", {})).result as { renamed: KeyChange[]; reaction_id: number | null };
    await this.#react({ applied: [], key_changes: out.renamed, reaction_id: out.reaction_id });
  }

  #keyChanged(changes: KeyChange[]): void {
    for (const k of changes) {
      for (const cb of this.#keyListeners) {
        try {
          cb(k.task_id, k.old_key, k.new_key, k.alias === true);
        } catch (error) {
          this.#trace("sync.key_listener_failed", { message: String((error as Error).message) });
        }
      }
    }
  }

  /**
   * Runs this host's reactions to a committed result, then clears its sync_reactions row (R1 M1).
   * A crash before the clear leaves the row, and start() runs it again: reactions are at least
   * once and must be idempotent.
   */
  async #react(result: Pick<ApplyResult, "applied" | "key_changes" | "reaction_id">): Promise<void> {
    faultPoint("S4");
    this.#runReactions(result);
    if (typeof result.reaction_id === "number") await this.#o.storage.apply("sync.reacted", { reaction_id: result.reaction_id });
  }

  /**
   * Runs the reactions a crash left between a commit and their run (R1 M1). link() calls it
   * before linking, so every lane's onApplied registered at daemon start sees them; the daemon may
   * also call it. Concurrent calls share one pass.
   */
  replayReactions(): Promise<number> {
    this.#replaying ??= this.#replayReactions()
      .then((count) => {
        if (count > 0) this.#trace("sync.reactions_replayed", { count });
        return count;
      })
      .finally(() => {
        this.#replaying = null;
      });
    return this.#replaying;
  }

  #replaying: Promise<number> | null = null;

  async #replayReactions(): Promise<number> {
    let count = 0;
    for (;;) {
      const pending = await this.#o.storage.query<{ reaction_id: number; applied: ApplyResult["applied"]; key_changes: KeyChange[] }[]>("sync.reactions");
      if (pending.length === 0) return count;
      for (const r of pending) {
        await this.#react(r);
        count += 1;
      }
    }
  }

  #runReactions(result: Pick<ApplyResult, "applied" | "key_changes">): void {
    for (const row of result.applied) this.#observe(row.hlc);
    for (const row of result.applied) {
      const change: AppliedChange = { table: row.table, rowId: row.row_id, op: row.op, fields: row.fields, hlc: row.hlc, originHostId: row.origin_host_id };
      for (const cb of this.#applied.get(row.table) ?? []) {
        try {
          cb(null, change);
        } catch (error) {
          this.#trace("sync.reaction_failed", { table: row.table, message: String((error as Error).message) });
        }
      }
      // KAI-189: a task resolved or cancelled elsewhere cleans this host's own worktrees of it.
      // R1 m4: only when this Mac holds a worktree or agent of it (a snapshot of a mature project
      // carries hundreds of closed tasks); reactions stored before the flag existed still clean.
      // KAI-317: archiving counts as closing; any other move may be a reopening, which the hook checks itself.
      if (row.table === "tasks" && (row.fields["status"] !== undefined || row.fields["archived"] !== undefined) && row.local !== false) {
        const finished = (row.status !== undefined && CLOSED_STATUSES.has(row.status)) || Boolean(row.fields["archived"]);
        try {
          (finished ? this.#o.taskClosed : this.#o.taskReopened)?.(row.row_id);
        } catch (error) {
          this.#trace("sync.cleanup_failed", { task_id: row.row_id, message: String((error as Error).message) });
        }
      }
      // KAI-340: a peer archived or permanently deleted a project ("Delete everywhere").
      if (row.table === "projects" && typeof row.fields["state"] === "string" && (row.fields["state"] === "archived" || row.fields["state"] === "deleted")) {
        try {
          this.#o.projectLifecycleChanged?.(row.row_id, row.fields["state"]);
        } catch (error) {
          this.#trace("sync.project_lifecycle_failed", { project_id: row.row_id, state: row.fields["state"], message: String((error as Error).message) });
        }
      }
    }
    this.#keyChanged(result.key_changes);
  }

  // ---------------------------------------------------------------- talking to peers

  /** A new link from L2: run hello, snapshots and pulls, then keep it fed. */
  async link(peer: PeerHandle): Promise<void> {
    if (this.#stopped) return;
    // Reactions a crash left behind run before anything new is applied (R1 M1).
    await this.replayReactions().catch((error: unknown) => this.#trace("sync.reactions_replay_failed", { message: String((error as Error).message) }));
    if (this.#stopped) return;
    const old = this.#links.get(peer.hostId);
    if (old?.timer) clearInterval(old.timer);
    const link: LinkState = { peer, hello: null, vector: {}, pushedAfter: 0, running: null, again: false, compatible: true, lastError: null, timer: null };
    this.#links.set(peer.hostId, link);
    peer.onPush("sync.changed", () => this.#kick(link));
    link.timer = setInterval(() => this.#kick(link), this.#o.pullEveryMs ?? 30_000);
    link.timer.unref();
    void peer.closed.then(() => {
      if (link.timer) clearInterval(link.timer);
      if (this.#links.get(peer.hostId) === link) this.#links.delete(peer.hostId);
      this.#trace("sync.link_closed", { host_id: peer.hostId });
    });
    this.#ensurePoll();
    this.#kick(link);
    await link.running;
  }

  /** Runs one catch-up with the link now, or once more after the current one. */
  #kick(link: LinkState): void {
    if (link.running !== null) {
      link.again = true;
      return;
    }
    link.running = (async () => {
      do {
        link.again = false;
        try {
          await this.#catchUp(link);
          link.lastError = null;
        } catch (error) {
          link.lastError = String((error as Error).message ?? error);
          this.#trace("sync.catch_up_failed", { host_id: link.peer.hostId, message: link.lastError });
        }
      } while (link.again && !this.#stopped && this.#links.get(link.peer.hostId) === link);
      link.running = null;
    })();
    const running = link.running;
    this.#catchUps.add(running);
    void running.finally(() => this.#catchUps.delete(running));
  }

  /** Every link catches up now (tests and the CLI's `kairos sync now`). */
  async syncNow(): Promise<void> {
    for (const link of this.#links.values()) this.#kick(link);
    await Promise.allSettled([...this.#links.values()].map((l) => l.running));
  }

  async #catchUp(link: LinkState): Promise<void> {
    const peer = link.peer;
    const mine = await this.helloBody();
    const theirs = await peer.request<HelloBody>("sync.hello", mine);
    link.hello = theirs;
    link.vector = { ...theirs.vector };
    await this.#recordHello(theirs, link.peer.hostId);
    const major = Number(String(theirs.protocol_version).split(".")[0]);
    link.compatible = major === SYNC_PROTOCOL.major;
    if (!link.compatible) {
      this.#trace("sync.protocol_mismatch", { host_id: peer.hostId, theirs: theirs.protocol_version, mine: SYNC_PROTOCOL_VERSION });
      return;
    }
    // Snapshots for subscribed projects that still need one and that this peer keeps.
    const state = await this.#state();
    // Only from a peer that holds the project completely (its hello's `complete`), never from one
    // that subscribed but still waits for its own snapshot.
    const complete = theirs.complete ?? [];
    const wanted = state.needs_snapshot.filter((p) => p === ALL_PROJECT_ID || complete.includes(p));
    // R1 N7: rows from before 0024 have no log entries, so the first catch-up with each peer takes
    // its catalog by snapshot (snapshot_done marks it); addProject then brings a project's rows.
    const first = !(await this.#o.storage.query<{ done: boolean }>("sync.peer_snapshot_done", { host_id: peer.hostId })).done;
    if (wanted.length > 0 || first) await this.#snapshotFrom(link, wanted, true);
    // Gossip pull until caught up.
    let vector = (await this.#state()).vector;
    let after = 0;
    for (let pages = 0; pages < 10_000; pages += 1) {
      const page = await peer.request<{ changes: WireChange[]; next_after: number; more: boolean; resnapshot: boolean }>("sync.pull", {
        host_id: this.hostId(),
        vector,
        after,
        limit: CHUNK,
      });
      if (page.resnapshot) {
        this.#trace("sync.resnapshot", { host_id: peer.hostId });
        await this.#resnapshot(link);
        vector = (await this.#state()).vector;
        after = 0;
        continue;
      }
      if (page.changes.length > 0) {
        const result = await this.applyChanges(page.changes);
        vector = result.vector;
        if (result.gap) {
          after = 0;
          continue;
        }
      }
      after = page.next_after;
      if (!page.more) break;
    }
    // R1 N7, gossip case: a row that reached the peer by snapshot (rows from before 0024) has no log
    // entry, so its later edits arrive here without a base row and park on NOT NULL. Take the base by
    // snapshot from this peer (catalog and the projects involved that it keeps), then retry.
    const missing = await this.#o.storage.query<{ catalog: boolean; projects: string[] }>("sync.missing_bases");
    const mySubs = (await this.#state()).subscriptions;
    const projects = missing.projects.filter((p) => complete.includes(p) && mySubs.includes(p));
    if (missing.catalog || projects.length > 0) {
      this.#trace("sync.base_snapshot", { host_id: peer.hostId, catalog: missing.catalog, projects: projects.length });
      await this.#snapshotFrom(link, projects, missing.catalog);
      await this.retryPending();
    }
    // Parks that may clear with time alone (clock_ahead) retry on every catch-up, not only when a batch arrives.
    await this.retryPending();
    await this.#fixUniques();
    await this.#o.storage.apply("sync.peer_seen", { host_id: peer.hostId, synced: true });
    // Push what the peer lacks right away (its own catch-up pulls it too; this is the fast path).
    await this.#pushTo(link);
  }

  async #snapshotFrom(link: LinkState, projects: string[], catalog: boolean): Promise<{ vector: Record<string, number>; missing: string[] }> {
    let after: SnapshotCursor | null = null;
    let vector: Record<string, number> | null = null;
    let missing: string[] = [];
    for (let pages = 0; pages < 100_000; pages += 1) {
      const page: { rows: SnapshotRow[]; vector: Record<string, number>; next: SnapshotCursor | null; missing_projects: string[] } = await link.peer.request("sync.snapshot", {
        projects,
        catalog,
        after,
      });
      vector ??= page.vector;
      missing = page.missing_projects;
      for (let i = 0; i < page.rows.length; i += CHUNK) {
        const result = (await this.#o.storage.apply("sync.merge_snapshot", { rows: page.rows.slice(i, i + CHUNK) })).result as ApplyResult;
        await this.#react(result);
      }
      after = page.next;
      if (after === null) break;
    }
    const got = projects.filter((p) => !missing.includes(p));
    for (const projectId of got) {
      const replayed = (await this.#o.storage.apply("sync.replay", { project_id: projectId })).result as ApplyResult;
      await this.#react(replayed);
      await this.#o.storage.apply("sync.subscribe", { project_id: projectId, needs_snapshot: false });
    }
    await this.#fixKeys();
    await this.#fixUniques();
    await this.#o.storage.apply("sync.peer_seen", { host_id: link.peer.hostId, snapshot_done: true });
    return { vector: vector ?? {}, missing };
  }

  /** Fallen behind the peer's pruned log: take catalog and every subscribed project afresh. */
  async #resnapshot(link: LinkState): Promise<void> {
    const state = await this.#state();
    const { vector } = await this.#snapshotFrom(link, state.subscriptions, true);
    await this.#o.storage.apply("sync.vector_floor", { vector });
    for (const p of state.subscriptions) {
      if (p !== ALL_PROJECT_ID && !(link.hello?.subscriptions ?? []).includes(p)) {
        await this.#o.storage.apply("sync.subscribe", { project_id: p, needs_snapshot: true, rows_missing: true });
      }
    }
  }

  /** Snapshot of `projects` from the first linked peer that keeps each. Returns those done. */
  async #snapshotProjects(projects: string[]): Promise<string[]> {
    const done: string[] = [];
    for (const link of this.#links.values()) {
      if (!link.compatible) continue;
      const theirs = link.hello?.complete ?? [];
      const todo = projects.filter((p) => !done.includes(p) && (p === ALL_PROJECT_ID || theirs.includes(p)));
      if (todo.length === 0) continue;
      try {
        const { missing } = await this.#snapshotFrom(link, todo, true);
        done.push(...todo.filter((p) => !missing.includes(p)));
      } catch (error) {
        this.#trace("sync.snapshot_failed", { host_id: link.peer.hostId, message: String((error as Error).message) });
      }
    }
    return done;
  }

  #ensurePoll(): void {
    if (this.#poll !== null) return;
    this.#poll = setInterval(() => void this.#tick(), this.#o.pollMs ?? 500);
    this.#poll.unref();
  }

  async #tick(): Promise<void> {
    if (this.#links.size === 0 || this.#pushing !== null) return;
    const head = (await this.#o.storage.query<{ seq: number }>("sync.head")).seq;
    if (head === this.#head) return;
    this.#head = head;
    this.#pushing = (async () => {
      try {
        // R1 m3: a local commit rarely leaves key work; ask the reader before taking the writer.
        if ((await this.#o.storage.query<{ work: boolean }>("sync.key_work")).work) await this.#fixKeys();
        await Promise.allSettled([...this.#links.values()].map((l) => this.#pushTo(l)));
      } finally {
        this.#pushing = null;
      }
    })();
    await this.#pushing;
  }

  /** Sends a linked peer every stored change it lacks (local and relayed). */
  async #pushTo(link: LinkState): Promise<void> {
    if (!link.compatible || link.hello === null) return;
    for (let pages = 0; pages < 1_000; pages += 1) {
      const page = await this.#o.storage.query<{ changes: WireChange[]; next_after: number; more: boolean; resnapshot: boolean }>("sync.changes", {
        vector: link.vector,
        after: link.pushedAfter,
        limit: CHUNK,
      });
      if (page.resnapshot || page.changes.length === 0) {
        link.pushedAfter = Math.max(link.pushedAfter, page.next_after);
        return;
      }
      const reply = await link.peer.request<{ applied: number; gap: boolean; vector: Record<string, number> }>("sync.push", { command_id: uuidv7(this.#now()), host_id: this.hostId(), changes: page.changes });
      link.vector = { ...reply.vector };
      // What the peer has applied decides pruning (every member applied) and behind-by.
      await this.#o.storage.apply("sync.peer_seen", { host_id: link.peer.hostId, vector: reply.vector });
      if (reply.gap) {
        link.pushedAfter = 0;
        return;
      }
      link.pushedAfter = page.next_after;
      if (!page.more) return;
    }
  }

  // ---------------------------------------------------------------- upkeep

  async prune(): Promise<{ pruned: number }> {
    const out = (await this.#o.storage.apply("sync.prune", { now: this.#now() })).result as { pruned: number };
    if (out.pruned > 0) this.#trace("sync.pruned", { entries: out.pruned });
    return out;
  }

  /** Fills repositories.origin_url from Git for rows that lack it (runs after startup, never blocks it). */
  async backfillOriginUrls(): Promise<number> {
    const originUrlOf = this.#o.originUrlOf;
    if (originUrlOf === undefined) return 0;
    const { rows } = await this.#o.storage.query<{ rows: { id: string; primary_path: string }[] }>("sync.repositories_without_origin");
    const found: { id: string; origin_url: string }[] = [];
    for (const r of rows) {
      const raw = await originUrlOf(r.primary_path).catch(() => null);
      const url = raw === null ? null : normalizeOriginUrl(raw);
      if (url !== null) found.push({ id: r.id, origin_url: url });
    }
    if (found.length === 0) return 0;
    const out = (await this.#o.storage.apply("sync.origin_urls", { rows: found })).result as { updated: number };
    return out.updated;
  }

  // ---------------------------------------------------------------- sync.status and sync.catalog

  async status(): Promise<Record<string, unknown>> {
    const s = await this.#state();
    const online = new Set(this.#links.keys());
    const allowed = this.#o.activeHostIds?.() ?? null;
    const isCurrent = (hostId: string) => hostId === s.host_id || allowed === null || allowed.has(hostId) || online.has(hostId);
    const conflicts = this.#conflictCounts(s.subscriptions);
    const peers = this.#peerStatus(s, online).filter((p) => isCurrent(p.host_id));
    const counts = await this.#o.storage.query<CellCounts>("sync.cells");
    const catalog = (await this.catalog()) as unknown as { projects: CatalogProjectBody[] };
    const iso = (ms: unknown) => (typeof ms === "number" ? new Date(ms).toISOString() : null);
    const labels = new Map<string, string>([[s.host_id, s.label], ...peers.map((p) => [p.host_id, p.label] as [string, string])]);
    const parkedTotal = s.pending.reduce((n, p) => n + p.n, 0);
    const arriving = peers.filter((p) => p.online).reduce((n, p) => n + p.missing_here, 0);
    return {
      // L4's matrix (M21 section 10): this host and every current peer as headers, then one cell per
      // project and host. kairosd's cell wins over what the screen would derive from the catalog.
      host_id: s.host_id,
      pending_changes: parkedTotal + arriving,
      hosts: [
        {
          host_id: s.host_id, self: true, label: s.label, model: null, online: true, last_seen_at: null,
          kairos_version: this.#o.appVersion, schema_version: s.schema_version, sync_protocol: SYNC_PROTOCOL.major,
          github_login: null, last_sync_at: iso(Math.max(0, ...peers.map((p) => (typeof p.last_sync_at === "number" ? p.last_sync_at : 0))) || null),
          behind_by: arriving, clock_skew_ms: 0,
        },
        ...peers.map((p) => ({
          host_id: p.host_id, self: false, label: p.label, model: null, online: p.online, last_seen_at: iso(p.hello_at),
          kairos_version: p.app_version, schema_version: p.schema_version,
          sync_protocol: typeof p.protocol_version === "string" ? Number(p.protocol_version.split(".")[0]) : null,
          github_login: null, last_sync_at: iso(p.last_sync_at), behind_by: p.behind_by, clock_skew_ms: p.clock_skew_ms,
        })),
      ],
      projects: catalog.projects.map((project) => ({
        project_id: project.project_id,
        cells: project.hosts.filter((h) => isCurrent(h.host_id)).map((h) => {
          const self = h.host_id === s.host_id;
          const peer = peers.find((p) => p.host_id === h.host_id);
          const pending = self
            ? (counts.parked[project.project_id] ?? 0) + (s.needs_snapshot.includes(project.project_id) ? 1 : 0)
            : (counts.peer_pending[h.host_id]?.[project.project_id] ?? 0);
          // KAI-343: only a sync protocol major mismatch pauses sync and overrides every project cell;
          // schema-only skew keeps syncing and stays in the device column header.
          const update = peer?.protocol_mismatch === true ? peer.needs_update : null;
          const state =
            !self && peer !== undefined && !peer.online ? "offline"
            : update !== null ? "needs_update"
            : !h.subscribed ? "not_here"
            : (h.conflicts ?? 0) > 0 ? "conflict"
            : pending > 0 ? "syncing"
            : h.repositories.some((r) => !r.present) ? "data_only"
            : "up_to_date";
          return {
            host_id: h.host_id,
            state,
            synced_at: self ? iso(counts.last_change_at[project.project_id]) : iso(peer?.last_sync_at),
            pending_changes: pending,
            pending_bytes: 0,
            conflicts: h.conflicts ?? 0,
            update_host: update === null ? null : (labels.get(update) ?? update),
            last_seen_at: self ? null : iso(peer?.hello_at),
            behind_by: self ? null : (peer?.behind_by ?? null),
          };
        }),
      })),
      host: {
        host_id: s.host_id,
        label: s.label,
        schema_version: s.schema_version,
        protocol_version: SYNC_PROTOCOL_VERSION,
        app_version: this.#o.appVersion,
        log_entries: s.log.entries,
        pending: s.pending,
        subscriptions: s.subscriptions,
        needs_snapshot: s.needs_snapshot,
        conflicts,
      },
      peers,
    };
  }

  #peerStatus(s: LocalState, online: Set<string>): PeerStatusBody[] {
    return s.peers.map((p) => {
        const link = this.#links.get(p.host_id);
        const theirVector = link?.hello?.vector ?? p.vector;
        const theirMajor = typeof p["protocol_version"] === "string" ? Number(String(p["protocol_version"]).split(".")[0]) : null;
        const theirSchema = typeof p["schema_version"] === "number" ? (p["schema_version"] as number) : null;
        const protocolMismatch = theirMajor !== null && theirMajor !== SYNC_PROTOCOL.major;
        const schemaSkew = theirSchema !== null && theirSchema !== s.schema_version;
        const needsUpdate =
          protocolMismatch
            ? theirMajor! < SYNC_PROTOCOL.major ? p.host_id : s.host_id
            : schemaSkew
              ? theirSchema! < s.schema_version ? p.host_id : s.host_id
              : null;
        return {
          host_id: p.host_id,
          label: p.label,
          online: online.has(p.host_id),
          app_version: (p["app_version"] as string | null | undefined) ?? null,
          schema_version: theirSchema,
          protocol_version: (p["protocol_version"] as string | null | undefined) ?? null,
          last_sync_at: (p["last_sync_at"] as number | null | undefined) ?? null,
          hello_at: (p["hello_at"] as number | null | undefined) ?? null,
          // Changes this host holds that the peer has not applied yet, and the reverse.
          behind_by: sum(s.vector, p.vector),
          missing_here: sum(theirVector, s.vector),
          clock_skew_ms: (p["clock_skew_ms"] as number | null | undefined) ?? null,
          clock_warning: typeof p["clock_skew_ms"] === "number" && Math.abs(p["clock_skew_ms"] as number) > 5 * 60_000,
          needs_update: needsUpdate,
          protocol_mismatch: protocolMismatch,
          schema_skew: schemaSkew,
          last_error: link?.lastError ?? null,
          subscriptions: (p["subscriptions"] as string[] | null | undefined) ?? null,
        };
      });
  }

  async catalog(): Promise<Record<string, unknown>> {
    const out = await this.#o.storage.query<{ host_id: string; projects: CatalogProjectBody[] }>("sync.catalog");
    const online = new Set(this.#links.keys());
    const allowed = this.#o.activeHostIds?.() ?? null;
    const isCurrent = (hostId: string) => hostId === out.host_id || allowed === null || allowed.has(hostId) || online.has(hostId);
    const counts = await this.#o.storage.query<CellCounts>("sync.cells");
    for (const p of out.projects) {
      p.hosts = p.hosts.filter((h) => isCurrent(h.host_id));
      for (const h of p.hosts) {
        (h as Record<string, unknown>)["running_agents"] = counts.running[h.host_id]?.[p.project_id] ?? 0;
        if (h.host_id === out.host_id) h.conflicts = this.#conflictCounts([p.project_id])[p.project_id] ?? 0;
        (h as Record<string, unknown>)["online"] = h.host_id === out.host_id || online.has(h.host_id);
      }
    }
    return out;
  }

  /**
   * `sync.project.add`. With `preview: true` it only answers the folders L2's installer proposes
   * (nothing changes). Otherwise it clones the chosen repositories (L2), then keeps the project's
   * data here and takes its snapshot from a peer that keeps it.
   */
  async projectAdd(body: { command_id?: string; project_id: string; preview?: boolean; choices?: { origin_url: string; path: string }[] }): Promise<Record<string, unknown>> {
    if (typeof body.project_id !== "string" || body.project_id === "") throw new SyncError("E_INVALID_ARGUMENT", "project_id is required");
    if (body.preview === true) {
      if (!this.#o.installer) throw new SyncError("E_NOT_READY", "repository install is not available yet");
      return { project_id: body.project_id, repositories: await this.#o.installer.propose(body.project_id) };
    }
    if (body.command_id === undefined) return this.#projectAdd(body);
    // A clone can outlast a client's request timeout, and the client then asks again with the same
    // command_id: it joins the run instead of cloning a second time.
    const id = body.command_id;
    const input = JSON.stringify([body.project_id, (body.choices ?? []).map((c) => [c.origin_url, c.path])]);
    let add = this.#adds.get(id);
    if (add !== undefined && add.input !== input) throw new SyncError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request");
    if (add === undefined) {
      const done = this.#projectAdd(body);
      add = { input, done };
      this.#adds.set(id, add);
      const forget = () => void setTimeout(() => this.#adds.delete(id), ADD_KEEP_MS).unref();
      done.then(forget, forget);
    }
    let late: NodeJS.Timeout | undefined;
    const waited = new Promise<null>((resolve) => { late = setTimeout(() => resolve(null), this.#o.addAnswerMs ?? ADD_ANSWER_MS); });
    try {
      const answer = await Promise.race([add.done, waited]);
      if (answer === null) throw new SyncError("E_IN_PROGRESS", "the project is still being added; ask again with the same command_id");
      return answer;
    } finally {
      clearTimeout(late);
    }
  }

  async #projectAdd(body: { project_id: string; choices?: { origin_url: string; path: string }[] }): Promise<Record<string, unknown>> {
    if (body.choices !== undefined && body.choices.length > 0) {
      if (!this.#o.installer) throw new SyncError("E_NOT_READY", "repository install is not available yet");
      await this.#o.installer.install(body.project_id, body.choices);
    }
    await this.addProject(body.project_id);
    const state = await this.#state();
    const waiting = state.needs_snapshot.includes(body.project_id);
    return { project_id: body.project_id, subscribed: true, finished: true, snapshot: waiting ? "waiting_for_peer" : "done" };
  }

  async projectRemove(body: { project_id: string }): Promise<Record<string, unknown>> {
    if (typeof body.project_id !== "string" || body.project_id === "") throw new SyncError("E_INVALID_ARGUMENT", "project_id is required");
    await this.removeProject(body.project_id);
    return { project_id: body.project_id, subscribed: false };
  }
}
