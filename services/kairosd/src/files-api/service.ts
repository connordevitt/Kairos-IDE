// The Files group in kairosd (draft M17, docs/modules/m17-files.md; master plan M17 and P7):
// `file.list`, `file.read`, `file.stat` and `file.save` over four root kinds, and (KAI-156 lane D)
// `file.outputs.*` with a task's outputs/ folder as the root (outputs.ts). Roots resolve from
// storage on every request, so a trashed workspace or a deleted task stops answering at once.
//
// - Reads never write. `file.stat`, viewer reads, and paging through full and plain files use
//   small caches keyed by inode and validated by size, mtime and ctime; `file.save` always
//   hashes fresh. Every open is confirmed after the fact (paths.ts `confirmOpened`), and a save
//   re-resolves its target under the path lock and confirms its folder before the rename.
// - Responses stay under the KSP control-body cap: list by encoded bytes, read by window.
// - `file.save` is an M4 section 7 Mutation: replay first, then the effect, then the receipt.
//   The write is temp file, fsync, rename (or link for a new file, so a racing create loses
//   cleanly), then a directory fsync. The disk revision is checked before the temp file is
//   written and again just before the rename, as M6 section 4.3 step 7 does for scope files.
import { createHash, randomBytes } from "node:crypto";
import { constants, type Dirent, type Stats } from "node:fs";
import { link, lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PROJECT_ID_PATTERN as ID_PATTERN } from "@kairos/context";
import { isAppProject } from "@kairos/domain/project-rules";
import { inputHash, kspError, KSP_LIMITS, type KspErr, type Role } from "@kairos/ksp/ksp";
import type { Git } from "@kairos/git";
import { STORAGE_CODES, UUID_V7, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith, KspFailure } from "../ksp/handlers.js";
import {
  diskRevision,
  encodeForSave,
  eolOf,
  hasBom,
  hasLongLines,
  isBinary,
  isUtf8,
  PLAIN_MAX_BYTES,
  READ_WINDOW_MAX,
  tierOf,
  windowText,
  BINARY_SNIFF_BYTES,
  BYTES_FILE_MAX,
  BYTES_PAGE_MAX,
  mediaTypeOf,
  type Encoding,
  type Eol,
  type Window,
} from "./content.js";
import { confirmDirectory, confirmOpened, isGitName, normalizePath, resolveInside } from "./paths.js";
import { createDiffService, type DiffGit } from "./diff.js";
import { createRepoStatus } from "./repo-status.js";
import { isOpenable, listOutputs, openWithSystem, OUTPUTS_DIR, outputsFolder, type OpenPath } from "./outputs.js";
import { hasGitSegment, matchBestRoot, parseLinkPath, type CandidateRoot } from "./resolve.js";
import { FILES_ALL_ROOTS_QUERY, FILES_RECEIPT_QUERY, FILES_RECORD_COMMAND, FILES_ROOT_QUERY, type AllRootsRow, type RootRow } from "./store.js";

/** `file.list` returns at most this many entries, then `truncated: true`. */
export const LIST_MAX_ENTRIES = 5_000;
/**
 * ...and at most this many bytes of encoded body, because a KSP control body is at most 262,144
 * bytes (M4 section 8.1) and a bigger frame closes the connection. Long names reach this first.
 */
export const LIST_MAX_BYTES = 240_000;
/** The response's own fields and the envelope, counted before the first entry. */
const LIST_FRAME_OVERHEAD = 512;
const LIST_STAT_BATCH = 64;
/** A temp name longer than this falls back to a short one (NAME_MAX is 255 bytes on APFS). */
const TEMP_NAME_MAX = 255;
/** `file.stat` takes at most this many paths (the schema's maxItems). */
export const STAT_MAX_PATHS = 64;
const HASH_CACHE_ENTRIES = 512;
const REPO_FILES_BUDGET = 120_000;
const NEW_FILE_MODE = { workspace: 0o644, task: 0o600, project: 0o600, repository: 0o644 } as const;

export type RootKind = "workspace" | "task" | "project" | "repository";
/**
 * `baseOid` is the workspace's recorded base commit (lane 9 `file.diff`); absent for other kinds.
 * `integrationRef` is a repository root's main branch (KAI-241 `file.repo_status`).
 */
export type ResolvedRoot = { kind: RootKind; path: string; readOnly: boolean; baseOid?: string | null; integrationRef?: string };

export interface RootResolver {
  /** The root's directory, already a realpath, or a KSP failure (E_NOT_FOUND, E_WORKSPACE_UNAVAILABLE, E_PATH_SYMLINK). */
  resolve(root: Record<string, unknown>): Promise<ResolvedRoot>;
  /** KAI-338: lists every local root realpath for `file.resolve` fallback matching; optional for test resolvers. */
  listAll?(): Promise<CandidateRoot[]>;
}

export interface FilesStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

export interface FilesService {
  list(body: Record<string, unknown>): Promise<object>;
  read(body: Record<string, unknown>): Promise<object>;
  stat(body: Record<string, unknown>): Promise<object>;
  save(body: Record<string, unknown>, role: Role): Promise<object>;
  /** KAI-122 lane H: `file.read_bytes`, one base64 page of any file (images, PDF) up to BYTES_FILE_MAX. */
  readBytes(body: Record<string, unknown>): Promise<object>;
  /** KAI-091 lane 9: `file.diff` (diff.ts). */
  diff(body: Record<string, unknown>): Promise<object>;
  /** KAI-241: `file.repo_status`, the main branch against origin (repo-status.ts). */
  repoStatus(body: Record<string, unknown>): Promise<object>;
  /** KAI-156 lane D: `file.outputs.list`, the task's outputs/ folder, newest first (outputs.ts). */
  outputsList(body: Record<string, unknown>): Promise<object>;
  /** KAI-156 lane D: `file.outputs.read`, `file.read` with outputs/ as the root. */
  outputsRead(body: Record<string, unknown>): Promise<object>;
  /** KAI-156 lane D: `file.outputs.open`, reveal in Finder or open in the default app (receipted). */
  outputsOpen(body: Record<string, unknown>, role: Role): Promise<object>;
  /** KAI-338: `file.resolve`, maps a chat file link to a Kairos FileRoot or outside-root path (read-only). */
  resolve(body: Record<string, unknown>): Promise<object>;
  /** KAI-338: `file.open`, reveal in Finder or open a safe file in its default app (receipted). */
  openFile(body: Record<string, unknown>, role: Role): Promise<object>;
}

