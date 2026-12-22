// KAI-340: confirmation dialogs for Archive and Delete, plus the Archived Projects list in
// Settings › General › Projects.
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { KairosBridge } from "../../bridge.js";
import {
  archiveProject,
  deleteProject,
  formatBytes,
  lifecycleErrorMessage,
  previewProjectLifecycle,
  ProjectLifecycleApiError,
  restoreProject,
  type ArchivedProjectItem,
  type ProjectLifecyclePreview,
} from "../../api/project-lifecycle.js";

function DialogShell(props: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props]);

  return createPortal(
    <div className="fq-sheet-backdrop" role="presentation" onClick={props.onClose}>
      <div className="fq-sheet general-lifecycle-dialog" role="dialog" aria-modal="true" aria-label={props.title} onClick={(e) => e.stopPropagation()}>
        <div className="fq-sheet-head">
          <h3>{props.title}</h3>
          <button type="button" aria-label="Close dialog" onClick={props.onClose}>Close</button>
        </div>
        <div className="general-lifecycle-body">{props.children}</div>
      </div>
    </div>,
    document.body,
  );
}

export function ArchiveProjectDialog(props: {
  bridge: KairosBridge;
  projectId: string;
  projectName: string;
  onClose: () => void;
  onArchived: (info: { message: string; preservedWorkspace: string | null }) => void;
}) {
  const { bridge, projectId, projectName } = props;
  const [preview, setPreview] = useState<ProjectLifecyclePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    previewProjectLifecycle(bridge, projectId, "archive")
      .then((res) => { if (live) setPreview(res); })
      .catch((err: unknown) => { if (live) setError(lifecycleErrorMessage(err)); });
    return () => { live = false; };
  }, [bridge, projectId]);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await archiveProject(bridge, projectId);
      const freed = preview !== null ? formatBytes(preview.bytes.total_removable) : formatBytes(res.archive_bytes);
      props.onArchived({
        message: `Archived "${res.name}" (${formatBytes(res.archive_bytes)} cold storage, ${freed} moved out of active data).`,
        preservedWorkspace: res.preserved_workspace_path,
      });
    } catch (err) {
      setError(lifecycleErrorMessage(err));
      setBusy(false);
    }
  };

  return (
    <DialogShell title={`Archive "${projectName}"`} onClose={props.onClose}>
      {preview === null && error === null ? <p className="general-lifecycle-note">Inspecting project data…</p> : null}
      {error !== null ? <div className="fq-card-message" role="alert">{error}</div> : null}
      {preview !== null ? (
        <>
          <p className="general-lifecycle-note">
            Archiving hides this project from menus and stops all background activity, condensing its tasks,
            sessions, exclusive artifacts, and recordings into cold storage for later recall.
          </p>
          <ul className="general-lifecycle-list">
            <li><strong>{preview.running_agents.length}</strong> running agent{preview.running_agents.length === 1 ? "" : "s"} will be stopped</li>
            <li><strong>{preview.pending_schedules.length}</strong> pending schedule{preview.pending_schedules.length === 1 ? "" : "s"} will be cancelled</li>
            <li><strong>{preview.counts.tasks}</strong> task{preview.counts.tasks === 1 ? "" : "s"}, <strong>{preview.counts.sessions}</strong> session{preview.counts.sessions === 1 ? "" : "s"}, <strong>{formatBytes(preview.bytes.total_removable)}</strong> condensed into cold storage</li>
            {preview.sync.peer_count > 0 ? <li>Syncs to <strong>{preview.sync.peer_count}</strong> paired device{preview.sync.peer_count === 1 ? "" : "s"}</li> : null}
          </ul>
          <p className="general-lifecycle-safe">
            Your GitHub repositories, local clones, linked worktrees, and user-chosen project folder are never touched.
            {preview.vault.exists ? ` Your encrypted vault (${preview.vault.entry_count} entr${preview.vault.entry_count === 1 ? "y" : "ies"}) stays encrypted in place and is never placed in the archive.` : ""}
          </p>
          {preview.preserved.fallback_workspace_non_empty && preview.preserved.fallback_workspace_path !== null ? (
            <div className="general-lifecycle-warn">
              Fallback workspace contains files and will be preserved: <code className="general-code">{preview.preserved.fallback_workspace_path}</code>
            </div>
          ) : null}
        </>
      ) : null}
      <div className="general-lifecycle-actions">
        <button type="button" onClick={props.onClose} disabled={busy}>Cancel</button>
        <button type="button" className="fq-primary" onClick={() => void confirm()} disabled={busy || preview === null}>
          {busy ? "Archiving…" : "Archive project"}
        </button>
      </div>
    </DialogShell>
  );
}

