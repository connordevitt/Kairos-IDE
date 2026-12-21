// KAI-191: stand-ins for `security` and `ssh` on a cluster node, for the link's tests.
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `/usr/bin/security`'s few commands over a JSON file. Every call's arguments go to `log`. */
export function fakeSecurity(dir) {
  const bin = join(dir, "security");
  const log = join(dir, "security.log");
  writeFileSync(log, "");
  writeFileSync(bin, `#!${process.execPath}
const fs = require("node:fs");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, argv.join(" ") + "\\n");
const words = (line) => [...line.matchAll(/"([^"]*)"|(\\S+)/g)].map((m) => m[1] ?? m[2]);
const load = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const opt = (w, f) => w[w.indexOf(f) + 1];
if (argv[0] === "find-generic-password") {
  const item = load(argv.at(-1)).items[opt(argv, "-s") + "/" + opt(argv, "-a")];
  if (item === undefined) process.exit(44);
  console.log(item);
} else if (argv[0] === "-i") {
  for (const line of fs.readFileSync(0, "utf8").split("\\n").filter(Boolean)) {
    const w = words(line);
    const file = w.at(-1);
    if (w[0] === "create-keychain") fs.writeFileSync(file, JSON.stringify({ password: opt(w, "-p"), items: {} }));
    else if (w[0] === "unlock-keychain") { if (load(file).password !== opt(w, "-p")) console.error("security: SecKeychainUnlock: The user name or passphrase you entered is not correct."); }
    else if (w[0] === "add-generic-password") { const k = load(file); k.items[opt(w, "-s") + "/" + opt(w, "-a")] = opt(w, "-w"); fs.writeFileSync(file, JSON.stringify(k)); }
  }
}
`);
  chmodSync(bin, 0o755);
  return { bin, log };
}

/**
 * The node as ssh reaches it: a home folder with an installed `kairos` (the real CLI, on `support`),
 * and an `ssh` that runs commands there and forwards sockets as sshd does: it refuses to replace one.
 */
export function fakeNode(dir, { support, cli }) {
  const home = join(dir, "node-home");
  const log = join(dir, "ssh.log");
  const ensured = join(dir, "ensured");
  writeFileSync(log, "");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  mkdirSync(join(home, "rt", "bin"), { recursive: true });
  const script = (name, text) => { writeFileSync(join(home, "rt", "bin", name), `#!/bin/sh\n${text}\n`); chmodSync(join(home, "rt", "bin", name), 0o755); };
  script("kairos", `exec "${process.execPath}" "${cli}" "$@" --support "${support}"`);
  script("kairos-services", `echo "$@" >> "${ensured}"`);
  symlinkSync(join(home, "rt", "bin", "kairos"), join(home, ".local", "bin", "kairos"));
  const ssh = join(dir, "ssh.cjs");
  writeFileSync(ssh, `
const fs = require("node:fs"), net = require("node:net"), cp = require("node:child_process");
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, process.pid + " " + argv.join(" ") + "\\n");
if (!argv.includes("-N")) {
  const child = cp.spawn("/bin/sh", ["-c", argv.at(-1)], { stdio: "inherit", env: { ...process.env, HOME: ${JSON.stringify(home)} } });
  child.on("close", (code) => process.exit(code ?? 255));
} else {
  const pipe = (at, to) => net.createServer((near) => { const far = net.connect(to); for (const [a, b] of [[near, far], [far, near]]) { a.on("error", () => b.destroy()); a.on("close", () => b.destroy()); a.pipe(b); } })
    .on("error", () => { console.error("remote port forwarding failed for listen path " + at); process.exit(255); }).listen(at);
  const [localEnd, peerThere] = argv[argv.indexOf("-L") + 1].split(":");
  const [farEnd, peerHere] = argv[argv.indexOf("-R") + 1].split(":");
  fs.rmSync(localEnd, { force: true });
  pipe(localEnd, peerThere);
  pipe(farEnd, peerHere);
}
`);
  return { home, log, ensured, ssh };
}
