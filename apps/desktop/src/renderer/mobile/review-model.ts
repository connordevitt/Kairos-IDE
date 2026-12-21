// KAI-186: the phone's Review tab model. No React, so it tests under node.
// - reviewTaskId: which task Review shows (the task picked on Review, else the open agent's task,
//   else the first open task), the "task selected in the task pane".
// - unifiedDiff: an agent's file as unified diff lines (file.diff's base and work texts through the
//   editor's own line diff, files/merge3.ts), with context around each change.
// - sessionTaskOf / gridTiles: the Agent tab's pinch-out grid, the task's Orchestrator and agents.
import type { AgentView, TaskView } from "@kairos/ksp/ksp";
import { diffLines } from "../files/merge3.js";

export function reviewTaskId(tasks: readonly TaskView[], chosen: string | null, selectedAgentId: string | null): string | null {
  if (chosen !== null && tasks.some((t) => t.task_id === chosen)) return chosen;
  const owner = selectedAgentId === null ? undefined : tasks.find((t) => t.agents?.some((a) => a.agent_id === selectedAgentId));
  return (owner ?? tasks[0])?.task_id ?? null;
}

/** What agentTitle needs of the agent's task (queue/agent-labels.ts). */
export function taskContext(task: TaskView): { title: string; summary: string | null; agentCount: number } {
  return { title: task.title, summary: typeof task.summary === "string" ? task.summary : null, agentCount: task.agents?.length ?? 0 };
}

/** The task an agent belongs to, among the loaded tasks. */
export function sessionTaskOf(tasks: readonly TaskView[], agentId: string | null): TaskView | null {
  if (agentId === null) return null;
  return tasks.find((t) => t.agents?.some((a) => a.agent_id === agentId)) ?? null;
}

export type DiffLine =
  | { kind: "hunk"; text: string }
  | { kind: "ctx" | "add" | "del"; text: string; oldNo: number | null; newNo: number | null };

/** A text's lines; a final line break ends the last line instead of starting an empty one. */
function lines(text: string | null): string[] {
  if (text === null || text === "") return [];
  const out = text.replace(/\r\n?/g, "\n").split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
}

/**
 * Unified diff lines of base -> work with `context` unchanged lines around each change, or null
 * past the line diff's edit budget (the caller then says the file is too different to show).
 */
export function unifiedDiff(base: string | null, work: string | null, context = 3): DiffLine[] | null {
  const a = lines(base);
  const b = lines(work);
  const hunks = diffLines(a.join("\n"), b.join("\n"));
  if (hunks === null) return null;
  // diffLines splits "" into one empty line; an empty side has none.
  const fixed = hunks.map((h) => ({
    aStart: a.length === 0 ? 0 : h.aStart, aEnd: a.length === 0 ? 0 : h.aEnd,
    bStart: b.length === 0 ? 0 : h.bStart, bEnd: b.length === 0 ? 0 : h.bEnd,
  })).filter((h) => h.aEnd > h.aStart || h.bEnd > h.bStart);
  if (fixed.length === 0) return [];
  // Group hunks whose context would touch, as `diff -U` does.
  const groups: (typeof fixed)[] = [];
  for (const h of fixed) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    if (prev !== undefined && h.aStart - prev.aEnd <= context * 2) last!.push(h);
    else groups.push([h]);
  }
  const out: DiffLine[] = [];
  for (const group of groups) {
    const first = group[0]!;
    const lastH = group[group.length - 1]!;
    const aFrom = Math.max(0, first.aStart - context);
    const aTo = Math.min(a.length, lastH.aEnd + context);
    const bFrom = first.bStart - (first.aStart - aFrom);
    const bTo = lastH.bEnd + (aTo - lastH.aEnd);
    out.push({ kind: "hunk", text: `@@ -${aFrom + 1},${aTo - aFrom} +${bFrom + 1},${bTo - bFrom} @@` });
    let ai = aFrom;
    let bi = bFrom;
    for (const h of group) {
      while (ai < h.aStart) { out.push({ kind: "ctx", text: a[ai]!, oldNo: ai + 1, newNo: bi + 1 }); ai += 1; bi += 1; }
      for (; ai < h.aEnd; ai += 1) out.push({ kind: "del", text: a[ai]!, oldNo: ai + 1, newNo: null });
      for (; bi < h.bEnd; bi += 1) out.push({ kind: "add", text: b[bi]!, oldNo: null, newNo: bi + 1 });
    }
    while (ai < aTo) { out.push({ kind: "ctx", text: a[ai]!, oldNo: ai + 1, newNo: bi + 1 }); ai += 1; bi += 1; }
  }
  return out;
}

export type GridTile =
  | { kind: "orchestrator"; key: string; taskId: string; title: string }
  | { kind: "agent"; agent: AgentView; current: boolean; live: boolean };

/** At most this many tiles attach a live terminal at once, as Supervise pages its panes. */
export const LIVE_PREVIEW_LIMIT = 6;

/**
 * The grid's tiles: the task's Orchestrator chat first (when the task has a key), then every
 * agent, the open one first, then running agents, then by most recent activity. Agents past the
 * live-preview limit, or without a session, show their status instead of a terminal.
 */
export function gridTiles(task: TaskView, currentAgentId: string | null): GridTile[] {
  const tiles: GridTile[] = [];
  if (typeof task.key === "string" && task.key !== "") tiles.push({ kind: "orchestrator", key: task.key, taskId: task.task_id, title: task.title });
  const rank = (agent: AgentView) => (agent.agent_id === currentAgentId ? 0 : agent.runtime != null ? 1 : 2);
  const at = (agent: AgentView) => { const t = Date.parse(String(agent.activity_at ?? "")); return Number.isNaN(t) ? 0 : t; };
  const agents = [...(task.agents ?? [])]
    .filter((agent) => (agent as { resolution?: unknown }).resolution == null || agent.runtime != null)
    .sort((x, y) => rank(x) - rank(y) || at(y) - at(x));
  let live = 0;
  for (const agent of agents) {
    const canLive = agent.runtime != null && live < LIVE_PREVIEW_LIMIT;
    if (canLive) live += 1;
    tiles.push({ kind: "agent", agent, current: agent.agent_id === currentAgentId, live: canLive });
  }
  return tiles;
}

/** Two touches' distance, for the pinch detector. */
export function touchDistance(a: { clientX: number; clientY: number }, b: { clientX: number; clientY: number }): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

/**
 * A one-finger swipe's verdict from its travel so far: "up" or "down" once it has gone 24 px and
 * clearly more up or down than sideways, else null (KAI-158, folding the agent screen's task info).
 */
export function swipeVerdict(dx: number, dy: number): "up" | "down" | null {
  if (Math.abs(dy) < 24 || Math.abs(dy) < 1.5 * Math.abs(dx)) return null;
  return dy < 0 ? "up" : "down";
}

/** A pinch's verdict: "in" (fingers closed, zoom out) under 0.7 of the start, "out" past 1.4. */
export function pinchVerdict(start: number, now: number): "in" | "out" | null {
  if (start <= 0) return null;
  const ratio = now / start;
  return ratio < 0.7 ? "in" : ratio > 1.4 ? "out" : null;
}
