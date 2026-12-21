// M14 work modes (decision B) as layout templates, plus where a newly opened
// panel lands. Pure data: the controller applies a template through the
// WorkbenchSurface; tests read templates directly.
//   Supervise (default): the agent multiplexer (KAI-107): every task's lead agent
//     side by side, drilling into one task's agents; the rail reveals agents in it.
//     Agents only (KAI-123): any other view opens in Review.
//   Review (KAI-122 lane E): one tabbed group at the left edge, Changes (lane 9; a labeled
//     placeholder without an agent) in front, then Worktree (the agent's workspace tree) and
//     Evidence; the agent terminal alone at the right edge, full height. A diff, a worktree file
//     or an evidence document opens in the file column between the two. Entering Review (lane F)
//     opens the shown task's plan.md there (focused if open; nothing when the task has none).
//     KAI-183 (the maintainer, 2026-12-14): a project document opened from Settings (a contract, the
//     project plan or data) gets Review's project layout instead: the project folder's tree at
//     the left edge as the hierarchy and the file beside it, with no task's Changes, Evidence or
//     terminal, so a selected task never frames a project file.
//     KAI-241 (the maintainer, 2026-12-16): that layout is the project view: Main branch (against origin),
//     Worktree (the primary checkout) and Docs (the project files and the repository's docs) as tabs.
//     Review also shows it when no task is picked, and when the user picks the project.
//     KAI-298 (2026-12-17): a fourth tab, Vault (the project's secrets and env vars, values hidden), and
//     its full Vault Manager opens in the file column beside the group, where the project's plan opens.
//   Prototype: workspace files at the left edge + the M19 canvas (KAI-116, in the "preview" slot).
//     KAI-304: the files start hidden (the canvas lists its own prototypes); Show worktree brings them back.
//     The canvas panel owns the agent chat: its side column is that agent's terminal
//     (canvas/AgentColumn.tsx), so the template adds no agent panel. Prototype keeps
//     only mockups: a clicked file that is not HTML switches to Review, where files open.
import { isAppProject } from "@kairos/domain/project-rules";
import type { FileRoot, WorkMode } from "./intents.js";
import { panelSpec, type PanelKind, type PanelParams, type PanelSpec } from "./panels.js";

export const DEFAULT_MODE: WorkMode = "supervise";

export const MODE_LABELS: Record<WorkMode, string> = { supervise: "Supervise", review: "Review", prototype: "Prototype" };

export type Direction = "left" | "right" | "above" | "below" | "within";
export type Position =
  /** inPlace ("within" only): the new tab takes the reference tab's place in its group, just before it. */
  | { referenceId: string; direction: Direction; inPlace?: boolean }
  | { direction: Exclude<Direction, "within"> };
export type Placement = { spec: PanelSpec; position?: Position };

/**
 * What a template fills its panels with: the agent in focus and its task. KAI-183: projectId, set
 * only without an agent or task, makes Review the project layout (the project folder's tree).
 */
export type ModeContext = { agentId: string | null; taskId: string | null; projectId?: string | null };

