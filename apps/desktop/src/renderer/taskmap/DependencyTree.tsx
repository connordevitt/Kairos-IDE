// KAI-130: the dependency tree view. Tasks are HTML cards placed by
// tree-layout.ts over an SVG layer of edges; the canvas zooms (⌘/Ctrl +
// scroll, pinch, or the corner controls) and pans (scroll, or drag the
// background). Selecting a task lights its whole lineage: what it waits on,
// and what waits on it. Tasks without dependencies sit below the graph in a
// section that starts collapsed, at normal size, so the graph's zoom never
// shrinks them. The vertical layout (KAI-238) wraps its rows to the pane's
// width, so it only scrolls down; the page header holds the switch.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { QueueTask } from "../api/tasks.js";
import { isOpenStatus, matchesSearch, statusLabel, taskHandle, taskPriority } from "../queue/queue-view.js";
import { lineage, type TreeGraph } from "./model.js";
import { AgentsChip, IconChevron, IconFit, StatusDot } from "./parts.js";
import { layoutTree, type Orientation, type TreeLayoutOptions } from "./tree-layout.js";

/** Card sizes and gaps per direction: wide, short cards side by side down a layer when the flow runs right. */
export const TREE_SIZES: Record<Orientation, Partial<TreeLayoutOptions>> = {
  lr: { nodeWidth: 216, nodeHeight: 60, layerGap: 56, nodeGap: 10, waypointGap: 6, componentGap: 36 },
  tb: { nodeWidth: 196, nodeHeight: 60, layerGap: 44, nodeGap: 12, waypointGap: 6, componentGap: 36 },
};
const PAD = 24;
const ZOOM_MIN = 0.3, ZOOM_MAX = 1.6, ZOOM_FIRST_MIN = 0.7;
const clampZoom = (z: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));

/** The zoom that shows the whole graph in the pane (its height counted at 80%, so a tall graph still reads), at most 100%. */
export function fitZoom(layout: { width: number; height: number }, viewport: { width: number; height: number }): number {
  if (layout.width === 0 || viewport.width === 0) return 1;
  const room = Math.min((viewport.width - 2 * PAD) / layout.width, (Math.max(240, viewport.height * 0.8) - 2 * PAD) / layout.height);
  return clampZoom(Math.min(1, room));
}

/** The zoom a graph opens at: the vertical layout fits its width alone (it scrolls down), the horizontal one the whole graph. */
export function firstZoom(layout: { width: number; height: number }, viewport: { width: number; height: number }, orientation: Orientation): number {
  return Math.max(ZOOM_FIRST_MIN, fitZoom(orientation === "tb" ? { width: layout.width, height: 1 } : layout, viewport));
}

/** The tooltip: key and title, status, and every prerequisite and dependent, implied ones included. */
function nodeTitle(task: QueueTask, waitsOn: readonly string[], neededBy: readonly string[]): string {
  const lines = [`${taskHandle(task)}: ${task.title}`, statusLabel(task.status)];
  if (waitsOn.length > 0) lines.push(`Waits on ${waitsOn.join(", ")}`);
  if (neededBy.length > 0) lines.push(`Needed by ${neededBy.join(", ")}`);
  lines.push("Click to show it in the queue; double-click to open its agent");
  return lines.join("\n");
}

