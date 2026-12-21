// KAI-191 (M12 section 13): a node's CPU and memory over one ssh session. The script below prints a
// block about every two seconds; each block carries its own CPU interval, so a lost block loses nothing
// else. macOS has no cumulative CPU counters on its command line, so `iostat` measures there; Linux
// reads /proc/stat twice. The memory text stays raw: kairosd parses it as it parses this Mac's.
import { shellQuote } from "./ssh.js";

/** A stream ends itself after about half an hour, so one whose reader vanished cannot run on. The reader starts another. */
const MAX_BLOCKS = 900;

const SCRIPT = `LC_ALL=C; PATH=/usr/bin:/bin:/usr/sbin:/sbin; export LC_ALL PATH
n=0; w=1; os=$(uname -s)
while [ $n -lt ${MAX_BLOCKS} ]; do
if [ "$os" = Darwin ]; then
out="cores $(sysctl -n hw.ncpu)
total $(sysctl -n hw.memsize)
cpu $(iostat -C -n 0 -w $w -c 2 | tail -n 1)
$(vm_stat)
$(sysctl -n vm.swapusage)"
elif [ "$os" = Linux ]; then
a=$(head -n 1 /proc/stat); sleep $w
out="cores $(grep -c ^processor /proc/cpuinfo)
before $a
after $(head -n 1 /proc/stat)
$(cat /proc/meminfo)"
else exit 3; fi
printf "@kairos-sample %s\\n%s\\n@kairos-end\\n" "$os" "$out" || exit 0
n=$((n+1)); w=2
done`;

/** One shell line for the node, whatever the account's login shell is. */
export const SAMPLE_COMMAND = `/bin/sh -c ${shellQuote(SCRIPT)}`;

export type NodeSample = {
  os: "Darwin" | "Linux";
  cores: number;
  /** Busy and total CPU time since the block before, in any unit. */
  cpu: { busy: number; total: number };
  /** Physical memory in bytes; null on Linux, where `text` holds it. */
  memoryTotal: number | null;
  /** The block's raw text: vm_stat and vm.swapusage on macOS, /proc/meminfo on Linux. */
  text: string;
};

/** user, nice, system, idle, iowait, irq, softirq, steal; guest time is already inside user. */
function procStat(line: string | undefined): { busy: number; total: number } | null {
  const t = line === undefined ? [] : line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (t.length < 4 || t.some((n) => !Number.isFinite(n))) return null;
  const total = t.reduce((sum, n) => sum + n, 0);
  return { busy: total - t[3]! - (t[4] ?? 0), total };
}

export function parseSample(os: string, text: string): NodeSample | null {
  const field = (key: string) => new RegExp(`^${key} (.+)$`, "m").exec(text)?.[1];
  const cores = Number(field("cores"));
  if (!Number.isSafeInteger(cores) || cores < 1) return null;
  if (os === "Darwin") {
    const memoryTotal = Number(field("total"));
    const [user, system, idle] = (field("cpu") ?? "").trim().split(/\s+/).map(Number);
    if (!Number.isSafeInteger(memoryTotal) || memoryTotal <= 0) return null;
    if (![user, system, idle].every((n) => n !== undefined && Number.isFinite(n))) return null;
    return { os, cores, cpu: { busy: user! + system!, total: user! + system! + idle! }, memoryTotal, text };
  }
  if (os !== "Linux") return null;
  const before = procStat(field("before"));
  const after = procStat(field("after"));
  if (before === null || after === null) return null;
  return { os, cores, cpu: { busy: Math.max(0, after.busy - before.busy), total: Math.max(0, after.total - before.total) }, memoryTotal: null, text };
}

const MAX_BUFFER = 256 * 1024;

/** Cuts the stream into samples. Text outside a block (a login message) and a block it cannot read are skipped. */
export class SampleReader {
  #buffer = "";

  push(chunk: string): NodeSample[] {
    this.#buffer += chunk;
    const samples: NodeSample[] = [];
    let end = 0;
    for (const match of this.#buffer.matchAll(/^@kairos-sample (\w+)\n([\s\S]*?)\n@kairos-end\n/gm)) {
      const sample = parseSample(match[1]!, match[2]!);
      if (sample !== null) samples.push(sample);
      end = match.index + match[0].length;
    }
    this.#buffer = this.#buffer.slice(end).slice(-MAX_BUFFER);
    return samples;
  }
}
