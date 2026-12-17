// KAI-128 lane 4: Focus Queue's Schedule entry points in Kairos. The rail's Schedule toggle (beside
// Tree, Board, Grid), the project header's "· N scheduled" link (hidden at 0, as CapacityView), the
// Process board's Schedule row card (ProjectTabView scheduleRow), the palette's Open/Close
// schedule, and New Task's Start and Repeat fields (TaskCreatorView).
// Build first: pnpm exec tsc -b apps/desktop.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BridgeContext } from "../dist/renderer/bridge.js";
import { ListModel } from "../dist/renderer/load.js";
import { QueueRail, ScheduleToggle } from "../dist/renderer/queue/QueueRail.js";
import { ProjectHeader, ScheduledLink } from "../dist/renderer/queue/ProjectHeader.js";
import { NewTaskSheet, StartRepeatFields } from "../dist/renderer/queue/Sheets.js";
import { openReportsSettings, ProcessScheduleCard, ScheduleRowCard, SCHEDULE_HELP, scheduleCardSubtitle } from "../dist/renderer/schedule/entry.js";
import { scheduleModelFor } from "../dist/renderer/schedule/model.js";
import { appCommands, commandTitle, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const noIntents = { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} };
const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

async function loadedRail(extra, { projects = [PROJECT] } = {}) {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects, next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: projects.length === 0 ? [] : [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  return renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: noIntents, selectedAgentId: null, ...extra }));
}

test("the rail's map-views row carries a Schedule toggle with Focus Queue's help, beside Tree, Board, and Grid", async () => {
  const html = await loadedRail({ taskMapView: null, onTaskMapView() {}, scheduleOpen: false, onToggleSchedule() {}, onOpenSchedule() {}, scheduledCount: 2 });
  const row = html.slice(html.indexOf('class="fq-map-views"'), html.indexOf('class="fq-search-row"'));
  assert.match(row, />Tree<|> Tree</);
  assert.match(row, /aria-label="Open schedule"[^>]*>.*Schedule<\/button>/s);
  assert.ok(row.includes(`title="${esc(SCHEDULE_HELP)}"`));
  assert.equal(SCHEDULE_HELP, `A timeline of scheduled launches, existing-agent resumes, scheduled reports, and heavy builds on this ${THIS_HOST}. Drag to retime.`);
  assert.ok(row.indexOf("Grid") < row.indexOf("Schedule"), "after Tree, Board, and Grid");
  // Open: selected, and its title says where a click goes.
  const open = renderToStaticMarkup(createElement(ScheduleToggle, { open: true, onToggle() {} }));
  assert.match(open, /aria-selected="true"/);
  assert.match(open, /class="on"/);
  assert.match(open, /aria-label="Close schedule"/);
  assert.match(open, /title="Back to the workbench"/);
  assert.doesNotMatch(open, /disabled/, "it never needs a project");
});

test("the Schedule toggle stays enabled with no project (the page then shows all projects); no handler, no toggle", async () => {
  const none = await loadedRail({ onToggleSchedule() {}, scheduleOpen: false }, { projects: [] });
  assert.match(none, /aria-label="Open schedule"/);
  assert.doesNotMatch(none.match(/<button[^>]*aria-label="Open schedule"[^>]*>/)[0], /disabled/);
  const without = await loadedRail({});
  assert.doesNotMatch(without, /Open schedule/);
  assert.doesNotMatch(without, /fq-map-views/);
});

test("the project header's '· N scheduled' link opens the schedule and is hidden at 0", async () => {
  const at3 = await loadedRail({ onToggleSchedule() {}, onOpenSchedule() {}, scheduledCount: 3 });
  assert.match(at3, /<button type="button" class="fq-link fq-scheduled-link" aria-label="Open schedule, 3 scheduled" title="Open the schedule timeline">· 3 scheduled<\/button>/);
  assert.ok(at3.indexOf("active task") < at3.indexOf("· 3 scheduled"), "after N active tasks");
  const at0 = await loadedRail({ onToggleSchedule() {}, onOpenSchedule() {}, scheduledCount: 0 });
  assert.doesNotMatch(at0, /scheduled<\/button>/);
  assert.equal(renderToStaticMarkup(createElement(ScheduledLink, { count: 0, onOpen() {} })), "");
  assert.equal(renderToStaticMarkup(createElement(ScheduledLink, { count: 1 })), '<span class="fq-scheduled-link">· 1 scheduled</span>');
  assert.equal(typeof ProjectHeader, "function");
});

