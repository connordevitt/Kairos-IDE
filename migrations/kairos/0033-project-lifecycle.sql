-- 0033-project-lifecycle: KAI-340 (the maintainer, 2026-12-21). Project archive & permanent deletion.
-- Master plan: M5, M8, M21. Spec: project-archive-and-deletion-plan.md.
--   projects.state                 active | archiving | archived | restoring | deleting | deleted (synced via M21).
--   projects.archived_at           epoch ms when archived (synced via M21).
--   projects.deleted_at            epoch ms when deleted everywhere (synced tombstone via M21).
--   projects.archive_path          local relative path under <support>/archive/projects/ (local only).
--   projects.archive_bytes         local compressed bundle size in bytes (local only).
--   projects.archive_sha256        local SHA-256 hex digest of compressed bundle (local only).
--   projects.archive_summary_json  lightweight stub metadata JSON (local only).
--   sync_subscriptions.ignored_at  local-only delete marker so a deleted project does not re-appear.
--   project_purge_guard            transaction-scoped marker permitting fenced purge of append-only
--                                  telemetry rows (usage_events, status_feedback, status_samples)
--                                  for exactly the guarded project_id.

ALTER TABLE projects ADD COLUMN state TEXT NOT NULL DEFAULT 'active'
  CHECK (state IN ('active', 'archiving', 'archived', 'restoring', 'deleting', 'deleted'));
ALTER TABLE projects ADD COLUMN archived_at INTEGER;
ALTER TABLE projects ADD COLUMN deleted_at INTEGER;
ALTER TABLE projects ADD COLUMN archive_path TEXT;
ALTER TABLE projects ADD COLUMN archive_bytes INTEGER CHECK (archive_bytes IS NULL OR archive_bytes >= 0);
ALTER TABLE projects ADD COLUMN archive_sha256 TEXT;
ALTER TABLE projects ADD COLUMN archive_summary_json TEXT
  CHECK (archive_summary_json IS NULL OR json_valid(archive_summary_json));

ALTER TABLE sync_subscriptions ADD COLUMN ignored_at INTEGER;

CREATE TABLE project_purge_guard (
  project_id TEXT PRIMARY KEY
);

DROP TRIGGER usage_events_append_only_delete;
CREATE TRIGGER usage_events_append_only_delete
BEFORE DELETE ON usage_events
WHEN NOT EXISTS (
  SELECT 1 FROM project_purge_guard g
  WHERE g.project_id = (SELECT project_id FROM tasks WHERE id = OLD.task_id)
)
BEGIN SELECT RAISE(ABORT, 'usage_events are append-only'); END;

DROP TRIGGER status_feedback_append_only_delete;
CREATE TRIGGER status_feedback_append_only_delete
BEFORE DELETE ON status_feedback
WHEN NOT EXISTS (
  SELECT 1 FROM project_purge_guard g
  WHERE g.project_id = (SELECT project_id FROM tasks WHERE id = OLD.task_id)
)
BEGIN SELECT RAISE(ABORT, 'status_feedback is append-only'); END;

DROP TRIGGER status_samples_append_only_delete;
CREATE TRIGGER status_samples_append_only_delete
BEFORE DELETE ON status_samples
WHEN NOT EXISTS (
  SELECT 1 FROM project_purge_guard g
  WHERE g.project_id = (
    SELECT t.project_id FROM agents a JOIN tasks t ON t.id = a.task_id WHERE a.id = OLD.agent_id
  )
)
BEGIN SELECT RAISE(ABORT, 'status_samples are append-only'); END;
