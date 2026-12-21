// KAI-191: which screens a node offers. Only ports that greet as VNC or VM desktops Kairos set up (never
// connected to), only this account's, and a Mac whose Screen Sharing leaves the account out is listed
// as not available, with the reason.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { NOT_ALLOWED, SCREENS_SCRIPT, listScreens, parseScreens, passwordNote } from "@kairos/remote";

test("parseScreens reads its own lines and skips the rest", () => {
  assert.deepEqual(parseScreens("build-2", "Welcome\n5900 node no\n5901 vm yes ubuntu desktop\n5902 vm yes\n99999 vm yes x\n5903 vm maybe\n"), [
    { label: "build-2", kind: "node", port: 5900, available: false, note: NOT_ALLOWED },
    { label: "ubuntu desktop", kind: "vm", port: 5901, available: true, note: null },
    { label: "VM on port 5902", kind: "vm", port: 5902, available: true, note: null },
  ]);
  assert.equal(parseScreens("build-2", `5901 vm yes a\u001b[31mb${"x".repeat(200)}`)[0].label.length, 80);
  assert.equal(parseScreens("build-2", Array.from({ length: 40 }, (_, i) => `${5901 + i} vm yes`).join("\n")).length, 16);
});

test("a VM with a kept password says where it is, and never what it is", () => {
  const [screen] = parseScreens("build-2", "5901 vm pw ubuntu desktop\n");
  assert.deepEqual(screen, { label: "ubuntu desktop", kind: "vm", port: 5901, available: true, note: passwordNote("build-2", 5901) });
  assert.match(screen.note, /ssh build-2 cat \.kairos-node\/screens\/5901\.password/);
  assert.doesNotMatch(SCREENS_SCRIPT, /cat [^|]*\.password/, "the script only tests that the file exists");
});

test("listScreens answers null only when the node did not", async () => {
  const home = process.env.TMPDIR ?? "/tmp";
  const say = (result) => listScreens(async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result }), "build-2", { home });
  assert.deepEqual(await say({}), []);
  assert.equal(await say({ code: 255 }), null);
  assert.equal((await say({ stdout: "5901 vm yes a\n" })).length, 1);
});

test("the script is valid for the node's shell", () => {
  execFileSync("/bin/sh", ["-n", "-c", SCREENS_SCRIPT]);
});

const has = (command) => { try { execFileSync("/bin/sh", ["-c", `command -v ${command}`], { stdio: "ignore" }); return true; } catch { return false; } };

/** Listens on a free loopback port in the VM screen range, counting connections; each gets `greeting`. */
async function fakeServer(t, greeting, taken) {
  for (let port = 5990; port < 6000; port++) {
    if (taken.includes(port)) continue;
    const server = createServer();
    const listening = await new Promise((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(port, "127.0.0.1", () => resolve(true));
    });
    if (!listening) continue;
    const fake = { port, connections: 0 };
    server.on("connection", (socket) => { fake.connections++; socket.on("error", () => {}); socket.end(greeting); });
    t.after(() => server.close());
    taken.push(port);
    return fake;
  }
  throw new Error("no free port in 5990-5999");
}

test("a VM desktop Kairos set up is listed without a connection; any other port must greet as VNC", {
  skip: !has("nc") ? "nc is not installed here" : !has("lsof") && !has("ss") ? "neither lsof nor ss is installed here" : false,
}, async (t) => {
  // TigerVNC counts every connection that does not log in toward blocking its address, and every tunnel
  // connection arrives from the same loopback address: a check that connects would lock the user out.
  const home = mkdtempSync(join(tmpdir(), "kai-screens-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const taken = [];
  const kept = await fakeServer(t, "RFB 003.008\n", taken);
  const other = await fakeServer(t, "RFB 003.008\n", taken);
  const web = await fakeServer(t, "HTTP/1.1 400 Bad Request\r\n\r\n", taken);
  mkdirSync(join(home, ".kairos-node", "screens"), { recursive: true });
  writeFileSync(join(home, ".kairos-node", "screens", `${kept.port}`), "ubuntu desktop\n");
  writeFileSync(join(home, ".kairos-node", "screens", `${kept.port}.password`), "abcdefgh", { mode: 0o600 });
  const { stdout } = await promisify(execFile)("/bin/sh", ["-c", SCREENS_SCRIPT], { env: { ...process.env, HOME: home }, timeout: 30_000 });
  const lines = stdout.split("\n").filter((line) => taken.includes(Number(line.split(" ")[0])));
  assert.deepEqual(lines.sort(), [`${kept.port} vm pw ubuntu desktop`, `${other.port} vm yes `].sort());
  assert.equal(kept.connections, 0, "the kept desktop was never connected to");
  assert.ok(other.connections >= 1, "an unknown server is checked for a VNC greeting");
  assert.ok(web.connections >= 1, "and one that does not greet as VNC is left out");
  assert.doesNotMatch(stdout, /abcdefgh/);
});
