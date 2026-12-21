// `kairos vault` (KAI-298) against a scripted kairosd: kairosd's own KspServer with the real KSP v1
// registry, so every request the CLI sends and every answer below is checked against
// vault.schema.json and messages.json (roles, hook tokens, strict sends). The vault handlers are
// stand-ins that record what they were asked; the real ones (encryption, scrubbing, the exec
// denylist) are kairosd's and are tested there.
//
// What this file pins down: no verb prints a value (get/reveal/show/read/export are refused before
// anything connects), list shows names only, run passes the child's output and exit code through,
// an agent's shell connects as hook and leaves project_id to kairosd, lock/unlock/audit refuse in
// an agent's shell and a QChat turn, and neither run nor unlock writes the CLI journal.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { HandlerRegistry, KspFailure, KspServer } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { VAULT_USAGE, execBody, execExitCode, listTable, refusalFor } from "../dist/vault.js";
import { parseArgs } from "../dist/args.js";
import { KAIROS_VAULT_LINE } from "@kairos/domain/development";

const PROJECT = "01a1f5b2-c013-768e-b0ba-f7a46c27e600";
const OTHER = "01a1f5b2-c013-768e-b0ba-f7a46c27e601";
const AGENT = "01a1f5b2-c013-768e-b0ba-f7a46c27e6aa";
const TASK = "01a1f5b2-c013-768e-b0ba-f7a46c27e6bb";
const REPORT_TOKEN = "vault-report-token";
const PASSWORD = "correct horse battery staple";
const SECRET_VALUE = "sk_live_SENTINEL_never_printed";
const AT = "2026-12-17T10:00:00.000Z";

const statusOf = (projectId, over = {}) => ({
  project_id: projectId, protection: "passphrase", locked: false, unlocked_until: null, auto_lock_minutes: 30,
  entry_count: 2, secret_count: 1, env_count: 1, system_password_supported: true, pending_requests: [], ...over,
});
const entries = [
  { key: "STRIPE_API_KEY", kind: "secret", description: "Stripe test key", has_value: true, value_length: SECRET_VALUE.length, created_at: AT, updated_at: AT, last_used_at: AT, use_count: 3 },
  { key: "NODE_ENV", kind: "env", description: "", has_value: true, value_length: 10, created_at: AT, updated_at: AT, last_used_at: null, use_count: 0 },
];
const fail = (code, message) => {
  throw new KspFailure(ksp.kspError(code, message));
};

