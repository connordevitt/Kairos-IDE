// M8 section 7.3 and M8-C8 (unknown stays unknown), suite `provider-adapters`. Fixtures only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { makeObservation, recordObservation, applyProcessTrigger, startTracker, statusAt, statusViewProblems } from "@kairos/domain";
import { CODEX_HOOK_TABLE_SHAPE, codexAdapter, hookArgs, hookPolicy, inRange, isRefusal, loadManifest, manifestProblems, providerView, stateMapFor, statusPolicyFor, storedArgv } from "@kairos/providers";

const entries = loadManifest();
const codex = entries.find((e) => e.provider === "codex");
const clone = (v) => structuredClone(v);
const BIN = "/opt/homebrew/Caskroom/codex/0.165.0/bin/codex";
const REQ = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "/Users/x/kairos/worktrees/kai-1", binary: BIN, codex_home: "/Users/x/.codex" };
const runner = (stdout, code = 0, timedOut = false) => ({ os: "macos", binary: BIN, run: async () => ({ code, stdout, stderr: "", timedOut }) });

function facts(node, path = "", out = []) {
  if (node && typeof node === "object" && "state" in node && "value" in node) out.push([path, node]);
  else if (Array.isArray(node)) node.forEach((c, i) => facts(c, `${path}[${i}]`, out));
  else if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) facts(v, path ? `${path}.${k}` : k, out);
  return out;
}

test("every shipped manifest entry follows the evidence rules (settle_by on unknown, inferred, reported; a source on verified)", () => {
  assert.deepEqual(entries.map((e) => `${e.provider}/${e.os}`).sort(), ["antigravity/macos", "antigravity/macos", "claude/macos", "codex/macos", "codex/macos", "copilot/macos", "cursor/macos", "gemini/macos", "generic/macos", "grok/macos", "kimi/macos", "kimi/macos", "kimi/macos", "kimi/macos", "opencode/macos", "openrouter/macos"]);
  for (const e of entries) assert.deepEqual(manifestProblems(e), [], `${e.provider}`);
});

test("M8 section 7.4: four open Codex values stay unknown; E1 settled the hook table shape, and the policy is enabled", () => {
  // E1 (KAI-026, 2026-11-18) settled the shape: one -c inline table with the trust entries.
  assert.deepEqual([codex.hooks.config_override_shape.value, codex.hooks.config_override_shape.state], [CODEX_HOOK_TABLE_SHAPE, "verified-local"]);
  assert.match(codex.hooks.config_override_shape.source, /E1/);
  const open = {
    "hooks.sandbox_reaches_sink (E3)": codex.hooks.sandbox_reaches_sink,
    "structured_stream.tui_thread_subscription (E5)": codex.structured_stream.tui_thread_subscription,
    "sandbox.default_mode (E6)": codex.sandbox.default_mode,
    "launch.no_alt_screen_flag": codex.launch.no_alt_screen_flag,
  };
  for (const [name, fact] of Object.entries(open)) {
    assert.equal(fact.value, "unknown", name);
    assert.equal(fact.state, "unknown", name);
    assert.ok(fact.settle_by, name);
  }
  assert.deepEqual([codex.hooks.kairos_policy.value, codex.hooks.kairos_policy.state], ["enabled", "verified-local"], "E1 to E4 passed; the mitigations exist");
  assert.match(codex.hooks.kairos_policy.source, /E1, E2, E4 PASS/);
});

test("version ranges", () => {
  assert.equal(inRange("0.165.0", codex.version_range), true);
  assert.equal(inRange("0.165.9", codex.version_range), true);
  assert.equal(inRange("0.166.0", codex.version_range), false);
  assert.equal(inRange("0.164.9", codex.version_range), false);
  assert.equal(inRange("0.167.1", codex.version_range), false);
  assert.equal(inRange("not-a-version", codex.version_range), false);
});

// ---------------------------------------------------------------- M8-C8: 12 cases

