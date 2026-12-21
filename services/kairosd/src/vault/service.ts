// KAI-298 vault service: the thirteen `vault.*` KSP rows over the per-project vault files
// (store.ts), their keys (crypto.ts), and agent-blind command execution (exec.ts, scrub.ts).
//
// Access (enforced here as well as by the registry rows):
// - desktop only: reveal, set, delete, import_env, configure, dismiss_request.
// - desktop and cli: unlock, lock, audit.
// - desktop, cli, and an agent's report token (role hook): status, list, exec, request. A hook
//   connection is confined to the project of its own task; naming another project is refused.
//
// Plaintext values exist only in memory, only while a command needs them; receipts hash no value
// or password (they are replaced by presence flags), and nothing here traces a value.
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { kspError, type Role } from "@kairos/ksp/ksp";
import {
  classifyVaultKey,
  extractVaultPlaceholders,
  isValidVaultKey,
  isVaultEntryKind,
  isVaultProtectionMode,
  VAULT_LIMITS,
  VAULT_PLACEHOLDER_RE,
  type VaultAuditAction,
  type VaultAuditEntry,
  type VaultEntryKind,
  type VaultEntryMeta,
  type VaultProtectionMode,
  type VaultSecretRequest,
  type VaultStatus,
} from "@kairos/domain/vault";
import { failWith, KspFailure, type RequestContext, type RuntimeBinding } from "../ksp/handlers.js";
import {
  decryptValue,
  encryptValue,
  macSystemPasswordVerifier,
  newDek,
  newKdf,
  unwrapDek,
  wrapDek,
  zero,
  type KeyStore,
  type SystemPasswordVerifier,
} from "./crypto.js";
import { checkExecCommand, commandSummary, runCaptured, safeBaseEnv } from "./exec.js";
import { longestVariant, scrubSecretOutput, trimPartialTail, type ScrubEntry } from "./scrub.js";
import { emptyVault, ProjectLocks, readVault, writeVault, type StoredEntry, type VaultFile } from "./store.js";

export interface VaultStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

/** development/tools/receipts.ts `createReceipted`. */
export type VaultReceipted = (type: string, raw: Record<string, unknown>, fields: readonly string[], role: Role, effect: () => Promise<object>) => Promise<object>;

/** Raises a notice on a task for a pending vault request; answers whether one was raised. */
export type VaultNotify = (input: { task_id: string; title: string; body: string; agent: { agent_id: string; session_id: string } | null }) => Promise<boolean>;

export type VaultServiceOptions = {
  support: string;
  storage: VaultStorage;
  keyStore: KeyStore;
  /** Mutation receipts; without one, an in-memory command_id cache (tests). */
  receipted?: VaultReceipted;
  /** The login password check; default the OpenDirectory check on macOS and none elsewhere. null turns it off. */
  verifySystemPassword?: SystemPasswordVerifier | null;
  /** The macOS account a system_password vault is bound to (default the daemon's user). */
  systemUser?: () => string;
  notify?: VaultNotify;
  trace?: (event: string, fields: object) => void;
  now?: () => number;
  /** This Mac's install ID, for the project's primary repository (null: any machine). */
  machineId?: string | null;
  /** The environment the safe base environment is taken from (default process.env). */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  /** Output kept per stream before scrubbing (default 96 KiB, so a response fits one KSP frame). */
  maxOutputChars?: number;
  /** Failed unlocks allowed before a growing wait (default 5). */
  unlockAttempts?: number;
};

type Caller = Pick<RequestContext, "role" | "binding"> & Partial<Pick<RequestContext, "readonly">>;
type Body = Record<string, unknown>;

