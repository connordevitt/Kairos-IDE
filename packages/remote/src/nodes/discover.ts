// KAI-191 (M12 section 13): finds cluster nodes in the user's SSH config. A node is a plain `Host` alias
// whose ProxyJump leads to a tailnet desktop (its gateway), or whose HostName is that desktop. The
// aliases are read from the files, and `ssh -G` says what each one means, so ssh stays the judge of
// Match, Include, and wildcard rules. Nothing is written, nothing connects, and nothing here throws.
import { globSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { TailnetDevice } from "../devices.js";
import type { Runner } from "../runner.js";
import { NODE_NAME, SSH, isNodeName } from "./ssh.js";

export const MAX_ALIASES = 128;
const MAX_FILES = 64;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_INCLUDE_DEPTH = 8;
const MAX_JUMPS = 8;
const PARALLEL = 8;
export const DISCOVER_TIMEOUT_MS = 1_000;

/** One alias as ssh resolves it. `jump` is the HostName of the first computer ssh connects to, or null for a direct one. */
export type SshTarget = { node: string; host: string; jump: string | null };

/** An ssh_config line as its lower-case keyword and arguments (`Key value`, `Key=value`, quoted arguments). */
function parseLine(line: string): { key: string; args: string[] } | null {
  const match = /^\s*([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/.exec(line);
  if (match === null) return null;
  const args: string[] = [];
  for (const [, quoted, bare] of match[2]!.matchAll(/"([^"]*)"|([^\s"]+)/g)) {
    if (quoted === undefined && bare!.startsWith("#")) break;
    args.push(quoted ?? bare!);
  }
  return { key: match[1]!.toLowerCase(), args };
}

/** The plain `Host` aliases of `~/.ssh/config` and its Include files, in order. Patterns and unsafe names are skipped. */
export function readAliases(home: string = homedir()): string[] {
  const dir = join(home, ".ssh");
  const aliases = new Set<string>();
  const seen = new Set<string>();
  const read = (path: string, depth: number): void => {
    if (depth > MAX_INCLUDE_DEPTH || seen.size >= MAX_FILES || seen.has(path)) return;
    seen.add(path);
    let text: string;
    try {
      const stat = statSync(path);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return;
      text = readFileSync(path, "utf8");
    } catch {
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      const parsed = parseLine(line);
      if (parsed?.key === "host") {
        for (const name of parsed.args) if (aliases.size < MAX_ALIASES && isNodeName(name)) aliases.add(name);
      } else if (parsed?.key === "include") {
        for (const pattern of parsed.args) {
          const full = pattern.startsWith("~/") ? join(home, pattern.slice(2)) : isAbsolute(pattern) ? pattern : join(dir, pattern);
          let files: string[] = [];
          try { files = globSync(full).sort(); } catch { /* A pattern ssh would refuse names no file. */ }
          for (const file of files) read(file, depth + 1);
        }
      }
    }
  };
  read(join(dir, "config"), 0);
  return [...aliases];
}

/** The host in one ProxyJump hop: `[user@]host[:port]` or `ssh://[user@]host[:port]`. */
export function jumpHost(hop: string): string {
  const bare = hop.trim().replace(/^ssh:\/\//i, "").replace(/\/$/, "");
  const host = bare.slice(bare.lastIndexOf("@") + 1);
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  return bracketed !== null ? bracketed[1]! : host.replace(/:\d+$/, "");
}

/**
 * What every alias means. An alias that others jump through and that is reached directly is left out:
 * it is the way in, not a place to work. Aliases not resolved within the time limit are left out too.
 */
export async function resolveAliases(runner: Runner, aliases: readonly string[], options: { timeoutMs?: number; now?: () => number } = {}): Promise<SshTarget[]> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? DISCOVER_TIMEOUT_MS);
  const known = new Map<string, Promise<{ host: string; hops: string[] } | null>>();
  const used = new Set<string>();
  const ask = async (name: string): Promise<{ host: string; hops: string[] } | null> => {
    const left = deadline - now();
    if (left <= 0) return null;
    const result = await runner(SSH, ["-G", name], { timeoutMs: left });
    if (result.code !== 0) return null;
    const value = (key: string) => new RegExp(`^${key} (.+)$`, "m").exec(result.stdout)?.[1]?.trim();
    const host = value("hostname");
    if (host === undefined || host === "" || host.length > 253) return null;
    const jump = value("proxyjump");
    return { host, hops: jump === undefined || jump.toLowerCase() === "none" ? [] : jump.split(",").map(jumpHost) };
  };
  const meaning = (name: string) => {
    let answer = known.get(name);
    if (answer === undefined) known.set(name, answer = ask(name).catch(() => null));
    return answer;
  };
  /** The HostName of the first computer ssh connects to on the way to `name`; null when unknown. */
  const firstHost = async (name: string): Promise<string | null> => {
    for (let at = name, depth = 0; depth <= MAX_JUMPS; depth += 1) {
      if (!NODE_NAME.test(at)) return at.includes(":") ? at : null; // An IPv6 literal means itself.
      const config = await meaning(at);
      if (config === null) return null;
      for (const hop of config.hops) used.add(hop);
      if (config.hops.length === 0) return config.host;
      at = config.hops[0]!;
    }
    return null;
  };
  const targets: (SshTarget | null)[] = aliases.map(() => null);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, aliases.length) }, async () => {
    while (next < aliases.length) {
      const index = next++;
      const node = aliases[index]!;
      if (!isNodeName(node)) continue;
      const [config, first] = [await meaning(node), await firstHost(node)];
      if (config !== null && first !== null) targets[index] = { node, host: config.host, jump: config.hops.length === 0 ? null : first };
    }
  }));
  return targets.filter((t): t is SshTarget => t !== null && !(t.jump === null && used.has(t.node)));
}

const hostKey = (host: string): string => host.replace(/\.$/, "").toLowerCase();

/** The tailnet desktop a target is reached through (or is): by MagicDNS name, its first label, or a Tailscale IP. Never this Mac. */
export function desktopFor(target: SshTarget, devices: readonly TailnetDevice[]): TailnetDevice | null {
  const host = hostKey(target.jump ?? target.host);
  const others = devices.filter((d) => d.desktop && !d.self);
  return others.find((d) => (d.dnsName !== null && hostKey(d.dnsName) === host) || d.tailscaleIps.some((ip) => ip.toLowerCase() === host))
    ?? others.find((d) => !d.foreign && d.dnsName !== null && hostKey(d.dnsName).split(".")[0] === host)
    ?? null;
}
