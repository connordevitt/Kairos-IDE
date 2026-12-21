// KAI-191 (M12 section 13): jobs on a node, against a local shell standing in for ssh. The queue folder
// has the layout of a real owner's runner.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NodeError, listJobs, nodeConfigPath, readNodeConfig, writeNodeConfig } from "@kairos/remote";
import { fakeNode, needs } from "./node-helpers.mjs";

const result = (name, exit, started, ended) => `{"job":"${name}","lane":"x","role":"check","node":"N","user":"u","exit":${exit},"started":${started},"ended":${ended},"head":""}\n`;

test("the configuration is kept per node; a broken file is an error, never 'no queue'", (t) => {
  const { dir } = fakeNode(t);
  assert.deepEqual(readNodeConfig(dir, "build-2"), {});
  writeNodeConfig(dir, "build-2", { queue: "/Users/Shared/jobs" });
  writeNodeConfig(dir, "build-3", { queue: "/srv/my jobs" });
  assert.deepEqual(readNodeConfig(dir, "build-2"), { queue: "/Users/Shared/jobs" });
  assert.equal(statSync(nodeConfigPath(dir)).mode & 0o777, 0o600);
  writeNodeConfig(dir, "build-2", {});
  assert.deepEqual(readNodeConfig(dir, "build-2"), {});
  assert.deepEqual(readNodeConfig(dir, "build-3"), { queue: "/srv/my jobs" });
  for (const queue of ["jobs", "", "/", "/a/", "/a\nb", 4]) assert.throws(() => writeNodeConfig(dir, "build-2", { queue }), TypeError, String(queue));
  assert.throws(() => writeNodeConfig(dir, "-oX=y", { queue: "/a" }), TypeError);
  for (const broken of ["{", "[]", '{"nodes":[]}', '{"nodes":{"a":{"queue":"relative"}}}', "null"]) {
    writeFileSync(nodeConfigPath(dir), broken);
    assert.throws(() => readNodeConfig(dir, "a"), (e) => e instanceof NodeError && e.kind === "config", broken);
  }
});

for (const shell of ["/bin/sh", "/bin/zsh"]) {
  test(`listJobs reads a queue folder through ${shell}: states, times, other tools' jobs and hostile names`, needs(shell), async (t) => {
    const node = fakeNode(t, { queue: true, shell });
    const put = (path, text = "LANE=x\n") => { mkdirSync(join(node.root, path, ".."), { recursive: true }); writeFileSync(join(node.root, path), text); };
    const odd = `it's "$(id)" \`x\` *`;
    put("queue/later.job");
    put("queue/running/now.job");
    put("out/now/run.log", "busy\n");
    put("queue/done/old.job");
    put("out/old/RESULT.json", result("old", 0, 1_797_543_180, 1_797_543_322));
    put("queue/done/bad.job");
    put("out/bad/RESULT.json", result('bad","exit":0,"started":1,"ended":2,"x":"', 97, 1_797_543_400, 1_797_543_401));
    put(`queue/done/${odd}.job`);
    put(`out/${odd}/RESULT.json`, "not json");
    put("out/runner.log", "");
    put("out/line\nbreak/RESULT.json", result("x", 0, 1, 2));
    const jobs = await listJobs(node.runner, node.node, node.config, { home: node.home });
    assert.deepEqual(jobs.map((j) => [j.name, j.state, j.exit_code]), [["now", "running", null], ["later", "waiting", null], ["bad", "finished", 97], ["old", "finished", 0], [odd, "finished", null]]);
    assert.equal(jobs[3].started_at, "2026-12-17T21:33:00.000Z");
    assert.equal(jobs[3].ended_at, "2026-12-17T21:35:22.000Z");
    assert.ok(Math.abs(Date.parse(jobs[0].started_at) - Date.now()) < 60_000, "a running job's start is its log's");
  });
}

test("listJobs: no jobs yet, a missing queue folder, and a node that does not answer", async (t) => {
  const node = fakeNode(t);
  const at = { home: node.home };
  assert.deepEqual(await listJobs(node.runner, node.node, {}, at), []);
  await assert.rejects(listJobs(node.runner, node.node, { queue: "/nowhere at all" }, at), (e) => e.kind === "refused" && /no job folder at \/nowhere at all/.test(e.message));
  writeFileSync(node.down, "");
  await assert.rejects(listJobs(node.runner, node.node, {}, at), (e) => e.kind === "unreachable" && /build-2 does not answer over ssh: .*timed out/.test(e.message));
  assert.match(readFileSync(node.ssh, "utf8"), /exit 255/);
});
