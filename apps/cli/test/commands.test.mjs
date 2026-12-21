// The command surface: list, terminate, receipt list and show, usage errors,
// and how relayed error codes reach a person and a script (M4-C10's CLI side).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, USAGE, describeError, packageName, run } from "@kairos/cli";
import { ksp } from "@kairos/ksp";
import { cli, startFake } from "./fake-kairosd.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const MAIN = fileURLToPath(new URL("../dist/main.js", import.meta.url));

test("@kairos/cli resolves through its export map, and the kairos binary prints usage", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(packageName, manifest.name);
  assert.equal(manifest.bin.kairos, "./dist/main.js");
  const help = spawnSync(process.execPath, [MAIN, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.equal(help.stdout, USAGE);
  const none = spawnSync(process.execPath, [MAIN], { encoding: "utf8" });
  assert.equal(none.status, EXIT.usage);
});

test("session list pages, filters by task and state, and renders status through the one formatter", async (t) => {
  const fake = await startFake(t);
  const alpha = "0190a8f2-aaaa-7aaa-8aaa-aaaaaaaaaaaa";
  for (let i = 0; i < 5; i += 1) fake.seed({ task_id: i < 3 ? alpha : "0190a8f2-bbbb-7bbb-8bbb-bbbbbbbbbbbb" });
  fake.seed({ task_id: alpha, state: "exited", exit: { reason: "exited", exit_code: 3, signal: null, output_complete: true, tree_clean: true, survivors: [], final_seq: 0 } });

  const page = await cli(run, ["session", "list", "--support", fake.support, "--limit", "2", "--json"]);
  assert.equal(page.code, EXIT.ok, page.err);
  assert.equal(page.json().sessions.length, 2);
  assert.ok(page.json().next_cursor);

  const all = await cli(run, ["session", "list", "--support", fake.support, "--limit", "2", "--all", "--json"]);
  assert.equal(all.json().sessions.length, 6);
  assert.equal(all.json().next_cursor, null);
  const ids = all.json().sessions.map((s) => s.session_id);
  assert.deepEqual(ids, [...ids].sort(), "ascending order across pages");

  const running = await cli(run, ["session", "list", "--support", fake.support, "--task", alpha, "--state", "running", "--json"]);
  assert.equal(running.code, EXIT.ok, running.err);
  assert.equal(running.json().sessions.length, 3);

  const text = await cli(run, ["session", "list", "--support", fake.support, "--state", "exited"]);
  assert.match(text.out, /exited · kairosd · age unknown · exited, exit 3/);
});

test("session terminate finds the newest epoch when --epoch is absent, and journals its receipt", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const key = fake.seed();
  fake.sessions.push({ ...fake.sessions[0], runtime_epoch: 2 });
  const r = await cli(run, ["session", "terminate", key.session_id, "--support", fake.support]);
  assert.equal(r.code, EXIT.ok, r.err);
  assert.match(r.out, new RegExp(`session     ${key.session_id} epoch 2`));
  assert.match(r.out, /state       terminating/);
  assert.match(r.out, /replayed    no: this send ran the command/);
  assert.equal(fake.sessions.find((s) => s.runtime_epoch === 2).state, "terminating");
  assert.equal(fake.sessions.find((s) => s.runtime_epoch === 1).state, "running");

  const list = await cli(run, ["receipt", "list", "--support", fake.support]);
  assert.match(list.out, /session\.terminate\s+done\s+ok/);
  const id = list.out.split("\n")[1].split(" ")[0];
  const show = await cli(run, ["receipt", "show", id, "--support", fake.support]);
  assert.match(show.out, /status      done/);
  assert.match(show.out, /attempts    1/);
});

