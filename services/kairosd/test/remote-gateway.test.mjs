// M12 remote access end to end in one in-process kairosd (KAI-094 lane A2 success criterion,
// strategy section 7): a fake Tailscale adapter, the real gateway on 127.0.0.1, a WebCrypto
// device, and a raw WebSocket client. Covers the lifecycle, Host/owner/Origin filters, pairing,
// challenge and ticket, the WebSocket hello, each access level, project scope, revocation
// closing a live socket within 1 s, the pairing rate limit, and the static PWA routes.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";
import { DNS, HEADERS, ORIGIN, OWNER, cmd, fakeAdapter, http, ownSupport, pairDevice, remoteSocket, ticketFor, webDir, wsConnect } from "./remote-helpers.mjs";

const opts = { timeout: 60_000 };

async function boot(t, { adapter = fakeAdapter(), tasks = 4 } = {}) {
  const support = ownSupport();
  const seed = await seedIdentityStore(support, { tasks });
  const traces = [];
  let parts = null;
  const spawned = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    echo: (line) => traces.push(JSON.parse(line)),
    // Remote authorization is real; background naming/extraction must not start
    // an installed model CLI that can outlive this in-process daemon fixture.
    testCoreAgentCall: async (request) => {
      if (request.schema.properties.atoms) return { atoms: [] };
      if (request.schema.properties.activity) return { activity: "Checking remote access" };
      return { title: "From a phone", summary: "Made on the phone", priority: "medium",
        agent_title: "Remote agent", agent_description: "Checks remote access", agent_role: "engineering",
        plan_what: "", plan_why: "", plan_how: "", agents: [] };
    },
    remoteAdapter: adapter.adapter,
    remoteWebDir: webDir(support),
    // The self-probe goes to the real gateway with Serve's headers, as tailscaled would forward it.
    remoteProbe: async () => {
      const port = parts?.service.gatewayPort;
      if (!port || adapter.s.unreachable) return null;
      const res = await http(port, "GET", "/.well-known/kairos");
      return res.json?.environment_id ?? null;
    },
    remoteSpawn: (file, args) => {
      const child = { file, args, killed: false, on() {}, kill() { child.killed = true; } };
      spawned.push(child);
      return child;
    },
    testRemote: (p) => (parts = p),
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
      break;
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  t.after(async () => {
    desk.close();
    daemon.stop();
    await daemon.stopped;
    rmSync(dirname(support), { recursive: true, force: true });
  });
  const call = async (type, body) => {
    const res = await desk.request(type, body);
    return res;
  };
  return { support, seed, traces, desk, call, adapter, spawned, parts: () => parts, token };
}

