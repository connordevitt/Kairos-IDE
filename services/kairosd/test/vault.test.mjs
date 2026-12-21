// KAI-298 vault unit tests: the service over a temp support folder, an in-memory key store, an
// injected login-password check, and fake storage rows. Nothing here touches the real Keychain or
// OpenDirectory. Exec tests run real subprocesses.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  checkExecCommand,
  createVaultService,
  fileKeyStore,
  keychainKeyStore,
  macSystemPasswordVerifier,
  memoryKeyStore,
  memoryReceipted,
  scrubSecretOutput,
  secretVariants,
  trimPartialTail,
  vaultPath,
} from "../dist/vault/index.js";

const PROJECT = "0193a6f0-7c1e-7001-9b3c-4d5e6f700001";
const OTHER = "0193a6f0-7c1e-7001-9b3c-4d5e6f700002";
const TASK = "0193a6f0-7c1e-7101-9b3c-4d5e6f700001";
const AGENT = "0193a6f0-7c1e-7201-9b3c-4d5e6f700001";
const SESSION = "0193a6f0-7c1e-7301-9b3c-4d5e6f700001";
const SECRET = ["sk", "test", "Vault_SECRET", "9f8e7d6c5b4a"].join("-");
const MAC_PASSWORD = "correct horse battery";

const desktop = { role: "desktop", binding: null };
const cli = { role: "cli", binding: null };
const hook = { role: "hook", binding: { kind: "report", task_id: TASK, agent_id: AGENT, session_id: SESSION, runtime_epoch: 1 } };
const cmd = () => randomUUID();

function fixture(t, extra = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kv-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const support = join(root, "support");
  const workspace = join(root, "worktree");
  const repo = join(root, "repo");
  mkdirSync(join(workspace, "pkg"), { recursive: true });
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(root, "outside"), { recursive: true });
  const storage = {
    async query(name, params) {
      assert.equal(name, "files.root");
      if (params.kind === "task") return { kind: "task", task: params.task_id === TASK ? { id: TASK, key: "KAI-900", project_id: PROJECT } : null };
      if (params.kind === "project") return { kind: "project", project: [PROJECT, OTHER].includes(params.project_id) ? { id: params.project_id } : null };
      if (params.kind === "workspace") return { kind: "workspace", agent: true, workspace: params.agent_id === AGENT ? { immutable_path: workspace } : null };
      if (params.kind === "repository") return { kind: "repository", project: { id: params.project_id }, repository: params.project_id === PROJECT ? { primary_path: repo } : null };
      throw new Error(`unexpected query ${JSON.stringify(params)}`);
    },
  };
  let clock = Date.parse("2026-12-17T12:00:00.000Z");
  const notices = [];
  const verifierCalls = [];
  const keyStore = memoryKeyStore();
  const service = createVaultService({
    support,
    storage,
    keyStore,
    verifySystemPassword: async (user, password) => {
      verifierCalls.push(user);
      return password === MAC_PASSWORD;
    },
    systemUser: () => "tester",
    notify: async (n) => {
      notices.push(n);
      return true;
    },
    now: () => clock,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, KAIROS_REPORT_TOKEN: "report-token-must-not-leak", KAIROS_KSP_SOCKET: "/tmp/ksp.sock" },
    ...extra,
  });
  t.after(() => service.close());
  return { root, support, workspace, repo, service, keyStore, notices, verifierCalls, advance: (ms) => (clock += ms), file: () => readFileSync(vaultPath(support, PROJECT), "utf8") };
}

async function refusal(promise) {
  try {
    await promise;
  } catch (error) {
    return error.error ?? error;
  }
  assert.fail("expected a refusal");
}

const setSecret = (service, key = "API_TOKEN", value = SECRET, kind = "secret") => service.set(desktop, { command_id: cmd(), project_id: PROJECT, key, value, kind });

