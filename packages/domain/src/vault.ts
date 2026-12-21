// KAI-298: Per-project encrypted Vault for secrets and environment variables.
// Pure and browser-safe: shared by kairosd, the CLI, and the desktop renderer.

export const VAULT_ENTRY_KINDS = ["secret", "env"] as const;
export type VaultEntryKind = (typeof VAULT_ENTRY_KINDS)[number];

export const VAULT_PROTECTION_MODES = ["standard", "passphrase", "system_password"] as const;
export type VaultProtectionMode = (typeof VAULT_PROTECTION_MODES)[number];

export const VAULT_AUDIT_ACTIONS = [
  "exec",
  "exec_denied",
  "reveal",
  "set",
  "delete",
  "import",
  "unlock",
  "lock",
  "configure",
  "request",
  "dismiss_request",
] as const;
export type VaultAuditAction = (typeof VAULT_AUDIT_ACTIONS)[number];

/** Standard POSIX / environment variable identifier: 1 to 128 ASCII letters, digits, or underscores, not starting with a digit. */
export const VAULT_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Placeholder token expanded inside kairosd during `vault.exec`: `{{VAULT:KEY_NAME}}`. */
export const VAULT_PLACEHOLDER_RE = /\{\{VAULT:([A-Za-z_][A-Za-z0-9_]{0,127})\}\}/g;

export const VAULT_LIMITS = Object.freeze({
  maxEntries: 500,
  maxValueBytes: 65_536,
  maxDescriptionChars: 500,
  maxReasonChars: 500,
  maxAuditEntries: 200,
  maxPendingRequests: 50,
  maxExecArgv: 256,
  maxExecArgChars: 8_192,
  maxExecShellChars: 16_384,
  maxExecKeys: 200,
  defaultExecTimeoutMs: 120_000,
  maxExecTimeoutMs: 600_000,
  maxOutputBytes: 1_048_576,
  defaultAutoLockMinutes: 30,
  maxAutoLockMinutes: 1_440,
  defaultRevealSeconds: 30,
  minPassphraseLength: 6,
  maxPassphraseLength: 512,
});

export interface VaultEntryMeta {
  key: string;
  kind: VaultEntryKind;
  description: string;
  has_value: boolean;
  value_length: number;
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
  use_count: number;
}

export interface VaultSecretRequest {
  request_id: string;
  key: string;
  kind: VaultEntryKind;
  reason: string;
  agent_id: string | null;
  task_key: string | null;
  requested_at: string;
}

export interface VaultStatus {
  project_id: string;
  protection: VaultProtectionMode;
  locked: boolean;
  unlocked_until: string | null;
  auto_lock_minutes: number;
  entry_count: number;
  secret_count: number;
  env_count: number;
  system_password_supported: boolean;
  pending_requests: VaultSecretRequest[];
}

export interface VaultAuditEntry {
  id: string;
  at: string;
  action: VaultAuditAction;
  actor_role: string;
  agent_id: string | null;
  task_key: string | null;
  keys: string[];
  command: string | null;
  exit_code: number | null;
  redactions: number;
  denied_reason: string | null;
}

export interface ParsedDotEnvEntry {
  key: string;
  value: string;
  kind: VaultEntryKind;
  line: number;
}

export interface ParsedDotEnvError {
  line: number;
  message: string;
}

export interface ParsedDotEnv {
  entries: ParsedDotEnvEntry[];
  errors: ParsedDotEnvError[];
}

export const VAULT_PROTECTION_LABELS: Record<VaultProtectionMode, string> = {
  standard: "Standard (Encrypted at rest)",
  passphrase: "Vault Password",
  system_password: "Mac Login Password",
};

export const VAULT_KIND_LABELS: Record<VaultEntryKind, string> = {
  secret: "Secret",
  env: "Env Var",
};

export function isValidVaultKey(key: unknown): key is string {
  return typeof key === "string" && VAULT_KEY_PATTERN.test(key);
}

export function isVaultEntryKind(value: unknown): value is VaultEntryKind {
  return value === "secret" || value === "env";
}

