// KAI-156: the notices `kairos notify` sent on a task (attention records of kind requested,
// reason notify), shown on its card on the Mac and the phone: title, body, who sent it, the
// attached Markdown file, and Dismiss (attention.set acknowledge, which resolves a notice).
// The Mac opens the file in the workbench (file root task: the copy kairosd stored under
// tasks/<KEY>/notices/); the phone, which has no workbench, reads it with attention.notice_file
// and shows it inline.
import { useState } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import type { AttentionRecord, TaskView } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { runCommand } from "../commands.js";
import { uuidv7 } from "../uuid.js";
import type { WorkbenchIntents } from "../workbench/intents.js";
import { MarkdownView } from "../viewers/MarkdownView.js";
import { IconDocument } from "./icons.js";
import { remoteHost } from "@kairos/domain/host";

export type NoticeFile = { name: string; path: string; bytes: number; sha256: string; source_path: string };
export type Notice = { title: string; body: string; file: NoticeFile | null; auto_clear_minutes?: number | null; viewed_at?: string | null; clear_unseen?: boolean };
export type NoticeItem = { record: AttentionRecord; notice: Notice; from: string | null };

const noticeOf = (record: AttentionRecord): Notice | null => {
  if (record["kind"] !== "requested" || record["reason"] !== "notify" || record["resolved_at"] != null) return null;
  const notice = record["notice"] as Notice | undefined;
  return notice !== undefined && typeof notice?.title === "string" ? notice : null;
};

/** The task's open notices, oldest first: its own (task-scoped) and its agents', each once. */
export function openNotices(task: Pick<TaskView, "attention" | "agents">): NoticeItem[] {
  const seen = new Set<string>();
  const out: NoticeItem[] = [];
  const agentName = (agentId: unknown): string | null => {
    const agent = (task.agents ?? []).find((a) => a.agent_id === agentId);
    if (agent === undefined) return null;
    const title = typeof (agent as { title?: unknown }).title === "string" ? ((agent as { title: string }).title).trim() : "";
    return title !== "" ? title : agent.provider;
  };
  const add = (record: AttentionRecord) => {
    const id = String(record["attention_id"]);
    const notice = noticeOf(record);
    if (notice === null || seen.has(id)) return;
    seen.add(id);
    out.push({ record, notice, from: agentName(record["agent_id"]) });
  };
  for (const record of (task.attention ?? []) as AttentionRecord[]) add(record);
  for (const agent of task.agents ?? []) for (const record of (agent.attention ?? []) as AttentionRecord[]) add(record);
  return out.sort((a, b) => String(a.record["raised_at"]).localeCompare(String(b.record["raised_at"])));
}

const viewedNoticeIds = new Set<string>();

/**
 * KAI-231: record that the user viewed a task's open notices (clicking the task or opening a
 * notice file), once per unseen notice id, so auto-clear countdowns can begin.
 */
export function markTaskNoticesViewed(
  bridge: Pick<KairosBridge, "ksp">,
  task: Pick<TaskView, "task_id" | "attention" | "agents">,
  seen: Set<string> = viewedNoticeIds,
): void {
  if (typeof bridge.ksp?.call !== "function") return;
  const unseen = openNotices(task).filter((item) => {
    const id = String(item.record["attention_id"]);
    if (seen.has(id)) return false;
    return typeof item.notice.viewed_at !== "string" || item.notice.viewed_at.trim() === "";
  });
  if (unseen.length === 0) return;
  for (const item of unseen) seen.add(String(item.record["attention_id"]));
  void bridge.ksp.call("attention.notice_view", { command_id: uuidv7(), task_id: task.task_id }).catch(() => {
    for (const item of unseen) seen.delete(String(item.record["attention_id"]));
  });
}

export function NoticeList(props: {
  bridge: KairosBridge;
  task: Pick<TaskView, "task_id" | "attention" | "agents">;
  intents: WorkbenchIntents;
  /** The phone has no workbench: show the file inline instead of opening it. */
  inlineFiles?: boolean;
}) {
  const items = openNotices(props.task);
  if (items.length === 0) return null;
  return (
    <ul className="fq-notices" aria-label="Notices">
      {items.map((item) => <NoticeRow key={String(item.record["attention_id"])} {...props} item={item} />)}
    </ul>
  );
}

function NoticeRow(props: { bridge: KairosBridge; task: Pick<TaskView, "task_id" | "attention" | "agents">; intents: WorkbenchIntents; inlineFiles?: boolean; item: NoticeItem }) {
  const { record, notice, from } = props.item;
  const [phase, setPhase] = useState<"idle" | "busy" | "done">("idle");
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState<{ text: string | null; loading: boolean } | null>(null);
  const file = notice.file;
  const dismiss = () => {
    if (phase !== "idle") return;
    setPhase("busy"); setError(null);
    void runCommand({
      type: "attention.set",
      progressLabel: "Dismissing…",
      call: (type, body) => props.bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] }),
      onPhase: (p) => {
        if (p.phase === "done") setPhase("done");
        else if (p.phase === "failed") { setPhase("idle"); setError(p.message); }
      },
    }).catch((reason: unknown) => { setPhase("idle"); setError((reason as Error).message); });
  };
  const openFile = () => {
    if (file === null) return;
    markTaskNoticesViewed(props.bridge, props.task);
    if (props.inlineFiles !== true) {
      props.intents.openDocument({ kind: "task", task_id: props.task.task_id }, file.path, file.name);
      return;
    }
    if (shown !== null) { setShown(null); return; }
    setShown({ text: null, loading: true });
    props.bridge.ksp.call("attention.notice_file", { attention_id: record["attention_id"] })
      .then((answer) => setShown({ text: typeof answer["text"] === "string" ? answer["text"] : null, loading: false }))
      .catch(() => setShown({ text: null, loading: false }));
  };
  if (phase === "done") return null;
  const when = typeof record["raised_at"] === "string" ? new Date(record["raised_at"]).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
  return (
    <li className="fq-notice">
      <div className="fq-notice-head">
        <span className="fq-notice-title">{notice.title}</span>
        <span className="fq-notice-meta">{joinDisplayParts([from, when].filter((x): x is string => x !== null && x !== ""))}</span>
      </div>
      {notice.body.trim() !== "" ? <p className="fq-notice-body">{notice.body}</p> : null}
      <div className="fq-notice-actions">
        {file !== null ? (
          <button type="button" className="fq-notice-file-pill" onClick={openFile} title={`Open the attached file (${file.path})`}>
            <IconDocument />
            <span>{props.inlineFiles === true && shown !== null ? `Hide ${file.name}` : `Open ${file.name}`}</span>
          </button>
        ) : null}
        <button type="button" className="fq-link" onClick={dismiss} disabled={phase === "busy"}>{phase === "busy" ? "Dismissing…" : "Dismiss"}</button>
        {error !== null ? <span className="mark-error">{error}</span> : null}
      </div>
      {shown !== null ? (
        <div className="fq-notice-file">
          {shown.loading ? <p className="muted">Loading…</p>
            : shown.text === null ? <p className="muted">The attached file is no longer on the {remoteHost()}.</p>
            : <MarkdownView source={shown.text} documentPath={file?.path ?? ""} />}
        </div>
      ) : null}
    </li>
  );
}
