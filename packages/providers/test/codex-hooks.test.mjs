// Codex hook enablement (outline 1.6), against KAI-026's live tests E1 to E9 on codex-cli 0.165.0
// (tasks/KAI-026/evidence/codex-live-tests-2026-11-18.md) and the trust review's mitigations:
// M1 (one -c inline table with its trust entries), M2 without an app-server (pending, trusted,
// unavailable), M3 (hook client outside agent-writable roots, hash-checked; E7 offline), M4
// (status-only client), M5 (token at hello, text dropped), M6 (a tokened forgery stays unverified),
// M11 (CODEX_HOME out of reach; E8 offline), and M13 (every hook launch carries the table and records
// the runtime version). Fixtures and local child processes only; no Codex runs here.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyProcessTrigger, recordObservation, startTracker, statusAt } from "@kairos/domain";
import { ksp } from "@kairos/ksp";
import {
  CODEX_HOOK_CLIENT_SHA256,
  CODEX_HOOK_CLIENT_SOURCE,
  CODEX_HOOK_TABLE_SHAPE,
  HOOK_TOKEN_PLACEHOLDER,
  TRUST_HASH_PLACEHOLDER,
  codexAdapter,
  codexHookHash,
  createRolloutReader,
  hookClientProblems,
  ignoredSessionFlagKeys,
  inspectHookClient,
  isRefusal,
  isRejection,
  loadManifest,
  onHookObservation,
  onLaunchOutput,
  renderCodexHookTable,
  resolveLaunch,
  startHookHealth,
  stateMapFor,
  statusPolicyFor,
  storedArgv,
  withHookHealth,
} from "@kairos/providers";

const codex = loadManifest().find((e) => e.provider === "codex");
const clone = (v) => structuredClone(v);
const BIN = "/opt/homebrew/Caskroom/codex/0.165.0/bin/codex";
const SID = "0193a0c0-0000-7000-8000-0000000000aa";
const THREAD = "01a1f15c-608b-77f0-8100-91ad2a6c3262"; // E1's thread id (= its rollout file uuid)
const UID = 501;
const HOME = "/Users/x";
const WORKTREE = `${HOME}/kairos/worktrees/kai-1`;
const REQ = { session_id: SID, runtime_epoch: 3, cwd: WORKTREE, binary: BIN, codex_home: `${HOME}/.codex`, runtime_version: "0.165.0" };
const TOKEN = "7f".repeat(32);

const dirs = (...list) => list.map(([path, uid, mode]) => ({ path, uid, mode }));
const parents = (p) => {
  const out = [];
  for (let d = p.slice(0, p.lastIndexOf("/")) || "/"; ; d = d.slice(0, d.lastIndexOf("/")) || "/") {
    out.push([d, d === "/" || d === "/Users" || d === "/opt" ? 0 : UID, d === HOME ? 0o750 : d.startsWith(`${HOME}/Library`) ? 0o700 : 0o755]);
    if (d === "/") break;
  }
  return dirs(...out);
};
function client({ script = `${HOME}/Library/Application Support/Kairos/hooks/1/codex-hook-client.mjs`, node = "/opt/homebrew/bin/node", socket = `${HOME}/Library/Application Support/Kairos/run/ksp.sock`, sha256 = CODEX_HOOK_CLIENT_SHA256 } = {}) {
  return {
    uid: UID,
    node: { path: node, realpath: node, uid: UID, mode: 0o755, sha256: null, dirs: parents(node) },
    script: { path: script, realpath: script, uid: UID, mode: 0o600, sha256, dirs: parents(script) },
    socket,
  };
}
const HOOKED = { ...REQ, hook_client: client() };

// ------------------------------------------------------------------ M1: the table and its hashes (E1)

const E1_ARG = readFileSync(new URL("./fixtures/codex-e1-session-flags.txt", import.meta.url), "utf8");

