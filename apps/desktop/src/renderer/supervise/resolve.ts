// KAI-125: the resolve button on each Supervise pane (the maintainer 2026-12-03,
// decision 4), reworked by KAI-138 (the maintainer 2026-12-04): agents are managed
// apart from their task. The main button is Agent done. The menu has two
// sections. "This agent": Agent done, Archive agent, Cancel agent; each ends
// only this agent and never changes the task, so the task stays open and its
// other agents keep running. "Whole task": Complete task, Archive task, Cancel
// task; each ends this agent and then changes the task. The task actions are
// offered only for the task's last active agent (no other agent of the task
// is live), since one resolve ends one agent; beside live agents the section
// says how many are still running instead.
//
// One resolve runs, in order: agent.update `resolution` (recorded in kairosd,
// decision 3), session.terminate when the agent is live (then a wait for its
// ended state, so the task's worktree cleanup does not meet a live session),
// then task.update when the plan changes the task. A step that fails stops
// the rest and says which step it was. Pure apart from the injected steps.
// The resolution goes first so a kairosd that predates it (the app updates
// before the service when sessions are live) refuses before any session ends;
// kairosd accepts a resolution on a live agent, and a live session never hides.
import { formatStateAge } from "@kairos/domain/format-status";
import type { AgentResolution, QueueAgent, QueueTask, TaskChanges } from "../api/tasks.js";
import type { RunControl } from "../agent-run.js";
import type { MenuItem } from "../queue/Menu.js";
import { isLive } from "./model.js";

export type ResolveAction = "done" | "archive" | "cancel-agent" | "complete-task" | "archive-task" | "cancel-task";

/** The agent actions never change the task; the task actions do. */
export type ResolveScope = "agent" | "task";

/** session.terminate's grace (M15 section 8, as AgentPane sends it). */
export const RESOLVE_GRACE_MS = 5_000;
/** How long a resolve waits for the ended state before it records the resolution anyway. */
export const RESOLVE_WAIT_MS = RESOLVE_GRACE_MS + 3_000;

export type ResolvePlan = {
  action: ResolveAction;
  scope: ResolveScope;
  /** The menu's words for it. */
  label: string;
  /** A longer line for its tooltip. */
  detail: string;
  /** What the pane says while it runs. */
  progress: string;
  /** End the agent's session first (it is live). */
  terminate: boolean;
  resolution: AgentResolution;
  /** The task change after the agent, or null to leave the task as it is. */
  task: TaskChanges | null;
  /** A question to confirm before anything runs, or null to run at once. */
  confirm: string | null;
  danger: boolean;
};

/** True when no other agent of the task is live: resolving this one ends the task's active work. */
export function lastActiveAgent(task: QueueTask, agent: QueueAgent): boolean {
  return !(task.agents ?? []).some((other) => other.agent_id !== agent.agent_id && isLive(other));
}

/** Working right now: ending its session would cut a turn short, so the button asks first. */
function working(agent: QueueAgent): boolean {
  const state = agent.status?.state;
  return isLive(agent) && (state === "running" || state === "starting");
}

const quote = (text: string): string => `“${text}”`;

/** The plan for one action, or null when the action is not offered for this agent (the task actions for an agent beside live ones). */
export function resolvePlan(action: ResolveAction, task: QueueTask, agent: QueueAgent, agentName: string, now: number): ResolvePlan | null {
  const last = lastActiveAgent(task, agent);
  const terminate = isLive(agent);
  const busy = working(agent) ? `${agentName} is still working (${agent.status === null || agent.status === undefined ? "running" : formatStateAge(agent.status, now)}). ` : "";
  const ends = terminate ? "Ends its session. " : "";
  const stays = last ? "The task stays open." : "The task stays open and its other agents keep running.";
  const ask = (verb: string, tail: string): string | null => busy === "" ? null : `${busy}End it and ${verb}? ${tail}`;
  switch (action) {
    case "done":
      return {
        action, scope: "agent", terminate, resolution: "completed", danger: false,
        label: "Agent done",
        detail: `${ends}Marks this agent done. ${stays}`,
        progress: "Finishing…",
        task: null,
        confirm: ask("mark it done", stays),
      };
    case "archive":
      return {
        action, scope: "agent", terminate, resolution: "archived", danger: false,
        label: "Archive agent",
        detail: `${ends}Archives this agent without marking it done. ${stays}`,
        progress: "Archiving…",
        task: null,
        confirm: ask("archive it", stays),
      };
    case "cancel-agent":
      return {
        action, scope: "agent", terminate, resolution: "closed", danger: false,
        label: "Cancel agent",
        detail: `${ends}Cancels this agent without marking it done; relaunching it brings it back. ${stays}`,
        progress: "Cancelling…",
        task: null,
        confirm: ask("cancel it", stays),
      };
    case "complete-task":
      if (!last) return null;
      return {
        action, scope: "task", terminate, resolution: "completed", danger: false,
        label: "Complete task",
        detail: `${ends}Marks this agent done and completes ${quote(task.title)}.`,
        progress: "Completing…",
        task: { status: "resolved" },
        confirm: busy === "" ? null : `${busy}End it and complete ${quote(task.title)}?`,
      };
    case "archive-task":
      if (!last) return null;
      return {
        action, scope: "task", terminate, resolution: "archived", danger: false,
        label: "Archive task",
        detail: `${ends}Archives this agent and ${quote(task.title)} without completing either.`,
        progress: "Archiving…",
        task: { archived: true },
        confirm: busy === "" ? null : `${busy}End it and archive ${quote(task.title)}?`,
      };
    case "cancel-task":
      if (!last) return null;
      return {
        action, scope: "task", terminate, resolution: "closed", danger: true,
        label: "Cancel task",
        detail: `${ends}Cancels this agent and ${quote(task.title)}. Its worktrees are retired.`,
        progress: "Cancelling…",
        task: { status: "cancelled" },
        confirm: `${busy}Cancel ${quote(task.title)}? ${terminate ? "Its agent's session ends and its" : "Its"} worktrees are retired.`,
      };
  }
}

