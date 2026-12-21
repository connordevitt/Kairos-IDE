// Every KSP error code with its `retryable` value (M4 section 9): M4's own
// codes (9.1), M1 section 8's, the M2 section 12 codes kairosd relays, and the
// codes other module documents own (9.2). `from` is the outline item whose
// build first produces the code over KSP; M4-C10's trace test checks that
// every code produced at or before 1.1 has a named test.

export type ErrorOrigin = "M4" | "M1" | "M2" | "M5" | "M6" | "M7" | "M8" | "M9" | "M12" | "M17" | "M21";
export type ErrorRow = { retryable: boolean | "per-occurrence"; owner: ErrorOrigin; closes: boolean; from: string };

const row = (retryable: ErrorRow["retryable"], owner: ErrorOrigin, from: string, closes = false): ErrorRow => ({ retryable, owner, closes, from });

export const ERROR_CODES: Readonly<Record<string, ErrorRow>> = Object.freeze({
  // M4 section 9.1
  E_HELLO_TIMEOUT: row(true, "M4", "1.1", true),
  E_ROLE_FORBIDDEN: row(false, "M4", "1.1"),
  E_RUNTIME_TOKEN: row(false, "M4", "1.1"),
  E_CAPABILITY_REQUIRED: row(false, "M4", "1.1"),
  E_NOT_FOUND: row(false, "M4", "1.1"),
  E_IDEMPOTENCY_CONFLICT: row(false, "M4", "1.10"),
  E_IN_PROGRESS: row(true, "M4", "1.10"),
  E_COMMAND_EXPIRED: row(false, "M4", "1.10"),
  E_REVISION_CONFLICT: row(false, "M4", "1.9"),
  E_CURSOR_EXPIRED: row(false, "M4", "1.9"),
  E_LIMIT_CONNECTIONS: row(true, "M4", "1.1", true),
  E_BUSY: row(true, "M4", "1.2"),
  E_DISK_FULL: row(false, "M4", "1.2"),
  E_STORAGE: row(false, "M4", "1.2"),
  // M1 section 8
  E_NOT_READY: row(true, "M1", "0"),
  E_HOST_LOST: row(true, "M1", "0"), // One documented exception: RETRYABLE_EXCEPTIONS (AP-K33-1).
  E_RESUME_NOT_AVAILABLE: row(false, "M1", "0"),
  E_LEASE_HELD: row(true, "M1", "0"),
  // M2 section 12 codes KSP returns or relays
  E_FRAME: row(false, "M2", "0", true),
  E_SCHEMA: row(false, "M2", "0"),
  E_UNKNOWN_TYPE: row(false, "M2", "0"),
  E_PROTOCOL_MAJOR: row(false, "M2", "0"),
  E_AUTH: row(false, "M2", "0", true),
  E_TOO_MANY_REQUESTS: row(true, "M2", "1.1"),
  E_INVALID_ARGUMENT: row(false, "M2", "1.1"),
  E_SESSION_UNKNOWN: row(false, "M2", "0"),
  E_STALE_EPOCH: row(false, "M2", "0"),
  E_SESSION_EXITED: row(false, "M2", "0"),
  E_SPAWN_FAILED: row(false, "M2", "0"),
  E_LIMIT_SESSIONS: row(true, "M2", "0"),
  E_LEASE_FENCED: row(false, "M2", "0"),
  E_INPUT_GAP: row(false, "M2", "0"),
  E_INPUT_WINDOW: row(true, "M2", "0"),
  E_SEQ_EXPIRED: row(false, "M2", "0"),
  E_MODEL_UNAVAILABLE: row("per-occurrence", "M2", "0"),
  E_SNAPSHOT_UNFAITHFUL: row("per-occurrence", "M2", "0"),
  E_DRAINING: row(false, "M2", "0"),
  E_INTERNAL: row(false, "M2", "0"),
  // M4 section 9.2: owned by other module documents
  E_OPERATION_OPEN: row(true, "M5", "1.2"),
  E_WORKSPACE_CONFLICT: row(false, "M9", "1.7"),
  E_SPAWN_CONFLICT: row(false, "M8", "1.7"),
  E_WORKSPACE_UNAVAILABLE: row(false, "M9", "1.7"),
  E_PATH_OCCUPIED: row(false, "M9", "1.7"),
  E_BRANCH_EXISTS: row(false, "M9", "1.7"),
  E_GIT_LOCKED: row(true, "M9", "1.7"),
  E_GIT_FAILED: row(false, "M9", "1.7"),
  E_GIT_UNSUPPORTED: row(false, "M9", "1.7"),
  E_REPO_UNSUPPORTED: row(false, "M9", "1.7"),
  E_OWNERSHIP: row(false, "M9", "1.7"),
  E_PLAN_UNKNOWN: row(false, "M9", "5.1"),
  E_PLAN_EXPIRED: row(false, "M9", "5.1"),
  E_PLAN_MISMATCH: row(false, "M9", "5.1"),
  // M9 section 7.6: remote Git and the GitHub CLI (KAI-088 lane C; outline 5.1 pulled forward)
  E_REF_PROTECTED: row(false, "M9", "5.1"),
  E_PUSH_REJECTED: row(false, "M9", "5.1"),
  E_LEASE_MISMATCH: row(false, "M9", "5.1"),
  E_NOT_INTEGRATED: row(false, "M9", "5.1"),
  E_REMOTE_DELETE_OFF: row(false, "M9", "5.1"),
  E_GH_MISSING: row(false, "M9", "5.1"),
  E_GH_AUTH: row(false, "M9", "5.1"),
  E_GH_FAILED: row(false, "M9", "5.1"),
  E_TASK_CLOSED: row(false, "M8", "1.3"),
  E_STAGE_EVIDENCE: row(false, "M8", "1.6"),
  E_UNKNOWN_SCOPE: row(false, "M6", "1.5"),
  E_UNKNOWN_TARGET: row(false, "M6", "1.5"),
  E_IO: row(false, "M6", "1.5"),
  // M12 remote access (KAI-094 strategy section 6.3; outline 4.7 started early)
  E_REMOTE_OFF: row(false, "M12", "4.7"),
  E_TAILSCALE_UNAVAILABLE: row(false, "M12", "4.7"),
  E_PORT_IN_USE: row(false, "M12", "4.7"),
  E_PAIRING_INVALID: row(false, "M12", "4.7"),
  E_PAIRING_EXPIRED: row(false, "M12", "4.7"),
  E_DEVICE_REVOKED: row(false, "M12", "4.7", true),
  E_ACCESS_LEVEL: row(false, "M12", "4.7"),
  // M17 Files group (docs/modules/m17-files.md section 5, KAI-091 draft)
  E_PATH_TRAVERSAL: row(false, "M17", "3.5"),
  E_PATH_SYMLINK: row(false, "M17", "3.5"),
  E_READ_ONLY: row(false, "M17", "3.5"),
  // M7 library (docs/modules/m7-library.md section 5, KAI-115): credentials and Kairos-internal or
  // credential-shaped source paths never enter the library. details carry rule IDs, never the text.
  E_SECRET_DETECTED: row(false, "M7", "3.8"),
  E_SOURCE_REFUSED: row(false, "M7", "3.8"),
  // KAI-110 lane 1: a development-process edit Focus Queue refuses (details.code is a
  // DevelopmentErrorCode from @kairos/domain/development; the message is Focus Queue's text).
  E_REFUSED: row(false, "M8", "KAI-110"),
  // M21 section 8 (KAI-193 L5): a request about another Mac's agent, session, or attention item needs
  // its owner host, which is not connected now (details.reason "offline"), or a relay this build lacks
  // (details.reason "relay_unavailable"). details names the owner: host_id and label.
  E_OWNER_UNAVAILABLE: row(false, "M21", "4.9"),
  E_NODE_UNREACHABLE: row(true, "M12", "KAI-191"),
});

