// M5-C7: migrations are forward-only and backed up. 20 of 20 upgrades from the shipped schema
// version (HEAD below) through two fixture migrations take a backup that passes integrity_check
// before the first migration; a newer schema and a changed checksum each refuse with exit 22 and
// an unchanged file; a migration killed at F8 leaves the previous version with 0 foreign key
// violations. Fixture numbers follow the shipped head, so a shipped 0002 changes nothing here.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import Database from "better-sqlite3";
import { DEFAULT_MIGRATIONS_DIR, storagePaths } from "@kairos/storage";
import { runHost, SHIPPED_MIGRATIONS, SHIPPED_VERSION, sha256File, tempSupport, versionsThrough, writeUpgradeMigrations } from "./helpers.mjs";

const cleanups = [];
after(() => cleanups.forEach((fn) => fn()));

// HEAD is the shipped schema version; the fixtures become HEAD + 1 (additive), HEAD + 2 (a
// twelve-step rebuild of a referenced table), and HEAD + 3 (fails partway).
const HEAD = SHIPPED_VERSION;
const UPGRADED = versionsThrough(HEAD + 2);

/** A migrations directory holding every shipped migration plus the first `extra` fixtures. */
function migrationsWith(extra, options) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-migrations-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return writeUpgradeMigrations(dir, extra, options);
}

/** A support directory with kairos.db at the shipped version, holding a project and a task. */
async function atShippedVersion() {
  const support = tempSupport();
  cleanups.push(support.cleanup);
  const run = await runHost({ supportDir: support.dir });
  assert.equal(run.code, 0, run.stderr);
  const db = new Database(storagePaths(support.dir).dbPath);
  db.pragma("foreign_keys = ON");
  db.exec(`
    INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Project', 1);
    INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES ('t1', 'p1', 'K-1', 'T', 's', 'a', 1, 1);
  `);
  db.close();
  return support.dir;
}

function inspect(supportDir) {
  const db = new Database(storagePaths(supportDir).dbPath, { readonly: true });
  try {
    return {
      versions: db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all(),
      fk: db.pragma("foreign_key_check").length,
      integrity: db.pragma("integrity_check", { simple: true }),
      tasks: db.prepare("SELECT count(*) FROM tasks").pluck().get(),
    };
  } finally {
    db.close();
  }
}

