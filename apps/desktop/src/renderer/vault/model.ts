// KAI-298: the Project Vault's renderer model. Pure rules (filters, masks, drafts, the agent command
// snippet, .env import rows, encryption choices, audit lines) and one VaultStore per project that both
// the Review tab (VaultPanel) and the full Vault Manager read, so lock state, entries and revealed
// values agree between them.
//
// Values are hidden by default. A value is held only after the user's View click (vault.reveal), only
// in this store's memory, and only until its countdown ends, the user hides it, the vault locks, the
// window hides, or the last panel showing the project closes (switching projects closes it).
import { joinDisplayParts } from "@kairos/domain/format-status";
import { VAULT_KEY_PATTERN, VAULT_LIMITS, VAULT_PROTECTION_LABELS, classifyVaultKey, type ParsedDotEnv, type VaultAuditAction, type VaultAuditEntry, type VaultEntryKind, type VaultEntryMeta, type VaultProtectionMode, type VaultSecretRequest, type VaultStatus } from "@kairos/domain/vault";
import type { KairosBridge } from "../bridge.js";
import {
  isVaultUnsupported, vaultAudit, vaultConfigure, vaultDelete, vaultDismissRequest, vaultErrorMessage, vaultImportEnv, vaultList, vaultLock, vaultReveal, vaultSet, vaultStatus, vaultUnlock,
  type VaultConfigureInput, type VaultImportItem, type VaultSetInput,
} from "../api/vault.js";
import { remoteHost } from "@kairos/domain/host";

// ------------------------------------------------------------------ pure rules

/** The mask every hidden value shows: a fixed width, so it never tells the value's length. */
export const VAULT_MASK = "••••••••••••";

export type VaultFilter = "all" | "secret" | "env";
export const VAULT_FILTERS: readonly VaultFilter[] = ["all", "secret", "env"];
export const VAULT_FILTER_LABELS: Record<VaultFilter, string> = { all: "All", secret: "Secrets", env: "Env Vars" };
export const VAULT_KIND_PILLS: Record<VaultEntryKind, string> = { secret: "SECRET", env: "ENV" };

export function vaultCounts(entries: readonly Pick<VaultEntryMeta, "kind">[]): Record<VaultFilter, number> {
  let secret = 0;
  for (const e of entries) if (e.kind === "secret") secret += 1;
  return { all: entries.length, secret, env: entries.length - secret };
}

/** Entries of the filter's kind whose key or description contains the query (case ignored), sorted by key. */
export function filterVaultEntries<T extends Pick<VaultEntryMeta, "key" | "kind" | "description">>(entries: readonly T[], filter: VaultFilter, query: string): T[] {
  const q = query.trim().toLowerCase();
  return entries
    .filter((e) => (filter === "all" || e.kind === filter) && (q === "" || e.key.toLowerCase().includes(q) || e.description.toLowerCase().includes(q)))
    .sort((a, b) => a.key.localeCompare(b.key));
}

/** The command an agent runs to use keys without seeing them (Lane 2's `kairos vault run`). */
export function vaultRunCommand(keys: readonly string[], command = "<command>"): string {
  return keys.length === 0 ? `kairos vault run --all -- ${command}` : `kairos vault run --keys ${keys.join(",")} -- ${command}`;
}