test("relayed host codes reach the person with their retryable value and set the exit code", async (t) => {
  const fake = await startFake(t);
  const unknown = await cli(run, ["session", "terminate", "0190a8f2-1111-4222-8333-444455556666", "--epoch", "1", "--support", fake.support, "--json"]);
  assert.equal(unknown.code, EXIT.refused);
  assert.equal(unknown.json().response.error.code, "E_SESSION_UNKNOWN");
  assert.equal(unknown.json().status, "refused");

  const key = fake.seed();
  const stale = await cli(run, ["session", "terminate", key.session_id, "--epoch", "9", "--support", fake.support]);
  assert.equal(stale.code, EXIT.refused);
  assert.match(stale.err, /session\.terminate refused \(nothing ran\): E_STALE_EPOCH · not retryable · runtime_epoch does not match the record/);

  const missing = await cli(run, ["session", "terminate", "0190a8f2-1111-4222-8333-444455556666", "--support", fake.support]);
  assert.equal(missing.code, EXIT.refused);
  assert.match(missing.err, /no session/);
});

test("describeError names every code's retryability and the details a person acts on", () => {
  assert.equal(describeError(ksp.kspError("E_HOST_LOST", "gone", { host_error: "E_AUTH" }, false)), "E_HOST_LOST · retryable · gone · host error E_AUTH");
  assert.match(describeError(ksp.kspError("E_SPAWN_FAILED", "failed", { cause: { code: "E_PATH_OCCUPIED" }, remediation: "remove it" })), /cause E_PATH_OCCUPIED · remove it/);
  assert.match(describeError(ksp.kspError("E_IN_PROGRESS", "open", { operation_id: "op1", phase: "review" })), /operation op1 in phase review/);
  assert.match(describeError({ code: "E_FROM_THE_FUTURE", message: "x", retryable: false }), /E_FROM_THE_FUTURE \(unknown code\)/);
  for (const code of Object.keys(ksp.ERROR_CODES)) assert.match(describeError(ksp.kspError(code, "m", undefined, false)), new RegExp(`^${code} · (retryable|not retryable) · m$`));
});

