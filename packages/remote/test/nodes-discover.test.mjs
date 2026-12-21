// KAI-191 (M12 section 13): which SSH aliases are nodes behind a tailnet desktop. Real config files in a
// temporary home, and a fake `ssh -G`. A broken config gives fewer nodes, never an error.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { MAX_ALIASES, desktopFor, jumpHost, readAliases, resolveAliases } from "@kairos/remote";

function homeWith(t, files) {
  const home = mkdtempSync(join(tmpdir(), "kn-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  return home;
}

/** A fake `ssh -G`: `{ alias: [hostname, proxyjump?] }`; any other name means itself, as in ssh. */
function sshG(table, asked = []) {
  return async (_file, args) => {
    assert.equal(args[0], "-G");
    asked.push(args[1]);
    const [host, jump] = table[args[1]] ?? [args[1]];
    return { code: 0, stdout: `user me\nhostname ${host}\nport 22\n${jump === undefined ? "" : `proxyjump ${jump}\n`}`, stderr: "", timedOut: false };
  };
}

const device = (over) => ({ id: "n1", name: "Gateway", dnsName: "gateway.example-tailnet.ts.net", os: "macOS", desktop: true, online: true, self: false, foreign: true, lastSeen: null, tailscaleIps: ["100.64.0.7", "fd7a:115c:a1e0::7"], ...over });

test("readAliases: plain Host names, with Include files, quotes, and no pattern or dash name", (t) => {
  const home = homeWith(t, {
    ".ssh/config": [
      "# Host commented-out", "Include conf.d/*.conf", "Include ~/extra.conf missing.conf", "Host gateway build-2 # a note",
      "  HostName 192.0.2.2", "host=build-3", "HOST \"build-4\" *.example !skip web-? -oProxyCommand=x a/b", "Host *", "Match host foo", "Host build-2",
    ].join("\r\n"),
    ".ssh/conf.d/b.conf": "Host included-b\n",
    ".ssh/conf.d/a.conf": "Host included-a\nInclude ~/.ssh/config\n",
    ".ssh/conf.d/ignored.txt": "Host ignored\n",
    "extra.conf": "Host extra",
  });
  assert.deepEqual(readAliases(home), ["included-a", "included-b", "extra", "gateway", "build-2", "build-3", "build-4"], "an Include loop ends");
});

test("readAliases: no file, a folder, or binary text give no alias, and the number is capped", (t) => {
  assert.deepEqual(readAliases(homeWith(t, {})), []);
  assert.deepEqual(readAliases(homeWith(t, { ".ssh/config/x": "" })), []);
  assert.deepEqual(readAliases(homeWith(t, { ".ssh/config": "\u0000\u0001 Host\nHost\nInclude\nInclude [\nHost \"open\n" })), ["open"]);
  assert.equal(readAliases(homeWith(t, { ".ssh/config": Array.from({ length: 500 }, (_, i) => `Host h${i}`).join("\n") })).length, MAX_ALIASES);
});

test("jumpHost reads every spelling of a hop", () => {
  for (const [hop, host] of [["gateway", "gateway"], ["me@gateway:2222", "gateway"], ["ssh://me@gateway:22/", "gateway"], ["me@[fd7a::7]:22", "fd7a::7"]]) assert.equal(jumpHost(hop), host);
});

test("resolveAliases: a jump, a chain of jumps, a direct host; the way in is left out", async () => {
  const runner = sshG({
    tunnel: ["100.64.0.7"], "build-2": ["192.0.2.2", "tunnel"], "build-3": ["192.0.2.3", "me@tunnel:22,build-2"], "build-4": ["192.0.2.4", "build-2"],
    direct: ["gateway.example-tailnet.ts.net", "none"], six: ["192.0.2.6", "me@[fd7a:115c:a1e0::7]:22"], loop: ["192.0.2.9", "loop"],
  });
  assert.deepEqual(await resolveAliases(runner, ["tunnel", "build-2", "build-3", "build-4", "direct", "six", "loop", "-oProxyCommand=x"]), [
    { node: "build-2", host: "192.0.2.2", jump: "100.64.0.7" },
    { node: "build-3", host: "192.0.2.3", jump: "100.64.0.7" },
    { node: "build-4", host: "192.0.2.4", jump: "100.64.0.7" },
    { node: "direct", host: "gateway.example-tailnet.ts.net", jump: null },
    { node: "six", host: "192.0.2.6", jump: "fd7a:115c:a1e0::7" },
  ]);
});

test("resolveAliases: a refused config gives nothing, and time out leaves the rest out", async () => {
  const failing = async () => ({ code: 255, stdout: "", stderr: "Bad configuration option", timedOut: false });
  assert.deepEqual(await resolveAliases(failing, ["a", "b"]), []);
  assert.deepEqual(await resolveAliases(async () => { throw new Error("no ssh"); }, ["a"]), []);
  let clock = 0;
  const asked = [];
  const slow = async (...call) => { clock += 600; return sshG({}, asked)(...call); };
  const found = await resolveAliases(slow, Array.from({ length: 40 }, (_, i) => `h${i}`), { timeoutMs: 1_000, now: () => clock });
  assert.ok(asked.length <= 8, `only the first batch is asked: ${asked.length}`);
  assert.equal(found.length, asked.length);
});

test("desktopFor: by MagicDNS name, Tailscale IP, or an own device's short name; never this Mac or a phone", () => {
  const at = (jump, devices = [device()]) => desktopFor({ node: "build-2", host: "192.0.2.2", jump }, devices)?.id ?? null;
  assert.equal(at("Gateway.example-tailnet.ts.net."), "n1");
  assert.equal(at("100.64.0.7"), "n1");
  assert.equal(at("FD7A:115C:A1E0::7"), "n1");
  assert.equal(at("gateway"), null, "a shared machine's short name does not resolve");
  assert.equal(at("gateway", [device({ foreign: false })]), "n1");
  assert.equal(at("192.0.2.1"), null);
  assert.equal(at("100.64.0.7", [device({ self: true })]), null);
  assert.equal(at("100.64.0.7", [device({ desktop: false, os: "iOS" })]), null);
  assert.equal(desktopFor({ node: "gw", host: "100.64.0.7", jump: null }, [device()])?.id, "n1");
});
