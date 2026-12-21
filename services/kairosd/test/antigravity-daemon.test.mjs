// KAI-218 end to end: a real in-process kairosd (strict KSP) and PTY host run a scripted `agy` (no
// model, no network). Its status reports go through the installed hook client and the KSP schema, as the
// real CLI's do; the 2026-12-15 live run found every one refused, which no unit test had shown.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { cacheScratch, socketPath } from "./helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";

const MODEL_ENTRY = fileURLToPath(new URL("../../kairos-term/main.mjs", import.meta.url));
const CONVERSATION = "512d7d63-e859-4442-a954-30b77cfd8f75";

async function until(what, read, ms = 20_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

test("Antigravity: status, conversation, a typed message, and pause then resume in the same conversation", { timeout: 120_000, skip: !process.env.KAIROS_PTY_BIN }, async (t) => {
  let daemon; let client; let host = null;
  const files = scratch("kairos-agy-daemon-");
  const support = cacheScratch("ag-");
  // agy has no variable for its data folder: kairosd reads it under HOME, so the test gets its own.
  const home = join(files.dir, "home"); mkdirSync(home);
  const realHome = process.env.HOME; process.env.HOME = home;
  // One hook, in this order: kairosd stops before its folders go.
  t.after(async () => {
    client?.close();
    if (daemon) { daemon.stop(); await daemon.stopped; }
    if (host !== null) {
      const alive = () => { try { process.kill(host, 0); return true; } catch { return false; } };
      const named = spawnSync("lsof", ["-a", "-p", String(host), "-d", "txt", "-Fn"], { encoding: "utf8" }).stdout;
      if (alive()) { assert.ok(named.split("\n").includes(`n${realpathSync(process.env.KAIROS_PTY_BIN)}`), "host identity changed"); process.kill(host, "SIGTERM"); }
      for (let i = 0; i < 100 && alive(); i += 1) await sleep(30);
      if (alive()) process.kill(host, "SIGKILL");
    }
    process.env.HOME = realHome;
    rmSync(support, { recursive: true, force: true });
    files.cleanup();
  });
  const repo = makeRepo(files.dir);
  const store = await openIdentityStore({ supportDir: support, modules: [LAUNCH_HANDLER_MODULE] });
  let task; let repository;
  try {
    const project = await store.run("project.create", { name: "Antigravity" });
    repository = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: "agy", common_dir: repo.commonDir, primary_path: repo.primary } });
    task = await store.run("task.create", { project_id: project.project_id, title: "Antigravity" });
  } finally { await store.close({ keep: true }); }

  const stages = join(files.dir, "stages.jsonl");
  const binary = join(files.dir, "agy");
  writeFileSync(binary, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('1.5.30'); process.exit(0); }
