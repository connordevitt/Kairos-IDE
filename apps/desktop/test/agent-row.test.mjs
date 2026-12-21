// KAI-104: an agent box names its agent (title), its launch (CLI · model ·
// effort), its scope, and its live one-phrase status. Pure rules from
// queue/agent-labels.ts, plus the row's markup through renderToStaticMarkup.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { agentActivity, agentDisplayTitle, agentGlyphKey, agentLabel, agentScope, agentSpecParts, agentStartedAt, cliLabel, formatShortTime, modelLabel, uuidV7Time } from "../dist/renderer/queue/agent-labels.js";
import { AgentRow } from "../dist/renderer/queue/AgentRow.js";
import { FakeBridge, agentView, statusView } from "./fake-bridge.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const lone = { title: "Label agents in task cards", summary: "Show each agent's CLI,\n model, and scope.", agentCount: 1 };
const pair = { title: "Event pipeline rework", summary: "Split filtering from processing.", agentCount: 2 };

test("title: the agent's title, else the task title for a lone agent, else '<CLI> agent', never a short ID", () => {
  assert.equal(agentDisplayTitle(agentView({ title: "Pipeline filter" }), pair), "Pipeline filter");
  assert.equal(agentDisplayTitle(agentView({ title: "  " }), lone), "Label agents in task cards");
  assert.equal(agentDisplayTitle(agentView({ cli: "claude" }), pair), "Claude agent");
  assert.equal(agentDisplayTitle(agentView({ provider: "generic" }), pair), "Command agent");
  assert.equal(agentDisplayTitle(agentView({ provider: "codex" })), "Codex agent", "no task context");
  assert.equal(agentDisplayTitle(agentView({}), { ...lone, title: " " }), "Codex agent", "a blank task title falls through");
});

test("label: CLI · model · effort with human model labels, raw id fallback, 'default model', and no effort when unset", () => {
  assert.equal(agentLabel(agentView({ provider: "generic", cli: "claude", model: "claude-opus-5-5", effort: "xhigh" })), "Claude · Opus 5.5 · xhigh");
  assert.equal(agentLabel(agentView({ cli: "codex", model: "gpt-6-luna", effort: "high" })), "Codex · GPT-6 Luna · high");
  assert.equal(agentLabel(agentView({ cli: "claude", model: "claude-future-9" })), "Claude · claude-future-9");
  assert.equal(agentLabel(agentView({ cli: "kimi", model: null, effort: null })), "Kimi · default model");
  assert.equal(agentLabel(agentView({ cli: "shell" })), "Shell", "a shell has no model");
  assert.equal(agentLabel(agentView({ cli: "htop" })), "htop", "another command shows its own name");
  assert.equal(agentLabel(agentView({ provider: "generic" })), "Command", "before KAI-104: generic is Command");
  assert.equal(agentLabel(agentView({ provider: "codex" })), "Codex");
  assert.equal(cliLabel(agentView({ cli: "Claude" })), "Claude");
  assert.equal(modelLabel(null, "gpt-6-sol"), "GPT-6 Sol", "an unknown CLI still finds a listed model");
  assert.equal(agentGlyphKey(agentView({ provider: "generic", cli: "claude" })), "claude");
  assert.equal(agentGlyphKey(agentView({ provider: "generic" })), "generic");
});

test("scope: the agent's description; a lone agent's task summary as Whole task; several agents and none show nothing", () => {
  assert.deepEqual(agentScope(agentView({ description: "Filters raw events." }), pair), { text: "Filters raw events.", wholeTask: false });
  assert.deepEqual(agentScope(agentView({}), lone), { text: "Show each agent's CLI, model, and scope.", wholeTask: true });
  assert.equal(agentScope(agentView({}), pair), null);
  assert.equal(agentScope(agentView({}), { ...lone, summary: null }), null);
  assert.equal(agentScope(agentView({ description: " " })), null);
});

