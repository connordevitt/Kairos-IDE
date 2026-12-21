// KAI-103: the core agents (Focus Queue's task placement and data extraction prompts), their
// settings, the task's prompts.md, the Claude prompt-only hook, and the hook sink's prompt-only
// path for providers without a Kairos-owned status hook. Model calls are faked here; the real CLI
// run is the sanity test in the task's evidence.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { genericAdapter, HOOK_TOKEN_PLACEHOLDER, resolveLaunch, loadManifest, selectEntry } from "@kairos/providers";
import { STORAGE_CODES } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const dist = (path) => import(new URL(`../dist/${path}`, import.meta.url).href);
const { readCoreSettings, updateCoreSettings, placementModel, extractionModel } = await dist("core-agents/settings.js");
const { appendPrompt } = await dist("core-agents/prompt-log.js");
const { validateAtom, validatedPlacement, shortlist, extractionMessage, EXTRACTION_INSTRUCTIONS } = await dist("core-agents/prompts.js");
const { modelCommand, childEnvironment, parseReply, lastJsonObject } = await dist("core-agents/model-call.js");
const { createCoreAgents } = await dist("core-agents/index.js");
const { HookObservationSink } = await dist("ksp/observations.js");

const support = () => mkdtempSync(join(tmpdir(), "kairos-core-agents-"));
const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700001";
const OTHER = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700002";
const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700010";
const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700020";
let next = 0x100;
const newId = () => `0193a6f0-7c1e-7d2a-9b3c-4d5e6f70${(next++).toString(16).padStart(4, "0")}`;

// ------------------------------------------------------------------ settings

test("settings default on, round-trip through settings.json, keep foreign keys, and fail closed when malformed", () => {
  const dir = support();
  const initial = readCoreSettings(dir);
  assert.equal(initial["capture.enabled"], true);
  assert.equal(initial["capture.store_user_prompts"], true);
  assert.equal(initial.malformed, false);
  assert.deepEqual(placementModel(initial), { provider: "claude", model: "haiku", effort: "low" });

  writeFileSync(join(dir, "settings.json"), JSON.stringify({ "other.key": 7 }));
  const updated = updateCoreSettings(dir, { "capture.enabled": false, "extraction.provider": "codex" });
  assert.equal(updated["capture.enabled"], false);
  assert.deepEqual(extractionModel(updated), { provider: "codex", model: "gpt-6-luna", effort: "low" }, "another provider takes its own defaults");
  const raw = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
  assert.equal(raw["other.key"], 7, "keys outside the core set are kept");
  updateCoreSettings(dir, { "extraction.provider": null });
  assert.equal("extraction.provider" in JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), false, "null clears back to the default");

  assert.throws(() => updateCoreSettings(dir, { "capture.enabled": "yes" }), /true or false/);
  assert.throws(() => updateCoreSettings(dir, { "placement.effort": "huge" }), /must be one of/);
  writeFileSync(join(dir, "settings.json"), "{not json");
  const broken = readCoreSettings(dir);
  assert.equal(broken["capture.enabled"], false, "a malformed file turns extraction off (M6 fail closed)");
  assert.equal(broken.malformed, true);
  assert.throws(() => updateCoreSettings(dir, { "capture.enabled": true }), /malformed/, "a malformed file is never overwritten");
});

// ------------------------------------------------------------------ prompts.md