test("the Process board's Schedule card: Focus Queue's two subtitles, label, and trailing icon per state", () => {
  assert.equal(scheduleCardSubtitle(0), "Timers, repeats, and daily jobs");
  assert.equal(scheduleCardSubtitle(1), "1 scheduled agent action");
  assert.equal(scheduleCardSubtitle(4), "4 scheduled agent actions");
  const closed = renderToStaticMarkup(createElement(ScheduleRowCard, { count: 0, open: false, onToggle() {} }));
  assert.match(closed, /class="fq-card dev-row-card dev-schedule-card"/);
  assert.match(closed, /<strong>Schedule<\/strong><span class="dev-caption">Timers, repeats, and daily jobs<\/span>/);
  assert.match(closed, /aria-label="Open schedule, 0 scheduled"/);
  const open = renderToStaticMarkup(createElement(ScheduleRowCard, { count: 2, open: true, onToggle() {} }));
  assert.match(open, /dev-schedule-card on/);
  assert.match(open, /2 scheduled agent actions/);
  assert.match(open, /aria-label="Close schedule"/);
  assert.notEqual(closed.slice(closed.indexOf("dev-schedule-trail")), open.slice(open.indexOf("dev-schedule-trail")), "the trailing icon changes while open");
});

test("the Process card reads the shared store: its count and open state follow the bridge's schedule model", () => {
  const bridge = new FakeBridge();
  const model = scheduleModelFor(bridge);
  model.setPageOpen(true);
  const html = renderToStaticMarkup(createElement(BridgeContext.Provider, { value: bridge }, createElement(ProcessScheduleCard)));
  assert.match(html, /aria-label="Close schedule"/);
  assert.match(html, /Timers, repeats, and daily jobs/);
  assert.equal(renderToStaticMarkup(createElement(ProcessScheduleCard)), "", "outside a BridgeContext it renders nothing");
});

test("the palette offers Open schedule, or Close schedule while it is open", () => {
  const specs = appCommands({ togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {}, toggleSchedule() {} });
  const spec = specs.find((s) => s.id === "schedule.toggle");
  assert.equal(commandTitle(spec, IDLE_CONTEXT), "Open schedule");
  assert.equal(commandTitle(spec, { ...IDLE_CONTEXT, scheduleOpen: true }), "Close schedule");
  assert.equal(spec.enabled({ ...IDLE_CONTEXT, modalOpen: true }), false);
  assert.equal(spec.enabled(IDLE_CONTEXT), true);
  const without = appCommands({ togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {} });
  assert.equal(without.some((s) => s.id === "schedule.toggle"), false);
});

test("New Task shows Start (default now) and Repeat after the agent options, and Every N unit with Repeat on", () => {
  const bridge = new FakeBridge();
  const sheet = renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {} }));
  assert.ok(sheet.indexOf('class="fq-launch-fields"') < sheet.indexOf("fq-schedule-fields"), "after AgentLaunchFields");
  assert.match(sheet, /<input type="datetime-local" aria-label="Start" value="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}"\/>/);
  assert.match(sheet, /<span>Repeat<\/span>/);
  assert.match(sheet, /Launch ⌘↩/, "Start at now launches at once");
  assert.match(sheet, /leave it at now to launch at once/);
  const on = renderToStaticMarkup(createElement(StartRepeatFields, { start: "2026-12-04T02:00", onStart() {}, repeats: true, onRepeats() {}, amount: 6, onAmount() {}, unit: "hours", onUnit() {}, scheduled: true }));
  assert.match(on, /<span>Every<\/span><input type="number" aria-label="Repeat every" min="1" max="999" step="1" value="6"\/>/);
  assert.match(on, /<option value="hours" selected="">hours<\/option>/);
  assert.match(on, /The task is created now; the agent starts at the time above. Kairos&#x27;s coordinator fires scheduled launches at their time, even with this app closed./);
  const one = renderToStaticMarkup(createElement(StartRepeatFields, { start: "2026-12-04T02:00", onStart() {}, repeats: true, onRepeats() {}, amount: 1, onAmount() {}, unit: "days", onUnit() {}, scheduled: true }));
  assert.match(one, /<option value="days" selected="">day<\/option>/);
});

test("a phone without Operate creates tasks but gets no Start or Repeat (no launch)", () => {
  const bridge = new FakeBridge();
  const sheet = renderToStaticMarkup(createElement(NewTaskSheet, { bridge, model: new ListModel(bridge), projectId: "p1", projectName: "Kairos", onClose() {}, canLaunch: false, launchNote: "Launching an agent needs Operate access." }));
  assert.doesNotMatch(sheet, /fq-schedule-fields/);
});

test("Open Reports settings picks Settings' General tab (the Reports cards) before opening Settings", () => {
  const writes = [];
  let opened = 0;
  openReportsSettings({ setItem: (key, value) => writes.push([key, value]) }, () => { opened += 1; });
  assert.deepEqual(writes, [["kairos.settings.tab", "general"]]);
  assert.equal(opened, 1);
  openReportsSettings(null, () => { opened += 1; });
  assert.equal(opened, 2, "no storage still opens Settings");
});
