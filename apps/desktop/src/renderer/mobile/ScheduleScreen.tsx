// Mobile counterpart of the desktop Schedule page (schedule/SchedulePage.tsx, KAI-128), reached
// from the Tasks tab's top-bar Schedule button. Same data, from the same shared store
// (schedule/model.ts): pending launches, existing-agent resumes, and scheduled reports, then the
// last 2 days of runs with Focus Queue's outcome badges. A phone lists them by day instead of the
// wide timeline. Tapping a row shows its details, with "Cancel schedule" for launches and resumes
// when the device may operate. Report schedules move only on the Mac (a phone may not read or set
// reports: their KSP rows have no remote access), so the phone shows the ones it can read.
import { useEffect, useMemo, useState } from "react";
import { joinDisplayParts } from "@kairos/domain/format-status";
import { KIND_COLORS } from "@kairos/domain/schedule";
import type { KairosBridge } from "../bridge.js";
import { useNow } from "../hooks.js";
import { useScheduleSnapshot } from "../schedule/entry.js";
import { LIST_PARAMS } from "../api/schedule.js";
import { scheduleModelFor, type ScheduleModel } from "../schedule/model.js";
import { Empty } from "./common.js";
import {
  buildItems, groupByDay, intervalText, KIND_INFO, OUTCOME_INFO, pastItems, repeatsText, RESUME_ACTION_LABEL, targetText, timeText, upcomingItems,
  type PastItem, type UpcomingItem,
} from "./schedule-list.js";
import { remoteHost } from "@kairos/domain/host";

const BUILD_COLOR = KIND_COLORS.build;

export function ScheduleScreen(props: {
  bridge: KairosBridge;
  /** Cancel needs Operate on a paired phone; the demo bridge never may. */
  actionsEnabled: boolean;
  /** Why Cancel is hidden, when it is (device-access.ts accessReason). */
  actionsNote?: string | null;
  /** Injected in tests; the app passes none and uses the bridge's shared model. */
  model?: ScheduleModel;
  now?: number;
}) {
  const model = useMemo(() => props.model ?? scheduleModelFor(props.bridge), [props.model, props.bridge]);
  useEffect(() => { model.attach(); }, [model]);
  const snap = useScheduleSnapshot(model);
  const liveNow = useNow(30_000);
  const now = props.now ?? liveNow;
  const { data } = snap;
  const upcoming = useMemo(() => upcomingItems(data), [data]);
  const past = useMemo(() => pastItems(data, now), [data, now]);
  const builds = useMemo(() => buildItems(data, now), [data, now]);
  const [openId, setOpenId] = useState<string | null>(null);
  const toggle = (id: string) => setOpenId((was) => (was === id ? null : id));
  const count = snap.scheduledCount;

  return (
    <div className="m-screen m-schedule">
      <div className="m-schedule-head">
        <span className="m-schedule-count">{count} scheduled {count === 1 ? "job" : "jobs"}</span>
        <button type="button" className="m-schedule-reload" onClick={() => model.reload()} aria-label="Reload scheduled jobs">Reload</button>
      </div>
      {data.unsupported ? <div className="banner" role="note">This kairosd has no schedules. Update Kairos to use them.</div> : null}
      {data.error !== null ? <div className="banner bad" role="alert">{data.error}</div> : null}
      {snap.truncated ? <div className="banner" role="note">Showing the soonest {LIST_PARAMS.limit} schedules.</div> : null}
      {!data.loaded ? <div className="muted">Loading…</div> : null}
      {data.loaded && upcoming.length === 0 && past.length === 0 && builds.length === 0 && !data.unsupported ? (
        <Empty>Nothing scheduled. Schedule an agent from New task, run <code>kairos schedule add</code>, or turn on a scheduled report in Settings on the {remoteHost()}.</Empty>
      ) : null}
      {builds.length > 0 ? (
        <section className="m-schedule-day" aria-label={`Builds on this ${remoteHost()}`}>
          <h3>Builds on your {remoteHost()}</h3>
          {builds.map((b) => (
            <div key={b.id} className="m-schedule-row">
              <div className="m-schedule-summary m-schedule-build">
                <span className="m-schedule-main">
                  <span className="m-schedule-title"><span className="m-schedule-kind" style={{ background: BUILD_COLOR, opacity: b.running ? 1 : 0.7 }}>{b.state}</span> {b.title}</span>
                  <span className="m-schedule-meta">{joinDisplayParts([b.when, b.who])}</span>
                  {b.why !== "" ? <span className="m-schedule-meta">{b.why}</span> : null}
                </span>
              </div>
            </div>
          ))}
        </section>
      ) : null}
      {groupByDay(upcoming, now).map((group) => (
        <section key={`up-${group.label}`} className="m-schedule-day" aria-label={group.label}>
          <h3>{group.label}</h3>
          {group.items.map((item) => (
            <UpcomingRow key={item.id} item={item} open={openId === item.id} onToggle={() => toggle(item.id)} model={model} actionsEnabled={props.actionsEnabled} actionsNote={props.actionsNote ?? null} />
          ))}
        </section>
      ))}
      {past.length > 0 ? <h2 className="m-schedule-section">Past runs</h2> : null}
      {groupByDay(past, now).map((group) => (
        <section key={`past-${group.label}`} className="m-schedule-day" aria-label={`Past runs, ${group.label}`}>
          <h3>{group.label}</h3>
          {group.items.map((item) => <PastRow key={item.id} item={item} open={openId === item.id} onToggle={() => toggle(item.id)} />)}
        </section>
      ))}
    </div>
  );
}

