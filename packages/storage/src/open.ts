// M1 startup step 4 for kairos.db: assertions, then migrations, then assertions again.
// Order matters for "data preserved": A1 and A2 run before any open, and A9 to A11 run on a
// read-only probe before the writer applies WAL, so a refused file keeps its exact bytes.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import {
  type AssertionResult,
  DEFAULT_EXPECTED,
  type ExpectedValues,
  appliedMigrations,
  assertApplicationId,
  assertIntegrity,
  assertLocation,
  assertOwnership,
  assertSchemaVersion,
  check,
  settingsAssertions,
} from "./assertions.js";
import { StorageError } from "./errors.js";
import { type MigrateReport, type Migration, backupName, backupTo, loadMigrations, migrate } from "./migrations.js";
import { type CaptureSpec, SyncCapture } from "./sync-capture.js";
import { BUSY_TIMEOUT_MS, type EffectiveSettings, applyPragmas, readSettings, readerPragmas, writerPragmas } from "./settings.js";

export interface StorageOptions {
  /** `<support>` (M13 section 5). kairos.db lives in `<support>/data/`, backups in `<support>/backups/`. */
  supportDir: string;
  /**
   * M1 startup step 1's singleton lock (`<support>/run/kairosd.lock`). Storage never opens that file:
   * closing any descriptor to it would drop the lock (M1 section 3). Passing it attests step 1 ran.
   */
  lock: { path: string; acquiredAt: number };
  appVersion: string;
  /** Module specifiers (file URLs or package names) each exporting a HandlerModule; imported in both workers. */
  handlerModules?: string[];
  migrationsDir?: string;
  /** Arms KAIROS_FAULT (section 9). Fault-injection builds only. */
  faultPoints?: boolean;
  /** Mutation-fixture seams for M5-C2 (assertions that cannot fail on a healthy build). Tests only. */
  testSeams?: { pragmaOverrides?: string[]; expected?: Partial<ExpectedValues> };
  platform?: NodeJS.Platform;
  /** M21 (KAI-193): the sync registry's capture specs; the writer installs TEMP capture triggers from them. */
  syncCapture?: CaptureSpec[];
  /** M21: this host's label for a new sync_host row (kairosd passes the computer name). */
  hostLabel?: string;
}

export interface Paths {
  dataDir: string;
  dbPath: string;
  backupDir: string;
}

export function storagePaths(supportDir: string): Paths {
  return {
    dataDir: join(supportDir, "data"),
    dbPath: join(supportDir, "data", "kairos.db"),
    backupDir: join(supportDir, "backups", "pre-migration"),
  };
}

export interface OpenReport {
  assertions: AssertionResult[];
  settings: EffectiveSettings;
  migration: MigrateReport;
  schemaVersion: number;
}

export type Trace = (event: string, detail?: Record<string, unknown>) => void;

/** Read-write and read-only opens of kairos.db in this thread (M5-C9 instrumentation). */
export const connectionCounts = { readWrite: 0, readOnly: 0, probe: 0 };

function newFile(dbPath: string): boolean {
  return !existsSync(dbPath) || statSync(dbPath).size === 0;
}

function probe(dbPath: string, shipped: readonly Migration[]): AssertionResult[] {
  connectionCounts.probe += 1;
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
  try {
    db.pragma("trusted_schema = OFF");
    const results: AssertionResult[] = [];
    const a9 = check(assertApplicationId(db));
    results.push(a9);
    if (!a9.isNew) {
      results.push(check(assertSchemaVersion(appliedMigrations(db), shipped, false)));
      results.push(check(assertIntegrity(db)));
    }
    return results;
  } finally {
    db.close();
  }
}

/** `<data>/opened-by`: the build that last opened kairos.db, for the pre-upgrade copy. */
const OPENED_BY = "opened-by";

