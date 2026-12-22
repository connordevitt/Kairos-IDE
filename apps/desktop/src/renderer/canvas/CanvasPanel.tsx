// M19 canvas panel (KAI-116, docs/modules/m19-canvas.md section 5).
// Mobile counterpart: mobile/PrototypeScreen.tsx (update it in the same commit).
// Prototype mode's preview slot. It shows the agent's mockup on the preview surface (a
// child webview on preview://localhost with no IPC, M13 section 9.4) over the
// panel's stage at a mobile, desktop, or custom viewport; the in-page editor
// (ported from Focus Queue) edits it in place; Apply and Save and Finish hand the edited
// page and the edit log back as structured JSON (canvas.feedback). The panel's left rail
// is the prototype queue: one clickable, named row per canvas file, with a count of the
// canvases whose agent is parked awaiting the user (presence "listening"). The right
// column is the chat, and it is the agent's own terminal (canvas/AgentColumn.tsx): picking
// an element in the mockup types its reference there, free-form talk goes through the
// terminal, and the structured buttons above stay the canvas protocol.
//
// Agent HTML never enters this webview: without a preview surface (a plain
// browser, tests) the stage falls back to an iframe with an empty sandbox.
//
// KAI-119: the panel survives a UI restart. The chosen canvas is remembered
// per window (localStorage); the rest is the server draft: on load
// canvas.draft.get restores the viewport, the note, and (on uc:ready) the
// unsent edits through uc:restore; every change autosaves with
// canvas.draft.put after a 400 ms pause, and flushes on unload or hide. A
// newer draft from another surface (the browser page, the phone) is adopted
// unless this panel has unsent changes, which then win as the last writer.
// Open in browser asks kairosd for the loopback browser session.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { VIEWPORT_MAX, VIEWPORT_MIN, VIEWPORT_PRESETS, displayTitle, presenceLabel, summarizeEdit, type CanvasViewport } from "@kairos/domain/canvas";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { useBridge, type KairosBridge } from "../bridge.js";
import { DraftAutosaver, awaitingCount, canvasBrowser, endCanvas, fitPreview, getCanvas, getDraft, listCanvases, readDraft, putDraft, readCanvas, restoreFromDraft, sendCanvas, sessionViewport, viewportSpec, watchCanvas, type CanvasArtifact, type CanvasDraft, type CanvasSend, type CanvasSessionView, type CanvasSummary } from "./model.js";
import { SelectionInspector, type CanvasSelection } from "./SelectionInspector.js";
import type { CanvasAgentColumnArgs } from "./AgentColumn.js";

type Selection = CanvasSelection | null;
type EditorState = { edits: Record<string, unknown>[]; canUndo: boolean; canRedo: boolean; status: string; mode: "edit" | "interact"; ready: boolean };
const EDITOR_IDLE: EditorState = { edits: [], canUndo: false, canRedo: false, status: "", mode: "edit", ready: false };

/** KAI-119: the window's chosen canvas, so a restart reopens it. */
export const CHOSEN_CANVAS_KEY = "kairos.canvas.chosen";

export function rememberedCanvas(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage): { task_id: string; key: string } | null {
  try {
    const parsed = JSON.parse(storage?.getItem(CHOSEN_CANVAS_KEY) ?? "null") as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const { task_id, key } = parsed as Record<string, unknown>;
    return typeof task_id === "string" && typeof key === "string" ? { task_id, key } : null;
  } catch {
    return null;
  }
}

function rememberCanvas(choice: { task_id: string; key: string }): void {
  try { globalThis.localStorage?.setItem(CHOSEN_CANVAS_KEY, JSON.stringify(choice)); } catch { /* A lost choice only reopens the newest canvas. */ }
}

/** The canvas to show from a fresh list: the current one if listed, else the remembered one, else the newest. */
export function chooseCanvas(list: readonly CanvasSummary[], current: { task_id: string; key: string } | null, remembered: { task_id: string; key: string } | null): { task_id: string; key: string } | null {
  if (current !== null && list.some((s) => s.key === current.key)) return current;
  const saved = remembered === null ? undefined : list.find((s) => s.key === remembered.key && s.task_id === remembered.task_id);
  const pick = saved ?? list[0];
  return pick === undefined ? null : { task_id: pick.task_id, key: pick.key };
}

