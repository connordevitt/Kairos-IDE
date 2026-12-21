-- kairos:foreign-keys-off (SQLite's twelve-step rebuild; the runner checks foreign_key_check before commit)
-- 0032-folder-workspaces: KAI-327 (the maintainer, 2026-12-21). An agent may work
-- directly in a folder, with no worktree: the default in a project without a repository. Spec:
-- docs/modules/m9-workspace-git.md section 3.3 "Folder workspaces"; M8 section 3.5b. Tests:
-- packages/storage/test/folder-workspaces-migration.test.mjs, services/kairosd/test/folder-launch.test.mjs.
--   workspaces.kind            gains 'folder': a folder an agent works in directly.
--   workspaces.repository_id   NULL exactly for a folder row.
--   (machine_id, immutable_path) unique only for 'primary' and 'linked' rows: several agents may
--                              work in one folder, each with its own row and immutable assignment.
--   project_folders            the folder a project without a repository was set up in, on this machine.
-- Existing rows keep their IDs and values. SQLite cannot drop NOT NULL or change a CHECK in place,
-- so workspaces rebuilds; its indexes and its identity trigger are made again.

CREATE TABLE workspaces_0032 (
  id             TEXT PRIMARY KEY,
  repository_id  TEXT REFERENCES repositories(id) ON DELETE RESTRICT,
  task_id        TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  kind           TEXT NOT NULL CHECK (kind IN ('primary','linked','folder')),
  machine_id     TEXT NOT NULL,
  immutable_path TEXT NOT NULL,
  branch         TEXT,
  base_oid       TEXT,
  state          TEXT NOT NULL CHECK (state IN ('provisioning','ready','missing','trashed','purged','failed')),
  trash_path     TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 0,
  CHECK ((kind = 'primary') = (task_id IS NULL)),
  CHECK ((kind = 'folder') = (repository_id IS NULL)),
  CHECK (kind <> 'folder' OR (branch IS NULL AND base_oid IS NULL AND trash_path IS NULL))
);
INSERT INTO workspaces_0032 (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, trash_path, created_at, updated_at, revision)
  SELECT id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, trash_path, created_at, updated_at, revision
  FROM workspaces ORDER BY id;
DROP TABLE workspaces;
ALTER TABLE workspaces_0032 RENAME TO workspaces;

CREATE UNIQUE INDEX workspaces_path ON workspaces(machine_id, immutable_path) WHERE kind <> 'folder';
CREATE INDEX workspaces_task ON workspaces(task_id);
CREATE INDEX workspaces_repository ON workspaces(repository_id);

CREATE TRIGGER workspaces_immutable
BEFORE UPDATE OF repository_id, task_id, kind, machine_id, immutable_path, branch ON workspaces
WHEN NEW.repository_id IS NOT OLD.repository_id OR NEW.task_id IS NOT OLD.task_id
  OR NEW.kind IS NOT OLD.kind OR NEW.machine_id IS NOT OLD.machine_id
  OR NEW.immutable_path IS NOT OLD.immutable_path OR NEW.branch IS NOT OLD.branch
BEGIN SELECT RAISE(ABORT, 'workspace identity is immutable'); END;

CREATE TABLE project_folders (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE RESTRICT,
  path       TEXT NOT NULL CHECK (length(path) BETWEEN 1 AND 4096)
);
