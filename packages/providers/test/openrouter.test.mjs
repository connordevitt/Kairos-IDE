// KAI-344: the OpenRouter (Ori) adapter, its runner against a stand-in `ori`, and the store reader.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isRefusal, loadManifest, manifestProblems, selectEntry, storedArgv } from "../dist/index.js";
import { openrouterAdapter, openrouterDirect, openrouterInputIsReady, openrouterResumedSessionId, ORI_NO_APPROVALS, ORI_RUNNER_FILE, oriConversationIdFor, oriKeyEnvironment, oriVersion, throughOri } from "../dist/openrouter.js";
import { classifyOriRun } from "../dist/openrouter-transcript.js";

const entry = loadManifest().find((e) => e.provider === "openrouter");
const session_id = "01a29b0e-0d1e-7389-ae30-d7f28416ed8f";
const base = { session_id, runtime_epoch: 1, cwd: "/w/tree", binary: "/bin/ori", runtime_version: "0.20.3", runtime_dir: "/s/runtimes/r1", ori_node: "/bin/node", ori_store_root: "/s/openrouter", permissions: "bypass" };
const id = oriConversationIdFor(session_id, 1);
const config = (spec) => JSON.parse(spec.files.find((f) => f.name === "ori-run.json").contents);
const envelope = (version) => JSON.stringify({ ok: true, command: "version", data: { name: "@ori-runtime/cli", version } });

test("the manifest entry is complete and covers 0.20.3 only", () => {
  assert.deepEqual(manifestProblems(entry), []);
  assert.deepEqual(selectEntry(loadManifest(), "openrouter", "0.20.3", "macos"), entry);
  for (const v of ["0.20.2", "0.20.4", "0.21.0"]) assert.equal(selectEntry(loadManifest(), "openrouter", v, "macos"), null);
});

test("the probe reads Ori's JSON version and refuses an unreviewed one", async () => {
  assert.equal(oriVersion(envelope("0.20.3+9e38eb1")), "0.20.3");
  for (const bad of ["0.20.3", "{}", JSON.stringify({ data: { name: "other", version: "0.20.3" } }), envelope("0.20.3-alpha.1")]) assert.equal(oriVersion(bad), null);
  const probe = (v) => openrouterAdapter.probe({ os: "macos", binary: "/bin/ori", run: async () => ({ code: 0, stdout: envelope(v), stderr: "", timedOut: false }) });
  assert.equal((await probe("0.20.3+9e38eb1")).matched, true);
  const other = await probe("0.21.0+aaaaaaa");
  assert.equal(other.matched, false);
  assert.match(other.notice, /supports Ori 0\.20\.3 on macOS; this one is 0\.21\.0/);
  const refused = openrouterAdapter.launchSpec({ ...base, runtime_version: "0.21.0" }, other.entry);
  assert.equal(refused.code, "E_LAUNCH_UNSUPPORTED");
});

test("a fresh launch carries context and a dash prompt in owned files, never in argv", () => {
  const spec = openrouterAdapter.launchSpec({ ...base, argv: ["--model", "anthropic/claude-sonnet-5.6", "--effort=high"], start_args: ["--", "-secret prompt"], context: { text: "CONTEXT", path: "/s/runtimes/r1/kairos-context.md" } }, entry);
  assert.deepEqual(storedArgv(spec), ["/bin/node", "/s/runtimes/r1/ori-run.mjs", "/s/runtimes/r1/ori-run.json", "--session", id]);
  assert.deepEqual(config(spec), { ori: "/bin/ori", store: `/s/openrouter/${id}`, model: "anthropic/claude-sonnet-5.6", effort: "high", instructions_file: "/s/runtimes/r1/ori-instructions.md", prompt: "-secret prompt" });
  assert.equal(spec.files.find((f) => f.name === "ori-instructions.md").contents, "CONTEXT");
  assert.ok(spec.files.every((f) => f.mode === 0o600));
  assert.equal(spec.context_in_conversation, undefined);
});

