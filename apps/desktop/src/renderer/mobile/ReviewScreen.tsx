// KAI-186 (the maintainer, 2026-12-10): the phone's Review tab. It took the Files tab's place and the
// old Review tab (completion cards) is gone. Mobile counterpart of the desktop's Review mode
// Changes and Diff panels (review/ChangesPanel.tsx, review/DiffPanel.tsx):
// - the task selected in the task pane (the open agent's task, or one picked here),
// - each of its agents' changed files against the workspace base (`file.diff`, read-only Git,
//   remote observe), most recently active agent first, refreshed every 30 s while shown,
// - a tapped file opens as a unified diff (review-model.ts unifiedDiff),
// - then the M17 file browser (FilesScreen.tsx FileBrowser; still draft data).
import { useEffect, useMemo, useState } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { AgentView, TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { useListState } from "../hooks.js";
import type { ListModel } from "../load.js";
import { agentTitle } from "../queue/AgentRow.js";
import { listChanges, readDiff, type DiffEntry, type DiffFile, type DiffList } from "../review/diff-api.js";
import { describeError, diffNotice, groupChanges, invisibleChangeNotice, rangeLabel, splitPath, STATUS_LETTER, totals, type ErrorLike } from "../review/changes-model.js";
import { Empty } from "./common.js";
import type { FileContent, FileNode } from "./draft-sources.js";
import { FileBrowser, FileViewer } from "./FilesScreen.js";
import { reviewTaskId, taskContext, unifiedDiff } from "./review-model.js";
import { cliLabel } from "../queue/agent-labels.js";
import { remoteHost } from "@kairos/domain/host";

/** How often a shown Review reads its changes again. */
export const REVIEW_REFRESH_MS = 30_000;

/** A file.diff failure in one sentence; an older Mac service refuses the call outright. */
export function reviewError(error: unknown): string {
  const e = (error ?? {}) as ErrorLike;
  if (e.code === "E_ROLE_FORBIDDEN" || e.code === "E_UNKNOWN_TYPE") return `The Kairos service on the ${remoteHost()} is older than this app. Update Kairos on the ${remoteHost()} to see diffs here.`;
  if (e.code === "E_ACCESS_LEVEL") return `This device may not read diffs. Pair it again with more access on the ${remoteHost()}.`;
  if (e.code === "E_DISCONNECTED") return `Not connected to your ${remoteHost()}.`;
  return describeError(e);
}

const activityAt = (agent: AgentView): number => {
  const t = Date.parse(String(agent.activity_at ?? ""));
  return Number.isNaN(t) ? 0 : t;
};

/** The task's agents for Review: every one not resolved-and-ended, most recently active first. */
export function reviewAgents(task: TaskView | null): AgentView[] {
  return [...(task?.agents ?? [])]
    .filter((agent) => (agent as { resolution?: unknown }).resolution == null || agent.runtime != null)
    .sort((a, b) => activityAt(b) - activityAt(a));
}

type Changes = { phase: "loading" } | { phase: "ready"; list: DiffList } | { phase: "failed"; message: string };

function useChanges(bridge: KairosBridge, agentId: string, tick: number): Changes {
  const [changes, setChanges] = useState<Changes>({ phase: "loading" });
  useEffect(() => {
    let live = true;
    listChanges(bridge, agentId).then(
      (list) => { if (live) setChanges({ phase: "ready", list }); },
      (error: unknown) => { if (live) setChanges({ phase: "failed", message: reviewError(error) }); },
    );
    return () => { live = false; };
  }, [bridge, agentId, tick]);
  return changes;
}

function AgentChanges(props: { bridge: KairosBridge; agent: AgentView; task: TaskView; tick: number; onOpen: (entry: DiffEntry) => void }) {
  const changes = useChanges(props.bridge, props.agent.agent_id, props.tick);
  const sum = changes.phase === "ready" ? totals(changes.list.files) : null;
  return (
    <section className="m-review-agent" data-agent-id={props.agent.agent_id}>
      <div className="m-review-agent-head">
        <span className="m-review-agent-title">{agentTitle(props.agent, taskContext(props.task))}</span>
        <span className="m-dim">{cliLabel(props.agent)}</span>
        {sum !== null && sum.files > 0 ? <span className="m-review-sum"><span className="m-add">+{sum.additions}</span> <span className="m-del">−{sum.deletions}</span></span> : null}
      </div>
      {changes.phase === "loading" ? <p className="m-dim">Loading changes…</p> : null}
      {changes.phase === "failed" ? <p className="m-dim" role="note">{changes.message}</p> : null}
      {changes.phase === "ready" && changes.list.files.length === 0 ? <p className="m-dim">No changes against {rangeLabel(changes.list)}.</p> : null}
      {changes.phase === "ready" && changes.list.files.length > 0 ? (
        <>
          <p className="m-dim m-review-range">{joinDisplayParts([`${sum!.files} ${sum!.files === 1 ? "file" : "files"}`, rangeLabel(changes.list), ...(changes.list.truncated ? ["list truncated"] : [])])}</p>
          <ul className="m-list">
            {groupChanges(changes.list.files).flatMap((group) => group.files.map((entry) => {
              const { dir, name } = splitPath(entry.path);
              return (
                <li key={`${group.status}:${entry.path}`}>
                  <button className="m-review-file" onClick={() => props.onOpen(entry)} aria-label={`${group.label} ${entry.path}`}>
                    <span className={`m-review-letter s-${entry.status}`} aria-hidden="true">{STATUS_LETTER[entry.status]}</span>
                    <span className="m-list-main"><span className="m-review-name">{name}</span>{dir !== "" ? <span className="m-dim m-review-dir">{dir}</span> : null}</span>
                    <span className="m-review-counts">{entry.binary ? <span className="m-dim">binary</span> : <><span className="m-add">+{entry.additions}</span> <span className="m-del">−{entry.deletions}</span></>}</span>
                  </button>
                </li>
              );
            }))}
          </ul>
        </>
      )
      : null}
    </section>
  );
}

type Loaded = { phase: "loading" } | { phase: "ready"; file: DiffFile } | { phase: "failed"; message: string };

/** One file's diff, full screen, with a way back to the list. */
export function DiffScreen(props: { bridge: KairosBridge; agentId: string; agentLabel: string; entry: DiffEntry; onBack: () => void }) {
  const [loaded, setLoaded] = useState<Loaded>({ phase: "loading" });
  useEffect(() => {
    let live = true;
    readDiff(props.bridge, props.agentId, props.entry.path, props.entry.old_path).then(
      (file) => { if (live) setLoaded({ phase: "ready", file }); },
      (error: unknown) => { if (live) setLoaded({ phase: "failed", message: reviewError(error) }); },
    );
    return () => { live = false; };
  }, [props.bridge, props.agentId, props.entry.path, props.entry.old_path]);
  return (
    <div className="m-screen m-file">
      <button className="m-back" onClick={props.onBack}>‹ Review</button>
      <div className="m-file-head">
        <div className="m-file-name">{props.entry.old_path !== null && props.entry.old_path !== props.entry.path ? `${props.entry.old_path} → ` : ""}{props.entry.path}</div>
        <div className="m-dim">{joinDisplayParts([props.agentLabel, props.entry.status, ""])}<span className="m-add">+{props.entry.additions}</span> <span className="m-del">−{props.entry.deletions}</span></div>
      </div>
      {loaded.phase === "loading" ? <Empty>Loading the diff…</Empty> : null}
      {loaded.phase === "failed" ? <div className="banner bad" role="alert">{loaded.message}</div> : null}
      {loaded.phase === "ready" ? <DiffBody file={loaded.file} /> : null}
    </div>
  );
}

function DiffBody(props: { file: DiffFile }) {
  const { file } = props;
  const notice = diffNotice(file);
  const lines = useMemo(() => (notice === null ? unifiedDiff(file.base_text, file.work_text) : null), [file, notice]);
  const invisible = invisibleChangeNotice(file);
  if (notice !== null) return <div className="banner" role="note">{notice}</div>;
  if (lines === null) return <div className="banner" role="note">The file changed too much to show here. Open it in Review on the {remoteHost()}.</div>;
  return (
    <>
      {invisible !== null ? <div className="banner" role="note">{invisible}</div> : null}
      {lines.length === 0 ? <Empty>No line changes.</Empty> : (
        <pre className="m-code m-diff m-review-diff">
          {lines.map((line, i) => line.kind === "hunk"
            ? <div key={i} className="m-hunk">{line.text}</div>
            : <div key={i} className={`m-dl ${line.kind}`}><span className="ln">{line.oldNo ?? ""}</span><span className="ln">{line.newNo ?? ""}</span><span className="m-dl-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>{line.text}</div>)}
        </pre>
      )}
    </>
  );
}

type Open = { kind: "diff"; agent: AgentView; entry: DiffEntry } | { kind: "file"; path: string } | null;

export function ReviewScreen(props: {
  bridge: KairosBridge;
  model: ListModel;
  selectedAgentId: string | null;
  files: FileNode;
  fileContents: Record<string, FileContent>;
}) {
  const state = useListState(props.model);
  const [chosen, setChosen] = useState<string | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [tick, setTick] = useState(0);
  const taskId = reviewTaskId(state.tasks, chosen, props.selectedAgentId);
  const task = state.tasks.find((t) => t.task_id === taskId) ?? null;
  const agents = reviewAgents(task);
  useEffect(() => {
    if (open !== null) return;
    const timer = setInterval(() => setTick((n) => n + 1), REVIEW_REFRESH_MS);
    return () => clearInterval(timer);
  }, [open]);

  if (open?.kind === "diff" && task !== null) {
    return <DiffScreen bridge={props.bridge} agentId={open.agent.agent_id} agentLabel={agentTitle(open.agent, taskContext(task))} entry={open.entry} onBack={() => setOpen(null)} />;
  }
  const file = open?.kind === "file" ? props.fileContents[open.path] : undefined;
  if (file !== undefined) return <FileViewer key={file.path} file={file} onBack={() => setOpen(null)} onOpen={(path) => setOpen({ kind: "file", path })} />;

  return (
    <div className="m-screen m-review">
      <div className="m-review-task">
        {state.tasks.length > 1 ? (
          <label className="m-review-picker">
            <span className="m-review-task-title">{task?.title ?? "No task"}</span>
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" /></svg>
            <select aria-label={`Task: ${task?.title ?? "none"}`} value={taskId ?? ""} onChange={(e) => { setChosen(e.target.value); setOpen(null); }}>
              {state.tasks.map((t) => <option key={t.task_id} value={t.task_id}>{joinDisplayParts([...(t.key != null ? [t.key] : []), t.title])}</option>)}
            </select>
          </label>
        ) : <span className="m-review-task-title">{task?.title ?? "No task"}</span>}
        <button className="m-small" onClick={() => setTick((n) => n + 1)} aria-label="Refresh changes">Refresh</button>
      </div>
      <section aria-label="Recent changes">
        <h3 className="m-ev-heading">Recent changes</h3>
        {task === null ? <Empty>No open tasks in this project.</Empty> : agents.length === 0 ? <Empty>This task has no agents yet, so nothing has changed.</Empty> : (
          <div className="m-review-agents">
            {agents.map((agent) => <AgentChanges key={agent.agent_id} bridge={props.bridge} agent={agent} task={task} tick={tick} onOpen={(entry) => setOpen({ kind: "diff", agent, entry })} />)}
          </div>
        )}
      </section>
      <FileBrowser root={props.files} onOpen={(path) => setOpen({ kind: "file", path })} missing={open?.kind === "file" ? open.path : null} />
    </div>
  );
}
