// KAI-111: the phone build's styling, Markdown, and Settings.
// - Both entries load the one stylesheet module, so the phone gets the theme
//   tokens; the phone page carries no CSP meta that would stack on the native
//   app's policy and block the tailnet gateway.
// - Files renders Markdown through the desktop viewer, with a Source toggle.
// - Settings (gear, top right of every screen) runs a step-by-step
//   connection check that names the hop that fails.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryDeviceStore, GatewayClient, pairDevice, RemoteControl, remoteOpener } from "@kairos/remote-web/client";
import { startMockGateway } from "../../remote-web/dev/mock-gateway.mjs";
import { checkClient, checkSummary, median, runConnectionCheck, unreachableDetail } from "../dist/renderer/mobile/connection-check.js";
import { FileBrowser, FileViewer, isMarkdownFile } from "../dist/renderer/mobile/FilesScreen.js";
import { MobileShell } from "../dist/renderer/mobile/MobileShell.js";
import { demoBridge } from "../dist/renderer/mobile/demo-bridge.js";
import { demoDrafts } from "../dist/renderer/mobile/demo-data.js";
import { ListModel } from "../dist/renderer/load.js";
import { applyTheme, readTheme, saveCheckGateway, readCheckGateway } from "../dist/renderer/mobile/preferences.js";
import { CheckSteps, ConnectionSection, linkLabel, SettingsScreen } from "../dist/renderer/mobile/SettingsScreen.js";
import { NativeSession } from "../dist/renderer/mobile/native-session.js";
import { PROTOTYPE_CSP } from "../scripts/serve-mobile.mjs";
import { capital, LOCAL_HOST, setRemoteHost, THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const cssImports = (source) => [...source.matchAll(/^import "([^"]+\.css)";/gm)].map((m) => m[1]);

test("both entries load the shared stylesheet module, which includes the theme tokens", () => {
  const styles = cssImports(read("../src/renderer/styles.ts"));
  assert.ok(styles.includes("./theme/tokens.css"), "styles.ts must load the --fq-* tokens");
  assert.ok(styles.includes("./app.css") && styles.includes("./mobile/mobile.css"));
  for (const entry of ["../src/renderer/main.tsx", "../src/renderer/mobile/entry.tsx"]) {
    const source = read(entry);
    assert.match(source, /^import "(\.\.?\/)+styles\.js";$/m, `${entry} must import styles.js`);
    assert.deepEqual(cssImports(source), [], `${entry} must not list stylesheets of its own; add them to styles.ts`);
  }
});

test("the phone page has no CSP meta; the prototype server and the iOS config carry the policies", () => {
  assert.doesNotMatch(read("../mobile.html"), /<meta[^>]+http-equiv="Content-Security-Policy"/i);
  assert.match(PROTOTYPE_CSP, /connect-src 'self'/);
  const ios = JSON.parse(read("../src-tauri/tauri.ios.conf.json"));
  assert.match(ios.app.security.csp, /connect-src [^;]*https:\/\/\*\.ts\.net:\*[^;]*wss:\/\/\*\.ts\.net:\*/);
});

test("Files opens Markdown rendered through the desktop viewer", () => {
  assert.equal(isMarkdownFile({ path: "docs/a.md", language: "" }), true);
  assert.equal(isMarkdownFile({ path: "README", language: "Markdown" }), true);
  assert.equal(isMarkdownFile({ path: "a.ts", language: "TypeScript" }), false);
  const file = { path: "notes/plan.md", language: "Markdown", revision: "r1", sizeBytes: 40, dirtyDraft: false, text: "# Plan\n\n- [x] **done** item\n\n| a | b |\n|---|---|\n| 1 | 2 |\n" };
  const html = renderToStaticMarkup(createElement(FileViewer, { file, onBack: () => {}, onOpen: () => {} }));
  assert.match(html, /class="viewer-md-body"/);
  assert.match(html, /<h1[^>]*>Plan<\/h1>/);
  assert.match(html, /<strong>done<\/strong>/);
  assert.match(html, /viewer-md-table/);
  assert.match(html, />Source<\/button>/);
  assert.doesNotMatch(html, /class="ln"/, "Markdown opens rendered, not as numbered source");
  const code = renderToStaticMarkup(createElement(FileViewer, { file: { ...file, path: "a.ts", language: "TypeScript", text: "x\n" }, onBack: () => {}, onOpen: () => {} }));
  assert.match(code, /class="ln"/);
  assert.doesNotMatch(code, />Source<\/button>/);
  const drafts = demoDrafts();
  // KAI-186: the Review tab's file browser (FilesScreen became FileBrowser under Review).
  assert.match(renderToStaticMarkup(createElement(FileBrowser, { root: drafts.files, onOpen: () => {}, missing: null })), /plan\.md/);
});

test("the Tasks tab has the Settings gear; Settings shows the connection and appearance", async () => {
  const bridge = demoBridge();
  const model = new ListModel(bridge);
  const base = { bridge, model, selectedAgentId: null, onOpenAgent: () => {}, onCloseAgent: () => {}, drafts: demoDrafts(), demo: true };
  // KAI-158 (the maintainer, 2026-12-18): the gear is on the Tasks tab only.
  for (const initialTab of ["tasks", "agent", "review", "plans", "prototype"]) {
    const html = renderToStaticMarkup(createElement(MobileShell, { ...base, initialTab }));
    assert.equal(/<button class="m-top-gear" aria-label="Settings"/.test(html), initialTab === "tasks", `${initialTab}: the gear is on Tasks only`);
    assert.equal(/<header class="m-top">/.test(html), initialTab !== "agent", `${initialTab}: only the Agent tab has no top bar`);
  }
  const check = async () => [];
  const html = renderToStaticMarkup(createElement(MobileShell, { ...base, initialSettings: true, connection: { paired: null, link: null, notice: null, check } }));
  assert.match(html, /<span class="m-top-title">Settings<\/span>/);
  assert.match(html, /Not paired · demo data/);
  assert.match(html, new RegExp(`${capital(THIS_HOST)} address to check`));
  assert.match(html, /Appearance/);
  assert.match(html, /Check connection/);
});

test("paired Settings lists the Mac, its address, this phone, and the live link", () => {
  const paired = { mac: "mac", gateway: "https://mac.tail.ts.net:8443", label: "the maintainer's iPhone", deviceId: "d1", pairedAt: "2026-12-02T18:00:00Z" };
  const link = { state: "online", whoami: { device_id: "d1", label: "the maintainer's iPhone", access: "respond", project_scope: "all" }, daemon_epoch: 1, generation: 1 };
  const html = renderToStaticMarkup(createElement(SettingsScreen, { connection: { paired, link, notice: null, check: async () => [], forget: async () => {} } }));
  assert.match(html, /https:\/\/mac\.tail\.ts\.net:8443/);
  assert.match(html, /m-pill ok">Online/);
  assert.match(html, /respond/);
  assert.match(html, new RegExp(String.raw`Forget this ${THIS_HOST}`));
  assert.deepEqual(linkLabel({ state: "reconnecting", attempt: 2, retry_at: 5_000, unreachable: true, error: "x" }, 1_000), { tone: "bad", text: `${capital(THIS_HOST)} unreachable · retry in 4 s` });
  const settingsLess = renderToStaticMarkup(createElement(ConnectionSection, { connection: null }));
  assert.match(settingsLess, /runs in the Kairos iPhone app/);
});

test("check steps render their state, time, and detail", () => {
  const html = renderToStaticMarkup(createElement(CheckSteps, { steps: [
    { id: "reach", label: "Tailscale reaches the Mac", state: "ok", detail: "answered", ms: 84 },
    { id: "auth", label: "This phone's key is accepted", state: "fail", detail: "revoked", ms: 10 },
  ] }));
  assert.match(html, /m-check-step ok/);
  assert.match(html, /84 ms/);
  assert.match(html, /m-check-step fail/);
});

test("preferences: the theme sets data-theme, System clears it; the checked address is remembered", () => {
  const root = { dataset: {} };
  applyTheme("light", root);
  assert.equal(root.dataset.theme, "light");
  applyTheme("system", root);
  assert.equal(root.dataset.theme, undefined);
  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  assert.equal(readTheme(store), "system");
  mem.set("kairos.theme", "dark");
  assert.equal(readTheme(store), "dark");
  saveCheckGateway("https://m.t.ts.net:8443", store);
  assert.equal(readCheckGateway(store), "https://m.t.ts.net:8443");
});

test("connection check: nothing answers -> the reach step fails with what to check, the rest skip", async () => {
  const steps = await runConnectionCheck({
    gateway: "https://mac.tail.ts.net:8443",
    fetch: async () => { throw new TypeError("Load failed"); },
    socket: () => { throw new Error("unused"); },
    device: null,
    client: { name: "test", version: "0" },
  });
  assert.deepEqual(steps.map((s) => s.state), ["fail", "skipped", "skipped", "skipped"]);
  assert.match(steps[0].detail, /Nothing answered at mac\.tail\.ts\.net:8443 \(Load failed\)/);
  assert.match(steps[0].detail, /Tailscale is connected on this phone/);
  assert.equal(checkSummary(steps).tone, "bad");
});

test("connection check: a request the app's own policy blocked is not blamed on Tailscale", async () => {
  let listener = null;
  const steps = await runConnectionCheck({
    gateway: "https://mac.tail.ts.net:8443",
    fetch: async (url) => { listener?.(url); throw new TypeError("Load failed"); },
    socket: () => { throw new Error("unused"); },
    device: null,
    client: { name: "test", version: "0" },
    onPolicyViolation: (l) => { listener = l; return () => { listener = null; }; },
  });
  assert.match(steps[0].detail, /content policy blocked/);
  assert.match(unreachableDetail("h", "e", null), /Nothing answered at h/);
});

test("connection check: a slow gateway times out instead of hanging", async () => {
  const steps = await runConnectionCheck({
    gateway: "https://mac.tail.ts.net:8443",
    fetch: () => new Promise(() => {}),
    socket: () => { throw new Error("unused"); },
    device: null,
    client: { name: "test", version: "0" },
    timeoutMs: 30,
  });
  assert.equal(steps[0].state, "fail");
  assert.match(steps[0].detail, /timed out/);
});

async function mockGateway(t) {
  const gateway = await startMockGateway();
  t.after(() => gateway.close());
  // Node's clients send no Origin; a browser always does, so add the gateway's as the phone would.
  const fetchImpl = (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: gateway.origin } });
  const socket = (url, protocols) => new WebSocket(url, { protocols, headers: { origin: gateway.origin } });
  return { gateway, fetchImpl, socket };
}