type Trace = (event: string, fields: object) => void;

export interface FilesOptions {
  resolver: RootResolver;
  storage: FilesStorage;
  trace: Trace;
  now?: () => number;
  /** Test seam: runs after the temp file is flushed and before the second revision check. */
  beforeRename?: (absolutePath: string) => Promise<void>;
  /** Test seam: lowers the list byte budget (default LIST_MAX_BYTES) so the entry cap can be reached. */
  listMaxBytes?: number;
  /** Test seam: runs after a read resolved its path and before it opens the file. */
  afterResolve?: (absolutePath: string) => Promise<void>;
  /**
   * KAI-193 L3 (M21 section 7): runs before a read resolves its path, with the absolute path it names.
   * File sync fetches a large synced file here the first time someone opens it. It never throws.
   */
  beforeRead?: (absolutePath: string) => Promise<void>;
  /** KAI-091 lane 9: the Git reads `file.diff` runs (diff.ts `cliDiffGit`); absent answers E_GIT_UNSUPPORTED. */
  git?: DiffGit | null;
  /** KAI-241: the Git runner `file.repo_status` reads and fetches with; absent answers E_GIT_UNSUPPORTED. */
  repoGit?: Git | null;
  /** KAI-156 lane D: how `file.outputs.open` runs /usr/bin/open (default: execFile, no shell). Tests pass a recorder. */
  openPath?: OpenPath;
}

const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));
const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const mtimeOf = (stat: Stats): number => Math.max(0, Math.floor(stat.mtimeMs));

