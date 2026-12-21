// KAI-298 vault through a real kairosd: the thirteen vault.* rows answer, values sit encrypted in
// <support>/vault (never in kairos.db, receipts, or the trace), --support keeps the key in a file
// (never the real Keychain), the registry and the service enforce roles, an agent's report token is
// confined to its own project, and vault.exec runs a real subprocess with scrubbed output.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const SECRET = ["sk", "live", "DaemonVault", "7c6b5a4f3e2d1c0b"].join("-");
const sha = (text) => createHash("sha256").update(text).digest("hex");

async function setup(t) {
  const support = tempSupport(t);
  const seedPath = join(dirname(support), "identity-seed.json");
  writeFileSync(seedPath, JSON.stringify({ version: 2, runtime_tokens: [] }));
  const proc = await startReady(t, support, ["--test-identity-seed", seedPath]);
  const connect = async (role, token) => {
    const c = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 30_000 });
    t.after(() => c.close());
    const hello = await c.hello({ token, role, capabilities: [] });
    assert.equal(hello.ok, true, JSON.stringify(hello.error));
    return c;
  };
  const desk = await connect("desktop", proc.token);
  const ok = async (c, type, body) => {
    const answer = await c.request(type, body);
    assert.equal(answer.ok, true, `${type}: ${JSON.stringify(answer.error ?? answer)}`);
    return answer.body;
  };
  const fail = async (c, type, body) => {
    const answer = await c.request(type, body);
    assert.equal(answer.ok, false, `${type} should be refused`);
    return answer.error;
  };
  const project = await ok(desk, "project.create", { command_id: uuidv7(), name: "Vault wire" });
  const other = await ok(desk, "project.create", { command_id: uuidv7(), name: "Someone else" });
  const task = await ok(desk, "task.create", { command_id: uuidv7(), project_id: project.project_id, title: "Deploy", key: "VLT-1" });
  const taskId = task.task_id ?? task.task?.task_id;
  // An agent's report token bound to VLT-1 (the test identity seed; read again when it changes).
  const report = "cd".repeat(32);
  const hookKind = "ef".repeat(32);
  const ids = { task_id: taskId, agent_id: uuidv7(), session_id: uuidv7(), runtime_epoch: 1 };
  writeFileSync(seedPath, JSON.stringify({ version: 2, runtime_tokens: [{ sha256: sha(report), kind: "report", ...ids }, { sha256: sha(hookKind), kind: "hook", ...ids }] }));
  return { support, proc, desk, connect, ok, fail, projectId: project.project_id, otherId: other.project_id, taskId, report, hookKind, ids };
}

