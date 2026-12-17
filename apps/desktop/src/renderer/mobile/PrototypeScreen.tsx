// Mobile screen for M19 (prototype canvas, KAI-116, KAI-119): the phone side of
// the desktop canvas panel (canvas/CanvasPanel.tsx). It reads the same canvas
// sessions through the bridge (canvas.list, canvas.get, canvas.watch) and hands
// back the same items: a chat line, Apply edits, or Save and Finish with the
// edited page and its edit log.
//
// Trust boundary (M13, KAI-119 D2): agent HTML never shares the app's origin.
// Paired with a Mac, the phone edits in-page: the mockup loads in an iframe
// with sandbox="allow-scripts" (opaque origin) from the paired gateway's frame
// path (canvas.frame), served by kairosd with a CSP `sandbox allow-scripts`
// header and `connect-src 'none'`. The app and the in-page editor talk only by
// postMessage: `{ source: "kairos-canvas-host", msg }` down, and only
// `{ source: "kairos-canvas", msg }` from that frame's own window up
// (frameMessage). tauri.ios.conf.json allows frames from https://*.ts.net:*
// and nothing broader. Without a gateway (the demo data, or the mobile layout
// on the desktop's local bridge) the page renders view-only in an iframe with
// an empty sandbox, as before.
//
// Like the desktop, the phone autosaves its unsent edits, viewport, and note
// to the server draft (canvas.draft.put, surface "phone") and restores them,
// so a closed app or another surface picks up where this one stopped.
//
// KAI-150: the editor is laid out for a phone held sideways. In landscape the
// mockup stage fills the left and the tools, chat, and actions sit in a side
// panel on the right; on a phone the shell's top bar and tab bar step aside
// (mobile.css, `.m-proto-full`). Upright, the same screen shows the mockup
// above the tools and asks to turn the phone. Both orientations render one DOM
// tree and only CSS moves it, so rotating never remounts the frame and never
// drops the editor's unsent edits. Like the desktop queue, ended canvases
// leave the list.
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { presenceLabel, summarizeEdit } from "@kairos/domain/canvas";
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { KairosBridge } from "../bridge.js";
import {
  DraftAutosaver, canvasFrame, getCanvas, getDraft, listCanvases, putDraft, readCanvas, readDraft, restoreFromDraft, sendCanvas, watchCanvas,
  type CanvasDraft, type CanvasSessionView, type CanvasSummary,
} from "../canvas/model.js";
import type { CanvasSession } from "./draft-sources.js";
import { SelectionInspector, type CanvasSelection } from "../canvas/SelectionInspector.js";
import { Empty, Segmented } from "./common.js";
import { usePreviewNavigation } from "./preview-navigation.js";
import { remoteHost } from "@kairos/domain/host";

const DESKTOP_WIDTH = 1280;
/** M19's mobile preset width (393x852); the phone viewport is never wider than this. */
const PHONE_WIDTH = 393;
/** How long a frame may take to say uc:ready before the screen reports it did not load. */
const FRAME_READY_MS = 15_000;
const EXPORT_MS = 10_000;

export const HOST_SOURCE = "kairos-canvas-host";
export const FRAME_SOURCE = "kairos-canvas";

type Msg = Record<string, unknown>;
const isRecord = (value: unknown): value is Msg => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The editor's message in a window `message` event, or null. Only the canvas
 * frame's own window counts (another frame, the page itself, or anything else
 * that can post to this window is ignored), and only a `{ source:
 * "kairos-canvas", msg }` envelope whose msg is a `uc:` message.
 */
export function frameMessage(event: { source: unknown; data: unknown }, frameWindow: unknown): Msg | null {
  if (frameWindow === null || frameWindow === undefined || event.source !== frameWindow) return null;
  const data = event.data;
  if (!isRecord(data) || data["source"] !== FRAME_SOURCE) return null;
  const msg = data["msg"];
  if (!isRecord(msg) || typeof msg["type"] !== "string" || !msg["type"].startsWith("uc:")) return null;
  return msg;
}

