// KAI-340: end-to-end tests for cold-storage bundle integrity, migration 0033 trigger guards,
// ProjectLifecycleService archive/restore/delete, vault handling, non-empty workspace preservation,
// prefix collision handling, and crash recovery.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, symlinkSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore } from "./identity-helpers.mjs";
import {
  buildArchiveBundle,
  cleanupProjectFiles,
  extractArchiveBundle,
  verifyArchiveBundle,
  assertSafeRelPath,
  resolveArchivePath,
} from "../dist/project-lifecycle/bundle.js";
import { PROJECT_LIFECYCLE_HANDLER_MODULE, ProjectLifecycleError, ProjectLifecycleService } from "../dist/project-lifecycle/index.js";

const SEED_MODULE = new URL("./fixtures/lifecycle-seed.mjs", import.meta.url).href;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

function tempSupport() {
  return mkdtempSync(join(tmpdir(), "kairos-lifecycle-"));
}

test("assertSafeRelPath rejects traversal, absolutes, NUL, and vault paths", () => {
  assert.throws(() => assertSafeRelPath("../etc/passwd"));
  assert.throws(() => assertSafeRelPath("/abs/path"));
  assert.throws(() => assertSafeRelPath("vault/abc.vault.json"));
  assert.throws(() => assertSafeRelPath("a\0b"));
  assert.equal(assertSafeRelPath("tasks/KAI-1/plan.md"), "tasks/KAI-1/plan.md");
});

test("cold-storage bundle round-trip, tamper rejection, and symlink refusal", async (t) => {
  const support = tempSupport();
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const projectId = uuidv7();
  const srcFile = join(support, "sample.md");
  writeFileSync(srcFile, "# Hello Archive\n", "utf8");

  const built = await buildArchiveBundle({
    support,
    project_id: projectId,
    name: "Demo",
    former_task_prefix: "DEM",
    schema_version: 33,
    archived_at: 1_700_000_000_000,
    host_id: "host-a",
    tables: { tasks: [{ id: "t1", key: "DEM-001", title: "Test" }] },
    files: [{ role: "project", rel_path: "plan.md", abs_path: srcFile }],
    shared_artifact_refs: [],
    task_aliases: [],
    excluded: [{ kind: "vault", path: `vault/${projectId}.vault.json`, reason: "kept encrypted" }],
    workspace_preserved_path: null,
  });

  const verified = await verifyArchiveBundle(built.abs_path, built.archive_sha256);
  assert.equal(verified.header.project_id, projectId);
  assert.equal(verified.manifest.counts["tasks"], 1);
  assert.equal(verified.manifest.files.length, 1);

  const outDir = join(support, "out");
  const extracted = await extractArchiveBundle(built.abs_path, built.archive_sha256, (_role, rel) => join(outDir, rel));
  assert.equal(readFileSync(join(outDir, "plan.md"), "utf8"), "# Hello Archive\n");
  assert.equal(extracted.tables["tasks"].length, 1);

  // Tamper check
  await assert.rejects(() => verifyArchiveBundle(built.abs_path, "0".repeat(64)), /checksum mismatch/);
  appendFileSync(built.abs_path, "corrupt");
  await assert.rejects(() => verifyArchiveBundle(built.abs_path));

  // Symlink refusal
  const linkPath = join(support, "link.karch.gz");
  symlinkSync(built.abs_path, linkPath);
  await assert.rejects(() => verifyArchiveBundle(linkPath), /symlink/);
  assert.throws(() => resolveArchivePath(support, "../../escape"));
});

