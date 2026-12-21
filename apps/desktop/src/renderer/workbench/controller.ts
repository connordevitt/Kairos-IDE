// The workbench controller (KAI-091 Lane 4): implements WorkbenchIntents over
// a WorkbenchSurface, the narrow interface WorkbenchHost (the only Dockview
// importer) provides. It owns one-panel-per-resource, work modes, and layout
// persistence. Focus rules (M14 decision B): only user intents call into it,
// so agent output and attention never open, move, or focus a panel.
// Closing a panel only unmounts its view; nothing here terminates a session.
import { isAppProject } from "@kairos/domain/project-rules";
import type { FileRoot, WorkMode } from "./intents.js";
import { CoalescedWriter, layoutStorageKey, restoreLayout, serializeLayout, realTimers, type Timers } from "./layout.js";
import { CHANGES_LIST_WIDTH, DEFAULT_MODE, FILE_COLUMN_SHARE, FILE_KINDS, REVIEW_PLAN_PATH, SUPERVISE_KINDS, boundElsewhere, hierarchyPanel, modeTemplate, placementFor, prototypeKeepsFile, retargetsTo, shownAgent, shownProject, shownTask, showsAgentSlot, templateFocus, templateSlot, templateUsesTask, type ModeContext, type Placement, type Position } from "./modes.js";
import { documentParams, isMarkdownPath, isMockupPath, panelSpec, parseParams, type PanelKind, type PanelParams, type PanelSpec } from "./panels.js";
import { requestEditorView } from "../files/view-requests.js";
import { parseSuperviseNav, serializeSuperviseNav, SUPERVISE_HOME, superviseStorageKey, type SuperviseNav, type SuperviseSearch } from "../supervise/model.js";
import { SuperviseLayouts } from "../supervise/layout.js";

/** The slice of Dockview the controller drives. Panel IDs are panelId(params). */
export interface WorkbenchSurface {
  /** `group` is the panel's Dockview group; fakes may leave it out. */
  panels(): { id: string; kind: PanelKind; params: PanelParams; group?: string }[];
  activePanelId(): string | null;
  addPanel(spec: PanelSpec, position?: Position): void;
  focusPanel(id: string): void;
  closePanel(id: string): void;
  setTitle(id: string, title: string): void;
  clear(): void;
  toJSON(): unknown;
  /** Throws when Dockview refuses the payload. */
  fromJSON(data: unknown): void;
  /** structural is true when panels were added, removed, or moved (not just resized). */
  onLayoutChange(listener: (structural: boolean) => void): () => void;
  onActivePanelChange(listener: (id: string | null) => void): () => void;
  /** KAI-110 lane 4: maximizes a panel's group over the grid (Dockview keeps it in toJSON). Optional for fakes. */
  maximizePanel?(id: string): void;
  /** KAI-110 lane 4: whether a panel's group is maximized now. */
  isMaximized?(id: string): boolean;
  /** KAI-110 lane 4: restores the grid around a maximized group. */
  exitMaximized?(): void;
  /**
   * Narrows the group of `narrowId` to `width` pixels and widens the group of `wideId` beside it
   * by the freed width and to at least `share` of the workbench (Review: the Changes list beside
   * the file column). Optional for fakes.
   */
  fitBeside?(narrowId: string, wideId: string, width: number, share: number): void;
  /** KAI-304: shows or hides a panel's whole group; its panels stay open and keep their place. Optional for fakes. */
  setGroupVisible?(id: string, visible: boolean): void;
}

export type KeyValueStore = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export type ControllerSnapshot = {
  mode: WorkMode;
  /** The agent whose panel was last active; templates fill with it. */
  focusAgentId: string | null;
  /** focusAgentId while its panel is open, else null; the rail highlights it. */
  selectedAgentId: string | null;
  /**
   * KAI-122 lane D: the agent the mode's hierarchy shows (Review's Changes list, Prototype's
   * workspace tree); in a layout with no hierarchy, the open focus agent; null in Supervise and
   * while the mode shows no agent. The toolbar's task badge names its task.
   */
  shownAgentId: string | null;
  /**
   * KAI-179: the task Review shows when it shows no agent: a task card the user picked that has no
   * agent (often one a planning agent created). Review's placeholder and Evidence name it, and so
   * does the toolbar's task badge. Null while Review shows an agent, and in the other modes.
   */
  shownTaskId: string | null;
  /**
   * KAI-183: the project Review shows in its project layout (a project document opened from
   * Settings): the badge names the project. Null in any other layout and mode.
   */
  shownProjectId: string | null;
  /** KAI-304: Prototype's worktree tree is on screen. It starts hidden each time the mode is entered; false in the other modes. */
  worktreeOpen: boolean;
  /** KAI-304: the panel whose group carries the Show/Hide worktree button (the leftmost one); null where there is no worktree to show. */
  worktreeToggleAt: string | null;
  /**
   * KAI-121: bumps each time the user picks a multiplexer tile, even the one
   * already highlighted, so the rail can bring that agent's task back after
   * the user selected another card. Never bumped by events.
   */
  pickSeq: number;
  activePanelId: string | null;
  /** Why the last restore fell back to the default layout, if it did. */
  restoreNote: string | null;
  /** KAI-107: where the Supervise multiplexer is (tasks level, one task's agents, page). */
  supervise: SuperviseNav;
  /** KAI-136: live agent filtering, kept separate from saved navigation. */
  superviseSearch: SuperviseSearch;
  /**
   * KAI-175: the agent whose pane fills the multiplexer inside a task (a
   * double-click zooms it, Back restores the grid); null shows every pane.
   * Not saved: any navigation or search clears it.
   */
  superviseZoom: string | null;
  /**
   * KAI-221: Review's "Edit files" toggle. While on, a changed file opens editable (its changed
   * lines marked) instead of as a diff. Saved per window.
   */
  reviewEdit: boolean;
};

export type ControllerOptions = {
  windowId: string;
  storage: KeyValueStore | null;
  /** The task owning an agent, from the loaded list; null when unknown. */
  taskForAgent: (agentId: string) => string | null;
  /** Looks the task up from the daemon when the list does not know it yet (agent.get). */
  resolveTask?: (agentId: string) => Promise<string | null>;
  /**
   * KAI-122 lane F: whether a task folder holds plan.md (a file.stat). Entering Review opens it
   * when it does; without this option Review opens no plan.
   */
  planExists?: (taskId: string) => Promise<boolean>;
  /**
   * KAI-241: the project the rail shows, once the task list has loaded; null before that and under
   * All. Review shows it when no task is picked.
   */
  currentProject?: () => string | null;
  /**
   * KAI-298: the project's central plan or master plan (plan.md, technical-design-master-plan.md,
   * master-plan.md in the project folder, else the repository's), null when it has none. Entering
   * Review's project view opens it in the file column; without this option nothing opens.
   */
  projectPlan?: (projectId: string) => Promise<{ root: FileRoot; path: string } | null>;
  /** The last agent the user opened in an earlier run (legacy 1.9a preference). */
  initialAgentId?: string | null;
  timers?: Timers;
  writeDelayMs?: number;
  onLog?: (entry: string) => void;
};

export const SELECTED_AGENT_KEY = "kairos.selectedAgent";