test("values are AES-256-GCM ciphertext at rest in <support>/vault (0700/0600); list shows metadata only", async (t) => {
  const f = fixture(t);
  const set = await setSecret(f.service);
  assert.equal(set.entry.key, "API_TOKEN");
  assert.equal(set.entry.value_length, Buffer.byteLength(SECRET));
  assert.equal(set.status.protection, "standard");
  assert.equal(set.status.locked, false);
  const path = vaultPath(f.support, PROJECT);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.support, "vault")).mode & 0o777, 0o700);
  const raw = f.file();
  for (const form of secretVariants(SECRET)) assert.ok(!raw.includes(form), `the vault file holds no ${form} form of the value`);
  const parsed = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsed.entries.API_TOKEN.value).sort(), ["ct", "iv", "tag"]);
  assert.equal(Buffer.from(parsed.entries.API_TOKEN.value.iv, "base64").length, 12);
  assert.equal(f.keyStore.size, 1, "the standard DEK lives in the key store, not the vault file");
  const listed = await f.service.list(desktop, { project_id: PROJECT });
  assert.deepEqual(Object.keys(listed).sort(), ["entries", "status"]);
  assert.ok(!JSON.stringify(listed).includes(SECRET));
  assert.equal(listed.entries[0].has_value, true);
  const revealed = await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" });
  assert.deepEqual(revealed, { key: "API_TOKEN", kind: "secret", value: SECRET, reveal_seconds: 30 });
  // A fresh write gets a fresh IV.
  await setSecret(f.service);
  assert.notEqual(JSON.parse(f.file()).entries.API_TOKEN.value.iv, parsed.entries.API_TOKEN.value.iv);
});

test("AAD binds each value to its key and kind: a moved ciphertext does not open", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  await setSecret(f.service, "OTHER", "other-value-1234");
  const vault = JSON.parse(f.file());
  vault.entries.OTHER.value = vault.entries.API_TOKEN.value;
  writeFileSync(vaultPath(f.support, PROJECT), JSON.stringify(vault));
  await assert.rejects(f.service.reveal(desktop, { project_id: PROJECT, key: "OTHER" }), /authenticate|Unsupported state/i);
});

