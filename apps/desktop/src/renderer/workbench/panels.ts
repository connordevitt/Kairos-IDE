// M14 panel kind registry (KAI-091 Lane 4): every workbench panel is one kind
// plus a resource. The panel ID is derived from the resource, so opening a
// resource twice finds the existing panel (one panel per resource). Pure: no
// React, no Dockview, so layout validation and the controller test under node.
import { joinDisplayParts } from "@kairos/domain/format-status";
import { rootKey, type FileRoot } from "./intents.js";
// KAI-122 lane H: registers the built-in file kinds before any routing below runs.
import "../viewers/file-kinds.js";
import { isViewerPath } from "../viewers/view-registry.js";

// KAI-091 lane 9 adds "changes" (an agent worktree's changed files) and "diff" (one file, base against work).
// KAI-107 adds "multiplexer": Supervise mode's side-by-side agent terminals, one per window.
// KAI-115 adds "library": a task's M7 artifact library (M18 artifact viewer).
// KAI-110 lane 4 adds "development" (the full-screen Process view of the selected project), "guideline"
// (a bundled planning guideline, read-only) and "projectmap" (the selected project's task dependency map).
// KAI-241 adds Review's project view: "branch" (the project's main branch against origin) and "docs" (the
// project files and the repository's documentation).
// KAI-298 adds the project vault: "vault" (Review's project tab: secrets and env vars, values hidden) and
// "vaultview" (the full Vault Manager, opened in the file column beside the tab group).
export type PanelKind = "agent" | "document" | "editor" | "files" | "evidence" | "welcome" | "placeholder" | "changes" | "diff" | "multiplexer" | "library" | "development" | "guideline" | "projectmap" | "branch" | "docs" | "vault" | "vaultview";
export const PANEL_KINDS: readonly PanelKind[] = ["agent", "document", "editor", "files", "evidence", "welcome", "placeholder", "changes", "diff", "multiplexer", "library", "development", "guideline", "projectmap", "branch", "docs", "vault", "vaultview"];

/** Labeled stand-ins for surfaces that are not built yet (diff view, M19 preview). */
export type PlaceholderSlot = "diff" | "preview";

export type PanelParams =
  | { kind: "agent"; agentId: string }
  | { kind: "document"; root: FileRoot; path: string }
  | { kind: "editor"; root: FileRoot; path: string }
  | { kind: "files"; root: FileRoot }
  | { kind: "evidence"; taskId: string }
  | { kind: "welcome" }
  | { kind: "placeholder"; slot: PlaceholderSlot }
  | { kind: "changes"; agentId: string }
  /** oldPath is a rename's source, where the base text lives; null otherwise. */
  | { kind: "diff"; agentId: string; path: string; oldPath: string | null }
  | { kind: "multiplexer" }
  | { kind: "library"; taskId: string }
  | { kind: "development" }
  | { kind: "guideline"; name: string }
  | { kind: "projectmap" }
  | { kind: "branch"; projectId: string }
  | { kind: "docs"; projectId: string }
  | { kind: "vault"; projectId: string }
  | { kind: "vaultview"; projectId: string };

export type PanelSpec = { id: string; params: PanelParams; title: string };

export function isPanelKind(value: unknown): value is PanelKind {
  return typeof value === "string" && (PANEL_KINDS as readonly string[]).includes(value);
}

export function panelId(params: PanelParams): string {
  switch (params.kind) {
    case "agent": return `agent:${params.agentId}`;
    case "document": return `document:${rootKey(params.root)}:${params.path}`;
    case "editor": return `editor:${rootKey(params.root)}:${params.path}`;
    case "files": return `files:${rootKey(params.root)}`;
    case "evidence": return `evidence:${params.taskId}`;
    case "welcome": return "welcome";
    case "placeholder": return `placeholder:${params.slot}`;
    case "changes": return `changes:${params.agentId}`;
    case "diff": return `diff:${params.agentId}:${params.path}`;
    case "multiplexer": return "multiplexer";
    case "library": return `library:${params.taskId}`;
    case "development": return "development";
    case "guideline": return `guideline:${params.name}`;
    case "projectmap": return "projectmap";
    case "branch": return `branch:${params.projectId}`;
    case "docs": return `docs:${params.projectId}`;
    case "vault": return `vault:${params.projectId}`;
    case "vaultview": return `vaultview:${params.projectId}`;
  }
}

/** A bundled planning guideline file name, such as prd-guideline.md (KAI-110). */
export function isGuidelineName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 128 && /^[a-z0-9][a-z0-9-]*\.md$/.test(name);
}

export function basename(path: string): string {
  const parts = path.split("/").filter((p) => p !== "");
  return parts.length === 0 ? path : parts[parts.length - 1]!;
}

export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

