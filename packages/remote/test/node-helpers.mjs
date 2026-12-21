// A node without ssh: an executable that takes ssh's arguments, drops everything up to `--`, and gives
// the remaining command to a local shell as sshd would, with a home folder of its own.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { nodeRunner } from "@kairos/remote";

/** zsh is a Mac node's login shell; Linux CI machines may not have it, and then its variants are skipped. */
export const ZSH = existsSync("/bin/zsh") ? "/bin/zsh" : null;
/** A test option that skips a test needing `shell` where it is not installed. */
export const needs = (shell) => ({ skip: existsSync(shell) ? false : `${shell} is not installed here` });

export function fakeNode(t, { shell = ZSH ?? "/bin/sh", queue = false } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kairos-node-")));
  const home = join(dir, "home");
  mkdirSync(home);
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ssh = join(dir, "ssh");
  const down = join(dir, "down");
  writeFileSync(ssh, `#!/bin/sh
[ -e '${down}' ] && { echo 'ssh: connect to host build-2 port 22: Operation timed out' >&2; exit 255; }
while [ $# -gt 0 ]; do a=$1; shift; [ "$a" = -- ] && break; done
cd '${home}' && exec env -i HOME='${home}' SHELL='${shell}' PATH=/usr/bin:/bin:/usr/sbin:/sbin ${shell} -c "$1"
`);
  chmodSync(ssh, 0o755);
  const root = queue ? join(dir, "job folder's") : null;
  if (root !== null) for (const name of ["queue/running", "queue/done", "queue/rejected", "out", "work"]) mkdirSync(join(root, name), { recursive: true });
  return {
    dir, home, ssh, root, node: "build-2", down,
    config: root === null ? {} : { queue: root },
    /** A Runner whose ssh is the stand-in. */
    runner: (_file, args, opts) => nodeRunner(ssh, args, opts),
    /** A spawn that starts the stand-in for /usr/bin/ssh and anything else as asked. */
    spawn: (file, args, opts) => nodeSpawn(file === "/usr/bin/ssh" ? ssh : file, args, opts),
  };
}
