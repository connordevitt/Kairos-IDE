// Build-owned Kairos prompt catalog. Runtime instructions are imported, never copied from
// Focus Queue or a user's project. Missing workflows have an explanation, not a pretend prompt.
import {
  ACTIVITY_SYSTEM_PROMPT, COPILOT_INSTRUCTIONS_FILE, COPILOT_QCHAT_TOOL_RULES, copilotStructuredPrompt, GEMINI_CONTEXT_FILE, GEMINI_CONTEXT_FOLDER, ANTIGRAVITY_CONTEXT_FILE, ANTIGRAVITY_CONTEXT_FOLDER,
  EXTRACTION_SYSTEM_PROMPT, PLACEMENT_SYSTEM_PROMPT, placementMessage, extractionMessage, activityMessage,
} from "./builtin-agent-instructions.js";
import { canvasNextStep } from "./canvas-feedback.js";
import { CONTRACT_GENERATOR_TEMPLATE } from "./development/guideline-files.js";
import { guidelinePrompt, guidelineText } from "./development/guidelines.js";
import { DEVELOPMENT_SYSTEM_PROMPT, stewardMessage } from "./development/steward.js";
import { defaultDevelopmentProcess } from "./development/process.js";
import { kairosBriefLines, kairosCliLines, KAIROS_ORCHESTRATOR_RULES_LINES, orchestratorBriefLine, roleMessage, STRUCTURED_OUTPUT_LINES, type RoleMessageAgent } from "./development/agent-rules.js";
import { CLEANER_SYSTEM_PROMPT, cleanerMessage } from "./task-cleaner.js";
import { qchatTurnPrompt, qchatWatchEvent, type QChatTurnScope } from "./qchat.js";

export * from "./builtin-agent-instructions.js";

export type BuiltInPrompt = {
  id: string;
  title: string;
  delivery: string;
  available: boolean;
  /** A readable Markdown file name, independent of any project or user data. */
  fileName: string;
  /** Complete static instructions with explicit placeholders for runtime fields. */
  text: string;
};

const active = (id: string, title: string, delivery: string, text: string): BuiltInPrompt =>
  ({ id, title, delivery, text, available: true, fileName: `${id}-prompt.md` });
const absent = (id: string, title: string, delivery: string): BuiltInPrompt =>
  ({ id, title, delivery, text: "Kairos does not run a built-in model prompt for this workflow.", available: false, fileName: `${id}-prompt.md` });

const planning = (id: string, title: string, name: string): BuiltInPrompt => {
  const prompt = guidelinePrompt(name);
  if (prompt === null) throw new Error(`Missing built-in Kairos guideline: ${name}`);
  return active(id, title,
  id === "concept-generator"
    ? "Kairos records the owner's prompts verbatim in concept.md. These are the bundled recorder instructions; no concept-generation model call runs. The full guideline opens from the Process view."
    : "The generator instructions in Kairos's bundled planning guideline (experimental). Agents receive the guideline when linked to its planning step. The full format, self-check, and review checklist open from the Process view.",
    prompt);
};

/** KAI-236: the placeholders of the orchestrator messages. */
const exampleOrchestrator: RoleMessageAgent = { agent_id: "{{ORCHESTRATOR_ID}}", title: "{{ORCHESTRATOR_TITLE}}", provider: "claude" };
const exampleRole = { taskKey: "{{TASK_KEY}}", taskTitle: "{{TASK_TITLE}}", orchestrators: [exampleOrchestrator], others: [{ agent_id: "{{AGENT_ID}}", title: "{{AGENT_TITLE}}", provider: "codex" }], contract: "{{SIGNED_ORCHESTRATOR_CONTRACT}}" };
const exampleAgent = { agent_id: "{{AGENT_ID}}", title: "{{AGENT_TITLE}}", description: "{{AGENT_DESCRIPTION}}", firstPrompt: "{{FIRST_PROMPT}}" };
const extractionCatalog = { id: "{{PROJECT_ID}}", name: "{{PROJECT_NAME}}", projects: [{ id: "{{PROJECT_ID}}", name: "{{PROJECT_NAME}}" }],
  tasks: [{ id: "{{CURRENT_TASK_KEY}}", project_id: "{{PROJECT_ID}}", title: "{{TASK_TITLE}}", summary: "{{TASK_SUMMARY}}" }] };