function KindBadge(props: { kind: UpcomingItem["kind"] }) {
  const info = KIND_INFO[props.kind];
  return <span className="m-schedule-kind" style={{ background: info.color }} title={info.explanation}>{info.label}</span>;
}

function UpcomingRow(props: { item: UpcomingItem; open: boolean; onToggle: () => void; model: ScheduleModel; actionsEnabled: boolean; actionsNote: string | null }) {
  const { item } = props;
  const s = item.schedule;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const resume = s?.action === "resume";
  const repeats = repeatsText(item);
  const cancel = async () => {
    if (s === null) return;
    setBusy(true); setMessage(null);
    const out = await props.model.cancel(s.id);
    setBusy(false);
    if (!out.ok) setMessage(out.error);
  };
  return (
    <div className={`m-schedule-row${props.open ? " open" : ""}`}>
      <button type="button" className="m-schedule-summary" aria-expanded={props.open} onClick={props.onToggle}>
        <span className="m-schedule-time">{timeText(item.atMs)}</span>
        <span className="m-schedule-main">
          <span className="m-schedule-title"><KindBadge kind={item.kind} /> {item.title}</span>
          <span className="m-schedule-meta">{joinDisplayParts([...(item.taskKey !== null ? [item.taskKey] : []), ...(resume ? [RESUME_ACTION_LABEL] : []), ...(repeats !== null ? [repeats] : [])])}</span>
        </span>
      </button>
      {props.open ? (
        <div className="m-schedule-details">
          <dl>
            <dt>Type</dt><dd>{KIND_INFO[item.kind].label} · {KIND_INFO[item.kind].explanation}</dd>
            <dt>Scheduled</dt><dd>{new Date(item.atMs).toLocaleString()}</dd>
            {repeats !== null ? <><dt>Repeats</dt><dd>{repeats}</dd></> : null}
            {s !== null ? <><dt>Task</dt><dd>{joinDisplayParts([s.task_key, s.task_title].filter((x) => x !== ""))}</dd></> : null}
            {resume ? <><dt>Action</dt><dd>{RESUME_ACTION_LABEL}</dd></> : null}
            {s !== null && targetText(s) !== null ? <><dt>Target</dt><dd>{targetText(s)}</dd></> : null}
            {s?.expires_at != null ? <><dt>Latest</dt><dd>{new Date(s.expires_at).toLocaleString()}</dd></> : null}
          </dl>
          {s !== null ? <p className="m-schedule-prompt">{s.prompt}{s.prompt_truncated ? "…" : ""}</p> : null}
          {s !== null && s.state === "pending" ? (props.actionsEnabled
            ? <button type="button" className="danger" onClick={() => void cancel()} disabled={busy}>{busy ? "Cancelling…" : "Cancel schedule"}</button>
            : props.actionsNote !== null ? <p className="m-access-note">Cancel schedule: {props.actionsNote}</p> : null) : null}
          {s === null ? <p className="muted">Change a report's time in Settings › Reports on the {remoteHost()}, or drag it on the {remoteHost()}'s schedule.</p> : null}
          {message !== null ? <div className="banner bad" role="alert">{message}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

function PastRow(props: { item: PastItem; open: boolean; onToggle: () => void }) {
  const { item } = props;
  const outcome = OUTCOME_INFO[item.outcome];
  return (
    <div className={`m-schedule-row past${props.open ? " open" : ""}`}>
      <button type="button" className="m-schedule-summary" aria-expanded={props.open} onClick={props.onToggle}>
        <span className="m-schedule-time">{timeText(item.atMs)}</span>
        <span className="m-schedule-main">
          <span className="m-schedule-title"><span className="m-schedule-outcome" style={{ color: outcome.color, borderColor: outcome.color }} title={outcome.explanation}>{outcome.label}</span> {item.title}</span>
          <span className="m-schedule-meta">{joinDisplayParts([KIND_INFO[item.kind].label, ...(item.taskKey !== null ? [item.taskKey] : []), ...(item.resume ? [RESUME_ACTION_LABEL] : [])])}</span>
        </span>
      </button>
      {props.open ? (
        <div className="m-schedule-details">
          <dl>
            <dt>Outcome</dt><dd>{outcome.label} · {outcome.explanation}</dd>
            <dt>This run</dt><dd>{new Date(item.atMs).toLocaleString()}</dd>
          </dl>
          {item.detail !== "" ? <p className="m-schedule-prompt">{item.detail}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export { intervalText };
