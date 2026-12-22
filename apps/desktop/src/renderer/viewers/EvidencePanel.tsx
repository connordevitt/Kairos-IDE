// M18 Evidence tab (KAI-091 Lane 4; sections and links KAI-122 lane G). KAI-156 lane D: the task's
// outputs/ folder leads the tab (OutputsSection.tsx), then the task folder in
// sections (viewers/evidence.ts): task documents, links, test results, reports, screenshots and
// media, scripts, other; empty sections are hidden and each shows SECTION_PAGE rows before a
// "Show more" button, so a task with hundreds of screenshots stays fast. Files and file links
// open in the file column through openDocument (Markdown, HTML, images and PDF view, everything
// else edits; KAI-122 lane H adds lazy, bounded thumbnails to image rows, evidence-thumbs.tsx). Web
// links go to the system browser through the desktop shell's openExternal; the webview itself
// never navigates. Where the shell refuses (its allowlist) or is absent, the URL is copied.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useBridge, type KairosBridge } from "../bridge.js";
import { listFiles, readFile, readWholeFile, type FileEntry } from "../api/files.js";
import { copyText } from "../remote/RemotePanel.js";
import { useWorkbenchIntents, type FileRoot, type WorkbenchIntents } from "../workbench/intents.js";
import { EvidenceThumb, thumbSource, type ThumbSource } from "./evidence-thumbs.js"; // KAI-122 lane H
import { DataFullNotice } from "./DataFullNotice.js";
import { OutputsSection } from "./OutputsSection.js"; // KAI-156 lane D
import {
  EVIDENCE_DEPTH, EVIDENCE_DIR, LINK_SOURCES, LINK_TYPE_LABELS, SECTION_PAGE, contextUnwritten, evidenceSections, formatBytes,
  type EvidenceItem, type EvidenceSection, type LinkType, type SectionId,
} from "./evidence.js";

/** Link sources larger than this are scanned on their first file.read page only. */
export const LINK_SCAN_MAX_BYTES = 1_048_576;

type State =
  | { phase: "loading" }
  | { phase: "error"; message: string }
  | { phase: "ready"; sections: EvidenceSection[]; truncated: boolean; unwritten: boolean };

const isMissing = (error: unknown): boolean => {
  const code = (error as { code?: unknown })?.code;
  return code === "E_NOT_FOUND" || code === "E_PATH_NOT_FOUND";
};

// ---------------------------------------------------------------- icons

function Icon(props: { children: ReactNode }) {
  return (
    <svg className="viewer-ev-icon" width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {props.children}
    </svg>
  );
}
const DOC = <Icon><path d="M4 1.5h5.5L12.5 4.5v10h-8.5z" /><path d="M9.5 1.5v3h3M6 8h4.5M6 10.5h4.5" /></Icon>;
const ICONS = {
  doc: DOC,
  web: <Icon><circle cx="8" cy="8" r="6" /><path d="M2 8h12M8 2c2 2 2 10 0 12M8 2c-2 2-2 10 0 12" /></Icon>,
  docs: <Icon><path d="M2 3.5c2-1 4-1 6 0v10c-2-1-4-1-6 0zM8 3.5c2-1 4-1 6 0v10c-2-1-4-1-6 0z" /></Icon>,
  pr: <Icon><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="4.5" cy="12.5" r="1.5" /><circle cx="11.5" cy="12.5" r="1.5" /><path d="M4.5 5v6M11.5 11V6.5a2 2 0 0 0-2-2H7m1.5-1.5L7 4.5 8.5 6" /></Icon>,
  commit: <Icon><circle cx="8" cy="8" r="2.5" /><path d="M1.5 8h4M10.5 8h4" /></Icon>,
  issue: <Icon><circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="1" fill="currentColor" /></Icon>,
  path: <Icon><path d="M1.5 4.5v8.5h13V5.5H8L6.5 3.5h-5z" /></Icon>,
  test: <Icon><rect x="2" y="2" width="12" height="12" rx="2.5" /><path d="M5 8.2l2 2 4-4.4" /></Icon>,
  media: <Icon><rect x="1.5" y="2.5" width="13" height="11" rx="1.5" /><circle cx="5.5" cy="6" r="1.2" /><path d="M14.5 11l-4-4-6.5 6.5" /></Icon>,
  script: <Icon><path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" /></Icon>,
} as const;
const LINK_ICON: Record<LinkType, ReactNode> = {
  pr: ICONS.pr, commit: ICONS.commit, issue: ICONS.issue, github: ICONS.pr, docs: ICONS.docs, web: ICONS.web, file: ICONS.doc, path: ICONS.path,
};
const SECTION_ICON: Record<Exclude<SectionId, "links">, ReactNode> = {
  task: ICONS.doc, tests: ICONS.test, reports: ICONS.doc, media: ICONS.media, scripts: ICONS.script, other: ICONS.doc,
};