test("prompts.md numbers prompts per agent, keeps multi-line prompts inside their item, and files agentless prompts apart", () => {
  let text = appendPrompt(null, { taskKey: "KAI-1", agentId: "a1", agentLabel: "Claude", text: "First prompt" });
  text = appendPrompt(text, { taskKey: "KAI-1", agentId: "a2", agentLabel: "Codex", text: "Other agent" });
  text = appendPrompt(text, { taskKey: "KAI-1", agentId: "a1", agentLabel: "Claude", text: "Second\n## not a heading\n2. not an item" });
  text = appendPrompt(text, { taskKey: "KAI-1", agentId: null, agentLabel: null, text: "Task only" });
  assert.match(text, /^# User prompts\n/);
  const a1 = text.slice(text.indexOf("(`a1`)"), text.indexOf("(`a2`)"));
  assert.match(a1, /\n1\. First prompt\n\n2\. Second\n   ## not a heading\n   2\. not an item\n/);
  assert.match(text, /## Codex \(`a2`\)\n\n1\. Other agent\n/);
  assert.match(text, /## Task \(no agent\)\n\n1\. Task only\n$/);
  assert.equal(text.match(/^## /gm).length, 3);
});

// ------------------------------------------------------------------ prompts and guards

const catalog = () => shortlist("Fix the login page for KAI-7 and later write docs", [{ id: PROJECT, name: "Kairos" }, { id: OTHER, name: "Recipes" }], [
  { id: "KAI-7", project_id: PROJECT, title: "Login page", summary: "Fix sign in" },
  { id: "REC-2", project_id: OTHER, title: "Menu", summary: "Weekly menu" },
], { projectId: PROJECT, taskId: "KAI-7" });

test("the extraction message is Focus Queue's prompt with the catalog and fenced prompt", () => {
  const message = extractionMessage(catalog(), "KAI-7", "Fix the login page for KAI-7 and later write docs");
  assert.ok(message.startsWith(EXTRACTION_INSTRUCTIONS));
  assert.match(message, /Current project: Kairos \(id 0193a6f0/);
  assert.match(message, /KAI-7 \| 0193a6f0-7c1e-7d2a-9b3c-4d5e6f700001 \| Login page — Fix sign in {2}<-- current task/);
  assert.match(message, /User prompt:\n<<<\nFix the login page/);
});

test("validateAtom keeps Focus Queue's policy guards", () => {
  const prompt = "Always keep replies short. In this project use tabs. I need to decide on pricing, but not now.";
  const c = catalog();
  const base = { kind: "preference", confidence: 0.95, title: "t", rationale: "r" };
  const user = validateAtom({ ...base, quote: "Always keep replies short.", text: "Keep replies short.", destination: "user", target_id: "user" }, c, prompt);
  assert.deepEqual([user.inbox, user.atom.destination, user.atom.target_id], [null, "user", "user"]);
  const narrowed = validateAtom({ ...base, quote: "In this project use tabs.", text: "Use tabs.", destination: "user", target_id: "user" }, c, prompt);
  assert.deepEqual([narrowed.inbox, narrowed.atom.destination, narrowed.atom.target_id], [null, "project", PROJECT], "no cross-project wording: the current project");
  assert.match(validateAtom({ ...base, quote: "never said", text: "x.", destination: "project", target_id: PROJECT }, c, prompt).inbox, /verbatim/);
  assert.match(validateAtom({ ...base, quote: "use tabs", text: "x.", destination: "task", target_id: "KAI-99" }, c, prompt).inbox, /unknown or closed task/);
  assert.match(validateAtom({ ...base, confidence: 0.5, quote: "use tabs", text: "x.", destination: "project", target_id: PROJECT }, c, prompt).inbox, /below threshold/);
  const task = validateAtom({ ...base, kind: "deferred", quote: "use tabs", text: "x.", destination: "task", target_id: "kai-7" }, c, prompt);
  assert.deepEqual([task.inbox, task.atom.target_id, task.atom.project_id], [null, "KAI-7", PROJECT]);
  assert.equal(validateAtom({ ...base, kind: "nonsense", quote: "q", text: "x", destination: "user", target_id: "user" }, c, prompt), null);
});

test("KAI-240: an instruction about one reply, message, or step is never saved, whatever the model proposes", () => {
  const c = catalog();
  const held = (prompt, quote = prompt, extra = {}) => validateAtom({ kind: "preference", confidence: 0.95, title: "t", rationale: "r", quote, text: "Some rule.", destination: "project", target_id: PROJECT, ...extra }, c, prompt).inbox;
  assert.match(held('Reply only "two".', undefined, { applies_to: "now" }), /only to the current request/);
  for (const once of ["Keep this answer under 50 words.", "Reply in French this time.", "For now, skip the linter.", "Start your next message with a verdict.", "Use Bash just this once."]) assert.match(held(once, undefined, { applies_to: "later" }), /one reply or step/, once);
  assert.match(held("Fix the form. Keep this answer under 50 words.", "under 50 words"), /one reply or step/, "a shortened quote does not hide the wording");
  for (const lasting of ["Keep your answers short.", "From now on, end every reply like this answer.", "In this project use tabs.", "House style, for now and later: use tabs.", "For this task, I want a PDF this time too."]) assert.equal(held(lasting, undefined, { applies_to: "later" }), null, lasting);
  assert.equal(held("Keep this answer short.\nUse tabs for indentation", "Use tabs for indentation"), null, "a neighbouring line about one reply does not hold a lasting rule back");
});

test("KAI-240: a rule for all of the user's projects goes to the user, whichever scope the model names", () => {
  const c = catalog();
  const placed = (quote, destination) => { const { atom, inbox } = validateAtom({ applies_to: "later", kind: "preference", confidence: 0.95, title: "t", rationale: "r", quote, text: "Use plain language.", destination, target_id: destination === "user" ? "user" : PROJECT }, c, quote); return [inbox, atom.destination]; };
  for (const quote of ["Across all my projects, explain things in plain language.", "In each of my projects use plain language.", "Use plain language in all my projects."]) for (const said of ["user", "project"]) assert.deepEqual(placed(quote, said), [null, "user"], `${quote} (${said})`);
  for (const quote of ["No matter which project I am in, use plain language.", "In every repo I work in, use plain language.", "On anything of mine, use plain language."]) assert.deepEqual(placed(quote, "user"), [null, "user"], quote);
  assert.deepEqual(placed("Not in all my projects, just here: use plain language.", "project"), [null, "project"]);
  assert.deepEqual(placed("In this project use plain language.", "user"), [null, "project"]);
});

test("validatedPlacement needs a title and treats the rest as suggestions", () => {
  assert.deepEqual(validatedPlacement({ title: " \"Fix login\" ", summary: "Users cannot sign in.", priority: "urgent", agent_title: "Login fixer", agent_description: "" }),
    { title: "Fix login", summary: "Users cannot sign in.", plan: { what: null, why: null, how: null }, priority: null, agentTitle: "Login fixer", agentDescription: null, role: null, agents: [] });
  // KAI-124: the agent's contract role, when the model gives a known one.
  assert.equal(validatedPlacement({ title: "Port tests", agent_role: "orchestrator" }).role, "orchestrator");
  assert.equal(validatedPlacement({ title: "Port tests", agent_role: "boss" }).role, null);
  assert.throws(() => validatedPlacement({ title: "  " }), /no task title/);
});

test("the Claude command is tool-free, settings-free (no hooks), unsaved, and schema-bound; the child loses agent identity", async () => {
  const { argv, stdin } = modelCommand({ provider: "claude", model: "haiku", effort: "low" }, "/bin/claude", "/tmp/w", "MSG", { type: "object" }, "SYS");
  assert.deepEqual(argv.slice(0, 6), ["/bin/claude", "-p", "--model", "haiku", "--effort", "low"]);
  for (const flag of ["--tools", "--strict-mcp-config", "--setting-sources", "--no-session-persistence", "--json-schema", "--system-prompt"]) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "");
  assert.equal(stdin, "MSG");
  const env = childEnvironment({ PATH: "/bin", CLAUDECODE: "1", KAIROS_REPORT_TOKEN: "x", FOCUS_QUEUE_TASK_ID: "KAI-1" });
  assert.deepEqual(env, { PATH: "/bin", KAIROS_CORE_AGENT_CHILD: "1" });
  assert.deepEqual(await parseReply("claude", JSON.stringify({ structured_output: { atoms: [] } }), "/tmp"), { atoms: [] });
  assert.deepEqual(lastJsonObject('noise {"a":1} more {"b":"}"} end'), { b: "}" });
});

// ------------------------------------------------------------------ the service

function fakeWorld(dir, answers) {
  const task = { task_id: TASK, project_id: PROJECT, key: "KAI-7", title: "Fix the login page for KAI-7", status: "in-progress", summary: null, priority: "medium", revision: 1, order_key: TASK, pinned: false, created_at: "", updated_at: "" };
  const agent = { agent_id: AGENT, task_id: TASK, provider: "generic", provider_session_id: null, title: null, description: null, stage: "working", revision: 0, runtime: { session_id: newId(), runtime_epoch: 1, runtime_id: "r" } };
  const calls = { mutate: [], place: [], model: [] };
  const tasks = [task];
  const identity = {
    projectsAfter: async (after) => (after === null ? [{ project_id: PROJECT, name: "Kairos" }, { project_id: OTHER, name: "Recipes" }] : []),
    tasksAfter: async (_p, after) => (after === null ? [...tasks] : []),
    task: async (id) => (id === TASK ? { ...task, agents: [agent] } : null),
    agent: async (id) => (id === AGENT ? agent : null),
  };
  const agents = createCoreAgents({
    support: dir, identity, newId, trace: () => {}, env: {},
    mutate: async (type, body) => {
      calls.mutate.push([type, body]);
      const task_id = newId();
      if (type === "task.create") tasks.push({ ...task, task_id, key: `KAI-${7 + tasks.length}`, title: body.title, summary: body.summary, status: "backlog" });
      return { task_id };
    },
    place: async (body) => { calls.place.push(body); return { placement: { outcome: "placed" } }; },
    call: async (request) => { calls.model.push(request); return answers(request); },
  });
  return { agents, calls, task };
}

const PROMPT = "Fix the login page. For all tasks in this project, keep your answers short.";
// KAI-104: the live status call (schema property `activity`) has its own answer.
const answers = (request) => request.schema.properties.activity ? { activity: "fixing login page…" } : request.schema.properties.atoms
  ? { atoms: [{ quote: "For all tasks in this project, keep your answers short.", text: "Keep agent answers short.", kind: "preference", destination: "project", target_id: PROJECT, confidence: 0.95, title: "Short answers", rationale: "reply style" }] }
  : { title: "Fix the login page", summary: "Users cannot sign in, which blocks QA.", priority: "high", agent_title: "Login fixer", agent_description: "Fixes the sign-in form." };

test("prompt.record names the task and agent, logs the prompt, and places the extracted fact", async () => {
  const dir = support();
  const { agents, calls } = fakeWorld(dir, answers);
  const response = await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: PROMPT, task_created: true, name_task: ["title", "summary", "priority"], name_agent: ["title", "description"] }, "desktop");
  assert.deepEqual([response.proactive_extraction, response.prompt_saved, response.naming, response.replayed], [true, true, true, false]);
  await agents.settled();
  const updates = Object.fromEntries(calls.mutate.map(([type, body]) => [type, body]));
  assert.deepEqual([updates["task.update"].title, updates["task.update"].summary, updates["task.update"].priority, updates["task.update"].expected_revision], ["Fix the login page", "Users cannot sign in, which blocks QA.", "high", 1]);
  assert.deepEqual([updates["agent.update"].title, updates["agent.update"].description], ["Login fixer", "Fixes the sign-in form."]);
  assert.deepEqual(calls.place.map((b) => [b.scope, b.target_id, b.text]), [["project", PROJECT, "Keep agent answers short."]]);
  assert.match(readFileSync(join(dir, "tasks", "KAI-7", "prompts.md"), "utf8"), /## generic \(`0193a6f0-7c1e-7d2a-9b3c-4d5e6f700020`\)\n\n1\. Fix the login page\./);
});

test("only the fields the user left blank are named, and a joined task keeps its own title", async () => {
  const dir = support();
  const { agents, calls } = fakeWorld(dir, answers);
  await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: "Add tests", task_created: false, name_agent: ["title"] }, "desktop");
  await agents.settled();
  // The label writes only; KAI-104's live status line (agent.activity) is not a label.
  assert.deepEqual(calls.mutate.filter(([type]) => type !== "agent.activity").map(([type, body]) => [type, Object.keys(body).filter((k) => !["command_id", "agent_id", "task_id", "expected_revision"].includes(k))]), [["agent.update", ["title"]]]);
  assert.match(calls.model.find((r) => r.schema.properties.title).message, /The agent joins open task KAI-7/);
});

test("KAI-124: the placement model's agent_role is recorded for the agent's next launch and survives a restart", async () => {
  const dir = support();
  const orchestrate = (request) => request.schema.properties.title && !request.schema.properties.atoms ? { ...answers(request), agent_role: "orchestrator" } : answers(request);
  const { agents, calls } = fakeWorld(dir, orchestrate);
  assert.equal(agents.agentRole(AGENT), null);
  await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: "Launch sub agents to port the tests", task_created: false, name_agent: ["title"] }, "desktop");
  await agents.settled();
  const naming = calls.model.find((r) => r.schema.properties.agent_role);
  assert.ok(naming.schema.required.includes("agent_role"));
  assert.match(naming.message, /agent_role: orchestrator when the objective asks this agent to start, spawn, or coordinate other agents/);
  assert.equal(agents.agentRole(AGENT), "orchestrator");
  assert.equal(JSON.parse(readFileSync(join(dir, "agent-labels.json"), "utf8"))[AGENT].role, "orchestrator");
  assert.equal(fakeWorld(dir, answers).agents.agentRole(AGENT), "orchestrator", "a restarted kairosd reads it back");
});

test("Advanced features off skips extraction for that agent only; the prompt is still logged; the hook's copy is not handled twice", async () => {
  const dir = support();
  const { agents, calls } = fakeWorld(dir, answers);
  await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: PROMPT, proactive_extraction: false }, "desktop");
  agents.userPrompt({ session_id: newId(), runtime_epoch: 1, agent_id: AGENT, task_id: TASK, provider: "generic", text: PROMPT, truncated: false });
  await agents.settled();
  assert.equal(calls.place.length, 0);
  // KAI-104: live agent status is its own switch (default on), so only its call runs.
  const notStatus = () => calls.model.filter((r) => !r.schema.properties.activity);
  assert.equal(notStatus().length, 0, "no naming fields and extraction off: no naming or extraction call");
  assert.equal(calls.model.length, 1, "one live status call for the one prompt");
  assert.equal(agents.extractionEnabled(AGENT, "KAI-7"), false);
  assert.equal(agents.extractionEnabled(null, "KAI-7"), true, "the global setting still holds elsewhere");
  assert.equal((readFileSync(join(dir, "tasks", "KAI-7", "prompts.md"), "utf8").match(/^\d+\. /gm) ?? []).length, 1, "one prompt, logged once");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "capture-overrides.json"), "utf8")).agents, { [AGENT]: false });
  // A later typed prompt through the hook is extracted only when the override allows it.
  agents.userPrompt({ session_id: newId(), runtime_epoch: 1, agent_id: AGENT, task_id: TASK, provider: "generic", text: "Another prompt", truncated: false });
  await agents.settled();
  assert.equal(notStatus().length, 0);
});

