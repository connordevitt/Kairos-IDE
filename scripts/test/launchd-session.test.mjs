// KAI-191: which launchd domain the two services live in. A desktop login is gui/<uid>; a Mac reached only
// over SSH has none, so its services are Background units in user/<uid>.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as launchd from "../service-manager/launchd.mjs";
import { LABELS, servicePlist } from "../service-units.mjs";

/** `domains`: what `launchctl print <domain>/502` answers, as an exit code. Anything else succeeds only once bootstrapped. */
function rig(t, domains) {
  const agentsDir = mkdtempSync(join(tmpdir(), "kai-launchd-"));
  t.after(() => rmSync(agentsDir, { recursive: true, force: true }));
  const calls = [], loaded = new Set();
  const launchctl = ([command, target, path]) => {
    calls.push([command, target].join(" "));
    if (command === "print") {
      const [domain, , label] = target.split("/");
      if (label === undefined) return { code: domains[domain], out: "" };
      return loaded.has(target) ? { code: 0, out: "\tpid = 7\n" } : { code: 113, out: "" };
    }
    if (command === "bootstrap") loaded.add(`${target}/${path.split("/").at(-1).replace(/\.plist$/, "")}`);
    if (command === "bootout") loaded.delete(target);
    return { code: 0, out: "" };
  };
  const ctx = { support: "/s", runtime: "/s/runtime/1", labels: LABELS, agentsDir, system: { uid: 502, launchctl, lint: () => ({ code: 0, out: "" }) } };
  return { ctx, domains, loaded, changes: () => calls.filter((c) => !c.startsWith("print")) };
}

test("without a desktop login both services run in the background domain, and kairosd is told", (t) => {
  const r = rig(t, { gui: 125, user: 0 });
  for (const unit of ["host", "coordinator"]) { launchd.install(unit, r.ctx); launchd.start(unit, r.ctx); launchd.kick(unit, r.ctx); }
  assert.deepEqual([...r.loaded], [`user/502/${LABELS.host}`, `user/502/${LABELS.coordinator}`]);
  assert.ok(r.changes().every((call) => call.includes("user/502")));
  const plist = readFileSync(launchd.file("coordinator", r.ctx), "utf8");
  assert.match(plist, /<key>LimitLoadToSessionType<\/key><string>Background<\/string>/);
  assert.match(plist, /<key>KAIROS_PTY_LAUNCHD_DOMAIN<\/key><string>user<\/string>/);

  // Somebody logs in at the screen later: an upgrade still finds, stops and replaces the same units.
  r.domains.gui = 0;
  assert.equal(launchd.status("coordinator", r.ctx).pid, 7);
  launchd.stop("coordinator", r.ctx);
  launchd.install("coordinator", r.ctx);
  launchd.start("coordinator", r.ctx);
  assert.deepEqual([...r.loaded].sort(), [`user/502/${LABELS.host}`, `user/502/${LABELS.coordinator}`].sort());
});

test("a desktop login keeps today's units, and a launchctl that cannot run never moves them", (t) => {
  for (const gui of [0, -1]) {
    const r = rig(t, { gui, user: 0 });
    launchd.install("coordinator", r.ctx);
    launchd.start("coordinator", r.ctx);
    assert.deepEqual([...r.loaded], [`gui/502/${LABELS.coordinator}`]);
    const plist = readFileSync(launchd.file("coordinator", r.ctx), "utf8");
    assert.equal(plist, servicePlist("coordinator", r.ctx.runtime, r.ctx.support, LABELS));
    assert.match(plist, /<string>Aqua<\/string>/);
    assert.doesNotMatch(plist, /LAUNCHD_DOMAIN/);
  }
  assert.throws(() => servicePlist("host", "/r", "/s", LABELS, { session: "LoginWindow" }), /Unknown launchd session/);
});

test("headless.json reaches Background units only, and a wrong file stops the install", (t) => {
  const environment = { HTTPS_PROXY: "http://10.0.0.1:8888", NO_PROXY: "localhost,127.0.0.1", KAIROS_MACOS_GIT: "/s/git/bin/git" };
  const write = (r, value) => { r.ctx.support = r.ctx.agentsDir; writeFileSync(join(r.ctx.support, "headless.json"), JSON.stringify({ environment: value })); };
  const node = rig(t, { gui: 125, user: 0 });
  write(node, environment);
  for (const unit of ["host", "coordinator"]) {
    const text = launchd.render(unit, node.ctx);
    for (const [name, value] of Object.entries(environment)) assert.ok(text.includes(`<key>${name}</key><string>${value}</string>`), `${unit} gets ${name}`);
  }
  const desktop = rig(t, { gui: 0, user: 0 });
  write(desktop, environment);
  assert.doesNotMatch(launchd.render("coordinator", desktop.ctx), /PROXY|MACOS_GIT/);
  for (const bad of [{ HTTPS_PROXY: "http://me:secret@10.0.0.1:8888" }, { DYLD_INSERT_LIBRARIES: "/x" }, { KAIROS_MACOS_GIT: "git" }, { PATH: 5 }]) {
    write(node, bad);
    assert.throws(() => launchd.render("host", node.ctx), /unusable/);
  }
});
