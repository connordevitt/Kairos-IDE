// KAI-191 (M12 section 13): provider_options.node on session.create. An agent runs on this Mac with
// KAIROS_NODE and the node's brief lines; a generic terminal runs on the node through its own ssh with a
// pty; a resume keeps the node; a bad node name or a terminal prompt is refused before anything starts.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { genericAdapter } from "@kairos/providers";
import { kairosNodeLines } from "@kairos/domain/development";
import { adapterBinding, genericBinding } from "../dist/launch/runtime.js";
import { withDevelopmentContract } from "../dist/development/tools/launch.js";
import { createBody, fakeHost, kspCode, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

async function fixture(t, { context } = {}) {
  const store = await openLaunchStore();
  t.after(() => store.close());
  const repo = scratch("kairos-launch-node-");
  t.after(repo.cleanup);
  const seeded = await seedRepo(store, makeRepo(repo.dir));
  const host = fakeHost();
  // The user's ssh config names the nodes a launch may use.
  const home = scratch("kairos-launch-node-home-");
  t.after(home.cleanup);
  mkdirSync(join(home.dir, ".ssh"));
  writeFileSync(join(home.dir, ".ssh", "config"), "Host build-2 build-3\n  ProxyJump gateway\nHost *\n  ServerAliveInterval 15\n");
  const env = { PATH: process.env.PATH, HOME: home.dir, TERM: "xterm-256color", SSH_AUTH_SOCK: "/private/tmp/agent.sock" };
  // "claude" stands for any agent provider here; its adapter only has to start something.
  const providers = { generic: genericBinding(env), claude: adapterBinding(genericAdapter) };
  const { pipeline } = makePipeline(store, { host, providers, baseEnv: env, ...(context === undefined ? {} : { context }) });
  return { store, seeded, host, pipeline, config: join(home.dir, ".ssh", "config") };
}

test("a terminal for a node runs ssh -tt there: its command, or a login shell", async (t) => {
  const f = await fixture(t);
  const shell = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: [], node: "build-2" } }), "cli");
  assert.equal(shell.created, true);
  const command = await f.pipeline.create(createBody(f.seeded, { provider_options: { argv: ["htop", "it's"], node: "build-2" } }), "cli");
  assert.equal(command.created, true);
  const [first, second] = f.host.spawns;
  for (const spawn of [first, second]) {
    assert.equal(spawn.argv[0], "/usr/bin/ssh");
    assert.ok(spawn.argv.includes("-tt") && spawn.argv.includes("BatchMode=yes") && spawn.argv.includes("ControlPath=none"));
    assert.deepEqual(spawn.argv.slice(-3, -1), ["build-2", "--"]);
    assert.equal(spawn.env.SSH_AUTH_SOCK, "/private/tmp/agent.sock", "ssh can use the user's agent");
    assert.equal(spawn.env.KAIROS_NODE, undefined, "a terminal runs there; it needs no node of its own");
  }
  assert.match(first.argv.at(-1), /^exec \/bin\/sh -c '.*' 'kairos-node' 'build-2'$/s);
  assert.match(second.argv.at(-1), /'build-2' 'htop' 'it'\\''s'$/);
  const source = await f.store.query("launch.resume_source", { session_id: command.session_id });
  assert.equal(source.source.provider_options.node, "build-2", "a resume runs it on the node again");
});

test("an agent for a node runs here, with KAIROS_NODE and its brief lines", async (t) => {
  const seen = [];
  const context = withDevelopmentContract(async (input) => { seen.push(input); return { text: "", characters: 0, estimated_tokens: 0 }; }, () => null, { support: "/S" });
  const f = await fixture(t, { context });
  const agent = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv: ["/bin/sh", "-c", "sleep 60"], node: "build-2" } }), "cli");
  assert.equal(agent.created, true);
  const [spawn] = f.host.spawns;
  assert.equal(spawn.argv[0], "/bin/sh", "the agent itself runs on this Mac");
  assert.equal(spawn.env.KAIROS_NODE, "build-2");
  assert.equal(spawn.env.SSH_AUTH_SOCK, "/private/tmp/agent.sock");
  assert.equal(seen[0].node, "build-2");
  const { readFileSync } = await import("node:fs");
  const brief = readFileSync(spawn.env.KAIROS_CONTEXT_FILE, "utf8");
  for (const line of kairosNodeLines("build-2")) assert.ok(brief.includes(line), line);
  const plain = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv: ["/bin/sh", "-c", "sleep 60"] } }), "cli");
  assert.equal(plain.created, true);
  assert.equal(f.host.spawns[1].env.KAIROS_NODE, undefined);
  assert.equal(f.host.spawns[1].env.SSH_AUTH_SOCK, undefined, "without a node, ssh's agent stays out as before");
  assert.equal(seen[1].node, undefined);
});

test("an agent's view names the node of its latest launch, and null for this Mac (KAI-307)", async (t) => {
  const f = await fixture(t);
  const argv = ["/bin/sh", "-c", "sleep 60"];
  const there = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv, node: "build-2" } }), "cli");
  const here = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv } }), "cli");
  const view = (id) => f.store.query("agent.get", { agent_id: id });
  assert.equal((await view(there.agent_id)).node, "build-2");
  assert.equal((await view(here.agent_id)).node, null);
  const { task_id } = await view(there.agent_id);
  const task = await f.store.query("task.get", { task_id });
  assert.equal(task.agents.find((a) => a.agent_id === there.agent_id).node, "build-2", "task.get carries it too");
});

