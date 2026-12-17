// KAI-156 lane D: the task outputs view. The model (order, click routing, time labels, the poller),
// the desktop list (OutputsList, the Evidence tab's lead section) and its click handling, the phone's
// Outputs segment, and the demo bridge's answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { listOutputs, openOutput, readWholeOutput } from "../dist/renderer/api/files.js";
import { OutputsList, openOutputEntry, runOutputAction } from "../dist/renderer/viewers/OutputsSection.js";
import { OUTPUTS_POLL_MS, OutputsPoller, formatModified, fullModified, isMarkdown, listingSignature, outputClick, outputFolder, outputRows } from "../dist/renderer/viewers/outputs.js";
import { OutputsListView } from "../dist/renderer/mobile/OutputsView.js";
import { PlansScreen } from "../dist/renderer/mobile/PlansScreen.js";
import { demoBridge } from "../dist/renderer/mobile/demo-bridge.js";
import { FakeBridge } from "./fake-bridge.mjs";
import { FakeTimers, settle } from "./workbench-fakes.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708192";
// A fixed local "now": 2026-12-06 17:40 local time, so labels do not depend on the clock or zone.
const NOW = new Date(2026, 11, 6, 17, 40, 0).getTime();
const local = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();
const entry = (path, size, mtime) => ({ path, name: path.split("/").at(-1), size, mtime_ms: mtime });
const LISTING = {
  exists: true,
  truncated: false,
  entries: [
    entry("LEDGER.md", 412, local(2026, 12, 6, 2, 35)),
    entry("runs/2026-12-07/prs.csv", 2048, local(2026, 12, 5, 23, 10)),
    entry("REPORT.md", 5120, local(2026, 12, 6, 2, 40)),
    entry("tool.command", 30, local(2025, 11, 2, 9, 0)),
  ],
};

test("outputRows: newest first, path breaking ties", () => {
  const tie = local(2026, 12, 6, 1, 0);
  const rows = outputRows([...LISTING.entries, entry("b.md", 1, tie), entry("a.md", 1, tie)]);
  assert.deepEqual(rows.map((e) => e.path), ["REPORT.md", "LEDGER.md", "a.md", "b.md", "runs/2026-12-07/prs.csv", "tool.command"]);
});

test("outputClick: Markdown renders in Kairos, documents and media open in their app, the rest reveal", () => {
  assert.equal(outputClick("REPORT.md"), "document");
  assert.equal(outputClick("runs/notes.MARKDOWN"), "document");
  for (const path of ["prs.csv", "deck.pptx", "shot.png", "x/report.pdf", "log.txt"]) assert.equal(outputClick(path), "open", path);
  for (const path of ["tool.command", "run.sh", "App.app", "noext", "page.html", ".md"]) assert.equal(outputClick(path), "reveal", path);
  assert.equal(isMarkdown("a.md/file"), false, "the extension is the last segment's");
  assert.equal(outputFolder("runs/2026-12-07/prs.csv"), "runs/2026-12-07/");
  assert.equal(outputFolder("REPORT.md"), "");
});

test("formatModified: today, yesterday, this year, older; the tooltip has the full local time", () => {
  assert.equal(formatModified(local(2026, 12, 6, 2, 40), NOW), "Today 02:40");
  assert.equal(formatModified(local(2026, 12, 5, 23, 10), NOW), "Yesterday 23:10");
  assert.equal(formatModified(local(2026, 3, 9, 8, 5), NOW), "Mar 9, 08:05");
  assert.equal(formatModified(local(2025, 11, 2, 9, 0), NOW), "Nov 2, 2025");
  assert.equal(fullModified(local(2026, 12, 6, 2, 40)), "2026-12-06 02:40:00");
});

