// kairos-services over a fake launchd and a fake CLI: no real LaunchAgent,
// label, or kairosd is touched (KAI-081).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compareVersions, labelsForLayout, layoutOf, Refusal, rtNamedBy, runtimeCli, services } from "../kairos-services.mjs";
import { defaultSupportFor, LABELS, labelsFor, servicePlist } from "../service-units.mjs";

const PREFIX = "io.github.haelyra.kairos.drill-test";

function rig(t, { version = "0.3.0+abc", sessions = [], kairosdUp = true, stuck = false, lingers = 0 } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kairos-services-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const support = join(root, "support");
  const layout = layoutOf(join(support, "runtime", version, "bin", "kairos-services.js"));
  mkdirSync(layout.rt, { recursive: true });
  const labels = labelsFor(PREFIX);
  const units = new Map();
  const calls = [];
  const leaving = new Map(); // label -> how many more reads launchd still shows the job after its bootout
  const fake = {
    sessions: [...sessions],
    kairosdUp,
    terminated: [],
  };
  const system = {
    uid: 501,
    launchctl(args) {
      calls.push(args.join(" "));
      const label = args[0] === "bootstrap" ? readFileSync(args[2], "utf8").match(/<key>Label<\/key><string>([^<]+)/)[1] : args[1]?.split("/").pop();
      const unit = units.get(label);
      const left = leaving.get(label) ?? 0;
      switch (args[0]) {
        case "print":
          if (left > 0) { leaving.set(label, left - 1); return { code: 0, out: "\tstate = SIGTERMed\n" }; }
          return unit ? { code: 0, out: unit.pid ? `\tpid = ${unit.pid}\n` : "\tstate = not running\n" } : { code: 113, out: "Could not find service" };
        case "bootstrap":
          if (left > 0) return { code: 5, out: "Bootstrap failed: 5: Input/output error" };
          units.set(label, { pid: label.endsWith(".kairosd") ? 4000 + units.size : null }); return { code: 0, out: "" };
        case "bootout": units.delete(label); leaving.set(label, lingers); return { code: 0, out: "" };
        case "kickstart": units.get(label).pid = 4999; return { code: 0, out: "" };
        default: throw new Error(`unexpected launchctl ${args[0]}`);
      }
    },
    lint: () => ({ code: 0, out: "OK" }),
    kairos(args) {
      if (!fake.kairosdUp) return { code: 5, out: "kairosd unreachable" };
      // As the CLI: a linked Mac's sessions are in the list too, marked with their host, unless --host this.
      if (args[1] === "list") {
        const own = args[args.indexOf("--host") + 1] === "this";
        return { code: 0, out: JSON.stringify({ sessions: fake.sessions.filter((s) => !own || !s.host), next_cursor: null }) };
      }
      if (args[1] === "terminate") {
        fake.terminated.push(args[2]);
        if (stuck) return { code: 1, out: "terminate failed" };
        fake.sessions = fake.sessions.map((s) => (s.session_id === args[2] ? { ...s, state: "exited" } : s));
        return { code: 0, out: "{}" };
      }
      throw new Error(`unexpected kairos ${args.join(" ")}`);
    },
    commandLines: () => "",
  };
  const agentsDir = join(root, "LaunchAgents");
  const svc = services({ layout, labels, agentsDir, system, waitMs: 500, pollMs: 10 });
  const plist = (unit) => join(agentsDir, `${labels[unit]}.plist`);
  return { root, support, layout, labels, units, calls, fake, svc, plist, agentsDir };
}

test("it runs only from <support>/runtime/<version>/bin", () => {
  assert.equal(layoutOf("/s/runtime/0.3.0/bin/kairos-services.js").support, "/s");
  assert.throws(() => layoutOf("/repo/scripts/kairos-services.mjs"), Refusal);
  assert.throws(() => layoutOf("/s/runtime/.staging-x/bin/kairos-services.js"), Refusal);
});

