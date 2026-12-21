// KAI-295: the desktop's side of the task cleaner (kairosd's core-agents/cleaner.ts).
import type { KairosBridge } from "../bridge.js";
import { uuidv7 } from "../uuid.js";

export type CleanerItem = { task_id: string; key: string; title: string; project_name: string; outcome: "archived" | "ask"; reason: string };
export type CleanerReport = {
  running: boolean; started_at: string | null; finished_at: string | null; model: string | null;
  checked: number; held_back: number; error: string | null; items: CleanerItem[];
};

export const loadCleanerReport = async (bridge: KairosBridge): Promise<CleanerReport> => await bridge.ksp.call("cleaner.report", {}) as CleanerReport;
export const runCleaner = async (bridge: KairosBridge): Promise<CleanerReport> => await bridge.ksp.call("cleaner.run", { command_id: uuidv7() }) as CleanerReport;
/** Archive these tasks, or keep them (which also undoes an archive). */
export const decideCleaner = async (bridge: KairosBridge, taskIds: string[], archive: boolean): Promise<CleanerReport> =>
  await bridge.ksp.call("cleaner.decide", { command_id: uuidv7(), task_ids: taskIds, archive }) as CleanerReport;

const count = (n: number, noun: string): string => `${String(n)} ${noun}${n === 1 ? "" : "s"}`;

/** The line under the button: what the last run did, or what it is doing. */
export function cleanerStatus(report: CleanerReport | null): string {
  if (report === null || report.started_at === null) return "It has not run yet.";
  const archived = report.items.filter((i) => i.outcome === "archived").length;
  if (report.running) return `Reading your open tasks… ${count(archived, "task")} archived so far. You can leave this page.`;
  const asked = report.items.length - archived;
  if (report.checked === 0) return report.error === null ? "No open task was due for a check." : "The run did not finish.";
  return `Checked ${count(report.checked, "open task")}: ${String(archived)} archived, ${asked === 0 ? "nothing to ask" : `${String(asked)} for you to decide`}.`;
}
