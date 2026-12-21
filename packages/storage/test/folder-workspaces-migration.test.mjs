// Migration 0032-folder-workspaces (KAI-327, the maintainer 2026-12-21; M9 section 3.3 "Folder
// workspaces"). Existing workspaces keep every value; a `folder` row has no repository, branch or
// base; folder paths may repeat (one row per agent) while primary and linked paths stay unique;
// sessions and assignments still reference the rebuilt table; the identity trigger survives.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { loadMigrations } from "@kairos/storage";

const P = "0193a0c0-0000-7000-8000-0000000000a1";
const R = "0193a0c0-0000-7000-8000-0000000000b1";
const T = "0193a0c0-0000-7000-8000-0000000000c1";
const A1 = "0193a0c0-0000-7000-8000-0000000000d1";
const A2 = "0193a0c0-0000-7000-8000-0000000000d2";
const A3 = "0193a0c0-0000-7000-8000-0000000000d3";
const W1 = "0193a0c0-0000-7000-8000-0000000000e1";
const W2 = "0193a0c0-0000-7000-8000-0000000000e2";
const W3 = "0193a0c0-0000-7000-8000-0000000000e3";
const W4 = "0193a0c0-0000-7000-8000-0000000000e4";
const S1 = "0193a0c0-0000-7000-8000-0000000000f1";
const NOW = 1_794_880_000_000;

function apply(db, migrations) {
  for (const m of migrations) {
    if (m.rebuild) db.pragma("foreign_keys = OFF");
    db.exec("BEGIN");
    db.exec(m.sql);
    if (m.rebuild) assert.deepEqual(db.pragma("foreign_key_check"), [], `${m.version} leaves foreign key violations`);
    db.exec("COMMIT");
    if (m.rebuild) db.pragma("foreign_keys = ON");
  }
}

function at31() {
  const all = loadMigrations();
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  apply(db, all.filter((m) => m.version <= 31));
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'Kairos', ?)").run(P, NOW);
  db.prepare("INSERT INTO repositories (id, machine_id, common_dir, primary_path, created_at) VALUES (?, 'm', '/r/.git', '/r', ?)").run(R, NOW);
  db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'KAI-1', 'one', 'in-progress', 'a', ?, ?)").run(T, P, NOW, NOW);
  for (const a of [A1, A2, A3]) db.prepare("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, 'codex', ?, ?)").run(a, T, NOW, NOW);
  db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, base_oid, state, created_at, updated_at, revision) VALUES (?, ?, ?, 'linked', 'm', '/r/.worktrees/x/agents/a1', 'kairos/x-a1', 'abc', 'ready', ?, ?, 3)").run(W1, R, T, NOW, NOW);
  db.prepare("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)").run(A1, W1, NOW);
  db.prepare("INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 'running', ?, ?)").run(S1, T, A1, W1, "0193a0c0-0000-7000-8000-0000000000f9", NOW, NOW);
  return { db, rest: all.filter((m) => m.version > 31) };
}

test("0032 is shipped as a foreign-keys-off rebuild", () => {
  const m = loadMigrations().find((x) => x.version === 32);
  assert.equal(m.name, "folder-workspaces");
  assert.equal(m.rebuild, true);
});

test("existing workspaces keep their values and references; folder rows need no repository and may share a path", () => {
  const { db, rest } = at31();
  try {
    // Before 0032 a folder row is impossible.
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, NULL, ?, 'folder', 'm', '/notes', 'ready', ?, ?)").run(W2, T, NOW, NOW), /NOT NULL|CHECK/);
    apply(db, rest);
    assert.deepEqual(db.prepare("SELECT id, repository_id, task_id, kind, immutable_path, branch, base_oid, state, revision FROM workspaces").all(), [
      { id: W1, repository_id: R, task_id: T, kind: "linked", immutable_path: "/r/.worktrees/x/agents/a1", branch: "kairos/x-a1", base_oid: "abc", state: "ready", revision: 3 },
    ]);
    const folder = db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, NULL, ?, 'folder', 'm', '/notes', 'ready', ?, ?)");
    folder.run(W2, T, NOW, NOW);
    folder.run(W3, T, NOW, NOW); // A second agent in the same folder gets its own row.
    db.prepare("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)").run(A2, W2, NOW);
    db.prepare("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)").run(A3, W3, NOW);
    // A linked path stays unique; a folder row must have no repository, branch, or base, and a task.
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', 'm', '/r/.worktrees/x/agents/a1', 'ready', ?, ?)").run(W4, R, T, NOW, NOW), /UNIQUE/);
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'folder', 'm', '/n2', 'ready', ?, ?)").run(W4, R, T, NOW, NOW), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, NULL, ?, 'linked', 'm', '/n3', 'ready', ?, ?)").run(W4, T, NOW, NOW), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, branch, state, created_at, updated_at) VALUES (?, NULL, ?, 'folder', 'm', '/n4', 'b', 'ready', ?, ?)").run(W4, T, NOW, NOW), /CHECK/);
    assert.throws(() => db.prepare("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, NULL, NULL, 'folder', 'm', '/n5', 'ready', ?, ?)").run(W4, NOW, NOW), /CHECK/);
    // The identity trigger and the foreign keys into workspaces survive the rebuild.
    assert.throws(() => db.prepare("UPDATE workspaces SET immutable_path = '/elsewhere' WHERE id = ?").run(W2), /immutable/);
    db.prepare("UPDATE workspaces SET state = 'missing', revision = revision + 1 WHERE id = ?").run(W2);
    assert.throws(() => db.prepare("DELETE FROM workspaces WHERE id = ?").run(W1), /FOREIGN KEY/);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sessions'").get().sql, /REFERENCES workspaces\(id\)/);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'workspaces' AND name NOT LIKE 'sqlite_autoindex%' ORDER BY name").all().map((r) => r.name);
    assert.deepEqual(indexes, ["workspaces_path", "workspaces_repository", "workspaces_task"]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
    // A project has at most one folder, and only a project has one.
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, 'Notes', ?)").run(W4, NOW);
    db.prepare("INSERT INTO project_folders (project_id, path) VALUES (?, '/notes')").run(W4);
    assert.throws(() => db.prepare("INSERT INTO project_folders (project_id, path) VALUES (?, '/other')").run(W4), /UNIQUE/);
    assert.throws(() => db.prepare("INSERT INTO project_folders (project_id, path) VALUES (?, '/x')").run(W2), /FOREIGN KEY/);
  } finally {
    db.close();
  }
});
