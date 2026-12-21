// KAI-191 (M21 section 6.2), end to end: `kairos node link` joins this Mac to a Kairos on a computer
// only SSH reaches. Two in-process kairosd, the real CLI on both ends, and stand-ins for ssh (it runs
// commands and forwards sockets, as sshd does) and for `security`. Covers the approval, links both
// ways, a lost connection, a restart of the node's kairosd without a new approval, and the end of a link.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, run } from "@kairos/cli";
import { ksp } from "@kairos/ksp";
import { readNodeConfig } from "@kairos/remote";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { NodeService } from "../../../services/kairosd/dist/nodes/service.js";
import { memoryKeyStore } from "../../../services/kairosd/dist/sync/host-key.js";
import { OwnKeychain } from "../../../services/kairosd/dist/sync/own-keychain.js";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";
import { fakeNode, fakeSecurity } from "../../../services/kairosd/test/node-link-helpers.mjs";
import { engineBackedIdentity } from "../../../services/kairosd/test/peer-helpers.mjs";
import { cmd, ownSupport, webDir } from "../../../services/kairosd/test/remote-helpers.mjs";

const LAPTOP = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70a001";
const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, check, ms = 40_000) {
  const deadline = Date.now() + ms;
  for (let last; ;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
    await sleep(100);
  }
}

async function boot(support, traces, extra) {
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: (line) => traces.push(line),
    remoteAdapter: async () => null, remoteWebDir: webDir(support), remoteSpawn: () => ({ on() {}, kill() {} }),
    peerTailnet: { read: async () => ({ state: "not_installed", note: "Tailscale is not installed", tailnet: null }) },
    ...extra,
  });
  const token = client.readToken(support);
  (await client.waitForReady(socketPath(support), token, { deadlineMs: 15_000 })).client.close();
  const desk = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await desk.hello({ token, role: "desktop", capabilities: ["event.push"] })).ok, true);
  return {
    ok: async (type, body = {}) => {
      const res = await desk.request(type, body);
      assert.equal(res.ok, true, `${type}: ${JSON.stringify(res.error)}`);
      return res.body;
    },
    stop: async () => {
      desk.close();
      daemon.stop();
      await daemon.stopped;
    },
  };
}

