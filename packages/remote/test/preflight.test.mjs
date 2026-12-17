// Strategy sections 4.1 and 6.1, preflight: the nine checks in order, skipped after the first
// failure, and each failure's fix exactly as the section 6.1 table gives it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseServe, parseStatus, preflight } from "@kairos/remote";
import { APP, BREW, fixture } from "./helpers.mjs";
const THIS_HOST = process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "PC" : "computer";

const ORDER = ["tailscale_installed", "daemon_running", "logged_in", "node_online", "magicdns", "https_certs", "not_tagged", "port_available", "funnel_off"];
const status = (name) => parseStatus(fixture(name));
const serve = (name) => parseServe(fixture(name));
const OWN = "http://127.0.0.1:57840";

function run(overrides) {
  return preflight({ bin: BREW, status: status("status-running.json"), serve: [], httpsPort: 8443, ownTarget: null, ...overrides });
}

/** Asserts checks before `failing` are ok, `failing` fails with `fix`, and the rest are skipped. */
function expectFailure(checks, failing, fix) {
  assert.deepEqual(checks.map((c) => c.id), ORDER);
  const at = ORDER.indexOf(failing);
  checks.forEach((check, i) => {
    const want = i < at ? "ok" : i === at ? "fail" : "skipped";
    assert.equal(check.state, want, `${check.id} should be ${want}`);
    if (i !== at) assert.equal(check.fix, null);
    assert.ok(check.summary.length > 0);
  });
  assert.deepEqual(checks[at].fix === null ? null : { kind: checks[at].fix.kind, value: checks[at].fix.value }, fix);
  return checks[at];
}

test("all nine pass on the recorded Running Mac with nothing served", () => {
  const checks = run({});
  assert.deepEqual(checks.map((c) => [c.id, c.state]), ORDER.map((id) => [id, "ok"]));
  assert.ok(checks.every((c) => c.fix === null));
});

test("our own foreground route on the port still passes port_available", () => {
  const checks = run({ serve: serve("serve-foreground.json"), ownTarget: OWN });
  assert.ok(checks.every((c) => c.state === "ok"));
});

test("not installed", () => {
  expectFailure(run({ bin: null, status: null }), "tailscale_installed", { kind: "open_url", value: "https://tailscale.com/download/mac" });
});

test("daemon not running: open the app for app variants, brew services for Homebrew", () => {
  expectFailure(run({ bin: APP, status: null }), "daemon_running", { kind: "open_app", value: "io.tailscale.ipn.macsys" });
  expectFailure(run({ bin: { ...BREW, variant: "standalone-cli", path: "/usr/local/bin/tailscale" }, status: null }), "daemon_running", { kind: "open_app", value: "io.tailscale.ipn.macsys" });
  expectFailure(run({ status: null }), "daemon_running", { kind: "copy_command", value: "brew services start tailscale" });
});

test("NeedsLogin, Stopped, and NeedsMachineAuth fail logged_in", () => {
  expectFailure(run({ status: status("status-needs-login.json") }), "logged_in", { kind: "copy_command", value: "tailscale up" });
  expectFailure(run({ bin: APP, status: status("status-needs-login.json") }), "logged_in", { kind: "open_app", value: "io.tailscale.ipn.macsys" });
  const stopped = expectFailure(run({ status: status("status-stopped.json") }), "logged_in", { kind: "copy_command", value: "tailscale up" });
  assert.match(stopped.summary, /disconnected/);
  const approval = expectFailure(run({ status: status("status-needs-machine-auth.json") }), "logged_in", { kind: "copy_command", value: "tailscale up" });
  assert.match(approval.summary, /approval/);
});

test("node offline while Running has no fix", () => {
  const offline = { ...status("status-running.json"), online: false };
  const check = expectFailure(run({ status: offline }), "node_online", null);
  assert.equal(check.summary, `This ${THIS_HOST} is not connected to Tailscale`);
});

test("MagicDNS off and HTTPS off both point at the DNS admin page", () => {
  expectFailure(run({ status: status("status-magicdns-off.json") }), "magicdns", { kind: "open_url", value: "https://login.tailscale.com/admin/dns" });
  expectFailure(run({ status: status("status-https-off.json") }), "https_certs", { kind: "open_url", value: "https://login.tailscale.com/admin/dns" });
});

test("tagged", () => {
  expectFailure(run({ status: status("status-tagged.json") }), "not_tagged", { kind: "open_url", value: "https://login.tailscale.com/admin/machines" });
});

test("port conflict: another app's route, or a foreground route that is not ours", () => {
  expectFailure(run({ serve: serve("serve-port-conflict.json") }), "port_available", { kind: "action", value: "change_port" });
  expectFailure(run({ serve: serve("serve-foreground.json"), ownTarget: "http://127.0.0.1:1" }), "port_available", { kind: "action", value: "change_port" });
  // The same config leaves another port free.
  assert.ok(run({ serve: serve("serve-port-conflict.json"), httpsPort: 9443 }).every((c) => c.state === "ok"));
});

test("Funnel on our port gives the exact off command for that port", () => {
  expectFailure(run({ serve: serve("serve-funnel.json"), ownTarget: OWN }), "funnel_off", { kind: "copy_command", value: "tailscale funnel --https=8443 off" });
  // Funnel on a different port (443) does not block 8443 once our route is the only one there.
  assert.ok(run({ serve: serve("serve-funnel.json").filter((r) => r.httpsPort === 443), ownTarget: OWN }).every((c) => c.state === "ok"));
});

test("preflight is pure: the same input gives the same output and is not mutated", () => {
  const input = { bin: BREW, status: status("status-running.json"), serve: serve("serve-foreground.json"), httpsPort: 8443, ownTarget: OWN };
  const copy = structuredClone(input);
  assert.deepEqual(preflight(input), preflight(input));
  assert.deepEqual(input, copy);
});