test("KAI-298: the vault rows over KSP: encrypted at rest outside kairos.db, roles, hook scoping, and scrubbed exec", { timeout: 120_000 }, async (t) => {
  const f = await setup(t);
  const { desk, ok, fail, projectId } = f;

  // Desktop writes and reveals.
  const set = await ok(desk, "vault.set", { command_id: uuidv7(), project_id: projectId, key: "DEPLOY_TOKEN", value: SECRET, kind: "secret", description: "Deploy" });
  assert.equal(set.entry.key, "DEPLOY_TOKEN");
  await ok(desk, "vault.import_env", { command_id: uuidv7(), project_id: projectId, entries: [{ key: "NODE_ENV", value: "production" }] });
  const listed = await ok(desk, "vault.list", { project_id: projectId });
  assert.deepEqual(listed.entries.map((e) => [e.key, e.kind]), [["DEPLOY_TOKEN", "secret"], ["NODE_ENV", "env"]]);
  assert.ok(!JSON.stringify(listed).includes(SECRET));
  assert.equal((await ok(desk, "vault.reveal", { project_id: projectId, key: "DEPLOY_TOKEN" })).value, SECRET);

  // At rest: <support>/vault/<project>.vault.json (0600 in 0700), the key in a 0600 file because
  // --support is set (never the real Keychain), and no plaintext in the vault file or kairos.db.
  const vaultFile = join(f.support, "vault", `${projectId}.vault.json`);
  assert.equal(statSync(vaultFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(f.support, "vault")).mode & 0o777, 0o700);
  assert.equal(statSync(join(f.support, "vault", ".keys", `${projectId}.key`)).mode & 0o777, 0o600);
  assert.ok(!readFileSync(vaultFile, "utf8").includes(SECRET));
  assert.ok(!existsSync(join(f.support, "projects", projectId, "vault")), "nothing under projects/<id>");

  // The CLI never reveals or writes; the registry refuses before the handler.
  const cli = await f.connect("cli", f.proc.token);
  for (const [type, body] of [
    ["vault.reveal", { project_id: projectId, key: "DEPLOY_TOKEN" }],
    ["vault.set", { command_id: uuidv7(), project_id: projectId, key: "X", value: "y" }],
    ["vault.delete", { command_id: uuidv7(), project_id: projectId, key: "DEPLOY_TOKEN" }],
    ["vault.configure", { command_id: uuidv7(), project_id: projectId, protection: "standard" }],
  ]) assert.equal((await fail(cli, type, body)).code, "E_ROLE_FORBIDDEN", type);
  assert.equal((await ok(cli, "vault.status", { project_id: projectId })).status.entry_count, 2);
  assert.equal((await fail(cli, "vault.status", { project_id: randomUUID() })).code, "E_NOT_FOUND");

  // The CLI runs a real command with the value injected; its output comes back scrubbed.
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "kvd-")));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(scratch, "print.mjs");
  writeFileSync(script, "const v = process.env.DEPLOY_TOKEN; console.log(v); console.log(Buffer.from(v).toString('base64')); console.log(Buffer.from(v).toString('hex')); console.error([...v].reverse().join('')); console.log(String(process.env.KAIROS_KSP_TOKEN ?? 'no-kairos-token'));\n");
  const ran = await ok(cli, "vault.exec", { project_id: projectId, keys: ["DEPLOY_TOKEN"], argv: [process.execPath, script], cwd: scratch });
  assert.equal(ran.exit_code, 0);
  assert.equal(ran.stdout, "[REDACTED:VAULT:DEPLOY_TOKEN]\n[REDACTED:VAULT:DEPLOY_TOKEN]\n[REDACTED:VAULT:DEPLOY_TOKEN]\nno-kairos-token\n");
  assert.equal(ran.stderr, "[REDACTED:VAULT:DEPLOY_TOKEN]\n");
  assert.equal(ran.redactions, 4);
  const blocked = await fail(cli, "vault.exec", { project_id: projectId, argv: ["printenv"] });
  assert.deepEqual([blocked.code, blocked.details.reason], ["E_REFUSED", "exec_blocked"]);

  // An agent's report token: its own project only, metadata and exec only.
  const agent = await f.connect("hook", f.report);
  const own = await ok(agent, "vault.status", {});
  assert.equal(own.status.project_id, projectId);
  assert.deepEqual((await ok(agent, "vault.list", {})).entries.map((e) => e.key), ["DEPLOY_TOKEN", "NODE_ENV"]);
  assert.equal((await fail(agent, "vault.list", { project_id: f.otherId })).code, "E_ROLE_FORBIDDEN");
  for (const [type, body] of [
    ["vault.reveal", { project_id: projectId, key: "DEPLOY_TOKEN" }],
    ["vault.set", { command_id: uuidv7(), project_id: projectId, key: "X", value: "y" }],
    ["vault.delete", { command_id: uuidv7(), project_id: projectId, key: "DEPLOY_TOKEN" }],
    ["vault.configure", { command_id: uuidv7(), project_id: projectId, protection: "standard" }],
    ["vault.import_env", { command_id: uuidv7(), project_id: projectId, entries: [{ key: "A", value: "b" }] }],
    ["vault.unlock", { command_id: uuidv7(), project_id: projectId, password: "x" }],
    ["vault.lock", { command_id: uuidv7(), project_id: projectId }],
    ["vault.audit", { project_id: projectId }],
    ["vault.dismiss_request", { command_id: uuidv7(), project_id: projectId, request_id: randomUUID() }],
  ]) assert.equal((await fail(agent, type, body)).code, "E_ROLE_FORBIDDEN", type);
  // This task's agent has no workspace and the project no repository: nowhere it may run.
  assert.equal((await fail(agent, "vault.exec", { argv: ["true"] })).code, "E_PATH_TRAVERSAL");
  assert.equal((await fail(agent, "vault.exec", { argv: ["true"], cwd: scratch })).code, "E_PATH_TRAVERSAL");
  // A hook-kind token (the provider hook's) is not an agent's report token.
  const hookOnly = await f.connect("hook", f.hookKind);
  assert.equal((await fail(hookOnly, "vault.status", {})).code, "E_RUNTIME_TOKEN");

  // vault.request from the agent: pending on the vault, and a notice on its task.
  const asked = await ok(agent, "vault.request", { command_id: uuidv7(), key: "STRIPE_KEY", reason: "checkout tests" });
  assert.equal(asked.request.task_key, "VLT-1");
  assert.equal(asked.request.agent_id, f.ids.agent_id);
  // The seeded agent has no agents row, so the notice falls back to a task-scoped one on VLT-1.
  assert.equal(asked.notified, true, f.proc.stderr().split("\n").filter((l) => l.includes("vault.")).join("\n"));
  assert.deepEqual((await ok(desk, "vault.status", { project_id: projectId })).status.pending_requests.map((r) => r.key), ["STRIPE_KEY"]);

  // Passphrase protection over the wire; the password never lands in the vault file.
  const configured = await ok(desk, "vault.configure", { command_id: uuidv7(), project_id: projectId, protection: "passphrase", password: "wire-pass-123", auto_lock_minutes: 10 });
  assert.equal(configured.status.protection, "passphrase");
  assert.ok(!existsSync(join(f.support, "vault", ".keys", `${projectId}.key`)), "the machine key is gone once the DEK is wrapped");
  await ok(cli, "vault.lock", { command_id: uuidv7(), project_id: projectId });
  const locked = await fail(agent, "vault.exec", { argv: ["true"] });
  assert.ok(locked.code === "E_PATH_TRAVERSAL" || (locked.code === "E_REFUSED" && locked.details.reason === "vault_locked"));
  const cliLocked = await fail(cli, "vault.exec", { project_id: projectId, argv: ["true"], cwd: scratch });
  assert.deepEqual([cliLocked.code, cliLocked.details.reason], ["E_REFUSED", "vault_locked"]);
  const wrong = await fail(cli, "vault.unlock", { command_id: uuidv7(), project_id: projectId, password: "not-it" });
  assert.deepEqual([wrong.code, wrong.details.reason], ["E_REFUSED", "wrong_password"]);
  assert.equal((await ok(cli, "vault.unlock", { command_id: uuidv7(), project_id: projectId, password: "wire-pass-123" })).status.locked, false);
  assert.equal((await ok(desk, "vault.reveal", { project_id: projectId, key: "DEPLOY_TOKEN" })).value, SECRET);

  const audit = await ok(cli, "vault.audit", { project_id: projectId, limit: 200 });
  assert.ok(audit.entries.some((e) => e.action === "exec" && e.actor_role === "cli"));
  assert.ok(audit.entries.some((e) => e.action === "request" && e.actor_role === "hook" && e.agent_id === f.ids.agent_id));

  for (const c of [desk, cli, agent]) assert.deepEqual(c.violations ?? [], [], "every answer matched its schema");

  // Plaintext secrets and passwords reach no file under the support folder but the 0600 key files
  // (gone here) and nowhere in kairos.db (receipts included) or the daemon's trace.
  const leaks = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) walk(path);
      else if (name.isFile()) {
        const bytes = readFileSync(path);
        for (const needle of [SECRET, "wire-pass-123", Buffer.from(SECRET).toString("base64")]) if (bytes.includes(Buffer.from(needle))) leaks.push(`${path}: ${needle.slice(0, 6)}…`);
      }
    }
  };
  walk(f.support);
  assert.deepEqual(leaks, []);
  assert.ok(!f.proc.stderr().includes(SECRET) && !f.proc.stderr().includes("wire-pass-123"), "nothing in the trace");
});

