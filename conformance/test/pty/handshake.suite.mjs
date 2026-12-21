// HS: connection lifecycle, authentication, fencing, and process contract (M2 sections 3 and 5).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Client } from "../../pty/lib/client.mjs";
import { control } from "../../pty/lib/codec.mjs";
import { DEFAULT_MODEL, IS_WINDOWS, NODE, assertClean, hostCommand, onceWithin, shortDir, spawnChild, startHost, token } from "../../pty/lib/harness.mjs";
import { modelControl } from "../../pty/lib/model-control.mjs";

// M2 section 4.4, copied by hand so the suite does not trust the product constants.
const M2_LIMITS = {
  max_control_body: 262144,
  max_binary_body: 262180,
  max_output_chunk: 65536,
  max_snapshot_chunk: 262144,
  ring_bytes: 2097152,
  ring_high: 1572864,
  ring_low: 524288,
  max_sessions: 400,
  max_retained_exits: 256,
  max_retained_streams: 8,
  input_window: 1048576,
  max_requests_in_flight: 32,
  socket_send_budget: 262144,
  control_reserve: 262144,
  hello_timeout_ms: 2000,
  exit_drain_ms: 1000,
  spawn_timeout_ms: 10000,
  ping_interval_ms: 1000,
  cols: { min: 1, max: 500 },
  rows: { min: 1, max: 200 },
};

function rawClient(host) {
  return Client.connect(host.endpoint, { token: host.token, hello: false });
}

function helloBody(host, overrides = {}) {
  return {
    protocol: { major: 1, minor: 0 },
    role: "controller",
    controller_epoch: 1,
    token: host.token,
    capabilities: [],
    client: { name: "conformance", version: "1" },
    ...overrides,
  };
}

function runHost(args, timeoutMs = 10_000) {
  const [command, prefix] = hostCommand();
  return new Promise((resolve) => {
    const child = spawn(command, [...prefix, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr });
    });
  });
}

