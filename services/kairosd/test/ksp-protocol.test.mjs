// KSP v1 against a running kairosd with no PTY host (KAI-033, outline 1.1):
// M4-C1 frames fail closed at the daemon, M4-C2 schema-validated round trip
// both ways, M4-C9 request and connection bounds, M4-C12 unknown fields,
// and M4 sections 5.1 to 5.3 handshake rules. Every client here validates
// what it receives, and kairosd validates every send (KAIROS_KSP_STRICT=1).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { KspServer } from "../dist/ksp/server.js";

const opts = { timeout: 60_000 };
const BOTH = ["terminal.stream", "event.push"];

// strict: the client validates its own sends; tests that send invalid bodies on purpose pass strict: false.
async function open(support, token, { role = "desktop", capabilities = BOTH, protocol, extra, client, strict = true } = {}) {
  const c = await ksp.KspClient.connect(socketPath(support), { strict });
  const hello = await c.hello({ token, role, capabilities, ...(protocol ? { protocol } : {}), ...(extra ? { extra } : {}), ...(client ? { client } : {}) });
  return { c, hello };
}

function noViolations(c) {
  assert.deepEqual(c.violations, [], "every message kairosd sent passed its schema at the client");
}

async function expectFatal(c, code) {
  await c.closed;
  const error = c.events.find((e) => e.type === "connection.error");
  assert.equal(error?.body.code, code, JSON.stringify(c.events));
  return error;
}

test("M4-C1: every daemon-side invalid frame fixture gets E_FRAME by connection.error, then a close", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const fixtures = ksp.invalidFrames().filter((f) => f.receiver === "daemon");
  assert.ok(fixtures.length >= 12, `${fixtures.length} daemon-side fixtures`);
  for (const fixture of fixtures) {
    const { c, hello } = await open(support, token);
    assert.equal(hello.ok, true);
    c.write(fixture.bytes);
    const error = await expectFatal(c, "E_FRAME");
    assert.equal(error.body.retryable, false, fixture.name);
    noViolations(c);
  }
});

test("M4-C1 and M4 section 4.4: any frame but a hello request before the handshake is E_FRAME and a close", opts, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const first = [
    ksp.encodeControl({ v: 1, kind: "req", id: "1", type: "project.list", body: { cursor: null, limit: 1 } }),
    ksp.encodeControl({ v: 1, kind: "evt", type: "terminal.ack", body: {} }),
    ksp.validFrames().find((f) => f.name === "input, payload 0").bytes,
  ];
  for (const bytes of first) {
    const c = await ksp.KspClient.connect(socketPath(support));
    c.write(bytes);
    await expectFatal(c, "E_FRAME");
  }
});

test("M4 section 4.4: a body that is not a valid envelope is E_SCHEMA by connection.error, then a close", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const bad = [Buffer.from([0x7b, 0xff, 0x7d]), Buffer.from("[1]"), Buffer.from(JSON.stringify({ v: 1, kind: "req", id: "", type: "x", body: {} }))];
  for (const body of bad) {
    const { c } = await open(support, token);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length, 0);
    head[4] = ksp.FRAME_CONTROL;
    c.write(Buffer.concat([head, body]));
    await expectFatal(c, "E_SCHEMA");
  }
});