test("the global switch turns extraction off and the prompt-saving switch stops prompts.md", async () => {
  const dir = support();
  updateCoreSettings(dir, { "capture.enabled": false, "capture.store_user_prompts": false, "placement.enabled": false });
  const { agents, calls } = fakeWorld(dir, answers);
  const response = await agents.record({ command_id: newId(), task_id: TASK, agent_id: null, prompt: PROMPT, task_created: true, name_task: ["title"] }, "desktop");
  await agents.settled();
  assert.deepEqual([response.proactive_extraction, response.prompt_saved, response.naming], [false, false, false]);
  assert.equal(calls.model.length, 0);
  assert.equal(existsSync(join(dir, "tasks", "KAI-7", "prompts.md")), false);
});

test("prompt.record refuses bad bodies and replays a command_id without new work", async () => {
  const dir = support();
  const { agents, calls } = fakeWorld(dir, answers);
  await assert.rejects(agents.record({ command_id: "x", task_id: TASK, agent_id: null, prompt: "p" }), /command_id/);
  await assert.rejects(agents.record({ command_id: newId(), task_id: TASK, agent_id: null, prompt: "p", name_agent: ["title"] }), /needs an agent_id/);
  await assert.rejects(agents.record({ command_id: newId(), task_id: TASK, agent_id: null, prompt: "p", name_task: ["status"] }), /name_task/);
  const id = newId();
  await agents.record({ command_id: id, task_id: TASK, agent_id: null, prompt: "Plan the launch" }, "desktop");
  const again = await agents.record({ command_id: id, task_id: TASK, agent_id: null, prompt: "Plan the launch" }, "desktop");
  await agents.settled();
  assert.equal(again.replayed, true);
  assert.equal(calls.model.filter((r) => r.schema.properties.atoms).length, 1);
});

