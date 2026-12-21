// Regression for the native host's unchanged required-environment contract. This exercises
// the launch pipeline and native child; authenticated attention ingestion has its own fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { connectHost } from "../dist/host-link.js";
import { agentPath } from "../dist/launch/pipeline.js";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";

for (const term of [undefined, "screen-256color"]) {
  test(`launch derives PWD and ${term === undefined ? "supplies missing TERM" : "preserves inherited TERM"}, without leaking parent identity`, async (t) => {
    const store = await openLaunchStore();
    t.after(() => store.close());
    const repo = scratch("kairos-launch-env-");
    t.after(repo.cleanup);
    const seeded = await seedRepo(store, makeRepo(repo.dir));
    const host = fakeHost({ answer: (spawn) => {
      // Same mandatory fields enforced by both shipped PTY host implementations.
      assert.equal(typeof spawn.env.TERM, "string");
      assert.equal(spawn.env.PWD, spawn.cwd);
      return { ok: true, body: { state: "running" } };
    } });
    const { pipeline } = makePipeline(store, { host, baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, PWD: "/parent-must-not-leak", KAIROS_SESSION_ID: "parent-session", KAIROS_REPORT_TOKEN: "parent-report", CODEX_THREAD_ID: "parent-thread", ...(term === undefined ? {} : { TERM: term }) } });
    const result = await pipeline.create(createBody(seeded));
    const spawn = host.spawns[0];
    assert.equal(spawn.env.PWD, spawn.cwd);
    assert.equal(spawn.env.TERM, term ?? "xterm-256color");
    assert.equal(spawn.env.KAIROS_SESSION_ID, result.session_id);
    assert.ok(spawn.env.KAIROS_REPORT_TOKEN !== "parent-report");
    assert.ok(!("CODEX_THREAD_ID" in spawn.env));
    const [operation] = await store.all("SELECT recovery_payload FROM operations WHERE kind = 'session.spawn' AND resource_id = ?", result.session_id);
    const names = JSON.parse(operation.recovery_payload).launch.env_names;
    assert.ok(names.includes("PWD") && names.includes("TERM"), "stored launch metadata names both generated host fields");
  });
}

test("launch puts ~/.local/bin, where install-cli links kairos, first on the agent's PATH (KAI-135)", async (t) => {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-launch-path-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const host = fakeHost();
  // launchd's minimal PATH, as the installed kairosd has it.
  const { pipeline } = makePipeline(store, { host, baseEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/Users/someone" } });
  await pipeline.create(createBody(seeded));
  assert.equal(host.spawns[0].env.PATH, "/Users/someone/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
});

test("an agent gets the web proxy kairosd's own unit has, and none when it has none (KAI-191)", async (t) => {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-launch-proxy-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const base = { PATH: "/usr/bin:/bin", HOME: "/Users/someone", UNRELATED: "must-not-leak" };
  const proxy = { HTTPS_PROXY: "http://10.0.0.1:8888", https_proxy: "http://10.0.0.1:8888", NO_PROXY: "localhost,127.0.0.1" };
  for (const [baseEnv, expected] of [[{ ...base, ...proxy, HTTP_PROXY: "" }, proxy], [base, {}]]) {
    const host = fakeHost();
    const { pipeline } = makePipeline(store, { host, baseEnv });
    await pipeline.create(createBody(seeded));
    const env = host.spawns[0].env;
    assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([name]) => /proxy/i.test(name))), expected);
    assert.ok(!("UNRELATED" in env));
  }
});

test("agentPath adds the folder once, keeps the rest in order, and leaves a homeless PATH alone", () => {
  assert.equal(agentPath({ PATH: "/a:/Users/x/.local/bin:/b", HOME: "/Users/x" }), "/Users/x/.local/bin:/a:/b");
  assert.equal(agentPath({ HOME: "/Users/x" }), "/Users/x/.local/bin");
  assert.equal(agentPath({ PATH: "/usr/bin:/bin" }), "/usr/bin:/bin");
});

test("native PTY host accepts generated TERM/PWD and the real child sees the selected workspace", { skip: !process.env.KAIROS_PTY_BIN && "requires reviewed KAIROS_PTY_BIN under the heavy guard", timeout: 60_000 }, async (t) => {
  const store = await openLaunchStore();
  const repo = scratch("kairos-native-env-");
  const endpoint = join(store.dir, "pty.sock");
  const tokenFile = join(store.dir, "pty.token");
  const token = randomBytes(32).toString("hex");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const proc = spawn(process.env.KAIROS_PTY_BIN, ["--endpoint", endpoint, "--token-file", tokenFile, "--model", "none", "--log-file", join(store.dir, "host.log")], { stdio: "ignore" });
  let startError;
  proc.on("error", (error) => { startError = error; });
  const stopped = new Promise((resolve) => proc.once("close", resolve));
  let connection;
  let key;
  t.after(async () => {
    try { if (connection && key) await connection.request("pty.terminate", { ...key, grace_ms: 1_000 }); } finally {
      connection?.close();
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
      await stopped;
      await store.close();
      repo.cleanup();
    }
  });
  const output = [];
  while (!connection) {
    if (startError) throw startError;
    if (proc.exitCode !== null) throw new Error("reviewed native host exited before connection");
    try { connection = await connectHost(endpoint, { token, controllerEpoch: 1, version: "launch-environment-test" }, { onEvent() {}, onBinary: (frame) => output.push(frame.payload) }); }
    catch { await sleep(20, undefined, { signal: t.signal }); }
  }
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const captured = [];
  const host = { reachable: true, port: {
    spawn: (body) => { key = { session_id: body.session_id, runtime_epoch: body.runtime_epoch }; captured.push(body); return connection.request("pty.spawn", body); },
    list: async () => { const reply = await connection.request("session.list", {}); return reply.ok ? reply.body.sessions : null; },
  } };
  const { pipeline } = makePipeline(store, { host, baseEnv: { PATH: process.env.PATH, HOME: process.env.HOME, PWD: "/stale-parent" } });
  const result = await pipeline.create(createBody(seeded, { provider_options: { argv: ["/bin/sh", "-c", 'printf "PTY_ENV:%s:%s\\n" "$PWD" "$TERM"; exec /bin/cat'] } }));
  assert.equal(result.receipt.type, "session.create");
  assert.equal(captured.length, 1);
  assert.equal(captured[0].env.PWD, captured[0].cwd);
  assert.equal(captured[0].env.TERM, "xterm-256color");
  const subscribed = await connection.request("stream.subscribe", { ...key, mode: "lossy", from_seq: "oldest", priority: "focused" });
  assert.equal(subscribed.ok, true, JSON.stringify(subscribed.error));
  const expected = `PTY_ENV:${captured[0].cwd}:xterm-256color`;
  while (!Buffer.concat(output).toString("utf8").includes(expected)) await sleep(20, undefined, { signal: t.signal });
  assert.equal(captured[0].env.KAIROS_SESSION_ID, result.session_id);
  assert.ok(!("CODEX_THREAD_ID" in captured[0].env));
});
