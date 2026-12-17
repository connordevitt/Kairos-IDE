// KAI-156 lane D: the Plans screen's Outputs segment, the phone side of the desktop Evidence tab's
// Outputs list (viewers/OutputsSection.tsx). It reads the task's outputs/ folder live over the
// gateway (file.outputs.list and file.outputs.read, remote observe; kairosd confines both to
// outputs/), newest first, and keeps it current with the desktop's poller while shown. Markdown
// opens rendered and read-only through the desktop's MarkdownView; other files say to open them on
// the Mac, because the phone neither downloads nor runs them.
import { useEffect, useMemo, useState } from "react";
import type { KairosBridge } from "../bridge.js";
import { errorMessage, listOutputs, readWholeOutput, type OutputsListing } from "../api/files.js";
import { MarkdownView } from "../viewers/MarkdownView.js";
import { OUTPUTS_DIR, OutputsPoller, formatModified, isMarkdown, outputFolder, outputRows } from "../viewers/outputs.js";
import { isMissingService } from "../viewers/service-note.js";
import { Empty, formatBytes } from "./common.js";
import { remoteHost } from "@kairos/domain/host";

/** The list alone, for tests: Markdown rows are buttons, other rows are plain and say where they open. */
export function OutputsListView(props: { listing: OutputsListing; now?: number; onOpenMarkdown: (path: string) => void }) {
  const rows = useMemo(() => outputRows(props.listing.entries), [props.listing]);
  if (rows.length === 0) {
    return <Empty>{props.listing.exists ? "The outputs folder is empty." : "No outputs yet."} Files an agent writes to the task's {OUTPUTS_DIR}/ folder show here, newest first.</Empty>;
  }
  return (
    <>
      <ul className="m-list m-outputs" aria-label="Outputs">
        {rows.map((entry) => {
          const main = (
            <>
              <span className={`m-list-icon ${isMarkdown(entry.path) ? "doc" : "file"}`} aria-hidden="true" />
              <span className="m-list-main">
                <span>{entry.name}</span>
                {outputFolder(entry.path) !== "" ? <span className="muted m-path">{outputFolder(entry.path)}</span> : null}
                {isMarkdown(entry.path) ? null : <span className="muted m-out-note">Open it on your {remoteHost()}</span>}
              </span>
              <span className="muted m-out-meta">{formatBytes(entry.size)}<br />{formatModified(entry.mtime_ms, props.now)}</span>
            </>
          );
          return (
            <li key={entry.path} data-markdown={isMarkdown(entry.path) ? "true" : "false"}>
              {isMarkdown(entry.path) ? <button type="button" onClick={() => props.onOpenMarkdown(entry.path)}>{main}</button> : <div className="m-list-row">{main}</div>}
            </li>
          );
        })}
      </ul>
      {props.listing.truncated ? <p className="muted m-out-note">The folder has more files than the list shows.</p> : null}
    </>
  );
}

type DocState = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; text: string };

/** One Markdown output, rendered read-only. */
function OutputDocument(props: { bridge: KairosBridge; taskId: string; path: string; onBack: () => void }) {
  const [reloads, setReloads] = useState(0);
  // Keyed by what was read, so a new path or a Reload shows "Loading" without resetting state in the effect.
  const key = `${props.taskId}\n${props.path}\n${reloads}`;
  const [stored, setState] = useState<{ key: string; doc: DocState } | null>(null);
  const state: DocState = stored !== null && stored.key === key ? stored.doc : { phase: "loading" };
  useEffect(() => {
    let current = true;
    void readWholeOutput(props.bridge, props.taskId, props.path).then(
      (read) => current && setState({ key, doc: read.text === null ? { phase: "error", message: "This file is not text." } : { phase: "ready", text: read.text } }),
      (error: unknown) => current && setState({ key, doc: { phase: "error", message: errorMessage(error) } }),
    );
    return () => { current = false; };
  }, [props.bridge, props.taskId, props.path, key]);
  return (
    <article className="m-card m-out-doc">
      <div className="m-card-head">
        <button type="button" className="m-small" onClick={props.onBack} aria-label="Back to the outputs list">Back</button>
        <span className="spacer" />
        <button type="button" className="m-small" onClick={() => setReloads((n) => n + 1)}>Reload</button>
      </div>
      <div className="muted m-path">{OUTPUTS_DIR}/{props.path}</div>
      {state.phase === "loading" ? <Empty>Loading…</Empty> : null}
      {state.phase === "error" ? <Empty>Could not read it: {state.message}</Empty> : null}
      {state.phase === "ready" ? <div className="m-md"><MarkdownView source={state.text} documentPath={`${OUTPUTS_DIR}/${props.path}`} /></div> : null}
    </article>
  );
}

type ListState = { listing: OutputsListing | null; error: unknown };

/** The live segment, keyed by task so a new task starts from Loading. */
export function OutputsView(props: { bridge: KairosBridge; taskId: string }) {
  const [state, setState] = useState<ListState>({ listing: null, error: null });
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const poller = new OutputsPoller({
      list: () => listOutputs(props.bridge, props.taskId),
      onListing: (listing) => setState({ listing, error: null }),
      onError: (error) => setState((s) => ({ listing: s.listing, error })),
    });
    poller.setVisible(true);
    return () => poller.dispose();
  }, [props.bridge, props.taskId]);
  if (open !== null) return <OutputDocument bridge={props.bridge} taskId={props.taskId} path={open} onBack={() => setOpen(null)} />;
  if (state.listing === null) {
    if (state.error === null) return <Empty>Loading outputs…</Empty>;
    return <Empty>{isMissingService(state.error) ? `Outputs need the updated Kairos service on the ${remoteHost()}.` : `Could not list the outputs: ${errorMessage(state.error)}`}</Empty>;
  }
  return <OutputsListView listing={state.listing} onOpenMarkdown={setOpen} />;
}
