// KAI-095: the first-run walkthrough, ported from Focus Queue's tour
// (ECCFocusQueue Sources/FocusQueueCore/Walkthrough.swift). Setup cards come
// first; then each step spotlights one live control. A step with a goal
// finishes on its own when the user does it; every step can still be
// skipped with Next. Pure data and logic: the overlay lives in
// Walkthrough.tsx, and tests import this file from dist.
import type { ListState } from "../load.js";

export type WalkthroughStep =
  | "welcome" | "coordinator" | "agents" | "github"
  | "project" | "newTask" | "launchAgent" | "planAndContext" | "workModes"
  | "complete" | "moreOptions" | "search" | "help";

export type WalkthroughGoal = "projectCreated" | "taskCreated" | "agentLaunched";

export type StepSpec = {
  /** Short label above the title, such as "Projects". */
  kicker: string;
  title: string;
  message: string;
  /** CSS selector of the control to spotlight; absent for a centered card. */
  target?: string;
  goal?: WalkthroughGoal;
  /** Shown when the target is not on screen, such as before any task exists. */
  fallback?: string;
  /**
   * The step's control opens a sheet (New Project, New Task, New Agent). While that sheet is
   * open the spotlight moves onto it, so the form the user fills in is never dimmed.
   */
  followsSheet?: boolean;
  /** The callout's line while that sheet is open. */
  sheetHint?: string;
};

/** The open sheet a sheet-following step spotlights (queue/Sheets.tsx). */
export const SHEET_SELECTOR = ".fq-sheet";

/** What a spotlight step rings: the open sheet when the step follows one, else its control. */
export function spotlightSelectors(spec: StepSpec): string[] {
  if (spec.target === undefined) return [];
  return spec.followsSheet === true ? [SHEET_SELECTOR, spec.target] : [spec.target];
}

export const STEPS: readonly WalkthroughStep[] = [
  "welcome", "coordinator", "agents", "github",
  "project", "newTask", "launchAgent", "planAndContext", "workModes",
  "complete", "moreOptions", "search", "help",
];

const CARD_FALLBACK = "Create a task to see this on its card.";

export const STEP_SPECS: Readonly<Record<WalkthroughStep, StepSpec>> = {
  welcome: {
    kicker: "Welcome",
    title: "Welcome to Kairos",
    message: "One workbench for every coding agent. Each task gets its own plan, workspace, and terminal, so several agents can work at once without colliding.",
  },
  coordinator: {
    kicker: "Coordinator",
    title: "Kairos runs a background coordinator",
    message: "kairosd keeps your projects, tasks, and agent terminals alive. It runs on its own, so quitting the app stops nothing and agents keep working.",
  },
  agents: {
    kicker: "Agents",
    title: "Agents run in built-in terminals",
    message: "Kairos starts each provider's own command-line tool, so agents use the subscription you already have. Sign in to at least one below.",
  },
  github: {
    kicker: "GitHub · Optional",
    title: "Connect your GitHub account",
    message: "Kairos uses it to create and clone your repositories and to open pull requests. Everything else works without it: press Next to skip.",
  },
  project: {
    kicker: "Projects",
    title: "Create your first project",
    message: "A project ties tasks to one or more Git repositories. Click New project, name it, and give it a repository path.",
    target: ".fq-project-header",
    goal: "projectCreated",
    followsSheet: true,
    sheetHint: "Name the project and give it a repository path, then create it. The tour moves on by itself.",
  },
  newTask: {
    kicker: "First task",
    title: "Add a task",
    message: "Click + and describe the work in a prompt. Kairos routes it: a prompt that names an open task (such as “Continue KAI-012”) joins that task; anything else becomes a new task titled from its first line. A task holds the plan, context files, and every agent that works on it.",
    target: "button[aria-label=\"New task\"]",
    goal: "taskCreated",
    fallback: "Create a project first; the + button turns on once one exists.",
    followsSheet: true,
    sheetHint: "Write the prompt, then press Launch to start an agent with it, or turn off “Launch an agent now” to only create the task.",
  },
  launchAgent: {
    kicker: "First agent",
    title: "Launch your first agent",
    message: "New Agent on a task card adds an agent to that task. Kairos skips placement: the agent joins the task's plan and repository, and gets its own Git worktree, branch, and terminal session, so it never collides with the task's other agents.",
    target: ".fq-new-agent",
    goal: "agentLaunched",
    fallback: CARD_FALLBACK,
    followsSheet: true,
    sheetHint: "Write the agent's prompt and pick its provider, model, and effort, then press Launch. Rename or describe it later from its … menu.",
  },
  planAndContext: {
    kicker: "Plan and context",
    title: "The plan keeps every agent on track",
    message: "View Context lists the files, evidence, and logs the agents save. The task's central plan, which every agent in the task receives, sits at the top of that list.",
    target: ".fq-card-actions",
    fallback: CARD_FALLBACK,
  },
  workModes: {
    kicker: "Work modes",
    title: "Switch the workbench to fit the job",
    message: "Supervise shows every task's agents side by side; open a task to see all of its agents. Double-click a task's pane to see all its agents. Drag a pane by its header to swap, split, or make it the main pane; its Done button ends the agent. Review lists the agent's changed files and opens each diff beside its evidence. Prototype shows the agent's mockups; Show worktree opens its files beside them. Drag tabs to rearrange; Reset layout restores the mode.",
    target: ".wb-mode-switcher",
  },
  complete: {
    kicker: "Finishing a task",
    title: "Mark the task complete when it's done",
    message: "Click the circle to complete a task. Completed tasks move to the Completed tab, where you can reopen them.",
    target: ".fq-check",
    fallback: CARD_FALLBACK,
  },
  moreOptions: {
    kicker: "More options",
    title: "More actions live in the … menu",
    message: "Pin, reprioritize, reorder, or cancel a task from its … menu. The priority and status badges are menus too.",
    target: ".fq-more",
    fallback: CARD_FALLBACK,
  },
  search: {
    kicker: "Search",
    title: "Search every task",
    message: "Type in Today's focus to filter by title, key, or summary. The arrows beside it change the sort.",
    target: ".fq-search-row",
  },
  help: {
    kicker: "Help",
    title: "Replay this tour any time",
    message: "The ? button opens this walkthrough again whenever you need it. Press ⌘K for the command palette: one search over the commands below, your tasks (opens the plan), agents (opens the terminal), and open panels.",
    target: "button[aria-label=\"Walkthrough\"]",
  },
};

