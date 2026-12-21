// KAI-218: Antigravity CLI. Record and payload shapes are agy 1.5.30's, from stub-driven TUI runs (2026-12-15).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  antigravityAdapter, antigravityContextParts, antigravityResumedSessionId, antigravityTranscriptPath, antigravityUserText, CODEX_HOOK_CLIENT_SHA256, CODEX_HOOK_CLIENT_SOURCE,
  isRefusal, isRejection, launchPromptText, loadManifest, resolveLaunch, reviewedVersions, selectEntry, statusPolicyFor, storedArgv,
} from "@kairos/providers";
import { recordObservation, startTracker, applyProcessTrigger, viewAt } from "@kairos/domain";

const manifest = () => loadManifest().find((e) => e.provider === "antigravity");
const manifest16 = () => selectEntry(loadManifest(), "antigravity", "1.6.0", "macos");
const rt = "/Users/test/Library/Application Support/Kairos/runtimes/r1";
const dirs = [{ path: "/", uid: 0, mode: 0o755 }];
const client = {
  node: { path: "/opt/node", realpath: "/opt/node", uid: 501, mode: 0o755, dirs, sha256: null },
  script: { path: "/support/it's/client.mjs", realpath: "/support/it's/client.mjs", uid: 501, mode: 0o600, dirs, sha256: CODEX_HOOK_CLIENT_SHA256 },
  socket: "/support/ksp.sock", uid: 501,
};
const req = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 3, binary: "/opt/homebrew/bin/agy", cwd: "/work/agent", runtime_version: "1.5.30", runtime_dir: rt, hook_client: client };
const withContext = { ...req, context: { text: "Synthetic engineering contract", path: `${rt}/kairos-context.md` } };
const conversation = "512d7d63-e859-4442-a954-30b77cfd8f75";
const settingsOf = (spec) => { const argv = storedArgv(spec); return JSON.parse(argv[argv.indexOf("--settings") + 1]); };
const probe = (stdout, extra = {}) => antigravityAdapter.probe({ os: "macos", binary: req.binary, run: async () => ({ code: 0, stdout, stderr: "", timedOut: false, ...extra }) });

test("Antigravity matches only the reviewed versions, and a refusal names them (KAI-305)", async () => {
  for (const out of ["1.5.30\n", "1.5.32\n", "1.6.0\n"]) assert.equal((await probe(out)).matched, true, out);
  assert.equal((await probe("1.5.30\n")).entry.reviewed.by_task, "KAI-218");
  assert.equal((await probe("1.6.0\n")).entry.reviewed.by_task, "KAI-305");
  for (const out of ["1.5.29\n", "1.6.1\n", "1.7.0\n", "agy 1.5.30\n", ""]) {
    const p = await probe(out);
    assert.equal(p.matched, false, out);
    const refused = antigravityAdapter.launchSpec({ ...req, runtime_version: p.version }, p.entry);
    assert.equal(refused.code, "E_LAUNCH_UNSUPPORTED");
    assert.equal(refused.reason, p.notice);
    assert.equal(p.notice, `Kairos supports Antigravity CLI 1.5.30 to 1.6.0 on macOS; ${p.version === null ? "this binary's version could not be read" : `this one is ${p.version}`}.`);
  }
  assert.equal((await probe("1.5.30\n", { timedOut: true })).matched, false);
});

test("the supported versions come from the manifest ranges, adjoining ones joined", () => {
  const of = (...ranges) => reviewedVersions(ranges.map((version_range) => ({ provider: "p", os: "macos", version_range })), "p", "macos");
  assert.equal(of(">=1.6.0 <1.6.1", ">=1.5.30 <1.6.0"), "1.5.30 to 1.6.0");
  assert.equal(of(">=1.5.30 <1.6.0"), "1.5.30 or later, before 1.6.0");
  assert.equal(of(">=1.0.2 <1.0.3", ">=2.0.0 <2.0.2"), "1.0.2 and 2.0.0 to 2.0.1");
  assert.equal(of("*"), "none");
});

