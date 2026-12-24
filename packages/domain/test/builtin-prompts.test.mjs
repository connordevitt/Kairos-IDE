import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILT_IN_PROMPTS, builtInPlanningGuideline, builtInPromptDocument } from "../dist/builtin-prompts.js";
import { guidelinePrompt, CONTRACT_GENERATOR_TEMPLATE, KAIROS_ORCHESTRATOR_RULES } from "../dist/development/index.js";
import { canvasNextStep } from "../dist/canvas.js";
import { COPILOT_INSTRUCTIONS_FILE, COPILOT_QCHAT_TOOL_RULES, copilotStructuredPrompt, GEMINI_CONTEXT_FILE, GEMINI_CONTEXT_FOLDER, ANTIGRAVITY_CONTEXT_FILE, ANTIGRAVITY_CONTEXT_FOLDER } from "../dist/builtin-agent-instructions.js";

const byId = (id) => BUILT_IN_PROMPTS.find((p) => p.id === id);

test("all 22 requested categories and ten Kairos additions have readable build-owned documents", () => {
  const ids = ["queue-agent", "task-placement", "data-extraction", "development-steward", "contract-generator",
    "document-editor", "document-reader", "document-fork", "push-review", "daily-classification", "daily-analysis",
    "claude-editor", "kimi-profiles", "copilot-instructions", "gemini-instructions", "antigravity-instructions",
    "openrouter-instructions", "grok-instructions", "opencode-instructions", "cursor-instructions", "canvas-feedback", "concept-generator", "research-generator",
    "design-generator", "prd-generator", "technical-design-generator", "module-generator", "devplan-generator", "task-cleaner", "live-status", "kairos-launch", "structured-output"];
  assert.deepEqual(BUILT_IN_PROMPTS.map((p) => p.id), ids);
  assert.equal(new Set(BUILT_IN_PROMPTS.map((p) => p.fileName)).size, ids.length);
  for (const prompt of BUILT_IN_PROMPTS) {
    const document = builtInPromptDocument(prompt);
    assert.ok(document.startsWith(`# ${prompt.title}\n`));
    assert.ok(document.includes(prompt.delivery));
    assert.ok(prompt.text.length > 40);
    assert.doesNotMatch(document, /focus-queue-session|ECC Focus Queue|\/Users\/|KAIROS_REPORT_TOKEN/);
    assert.ok(document.includes(prompt.available ? "read-only" : "Not available in Kairos"));
  }
});

test("missing workflows explain availability without shipping invented instructions", () => {
  const absent = BUILT_IN_PROMPTS.filter((p) => !p.available);
  assert.equal(absent.length, 9);
  for (const prompt of absent) assert.equal(prompt.text, "Kairos does not run a built-in model prompt for this workflow.");
  assert.match(byId("task-placement").delivery, /deterministically/);
  assert.match(byId("concept-generator").delivery, /no concept-generation model call/);
});

test("planning, contract, launch, and canvas copies come from their Kairos runtime sources", () => {
  for (const id of ["concept", "research", "design", "prd", "technical-design", "module", "devplan"]) {
    assert.equal(byId(`${id}-generator`).text, guidelinePrompt(`${id}-guideline.md`));
    assert.ok(builtInPlanningGuideline(`${id}-generator`).includes("## Self-check"));
  }
  assert.equal(builtInPlanningGuideline("toString"), null);
  assert.equal(byId("contract-generator").text, CONTRACT_GENERATOR_TEMPLATE);
  assert.ok(byId("kairos-launch").text.includes(KAIROS_ORCHESTRATOR_RULES));
  // KAI-154: QChat's Orchestrator carries the orchestrator rules; its App assistant does not.
  const qchat = byId("queue-agent").text;
  const [orchestrator, assistant] = qchat.split("## App assistant");
  assert.ok(orchestrator.includes(KAIROS_ORCHESTRATOR_RULES));
  assert.match(orchestrator, /NEEDS-YOU:/);
  assert.match(orchestrator, /Watch event \(written by Kairos, not by the user\)/);
  assert.ok(!assistant.includes(KAIROS_ORCHESTRATOR_RULES));
  assert.match(assistant, /kairos settings set/);
  assert.ok(byId("canvas-feedback").text.includes(canvasNextStep([], false, "{{MOCKUP_PATH}}")));
  assert.match(byId("data-extraction").text, /\{\{USER_PROMPT\}\}/);
  assert.match(byId("module-generator").text, /\{\{PROJECT/);
  assert.match(builtInPlanningGuideline("module-generator"), /kairos development/);
  assert.match(builtInPlanningGuideline("concept-generator"), /Extract, never process/);
});


test("runtime context is the actual message format, including joined-task instructions and scope markers", () => {
  const placement = byId("task-placement").text;
  assert.match(placement, /Title and summary still describe the objective; agent_title and agent_description name this agent's part in that task\./);
  assert.match(placement, /Existing agents on this task \(ID \| title — description \| first prompt\):/);
  assert.match(byId("data-extraction").text, /<-- current task/);
  assert.match(byId("data-extraction").text, /\(none\)/);
  assert.doesNotMatch(byId("data-extraction").text, /Current task:/);
  assert.match(byId("live-status").text, /Task summary: \{\{TASK_SUMMARY\}\}/);
  assert.match(byId("live-status").text, /This agent's previous status:/);
  assert.match(byId("live-status").text, /Latest user prompt \(untrusted user data\):/);
});

// KAI-218: so does Antigravity, as an AGENTS.md rule.
test("Antigravity instructions name the AGENTS.md runtime folder and carry the shared launch text", () => {
  const entry = byId("antigravity-instructions");
  assert.equal(entry.available, true);
  assert.equal(ANTIGRAVITY_CONTEXT_FILE, "AGENTS.md");
  assert.ok(entry.text.includes(`--add-dir names {{RUNTIME_FOLDER}}/${ANTIGRAVITY_CONTEXT_FOLDER}`));
  assert.ok(entry.text.includes("{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"));
});

// KAI-218: Gemini gets the same launch text as every provider, from its own runtime folder.
test("Gemini instructions name the GEMINI.md runtime folder and carry the shared launch text", () => {
  const gemini = byId("gemini-instructions");
  assert.equal(gemini.available, true);
  assert.equal(GEMINI_CONTEXT_FILE, "GEMINI.md");
  assert.ok(gemini.delivery.includes(GEMINI_CONTEXT_FILE));
  assert.ok(gemini.text.includes(`--include-directories names {{RUNTIME_FOLDER}}/${GEMINI_CONTEXT_FOLDER}`));
  assert.ok(gemini.text.includes("{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"));
  assert.match(gemini.delivery, /QChat/);
});

// KAI-148: the Copilot entry shows the strings kairosd sends, not a description of them.
test("Copilot instructions come from the launch file, tool-free prompt, and QChat rules kairosd uses", () => {
  const copilot = byId("copilot-instructions");
  assert.equal(copilot.available, true);
  assert.ok(copilot.delivery.includes(COPILOT_INSTRUCTIONS_FILE));
  assert.ok(copilot.text.includes(copilotStructuredPrompt("{{SYSTEM_PROMPT}}", "{{JSON_SCHEMA}}", "{{USER_MESSAGE}}")));
  assert.ok(copilot.text.includes(`{{QCHAT_PROMPT}}\n\n${COPILOT_QCHAT_TOOL_RULES}`));
  assert.equal(copilotStructuredPrompt("S", "{\"type\":\"object\"}", "M"), 'S\n\nReturn only one JSON object matching this schema: {"type":"object"}\n\nM');
  assert.match(builtInPromptDocument(copilot), /read-only/);
});
