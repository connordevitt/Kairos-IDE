// Screen rendering checks (strategy 4.3) with renderToStaticMarkup, so no
// effects run: controls follow the access level, statuses show marker,
// source, and age, and the banner, revoked, and install-hint copy match the
// strategy text.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { abilities, callableTypes } from "../dist-node/access.js";
import { latestSummary, AgentScreen, KEYS } from "../dist-node/ui/AgentView.js";
import { bannerText } from "../dist-node/ui/Banner.js";
import { HomeView } from "../dist-node/ui/Home.js";
import { PairScreen } from "../dist-node/ui/PairScreen.js";
import { RevokedScreen, shouldShowInstallHint } from "../dist-node/ui/Screens.js";
import { fitFontSize } from "../dist-node/ui/TerminalPane.js";
import { THIS_HOST } from "@kairos/domain/host";

const NOW = Date.parse("2026-11-27T20:00:00.000Z");
const at = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const status = (state, minutes, extra = {}) => ({ state, activity: "known", source: "hook", channel: "c", since: at(minutes), confirmed_at: at(minutes), stale: false, provider_state: null, corroboration: "not_required", ended: null, exit_code: null, completion: null, wait_reason: state === "waiting_input" ? "turn_end" : null, ...extra });
const record = (id, kind, minutes) => ({ attention_id: id, kind, summary: `summary ${kind}`, raised_at: at(minutes), resolved_at: null, agent_id: "a1", task_id: "t1", scope: "agent" });
const agent = { agent_id: "a1", task_id: "t1", provider: "claude", provider_session_id: null, runtime: { session_id: "s1", runtime_epoch: 1 }, status: status("waiting_approval", 3), attention: [record("r1", "waiting_approval", 3)] };
const stale = { agent_id: "a2", task_id: "t2", provider: "codex", provider_session_id: null, runtime: null, status: status("running", 70, { stale: true }), attention: [] };
const task = { task_id: "t1", project_id: "p1", title: "Remote access", status: "in-progress", order_key: "a", revision: 1, agents: [agent] };
const task2 = { task_id: "t2", project_id: "p1", title: "Docs", status: "qa", order_key: "b", revision: 1, agents: [stale, { ...stale, agent_id: "a3", status: null }] };
const state = { phase: "ready", projects: [{ project_id: "p1", name: "Kairos" }], tasks: new Map([["p1", [task, task2]]]), hostRecords: [], error: null };
const home = (access) => renderToStaticMarkup(createElement(HomeView, { state, access, now: NOW, onOpenAgent() {}, onDismiss: async () => {}, onRetry() {} }));

test("access levels map to the 6.3 rows and the controls the screens offer", () => {
  assert.deepEqual(abilities("observe"), { dismiss: false, feedback: false, createTask: false, takeControl: false });
  assert.deepEqual(abilities("respond"), { dismiss: true, feedback: true, createTask: true, takeControl: false });
  assert.deepEqual(abilities("operate"), { dismiss: true, feedback: true, createTask: true, takeControl: true });
  for (const never of ["remote.configure", "device.revoke", "cleanup.run", "workspace.inspect", "agent.report", "context.read"]) {
    assert.equal(callableTypes("operate").has(never), false, never);
  }
  assert.equal(callableTypes("observe").has("attention.set"), false);
  assert.equal(callableTypes("respond").has("attention.set"), true);
  // KAI-094 round 2: respond creates tasks; starting an agent (session.create) stays operate.
  assert.equal(callableTypes("observe").has("task.create"), false);
  assert.equal(callableTypes("respond").has("task.create"), true);
  assert.equal(callableTypes("respond").has("session.create"), false);
  assert.equal(callableTypes("operate").has("session.create"), true);
  // KAI-156 lane D: every device lists and reads task outputs; revealing or opening on the Mac, and the general file rows, never.
  for (const access of ["observe", "respond", "operate"]) {
    assert.equal(callableTypes(access).has("file.outputs.list"), true, access);
    assert.equal(callableTypes(access).has("file.outputs.read"), true, access);
    for (const never of ["file.outputs.open", "file.list", "file.read"]) assert.equal(callableTypes(access).has(never), false, `${access} ${never}`);
  }
});

// Rows a device reaches through the gateway connection and terminal channel themselves, never through ksp.call.
const TRANSPORT = new Set(["hello", "connection.error", "daemon.state", "session.attach", "session.state", "settings.changed", "settings.device.changed", "event.subscribe", "event", "event.overrun",
  "terminal.snapshot", "terminal.ack", "terminal.input", "terminal.resize", "terminal.input_ack", "terminal.resized", "terminal.exit", "terminal.resync", "lease.acquire"]);

test("each access level's ksp.call allowlist is exactly the registry's remote rows at that level (no gaps, no widening)", () => {
  // KAI-156: library.list (observe since KAI-115) was missing here, so the phone's Plans > Library failed with E_ACCESS_LEVEL.
  const registry = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/messages.json", import.meta.url), "utf8")).messages;
  const rank = { observe: 0, respond: 1, operate: 2 };
  for (const access of ["observe", "respond", "operate"]) {
    const expected = registry.filter((r) => r.remote_access !== null && rank[r.remote_access] <= rank[access] && !TRANSPORT.has(r.type)).map((r) => r.type).sort();
    assert.deepEqual([...callableTypes(access)].sort(), expected, access);
  }
  assert.equal(callableTypes("observe").has("library.list"), true);
});