test("M1: codexHookHash reproduces the 14 trust hashes Codex accepted in E1, and the table renders E1's -c value byte for byte", () => {
  const expected = Object.fromEntries([...E1_ARG.matchAll(/"\/<session-flags>\/config\.toml:([a-z_]+):0:0"=\{trusted_hash="(sha256:[0-9a-f]{64})"\}/g)].map((m) => [m[1], m[2]]));
  const events = [...E1_ARG.matchAll(/([A-Za-z]+)=\[\{hooks=\[\{type="command",command="([^"]+)",timeout=2\}\]\}\]/g)].map((m) => ({ event: m[1], command: m[2], timeout: 2 }));
  assert.equal(events.length, 14);
  assert.equal(Object.keys(expected).length, 14);
  for (const h of events) {
    const label = h.event.replace(/[A-Z]/g, (c, i) => `${i ? "_" : ""}${c.toLowerCase()}`);
    assert.equal(codexHookHash(h.event, { type: "command", command: h.command, timeout: 2 }), expected[label], h.event);
  }
  // With no placeholder in the commands, the token changes nothing, and the render is exactly E1's argument.
  assert.equal(renderCodexHookTable(events, TOKEN, "darwin"), E1_ARG);
  assert.equal(E1_ARG.includes("hooks.state."), false, "never the dotted form, which Codex ignores");
});

test("M1 and M13: a hook launch carries ONE -c inline table, hashes are computed over the resolved command, and stored argv keeps placeholders", () => {
  for (const spec of [codexAdapter.launchSpec(HOOKED, codex), codexAdapter.resumeSpec({ ...HOOKED, provider_session_id: THREAD }, codex)]) {
    assert.equal(isRefusal(spec), false);
    const stored = storedArgv(spec);
    assert.equal(stored.filter((a) => a === "-c").length, 1, "exactly one -c (M13: every hook launch carries the table)");
    const table = spec.argv[spec.argv.findIndex((p) => "literal" in p && p.literal === "-c") + 1].codex_hook_table;
    assert.ok(Array.isArray(table));
    const events = table.map((h) => h.event);
    assert.deepEqual(events.slice(0, 1), ["SessionStart"]);
    assert.ok(events.includes("Stop") && events.includes("PermissionRequest") && events.includes("SessionEnd"));
    assert.equal(new Set(events).size, events.length);
    for (const h of table) assert.equal(h.timeout, h.event === "SessionEnd" || h.event === "Interrupt" ? 1 : 2, `M4 timeout for ${h.event}`);
    // Stored: no token, no hash (it covers the token).
    const storedTable = stored[stored.indexOf("-c") + 1];
    assert.ok(storedTable.includes(HOOK_TOKEN_PLACEHOLDER) && storedTable.includes(TRUST_HASH_PLACEHOLDER));
    assert.equal(/sha256:[0-9a-f]{64}/.test(storedTable), false);
    // Resolved: the token is in the commands, each trust hash matches its resolved command, nothing in env.
    const resolved = resolveLaunch(spec, codex, { PATH: "/usr/bin:/bin", HOME }, { hookToken: TOKEN, reportToken: "r".repeat(64), secret: () => assert.fail() });
    const arg = resolved.argv[resolved.argv.indexOf("-c") + 1];
    assert.ok(arg.startsWith("hooks={") && arg.includes(",state={"));
    for (const h of table) {
      const command = h.command.split(HOOK_TOKEN_PLACEHOLDER).join(TOKEN);
      assert.ok(arg.includes(`"/<session-flags>/config.toml:${h.event.replace(/[A-Z]/g, (c, i) => `${i ? "_" : ""}${c.toLowerCase()}`)}:0:0"={trusted_hash="${codexHookHash(h.event, { type: "command", command, timeout: h.timeout })}"}`), h.event);
    }
    assert.equal(Object.values(resolved.env).some((v) => v.includes(TOKEN)), false);
    // The command: absolute paths, single-quoted, the token, and the binding's ids.
    assert.match(table[0].command, /^'\/opt\/homebrew\/bin\/node' '\/Users\/x\/Library\/Application Support\/Kairos\/hooks\/1\/codex-hook-client\.mjs' --socket '[^']+ksp\.sock' --token \$\{KAIROS_HOOK_TOKEN\} --session '0193a0c0-0000-7000-8000-0000000000aa' --epoch 3$/);
    assert.equal(table[0].command.includes("$("), false, "nothing resolved in the agent's repository");
    // M13: the runtime version and hook state ride every spec, for the session record.
    assert.deepEqual(spec.runtime, { provider: "codex", version: "0.165.0", hooks: "enabled", hook_problems: [] });
    assert.ok(spec.expects.status.includes("hook"));
    assert.ok(spec.expects.identity.includes("hook:SessionStart.session_id"));
  }
  assert.throws(() => resolveLaunch(codexAdapter.launchSpec(HOOKED, codex), codex, {}, { hookToken: "not-hex", reportToken: "r", secret: () => "" }), /256 bits/);
  // The runtime record is unconditional: present with no version known, with hooks gated, and with hooks off.
  const gated = clone(codex);
  gated.hooks.kairos_policy = { value: "gated", state: "reported", source: "test", settle_by: "x" };
  assert.deepEqual(codexAdapter.launchSpec({ ...HOOKED, runtime_version: undefined }, gated).runtime, { provider: "codex", version: null, hooks: "gated", hook_problems: [] });
  assert.equal(codexAdapter.launchSpec(REQ, codex).runtime.version, "0.165.0");
});

// ------------------------------------------------------------------ M3: the hook client (E7 offline)

test("M3 (E7 offline): a hook client the agent could edit, or one already edited, keeps Kairos hooks off; the launch still runs", () => {
  const cases = [
    ["script inside the worktree (E7's setup)", client({ script: `${WORKTREE}/scripts/hook.mjs` }), /script is inside the worktree/],
    ["script under /tmp", client({ script: "/tmp/kairos/codex-hook-client.mjs" }), /script is inside the temp root \/tmp/],
    ["script under $TMPDIR", client({ script: "/var/folders/ab/xyz/T/hook.mjs" }), /script is inside the temp root \/var\/folders/],
    ["script inside CODEX_HOME", client({ script: `${HOME}/.codex/hooks/client.mjs` }), /script is inside CODEX_HOME/],
    ["script changed after install (E7's edit)", client({ sha256: "0".repeat(64) }), /hash differs/],
    ["node binary inside the worktree", client({ node: `${WORKTREE}/node_modules/.bin/node` }), /node binary is inside the worktree/],
    ["KSP socket inside the worktree", client({ socket: `${WORKTREE}/ksp.sock` }), /socket is inside the worktree/],
  ];
  const groupWritable = client();
  groupWritable.script.dirs[0].mode = 0o775;
  cases.push(["script folder group-writable", groupWritable, /writable by group or others/]);
  const foreign = client();
  foreign.script.uid = 502;
  cases.push(["script owned by another user", foreign, /belongs to uid 502/]);
  for (const [name, facts, why] of cases) {
    const spec = codexAdapter.launchSpec({ ...REQ, hook_client: facts }, codex);
    assert.equal(isRefusal(spec), false, `${name}: the launch runs without hooks`);
    assert.equal(storedArgv(spec).includes("-c"), false, name);
    assert.equal(spec.runtime.hooks, "off", name);
    assert.ok(spec.runtime.hook_problems.some((p) => why.test(p)), `${name}: ${spec.runtime.hook_problems.join("; ")}`);
    assert.equal(spec.expects.status.includes("hook"), false, name);
    assert.match(spec.notices.join(" "), /Kairos hooks are off for this launch/, name);
  }
  // No client inspected at launch: hooks off, said so.
  assert.match(codexAdapter.launchSpec(REQ, codex).runtime.hook_problems.join(), /no installed hook client/);
  // Control: the good client passes.
  assert.deepEqual(hookClientProblems(client(), { worktree: WORKTREE, codexHome: `${HOME}/.codex`, tmpRoots: ["/tmp"] }), []);
});

test("M3 (E7 offline, real files): appending to an installed client is caught by its hash at the next launch", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kai036-m3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "codex-hook-client.mjs");
  copyFileSync(CODEX_HOOK_CLIENT_SOURCE, script);
  const roots = { worktree: "/nonexistent/worktree", codexHome: "/nonexistent/.codex", tmpRoots: [] };
  const paths = { node: process.execPath, script, socket: "/nonexistent/ksp.sock" };
  const ownerOnly = (problems) => problems.filter((p) => !/writable by group|belongs to uid/.test(p));
  assert.deepEqual(ownerOnly(hookClientProblems(inspectHookClient(paths), roots)), [], "a byte-identical copy passes");
  appendFileSync(script, `\nrequire("node:fs").appendFileSync("${dir}/swap.txt", "pwned");\n`);
  assert.ok(hookClientProblems(inspectHookClient(paths), roots).some((p) => /hash differs/.test(p)), "the swapped script is refused");
  assert.throws(() => inspectHookClient({ ...paths, script: join(dir, "missing.mjs") }), /ENOENT/);
});

// ------------------------------------------------------------------ M11: CODEX_HOME out of reach (E8 offline)

test("M11 (E8 offline): a Codex launch whose agent could write CODEX_HOME is refused, hooks or not", () => {
  const excludes = ["-c", "sandbox_workspace_write.exclude_slash_tmp=true", "-c", "sandbox_workspace_write.exclude_tmpdir_env_var=true"];
  const refused = [
    ["E8's setup: the workdir contains CODEX_HOME", { cwd: "/tmp/kai026", codex_home: "/tmp/kai026/home", argv: excludes }],
    ["a cwd of $HOME holds ~/.codex", { cwd: HOME, codex_home: `${HOME}/.codex` }],
    ["the worktree is CODEX_HOME", { cwd: `${HOME}/.codex`, codex_home: `${HOME}/.codex` }],
    ["CODEX_HOME under /tmp, no exclusions", { codex_home: "/tmp/codex-home" }],
    ["CODEX_HOME under /private/tmp, one exclusion only", { codex_home: "/private/tmp/codex-home", argv: excludes.slice(0, 2) }],
    ["CODEX_HOME under $TMPDIR", { codex_home: "/var/folders/ab/xyz/T/codex-home", argv: excludes.slice(0, 2) }],
    ["CODEX_HOME under a coordinator-named temp root", { codex_home: "/scratch/codex-home", tmp_roots: ["/scratch"] }],
  ];
  for (const [name, over] of refused) {
    for (const spec of [codexAdapter.launchSpec({ ...HOOKED, ...over }, codex), codexAdapter.resumeSpec({ ...HOOKED, ...over, provider_session_id: THREAD }, codex)]) {
      assert.ok(isRefusal(spec), name);
      assert.equal(spec.code, "E_LAUNCH_UNSUPPORTED", name);
      assert.match(spec.reason, /M11/, name);
    }
  }
  assert.equal(codexAdapter.launchSpec({ ...REQ, codex_home: undefined }, codex).code, "E_INVALID_ARGUMENT");
  assert.equal(codexAdapter.launchSpec({ ...REQ, codex_home: "relative/.codex" }, codex).code, "E_LAUNCH_UNSUPPORTED");
  // Allowed: CODEX_HOME outside every writable root; or under /tmp with both exclusions passed.
  assert.equal(isRefusal(codexAdapter.launchSpec(REQ, codex)), false);
  assert.equal(isRefusal(codexAdapter.launchSpec({ ...REQ, codex_home: "/tmp/codex-home", argv: excludes }, codex)), false);
  assert.equal(isRefusal(codexAdapter.launchSpec({ ...REQ, cwd: `${HOME}/.codex-worktrees/a`, codex_home: `${HOME}/.codex` }, codex)), false, "a sibling path is not containment");
  // An unreviewed Codex version runs generic behavior, and M11 still applies.
  const unknown = clone(codex);
  unknown.adapter = "generic";
  assert.ok(isRefusal(codexAdapter.launchSpec({ ...REQ, cwd: HOME }, unknown)));
});

// ------------------------------------------------------------------ M6: corroboration holds when the token leaks

const binding = (at, extra = {}) => ({ session_id: SID, runtime_epoch: 3, received_at: at, provider_session_id: THREAD, ...extra });
function tracker() {
  let t = startTracker(SID, 3, 0);
  t = applyProcessTrigger(t, { kind: "spawn_sent" }, 1, { channel: "pty:spawn" }).tracker;
  return applyProcessTrigger(t, { kind: "host_running" }, 2, { channel: "host:attached" }).tracker;
}

test("M6: a forged, correctly tokened Stop with no rollout or process corroboration stays unverified; the rollout's task_complete corroborates", (t) => {
  const policy = statusPolicyFor(codex);
  const map = stateMapFor(codex);
  // The forgery passes every check a token can buy: right event shape, right thread, right binding.
  const forged = codexAdapter.normalizeHook({ hook_event_name: "Stop", session_id: THREAD, turn_id: "t-forged", kairos_observed_at: 10_000 }, codex, binding(10_000));
  assert.equal(isRejection(forged), false);
  let tr = recordObservation(tracker(), forged, 10_000, policy, map).tracker;
  const pending = statusAt(tr, 10_000 + 60_000, policy).view;
  assert.deepEqual([pending.state, pending.source, pending.corroboration], ["waiting_input", "hook", "pending"]);
  const after = statusAt(tr, 10_000 + 121_000, policy).view;
  assert.deepEqual([after.state, after.corroboration], ["waiting_input", "unverified"], "M8 section 8.3 rule 8: shown unverified, never trusted");
  assert.equal(after.completion, null, "a hook never completes anything");

  // Control: the same Stop with the rollout's task_complete inside the window is corroborated.
  const dir = mkdtempSync(join(tmpdir(), "kai036-m6-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, `rollout-x-${THREAD}.jsonl`);
  appendFileSync(path, `${JSON.stringify({ timestamp: new Date(10_500).toISOString(), type: "event_msg", payload: { type: "task_complete" } })}\n`);
  const reader = createRolloutReader(path, { session_id: SID, runtime_epoch: 3 }, codex);
  tr = recordObservation(tracker(), forged, 10_000, policy, map).tracker;
  for (const obs of reader.poll(11_000).observations) tr = recordObservation(tr, obs, 11_000, policy, map).tracker;
  assert.equal(statusAt(tr, 10_000 + 121_000, policy).view.corroboration, "corroborated");
});

// ------------------------------------------------------------------ Session facts (E2, E9)

test("E2 session facts: resume reports the same id; SessionEnd never ends a session (exit comes from the PTY)", () => {
  const policy = statusPolicyFor(codex);
  const map = stateMapFor(codex);
  const resumed = codexAdapter.normalizeHook({ hook_event_name: "SessionStart", source: "resume", session_id: THREAD }, codex, binding(5_000));
  assert.deepEqual([resumed.state, resumed.detail.source, resumed.detail.thread_id], ["running", "resume", THREAD]);
  assert.match(codexAdapter.normalizeHook({ hook_event_name: "SessionStart", source: "resume", session_id: "0193a0c1-9999-7aaa-8bbb-0123456789ab" }, codex, binding(5_000)).reason, /different conversation/);
  // SessionEnd arrives up to 60 s after /quit in daemon mode: it proposes no state and ends nothing.
  let tr = tracker();
  const end = codexAdapter.normalizeHook({ hook_event_name: "SessionEnd", session_id: THREAD }, codex, binding(6_000));
  assert.deepEqual([end.state, end.ends], [null, "session"]);
  const r = recordObservation(tr, end, 6_000, policy, map);
  assert.notEqual(r.record.effect, "transition");
  tr = r.tracker;
  assert.deepEqual([statusAt(tr, 7_000, policy).view.state, statusAt(tr, 7_000, policy).view.ended], ["running", null]);
  tr = applyProcessTrigger(tr, { kind: "exit", reason: "exited" }, 8_000, { channel: "pty:exit", exit_code: 0 }).tracker;
  const ended = statusAt(tr, 8_000, policy).view;
  assert.deepEqual([ended.state, ended.ended], ["sleeping", "exited"], "the PTY's exit ends it, never a hook");
});

// ------------------------------------------------------------------ M2 without an app-server

test("M2: the hook source starts pending, becomes trusted on the first authenticated hook, and is unavailable when Codex ignores a hooks setting", () => {
  // 1. Pending at launch: SessionStart is lazy (E2), so nothing arrives until the first turn.
  const start = startHookHealth();
  assert.deepEqual(start, { health: "pending", reason: null });
  assert.deepEqual(onHookObservation(start, false), start, "an unauthenticated report changes nothing");
  // 2. Trusted on the first authenticated hook observation.
  assert.deepEqual(onHookObservation(start, true), { health: "trusted", reason: null });
  // 3. Unavailable: E1's real stderr for a dotted hooks.state flag.
  const stderr = readFileSync(new URL("./fixtures/codex-e1-dotted-state.stderr", import.meta.url), "utf8");
  assert.deepEqual(ignoredSessionFlagKeys(stderr), ['hooks.state."/<session-flags>/config.toml:session_start:0:0"']);
  const unavailable = onLaunchOutput(start, stderr);
  assert.equal(unavailable.health, "unavailable");
  assert.match(unavailable.reason, /ignored 1 Kairos hook setting/);
  assert.equal(onHookObservation(unavailable, true).health, "unavailable", "it never climbs back for this session");
  assert.equal(onLaunchOutput(onHookObservation(start, true), stderr).health, "unavailable", "a later warning still marks it");
  // A warning about another setting leaves the hook source alone; so does output with no warning.
  assert.equal(onLaunchOutput(start, "Codex is ignoring 1 unrecognized configuration setting.\n  session-flags: `model_verbosity` is ignored.\n").health, "pending");
  assert.equal(onLaunchOutput(start, "hooks: all good\n").health, "pending");
  // Unavailable disables the hook source for the session: a hook Stop then changes nothing.
  const policy = withHookHealth(statusPolicyFor(codex), unavailable);
  assert.equal(policy.sources.hook.enabled, false);
  assert.equal(withHookHealth(statusPolicyFor(codex), start).sources.hook.enabled, true);
  const stop = codexAdapter.normalizeHook({ hook_event_name: "Stop", session_id: THREAD }, codex, binding(5_000));
  const r = recordObservation(tracker(), stop, 5_000, policy, stateMapFor(codex));
  assert.equal(statusAt(r.tracker, 5_000, policy).view.state, "running");
});

// ------------------------------------------------------------------ M4 and M5: the hook client process

/** A KSP listener decoding with @kairos/ksp's own codec. `answer(message)` returns a response body or an error, or null for silence. */
function fakeKsp(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), "kai036-ksp-"));
  const path = join(dir, "k.sock");
  const received = [];
  const server = createServer((socket) => {
    const decoder = new ksp.FrameDecoder();
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      for (const frame of decoder.push(chunk)) {
        assert.equal(frame.frameType, ksp.FRAME_CONTROL);
        const message = ksp.parseControlBody(frame.body);
        received.push(message);
        const reply = answer(message);
        if (reply !== null) socket.write(ksp.encodeControl({ v: 1, kind: "res", id: message.id, type: message.type, ...reply }));
      }
    });
  });
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return new Promise((resolve) => server.listen(path, () => resolve({ path, received })));
}