export interface VaultService {
  status(request: Caller, body: Body): Promise<object>;
  list(request: Caller, body: Body): Promise<object>;
  set(request: Caller, body: Body): Promise<object>;
  delete(request: Caller, body: Body): Promise<object>;
  reveal(request: Caller, body: Body): Promise<object>;
  importEnv(request: Caller, body: Body): Promise<object>;
  configure(request: Caller, body: Body): Promise<object>;
  unlock(request: Caller, body: Body): Promise<object>;
  lock(request: Caller, body: Body): Promise<object>;
  exec(request: Caller, body: Body): Promise<object>;
  request(request: Caller, body: Body): Promise<object>;
  dismissRequest(request: Caller, body: Body): Promise<object>;
  audit(request: Caller, body: Body): Promise<object>;
  /** Locks every vault and zeroes every cached key; used at shutdown. */
  close(): void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REVEAL_SECONDS = VAULT_LIMITS.defaultRevealSeconds;
const DEFAULT_OUTPUT_CHARS = 96 * 1024;
/** Encoded stdout plus stderr stay under this, below the 256 KiB KSP control-frame limit. */
const MAX_ENCODED_OUTPUT = 200_000;

const invalid = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_INVALID_ARGUMENT", message, details));
const notFound = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_NOT_FOUND", message, details));
const forbidden = (message: string, details?: Record<string, unknown>): never => failWith(kspError("E_ROLE_FORBIDDEN", message, details));
const refused = (reason: string, message: string, details?: Record<string, unknown>): never => failWith(kspError("E_REFUSED", message, { reason, ...details }));

type Access = "desktop" | "user" | "agent";

type Scope = {
  projectId: string;
  role: Role;
  binding: RuntimeBinding | null;
  agentId: string | null;
  taskId: string | null;
  taskKey: string | null;
};

type CachedKey = { dek: Buffer; until: number | null; timer: NodeJS.Timeout | null };

type TaskRow = { kind: "task"; task: { id: string; key: string; project_id: string } | null };
type ProjectRow = { kind: "project"; project: { id: string } | null };
type WorkspaceRow = { kind: "workspace"; agent: boolean; workspace: { immutable_path: string } | null };
type RepositoryRow = { kind: "repository"; project: { id: string } | null; repository: { primary_path: string } | null };

export function createVaultService(options: VaultServiceOptions): VaultService {
  const now = options.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const trace = options.trace ?? (() => {});
  const platform = options.platform ?? process.platform;
  const verifier: SystemPasswordVerifier | null =
    options.verifySystemPassword === null ? null : options.verifySystemPassword ?? (platform === "darwin" ? macSystemPasswordVerifier() : null);
  const systemUser = options.systemUser ?? (() => userInfo().username);
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_OUTPUT_CHARS;
  const unlockAttempts = options.unlockAttempts ?? 5;
  const locks = new ProjectLocks();
  const keys = new Map<string, CachedKey>();
  const failures = new Map<string, { count: number; until: number }>();
  const receipted = options.receipted ?? memoryReceipted();
  let closed = false;

  // ------------------------------------------------------------------------------------------
  // Scope: which project a caller may reach.

  async function scope(request: Caller, body: Body, access: Access): Promise<Scope> {
    const role = request.role;
    if (access === "desktop" && role !== "desktop") return forbidden("only the Kairos app may do this; agents and the CLI never see or change vault values", { role });
    if (access === "user" && role !== "desktop" && role !== "cli") return forbidden("only the user (the Kairos app or CLI) may do this", { role });
    if (role !== "desktop" && role !== "cli" && role !== "hook") return forbidden("the vault serves only the Kairos app, the CLI, and an agent's report token", { role });
    const given = body["project_id"];
    if (given !== undefined && (typeof given !== "string" || !UUID.test(given))) return invalid("project_id must be a lowercase UUID");
    if (role === "hook") {
      const binding = request.binding;
      if (binding === null || binding.kind !== "report") return forbidden("a hook connection needs an agent's report token");
      const row = await options.storage.query<TaskRow | null>("files.root", { kind: "task", task_id: binding.task_id });
      const task = row?.task ?? null;
      if (task === null) return notFound("the agent's task no longer exists", { task_id: binding.task_id });
      if (given !== undefined && given !== task.project_id) return forbidden("an agent reaches only its own project's vault", { project_id: given });
      return { projectId: task.project_id, role, binding, agentId: binding.agent_id, taskId: task.id, taskKey: task.key };
    }
    if (given === undefined) return invalid("project_id is required");
    const row = await options.storage.query<ProjectRow | null>("files.root", { kind: "project", project_id: given });
    if (row?.project == null) return notFound("no project with that project_id", { project_id: given });
    return { projectId: given as string, role, binding: null, agentId: null, taskId: null, taskKey: null };
  }

  // ------------------------------------------------------------------------------------------
  // Keys.

  function liveKey(projectId: string): CachedKey | null {
    const cached = keys.get(projectId);
    if (cached === undefined) return null;
    if (cached.until !== null && now() >= cached.until) {
      dropKey(projectId);
      return null;
    }
    return cached;
  }

  function dropKey(projectId: string): void {
    const cached = keys.get(projectId);
    if (cached === undefined) return;
    if (cached.timer !== null) clearTimeout(cached.timer);
    zero(cached.dek);
    keys.delete(projectId);
  }

  /** Keeps a copy of the DEK; the caller keeps ownership of `dek`. */
  function cacheKey(projectId: string, dek: Buffer, autoLockMinutes: number | null): void {
    dropKey(projectId);
    const until = autoLockMinutes === null || autoLockMinutes === 0 ? null : now() + autoLockMinutes * 60_000;
    const entry: CachedKey = { dek: Buffer.from(dek), until, timer: null };
    if (until !== null) {
      entry.timer = setTimeout(() => void autoLock(projectId), Math.max(0, until - now()));
      entry.timer.unref();
    }
    keys.set(projectId, entry);
  }

  async function autoLock(projectId: string): Promise<void> {
    if (keys.get(projectId) === undefined) return;
    dropKey(projectId);
    if (closed) return;
    try {
      await locks.run(projectId, async () => {
        const vault = await readVault(options.support, projectId);
        if (vault === null) return;
        appendAudit(vault, { action: "lock", actor_role: "auto_lock", agent_id: null, task_key: null, keys: [], denied_reason: null });
        await writeVault(options.support, vault);
      });
    } catch (error) {
      trace("vault.auto_lock_audit_failed", { message: String((error as Error)?.message ?? error).slice(0, 200) });
    }
    trace("vault.auto_locked", { project_id: projectId });
  }

  function isLocked(vault: VaultFile | null, projectId: string): boolean {
    if (vault === null || vault.protection === "standard") return false;
    return liveKey(projectId) === null;
  }

  /**
   * A copy of the project's DEK, which the caller zeroes. The standard mode reads (or first makes)
   * it in the key store; the protected modes need an unlock first.
   */
  async function dekCopy(vault: VaultFile, scopeOf: Scope | null): Promise<Buffer> {
    const cached = liveKey(vault.project_id);
    if (cached !== null) return Buffer.from(cached.dek);
    if (vault.protection !== "standard") {
      if (scopeOf !== null) return refused("vault_locked", "the vault is locked; unlock it in Kairos (Project Review › Vault) or with `kairos vault unlock`");
      return refused("vault_locked", "the vault is locked");
    }
    let dek = await options.keyStore.get(vault.project_id);
    if (dek === null) {
      if (Object.keys(vault.entries).length > 0) throw new Error("the vault's key is missing from the key store; its values cannot be read");
      dek = newDek();
      await options.keyStore.put(vault.project_id, dek);
    }
    cacheKey(vault.project_id, dek, null);
    return dek;
  }

  // ------------------------------------------------------------------------------------------
  // Views.

  function statusOf(vault: VaultFile | null, projectId: string): VaultStatus {
    const entries = vault === null ? [] : Object.values(vault.entries);
    const protection = vault?.protection ?? "standard";
    const locked = isLocked(vault, projectId);
    const cached = locked || protection === "standard" ? null : liveKey(projectId);
    return {
      project_id: projectId,
      protection,
      locked,
      unlocked_until: cached?.until == null ? null : new Date(cached.until).toISOString(),
      auto_lock_minutes: vault?.auto_lock_minutes ?? VAULT_LIMITS.defaultAutoLockMinutes,
      entry_count: entries.length,
      secret_count: entries.filter((e) => e.kind === "secret").length,
      env_count: entries.filter((e) => e.kind === "env").length,
      system_password_supported: verifier !== null,
      pending_requests: vault === null ? [] : [...vault.pending_requests],
    };
  }

  const metaOf = (key: string, entry: StoredEntry): VaultEntryMeta => ({
    key,
    kind: entry.kind,
    description: entry.description,
    has_value: true,
    value_length: entry.value_length,
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    last_used_at: entry.last_used_at,
    use_count: entry.use_count,
  });

  const metasOf = (vault: VaultFile | null, kind?: VaultEntryKind): VaultEntryMeta[] =>
    vault === null ? [] : Object.keys(vault.entries).sort().filter((key) => kind === undefined || vault.entries[key]!.kind === kind).map((key) => metaOf(key, vault.entries[key]!));

  function appendAudit(vault: VaultFile, entry: Omit<VaultAuditEntry, "id" | "at" | "command" | "exit_code" | "redactions"> & Partial<Pick<VaultAuditEntry, "command" | "exit_code" | "redactions">>): void {
    vault.audit.push({
      id: randomUUID(),
      at: iso(),
      action: entry.action,
      actor_role: entry.actor_role.slice(0, 32),
      agent_id: entry.agent_id,
      task_key: entry.task_key === null ? null : entry.task_key.slice(0, 64),
      keys: entry.keys.slice(0, VAULT_LIMITS.maxExecKeys),
      command: entry.command ?? null,
      exit_code: entry.exit_code ?? null,
      redactions: entry.redactions ?? 0,
      denied_reason: entry.denied_reason === null ? null : entry.denied_reason.slice(0, 500),
    });
    if (vault.audit.length > VAULT_LIMITS.maxAuditEntries) vault.audit.splice(0, vault.audit.length - VAULT_LIMITS.maxAuditEntries);
  }

  const actor = (s: Scope) => ({ actor_role: s.role, agent_id: s.agentId, task_key: s.taskKey });

  async function auditOnly(s: Scope, action: VaultAuditAction, fields: { keys?: string[]; command?: string | null; denied_reason?: string | null; exit_code?: number | null; redactions?: number }): Promise<void> {
    await locks.run(s.projectId, async () => {
      const vault = (await readVault(options.support, s.projectId)) ?? emptyVault(s.projectId, iso(), VAULT_LIMITS.defaultAutoLockMinutes);
      appendAudit(vault, { action, ...actor(s), keys: fields.keys ?? [], denied_reason: fields.denied_reason ?? null, command: fields.command ?? null, exit_code: fields.exit_code ?? null, redactions: fields.redactions ?? 0 });
      vault.updated_at = iso();
      await writeVault(options.support, vault);
    });
  }

  // ------------------------------------------------------------------------------------------
  // Field checks.

  function keyOf(body: Body, field = "key"): string {
    const key = body[field];
    if (!isValidVaultKey(key)) return invalid(`${field} must be 1 to 128 letters, digits, or underscores, not starting with a digit`);
    return key;
  }

  function kindOf(value: unknown): VaultEntryKind | undefined {
    if (value === undefined) return undefined;
    if (!isVaultEntryKind(value)) return invalid('kind must be "secret" or "env"');
    return value;
  }

  function descriptionOf(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length > VAULT_LIMITS.maxDescriptionChars) return invalid(`description must be at most ${VAULT_LIMITS.maxDescriptionChars} characters`);
    return value;
  }