export function defaultTitle(params: PanelParams): string {
  switch (params.kind) {
    case "agent": return `Agent ${shortId(params.agentId)}`;
    case "document": return basename(params.path);
    // A Markdown file can be open as viewer and editor at once; the editor tab says so.
    case "editor": return isMarkdownPath(params.path) ? `${basename(params.path)} · edit` : basename(params.path);
    case "files": return params.root.kind === "workspace" ? "Workspace files" : params.root.kind === "task" ? "Task files" : params.root.kind === "project" ? "Project files" : params.root.kind === "dropped" ? "Dropped files" : "Repository";
    case "evidence": return "Evidence";
    case "welcome": return "Welcome";
    case "placeholder": return params.slot === "diff" ? "Diff" : "Preview";
    case "changes": return "Changes";
    case "diff": return joinDisplayParts([basename(params.path), "diff"]);
    case "multiplexer": return "Agents";
    case "library": return "Library";
    case "development": return "Process (experimental)";
    case "guideline": return params.name;
    case "projectmap": return "Project map (experimental)";
    case "branch": return "Main branch";
    case "docs": return "Docs";
    case "vault": return "Vault";
    case "vaultview": return "Project Vault";
  }
}

export function panelSpec(params: PanelParams, title?: string): PanelSpec {
  return { id: panelId(params), params, title: title !== undefined && title.trim() !== "" ? title : defaultTitle(params) };
}

/** An .html or .htm file: a mockup when it lives in an agent's workspace (modes.ts prototypeKeepsFile). */
export function isMockupPath(path: string): boolean {
  return /\.html?$/i.test(path);
}

/** Markdown is the M18 document viewer's first kind (links.ts resolves Markdown links with it). */
export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdown)$/i.test(path);
}

/**
 * A file with a registered view kind (viewers/view-registry.ts: Markdown, HTML, images, PDF, and
 * any later kind) opens the document viewer (M18); every other file opens the editor (M17).
 */
export function documentParams(root: FileRoot, path: string): PanelParams {
  // An agent's HTML mockup (a workspace .html/.htm) keeps KAI-137's Prototype flow: the canvas
  // renders it and the editor holds its source. HTML elsewhere (task evidence, reports) views.
  if (root.kind === "workspace" && isMockupPath(path)) return { kind: "editor", root, path };
  return isMarkdownPath(path) || isViewerPath(path) ? { kind: "document", root, path } : { kind: "editor", root, path };
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 4_096;

/**
 * KAI-174: a dropped file's path is absolute, as the OS reported it. The Rust shell compares it
 * exactly with the paths the user dropped, so no normalization happens here.
 */
export function isDroppedPath(path: unknown): path is string {
  return nonEmpty(path) && path.startsWith("/") && !path.includes("\0");
}

/** A relative, /-separated path with no traversal; the daemon re-checks (M6 rules). */
export function isSafeRelativePath(path: unknown): path is string {
  if (!nonEmpty(path)) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("\0")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part !== ".git");
}

export function parseRoot(value: unknown): FileRoot | null {
  if (typeof value !== "object" || value === null) return null;
  const r = value as Record<string, unknown>;
  switch (r["kind"]) {
    case "workspace": return nonEmpty(r["agent_id"]) ? { kind: "workspace", agent_id: r["agent_id"] } : null;
    case "task": return nonEmpty(r["task_id"]) ? { kind: "task", task_id: r["task_id"] } : null;
    case "project": return nonEmpty(r["project_id"]) ? { kind: "project", project_id: r["project_id"] } : null;
    case "repository": return nonEmpty(r["project_id"]) ? { kind: "repository", project_id: r["project_id"] } : null;
    case "dropped": return { kind: "dropped" };
    default: return null;
  }
}

/** Validates persisted panel params for a kind; null means stale or malformed. */
export function parseParams(kind: unknown, value: unknown): PanelParams | null {
  if (!isPanelKind(kind)) return null;
  const p = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  switch (kind) {
    case "agent": return nonEmpty(p["agentId"]) ? { kind, agentId: p["agentId"] } : null;
    case "document":
    case "editor": {
      const root = parseRoot(p["root"]);
      const path = p["path"];
      // KAI-174: a dropped file restored after a restart opens and asks for the drop again.
      if (root === null || typeof path !== "string" || !(root.kind === "dropped" ? isDroppedPath(path) : isSafeRelativePath(path))) return null;
      if (kind === "document" && !isMarkdownPath(path) && !isViewerPath(path)) return null;
      return { kind, root, path };
    }
    case "files": {
      const root = parseRoot(p["root"]);
      return root === null || root.kind === "dropped" ? null : { kind, root };
    }
    case "evidence": return nonEmpty(p["taskId"]) ? { kind, taskId: p["taskId"] } : null;
    case "welcome": return { kind };
    case "placeholder": return p["slot"] === "diff" || p["slot"] === "preview" ? { kind, slot: p["slot"] } : null;
    case "changes": return nonEmpty(p["agentId"]) ? { kind, agentId: p["agentId"] } : null;
    case "diff": {
      if (!nonEmpty(p["agentId"]) || !isSafeRelativePath(p["path"])) return null;
      const oldPath = p["oldPath"] ?? null;
      if (oldPath !== null && !isSafeRelativePath(oldPath)) return null;
      return { kind, agentId: p["agentId"], path: p["path"], oldPath };
    }
    case "multiplexer": return { kind };
    case "library": return nonEmpty(p["taskId"]) ? { kind, taskId: p["taskId"] } : null;
    case "development": return { kind };
    case "guideline": return isGuidelineName(p["name"]) ? { kind, name: p["name"] } : null;
    case "projectmap": return { kind };
    case "branch":
    case "docs":
    case "vault":
    case "vaultview": return nonEmpty(p["projectId"]) ? { kind, projectId: p["projectId"] } : null;
  }
}
