// KAI-118, M20 native notifications on the desktop: the OS notifier claims before it shows, so a
// record shows at most once across duplicate events, an app restart, and a second app; the
// class toggles gate the claim; floods coalesce; a failed banner is a failed receipt; a click
// resolves to the agent's project. Also the Settings › Notifications section and the phone's
// matching section render.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NOTIFY_DEFAULTS, notifyKey } from "@kairos/domain/notifications";
import { OsNotifier, clickTarget } from "../dist/renderer/notifications/os-notifier.js";
import { NotificationSettings } from "../dist/renderer/queue/NotificationSettings.js";
import { NotificationsSection } from "../dist/renderer/mobile/SettingsScreen.js";
import { tauriNotifications } from "../dist/renderer/bridge/tauri.js";
import { THIS_HOST } from "@kairos/domain/host";

const TASK = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708193";
const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
const PROJECT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708190";
let n = 0;
const record = (kind, extra = {}) => ({
  attention_id: `0193a6f0-7c1e-7d2a-9b3c-${String(++n).padStart(12, "0")}`, scope: "agent", agent_id: AGENT, task_id: TASK,
  kind, reason: null, summary: "", source: "hook", raised_at: "2026-12-02T21:00:00.000Z", ...extra,
});
const raised = (r) => ({ kind: "event", load_id: "l1", event: { type: "event", body: { type: "attention.raised", aggregate_type: "attention", payload: r } } });

/** A daemon whose claims persist across notifier instances, like kairosd's receipts. */
function fakeDaemon(settings = {}) {
  const claims = new Set();
  const calls = [];
  const banners = [];
  const reports = [];
  const daemon = {
    claims, calls, banners, reports, failBanner: false,
    bridge() {
      return {
        ksp: {
          async call(type, body) {
            calls.push(type);
            if (type === "settings.get") return { settings: { ...NOTIFY_DEFAULTS, ...settings }, malformed: false };
            if (type === "notification.claim") {
              const key = `${body.attention_id}:${body.channel}`;
              const claimed = !claims.has(key);
              claims.add(key);
              return { attention_id: body.attention_id, channel: body.channel, claimed, dispatched_at: null };
            }
            if (type === "notification.report") { reports.push(body); return { recorded: true }; }
            if (type === "task.get") return { task: { task_id: TASK, project_id: PROJECT, title: "Fix login", agents: [{ agent_id: AGENT, title: null, provider: "claude", cli: "claude" }] } };
            if (type === "agent.get") return { agent: { agent_id: AGENT, task_id: TASK } };
            throw new Error(`unexpected ${type}`);
          },
        },
        notifications: {
          async show(banner) { if (daemon.failBanner) throw new Error("E_NOTIFY_FAILED: no"); banners.push(banner); },
          onClick() { return () => {}; },
        },
      };
    },
  };
  return daemon;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a raise claims, then shows one banner with the task and agent, then records the receipt", async () => {
  const daemon = fakeDaemon();
  const notifier = new OsNotifier({ bridge: daemon.bridge() });
  notifier.handle(raised(record("waiting_approval", { summary: "Waiting for approval" })));
  await settle();
  assert.deepEqual(daemon.banners.map((b) => [b.title, b.body]), [["Fix login · Claude", "needs approval · hook"]]);
  assert.equal(daemon.banners[0].agent_id, AGENT);
  assert.deepEqual(daemon.reports.map((r) => [r.channel, r.outcome]), [["os", "shown"]]);
});

test("one record, one banner: duplicate events, an app restart, and a second app", async () => {
  const daemon = fakeDaemon();
  const r = record("blocked");
  const first = new OsNotifier({ bridge: daemon.bridge() });
  for (let i = 0; i < 3; i += 1) first.handle(raised(r));
  await settle();
  const restarted = new OsNotifier({ bridge: daemon.bridge() });
  const second = new OsNotifier({ bridge: daemon.bridge() });
  restarted.handle(raised(r));
  second.handle(raised(r));
  await settle();
  assert.equal(daemon.banners.length, 1);
  assert.equal(daemon.calls.filter((c) => c === "notification.claim").length, 3, "one claim per notifier; duplicates inside one never reach the daemon");
});

test("the This Mac toggle gates the claim: off means no claim and no banner", async () => {
  const daemon = fakeDaemon({ [notifyKey("idle", "os")]: false });
  const notifier = new OsNotifier({ bridge: daemon.bridge() });
  notifier.handle(raised(record("waiting_input", { summary: "Idle, ready for the next prompt" })));
  notifier.handle(raised(record("requested", { reason: "other", summary: "look" }))); // requested is off by default
  await settle();
  assert.equal(daemon.calls.includes("notification.claim"), false);
  assert.equal(daemon.banners.length, 0);
  const off = fakeDaemon({ "notify.enabled": false });
  new OsNotifier({ bridge: off.bridge() }).handle(raised(record("completed", { summary: "done" })));
  await settle();
  assert.equal(off.banners.length, 0);
});

