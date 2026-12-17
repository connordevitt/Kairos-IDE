// M5 section 3.3 startup assertions. Each reads the effective value back; a failure is
// S_ASSERT (or S_SCHEMA for A10) naming the assertion, and the caller exits 22 with data preserved.
import { execFileSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import type Database from "better-sqlite3";
import { StorageError } from "./errors.js";
import type { Migration } from "./migrations.js";
import { APPLICATION_ID, BUSY_TIMEOUT_MS, type EffectiveSettings, PINNED_SQLITE_VERSION, REQUIRED_COMPILE_OPTION } from "./settings.js";

export type AssertionId = "A1" | "A2" | "A3" | "A4" | "A5" | "A6" | "A7" | "A8" | "A9" | "A10" | "A11" | "A12";

export interface AssertionResult {
  id: AssertionId;
  name: string;
  ok: boolean;
  expected: unknown;
  actual: unknown;
  note?: string;
}

export function fail(result: AssertionResult): never {
  const code = result.id === "A10" ? "S_SCHEMA" : "S_ASSERT";
  throw new StorageError(code, `${result.id} ${result.name} failed: expected ${JSON.stringify(result.expected)}, got ${JSON.stringify(result.actual)}`, {
    assertion: result.id,
    name: result.name,
    expected: result.expected,
    actual: result.actual,
  });
}

export function check<T extends AssertionResult>(result: T): T {
  if (!result.ok) {
    fail(result);
  }
  return result;
}

export interface MountEntry {
  device: string;
  mountPoint: string;
  fsType: string;
  flags: string[];
}

/** Parses macOS `/sbin/mount` lines: `<device> on <mount point> (<fstype>, <flag>, ...)`. */
export function parseMountTable(text: string): MountEntry[] {
  const entries: MountEntry[] = [];
  for (const line of text.split("\n")) {
    const match = /^(.+?) on (.+) \(([^()]*)\)$/.exec(line.trim());
    if (!match) {
      continue;
    }
    const [fsType = "", ...flags] = match[3]!.split(",").map((part) => part.trim());
    entries.push({ device: match[1]!, mountPoint: match[2]!, fsType, flags });
  }
  return entries;
}

/** Parses `df -P <path>` and returns the "Mounted on" column (it may contain spaces). */
export function parseDfMountPoint(text: string): string | null {
  const row = text.split("\n").filter(Boolean)[1];
  const match = row === undefined ? null : /^\S.*?\s+\d+\s+\d+\s+\d+\s+\d+%\s+(\/.*)$/.exec(row);
  return match ? match[1]! : null;
}

/**
 * The mount holding `path`: the mount point statfs reports (through `df -P`), looked up in the
 * mount table. A path prefix is wrong on macOS: APFS firmlinks put `/private/var` on the Data
 * volume, whose prefix is the sealed `/`, and both report one st_dev (measured 2026-11-15).
 */
export function mountFor(path: string, entries: readonly MountEntry[], mountPoint: string | null): MountEntry | null {
  if (mountPoint !== null) {
    const exact = entries.find((entry) => entry.mountPoint === mountPoint);
    if (exact !== undefined) {
      return exact;
    }
  }
  let best: MountEntry | null = null;
  for (const entry of entries) {
    const point = entry.mountPoint === "/" ? "/" : entry.mountPoint.replace(/\/+$/, "");
    const inside = point === "/" || path === point || path.startsWith(point + sep);
    if (inside && (best === null || point.length > best.mountPoint.length)) {
      best = entry;
    }
  }
  return best;
}

const LOCAL_FS_TYPES = new Set(["apfs", "hfs"]);

function realOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * A1. macOS: the real path's mount has fstypename apfs or hfs and the `local` flag (MNT_LOCAL),
 * and the path is outside iCloud Drive and File Provider folders. statfs type codes are vfs
 * indices assigned at boot (measured: APFS 26, HFS+ 25, MS-DOS 24), so they are not used
 * (KAI032-AP1). Other OS families are not asserted until Phase P.
 */
export function assertLocation(dataDir: string, platform: NodeJS.Platform = process.platform): AssertionResult {
  const name = "location";
  const real = realpathSync(dataDir);
  if (platform !== "darwin") {
    return { id: "A1", name, ok: true, expected: "local volume", actual: real, note: `not asserted on ${platform} until Phase P` };
  }
  const home = realOrSelf(homedir());
  for (const synced of [join(home, "Library", "Mobile Documents"), join(home, "Library", "CloudStorage")]) {
    const syncedReal = realOrSelf(synced);
    for (const root of new Set([synced, syncedReal])) {
      if (real === root || real.startsWith(root + sep)) {
        return { id: "A1", name, ok: false, expected: "outside cloud-sync folders", actual: real };
      }
    }
  }
  const point = parseDfMountPoint(execFileSync("/bin/df", ["-P", real], { encoding: "utf8" }));
  const entry = mountFor(real, parseMountTable(execFileSync("/sbin/mount", { encoding: "utf8" })), point);
  const actual = entry === null ? null : { path: real, mountPoint: entry.mountPoint, fsType: entry.fsType, flags: entry.flags };
  const ok = entry !== null && LOCAL_FS_TYPES.has(entry.fsType) && entry.flags.includes("local");
  return { id: "A1", name, ok, expected: { fsType: [...LOCAL_FS_TYPES], flag: "local" }, actual };
}

/** A2. The data directory is the user's, 0700, not a symlink; the database file is 0600. */
export function assertOwnership(dataDir: string, dbPath: string, platform: NodeJS.Platform = process.platform): AssertionResult {
  const uid = process.getuid?.() ?? -1;
  const dir = lstatSync(dataDir);
  if (platform === "win32") {
    // Windows has no POSIX owner or mode bits (lstat reports uid 0 and mode 666); access is
    // the ACL, and the support folder under %LOCALAPPDATA% inherits a per-user one.
    const ok = !dir.isSymbolicLink() && dir.isDirectory();
    return { id: "A2", name: "ownership and mode", ok, expected: { symlink: false }, actual: { dirSymlink: dir.isSymbolicLink() }, note: `owner and mode not asserted on ${platform} until Phase P` };
  }
  const actual: Record<string, unknown> = {
    dirSymlink: dir.isSymbolicLink(),
    dirOwner: dir.uid,
    dirMode: (dir.mode & 0o777).toString(8),
  };
  let ok = !dir.isSymbolicLink() && dir.isDirectory() && dir.uid === uid && (dir.mode & 0o777) === 0o700;
  try {
    const file = lstatSync(dbPath);
    actual.fileSymlink = file.isSymbolicLink();
    actual.fileOwner = file.uid;
    actual.fileMode = (file.mode & 0o777).toString(8);
    ok = ok && !file.isSymbolicLink() && file.isFile() && file.uid === uid && (file.mode & 0o777) === 0o600;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    actual.file = "absent";
  }
  return { id: "A2", name: "ownership and mode", ok, expected: { owner: uid, dirMode: "700", fileMode: "600", symlink: false }, actual };
}

export interface ExpectedValues {
  sqlite_version: string;
  compile_option: string;
}

export const DEFAULT_EXPECTED: ExpectedValues = { sqlite_version: PINNED_SQLITE_VERSION, compile_option: REQUIRED_COMPILE_OPTION };

/** A3 to A8 and A12, from settings read back after the section 3.2 pragmas. */
export function settingsAssertions(
  settings: EffectiveSettings,
  platform: NodeJS.Platform = process.platform,
  expected: ExpectedValues = DEFAULT_EXPECTED,
): AssertionResult[] {
  const results: AssertionResult[] = [
    { id: "A3", name: "sqlite_version", ok: settings.sqlite_version === expected.sqlite_version, expected: expected.sqlite_version, actual: settings.sqlite_version },
    { id: "A4", name: "journal_mode", ok: settings.journal_mode === "wal", expected: "wal", actual: settings.journal_mode },
    { id: "A5", name: "synchronous", ok: settings.synchronous === 2, expected: 2, actual: settings.synchronous },
    { id: "A6", name: "foreign_keys", ok: settings.foreign_keys === 1, expected: 1, actual: settings.foreign_keys },
  ];
  if (platform === "darwin") {
    const actual = [settings.fullfsync, settings.checkpoint_fullfsync];
    results.push({ id: "A7", name: "fullfsync, checkpoint_fullfsync", ok: actual[0] === 1 && actual[1] === 1, expected: [1, 1], actual });
  } else {
    results.push({ id: "A7", name: "fullfsync, checkpoint_fullfsync", ok: true, expected: "not asserted", actual: [settings.fullfsync, settings.checkpoint_fullfsync], note: `not asserted on ${platform}` });
  }
  results.push({
    id: "A8",
    name: "busy_timeout",
    ok: settings.busy_timeout === BUSY_TIMEOUT_MS && Number.isFinite(settings.busy_timeout) && settings.busy_timeout > 0,
    expected: BUSY_TIMEOUT_MS,
    actual: settings.busy_timeout,
  });
  results.push({
    id: "A12",
    name: "compile_options",
    ok: settings.compile_options.includes(expected.compile_option),
    expected: `includes ${expected.compile_option}`,
    actual: settings.compile_options.includes(expected.compile_option) ? `includes ${expected.compile_option}` : "missing",
  });
  return results;
}

export function userObjectCount(db: Database.Database): number {
  return (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get() as { n: number }).n;
}

/** A9. A new file is empty with id 0 and gets KAIR; a file with another id is never migrated. */
export function assertApplicationId(db: Database.Database): AssertionResult & { isNew: boolean } {
  const id = Number(db.pragma("application_id", { simple: true }));
  const isNew = id === 0 && userObjectCount(db) === 0;
  const ok = id === APPLICATION_ID || isNew;
  return {
    id: "A9",
    name: "application_id",
    ok,
    expected: `0x${APPLICATION_ID.toString(16)}`,
    actual: isNew ? "new file" : `0x${id.toString(16)}`,
    isNew,
  };
}

export interface AppliedMigration {
  version: number;
  name: string;
  checksum: string;
}

export function appliedMigrations(db: Database.Database): AppliedMigration[] {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (exists === undefined) {
    return [];
  }
  return db.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as AppliedMigration[];
}

/**
 * A10. Every applied row matches a shipped migration by version and checksum, and none is newer.
 * With `complete`, the newest applied also equals the newest shipped (after the runner).
 */
export function assertSchemaVersion(applied: readonly AppliedMigration[], shipped: readonly Migration[], complete: boolean): AssertionResult {
  const byVersion = new Map(shipped.map((m) => [m.version, m]));
  const newestShipped = shipped.at(-1)?.version ?? 0;
  const problems: string[] = [];
  for (const row of applied) {
    const migration = byVersion.get(row.version);
    if (migration === undefined) {
      problems.push(row.version > newestShipped ? `v${row.version} is newer than this binary (v${newestShipped})` : `v${row.version} is not shipped`);
    } else if (migration.checksum !== row.checksum) {
      problems.push(`v${row.version} checksum differs`);
    }
  }
  const newestApplied = applied.at(-1)?.version ?? 0;
  if (complete && newestApplied !== newestShipped) {
    problems.push(`newest applied v${newestApplied} is not the newest shipped v${newestShipped}`);
  }
  return {
    id: "A10",
    name: "schema version",
    ok: problems.length === 0,
    expected: { newest: newestShipped, checksums: "match" },
    actual: problems.length === 0 ? { newest: newestApplied } : problems,
  };
}

/** A11. quick_check is ok and foreign_key_check returns zero rows. */
export function assertIntegrity(db: Database.Database, full = false): AssertionResult {
  const check = (db.pragma(full ? "integrity_check" : "quick_check") as Record<string, string>[]).map((row) => Object.values(row)[0]);
  const fk = db.pragma("foreign_key_check") as unknown[];
  const ok = check.length === 1 && check[0] === "ok" && fk.length === 0;
  return {
    id: "A11",
    name: "integrity",
    ok,
    expected: { [full ? "integrity_check" : "quick_check"]: "ok", foreign_key_check: 0 },
    actual: { [full ? "integrity_check" : "quick_check"]: check.slice(0, 5), foreign_key_check: fk.length },
  };
}
