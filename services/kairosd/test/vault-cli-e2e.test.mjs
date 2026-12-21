// KAI-298 end-to-end integration test: real compiled `apps/cli` binary against a real `kairosd`
// daemon over ksp.sock. Verifies desktop seeding, CLI status/list/run/request/lock/unlock/audit,
// agent (`KAIROS_REPORT_TOKEN`) confinement and blind secret execution, refusal of value-reading
// verbs, and zero secret/password leakage into the CLI journal or support directory.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const CLI_MAIN = join(REPO_ROOT, "apps/cli/dist/main.js");
const SECRET = ["kai298", "e2e", "secret", "value", "9f8e7d6c5b"].join("-");
const VAULT_PASS = "e2e-vault-passphrase-42";
const sha = (text) => createHash("sha256").update(text).digest("hex");

function runCli(args, { env = {}, cwd = REPO_ROOT, stdin = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_MAIN, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "", ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (stdin !== null) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

function allFilesUnder(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...allFilesUnder(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("KAI-298 e2e: real kairos vault CLI against real kairosd (desktop + cli + hook agent)", { timeout: 120_000 }, async (t) => {
  const support = tempSupport(t);
  const seedPath = join(dirname(support), "identity-seed.json");
  writeFileSync(seedPath, JSON.stringify({ version: 2, runtime_tokens: [] }));
  const proc = await startReady(t, support, ["--test-identity-seed", seedPath]);
  const sock = socketPath(support);

  // Create a minimal git repo for the project so the agent has a valid confined cwd.
  const repoDir = realpathSync(mkdtempSync(join(tmpdir(), "kai298-e2e-repo-")));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  execFileSync("git", ["-C", repoDir, "init", "-q"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "test@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  writeFileSync(join(repoDir, "README.md"), "# E2E\n");
  execFileSync("git", ["-C", repoDir, "add", "README.md"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);

  // Connect as desktop to set up project, repository, task, and vault entries.
  const desk = await ksp.KspClient.connect(sock, { strict: true, timeoutMs: 30_000 });
  t.after(() => desk.close());
  assert.equal((await desk.hello({ token: proc.token, role: "desktop", capabilities: [] })).ok, true);
  const ok = async (type, body) => {
    const r = await desk.request(type, body);
    assert.equal(r.ok, true, `${type}: ${JSON.stringify(r.error ?? r)}`);
    return r.body;
  };

  const proj = await ok("project.create", { command_id: uuidv7(), name: "E2E Vault App" });
  const projectId = proj.project_id;
  await ok("project.add_repository", { command_id: uuidv7(), project_id: projectId, path: repoDir });
  const task = await ok("task.create", { command_id: uuidv7(), project_id: projectId, title: "Vault E2E", key: "EVL-1" });
  const taskId = task.task_id ?? task.task?.task_id;

  // Register an agent report token bound to EVL-1.
  const reportToken = "ab".repeat(32);
  writeFileSync(
    seedPath,
    JSON.stringify({
      version: 2,
      runtime_tokens: [{ sha256: sha(reportToken), kind: "report", task_id: taskId, agent_id: uuidv7(), session_id: uuidv7(), runtime_epoch: 1 }],
    }),
  );

  // Desktop seeds one secret and one env var.
  await ok("vault.set", { command_id: uuidv7(), project_id: projectId, key: "DEPLOY_API_KEY", value: SECRET, kind: "secret", description: "Deploy API" });
  await ok("vault.set", { command_id: uuidv7(), project_id: projectId, key: "APP_ENV", value: "staging", kind: "env", description: "Environment" });

  const baseFlags = ["--support", support, "--socket", sock];
  const agentEnv = { KAIROS_REPORT_TOKEN: reportToken, KAIROS_KSP_SOCKET: sock };

  // 1. Agent refuses read/write verbs before connecting.
  for (const bad of ["get", "reveal", "export", "set"]) {
    const r = await runCli(["vault", bad, "DEPLOY_API_KEY", ...baseFlags], { env: agentEnv, cwd: repoDir });
    assert.equal(r.code, 3, `vault ${bad} must exit 3`);
    assert.ok(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET));
  }

  // 2. Agent lists metadata only (no --project needed, auto-scoped to its task's project).
  const listRes = await runCli(["vault", "list", "--json", ...baseFlags], { env: agentEnv, cwd: repoDir });
  assert.equal(listRes.code, 0, listRes.stderr);
  assert.ok(!listRes.stdout.includes(SECRET));
  const listJson = JSON.parse(listRes.stdout);
  assert.deepEqual(listJson.entries.map((e) => e.key), ["APP_ENV", "DEPLOY_API_KEY"]);

  // 3. Agent runs a real script using vault run (both env var + {{VAULT:...}} placeholder);
  // the child verifies the real secret hash, tries to print the secret & base64, and sees everything scrubbed.
  const scriptPath = join(repoDir, "use-secret.mjs");
  writeFileSync(
    scriptPath,
    [
      'import { createHash } from "node:crypto";',
      "const envVal = process.env.DEPLOY_API_KEY ?? '';",
      "const argVal = process.argv[2] ?? '';",
      "const same = envVal === argVal;",
      "const digest = createHash('sha256').update(envVal).digest('hex');",
      "const envDigest = createHash('sha256').update(process.env.APP_ENV ?? '').digest('hex');",
      "console.log(`same=${same} env=${process.env.APP_ENV} envSha=${envDigest} sha=${digest}`);",
      "console.log(`leak=${envVal}`);",
      "console.error(`b64=${Buffer.from(envVal).toString('base64')}`);",
    ].join("\n"),
  );
  const runRes = await runCli(
    ["vault", "run", ...baseFlags, "--", process.execPath, scriptPath, "{{VAULT:DEPLOY_API_KEY}}"],
    { env: agentEnv, cwd: repoDir },
  );
  assert.equal(runRes.code, 0, runRes.stderr);
  assert.ok(runRes.stdout.includes(`same=true env=undefined envSha=${sha("")} sha=${sha(SECRET)}`), `unexpected stdout (least-privilege): ${runRes.stdout}`);
  assert.ok(runRes.stdout.includes("leak=[REDACTED:VAULT:DEPLOY_API_KEY]"), `stdout not scrubbed: ${runRes.stdout}`);
  assert.ok(runRes.stderr.includes("b64=[REDACTED:VAULT:DEPLOY_API_KEY]"), `stderr not scrubbed: ${runRes.stderr}`);
  assert.ok(!runRes.stdout.includes(SECRET) && !runRes.stderr.includes(SECRET));

  // 3b. With --all, both DEPLOY_API_KEY and APP_ENV are injected into the child and scrubbed from output.
  const allRes = await runCli(
    ["vault", "run", "--all", ...baseFlags, "--", process.execPath, scriptPath, "{{VAULT:DEPLOY_API_KEY}}"],
    { env: agentEnv, cwd: repoDir },
  );
  assert.equal(allRes.code, 0, allRes.stderr);
  assert.ok(allRes.stdout.includes(`same=true env=[REDACTED:VAULT:APP_ENV] envSha=${sha("staging")} sha=${sha(SECRET)}`), `unexpected --all stdout: ${allRes.stdout}`);
  assert.ok(!allRes.stdout.includes(SECRET) && !allRes.stderr.includes(SECRET));

  // 4. Agent dump attempt is blocked.
  const dumpRes = await runCli(["vault", "run", ...baseFlags, "--", "printenv"], { env: agentEnv, cwd: repoDir });
  assert.notEqual(dumpRes.code, 0);
  assert.match(dumpRes.stderr, /refused|blocked|not allowed/i);

  // 5. Agent requests a missing key.
  const reqRes = await runCli(
    ["vault", "request", "STRIPE_WEBHOOK_SECRET", "--reason", "Verify webhook tests", ...baseFlags],
    { env: agentEnv, cwd: repoDir },
  );
  assert.equal(reqRes.code, 0, reqRes.stderr);
  assert.match(reqRes.stdout, /STRIPE_WEBHOOK_SECRET/);

  // 6. Agent cannot lock/unlock/audit.
  for (const verb of ["lock", "unlock", "audit"]) {
    const r = await runCli(["vault", verb, ...baseFlags], { env: agentEnv, cwd: repoDir });
    assert.equal(r.code, 2, `agent vault ${verb} must be refused as usage error`);
  }

  // 7. Desktop switches to passphrase encryption, locks; agent run fails; human CLI unlocks via stdin without journaling password.
  await ok("vault.configure", { command_id: uuidv7(), project_id: projectId, protection: "passphrase", password: VAULT_PASS, auto_lock_minutes: 30 });
  const lockRes = await runCli(["vault", "lock", "--project", "E2E Vault App", ...baseFlags], { cwd: repoDir });
  assert.equal(lockRes.code, 0, lockRes.stderr);

  const lockedRun = await runCli(["vault", "run", ...baseFlags, "--", process.execPath, "-e", "console.log('hi')"], { env: agentEnv, cwd: repoDir });
  assert.notEqual(lockedRun.code, 0);
  assert.match(lockedRun.stderr, /locked/i);

  const unlockRes = await runCli(["vault", "unlock", "--project", "E2E Vault App", ...baseFlags], { cwd: repoDir, stdin: `${VAULT_PASS}\n` });
  assert.equal(unlockRes.code, 0, unlockRes.stderr);
  assert.match(unlockRes.stdout, /unlocked/);

  const unlockedRun = await runCli(["vault", "run", "--keys", "APP_ENV", ...baseFlags, "--", process.execPath, "-e", "console.log('ok')"], { env: agentEnv, cwd: repoDir });
  assert.equal(unlockedRun.code, 0, unlockedRun.stderr);
  assert.equal(unlockedRun.stdout.trim(), "ok");

  // 8. Human CLI reads audit log; verify no secret or passphrase anywhere in stdout or on disk under <support>.
  const auditRes = await runCli(["vault", "audit", "--project", projectId, ...baseFlags], { cwd: repoDir });
  assert.equal(auditRes.code, 0, auditRes.stderr);
  assert.match(auditRes.stdout, /exec/);
  assert.match(auditRes.stdout, /exec_denied/);
  assert.match(auditRes.stdout, /unlock/);
  assert.ok(!auditRes.stdout.includes(SECRET) && !auditRes.stdout.includes(VAULT_PASS));

  for (const file of allFilesUnder(support)) {
    const raw = readFileSync(file);
    assert.ok(!raw.includes(Buffer.from(SECRET)), `secret leaked on disk: ${file}`);
    assert.ok(!raw.includes(Buffer.from(VAULT_PASS)), `vault password leaked on disk (e.g. CLI journal): ${file}`);
  }
});