test("kairos node link: one approval, links both ways, and comes back after a drop and a restart", { timeout: 240_000 }, async (t) => {
  const here = ownSupport();
  const there = ownSupport();
  const dir = dirname(there);
  const traces = [];
  const security = fakeSecurity(dir);
  const node = fakeNode(dir, { support: there, cli: CLI });
  const home = join(dir, "laptop-home");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "config"), "Host build-2\n  HostName 192.0.2.2\n");
  const passwords = memoryKeyStore();
  const bootNode = () => boot(there, traces, {
    peerLabel: () => "Build 2", testOwnKeychain: new OwnKeychain(join(there, "keys", "kairos.keychain-db"), security.bin),
    peerGithub: { user: async () => { throw Object.assign(new Error("no gh"), { code: "E_GH_MISSING" }); } },
  });
  let far = await bootNode();
  const identity = await engineBackedIdentity(LAPTOP);
  const laptop = await boot(here, traces, {
    peerLabel: () => "Laptop", peerIdentity: () => identity, peerGithub: { user: async () => ({ login: "fixture", id: 42 }) },
    testNodes: new NodeService({ home }), testNodePasswords: passwords,
    testNodeSpawn: (_file, args, options) => spawn(process.execPath, [node.ssh, ...args], options),
  });
  t.after(async () => {
    await laptop.stop();
    for (const pid of tunnels()) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "no link process outlives kairosd");
    await far.stop();
    for (const support of [here, there]) rmSync(dirname(support), { recursive: true, force: true });
  });
  const cli = async (...argv) => {
    const out = [];
    const code = await run([...argv, "--support", here], { io: { out: (text) => out.push(text), err: (text) => out.push(text) } });
    return { code, text: out.join("") };
  };
  const link = async () => (await laptop.ok("node.link", { ...cmd({}), node: "build-2" })).link;
  const member = async (mac, hostId) => (await mac.ok("peer.list")).members.find((m) => m.host_id === hostId);

  const off = await cli("node", "link", "build-2");
  assert.equal(off.code, EXIT.refused);
  assert.match(off.text, /Turn sync on/);
  assert.equal((await cli("node", "link", "build-2", "--off")).code, EXIT.ok);

  await laptop.ok("peer.configure", cmd({ enabled: true }));
  const asked = await cli("node", "link", "build-2");
  assert.equal(asked.code, EXIT.ok, asked.text);
  let pending = await until("the request", async () => (await laptop.ok("peer.list")).pending_joins[0]);
  assert.match(asked.text, new RegExp(`waiting for your approval.*${pending.code}`));
  assert.equal(pending.label, "Build 2");
  assert.match(readFileSync(node.ensured, "utf8"), /^ensure\n/, "its services were started first");
  assert.equal(readNodeConfig(here, "build-2").link, true, "the choice outlives kairosd");

  // Not approved: asking again gets a new code at once, not the old answer.
  const refuse = async () => {
    await laptop.ok("peer.join_deny", cmd({ join_id: pending.join_id }));
    await until("the refusal", async () => (await link()).state === "failed");
  };
  const askAgain = async (what) => {
    const again = await cli("node", "link", "build-2");
    const next = (await laptop.ok("peer.list")).pending_joins[0];
    assert.ok(next, `${what}: ${again.text}`);
    assert.notEqual(next.join_id, pending.join_id);
    assert.match(again.text, new RegExp(`waiting for your approval.*${next.code}`), what);
    pending = next;
  };
  await refuse();
  await askAgain("over the open connection");

  // Its kairosd restarted meanwhile, so its key is locked and it cannot ask: the setup runs again first.
  await refuse();
  const setups = () => readFileSync(node.log, "utf8").split("peer link-setup").length - 1;
  const setupsBefore = setups();
  await far.stop();
  far = await bootNode();
  await askAgain("after the node's kairosd restarted");
  assert.ok(setups() > setupsBefore, "the setup ran again");

  await laptop.ok("peer.join_approve", cmd({ join_id: pending.join_id }));
  const linked = async () => (await link()).state === "connected" && (await member(far, LAPTOP))?.connected === true;
  await until("links both ways", linked);
  const { host_id: farHost } = await link();
  assert.match((await cli("node", "link", "build-2", "--status")).text, /^build-2: linked\n$/);

  // The connection drops: a new ssh process takes over.
  const tunnels = () => readFileSync(node.log, "utf8").split("\n").filter((line) => line.includes(" -N ")).map((line) => Number(line.split(" ")[0]));
  assert.match(readFileSync(node.log, "utf8"), / -N .*-o Compression=yes /, "the first sync is a long JSON log, so the link is compressed");
  const before = tunnels();
  process.kill(before.at(-1), "SIGKILL");
  await until("a new connection", () => tunnels().length > before.length);
  await until("the link after the drop", linked);

  // The node's kairosd restarts: its key is locked again until this Mac sends the password.
  await far.stop();
  far = await bootNode();
  await until("the link after a restart", linked, 90_000);
  assert.equal((await laptop.ok("peer.list")).pending_joins.length, 0, "without another approval");
  assert.equal((await link()).host_id, farHost, "as the same host");

  // The password went over stdin only: not in an argument, a log line or a trace.
  const password = await passwords.get("build-2");
  assert.match(password, /^[A-Za-z0-9_-]{43}$/);
  for (const [what, text] of [["ssh", readFileSync(node.log, "utf8")], ["security", readFileSync(security.log, "utf8")], ["trace", traces.join("\n")]]) assert.equal(text.includes(password), false, what);

  const ended = await cli("node", "link", "build-2", "--off");
  assert.match(ended.text, /not linked/);
  assert.equal(readNodeConfig(here, "build-2").link, undefined);
  await until("the node sees it end", async () => (await member(far, LAPTOP)).connected === false);
});
