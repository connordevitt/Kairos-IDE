// KAI-344: Grok Build CLI. Argument and screen shapes are grok 1.0.116's, from stub-driven TUI runs (2026-12-21).
// The Grok modules are imported by file, so these tests run before the package index exports them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isRefusal, isRejection, launchPromptText, loadManifest, manifestProblems, resolveLaunch, selectEntry, statusPolicyFor, storedArgv } from "@kairos/providers";
import { grokAdapter, grokBasePrompt, grokInputIsReady, grokSessionIdFor, GROK_STALE_CONTEXT_NOTICE, GROK_SYSTEM_PROMPT_FILE, GROK_SYSTEM_PROMPT_MAX_BYTES } from "../dist/grok.js";

const m = selectEntry(loadManifest(), "grok", "1.0.116", "macos");
const rt = "/Users/test/Library/Application Support/Kairos/runtimes/r1";
const req = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 3, binary: "/Users/test/.local/bin/grok", cwd: "/work/agent", runtime_version: "1.0.116", runtime_dir: rt };
const withContext = { ...req, context: { text: "Synthetic engineering contract", path: `${rt}/kairos-context.md` } };
const session = "5b0f2f0e-1111-4222-8333-444455556666";
const probe = (stdout, extra = {}) => grokAdapter.probe({ os: "macos", binary: req.binary, run: async () => ({ code: 0, stdout, stderr: "", timedOut: false, ...extra }) });

test("the manifest entry is sound and covers only the reviewed version", () => {
  assert.deepEqual(manifestProblems(m), []);
  assert.equal(selectEntry(loadManifest(), "grok", "1.0.117", "macos"), null);
  assert.equal(selectEntry(loadManifest(), "grok", "1.0.115", "macos"), null);
  const { sources } = statusPolicyFor(m);
  assert.deepEqual([sources.transcript.enabled, sources.hook.enabled], [true, false]);
});

test("the probe reads grok's version with its build hash, and refuses other versions and the other CLI named agent", async () => {
  for (const out of ["grok 1.0.116 (d45bc0d81417)\n", "grok 1.0.116\n"]) assert.deepEqual([(await probe(out)).matched, (await probe(out)).version], [true, "1.0.116"], out);
  for (const out of ["grok 1.0.117 (d45bc0d81417)\n", "1.0.116\n", "2026.12.11-a1b2c3d\n", "cursor-agent 1.0.116\n", ""]) {
    const p = await probe(out);
    assert.equal(p.matched, false, out);
    const refused = grokAdapter.launchSpec({ ...req, runtime_version: p.version }, p.entry);
    assert.deepEqual([refused.code, refused.reason], ["E_LAUNCH_UNSUPPORTED", p.notice]);
    assert.equal(p.notice, `Kairos supports Grok Build CLI 1.0.116 on macOS; ${p.version === null ? "this binary's version could not be read" : `this one is ${p.version}`}.`);
  }
  assert.equal((await probe("grok 1.0.116\n", { timedOut: true })).matched, false);
  assert.equal((await probe("grok 1.0.116\n", { code: 1 })).matched, false);
});

test("a launch names its session, trusts the folder for this run only, and keeps context and a dash prompt whole", () => {
  const text = "-first rule\nsecond rule";
  const spec = grokAdapter.launchSpec({ ...withContext, context: { ...withContext.context, text }, argv: ["--model", "grok-4.6", "--effort=high"], start_args: ["--", "-dash prompt"] }, m);
  assert.equal(isRefusal(spec), false);
  const id = grokSessionIdFor(req.session_id, 3);
  assert.deepEqual(storedArgv(spec), [req.binary, "--session-id", id, "--permission-mode", "default", `--rules=${text}`, "--model", "grok-4.6", "--effort=high", "--", "-dash prompt"]);
  assert.deepEqual([spec.files, spec.notices, spec.runtime.hooks, spec.context_in_conversation], [[], [], "none", undefined]);
  const run = resolveLaunch(spec, m, { HOME: "/Users/test", GROK_HOME: "/Users/test/grok", XAI_API_KEY: "inherited", KAIROS_X: "1" }, { reportToken: "report", hookToken: "", secret: () => { throw Error("unexpected"); } });
  assert.deepEqual([run.env.GROK_FOLDER_TRUST, run.env.GROK_PROMPT_SUGGESTIONS, run.env.GROK_DISABLE_AUTOUPDATER], ["0", "0", "1"]);
  assert.deepEqual([run.env.GROK_HOME, run.env.XAI_API_KEY, run.env.KAIROS_X], ["/Users/test/grok", undefined, undefined]);
  assert.equal(launchPromptText("grok", ["--", "-dash prompt"]), "-dash prompt");
});

test("each runtime gets its own session id, a valid UUID", () => {
  const ids = [1, 2, 3].map((epoch) => grokSessionIdFor(req.session_id, epoch));
  assert.equal(new Set(ids).size, 3);
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(grokSessionIdFor(req.session_id, 1), ids[0]);
});

test("every permission mode passes an explicit flag, so a saved default never widens it", () => {
  const flags = (permissions) => storedArgv(grokAdapter.launchSpec({ ...req, permissions }, m)).slice(3);
  assert.deepEqual(flags(undefined), ["--permission-mode", "default"]);
  assert.deepEqual(flags("ask"), ["--permission-mode", "default"]);
  assert.deepEqual(flags("acceptEdits"), ["--permission-mode", "default", "--allow", "Edit(./**)"]);
  assert.deepEqual(flags("plan"), ["--permission-mode", "plan"]);
  assert.deepEqual(flags("auto"), ["--permission-mode", "auto"]);
  assert.deepEqual(flags("bypass"), ["--permission-mode", "bypassPermissions"]);
  const notices = (permissions) => grokAdapter.launchSpec({ ...req, permissions, claude_permission_notice: "claude", launch_notices: ["other"] }, m).notices;
  assert.deepEqual([notices("ask"), notices("bypass")], [["claude", "other"], ["other"]]);
});