test("OutputsPoller: lists at once when shown, re-arms only after a poll settles, stops when hidden, reports only changes", async () => {
  const timers = new FakeTimers();
  let answer = { exists: false, entries: [], truncated: false };
  let calls = 0;
  let release = null;
  const seen = [];
  const errors = [];
  const poller = new OutputsPoller({
    list: async () => {
      calls += 1;
      if (release !== null) await new Promise((r) => { const go = release; release = () => { r(); go?.(); }; });
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onListing: (l) => seen.push(l),
    onError: (e) => errors.push(e),
    timers,
  });
  poller.setVisible(true);
  await settle();
  assert.equal(calls, 1);
  assert.equal(seen.length, 1, "the first listing renders");
  timers.advance(OUTPUTS_POLL_MS);
  await settle();
  assert.equal(calls, 2);
  assert.equal(seen.length, 1, "an unchanged listing does not re-render");
  answer = LISTING;
  timers.advance(OUTPUTS_POLL_MS);
  await settle();
  assert.equal(seen.length, 2, "a new file renders");
  // A slow poll: no timer is armed while it is out, so requests never overlap.
  release = () => {};
  timers.advance(OUTPUTS_POLL_MS);
  await settle();
  assert.equal(calls, 4);
  assert.equal(timers.pending, 0, "nothing armed while a poll is out");
  poller.refresh();
  await settle();
  assert.equal(calls, 4, "refresh while a poll is out waits for it");
  const go = release; release = null; go();
  await settle();
  assert.equal(timers.pending, 1, "re-armed after it settled");
  // A failure is reported, the poll re-arms, and the next good answer renders again.
  answer = new Error("kairosd restarting");
  timers.advance(OUTPUTS_POLL_MS);
  await settle();
  assert.equal(errors.length, 1);
  answer = LISTING;
  timers.advance(OUTPUTS_POLL_MS);
  await settle();
  assert.equal(seen.length, 3, "the same listing renders again after a failure");
  poller.setVisible(false);
  assert.equal(timers.pending, 0, "hidden: no poll armed");
  const before = calls;
  timers.advance(OUTPUTS_POLL_MS * 5);
  await settle();
  assert.equal(calls, before);
  poller.setVisible(true);
  await settle();
  assert.equal(calls, before + 1, "shown again: lists at once");
  poller.dispose();
  assert.equal(timers.pending, 0);
  assert.notEqual(listingSignature(LISTING), listingSignature({ ...LISTING, entries: LISTING.entries.slice(1) }));
});

test("OutputsList renders name, folder, size and modified time newest first, with Show in Finder and per-row reveal", () => {
  const html = renderToStaticMarkup(createElement(OutputsList, { listing: LISTING, now: NOW, onOpen: () => {}, onReveal: () => {} }));
  assert.match(html, /Outputs <span class="viewer-ev-count">4<\/span>/);
  assert.match(html, /Show in Finder/);
  const order = ["REPORT.md", "LEDGER.md", "prs.csv", "tool.command"].map((name) => html.indexOf(`</span>${name}</span>`));
  assert.ok(order.every((at) => at > 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "newest first");
  assert.match(html, /runs\/2026-12-07\/<\/span>prs\.csv/, "the subfolder shows before the name");
  assert.match(html, /5\.0 KB|5 KB|5\.0 KiB/);
  assert.match(html, /Today 02:40/);
  assert.match(html, /Yesterday 23:10/);
  assert.match(html, /Nov 2, 2025/);
  assert.match(html, /data-click="document"[\s\S]*data-click="document"[\s\S]*data-click="open"[\s\S]*data-click="reveal"/);
  assert.equal((html.match(/aria-label="Reveal [^"]+ in Finder"/g) ?? []).length, 4);
});

test("OutputsList: empty and missing folders have their own empty state; loading and truncated say so", () => {
  const missing = renderToStaticMarkup(createElement(OutputsList, { listing: { exists: false, entries: [], truncated: false }, onOpen: () => {}, onReveal: () => {} }));
  assert.match(missing, /No outputs yet\./);
  assert.doesNotMatch(missing, /Show in Finder/, "no folder to show");
  const empty = renderToStaticMarkup(createElement(OutputsList, { listing: { exists: true, entries: [], truncated: false }, onOpen: () => {}, onReveal: () => {} }));
  assert.match(empty, /The outputs folder is empty\./);
  assert.match(empty, /Show in Finder/);
  assert.match(renderToStaticMarkup(createElement(OutputsList, { listing: null, onOpen: () => {}, onReveal: () => {} })), /Loading outputs/);
  const truncated = renderToStaticMarkup(createElement(OutputsList, { listing: { ...LISTING, truncated: true }, now: NOW, onOpen: () => {}, onReveal: () => {} }));
  assert.match(truncated, /4\+/);
  assert.match(truncated, /more files than the list shows/);
});

test("clicks: Markdown opens in the document panel under the task root; others reveal or open through kairosd", async () => {
  const bridge = new FakeBridge();
  bridge.handlers.set("file.outputs.open", (body) => ({ path: body.path, action: body.action, receipt: {} }));
  const opened = [];
  const notices = [];
  const deps = { bridge, taskId: TASK, intents: { openDocument: (root, path) => opened.push({ root, path }) }, notify: (m) => notices.push(m) };
  await openOutputEntry(entry("runs/REPORT.md", 1, 1), deps);
  assert.deepEqual(opened, [{ root: { kind: "task", task_id: TASK }, path: "outputs/runs/REPORT.md" }]);
  assert.equal(bridge.calls.length, 0, "Markdown needs no kairosd call");
  await openOutputEntry(entry("prs.csv", 1, 1), deps);
  await openOutputEntry(entry("tool.command", 1, 1), deps);
  await runOutputAction(deps, "", "reveal");
  assert.deepEqual(bridge.calls.map((c) => [c.type, c.body.path, c.body.action]), [
    ["file.outputs.open", "prs.csv", "open"], ["file.outputs.open", "tool.command", "reveal"], ["file.outputs.open", "", "reveal"],
  ]);
  for (const call of bridge.calls) {
    assert.equal(call.body.task_id, TASK);
    assert.match(call.body.command_id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "a fresh UUIDv7 per click");
  }
  assert.notEqual(bridge.calls[0].body.command_id, bridge.calls[1].body.command_id);
  assert.deepEqual(notices.filter((n) => n !== null), []);
});

test("clicks: kairosd refusing to open a type falls back to reveal; other failures and an older kairosd show a notice", async () => {
  const bridge = new FakeBridge();
  bridge.handlers.set("file.outputs.open", (body) => (body.action === "open" ? Object.assign(new Error("not openable"), { code: "E_INVALID_ARGUMENT", details: { reason: "not_openable" } }) : { path: body.path, action: body.action, receipt: {} }));
  const notices = [];
  const deps = { bridge, taskId: TASK, intents: { openDocument: () => {} }, notify: (m) => notices.push(m) };
  await openOutputEntry(entry("data.json", 1, 1), deps);
  assert.deepEqual(bridge.calls.map((c) => c.body.action), ["open", "reveal"]);
  assert.deepEqual(notices.filter((n) => n !== null), []);
  bridge.handlers.set("file.outputs.open", () => Object.assign(new Error("/usr/bin/open exited 1"), { code: "E_IO" }));
  await runOutputAction(deps, "REPORT.md", "reveal");
  assert.equal(notices.at(-1), "Could not reveal REPORT.md: /usr/bin/open exited 1");
  bridge.handlers.delete("file.outputs.open");
  await runOutputAction(deps, "", "reveal");
  assert.equal(notices.at(-1), "Reveal and open need the updated Kairos service.");
});

test("api: file.outputs.* bodies; readWholeOutput pages a large output and restarts when it changes", async () => {
  const bridge = new FakeBridge();
  bridge.handlers.set("file.outputs.list", () => LISTING);
  assert.deepEqual(await listOutputs(bridge, TASK), LISTING);
  assert.deepEqual(bridge.calls.at(-1), { type: "file.outputs.list", body: { task_id: TASK } });
  bridge.handlers.set("file.outputs.open", (body) => body);
  await openOutput(bridge, "c1", TASK, "REPORT.md", "reveal");
  assert.deepEqual(bridge.calls.at(-1).body, { command_id: "c1", task_id: TASK, path: "REPORT.md", action: "reveal" });
  const text = "x".repeat(250_000);
  let revision = "sha256:a";
  let reads = 0;
  bridge.handlers.set("file.outputs.read", (body) => {
    reads += 1;
    const offset = body.offset ?? 0;
    const length = Math.min(body.length ?? 196_608, text.length - offset);
    const page = { path: body.path, tier: "full", encoding: "utf-8", eol: "none", text: text.slice(offset, offset + length), bytes: text.length, disk_revision: revision, truncated: true, long_lines: true, offset, length };
    if (reads === 1) revision = "sha256:b"; // Changes once, after the first page: the reader restarts.
    return page;
  });
  const whole = await readWholeOutput(bridge, TASK, "big.md");
  assert.equal(whole.text, text);
  assert.equal(whole.truncated, false);
  assert.equal(reads, 4, "two pages, a restart, two pages");
  assert.deepEqual(bridge.calls.filter((c) => c.type === "file.outputs.read").at(0).body, { task_id: TASK, path: "big.md" });
});

test("phone: Markdown outputs are buttons, other files say to open them on the Mac; empty states match the desktop", () => {
  let opened = null;
  const html = renderToStaticMarkup(createElement(OutputsListView, { listing: LISTING, now: NOW, onOpenMarkdown: (p) => (opened = p) }));
  assert.match(html, /<li data-markdown="true"><button type="button">/);
  assert.match(html, /<li data-markdown="false"><div class="m-list-row">/);
  assert.equal((html.match(new RegExp(String.raw`Open it on your ${THIS_HOST}`, "g")) ?? []).length, 2);
  assert.ok(html.indexOf(">REPORT.md<") < html.indexOf(">LEDGER.md<"), "newest first");
  assert.match(html, /runs\/2026-12-07\//);
  assert.match(html, /Today 02:40/);
  assert.equal(opened, null);
  assert.match(renderToStaticMarkup(createElement(OutputsListView, { listing: { exists: false, entries: [], truncated: false }, onOpenMarkdown: () => {} })), /No outputs yet\./);
  assert.match(renderToStaticMarkup(createElement(OutputsListView, { listing: { exists: true, entries: [], truncated: false }, onOpenMarkdown: () => {} })), /The outputs folder is empty\./);
});

test("phone: the Plans screen has an Outputs segment, without the draft banner", () => {
  const bridge = demoBridge();
  const html = renderToStaticMarkup(createElement(PlansScreen, { plans: [], evidence: [], outputs: { bridge, taskId: TASK }, initialView: "outputs" }));
  assert.match(html, /role="tab" aria-selected="true" class="on">Outputs</);
  assert.match(html, /Loading outputs/, "the live list loads after mount");
  assert.doesNotMatch(html, /m-draft/, "outputs are live, so no draft banner");
  const plan = renderToStaticMarkup(createElement(PlansScreen, { plans: [], evidence: [], outputs: null, initialView: "outputs" }));
  assert.match(plan, /No task to show outputs for/);
});

test("demo bridge answers file.outputs.list and file.outputs.read, and readWholeOutput reads through it", async () => {
  const bridge = demoBridge();
  const listing = await listOutputs(bridge, TASK);
  assert.equal(listing.exists, true);
  assert.deepEqual(outputRows(listing.entries).map((e) => e.path), ["REPORT.md", "LEDGER.md", "runs/2026-12-07/prs.csv"]);
  const report = await readWholeOutput(bridge, TASK, "REPORT.md");
  assert.match(report.text, /^# Night run report/);
  await assert.rejects(readWholeOutput(bridge, TASK, "missing.md"), (e) => e.code === "E_NOT_FOUND");
  await assert.rejects(openOutput(bridge, "c", TASK, "REPORT.md", "reveal"), (e) => e.code === "E_DEMO");
});
