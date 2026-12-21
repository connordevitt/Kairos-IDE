// M21 section 7 (KAI-193 L3): which files under <support> sync, and how a manifest row names one.
// Pure: no I/O. A manifest row is (scope, owner_id, path). owner_id is the project ID for
// projects/<id>/, the task ID for tasks/<KEY>/ (the key is looked up per host, so a key rename
// moves the folder without changing a row), and NULL for user/.
import { createHash } from "node:crypto";

export type FileScope = "project" | "task" | "user";

/** Files up to this size are fetched as soon as the manifest changes; larger ones when opened. */
export const EAGER_MAX_BYTES = 1_048_576;
/** `sync.blob.get` chunk: the same window `file.read_bytes` uses, so a frame stays under 256 KiB. */
export const BLOB_CHUNK_BYTES = 147_456;
/** The backstop scan interval (M21 section 7, [Proposed]). */
export const SCAN_INTERVAL_MS = 5 * 60_000;
/** Text files up to this size keep each synced version in the blob store, as the base for an append merge. */
export const BASE_KEEP_MAX_BYTES = EAGER_MAX_BYTES;

/** Directory names never synced, at any depth (M21 section 7 "Not synced"). */
const SKIP_DIRS = new Set([".worktrees", ".git", "node_modules", "scratch", "scratch-workspaces", "transcripts", ".kairos-sync"]);
/** Files never synced: OS litter, editor swap files, and in-flight temp files (ours and others'). */
const SKIP_FILE = /^(\.DS_Store|Icon\r|\.#.*|.*\.swp|.*\.swx|.*~|\..*\.tmp|.*\.kairos-sync-tmp)$/;
/** A conflict copy: `<name>.conflict-<host>-<yyyy-mm-dd>[-n].<ext>`. */
const CONFLICT_COPY = /\.conflict-[^/]+-\d{4}-\d{2}-\d{2}(-\d+)?(\.[^./]+)?$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const TASK_KEY = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$/;
/** Extensions whose content counts as text for the append merge. */
const TEXT_EXT = /\.(md|markdown|txt|log|jsonl|ndjson|csv|tsv|json|ya?ml|toml|html?|xml|svg|tex)$/i;

export interface ScopedPath {
  scope: FileScope;
  /** projects/<id>: the project ID; tasks/<KEY>: the task KEY (the caller maps it to the task ID); user: null. */
  folder: string | null;
  /** Relative to the scope folder, '/' separators. */
  path: string;
}

/** The scope folder's path relative to <support>. */
export function scopeFolder(scope: FileScope, folder: string | null): string {
  if (scope === "user") return "user";
  return `${scope === "project" ? "projects" : "tasks"}/${folder}`;
}

export function isSkippedName(name: string, directory: boolean): boolean {
  return directory ? SKIP_DIRS.has(name) : SKIP_FILE.test(name);
}

/** A relative path that is safe to join under a scope folder. */
export function isSafeRelative(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * Classifies a path relative to <support>. Answers null for anything outside the three roots, a
 * scope folder itself, or a skipped directory or file anywhere in the path.
 */
export function classify(relative: string): ScopedPath | null {
  const parts = relative.replaceAll("\\", "/").split("/").filter((p) => p !== "");
  if (parts.length < 2) return null;
  const [root, second, ...rest] = parts as [string, string, ...string[]];
  let scoped: ScopedPath;
  if (root === "user") {
    scoped = { scope: "user", folder: null, path: [second, ...rest].join("/") };
  } else if (root === "projects" && UUID.test(second) && rest.length > 0) {
    scoped = { scope: "project", folder: second, path: rest.join("/") };
  } else if (root === "tasks" && TASK_KEY.test(second) && rest.length > 0) {
    scoped = { scope: "task", folder: second, path: rest.join("/") };
  } else {
    return null;
  }
  const segments = scoped.path.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    if (isSkippedName(segments[i]!, i < segments.length - 1)) return null;
  }
  return isSafeRelative(scoped.path) ? scoped : null;
}

/**
 * A path folded the way APFS compares names (R3 m2): case-insensitive and normalization-insensitive,
 * so `Plan.md` and `plan.md`, or a name in NFC and in NFD, are equal.
 */
export function foldPath(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

/**
 * The manifest row ID: sha256(scope, owner, folded path), first 32 hex, the same on every host. Two
 * spellings of one name are one row, as they are one file on a Mac. A Linux disk can hold both as
 * two files; the service then keeps one at the path and saves the other as a conflict copy.
 */
export function fileId(scope: FileScope, ownerId: string | null, path: string): string {
  return createHash("sha256").update(`${scope}\0${ownerId ?? ""}\0${foldPath(path)}`).digest("hex").slice(0, 32);
}

export function isTextPath(path: string): boolean {
  return TEXT_EXT.test(path);
}

export function isConflictCopy(path: string): boolean {
  return CONFLICT_COPY.test(path);
}

/** A host label as a file-name part: letters, digits and '-' only ("Mac Mini" -> "Mac-Mini"). */
export function labelPart(label: string): string {
  const cleaned = label.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return cleaned === "" ? "host" : cleaned;
}

/** yyyy-mm-dd in the host's local time zone. */
export function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * `<name>.conflict-<host label>-<yyyy-mm-dd>.<ext>` beside `path`; `n` > 1 adds `-n` before the
 * extension when that name is taken. A name with no extension keeps none.
 */
export function conflictCopyPath(path: string, hostLabel: string, ms: number, n = 1): string {
  const slash = path.lastIndexOf("/");
  const dir = slash < 0 ? "" : path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const suffix = n > 1 ? `-${n}` : "";
  return `${dir}${stem}.conflict-${labelPart(hostLabel)}-${localDate(ms)}${suffix}${ext}`;
}