export function isVaultProtectionMode(value: unknown): value is VaultProtectionMode {
  return value === "standard" || value === "passphrase" || value === "system_password";
}

/** Heuristic classifier for `.env` imports: secret-shaped names default to `secret`, others to `env`. */
const SECRET_KEY_HINT = /(?:^|_)(?:SECRET|TOKEN|KEY|PASSWORD|PASSWD|PWD|AUTH|CREDENTIAL|CREDENTIALS|PRIVATE|CERT|CERTIFICATE|DSN|DATABASE_URL|CONNECTION_STRING|WEBHOOK|SIGNING|COOKIE|SESSION|JWT|BEARER|PAT|APIKEY|OAUTH|CLIENT_SECRET|SMTP_PASS|ENCRYPTION|MASTER|SIGN)(?:$|_)/i;

export function classifyVaultKey(key: string): VaultEntryKind {
  return SECRET_KEY_HINT.test(key) ? "secret" : "env";
}

/** Extracts unique `{{VAULT:KEY}}` names referenced across command arguments. */
export function extractVaultPlaceholders(args: readonly string[]): string[] {
  const found = new Set<string>();
  for (const arg of args) {
    VAULT_PLACEHOLDER_RE.lastIndex = 0;
    for (let match = VAULT_PLACEHOLDER_RE.exec(arg); match !== null; match = VAULT_PLACEHOLDER_RE.exec(arg)) {
      found.add(match[1]!);
    }
  }
  return [...found];
}

/** Human-readable agent command snippet for a vault key. */
export function formatVaultUsageHint(key: string, kind: VaultEntryKind = "secret"): string {
  if (kind === "secret") return `kairos vault run --keys ${key} -- <command>`;
  return `kairos vault run --keys ${key} -- <command>`;
}

/**
 * Parses `.env` text (comments, optional `export ` prefix, single/double quotes, `\n`/`\r`/`\t` escapes
 * in double quotes, inline `#` comments for unquoted values). Last duplicate key wins.
 */
export function parseDotEnv(text: string): ParsedDotEnv {
  const byKey = new Map<string, ParsedDotEnvEntry>();
  const errors: ParsedDotEnvError[] = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = lines[i]!.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const stripped = trimmed.startsWith("export ") ? trimmed.slice(7).trimStart() : trimmed;
    const eq = stripped.indexOf("=");
    if (eq <= 0) {
      errors.push({ line: lineNo, message: "expected KEY=VALUE" });
      continue;
    }

    const key = stripped.slice(0, eq).trim();
    if (!VAULT_KEY_PATTERN.test(key)) {
      errors.push({ line: lineNo, message: `invalid key name "${key.slice(0, 40)}"` });
      continue;
    }

    const raw = stripped.slice(eq + 1).trim();
    let value: string;
    if (raw.startsWith('"')) {
      const end = findClosingQuote(raw, '"');
      if (end < 0) {
        errors.push({ line: lineNo, message: `unterminated double quote for ${key}` });
        continue;
      }
      value = unescapeDoubleQuoted(raw.slice(1, end));
    } else if (raw.startsWith("'")) {
      const end = raw.indexOf("'", 1);
      if (end < 0) {
        errors.push({ line: lineNo, message: `unterminated single quote for ${key}` });
        continue;
      }
      value = raw.slice(1, end);
    } else {
      const hash = raw.search(/\s+#/);
      value = (hash >= 0 ? raw.slice(0, hash) : raw).trimEnd();
    }

    byKey.set(key, { key, value, kind: classifyVaultKey(key), line: lineNo });
  }

  return { entries: [...byKey.values()], errors };
}

function findClosingQuote(text: string, quote: string): number {
  let escaped = false;
  for (let i = 1; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function unescapeDoubleQuoted(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch !== "\\" || i + 1 >= text.length) {
      out += ch;
      continue;
    }
    const next = text[++i]!;
    switch (next) {
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case '"': out += '"'; break;
      case "\\": out += "\\"; break;
      default: out += `\\${next}`; break;
    }
  }
  return out;
}
