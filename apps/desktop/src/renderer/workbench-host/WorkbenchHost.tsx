/// <reference types="vite/client" />
// WorkbenchHost is the only layer allowed to import dockview-react (M14).
// It adapts Dockview to the WorkbenchSurface the controller drives and wraps
// each panel kind so components receive HostPanelProps (params, visibility,
// activity) without seeing Dockview. Panel lifetime (M14 decision C): every
// kind uses onlyWhenVisible; previews would use always, and none exist yet.
// In-window docking only (decision A): floating groups and popouts are off.
import { useEffect, useMemo, useState, type ComponentType, type FunctionComponent } from "react";
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewHeaderActionsProps, type IDockviewPanelProps } from "dockview-react";
import type { WorkbenchSurface } from "../workbench/controller.js";
import type { Position } from "../workbench/modes.js";
import type { HostPanelProps } from "../workbench/panel-props.js";
import { isPanelKind, parseParams, type PanelKind, type PanelParams, type PanelSpec } from "../workbench/panels.js";

export type { DockviewApi as WorkbenchApi } from "dockview-react";

export const WORKBENCH_THEME = { name: "kairos", className: "dockview-theme-kairos", colorScheme: "dark" as const };

function useHostState(api: IDockviewPanelProps["api"]): { visible: boolean; active: boolean } {
  const [state, setState] = useState(() => ({ visible: api.isVisible, active: api.isActive }));
  useEffect(() => {
    const sync = () => setState((s) => (s.visible === api.isVisible && s.active === api.isActive ? s : { visible: api.isVisible, active: api.isActive }));
    const a = api.onDidVisibilityChange(sync);
    const b = api.onDidActiveChange(sync);
    sync();
    return () => { a.dispose(); b.dispose(); };
  }, [api]);
  return state;
}

function wrap(kind: PanelKind, Inner: ComponentType<HostPanelProps>): FunctionComponent<IDockviewPanelProps> {
  const Wrapped = (props: IDockviewPanelProps) => {
    const { visible, active } = useHostState(props.api);
    const params = useMemo(() => parseParams(kind, props.params), [props.params]);
    if (params === null) return <div className="pane-empty">This panel's resource is no longer valid.</div>;
    return <Inner panelId={props.api.id} params={params} visible={visible} active={active} />;
  };
  Wrapped.displayName = `WorkbenchPanel(${kind})`;
  return Wrapped;
}

function toDockviewPosition(api: DockviewApi, position: Position | undefined) {
  if (position === undefined) return undefined;
  if ("referenceId" in position) {
    const reference = api.getPanel(position.referenceId);
    if (reference === undefined) return undefined;
    // KAI-122 lane E: a retarget's swap keeps the tab where the panel it replaces was.
    if (position.inPlace === true && position.direction === "within") {
      const index = reference.group.panels.indexOf(reference);
      if (index >= 0) return { referencePanel: position.referenceId, direction: position.direction, index };
    }
    return { referencePanel: position.referenceId, direction: position.direction };
  }
  return { direction: position.direction };
}

/** Dockview's default least group width; a column right of the file column keeps it. */
const MIN_GROUP_WIDTH = 100;

/**
 * Sets one group to `width` and widens the group right of it to at least `share` of the workbench
 * (KAI-118; KAI-122 lane B). Dockview hands a resize's slack to the last view in the row, so the
 * narrowing first widens the right-most column, and the widening takes that back, down to the
 * right column's minimum. The list is set to `width` even when it is narrower (a new column split
 * it in half), so it is the same compact width every time the column is created.
 */
function fitBeside(api: DockviewApi, narrowId: string, wideId: string, width: number, share: number): void {
  const narrow = api.getPanel(narrowId)?.group;
  const wide = api.getPanel(wideId)?.group;
  if (narrow === undefined || wide === undefined || narrow === wide) return;
  // KAI-122 lane F: a fit right after a mode switch (the queue rail just closed) runs before
  // Dockview's resize observer has seen the wider workbench; Dockview would then spread the gained
  // width over every column, list included. Lay Dockview out at its shell's (CSS) size first; the
  // observer's own layout to the same size changes nothing.
  const box = narrow.element.closest(".dv-shell")?.getBoundingClientRect();
  if (box !== undefined && box.width > 0 && box.height > 0 && (Math.round(box.width) !== Math.round(api.width) || Math.round(box.height) !== Math.round(api.height))) {
    api.layout(Math.round(box.width), Math.round(box.height));
  }
  const a = narrow.element.getBoundingClientRect();
  const b = wide.element.getBoundingClientRect();
  // Same row, wide to the right; a hidden or rearranged layout keeps its sizes.
  if (a.width === 0 || b.width === 0 || b.left < a.right - 2 || b.top >= a.bottom || b.bottom <= a.top) return;
  if (Math.round(a.width) !== width) narrow.api.setSize({ width });
  const now = wide.element.getBoundingClientRect();
  const grid = wide.element.closest(".dv-dockview")?.getBoundingClientRect();
  // The right-most column already holds everything the list gave up.
  if (grid === undefined || now.right >= grid.right - 2) return;
  const target = Math.min(Math.max(Math.round(api.width * share), Math.round(now.width)), api.width - width - MIN_GROUP_WIDTH);
  if (target > Math.round(now.width)) wide.api.setSize({ width: target });
}

