import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { cursorAdapter, cursorContextParts, cursorManifest, CURSOR_REVIEWED_BUILD } from "../dist/cursor.js";
import { loadManifest, manifestProblems } from "../dist/manifest.js";
import { storedArgv } from "../dist/adapter.js";

const manifest = () => loadManifest().find(e => e.provider === "cursor");
const req = { binary: "/home/test/.local/bin/cursor-agent", cwd: "/work/agent", session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, runtime_version: CURSOR_REVIEWED_BUILD };
// A test-only future qualification fixture exercises spec construction while the shipped
// manifest keeps unverified features off. This is not evidence that the native CLI supports them.
const verified = value => ({ value, state: "verified-local", source: "test fixture only" });
function fixture() { const m = structuredClone(manifest()); m.launch.supported = verified(true); m.launch.permission_modes = verified({ ask: [], plan: ["--mode", "plan"], bypass: ["--force"] }); m.resume.supported = verified(true); return m; }

test("Cursor manifest follows evidence rules and has a closed numeric range", () => {
  assert.deepEqual(manifestProblems(manifest()), []);
  assert.equal(manifest().version_range, ">=2026.12.15 <2026.12.16");
  assert.equal(cursorManifest(CURSOR_REVIEWED_BUILD, "macos")?.provider, "cursor");
  for (const version of ["2026.12.15", "2026.12.15-deadbee", "2026.12.16-99da7c2", null]) assert.equal(cursorManifest(version, "macos"), null);
  assert.equal(cursorManifest(CURSOR_REVIEWED_BUILD, "linux"), null);
});
test("probe preserves exact raw build and refuses other same-day hashes, malformed output and failures", async () => {
  for (const [stdout, code, timedOut, matched] of [[`${CURSOR_REVIEWED_BUILD}\n`, 0, false, true], ["2026.12.15-deadbee\n", 0, false, false], [`${CURSOR_REVIEWED_BUILD}\nEXTRA`, 0, false, false], [CURSOR_REVIEWED_BUILD, 1, false, false], [CURSOR_REVIEWED_BUILD, 0, true, false]]) {
    const out = await cursorAdapter.probe({ binary: req.binary, os: "macos", run: async argv => { assert.deepEqual(argv, [req.binary, "--version"]); return { stdout, stderr: "", code, timedOut }; } });
    assert.equal(out.matched, matched);
    if (matched) assert.equal(out.version, CURSOR_REVIEWED_BUILD); else assert.match(out.notice, /not qualified/);
  }
});
test("shipped unknown capabilities fail closed rather than dropping the selected contract", () => {
  const m = manifest();
  if (m.launch.supported.value !== true) assert.equal(cursorAdapter.launchSpec(req, m).code, "E_LAUNCH_UNSUPPORTED");
  const unknown = fixture(); unknown.launch.context_file_flag = { value: "unknown", state: "unknown", settle_by: "probe" };
  assert.equal(cursorAdapter.launchSpec({ ...req, runtime_dir: "/owned/runtime", context: { path: "/owned/context.md", text: "contract" } }, unknown).code, "E_LAUNCH_UNSUPPORTED");
});
test("launch preserves model and leading dash prompt; resume never replays start_args", () => {
  const fresh = cursorAdapter.launchSpec({ ...req, argv: ["--model", "gpt-5"], start_args: ["--", "-leading prompt"] }, fixture());
  assert.deepEqual(storedArgv(fresh), [req.binary, "--trust", "--model", "gpt-5", "--", "-leading prompt"]);
  const id = "90c1747d-de38-456f-8b17-8d639d96b325";
  assert.deepEqual(storedArgv(cursorAdapter.resumeSpec({ ...req, provider_session_id: id, start_args: ["--", "DO NOT REPLAY"] }, fixture())), [req.binary, "--trust", "--resume", id]);
  for (const provider_session_id of [null, "latest", "../x"]) assert.equal(cursorAdapter.resumeSpec({ ...req, provider_session_id }, fixture()).code, "E_RESUME_NOT_AVAILABLE");
});
test("only reviewed args and permissions accepted; colliding agent/IDE launcher excluded", () => {
  for (const argv of [["agent"], ["--trust"], ["--force"], ["--yolo"], ["--auto-review"], ["--mode=ask"], ["--continue"], ["--resume=x"], ["--workspace", "/x"], ["--api-key", "synthetic"], ["--endpoint=x"], ["--plugin-dir=/x"], ["--add-dir=/x"], ["-p"], ["--model"], ["--model", "--trust"], ["--model="], ["--header=x"], ["--auth-token=x"]]) assert.equal(cursorAdapter.launchSpec({ ...req, argv }, fixture()).refused, true, argv.join(" "));
  for (const bad of [{ binary: "/usr/local/bin/cursor" }, { binary: "/home/test/.local/bin/agent" }, { binary: "cursor-agent" }, { cwd: "relative" }, { session_id: "bad" }, { runtime_epoch: 0 }, { runtime_version: "2026.12.15-deadbee" }]) assert.equal(cursorAdapter.launchSpec({ ...req, ...bad }, fixture()).refused, true);
  for (const start_args of [["hello"], ["--", " "], ["--", "nul\0"], ["--", "x".repeat(65536)]]) assert.equal(cursorAdapter.launchSpec({ ...req, start_args }, fixture()).refused, true);
  for (const permissions of ["acceptEdits", "auto"]) assert.equal(cursorAdapter.launchSpec({ ...req, permissions }, fixture()).code, "E_LAUNCH_UNSUPPORTED");
});
test("UTF-8 context splits even giant lines losslessly and stays outside worktree", () => {
  const text = "contract\n" + "🦉é".repeat(30000) + "\nFINAL_MARKER";
  const parts = cursorContextParts(text);
  assert.ok(parts.length > 1); assert.equal(parts.join(""), text);
  assert.ok(parts.every(p => Buffer.byteLength(p) <= 102400));
  assert.equal(cursorAdapter.launchSpec({ ...req, runtime_dir: "/owned/runtime", context: { path: "/owned/context.md", text } }, fixture()).code, "E_LAUNCH_UNSUPPORTED");
});
test("no unqualified hooks or transcript parser claims", () => {
  assert.equal(cursorAdapter.normalizeHook({ session_id: req.session_id }).rejected, true);
  assert.equal(cursorAdapter.transcriptSource, undefined);
  const src = readFileSync(new URL("../src/cursor.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from "node:(?:child_process|fs)"/);
});

test("binary collisions are refused before invoking even an injected probe runner", async () => {
  for (const binary of ["/usr/local/bin/cursor", "/home/test/.local/bin/agent", "cursor-agent"]) {
    let called = false;
    const out = await cursorAdapter.probe({ binary, os: "macos", run: async () => { called = true; throw new Error("must not run"); } });
    assert.equal(called, false); assert.equal(out.matched, false); assert.match(out.notice, /excluded/);
  }
});