export type KspErr = { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };

/**
 * Documented exceptions to a code's table `retryable`, each keyed to its cause
 * in `details`; never a blanket skip. AP-K33-1 (decision D2, a proposal routed
 * to M1 section 8 and M4 section 9.1): a running host refused kairosd's own
 * hello with E_AUTH, which no retry can fix (KAI-010 review S1).
 */
export const RETRYABLE_EXCEPTIONS: Readonly<Record<string, { when: (details: Record<string, unknown> | undefined) => boolean; retryable: boolean; source: string }>> = Object.freeze({
  E_HOST_LOST: { when: (details) => details?.["host_error"] === "E_AUTH", retryable: false, source: "AP-K33-1" },
});

/** The `retryable` an error must carry: the table's, or a documented exception's when its cause is present; null for per-occurrence codes. */
export function expectedRetryable(code: string, details?: Record<string, unknown>): boolean | null {
  const exception = RETRYABLE_EXCEPTIONS[code];
  if (exception !== undefined && exception.when(details)) return exception.retryable;
  const row = ERROR_CODES[code];
  if (row === undefined) throw new Error(`${code} is not a KSP error code (M4 section 9)`);
  return row.retryable === "per-occurrence" ? null : row.retryable;
}

/** Builds an Err with the table's `retryable`; a per-occurrence code takes the caller's value. */
export function kspError(code: string, message: string, details?: Record<string, unknown>, retryable?: boolean): KspErr {
  const entry = ERROR_CODES[code];
  if (entry === undefined) {
    throw new Error(`${code} is not a KSP error code (M4 section 9)`);
  }
  const value = entry.retryable === "per-occurrence" ? (retryable ?? false) : entry.retryable;
  return details === undefined ? { code, message, retryable: value } : { code, message, retryable: value, details };
}

/** Details shapes common.schema.json defines, by code. */
export const ERROR_DETAILS_REF: Readonly<Record<string, string>> = Object.freeze({
  E_SCHEMA: "common.schema.json#/$defs/SchemaErrorDetails",
  E_PROTOCOL_MAJOR: "common.schema.json#/$defs/ProtocolMajorDetails",
  E_CAPABILITY_REQUIRED: "common.schema.json#/$defs/CapabilityDetails",
  E_TAILSCALE_UNAVAILABLE: "remote.schema.json#/$defs/TailscaleUnavailableDetails",
});
