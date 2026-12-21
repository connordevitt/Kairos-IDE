// KAI-046 check 4: the black-box gate spec for the launch pipeline (outline 1.7,
// master plan P1/M9) and the CLI receipts surface (1.10, M4 section 7.3), written
// before those lanes build on this daemon. Every gate runs over KSP against a real
// kairosd plus the scripted fake host in fixtures/gate-host.mjs; the host appends
// every mutating request to GATE_HOST_LOG, so "no duplicate effect" is proven from
// the host's own record, not from daemon output. The prose spec these tests pin is
// docs/gates-1.7-1.10-black-box-spec.md.
import { localComputerName } from "../dist/launch-devices.js";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { uuidv7 } from "@kairos/storage";
import { client, socketPath, startReady, tempSupport, trackHost } from "./helpers.mjs";

const GATE_HOST = fileURLToPath(new URL("./fixtures/gate-host.mjs", import.meta.url));
const opts = { timeout: 60_000 };

const createBody = (id, argv, resumeArgv = null) => ({
  command_id: id,
  argv,
  cwd: "/tmp",
  env: { PATH: "/usr/bin:/bin" },
  cols: 80,
  rows: 24,
  task_id: "KAI-046",
  agent_id: "gate",
  resume_argv: resumeArgv,
});

async function gateDaemon(t, extra = []) {
  const support = tempSupport(t);
  const logFile = join(dirname(support), "gate-host.log");
  const previous = process.env.GATE_HOST_LOG;
  process.env.GATE_HOST_LOG = logFile; // Inherited by kairosd and so by the host it spawns.
  t.after(() => {
    if (previous === undefined) delete process.env.GATE_HOST_LOG;
    else process.env.GATE_HOST_LOG = previous;
  });
  const host = {};
  trackHost(t, host);
  const proc = await startReady(t, support, ["--test-host-timeout-ms", "800", ...extra], { hostBin: GATE_HOST });
  host.pid = proc.trace().find((l) => l.event === "host.start")?.pid;
  return { support, proc, logFile, host };
}

async function open(support, token) {
  const c = await client.connect(socketPath(support));
  const hello = await c.request("hello", client.helloBody(token, { capabilities: ["terminal.stream", "event.push"] }));
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  return c;
}