test("KAI-152: two agents deferring the same work at once make one task; other work still gets its own", async () => {
  const dir = support();
  const deferred = (text) => ({ atoms: [{ quote: "Push it after the freeze.", text, kind: "deferred", destination: "new_task", target_id: PROJECT, confidence: 0.95, title: text.slice(0, 40), rationale: "later" }] });
  const texts = ["Push the L2 peer-gateway flake fix after the freeze is lifted.", "Push L2's peer-gateway flake fix after the freeze is lifted.", "Push L1 B2 after the freeze is lifted."];
  let n = 0;
  const { agents, calls } = fakeWorld(dir, (request) => request.schema.properties.atoms ? deferred(texts[n++]) : answers(request));
  await Promise.all(texts.map((_, i) => agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: `Push it after the freeze. Note ${i}`, task_created: false }, "desktop")));
  await agents.settled();
  assert.equal(n, 3);
  const made = calls.mutate.filter(([type]) => type === "task.create").map(([, body]) => body.summary);
  assert.deepEqual([made.filter((t) => /peer-gateway/.test(t)).length, made.filter((t) => /L1 B2/.test(t)).length], [1, 1]);
});

test("KAI-152: when Claude cannot answer, Codex names the task", async () => {
  const dir = support();
  const asked = [];
  const { agents, calls } = fakeWorld(dir, (request) => {
    asked.push(request.settings.provider);
    if (request.settings.provider === "claude") throw new Error("claude exited 1: usage limit");
    return answers(request);
  });
  await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: PROMPT, task_created: true, name_task: ["title"] }, "desktop");
  await agents.settled();
  assert.ok(asked.includes("claude") && asked.includes("codex") && !asked.includes("copilot"));
  assert.equal(calls.mutate.find(([type]) => type === "task.update")[1].title, "Fix the login page");
});

