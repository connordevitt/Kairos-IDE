// Mobile counterpart: mobile/ScheduleScreen.tsx (parity.ts row "Schedule").
// KAI-128 lane 3: Focus Queue's Schedule panel (Sources/ECCFocusQueue/ScheduleTimelineView.swift)
// as a page over the workbench, like the task map (taskmap/TaskMapPage.tsx). An arrangement view
// of every scheduled job: each lane is the task a job acts on (app jobs share one lane). Drag a
// clip to retime it, click it for details. Zooming keeps the selected clip centered, or now at
// the leading edge; the past two days are reachable by scrolling back.
//
// Lane 4 mounts it from App.tsx and owns the data (contract.ts): this file never fetches.
import { isAppProject } from "@kairos/domain/project-rules";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import {
  KIND_COLORS, KIND_INFO, JOB_KINDS, movedFireDate, movedStatus, OUTCOME_COLORS, OUTCOME_INFO, processTimeZone, RUN_OUTCOMES, rangeLabel,
  SCHEDULE_RANGES, snapMinutes, zoneLabel, zoneShortName, type ScheduleRangeHours, type TimelineClip, type TimelineMove,
} from "@kairos/domain/schedule";
import { useNow } from "../hooks.js";
import { MenuButton, type MenuItem } from "../queue/Menu.js";
import type { SchedulePageProps } from "./contract.js";
import { ClipDetail } from "./ClipDetail.js";
import { IconClose, IconGlobe, IconReload, IconSchedule, IconZoomIn, IconZoomOut, OUTCOME_ICONS } from "./icons.js";
import { clipText, Lane, type ClipHandlers, type ClipState } from "./Lane.js";
import { arrange, METRICS } from "./layout.js";
import { readSchedulePrefs, saveSchedulePrefs, type SchedulePrefs } from "./prefs.js";
import { Grid, Ruler } from "./Ruler.js";
import { remoteHost } from "@kairos/domain/host";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DRAG_THRESHOLD = 4;
const POPOVER_WIDTH = 300;

/** Focus Queue's zone choices after "This Mac". */
export const ZONE_CHOICES = [
  "UTC", "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York",
  "Europe/London", "Europe/Berlin", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney",
] as const;

export const EMPTY_TEXT = "Schedule an agent from the new-task form, run `kairos schedule add`, or turn on a scheduled report in Settings.";
export const UNSUPPORTED_TEXT = "This kairosd is older than the Schedule panel. Scheduled report runs still show; agent schedules appear after the next kairosd update.";

/** Lane 4 may add this prop to contract.ts; the report popover offers it only when present. */
type Props = SchedulePageProps & { openReportSettings?: () => void; embedded?: boolean };

type Drag = { clipId: string; pointerId: number; x0: number; moved: boolean };

export function SchedulePage(props: Props) {
  const now = useNow(30_000);
  return <ScheduleView {...props} now={now} />;
}