export function modeTemplate(mode: WorkMode, ctx: ModeContext): Placement[] {
  const out: Placement[] = [];
  const agent = ctx.agentId !== null ? panelSpec({ kind: "agent", agentId: ctx.agentId }) : null;
  switch (mode) {
    case "supervise": {
      // KAI-107: one multiplexer panel shows the agents; it explains itself
      // when no task has agents, so the user never builds a layout first.
      out.push({ spec: panelSpec({ kind: "multiplexer" }) });
      break;
    }
    case "review": {
      if (ctx.agentId === null && ctx.taskId === null && ctx.projectId != null) {
        // KAI-187's All project has no repository: its folder is the whole view.
        if (isAppProject(ctx.projectId)) {
          out.push({ spec: panelSpec({ kind: "files", root: { kind: "project", project_id: ctx.projectId } }) });
          break;
        }
        const branch = panelSpec({ kind: "branch", projectId: ctx.projectId });
        const tab: Position = { referenceId: branch.id, direction: "within" };
        out.push({ spec: branch });
        out.push({ spec: panelSpec({ kind: "files", root: { kind: "repository", project_id: ctx.projectId } }, REVIEW_WORKTREE_TITLE), position: tab });
        out.push({ spec: panelSpec({ kind: "docs", projectId: ctx.projectId }), position: tab });
        out.push({ spec: panelSpec({ kind: "vault", projectId: ctx.projectId }), position: tab }); // KAI-298
        break;
      }
      // KAI-091 lane 9: the focused (or last) agent's changed files lead. KAI-122 lane E (the maintainer,
      // 2026-12-04): its worktree and the task's evidence are tabs in the same group, and the agent
      // terminal is the only panel on the right, spanning the workbench height. Files open in a
      // column between the two (placementFor), so nothing ever splits or covers the terminal.
      const diff = ctx.agentId !== null ? panelSpec({ kind: "changes", agentId: ctx.agentId }) : panelSpec({ kind: "placeholder", slot: "diff" });
      out.push({ spec: diff });
      if (ctx.agentId !== null) {
        out.push({ spec: panelSpec({ kind: "files", root: { kind: "workspace", agent_id: ctx.agentId } }, REVIEW_WORKTREE_TITLE), position: { referenceId: diff.id, direction: "within" } });
      }
      if (ctx.taskId !== null) out.push({ spec: panelSpec({ kind: "evidence", taskId: ctx.taskId }), position: { referenceId: diff.id, direction: "within" } });
      if (agent !== null) out.push({ spec: agent, position: { direction: "right" } });
      break;
    }
    case "prototype": {
      // KAI-122 lane B: the workspace tree is the mode's hierarchy, at the left edge (where the
      // queue rail was); the canvas holds the center and talks to the agent from its own terminal column.
      const preview = panelSpec({ kind: "placeholder", slot: "preview" });
      if (ctx.agentId !== null) {
        const files = panelSpec({ kind: "files", root: { kind: "workspace", agent_id: ctx.agentId } }, REVIEW_WORKTREE_TITLE);
        out.push({ spec: files });
        out.push({ spec: preview, position: { referenceId: files.id, direction: "right" } });
      } else {
        out.push({ spec: preview });
      }
      break;
    }
  }
  return out;
}

/** KAI-122 lane E: the tab that shows the agent's workspace tree, in Review and (KAI-304) Prototype. */
export const REVIEW_WORKTREE_TITLE = "Worktree";

/**
 * KAI-122 lane E: kinds that join Review's left tab group (beside Changes) rather than a column of
 * their own: the worktree and other file trees, the evidence list, the task library.
 */
const REVIEW_TAB_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>(["files", "evidence", "library", "branch", "docs", "vault"]);

/**
 * KAI-122 lane F (the maintainer, 2026-12-04): the task document entering Review opens in the file
 * column (root {kind:"task"}), the same rendered panel the Evidence tab's plan.md row opens.
 */
export const REVIEW_PLAN_PATH = "plan.md";

/**
 * KAI-123 (the maintainer, 2026-12-03): the only panel kinds Supervise holds. Supervise
 * is agents only; opening a document or any other view switches to Review.
 */
export const SUPERVISE_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>(["multiplexer"]);

/** Whether a mode's template has panels that need the focus agent's task (Review's evidence). */
export function templateUsesTask(mode: WorkMode): boolean {
  return mode === "review";
}

/**
 * Mockups stay in Prototype: an .html or .htm file opens there (as a tab in the canvas's
 * group); every other file belongs to Review, so opening one switches modes first.
 */