test("M4-C2: every valid request fixture is accepted by kairosd's validator and every invalid one gets E_SCHEMA with its pointer", opts, async (t) => {
  const support = tempSupport(t);
  const { valid, invalid } = ksp.loadFixtures();
  const registry = new ksp.KspRegistry();
  const hookOnly = (fixture) => {
    const row = registry.lookup(fixture.type, fixture.body);
    return row?.roles.includes("hook") && !row.roles.includes("desktop");
  };
  const hookTokens = new Map();
  const runtime_tokens = [];
  for (const fixture of [...valid, ...invalid].filter((f) => f.direction === "request" && hookOnly(f))) {
    const token = `schema-sweep-hook-${hookTokens.size}`;
    const binding = { task_id: "0193a6f0-7c1e-7201-9b3c-4d5e6f708101", agent_id: "0193a6f0-7c1e-7301-9b3c-4d5e6f708101", session_id: fixture.body.session_id, runtime_epoch: fixture.body.runtime_epoch };
    // The TEST-ONLY token source matches the original body exactly, even epoch 0. This lets
    // malformed bodies reach schema validation without changing any invalid fixture.
    runtime_tokens.push({ ...binding, kind: "hook", sha256: createHash("sha256").update(token).digest("hex") });
    runtime_tokens.push({ ...binding, kind: "report", sha256: createHash("sha256").update(`${token}-report`).digest("hex") });
    hookTokens.set(fixture, token);
  }
  const seedPath = join(dirname(support), "schema-runtime-tokens.json");
  writeFileSync(seedPath, JSON.stringify({ version: 2, runtime_tokens }));
  const proc = await startReady(t, support, ["--test-identity-seed", seedPath, "--test-no-dialogs"]);
  const { token } = proc;
  const { c } = await open(support, token);
  // Each hook-only row names the runtime-token kinds it allows (M4 section 5.2): send with an allowed
  // kind, and expect E_RUNTIME_TOKEN from the kind it does not allow.
  const tokenOf = (fixture, kind) => (kind === "hook" ? hookTokens.get(fixture) : `${hookTokens.get(fixture)}-report`);
  const allowed = (fixture) => (registry.lookup(fixture.type, fixture.body).hook_tokens.includes("hook") ? "hook" : "report");
  const refusedKind = (fixture) => (allowed(fixture) === "hook" ? "report" : "hook");
  // ECX-030: approval.* are for the local CLI only, so the sweep sends them as one.
  const clis = new Map();
  const cliOnly = (fixture) => registry.lookup(fixture.type, fixture.body)?.roles.join() === "cli";
  const clientFor = async (fixture, fallback, strict) => {
    if (cliOnly(fixture)) {
      if (!clis.has(strict)) {
        clis.set(strict, (await open(support, token, { role: "cli", strict })).c);
        t.after(() => clis.get(strict).close());
      }
      return clis.get(strict);
    }
    if (!hookOnly(fixture)) return fallback;
    const hook = await open(support, tokenOf(fixture, allowed(fixture)), { role: "hook", capabilities: [], strict });
    assert.equal(hook.hello.ok, true, fixture.file);
    t.after(() => hook.c.close());
    return hook.c;
  };
  let accepted = 0;
  for (const fixture of valid.filter((f) => f.direction === "request")) {
    if (fixture.type === "hello") continue; // Handshake fixtures run in their own test.
    const sender = await clientFor(fixture, c, true);
    const res = await sender.request(fixture.type, fixture.body);
    assert.notEqual(res.error?.code, "E_SCHEMA", `${fixture.file}: ${JSON.stringify(res.error)}`);
    noViolations(sender);
    if (hookOnly(fixture)) {
      assert.equal((await c.request(fixture.type, fixture.body)).error?.code, "E_ROLE_FORBIDDEN");
      const cli = await open(support, token, { role: "cli" });
      assert.equal((await cli.c.request(fixture.type, fixture.body)).error?.code, "E_ROLE_FORBIDDEN");
      noViolations(cli.c);
      cli.c.close();
      const report = await open(support, tokenOf(fixture, refusedKind(fixture)), { role: "hook", capabilities: [] });
      assert.equal(report.hello.ok, true);
      assert.equal((await report.c.request(fixture.type, fixture.body)).error?.code, "E_RUNTIME_TOKEN");
      noViolations(report.c);
      report.c.close();
    }
    accepted += 1;
  }
  let refused = 0;
  const { c: loose } = await open(support, token, { strict: false });
  for (const fixture of invalid.filter((f) => f.direction === "request" && f.type !== "hello")) {
    // Object-only analytics schemas leave content verdicts to strict normalizers.
    // A malformed root is also an invalid envelope, so it fails closed rather
    // than producing a request response. Every negative fixture still executes.
    if (fixture.body === null || typeof fixture.body !== "object" || Array.isArray(fixture.body)) {
      const { c: malformed } = await open(support, token, { strict: false });
      malformed.write(ksp.encodeControl({ v: 1, kind: "req", id: "malformed-body", type: fixture.type, body: fixture.body }));
      const error = await expectFatal(malformed, fixture.expect.code);
      assert.deepEqual(error.body.details, { pointer: `/body${fixture.expect.pointer}`, keyword: fixture.expect.keyword }, fixture.file);
      noViolations(malformed);
      refused += 1;
      continue;
    }
    const sender = await clientFor(fixture, loose, false);
    const res = await sender.request(fixture.type, fixture.body);
    assert.equal(res.error?.code, "E_SCHEMA", `${fixture.file}: ${JSON.stringify(res)}`);
    assert.deepEqual(res.error.details, { pointer: fixture.expect.pointer, keyword: fixture.expect.keyword }, fixture.file);
    noViolations(sender);
    refused += 1;
  }
  assert.equal(accepted, valid.filter((f) => f.direction === "request" && f.type !== "hello").length);
  assert.equal(refused, invalid.filter((f) => f.direction === "request" && f.type !== "hello").length);
  assert.ok(accepted >= 20 && refused >= 30, `${accepted} accepted, ${refused} refused`);
  assert.equal((await loose.request("session.list", {})).ok, true, "the connection stayed open through every refusal");
  noViolations(c);
  noViolations(loose);
});