/** KAI-154: QChat's two modes as the turns send them, with placeholders for runtime blocks. */
function qchatPromptCatalog(): string {
  const projects = [{ project_id: "{{PROJECT_ID}}", name: "{{PROJECT}}", workspace: "{{REPOSITORY}}" }];
  const scope = (contract: string | null): QChatTurnScope => ({ kind: "tab", selected: { project_id: "{{PROJECT_ID}}", name: "{{PROJECT}}", task_keys: ["{{TASK_KEY}}"] }, projects, contract });
  const common = { provider: "claude" as const, supportDir: "{{KAIROS_SUPPORT}}", snapshot: "{{TASK_SNAPSHOT}}", recap: "{{RECAP}}" };
  // KAI-227: one project's Orchestrator, and the All Orchestrator over them.
  const project = (contract: string): QChatTurnScope => ({ kind: "project", project_id: "{{PROJECT_ID}}", name: "{{PROJECT}}", workspace: "{{REPOSITORY}}", task_keys: ["{{TASK_KEY}}"], contract });
  const watch = qchatWatchEvent([{
    attention_id: "{{ATTENTION_ID}}", reason: "question", kind: "waiting_input", summary: "{{RECORD_SUMMARY}}", raised_at: "{{RAISED_AT}}",
    agent_id: "{{AGENT_ID}}", agent_title: "{{AGENT_TITLE}}", provider: "claude", model: null, stage: "waiting_input", activity: null, session_id: "{{SESSION_ID}}",
    task_key: "{{TASK_KEY}}", task_id: "{{TASK_ID}}", task_title: "{{TASK_TITLE}}", task_status: "in-progress", project_id: "{{PROJECT_ID}}", project_name: "{{PROJECT}}",
    interventions: 0, screen: "{{LAST_TERMINAL_ROWS}}", task_dir: "{{KAIROS_SUPPORT}}/tasks/{{TASK_KEY}}", others: [],
  }]);
  return [
    "## A project's Orchestrator: a user message",
    qchatTurnPrompt({ ...common, mode: "orchestrator", scope: project("{{ORCHESTRATOR_CONTRACT}}"), blocks: ["{{SUPERVISED_AGENTS}}", "{{DOCUMENT_LINKS}}"], message: "{{USER_MESSAGE}}" }),
    "## The All Orchestrator: a user message",
    qchatTurnPrompt({ ...common, mode: "orchestrator", scope: { kind: "tab", selected: null, projects, contract: null }, blocks: ["{{PROJECT_ORCHESTRATORS}}", "{{SUPERVISED_AGENTS}}", "{{DOCUMENT_LINKS}}"], message: "{{USER_MESSAGE}}" }),
    "## A project's Orchestrator: a watch turn (Watch agents on)",
    qchatTurnPrompt({ ...common, mode: "orchestrator", scope: project("{{ORCHESTRATOR_CONTRACT}}"), blocks: ["{{DOCUMENT_LINKS}}"], recap: "{{RECAP}}", message: watch, watch: true }),
    "## App assistant",
    qchatTurnPrompt({ ...common, mode: "assistant", scope: scope(null), blocks: ["{{OPEN_TASKS}}", "{{SETTINGS_WITH_VALUES}}", "{{DOCUMENT_LINKS}}"], message: "{{USER_MESSAGE}}" }),
  ].join("\n\n");
}

