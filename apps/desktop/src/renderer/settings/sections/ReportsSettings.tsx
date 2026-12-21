// KAI-127 lane 5: Focus Queue's "Daily reports" group (QueueSettingsView.swift dailyReportSection,
// DailyReportHistoryView.swift) on Kairos's M11 reports (docs/modules/m11-reports.md). Two cards
// under General › Reports: one schedule switch per report kind, and Run report with its progress,
// outcome, and the "Past reports and logs" disclosure. State lives in ../reports-model.ts.
//
// Left out from Focus Queue's card: Platforms, the token consumption target, the report agent's
// provider, model, and effort, and Recent run logs. Kairos has no message connectors, and M11
// reports are computed from Kairos's own store by kairosd, not written by an agent with a budget.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { SettingsContext } from "../model.js";
import { SettingCaption, SettingsSection, SettingToggle, Segmented } from "../primitives.js";
import { MarkdownView } from "../../viewers/MarkdownView.js";
import { reportsModelFor, type ReportsModel, type ReportsState } from "../reports-model.js";
import {
  LIST_LIMIT, REPORT_KINDS, REPORT_KIND_INFO, RUN_PERIODS, RUN_PERIOD_LABELS, WEEKDAY_NAMES, X_TOKENS_DEFAULT,
  groupReports, isReportKind, listRowText, minuteToTime, primarySchedule, progressLine, runParams, scheduleCaption, scheduleSummary, timeToMinute,
  type Cadence, type ReportKind, type ReportRun, type ReportSchedule, type RunPeriod,
} from "../../api/reports.js";

const CADENCES = [{ value: "daily", label: "Every day" }, { value: "weekly", label: "Every week" }] as const;

export function ReportsSettings(props: { ctx: SettingsContext }) {
  const { bridge, model: loads, canWrite } = props.ctx;
  // One model per bridge for the app's life, so a run's outcome survives leaving Settings.
  const model = reportsModelFor(bridge);
  useEffect(() => model.attach(loads), [model, loads]);
  const state = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  const readOnly = canWrite === false;
  return (
    <>
      <ScheduledReports model={model} state={state} readOnly={readOnly} />
      <RunReport model={model} state={state} readOnly={readOnly} />
    </>
  );
}

function ScheduledReports(props: { model: ReportsModel; state: ReportsState; readOnly: boolean }) {
  const { model, state, readOnly } = props;
  return (
    <SettingsSection
      title="Scheduled reports"
      detail="Kairos builds each report from its own records and saves it as Markdown and JSON. Off by default; when on, a report runs at its time and covers the day or week before. Run report and past reports remain available."
    >
      {state.schedulesError !== null ? <SettingCaption tone="warning">Schedules did not load: {state.schedulesError}</SettingCaption> : null}
      {REPORT_KINDS.map((kind) => (
        <KindSchedule key={kind} kind={kind} model={model} schedules={state.schedules} saving={state.saving.includes(kind)} readOnly={readOnly} error={state.scheduleErrors[kind] ?? null} />
      ))}
    </SettingsSection>
  );
}