test("other events and hosts without notifications do nothing", async () => {
  const daemon = fakeDaemon();
  const notifier = new OsNotifier({ bridge: daemon.bridge() });
  notifier.handle({ kind: "event", load_id: "l1", event: { type: "event", body: { type: "attention.resolved", payload: { attention_id: "x" } } } });
  const bare = daemon.bridge();
  delete bare.notifications;
  new OsNotifier({ bridge: bare }).handle(raised(record("blocked")));
  await settle();
  assert.deepEqual(daemon.calls, []);
});

test("a flood of 6 raises shows 3 banners at once and folds the other 3 into one", async () => {
  const daemon = fakeDaemon();
  const timers = [];
  const notifier = new OsNotifier({ bridge: daemon.bridge(), schedule: (run) => { timers.push(run); return () => {}; } });
  for (let i = 0; i < 6; i += 1) notifier.handle(raised(record("blocked")));
  await settle();
  assert.equal(daemon.banners.length, 3);
  for (const run of timers.splice(0)) run();
  await settle();
  assert.equal(daemon.banners.length, 4);
  assert.equal(daemon.banners[3].title, "Kairos · 3 agents need you");
  assert.equal(daemon.reports.length, 6, "every record in the fold gets its receipt");
});

test("a banner the OS refused is a failed receipt, and nothing retries it", async () => {
  const daemon = fakeDaemon();
  daemon.failBanner = true;
  const notifier = new OsNotifier({ bridge: daemon.bridge() });
  const r = record("completed", { summary: "all tests pass" });
  notifier.handle(raised(r));
  await settle();
  notifier.handle(raised(r));
  await settle();
  assert.deepEqual(daemon.reports.map((x) => x.outcome), ["failed"]);
  assert.match(daemon.reports[0].detail, /E_NOTIFY_FAILED/);
});

test("a clicked banner resolves to its project and agent; a host record opens nothing", async () => {
  const bridge = fakeDaemon().bridge();
  assert.deepEqual(await clickTarget(bridge, AGENT, TASK), { projectId: PROJECT, agentId: AGENT });
  assert.deepEqual(await clickTarget(bridge, AGENT, null), { projectId: PROJECT, agentId: AGENT });
  assert.equal(await clickTarget(bridge, null, null), null);
});

test("the Tauri notifications host sends banners to notification_show and binds clicks once", async () => {
  const invoked = [];
  let channel = null;
  const core = {
    channel: () => (channel = { onmessage: () => {} }),
    invoke: async (cmd, args) => { invoked.push({ cmd, args }); },
  };
  const host = tauriNotifications(core);
  const banner = { title: "T", body: "B", attention_id: "a", agent_id: null, task_id: null };
  await host.show(banner);
  const seen = [];
  host.onClick((c) => seen.push(c));
  host.onClick((c) => seen.push(c));
  channel.onmessage({ attention_id: "a", agent_id: AGENT, task_id: TASK });
  assert.deepEqual(invoked.map((i) => i.cmd), ["notification_show", "notification_clicks"]);
  assert.deepEqual(invoked[0].args, { args: banner });
  assert.equal(seen.length, 2);
});

test("Settings › Notifications: a row per class, a column per channel, email and iMessage off until configured", () => {
  const html = renderToStaticMarkup(createElement(NotificationSettings, { settings: { ...NOTIFY_DEFAULTS }, disabled: false, change() {} }));
  // KAI-127: the turn-end class reads as what it now means, ready for review.
  for (const label of ["Completed with evidence", "Blocked or waiting on you", "Ready for review: a turn ended", "Attention requested and Kairos faults", `This ${THIS_HOST}`, "Email", "iMessage", "Kairos SMTP"]) {
    assert.ok(html.includes(label), label);
  }
  const box = (label) => new RegExp(`<input type="checkbox" aria-label="${label}"[^>]*>`).exec(html)?.[0] ?? "";
  assert.match(box(`Completed with evidence: This ${THIS_HOST}`), /checked/);
  assert.doesNotMatch(box(`Attention requested and Kairos faults: This ${THIS_HOST}`), /checked/);
  assert.match(box("Completed with evidence: Email"), /disabled/);
  assert.match(box("Completed with evidence: iMessage"), /disabled/);
  const configured = renderToStaticMarkup(createElement(NotificationSettings, { settings: { ...NOTIFY_DEFAULTS, "notify.imessage.to": "+15555550123", [notifyKey("completed", "imessage")]: true }, disabled: false, change() {} }));
  const imessage = /<input type="checkbox" aria-label="Completed with evidence: iMessage"[^>]*>/.exec(configured)[0];
  assert.match(imessage, /checked/);
  assert.doesNotMatch(imessage, /disabled/);
});

test("the phone's Settings shows the matching Notifications section", () => {
  const html = renderToStaticMarkup(createElement(NotificationsSection));
  assert.ok(html.includes("Notifications"));
  assert.ok(html.includes("Settings › Notifications"));
  assert.ok(html.includes("Completed with evidence"));
});
