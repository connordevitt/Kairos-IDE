// M5 section 7: forward-only numbered migrations, run only at M1 startup step 4 under the
// singleton lock, after a pre-migration backup. There are no down migrations.
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { assertIntegrity, check } from "./assertions.js";
import { StorageError } from "./errors.js";
import { faultPoint } from "./faults.js";
import { APPLICATION_ID } from "./settings.js";

export interface Migration {
  version: number;
  name: string;
  checksum: string;
  sql: string;
  /** `-- kairos:foreign-keys-off` on the first line: SQLite's twelve-step table rebuild. */
  rebuild: boolean;
}

/** migrations/kairos in the repository, from packages/storage/{src,dist}. */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/kairos/", import.meta.url));

const FILE = /^(\d{4})-([a-z0-9][a-z0-9-]*)\.sql$/;

export function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Migration[] {
  const migrations: Migration[] = [];
  for (const file of readdirSync(dir).sort()) {
    const match = FILE.exec(file);
    if (!match) {
      continue;
    }
    const bytes = readFileSync(join(dir, file));
    const sql = bytes.toString("utf8");
    migrations.push({
      version: Number(match[1]),
      name: match[2]!,
      checksum: createHash("sha256").update(bytes).digest("hex"),
      sql,
      rebuild: sql.startsWith("-- kairos:foreign-keys-off"),
    });
  }
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(`migrations must be numbered 0001 upward with no gap; found ${migration.version} at position ${index + 1}`);
    }
  });
  return migrations;
}

function fsyncPath(path: string, dir = false): void {
  // Windows refuses to flush a folder, or a file opened read-only (EPERM); NTFS journals the folder itself.
  if (dir && process.platform === "win32") return;
  const fd = openSync(path, dir ? "r" : "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface BackupResult {
  path: string;
  bytes: number;
  sha256: string;
}

/** Online backup, integrity_check on the copy, fsync of the copy and its directory (section 7 step 4). */
export async function backupTo(db: Database.Database, path: string): Promise<BackupResult> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  await db.backup(path);
  // The copy inherits WAL mode; switch it to a rollback journal so the backup is one
  // self-contained file with no -wal or -shm beside it, then check it whole.
  const copy = new Database(path, { fileMustExist: true });
  try {
    copy.pragma("journal_mode = DELETE");
    const result = assertIntegrity(copy, true);
    if (!result.ok) {
      throw new StorageError("S_IO", `backup ${path} failed integrity_check`, { actual: result.actual });
    }
  } finally {
    copy.close();
  }
  fsyncPath(path);
  fsyncPath(dirname(path), true);
  return { path, bytes: statSync(path).size, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
}

export function backupName(from: number, to: number, now: Date): string {
  const utc = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `kairos-v${from}-to-v${to}-${utc}.db`;
}

export interface MigrateOptions {
  backupDir: string;
  appVersion: string;
  isNew: boolean;
  now?: () => number;
  trace?: (event: string, detail?: Record<string, unknown>) => void;
  /** M21 (KAI-193): runs after each committed migration, so later migrations are captured for sync. */
  afterEach?: (version: number) => void;
}

export interface MigrateReport {
  from: number;
  to: number;
  applied: number[];
  backup: BackupResult | null;
}

/** Applies every pending migration, each in its own BEGIN IMMEDIATE with its schema_migrations row. */
export async function migrate(db: Database.Database, shipped: readonly Migration[], appliedVersion: number, options: MigrateOptions): Promise<MigrateReport> {
  const now = options.now ?? Date.now;
  const pending = shipped.filter((m) => m.version > appliedVersion);
  const to = shipped.at(-1)?.version ?? appliedVersion;
  if (pending.length === 0) {
    return { from: appliedVersion, to: appliedVersion, applied: [], backup: null };
  }
  let backup: BackupResult | null = null;
  if (!options.isNew) {
    try {
      backup = await backupTo(db, join(options.backupDir, backupName(appliedVersion, to, new Date(now()))));
    } catch (error) {
      throw new StorageError("S_IO", `pre-migration backup failed; no migration ran: ${(error as Error).message}`);
    }
    options.trace?.("migration.backup", { ...backup });
  }
  const applied: number[] = [];
  for (const [index, migration] of pending.entries()) {
    if (index > 0) {
      faultPoint("F7");
    }
    options.trace?.("migration.start", { version: migration.version });
    if (migration.rebuild) {
      db.pragma("foreign_keys = OFF");
    }
    try {
      db.exec("BEGIN IMMEDIATE");
      if (migration.version === 1) {
        db.pragma(`application_id = ${APPLICATION_ID}`);
      }
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, checksum, applied_at, app_version) VALUES (?, ?, ?, ?, ?)").run(
        migration.version,
        migration.name,
        migration.checksum,
        now(),
        options.appVersion,
      );
      if (migration.rebuild && (db.pragma("foreign_key_check") as unknown[]).length > 0) {
        throw new Error(`migration ${migration.version} leaves foreign key violations`);
      }
      faultPoint("F8");
      db.exec("COMMIT");
    } catch (error) {
      if (db.inTransaction) {
        db.exec("ROLLBACK");
      }
      throw new StorageError("S_SCHEMA", `migration ${migration.version}-${migration.name} failed and rolled back: ${(error as Error).message}`, {
        version: migration.version,
        last_good: applied.at(-1) ?? appliedVersion,
        backup: backup?.path ?? null,
      });
    } finally {
      if (migration.rebuild) {
        db.pragma("foreign_keys = ON");
      }
    }
    applied.push(migration.version);
    options.afterEach?.(migration.version);
    options.trace?.("migration.end", { version: migration.version });
  }
  // Step 7: A10 and A11 run again by the caller; A11 here guards the rebuilt tables.
  check(assertIntegrity(db));
  return { from: appliedVersion, to, applied, backup };
}