test("owned, unreviewed and malformed arguments are refused", () => {
  for (const argv of [["-p", "hi"], ["--single=hi"], ["-c"], ["-r", session], ["--resume=x"], ["-s", session], ["--fork"], ["--rules", "x"], ["--system-prompt=x"], ["--permission-mode", "plan"], ["--yolo"], ["--allow", "Bash"], ["--trust"], ["--cwd", "/x"], ["--minimal"], ["login"], ["--"], ["--invented"], ["--model"], ["--model="], ["--model", "--effort"]]) {
    assert.equal(isRefusal(grokAdapter.launchSpec({ ...req, argv }, m)), true, argv.join(" "));
  }
  for (const start_args of [["hello"], ["-p", "hello"], ["--", "  "], ["--", "a", "b"], ["--", "a\0b"]]) assert.equal(isRefusal(grokAdapter.launchSpec({ ...req, start_args }, m)), true, start_args.join(" "));
  for (const bad of [{ binary: "grok" }, { cwd: "rel" }, { session_id: "x" }, { runtime_epoch: 0 }, { runtime_dir: "/work/agent/rt" }, { runtime_dir: "/work" }, { context: { text: "a\0b", path: "/x" } }]) assert.equal(grokAdapter.launchSpec({ ...req, ...bad }, m).code, "E_INVALID_ARGUMENT", JSON.stringify(bad));
});

test("a resume names the recorded session, replaces the old context, and never replays the prompt", () => {
  const saved = "You are Grok 4.6.\n\n<human_rules>\nOLD contract\n</human_rules>";
  const spec = grokAdapter.resumeSpec({ ...withContext, provider_session_id: session, saved_system_prompt: saved, start_args: ["--", "MUST NOT REPLAY"] }, m);
  assert.deepEqual(storedArgv(spec), [req.binary, "--resume", session, "--permission-mode", "default", "--system-prompt-file", `${rt}/${GROK_SYSTEM_PROMPT_FILE}`, "--rules=Synthetic engineering contract"]);
  assert.deepEqual(spec.files, [{ name: GROK_SYSTEM_PROMPT_FILE, contents: "You are Grok 4.6.\n", mode: 0o600 }]);
  assert.equal(spec.context_in_conversation, undefined);
  // Without the saved prompt the old context stays, and the launch says so instead of claiming the new one.
  const stale = grokAdapter.resumeSpec({ ...withContext, provider_session_id: session }, m);
  assert.deepEqual([stale.files, stale.context_in_conversation, stale.notices], [[], true, [GROK_STALE_CONTEXT_NOTICE]]);
  assert.equal(storedArgv(stale).some((a) => a.startsWith("--rules")), false);
  for (const provider_session_id of [null, "latest", "../x"]) assert.equal(grokAdapter.resumeSpec({ ...req, provider_session_id }, m).code, "E_RESUME_NOT_AVAILABLE");
});

test("the base prompt drops the whole rules block, whatever the rules say", () => {
  assert.equal(grokBasePrompt("Base\n\n<human_rules>\nfirst </human_rules> <human_rules> trick\n</human_rules>"), "Base\n");
  assert.equal(grokBasePrompt("Base only"), "Base only\n");
  for (const bad of [null, undefined, "", "<human_rules>\nx\n</human_rules>", "Base <human_rules>\ncut off", "a\0b", "x".repeat(GROK_SYSTEM_PROMPT_MAX_BYTES)]) assert.equal(grokBasePrompt(bad), null);
});

test("Grok launches take no hook reports", () => assert.equal(isRejection(grokAdapter.normalizeHook({}, m, { session_id: req.session_id, runtime_epoch: 1, received_at: 1 })), true));

test("only an empty input box is ready, wide and narrow", () => {
  const box = (row, footer, model = "grok-4.6") => ["  ❯ earlier prompt      7:13 PM", "  reply", "", "  ╭──────────────────────────────────╮", `  │ ❯ ${row.padEnd(31)}│`, `  ╰─────────────────────── ${model} ─╯`, footer];
  assert.equal(grokInputIsReady(box("", "  Shift+Tab:mode  │  Ctrl+x:shortcuts")), true);
  assert.equal(grokInputIsReady(box("", "  Shift+Tab:mode  │  Ctrl+x:shortcuts", "grok-4.5 · plan")), true);
  assert.equal(grokInputIsReady(box("", "Signed in with API key  │  Grok Build")), true);
  assert.equal(grokInputIsReady(box("a draft", "  Enter:send  │  Opt+Enter:newline")), false);
  assert.equal(grokInputIsReady(box("", "  Shift+Tab:mode  │  Ctrl+c:cancel")), false);
  assert.equal(grokInputIsReady(box("", "  Ctrl+c:press again to quit")), false);
  assert.equal(grokInputIsReady(["  ┃  1 (○) Always allow: curl -s", "  ┃  3 (●) Yes, proceed", "  1/5:select  │  Tab:next option  │  Ctrl+c:cancel"]), false);
  assert.equal(grokInputIsReady([]), false);
});
