// `kairos placement` and `kairos session create --provider` without --task (KAI-088 lane A):
// the bodies the CLI sends, its output, and its exit codes. The scripted kairosd stands in for
// placement; the real rule runs in services/kairosd/test/placement.test.mjs and end to end in
// scripts/qa/placement-e2e.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { cli, startFake } from "./fake-kairosd.mjs";

test("kairos placement sends cwd, prompt, create, task and provider session; prints the record", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const placed = await cli(run, ["placement", "--support", fake.support, "--prompt", "Fix the login", "--cwd", "/tmp/../tmp/work"]);
  assert.equal(placed.code, EXIT.ok, placed.err);
  assert.match(placed.out, /status {6}placed \(created-task\)/);
  assert.match(placed.out, /task {8}FAK-001 fake \(created\)/);
  assert.match(placed.out, /record {6}\/fake\/placements\//);
  const sent = fake.placementBodies[0];
  assert.deepEqual(Object.keys(sent).sort(), ["command_id", "create", "cwd", "prompt"]);
  assert.equal(sent.cwd, "/tmp/work", "the CLI resolves --cwd to an absolute path");
  assert.equal(sent.create, true);

  await cli(run, ["placement", "--support", fake.support, "--prompt", "", "--cwd", "/tmp", "--task", "KAI-7", "--provider-session", "thread-1", "--no-create"]);
  const second = fake.placementBodies[1];
  assert.equal(second.create, false);
  assert.equal(second.task_id, "KAI-7");
  assert.equal(second.provider_session_id, "thread-1");

  const json = await cli(run, ["placement", "--support", fake.support, "--prompt", "x", "--cwd", "/tmp", "--json"]);
  assert.equal(json.json().response.body.placement.status, "placed");
});

test("kairos placement exits 1 on blocked-conflict and 0 on project-inbox", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  fake.placement = { status: "blocked-conflict", reason: "ambiguous", message: "The working directory matches more than one project.", remediation: "Choose the task explicitly with --task <id> before writing.", task_id: null, task_key: null, task_title: null, task_created: false, project_id: null, project_name: null, candidates: ["01a1f5b2-c013-768e-b0ba-f7a46c27e647"] };
  const blocked = await cli(run, ["placement", "--support", fake.support, "--prompt", "x", "--cwd", "/tmp"]);
  assert.equal(blocked.code, EXIT.failed);
  assert.match(blocked.out, /status {6}blocked-conflict \(ambiguous\)/);
  assert.match(blocked.out, /next {8}Choose the task explicitly/);
  assert.match(blocked.out, /candidates {2}01a1f5b2/);
  fake.placement = { status: "project-inbox", reason: "no-repository", project_inbox: true };
  const inbox = await cli(run, ["placement", "--support", fake.support, "--prompt", "y", "--cwd", "/tmp"]);
  assert.equal(inbox.code, EXIT.ok);
  assert.match(inbox.out, /status {6}project-inbox \(no-repository\)/);
});

test("session create --provider without --task needs --prompt and sends placement instead of task_id", async (t) => {
  const fake = await startFake(t, { servesReceipts: true });
  const missing = await cli(run, ["session", "create", "--support", fake.support, "--provider", "generic", "--", "/bin/true"]);
  assert.equal(missing.code, EXIT.usage);
  assert.match(missing.err, /needs --prompt/);
  const stray = await cli(run, ["session", "create", "--support", fake.support, "--task", "01a1f5b2-c013-768e-b0ba-f7a46c27e645", "--provider", "generic", "--prompt", "x", "--", "/bin/true"]);
  assert.equal(stray.code, EXIT.usage);
  const refused = await cli(run, ["session", "create", "--support", fake.support, "--provider", "generic", "--prompt", "Add a health check", "--provider-session", "thread-9", "--", "/bin/true"]);
  assert.equal(refused.code, EXIT.refused, refused.err);
  assert.match(refused.err, /E_WORKSPACE_UNAVAILABLE/);
  const body = fake.createBodies[0];
  assert.equal(body.task_id, undefined);
  assert.deepEqual(body.placement, { cwd: process.cwd(), prompt: "Add a health check", provider_session_id: "thread-9" });
  assert.equal(body.provider, "generic");
  assert.equal(body.agent_id, null);
});

test("KAI-124: session create --task <KEY> --provider claude --prompt starts a named sub-agent; --role picks its contract", async (t) => {
  const TASK = "01a1f5b2-c013-768e-b0ba-f7a46c27e645";
  const fake = await startFake(t, { servesReceipts: true, providerTasks: [{ task_id: TASK, key: "KAI-7" }] });
  const made = await cli(run, ["session", "create", "--support", fake.support, "--task", "KAI-7", "--provider", "claude", "--role", "orchestrator", "--prompt", "-Port the tests to node:test"]);
  assert.equal(made.code, EXIT.ok, made.err);
  assert.match(made.out, /agent {7}01a1f5b2-c013-768e-b0ba-f7a46c27e6aa/);
  const body = fake.createBodies[0];
  assert.equal(body.task_id, TASK, "the key resolved to the task_id");
  assert.equal(body.placement, undefined);
  assert.deepEqual(body.provider_options, { argv: [], start_args: ["--", "-Port the tests to node:test"], role: "orchestrator" });
  // The task placement agent names the new agent from its first prompt, as the New Agent sheet does.
  assert.equal(fake.promptRecords.length, 1);
  const record = fake.promptRecords[0];
  assert.equal(record.role, "cli");
  assert.deepEqual({ ...record.body, command_id: typeof record.body.command_id }, { command_id: "string", task_id: TASK, agent_id: "01a1f5b2-c013-768e-b0ba-f7a46c27e6aa", prompt: "-Port the tests to node:test", task_created: false, name_agent: ["title", "description"] });
  // No prompt, no naming call; --role alone rides provider_options.
  const plain = await cli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "codex", "--binary", "/usr/local/bin/codex", "--role", "engineering"]);
  assert.equal(plain.code, EXIT.ok, plain.err);
  assert.deepEqual(fake.createBodies[1].provider_options, { binary: "/usr/local/bin/codex", argv: [], role: "engineering" });
  assert.equal(fake.promptRecords.length, 1);
  // Usage errors: a prompt for Kimi, an empty prompt, a bad role, an unknown key.
  for (const [argv, pattern] of [
    [["--task", TASK, "--provider", "kimi", "--binary", "/k", "--prompt", "x"], /claude, codex, copilot, gemini, antigravity, openrouter, grok, or opencode/],
    [["--task", TASK, "--provider", "claude", "--prompt", "  "], /must not be empty/],
    [["--task", TASK, "--provider", "claude", "--role", "boss"], /engineering or orchestrator/],
    [["--task", "KAI-404", "--provider", "claude"], /no task with key/],
  ]) {
    const bad = await cli(run, ["session", "create", "--support", fake.support, ...argv]);
    assert.equal(bad.code, EXIT.usage, `${argv.join(" ")}: ${bad.err}`);
    assert.match(bad.err, pattern);
  }
});
