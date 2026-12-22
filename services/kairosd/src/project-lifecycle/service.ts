// KAI-340: project archive, restore, permanent delete, preview, startup recovery, and peer sync
// reaction orchestrator.
import { lstat, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import { readVault, vaultPath } from "../vault/store.js";
import { readBooleanSetting } from "../context/placement.js";
import {
  buildArchiveBundle,
  cleanupProjectFiles,
  collectSafeFiles,
  dirFileStats,
  extractArchiveBundle,
  fileExistsRegular,
  findTaskAliasSymlinks,
  isDirNonEmpty,
  resolveArchivePath,
  verifyArchiveBundle,
  type ArchiveExcludedItem,
  type ArchiveFileRole,
  type ArchiveInputFile,
  type ArchiveSummary,
} from "./bundle.js";
import type { ArchivedProjectRow, ProjectLifecycleSnapshot } from "./store.js";

export type LifecycleError = { code: "E_REFUSED" | "E_NOT_FOUND" | "E_CONFLICT" | "E_INVALID_ARGUMENT" | "E_INTERNAL"; message: string; details?: Record<string, unknown> };

export interface LifecycleStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
}

export class ProjectLifecycleError extends Error {
  readonly code: LifecycleError["code"];
  readonly details?: Record<string, unknown> | undefined;
  constructor(
    code: LifecycleError["code"],
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export interface ProjectLifecycleDeps {
  support: string;
  storage: LifecycleStorage;
  /** Stops a live session through the PTY host (launch/terminate.ts). Optional in storage-only tests. */
  terminateSession?: (agent: { agent_id: string; session_id: string; runtime_epoch: number }) => Promise<void>;
  /** Called after project DB state changes so UI subscribers refresh and file watchers update. */
  onChanged?: (projectId: string, state: "active" | "archived" | "deleted") => void;
  /** Checks whether daily SQLite backups are enabled (for Delete disclosure). */
  backupsEnabled?: () => boolean;
  now?: () => number;
  trace?: (event: string, detail?: Record<string, unknown>) => void;
}

export type PreviewResult = {
  project_id: string;
  name: string;
  state: string;
  task_prefix: string | null;
  action: "archive" | "delete";
  running_agents: { agent_id: string; task_id: string; title: string | null; provider: string; session_id: string }[];
  pending_schedules: { schedule_id: string; title: string; task_id: string }[];
  counts: ProjectLifecycleSnapshot["counts"];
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
  sync: ProjectLifecycleSnapshot["sync"];
  backups_enabled: boolean;
};

async function collectPlacementFiles(support: string, taskKeys: Set<string>, sessionIds: Set<string>): Promise<string[]> {
  const dir = join(support, "tracking", "placements");
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const base = entry.name.slice(0, -5);
    if (sessionIds.has(base) || taskKeys.has(base)) {
      out.push(`tracking/placements/${entry.name}`);
    }
  }
  return out;
}

async function artifactBytes(support: string, hashes: readonly string[]): Promise<number> {
  let total = 0;
  for (const h of hashes) {
    if (!/^[0-9a-f]{64}$/.test(h)) continue;
    try {
      const info = await lstat(join(support, "artifacts", "sha256", h.slice(0, 2), h));
      if (info.isFile()) total += info.size;
    } catch {
      /* missing blob */
    }
  }
  return total;
}

async function vaultSummary(support: string, projectId: string): Promise<{ exists: boolean; entry_count: number }> {
  try {
    const file = await readVault(support, projectId);
    if (file === null) return { exists: false, entry_count: 0 };
    return { exists: true, entry_count: Object.keys(file.entries).length };
  } catch {
    // Vault exists but cannot be parsed: report existence without leaking contents.
    const exists = await fileExistsRegular(vaultPath(support, projectId)).catch(() => false);
    return { exists, entry_count: 0 };
  }
}

export class ProjectLifecycleService {
  private readonly deps: ProjectLifecycleDeps;
  readonly #now: () => number;
  readonly #trace: (event: string, detail?: Record<string, unknown>) => void;

