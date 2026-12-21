// KAI-191 (M12 section 13): a node's samples and description. The parsers read recorded macOS and Linux
// text, and both scripts run for real in this computer's /bin/sh.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NO_FACTS, SAMPLE_COMMAND, STATUS_COMMAND, SampleReader, parseFacts, probeNode, readFacts, sshFailure } from "@kairos/remote";

const MAC = "@kairos-sample Darwin\ncores 12\ntotal 34359738368\ncpu   5  6 89  1.59 1.59 1.59\nMach Virtual Memory Statistics: (page size of 16384 bytes)\n@kairos-end\n";
const LINUX = "@kairos-sample Linux\ncores 4\nbefore cpu  100 0 50 800 50 0 0 0 9 0\nafter cpu  130 10 60 880 70 5 5 0 9 0\nMemTotal: 16 kB\nMemAvailable: 4 kB\n@kairos-end\n";

test("SampleReader reads both systems, across any chunk border, and skips noise and broken blocks", () => {
  const text = `Welcome!\n${MAC}@kairos-sample Darwin\ncores x\n@kairos-end\nnoise\n${LINUX}${MAC}`;
  for (const size of [1, 7, text.length]) {
    const reader = new SampleReader();
    const samples = [];
    for (let i = 0; i < text.length; i += size) samples.push(...reader.push(text.slice(i, i + size)));
    assert.deepEqual(samples.map((s) => [s.os, s.cores, s.cpu, s.memoryTotal]), [
      ["Darwin", 12, { busy: 11, total: 100 }, 34359738368],
      ["Linux", 4, { busy: 60, total: 160 }, null],
      ["Darwin", 12, { busy: 11, total: 100 }, 34359738368],
    ], `chunks of ${size}`);
    assert.match(samples[0].text, /page size of 16384/);
  }
});

test("the sample script prints a readable block in this computer's shell", { timeout: 30_000 }, async () => {
  const child = spawn("/bin/sh", ["-c", SAMPLE_COMMAND], { stdio: ["ignore", "pipe", "inherit"], detached: true });
  const reader = new SampleReader();
  const sample = await new Promise((resolve, reject) => {
    child.once("close", (code) => reject(new Error(`ended early: ${code}`)));
    child.stdout.setEncoding("utf8").on("data", (chunk) => { const [first] = reader.push(chunk); if (first) resolve(first); });
  }).finally(() => process.kill(-child.pid, "SIGKILL"));
  assert.ok(sample.cores >= 1);
  assert.ok(sample.cpu.total > 0 && sample.cpu.busy >= 0 && sample.cpu.busy <= sample.cpu.total, JSON.stringify(sample.cpu));
  assert.match(sample.text, sample.os === "Darwin" ? /Pages wired down/ : /MemAvailable/);
});

test("the status script describes this computer, and parseFacts bounds what it reads", async () => {
  const stdout = await new Promise((resolve, reject) => execFile("/bin/sh", ["-c", STATUS_COMMAND], (error, out) => (error ? reject(error) : resolve(out))));
  const facts = parseFacts(stdout);
  assert.ok(facts.os && facts.arch, stdout);
  assert.ok(facts.disk_free_bytes > 0, stdout);
  assert.deepEqual(parseFacts(""), NO_FACTS);
  assert.deepEqual(parseFacts(`hello\n@arch arm64\n@model ${"m".repeat(300)}\u0007\n@os \n@disk //me@nas/My Share 100 60 40 60% /Volumes/My Share\n`),
    { model: "m".repeat(128), os: null, arch: "arm64", disk_free_bytes: 40 * 1024 });
});

test("sshFailure says what to do, and never repeats ssh's text", () => {
  const why = (stderr, timedOut = false) => sshFailure("build-2", { stderr, timedOut });
  assert.match(why("Host key verification failed."), /run "ssh build-2" once/);
  assert.match(why("me@192.0.2.2: Permission denied (publickey)."), /refused your SSH key/);
  assert.match(why("ssh: Could not resolve hostname x"), /name could not be found/);
  assert.match(why("connect to host 192.0.2.2 port 22: Connection refused"), /refused the SSH connection/);
  assert.match(why("", true), /in time/);
  assert.equal(why("secret 192.0.2.2"), "SSH could not connect to it");
});

test("probeNode and readFacts tell an answer, a missing shell, and silence apart", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kn-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const runner = (result) => async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result });
  assert.equal(await probeNode(runner({ stdout: "hi\nkairos-node-ready\n" }), "build-2", { home }), null);
  assert.match(await probeNode(runner({ code: 1, stdout: "This account is not available." }), "build-2", { home }), /no shell/);
  assert.match(await probeNode(runner({ code: null, timedOut: true }), "build-2", { home }), /in time/);
  assert.deepEqual(await readFacts(runner({ code: 255 }), "build-2", { home }), { facts: NO_FACTS, failure: "SSH could not connect to it" });
});