test("Home puts Needs you first and shows marker, source, and age; stale renders stale; no status renders unknown", () => {
  const html = home("respond");
  assert.ok(html.indexOf("Needs you") < html.indexOf("Kairos"), "Needs you before the project");
  assert.match(html, /Needs approval/);
  assert.match(html, /needs approval<\/span><span class="sep"> · <\/span><span class="source">hook<\/span><span class="sep"> · <\/span><span class="age">3 min/);
  assert.match(html, /status-line stale/);
  assert.match(html, /marker"> · stale/);
  assert.match(html, /status unknown/);
});

test("observe sees Open agent only; respond adds Dismiss; operate gets Open and reply", () => {
  const observe = home("observe");
  assert.doesNotMatch(observe, />Dismiss</);
  assert.match(observe, />Open agent</);
  assert.match(observe, new RegExp(String.raw`Reply on your ${THIS_HOST}, or from a device with Operate access`));
  assert.match(home("respond"), />Dismiss</);
  assert.match(home("operate"), />Open and reply</);
});

test("the agent view is read-only without operate and offers Take control with it", () => {
  const props = { bridge: {}, agent, task, linkGeneration: 1, onBack() {}, now: NOW };
  const observe = renderToStaticMarkup(createElement(AgentScreen, { ...props, access: "respond" }));
  assert.match(observe, /Read-only. Typing needs Operate access./);
  assert.doesNotMatch(observe, /Take control/);
  const operate = renderToStaticMarkup(createElement(AgentScreen, { ...props, access: "operate" }));
  assert.match(operate, />Take control</);
  assert.doesNotMatch(operate, /keybar/, "the key bar appears only while holding the lease");
  assert.deepEqual(KEYS.map((k) => k.bytes), ["\x1b", "\t", "\x03", "\x1b[D", "\x1b[A", "\x1b[B", "\x1b[C", "\r"]);
  assert.deepEqual(latestSummary(agent), { label: "Needs approval", text: "summary waiting_approval", at: at(3), tone: "needs-you" });
});

test("the banner says Reconnecting, then unreachable at the 30 s step, and nothing when online", () => {
  assert.equal(bannerText({ state: "online", whoami: {}, daemon_epoch: 1, generation: 1 }, 0), null);
  assert.deepEqual(bannerText({ state: "reconnecting", attempt: 2, retry_at: 5_000, unreachable: false, error: "" }, 1_000), { tone: "warn", text: "Reconnecting…", retryIn: 4 });
  assert.equal(bannerText({ state: "reconnecting", attempt: 5, retry_at: 30_000, unreachable: true, error: "" }, 0).text, `Your ${THIS_HOST} is unreachable. It may be asleep or off Tailscale.`);
});

test("pair, revoked, and install-hint copy match strategy 4.3", () => {
  const pair = renderToStaticMarkup(createElement(PairScreen, { initialCode: "ABCD-EFGH", defaultLabel: "iPhone", alreadyPaired: false, pair: async () => ({}), onPaired() {} }));
  assert.match(pair, /value="ABCD-EFGH"/);
  assert.match(pair, /value="iPhone"/);
  assert.match(pair, />Pair this device</);
  assert.match(renderToStaticMarkup(createElement(RevokedScreen, { onPairAgain() {} })), new RegExp(String.raw`This device&#x27;s access was removed. Pair again from your ${THIS_HOST}.`));
  const safari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
  assert.equal(shouldShowInstallHint(safari, false, false), true);
  assert.equal(shouldShowInstallHint(safari, true, false), false, "already installed");
  assert.equal(shouldShowInstallHint(safari.replace("Version/18.1", "CriOS/130"), false, false), false, "Chrome on iOS cannot add to Home Screen");
  assert.equal(shouldShowInstallHint("Mozilla/5.0 (Linux; Android 15) Chrome/130 Mobile Safari/537.36", false, false), false);
});

test("the terminal font fits the Mac's columns to the phone's width, within 5 to 13 px", () => {
  assert.equal(fitFontSize(380, 80), 7.9);
  assert.equal(fitFontSize(1200, 80), 13);
  assert.equal(fitFontSize(200, 200), 5);
  assert.equal(fitFontSize(0, 80), 13);
});


test("Copilot uses the generic remote task and attention rendering without widening access", () => {
  const copilot = { ...agent, provider: "copilot" };
  const copied = { ...state, tasks: new Map([["p1", [{ ...task, agents: [copilot] }]]]) };
  for (const access of ["observe", "respond", "operate"]) {
    const html = renderToStaticMarkup(createElement(HomeView, { state: copied, access, now: NOW, onOpenAgent() {}, onDismiss: async () => {}, onRetry() {} }));
    assert.match(html, /class="provider">copilot<\/span>/);
    assert.match(html, /copilot/);
    assert.equal(callableTypes(access).has("session.create"), access === "operate");
  }
});

test("Gemini uses the generic remote task and attention rendering without widening access (KAI-218)", () => {
  const gemini = { ...agent, provider: "gemini" };
  const shown = { ...state, tasks: new Map([["p1", [{ ...task, agents: [gemini] }]]]) };
  for (const access of ["observe", "respond", "operate"]) {
    const html = renderToStaticMarkup(createElement(HomeView, { state: shown, access, now: NOW, onOpenAgent() {}, onDismiss: async () => {}, onRetry() {} }));
    assert.match(html, /class="provider">gemini<\/span>/);
    assert.equal(callableTypes(access).has("session.create"), access === "operate");
  }
});