describe("handshake", () => {
  let host;
  before(async () => {
    host = await startHost({ model: "none" });
  });
  after(() => host.stop());

  test("HS-01 [M2 §7.2, §4.4] host.welcome carries identity, limits equal to M2 §4.4, and no capabilities", async () => {
    const c = await host.connect({ epoch: 1 });
    const w = c.welcome;
    assert.deepEqual(w.protocol, { major: 1, minor: 0 });
    assert.match(w.host_instance_id, /^[0-9a-f-]{36}$/);
    assert.ok(["node-pty", "portable-pty"].includes(w.host.impl));
    assert.equal(w.host.pid, host.pid);
    assert.deepEqual(w.capabilities, []);
    assert.deepEqual(w.limits, M2_LIMITS, "M2 §4.4: limits must equal the table exactly (KAI-006 R2)");
    assert.ok(w.highest_controller_epoch >= 1);
    assert.equal(w.model_state, "disabled");
    assertClean(null, c);
    await c.close();
  });

  test("HS-02 [M2 §3, §5.1] a wrong token is refused with E_AUTH and the connection closes", async () => {
    for (const bad of [token(), "short", `${host.token}0`]) {
      const c = await rawClient(host);
      const response = await c.requestRaw("host.hello", helloBody(host, { token: bad, controller_epoch: 100 }));
      assert.equal(response.ok, false);
      assert.equal(response.error.code, "E_AUTH", `M2 §5.1: bad token ${bad.length} chars`);
      await c.until(() => c.closed, 3_000, "M2 §5.1: connection closes after E_AUTH");
    }
    const ok = await host.connect({ epoch: 2 });
    assert.ok(ok.welcome.highest_controller_epoch >= 2, "a refused hello must not raise the epoch");
    assert.ok(ok.welcome.highest_controller_epoch < 100, "M2 §5.1: token is checked before the fence");
    await ok.close();
  });

  test("HS-03 [M2 §4.5, §5.1] any frame but host.hello in `connected` is E_FRAME and closes", async () => {
    const a = await rawClient(host);
    a.send({ v: 1, kind: "req", id: "x", type: "session.list", body: {} });
    const error = await a.waitEvent("connection.error", () => true, 3_000, "connection.error E_FRAME");
    assert.equal(error.body.code, "E_FRAME");
    await a.until(() => a.closed, 3_000, "close after E_FRAME");
    const b = await rawClient(host);
    b.input({ session_id: "00000000-0000-4000-8000-000000000000", runtime_epoch: 1 }, 1, 1, "x");
    await b.until(() => b.closed, 3_000, "M2 §4.5: binary before hello closes");
  });

  test("HS-04 [M2 §4.4 hello_timeout_ms] a connection that never says hello closes after 2,000 ms", async () => {
    const c = await rawClient(host);
    const started = performance.now();
    await c.until(() => c.closed, 6_000, "close after hello_timeout_ms");
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 1_500, `closed after ${elapsed.toFixed(0)} ms, before hello_timeout_ms`);
  });

  test("HS-05 [M2 §5.1, §7.2] a major mismatch stays read-only: list, ping, and drain only", async () => {
    const c = await rawClient(host);
    const response = await c.requestRaw("host.hello", helloBody(host, { protocol: { major: 2, minor: 0 }, controller_epoch: 3 }));
    assert.equal(response.ok, false);
    assert.equal(response.error.code, "E_PROTOCOL_MAJOR");
    assert.equal(response.error.details.host_major, 1);
    assert.equal(typeof response.error.details.guidance, "string");
    const list = await c.request("session.list", {});
    assert.ok(Array.isArray(list.sessions));
    await c.request("host.ping", {});
    const refused = await c.requestRaw("pty.spawn", { session_id: "00000000-0000-4000-8000-000000000001", runtime_epoch: 1, cols: 80, rows: 24, argv: ["x"], cwd: "/", env: { TERM: "x", PWD: "/" }, lease_gen: 1 });
    assert.equal(refused.error?.code, "E_PROTOCOL_MAJOR", "M2 §4.5: request not allowed in readonly");
    await c.request("host.ping", {});
    assert.equal(c.closed, false, "M2 §4.5: connection stays after E_PROTOCOL_MAJOR");
    assertClean(null, c);
    await c.close();
  });

  test("HS-06 [M2 §5.2] stale controller_epoch is fenced; equal or higher supersedes; read-only raises but never supersedes", async () => {
    const a = await host.connect({ epoch: 50 });
    const b = await rawClient(host);
    const fenced = await b.requestRaw("host.hello", helloBody(host, { controller_epoch: 49 }));
    assert.equal(fenced.error?.code, "E_FENCED");
    assert.equal(fenced.error.details.highest_seen, 50);
    await b.until(() => b.closed, 3_000, "M2 §5.2: E_FENCED closes");
    const c = await host.connect({ epoch: 50 });
    const superseded = await a.waitEvent("host.superseded", () => true, 3_000, "host.superseded to the old controller");
    assert.equal(superseded.body.by_epoch, 50);
    await a.until(() => a.closed, 3_000, "superseded controller closes");
    const ro = await rawClient(host);
    const roHello = await ro.requestRaw("host.hello", helloBody(host, { protocol: { major: 2, minor: 0 }, controller_epoch: 60 }));
    assert.equal(roHello.error?.code, "E_PROTOCOL_MAJOR");
    await c.request("host.ping", {});
    assert.equal(c.closed, false, "M2 §5.1: a read-only hello never supersedes the active controller");
    const d = await rawClient(host);
    const fenced2 = await d.requestRaw("host.hello", helloBody(host, { controller_epoch: 59 }));
    assert.equal(fenced2.error?.code, "E_FENCED", "read-only hello raised the highest epoch");
    assert.equal(fenced2.error.details.highest_seen, 60);
    assertClean(null, c);
    await Promise.all([c.close(), ro.close()]);
  });

  test("HS-07 [M2 §5.2 rule 4] a fenced coordinator recovers by retrying once with highest_seen + 1", async () => {
    const b = await rawClient(host);
    const fenced = await b.requestRaw("host.hello", helloBody(host, { controller_epoch: 1 }));
    assert.equal(fenced.error?.code, "E_FENCED");
    const retry = await host.connect({ epoch: fenced.error.details.highest_seen + 1 });
    assert.equal(retry.welcome.highest_controller_epoch, fenced.error.details.highest_seen + 1);
    await retry.close();
  });

  test("HS-08 [M2 §7.2] host.ping answers identity, uptime, monotonic time, and session count", async () => {
    const c = await host.connect({ epoch: 1_000 });
    const first = await c.request("host.ping", {});
    const second = await c.request("host.ping", {});
    assert.equal(first.host_instance_id, c.welcome.host_instance_id);
    assert.ok(second.mono_ms >= first.mono_ms);
    assert.ok(second.uptime_ms >= first.uptime_ms);
    assert.equal(typeof first.sessions, "number");
    assert.equal(first.model_state, "disabled");
    await c.close();
  });

  test("HS-09 [M2 §4.5] an invalid envelope is E_SCHEMA by connection.error and closes; a bad body is an E_SCHEMA response", async () => {
    for (const bad of [{ kind: "req", id: "1", type: "host.ping", body: {} }, "not json"]) {
      const c = await host.connect({ epoch: 1_001 });
      c.write(typeof bad === "string" ? control(bad).fill(0x7b, 8, 9) : control(bad));
      const error = await c.waitEvent("connection.error", () => true, 3_000, "connection.error E_SCHEMA");
      assert.equal(error.body.code, "E_SCHEMA");
      await c.until(() => c.closed, 3_000, "close after invalid envelope");
    }
    const c = await host.connect({ epoch: 1_002 });
    const response = await c.requestRaw("pty.spawn", { session_id: "nope", cols: "80" });
    assert.equal(response.error?.code, "E_SCHEMA");
    await c.request("host.ping", {});
    assert.equal(c.closed, false, "M2 §4.5: connection stays after a body schema failure");
    await c.close();
  });

  test("HS-10 [M2 §4.2] unknown request type is E_UNKNOWN_TYPE; unknown events and unknown fields are ignored", async () => {
    const c = await host.connect({ epoch: 1_003 });
    const response = await c.requestRaw("pty.teleport", {});
    assert.equal(response.error?.code, "E_UNKNOWN_TYPE");
    c.event("future.event", { anything: true });
    const list = await c.request("session.list", { extra_field: 1 });
    assert.ok(Array.isArray(list.sessions));
    c.send({ v: 1, kind: "req", id: "u1", type: "host.ping", body: {}, extra: "ignored" });
    await c.request("host.ping", {});
    assert.equal(c.closed, false);
    await c.close();
  });

  test("HS-12 [M2 §3] endpoint mode 0600, singleton exit 10, stale socket reuse, and exit codes 11 and 12", { skip: IS_WINDOWS ? "Phase P: P.2 covers pipe ACLs" : false }, async () => {
    assert.equal(statSync(host.endpoint).mode & 0o777, 0o600, "M2 §3: socket mode 0600");
    const second = await runHost(["--endpoint", host.endpoint, "--token-file", host.tokenFile, "--model", "none"]);
    assert.equal(second.code, 10, `M2 §3: a live endpoint exits 10 (stderr: ${second.stderr})`);
    const dir = shortDir();
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, token());
    // A listener killed by SIGKILL leaves a stale socket file behind.
    const stale = join(dir, "stale.sock");
    const blocker = spawn(NODE, ["-e", `require("node:net").createServer().listen(${JSON.stringify(stale)}, () => console.log("up"))`], { stdio: ["ignore", "pipe", "ignore"] });
    await onceWithin(blocker.stdout, "data", 10_000, "fixture: the stale-socket listener starts");
    blocker.kill("SIGKILL");
    await onceWithin(blocker, "exit", 10_000, "fixture: the stale-socket listener dies on SIGKILL");
    assert.ok(statSync(stale).isSocket(), "fixture: stale socket file exists");
    const long = join(dir, "x".repeat(120), "pty.sock");
    assert.equal((await runHost(["--endpoint", long, "--token-file", tokenFile, "--model", "none"])).code, 12, "M2 §3: socket path over 100 bytes exits 12");
    assert.equal((await runHost(["--endpoint", join(dir, "a.sock"), "--token-file", join(dir, "missing"), "--model", "none"])).code, 11, "M2 §3: unreadable token exits 11");
    const badToken = join(dir, "bad-token");
    writeFileSync(badToken, `${token()}\n`);
    assert.equal((await runHost(["--endpoint", join(dir, "b.sock"), "--token-file", badToken, "--model", "none"])).code, 11, "M2 §3: token with a trailing newline exits 11");
    assert.equal((await runHost(["--endpoint", join(dir, "c.sock"), "--token-file", tokenFile, "--bogus", "1"])).code, 12, "M2 §3: unknown flag exits 12");
    assert.equal((await runHost(["--endpoint", join(dir, "d.sock"), "--token-file", tokenFile, "--model", "process"])).code, 12, "M2 §3: --model process without --model-entry exits 12");
    // A stale socket at the endpoint path is unlinked, and the host serves.
    const staleServe = spawn(hostCommand()[0], [...hostCommand()[1], "--endpoint", stale, "--token-file", tokenFile, "--model", "none"], { stdio: "ignore" });
    try {
      const c = await (async () => {
        for (let i = 0; i < 200; i += 1) {
          try {
            return await Client.connect(stale, { token: "0".repeat(64), hello: false });
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        throw new Error("M2 §3: host did not serve over a stale socket");
      })();
      await c.close();
    } finally {
      staleServe.kill("SIGKILL");
    }
  });
});