test("the runtime CLI is bin/kairos on POSIX and the node entry on Windows", () => {
  const layout = layoutOf(join(tmpdir(), "support", "runtime", "1.0.0", "bin", "kairos-services.js"));
  const args = ["session", "list", "--all", "--json"];
  for (const platform of ["darwin", "linux"]) {
    assert.deepEqual(runtimeCli(layout, args, platform), { command: join(layout.rt, "bin", "kairos"), args });
  }
  assert.deepEqual(runtimeCli(layout, args, "win32"), {
    command: join(layout.rt, "node", "bin", "node.exe"),
    args: [join(layout.rt, "apps", "cli", "dist", "main.js"), ...args],
  });
});

test("a non-default support folder never gets the user's real labels", () => {
  const layout = layoutOf("/scratch/support/runtime/1/bin/kairos-services.js");
  assert.throws(() => labelsForLayout(layout, {}, "/Users/u"), /set KAIROS_SERVICE_LABEL_PREFIX/);
  assert.deepEqual(labelsForLayout(layout, { KAIROS_SERVICE_LABEL_PREFIX: PREFIX }, "/Users/u"), labelsFor(PREFIX));
  assert.throws(() => labelsForLayout(layout, { KAIROS_SERVICE_LABEL_PREFIX: "io.github.haelyra.kairos" }, "/Users/u"), Refusal);
  const standard = process.platform === "darwin" ? "/Users/u/Library/Application Support/Kairos" : defaultSupportFor(process.platform, process.env, "/Users/u");
  const real = layoutOf(join(standard, "runtime/1/bin/kairos-services.js"));
  assert.deepEqual(labelsForLayout(real, {}, "/Users/u"), LABELS);
});

test("ensure writes the install-cli plists once, bootstraps both, and never rewrites an existing unit", (t) => {
  const r = rig(t);
  const first = r.svc.ensure();
  assert.deepEqual(first.actions, { host: "wrote plist, bootstrapped", coordinator: "wrote plist, bootstrapped" });
  assert.equal(readFileSync(r.plist("coordinator"), "utf8"), servicePlist("coordinator", r.layout.rt, r.support, r.labels));
  assert.equal(readFileSync(r.plist("host"), "utf8"), servicePlist("host", r.layout.rt, r.support, r.labels));
  assert.ok(existsSync(r.layout.run) && existsSync(r.layout.logs));
  writeFileSync(r.plist("coordinator"), servicePlist("coordinator", "/other/runtime/9", r.support, r.labels));
  r.units.get(r.labels.coordinator).pid = null;
  const second = r.svc.ensure();
  assert.deepEqual(second.actions, { host: "unchanged", coordinator: "kickstarted" });
  assert.equal(rtNamedBy(readFileSync(r.plist("coordinator"), "utf8")), "/other/runtime/9", "ensure left the existing unit alone");
});

test("activation restarts only kairosd and defers the host while it runs (U4, U5)", async (t) => {
  const r = rig(t);
  r.svc.ensure();
  r.units.get(r.labels.host).pid = 7777;
  const result = await r.svc.activate();
  assert.match(result.host, /^deferred: host pid 7777/);
  assert.equal(r.units.get(r.labels.host).pid, 7777);
  assert.ok(!r.calls.includes(`bootout gui/501/${r.labels.host}`));
  assert.ok(r.calls.includes(`bootout gui/501/${r.labels.coordinator}`));
  r.units.get(r.labels.host).pid = null;
  assert.equal((await r.svc.activate()).host, "rewritten");
});

test("activation waits until launchd has dropped the old job, so kairosd is not left stopped (KAI-191)", async (t) => {
  const r = rig(t, { lingers: 3 });
  r.svc.ensure();
  const result = await r.svc.activate();
  assert.equal(result.coordinator, "rewritten and restarted");
  assert.ok(r.units.get(r.labels.coordinator)?.pid, "kairosd runs again");
  assert.ok(r.units.has(r.labels.host));
});