async function enable(d, body = {}) {
  const res = await d.call("remote.configure", cmd({ enabled: true, ...body }));
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const deadline = Date.now() + 10_000;
  for (;;) {
    const status = (await d.call("remote.status", {})).body;
    if (status.phase === "on") return status;
    if (Date.now() > deadline) throw new Error(`remote never turned on: ${JSON.stringify(status)}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const port = (d) => d.parts().service.gatewayPort;
const store = (d) => d.parts().store;

test("M12 lifecycle: off by default, enable publishes https://<dns>:8443 through foreground Serve, disable removes the route and the gateway", opts, async (t) => {
  const d = await boot(t);
  const off = (await d.call("remote.status", {})).body;
  assert.equal(off.enabled, false);
  assert.equal(off.phase, "off");
  assert.equal(port(d), null, "no gateway while off");
  const on = await enable(d, { keep_awake: true });
  assert.equal(on.url, `https://${DNS}:8443/`);
  assert.equal(on.owner_login, OWNER);
  assert.deepEqual(on.checks.map((c) => c.id), ["tailscale_installed", "daemon_running", "logged_in", "node_online", "magicdns", "https_certs", "not_tagged", "port_available", "funnel_off", "gateway_listening", "route_published", "route_reachable"]);
  assert.ok(on.checks.every((c) => c.state === "ok"), JSON.stringify(on.checks));
  assert.deepEqual(d.adapter.s.routes, [{ httpsPort: 8443, target: `http://127.0.0.1:${port(d)}`, foreground: true, funnel: false }]);
  assert.deepEqual(d.spawned.map((c) => [c.file, c.args[0], c.args[1]]), [["/usr/bin/caffeinate", "-i", "-w"]]);
  assert.ok(d.desk.events.some((e) => e.type === "remote.state" && e.body.phase === "on"), "remote.state pushed to event.push connections");
  const gatewayPort = port(d);
  const res = await d.call("remote.configure", cmd({ enabled: false }));
  assert.equal(res.ok, true);
  const deadline = Date.now() + 5_000;
  while ((await d.call("remote.status", {})).body.phase !== "off") {
    if (Date.now() > deadline) throw new Error("remote never turned off");
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.deepEqual(d.adapter.s.routes, [], "our Serve route is gone");
  assert.equal(d.adapter.s.sessions[0].stopped, true);
  assert.equal(d.spawned[0].killed, true, "keep-awake ends with remote access");
  await assert.rejects(http(gatewayPort, "GET", "/.well-known/kairos"), /ECONNREFUSED/);
});

test("M12 lifecycle: a failing check keeps the switch on, leaves no gateway, and names the check; pairing is refused with it", opts, async (t) => {
  const adapter = fakeAdapter();
  adapter.s.status = { ...adapter.s.status, httpsEnabled: false, certDomains: [] };
  const d = await boot(t, { adapter });
  assert.equal((await d.call("remote.configure", cmd({ enabled: true }))).ok, true);
  let status;
  for (let i = 0; i < 200; i += 1) {
    status = (await d.call("remote.status", {})).body;
    if (status.phase === "degraded") break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(status.enabled, true, "saved intent stays on");
  assert.equal(status.phase, "degraded");
  assert.equal(status.url, null);
  assert.equal(status.checks.find((c) => c.state === "fail").id, "https_certs");
  assert.equal(port(d), null);
  const pair = await d.call("device.pair_begin", cmd({ access: "respond", project_scope: "all" }));
  assert.equal(pair.error.code, "E_TAILSCALE_UNAVAILABLE");
  assert.equal(pair.error.details.check, "https_certs");
});

test("M12 lifecycle: pairing while off answers E_REMOTE_OFF", opts, async (t) => {
  const d = await boot(t);
  const pair = await d.call("device.pair_begin", cmd({ access: "respond", project_scope: "all" }));
  assert.equal(pair.error.code, "E_REMOTE_OFF");
});

test("M12 lifecycle: a Serve child that exits goes degraded, then restarts with backoff and returns to on", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  d.adapter.s.sessions[0].crash("tailscaled restarted");
  const degraded = (await d.call("remote.status", {})).body;
  assert.equal(degraded.phase, "degraded");
  const deadline = Date.now() + 5_000;
  for (;;) {
    const s = (await d.call("remote.status", {})).body;
    if (s.phase === "on") break;
    if (Date.now() > deadline) throw new Error("Serve was not restarted");
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(d.adapter.s.sessions.length, 2, "one restart after the first backoff step (1 s)");
});

test("M12 filters: Host, owner login, and Origin, in that order, with security headers", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const known = await http(p, "GET", "/.well-known/kairos");
  assert.equal(known.status, 200);
  assert.deepEqual(Object.keys(known.json).sort(), ["environment_id", "protocol", "service"]);
  assert.equal(known.json.service, "kairos");
  assert.equal(known.headers["cache-control"], "no-store");
  assert.match(known.headers["content-security-policy"], /default-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'/);
  assert.equal(known.headers["referrer-policy"], "no-referrer");
  assert.equal((await http(p, "GET", "/.well-known/kairos", { headers: { ...HEADERS, host: "evil.example:8443" } })).status, 421, "DNS rebinding");
  assert.equal((await http(p, "GET", "/.well-known/kairos", { headers: { ...HEADERS, host: "127.0.0.1", "x-forwarded-host": `${DNS}:8443` } })).status, 200, "Serve's X-Forwarded-Host");
  const { "tailscale-user-login": _drop, ...noLogin } = HEADERS;
  const tagged = await http(p, "GET", "/", { headers: noLogin });
  assert.equal(tagged.status, 403);
  assert.match(tagged.headers["content-type"], /text\/html/);
  assert.equal((await http(p, "GET", "/", { headers: { ...HEADERS, "tailscale-user-login": "someone@else.com" } })).status, 403, "owner only");
  assert.equal((await http(p, "POST", "/api/challenge", { headers: { ...HEADERS, origin: "https://evil.example" }, body: { device_id: uuidv7() } })).status, 403, "Origin on POST");
  const { origin: _o, ...noOrigin } = HEADERS;
  assert.equal((await http(p, "POST", "/api/challenge", { headers: noOrigin, body: { device_id: uuidv7() } })).status, 403);
  assert.equal((await wsConnect(p, { ticket: "x", headers: { ...HEADERS, origin: "https://evil.example" } })).refused, 403, "Origin on upgrade");
  // Owner-only off: another tailnet user reaches the shell (pairing is still required for everything else).
  assert.equal((await d.call("remote.configure", cmd({ owner_only: false }))).ok, true);
  const deadline = Date.now() + 5_000;
  while (port(d) === null || (await d.call("remote.status", {})).body.phase !== "on") {
    if (Date.now() > deadline) throw new Error("did not come back on");
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal((await http(port(d), "GET", "/", { headers: { ...HEADERS, "tailscale-user-login": "someone@else.com" } })).status, 200);
});

test("M12 native app origin: tauri://localhost may pair, ticket, and upgrade, with CORS for exactly that origin (KAI-094 lane D)", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const APP = { ...HEADERS, origin: "tauri://localhost" };
  const preflight = (headers, path = "/api/pair", extra = {}) =>
    http(p, "OPTIONS", path, { headers: { ...headers, "access-control-request-method": "POST", "access-control-request-headers": "content-type", ...extra } });

  // The preflight for a JSON POST: 204, that origin only, no credentials, cached ten minutes.
  const ok = await preflight(APP);
  assert.equal(ok.status, 204);
  assert.equal(ok.headers["access-control-allow-origin"], "tauri://localhost");
  assert.equal(ok.headers["access-control-allow-methods"], "POST");
  assert.equal(ok.headers["access-control-allow-headers"], "Content-Type");
  assert.equal(ok.headers["access-control-max-age"], "600");
  assert.equal(ok.headers["access-control-allow-credentials"], undefined);
  assert.equal(ok.headers.vary, "Origin");
  assert.equal(ok.headers["cache-control"], "no-store");
  // Refused preflights: other origins (no CORS header), other methods, headers, or paths.
  for (const [why, res] of [
    ["foreign origin", await preflight({ ...HEADERS, origin: "https://evil.example" })],
    ["look-alike origin", await preflight({ ...HEADERS, origin: "tauri://localhost.evil.example" })],
    ["Android origin is not in scope", await preflight({ ...HEADERS, origin: "http://tauri.localhost" })],
    ["no origin", await preflight((({ origin: _o, ...h }) => h)(HEADERS))],
  ]) {
    assert.equal(res.status, 403, why);
    assert.equal(res.headers["access-control-allow-origin"], undefined, why);
  }
  assert.equal((await preflight(APP, "/api/pair", { "access-control-request-method": "DELETE" })).status, 403, "method");
  assert.equal((await preflight(APP, "/api/pair", { "access-control-request-headers": "content-type, authorization" })).status, 403, "extra header");
  assert.equal((await preflight(APP, "/")).status, 403, "not an API route");
  // Host and owner filters are unchanged and come first.
  assert.equal((await preflight({ ...APP, host: "evil.example:8443" })).status, 421);
  assert.equal((await preflight((({ "tailscale-user-login": _l, ...h }) => h)(APP))).status, 403);
  assert.equal((await preflight({ ...APP, "tailscale-user-login": "someone@else.com" })).status, 403);

  // The whole app flow: pair, challenge, ticket, upgrade, all with Origin tauri://localhost.
  // The signature binds the gateway origin (ticketFor signs ORIGIN), not the page origin.
  const device = await pairDevice(p, store(d), { access: "respond", headers: APP });
  const ticket = await ticketFor(p, device, APP);
  const ws = await wsConnect(p, { ticket, headers: APP });
  assert.equal(ws.protocol, "kairos.ksp.v1");
  assert.equal((await ws.hello(ticket)).ok, true);
  ws.close();
  const ch = await http(p, "POST", "/api/challenge", { headers: APP, body: { device_id: device.device_id } });
  assert.equal(ch.headers["access-control-allow-origin"], "tauri://localhost", "answers carry CORS");
  const pageSigned = await device.sign("tauri://localhost", device.device_id, ch.json.challenge);
  const refusedTicket = await http(p, "POST", "/api/ticket", { headers: APP, body: { device_id: device.device_id, challenge: ch.json.challenge, signature: pageSigned } });
  assert.equal(refusedTicket.status, 401, "a signature over the page origin is refused");
  assert.equal(refusedTicket.headers["access-control-allow-origin"], "tauri://localhost", "so are errors, so the app can read them");

  // Other origins still cannot write or upgrade, and get no CORS header; the PWA's own origin needs none.
  for (const origin of ["tauri://evil", "http://tauri.localhost", "null"]) {
    const res = await http(p, "POST", "/api/challenge", { headers: { ...HEADERS, origin }, body: { device_id: device.device_id } });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers["access-control-allow-origin"], undefined, origin);
    assert.equal((await wsConnect(p, { ticket: "x", headers: { ...HEADERS, origin } })).refused, 403, origin);
  }
  const own = await http(p, "POST", "/api/challenge", { body: { device_id: device.device_id } });
  assert.equal(own.status, 200);
  assert.equal(own.headers["access-control-allow-origin"], undefined);
  // The refusal trace names the origin, for checking what a phone's webview really sends.
  assert.ok(d.traces.some((e) => e.event === "remote.gateway.filtered" && e.origin === "tauri://evil"), "trace has the refused origin");
});

test("M12 static: the PWA shell and assets are served from the web directory, never outside it", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  for (const path of ["/", "/pair"]) {
    const res = await http(p, "GET", path);
    assert.equal(res.status, 200, path);
    assert.match(res.text, /<title>Kairos<\/title>/);
  }
  assert.equal((await http(p, "GET", "/assets/app.js")).headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal((await http(p, "GET", "/manifest.webmanifest")).headers["content-type"], "application/manifest+json");
  assert.equal((await http(p, "GET", "/sw.js")).status, 200);
  // The favicon and home-screen icons (found missing in the KAI-094 live run on 2026-11-30).
  assert.equal((await http(p, "GET", "/icons/icon.svg")).headers["content-type"], "image/svg+xml");
  for (const path of ["/icons/../../secret.txt", "/icons/%2e%2e/%2e%2e/secret.txt", "/assets/../../secret.txt", "/assets/%2e%2e/%2e%2e/secret.txt", "/secret.txt", "/api/pair"]) {
    const res = await http(p, "GET", path);
    assert.notEqual(res.status, 200, path);
    assert.ok(!res.text.includes("outside the web dir"), path);
  }
});

test("M12 pairing, challenge, ticket, and WebSocket hello: the device key is the login, tickets are single use", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const device = await pairDevice(p, store(d), { access: "observe" });
  assert.deepEqual(device.paired, { device_id: device.device_id, access: "observe", project_scope: "all" });
  assert.ok(d.desk.events.some((e) => e.type === "remote.state"), "pairing pushes remote.state");
  const listed = (await d.call("device.list", {})).body;
  assert.equal(listed.devices.length, 1);
  assert.equal(listed.devices[0].tailscale_login, OWNER);
  // A wrong signature, a replayed challenge, and a foreign origin are all refused.
  const ch = await http(p, "POST", "/api/challenge", { body: { device_id: device.device_id } });
  const foreign = await device.sign("https://other.example:8443", device.device_id, ch.json.challenge);
  assert.equal((await http(p, "POST", "/api/ticket", { body: { device_id: device.device_id, challenge: ch.json.challenge, signature: foreign } })).status, 401);
  const good = await device.sign(ORIGIN, device.device_id, ch.json.challenge);
  assert.equal((await http(p, "POST", "/api/ticket", { body: { device_id: device.device_id, challenge: ch.json.challenge, signature: good } })).status, 401, "a challenge is spent by its first try");
  assert.equal((await http(p, "POST", "/api/challenge", { body: { device_id: uuidv7() } })).status, 401, "unknown device");
  const ticket = await ticketFor(p, device);
  const ws = await wsConnect(p, { ticket });
  assert.equal(ws.protocol, "kairos.ksp.v1");
  assert.equal((await wsConnect(p, { ticket })).refused, 401, "a ticket is spent by its first upgrade");
  // The hello must be role remote with the ticket as token; ksp.token is no good here.
  const bad = await ws.hello(d.token);
  assert.equal(bad.error.code, "E_AUTH");
  const ticket2 = await ticketFor(p, device);
  const ws2 = await wsConnect(p, { ticket: ticket2 });
  const asDesktop = await ws2.hello(ticket2, { role: "desktop" });
  assert.equal(asDesktop.error.code, "E_ROLE_FORBIDDEN");
  const live = await remoteSocket(p, device);
  const who = await live.request("remote.whoami", {});
  assert.deepEqual(who.body, { device_id: device.device_id, label: "iPhone", access: "observe", project_scope: "all" });
  live.close();
});

test("M12 WebSocket framing: text messages close with 1003 and an oversize message closes with 1009", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const device = await pairDevice(p, store(d));
  const ws = await remoteSocket(p, device);
  ws.sendText("{}");
  assert.equal(await ws.closed, 1003);
  const ws2 = await remoteSocket(p, device);
  ws2.send(Buffer.alloc(ksp.FRAME_HEADER + 262_181 + 16));
  assert.equal(await ws2.closed, 1009);
});

