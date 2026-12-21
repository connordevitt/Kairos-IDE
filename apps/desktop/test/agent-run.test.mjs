// KAI-220: an agent's Pause and Play on its row, in its menus, and in the agent pane. Pause is
// session.pause (local clients only), Play is session.resume on the session the agent's status names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mayRun, runAction, runAgent, runControl, runFailure, runStateOf } from "../dist/renderer/agent-run.js";
import { endCauseText, pausedCause, pausedText } from "../dist/renderer/session-end-cause.js";
import { AgentRow } from "../dist/renderer/queue/AgentRow.js";
import { AUTO_ARCHIVE_AFTER_MS, isAutoArchived, leadAgent, shownInSupervise } from "../dist/renderer/supervise/model.js";
import { ResolveButton } from "../dist/renderer/supervise/SupervisePanel.js";
import { FakeBridge, agentView, statusView } from "./fake-bridge.mjs";

const SESSION = { session_id: "s1", runtime_epoch: 1 };
const PAUSED_AT = "2026-12-14T12:00:00.000Z";
const cause = (by) => ({ reason: "paused", by, paused_at: PAUSED_AT });
const live = (extra = {}) => agentView({ provider: "claude", cli: "claude", title: "Pipeline filter", provider_session_id: "c1", status_runtime: { ...SESSION, runtime_id: "r1" }, ...extra });
/** As kairosd sends an ended agent: no runtime; its status names the session. */
const asleep = (extra = {}) => live({ runtime: null, status: statusView({ state: "sleeping", source: "process", ended: "exited", since: PAUSED_AT, confirmed_at: PAUSED_AT }), ...extra });
const remote = (access) => Object.assign(new FakeBridge(), { control: { onState: () => () => {}, state: { state: "online", whoami: { access, project_scope: "all" } }, lastWhoami: null } });
const row = (bridge, agent, extra = {}) => renderToStaticMarkup(createElement(AgentRow, { bridge, agent, selected: false, onOpen() {}, ...extra }));
const button = (html) => /<button type="button" class="fq-agent-run[^"]*"[^>]*>/.exec(html)?.[0] ?? null;
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test("Pause for a live agent, Play for one that ended, however it ended", () => {
  const bridge = new FakeBridge();
  assert.equal(runAction(live(), bridge), "pause");
  assert.equal(runAction(live({ status: statusView({ state: "waiting_approval" }) }), bridge), "pause");
  assert.equal(runAction(live({ status: null }), bridge), "pause", "a session without a status yet is live");
  assert.equal(runAction(asleep(), bridge), "play");
  assert.equal(runAction(asleep({ end_cause: cause("user") }), bridge), "play");
  // the maintainer, 2026-12-15: a terminated or failed agent plays too; kairosd resumes all of these.
  for (const state of ["failed", "cancelled", "completed"]) assert.equal(runAction(asleep({ status: statusView({ state, ended: "exited" }) }), bridge), "play", state);
  // Just after Play the status still describes the generation that ended.
  assert.equal(runAction(asleep({ runtime: { session_id: "s1", runtime_epoch: 2 } }), bridge), "pause");
});

test("neither shows for a command, a resolved agent, another Mac's agent, or one that cannot resume", () => {
  const bridge = new FakeBridge();
  const host = { host_id: "h2", label: "MacBook", online: true, last_seen: null, state: "running", state_at: null, disabled_reason: null };
  for (const extra of [{ provider: "generic" }, { resolution: "completed" }, { host }]) {
    assert.equal(runAction(live(extra), bridge), null, JSON.stringify(extra));
    assert.equal(runAction(asleep(extra), bridge), null, JSON.stringify(extra));
    assert.equal(button(row(bridge, live(extra))), null);
  }
  assert.equal(runAction(asleep({ provider_session_id: null }), bridge), null, "no recorded conversation");
  assert.equal(runAction(asleep({ status_runtime: null }), bridge), null, "no recorded session");
});

test("a remote client never offers Pause, and offers Play only with Operate; the demo offers neither", () => {
  for (const [bridge, play] of [[remote("operate"), true], [remote("respond"), false], [remote("observe"), false], [Object.assign(new FakeBridge(), { demo: true }), false]]) {
    assert.equal(mayRun(bridge, "pause"), false);
    assert.equal(runAction(live(), bridge), null);
    assert.equal(runAction(asleep(), bridge), play ? "play" : null);
  }
});

