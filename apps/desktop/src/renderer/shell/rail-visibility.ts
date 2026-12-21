// KAI-122 lane C: the task queue rail (the AppShell sidebar) follows the work mode.
// Supervise shows the queue; Review and Prototype give the left edge to the mode's own
// file hierarchy (the Changes list, the workspace file tree), so they start with it closed.
// The user's toggle (toolbar button, rail.toggle, Cmd+B) works in every mode and holds
// until the next mode change, which applies that mode's default again.
import type { WorkMode } from "../workbench/intents.js";

/** The rail's state, tagged with the mode it was decided for. */
export type RailState = { readonly mode: WorkMode; readonly visible: boolean };

/** Only Supervise opens with the queue rail; the other modes put their file hierarchy there. */
export function railShownIn(mode: WorkMode): boolean {
  return mode === "supervise";
}

/** The state a mode starts with: also the state at startup, including a restored layout's mode. */
export function railForMode(mode: WorkMode): RailState {
  return { mode, visible: railShownIn(mode) };
}

/**
 * The state for the mode now on screen. The same mode keeps the user's choice (returning the
 * same object, so callers can tell nothing changed); a different mode resets to its default.
 */
export function railInMode(state: RailState, mode: WorkMode): RailState {
  return state.mode === mode ? state : railForMode(mode);
}

/** The user's toggle, applied in the given mode; it lasts until the mode changes. */
export function railToggled(state: RailState, mode: WorkMode): RailState {
  const current = railInMode(state, mode);
  return { mode, visible: !current.visible };
}

/** Opening the rail outright (lane D's task badge): shown in this mode until the mode changes. */
export function railOpened(state: RailState, mode: WorkMode): RailState {
  const current = railInMode(state, mode);
  return current.visible ? current : { mode, visible: true };
}

/** KAI-122 lane D: the modes that close the rail show the task badge in the toolbar instead. */
export function taskBadgeShownIn(mode: WorkMode): boolean {
  return !railShownIn(mode);
}

/**
 * KAI-298 (2026-12-17): Project Review (Review showing a project, not a task or agent) opens with
 * QChat's App Assistant / Orchestrator pane on the right-hand side: entering it opens QChat in the
 * right side panel even when the user docks QChat on the left, keeping the left edge free for the
 * project's Main branch | Worktree | Docs | Vault tabs, and asks the chat for its App Assistant once
 * per entry. While Project Review lasts, closing the pane or dragging it left holds. Leaving it ends
 * the override and gives the chat back the side and open state it had before entry, unless the user
 * already closed it.
 */
export type ProjectReviewChat = {
  /** Review shows a project now (as of the last step). */
  readonly inReview: boolean;
  /** The chat shows in the right side panel whatever the qchatSide preference says. */
  readonly rightChat: boolean;
  /** Whether QChat was open before the entry, restored on leaving. */
  readonly openBefore: boolean;
  /** Bumps on each entry: the chat selects its App Assistant once for each value. */
  readonly assistantSeq: number;
};

export const PROJECT_REVIEW_CHAT_IDLE: ProjectReviewChat = { inReview: false, rightChat: false, openBefore: false, assistantSeq: 0 };

/** Review shows a project: no agent or task panels, the project's tabs (controller shownProjectId). */
export function inProjectReview(mode: WorkMode, shownProjectId: string | null): boolean {
  return mode === "review" && shownProjectId !== null;
}

/**
 * One render's step: the new state, and what to apply. `openRail` stays false (Project Review docks
 * QChat on the right, keeping the left edge for the project tabs); `chatOpen` sets QChat's open flag
 * (null leaves it).
 */
export function projectReviewChatStep(state: ProjectReviewChat, inReview: boolean, chatOpen: boolean): { state: ProjectReviewChat; openRail: boolean; chatOpen: boolean | null } {
  if (inReview === state.inReview) return { state, openRail: false, chatOpen: null };
  if (inReview) return { state: { inReview: true, rightChat: true, openBefore: chatOpen, assistantSeq: state.assistantSeq + 1 }, openRail: false, chatOpen: true };
  const restore = state.rightChat && chatOpen !== state.openBefore ? state.openBefore : null;
  return { state: { ...state, inReview: false, rightChat: false }, openRail: false, chatOpen: restore };
}

/** The user closed or dragged the chat in Project Review: the right override ends; their dock preference applies again. */
export function projectReviewChatClosed(state: ProjectReviewChat): ProjectReviewChat {
  return state.rightChat ? { ...state, rightChat: false } : state;
}

/** The side QChat shows on: right while Project Review's override holds, else the preference. */
export function qchatShownSide(preference: "left" | "right", state: ProjectReviewChat): "left" | "right" {
  return state.rightChat ? "right" : preference;
}
