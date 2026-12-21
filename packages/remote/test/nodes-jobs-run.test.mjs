// KAI-191 (M12 section 13): a job's whole life on a node, with a local shell standing in for ssh: start,
// output, exit code, a lost connection, cancel, the time limit, and words no shell may misread. Each
// test runs with the node's login shell as /bin/sh and as /bin/zsh.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { cancelJob, commandText, followJob, listJobs, nodeTerminalArgv, queueJobFile, submitJob } from "@kairos/remote";
import { fakeNode, needs } from "./node-helpers.mjs";

const opts = { timeout: 60_000 };
const job = (name, command, extra = {}) => ({ name, command, dir: "work-1", timeoutS: 60, ...extra });
/** The owner's queue runner, reduced to what matters here: it sources the job file and runs CMD with zsh, as the real one does. */
const RUNNER = `B=$1; Q=$B/queue
for job in $Q/*.job; do [ -f "$job" ] || continue
  name=$(basename "$job" .job); mv "$job" "$Q/running/$name.job"
  ( LANE=""; CMD=""; TIMEOUT=""; . "$Q/running/$name.job"; dir=$B/work/$LANE; mkdir -p "$dir"; out=$B/out/$name; mkdir -p "$out"; cd "$dir"
    start=$(date +%s); /bin/zsh -ec "$CMD" > "$out/run.log" 2>&1 & jpid=$!
    ( sleep "\${TIMEOUT:-3600}"; kill -TERM $jpid 2>/dev/null && echo "timeout after $TIMEOUT s" >> "$out/run.log" ) & wpid=$!
    wait $jpid; rc=$?; kill $wpid 2>/dev/null
    printf '{"job":"%s","lane":"%s","role":"%s","node":"N","user":"u","exit":%s,"started":%s,"ended":%s,"head":""}\\n' "$name" "$LANE" "$ROLE" "$rc" "$start" "$(date +%s)" > "$out/RESULT.json"
    mv "$Q/running/$name.job" "$Q/done/$name.job" ) &
done; wait`;
const runQueue = (node) => new Promise((resolve) => spawn("/bin/zsh", ["-c", RUNNER, "runner", node.root], { stdio: "ignore" }).on("close", resolve));

async function collect(node, name, extra = {}) {
  const chunks = [];
  const states = [];
  const done = await followJob(node.node, node.config, name, { spawn: node.spawn, home: node.home, follow: true, onOutput: (c) => chunks.push(c), onState: (s) => states.push(s), ...extra });
  return { ...done, text: Buffer.concat(chunks).toString("utf8"), states };
}

const HOSTILE = ["it's", 'say "hi"', "$(touch PWNED)", "`touch PWNED`", "two\nlines", "-n", "--", "a\\b", "*", "~", "=x", "%1", "!", ""];