test("migration 0033 trigger guards allow purge ONLY for guarded project_id", async (t) => {
  const store = await openIdentityStore({ modules: [PROJECT_LIFECYCLE_HANDLER_MODULE, SEED_MODULE] });
  t.after(() => store.close());
  const { storage } = store;

  const p1 = uuidv7();
  const p2 = uuidv7();
  const t1 = uuidv7();
  const t2 = uuidv7();
  const now = Date.now();
  await storage.apply("test.exec", { sql: "INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, ?, ?)", params: [p1, "One", now, "ONE"] });
  await storage.apply("test.exec", { sql: "INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, ?, ?)", params: [p2, "Two", now, "TWO"] });
  await storage.apply("test.exec", { sql: "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'backlog', 'a', ?, ?)", params: [t1, p1, "ONE-001", "T1", now, now] });
  await storage.apply("test.exec", { sql: "INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, 'backlog', 'a', ?, ?)", params: [t2, p2, "TWO-001", "T2", now, now] });
  await storage.apply("test.exec", { sql: "INSERT INTO usage_events (id, revision, ts, source, component, task_id, characters, estimated_input_tokens, estimate_method) VALUES (?, 1, ?, 'test', 'test', ?, 40, 10, 'chars/4')", params: [uuidv7(), now, t1] });
  await storage.apply("test.exec", { sql: "INSERT INTO usage_events (id, revision, ts, source, component, task_id, characters, estimated_input_tokens, estimate_method) VALUES (?, 1, ?, 'test', 'test', ?, 40, 10, 'chars/4')", params: [uuidv7(), now, t2] });

  // Without guard: strictly append-only.
  await assert.rejects(() => storage.apply("test.exec", { sql: "DELETE FROM usage_events WHERE task_id = ?", params: [t1] }), /append-only/);

  // Guard for p1 allows deleting p1's row, still refuses p2's row.
  await storage.apply("test.exec", { sql: "INSERT INTO project_purge_guard (project_id) VALUES (?)", params: [p1] });
  await assert.rejects(() => storage.apply("test.exec", { sql: "DELETE FROM usage_events WHERE task_id = ?", params: [t2] }), /append-only/);
  const deleted = await storage.apply("test.exec", { sql: "DELETE FROM usage_events WHERE task_id = ?", params: [t1] });
  assert.equal(deleted.result.changes, 1);
  await storage.apply("test.exec", { sql: "DELETE FROM project_purge_guard WHERE project_id = ?", params: [p1] });
});

