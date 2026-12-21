// @kairos/storage: M5 operational storage (outline 1.2). Imports nothing from packages/ksp.
export const packageName = "@kairos/storage";

export { openStorage, Storage, type Health, type OpenStorageOptions } from "./client.js";
export { StorageError, STORAGE_CODES, isStorageCode, toStorageError, type StorageCode, type WireError } from "./errors.js";
export { FAULT_POINTS, armFaults, faultHits, faultPoint, parseFault, type FaultPoint } from "./faults.js";
export { uuidv7, UUID_V7 } from "./ids.js";
export { DEFAULT_MIGRATIONS_DIR, loadMigrations, type Migration, type BackupResult } from "./migrations.js";
export type { BackupReason, ScheduledBackupReason } from "./protocol.js"; // KAI-110 lane 5; KAI-058 outline 2.4
export {
  MANAGED_KINDS,
  backupTakenAt,
  retentionPolicy,
  listBackups,
  newestBackup,
  planRetention,
  sweepBackups,
  type BackupEntry,
  type BackupKind,
  type RetentionPlan,
  type RetentionPolicy,
  type SweepReport,
} from "./backups.js";
export { checkDatabaseFile, restoreDatabase, type FileCheck, type RestoreOptions, type RestoreReport } from "./restore.js";
export { HLC_SKEW_LIMIT_MS, SyncCapture, baseHlc, captureRowId, formatHlc, parseHlc, type CaptureSpec, type SyncCaptureOptions } from "./sync-capture.js";
export { openInProcessWriter, openReadOnlyDatabase, type InProcessWriter } from "./in-process.js";
export { openWriterDatabase, storagePaths, type OpenReport, type StorageOptions } from "./open.js";
export {
  APPLICATION_ID,
  BUSY_TIMEOUT_MS,
  PINNED_SQLITE_VERSION,
  RECOVERY_PAYLOAD_LIMIT,
  WRITER_QUEUE_LIMIT,
  readSettings,
  writerPragmas,
  type EffectiveSettings,
} from "./settings.js";
export { parseMountTable, parseDfMountPoint, mountFor, type AssertionId, type AssertionResult } from "./assertions.js";
export {
  OPERATION_KINDS,
  OPEN_PHASES,
  PHASES,
  TERMINAL_PHASES,
  Tx,
  Writer,
  type ApplyOutcome,
  type CommandMeta,
  type CommandOutcome,
  type Handler,
  type HandlerModule,
  type Query,
  type QueryDb,
} from "./writer.js";
