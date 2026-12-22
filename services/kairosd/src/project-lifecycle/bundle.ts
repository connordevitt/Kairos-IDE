// KAI-340: per-project cold-storage archive bundle writer, verifier, extractor, and safe filesystem
// cleanup helper. Uses Node.js built-ins only (no new dependencies): a gzip-compressed NDJSON stream
// written to `<support>/archive/projects/<project_id>/<project_id>-<stamp>.karch.gz` (0600).
//
// Security invariants:
// - Never bundles or touches `<support>/vault/` (caller handles vault deletion only on hard Delete).
// - Never deletes GitHub repos, local clones, linked worktrees, user-chosen project folders, or a
//   non-empty fallback `<support>/projects/<project_id>/workspace/`.
// - Every relative path is validated against traversal (`..`, absolute, NUL) and every directory/file
//   is lstat-checked to refuse symlinks.
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, readlink, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

export const ARCHIVE_FORMAT_VERSION = 1;
export const ARCHIVE_DIR = join("archive", "projects");
const CHUNK_BYTES = 256 * 1024;
const PROJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ArchiveFileRole = "project" | "task" | "artifact" | "recording" | "report" | "placement";
const ALLOWED_ROLES = new Set<ArchiveFileRole>(["project", "task", "artifact", "recording", "report", "placement"]);

export type ArchiveHeader = {
  kind: "header";
  format_version: typeof ARCHIVE_FORMAT_VERSION;
  schema_version: number;
  project_id: string;
  name: string;
  former_task_prefix: string | null;
  archived_at: number;
  host_id: string;
};

export type ArchiveFileEntry = {
  role: ArchiveFileRole;
  rel_path: string;
  sha256: string;
  size: number;
  mode: number;
};

export type ArchiveSharedArtifactRef = {
  artifact_id: string;
  sha256: string;
  size: number;
};

export type ArchiveTaskAlias = {
  old_key: string;
  task_key: string;
  task_id: string;
};

export type ArchiveExcludedItem = {
  kind: "vault" | "repository" | "project_folder" | "workspace" | "symlink";
  path: string;
  reason: string;
};

export type ArchiveManifest = {
  kind: "manifest";
  counts: Record<string, number>;
  files: ArchiveFileEntry[];
  shared_artifact_refs: ArchiveSharedArtifactRef[];
  task_aliases: ArchiveTaskAlias[];
  excluded: ArchiveExcludedItem[];
  workspace_preserved_path: string | null;
};

export type ArchiveSummary = {
  tasks: number;
  agents: number;
  sessions: number;
  artifacts: number;
  exclusive_artifacts: number;
  shared_artifacts: number;
  recordings: number;
  reports: number;
  former_task_prefix: string | null;
  workspace_preserved_path: string | null;
  excluded_count: number;
};

export type VerifiedArchive = {
  header: ArchiveHeader;
  manifest: ArchiveManifest;
  archive_bytes: number;
  archive_sha256: string;
};

export type ArchiveInputFile = {
  role: ArchiveFileRole;
  rel_path: string;
  abs_path: string;
};

export type BuildArchiveInput = {
  support: string;
  project_id: string;
  name: string;
  former_task_prefix: string | null;
  schema_version: number;
  archived_at: number;
  host_id: string;
  tables: Record<string, Record<string, unknown>[]>;
  files: ArchiveInputFile[];
  shared_artifact_refs: ArchiveSharedArtifactRef[];
  task_aliases: ArchiveTaskAlias[];
  excluded: ArchiveExcludedItem[];
  workspace_preserved_path: string | null;
};

export function assertSafeProjectId(projectId: string): string {
  if (!PROJECT_ID_RE.test(projectId)) throw new Error("project_id must be a UUID");
  return projectId.toLowerCase();
}