test("M12 access levels: observe reads, respond also acknowledges, operate also mutates; refusals keep the connection", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const taskId = d.seed.tasks[0].task_id;
  const observe = await remoteSocket(p, await pairDevice(p, store(d), { access: "observe" }));
  assert.equal((await observe.request("task.get", { task_id: taskId })).ok, true);
  const pl = await observe.request("project.list", { cursor: null, limit: 100 });
  assert.equal(pl.ok, true, JSON.stringify(pl.error));
  const refused = await observe.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: 0, title: "x" });
  assert.equal(refused.error.code, "E_ACCESS_LEVEL");
  assert.deepEqual(refused.error.details, { needed: "operate", access: "observe" });
  const ack = await observe.request("attention.set", { command_id: uuidv7(), op: "acknowledge", attention_id: uuidv7() });
  assert.equal(ack.error.code, "E_ACCESS_LEVEL");
  const projectId = d.seed.tasks[0].project_id;
  const observeCreate = await observe.request("task.create", { command_id: uuidv7(), project_id: projectId, title: "From a phone" });
  assert.equal(observeCreate.error.code, "E_ACCESS_LEVEL");
  assert.deepEqual(observeCreate.error.details, { needed: "respond", access: "observe" });
  for (const type of ["device.list", "remote.status", "cleanup.preview", "project.create", "context.read"]) {
    assert.equal((await observe.request(type, {})).error.code, "E_ROLE_FORBIDDEN", type);
  }
  assert.equal((await observe.request("task.get", { task_id: taskId })).ok, true, "the connection stays after refusals");

  const respond = await remoteSocket(p, await pairDevice(p, store(d), { access: "respond" }));
  const missing = await respond.request("attention.set", { command_id: uuidv7(), op: "acknowledge", attention_id: uuidv7() });
  assert.equal(missing.error.code, "E_NOT_FOUND", "respond reaches the acknowledge handler");
  assert.equal((await respond.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: 0, title: "x" })).error.code, "E_ACCESS_LEVEL");
  // KAI-094 round 2 (lead, 2026-12-02): respond may create a task; launching an agent stays operate.
  const created = await respond.request("task.create", { command_id: uuidv7(), project_id: projectId, title: "From a phone", summary: "Made on the phone" });
  assert.equal(created.ok, true, JSON.stringify(created.error));
  // task.create answers the TaskView flat beside its receipt (setup.schema.json).
  assert.equal(created.body.title, "From a phone");
  assert.equal(created.body.project_id, projectId);
  assert.equal((await respond.request("session.create", { command_id: uuidv7(), task_id: created.body.task_id })).error.code, "E_ACCESS_LEVEL");
  // New Task on the phone also records its prompt, so blank fields get named as on the desktop (KAI-094 round 2).
  const recorded = await respond.request("prompt.record", { command_id: uuidv7(), task_id: created.body.task_id, agent_id: null, prompt: "From a phone", task_created: true });
  assert.equal(recorded.ok, true, JSON.stringify(recorded.error));
  assert.notEqual(recorded.error?.code, "E_ROLE_FORBIDDEN", JSON.stringify(recorded.error));
  assert.notEqual(recorded.error?.code, "E_ACCESS_LEVEL", JSON.stringify(recorded.error));
  assert.equal((await observe.request("prompt.record", { command_id: uuidv7(), task_id: created.body.task_id, agent_id: null, prompt: "x", task_created: true })).error.code, "E_ACCESS_LEVEL");

  const operate = await remoteSocket(p, await pairDevice(p, store(d), { access: "operate" }));
  const task = (await operate.request("task.get", { task_id: taskId })).body.task;
  const updated = await operate.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: task.revision, title: "Renamed from a phone" });
  assert.equal(updated.ok, true, JSON.stringify(updated.error));
  // task.update answers { task: TaskView } since KAI-091 lane 1.
  assert.equal(updated.body.task.title, "Renamed from a phone");
  // Closing a task runs cleanup, which stays desktop-only even for operate (KAI-094 lead, 2026-11-30).
  for (const status of ["resolved", "cancelled"]) {
    const close = await operate.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: updated.body.task.revision, status });
    assert.equal(close.error?.code, "E_ACCESS_LEVEL", JSON.stringify(close));
  }
  const after = (await operate.request("task.get", { task_id: taskId })).body.task;
  assert.notEqual(after.status, "resolved");
  assert.notEqual(after.status, "cancelled");
  // A non-closing status change is still allowed.
  const moved = await operate.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: after.revision, status: "qa" });
  assert.equal(moved.ok, true, JSON.stringify(moved.error));
});

