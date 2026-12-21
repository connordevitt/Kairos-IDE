// KAI-166: the terminal host's session slots in the queue. On 2026-12-07 the host sat at 64 of 64
// and a launch failed with an opaque E_LIMIT_SESSIONS. The header shows "Agents N/64"; from 8 slots
// left a banner says what happens at the cap; a launch refused at the cap shows its reason at once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { THIS_HOST } from "@kairos/domain/host";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandError, runCommand } from "../dist/renderer/commands.js";
import { ListModel, changesHostSlots, parseHostSlots } from "../dist/renderer/load.js";
import { QueueRail } from "../dist/renderer/queue/QueueRail.js";
import { SLOTS_WARN_MARGIN, SlotCount, SlotsBanner, slotsTone, slotsWarning } from "../dist/renderer/queue/SessionSlots.js";
import { FakeBridge, PROJECT, taskView } from "./fake-bridge.mjs";

test("tone and warning: ok with more than 8 free, warn from 8 free, full at the cap", () => {
  assert.equal(SLOTS_WARN_MARGIN, 8);
  assert.equal(slotsTone({ used: 55, max: 64 }), "ok");
  assert.equal(slotsWarning({ used: 55, max: 64 }), null);
  assert.equal(slotsTone({ used: 56, max: 64 }), "warn");
  assert.equal(slotsWarning({ used: 56, max: 64 }), `8 agent session slots left on this ${THIS_HOST} (56 of 64 in use). At 64, new agents cannot start. End agents you no longer need, or turn on Settings › Suspend idle agents.`);
  assert.equal(slotsWarning({ used: 63, max: 64 }), `1 agent session slot left on this ${THIS_HOST} (63 of 64 in use). At 64, new agents cannot start. End agents you no longer need, or turn on Settings › Suspend idle agents.`);
  assert.equal(slotsTone({ used: 64, max: 64 }), "full");
  assert.equal(slotsTone({ used: 70, max: 64 }), "full");
  assert.equal(slotsWarning({ used: 64, max: 64 }), `This ${THIS_HOST} is full: 64 of 64 agent sessions are running on it. New agents cannot start, including ones launched for a cluster node. End agents you no longer need, or turn on Settings › Suspend idle agents.`);
  assert.match(slotsWarning({ used: 96, max: 96, auto: 96, hostMax: 400 }), /no longer need, raise Settings › Maximum agents, or turn on/, "raising is offered when the host has room");
  assert.doesNotMatch(slotsWarning({ used: 64, max: 64, auto: 96, hostMax: 64 }), /Maximum agents/, "and not when the running host itself stops there");
});