test("activity: emphasized while running, muted otherwise, cut at 60 characters, age in the tooltip", () => {
  const now = Date.parse("2026-11-30T12:00:30Z");
  const running = agentView({ activity: "creating pipeline filter…", activity_at: "2026-11-30T12:00:18Z" });
  assert.deepEqual(agentActivity(running, now), { text: "creating pipeline filter…", live: true, tooltip: "creating pipeline filter…\nUpdated 12 s ago" });
  const waiting = agentView({ activity: "creating post-filter processing loop…", activity_at: "2026-11-30T11:57:30Z", status: statusView({ state: "waiting_input" }) });
  assert.equal(agentActivity(waiting, now).live, false);
  assert.equal(agentActivity(waiting, now).tooltip, "creating post-filter processing loop…\nUpdated 3 min ago");
  assert.equal(agentActivity(running, now, true).live, false, "a stale list mutes it");
  assert.equal(agentActivity(agentView({ activity: "x".repeat(80) }), now).text.length, 60);
  assert.equal(agentActivity(agentView({ activity: "no time" }), now).tooltip, "no time");
  assert.equal(agentActivity(agentView({ activity: null }), now), null);
  assert.equal(agentActivity(agentView({}), now), null);
});

test("the row renders title, label line, Whole task scope, and a live activity line", () => {
  const agent = agentView({ provider: "generic", cli: "claude", model: "claude-opus-5-5", effort: "xhigh", activity: "redesigning the agent row…", activity_at: new Date().toISOString() });
  const html = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent, selected: false, onOpen() {}, task: lone }));
  assert.match(html, /<span class="agent-title"[^>]*>Label agents in task cards<\/span>/);
  assert.match(html, /<span class="fq-agent-label" title="Claude · Opus 5.5 · xhigh"><span class="fq-agent-cli">Claude<\/span> · Opus 5.5 · xhigh<\/span>/);
  assert.match(html, /<span class="fq-agent-scope-tag">Whole task: <\/span>Show each agent&#x27;s CLI, model, and scope./);
  assert.match(html, /class="fq-agent-activity live"/);
  assert.match(html, /<span class="fq-activity-text">redesigning the agent row…<\/span>/);
  assert.doesNotMatch(html, /fq-agent-provider/);
});

test("of several agents, one without a title or scope shows '<CLI> agent' and no scope or activity line", () => {
  const html = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent: agentView({ provider: "generic" }), selected: false, onOpen() {}, task: pair }));
  assert.match(html, /<span class="agent-title"[^>]*>Command agent<\/span>/);
  assert.doesNotMatch(html, /fq-agent-desc|fq-agent-activity/);
});

test("KAI-231: the status pill is the state and its age, below the title in every state, so neither is cut short", () => {
  const render = (status) => renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent: agentView({ cli: "codex", stage: "implementation", status }), selected: false, onOpen() {}, task: lone }));
  const titleLine = (html) => html.match(/<div class="fq-agent-line">[\s\S]*?<\/div>/)[0];
  const metaLine = (html) => html.match(/<div class="fq-agent-meta">[\s\S]*?<\/div>/)[0];
  for (const status of [statusView(), statusView({ provider_state: "pre_tool_use" })]) {
    const html = render(status);
    assert.match(titleLine(html), /<span class="fq-badge stage" title="Stage: implementation">implementation<\/span>/);
    assert.doesNotMatch(titleLine(html), /fq-status-pill/);
    assert.match(metaLine(html), /<span class="status fq-status-pill tone-working" title="running · hook[^"]+">running · \d+ [a-z]+<\/span>/, "the tooltip keeps the full status");
  }
});

test("the attention badge uses the status line's words and colors, so it never contradicts the pill", async () => {
  const { attentionSummary } = await import("../dist/renderer/queue/AgentRow.js");
  const record = (kind, reason = null, over = {}) => ({ kind, reason, resolved_at: null, ...over });
  const viewed = { acknowledged_at: "2026-12-03T00:00:01.000Z", updated_at: "2026-12-03T00:00:01.000Z" };
  assert.equal(attentionSummary(undefined), null);
  assert.equal(attentionSummary([]), null);
  // KAI-127: a finished turn is ready for review (green) until viewed; a viewed one needs nothing.
  assert.deepEqual(attentionSummary([record("waiting_input")]), { text: "1 · ready for review", tone: "review" });
  assert.equal(attentionSummary([record("waiting_input", null, viewed)]), null, "a viewed finished turn shows no badge");
  assert.deepEqual(attentionSummary([record("waiting_input", "question")]), { text: "1 · question", tone: "needs-you" });
  assert.deepEqual(attentionSummary([record("waiting_approval")]), { text: "1 · needs approval", tone: "needs-you" });
  assert.deepEqual(attentionSummary([record("waiting_input"), record("blocked")]), { text: "2 · blocked", tone: "needs-you" }, "count plus the most urgent record's word");
  assert.deepEqual(attentionSummary([record("waiting_input"), record("blocked", null, { channel: "claude:hook:StopFailure" })]), { text: "2 · error", tone: "error" }, "a provider's API error is red");
  assert.equal(attentionSummary([{ ...record("failed"), resolved_at: "2026-12-03T00:00:00.000Z" }]), null, "resolved records never count");
});