test("a failed model call is traced and changes nothing", async () => {
  const dir = support();
  const { agents, calls } = fakeWorld(dir, () => { throw new Error("claude exited 1"); });
  await agents.record({ command_id: newId(), task_id: TASK, agent_id: AGENT, prompt: PROMPT, task_created: true, name_task: ["title"] }, "desktop");
  await agents.settled();
  assert.equal(calls.mutate.length + calls.place.length, 0);
});

// ------------------------------------------------------------------ Claude hook

test("a generic launch with prompt_hook gains --settings with a token-templated UserPromptSubmit hook before the prompt", () => {
  const entry = selectEntry(loadManifest(), "generic", null, "macos");
  const spec = genericAdapter.launchSpec({ session_id: "s1", runtime_epoch: 2, cwd: "/w", argv: ["/usr/local/bin/claude", "--model", "haiku"], start_args: ["hello"], prompt_hook: { node: "/usr/bin/node", script: "/S/client.mjs", socket: "/S/ksp.sock" } }, entry);
  assert.deepEqual(spec.argv.slice(0, 4), [{ literal: "/usr/local/bin/claude" }, { literal: "--model" }, { literal: "haiku" }, { literal: "--settings" }]);
  assert.deepEqual(spec.argv.at(-1), { literal: "hello" }, "the launch prompt stays last");
  const template = spec.argv[4].with_hook_token;
  const settings = JSON.parse(template);
  const command = settings.hooks.UserPromptSubmit[0].hooks[0].command;
  assert.ok(command.includes(HOOK_TOKEN_PLACEHOLDER) && command.includes("'/S/client.mjs'") && command.includes("--session 's1' --epoch 2"));
  const resolved = resolveLaunch(spec, entry, { PATH: "/bin" }, { reportToken: "r".repeat(64), hookToken: "a".repeat(64), secret: () => "" });
  assert.ok(resolved.argv[4].includes("a".repeat(64)) && !resolved.argv[4].includes(HOOK_TOKEN_PLACEHOLDER));
  const plain = genericAdapter.launchSpec({ session_id: "s1", runtime_epoch: 2, cwd: "/w", argv: ["/bin/zsh"] }, entry);
  assert.deepEqual(plain.argv, [{ literal: "/bin/zsh" }], "no hook without prompt_hook");
});