/** The fake host's own record: every mutating request it received. */
function hostLog(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const spawnsFor = (logFile, keyPrefix) => hostLog(logFile).filter((e) => e.type === "pty.spawn" && e.key.startsWith(keyPrefix));

async function waitForState(c, sessionId, state, ms = 10_000) {
  const deadline = performance.now() + ms;
  for (;;) {
    const listed = await c.request("session.list");
    const record = listed.body.sessions.find((s) => s.session_id === sessionId);
    if (record && record.state === state) return record;
    if (performance.now() > deadline) throw new Error(`session ${sessionId} never reached ${state}: ${JSON.stringify(record)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("G-1.7-a: an ambiguous spawn (the host's answer was lost) creates no duplicate agent; the retry finishes the original intent", opts, async (t) => {
  const { support, proc, logFile } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const body = createBody("g17a-1", ["/bin/cat", "GATE:lose-answer"]);

  const first = await c.request("session.create", body);
  assert.equal(first.ok, false, "the lost answer surfaces as an error, never silent success");
  assert.equal(first.error.code, "E_HOST_LOST");
  assert.equal(first.error.retryable, true, "the ambiguity is retryable by command_id");
  assert.match(first.error.message, /cannot start a second agent/, "the error names the no-duplicate rule");

  const retry = await c.request("session.create", body);
  assert.equal(retry.ok, true, `the retry finishes the original intent: ${JSON.stringify(retry.error)}`);
  const key = { session_id: retry.body.session_id, runtime_epoch: retry.body.runtime_epoch };

  const again = await c.request("session.create", body);
  assert.deepEqual(again.body, retry.body, "a settled command replays its receipt byte for byte");

  const listed = await c.request("session.list");
  const records = listed.body.sessions.filter((s) => s.session_id === key.session_id);
  assert.equal(records.length, 1, "exactly one session record exists");
  assert.equal(records[0].state, "running");

  const spawns = spawnsFor(logFile, `${key.session_id}/`);
  assert.equal(spawns.length, 1, "the host recorded one spawn: no duplicate agent ever started");
  assert.equal(spawns[0].duplicate, undefined);
  c.close();
});

test("G-1.7-b: a failed launch leaves a visible failed session with remediation, and its retry replays the failure receipt", opts, async (t) => {
  const { support, proc, logFile } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const body = createBody("g17b-1", ["/bin/cat", "GATE:fail-spawn"]);

  const first = await c.request("session.create", body);
  assert.equal(first.ok, false);
  assert.equal(first.error.code, "E_SPAWN_FAILED");
  assert.equal(first.error.retryable, false, "a spawn refusal is an outcome, not a transport loss");

  const listed = await c.request("session.list");
  assert.equal(listed.body.sessions.length, 1, "the failed launch is visible, never a blank terminal");
  const record = listed.body.sessions[0];
  assert.equal(record.state, "failed");
  assert.equal(typeof record.remediation, "string");
  assert.match(record.remediation, /could not start/i, "the failure carries remediation a person can act on");

  const retry = await c.request("session.create", body);
  assert.equal(retry.ok, false, "a retried command replays the failure receipt");
  assert.equal(retry.error.code, "E_SPAWN_FAILED");

  const key = `${record.session_id}/`;
  assert.equal(spawnsFor(logFile, key).length, 1, "the replay never repeated the spawn");

  const explicit = await c.request("session.create", createBody("g17b-2", ["/bin/cat", "GATE:fail-spawn"]));
  assert.equal(explicit.ok, false, "the scripted fault fails the explicit retry too");
  assert.equal(spawnsFor(logFile, "").length, 2, "only the explicit new command_id started a new attempt");
  const after = await c.request("session.list");
  assert.equal(after.body.sessions.length, 2, "each explicit attempt has its own visible failed record");
  assert.notEqual(after.body.sessions[0].session_id, after.body.sessions[1].session_id);
  c.close();
});

test("G-1.7-c: a coordinator restart during an ambiguous spawn reconciles to one visible outcome and never re-spawns", opts, async (t) => {
  const { support, proc, logFile, host } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const first = await c.request("session.create", createBody("g17c-1", ["/bin/cat", "GATE:lose-answer"]));
  assert.equal(first.error.code, "E_HOST_LOST");
  c.close();

  // Coordinator and host both die with the intent open: the ambiguous case.
  // The host starts on demand, so read its pid from the trace after the create.
  host.pid = proc.trace().find((l) => l.event === "host.start")?.pid ?? host.pid;
  proc.child.kill("SIGKILL");
  await proc.exit;
  if (host.pid) process.kill(host.pid, "SIGKILL");

  // The restart finds no live host: the open intent is failed with remediation, not re-spawned.
  const two = await startReady(t, support, ["--test-host-timeout-ms", "800"], { hostBin: GATE_HOST });
  const c2 = await open(support, two.token);
  const listed = await c2.request("session.list");
  assert.equal(listed.body.sessions.length, 1, "one record, reconciled");
  assert.equal(listed.body.sessions[0].state, "failed");
  assert.match(listed.body.sessions[0].remediation, /never reached a PTY host/i);

  const retry = await c2.request("session.create", createBody("g17c-1", ["/bin/cat", "GATE:lose-answer"]));
  assert.equal(retry.ok, false, "the retry replays the reconciled failure receipt");
  assert.equal(retry.error.code, "E_SPAWN_FAILED");
  assert.equal(hostLog(logFile).filter((e) => e.type === "pty.spawn").length, 1, "no spawn ever repeated across the restart");
  c2.close();
});

test("G-1.10-a: a retried create replays its receipt; a reused command_id with a different body is a conflict before any work", opts, async (t) => {
  const { support, proc, logFile } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const created = await c.request("session.create", createBody("g110a-1", ["/bin/cat"]));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };

  const replay = await c.request("session.create", createBody("g110a-1", ["/bin/cat"]));
  assert.deepEqual(replay.body, created.body, "same command_id and body replays the stored receipt");
  assert.equal(spawnsFor(logFile, `${key.session_id}/`).length, 1, "the replay repeated nothing");

  const conflict = await c.request("session.create", createBody("g110a-1", ["/bin/sh"]));
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "E_IDEMPOTENCY_CONFLICT", "a different request under a used command_id is refused before any work");
  assert.equal(conflict.error.retryable, false);
  assert.equal(spawnsFor(logFile, `${key.session_id}/`).length, 1, "the conflict spawned nothing");

  const listed = await c.request("session.list");
  assert.equal(listed.body.sessions.length, 1, "no duplicate record");
  c.close();
});

test("G-1.10-b: terminate and resume replay their receipts, so a retried CLI command never repeats the action", opts, async (t) => {
  const { support, proc, logFile } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const created = await c.request("session.create", createBody("g110b-create", ["/bin/cat"], ["/bin/cat"]));
  assert.equal(created.ok, true, JSON.stringify(created.error));
  const key = { session_id: created.body.session_id, runtime_epoch: created.body.runtime_epoch };

  const ended = await c.request("session.terminate", { ...key, command_id: "g110b-term", grace_ms: 100 });
  assert.equal(ended.ok, true, JSON.stringify(ended.error));
  const endedReplay = await c.request("session.terminate", { ...key, command_id: "g110b-term", grace_ms: 100 });
  assert.deepEqual(endedReplay.body, ended.body, "a retried terminate replays its receipt");
  assert.equal(hostLog(logFile).filter((e) => e.type === "pty.terminate").length, 1, "the terminate ran once");

  await waitForState(c, key.session_id, "exited");
  const resumed = await c.request("session.resume", { command_id: "g110b-resume", session_id: key.session_id });
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.equal(resumed.body.runtime_epoch, key.runtime_epoch + 1, "resume starts the next epoch of the same session");

  const resumedReplay = await c.request("session.resume", { command_id: "g110b-resume", session_id: key.session_id });
  assert.deepEqual(resumedReplay.body, resumed.body, "a retried resume replays its receipt");
  const spawns = spawnsFor(logFile, `${key.session_id}/`);
  assert.equal(spawns.length, 2, "one spawn per epoch: the resume replay started no second runtime");
  assert.deepEqual(spawns.map((e) => e.key), [`${key.session_id}/1`, `${key.session_id}/2`]);
  c.close();
});

// The three original CLI presentation promises are exercised by the ONE real-daemon/native
// workflow in launch-usage-seam.test.mjs, under its unchanged 60,000 ms bound. The native
// gate must execute that case with zero skips; public quick's host omission is not acceptance.
// Preserve the observable procedures in docs/gates-1.7-1.10-black-box-spec.md.

// KAI-166 (M4-C10 for E_LIMIT_SESSIONS at the KSP level): the host states max_sessions 1 and runs
// one session. A provider launch is refused with E_LIMIT_SESSIONS before placement creates a task,
// and the strict server checks its code and retryable against the M4 section 9 table.
test("G-KAI-166: a launch while every host slot is taken is refused with E_LIMIT_SESSIONS before anything is written", opts, async (t) => {
  const previous = process.env.GATE_HOST_MAX_SESSIONS;
  process.env.GATE_HOST_MAX_SESSIONS = "1"; // Inherited by kairosd and so by the host it spawns.
  t.after(() => {
    if (previous === undefined) delete process.env.GATE_HOST_MAX_SESSIONS;
    else process.env.GATE_HOST_MAX_SESSIONS = previous;
  });
  const { support, proc, logFile } = await gateDaemon(t);
  const c = await open(support, proc.token);
  const filler = await c.request("session.create", createBody("g166-fill", ["/bin/cat"]));
  assert.equal(filler.ok, true, JSON.stringify(filler.error));
  await waitForState(c, filler.body.session_id, "running");
  const spawnsBefore = hostLog(logFile).filter((e) => e.type === "pty.spawn").length;

  const placed = { command_id: uuidv7(), agent_id: null, provider: "generic", provider_options: { argv: ["/bin/cat"] }, placement: { cwd: "/tmp", prompt: "KAI-166 gate" }, cols: 80, rows: 24 };
  const refused = await c.request("session.create", placed);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "E_LIMIT_SESSIONS");
  assert.equal(refused.error.retryable, true);
  assert.deepEqual(refused.error.details, { used: 1, max: 1, computer: localComputerName() });
  assert.ok(refused.error.message.startsWith(`${localComputerName()} is full: 1 of 1 agent sessions are running on it, so nothing was started.`), refused.error.message);
  assert.equal(hostLog(logFile).filter((e) => e.type === "pty.spawn").length, spawnsBefore, "no pty.spawn reached the host");
  assert.ok(proc.trace().some((l) => l.event === "launch.host_full" && l.used === 1 && l.max === 1));
  assert.equal(proc.trace().some((l) => l.event === "launch.intent"), false, "no launch intent");
  const placements = join(support, "placements");
  assert.deepEqual(existsSync(placements) ? readdirSync(placements) : [], [], "placement never ran, so no task or placement record was made");
});