test("M8-C8: 100% of 12 cases keep unknown unknown", async () => {
  let passed = 0;

  // Case 1: out-of-range version. All fields unknown, generic behavior, notice shown.
  const probe = await codexAdapter.probe(runner("codex-cli 0.167.1\n"));
  assert.equal(probe.matched, false);
  assert.equal(probe.version, "0.167.1");
  assert.match(probe.notice, /0\.167\.1 is outside every reviewed range.*generic behavior/);
  for (const [path, fact] of facts(probe.entry)) {
    if (path.startsWith("status_sources[2]")) continue; // The process source is Kairos's own (rule 2).
    assert.equal(fact.value, "unknown", path);
  }
  const spec = codexAdapter.launchSpec(REQ, probe.entry);
  assert.deepEqual(storedArgv(spec), [BIN], "generic behavior: no Kairos flag from an unknown entry");
  assert.deepEqual(spec.expects, { identity: [], status: ["process", "heuristic"] });
  assert.match(spec.notices.join(), /generic behavior/);
  const policy = statusPolicyFor(probe.entry);
  assert.deepEqual(Object.fromEntries(Object.entries(policy.sources).map(([k, v]) => [k, v.enabled])), { hook: false, transcript: false, process: true, heuristic: false });
  assert.deepEqual(providerView(probe).notices, [probe.notice], "the agent header says so");
  // A failed or timed-out probe is the same: every capability unknown.
  for (const r of [runner("", 1), runner("", null, true), runner("codex 9")]) {
    const p = await codexAdapter.probe(r);
    assert.equal(p.matched, false);
    assert.match(p.notice, /every capability is unknown/);
  }
  passed += 1;

  // Cases 2 to 7: six unrecognized provider states keep the state; the raw value stays visible.
  const map = stateMapFor(codex);
  const codexPolicy = statusPolicyFor(codex);
  for (const raw of ["turn_paused", "TaskStarted", "agent_reasoning", "exec_approval_request", "", "\u{1F600}"]) {
    let t = startTracker("s", 1, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 1, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 2, { channel: "host:attached" }).tracker;
    const obs = makeObservation({ session_id: "s", runtime_epoch: 1, source: "transcript", channel: `codex:rollout:${raw}`, observed_at: 10, provider_state: raw }, codexPolicy);
    const r = recordObservation(t, obs, 10, codexPolicy, map);
    assert.equal(r.record.effect, "ignored");
    const v = statusAt(r.tracker, 20, codexPolicy).view;
    assert.equal(v.state, "running", raw);
    assert.equal(v.provider_state, raw, "raw value kept and visible");
    assert.deepEqual(statusViewProblems(v), []);
    passed += 1;
  }

  // Case 8: a process-only agent shows running with activity unknown.
  {
    let t = startTracker("s", 1, 0);
    t = applyProcessTrigger(t, { kind: "spawn_sent" }, 1, { channel: "pty:spawn" }).tracker;
    t = applyProcessTrigger(t, { kind: "host_running" }, 2, { channel: "host:attached" }).tracker;
    const v = statusAt(t, 600_000, codexPolicy).view;
    assert.deepEqual([v.state, v.activity, v.source], ["running", "unknown", "process"]);
    passed += 1;
  }

  // Cases 9 to 12: no fact in state unknown, inferred, reported (or documented) gates a launch spec.
  const baseArgv = storedArgv(codexAdapter.launchSpec(REQ, codex));
  assert.deepEqual(baseArgv, [BIN, "-C", REQ.cwd, "-s", "workspace-write", "-a", "on-request"], "every flag here comes from a verified fact");
  const downgrade = (mutate) => {
    const e = clone(codex);
    mutate(e);
    return codexAdapter.launchSpec(REQ, e);
  };
  // 9: an inferred sandbox flag adds nothing.
  assert.deepEqual(storedArgv(downgrade((e) => (e.launch.sandbox_flag = { ...e.launch.sandbox_flag, state: "inferred", settle_by: "x" }))), [BIN, "-C", REQ.cwd, "-a", "on-request"]);
  passed += 1;
  // 10: a reported approval policy adds nothing.
  assert.deepEqual(storedArgv(downgrade((e) => (e.launch.approval_policy = { ...e.launch.approval_policy, state: "reported", settle_by: "x" }))), [BIN, "-C", REQ.cwd, "-s", "workspace-write"]);
  passed += 1;
  // 11: the unknown --no-alt-screen adds nothing, and the same flag verified would.
  assert.equal(baseArgv.includes("--no-alt-screen"), false);
  assert.ok(storedArgv(downgrade((e) => (e.launch.no_alt_screen_flag = { value: "--no-alt-screen", state: "verified-local", source: "test" }))).includes("--no-alt-screen"), "control: verified would gate");
  passed += 1;
  // 12: hooks "enabled" on a documented or reported fact stay gated; an inferred `supported` refuses the launch.
  for (const state of ["documented", "reported", "inferred", "unknown"]) {
    const e = clone(codex);
    e.hooks.kairos_policy = state === "unknown" ? { value: "unknown", state, settle_by: "x" } : { value: "enabled", state, source: "test", settle_by: "x" };
    e.hooks.config_override_shape = { value: CODEX_HOOK_TABLE_SHAPE, state: "verified-local", source: "test" };
    assert.equal(hookPolicy(e), "gated", state);
    assert.deepEqual(hookArgs(e), [], state);
    assert.equal(statusPolicyFor(e).sources.hook.enabled, false, state);
  }
  const everyInferred = clone(codex);
  for (const [, fact] of facts(everyInferred)) if (fact.state !== "unknown") Object.assign(fact, { state: "inferred", settle_by: "x" });
  const refused = codexAdapter.launchSpec(REQ, everyInferred);
  assert.ok(isRefusal(refused), "nothing inferred gates a launch");
  assert.equal(refused.code, "E_LAUNCH_UNSUPPORTED");
  passed += 1;

  assert.equal(passed, 12);
});
