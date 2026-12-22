/// <reference types="vite/client" />
// The M14 workbench as the app's content slot: WorkbenchHost (Dockview) with
// the panel registry, bound to the controller. Plus the toolbar's work-mode
// switcher. The controller outlives Dockview remounts; this component only
// attaches and detaches it.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { WorkbenchHost } from "../workbench-host/WorkbenchHost.js";
import type { ControllerSnapshot, WorkbenchController, WorkbenchSurface } from "./controller.js";
import type { WorkMode } from "./intents.js";
import { MenuButton } from "../queue/Menu.js";
import { MODE_LABELS } from "./modes.js";
import { PANEL_COMPONENTS } from "./PanelViews.js";
import { WORK_MODES } from "./layout.js";
import { useWorkbenchServices } from "./services.js";
import { useFileDropZone } from "../file-drop/useFileDrop.js"; // KAI-174
import type { DroppedFile } from "../bridge.js";

/** KAI-174: at most this many files of one drop open in Review or Prototype; the rest are named in a note. */
export const REVIEW_DROP_MAX = 8;

/**
 * KAI-174: opens a drop's files as tabs in the mode's file column (the last one in front) and
 * returns the note to show for what did not open: folders, missing files, files past the limit.
 */
export function openDroppedFiles(files: readonly DroppedFile[], open: (path: string, title: string) => void): string | null {
  const viewable = files.filter((f) => f.kind === "file");
  const shown = viewable.slice(0, REVIEW_DROP_MAX);
  for (const file of shown) open(file.path, file.name);
  const skipped = files.length - viewable.length;
  const extra = viewable.length - shown.length;
  const parts: string[] = [];
  if (skipped > 0) parts.push(`${skipped === 1 ? "A folder or missing file" : `${skipped} folders or missing files`} cannot be viewed; drop files instead.`);
  if (extra > 0) parts.push(`Opened the first ${REVIEW_DROP_MAX} files; ${extra} more were not opened.`);
  return parts.length === 0 ? null : parts.join(" ");
}

export function useControllerSnapshot(controller: WorkbenchController): ControllerSnapshot {
  const subscribe = useCallback((notify: () => void) => controller.subscribe(() => notify()), [controller]);
  return useSyncExternalStore(subscribe, () => controller.current, () => controller.current);
}

/**
 * KAI-304: the button that shows and hides Prototype's worktree tree, named for what it does now. It
 * sits before the tabs of the leftmost group, over the tree or where the tree comes back, so it
 * stays in the same corner whatever tab is in front.
 */
export function WorktreeToggle(props: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="wb-worktree-toggle" aria-expanded={props.open} title={props.open ? "Hide the agent's worktree files" : "Show the agent's worktree files"} onClick={props.onToggle}>
      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
        <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
        <path d={props.open ? "M6 2.75v10.5M11.5 6 9.5 8l2 2" : "M6 2.75v10.5M9.5 6l2 2-2 2"} />
      </svg>
      {props.open ? "Hide worktree" : "Show worktree"}
    </button>
  );
}

function WorktreeHeader(props: { panelIds: readonly string[] }) {
  const { controller } = useWorkbenchServices();
  const { worktreeOpen, worktreeToggleAt } = useControllerSnapshot(controller);
  if (worktreeToggleAt === null || !props.panelIds.includes(worktreeToggleAt)) return null;
  const toggle = () => {
    controller.toggleWorktree();
    // The button moves to the other group; the keyboard goes with it.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(".wb-worktree-toggle")?.focus());
  };
  return <WorktreeToggle open={worktreeOpen} onToggle={toggle} />;
}