function KindSchedule(props: { kind: ReportKind; model: ReportsModel; schedules: ReportSchedule[] | null; saving: boolean; readOnly: boolean; error: string | null }) {
  const { kind, model, saving, readOnly } = props;
  const info = REPORT_KIND_INFO[kind];
  const { primary, others } = primarySchedule(props.schedules ?? [], kind);
  const enabled = primary?.enabled === true;
  const cadence: Cadence = primary?.cadence ?? "daily";
  const loading = props.schedules === null;
  const locked = readOnly || loading || saving || !enabled || primary === null;
  return (
    <div className="reports-kind" aria-label={info.title}>
      <div className="reports-kind-head">
        <strong>{info.title}</strong>
        <SettingCaption>{info.detail}</SettingCaption>
      </div>
      <SettingToggle
        label={cadence === "weekly" ? "Run a report every week" : "Run a report every day"}
        ariaLabel={`${info.title}: run on a schedule`}
        checked={enabled}
        disabled={readOnly || loading || saving}
        onChange={(next) => void model.setEnabled(kind, primary, next, cadence)}
      />
      <div className="reports-kind-controls">
        <Segmented<Cadence> label={`${info.title} cadence`} value={cadence} choices={CADENCES} disabled={locked}
          onChange={(next) => { if (primary !== null) void model.reschedule(kind, primary, { cadence: next }); }} />
        {cadence === "weekly" ? (
          <label className="reports-field">
            <span>Day</span>
            <select value={primary?.weekday ?? 1} disabled={locked} aria-label={`${info.title} day`}
              onChange={(e) => { if (primary !== null) void model.reschedule(kind, primary, { weekday: Number(e.target.value) }); }}>
              {WEEKDAY_NAMES.map((name, day) => <option key={name} value={day}>{name}</option>)}
            </select>
          </label>
        ) : null}
        <label className="reports-field">
          <span>Run time</span>
          <TimeField minute={primary?.at_minute ?? 8 * 60} disabled={locked} ariaLabel={`${info.title} run time`}
            onCommit={(minute) => { if (primary !== null) void model.reschedule(kind, primary, { at_minute: minute }); }} />
        </label>
      </div>
      <SettingCaption>{loading ? "Loading…" : saving ? "Saving…" : scheduleCaption(primary, cadence)}</SettingCaption>
      {props.error !== null ? <SettingCaption tone="warning">{props.error}</SettingCaption> : null}
      {others.length > 0 ? (
        <div className="reports-other-schedules">
          <SettingCaption>Also scheduled from the command line:</SettingCaption>
          {others.map((s) => (
            <div key={s.id} className="reports-other-schedule">
              <SettingCaption>{scheduleSummary(s)}</SettingCaption>
              <button type="button" className="reports-link" disabled={readOnly || saving} onClick={() => void model.removeSchedule(kind, s.id)}>Remove</button>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A time input that saves when it loses focus or on Return, not on every keystroke or arrow step. */
function TimeField(props: { minute: number; disabled: boolean; ariaLabel: string; onCommit(minute: number): void }) {
  // null shows the stored time, so a saved or event-updated schedule replaces the field's text.
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const minute = timeToMinute(draft);
    setDraft(null);
    if (minute !== null && minute !== props.minute) props.onCommit(minute);
  };
  return (
    <input type="time" value={draft ?? minuteToTime(props.minute)} disabled={props.disabled} aria-label={props.ariaLabel}
      onChange={(e) => setDraft(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
  );
}

function RunReport(props: { model: ReportsModel; state: ReportsState; readOnly: boolean }) {
  const { model, state, readOnly } = props;
  const [kind, setKind] = useState<ReportKind>("user");
  const [period, setPeriod] = useState<RunPeriod>("today");
  const [xTokens, setXTokens] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const busy = readOnly || state.active !== null || state.starting;
  const start = () => {
    const params = runParams(kind, xTokens);
    if ("problem" in params) { setProblem(params.problem); return; }
    setProblem(null);
    void model.run({ kind, period, params: params.params });
  };
  return (
    <SettingsSection title="Run a report" detail="Runs one report now for every project. It runs in the background, below agents and your own work, and you can leave Settings while it runs.">
      <div className="reports-run-controls">
        <label className="reports-field">
          <span>Report</span>
          <select value={kind} disabled={busy} aria-label="Report kind" onChange={(e) => { if (isReportKind(e.target.value)) setKind(e.target.value); }}>
            {REPORT_KINDS.map((k) => <option key={k} value={k}>{REPORT_KIND_INFO[k].title}</option>)}
          </select>
        </label>
        <Segmented<RunPeriod> label="Report period" value={period} disabled={busy} onChange={setPeriod}
          choices={RUN_PERIODS.map((p) => ({ value: p, label: RUN_PERIOD_LABELS[p] }))} />
        {kind === "token_usage" ? (
          <label className="reports-field">
            <span>X-token target</span>
            <input type="number" min={1} step={1} inputMode="numeric" className="reports-number" placeholder={String(X_TOKENS_DEFAULT)} value={xTokens} disabled={busy}
              aria-label="X-token target" onChange={(e) => setXTokens(e.target.value)} />
          </label>
        ) : null}
      </div>
      {kind === "token_usage" ? <SettingCaption>The token target each launch's added context is measured against. Blank uses {X_TOKENS_DEFAULT}.</SettingCaption> : null}
      <div className="settings-actions">
        <button type="button" className="primary reports-run" disabled={busy} onClick={start}>↻ Run report</button>
      </div>
      {problem !== null ? <SettingCaption tone="warning">{problem}</SettingCaption> : null}
      <RunStatus model={model} state={state} />
      <details className="reports-history">
        <summary>Past reports and logs{state.history !== null && state.history.unread > 0 ? ` (${state.history.unread} unread)` : ""}</summary>
        <History model={model} state={state} />
      </details>
    </SettingsSection>
  );
}

/** Focus Queue's line under the button: progress with Cancel while a run goes, then its outcome. */
function RunStatus(props: { model: ReportsModel; state: ReportsState }) {
  const { model, state } = props;
  const notice = state.notice !== null ? <SettingCaption>{state.notice}</SettingCaption> : null;
  if (state.starting) return <div className="reports-progress" role="status"><span className="reports-spinner" aria-hidden="true" /><span>Starting…</span></div>;
  const active = state.active;
  if (active !== null) {
    return (
      <>
        {notice}
        <div className="reports-progress" role="status">
          <span className="reports-spinner" aria-hidden="true" />
          <span className="reports-progress-text">{REPORT_KIND_INFO[active.kind]?.title ?? "Report"}: {progressLine(active)}</span>
          <button type="button" disabled={state.cancelling} onClick={() => void model.cancel()}>{state.cancelling ? "Cancelling…" : "Cancel"}</button>
        </div>
        {state.runError !== null ? <SettingCaption tone="warning">{state.runError}</SettingCaption> : null}
      </>
    );
  }
  if (state.runError !== null) return <SettingCaption tone="warning">{state.runError}</SettingCaption>;
  if (state.outcome !== null) return <>{notice}<SettingCaption tone={state.outcome.failed ? "warning" : "muted"}>{state.outcome.text}</SettingCaption></>;
  return null;
}

function History(props: { model: ReportsModel; state: ReportsState }) {
  const { model, state } = props;
  if (state.history === null) {
    return <div className="reports-history-body"><SettingCaption tone={state.historyError === null ? "muted" : "warning"}>{state.historyError ?? "Loading…"}</SettingCaption></div>;
  }
  const { reports, runs } = groupReports(state.history.reports);
  return (
    <div className="reports-history-body">
      {state.historyError !== null ? <SettingCaption tone="warning">{state.historyError}</SettingCaption> : null}
      {reports.length === 0 && runs.length === 0 ? <SettingCaption>Past reports and run results will appear here.</SettingCaption> : null}
      {reports.length > 0 ? (
        <ul className="reports-list">
          {reports.map((run) => (
            <li key={run.id}>
              <ReportRow run={run} open={state.opened?.id === run.id} onOpen={() => void model.open(run)} />
              {state.opened?.id === run.id ? <OpenedReport state={state} onClose={() => model.close()} /> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {state.history.reports.length >= LIST_LIMIT ? <SettingCaption>The {LIST_LIMIT} newest runs. kairos report list shows the rest.</SettingCaption> : null}
      {runs.length > 0 ? (
        <details className="reports-runs">
          <summary>Run history ({runs.length})</summary>
          <ul className="reports-run-list">
            {runs.map((run) => <RunHistoryRow key={run.id} run={run} />)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function ReportRow(props: { run: ReportRun; open: boolean; onOpen(): void }) {
  const { run } = props;
  const text = listRowText(run);
  return (
    <button type="button" className={props.open ? "reports-row open" : "reports-row"} aria-expanded={props.open} title="Open this report" onClick={props.onOpen}>
      <span className={run.unread ? "reports-dot unread" : "reports-dot"} role="img" aria-label={run.unread ? "Unread" : "Viewed"} />
      <span className="reports-row-text">
        <span className="reports-row-title">{text.title}</span>
        <span className="reports-row-detail">{text.detail}</span>
      </span>
      <span className="reports-chevron" aria-hidden="true">{props.open ? "⌄" : "›"}</span>
    </button>
  );
}

function RunHistoryRow(props: { run: ReportRun }) {
  const { run } = props;
  const text = listRowText(run);
  const failed = run.phase === "failed" || run.phase === "interrupted";
  const detail = run.phase === "running" ? progressLine(run) : run.error ?? run.message;
  return (
    <li className="reports-run-item">
      <span className={failed ? "reports-run-title warning" : "reports-run-title"}>{text.title}</span>
      <SettingCaption>{text.detail}</SettingCaption>
      {detail !== "" ? <pre className="reports-run-message">{detail}</pre> : null}
    </li>
  );
}

function OpenedReport(props: { state: ReportsState; onClose(): void }) {
  const opened = props.state.opened;
  if (opened === null) return null;
  const path = opened.report?.artifact?.path ?? null;
  return (
    <div className="reports-opened">
      <div className="reports-opened-head">
        {path !== null ? <code className="reports-path" title={path}>{path}</code> : <span />}
        <button type="button" onClick={props.onClose}>Close</button>
      </div>
      {opened.loading ? <SettingCaption>Loading…</SettingCaption> : null}
      {opened.error !== null ? <SettingCaption tone="warning">{opened.error}</SettingCaption> : null}
      {opened.tooLarge ? <SettingCaption>This report is too large to show here.</SettingCaption> : null}
      {opened.markdown !== null ? (
        <div className="reports-markdown"><MarkdownView source={opened.markdown} documentPath={path ?? "report.md"} /></div>
      ) : !opened.loading && !opened.tooLarge && opened.error === null && path !== null ? (
        <SettingCaption>Kairos did not send this report's text. It is saved at the path above.</SettingCaption>
      ) : null}
    </div>
  );
}
