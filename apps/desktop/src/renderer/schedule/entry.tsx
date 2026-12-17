// KAI-128 lane 4: the Schedule entry points' shared parts: icons drawn inline (no SF Symbols),
// Focus Queue's help and subtitle text, the Process board's Schedule row card, and the hook every
// entry point reads the shared schedule model through. IconSchedule stands in for Focus Queue's
// `calendar.day.timeline.left`: a calendar page with timeline bars starting at its left edge.
// currentColor lets the tokens color it in both themes.
import { useContext, useSyncExternalStore } from "react";
import { BridgeContext, type KairosBridge } from "../bridge.js";
import { saveSettingsTab } from "../settings/model.js";
import { scheduleModelFor, type ScheduleModel, type ScheduleSnapshot } from "./model.js";
import { remoteHost } from "@kairos/domain/host";

export function IconSchedule(props: { size?: number }) {
  const size = props.size ?? 14;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="12" height="11" rx="2" />
      <path d="M5 1.8v2.4M11 1.8v2.4M2 6.5h12" />
      <path d="M4.5 9h5M4.5 11.5h3" />
    </svg>
  );
}

/** Focus Queue's trailing `arrow.right.to.line.compact`: the page is closed, a click opens it. */
export function IconOpenBeside(props: { size?: number }) {
  const size = props.size ?? 12;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.5 8h8M7.5 5l3 3-3 3M13.5 3v10" />
    </svg>
  );
}

/** Focus Queue's trailing `sidebar.trailing`: the page is open, a click closes it. */
export function IconPageOpen(props: { size?: number }) {
  const size = props.size ?? 12;
  return (
    <svg className="fq-icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M10 3v10" />
    </svg>
  );
}

/** "A timeline of …": Focus Queue's Schedule help, minus auto-decisions, with scheduled reports. */
/**
 * The Schedule page's "Open Reports settings" (a report clip's detail): Settings reopens on the last tab
 * chosen, so pick General, where the Reports cards live, before opening it.
 */
export function openReportsSettings(storage: { setItem(key: string, value: string): void } | null, openSettings: () => void): void {
  saveSettingsTab(storage, "general");
  openSettings();
}

export const SCHEDULE_HELP = `A timeline of scheduled launches, existing-agent resumes, scheduled reports, and heavy builds on this ${remoteHost()}. Drag to retime.`;

/** The Process board's Schedule card subtitle (ProjectTabView.swift scheduleRow). */
export const scheduleCardSubtitle = (count: number): string =>
  count === 0 ? "Timers, repeats, and daily jobs" : `${count} scheduled agent action${count === 1 ? "" : "s"}`;

/** The shared schedule model's snapshot (useSyncExternalStore with all three arguments). */
export function useScheduleSnapshot(model: ScheduleModel): ScheduleSnapshot {
  return useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
}

/**
 * Focus Queue's Project-tab Schedule row (ProjectTabView.swift scheduleRow): icon (accented while
 * open), "Schedule", the count subtitle, and a trailing icon that shows whether the page is open.
 */
export function ScheduleRowCard(props: { count: number; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`fq-card dev-row-card dev-schedule-card${props.open ? " on" : ""}`} onClick={props.onToggle} title={SCHEDULE_HELP}
      aria-label={props.open ? "Close schedule" : `Open schedule, ${props.count} scheduled`} aria-pressed={props.open}>
      <span className="dev-schedule-icon"><IconSchedule size={16} /></span>
      <span className="dev-row-card-text">
        <strong>Schedule</strong>
        <span className="dev-caption">{scheduleCardSubtitle(props.count)}</span>
      </span>
      <span className="spacer" />
      <span className="dev-schedule-trail">{props.open ? <IconPageOpen /> : <IconOpenBeside />}</span>
    </button>
  );
}

/** The Process board's card, on the app's bridge. Renders nothing outside a BridgeContext (tests). */
export function ProcessScheduleCard() {
  const bridge = useContext(BridgeContext);
  if (bridge === null) return null;
  return <ConnectedScheduleCard bridge={bridge} />;
}

function ConnectedScheduleCard(props: { bridge: KairosBridge }) {
  const model = scheduleModelFor(props.bridge);
  const snap = useScheduleSnapshot(model);
  return <ScheduleRowCard count={snap.scheduledCount} open={snap.pageOpen} onToggle={() => model.togglePage()} />;
}