test("1.6 launches and resumes stay one plain session whatever the user saved; 1.5, which refuses those settings, gets none (KAI-305)", () => {
  const resume = { ...withContext, provider_session_id: conversation };
  for (const spec of [antigravityAdapter.launchSpec(withContext, manifest16()), antigravityAdapter.resumeSpec(resume, manifest16())]) {
    assert.equal(isRefusal(spec), false);
    assert.equal(storedArgv(spec).filter((a) => a === "--no-server").length, 1);
    assert.deepEqual([settingsOf(spec).sharedServer, settingsOf(spec).agentViewOnStart], ["off", false]);
  }
  for (const spec of [antigravityAdapter.launchSpec(withContext, manifest()), antigravityAdapter.resumeSpec(resume, manifest())]) {
    assert.equal(storedArgv(spec).includes("--no-server"), false);
    assert.equal("sharedServer" in settingsOf(spec) || "agentViewOnStart" in settingsOf(spec), false);
  }
  for (const flag of ["--server", "--no-server", "--hub", "--hub-port=1"]) assert.equal(antigravityAdapter.launchSpec({ ...req, argv: [flag] }, manifest16()).code, "E_FORBIDDEN_FLAG", flag);
});

test("a launch trusts the worktree and Kairos's folder for this run, passes context outside the worktree, and keeps a dash prompt whole", () => {
  const spec = antigravityAdapter.launchSpec({ ...withContext, argv: ["--model", "gemini-4-neon", "--effort=high"], start_args: ["-i", "-dash prompt"] }, manifest());
  assert.equal(isRefusal(spec), false);
  const argv = storedArgv(spec);
  assert.deepEqual(argv.slice(0, 2), [req.binary, "--settings"]);
  assert.deepEqual(argv.slice(3), ["--add-dir", `${rt}/antigravity`, "--model", "gemini-4-neon", "--effort=high", "-i", "-dash prompt"]);
  assert.deepEqual(spec.files, [{ name: "antigravity/AGENTS.md", contents: "Synthetic engineering contract", mode: 0o600 }]);
  assert.deepEqual(settingsOf(spec).trustedWorkspaces, ["/work/agent", `${rt}/antigravity`]);
  assert.equal(argv.some((a) => a.includes("Synthetic engineering contract")), false);
  assert.equal(launchPromptText("antigravity", ["-i", "-dash prompt"]), "-dash prompt");
  assert.equal(launchPromptText("antigravity", ["-p", "x"]), null);
});