/** Live agents of the task other than this one. */
export function otherLiveAgents(task: QueueTask, agent: QueueAgent): number {
  return (task.agents ?? []).filter((other) => other.agent_id !== agent.agent_id && isLive(other)).length;
}

/** The pane's button: Agent done first, then the menu's items in order (agent actions, then task actions). */
export function resolveMenu(task: QueueTask, agent: QueueAgent, agentName: string, now: number): ResolvePlan[] {
  return (["done", "archive", "cancel-agent", "complete-task", "archive-task", "cancel-task"] as const)
    .map((action) => resolvePlan(action, task, agent, agentName, now))
    .filter((plan): plan is ResolvePlan => plan !== null);
}

/** `live`: the agent's session still runs, as kairosd's answer shows it (resolveAgent). */
export type StepOutcome = { ok: true; live?: boolean } | { ok: false; message: string };

export type ResolveSteps = {
  terminate(agent: QueueAgent): Promise<StepOutcome>;
  /** Resolves once the agent is no longer live, or after the wait's cap. */
  waitEnded(agentId: string): Promise<void>;
  resolveAgent(agent: QueueAgent, resolution: AgentResolution): Promise<StepOutcome>;
  /** Reads the task again from the list (its revision may have moved) and changes it. */
  updateTask(taskId: string, changes: TaskChanges, label: string): Promise<StepOutcome>;
};

export type ResolveResult = { ok: true } | { ok: false; step: "terminate" | "resolve" | "task"; message: string };

const STEP_WORDS: Record<Exclude<ResolveResult, { ok: true }>["step"], string> = {
  resolve: "Nothing changed; the agent was not marked",
  terminate: "The agent is marked, but its session did not end",
  task: "The agent is resolved, but the task did not change",
};

/** The banner line for a failed resolve. */
export function resolveFailure(result: Exclude<ResolveResult, { ok: true }>, agentName: string): string {
  return `${agentName}: ${STEP_WORDS[result.step]}. ${result.message}`;
}

export async function runResolve(plan: ResolvePlan, task: QueueTask, agent: QueueAgent, steps: ResolveSteps): Promise<ResolveResult> {
  const marked = await steps.resolveAgent(agent, plan.resolution);
  if (!marked.ok) return { ok: false, step: "resolve", message: marked.message };
  // KAI-233: the plan read the row the user saw. Where kairosd's answer shows a session still running, it
  // ends too, so a stale row never leaves a resolved agent working out of sight.
  if (plan.terminate || marked.live === true) {
    const ended = await steps.terminate(agent);
    if (!ended.ok) return { ok: false, step: "terminate", message: ended.message };
    await steps.waitEnded(agent.agent_id);
  }
  if (plan.task !== null) {
    const changed = await steps.updateTask(task.task_id, plan.task, plan.progress);
    if (!changed.ok) return { ok: false, step: "task", message: changed.message };
  }
  return { ok: true };
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * KAI-296: `agentItems` lead the agent section (the queue row's Rename agent… and Edit scope…).
 * The Supervise pane's menu and the queue's agent rows (right-click or ⋯) both build from this.
 */
export type ResolveMenuProps = { plans: ResolvePlan[]; roleItems: MenuItem[]; othersLive: number; control: RunControl | null; onRun: () => void; onRequest: (plan: ResolvePlan) => void; agentItems?: MenuItem[] };

/** Pause or Play as menu rows, with the reason when it is off; none without a control. */
export function runItems(control: RunControl | null, onRun: () => void): MenuItem[] {
  if (control === null) return [];
  return [
    { label: control.label, disabled: control.busy || control.blocked !== null, onSelect: onRun },
    ...(control.blocked === null ? [] : [{ kind: "note" as const, label: control.blocked }]),
  ];
}

/** The pane's actions: Pause or Play, then what ends the agent or the task. */
export function resolveItems(props: ResolveMenuProps): MenuItem[] {
  const entry = (plan: ResolvePlan): MenuItem => ({ label: plan.label, ...(plan.danger ? { danger: true } : {}), onSelect: () => props.onRequest(plan) });
  const agentPlans = props.plans.filter((plan) => plan.scope === "agent");
  const taskPlans = props.plans.filter((plan) => plan.scope === "task");
  // KAI-138: agent actions never touch the task; the task section says what it changes.
  const run = runItems(props.control, props.onRun);
  return [
    ...run,
    ...(run.length === 0 ? [] : [{ kind: "separator" as const }]),
    { kind: "section", label: "This agent · task keeps going" },
    ...(props.agentItems ?? []),
    ...agentPlans.map(entry),
    ...props.roleItems,
    { kind: "separator" },
    { kind: "section", label: "Whole task" },
    ...(taskPlans.length > 0 ? taskPlans.map(entry)
      : [{ kind: "note" as const, label: `${plural(props.othersLive, "other agent is", "other agents are")} still running. Task actions appear on the task's last running agent.` }]),
  ];
}