test("M4-C2: a hello fixture is accepted at hello, and every invalid hello gets E_SCHEMA with its pointer and stays connected", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { valid, invalid } = ksp.loadFixtures();
  for (const fixture of valid.filter((f) => f.type === "hello" && f.direction === "request")) {
    const c = await ksp.KspClient.connect(socketPath(support));
    const res = await c.request("hello", { ...fixture.body, token });
    assert.notEqual(res.error?.code, "E_SCHEMA", fixture.file);
    c.close();
  }
  for (const fixture of invalid.filter((f) => f.type === "hello" && f.direction === "request")) {
    const c = await ksp.KspClient.connect(socketPath(support));
    const body = fixture.expect.pointer === "/token" ? fixture.body : { ...fixture.body, token };
    const res = await c.request("hello", body);
    assert.equal(res.error?.code, "E_SCHEMA", fixture.file);
    assert.deepEqual(res.error.details, { pointer: fixture.expect.pointer, keyword: fixture.expect.keyword }, fixture.file);
    const again = await c.hello({ token });
    assert.equal(again.ok, true, "the connection stayed in connected and a valid hello still works");
    c.close();
  }
});

test("M4-C2: a client event that fails its schema closes with E_SCHEMA; a valid one is accepted silently", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { valid, invalid } = ksp.loadFixtures();
  {
    const { c } = await open(support, token);
    for (const fixture of valid.filter((f) => f.type === "terminal.ack")) c.event("terminal.ack", fixture.body);
    assert.equal((await c.request("session.list", {})).ok, true);
    c.close();
  }
  for (const fixture of invalid.filter((f) => f.type === "terminal.ack")) {
    const { c } = await open(support, token);
    c.write(ksp.encodeControl({ v: 1, kind: "evt", type: "terminal.ack", body: fixture.body }));
    const error = await expectFatal(c, "E_SCHEMA");
    assert.deepEqual(error.body.details, { pointer: fixture.expect.pointer, keyword: fixture.expect.keyword });
  }
});

