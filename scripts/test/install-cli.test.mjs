import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { activateUnits, waitUnloaded, assertManagedLink, assertNoLiveHost, InUse, openTasks, openTerminals, parseArgs, placeOf, probeHostEndpoint, probeProblem, readinessArgs, rustArtifact, verifySource, writeAtomic, terminalsInUse } from "../install-cli.mjs";
import { defaultSupportFor, LABELS } from "../service-units.mjs";

const COMMIT = "a".repeat(40);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-cli-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("installer refuses incomplete arguments and requires an exact reviewed commit", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  for (const args of [[], ["--commit", "HEAD"], ["--commit"], ["--force"], ["--bin-dir", "--commit", COMMIT]]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(["--commit", COMMIT]).commit, COMMIT);
});

test("source gate refuses dirty, unpublished, non-main and feature-worktree installations", (t) => {
  const root = temp(t);
  mkdirSync(join(root, ".git"));
  const replies = new Map([
    ["rev-parse --path-format=absolute --git-common-dir", join(root, ".git")],
    ["symbolic-ref --short HEAD", "main"], ["status --porcelain", ""],
    ["rev-parse HEAD", COMMIT], ["ls-remote --exit-code origin refs/heads/main", `${COMMIT}\trefs/heads/main`],
    ["rev-parse refs/remotes/origin/main", COMMIT],
  ]);
  const execute = (command, args) => { assert.equal(command, "git"); const value = replies.get(args.slice(2).join(" ")); assert.notEqual(value, undefined); return value; };
  assert.equal(verifySource(root, COMMIT, execute).remoteMain, COMMIT);
  for (const [key, bad] of [["status --porcelain", " M changed.ts"], ["symbolic-ref --short HEAD", "feature"], ["rev-parse HEAD", "b".repeat(40)], ["ls-remote --exit-code origin refs/heads/main", "b".repeat(40)], ["rev-parse refs/remotes/origin/main", "b".repeat(40)]]) {
    const old = replies.get(key); replies.set(key, bad);
    assert.throws(() => verifySource(root, COMMIT, execute)); replies.set(key, old);
  }
  const feature = join(root, "feature"); mkdirSync(feature);
  assert.throws(() => verifySource(feature, COMMIT, execute), /canonical checkout/);
});

test("activation never overwrites an unrelated executable or dangling foreign link", (t) => {
  const root = temp(t), command = join(root, "kairos"), support = join(root, "support");
  assert.doesNotThrow(() => assertManagedLink(command, support));
  writeFileSync(command, "user content");
  assert.throws(() => assertManagedLink(command, support), /unmanaged/);
  rmSync(command); symlinkSync("/missing/user-command", command);
  assert.throws(() => assertManagedLink(command, support), /another installation/);
  rmSync(command); symlinkSync(join(support, "runtime", "old", "bin", "kairos"), command);
  assert.doesNotThrow(() => assertManagedLink(command, support));
});

test("readiness pins both endpoint overrides and Cargo provenance uses the reported native artifact", () => {
  const args = readinessArgs("/intended/support");
  assert.equal(args[args.indexOf("--support") + 1], "/intended/support");
  assert.equal(args[args.indexOf("--socket") + 1], "/intended/support/run/ksp.sock");
  const artifact = { reason: "compiler-artifact", target: { name: "kairos-pty", kind: ["bin"] }, executable: "/build/aarch64-apple-darwin/release/kairos-pty" };
  const output = `${JSON.stringify({ reason: "build-finished", success: true })}\n${JSON.stringify(artifact)}\n`;
  assert.equal(rustArtifact(output, "/build"), artifact.executable);
  assert.throws(() => rustArtifact(output, "/other"), /outside/);
  assert.throws(() => rustArtifact("", "/build"), /exactly one/);
  assert.throws(() => rustArtifact(`${output}${JSON.stringify(artifact)}`, "/build"), /exactly one/);
});

test("activation restores previous services on each failure before new coordinator startup", async () => {
  for (const failure of ["stop-coordinator", "host-check", "stop-host", "write-host", "start-host", "write-coordinator"]) {
    const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true };
    let failed = false;
    const step = (name) => { if (!failed && name === failure) { failed = true; throw new Error(name); } };
    await assert.rejects(activateUnits({
      previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
      stop: (unit) => { step(`stop-${unit}`); loaded[unit] = false; },
      start: (unit) => { step(`start-${unit}`); loaded[unit] = true; },
      write: (unit, content = `new-${unit}`) => { step(`write-${unit}`); files[unit] = content; },
      remove: (unit) => { delete files[unit]; }, noLiveHost: () => step("host-check"),
    }), new RegExp(failure));
    assert.deepEqual(files, { host: "old-host", coordinator: "old-coordinator" }, failure);
    assert.deepEqual(loaded, { host: true, coordinator: true }, failure);
  }
});