/** Adapts a DockviewApi to the controller's surface. */
export function dockviewSurface(api: DockviewApi): WorkbenchSurface {
  return {
    panels: () => api.panels.flatMap((panel) => {
      const raw = panel.params as { kind?: unknown } | undefined;
      const kind = raw?.kind;
      if (!isPanelKind(kind)) return [];
      const params = parseParams(kind, raw);
      return params === null ? [] : [{ id: panel.id, kind, params, group: panel.group.id }];
    }),
    activePanelId: () => api.activePanel?.id ?? null,
    addPanel: (spec: PanelSpec, position?: Position) => {
      const where = toDockviewPosition(api, position);
      api.addPanel<PanelParams>({
        id: spec.id, component: spec.params.kind, params: spec.params, title: spec.title,
        renderer: "onlyWhenVisible",
        ...(where !== undefined ? { position: where } : {}),
      });
    },
    focusPanel: (id) => api.getPanel(id)?.api.setActive(),
    closePanel: (id) => api.getPanel(id)?.api.close(),
    setTitle: (id, title) => {
      const panel = api.getPanel(id);
      if (panel !== undefined && panel.title !== title) panel.api.setTitle(title);
    },
    clear: () => api.clear(),
    toJSON: () => api.toJSON(),
    fromJSON: (data) => api.fromJSON(data as Parameters<DockviewApi["fromJSON"]>[0]),
    onLayoutChange: (listener) => { const d = api.onDidLayoutChange((e) => listener(e.reasons.has("structure"))); return () => d.dispose(); },
    onActivePanelChange: (listener) => { const d = api.onDidActivePanelChange((e) => listener(e.panel?.id ?? null)); return () => d.dispose(); },
    // KAI-110 lane 4: the Process view opens maximized; Dockview serializes the maximized node.
    maximizePanel: (id) => { const panel = api.getPanel(id); if (panel !== undefined && !panel.api.isMaximized()) panel.api.maximize(); },
    isMaximized: (id) => api.getPanel(id)?.api.isMaximized() === true,
    exitMaximized: () => { if (api.hasMaximizedGroup()) api.exitMaximizedGroup(); },
    fitBeside: (narrowId, wideId, width, share) => fitBeside(api, narrowId, wideId, width, share),
    setGroupVisible: (id, visible) => { const group = api.getPanel(id)?.group; if (group !== undefined && group.api.isVisible !== visible) group.api.setVisible(visible); },
  };
}

export function WorkbenchHost(props: {
  components: Record<PanelKind, ComponentType<HostPanelProps>>;
  onReady: (surface: WorkbenchSurface) => void;
  /** KAI-304: drawn before the tabs of every group, told which panels that group holds. Keep one component for the host's lifetime. */
  header?: ComponentType<{ panelIds: readonly string[] }>;
  className?: string;
}) {
  const { components, onReady } = props;
  const wrapped = useMemo(() => {
    const out: Record<string, FunctionComponent<IDockviewPanelProps>> = {};
    for (const [kind, component] of Object.entries(components)) out[kind] = wrap(kind as PanelKind, component);
    return out;
  }, [components]);
  const { header: Header } = props;
  const prefix = useMemo(() => {
    if (Header === undefined) return undefined;
    return function WorkbenchGroupHeader(group: IDockviewHeaderActionsProps) { return <Header panelIds={group.panels.map((p) => p.id)} />; };
  }, [Header]);
  return (
    <DockviewReact
      className={props.className ?? "wb-dockview"}
      theme={WORKBENCH_THEME}
      components={wrapped}
      disableFloatingGroups
      {...(prefix !== undefined ? { prefixHeaderActionsComponent: prefix } : {})}
      getTabContextMenuItems={() => ["close", "closeOthers", "separator", "maximize"]}
      onReady={(event: DockviewReadyEvent) => {
        // Probe builds only (compiled out elsewhere): the four-panel move test
        // (KAI-119, outline 3.3) moves, resizes, hides and restores panels
        // through Dockview's own API, as a drag would.
        if (import.meta.env.VITE_KAIROS_PROBE === "1") (globalThis as { __kairosDockview?: DockviewApi }).__kairosDockview = event.api;
        onReady(dockviewSurface(event.api));
      }}
    />
  );
}