test("M12 project scope: out-of-scope records answer E_NOT_FOUND, lists and the event stream are filtered", opts, async (t) => {
  const d = await boot(t, { tasks: 4 });
  await enable(d);
  const p = port(d);
  const [mine, other] = d.seed.projects.projects ?? d.seed.projects;
  const inside = d.seed.tasks.find((task) => task.project_id === mine.project_id);
  const outside = d.seed.tasks.find((task) => task.project_id === other.project_id);
  const ws = await remoteSocket(p, await pairDevice(p, store(d), { access: "operate", project_scope: [mine.project_id] }));
  assert.equal((await ws.request("task.get", { task_id: inside.task_id })).ok, true);
  assert.equal((await ws.request("task.get", { task_id: outside.task_id })).error.code, "E_NOT_FOUND");
  const projects = (await ws.request("project.list", { cursor: null, limit: 100 })).body.projects;
  assert.deepEqual(projects.map((x) => x.project_id), [mine.project_id]);
  const tasks = (await ws.request("task.list", {})).body.tasks;
  assert.ok(tasks.length > 0 && tasks.every((x) => x.project_id === mine.project_id));
  assert.equal((await ws.request("task.list", { project_id: other.project_id })).error.code, "E_NOT_FOUND");
  // task.create names its project: outside the scope it is E_NOT_FOUND and writes nothing (KAI-094 round 2).
  const before = (await d.call("task.list", { project_id: other.project_id })).body.tasks.length;
  const foreign = await ws.request("task.create", { command_id: uuidv7(), project_id: other.project_id, title: "Should not exist" });
  assert.equal(foreign.error.code, "E_NOT_FOUND");
  assert.equal(foreign.error.message, "no project with that ID");
  assert.equal((await d.call("task.list", { project_id: other.project_id })).body.tasks.length, before, "no task written");
  assert.equal((await ws.request("task.create", { command_id: uuidv7(), project_id: uuidv7(), title: "Unknown project" })).error.code, "E_NOT_FOUND");
  const own = await ws.request("task.create", { command_id: uuidv7(), project_id: mine.project_id, title: "Inside the scope" });
  assert.equal(own.ok, true, JSON.stringify(own.error));
  // A placed launch (New Task with an agent) names only its project: in scope it passes the scope gate, outside it is E_NOT_FOUND.
  assert.equal((await ws.request("session.create", { command_id: uuidv7(), agent_id: null, provider: "generic", provider_options: { argv: ["/bin/sh"] }, placement: { project_id: other.project_id, prompt: "x" }, cols: 80, rows: 24 })).error.code, "E_NOT_FOUND");
  assert.equal((await ws.request("prompt.record", { command_id: uuidv7(), task_id: own.body.task_id, agent_id: null, prompt: "Inside the scope", task_created: true })).error?.code === "E_NOT_FOUND", false, "its own task is in scope");
  assert.equal((await ws.request("usage.query", { group_by: ["provider"], from: 0, to: 1, filter: {} })).error.code, "E_INVALID_ARGUMENT", "a scoped device names its project for usage");
  // KAI-115: the phone's library reads a project's library or a task's view, only inside the scope.
  const library = await ws.request("library.list", { project_id: mine.project_id });
  assert.equal(library.ok, true, JSON.stringify(library.error));
  assert.equal(library.body.project.project_id, mine.project_id);
  assert.equal((await ws.request("library.list", { task_id: inside.task_id })).ok, true);
  assert.equal((await ws.request("library.list", { project_id: other.project_id })).error.code, "E_NOT_FOUND");
  assert.equal((await ws.request("library.list", { task_id: outside.task_id })).error.code, "E_NOT_FOUND");
  // KAI-156 lane D: the phone lists and reads a task's outputs/ inside the scope only; reveal/open is never remote.
  const insideKey = (await d.call("task.get", { task_id: inside.task_id })).body.task.key;
  mkdirSync(join(d.support, "tasks", insideKey, "outputs"), { recursive: true });
  writeFileSync(join(d.support, "tasks", insideKey, "outputs", "REPORT.md"), "# Night run\n");
  const outputs = await ws.request("file.outputs.list", { task_id: inside.task_id });
  assert.equal(outputs.ok, true, JSON.stringify(outputs.error));
  assert.deepEqual(outputs.body.entries.map((e) => e.path), ["REPORT.md"]);
  const report = await ws.request("file.outputs.read", { task_id: inside.task_id, path: "REPORT.md" });
  assert.equal(report.body?.text, "# Night run\n", JSON.stringify(report.error));
  assert.equal((await ws.request("file.outputs.read", { task_id: inside.task_id, path: "../plan.md" })).error.code, "E_PATH_TRAVERSAL");
  assert.equal((await ws.request("file.outputs.list", { task_id: outside.task_id })).error.code, "E_NOT_FOUND");
  assert.equal((await ws.request("file.outputs.read", { task_id: outside.task_id, path: "REPORT.md" })).error.code, "E_NOT_FOUND");
  assert.equal((await ws.request("file.outputs.open", { command_id: uuidv7(), task_id: inside.task_id, path: "REPORT.md", action: "reveal" })).error.code, "E_ROLE_FORBIDDEN");
  // KAI-186: Review's diffs name a workspace by its agent (an unknown agent is out of scope), and the
  // session grid's Orchestrator tile names a task chat; the answer carries no other tab or escalation.
  assert.equal((await ws.request("file.diff", { root: { kind: "workspace", agent_id: uuidv7() } })).error.code, "E_NOT_FOUND");
  assert.equal((await ws.request("file.diff", { root: { kind: "project", project_id: mine.project_id } })).error.code, "E_SCHEMA", "workspace roots only");
  assert.equal((await ws.request("qchat.get", {})).error.code, "E_INVALID_ARGUMENT", "a scoped device names its task chat");
  const outsideKey = (await d.call("task.get", { task_id: outside.task_id })).body.task.key;
  assert.equal((await ws.request("qchat.get", { conversation: `task:${outsideKey}` })).error.code, "E_NOT_FOUND");
  const chat = await ws.request("qchat.get", { conversation: `task:${insideKey}` });
  assert.equal(chat.ok, true, JSON.stringify(chat.error));
  assert.equal(chat.body.conversation.conversation, `task:${insideKey.toUpperCase()}`, "kairosd names task chats by the upper-case key");
  assert.deepEqual(chat.body.tabs.map((tab) => tab.tab_id), ["orchestrator"]);
  assert.equal(chat.body.active_tab_id, "orchestrator");
  if (chat.body.orchestrator != null) assert.deepEqual(chat.body.orchestrator.escalations, []);
  const sub = await ws.request("event.subscribe", { after: null, types: null });
  assert.equal(sub.ok, true, JSON.stringify(sub.error));
  // A change in each project, then a device event: only the in-scope task's event arrives.
  for (const task of [outside, inside]) {
    const view = (await d.call("task.get", { task_id: task.task_id })).body.task;
    assert.equal((await d.call("task.update", { command_id: uuidv7(), task_id: task.task_id, expected_revision: view.revision, title: `Edited ${task.task_id}` })).ok, true);
  }
  await d.call("remote.configure", cmd({ ack_ct_notice: true }));
  await ws.wait((m) => m.kind === "evt" && m.type === "event" && m.body.aggregate_id === inside.task_id);
  await new Promise((r) => setTimeout(r, 300));
  const seen = ws.messages.filter((m) => m.kind === "evt" && m.type === "event");
  assert.ok(seen.every((m) => m.body.aggregate_id !== outside.task_id), "no out-of-scope event");
  assert.ok(seen.every((m) => !/^(remote|device|pairing)\./.test(m.body.type)), "no admin event");
  assert.ok(!ws.messages.some((m) => m.type === "remote.state"), "remote.state is never remote");
});

