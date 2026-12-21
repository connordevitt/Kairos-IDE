// M5 section 7.1 (KAI-317; the maintainer, 2026-12-18): which database copies stay. The live kairos.db is the one
// copy each device needs. With the `backups.enabled` setting on, one daily copy stays beside it; with
// it off, none. A pre-migration copy lives only while its migration runs (open.ts), so one found here
// belongs to a migration that failed: it stays until the database opens again. Weekly and pre-upgrade
// copies are no longer taken; the sweep still clears old ones. fq-import and manual copies belong to
// the flows that made them and are never deleted here.
import { closeSync, fsyncSync, openSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** Backup folders under `<support>/backups/` that the retention sweep owns. */
export const MANAGED_KINDS = ["daily", "weekly", "pre-migration", "pre-upgrade"] as const;
export type BackupKind = (typeof MANAGED_KINDS)[number];

/** How many of the newest copies of each kind stay; a kind left out keeps none. */
export type RetentionPolicy = Partial<Record<BackupKind, number>>;

/** KAI-317: one daily copy with the setting on, nothing with it off. */
export const retentionPolicy = (enabled: boolean): RetentionPolicy => (enabled ? { daily: 1 } : {});

export interface BackupEntry {
  kind: BackupKind;
  path: string;
  name: string;
  bytes: number;
  /** Unix ms from the file name's UTC stamp, else the file's mtime. */
  takenAt: number;
}

const NAME = /^kairos-v\d+-to-v\d+-(\d{8}T\d{6}Z)\.db$/;

export function backupTakenAt(name: string): number | null {
  const stamp = NAME.exec(name)?.[1];
  if (!stamp) return null;
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Every managed backup file, newest first within each kind. Missing folders are empty. */
export function listBackups(supportDir: string): BackupEntry[] {
  const entries: BackupEntry[] = [];
  for (const kind of MANAGED_KINDS) {
    const dir = join(supportDir, "backups", kind);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.startsWith("kairos-") || !name.endsWith(".db")) continue;
      const path = join(dir, name);
      const info = statSync(path, { throwIfNoEntry: false });
      if (!info?.isFile()) continue;
      entries.push({ kind, path, name, bytes: info.size, takenAt: backupTakenAt(name) ?? info.mtimeMs });
    }
  }
  return entries.sort((a, b) => (a.kind === b.kind ? b.takenAt - a.takenAt || (a.name < b.name ? 1 : -1) : a.kind < b.kind ? -1 : 1));
}

export interface RetentionPlan {
  keep: BackupEntry[];
  remove: BackupEntry[];
}

/** Pure retention decision: the newest `policy[kind]` copies of each kind stay. */
export function planRetention(entries: readonly BackupEntry[], policy: RetentionPolicy): RetentionPlan {
  const plan: RetentionPlan = { keep: [], remove: [] };
  for (const kind of MANAGED_KINDS) {
    const list = entries.filter((entry) => entry.kind === kind).sort((a, b) => b.takenAt - a.takenAt || (a.name < b.name ? 1 : -1));
    const count = policy[kind] ?? 0;
    plan.keep.push(...list.slice(0, count));
    plan.remove.push(...list.slice(count));
  }
  return plan;
}

export interface SweepReport {
  kept: number;
  removed: { path: string; kind: BackupKind; bytes: number }[];
  removedBytes: number;
  failed: { path: string; message: string }[];
}

function fsyncDir(dir: string): void {
  // Windows refuses to flush a folder (EPERM); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Lists, plans, and deletes. A file that cannot be deleted is reported, never retried in a loop. */
export function sweepBackups(supportDir: string, policy: RetentionPolicy): SweepReport {
  const plan = planRetention(listBackups(supportDir), policy);
  const removed: SweepReport["removed"] = [];
  const failed: SweepReport["failed"] = [];
  const dirs = new Set<string>();
  for (const entry of plan.remove) {
    try {
      unlinkSync(entry.path);
      removed.push({ path: entry.path, kind: entry.kind, bytes: entry.bytes });
      dirs.add(join(supportDir, "backups", entry.kind));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      failed.push({ path: entry.path, message: (error as Error).message });
    }
  }
  for (const dir of dirs) fsyncDir(dir);
  return { kept: plan.keep.length + failed.length, removed, removedBytes: removed.reduce((sum, r) => sum + r.bytes, 0), failed };
}

/** Newest copy of one kind, or null. */
export function newestBackup(supportDir: string, kind: BackupKind): BackupEntry | null {
  return listBackups(supportDir).find((entry) => entry.kind === kind) ?? null;
}