test("connection check against a gateway: unpaired proves the path and skips the signed steps", async (t) => {
  const { gateway, fetchImpl, socket } = await mockGateway(t);
  const updates = [];
  const steps = await runConnectionCheck({ gateway: gateway.origin, fetch: fetchImpl, socket, device: null, client: { name: "test", version: "0" } }, (s) => updates.push(s));
  assert.equal(steps[0].state, "ok");
  assert.match(steps[0].detail, /answered HTTPS 401/);
  assert.deepEqual(steps.slice(1).map((s) => s.state), ["skipped", "skipped", "skipped"]);
  assert.ok(updates.some((u) => u[0].state === "running"), "the screen sees the step running");
  assert.equal(checkSummary(steps).tone, "warn");
});

test("connection check against a gateway: a paired phone passes every step and learns its label and access", async (t) => {
  const { gateway, fetchImpl, socket } = await mockGateway(t);
  const store = new MemoryDeviceStore();
  const paired = await pairDevice(new GatewayClient(gateway.origin, fetchImpl), store, gateway.makeOffer("respond"), "Test phone");
  const device = { device_id: paired.device.device_id, privateKey: paired.device.key.privateKey };
  const steps = await runConnectionCheck({ gateway: gateway.origin, fetch: fetchImpl, socket, device, client: { name: "test", version: "0" } });
  assert.deepEqual(steps.map((s) => s.state), ["ok", "ok", "ok", "ok"], JSON.stringify(steps, null, 1));
  assert.match(steps[3].detail, new RegExp(String.raw`Median \d+ ms over 3 round trips\. The ${THIS_HOST} knows this phone as "Test phone" with respond access\.`));
  assert.deepEqual(checkSummary(steps), { tone: "ok", text: "Connected end to end over Tailscale." });
});

