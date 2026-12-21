// KAI-156 lane H: the reviewed Codex 0.177 entry, against what codex-cli 0.177.4 itself answered
// (fixtures/codex-0177-hooks-list.json) and the live runs in tasks/KAI-156/evidence/H. The 0.165 entry
// keeps its own tests; here the two must not leak into each other or into an unreviewed version.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  CODEX_EVENT_LABELS, claudeAdapter, codexAdapter, codexHookHash, genericAdapter, hookPolicy, isRefusal, kimiAdapter, launchOptionWarnings,
  loadManifest, manifestProblems, selectEntry, stateMapFor, statusPolicyFor, storedArgv, trustKey, unknownEntry,
} from "@kairos/providers";

const manifest = loadManifest();
const entry = selectEntry(manifest, "codex", "0.177.4", "macos");
const old = selectEntry(manifest, "codex", "0.165.0", "macos");
const REQ = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "/Users/x/kairos/worktrees/kai-1", binary: "/opt/homebrew/bin/codex", codex_home: "/Users/x/.codex", runtime_version: "0.177.4" };
const THREAD = "0193a0c0-0000-7000-8000-0000000000bb";

test("0.177.x selects its own reviewed entry; its neighbours stay unreviewed and 0.165 keeps its entry", async () => {
  assert.equal(entry.version_range, ">=0.177.0 <0.178.0");
  assert.equal(old.version_range, ">=0.165.0 <0.166.0");
  for (const version of ["0.164.9", "0.166.0", "0.176.9", "0.178.0"]) assert.equal(selectEntry(manifest, "codex", version, "macos"), null, version);
  const probe = await codexAdapter.probe({ os: "macos", binary: REQ.binary, run: async () => ({ code: 0, stdout: "codex-cli 0.177.4\n", stderr: "", timedOut: false }) });
  assert.deepEqual([probe.version, probe.matched, probe.notice, probe.entry], ["0.177.4", true, null, entry]);
  assert.deepEqual(manifestProblems(entry), []);
});

test("every verified fact cites 0.177 evidence, never a 0.165 run", () => {
  const visit = (node, path) => {
    if (node === null || typeof node !== "object") return;
    if ("state" in node && "value" in node) {
      if (path.startsWith("status_sources.2") || path.startsWith("status_sources.3")) return; // Kairos's own process and heuristic sources.
      if (node.state.startsWith("verified")) assert.match(node.source, /0\.177|KAI-156/, path);
      return;
    }
    for (const [key, value] of Object.entries(node)) visit(value, path === "" ? key : `${path}.${key}`);
  };
  visit(entry, "");
});

test("the trust hash reproduces all 14 of 0.177.4's hooks/list hashes, which it trusted", () => {
  const { hooks } = JSON.parse(readFileSync(new URL("./fixtures/codex-0177-hooks-list.json", import.meta.url), "utf8"));
  assert.equal(hooks.length, 14);
  for (const [event] of Object.entries(CODEX_EVENT_LABELS)) {
    const listed = hooks.find((h) => h.key === trustKey(event, "darwin"));
    assert.equal(listed?.trustStatus, "trusted", event);
    assert.equal(codexHookHash(event, { type: "command", command: listed.command, timeout: listed.timeout }), listed.currentHash, event);
  }
});