let store;
let seeded;
before(async () => {
  store = await openIdentityStore();
  seeded = await seed(store);
});
after(async () => store?.close());

test("the hook sink hands a generic agent's UserPromptSubmit to the prompt port and records nothing", async () => {
  const prompts = [];
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: (p) => prompts.push(p) });
  const s = await store.run("session.create", { task_id: seeded.task.task_id, agent_id: null, provider: "generic" });
  await toRunning(store, s);
  const binding = { kind: "hook", task_id: s.task_id, agent_id: s.agent_id, session_id: s.session_id, runtime_epoch: s.runtime_epoch };
  const body = (observation) => ({ kind: "observation", session_id: s.session_id, runtime_epoch: s.runtime_epoch, observation: { session_id: "claude-session", kairos_observed_at: Date.now(), ...observation } });
  const response = await sink.report(binding, body({ hook_event_name: "UserPromptSubmit", user_prompt: "Always use tabs in this repo." }));
  assert.equal(response.effect, "ignored");
  assert.deepEqual(prompts.map((p) => [p.agent_id, p.provider, p.text]), [[s.agent_id, "generic", "Always use tabs in this repo."]]);
  assert.equal((await store.all("SELECT * FROM observations WHERE agent_id = ?", s.agent_id)).length, 0, "no status observation is recorded");
  await assert.rejects(sink.report(binding, body({ hook_event_name: "Stop" })), /no Kairos-owned hook source/, "anything but a prompt is still refused");
  rmSync(support(), { recursive: true, force: true });
});

// ------------------------------------------------------------------ KAI-104: per-agent scopes

