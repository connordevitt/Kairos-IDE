// KAI-110 lane 4: builds the ProcessContext both Process surfaces render from,
// and the small reveal channel a task chip uses to show its task in the rail
// (the rail and the workbench are siblings; a chip click is a user action).
import { useMemo } from "react";
import { isAppProject } from "@kairos/domain/project-rules";
import type { KairosBridge } from "../bridge.js";
import { useListState, useNow } from "../hooks.js";
import type { ListModel } from "../load.js";
import type { QueueTask } from "../api/tasks.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { developmentFor, useDevelopment, type DevelopmentModel, type DevelopmentSnapshot } from "./model.js";
import type { ProcessContext } from "./parts.js";

const revealListeners = new Set<(taskKey: string) => void>();

/** Asks the queue rail to show a task (Focus tab, selected, scrolled into view). */
export function requestReveal(taskKey: string): void {
  for (const listener of revealListeners) listener(taskKey);
}

export function onReveal(listener: (taskKey: string) => void): () => void {
  revealListeners.add(listener);
  return () => { revealListeners.delete(listener); };
}

/** Shows a task of any project in the queue rail: its project is selected, or its Completed list loaded, first when needed. */
export async function revealAnywhere(bridge: KairosBridge, model: ListModel, taskId: string): Promise<void> {
  const loaded = () => [...model.current.tasks, ...(model.current.closedTasks ?? [])].find((t) => t.task_id === taskId);
  let task: QueueTask | undefined = loaded();
  if (task === undefined) {
    task = (await bridge.ksp.call("task.get", { task_id: taskId }) as { task?: QueueTask }).task;
    if (task === undefined) return;
    const shown = model.current.selectedProjectId;
    if (task.project_id !== shown && !isAppProject(shown)) await model.selectProject(task.project_id);
    if (loaded() === undefined) await model.expandClosed();
  }
  if (typeof task.key === "string" && task.key !== "") requestReveal(task.key);
}

/** Live queue tasks by uppercase key (open and, once loaded, closed). */
export function tasksByKey(tasks: readonly QueueTask[], closed: readonly QueueTask[] | null): Map<string, QueueTask> {
  const out = new Map<string, QueueTask>();
  for (const task of [...tasks, ...(closed ?? [])]) if (typeof task.key === "string" && task.key !== "") out.set(task.key.toUpperCase(), task);
  return out;
}

export type ProcessHook = {
  dev: DevelopmentModel;
  snap: DevelopmentSnapshot;
  /** null until development.get answers, and while the project has no process file. */
  ctx: ProcessContext | null;
  projectId: string | null;
  projectName: string;
};

export function useProcess(bridge: KairosBridge, list: ListModel, intents: WorkbenchIntents): ProcessHook {
  const dev = useMemo(() => developmentFor(bridge, list), [bridge, list]);
  const snap = useDevelopment(dev);
  const listState = useListState(list);
  const now = useNow(30_000);
  const byKey = useMemo(() => tasksByKey(listState.tasks, listState.closedTasks), [listState.tasks, listState.closedTasks]);
  const project = listState.projects.find((p) => p.project_id === listState.selectedProjectId) ?? null;
  const projectName = project?.name ?? "";
  const ctx = useMemo<ProcessContext | null>(() => {
    const data = snap.data;
    if (data === null || data.process === null || snap.projectId === null) return null;
    return { dev, snap, data, process: data.process, projectId: snap.projectId, projectName, intents, tasksByKey: byKey, focusTask: requestReveal, now };
  }, [dev, snap, projectName, intents, byKey, now]);
  return { dev, snap, ctx, projectId: snap.projectId, projectName };
}