/** KAI-148: what Copilot receives, from the strings kairosd sends. */
function copilotInstructionsCatalog(): string {
  return [
    "## Agent launches",
    `COPILOT_CUSTOM_INSTRUCTIONS_DIRS names {{RUNTIME_FOLDER}}, outside the worktree. Its ${COPILOT_INSTRUCTIONS_FILE} holds the Kairos launch instructions entry, the selected scoped facts, and the role's signed contract.`,
    "## Tool-free model calls (task placement, data extraction, live status, development steward)",
    "`copilot -p` with built-in, MCP, and custom tools excluded, and custom instructions and hooks off. The one prompt:",
    copilotStructuredPrompt("{{SYSTEM_PROMPT}}", "{{JSON_SCHEMA}}", "{{USER_MESSAGE}}"),
    "## QChat turns",
    "The mode's QChat prompt (the QChat prompts entry), then these tool rules. Only the kairos_qchat MCP tools are available:",
    `{{QCHAT_PROMPT}}\n\n${COPILOT_QCHAT_TOOL_RULES}`,
  ].join("\n\n");
}

/** KAI-218: what Gemini CLI receives, from the strings kairosd sends. */
function geminiInstructionsCatalog(): string {
  return [
    "## Agent launches",
    `--include-directories names {{RUNTIME_FOLDER}}/${GEMINI_CONTEXT_FOLDER}, outside the worktree. Its ${GEMINI_CONTEXT_FILE} holds the Kairos launch instructions entry, the selected scoped facts, and the role's signed contract. Gemini CLI loads it beside the repository's own ${GEMINI_CONTEXT_FILE} files into the session context of the first turn, and reloads it on resume and after compression.`,
    "## Contents",
    "{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}",
  ].join("\n\n");
}

/** KAI-218: what Antigravity CLI receives, from the strings kairosd sends. */
function antigravityInstructionsCatalog(): string {
  return [
    "## Agent launches",
    `--add-dir names {{RUNTIME_FOLDER}}/${ANTIGRAVITY_CONTEXT_FOLDER}, outside the worktree. Its ${ANTIGRAVITY_CONTEXT_FILE} holds the Kairos launch instructions entry, the selected scoped facts, and the role's signed contract. Antigravity CLI loads it as an always-on rule beside the repository's own ${ANTIGRAVITY_CONTEXT_FILE} and rereads it before each turn. It cuts a rule file at 24,000 bytes, so Kairos splits longer context into ${ANTIGRAVITY_CONTEXT_FOLDER}-2 and so on.`,
    "## Contents",
    "{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}",
  ].join("\n\n");
}

