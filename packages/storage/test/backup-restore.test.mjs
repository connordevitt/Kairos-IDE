// Outline 2.4 (P8, KAI-058/KAI-060): the daily backup, retention (KAI-317: no copy, or one daily copy
// with the setting on), and restore with a restore report. The retention fixture is Focus Queue's
// anti-pattern: 238 install backups totalling 8.9 GB beside a 79 MB database (sparse files, so
// no real disk is used). Temp support directories only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { APPLICATION_ID, checkDatabaseFile, listBackups, openStorage, planRetention, restoreDatabase, retentionPolicy, storagePaths, sweepBackups } from "@kairos/storage";
import { HANDLERS, SHIPPED_VERSION, lock, meta, sha256File, tempSupport, writeUpgradeMigrations } from "./helpers.mjs";

/** KAI-187: every database carries the built-in All project (migration 0023), beside the ones a test creates. */
const BUILT_IN_PROJECTS = 1;

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

function support(t) {
  const s = tempSupport("kairos-p8-");
  t.after(s.cleanup);
  return s.dir;
}

/** A sparse file of `bytes` logical size named like a real backup taken at `at`. */
function fakeBackup(dir, kind, at, bytes, version = 13) {
  const folder = join(dir, "backups", kind);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, `kairos-v${version}-to-v${version}-${stamp(at)}.db`);
  closeSync(openSync(path, "w"));
  truncateSync(path, bytes);
  return path;
}

const open = (dir, appVersion = "test", extra = {}) => openStorage({ supportDir: dir, lock: lock(dir), appVersion, handlerModules: [HANDLERS], ...extra });
const createProject = (storage, name) => { const args = { id: randomUUID(), name }; return storage.command("project.create", args, meta("project.create", args)); };

test("retention (KAI-317): nothing with backups off; only the newest daily copy with them on", () => {
  const entries = [];
  for (const kind of ["daily", "weekly", "pre-migration", "pre-upgrade"]) for (let i = 0; i < 3; i += 1) entries.push({ kind, path: `${kind}${i}`, name: `${kind}${i}`, bytes: 10, takenAt: T0 + i * DAY });
  const off = planRetention(entries, retentionPolicy(false));
  assert.deepEqual(off.keep, []); assert.equal(off.remove.length, 12);
  const on = planRetention(entries, retentionPolicy(true));
  assert.deepEqual(on.keep.map((e) => e.path), ["daily2"]); assert.equal(on.remove.length, 11);
});

test("the sweep clears the 238-backup / 8.9 GB anti-pattern to one copy, then to none; other folders are never touched", (t) => {
  const dir = support(t);
  const DB = 79 * 1024 * 1024;
  const PER = Math.floor(8.9e9 / 238);
  for (let i = 0; i < 238; i += 1) fakeBackup(dir, "pre-migration", T0 + i * DAY, PER);
  for (let i = 0; i < 30; i += 1) fakeBackup(dir, "daily", T0 + 200 * DAY + i * DAY, DB);
  for (let i = 0; i < 10; i += 1) fakeBackup(dir, "weekly", T0 + 160 * DAY + i * 7 * DAY, DB);
  const manual = fakeBackup(dir, "manual", T0, PER);
  const imported = fakeBackup(dir, "fq-import", T0, PER);
  const before = listBackups(dir);
  const total = before.reduce((sum, e) => sum + e.bytes, 0);
  assert.equal(before.length, 278); assert.ok(total > 8.9e9);
  const report = sweepBackups(dir, retentionPolicy(true));
  const after = listBackups(dir);
  assert.deepEqual(after.map((e) => [e.kind, e.takenAt]), [["daily", T0 + 229 * DAY]], "the newest daily copy is the one kept");
  assert.equal(report.kept, 1); assert.equal(report.removed.length, 277); assert.deepEqual(report.failed, []);
  assert.equal(report.removedBytes, total - DB);
  assert.equal(sweepBackups(dir, retentionPolicy(true)).removed.length, 0, "a second sweep is a no-op");
  assert.equal(sweepBackups(dir, retentionPolicy(false)).removed.length, 1);
  assert.equal(listBackups(dir).length, 0);
  assert.ok(existsSync(manual) && existsSync(imported), "manual and fq-import copies are not swept");
});

test("a daily backup is an online copy that passes integrity_check and sits in backups/daily", async (t) => {
  const dir = support(t);
  const storage = await open(dir);
  try {
    await createProject(storage, "before daily");
    const copy = await storage.backup("daily");
    assert.ok(copy.path.startsWith(join(dir, "backups", "daily")));
    const check = checkDatabaseFile(copy.path);
    assert.deepEqual(check.integrity, ["ok"]); assert.equal(check.foreignKeyViolations, 0); assert.equal(check.applicationId, APPLICATION_ID);
    assert.equal(check.schemaVersion, SHIPPED_VERSION);
    assert.deepEqual(listBackups(dir).map((e) => e.kind), ["daily"]);
  } finally {
    await storage.close();
  }
});

test("a different build opening the database takes no copy (KAI-317)", async (t) => {
  const dir = support(t);
  let storage = await open(dir, "build-a");
  await createProject(storage, "made by build-a");
  await storage.close();
  storage = await open(dir, "build-b"); await storage.close();
  assert.equal(listBackups(dir).length, 0);
});

