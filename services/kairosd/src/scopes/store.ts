// KAI-316: single-writer store for `<support>/projects/<project_id>/scopes.json`.
// Mirrors `development/store.ts` and reuses its symlink-safe read and atomic 0600 write helpers.
// kairosd is the only writer; a malformed or symlinked file throws and is never overwritten.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertId } from "@kairos/context";
import {
  SCOPES_FILE_NAME,
  defaultProjectScopes,
  encodeProjectScopes,
  parseProjectScopes,
  type ProjectScopes,
} from "@kairos/domain/scopes";
import { checkNotLink, readText, writeOwnerOnly } from "../development/store.js";

export interface ScopeStore {
  projectDir(projectId: string): string;
  scopesPath(projectId: string): string;
  /** Returns null when `scopes.json` does not exist. Throws on symlink or malformed JSON. */
  load(projectId: string): Promise<ProjectScopes | null>;
  /** Locked read-modify-write. Writes nothing if canonical JSON bytes are unchanged (when file already existed). */
  mutate(projectId: string, body: (s: ProjectScopes) => void | Promise<void>): Promise<{ scopes: ProjectScopes; written: boolean; created: boolean }>;
}

export interface ScopeStoreOptions {
  support: string;
  now?: () => string;
  written?: (event: { projectId: string; scopes: ProjectScopes; created: boolean }) => void | Promise<void>;
}

export function createScopeStore(options: ScopeStoreOptions): ScopeStore {
  const now = options.now ?? (() => new Date().toISOString());
  const locks = new Map<string, Promise<void>>();

  async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => next);
    locks.set(key, chained);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (locks.get(key) === chained) locks.delete(key);
    }
  }

  const projectDir = (projectId: string): string => {
    assertId("project", projectId);
    return join(options.support, "projects", projectId);
  };

  const scopesPath = (projectId: string): string => join(projectDir(projectId), SCOPES_FILE_NAME);

  async function loadUnlocked(projectId: string): Promise<{ scopes: ProjectScopes | null; raw: string | null }> {
    const dir = projectDir(projectId);
    const file = scopesPath(projectId);
    if (!(await checkNotLink(dir))) return { scopes: null, raw: null };
    await checkNotLink(file);
    const raw = await readText(file);
    if (raw === null) return { scopes: null, raw: null };
    return { scopes: parseProjectScopes(raw), raw };
  }

  return {
    projectDir,
    scopesPath,
    async load(projectId) {
      return (await loadUnlocked(projectId)).scopes;
    },
    async mutate(projectId, body) {
      const file = scopesPath(projectId);
      return withLock(file, async () => {
        const { scopes: existing, raw } = await loadUnlocked(projectId);
        const created = existing === null;
        const current = existing ?? defaultProjectScopes(now());
        const beforeTimestamp = current.updatedAt;
        const beforeBytes = raw ?? "";
        await body(current);
        const candidateBytes = encodeProjectScopes(current);
        if (!created && candidateBytes === beforeBytes) {
          return { scopes: current, written: false, created: false };
        }
        if (current.updatedAt === beforeTimestamp) current.updatedAt = now();
        const finalBytes = encodeProjectScopes(current);
        await mkdir(projectDir(projectId), { recursive: true, mode: 0o700 });
        await writeOwnerOnly(file, finalBytes);
        await options.written?.({ projectId, scopes: current, created });
        return { scopes: current, written: true, created };
      });
    },
  };
}
