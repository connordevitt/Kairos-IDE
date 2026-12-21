// Read the daemon-held context service's scopes, then use the same pure selector as the token harness.
// Failures propagate to the pipeline's empty-block-and-warning fallback; capture never gates launch.
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import {
  assertId,
  readScopeFactLines,
  selectHierarchicalLaunchContext,
  selectLaunchContext,
  type ContextFiles,
  type ScopeFile,
  type ScopedLaunchFile,
} from "@kairos/context";
import { isAppProject } from "@kairos/domain/project-rules";
import { activeScopeChain, type ProjectScopes } from "@kairos/domain/scopes";
import type { ContextSource } from "./pipeline.js";

/** Ordinary configuration defaults from the scoped-context design; callers may supply settings. */
export const DEFAULT_LAUNCH_BUDGET = { x_tokens: 800, h_tokens: 799 } as const;

export interface LaunchScopesSource {
  enabled(): boolean;
  load(projectId: string): Promise<ProjectScopes | null>;
}

async function scopeFile(support: string, scope: ScopeFile["scope"], target: string): Promise<ScopeFile> {
  assertId(scope, target);
  const parts = scope === "user" ? ["user", "data.md"] : [scope === "project" ? "projects" : "tasks", target, "data.md"];
  const path = join(support, ...parts);
  const file = { scope, target_id: target, path, lines: [] as string[] };
  try {
    // Check each directory and use O_NOFOLLOW for the leaf. Scope data must not follow symlinks.
    for (let i = 0; i < parts.length; i += 1) {
      const dir = await lstat(join(support, ...parts.slice(0, i)));
      if (dir.isSymbolicLink() || !dir.isDirectory()) throw new Error("context scope has an unsafe directory");
    }
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw new Error("context data is not a regular file");
      file.lines = (await handle.readFile("utf8")).split(/\r?\n/);
    } finally {
      await handle.close();
    }
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return file;
    throw error;
  }
}

/** The production factory guarantees original numeric selector metadata, including empty output. */
export type SelectorContextSource = (input: Parameters<ContextSource>[0]) => Promise<ReturnType<typeof selectLaunchContext> & { metadata_kind: "selector" }>;

export function createLaunchContextSource(
  files: Pick<ContextFiles, "support">,
  budget: { x_tokens: number; h_tokens: number } = DEFAULT_LAUNCH_BUDGET,
  scopes?: LaunchScopesSource,
): SelectorContextSource {
  return async ({ task_key, project_id }) => {
    // Snapshot the actual configuration used by this selection, including its failure path.
    const configured = { x_tokens: budget.x_tokens, h_tokens: budget.h_tokens };
    try {
      const user = await scopeFile(files.support, "user", "user");
      // KAI-187: All's data.md is the user scope, already read above, so an All task has no project scope file.
      const isProject = project_id !== null && !isAppProject(project_id);
      const project = !isProject ? { scope: "project" as const, target_id: "", path: "", lines: [] } : await scopeFile(files.support, "project", project_id);
      const task = await scopeFile(files.support, "task", task_key);
      if (isProject && scopes !== undefined && scopes.enabled()) {
        try {
          const registry = await scopes.load(project_id);
          if (registry !== null && registry.enabled) {
            const chain = activeScopeChain(registry, task_key);
            if (chain.length > 0) {
              const scopeFiles: ScopedLaunchFile[] = [];
              for (const node of chain) {
                const loaded = await readScopeFactLines(files.support, project_id, node.id);
                if (loaded.lines.length > 0) {
                  scopeFiles.push({
                    scope_id: node.id,
                    name: node.name,
                    path: join(files.support, loaded.path),
                    lines: loaded.lines,
                  });
                }
              }
              if (scopeFiles.length > 0) {
                return { ...selectHierarchicalLaunchContext({ ...configured, user, project, task, scopes: scopeFiles }), metadata_kind: "selector" as const };
              }
            }
          }
        } catch {
          // A malformed or unreadable scopes.json never blocks a launch; fall back to flat M6 selection.
        }
      }
      return { ...selectLaunchContext({ ...configured, user, project, task }), metadata_kind: "selector" as const };
    } catch (cause) {
      const error = new Error(cause instanceof Error ? cause.message : "context selection failed", { cause });
      Object.assign(error, { selection_budget: { x_tokens: configured.x_tokens, cap_tokens: configured.h_tokens } });
      throw error;
    }
  };
}
