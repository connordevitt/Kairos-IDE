// KAI-128 lane 3: the Schedule page's static render (Focus Queue's ScheduleTimelineView),
// as test/task-map.test.mjs renders the task map: lanes and group titles, the clips' text
// lines, the empty, unsupported, and error states, and the legend. ScheduleView takes `now`
// outright, so the markup is deterministic; clock times depend on the test machine's zone,
// so assertions stay zone-agnostic.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jobs } from "@kairos/domain/schedule";
import { ClipDetail } from "../dist/renderer/schedule/ClipDetail.js";
import { EMPTY_TEXT, ScheduleView, UNSUPPORTED_TEXT } from "../dist/renderer/schedule/SchedulePage.js";
import { THIS_HOST } from "@kairos/domain/host";

const HOUR = 3_600_000, MINUTE = 60_000;
const NOW = Date.parse("2026-12-03T15:00:00Z"); // a Thursday
const at = (ms) => new Date(ms).toISOString();

const PROJECT_FQ = "0193a6f0-0000-7000-8000-0000000000f0";
const PROJECT_ABC = "0193a6f0-0000-7000-8000-0000000000ab";
const TASK_FOC1 = "0193a6f0-0000-7000-8000-000000000001";
const TASK_ABC2 = "0193a6f0-0000-7000-8000-000000000002";
const PROJECTS = [{ id: PROJECT_FQ, name: "Focus Queue" }, { id: PROJECT_ABC, name: "Alpha" }];

const schedule = (id, fields) => ({
  id, action: "launch", task_id: TASK_FOC1, task_key: "FOC-1", task_title: "Timeline", project_id: PROJECT_FQ,
  title: "", prompt: "", prompt_truncated: false, provider: "claude", provider_options: null, fire_at: at(NOW + HOUR),
  repeat_every_ms: null, expires_at: null, target: null, state: "pending", last_fired_at: null, claimed_at: null,
  finished_at: null, outcome_detail: null, created_at: at(NOW - 86_400_000), updated_at: at(NOW - 86_400_000), revision: 0,
  ...fields,
});

const SCHEDULES = [
  schedule("s-timer", { title: "Review fixes", prompt: "Apply the review fixes.", fire_at: at(NOW + 2 * HOUR) }),
  schedule("s-repeat", {
    task_id: TASK_ABC2, task_key: "ABC-2", task_title: "Alpha task", project_id: PROJECT_ABC,
    title: "CI sweep", prompt: "Run ci:fast.", fire_at: at(NOW + HOUR), repeat_every_ms: 6 * HOUR,
  }),
  schedule("s-resume", {
    action: "resume", title: "Morning follow-up", prompt: "Post the timings.", fire_at: at(NOW + 5 * HOUR),
    expires_at: at(NOW + 5 * HOUR + 30 * MINUTE), provider: "codex",
    target: {
      agent_id: "0193a6f0-7777-7000-8000-000000000007", agent_title: "agent-7", session_id: "0193a6f0-5555-7000-8000-000000000005",
      runtime_epoch: 1, provider_session_id: "11111111-2222-4333-8444-555555555555", workspace_path: "/tmp/w",
    },
  }),
  schedule("s-done", {
    action: "resume", title: "Sent follow-up", fire_at: at(NOW - 3 * HOUR), state: "completed",
    claimed_at: at(NOW - 3 * HOUR + 1_000), finished_at: at(NOW - 3 * HOUR + 3_000),
    outcome_detail: "Sent the scheduled prompt to existing Claude agent agent-7.",
    target: {
      agent_id: "0193a6f0-7777-7000-8000-000000000007", agent_title: "agent-7", session_id: "0193a6f0-5555-7000-8000-000000000005",
      runtime_epoch: 1, provider_session_id: null, workspace_path: null,
    },
  }),
];

const RUNS = [
  {
    id: "run-1", schedule_id: "s-repeat", action: "launch", kind: "interval", title: "CI sweep",
    detail: "Launched the Claude agent for ABC-2.", task_id: TASK_ABC2, task_key: "ABC-2", project_id: PROJECT_ABC,
    agent_id: null, scheduled_at: at(NOW - 4 * HOUR), recorded_at: at(NOW - 4 * HOUR + 2_000), outcome: "completed",
  },
  {
    id: "run-2", schedule_id: null, action: "launch", kind: "timer", title: "Verify the shell fix",
    detail: "Ran into an error: the worktree is locked.", task_id: TASK_FOC1, task_key: "FOC-1", project_id: PROJECT_FQ,
    agent_id: null, scheduled_at: at(NOW - 20 * HOUR), recorded_at: at(NOW - 20 * HOUR + 3_000), outcome: "failed",
  },
];