// ---------------------------------------------------------------- list

function Row(props: { item: EvidenceItem; onOpen: (item: EvidenceItem) => void; thumbs?: ThumbSource | undefined }) {
  const item = props.item;
  if (item.kind === "link") {
    const hint = item.target.kind === "web" ? `Open in browser: ${item.url}` : item.target.kind === "path" ? `Copy path: ${item.url}` : item.url;
    return (
      <li>
        <button type="button" className={`viewer-ev-row viewer-ev-link ${item.type}`} onClick={() => props.onOpen(item)} title={`${hint}\nFrom ${item.source}`}>
          {LINK_ICON[item.type]}
          <span className="viewer-ev-link-text">
            <span className="viewer-ev-name">{item.label}</span>
            <span className="viewer-ev-meta muted">{LINK_TYPE_LABELS[item.type]} · {item.source}</span>
          </span>
        </button>
      </li>
    );
  }
  return (
    <li>
      <button type="button" className="viewer-ev-row" onClick={() => props.onOpen(item)} title={item.path}>
        {item.kind === "folder" ? ICONS.path
          : item.section === "media" && props.thumbs !== undefined
            ? <EvidenceThumb path={item.path} size={item.size} mtimeMs={item.mtimeMs} source={props.thumbs} fallback={SECTION_ICON[item.section]} />
            : SECTION_ICON[item.section]}
        <span className="viewer-ev-name">{item.label}</span>
        <span className="viewer-ev-meta muted">{item.kind === "folder" ? "deeper folder" : formatBytes(item.size)}</span>
      </button>
    </li>
  );
}

function Section(props: { section: EvidenceSection; onOpen: (item: EvidenceItem) => void; thumbs?: ThumbSource | undefined }) {
  const { section } = props;
  const [limit, setLimit] = useState(SECTION_PAGE);
  const shown = section.items.slice(0, limit);
  const more = section.items.length - shown.length;
  const rows: ReactNode[] = [];
  let folder: string | null = null;
  for (const item of shown) {
    const itemFolder = item.kind === "link" ? "" : item.folder;
    if (section.id !== "task" && section.id !== "links" && itemFolder !== folder) {
      folder = itemFolder;
      rows.push(<li key={`f:${folder}`} className="viewer-ev-folder muted">{folder === "" ? `${EVIDENCE_DIR}/` : `${EVIDENCE_DIR}/${folder}/`}</li>);
    }
    rows.push(<Row key={item.kind === "link" ? `l:${item.url}` : item.path} item={item} onOpen={props.onOpen} thumbs={props.thumbs} />);
  }
  return (
    <li className="viewer-ev-section" data-section={section.id}>
      <h3 className="viewer-ev-heading">{section.label} <span className="viewer-ev-count">{section.items.length}</span></h3>
      <ul className="viewer-ev-rows">{rows}</ul>
      {more > 0 ? (
        <button type="button" className="viewer-ev-more" onClick={() => setLimit((n) => n + SECTION_PAGE)}>
          Show {Math.min(more, SECTION_PAGE)} more ({more} not shown)
        </button>
      ) : null}
    </li>
  );
}