test("M4-C12: three unknown fields at random depths in every valid request get the same response as the original", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support, ["--test-no-dialogs"]);
  const { valid } = ksp.loadFixtures();
  const { c } = await open(support, token);
  const strip = (res) => (res.ok ? { ok: true, body: res.body } : { ok: false, code: res.error.code, details: res.error.details ?? null });
  const subscriptionIds = new Set();
  const comparable = async (type, body) => {
    const clockField = { "schedule.list": "now", "install.status": "checked_at", "cleaner.run": "started_at", "launch.devices": "observed_at", "peer.list": "observed_at" }[type];
    if (clockField !== undefined) {
      // schedule.list stamps kairosd's clock in `now` (KAI-128), install.status stamps when
      // it read the install state in `checked_at` (KAI-195), and cleaner.run starts a new run
      // once the last one finished (KAI-295), and launch.devices and peer.list stamp each read in `observed_at`;
      // the two calls differ by milliseconds, so compare the stamp's shape and the rest of the body.
      const res = strip(await c.request(type, body));
      if (!res.ok) return res;
      const { [clockField]: stamp, ...stable } = res.body;
      assert.match(stamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, `${clockField} is an RFC 3339 UTC stamp with milliseconds`);
      return { ok: true, body: stable };
    }
    if (type !== "event.subscribe") return strip(await c.request(type, body));
    // Each subscription owns a fresh ID and connection. Unknown fields must
    // preserve every other response field without consuming a connection's limit.
    const subscriber = await ksp.KspClient.connect(socketPath(support), { strict: true });
    try {
      assert.equal((await subscriber.hello({ token, role: "desktop", capabilities: BOTH })).ok, true);
      const res = await subscriber.request(type, body);
      if (!res.ok) return strip(res);
      const { subscription_id, ...stable } = res.body;
      assert.match(subscription_id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      assert.equal(subscriptionIds.has(subscription_id), false, "each successful subscription gets a fresh ID");
      subscriptionIds.add(subscription_id);
      return { ok: true, body: stable };
    } finally {
      subscriber.close();
      await subscriber.closed;
      noViolations(subscriber);
    }
  };
  let compared = 0;
  for (const fixture of valid.filter((f) => f.direction === "request" && f.type !== "hello")) {
    const plain = await comparable(fixture.type, fixture.body);
    for (let seed = 1; seed <= 3; seed += 1) {
      const noisy = await comparable(fixture.type, ksp.withUnknownFields(fixture.body, ksp.rng(seed)));
      assert.deepEqual(noisy, plain, `${fixture.file} seed ${seed}`);
      compared += 1;
    }
  }
  // An unknown field at the hello's top level, and inside its client object, changes nothing either.
  const { hello } = await open(support, token, { extra: { zz_future: { a: 1 } }, client: { name: "x", version: "1", zz_build: 7 } });
  assert.equal(hello.ok, true);
  assert.ok(compared >= 60, `${compared} comparisons`);
  noViolations(c);
});

test("M4 sections 5.1 to 5.3: the hello response carries the effective minor, the accepted capability set, all seven limits, and daemon_epoch", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { c, hello } = await open(support, token, { protocol: { major: 1, minor: 9 }, capabilities: ["terminal.stream", "x.future", "event.push", "terminal.stream"] });
  assert.equal(hello.ok, true);
  assert.deepEqual(hello.body.protocol, { major: 1, minor: 0 }, "the effective minor is the lower one");
  assert.deepEqual(hello.body.capabilities.sort(), ["event.push", "terminal.stream"]);
  assert.deepEqual(hello.body.limits, ksp.SENT_LIMITS);
  assert.ok(Number.isInteger(hello.body.daemon_epoch) && hello.body.daemon_epoch >= 1);
  noViolations(c);
});

test("M4-C5: accepted capabilities equal the intersection for known, unknown, and empty sets, 50 trials each", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const sets = {
    known: () => ["terminal.stream", "event.push"].filter(() => Math.random() < 0.7),
    unknown: () => ["x.one", "terminal.streams", "event", `y.${Math.random()}`],
    empty: () => [],
  };
  for (const [name, make] of Object.entries(sets)) {
    for (let trial = 0; trial < 50; trial += 1) {
      const requested = name === "known" ? [...make(), ...sets.unknown().slice(0, trial % 3)] : make();
      const minor = trial % 4;
      const { c, hello } = await open(support, token, { capabilities: requested, protocol: { major: 1, minor } });
      assert.equal(hello.ok, true);
      const expected = ksp.CAPABILITIES.filter((cap) => requested.includes(cap));
      assert.deepEqual([...hello.body.capabilities].sort(), [...expected].sort(), `${name} trial ${trial}`);
      assert.equal(hello.body.protocol.minor, Math.min(minor, ksp.PROTOCOL.minor));
      c.close();
    }
  }
});

