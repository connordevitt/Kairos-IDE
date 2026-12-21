// KAI-191 (M12 section 13): the one way Kairos starts ssh. A name that ssh could read as an option is
// refused, the command is one argument, and ssh's own failure is told apart from the command's.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { controlDir, isNodeName, runOnNode, shellQuote, sshCommand } from "@kairos/remote";

test("a node name is a plain Host alias", () => {
  for (const good of ["build3", "build-2", "a.b_c", "10.0.0.2"]) assert.equal(isNodeName(good), true, good);
  for (const bad of ["", "-oProxyCommand=x", "a b", "user@host", "a;b", "*", "a/b", "n".repeat(129), null, 2]) assert.equal(isNodeName(bad), false, String(bad));
  assert.throws(() => sshCommand("-oProxyCommand=x", "true"), TypeError);
});

test("sshCommand never prompts, keeps the command whole, and ends the options before it", () => {
  const argv = sshCommand("build-2", "echo 'a b'; uptime", { home: "/h" });
  assert.deepEqual(argv.slice(-4), ["-T", "build-2", "--", "echo 'a b'; uptime"]);
  assert.ok(argv.includes("BatchMode=yes"));
  assert.ok(argv.includes("ControlPath=/h/.cache/kairos/ssh/%C"));
  const own = sshCommand("build-2", "top", { shared: false, tty: true });
  assert.ok(own.includes("-tt") && own.includes("ControlPath=none") && own.includes("ControlMaster=no"));
});

test("shellQuote survives a POSIX shell", () => {
  for (const word of ["plain", "a b", "it's", "$(id)", "`id`", "a\nb", "", "\\", "*"]) {
    assert.equal(execFileSync("/bin/sh", ["-c", `printf %s ${shellQuote(word)}`], { encoding: "utf8" }), word);
  }
});

test("runOnNode: exit 255, a timeout and a failed start mean unreachable; any other code is the command's", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kn-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (result) => runOnNode(async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result }), "build-2", "true", { timeoutMs: 1_000, home });
  assert.equal((await run({})).unreachable, false);
  assert.equal((await run({ code: 3 })).unreachable, false);
  for (const failed of [{ code: 255 }, { code: null }, { code: null, timedOut: true }]) assert.equal((await run(failed)).unreachable, true);
  assert.equal(statSync(controlDir(home)).mode & 0o777, 0o700);
});

test("shellQuote keeps words that zsh or sh would expand or read as an assignment", async () => {
  const { execFileSync } = await import("node:child_process");
  const words = ["=ls", "A=b", "x=$(id)", "~root", "plain-word_1.2:3,4/5@6%7+8"];
  for (const shell of ["/bin/sh", "/bin/zsh"].filter((path) => existsSync(path))) {
    const line = `printf '%s\\n' ${words.map(shellQuote).join(" ")}`;
    assert.deepEqual(execFileSync(shell, ["-c", line], { encoding: "utf8" }).split("\n").slice(0, -1), words, shell);
  }
  assert.equal(shellQuote("A=b"), "'A=b'", "a first word with = would set a variable");
  assert.equal(shellQuote("build-2"), "build-2");
});