function readOpenedBy(dataDir: string): string | null {
  try {
    const text = readFileSync(join(dataDir, OPENED_BY), "utf8").trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function writeOpenedBy(dataDir: string, appVersion: string): void {
  if (readOpenedBy(dataDir) === appVersion) return;
  const temp = join(dataDir, `${OPENED_BY}.tmp`);
  writeFileSync(temp, `${appVersion}\n`, { mode: 0o600 });
  renameSync(temp, join(dataDir, OPENED_BY));
}

export interface OpenedWriter {
  db: Database.Database;
  report: OpenReport;
  /** M21 change capture on this connection (ready once migration 0024 is applied). */
  capture: SyncCapture;
}

export async function openWriterDatabase(options: StorageOptions, trace: Trace = () => {}): Promise<OpenedWriter> {
  const platform = options.platform ?? process.platform;
  const { dataDir, dbPath, backupDir } = storagePaths(options.supportDir);
  if (options.lock === undefined || typeof options.lock.path !== "string") {
    throw new StorageError("S_ASSERT", "storage opens only after M1 startup step 1 holds the singleton lock", { assertion: "lock" });
  }
  trace("storage.open", { lock: options.lock.path, lockAcquiredAt: options.lock.acquiredAt });
  const shipped = loadMigrations(options.migrationsDir);
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  const assertions: AssertionResult[] = [];
  assertions.push(check(assertLocation(dataDir, platform)));
  assertions.push(check(assertOwnership(dataDir, dbPath, platform)));

  const isNew = newFile(dbPath);
  if (!isNew) {
    assertions.push(...probe(dbPath, shipped));
  } else if (!existsSync(dbPath)) {
    closeSync(openSync(dbPath, "wx", 0o600));
  }

  const db = new Database(dbPath, { timeout: BUSY_TIMEOUT_MS });
  connectionCounts.readWrite += 1;
  try {
    for (const pragma of writerPragmas(platform)) {
      try {
        db.pragma(pragma);
      } catch (error) {
        // WAL cannot be entered while another connection holds the file in rollback mode.
        // The read-back below then reports the real mode, and A4 refuses by name.
        if (!(pragma.startsWith("journal_mode") && String((error as { code?: string }).code).startsWith("SQLITE_BUSY"))) {
          throw error;
        }
        trace("storage.pragma_refused", { pragma, code: (error as { code?: string }).code });
      }
    }
    if (options.testSeams?.pragmaOverrides) {
      applyPragmas(db, options.testSeams.pragmaOverrides);
    }
    const settings = readSettings(db);
    const expected = { ...DEFAULT_EXPECTED, ...options.testSeams?.expected };
    for (const result of settingsAssertions(settings, platform, expected)) {
      assertions.push(check(result));
    }
    const a9 = check(assertApplicationId(db));
    if (isNew) {
      assertions.push(a9);
    }
    const applied = appliedMigrations(db);
    check(assertSchemaVersion(applied, shipped, false));
    // Outline 2.4 pre-upgrade copy: a different build opening an existing database with no pending
    // migration (a pending one takes its own pre-migration backup) copies it before writing anything.
    const appliedVersion = applied.at(-1)?.version ?? 0;
    const previousBuild = readOpenedBy(dataDir);
    if (!a9.isNew && previousBuild !== null && previousBuild !== options.appVersion && !shipped.some((m) => m.version > appliedVersion)) {
      try {
        const copy = await backupTo(db, join(dirname(backupDir), "pre-upgrade", backupName(appliedVersion, appliedVersion, new Date())));
        trace("storage.pre_upgrade_backup", { ...copy, from: previousBuild, to: options.appVersion });
      } catch (error) {
        throw new StorageError("S_IO", `pre-upgrade backup failed; nothing was written: ${(error as Error).message}`);
      }
    }
    const capture = new SyncCapture(db, options.hostLabel === undefined ? {} : { label: options.hostLabel });
    const specs = options.syncCapture ?? [];
    // Before and between migrations the registry may name columns a pending migration adds (R1 N6),
    // so only the install after the last migration is strict.
    capture.install(specs, appliedVersion, { strict: false });
    const migration = await migrate(db, shipped, appliedVersion, {
      backupDir,
      appVersion: options.appVersion,
      isNew: a9.isNew,
      trace,
      afterEach: (version) => void capture.install(specs, version, { strict: false }),
    });
    const after = appliedMigrations(db);
    capture.install(specs, after.at(-1)?.version ?? 0);
    assertions.push(check(assertSchemaVersion(after, shipped, true)));
    assertions.push(check(assertIntegrity(db)));
    writeOpenedBy(dataDir, options.appVersion);
    trace("storage.ready", { schemaVersion: after.at(-1)?.version ?? 0 });
    return { db, capture, report: { assertions, settings: readSettings(db), migration, schemaVersion: after.at(-1)?.version ?? 0 } };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openReaderDatabase(options: StorageOptions): Database.Database {
  const { dbPath } = storagePaths(options.supportDir);
  const db = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
  connectionCounts.readOnly += 1;
  applyPragmas(db, readerPragmas());
  const fk = Number(db.pragma("foreign_keys", { simple: true }));
  const busy = Number(db.pragma("busy_timeout", { simple: true }));
  const trusted = Number(db.pragma("trusted_schema", { simple: true }));
  if (fk !== 1 || busy !== BUSY_TIMEOUT_MS || trusted !== 0) {
    db.close();
    throw new StorageError("S_ASSERT", "reader settings did not take", { assertion: "reader", foreign_keys: fk, busy_timeout: busy, trusted_schema: trusted });
  }
  return db;
}
