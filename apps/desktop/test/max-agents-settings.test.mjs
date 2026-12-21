// KAI-178: Settings › General › Maximum agents writes kairosd's sessions.max_agents (null is Auto, the
// default). It shows what Auto means here, and says when the running terminal host still stops lower.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MAX_AGENTS_CEILING, MAX_AGENTS_CHOICES, maxAgentsSetting } from "../dist/renderer/api/core-agents.js";
import { GeneralTab, MaxAgentsSetting } from "../dist/renderer/settings/sections/GeneralTab.js";
import { ListModel } from "../dist/renderer/load.js";

function fakeCtx(overrides = {}) {
  const bridge = { daemon: { status: () => new Promise(() => {}) }, ksp: { call: () => new Promise(() => {}) } };
  return {
    bridge, model: new ListModel(bridge),
    intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {}, openDevelopment() {} },
    settings: null, malformed: false, disabled: false,
    change() {}, openAnalytics() {}, close() {},
    ...overrides,
  };
}
const html = (slots, settings = null, more = {}) => renderToStaticMarkup(createElement(MaxAgentsSetting, { ctx: fakeCtx({ settings, ...more }), slots }));

test("the setting reads as Auto unless kairosd reports a whole number from 1 to 400", async () => {
  for (const auto of [null, undefined, {}, { "sessions.max_agents": null }, { "sessions.max_agents": 0 }, { "sessions.max_agents": 401 }, { "sessions.max_agents": "96" }]) assert.equal(maxAgentsSetting(auto), null, JSON.stringify(auto));
  assert.equal(maxAgentsSetting({ "sessions.max_agents": 128 }), 128);
  assert.equal(MAX_AGENTS_CHOICES[0], null);
  assert.equal(MAX_AGENTS_CHOICES.at(-1), MAX_AGENTS_CEILING);
  const { LIMITS } = await import("@kairos/ksp/pty");
  assert.equal(MAX_AGENTS_CEILING, LIMITS.max_sessions, "the control never offers more than the terminal host takes");
});

test("General shows it right after Idle agents, on Auto, and Auto says its number when kairosd does", () => {
  const page = renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx() }));
  const idle = page.indexOf('aria-label="Idle agents"');
  const max = page.indexOf('aria-label="Maximum agents"');
  assert.ok(idle >= 0 && max > idle && max < page.indexOf('aria-label="Notifications"'));
  assert.match(html(null), /<option value="auto" selected="">Auto<\/option>/);
  assert.match(html({ used: 3, max: 96, auto: 96, hostMax: 400 }), /<option value="auto" selected="">Auto \(96\)<\/option>/);
  assert.match(html(null), /cluster node runs here too/);
});

test("another device's page sets that device's own limit, by name, and says nothing about this computer's", () => {
  const page = (settings) => renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx({ otherDevice: "Studio", settings }) }));
  const shown = page({ "sessions.max_agents": 128 });
  assert.match(shown, /How many agents Studio runs at once\. An agent launched there for a cluster node runs on Studio too/);
  assert.match(shown, /<option value="128" selected="">128<\/option>/);
  assert.match(page({ "sessions.max_agents": null }), /<option value="auto" selected="">Auto<\/option>/, "Studio's Auto number is not known here");
  assert.doesNotMatch(page({}), /Maximum agents/, "a Kairos from before KAI-178 does not have it");
  assert.doesNotMatch(page(null), /Maximum agents/, "not read yet");
});

test("it says so while the running terminal host stops lower than the choice", () => {
  const note = /The terminal host running now stops at 64; the higher limit starts when an update restarts it\./;
  assert.match(html({ used: 3, max: 64, auto: 96, hostMax: 64 }), note, "Auto is 96 and the old host runs 64");
  assert.match(html({ used: 3, max: 64, auto: 64, hostMax: 64 }, { "sessions.max_agents": 128 }), note);
  assert.doesNotMatch(html({ used: 3, max: 64, auto: 64, hostMax: 64 }), note);
  assert.doesNotMatch(html({ used: 3, max: 32, auto: 96, hostMax: 64 }, { "sessions.max_agents": 32 }), note);
  assert.doesNotMatch(html({ used: 3, max: 96, auto: 96, hostMax: 400 }), note);
  assert.doesNotMatch(html({ used: 3, max: 64 }), note, "an older kairosd says neither");
});

test("the control keeps an unlisted value, can be disabled, and writes only its own key", () => {
  assert.match(html(null, { "sessions.max_agents": 70 }), /<option value="70" selected="">70<\/option>/);
  assert.match(html(null, null, { disabled: true }), /<select aria-label="Maximum agents" disabled="">/);
  const changes = [];
  const card = MaxAgentsSetting({ ctx: fakeCtx({ change: (patch) => changes.push(patch) }), slots: null });
  const select = card.props.children.props.children;
  select.props.onChange({ target: { value: "128" } });
  select.props.onChange({ target: { value: "auto" } });
  assert.deepEqual(changes, [{ "sessions.max_agents": 128 }, { "sessions.max_agents": null }]);
});