export function prototypeKeepsFile(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

/** Panel groups by role: a new panel joins a panel of its own role first. */
const ROLE: Record<PanelKind, "terminal" | "content" | "aux"> = {
  agent: "terminal",
  document: "content", editor: "content", evidence: "content",
  files: "aux",
  welcome: "content", placeholder: "content",
  changes: "aux", diff: "content",
  // Terminals: outside Supervise (KAI-123), documents open beside a multiplexer, not as tabs over it.
  multiplexer: "terminal",
  library: "content", // KAI-115
  // KAI-110 lane 4: the Process view opens maximized; guidelines and the map open beside content.
  development: "content", guideline: "content", projectmap: "content",
  branch: "aux", docs: "aux", // KAI-241
  vault: "aux", vaultview: "content", // KAI-298
};

/**
 * Panels that show one file; in Review they share the column beside the Changes list. KAI-298: the
 * Vault Manager joins them, so it opens in the center column beside the project's tab group.
 */
export const FILE_KINDS: ReadonlySet<PanelKind> = new Set<PanelKind>(["diff", "document", "editor", "vaultview"]);

/**
 * The hierarchy's width (Review's Changes list, Prototype's workspace tree) once a file column
 * opens beside it, so the file gets the room. KAI-122 lane B: 240 still shows a path's file name
 * and its folder.
 */
export const CHANGES_LIST_WIDTH = 240;
/**
 * The least share of the workbench width that file column gets; the right column (evidence and
 * agent terminal) gives it up, down to Dockview's minimum. KAI-122 lane B: 0.55 (KAI-118) left
 * the file about 520 px of a 940 px workbench.
 */
export const FILE_COLUMN_SHARE = 0.65;

/** An open panel as placement sees it; `group` is its Dockview group when the surface knows it. */
export type OpenPanel = { id: string; kind: PanelKind; group?: string };

/**
 * The mode's file hierarchy, which file views open beside: a Changes list in any mode (Review),
 * and in Prototype the workspace tree. KAI-122 lane E: in Review, any tab of the left group stands
 * in for a closed Changes list (its placeholder, the worktree, the evidence list), so files still
 * open in the column beside that group.
 */
export function hierarchyPanel(open: readonly (OpenPanel & { params?: PanelParams })[], mode?: WorkMode): OpenPanel | undefined {
  const last = <T>(xs: readonly T[], f: (x: T) => boolean) => [...xs].reverse().find(f);
  const changes = last(open, (p) => p.kind === "changes");
  if (changes !== undefined) return changes;
  if (mode === "prototype") return last(open, (p) => p.kind === "files");
  if (mode === "review") {
    return last(open, (p) => p.kind === "placeholder" && (p.params === undefined || (p.params.kind === "placeholder" && p.params.slot === "diff")))
      ?? last(open, (p) => p.kind === "branch") ?? last(open, (p) => p.kind === "docs") // KAI-241
      ?? last(open, (p) => p.kind === "vault") // KAI-298
      ?? last(open, (p) => p.kind === "files") ?? last(open, (p) => p.kind === "evidence");
  }
  return undefined;
}

/**
 * The file column: the group of the most recent file view whose group holds only file views (and
 * Prototype's canvas placeholder). A file view that shares a group with the evidence list, the
 * hierarchy, or a terminal (an older layout, a user's drag) is not the column, so it never pulls
 * new files over those panels. Without group information, the last diff, else the last file view.
 */
function fileColumn(open: readonly OpenPanel[]): OpenPanel | undefined {
  const files = [...open].reverse().filter((p) => FILE_KINDS.has(p.kind));
  if (files.every((p) => p.group === undefined)) return files.find((p) => p.kind === "diff") ?? files[0];
  const clean = (group: string | undefined) => group !== undefined && open.every((p) => p.group !== group || FILE_KINDS.has(p.kind) || p.kind === "placeholder");
  return files.find((p) => p.kind === "diff" && clean(p.group)) ?? files.find((p) => clean(p.group));
}

/**
 * KAI-122 lane D: the agent a mode's hierarchy shows, which the toolbar's task badge names and an
 * agent pick retargets: Review's Changes list (lane E: else its Worktree tab), Prototype's
 * workspace tree. Null in Supervise and while the mode shows no agent (Review's placeholder, a
 * closed list).
 */
export function shownAgent(open: readonly { kind: PanelKind; params: PanelParams }[], mode: WorkMode): string | null {
  if (mode === "supervise") return null;
  const panels = [...open].reverse();
  if (mode === "review") {
    for (const { params } of panels) if (params.kind === "changes") return params.agentId;
  }
  for (const { params } of panels) if (params.kind === "files" && params.root.kind === "workspace") return params.root.agent_id;
  return null;
}

/**
 * KAI-179: the task Review's agentless template shows: its placeholder hierarchy (no Changes list)
 * beside the task's Evidence tab. Null for any other layout.
 */
export function shownTask(open: readonly { kind: PanelKind; params: PanelParams }[]): string | null {
  if (open.some((p) => p.params.kind === "changes") || !open.some((p) => p.params.kind === "placeholder" && p.params.slot === "diff")) return null;
  for (const { params } of [...open].reverse()) if (params.kind === "evidence") return params.taskId;
  return null;
}

/**
 * KAI-183, KAI-241: the project Review's project layout shows: its Main branch, Worktree or Docs tab
 * (or a project folder's tree) with no task or agent panel beside it (no Changes list or its
 * placeholder, no agent worktree, evidence, library or terminal).
 * Null for any other layout.
 */
export function shownProject(open: readonly { kind: PanelKind; params: PanelParams }[]): string | null {
  const taskBound = (params: PanelParams) => params.kind === "changes" || params.kind === "agent" || params.kind === "evidence" || params.kind === "library"
    || params.kind === "multiplexer" || (params.kind === "placeholder" && params.slot === "diff") || (params.kind === "files" && params.root.kind !== "project" && params.root.kind !== "repository");
  if (open.some((p) => taskBound(p.params))) return null;
  for (const { params } of [...open].reverse()) {
    if (params.kind === "branch" || params.kind === "docs" || params.kind === "vault") return params.projectId;
    if (params.kind === "files" && (params.root.kind === "project" || params.root.kind === "repository")) return params.root.project_id;
  }
  return null;
}

/**
 * KAI-122 lane D: whether picking this agent retargets the mode. Review and Prototype follow a
 * pick when they show another agent's hierarchy, or when the layout is the mode's agent-less
 * template (Review's placeholder, Prototype's bare canvas). The agent already shown, and a layout
 * the user built without a hierarchy, keep their panels: the pick only opens or focuses its terminal.
 */
export function retargetsTo(open: readonly { id: string; kind: PanelKind; params: PanelParams }[], mode: WorkMode, agentId: string): boolean {
  if (mode === "supervise") return false;
  if (open.some((p) => showsAgentSlot(templateSlot(p.params, mode)))) return shownAgent(open, mode) !== agentId;
  const bare = modeTemplate(mode, { agentId: null, taskId: null }).map((p) => p.spec.id);
  return open.length === bare.length && open.every((p) => bare.includes(p.id));
}

export type TemplateSlot = "hierarchy" | "worktree" | "evidence" | "agent";

/**
 * KAI-122 lane D: the template slot a panel fills, so a retarget can swap it for the new agent's
 * panel in the same place: the hierarchy (Review's Changes list or its placeholder, Prototype's
 * workspace tree), Review's Worktree tab (lane E), the evidence list, the agent terminal. Null for
 * any other panel.
 */
export function templateSlot(params: PanelParams, mode: WorkMode): TemplateSlot | null {
  if (mode === "review" && (params.kind === "changes" || (params.kind === "placeholder" && params.slot === "diff"))) return "hierarchy";
  if (mode === "review" && params.kind === "files" && params.root.kind === "workspace") return "worktree";
  if (mode === "prototype" && params.kind === "files" && params.root.kind === "workspace") return "hierarchy";
  if (params.kind === "evidence") return "evidence";
  if (params.kind === "agent") return "agent";
  return null;
}

/** Slots that tell which agent a mode shows (or that it shows none yet: Review's placeholder). */
export function showsAgentSlot(slot: TemplateSlot | null): boolean {
  return slot === "hierarchy" || slot === "worktree";
}

/**
 * Whether a panel shows one agent's or one task's resources (its worktree, diffs, task files,
 * library) other than the given agent's and task's. A retarget closes these, so no stale diff of
 * another worktree stays beside the new list; project-wide views stay open.
 */
export function boundElsewhere(params: PanelParams, agentId: string | null, taskId: string | null): boolean {
  const root = (r: FileRoot) => (r.kind === "workspace" ? r.agent_id !== agentId : r.kind === "task" ? r.task_id !== taskId : false);
  switch (params.kind) {
    case "agent": case "changes": case "diff": return params.agentId !== agentId;
    case "evidence": case "library": return params.taskId !== taskId;
    case "branch": case "docs": return true; // KAI-241: the project view's own tabs.
    case "vault": case "vaultview": return true; // KAI-298: the project's vault and its manager.
    case "document": case "editor": case "files": return root(params.root);
    default: return false;
  }
}

/** The panels a mode's template sizes once applied: its hierarchy narrows beside its center. */
export function templateFocus(mode: WorkMode, placements: readonly Placement[]): { list: string; center: string } | null {
  if (mode !== "prototype") return null;
  const list = placements.find((p) => p.spec.params.kind === "files");
  const center = placements.find((p) => p.spec.params.kind === "placeholder");
  return list !== undefined && center !== undefined ? { list: list.spec.id, center: center.spec.id } : null;
}

/**
 * Where a newly opened panel goes: into the group of the most recent open
 * panel of the same role; otherwise beside the active panel (terminals left,
 * content right, file trees left of everything); the first panel fills the grid.
 * While a mode's hierarchy is open (Review's Changes list, Prototype's workspace
 * tree), file views share one file column beside it and nothing else takes its
 * place at the left edge.
 */
export function placementFor(kind: PanelKind, open: OpenPanel[], activeId: string | null, mode?: WorkMode): Position | undefined {
  if (open.length === 0) return undefined;
  const hierarchy = hierarchyPanel(open, mode);
  // KAI-122 lane E: Review's file trees, evidence and library are tabs beside Changes, never a
  // column or a split of their own.
  if (mode === "review" && hierarchy !== undefined && REVIEW_TAB_KINDS.has(kind)) return { referenceId: hierarchy.id, direction: "within" };
  // KAI-118, KAI-122 lane B: every file view (diff, rendered document, editor), an evidence
  // document included, shares the file column beside the hierarchy, so the open file sits next
  // to the list rather than as a tab over the evidence list.
  if (FILE_KINDS.has(kind) && hierarchy !== undefined) {
    const column = fileColumn(open);
    if (column !== undefined) return { referenceId: column.id, direction: "within" };
    // Prototype: the canvas holds the center column, so the first file opens there as a tab.
    const canvas = mode === "prototype" && hierarchy.kind === "files" ? [...open].reverse().find((p) => p.kind === "placeholder") : undefined;
    if (canvas !== undefined) return { referenceId: canvas.id, direction: "within" };
    return { referenceId: hierarchy.id, direction: "right" };
  }
  // KAI-091 lane 9: diffs share one group.
  if (kind === "diff") {
    const diff = [...open].reverse().find((p) => p.kind === "diff");
    if (diff !== undefined) return { referenceId: diff.id, direction: "within" };
  }
  const role = ROLE[kind];
  const sameRole = [...open].reverse().find((p) => ROLE[p.kind] === role && p.kind !== "welcome");
  if (sameRole !== undefined) return { referenceId: sameRole.id, direction: "within" };
  // The hierarchy keeps the left edge: a terminal with no group of its own goes to the right edge.
  if (role === "terminal" && hierarchy !== undefined) return { direction: "right" };
  const reference = activeId !== null && open.some((p) => p.id === activeId) ? activeId : open[open.length - 1]!.id;
  if (role === "terminal") return { referenceId: reference, direction: "left" };
  if (role === "aux") return { direction: "left" };
  return { referenceId: reference, direction: "right" };
}

/**
 * KAI-298: where a project's central plan or master plan is, in priority order: the project folder
 * (Kairos's own plan.md and the master plan beside it), then the repository's root plan and docs.
 */
export const PROJECT_PLAN_CANDIDATES: readonly { readonly root: "project" | "repository"; readonly paths: readonly string[] }[] = [
  { root: "project", paths: ["plan.md", "technical-design-master-plan.md", "master-plan.md"] },
  { root: "repository", paths: ["plan.md", "docs/technical-design-master-plan.md", "docs/master-plan.md"] },
];

/** One file.stat answer, as much of it as the lookup reads. */
export type PlanStat = { path: string; exists: boolean; kind?: "file" | "dir" | "symlink" | null };

/**
 * KAI-298: the first existing file among PROJECT_PLAN_CANDIDATES (one stat call per root), or null.
 * A root that cannot be read (a project with no repository) falls through to the next.
 */
export async function resolveProjectPlan(projectId: string, stat: (root: FileRoot, paths: string[]) => Promise<readonly PlanStat[]>): Promise<{ root: FileRoot; path: string } | null> {
  for (const candidate of PROJECT_PLAN_CANDIDATES) {
    const root: FileRoot = candidate.root === "project" ? { kind: "project", project_id: projectId } : { kind: "repository", project_id: projectId };
    let entries: readonly PlanStat[];
    try {
      entries = await stat(root, [...candidate.paths]);
    } catch {
      continue;
    }
    for (const path of candidate.paths) {
      const entry = entries.find((e) => e.path === path);
      if (entry?.exists === true && entry.kind !== "dir") return { root, path };
    }
  }
  return null;
}
