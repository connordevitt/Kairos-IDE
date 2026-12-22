import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { drainInstall, EXIT, rolloutConnectedPeers } from "../drain-install.mjs";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV, stdio: ["ignore", "pipe", "pipe"] }).trim();

/** An origin, a canonical clone on main, a support dir with a drain receipt at the base, and fake system calls. */
function world(t) {
  const root = mkdtempSync(join(tmpdir(), "drain-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git"), work = join(root, "work"), repo = join(root, "canonical"), support = join(root, "support"), home = join(root, "home"), runtime = join(root, "runtime-old");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, work);
  const commit = (path, message, trailer = null) => {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), `${Math.random()}\n`);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", message, ...(trailer ? ["--trailer", trailer] : []));
    git(work, "push", "-q", "origin", "HEAD:main");
    return git(work, "rev-parse", "HEAD");
  };
  const base = commit("README.md", "init");
  git(root, "clone", "-q", origin, repo);
  mkdirSync(join(support, "data"), { recursive: true });
  mkdirSync(join(runtime, "node/bin"), { recursive: true });
  writeFileSync(join(runtime, "node/bin/node"), "");
  writeFileSync(join(support, `cli-install-${base}-1000.json`), JSON.stringify({ status: "installed" }));
  const sys = { live: [], calls: [], installCli: 0, switched: false };
  const io = {
    log: () => {},
    now: () => Date.now(),
    sleep: async () => {},
    run(command, args) {
      sys.calls.push([command.split("/").pop(), ...args].join(" "));
      if (args[0] === "scripts/install-cli.mjs") {
        const sha = args[2];
        if (sys.installCli === 0) writeFileSync(join(support, `cli-install-${sha}-${Date.now()}.json`), JSON.stringify({ status: "installed" }));
        return { code: sys.installCli, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
    git(dir, args) { const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV }); return { code: r.status, stdout: r.stdout, stderr: r.stderr }; },
    loaded: (label) => !sys.calls.includes(`bootout ${label}`) || sys.calls.includes(`bootstrap ${label}`),
    async bootout(label) { sys.calls.push(`bootout ${label}`); return true; },
    bootstrap(plist) { sys.calls.push(`bootstrap ${plist.split("/").pop().replace(/\.plist$/, "")}`); return 0; },
    sqlite(_db, sql) {
      if (sql.startsWith(".backup")) { sys.calls.push("backup"); writeFileSync(/'(.*)'/.exec(sql)[1], "copy"); return { code: 0, stdout: "", stderr: "" }; }
      if (sql.includes("id||' '||epoch")) return { code: 0, stdout: sys.live.map((s) => `${s} 1\n`).join(""), stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    quitApp() { sys.calls.push("quit app"); },
    appRunning: () => false,
    killApp() {},
    coordinatorRuntime: () => (sys.switched ? join(support, "runtime", "new") : runtime),
    kspCall(_rt, type) { sys.calls.push(type); sys.live = sys.live.filter((s) => s.startsWith("stuck")); return { code: 0, output: "{}" }; },
  };
  const options = { repo, support, home, state: join(root, "state"), expected: null, dryRun: false };
  const receipt = () => JSON.parse(readFileSync(join(options.state, "receipt.json"), "utf8"));
  return { commit, base, repo, support, sys, io, options, receipt };
}

test("a drain installs origin/main after the pause and lists the drain commits it carried in", async (t) => {
  const w = world(t);
  const migration = w.commit("migrations/kairos/0026.sql", "feat: table (KAI-9)", "Install-Tier: drain");
  w.commit("services/kairosd/src/a.ts", "feat: kairosd");
  const late = w.commit("docs/x.md", "docs after the request (KAI-10)");
  w.sys.live = ["shell-1"];
  const code = await drainInstall({ ...w.options, expected: migration }, w.io);
  assert.equal(code, EXIT.ok);
  const order = ["quit app", "session.suspend_for_restart", "bootout io.github.haelyra.kairos.kairosd", "bootout io.github.haelyra.kairos.kairos-pty"].map((c) => w.sys.calls.indexOf(c));
  assert.deepEqual(order, [...order].sort((a, b) => a - b), "the app quits and sessions close before kairosd, which stops before the host");
  assert.ok(order[0] >= 0);
  assert.ok(w.sys.calls.includes(`node scripts/install-cli.mjs --commit ${late}`));
  assert.equal(git(w.repo, "rev-parse", "HEAD"), late);
  const receipt = w.receipt();
  assert.equal(receipt.status, "installed");
  assert.equal(receipt.cutoff, late);
  assert.equal(receipt.previous_drain, w.base);
  assert.deepEqual(receipt.drained.map((c) => [c.sha, c.tasks]), [[migration, ["KAI-9"]]]);
  assert.deepEqual(receipt.arrived_after_request.map((c) => c.sha).slice(-1), [late]);
  assert.ok(readdirSync(w.support).some((name) => name.startsWith(`drain-${late}-`)));
  assert.equal(w.sys.calls.filter((c) => c === "backup").length, 2);
  assert.deepEqual(readdirSync(w.options.state).filter((name) => name.endsWith(".db")), [], "KAI-317: a good install keeps no database copy");
});

test("a session that will not close stops the drain before any service stops", async (t) => {
  const w = world(t);
  w.commit("migrations/kairos/0026.sql", "m", "Install-Tier: drain");
  w.sys.live = ["stuck-1"];
  assert.equal(await drainInstall(w.options, w.io), EXIT.live);
  assert.ok(!w.sys.calls.some((c) => c.startsWith("bootout")));
  assert.ok(w.sys.calls.includes("kairos session terminate stuck-1 --epoch 1 --grace-ms 5000"));
  assert.equal(w.receipt().status, "failed");
});

test("an install-cli failure before the runtime switch brings the old services back", async (t) => {
  const w = world(t);
  w.commit("services/kairos-pty/rust/src/a.rs", "host", "Install-Tier: drain");
  w.sys.installCli = 1;
  assert.equal(await drainInstall(w.options, w.io), EXIT.restored);
  assert.ok(w.sys.calls.includes("bootstrap io.github.haelyra.kairos.kairos-pty"));
  assert.ok(w.sys.calls.includes("bootstrap io.github.haelyra.kairos.kairosd"));
  assert.equal(w.receipt().exit, EXIT.restored);
  assert.deepEqual(readdirSync(w.options.state).filter((name) => name.endsWith(".db")).sort(), ["kairos-before.db", "kairos-stopped.db"], "a failed one keeps both");
});

test("guards refuse before anything stops; a dry run stops nothing", async (t) => {
  const w = world(t);
  writeFileSync(join(w.repo, "stray.txt"), "x");
  assert.equal(await drainInstall(w.options, w.io), EXIT.dirty);
  rmSync(join(w.repo, "stray.txt"));
  assert.equal(await drainInstall({ ...w.options, dryRun: true }, w.io), EXIT.ok);
  assert.deepEqual(w.sys.calls.filter((c) => /bootout|quit|backup|suspend/.test(c)), []);
});

test("KAI-343: rolloutConnectedPeers skips when auto_update_peers is off and triggers drain for online owed peers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rollout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "node/bin"), { recursive: true });
  writeFileSync(join(root, "node/bin/node"), "");
  const cutoff = "a".repeat(40);
  const peerCalls = [];
  const makeIo = (autoUpdate) => ({
    kspCall(_rt, type, body) {
      if (type === "peer.list") return { code: 0, output: JSON.stringify({ ok: true, body: { sync: { auto_update_peers: autoUpdate } } }) };
      if (type === "sync.status") {
        return { code: 0, output: JSON.stringify({ ok: true, body: { peers: [
          { host_id: "h-owed", label: "Mini", online: true },
          { host_id: "h-ok", label: "Air", online: true },
          { host_id: "h-off", label: "Studio", online: false },
        ] } }) };
      }
      if (type === "owner.request") {
        peerCalls.push({ host_id: body.host_id, type: body.type, expected: body.body?.expected });
        if (body.type === "install.status") {
          const owed = body.host_id === "h-owed";
          return { code: 0, output: JSON.stringify({ ok: true, body: { available: true, drain_owed: owed, target: cutoff, job: { running: false } } }) };
        }
        return { code: 0, output: JSON.stringify({ ok: true, body: { started: true, message: "started" } }) };
      }
      return { code: 1, output: "{}" };
    },
  });
  const skipped = await rolloutConnectedPeers({ io: makeIo(false), runtime: root, cutoff, log: () => {} });
  assert.deepEqual(skipped, []);
  assert.deepEqual(peerCalls, []);
  const ran = await rolloutConnectedPeers({ io: makeIo(true), runtime: root, cutoff, log: () => {} });
  assert.deepEqual(ran.map((r) => [r.host_id, r.status]), [["h-owed", "started"], ["h-ok", "up_to_date"]]);
  assert.deepEqual(peerCalls.filter((c) => c.type === "install.drain"), [{ host_id: "h-owed", type: "install.drain", expected: cutoff }]);
});
