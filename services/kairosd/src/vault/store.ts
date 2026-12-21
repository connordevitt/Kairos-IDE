// KAI-298 vault files: one per project at <support>/vault/<project_id>.vault.json (folder 0700,
// file 0600). Outside kairos.db, backups (which copy kairos.db only), projects/<id>/, sync, the files
// API, and the library. Values are ciphertext only; names, kinds, descriptions, counters, pending
// requests, and the audit log are plain metadata. kairosd is the only writer (M1's singleton lock);
// a per-project async mutex serializes each read-modify-write, and every write is temp-then-rename.
// Opens use O_NOFOLLOW and the folder is lstat-checked, so a planted symlink is refused.
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { VaultAuditEntry, VaultEntryKind, VaultProtectionMode, VaultSecretRequest } from "@kairos/domain/vault";
import { ensurePrivateDir, type KdfParams, type Sealed } from "./crypto.js";

export const VAULT_FILE_VERSION = 1;
const MAX_VAULT_FILE_BYTES = 64 * 1024 * 1024;
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type StoredEntry = {
  kind: VaultEntryKind;
  description: string;
  value: Sealed;
  value_length: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  use_count: number;
};

export type VaultFile = {
  version: typeof VAULT_FILE_VERSION;
  project_id: string;
  protection: VaultProtectionMode;
  auto_lock_minutes: number;
  /** passphrase and system_password: the scrypt parameters and the DEK sealed under the derived key. */
  kdf: KdfParams | null;
  wrapped_dek: Sealed | null;
  /** system_password: the macOS account whose login password wraps the DEK. */
  system_user: string | null;
  entries: Record<string, StoredEntry>;
  pending_requests: VaultSecretRequest[];
  audit: VaultAuditEntry[];
  created_at: string;
  updated_at: string;
};

export function vaultDir(support: string): string {
  return join(support, "vault");
}

export function vaultPath(support: string, projectId: string): string {
  if (!PROJECT_ID.test(projectId)) throw new Error("vault project_id must be a UUID");
  return join(vaultDir(support), `${projectId.toLowerCase()}.vault.json`);
}

export function emptyVault(projectId: string, now: string, autoLockMinutes: number): VaultFile {
  return {
    version: VAULT_FILE_VERSION,
    project_id: projectId,
    protection: "standard",
    auto_lock_minutes: autoLockMinutes,
    kdf: null,
    wrapped_dek: null,
    system_user: null,
    entries: {},
    pending_requests: [],
    audit: [],
    created_at: now,
    updated_at: now,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validate(parsed: unknown, projectId: string): VaultFile {
  if (!isObject(parsed) || parsed["version"] !== VAULT_FILE_VERSION) throw new Error("vault file has an unknown version");
  if (parsed["project_id"] !== projectId) throw new Error("vault file belongs to another project");
  if (!isObject(parsed["entries"]) || !Array.isArray(parsed["pending_requests"]) || !Array.isArray(parsed["audit"])) throw new Error("vault file is malformed");
  const protection = parsed["protection"];
  if (protection !== "standard" && protection !== "passphrase" && protection !== "system_password") throw new Error("vault file has an unknown protection mode");
  if (protection !== "standard" && (!isObject(parsed["kdf"]) || !isObject(parsed["wrapped_dek"]))) throw new Error("vault file is missing its wrapped key");
  return parsed as unknown as VaultFile;
}

/** The project's vault, or null when it has none yet. */
export async function readVault(support: string, projectId: string): Promise<VaultFile | null> {
  const path = vaultPath(support, projectId);
  const dir = vaultDir(support);
  try {
    const dirStat = await lstat(dir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error("the vault folder is not a directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let handle;
  try {
    handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error("the vault file is a symlink");
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("the vault file is not a regular file");
    if (stat.size > MAX_VAULT_FILE_BYTES) throw new Error("the vault file is too large");
    return validate(JSON.parse(await handle.readFile("utf8")), projectId);
  } finally {
    await handle.close();
  }
}

/** Writes the whole vault: a 0600 temp file (O_EXCL, O_NOFOLLOW), fsync, then rename over the old one. */
export async function writeVault(support: string, vault: VaultFile): Promise<void> {
  const path = vaultPath(support, vault.project_id);
  await ensurePrivateDir(vaultDir(support));
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(vault, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  try {
    const existing = await lstat(path);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      await rm(temp, { force: true });
      throw new Error("the vault file is not a regular file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await rename(temp, path);
}

export async function deleteVaultFile(support: string, projectId: string): Promise<void> {
  await rm(vaultPath(support, projectId), { force: true });
}

/** One read-modify-write at a time per project. */
export class ProjectLocks {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => (release = resolve));
    this.tails.set(projectId, next);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(projectId) === next) this.tails.delete(projectId);
    }
  }
}