test("a resume names the recorded conversation and replays neither prompt nor context", () => {
  const spec = openrouterAdapter.resumeSpec({ ...base, runtime_epoch: 2, provider_session_id: id, argv: ["--model", "openrouter/auto"], start_args: ["--", "first"], context: { text: "CONTEXT", path: "/x" } }, entry);
  assert.deepEqual(config(spec), { ori: "/bin/ori", store: `/s/openrouter/${id}` });
  assert.equal(spec.context_in_conversation, true);
  assert.equal(spec.notices.length, 1);
  const argv = storedArgv(spec);
  assert.equal(openrouterResumedSessionId(argv, id), id);
  assert.equal(openrouterResumedSessionId(argv, oriConversationIdFor(session_id, 9)), null);
  assert.equal(openrouterResumedSessionId(argv.map((a) => a === "--resume" ? "--session" : a), id), null);
  for (const bad of [null, "../x", "env-1"]) assert.equal(openrouterAdapter.resumeSpec({ ...base, provider_session_id: bad }, entry).code, "E_RESUME_NOT_AVAILABLE");
});

test("only Allow all launches, and only reviewed options pass", () => {
  for (const permissions of [undefined, "ask", "acceptEdits", "plan", "auto"]) assert.equal(openrouterAdapter.launchSpec({ ...base, permissions }, entry).reason, ORI_NO_APPROVALS);
  for (const argv of [["--store", "x"], ["--session", "x"], ["--resume"], ["--socket=/x"], ["prompt", "hi"], ["-"]]) assert.equal(openrouterAdapter.launchSpec({ ...base, argv }, entry).code, "E_FORBIDDEN_FLAG");
  for (const argv of [["--model"], ["--model", "--effort"], ["--model", "a b"], ["--effort", "ultra"]]) assert.equal(openrouterAdapter.launchSpec({ ...base, argv }, entry).code, "E_INVALID_ARGUMENT");
  for (const change of [{ start_args: ["-first"] }, { start_args: ["a", "b"] }, { start_args: ["--", " "] }, { runtime_dir: "/w/tree/x" }, { ori_store_root: "/w" }, { ori_node: "node" }, { cwd: "tree" }]) assert.equal(openrouterAdapter.launchSpec({ ...base, ...change }, entry).code, "E_INVALID_ARGUMENT");
});

test("other harnesses keep every argument, and keys are only ever references", () => {
  const spec = { argv: [{ literal: "/bin/claude" }, { literal: "--settings" }, { with_hook_token: "x" }, { literal: "-dash" }], cwd: "/w", env: {}, files: [] };
  assert.deepEqual(throughOri(spec, "claude", "/bin/ori").argv, [{ literal: "/bin/ori" }, { literal: "claude" }, { literal: "--" }, ...spec.argv.slice(1)]);
  assert.throws(() => throughOri(spec, "claude", "ori"));
  const key = { secret_ref: "OPENROUTER_API_KEY" };
  assert.deepEqual(openrouterDirect("claude", key).env, { ANTHROPIC_BASE_URL: { literal: "https://openrouter.ai/api" }, ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_API_KEY: { literal: "" } });
  assert.ok(!JSON.stringify(openrouterDirect("codex", key).args).includes("secret_ref"));
  assert.deepEqual(oriKeyEnvironment(key), { OPENROUTER_API_KEY: key, ORI_FORCE_OPENROUTER_API_KEY: { literal: "1" } });
  for (const f of [() => openrouterDirect("claude", { literal: "k" }), () => oriKeyEnvironment({ literal: "k" })]) assert.throws(f);
});

test("run states: working, question, other wait, and each turn end", () => {
  const idle = { turn: null, running_tools: [], waits: [] };
  const turn = { started_at_ms: 100 };
  const ask = { prompt: { type: "ask_user" } };
  assert.deepEqual(classifyOriRun({ ...idle, turn, running_tools: [{ started_at_ms: 150 }] }), { key: "turn", at: 150, ends: false });
  assert.equal(classifyOriRun({ ...idle, turn, waits: [ask] }).key, "wait.ask_user");
  assert.equal(classifyOriRun({ ...idle, turn, waits: [ask, { prompt: { type: "elicitation" } }] }).key, "wait.other");
  for (const [type, key] of [["completed", "turn.completed"], ["cancelled", "turn.cancelled"], ["error", "turn.failed"]]) assert.deepEqual(classifyOriRun({ ...idle, last_turn: { ended_at_ms: 9, result: { type } } }), { key, at: 9, ends: true });
  assert.equal(classifyOriRun(idle), null);
});

