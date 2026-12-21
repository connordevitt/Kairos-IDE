// KAI-152: Settings › Task placement agent › Task matching (harness-matching.tsx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MATCH_STRATEGIES, strategyById } from "@kairos/domain/task-matching";
import { findTaskMatch, placedLaunchBody } from "../dist/renderer/launch-options.js";
import { MatchQuestion } from "../dist/renderer/queue/PlacementList.js";
import { dropPlace, placedProvider, ProviderOrderSection } from "../dist/renderer/settings/harness-provider-order.js";
import { ruleSentence, TaskMatchingRows } from "../dist/renderer/settings/harness-matching.js";
import { placementNote } from "../dist/renderer/launch-options.js";

const ctx = (strategy) => ({
  bridge: { ksp: { call: async () => { throw Object.assign(new Error("not found"), { code: "E_NOT_FOUND" }); } } },
  settings: strategy === undefined ? {} : { "placement.strategy": strategy },
  change() {}, intents: { openDocument() {} },
});
const escape = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

test("the dropdown lists every strategy; Off shows no slider and no prompt", () => {
  const html = renderToStaticMarkup(createElement(TaskMatchingRows, { ctx: ctx("off"), disabled: false }));
  assert.match(html, /aria-label="Task matching strategy"/);
  for (const s of MATCH_STRATEGIES) assert.ok(html.includes(`<option value="${s.id}"`), s.id);
  assert.ok(html.includes(escape(strategyById("off").description)));
  assert.doesNotMatch(html, /Edit in Review|aria-label="Join at"/);
});

test("a chosen strategy shows its file, its rule, its prompt, and Edit in Review", () => {
  for (const s of MATCH_STRATEGIES.filter((m) => m.id !== "off")) {
    const html = renderToStaticMarkup(createElement(TaskMatchingRows, { ctx: ctx(s.id), disabled: false }));
    assert.ok(html.includes(`task-matching/${s.id}.md`), s.id);
    assert.ok(html.includes(escape(ruleSentence(s.rule, 0.6))), s.id);
    assert.ok(html.includes(escape(s.instructions.split("\n")[0])), s.id);
    assert.match(html, /Edit in Review/);
    assert.doesNotMatch(html, /Reset to default/, "a default file has nothing to reset");
  }
  assert.equal(ruleSentence(strategyById("strict").rule, 0.6), "Joins when the answer names a task as “same” at 60% confidence or more.");
  assert.equal(ruleSentence(strategyById("feature").rule, 0.75), "Joins when 2 of 3 parallel answers name the same task as “same” or “feature” at 75% confidence or more.");
});

test("New Task says a matched launch was matched, not just added", () => {
  assert.equal(placementNote({ task_key: "KAI-1", task_title: "Rail", task_created: false, reason: "matched-task" }), "Matched to KAI-1 · Rail");
  assert.equal(placementNote({ task_key: "KAI-1", task_created: false, reason: "prompt-ticket" }), "Added to KAI-1");
});

test("Join at is a slider at 60% until it is moved", () => {
  const html = (settings) => renderToStaticMarkup(createElement(TaskMatchingRows, { ctx: { ...ctx("strict"), settings }, disabled: false }));
  assert.match(html({}), /<input type="range" aria-label="Join at" min="0.3" max="1" step="0.05" aria-valuetext="60%" value="0.6"\/>/);
  assert.match(html({ "placement.match_confidence": 0.75 }), /aria-valuetext="75%"/);
  assert.match(html({ "placement.match_confidence": 0.75 }), /at 75% confidence or more/);
});

test("Provider order lists the ticked providers in order, then the rest; the last ticked one stays", () => {
  const html = (order) => renderToStaticMarkup(createElement(ProviderOrderSection, { ctx: { ...ctx(), settings: order === undefined ? {} : { "models.provider_order": order } } }));
  const labels = (text) => [...text.matchAll(/<span>([^<]*)<\/span>/g)].map((m) => m[1]);
  assert.deepEqual(labels(html()), ["1. Claude", "2. Codex", "3. Copilot", "Antigravity", "Kimi"]);
  assert.deepEqual(labels(html(["codex", "antigravity", "kimi"])), ["1. Codex", "2. Antigravity", "3. Kimi", "Claude", "Copilot"]);
  assert.deepEqual(labels(html(["codex"])), ["1. Codex", "Claude", "Copilot", "Antigravity", "Kimi"]);
  assert.match(html(["codex"]), /aria-label="Use Codex" disabled="" checked=""/);
  assert.equal(html().match(/class="settings-order-grip"[^>]*aria-label="Move /g).length, 3, "only ticked rows have a grip");
  assert.doesNotMatch(html(), /↑|↓/);
});

test("A dragged provider lands on the nearest place, and never outside the list", () => {
  assert.deepEqual(placedProvider(["claude", "codex", "antigravity", "kimi"], "kimi", 1), ["claude", "kimi", "codex", "antigravity"]);
  assert.deepEqual(placedProvider(["claude", "codex", "copilot"], "claude", 2), ["codex", "copilot", "claude"]);
  assert.deepEqual(placedProvider(["claude", "codex"], "codex", 9), ["claude", "codex"]);
  assert.deepEqual(placedProvider(["claude"], "kimi", 0), ["claude"], "an unticked provider stays out");
  assert.deepEqual([dropPlace(1, 14, 30, 3), dropPlace(1, 16, 30, 3), dropPlace(1, -400, 30, 3), dropPlace(1, 400, 30, 3), dropPlace(1, 50, 0, 3)], [1, 2, 0, 2, 1]);
});

test("New Task asks kairosd for a match first, and its launch says what was decided", async () => {
  const asked = [];
  const bridge = (answer) => ({ ksp: { call: async (type, body) => { asked.push([type, body]); return answer(); } } });
  const match = { task_id: "t", task_key: "KAI-1", title: "Rail", confidence: 0.45, join: false };
  assert.deepEqual(await findTaskMatch(bridge(() => ({ placement: { reason: "no-task", match } })), "c", "p", " Fix the rail "), match);
  assert.deepEqual(asked[0], ["placement.resolve", { command_id: "c", project_id: "p", prompt: "Fix the rail", create: false, match: true }]);
  assert.equal(await findTaskMatch(bridge(() => ({ placement: { reason: "no-task" } })), "c", "p", "x"), null);
  assert.equal(await findTaskMatch(bridge(() => ({ placement: { reason: "prompt-ticket" } })), "c", "p", "KAI-1"), undefined);
  assert.equal(await findTaskMatch(bridge(() => { throw new Error("E_ROLE_FORBIDDEN"); }), "c", "p", "x"), undefined);
  const body = (choice) => placedLaunchBody("c", "p", "x", { provider: "claude", options: {} }, { cols: 80, rows: 24 }, choice).placement;
  assert.deepEqual(body({ match: false }), { project_id: "p", prompt: "x", match: false });
  assert.deepEqual(body({ task_id: "t" }), { project_id: "p", prompt: "x", task_id: "t" });
  assert.deepEqual(body(), { project_id: "p", prompt: "x" });
  const html = renderToStaticMarkup(createElement(MatchQuestion, { match, onJoin() {}, onKeep() {} }));
  assert.match(html, /This may belong to <strong>KAI-1<\/strong> · Rail/);
  assert.match(html, /Add to KAI-1<.*Create a new task</);
});
