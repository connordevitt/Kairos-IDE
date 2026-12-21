// KAI-191 (M12 section 13): `kairos node ...` with a local shell standing in for ssh, and `--node` on
// session create and schedule add against the scripted kairosd.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { cli as fakeCli, startFake } from "./fake-kairosd.mjs";
import { fakeNode } from "../../../packages/remote/test/node-helpers.mjs";

const TASK = "01a1f5b2-c013-768e-b0ba-f7a46c27e645";
const opts = { timeout: 60_000 };

function setup(t, options) {
  const node = fakeNode(t, options);
  const support = mkdtempSync(join(tmpdir(), "kairos-node-cli-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  return { ...node, support };
}

async function cli(d, args, { env = {}, signal, cwd, nodes = {} } = {}) {
  let out = "";
  let err = "";
  const chunks = [];
  const stdout = new Writable({ write(chunk, _encoding, done) { chunks.push(chunk); done(); } });
  // --support goes before `--`: after it, it would be a word of the command.
  const cut = args.includes("--") ? args.indexOf("--") : args.length;
  const code = await run([...args.slice(0, cut), "--support", d.support, ...args.slice(cut)], {
    io: { out: (s) => { out += s; }, err: (s) => { err += s; } },
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    stdout, cwd: cwd ?? d.dir, ...(signal ? { signal } : {}),
    nodes: { spawn: d.spawn, home: d.home, runner: d.runner, ...nodes },
  });
  return { code, out, err, stream: Buffer.concat(chunks).toString("utf8") };
}

test("kairos node: usage lists every node command", () => {
  for (const line of ["kairos node list", "kairos node run", "kairos node jobs", "kairos node log", "kairos node cancel", "kairos node push", "kairos node pull", "kairos node configure", "kairos node accounts", "kairos node sign-in"]) assert.ok(USAGE.includes(line), line);
});

test("node run: streams the job's output, exits with its exit code, and names the node from KAIROS_NODE", opts, async (t) => {
  const d = setup(t);
  const ran = await cli(d, ["node", "run", "--name", "build", "--", "sh", "-c", "echo \"it's here\"; exit 9"], { env: { KAIROS_NODE: "build-2" } });
  assert.equal(ran.code, 9, ran.err);
  assert.equal(ran.stream, "it's here\n");
  assert.match(ran.err, /^job build on build-2, from ~\/\.kairos-node, in work folder kairos, at most 3600 s\n/);
  const session = "01a28610-035a-7764-86c0-93ef06020be9";
  const own = await cli(d, ["node", "run", "--node", "build-2", "--", "pwd"], { env: { KAIROS_SESSION_ID: session } });
  assert.equal(own.code, 0, own.err);
  assert.equal(own.stream, `${d.home}/.kairos-node/work/kairos-93ef06020be9\n`, "each agent has its own work folder");
  const jobs = await cli(d, ["node", "jobs", "--node", "build-2", "--json"]);
  const listed = JSON.parse(jobs.out).jobs.map((j) => [j.name.replace(/^pwd-\d{4}-\d{4}-[0-9a-f]{4}$/, "pwd-<time>-<random>"), j.state, j.exit_code]).sort();
  assert.deepEqual(listed, [["build", "finished", 9], ["pwd-<time>-<random>", "finished", 0]]);
  const log = await cli(d, ["node", "log", "build", "--node", "build-2"]);
  assert.equal(log.code, EXIT.ok);
  assert.equal(log.stream, "it's here\n");
  assert.match(log.err, /build finished with exit code 9/);
  for (const [argv, pattern] of [
    [["node", "run", "--", "true"], /name the node with --node/],
    [["node", "run", "--node", "-oProxyCommand=x", "--", "true"], /not a node name/],
    [["node", "run", "--node", "build-2"], /needs a command after --/],
    [["node", "run", "--node", "build-2", "--name", "../x", "--", "true"], /--name takes letters/],
    [["node", "run", "--node", "build-2", "--timeout", "0", "--", "true"], /timeout/],
    [["node", "log", "--node", "build-2"], /exactly one job name/],
    [["node", "frob"], /unknown node command frob/],
  ]) {
    const bad = await cli(d, argv);
    assert.equal(bad.code, EXIT.usage, `${argv.join(" ")}: ${bad.err}`);
    assert.match(bad.err, pattern);
  }
});

test("node run --detach, a lost connection, Ctrl-C, and log --follow", opts, async (t) => {
  const d = setup(t);
  const started = await cli(d, ["node", "run", "--node", "build-2", "--name", "long", "--detach", "--", "echo begun; while [ ! -e go ]; do sleep 0.2; done; echo done; exit 4"]);
  assert.equal(started.code, EXIT.ok, started.err);
  assert.equal(started.out, "long\n");
  assert.match(started.err, /Follow it: kairos node log long --node build-2 --follow/);
  const stop = new AbortController();
  const following = cli(d, ["node", "log", "long", "--node", "build-2", "--follow"], { signal: stop.signal });
  await sleep(1_500);
  stop.abort();
  const stopped = await following;
  assert.equal(stopped.code, 130);
  assert.equal(stopped.stream, "begun\n");
  assert.match(stopped.err, /stopped following; long goes on\. Follow it again: kairos node log long --node build-2 --follow\nend it: kairos node cancel long --node build-2/);
  writeFileSync(d.down, "");
  const lost = await cli(d, ["node", "log", "long", "--node", "build-2", "--follow"]);
  assert.equal(lost.code, 255);
  assert.match(lost.err, /the connection to build-2 ended .*; a started job goes on\. Follow it again: kairos node log long --node build-2 --follow/);
  const down = await cli(d, ["node", "jobs", "--node", "build-2"]);
  assert.equal(down.code, EXIT.unavailable);
  rmSync(d.down);
  writeFileSync(join(d.home, ".kairos-node", "work", "kairos", "go"), "");
  const end = await cli(d, ["node", "log", "long", "--node", "build-2", "--follow", "--json"]);
  assert.equal(end.code, 4);
  assert.equal(end.err.includes("begun\ndone\n"), true, "with --json the log goes to stderr");
  assert.deepEqual(JSON.parse(end.out), { node: "build-2", job: "long", outcome: "finished", state: "finished", exit_code: 4 });
});

test("node configure --queue sends jobs through the owner's folder; cancel removes a waiting one", opts, async (t) => {
  const d = setup(t, { queue: true });
  const missing = await cli(d, ["node", "configure", "build-2", "--queue", "/no/such/folder"]);
  assert.equal(missing.code, EXIT.refused);
  assert.match(missing.err, /no job folder at \/no\/such\/folder/);
  assert.equal(existsSync(join(d.support, "nodes.json")), false, "a folder that is not there is not stored");
  const set = await cli(d, ["node", "configure", "build-2", "--queue", `${d.root}/`]);
  assert.equal(set.code, EXIT.ok, set.err);
  assert.deepEqual(JSON.parse(readFileSync(join(d.support, "nodes.json"), "utf8")), { nodes: { "build-2": { queue: d.root } } });
  const queued = await cli(d, ["node", "run", "--node", "build-2", "--name", "q1", "--detach", "--", "make", "it's"]);
  assert.equal(queued.code, EXIT.ok, queued.err);
  assert.match(queued.err, /^queued in build-2:.*job folder's\. Follow it:/);
  assert.deepEqual(readdirSync(join(d.root, "queue")).filter((f) => f.endsWith(".job")), ["q1.job"]);
  const waiting = await cli(d, ["node", "jobs", "--node", "build-2"]);
  assert.match(waiting.out, /^q1 +waiting/);
  const cancelled = await cli(d, ["node", "cancel", "q1", "--node", "build-2"]);
  assert.equal(cancelled.out, "q1 was waiting; it is removed\n");
  const gone = await cli(d, ["node", "log", "q1", "--node", "build-2"]);
  assert.equal(gone.code, EXIT.refused);
  const off = await cli(d, ["node", "configure", "build-2", "--no-queue"]);
  assert.equal(off.out, "build-2 runs its jobs from ~/.kairos-node\n");
  for (const argv of [["node", "configure", "build-2"], ["node", "configure", "build-2", "--queue", "rel"], ["node", "configure", "--queue", "/a"]]) assert.equal((await cli(d, argv)).code, EXIT.usage, argv.join(" "));
  writeFileSync(join(d.support, "nodes.json"), "{broken");
  const broken = await cli(d, ["node", "jobs", "--node", "build-2"]);
  assert.equal(broken.code, EXIT.failed);
  assert.match(broken.err, /not a valid node configuration/);
});

test("node push and pull: size first, then the files, relative to the work folder", opts, async (t) => {
  const d = setup(t);
  const here = join(d.dir, "here");
  mkdirSync(join(here, "src"), { recursive: true });
  writeFileSync(join(here, "src", "a b.txt"), "hello");
  const pushed = await cli(d, ["node", "push", "src", "--node", "build-2", "--dir", "w"], { cwd: here });
  assert.equal(pushed.code, EXIT.ok, pushed.err);
  assert.match(pushed.err, /^sending 10 KB \(\d+ KB compressed\) to build-2\n/);
  assert.equal(pushed.out, `copied to build-2:${d.home}/.kairos-node/work/w\n`);
  const pulled = await cli(d, ["node", "pull", "src/a b.txt", "--node", "build-2", "--dir", "w", "--to", "out"], { cwd: here });
  assert.equal(pulled.code, EXIT.ok, pulled.err);
  assert.equal(readFileSync(join(here, "out", "a b.txt"), "utf8"), "hello");
  const absent = await cli(d, ["node", "push", "nothing", "--node", "build-2"], { cwd: here });
  assert.equal(absent.code, EXIT.usage);
});

/** A fake node that is a Host in the SSH config, with its one CLI in ~/.local/bin and no Homebrew folder in reach. */
function accountsNode(t) {
  const d = setup(t, { shell: "/bin/sh" });
  mkdirSync(join(d.home, ".ssh"));
  writeFileSync(join(d.home, ".ssh", "config"), "Host build-2\n");
  const bin = join(d.home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const agy = (body) => { writeFileSync(join(bin, "agy"), `#!/bin/sh\n[ "$1" = --version ] && { echo 'agy 1.6.0'; exit 0; }\n${body}\n`); chmodSync(join(bin, "agy"), 0o755); };
  const hermetic = (args) => {
    const command = args.at(-1);
    assert.equal(command.split("/opt/homebrew/bin /usr/local/bin").length, 2, "this computer's own CLIs must stay out of reach");
    return [...args.slice(0, -1), command.replace("/opt/homebrew/bin /usr/local/bin", "")];
  };
  const started = [];
  return {
    ...d, agy, started,
    runner: (file, args, o) => d.runner(file, hermetic(args), o),
    // Stands in for the user's terminal: Return twice, and what the login shows goes nowhere near Kairos.
    spawn: (file, args, o) => { started.push({ file, args, o }); const child = d.spawn(file, hermetic(args), { stdio: ["pipe", "ignore", "ignore"] }); child.stdin.on("error", () => {}); child.stdin.end("\n\n"); return child; },
  };
}

test("node accounts: a state for each CLI, and no account name", opts, async (t) => {
  const d = accountsNode(t);
  d.agy("echo 'Signed in as someone@example.com'");
  const shown = await cli(d, ["node", "accounts", "--node", "build-2"]);
  assert.equal(shown.code, EXIT.ok, shown.err);
  assert.match(shown.out, /^Codex +not installed$/m);
  assert.match(shown.out, /^Antigravity +setup unfinished +1\.6\.0$/m);
  d.agy("echo 'panic: someone@example.com' >&2; exit 3");
  const json = await cli(d, ["node", "accounts", "--json"], { env: { KAIROS_NODE: "build-2" } });
  assert.deepEqual(JSON.parse(json.out).accounts.at(-1), { provider: "antigravity", state: "unknown", reason: "Its status check failed (exit 1)", version: "1.6.0" });
  assert.ok(!(shown.out + shown.err + json.out + json.err).includes("someone@example.com"));
  const unknown = await cli(d, ["node", "accounts", "--node", "build-9"]);
  assert.deepEqual([unknown.code, unknown.err], [EXIT.refused, "build-9 is not a Host in ~/.ssh/config\n"]);
  writeFileSync(d.down, "");
  const down = await cli(d, ["node", "accounts", "--node", "build-2"]);
  assert.deepEqual([down.code, down.err], [EXIT.unavailable, "build-2: It did not answer over SSH in time\n"]);
});

test("node sign-in: the CLI's own login in ssh's own terminal, for a person only", opts, async (t) => {
  const d = accountsNode(t);
  const state = join(d.home, "signed-in");
  d.agy(`case "$*" in 'login --status') [ -f '${state}' ] || { echo 'not signed in' >&2; exit 1; } ;; 'login --no-browser') echo 'code ABCD-1234'; : > '${state}' ;; esac`);
  mkdirSync(join(d.home, ".gemini", "antigravity-cli", "cache"), { recursive: true });
  writeFileSync(join(d.home, ".gemini", "antigravity-cli", "cache", "onboarding.json"), '{"consumerOnboardingComplete": true}');
  const signIn = (args, o = {}) => cli(d, ["node", "sign-in", ...args], { nodes: { terminal: true }, ...o });
  for (const [args, o, pattern] of [
    [["antigravity", "--node", "build-2"], { env: { KAIROS_REPORT_TOKEN: "x" } }, /for a person at a terminal, not an agent/],
    [["antigravity", "--node", "build-2"], { env: { KAIROS_QCHAT_CHILD: "1" } }, /for a person at a terminal, not an agent/],
    [["antigravity", "--node", "build-2"], { nodes: { terminal: false } }, /needs a terminal/],
    [["antigravity", "--node", "build-2", "--json"], {}, /no --json/],
    [["gemini", "--node", "build-2"], {}, /needs one of codex, claude, kimi, copilot, antigravity/],
    [["claude; id", "--node", "build-2"], {}, /needs one of/],
    [["--node", "build-2"], {}, /needs one of/],
    [["antigravity", "--node", "-oProxyCommand=x"], {}, /not a node name/],
  ]) {
    const bad = await signIn(args, o);
    assert.equal(bad.code, EXIT.usage, `${args}: ${bad.err}`);
    assert.match(bad.err, pattern);
  }
  assert.equal((await signIn(["antigravity", "--node", "build-9"])).code, EXIT.refused);
  assert.equal(d.started.length, 0, "a refused sign-in starts nothing");

  await cli(d, ["node", "configure", "build-2", "--proxy", "http://127.0.0.1:1"]);
  const done = await signIn(["antigravity", "--node", "build-2"]);
  assert.equal(done.code, EXIT.ok, done.err);
  assert.match(done.err, /^build-2: Antigravity +signed in +1\.6\.0\n$/);
  assert.equal(d.started.length, 1);
  assert.deepEqual([d.started[0].file, d.started[0].o], ["/usr/bin/ssh", { stdio: "inherit" }], "the login's screen never passes through Kairos");
  assert.ok(d.started[0].args.includes("-tt"));
  assert.ok(d.started[0].args.at(-1).includes("http://127.0.0.1:1"));
  assert.ok(!(done.out + done.err + done.stream).includes("ABCD-1234"));
  rmSync(state);
  d.agy("echo 'not signed in' >&2; exit 1");
  const failed = await signIn(["antigravity", "--node", "build-2"]);
  assert.equal(failed.code, EXIT.failed);
  assert.match(failed.err, /Antigravity +signed out/);
  writeFileSync(d.down, "");
  assert.equal((await signIn(["antigravity", "--node", "build-2"])).code, EXIT.unavailable);
});

test("node configure: the queue and the proxy are set and cleared apart", opts, async (t) => {
  const d = setup(t, { queue: true });
  const stored = () => JSON.parse(readFileSync(join(d.support, "nodes.json"), "utf8")).nodes["build-2"];
  const set = (...args) => cli(d, ["node", "configure", "build-2", ...args]);
  assert.equal((await set("--queue", d.root)).code, EXIT.ok);
  const proxied = await set("--proxy", "http://192.0.2.1:8888/");
  assert.equal(proxied.out, "build-2 signs in through the web proxy http://192.0.2.1:8888\n");
  assert.deepEqual(stored(), { queue: d.root, proxy: "http://192.0.2.1:8888" }, "a proxy keeps the queue");
  assert.equal((await set("--no-queue")).out, "build-2 runs its jobs from ~/.kairos-node\n");
  assert.deepEqual(stored(), { proxy: "http://192.0.2.1:8888" });
  for (const bad of [["--proxy", "http://me:secret@192.0.2.1:8888"], ["--proxy", "192.0.2.1:8888"], ["--proxy", "http://a:1", "--no-proxy"], []]) {
    const refused = await set(...bad);
    assert.equal(refused.code, EXIT.usage, bad.join(" "));
    assert.ok(!refused.err.includes("secret"));
  }
  assert.equal((await set("--no-proxy")).out, "build-2 signs in without a web proxy\n");
  assert.equal(stored(), undefined);
});

test("node list: the nodes kairosd found, with their job folders", async (t) => {
  const { nodeCommand } = await import("../dist/node.js");
  const { parseArgs } = await import("../dist/args.js");
  const support = mkdtempSync(join(tmpdir(), "kairos-node-list-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  writeFileSync(join(support, "nodes.json"), JSON.stringify({ nodes: { "build-2": { queue: "/Users/Shared/jobs" } } }));
  const body = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/ksp/v1/fixtures/valid/launch.devices.response.3.json", import.meta.url), "utf8")).body;
  const asked = [];
  let out = "";
  const deps = {
    parse: (argv, extra) => parseArgs(argv, { value: extra.value ?? [], boolean: ["json", ...(extra.boolean ?? [])], repeat: extra.repeat ?? [] }),
    endpointOf: () => ({ support }), query: async (_endpoint, _io, work) => work({ call: async (type, b) => { asked.push([type, b]); return body; } }),
    env: {}, cwd: support,
  };
  const io = { out: (s) => { out += s; }, err: () => {} };
  assert.equal(await nodeCommand("list", [], io, deps), EXIT.ok);
  assert.deepEqual(asked, [["launch.devices", {}]]);
  assert.equal(out, "build-2               ready         behind Gateway MacBook Pro  jobs through /Users/Shared/jobs\n");
  out = "";
  assert.equal(await nodeCommand("list", ["--json"], io, deps), EXIT.ok);
  assert.deepEqual(JSON.parse(out).nodes, [{ node: "build-2", gateway: true, host: "192.0.2.2", launchable: true, reason: null, device: "Gateway MacBook Pro", queue: "/Users/Shared/jobs" }]);
});

test("--node rides provider_options on session create and schedule add", async (t) => {
  const fake = await startFake(t, { servesReceipts: true, providerTasks: [{ task_id: TASK, key: "KAI-7" }] });
  const agent = await fakeCli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "claude", "--node", "build-2"]);
  assert.equal(agent.code, EXIT.ok, agent.err);
  assert.deepEqual(fake.createBodies[0].provider_options, { argv: [], node: "build-2" });
  const shell = await fakeCli(run, ["session", "create", "--support", fake.support, "--task", TASK, "--provider", "generic", "--node", "build-2"]);
  assert.equal(shell.code, EXIT.ok, shell.err);
  assert.deepEqual(fake.createBodies[1].provider_options, { argv: [], node: "build-2" }, "a terminal with no command is a login shell there");
  for (const [argv, pattern] of [
    [["--task", TASK, "--provider", "claude", "--node", "-oProxyCommand=x"], /--node takes a Host name/],
    [["--task", TASK, "--agent", TASK, "--node", "build-2", "--", "/bin/true"], /--node needs --provider/],
    [["--task", TASK, "--provider", "generic"], /needs the command to run/],
  ]) {
    const bad = await fakeCli(run, ["session", "create", "--support", fake.support, ...argv]);
    assert.equal(bad.code, EXIT.usage, bad.err);
    assert.match(bad.err, pattern);
  }
  const { scheduleLaunchOptions } = await import("../dist/schedule.js");
  assert.deepEqual(scheduleLaunchOptions("claude", { argv: [], node: "build-2" }), { argv: [], node: "build-2" });
  assert.throws(() => scheduleLaunchOptions("claude", { argv: [], node: "a b" }), /--node takes a Host name/);
  const command = await fakeCli(run, ["schedule", "add", "--support", fake.support, "KAI-7", "nightly", "--command", "--node", "build-2", "--in", "5", "--", "make"]);
  assert.equal(command.code, EXIT.usage);
  assert.match(command.err, /--command -- kairos node run --node build-2 -- <command>/);
});