test("a second agent's launch gives both agents distinct model-written scopes and never touches a typed label", async () => {
  const dir = support();
  const FIRST = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700031";
  const SECOND = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700032";
  const TYPED = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700033";
  const task = { task_id: TASK, project_id: PROJECT, key: "KAI-7", title: "Fix login", status: "in-progress", summary: "Users cannot sign in.", priority: "medium", revision: 1, order_key: TASK, pinned: false, created_at: "", updated_at: "" };
  const agent = (id) => ({ agent_id: id, task_id: TASK, provider: "generic", provider_session_id: null, title: null, description: null, stage: "working", revision: 0, runtime: null });
  const agents = new Map([[FIRST, agent(FIRST)]]);
  const messages = [];
  const core = createCoreAgents({
    support: dir, newId, trace: () => {}, env: {},
    identity: {
      projectsAfter: async (after) => (after === null ? [{ project_id: PROJECT, name: "Kairos" }] : []),
      tasksAfter: async (_p, after) => (after === null ? [task] : []),
      task: async (id) => (id === TASK ? { ...task, agents: [...agents.values()].map((a) => ({ ...a })) } : null),
      agent: async (id) => (agents.has(id) ? { ...agents.get(id) } : null),
    },
    mutate: async (type, body) => {
      if (type !== "agent.update") return {};
      const a = agents.get(body.agent_id);
      if (body.expected_revision !== a.revision) throw Object.assign(new Error("stale"), { code: "E_REVISION_CONFLICT" });
      Object.assign(a, "title" in body ? { title: body.title } : {}, "description" in body ? { description: body.description } : {}, { revision: a.revision + 1 });
      return {};
    },
    place: async () => ({}),
    call: async (request) => {
      if (request.schema.properties.atoms) return { atoms: [] };
      if (request.schema.properties.activity) return { activity: "fixing login form…" }; // KAI-104 live status
      messages.push(request.message);
      if (messages.length === 1) return { title: "Fix login", summary: "Users cannot sign in.", priority: "high", agent_title: "", agent_description: "", agents: [] };
      return { title: "Fix login", summary: "Users cannot sign in.", priority: "high", agent_title: "Login tests", agent_description: "Writes regression tests for sign-in.",
        agents: [{ agent_id: FIRST, agent_title: "Login form fix", agent_description: "Fixes the sign-in form itself." }, { agent_id: TYPED, agent_title: "Hijack", agent_description: "Should never land." }] };
    },
  });
  // First agent: empty agent fields from the model, so the title falls back to the task title and the description to the summary.
  await core.record({ command_id: newId(), task_id: TASK, agent_id: FIRST, prompt: "Fix the login form", task_created: true, name_task: ["title"], name_agent: ["title", "description"] }, "desktop");
  await core.settled();
  assert.deepEqual([agents.get(FIRST).title, agents.get(FIRST).description], ["Fix login", "Users cannot sign in."]);
  // A user-named agent joins too; its typed label is not model-written.
  agents.set(TYPED, { ...agent(TYPED), title: "My own name", description: "Typed by me." });
  agents.set(SECOND, agent(SECOND));
  await core.record({ command_id: newId(), task_id: TASK, agent_id: SECOND, prompt: "Add regression tests for login", task_created: false, name_agent: ["title", "description"] }, "desktop");
  await core.settled();
  assert.match(messages[1], /Existing agents on this task \(ID \| title — description \| first prompt\):\n0193a6f0-7c1e-7d2a-9b3c-4d5e6f700031 \| Fix login — Users cannot sign in\. \| Fix the login form/);
  assert.ok(!messages[1].includes(TYPED), "a typed label is not offered for narrowing");
  assert.deepEqual([agents.get(SECOND).title, agents.get(SECOND).description], ["Login tests", "Writes regression tests for sign-in."]);
  assert.deepEqual([agents.get(FIRST).title, agents.get(FIRST).description], ["Login form fix", "Fixes the sign-in form itself."]);
  assert.deepEqual([agents.get(TYPED).title, agents.get(TYPED).description], ["My own name", "Typed by me."]);
  // A user edit after the model's label makes it the user's: the next launch leaves it alone.
  agents.get(FIRST).title = "User renamed";
  const THIRD = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f700034";
  agents.set(THIRD, agent(THIRD));
  await core.record({ command_id: newId(), task_id: TASK, agent_id: THIRD, prompt: "Update the login docs", task_created: false, name_agent: ["title"] }, "desktop");
  await core.settled();
  assert.equal(agents.get(FIRST).title, "User renamed", "the user's edit stays");
  assert.equal(agents.get(FIRST).description, "Fixes the sign-in form itself.", "the model's description is still the model's and is offered again");
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "agent-labels.json"), "utf8"))).sort(), [FIRST, SECOND, THIRD].sort());
});