test("remove refuses with a live session and changes nothing; --drain ends it, then removes both units", async (t) => {
  const r = rig(t, { sessions: [{ session_id: "s1", state: "running" }, { session_id: "s0", state: "exited" }] });
  r.svc.ensure();
  const before = [...r.calls];
  const refused = await r.svc.remove();
  assert.equal(refused.refused, true);
  assert.match(refused.reason, /1 live session/);
  assert.deepEqual(r.calls.filter((c) => !c.startsWith("print")), before.filter((c) => !c.startsWith("print")), "a refusal sends no mutating launchctl call");
  assert.ok(existsSync(r.plist("coordinator")) && existsSync(r.plist("host")));
  const removed = await r.svc.remove({ drain: true });
  assert.equal(removed.refused, false);
  assert.deepEqual(r.fake.terminated, ["s1"]);
  assert.ok(!existsSync(r.plist("coordinator")) && !existsSync(r.plist("host")));
  assert.equal(r.units.size, 0);
  assert.equal(removed.kept, r.support);
});

test("KAI-191: another Mac's live sessions neither stop a remove nor are ended by --drain", async (t) => {
  const theirs = { session_id: "m1", state: "waiting_input", host: { host_id: "01a267a3-0000-7000-8000-000000000001", label: "Laptop" } };
  const alone = rig(t, { sessions: [theirs, { session_id: "s0", state: "exited" }] });
  alone.svc.ensure();
  assert.equal((await alone.svc.remove()).refused, false);
  const both = rig(t, { sessions: [theirs, { session_id: "s1", state: "running" }] });
  both.svc.ensure();
  assert.match((await both.svc.remove()).reason, /1 live session/);
  assert.equal((await both.svc.remove({ drain: true })).refused, false);
  assert.deepEqual(both.fake.terminated, ["s1"]);
});

test("remove refuses when kairosd is down but a host still runs", async (t) => {
  const r = rig(t);
  r.svc.ensure();
  r.units.get(r.labels.host).pid = 8888;
  r.fake.kairosdUp = false;
  const result = await r.svc.remove({ drain: true });
  assert.equal(result.refused, true);
  assert.match(result.reason, /host pid 8888/);
  assert.ok(existsSync(r.plist("host")));
});

test("a drain that does not finish removes no unit", async (t) => {
  const r = rig(t, { sessions: [{ session_id: "s1", state: "unmanaged" }], stuck: true });
  r.svc.ensure();
  await assert.rejects(r.svc.remove({ drain: true }), /still live/);
  assert.ok(existsSync(r.plist("coordinator")) && existsSync(r.plist("host")));
  assert.equal(r.units.size, 2);
});

test("gc keeps the two newest app runtimes, named ones, and every CLI runtime (U6)", (t) => {
  const r = rig(t, { version: "0.10.0+c" });
  for (const v of ["0.2.0+a", "0.9.0+b", "0.10.0+c", `cli-${"a".repeat(40)}`, ".staging-x"]) mkdirSync(join(r.layout.runtimeDir, v), { recursive: true });
  const { decisions } = r.svc.gc();
  assert.equal(decisions["0.2.0+a"], "deleted");
  assert.match(decisions["0.9.0+b"], /two newest/);
  assert.match(decisions["0.10.0+c"], /two newest/);
  assert.match(decisions[`cli-${"a".repeat(40)}`], /CLI-installed/);
  assert.equal(decisions[".staging-x"], undefined);
  assert.ok(existsSync(join(r.layout.runtimeDir, ".staging-x")));
});

test("versions sort numerically and the plist runtime reads back for both units", () => {
  assert.deepEqual(["0.10.0+x", "0.9.0+y", "0.3.1+a"].sort(compareVersions), ["0.3.1+a", "0.9.0+y", "0.10.0+x"]);
  const rt = "/a & <b>/runtime/0.3.0+abc";
  assert.equal(rtNamedBy(servicePlist("coordinator", rt, "/a & <b>")), rt);
  assert.equal(rtNamedBy(servicePlist("host", rt, "/a & <b>")), rt);
  // KAI-113: install-cli's units run stable programs from <support>/exec.
  assert.equal(rtNamedBy(servicePlist("coordinator", rt, "/a & <b>", LABELS, { stable: true })), rt);
  assert.equal(rtNamedBy(servicePlist("host", rt, "/a & <b>", LABELS, { stable: true })), rt);
});