const REPORT_SCHEDULES = [
  { id: "rep-daily", kind: "user", scope: { type: "all", id: null }, params: {}, cadence: "daily", at_minute: 8 * 60, weekday: null, enabled: true, last_run_at: null, next_run_at: at(NOW + 22 * HOUR) },
  { id: "rep-weekly", kind: "token_usage", scope: { type: "project", id: PROJECT_ABC }, params: {}, cadence: "weekly", at_minute: 9 * 60 + 30, weekday: 5, enabled: true, last_run_at: null, next_run_at: at(NOW + 2 * 86_400_000) },
];

const REPORT_RUNS = [
  {
    id: "rr-1", kind: "user", scope: { type: "all", id: null }, period: null, params: {}, trigger: "scheduled", schedule_id: "rep-daily",
    phase: "completed", message: "Wrote the activity report for yesterday.", error: null,
    started_at: at(NOW - 26 * HOUR), updated_at: at(NOW - 26 * HOUR + 40_000), finished_at: at(NOW - 26 * HOUR + 40_000), artifact: null, unread: false,
  },
];

const data = (overrides = {}) => ({
  loaded: true, error: null, unsupported: false,
  schedules: SCHEDULES, runs: RUNS, reportSchedules: REPORT_SCHEDULES, reportRuns: REPORT_RUNS,
  ...overrides,
});

const actions = {
  reload: () => {},
  retime: () => Promise.resolve({ ok: false, error: "unused", code: "E_TEST" }),
  cancel: () => Promise.resolve({ ok: false, error: "unused", code: "E_TEST" }),
  retimeReport: () => Promise.resolve({ ok: false, error: "unused", code: "E_TEST" }),
};

const render = (overrides = {}) =>
  renderToStaticMarkup(createElement(ScheduleView, {
    data: data(), actions, projects: PROJECTS, selectedProjectId: null, openTask: () => {}, close: () => {}, now: NOW, ...overrides,
  }));