test("the full and expanded compact rows carry a named button, while unclicked compact rows omit the provider icon (KAI-331)", () => {
  const bridge = new FakeBridge();
  for (const extra of [{ compact: false }, { compact: true, expanded: true }]) {
    assert.match(button(row(bridge, live(), extra)), /aria-label="Pause agent Pipeline filter"/);
    assert.match(button(row(bridge, asleep(), extra)), /aria-label="Play agent Pipeline filter"/);
  }
  assert.equal(button(row(bridge, live(), { compact: true })), null, "unclicked minimalist row hides the provider/run icon");
  assert.equal(button(row(bridge, asleep(), { compact: true })), null);
});

test("KAI-231/KAI-331: the provider glyph is the Pause or Play button on full and expanded compact rows, and hidden on unclicked compact rows", () => {
  const bridge = new FakeBridge();
  for (const extra of [{ compact: false }, { compact: true, expanded: true }]) {
    for (const [agent, action] of [[live(), "Pause"], [asleep(), "Play"]]) {
      const html = row(bridge, agent, extra);
      assert.match(html, new RegExp(`^<div data-agent-id="a1"[^>]*><span class="fq-agent-run-slot"><button type="button" class="fq-agent-run"[^>]*aria-label="${action} agent Pipeline filter"[^>]*><span class="fq-run-glyph"><svg[^>]*aria-label="Claude".*?</svg></span><span class="fq-run-action"><svg.*?</svg></span></button></span><div class="fq-agent-body">`));
      assert.equal(html.match(/class="fq-agent-run[ "]/g).length, 1, "one button, none at the end of the row");
      assert.equal(html.match(/aria-label="Claude"/g).length, 1, "one provider glyph");
      assert.doesNotMatch(html, /fq-agent-glyph|fq-agent-side/);
    }
    const plain = row(bridge, live({ resolution: "completed" }), extra);
    assert.match(plain, /^<div data-agent-id="a1"[^>]*><span class="fq-agent-glyph"><svg[^>]*aria-label="Claude"/, "no control: the plain glyph");
    assert.doesNotMatch(plain, /fq-run-/);
  }
  const minimal = row(bridge, live(), { compact: true });
  assert.doesNotMatch(minimal, /aria-label="Claude"|fq-agent-run|fq-agent-glyph/, "unclicked compact row omits provider");
});

test("Pause sends one session.pause, stays busy while the status changes under it, then clears", async () => {
  const bridge = new FakeBridge();
  const gate = deferred();
  bridge.on("session.pause", () => gate.promise);
  let done = 0;
  const first = runAgent(bridge, live(), "pause", () => { done += 1; });
  await runAgent(bridge, live(), "pause"); // a second click, or the menu, while it runs
  assert.equal(bridge.callsOf("session.pause").length, 1);
  const { body } = bridge.callsOf("session.pause")[0];
  assert.deepEqual(Object.keys(body).sort(), ["command_id", "session_id"]);
  assert.equal(body.session_id, "s1");
  // The agent already reads as sleeping before session.pause answers.
  for (const agent of [live(), asleep()]) {
    for (const extra of [{ compact: false }, { compact: true, expanded: true }]) {
      const html = row(bridge, agent, extra);
      assert.match(button(html), /disabled=""[^>]*aria-busy="true"[^>]*aria-label="Pausing… Pipeline filter"/);
      assert.match(html, /class="status fq-status-pill tone-idle"[^>]*>pausing…<\/span>/);
    }
    assert.match(row(bridge, agent, { compact: true }), /class="status fq-status-pill tone-idle"[^>]*>pausing…<\/span>/);
  }
  gate.resolve({ outcome: "suspended", runtime_epoch: 1 });
  await first;
  assert.equal(done, 1);
  // The button switches at once, also while the agent's own view still reads as live.
  for (const agent of [live(), asleep()]) {
    assert.match(button(row(bridge, agent)), /aria-label="Play agent Pipeline filter"/);
    assert.doesNotMatch(button(row(bridge, agent)), /disabled/);
  }
  assert.match(row(bridge, live()), />paused<\/span>/);
  // A newer generation is past that pause.
  assert.equal(runControl(live({ runtime: { session_id: "s1", runtime_epoch: 2 }, status_runtime: null }), bridge, runStateOf(bridge, "a1")).action, "pause");
});