/** IDs the walkthrough compares against the values from when a step began. */
export type WalkthroughSnapshot = { projects: readonly string[]; tasks: readonly string[]; agents: readonly string[] };

export function snapshotOf(state: Pick<ListState, "projects" | "tasks">): WalkthroughSnapshot {
  return {
    projects: state.projects.map((p) => p.project_id),
    tasks: state.tasks.map((t) => t.task_id),
    agents: state.tasks.flatMap((t) => (t.agents ?? []).map((a) => a.agent_id)),
  };
}

export type WalkthroughProgress = { index: number; baseline: WalkthroughSnapshot };

export const startProgress = (snapshot: WalkthroughSnapshot): WalkthroughProgress => ({ index: 0, baseline: snapshot });
export const stepOf = (progress: WalkthroughProgress): WalkthroughStep => STEPS[progress.index] ?? "welcome";
export const isFirst = (progress: WalkthroughProgress): boolean => progress.index === 0;
export const isLast = (progress: WalkthroughProgress): boolean => progress.index === STEPS.length - 1;

/**
 * True when the current step's goal is met: an ID appeared that was not there
 * when the step began. IDs, not counts, so switching projects (which swaps
 * the task list) never fakes a new task.
 */
export function isGoalMet(progress: WalkthroughProgress, now: WalkthroughSnapshot): boolean {
  const goal = STEP_SPECS[stepOf(progress)].goal;
  if (goal === undefined) return false;
  const key = goal === "projectCreated" ? "projects" : goal === "taskCreated" ? "tasks" : "agents";
  const before = new Set(progress.baseline[key]);
  return now[key].some((id) => !before.has(id));
}

/** The next step, or null on the last step, where the walkthrough ends instead. */
export function next(progress: WalkthroughProgress, now: WalkthroughSnapshot): WalkthroughProgress | null {
  return isLast(progress) ? null : { index: progress.index + 1, baseline: now };
}

export function back(progress: WalkthroughProgress, now: WalkthroughSnapshot): WalkthroughProgress {
  return isFirst(progress) ? progress : { index: progress.index - 1, baseline: now };
}

// --- Persistence ------------------------------------------------------------
// Per-viewer conveniences in the webview's localStorage; every access is
// guarded because the store can be missing or throw.