/** KAI-179: the empty task folder's message, naming the task (its key) when the panel knows it. */
export function emptyContextMessage(taskLabel?: string): string {
  return `No files in ${taskLabel !== undefined && taskLabel !== "" ? taskLabel : "this"} task context yet.`;
}

/** KAI-179: the note over a folder that holds only the seed files Kairos wrote at task creation. */
export function unwrittenContextMessage(taskLabel?: string): string {
  const name = taskLabel !== undefined && taskLabel !== "" ? taskLabel : "this task";
  return `Nothing is written in ${name} task context yet: plan.md is still the blank template. Add its What, Why, How, and success criteria.`;
}

/** Pure sectioned view, also used by the static preview and tests. */
export function EvidenceList(props: { sections: EvidenceSection[]; onOpen: (item: EvidenceItem) => void; thumbs?: ThumbSource; taskLabel?: string; unwritten?: boolean }) {
  if (props.sections.length === 0) return <div className="pane-empty">{emptyContextMessage(props.taskLabel)}</div>;
  if (props.unwritten === true) {
    return (
      <>
        <div className="viewer-doc-notice viewer-ev-unwritten" role="status">{unwrittenContextMessage(props.taskLabel)}</div>
        <ul className="viewer-ev-list">{props.sections.map((s) => <Section key={s.id} section={s} onOpen={props.onOpen} thumbs={props.thumbs} />)}</ul>
      </>
    );
  }
  return <ul className="viewer-ev-list">{props.sections.map((s) => <Section key={s.id} section={s} onOpen={props.onOpen} thumbs={props.thumbs} />)}</ul>;
}

// ---------------------------------------------------------------- loading

/** The link-source documents present at the task root, as text (unreadable ones are skipped). */
export async function readLinkSources(bridge: KairosBridge, root: FileRoot, rootEntries: FileEntry[]): Promise<Map<string, string>> {
  const present = LINK_SOURCES.filter((name) => rootEntries.some((e) => e.kind === "file" && e.name === name && !e.path.includes("/")));
  const texts = await Promise.all(present.map(async (name): Promise<[string, string | null]> => {
    try {
      const first = await readFile(bridge, root, name);
      if (first.text === null) return [name, null];
      if (!first.truncated || first.bytes > LINK_SCAN_MAX_BYTES) return [name, first.text];
      return [name, (await readWholeFile(bridge, root, name)).text];
    } catch {
      return [name, null];
    }
  }));
  return new Map(texts.filter((t): t is [string, string] => t[1] !== null));
}

export type OpenEvidenceDeps = {
  root: FileRoot;
  intents: Pick<WorkbenchIntents, "openDocument" | "openFiles">;
  shell: KairosBridge["shell"];
  /** Copies `text` and shows `message`. */
  copy: (text: string, message: string) => void;
};

/**
 * Where a click goes: files and file links to the file column (openDocument), a deeper folder to
 * the task's file tree, web links to the system browser (shell.openExternal; the URL is copied
 * when the shell is absent or refuses it), and paths outside the task folder to the clipboard.
 */
export function openEvidence(item: EvidenceItem, deps: OpenEvidenceDeps): void {
  if (item.kind === "folder") deps.intents.openFiles(deps.root, "Task files");
  else if (item.kind === "file") deps.intents.openDocument(deps.root, item.path);
  else if (item.target.kind === "file") deps.intents.openDocument(deps.root, item.target.path);
  else if (item.target.kind === "path") deps.copy(item.target.path, `Copied the path ${item.target.path}: it is outside the task folder.`);
  else {
    const url = item.target.url;
    const fallback = () => deps.copy(url, `Copied ${url}: Kairos could not open it in the browser.`);
    if (deps.shell === undefined) fallback();
    else void deps.shell.openExternal(url).catch(fallback);
  }
}