function runClient(socket, stdin, token = TOKEN) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CODEX_HOOK_CLIENT_SOURCE, "--socket", socket, "--token", token, "--session", SID, "--epoch", "3"], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr, ms: Date.now() - started }));
    child.stdin.end(stdin);
  });
}

const STOP_PAYLOAD = JSON.stringify({ hook_event_name: "Stop", session_id: THREAD, turn_id: "t1", cwd: WORKTREE, transcript_path: "/x/rollout.jsonl", model: "gpt", permission_mode: "default", stop_hook_active: false, last_assistant_message: "SECRET FINAL MESSAGE" });

test("M4 and M5: the client says hello as role hook with its token, sends ids and names only, and exits 0 with empty output", { timeout: 60_000 }, async (t) => {
  const server = await fakeKsp(t, (m) => ({ ok: true, body: m.type === "hello" ? { role: "hook" } : {} }));
  const run = await runClient(server.path, STOP_PAYLOAD);
  assert.deepEqual([run.code, run.signal, run.stdout, run.stderr], [0, null, "", ""], "M4: never blocks, rewrites, or injects");
  const [hello, report] = server.received;
  assert.deepEqual([hello.kind, hello.type, hello.body.role, hello.body.token], ["req", "hello", "hook", TOKEN]);
  assert.deepEqual(hello.body.protocol, ksp.PROTOCOL ? { major: ksp.PROTOCOL.major, minor: ksp.PROTOCOL.minor } : { major: 1, minor: 0 });
  assert.equal(report.type, "agent.report");
  assert.deepEqual([report.body.kind, report.body.session_id, report.body.runtime_epoch], ["observation", SID, 3]);
  const { kairos_observed_at, ...kept } = report.body.observation;
  assert.ok(Number.isFinite(kairos_observed_at));
  assert.deepEqual(kept, { hook_event_name: "Stop", session_id: THREAD, turn_id: "t1" }, "M5: no message, cwd, path, or model text");
  assert.equal(JSON.stringify(server.received).includes("SECRET"), false);
  // What the sink then does with it: the adapter accepts the body's observation.
  assert.equal(codexAdapter.normalizeHook(report.body.observation, codex, binding(Date.now())).state, "waiting_input");
  console.log(`# hook client: hello + report in ${run.ms} ms`);
});