/** All Focus Queue categories, plus the Kairos-specific activity and launch prompts. */
export const BUILT_IN_PROMPTS: readonly BuiltInPrompt[] = [
  active("queue-agent", "QChat prompts: Orchestrator and App assistant", "QChat runs one headless turn of its mode's provider per message. Each project has its own Orchestrator, All's covers them, and each task chat is one too; they supervise the agents in open tasks; with Watch agents on, Kairos also starts its turns when agents stop, and its NEEDS-YOU lines notify you. The App assistant (every other tab) answers about Kairos, settings, tasks, and documents, without orchestrator rules. Settings › Harness › QChat sets each mode's model.",
    qchatPromptCatalog()),
  active("task-placement", "Task placement prompt", "One small model call names new tasks and agents and infers the agent's contract role. A task key routes a launch to an open task deterministically; the model does not select a matching task. Fields you type are kept.",
    `## System prompt\n\n${PLACEMENT_SYSTEM_PROMPT}\n\n## User message: new task\n\n${placementMessage("{{USER_PROMPT}}", { projectName: "{{PROJECT}}", joining: null })}\n\n## User message: joined task\n\n${placementMessage("{{USER_PROMPT}}", { projectName: "{{PROJECT}}", joining: { key: "{{TASK_KEY}}", title: "{{TASK_TITLE}}", summary: "{{TASK_SUMMARY}}" }, agents: [exampleAgent] })}`),
  active("data-extraction", "Data extraction prompt", "After each agent prompt, a background model call saves lasting preferences and deferred requirements to user, project, or task data. Settings › Harness Configs › Data placement agent › Save durable facts from prompts turns it on.",
    `## System prompt\n\n${EXTRACTION_SYSTEM_PROMPT}\n\n## User message: relevant tasks\n\n${extractionMessage(extractionCatalog, "{{CURRENT_TASK_KEY}}", "{{USER_PROMPT}}")}\n\n## User message: no relevant tasks\n\n${extractionMessage({ ...extractionCatalog, tasks: [] }, null, "{{USER_PROMPT}}")}`),
  active("development-steward", "Development steward prompt", "A background model pass keeps a project's Process view current by linking tasks and files to steps. Sync in the Process view runs it on demand.",
    `${DEVELOPMENT_SYSTEM_PROMPT}\n\n${stewardMessage("{{PROJECT}}", defaultDevelopmentProcess("2000-01-01T00:00:00.000Z"), [], [])}\n\nRuntime task and file catalogs replace the empty example lists above; the project's current process replaces the example process.`),
  active("contract-generator", "Contract generator prompt", "Generate in the Process view drafts the selected project's engineering and orchestrator contracts. Drafts reach agents only after sign-off. Contract updates belong to that Kairos project's files.", CONTRACT_GENERATOR_TEMPLATE),
  absent("document-editor", "Document editor prompt", "Kairos edits documents through its file editor and revision-checked saves. It has no tool-free document-editing model turn."),
  absent("document-reader", "Document reader prompt", "Kairos displays documents in its Markdown viewer. A launched agent can read documents; there is no dedicated document-reader model wrapper."),
  absent("document-fork", "Document creator fork prompt", "Kairos resumes provider sessions through its managed session workflow. Document chat does not fork a creator's saved conversation."),
  absent("push-review", "Push review prompt", "Kairos has changes and diff views and managed Git delivery. It does not run Focus Queue's review-push model prompt."),
  absent("daily-classification", "Daily report classification prompt", "Kairos's scheduled reports summarize usage and performance. They do not classify collected customer sources into task proposals."),
  absent("daily-analysis", "Customer concern analysis prompt", "Kairos has no daily-report model pass for customer concern analysis."),
  absent("claude-editor", "Claude document editor system prompt", "Kairos runs Claude through its provider CLI. There is no separate tool-free document editor system prompt."),
  absent("kimi-profiles", "Kimi chat and document profiles", "Kairos launches Kimi's CLI with provider settings and the session's Kairos context. It does not select Focus Queue's chat, reader, editor, or tool-free profiles."),
  active("copilot-instructions", "Copilot instructions", `Copilot agents get the Kairos launch instructions, the scoped facts, and their role's signed contract in ${COPILOT_INSTRUCTIONS_FILE}, which Kairos writes to the runtime folder and adds with COPILOT_CUSTOM_INSTRUCTIONS_DIRS beside the repository's own instruction files. Copilot's prompt mode has no system-prompt flag, so each tool-free model call and QChat turn sends one prompt, shown below. Kairos has no Copilot document-editing workflow.`,
    copilotInstructionsCatalog()),
  active("gemini-instructions", "Gemini instructions", `Gemini CLI agents get the Kairos launch instructions, the scoped facts, and their role's signed contract in ${GEMINI_CONTEXT_FILE}, which Kairos writes to its own runtime folder and adds with --include-directories. Gemini's built-in system prompt stays in place. Kairos does not yet run Gemini for QChat or tool-free model calls.`,
    geminiInstructionsCatalog()),
  active("antigravity-instructions", "Antigravity instructions", `Antigravity CLI (agy) agents get the Kairos launch instructions, the scoped facts, and their role's signed contract in ${ANTIGRAVITY_CONTEXT_FILE}, which Kairos writes to its own runtime folder and adds with --add-dir. Antigravity's built-in system prompt stays in place. Kairos does not yet run Antigravity for QChat or tool-free model calls.`,
    antigravityInstructionsCatalog()),
  active("openrouter-instructions", "OpenRouter (Ori) instructions", "Ori Code agents get the Kairos launch instructions, scoped facts, and their role's signed contract as createSession.instructions when starting a new conversation. Ori cannot replace those instructions on resume, has no approval prompts, and does not run for QChat or tool-free model calls.",
    "## Agent launches\n\n{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"),
  active("grok-instructions", "Grok instructions", "Grok Build agents get the Kairos launch instructions, the scoped facts, and their role's signed contract in --rules, which Grok adds to the end of its own system prompt. On a resume Kairos hands Grok its saved system prompt back without the earlier rules, so only the current ones apply. Kairos does not yet run Grok for QChat or tool-free model calls.",
    "## Agent launches\n\n{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"),
  active("opencode-instructions", "OpenCode instructions", "OpenCode agents get the Kairos launch instructions, scoped facts, and their role's signed contract in opencode-context.md referenced by per-run OPENCODE_CONFIG_CONTENT instructions, refreshed on resume via <system-update>. Global instructions load from $XDG_CONFIG_HOME/opencode/AGENTS.md (default ~/.config/opencode/AGENTS.md). Kairos does not yet run OpenCode for QChat or tool-free model calls.",
    "## Agent launches\n\n{{KAIROS_LAUNCH_INSTRUCTIONS}}\n\n{{SCOPED_FACTS}}\n\n{{SIGNED_CONTRACT}}"),
  absent("cursor-instructions", "Cursor instructions", "Cursor CLI native launches are gated pending coordinator-owned reserved .cursor/rules/kairos-runtime.mdc symlink lifecycle, permission reset verification, and native identity/status. --add-dir does not load external AGENTS.md, and no tested global home instruction file path loaded in request-context capture."),
  active("canvas-feedback", "Canvas feedback prompt", "The kairos canvas await command returns feedback and the next instruction to the waiting agent. Paths and edit counts below are placeholders; Kairos does not make a separate feedback model call.",
    [
      "## Feedback while the canvas is open", canvasNextStep([], false, "{{MOCKUP_PATH}}"),
      "## Applied edits", canvasNextStep([{ kind: "edits", editCount: 7, exportPath: "{{EDITED_HTML_PATH}}" }], false, "{{MOCKUP_PATH}}").replace("7 edit(s)", "{{EDIT_COUNT}} edit(s)"),
      "## Save and Finish", canvasNextStep([{ kind: "finish", exportPath: "{{EDITED_HTML_PATH}}", editsPath: "{{EDIT_LOG_PATH}}" }], true, "{{MOCKUP_PATH}}"),
      "## Feedback ending the canvas", canvasNextStep([], true, "{{MOCKUP_PATH}}"),
    ].join("\n\n")),
  planning("concept-generator", "Concept recorder prompt", "concept-guideline.md"),
  planning("research-generator", "Research generator prompt", "research-guideline.md"),
  planning("design-generator", "System design generator prompt", "design-guideline.md"),
  planning("prd-generator", "PRD generator prompt", "prd-guideline.md"),
  planning("technical-design-generator", "Technical design generator prompt", "technical-design-guideline.md"),
  planning("module-generator", "Module design generator prompt", "module-guideline.md"),
  planning("devplan-generator", "Development plan generator prompt", "devplan-guideline.md"),
  active("task-cleaner", "Task cleaner prompt", "One tool-free call per project on the task cleaner's model, only when you press Clean up tasks in Harness Configs. Kairos archives what it names and asks you about the rest.",
    `## System prompt\n\n${CLEANER_SYSTEM_PROMPT}\n\n## User message\n\n${cleanerMessage({ today: "{{TODAY}}", project: "{{PROJECT_NAME}}",
      tasks: [{ id: "{{TASK_KEY}}", title: "{{TASK_TITLE}}", summary: "{{TASK_SUMMARY}}", status: "{{STATUS}}", priority: "{{PRIORITY}}", created: "{{DATE}}", changed: "{{DATE}}", agents: 1, running_agents: 0, completed_agents: 0, commits: ["{{COMMIT_SUBJECT}}"], log_end: "{{AGENT_LOG_END}}" }],
      finished: [{ id: "{{TASK_KEY}}", title: "{{TASK_TITLE}}" }], recent_commits: ["{{COMMIT_SUBJECT}}"] })}`),
  active("live-status", "Live agent status prompt", "A background call on the data placement model writes the agent's current activity after a user prompt. Live agent status in Harness Configs controls it.",
    `## System prompt\n\n${ACTIVITY_SYSTEM_PROMPT}\n\n## User message\n\n${activityMessage({ task: { key: "{{TASK_KEY}}", title: "{{TASK_TITLE}}", summary: "{{TASK_SUMMARY}}" }, agent: { title: "{{AGENT_TITLE}}", description: "{{AGENT_DESCRIPTION}}", activity: "{{PREVIOUS_STATUS}}" }, siblings: [exampleAgent], prompt: "{{USER_PROMPT}}" })}`),
  active("kairos-launch", "Kairos launch instructions", "Every managed launch receives Kairos's task and CLI context. Orchestrators also receive the built-in orchestration rules, and other agents the name of their task's orchestrator. When you move the role, Kairos types the messages below into the task's agents. Signed project contracts are added separately for the agent's role; each contract file shows these CLI lines in its Kairos CLI section, and an edited, signed section replaces them.",
    [
      kairosBriefLines({ taskKey: "{{TASK_KEY}}", agentId: "{{AGENT_ID}}", taskDir: "{{TASK_FOLDER}}" }).join("\n"),
      "## Orchestrator launches", kairosCliLines("orchestrator", "{{TASK_KEY}}").at(-1)!, KAIROS_ORCHESTRATOR_RULES_LINES.join("\n"),
      "## Other launches on a task with an orchestrator", orchestratorBriefLine([exampleOrchestrator])!,
      "## To an agent you make the orchestrator", roleMessage({ ...exampleRole, notice: "appointed" }),
      "## To the agent that gave the role up", roleMessage({ ...exampleRole, notice: "stepped_down" }),
      "## To the task's other agents", roleMessage({ ...exampleRole, notice: "follow" }),
    ].join("\n\n")),
  active("structured-output", "Structured output format", "Off by default. Settings › Harness Configs › Structured output adds this report format to every agent launch after you turn it on. A resumed Codex agent keeps the instructions it launched with.",
    STRUCTURED_OUTPUT_LINES.join("\n")),
];

/** Read-only display document: no user data, credentials, or runtime paths are interpolated. */
export function builtInPromptDocument(prompt: BuiltInPrompt): string {
  const fence = "`".repeat(Math.max(3, ...(prompt.text.match(/`+/g) ?? []).map((run) => run.length + 1)));
  const body = prompt.available ? `${fence}text\n${prompt.text}\n${fence}` : prompt.text;
  return `# ${prompt.title}\n\n${prompt.delivery}\n\n${prompt.available ? "Build-owned Kairos instructions. Runtime fields use placeholders. This view is read-only; updates are made in Kairos's source files." : "**Not available in Kairos.**"}\n\n${body}\n`;
}

/** Full bundled planning text alongside the prompt, without a model call or project access. */
export function builtInPlanningGuideline(id: string): string | null {
  const names: Record<string, string> = { "concept-generator": "concept", "research-generator": "research", "design-generator": "design", "prd-generator": "prd", "technical-design-generator": "technical-design", "module-generator": "module", "devplan-generator": "devplan" };
  return Object.hasOwn(names, id) ? guidelineText(`${names[id]}-guideline.md`) : null;
}