export function assertSafeRelPath(relPath: string): string {
  if (typeof relPath !== "string" || relPath.length === 0) throw new Error("archive entry path is empty");
  if (relPath.includes("\0")) throw new Error("archive entry path contains NUL");
  if (relPath.includes("\\")) throw new Error("archive entry path contains backslash");
  if (isAbsolute(relPath) || relPath.startsWith("/")) throw new Error(`archive entry path must be relative: ${relPath}`);
  const norm = normalize(relPath).split(sep).join("/");
  if (norm === "." || norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    throw new Error(`archive entry path escapes root: ${relPath}`);
  }
  if (norm === "vault" || norm.startsWith("vault/")) {
    throw new Error("vault files must never enter an archive bundle");
  }
  return norm;
}

export function archiveRootDir(support: string): string {
  return join(support, ARCHIVE_DIR);
}

export function projectArchiveDir(support: string, projectId: string): string {
  return join(archiveRootDir(support), assertSafeProjectId(projectId));
}

export function resolveArchivePath(support: string, relPath: string): string {
  const safe = assertSafeRelPath(relPath);
  const root = resolve(archiveRootDir(support));
  const full = resolve(root, safe);
  if (!full.startsWith(root + sep)) throw new Error("archive_path escapes archive root");
  return full;
}

function stampForFile(epochMs: number): string {
  return new Date(epochMs).toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`refusing non-directory or symlink: ${dir}`);
}

export async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash("sha256");
  let size = 0;
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    const buf = chunk as Buffer;
    size += buf.byteLength;
    hash.update(buf);
  }
  return { sha256: hash.digest("hex"), size };
}

export async function isDirNonEmpty(dir: string): Promise<boolean> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink()) return true; // Never delete a symlinked workspace either.
  if (!info.isDirectory()) return true;
  const entries = await readdir(dir);
  return entries.length > 0;
}

export async function dirFileStats(dir: string, options: { skipDirNames?: Set<string> } = {}): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const skip = options.skipDirNames ?? new Set<string>();
  const walk = async (cur: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(cur, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (skip.has(entry.name) && cur === dir) continue;
      const full = join(cur, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await walk(full);
      else if (info.isFile()) {
        files += 1;
        bytes += info.size;
      }
    }
  };
  await walk(dir);
  return { files, bytes };
}

