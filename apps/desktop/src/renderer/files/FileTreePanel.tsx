// KAI-091 Lane 5 (M17): a lazy file tree for one root. Each expand lists one
// level (file.list depth 1); directories sort first; a filter searches the
// folders already loaded; refresh re-lists the root and every expanded
// folder. Arrow keys, Home, End, and Enter navigate. Opening a file goes
// through intents.openDocument, never directly to a panel.
// KAI-221: a workspace tree marks the agent's changed files and their folders, as VS Code does:
// a dot left of the chevron. The marks come from file.diff and reload with the tree (mount,
// Refresh, the tab showing again); they never poll.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { errorCode, errorDetails, errorMessage, listFiles, openFile, type FileEntry } from "../api/files.js";
import type { KairosBridge } from "../bridge.js";
import { listChanges } from "../review/diff-api.js";
import { uuidv7 } from "../uuid.js";
import { isMissingService } from "../viewers/service-note.js";
import { rootKey, type FileRoot, type WorkbenchIntents } from "../workbench/intents.js";
import { ChevronIcon, FileIcon, FolderIcon, LinkIcon, RefreshIcon, SearchIcon } from "./icons.js";
import { changeMarks, navigate, PINNED_PLAN, visibleRows, type ChangeMark, type DirState, type TreeRow } from "./tree-model.js";

export type FileTreePanelProps = {
  bridge: KairosBridge;
  root: FileRoot;
  intents: WorkbenchIntents;
  /** Lane 5 addition: header label. */
  title?: string;
  /** KAI-221: true while the tab shows; a hidden-then-shown workspace tree reloads its change marks. */
  visible?: boolean;
  /** KAI-241: keeps only these entries of the root folder (the Docs tab's documentation); folders inside show whole. */
  rootFilter?: (entry: FileEntry) => boolean;
  /** KAI-241: root folders that start open when they exist. */
  initialExpanded?: readonly string[];
};

/** One tree per root: a panel reused for another root starts fresh. */
export function FileTreePanel(props: FileTreePanelProps) {
  return <FileTreeFor key={rootKey(props.root)} {...props} />;
}

