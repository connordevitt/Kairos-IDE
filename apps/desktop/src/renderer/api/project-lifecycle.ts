// KAI-340: typed KSP calls for project archive, cold-storage restore, and permanent deletion.
import type { KairosBridge } from "../bridge.js";
import { asCommandError } from "../commands.js";
import { uuidv7 } from "../uuid.js";

export type ProjectLifecyclePreview = {
  project_id: string;
  name: string;
  state: string;
  task_prefix: string | null;
  action: "archive" | "delete";
  running_agents: { agent_id: string; task_id: string; title: string | null; provider: string; session_id: string }[];
  pending_schedules: { schedule_id: string; title: string; task_id: string }[];
  counts: {
    tasks: number;
    agents: number;
    sessions: number;
    artifacts: number;
    exclusive_artifacts: number;
    shared_artifacts: number;
    reports: number;
  };
  bytes: {
    project_files: number;
    task_files: number;
    exclusive_artifacts: number;
    recordings: number;
    runtimes: number;
    archive_bundle: number;
    total_removable: number;
  };
  vault: { exists: boolean; entry_count: number };
  preserved: {
    project_folder: string | null;
    repository_paths: string[];
    worktree_count: number;
    fallback_workspace_path: string | null;
    fallback_workspace_non_empty: boolean;
  };
  sync: { enabled: boolean; peer_count: number; other_holders: string[] };
  backups_enabled: boolean;
};

export type ArchivedProjectItem = {
  project_id: string;
  name: string;
  archived_at: number | null;
  archive_path: string | null;
  archive_bytes: number | null;
  archive_sha256: string | null;
  summary: {
    tasks?: number;
    agents?: number;
    sessions?: number;
    former_task_prefix?: string | null;
    workspace_preserved_path?: string | null;
  } | null;
};

export type ArchiveProjectResult = {
  project_id: string;
  name: string;
  archived_at: number;
  archive_path: string;
  archive_bytes: number;
  archive_sha256: string;
  stopped_agents: number;
  cancelled_schedules: number;
  preserved_workspace_path: string | null;
};

export type RestoreProjectResult = {
  project_id: string;
  name: string;
  task_prefix: string | null;
  restored: Record<string, number>;
};

export type DeleteProjectResult = {
  project_id: string;
  name: string;
  scope: "local" | "everywhere";
  stopped_agents: number;
  cancelled_schedules: number;
  removed: Record<string, number>;
  vault_deleted: boolean;
  preserved_workspace_path: string | null;
};

const UNSUPPORTED_CODES: ReadonlySet<string> = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED"]);

export class ProjectLifecycleApiError extends Error {
  readonly code: string;
  readonly unsupported: boolean;
  readonly details?: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
    this.unsupported = UNSUPPORTED_CODES.has(code) || /E_UNKNOWN_TYPE|E_IPC_DENIED|not on the desktop allowlist/.test(message);
  }
}

export function lifecycleErrorMessage(error: unknown): string {
  if (error instanceof ProjectLifecycleApiError) {
    return error.unsupported ? "Update the Kairos background service to archive or delete projects." : error.message;
  }
  const e = asCommandError(error);
  const apiErr = new ProjectLifecycleApiError(e.code, e.message, e.details);
  return apiErr.unsupported ? "Update the Kairos background service to archive or delete projects." : apiErr.message;
}

async function call<T>(bridge: KairosBridge, type: string, body: Record<string, unknown>): Promise<T> {
  try {
    return (await bridge.ksp.call(type, body)) as T;
  } catch (error) {
    const e = asCommandError(error);
    throw new ProjectLifecycleApiError(e.code, e.message, e.details);
  }
}

export function previewProjectLifecycle(bridge: KairosBridge, projectId: string, action: "archive" | "delete"): Promise<ProjectLifecyclePreview> {
  return call(bridge, "project.lifecycle.preview", { project_id: projectId, action });
}

export async function listArchivedProjects(bridge: KairosBridge): Promise<ArchivedProjectItem[]> {
  const res = await call<{ archived: ArchivedProjectItem[] }>(bridge, "project.archive.list", {});
  return res.archived ?? [];
}

export function archiveProject(bridge: KairosBridge, projectId: string): Promise<ArchiveProjectResult> {
  return call(bridge, "project.archive", { command_id: uuidv7(), project_id: projectId });
}

export function restoreProject(bridge: KairosBridge, projectId: string, taskPrefix?: string | null): Promise<RestoreProjectResult> {
  return call(bridge, "project.restore", {
    command_id: uuidv7(),
    project_id: projectId,
    ...(taskPrefix !== undefined ? { task_prefix: taskPrefix } : {}),
  });
}

export function deleteProject(
  bridge: KairosBridge,
  projectId: string,
  scope: "local" | "everywhere",
  confirmName: string,
): Promise<DeleteProjectResult> {
  return call(bridge, "project.delete", {
    command_id: uuidv7(),
    project_id: projectId,
    scope,
    confirm_name: confirmName,
  });
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
