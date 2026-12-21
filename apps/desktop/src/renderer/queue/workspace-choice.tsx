// KAI-327 (the maintainer, 2026-12-21): the Own worktree toggle of New Task and New Agent (M16
// section 5; M8 section 3.5b). It shows in the Custom and Maximal styles and starts as kairosd's own
// rule has it: on when the project has a Git repository, off when it has none. Off, the agent works
// directly in a folder: the project's checkout or its own folder, or one picked here. Only a choice
// that differs from the rule is sent, in provider_options, so an older kairosd sees nothing new.
import { useEffect, useState } from "react";
import { choosePath } from "../api/projects.js";
import type { KairosBridge } from "../bridge.js";
import { useViewPrefs } from "../shell/view-prefs.js";

/** A `project.repositories` answer: the project's checkouts here, and its folder for work without one. */
export type ProjectPlaces = { repositories: string[]; folder: string };
/** What the user changed: null and absent mean the rule decides. */
export type WorkspaceEdit = { worktree: boolean | null; folder: string | null };
export const NO_EDIT: WorkspaceEdit = { worktree: null, folder: null };

const CHOOSE = "__choose__";

export function placesOf(body: unknown): ProjectPlaces | null {
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(b["repositories"]) || typeof b["folder"] !== "string") return null;
  const repositories = (b["repositories"] as unknown[]).flatMap((r) => {
    const path = (r as Record<string, unknown> | null)?.["path"];
    return typeof path === "string" ? [path] : [];
  });
  return { repositories, folder: b["folder"] };
}

/** Whether the agent gets a worktree: the user's choice, else on exactly when the project has a repository. */
export const wantsWorktree = (places: ProjectPlaces, edit: WorkspaceEdit): boolean => edit.worktree ?? places.repositories.length > 0;

/** The folders an agent without a worktree can work in; kairosd's own choice is first. */
export function folderChoices(places: ProjectPlaces, edit: WorkspaceEdit): string[] {
  const known = places.repositories.length > 0 ? places.repositories : [places.folder];
  return edit.folder === null || known.includes(edit.folder) ? known : [...known, edit.folder];
}

/**
 * The provider_options a launch gains. On another Mac the folders here mean nothing and its project may
 * have other repositories, so only a toggle the user moved is sent.
 */
export function workspaceOptions(places: ProjectPlaces | null, edit: WorkspaceEdit, remote: boolean): { worktree?: boolean; folder?: string } {
  if (places === null) return {};
  if (remote) return edit.worktree === null ? {} : { worktree: edit.worktree };
  const byRule = places.repositories.length > 0;
  if (wantsWorktree(places, edit)) return byRule ? {} : { worktree: true };
  const folders = folderChoices(places, edit);
  const folder = edit.folder ?? folders[0]!;
  // With several checkouts kairosd would ask which one, so the shown folder is named.
  if (folder !== folders[0] || places.repositories.length > 1) return { folder };
  return byRule ? { worktree: false } : {};
}

/** One line on where the agent will work, or null while unknown (an older kairosd). */
export function workspaceNote(places: ProjectPlaces | null, edit: WorkspaceEdit): string | null {
  if (places === null) return null;
  const hasRepository = places.repositories.length > 0;
  if (wantsWorktree(places, edit)) {
    return hasRepository ? "The agent gets its own worktree." : "The agent gets its own worktree of a private repository Kairos keeps for this project.";
  }
  return hasRepository
    ? "No worktree: the agent works directly in this folder, on whatever branch is checked out, alongside anyone else using it."
    : "This project has no Git repository, so the agent works directly in the project's folder, with no worktree.";
}

export type WorkspaceChoice = {
  places: ProjectPlaces | null;
  edit: WorkspaceEdit;
  setEdit(edit: WorkspaceEdit): void;
  /** Opens the Mac's folder chooser; null where there is none (a paired phone). */
  pickFolder: (() => void) | null;
  /** The plan with the choice in its options. */
  apply<P extends { options: Record<string, unknown> }>(plan: P, remote: boolean): P;
};

export function useWorkspaceChoice(bridge: KairosBridge, projectId: string, input: { active: boolean; picker: boolean }): WorkspaceChoice {
  const [places, setPlaces] = useState<ProjectPlaces | null>(null);
  const [edit, setEdit] = useState<WorkspaceEdit>(NO_EDIT);
  // The controls show only in Custom and Maximal, so a choice made there is not sent from Minimal.
  const minimal = useViewPrefs().viewStyle === "minimal";
  const { active } = input;
  useEffect(() => {
    if (!active) return;
    let live = true;
    // A refusal is an older kairosd: the field stays hidden and the launch sends nothing.
    bridge.ksp.call("project.repositories", { project_id: projectId }).then((body) => { if (live) setPlaces(placesOf(body)); }, () => {});
    return () => { live = false; };
  }, [bridge, projectId, active]);
  const pickFolder = !input.picker ? null : () => {
    choosePath(bridge, "folder", "Choose the folder the agent works in").then((paths) => {
      if (paths[0] !== undefined) setEdit({ worktree: false, folder: paths[0] });
    }, () => {}); // Cancelled: the folder stays as it was.
  };
  const current = minimal ? NO_EDIT : edit;
  return {
    places, edit: current, setEdit, pickFolder,
    apply: (plan, remote) => ({ ...plan, options: { ...plan.options, ...workspaceOptions(places, current, remote) } }),
  };
}

/** The toggle, and with it off the folder. Minimal shows only the note (AgentLaunchFields). */
export function WorkspaceField(props: { choice: WorkspaceChoice; remote: boolean; disabled?: boolean | undefined }) {
  const { places, edit, setEdit, pickFolder } = props.choice;
  const minimal = useViewPrefs().viewStyle === "minimal";
  if (places === null || minimal) return null;
  const worktree = wantsWorktree(places, edit);
  const folders = folderChoices(places, edit);
  return (
    <>
      <label className="fq-toggle">
        <input type="checkbox" checked={worktree} onChange={(e) => setEdit({ ...edit, worktree: e.target.checked })} disabled={props.disabled} />
        <span>Own worktree</span>
      </label>
      {worktree || props.remote ? null : (
        <label className="fq-field">
          <span>Works in</span>
          <select aria-label="Works in" value={edit.folder ?? folders[0]} disabled={props.disabled}
            onChange={(e) => { if (e.target.value === CHOOSE) pickFolder?.(); else setEdit({ worktree: false, folder: e.target.value }); }}>
            {folders.map((path) => <option key={path} value={path}>{path === places.folder ? "Project folder" : path}</option>)}
            {pickFolder === null ? null : <option value={CHOOSE}>Choose folder…</option>}
          </select>
        </label>
      )}
    </>
  );
}
