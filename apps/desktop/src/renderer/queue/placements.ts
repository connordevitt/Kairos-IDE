// KAI-239: what a New Task or New Agent press does after its sheet has closed. The sheet checks the
// form, builds one of these jobs, and hands it to the window's placement queue (placement-queue.ts).
import type { TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { runCommand, type CommandPhase } from "../commands.js";
import { uuidv7 } from "../uuid.js";
import type { ListModel } from "../load.js";
import { agentNaming, createTaskBody, updateAgentBody, updateTaskBody, type TaskChanges, type TaskPriority } from "../api/tasks.js";
import { recordPrompt, type PromptRecord } from "../api/core-agents.js";
import { addLaunch } from "../api/schedule.js";
import { findTaskMatch, launchFailureMessage, placedLaunchBody, placementNote, titleFromPrompt, type PlacementChoice, type ProfilePlan } from "../launch-options.js";
import { queueFirstPrompt } from "../first-prompt.js";
import { mayAppoint } from "../agent-role.js";
import { launchInput, type LaunchTiming } from "./launch-schedule.js";
import type { LaunchTarget } from "./LaunchDevices.js";
import type { PlacementOutcome, PlacementRun, PlacementSpec } from "./placement-queue.js";

export type ReadyPlan = Extract<ProfilePlan, { ok: true }>;
type Dims = { cols: number; rows: number };
type DraftRef = PlacementSpec["draft"];
type TaskFields = { title: string; summary: string; priority: TaskPriority | undefined };

const laneOf = (target: LaunchTarget): string => (target.remote ? target.hostId : "this-mac");
/** Creating a task starts no agent, so it never waits behind a launch. */
const CREATE_LANE = "tasks";

/** One command; a thrown error (a body that would not build) ends it like a refusal. */
export async function runBridgeCommand(bridge: KairosBridge, type: string, label: string, body: (commandId: string) => Record<string, unknown>, onPhase: (p: CommandPhase) => void = () => {}): Promise<CommandPhase> {
  return runCommand({ type, progressLabel: label, call: (name, request) => bridge.ksp.call(name, request), body, onPhase })
    .catch((error: unknown) => ({ phase: "failed", message: (error as Error).message }) as CommandPhase);
}

/** A command that did not finish, as the job's outcome. */
function unfinished(phase: CommandPhase, text: (message: string) => string = (m) => m): PlacementOutcome {
  return phase.phase === "failed" ? { kind: "failed", message: text(phase.message) } : { kind: "review" };
}

/**
 * A prompt the provider cannot take in argv (Kimi): queued under the new runtime's exact key, before
 * the agent's pane opens, so its terminal pastes it once the input box shows (first-prompt.ts).
 * True when one waits for that pane.
 */
export function queueLaunchPrompt(body: Record<string, unknown>, plan: ProfilePlan): boolean {
  if (!plan.ok || plan.firstPrompt === undefined) return false;
  const sessionId = body["session_id"];
  const epoch = body["runtime_epoch"];
  if (typeof sessionId !== "string" || typeof epoch !== "number") return false;
  return queueFirstPrompt({ session_id: sessionId, runtime_epoch: epoch }, plan.provider, plan.firstPrompt);
}

/** Which of a new task's fields the placement agent may fill: the ones the user left blank. */
export function blankTaskFields(fields: { title: string; summary: string; priority: string | undefined }): PromptRecord["nameTask"] {
  return [...(fields.title === "" ? ["title" as const] : []), ...(fields.summary === "" ? ["summary" as const] : []), ...(fields.priority === undefined ? ["priority" as const] : [])];
}

/** KAI-236: the same launch with the orchestrator's role, as `--role orchestrator` sends it. */
export const orchestratorPlan = <P extends { options: Record<string, unknown> }>(plan: P): P => ({ ...plan, options: { ...plan.options, role: "orchestrator" } });

/** Appoints an agent that launched as the orchestrator of a task with agents, so kairosd tells them. Null when it did. */
export async function announceOrchestrator(bridge: KairosBridge, agentId: string): Promise<string | null> {
  try {
    const { agent } = await bridge.ksp.call("agent.get", { agent_id: agentId }) as { agent: { revision?: number } };
    const sent = await runBridgeCommand(bridge, "agent.update", "Appointing…", (id) => updateAgentBody(id, agentId, agent.revision ?? 0, { role: "orchestrator" }));
    if (sent.phase === "done") return null;
  } catch { /* said below */ }
  return "The task's other agents were not told about its new orchestrator; click its icon, then Tell them.";
}

/** The new task's optional title, summary, and priority, through task.update at its current revision. */
async function applyTaskFields(bridge: KairosBridge, taskId: string, fields: TaskFields): Promise<string | null> {
  const changes: TaskChanges = {};
  if (fields.title !== "") changes.title = fields.title;
  if (fields.summary !== "") changes.summary = fields.summary;
  if (fields.priority !== undefined) changes.priority = fields.priority;
  if (Object.keys(changes).length === 0) return null;
  try {
    const { task } = await bridge.ksp.call("task.get", { task_id: taskId }) as { task: { revision: number } };
    const updated = await runBridgeCommand(bridge, "task.update", "Saving…", (id) => updateTaskBody(id, taskId, task.revision, changes));
    return updated.phase === "done" ? null : `The title, summary, or priority was not saved${updated.phase === "failed" ? `: ${updated.message}` : ""}.`;
  } catch (error) {
    return `The title, summary, or priority was not saved: ${(error as Error).message}.`;
  }
}

/** Frees the lane and shows the new agent, or leaves that to the row. A waiting Kimi prompt needs its pane, so that row stays. */
function showAgent(run: PlacementRun, target: LaunchTarget, agentId: unknown, promptWaits: boolean, onLaunched: ((agentId: string) => void) | undefined): string | null {
  // Another Mac's new agent reaches this Mac's lists through sync; its pane opens from the tracker then.
  const open = typeof agentId === "string" && !target.remote && onLaunched !== undefined ? () => onLaunched(agentId) : null;
  return !run.placed(open) && promptWaits ? "Open the agent to send it the prompt." : null;
}

const done = (text: string | null, problems: readonly (string | null)[]): PlacementOutcome => {
  const said = problems.filter((p): p is string => p !== null);
  return { kind: "done", text: [...(text === null ? [] : [said.length > 0 ? `${text}.` : text]), ...said].join(" "), keep: said.length > 0 };
};

export type NewTaskRequest = {
  bridge: KairosBridge; model: Pick<ListModel, "commandSucceeded">; projectId: string; projectName: string;
  prompt: string; fields: TaskFields; extraction: boolean | undefined; draft: DraftRef;
};

/**
 * New Task with "Launch an agent now": match, place, then save the typed fields and record the prompt.
 * `orchestrates` (KAI-236): the plan already carries the role; joining a task with agents also tells them.
 */
export function launchTaskJob(request: NewTaskRequest & { target: LaunchTarget; plan: ReadyPlan; orchestrates?: boolean; dims: Dims; activity: boolean | undefined; onLaunched?: ((agentId: string) => void) | undefined }): PlacementSpec {
  const { target, plan, dims, projectId, prompt, fields, extraction } = request;
  return {
    title: fields.title === "" ? titleFromPrompt(prompt) : fields.title,
    context: `New task in ${request.projectName}${target.remote ? ` on ${target.name}` : ""}`,
    lane: laneOf(target), draft: request.draft,
    run: async (run) => {
      // KAI-152: match before launching, since an agent cannot change tasks later. Another Mac matches its own launches.
      let matched = run.answer?.join ?? undefined;
      let choice: PlacementChoice = run.answer !== null ? { match: false } : {};
      if (run.answer === null && !target.remote) {
        run.label("Matching…");
        const found = await findTaskMatch(request.bridge, uuidv7(), projectId, prompt);
        if (found != null && !found.join) return { kind: "ask", match: found };
        if (found === null) choice = { match: false };
        else matched = found;
      }
      if (matched !== undefined) choice = { task_id: matched.task_id };
      const placed = await runBridgeCommand(target.bridge, "session.create", "Placing…", (id) => placedLaunchBody(id, projectId, prompt, plan, dims, choice), (p) => { if (p.phase === "running") run.label(p.label); });
      if (placed.phase !== "done") return unfinished(placed, launchFailureMessage);
      const agentId = placed.body["agent_id"];
      const placement = placed.body["placement"] as Record<string, unknown> | undefined;
      const taskId = placement?.["task_id"];
      if (typeof taskId === "string") request.model.commandSucceeded(taskId);
      const unsent = showAgent(run, target, agentId, !target.remote && queueLaunchPrompt(placed.body, plan), request.onLaunched);
      const text = matched === undefined ? placementNote(placement) : placementNote({ task_key: matched.task_key, task_title: matched.title, task_created: false, reason: "matched-task" });
      if (typeof taskId !== "string") return done(text ?? "Launched", [unsent]);
      const created = placement?.["task_created"] === true;
      const applied = created ? await applyTaskFields(target.bridge, taskId, fields)
        // KAI-236: the task had agents already, and a launch alone tells them nothing.
        : request.orchestrates === true && typeof agentId === "string" && !target.remote && mayAppoint(request.bridge) ? await announceOrchestrator(request.bridge, agentId) : null;
      if (created) request.model.commandSucceeded(taskId);
      // KAI-103: after the typed fields are saved, kairosd names what is still blank, logs the prompt,
      // and runs extraction unless Advanced features turned it off for this agent.
      const recorded = await recordPrompt(target.bridge, {
        taskId, agentId: typeof agentId === "string" ? agentId : null, prompt, taskCreated: created,
        proactiveExtraction: extraction, agentActivity: request.activity, nameTask: created ? blankTaskFields(fields) : [], nameAgent: typeof agentId === "string" ? ["title", "description"] : [],
      });
      return done(text ?? "Launched", [unsent, applied, recorded]);
    },
  };
}

async function createTaskNow(request: NewTaskRequest, run: PlacementRun): Promise<{ task: { id: string; title: string }; recorded: string | null } | PlacementOutcome> {
  const { bridge, prompt, fields } = request;
  const title = fields.title === "" ? titleFromPrompt(prompt) : fields.title;
  const created = await runBridgeCommand(bridge, "task.create", "Creating…", (id) => createTaskBody(id, request.projectId, {
    title, summary: fields.summary === "" ? prompt : fields.summary, priority: fields.priority ?? "medium",
  }), (p) => { if (p.phase === "running") run.label(p.label); });
  if (created.phase !== "done") return unfinished(created);
  const taskId = created.body["task_id"];
  if (typeof taskId !== "string") return { kind: "failed", message: "Kairos created no task." };
  request.model.commandSucceeded(taskId);
  // KAI-103: prompt history, the placement agent for blank fields, and extraction for this task.
  const recorded = await recordPrompt(bridge, { taskId, agentId: null, prompt, taskCreated: true, proactiveExtraction: request.extraction, nameTask: blankTaskFields(fields), nameAgent: [] });
  return { task: { id: taskId, title }, recorded };
}

/** New Task with the launch off: task.create alone. */
export function createTaskJob(request: NewTaskRequest): PlacementSpec {
  return {
    title: request.fields.title === "" ? titleFromPrompt(request.prompt) : request.fields.title,
    context: `New task in ${request.projectName}`, lane: CREATE_LANE, draft: request.draft,
    run: async (run) => {
      const made = await createTaskNow(request, run);
      return "kind" in made ? made : done("Created the task", [made.recorded]);
    },
  };
}

/**
 * KAI-128: a scheduled launch. The task is created now, exactly as with the launch off, and
 * schedule.add registers the agent's launch with kairosd, which fires it at its time even with this
 * app closed. If schedule.add fails the task still exists, so a retry schedules that task.
 */
export function scheduleTaskJob(request: NewTaskRequest & { plan: ReadyPlan; when: LaunchTiming }): PlacementSpec {
  let task: { id: string; title: string } | null = null;
  let recorded: string | null = null;
  return {
    title: request.fields.title === "" ? titleFromPrompt(request.prompt) : request.fields.title,
    context: `Scheduled task in ${request.projectName}`, lane: CREATE_LANE, draft: request.draft,
    run: async (run) => {
      if (task === null) {
        const made = await createTaskNow(request, run);
        if ("kind" in made) return made;
        ({ task, recorded } = made);
      }
      run.label("Scheduling…");
      const added = await addLaunch(request.bridge, launchInput(task.id, task.title, request.prompt, request.when, request.plan));
      return added.ok ? done("Scheduled the launch", [recorded]) : { kind: "failed", message: `The task was created, but its agent launch was not scheduled: ${added.error}` };
    },
  };
}

/** New Agent on a task. kairosd's task placement agent fills a blank name or description from the prompt (KAI-103). */
export function launchAgentJob(request: {
  task: TaskView; target: LaunchTarget; plan: ReadyPlan; dims: Dims; prompt: string; name: string; description: string;
  extraction: boolean | undefined; activity: boolean | undefined; draft: DraftRef;
  onLaunched: (agentId: string) => void; onSucceeded?: (() => void) | undefined;
}): PlacementSpec {
  const { task, target, plan, prompt } = request;
  const name = request.name.trim();
  const nameAgent: PromptRecord["nameAgent"] = [...(name === "" ? ["title" as const] : []), ...(request.description.trim() === "" ? ["description" as const] : [])];
  const onTask = (task as { key?: string | null }).key ?? task.title;
  return {
    title: name !== "" ? name : titleFromPrompt(prompt) || "New agent",
    context: `New agent on ${onTask}${target.remote ? ` on ${target.name}` : ""}`,
    lane: laneOf(target), draft: request.draft,
    run: async (run) => {
      const launched = await runBridgeCommand(target.bridge, "session.create", "Launching…",
        (id) => sessionCreateBody(id, task.task_id, plan.provider, plan.options, request.dims, agentNaming(request.name, request.description)), (p) => { if (p.phase === "running") run.label(p.label); });
      if (launched.phase !== "done") return unfinished(launched, launchFailureMessage);
      request.onSucceeded?.();
      const agentId = launched.body["agent_id"];
      const unsent = showAgent(run, target, agentId, !target.remote && queueLaunchPrompt(launched.body, plan), request.onLaunched);
      const recorded = typeof agentId !== "string" ? null
        : await recordPrompt(target.bridge, { taskId: task.task_id, agentId, prompt, taskCreated: false, proactiveExtraction: request.extraction, agentActivity: request.activity, nameTask: [], nameAgent });
      return done("Launched", [unsent, recorded]);
    },
  };
}

/** session.create for New Agent; the optional name and description (Wave 2, Lane 10) only when filled. */
export function sessionCreateBody(commandId: string, taskId: string, provider: string, options: Record<string, unknown>, dims: Dims, naming: { title?: string; description?: string } = {}): Record<string, unknown> {
  return { command_id: commandId, task_id: taskId, agent_id: null, provider, provider_options: options, ...dims, ...naming };
}