/** Walks regular files under `rootDir` safely (refusing symlinks; skipping top-level `skipDirNames`). */
export async function collectSafeFiles(
  rootDir: string,
  role: ArchiveFileRole,
  relPrefix: string,
  options: { skipTopDirs?: Set<string> } = {},
): Promise<ArchiveInputFile[]> {
  const out: ArchiveInputFile[] = [];
  const skip = options.skipTopDirs ?? new Set<string>();
  let rootInfo;
  try {
    rootInfo = await lstat(rootDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return out;
    throw error;
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return out;

  const walk = async (cur: string): Promise<void> => {
    const entries = await readdir(cur, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (cur === rootDir && skip.has(entry.name)) continue;
      const full = join(cur, entry.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) await walk(full);
      else if (info.isFile()) {
        const sub = relative(rootDir, full).split(sep).join("/");
        const rel = relPrefix === "" ? sub : `${relPrefix}/${sub}`;
        out.push({ role, rel_path: assertSafeRelPath(rel), abs_path: full });
      }
    }
  };
  await walk(rootDir);
  return out;
}

/** Discovers relative alias symlinks in `<support>/tasks/` pointing to one of `taskKeys`. */
export async function findTaskAliasSymlinks(support: string, taskKeys: readonly string[]): Promise<string[]> {
  const keySet = new Set(taskKeys);
  if (keySet.size === 0) return [];
  const tasksDir = join(support, "tasks");
  let entries;
  try {
    entries = await readdir(tasksDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const aliases: string[] = [];
  for (const entry of entries) {
    if (!entry.isSymbolicLink()) continue;
    const full = join(tasksDir, entry.name);
    try {
      const target = await readlink(full);
      if (keySet.has(target) || keySet.has(target.replace(/^\.\//, ""))) {
        aliases.push(entry.name);
      }
    } catch {
      /* ignore unreadable symlink */
    }
  }
  return aliases.sort();
}

async function writeLine(stream: NodeJS.WritableStream, obj: unknown): Promise<void> {
  const line = `${JSON.stringify(obj)}\n`;
  if (!stream.write(line)) {
    await new Promise<void>((resolveOk, rejectErr) => {
      const onDrain = () => { cleanup(); resolveOk(); };
      const onError = (err: Error) => { cleanup(); rejectErr(err); };
      const cleanup = () => { stream.off("drain", onDrain); stream.off("error", onError); };
      stream.once("drain", onDrain);
      stream.once("error", onError);
    });
  }
}

/**
 * Builds, fsyncs, verifies, and atomically renames a project's cold-storage bundle.
 * Returns relative path under `<support>/archive/projects/`, byte size, SHA-256, and verified manifest.
 */
export async function buildArchiveBundle(input: BuildArchiveInput): Promise<{
  rel_path: string;
  abs_path: string;
  archive_bytes: number;
  archive_sha256: string;
  manifest: ArchiveManifest;
}> {
  const projectId = assertSafeProjectId(input.project_id);
  const rootDir = archiveRootDir(input.support);
  await ensurePrivateDir(rootDir);
  const projDir = projectArchiveDir(input.support, projectId);
  await ensurePrivateDir(projDir);

  const fileName = `${projectId}-${stampForFile(input.archived_at)}.karch.gz`;
  const relPath = `${projectId}/${fileName}`;
  const finalPath = join(projDir, fileName);
  const tempPath = `${finalPath}.${randomBytes(6).toString("hex")}.tmp`;

  const counts: Record<string, number> = {};
  const manifestFiles: ArchiveFileEntry[] = [];

  const fileHandle = await open(tempPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  const out = createWriteStream(tempPath, { fd: fileHandle.fd, autoClose: false });
  const gzip = createGzip({ level: 6 });

  const done = pipeline(gzip, out);
  try {
    const header: ArchiveHeader = {
      kind: "header",
      format_version: ARCHIVE_FORMAT_VERSION,
      schema_version: input.schema_version,
      project_id: projectId,
      name: input.name,
      former_task_prefix: input.former_task_prefix,
      archived_at: input.archived_at,
      host_id: input.host_id,
    };
    await writeLine(gzip, header);

    for (const [table, rows] of Object.entries(input.tables).sort(([a], [b]) => a.localeCompare(b))) {
      counts[table] = rows.length;
      for (const row of rows) {
        await writeLine(gzip, { kind: "db_row", table, row });
      }
    }

    const sortedFiles = [...input.files].sort((a, b) => a.role.localeCompare(b.role) || a.rel_path.localeCompare(b.rel_path));
    for (const f of sortedFiles) {
      if (!ALLOWED_ROLES.has(f.role)) throw new Error(`disallowed archive file role: ${f.role}`);
      const safeRel = assertSafeRelPath(f.rel_path);
      const info = await lstat(f.abs_path);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error(`refusing to archive non-regular file or symlink: ${f.abs_path}`);
      }
      const fh = await open(f.abs_path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const hash = createHash("sha256");
      let size = 0;
      let seq = 0;
      try {
        const buf = Buffer.allocUnsafe(CHUNK_BYTES);
        while (true) {
          const { bytesRead } = await fh.read(buf, 0, CHUNK_BYTES, null);
          if (bytesRead === 0) break;
          const slice = buf.subarray(0, bytesRead);
          hash.update(slice);
          size += bytesRead;
          await writeLine(gzip, {
            kind: "file_chunk",
            role: f.role,
            rel_path: safeRel,
            seq,
            data_b64: slice.toString("base64"),
          });
          seq += 1;
        }
      } finally {
        await fh.close();
      }
      const digest = hash.digest("hex");
      const mode = info.mode & 0o777;
      await writeLine(gzip, { kind: "file_end", role: f.role, rel_path: safeRel, sha256: digest, size, mode });
      manifestFiles.push({ role: f.role, rel_path: safeRel, sha256: digest, size, mode });
    }

    const manifest: ArchiveManifest = {
      kind: "manifest",
      counts,
      files: manifestFiles,
      shared_artifact_refs: input.shared_artifact_refs,
      task_aliases: input.task_aliases,
      excluded: input.excluded,
      workspace_preserved_path: input.workspace_preserved_path,
    };
    await writeLine(gzip, manifest);
    gzip.end();
    await done;
    await fileHandle.sync();
  } catch (error) {
    gzip.destroy();
    await done.catch(() => {});
    await fileHandle.close().catch(() => {});
    await rm(tempPath, { force: true });
    throw error;
  }
  await fileHandle.close();

  // Verify the written temp bundle completely before moving it to its final path.
  const verified = await verifyArchiveBundle(tempPath);
  if (verified.header.project_id !== projectId) {
    await rm(tempPath, { force: true });
    throw new Error("archive verification failed: project_id mismatch");
  }

  await rename(tempPath, finalPath);
  return {
    rel_path: relPath,
    abs_path: finalPath,
    archive_bytes: verified.archive_bytes,
    archive_sha256: verified.archive_sha256,
    manifest: verified.manifest,
  };
}

type ReadCallbacks = {
  onDbRow?: (table: string, row: Record<string, unknown>) => void | Promise<void>;
  onFileChunk?: (role: ArchiveFileRole, relPath: string, chunk: Buffer) => void | Promise<void>;
  onFileEnd?: (entry: ArchiveFileEntry) => void | Promise<void>;
};

async function scanArchiveBundle(
  bundlePath: string,
  expectedSha256: string | null,
  callbacks: ReadCallbacks = {},
): Promise<VerifiedArchive> {
  const info = await lstat(bundlePath);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error("archive bundle must be a regular file (not a symlink)");
  }
  const { sha256: archiveSha, size: archiveBytes } = await sha256File(bundlePath);
  if (expectedSha256 !== null && archiveSha !== expectedSha256) {
    throw new Error("archive bundle checksum mismatch");
  }

  const rs = createReadStream(bundlePath);
  const gunzip = createGunzip();
  rs.pipe(gunzip);
  const rl = createInterface({ input: gunzip, crlfDelay: Infinity });

  let header: ArchiveHeader | null = null;
  let manifest: ArchiveManifest | null = null;
  const dbCounts: Record<string, number> = {};
  const actualFiles = new Map<string, ArchiveFileEntry>();
  let openFile: { key: string; role: ArchiveFileRole; rel_path: string; hash: ReturnType<typeof createHash>; size: number; nextSeq: number } | null = null;

  try {
    for await (const rawLine of rl) {
      if (rawLine === "") continue;
      const obj = JSON.parse(rawLine) as Record<string, unknown>;
      const kind = obj["kind"];
      if (kind === "header") {
        if (header !== null) throw new Error("duplicate archive header");
        if (obj["format_version"] !== ARCHIVE_FORMAT_VERSION) {
          throw new Error(`unsupported archive format_version: ${String(obj["format_version"])}`);
        }
        assertSafeProjectId(String(obj["project_id"] ?? ""));
        header = obj as unknown as ArchiveHeader;
      } else if (kind === "db_row") {
        if (header === null || manifest !== null) throw new Error("unexpected db_row position");
        const table = String(obj["table"] ?? "");
        const row = obj["row"];
        if (table === "" || typeof row !== "object" || row === null || Array.isArray(row)) {
          throw new Error("invalid db_row entry");
        }
        dbCounts[table] = (dbCounts[table] ?? 0) + 1;
        if (callbacks.onDbRow !== undefined) await callbacks.onDbRow(table, row as Record<string, unknown>);
      } else if (kind === "file_chunk") {
        if (header === null || manifest !== null) throw new Error("unexpected file_chunk position");
        const role = obj["role"] as ArchiveFileRole;
        if (!ALLOWED_ROLES.has(role)) throw new Error(`disallowed archive file role: ${String(role)}`);
        const relPath = assertSafeRelPath(String(obj["rel_path"] ?? ""));
        const seq = Number(obj["seq"]);
        const buf = Buffer.from(String(obj["data_b64"] ?? ""), "base64");
        const key = `${role}:${relPath}`;
        if (openFile === null) {
          if (seq !== 0) throw new Error(`file_chunk sequence out of order for ${relPath}`);
          openFile = { key, role, rel_path: relPath, hash: createHash("sha256"), size: 0, nextSeq: 0 };
        } else if (openFile.key !== key || openFile.nextSeq !== seq) {
          throw new Error(`corrupted file chunk stream for ${relPath}`);
        }
        openFile.hash.update(buf);
        openFile.size += buf.byteLength;
        openFile.nextSeq += 1;
        if (callbacks.onFileChunk !== undefined) await callbacks.onFileChunk(role, relPath, buf);
      } else if (kind === "file_end") {
        if (header === null || manifest !== null) throw new Error("unexpected file_end position");
        const role = obj["role"] as ArchiveFileRole;
        if (!ALLOWED_ROLES.has(role)) throw new Error(`disallowed archive file role: ${String(role)}`);
        const relPath = assertSafeRelPath(String(obj["rel_path"] ?? ""));
        const expectedDigest = String(obj["sha256"] ?? "");
        const expectedSize = Number(obj["size"]);
        const mode = Number(obj["mode"] ?? 0o600) & 0o777;
        const key = `${role}:${relPath}`;
        let actualDigest: string;
        let actualSize: number;
        if (openFile !== null && openFile.key === key) {
          actualDigest = openFile.hash.digest("hex");
          actualSize = openFile.size;
          openFile = null;
        } else if (openFile === null && expectedSize === 0) {
          actualDigest = createHash("sha256").digest("hex");
          actualSize = 0;
        } else {
          throw new Error(`file_end without matching chunks for ${relPath}`);
        }
        if (actualDigest !== expectedDigest || actualSize !== expectedSize) {
          throw new Error(`archive file verification failed for ${relPath}`);
        }
        const entry: ArchiveFileEntry = { role, rel_path: relPath, sha256: actualDigest, size: actualSize, mode };
        actualFiles.set(key, entry);
        if (callbacks.onFileEnd !== undefined) await callbacks.onFileEnd(entry);
      } else if (kind === "manifest") {
        if (header === null || manifest !== null || openFile !== null) throw new Error("invalid manifest position");
        manifest = obj as unknown as ArchiveManifest;
      } else {
        throw new Error(`unknown archive record kind: ${String(kind)}`);
      }
    }
  } finally {
    rl.close();
    gunzip.destroy();
    rs.destroy();
  }

  if (header === null || manifest === null || openFile !== null) {
    throw new Error("archive bundle is truncated or missing header/manifest");
  }
  for (const [table, expected] of Object.entries(manifest.counts)) {
    if ((dbCounts[table] ?? 0) !== expected) {
      throw new Error(`archive table count mismatch for ${table}`);
    }
  }
  for (const table of Object.keys(dbCounts)) {
    if (manifest.counts[table] === undefined) {
      throw new Error(`archive table missing from manifest: ${table}`);
    }
  }
  if (actualFiles.size !== manifest.files.length) {
    throw new Error("archive file count mismatch");
  }
  for (const f of manifest.files) {
    const safeRel = assertSafeRelPath(f.rel_path);
    const got = actualFiles.get(`${f.role}:${safeRel}`);
    if (got === undefined || got.sha256 !== f.sha256 || got.size !== f.size) {
      throw new Error(`archive manifest mismatch for ${safeRel}`);
    }
  }

  return { header, manifest, archive_bytes: archiveBytes, archive_sha256: archiveSha };
}

export async function verifyArchiveBundle(bundlePath: string, expectedSha256: string | null = null): Promise<VerifiedArchive> {
  return scanArchiveBundle(bundlePath, expectedSha256);
}

/**
 * Extracts a verified archive bundle: first verifies the entire bundle without touching disk, then
 * streams verified DB rows into memory and writes files safely (refusing symlinks & path escapes).
 */
export async function extractArchiveBundle(
  bundlePath: string,
  expectedSha256: string | null,
  targetPathFor: (role: ArchiveFileRole, relPath: string) => string | null,
): Promise<{ verified: VerifiedArchive; tables: Record<string, Record<string, unknown>[]> }> {
  const verified = await verifyArchiveBundle(bundlePath, expectedSha256);
  const tables: Record<string, Record<string, unknown>[]> = {};
  const openHandles = new Map<string, Awaited<ReturnType<typeof open>>>();
  const tempPaths = new Map<string, string>();
  const finalPaths = new Map<string, string>();

  const ensureTemp = async (role: ArchiveFileRole, relPath: string): Promise<Awaited<ReturnType<typeof open>> | null> => {
    const key = `${role}:${relPath}`;
    const existing = openHandles.get(key);
    if (existing !== undefined) return existing;
    const dest = targetPathFor(role, relPath);
    if (dest === null) return null;
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const temp = `${dest}.${randomBytes(5).toString("hex")}.restore.tmp`;
    const fh = await open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
    openHandles.set(key, fh);
    tempPaths.set(key, temp);
    finalPaths.set(key, dest);
    return fh;
  };

  try {
    await scanArchiveBundle(bundlePath, expectedSha256, {
      onDbRow: (table, row) => {
        const list = tables[table] ?? [];
        list.push(row);
        tables[table] = list;
      },
      onFileChunk: async (role, relPath, chunk) => {
        const fh = await ensureTemp(role, relPath);
        if (fh !== null) await fh.write(chunk);
      },
      onFileEnd: async (entry) => {
        const key = `${entry.role}:${entry.rel_path}`;
        let fh = openHandles.get(key);
        if (fh === undefined && entry.size === 0) {
          fh = (await ensureTemp(entry.role, entry.rel_path)) ?? undefined;
        }
        if (fh === undefined) return;
        await fh.sync();
        await fh.chmod(entry.mode === 0 ? 0o600 : entry.mode);
        await fh.close();
        openHandles.delete(key);
        const temp = tempPaths.get(key)!;
        const dest = finalPaths.get(key)!;
        try {
          const existing = await lstat(dest);
          if (existing.isSymbolicLink() || !existing.isFile()) {
            throw new Error(`refusing to overwrite non-regular file or symlink: ${dest}`);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await rename(temp, dest);
        tempPaths.delete(key);
        finalPaths.delete(key);
      },
    });
  } finally {
    for (const fh of openHandles.values()) await fh.close().catch(() => {});
    for (const temp of tempPaths.values()) await rm(temp, { force: true }).catch(() => {});
  }
  return { verified, tables };
}

export type CleanupFilesInput = {
  support: string;
  project_id: string;
  task_keys: readonly string[];
  task_aliases: readonly string[];
  exclusive_artifact_hashes: readonly string[];
  session_ids: readonly string[];
  runtime_ids: readonly string[];
  placement_files: readonly string[];
  report_files: readonly string[];
  archive_path?: string | null;
  remove_vault: boolean;
};

/**
 * Removes external app files belonging to a project after DB commit.
 * - Preserves non-empty `<support>/projects/<id>/workspace/`.
 * - Never touches GitHub repos, local clones, linked worktrees, user-chosen folders, or shared blobs.
 * - Removes `<support>/vault/<id>.vault.json` ONLY when `remove_vault` is true.
 */
export async function cleanupProjectFiles(input: CleanupFilesInput): Promise<{ preserved_workspace_path: string | null }> {
  const projectId = assertSafeProjectId(input.project_id);
  const projectDir = join(input.support, "projects", projectId);
  const fallbackWorkspace = join(projectDir, "workspace");
  let preservedWorkspace: string | null = null;

  // 1. Project folder contents, preserving non-empty `workspace/`.
  let projectDirInfo;
  try {
    projectDirInfo = await lstat(projectDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    projectDirInfo = null;
  }
  if (projectDirInfo !== null && !projectDirInfo.isSymbolicLink() && projectDirInfo.isDirectory()) {
    const keepWs = await isDirNonEmpty(fallbackWorkspace);
    if (keepWs) preservedWorkspace = fallbackWorkspace;
    for (const entry of await readdir(projectDir)) {
      if (entry === "workspace" && keepWs) continue;
      await rm(join(projectDir, entry), { recursive: true, force: true });
    }
    if (!keepWs) {
      await rm(projectDir, { recursive: true, force: true });
    }
  }

  // 2. Task folders & rekey alias symlinks.
  const tasksDir = join(input.support, "tasks");
  for (const alias of input.task_aliases) {
    const p = join(tasksDir, alias);
    try {
      const info = await lstat(p);
      if (info.isSymbolicLink()) await unlink(p);
    } catch {
      /* already gone */
    }
  }
  for (const key of input.task_keys) {
    const p = join(tasksDir, key);
    try {
      const info = await lstat(p);
      if (info.isSymbolicLink()) await unlink(p);
      else await rm(p, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }

  // 3. Exclusive content-addressed artifact blobs.
  for (const hash of input.exclusive_artifact_hashes) {
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    await rm(join(input.support, "artifacts", "sha256", hash.slice(0, 2), hash), { force: true });
  }

  // 4. Session recordings, runtimes, placements, scratch-workspaces, scoped reports.
  for (const sid of input.session_ids) {
    await rm(join(input.support, "recordings", sid), { recursive: true, force: true });
  }
  for (const rid of input.runtime_ids) {
    await rm(join(input.support, "runtimes", rid), { recursive: true, force: true });
  }
  for (const rel of input.placement_files) {
    const safe = assertSafeRelPath(rel);
    await rm(join(input.support, safe), { force: true });
  }
  for (const rel of input.report_files) {
    const safe = assertSafeRelPath(rel);
    await rm(join(input.support, safe), { force: true });
  }
  await rm(join(input.support, "scratch-workspaces", projectId), { recursive: true, force: true });

  // 5. Strip entries for this project from task-cleaner.json if present.
  await stripCleanerEntries(input.support, projectId, new Set(input.task_keys));

  // 6. Archive bundle (when permanently deleting an archived project).
  if (typeof input.archive_path === "string" && input.archive_path !== "") {
    await rm(resolveArchivePath(input.support, input.archive_path), { force: true });
    // Remove empty project archive folder if nothing remains.
    const dir = projectArchiveDir(input.support, projectId);
    try {
      if ((await readdir(dir)).length === 0) await rm(dir, { recursive: true, force: true });
    } catch {
      /* already gone */
    }
  }

  // 7. Encrypted vault file: ONLY deleted on permanent Delete.
  if (input.remove_vault) {
    await rm(join(input.support, "vault", `${projectId}.vault.json`), { force: true });
  }

  return { preserved_workspace_path: preservedWorkspace };
}

async function stripCleanerEntries(support: string, projectId: string, taskKeys: Set<string>): Promise<void> {
  const path = join(support, "task-cleaner.json");
  let raw: string;
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return;
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
  const doc = parsed as Record<string, unknown>;
  let changed = false;
  if (Array.isArray(doc["items"])) {
    const next = doc["items"].filter((item) => {
      if (typeof item !== "object" || item === null) return true;
      const rec = item as Record<string, unknown>;
      return rec["project_id"] !== projectId && !(typeof rec["key"] === "string" && taskKeys.has(rec["key"]));
    });
    if (next.length !== doc["items"].length) {
      doc["items"] = next;
      changed = true;
    }
  }
  if (Array.isArray(doc["kept"])) {
    const next = doc["kept"].filter((entry) => {
      if (typeof entry === "string") return !taskKeys.has(entry);
      if (typeof entry === "object" && entry !== null) {
        const rec = entry as Record<string, unknown>;
        return rec["project_id"] !== projectId && !(typeof rec["key"] === "string" && taskKeys.has(rec["key"]));
      }
      return true;
    });
    if (next.length !== doc["kept"].length) {
      doc["kept"] = next;
      changed = true;
    }
  }
  if (changed) {
    const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temp, path);
  }
}

export async function fileExistsRegular(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}