test("the status line command carries the hook token only at spawn, and a failed client check turns it off with a notice", () => {
  const m = manifest(); const spec = antigravityAdapter.launchSpec(req, m); const token = "a".repeat(64);
  assert.equal(spec.runtime.hooks, "enabled");
  const stored = settingsOf(spec).statusLine;
  assert.equal(stored.stack_with_default, true);
  assert.match(stored.command, /^'\/opt\/node' '\/support\/it'\\''s\/client\.mjs' --socket '\/support\/ksp\.sock' --token \$\{KAIROS_HOOK_TOKEN\} --session '0193a0c0-0000-7000-8000-0000000000aa' --epoch 3$/);
  const run = resolveLaunch(spec, m, { HOME: "/Users/test", GEMINI_API_KEY: "inherited" }, { reportToken: "report", hookToken: token, secret: () => { throw Error("unexpected"); } });
  assert.ok(JSON.parse(run.argv[2]).statusLine.command.includes(`--token ${token}`));
  assert.equal(run.env.GEMINI_API_KEY, undefined);
  for (const hook_client of [null, { ...client, script: { ...client.script, sha256: "0".repeat(64) } }]) {
    const off = antigravityAdapter.launchSpec({ ...req, hook_client }, m);
    assert.equal(off.runtime.hooks, "off");
    assert.equal(settingsOf(off).statusLine, undefined);
    assert.match(off.notices.join(), /status reports are off/);
    assert.deepEqual(off.expects.status, ["transcript", "process", "heuristic"]);
  }
});

test("each permission mode overrides a saved default, and bypass alone skips prompts", () => {
  const m = manifest();
  const run = (permissions) => { const s = antigravityAdapter.launchSpec({ ...req, permissions }, m); const { agentMode, toolPermission } = settingsOf(s); return [storedArgv(s).slice(3), agentMode, toolPermission]; };
  assert.deepEqual(run(undefined), [[], "", "request-review"]);
  assert.deepEqual(run("ask"), [[], "", "request-review"]);
  assert.deepEqual(run("acceptEdits"), [["--mode", "accept-edits"], "accept-edits", "request-review"]);
  assert.deepEqual(run("plan"), [["--mode", "plan"], "plan", "request-review"]);
  assert.deepEqual(run("auto"), [["--mode", "auto"], "auto", "request-review"]);
  assert.deepEqual(run("bypass"), [["--dangerously-skip-permissions"], undefined, undefined]);
});

test("owned, unreviewed and malformed arguments are refused", () => {
  const m = manifest();
  for (const argv of [["-p", "hi"], ["--print=hi"], ["-i", "hi"], ["-c"], ["-r", conversation], ["--conversation=x"], ["--settings", "{}"], ["--mode", "plan"], ["--dangerously-skip-permissions"], ["--add-dir", "/x"], ["--remote-control"], ["login"], ["--invented"], ["--model"], ["--model", "--effort"], ["--sandbox"]]) {
    assert.equal(isRefusal(antigravityAdapter.launchSpec({ ...req, argv }, m)), true, argv.join(" "));
  }
  for (const start_args of [["hello"], ["-p", "hello"], ["-i", "  "], ["-i", "a", "b"], ["-i", "a\0b"]]) assert.equal(isRefusal(antigravityAdapter.launchSpec({ ...req, start_args }, m)), true);
  for (const bad of [{ binary: "agy" }, { cwd: "rel" }, { session_id: "x" }, { runtime_epoch: 0 }, { runtime_dir: "/work/agent/rt" }, { runtime_dir: "/work" }]) assert.equal(antigravityAdapter.launchSpec({ ...withContext, ...bad }, m).code, "E_INVALID_ARGUMENT", JSON.stringify(bad));
  assert.equal(antigravityAdapter.launchSpec({ ...withContext, runtime_dir: undefined }, m).code, "E_INVALID_ARGUMENT");
});

test("resume names the recorded conversation, refreshes context and never replays the prompt", () => {
  const m = manifest();
  const spec = antigravityAdapter.resumeSpec({ ...withContext, provider_session_id: conversation, start_args: ["-i", "MUST NOT REPLAY"] }, m);
  const argv = storedArgv(spec);
  assert.deepEqual(argv.slice(1, 4), ["--conversation", conversation, "--settings"]);
  assert.equal(argv.includes("-i") || argv.includes("MUST NOT REPLAY"), false);
  assert.equal(spec.files.length, 1);
  assert.equal(antigravityResumedSessionId(argv, conversation), conversation);
  assert.equal(antigravityResumedSessionId(argv, "90c1747d-de38-456f-8b17-8d639d96b325"), null);
  assert.equal(antigravityResumedSessionId(storedArgv(antigravityAdapter.launchSpec(req, m)), conversation), null);
  for (const id of [null, "latest", "../x"]) assert.equal(antigravityAdapter.resumeSpec({ ...req, provider_session_id: id }, m).code, "E_RESUME_NOT_AVAILABLE");
});

test("context over agy's rule-file cap is split at line ends into more folders, with nothing lost", () => {
  const text = Array.from({ length: 1500 }, (_, i) => `Line ${i}: contexte synthétique, é.`).join("\n");
  const parts = antigravityContextParts(text);
  assert.ok(parts.length > 1);
  assert.equal(parts.join(""), text);
  assert.ok(parts.every((p) => Buffer.byteLength(p) < 24_000));
  const spec = antigravityAdapter.launchSpec({ ...withContext, context: { ...withContext.context, text } }, manifest());
  assert.deepEqual(spec.files.slice(0, 2).map((f) => f.name), ["antigravity/AGENTS.md", "antigravity-2/AGENTS.md"]);
  assert.deepEqual(settingsOf(spec).trustedWorkspaces.slice(1, 3), [`${rt}/antigravity`, `${rt}/antigravity-2`]);
});

const binding = { session_id: req.session_id, runtime_epoch: 3, received_at: 10_000 };
const line = (agent_state, extra = {}) => antigravityAdapter.normalizeHook({ agent_state, conversation_id: conversation, kairos_observed_at: 9_000, ...extra }, manifest(), binding);

test("status line states map to running, approval and idle; a start without a conversation is not an error", () => {
  for (const [state, want] of [["working", "running"], ["tool_use", "running"], ["idle", "waiting_input"], ["authenticating", null], ["something_new", null]]) assert.equal(line(state).state, want, state);
  const asked = line("tool_use", { tool_confirmation_pending: true });
  assert.deepEqual([asked.state, asked.provider_state, asked.detail.provider_session_id, asked.observed_at], ["waiting_approval", "tool_confirmation_pending", conversation, 9_000]);
  assert.deepEqual(line("idle", { conversation_id: "" }).detail, {});
  for (const bad of [null, [], {}, { agent_state: 1 }, { agent_state: "idle", conversation_id: "../x" }]) assert.equal(isRejection(antigravityAdapter.normalizeHook(bad, manifest(), binding)), true);
});

test("the shared hook client reports agy's status JSON without the account's email, title or quota", async (t) => {
  const dir = mkdtempSync("/tmp/agy-"); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frames = [];
  const frame = (m) => { const b = Buffer.from(JSON.stringify(m)); const h = Buffer.alloc(8); h.writeUInt32BE(b.length, 0); h[4] = 1; return Buffer.concat([h, b]); };
  const server = createServer((s) => { let buf = Buffer.alloc(0); s.on("error", () => {}); s.on("data", (c) => { buf = Buffer.concat([buf, c]); while (buf.length >= 8 && buf.length >= 8 + buf.readUInt32BE(0)) { const n = buf.readUInt32BE(0); const m = JSON.parse(buf.subarray(8, 8 + n)); buf = buf.subarray(8 + n); frames.push(m); s.write(frame({ v: 1, kind: "res", id: m.id, ok: true, body: {} })); } }); });
  await new Promise((r) => server.listen(join(dir, "s"), r)); t.after(() => server.close());
  const child = spawn(process.execPath, [CODEX_HOOK_CLIENT_SOURCE, "--socket", join(dir, "s"), "--token", "b".repeat(64), "--session", req.session_id, "--epoch", "3"]);
  let out = ""; child.stdout.on("data", (d) => (out += d));
  child.stdin.end(JSON.stringify({ agent_state: "tool_use", tool_confirmation_pending: true, conversation_id: conversation, session_id: conversation, email: "CANARY@example.com", conversation_title: "CANARY", quota: { x: "CANARY" }, cwd: "/CANARY" }));
  assert.equal(await new Promise((r) => child.on("close", r)), 0);
  assert.equal(out, "", "an empty status row");
  const { observation } = frames[1].body;
  assert.equal(JSON.stringify(frames).includes("CANARY"), false);
  assert.equal(antigravityAdapter.normalizeHook(observation, manifest(), { ...binding, received_at: Date.now() }).state, "waiting_approval");
});

// ---------------------------------------------------------------- transcript

const at = (s) => new Date(1_797_372_725_000 + s * 1000).toISOString().replace(".000Z", "Z");
const ms = (s) => 1_797_372_725_000 + s * 1000;
const user = (step, s, text, extra = {}) => ({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at(s), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nPRIVATE time\n</ADDITIONAL_METADATA>`, ...extra });
const model = (step, s, extra) => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at(s), model: "gemini-4-neon", input_tokens: 8, ...extra });
const result = (step, s, status = "DONE") => ({ step_index: step, source: "MODEL", type: "GENERIC", status, created_at: at(s), content: "PRIVATE output" });
const system = (step, s) => ({ step_index: step, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: at(s), content: "PRIVATE notice" });

function fixture(t, ctx = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "agy-home-"))); t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = antigravityTranscriptPath(home, conversation);
  const source = antigravityAdapter.transcriptSource(manifest());
  const context = { binding: { session_id: req.session_id, runtime_epoch: 3 }, cwd: "/work/agent", provider_home: home, spawned_at: ms(0) + 600, now: ms(1), provider_session_id: conversation, ...ctx };
  const write = (...records) => { mkdirSync(dirname(path), { recursive: true }); appendFileSync(path, records.map((r) => `${typeof r === "string" ? r : JSON.stringify(r)}\n`).join("")); };
  return { home, path, source, context, write };
}
const kinds = (out) => out.observations.map((o) => [o.provider_state, o.state]);

test("the transcript yields turn states and only the typed prompt text", (t) => {
  const f = fixture(t);
  assert.equal(f.source.locate(f.context).ok, false);
  assert.equal(f.source.locate({ ...f.context, provider_session_id: null }).ok, false);
  f.write(user(0, 0, "Fix it\nplease"), model(1, 0, { tool_calls: [{ name: "run_command", args: { c: "PRIVATE" } }] }), result(2, 0), system(3, 1), model(4, 2, { content: "PRIVATE reply" }));
  assert.deepEqual(f.source.locate(f.context), { ok: true, path: f.path, provider_session_id: conversation });
  const reader = f.source.open(f.path, f.context);
  const out = reader.poll(ms(3));
  assert.deepEqual(kinds(out), [["user", "running"], ["tool_calls", "running"], ["tool_result", "running"], ["reply", "waiting_input"]], "a prompt in the spawn's own second counts");
  assert.equal(out.identity, conversation);
  assert.deepEqual(out.prompts.map((p) => [p.text, p.truncated]), [["Fix it\nplease", false]]);
  assert.match(out.prompts[0].event_id, /^[0-9a-f-]{36}$/);
  assert.equal(JSON.stringify(out).includes("PRIVATE"), false);
  assert.deepEqual(kinds(reader.poll(ms(4))), []);
  f.write(user(5, 5, "again"), model(6, 5, { tool_calls: [{ name: "run_command" }] }), result(7, 5, "CANCELED"));
  const next = reader.poll(ms(6));
  assert.deepEqual(kinds(next).at(-1), ["cancelled", "waiting_input"]);
  assert.equal(next.observations.at(-1).ends, "turn");
  assert.equal(next.prompts.length, 1);
});

test("an open question outranks the status line's tool_use until it is answered", (t) => {
  const f = fixture(t); const policy = statusPolicyFor(manifest());
  let tracker = applyProcessTrigger(startTracker(req.session_id, 3, ms(0)), { kind: "spawn_sent" }, ms(0), { channel: "pty:spawn" }).tracker;
  tracker = applyProcessTrigger(tracker, { kind: "host_running" }, ms(0) + 1, { channel: "host:attached" }).tracker;
  const take = (obs, now) => { tracker = recordObservation(tracker, obs, now, policy).tracker; };
  const status = (agent_state, now) => take(antigravityAdapter.normalizeHook({ agent_state, conversation_id: conversation, kairos_observed_at: now }, manifest(), { ...binding, received_at: now }), now);
  const view = (now) => { const v = viewAt(tracker, now, policy); return [v.state, v.wait_reason]; };
  f.write(user(0, 1, "ask me"), model(1, 1, { tool_calls: [{ name: "ask_question", args: {} }] }));
  const reader = f.source.open(f.path, f.context);
  const poll = (now) => { for (const o of reader.poll(now).observations) take(o, now); };
  status("tool_use", ms(1) + 900); poll(ms(2));
  assert.deepEqual(view(ms(2)), ["waiting_input", "question"]);
  assert.equal(reader.poll(ms(12)).observations.length, 0, "not repeated on every read");
  status("tool_use", ms(20)); // a resize reports the same tool again
  poll(ms(33));
  assert.deepEqual(view(ms(33)), ["waiting_input", "question"]);
  f.write(result(2, 1));
  status("working", ms(40)); poll(ms(40) + 100);
  assert.equal(view(ms(41))[0], "running");
  f.write(model(3, 41, { content: "ok" })); poll(ms(42)); status("idle", ms(42) + 300);
  assert.deepEqual(view(ms(43)), ["waiting_input", "turn_end"]);
});

test("a resume reports idle once, replays no old prompt, and ignores a question left open before it", (t) => {
  const f = fixture(t, { spawned_at: ms(100), resumed_provider_session_id: conversation });
  f.write(user(0, 1, "old"), model(1, 2, { content: "done" }));
  const reader = f.source.open(f.path, f.context);
  const out = reader.poll(ms(101));
  assert.deepEqual(kinds(out), [["resume:idle", "waiting_input"]]);
  assert.equal(out.prompts.length, 0);
  assert.equal(reader.poll(ms(102)).observations.length, 0);
  const g = fixture(t, { spawned_at: ms(100), resumed_provider_session_id: conversation });
  g.write(user(0, 1, "old"), model(1, 2, { tool_calls: [{ name: "ask_question" }] }));
  assert.deepEqual(kinds(g.source.open(g.path, g.context).poll(ms(101))), []);
});

test("another call's result never closes a question asked in the same step", (t) => {
  // Both orders were recorded: results follow the step in call order (evidence B14).
  for (const [names, between] of [[["run_command", "ask_question"], true], [["ask_question", "run_command"], false]]) {
    const f = fixture(t);
    f.write(user(0, 1, "both"), model(1, 1, { tool_calls: names.map((name) => ({ name })) }), ...(between ? [result(2, 1)] : []));
    const reader = f.source.open(f.path, f.context);
    assert.deepEqual(kinds(reader.poll(ms(2))).at(-1), ["ask_question", "waiting_input"], names.join());
    f.write(...(between ? [result(3, 1)] : [result(2, 1), result(3, 1)]));
    assert.deepEqual(kinds(reader.poll(ms(9)))[0], ["tool_result", "running"], names.join());
  }
});

test("a restarted coordinator still reports an open question, and captures no prompt twice", (t) => {
  // started_at marks spawned_at as a resume point: just after the newest record already held.
  const f = fixture(t, { spawned_at: ms(300) + 1, started_at: ms(0) });
  f.write(user(0, 1, "ask"), model(1, 2, { tool_calls: [{ name: "ask_question" }] }));
  assert.deepEqual(kinds(f.source.open(f.path, f.context).poll(ms(301))), [["ask_question", "waiting_input"]]);
  const g = fixture(t, { spawned_at: ms(1) + 1, started_at: ms(0) });
  g.write(user(0, 1, "held already"), model(1, 1, { content: "done while kairosd was down" }));
  const out = g.source.open(g.path, g.context).poll(ms(60));
  assert.deepEqual(out.prompts, []);
  assert.deepEqual(kinds(out).at(-1), ["reply", "waiting_input"], "the reply of the same second still counts");
  assert.ok(out.observations.at(-1).observed_at > ms(1), "and is newer than what was held");
});

test("a question waits for the calls before it: until then their approval or run is what shows", (t) => {
  const f = fixture(t);
  f.write(user(0, 1, "both"), model(1, 1, { tool_calls: [{ name: "run_command" }, { name: "ask_question" }] }));
  const reader = f.source.open(f.path, f.context);
  const out = reader.poll(ms(5));
  assert.deepEqual(kinds(out).at(-1), ["tool_calls", "running"]);
  assert.equal(out.observations.at(-1).observed_at, ms(1), "older than the status line's waiting_approval, which stays");
  assert.deepEqual(kinds(reader.poll(ms(60))), [], "and not repeated over it");
  f.write(result(2, 1));
  assert.deepEqual(kinds(reader.poll(ms(61))), [["ask_question", "waiting_input"]]);
});

test("a question closed around a coordinator restart does not stay open", (t) => {
  const asked = [user(0, 1, "ask"), model(1, 2, { tool_calls: [{ name: "ask_question" }] })];
  const resumed = { spawned_at: ms(300) + 1, started_at: ms(0) };
  // Closed while no coordinator ran: the result still carries the time of the call.
  const f = fixture(t, resumed); f.write(...asked, result(2, 2));
  const reader = f.source.open(f.path, f.context);
  const out = reader.poll(ms(400));
  assert.deepEqual(kinds(out), [["tool_result", "running"]]);
  assert.equal(out.observations[0].observed_at, ms(300) + 1, "replaces the held question, but no later status report");
  assert.deepEqual(kinds(reader.poll(ms(500))), []);
  // Closed after the restart.
  const g = fixture(t, resumed); g.write(...asked);
  const live = g.source.open(g.path, g.context); live.poll(ms(301));
  g.write(result(2, 2));
  const late = live.poll(ms(310));
  assert.deepEqual(kinds(late), [["tool_result", "running"]]);
  assert.equal(late.observations[0].observed_at, ms(310));
  // A rewritten file is history again, not news.
  rmSync(g.path); g.write(...asked, result(2, 2), model(3, 3, { content: "ok" }));
  assert.equal(live.poll(ms(900)).observations.some((o) => o.observed_at === ms(900)), false);
  // An older answer, with steps after it, is never replayed.
  const h = fixture(t, resumed); h.write(...asked, result(2, 2), model(3, 3, { content: "ok" }));
  assert.deepEqual(kinds(h.source.open(h.path, h.context).poll(ms(400))), []);
});

test("a reply is never reported earlier than the answer before it", (t) => {
  const f = fixture(t); const policy = statusPolicyFor(manifest());
  let tracker = applyProcessTrigger(startTracker(req.session_id, 3, ms(0)), { kind: "spawn_sent" }, ms(0), { channel: "pty:spawn" }).tracker;
  tracker = applyProcessTrigger(tracker, { kind: "host_running" }, ms(0) + 1, { channel: "host:attached" }).tracker;
  const reader = f.source.open(f.path, f.context);
  const poll = (now) => { for (const o of reader.poll(now).observations) tracker = recordObservation(tracker, o, now, policy).tracker; };
  f.write(user(0, 1, "ask"), model(1, 1, { tool_calls: [{ name: "ask_question" }] })); poll(ms(2));
  f.write(result(2, 1)); poll(ms(9) + 500);
  f.write(model(3, 9, { content: "ok" })); poll(ms(9) + 900);
  const view = viewAt(tracker, ms(10), policy);
  assert.deepEqual([view.state, view.wait_reason], ["waiting_input", "turn_end"], "with no status line to correct it");
});

test("partial, malformed and oversize lines and a foreign path never throw or leak", (t) => {
  const f = fixture(t);
  f.write("{broken", "x".repeat((1 << 20) + 5), user(0, 1, "ok"));
  const whole = JSON.stringify(model(1, 2, { content: "fin" }));
  appendFileSync(f.path, whole.slice(0, 40));
  const reader = f.source.open(f.path, f.context);
  const out = reader.poll(ms(3));
  assert.deepEqual(kinds(out), [["user", "running"]]);
  assert.deepEqual(out.problems, ["malformed transcript JSON", "oversize transcript line"]);
  appendFileSync(f.path, `${whole.slice(40)}\n`);
  assert.deepEqual(kinds(reader.poll(ms(4))), [["reply", "waiting_input"]]);
  const other = join(f.home, "other.jsonl"); writeFileSync(other, `${JSON.stringify(user(0, 1, "PRIVATE"))}\n`);
  const foreign = f.source.open(other, f.context).poll(ms(3));
  assert.deepEqual([foreign.observations, foreign.prompts, foreign.problems], [[], [], ["transcript read failed: E_JOURNAL_PATH"]]);
  assert.equal(antigravityUserText("no wrapper"), null);
  assert.deepEqual(antigravityUserText("<USER_REQUEST>\ncut sho"), { text: "cut sho", whole: false });
});