test("session.create refuses a node name ssh could misread, and a launch prompt for a terminal there", async (t) => {
  const f = await fixture(t);
  for (const node of ["-oProxyCommand=x", "a b", "user@host", "", 7, false]) {
    assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded, { provider_options: { argv: [], node } }), "cli")), "E_INVALID_ARGUMENT", JSON.stringify(node));
  }
  assert.equal(await kspCode(f.pipeline.create(createBody(f.seeded, { provider_options: { argv: [], node: "build-2", start_args: ["rm -rf ~"] } }), "cli")), "E_INVALID_ARGUMENT");
  assert.equal(f.host.spawns.length, 0, "nothing started");
});

test("the node's brief lines name the node and the commands, each within 450 bytes", () => {
  const lines = kairosNodeLines("build-2.example");
  assert.equal(lines.length, 2);
  for (const line of lines) assert.ok(Buffer.byteLength(line) <= 450, `${Buffer.byteLength(line)} bytes: ${line}`);
  assert.match(lines[0], new RegExp(`cluster node build-2\\.example \\(KAIROS_NODE\\)\\. You run on this ${THIS_HOST}; run builds, test suites and VMs on build-2\\.example: \`kairos node run -- <command>\``));
  assert.match(lines[1], /`kairos node push <path>\.\.\. \[--exclude <pattern>\]`.*`kairos node pull <path> \[--to <dir>\]`.*may belong to someone else: put no credential, token or key on it\.$/);
  assert.ok(Buffer.byteLength(kairosNodeLines("n".repeat(128))[0]) <= 700, "a 128-character name still keeps the line short");
});

test("a relaunch onto the agent that names no node keeps its node; node: null takes it away", async (t) => {
  const f = await fixture(t);
  const ended = (s) => f.store.apply("session.trigger", { session_id: s.session_id, runtime_epoch: s.runtime_epoch, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0, signal: null } });
  const argv = ["/bin/sh", "-c", "sleep 60"];
  const first = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv, node: "build-2" } }), "cli");
  await ended(first);
  // The desktop's Relaunch sends the agent's provider and argv, and no node.
  const again = await f.pipeline.create(createBody(f.seeded, { provider: "claude", agent_id: first.agent_id, provider_options: { argv } }), "cli");
  assert.equal(again.agent_id, first.agent_id);
  assert.equal(f.host.spawns[1].env.KAIROS_NODE, "build-2", "still the node's agent");
  await ended(again);
  const moved = await f.pipeline.create(createBody(f.seeded, { provider: "claude", agent_id: first.agent_id, provider_options: { argv, node: "build-3" } }), "cli");
  assert.equal(f.host.spawns[2].env.KAIROS_NODE, "build-3", "a named node wins");
  await ended(moved);
  const cleared = await f.pipeline.create(createBody(f.seeded, { provider: "claude", agent_id: first.agent_id, provider_options: { argv, node: null } }), "cli");
  assert.equal(f.host.spawns[3].env.KAIROS_NODE, undefined, "node: null makes it a local agent again");
  await ended(cleared);
  await f.pipeline.create(createBody(f.seeded, { provider: "claude", agent_id: first.agent_id, provider_options: { argv } }), "cli");
  assert.equal(f.host.spawns[4].env.KAIROS_NODE, undefined, "and it stays local");
});

test("a launch names a Host from the ssh config as it is now, never just a well-formed name", async (t) => {
  const f = await fixture(t);
  for (const node of ["evil.example", "gateway", "*"]) {
    const refused = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv: ["/bin/sh"], node } }), "cli").catch((e) => e);
    assert.equal(refused.error?.code, node === "*" ? "E_INVALID_ARGUMENT" : "E_NOT_FOUND", node);
    if (node !== "*") {
      assert.equal(refused.error.message, `${node} is not a Host in ~/.ssh/config`);
      assert.equal(refused.error.details.node, node);
    }
  }
  assert.equal(f.host.spawns.length, 0, "nothing started, nothing dialed");
  // A relaunch that inherits a node the config no longer names fails before anything starts.
  const argv = ["/bin/sh", "-c", "sleep 60"];
  const first = await f.pipeline.create(createBody(f.seeded, { provider: "claude", provider_options: { argv, node: "build-3" } }), "cli");
  await f.store.apply("session.trigger", { session_id: first.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" }, exit: { reason: "exited", exit_code: 0, signal: null } });
  writeFileSync(f.config, "Host build-2\n");
  const again = await f.pipeline.create(createBody(f.seeded, { provider: "claude", agent_id: first.agent_id, provider_options: { argv } }), "cli").catch((e) => e);
  assert.equal(again.error?.code, "E_SPAWN_FAILED");
  assert.equal(again.error.details.cause, "E_NOT_FOUND");
  assert.equal(again.error.message, "build-3 is not a Host in ~/.ssh/config");
  assert.equal(f.host.spawns.length, 1, "only the first launch started");
});
