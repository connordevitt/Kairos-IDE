// The per-OS service managers (KAI-240). systemd runs over a fake systemctl, and the
// plain-process manager runs real short-lived processes on Linux only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkoutSource, parseArgs, reportStageFailure } from "../install-cli.mjs";
import { layoutOf, services } from "../kairos-services.mjs";
import { managerFor, selectManager } from "../service-manager/index.mjs";
import * as processes from "../service-manager/process.mjs";
import * as systemd from "../service-manager/systemd.mjs";
import { defaultSupportFor, LABELS, labelsFor, socketDirectory } from "../service-units.mjs";

const HOME = "/home/u", SUPPORT = `${HOME}/.local/share/kairos`;
const context = (over = {}) => ({ support: SUPPORT, runtime: `${SUPPORT}/runtime/cli-1`, labels: LABELS, home: HOME, env: {}, ...over });

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-manager-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A systemd that knows the units on disk, what is enabled, and what runs. */
function fakeSystemd(unitsDir) {
  const enabled = new Set(), running = new Map(), limited = new Set(), calls = [];
  const systemctl = (args) => {
    calls.push(args.join(" "));
    const name = args.findLast((arg) => arg.endsWith(".service"));
    if (limited.has(name) && (args[0] === "start" || args.includes("--now"))) return { code: 1, out: "Start request repeated too quickly." };
    switch (args[0]) {
      case "reset-failed": limited.delete(name); return { code: 0, out: "" };
      case "show-environment": case "daemon-reload": return { code: 0, out: "" };
      case "show": return { code: 0, out: `MainPID=${running.get(name) ?? 0}\nLoadState=${existsSync(join(unitsDir, name)) ? "loaded" : "not-found"}\nActiveState=${running.has(name) ? "active" : "inactive"}\nUnitFileState=${enabled.has(name) ? "enabled" : ""}` };
      case "enable": enabled.add(name); running.set(name, 4000); return { code: 0, out: "" };
      case "start": running.set(name, running.get(name) ?? 4001); return { code: 0, out: "" };
      case "stop": running.delete(name); return { code: 0, out: "" };
      case "disable": enabled.delete(name); return { code: 0, out: "" };
      default: throw new Error(`unexpected systemctl ${args[0]}`);
    }
  };
  return { systemctl, enabled, running, limited, calls };
}

test("every manager module exports the whole interface", async () => {
  for (const platform of ["darwin", "linux", "win32", "process"]) {
    const manager = await managerFor(platform);
    for (const name of ["render", "file", "install", "start", "kick", "stop", "status", "remove", "runtimeOf", "available"]) assert.equal(typeof manager[name], "function", `${platform}.${name}`);
  }
  await assert.rejects(managerFor("plan9"), /no service manager for plan9/);
});

test("Linux without a systemd user session falls back to plain processes and says why", async () => {
  const down = { systemctl: () => ({ code: 1, out: "Failed to connect to bus: No medium found" }) };
  const { manager, reason } = await selectManager(context({ system: down }), "linux");
  assert.equal(manager.name, "process");
  assert.match(reason, /No medium found/);
  const up = await selectManager(context({ system: { systemctl: () => ({ code: 0, out: "" }) } }), "linux");
  assert.deepEqual([up.manager.name, up.reason], ["systemd", null]);
});