test("connection check: a device the gateway does not know fails at the key step", async (t) => {
  const { gateway, fetchImpl, socket } = await mockGateway(t);
  const { privateKey } = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const steps = await runConnectionCheck({ gateway: gateway.origin, fetch: fetchImpl, socket, device: { device_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", privateKey }, client: { name: "test", version: "0" } });
  assert.deepEqual(steps.map((s) => s.state), ["ok", "fail", "skipped", "skipped"]);
  assert.match(steps[1].detail, /Pair again/);
});

test("NativeSession.checkConnection signs only for the paired Mac's gateway", async () => {
  const posts = [];
  const session = new NativeSession({
    store: new MemoryDeviceStore(),
    fetch: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: false, status: 401, json: async () => ({}) }; },
    socket: () => { throw new Error("unused"); },
    deepLinks: null,
    client: { name: "test", version: "0" },
  });
  await session.start();
  const steps = await session.checkConnection("https://other.tail.ts.net:8443");
  assert.equal(posts[0].url, "https://other.tail.ts.net:8443/api/challenge");
  assert.equal(posts[0].body.device_id, "00000000-0000-0000-0000-000000000000");
  assert.equal(steps[1].state, "skipped");
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  session.dispose();
});

// KAI-094 lane D round 3, item 2: kairosd logged three control connections from
// the phone that each closed about 35 ms after hello with no subscription, while
// the app's own control link (connection 3) stayed open. That is this check:
// hello, three remote.whoami, close. It now names itself in hello, and the
// app's link applies the grant the check read.
test("Check connection opens its own short socket, named -check, and leaves the app's control link alone", async (t) => {
  const { gateway, fetchImpl, socket } = await mockGateway(t);
  const store = new MemoryDeviceStore();
  const client = new GatewayClient(gateway.origin, fetchImpl);
  const paired = await pairDevice(client, store, gateway.makeOffer("respond"), "Test phone");
  const device = { device_id: paired.device.device_id, privateKey: paired.device.key.privateKey };
  // The app's link, as NativeSession wires it (a NativeSession itself accepts only *.ts.net gateways).
  const control = new RemoteControl(remoteOpener({ gateway: client, socket, client: { name: "kairos-ios", version: "0.0.0" }, device: async () => device }));
  t.after(() => control.stop());
  control.start();
  await control.beginLoad();
  assert.equal(control.state.state, "online");
  const generation = control.state.generation;
  assert.equal(control.state.whoami.access, "respond");
  gateway.setAccess(device.device_id, "operate"); // changed without a close, as before round 3
  for (let i = 0; i < 3; i += 1) {
    const steps = await runConnectionCheck({ gateway: gateway.origin, fetch: fetchImpl, socket, device, client: { name: "kairos-ios", version: "0.0.0" } });
    assert.deepEqual(steps.map((step) => step.state), ["ok", "ok", "ok", "ok"], JSON.stringify(steps));
    assert.match(steps[3].detail, /with operate access\./);
  }
  const [app, ...checks] = gateway.hellos;
  assert.deepEqual({ name: app.client.name, subscribed: app.subscribed }, { name: "kairos-ios", subscribed: true });
  assert.equal(checks.length, 3, "one socket per check");
  for (const check of checks) {
    assert.deepEqual({ name: check.client.name, capabilities: check.capabilities, subscribed: check.subscribed }, { name: "kairos-ios-check", capabilities: ["event.push"], subscribed: false });
  }
  assert.equal(control.state.state, "online");
  assert.equal(control.state.generation, generation, "the app's control link was never replaced");
  // NativeSession.checkConnection then probes the app's link, which applies the grant the check read.
  await control.probe();
  assert.equal(control.state.whoami.access, "operate");
  assert.deepEqual(checkClient({ name: "kairos-ios", version: "1.2" }), { name: "kairos-ios-check", version: "1.2" });
  assert.match(readFileSync(new URL("../src/renderer/mobile/native-session.ts", import.meta.url), "utf8"), /run\.finally\(\(\) => void live\.control\.probe\(\)\)/);
});

test("KAI-161: mobile Settings replicates all five desktop tabs, Separate theme toggle, and Operate access gating", () => {
  setRemoteHost(LOCAL_HOST); // Earlier tests paired with a mock gateway that sends no host_os, which reads as a Mac.
  const paired = { mac: "mac", gateway: "https://mac.tail.ts.net:8443", label: "iPhone", deviceId: "d1", pairedAt: "2026-12-17T18:00:00Z" };
  const makeRemoteBridge = (access) => ({
    control: {
      state: { state: "online", whoami: { access, project_scope: "all" } },
      lastWhoami: { access, project_scope: "all" },
      onState: () => () => {},
    },
    daemon: { status: () => new Promise(() => {}), ensureStarted: () => new Promise(() => {}) },
    ksp: { call: () => new Promise(() => {}), onEvent: () => () => {}, beginLoad: () => new Promise(() => {}), openTerminal: () => new Promise(() => {}) },
    security: { report: () => Promise.resolve({}) },
  });
  const operateBridge = makeRemoteBridge("operate");
  const observeBridge = makeRemoteBridge("observe");
  const conn = { paired, link: { state: "online", whoami: { device_id: "d1", label: "iPhone", access: "operate", project_scope: "all" }, daemon_epoch: 1, generation: 1 }, notice: null, check: async () => [] };

  // All five desktop tabs sit in the top tablist.
  const general = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: operateBridge, initialTab: "general" }));
  for (const title of ["Agent Configs", "Appearance", "General", "Devices", "Harness Configs"]) {
    assert.match(general, new RegExp(`role="tab"[^>]*>[\\s\\S]*?<span>${title}</span>`), `tab ${title}`);
  }
  assert.match(general, /Updates/);
  assert.match(general, new RegExp(`${capital(THIS_HOST)} restarts`));
  assert.match(general, /Idle agents/);
  assert.match(general, /Notifications/);
  assert.match(general, /Scheduled reports/);
  assert.match(general, /Token analytics/);

  const agents = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: operateBridge, initialTab: "agents" }));
  assert.match(agents, /Sign-in/);
  assert.match(agents, /Permissions/);
  assert.match(agents, /Claude permissions/);
  assert.match(agents, /Kairos sandboxing/);

  const appearance = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: operateBridge, initialTab: "appearance" }));
  assert.match(appearance, /Separate theme on this device/);
  assert.match(appearance, /Background/);
  assert.match(appearance, /Highlight color/);
  assert.match(appearance, /Accent colors/);
  assert.match(appearance, /Task appearance/);
  assert.match(appearance, /Terminal/);
  assert.match(appearance, /Phone terminal layout/);
  // KAI-158: the phone has the desktop's Agent view card, for its own agent screen.
  assert.match(appearance, /Agent view/);
  assert.match(appearance, /aria-label="Chat font"/);
  assert.match(appearance, new RegExp(`Your ${THIS_HOST} keeps its own choice`));

  const devices = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: operateBridge, initialTab: "devices" }));
  assert.match(devices, /https:\/\/mac\.tail\.ts\.net:8443/);
  assert.match(devices, new RegExp(`${capital(THIS_HOST_PLURAL)} and paired phones`));

  const harness = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: operateBridge, initialTab: "harness" }));
  assert.match(harness, /Provider order/);
  assert.match(harness, /QChat Orchestrator/);
  assert.match(harness, /QChat App assistant/);
  assert.match(harness, /Task placement agent/);
  assert.match(harness, /Data placement agent/);
  assert.match(harness, /Development steward/);
  assert.match(harness, /Structured output/);
  assert.match(harness, /Prompt history/);
  assert.match(harness, /Built-in agent prompts/);

  // An observe-only phone sees the Operate access notice on Mac settings and on synced Appearance.
  const observeGeneral = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: observeBridge, initialTab: "general" }));
  assert.match(observeGeneral, new RegExp(`Changing ${THIS_HOST} settings needs Operate access`));
  const observeAppearance = renderToStaticMarkup(createElement(SettingsScreen, { connection: conn, bridge: observeBridge, initialTab: "appearance" }));
  assert.match(observeAppearance, /Separate theme on this device/);
  assert.match(observeAppearance, /m-set-readonly/);
  assert.ok(observeAppearance.indexOf("Agent view") < observeAppearance.indexOf("m-set-readonly"), "Agent view is the phone's own, so Observe can change it");
});
