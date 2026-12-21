// M21 section 7 (KAI-193 L3): file sync. kairosd keeps a manifest (`sync_files`, a shared table the
// sync engine replicates) of every file in projects/<id>/, tasks/<KEY>/ and user/, and makes each
// host's disk follow it.
//
// - Local edits: an FSEvents watcher (Node's recursive fs.watch) collects changed paths, coalesces a
//   burst for HINT_DELAY_MS, and reconciles just those files; a full scan every 5 minutes is the
//   backstop. A scan hashes only files whose size or mtime changed since the last reconcile.
// - Remote edits: the engine applies a peer's sync_files change and calls onApplied; the file is
//   queued and reconciled the same way, from state, never from the change itself (merge.ts decide).
// - Content: files up to 1 MB are fetched at once; larger ones when opened (`fetch`), or at once when
//   `sync.keep_all_evidence` is on. Writes go temp file, fsync, rename; then the manifest.
// - Merges never drop a version: append merge for appended text, otherwise a conflict copy and an
//   attention item (merge.ts mergeVersions; store.ts sync_files.conflict).
// - Starter files (KAI-193 L7): a file that is still exactly what Kairos created (an empty data.md, the
//   blank plan) says nothing, so it loses to any other version whatever its HLC, with no conflict
//   copy (starters.ts). Files of a project this host does not keep are never read, recorded or written.
// - One name, two spellings: `Plan.md` and `plan.md` are one manifest row, as they are one file on a
//   Mac. A disk that tells case apart (Linux) can hold both, or hold the other one (#onDisk): the
//   manifest's spelling stays at the path, and a second file becomes a conflict copy (#setAside).
// - Task key renames (section 5.3) move tasks/<OLD> to tasks/<NEW>. Manifest rows name the task ID,
//   so no row changes and every file keeps its history.
//
// Everything is gated on `enabled()` (the `sync.enabled` setting, default off): while it is off the
// service does no I/O at all. Work runs one file at a time and yields between files, so it never
// holds the storage writer for long and stays out of the way of interactive work.
import { createHash, randomUUID } from "node:crypto";
import { watch, type Dirent, type FSWatcher } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { moveRekeyedFolders } from "../../project-setup/rekey-folders.js";
import { hostname } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { APP_PROJECT_ID } from "@kairos/domain";
import { BlobStore } from "@kairos/library";
import type { PeerHandle, PeerLinks } from "../../remote/peer/contract.js";
import type { AppliedChange, SyncEngine, SyncTableSpec } from "../contract.js";
import { BlobSource, BlobUnavailable, ORPHAN_TEMP_MS, fetchBlob, fetchToFile, hashFile, isSyncTemp, writeAtomic, type BlobChunk } from "./blobs.js";
import { decide, mergeVersions, type Decision } from "./merge.js";
import {
  BASE_KEEP_MAX_BYTES,
  EAGER_MAX_BYTES,
  SCAN_INTERVAL_MS,
  classify,
  conflictCopyPath,
  fileId,
  foldPath,
  isSafeRelative,
  isSkippedName,
  isTextPath,
  scopeFolder,
  TASK_KEY,
  UUID,
  type FileScope,
} from "./paths.js";
import { isStarterPath, isUntouchedStarter } from "./starters.js";
import type { ConflictEntry, ConflictView, FileRow, OwnerRows, RecordEntry, StatusRow, SyncedEntry } from "./store.js";
import { THIS_HOST } from "@kairos/domain/host";

/** Watcher hints wait this long for the burst to end, and never longer than HINT_MAX_WAIT_MS in total. */
export const HINT_DELAY_MS = 750;
export const HINT_MAX_WAIT_MS = 3_000;
/** How often the `sync.enabled` setting is read again while the watcher is off (or on). */
export const ENABLE_CHECK_MS = 30_000;
/** How long opening a not-yet-fetched file waits for it before reading what is on disk. */
export const OPEN_FETCH_WAIT_MS = 30_000;
/** More distinct hinted paths than this in one window: do a full scan instead. */
export const HINT_OVERFLOW = 2_000;
/** Yield to the event loop after this many files. */
const YIELD_EVERY = 16;
/** A scan records local versions this many to a transaction: few fsyncs, and no long writer hold. */
const RECORD_BATCH = 100;
const SCOPE_ROOTS = ["user", "projects", "tasks"] as const;

/** The engine table specs this lane registers (M21 section 4, "Shared files"). */
/**
 * `projectSql` (L1's refinement): the capture triggers run on the writer connection, where JS
 * `projectOf` cannot, so each shared table also names its project as SQL over row alias R.
 */
export const SYNC_FILES_TABLES: (SyncTableSpec & { projectSql?: string })[] = [
  {
    table: "sync_files",
    class: "shared",
    primaryKey: ["id"],
    fields: ["scope", "owner_id", "project_id", "path", "sha256", "size", "hlc", "origin_host_id", "deleted", "base_sha256"],
    projectSql: "R.project_id",
    projectOf: (row) => (typeof row["project_id"] === "string" ? row["project_id"] : APP_PROJECT_ID),
  },
  {
    table: "sync_file_conflicts",
    class: "shared",
    primaryKey: ["id"],
    fields: ["file_id", "project_id", "scope", "owner_id", "path", "copy_path", "kept_sha256", "kept_hlc", "kept_origin", "copy_sha256", "copy_hlc", "copy_origin", "created_at", "created_by", "resolved_at"],
    projectSql: "R.project_id",
    projectOf: (row) => (typeof row["project_id"] === "string" ? row["project_id"] : APP_PROJECT_ID),
  },
  { table: "sync_files_local", class: "local", primaryKey: ["id"] },
];

export interface SyncFilesStorage {
  apply(name: string, args?: unknown): Promise<{ result: unknown }>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export type SyncFilesEngine = Pick<SyncEngine, "hostId" | "now" | "onApplied" | "onTaskKeyChanged"> & Partial<Pick<SyncEngine, "registerTable" | "setConflictProvider">> & {
  /** L1's SyncEngineImpl: settles once every registerTable so far reached the writer. */
  registered?: () => Promise<void>;
};

export interface SyncFilesOptions {
  support: string;
  storage: SyncFilesStorage;
  engine: SyncFilesEngine;
  /** L2's live peer links; null until the transport exists (then nothing is fetched). */
  links: PeerLinks | null;
  /** `sync.enabled` (L2's peer_settings, PeerService.syncSettings). Read again before every pass. */
  enabled: () => boolean;
  /** `sync.keep_all_evidence` (L2's peer_settings): fetch files over 1 MB at once too. */
  keepAllEvidence: () => boolean;
  /**
   * PeerService.onSettings: called when either setting changes, so sync starts (or stops) at once.
   * Without it the service re-reads `enabled` every ENABLE_CHECK_MS.
   */
  onSettings?: (cb: () => void) => () => void;
  /** Rebuilt indexes (M21 section 4): called with the <support>-relative path of each file sync wrote. */
  reindex?: (relative: string) => void;
  /** This host's label for its own conflict copies (default: L2's peer_hosts label, else the host name). */
  hostLabel?: () => string;
  trace?: (event: string, detail: Record<string, unknown>) => void;
  now?: () => number;
  /** Tests: no watcher and no scan timer; the test calls scan() and idle(). */
  manual?: boolean;
}

export interface ScanReport {
  files: number;
  hashed: number;
  bytesHashed: number;
  recorded: number;
  reconciled: number;
  durationMs: number;
}

export interface FetchOutcome {
  file_id: string;
  state: "in_step" | "fetched" | "failed" | "unknown";
  detail: string | null;
}

interface Owners {
  /** Every project in the catalog, with whether this host keeps it. */
  projects: Map<string, boolean>;
  /** The host that made each project and task, by ID. */
  origins: Map<string, string>;
  taskById: Map<string, { key: string; project_id: string }>;
  taskByKey: Map<string, string>;
}

interface Located {
  id: string;
  scope: FileScope;
  ownerId: string | null;
  projectId: string;
  path: string;
  /** <support>-relative path on this host. */
  relative: string;
  absolute: string;
}

interface DiskState {
  sha256: string;
  size: number;
  mtimeMs: number;
}

/** Folder listings read during one pass: <support>-relative folder, then folded name, then its entries. */
type Listings = Map<string, Map<string, Dirent[]>>;

const errText = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 300);