test("systemd units listen where a CLI without flags looks, and only kairosd is enabled", () => {
  const host = systemd.render("host", context()), coordinator = systemd.render("coordinator", context());
  assert.match(host, /"--endpoint" "%t\/kairos\/pty\.sock"/);
  assert.match(host, /^Restart=no$/m);
  for (const unit of [host, coordinator]) assert.match(unit, /^\[Service\]\n(?:(?!\[).*\n)*OOMPolicy=continue$/m, "one agent killed for memory must not end the others");
  assert.doesNotMatch(host, /\[Install\]/);
  assert.match(coordinator, /^Restart=on-failure$/m);
  // From the source, since this test also runs before anything is built.
  const code = (name) => new RegExp(`\\b${name}: (\\d+)`).exec(readFileSync(new URL("../../services/kairosd/src/files.ts", import.meta.url), "utf8"))[1];
  // Where systemd reads them: the limit in [Unit], the exit codes in [Service].
  assert.match(coordinator.split("[Service]")[0], /^StartLimitIntervalSec=60\nStartLimitBurst=5$/m);
  assert.match(coordinator.split("[Service]")[1], new RegExp(`^RestartPreventExitStatus=${code("alreadyRunning")} ${code("endpointUnsafe")} ${code("dataError")}$`, "m"));
  assert.doesNotMatch(host, /StartLimit|RestartPrevent/);
  assert.match(coordinator, /^KillMode=process$/m, "QChat turns outlive a kairosd restart");
  assert.match(coordinator, /^WantedBy=default\.target$/m);
  assert.ok(coordinator.includes(String.raw`Environment="KAIROS_PTY_START_COMMAND=[\"systemctl\",\"--user\",\"start\",\"kairos-pty.service\"]"`));
  assert.doesNotMatch(coordinator, /XDG_DATA_HOME/);
  const moved = { support: "/d/kairos", env: { XDG_DATA_HOME: "/d" } };
  assert.match(systemd.render("coordinator", context(moved)), /^Environment="XDG_DATA_HOME=\/d"\nRestart=/m);
  assert.match(systemd.render("host", context(moved)), /%t\/kairos\/pty\.sock/);
  const other = systemd.render("host", context({ support: "/srv/drill", labels: labelsFor("x.drill") }));
  assert.match(other, /"--endpoint" "\/srv\/drill\/run\/pty\.sock"/);
  assert.ok(systemd.render("coordinator", context({ labels: labelsFor("x.drill") })).includes("x.drill.kairos-pty.service"));
});

test("systemd escapes a path with its special characters, and the runtime reads back", () => {
  const runtime = "/home/a %h $HOME \"q\"/runtime/cli-1";
  for (const unit of ["host", "coordinator"]) {
    const text = systemd.render(unit, context({ runtime }));
    assert.match(text, /a %%h \$\$HOME \\"q\\"\/runtime/);
    assert.equal(systemd.runtimeOf(text), runtime);
  }
  assert.equal(systemd.runtimeOf("[Service]\n"), null);
});

test("kairos-services runs its commands over systemd", async (t) => {
  const root = temp(t), unitsDir = join(root, "units"), support = join(root, "support");
  const layout = layoutOf(join(support, "runtime", "1.0.0", "bin", "kairos-services.js"));
  mkdirSync(layout.rt, { recursive: true });
  const fake = fakeSystemd(unitsDir);
  const manager = { ...systemd, file: (unit, ctx) => systemd.file(unit, { ...ctx, unitsDir }), install: (unit, ctx) => systemd.install(unit, { ...ctx, unitsDir }), stop: (unit, ctx) => systemd.stop(unit, { ...ctx, unitsDir }), remove: (unit, ctx) => systemd.remove(unit, { ...ctx, unitsDir }) };
  const system = { systemctl: fake.systemctl, kairos: () => ({ code: 0, out: '{"sessions":[]}' }), commandLines: () => "" };
  const svc = services({ layout, labels: LABELS, system, manager });
  assert.deepEqual(svc.ensure().actions, { host: "wrote unit", coordinator: "wrote unit, bootstrapped" });
  assert.deepEqual([...fake.enabled], ["kairosd.service"]);
  assert.deepEqual([...fake.running.keys()], ["kairosd.service"], "kairosd starts the host itself, on demand");
  assert.deepEqual(svc.ensure().actions, { host: "unchanged", coordinator: "unchanged" });
  fake.running.delete("kairosd.service");
  fake.limited.add("kairosd.service");
  assert.equal(svc.ensure().actions.coordinator, "kickstarted", "after systemd gave up on it");
  assert.equal(svc.status().units.coordinator.rt, layout.rt);
  fake.running.set("kairos-pty.service", 7777);
  fake.limited.add("kairosd.service"); // A new install must also start it.
  assert.match((await svc.activate()).host, /^deferred: host pid 7777/);
  assert.ok(!fake.calls.includes("stop kairos-pty.service"));
  assert.equal((await svc.remove()).refused, false);
  assert.equal(fake.running.size + fake.enabled.size, 0);
  assert.ok(!existsSync(join(unitsDir, "kairosd.service")) && !existsSync(join(unitsDir, "kairos-pty.service")));
});

test("sockets follow the runtime directory only for the user's own support folder", () => {
  assert.equal(defaultSupportFor("linux", {}, HOME), SUPPORT);
  assert.equal(defaultSupportFor("linux", { XDG_DATA_HOME: "/d" }, HOME), "/d/kairos");
  assert.equal(socketDirectory(SUPPORT, { XDG_RUNTIME_DIR: "/run/user/7" }, HOME), "/run/user/7/kairos");
  assert.equal(socketDirectory("/srv/drill", { XDG_RUNTIME_DIR: "/run/user/7" }, HOME), "/srv/drill/run");
});

test("a plain process starts once, is recognised by pid and start time, and stops", { skip: process.platform !== "linux" && "reads /proc" }, (t) => {
  const support = temp(t), ctx = context({ support, home: undefined, env: { PATH: process.env.PATH } });
  processes.install("coordinator", ctx, JSON.stringify({ args: [process.execPath, "-e", "setInterval(() => {}, 1000)"], env: {}, log: join(support, "logs", "x.log") }));
  t.after(() => processes.stop("coordinator", ctx));
  processes.start("coordinator", ctx);
  const { pid } = processes.status("coordinator", ctx);
  assert.ok(pid > 0);
  processes.kick("coordinator", ctx);
  assert.equal(processes.status("coordinator", ctx).pid, pid);
  const pidFile = join(support, "run", "kairosd.service.pid"), saved = readFileSync(pidFile, "utf8");
  writeFileSync(pidFile, JSON.stringify({ pid, start: "1" }));
  assert.equal(processes.status("coordinator", ctx).pid, null, "a reused pid is not the service");
  writeFileSync(pidFile, saved);
  processes.stop("coordinator", ctx);
  assert.equal(processes.status("coordinator", ctx).pid, null);
});

test("--from-checkout takes any branch and refuses only uncommitted tracked changes", (t) => {
  assert.equal(parseArgs(["--from-checkout"]).fromCheckout, true);
  assert.throws(() => parseArgs(["--from-checkout", "--commit", "a".repeat(40)]), /not both/);
  const root = temp(t), replies = { "rev-parse HEAD": "c".repeat(40), "status --porcelain --untracked-files=no": "" };
  const execute = (command, args) => replies[args.slice(2).join(" ")];
  assert.equal(checkoutSource(root, execute).commit, "c".repeat(40));
  replies["status --porcelain --untracked-files=no"] = " M README.md";
  assert.throws(() => checkoutSource(root, execute), /Commit or undo your changes/);
});

test("a failed step reaches the failure reporter with its stage, and a source without one is fine", async (t) => {
  const root = temp(t);
  assert.equal(await reportStageFailure(Object.assign(new Error("x"), { stage: "install-build" }), root), null);
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "scripts", "report-failure.mjs"), 'import { readFileSync } from "node:fs";\nexport const reportFailure = async (o) => ({ ...o, log: readFileSync(o.log, "utf8") });\n');
  const sent = await reportStageFailure(Object.assign(new Error("boom"), { stage: "install-build", status: 2 }), root);
  assert.deepEqual(sent, { stage: "install-build", exitCode: 2, log: "boom\n" });
});