test("Play resumes the session the status names", async () => {
  const bridge = new FakeBridge();
  bridge.on("session.resume", () => ({ ...SESSION, runtime_epoch: 2 }));
  await runAgent(bridge, asleep(), "play");
  assert.equal(bridge.callsOf("session.resume")[0].body.session_id, "s1");
  const after = () => runStateOf(bridge, "a1");
  assert.equal(runControl(asleep(), bridge, after()).action, "pause", "switched before the list re-read");
  assert.equal(runControl(live({ runtime: { session_id: "s1", runtime_epoch: 2 } }), bridge, after()).action, "pause");
  const later = { session_id: "s1", runtime_epoch: 2, runtime_id: "r2" };
  assert.equal(runControl(asleep({ status_runtime: later }), bridge, after()).action, "play", "the resumed generation ended in turn");
  // On a phone a played agent offers nothing, not a Pause it may not send.
  const phone = remote("operate");
  phone.on("session.resume", () => ({ ...SESSION, runtime_epoch: 2 }));
  await runAgent(phone, asleep(), "play");
  assert.equal(runControl(asleep(), phone, runStateOf(phone, "a1")), null);
});

test("without a recorded conversation the control stays, disabled, and says why", () => {
  const bridge = new FakeBridge();
  const bare = { provider_session_id: null };
  for (const [agent, why] of [[live(bare), /has not recorded this agent&#x27;s conversation yet/], [asleep({ ...bare, end_cause: cause("user") }), /no recorded conversation/]]) {
    for (const extra of [{ compact: false }, { compact: true, expanded: true }]) {
      const html = button(row(bridge, agent, extra));
      assert.match(html, /disabled=""/);
      assert.match(html, why);
    }
  }
});

test("a Supervise pane's menu opens with Pause or Play and follows the agent", () => {
  const bridge = new FakeBridge();
  const pane = (agent) => ResolveButton({ plans: [{ action: "done", scope: "agent", label: "Agent done", detail: "" }], roleItems: [{ label: "Make orchestrator", onSelect() {} }], name: "Pipeline filter", othersLive: 0, busy: null, control: runControl(agent, bridge, null), onRun() { ran += 1; }, onRequest() {} });
  let ran = 0;
  const items = (agent) => pane(agent).props.children[1].props.items();
  assert.equal(items(live())[0].label, "Pause agent");
  assert.equal(items(asleep({ end_cause: cause("user") }))[0].label, "Play agent");
  items(asleep())[0].onSelect();
  assert.equal(ran, 1);
  const labels = items(live()).map((item) => item.label);
  assert.ok(labels.indexOf("Make orchestrator") > labels.indexOf("Agent done") && labels.indexOf("Make orchestrator") < labels.indexOf("Whole task"), "KAI-236: the role is an action on this agent");
  assert.equal(items(live({ provider: "generic" }))[0].kind, "section", "no control for a command");
  const blocked = items(asleep({ provider_session_id: null, end_cause: cause("user") }));
  assert.equal(blocked[0].disabled, true);
  assert.equal(blocked[1].kind, "note");
});

test("a failure shows on the row, also a compact one, and goes once the agent moves on", async () => {
  const bridge = new FakeBridge();
  bridge.on("session.pause", () => Object.assign(new Error("the agent did not quit"), { code: "E_INTERNAL" }));
  await runAgent(bridge, live(), "pause");
  for (const compact of [false, true]) {
    const html = row(bridge, live(), { compact });
    assert.match(html, /class="fq-agent-run-error" role="alert">Not paused\. E_INTERNAL: the agent did not quit</);
    assert.doesNotMatch(button(html), /disabled/, "it can be tried again");
  }
  assert.equal(runFailure(asleep(), bridge, runStateOf(bridge, "a1")), null, "it slept after all");
  assert.equal(runFailure(live({ runtime: { session_id: "s1", runtime_epoch: 2 }, status_runtime: null }), bridge, runStateOf(bridge, "a1")), null);
  bridge.on("session.pause", () => Object.assign(new Error("unknown"), { code: "E_UNKNOWN_TYPE" }));
  await runAgent(bridge, live(), "pause");
  assert.match(row(bridge, live()), /older than this app and cannot pause agents yet/);
});

test("a paused agent says so, by the user or by Kairos", () => {
  const now = Date.parse(PAUSED_AT) + 5 * 60_000;
  assert.equal(pausedText(cause("user"), now), "paused · 5 min");
  assert.equal(pausedText(cause("kairos"), now), "paused by Kairos · 5 min");
  assert.equal(endCauseText(cause("user")), "Paused; press Play to continue");
  assert.equal(endCauseText(cause("kairos")), "Paused by Kairos; it resumes when Kairos restarts");
  assert.equal(pausedCause(live({ end_cause: cause("user") })), null, "a live session is not paused");
  assert.equal(pausedCause(asleep({ end_cause: { reason: "idle_exit", idle_minutes: 5, idle_since: PAUSED_AT } })), null);
  const html = row(new FakeBridge(), asleep({ end_cause: cause("user") }));
  assert.match(html, /tone-idle"[^>]*>paused · [^<]+<\/span>/);
  assert.doesNotMatch(html, />sleeping/);
});

test("KAI-172: a user-paused agent is never auto-archived; a drain's pause and a plain sleep are", () => {
  const old = Date.parse(PAUSED_AT) + AUTO_ARCHIVE_AFTER_MS * 100;
  assert.equal(isAutoArchived(asleep({ end_cause: cause("user") }), old), false);
  assert.equal(shownInSupervise(asleep({ end_cause: cause("user") }), old), true);
  assert.equal(isAutoArchived(asleep({ end_cause: cause("kairos") }), old), true);
  assert.equal(isAutoArchived(asleep(), old), true);
  const idle = asleep({ end_cause: { reason: "idle_exit", idle_minutes: 15, idle_since: PAUSED_AT } });
  assert.equal(isAutoArchived(idle, old), true, "an idle suspend is not a pause");
  assert.doesNotMatch(row(new FakeBridge(), idle), />paused/);
  assert.equal(shownInSupervise(asleep({ end_cause: cause("user"), resolution: "archived" }), old), false, "the user archived it");
});

test("a task's Supervise pane stays on the agent the user paused, so its Play stays in reach", () => {
  const other = live({ agent_id: "a2", runtime: { session_id: "s2", runtime_epoch: 1 }, status_runtime: null });
  const lead = (first) => leadAgent([first, other]).agent_id;
  assert.equal(lead(live()), "a1");
  assert.equal(lead(asleep({ end_cause: cause("user") })), "a1");
  assert.equal(lead(asleep()), "a2", "an agent that merely slept gives way to a live one");
  assert.equal(lead(asleep({ end_cause: cause("kairos") })), "a2");
});

test("KAI-233: Restart for an agent whose launch never ran, whatever its provider, and for nothing else", () => {
  const bridge = new FakeBridge();
  const failed = statusView({ state: "failed", source: "process", ended: null, since: PAUSED_AT, confirmed_at: PAUSED_AT });
  const unstarted = (extra = {}) => asleep({ provider_session_id: null, status: failed, ...extra });
  assert.equal(runAction(unstarted(), bridge), "restart");
  assert.equal(runAction(unstarted({ provider: "generic" }), bridge), "restart");
  assert.equal(runAction(unstarted({ provider_session_id: "minted-at-launch" }), bridge), "restart", "a conversation ID minted for a launch that never ran holds no conversation");
  assert.equal(runAction(asleep({ status: failed, status_runtime: { session_id: "s1", runtime_epoch: 6, runtime_id: "r6" } }), bridge), "play", "a later generation had started before");
  assert.equal(runAction(unstarted({ status: statusView({ state: "failed", source: "process", ended: "killed" }) }), bridge), null, "a process that died did start");
  assert.equal(runAction(unstarted({ resolution: "closed" }), bridge), null);
  assert.equal(runAction(unstarted({ status_runtime: null }), bridge), null, "no recorded launch to start again");
  assert.equal(runAction(unstarted(), remote("operate")), "restart");
  assert.equal(runAction(unstarted(), remote("respond")), null);
  for (const extra of [{ compact: false }, { compact: true, expanded: true }]) {
    const html = button(row(bridge, unstarted(), extra));
    assert.match(html, /aria-label="Restart agent Pipeline filter"/);
    assert.doesNotMatch(html, /disabled/);
  }
});

test("KAI-233: Restart launches the same agent and leaves its options and prompt to kairosd", async () => {
  const bridge = new FakeBridge();
  const agent = asleep({ provider_session_id: null, status: statusView({ state: "failed", source: "process", ended: null }) });
  let done = 0;
  bridge.on("session.create", () => ({ session_id: "s2", runtime_epoch: 1, agent_id: "a1", created: false }));
  await runAgent(bridge, agent, "restart", () => { done += 1; });
  const { command_id, ...body } = bridge.callsOf("session.create")[0].body;
  assert.equal(typeof command_id, "string");
  assert.deepEqual(body, { task_id: "t1", agent_id: "a1", provider: "claude", provider_options: {}, cols: 80, rows: 24 });
  assert.equal(done, 1);
  assert.equal(runControl(agent, bridge, runStateOf(bridge, "a1")).note, "starting");
  bridge.on("session.create", () => new Error("E_WORKSPACE_UNAVAILABLE: the workspace is purged"));
  await runAgent(bridge, agent, "restart");
  assert.match(runFailure(agent, bridge, runStateOf(bridge, "a1")), /^Not restarted\. .*purged/);
});