test("0.177 launches carry each permission mode, see turns end through hooks, and resume by id", () => {
  const argv = (permissions) => storedArgv(codexAdapter.launchSpec({ ...REQ, ...(permissions ? { permissions } : {}) }, entry)).slice(1);
  const at = (sandbox, approval) => ["-C", REQ.cwd, "-s", sandbox, "-a", approval];
  assert.deepEqual(argv(), at("workspace-write", "on-request"));
  assert.deepEqual(argv("auto"), at("workspace-write", "never"));
  assert.deepEqual(argv("bypass"), at("danger-full-access", "never"));
  assert.equal(hookPolicy(entry), "enabled");
  assert.equal(statusPolicyFor(entry).sources.hook.enabled, true);
  assert.deepEqual([stateMapFor(entry).Stop, stateMapFor(entry).Interrupt, stateMapFor(entry).PermissionRequest], ["waiting_input", "waiting_input", "waiting_approval"]);
  const resumed = codexAdapter.resumeSpec({ ...REQ, permissions: "auto", provider_session_id: THREAD }, entry);
  assert.equal(isRefusal(resumed), false);
  assert.deepEqual(storedArgv(resumed), [REQ.binary, "resume", THREAD, ...at("workspace-write", "never")]);
  for (const flag of ["--yolo", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--worktree"]) assert.equal(codexAdapter.launchSpec({ ...REQ, argv: [flag] }, entry).code, "E_FORBIDDEN_FLAG", flag);
});

test("launchOptionWarnings: an unreviewed version names each requested option that will not apply", () => {
  const unreviewed = { entry: unknownEntry("codex", "0.178.0", "macos"), version: "0.178.0" };
  const both = launchOptionWarnings(codexAdapter, { ...unreviewed, permissions: "bypass", idle_exit_minutes: 5 });
  assert.equal(both.length, 2);
  assert.match(both[0], /^--permissions bypass will not apply: Kairos has not reviewed Codex 0\.178\.0.*may stop at approval prompts/);
  assert.match(both[1], /^--exit-when-idle 5 will not apply: Kairos has not reviewed Codex 0\.178\.0.*cannot see when a turn ends/);
  assert.match(launchOptionWarnings(codexAdapter, { ...unreviewed, idle_exit_minutes: 0 })[0], /^--exit-when-done will not apply/);
  assert.match(launchOptionWarnings(codexAdapter, { ...unreviewed, permissions: "ask" })[0], /^--permissions ask will not apply/, "an explicit ask is a request too");
  assert.match(launchOptionWarnings(codexAdapter, { ...unreviewed, settings_permissions: "auto" })[0], /^The Settings permission mode "auto" for Codex will not apply/);
  assert.deepEqual(launchOptionWarnings(codexAdapter, { ...unreviewed, settings_permissions: "ask" }), [], "nothing was asked for");
  assert.deepEqual(launchOptionWarnings(codexAdapter, unreviewed), []);
  assert.match(launchOptionWarnings(codexAdapter, { entry: unknownEntry("codex", null, "macos"), version: null, permissions: "bypass" })[0], /could not read the installed Codex version/);
  assert.match(launchOptionWarnings(claudeAdapter, { entry: unknownEntry("claude", "9.0.0", "macos"), version: "9.0.0", idle_exit_minutes: 1 })[0], /not reviewed Claude Code 9\.0\.0/);
});

test("launchOptionWarnings: a reviewed version warns only when a turn end cannot be seen", () => {
  for (const e of [entry, old]) {
    const asked = { entry: e, version: "0.0.0", permissions: "bypass", idle_exit_minutes: 1 };
    assert.deepEqual(launchOptionWarnings(codexAdapter, asked), []);
    assert.deepEqual(launchOptionWarnings(codexAdapter, { ...asked, hooks: "enabled" }), []);
    assert.deepEqual(launchOptionWarnings(codexAdapter, { ...asked, hooks: "off" }), ["--exit-when-idle 1 will not apply: Kairos's hooks are off for this Codex launch, so it cannot see when a turn ends. The session stays open until you end it."]);
  }
  for (const [adapter, provider, version] of [[claudeAdapter, "claude", "2.1.337"], [kimiAdapter, "kimi", "2.9.0"]]) {
    const e = selectEntry(manifest, provider, version, "macos");
    assert.deepEqual(launchOptionWarnings(adapter, { entry: e, version, permissions: "bypass", idle_exit_minutes: 1, hooks: "off" }), [], `${provider} reads its transcript`);
  }
  const generic = selectEntry(manifest, "generic", null, "macos");
  assert.match(launchOptionWarnings(genericAdapter, { entry: generic, version: null, permissions: "auto", idle_exit_minutes: 0 }).join("\n"), /^--exit-when-done will not apply unless the command reports its own turn ends: .*plain terminal program/);
});