// KAI-127 (the maintainer, 2026-12-03): blue working, orange needs you, green ready for review, gray idle
// once viewed, red error. The row's pill carries the color class the stylesheet paints.
test("KAI-127: each status renders its color on the row's pill and badge", () => {
  const unread = { attention_id: "r1", kind: "waiting_input", reason: null, resolved_at: null, acknowledged_at: null, raised_at: "2026-12-03T00:00:00.000Z", updated_at: "2026-12-03T00:00:00.000Z" };
  const read = { ...unread, acknowledged_at: "2026-12-03T00:00:05.000Z", updated_at: "2026-12-03T00:00:05.000Z" };
  const render = (status, attention) => renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent: agentView({ cli: "claude", status, ...(attention === undefined ? {} : { attention }) }), selected: false, onOpen() {}, task: lone }));
  const pill = (html) => /class="status fq-status-pill (tone-[a-z-]+)/.exec(html)?.[1];
  assert.equal(pill(render(statusView())), "tone-working");
  assert.equal(pill(render(statusView({ state: "waiting_approval" }))), "tone-needs-you");
  assert.equal(pill(render(statusView({ state: "waiting_input", wait_reason: "question" }))), "tone-needs-you");
  const finished = render(statusView({ state: "waiting_input", wait_reason: "turn_end" }), [unread]);
  assert.equal(pill(finished), "tone-review");
  assert.match(finished, />ready for review · \d+ [a-z]+</);
  assert.doesNotMatch(finished, /fq-attention/, "KAI-231: no count beside the state");
  const viewed = render(statusView({ state: "waiting_input", wait_reason: "turn_end" }), [read]);
  assert.equal(pill(viewed), "tone-idle");
  assert.match(viewed, />idle · \d+ [a-z]+</);
  assert.doesNotMatch(viewed, /fq-attention/, "a viewed finished turn has no badge");
  assert.equal(pill(render(statusView({ state: "failed" }))), "tone-error");
  assert.equal(pill(render(statusView({ state: "blocked", channel: "claude:hook:StopFailure" }))), "tone-error");
  assert.equal(pill(render(statusView({ state: "sleeping", source: "process", ended: "exited", exit_code: 0 }))), "tone-idle");
});

test("the title keeps at least 60% of the title line; the pill and stage badge shrink first", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/renderer/queue/queue.css", import.meta.url), "utf8");
  assert.match(css, /\.fq-agent-line \.agent-title \{ flex: 1 1 auto; min-width: 60%; \}/);
  assert.match(css, /\.fq-agent-line \.fq-status-pill, \.queue-rail \.fq-agent-line \.fq-badge\.stage \{ flex: 0 1 auto; min-width: 0;[^}]*text-overflow: ellipsis; \}/);
});

