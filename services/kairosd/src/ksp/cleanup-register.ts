// Pre-lock-safe registration for cleanup.preview, cleanup.execute, workspace.purge, and the
// closed-status trigger on task.update (KAI-088 lane B). task.update itself is a setup mutation
// (KAI-091 lane 1, setup-register.ts), which runs this trigger after the task commits. Storage, Git,
// and the cleanup runtime load with the coordinator's step 4, after the singleton lock;
// ksp/cleanup.ts implements the bodies.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "./handlers.js";

export interface CleanupKsp {
  preview(body: Record<string, unknown>): Promise<object>;
  execute(body: Record<string, unknown>, role: string): Promise<object>;
  purge(body: Record<string, unknown>): Promise<object>;
  /** Runs the task's cleanup when a committed task.update finished it, or restores its worktrees when one reopened it. */
  afterTaskUpdate(updated: Record<string, unknown>, body: Record<string, unknown>, role: string): Promise<object>;
}

/**
 * `source()` is null until step 4 builds the runtime. Mutations also wait for kairosd's `ready`
 * (`ready()`): recovery may still be driving an open cleanup.
 */
export function registerCleanup(handlers: HandlerRegistry, source: () => CleanupKsp | null, ready: () => boolean): void {
  const need = (mutation: boolean, readonlyConnection: boolean, role?: string): CleanupKsp => {
    if (mutation && readonlyConnection) return failWith(kspError("E_PROTOCOL_MAJOR", "cleanup requires a compatible writable connection"));
    if (role !== undefined && role !== "cli" && role !== "desktop") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop and cli may change tasks and workspaces"));
    const s = source();
    if (s === null || (mutation && !ready())) return failWith(kspError("E_NOT_READY", "kairosd is still recovering"));
    return s;
  };
  handlers
    .register("cleanup.preview", (request, body) => need(false, request.readonly).preview(body))
    .register("cleanup.execute", (request, body) => need(true, request.readonly, request.role).execute(body, request.role))
    .register("workspace.purge", (request, body) => need(true, request.readonly, request.role).purge(body));
}

const CLOSING = new Set(["resolved", "cancelled"]);

/**
 * task.update's finished-task trigger for registerSetup. A resolve, cancel or archive waits for kairosd's
 * `ready`, as before (recovery may still be driving an open cleanup); other edits never wait.
 */
export function cleanupTaskTrigger(source: () => CleanupKsp | null, ready: () => boolean): TaskUpdateTrigger {
  return {
    before(body) {
      if ((CLOSING.has(String(body["status"])) || body["archived"] === true) && (source() === null || !ready())) failWith(kspError("E_NOT_READY", "kairosd is still recovering"));
    },
    after: (updated, body, role) => source()?.afterTaskUpdate(updated, body, role) ?? Promise.resolve(updated),
  };
}

export type TaskUpdateTrigger = {
  before(body: Record<string, unknown>): void;
  after(updated: Record<string, unknown>, body: Record<string, unknown>, role: string): Promise<object>;
};