/** KAI-221: where a window keeps its Review "Edit files" toggle. */
export function reviewEditStorageKey(windowId: string): string {
  return `kairos.review.editFiles:${windowId}`;
}

export class WorkbenchController {
  private surface: WorkbenchSurface | null = null;
  private pending: (() => void)[] = [];
  private offs: (() => void)[] = [];
  private snapshot: ControllerSnapshot;
  private readonly listeners = new Set<(s: ControllerSnapshot) => void>();
  private readonly writer: CoalescedWriter;
  /** True while the controller itself rebuilds the layout (template, restore). */
  private applying = false;
  private applyDepth = 0;
  /** Bumps on every layout change the controller did not make. */
  private manualEpoch = 0;
  private readonly knownTasks = new Map<string, string>();
  /** Bumps on every multiplexer navigation; a late task lookup yields to a newer one. */
  private navEpoch = 0;
  /** KAI-122 lane F: bumps on every Review entry and template; a late plan lookup yields to a newer one. */
  private planEpoch = 0;
  /**
   * KAI-179: an agentless task card the user picked. Templates build for this task, with no agent,
   * instead of the last focused agent's task; any agent pick clears it.
   */
  private pickedTaskId: string | null = null;
  /** KAI-183: the project whose layout Review builds (a project document opened from Settings); cleared by any agent or task pick. */
  private pickedProjectId: string | null = null;
  /** KAI-241: the user picked the project itself, so Review keeps it across mode switches until an agent or task pick. */
  private projectKept = false;
  /** KAI-241: an agent was picked or focused in this run; one only remembered from an earlier run may belong to no listed task. */
  private agentPicked = false;
  /** KAI-241: the project the rail showed last (projectShown). */
  private railProjectId: string | null = null;
  /** KAI-304: whether Prototype shows its worktree tree; lasts until the mode is entered again or reset. */
  private treeWanted = false;
  /** Agents whose tiles the multiplexer shows now (empty while it is not mounted). */
  private shown: ReadonlySet<string> = new Set();
  private readonly opts: ControllerOptions;
  /** KAI-125: the multiplexer's pane arrangements, one per page, saved per window. */
  readonly superviseLayouts: SuperviseLayouts;

  constructor(opts: ControllerOptions) {
    this.opts = opts;
    this.superviseLayouts = new SuperviseLayouts(opts.storage, opts.windowId);
    let nav: string | null = null;
    try { nav = opts.storage?.getItem(superviseStorageKey(opts.windowId)) ?? null; } catch { nav = null; }
    let reviewEdit = false;
    try { reviewEdit = opts.storage?.getItem(reviewEditStorageKey(opts.windowId)) === "1"; } catch { reviewEdit = false; }
    this.snapshot = { mode: DEFAULT_MODE, focusAgentId: opts.initialAgentId ?? null, selectedAgentId: null, shownAgentId: null, shownTaskId: null, shownProjectId: null, worktreeOpen: false, worktreeToggleAt: null, pickSeq: 0, activePanelId: null, restoreNote: null, supervise: parseSuperviseNav(nav), superviseSearch: { query: "", page: 0 }, superviseZoom: null, reviewEdit };
    this.writer = new CoalescedWriter(() => this.persist(), opts.writeDelayMs, opts.timers ?? realTimers);
  }

  get current(): ControllerSnapshot { return this.snapshot; }