/** `taskLabel` (KAI-179): the task's key for the empty-context messages, when the list knows it. */
export function EvidencePanel(props: { taskId: string; visible: boolean; taskLabel?: string }) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const [state, setState] = useState<State>({ phase: "loading" });
  const [notice, setNotice] = useState<string | null>(null);
  const [refreshes, setRefreshes] = useState(0);
  const generation = useRef(0);
  const root: FileRoot = { kind: "task", task_id: props.taskId };
  // KAI-122 lane H: thumbnails on image rows, read lazily and bounded (evidence-thumbs.tsx).
  const thumbs = useMemo(() => thumbSource(bridge, { kind: "task", task_id: props.taskId }), [bridge, props.taskId]);

  const load = useCallback(() => {
    const gen = ++generation.current;
    const taskRoot: FileRoot = { kind: "task", task_id: props.taskId };
    const evidence = listFiles(bridge, taskRoot, EVIDENCE_DIR, EVIDENCE_DEPTH).catch((error: unknown) => {
      if (isMissing(error)) return { entries: [] as FileEntry[], truncated: false };
      throw error;
    });
    void (async () => {
      // KAI-179: a task whose folder was never made has no context yet, which is not an error.
      const root = listFiles(bridge, taskRoot, "", 1).catch((error: unknown) => {
        if (isMissing(error)) return { entries: [] as FileEntry[], truncated: false };
        throw error;
      });
      const [top, ev] = await Promise.all([root, evidence]);
      const documents = await readLinkSources(bridge, taskRoot, top.entries);
      if (gen !== generation.current) return;
      const sections = evidenceSections(top.entries, ev.entries, documents);
      setState({ phase: "ready", sections, truncated: top.truncated || ev.truncated, unwritten: contextUnwritten(sections, documents) });
    })().catch((error: unknown) => {
      if (gen !== generation.current) return;
      setState({ phase: "error", message: (error as Error).message ?? String(error) });
    });
  }, [bridge, props.taskId]);

  // Re-list whenever the panel comes back into view (no file.watch yet).
  useEffect(() => {
    if (props.visible) load();
    return () => { generation.current += 1; };
  }, [props.visible, load]);

  const open = (item: EvidenceItem) => {
    setNotice(null);
    openEvidence(item, {
      root, intents, shell: bridge.shell,
      copy: (text, message) => void copyText(text).then((ok) => setNotice(ok ? message : `Could not copy ${text}`)),
    });
  };

  return (
    <div className="viewer-doc-panel">
      <div className="viewer-doc-toolbar">
        <span className="viewer-doc-path">Evidence</span>
        <span className="spacer" />
        {intents.openLibrary ? <button type="button" onClick={() => intents.openLibrary?.(props.taskId)}>Library</button> : null}{/* KAI-115 */}
        <button type="button" onClick={() => { load(); setRefreshes((n) => n + 1); }}>Refresh</button>
      </div>
      {notice !== null ? <div className="viewer-doc-notice viewer-ev-notice" role="status">{notice}</div> : null}
      <DataFullNotice bridge={bridge} root={{ kind: "task", task_id: props.taskId }} visible={props.visible} refresh={refreshes} />{/* KAI-240 */}
      <div className="viewer-doc-scroll">
        {/* KAI-156 lane D: the task's deliverables lead, and keep themselves current while visible. */}
        <OutputsSection taskId={props.taskId} visible={props.visible} refresh={refreshes} />
        {state.phase === "loading" ? <div className="pane-empty">Loading evidence…</div> : null}
        {state.phase === "error" ? (
          <div className="pane-empty"><div><p>Could not list the task folder</p><p className="muted">{state.message}</p><button type="button" onClick={load}>Retry</button></div></div>
        ) : null}
        {state.phase === "ready" ? (
          <>
            <EvidenceList sections={state.sections} onOpen={open} thumbs={thumbs} {...(props.taskLabel !== undefined ? { taskLabel: props.taskLabel } : {})} unwritten={state.unwritten} />
            {state.truncated ? <div className="viewer-doc-notice">The folder has more entries than the list shows.</div> : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
