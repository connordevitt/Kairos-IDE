// KAI-128 lane 3: a clip's details popover and its hover card (Focus Queue's
// ScheduleClipDetail and ScheduleClipCard in ScheduleTimelineView.swift).
import type { CSSProperties, ReactNode } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import {
  buildStateText, buildTimesText, clipTime, cronDescription, intervalDescription, KIND_COLORS, KIND_INFO, OUTCOME_INFO, type TimelineClip, type TimelineJob, type TimelineOutcome,
} from "@kairos/domain/schedule";
import { KIND_ICONS } from "./icons.js";
import { remoteHost } from "@kairos/domain/host";

const lower = (text: string): string => text.toLowerCase();

const ESTIMATE_TEXT = { own: "Past runs of this job", similar: "Past runs of similar jobs", none: "No past run to go by" } as const;

/** KAI-246: who runs a heavy build, and when it should start and end. */
function buildRows(clip: TimelineClip, zone: string, zoneText: string): [string, string][] {
  const { job } = clip;
  const b = job.build!;
  const rows: [string, string][] = [["Status", buildStateText(b)]];
  if (job.taskKey !== null) rows.push(["Task", joinDisplayParts([job.taskKey, job.taskTitle ?? ""].filter((part) => part !== ""))]);
  rows.push(["Run by", b.who], ["Queued", clipTime(b.queuedAt, zone)]);
  if (b.startedAt !== null) rows.push(["Started", clipTime(b.startedAt, zone)]);
  rows.push(["Expected", buildTimesText(job, clip.start, zone)], ["Estimate", ESTIMATE_TEXT[b.estimate]], ["Zone", zoneText]);
  return rows;
}

/** The details grid's rows, in Focus Queue's order. */
export function detailRows(clip: TimelineClip, zone: string, zoneText: string, run: string): [string, string][] {
  const job = clip.job;
  if (job.build !== undefined) return buildRows(clip, zone, zoneText);
  const rows: [string, string][] = [["Type", joinDisplayParts([KIND_INFO[job.kind].label, lower(KIND_INFO[job.kind].explanation)])]];
  if (clip.outcome !== null) rows.push(["Outcome", joinDisplayParts([OUTCOME_INFO[clip.outcome].label, lower(OUTCOME_INFO[clip.outcome].explanation)])]);
  rows.push([clip.outcome === null ? "This run" : "Scheduled", clipTime(clip.start, zone)]);
  if (clip.outcome === null) rows.push(["Expected", job.expectedMs > 0 ? `${run} (estimate)` : "Instant"]);
  if (job.cron !== null) rows.push(["Repeats", `${cronDescription(job.cron)} on this ${remoteHost()}`]);
  else if (job.repeatMs !== null) rows.push(["Repeats", intervalDescription(job.repeatMs)]);
  if (job.taskId !== null) rows.push(["Task", job.taskKey ?? job.taskId.slice(0, 8)]);
  if (job.actionLabel !== null) rows.push(["Action", job.actionLabel]);
  if (job.targetLabel !== null) rows.push(["Target", job.targetLabel]);
  rows.push(["Zone", zoneText]);
  return rows;
}

export function ClipDetail(props: {
  clip: TimelineClip;
  zone: string;
  zoneText: string;
  run: string;
  busy?: boolean;
  onOpenTask?: (taskId: string) => void;
  onCancel?: (scheduleId: string) => void;
  onOpenReports?: () => void;
}) {
  const { clip } = props;
  const job = clip.job;
  const KindIcon = KIND_ICONS[job.kind];
  const cancellable = clip.outcome === null && (job.source.type === "launch" || job.source.type === "resume");
  const showsReports = clip.outcome === null && job.source.type === "report" && props.onOpenReports !== undefined;
  return (
    <div className="sch-detail-body">
      <div className="sch-detail-title">
        <span className="sch-detail-icon" style={{ color: KIND_COLORS[job.kind] }}><KindIcon size={14} /></span>
        <span>{job.title}</span>
      </div>
      <dl className="sch-detail-grid">
        {detailRows(clip, props.zone, props.zoneText, props.run).map(([label, value]) => (
          <div key={label} className="sch-detail-row"><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {job.detail !== "" ? <p className="sch-detail-text">{job.detail}</p> : null}
      <div className="sch-detail-actions">
        {job.taskId !== null && props.onOpenTask !== undefined ? (
          <button type="button" onClick={() => props.onOpenTask!(job.taskId!)}>Open task</button>
        ) : null}
        {showsReports ? <button type="button" onClick={props.onOpenReports}>Open Reports settings</button> : null}
        <span className="sch-spacer" />
        {cancellable && props.onCancel !== undefined ? (
          <button type="button" className="danger" disabled={props.busy === true} onClick={() => props.onCancel!(job.source.id)}>Cancel schedule</button>
        ) : null}
      </div>
    </div>
  );
}

/** The hover card for a truncated (or dragged) clip: its full label, never cut off. */
export function ClipCard(props: { job: TimelineJob; outcome: TimelineOutcome | null; when: string; run: string }): ReactNode {
  const { job } = props;
  return (
    <div className="sch-card" style={{ "--kind": KIND_COLORS[job.kind] } as CSSProperties} role="tooltip">
      <div className="sch-card-title">{job.title}</div>
      <div>{props.when}</div>
      {props.outcome !== null ? <div className="sch-card-detail">{props.run}</div>
        : job.build !== undefined ? <div>{props.run}</div> : <div>{job.expectedMs > 0 ? `${props.run} (estimate)` : "Instant: happens at this moment"}</div>}
      <div className="sch-card-hint">{job.build !== undefined ? "Click for details" : job.movable ? "Drag to retime · click for details" : "Read-only · click for details"}</div>
    </div>
  );
}
