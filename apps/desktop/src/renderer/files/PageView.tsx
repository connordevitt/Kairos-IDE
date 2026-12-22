// KAI-174: a dropped HTML file on the canvas's preview surface (a child webview with no access to
// the app, M13 section 9.4), as the editor's Preview and Design views. Preview runs the page as it
// is and changes nothing. Design opens it in the canvas's in-page editor with its scripts paused
// (page-scripts.ts); each edit goes into the editor session's buffer, so Save, conflicts with
// another writer, and recovery drafts work as they do for typed edits, and Save writes the file.
import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { VIEWPORT_PRESETS, type CanvasViewport } from "@kairos/domain/canvas";
import type { KairosBridge, PreviewHost } from "../bridge.js";
import { CanvasModeSwitch, ViewportPicker } from "../canvas/CanvasPanel.js";
import { fitPreview } from "../canvas/model.js";
import { SelectionInspector, type CanvasSelection } from "../canvas/SelectionInspector.js";
import { toBufferText, type EditorSession, type EditorSnapshot } from "./editor-session.js";
import { pausePage, savedPage } from "./page-scripts.js";

/** Takes the last design edit into the buffer; resolves once it holds it (or the page cannot answer). */
export type PageViewHandle = { flush(): Promise<void> };

/** A stable canvas key (12 hex characters) for a dropped path; agents' canvases use random ones. */
export function pageKey(path: string): string {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let i = 0; i < path.length; i += 1) {
    a = Math.imul(a ^ path.charCodeAt(i), 0x01000193) >>> 0;
    b = Math.imul(b + path.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`.slice(0, 12);
}

const EXPORT_WAIT_MS = 5_000;

type Design = { edits: number; canUndo: boolean; canRedo: boolean; status: string; ready: boolean };
const IDLE: Design = { edits: 0, canUndo: false, canRedo: false, status: "", ready: false };

export function PageView({ bridge, session, snapshot, design, onMode, visible, ref }: { bridge: KairosBridge & { preview: PreviewHost }; session: EditorSession; snapshot: EditorSnapshot; design: boolean; onMode?: (mode: "edit" | "interact") => void; visible: boolean; ref?: Ref<PageViewHandle> }) {
  const { preview } = bridge;
  const key = pageKey(session.path);
  const stage = useRef<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState<CanvasViewport>(VIEWPORT_PRESETS.desktop);
  const [state, setState] = useState<Design>(IDLE);
  const [selection, setSelection] = useState<CanvasSelection | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const editable = design && snapshot.mode === "edit" && snapshot.banner?.kind !== "draft";
  /** The page on screen: the buffer text it stands for, the text its edits started from, and whether it answers. */
  const page = useRef<{ text: string; source: string; design: boolean; ready: boolean } | null>(null);
  const waiting = useRef(new Map<string, () => void>());

  const bounds = useCallback(() => {
    const rect = stage.current?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
    return { box: fitPreview(viewport, { x: rect.left, y: rect.top, width: rect.width, height: rect.height }), drawn: rect.width > 0 && rect.height > 0 };
  }, [viewport]);

  const command = useCallback((message: Record<string, unknown>) => {
    preview.send(key, message).catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  }, [preview, key]);

  /** Asks the page for its current HTML; the answer (uc:export) updates the buffer. */
  const pull = useCallback((): Promise<void> => {
    if (page.current?.design !== true || !page.current.ready) return Promise.resolve();
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); waiting.current.delete(requestId); resolve(); };
      const timer = setTimeout(done, EXPORT_WAIT_MS);
      waiting.current.set(requestId, done);
      preview.send(key, { type: "uc:export", requestId }).catch(done); // Another page took the surface.
    });
  }, [preview, key]);
  useImperativeHandle(ref, () => ({ flush: pull }), [pull]);

  const onMessage = useCallback((message: Record<string, unknown>) => {
    const current = page.current;
    if (current === null) return;
    switch (message["type"]) {
      case "uc:ready":
        current.ready = true;
        command({ type: "uc:set-mode", mode: editable ? "edit" : "interact" });
        setState((s) => ({ ...s, ready: true }));
        return;
      case "uc:selection": setSelection((message["selection"] ?? null) as CanvasSelection | null); return;
      case "uc:status": setState((s) => ({ ...s, status: typeof message["text"] === "string" ? message["text"] : "" })); return;
      case "uc:edits":
        setState((s) => ({ ...s, edits: Array.isArray(message["edits"]) ? message["edits"].length : 0, canUndo: message["canUndo"] === true, canRedo: message["canRedo"] === true }));
        void pull();
        return;
      case "uc:export": {
        if (current.design && typeof message["html"] === "string") {
          // With every edit undone the buffer goes back to the exact text the page was opened from.
          const edited = Array.isArray(message["edits"]) && message["edits"].length > 0;
          const text = edited ? toBufferText(savedPage(message["html"], current.source)) : current.source;
          if (text !== current.text) {
            current.text = text;
            session.applyText(text);
          }
        }
        waiting.current.get(String(message["requestId"]))?.();
        return;
      }
    }
  }, [command, editable, pull, session]);
  const latest = useRef(onMessage);
  useEffect(() => { latest.current = onMessage; }, [onMessage]);

  // Shows the buffer, again whenever something other than this page's own edits changed it. A tab
  // going behind another takes its last edit first; shown again, it starts from the buffer.
  const onScreen = useRef(visible);
  useEffect(() => {
    onScreen.current = visible;
    if (!visible) {
      const leaving = page.current;
      void pull().then(() => { if (page.current === leaving && !onScreen.current) page.current = null; });
      return;
    }
    const text = session.text();
    if (page.current !== null && page.current.text === text && page.current.design === design) return;
    const shown = { text, source: text, design, ready: false };
    page.current = shown;
    setState(IDLE);
    setSelection(null);
    setProblem(null);
    preview.show(key, design ? pausePage(text) : text, bounds().box, (message) => { if (page.current === shown) latest.current(message); })
      .catch((error: unknown) => setProblem(error instanceof Error ? error.message : String(error)));
  }, [preview, key, session, snapshot, design, visible, bounds, pull]);

  useEffect(() => {
    const place = () => {
      const { box, drawn } = bounds();
      preview.place(box, visible && drawn, key).catch(() => { /* The next resize places it again. */ });
    };
    place();
    const el = stage.current;
    if (el === null) return;
    const observer = new ResizeObserver(place);
    observer.observe(el);
    addEventListener("resize", place);
    return () => { observer.disconnect(); removeEventListener("resize", place); };
  }, [preview, key, bounds, visible]);

  useEffect(() => {
    if (page.current?.ready === true) command({ type: "uc:set-mode", mode: editable ? "edit" : "interact" });
  }, [command, editable]);

  useEffect(() => () => { preview.hide(key).catch(() => { /* Already replaced by another page. */ }); }, [preview, key]);

  return (
    <div className="cv-panel files-page">
      <div className="cv-edit-bar">
        {onMode !== undefined ? <CanvasModeSwitch mode={design ? "edit" : "interact"} onMode={onMode} /> : null}
        <ViewportPicker key={`${viewport.width}x${viewport.height}`} value={viewport} onChange={setViewport} />
        {design ? (
          <div className="cv-edit-tools">
            <button type="button" disabled={!editable || !state.canUndo} onClick={() => command({ type: "uc:undo" })}>Undo</button>
            <button type="button" disabled={!editable || !state.canRedo} onClick={() => command({ type: "uc:redo" })}>Redo</button>
            <button type="button" disabled={!editable || selection === null} onClick={() => command({ type: "uc:remove" })}>Remove</button>
            <button type="button" disabled={!editable || state.edits === 0} onClick={() => command({ type: "uc:reset" })}>Reset</button>
          </div>
        ) : null}
        <span className="cv-status" title={design ? "Click to select, double-click text to change it. Scripts are paused here. Save writes the file." : "Running page. Choose Edit to edit the file."}>{design ? (state.status !== "" ? state.status : selection !== null ? `${selection.tag} ${selection.selector}` : "Scripts paused · Save writes file") : "Interactive preview"}</span>
      </div>
      {problem !== null ? <p className="cv-error" role="alert">{problem}</p> : null}
      <div className="cv-body">
        <div className="cv-center"><div className="cv-stage" ref={stage} /></div>
        {design ? <aside className="cv-side"><SelectionInspector selection={selection} command={command} disabled={!state.ready || !editable} /></aside> : null}
      </div>
    </div>
  );
}
