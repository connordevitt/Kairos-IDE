import assert from "node:assert/strict";
import { test } from "node:test";
import {
  VAULT_ENTRY_KINDS,
  VAULT_LIMITS,
  VAULT_PROTECTION_MODES,
  classifyVaultKey,
  extractVaultPlaceholders,
  formatVaultUsageHint,
  isValidVaultKey,
  isVaultEntryKind,
  isVaultProtectionMode,
  parseDotEnv,
} from "@kairos/domain/vault";

test("vault key validation accepts standard POSIX identifiers and refuses unsafe names", () => {
  for (const ok of ["API_KEY", "DATABASE_URL", "_PRIVATE", "a", "STRIPE_WEBHOOK_SECRET_2"]) {
    assert.equal(isValidVaultKey(ok), true, ok);
  }
  for (const bad of ["", "1ABC", "BAD-KEY", "BAD.KEY", "BAD KEY", "A=B", "$KEY", "a".repeat(129), null, 42]) {
    assert.equal(isValidVaultKey(bad), false, String(bad));
  }
  assert.deepEqual(VAULT_ENTRY_KINDS, ["secret", "env"]);
  assert.deepEqual(VAULT_PROTECTION_MODES, ["standard", "passphrase", "system_password"]);
  assert.equal(isVaultEntryKind("secret"), true);
  assert.equal(isVaultEntryKind("other"), false);
  assert.equal(isVaultProtectionMode("system_password"), true);
  assert.equal(isVaultProtectionMode("none"), false);
  assert.ok(VAULT_LIMITS.maxValueBytes >= 65_536);
});

test("classifyVaultKey distinguishes secret-like names from plain env vars", () => {
  assert.equal(classifyVaultKey("STRIPE_SECRET_KEY"), "secret");
  assert.equal(classifyVaultKey("OPENAI_API_KEY"), "secret");
  assert.equal(classifyVaultKey("DATABASE_URL"), "secret");
  assert.equal(classifyVaultKey("GITHUB_TOKEN"), "secret");
  assert.equal(classifyVaultKey("DB_PASSWORD"), "secret");
  assert.equal(classifyVaultKey("NODE_ENV"), "env");
  assert.equal(classifyVaultKey("PORT"), "env");
  assert.equal(classifyVaultKey("PUBLIC_APP_URL"), "env");
});

test("parseDotEnv handles export, quotes, escapes, comments, duplicates, and reports bad lines", () => {
  const parsed = parseDotEnv([
    "# comment",
    "",
    "NODE_ENV=production # inline comment",
    'export API_KEY="line1\\nline2\\t\\"quoted\\""',
    "RAW_TOKEN='literal\\nno-escape'",
    "PORT=3000",
    "PORT=4000",
    "BAD-NAME=123",
    "MISSING_EQUALS",
    'UNTERMINATED="oops',
  ].join("\n"));

  assert.equal(parsed.entries.length, 4);
  assert.deepEqual(
    parsed.entries.map((e) => [e.key, e.value, e.kind]),
    [
      ["NODE_ENV", "production", "env"],
      ["API_KEY", 'line1\nline2\t"quoted"', "secret"],
      ["RAW_TOKEN", "literal\\nno-escape", "secret"],
      ["PORT", "4000", "env"],
    ],
  );
  assert.equal(parsed.errors.length, 3);
  assert.deepEqual(parsed.errors.map((e) => e.line), [8, 9, 10]);
});

test("extractVaultPlaceholders and usage hints", () => {
  assert.deepEqual(
    extractVaultPlaceholders(["curl", "-H", "Authorization: Bearer {{VAULT:API_TOKEN}}", "{{VAULT:BASE_URL}}/{{VAULT:API_TOKEN}}"]),
    ["API_TOKEN", "BASE_URL"],
  );
  assert.equal(formatVaultUsageHint("STRIPE_KEY"), "kairos vault run --keys STRIPE_KEY -- <command>");
});