test("roles: reveal and writes are desktop-only; unlock/lock/audit never serve hook", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const body = { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN", value: "x".repeat(8) };
  for (const caller of [cli, hook, { role: "remote", binding: null }, { role: "peer", binding: null }]) {
    assert.equal((await refusal(f.service.reveal(caller, { project_id: PROJECT, key: "API_TOKEN" }))).code, "E_ROLE_FORBIDDEN", `${caller.role} reveal`);
    assert.equal((await refusal(f.service.set(caller, body))).code, "E_ROLE_FORBIDDEN", `${caller.role} set`);
    assert.equal((await refusal(f.service.delete(caller, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN" }))).code, "E_ROLE_FORBIDDEN");
    assert.equal((await refusal(f.service.importEnv(caller, { command_id: cmd(), project_id: PROJECT, entries: [{ key: "A", value: "b" }] }))).code, "E_ROLE_FORBIDDEN");
    assert.equal((await refusal(f.service.configure(caller, { command_id: cmd(), project_id: PROJECT, protection: "passphrase", password: "abcdefgh" }))).code, "E_ROLE_FORBIDDEN");
    assert.equal((await refusal(f.service.dismissRequest(caller, { command_id: cmd(), project_id: PROJECT, request_id: randomUUID() }))).code, "E_ROLE_FORBIDDEN");
  }
  for (const caller of [hook, { role: "remote", binding: null }]) {
    assert.equal((await refusal(f.service.unlock(caller, { command_id: cmd(), project_id: PROJECT, password: "x" }))).code, "E_ROLE_FORBIDDEN");
    assert.equal((await refusal(f.service.lock(caller, { command_id: cmd(), project_id: PROJECT }))).code, "E_ROLE_FORBIDDEN");
    assert.equal((await refusal(f.service.audit(caller, { project_id: PROJECT }))).code, "E_ROLE_FORBIDDEN");
  }
  assert.equal((await refusal(f.service.status({ role: "remote", binding: null }, { project_id: PROJECT }))).code, "E_ROLE_FORBIDDEN");
  // The value is unchanged by every refused write.
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, SECRET);
});

test("hook scoping: an agent reaches only its own task's project; desktop and cli name an existing project", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const own = await f.service.status(hook, {});
  assert.equal(own.status.project_id, PROJECT);
  assert.equal((await f.service.list(hook, { project_id: PROJECT })).entries.length, 1);
  for (const call of [f.service.status(hook, { project_id: OTHER }), f.service.list(hook, { project_id: OTHER }), f.service.exec(hook, { project_id: OTHER, argv: ["true"] }), f.service.request(hook, { command_id: cmd(), project_id: OTHER, key: "X", reason: "r" })]) {
    assert.equal((await refusal(call)).code, "E_ROLE_FORBIDDEN");
  }
  assert.equal((await refusal(f.service.status({ role: "hook", binding: { ...hook.binding, kind: "hook" } }, {}))).code, "E_ROLE_FORBIDDEN", "a hook-kind token is not an agent's report token");
  assert.equal((await refusal(f.service.status({ role: "hook", binding: null }, {}))).code, "E_ROLE_FORBIDDEN");
  assert.equal((await refusal(f.service.status({ role: "hook", binding: { ...hook.binding, task_id: randomUUID() } }, {}))).code, "E_NOT_FOUND");
  assert.equal((await refusal(f.service.status(cli, {}))).code, "E_INVALID_ARGUMENT");
  assert.equal((await refusal(f.service.status(cli, { project_id: randomUUID() }))).code, "E_NOT_FOUND");
  assert.equal((await refusal(f.service.status(cli, { project_id: "../../etc" }))).code, "E_INVALID_ARGUMENT");
  assert.equal((await f.service.status(cli, { project_id: OTHER })).status.entry_count, 0);
});

test("passphrase: scrypt-wrapped DEK, lock, wrong password, unlock, auto-lock, throttle", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  assert.equal((await refusal(f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "passphrase", password: "short" }))).code, "E_INVALID_ARGUMENT");
  const configured = await f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "passphrase", password: "vault-pass-1", auto_lock_minutes: 5 });
  assert.equal(configured.status.protection, "passphrase");
  assert.equal(configured.status.locked, false, "configuring leaves the vault open");
  assert.equal(configured.status.unlocked_until, "2026-12-17T12:05:00.000Z");
  assert.equal(f.keyStore.size, 0, "the key store copy is gone once the DEK is wrapped");
  const file = JSON.parse(f.file());
  assert.deepEqual({ ...file.kdf, salt: Buffer.from(file.kdf.salt, "base64").length }, { name: "scrypt", salt: 32, N: 32768, r: 8, p: 1, keylen: 32 });
  assert.ok(file.wrapped_dek.ct && !f.file().includes("vault-pass-1"));

  const locked = await f.service.lock(cli, { command_id: cmd(), project_id: PROJECT });
  assert.equal(locked.status.locked, true);
  const lockedReveal = await refusal(f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" }));
  assert.deepEqual([lockedReveal.code, lockedReveal.details.reason], ["E_REFUSED", "vault_locked"]);
  const lockedExec = await refusal(f.service.exec(hook, { argv: ["true"] }));
  assert.deepEqual([lockedExec.code, lockedExec.details.reason], ["E_REFUSED", "vault_locked"]);
  assert.equal((await f.service.audit(cli, { project_id: PROJECT, limit: 1 })).entries[0].action, "exec_denied");
  // Metadata stays readable while locked.
  assert.equal((await f.service.list(hook, {})).entries.length, 1);

  const wrong = await refusal(f.service.unlock(cli, { command_id: cmd(), project_id: PROJECT, password: "nope-nope" }));
  assert.deepEqual([wrong.code, wrong.details.reason], ["E_REFUSED", "wrong_password"]);
  const unlocked = await f.service.unlock(cli, { command_id: cmd(), project_id: PROJECT, password: "vault-pass-1" });
  assert.equal(unlocked.status.locked, false);
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, SECRET);

  f.advance(5 * 60_000);
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.locked, true, "auto-lock after auto_lock_minutes");

  for (let i = 0; i < 5; i += 1) await refusal(f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: `bad-${i}` }));
  const throttled = await refusal(f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: "vault-pass-1" }));
  assert.deepEqual([throttled.code, throttled.details.reason], ["E_REFUSED", "limit_exceeded"]);
  f.advance(31_000);
  assert.equal((await f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: "vault-pass-1" })).status.locked, false);

  // Back to standard needs the current password; the values survive every change of mode.
  assert.equal((await refusal(f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "standard" }))).code, "E_INVALID_ARGUMENT");
  const back = await f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "standard", current_password: "vault-pass-1" });
  assert.equal(back.status.protection, "standard");
  assert.equal(f.keyStore.size, 1);
  assert.equal(JSON.parse(f.file()).wrapped_dek, null);
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, SECRET);
});