test("stable programs move only while both units are stopped and come back on recovery (KAI-113)", async () => {
  for (const failure of [null, "stop-coordinator", "host-check", "stop-host", "exec", "write-host", "start-host", "write-coordinator"]) {
    const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true }, events = [];
    let failed = false, program = "old-program";
    const step = (name) => { events.push(name); if (!failed && name === failure) { failed = true; throw new Error(name); } };
    const run = activateUnits({
      previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
      stop: (unit) => { step(`stop-${unit}`); loaded[unit] = false; },
      start: (unit) => { step(`start-${unit}`); loaded[unit] = true; },
      write: (unit, content = `new-${unit}`) => { step(`write-${unit}`); files[unit] = content; },
      remove: (unit) => { delete files[unit]; }, noLiveHost: () => step("host-check"),
      exec: () => {
        assert.deepEqual(loaded, { host: false, coordinator: false }, "both units are stopped before a program moves");
        step("exec");
        program = "new-program";
        return { restore: () => { events.push("restore"); program = "old-program"; } };
      },
    });
    if (failure === null) {
      await run;
      assert.equal(program, "new-program");
      assert.deepEqual(events.slice(events.indexOf("stop-host")), ["stop-host", "exec", "write-host", "start-host", "write-coordinator", "start-coordinator"]);
      continue;
    }
    await assert.rejects(run, new RegExp(failure));
    assert.equal(program, "old-program", failure);
    assert.equal(events.includes("restore"), events.includes("exec") && failure !== "exec", `${failure}: restore runs exactly when a program moved`);
    assert.deepEqual(files, { host: "old-host", coordinator: "old-coordinator" }, failure);
    assert.deepEqual(loaded, { host: true, coordinator: true }, failure);
  }
});

test("a coordinator bootstrap failure never restarts an old binary after possible migration", async () => {
  const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true }, starts = [];
  await assert.rejects(activateUnits({
    previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
    stop: (unit) => { loaded[unit] = false; },
    start: (unit) => { starts.push(files[unit]); if (unit === "coordinator") throw new Error("bootstrap failed"); loaded[unit] = true; },
    write: (unit, content = `new-${unit}`) => { files[unit] = content; },
    remove: (unit) => { delete files[unit]; }, noLiveHost: () => {},
  }), /bootstrap failed/);
  assert.deepEqual(starts, ["new-host", "new-coordinator"]);
  assert.equal(files.coordinator, "new-coordinator");
});

test("failed atomic replacement preserves the old file and allows restoration immediately", (t) => {
  const root = temp(t), file = join(root, "unit.plist");
  writeFileSync(file, "old plist");
  assert.throws(() => writeAtomic(file, "new plist", 0o600, () => { throw new Error("rename failed"); }), /rename failed/);
  assert.equal(readFileSync(file, "utf8"), "old plist");
  assert.deepEqual(readdirSync(root), ["unit.plist"]);
  writeAtomic(file, "restored plist");
  assert.equal(readFileSync(file, "utf8"), "restored plist");
  assert.deepEqual(readdirSync(root), ["unit.plist"]);
});

test("a live direct host without a launchd PID refuses installation without sending protocol data", async (t) => {
  const support = temp(t), endpoint = join(support, "run/pty.sock");
  mkdirSync(dirname(endpoint));
  let received = 0;
  const peers = new Set();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on("data", (bytes) => { received += bytes.length; });
    socket.on("close", () => peers.delete(socket));
  });
  t.after(async () => {
    for (const socket of peers) socket.destroy();
    if (server.listening) await new Promise((resolveClose) => server.close(resolveClose));
  });
  assert.equal(await probeHostEndpoint(endpoint), false);
  await new Promise((resolveListen, reject) => { server.once("error", reject); server.listen(endpoint, resolveListen); });
  await assert.rejects(assertNoLiveHost(support, { pid: 0, loaded: false }), /direct or development PTY host/);
  assert.equal(received, 0);
  assert.equal(server.listening, true, "installer leaves the host running");
  for (const socket of peers) socket.destroy();
  await new Promise((resolveClose) => server.close(resolveClose));
  await assert.doesNotReject(assertNoLiveHost(support, { pid: 0, loaded: false }));
});