export function Workbench(props: { controller: WorkbenchController }) {
  const { controller } = props;
  const onReady = useCallback((surface: WorkbenchSurface) => {
    // Probe builds only: drivers open and close panels through the same intents the rail uses.
    if (import.meta.env.VITE_KAIROS_PROBE === "1") (globalThis as { __kairosWorkbench?: WorkbenchController }).__kairosWorkbench = controller;
    controller.attach(surface);
  }, [controller]);
  useEffect(() => {
    // A hidden or closing window writes its pending layout now.
    const flush = () => controller.flush();
    const onVisibility = () => { if (document.visibilityState === "hidden") flush(); };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.detach();
    };
  }, [controller]);
  const snapshot = useControllerSnapshot(controller);
  // KAI-174: a file dropped on the workbench opens in Review's file column, or as a tab beside
  // Prototype's canvas, rendered, and saves in place when edited. A terminal inside it is its own
  // zone and takes the drop first (it pastes the path).
  const wb = useRef<HTMLDivElement | null>(null);
  const [dropNote, setDropNote] = useState<string | null>(null);
  useFileDropZone(wb, snapshot.mode === "supervise" ? null : {
    label: `Open in ${MODE_LABELS[snapshot.mode]}`,
    onDrop: (files) => setDropNote(openDroppedFiles(files, (path, title) => controller.openDocument({ kind: "dropped" }, path, title))),
  });
  // KAI-123: the mode class lets Supervise hide Dockview's tab strip; its one panel draws its own tabs.
  return (
    <div ref={wb} className={`wb mode-${snapshot.mode}`}>
      {snapshot.restoreNote !== null ? (
        <div className="banner wb-banner" role="status">
          <span>{snapshot.restoreNote}</span>
          <button type="button" className="wb-banner-close" onClick={() => controller.dismissRestoreNote()}>Dismiss</button>
        </div>
      ) : null}
      {dropNote !== null ? (
        <div className="banner wb-banner" role="status">
          <span>{dropNote}</span>
          <button type="button" className="wb-banner-close" onClick={() => setDropNote(null)}>Dismiss</button>
        </div>
      ) : null}
      <div className="wb-host">
        <WorkbenchHost components={PANEL_COMPONENTS} onReady={onReady} header={WorktreeHeader} />
      </div>
    </div>
  );
}

export function ModeSwitcher(props: { mode: WorkMode; onMode: (mode: WorkMode) => void; onReset: () => void; onProcess?: () => void; processActive?: boolean; processDisabled?: boolean; processTitle?: string; badges?: Partial<Record<WorkMode, number>> }) {
  const waiting = WORK_MODES.reduce((n, mode) => n + (props.badges?.[mode] ?? 0), 0);
  return (
    <span className="wb-mode-switcher">
      <span className="wb-segmented" data-fit-hide="modes" role="radiogroup" aria-label="Work mode">
        {WORK_MODES.map((mode) => {
          const badge = props.badges?.[mode] ?? 0;
          return (
            <button key={mode} type="button" role="radio" aria-checked={props.mode === mode} onClick={() => props.onMode(mode)}>
              {MODE_LABELS[mode]}
              {badge > 0 ? <span className="wb-mode-badge" aria-label={`${badge} waiting on you`}>{badge}</span> : null}
            </button>
          );
        })}
      </span>
      {/* KAI-240: the same choice as one button, for a bar too narrow for all three (toolbar-fit.ts). */}
      <span className="wb-mode-menu">
        <MenuButton className="chrome" ariaLabel={`Work mode: ${MODE_LABELS[props.mode]}`} title="Switch the work mode" align="end"
          label={<>{MODE_LABELS[props.mode]} ▾{waiting > 0 ? <span className="wb-mode-badge" aria-label={`${waiting} waiting on you`}>{waiting}</span> : null}</>}
          items={() => WORK_MODES.map((mode) => {
            const badge = props.badges?.[mode] ?? 0;
            return { label: MODE_LABELS[mode], checked: props.mode === mode, ...(badge > 0 ? { hint: `${badge} waiting` } : {}), onSelect: () => props.onMode(mode) };
          })} />
      </span>
      {/* KAI-110 / KAI-325: the Process button toggles the unified Process view (Tree, Board, Grid, Schedule, Devices, Dev plan). */}
      {props.onProcess !== undefined ? (
        <button type="button" className="chrome" data-fit-hide="process" aria-pressed={props.processActive === true} title={props.processTitle ?? "Open the Process view: Tree, Board, Grid, Schedule, Devices, Dev plan (⇧⌘D)"} disabled={props.processDisabled === true} onClick={props.onProcess}>Process<span className="wb-experimental">Experimental</span></button>
      ) : null}
      <button type="button" className="chrome" data-fit-hide="reset" title="Restore this mode's default layout" onClick={props.onReset}>Reset layout</button>
    </span>
  );
}