test("full archive -> restore (with prefix collision) -> delete lifecycle", async (t) => {
  const support = tempSupport();
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const externalRepo = mkdtempSync(join(tmpdir(), "kairos-external-repo-"));
  t.after(() => rmSync(externalRepo, { recursive: true, force: true }));
  writeFileSync(join(externalRepo, "code.ts"), "export const keep = true;\n", "utf8");

  const store = await openIdentityStore({ supportDir: support, modules: [PROJECT_LIFECYCLE_HANDLER_MODULE, SEED_MODULE] });
  t.after(() => store.close());
  const { storage } = store;

  const exec = (sql, ...params) => storage.apply("test.exec", { sql, params });
  const now = Date.now();
  const projId = uuidv7();
  const otherProjId = uuidv7();
  const taskId = uuidv7();
  const repoId = uuidv7();
  const wsId = uuidv7();
  const agentId = uuidv7();
  const sessionId = uuidv7();
  const exclusiveText = "exclusive-artifact-content";
  const sharedText = "shared-artifact-content";
  const exclusiveHash = sha256(exclusiveText);
  const sharedHash = sha256(sharedText);

  await exec("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, ?, ?)", projId, "Alpha", now, "ALP");
  await exec("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, ?, ?, ?)", otherProjId, "Beta", now, "BET");
  await exec("INSERT INTO repositories (id, machine_id, common_dir, primary_path, integration_ref, created_at) VALUES (?, 'm1', ?, ?, 'refs/heads/main', ?)", repoId, join(externalRepo, ".git"), externalRepo, now);
  await exec("INSERT INTO project_repositories (project_id, repository_id) VALUES (?, ?)", projId, repoId);
  await exec("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'ALP-001', 'Ship it', 'in-progress', 'a', ?, ?)", taskId, projId, now, now);
  await exec("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, ?, 'linked', 'm1', ?, 'ready', ?, ?)", wsId, repoId, taskId, externalRepo, now, now);
  await exec("INSERT INTO agents (id, task_id, provider, stage, created_at, updated_at) VALUES (?, ?, 'claude', 'implementation', ?, ?)", agentId, taskId, now, now);
  await exec("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agentId, wsId, now);
  await exec("INSERT INTO sessions (id, task_id, agent_id, workspace_id, runtime_id, epoch, state, created_at, updated_at) VALUES (?, ?, ?, ?, 'rt-1', 1, 'running', ?, ?)", sessionId, taskId, agentId, wsId, now, now);
  await exec("INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, state, created_at, updated_at) VALUES (?, 'launch', ?, 'Nightly', 'Run nightly checks', 'claude', '{}', ?, 'pending', ?, ?)", uuidv7(), taskId, now + 60_000, now, now);
  await exec("INSERT INTO usage_events (id, revision, ts, source, component, task_id, characters, estimated_input_tokens, estimate_method) VALUES (?, 1, ?, 'test', 'test', ?, 100, 25, 'chars/4')", uuidv7(), now, taskId);
  const otherTask = uuidv7();
  await exec("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, 'BET-001', 'Other', 'backlog', 'a', ?, ?)", otherTask, otherProjId, now, now);
  await exec("INSERT INTO artifacts (id, project_id, origin_task_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, created_at) VALUES (?, ?, ?, 'evidence', 'a.txt', ?, ?, 'text/plain', 'task', 'clean', 'agent', ?, ?)", uuidv7(), projId, taskId, exclusiveHash, exclusiveText.length, agentId, now);
  await exec("INSERT INTO artifacts (id, project_id, origin_task_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, created_at) VALUES (?, ?, ?, 'evidence', 's.txt', ?, ?, 'text/plain', 'task', 'clean', 'agent', ?, ?)", uuidv7(), projId, taskId, sharedHash, sharedText.length, agentId, now);
  await exec("INSERT INTO artifacts (id, project_id, origin_task_id, kind, relative_path, hash, size, media_type, retention_class, redaction, producer_kind, producer_id, created_at) VALUES (?, ?, ?, 'evidence', 's.txt', ?, ?, 'text/plain', 'task', 'clean', 'agent', ?, ?)", uuidv7(), otherProjId, otherTask, sharedHash, sharedText.length, "other", now);

  // External app files, non-empty fallback workspace, vault secret, artifacts, recordings, cleaner report.
  const projDir = join(support, "projects", projId);
  mkdirSync(join(projDir, "workspace"), { recursive: true });
  writeFileSync(join(projDir, "plan.md"), "Alpha plan\n", "utf8");
  writeFileSync(join(projDir, "workspace", "keep-me.txt"), "user code in fallback workspace\n", "utf8");
  mkdirSync(join(support, "tasks", "ALP-001"), { recursive: true });
  writeFileSync(join(support, "tasks", "ALP-001", "plan.md"), "Task plan\n", "utf8");
  mkdirSync(join(support, "artifacts", "sha256", exclusiveHash.slice(0, 2)), { recursive: true });
  writeFileSync(join(support, "artifacts", "sha256", exclusiveHash.slice(0, 2), exclusiveHash), exclusiveText, "utf8");
  mkdirSync(join(support, "artifacts", "sha256", sharedHash.slice(0, 2)), { recursive: true });
  writeFileSync(join(support, "artifacts", "sha256", sharedHash.slice(0, 2), sharedHash), sharedText, "utf8");
  mkdirSync(join(support, "recordings", sessionId), { recursive: true });
  writeFileSync(join(support, "recordings", sessionId, "0001.seg"), "rec-bytes", "utf8");
  mkdirSync(join(support, "vault"), { recursive: true });
  const vaultFile = join(support, "vault", `${projId}.vault.json`);
  writeFileSync(vaultFile, JSON.stringify({
    version: 1,
    project_id: projId,
    protection: "standard",
    auto_lock_minutes: 15,
    kdf: null,
    wrapped_dek: null,
    system_user: null,
    entries: { SUPER_SECRET_API_KEY: { kind: "secret", description: "", value: { iv: "", tag: "", ct: "CANARY" }, value_length: 6, created_at: "", updated_at: "", last_used_at: null, use_count: 0 } },
    pending_requests: [],
    audit: [],
    created_at: "",
    updated_at: "",
  }), "utf8");
  writeFileSync(join(support, "task-cleaner.json"), JSON.stringify({ items: [{ project_id: projId, key: "ALP-001" }, { project_id: otherProjId, key: "BET-001" }], kept: ["ALP-001", "BET-001"] }), "utf8");

  const stopped = [];
  const service = new ProjectLifecycleService({
    support,
    storage: {
      query: async (name, params) => storage.query(name, params),
      apply: async (name, args) => storage.apply(name, args),
    },
    terminateSession: async (a) => { stopped.push(a.session_id); },
  });

  // 1. All project is always refused.
  await assert.rejects(() => service.preview(APP_PROJECT_ID, "archive"), (e) => e instanceof ProjectLifecycleError && e.code === "E_REFUSED");
  await assert.rejects(() => service.deleteProject(APP_PROJECT_ID, { scope: "local", confirmName: "All" }), (e) => e instanceof ProjectLifecycleError && e.code === "E_REFUSED");

  // 2. Preview summarizes running agent, schedule, vault count (no secret name), preserved workspace.
  const prev = await service.preview(projId, "archive");
  assert.equal(prev.running_agents.length, 1);
  assert.equal(prev.pending_schedules.length, 1);
  assert.equal(prev.vault.exists, true);
  assert.equal(prev.vault.entry_count, 1);
  assert.equal(JSON.stringify(prev).includes("SUPER_SECRET_API_KEY"), false);
  assert.equal(prev.preserved.fallback_workspace_non_empty, true);

  // 3. Archive stops agent, cancels schedule, condenses to cold storage, preserves vault & non-empty workspace & shared blob & repo.
  const arch = await service.archive(projId);
  assert.deepEqual(stopped, [sessionId]);
  assert.equal(arch.cancelled_schedules, 1);
  assert.equal(existsSync(vaultFile), true);
  assert.equal(existsSync(join(projDir, "plan.md")), false);
  assert.equal(existsSync(join(projDir, "workspace", "keep-me.txt")), true);
  assert.equal(existsSync(join(support, "tasks", "ALP-001")), false);
  assert.equal(existsSync(join(support, "artifacts", "sha256", exclusiveHash.slice(0, 2), exclusiveHash)), false);
  assert.equal(existsSync(join(support, "artifacts", "sha256", sharedHash.slice(0, 2), sharedHash)), true);
  assert.equal(existsSync(join(externalRepo, "code.ts")), true);
  const activeProjects = await storage.query("project.list", {});
  assert.equal(activeProjects.some((p) => p.project_id === projId), false);
  assert.equal((await service.listArchived()).length, 1);
  const cleanerAfter = JSON.parse(readFileSync(join(support, "task-cleaner.json"), "utf8"));
  assert.equal(cleanerAfter.items.length, 1);
  assert.equal(cleanerAfter.items[0].key, "BET-001");

  // Confirm vault canary never entered the archive bundle.
  const archAbs = resolveArchivePath(support, arch.archive_path);
  const verifiedArch = await verifyArchiveBundle(archAbs, arch.archive_sha256);
  assert.equal(verifiedArch.manifest.files.some((f) => f.rel_path.includes("vault")), false);

  // 4. Prefix collision detected on restore; override succeeds.
  const clashId = uuidv7();
  await exec("INSERT INTO projects (id, name, created_at, task_prefix) VALUES (?, 'Gamma', ?, 'ALP')", clashId, now);
  await assert.rejects(() => service.restore(projId), (e) => e instanceof ProjectLifecycleError && e.code === "E_CONFLICT" && e.details?.code === "prefix_in_use");
  const restored = await service.restore(projId, { taskPrefix: "ALX" });
  assert.equal(restored.task_prefix, "ALX");
  assert.equal(existsSync(join(support, "tasks", "ALP-001", "plan.md")), true);
  assert.equal(existsSync(join(support, "artifacts", "sha256", exclusiveHash.slice(0, 2), exclusiveHash)), true);
  assert.equal(existsSync(archAbs), false);

  // 5. Delete permanently removes DB rows, external app data, and vault file; preserves repo & non-empty workspace.
  const del = await service.deleteProject(projId, { scope: "local", confirmName: "Alpha" });
  assert.equal(del.vault_deleted, true);
  assert.equal(existsSync(vaultFile), false);
  assert.equal(existsSync(join(projDir, "workspace", "keep-me.txt")), true);
  assert.equal(existsSync(join(externalRepo, "code.ts")), true);
  assert.equal(existsSync(join(support, "artifacts", "sha256", sharedHash.slice(0, 2), sharedHash)), true);
  const remaining = await storage.query("test.get", { sql: "SELECT count(*) AS n FROM projects WHERE id = ?", params: [projId] });
  assert.equal(remaining.n, 0);
  const sub = await storage.query("test.get", { sql: "SELECT ignored_at FROM sync_subscriptions WHERE project_id = ?", params: [projId] });
  assert.ok(sub && sub.ignored_at !== null);

  // Clean up test helper sanity: empty workspace is removed.
  rmSync(join(projDir, "workspace", "keep-me.txt"));
  await cleanupProjectFiles({ support, project_id: projId, task_keys: [], task_aliases: [], exclusive_artifact_hashes: [], session_ids: [], runtime_ids: [], placement_files: [], report_files: [], remove_vault: false });
  assert.equal(existsSync(projDir), false);
});
