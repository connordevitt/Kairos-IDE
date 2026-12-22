// KAI-091 contract: typed wrappers for the Lane 2 files API (file.list,
// file.read, file.stat, file.save; KAI-156 lane D adds file.outputs.*). Lane 5 owns this file; Lane 4 reads
// documents through it. Bodies match the contract exactly; Lane 2's
// implementation adds offset, length, and mtime_ms to file.read (a page
// carries at most 196,608 file bytes) and kind to file.stat entries.
import { BridgeError, type FileDropHost, type KairosBridge } from "../bridge.js";
import type { FileRoot } from "../workbench/intents.js";
import { FULL_MAX_BYTES, readDroppedBytes, readDroppedText, saveDropped, statDropped } from "./dropped-files.js";

export type FileEntry = { name: string; path: string; kind: "file" | "dir" | "symlink"; size: number | null; mtime_ms: number };
export type FileTier = "full" | "plain" | "viewer" | "binary";
export type FileRead = {
  path: string;
  tier: FileTier;
  encoding: "utf-8" | "utf-8-bom" | "other";
  eol: "lf" | "crlf" | "mixed" | "none";
  text: string | null;
  bytes: number;
  disk_revision: string;
  /** True whenever text is not the whole file. */
  truncated: boolean;
  long_lines: boolean;
  /** The char-aligned byte window the text covers (Lane 2 addition). */
  offset?: number;
  length?: number;
  mtime_ms?: number;
};
export type FileStat = { path: string; exists: boolean; kind?: "file" | "dir" | "symlink" | null; disk_revision: string | null; size: number | null; mtime_ms: number | null };
export type FileSaved = { path: string; disk_revision: string; bytes: number };

/** One file.read page covers at most this many file bytes (KSP max_control_body 262,144). */
export const READ_PAGE_BYTES = 196_608;

/**
 * file.save text must fit one control frame until a chunked save exists; this
 * is the JSON-encoded UTF-8 size budget for the text field.
 */
export const SAVE_MAX_TEXT_BYTES = 190_000;

const encoder = new TextEncoder();

/** The bytes `text` occupies inside a file.save frame (JSON string escaping included). */
export function saveFrameBytes(text: string): number {
  return encoder.encode(JSON.stringify(text)).length;
}

/** Whether one save to `root` carries `text`: a control frame's budget, or 2 MiB for a dropped file, which no frame carries. */
export function fitsOneSave(root: FileRoot, text: string): boolean {
  return root.kind === "dropped" ? encoder.encode(text).length <= FULL_MAX_BYTES : saveFrameBytes(text) <= SAVE_MAX_TEXT_BYTES;
}

/** KAI-174: a dropped file's reads and saves go to the Rust shell, which serves only paths the user dropped. */
function dropsOf(bridge: KairosBridge): FileDropHost {
  if (bridge.drops === undefined) throw new BridgeError("E_UNSUPPORTED", "this window cannot open dropped files");
  return bridge.drops;
}

export async function listFiles(bridge: KairosBridge, root: FileRoot, path = "", depth = 1): Promise<{ entries: FileEntry[]; truncated: boolean }> {
  if (root.kind === "dropped") return { entries: [], truncated: false };
  return (await bridge.ksp.call("file.list", { root, path, depth })) as { entries: FileEntry[]; truncated: boolean };
}

export async function readFile(bridge: KairosBridge, root: FileRoot, path: string, window?: { offset: number; length: number }): Promise<FileRead> {
  if (root.kind === "dropped") return readDroppedText(dropsOf(bridge), path, window);
  return (await bridge.ksp.call("file.read", { root, path, ...(window ?? {}) })) as FileRead;
}

/**
 * Reads a whole text file page by page (offset = offset + length until the
 * end). Every page carries the whole-file disk_revision; when it changes
 * mid-read the read restarts, at most `attempts` times. Binary files and the
 * viewer tier return their first page unchanged.
 */
export async function readWholeFile(bridge: KairosBridge, root: FileRoot, path: string, attempts = 3): Promise<FileRead> {
  return readWhole((window) => readFile(bridge, root, path, window), path, attempts);
}

/** readWholeFile's loop over any windowed reader (file.read, file.outputs.read). */
async function readWhole(readPage: (window?: { offset: number; length: number }) => Promise<FileRead>, path: string, attempts: number): Promise<FileRead> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const first = await readPage();
    if (first.tier === "binary" || first.tier === "viewer" || first.text === null || !first.truncated) return first;
    const parts = [first.text];
    let next = (first.offset ?? 0) + (first.length ?? 0);
    let restarted = false;
    while (next < first.bytes) {
      const page = await readPage({ offset: next, length: READ_PAGE_BYTES });
      if (page.disk_revision !== first.disk_revision) {
        restarted = true;
        break;
      }
      const length = page.length ?? 0;
      if (page.text === null || length <= 0) throw Object.assign(new Error(`file.read made no progress at byte ${next} of ${path}`), { code: "E_IO" });
      parts.push(page.text);
      next = (page.offset ?? next) + length;
    }
    if (!restarted) return { ...first, text: parts.join(""), truncated: false, offset: 0, length: first.bytes };
  }
  throw Object.assign(new Error(`${path} kept changing while it was read`), { code: "E_REVISION_CONFLICT" });
}