test("an update from a checkout replaces a host with no open terminal, and refuses one that has any (KAI-240)", async (t) => {
  const support = temp(t), host = { pid: 700, loaded: true };
  const ps = (...rows) => () => ["    1 /sbin/launchd", "  700 /rt/node/bin/node /rt/kairos-term/main.js", " 7001 /rt/kairos-pty/kairos-pty --kairos-session-keeper", ...rows].join("\n");
  const keeper = "  700 /rt/kairos-pty/kairos-pty --kairos-session-keeper";
  assert.equal(openTerminals(700, ps()), 0, "the host's helper and another host's terminal do not count");
  assert.equal(openTerminals(700, ps(keeper, keeper)), 2);
  assert.equal(openTerminals(700, () => { throw new Error("no ps"); }), null);

  const check = (terminals) => assertNoLiveHost(support, host, undefined, undefined, terminals);
  await assert.doesNotReject(check(() => 0));
  await assert.rejects(check(() => 1), /1 terminal is still open in Kairos, and it keeps running\. Close your agents/);
  await assert.rejects(assertNoLiveHost(support, host, undefined, undefined, () => 1, async () => ["KAI-7 Fix the menu"]), /\nIf it has already ended, /);
  await assert.rejects(assertNoLiveHost(support, host, undefined, undefined, () => 3, async (open) => [`KAI-7 Fix the menu (${open})`]),
    (error) => error instanceof InUse && error.exitCode === 4 && /^3 terminals are still open.*\n {2}KAI-7 Fix the menu \(3\)\nClose your agents.*\nIf one of them has already ended, .*`kairos session terminate <ID>` clears it\.$/.test(error.message));
  await assert.rejects(check(() => null), (error) => error instanceof InUse && /cannot tell whether agents are still open, so nothing was stopped/.test(error.message), "unknown counts as open");
  await assert.rejects(check(undefined), /approved drain/, "the reviewed-commit install still waits for a drain");

  const order = [];
  await activateUnits({ previous: { host: "h", coordinator: "c" }, wasLoaded: { host: true, coordinator: true }, state: () => ({ loaded: true }),
    stop: async (unit) => { order.push(`stop ${unit}`); }, start: (unit) => order.push(`start ${unit}`), write: (unit) => order.push(`write ${unit}`), remove: () => {},
    noLiveHost: async () => { order.push("count"); await check(() => 0); } });
  assert.deepEqual(order, ["stop coordinator", "count", "stop host", "write host", "start host", "write coordinator", "start coordinator"], "counted once no new terminal can start");
});

test("a refusal names the open agents' tasks, and gives up on names rather than wait (KAI-240)", async () => {
  const tasks = [["a", "qa", 2], ["b", "resolved", 1], ["c", "backlog", 0]].map(([id, status, open]) => ({ task_id: id, key: `KAI-${id}`, title: `Task ${id}`, status, updated_at: "2026-12-16", open }));
  const kairos = async (args) => (args[0] === "task" ? { tasks: [...tasks] } : { sessions: Array(tasks.find((task) => args.includes(task.task_id)).open).fill({}) });
  assert.deepEqual(await openTasks(3, kairos), ["KAI-a Task a (2)", "KAI-b Task b"], "a closed task can still have an agent open");
  assert.deepEqual(await openTasks(3, async () => { throw new Error("kairosd does not answer"); }), []);
  assert.deepEqual(await openTasks(3, kairos, 0), []);
});

test("the larger of the two terminal counts decides, so an update never stops an uncounted agent (KAI-240)", async (t) => {
  const support = temp(t), listing = (open) => async (args) => { assert.deepEqual(args, ["session", "list", "--state", "running", "--all"]); return { sessions: Array(open).fill({}) }; };
  const silent = async () => { throw new Error("kairosd does not answer"); };
  const cases = [[3, listing(5), 5], [0, listing(2), 2], [4, listing(1), 4], [0, listing(0), 0], [2, silent, 2], [0, silent, 0], [3, null, 3], [null, listing(0), null]];
  for (const [processes, kairos, expected] of cases) assert.equal(await terminalsInUse(700, kairos, () => processes), expected);
  const check = (processes, kairos) => assertNoLiveHost(support, { pid: 700, loaded: true }, undefined, undefined, (pid) => terminalsInUse(pid, kairos, () => processes));
  await assert.rejects(check(0, listing(2)), (error) => error instanceof InUse && /^2 terminals are still open/.test(error.message));
  await assert.doesNotReject(check(0, silent));
});