describe("in-flight limit", () => {
  let host;
  let control;
  before(async () => {
    control = await modelControl();
    host = await startHost({ model: "process", modelControl: control.path });
  });
  after(async () => {
    // A before() that failed leaves `host` unset; the control closes either way.
    try {
      await host?.stop();
    } finally {
      control?.close();
    }
  });

  test("HS-11 [M2 §4.4 max_requests_in_flight] the 33rd concurrent request is E_TOO_MANY_REQUESTS, retryable", async () => {
    const c = await host.connect();
    await control.waitConnected();
    const keys = [];
    for (let i = 0; i < 33; i += 1) {
      keys.push((await spawnChild(c, "sleep", [], { model: DEFAULT_MODEL, subscribe: false })).key);
    }
    await control.set({ snapshotDelayMs: 2_000 });
    const results = await Promise.all(keys.map((key) => c.requestRaw("stream.snapshot", { ...key, max_bytes: 1024, wait_ms: 0 })));
    const refused = results.filter((r) => !r.ok && r.error.code === "E_TOO_MANY_REQUESTS");
    assert.ok(refused.length >= 1, "M2 §4.4: at least one request over the limit is refused");
    assert.ok(refused.every((r) => r.error.retryable === true), "M2 §12: E_TOO_MANY_REQUESTS is retryable");
    assert.ok(results.filter((r) => r.ok).length <= 32);
    await control.set({ snapshotDelayMs: 0 });
    for (const key of keys) {
      await c.request("pty.terminate", { ...key, grace_ms: 0 });
    }
    assertClean(null, c);
    await c.close();
  });
});