test("M4 section 5.3: a request that needs a capability the connection lacks is E_CAPABILITY_REQUIRED and the connection stays", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { c } = await open(support, token, { capabilities: [] });
  const key = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1 };
  for (const [type, body] of [
    ["session.attach", { ...key, after_seq: null, view_id: "v" }],
    ["lease.acquire", { ...key, view_id: "v", takeover: false }],
    ["terminal.resize", { ...key, cols: 80, rows: 24, lease_gen: 1 }],
    ["terminal.snapshot", { ...key, max_bytes: 1024 }],
  ]) {
    const res = await c.request(type, body);
    assert.equal(res.error?.code, "E_CAPABILITY_REQUIRED", type);
    assert.deepEqual(res.error.details, { capability: "terminal.stream" });
  }
  assert.equal((await c.request("session.list", {})).ok, true);
  c.input(key, 1, 1, "x");
  const error = await expectFatal(c, "E_CAPABILITY_REQUIRED");
  assert.deepEqual(error.body.details, { capability: "terminal.stream" }, "an input frame without terminal.stream closes: its ack could never arrive");
});

test("M4 section 5.3: without event.push a client gets no unsolicited daemon.state; with it, it does", opts, async (t) => {
  const support2 = tempSupport(t);
  const startedP = startReady(t, support2, ["--test-hold-recovering-ms", "2000"]);
  let token2;
  for (;;) {
    try {
      token2 = (await import("node:fs")).readFileSync(`${support2}/run/ksp.token`, "utf8");
      const probe = await ksp.KspClient.connect(socketPath(support2));
      probe.close();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  const a = await open(support2, token2, { capabilities: [] });
  const b = await open(support2, token2, { capabilities: ["event.push"] });
  assert.equal(a.hello.body.daemon_state, "recovering");
  await startedP;
  await b.c.waitEvent((e) => e.type === "daemon.state" && e.body.state === "ready", 5_000);
  assert.equal(a.c.events.filter((e) => e.type === "daemon.state").length, 0, "no event.push, no daemon.state");
  noViolations(a.c);
  noViolations(b.c);
});

test("M4 section 5.2: remote, unknown, and v1-hook-with-ksp.token roles are E_ROLE_FORBIDDEN and close", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  for (const role of ["remote", "admin", "hook"]) {
    const { c, hello } = await open(support, token, { role });
    assert.equal(hello.error?.code, "E_ROLE_FORBIDDEN", role);
    assert.equal(hello.error.retryable, false);
    await c.closed;
  }
});

test("M4 section 4.4: no hello within hello_timeout_ms is E_HELLO_TIMEOUT by connection.error, then a close", opts, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support));
  const started = performance.now();
  const error = await expectFatal(c, "E_HELLO_TIMEOUT");
  assert.equal(error.body.retryable, true);
  assert.ok(performance.now() - started >= ksp.KSP_LIMITS.hello_timeout_ms - 100, "it waited for the timeout (bound check, not a timing claim)");
});

test("M4 section 4.2: unknown requests are refused, implemented task.list works, and a missing handler names its outline item", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const { c } = await open(support, token);
  assert.equal((await c.request("no.such.type", {})).error.code, "E_UNKNOWN_TYPE");
  const res = await c.request("task.list", {});
  assert.equal(res.ok, true);
  assert.deepEqual(res.body, { tasks: [], next_cursor: null });
  c.write(ksp.encodeControl({ v: 1, kind: "evt", type: "no.such.event", body: {} }));
  assert.equal((await c.request("session.list", {})).ok, true, "an unknown event is ignored");
  noViolations(c);
  c.close();

  // Exercise the real dispatch fallback independently of the daemon's installed handlers.
  const isolatedSupport = tempSupport(t);
  mkdirSync(join(isolatedSupport, "run"), { recursive: true });
  const isolatedToken = randomBytes(32).toString("hex");
  const server = new KspServer({
    registry: ksp.kspRegistry(), handlers: new HandlerRegistry(), kspToken: isolatedToken,
    daemonEpoch: 1, daemonState: () => "ready", hostLink: () => "absent", runtimeToken: () => null,
    onInput() {}, onEvent() {}, onClose() {}, trace() {}, strictSends: true,
  });
  const listener = createServer((socket) => server.accept(socket));
  let isolatedClient;
  try {
    await new Promise((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(socketPath(isolatedSupport), resolve);
    });
    const connected = await open(isolatedSupport, isolatedToken);
    isolatedClient = connected.c;
    assert.equal(connected.hello.ok, true);
    const missing = await isolatedClient.request("task.list", {});
    assert.equal(missing.error.code, "E_UNKNOWN_TYPE");
    assert.match(missing.error.message, /outline 1\.3/);
    noViolations(isolatedClient);
  } finally {
    isolatedClient?.close();
    for (const connection of server.connections) connection.socket.destroy();
    if (isolatedClient) await isolatedClient.closed;
    if (listener.listening) await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  }
});

