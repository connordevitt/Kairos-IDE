// The Tauri transport adapter (M13 section 9.3) on a fake Tauri core and a
// fake `@kairos/ksp/browser`: the command names and argument shapes, the raw
// ksp_send body, credit and close, error codes, and binary classification.
// The real ChannelTransport and KspClientCore (KAI-078) replace the fakes in
// an integration test once they reach main.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bridgeError, tauriHost } from "../dist/renderer/bridge/tauri.js";

const HELLO = { daemon_epoch: 3, daemon_state: "ready" };
const BIN = { output: 0x11, snapshot_chunk: 0x12 };

function fakes({ open = async () => ({ conn_id: 1, hello: HELLO }) } = {}) {
  const calls = [];
  const state = { transports: [], clients: [] };
  const core = {
    channel: () => ({ onmessage: () => {} }),
    invoke: async (cmd, args, options) => {
      calls.push({ cmd, args, options });
      if (cmd === "ksp_open") return open(args);
      if (cmd === "daemon_status") return { state: "ready", remediation: null };
      if (cmd === "daemon_ensure_started") throw { code: "E_DAEMON_UNAVAILABLE", message: "unit missing" };
      return undefined;
    },
  };
  class ChannelTransport {
    constructor(options) { this.options = options; this.closed = false; state.transports.push(this); }
  }
  class KspClientCore {
    constructor(transport, options) {
      this.transport = transport; this.options = options; this.closes = 0;
      this.closed = new Promise((resolve) => { this.end = resolve; });
      state.clients.push(this);
    }
    request(type, body) { return this.transport.options.send(new TextEncoder().encode(type)).then(() => ({ ok: true, body: { type, body } })); }
    event() {}
    input() {}
    close() { this.closes += 1; void this.transport.options.close(); this.end(); }
  }
  return { core, web: { ChannelTransport, KspClientCore, BIN }, calls, state };
}

test("ksp_open passes kind and the channel, and the client starts pre-authenticated", async () => {
  const f = fakes();
  const host = tauriHost(f.core, f.web);
  const seen = [];
  const { conn, hello } = await host.open("terminal", { onEvent: () => {}, onBinary: (b) => seen.push(b) });
  assert.deepEqual(hello, HELLO);
  const open = f.calls.find((c) => c.cmd === "ksp_open");
  assert.equal(open.args.kind, "terminal");
  assert.equal(open.args.channel, f.state.transports[0].options.channel, "the transport owns the channel passed to ksp_open");
  assert.deepEqual(f.state.clients[0].options.preauthenticated, { hello: HELLO });

  await conn.request("session.attach", {});
  const send = f.calls.find((c) => c.cmd === "ksp_send");
  assert.ok(send.args instanceof Uint8Array, "frame bytes go as the raw body");
  assert.deepEqual(send.options, { headers: { "kairos-conn-id": "1" } });

  await f.state.transports[0].options.credit(512);
  assert.deepEqual(f.calls.find((c) => c.cmd === "ksp_credit").args, { conn_id: 1, bytes: 512 });

  const payload = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
  f.state.clients[0].options.onBinary({ binType: BIN.output, sessionId: "s", runtimeEpoch: 1, position: 40, payload });
  f.state.clients[0].options.onBinary({ binType: BIN.snapshot_chunk, sessionId: "s", runtimeEpoch: 1, position: 0, payload });
  f.state.clients[0].options.onBinary({ binType: 0x01, sessionId: "s", runtimeEpoch: 1, position: 0, payload });
  assert.deepEqual(seen.map((b) => [b.kind, b.position, [...new Uint8Array(b.bytes)]]), [["output", 40, [1, 2, 3]], ["snapshot_chunk", 0, [1, 2, 3]]]);

  conn.close();
  assert.deepEqual(f.calls.filter((c) => c.cmd === "ksp_close").map((c) => c.args), [{ conn_id: 1 }]);
});

test("a ksp_open refusal keeps its code", async () => {
  const f = fakes({ open: async () => { throw { code: "E_LIMIT_CONNECTIONS", message: "kairosd is at max_connections" }; } });
  await assert.rejects(tauriHost(f.core, f.web).open("control", { onEvent() {} }), (e) => e.code === "E_LIMIT_CONNECTIONS");
});