test("the count and the banner render by tone, and nothing renders without a count", () => {
  assert.equal(renderToStaticMarkup(createElement(SlotCount, { slots: null })), "");
  assert.equal(renderToStaticMarkup(createElement(SlotCount, { slots: undefined })), "");
  assert.match(renderToStaticMarkup(createElement(SlotCount, { slots: { used: 28, max: 64 } })), /class="fq-slots tone-ok"[^>]*>Agents 28\/64</);
  assert.match(renderToStaticMarkup(createElement(SlotCount, { slots: { used: 58, max: 64 } })), /class="fq-slots tone-warn"/);
  assert.match(renderToStaticMarkup(createElement(SlotCount, { slots: { used: 64, max: 64 } })), /class="fq-slots tone-full"[^>]*title="Every agent session slot on this (Mac|PC|computer) is taken \(64 of 64\)/);
  assert.equal(renderToStaticMarkup(createElement(SlotsBanner, { slots: { used: 28, max: 64 } })), "");
  assert.equal(renderToStaticMarkup(createElement(SlotsBanner, { slots: null })), "");
  assert.match(renderToStaticMarkup(createElement(SlotsBanner, { slots: { used: 58, max: 64 } })), /class="banner fq-banner warn"[^>]*>6 agent session slots left/);
  assert.match(renderToStaticMarkup(createElement(SlotsBanner, { slots: { used: 64, max: 64 } })), /class="banner fq-banner bad"[^>]*>This (Mac|PC|computer) is full/);
  // KAI-178: memory pressure turns the count amber and says so. It is never a banner or a refusal.
  const strained = renderToStaticMarkup(createElement(SlotCount, { slots: { used: 28, max: 96, memoryStrained: true } }));
  assert.match(strained, /class="fq-slots tone-warn"[^>]*title="28 of 96 [^"]*Memory is under pressure[^"]*"[^>]*>Agents 28\/96</);
  assert.equal(slotsWarning({ used: 28, max: 96, memoryStrained: true }), null);
});

test("parse and event filter", () => {
  assert.deepEqual(parseHostSlots({ session_slots: { used: 3, max: 64 } }), { used: 3, max: 64 });
  assert.deepEqual(parseHostSlots({ session_slots: { used: 3, max: 96, auto: 96, host_max: 400 } }), { used: 3, max: 96, auto: 96, hostMax: 400 });
  assert.deepEqual(parseHostSlots({ session_slots: { used: 3, max: 96, auto: "96", host_max: 0 } }), { used: 3, max: 96 }, "a malformed extra is left out");
  const reading = (memory, swap) => ({ cpu_used_fraction: 1, cpu_core_count: 12, memory_used_fraction: memory, memory_used_bytes: 1, memory_total_bytes: 2, swap_used_bytes: swap, session_slots: { used: 3, max: 64 } });
  assert.equal(parseHostSlots(reading(0.95, 0)).memoryStrained, true);
  assert.equal(parseHostSlots(reading(0.85, 5e9)).memoryStrained, true);
  assert.equal(parseHostSlots(reading(0.85, 1e9)).memoryStrained, undefined);
  assert.equal(parseHostSlots(reading(0.5, 9e9)).memoryStrained, undefined, "a busy CPU or old swap alone is not memory pressure");
  for (const bad of [null, {}, { session_slots: null }, { session_slots: { used: -1, max: 64 } }, { session_slots: { used: 1, max: 0 } }, { session_slots: { used: "1", max: 64 } }, { session_slots: { used: 1.5, max: 64 } }]) assert.equal(parseHostSlots(bad), null);
  assert.equal(changesHostSlots("runtime.started", {}), true);
  assert.equal(changesHostSlots("runtime.ended", {}), true);
  assert.equal(changesHostSlots("session.state_changed", { from: "starting", to: "running" }), true);
  assert.equal(changesHostSlots("session.state_changed", { from: "running", to: "waiting_input" }), false);
  assert.equal(changesHostSlots("task.updated", {}), false);
});

test("the queue rail shows the count in its header and the full banner above it", async () => {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: [taskView()].map(({ agents: _a, ...row }) => row), next_cursor: null }));
  bridge.on("task.get", async () => ({ task: taskView() }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  bridge.on("capacity.get", async () => ({ session_slots: { used: 64, max: 64 } }));
  const model = new ListModel(bridge);
  await model.load();
  const html = renderToStaticMarkup(createElement(QueueRail, { bridge, model, intents: { openAgent() {}, openDocument() {}, openFiles() {}, setMode() {} }, selectedAgentId: null }));
  const banner = html.indexOf(`This ${THIS_HOST} is full`);
  const header = html.indexOf("fq-project-header");
  assert.ok(banner > -1 && banner < header, "the banner sits above the project header");
  assert.match(html.slice(header), /class="fq-slots tone-full"[^>]*>Agents 64\/64</);
});

test("a launch refused at the cap shows its reason at once; other retryable errors still retry", async () => {
  const phases = [];
  let calls = 0;
  const full = await runCommand({
    type: "session.create", progressLabel: "Launching…",
    call: async () => { calls += 1; throw new CommandError("E_LIMIT_SESSIONS", "The terminal host is full: 64 of 64 agent sessions are running, so nothing was started. End agents you no longer need, then launch again.", true, { used: 64, max: 64 }); },
    body: (id) => ({ command_id: id }), onPhase: (p) => phases.push(p), sleep: async () => {}, mintId: () => "cmd-full",
  });
  assert.equal(calls, 1, "never retried in a loop: it needs a person to end an agent first");
  assert.deepEqual(full, { phase: "failed", message: "E_LIMIT_SESSIONS: The terminal host is full: 64 of 64 agent sessions are running, so nothing was started. End agents you no longer need, then launch again." });

  let busy = 0;
  const retried = await runCommand({
    type: "session.create", progressLabel: "Launching…",
    call: async () => { busy += 1; if (busy < 3) throw new CommandError("E_BUSY", "busy", true); return { ok: true }; },
    body: (id) => ({ command_id: id }), onPhase: () => {}, sleep: async () => {}, mintId: () => "cmd-busy",
  });
  assert.equal(retried.phase, "done");
  assert.equal(busy, 3);
});
