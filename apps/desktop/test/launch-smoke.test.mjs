// The launch smoke's pure parts (KAI-079, WP14). The smoke itself launches the
// probe app and a throwaway kairosd; it runs in ci:quick's desktop step.
import assert from "node:assert/strict";
import { test } from "node:test";
import { binaryFromCargo, checkReport, parseArgs, plist, VISIBLE_BY_MS, workspaceClosure } from "../scripts/launch-smoke.mjs";

const passing = () => ({
  page: { step: "page", origin: "tauri://localhost", cspBlocksEval: true, tauriGlobalAbsent: true, nodeGlobalsAbsent: true },
  security_report: { step: "security_report", ok: true, value: { webview: "workbench", window: "workbench", webviewPlugins: [], csp: "default-src 'none'; script-src 'self'", sandboxDisabled: false, permissions: ["allow-daemon-status"] } },
  ungranted_plugin: { step: "ungranted_plugin", ok: false, error: "app.version not allowed" },
  daemon_status: { step: "daemon_status", ok: true, value: { state: "absent" } },
  daemon_ensure_started: { step: "daemon_ensure_started", ok: true, value: { state: "recovering", startedBy: "launchd", hello: { protocol: { major: 1, minor: 0 }, daemon_epoch: "e1" } } },
  security_report_final: { step: "security_report_final", ok: true, value: { firstPaintMs: 731 } },
  done: { step: "done" },
  second_window_closed: { step: "second_window_closed", open: ["workbench"], front: "workbench" },
  new_window_menu: { step: "new_window_menu", item: { menu: "File", index: 0, key: "n" }, shown: true, front: "workbench-2" },
  second_window: { step: "second_window", label: "workbench-2", statusBar: "Coordinator ready · 0 open tasks · live", security: { ok: true, value: { webview: "workbench-2", window: "workbench-2" } }, ungranted: { ok: false }, daemon: { ok: true, value: { state: "ready", hello: { daemon_epoch: "e1" } } } },
});

test("a complete, healthy launch report passes", () => {
  assert.deepEqual(checkReport(passing()), []);
});

test("each baseline breach is reported", () => {
  const cases = [
    [(s) => (s.page.origin = "http://localhost:5173"), /origin/],
    [(s) => (s.page.cspBlocksEval = false), /eval/],
    [(s) => (s.page.tauriGlobalAbsent = false), /__TAURI__/],
    [(s) => (s.ungranted_plugin.ok = true), /ungranted plugin/],
    [(s) => s.security_report.value.permissions.push("allow-probe-report"), /grants probe_report/],
    [(s) => (s.daemon_ensure_started.value.startedBy = "already-running"), /not launchd/],
    [(s) => (s.daemon_ensure_started.value.state = "failed"), /daemon_ensure_started/],
    [(s) => (s.security_report_final.value.firstPaintMs = null), /window_ready/],
    [(s) => (s.security_report_final.value.firstPaintMs = VISIBLE_BY_MS + 1), /became visible after/],
    [(s) => delete s.done, /done/],
    [(s) => (s.new_window_menu.item = { error: "no New Window item" }), /New Window/],
    [(s) => (s.new_window_menu.shown = false), /never showed/],
    [(s) => delete s.second_window, /did not load its tasks/],
    [(s) => (s.second_window_closed = { open: [], front: null }), /leave just the first/],
    [(s) => (s.second_window.ungranted.ok = true), /in the second window/],
    [(s) => (s.second_window.daemon.value.hello.daemon_epoch = "e2"), /another kairosd/],
  ];
  for (const [breach, message] of cases) {
    const steps = passing();
    breach(steps);
    const failures = checkReport(steps);
    assert.ok(failures.some((line) => message.test(line)), `${message}: ${JSON.stringify(failures)}`);
  }
});

test("the visibility line is the C12 budget times the 2x band, never tighter", () => {
  assert.equal(VISIBLE_BY_MS, 6000);
  const steps = passing();
  steps.security_report_final.value.firstPaintMs = VISIBLE_BY_MS;
  assert.deepEqual(checkReport(steps), []);
});

test("arguments need exactly one of --build and --binary", () => {
  assert.equal(parseArgs(["--build"]).build, true);
  assert.match(parseArgs(["--binary", "/tmp/k"]).binary, /\/tmp\/k$/);
  assert.throws(() => parseArgs([]), /exactly one/);
  assert.throws(() => parseArgs(["--build", "--binary", "/tmp/k"]), /exactly one/);
  assert.throws(() => parseArgs(["--nope"]), /Unknown/);
});

test("the throwaway unit serves the smoke's support folder under its own label", () => {
  const text = plist("io.github.haelyra.kairos.kairosd.smoke-1", "/n/node", "/k/main.js", "/tmp/kls-a&b");
  assert.match(text, /<key>Label<\/key><string>io\.github\.haelyra\.kairos\.kairosd\.smoke-1<\/string>/);
  assert.match(text, /<string>--support<\/string><string>\/tmp\/kls-a&amp;b<\/string>/);
});

test("the probe binary is the one bin artifact cargo reports", () => {
  const line = (name, kind, executable) => JSON.stringify({ reason: "compiler-artifact", target: { name, kind: [kind] }, executable });
  const output = [line("kairos_desktop", "lib", null), line("kairos-desktop", "bin", "/t/debug/kairos-desktop"), "Compiling x"].join("\n");
  assert.equal(binaryFromCargo(output), "/t/debug/kairos-desktop");
  assert.throws(() => binaryFromCargo(""), /0 kairos-desktop executables/);
});

test("the build covers the renderer's and kairosd's workspace dependencies", () => {
  const dirs = workspaceClosure(["@kairos/desktop", "@kairos/kairosd"]);
  for (const dir of ["apps/desktop", "services/kairosd", "packages/terminal-state", "packages/ksp"]) assert.ok(dirs.includes(dir), `${dir} missing from ${dirs}`);
});