test("M12 revocation: a live socket gets connection.error E_DEVICE_REVOKED and close 4401 within 1 s, and the device can no longer get tickets", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const device = await pairDevice(p, store(d));
  const ws = await remoteSocket(p, device);
  const started = performance.now();
  const revoked = await d.call("device.revoke", cmd({ device_id: device.device_id, reason: "lost phone" }));
  assert.equal(revoked.ok, true, JSON.stringify(revoked.error));
  assert.ok(revoked.body.revoked_at);
  const code = await ws.closed;
  const elapsed = performance.now() - started;
  assert.equal(code, 4401);
  assert.ok(elapsed < 1_000, `closed after ${Math.round(elapsed)} ms`);
  assert.ok(ws.messages.some((m) => m.type === "connection.error" && m.body.code === "E_DEVICE_REVOKED"));
  const ch = await http(p, "POST", "/api/challenge", { body: { device_id: device.device_id } });
  assert.equal(ch.status, 401);
  assert.equal(ch.json.error.code, "E_DEVICE_REVOKED");
});

test("M12 access changes apply to a live connection at once", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const device = await pairDevice(p, store(d), { access: "operate" });
  const ws = await remoteSocket(p, device);
  assert.equal((await d.call("device.update", cmd({ device_id: device.device_id, access: "observe" }))).ok, true);
  // KAI-094 lane D round 3: the old connection does not outlive its grant (close 4409), and the next one has the new level.
  assert.equal(await ws.closed, 4409);
  const again = await remoteSocket(p, device);
  const taskId = d.seed.tasks[0].task_id;
  assert.equal((await again.request("task.update", { command_id: uuidv7(), task_id: taskId, expected_revision: 0, title: "x" })).error.code, "E_ACCESS_LEVEL");
});

