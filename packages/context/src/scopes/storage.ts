// KAI-316: flat-on-disk scope fact storage (`projects/<project_id>/scopes/<scope_id>/data.md`).
// Keeping scope files flat by immutable `scope_id` means reparenting or grouping scopes inside
// `scopes.json` never moves files, breaks paths, or creates rename races. Reuses M6's exact fact
// rules, atomic 0600 temp+fsync+rename discipline, symlink checks, and per-path async mutex, plus
// adds ancestor deduplication against `project/data.md` and every parent scope file.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checkPath, MAX_WRITE_ATTEMPTS, PROJECT_ID_PATTERN, withPathLock } from "../placement/pipeline.js";
import { appendedContent, checkFactText, containsLine, storedLine } from "../placement/rules.js";
import type { ReceiptCode, ReceiptOutcome, ReceiptStage } from "../placement/types.js";

/** Default byte cap per scope `data.md` file (provisional, mirrors M6 task scope budget). */
export const DEFAULT_SCOPE_BUDGET_BYTES = 2_000;
/** Immutable scope ID segment (matches @kairos/domain/scopes `SCOPE_ID_PATTERN`). */
export const SCOPE_FILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface ScopeFactReceipt {
  receipt_id: string;
  item_id: string;
  placer_id: string;
  stage: ReceiptStage;
  outcome: ReceiptOutcome;
  code: ReceiptCode | null;
  reason: string | null;
  project_id: string;
  scope_id: string;
  path: string | null;
  added: boolean;
  file_bytes: number | null;
  limit_bytes: number | null;
  placed_at: string | null;
}

export interface PlaceScopeFactRequest {
  item_id: string;
  placer_id?: string;
  project_id: string;
  scope_id: string;
  /** Ancestor scope IDs (root -> direct parent, excluding `scope_id`) checked for duplicates. */
  ancestor_scope_ids?: readonly string[];
  text: string;
  limit_bytes?: number;
  now?: () => string;
}

/** Relative POSIX path under `<support>` built strictly from validated IDs. */
export function scopeFactPath(projectId: string, scopeId: string): string {
  return ["projects", projectId, "scopes", scopeId, "data.md"].join("/");
}

/** Validates whether a stored fact line already exists in `project/data.md` or any ancestor scope. */
export function hasAncestorDuplicate(line: string, ancestorContents: readonly string[]): boolean {
  return ancestorContents.some((content) => containsLine(content, line));
}

