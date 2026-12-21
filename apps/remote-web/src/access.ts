// What each access level may do (strategy 2 decision 6, 6.3 "Remote role
// rows"). kairosd is the gate: it refuses anything else with E_ACCESS_LEVEL.
// This copy exists so the screens never offer a control the device cannot
// use, and so a bug here cannot widen access, only hide a button.
import type { Access } from "./gateway.js";

const OBSERVE_CALLS = ["project.list", "task.list", "task.get", "agent.get", "attention.list", "session.list", "usage.query", "remote.whoami",
  // KAI-115: the phone's Plans > Library (kairosd scopes it by task_id, or project_id for a project's library).
  "library.list",
  // KAI-119: the M19 canvas on the phone; kairosd scopes each canvas by its task's project.
  "canvas.list", "canvas.get", "canvas.read", "canvas.watch", "canvas.draft.get", "canvas.frame",
  // KAI-128: the phone's Schedule screen (messages.json remote_access "observe").
  "schedule.list",
  // KAI-156: a kairos notify notice's attached file (messages.json remote_access "observe").
  "attention.notice_file",
  // KAI-156 lane D: the phone's Outputs list and read-only Markdown (kairosd confines both to the task's outputs/).
  "file.outputs.list", "file.outputs.read",
  // KAI-161: full mobile Settings parity (settings.get returns all CoreSettings; plus Updates and Reports).
  "settings.get",
  "install.status", "report.schedules", "report.list", "report.get",
  // KAI-306: this phone's own settings record (kairosd always uses the caller's device).
  "settings.device.report",
  // KAI-242: the launch menus' model lists (no project data).
  "models.list",
  // KAI-186: the phone's Review tab (an agent's changed files and diffs, read-only Git) and the
  // Agent tab's session grid (a task's Orchestrator chat, task:<KEY> only from a scoped device).
  "file.diff", "qchat.get",
  // KAI-327: New Task's worktree field (messages.json remote_access "observe", project-scoped).
  "project.repositories"];
// task.create: KAI-094 round 2 (lead, 2026-12-02); kairosd refuses a project outside the device scope.
// prompt.record: New Task's naming and extraction for the task the device made (KAI-094 round 2).
const RESPOND_CALLS = ["attention.set", "status.feedback", "task.create", "prompt.record",
  "canvas.feedback", "canvas.upload", "canvas.end", "canvas.draft.put"];
// KAI-128: scheduling, cancelling, or retiming an agent launch or resume starts agents, so it is operate (messages.json remote_access).
const OPERATE_CALLS = ["session.create", "session.resume", "session.terminate", "task.update", "schedule.add", "schedule.cancel", "schedule.retime",
  // KAI-161: operate devices may change any CoreSettings key, trigger updates drain, and manage reports.
  "settings.update", "settings.device.get", "settings.device.update",
  "install.drain", "report.generate", "report.cancel", "report.mark_read", "report.schedule_set", "report.schedule_delete"];

const RANK: Record<Access, number> = { observe: 0, respond: 1, operate: 2 };

export function atLeast(access: Access, needed: Access): boolean {
  return RANK[access] >= RANK[needed];
}

/** The ksp.call types a device at `access` may send through the bridge. */
export function callableTypes(access: Access): ReadonlySet<string> {
  return new Set([
    ...OBSERVE_CALLS,
    ...(atLeast(access, "respond") ? RESPOND_CALLS : []),
    ...(atLeast(access, "operate") ? OPERATE_CALLS : []),
  ]);
}

/** Controls the screens gate on. */
export function abilities(access: Access): { dismiss: boolean; feedback: boolean; createTask: boolean; takeControl: boolean } {
  return { dismiss: atLeast(access, "respond"), feedback: atLeast(access, "respond"), createTask: atLeast(access, "respond"), takeControl: atLeast(access, "operate") };
}

export const ACCESS_LABEL: Record<Access, string> = {
  observe: "Observe: see tasks, agents, and terminals",
  respond: "Respond: also dismiss attention items, send status feedback, and create tasks",
  operate: "Operate: also type into terminals and start agents",
};