test("input is ready only at the empty idle prompt, narrow or wide", () => {
  const rule = "─".repeat(50); const hint = "❯ Ask anything · @ mention files · / commands";
  const screen = (prompt, footer) => [" ori   …/repo ⌥R sessions", "❯ earlier", "  reply", rule, prompt, "──────────────────────── ⌃T expand · ⌥I inspect ──", footer, ""];
  assert.equal(openrouterInputIsReady(screen(hint, " auto · medium   1.2k/200k (0%) · <$0.01 · online")), true);
  assert.equal(openrouterInputIsReady(screen("❯ Ask anything · @ mention files · / comm…", " auto · online")), true);
  for (const [prompt, footer] of [[hint, " auto · medium · running"], [hint, " auto · medium · parked"], ["❯ Esc to interrupt", " auto · running"], ["❯ a draft", " auto · online"]]) assert.equal(openrouterInputIsReady(screen(prompt, footer)), false);
  assert.equal(openrouterInputIsReady([hint]), false);
});

function store(t, conversation = id) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ori-store-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, conversation, "threads", "thr_01madh47ryeeca5q");
  mkdirSync(join(home, conversation, "sessions"), { recursive: true }); mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, conversation, "sessions", `${conversation}.json`), JSON.stringify({ summary: { id: conversation, default_thread_id: "thr_01madh47ryeeca5q" } }));
  const write = (run, inputs = {}, session = conversation) => writeFileSync(join(dir, "state.json"), JSON.stringify({ thread: { session_id: session }, inputs, documents: [{ kind: "core.run", value: { turn: null, waits: [], running_tools: [], ...run } }] }));
  return { home, write };
}
const input = (at, text, kind = "user") => ({ id: `inp_${at}`, author: { kind }, content: [{ type: "input_text", text }], created_at_ms: at });
const context = (home, more = {}) => ({ binding: { session_id, runtime_epoch: 1 }, cwd: "/w", provider_home: home, spawned_at: 1_000, now: 5_000, provider_session_id: null, ...more });

test("the reader reports each state and the person's inputs once", (t) => {
  const { home, write } = store(t);
  const source = openrouterAdapter.transcriptSource(entry); const ctx = context(home);
  write({ turn: { started_at_ms: 2_000 } }, { a: input(2_000, "typed"), b: input(2_001, "from an agent", "agent"), c: input(500, "old") });
  const at = source.locate(ctx);
  assert.equal(at.provider_session_id, id);
  const reader = source.open(at.path, ctx);
  const first = reader.poll(5_000);
  assert.deepEqual([first.identity, first.observations.map((o) => [o.state, o.provider_state, o.ends]), first.prompts.map((p) => p.text)], [id, [["running", "turn", null]], ["typed"]]);
  assert.match(first.prompts[0].event_id, /^[0-9a-f-]{36}$/); // kairosd drops any other shape
  assert.deepEqual([reader.poll(5_001).observations, reader.poll(5_002).prompts], [[], []]);
  write({ last_turn: { ended_at_ms: 3_000, result: { type: "cancelled" } } }, { a: input(2_000, "typed") });
  assert.deepEqual(reader.poll(5_003).observations.map((o) => [o.state, o.ends]), [["waiting_input", "turn"]]);
});

test("the reader skips history, starts an explicit resume from the saved state, and rejects a foreign or broken file", (t) => {
  const { home, write } = store(t);
  const source = openrouterAdapter.transcriptSource(entry);
  const poll = (more) => { const ctx = context(home, more); return source.open(source.locate(ctx).path, ctx).poll(5_000); };
  write({ last_turn: { ended_at_ms: 500, result: { type: "completed" } } }, { a: input(400, "old") });
  assert.deepEqual([poll({}).observations, poll({}).prompts], [[], []]);
  const resumed = poll({ provider_session_id: id, resumed_provider_session_id: id });
  assert.deepEqual([resumed.observations.map((o) => [o.state, o.ends, o.observed_at]), resumed.prompts], [[["waiting_input", null, 1_000]], []]);
  write({ turn: { started_at_ms: 500 } });
  assert.deepEqual([poll({}).observations, poll({ provider_session_id: id, resumed_provider_session_id: id }).observations.map((o) => [o.state, o.observed_at])], [[], [["running", 1_000]]]);
  write({ turn: { started_at_ms: 2_000 } }, {}, "another");
  assert.deepEqual([poll({}).identity, poll({}).observations, poll({}).problems.length], [null, [], 1]);
  writeFileSync(source.locate(context(home)).path, "{");
  assert.deepEqual(poll({}).problems, ["transcript read failed: E_JSON"]);
  assert.equal(source.locate(context(home, { provider_session_id: oriConversationIdFor(session_id, 7) })).ok, false);
});

