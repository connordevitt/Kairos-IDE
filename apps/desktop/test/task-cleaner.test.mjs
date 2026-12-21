// KAI-295: Settings › Task cleaner: the report's rows and buttons, and the line under the button.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cleanerStatus, decideCleaner, runCleaner } from "../dist/renderer/api/cleaner.js";
import { CALLABLE_TYPES } from "../dist/renderer/bridge/create.js";
import { CleanerReportView } from "../dist/renderer/settings/harness-cleaner.js";
import { HarnessTab } from "../dist/renderer/settings/sections/HarnessTab.js";
import { onReveal, revealAnywhere } from "../dist/renderer/development/context.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const item = (key, outcome, reason = "A commit finished it.") => ({ task_id: `id-${key}`, key, title: `Title ${key}`, project_name: "Kairos", outcome, reason });
const report = (over = {}) => ({ running: false, started_at: "2026-12-17T21:00:00.000Z", finished_at: "2026-12-17T21:01:00.000Z", model: "claude-sonnet-5-5", checked: 12, held_back: 0, error: null, items: [], ...over });
const html = (r, disabled = false, completed = []) => renderToStaticMarkup(createElement(CleanerReportView, { report: r, completed, disabled, onDecide() {}, onComplete() {}, onReopen() {}, onOpen() {} }));

test("the report asks about doubtful tasks with Archive, Complete and Keep, and offers Undo on archived ones", () => {
  const out = html(report({ held_back: 2, items: [item("KAI-1", "archived"), item("KAI-2", "ask"), item("KAI-3", "ask")] }));
  assert.match(out, /Done with these\? \(2\)/);
  for (const label of ["Archive KAI-2", "Complete KAI-2", "Keep KAI-2", "Archive KAI-3", "Complete KAI-3", "Keep KAI-3", "Undo archiving KAI-1"]) assert.ok(out.includes(`aria-label="${label}"`), label);
  assert.ok(!out.includes('aria-label="Archive KAI-1"'));
  assert.ok(!out.includes('aria-label="Complete KAI-1"'));
  assert.match(out, /Archive all/);
  assert.equal(out.match(/<button[^>]*title="Show this task in the sidebar"[^>]*><strong>KAI-\d<\/strong> Title KAI-\d<\/button>/g).length, 3, "each key and title is one link");
  assert.match(out, /2 more doubtful tasks were left out/);
  assert.ok(out.indexOf("KAI-2") < out.indexOf("KAI-1"), "the questions come first");
  assert.match(out, /Kairos · A commit finished it\./);
});

test("an empty report shows nothing, a failure is named, and a run in progress takes no answers", () => {
  assert.equal(html(report()), "");
  assert.match(html(report({ error: "Kairos: usage limit" })), /Part of the run failed: Kairos: usage limit/);
  assert.equal(html(report({ items: [item("KAI-2", "ask")] }), true).match(/<button[^>]*disabled=""/g).length, 3);
  assert.match(html(report(), false, [{ item: item("KAI-4", "ask"), status: "qa" }]), /Completed \(1\).*aria-label="Undo completing KAI-4"/s);
});

test("the status line says what the last run did", () => {
  assert.equal(cleanerStatus(null), "It has not run yet.");
  assert.equal(cleanerStatus(report({ items: [item("KAI-1", "archived"), item("KAI-2", "ask")] })), "Checked 12 open tasks: 1 archived, 1 for you to decide.");
  assert.equal(cleanerStatus(report()), "Checked 12 open tasks: 0 archived, nothing to ask.");
  assert.equal(cleanerStatus(report({ checked: 0 })), "No open task was due for a check.");
  assert.match(cleanerStatus(report({ running: true, items: [item("KAI-1", "archived")] })), /1 task archived so far/);
});

test("the card shows Sonnet 5.5 at medium until Settings says otherwise, and its calls pass the bridge", async () => {
  const ctx = { bridge: new FakeBridge(), model: { current: { projects: [], selectedProjectId: null }, subscribe: () => () => {} }, intents: {}, settings: {}, malformed: false, disabled: false, change() {}, openAnalytics() {}, close() {} };
  const out = renderToStaticMarkup(createElement(HarnessTab, { ctx }));
  assert.match(out, /aria-label="Claude task cleaner model"[^>]*>(?:(?!<\/select>).)*<option value="claude-sonnet-5-5" selected="">/s);
  assert.match(out, /aria-label="Claude task cleaner effort"[^>]*>(?:(?!<\/select>).)*<option value="medium" selected="">/s);
  assert.match(out, /Clean up tasks<\/button>/);
  const phone = renderToStaticMarkup(createElement(HarnessTab, { ctx: { ...ctx, mobile: true } }));
  assert.match(phone, /aria-label="Claude task cleaner model"/);
  assert.match(phone, new RegExp(`Start the cleaner and answer its questions on your ${THIS_HOST}`));
  assert.doesNotMatch(phone, /Clean up tasks<\/button>/, "cleaner.* has no remote access, so the phone offers no button");
  for (const type of ["cleaner.run", "cleaner.report", "cleaner.decide"]) assert.ok(CALLABLE_TYPES.has(type), type);
  const sent = [];
  const bridge = { ksp: { call: async (type, body) => { sent.push([type, body.task_ids, body.archive, typeof body.command_id]); return report(); } } };
  await runCleaner(bridge);
  await decideCleaner(bridge, ["a"], false);
  assert.deepEqual(sent, [["cleaner.run", undefined, undefined, "string"], ["cleaner.decide", ["a"], false, "string"]]);
});

test("a task named in Settings is found in any project, loading what the sidebar lacks first", async () => {
  const steps = [];
  const open = { task_id: "t1", project_id: "p1", key: "KAI-1", status: "backlog" };
  const other = { task_id: "t2", project_id: "p2", key: "FOC-2", status: "backlog" };
  const closed = { task_id: "t3", project_id: "p1", key: "KAI-3", status: "resolved" };
  const model = {
    current: { selectedProjectId: "p1", tasks: [open], closedTasks: null },
    selectProject: async (id) => { steps.push(`project ${id}`); model.current = { selectedProjectId: id, tasks: [other], closedTasks: null }; },
    expandClosed: async () => { steps.push("closed"); model.current = { ...model.current, closedTasks: [closed] }; },
  };
  const bridge = { ksp: { call: async (type, body) => { steps.push(type); return { task: [open, other, closed].find((t) => t.task_id === body.task_id) }; } } };
  const off = onReveal((key) => steps.push(key));
  try {
    await revealAnywhere(bridge, model, "t1");
    await revealAnywhere(bridge, model, "t3");
    await revealAnywhere(bridge, model, "t2");
  } finally { off(); }
  assert.deepEqual(steps, ["KAI-1", "task.get", "closed", "KAI-3", "task.get", "project p2", "FOC-2"]);
});