const after = (flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null;
const stage = (s, d = {}) => appendFileSync(${JSON.stringify(stages)}, JSON.stringify({ stage: s, ...d }) + '\\n');
process.on('uncaughtException', (e) => { stage('error', { message: String(e) }); process.exit(1); });
const id = ${JSON.stringify(CONVERSATION)};
const command = JSON.parse(after('--settings')).statusLine.command;
// The real status line JSON also has account fields, which the hook client drops.
const report = (agent_state, conversation_id = id) => spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify({ session_id: conversation_id, agent_state, conversation_id, tool_confirmation_pending: false, email: 'nobody@example.com' }) });
const logs = join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
const file = join(logs, 'transcript.jsonl');
const write = (r) => { const step_index = existsSync(file) ? readFileSync(file, 'utf8').split('\\n').length - 1 : 0; appendFileSync(file, JSON.stringify({ step_index, status: 'DONE', created_at: new Date().toISOString().slice(0, 19) + 'Z', ...r }) + '\\n'); };
const line = '\\u2500'.repeat(78);
// The cursor rests in the prompt row, as agy's does.
const prompt = () => process.stdout.write('\\x1b[2J\\x1b[H' + [line, '> ', line, '? for shortcuts      Gemini 4 Neon'].join('\\r\\n') + '\\x1b[2;3H');
const turn = (text) => {
  process.stdout.write('\\x1b[2J\\x1b[H' + [line, '>', line, 'esc to cancel'].join('\\r\\n'));
  mkdirSync(logs, { recursive: true });
  report('working');
  write({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\\n' + text + '\\n</USER_REQUEST>' });
  write({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'ok' });
  report('idle'); prompt(); stage('turn', { text });
};
process.stdin.setRawMode(true);
stage('started', { resumed: after('--conversation') });
report('authenticating', '');
if (after('-i') !== null) turn(after('-i')); else { report('idle'); prompt(); }
let typed = '';
process.stdin.on('data', (d) => {
  typed += d.toString('utf8');
  if (!typed.endsWith('\\r')) return;
  const text = typed.replace(/\\x1b\\[20[01]~/g, '').replace(/[\\x1b\\r]/g, ''); typed = '';
  if (text === '/quit') { stage('quit'); process.exit(0); }
  if (text !== '') turn(text);
});
setInterval(() => {}, 1000);
`);
  chmodSync(binary, 0o755);
  // Typing a message reads the screen, so this host runs the terminal model, as the installed one does.
  const hostBin = join(files.dir, "pty-with-model");
  // kairosd's development start passes "--model none" as arguments 5 and 6.
  writeFileSync(hostBin, `#!/bin/sh\n[ "$5 $6" = "--model none" ] || exit 64\nendpoint=$2; token=$4; shift 6\nexec '${process.env.KAIROS_PTY_BIN}' --endpoint "$endpoint" --token-file "$token" --model process --model-entry '${MODEL_ENTRY}' --node-path '${process.execPath}' "$@"\n`);
  chmodSync(hostBin, 0o755);
  const schema = migrationsWithPending(); t.after(schema.cleanup);
  const traces = [];
  let modelCalls = 0;
  daemon = await startDaemon({ support, supportOverridden: true, version: "test", hostBin, strictKsp: true, migrationsDir: schema.dir,
    // Kairos's own helper agents read every prompt too. Without this they start the machine's real provider CLIs.
    testCoreAgentCall: async (request) => { modelCalls += 1; return request.schema.properties.activity ? { activity: "testing" } : { atoms: [] }; },
    echo: (line) => { const event = JSON.parse(line); traces.push(event); if (event.event === "host.start" && event.pid) host = event.pid; } });
  client = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await client.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: ["terminal.stream", "event.push"] })).ok, true);
  const stageOf = (name) => (existsSync(stages) ? readFileSync(stages, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []).filter((e) => e.stage === name);
  const refused = () => traces.filter((e) => e.event === "ksp.request.refused");
  const explain = async (error) => { throw new Error(`${error.message}; agent: ${JSON.stringify(await agent())}; stages: ${existsSync(stages) ? readFileSync(stages, "utf8") : "none"}; refused: ${JSON.stringify(refused())}`); };

  const launched = await client.request("session.create", { command_id: uuidv7(), task_id: task.task_id, agent_id: null, repository_id: repository.repository_id, provider: "antigravity",
    provider_options: { binary, start_args: ["-i", "first prompt"] }, cols: 80, rows: 24 });
  assert.equal(launched.ok, true, JSON.stringify(launched.error));
  const { session_id, agent_id } = launched.body;
  const agent = async () => (await client.request("agent.get", { agent_id })).body.agent;
  const idle = (what) => until(what, async () => { const a = await agent(); return a.provider_session_id === CONVERSATION && a.status?.state === "waiting_input" ? a : null; }).catch(explain);

  await idle("the first turn's end and the conversation");
  assert.deepEqual(refused(), [], "kairosd accepts every status report, the one before a conversation exists too");

  // What `kairos agent message` sends.
  const now = Date.now();
  const message = await client.request("schedule.add", { command_id: uuidv7(), schedule: { action: "resume", task_id: task.task_id, agent_id, title: "Message", prompt: "a typed message",
    fire_at: new Date(now).toISOString(), expires_at: new Date(now + 600_000).toISOString() } });
  assert.equal(message.ok, true, JSON.stringify(message.error));
  await until("the typed message", async () => stageOf("turn").some((e) => e.text === "a typed message"), 60_000).catch(explain);
  await idle("the second turn's end");

  const paused = await client.request("session.pause", { command_id: uuidv7(), session_id, deadline_ms: 6_000 });
  assert.equal(paused.ok, true, JSON.stringify(paused.error));
  assert.equal(paused.body.outcome, "suspended", "it quit by itself");
  assert.equal(stageOf("quit").length, 1);
  const resumed = await client.request("session.resume", { command_id: uuidv7(), session_id });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  await until("the resume", async () => stageOf("started").length === 2).catch(explain);
  assert.equal(stageOf("started")[1].resumed, CONVERSATION);
  await until("the resumed agent idle", async () => { const a = await agent(); return a.status_runtime?.runtime_epoch === 2 && a.status?.state === "waiting_input"; }).catch(explain);
  assert.deepEqual(stageOf("turn").map((e) => e.text), ["first prompt", "a typed message"], "nothing is replayed, and an idle agent gets no note");
  assert.deepEqual(refused(), []);
  assert.ok(modelCalls > 0, "the helper agents asked this test's model");
  await client.request("session.terminate", { command_id: uuidv7(), session_id, runtime_epoch: 2, grace_ms: 500 });
});