/** The page at a given `now` (SchedulePage refreshes it every 30 seconds). */
export function ScheduleView(props: Props & { now: number }) {
  const { data, actions, now } = props;
  const [prefs, setPrefsState] = useState<SchedulePrefs>(() => readSchedulePrefs());
  const setPrefs = (patch: Partial<SchedulePrefs>) => setPrefsState((p) => { const next = { ...p, ...patch }; saveSchedulePrefs(next); return next; });
  const macZone = useMemo(() => processTimeZone(), []);
  const zone = prefs.zone === "" ? macZone : prefs.zone;
  const [zoom, setZoom] = useState(0);
  const [width, setWidth] = useState(0);
  const [view, setView] = useState({ left: 0, width: 0 });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ clipId: string; left: number; top: number; anchor: DOMRect; measured: boolean } | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusAt, setFocusAt] = useState<number | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [offsets, setOffsets] = useState<ReadonlyMap<string, number>>(new Map());
  const [nudge, setNudge] = useState<{ clipId: string; steps: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [scrollRequest, setScrollRequest] = useState({ serial: 1, animated: false });
  const bump = (animated: boolean) => setScrollRequest((r) => ({ serial: r.serial + 1, animated }));
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);

  const project = props.projects.find((p) => p.id === props.selectedProjectId) ?? null;
  // KAI-187: All, the app-scope project, always shows every project's jobs.
  const appScope = isAppProject(props.selectedProjectId);
  const scopeProjectId = prefs.allProjects || appScope ? null : props.selectedProjectId;
  const layout = useMemo(() => arrange({ data, projects: props.projects, scopeProjectId, now, width, rangeHours: prefs.rangeHours, zoomSlider: zoom, zone, macZone }),
    [data, props.projects, scopeProjectId, now, width, prefs.rangeHours, zoom, zone, macZone]);
  const { window: win, pxPerMs, contentWidth } = layout;
  const allClips = useMemo(() => layout.groups.flatMap((g) => g.tracks.flatMap((t) => t.clips)), [layout]);
  const clipById = useMemo(() => new Map(allClips.map((c) => [c.id, c])), [allClips]);
  // A clip that is gone (cancelled, fired, reloaded away) drops its popover and selection.
  const activeDetail = detail !== null && clipById.has(detail.clipId) ? detail : null;
  const activeSelectedId = selectedId !== null && clipById.has(selectedId) ? selectedId : null;
  const step = snapMinutes(pxPerMs * HOUR);
  // The scroll view mounts only for the loaded, non-error, non-empty body.
  const hasBody = data.error === null && data.loaded && layout.groups.length > 0;

  // ---------------------------------------------------------------- scrolling
  const scrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (el === null || typeof ResizeObserver === "undefined") return;
    const measure = () => { setWidth(el.clientWidth); setView({ left: el.scrollLeft, width: el.clientWidth }); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasBody]);
  const frame = useRef(0);
  const onScroll = () => {
    if (frame.current !== 0) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      const el = scrollRef.current;
      if (el !== null) setView({ left: el.scrollLeft, width: el.clientWidth });
    });
  };
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  // A selected clip is centered; otherwise now sits at the leading edge after the lead-in.
  const applied = useRef(0);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el === null || width === 0 || applied.current === scrollRequest.serial) return;
    applied.current = scrollRequest.serial;
    const visible = width - METRICS.headerWidth;
    const x = focusAt !== null ? (focusAt - win.start) * pxPerMs - visible / 2 : (now - win.start) * pxPerMs - METRICS.nowLeadIn;
    const left = Math.min(Math.max(0, x), Math.max(0, contentWidth - visible));
    if (scrollRequest.animated && typeof el.scrollTo === "function") el.scrollTo({ left, behavior: "smooth" });
    else el.scrollLeft = left;
    setView({ left, width: el.clientWidth });
  }, [scrollRequest, width, focusAt, win.start, pxPerMs, now, contentWidth]);

  // Only ruler marks and grid lines near the visible part draw.
  const visibleRange = useMemo(() => {
    const span = Math.max(view.width, 800);
    const from = view.left - span, to = view.left + 2 * span;
    return { start: win.start + Math.max(0, from) / pxPerMs, end: Math.min(win.end, win.start + to / pxPerMs) };
  }, [view, win, pxPerMs]);

  // ---------------------------------------------------------------- selection and popover
  const closeDetail = useCallback(() => setDetail(null), []);
  const select = (clip: TimelineClip, element: HTMLElement) => {
    setHoveredId(null);
    setSelectedId(clip.id);
    setFocusAt(clip.start);
    bump(true);
    const rect = element.getBoundingClientRect();
    setDetail({ clipId: clip.id, ...popoverPosition(rect, 0), anchor: rect, measured: false });
  };
  const clearSelection = () => { setSelectedId(null); setFocusAt(null); setDetail(null); };
  const popover = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (activeDetail === null || activeDetail.measured || popover.current === null) return;
    setDetail({ ...activeDetail, ...popoverPosition(activeDetail.anchor, popover.current.getBoundingClientRect().height), measured: true });
  }, [activeDetail]);
  useEffect(() => {
    if (activeDetail === null) return;
    const outside = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target === null || popover.current?.contains(target) || target.closest(".sch-clip") !== null) return;
      setDetail(null);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [activeDetail]);

  // ---------------------------------------------------------------- moving
  const commit = async (clip: TimelineClip, offsetPx: number) => {
    const job = clip.job;
    const target = clip.start + offsetPx / pxPerMs;
    const move: TimelineMove = movedFireDate(job, clip.start, target, step, Date.now(), zone);
    setOffsets((m) => new Map(m).set(clip.id, offsetPx));
    let result: { ok: true } | { ok: false; error: string };
    try {
      if (move.type === "cron") {
        result = job.source.type === "report" ? await actions.retimeReport(job.source.id, move.at_minute, move.weekday) : { ok: false, error: "This job cannot move." };
      } else {
        result = job.source.type === "launch" || job.source.type === "resume" ? await actions.retime(job.source.id, move.fireAt) : { ok: false, error: "This job cannot move." };
      }
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    setOffsets((m) => { const next = new Map(m); next.delete(clip.id); return next; });
    if (!result.ok) { setStatus(`${job.title} could not move. ${result.error}`.trim()); return; }
    if (selectedId === clip.id) setFocusAt(move.type === "cron" ? move.at : move.fireAt);
    setStatus(movedStatus(job, move, zone));
    actions.reload();
  };

  const handlers: ClipHandlers = {
    onClick: (clip, element) => {
      if (suppressClick.current) { suppressClick.current = false; return; }
      select(clip, element);
    },
    onPointerDown: (clip, e: ReactPointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0 || !clip.job.movable || clip.outcome !== null) return;
      drag.current = { clipId: clip.id, pointerId: e.pointerId, x0: e.clientX, moved: false };
      // A synthetic pointer (the demo harness) has nothing to capture.
      try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* capture is best-effort */ }
    },
    onPointerMove: (clip, e) => {
      const d = drag.current;
      if (d === null || d.clipId !== clip.id || d.pointerId !== e.pointerId) return;
      const dx = e.clientX - d.x0;
      if (!d.moved && Math.abs(dx) <= DRAG_THRESHOLD) return;
      if (!d.moved) { d.moved = true; setDetail(null); setNudge(null); }
      setOffsets((m) => new Map(m).set(clip.id, dx));
    },
    onPointerUp: (clip, e) => {
      const d = drag.current;
      if (d === null || d.clipId !== clip.id || d.pointerId !== e.pointerId) return;
      drag.current = null;
      try { e.currentTarget.releasePointerCapture?.(e.pointerId); } catch { /* release is best-effort */ }
      if (!d.moved) return;
      suppressClick.current = true;
      if (e.type === "pointercancel") { setOffsets((m) => { const next = new Map(m); next.delete(clip.id); return next; }); return; }
      void commit(clip, e.clientX - d.x0);
    },
    onKeyDown: (clip, e: ReactKeyboardEvent<HTMLButtonElement>) => {
      const movable = clip.job.movable && clip.outcome === null;
      if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && movable) {
        e.preventDefault();
        const steps = (nudge?.clipId === clip.id ? nudge.steps : 0) + (e.key === "ArrowRight" ? 1 : -1);
        setDetail(null);
        setNudge({ clipId: clip.id, steps });
        setOffsets((m) => new Map(m).set(clip.id, steps * step * MINUTE * pxPerMs));
        return;
      }
      if (e.key === "Enter" && nudge?.clipId === clip.id) {
        e.preventDefault();
        const steps = nudge.steps;
        setNudge(null);
        if (steps === 0) { setOffsets((m) => { const next = new Map(m); next.delete(clip.id); return next; }); return; }
        void commit(clip, steps * step * MINUTE * pxPerMs);
      }
    },
    onHover: (clipId) => setHoveredId(clipId),
  };
  const cancelNudge = () => {
    if (nudge === null) return false;
    setOffsets((m) => { const next = new Map(m); next.delete(nudge.clipId); return next; });
    setNudge(null);
    return true;
  };

  const cancel = async (scheduleId: string, title: string) => {
    setBusy(true);
    try {
      const result = await actions.cancel(scheduleId);
      if (result.ok) { setDetail(null); setStatus(`${title} was cancelled.`); actions.reload(); }
      else setStatus(`${title} could not be cancelled. ${result.error}`);
    } catch (error) {
      setStatus(`${title} could not be cancelled. ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  // ---------------------------------------------------------------- Escape
  // Escape closes a popover or a pending nudge first, then the page (TaskMapPage's rule), and
  // leaves an open menu or a modal sheet alone.
  const pageRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!props.embedded) pageRef.current?.focus({ preventScroll: true }); }, [props.embedded]);
  const escapeState = useRef({ detail: false, cancelNudge, close: props.close });
  useEffect(() => { escapeState.current = { detail: activeDetail !== null, cancelNudge, close: props.close }; });
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[aria-modal="true"]') !== null || document.querySelector(".fq-menu") !== null) return;
      const target = e.target instanceof Node ? e.target : null;
      if (target !== null && target !== document.body && pageRef.current?.contains(target) !== true) return;
      e.preventDefault();
      const s = escapeState.current;
      if (s.detail) { setDetail(null); return; }
      if (s.cancelNudge()) return;
      s.close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // ---------------------------------------------------------------- controls
  const changeZoom = (value: number) => { setZoom(value); bump(false); };
  const changeRange = (hours: ScheduleRangeHours) => { setPrefs({ rangeHours: hours }); bump(false); };
  const changeScope = (all: boolean) => { setPrefs({ allProjects: all }); bump(false); };
  const scopeItems = (): MenuItem[] => [
    { label: project === null ? "This project" : `This project · ${project.name}`, checked: !prefs.allProjects, onSelect: () => changeScope(false) },
    { label: "All projects", checked: prefs.allProjects, onSelect: () => changeScope(true) },
  ];
  const zoneItems = (): MenuItem[] => [
    { label: joinDisplayParts([`This ${remoteHost()}`, zoneLabel(macZone, now)]), checked: prefs.zone === "", onSelect: () => setPrefs({ zone: "" }) },
    { kind: "separator" },
    ...ZONE_CHOICES.map((id): MenuItem => ({ label: joinDisplayParts([id.replaceAll("_", " "), zoneLabel(id, now)]), checked: prefs.zone === id, onSelect: () => setPrefs({ zone: id }) })),
  ];
  const scopeLabel = appScope ? "All projects" : props.selectedProjectId === null || !prefs.allProjects ? (project === null ? "This project" : `This project · ${project.name}`) : "All projects";

  const builds = data.builds ?? [];
  const count = layout.jobs.length - layout.jobs.filter((job) => job.build !== undefined).length;
  const waitingBuilds = builds.filter((b) => b.state === "waiting").length;
  const runningBuilds = builds.length - waitingBuilds;
  const detailClip = activeDetail === null ? undefined : clipById.get(activeDetail.clipId);
  const laneTop = METRICS.rulerHeight + 1;
  const bodyHeight = layout.groups.reduce((h, g) => h + (layout.showsGroupTitles ? METRICS.groupHeight : 0) + g.tracks.reduce((s, t) => s + t.height + 1, 0), 0);
  const clipState: ClipState = { selectedId: activeSelectedId, detailId: activeDetail?.clipId ?? null, hoveredId, offsets };

  let body;
  if (data.error !== null) {
    body = (
      <div className="sch-state" role="alert">
        <p className="sch-state-title">The schedule could not load.</p>
        <p className="sch-state-text">{data.error}</p>
        <button type="button" onClick={actions.reload}>Retry</button>
      </div>
    );
  } else if (!data.loaded) {
    body = <div className="sch-state"><p className="sch-state-text">Loading…</p></div>;
  } else if (layout.groups.length === 0) {
    body = (
      <div className="sch-state">
        <span className="sch-state-icon"><IconSchedule size={28} /></span>
        <p className="sch-state-title">Nothing scheduled</p>
        <p className="sch-state-text">{EMPTY_TEXT}</p>
      </div>
    );
  } else {
    body = (
      <div className="sch-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="sch-canvas" style={{ width: METRICS.headerWidth + contentWidth }}>
          <div className="sch-row sch-ruler-row">
            <div className="sch-head sch-zone-head" style={{ height: METRICS.rulerHeight }}>
              <span className="sch-zone-title">Times in {zoneShortName(now, zone)}</span>
              <span className="sch-zone-sub">{prefs.zone === "" ? zoneLabel(zone, now) : `This ${remoteHost()}: ${zoneLabel(macZone, now)}`}</span>
            </div>
            <Ruler window={win} visible={visibleRange} pxPerMs={pxPerMs} now={now} zone={zone} width={contentWidth} />
          </div>
          <Grid window={win} visible={visibleRange} pxPerMs={pxPerMs} now={now} zone={zone} top={laneTop} height={bodyHeight} width={contentWidth} />
          {layout.groups.map(({ group, tracks }) => (
            <div key={group.id} className="sch-group" role="group" aria-label={group.title}>
              {layout.showsGroupTitles ? (
                <div className="sch-row sch-group-row" style={{ height: METRICS.groupHeight }}>
                  <div className="sch-head sch-group-title">{group.title}</div>
                  <div className="sch-group-band" style={{ width: contentWidth }} />
                </div>
              ) : null}
              {tracks.map((item) => (
                <div key={item.track.id} className="sch-row sch-lane-row" style={{ height: item.height }}>
                  {item.track.taskId !== null ? (
                    <button type="button" className="sch-head sch-lane-head" title={`Open ${item.track.title}`} onClick={() => props.openTask(item.track.taskId!)}>
                      <span className="sch-lane-title">{item.track.title}</span>
                      <span className="sch-lane-sub">{item.track.subtitle}</span>
                    </button>
                  ) : (
                    <div className="sch-head sch-lane-head" title={item.track.subtitle}>
                      <span className="sch-lane-title">{item.track.title}</span>
                      <span className="sch-lane-sub">{item.track.subtitle}</span>
                    </div>
                  )}
                  <Lane item={item} window={win} pxPerMs={pxPerMs} width={contentWidth} zone={zone} state={clipState} handlers={handlers}
                    onEmptyClick={clearSelection} />
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className={`schedule-page${props.embedded ? " embedded" : ""}`} ref={pageRef} tabIndex={-1} aria-label="Schedule">
      {props.embedded ? null : (
        <header className="sch-header">
          <span className="sch-header-icon"><IconSchedule /></span>
          <div className="sch-heading">
            <span className="sch-title">Schedule</span>
            <span className="sch-sub">{joinDisplayParts([`${count} scheduled job${count === 1 ? "" : "s"}`, ...(builds.length === 0 ? [] : [`${runningBuilds} build${runningBuilds === 1 ? "" : "s"} running, ${waitingBuilds} waiting`])])}</span>
          </div>
          <span className="sch-spacer" />
          <button type="button" className="sch-icon-button" aria-label="Reload schedule" title="Reload scheduled jobs" onClick={actions.reload}><IconReload /></button>
          <button type="button" className="sch-icon-button" aria-label="Close schedule" title="Close schedule (Esc)" onClick={props.close}><IconClose /></button>
        </header>
      )}
      <div className="sch-controls">
        <div className="sch-controls-group">
          <MenuButton className="sch-menu" label={<>{scopeLabel} <span className="sch-caret" aria-hidden="true">▾</span></>} ariaLabel={`Projects: ${scopeLabel}`}
            title="Show jobs for the selected project, or for every project" disabled={props.selectedProjectId === null || appScope} items={scopeItems} />
          <div className="fq-segmented sch-range" role="radiogroup" aria-label="Range" title="How far ahead of now the timeline shows">
            {SCHEDULE_RANGES.map((h) => (
              <button key={h} type="button" role="radio" aria-checked={prefs.rangeHours === h} className={prefs.rangeHours === h ? "on" : ""} onClick={() => changeRange(h)}>{rangeLabel(h)}</button>
            ))}
          </div>
        </div>
        <div className="sch-controls-group sch-controls-end">
          <label className="sch-zoom" title="Zoom in on the timeline. Keeps the selected clip centered, or now at the left edge.">
            <IconZoomOut />
            <input type="range" min={0} max={1} step={0.01} value={zoom} aria-label="Zoom" onChange={(e) => changeZoom(Number(e.target.value))} />
            <IconZoomIn />
          </label>
          <span className="sch-spacer" />
          <MenuButton className="sch-menu" align="end" label={<><IconGlobe /> {zoneLabel(zone, now)}</>} ariaLabel={`Time zone, ${zoneLabel(zone, now)}`}
            title={`Show times in another zone. Jobs still run on this ${remoteHost()}'s clock.`} items={zoneItems} />
          {props.embedded ? <button type="button" className="sch-icon-button" aria-label="Reload schedule" title="Reload scheduled jobs" onClick={actions.reload}><IconReload /></button> : null}
        </div>
      </div>
      {data.unsupported ? <div className="sch-note" role="note">{UNSUPPORTED_TEXT}</div> : null}
      {status !== null ? <div className="sch-status" role="status">{status}</div> : null}
      <div className="sch-body">{body}</div>
      <Legend />
      {activeDetail !== null && detailClip !== undefined ? (
        <div ref={popover} className="sch-popover" role="dialog" aria-label={`${detailClip.job.title} details`} style={{ left: activeDetail.left, top: activeDetail.top, width: POPOVER_WIDTH, visibility: activeDetail.measured ? "visible" : "hidden" }}>
          <ClipDetail clip={detailClip} zone={zone} zoneText={zoneLabel(zone, now)} run={clipText(detailClip, 0, pxPerMs, zone).run} busy={busy}
            onOpenTask={(taskId) => { closeDetail(); props.openTask(taskId); }}
            onCancel={(id) => void cancel(id, detailClip.job.title)}
            {...(props.openReportSettings !== undefined ? { onOpenReports: () => { closeDetail(); props.openReportSettings!(); } } : {})} />
        </div>
      ) : null}
    </div>
  );
}

/** Below the clip, or above it when the window is too short; inside the window either way. */
function popoverPosition(anchor: { left: number; top: number; bottom: number }, height: number): { left: number; top: number } {
  const vw = typeof window === "undefined" ? 1440 : window.innerWidth, vh = typeof window === "undefined" ? 900 : window.innerHeight;
  const left = Math.max(8, Math.min(anchor.left, vw - POPOVER_WIDTH - 8));
  let top = anchor.bottom + 6;
  if (top + height > vh - 8) {
    const above = anchor.top - 6 - height;
    top = above >= 8 ? above : Math.max(8, vh - 8 - height);
  }
  return { left, top };
}

/** Line 1: each kind's swatch and meaning. Line 2: the past-run outcomes. */
export function Legend() {
  return (
    <div className="sch-legend">
      <div className="sch-legend-line">
        {JOB_KINDS.map((kind) => (
          <span key={kind} className="sch-legend-item"><span className="sch-swatch" style={{ background: KIND_COLORS[kind] }} />{KIND_INFO[kind].label} · {KIND_INFO[kind].explanation.toLowerCase()}</span>
        ))}
      </div>
      <div className="sch-legend-line">
        <span>Past runs:</span>
        {RUN_OUTCOMES.map((outcome) => {
          const Icon = OUTCOME_ICONS[outcome];
          return <span key={outcome} className="sch-legend-item"><span style={{ color: OUTCOME_COLORS[outcome] }}><Icon size={10} /></span>{OUTCOME_INFO[outcome].label.toLowerCase()} · {OUTCOME_INFO[outcome].explanation.toLowerCase()}</span>;
        })}
      </div>
    </div>
  );
}