for (const shell of ["/bin/sh", "/bin/zsh"]) {
  test(`${shell}: a job without a queue runs detached, streams its output and gives its exit code`, { ...opts, ...needs(shell) }, async (t) => {
    const node = fakeNode(t, { shell });
    await submitJob(node.node, {}, job("first", "echo out; echo err >&2; pwd; exit 7"), node);
    const done = await collect(node, "first");
    assert.equal(done.outcome, "finished");
    assert.equal(done.exit_code, 7);
    assert.equal(done.text, `out\nerr\n${node.home}/.kairos-node/work/work-1\n`);
    const [listed] = await listJobs(node.runner, node.node, {}, { home: node.home });
    assert.deepEqual([listed.name, listed.state, listed.exit_code], ["first", "finished", 7]);
    await assert.rejects(submitJob(node.node, {}, job("first", "true"), node), /already used/);
  });

  test(`${shell}: every word reaches the command exactly, and nothing in one runs`, { ...opts, ...needs(shell) }, async (t) => {
    const node = fakeNode(t, { shell });
    const text = commandText(["printf", "<%s>\\n", ...HOSTILE]);
    await submitJob(node.node, {}, job("words", text), node);
    const done = await collect(node, "words");
    assert.equal(done.exit_code, 0, done.text);
    assert.equal(done.text, HOSTILE.map((w) => `<${w}>\n`).join(""));
    assert.equal(readdirSync(join(node.home, ".kairos-node", "work", "work-1")).includes("PWNED"), false);
    // One word is a shell line; leading NAME=value words stay assignments.
    await submitJob(node.node, {}, job("line", commandText(["A=1 B='x y' && echo \"$A $B\" | tr a-z A-Z"])), node);
    assert.equal((await collect(node, "line")).text, "1 X Y\n");
    await submitJob(node.node, {}, job("env", commandText(["GREETING=it's here", "sh", "-c", "echo \"$GREETING\""])), node);
    assert.equal((await collect(node, "env")).text, "it's here\n");
  });

  // The owner's runner is zsh, so the queue tests need it whatever the login shell is.
  test(`${shell}: through an owner's queue: the job file, waiting, running, finished, and its exit code`, { ...opts, ...needs("/bin/zsh"), ...(needs(shell).skip ? needs(shell) : {}) }, async (t) => {
    const node = fakeNode(t, { shell, queue: true });
    const text = commandText(["printf", "<%s>\\n", ...HOSTILE]);
    await submitJob(node.node, node.config, job("queued", `${text}; echo "$PWD"; exit 3`), node);
    const file = readFileSync(join(node.root, "queue", "queued.job"), "utf8");
    assert.match(file, /^LANE='work-1'\nROLE=check\nTIMEOUT=60\nCMD='/);
    assert.deepEqual(readdirSync(join(node.root, "queue")).filter((f) => f.startsWith(".")), [], "no temporary file is left");
    const states = [];
    const following = collect(node, "queued", { onState: (s) => states.push(s) });
    await sleep(1_500);
    assert.deepEqual(states, ["waiting"]);
    await runQueue(node);
    const done = await following;
    assert.equal(done.exit_code, 3, done.text);
    assert.equal(done.text, HOSTILE.map((w) => `<${w}>\n`).join("") + `${node.root}/work/work-1\n`);
    assert.deepEqual(states.at(-1), "finished");
    assert.match(readFileSync(join(node.root, "out", "queued", "RESULT.json"), "utf8"), /"exit":3/);
  });
}

test("a lost connection or a stopped follower leaves the job running; following again picks it up", opts, async (t) => {
  const node = fakeNode(t);
  await submitJob(node.node, {}, job("long", "echo begun; while [ ! -e go ]; do sleep 0.2; done; echo done"), node);
  const stop = new AbortController();
  const first = collect(node, "long", { signal: stop.signal });
  await sleep(1_500);
  stop.abort();
  const stopped = await first;
  assert.equal(stopped.outcome, "stopped");
  assert.equal(stopped.text, "begun\n");
  writeFileSync(node.down, "");
  const lost = await collect(node, "long");
  assert.equal(lost.outcome, "lost");
  assert.match(lost.message, /timed out/);
  const [running] = await listJobs(node.runner, node.node, {}, { home: node.home }).catch(() => [null]) ?? [];
  assert.equal(running, null, "the node is down");
  const { rmSync } = await import("node:fs");
  rmSync(node.down);
  assert.equal((await listJobs(node.runner, node.node, {}, { home: node.home }))[0].state, "running");
  writeFileSync(join(node.home, ".kairos-node", "work", "work-1", "go"), "");
  const again = await collect(node, "long");
  assert.deepEqual([again.outcome, again.exit_code, again.text], ["finished", 0, "begun\ndone\n"]);
});

test("cancel ends the whole process group of a running job, removes a waiting one, and leaves other jobs alone", { ...opts, ...needs("/bin/zsh") }, async (t) => {
  const node = fakeNode(t, { queue: true });
  // A waiting job is removed by a rename, so the runner cannot start it too.
  await submitJob(node.node, node.config, job("waits", "echo never"), node);
  assert.equal(await cancelJob(node.runner, node.node, node.config, "waits", { home: node.home }), "removed");
  assert.equal(existsSync(join(node.root, "queue", "waits.job")), false);
  assert.equal((await collect(node, "waits")).outcome, "none");
  // A running job with a child of its own: both end.
  await submitJob(node.node, node.config, job("busy", "sleep 300 & echo child $!; wait"), node);
  const runner = runQueue(node);
  let log = "";
  for (let i = 0; i < 50 && !/child \d+/.test(log); i += 1) {
    await sleep(100);
    log = existsSync(join(node.root, "out", "busy", "run.log")) ? readFileSync(join(node.root, "out", "busy", "run.log"), "utf8") : "";
  }
  const child = Number(/child (\d+)/.exec(log)[1]);
  assert.equal(await cancelJob(node.runner, node.node, node.config, "busy", { home: node.home }), "ending");
  await runner;
  assert.match(readFileSync(join(node.root, "out", "busy", "RESULT.json"), "utf8"), /"exit":143/);
  assert.throws(() => process.kill(child, 0), /ESRCH/, "the job's own child ended too");
  assert.equal(await cancelJob(node.runner, node.node, node.config, "busy", { home: node.home }), "finished");
  // A running job another tool queued: Kairos does not end it.
  writeFileSync(join(node.root, "queue", "running", "theirs.job"), "LANE=x\n");
  await assert.rejects(cancelJob(node.runner, node.node, node.config, "theirs", { home: node.home }), /did not start it/);
  await assert.rejects(cancelJob(node.runner, node.node, node.config, "nothing", { home: node.home }), /no job named nothing/);
  await assert.rejects(cancelJob(node.runner, node.node, node.config, "../x"), TypeError);
});

test("a direct job's time limit ends it with its children", opts, async (t) => {
  const node = fakeNode(t);
  await submitJob(node.node, {}, job("slow", "sleep 300 & echo child $!; wait", { timeoutS: 1 }), node);
  const done = await collect(node, "slow");
  assert.equal(done.exit_code, 143);
  assert.match(done.text, /timeout after 1 s/);
  assert.throws(() => process.kill(Number(/child (\d+)/.exec(done.text)[1]), 0), /ESRCH/);
});

test("a job that never arrived whole is not started, and bad requests never connect", async (t) => {
  const node = fakeNode(t);
  for (const bad of [job("-x", "true"), job("a/b", "true"), job("ok", "true", { dir: "../up" }), job("ok", "true", { timeoutS: 0 }), job("ok", " "), job("ok", "a\0b")]) {
    await assert.rejects(submitJob(node.node, {}, bad, node), TypeError, JSON.stringify(bad));
  }
  assert.equal(existsSync(join(node.home, ".kairos-node")), false);
  assert.match(queueJobFile("/q", job("n", "it's")), /^LANE='work-1'\nROLE=check\nTIMEOUT=60\nCMD='exec \/bin\/sh -c /);
});

test("a terminal for a node: its own ssh connection with a pty, a note on where it is, then the command or a login shell", async (t) => {
  const argv = nodeTerminalArgv("build-2", ["htop", "it's"]);
  assert.equal(argv[0], "/usr/bin/ssh");
  assert.ok(argv.includes("-tt") && argv.includes("ControlPath=none"));
  assert.deepEqual(argv.slice(-3, -1), ["build-2", "--"]);
  const node = fakeNode(t);
  const run = (words) => new Promise((resolve) => {
    let out = "";
    const child = spawn(node.ssh, nodeTerminalArgv("build-2", words).slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (c) => { out += c; });
    child.on("close", (code) => resolve({ code, out }));
  });
  const ran = await run(["printf", "<%s>", "it's", "$(id)", "-n"]);
  assert.equal(ran.out, `Kairos: this terminal runs on build-2, in ${node.home}. The worktree on your own computer is not there.\n<it's><$(id)><-n>`);
  const shell = await run([]);
  assert.equal(shell.code, 0, "a login shell, ended by no input");
});