/** Posts one editor command into the frame. The frame's origin is opaque, so the target origin can only be "*". */
export function postToFrame(frameWindow: { postMessage(message: unknown, targetOrigin: string): void } | null | undefined, msg: Msg): void {
  frameWindow?.postMessage({ source: HOST_SOURCE, msg }, "*");
}

/** The frame page's URL on the paired gateway, or null when the path is not a canvas frame path or the gateway is not https. */
export function frameUrl(gateway: string, path: string): string | null {
  try {
    const origin = new URL(gateway);
    if (origin.protocol !== "https:" || !/^\/canvas\/frame\/[A-Za-z0-9_-]+\/index\.html$/.test(path)) return null;
    const url = new URL(path, origin.origin);
    return url.origin === origin.origin ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The phone's two viewports as the draft stores them. A draft from the desktop
 * may name an exact size the phone cannot show; `kept` (the adopted draft's
 * viewport) is written back unchanged while the phone shows its nearest match,
 * so editing on the phone never drops the desktop's choice.
 */
export function draftViewport(v: "phone" | "desktop", kept: string | null = null): string {
  return kept !== null && shownViewport(kept) === v ? kept : v === "phone" ? "mobile" : "desktop";
}
export function shownViewport(spec: string): "phone" | "desktop" {
  return spec === "mobile" ? "phone" : "desktop";
}

/**
 * The mockup frame's CSS size and scale inside a stage of `stage` CSS pixels
 * (KAI-150). Phone: at most PHONE_WIDTH wide, the stage's full height, unscaled,
 * so the mockup lays out as on a phone and scrolls inside its frame. Desktop:
 * DESKTOP_WIDTH wide, scaled down to the stage's width, and as tall as the
 * stage at that scale. Before the stage is measured it answers a usable guess.
 */
export function frameBox(viewport: "phone" | "desktop", stage: { width: number; height: number } | null): { width: number; height: number; scale: number } {
  const width = stage?.width ?? 0;
  const height = stage?.height ?? 0;
  if (!(width > 0 && height > 0)) return viewport === "phone" ? { width: PHONE_WIDTH, height: 600, scale: 1 } : { width: DESKTOP_WIDTH, height: 2000, scale: 0.3 };
  if (viewport === "phone") return { width: Math.floor(Math.min(PHONE_WIDTH, width)), height: Math.floor(height), scale: 1 };
  const scale = Math.min(1, width / DESKTOP_WIDTH);
  return { width: DESKTOP_WIDTH, height: Math.floor(height / scale), scale };
}

/** The element's content-box size, kept current across rotation and resizes. */
function useElementSize(ref: RefObject<HTMLElement | null>, watch: unknown): { width: number; height: number } | null {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (element === null) { setSize(null); return; }
    const measure = () => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const width = Math.max(0, rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
      const height = Math.max(0, rect.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom));
      setSize((old) => (old !== null && Math.abs(old.width - width) < 1 && Math.abs(old.height - height) < 1 ? old : { width, height }));
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(element);
    addEventListener("resize", measure);
    addEventListener("orientationchange", measure);
    return () => { observer?.disconnect(); removeEventListener("resize", measure); removeEventListener("orientationchange", measure); };
  }, [ref, watch]);
  return size;
}

/** The canvases the phone lists: as the desktop queue, an ended canvas leaves the list (KAI-150). */
export function openCanvases<T extends { status: string }>(sessions: readonly T[]): T[] {
  return sessions.filter((s) => s.status !== "ended");
}

/** One row the screen shows: demo data, or a live session with its mockup. */
type Shown = { key: string; title: string; label: string; state: string; html: string };
type EditorState = { edits: Msg[]; canUndo: boolean; canRedo: boolean; status: string; mode: "edit" | "interact"; ready: boolean };
const EDITOR_IDLE: EditorState = { edits: [], canUndo: false, canRedo: false, status: "", mode: "edit", ready: false };
type Selection = CanvasSelection | null;