// KAI-156 lane D: the task's outputs/ folder. kairosd confines these rows to that folder (paths are
// relative to outputs/), and the phone may send list and read through the gateway.

/** One regular file under outputs/; `path` is relative to outputs/. */
export type OutputEntry = { path: string; name: string; size: number; mtime_ms: number };
/** `exists` false: no outputs/ folder yet. Entries come newest first. */
export type OutputsListing = { exists: boolean; entries: OutputEntry[]; truncated: boolean };
export type OutputsAction = "reveal" | "open";

export async function listOutputs(bridge: KairosBridge, taskId: string): Promise<OutputsListing> {
  return (await bridge.ksp.call("file.outputs.list", { task_id: taskId })) as OutputsListing;
}

export async function readOutput(bridge: KairosBridge, taskId: string, path: string, window?: { offset: number; length: number }): Promise<FileRead> {
  return (await bridge.ksp.call("file.outputs.read", { task_id: taskId, path, ...(window ?? {}) })) as FileRead;
}

/** A whole output file, page by page, restarting when it changes mid-read (readWholeFile's rules). */
export async function readWholeOutput(bridge: KairosBridge, taskId: string, path: string, attempts = 3): Promise<FileRead> {
  return readWhole((window) => readOutput(bridge, taskId, path, window), path, attempts);
}

/** Reveal in Finder (the empty path is outputs/ itself) or open in the default app, on the Mac. */
export async function openOutput(bridge: KairosBridge, commandId: string, taskId: string, path: string, action: OutputsAction): Promise<{ path: string; action: OutputsAction }> {
  return (await bridge.ksp.call("file.outputs.open", { command_id: commandId, task_id: taskId, path, action })) as { path: string; action: OutputsAction };
}

// KAI-338: resolving chat file links to a Kairos FileRoot and opening/revealing files on this Mac.
export type FileResolveContext = { agent_id?: string; task_id?: string; project_id?: string };
export type FileResolveResult =
  | { status: "root"; root: FileRoot; path: string; name: string; openable: boolean }
  | { status: "root_dir"; root: FileRoot; path: string; name: string }
  | { status: "outside"; abs_path: string; name: string; openable: boolean }
  | { status: "outside_dir"; abs_path: string; name: string }
  | { status: "missing"; reason: "not_found" | "git" | "symlink" | "invalid" };

export async function resolveFile(bridge: Pick<KairosBridge, "ksp">, path: string, context?: FileResolveContext): Promise<FileResolveResult> {
  const body: Record<string, unknown> = { path };
  if (context !== undefined && Object.keys(context).length > 0) body["context"] = context;
  return (await bridge.ksp.call("file.resolve", body)) as FileResolveResult;
}

export type FileOpenTarget = { root: FileRoot; path: string } | { abs_path: string };

/** Reveal in Finder or open a safe file in its default macOS app (receipted, desktop/cli only). */
export async function openFile(bridge: Pick<KairosBridge, "ksp">, commandId: string, target: FileOpenTarget, action: OutputsAction): Promise<{ path: string; action: OutputsAction }> {
  const body: Record<string, unknown> = "abs_path" in target
    ? { command_id: commandId, abs_path: target.abs_path, action }
    : { command_id: commandId, root: target.root, path: target.path, action };
  return (await bridge.ksp.call("file.open", body)) as { path: string; action: OutputsAction };
}

export async function statFiles(bridge: KairosBridge, root: FileRoot, paths: string[]): Promise<FileStat[]> {
  if (root.kind === "dropped") return Promise.all(paths.map((path) => statDropped(dropsOf(bridge), path)));
  const res = (await bridge.ksp.call("file.stat", { root, paths })) as { entries: FileStat[] };
  return res.entries;
}

/** One call per attempt; callers that retry pass the same commandId (M15 section 6.5). */
export async function saveFile(bridge: KairosBridge, commandId: string, root: FileRoot, path: string, text: string, expectedDiskRevision: string | null): Promise<FileSaved> {
  if (root.kind === "dropped") return saveDropped(dropsOf(bridge), path, text, expectedDiskRevision);
  return (await bridge.ksp.call("file.save", { command_id: commandId, root, path, text, expected_disk_revision: expectedDiskRevision })) as FileSaved;
}

/** The KSP error code of a failed call, if any. */
export function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
}

