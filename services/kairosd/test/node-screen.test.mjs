// KAI-191: node.screen.open against a stand-in for `ssh -W`: bytes pass both ways, the port is loopback
// only, a second request shares the tunnel, an unused one closes, and stop leaves no process behind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { NodeScreens, registerNodeScreen } from "../dist/nodes/screen.js";

const VM = { label: "ubuntu", kind: "vm", port: 5901, available: true, note: null };
/** Greets like a VNC server, then echoes. */
const echo = (children) => () => { const child = spawn("/bin/sh", ["-c", "printf 'RFB 003.008\\n'; exec cat"], { stdio: ["pipe", "pipe", "ignore"] }); children.push(child); return child; };
const gone = async (child) => { if (child.exitCode === null && child.signalCode === null) await once(child, "exit"); };
const refused = async (port) => { const s = connect(port, "127.0.0.1"); const [error] = await once(s, "error"); return error.code; };

test("a screen opens on loopback, carries bytes both ways, and is shared", async (t) => {
  const children = [];
  let asked = 0;
  const screens = new NodeScreens({ aliases: () => ["build-2"], screens: async () => { asked += 1; return [VM]; }, pipe: echo(children) });
  t.after(() => screens.stop());
  const [first, second] = await Promise.all([screens.open("build-2", 5901), screens.open("build-2", 5901)]);
  assert.equal(first.url, `vnc://127.0.0.1:${first.local_port}`);
  assert.equal(second.local_port, first.local_port);
  assert.deepEqual([first.reused, second.reused, asked], [false, true, 1]);
  const socket = connect(first.local_port, "127.0.0.1");
  let got = "";
  socket.on("data", (d) => { got += d; });
  await once(socket, "connect");
  socket.write("RFB 003.008\n");
  while (got.length < 24) await once(socket, "data");
  assert.equal(got, "RFB 003.008\nRFB 003.008\n");
  socket.destroy();
  await gone(children[0]);
});

test("an unused screen closes, and one in use stays", async (t) => {
  const children = [];
  const screens = new NodeScreens({ aliases: () => ["build-2"], screens: async () => [VM], pipe: echo(children), idleMs: 60 });
  t.after(() => screens.stop());
  const { local_port } = await screens.open("build-2", 5901);
  const socket = connect(local_port, "127.0.0.1");
  await once(socket, "data");
  await wait(200);
  assert.equal((await screens.open("build-2", 5901)).local_port, local_port, "in use for longer than the idle time");
  socket.destroy();
  await gone(children[0]);
  await wait(250);
  assert.equal(await refused(local_port), "ECONNREFUSED");
  assert.equal((await screens.open("build-2", 5901)).reused, false);
});

test("stop ends the ssh processes and the listener", async () => {
  const children = [];
  const screens = new NodeScreens({ aliases: () => ["build-2"], screens: async () => [VM], pipe: echo(children) });
  const { local_port } = await screens.open("build-2", 5901);
  const socket = connect(local_port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "data");
  await screens.stop();
  await gone(children[0]);
  assert.equal(await refused(local_port), "ECONNREFUSED");
});

test("refusals name the cause, and a failed open can be tried again", async (t) => {
  let answer = null;
  const screens = new NodeScreens({ aliases: () => ["build-2"], screens: async () => answer, pipe: echo([]) });
  t.after(() => screens.stop());
  const code = (port) => screens.open("build-2", port).then(() => "opened", (e) => e.error.code);
  assert.equal(await code(5901), "E_NODE_UNREACHABLE");
  answer = [{ label: "build-2", kind: "node", port: 5900, available: false, note: "admins only" }];
  assert.equal(await code(5901), "E_NOT_FOUND");
  assert.equal(await code(5900), "E_INVALID_ARGUMENT");
  answer = [VM];
  assert.equal(await code(5901), "opened");
  assert.equal(await screens.open("example.com", 5901).then(() => "opened", (e) => e.error.code), "E_NOT_FOUND", "only a Host from the SSH config");
});

test("the handler checks the name and the port before it runs anything", async () => {
  const handlers = new HandlerRegistry();
  const screens = registerNodeScreen(handlers, new NodeScreens({ aliases: () => ["build-2"], screens: async () => assert.fail("asked the node") }));
  const call = (body) => Promise.resolve().then(() => handlers.get("node.screen.open").handler({}, body));
  for (const body of [{ node: "-oProxyCommand=x", port: 5901 }, { node: "build-2", port: 0 }, { node: "build-2", port: "5901" }]) {
    await assert.rejects(call(body), (e) => e.error.code === "E_INVALID_ARGUMENT");
  }
  await screens.stop();
});
