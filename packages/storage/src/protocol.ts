// Messages between the main thread and the storage workers. Names and plain data only;
// functions never cross the worker boundary (M5 section 5.1).
import type { WireError } from "./errors.js";
import type { OpenReport, StorageOptions } from "./open.js";
import type { CommandMeta } from "./writer.js";

/**
 * Why an online backup is taken. `pre-migration` goes to `backups/pre-migration/`, `test` to
 * `backups/manual/`. KAI-110 lane 5 (master plan C2): `fq-import` is the backup a Focus Queue
 * import takes before its first write (`backups/fq-import/`), and `fq-rehearsal` the copy a
 * rehearsal runs against (`backups/fq-rehearsal/`, moved out at once).
 */
export type BackupReason = "pre-migration" | "test" | "fq-import" | "fq-rehearsal" | ScheduledBackupReason;
/** Outline 2.4 (KAI-058), KAI-317: kairosd's daily schedule, in `backups/daily/` and swept by retention. */
export type ScheduledBackupReason = "daily";

export type WriterRequest =
  | { id: number; call: "command"; name: string; args: unknown; meta: CommandMeta }
  | { id: number; call: "apply"; name: string; args: unknown }
  | { id: number; call: "operations.open" }
  | { id: number; call: "health" }
  | { id: number; call: "backup"; reason: BackupReason }
  | { id: number; call: "close" };

export type ReaderRequest =
  | { id: number; call: "query"; name: string; params: unknown }
  | { id: number; call: "close" };

export type WorkerReply = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: WireError };

export type WorkerEvent =
  | { type: "ready"; report?: OpenReport }
  | { type: "fatal"; error: WireError }
  | { type: "trace"; event: string; detail?: Record<string, unknown>; at: number };

export type WorkerData = StorageOptions;