// KAI-300: the computer each agent runs on. Minimal (the one-line row): the status pill's tooltip.
// Maximal (the full row): shown in the row's bottom right corner, beside the orchestrator's icon, not in the tooltip.
test("KAI-300: a full row shows the device in its bottom right corner; a one-line row puts it on the status tooltip", async (t) => {
  const { agentDevice, setThisDeviceLabel, thisDeviceLabel } = await import("../dist/renderer/device-origin.js");
  t.after(() => setThisDeviceLabel(null));
  const row = (agent, compact) => renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent, selected: false, onOpen() {}, task: lone, compact }));
  const pillTitle = (html) => /class="status fq-status-pill[^"]*" title="([^"]*)"/.exec(html)?.[1];

  assert.equal(thisDeviceLabel(), `This ${THIS_HOST}`, "before kairosd names this Mac");
  setThisDeviceLabel("  Mac Studio ");
  assert.equal(thisDeviceLabel(), "Mac Studio");
  setThisDeviceLabel("");
  assert.equal(thisDeviceLabel(), `This ${THIS_HOST}`, "a blank name keeps the fallback");
  setThisDeviceLabel("Mac Studio");
  const far = agentView({ cli: "claude", host: { host_id: "h2", label: "MacBook", online: true } });
  assert.deepEqual(agentDevice(agentView({}), "Mac Studio"), { label: "Mac Studio", host: null });
  assert.equal(agentDevice(far, "Mac Studio").label, "MacBook", "another Mac's agent runs on its owner");

  const full = row(agentView({ cli: "claude", role: "orchestrator", role_source: "appointed" }), false);
  assert.match(full, /<div class="fq-agent-tail">[\s\S]*<span class="fq-agent-corner"><span class="fq-device fq-device-self" title="Runs on Mac Studio.">Mac Studio<\/span><span class="role-badge"/,
    "the device, then the orchestrator's icon, in the corner");
  assert.doesNotMatch(pillTitle(full), /Runs on/, "Maximal: not on the status hover");
  const fullFar = row(far, false);
  assert.match(fullFar, /<span class="fq-agent-corner"><span class="fq-badge fq-host-badge fq-device"[^>]*>on MacBook<\/span>/, "another Mac's badge moves to the corner");
  assert.doesNotMatch(fullFar.match(/<div class="fq-agent-line">[\s\S]*?<\/div>/)[0], /fq-host-badge/, "and leaves the title line");

  const compact = row(agentView({ cli: "claude" }), true);
  assert.match(pillTitle(compact), /^Runs on Mac Studio\n/, "Minimal: the status hover names the device first");
  assert.doesNotMatch(compact, /fq-agent-corner|fq-device/);
  assert.match(pillTitle(row(far, true)), /^Runs on MacBook\n/);
});

test("KAI-331: minimalist agent row hides provider until clicked, then expands with full title, start time, model, and effort", () => {
  // UUIDv7 minted at 2026-12-21T19:00:25.931Z
  const agent = agentView({
    agent_id: "01a299f9-f0cb-767a-9a1e-1ca0f9e3e3b6",
    provider: "claude",
    cli: "claude",
    model: "claude-opus-5-5",
    effort: "xhigh",
    title: "Refactor minimalist task cards and expandable agent details",
  });
  assert.equal(uuidV7Time(agent.agent_id), 0x01a299f9f0cb);
  assert.equal(uuidV7Time("not-a-uuid"), null);
  assert.equal(agentStartedAt(agent), 0x01a299f9f0cb);
  assert.deepEqual(agentSpecParts(agent), { cli: "Claude", model: "Opus 5.5", effort: "xhigh" });
  assert.ok(formatShortTime(0x01a299f9f0cb, 0x01a299f9f0cb + 60_000).length > 0);

  const unclicked = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent, selected: false, onOpen() {}, task: lone, compact: true, expanded: false }));
  assert.match(unclicked, /class="agent-row fq-agent compact"/);
  assert.doesNotMatch(unclicked, /aria-label="Claude"|Opus 5\.5|xhigh|fq-agent-specs|fq-agent-glyph|fq-agent-run/, "unclicked compact row omits provider, model, and effort");
  assert.match(unclicked, /class="status fq-status-pill tone-working"[^>]*>running · \d+ [a-z]+<\/span>/);

  const clicked = renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent, selected: true, onOpen() {}, task: lone, compact: true, expanded: true }));
  assert.match(clicked, /class="agent-row fq-agent compact-expanded selected"/);
  assert.match(clicked, /aria-label="Claude"/, "expanded row restores provider glyph");
  assert.match(clicked, /<dl class="fq-agent-specs">/, "expanded row shows structured details");
  assert.match(clicked, /<dt>Started<\/dt><dd[^>]*>[^<]+<\/dd>/);
  assert.match(clicked, /<dt>Model<\/dt><dd[^>]*>Claude · Opus 5\.5<\/dd>/);
  assert.match(clicked, /<dt>Effort<\/dt><dd>xhigh<\/dd>/);
});