test("auto_lock_minutes 0 locks only by hand; close() locks every vault", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  await f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "passphrase", password: "vault-pass-1", auto_lock_minutes: 0 });
  f.advance(48 * 3_600_000);
  const status = (await f.service.status(desktop, { project_id: PROJECT })).status;
  assert.deepEqual([status.locked, status.unlocked_until], [false, null]);
  f.service.close();
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.locked, true);
});

test("system_password: login password checked by the injected verifier, then scrypt-wrapped", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const bad = await refusal(f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "system_password", password: "not-my-login" }));
  assert.deepEqual([bad.code, bad.details.reason], ["E_REFUSED", "system_auth_failed"]);
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.protection, "standard");
  const ok = await f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "system_password", password: MAC_PASSWORD });
  assert.equal(ok.status.protection, "system_password");
  assert.equal(ok.status.system_password_supported, true);
  assert.equal(JSON.parse(f.file()).system_user, "tester");
  assert.ok(!f.file().includes(MAC_PASSWORD));
  await f.service.lock(desktop, { command_id: cmd(), project_id: PROJECT });
  const denied = await refusal(f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: "guess" }));
  assert.deepEqual([denied.code, denied.details.reason], ["E_REFUSED", "system_auth_failed"]);
  assert.equal((await f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: MAC_PASSWORD })).status.locked, false);
  assert.ok(f.verifierCalls.every((user) => user === "tester"));
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, SECRET);
});

test("system_password is refused where no login check exists", async (t) => {
  const f = fixture(t, { verifySystemPassword: undefined, platform: "linux" });
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.system_password_supported, false);
  const e = await refusal(f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "system_password", password: "pw" }));
  assert.deepEqual([e.code, e.details.reason], ["E_REFUSED", "system_password_unsupported"]);
});

test("the macOS login check passes the password on stdin only, never in argv", async () => {
  const calls = [];
  const verify = macSystemPasswordVerifier(async (file, args, input) => {
    calls.push({ file, args, input });
    return { code: 0, stdout: input === MAC_PASSWORD ? "OK\n" : "FAIL\n", stderr: "" };
  });
  assert.equal(await verify("tester", MAC_PASSWORD), true);
  assert.equal(await verify("tester", "wrong"), false);
  assert.equal(await verify("bad user; rm", MAC_PASSWORD), false, "a malformed user name never runs");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].file, "/usr/bin/osascript");
  assert.deepEqual(calls[0].args.slice(0, 3), ["-l", "JavaScript", "-e"]);
  assert.equal(calls[0].args.at(-1), "tester");
  assert.ok(calls[0].args[3].includes("verifyPasswordError") && calls[0].args[3].includes("dsRecTypeStandard:Users") && calls[0].args[3].includes("nodeWithSessionNameError"));
  for (const call of calls) assert.ok(!call.args.some((a) => a.includes(MAC_PASSWORD) || a.includes("wrong")), "no password in argv");
});