test("a service that never answers is reported with the reason, so slow and broken can be told apart (KAI-240)", () => {
  const run = (script, timeout) => probeProblem(spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout }));
  assert.equal(run("setTimeout(() => {}, 60_000)", 300), "the kairos command did not answer in time");
  assert.equal(run("console.error('cannot connect to kairosd (ENOENT)\\nmore'); process.exit(5)"), "the kairos command ended with 5, cannot connect to kairosd (ENOENT)");
  assert.equal(probeProblem(spawnSync("/no/such/kairos")), "the kairos command ended with ENOENT");
});

test("a silent kairosd with a terminal open still refuses the update, with the number only (KAI-240)", async (t) => {
  const support = temp(t), silent = async () => { throw new Error("kairosd does not answer"); };
  for (const [open, text] of [[1, "1 terminal is still open in Kairos, and it keeps running."], [3, "3 terminals are still open in Kairos, and they keep running."]]) {
    await assert.rejects(assertNoLiveHost(support, { pid: 700, loaded: true }, undefined, undefined, () => open, (count) => openTasks(count, silent)), (error) => {
      assert.ok(error instanceof InUse && error.exitCode === 4, String(error));
      assert.ok(error.message.startsWith(`${text} Close your agents`), error.message);
      return true;
    });
  }
  // With none open it does not ask kairosd at all, so a broken kairosd cannot block the update that repairs it.
  await assert.doesNotReject(assertNoLiveHost(support, { pid: 700, loaded: true }, undefined, undefined, () => 0, () => assert.fail("asked kairosd")));
});

test("a drill must name all of its own places, so it never touches the user's Kairos", () => {
  const drill = { support: "/x/support", labels: { host: "x.kairos-pty", coordinator: "x.kairosd" }, agentsDir: "/x/agents" };
  assert.deepEqual(placeOf(drill, "darwin"), drill);
  const own = placeOf({}, "darwin");
  assert.deepEqual(own, { support: defaultSupportFor("darwin"), labels: LABELS, agentsDir: undefined });
  for (const bad of [{ support: undefined }, { labels: undefined }, { agentsDir: undefined }, { support: own.support }, { support: `${own.support}/` }, { labels: LABELS }, { labels: { ...drill.labels, host: LABELS.host } }]) {
    assert.throws(() => placeOf({ ...drill, ...bad }, "darwin"), /A drill needs its own/, JSON.stringify(bad));
  }
  assert.throws(() => placeOf(drill, "linux"), /on macOS/);
});

test("install.sh: Kairos in use is exit 4 with no report offered; a real failure still offers one (KAI-240)", (t) => {
  const repo = temp(t), scripts = join(repo, "scripts");
  mkdirSync(scripts);
  for (const name of ["install.sh", "dependencies.json"]) writeFileSync(join(scripts, name), readFileSync(join(REPO_ROOT, "scripts", name)));
  writeFileSync(join(scripts, "report-failure.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(repo, "reported"))}, "");`);
  const attempt = (code) => {
    writeFileSync(join(scripts, "install-cli.mjs"), `console.error("KAI-7 Private title"); process.exit(${code});`);
    return spawnSync("bash", [join(scripts, "install.sh"), "--only", "services", "--yes"], { encoding: "utf8", env: { ...process.env, HOME: repo, XDG_DATA_HOME: join(repo, "data") } });
  };
  const busy = attempt(4);
  assert.equal(busy.status, 4, busy.stderr);
  assert.match(busy.stderr, /Not installed yet: Kairos is in use.*--from services/);
  assert.equal(existsSync(join(repo, "reported")), false, "nothing is offered to GitHub");
  assert.equal(attempt(1).status, 1);
  assert.equal(existsSync(join(repo, "reported")), true);
});

test("a stop waits until launchd has dropped the job, and gives up loudly (KAI-113)", async () => {
  let polls = 0;
  await waitUnloaded(() => ({ loaded: ++polls < 4 }), 1000, async () => {});
  assert.equal(polls, 4);
  await assert.rejects(waitUnloaded(() => ({ loaded: true }), 0, async () => {}), /still holds the job/);
});

test("KAI-191: agents on another Mac are not terminals in use here", async () => {
  const theirs = { session_id: "m1", state: "running", host: { host_id: "01a267a3-0000-7000-8000-000000000001", label: "Laptop" } };
  const kairos = (sessions) => async (args) => (args[0] === "task" ? { tasks: [{ task_id: "t1", key: "KAI-1", title: "One", status: "qa", updated_at: "2026-12-18T00:00:00Z" }] } : { sessions });
  assert.equal(await terminalsInUse(700, kairos([theirs]), () => 0), 0);
  assert.equal(await terminalsInUse(700, kairos([theirs, { session_id: "s1", state: "running" }]), () => 0), 1);
  assert.deepEqual(await openTasks(1, kairos([theirs]), 200), []);
});