async function readIfPresent(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function makeScopeReceipt(
  placerId: string,
  itemId: string,
  projectId: string,
  scopeId: string,
  stage: ReceiptStage,
  outcome: ReceiptOutcome,
  fields: Partial<Omit<ScopeFactReceipt, "receipt_id" | "item_id" | "placer_id" | "project_id" | "scope_id" | "stage" | "outcome">> = {},
): ScopeFactReceipt {
  return {
    receipt_id: `${placerId}:${itemId}`,
    item_id: itemId,
    placer_id: placerId,
    stage,
    outcome,
    code: fields.code ?? null,
    reason: fields.reason ?? null,
    project_id: projectId,
    scope_id: scopeId,
    path: fields.path ?? null,
    added: fields.added ?? false,
    file_bytes: fields.file_bytes ?? null,
    limit_bytes: fields.limit_bytes ?? null,
    placed_at: fields.placed_at ?? null,
  };
}

/**
 * Validates, ancestor-deduplicates, budgets, and atomically writes one durable fact line to
 * `<root>/projects/<project_id>/scopes/<scope_id>/data.md`.
 */
export async function placeScopeFact(root: string, request: PlaceScopeFactRequest): Promise<ScopeFactReceipt> {
  const placerId = request.placer_id ?? "kairosd";
  const limit = request.limit_bytes ?? DEFAULT_SCOPE_BUDGET_BYTES;
  const now = request.now ?? (() => new Date().toISOString());
  const fail = (stage: ReceiptStage, code: ReceiptCode, reason: string, extra: Partial<ScopeFactReceipt> = {}) =>
    makeScopeReceipt(
      placerId,
      request.item_id,
      request.project_id,
      request.scope_id,
      stage,
      code === "R_DUPLICATE" ? "duplicate" : stage === "write" ? "failed" : "rejected",
      { code, reason, ...extra },
    );

  if (!PROJECT_ID_PATTERN.test(request.project_id) || request.project_id === "." || request.project_id === "..") {
    return fail("validate", "R_UNKNOWN_TARGET", `Project "${request.project_id}" is not a valid ID.`);
  }
  if (!SCOPE_FILE_ID_PATTERN.test(request.scope_id) || request.scope_id === "." || request.scope_id === "..") {
    return fail("validate", "R_UNKNOWN_TARGET", `Scope "${request.scope_id}" is not a valid ID.`);
  }
  const checkedText = checkFactText(request.text);
  if (!checkedText.ok) return fail("validate", checkedText.code, checkedText.reason);

  const relPath = scopeFactPath(request.project_id, request.scope_id);
  const line = storedLine(checkedText.fact);

  // Ancestor dedup: check `projects/<id>/data.md` and every ancestor scope's `data.md`.
  const ancestorPaths = [
    join("projects", request.project_id, "data.md"),
    ...(request.ancestor_scope_ids ?? [])
      .filter((id) => SCOPE_FILE_ID_PATTERN.test(id) && id !== request.scope_id)
      .map((id) => scopeFactPath(request.project_id, id)),
  ];
  const ancestorContents: string[] = [];
  for (const ap of ancestorPaths) {
    try {
      ancestorContents.push(await readIfPresent(join(root, ap)));
    } catch {
      /* unreadable ancestor does not bypass write path checks */
    }
  }
  if (hasAncestorDuplicate(line, ancestorContents)) {
    return fail("validate", "R_DUPLICATE", "The line is already present in an ancestor scope or project data.md.", { path: relPath });
  }

  return withPathLock(join(root, relPath), async () => {
    let safe;
    try {
      safe = await checkPath(root, relPath);
    } catch (error) {
      return fail("write", "R_IO", (error as Error).message, { path: relPath });
    }
    if (!safe.ok) return fail("write", safe.code, safe.reason, { path: relPath });
    const target = safe.absolute;

    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      let existing = "";
      try {
        existing = await readIfPresent(target);
      } catch (error) {
        return fail("write", "R_IO", (error as Error).message, { path: relPath });
      }
      if (containsLine(existing, line)) {
        return fail("validate", "R_DUPLICATE", "The line is already in the scope file.", { path: relPath });
      }
      const next = appendedContent(existing, line);
      const afterBytes = Buffer.byteLength(next, "utf8");
      if (afterBytes > limit) {
        return fail("budget", "R_BUDGET_EXCEEDED", `The scope file would hold ${afterBytes} bytes; the scope budget is ${limit}.`, {
          path: relPath,
          file_bytes: afterBytes,
          limit_bytes: limit,
        });
      }
      const beforeHash = sha256(existing);
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      } catch (error) {
        return fail("write", "R_IO", (error as Error).message, { path: relPath });
      }
      const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${attempt}.${Date.now()}.tmp`);
      let handle;
      try {
        handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
        await handle.writeFile(next, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
      } catch (error) {
        if (handle !== undefined) await handle.close().catch(() => {});
        await rm(temp, { force: true });
        return fail("write", "R_IO", (error as Error).message, { path: relPath });
      }
      // Re-verify symlink safety and external concurrent edit before atomic rename.
      try {
        const info = await lstat(target).catch((err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? null : Promise.reject(err)));
        if (info !== null && (info.isSymbolicLink() || !info.isFile())) {
          await rm(temp, { force: true });
          return fail("write", info?.isSymbolicLink() ? "R_PATH_SYMLINK" : "R_NOT_REGULAR_FILE", "Target changed to an unsafe entry.", { path: relPath });
        }
        const current = await readIfPresent(target);
        if (sha256(current) !== beforeHash) {
          await rm(temp, { force: true });
          continue;
        }
        await rename(temp, target);
        return makeScopeReceipt(placerId, request.item_id, request.project_id, request.scope_id, "write", "placed", {
          path: relPath,
          added: true,
          file_bytes: afterBytes,
          limit_bytes: limit,
          placed_at: now(),
        });
      } catch (error) {
        await rm(temp, { force: true });
        return fail("write", "R_IO", (error as Error).message, { path: relPath });
      }
    }
    return fail("write", "R_CONCURRENT_EDIT", "External edits conflicted across retries.", { path: relPath });
  });
}

/** Reads a scope file's fact lines safely without following symlinks. Missing file reads as empty. */
export async function readScopeFactLines(root: string, projectId: string, scopeId: string): Promise<{ path: string; lines: string[]; bytes: number }> {
  const relPath = scopeFactPath(projectId, scopeId);
  if (!PROJECT_ID_PATTERN.test(projectId) || !SCOPE_FILE_ID_PATTERN.test(scopeId)) {
    throw new Error("Invalid project or scope ID.");
  }
  const parts = relPath.split("/");
  for (let i = 0; i < parts.length - 1; i += 1) {
    try {
      const info = await lstat(join(root, ...parts.slice(0, i + 1)));
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`Scope path component is not a plain directory: ${parts.slice(0, i + 1).join("/")}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: relPath, lines: [], bytes: 0 };
      throw error;
    }
  }
  let handle;
  try {
    handle = await open(join(root, ...parts), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: relPath, lines: [], bytes: 0 };
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`Scope data is not a regular file: ${relPath}`);
    const buffer = await handle.readFile();
    return { path: relPath, lines: buffer.toString("utf8").split(/\r?\n/), bytes: buffer.length };
  } finally {
    await handle.close();
  }
}