test("M4-C9: 33 requests in flight on one connection: the 33rd gets E_TOO_MANY_REQUESTS, in 50 of 50 trials", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support, ["--test-request-delay-ms", "300"]);
  for (let trial = 0; trial < 50; trial += 1) {
    const { c } = await open(support, token);
    const items = Array.from({ length: 33 }, () => ({ type: "project.list", body: { cursor: null, limit: 1 } }));
    const responses = await c.requestBurst(items);
    const refused = responses.filter((r) => r.error?.code === "E_TOO_MANY_REQUESTS");
    assert.equal(refused.length, 1, `trial ${trial}`);
    assert.equal(refused[0].error.retryable, true);
    assert.equal(responses.filter((r) => r.ok).length, 32);
    assert.equal(responses.at(-1).error?.code, "E_TOO_MANY_REQUESTS", "the 33rd, by arrival order");
    noViolations(c);
    c.close();
  }
});

test("M4-C9: a frame 1 byte over each body limit and an input payload of 65,537 B get E_FRAME, in 50 of 50 trials each", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const names = ["control body_length max_control_body + 1", "binary body_length max_binary_body + 1", "input payload max_input_payload + 1"];
  const fixtures = ksp.invalidFrames().filter((f) => names.includes(f.name));
  assert.equal(fixtures.length, 3);
  for (const fixture of fixtures) {
    for (let trial = 0; trial < 50; trial += 1) {
      const { c } = await open(support, token);
      c.write(fixture.bytes);
      await expectFatal(c, "E_FRAME");
    }
  }
});

test("M4-C9: the 65th connection gets E_LIMIT_CONNECTIONS and a close, in 50 of 50 trials; the other 64 keep working", opts, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const held = [];
  for (let i = 0; i < 64; i += 1) held.push((await open(support, token, { capabilities: [] })).c);
  for (let trial = 0; trial < 50; trial += 1) {
    const extra = await ksp.KspClient.connect(socketPath(support));
    const error = await expectFatal(extra, "E_LIMIT_CONNECTIONS");
    assert.equal(error.body.retryable, true);
  }
  assert.equal((await held[0].request("session.list", {})).ok, true);
  assert.equal((await held[63].request("project.list", { cursor: null, limit: 1 })).ok, true);
  held[5].close();
  await held[5].closed;
  await new Promise((r) => setTimeout(r, 50));
  const next = await open(support, token);
  assert.equal(next.hello.ok, true, "a slot freed by a close is usable again");
  for (const c of held) c.close();
});

test("M4 section 4.4: a mutation while recovering is E_NOT_READY (retryable) and reads still work", opts, async (t) => {
  const support = tempSupport(t);
  startReady(t, support, ["--test-hold-recovering-ms", "1500"]).catch(() => {});
  let c;
  for (;;) {
    try {
      const token = (await import("node:fs")).readFileSync(`${support}/run/ksp.token`, "utf8");
      ({ c } = await open(support, token, { strict: false }));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  for (const type of ["session.terminate", "session.resume", "project.create"]) {
    const res = await c.request(type, {});
    assert.equal(res.error?.code, "E_NOT_READY", type);
    assert.equal(res.error.retryable, true);
  }
  assert.equal((await c.request("project.list", { cursor: null, limit: 1 })).ok, true);
  assert.equal((await c.request("session.list", {})).ok, true);
  noViolations(c);
});