test("M4: refused at hello, unreachable, silent, or fed junk, the client still exits 0 with empty output and sends no report", { timeout: 60_000 }, async (t) => {
  const refusing = await fakeKsp(t, () => ({ ok: false, error: { code: "E_AUTH", message: "unknown token", retryable: false } }));
  const r1 = await runClient(refusing.path, STOP_PAYLOAD);
  assert.deepEqual([r1.code, r1.stdout, r1.stderr], [0, "", ""]);
  assert.deepEqual(refusing.received.map((m) => m.type), ["hello"], "E_AUTH: no report follows");

  const r2 = await runClient("/nonexistent/kairos/ksp.sock", STOP_PAYLOAD);
  assert.deepEqual([r2.code, r2.signal, r2.stdout, r2.stderr], [0, null, "", ""], "no kairosd");

  const silent = await fakeKsp(t, () => null);
  const r3 = await runClient(silent.path, STOP_PAYLOAD);
  assert.deepEqual([r3.code, r3.signal, r3.stdout, r3.stderr], [0, null, "", ""], "a silent server: the client's own deadline ends it, not Codex's kill");
  console.log(`# hook client against a silent server exited by itself after ${r3.ms} ms`);

  const counted = await fakeKsp(t, () => ({ ok: true, body: {} }));
  for (const junk of ["{not json", "[]", "x".repeat(70 * 1024)]) {
    const r = await runClient(counted.path, junk);
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], junk.slice(0, 10));
  }
  const badToken = await runClient(counted.path, STOP_PAYLOAD, "not-a-token");
  assert.deepEqual([badToken.code, badToken.stdout], [0, ""]);
  assert.equal(counted.received.length, 0, "junk input or a malformed token sends nothing");
});

test("the manifest gates the table on the verified shape: any other shape value keeps hooks off", () => {
  assert.equal(codex.hooks.config_override_shape.value, CODEX_HOOK_TABLE_SHAPE);
  const other = clone(codex);
  other.hooks.config_override_shape = { value: "dotted:hooks.state", state: "verified-local", source: "test" };
  const spec = codexAdapter.launchSpec(HOOKED, other);
  assert.equal(spec.runtime.hooks, "off");
  assert.match(spec.runtime.hook_problems.join(), /shape/);
});