// M4-C2 for the vault rows alone: the full sweep in ksp-protocol.test.mjs stops at its first
// failing row, so the vault fixtures get their own pass here.
test("KAI-298: every vault request fixture passes kairosd's validator, every invalid one is E_SCHEMA, and every answer matches its schema", { timeout: 120_000 }, async (t) => {
  const f = await setup(t);
  const { valid, invalid } = ksp.loadFixtures();
  const vaultOnly = (fixture) => fixture.direction === "request" && fixture.type.startsWith("vault.");
  const loose = await ksp.KspClient.connect(socketPath(f.support), { strict: false, timeoutMs: 30_000 });
  t.after(() => loose.close());
  assert.equal((await loose.hello({ token: f.proc.token, role: "desktop", capabilities: [] })).ok, true);
  let accepted = 0;
  for (const fixture of valid.filter(vaultOnly)) {
    const res = await f.desk.request(fixture.type, fixture.body);
    assert.notEqual(res.error?.code, "E_SCHEMA", `${fixture.file}: ${JSON.stringify(res.error)}`);
    accepted += 1;
  }
  let refused = 0;
  for (const fixture of invalid.filter(vaultOnly)) {
    const res = await loose.request(fixture.type, fixture.body);
    assert.equal(res.error?.code, "E_SCHEMA", `${fixture.file}: ${JSON.stringify(res)}`);
    assert.deepEqual(res.error.details, { pointer: fixture.expect.pointer, keyword: fixture.expect.keyword }, fixture.file);
    refused += 1;
  }
  assert.ok(accepted >= 13 && refused >= 13, `${accepted} valid, ${refused} invalid`);
  assert.deepEqual(f.desk.violations ?? [], []);
});