/** A populated database with a daily backup taken after 3 projects and 2 more projects after it. */
async function drillFixture(t) {
  const dir = support(t);
  const storage = await open(dir);
  for (const name of ["one", "two", "three"]) await createProject(storage, name);
  const backup = await storage.backup("daily");
  for (const name of ["four", "five"]) await createProject(storage, name);
  await storage.close();
  return { dir, backup: backup.path, db: storagePaths(dir).dbPath };
}

function corrupt(path) {
  const fd = openSync(path, "r+");
  try { writeSync(fd, Buffer.alloc(4096, 0xab), 0, 4096, 4096); } finally { closeSync(fd); }
}

test("restore drill: a corrupted live database is replaced by the backup, checked in full, and reported; the original is preserved", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  corrupt(db);
  const damaged = sha256File(db);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test" });
  t.diagnostic(`P8 restore ${JSON.stringify({ outcome: report.outcome, integrity: report.restored?.integrity, fk: report.restored?.foreignKeyViolations, projects: report.restored?.tables.projects, preserved: Boolean(report.preserved) })}`);
  assert.equal(report.outcome, "restored", report.reason ?? "");
  assert.deepEqual(report.restored.integrity, ["ok"]); assert.equal(report.restored.foreignKeyViolations, 0);
  assert.equal(report.restored.tables.projects, 3 + BUILT_IN_PROJECTS, "state as of the backup");
  assert.equal(report.restored.tables.events, 3); assert.equal(report.restored.tables.command_receipts, 3);
  assert.equal(sha256File(join(report.preserved, "kairos.db")), damaged, "the damaged original is kept for diagnostics");
  assert.equal(statSync(report.reportPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(report.reportPath, "utf8")).outcome, "restored");
  assert.equal(statSync(db).mode & 0o777, 0o600);
  // The restored database opens through the ordinary path and takes writes.
  const storage = await open(dir);
  try {
    assert.equal(await storage.query("count", { table: "projects" }), 3 + BUILT_IN_PROJECTS);
    await createProject(storage, "after restore");
    assert.equal(await storage.query("count", { table: "projects" }), 4 + BUILT_IN_PROJECTS);
  } finally {
    await storage.close();
  }
});

test("restore refuses a damaged, foreign or newer backup and leaves the live database untouched", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  const live = sha256File(db);
  const scratch = mkdtempSync(join(tmpdir(), "kairos-p8-bad-")); t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const damaged = join(scratch, "damaged.db"); copyFileSync(backup, damaged); corrupt(damaged);
  const foreign = join(scratch, "foreign.db"); const other = new Database(foreign); other.exec("CREATE TABLE t (x)"); other.close();
  const newer = join(scratch, "newer.db"); copyFileSync(backup, newer);
  const w = new Database(newer); w.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at, app_version) VALUES (?, 'future', 'c', 1, 'future')").run(SHIPPED_VERSION + 50); w.close();
  const missing = join(scratch, "missing.db");
  for (const [path, why] of [[damaged, /integrity|could not be opened/], [foreign, /application_id/], [newer, /newer than this build/], [missing, /not a regular file/]]) {
    const report = await restoreDatabase({ supportDir: dir, backupPath: path, lock: lock(dir), appVersion: "test" });
    assert.equal(report.outcome, "refused"); assert.match(report.reason, why);
    assert.equal(report.preserved, null); assert.ok(existsSync(report.reportPath));
    assert.equal(sha256File(db), live, "live database unchanged");
  }
  assert.equal(readdirSync(join(dir, "data")).some((name) => name.startsWith("pre-restore-")), false);
});

test("a failure after the swap rolls back to the original database", async (t) => {
  const { dir, backup, db } = await drillFixture(t);
  const live = sha256File(db);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test", afterSwap() { throw new Error("injected after swap"); } });
  assert.equal(report.outcome, "rolled-back"); assert.match(report.reason, /injected after swap/);
  assert.equal(sha256File(db), live);
  assert.ok(readdirSync(join(dir, "data")).some((name) => name.startsWith("failed-restore-")));
  const storage = await open(dir);
  try { assert.equal(await storage.query("count", { table: "projects" }), 5 + BUILT_IN_PROJECTS); } finally { await storage.close(); }
});

test("an older backup migrates forward during restore, and its pre-migration copy goes once that succeeds (KAI-317)", async (t) => {
  const { dir, backup } = await drillFixture(t);
  const migrations = mkdtempSync(join(tmpdir(), "kairos-p8-mig-")); t.after(() => rmSync(migrations, { recursive: true, force: true }));
  writeUpgradeMigrations(migrations, 1);
  const report = await restoreDatabase({ supportDir: dir, backupPath: backup, lock: lock(dir), appVersion: "test-next", migrationsDir: migrations });
  assert.equal(report.outcome, "restored", report.reason ?? "");
  assert.equal(report.restored.migratedFrom, SHIPPED_VERSION); assert.equal(report.restored.schemaVersion, SHIPPED_VERSION + 1);
  assert.deepEqual(listBackups(dir).filter((e) => e.kind === "pre-migration"), []);
});
