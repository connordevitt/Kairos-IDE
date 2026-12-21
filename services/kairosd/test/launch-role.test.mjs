// KAI-124: the launch role and Kairos's own lines in the launch context. The role is the launch's
// explicit provider_options.role, else the task placement model's recorded answer, else what the
// first prompt asks for, else engineering. Every launch gets the Kairos brief (task, agent, CLI,
// sub-agent command); an orchestrator also gets Kairos's built-in orchestrator rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KAIROS_ORCHESTRATOR_RULES, STRUCTURED_OUTPUT_RULES, kairosCliLines, launchRoleFromPrompt } from "@kairos/domain/development";
import { launchRole, withDevelopmentContract } from "../dist/development/tools/launch.js";

const input = { task_id: "t", task_key: "KAI-7", agent_id: "01a2", project_id: null };
const base = async () => ({ text: "## Kairos context\n\n### User\n- likes tests\n", characters: 40, estimated_tokens: 10, metadata_kind: "selector" });

test("launchRoleFromPrompt: asks for other agents are orchestrator; agents as a topic are not", () => {
  for (const ask of [
    "launch sub agents in kairos as needed",
    "Use subagents for the review.",
    "Spawn 3 agents to port the tests",
    "start another agent for the docs",
    "fan out parallel agents per module",
    "Please orchestrate this refactor",
    "act as the orchestrator for KAI-12",
    "kick off two Codex agents",
  ]) assert.equal(launchRoleFromPrompt(ask), "orchestrator", ask);
  for (const topic of [
    "Fix the agent launch flow",
    "Kairos launches agents with the wrong cwd",
    "Show the agent's title in the rail",
    "Add permission modes for agents",
    "the orchestrator contract lint is wrong",
    "",
  ]) assert.equal(launchRoleFromPrompt(topic), null, topic);
  assert.equal(launchRoleFromPrompt(null), null);
});

test("launchRole: explicit, then the placement model's, then the prompt's, then engineering", () => {
  const recorded = (role) => () => role;
  assert.deepEqual(launchRole({ ...input, role: "engineering", prompt: "spawn sub-agents" }, recorded("orchestrator")), { role: "engineering", source: "explicit" });
  assert.deepEqual(launchRole({ ...input, role: "Orchestrator" }), { role: "orchestrator", source: "explicit" });
  assert.deepEqual(launchRole({ ...input, prompt: "spawn sub-agents" }, recorded("engineering")), { role: "engineering", source: "placement" });
  assert.deepEqual(launchRole({ ...input, prompt: "fix a bug" }, recorded("orchestrator")), { role: "orchestrator", source: "placement" });
  assert.deepEqual(launchRole({ ...input, prompt: "spawn sub-agents" }, recorded(null)), { role: "orchestrator", source: "prompt" });
  assert.deepEqual(launchRole({ ...input, prompt: "fix a bug" }), { role: "engineering", source: "default" });
  assert.deepEqual(launchRole({ ...input, prompt: "use subagents" }, () => { throw new Error("broken"); }), { role: "orchestrator", source: "prompt" });
});