  subscribe(listener: (s: ControllerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  /** Binds the Dockview surface: restores the saved layout or applies the default mode. */
  attach(surface: WorkbenchSurface): void {
    this.detach();
    this.surface = surface;
    this.restore();
    this.offs.push(surface.onLayoutChange((structural) => {
      if (structural && !this.applying) this.keepSomethingShown();
      this.refreshSelection();
      if (this.applying) return;
      if (structural) this.manualEpoch += 1;
      this.writer.schedule();
    }));
    this.offs.push(surface.onActivePanelChange((id) => this.activeChanged(id)));
    this.activeChanged(surface.activePanelId());
    for (const run of this.pending.splice(0)) run();
  }

  detach(): void {
    this.writer.flush();
    for (const off of this.offs.splice(0)) off();
    this.surface = null;
  }

  dispose(): void {
    this.detach();
    this.writer.dispose();
    this.listeners.clear();
  }

  dismissRestoreNote(): void { this.patch({ restoreNote: null }); }

  /** Writes a pending layout now (window hide or unload). */
  flush(): void { this.writer.flush(); }

  // WorkbenchIntents ------------------------------------------------------

  openAgent(agentId: string): void {
    if (!this.valid({ kind: "agent", agentId })) return;
    this.pickedTaskId = null;
    this.whenAttached(() => {
      const open = this.surface!.panels();
      // KAI-107: an open multiplexer already shows every agent; a second view
      // of the same session would only contend for its input lease.
      if (open.some((p) => p.kind === "multiplexer")) {
        this.revealInMultiplexer(agentId);
        return;
      }
      // An empty workbench fills with the mode's template for this agent, so
      // the user never builds it. KAI-123: Supervise holds only the
      // multiplexer, so there a missing one comes back instead of a terminal tab.
      // KAI-183: leaving Review's project layout rebuilds Review for the agent.
      if (open.every((p) => p.kind === "welcome") || this.snapshot.mode === "supervise" || this.inProjectLayout()) {
        this.setFocusAgent(agentId);
        this.applyTemplate(this.snapshot.mode);
        if (this.surface?.panels().some((p) => p.kind === "multiplexer") === true) this.revealInMultiplexer(agentId);
        else this.surface?.focusPanel(panelSpec({ kind: "agent", agentId }).id);
        return;
      }
      // KAI-122 lane D: Review and Prototype follow the pick, as Supervise does: a different agent
      // retargets the mode's panels to it. The agent the mode already shows changes no layout.
      if (retargetsTo(open, this.snapshot.mode, agentId)) {
        this.retarget(agentId);
        return;
      }
      this.open({ kind: "agent", agentId });
    });
  }

  openDocument(root: FileRoot, path: string, title?: string): void {
    // KAI-137 kept: in Prototype an HTML file is a mockup, so it opens in the editor beside the canvas.
    const mockup = this.snapshot.mode === "prototype" && prototypeKeepsFile(path);
    this.open(mockup ? { kind: "editor", root, path } : documentParams(root, path), title);
  }

  /**
   * KAI-183 (the maintainer, 2026-12-14): a project file opened from Settings (a contract, the project
   * plan or data, or null for the folder alone). Review switches to its project layout, the
   * project folder's tree beside the file, so the selected task's Changes, Evidence and terminal
   * never frame it; an agent or task pick afterwards rebuilds Review for that pick.
   */
  openProjectDocument(projectId: string, path: string | null, title?: string): void {
    if (projectId === "") return;
    const root: FileRoot = { kind: "project", project_id: projectId };
    const params = path === null ? null : documentParams(root, path);
    if (params !== null && !this.valid(params)) return;
    this.pickProject(projectId, false);
    this.whenAttached(() => {
      if (this.snapshot.mode !== "review" || this.snapshot.shownProjectId !== projectId) this.applyTemplate("review");
      // KAI-241: the project's files are in the Docs tab, so it fronts the hierarchy beside the file.
      const docs = panelSpec({ kind: "docs", projectId }).id;
      if (this.surface?.panels().some((p) => p.id === docs) === true) this.surface.focusPanel(docs);
      if (params === null) return;
      // KAI-298: the file the user asked for wins over the project plan entering Review would open.
      this.planEpoch += 1;
      this.open(params, title);
    });
  }

  /**
   * KAI-298: the project's full Vault Manager, in the file column of Review's project view (beside
   * the Main branch | Worktree | Docs | Vault group, where the project plan opens).
   */
  openProjectVault(projectId: string): void {
    if (projectId === "" || isAppProject(projectId) || !this.valid({ kind: "vaultview", projectId })) return;
    this.pickProject(projectId, this.pickedProjectId === projectId ? this.projectKept : false);
    this.whenAttached(() => {
      if (this.snapshot.mode !== "review" || this.snapshot.shownProjectId !== projectId) this.applyTemplate("review");
      this.open({ kind: "vaultview", projectId });
    });
  }

  /**
   * KAI-241 (the maintainer, 2026-12-16): the user picked the project in the rail. Review shows its main
   * branch, worktree and docs, at once when it is up, else when it next opens; any agent or task
   * pick ends that.
   */
  selectProject(projectId: string): void {
    if (projectId === "") return;
    this.pickProject(projectId, true);
    this.whenAttached(() => {
      if (this.pickedProjectId === projectId && this.snapshot.mode === "review" && this.snapshot.shownProjectId !== projectId) this.applyTemplate("review");
    });
  }

  /** KAI-241: opens Review on the project's main branch (a pick in the title's search). */
  openProject(projectId: string): void {
    if (projectId === "") return;
    this.pickProject(projectId, true);
    this.whenAttached(() => {
      if (this.snapshot.mode !== "review" || this.snapshot.shownProjectId !== projectId) this.applyTemplate("review");
      const branch = panelSpec({ kind: "branch", projectId }).id;
      if (this.surface?.panels().some((p) => p.id === branch) === true) this.surface.focusPanel(branch);
    });
  }

  /**
   * KAI-241: the rail shows this project (its list loaded, or the project changed). A Review with
   * nothing to show gets the project's view, and one already showing the project the rail left
   * follows it. Any other layout stays.
   */
  projectShown(projectId: string | null): void {
    if (projectId === null) return; // A project switch passes through a loading list.
    const left = this.railProjectId;
    this.railProjectId = projectId;
    this.whenAttached(() => {
      const { mode, shownAgentId, shownTaskId, shownProjectId } = this.snapshot;
      if (mode !== "review") return;
      if (shownProjectId !== null) {
        if (left === null || shownProjectId !== left || shownProjectId === projectId) return;
        this.pickProject(projectId, this.projectKept);
        this.applyTemplate("review");
        return;
      }
      const empty = modeTemplate("review", { agentId: null, taskId: null }).map((p) => p.spec.id);
      const open = this.surface!.panels();
      if (shownAgentId === null && shownTaskId === null && open.length === empty.length && open.every((p) => empty.includes(p.id))) this.applyTemplate("review");
    });
  }

  private pickProject(projectId: string, keep: boolean): void {
    this.pickedTaskId = null;
    this.pickedProjectId = projectId;
    this.projectKept = keep;
  }

  /** Opens the editor. Markdown (KAI-181) opens its one panel, or switches the open one, to Live Preview. */
  openEditor(root: FileRoot, path: string, title?: string): void {
    if (isMarkdownPath(path)) {
      const params: PanelParams = { kind: "document", root, path };
      if (parseParams("document", params) !== null) requestEditorView(root, path, "live");
      this.open(params, title);
      return;
    }
    // KAI-174: Edit on a dropped page opens it in Design, not in the running preview.
    if (root.kind === "dropped" && isMockupPath(path)) requestEditorView(root, path, "design");
    this.open({ kind: "editor", root, path }, title);
  }

  openFiles(root: FileRoot, title?: string): void {
    this.open({ kind: "files", root }, title);
  }

  openEvidence(taskId: string, title?: string): void {
    this.open({ kind: "evidence", taskId }, title);
  }

  /** KAI-115: a task's M7 artifact library. */
  openLibrary(taskId: string, title?: string): void {
    this.open({ kind: "library", taskId }, title);
  }

  /**
   * KAI-110 lane 4: the full-screen Process view. It opens (or comes to the
   * front) maximized over the grid; the layout keeps it, so it restores.
   */
  openDevelopment(): void {
    this.open({ kind: "development" });
    this.whenAttached(() => this.surface?.maximizePanel?.(panelSpec({ kind: "development" }).id));
  }

  /** KAI-110 lane 4: maximizes the panel, or restores the grid when it already is (the Process view's toggle). */
  toggleMaximized(id: string): void {
    this.whenAttached(() => {
      const surface = this.surface;
      if (surface === null || !surface.panels().some((p) => p.id === id)) return;
      if (surface.isMaximized?.(id) === true) surface.exitMaximized?.();
      else surface.maximizePanel?.(id);
    });
  }

  isMaximized(id: string): boolean {
    return this.surface?.isMaximized?.(id) === true;
  }

  /** KAI-110 lane 4: a bundled planning guideline, read-only. */
  openGuideline(name: string): void {
    this.open({ kind: "guideline", name });
  }

  /** KAI-110 lane 4: the selected project's task dependency map. */
  openProjectMap(): void {
    this.open({ kind: "projectmap" });
  }

  /** KAI-091 lane 9: an agent worktree's changed files. */
  openChanges(agentId: string, title?: string): void {
    if (!this.valid({ kind: "changes", agentId })) return;
    this.pickedTaskId = null;
    this.whenAttached(() => {
      const open = this.surface!.panels();
      // KAI-122 lane D: "Review changes" is a pick. From Supervise, the Review template the open
      // switches to is built for this agent; in Review, a different agent retargets the mode.
      if (this.snapshot.mode === "supervise") this.setFocusAgent(agentId);
      else if (this.inProjectLayout()) {
        // KAI-183: from the project layout, Review rebuilds for this agent.
        this.setFocusAgent(agentId);
        this.applyTemplate("review");
        return;
      } else if (this.snapshot.mode === "review" && retargetsTo(open, "review", agentId)) {
        this.retarget(agentId);
        return;
      }
      this.open({ kind: "changes", agentId }, title);
    });
  }

  /** KAI-091 lane 9: one changed file, base against work. */
  openDiff(agentId: string, path: string, oldPath: string | null = null, title?: string): void {
    this.open({ kind: "diff", agentId, path, oldPath }, title);
  }

  /** KAI-221: turns Review's "Edit files" toggle on or off. Open panels stay as they are. */
  setReviewEdit(on: boolean): void {
    if (this.snapshot.reviewEdit === on) return;
    this.patch({ reviewEdit: on });
    try { this.opts.storage?.setItem(reviewEditStorageKey(this.opts.windowId), on ? "1" : "0"); } catch { /* A preference only. */ }
  }

  /**
   * KAI-221: opens an agent's worktree file editable, with its changed lines marked, and turns
   * Review's "Edit files" toggle on. An open diff of the file gives its tab to the editor.
   */
  editFile(agentId: string, path: string): void {
    const params = editParams(agentId, path);
    if (!this.valid(params)) return;
    this.setReviewEdit(true);
    this.whenAttached(() => {
      if (this.replaceDiff(agentId, path, params)) return;
      this.open(params, undefined, true);
    });
  }

  /** KAI-221: the "Edit files" toggle turned on: every open diff of the agent but `except` (deleted files) becomes its editor. */
  editFiles(agentId: string, except: readonly string[] = []): void {
    this.setReviewEdit(true);
    this.whenAttached(() => {
      const skip = new Set(except);
      for (const panel of this.surface!.panels()) {
        const p = panel.params;
        if (p.kind !== "diff" || p.agentId !== agentId || skip.has(p.path)) continue;
        const params = editParams(agentId, p.path);
        if (this.valid(params)) this.replaceDiff(agentId, p.path, params, false);
      }
    });
  }

  /** Switching modes applies the mode's template; manual changes last until then. */
  setMode(mode: WorkMode): void {
    // KAI-183: the project layout lasts while Review is up; returning to Review later builds it for the task.
    // KAI-241: a project the user picked itself (not one of its files) stays picked.
    if (mode !== "review" && !this.projectKept) this.pickedProjectId = null;
    this.whenAttached(() => {
      // KAI-122 lane F: the Review button while in Review keeps the layout and brings the plan forward.
      if (mode === this.snapshot.mode) {
        // KAI-298: in the project view, the project's central plan comes forward instead.
        if (mode === "review" && this.snapshot.shownProjectId !== null) this.revealProjectPlan(this.snapshot.shownProjectId);
        else if (mode === "review") this.revealPlan(this.snapshot.shownAgentId, this.snapshot.shownAgentId === null ? this.snapshot.shownTaskId : null);
        return;
      }
      this.applyTemplate(mode);
    });
  }

  /**
   * KAI-304: shows or hides Prototype's worktree tree. Hidden, the tree stays open in the layout, so
   * the mode still knows its agent. A tree whose tab was closed comes back at the left edge.
   */
  toggleWorktree(): void {
    this.whenAttached(() => {
      if (this.snapshot.mode !== "prototype" || this.snapshot.worktreeToggleAt === null) return;
      const surface = this.surface!;
      this.treeWanted = !this.snapshot.worktreeOpen;
      this.beginApply();
      try {
        if (this.treeWanted && this.worktreePanel() === undefined) {
          const tree = modeTemplate("prototype", this.context()).find((p) => p.spec.params.kind === "files");
          if (tree !== undefined) surface.addPanel(tree.spec, { direction: "left" });
        }
        this.showWorktree();
      } finally {
        this.endApply();
      }
      this.writer.cancel();
      this.persist();
      this.refreshSelection();
    });
  }

  /** Prototype's worktree tree, on screen or hidden. */
  private worktreePanel(): { id: string; group?: string } | undefined {
    return hierarchyPanel(this.surface?.panels() ?? [], "prototype");
  }

  /** Puts the tree on screen at its compact width, or hides it and moves the focus off it. */
  private showWorktree(): void {
    const surface = this.surface;
    const tree = this.worktreePanel();
    if (surface === null || tree === undefined) return;
    const beside = surface.panels().filter((p) => p.id !== tree.id && (p.group === undefined || p.group !== tree.group));
    if (beside.length === 0) this.treeWanted = true; // The only view never hides.
    surface.setGroupVisible?.(tree.id, this.treeWanted);
    const center = beside.find((p) => p.kind === "placeholder") ?? beside[0];
    if (center === undefined) return;
    if (this.treeWanted) { surface.fitBeside?.(tree.id, center.id, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE); return; }
    const active = surface.activePanelId();
    if (active === null || !beside.some((p) => p.id === active)) surface.focusPanel(center.id);
  }

  /** The user closed every view beside a hidden tree: show the tree rather than an empty workbench. */
  private keepSomethingShown(): void {
    if (this.snapshot.mode !== "prototype" || this.treeWanted) return;
    const tree = this.worktreePanel();
    if (tree === undefined) return;
    const panels = this.surface?.panels() ?? [];
    if (panels.every((p) => p.id === tree.id || (p.group !== undefined && p.group === tree.group))) this.showWorktree();
  }

  /** Re-applies the current mode's template, discarding manual changes; Supervise also returns to the tasks level with automatic pane layouts. */
  resetLayout(): void {
    this.whenAttached(() => {
      this.applyTemplate(this.snapshot.mode);
      if (this.snapshot.mode === "supervise") {
        this.setNav(SUPERVISE_HOME);
        this.superviseLayouts.clear();
      }
    });
  }

  // KAI-107 Supervise multiplexer navigation (user actions only) ------------

  /** Shows one task's agents side by side. */
  superviseOpenTask(taskId: string): void {
    if (taskId === "") return;
    this.setNav({ taskId, page: 0, reveal: null });
  }

  /** KAI-175: one agent's pane fills the multiplexer, as if its task had only that agent. */
  superviseZoom(agentId: string): void {
    if (agentId === "" || this.snapshot.supervise.taskId === null || this.snapshot.superviseZoom === agentId) return;
    this.patch({ superviseZoom: agentId });
  }

  /** KAI-175: every agent's pane again (the zoomed agent left, or the user restored the grid). */
  superviseUnzoom(): void {
    this.patch({ superviseZoom: null });
  }

  /**
   * Back: from a zoomed pane to the task's agents (the page the user left), else
   * to every task's lead agent, on the page holding the task just left.
   */
  superviseBack(): void {
    if (this.snapshot.superviseZoom !== null) {
      this.superviseUnzoom();
      return;
    }
    this.setNav({ taskId: null, page: 0, reveal: this.snapshot.supervise.taskId });
  }

  /** Picks a tab: a page of up to six tiles at the current level. */
  supervisePage(page: number): void {
    if (!Number.isInteger(page) || page < 0) return;
    if (this.snapshot.superviseSearch.query.trim() !== "") {
      this.patch({ superviseSearch: { ...this.snapshot.superviseSearch, page } });
      return;
    }
    this.setNav({ ...this.snapshot.supervise, page, reveal: null });
  }

  /** Typing starts at the first match; clearing restores the original page and layout. */
  superviseQuery(query: string): void {
    if (query === this.snapshot.superviseSearch.query) return;
    this.navEpoch += 1;
    this.patch({ superviseSearch: { query, page: 0 }, superviseZoom: null });
  }

  /** Fix a clamped result page so later agent activity cannot move it back. */
  superviseSearchSettle(from: SuperviseSearch, page: number): void {
    if (this.snapshot.superviseSearch !== from || from.page === page) return;
    this.patch({ superviseSearch: { ...from, page } });
  }

  /** The user focused or clicked a tile: that agent becomes the focus agent. */
  superviseFocusAgent(agentId: string): void {
    if (agentId === "") return;
    this.setFocusAgent(agentId);
    this.patch({ pickSeq: this.snapshot.pickSeq + 1 });
    this.refreshSelection();
  }

  /**
   * KAI-121: the user selected a task card in the rail. Its agent becomes the
   * focus agent (the multiplexer's blue highlight) and the multiplexer shows
   * it at the level the user is on: the task's tile at the tasks level, else
   * that task's agents. No panel or terminal takes keyboard focus. Ignored
   * while no multiplexer is open.
   */
  /**
   * KAI-179: the user selected a task card in the rail; `agentId` is the agent to highlight, null
   * when the task has none to highlight. A task with an agent goes to superviseSelectTask. When the
   * focus agent already belongs to the task nothing changes. A task with no agent is remembered, so
   * Review builds for it rather than for the last focused agent's task (which showed another task's
   * context); while Review is up it retargets to the task at once.
   */
  selectTask(taskId: string, agentId: string | null): void {
    if (taskId === "") return;
    // KAI-183: a task pick ends the project layout; Review rebuilds for the task (or its agent).
    this.pickedProjectId = null;
    if (this.inProjectLayout()) {
      if (agentId !== null) { this.openAgent(agentId); return; }
      this.pickedTaskId = taskId;
      this.whenAttached(() => this.applyTemplate("review"));
      return;
    }
    if (agentId !== null) {
      this.pickedTaskId = null;
      this.superviseSelectTask(taskId, agentId);
      return;
    }
    const focus = this.snapshot.focusAgentId;
    if (focus !== null && (this.opts.taskForAgent(focus) ?? this.knownTasks.get(focus)) === taskId) {
      this.pickedTaskId = null;
      return;
    }
    if (this.pickedTaskId === taskId && this.snapshot.shownTaskId === taskId) return;
    this.pickedTaskId = taskId;
    this.whenAttached(() => {
      if (this.pickedTaskId === taskId && this.snapshot.mode === "review") this.retarget(null);
    });
  }

  superviseSelectTask(taskId: string, agentId: string): void {
    if (taskId === "" || agentId === "") return;
    // Without a multiplexer there is no tile to highlight; the next template keeps its agent.
    if (this.surface?.panels().some((p) => p.kind === "multiplexer") !== true) return;
    this.knownTasks.set(agentId, taskId);
    this.setFocusAgent(agentId);
    const nav = this.snapshot.supervise;
    this.setNav(nav.taskId === null ? { taskId: null, page: nav.page, reveal: taskId } : { taskId, page: 0, reveal: agentId });
    this.refreshSelection();
  }

  /**
   * The multiplexer aligns the state with what it shows (supervise/model.ts
   * settleNav). Not a navigation: it never cancels a pending task lookup, and
   * it applies only if the state is still the one the screen was drawn from.
   */
  superviseSettle(from: SuperviseNav, to: SuperviseNav): void {
    if (this.snapshot.supervise !== from) return;
    this.writeNav(to);
  }

  /** The agents whose tiles are on screen; the rail highlights the focus agent only when it is one. */
  superviseShown(agentIds: readonly string[]): void {
    this.shown = new Set(agentIds);
    this.refreshSelection();
  }

  /** Detaches a view: the panel closes, its session keeps running. */
  closePanel(id: string): void {
    this.whenAttached(() => this.surface?.closePanel(id));
  }

  setTitle(id: string, title: string): void {
    this.whenAttached(() => this.surface?.setTitle(id, title));
  }

  /** Lane 10 addition: the open panels, for the command palette (empty before attach). */
  openPanels(): { id: string; kind: PanelKind; params: PanelParams }[] {
    return this.surface?.panels() ?? [];
  }

  /** Lane 10 addition: brings an open panel to the front (a palette pick, a user action). */
  focusPanel(id: string): void {
    this.whenAttached(() => {
      const surface = this.surface;
      if (surface !== null && surface.panels().some((p) => p.id === id)) surface.focusPanel(id);
    });
  }

  // Internals ---------------------------------------------------------------

  /**
   * Shows an agent in the multiplexer: at the tasks level its tile, inside a task its task's
   * agents, on its page. There a just launched agent may not be in the list yet; its task is
   * then looked up, and the result applies unless the user navigated in the meantime.
   */
  private revealInMultiplexer(agentId: string): void {
    this.setFocusAgent(agentId);
    const taskId = this.opts.taskForAgent(agentId) ?? this.knownTasks.get(agentId) ?? null;
    if (taskId !== null) this.knownTasks.set(agentId, taskId);
    const nav = this.snapshot.supervise;
    if (nav.taskId === null) {
      // At the tasks level every task stays in view (All with agents across projects): the agent's
      // tile page is revealed, and a non-lead agent opens its task (supervise/model.ts superviseScreen).
      this.setNav({ taskId: null, page: nav.page, reveal: agentId });
    } else if (taskId !== null) {
      this.setNav({ taskId, page: 0, reveal: agentId });
    } else if (this.opts.resolveTask !== undefined) {
      const epoch = this.navEpoch;
      void this.opts.resolveTask(agentId).then((resolved) => {
        if (resolved === null) return;
        this.knownTasks.set(agentId, resolved);
        if (epoch === this.navEpoch && this.snapshot.focusAgentId === agentId) this.setNav({ taskId: resolved, page: 0, reveal: agentId });
      }).catch(() => { /* The multiplexer stays where it was. */ });
    }
    this.surface?.focusPanel(panelSpec({ kind: "multiplexer" }).id);
    this.refreshSelection();
  }

  private setNav(nav: SuperviseNav): void {
    this.navEpoch += 1;
    // KAI-136: explicit navigation leaves search; KAI-175: and a zoomed pane.
    if (this.snapshot.superviseSearch.query !== "") this.patch({ superviseSearch: { query: "", page: 0 } });
    if (this.snapshot.superviseZoom !== null) this.patch({ superviseZoom: null });
    this.writeNav(nav);
  }

  private writeNav(nav: SuperviseNav): void {
    this.patch({ supervise: nav });
    try {
      this.opts.storage?.setItem(superviseStorageKey(this.opts.windowId), serializeSuperviseNav(nav));
    } catch {
      // A lost place only means the multiplexer opens at the tasks level next launch.
    }
  }

  private whenAttached(run: () => void): void {
    if (this.surface === null) this.pending.push(run);
    else run();
  }

  /**
   * Refuses a resource the layout validator would refuse (traversal, .git,
   * backslashes, a non-Markdown document). Review of 260f463: an unvalidated
   * path made a panel the host filtered out, so the next open threw.
   */
  private valid(params: PanelParams): boolean {
    const ok = parseParams(params.kind, params) !== null;
    if (!ok) this.note(`refused to open an invalid ${params.kind} resource: ${JSON.stringify(params)}`);
    return ok;
  }

  /**
   * KAI-221: puts the file's editable panel where its diff is (the same tab position) and closes
   * the diff. False when no diff of the file is open. `focus` brings the panel to the front.
   */
  private replaceDiff(agentId: string, path: string, params: PanelParams, focus = true): boolean {
    const surface = this.surface!;
    const diffId = panelSpec({ kind: "diff", agentId, path, oldPath: null }).id;
    const open = surface.panels();
    if (!open.some((p) => p.id === diffId)) return false;
    const spec = panelSpec(params);
    if (!open.some((p) => p.id === spec.id)) surface.addPanel(spec, { referenceId: diffId, direction: "within", inPlace: true });
    surface.closePanel(diffId);
    if (focus) surface.focusPanel(spec.id);
    return true;
  }

  /** `keepReview` (KAI-221): a worktree mockup edited from Review stays in Review rather than switching to Prototype. */
  private open(params: PanelParams, title?: string, keepReview = false): void {
    if (!this.valid(params)) return;
    this.whenAttached(() => {
      const surface = this.surface!;
      // KAI-123 (the maintainer, 2026-12-03): Supervise shows agents only. Documents,
      // files, and every other view switch the workbench to Review first —
      // mockups (HTML files) switch to Prototype instead, where they belong.
      // From Prototype the reverse holds: only HTML files stay; anything else
      // opens in Review, so a tree click never hides under the canvas.
      // KAI-122 lane H: HTML opened in the editor, or from an agent's workspace, is a mockup; HTML
      // viewed from a task or project folder (evidence, reports) stays in Review's file column
      // with Rendered | Source (panels.ts documentParams decides which it is).
      // KAI-174: a dropped file opens in the mode it was dropped on (Review or Prototype).
      const dropped = (params.kind === "editor" || params.kind === "document") && params.root.kind === "dropped";
      const mockup = (params.kind === "editor" || (params.kind === "document" && params.root.kind === "workspace")) && prototypeKeepsFile(params.path);
      if (this.snapshot.mode === "supervise" && !SUPERVISE_KINDS.has(params.kind)) this.applyTemplate(mockup ? "prototype" : "review");
      else if (!dropped && this.snapshot.mode === "prototype" && (params.kind === "document" || params.kind === "editor") && !mockup) this.applyTemplate("review");
      else if (!dropped && this.snapshot.mode === "review" && mockup && !keepReview) this.applyTemplate("prototype");
      const spec = panelSpec(params, title);
      const open = surface.panels();
      if (open.some((p) => p.id === spec.id)) {
        surface.focusPanel(spec.id);
        if (title !== undefined && title.trim() !== "") surface.setTitle(spec.id, spec.title);
        this.revealWorktreeGroup(spec.id);
        return;
      }
      const welcome = open.find((p) => p.kind === "welcome");
      const others = open.filter((p) => p.kind !== "welcome");
      const position: Position | undefined = others.length > 0
        ? placementFor(params.kind, others, surface.activePanelId(), this.snapshot.mode)
        : welcome !== undefined ? { referenceId: welcome.id, direction: "within" } : undefined;
      surface.addPanel(spec, position);
      // The welcome panel only explains an empty workbench; real content replaces it.
      if (welcome !== undefined && params.kind !== "welcome") surface.closePanel(welcome.id);
      surface.focusPanel(spec.id);
      this.focusFileColumn(params.kind, spec.id, others, position);
      this.revealWorktreeGroup(spec.id);
    });
  }

  /** KAI-304: a view opened as a tab beside Prototype's hidden worktree tree brings that column back. */
  private revealWorktreeGroup(id: string): void {
    if (this.snapshot.mode !== "prototype" || this.treeWanted) return;
    const tree = this.worktreePanel();
    const opened = this.surface?.panels().find((p) => p.id === id);
    if (tree === undefined || opened === undefined || (opened.id !== tree.id && (opened.group === undefined || opened.group !== tree.group))) return;
    this.treeWanted = true;
    this.showWorktree();
    this.refreshSelection();
  }

  /**
   * KAI-118, KAI-122 lane B: a file column created beside the mode's hierarchy (Review's Changes
   * list, Prototype's workspace tree) takes most of the workbench, and the hierarchy narrows.
   * Every time the column is (re)created: the first file view, again after the user closed every
   * file, after a reset or a restored layout. A tab added to an existing column leaves the user's
   * sizes alone.
   */
  private focusFileColumn(kind: PanelKind, id: string, before: { id: string; kind: PanelKind; group?: string }[], position: Position | undefined): void {
    const surface = this.surface;
    if (surface?.fitBeside === undefined || !FILE_KINDS.has(kind)) return;
    const hierarchy = hierarchyPanel(before, this.snapshot.mode);
    if (hierarchy === undefined) return;
    const group = surface.panels().find((p) => p.id === id)?.group;
    const created = group !== undefined
      ? group !== hierarchy.group && !before.some((p) => p.group === group && FILE_KINDS.has(p.kind))
      // Without groups: only a new column right of the hierarchy counts as created.
      : position !== undefined && "referenceId" in position && position.direction === "right" && position.referenceId === hierarchy.id;
    if (created) surface.fitBeside(hierarchy.id, id, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE);
  }

  /**
   * KAI-122 lane D: points Review or Prototype at another agent in place. Each template panel
   * (hierarchy, Review's Worktree tab, evidence, agent terminal) is swapped for the new agent's in
   * the same Dockview group and tab position, so the user's column sizes and tab order stay; Review's
   * left group shows Changes again. Diffs, files, and documents of another agent or task
   * close (the file column with them, so the next file refits at the lane B sizes); project-wide
   * views stay. Template panels with no counterpart open are added; a task the list does not know
   * yet fills in once it resolves.
   */
  private retarget(agentId: string | null): void {
    const surface = this.surface;
    if (surface === null) return;
    const mode = this.snapshot.mode;
    // KAI-179: null retargets Review to the picked agentless task (context() answers it).
    if (agentId !== null) this.setFocusAgent(agentId);
    const ctx = this.context();
    const template = modeTemplate(mode, ctx);
    const wanted = new Set(template.map((p) => p.spec.id));
    const slots = new Map<string, Placement>();
    for (const placement of template) {
      const slot = templateSlot(placement.spec.params, mode);
      if (slot !== null && !slots.has(slot)) slots.set(slot, placement);
    }
    const isOpen = (id: string) => surface.panels().some((p) => p.id === id);
    let hierarchyAdded = false;
    this.beginApply();
    try {
      for (const panel of surface.panels()) {
        if (wanted.has(panel.id)) continue;
        const slot = templateSlot(panel.params, mode);
        const target = slot === null ? undefined : slots.get(slot);
        if (target !== undefined && !isOpen(target.spec.id)) {
          surface.addPanel(target.spec, { referenceId: panel.id, direction: "within", inPlace: true });
          surface.closePanel(panel.id);
        } else if (slot !== null || panel.kind === "welcome" || boundElsewhere(panel.params, agentId, ctx.taskId)) {
          surface.closePanel(panel.id);
        }
      }
      for (const { spec, position } of template) {
        if (isOpen(spec.id)) continue;
        const open = surface.panels();
        const anchored = position !== undefined && (!("referenceId" in position) || open.some((p) => p.id === position.referenceId));
        const hierarchy = templateSlot(spec.params, mode) === "hierarchy";
        // KAI-122 lane E: a Changes list the user closed comes back as a tab beside Review's other tabs.
        const mate = hierarchy && mode === "review" ? hierarchyPanel(open, mode) : undefined;
        surface.addPanel(spec, anchored ? position : open.length === 0 ? undefined
          : mate !== undefined ? { referenceId: mate.id, direction: "within" }
          : hierarchy ? { direction: "left" } : placementFor(spec.params.kind, open, surface.activePanelId(), mode));
        if (hierarchy) hierarchyAdded = true;
      }
      // Prototype: a workspace tree added fresh starts compact beside the canvas, as the template does.
      const focus = hierarchyAdded ? templateFocus(mode, template) : null;
      if (focus !== null) surface.fitBeside?.(focus.list, focus.center, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE);
      // The hierarchy fronts its group (Review: Changes before Worktree and Evidence), then the new terminal takes focus.
      const front = template.find((p) => templateSlot(p.spec.params, mode) === "hierarchy");
      const terminal = template.find((p) => p.spec.params.kind === "agent") ?? template[0];
      if (front !== undefined && front !== terminal && isOpen(front.spec.id)) surface.focusPanel(front.spec.id);
      if (terminal !== undefined && isOpen(terminal.spec.id)) surface.focusPanel(terminal.spec.id);
      if (mode === "prototype" && !this.treeWanted) this.showWorktree(); // KAI-304: a hidden tree stays hidden.
    } finally {
      this.endApply();
    }
    if (agentId !== null) this.setFocusAgent(agentId);
    this.writer.cancel();
    this.persist();
    this.refreshSelection();
    if (agentId !== null && ctx.taskId === null && templateUsesTask(mode)) this.completeTemplate(mode, agentId);
    if (mode === "review") this.revealPlan(agentId, ctx.taskId);
  }

  /**
   * KAI-122 lane F (the maintainer, 2026-12-04): entering Review (its template applied by any path, an
   * agent pick that retargets it, the Review button while in Review) opens the shown task's plan.md
   * rendered in the file column between the tab group and the terminal, or focuses it when it is
   * open; it is never opened twice. The lookup runs after the mode is up and never blocks it. A task
   * without a plan, no task, or a failed lookup opens nothing and reports nothing. The result
   * applies only while Review still shows this agent and no newer entry superseded it; a panel the
   * user made active meanwhile keeps the front, and the plan joins as a background tab.
   */
  private revealPlan(agentId: string | null, taskId: string | null): void {
    const exists = this.opts.planExists;
    const surface = this.surface;
    // KAI-179: an agentless task Review shows (agentId null) opens its plan too.
    if (exists === undefined || surface === null || (agentId === null && taskId === null)) return;
    const epoch = ++this.planEpoch;
    const entered = surface.activePanelId();
    const current = () => epoch === this.planEpoch && this.surface === surface && this.snapshot.mode === "review" && this.snapshot.shownAgentId === agentId
      && (agentId !== null || this.snapshot.shownTaskId === taskId);
    void (async () => {
      const task = taskId ?? (agentId === null ? null : this.opts.taskForAgent(agentId) ?? this.knownTasks.get(agentId) ?? (await this.opts.resolveTask?.(agentId)) ?? null);
      if (task === null || !current()) return;
      if (!(await exists(task)) || !current()) return;
      this.placePlan(surface, documentParams({ kind: "task", task_id: task }, REVIEW_PLAN_PATH), entered);
    })().catch(() => { /* No plan opens; Review stays as it is. */ });
  }

  /**
   * KAI-298: entering Review's project view (its template applied, the Review button while it is up)
   * opens the project's central plan or master plan in the file column, by revealPlan's rules: never
   * twice, never blocking the mode, applied only while Review still shows this project and no newer
   * entry or an explicitly opened file superseded it; a panel the user made active meanwhile keeps the front.
   */
  private revealProjectPlan(projectId: string): void {
    const find = this.opts.projectPlan;
    const surface = this.surface;
    if (find === undefined || surface === null || isAppProject(projectId)) return;
    const epoch = ++this.planEpoch;
    const entered = surface.activePanelId();
    const current = () => epoch === this.planEpoch && this.surface === surface && this.snapshot.mode === "review" && this.snapshot.shownProjectId === projectId;
    void (async () => {
      const plan = await find(projectId);
      if (plan === null || !current()) return;
      const params = documentParams(plan.root, plan.path);
      if (!this.valid(params)) return;
      this.placePlan(surface, params, entered);
    })().catch(() => { /* No plan opens; the project view stays as it is. */ });
  }

  /** Opens (or fronts) a plan in Review's file column; `entered` was active when the lookup began. */
  private placePlan(surface: WorkbenchSurface, params: PanelParams, entered: string | null): void {
    const spec = panelSpec(params);
    const active = surface.activePanelId();
    const front = active === entered || active === spec.id;
    const before = surface.panels().filter((p) => p.kind !== "welcome");
    if (before.some((p) => p.id === spec.id)) {
      if (front) surface.focusPanel(spec.id);
      return;
    }
    this.beginApply();
    try {
      const position = before.length > 0 ? placementFor(params.kind, before, active, "review") : undefined;
      surface.addPanel(spec, position);
      this.focusFileColumn(params.kind, spec.id, before, position);
      surface.focusPanel(front || active === null ? spec.id : active);
    } finally {
      this.endApply();
    }
    this.writer.cancel();
    this.persist();
  }

  private context(): ModeContext {
    if (this.pickedTaskId !== null) return { agentId: null, taskId: this.pickedTaskId };
    if (this.pickedProjectId !== null) return { agentId: null, taskId: null, projectId: this.pickedProjectId };
    const agentId = this.snapshot.focusAgentId;
    const projectId = this.opts.currentProject?.() ?? null; // KAI-241: what Review shows with no task picked.
    if (agentId === null) return { agentId, taskId: null, projectId };
    const taskId = this.opts.taskForAgent(agentId) ?? this.knownTasks.get(agentId) ?? null;
    // An agent remembered from an earlier run whose task the loaded list lacks is not a picked task.
    if (taskId === null && !this.agentPicked && projectId !== null) return { agentId: null, taskId: null, projectId };
    if (taskId !== null) this.knownTasks.set(agentId, taskId);
    return { agentId, taskId };
  }

  private applyTemplate(mode: WorkMode): void {
    const surface = this.surface;
    if (surface === null) return;
    const ctx = this.context();
    this.planEpoch += 1;
    this.beginApply();
    try {
      surface.clear();
      const placements = modeTemplate(mode, ctx);
      for (const { spec, position } of placements) surface.addPanel(spec, position);
      // Prototype: the workspace tree starts compact at the left edge beside the canvas.
      const focus = templateFocus(mode, placements);
      if (focus !== null) surface.fitBeside?.(focus.list, focus.center, CHANGES_LIST_WIDTH, FILE_COLUMN_SHARE);
      const first = surface.panels()[0];
      if (first !== undefined) surface.focusPanel(first.id);
      this.treeWanted = false; // KAI-304
      if (mode === "prototype") this.showWorktree();
    } finally {
      this.endApply();
    }
    this.patch({ mode, restoreNote: null, ...this.selection(mode) });
    this.writer.cancel();
    this.persist();
    if (ctx.agentId !== null && ctx.taskId === null && templateUsesTask(mode)) this.completeTemplate(mode, ctx.agentId);
    if (mode === "review" && ctx.agentId === null && ctx.taskId === null && ctx.projectId != null) this.revealProjectPlan(ctx.projectId); // KAI-298
    else if (mode === "review") this.revealPlan(ctx.agentId, ctx.taskId);
  }

  /**
   * The list may not know the focus agent's task yet (first launch before the
   * load finishes). Resolve it and re-apply the template, unless the user
   * changed the layout or mode in the meantime.
   */
  private completeTemplate(mode: WorkMode, agentId: string): void {
    const resolve = this.opts.resolveTask;
    if (resolve === undefined) return;
    const epoch = this.manualEpoch;
    void resolve(agentId).then((taskId) => {
      if (taskId === null) return;
      this.knownTasks.set(agentId, taskId);
      if (epoch !== this.manualEpoch || this.snapshot.mode !== mode || this.snapshot.focusAgentId !== agentId || this.surface === null) return;
      this.fillTemplate(mode);
    }).catch(() => { /* The template stays without the task's panels. */ });
  }

  /** Adds the template's missing panels without rebuilding the open ones (no terminal remount). */
  private fillTemplate(mode: WorkMode): void {
    const surface = this.surface;
    if (surface === null) return;
    const open = new Set(surface.panels().map((p) => p.id));
    this.beginApply();
    try {
      for (const { spec, position } of modeTemplate(mode, this.context())) {
        if (open.has(spec.id)) continue;
        // Never steal focus: the added panel stays a background tab or split.
        const active = surface.activePanelId();
        surface.addPanel(spec, position);
        if (active !== null) surface.focusPanel(active);
        open.add(spec.id);
      }
    } finally {
      this.endApply();
    }
    this.writer.cancel();
    this.persist();
  }

  private restore(): void {
    const surface = this.surface!;
    const key = layoutStorageKey(this.opts.windowId);
    let raw: string | null = null;
    try { raw = this.opts.storage?.getItem(key) ?? null; } catch { raw = null; }
    const result = restoreLayout(raw, this.opts.windowId);
    if (result.ok) {
      this.beginApply();
      try {
        surface.fromJSON(result.layout.dockview);
        // KAI-304: a restored Prototype starts with its worktree hidden too, as a restored mode does with the queue rail.
        this.treeWanted = false;
        if (result.layout.mode === "prototype") this.showWorktree();
        this.patch({ mode: result.layout.mode, restoreNote: null, ...this.selection(result.layout.mode) });
        // KAI-179: a restored Review of an agentless task keeps building for that task.
        this.pickedTaskId = this.snapshot.shownTaskId;
        this.pickedProjectId = this.snapshot.shownProjectId; // KAI-183
        return;
      } catch (error) {
        this.note(`layout restore refused by the workbench: ${(error as Error).message}`);
      } finally {
        this.endApply();
      }
    } else if (raw !== null) {
      this.note(`layout restore fell back to the default: ${result.reason}`);
    }
    const mode = result.ok ? result.layout.mode : result.mode ?? DEFAULT_MODE;
    this.applyTemplate(mode);
    // KAI-107: replacing a pre-multiplexer Supervise layout is a planned migration, not a failure.
    if (!result.ok && result.quiet === true) return;
    if (raw !== null) this.patch({ restoreNote: result.ok ? "The saved layout could not be restored; the default layout is shown." : `The saved layout was not restored (${result.reason}); the default layout is shown.` });
  }

  /**
   * Dockview reports layout changes in a microtask, so the controller's own
   * rebuild stays marked until the microtasks queued during it have run.
   */
  private beginApply(): void {
    this.applyDepth += 1;
    this.applying = true;
  }

  private endApply(): void {
    queueMicrotask(() => {
      this.applyDepth -= 1;
      if (this.applyDepth === 0) this.applying = false;
    });
  }

  private persist(): void {
    const surface = this.surface;
    if (surface === null || this.opts.storage === null) return;
    try {
      this.opts.storage.setItem(layoutStorageKey(this.opts.windowId), serializeLayout(this.opts.windowId, this.snapshot.mode, surface.toJSON()));
    } catch {
      // Storage full or blocked: the layout resets next launch, nothing else is lost.
    }
  }

  private activeChanged(id: string | null): void {
    const panel = id === null ? undefined : this.surface?.panels().find((p) => p.id === id);
    const focusAgentId = panel?.params.kind === "agent" ? panel.params.agentId : this.snapshot.focusAgentId;
    if (focusAgentId !== this.snapshot.focusAgentId && focusAgentId !== null) { this.rememberFocus(focusAgentId); this.agentPicked = true; }
    // One patch: the badge (shownAgentId) never trails a panel the surface already shows.
    this.patch({ focusAgentId, activePanelId: id, ...this.selection(this.snapshot.mode, focusAgentId) });
  }

  /** The agent templates fill with; remembered across launches (the 1.9a preference key). */
  private setFocusAgent(agentId: string): void {
    this.pickedTaskId = null; // KAI-179: an agent pick ends an agentless task pick.
    this.pickedProjectId = null; // KAI-183: and the project layout.
    this.agentPicked = true;
    if (agentId === this.snapshot.focusAgentId) return;
    this.rememberFocus(agentId);
    this.patch({ focusAgentId: agentId });
  }

  private rememberFocus(agentId: string): void {
    try { this.opts.storage?.setItem(SELECTED_AGENT_KEY, agentId); } catch { /* A preference only. */ }
  }

  /** The rail highlights the focus agent while its panel is open or a multiplexer tile shows it. */
  private refreshSelection(): void {
    this.patch(this.selection(this.snapshot.mode));
  }

  /** The selection fields for a mode, from the panels open now; published with a mode change, not after it. */
  private selection(mode: WorkMode, focus = this.snapshot.focusAgentId): Pick<ControllerSnapshot, "selectedAgentId" | "shownAgentId" | "shownTaskId" | "shownProjectId" | "worktreeOpen" | "worktreeToggleAt"> {
    const panels = this.surface?.panels() ?? [];
    const open = focus !== null && panels.some((p) =>
      (p.params.kind === "multiplexer" && this.shown.has(focus)) || (p.params.kind === "agent" && p.params.agentId === focus));
    // KAI-122 lane D: a layout with no hierarchy (built by hand) shows only terminals: the badge names the open focus agent's.
    const hierarchy = panels.some((p) => showsAgentSlot(templateSlot(p.params, mode)));
    const shownAgentId = mode === "supervise" ? null : hierarchy ? shownAgent(panels, mode) : open ? focus : null;
    const shownTaskId = mode === "review" && shownAgentId === null ? shownTask(panels) : null;
    const shownProjectId = mode === "review" && shownAgentId === null && shownTaskId === null ? shownProject(panels) : null;
    const tree = mode === "prototype" ? this.worktreePanel() : undefined;
    const worktreeOpen = tree !== undefined && this.treeWanted;
    const beside = panels.filter((p) => p.id !== tree?.id && (p.group === undefined || p.group !== tree?.group));
    const worktreeToggleAt = mode !== "prototype" || (tree === undefined && focus === null) || beside.length === 0 ? null
      : worktreeOpen ? tree!.id : (beside.find((p) => p.kind === "placeholder") ?? beside[0]!).id;
    return { selectedAgentId: open ? focus : null, shownAgentId, shownTaskId, shownProjectId, worktreeOpen, worktreeToggleAt };
  }

  /** KAI-183: Review is showing its project layout. */
  private inProjectLayout(): boolean {
    return this.snapshot.mode === "review" && this.snapshot.shownProjectId !== null;
  }

  private note(entry: string): void {
    this.opts.onLog?.(entry);
  }

  private patch(part: Partial<ControllerSnapshot>): void {
    const next = { ...this.snapshot, ...part };
    if (Object.keys(part).every((k) => next[k as keyof ControllerSnapshot] === this.snapshot[k as keyof ControllerSnapshot])) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener(this.snapshot);
  }
}

/**
 * KAI-221: the editable panel for an agent's worktree file. Markdown opens its one panel in Source
 * view, so line numbers and change marks show; a viewer-only kind (an image, a PDF) opens its viewer.
 */
export function editParams(agentId: string, path: string): PanelParams {
  const root: FileRoot = { kind: "workspace", agent_id: agentId };
  if (isMarkdownPath(path)) {
    const params: PanelParams = { kind: "document", root, path };
    if (parseParams("document", params) !== null) requestEditorView(root, path, "source");
    return params;
  }
  return documentParams(root, path);
}
