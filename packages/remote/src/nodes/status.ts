// KAI-191 (M12 section 13): whether a node answers, and what kind of computer it is. Both are one short,
// read-only ssh call. A failure becomes a few plain words, because the sheet shows them as they are.
import type { Runner, RunResult } from "../runner.js";
import { runOnNode, shellQuote } from "./ssh.js";

export const PROBE_TIMEOUT_MS = 4_000;
export const FACTS_TIMEOUT_MS = 8_000;
const READY = "kairos-node-ready";

/** Why ssh did not reach the node. ssh's own text is matched, never shown. */
export function sshFailure(node: string, result: { stderr: string; timedOut: boolean }): string {
  const text = result.stderr;
  if (/host key verification failed|remote host identification has changed/i.test(text)) return `Its SSH host key is not trusted yet: run "ssh ${node}" once in Terminal`;
  if (/permission denied|too many authentication failures/i.test(text)) return `It refused your SSH key: "ssh ${node}" must work without a password`;
  if (/could not resolve/i.test(text)) return "Its name could not be found";
  if (/connection refused/i.test(text)) return "It refused the SSH connection";
  if (result.timedOut || /timed out/i.test(text)) return "It did not answer over SSH in time";
  return "SSH could not connect to it";
}

/** Null when the node answers and gives a shell, else why not. */
export async function probeNode(runner: Runner, node: string, options: { home?: string; timeoutMs?: number } = {}): Promise<string | null> {
  const { timeoutMs = PROBE_TIMEOUT_MS, ...rest } = options;
  const result = await runOnNode(runner, node, `echo ${READY}`, { timeoutMs, ...rest });
  if (result.unreachable) return sshFailure(node, result);
  return result.stdout.includes(READY) ? null : "Your account there gives no shell";
}

const SCRIPT = `LC_ALL=C; PATH=/usr/bin:/bin:/usr/sbin:/sbin; export LC_ALL PATH
echo "@arch $(uname -m)"
if [ "$(uname -s)" = Darwin ]; then
echo "@model $(sysctl -n hw.model)"
echo "@os macOS $(sw_vers -productVersion)"
else
echo "@model $(cat /sys/class/dmi/id/product_name 2>/dev/null || tr -d "\\000" < /proc/device-tree/model 2>/dev/null)"
echo "@os $( (. /etc/os-release && echo "$PRETTY_NAME") 2>/dev/null || uname -sr)"
fi
echo "@disk $(df -Pk "$HOME" | tail -n 1)"`;
export const STATUS_COMMAND = `/bin/sh -c ${shellQuote(SCRIPT)}`;

export type NodeFacts = { model: string | null; os: string | null; arch: string | null; disk_free_bytes: number | null };
export const NO_FACTS: NodeFacts = { model: null, os: null, arch: null, disk_free_bytes: null };

export function parseFacts(stdout: string): NodeFacts {
  const field = (key: string, max: number): string | null =>
    new RegExp(`^@${key} (.*)$`, "m").exec(stdout)?.[1]?.split("").filter((c) => c >= " " && c !== "\u007f").join("").trim().slice(0, max) || null;
  // `df -P`: device, blocks, used, available, capacity, mount. The device may hold spaces, so count from the percentage.
  const free = /\s(\d+)\s+\d+%\s/.exec(field("disk", 1_000) ?? "")?.[1];
  const bytes = free === undefined ? null : Number(free) * 1024;
  return { model: field("model", 128), os: field("os", 128), arch: field("arch", 32), disk_free_bytes: bytes !== null && Number.isSafeInteger(bytes) ? bytes : null };
}

/** What the node is, or why it did not answer. */
export async function readFacts(runner: Runner, node: string, options: { home?: string; timeoutMs?: number } = {}): Promise<{ facts: NodeFacts; failure: string | null }> {
  const { timeoutMs = FACTS_TIMEOUT_MS, ...rest } = options;
  const result: RunResult & { unreachable: boolean } = await runOnNode(runner, node, STATUS_COMMAND, { timeoutMs, ...rest });
  return result.unreachable ? { facts: NO_FACTS, failure: sshFailure(node, result) } : { facts: parseFacts(result.stdout), failure: null };
}