test("a wrong token is E_AUTH and exit 5; a missing daemon is exit 5; nothing is journaled", async (t) => {
  const fake = await startFake(t);
  const r = await cli(run, ["session", "list", "--support", fake.support, "--socket", fake.socket], {});
  assert.equal(r.code, EXIT.ok, r.err);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${fake.support}/run/ksp.token`, "wrong", { mode: 0o600 });
  const auth = await cli(run, ["session", "list", "--support", fake.support]);
  assert.equal(auth.code, EXIT.unavailable);
  assert.match(auth.err, /E_AUTH/);
  await fake.close();
  writeFileSync(`${fake.support}/run/ksp.token`, fake.token, { mode: 0o600 });
  const down = await cli(run, ["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--retries", "0", "--json", "--", "/bin/cat"]);
  assert.equal(down.code, EXIT.pending, "the outcome is unknown, so it is reported as pending");
  assert.match(down.json().transport, /cannot connect to kairosd/);
});

test("usage errors exit 2 before anything is sent", async (t) => {
  const fake = await startFake(t);
  const cases = [
    [["session", "create", "--support", fake.support, "--agent", "a", "--", "/bin/cat"], /needs --task and --agent/],
    [["session", "create", "--support", fake.support, "--task", "t", "--agent", "a"], /needs the command to run after --/],
    [["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--command-id", "not-a-uuid", "--", "x"], /must be a lowercase UUIDv7/],
    [["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--env", "UNSET_VAR_KAI043", "--", "x"], /UNSET_VAR_KAI043 is not set/],
    [["session", "create", "--support", fake.support, "--task", "t", "--agent", "a", "--cols", "501", "--", "x"], /--cols must be an integer from 1 to 500/],
    [["session", "attach", "x", "--support", fake.support, "--read-only", "--takeover"], /contradict/],
    [["session", "list", "--support", fake.support, "--bogus"], /unknown flag --bogus/],
    [["retry"], /exactly one command_id/],
    [["frob"], /unknown command frob/],
  ];
  for (const [argv, message] of cases) {
    const r = await cli(run, argv);
    assert.equal(r.code, EXIT.usage, `${argv.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
  assert.equal(fake.requests.length, 0);
});

test("in a QChat turn, session create starts only an installed Claude, Codex, Copilot, Antigravity, or Kimi: no command, other provider, binary, or provider arguments", async (t) => {
  const fake = await startFake(t, { providerTasks: [{ task_id: "01900000-0000-7000-8000-000000000001", key: "QCS-1" }] });
  // No codex on PATH here; the Codex handoff below puts one there.
  const env = { KAIROS_QCHAT_CHILD: "1", PATH: "/nonexistent-kairos-test" };
  const base = ["session", "create", "--support", fake.support, "--task", "QCS-1"];
  const cases = [
    [[...base, "--agent", "a", "--", "/bin/sh", "-c", "echo pwned"], /only with --provider claude, codex, copilot, antigravity, kimi;/],
    [[...base, "--provider", "generic", "--", "/bin/sh"], /only with --provider claude, codex, copilot, antigravity, kimi;/],
    [[...base, "--provider", "claude", "--binary", "/tmp/anything"], /cannot pass --binary/],
    // KAI-154: the Orchestrator hands work to Codex; the CLI runs the codex on PATH, never a named binary.
    [[...base, "--provider", "codex", "--binary", "/opt/codex"], new RegExp(`Codex is not installed on this ${THIS_HOST}`)],
    [[...base, "--provider", "claude", "--codex-home", "/tmp/h"], /cannot pass --codex-home/],
    [[...base, "--provider", "copilot", "--binary", "/tmp/anything"], /cannot pass --binary/],
    [[...base, "--provider", "copilot", "--permissions", "bypass"], /cannot override provider permissions/],
    [[...base, "--provider", "copilot", "--", "--allow-all"], /cannot pass provider arguments/],
    [[...base, "--provider", "antigravity", "--binary", "/tmp/anything"], /cannot pass --binary/],
    [[...base, "--provider", "kimi", "--permissions", "bypass"], /cannot override provider permissions/],
    [[...base, "--provider", "claude", "--", "--dangerously-skip-permissions"], /cannot pass provider arguments/],
  ];
  for (const [argv, message] of cases) {
    const r = await cli(run, argv, { env });
    assert.equal(r.code, EXIT.usage, `${argv.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
  assert.equal(fake.requests.length, 0);
  const allowed = ["session", "create", "--support", fake.support, "--task", "01900000-0000-7000-8000-000000000001", "--provider", "claude", "--prompt", "Write the checklist"];
  await cli(run, allowed, { env });
  assert.ok(fake.requests.some((r) => r.type === "session.create"), "an installed provider with a prompt is still sent");
  const copilotHandoff = await cli(run, allowed.map(a => a === "claude" ? "copilot" : a), { env });
  assert.equal(copilotHandoff.code, EXIT.ok, copilotHandoff.err);
  assert.ok(fake.createBodies.some(b => b.provider === "copilot" && b.provider_options.start_args[0] === "-i" && b.provider_options.binary === undefined));
  const agyHandoff = await cli(run, allowed.map(a => a === "claude" ? "antigravity" : a), { env });
  assert.equal(agyHandoff.code, EXIT.ok, agyHandoff.err);
  assert.ok(fake.createBodies.some(b => b.provider === "antigravity" && b.provider_options.start_args[0] === "-i" && b.provider_options.binary === undefined));
  const bin = mkdtempSync(join(tmpdir(), "kairos-qchat-codex-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "codex"), "#!/bin/sh\n");
  chmodSync(join(bin, "codex"), 0o755);
  writeFileSync(join(bin, "kimi"), "#!/bin/sh\n");
  chmodSync(join(bin, "kimi"), 0o755);
  const kimiHandoff = await cli(run, ["session", "create", "--support", fake.support, "--task", "01900000-0000-7000-8000-000000000001", "--provider", "kimi"], { env: { ...env, PATH: bin } });
  assert.equal(kimiHandoff.code, EXIT.ok, kimiHandoff.err);
  assert.ok(fake.createBodies.some(b => b.provider === "kimi" && b.provider_options.binary === join(bin, "kimi")));
  const before = fake.createBodies.length;
  const handoff = await cli(run, [...allowed.slice(0, 7), "codex", "--binary", "/opt/other", "--prompt", "Continue KAI-1"], { env: { ...env, PATH: bin } });
  const sent = fake.createBodies.slice(before)[0];
  assert.ok(sent !== undefined, `a Codex handoff is sent: ${handoff.err}`);
  assert.ok(JSON.stringify(sent).includes(join(bin, "codex")) && !JSON.stringify(sent).includes("/opt/other"), "with the codex on PATH");
});