test("a relay refusal of ksp_send reaches the caller as E_IPC_DENIED", async () => {
  const f = fakes();
  f.core.invoke = ((inner) => async (cmd, args, options) => {
    if (cmd === "ksp_send") throw "E_IPC_DENIED: agent.report is not allowed";
    return inner(cmd, args, options);
  })(f.core.invoke);
  const { conn } = await tauriHost(f.core, f.web).open("control", { onEvent() {} });
  await assert.rejects(conn.request("agent.report", {}), (e) => e.code === "E_IPC_DENIED" && /not allowed/.test(e.message));
});

test("daemon commands map to M13 section 8 and keep error codes", async () => {
  const f = fakes();
  const host = tauriHost(f.core, f.web);
  assert.deepEqual(await host.daemonStatus(), { state: "ready", remediation: null });
  await assert.rejects(host.daemonEnsureStarted(), (e) => e.code === "E_DAEMON_UNAVAILABLE" && e.message === "unit missing");
});

test("bridgeError reads object, prefixed-string, and plain failures", () => {
  assert.equal(bridgeError({ code: "E_IPC_SENDER", message: "m" }).code, "E_IPC_SENDER");
  assert.equal(bridgeError(new Error("E_IPC_DENIED: no")).code, "E_IPC_DENIED");
  assert.equal(bridgeError("socket gone").code, "E_DAEMON_UNAVAILABLE");
});

test("daemon_status passes the Rust DaemonStatus through as camelCase JSON (KAI-079 daemon.rs)", async () => {
  // The exact serialization daemon.rs's own test asserts.
  const wire = { state: "ready", remediation: null, hello: null, startedBy: "already-running", elapsedMs: 4 };
  const f = fakes();
  f.core.invoke = async (cmd, args) => { assert.equal(args, undefined, `${cmd} takes no arguments`); return wire; };
  const host = tauriHost(f.core, f.web);
  assert.deepEqual(await host.daemonStatus(), wire);
  assert.deepEqual(await host.daemonEnsureStarted(), wire);
});

test("KAI-102: provider_status and provider_sign_in send only the provider name", async () => {
  // The exact serialization accounts.rs StatusResult uses (serde camelCase).
  const wire = { exitCode: 0, stdout: '{"loggedIn": true}', stderr: "", timedOut: false };
  const seen = [];
  const f = fakes();
  f.core.invoke = async (cmd, args) => { seen.push({ cmd, args }); if (cmd === "provider_sign_in") throw { code: "E_SIGN_IN_FAILED", message: "Terminal did not open." }; return wire; };
  const host = tauriHost(f.core, f.web);
  assert.deepEqual(await host.accounts.status("claude"), wire);
  await assert.rejects(host.accounts.signIn("kimi"), (error) => error.code === "E_SIGN_IN_FAILED" && /Terminal/.test(error.message));
  assert.deepEqual(seen, [{ cmd: "provider_status", args: { provider: "claude" } }, { cmd: "provider_sign_in", args: { provider: "kimi" } }]);
});

test("KAI-306: node_sign_in sends only the node and the provider", async () => {
  const seen = [];
  const f = fakes();
  f.core.invoke = async (cmd, args) => { seen.push({ cmd, args }); };
  await tauriHost(f.core, f.web).accounts.nodeSignIn("build-2", "antigravity");
  assert.deepEqual(seen, [{ cmd: "node_sign_in", args: { node: "build-2", provider: "antigravity" } }]);
});

test("KAI-240: failure_reports reads the saved choice, or sends one to save", async () => {
  const seen = [];
  const f = fakes();
  f.core.invoke = async (cmd, args) => { seen.push({ cmd, args }); return args.mode ?? "ask"; };
  const host = tauriHost(f.core, f.web);
  assert.equal(await host.accounts.failureReports(), "ask");
  assert.equal(await host.accounts.failureReports("auto"), "auto");
  assert.deepEqual(seen, [{ cmd: "failure_reports", args: { mode: null } }, { cmd: "failure_reports", args: { mode: "auto" } }]);
});