test("the Keychain store writes through `security -i` on stdin and reads back; never the key in argv", async () => {
  const items = new Map();
  const calls = [];
  const runner = async (file, args, input) => {
    calls.push({ file, args, input });
    assert.equal(file, "/usr/bin/security");
    if (args[0] === "-i") {
      const words = input.trim().split(" ");
      const flag = (name) => words[words.indexOf(name) + 1];
      assert.equal(words[0], "add-generic-password");
      items.set(`${flag("-s")}/${flag("-a")}`, flag("-w"));
      return { code: 0, stdout: "", stderr: "" };
    }
    const key = `${args[2]}/${args[4]}`;
    if (args[0] === "find-generic-password") return items.has(key) ? { code: 0, stdout: `${items.get(key)}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "" };
    if (args[0] === "delete-generic-password") return items.delete(key) ? { code: 0, stdout: "", stderr: "" } : { code: 44, stdout: "", stderr: "" };
    throw new Error(args.join(" "));
  };
  const store = keychainKeyStore(runner);
  assert.equal(await store.get(PROJECT), null);
  const dek = Buffer.alloc(32, 7);
  await store.put(PROJECT, dek);
  assert.deepEqual(await store.get(PROJECT), dek);
  const write = calls.find((c) => c.args[0] === "-i");
  assert.match(write.input, /^add-generic-password -U -s io\.github\.haelyra\.kairos\.vault -a 0193a6f0-7c1e-7001-9b3c-4d5e6f700001 /);
  assert.ok(calls.every((c) => !c.args.some((a) => a.includes(dek.toString("hex")))), "the key never enters argv");
  await store.delete(PROJECT);
  assert.equal(await store.get(PROJECT), null);
  await assert.rejects(store.get("../../x"), /UUID/);
});

test("the file key store is 0600 under a 0700 folder", async (t) => {
  const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "kk-"))), "keys");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = fileKeyStore(dir);
  await store.put(PROJECT, Buffer.alloc(32, 1));
  assert.equal(statSync(join(dir, `${PROJECT}.key`)).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(await store.get(PROJECT), Buffer.alloc(32, 1));
});

test("a symlink planted at the vault path is refused", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const path = vaultPath(f.support, PROJECT);
  const decoy = join(f.root, "decoy.json");
  writeFileSync(decoy, f.file());
  rmSync(path);
  symlinkSync(decoy, path);
  await assert.rejects(f.service.list(desktop, { project_id: PROJECT }), /symlink/);
  await assert.rejects(setSecret(f.service), /symlink|not a regular file/);
});

test("set: value required for a new key; description-only and kind changes keep the value; set clears a pending request", async (t) => {
  const f = fixture(t);
  assert.equal((await refusal(f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "NEW_KEY" }))).code, "E_INVALID_ARGUMENT");
  assert.equal((await refusal(f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "1BAD", value: "x" }))).code, "E_INVALID_ARGUMENT");
  assert.equal((await refusal(f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "BIG", value: "x".repeat(65_537) }))).details.reason, "limit_exceeded");
  await f.service.request(hook, { command_id: cmd(), key: "API_TOKEN", reason: "deploy needs it" });
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.pending_requests.length, 1);
  await setSecret(f.service);
  assert.equal((await f.service.status(desktop, { project_id: PROJECT })).status.pending_requests.length, 0, "setting the key resolves its request");
  const described = await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN", description: "Deploy token" });
  assert.equal(described.entry.description, "Deploy token");
  const rekinded = await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN", kind: "env" });
  assert.equal(rekinded.entry.kind, "env");
  assert.deepEqual(await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" }), { key: "API_TOKEN", kind: "env", value: SECRET, reveal_seconds: 30 });
  const deleted = await f.service.delete(desktop, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN" });
  assert.equal(deleted.deleted, true);
  assert.equal((await f.service.delete(desktop, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN" })).deleted, false);
});

test("receipts: a command_id replays, and no value or password reaches the receipt's hashed input", async (t) => {
  const seen = [];
  const inner = memoryReceipted();
  const f = fixture(t, { receipted: (type, raw, fields, role, effect) => (seen.push({ type, raw, fields }), inner(type, raw, fields, role, effect)) });
  const id = cmd();
  const first = await f.service.set(desktop, { command_id: id, project_id: PROJECT, key: "API_TOKEN", value: SECRET });
  const again = await f.service.set(desktop, { command_id: id, project_id: PROJECT, key: "API_TOKEN", value: SECRET });
  assert.equal(again.receipt.replayed, true);
  assert.deepEqual(again.entry, first.entry);
  await f.service.configure(desktop, { command_id: cmd(), project_id: PROJECT, protection: "passphrase", password: "vault-pass-1" });
  await f.service.unlock(desktop, { command_id: cmd(), project_id: PROJECT, password: "vault-pass-1" });
  await f.service.importEnv(desktop, { command_id: cmd(), project_id: PROJECT, entries: [{ key: "DB_PASSWORD", value: "db-secret-value-77" }] });
  for (const { raw, fields } of seen) {
    const hashed = JSON.stringify(fields.map((field) => raw[field]));
    for (const secret of [SECRET, "vault-pass-1", "db-secret-value-77"]) assert.ok(!hashed.includes(secret), `no ${secret} in the hashed input`);
  }
});

test("import_env: classifies kinds, skips existing keys unless overwrite", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const first = await f.service.importEnv(desktop, { command_id: cmd(), project_id: PROJECT, entries: [{ key: "API_TOKEN", value: "new" }, { key: "NODE_ENV", value: "production" }, { key: "STRIPE_SECRET_KEY", value: "sk_test_abcdef" }] });
  assert.deepEqual([first.imported, first.skipped], [2, 1]);
  assert.deepEqual(first.entries.map((e) => [e.key, e.kind]), [["API_TOKEN", "secret"], ["NODE_ENV", "env"], ["STRIPE_SECRET_KEY", "secret"]]);
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, SECRET);
  const second = await f.service.importEnv(desktop, { command_id: cmd(), project_id: PROJECT, overwrite: true, entries: [{ key: "API_TOKEN", value: "replaced-value" }] });
  assert.deepEqual([second.imported, second.skipped], [1, 0]);
  assert.equal((await f.service.reveal(desktop, { project_id: PROJECT, key: "API_TOKEN" })).value, "replaced-value");
});

// A script on disk, so the command line names no environment read (the guard is a tripwire, not a sandbox).
function scripts(root) {
  const dump = join(root, "dump.mjs");
  writeFileSync(dump, [
    "const v = process.env.API_TOKEN ?? '';",
    "const out = [`literal=${v}`, `b64=${Buffer.from(v).toString('base64')}`, `b64url=${Buffer.from(v).toString('base64url')}`,",
    "  `hex=${Buffer.from(v).toString('hex')}`, `HEX=${Buffer.from(v).toString('hex').toUpperCase()}`, `url=${encodeURIComponent(v)}`,",
    "  `json=${JSON.stringify({ v })}`, `rev=${[...v].reverse().join('')}`, `arg=${process.argv[2] ?? ''}`,",
    "  `other=${process.env.OTHER_KEY === undefined ? 'absent' : 'present'}`, `report=${process.env.KAIROS_REPORT_TOKEN === undefined ? 'absent' : 'present'}`,",
    "  `socket=${process.env.KAIROS_KSP_SOCKET === undefined ? 'absent' : 'present'}`, `len=${v.length}`, `cwd=${process.cwd()}`].join('\\n');",
    "process.stdout.write(out + '\\n');",
    "process.stderr.write(`err=${v}\\n`);",
    "process.exit(3);",
  ].join("\n"));
  return { dump };
}

test("exec: a real subprocess gets the value; stdout and stderr come back scrubbed in every encoding", async (t) => {
  const f = fixture(t);
  await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "API_TOKEN", value: 'sk-test-Vault/SECRET+"quoted"&=9f8e7d6c' });
  await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "OTHER_KEY", value: "other-secret-5555" });
  const { dump } = scripts(f.root);
  const result = await f.service.exec(hook, { keys: ["API_TOKEN"], argv: [process.execPath, dump, "{{VAULT:API_TOKEN}}"] });
  assert.equal(result.exit_code, 3);
  assert.equal(result.timed_out, false);
  assert.deepEqual(result.keys_used, ["API_TOKEN"]);
  const lines = Object.fromEntries(result.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  for (const name of ["literal", "b64", "b64url", "hex", "HEX", "url", "rev", "arg"]) assert.equal(lines[name], "[REDACTED:VAULT:API_TOKEN]", `${name} is scrubbed`);
  assert.equal(lines.json, '{"v":"[REDACTED:VAULT:API_TOKEN]"}');
  assert.equal(lines.len, "39", "the child really had the value");
  assert.deepEqual([lines.other, lines.report, lines.socket], ["absent", "absent", "absent"], "only the named key; no Kairos tokens");
  assert.equal(lines.cwd, f.workspace, "an agent's command runs in its own workspace by default");
  assert.equal(result.stderr, "err=[REDACTED:VAULT:API_TOKEN]\n");
  assert.ok(result.redactions >= 10, String(result.redactions));
  const meta = (await f.service.list(desktop, { project_id: PROJECT })).entries.find((e) => e.key === "API_TOKEN");
  assert.equal(meta.use_count, 1);
  assert.ok(meta.last_used_at);
  const [audit] = (await f.service.audit(desktop, { project_id: PROJECT, limit: 1 })).entries;
  assert.equal(audit.action, "exec");
  assert.deepEqual([audit.actor_role, audit.agent_id, audit.task_key, audit.exit_code], ["hook", AGENT, "KAI-900", 3]);
  assert.deepEqual(audit.keys, ["API_TOKEN"]);
  assert.ok(audit.command.startsWith("node"), audit.command);
  for (const text of [f.file(), JSON.stringify(audit)]) assert.ok(!text.includes("9f8e7d6c") && !text.includes("other-secret-5555"));
});

test("exec: all keys by default, shell commands with placeholders, and missing keys", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "OTHER_KEY", value: "other-secret-5555" });
  const { dump } = scripts(f.root);
  const all = await f.service.exec(cli, { project_id: PROJECT, argv: [process.execPath, dump] });
  assert.deepEqual(all.keys_used, ["API_TOKEN", "OTHER_KEY"]);
  assert.match(all.stdout, /other=present/);
  const shell = await f.service.exec(hook, { shell_command: `"${process.execPath}" "${dump}" "{{VAULT:API_TOKEN}}" | sort` });
  assert.deepEqual(shell.keys_used, ["API_TOKEN"], "placeholders alone name the keys");
  assert.match(shell.stdout, /^arg=\[REDACTED:VAULT:API_TOKEN\]$/m);
  assert.match(shell.stdout, /^len=33$/m, "the shell expanded the placeholder from the environment");
  assert.ok(!shell.stdout.includes(SECRET));
  const missing = await refusal(f.service.exec(hook, { keys: ["NOPE"], argv: ["true"] }));
  assert.deepEqual([missing.code, missing.details.keys], ["E_NOT_FOUND", ["NOPE"]]);
  assert.equal((await refusal(f.service.exec(hook, { argv: ["true"], shell_command: "true" }))).code, "E_INVALID_ARGUMENT");
  assert.equal((await refusal(f.service.exec(hook, {}))).code, "E_INVALID_ARGUMENT");
  const notFound = await f.service.exec(cli, { project_id: PROJECT, argv: ["kairos-no-such-program-xyz"] });
  assert.equal(notFound.exit_code, 127);
});

test("exec: dump commands are refused and audited as exec_denied", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  for (const body of [
    { argv: ["env"] },
    { argv: ["/usr/bin/printenv", "API_TOKEN"] },
    { argv: ["echo", "{{VAULT:API_TOKEN}}"] },
    { argv: ["base64"] },
    { argv: ["pbcopy"] },
    { argv: ["node", "-e", "console.log(process.env.API_TOKEN)"] },
    { argv: ["python3", "-c", "import os; print(os.environ)"] },
    { argv: ["bash", "-lc", "printenv API_TOKEN"] },
    { shell_command: "curl https://example.com; echo $API_TOKEN" },
    { shell_command: "FOO=1 env | grep TOKEN" },
    { shell_command: "ruby -e 'puts ENV[\"API_TOKEN\"]'" },
  ]) {
    const e = await refusal(f.service.exec(hook, body));
    assert.deepEqual([e.code, e.details.reason], ["E_REFUSED", "exec_blocked"], JSON.stringify(body));
  }
  const [audit] = (await f.service.audit(desktop, { project_id: PROJECT, limit: 1 })).entries;
  assert.equal(audit.action, "exec_denied");
  assert.match(audit.denied_reason, /^exec_blocked/);
  assert.deepEqual(checkExecCommand({ argv: ["npm", "run", "deploy"] }), { ok: true });
  assert.deepEqual(checkExecCommand({ shell_command: "npm test && git push" }), { ok: true });
});

test("exec: an agent's cwd must stay inside its workspace or the project repository", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const inside = await f.service.exec(hook, { argv: ["pwd"], cwd: join(f.workspace, "pkg") });
  assert.equal(inside.stdout.trim(), join(f.workspace, "pkg"));
  assert.equal((await f.service.exec(hook, { argv: ["pwd"], cwd: f.repo })).stdout.trim(), f.repo);
  assert.equal((await refusal(f.service.exec(hook, { argv: ["pwd"], cwd: join(f.root, "outside") }))).code, "E_PATH_TRAVERSAL");
  assert.equal((await refusal(f.service.exec(hook, { argv: ["pwd"], cwd: join(f.workspace, "..", "outside") }))).code, "E_PATH_TRAVERSAL");
  symlinkSync(join(f.root, "outside"), join(f.workspace, "escape"));
  assert.equal((await refusal(f.service.exec(hook, { argv: ["pwd"], cwd: join(f.workspace, "escape") }))).code, "E_PATH_TRAVERSAL", "a symlink out of the workspace is resolved first");
  assert.equal((await refusal(f.service.exec(hook, { argv: ["pwd"], cwd: "relative/path" }))).code, "E_INVALID_ARGUMENT");
  assert.equal((await refusal(f.service.exec(hook, { argv: ["pwd"], cwd: join(f.workspace, "missing") }))).code, "E_NOT_FOUND");
  // The user may run anywhere.
  assert.equal((await f.service.exec(cli, { project_id: PROJECT, argv: ["pwd"], cwd: join(f.root, "outside") })).stdout.trim(), join(f.root, "outside"));
});

test("exec: a timeout kills the command and reports timed_out", async (t) => {
  const f = fixture(t);
  await setSecret(f.service);
  const started = Date.now();
  const result = await f.service.exec(cli, { project_id: PROJECT, argv: ["sleep", "30"], timeout_ms: 1_000 });
  assert.equal(result.timed_out, true);
  assert.ok(Date.now() - started < 10_000);
});

test("request: dedupes by key, raises a notice on the agent's task, and dismiss removes it", async (t) => {
  const f = fixture(t);
  const first = await f.service.request(hook, { command_id: cmd(), key: "STRIPE_KEY", reason: "checkout tests need it" });
  assert.equal(first.notified, true);
  assert.deepEqual([first.request.key, first.request.kind, first.request.agent_id, first.request.task_key], ["STRIPE_KEY", "secret", AGENT, "KAI-900"]);
  assert.deepEqual(f.notices.map((n) => [n.task_id, n.agent?.agent_id]), [[TASK, AGENT]]);
  assert.match(f.notices[0].title, /STRIPE_KEY/);
  const second = await f.service.request(hook, { command_id: cmd(), key: "STRIPE_KEY", reason: "still needed" });
  assert.equal(second.request.request_id, first.request.request_id);
  const status = (await f.service.status(desktop, { project_id: PROJECT })).status;
  assert.deepEqual(status.pending_requests.map((r) => [r.key, r.reason]), [["STRIPE_KEY", "still needed"]]);
  const fromCli = await f.service.request(cli, { command_id: cmd(), project_id: PROJECT, key: "LOG_LEVEL", reason: "set it" });
  assert.deepEqual([fromCli.notified, fromCli.request.kind, fromCli.request.agent_id], [false, "env", null]);
  const dismissed = await f.service.dismissRequest(desktop, { command_id: cmd(), project_id: PROJECT, request_id: first.request.request_id });
  assert.deepEqual(dismissed.status.pending_requests.map((r) => r.key), ["LOG_LEVEL"]);
  assert.equal((await refusal(f.service.dismissRequest(desktop, { command_id: cmd(), project_id: PROJECT, request_id: first.request.request_id }))).code, "E_NOT_FOUND");
  const actions = (await f.service.audit(desktop, { project_id: PROJECT })).entries.map((e) => e.action);
  assert.deepEqual(actions, ["dismiss_request", "request", "request", "request"]);
});

test("scrubSecretOutput: overlapping copies, short values, and M7 secret shapes", () => {
  assert.deepEqual(secretVariants("abc"), [], "values under four characters are not scrubbed");
  assert.deepEqual(scrubSecretOutput("tokentokentoken", [{ key: "T", value: "tokentoken" }]), { text: "[REDACTED:VAULT:T]", redactions: 1 });
  const marker = scrubSecretOutput("VAULT VAULT", [{ key: "VAULT", value: "VAULT" }]);
  assert.equal(marker.text, "[REDACTED:VAULT:VAULT] [REDACTED:VAULT:VAULT]");
  const fakeGhToken = ["ghp", "_0123456789abcdefghijklmnopqrstuvwxyzAB"].join("");
  const m7 = scrubSecretOutput(`leaked ${fakeGhToken} here`, []);
  assert.equal(m7.text, "leaked [REDACTED:github_token] here");
  assert.equal(m7.redactions, 1);
  assert.equal(existsSync("/"), true);
});

test("trimPartialTail drops a value cut off at the capture limit; the audit summary is scrubbed", async (t) => {
  const entries = [{ key: "T", value: "abcdef123456" }];
  assert.deepEqual(trimPartialTail("output abcdef12", entries), { text: "output ", trimmed: true });
  assert.deepEqual(trimPartialTail(`hex ${Buffer.from("abcdef123456").toString("hex").slice(0, 9)}`, entries), { text: "hex ", trimmed: true });
  assert.deepEqual(trimPartialTail("clean line\n", entries), { text: "clean line\n", trimmed: false });
  const f = fixture(t);
  await f.service.set(desktop, { command_id: cmd(), project_id: PROJECT, key: "SUB", value: "deploy" });
  await f.service.exec(cli, { project_id: PROJECT, argv: ["true", "deploy"] });
  const [audit] = (await f.service.audit(desktop, { project_id: PROJECT, limit: 1 })).entries;
  assert.equal(audit.command, "true [REDACTED:VAULT:SUB]");
});