test("M12 grant changed: device.update of access or scope closes that device's sockets with 4409 within 1 s; other devices and label edits close nothing", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const phone = await pairDevice(p, store(d), { access: "respond" });
  const other = await pairDevice(p, store(d), { access: "respond" });
  const control = await remoteSocket(p, phone);
  const second = await remoteSocket(p, phone);
  const bystander = await remoteSocket(p, other);
  // A label edit is not a grant change.
  assert.equal((await d.call("device.update", cmd({ device_id: phone.device_id, label: "Renamed phone" }))).ok, true);
  assert.equal((await control.request("remote.whoami", {})).body.access, "respond");
  const started = performance.now();
  assert.equal((await d.call("device.update", cmd({ device_id: phone.device_id, access: "operate" }))).ok, true);
  assert.deepEqual(await Promise.all([control.closed, second.closed]), [4409, 4409]);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1_000, `closed after ${Math.round(elapsed)} ms`);
  assert.ok(!control.messages.some((m) => m.type === "connection.error"), "a grant change is not an error or a revocation");
  const who = await bystander.request("remote.whoami", {});
  assert.equal(who.ok, true, "the other device's socket stays open");
  assert.equal(who.body.access, "respond");
  // The phone reconnects and reads its new grant; a scope change closes again.
  const back = await remoteSocket(p, phone);
  assert.equal((await back.request("remote.whoami", {})).body.access, "operate");
  const [mine] = d.seed.projects.projects ?? d.seed.projects;
  assert.equal((await d.call("device.update", cmd({ device_id: phone.device_id, project_scope: [mine.project_id] }))).ok, true);
  assert.equal(await back.closed, 4409);
});