/** A stand-in `ori`: `serve` answers the two session calls and logs them; `tui` exits as told. */
const FAKE = `#!${process.execPath}
const { createServer } = require("node:http"); const { appendFileSync } = require("node:fs");
const a = process.argv.slice(2); const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + "\\n");
if (a[2] === "tui") { log({ tui: a }); setTimeout(() => process.exit(7), Number(process.env.FAKE_TUI_MS)); }
else if (process.env.FAKE_SIGNED_OUT) { process.stderr.write("You're not signed in\\n{\\n \\"ok\\": false\\n}\\n"); process.exit(1); }
else { process.on("SIGTERM", () => { log({ stopped: true }); process.exit(0); });
  createServer((q, r) => { let b = ""; q.on("data", (d) => b += d); q.on("end", () => { log({ method: q.method, url: q.url, body: b && JSON.parse(b) }); r.statusCode = q.method === "GET" ? Number(process.env.FAKE_GET) : 200; r.end("{}"); }); }).listen(a[a.indexOf("--socket") + 1]); }
`;
async function runRunner(t, spec, env, during) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ori-run-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ori = join(dir, "ori"); writeFileSync(ori, FAKE); chmodSync(ori, 0o700);
  const made = spec({ ...base, binary: ori, cwd: "/w/tree", runtime_dir: dir, ori_node: process.execPath });
  assert.ok(!isRefusal(made));
  for (const f of made.files) writeFileSync(join(dir, f.name), f.contents, { mode: f.mode });
  const log = join(dir, "log"); const lines = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const [program, ...args] = storedArgv(made);
  const child = spawn(program, args, { cwd: dir, env: { PATH: "/usr/bin:/bin", TMPDIR: dir, FAKE_LOG: log, FAKE_GET: "404", FAKE_TUI_MS: "100", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let err = ""; child.stderr.on("data", (d) => { err += d; });
  const done = new Promise((r) => child.on("exit", (code) => r(code)));
  await during?.(child, lines);
  return { code: await done, err, lines: lines(), dir };
}

test("the runner creates one conversation, shows the TUI, stops the server and passes the exit code on", async (t) => {
  const run = await runRunner(t, (r) => openrouterAdapter.launchSpec({ ...r, start_args: ["--", "-go"], context: { text: "x".repeat(100_000) + "END", path: "/x" } }, entry), {});
  assert.equal(run.code, 7);
  const posts = run.lines.filter((l) => l.method === "POST");
  assert.equal(posts.length, 1);
  assert.deepEqual([posts[0].body.session_id, posts[0].body.input, posts[0].body.metadata.cwd, posts[0].body.instructions.endsWith("END")], [id, "-go", run.dir, true]);
  assert.deepEqual(run.lines.at(-1), { stopped: true });
});

test("the runner's resume sends nothing, and a missing conversation or sign-in fails with its reason", async (t) => {
  const resume = (r) => openrouterAdapter.resumeSpec({ ...r, provider_session_id: id }, entry);
  const [ok, missing, signedOut] = await Promise.all([runRunner(t, resume, { FAKE_GET: "200" }), runRunner(t, resume, {}), runRunner(t, resume, { FAKE_SIGNED_OUT: "1" })]);
  assert.deepEqual([ok.code, ok.lines.some((l) => l.method === "POST"), ok.lines.some((l) => l.tui)], [7, false, true]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /saved conversation was not found/);
  assert.ok(!missing.lines.some((l) => l.tui));
  assert.equal(signedOut.err, "Kairos could not start Ori Code: You're not signed in\n");
});

test("ending the pane stops the server too", async (t) => {
  const run = await runRunner(t, (r) => openrouterAdapter.launchSpec(r, entry), { FAKE_TUI_MS: "60000" }, async (child, lines) => {
    while (!lines().some((l) => l.tui)) await new Promise((r) => setTimeout(r, 20));
    child.kill("SIGHUP");
  });
  assert.equal(run.code, 129);
  assert.ok(run.lines.some((l) => l.stopped));
  assert.ok(existsSync(join(run.dir, ORI_RUNNER_FILE)));
});
