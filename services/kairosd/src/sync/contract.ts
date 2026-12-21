/**
 * M21 sync engine seam (KAI-193 lane L1). Consumers: L2 (peer transport),
 * L3 (files), L5 (agents on another Mac). Owner L1 messages the KAI-193
 * orchestrator before changing anything here that a consumer depends on.
 *
 * Design: docs/modules/m21-multi-host-sync.md sections 4, 5 and 10.
 */

/** Section 4 table classes. */
export type SyncClass = "shared" | "owned" | "local" | "rebuilt";

/**
 * Hybrid logical clock value, sortable as text:
 * `<wall ms, 13 digits>-<counter, 6 digits>-<origin host_id>`.
 */
export type Hlc = string;

export interface SyncTableSpec {
  table: string;
  class: SyncClass;
  primaryKey: string[];
  /** Columns that sync, without the primary key. Required for "shared" and "owned"; leave out local-only ones (revision, ...). */
  fields?: string[];
  /** Class "owned": the `peer_*` mirror table that holds other hosts' rows. */
  mirrorTable?: string;
  /** Per-project subscription: which project a row belongs to (null = catalog / always). */
  projectOf?: (row: Record<string, unknown>) => string | null;
  /**
   * The same as SQL over row alias `R` (for example `R.project_id`). Capture runs as TEMP triggers
   * in the writer, where `projectOf` cannot run, so a table whose rows belong to a project gives this.
   */
  projectSql?: string | null;
}

export interface AppliedChange {
  table: string;
  rowId: string;
  op: "upsert" | "delete";
  fields: Record<string, unknown>;
  hlc: Hlc;
  originHostId: string;
}

export interface SyncEngine {
  hostId(): string;
  now(): Hlc;
  registerTable(spec: SyncTableSpec): void;
  /**
   * Local reactions to an applied peer change (cleanup, file writes). Runs in kairosd's main thread
   * right after the apply batch commits; `tx` is null (the transaction lives in the writer worker).
   * At least once (R1 M1): the applied rows are kept in sync_reactions with the commit and cleared
   * after the callbacks ran; a crash in between re-runs them before the next peer link applies
   * anything (or when the daemon calls replayReactions). Register at daemon start, before L2's
   * links attach, and keep reactions idempotent.
   */
  onApplied(table: string, cb: (tx: unknown, change: AppliedChange) => void): () => void;
  /** A task key changed by collision rename (section 5.3); L3 moves the task folder. */
  onTaskKeyChanged(cb: (taskId: string, oldKey: string, newKey: string, alias?: boolean) => void): () => void;
  subscribedProjects(): string[];
  /** Snapshot from a peer, then follow the log. */
  addProject(projectId: string): Promise<void>;
  /** Stop syncing and drop the local copy. Never touches clones. */
  removeProject(projectId: string): Promise<void>;
  /** L3 reports conflict-copy counts per project for `sync.status` / `sync.catalog`. */
  setConflictProvider(provider: ConflictProvider): void;
}

/** Supplied by L3: conflict copies per project on this host (section 10 "Conflict"). */
export interface ConflictProvider {
  conflictCount(projectId: string): number;
}

/**
 * Host key (section 3, 6): P-256, private half in the macOS Keychain behind a
 * fakeable store. L2 signs gateway challenges and join requests with it.
 */
export interface HostKey {
  /** ES256 signature (IEEE P1363 r||s, base64url) over `data`. */
  sign(data: Uint8Array | string): string;
  /** Public half as a JWK `{ kty: "EC", crv: "P-256", x, y }`. */
  publicJwk(): { kty: "EC"; crv: "P-256"; x: string; y: string };
  /** RFC 7638 JWK thumbprint (sha256, base64url). */
  thumbprint(): string;
}
