// KAI-340: KSP handler registration for project archive, restore, preview, list, and delete.
// Desktop & CLI only; refused for agents, paired phones, and peer hosts.
import { inputHash, kspError } from "@kairos/ksp/ksp";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import { ProjectLifecycleError, type ProjectLifecycleService } from "./service.js";

export const PROJECT_LIFECYCLE_TYPES = [
  "project.lifecycle.preview",
  "project.archive.list",
  "project.archive",
  "project.restore",
  "project.delete",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function requireProjectId(obj: Record<string, unknown>): string {
  const id = obj["project_id"];
  if (typeof id !== "string" || !UUID_RE.test(id)) {
    return failWith(kspError("E_INVALID_ARGUMENT", "project_id must be a UUID"));
  }
  return id;
}

function requireCommandId(obj: Record<string, unknown>): string {
  const id = obj["command_id"];
  if (typeof id !== "string" || !UUID_V7_RE.test(id)) {
    return failWith(kspError("E_INVALID_ARGUMENT", "command_id must be a lowercase UUIDv7"));
  }
  return id;
}

function requireRole(request: { role: string }): void {
  if (request.role !== "desktop" && request.role !== "cli") {
    return failWith(kspError("E_ROLE_FORBIDDEN", "project archive and deletion are allowed only from desktop or CLI"));
  }
}

function translateError(error: unknown): never {
  if (error instanceof ProjectLifecycleError) {
    return failWith(kspError(error.code, error.message, error.details));
  }
  throw error;
}

function makeReceipt(commandId: string, type: string, hashed: Record<string, unknown>): {
  command_id: string;
  type: string;
  input_hash: string;
  committed_at: string;
  replayed: boolean;
} {
  return {
    command_id: commandId,
    type,
    input_hash: inputHash(hashed),
    committed_at: new Date().toISOString(),
    replayed: false,
  };
}

export function registerProjectLifecycle(
  handlers: HandlerRegistry,
  getService: () => Promise<ProjectLifecycleService>,
): void {
  handlers.register("project.lifecycle.preview", async (request, body) => {
    requireRole(request);
    const projectId = requireProjectId(body);
    const action = body["action"];
    if (action !== "archive" && action !== "delete") {
      return failWith(kspError("E_INVALID_ARGUMENT", "action must be archive or delete"));
    }
    try {
      const service = await getService();
      return await service.preview(projectId, action);
    } catch (error) {
      translateError(error);
    }
  });

  handlers.register("project.archive.list", async (request) => {
    requireRole(request);
    try {
      const service = await getService();
      return { archived: await service.listArchived() };
    } catch (error) {
      translateError(error);
    }
  });

  handlers.register("project.archive", async (request, body) => {
    requireRole(request);
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "project.archive requires a compatible writable connection"));
    const commandId = requireCommandId(body);
    const projectId = requireProjectId(body);
    try {
      const service = await getService();
      const result = await service.archive(projectId);
      return { ...result, receipt: makeReceipt(commandId, "project.archive", { project_id: projectId }) };
    } catch (error) {
      translateError(error);
    }
  });

  handlers.register("project.restore", async (request, body) => {
    requireRole(request);
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "project.restore requires a compatible writable connection"));
    const commandId = requireCommandId(body);
    const projectId = requireProjectId(body);
    const taskPrefix = body["task_prefix"] === undefined ? undefined : body["task_prefix"] === null ? null : String(body["task_prefix"]);
    try {
      const service = await getService();
      const result = await service.restore(projectId, taskPrefix === undefined ? {} : { taskPrefix });
      const hashed = { project_id: projectId, ...(taskPrefix === undefined ? {} : { task_prefix: taskPrefix }) };
      return { ...result, receipt: makeReceipt(commandId, "project.restore", hashed) };
    } catch (error) {
      translateError(error);
    }
  });

  handlers.register("project.delete", async (request, body) => {
    requireRole(request);
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "project.delete requires a compatible writable connection"));
    const commandId = requireCommandId(body);
    const projectId = requireProjectId(body);
    const scope = body["scope"] === "everywhere" ? "everywhere" : body["scope"] === "local" ? "local" : null;
    if (scope === null) return failWith(kspError("E_INVALID_ARGUMENT", "scope must be local or everywhere"));
    const confirmName = typeof body["confirm_name"] === "string" ? body["confirm_name"] : "";
    try {
      const service = await getService();
      const result = await service.deleteProject(projectId, { scope, confirmName });
      return { ...result, receipt: makeReceipt(commandId, "project.delete", { project_id: projectId, scope, confirm_name: confirmName }) };
    } catch (error) {
      translateError(error);
    }
  });
}