test("every launch leads with the Kairos brief; an orchestrator ends with the built-in rules", async () => {
  const traced = [];
  const source = withDevelopmentContract(base, () => null, { support: "/S", recordedRole: () => null, trace: (event, fields) => traced.push([event, fields]) });
  const engineer = await source({ ...input, prompt: "fix a bug" });
  const lines = engineer.text.split("\n");
  assert.equal(lines[0], "Kairos task KAI-7, agent 01a2. Task folder /S/tasks/KAI-7: plan.md, agent-log.md, data.md, evidence/.");
  assert.match(lines[1], /`kairos --help` lists every command/);
  assert.equal(lines[2], 'Sub-agents are Kairos agents: `kairos session create --task KAI-7 --provider claude --prompt "<brief>"`, not your CLI\'s in-process subagents.');
  // KAI-128: the scheduling line teaches the schedule CLI to every agent (Focus Queue's global instructions, line 4).
  assert.match(lines[3], /^Scheduling: `kairos schedule add <TASK> <title> <prompt> --in <min>\|--at "<HH:mm\|yyyy-MM-dd HH:mm>" \[--every <min>\] \[--provider <name>\]`/);
  // kairosd delivers resumes itself (KAI-128 lane 5, M8 section 3.7), so the line teaches them again,
  // with Focus Queue's no-fallback rule; no provider list (Kimi is schedulable too).
  assert.match(lines[3], /registers a future agent launch; add `--resume-agent <AGENT-ID> \(--latest-at <time>\|--grace-minutes <min>\)` for one prompt to that exact live session, never a launch or reopen\./);
  assert.doesNotMatch(lines[3], /provider claude or codex/);
  assert.match(lines[3], /`schedule list \[<TASK>\]`, `cancel <ID>`, `retime <ID> --in\|--at`/);
  assert.match(lines[3], /Register any future run you promise\.$/);
  assert.ok(Buffer.byteLength(lines[3]) <= 450, `${Buffer.byteLength(lines[3])} bytes`);
  // KAI-156: launch options, launch windows, command schedules, notify, and agent get.
  assert.match(lines[4], /^Launch options \(session create and schedule add\): `--role`, `-- <provider args>`, `--exit-when-idle <min>`\./);
  assert.match(lines[4], /`--window-end <time> --on-late skip\|next-day`, or `--command -- <argv>`/);
  assert.match(lines[4], /`--command -- <argv>` to run a command, not an agent\. `kairos agent get <id>` shows the revision `agent update` needs\.$/);
  assert.ok(Buffer.byteLength(lines[4]) <= 450, `${Buffer.byteLength(lines[4])} bytes`);
  // KAI-155: notify has its own line: the command, where it goes, and when to use it.
  assert.match(lines[5], /^Notify: `kairos notify --title <t> --body <text> \[--file <md>\]` alerts the user now/);
  assert.match(lines[5], /--task defaults to yours\. Use it to raise `attention`: a decision, a blocker, or finished work someone waits on, never routine progress\.$/);
  assert.ok(Buffer.byteLength(lines[5]) <= 450, `${Buffer.byteLength(lines[5])} bytes`);
  // KAI-231: how a notice reads: short title, 1 to 3 need-to-know sentences, details in the attached file.
  assert.match(lines[6], /^Notify text: `--title` is short and scannable/);
  assert.match(lines[6], /`--body` is 1 to 3 short sentences, need-to-know only: the outcome, the time if it matters, and exact QA or action items/);
  assert.match(lines[6], /Never put commit hashes, file paths, branch names, internal IDs, test counts, or implementation detail in it; a detailed report goes in a \.md file via `--file <md>`\.$/);
  assert.ok(Buffer.byteLength(lines[6]) <= 450, `${Buffer.byteLength(lines[6])} bytes`);
  assert.match(lines[7], /^Notify auto-clear: notices auto-clear 3d after viewed/);
  assert.match(lines[7], /`--auto-clear <N\[m\|h\|d\]\|off>`/);
  assert.ok(Buffer.byteLength(lines[7]) <= 450, `${Buffer.byteLength(lines[7])} bytes`);
  assert.ok(engineer.text.endsWith("### User\n- likes tests"), "the selected block follows, trailing newlines trimmed");
  assert.ok(!engineer.text.includes("Kairos orchestrator rules:"));
  assert.equal(engineer.characters, [...engineer.text].length);

  const orchestrator = await source({ ...input, prompt: "launch sub agents in kairos as needed" });
  assert.ok(orchestrator.text.endsWith(`Kairos orchestrator rules:\n${KAIROS_ORCHESTRATOR_RULES}`));
  assert.ok(orchestrator.text.startsWith("Kairos task KAI-7, agent 01a2."));
  assert.deepEqual(traced.map(([, f]) => [f.role, f.source]), [["engineering", "default"], ["orchestrator", "prompt"]]);
  // The built-in rules stay small: Focus Queue's are about 1,900 characters.
  assert.ok([...KAIROS_ORCHESTRATOR_RULES].length <= 1_600, `${[...KAIROS_ORCHESTRATOR_RULES].length} characters`);
  // Without daemon options (the contract-only path), no brief is added.
  assert.equal((await withDevelopmentContract(base, () => null)({ ...input })).text, (await base()).text);
});

test("KAI-255: an owner's signed CLI lines replace Kairos's; structured output follows its setting at each launch", async () => {
  let cli = null;
  let text = "";
  let on = false;
  const tools = () => ({ launchContract: async (_project, role) => ({ text, inlinedCharacters: 0, role, cli }) });
  const source = withDevelopmentContract(base, tools, { support: "/S", structuredOutput: () => on });
  const plain = (await source({ ...input })).text;
  const expectedCli = kairosCliLines("engineering", "KAI-7");
  assert.deepEqual(plain.split("\n").slice(1, 1 + expectedCli.length), expectedCli);
  assert.ok(!plain.includes("Supervising:") && !plain.includes("Structured output"));
  assert.ok((await source({ ...input, role: "orchestrator" })).text.includes("\nSupervising: `kairos session list --task KAI-7`"));
  on = true;
  assert.equal((await source({ ...input })).text, `${plain}\n\nStructured output (the user turned this on in Settings):\n${STRUCTURED_OUTPUT_RULES}`);
  on = false;
  assert.equal((await source({ ...input })).text, plain, "off again, the next launch carries none of it");
  cli = "- Mine.";
  text = "Engineering contract: x";
  const own = (await source({ ...input })).text;
  assert.ok(own.startsWith("Kairos task KAI-7, agent 01a2. Task folder /S/tasks/KAI-7: plan.md, agent-log.md, data.md, evidence/.\n- Mine.\n\n"));
  assert.ok(!own.includes("kairos schedule add") && own.endsWith("Engineering contract: x"));
});
