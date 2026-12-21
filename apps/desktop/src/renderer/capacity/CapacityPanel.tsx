// KAI-129: Focus Queue's CapacityPanelView (CapacityView.swift): the compact hardware and budget
// readout above the queue's tabs and at the top of the New Task sheet. Advisory only; it never
// blocks a launch. Shown only while Settings › General › Capacity panel is on.
import { gigabytes, compactTokens, meterTone, READINESS_HEADLINES, type CapacityTrend } from "@kairos/domain/capacity";
import { useSyncExternalStore, type ReactNode } from "react";
import { ScheduledLink } from "../queue/ProjectHeader.js";
import { IconBolt, IconPerson, IconSwap, IconTrendEasing, IconTrendRising, IconTrendSteady } from "../queue/icons.js";
import { useViewPrefs } from "../shell/view-prefs.js";
import { capacityFeedFor, currentTip, INITIAL_CAPACITY, type CapacityState } from "./model.js";

const TREND: Record<CapacityTrend, { icon: () => ReactNode; text: string }> = {
  rising: { icon: IconTrendRising, text: "Load rising" },
  steady: { icon: IconTrendSteady, text: "Steady" },
  easing: { icon: IconTrendEasing, text: "Easing" },
};

function Meter(props: { label: string; fraction: number; detail: string }) {
  const width = `${Math.max(3, Math.min(1, props.fraction) * 100)}%`;
  return (
    <div className="capacity-meter">
      <div className="capacity-meter-head">
        <span className="capacity-meter-label">{props.label}</span>
        <span className="capacity-meter-detail">{props.detail}</span>
      </div>
      <div className="capacity-bar" role="meter" aria-label={props.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(props.fraction * 100)}>
        <div className={`capacity-bar-fill tone-${meterTone(props.fraction)}`} style={{ width }} />
      </div>
    </div>
  );
}

export type CapacityPanelViewProps = { state: CapacityState; scheduledCount?: number; onOpenSchedule?: (() => void) | undefined; /** KAI-191: the cluster node whose load this is; its name leads the headline. */ node?: string | undefined };

/** The panel for one feed state; split out so tests render it without a feed. */
export function CapacityPanelView(props: CapacityPanelViewProps) {
  const { snapshot, advice, trend } = props.state;
  const { node } = props;
  const tip = currentTip(props.state);
  const Trend = TREND[trend];
  let body: ReactNode;
  if (snapshot !== null && advice !== null) {
    body = (
      <>
        <div className="capacity-head">
          <span className={`capacity-dot readiness-${advice.readiness}`} aria-hidden="true" />
          {node === undefined ? null : <span className="capacity-node" title={node}>{node}</span>}
          <span className="capacity-headline">{READINESS_HEADLINES[advice.readiness]}</span>
          {/* Scheduled launches are this Mac's, so a node's panel leaves them out. */}
          {node === undefined ? <ScheduledLink count={props.scheduledCount ?? 0} {...(props.onOpenSchedule === undefined ? {} : { onOpen: props.onOpenSchedule })} /> : null}
          <span className="spacer" />
          <span className="capacity-trend"><Trend.icon />{Trend.text}</span>
        </div>
        <div className="capacity-meters">
          <Meter label="CPU" fraction={snapshot.cpuUsedFraction} detail={`${Math.round(snapshot.cpuUsedFraction * 100)}% · ${snapshot.cpuCoreCount} cores`} />
          <Meter label="Memory" fraction={snapshot.memoryUsedFraction} detail={`${gigabytes(snapshot.memoryUsedBytes)}/${gigabytes(snapshot.memoryTotalBytes)} GB`} />
        </div>
        {snapshot.tokensLast5Hours > 0 || snapshot.liveAgentCount > 0 || snapshot.swapUsedBytes > 0 ? (
          <div className="capacity-facts">
            {snapshot.tokensLast5Hours > 0 ? <span><IconBolt />~{compactTokens(snapshot.tokensLast5Hours)} tokens · 5h</span> : null}
            {snapshot.liveAgentCount > 0 ? <span>{node === undefined ? <><IconPerson />{snapshot.liveAgentCount} live</> : <>{snapshot.liveAgentCount} Kairos job{snapshot.liveAgentCount === 1 ? "" : "s"}</>}</span> : null}
            {snapshot.swapUsedBytes > 0 ? <span><IconSwap />swap {gigabytes(snapshot.swapUsedBytes)} GB</span> : null}
          </div>
        ) : null}
        {tip !== null ? <p className="capacity-tip" key={tip} title={tip}>{tip}</p> : null}
      </>
    );
  } else if (props.state.note !== null) {
    body = <p className="capacity-note">{props.state.note}</p>;
  } else {
    body = <div className="capacity-loading"><span className="capacity-spinner" aria-hidden="true" />{node === undefined ? "Reading machine load…" : `Reading ${node}…`}</div>;
  }
  return <section className="capacity-panel" aria-label={node === undefined ? "Machine capacity estimate" : `Capacity estimate for ${node}`}>{body}</section>;
}

type LivePanelProps = {
  bridge: Parameters<typeof capacityFeedFor>[0]; scheduledCount?: number; onOpenSchedule?: (() => void) | undefined;
  /** KAI-191: show this cluster node instead of this Mac. */
  node?: string | undefined;
  /** KAI-191: the sheet launches on another Mac, whose load Kairos does not read; say so instead of showing this Mac's. */
  otherMac?: string | undefined;
};

/** The live panel: subscribes to the bridge's shared feed while mounted. */
export function CapacityPanel(props: LivePanelProps) {
  return props.otherMac === undefined ? <FeedPanel {...props} />
    : <CapacityPanelView state={{ ...INITIAL_CAPACITY, note: `Kairos does not read ${props.otherMac}'s load.` }} />;
}

function FeedPanel(props: LivePanelProps) {
  const feed = capacityFeedFor(props.bridge, props.node);
  const state = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  return <CapacityPanelView state={state} node={props.node} {...(props.scheduledCount === undefined ? {} : { scheduledCount: props.scheduledCount })} onOpenSchedule={props.onOpenSchedule} />;
}

/** The panel when Settings turns it on, else nothing (and no requests). */
export function OptionalCapacityPanel(props: Parameters<typeof CapacityPanel>[0]) {
  return useViewPrefs().capacityPanel ? <CapacityPanel {...props} /> : null;
}