export function errorDetails(error: unknown): Record<string, unknown> {
  const details = typeof error === "object" && error !== null ? (error as { details?: unknown }).details : undefined;
  return typeof details === "object" && details !== null ? (details as Record<string, unknown>) : {};
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// KAI-122 lane H: file.read_bytes, the raw bytes behind the image and PDF viewers.

/** One file.read_bytes page (kairosd BYTES_PAGE_MAX; base64 196,608 characters). */
export const BYTES_PAGE = 147_456;
/** kairosd serves files up to this size (BYTES_FILE_MAX); a larger one answers too_large. */
export const BYTES_FILE_MAX = 25 * 1024 * 1024;

export type FileBytesPage = {
  path: string;
  size: number;
  offset: number;
  length: number;
  data_base64: string;
  media_type: string;
  disk_revision: string | null;
  mtime_ms: number;
  eof: boolean;
  too_large: boolean;
};

export type FileBytes = { path: string; size: number; media_type: string; disk_revision: string | null; data: Uint8Array | null; too_large: boolean };

export async function readBytes(bridge: KairosBridge, root: FileRoot, path: string, window?: { offset: number; length?: number }): Promise<FileBytesPage> {
  if (root.kind === "dropped") return droppedBytesPage(bridge, path, window);
  return (await bridge.ksp.call("file.read_bytes", { root, path, ...(window ?? {}) })) as FileBytesPage;
}

/** One file.read_bytes page of a dropped file (readWholeBytes reads dropped files without base64). */
async function droppedBytesPage(bridge: KairosBridge, path: string, window?: { offset: number; length?: number }): Promise<FileBytesPage> {
  const whole = await readDroppedBytes(dropsOf(bridge), path);
  const offset = Math.max(0, window?.offset ?? 0);
  const data = whole.data?.subarray(offset, offset + (window?.length ?? BYTES_PAGE)) ?? new Uint8Array(0);
  let binary = "";
  for (let i = 0; i < data.length; i += 0x8000) binary += String.fromCharCode(...data.subarray(i, i + 0x8000));
  const mtime = Number(/:(\d+)$/.exec(whole.disk_revision ?? "")?.[1] ?? 0);
  return { path, size: whole.size, offset, length: data.length, data_base64: btoa(binary), media_type: whole.media_type, disk_revision: whole.disk_revision, mtime_ms: mtime, eof: offset + data.length >= whole.size, too_large: whole.too_large };
}

/** Decodes base64 without a 25 MiB string round trip through charCodeAt per call site. */
export function decodeBase64(text: string): Uint8Array {
  const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
  if (typeof native === "function") return native(text);
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/**
 * Reads a whole file's bytes page by page. Every page carries the whole-file disk_revision; when
 * it changes mid-read the read restarts, at most `attempts` times. A file over `maxBytes` (at most
 * kairosd's 25 MiB) answers `too_large` with no data and no further pages.
 */
export async function readWholeBytes(bridge: KairosBridge, root: FileRoot, path: string, opts: { maxBytes?: number; attempts?: number; signal?: { aborted: boolean } } = {}): Promise<FileBytes> {
  if (root.kind === "dropped") return readDroppedBytes(dropsOf(bridge), path, opts);
  const maxBytes = Math.min(opts.maxBytes ?? BYTES_FILE_MAX, BYTES_FILE_MAX);
  const attempts = opts.attempts ?? 3;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const first = await readBytes(bridge, root, path);
    const head = { path: first.path, size: first.size, media_type: first.media_type, disk_revision: first.disk_revision };
    if (first.too_large || first.size > maxBytes) return { ...head, data: null, too_large: true };
    const out = new Uint8Array(first.size);
    let filled = 0;
    let page = first;
    let restarted = false;
    for (;;) {
      if (opts.signal?.aborted === true) throw Object.assign(new Error("read cancelled"), { code: "E_CANCELLED" });
      if (page.disk_revision !== first.disk_revision || page.size !== first.size) { restarted = true; break; }
      const chunk = decodeBase64(page.data_base64);
      if (page.offset !== filled || chunk.length !== page.length || filled + chunk.length > out.length) throw Object.assign(new Error(`file.read_bytes answered an unexpected page at byte ${filled} of ${path}`), { code: "E_IO" });
      out.set(chunk, filled);
      filled += chunk.length;
      if (page.eof || filled >= first.size) break;
      if (chunk.length === 0) throw Object.assign(new Error(`file.read_bytes made no progress at byte ${filled} of ${path}`), { code: "E_IO" });
      page = await readBytes(bridge, root, path, { offset: filled, length: BYTES_PAGE });
    }
    if (!restarted) return { ...head, data: filled === out.length ? out : out.subarray(0, filled), too_large: false };
  }
  throw Object.assign(new Error(`${path} kept changing while it was read`), { code: "E_REVISION_CONFLICT" });
}
