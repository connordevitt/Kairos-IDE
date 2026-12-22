// KAI-091 contract: the only coupling between the queue rail and the
// workbench. The rail asks the workbench to open things; it never imports
// Dockview or panel components. Lane 4 owns the implementation and may add
// optional members; renaming a member is a contract change.
import { createContext, useContext } from "react";

/** What a file path is relative to (KAI-091 contract, Lane 2 files API). */
export type FileRoot =
  | { kind: "workspace"; agent_id: string }
  | { kind: "task"; task_id: string }
  | { kind: "project"; project_id: string }
  | { kind: "repository"; project_id: string }
  /**
   * KAI-174: a file the user dropped onto the window, opened and saved in place; `path` is absolute. The Rust
   * shell reads it (api/dropped-files.ts), never kairosd, and only in the app run it was dropped in.
   */
  | { kind: "dropped" };

export type WorkMode = "supervise" | "review" | "prototype";

export interface WorkbenchIntents {
  /** Opens (or focuses) the agent's terminal panel. */
  openAgent(agentId: string): void;
  /** Opens a file: the document viewer for kinds the view registry claims (Markdown, HTML, images, PDF), the editor otherwise. */
  openDocument(root: FileRoot, path: string, title?: string, options?: { keepReview?: boolean }): void;
  /** Opens a file tree panel for a root. */
  openFiles(root: FileRoot, title?: string): void;
  /** Switches the work mode layout template (M14 decision B). */
  setMode(mode: WorkMode): void;
  /** Lane 4 addition: opens the editor for any file, Markdown included (the viewer's Edit button). */
  openEditor?(root: FileRoot, path: string, title?: string): void;
  /** Lane 4 addition: opens a task's evidence list (M18). */
  openEvidence?(taskId: string, title?: string): void;
  /** KAI-115 addition: opens a task's M7 artifact library. */
  openLibrary?(taskId: string, title?: string): void;
  /** Lane 9 addition: opens an agent worktree's changed files against its base (Review mode). */
  openChanges?(agentId: string): void;
  /** Lane 9 addition: opens one changed file's side-by-side diff; oldPath is a rename's source. */
  openDiff?(agentId: string, path: string, oldPath?: string | null): void;
  /**
   * KAI-221 addition: opens an agent's worktree file editable with its changed lines marked (an
   * open diff of it gives up its tab) and turns Review's "Edit files" toggle on.
   */
  editFile?(agentId: string, path: string): void;
  /** KAI-110 lane 4: opens (or focuses) the full-screen Process view of the selected project, maximized. */
  openDevelopment?(): void;
  /** KAI-110 lane 4: opens a bundled planning guideline read-only. */
  openGuideline?(name: string): void;
  /** KAI-110 lane 4: opens the selected project's task dependency map. */
  openProjectMap?(): void;
  /**
   * KAI-183 addition: opens a project file (or, with a null path, just the project folder) in
   * Review's project layout: the project folder's tree beside it, no task's panels.
   */
  openProjectDocument?(projectId: string, path: string | null, title?: string): void;
  /**
   * KAI-241 addition: the user picked a project (the rail's project menu): Review shows its main
   * branch, worktree and docs instead of a task, now or the next time it opens.
   */
  selectProject?(projectId: string): void;
  /** KAI-241 addition: opens Review on the project (the title's search). */
  openProject?(projectId: string): void;
  /**
   * KAI-298 addition: opens the project's full Vault Manager in the file column of Review's project
   * view (Main branch | Worktree | Docs | Vault beside it).
   */
  openProjectVault?(projectId: string): void;
  /**
   * KAI-121 addition: the user selected a task card; its agent gets the
   * multiplexer's highlight. Highlight only: nothing opens or takes focus.
   * KAI-179: agentId is null when the task has no agent to highlight; Review
   * then shows that task (its Evidence and plan) instead of another task's agent.
   */
  selectTask?(taskId: string, agentId: string | null): void;
  /** KAI-295 addition: shows a task of any project in the sidebar, and leaves what is open beside it (Settings) alone. */
  revealTask?(taskId: string): void;
}

/** Stable identity for a root, for panel IDs and maps. */
export function rootKey(root: FileRoot): string {
  switch (root.kind) {
    case "workspace": return `workspace:${root.agent_id}`;
    case "task": return `task:${root.task_id}`;
    case "project": return `project:${root.project_id}`;
    case "repository": return `repository:${root.project_id}`;
    case "dropped": return "dropped";
  }
}

const noop: WorkbenchIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };

export const WorkbenchIntentsContext = createContext<WorkbenchIntents>(noop);

export function useWorkbenchIntents(): WorkbenchIntents {
  return useContext(WorkbenchIntentsContext);
}