export function PrototypeScreen(props: { sessions: CanvasSession[]; actionsEnabled: boolean; bridge?: KairosBridge; gatewayOrigin?: string | null }) {
  const live = props.bridge !== undefined && props.actionsEnabled;
  // KAI-119: in-page editing needs the frame served by the paired gateway.
  const editable = live && typeof props.gatewayOrigin === "string" && props.gatewayOrigin !== "";
  const [list, setList] = useState<CanvasSummary[] | null>(null);
  const [key, setKey] = useState<string | null>(live ? null : props.sessions[0]?.key ?? null);
  // Each loaded value is held with its canvas key, so nothing of a previous choice shows while the next one loads.
  const [loadedSession, setSession] = useState<CanvasSessionView | null>(null);
  const [loadedHtml, setHtml] = useState<{ key: string; html: string } | null>(null);
  const [loadedFrame, setFrame] = useState<{ key: string; src: string; load: number } | null>(null);
  const [sha, setSha] = useState<string | null>(null);
  const [viewport, setViewport] = useState<"phone" | "desktop">("phone");
  const [note, setNote] = useState("");
  const [editor, setEditor] = useState<EditorState>(EDITOR_IDLE);
  const [selection, setSelection] = useState<Selection>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // KAI-150: in landscape on a phone the editor takes the whole screen; "Tabs" brings the shell's bars back.
  const [full, setFull] = useState(true);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const bridge = props.bridge;
  const summary = list?.find((s) => s.key === key) ?? null;
  const session = loadedSession !== null && loadedSession.key === key ? loadedSession : null;
  const html = loadedHtml !== null && loadedHtml.key === key ? loadedHtml.html : null;
  const frame = loadedFrame !== null && loadedFrame.key === key ? loadedFrame : null;
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const stage = useElementSize(stageRef, key);
  const box = frameBox(viewport, stage);
  const { zoom, onMessage: navigate, zoomBy, fit } = usePreviewNavigation(stageRef, frameRef, box.scale, `${key}/${viewport}`);
  const viewScale = box.scale * zoom;
  const viewScaleRef = useRef(viewScale);
  useEffect(() => { viewScaleRef.current = viewScale; }, [viewScale]);
  const saver = useRef<DraftAutosaver | null>(null);
  const restoreOnReady = useRef<Msg[] | null>(null);
  const keptViewport = useRef<string | null>(null);
  const editsRef = useRef<Msg[]>([]);
  const modeRef = useRef<"edit" | "interact">("edit");
  const exports = useRef(new Map<string, (value: { html: string; edits: Msg[] }) => void>());
  useEffect(() => { editsRef.current = editor.edits; modeRef.current = editor.mode; }, [editor.edits, editor.mode]);

  useEffect(() => {
    if (!live || bridge === undefined) return;
    const run = { stopped: false };
    const load = async () => {
      try {
        const sessions = openCanvases(await listCanvases(bridge));
        if (run.stopped) return;
        setList(sessions);
        setError(null);
        setKey((current) => (current !== null && sessions.some((s) => s.key === current) ? current : sessions[0]?.key ?? null));
      } catch (e) {
        if (!run.stopped) setError(unavailable(e));
      }
    };
    void load();
    const timer = setInterval(load, 10_000);
    return () => { run.stopped = true; clearInterval(timer); };
  }, [live, bridge]);

  const ref = summary === null ? null : { task_id: summary.task_id, key: summary.key };
  const refKey = ref === null ? null : `${ref.task_id}/${ref.key}`;

  // KAI-119: one autosaver per canvas; a backgrounded app flushes it (iOS may not come back).
  useEffect(() => {
    if (!editable || bridge === undefined || ref === null) return;
    const current = new DraftAutosaver((state) => putDraft(bridge, ref, state, "phone"), { onError: (e) => setError(`Draft not saved: ${unavailable(e)}`) });
    saver.current = current;
    const hidden = () => { if (document.visibilityState === "hidden") void current.flush(); };
    document.addEventListener("visibilitychange", hidden);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      void current.flush().finally(() => current.dispose());
      if (saver.current === current) saver.current = null;
    };
  }, [editable, bridge, refKey]); // eslint-disable-line react-hooks/exhaustive-deps

  /** A fresh frame token and a remount: the editor reloads the page and replays `edits` on uc:ready. */
  const reloadFrame = useCallback(async (edits: Msg[] | null) => {
    if (bridge === undefined || ref === null || typeof props.gatewayOrigin !== "string") return;
    const path = (await canvasFrame(bridge, ref)).path;
    const src = frameUrl(props.gatewayOrigin, path);
    if (src === null) throw new Error("kairosd answered an unexpected canvas frame path");
    restoreOnReady.current = edits !== null && edits.length > 0 ? edits : null;
    setEditor((e) => ({ ...e, ready: false }));
    setFrame((f) => ({ key: ref.key, src, load: (f?.load ?? 0) + 1 }));
  }, [bridge, refKey, props.gatewayOrigin]); // eslint-disable-line react-hooks/exhaustive-deps
  const reloadRef = useRef(reloadFrame);
  useEffect(() => { reloadRef.current = reloadFrame; }, [reloadFrame]);

  const adopt = (draft: CanvasDraft | null, serverRevision: number, artifactSha: string | null) => {
    const restored = draft === null ? null : restoreFromDraft(draft);
    const edits = draft?.edits ?? [];
    const nextViewport = draft === null ? viewport : shownViewport(draft.viewport);
    if (draft !== null) keptViewport.current = draft.viewport;
    setViewport(nextViewport);
    setNote(restored?.note ?? "");
    editsRef.current = edits;
    setEditor((e) => ({ ...EDITOR_IDLE, mode: e.mode, edits }));
    saver.current?.adopt({ edits, viewport: draftViewport(nextViewport, keptViewport.current), note: restored?.note ?? "", artifact_sha256: draft?.artifact_sha256 ?? artifactSha }, draft?.revision ?? serverRevision);
    return restored?.restore?.edits ?? null;
  };
  const adoptRef = useRef(adopt);
  useEffect(() => { adoptRef.current = adopt; });

  // The chosen canvas: its session, draft, and page; then long-poll for the agent's and other surfaces' changes.
  useEffect(() => {
    if (!live || bridge === undefined || ref === null) return;
    const run = { stopped: false };
    void (async () => {
      try {
        const view = await getCanvas(bridge, ref);
        if (run.stopped) return;
        setSession(view);
        setSelection(null);
        setEditor(EDITOR_IDLE);
        keptViewport.current = null;
        let rev = view.revision;
        let known: string | null;
        let seenDraft = view.draft_revision;
        if (editable) {
          // The frame page carries the HTML; one immediate watch names the artifact for the draft and the loop.
          const [first, { draftRead, draft }] = await Promise.all([watchCanvas(bridge, ref, rev, null, 0), readDraft(bridge, ref)]);
          if (run.stopped) return;
          known = first.artifactSha;
          setSha(known);
          const restore = adoptRef.current(draft, draft?.revision ?? 0, known);
          if (!draftRead) saver.current?.dispose();
          await reloadRef.current(restore);
        } else {
          const page = await readCanvas(bridge, ref);
          if (run.stopped) return;
          known = page.sha256;
          setHtml({ key: ref.key, html: page.html });
        }
        while (!run.stopped) {
          const result = await watchCanvas(bridge, ref, rev, known, undefined, seenDraft);
          if (run.stopped) return;
          rev = result.session.revision;
          setSession(result.session);
          if (result.artifactSha !== null && result.artifactSha !== known) {
            known = result.artifactSha;
            setSha(known);
            // The agent rewrote the mockup: reload it, and replay edits not yet handed back.
            if (editable) await reloadRef.current(editsRef.current);
            else { const next = await readCanvas(bridge, ref); if (run.stopped) return; setHtml({ key: ref.key, html: next.html }); }
          }
          const serverDraft = result.session.draft_revision;
          if (editable && serverDraft !== undefined && serverDraft !== seenDraft) {
            seenDraft = serverDraft;
            const autosaver = saver.current;
            if (autosaver !== null && autosaver.consider(serverDraft) === "adopt") {
              const draft = serverDraft === 0 ? null : await getDraft(bridge, ref);
              if (run.stopped) return;
              if ((draft?.revision ?? 0) !== autosaver.revision && !autosaver.dirty) await reloadRef.current(adoptRef.current(draft, serverDraft, known));
            }
          }
          if (result.session.status === "ended") return;
        }
      } catch (e) {
        if (!run.stopped) setError(unavailable(e));
      }
    })();
    return () => { run.stopped = true; };
  }, [live, editable, bridge, refKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // KAI-119: autosave each change to the edits, the viewport, or the note.
  useEffect(() => {
    if (!editable || sha === null || session === null || session.status === "ended") return;
    saver.current?.schedule({ edits: editor.edits, viewport: draftViewport(viewport, keptViewport.current), note, artifact_sha256: sha });
  }, [editable, editor.edits, viewport, note, sha, session?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  const command = useCallback((msg: Msg) => postToFrame(frameRef.current?.contentWindow, msg), []);

  // The editor's messages: only from this screen's frame window, only in the kairos-canvas envelope.
  useEffect(() => {
    if (!editable) return;
    const onMessage = (event: MessageEvent) => {
      const msg = frameMessage(event, frameRef.current?.contentWindow);
      if (msg === null) return;
      switch (msg["type"]) {
        case "uc:ready":
          setEditor((e) => ({ ...e, ready: true }));
          command({ type: "uc:set-view-navigation", enabled: true, scale: viewScaleRef.current });
          command({ type: "uc:set-mode", mode: modeRef.current });
          if (restoreOnReady.current !== null) { command({ type: "uc:restore", edits: restoreOnReady.current }); restoreOnReady.current = null; }
          break;
        case "uc:view-gesture":
        case "uc:view-pan":
          navigate(msg);
          break;
        case "uc:edits":
          setEditor((e) => ({ ...e, edits: Array.isArray(msg["edits"]) ? (msg["edits"] as Msg[]) : [], canUndo: msg["canUndo"] === true, canRedo: msg["canRedo"] === true }));
          break;
        case "uc:selection":
          setSelection((msg["selection"] ?? null) as Selection);
          break;
        case "uc:status":
          setEditor((e) => ({ ...e, status: typeof msg["text"] === "string" ? msg["text"] : "" }));
          break;
        case "uc:toggle-mode": {
          const mode = modeRef.current === "edit" ? "interact" : "edit";
          modeRef.current = mode;
          setEditor((e) => ({ ...e, mode }));
          command({ type: "uc:set-mode", mode });
          break;
        }
        case "uc:export": {
          const done = exports.current.get(String(msg["requestId"]));
          if (done !== undefined) {
            exports.current.delete(String(msg["requestId"]));
            done({ html: typeof msg["html"] === "string" ? msg["html"] : "", edits: Array.isArray(msg["edits"]) ? (msg["edits"] as Msg[]) : [] });
          }
          break;
        }
      }
    };
    addEventListener("message", onMessage);
    return () => removeEventListener("message", onMessage);
  }, [editable, command, navigate]);

  useEffect(() => {
    if (editable && editor.ready) command({ type: "uc:set-view-navigation", enabled: true, scale: viewScale });
  }, [editable, editor.ready, command, viewScale]);

  // A frame that never says uc:ready did not load (gateway unreachable, token refused, or an old kairosd).
  useEffect(() => {
    if (frame === null || editor.ready) return;
    const timer = setTimeout(() => setError(`The canvas did not load from ${hostOf(frame.src)}. Check the connection in Settings, then reopen Prototype.`), FRAME_READY_MS);
    return () => clearTimeout(timer);
  }, [frame, editor.ready]);

  const exportPage = (): Promise<{ html: string; edits: Msg[] }> => {
    if (!editor.ready) return Promise.reject(new Error("the canvas is still loading"));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { exports.current.delete(requestId); reject(new Error("the canvas did not answer the export")); }, EXPORT_MS);
      exports.current.set(requestId, (value) => { clearTimeout(timer); resolve(value); });
      command({ type: "uc:export", requestId });
    });
  };

  const rows: Shown[] = live
    ? (list ?? []).map((s) => ({ key: s.key, title: s.title, label: s.task_key === "" ? s.title : joinDisplayParts([s.task_key, s.title]), state: s.presence, html: s.key === key ? html ?? "" : "" }))
    : props.sessions.map((s) => ({ key: s.key, title: s.title, label: s.title, state: s.state, html: s.html }));
  const shown = rows.find((r) => r.key === key);
  const ended = session?.status === "ended";
  const frameStyle = { width: `${box.width}px`, height: `${box.height}px`, transform: viewScale === 1 ? "none" : `scale(${viewScale})` };

  const send = async (label: string, kind: "chat" | "edits" | "finish") => {
    if (bridge === undefined || ref === null) return;
    setBusy(label);
    setError(null);
    try {
      // With the editor, edits and finish hand back its export; view-only, finish hands back the page as shown.
      const exported = kind === "chat" ? undefined : editable ? await exportPage() : html === null ? undefined : { html, edits: [] };
      const anchor = kind === "chat" && selection !== null ? { selector: selection.selector, tag: selection.tag, snippet: selection.snippet } : undefined;
      const next = await sendCanvas(bridge, ref, { kind, text: note, ...(anchor === undefined ? {} : { anchor }), ...(exported === undefined ? {} : { exported }) });
      setSession(next);
      setNote("");
      // Edits and finish delete the server draft; the agent bakes applied edits into the file, so drop the log.
      if (kind !== "chat") saver.current?.adopt({ edits: [], viewport: draftViewport(viewport, keptViewport.current), note: "", artifact_sha256: sha }, 0);
      if (kind === "edits") command({ type: "uc:forget" });
    } catch (e) {
      setError(unavailable(e));
    } finally {
      setBusy(null);
    }
  };

  const setMode = (mode: "edit" | "interact") => { modeRef.current = mode; setEditor((e) => ({ ...e, mode })); command({ type: "uc:set-mode", mode }); };

  const errorRow = error !== null ? <div className="m-error" role="alert">{error}</div> : null;
  return (
    <div className={`m-screen m-prototype${shown !== undefined ? " has-canvas" : ""}${shown !== undefined && full ? " m-proto-full" : ""}`}>
      {shown === undefined ? errorRow : null}
      {live && list === null && error === null ? <Empty>Loading canvases…</Empty> : null}
      {(live ? list !== null : true) && rows.length === 0 ? <Empty>No open prototypes. An agent opens one with kairos canvas open.</Empty> : null}
      {shown !== undefined ? (
        <>
          <div className="m-proto-head">
            {rows.length > 1 ? (
              <label className="m-proto-pick">
                <span className="m-task-title">{shown.label}</span>
                <select aria-label={`Prototype: ${shown.label}`} value={shown.key} onChange={(e) => setKey(e.target.value)}>
                  {rows.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
                </select>
              </label>
            ) : <span className="m-task-title">{shown.label}</span>}
            <span className="badge">{session !== null ? presenceLabel(session.presence, session.agent_name ?? "Agent") : shown.state}</span>
            <button className="m-proto-chrome" aria-pressed={!full} onClick={() => setFull((f) => !f)}>{full ? "Tabs" : "Full screen"}</button>
          </div>
          <div className="m-proto-rotate muted" role="note">Turn your phone sideways for the full editor.</div>
          <div className="m-proto-stage" ref={stageRef} tabIndex={0} role="region" aria-label="Prototype preview">
            <div className={`m-frame ${viewport}`} style={{ width: `${Math.ceil(box.width * viewScale)}px`, height: `${Math.ceil(box.height * viewScale)}px` }}>
              {editable ? (
                frame === null ? null : <iframe key={frame.load} ref={frameRef} title={shown.title} sandbox="allow-scripts" src={frame.src} style={frameStyle} />
              ) : (
                <iframe ref={frameRef} title={shown.title} sandbox="" srcDoc={shown.html} style={frameStyle} />
              )}
            </div>
          </div>
          <div className="m-proto-side">
            {errorRow}
            <Segmented label="Viewport" value={viewport} onChange={setViewport} options={[{ value: "phone", label: "Phone" }, { value: "desktop", label: `Desktop ${DESKTOP_WIDTH}` }]} />
            <div className="m-preview-zoom" role="group" aria-label="Preview zoom">
              <button aria-label="Zoom out" onClick={() => zoomBy(1 / 1.25)}>−</button>
              <output aria-label="Zoom level">{Math.round(viewScale * 100)}%</output>
              <button aria-label="Zoom in" onClick={() => zoomBy(1.25)}>+</button>
              <button onClick={fit}>Fit</button>
            </div>
            {editable && !ended ? (
              <div className="m-edit-bar" role="toolbar" aria-label="Edit the mockup">
                <button aria-pressed={editor.mode === "edit"} disabled={!editor.ready} onClick={() => setMode(editor.mode === "edit" ? "interact" : "edit")}>{editor.mode === "edit" ? "Editing" : "Interacting"}</button>
                <button disabled={!editor.canUndo} onClick={() => command({ type: "uc:undo" })}>Undo</button>
                <button disabled={!editor.canRedo} onClick={() => command({ type: "uc:redo" })}>Redo</button>
                <button disabled={selection === null} onClick={() => command({ type: "uc:remove" })}>Remove</button>
                <button disabled={editor.edits.length === 0} onClick={() => command({ type: "uc:reset" })}>Reset</button>
              </div>
            ) : null}
            {editable && !ended ? (
              <div className="muted m-edit-status">{editor.status !== "" ? editor.status : selection !== null ? `${selection.tag} ${selection.selector}` : editor.ready ? "Pinch to zoom. Swipe unselected space to scroll; drag selected items to move." : "Loading the canvas…"}</div>
            ) : null}
            {editable && !ended ? <SelectionInspector selection={selection} command={command} disabled={!editor.ready || editor.mode !== "edit"} /> : null}
            {editor.edits.length > 0 ? (
              <details className="m-canvas-edits">
                <summary>{editor.edits.length} edit{editor.edits.length === 1 ? "" : "s"} not yet sent</summary>
                <ul>{editor.edits.map((edit, i) => <li key={i}>{summarizeEdit(edit)}</li>)}</ul>
              </details>
            ) : null}
            {session !== null && session.chat.length > 0 ? (
              <ol className="m-canvas-chat">{session.chat.slice(-6).map((c, i) => <li key={i} className={c.role}>{c.role === "agent" ? session.agent_name ?? "Agent" : "You"}: {c.text}</li>)}</ol>
            ) : null}
            {ended ? <div className="muted">Session ended.</div> : (
              <div className="m-composer">
                <textarea aria-label="Comment for the agent" placeholder={selection !== null ? `About ${selection.tag} ${selection.selector}…` : "Comment on this mockup…"} value={note} onChange={(e) => setNote(e.target.value)} rows={2} />
                <div className="m-actions">
                  <button disabled={!live || busy !== null || note.trim() === ""} onClick={() => void send("Send", "chat")}>Send</button>
                  {editable ? <button disabled={busy !== null || !editor.ready || editor.edits.length === 0} onClick={() => void send("Apply edits", "edits")}>Apply edits</button> : null}
                  <button className="primary" disabled={!live || busy !== null || (editable && !editor.ready)} onClick={() => void send("Save and Finish", "finish")}>Save and Finish</button>
                </div>
                {busy !== null ? <div className="muted">{busy}…</div> : null}
                {!props.actionsEnabled ? <div className="muted">Demo data: sending is off.</div>
                  : !editable ? <div className="muted">View only here: in-page editing needs a phone paired with your {remoteHost()}.</div> : null}
              </div>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return url; }
}

/** What the phone says when a canvas call fails: what happened and what to do about it. */
export function unavailable(e: unknown): string {
  const code = (e as { code?: unknown }).code;
  const text = e instanceof Error ? e.message : String(e);
  if (code === "E_ROLE_FORBIDDEN") return `Your ${remoteHost()}'s Kairos does not offer canvases to the phone yet. Update Kairos on the ${remoteHost()}, then reopen Prototype.`;
  if (code === "E_ACCESS_LEVEL") return `${text}. Raise this phone's access on the ${remoteHost()} under Remote access.`;
  // A canvas outside this phone's project scope reads as not found (services/kairosd/src/remote/scope.ts).
  if (code === "E_NOT_FOUND") return `${text}. The canvas may have closed, or its project is outside this phone's scope.`;
  return text;
}