export class SyncFilesService {
  readonly #o: SyncFilesOptions;
  readonly #store: BlobStore;
  readonly #source: BlobSource;
  readonly #now: () => number;
  readonly #unsubscribe: (() => void)[] = [];
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  #enableTimer: NodeJS.Timeout | null = null;
  /** Whether the last tick found sync on. */
  #active = false;
  #hintTimer: NodeJS.Timeout | null = null;
  #firstHintAt: number | null = null;
  readonly #hints = new Set<string>();
  readonly #queue = new Set<string>();
  #fullScanWanted = false;
  #chain: Promise<unknown> = Promise.resolve();
  #owners: Owners | null = null;
  #labels = new Map<string, string>();
  /** Whether this disk keeps `Plan.md` and `plan.md` apart; null until there is a folder to ask. */
  #caseMatters: boolean | null = null;
  #closed = false;
  /** Local versions a scan found, written RECORD_BATCH at a time. */
  #batch: RecordEntry[] | null = null;
  readonly reports: ScanReport[] = [];

  constructor(options: SyncFilesOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#store = new BlobStore(join(options.support, "artifacts"));
    this.#source = new BlobSource({ store: this.#store, diskCandidates: (sha) => this.#diskCandidates(sha) });
  }

  /** Registers the tables, the conflict provider, and the engine hooks; starts the watcher and the scan timer. */
  start(): void {
    const e = this.#o.engine;
    for (const spec of SYNC_FILES_TABLES) e.registerTable?.(spec);
    e.setConflictProvider?.({ conflictCount: (projectId) => this.#conflictCounts.get(projectId) ?? 0 });
    this.#unsubscribe.push(
      e.onApplied("sync_files", (_tx, change: AppliedChange) => this.#remoteChanged(change.rowId)),
      // Conflict rows from peers change the count L1's sync.status reads.
      e.onApplied("sync_file_conflicts", () => {
        this.#background(this.refreshConflictCounts());
      }),
      // A task row arriving can unblock files of a task folder this host did not know yet.
      e.onApplied("tasks", () => {
        this.#owners = null;
      }),
      e.onTaskKeyChanged((taskId, oldKey, newKey, alias) => {
        this.#owners = null;
        this.#serial(() => this.moveTaskFolder(taskId, oldKey, newKey, { link: alias === true }));
      }),
    );
    // Both reach storage asynchronously; close() waits for them, so nothing outlives the daemon's
    // storage (a late failure would be traced into a log that is already gone).
    if (e.registered !== undefined) this.#background(e.registered());
    this.#background(this.refreshConflictCounts());
    if (this.#o.manual) return;
    this.#timer = setInterval(() => this.#tick(), SCAN_INTERVAL_MS);
    this.#timer.unref();
    // Turning sync on starts the watcher and a first scan at once (or within ENABLE_CHECK_MS without
    // a settings feed); keep_all_evidence turning on fetches the large files that were waiting.
    if (this.#o.onSettings !== undefined) {
      this.#unsubscribe.push(this.#o.onSettings(() => {
        if (this.#active !== this.#o.enabled() || this.#o.keepAllEvidence()) this.#tick();
      }));
    } else {
      this.#enableTimer = setInterval(() => {
        if (this.#active !== this.#o.enabled()) this.#tick();
      }, ENABLE_CHECK_MS);
      this.#enableTimer.unref();
    }
    this.#tick();
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const off of this.#unsubscribe.splice(0)) off();
    if (this.#timer !== null) clearInterval(this.#timer);
    if (this.#enableTimer !== null) clearInterval(this.#enableTimer);
    if (this.#hintTimer !== null) clearTimeout(this.#hintTimer);
    this.#stopWatch();
    await this.#chain.catch(() => {});
    await Promise.allSettled([...this.#inFlight]);
  }

  readonly #inFlight = new Set<Promise<unknown>>();

  /** Work started outside the serial chain that close() still waits for. */
  #background(work: Promise<unknown>): void {
    const tracked = work.catch(() => {}).finally(() => this.#inFlight.delete(tracked));
    this.#inFlight.add(tracked);
  }

  /** Resolves once every queued scan, reconcile, and fetch has finished. */
  async idle(): Promise<void> {
    for (;;) {
      const chain = this.#chain;
      await chain.catch(() => {});
      if (chain === this.#chain && this.#queue.size === 0 && this.#hints.size === 0) return;
      if (this.#queue.size > 0) this.#drainQueue();
      // Hints wait on a timer: let it fire instead of spinning on microtasks.
      else if (chain === this.#chain) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  #trace(event: string, detail: Record<string, unknown>): void {
    try {
      this.#o.trace?.(event, detail);
    } catch {
      /* tracing never breaks sync */
    }
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(() => (this.#closed ? (undefined as T) : work()));
    this.#chain = next.catch((error: unknown) => this.#trace("sync.files.error", { message: errText(error) }));
    return next;
  }

  #tick(): void {
    if (this.#closed) return;
    this.#active = this.#o.enabled();
    if (!this.#active) {
      this.#stopWatch();
      return;
    }
    this.#startWatch();
    void this.scan().catch(() => {});
  }

  // ---- watcher -------------------------------------------------------------------------------

  #startWatch(): void {
    if (this.#watcher !== null || this.#o.manual) return;
    try {
      this.#watcher = watch(this.#o.support, { recursive: true, persistent: false }, (_event, name) => {
        const relative = name === null ? "" : String(name).replaceAll("\\", "/");
        if (SCOPE_ROOTS.some((root) => relative === root || relative.startsWith(`${root}/`))) this.hint(relative);
      });
      this.#watcher.on("error", () => {
        this.#stopWatch();
        this.#fullScanWanted = true;
        this.#flushHints();
      });
    } catch (error) {
      this.#trace("sync.files.watch_failed", { message: errText(error) });
      this.#watcher = null;
    }
  }

  #stopWatch(): void {
    this.#watcher?.close();
    this.#watcher = null;
  }

  /** One watcher event (a <support>-relative path). Bursts coalesce into one pass over the distinct paths. */
  hint(relative: string): void {
    if (this.#closed) return;
    this.#hints.add(relative);
    if (this.#hints.size > HINT_OVERFLOW) this.#fullScanWanted = true;
    const now = this.#now();
    this.#firstHintAt ??= now;
    if (this.#hintTimer !== null) clearTimeout(this.#hintTimer);
    const wait = Math.max(0, Math.min(HINT_DELAY_MS, this.#firstHintAt + HINT_MAX_WAIT_MS - now));
    this.#hintTimer = setTimeout(() => this.#flushHints(), wait);
    this.#hintTimer.unref();
  }

  #flushHints(): void {
    this.#hintTimer = null;
    this.#firstHintAt = null;
    const paths = [...this.#hints];
    this.#hints.clear();
    if (!this.#o.enabled()) return;
    if (this.#fullScanWanted) {
      this.#fullScanWanted = false;
      void this.scan().catch(() => {});
      return;
    }
    void this.#serial(() => this.#reconcilePaths(paths));
  }

  // ---- owners and locations ------------------------------------------------------------------

  async #loadOwners(): Promise<Owners> {
    if (this.#owners !== null) return this.#owners;
    const raw = await this.#o.storage.query<OwnerRows>("sync_files.owners");
    const owners: Owners = { projects: new Map(raw.projects.map((p) => [p.id, p.kept === 1])), origins: new Map(), taskById: new Map(), taskByKey: new Map() };
    for (const r of [...raw.projects, ...raw.tasks]) owners.origins.set(r.id, r.origin ?? this.#o.engine.hostId());
    for (const t of raw.tasks) {
      owners.taskById.set(t.id, { key: t.key, project_id: t.project_id });
      owners.taskByKey.set(t.key, t.id);
    }
    this.#owners = owners;
    return owners;
  }

  /**
   * Where a manifest row lives on this host, or null when its owner is not here (yet) or this host
   * does not keep the project. `serving`: content this host still holds may be served either way.
   */
  #locateRow(owners: Owners, row: { id: string; scope: FileScope; owner_id: string | null; project_id: string; path: string }, serving = false): Located | null {
    // R3 M1: every part of a row may come from a peer, so each is checked before it names a path.
    if (!isSafeRelative(row.path)) return null;
    if (row.id !== fileId(row.scope, row.owner_id, row.path)) return null;
    let folder: string | null = null;
    if (row.scope === "task") {
      const task = row.owner_id === null ? undefined : owners.taskById.get(row.owner_id);
      if (task === undefined || !TASK_KEY.test(task.key)) return null;
      if (!serving && owners.projects.get(task.project_id) !== true) return null;
      folder = task.key;
    } else if (row.scope === "project") {
      if (row.owner_id === null || !UUID.test(row.owner_id) || !owners.projects.has(row.owner_id)) return null;
      if (!serving && owners.projects.get(row.owner_id) !== true) return null;
      folder = row.owner_id;
    } else if (row.owner_id !== null) {
      return null;
    }
    const root = resolve(this.#o.support, scopeFolder(row.scope, folder));
    const relative = `${scopeFolder(row.scope, folder)}/${row.path}`;
    const absolute = resolve(this.#o.support, relative);
    if (!absolute.startsWith(`${root}${sep}`)) return null;
    return { id: row.id, scope: row.scope, ownerId: row.owner_id, projectId: row.project_id, path: row.path, relative, absolute };
  }

  /** Where a <support>-relative path belongs in the manifest, or null when it does not sync. */
  #locatePath(owners: Owners, relative: string): Located | null {
    const c = classify(relative);
    if (c === null) return null;
    let ownerId: string | null = null;
    let projectId = APP_PROJECT_ID;
    if (c.scope === "project") {
      if (owners.projects.get(c.folder!) !== true) return null;
      ownerId = c.folder;
      projectId = c.folder!;
    } else if (c.scope === "task") {
      const taskId = owners.taskByKey.get(c.folder!);
      if (taskId === undefined) return null;
      ownerId = taskId;
      projectId = owners.taskById.get(taskId)!.project_id;
      if (owners.projects.get(projectId) !== true) return null;
    }
    const rel = `${scopeFolder(c.scope, c.folder)}/${c.path}`;
    return { id: fileId(c.scope, ownerId, c.path), scope: c.scope, ownerId, projectId, path: c.path, relative: rel, absolute: join(this.#o.support, rel) };
  }

  async #diskCandidates(sha256: string): Promise<string[]> {
    const rows = await this.#o.storage.query<FileRow[]>("sync_files.by_sha", { sha256 });
    const owners = await this.#loadOwners();
    const listings: Listings = new Map();
    const paths: string[] = [];
    for (const row of rows) {
      const located = this.#locateRow(owners, row, true);
      if (located !== null) paths.push((await this.#onDisk(located, row, owners, listings)).file.absolute);
    }
    return paths;
  }

  // ---- names that differ only in case --------------------------------------------------------

  /** Asks a scope folder for its name in capitals: the same folder answers on a Mac, none on Linux. */
  async #tellsCaseApart(): Promise<boolean> {
    if (this.#caseMatters !== null) return this.#caseMatters;
    for (const root of SCOPE_ROOTS) {
      const own = await lstat(join(this.#o.support, root)).catch(() => null);
      if (own === null) continue;
      const capitals = await lstat(join(this.#o.support, root.toUpperCase())).catch(() => null);
      this.#caseMatters = capitals === null || capitals.ino !== own.ino || capitals.dev !== own.dev;
      return this.#caseMatters;
    }
    return false; // No scope folder yet, so no file either.
  }

  /** Every file on this disk that shares `located`'s manifest row, whatever its spelling. */
  async #spellings(located: Located, owners: Owners, listings: Listings): Promise<Located[]> {
    const parts = foldPath(located.path).split("/");
    let folders = [located.relative.slice(0, located.relative.length - located.path.length - 1)];
    for (const [i, part] of parts.entries()) {
      const next: string[] = [];
      for (const folder of folders) {
        let names = listings.get(folder);
        if (names === undefined) {
          names = new Map();
          for (const entry of await readdir(join(this.#o.support, folder), { withFileTypes: true }).catch(() => [])) {
            const folded = foldPath(entry.name);
            names.set(folded, [...(names.get(folded) ?? []), entry]);
          }
          listings.set(folder, names);
        }
        for (const entry of names.get(part) ?? []) {
          if (i < parts.length - 1 ? entry.isDirectory() : entry.isFile()) next.push(`${folder}/${entry.name}`);
        }
      }
      folders = next;
    }
    // A folder that never syncs can differ from one that does only in case (scratch/ and Scratch/).
    return folders.map((relative) => this.#locatePath(owners, relative)).filter((l): l is Located => l !== null && l.id === located.id);
  }

  /**
   * Where a row's file really is on this disk, and any other file that shares the row. The manifest's
   * spelling comes first; without it the all-lowercase one, then the first in sort order.
   */
  async #onDisk(located: Located, row: FileRow | null, owners: Owners, listings: Listings): Promise<{ file: Located; others: Located[] }> {
    if (!(await this.#tellsCaseApart())) return { file: located, others: [] };
    const found = (await this.#spellings(located, owners, listings)).sort((a, b) => (a.path < b.path ? -1 : 1));
    if (found.length === 0) return { file: (row === null ? null : this.#locateRow(owners, row)) ?? located, others: [] };
    const file = found.find((f) => f.path === row?.path) ?? found.find((f) => f.path === foldPath(f.path)) ?? found[0]!;
    return { file, others: found.filter((f) => f !== file) };
  }

  /** Before another host's version is written: gives the local file the manifest's spelling. */
  async #respell(located: Located, row: FileRow, owners: Owners): Promise<Located> {
    const target = this.#locateRow(owners, row);
    if (target === null || target.path === located.path || !(await this.#tellsCaseApart())) return located;
    const free = await lstat(target.absolute).then(() => false, () => true);
    if (!free || !(await lstat(located.absolute).then((i) => i.isFile(), () => false))) return located;
    await mkdir(dirname(target.absolute), { recursive: true, mode: 0o700 });
    await rename(located.absolute, target.absolute);
    this.#o.reindex?.(located.relative);
    this.#o.reindex?.(target.relative);
    return target;
  }

  /** Files that share `kept`'s row under another spelling: each becomes a conflict copy, which syncs. */
  async #setAside(kept: Located, others: Located[], owners: Owners): Promise<void> {
    if (this.#batch !== null) await this.#record(this.#batch.splice(0)); // `kept` may still wait there.
    await this.#loadLabels();
    const me = this.#o.engine.hostId();
    for (const other of others) {
      const row = await this.#o.storage.query<FileRow | null>("sync_files.get", { id: other.id });
      const disk = await hashFile(other.absolute);
      if (disk === null) continue;
      if (row === null || row.sha256 === null) {
        this.#requeue(other.id); // The file at the path was deleted: this one takes its place.
        return;
      }
      if (disk.sha256 === row.sha256 || disk.sha256 === row.synced_sha256) continue; // The same text twice.
      const copy = await this.#freeCopyPath(other, this.#label(me), owners);
      if (!(await this.#stillIs(other.absolute, disk)())) {
        this.#requeue(other.id);
        continue;
      }
      // A rename, not a copy: a program that still has the file open goes on writing to the copy.
      await rename(other.absolute, copy.absolute);
      await this.#keepBase(copy, disk);
      this.#o.reindex?.(other.relative);
      this.#o.reindex?.(copy.relative);
      const entry = this.#entry(copy, await this.#o.storage.query<FileRow | null>("sync_files.get", { id: copy.id }), disk, null);
      await this.#record([entry]);
      const conflict: ConflictEntry = {
        id: randomUUID(),
        file_id: row.id,
        project_id: kept.projectId,
        scope: kept.scope,
        owner_id: kept.ownerId,
        path: kept.path,
        copy_path: copy.path,
        kept_sha256: row.sha256,
        kept_hlc: row.hlc,
        kept_origin: row.origin_host_id,
        copy_sha256: disk.sha256,
        copy_hlc: entry.hlc,
        copy_origin: me,
        created_by: me,
        kept_label: this.#label(row.origin_host_id),
        copy_label: this.#label(me),
        copy_was: other.path,
      };
      await this.#o.storage.apply("sync_files.conflict", conflict);
      this.#trace("sync.files.conflict", { id: row.id, path: kept.relative, copy: copy.relative, kept: conflict.kept_origin, two_names: true });
    }
  }

  // ---- scanning ------------------------------------------------------------------------------

  /** A full pass: walks the three roots, then reconciles every file on disk or in the manifest. */
  scan(): Promise<ScanReport> {
    return this.#serial(() => this.#scanOnce());
  }

  async #scanOnce(): Promise<ScanReport> {
    const started = performance.now();
    const report: ScanReport = { files: 0, hashed: 0, bytesHashed: 0, recorded: 0, reconciled: 0, durationMs: 0 };
    if (!this.#o.enabled()) return report;
    this.#owners = null;
    const owners = await this.#loadOwners();
    await this.#loadLabels();
    const rows = new Map((await this.#o.storage.query<FileRow[]>("sync_files.state")).map((r) => [r.id, r]));
    const seen = new Map<string, Located>();
    const walk = async (relative: string): Promise<void> => {
      let entries;
      try {
        // R3 M2: a symlinked scope root (tasks/<KEY> itself, say) is not walked either.
        if (!(await lstat(join(this.#o.support, relative))).isDirectory()) return;
        entries = await readdir(join(this.#o.support, relative), { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const child = `${relative}/${entry.name}`;
        // R3 m3: a sync temp file this old was left by a crash between write and rename.
        if (entry.isFile() && isSyncTemp(entry.name)) {
          const info = await lstat(join(this.#o.support, child)).catch(() => null);
          if (info !== null && Date.now() - info.mtimeMs > ORPHAN_TEMP_MS) await rm(join(this.#o.support, child), { force: true });
          continue;
        }
        if (entry.isDirectory()) {
          if (!isSkippedName(entry.name, true)) await walk(child);
        } else if (entry.isFile()) {
          const located = this.#locatePath(owners, child);
          if (located !== null) seen.set(located.id, located);
        }
      }
    };
    await walk("user");
    for (const [projectId, kept] of owners.projects) if (kept) await walk(`projects/${projectId}`);
    for (const [key, id] of owners.taskByKey) if (owners.projects.get(owners.taskById.get(id)!.project_id) === true) await walk(`tasks/${key}`);
    const work: Located[] = [...seen.values()];
    for (const row of rows.values()) {
      if (seen.has(row.id)) continue;
      const located = this.#locateRow(owners, row);
      if (located !== null) work.push(located);
    }
    report.files = seen.size;
    let n = 0;
    const listings: Listings = new Map();
    this.#batch = [];
    try {
      for (const located of work) {
        if (this.#closed || !this.#o.enabled()) break;
        const outcome = await this.#reconcileOne(located, rows.get(located.id) ?? null, owners, report, false, listings);
        if (outcome !== "in_step") report.reconciled += 1;
        if (this.#batch.length >= RECORD_BATCH) await this.#record(this.#batch.splice(0));
        if (++n % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
      }
      if (this.#batch.length > 0) await this.#record(this.#batch.splice(0));
    } finally {
      this.#batch = null;
    }
    report.durationMs = performance.now() - started;
    this.reports.push(report);
    if (this.reports.length > 20) this.reports.shift();
    await this.refreshConflictCounts();
    this.#trace("sync.files.scan", { ...report, durationMs: Math.round(report.durationMs) });
    return report;
  }

  async #reconcilePaths(paths: string[]): Promise<void> {
    const owners = await this.#loadOwners();
    const targets = new Map<string, Located>();
    for (const relative of paths) {
      const direct = this.#locatePath(owners, relative);
      if (direct !== null) {
        targets.set(direct.id, direct);
        continue;
      }
      // A directory (created, moved, or removed): every file under it, plus manifest rows under it.
      let info;
      try {
        info = await lstat(join(this.#o.support, relative));
      } catch {
        info = null;
      }
      if (info?.isDirectory()) {
        const stack = [relative];
        while (stack.length > 0) {
          const dir = stack.pop()!;
          let entries;
          try {
            entries = await readdir(join(this.#o.support, dir), { withFileTypes: true });
          } catch {
            continue;
          }
          for (const entry of entries) {
            const child = `${dir}/${entry.name}`;
            if (entry.isDirectory() && !isSkippedName(entry.name, true)) stack.push(child);
            else if (entry.isFile()) {
              const located = this.#locatePath(owners, child);
              if (located !== null) targets.set(located.id, located);
            }
          }
        }
      }
    }
    // Rows under a hinted path that is gone (a removed file or directory).
    const prefixes = paths.map((p) => (p.endsWith("/") ? p : `${p}/`));
    const rows = await this.#o.storage.query<FileRow[]>("sync_files.state");
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const row of rows) {
      if (targets.has(row.id) || row.deleted === 1) continue;
      const located = this.#locateRow(owners, row);
      if (located === null) continue;
      if (paths.includes(located.relative) || prefixes.some((p) => located.relative.startsWith(p))) targets.set(row.id, located);
    }
    let n = 0;
    const listings: Listings = new Map();
    for (const located of targets.values()) {
      if (this.#closed) break;
      await this.#reconcileOne(located, byId.get(located.id) ?? null, owners, null, false, listings);
      if (++n % YIELD_EVERY === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    await this.refreshConflictCounts();
  }

  // ---- remote changes ------------------------------------------------------------------------

  #remoteChanged(id: string): void {
    this.#queue.add(id);
    this.#drainQueue();
  }

  #drainQueue(): void {
    if (this.#queue.size === 0) return;
    void this.#serial(async () => {
      const ids = [...this.#queue];
      this.#queue.clear();
      if (!this.#o.enabled() || ids.length === 0) return;
      const owners = await this.#loadOwners();
      const rows = await this.#o.storage.query<FileRow[]>("sync_files.state", { ids });
      const listings: Listings = new Map();
      for (const row of rows) {
        let located = this.#locateRow(owners, row);
        if (located === null && row.scope !== "user") {
          this.#owners = null; // The task may have arrived, or the project been added here, since the owners were read.
          located = this.#locateRow(await this.#loadOwners(), row);
        }
        if (located === null) continue; // Its task is not here yet: the next scan picks it up.
        await this.#reconcileOne(located, row, await this.#loadOwners(), null, false, listings);
      }
      await this.refreshConflictCounts();
    });
  }

  // ---- one file ------------------------------------------------------------------------------

  async #disk(located: Located, row: FileRow | null, report: ScanReport | null): Promise<DiskState | null> {
    let info;
    try {
      info = await lstat(located.absolute);
    } catch {
      return null;
    }
    if (!info.isFile()) return null;
    const mtimeMs = Math.trunc(info.mtimeMs);
    if (row !== null && row.has_local === 1 && row.synced_sha256 !== null && row.disk_size === info.size && row.disk_mtime_ms === mtimeMs) {
      return { sha256: row.synced_sha256, size: info.size, mtimeMs };
    }
    const hashed = await hashFile(located.absolute);
    if (hashed === null) return null;
    if (report !== null) {
      report.hashed += 1;
      report.bytesHashed += hashed.size;
    }
    return hashed;
  }

  /** Reconciles one file from state. Answers what it did. */
  async #reconcileOne(wanted: Located, row: FileRow | null, owners: Owners, report: ScanReport | null, force = false, listings: Listings = new Map()): Promise<Decision["action"] | "deferred"> {
    const { file, others } = await this.#onDisk(wanted, row, owners, listings);
    let located = file;
    // R3 M2: never read, write or delete through a symlinked folder: it may point outside <support>.
    if (await this.#symlinkedParent(located)) {
      this.#trace("sync.files.symlink_refused", { id: located.id, path: located.relative });
      return "deferred";
    }
    const disk = await this.#disk(located, row, report);
    // A missing scope folder is a folder not created or moved yet, never a deletion of its files.
    if (disk === null && row !== null && row.synced_sha256 !== null && !(await this.#folderExists(located))) return "deferred";
    const decision = decide({
      disk: disk?.sha256 ?? null,
      synced: row?.has_local === 1 ? row.synced_sha256 : null,
      syncedHere: row?.has_local === 1 && row.synced_origin === this.#o.engine.hostId(),
      known: row !== null,
      manifest: row?.sha256 ?? null,
      manifestBase: row?.base_sha256 ?? null,
      manifestDeleted: row?.deleted === 1,
    });
    try {
      switch (decision.action) {
        case "in_step":
          if (row !== null && (row.has_local !== 1 || row.synced_sha256 !== row.sha256 || row.synced_hlc !== row.hlc || row.disk_size !== (disk?.size ?? null) || row.disk_mtime_ms !== (disk?.mtimeMs ?? null) || row.fetch_state !== null)) {
            await this.#markSynced(row, disk);
          }
          break;
        case "record_local":
          if (disk === null && row === null) break;
          // A starter file never brings a deleted file back, and the one every Mac makes for itself
          // (user/data.md and the matching defaults, made before it joins anything) is not worth telling the others about.
          if (disk !== null && (row === null ? located.scope === "user" : row.deleted === 1 && row.synced_sha256 === null) && (await this.#diskUntouched(located, row, disk))) break;
          if (disk !== null) await this.#keepBase(located, disk);
          {
            const entry = this.#entry(located, row, disk, row?.has_local === 1 ? row.synced_sha256 : null);
            if (this.#batch !== null) this.#batch.push(entry);
            else await this.#record([entry]);
          }
          if (report !== null) report.recorded += 1;
          break;
        case "take_remote":
          located = await this.#respell(located, row!, owners);
          if (await this.#blankOverReal(located, row!, disk)) {
            await this.#keepOurs(located, row!, disk!);
            break;
          }
          await this.#takeRemote(located, row!, force, disk);
          break;
        case "delete_local":
          // B1: an edit made since the decision wins over the remote delete; decide again.
          if (!(await this.#stillIs(located.absolute, disk)())) {
            this.#requeue(located.id);
            break;
          }
          await rm(located.absolute, { force: true });
          this.#o.reindex?.(located.relative);
          await this.#markSynced(row!, null);
          break;
        case "merge":
          located = await this.#respell(located, row!, owners);
          await this.#merge(located, row!, disk, decision.localUnrecorded);
          break;
      }
      if (others.length > 0) await this.#setAside(located, others, owners);
    } catch (error) {
      this.#trace("sync.files.reconcile_failed", { id: located.id, path: located.relative, action: decision.action, message: errText(error) });
    }
    return decision.action;
  }

  // ---- starter files (KAI-193 L7) --------------------------------------------------------------

  /** True when this host's file is a starter nobody has written to (starters.ts). */
  async #diskUntouched(located: Located, row: FileRow | null, disk: DiskState): Promise<boolean> {
    if (!isStarterPath(located.scope, located.path) || disk.size > BASE_KEEP_MAX_BYTES) return false;
    const bytes = await readFile(located.absolute).catch(() => null);
    return bytes !== null && isUntouchedStarter(located.scope, located.path, bytes, this.#localParent(row, disk));
  }

  /** The version this host's file was made on: the one last synced, or for that one its own parent. */
  #localParent(row: FileRow | null, disk: DiskState): string | null {
    if (row === null || row.has_local !== 1) return null;
    return row.synced_sha256 === disk.sha256 ? row.synced_base_sha256 : row.synced_sha256;
  }

  /** True when the manifest's version is a starter file and this host holds a real one. */
  async #blankOverReal(located: Located, row: FileRow, disk: DiskState | null): Promise<boolean> {
    if (disk === null || !isStarterPath(located.scope, located.path) || row.size > BASE_KEEP_MAX_BYTES) return false;
    if (await this.#diskUntouched(located, row, disk)) return false;
    let bytes: Buffer;
    try {
      bytes = await this.#content(row.sha256!, row.size, row.origin_host_id);
    } catch (error) {
      if (error instanceof BlobUnavailable) return false; // #takeRemote reports it and writes nothing.
      throw error;
    }
    return isUntouchedStarter(located.scope, located.path, bytes, row.base_sha256);
  }

  /** Records this host's version on top of the manifest's, which then follows on every other host. */
  async #keepOurs(located: Located, row: FileRow, disk: DiskState): Promise<void> {
    await this.#keepBase(located, disk);
    await this.#record([this.#entry(located, row, disk, row.sha256)]);
    this.#trace("sync.files.starter_lost", { id: row.id, path: located.relative, from: row.origin_host_id });
  }

  /** True when a folder between <support> and the file (scope root included) is a symlink. */
  async #symlinkedParent(located: Located): Promise<boolean> {
    const parts = located.relative.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i += 1) {
      let info;
      try {
        info = await lstat(join(this.#o.support, ...parts.slice(0, i)));
      } catch {
        return false; // Missing from here down: nothing to follow.
      }
      if (info.isSymbolicLink() || !info.isDirectory()) return true;
    }
    return false;
  }

  async #folderExists(located: Located): Promise<boolean> {
    if (located.scope === "user") return true;
    const folder = located.relative.slice(0, located.relative.length - located.path.length - 1);
    try {
      return (await lstat(join(this.#o.support, folder))).isDirectory();
    } catch {
      return false;
    }
  }

  #entry(located: Located, row: FileRow | null, disk: DiskState | null, base: string | null): RecordEntry {
    return {
      id: located.id,
      scope: located.scope,
      owner_id: located.ownerId,
      project_id: located.projectId,
      path: located.path,
      sha256: disk?.sha256 ?? null,
      size: disk?.size ?? 0,
      hlc: this.#o.engine.now(),
      origin_host_id: this.#o.engine.hostId(),
      base_sha256: base,
      disk_size: disk?.size ?? null,
      disk_mtime_ms: disk?.mtimeMs ?? null,
      expect_hlc: row?.hlc ?? null,
    };
  }

  async #record(entries: RecordEntry[]): Promise<void> {
    const { result } = await this.#o.storage.apply("sync_files.record", { entries });
    const { stale } = result as { stale: string[] };
    // A remote change landed between the read and the write: decide again from the new state.
    for (const id of stale) this.#queue.add(id);
    if (stale.length > 0) this.#drainQueue();
  }

  async #markSynced(row: FileRow, disk: DiskState | null): Promise<void> {
    const entry: SyncedEntry = { id: row.id, expect_hlc: row.hlc, disk_size: disk?.size ?? null, disk_mtime_ms: disk?.mtimeMs ?? null };
    const { result } = await this.#o.storage.apply("sync_files.synced", { entries: [entry] });
    const { stale } = result as { stale: string[] };
    for (const id of stale) this.#queue.add(id);
    if (stale.length > 0) this.#drainQueue();
  }

  /** Keeps a small text version in the blob store: the common base a later append merge needs. */
  async #keepBase(located: Located, disk: DiskState): Promise<void> {
    if (disk.size > BASE_KEEP_MAX_BYTES || !isTextPath(located.path)) return;
    if ((await this.#store.verify(disk.sha256, disk.size)) === "ok") return;
    const bytes = await readFile(located.absolute).catch(() => null);
    if (bytes === null) return;
    const put = await this.#store.put(bytes);
    if (put.hash !== disk.sha256) this.#trace("sync.files.base_changed", { path: located.relative }); // Edited again meanwhile; the next pass records it.
  }

  #peersFor(originHostId: string | null): PeerHandle[] {
    const peers = this.#o.links?.peers() ?? [];
    return [...peers].sort((a, b) => (a.hostId === originHostId ? -1 : b.hostId === originHostId ? 1 : 0));
  }

  async #content(sha256: string, size: number, originHostId: string | null): Promise<Buffer> {
    const path = await fetchBlob(this.#store, this.#peersFor(originHostId), sha256, size, (e, d) => this.#trace(e, d));
    return readFile(path);
  }

  /** Writes the manifest's version to disk (at once, or later for a large file), then records it. */
  /**
   * B1: a check that `absolute` still holds exactly `expected` (null: still absent). Run just before
   * a write replaces the path, so an edit made while a blob was fetched is never overwritten.
   */
  #stillIs(absolute: string, expected: DiskState | null): () => Promise<boolean> {
    return async () => {
      let info;
      try {
        info = await lstat(absolute);
      } catch {
        return expected === null;
      }
      if (expected === null || !info.isFile()) return false;
      if (info.size !== expected.size || Math.trunc(info.mtimeMs) !== expected.mtimeMs) return false;
      const hashed = await hashFile(absolute);
      return hashed !== null && hashed.sha256 === expected.sha256;
    };
  }

  /** The disk changed under a decision: drop that write and reconcile the file again. */
  #requeue(id: string): void {
    this.#trace("sync.files.disk_changed", { id });
    this.#queue.add(id);
    this.#drainQueue();
  }

  async #takeRemote(located: Located, row: FileRow, force: boolean, disk: DiskState | null): Promise<void> {
    const sha = row.sha256!;
    if (!force && row.size > EAGER_MAX_BYTES && !this.#o.keepAllEvidence()) {
      if (row.fetch_state !== "lazy") await this.#o.storage.apply("sync_files.fetch", { ids: [row.id], state: "lazy" });
      return;
    }
    // R3 m3: a version the store does not keep (large, or not text) streams straight into place.
    const keepsInStore = row.size <= BASE_KEEP_MAX_BYTES && isTextPath(located.path);
    if (!keepsInStore && (await this.#store.verify(sha, row.size)) !== "ok") {
      let placed;
      try {
        placed = await fetchToFile(this.#peersFor(row.origin_host_id), sha, row.size, located.absolute, this.#stillIs(located.absolute, disk), (e, d) => this.#trace(e, d));
      } catch (error) {
        if (error instanceof BlobUnavailable) {
          await this.#o.storage.apply("sync_files.fetch", { ids: [row.id], state: "failed" });
          this.#trace("sync.files.fetch_unavailable", { id: row.id, path: located.relative, message: error.message });
          return;
        }
        throw error;
      }
      if (placed === null) {
        this.#requeue(row.id);
        return;
      }
      this.#o.reindex?.(located.relative);
      await this.#markSynced(row, { sha256: sha, size: placed.size, mtimeMs: placed.mtimeMs });
      return;
    }
    let bytes: Buffer;
    try {
      bytes = await this.#content(sha, row.size, row.origin_host_id);
    } catch (error) {
      if (error instanceof BlobUnavailable) {
        await this.#o.storage.apply("sync_files.fetch", { ids: [row.id], state: "failed" });
        this.#trace("sync.files.fetch_unavailable", { id: row.id, path: located.relative, message: error.message });
        return;
      }
      throw error;
    }
    const written = await writeAtomic(located.absolute, bytes, this.#stillIs(located.absolute, disk));
    if (written === null) {
      this.#requeue(row.id);
      return;
    }
    // Large blobs live on disk only: the store keeps small text as merge bases.
    if (bytes.length > BASE_KEEP_MAX_BYTES || !isTextPath(located.path)) await this.#store.remove(sha).catch(() => false);
    this.#o.reindex?.(located.relative);
    await this.#markSynced(row, { sha256: sha, size: written.size, mtimeMs: written.mtimeMs });
  }

  async #loadLabels(): Promise<void> {
    const rows = await this.#o.storage.query<{ host_id: string; label: string }[]>("sync_files.host_labels").catch(() => []);
    this.#labels = new Map(rows.map((r) => [r.host_id, r.label]));
  }

  #label(hostId: string): string {
    if (hostId === this.#o.engine.hostId()) {
      return this.#o.hostLabel?.() ?? this.#labels.get(hostId) ?? hostname().replace(/\.local$/, "");
    }
    return this.#labels.get(hostId) ?? this.#o.links?.peers().find((p) => p.hostId === hostId)?.label ?? `host-${hostId.slice(-6)}`;
  }

  /** A conflict copy name that is free on disk and in the manifest. */
  async #freeCopyPath(located: Located, label: string, owners: Owners): Promise<Located> {
    for (let n = 1; ; n += 1) {
      const path = conflictCopyPath(located.path, label, this.#now(), n);
      const candidate = this.#locateRow(owners, { id: fileId(located.scope, located.ownerId, path), scope: located.scope, owner_id: located.ownerId, project_id: located.projectId, path })!;
      const exists = await lstat(candidate.absolute).then(() => true, () => false);
      const row = await this.#o.storage.query<FileRow | null>("sync_files.get", { id: candidate.id });
      if (!exists && (row === null || row.deleted === 1)) return candidate;
    }
  }

  async #merge(located: Located, row: FileRow, disk: DiskState | null, localUnrecorded: boolean): Promise<void> {
    if (disk === null) return; // decide() never merges a missing file; a race removed it. The next pass sees it.
    await this.#loadLabels();
    const owners = await this.#loadOwners();
    const localBytes = await readFile(located.absolute);
    // B1: the bytes read must be the version decided on; an edit since then means decide again.
    if (createHash("sha256").update(localBytes).digest("hex") !== disk.sha256) {
      this.#requeue(row.id);
      return;
    }
    const remoteBytes = await this.#content(row.sha256!, row.size, row.origin_host_id);
    // A starter file loses to any other version, without a conflict copy. Between two starter files
    // the one of the host that made the project or task stays.
    if (isStarterPath(located.scope, located.path)) {
      const ours = isUntouchedStarter(located.scope, located.path, localBytes, this.#localParent(row, disk));
      const theirs = isUntouchedStarter(located.scope, located.path, remoteBytes, row.base_sha256);
      if (ours || theirs) {
        const mine = located.ownerId !== null && owners.origins.get(located.ownerId) === this.#o.engine.hostId();
        if (ours && (!theirs || !mine)) await this.#takeRemote(located, row, true, disk);
        else await this.#keepOurs(located, row, disk);
        return;
      }
    }
    const localHlc = localUnrecorded || row.synced_hlc === null ? this.#o.engine.now() : row.synced_hlc;
    const baseIds = [...new Set([row.base_sha256, row.synced_sha256, row.synced_base_sha256].filter((s): s is string => s !== null && s !== disk.sha256 && s !== row.sha256))];
    const bases: (Buffer | null)[] = [];
    if (isTextPath(located.path)) {
      for (const sha of baseIds) {
        bases.push(await this.#store.read(sha).catch(() => null));
      }
    }
    // R3 M3: the manifest's version is a base too. After a merge whose record failed, the disk already
    // holds the manifest's text plus ours, so the manifest's version is the true base. Never our own
    // bytes (R3 N1): a local deletion would then read as "unchanged" and the remote text would undo it.
    // Even the manifest's version qualifies only as an append onto a real ancestor: a version that
    // deleted text is never a base, or the other side's text would undo the deletion.
    if (isTextPath(located.path) && bases.some((base) => base !== null && remoteBytes.length > base.length && remoteBytes.subarray(0, base.length).equals(base))) {
      bases.push(remoteBytes);
    }
    const merged = mergeVersions({ bytes: localBytes, hlc: localHlc }, { bytes: remoteBytes, hlc: row.hlc }, bases, { text: isTextPath(located.path) });
    const me = this.#o.engine.hostId();
    if (merged.kind === "append") {
      const written = await writeAtomic(located.absolute, merged.bytes, this.#stillIs(located.absolute, disk));
      if (written === null) {
        this.#requeue(row.id);
        return;
      }
      const sha = (await this.#store.put(merged.bytes)).hash;
      this.#o.reindex?.(located.relative);
      await this.#record([this.#entry(located, row, { sha256: sha, size: written.size, mtimeMs: written.mtimeMs }, row.sha256)]);
      this.#trace("sync.files.merged", { id: row.id, path: located.relative, kind: "append" });
      return;
    }
    const keepLocal = merged.keep === "local";
    const copyBytes = keepLocal ? remoteBytes : localBytes;
    const copyLabel = this.#label(keepLocal ? row.origin_host_id : me);
    const copy = await this.#freeCopyPath(located, copyLabel, owners);
    // The copy goes to a free name; if keeping the remote version, the path must still hold ours.
    if (!keepLocal && !(await this.#stillIs(located.absolute, disk)())) {
      this.#requeue(row.id);
      return;
    }
    const copyWritten = await writeAtomic(copy.absolute, copyBytes, this.#stillIs(copy.absolute, null));
    if (copyWritten === null) {
      this.#requeue(row.id);
      return;
    }
    const copySha = keepLocal ? row.sha256! : disk.sha256;
    await this.#keepBase(copy, { sha256: copySha, size: copyWritten.size, mtimeMs: copyWritten.mtimeMs });
    this.#o.reindex?.(copy.relative);
    const copyRow = await this.#o.storage.query<FileRow | null>("sync_files.get", { id: copy.id });
    const copyEntry = this.#entry(copy, copyRow, { sha256: copySha, size: copyWritten.size, mtimeMs: copyWritten.mtimeMs }, null);
    let keptHlc: string;
    if (keepLocal) {
      // This host's version keeps the path: record it again on top of the manifest's version.
      const pathEntry = this.#entry(located, row, disk, row.sha256);
      keptHlc = pathEntry.hlc;
      await this.#record([copyEntry, pathEntry]);
    } else {
      const written = await writeAtomic(located.absolute, remoteBytes, this.#stillIs(located.absolute, disk));
      if (written === null) {
        // Our version is safe in the copy already; record the copy and decide the path again.
        await this.#record([copyEntry]);
        this.#requeue(row.id);
        return;
      }
      this.#o.reindex?.(located.relative);
      await this.#record([copyEntry]);
      await this.#markSynced(row, { sha256: row.sha256!, size: written.size, mtimeMs: written.mtimeMs });
      keptHlc = row.hlc;
    }
    const conflict: ConflictEntry = {
      id: randomUUID(),
      file_id: row.id,
      project_id: located.projectId,
      scope: located.scope,
      owner_id: located.ownerId,
      path: located.path,
      copy_path: copy.path,
      kept_sha256: keepLocal ? disk.sha256 : row.sha256!,
      kept_hlc: keptHlc,
      kept_origin: keepLocal ? me : row.origin_host_id,
      copy_sha256: copySha,
      copy_hlc: keepLocal ? row.hlc : localHlc,
      copy_origin: keepLocal ? row.origin_host_id : me,
      created_by: me,
      kept_label: this.#label(keepLocal ? me : row.origin_host_id),
      copy_label: copyLabel,
    };
    await this.#o.storage.apply("sync_files.conflict", conflict);
    this.#trace("sync.files.conflict", { id: row.id, path: located.relative, copy: copy.relative, kept: conflict.kept_origin });
  }

  // ---- task folder moves ---------------------------------------------------------------------

  /**
   * M21 section 5.3: a key rename moves tasks/<OLD> to tasks/<NEW> on this host. Manifest rows name
   * the task ID, so they stay as they are and every file keeps its history. When tasks/<NEW> already
   * exists (a file arrived first), files move one by one and an existing file is never overwritten.
   */
  /**
   * `link` (KAI-156 lane F): the old key is now an alias of the task (a rekey), so `tasks/<OLD>`
   * becomes a relative link to `<NEW>`, as on the Mac that ran the rekey. The scan never walks a
   * symlinked task folder, so the link syncs nothing.
   */
  async moveTaskFolder(taskId: string, oldKey: string, newKey: string, options: { link?: boolean } = {}): Promise<{ moved: boolean }> {
    this.#owners = null;
    if (options.link === true) {
      const [out] = await moveRekeyedFolders(this.#o.support, [{ from: oldKey, to: newKey }]);
      this.#trace("sync.files.task_moved", { task_id: taskId, from: oldKey, to: newKey, outcome: out?.outcome ?? "none" });
      if (out?.outcome === "moved" || out?.outcome === "linked") this.#o.reindex?.(`tasks/${newKey}`);
      return { moved: out?.outcome === "moved" };
    }
    const from = join(this.#o.support, "tasks", oldKey);
    const to = join(this.#o.support, "tasks", newKey);
    if (!(await lstat(from).then((i) => i.isDirectory(), () => false))) return { moved: false };
    await mkdir(join(this.#o.support, "tasks"), { recursive: true, mode: 0o700 });
    if (!(await lstat(to).then(() => true, () => false))) {
      await rename(from, to);
    } else {
      const moveInto = async (src: string, dst: string): Promise<void> => {
        await mkdir(dst, { recursive: true, mode: 0o700 });
        for (const entry of await readdir(src, { withFileTypes: true })) {
          const s = join(src, entry.name);
          const d = join(dst, entry.name);
          if (entry.isDirectory()) await moveInto(s, d);
          else if (!(await lstat(d).then(() => true, () => false))) await rename(s, d);
        }
        await rm(src, { recursive: false }).catch(() => {}); // Only when empty: anything left stays.
      };
      await moveInto(from, to);
    }
    this.#trace("sync.files.task_moved", { task_id: taskId, from: oldKey, to: newKey });
    this.#o.reindex?.(`tasks/${newKey}`);
    return { moved: true };
  }

  /**
   * KAI-156 lane F: this Mac's own `project.update --rekey` committed and moved its folders; the
   * owners map (key -> task) is stale. File IDs hold task IDs, not keys, so nothing re-syncs.
   */
  taskKeysChanged(newKeys: readonly string[]): void {
    this.#owners = null;
    for (const key of newKeys) this.#o.reindex?.(`tasks/${key}`);
  }

  // ---- KSP-facing ----------------------------------------------------------------------------

  #conflictCounts = new Map<string, number>();

  async refreshConflictCounts(): Promise<void> {
    const rows = await this.#o.storage.query<{ project_id: string; n: number }[]>("sync_files.conflict_counts").catch(() => null);
    if (rows !== null) this.#conflictCounts = new Map(rows.map((r) => [r.project_id, r.n]));
  }

  conflictCount(projectId: string): number {
    return this.#conflictCounts.get(projectId) ?? 0;
  }

  async status(projectId: string | null): Promise<{ enabled: boolean; keep_all_evidence: boolean; eager_max_bytes: number; projects: StatusRow[] }> {
    const projects = await this.#o.storage.query<StatusRow[]>("sync_files.status", { project_id: projectId });
    return { enabled: this.#o.enabled(), keep_all_evidence: this.#o.keepAllEvidence(), eager_max_bytes: EAGER_MAX_BYTES, projects };
  }

  async conflicts(q: { project_id?: string | null; include_resolved?: boolean; limit?: number }): Promise<ConflictView[]> {
    return this.#o.storage.query<ConflictView[]>("sync_files.conflicts", q);
  }

  /** "Fetch now" for one file (a lazy file someone opened, or a failed fetch). */
  fetchNow(id: string): Promise<FetchOutcome> {
    return this.#serial(async () => {
      const row = await this.#o.storage.query<FileRow | null>("sync_files.get", { id });
      if (row === null) return { file_id: id, state: "unknown", detail: "no synced file with that id" };
      this.#owners = null;
      const owners = await this.#loadOwners();
      const located = this.#locateRow(owners, row);
      if (located === null) return { file_id: id, state: "failed", detail: `the file's task is not on this ${THIS_HOST} yet` };
      const action = await this.#reconcileOne(located, row, owners, null, true);
      const after = await this.#o.storage.query<FileRow | null>("sync_files.get", { id });
      if (after !== null && after.has_local === 1 && after.synced_sha256 === after.sha256 && after.fetch_state === null) {
        return { file_id: id, state: action === "take_remote" ? "fetched" : "in_step", detail: null };
      }
      return { file_id: id, state: "failed", detail: after?.fetch_state === "failed" ? `no connected ${THIS_HOST} has this file` : `not fetched (${action})` };
    });
  }

  /**
   * Opening a file (files-api `beforeRead`): when `absolute` is a synced file whose manifest version
   * is not on this Mac yet (a large file, or a fetch that failed), fetch it now. Waits at most
   * OPEN_FETCH_WAIT_MS; a fetch still running then finishes in the background. Never throws.
   */
  async ensureLocal(absolute: string): Promise<void> {
    if (this.#closed || !this.#o.enabled()) return;
    const prefix = `${this.#o.support}/`;
    if (!absolute.startsWith(prefix)) return;
    try {
      const located = this.#locatePath(await this.#loadOwners(), absolute.slice(prefix.length));
      if (located === null) return;
      const row = await this.#o.storage.query<FileRow | null>("sync_files.get", { id: located.id });
      if (row === null || row.deleted === 1 || (row.has_local === 1 && row.synced_sha256 === row.sha256 && row.fetch_state === null)) return;
      const fetching = this.fetchNow(located.id).catch(() => null);
      await Promise.race([fetching, new Promise((resolve) => setTimeout(resolve, OPEN_FETCH_WAIT_MS).unref())]);
    } catch (error) {
      this.#trace("sync.files.open_fetch_failed", { message: errText(error) });
    }
  }

  /** `sync.blob.get`: one chunk of content this host holds. */
  blobChunk(sha256: string, offset: number, length: number): Promise<BlobChunk> {
    return this.#source.chunk(sha256, offset, length);
  }
}