/** Resolves FileRoot rows from storage: `<support>/tasks/<KEY>` and `<support>/projects/<id>` (M6 section 8), worktrees (M9). */
export function storageRootResolver(storage: Pick<FilesStorage, "query">, options: { support: string; machineId: string | null }): RootResolver {
  /** A context folder: neither `tasks`/`projects` nor the owner's folder may be a symlink (M6 section 4.3 step 2). */
  async function contextFolder(parent: string, id: string): Promise<string> {
    for (const rel of [parent, join(parent, id)]) {
      let info: Stats;
      try {
        info = await lstat(join(options.support, rel));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return notFound(`the context folder ${parent}/${id} does not exist`, { reason: "root_missing" });
        throw error;
      }
      if (info.isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", `the context folder ${rel} is a symlink`, { path: rel }));
    }
    return join(options.support, parent, id);
  }
  async function userFolder(): Promise<string> {
    let info: Stats;
    try {
      info = await lstat(join(options.support, "user"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return notFound("the context folder user does not exist", { reason: "root_missing" });
      throw error;
    }
    if (info.isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", "the context folder user is a symlink", { path: "user" }));
    return join(options.support, "user");
  }
  return {
    async resolve(root) {
      const kind = root["kind"];
      const query = kind === "workspace" ? { kind, agent_id: root["agent_id"] }
        : kind === "task" ? { kind, task_id: root["task_id"] }
        : kind === "project" ? { kind, project_id: root["project_id"] }
        : kind === "repository" ? { kind, project_id: root["project_id"], machine_id: options.machineId }
        : null;
      if (query === null) return invalid("root.kind is not workspace, task, project, or repository");
      let row: RootRow | null;
      try {
        row = await storage.query<RootRow | null>(FILES_ROOT_QUERY, query);
      } catch (error) {
        return storageFailure(error);
      }
      let path: string;
      let primary = false;
      let baseOid: string | null | undefined;
      let integrationRef: string | undefined;
      if (row?.kind === "workspace") {
        if (!row.agent) return notFound("no agent with that agent_id", { root_kind: "workspace" });
        if (row.workspace === null) return notFound("that agent has no workspace", { root_kind: "workspace", reason: "no_workspace" });
        if (row.workspace.state !== "ready") return failWith(kspError("E_WORKSPACE_UNAVAILABLE", `the agent's workspace is ${row.workspace.state}`, { workspace_id: row.workspace.id, state: row.workspace.state }));
        if (options.machineId !== null && row.workspace.machine_id !== options.machineId) {
          return failWith(kspError("E_WORKSPACE_UNAVAILABLE", "the agent's workspace is on another machine", { workspace_id: row.workspace.id, reason: "other_machine" }));
        }
        path = row.workspace.immutable_path;
        baseOid = row.workspace.base_oid ?? null;
        // An agent assigned the primary checkout reads it like the repository root: never written.
        primary = row.workspace.kind === "primary";
      } else if (row?.kind === "task") {
        if (row.task === null) return notFound("no task with that task_id", { root_kind: "task" });
        if (!ID_PATTERN.test(row.task.key)) return notFound("the task's key is not a safe folder name", { root_kind: "task", reason: "root_missing" });
        path = await contextFolder("tasks", row.task.key);
      } else if (row?.kind === "project") {
        if (row.project === null) return notFound("no project with that project_id", { root_kind: "project" });
        // KAI-187: All's project folder is the user scope (<support>/user), so its data.md is the
        // user-preference file every agent's launch context already reads.
        path = isAppProject(row.project.id) ? await userFolder() : await contextFolder("projects", row.project.id);
      } else if (row?.kind === "repository") {
        if (row.project === null) return notFound("no project with that project_id", { root_kind: "repository" });
        if (row.repository === null) return notFound("that project has no repository on this machine", { root_kind: "repository", reason: "no_repository" });
        path = row.repository.primary_path;
        integrationRef = row.repository.integration_ref;
      } else {
        return invalid("root could not be resolved");
      }
      let real: string;
      try {
        real = await realpath(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return notFound("the root directory does not exist", { root_kind: kind, reason: "root_missing" });
        throw error;
      }
      const info = await lstat(real);
      if (!info.isDirectory()) return notFound("the root is not a directory", { root_kind: kind, reason: "root_missing" });
      const resolved: ResolvedRoot = { kind: kind as RootKind, path: real, readOnly: kind === "repository" || primary };
      if (baseOid !== undefined) resolved.baseOid = baseOid;
      if (integrationRef !== undefined) resolved.integrationRef = integrationRef;
      return resolved;
    },
    async listAll() {
      let rows: AllRootsRow;
      try {
        rows = await storage.query<AllRootsRow>(FILES_ALL_ROOTS_QUERY, { machine_id: options.machineId });
      } catch {
        return [];
      }
      const candidates: CandidateRoot[] = [];
      const add = async (root: CandidateRoot["root"], rawPath: string, priority: number) => {
        try {
          const realPath = await realpath(rawPath);
          candidates.push({ root, realPath, priority });
        } catch {
          // Missing or inaccessible roots simply cannot match a link.
        }
      };
      for (const w of rows.workspaces) await add({ kind: "workspace", agent_id: w.agent_id }, w.immutable_path, 10);
      for (const t of rows.tasks) {
        if (ID_PATTERN.test(t.key)) await add({ kind: "task", task_id: t.task_id }, join(options.support, "tasks", t.key), 11);
      }
      for (const p of rows.projects) {
        await add({ kind: "project", project_id: p.project_id }, isAppProject(p.project_id) ? join(options.support, "user") : join(options.support, "projects", p.project_id), 12);
      }
      for (const r of rows.repositories) await add({ kind: "repository", project_id: r.project_id }, r.primary_path, 13);
      return candidates;
    },
  };
}

function storageFailure(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  const entry = e.code === undefined ? undefined : STORAGE_CODES[e.code as keyof typeof STORAGE_CODES];
  if (entry) return failWith(kspError(entry.ksp, e.message ?? "storage refused the files command", e.details));
  throw error;
}

function ioFailure(error: unknown, what: string): never {
  if (error instanceof KspFailure) throw error;
  const e = error as NodeJS.ErrnoException;
  if (e.code === "EISDIR") return invalid(`${what}: the path is a directory`);
  return failWith(kspError("E_IO", `${what}: ${e.code ?? e.message}`, e.code === undefined ? undefined : { errno: e.code }));
}

/** Opens a resolved real path for reading and confirms it is still the file resolution found. */
async function openChecked(path: string, display: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
    await confirmOpened(path, stat, display);
    return { handle, stat };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Reads a whole regular file. Null when it is gone; `tooLarge` (unread) when it exceeds `maxBytes`. */
async function readFileAt(path: string, display: string, maxBytes = Infinity): Promise<{ bytes: Buffer; stat: Stats } | { tooLarge: true; stat: Stats } | null> {
  let opened;
  try {
    opened = await openChecked(path, display);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    if (opened.stat.size > maxBytes) return { tooLarge: true, stat: opened.stat };
    return { bytes: await opened.handle.readFile(), stat: opened.stat };
  } finally {
    await opened.handle.close();
  }
}

/** Reads `length` bytes at `position`, or fewer at the end of the file. */
async function readRange(path: string, position: number, length: number, display: string): Promise<{ bytes: Buffer; size: number; stat: Stats }> {
  const { handle, stat } = await openChecked(path, display);
  try {
    const buffer = Buffer.alloc(Math.max(0, Math.min(length, stat.size - position)));
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return { bytes: buffer.subarray(0, filled), size: stat.size, stat };
  } finally {
    await handle.close();
  }
}

/** SHA-256 of a whole file, streamed. */
async function hashFile(path: string, display: string): Promise<string> {
  const hash = createHash("sha256");
  const { handle } = await openChecked(path, display);
  try {
    for await (const chunk of handle.createReadStream({ highWaterMark: 1024 * 1024, autoClose: false })) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return `sha256:${hash.digest("hex")}`;
}

// One collator for every sort: localeCompare with options builds a new one per call, which held
// the event loop for seconds on a 5,000-entry folder.
const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });
const byName = (a: string, b: string): number => collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** A temp file beside the target; a name near NAME_MAX falls back to a short one. */
function tempName(name: string): string {
  const suffix = `.kairos-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const full = `.${name}${suffix}`;
  return Buffer.byteLength(full) <= TEMP_NAME_MAX ? full : suffix;
}

/** APFS and HFS+ are case-insensitive by default, so `A.md` and `a.md` share one lock there. */
const lockKey = (path: string): string => (process.platform === "darwin" || process.platform === "win32" ? path.toLowerCase() : path);

type Facts = { size: number; binary: boolean; utf8: boolean; revision: string; encoding: Encoding; eol: Eol; long_lines: boolean };
const identity = (stat: Stats): string => `${stat.dev}:${stat.ino}`;
const version = (stat: Stats): string => `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > HASH_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
}

export function createFilesService(options: FilesOptions): FilesService {
  const { resolver, storage, trace } = options;
  const now = options.now ?? Date.now;
  const listMaxBytes = options.listMaxBytes ?? LIST_MAX_BYTES;

  const analysisCache = new Map<string, { key: string; facts: Facts }>();
  const hashCache = new Map<string, { key: string; revision: string }>();
  async function cachedRevision(path: string, stat: Stats, display: string): Promise<string> {
    const id = `${stat.dev}:${stat.ino}`;
    const key = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    const hit = hashCache.get(id);
    if (hit?.key === key) {
      hashCache.delete(id);
      hashCache.set(id, hit);
      return hit.revision;
    }
    const revision = await hashFile(path, display);
    hashCache.set(id, { key, revision });
    if (hashCache.size > HASH_CACHE_ENTRIES) hashCache.delete(hashCache.keys().next().value!);
    return revision;
  }

  // One save per real target path at a time; a concurrent save waits, then sees the new revision.
  const pathLocks = new Map<string, Promise<void>>();
  async function withLock<T>(map: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
    const previous = map.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    map.set(key, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (map.get(key) === next) map.delete(key);
    }
  }
  const commandLocks = new Map<string, Promise<void>>();

  type ReceiptRow = { command_type: string; input_hash: string; result_json: string; committed_at: number };
  const receiptRow = (id: string) => storage.query<ReceiptRow | null>(FILES_RECEIPT_QUERY, { command_id: id });
  function answer(row: ReceiptRow, meta: CommandMeta, replayed: boolean): object {
    if (row.command_type !== meta.command_type || row.input_hash !== meta.input_hash) {
      return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request", { committed_at: new Date(row.committed_at).toISOString() }));
    }
    return {
      ...(JSON.parse(row.result_json) as Record<string, unknown>),
      receipt: { command_id: meta.command_id, type: meta.command_type, input_hash: meta.input_hash, committed_at: new Date(row.committed_at).toISOString(), replayed },
    };
  }

  /** M4 section 7: replay first, then the effect, then the receipt commit (the Context group's pattern). */
  async function mutation(type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, effect: () => Promise<object>): Promise<object> {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || !UUID_V7.test(commandId)) return invalid("command_id must be a lowercase UUIDv7");
    const body = Object.fromEntries(fields.map((field) => [field, raw[field]]));
    const meta: CommandMeta = { command_id: commandId, command_type: type, input_hash: inputHash(body), client_role: role };
    return withLock(commandLocks, commandId, async () => {
      try {
        const prior = await receiptRow(commandId);
        if (prior !== null) return answer(prior, meta, true);
        const minted = Number.parseInt(commandId.slice(0, 8) + commandId.slice(9, 13), 16);
        const at = now();
        if (minted > at + 24 * 3_600_000) return invalid("command_id is more than 24 hours in the future");
        if (at - minted > KSP_LIMITS.command_id_max_age_ms) return failWith(kspError("E_COMMAND_EXPIRED", "command_id expired without a receipt"));
        const result = await effect();
        let outcome: CommandOutcome;
        try {
          outcome = await storage.command(FILES_RECORD_COMMAND, { result }, meta);
        } catch (error) {
          if ((error as { code?: string }).code !== "S_CONFLICT") throw error;
          const committed = await receiptRow(commandId);
          if (committed !== null) return answer(committed, meta, true);
          throw error;
        }
        if (!("result" in outcome)) throw new Error("a files command must commit an ordinary receipt");
        const row = await receiptRow(commandId);
        if (row === null) throw new Error("files command committed without its receipt");
        return answer(row, meta, outcome.replayed);
      } catch (error) {
        return storageFailure(error);
      }
    });
  }

  async function resolveRoot(body: Record<string, unknown>): Promise<ResolvedRoot> {
    const root = body["root"];
    if (typeof root !== "object" || root === null || Array.isArray(root)) return invalid("root must be an object");
    return resolver.resolve(root as Record<string, unknown>);
  }

  const diffService = createDiffService({ resolver, git: options.git ?? null });
  // KAI-241: its changed files share one KSP body with three commit lists, so they get half the list budget.
  const checkoutDiff = createDiffService({ resolver, git: options.git ?? null, bodyBudget: REPO_FILES_BUDGET });
  const repoStatus = createRepoStatus({ resolver, git: options.repoGit ?? null, uncommitted: (path) => checkoutDiff.uncommitted(path) });
  const openPath = options.openPath ?? openWithSystem;

  /** KAI-156 lane D: the task's outputs/ folder as a root of its own, or null when it does not exist yet. */
  async function outputsRoot(body: Record<string, unknown>): Promise<ResolvedRoot | null> {
    let task: ResolvedRoot;
    try {
      task = await resolver.resolve({ kind: "task", task_id: body["task_id"] });
    } catch (error) {
      // A known task whose context folder is not made yet has no outputs either; an unknown task stays E_NOT_FOUND.
      if (error instanceof KspFailure && error.error.code === "E_NOT_FOUND" && error.error.details?.["reason"] === "root_missing") return null;
      throw error;
    }
    let path: string | null;
    try {
      path = await outputsFolder(task.path);
    } catch (error) {
      return ioFailure(error, `the task's ${OUTPUTS_DIR} folder could not be read`);
    }
    return path === null ? null : { kind: "task", path, readOnly: true };
  }
  const outputsMissing = (): never => notFound(`the task has no ${OUTPUTS_DIR} folder yet`, { reason: "outputs_missing" });

  async function readIn(root: ResolvedRoot, body: Record<string, unknown>): Promise<object> {
    const segments = normalizePath(String(body["path"] ?? ""));
    const display = segments.join("/");
    if (segments.length > 0) await options.beforeRead?.(join(root.path, ...segments)).catch(() => {});
    const found = await resolveInside(root.path, segments, display);
    if (!found.exists) return notFound(`"${display}" does not exist`, { path: display });
    if (!found.stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
    await options.afterResolve?.(found.real);
    const offset = typeof body["offset"] === "number" ? body["offset"] : 0;
    const length = Math.min(typeof body["length"] === "number" ? body["length"] : READ_WINDOW_MAX, READ_WINDOW_MAX);
    try {
      if (found.stat.size <= PLAIN_MAX_BYTES) {
        // Full and plain: the whole file's facts, cached by identity so paging a 16 MiB file
        // reads and scans it once, then only each window.
        let cached = analysisCache.get(identity(found.stat));
        let facts: Facts | null = null;
        let window: Window = { text: "", offset: 0, length: 0 };
        let mtime = mtimeOf(found.stat);
        if (cached?.key === version(found.stat)) {
          const start = Math.max(0, Math.min(offset, found.stat.size) - 3);
          const range = await readRange(found.real, start, Math.min(offset, found.stat.size) - start + length + 4, display);
          if (version(range.stat) === cached.key) {
            facts = cached.facts;
            if (!facts.binary) window = windowText(range.bytes, start, offset, length, facts.utf8, start + range.bytes.length >= range.size);
            mtime = mtimeOf(range.stat);
          } else {
            cached = undefined; // Changed since the stat: read it whole below.
          }
        }
        if (facts === null) {
          const file = await readFileAt(found.real, display);
          if (file === null || "tooLarge" in file) return notFound(`"${display}" does not exist`, { path: display });
          const { bytes } = file;
          const binary = isBinary(bytes);
          const utf8 = !binary && isUtf8(bytes);
          facts = {
            size: bytes.length, binary, utf8, revision: diskRevision(bytes),
            encoding: binary || !utf8 ? "other" : hasBom(bytes) ? "utf-8-bom" : "utf-8",
            eol: binary ? "none" : eolOf(bytes), long_lines: binary ? false : hasLongLines(bytes),
          };
          remember(analysisCache, identity(file.stat), { key: version(file.stat), facts });
          if (!binary) window = windowText(bytes, 0, offset, length, utf8);
          mtime = mtimeOf(file.stat);
        }
        const base = { path: display, tier: tierOf(facts.size, facts.binary), encoding: facts.encoding, bytes: facts.size, disk_revision: facts.revision, mtime_ms: mtime };
        if (facts.binary) return { ...base, eol: "none", text: null, truncated: false, long_lines: false, offset: 0, length: 0 };
        return { ...base, ...windowFields(window, facts.size), eol: facts.eol, long_lines: facts.long_lines };
      }
      // Viewer tier: hash the whole file, read only the window (plus 3 bytes before and 4 after to align).
      const head = await readRange(found.real, 0, BINARY_SNIFF_BYTES, display);
      const revision = await cachedRevision(found.real, found.stat, display);
      const base = { path: display, bytes: head.size, disk_revision: revision, mtime_ms: mtimeOf(head.stat) };
      if (isBinary(head.bytes)) return { ...base, tier: "binary", encoding: "other", eol: "none", text: null, truncated: false, long_lines: false, offset: 0, length: 0 };
      const start = Math.max(0, Math.min(offset, head.size) - 3);
      const range = await readRange(found.real, start, Math.min(offset, head.size) - start + length + 4, display);
      const eof = start + range.bytes.length >= range.size;
      let window: Window;
      let encoding: Encoding;
      try {
        window = windowText(range.bytes, start, offset, length, true, eof);
        encoding = hasBom(head.bytes) ? "utf-8-bom" : "utf-8";
      } catch {
        window = windowText(range.bytes, start, offset, length, false, eof);
        encoding = "other";
      }
      const covered = range.bytes.subarray(window.offset - start, window.offset - start + window.length);
      return { ...base, tier: "viewer", encoding, ...windowFields(window, head.size), eol: eolOf(covered), long_lines: hasLongLines(covered) };
    } catch (error) {
      return ioFailure(error, `"${display}" could not be read`);
    }
  }

  return {
    diff: (body) => diffService.diff(body),
    repoStatus: (body) => repoStatus(body),
    async list(body) {
      const root = await resolveRoot(body);
      const segments = normalizePath(String(body["path"] ?? ""), { allowRoot: true });
      const display = segments.join("/");
      const depth = typeof body["depth"] === "number" ? body["depth"] : 1;
      const found = await resolveInside(root.path, segments, display);
      if (!found.exists) return notFound(`"${display}" does not exist`, { path: display });
      if (!found.stat.isDirectory()) return invalid(`"${display}" is not a directory`, { path: display });
      const entries: object[] = [];
      let bytes = LIST_FRAME_OVERHEAD + Buffer.byteLength(JSON.stringify(display));
      let truncated = false;
      async function walk(dir: string, prefix: string, level: number): Promise<void> {
        let dirents: Dirent[];
        try {
          dirents = (await readdir(dir, { withFileTypes: true })).filter((entry) => !isGitName(entry.name));
        } catch (error) {
          if (level > 1 && (error as NodeJS.ErrnoException).code === "ENOENT") return; // Removed while listing.
          return ioFailure(error, `"${prefix || "."}" could not be listed`);
        }
        const rows = dirents.map((entry) => ({ name: entry.name, kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "dir" : "file" }) as const);
        rows.sort((a, b) => (a.kind === "dir") === (b.kind === "dir") ? byName(a.name, b.name) : a.kind === "dir" ? -1 : 1);
        // Sizes and mtimes are read only for entries that can still be returned, 64 at a time.
        for (let at = 0; at < rows.length; at += LIST_STAT_BATCH) {
          const batch = rows.slice(at, at + LIST_STAT_BATCH);
          const stats = await Promise.all(batch.map((row) => lstat(join(dir, row.name)).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          })));
          for (const [index, row] of batch.entries()) {
            const stat = stats[index];
            if (stat === null || stat === undefined) continue;
            const path = prefix === "" ? row.name : `${prefix}/${row.name}`;
            const entry = { name: row.name, path, kind: row.kind, size: row.kind === "dir" ? null : stat.size, mtime_ms: mtimeOf(stat) };
            const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
            if (entries.length >= LIST_MAX_ENTRIES || bytes + size > listMaxBytes) {
              truncated = true;
              return;
            }
            entries.push(entry);
            bytes += size;
            if (row.kind === "dir" && level < depth) {
              await walk(join(dir, row.name), path, level + 1);
              if (truncated) return;
            }
          }
        }
      }
      await walk(found.real, display, 1);
      return { path: display, entries, truncated };
    },

    async read(body) {
      return readIn(await resolveRoot(body), body);
    },

    async outputsList(body) {
      const root = await outputsRoot(body);
      if (root === null) return { exists: false, entries: [], truncated: false };
      try {
        return { exists: true, ...(await listOutputs(root.path, { maxEntries: LIST_MAX_ENTRIES, maxBytes: listMaxBytes - LIST_FRAME_OVERHEAD })) };
      } catch (error) {
        return ioFailure(error, `the task's ${OUTPUTS_DIR} folder could not be listed`);
      }
    },

    async outputsRead(body) {
      const root = await outputsRoot(body);
      if (root === null) return outputsMissing();
      return readIn(root, body);
    },

    async outputsOpen(raw, role) {
      return mutation("file.outputs.open", raw, ["task_id", "path", "action"], role, async () => {
        const action = raw["action"];
        if (action !== "reveal" && action !== "open") return invalid("action must be reveal or open");
        const root = await outputsRoot(raw);
        if (root === null) return outputsMissing();
        // The empty path names outputs/ itself, which only reveal takes.
        const segments = normalizePath(String(raw["path"] ?? ""), { allowRoot: action === "reveal" });
        const display = segments.join("/");
        const found = await resolveInside(root.path, segments, display);
        if (!found.exists) return notFound(`"${display}" does not exist`, { path: display });
        if (action === "open") {
          if (!found.stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
          // Both names count: a symlink named notes.md inside outputs/ may point at run.command, and open follows it.
          if (!isOpenable(segments.at(-1) ?? "") || !isOpenable(basename(found.real))) return invalid(`"${display}" is not a document or media type Kairos opens; reveal it in Finder instead`, { path: display, reason: "not_openable" });
        } else if (!found.stat.isFile() && !found.stat.isDirectory()) {
          return invalid(`"${display}" is not a file or folder`, { path: display });
        }
        try {
          await openPath(action === "reveal" ? ["-R", found.real] : [found.real]);
        } catch (error) {
          return failWith(kspError("E_IO", `${process.platform === "darwin" ? "/usr/bin/open" : "The desktop"} could not ${action} "${display}": ${(error as Error).message}`, { path: display }));
        }
        trace("files.outputs_opened", { action, depth: segments.length });
        return { path: display, action };
      });
    },

    async resolve(body) {
      const rawPath = body["path"];
      if (typeof rawPath !== "string") return invalid("path must be a string");
      const parsed = parseLinkPath(rawPath);
      if (parsed.kind === "invalid") return { status: "missing", reason: parsed.reason };
      const ctx = typeof body["context"] === "object" && body["context"] !== null && !Array.isArray(body["context"])
        ? (body["context"] as Record<string, unknown>) : {};
      const contextRoots: { root: CandidateRoot["root"]; priority: number }[] = [];
      if (typeof ctx["agent_id"] === "string" && UUID_V7.test(ctx["agent_id"])) {
        contextRoots.push({ root: { kind: "workspace", agent_id: ctx["agent_id"] }, priority: 0 });
      }
      if (typeof ctx["task_id"] === "string" && UUID_V7.test(ctx["task_id"])) {
        contextRoots.push({ root: { kind: "task", task_id: ctx["task_id"] }, priority: 1 });
      }
      if (typeof ctx["project_id"] === "string" && UUID_V7.test(ctx["project_id"])) {
        contextRoots.push({ root: { kind: "project", project_id: ctx["project_id"] }, priority: 2 });
        contextRoots.push({ root: { kind: "repository", project_id: ctx["project_id"] }, priority: 3 });
      }

      if (parsed.kind === "relative") {
        let segments: string[];
        try {
          segments = normalizePath(parsed.path);
        } catch (error) {
          if (error instanceof KspFailure) {
            return { status: "missing", reason: error.error.details?.["rule"] === "git" ? "git" : "invalid" };
          }
          throw error;
        }
        const display = segments.join("/");
        let refused: "symlink" | "git" | null = null;
        for (const candidate of contextRoots) {
          let resolvedRoot: ResolvedRoot;
          try {
            resolvedRoot = await resolver.resolve(candidate.root);
          } catch (error) {
            if (error instanceof KspFailure) continue;
            throw error;
          }
          try {
            const found = await resolveInside(resolvedRoot.path, segments, display);
            if (!found.exists) continue;
            const name = segments.at(-1) ?? basename(found.real);
            if (found.stat.isFile()) {
              return { status: "root", root: candidate.root, path: display, name, openable: isOpenable(name) && isOpenable(basename(found.real)) };
            }
            if (found.stat.isDirectory()) {
              return { status: "root_dir", root: candidate.root, path: display, name };
            }
          } catch (error) {
            if (error instanceof KspFailure) {
              if (error.error.code === "E_PATH_SYMLINK") refused ??= "symlink";
              else if (error.error.details?.["rule"] === "git") refused ??= "git";
              continue;
            }
            throw error;
          }
        }
        return { status: "missing", reason: refused ?? "not_found" };
      }

      // Absolute path: resolve realpath first so symlinks and /var -> /private/var match canonically.
      let info: Stats;
      try {
        info = await lstat(parsed.path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing", reason: "not_found" };
        return ioFailure(error, `"${parsed.path}" could not be checked`);
      }
      let real: string;
      let realStat: Stats;
      try {
        real = await realpath(parsed.path);
        realStat = await lstat(real);
      } catch (error) {
        if (info.isSymbolicLink()) return { status: "missing", reason: "symlink" };
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing", reason: "not_found" };
        return ioFailure(error, `"${parsed.path}" could not be checked`);
      }
      if (hasGitSegment(real)) return { status: "missing", reason: "git" };

      const candidates: CandidateRoot[] = [];
      for (const candidate of contextRoots) {
        try {
          const resolvedRoot = await resolver.resolve(candidate.root);
          candidates.push({ root: candidate.root, realPath: resolvedRoot.path, priority: candidate.priority });
        } catch (error) {
          if (!(error instanceof KspFailure)) throw error;
        }
      }
      let matched = matchBestRoot(candidates, real);
      if (matched === null && resolver.listAll !== undefined) {
        matched = matchBestRoot(await resolver.listAll(), real);
      }
      if (matched !== null && matched.path !== "") {
        const name = basename(parsed.path) || basename(real);
        if (realStat.isFile()) {
          return { status: "root", root: matched.root, path: matched.path, name, openable: isOpenable(name) && isOpenable(basename(real)) };
        }
        if (realStat.isDirectory()) {
          return { status: "root_dir", root: matched.root, path: matched.path, name };
        }
      } else if (matched !== null && matched.path === "" && realStat.isDirectory()) {
        return { status: "root_dir", root: matched.root, path: "", name: basename(real) };
      }

      const name = basename(parsed.path) || basename(real);
      if (realStat.isFile()) {
        return { status: "outside", abs_path: real, name, openable: isOpenable(name) && isOpenable(basename(real)) };
      }
      if (realStat.isDirectory()) {
        return { status: "outside_dir", abs_path: real, name };
      }
      return { status: "missing", reason: "not_found" };
    },

    async openFile(raw, role) {
      const hasRoot = raw["root"] !== undefined;
      const hasAbs = raw["abs_path"] !== undefined;
      if (hasRoot === hasAbs) return invalid("provide exactly one of root+path or abs_path");
      const fields = hasRoot ? ["root", "path", "action"] : ["abs_path", "action"];
      return mutation("file.open", raw, fields, role, async () => {
        const action = raw["action"];
        if (action !== "reveal" && action !== "open") return invalid("action must be reveal or open");
        let display: string;
        let requestedName: string;
        let real: string;
        let stat: Stats;
        if (hasRoot) {
          const root = await resolveRoot(raw);
          const segments = normalizePath(String(raw["path"] ?? ""));
          display = segments.join("/");
          requestedName = segments.at(-1) ?? "";
          const found = await resolveInside(root.path, segments, display);
          if (!found.exists) return notFound(`"${display}" does not exist`, { path: display });
          real = found.real;
          stat = found.stat;
        } else {
          const absRaw = raw["abs_path"];
          if (typeof absRaw !== "string" || !absRaw.startsWith("/") || absRaw.includes("\0") || absRaw.includes("\\")) {
            return failWith(kspError("E_PATH_TRAVERSAL", "abs_path must be an absolute / path without NUL or backslash", { rule: "absolute" }));
          }
          if (hasGitSegment(absRaw)) {
            return failWith(kspError("E_PATH_TRAVERSAL", ".git is never opened or revealed", { rule: "git" }));
          }
          let info: Stats;
          try {
            info = await lstat(absRaw);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR") return notFound(`"${absRaw}" does not exist`, { path: absRaw });
            return ioFailure(error, `"${absRaw}" could not be checked`);
          }
          try {
            real = await realpath(absRaw);
            stat = await lstat(real);
          } catch (error) {
            if (info.isSymbolicLink()) return failWith(kspError("E_PATH_SYMLINK", `"${absRaw}" is a symlink whose target does not exist`, { path: absRaw }));
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT" || code === "ENOTDIR") return notFound(`"${absRaw}" does not exist`, { path: absRaw });
            return ioFailure(error, `"${absRaw}" could not be checked`);
          }
          if (hasGitSegment(real)) return failWith(kspError("E_PATH_TRAVERSAL", ".git is never opened or revealed", { rule: "git" }));
          display = real;
          requestedName = basename(absRaw);
        }
        if (action === "open") {
          if (!stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
          if (!isOpenable(requestedName) || !isOpenable(basename(real))) {
            return invalid(`"${display}" is not a document or media type Kairos opens; reveal it in Finder instead`, { path: display, reason: "not_openable" });
          }
        } else if (!stat.isFile() && !stat.isDirectory()) {
          return invalid(`"${display}" is not a file or folder`, { path: display });
        }
        try {
          await openPath(action === "reveal" ? ["-R", real] : [real]);
        } catch (error) {
          return failWith(kspError("E_IO", `${process.platform === "darwin" ? "/usr/bin/open" : "The desktop"} could not ${action} "${display}": ${(error as Error).message}`, { path: display }));
        }
        trace("files.opened", { action, scoped: hasRoot });
        return { path: display, action };
      });
    },

    async readBytes(body) {
      const root = await resolveRoot(body);
      const segments = normalizePath(String(body["path"] ?? ""));
      const display = segments.join("/");
      const offset = body["offset"] ?? 0;
      const length = body["length"] ?? BYTES_PAGE_MAX;
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return invalid("offset must be a whole number of bytes, 0 or more");
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > BYTES_PAGE_MAX) return invalid(`length must be 1 to ${BYTES_PAGE_MAX} bytes`);
      if (segments.length > 0 && offset === 0) await options.beforeRead?.(join(root.path, ...segments)).catch(() => {});
      const found = await resolveInside(root.path, segments, display);
      if (!found.exists) return notFound(`"${display}" does not exist`, { path: display });
      if (!found.stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
      await options.afterResolve?.(found.real);
      try {
        // The head names the media type on every page, so a client may fetch pages in any order.
        const head = await readRange(found.real, 0, 1024, display);
        const media = mediaTypeOf(display, head.bytes);
        const base = { path: display, size: head.size, media_type: media, mtime_ms: mtimeOf(head.stat) };
        if (head.size > BYTES_FILE_MAX) {
          trace("files.read_bytes_too_large", { root_kind: root.kind, bytes: head.size });
          return { ...base, disk_revision: null, offset: 0, length: 0, data_base64: "", eof: true, too_large: true };
        }
        const revision = await cachedRevision(found.real, head.stat, display);
        const start = Math.min(offset, head.size);
        const page = await readRange(found.real, start, length, display);
        // A file swapped between the head read and the page read answers the newer file's facts;
        // the client sees the revision change on its next page and restarts.
        const changed = version(page.stat) !== version(head.stat);
        return {
          ...base,
          size: page.size,
          disk_revision: changed ? await cachedRevision(found.real, page.stat, display) : revision,
          mtime_ms: mtimeOf(page.stat),
          offset: start,
          length: page.bytes.length,
          data_base64: page.bytes.toString("base64"),
          eof: start + page.bytes.length >= page.size,
          too_large: false,
        };
      } catch (error) {
        return ioFailure(error, `"${display}" could not be read`);
      }
    },

    async stat(body) {
      const root = await resolveRoot(body);
      const paths = Array.isArray(body["paths"]) ? (body["paths"] as unknown[]) : [];
      if (paths.length > STAT_MAX_PATHS) return invalid(`file.stat takes at most ${STAT_MAX_PATHS} paths`);
      const entries: object[] = [];
      const missing = (path: string, error?: KspErr) => ({ path, exists: false, kind: null, disk_revision: null, size: null, mtime_ms: null, ...(error ? { error: { code: error.code, message: error.message } } : {}) });
      for (const raw of paths) {
        // One refused path answers in its own entry, so a poll of open documents keeps working.
        try {
          const segments = normalizePath(String(raw));
          const display = segments.join("/");
          const found = await resolveInside(root.path, segments, display);
          if (!found.exists) {
            entries.push(missing(display));
            continue;
          }
          const kind = found.symlink ? "symlink" : found.stat.isDirectory() ? "dir" : "file";
          const file = found.stat.isFile();
          let revision: string | null = null;
          if (file) {
            try {
              revision = await cachedRevision(found.real, found.stat, display);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
              entries.push(missing(display));
              continue;
            }
          }
          entries.push({ path: display, exists: true, kind, disk_revision: revision, size: file ? found.stat.size : null, mtime_ms: mtimeOf(found.stat) });
        } catch (error) {
          if (!(error instanceof KspFailure)) return ioFailure(error, `"${String(raw).slice(0, 256)}" could not be checked`);
          entries.push(missing(String(raw).slice(0, 4096) || ".", error.error));
        }
      }
      return { entries };
    },

    async save(raw, role) {
      return mutation("file.save", raw, ["root", "path", "text", "expected_disk_revision"], role, async () => {
        const root = await resolveRoot(raw);
        if (root.readOnly) return failWith(kspError("E_READ_ONLY", `the ${root.kind} root is read-only`, { root_kind: root.kind }));
        const segments = normalizePath(String(raw["path"] ?? ""));
        const display = segments.join("/");
        const text = raw["text"];
        if (typeof text !== "string") return invalid("text must be a string");
        const expected = raw["expected_disk_revision"] ?? null;
        /** The real target, resolved from names; repeated under the lock because the tree may change while a save waits. */
        const locate = async (): Promise<string> => {
          const found = await resolveInside(root.path, segments, display);
          if (!found.exists && found.parent === null) return notFound(`the folder that would hold "${display}" does not exist`, { path: display });
          if (found.exists && !found.stat.isFile()) return invalid(`"${display}" is not a regular file`, { path: display });
          return found.exists ? found.real : join(found.parent!, found.name);
        };
        const first = await locate();
        return withLock(pathLocks, lockKey(first), async () => {
          let temp: string | null = null;
          try {
            const target = await locate();
            const before = await readFileAt(target, display, PLAIN_MAX_BYTES);
            if (before !== null && "tooLarge" in before) return failWith(kspError("E_READ_ONLY", `"${display}" is larger than 16 MiB, so it opens read-only`, { path: display, reason: "size" }));
            const beforeRevision = before === null ? null : diskRevision(before.bytes);
            if (before !== null && (isBinary(before.bytes) || !isUtf8(before.bytes))) {
              return failWith(kspError("E_READ_ONLY", `"${display}" is not UTF-8 text, so it opens read-only`, { path: display, reason: "encoding" }));
            }
            const bytes = encodeForSave(text, before === null ? null : { bom: hasBom(before.bytes), eol: eolOf(before.bytes) });
            const revision = diskRevision(bytes);
            const result = { path: display, disk_revision: revision, bytes: bytes.length };
            // A retry after a crash between the rename and the receipt finds its own bytes on disk.
            if (beforeRevision === revision) {
              trace("files.save_unchanged", { root_kind: root.kind, bytes: bytes.length });
              return result;
            }
            if (expected !== beforeRevision) {
              return failWith(kspError("E_REVISION_CONFLICT", `"${display}" changed on disk since it was read`, { disk_revision: beforeRevision, path: display }));
            }
            const mode = before === null ? NEW_FILE_MODE[root.kind] : before.stat.mode & 0o7777;
            const folder = dirname(target);
            temp = join(folder, tempName(basename(target)));
            const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
              await handle.writeFile(bytes);
              await handle.chmod(mode);
              await handle.sync();
            } finally {
              await handle.close();
            }
            await options.beforeRename?.(target);
            const again = await readFileAt(target, display, PLAIN_MAX_BYTES);
            const againRevision = again === null ? null : "tooLarge" in again ? "too-large" : diskRevision(again.bytes);
            if (againRevision !== beforeRevision) {
              return failWith(kspError("E_REVISION_CONFLICT", `"${display}" changed on disk during the save`, { disk_revision: againRevision === "too-large" ? null : againRevision, path: display }));
            }
            // The folder must still be the one resolved: a swap for a symlink would move the write outside the root.
            await confirmDirectory(folder, display);
            if (before === null) {
              // link fails with EEXIST if another writer created the file meanwhile, so nothing is overwritten.
              try {
                await link(temp, target);
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                const created = await readFileAt(target, display, PLAIN_MAX_BYTES).catch(() => null);
                return failWith(kspError("E_REVISION_CONFLICT", `"${display}" was created on disk during the save`, { disk_revision: created === null || "tooLarge" in created ? null : diskRevision(created.bytes), path: display }));
              }
              await rm(temp, { force: true });
            } else {
              await rename(temp, target);
            }
            temp = null;
            await syncDirectory(folder);
            trace("files.saved", { root_kind: root.kind, bytes: bytes.length, created: before === null });
            return result;
          } catch (error) {
            return ioFailure(error, `"${display}" could not be saved`);
          } finally {
            if (temp !== null) await rm(temp, { force: true }).catch(() => undefined);
          }
        });
      });
    },
  };
}

function windowFields(window: Window, size: number): { text: string; offset: number; length: number; truncated: boolean } {
  return { text: window.text, offset: window.offset, length: window.length, truncated: !(window.offset === 0 && window.offset + window.length >= size) };
}

/** Best effort: makes the rename durable. Some file systems refuse fsync on a directory. */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await open(dir, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // The rename itself is atomic; only its durability across power loss depends on this.
  }
}