/** Whole seconds left in a reveal, never below zero. */
export function revealSecondsLeft(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

/** The unlock screen's prompt for a protection mode. */
export function unlockPrompt(protection: VaultProtectionMode): string {
  return protection === "system_password" ? "Enter your Mac login password" : "Enter vault password";
}

/** The status pill: Locked or Unlocked, and the protection mode's short name when it is not Standard. */
export function vaultStatusPill(status: Pick<VaultStatus, "locked" | "protection">): { text: string; tone: "locked" | "unlocked"; badge: string | null } {
  const badge = status.protection === "passphrase" ? "Password" : status.protection === "system_password" ? "Mac login" : null;
  return { text: status.locked ? "Locked" : "Unlocked", tone: status.locked ? "locked" : "unlocked", badge };
}

export const VAULT_PROTECTION_CHOICES: readonly { mode: VaultProtectionMode; label: string; detail: string }[] = [
  { mode: "standard", label: "Standard (Keychain AES-256-GCM)", detail: "Encrypted at rest with a key in your macOS Keychain. Unlocked whenever Kairos runs." },
  { mode: "passphrase", label: "Custom Vault Password (scrypt)", detail: "A password only you know wraps the vault key. Kairos asks for it to unlock." },
  { mode: "system_password", label: "Mac Login Password (macOS Auth + scrypt)", detail: "Your Mac login password, verified by macOS, wraps the vault key. Kairos asks for it to unlock." },
];

export const VAULT_AUTO_LOCK_CHOICES: readonly { minutes: number; label: string }[] = [
  { minutes: 5, label: "5 minutes" },
  { minutes: 15, label: "15 minutes" },
  { minutes: 30, label: "30 minutes" },
  { minutes: 60, label: "1 hour" },
  { minutes: 240, label: "4 hours" },
  { minutes: 0, label: "Never" },
];

export function autoLockLabel(minutes: number): string {
  return VAULT_AUTO_LOCK_CHOICES.find((c) => c.minutes === minutes)?.label ?? (minutes === 0 ? "Never" : `${minutes} minutes`);
}

export function protectionLabel(mode: VaultProtectionMode): string {
  return VAULT_PROTECTION_LABELS[mode];
}

/** An Add or Edit form. `value` empty while editing keeps the stored value. */
export type VaultEntryDraft = { key: string; kind: VaultEntryKind; value: string; description: string };

export function emptyEntryDraft(kind: VaultEntryKind = "secret"): VaultEntryDraft {
  return { key: "", kind, value: "", description: "" };
}

/** A pending agent request's Add: the requested key and kind, the reason as its description. */
export function draftFromRequest(request: Pick<VaultSecretRequest, "key" | "kind" | "reason" | "task_key">): VaultEntryDraft {
  const by = request.task_key !== null ? `Requested by ${request.task_key}: ` : "Requested by an agent: ";
  return { key: request.key, kind: request.kind, value: "", description: `${by}${request.reason}`.slice(0, VAULT_LIMITS.maxDescriptionChars) };
}

export function draftFromEntry(entry: Pick<VaultEntryMeta, "key" | "kind" | "description">): VaultEntryDraft {
  return { key: entry.key, kind: entry.kind, value: "", description: entry.description };
}

/** Why the draft cannot be saved, or null. `editing` is the key being edited (its value may stay). */
export function entryDraftError(draft: VaultEntryDraft, existingKeys: readonly string[], editing: string | null): string | null {
  const key = draft.key.trim();
  if (key === "") return "Enter a name, such as OPENAI_API_KEY.";
  if (!VAULT_KEY_PATTERN.test(key)) return "Names use letters, digits and underscores, and do not start with a digit (up to 128).";
  if (editing === null && existingKeys.includes(key)) return `${key} is already in the vault. Edit it instead.`;
  if (editing === null && draft.value === "") return "Enter the value.";
  if (new TextEncoder().encode(draft.value).length > VAULT_LIMITS.maxValueBytes) return `Values are limited to ${VAULT_LIMITS.maxValueBytes / 1024} KB.`;
  if (draft.description.length > VAULT_LIMITS.maxDescriptionChars) return `Descriptions are limited to ${VAULT_LIMITS.maxDescriptionChars} characters.`;
  return null;
}

/** The vault.set body for a draft: the value only when the user typed one. */
export function setInputFromDraft(draft: VaultEntryDraft, editing: string | null): VaultSetInput {
  const input: VaultSetInput = { key: draft.key.trim(), kind: draft.kind, description: draft.description.trim() };
  if (editing === null || draft.value !== "") input.value = draft.value;
  return input;
}

/** One row of the .env import preview; the user can switch its kind or leave it out. */
export type VaultImportRow = { key: string; value: string; kind: VaultEntryKind; line: number; include: boolean; exists: boolean };

export function importRows(parsed: ParsedDotEnv, existingKeys: readonly string[], kinds: Readonly<Record<string, VaultEntryKind>> = {}, excluded: ReadonlySet<string> = new Set()): VaultImportRow[] {
  const existing = new Set(existingKeys);
  return parsed.entries.map((e) => ({ key: e.key, value: e.value, kind: kinds[e.key] ?? e.kind, line: e.line, include: !excluded.has(e.key), exists: existing.has(e.key) }));
}

/** What Import sends: included rows, skipping existing keys unless overwrite is on. */
export function importItems(rows: readonly VaultImportRow[], overwrite: boolean): VaultImportItem[] {
  return rows.filter((r) => r.include && (overwrite || !r.exists)).map((r) => ({ key: r.key, value: r.value, kind: r.kind }))
    .slice(0, 200);
}

export { classifyVaultKey };

/** The Encryption & Security form. */
export type VaultSecurityDraft = { protection: VaultProtectionMode; password: string; confirm: string; currentPassword: string; autoLockMinutes: number };

export function securityDraftFrom(status: Pick<VaultStatus, "protection" | "auto_lock_minutes">): VaultSecurityDraft {
  return { protection: status.protection, password: "", confirm: "", currentPassword: "", autoLockMinutes: status.auto_lock_minutes };
}

/** Whether changing to the draft's protection asks for the current password (leaving a password mode). */
export function needsCurrentPassword(status: Pick<VaultStatus, "protection">, draft: Pick<VaultSecurityDraft, "protection">): boolean {
  return status.protection !== "standard" && draft.protection !== status.protection;
}

/** Why the security draft cannot be applied, or null. */
export function securityDraftError(status: Pick<VaultStatus, "protection" | "auto_lock_minutes" | "system_password_supported" | "locked">, draft: VaultSecurityDraft): string | null {
  if (status.locked) return "Unlock the vault before changing its encryption.";
  const changing = draft.protection !== status.protection;
  if (!changing && draft.autoLockMinutes === status.auto_lock_minutes) return "Nothing to change.";
  if (draft.autoLockMinutes < 0 || draft.autoLockMinutes > VAULT_LIMITS.maxAutoLockMinutes) return "Pick an auto-lock time.";
  if (!changing) return null;
  if (draft.protection === "system_password" && !status.system_password_supported) return `Mac login password protection is not available on this ${remoteHost()}.`;
  if (needsCurrentPassword(status, draft) && draft.currentPassword === "") return status.protection === "system_password" ? "Enter your current Mac login password." : "Enter the current vault password.";
  if (draft.protection === "passphrase") {
    if (draft.password.length < VAULT_LIMITS.minPassphraseLength) return `Vault passwords have at least ${VAULT_LIMITS.minPassphraseLength} characters.`;
    if (draft.password.length > VAULT_LIMITS.maxPassphraseLength) return "That password is too long.";
    if (draft.password !== draft.confirm) return "The passwords do not match.";
  }
  if (draft.protection === "system_password" && draft.password === "") return "Enter your Mac login password.";
  return null;
}

export function configureInputFrom(status: Pick<VaultStatus, "protection">, draft: VaultSecurityDraft): VaultConfigureInput {
  const input: VaultConfigureInput = { protection: draft.protection, auto_lock_minutes: draft.autoLockMinutes };
  if (draft.protection !== "standard" && draft.protection !== status.protection) input.password = draft.password;
  if (draft.currentPassword !== "") input.current_password = draft.currentPassword;
  return input;
}

export const VAULT_AUDIT_LABELS: Record<VaultAuditAction, string> = {
  exec: "Ran command", exec_denied: "Command denied", reveal: "Viewed", set: "Saved", delete: "Deleted", import: "Imported .env",
  unlock: "Unlocked", lock: "Locked", configure: "Changed security", request: "Agent requested", dismiss_request: "Dismissed request",
};

export function auditActor(entry: Pick<VaultAuditEntry, "actor_role" | "agent_id" | "task_key">): string {
  if (entry.task_key !== null) return entry.agent_id !== null ? joinDisplayParts([entry.task_key, `agent ${entry.agent_id.slice(0, 8)}`]) : entry.task_key;
  if (entry.agent_id !== null) return `agent ${entry.agent_id.slice(0, 8)}`;
  return entry.actor_role === "desktop" ? "You (desktop)" : entry.actor_role;
}

export function auditOutcome(entry: Pick<VaultAuditEntry, "action" | "exit_code" | "denied_reason" | "redactions">): string {
  if (entry.denied_reason !== null) return `Denied: ${entry.denied_reason}`;
  const parts: string[] = [];
  if (entry.exit_code !== null) parts.push(`exit ${entry.exit_code}`);
  if (entry.redactions > 0) parts.push(`${entry.redactions} redacted`);
  return joinDisplayParts(parts);
}

/** "just now", "5m ago", "3h ago", else the local date and time. */
export function vaultWhen(iso: string | null, now: number): string {
  if (iso === null) return "never";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  const s = Math.round((now - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleString();
}

// ------------------------------------------------------------------ the store

export type VaultManagerTab = "entries" | "import" | "security" | "audit";
export const VAULT_MANAGER_TABS: readonly { tab: VaultManagerTab; label: string }[] = [
  { tab: "entries", label: "Secrets & Env Vars" },
  { tab: "import", label: "Import .env" },
  { tab: "security", label: "Encryption & Security" },
  { tab: "audit", label: "Agent Audit Log" },
];

export type VaultPhase = "loading" | "ready" | "error" | "unsupported";
export type VaultReveal = { readonly value: string; readonly until: number };
export type VaultNotice = { readonly tone: "success" | "danger"; readonly text: string };

export type VaultSnapshot = {
  readonly projectId: string;
  readonly phase: VaultPhase;
  readonly status: VaultStatus | null;
  readonly entries: readonly VaultEntryMeta[];
  readonly error: string | null;
  readonly notice: VaultNotice | null;
  /** The action running now ("Saving…"), else null. */
  readonly busy: string | null;
  readonly revealed: ReadonlyMap<string, VaultReveal>;
  readonly now: number;
  readonly audit: { readonly entries: readonly VaultAuditEntry[]; readonly loading: boolean; readonly error: string | null } | null;
  readonly managerTab: VaultManagerTab;
};

/** The calls the store makes; vaultApiFor binds them to a bridge, tests fake them. */
export type VaultApi = {
  list(projectId: string): Promise<{ status: VaultStatus; entries: VaultEntryMeta[] }>;
  status(projectId: string): Promise<VaultStatus>;
  set(projectId: string, input: VaultSetInput): Promise<{ status: VaultStatus; entry: VaultEntryMeta }>;
  remove(projectId: string, key: string): Promise<{ status: VaultStatus; deleted: boolean }>;
  reveal(projectId: string, key: string): Promise<{ key: string; value: string; reveal_seconds: number }>;
  importEnv(projectId: string, items: readonly VaultImportItem[], overwrite: boolean): Promise<{ status: VaultStatus; imported: number; skipped: number; entries: VaultEntryMeta[] }>;
  configure(projectId: string, input: VaultConfigureInput): Promise<VaultStatus>;
  unlock(projectId: string, password: string): Promise<VaultStatus>;
  lock(projectId: string): Promise<VaultStatus>;
  dismiss(projectId: string, requestId: string): Promise<VaultStatus>;
  audit(projectId: string): Promise<VaultAuditEntry[]>;
};

export function vaultApiFor(bridge: KairosBridge): VaultApi {
  return {
    list: (p) => vaultList(bridge, p),
    status: (p) => vaultStatus(bridge, p),
    set: (p, input) => vaultSet(bridge, p, input),
    remove: (p, key) => vaultDelete(bridge, p, key),
    reveal: (p, key) => vaultReveal(bridge, p, key),
    importEnv: (p, items, overwrite) => vaultImportEnv(bridge, p, items, overwrite),
    configure: (p, input) => vaultConfigure(bridge, p, input),
    unlock: (p, password) => vaultUnlock(bridge, p, password),
    lock: (p) => vaultLock(bridge, p),
    dismiss: (p, id) => vaultDismissRequest(bridge, p, id),
    audit: (p) => vaultAudit(bridge, p),
  };
}

export type VaultClock = {
  now(): number;
  setInterval(run: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const realClock: VaultClock = {
  now: () => Date.now(),
  setInterval: (run, ms) => globalThis.setInterval(run, ms),
  clearInterval: (h) => globalThis.clearInterval(h as ReturnType<typeof globalThis.setInterval>),
  setTimeout: (run, ms) => globalThis.setTimeout(run, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof globalThis.setTimeout>),
};

/** The longest timer browsers keep (about 24.8 days); a later auto-lock is re-armed by the next refresh. */
const MAX_TIMER_MS = 2_147_483_647;
/** Event-driven refreshes (an agent's request raises attention) come at most this often. */
export const VAULT_EVENT_REFRESH_MS = 1_500;

export class VaultStore {
  readonly projectId: string;
  #api: VaultApi;
  #clock: VaultClock;
  #snap: VaultSnapshot;
  #listeners = new Set<(s: VaultSnapshot) => void>();
  #ticker: unknown = null;
  #lockTimer: unknown = null;
  #refreshing: Promise<void> | null = null;
  #refreshAgain = false;
  #lastEventRefresh = 0;
  #auditSeq = 0;

  constructor(api: VaultApi, projectId: string, clock: VaultClock = realClock) {
    this.projectId = projectId;
    this.#api = api;
    this.#clock = clock;
    this.#snap = { projectId, phase: "loading", status: null, entries: [], error: null, notice: null, busy: null, revealed: new Map(), now: clock.now(), audit: null, managerTab: "entries" };
  }

  get current(): VaultSnapshot { return this.#snap; }

  get subscribers(): number { return this.#listeners.size; }

  /** The last listener leaving hides every value and stops the timers. */
  subscribe = (listener: (s: VaultSnapshot) => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.hideAll();
        this.#stopLockTimer();
      }
    };
  };

  getSnapshot = (): VaultSnapshot => this.#snap;

  #patch(part: Partial<VaultSnapshot>): void {
    this.#snap = { ...this.#snap, ...part };
    for (const l of [...this.#listeners]) l(this.#snap);
  }

  /** Reads status and entries; overlapping calls share one read and repeat once. */
  refresh(): Promise<void> {
    if (this.#refreshing !== null) {
      this.#refreshAgain = true;
      return this.#refreshing;
    }
    this.#refreshing = (async () => {
      do {
        this.#refreshAgain = false;
        await this.#read();
      } while (this.#refreshAgain);
    })().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async #read(): Promise<void> {
    try {
      const { status, entries } = await this.#api.list(this.projectId);
      this.#applyStatus(status, { entries, phase: "ready", error: null });
    } catch (error) {
      if (isVaultUnsupported(error)) { this.#patch({ phase: "unsupported", error: vaultErrorMessage(error) }); return; }
      // A locked vault may refuse its list; its status still draws the lock screen.
      try {
        const status = await this.#api.status(this.projectId);
        this.#applyStatus(status, { entries: status.locked ? [] : this.#snap.entries, phase: "ready", error: status.locked ? null : vaultErrorMessage(error) });
      } catch (second) {
        this.#patch({ phase: isVaultUnsupported(second) ? "unsupported" : "error", error: vaultErrorMessage(second) });
      }
    }
  }

  #applyStatus(status: VaultStatus, part: Partial<VaultSnapshot> = {}): void {
    const revealed = status.locked ? new Map<string, VaultReveal>() : this.#snap.revealed;
    if (status.locked) this.#stopTicker();
    this.#patch({ ...part, status, revealed, now: this.#clock.now() });
    this.#armLockTimer(status);
  }

  #armLockTimer(status: VaultStatus): void {
    this.#stopLockTimer();
    if (status.locked || status.unlocked_until === null || this.#listeners.size === 0) return;
    const at = Date.parse(status.unlocked_until);
    if (Number.isNaN(at)) return;
    const wait = Math.min(MAX_TIMER_MS, Math.max(0, at - this.#clock.now()) + 500);
    this.#lockTimer = this.#clock.setTimeout(() => { this.#lockTimer = null; void this.refresh(); }, wait);
  }

  #stopLockTimer(): void {
    if (this.#lockTimer !== null) this.#clock.clearTimeout(this.#lockTimer);
    this.#lockTimer = null;
  }

  /** A KSP event: an agent's vault request raises attention; refresh, at most every VAULT_EVENT_REFRESH_MS. */
  onEvent(type: string): void {
    if (!type.startsWith("vault.") && !type.startsWith("attention.")) return;
    if (this.#listeners.size === 0) return;
    const now = this.#clock.now();
    if (now - this.#lastEventRefresh < VAULT_EVENT_REFRESH_MS) return;
    this.#lastEventRefresh = now;
    void this.refresh();
  }

  async #run<T>(label: string, work: () => Promise<T>, done: (result: T) => string | null): Promise<boolean> {
    this.#patch({ busy: label, notice: null });
    try {
      const result = await work();
      const text = done(result);
      this.#patch({ busy: null, notice: text === null ? null : { tone: "success", text } });
      return true;
    } catch (error) {
      if (isVaultUnsupported(error)) this.#patch({ phase: "unsupported", error: vaultErrorMessage(error) });
      this.#patch({ busy: null, notice: { tone: "danger", text: vaultErrorMessage(error) } });
      return false;
    }
  }

  dismissNotice(): void { if (this.#snap.notice !== null) this.#patch({ notice: null }); }

  // ---------------------------------------------------------------- reveal

  /** The user's View click: holds the value until its countdown ends. */
  async reveal(key: string): Promise<boolean> {
    return this.#run("Revealing…", () => this.#api.reveal(this.projectId, key), (res) => {
      const seconds = Number.isFinite(res.reveal_seconds) && res.reveal_seconds > 0 ? res.reveal_seconds : VAULT_LIMITS.defaultRevealSeconds;
      const now = this.#clock.now();
      const revealed = new Map(this.#snap.revealed);
      revealed.set(key, { value: res.value, until: now + seconds * 1000 });
      this.#patch({ revealed, now });
      this.#startTicker();
      return null;
    });
  }

  hide(key: string): void {
    if (!this.#snap.revealed.has(key)) return;
    const revealed = new Map(this.#snap.revealed);
    revealed.delete(key);
    this.#patch({ revealed });
    if (revealed.size === 0) this.#stopTicker();
  }

  hideAll(): void {
    this.#stopTicker();
    if (this.#snap.revealed.size > 0) this.#patch({ revealed: new Map() });
  }

  #startTicker(): void {
    if (this.#ticker !== null) return;
    this.#ticker = this.#clock.setInterval(() => this.tick(), 1000);
  }

  #stopTicker(): void {
    if (this.#ticker !== null) this.#clock.clearInterval(this.#ticker);
    this.#ticker = null;
  }

  /** One second of the reveal countdown: expired values go. */
  tick(): void {
    const now = this.#clock.now();
    const revealed = new Map([...this.#snap.revealed].filter(([, r]) => r.until > now));
    this.#patch({ now, revealed: revealed.size === this.#snap.revealed.size ? this.#snap.revealed : revealed });
    if (revealed.size === 0) this.#stopTicker();
  }

  // ---------------------------------------------------------------- changes

  save(draft: VaultEntryDraft, editing: string | null): Promise<boolean> {
    const input = setInputFromDraft(draft, editing);
    return this.#run("Saving…", () => this.#api.set(this.projectId, input), (res) => {
      const entries = [...this.#snap.entries.filter((e) => e.key !== res.entry.key), res.entry];
      // A changed value is stale wherever it was shown.
      if (input.value !== undefined) this.hide(res.entry.key);
      this.#applyStatus(res.status, { entries });
      return editing === null ? `${res.entry.key} added.` : `${res.entry.key} saved.`;
    });
  }

  remove(key: string): Promise<boolean> {
    return this.#run("Deleting…", () => this.#api.remove(this.projectId, key), (res) => {
      this.hide(key);
      this.#applyStatus(res.status, { entries: this.#snap.entries.filter((e) => e.key !== key) });
      return res.deleted ? `${key} deleted.` : `${key} was not in the vault.`;
    });
  }

  importEnv(items: readonly VaultImportItem[], overwrite: boolean): Promise<boolean> {
    return this.#run("Importing…", () => this.#api.importEnv(this.projectId, items, overwrite), (res) => {
      for (const item of items) this.hide(item.key);
      this.#applyStatus(res.status, { entries: res.entries });
      return `Imported ${res.imported}${res.skipped > 0 ? `, skipped ${res.skipped} already in the vault` : ""}.`;
    });
  }

  configure(input: VaultConfigureInput): Promise<boolean> {
    return this.#run("Applying…", () => this.#api.configure(this.projectId, input), (status) => {
      this.#applyStatus(status);
      return `Security updated: ${protectionLabel(status.protection)}, auto-lock ${autoLockLabel(status.auto_lock_minutes)}.`;
    });
  }

  async unlock(password: string): Promise<boolean> {
    const ok = await this.#run("Unlocking…", () => this.#api.unlock(this.projectId, password), (status) => { this.#applyStatus(status); return null; });
    if (ok) await this.refresh();
    return ok;
  }

  lock(): Promise<boolean> {
    this.hideAll();
    return this.#run("Locking…", () => this.#api.lock(this.projectId), (status) => { this.#applyStatus(status); return "Vault locked."; });
  }

  dismissRequest(requestId: string): Promise<boolean> {
    return this.#run("Dismissing…", () => this.#api.dismiss(this.projectId, requestId), (status) => { this.#applyStatus(status); return null; });
  }

  /** The audit log; a newer read wins over a slower older one. */
  async loadAudit(): Promise<void> {
    const seq = ++this.#auditSeq;
    this.#patch({ audit: { entries: this.#snap.audit?.entries ?? [], loading: true, error: null } });
    try {
      const entries = await this.#api.audit(this.projectId);
      if (seq === this.#auditSeq) this.#patch({ audit: { entries, loading: false, error: null } });
    } catch (error) {
      if (seq === this.#auditSeq) this.#patch({ audit: { entries: this.#snap.audit?.entries ?? [], loading: false, error: vaultErrorMessage(error) } });
    }
  }

  setManagerTab(tab: VaultManagerTab): void {
    if (this.#snap.managerTab !== tab) this.#patch({ managerTab: tab });
  }
}

const stores = new WeakMap<object, Map<string, VaultStore>>();

/** The window's store for a project, shared by its Review tab and its Vault Manager. */
export function vaultStoreFor(bridge: KairosBridge, projectId: string): VaultStore {
  let byProject = stores.get(bridge);
  if (byProject === undefined) { byProject = new Map(); stores.set(bridge, byProject); }
  let store = byProject.get(projectId);
  if (store === undefined) { store = new VaultStore(vaultApiFor(bridge), projectId); byProject.set(projectId, store); }
  return store;
}

/** Hides every revealed value of every project but `keep` (a project switch, the window hiding). */
export function hideOtherVaults(bridge: KairosBridge, keep: string | null): void {
  for (const [projectId, store] of stores.get(bridge) ?? []) if (projectId !== keep) store.hideAll();
}