test("KAI-159: a valid notification setting saves; an invalid one names its problem", async () => {
  const { settingProblem, updateCoreSettings, readCoreSettings } = await dist("core-agents/settings.js");
  // From KAI-118 to KAI-159 `notifySettingProblem(...) ?? "unknown setting"` refused every valid notify.* value.
  assert.equal(settingProblem("notify.enabled", false), null);
  assert.equal(settingProblem("notify.completed.os", true), null);
  assert.equal(settingProblem("notify.imessage.to", "+15550100"), null);
  assert.match(settingProblem("notify.imessage.to", "not a handle"), /phone number/);
  assert.match(settingProblem("notify.made_up", true), /unknown setting/);
  const support = mkdtempSync(join(tmpdir(), "kai159-notify-"));
  try {
    updateCoreSettings(support, { "notify.enabled": false, "notify.imessage.to": "+15550100" });
    const settings = readCoreSettings(support);
    assert.equal(settings["notify.enabled"], false);
    assert.equal(settings["notify.imessage.to"], "+15550100");
  } finally {
    rmSync(support, { recursive: true, force: true });
  }
});

test("KAI-166: sessions.idle_suspend_minutes is off by default, takes whole minutes from 1 to 1440, and null turns it off", async () => {
  const { settingProblem, updateCoreSettings, readCoreSettings, SETTING_DEFAULTS } = await dist("core-agents/settings.js");
  assert.equal(SETTING_DEFAULTS["sessions.idle_suspend_minutes"], null, "off unless the user turns it on");
  for (const ok of [1, 60, 1440, null]) assert.equal(settingProblem("sessions.idle_suspend_minutes", ok), null, JSON.stringify(ok));
  for (const bad of [0, -5, 1441, 1.5, "60", true]) assert.match(settingProblem("sessions.idle_suspend_minutes", bad), /whole minutes from 1 to 1440, or null/, JSON.stringify(bad));
  const dir = mkdtempSync(join(tmpdir(), "kai166-idle-"));
  try {
    assert.equal(updateCoreSettings(dir, { "sessions.idle_suspend_minutes": 120 })["sessions.idle_suspend_minutes"], 120);
    assert.equal(readCoreSettings(dir)["sessions.idle_suspend_minutes"], 120);
    assert.equal(updateCoreSettings(dir, { "sessions.idle_suspend_minutes": null })["sessions.idle_suspend_minutes"], null, "null clears it back to off");
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")), "sessions.idle_suspend_minutes"), false);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ "sessions.idle_suspend_minutes": 0 }));
    assert.equal(readCoreSettings(dir)["sessions.idle_suspend_minutes"], null, "a bad stored value reads as off");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KAI-178: sessions.max_agents is Auto by default, takes whole numbers from 1 to 400, and null goes back to Auto", async () => {
  const { settingProblem, updateCoreSettings, readCoreSettings, SETTING_DEFAULTS } = await dist("core-agents/settings.js");
  assert.equal(SETTING_DEFAULTS["sessions.max_agents"], null);
  for (const ok of [1, 96, 400, null]) assert.equal(settingProblem("sessions.max_agents", ok), null, JSON.stringify(ok));
  for (const bad of [0, -5, 401, 1.5, "96", true]) assert.match(settingProblem("sessions.max_agents", bad), /whole number from 1 to 400, or null/, JSON.stringify(bad));
  const dir = mkdtempSync(join(tmpdir(), "kai178-max-"));
  try {
    assert.equal(updateCoreSettings(dir, { "sessions.max_agents": 120 })["sessions.max_agents"], 120);
    assert.equal(updateCoreSettings(dir, { "sessions.max_agents": null })["sessions.max_agents"], null);
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ "sessions.max_agents": 4000 }));
    assert.equal(readCoreSettings(dir)["sessions.max_agents"], null, "a bad stored value reads as Auto");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multibyte launch and capped native copies produce one capture in either arrival order",async t=>{
 const {StringDecoder}=await import('node:string_decoder');
 for(const nativeFirst of [false,true]){
  const dir=support();t.after(()=>rmSync(dir,{recursive:true,force:true}));
  updateCoreSettings(dir,{"capture.enabled":false,"placement.enabled":false,"activity.enabled":false});
  const {agents}=fakeWorld(dir,answers);
  const full='  '+ '界🙂'.repeat(9000);const capped=new StringDecoder('utf8').write(Buffer.from(full).subarray(0,61440));
  const native=()=>agents.userPrompt({session_id:newId(),runtime_epoch:1,agent_id:AGENT,task_id:TASK,provider:'copilot',text:capped,truncated:true});
  if(nativeFirst)native();
  await agents.record({command_id:newId(),task_id:TASK,agent_id:AGENT,prompt:full,task_created:false},'desktop');
  if(!nativeFirst)native();
  await agents.settled();
  const text=readFileSync(join(dir,'tasks','KAI-7','prompts.md'),'utf8');
  assert.equal((text.match(/^\d+\. /gm)??[]).length,1);
  assert.ok(text.includes(capped.trim()));assert.ok(!text.includes('�'));
 }
});