  function valueOf(value: unknown, key: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") return invalid("value must be a string", { key });
    if (Buffer.byteLength(value, "utf8") > VAULT_LIMITS.maxValueBytes) return refused("limit_exceeded", `a vault value is at most ${VAULT_LIMITS.maxValueBytes} bytes`, { key });
    return value;
  }

  function passwordOf(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.length < 1 || value.length > VAULT_LIMITS.maxPassphraseLength) return invalid(`${field} must be 1 to ${VAULT_LIMITS.maxPassphraseLength} characters`);
    return value;
  }

  const loadOrEmpty = async (projectId: string): Promise<VaultFile> =>
    (await readVault(options.support, projectId)) ?? emptyVault(projectId, iso(), VAULT_LIMITS.defaultAutoLockMinutes);

  function dropRequestsFor(vault: VaultFile, keysDone: readonly string[]): void {
    const done = new Set(keysDone);
    vault.pending_requests = vault.pending_requests.filter((r) => !done.has(r.key));
  }

  // ------------------------------------------------------------------------------------------
  // Unlock throttling.

  function checkThrottle(projectId: string): void {
    const f = failures.get(projectId);
    if (f !== undefined && f.count >= unlockAttempts && now() < f.until) {
      refused("limit_exceeded", "too many failed unlock attempts; wait and try again", { retry_after_ms: f.until - now() });
    }
  }

  function noteFailure(projectId: string): void {
    const f = failures.get(projectId) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= unlockAttempts) f.until = now() + Math.min(15 * 60_000, 30_000 * 2 ** (f.count - unlockAttempts));
    failures.set(projectId, f);
  }

  /** Opens a protected vault's DEK with its password; refuses with the matching reason. The caller zeroes the result. */
  async function openWithPassword(vault: VaultFile, password: string): Promise<{ dek: Buffer } | { reason: "wrong_password" | "system_auth_failed" | "system_password_unsupported" }> {
    if (vault.protection === "system_password") {
      if (verifier === null) return { reason: "system_password_unsupported" };
      const user = vault.system_user ?? systemUser();
      let ok = false;
      try {
        ok = await verifier(user, password);
      } catch {
        ok = false;
      }
      if (!ok) return { reason: "system_auth_failed" };
    }
    const dek = await unwrapDek(vault.wrapped_dek!, password, vault.kdf!, vault.project_id, vault.protection);
    return dek === null ? { reason: "wrong_password" } : { dek };
  }

  const REFUSAL_TEXT: Record<string, string> = {
    wrong_password: "the password does not open this vault",
    system_auth_failed: "macOS did not accept that login password",
    system_password_unsupported: "Mac login password protection needs macOS",
  };

  // ------------------------------------------------------------------------------------------
  // Exec helpers.

  async function realDir(path: string): Promise<string> {
    let real: string;
    try {
      real = await realpath(path);
    } catch {
      return notFound("cwd does not exist", { cwd: path });
    }
    if (!(await stat(real)).isDirectory()) return invalid("cwd is not a directory", { cwd: path });
    return real;
  }

  const inside = (root: string, path: string): boolean => {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  };

  async function execCwd(s: Scope, given: unknown): Promise<string> {
    if (given !== undefined && (typeof given !== "string" || !isAbsolute(given))) return invalid("cwd must be an absolute path");
    const roots: string[] = [];
    const repo = await options.storage.query<RepositoryRow | null>("files.root", { kind: "repository", project_id: s.projectId, machine_id: options.machineId ?? null });
    if (s.role === "hook" && s.agentId !== null) {
      const ws = await options.storage.query<WorkspaceRow | null>("files.root", { kind: "workspace", agent_id: s.agentId });
      if (ws?.workspace?.immutable_path) roots.push(ws.workspace.immutable_path);
    }
    if (repo?.repository?.primary_path) roots.push(repo.repository.primary_path);
    const realRoots: string[] = [];
    for (const root of roots) {
      try {
        realRoots.push(await realpath(root));
      } catch {
        // a removed worktree or repository is no root
      }
    }
    if (given === undefined) {
      if (realRoots.length > 0) return realRoots[0]!;
      if (s.role === "hook") return failWith(kspError("E_PATH_TRAVERSAL", "the agent has no workspace or project repository to run in"));
      return realDir(options.env?.["HOME"] ?? homedir());
    }
    const real = await realDir(given as string);
    if (s.role === "hook" && !realRoots.some((root) => inside(root, real))) {
      return failWith(kspError("E_PATH_TRAVERSAL", "an agent's vault command runs only inside its own workspace or the project's repository", { cwd: given }));
    }
    return real;
  }

  /** Cuts both streams until their JSON encoding fits one KSP frame. */
  function fitOutput(stdout: string, stderr: string): { stdout: string; stderr: string; cut: boolean } {
    let cut = false;
    const size = () => Buffer.byteLength(JSON.stringify(stdout)) + Buffer.byteLength(JSON.stringify(stderr));
    while (size() > MAX_ENCODED_OUTPUT) {
      cut = true;
      if (stdout.length >= stderr.length) stdout = stdout.slice(0, Math.floor(stdout.length / 2));
      else stderr = stderr.slice(0, Math.floor(stderr.length / 2));
    }
    return { stdout, stderr, cut };
  }

  // ------------------------------------------------------------------------------------------
  // Handlers.

  return {
    async status(request, body) {
      const s = await scope(request, body, "agent");
      return { status: statusOf(await readVault(options.support, s.projectId), s.projectId) };
    },

    async list(request, body) {
      const s = await scope(request, body, "agent");
      const kind = kindOf(body["kind"]);
      const vault = await readVault(options.support, s.projectId);
      return { status: statusOf(vault, s.projectId), entries: metasOf(vault, kind) };
    },

    async set(request, body) {
      const s = await scope(request, body, "desktop");
      const key = keyOf(body);
      const kind = kindOf(body["kind"]);
      const description = descriptionOf(body["description"]);
      const value = valueOf(body["value"], key);
      const hashed = { ...body, project_id: s.projectId, value: undefined, has_value: value !== undefined };
      return receipted("vault.set", hashed, ["project_id", "key", "kind", "description", "has_value"], s.role, () =>
        locks.run(s.projectId, async () => {
          const vault = await loadOrEmpty(s.projectId);
          const existing = vault.entries[key];
          if (existing === undefined && value === undefined) return invalid("value is required for a new key", { key });
          if (existing === undefined && Object.keys(vault.entries).length >= VAULT_LIMITS.maxEntries) return refused("limit_exceeded", `a vault holds at most ${VAULT_LIMITS.maxEntries} entries`);
          const at = iso();
          const nextKind = kind ?? existing?.kind ?? "secret";
          let entry: StoredEntry;
          if (value !== undefined || (existing !== undefined && nextKind !== existing.kind)) {
            const dek = await dekCopy(vault, s);
            try {
              const plain = value ?? decryptValue(dek, s.projectId, key, existing!.kind, existing!.value);
              entry = {
                kind: nextKind,
                description: description ?? existing?.description ?? "",
                value: encryptValue(dek, s.projectId, key, nextKind, plain),
                value_length: Buffer.byteLength(plain, "utf8"),
                created_at: existing?.created_at ?? at,
                updated_at: at,
                last_used_at: existing?.last_used_at ?? null,
                use_count: existing?.use_count ?? 0,
              };
            } finally {
              zero(dek);
            }
          } else {
            entry = { ...existing!, description: description ?? existing!.description, updated_at: at };
          }
          vault.entries[key] = entry;
          dropRequestsFor(vault, [key]);
          appendAudit(vault, { action: "set", ...actor(s), keys: [key], denied_reason: null });
          vault.updated_at = at;
          await writeVault(options.support, vault);
          return { status: statusOf(vault, s.projectId), entry: metaOf(key, entry) };
        }),
      );
    },

    async delete(request, body) {
      const s = await scope(request, body, "desktop");
      const key = keyOf(body);
      return receipted("vault.delete", { ...body, project_id: s.projectId }, ["project_id", "key"], s.role, () =>
        locks.run(s.projectId, async () => {
          const vault = await readVault(options.support, s.projectId);
          if (vault === null || vault.entries[key] === undefined) return { status: statusOf(vault, s.projectId), deleted: false };
          delete vault.entries[key];
          appendAudit(vault, { action: "delete", ...actor(s), keys: [key], denied_reason: null });
          vault.updated_at = iso();
          await writeVault(options.support, vault);
          return { status: statusOf(vault, s.projectId), deleted: true };
        }),
      );
    },

    async reveal(request, body) {
      const s = await scope(request, body, "desktop");
      const key = keyOf(body);
      return locks.run(s.projectId, async () => {
        const vault = await readVault(options.support, s.projectId);
        const entry = vault?.entries[key];
        if (vault === null || entry === undefined) return notFound("no vault entry with that key", { key });
        const dek = await dekCopy(vault, s);
        let value: string;
        try {
          value = decryptValue(dek, s.projectId, key, entry.kind, entry.value);
        } finally {
          zero(dek);
        }
        appendAudit(vault, { action: "reveal", ...actor(s), keys: [key], denied_reason: null });
        await writeVault(options.support, vault);
        return { key, kind: entry.kind, value, reveal_seconds: REVEAL_SECONDS };
      });
    },

    async importEnv(request, body) {
      const s = await scope(request, body, "desktop");
      const raw = body["entries"];
      if (!Array.isArray(raw) || raw.length === 0 || raw.length > 200) return invalid("entries must hold 1 to 200 items");
      const overwrite = body["overwrite"] === true;
      const items = raw.map((item: unknown, index) => {
        if (typeof item !== "object" || item === null) return invalid("each entry must be an object", { index });
        const it = item as Body;
        const key = keyOf(it);
        const value = valueOf(it["value"], key);
        if (value === undefined) return invalid("each entry needs a value", { key });
        return { key, value, kind: kindOf(it["kind"]) ?? classifyVaultKey(key), description: descriptionOf(it["description"]) };
      });
      const hashed = { command_id: body["command_id"], project_id: s.projectId, overwrite, items: items.map((i) => `${i.key}:${i.kind}`) };
      return receipted("vault.import_env", hashed, ["project_id", "overwrite", "items"], s.role, () =>
        locks.run(s.projectId, async () => {
          const vault = await loadOrEmpty(s.projectId);
          const dek = await dekCopy(vault, s);
          let imported = 0;
          let skipped = 0;
          const done: string[] = [];
          const at = iso();
          try {
            for (const item of items) {
              const existing = vault.entries[item.key];
              if (existing !== undefined && !overwrite) {
                skipped += 1;
                continue;
              }
              if (existing === undefined && Object.keys(vault.entries).length >= VAULT_LIMITS.maxEntries) {
                skipped += 1;
                continue;
              }
              vault.entries[item.key] = {
                kind: item.kind,
                description: item.description ?? existing?.description ?? "",
                value: encryptValue(dek, s.projectId, item.key, item.kind, item.value),
                value_length: Buffer.byteLength(item.value, "utf8"),
                created_at: existing?.created_at ?? at,
                updated_at: at,
                last_used_at: existing?.last_used_at ?? null,
                use_count: existing?.use_count ?? 0,
              };
              imported += 1;
              done.push(item.key);
            }
          } finally {
            zero(dek);
          }
          dropRequestsFor(vault, done);
          appendAudit(vault, { action: "import", ...actor(s), keys: done, denied_reason: null });
          vault.updated_at = at;
          await writeVault(options.support, vault);
          return { status: statusOf(vault, s.projectId), imported, skipped, entries: metasOf(vault) };
        }),
      );
    },

    async configure(request, body) {
      const s = await scope(request, body, "desktop");
      const protection = body["protection"];
      if (!isVaultProtectionMode(protection)) return invalid('protection must be "standard", "passphrase", or "system_password"');
      const password = passwordOf(body["password"], "password");
      const current = passwordOf(body["current_password"], "current_password");
      const autoLock = body["auto_lock_minutes"];
      if (autoLock !== undefined && (!Number.isInteger(autoLock) || (autoLock as number) < 0 || (autoLock as number) > VAULT_LIMITS.maxAutoLockMinutes)) {
        return invalid(`auto_lock_minutes must be 0 to ${VAULT_LIMITS.maxAutoLockMinutes}`);
      }
      if (protection === "passphrase" && password !== undefined && password.length < VAULT_LIMITS.minPassphraseLength) {
        return invalid(`a vault password needs at least ${VAULT_LIMITS.minPassphraseLength} characters`);
      }
      if (protection === "system_password" && verifier === null) {
        return refused("system_password_unsupported", "Mac login password protection needs macOS");
      }
      const hashed = { command_id: body["command_id"], project_id: s.projectId, protection, auto_lock_minutes: autoLock, has_password: password !== undefined, has_current_password: current !== undefined };
      return receipted("vault.configure", hashed, ["project_id", "protection", "auto_lock_minutes", "has_password", "has_current_password"], s.role, () =>
        locks.run(s.projectId, async () => {
          const existing = await readVault(options.support, s.projectId);
          const vault = existing ?? emptyVault(s.projectId, iso(), VAULT_LIMITS.defaultAutoLockMinutes);
          const from = vault.protection;
          const rekey = protection !== from || password !== undefined;
          const minutes = (autoLock as number | undefined) ?? vault.auto_lock_minutes;
          if (protection !== "standard" && rekey && password === undefined) return invalid(`protection ${protection} needs a password`);

          // The DEK as it is now: the key store's (standard), or opened with the current password.
          let dek: Buffer;
          if (from === "standard") {
            // A new vault gets its key in the key store now, so it survives a restart.
            dek = await dekCopy(vault, s);
          } else if (current !== undefined) {
            checkThrottle(s.projectId);
            const opened = await openWithPassword(vault, current);
            if (!("dek" in opened)) {
              noteFailure(s.projectId);
              appendAudit(vault, { action: "configure", ...actor(s), keys: [], denied_reason: opened.reason });
              await writeVault(options.support, vault);
              return refused(opened.reason, REFUSAL_TEXT[opened.reason]!);
            }
            failures.delete(s.projectId);
            dek = opened.dek;
          } else if (rekey) {
            return invalid("current_password is required to change a password-protected vault's protection or password");
          } else {
            dek = await dekCopy(vault, s); // only auto_lock_minutes changes: the vault must be unlocked
          }

          try {
            if (protection === "system_password" && rekey) {
              let ok = false;
              try {
                ok = await verifier!(systemUser(), password!);
              } catch {
                ok = false;
              }
              if (!ok) {
                appendAudit(vault, { action: "configure", ...actor(s), keys: [], denied_reason: "system_auth_failed" });
                if (existing !== null) await writeVault(options.support, vault);
                return refused("system_auth_failed", REFUSAL_TEXT["system_auth_failed"]!);
              }
            }
            if (rekey) {
              if (protection === "standard") {
                await options.keyStore.put(s.projectId, dek);
                vault.kdf = null;
                vault.wrapped_dek = null;
                vault.system_user = null;
              } else {
                const kdf = newKdf();
                vault.wrapped_dek = await wrapDek(dek, password!, kdf, s.projectId, protection);
                vault.kdf = kdf;
                vault.system_user = protection === "system_password" ? systemUser() : null;
              }
              vault.protection = protection;
            }
            vault.auto_lock_minutes = minutes;
            appendAudit(vault, { action: "configure", ...actor(s), keys: [], denied_reason: null });
            vault.updated_at = iso();
            await writeVault(options.support, vault);
            // The key store copy goes only after the wrapped key is on disk.
            if (rekey && from === "standard" && protection !== "standard") await options.keyStore.delete(s.projectId);
            cacheKey(s.projectId, dek, protection === "standard" ? null : minutes);
          } finally {
            zero(dek);
          }
          return { status: statusOf(vault, s.projectId) };
        }),
      );
    },

    async unlock(request, body) {
      const s = await scope(request, body, "user");
      const password = passwordOf(body["password"], "password");
      if (password === undefined) return invalid("password is required");
      return receipted("vault.unlock", { command_id: body["command_id"], project_id: s.projectId }, ["project_id"], s.role, () =>
        locks.run(s.projectId, async () => {
          const vault = await readVault(options.support, s.projectId);
          if (vault === null || vault.protection === "standard") return { status: statusOf(vault, s.projectId) };
          checkThrottle(s.projectId);
          const opened = await openWithPassword(vault, password);
          if (!("dek" in opened)) {
            noteFailure(s.projectId);
            appendAudit(vault, { action: "unlock", ...actor(s), keys: [], denied_reason: opened.reason });
            await writeVault(options.support, vault);
            return refused(opened.reason, REFUSAL_TEXT[opened.reason]!);
          }
          failures.delete(s.projectId);
          try {
            cacheKey(s.projectId, opened.dek, vault.auto_lock_minutes);
          } finally {
            zero(opened.dek);
          }
          appendAudit(vault, { action: "unlock", ...actor(s), keys: [], denied_reason: null });
          vault.updated_at = iso();
          await writeVault(options.support, vault);
          return { status: statusOf(vault, s.projectId) };
        }),
      );
    },

    async lock(request, body) {
      const s = await scope(request, body, "user");
      return receipted("vault.lock", { command_id: body["command_id"], project_id: s.projectId }, ["project_id"], s.role, () =>
        locks.run(s.projectId, async () => {
          dropKey(s.projectId);
          const vault = await readVault(options.support, s.projectId);
          if (vault !== null) {
            appendAudit(vault, { action: "lock", ...actor(s), keys: [], denied_reason: null });
            vault.updated_at = iso();
            await writeVault(options.support, vault);
          }
          return { status: statusOf(vault, s.projectId) };
        }),
      );
    },

    async exec(request, body) {
      const s = await scope(request, body, "agent");
      const argv = body["argv"];
      const shell = body["shell_command"];
      if ((argv === undefined) === (shell === undefined)) return invalid("give exactly one of argv or shell_command");
      if (argv !== undefined && (!Array.isArray(argv) || argv.length === 0 || argv.length > VAULT_LIMITS.maxExecArgv || argv.some((a) => typeof a !== "string" || a.length > VAULT_LIMITS.maxExecArgChars))) {
        return invalid(`argv must hold 1 to ${VAULT_LIMITS.maxExecArgv} strings of at most ${VAULT_LIMITS.maxExecArgChars} characters`);
      }
      if (shell !== undefined && (typeof shell !== "string" || shell.length === 0 || shell.length > VAULT_LIMITS.maxExecShellChars)) {
        return invalid(`shell_command must be 1 to ${VAULT_LIMITS.maxExecShellChars} characters`);
      }
      if (argv !== undefined && (argv[0] as string).length === 0) return invalid("argv[0] must name a program");
      const requested = body["keys"];
      if (requested !== undefined && (!Array.isArray(requested) || requested.length > VAULT_LIMITS.maxExecKeys || requested.some((k) => !isValidVaultKey(k)))) {
        return invalid("keys must be vault key names");
      }
      const timeout = body["timeout_ms"] ?? VAULT_LIMITS.defaultExecTimeoutMs;
      if (!Number.isInteger(timeout) || (timeout as number) < 1_000 || (timeout as number) > VAULT_LIMITS.maxExecTimeoutMs) return invalid(`timeout_ms must be 1000 to ${VAULT_LIMITS.maxExecTimeoutMs}`);
      const command = argv !== undefined ? { argv: argv as string[] } : { shell_command: shell as string };
      const placeholders = extractVaultPlaceholders(argv !== undefined ? (argv as string[]) : [shell as string]);
      const named = [...new Set([...((requested as string[] | undefined) ?? []), ...placeholders])];
      const all = body["all"] === true || (requested === undefined && placeholders.length === 0);
      const summary = commandSummary(command);

      const check = checkExecCommand(command);
      if (!check.ok) {
        await auditOnly(s, "exec_denied", { keys: named, command: summary, denied_reason: `exec_blocked: ${check.reason}` });
        return refused("exec_blocked", `vault.exec refused the command: ${check.reason}. Run the program that needs the values instead; its output is scrubbed.`);
      }
      const cwd = await execCwd(s, body["cwd"]);

      // Phase 1, under the project lock: decrypt only what the command gets.
      const chosen = await locks.run(s.projectId, async () => {
        const vault = await readVault(options.support, s.projectId);
        if (isLocked(vault, s.projectId)) {
          appendAudit(vault!, { action: "exec_denied", ...actor(s), keys: named, command: summary, denied_reason: "vault_locked" });
          await writeVault(options.support, vault!);
          return refused("vault_locked", "the vault is locked; ask the user to unlock it in Kairos (Project Review › Vault)");
        }
        const entries = vault?.entries ?? {};
        const missing = named.filter((k) => entries[k] === undefined);
        if (missing.length > 0) return notFound(`the vault has no ${missing.join(", ")}; ask for it with \`kairos vault request\``, { keys: missing });
        const pick = all ? [...new Set([...Object.keys(entries), ...named])].sort() : named;
        if (pick.length > VAULT_LIMITS.maxExecKeys) return refused("limit_exceeded", `vault.exec injects at most ${VAULT_LIMITS.maxExecKeys} keys`);
        if (pick.length === 0) return [] as ScrubEntry[];
        const dek = await dekCopy(vault!, s);
        try {
          return pick.map((key) => ({ key, value: decryptValue(dek, s.projectId, key, entries[key]!.kind, entries[key]!.value) }));
        } finally {
          zero(dek);
        }
      });

      // Phase 2: run it, outside the lock.
      const env = safeBaseEnv(options.env ?? process.env);
      for (const entry of chosen) env[entry.key] = entry.value;
      const byKey = new Map(chosen.map((e) => [e.key, e.value]));
      let file: string;
      let args: string[];
      if (argv !== undefined) {
        const expanded = (argv as string[]).map((arg) => arg.replace(VAULT_PLACEHOLDER_RE, (_m, key: string) => byKey.get(key) ?? ""));
        file = expanded[0]!;
        args = expanded.slice(1);
      } else {
        // In shell text a placeholder becomes a variable reference, so the value never enters argv.
        file = "/bin/sh";
        args = ["-c", (shell as string).replace(VAULT_PLACEHOLDER_RE, (_m, key: string) => "${" + key + "}")];
      }
      const margin = longestVariant(chosen);
      let outcome;
      try {
        outcome = await runCaptured({ file, args, env, cwd, timeoutMs: timeout as number, captureBytes: maxOutputChars * 4 + margin });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const program = (file.split("/").pop() ?? "").replace(VAULT_PLACEHOLDER_RE, "");
        const message = code === "ENOENT" ? `vault.exec: ${program}: command not found\n` : code === "EACCES" ? `vault.exec: ${program}: permission denied\n` : `vault.exec: ${program}: could not start\n`;
        outcome = { exit_code: code === "ENOENT" ? 127 : 126, signal: null, timed_out: false, stdout: Buffer.alloc(0), stderr: Buffer.from(scrubSecretOutput(message, chosen).text), stdout_truncated: false, stderr_truncated: false };
      }
      // A stream cut at the capture limit may end inside a value: drop that tail before scrubbing.
      const outText = outcome.stdout_truncated ? trimPartialTail(outcome.stdout.toString("utf8"), chosen).text : outcome.stdout.toString("utf8");
      const errText = outcome.stderr_truncated ? trimPartialTail(outcome.stderr.toString("utf8"), chosen).text : outcome.stderr.toString("utf8");
      outcome.stdout.fill(0);
      outcome.stderr.fill(0);
      const out = scrubSecretOutput(outText, chosen);
      const err = scrubSecretOutput(errText, chosen);
      let truncated = outcome.stdout_truncated || outcome.stderr_truncated;
      let stdout = out.text;
      let stderr = err.text;
      if (stdout.length > maxOutputChars) {
        stdout = stdout.slice(0, maxOutputChars);
        truncated = true;
      }
      if (stderr.length > maxOutputChars) {
        stderr = stderr.slice(0, maxOutputChars);
        truncated = true;
      }
      const fitted = fitOutput(stdout, stderr);
      const redactions = out.redactions + err.redactions;
      const keysUsed = chosen.map((e) => e.key);

      // Phase 3: counters and the audit entry.
      await locks.run(s.projectId, async () => {
        const vault = await readVault(options.support, s.projectId);
        if (vault === null) return;
        const at = iso();
        for (const key of keysUsed) {
          const entry = vault.entries[key];
          if (entry === undefined) continue;
          entry.last_used_at = at;
          entry.use_count += 1;
        }
        appendAudit(vault, { action: "exec", ...actor(s), keys: keysUsed, command: scrubSecretOutput(summary, chosen).text.slice(0, 512), exit_code: outcome.exit_code, redactions, denied_reason: outcome.timed_out ? "timed_out" : null });
        vault.updated_at = at;
        await writeVault(options.support, vault);
      });
      return {
        exit_code: outcome.exit_code,
        signal: outcome.signal,
        timed_out: outcome.timed_out,
        stdout: fitted.stdout,
        stderr: fitted.stderr,
        truncated: truncated || fitted.cut,
        keys_used: keysUsed,
        redactions,
      };
    },

    async request(request, body) {
      const s = await scope(request, body, "agent");
      const key = keyOf(body);
      const kind = kindOf(body["kind"]) ?? classifyVaultKey(key);
      const reasonRaw = body["reason"];
      if (typeof reasonRaw !== "string" || reasonRaw.trim() === "" || reasonRaw.length > VAULT_LIMITS.maxReasonChars) return invalid(`reason must be 1 to ${VAULT_LIMITS.maxReasonChars} characters`);
      const reason = reasonRaw.trim();
      const hashed = { command_id: body["command_id"], project_id: s.projectId, key, kind, reason };
      return receipted("vault.request", hashed, ["project_id", "key", "kind", "reason"], s.role, async () => {
        const pending = await locks.run(s.projectId, async () => {
          const vault = await loadOrEmpty(s.projectId);
          const at = iso();
          const prior = vault.pending_requests.find((r) => r.key === key);
          const entry: VaultSecretRequest = {
            request_id: prior?.request_id ?? randomUUID(),
            key,
            kind,
            reason,
            agent_id: s.agentId,
            task_key: s.taskKey,
            requested_at: at,
          };
          vault.pending_requests = [...vault.pending_requests.filter((r) => r.key !== key), entry];
          if (vault.pending_requests.length > VAULT_LIMITS.maxPendingRequests) vault.pending_requests.splice(0, vault.pending_requests.length - VAULT_LIMITS.maxPendingRequests);
          appendAudit(vault, { action: "request", ...actor(s), keys: [key], denied_reason: null });
          vault.updated_at = at;
          await writeVault(options.support, vault);
          return entry;
        });
        let notified = false;
        if (options.notify !== undefined && s.taskId !== null) {
          try {
            notified = await options.notify({
              task_id: s.taskId,
              title: `Vault: ${s.taskKey ?? "an agent"} needs ${key}`.slice(0, 200),
              body: `An agent asked for the ${kind === "secret" ? "secret" : "environment variable"} ${key}: ${reason}\nAdd it in Project Review › Vault. Agents use it through \`kairos vault run\` and never see the value.`.slice(0, 4_000),
              agent: s.binding === null ? null : { agent_id: s.binding.agent_id, session_id: s.binding.session_id },
            });
          } catch (error) {
            trace("vault.request_notify_failed", { message: String((error as Error)?.message ?? error).slice(0, 200) });
            notified = false;
          }
        }
        return { request: pending, notified };
      });
    },

    async dismissRequest(request, body) {
      const s = await scope(request, body, "desktop");
      const id = body["request_id"];
      if (typeof id !== "string" || !UUID.test(id)) return invalid("request_id must be a UUID");
      return receipted("vault.dismiss_request", { command_id: body["command_id"], project_id: s.projectId, request_id: id }, ["project_id", "request_id"], s.role, () =>
        locks.run(s.projectId, async () => {
          const vault = await readVault(options.support, s.projectId);
          const found = vault?.pending_requests.find((r) => r.request_id === id);
          if (vault === null || found === undefined) return notFound("no pending vault request with that request_id", { request_id: id });
          vault.pending_requests = vault.pending_requests.filter((r) => r.request_id !== id);
          appendAudit(vault, { action: "dismiss_request", ...actor(s), keys: [found.key], denied_reason: null });
          vault.updated_at = iso();
          await writeVault(options.support, vault);
          return { status: statusOf(vault, s.projectId) };
        }),
      );
    },

    async audit(request, body) {
      const s = await scope(request, body, "user");
      const limit = body["limit"] ?? 50;
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > VAULT_LIMITS.maxAuditEntries) return invalid(`limit must be 1 to ${VAULT_LIMITS.maxAuditEntries}`);
      const vault = await readVault(options.support, s.projectId);
      return { entries: vault === null ? [] : [...vault.audit].reverse().slice(0, limit as number) };
    },

    close() {
      closed = true;
      for (const projectId of [...keys.keys()]) dropKey(projectId);
      failures.clear();
    },
  };
}

/** A command_id cache standing in for receipts when no storage is given (unit tests). */
export function memoryReceipted(): VaultReceipted {
  const seen = new Map<string, { type: string; body: string; result: object }>();
  return async (type, raw, fields, _role, effect) => {
    const commandId = raw["command_id"];
    if (typeof commandId !== "string" || commandId.length === 0) return invalid("command_id is required");
    const body = JSON.stringify(fields.map((f) => [f, raw[f] ?? null]));
    const prior = seen.get(commandId);
    if (prior !== undefined) {
      if (prior.type !== type || prior.body !== body) return failWith(kspError("E_IDEMPOTENCY_CONFLICT", "command_id was already used for a different request"));
      return { ...prior.result, receipt: { command_id: commandId, replayed: true } };
    }
    const result = await effect();
    seen.set(commandId, { type, body, result });
    return { ...result, receipt: { command_id: commandId, replayed: false } };
  };
}

export { KspFailure };
export type { VaultProtectionMode };
