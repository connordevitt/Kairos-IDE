// KSP handlers for M9 section 7.3's cleanup.preview and cleanup.execute, section 6.4's
// workspace.purge, and the closed-status trigger on M8's task.update (KAI-088 lane B; plan.md,
// 2026-11-26: on task resolve or cancel, and since KAI-317 on archive, kairosd retires the task's worktrees). Registration is
// in cleanup-register.ts (pre-lock-safe); this half loads after the singleton lock.
import { GitError } from "@kairos/git";
import { kspError } from "@kairos/ksp/ksp";
import { UUID_V7 } from "@kairos/storage";
import { CleanupError, type CleanupRuntime, type Scope } from "../cleanup/runtime.js";
import type { CleanupKsp } from "./cleanup-register.js";
import { failWith, KspFailure } from "./handlers.js";

const CLOSED = new Set(["resolved", "cancelled"]);

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  if (error instanceof CleanupError || error instanceof GitError) return failWith(kspError(error.code, error.message, error.details));
  const e = error as { code?: string; message?: string; details?: Record<string, unknown> };
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code, e.message ?? e.code, e.details));
  throw error;
}

function scopeOf(body: Record<string, unknown>): Scope {
  const scope = body["scope"] as Record<string, unknown> | undefined;
  if (scope !== undefined && typeof scope["task_id"] === "string") return { task_id: scope["task_id"] };
  if (scope !== undefined && typeof scope["repository_id"] === "string") return { repository_id: scope["repository_id"] };
  if (scope !== undefined && Array.isArray(scope["workspace_ids"])) return { workspace_ids: scope["workspace_ids"] as string[] };
  return failWith(kspError("E_INVALID_ARGUMENT", "scope must name a task_id, a repository_id, or workspace_ids"));
}

/** The KSP bodies over the runtime (loaded after the singleton lock, with storage and Git). */
export function cleanupKspSource(runtime: CleanupRuntime, newId: () => string): CleanupKsp {
  return {
    async preview(body) {
      try {
        return await runtime.preview(scopeOf(body));
      } catch (error) {
        return mapped(error);
      }
    },
    async execute(body, role) {
      try {
        return await runtime.execute(body, role, UUID_V7);
      } catch (error) {
        return mapped(error);
      }
    },
    async purge(body) {
      if (typeof body["command_id"] !== "string" || !UUID_V7.test(body["command_id"])) return failWith(kspError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7"));
      try {
        return { items: await runtime.purgeExpired() };
      } catch (error) {
        return mapped(error);
      }
    },
    async afterTaskUpdate(updated, body, role) {
      // task.update answers { task, receipt } (KAI-091 lane 1); the trigger reads the committed task.
      const task = (updated["task"] ?? {}) as Record<string, unknown>;
      if (body["status"] === undefined && body["archived"] === undefined) return updated;
      // KAI-317: back in the queue (reopened or unarchived): unintegrated worktrees return.
      if (!CLOSED.has(String(task["status"])) && task["archived"] !== true) {
        await runtime.restoreTask(String(task["task_id"]));
        return updated;
      }
      // A phone may archive but not run cleanup (M12): kairosd's own sweep clears that task's worktrees.
      if (role === "remote") return updated;
      // The receipt holds the task change only. Cleanup runs after it, on every resolve, cancel or archive
      // (a replay too: cleanup is idempotent, since retired workspaces leave its scope).
      try {
        const cleanup = await runtime.cleanupTask(String(task["task_id"]), role, newId, UUID_V7);
        return { ...updated, cleanup: { plan_id: cleanup.plan_id, items: cleanup.items, error: null } };
      } catch (error) {
        const e = error as { code?: string; message?: string };
        return { ...updated, cleanup: { plan_id: null, items: [], error: { code: typeof e.code === "string" ? e.code : "E_INTERNAL", message: String(e.message ?? error) } } };
      }
    },
  };
}