async function startVaultFake(t) {
  const dir = mkdtempSync(join(tmpdir(), "kv-"));
  const support = join(dir, "s");
  mkdirSync(join(support, "run"), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  writeFileSync(join(support, "run", "ksp.token"), token, { mode: 0o600 });
  const socket = join(support, "run", "ksp.sock");
  const fake = { support, calls: [], locked: true, execAnswer: null };
  const record = (type) => (request, body) => fake.calls.push({ type, role: request.role, binding: request.binding, body });
  const projectFor = (request, body) => {
    if (request.role === "hook") {
      if (body.project_id !== undefined && body.project_id !== PROJECT) fail("E_NOT_FOUND", "a hook reaches its own project only");
      return PROJECT;
    }
    if (body.project_id === undefined) fail("E_NOT_FOUND", "project_id is required for this role");
    return body.project_id;
  };
  const handlers = new HandlerRegistry()
    .register("project.list", (request, body) => {
      record("project.list")(request, body);
      return { projects: [{ project_id: PROJECT, name: "Kairos", task_prefix: "KAI" }, { project_id: OTHER, name: "Side Project", task_prefix: "SIDE" }], next_cursor: null };
    })
    .register("vault.status", (request, body) => {
      record("vault.status")(request, body);
      return { status: statusOf(projectFor(request, body), { locked: fake.locked }) };
    })
    .register("vault.list", (request, body) => {
      record("vault.list")(request, body);
      const projectId = projectFor(request, body);
      return { status: statusOf(projectId), entries: entries.filter((e) => body.kind === undefined || e.kind === body.kind) };
    })
    .register("vault.exec", (request, body) => {
      record("vault.exec")(request, body);
      projectFor(request, body);
      return fake.execAnswer ?? { exit_code: 0, signal: null, timed_out: false, stdout: "ran ok\n", stderr: "", truncated: false, keys_used: body.keys ?? ["STRIPE_API_KEY", "NODE_ENV"], redactions: 0 };
    })
    .register("vault.request", (request, body) => {
      record("vault.request")(request, body);
      projectFor(request, body);
      return { request: { request_id: randomUUID(), key: body.key, kind: body.kind ?? "secret", reason: body.reason, agent_id: request.binding?.agent_id ?? null, task_key: request.binding ? "KAI-298" : null, requested_at: AT }, notified: true };
    })
    .register("vault.lock", (request, body) => {
      record("vault.lock")(request, body);
      fake.locked = true;
      return { status: statusOf(body.project_id, { locked: true }) };
    })
    .register("vault.unlock", (request, body) => {
      record("vault.unlock")(request, body);
      if (body.password !== PASSWORD) fail("E_NOT_FOUND", "wrong password");
      fake.locked = false;
      return { status: statusOf(body.project_id, { locked: false, unlocked_until: AT }) };
    })
    .register("vault.audit", (request, body) => {
      record("vault.audit")(request, body);
      return { entries: [{ id: randomUUID(), at: AT, action: "exec", actor_role: "hook", agent_id: AGENT, task_key: "KAI-298", keys: ["STRIPE_API_KEY"], command: "npm test", exit_code: 0, redactions: 2, denied_reason: null }] };
    });
  const server = new KspServer({
    registry: ksp.kspRegistry(),
    handlers,
    kspToken: token,
    daemonEpoch: 1,
    daemonState: () => "ready",
    hostLink: () => "attached",
    runtimeToken: (hash) => (hash === createHash("sha256").update(REPORT_TOKEN, "utf8").digest("hex") ? { kind: "report", task_id: TASK, agent_id: AGENT, session_id: randomUUID(), runtime_epoch: 1 } : null),
    onInput: () => {},
    onEvent: () => {},
    onClose: () => {},
    trace: () => {},
    strictSends: true,
  });
  const listener = createServer((s) => server.accept(s));
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(socket, resolve);
  });
  t.after(async () => {
    for (const c of server.connections) c.socket.destroy();
    await new Promise((resolve) => listener.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  fake.kairos = async (argv, { env = {}, stdin, cwd } = {}) => {
    let out = "";
    let err = "";
    // --support goes before `--`: after it, it would be the child's argument and reach the live kairosd.
    const dash = argv.indexOf("--");
    const withSupport = dash < 0 ? [...argv, "--support", fake.support] : [...argv.slice(0, dash), "--support", fake.support, ...argv.slice(dash)];
    const code = await run(withSupport, {
      io: { out: (s) => (out += s), err: (s) => (err += s) },
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
      ...(stdin ? { stdin } : {}),
      ...(cwd ? { cwd } : {}),
      sleep: () => Promise.resolve(),
    });
    return { code, out, err };
  };
  /** Every byte the CLI wrote under the support directory (the journal included), as text. */
  fake.written = () => {
    const dirOf = join(fake.support, "cli", "commands");
    return existsSync(dirOf) ? readdirSync(dirOf).map((f) => readFileSync(join(dirOf, f), "utf8")).join("\n") : "";
  };
  return fake;
}

const agentEnv = { KAIROS_REPORT_TOKEN: REPORT_TOKEN };
const args = (argv, value = ["project", "keys", "cwd", "timeout-ms", "sh"]) => parseArgs(argv, { value, boolean: ["all", "json"] });

test("usage lists the vault verbs and no verb that prints a value", () => {
  assert.ok(USAGE.includes(VAULT_USAGE));
  for (const verb of ["status", "list", "run", "request", "lock", "unlock", "audit"]) assert.match(VAULT_USAGE, new RegExp(`kairos vault ${verb}\\b`));
  for (const verb of ["get", "reveal", "show", "read", "export"]) assert.doesNotMatch(VAULT_USAGE, new RegExp(`kairos vault ${verb}\\b`));
  assert.doesNotMatch(VAULT_USAGE, /--password/, "the password never comes from a flag");
});

test("get, reveal, show, read and export are refused before anything connects, and say where values are", async (t) => {
  const fake = await startVaultFake(t);
  for (const verb of ["get", "reveal", "show", "read", "export", "GET"]) {
    const r = await fake.kairos(["vault", verb, "STRIPE_API_KEY"]);
    assert.equal(r.code, EXIT.refused, verb);
    assert.equal(r.out, "");
    assert.match(r.err, /No kairos command prints a vault value/);
    assert.match(r.err, /Project Review › Vault/);
    assert.match(r.err, /kairos vault run/);
    assert.ok(!r.err.includes(SECRET_VALUE));
  }
  for (const verb of ["set", "delete", "import"]) {
    const r = await fake.kairos(["vault", verb, "STRIPE_API_KEY"], { env: agentEnv });
    assert.equal(r.code, EXIT.refused, verb);
    assert.match(r.err, /only in the Kairos desktop app \(Project Review › Vault\)/);
  }
  assert.deepEqual(fake.calls, [], "kairosd was never asked");
  assert.equal(refusalFor("list"), null);
  const unknown = await fake.kairos(["vault", "frobnicate"]);
  assert.equal(unknown.code, EXIT.usage);
});

test("list in an agent's shell: hook role, no project_id, names only; --json carries metadata only", async (t) => {
  const fake = await startVaultFake(t);
  const r = await fake.kairos(["vault", "list"], { env: agentEnv });
  assert.equal(r.code, EXIT.ok, r.err);
  const [head, ...rows] = r.out.trimEnd().split("\n");
  assert.match(head, /^KEY\s+KIND\s+DESCRIPTION\s+USED\s+UPDATED$/);
  assert.match(rows[0], /^STRIPE_API_KEY\s+Secret\s+Stripe test key\s+3× 2026-12-17 10:00Z\s+2026-12-17 10:00Z$/);
  assert.match(rows[1], /^NODE_ENV\s+Env Var\s+-\s+never\s+/);
  assert.ok(!r.out.includes(SECRET_VALUE));
  const call = fake.calls.find((c) => c.type === "vault.list");
  assert.equal(call.role, "hook");
  assert.equal(call.binding.agent_id, AGENT);
  assert.equal(call.body.project_id, undefined, "kairosd binds the hook to its own project");

  const json = await fake.kairos(["vault", "list", "--kind", "secret", "--json"], { env: agentEnv });
  const parsed = JSON.parse(json.out);
  assert.deepEqual(parsed.entries.map((e) => e.key), ["STRIPE_API_KEY"]);
  assert.deepEqual(Object.keys(parsed.entries[0]).sort(), ["created_at", "description", "has_value", "key", "kind", "last_used_at", "updated_at", "use_count", "value_length"]);
  // A stray value in an answer would still not be printed.
  assert.ok(!listTable([{ ...entries[0], value: SECRET_VALUE }]).join("\n").includes(SECRET_VALUE));
  assert.equal((await fake.kairos(["vault", "list", "--kind", "password"], { env: agentEnv })).code, EXIT.usage);
});

test("outside an agent's shell --project is required and resolves by id, task prefix, or name", async (t) => {
  const fake = await startVaultFake(t);
  const none = await fake.kairos(["vault", "status"]);
  assert.equal(none.code, EXIT.usage);
  assert.match(none.err, /--project <id\|name> is required outside an agent's tool shell/);
  for (const given of [OTHER, "SIDE", "side project"]) {
    fake.calls.length = 0;
    const r = await fake.kairos(["vault", "status", "--project", given]);
    assert.equal(r.code, EXIT.ok, r.err);
    const call = fake.calls.find((c) => c.type === "vault.status");
    assert.equal(call.role, "cli");
    assert.equal(call.body.project_id, OTHER, given);
    assert.match(r.out, /^project     01a1f5b2-c013-768e-b0ba-f7a46c27e601\nprotection  Vault Password\nstate       locked/);
  }
  assert.equal(fake.calls.filter((c) => c.type === "project.list").length, 1, "a UUID needs no project.list");
  const missing = await fake.kairos(["vault", "status", "--project", "Nope"]);
  assert.equal(missing.code, EXIT.usage);
  assert.match(missing.err, /no project "Nope"/);
});

test("run passes argv, keys, placeholders and cwd; prints the child's output and exits with its code", async (t) => {
  const fake = await startVaultFake(t);
  const r = await fake.kairos(["vault", "run", "--keys", "STRIPE_API_KEY,NODE_ENV", "--", "npm", "test", "--", "--help"], { env: agentEnv, cwd: "/work/tree" });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.equal(r.out, "ran ok\n", "a --help after -- belongs to the command, not to kairos");
  const call = fake.calls.at(-1);
  assert.equal(call.type, "vault.exec");
  assert.equal(call.role, "hook");
  assert.deepEqual(call.body, { keys: ["STRIPE_API_KEY", "NODE_ENV"], argv: ["npm", "test", "--", "--help"], cwd: "/work/tree" });

  await fake.kairos(["vault", "exec", "--sh", "curl -H \"Authorization: Bearer {{VAULT:STRIPE_API_KEY}}\" https://api.example.test", "--timeout-ms", "5000", "--cwd", "sub"], { env: agentEnv, cwd: "/work/tree" });
  assert.deepEqual(fake.calls.at(-1).body, { keys: ["STRIPE_API_KEY"], shell_command: "curl -H \"Authorization: Bearer {{VAULT:STRIPE_API_KEY}}\" https://api.example.test", cwd: "/work/tree/sub", timeout_ms: 5000 });

  await fake.kairos(["vault", "run", "--", "make", "deploy"], { env: agentEnv, cwd: "/w" });
  assert.equal(fake.calls.at(-1).body.all, true, "no key named: every key");
  assert.equal(fake.calls.at(-1).body.keys, undefined);

  fake.execAnswer = { exit_code: 7, signal: null, timed_out: false, stdout: "out [REDACTED]\n", stderr: "warn\n", truncated: true, keys_used: ["NODE_ENV"], redactions: 1 };
  const seven = await fake.kairos(["vault", "run", "--keys", "NODE_ENV", "--", "false"], { env: agentEnv });
  assert.equal(seven.code, 7);
  assert.equal(seven.out, "out [REDACTED]\n");
  assert.match(seven.err, /^warn\nkairos vault run: output cut at 1048576 bytes\n$/);

  fake.execAnswer = { exit_code: null, signal: "SIGKILL", timed_out: true, stdout: "", stderr: "", truncated: false, keys_used: [], redactions: 0 };
  assert.equal((await fake.kairos(["vault", "run", "--", "sleep", "999"], { env: agentEnv })).code, 124);
  fake.execAnswer = { ...fake.execAnswer, timed_out: false };
  const killed = await fake.kairos(["vault", "run", "--json", "--", "sleep", "999"], { env: agentEnv });
  assert.equal(killed.code, 1);
  assert.equal(JSON.parse(killed.out).signal, "SIGKILL");

  assert.equal(fake.written(), "", "vault.exec is a Query: nothing is journaled");
});

test("run argument errors are usage errors and send nothing", async (t) => {
  const fake = await startVaultFake(t);
  const cases = [
    [["vault", "run", "npm", "test"], /put the command after --/],
    [["vault", "run"], /needs the command after -- or in --sh/],
    [["vault", "run", "--sh", "ls", "--", "ls"], /not both/],
    [["vault", "run", "--all", "--keys", "A", "--", "ls"], /--keys or --all, not both/],
    [["vault", "run", "--keys", "1BAD", "--", "ls"], /not a vault key name: "1BAD"/],
    [["vault", "run", "--timeout-ms", "50", "--", "ls"], /--timeout-ms must be an integer from 1000 to 600000/],
  ];
  for (const [argv, message] of cases) {
    const r = await fake.kairos(argv, { env: agentEnv });
    assert.equal(r.code, EXIT.usage, argv.join(" "));
    assert.match(r.err, message);
  }
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(execBody(args(["--all", "--", "env"]), "/c"), { all: true, argv: ["env"], cwd: "/c" });
  assert.equal(execExitCode({ exit_code: 0, timed_out: false }), 0);
  assert.equal(execExitCode({ exit_code: -1, timed_out: false }), 1);
});

test("request files a receipted vault.request from an agent's shell; key and reason are checked first", async (t) => {
  const fake = await startVaultFake(t);
  const r = await fake.kairos(["vault", "request", "OPENAI_API_KEY", "--reason", "run the eval suite", "--kind", "secret"], { env: agentEnv });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, /^vault\.request done\n  requested   OPENAI_API_KEY \(secret\)\n  reason      run the eval suite\n  user        notified/);
  const call = fake.calls.at(-1);
  assert.equal(call.role, "hook");
  assert.equal(call.body.project_id, undefined);
  assert.deepEqual({ key: call.body.key, reason: call.body.reason, kind: call.body.kind }, { key: "OPENAI_API_KEY", reason: "run the eval suite", kind: "secret" });
  assert.match(call.body.command_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7/);

  const cli = await fake.kairos(["vault", "request", "SENTRY_DSN", "--reason", "errors", "--project", "KAI"]);
  assert.equal(cli.code, EXIT.ok, cli.err);
  assert.equal(fake.calls.at(-1).body.project_id, PROJECT);

  fake.calls.length = 0;
  assert.match((await fake.kairos(["vault", "request", "bad-key", "--reason", "x"], { env: agentEnv })).err, /not a vault key name/);
  assert.match((await fake.kairos(["vault", "request", "GOOD_KEY"], { env: agentEnv })).err, /--reason "<why you need it>" is required/);
  assert.deepEqual(fake.calls, []);
});

test("lock, unlock and audit refuse in an agent's shell and in a QChat turn", async (t) => {
  const fake = await startVaultFake(t);
  for (const verb of ["lock", "unlock", "audit"]) {
    for (const env of [agentEnv, { KAIROS_QCHAT_CHILD: "1" }]) {
      const r = await fake.kairos(["vault", verb, "--project", PROJECT], { env, stdin: Readable.from([`${PASSWORD}\n`]) });
      assert.equal(r.code, EXIT.usage, `${verb} ${Object.keys(env)}`);
      assert.match(r.err, /is for a person at a terminal/);
    }
  }
  assert.deepEqual(fake.calls, []);
  assert.equal((await fake.kairos(["vault", "unlock", "--project", PROJECT, "--password", PASSWORD])).code, EXIT.usage, "no --password flag");
});

test("unlock reads the password from stdin and never journals it; lock and audit work for a person", async (t) => {
  const fake = await startVaultFake(t);
  const r = await fake.kairos(["vault", "unlock", "--project", "Kairos"], { stdin: Readable.from([`${PASSWORD}\nignored second line\n`]) });
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, /^vault\.unlock done\n  project     01a1f5b2-c013-768e-b0ba-f7a46c27e600\n  protection  Vault Password\n  state       unlocked until 2026-12-17 10:00Z/);
  const call = fake.calls.find((c) => c.type === "vault.unlock");
  assert.equal(call.role, "cli");
  assert.equal(call.body.password, PASSWORD);
  assert.equal(call.body.project_id, PROJECT);
  assert.ok(!r.out.includes(PASSWORD) && !r.err.includes(PASSWORD));
  assert.ok(!fake.written().includes(PASSWORD), "the journal never holds the password");

  const again = await fake.kairos(["vault", "unlock", "--project", PROJECT], { stdin: Readable.from([]) });
  assert.equal(again.code, EXIT.ok);
  assert.equal(again.out, "The Vault is already unlocked.\n", "an unlocked Vault asks for nothing");

  const locked = await fake.kairos(["vault", "lock", "--project", PROJECT]);
  assert.equal(locked.code, EXIT.ok, locked.err);
  assert.match(locked.out, /^vault\.lock done\n/);
  const empty = await fake.kairos(["vault", "unlock", "--project", PROJECT], { stdin: Readable.from(["\n"]) });
  assert.equal(empty.code, EXIT.usage);
  assert.match(empty.err, /no password given; nothing was sent/);
  const wrong = await fake.kairos(["vault", "unlock", "--project", PROJECT], { stdin: Readable.from(["nope\n"]) });
  assert.equal(wrong.code, EXIT.refused);
  assert.ok(!wrong.err.includes("nope"));

  const audit = await fake.kairos(["vault", "audit", "--project", PROJECT, "--limit", "5"]);
  assert.equal(audit.code, EXIT.ok, audit.err);
  assert.match(audit.out, /^2026-12-17 10:00Z  exec\s+hook KAI-298 agent 01a1f5b2-c013-768e-b0ba-f7a46c27e6aa keys STRIPE_API_KEY `npm test` exit 0 redacted 2\n$/);
  assert.equal(fake.calls.at(-1).body.limit, 5);
});

test("the launch brief line teaches the vault verbs within its byte budget", () => {
  assert.ok(Buffer.byteLength(KAIROS_VAULT_LINE) <= 450);
  for (const usage of ["kairos vault list", "kairos vault run [--keys K1,K2] -- <cmd>", "kairos vault request <KEY>"]) assert.ok(KAIROS_VAULT_LINE.includes(usage), usage);
});