export function CanvasPanel(props: { visible: boolean; bridge?: KairosBridge; renderAgentColumn?: (args: CanvasAgentColumnArgs) => ReactNode }) {
  const contextBridge = useBridge();
  const bridge = props.bridge ?? contextBridge;
  const preview = bridge.preview;
  const [sessions, setSessions] = useState<CanvasSummary[] | null>(null);
  // The chosen canvas, held whole so effects keyed on it see one stable object per choice.
  const [ref, setRef] = useState<{ task_id: string; key: string } | null>(null);
  const key = ref?.key ?? null;
  const [loadedSession, setSession] = useState<CanvasSessionView | null>(null);
  const [loadedArtifact, setArtifact] = useState<{ key: string; page: CanvasArtifact } | null>(null);
  const [viewport, setViewport] = useState<CanvasViewport>(VIEWPORT_PRESETS.mobile);
  const [editor, setEditor] = useState<EditorState>(EDITOR_IDLE);
  const [selection, setSelection] = useState<Selection>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [browserOpened, setBrowserUrl] = useState<{ key: string; url: string } | null>(null);
  const stage = useRef<HTMLDivElement | null>(null);
  const saver = useRef<DraftAutosaver | null>(null);
  const exports = useRef(new Map<string, (value: { html: string; edits: Record<string, unknown>[] }) => void>());
  const restoreOnReady = useRef<Record<string, unknown>[] | null>(null);
  const editsRef = useRef<Record<string, unknown>[]>([]);
  const shownPage = useRef<CanvasArtifact | null>(null);
  const modeRef = useRef<"edit" | "interact">("edit");
  useEffect(() => { editsRef.current = editor.edits; modeRef.current = editor.mode; }, [editor.edits, editor.mode]);
  const summary = sessions?.find((s) => s.key === key) ?? null;
  // What is shown belongs to the chosen canvas; a stale load for another one is never shown.
  const session = loadedSession !== null && loadedSession.key === key ? loadedSession : null;
  const artifact = loadedArtifact !== null && loadedArtifact.key === key ? loadedArtifact.page : null;
  const browserUrl = browserOpened !== null && browserOpened.key === key ? browserOpened.url : null;

  // The session list: on show, then every 10 s while visible. The queue holds live
  // prototypes only; an ended session's mockup disappears from it.
  useEffect(() => {
    if (!props.visible) return;
    const run = { stopped: false };
    const load = async () => {
      try {
        const list = await listCanvases(bridge);
        if (run.stopped) return;
        setSessions(list);
        const live = list.filter((s) => s.status !== "ended");
        setRef((current) => chooseCanvas(live, current, rememberedCanvas()));
      } catch (e) { if (!run.stopped) setError(message(e)); }
    };
    void load();
    const timer = setInterval(load, 10_000);
    return () => { run.stopped = true; clearInterval(timer); };
  }, [bridge, props.visible]);

  // KAI-119: one autosaver per chosen canvas; it flushes when the window unloads or hides, and when the choice changes.
  useEffect(() => {
    if (ref === null) return;
    rememberCanvas(ref);
    const current = new DraftAutosaver((state) => putDraft(bridge, ref, state, "desktop"), { onError: (e) => setError(`Draft not saved: ${message(e)}`) });
    saver.current = current;
    const flush = () => { void current.flush(); };
    const hidden = () => { if (document.visibilityState === "hidden") flush(); };
    addEventListener("beforeunload", flush);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      removeEventListener("beforeunload", flush);
      document.removeEventListener("visibilitychange", hidden);
      void current.flush().finally(() => current.dispose());
      if (saver.current === current) saver.current = null;
    };
  }, [bridge, ref]);

  // The chosen session, its mockup, and its draft; then long-poll for the agent's changes.
  useEffect(() => {
    if (ref === null) return;
    const run = { stopped: false };
    const autosaver = saver.current;
    void (async () => {
      try {
        // A daemon without drafts (or a failed read) still shows the canvas; it just does not autosave.
        const [view, page, { draftRead, draft }] = await Promise.all([getCanvas(bridge, ref), readCanvas(bridge, ref), readDraft(bridge, ref)]);
        if (run.stopped) return;
        const restored = draft === null ? null : restoreFromDraft(draft);
        const shownViewport = restored?.viewport ?? sessionViewport(view.viewport);
        setSession(view);
        setViewport(shownViewport);
        setNote(restored?.note ?? "");
        setArtifact({ key: ref.key, page });
        setEditor({ ...EDITOR_IDLE, edits: draft?.edits ?? [] });
        setSelection(null);
        restoreOnReady.current = restored?.restore?.edits ?? null;
        if (draftRead) autosaver?.adopt({ edits: draft?.edits ?? [], viewport: viewportSpec(shownViewport), note: restored?.note ?? "", artifact_sha256: draft?.artifact_sha256 ?? page.sha256 }, draft?.revision ?? 0);
      } catch (e) { if (!run.stopped) setError(message(e)); }
    })();
    return () => { run.stopped = true; };
  }, [bridge, ref]);

  // KAI-119: autosave every change to the edits, the viewport, or the note.
  useEffect(() => {
    if (ref === null || artifact === null || session === null || session.status === "ended") return;
    saver.current?.schedule({ edits: editor.edits, viewport: viewportSpec(viewport), note, artifact_sha256: artifact.sha256 });
  }, [editor.edits, viewport, note, artifact?.sha256, session?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  /** KAI-119: show another surface's newer draft: its viewport and note, and the page reloaded with its edits. */
  const adoptDraft = useCallback((draft: CanvasDraft | null, serverRevision: number) => {
    const restored = draft === null ? null : restoreFromDraft(draft);
    const edits = draft?.edits ?? [];
    const nextNote = restored?.note ?? "";
    setNote(nextNote);
    let nextViewport = viewport;
    if (restored?.viewport != null) { nextViewport = restored.viewport; setViewport(restored.viewport); }
    restoreOnReady.current = restored?.restore?.edits ?? null;
    editsRef.current = edits;
    setEditor((e) => ({ ...EDITOR_IDLE, mode: e.mode, edits }));
    // A fresh page object shows the mockup again, so the editor replays the adopted edits from a clean page.
    setArtifact((current) => current === null ? current : { key: current.key, page: { ...current.page } });
    saver.current?.adopt({ edits, viewport: viewportSpec(nextViewport), note: nextNote, artifact_sha256: draft?.artifact_sha256 ?? artifact?.sha256 ?? null }, draft?.revision ?? serverRevision);
  }, [viewport, artifact]);
  const adoptRef = useRef(adoptDraft);
  useEffect(() => { adoptRef.current = adoptDraft; }, [adoptDraft]);

  const revision = session?.revision ?? null;
  const sha = artifact?.sha256 ?? null;
  useEffect(() => {
    if (ref === null || revision === null || !props.visible) return;
    const run = { stopped: false };
    // KAI-119: a daemon that reports draft revisions also watches them.
    const firstDraft = session?.draft_revision;
    void (async () => {
      let seenDraft = firstDraft;
      let rev = revision;
      let known = sha;
      while (!run.stopped) {
        try {
          const result = await watchCanvas(bridge, ref, rev, known, undefined, seenDraft);
          if (run.stopped) return;
          if (result.session.revision !== rev) { rev = result.session.revision; setSession(result.session); }
          const serverDraft = result.session.draft_revision;
          if (serverDraft !== undefined && serverDraft !== seenDraft) {
            seenDraft = serverDraft;
            const autosaver = saver.current;
            if (autosaver !== null && autosaver.consider(serverDraft) === "adopt") {
              const draft = serverDraft === 0 ? null : await getDraft(bridge, ref);
              if (run.stopped) return;
              // Read again in case this panel's own write landed meanwhile.
              if ((draft?.revision ?? 0) !== autosaver.revision && !autosaver.dirty) adoptRef.current(draft, serverDraft);
            }
          }
          if (result.artifactSha !== null && result.artifactSha !== known) {
            // The agent rewrote the mockup: reload it, and replay edits not yet handed back.
            const page = await readCanvas(bridge, ref);
            if (run.stopped) return;
            known = page.sha256;
            restoreOnReady.current = editsRef.current.length > 0 ? editsRef.current : null;
            setEditor((e) => ({ ...e, ready: false }));
            setArtifact({ key: ref.key, page });
          }
          if (result.session.status === "ended") return;
        } catch {
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    })();
    return () => { run.stopped = true; };
    // The loop carries its own revision; restarting it on every revision would drop a parked watch.
  }, [bridge, ref, props.visible, sha === null]); // eslint-disable-line react-hooks/exhaustive-deps

  // The editor's messages, relayed by the core from the preview page on screen.
  const onEditorMessage = useCallback((msg: Record<string, unknown>) => {
    switch (msg["type"]) {
      case "uc:ready":
        setEditor((e) => ({ ...e, ready: true }));
        if (ref !== null) void preview?.send(ref.key, { type: "uc:set-mode", mode: modeRef.current });
        if (restoreOnReady.current !== null && ref !== null) {
          void preview?.send(ref.key, { type: "uc:restore", edits: restoreOnReady.current });
          restoreOnReady.current = null;
        }
        break;
      case "uc:edits":
        setEditor((e) => ({ ...e, edits: Array.isArray(msg["edits"]) ? (msg["edits"] as Record<string, unknown>[]) : [], canUndo: msg["canUndo"] === true, canRedo: msg["canRedo"] === true }));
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
        if (ref !== null) void preview?.send(ref.key, { type: "uc:set-mode", mode });
        break;
      }
      case "uc:export": {
        const done = exports.current.get(String(msg["requestId"]));
        if (done !== undefined) {
          exports.current.delete(String(msg["requestId"]));
          done({ html: typeof msg["html"] === "string" ? msg["html"] : "", edits: Array.isArray(msg["edits"]) ? (msg["edits"] as Record<string, unknown>[]) : [] });
        }
        break;
      }
    }
  }, [preview, ref]);

  // Place the preview over the stage; hide it whenever the panel is hidden.
  const place = useCallback(() => {
    const el = stage.current;
    if (preview === undefined || el === null || key === null) return;
    const rect = el.getBoundingClientRect();
    const bounds = fitPreview(viewport, { x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    // Only this canvas: a dropped page's tab (files/PageView.tsx) may hold the surface.
    void preview.place(bounds, props.visible && rect.width > 0 && rect.height > 0, key).catch(() => {});
    return bounds;
  }, [preview, viewport, props.visible, key]);

  const ended = session?.status === "ended";
  useEffect(() => {
    if (preview === undefined || ref === null || artifact === null || !props.visible) return;
    // An ended session's mockup disappears from the stage and the queue.
    if (ended) {
      void preview.hide(ref.key).catch(() => {});
      return;
    }
    const el = stage.current;
    if (el === null) return;
    const rect = el.getBoundingClientRect();
    // KAI-174: the same page shown again (its tab came back to the front) starts clean: replay the unsent edits.
    if (shownPage.current === artifact && editsRef.current.length > 0) restoreOnReady.current = editsRef.current;
    shownPage.current = artifact;
    void preview.show(ref.key, artifact.html, fitPreview(viewport, { x: rect.left, y: rect.top, width: rect.width, height: rect.height }), onEditorMessage)
      .catch((e) => setError(message(e)));
    // viewport changes only re-place (below); a new page or session shows again.
  }, [preview, ref, artifact, props.visible, onEditorMessage, ended]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (preview === undefined) return;
    place();
    const el = stage.current;
    if (el === null) return;
    const observer = new ResizeObserver(() => place());
    observer.observe(el);
    addEventListener("resize", place);
    return () => { observer.disconnect(); removeEventListener("resize", place); };
  }, [preview, place]);

  useEffect(() => {
    if (preview === undefined || ref === null) return;
    return () => { void preview.hide(ref.key).catch(() => {}); };
  }, [preview, ref]);

  const command = (msg: Record<string, unknown>) => { if (ref !== null) void preview?.send(ref.key, msg).catch((e) => setError(message(e))); };

  const exportPage = (): Promise<{ html: string; edits: Record<string, unknown>[] }> => {
    if (preview === undefined || ref === null || !editor.ready) return Promise.reject(new Error("the preview is not ready yet"));
    const requestId = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { exports.current.delete(requestId); reject(new Error("the preview did not answer the export")); }, 10_000);
      exports.current.set(requestId, (value) => { clearTimeout(timer); resolve(value); });
      void preview.send(ref.key, { type: "uc:export", requestId }).catch((e) => { clearTimeout(timer); exports.current.delete(requestId); reject(e); });
    });
  };

  /** Marks the canvas ended in the queue at once, so its row and mockup disappear without waiting for the next poll. */
  const markEnded = (ref: { task_id: string; key: string }) =>
    setSessions((list) => list?.map((s) => (s.key === ref.key && s.task_id === ref.task_id ? { ...s, status: "ended" } : s)) ?? null);

  const act = async (label: string, kind: Exclude<CanvasSend["kind"], "chat">) => {
    if (ref === null) return;
    setBusy(label);
    setError(null);
    try {
      // Without a preview surface there is no editor: Save and Finish hands back the page as shown.
      const exported = preview === undefined ? (artifact === null ? undefined : { html: artifact.html, edits: [] }) : await exportPage();
      const next = await sendCanvas(bridge, ref, { kind, text: note, ...(exported === undefined ? {} : { exported }), viewport });
      setSession(next);
      if (next.status === "ended") markEnded(ref);
      setNote("");
      // Both kinds delete the server draft: what is left on screen (no edits, no note) is the new baseline.
      saver.current?.adopt({ edits: [], viewport: viewportSpec(viewport), note: "", artifact_sha256: artifact?.sha256 ?? null }, 0);
      // The agent bakes applied edits into the file; drop the log so nothing is replayed twice.
      if (kind === "edits") command({ type: "uc:forget" });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  // KAI-119: the same session in a kairosd-served browser tab, which keeps working while this app is quit.
  const openBrowser = async () => {
    if (ref === null) return;
    setBusy("Open in browser");
    setError(null);
    try {
      await saver.current?.flush();
      setBrowserUrl({ key: ref.key, url: await canvasBrowser(bridge, ref, true) });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  };

  const copyBrowserUrl = () => {
    if (browserUrl === null) return;
    void (navigator.clipboard?.writeText(browserUrl) ?? Promise.reject(new Error("no clipboard"))).catch(() => setError("Copy failed: select the address and copy it."));
  };

  const end = async () => {
    if (ref === null) return;
    setBusy("End");
    try { await endCanvas(bridge, ref); markEnded(ref); setSession(await getCanvas(bridge, ref)); }
    catch (e) { setError(message(e)); }
    finally { setBusy(null); }
  };

  // The queue holds live prototypes only; an ended session's mockup disappears.
  const live = sessions === null ? null : sessions.filter((s) => s.status !== "ended");
  if (live !== null && live.length === 0) {
    return (
      <div className="cv-empty" role="note">
        <h3>Prototype canvas</h3>
        <p>No canvas is open. An agent opens one with <code>kairos canvas open &lt;file.html&gt;</code>, then waits for your edits with <code>kairos canvas await</code>.</p>
        {error !== null ? <p className="cv-error">{error}</p> : null}
      </div>
    );
  }
  const agent = session?.agent_name ?? "Agent";
  const awaiting = live === null ? 0 : awaitingCount(live);
  const chosen = (s: CanvasSummary) => s.key === key && (ref === null || s.task_id === ref.task_id);
  return (
    <div className="cv-panel">
      <div className="cv-toolbar cv-edit-bar">
        {preview !== undefined && !ended ? (
          <>
            <CanvasModeSwitch mode={editor.mode} onMode={(mode) => { modeRef.current = mode; setEditor((e) => ({ ...e, mode })); command({ type: "uc:set-mode", mode }); }} />
            <div className="cv-edit-tools">
              <button type="button" disabled={!editor.canUndo} onClick={() => command({ type: "uc:undo" })}>Undo</button>
              <button type="button" disabled={!editor.canRedo} onClick={() => command({ type: "uc:redo" })}>Redo</button>
              <button type="button" disabled={selection === null} onClick={() => command({ type: "uc:remove" })}>Remove</button>
              <button type="button" disabled={editor.edits.length === 0} onClick={() => command({ type: "uc:reset" })}>Reset</button>
            </div>
          </>
        ) : null}
        <ViewportPicker key={`${viewport.width}x${viewport.height}`} value={viewport} onChange={setViewport} />
        {!ended ? (
          <input className="cv-note-input" aria-label={`Note for ${agent}`} value={note} onChange={(e) => setNote(e.target.value)}
            placeholder="Note…" title="Note sent with Apply or Finish" />
        ) : null}
        {busy !== null ? <span className="muted cv-busy">{busy}…</span> : null}
        {!ended ? (
          <div className="cv-actions">
            <button type="button" title="Apply edits" disabled={busy !== null || preview === undefined || editor.edits.length === 0} onClick={() => void act("Apply", "edits")}>Apply</button>
            <button type="button" className="primary" title="Save and Finish" disabled={busy !== null || artifact === null} onClick={() => void act("Save and Finish", "finish")}>Finish</button>
            <button type="button" disabled={busy !== null} onClick={() => void end()}>End</button>
            <button type="button" className="cv-open-browser" title="Open in browser" disabled={busy !== null || ref === null} onClick={() => void openBrowser()}>Browser</button>
          </div>
        ) : null}
        {session !== null ? <span className={`cv-presence-dot ${session.presence}`} role="status" aria-label={presenceLabel(session.presence, agent)} title={presenceLabel(session.presence, agent)} /> : null}
      </div>
      {preview !== undefined && !ended && (editor.edits.length > 0 || error !== null || browserUrl !== null) ? (
        <div className="cv-meta-bar">
          {editor.edits.length > 0 ? (
            <details className="cv-edits">
              <summary>{editor.edits.length} edit{editor.edits.length === 1 ? "" : "s"} not yet sent</summary>
              <ul>{editor.edits.map((edit, i) => <li key={i}>{summarizeEdit(edit)}</li>)}</ul>
            </details>
          ) : null}
          {error !== null ? <p className="cv-error" role="alert">{error}</p> : null}
          {browserUrl !== null ? (
            <div className="cv-browser-url" role="status">
              <span>Opened in your browser. It keeps working while Kairos is closed.</span>
              <input aria-label="Browser session address" readOnly value={browserUrl} onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={copyBrowserUrl}>Copy</button>
              <button type="button" aria-label="Dismiss" onClick={() => setBrowserUrl(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : (error !== null || browserUrl !== null) ? (
        <div className="cv-meta-bar">
          {error !== null ? <p className="cv-error" role="alert">{error}</p> : null}
          {browserUrl !== null ? (
            <div className="cv-browser-url" role="status">
              <span>Opened in your browser. It keeps working while Kairos is closed.</span>
              <input aria-label="Browser session address" readOnly value={browserUrl} onFocus={(e) => e.currentTarget.select()} />
              <button type="button" onClick={copyBrowserUrl}>Copy</button>
              <button type="button" aria-label="Dismiss" onClick={() => setBrowserUrl(null)}>×</button>
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="cv-body">
        {live !== null ? (
          <div className="cv-queue">
            <div className="cv-queue-head">
              <span>Prototypes</span>
              {awaiting > 0 ? <span className="cv-count" title={`${awaiting} waiting on you`}>{awaiting}</span> : null}
            </div>
            <div className="cv-queue-list" role="listbox" aria-label="Prototypes">
              {live.map((s) => (
                <button key={`${s.task_id}/${s.key}`} type="button" role="option" aria-selected={chosen(s)} className={chosen(s) ? "cv-queue-row on" : "cv-queue-row"}
                  onClick={() => setRef({ task_id: s.task_id, key: s.key })}>
                  <span className={`cv-dot ${s.presence}`} aria-hidden="true" />
                  <span className="cv-queue-name">{joinDisplayParts([s.task_key, displayTitle({ title: s.title, file: s.file })])}</span>
                  <span className="cv-queue-file">{s.file.split("/").filter((p) => p !== "").pop() ?? s.file}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="cv-center">
          <div className="cv-stage" ref={stage}>
            {ended ? (
              <div className="cv-ended-stage" role="note">
                <p>Session ended{session?.ended_by === "user" ? "" : ` by ${agent}`}; its mockup left the queue.
                  {session?.library !== null && session?.library !== undefined ? ` Library: ${session.library.status}${session.library.reason !== null ? ` (${session.library.reason})` : ""}.` : ""}
                </p>
              </div>
            ) : preview === undefined && artifact !== null ? (
              <iframe title={summary === null ? "Canvas" : displayTitle({ title: summary.title, file: summary.file })} sandbox="" srcDoc={artifact.html} style={{ width: Math.min(viewport.width, 1440), height: Math.min(viewport.height, 900) }} />
            ) : null}
          </div>
        </div>
        {ref !== null && (preview !== undefined || props.renderAgentColumn !== undefined) ? (
          <aside className="cv-side">
            {preview !== undefined && !ended ? <SelectionInspector selection={selection} command={command} disabled={!editor.ready || editor.mode !== "edit"} /> : null}
            {props.renderAgentColumn?.({ taskId: ref.task_id, agentName: session?.agent_name ?? null, selection, visible: props.visible })}
          </aside>
        ) : null}
      </div>
    </div>
  );
}

/** KAI-304: both modes are always named, so it is clear which one is on and how to reach the other. */
export function CanvasModeSwitch(props: { mode: "edit" | "interact"; onMode: (mode: "edit" | "interact") => void }) {
  return (
    <span className="wb-segmented cv-mode" role="group" aria-label="Canvas mode">
      <button type="button" aria-pressed={props.mode === "edit"} title="Select, move and restyle parts of the prototype" onClick={() => props.onMode("edit")}>Edit</button>
      <button type="button" aria-pressed={props.mode === "interact"} title="Use the prototype: its buttons, links and fields work" onClick={() => props.onMode("interact")}>Interact</button>
    </span>
  );
}

/** Mobile, desktop, or a custom WxH (each side 100 to 20,000). */
export function ViewportPicker(props: { value: CanvasViewport; onChange: (v: CanvasViewport) => void }) {
  const [width, setWidth] = useState(String(props.value.width));
  const [height, setHeight] = useState(String(props.value.height));
  const commit = () => {
    const w = Number(width), h = Number(height);
    if (Number.isInteger(w) && Number.isInteger(h) && w >= VIEWPORT_MIN && h >= VIEWPORT_MIN && w <= VIEWPORT_MAX && h <= VIEWPORT_MAX) props.onChange({ preset: "custom", width: w, height: h });
  };
  return (
    <span className="cv-viewport" role="group" aria-label="Viewport">
      {(["mobile", "desktop", "custom"] as const).map((preset) => (
        <button key={preset} type="button" aria-pressed={props.value.preset === preset} onClick={() => props.onChange(VIEWPORT_PRESETS[preset])}>{preset[0]!.toUpperCase() + preset.slice(1)}</button>
      ))}
      {props.value.preset === "custom" ? (
        <>
          <input aria-label="Width" inputMode="numeric" size={5} value={width} onChange={(e) => setWidth(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
          ×
          <input aria-label="Height" inputMode="numeric" size={5} value={height} onChange={(e) => setHeight(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
        </>
      ) : null}
    </span>
  );
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