  constructor(deps: ProjectLifecycleDeps) {
    this.deps = deps;
    this.#now = deps.now ?? (() => Date.now());
    this.#trace = deps.trace ?? (() => {});
  }

  async #snapshot(projectId: string): Promise<ProjectLifecycleSnapshot> {
    const snap = await this.deps.storage.query<ProjectLifecycleSnapshot | null>("project.lifecycle.get", { project_id: projectId });
    if (snap === null || snap.project.state === "deleted") {
      throw new ProjectLifecycleError("E_NOT_FOUND", "Project not found.");
    }
    return snap;
  }

  async #stopRunningAgents(snap: ProjectLifecycleSnapshot): Promise<void> {
    const stop = this.deps.terminateSession;
    if (stop === undefined || snap.running_agents.length === 0) return;
    for (const a of snap.running_agents) {
      try {
        await stop({ agent_id: a.agent_id, session_id: a.session_id, runtime_epoch: a.runtime_epoch });
      } catch (error) {
        this.#trace("project_lifecycle.terminate_warning", {
          project_id: snap.project.id,
          session_id: a.session_id,
          error: (error as Error).message,
        });
      }
    }
  }

  #backupsOn(): boolean {
    if (this.deps.backupsEnabled !== undefined) return this.deps.backupsEnabled();
    try {
      return readBooleanSetting(this.deps.support, "backups.enabled");
    } catch {
      return false;
    }
  }

  async listArchived(): Promise<ArchivedProjectRow[]> {
    return this.deps.storage.query<ArchivedProjectRow[]>("project.lifecycle.archived_list", {});
  }

  async preview(projectId: string, action: "archive" | "delete"): Promise<PreviewResult> {
    if (projectId === APP_PROJECT_ID) {
      throw new ProjectLifecycleError("E_REFUSED", 'The built-in "All" project cannot be archived or deleted.');
    }
    const snap = await this.#snapshot(projectId);
    if (action === "archive" && snap.project.state !== "active") {
      throw new ProjectLifecycleError("E_REFUSED", "Only active projects can be archived.");
    }

    const projectDir = join(this.deps.support, "projects", projectId);
    const fallbackWs = join(projectDir, "workspace");
    const wsNonEmpty = await isDirNonEmpty(fallbackWs);
    const projStats = await dirFileStats(projectDir, { skipDirNames: new Set(["workspace"]) });
    let taskBytes = 0;
    for (const key of snap.task_keys) {
      taskBytes += (await dirFileStats(join(this.deps.support, "tasks", key))).bytes;
    }
    let recBytes = 0;
    for (const sid of snap.session_ids) {
      recBytes += (await dirFileStats(join(this.deps.support, "recordings", sid))).bytes;
    }
    let rtBytes = 0;
    for (const rid of snap.runtime_ids) {
      rtBytes += (await dirFileStats(join(this.deps.support, "runtimes", rid))).bytes;
    }
    const artBytes = await artifactBytes(this.deps.support, snap.exclusive_artifact_hashes);
    const vault = await vaultSummary(this.deps.support, projectId);
    const bundleBytes = snap.project.archive_bytes ?? 0;

    return {
      project_id: projectId,
      name: snap.project.name,
      state: snap.project.state,
      task_prefix: snap.project.task_prefix,
      action,
      running_agents: snap.running_agents.map(({ agent_id, task_id, title, provider, session_id }) => ({ agent_id, task_id, title, provider, session_id })),
      pending_schedules: snap.pending_schedules.map(({ schedule_id, title, task_id }) => ({ schedule_id, title, task_id })),
      counts: snap.counts,
      bytes: {
        project_files: projStats.bytes,
        task_files: taskBytes,
        exclusive_artifacts: artBytes,
        recordings: recBytes,
        runtimes: rtBytes,
        archive_bundle: bundleBytes,
        total_removable: projStats.bytes + taskBytes + artBytes + recBytes + rtBytes + (action === "delete" ? bundleBytes : 0),
      },
      vault,
      preserved: {
        project_folder: snap.project_folder,
        repository_paths: snap.repository_paths,
        worktree_count: snap.worktree_count,
        fallback_workspace_path: wsNonEmpty ? fallbackWs : null,
        fallback_workspace_non_empty: wsNonEmpty,
      },
      sync: snap.sync,
      backups_enabled: this.#backupsOn(),
    };
  }

  async archive(projectId: string, options: { emitSync?: boolean } = {}): Promise<{
    project_id: string;
    name: string;
    archived_at: number;
    archive_path: string;
    archive_bytes: number;
    archive_sha256: string;
    stopped_agents: number;
    cancelled_schedules: number;
    preserved_workspace_path: string | null;
  }> {
    if (projectId === APP_PROJECT_ID) {
      throw new ProjectLifecycleError("E_REFUSED", 'The built-in "All" project cannot be archived.');
    }
    const snap = await this.#snapshot(projectId);
    if (snap.project.state !== "active") {
      throw new ProjectLifecycleError("E_REFUSED", `Project is currently ${snap.project.state}.`);
    }

    const now = this.#now();
    await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: projectId, state: "archiving" });
    try {
      await this.#stopRunningAgents(snap);
      const schedOut = (await this.deps.storage.apply("project.lifecycle.cancel_schedules", { project_id: projectId, now })).result as { cancelled: number };

      const dump = await this.deps.storage.query<{
        schema_version: number;
        host_id: string;
        tables: Record<string, Record<string, unknown>[]>;
        task_aliases: { old_key: string; task_key: string; task_id: string }[];
        exclusive_artifact_hashes: string[];
        shared_artifact_refs: { artifact_id: string; sha256: string; size: number }[];
        task_keys: string[];
        session_ids: string[];
        runtime_ids: string[];
      }>("project.lifecycle.dump", { project_id: projectId });

      const projectDir = join(this.deps.support, "projects", projectId);
      const fallbackWs = join(projectDir, "workspace");
      const wsNonEmpty = await isDirNonEmpty(fallbackWs);
      const preservedWs = wsNonEmpty ? fallbackWs : null;

      const files: ArchiveInputFile[] = [];
      files.push(...(await collectSafeFiles(projectDir, "project", "", { skipTopDirs: new Set(["workspace"]) })));
      for (const key of dump.task_keys) {
        files.push(...(await collectSafeFiles(join(this.deps.support, "tasks", key), "task", key)));
      }
      for (const hash of dump.exclusive_artifact_hashes) {
        if (!/^[0-9a-f]{64}$/.test(hash)) continue;
        const abs = join(this.deps.support, "artifacts", "sha256", hash.slice(0, 2), hash);
        if (await fileExistsRegular(abs)) {
          files.push({ role: "artifact", rel_path: `sha256/${hash.slice(0, 2)}/${hash}`, abs_path: abs });
        }
      }
      for (const sid of dump.session_ids) {
        files.push(...(await collectSafeFiles(join(this.deps.support, "recordings", sid), "recording", sid)));
      }
      const placementRels = await collectPlacementFiles(this.deps.support, new Set(dump.task_keys), new Set(dump.session_ids));
      for (const rel of placementRels) {
        files.push({ role: "placement", rel_path: rel.replace(/^tracking\/placements\//, ""), abs_path: join(this.deps.support, rel) });
      }

      const excluded: ArchiveExcludedItem[] = [];
      const vault = await vaultSummary(this.deps.support, projectId);
      if (vault.exists) excluded.push({ kind: "vault", path: `vault/${projectId}.vault.json`, reason: "kept encrypted in place" });
      for (const rp of snap.repository_paths) excluded.push({ kind: "repository", path: rp, reason: "external repository never bundled or deleted" });
      if (snap.project_folder !== null) excluded.push({ kind: "project_folder", path: snap.project_folder, reason: "user-chosen folder never bundled or deleted" });
      if (preservedWs !== null) excluded.push({ kind: "workspace", path: preservedWs, reason: "non-empty fallback workspace preserved" });

      const bundle = await buildArchiveBundle({
        support: this.deps.support,
        project_id: projectId,
        name: snap.project.name,
        former_task_prefix: snap.project.task_prefix,
        schema_version: dump.schema_version,
        archived_at: now,
        host_id: dump.host_id,
        tables: dump.tables,
        files,
        shared_artifact_refs: dump.shared_artifact_refs,
        task_aliases: dump.task_aliases,
        excluded,
        workspace_preserved_path: preservedWs,
      });

      const summary: ArchiveSummary = {
        tasks: dump.task_keys.length,
        agents: snap.counts.agents,
        sessions: dump.session_ids.length,
        artifacts: snap.counts.artifacts,
        exclusive_artifacts: dump.exclusive_artifact_hashes.length,
        shared_artifacts: dump.shared_artifact_refs.length,
        recordings: dump.session_ids.length,
        reports: snap.counts.reports,
        former_task_prefix: snap.project.task_prefix,
        workspace_preserved_path: preservedWs,
        excluded_count: excluded.length,
      };

      const aliasSymlinks = await findTaskAliasSymlinks(this.deps.support, dump.task_keys);

      await this.deps.storage.apply("project.lifecycle.commit_archive", {
        project_id: projectId,
        archived_at: now,
        archive_path: bundle.rel_path,
        archive_bytes: bundle.archive_bytes,
        archive_sha256: bundle.archive_sha256,
        archive_summary_json: JSON.stringify(summary),
        emit_sync: options.emitSync !== false,
      });

      const cleanup = await cleanupProjectFiles({
        support: this.deps.support,
        project_id: projectId,
        task_keys: dump.task_keys,
        task_aliases: aliasSymlinks,
        exclusive_artifact_hashes: dump.exclusive_artifact_hashes,
        session_ids: dump.session_ids,
        runtime_ids: dump.runtime_ids,
        placement_files: placementRels,
        report_files: [],
        remove_vault: false,
      });

      this.deps.onChanged?.(projectId, "archived");
      this.#trace("project_lifecycle.archived", { project_id: projectId, archive_bytes: bundle.archive_bytes });
      return {
        project_id: projectId,
        name: snap.project.name,
        archived_at: now,
        archive_path: bundle.rel_path,
        archive_bytes: bundle.archive_bytes,
        archive_sha256: bundle.archive_sha256,
        stopped_agents: snap.running_agents.length,
        cancelled_schedules: schedOut.cancelled,
        preserved_workspace_path: cleanup.preserved_workspace_path,
      };
    } catch (error) {
      await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: projectId, state: "active" }).catch(() => {});
      throw error;
    }
  }

  async restore(projectId: string, options: { taskPrefix?: string | null } = {}): Promise<{
    project_id: string;
    name: string;
    task_prefix: string | null;
    restored: Record<string, number>;
  }> {
    if (projectId === APP_PROJECT_ID) {
      throw new ProjectLifecycleError("E_REFUSED", 'The built-in "All" project cannot be restored.');
    }
    const snap = await this.#snapshot(projectId);
    if (snap.project.state !== "archived") {
      throw new ProjectLifecycleError("E_REFUSED", "Only archived projects can be restored.");
    }
    if (snap.project.archive_path === null) {
      throw new ProjectLifecycleError("E_NOT_FOUND", "Archive bundle path is missing for this project.");
    }

    const absBundle = resolveArchivePath(this.deps.support, snap.project.archive_path);
    const verified = await verifyArchiveBundle(absBundle, snap.project.archive_sha256);

    const summary = snap.project.archive_summary_json === null ? null : (JSON.parse(snap.project.archive_summary_json) as Partial<ArchiveSummary>);
    const desiredPrefix = options.taskPrefix !== undefined ? options.taskPrefix : (verified.header.former_task_prefix ?? summary?.former_task_prefix ?? null);
    const taskKeys = verified.manifest.files.filter((f) => f.role === "task").map((f) => f.rel_path.split("/")[0]!).filter((v, i, a) => a.indexOf(v) === i);

    const check = await this.deps.storage.query<{ prefix_taken: boolean; key_collisions: string[] }>(
      "project.lifecycle.prefix_check",
      { project_id: projectId, prefix: desiredPrefix, task_keys: taskKeys },
    );
    if (check.key_collisions.length > 0) {
      throw new ProjectLifecycleError("E_CONFLICT", `Task keys already in use: ${check.key_collisions.slice(0, 5).join(", ")}.`, {
        code: "key_collision",
        keys: check.key_collisions,
      });
    }
    if (check.prefix_taken && desiredPrefix !== null) {
      throw new ProjectLifecycleError("E_CONFLICT", `Task prefix "${desiredPrefix}" is already used by another project. Choose a different prefix or restore without one.`, {
        code: "prefix_in_use",
        prefix: desiredPrefix,
      });
    }

    await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: projectId, state: "restoring" });
    try {
      const targetFor = (role: ArchiveFileRole, relPath: string): string | null => {
        if (role === "project") return join(this.deps.support, "projects", projectId, relPath);
        if (role === "task") return join(this.deps.support, "tasks", relPath);
        if (role === "artifact") return join(this.deps.support, "artifacts", relPath);
        if (role === "recording") return join(this.deps.support, "recordings", relPath);
        if (role === "placement") return join(this.deps.support, "tracking", "placements", relPath);
        return null;
      };
      const { tables } = await extractArchiveBundle(absBundle, snap.project.archive_sha256, targetFor);

      // Restore task rekey alias symlinks when non-colliding.
      for (const alias of verified.manifest.task_aliases) {
        if (alias.old_key === "" || alias.task_key === "" || alias.old_key === alias.task_key) continue;
        const linkPath = join(this.deps.support, "tasks", alias.old_key);
        try {
          await lstat(linkPath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            await symlink(alias.task_key, linkPath).catch(() => {});
          }
        }
      }

      const out = (await this.deps.storage.apply("project.lifecycle.commit_restore", {
        project_id: projectId,
        tables,
        task_prefix: desiredPrefix,
        now: this.#now(),
      })).result as { restored: Record<string, number>; task_prefix: string | null };

      // Only delete the cold-storage bundle AFTER the DB commit succeeds.
      await cleanupProjectFiles({
        support: this.deps.support,
        project_id: projectId,
        task_keys: [],
        task_aliases: [],
        exclusive_artifact_hashes: [],
        session_ids: [],
        runtime_ids: [],
        placement_files: [],
        report_files: [],
        archive_path: snap.project.archive_path,
        remove_vault: false,
      }).catch(() => {});

      this.deps.onChanged?.(projectId, "active");
      this.#trace("project_lifecycle.restored", { project_id: projectId });
      return { project_id: projectId, name: snap.project.name, task_prefix: out.task_prefix, restored: out.restored };
    } catch (error) {
      await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: projectId, state: "archived" }).catch(() => {});
      throw error;
    }
  }

  async deleteProject(
    projectId: string,
    options: { scope: "local" | "everywhere"; confirmName: string; emitSync?: boolean; skipConfirmCheck?: boolean },
  ): Promise<{
    project_id: string;
    name: string;
    scope: "local" | "everywhere";
    stopped_agents: number;
    cancelled_schedules: number;
    removed: Record<string, number>;
    vault_deleted: boolean;
    preserved_workspace_path: string | null;
  }> {
    if (projectId === APP_PROJECT_ID) {
      throw new ProjectLifecycleError("E_REFUSED", 'The built-in "All" project cannot be deleted.');
    }
    const snap = await this.#snapshot(projectId);
    if (!options.skipConfirmCheck && options.confirmName !== snap.project.name) {
      throw new ProjectLifecycleError("E_INVALID_ARGUMENT", "Confirmation name does not match the project name.");
    }

    const now = this.#now();
    const wasActive = snap.project.state === "active";
    await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: projectId, state: "deleting" });
    let cancelled = 0;
    if (wasActive) {
      await this.#stopRunningAgents(snap);
      const schedOut = (await this.deps.storage.apply("project.lifecycle.cancel_schedules", { project_id: projectId, now })).result as { cancelled: number };
      cancelled = schedOut.cancelled;
    }

    const aliasSymlinks = await findTaskAliasSymlinks(this.deps.support, snap.task_keys);
    const placementRels = await collectPlacementFiles(this.deps.support, new Set(snap.task_keys), new Set(snap.session_ids));
    const vaultExisted = await fileExistsRegular(vaultPath(this.deps.support, projectId)).catch(() => false);

    const out = (await this.deps.storage.apply("project.lifecycle.commit_delete", {
      project_id: projectId,
      scope: options.scope,
      now,
      emit_sync: options.emitSync !== false,
    })).result as {
      removed: Record<string, number>;
      exclusive_artifact_hashes: string[];
      task_keys: string[];
      session_ids: string[];
      runtime_ids: string[];
      archive_path: string | null;
    };

    const cleanup = await cleanupProjectFiles({
      support: this.deps.support,
      project_id: projectId,
      task_keys: out.task_keys,
      task_aliases: aliasSymlinks,
      exclusive_artifact_hashes: out.exclusive_artifact_hashes,
      session_ids: out.session_ids,
      runtime_ids: out.runtime_ids,
      placement_files: placementRels,
      report_files: [],
      archive_path: out.archive_path,
      remove_vault: true,
    });

    this.deps.onChanged?.(projectId, "deleted");
    this.#trace("project_lifecycle.deleted", { project_id: projectId, scope: options.scope, vault_deleted: vaultExisted });
    return {
      project_id: projectId,
      name: snap.project.name,
      scope: options.scope,
      stopped_agents: wasActive ? snap.running_agents.length : 0,
      cancelled_schedules: cancelled,
      removed: out.removed,
      vault_deleted: vaultExisted,
      preserved_workspace_path: cleanup.preserved_workspace_path,
    };
  }

  /** Called on kairosd startup to finish or roll back interrupted lifecycle transitions. */
  async recoverTransient(): Promise<void> {
    const stuck = await this.deps.storage.query<{ id: string; state: string; archive_path: string | null; archive_sha256: string | null }[]>(
      "project.lifecycle.transient_list",
      {},
    );
    for (const row of stuck) {
      try {
        if (row.state === "archiving") {
          await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: row.id, state: "active" });
        } else if (row.state === "restoring") {
          await this.deps.storage.apply("project.lifecycle.mark_state", { project_id: row.id, state: "archived" });
        } else if (row.state === "deleting") {
          await this.deleteProject(row.id, { scope: "local", confirmName: "", skipConfirmCheck: true });
        }
      } catch (error) {
        this.#trace("project_lifecycle.recovery_warning", { project_id: row.id, state: row.state, error: (error as Error).message });
      }
    }
  }

  /** Hook called by M21 sync engine when a peer updates `projects.state`. */
  async handlePeerStateChange(projectId: string, state: string): Promise<void> {
    if (projectId === APP_PROJECT_ID) return;
    if (state === "archived") {
      try {
        await this.archive(projectId, { emitSync: false });
      } catch (error) {
        this.#trace("project_lifecycle.peer_archive_skipped", { project_id: projectId, error: (error as Error).message });
      }
    } else if (state === "deleted") {
      try {
        await this.deleteProject(projectId, { scope: "everywhere", confirmName: "", emitSync: false, skipConfirmCheck: true });
      } catch (error) {
        this.#trace("project_lifecycle.peer_delete_skipped", { project_id: projectId, error: (error as Error).message });
      }
    }
  }
}