export function DeleteProjectDialog(props: {
  bridge: KairosBridge;
  projectId: string;
  projectName: string;
  archived?: boolean;
  onClose: () => void;
  onSwitchToArchive?: () => void;
  onDeleted: (info: { message: string; preservedWorkspace: string | null }) => void;
  onCopyPath?: (path: string) => void;
}) {
  const { bridge, projectId, projectName } = props;
  const [preview, setPreview] = useState<ProjectLifecyclePreview | null>(null);
  const [scope, setScope] = useState<"local" | "everywhere">("local");
  const [confirmText, setConfirmText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    previewProjectLifecycle(bridge, projectId, "delete")
      .then((res) => { if (live) setPreview(res); })
      .catch((err: unknown) => { if (live) setError(lifecycleErrorMessage(err)); });
    return () => { live = false; };
  }, [bridge, projectId]);

  const matches = confirmText === projectName;
  const confirm = async () => {
    if (!matches) return;
    setBusy(true);
    setError(null);
    try {
      const res = await deleteProject(bridge, projectId, scope, confirmText);
      const vaultNote = res.vault_deleted ? " Vault file removed." : "";
      props.onDeleted({
        message: `Deleted "${res.name}" (${scope === "everywhere" ? "everywhere" : "on this device"}).${vaultNote}`,
        preservedWorkspace: res.preserved_workspace_path,
      });
    } catch (err) {
      setError(lifecycleErrorMessage(err));
      setBusy(false);
    }
  };

  return (
    <DialogShell title={`Delete "${projectName}"`} onClose={props.onClose}>
      {preview === null && error === null ? <p className="general-lifecycle-note">Inspecting project data…</p> : null}
      {error !== null ? <div className="fq-card-message" role="alert">{error}</div> : null}
      {preview !== null ? (
        <>
          <p className="general-lifecycle-note">
            This permanently deletes Kairos&apos;s app data for this project ({formatBytes(preview.bytes.total_removable)}).
          </p>
          <ul className="general-lifecycle-list">
            {props.archived ? (
              <li>Cold-storage archive bundle ({formatBytes(preview.bytes.archive_bundle)}) will be permanently deleted</li>
            ) : (
              <>
                <li><strong>{preview.running_agents.length}</strong> running agent{preview.running_agents.length === 1 ? "" : "s"} will be stopped</li>
                <li><strong>{preview.pending_schedules.length}</strong> pending schedule{preview.pending_schedules.length === 1 ? "" : "s"} will be cancelled</li>
                <li><strong>{preview.counts.tasks}</strong> task{preview.counts.tasks === 1 ? "" : "s"}, <strong>{preview.counts.sessions}</strong> session{preview.counts.sessions === 1 ? "" : "s"}, and exclusive artifacts/recordings will be removed</li>
              </>
            )}
            {preview.vault.exists ? (
              <li><strong>Vault secrets:</strong> {preview.vault.entry_count} entr{preview.vault.entry_count === 1 ? "y" : "ies"} in the encrypted vault file will be permanently deleted</li>
            ) : null}
          </ul>
          <div className="general-lifecycle-safe">
            <strong>Preserved (never deleted):</strong> GitHub repositories, local clones
            {preview.preserved.worktree_count > 0 ? `, ${preview.preserved.worktree_count} linked worktree${preview.preserved.worktree_count === 1 ? "" : "s"}` : ""}
            {preview.preserved.project_folder !== null ? `, project folder (${preview.preserved.project_folder})` : ""}
            , and your code.
          </div>
          {preview.preserved.fallback_workspace_non_empty && preview.preserved.fallback_workspace_path !== null ? (
            <div className="general-lifecycle-warn">
              <div>
                <strong>Fallback workspace preserved:</strong> <code className="general-code">{preview.preserved.fallback_workspace_path}</code> contains files and will not be deleted.
              </div>
              {props.onCopyPath !== undefined ? (
                <button type="button" onClick={() => props.onCopyPath?.(preview.preserved.fallback_workspace_path!)}>Copy path</button>
              ) : null}
            </div>
          ) : null}
          {preview.backups_enabled ? (
            <p className="general-lifecycle-note">Note: Daily SQLite backups are enabled; older backup copies rotate out on schedule.</p>
          ) : null}
          {preview.sync.peer_count > 0 ? (
            <fieldset className="general-lifecycle-scope">
              <legend>Delete scope</legend>
              <label>
                <input type="radio" name="delete-scope" checked={scope === "local"} onChange={() => setScope("local")} />
                <span>Delete on this device only (default)</span>
              </label>
              <label>
                <input type="radio" name="delete-scope" checked={scope === "everywhere"} onChange={() => setScope("everywhere")} />
                <span>Delete everywhere ({preview.sync.peer_count} paired device{preview.sync.peer_count === 1 ? "" : "s"})</span>
              </label>
            </fieldset>
          ) : null}
          <label className="general-field">
            <span>Type <strong>{projectName}</strong> to confirm permanent deletion</span>
            <input
              type="text"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={projectName}
              autoFocus
            />
          </label>
        </>
      ) : null}
      <div className="general-lifecycle-actions">
        {!props.archived && props.onSwitchToArchive !== undefined ? (
          <button type="button" onClick={props.onSwitchToArchive} disabled={busy}>Archive instead</button>
        ) : null}
        <button type="button" onClick={props.onClose} disabled={busy}>Cancel</button>
        <button type="button" className="general-danger-btn" onClick={() => void confirm()} disabled={busy || preview === null || !matches}>
          {busy ? "Deleting…" : "Delete permanently"}
        </button>
      </div>
    </DialogShell>
  );
}

