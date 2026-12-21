// How the CLI reports KSP errors (M4 section 9) and which exit code each
// outcome gets. The code table and `retryable` rule come from @kairos/ksp, so
// the CLI never keeps its own copy of the error list.
import { joinDisplayParts } from "@kairos/domain";
import { ERROR_CODES, expectedRetryable, type KspErr } from "@kairos/ksp/ksp";
import { THIS_HOST } from "@kairos/domain/host";

/** Process exit codes. Scripts branch on these; never renumber one. */
export const EXIT = Object.freeze({
  /** The command succeeded, or a query answered. */
  ok: 0,
  /** The command ran and its receipted outcome is a failure, such as E_SPAWN_FAILED. */
  failed: 1,
  /** Bad arguments; nothing was sent. */
  usage: 2,
  /** kairosd refused the request before any effect (no receipt); fix the cause, then run it again. */
  refused: 3,
  /** The outcome is still unknown after every retry; `kairos retry <command_id>` asks again safely. */
  pending: 4,
  /** kairosd could not be reached or refused the connection. */
  unavailable: 5,
});

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * Outcome errors a Mutation receipts (M4 section 6.3): the command ran and
 * failed, so a retry replays the same error. Every other error without
 * `details.receipt` is a refusal that wrote nothing (section 7.3 rule 7).
 */
export const OUTCOME_CODES: ReadonlySet<string> = new Set(["E_SPAWN_FAILED"]);

/**
 * KAI-193 L6: errors that mean another of the user's Macs runs the record and cannot be reached now.
 * Nothing was sent there; the command exits 1 (failed) with the reason, and is never retried in a loop.
 */
export const OWNER_CODES: ReadonlySet<string> = new Set(["E_OWNER_UNAVAILABLE"]);

/** Errors that mean the daemon itself is unreachable for this client, not that the command was refused. */
export const CONNECTION_CODES: ReadonlySet<string> = new Set(["E_AUTH", "E_LIMIT_CONNECTIONS", "E_HELLO_TIMEOUT"]);

/** A KSP error response, carried as an exception through the CLI. */
export class KspRequestError extends Error {
  readonly error: KspErr;
  constructor(type: string, error: KspErr) {
    super(`${type}: ${error.code}: ${error.message}`);
    this.error = error;
  }
}

/** A lost connection, refused connect, or request timeout: the outcome is unknown, so the command may be retried. */
export class TransportError extends Error {
  readonly cause: unknown;
  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

/** True when the M4 table, or a documented exception, says this error may succeed later unchanged. */
export function isRetryable(error: KspErr): boolean {
  // The daemon sets `retryable` per occurrence (M4 section 9). Trust it, except
  // that a code the table marks never-retryable is never retried.
  if (ERROR_CODES[error.code] === undefined) return error.retryable === true;
  const expected = expectedRetryable(error.code, error.details);
  return expected === null ? error.retryable === true : expected && error.retryable === true;
}

/**
 * KAI-193 L6: kairosd's E_OWNER_UNAVAILABLE (peer-agents/forward.ts) as a sentence a person acts on. `reason`
 * offline: the owner is not connected (nothing was sent), or the link dropped while it answered (it
 * may have run there). relay_unavailable: kairosd's message already says where to open the terminal.
 */
export function ownerUnavailableText(error: KspErr): string {
  const details = error.details ?? {};
  const label = typeof details["label"] === "string" ? details["label"] : `the ${THIS_HOST} that runs it`;
  if (details["reason"] === "relay_unavailable") return error.message;
  if (error.message.startsWith("Lost the connection")) return `${error.message}; it may have run there, so check with kairos agent get or kairos session list before you try again`;
  return `${error.message}; that ${THIS_HOST} runs it. Try again once ${label} is online (kairos peer list shows it)`;
}

/** The verb for an owner error: the link dropped while the owner answered, so it may have run; otherwise nothing was sent. */
export const ownerVerb = (error: KspErr): string => (error.message.startsWith("Lost the connection") ? "outcome unknown" : "not sent");

/**
 * KAI-193 L6: the failure line a command prints. Another Mac runs the record and is not reachable:
 * that reads as words with the code last; any other error is `describeError`'s line.
 */
export function explainError(error: KspErr): string {
  return OWNER_CODES.has(error.code) ? `${ownerUnavailableText(error)} (${error.code})` : describeError(error);
}

/** One line for a person: code, retryability, message, and the details a person acts on. */
export function describeError(error: KspErr): string {
  const known = ERROR_CODES[error.code] !== undefined;
  const parts = [`${error.code}${known ? "" : " (unknown code)"}`, error.retryable ? "retryable" : "not retryable", error.message];
  const details = error.details ?? {};
  if (typeof details["host_error"] === "string") parts.push(`host error ${details["host_error"]}`);
  const cause = details["cause"] as { code?: unknown } | undefined;
  if (typeof cause?.code === "string") parts.push(`cause ${cause.code}`);
  if (typeof details["phase"] === "string") parts.push(`operation ${String(details["operation_id"] ?? "?")} in phase ${details["phase"]}`);
  if (typeof details["guidance"] === "string") parts.push(details["guidance"]);
  if (typeof details["remediation"] === "string") parts.push(details["remediation"]);
  if (typeof details["capability"] === "string") parts.push(`needs capability ${details["capability"]}`);
  if (typeof details["pointer"] === "string") parts.push(`at ${details["pointer"] || "/"} (${String(details["keyword"] ?? "?")})`);
  return joinDisplayParts(parts);
}