export function DependencyTree(props: {
  graph: TreeGraph;
  /** Every loaded task by uppercase key, closed ones included, for the tooltips' status labels. */
  byKey: ReadonlyMap<string, QueueTask>;
  dependencies: Readonly<Record<string, readonly string[]>> | null;
  blocked: ReadonlyMap<string, readonly QueueTask[]>;
  orientation: Orientation;
  /** Dependencies are still loading, so no task counts as without them yet. */
  loading: boolean;
  selectedId: string | null;
  query: string;
  onSelect: (task: QueueTask | null) => void;
  onOpen: (task: QueueTask) => void;
}) {
  const { graph, orientation, selectedId } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const measure = () => setViewport((v) => (v.width === el.clientWidth && v.height === el.clientHeight ? v : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const linkedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const e of graph.edges) { ids.add(e.from); ids.add(e.to); }
    return ids;
  }, [graph.edges]);
  const linked = useMemo(() => graph.tasks.filter((t) => linkedIds.has(t.task_id)), [graph.tasks, linkedIds]);
  const unlinked = useMemo(() => graph.tasks.filter((t) => !linkedIds.has(t.task_id)), [graph.tasks, linkedIds]);
  const byId = useMemo(() => new Map(graph.tasks.map((t) => [t.task_id, t])), [graph.tasks]);

  // Separate chains pack side by side up to about the width the pane shows at the first zoom.
  // The vertical layout keeps to the pane itself, in steps so a resize does not lay out again for every pixel.
  const vertical = orientation === "tb";
  const packWidth = vertical && viewport.width > 0 ? Math.max(TREE_SIZES.tb.nodeWidth!, Math.floor((viewport.width - 2 * PAD) / 20) * 20)
    : Math.max(900, Math.round((viewport.width - 2 * PAD) / 0.8));
  const layout = useMemo(() => layoutTree(linked.map((t) => t.task_id), graph.edges, { ...TREE_SIZES[orientation], orientation, targetWidth: packWidth, maxAcross: vertical ? packWidth : Infinity }),
    [linked, graph.edges, orientation, vertical, packWidth]);
  const nodeAt = useMemo(() => new Map(layout.nodes.map((n) => [n.id, n])), [layout]);

  // Zoom: fit the graph when it first appears (and when its direction changes), never below a readable size.
  // The graph refits as it grows (completed tasks load after open ones) until the user zooms; a new direction refits again.
  const [zoom, setZoomState] = useState(1);
  const userZoomed = useRef(false);
  const lastOrientation = useRef(orientation);
  useLayoutEffect(() => {
    if (lastOrientation.current !== orientation) { lastOrientation.current = orientation; userZoomed.current = false; scrollRef.current?.scrollTo({ left: 0, top: 0 }); }
    if (viewport.width === 0 || layout.nodes.length === 0 || userZoomed.current) return;
    setZoomState(firstZoom(layout, viewport, orientation));
  }, [orientation, layout, viewport]);

  /** Zooms keeping the point under (cx, cy) in the viewport still. */
  const zoomTo = (next: number, cx?: number, cy?: number) => {
    userZoomed.current = true;
    const el = scrollRef.current;
    const z = clampZoom(next);
    if (el === null || z === zoom) { setZoomState(z); return; }
    const px = cx ?? el.clientWidth / 2, py = cy ?? el.clientHeight / 2;
    const gx = (el.scrollLeft + px - PAD) / zoom, gy = (el.scrollTop + py - PAD) / zoom;
    setZoomState(z);
    requestAnimationFrame(() => { el.scrollLeft = gx * z + PAD - px; el.scrollTop = gy * z + PAD - py; });
  };
  // The native wheel listener below reads the latest zoom through these.
  const zoomRef = useRef(zoomTo);
  const zoomValue = useRef(zoom);
  useLayoutEffect(() => { zoomRef.current = zoomTo; zoomValue.current = zoom; });
  // ⌘/Ctrl + wheel and trackpad pinch zoom; a plain wheel scrolls. React's wheel listener is passive, so this one is native.
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomRef.current(zoomValue.current * Math.exp(-e.deltaY * 0.01), e.clientX - rect.left, e.clientY - rect.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // Drag the background to pan.
  const pan = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as Element).closest(".tm-node, .tm-tree-controls, .tm-unlinked") !== null) return;
    const el = scrollRef.current!;
    pan.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, moved: false };
    el.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = pan.current;
    if (p === null) return;
    const el = scrollRef.current!;
    if (Math.abs(e.clientX - p.x) + Math.abs(e.clientY - p.y) > 3) p.moved = true;
    el.scrollLeft = p.left - (e.clientX - p.x);
    el.scrollTop = p.top - (e.clientY - p.y);
  };
  const onPointerUp = () => {
    const p = pan.current;
    pan.current = null;
    // A click on the background (no drag) clears the selection.
    if (p !== null && !p.moved) props.onSelect(null);
  };

  // A task selected elsewhere (the queue rail) scrolls into view when it is off screen.
  // The selection the tree opens with does not count: the tree opens at its top (KAI-238).
  const lastSelected = useRef<string | null>(selectedId);
  useEffect(() => {
    if (selectedId === lastSelected.current) return;
    lastSelected.current = selectedId;
    const el = scrollRef.current;
    const n = selectedId === null ? undefined : nodeAt.get(selectedId);
    if (el === null) return;
    if (n === undefined) {
      if (selectedId !== null) el.querySelector(`.tm-unlinked [data-task-id="${selectedId}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }
    const left = PAD + n.x * zoom, top = PAD + n.y * zoom, w = n.width * zoom, h = n.height * zoom;
    const inView = left >= el.scrollLeft && top >= el.scrollTop && left + w <= el.scrollLeft + el.clientWidth && top + h <= el.scrollTop + el.clientHeight;
    if (!inView) el.scrollTo({ left: left + w / 2 - el.clientWidth / 2, top: top + h / 2 - el.clientHeight / 2, behavior: "smooth" });
  }, [selectedId, nodeAt, zoom]);

  // The selected task's lineage through every stored edge (implied ones too), and the edges along it.
  const lit = useMemo(() => {
    if (selectedId === null || !linkedIds.has(selectedId)) return null;
    const { up, down } = lineage(selectedId, graph.edges);
    return { nodes: new Set([selectedId, ...up, ...down]), up, down };
  }, [selectedId, graph.edges, linkedIds]);
  const q = props.query.trim();
  const matches = (t: QueueTask) => q === "" || matchesSearch(t, q);

  // Tooltip lists: direct prerequisites and dependents by key, with status for the ones not drawn.
  const waits = useMemo(() => {
    const dependents = new Map<string, string[]>();
    for (const [dep, pres] of Object.entries(props.dependencies ?? {})) for (const p of pres) {
      const k = p.toUpperCase();
      if (!dependents.has(k)) dependents.set(k, []);
      dependents.get(k)!.push(dep.toUpperCase());
    }
    const label = (key: string) => { const t = props.byKey.get(key); return t === undefined ? key : isOpenStatus(t.status) ? key : `${key} (${statusLabel(t.status)})`; };
    return (task: QueueTask) => {
      const key = task.key?.toUpperCase() ?? "";
      return { waitsOn: (props.dependencies?.[key] ?? []).map((k) => label(k.toUpperCase())), neededBy: (dependents.get(key) ?? []).map(label) };
    };
  }, [props.dependencies, props.byKey]);

  // Collapsed on every open; without any graph the list is all there is, so it shows.
  const [unlinkedOpen, setUnlinkedOpen] = useState(false);
  const collapsible = linked.length > 0 || props.loading;
  const unlinkedMatches = q === "" ? 0 : unlinked.filter(matches).length;

  const W = layout.width, H = layout.height;
  const renderNode = (task: QueueTask, place: { x: number; y: number; width: number; height: number } | null) => {
    const closed = !isOpenStatus(task.status);
    const blockedBy = props.blocked.get(task.task_id) ?? [];
    const hasPrereqs = (props.dependencies?.[task.key?.toUpperCase() ?? ""] ?? []).length > 0;
    const faded = (lit !== null && !lit.nodes.has(task.task_id)) || !matches(task);
    const role = lit === null ? "" : task.task_id === selectedId ? "" : lit.up.has(task.task_id) ? " upstream" : lit.down.has(task.task_id) ? " downstream" : "";
    const { waitsOn, neededBy } = waits(task);
    return (
      <button key={task.task_id} type="button" data-task-id={task.task_id}
        className={`tm-node status-${task.status}${closed ? " closed" : ""}${task.task_id === selectedId ? " selected" : ""}${faded ? " faded" : ""}${q !== "" && matches(task) ? " match" : ""}${role}`}
        style={place === null ? undefined : { left: place.x, top: place.y, width: place.width, height: place.height }}
        title={nodeTitle(task, waitsOn, neededBy)}
        onClick={(e) => { e.stopPropagation(); props.onSelect(task); }}
        onDoubleClick={(e) => { e.stopPropagation(); props.onOpen(task); }}>
        <span className="tm-node-head">
          <StatusDot status={task.status} />
          <span className={`fq-key priority-${taskPriority(task)}`}>{taskHandle(task)}</span>
          {closed ? <span className="tm-node-flag done">{statusLabel(task.status)}</span>
            : blockedBy.length > 0 ? <span className="tm-node-flag blocked">waits on {blockedBy.length}</span>
            : hasPrereqs ? <span className="tm-node-flag ready">ready</span> : null}
          <span className="tm-spacer" />
          <AgentsChip agents={task.agents ?? []} />
        </span>
        <span className="tm-node-title">{task.title}</span>
      </button>
    );
  };

  return (
    <div className="tm-tree">
      <div ref={scrollRef} className="tm-tree-scroll" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { pan.current = null; }}>
        {linked.length > 0 ? (
          <div className="tm-tree-sizer" style={{ width: W * zoom + 2 * PAD, height: H * zoom + 2 * PAD }}>
            <div className="tm-tree-canvas" style={{ width: W, height: H, transform: `translate(${PAD}px, ${PAD}px) scale(${zoom})` }}>
              <svg className="tm-edges" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
                <defs>
                  {["done", "open", "lit"].map((kind) => (
                    <marker key={kind} id={`tm-arrow-${kind}`} viewBox="0 0 8 8" refX="7.5" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                      <path d="M0 0.5L8 4L0 7.5z" className={`tm-arrowhead ${kind}`} />
                    </marker>
                  ))}
                </defs>
                {layout.edges.map((e) => {
                  const from = byId.get(e.from), to = byId.get(e.to);
                  const blocking = from !== undefined && isOpenStatus(from.status);
                  // Lit: inside the upstream part (toward the selection) or the downstream part (away from it).
                  const onPath = lit !== null && ((lit.up.has(e.from) && (lit.up.has(e.to) || e.to === selectedId)) || ((lit.down.has(e.from) || e.from === selectedId) && lit.down.has(e.to)));
                  const kind = onPath ? "lit" : blocking ? "open" : "done";
                  const faded = (lit !== null && !onPath) || (q !== "" && from !== undefined && to !== undefined && !matches(from) && !matches(to));
                  return <path key={`${e.from}>${e.to}`} d={e.path} className={`tm-edge ${kind}${faded ? " faded" : ""}`} markerEnd={`url(#tm-arrow-${kind})`} />;
                })}
              </svg>
              {layout.nodes.map((n) => { const t = byId.get(n.id); return t === undefined ? null : renderNode(t, n); })}
            </div>
          </div>
        ) : null}
        {unlinked.length > 0 ? (
          <section className="tm-unlinked" style={viewport.width > 0 ? { width: viewport.width } : undefined} aria-label="Tasks without dependencies">
            <h3>
              {collapsible ? (
                <button type="button" className="tm-unlinked-toggle" aria-expanded={unlinkedOpen} onClick={() => setUnlinkedOpen((o) => !o)}>
                  <IconChevron /> No dependencies <span className="tm-count">{unlinked.length}</span>
                  {unlinkedMatches > 0 ? <span className="tm-unlinked-matches">{unlinkedMatches} match{unlinkedMatches === 1 ? "" : "es"}</span> : null}
                </button>
              ) : <>Tasks <span className="tm-count">{unlinked.length}</span></>}
            </h3>
            {!collapsible || unlinkedOpen ? <div className="tm-unlinked-grid">{unlinked.map((t) => renderNode(t, null))}</div> : null}
          </section>
        ) : null}
      </div>
      {linked.length > 0 ? (
        <div className="tm-tree-controls" role="toolbar" aria-label="Tree view controls">
          <button type="button" aria-label="Zoom out" title="Zoom out (⌘ scroll)" onClick={() => zoomTo(zoom / 1.2)} disabled={zoom <= ZOOM_MIN}>−</button>
          <button type="button" className="tm-zoom-value" title="Actual size" onClick={() => zoomTo(1)}>{Math.round(zoom * 100)}%</button>
          <button type="button" aria-label="Zoom in" title="Zoom in (⌘ scroll)" onClick={() => zoomTo(zoom * 1.2)} disabled={zoom >= ZOOM_MAX}>+</button>
          <button type="button" aria-label="Fit" title="Fit the whole graph" onClick={() => { userZoomed.current = true; setZoomState(fitZoom(layout, viewport)); scrollRef.current?.scrollTo({ left: 0, top: 0 }); }}><IconFit /></button>
        </div>
      ) : null}
    </div>
  );
}