describe("M5-C7", () => {
  test("20 of 20 upgrades from the shipped version back up first, and delete the copy once the upgrade passes its checks (KAI-317)", async () => {
    const upgrade = migrationsWith(2);
    let passed = 0;
    for (let i = 0; i < 20; i += 1) {
      const dir = await atShippedVersion();
      const run = await runHost({ supportDir: dir, migrationsDir: upgrade });
      assert.equal(run.code, 0, run.stderr + JSON.stringify(run.lines.at(-1)));
      const names = run.lines.filter((l) => l.event === "trace").map((l) => l.name);
      const backupAt = names.indexOf("migration.backup");
      assert.ok(backupAt >= 0 && backupAt < names.indexOf("migration.start"), names.join(","));
      assert.ok(names.indexOf("migration.backup_removed") > backupAt, names.join(","));
      assert.deepEqual(readdirSync(storagePaths(dir).backupDir), [], "the live database is the only copy");
      assert.deepEqual(inspect(dir), { versions: UPGRADED, fk: 0, integrity: "ok", tasks: 1 });
      const ready = run.lines.find((l) => l.event === "ready");
      assert.equal(ready.health.settings.foreign_keys, 1, "the rebuild turns foreign_keys back on");
      passed += 1;
    }
    assert.equal(passed, 20);
  });

  test("a brand-new database migrates with no backup", async () => {
    const support = tempSupport();
    cleanups.push(support.cleanup);
    const run = await runHost({ supportDir: support.dir, migrationsDir: migrationsWith(2) });
    assert.equal(run.code, 0, run.stderr);
    assert.ok(!run.lines.some((l) => l.name === "migration.backup"));
    assert.deepEqual(inspect(support.dir).versions, UPGRADED);
  });

  test("a newer schema refuses with exit 22 and an unchanged file", async () => {
    const dir = await atShippedVersion();
    assert.equal((await runHost({ supportDir: dir, migrationsDir: migrationsWith(2) })).code, 0);
    const before = sha256File(storagePaths(dir).dbPath);
    const run = await runHost({ supportDir: dir }); // this binary ships only up to HEAD
    const exit = run.lines.find((l) => l.event === "exit");
    assert.equal(run.code, 22);
    assert.equal(exit.error.code, "S_SCHEMA");
    assert.match(exit.error.message, /newer than this binary/);
    assert.equal(sha256File(storagePaths(dir).dbPath), before);
  });

  test("a changed checksum refuses with exit 22 and an unchanged file", async () => {
    const dir = await atShippedVersion();
    const before = sha256File(storagePaths(dir).dbPath);
    // An applied migration whose bytes changed: the first and the head (one file while HEAD is 1).
    const run = await runHost({ supportDir: dir, migrationsDir: migrationsWith(0, { changeChecksumOf: SHIPPED_MIGRATIONS[0] }) });
    const exit = run.lines.find((l) => l.event === "exit");
    assert.equal(run.code, 22);
    assert.equal(exit.error.code, "S_SCHEMA");
    assert.match(exit.error.message, /checksum differs/);
    assert.equal(sha256File(storagePaths(dir).dbPath), before);
  });

  for (const [fault, expected] of [
    ["F8:1", versionsThrough(HEAD)],
    ["F7:1", versionsThrough(HEAD + 1)],
    ["F8:2", versionsThrough(HEAD + 1)],
  ]) {
    test(`a kill at ${fault} leaves the previous version with 0 foreign key violations`, async () => {
      const dir = await atShippedVersion();
      const run = await runHost({ supportDir: dir, migrationsDir: migrationsWith(2), faultPoints: true }, { KAIROS_FAULT: fault });
      assert.equal(run.signal, "SIGKILL", `${run.code} ${run.stderr}`);
      assert.deepEqual(inspect(dir), { versions: expected, fk: 0, integrity: "ok", tasks: 1 });
      assert.equal(readdirSync(storagePaths(dir).backupDir).length, 1, "the backup is kept");
      const restart = await runHost({ supportDir: dir, migrationsDir: migrationsWith(2) });
      assert.equal(restart.code, 0, restart.stderr);
      assert.deepEqual(inspect(dir).versions, UPGRADED);
      assert.deepEqual(readdirSync(storagePaths(dir).backupDir), [], "the upgrade that worked clears the failed one's copy");
    });
  }

  test("a failing migration rolls back whole, keeps the last good version and the backup, and exits 22", async () => {
    const dir = await atShippedVersion();
    const run = await runHost({ supportDir: dir, migrationsDir: migrationsWith(3) });
    const exit = run.lines.find((l) => l.event === "exit");
    assert.equal(run.code, 22);
    assert.equal(exit.error.code, "S_SCHEMA");
    assert.equal(exit.error.details.version, HEAD + 3);
    assert.equal(exit.error.details.last_good, HEAD + 2);
    assert.deepEqual(inspect(dir), { versions: UPGRADED, fk: 0, integrity: "ok", tasks: 1 });
    const db = new Database(storagePaths(dir).dbPath, { readonly: true });
    try {
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'fixture_partial'").get(), undefined);
    } finally {
      db.close();
    }
    const [name] = readdirSync(storagePaths(dir).backupDir);
    assert.match(name, new RegExp(`^kairos-v${HEAD}-to-v${HEAD + 3}-\\d{8}T\\d{6}Z\\.db$`));
    const copy = new Database(join(storagePaths(dir).backupDir, name), { readonly: true });
    try {
      assert.equal(copy.pragma("integrity_check", { simple: true }), "ok");
      assert.deepEqual(copy.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all(), versionsThrough(HEAD), "the backup precedes the first migration");
      assert.equal(copy.prepare("SELECT count(*) FROM tasks").pluck().get(), 1);
    } finally {
      copy.close();
    }
  });

  test("the shipped migrations are numbered from 0001 with no gap", async () => {
    const files = readdirSync(DEFAULT_MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    files.forEach((file, i) => assert.equal(Number(file.slice(0, 4)), i + 1, file));
    assert.deepEqual(files, SHIPPED_MIGRATIONS, "the helper reads the same shipped set");
    assert.ok(HEAD >= 1);
  });

  test("upgrade fixtures are numbered after the shipped head and carry no number of their own", () => {
    const dir = migrationsWith(3);
    const files = readdirSync(dir).sort();
    assert.deepEqual(files.slice(0, HEAD), SHIPPED_MIGRATIONS);
    assert.deepEqual(
      files.slice(HEAD).map((f) => Number(f.slice(0, 4))),
      [HEAD + 1, HEAD + 2, HEAD + 3],
    );
    assert.ok(readdirSync(new URL("./fixtures/migrations-upgrade/", import.meta.url)).every((f) => /^next\d+-/.test(f)));
  });
});
