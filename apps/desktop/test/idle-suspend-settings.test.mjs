// KAI-166: Settings › General › Idle agents. "Suspend idle agents after" writes kairosd's
// sessions.idle_suspend_minutes (null is off, the default); the line under it is the one-sentence tradeoff.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IDLE_SUSPEND_CHOICES, idleDurationText, idleSuspendMinutes } from "../dist/renderer/api/core-agents.js";
import { GeneralTab, IDLE_SUSPEND_TRADEOFF, IdleAgentsCard } from "../dist/renderer/settings/sections/GeneralTab.js";
import { ListModel } from "../dist/renderer/load.js";
import { capital, THIS_HOST } from "@kairos/domain/host";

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

test("the setting reads as off unless kairosd reports whole minutes from 1 to 1440", () => {
  for (const off of [null, undefined, {}, { "sessions.idle_suspend_minutes": null }, { "sessions.idle_suspend_minutes": 0 }, { "sessions.idle_suspend_minutes": 1441 }, { "sessions.idle_suspend_minutes": "60" }]) {
    assert.equal(idleSuspendMinutes(off), null, JSON.stringify(off));
  }
  assert.equal(idleSuspendMinutes({ "sessions.idle_suspend_minutes": 120 }), 120);
  assert.deepEqual(IDLE_SUSPEND_CHOICES.map(idleDurationText), ["Off", "15 min", "30 min", "1 hour", "2 hours", "4 hours", "8 hours", "1 day"]);
  assert.equal(idleDurationText(45), "45 min");
  assert.equal(idleDurationText(90), "90 min");
});

test("the tradeoff is one sentence naming what is freed, what is kept, and what is lost", () => {
  assert.equal(IDLE_SUSPEND_TRADEOFF.split(/[.!?](\s|$)/).filter((part) => part.trim() !== "").length, 1, "one sentence");
  for (const words of [/session slot and memory/, /same conversation/, /still running in their terminal stops/, /can't receive messages until resumed/]) assert.match(IDLE_SUSPEND_TRADEOFF, words);
});

test("General shows Idle agents after Mac restarts, off by default, with the tradeoff under the control", () => {
  const html = renderToStaticMarkup(createElement(GeneralTab, { ctx: fakeCtx() }));
  const restarts = html.indexOf(`aria-label="${capital(THIS_HOST)} restarts"`);
  const idle = html.indexOf('aria-label="Idle agents"');
  assert.ok(restarts >= 0 && idle > restarts, `Idle agents follows ${capital(THIS_HOST)} restarts`);
  assert.ok(idle < html.indexOf('aria-label="Notifications"'));
  const card = renderToStaticMarkup(createElement(IdleAgentsCard, { ctx: fakeCtx() }));
  assert.match(card, /<select aria-label="Suspend idle agents after">/);
  assert.match(card, /<option value="off" selected="">Off<\/option>/);
  assert.ok(card.includes(IDLE_SUSPEND_TRADEOFF.replace(/'/g, "&#x27;")), "the tradeoff sentence is shown");
});

test("the control shows kairosd's value, keeps an unlisted one, and writes only its own key", () => {
  const two = renderToStaticMarkup(createElement(IdleAgentsCard, { ctx: fakeCtx({ settings: { "sessions.idle_suspend_minutes": 120 } }) }));
  assert.match(two, /<option value="120" selected="">2 hours<\/option>/);
  const odd = renderToStaticMarkup(createElement(IdleAgentsCard, { ctx: fakeCtx({ settings: { "sessions.idle_suspend_minutes": 45 } }) }));
  assert.match(odd, /<option value="45" selected="">45 min<\/option>/, "a value set from the CLI or settings.json still shows");
  const disabled = renderToStaticMarkup(createElement(IdleAgentsCard, { ctx: fakeCtx({ disabled: true }) }));
  assert.match(disabled, /<select aria-label="Suspend idle agents after" disabled="">/);
  const changes = [];
  const card = IdleAgentsCard({ ctx: fakeCtx({ change: (patch) => changes.push(patch) }) });
  const select = card.props.children.props.children;
  select.props.onChange({ target: { value: "60" } });
  select.props.onChange({ target: { value: "off" } });
  assert.deepEqual(changes, [{ "sessions.idle_suspend_minutes": 60 }, { "sessions.idle_suspend_minutes": null }]);
});