export const COMPLETED_KEY = "kairos.walkthrough.completedAt";
export const APPEARANCE_KEY = "kairos.appearance";
/** Window event that tells mounted New Agent buttons the default provider changed (walkthrough Agents step). */
export const PROFILE_EVENT = "kairos:launch-profile";

export type KeyValue = { getItem(key: string): string | null; setItem(key: string, value: string): void };

export function shouldAutoStart(storage: KeyValue | null): boolean {
  try {
    return storage !== null && storage.getItem(COMPLETED_KEY) === null;
  } catch {
    return false;
  }
}

export function markCompleted(storage: KeyValue | null, at: Date = new Date()): void {
  try { storage?.setItem(COMPLETED_KEY, at.toISOString()); } catch { /* storage unavailable: the tour shows again next launch */ }
}

export type Appearance = "system" | "light" | "dark";

export function storedAppearance(storage: KeyValue | null): Appearance {
  try {
    const value = storage?.getItem(APPEARANCE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

/** Applies an appearance through tokens.css's data-theme switch on <html>. */
export function applyAppearance(appearance: Appearance, root: { setAttribute(n: string, v: string): void; removeAttribute(n: string): void } | null): void {
  if (root === null) return;
  if (appearance === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", appearance);
}

export function saveAppearance(storage: KeyValue | null, appearance: Appearance): void {
  try { storage?.setItem(APPEARANCE_KEY, appearance); } catch { /* not remembered; still applied for this session */ }
}

// --- Spotlight geometry -----------------------------------------------------

export type Rect = { left: number; top: number; width: number; height: number };

/** Pads the control and drops it when it is off screen or too small, so the callout explains instead. */
export function visibleHole(rect: Rect | null, viewport: { width: number; height: number }, pad = 6): Rect | null {
  if (rect === null || rect.width === 0 || rect.height === 0) return null;
  const left = Math.max(0, rect.left - pad);
  const top = Math.max(0, rect.top - pad);
  const right = Math.min(viewport.width, rect.left + rect.width + pad);
  const bottom = Math.min(viewport.height, rect.top + rect.height + pad);
  if (right - left < 16 || bottom - top < 16) return null;
  return { left, top, width: right - left, height: bottom - top };
}

export type CalloutSide = "below" | "above" | "right" | "left";
export type CalloutPlacement = { left: number; top: number; side: CalloutSide; below: boolean; arrowX: number; arrowY: number };

/**
 * Where the callout card goes, so it never covers the hole: below or above when the card fits
 * there (the roomier side first), else beside it. A hole too large for any side, such as a tall
 * sheet in a small window, keeps the roomier of below and above, clamped inside the window.
 */
export function calloutPlacement(hole: Rect, viewport: { width: number; height: number }, card: { width: number; height: number }, margin = 14): CalloutPlacement {
  const gap = 12;
  const roomBelow = viewport.height - (hole.top + hole.height);
  const roomAbove = hole.top;
  const roomRight = viewport.width - (hole.left + hole.width);
  const roomLeft = hole.left;
  const fitsV = (room: number) => room >= card.height + gap + margin;
  const fitsH = (room: number) => room >= card.width + gap + margin;
  const vertical: CalloutSide[] = roomBelow >= roomAbove ? ["below", "above"] : ["above", "below"];
  const side: CalloutSide =
    vertical.find((s) => fitsV(s === "below" ? roomBelow : roomAbove))
    ?? (fitsH(roomRight) ? "right" : fitsH(roomLeft) ? "left" : vertical[0]!);
  const clampX = (x: number) => Math.min(Math.max(x, margin), Math.max(margin, viewport.width - card.width - margin));
  const clampY = (y: number) => Math.min(Math.max(y, margin), Math.max(margin, viewport.height - card.height - margin));
  const centerX = hole.left + hole.width / 2;
  const centerY = hole.top + hole.height / 2;
  let left: number;
  let top: number;
  if (side === "below" || side === "above") {
    left = clampX(centerX - card.width / 2);
    top = clampY(side === "below" ? hole.top + hole.height + gap : hole.top - gap - card.height);
  } else {
    left = side === "right" ? hole.left + hole.width + gap : hole.left - gap - card.width;
    top = clampY(centerY - card.height / 2);
  }
  const arrowX = Math.min(Math.max(centerX - left, 22), card.width - 22);
  const arrowY = Math.min(Math.max(centerY - top, 22), card.height - 22);
  return { left, top, side, below: side === "below", arrowX, arrowY };
}