test("M12 pairing rate limit: 20 failed pairings in a minute get 429, gateway-wide", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  let last;
  for (let i = 0; i < 21; i += 1) last = await http(p, "POST", "/api/pair", { body: { code: "ZZZZ-ZZZZ", public_key_jwk: { kty: "EC", crv: "P-256", x: "x", y: "y" }, label: "x" } });
  assert.equal(last.status, 429);
});

test("M12 limits: a device holds at most 8 WebSockets", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const device = await pairDevice(p, store(d));
  const open = [];
  for (let i = 0; i < 8; i += 1) open.push(await remoteSocket(p, device));
  const ticket = await ticketFor(p, device);
  assert.equal((await wsConnect(p, { ticket })).refused, 429);
  const listed = (await d.call("device.list", {})).body.devices[0];
  assert.equal(listed.connected, true);
  for (const ws of open) ws.close();
});

test("M12: the local endpoint still refuses role remote, even with a valid ticket-shaped token", opts, async (t) => {
  const d = await boot(t);
  const c = await ksp.KspClient.connect(socketPath(d.support));
  const hello = await c.hello({ token: d.token, role: "remote", capabilities: [] });
  assert.equal(hello.error?.code, "E_ROLE_FORBIDDEN");
  await c.closed;
});

test("KAI-161: operate phones read and update all CoreSettings and broadcast settings.changed; observe/respond stay read-only", opts, async (t) => {
  const d = await boot(t);
  await enable(d);
  const p = port(d);
  const seeded = await d.call("settings.update", {
    command_id: uuidv7(),
    changes: {
      "notify.imessage.to": "+15550100",
      "sessions.resume_after_restart": true,
      "appearance.theme": "dark",
      "appearance.background": { preset: "slate", custom: { dark: null, light: null } },
      "appearance.highlight": { preset: "purple", custom: null },
    },
  });
  assert.equal(seeded.ok, true, JSON.stringify(seeded.error));

  const operate = await remoteSocket(p, await pairDevice(p, store(d), { access: "operate" }));
  const observe = await remoteSocket(p, await pairDevice(p, store(d), { access: "observe" }));
  const respond = await remoteSocket(p, await pairDevice(p, store(d), { access: "respond" }));

  // Paired devices read all CoreSettings, including appearance.*, permissions.*, and notify.*.
  const read = await operate.request("settings.get", {});
  assert.equal(read.ok, true, JSON.stringify(read.error));
  assert.equal(read.body.settings["sessions.resume_after_restart"], true);
  assert.equal(read.body.settings["notify.imessage.to"], "+15550100");
  assert.equal(read.body.settings["permissions.claude"], "ask");
  assert.equal(read.body.settings["appearance.theme"], "dark");
  assert.deepEqual(read.body.settings["appearance.background"], { preset: "slate", custom: { dark: null, light: null } });
  assert.deepEqual(read.body.settings["appearance.highlight"], { preset: "purple", custom: null });

  // An operate phone can update any known CoreSettings key, and connected phones receive settings.changed live.
  const phoneChanged = observe.wait((e) => e.kind === "evt" && e.type === "settings.changed" && e.body.settings["appearance.theme"] === "light");
  const updated = await operate.request("settings.update", {
    command_id: uuidv7(),
    changes: {
      "sessions.resume_after_restart": false,
      "permissions.claude": "bypass",
      "capture.enabled": false,
      "appearance.theme": "light",
      "appearance.accent": "pastel",
    },
  });
  assert.equal(updated.ok, true, JSON.stringify(updated.error));
  assert.equal(updated.body.settings["sessions.resume_after_restart"], false);
  assert.equal(updated.body.settings["permissions.claude"], "bypass");
  assert.equal(updated.body.settings["capture.enabled"], false);
  assert.equal(updated.body.settings["appearance.theme"], "light");
  assert.equal(updated.body.settings["appearance.accent"], "pastel");
  const pushed = await phoneChanged;
  assert.equal(pushed.body.settings["appearance.accent"], "pastel");
  assert.equal(pushed.body.settings["permissions.claude"], "bypass");

  const mac = (await d.call("settings.get", {})).body.settings;
  assert.equal(mac["sessions.resume_after_restart"], false);
  assert.equal(mac["permissions.claude"], "bypass");
  assert.equal(mac["capture.enabled"], false);
  assert.equal(mac["appearance.theme"], "light");

  // Desktop updates also push settings.changed live to connected phones.
  const desktopChanged = operate.wait((e) => e.kind === "evt" && e.type === "settings.changed" && e.body.settings["appearance.opaque"] === true);
  assert.equal((await d.call("settings.update", { command_id: uuidv7(), changes: { "appearance.opaque": true } })).ok, true);
  assert.equal((await desktopChanged).body.settings["appearance.opaque"], true);

  // Unknown-only keys or invalid appearance values fail cleanly with E_INVALID_ARGUMENT (or E_SCHEMA).
  const badKey = await operate.request("settings.update", { command_id: uuidv7(), changes: { "made.up": true } });
  assert.equal(badKey.error?.code, "E_INVALID_ARGUMENT");

  // Observe and respond phones read all settings, but still cannot write any setting.
  for (const [access, phone] of [["observe", observe], ["respond", respond]]) {
    assert.equal((await phone.request("settings.get", {})).body.settings["appearance.theme"], "light", access);
    const refused = await phone.request("settings.update", { command_id: uuidv7(), changes: { "sessions.resume_after_restart": true } });
    assert.equal(refused.error.code, "E_ACCESS_LEVEL", access);
    assert.deepEqual(refused.error.details, { needed: "operate", access });
  }
  assert.equal((await d.call("settings.get", {})).body.settings["sessions.resume_after_restart"], false);

  // A project-scoped phone cannot call host-wide report.* RPCs.
  const scoped = await remoteSocket(p, await pairDevice(p, store(d), { access: "operate", project_scope: [uuidv7()] }));
  const scopedReport = await scoped.request("report.schedules", {});
  assert.equal(scopedReport.error?.code, "E_INVALID_ARGUMENT");
  scoped.close();
  observe.close();
  respond.close();
  operate.close();
});

test("a WebSocket whose peer ends its side closes at once, not at the ping timeout", async (t) => {
  const { WebSocketConnection } = await import("../dist/remote/websocket.js");
  const { connect, createServer } = await import("node:net");
  // Half open like the HTTP server's upgraded sockets; no ping falls within the test.
  const server = createServer({ allowHalfOpen: true });
  t.after(() => server.close());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const closed = new Promise((resolve) => server.on("connection", (socket) => {
    new WebSocketConnection(socket, { maxMessage: 1024, pingMs: 3_600_000, onMessage: () => {}, onClose: (code) => resolve(code) });
  }));
  connect(server.address().port, "127.0.0.1").end();
  assert.equal(await closed, 1006);
});