function FileTreeFor(props: FileTreePanelProps) {
  const { bridge, intents, title } = props;
  const [dirs, setDirs] = useState<Map<string, DirState>>(() => new Map([["", { entries: [], truncated: false, loading: true, error: null }]]));
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const live = useRef(true);
  const treeRef = useRef<HTMLDivElement | null>(null);

  // The wrapper keys this component by rootKey, so the first root is this
  // tree's root for its lifetime; a fresh literal from the host changes nothing.
  const [root] = useState(props.root);
  const [rootFilter] = useState(() => props.rootFilter);

  /** Lists one level; state changes only after file.list answers. */
  const fetchDir = useCallback((path: string): Promise<readonly FileEntry[]> => listFiles(bridge, root, path, 1).then(
    (res) => {
      const entries = path === "" && rootFilter !== undefined ? res.entries.filter(rootFilter) : res.entries;
      if (live.current) setDirs((prev) => new Map(prev).set(path, { entries, truncated: res.truncated, loading: false, error: null }));
      return entries;
    },
    (error: unknown) => {
      if (live.current) setDirs((prev) => new Map(prev).set(path, { entries: prev.get(path)?.entries ?? [], truncated: false, loading: false, error: errorMessage(error) }));
      return [];
    },
  ), [bridge, root, rootFilter]);

  /** Marks a folder loading, then lists it (user actions: expand, refresh). */
  const load = (path: string) => {
    setDirs((prev) => new Map(prev).set(path, { entries: prev.get(path)?.entries ?? [], truncated: prev.get(path)?.truncated ?? false, loading: true, error: null }));
    void fetchDir(path);
  };

  const [initialExpanded] = useState(() => props.initialExpanded ?? []);
  useEffect(() => {
    live.current = true;
    void fetchDir("").then((listed) => {
      if (!live.current) return;
      const open = initialExpanded.filter((path) => listed.some((e) => e.kind === "dir" && e.path === path));
      if (open.length === 0) return;
      setExpanded((prev) => new Set([...prev, ...open]));
      for (const path of open) void fetchDir(path);
    });
    return () => { live.current = false; };
  }, [fetchDir, initialExpanded]);

  // KAI-221: a workspace tree's change marks. A failed list leaves the tree unmarked.
  // An empty map from the start keeps the mark slot, so rows do not shift when the list answers.
  const [marks, setMarks] = useState<Map<string, ChangeMark> | undefined>(() => (root.kind === "workspace" ? new Map() : undefined));
  const marksGeneration = useRef(0);
  const loadMarks = useCallback(() => {
    if (root.kind !== "workspace") return;
    const mine = ++marksGeneration.current;
    listChanges(bridge, root.agent_id).then(
      (list) => { if (live.current && mine === marksGeneration.current) setMarks(changeMarks(list.files)); },
      () => { /* Unmarked: the Changes tab reports why. */ },
    );
  }, [bridge, root]);
  const shown = props.visible ?? true;
  const wasShown = useRef<boolean | null>(null);
  useEffect(() => {
    if (shown && wasShown.current !== true) loadMarks();
    wasShown.current = shown;
  }, [shown, loadMarks]);
  useEffect(() => () => { marksGeneration.current += 1; wasShown.current = null; }, []);

  // KAI-112: a task or project context tree opens with its central plan.
  const pinPlan = pinsPlan(root);
  const rows = useMemo(() => visibleRows(dirs, expanded, filter, pinPlan), [dirs, expanded, filter, pinPlan]);

  const expand = (path: string) => {
    setExpanded((prev) => new Set(prev).add(path));
    if (!dirs.has(path)) load(path);
  };
  const collapse = (path: string) => setExpanded((prev) => {
    const next = new Set(prev);
    next.delete(path);
    return next;
  });
  const open = (path: string, name: string) => intents.openDocument(root, path, name);

  const refresh = () => {
    // Re-list the root and expanded folders; forget folders that are collapsed so they re-list on expand.
    setDirs((prev) => new Map([...prev].filter(([path]) => path === "" || expanded.has(path))));
    load("");
    for (const path of expanded) load(path);
    loadMarks();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const step = navigate(rows, selected, event.key);
    if (step.selected === selected && step.action === null) return;
    event.preventDefault();
    setSelected(step.selected);
    const action = step.action;
    if (action?.kind === "expand") expand(action.path);
    else if (action?.kind === "collapse") collapse(action.path);
    else if (action?.kind === "open") open(action.entry.path, action.entry.name);
  };

  // Keep the selected row in view (inside the tree only; no focus change).
  useEffect(() => {
    if (selected === null) return;
    const el = treeRef.current?.querySelector(`[data-path="${CSS.escape(selected)}"]`);
    if (el instanceof HTMLElement) el.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const onRowClick = (row: Extract<TreeRow, { type: "entry" }>) => {
    setSelected(row.entry.path);
    if (row.entry.kind === "dir") (row.expanded ? collapse : expand)(row.entry.path);
    else open(row.entry.path, row.entry.name);
  };

  // KAI-338: double-clicking a file in a root-backed tree opens safe types in their native macOS app
  // via `file.open`; non-openable / executable / unknown types prompt inline with Reveal in Finder.
  const canOpenNative = root.kind !== "dropped";
  const [nativePrompt, setNativePrompt] = useState<{ path: string; name: string; message: string; busy: boolean; error: string | null } | null>(null);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const onRowDoubleClick = (row: Extract<TreeRow, { type: "entry" }>) => {
    if (!canOpenNative || row.entry.kind !== "file") return;
    setNativeError(null);
    setNativePrompt(null);
    const { path, name } = row.entry;
    void openFile(bridge, uuidv7(), { root, path }, "open").catch((error: unknown) => {
      if (!live.current) return;
      if (errorCode(error) === "E_INVALID_ARGUMENT" && errorDetails(error)["reason"] === "not_openable") {
        setNativePrompt({ path, name, message: `${name} is not auto-opened because it may be runnable or unrecognized.`, busy: false, error: null });
        return;
      }
      setNativeError(isMissingService(error) ? "Opening in the default app needs the updated Kairos service." : `Could not open ${name}: ${errorMessage(error)}`);
    });
  };
  const onRevealPrompt = () => {
    if (nativePrompt === null) return;
    const { path, name } = nativePrompt;
    setNativePrompt({ ...nativePrompt, busy: true, error: null });
    void openFile(bridge, uuidv7(), { root, path }, "reveal").then(
      () => { if (live.current) setNativePrompt(null); },
      (error: unknown) => {
        if (live.current) setNativePrompt((curr) => (curr === null ? null : { ...curr, busy: false, error: `Could not reveal ${name}: ${errorMessage(error)}` }));
      },
    );
  };

  return (
    <FileTreeView
      title={title ?? rootLabel(root)}
      rows={rows}
      pinPlan={pinPlan}
      {...(marks !== undefined ? { marks } : {})}
      selected={selected}
      filter={filter}
      treeRef={treeRef}
      canOpenNative={canOpenNative}
      nativePrompt={nativePrompt}
      nativeError={nativeError}
      onRevealPrompt={onRevealPrompt}
      onDismissPrompt={() => setNativePrompt(null)}
      onDismissError={() => setNativeError(null)}
      onFilter={setFilter}
      onRefresh={refresh}
      onRowClick={onRowClick}
      onRowDoubleClick={onRowDoubleClick}
      onKeyDown={onKeyDown}
    />
  );
}

/** Task and project context folders hold the central plan.md (KAI-112). */
export function pinsPlan(root: FileRoot): boolean {
  return root.kind === "task" || root.kind === "project";
}

export function rootLabel(root: FileRoot): string {
  switch (root.kind) {
    case "workspace": return "Worktree";
    case "task": return "Task context";
    case "project": return "Project context";
    case "repository": return "Repository";
    case "dropped": return "Dropped files";
  }
}

export type FileTreeViewProps = {
  title: string;
  rows: TreeRow[];
  /** KAI-112: mark a root-level plan.md as the tree's pinned first row. */
  pinPlan?: boolean;
  /** KAI-221: change marks by path; when set, every row gets a mark slot left of its chevron. */
  marks?: ReadonlyMap<string, ChangeMark>;
  selected: string | null;
  filter: string;
  treeRef?: Ref<HTMLDivElement>;
  onFilter: (value: string) => void;
  onRefresh: () => void;
  onRowClick: (row: Extract<TreeRow, { type: "entry" }>) => void;
  onRowDoubleClick?: (row: Extract<TreeRow, { type: "entry" }>) => void;
  onKeyDown: (event: KeyboardEvent) => void;
  /** KAI-338: true when double-clicking a file opens it in its native app (or prompts). */
  canOpenNative?: boolean;
  nativePrompt?: { path: string; name: string; message: string; busy: boolean; error: string | null } | null;
  nativeError?: string | null;
  onRevealPrompt?: () => void;
  onDismissPrompt?: () => void;
  onDismissError?: () => void;
};

const MARK_LABEL: Record<ChangeMark, string> = { modified: "Modified", added: "Added", renamed: "Renamed", deleted: "Deleted", folder: "Contains changes" };

/** The tree's markup, separate from loading so tests render it statically. */
export function FileTreeView({ title, rows, pinPlan = false, marks, selected, filter, treeRef, onFilter, onRefresh, onRowClick, onRowDoubleClick, onKeyDown, canOpenNative = false, nativePrompt = null, nativeError = null, onRevealPrompt, onDismissPrompt, onDismissError }: FileTreeViewProps) {
  const active = rows.find((r) => r.type === "entry" && r.entry.path === selected);
  const idBase = useId();
  const rowId = (path: string) => `${idBase}-${encodeURIComponent(path).replace(/%/g, "_")}`;
  return (
    <div className="files-tree-panel">
      <div className="files-tree-header">
        <span className="files-tree-title">{title}</span>
        <span className="files-spacer" />
        <button type="button" className="files-icon-button" onClick={onRefresh} title="Refresh" aria-label="Refresh"><RefreshIcon /></button>
      </div>
      <label className="files-tree-filter">
        <SearchIcon />
        <input className="files-input" type="search" placeholder="Filter loaded files" value={filter} onChange={(e) => onFilter(e.target.value)} aria-label="Filter files" />
      </label>
      {nativePrompt !== null ? (
        <div className="files-native-notice" role="alertdialog" aria-label={`Open ${nativePrompt.name}`}>
          <div className="files-native-notice-text">
            {nativePrompt.message}
            {nativePrompt.error !== null ? <div className="files-native-notice-error">{nativePrompt.error}</div> : null}
          </div>
          <div className="files-native-notice-actions">
            <button type="button" className="primary" disabled={nativePrompt.busy} onClick={() => onRevealPrompt?.()}>Reveal in Finder</button>
            <button type="button" onClick={() => onDismissPrompt?.()}>Cancel</button>
          </div>
        </div>
      ) : null}
      {nativeError !== null ? (
        <div className="files-native-notice error" role="status">
          <span className="files-native-notice-text">{nativeError}</span>
          <button type="button" onClick={() => onDismissError?.()}>Dismiss</button>
        </div>
      ) : null}
      <div
        className="files-tree"
        role="tree"
        aria-label={title}
        tabIndex={0}
        ref={treeRef}
        onKeyDown={onKeyDown}
        aria-activedescendant={active !== undefined && active.type === "entry" ? rowId(active.entry.path) : undefined}
      >
        {rows.map((row) => {
          if (row.type === "notice") {
            return <div key={row.key} className={`files-tree-notice files-tone-${row.tone}`} style={{ paddingLeft: 8 + row.depth * 14 + 18 }}>{row.text}</div>;
          }
          const { entry } = row;
          const isDir = entry.kind === "dir";
          const pinned = pinPlan && row.depth === 0 && entry.kind === "file" && entry.path === PINNED_PLAN;
          const mark = marks?.get(entry.path);
          return (
            <div
              key={entry.path}
              id={rowId(entry.path)}
              data-path={entry.path}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-selected={entry.path === selected}
              aria-expanded={isDir ? row.expanded : undefined}
              className={`files-tree-row${pinned ? " files-tree-pinned" : ""}${entry.path === selected ? " files-selected" : ""}`}
              style={{ paddingLeft: 8 + row.depth * 14 }}
              onClick={() => onRowClick(row)}
              onDoubleClick={() => onRowDoubleClick?.(row)}
              title={pinned ? "The task's central plan, which every agent receives" : !isDir && canOpenNative ? `${entry.path}\nClick to view · Double-click to open in default app` : entry.path}
            >
              {marks !== undefined ? <span className="files-tree-mark">{mark !== undefined ? <span className={`files-change-dot change-${mark}`} role="img" aria-label={MARK_LABEL[mark]} title={MARK_LABEL[mark]} /> : null}</span> : null}
              <span className="files-tree-twisty">{isDir ? <ChevronIcon open={row.expanded} /> : null}</span>
              {isDir ? <FolderIcon open={row.expanded} className="files-tree-icon files-tree-folder" /> : entry.kind === "symlink" ? <LinkIcon className="files-tree-icon" /> : <FileIcon className="files-tree-icon" />}
              <span className="files-tree-name">{entry.name}</span>
              {row.loading ? <span className="files-muted files-tree-loading">…</span> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