export function ArchivedProjectsList(props: {
  bridge: KairosBridge;
  items: ArchivedProjectItem[];
  mobile: boolean;
  onRestored: (name: string) => void;
  onDelete: (item: ArchivedProjectItem) => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [collision, setCollision] = useState<{ item: ArchivedProjectItem; prefix: string } | null>(null);

  if (props.items.length === 0) return null;

  const doRestore = async (item: ArchivedProjectItem, overridePrefix?: string | null) => {
    setBusyId(item.project_id);
    setError(null);
    try {
      await restoreProject(props.bridge, item.project_id, overridePrefix);
      setCollision(null);
      props.onRestored(item.name);
    } catch (err) {
      if (err instanceof ProjectLifecycleApiError && err.code === "E_CONFLICT" && err.details?.["code"] === "prefix_in_use") {
        setCollision({ item, prefix: "" });
      }
      setError(lifecycleErrorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <details className="general-archived">
      <summary>Archived projects ({props.items.length})</summary>
      {error !== null ? <div className="fq-card-message" role="alert">{error}</div> : null}
      <ul className="general-archived-list">
        {props.items.map((item) => {
          const when = item.archived_at ? new Date(item.archived_at).toLocaleDateString() : "unknown date";
          const tasks = item.summary?.tasks ?? 0;
          const prefix = item.summary?.former_task_prefix;
          const size = formatBytes(item.archive_bytes ?? 0);
          return (
            <li key={item.project_id} className="general-archived-row">
              <div>
                <strong>{item.name}</strong>
                {prefix ? <span className="general-archived-meta"> · {prefix}</span> : null}
                <div className="general-archived-meta">Archived {when} · {tasks} task{tasks === 1 ? "" : "s"} · {size}</div>
              </div>
              {props.mobile ? null : (
                <div className="settings-actions">
                  <button type="button" disabled={busyId === item.project_id} onClick={() => void doRestore(item)}>
                    {busyId === item.project_id ? "Restoring…" : "Restore"}
                  </button>
                  <button type="button" className="general-danger-text" disabled={busyId === item.project_id} onClick={() => props.onDelete(item)}>
                    Delete…
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {collision !== null ? (
        <div className="general-lifecycle-warn">
          <label className="general-field">
            <span>New task prefix for &ldquo;{collision.item.name}&rdquo; (leave blank for none)</span>
            <input type="text" value={collision.prefix} maxLength={5} onChange={(e) => setCollision({ ...collision, prefix: e.target.value.toUpperCase() })} />
          </label>
          <button type="button" onClick={() => void doRestore(collision.item, collision.prefix.trim() === "" ? null : collision.prefix.trim())}>
            Restore with prefix
          </button>
        </div>
      ) : null}
    </details>
  );
}