test("the page header, controls, and legend render with the job count", () => {
  const html = render();
  assert.match(html, /sch-title">Schedule</);
  assert.match(html, /5 scheduled jobs/);
  assert.match(html, /aria-label="Reload schedule"/);
  assert.match(html, /aria-label="Close schedule"/);
  assert.match(html, /aria-label="Range"/);
  assert.match(html, /aria-label="Zoom"/);
  assert.match(html, /aria-label="Time zone,/);
  // The legend's two lines: kinds, then past-run outcomes.
  assert.match(html, /Timer · runs once/);
  assert.match(html, /Repeat · repeats every interval/);
  assert.match(html, /Cron · runs on a daily or weekly clock/);
  assert.match(html, /Past runs:/);
  assert.match(html, /completed · ran as scheduled/);
  assert.match(html, /interrupted · started but cut short/);
  assert.match(html, /failed · ran into an error/);
  assert.match(html, /skipped · did not run/);
});

test("lanes group under App and their projects, titled by task key", () => {
  const html = render();
  assert.match(html, /sch-group-title">App</);
  assert.match(html, /sch-group-title">Alpha</);
  assert.match(html, /sch-group-title">Focus Queue</);
  assert.match(html, /sch-lane-title">Kairos</);
  assert.match(html, /sch-lane-sub">App jobs</);
  assert.match(html, /sch-lane-sub">Project jobs</);
  assert.match(html, /sch-lane-title">FOC-1</);
  assert.match(html, /sch-lane-sub">Timeline</);
  assert.match(html, /sch-lane-title">ABC-2</);
  // The ruler's now capsule.
  assert.match(html, /sch-now-capsule/);
});

test("clips carry the title, the kind and when line, and the run line", () => {
  const html = render();
  for (const title of ["Review fixes", "CI sweep", "Morning follow-up", "Daily activity report", "Weekly token usage report"]) {
    assert.match(html, new RegExp(`sch-clip-title">${title}</`), title);
  }
  assert.match(html, /Timer · [A-Z][a-z]{2} \d{1,2}:\d{2} [AP]M/);
  assert.match(html, /Repeat · every 6 hours · /);
  assert.match(html, /Cron · /);
  assert.match(html, /Timer · Resume existing agent · /);
  assert.match(html, /Run ≈ \d{1,2}:\d{2} [AP]M – \d{1,2}:\d{2} [AP]M/);
  // History: the run rows, the finished resume, and the scheduled report run draw with outcomes.
  assert.match(html, /Completed · /);
  assert.match(html, /Failed · /);
  assert.match(html, /Launched the Claude agent for ABC-2\./);
  assert.match(html, /Sent the scheduled prompt to existing Claude agent agent-7\./);
  assert.match(html, /Wrote the activity report for yesterday\./);
  // Clips are buttons with Focus Queue's accessibility label and hint.
  assert.match(html, /aria-label="Review fixes, Timer · /);
  assert.match(html, /aria-description="Drag to retime\. Activate to select and see details\."/);
  assert.match(html, /aria-description="Read-only\. Activate for details\."/);
});

test("the project scope narrows to that project's lanes plus app jobs", () => {
  const html = render({ selectedProjectId: PROJECT_FQ });
  assert.match(html, /This project · Focus Queue/);
  assert.match(html, /sch-group-title">App</);
  assert.match(html, /sch-group-title">Focus Queue</);
  assert.doesNotMatch(html, /sch-group-title">Alpha</);
  assert.doesNotMatch(html, /sch-lane-title">ABC-2</);
  // The all-scope weekly report for Alpha is hidden; the app-wide daily stays.
  assert.match(html, /Daily activity report/);
  assert.doesNotMatch(html, /Weekly token usage report/);
});

test("the empty state explains how to schedule", () => {
  const html = render({ data: data({ schedules: [], runs: [], reportSchedules: [], reportRuns: [] }) });
  assert.match(html, /sch-state-title">Nothing scheduled</);
  assert.match(html, new RegExp(EMPTY_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(html, /sch-lane-title/);
});

test("an older kairosd's note renders above the report jobs it still has", () => {
  const html = render({ data: data({ unsupported: true, schedules: [], runs: [] }) });
  assert.match(html, new RegExp(UNSUPPORTED_TEXT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(html, /Daily activity report/);
});

test("a load error shows plainly with a Retry button", () => {
  const html = render({ data: data({ error: "The coordinator is unavailable." }) });
  assert.match(html, /role="alert"/);
  assert.match(html, /The schedule could not load\./);
  assert.match(html, /The coordinator is unavailable\./);
  assert.match(html, />Retry</);
});

test("the first load waits quietly", () => {
  const html = render({ data: data({ loaded: false }) });
  assert.match(html, /Loading…/);
});

test("a report clip's detail offers Open Reports settings only when the page can open Settings", () => {
  const job = jobs({ schedules: [], runs: [], reportSchedules: REPORT_SCHEDULES, now: NOW }).find((j) => j.source.type === "report");
  assert.ok(job, "a report job");
  const clip = { id: `${job.id}#0`, job, index: 0, start: NOW + HOUR, end: NOW + HOUR + job.expectedMs, row: 0, outcome: null };
  const base = { clip, zone: "America/New_York", zoneText: "EST", run: "10 min" };
  assert.match(renderToStaticMarkup(createElement(ClipDetail, { ...base, onOpenReports: () => {} })), /<button type="button">Open Reports settings<\/button>/);
  assert.doesNotMatch(renderToStaticMarkup(createElement(ClipDetail, base)), /Open Reports settings/);
});

// KAI-246: this Mac's heavy builds.
const buildAt = (ms) => new Date(ms).toISOString();
const build = (over = {}) => ({
  id: "b1", title: "iPhone app build", kind: "ios", state: "running", ahead: 0, why: "Puts the change on the phone", task_id: "t1", task_key: "KAI-236", task_title: "Orchestrator",
  project_id: "p1", agent_id: "a1", agent_title: "Lane A", provider: "claude", queued_at: buildAt(NOW - 6 * 60_000), started_at: buildAt(NOW - 5 * 60_000),
  expected_start: buildAt(NOW - 5 * 60_000), expected_end: buildAt(NOW + 3 * 60_000), start_known: true, estimate: "own", ...over,
});
const queuedDrain = (over = {}) => build({
  id: "b2", title: "Drain", kind: "drain", state: "waiting", ahead: 1, why: "Installs merged changes", task_id: null, task_key: null, task_title: null, project_id: null,
  agent_id: null, agent_title: null, provider: null, started_at: null, expected_start: buildAt(NOW + 3 * 60_000), expected_end: buildAt(NOW + 6 * 60_000), ...over,
});

test("builds top the timeline in every project's view, with their state, agent and rough times", () => {
  const html = render({ selectedProjectId: PROJECT_FQ, data: data({ builds: [build(), queuedDrain()] }) });
  assert.match(html, /1 build running, 1 waiting/);
  assert.match(html, new RegExp(String.raw`sch-group-title">This ${THIS_HOST}<`));
  assert.ok(html.indexOf(`sch-group-title">This ${THIS_HOST}<`) < html.indexOf('sch-group-title">App<'));
  assert.match(html, /sch-clip-title">KAI-236 iPhone app build</);
  assert.match(html, /Running · Claude: Lane A/);
  assert.match(html, /sch-clip-title">Drain</);
  assert.match(html, /Next · Kairos \(Drain now\)/);
  assert.match(html, /≈ \d{1,2}:\d{2} [AP]M – \d{1,2}:\d{2} [AP]M/);
  assert.doesNotMatch(render(), /builds? running/, "an idle queue adds nothing");
});
