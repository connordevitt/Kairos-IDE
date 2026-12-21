// KAI-298: the project vault's KSP calls (vault.schema.json), typed for the renderer. Reads are plain
// calls; every mutation carries a fresh UUIDv7 command_id. vault.reveal is the only call that returns a
// value, and only for the user's explicit View click: the caller keeps it in memory for the reveal's
// countdown and never writes it anywhere. An older kairosd without the vault group (E_UNKNOWN_TYPE) or
// an app whose relay refuses it (E_IPC_DENIED) reads as `unsupported`, with a plain message.
import type { VaultAuditEntry, VaultEntryKind, VaultEntryMeta, VaultProtectionMode, VaultSecretRequest, VaultStatus } from "@kairos/domain/vault";
import type { KairosBridge } from "../bridge.js";
import { asCommandError } from "../commands.js";
import { uuidv7 } from "../uuid.js";

export type { VaultAuditEntry, VaultEntryKind, VaultEntryMeta, VaultProtectionMode, VaultSecretRequest, VaultStatus };

export const VAULT_UNSUPPORTED_MESSAGE = "Update Kairos background service to use Project Vault.";
const UNSUPPORTED_CODES: ReadonlySet<string> = new Set(["E_UNKNOWN_TYPE", "E_IPC_DENIED"]);

/** A failed vault call: its KSP code, and whether the running service lacks the vault altogether. */
export class VaultError extends Error {
  readonly code: string;
  readonly unsupported: boolean;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.unsupported = UNSUPPORTED_CODES.has(code) || /E_UNKNOWN_TYPE|E_IPC_DENIED|not on the desktop allowlist/.test(message);
  }
}

/** Whether a vault call failed because the running Kairos service or app has no vault yet. */
export function isVaultUnsupported(error: unknown): boolean {
  return error instanceof VaultError ? error.unsupported : toVaultError(error).unsupported;
}

/** The message a vault failure shows: the update hint when the vault is missing, else the daemon's own text. */
export function vaultErrorMessage(error: unknown): string {
  const e = error instanceof VaultError ? error : toVaultError(error);
  return e.unsupported ? VAULT_UNSUPPORTED_MESSAGE : e.message;
}

function toVaultError(error: unknown): VaultError {
  if (error instanceof VaultError) return error;
  const e = asCommandError(error);
  return new VaultError(e.code, e.message);
}

async function call<T>(bridge: KairosBridge, type: string, body: Record<string, unknown>): Promise<T> {
  try {
    return (await bridge.ksp.call(type, body)) as T;
  } catch (error) {
    throw toVaultError(error);
  }
}

const mutation = (body: Record<string, unknown>): Record<string, unknown> => ({ command_id: uuidv7(), ...body });

export async function vaultStatus(bridge: KairosBridge, projectId: string): Promise<VaultStatus> {
  return (await call<{ status: VaultStatus }>(bridge, "vault.status", { project_id: projectId })).status;
}

export function vaultList(bridge: KairosBridge, projectId: string, kind?: VaultEntryKind): Promise<{ status: VaultStatus; entries: VaultEntryMeta[] }> {
  return call(bridge, "vault.list", { project_id: projectId, ...(kind !== undefined ? { kind } : {}) });
}

export type VaultSetInput = { key: string; value?: string; kind?: VaultEntryKind; description?: string };

/** Adds or edits an entry. Leaving `value` out keeps the stored value (an edit of the kind or description only). */
export function vaultSet(bridge: KairosBridge, projectId: string, input: VaultSetInput): Promise<{ status: VaultStatus; entry: VaultEntryMeta }> {
  return call(bridge, "vault.set", mutation({ project_id: projectId, ...input }));
}

export function vaultDelete(bridge: KairosBridge, projectId: string, key: string): Promise<{ status: VaultStatus; deleted: boolean }> {
  return call(bridge, "vault.delete", mutation({ project_id: projectId, key }));
}

/** The user's View click: the one call that returns a plaintext value. */
export function vaultReveal(bridge: KairosBridge, projectId: string, key: string): Promise<{ key: string; kind: VaultEntryKind; value: string; reveal_seconds: number }> {
  return call(bridge, "vault.reveal", { project_id: projectId, key });
}

export type VaultImportItem = { key: string; value: string; kind?: VaultEntryKind; description?: string };

export function vaultImportEnv(bridge: KairosBridge, projectId: string, entries: readonly VaultImportItem[], overwrite: boolean): Promise<{ status: VaultStatus; imported: number; skipped: number; entries: VaultEntryMeta[] }> {
  return call(bridge, "vault.import_env", mutation({ project_id: projectId, entries: [...entries], overwrite }));
}

export type VaultConfigureInput = { protection: VaultProtectionMode; password?: string; current_password?: string; auto_lock_minutes?: number };

export async function vaultConfigure(bridge: KairosBridge, projectId: string, input: VaultConfigureInput): Promise<VaultStatus> {
  const body: Record<string, unknown> = { project_id: projectId, protection: input.protection };
  if (input.password !== undefined && input.password !== "") body["password"] = input.password;
  if (input.current_password !== undefined && input.current_password !== "") body["current_password"] = input.current_password;
  if (input.auto_lock_minutes !== undefined) body["auto_lock_minutes"] = input.auto_lock_minutes;
  return (await call<{ status: VaultStatus }>(bridge, "vault.configure", mutation(body))).status;
}

export async function vaultUnlock(bridge: KairosBridge, projectId: string, password: string): Promise<VaultStatus> {
  return (await call<{ status: VaultStatus }>(bridge, "vault.unlock", mutation({ project_id: projectId, password }))).status;
}

export async function vaultLock(bridge: KairosBridge, projectId: string): Promise<VaultStatus> {
  return (await call<{ status: VaultStatus }>(bridge, "vault.lock", mutation({ project_id: projectId }))).status;
}

export type VaultExecInput = { keys?: string[]; all?: boolean; argv?: string[]; shell_command?: string; cwd?: string; timeout_ms?: number };
export type VaultExecResult = { exit_code: number | null; signal: string | null; timed_out: boolean; stdout: string; stderr: string; truncated: boolean; keys_used: string[]; redactions: number };

/** Runs a command inside kairosd with the keys injected and its output scrubbed (the agents' path; the UI shows the snippet). */
export function vaultExec(bridge: KairosBridge, projectId: string, input: VaultExecInput): Promise<VaultExecResult> {
  return call(bridge, "vault.exec", { project_id: projectId, ...input });
}

export function vaultRequest(bridge: KairosBridge, projectId: string, key: string, reason: string, kind?: VaultEntryKind): Promise<{ request: VaultSecretRequest; notified: boolean }> {
  return call(bridge, "vault.request", mutation({ project_id: projectId, key, reason, ...(kind !== undefined ? { kind } : {}) }));
}

export async function vaultDismissRequest(bridge: KairosBridge, projectId: string, requestId: string): Promise<VaultStatus> {
  return (await call<{ status: VaultStatus }>(bridge, "vault.dismiss_request", mutation({ project_id: projectId, request_id: requestId }))).status;
}

export async function vaultAudit(bridge: KairosBridge, projectId: string, limit = 100): Promise<VaultAuditEntry[]> {
  return (await call<{ entries: VaultAuditEntry[] }>(bridge, "vault.audit", { project_id: projectId, limit })).entries;
}
