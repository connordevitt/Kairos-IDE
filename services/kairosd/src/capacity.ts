// KAI-129: Focus Queue's capacity sampler (ECCFocusQueue Sources/FocusQueueCore/SystemCapacity.swift,
// SystemCapacitySampler and SystemCapacityMonitor), served as `capacity.get` (capacity.schema.json).
// Whole-machine readings, the way FQ takes them:
//   CPU     busy (user + system + nice) over total (+ idle) per-core ticks since the previous
//           sample. Node's os.cpus() reads the same host_processor_info counters on macOS. The
//           monitor primes the counters when it is made, so its first answer may read 0.
//   Memory  active + wired + compressed pages times the page size, over physical memory (hw.memsize,
//           os.totalmem()). macOS: /usr/bin/vm_stat. Linux: MemTotal - MemAvailable. Elsewhere:
//           total - free.
//   Swap    vm.swapusage's used bytes on macOS (/usr/sbin/sysctl); SwapTotal - SwapFree on Linux.
// A sample younger than max_age_ms is answered again, so two polling views share one cadence and
// the 12-sample trend keeps FQ's two-second spacing.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { cpus, freemem, platform, totalmem } from "node:os";
import { kspError } from "@kairos/ksp/ksp";
import { CAPACITY_HISTORY_LIMIT, capacityTrend, headroomOf, type CapacityTrend } from "@kairos/domain/capacity";
import { failWith, type HandlerRegistry } from "./ksp/handlers.js";

export interface CpuTicks { busy: number; total: number }
export interface MemoryReading { used: number; total: number; swapUsed: number }

export interface CapacityReading {
  sampled_at: string;
  cpu_used_fraction: number;
  cpu_core_count: number;
  memory_used_fraction: number;
  memory_used_bytes: number;
  memory_total_bytes: number;
  swap_used_bytes: number;
  live_agent_count: number;
  trend: CapacityTrend;
}

const clampFraction = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

/** Cumulative busy and total CPU ticks across every core. */
export function cpuTicks(read: typeof cpus = cpus): CpuTicks | null {
  const cores = read();
  if (cores.length === 0) return null;
  let busy = 0;
  let total = 0;
  for (const { times } of cores) {
    busy += times.user + times.sys + times.nice;
    total += times.user + times.sys + times.nice + times.idle;
  }
  return { busy, total };
}

export function cpuFraction(busyDelta: number, totalDelta: number): number {
  return totalDelta > 0 ? clampFraction(busyDelta / totalDelta) : 0;
}

export function memoryFraction(usedBytes: number, totalBytes: number): number {
  return totalBytes > 0 ? clampFraction(usedBytes / totalBytes) : 0;
}

/** vm_stat's active, wired, and compressor pages in bytes; null when the output is not vm_stat's. */
export function parseVmStat(text: string): number | null {
  const pageSize = /page size of (\d+) bytes/.exec(text)?.[1];
  const pages = (label: string): number | null => {
    const match = new RegExp(`^${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(text);
    return match === null ? null : Number(match[1]);
  };
  const active = pages("Pages active");
  const wired = pages("Pages wired down");
  const compressed = pages("Pages occupied by compressor");
  if (pageSize === undefined || active === null || wired === null || compressed === null) return null;
  return (active + wired + compressed) * Number(pageSize);
}

const UNIT: Readonly<Record<string, number>> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/** `sysctl -n vm.swapusage`'s used bytes ("total = 2048.00M  used = 1024.50M  free = …"). */
export function parseSwapUsage(text: string): number | null {
  const match = /used = ([\d.]+)([BKMGT])/.exec(text);
  if (match === null) return null;
  return Math.round(Number(match[1]) * UNIT[match[2]!]!);
}

/** /proc/meminfo's used memory (MemTotal - MemAvailable) and used swap, in bytes. */
export function parseMeminfo(text: string): MemoryReading | null {
  const kb = (key: string): number | null => {
    const match = new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(text);
    return match === null ? null : Number(match[1]) * 1024;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  if (total === null || available === null) return null;
  const swapTotal = kb("SwapTotal") ?? 0;
  const swapFree = kb("SwapFree") ?? swapTotal;
  return { used: Math.max(0, total - available), total, swapUsed: Math.max(0, swapTotal - swapFree) };
}

function run(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 2_000, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LC_ALL: "C" } }, (error, stdout) => resolve(error === null ? stdout : null));
  });
}

/** This machine's memory and swap. Never throws: an unreadable source falls back to total - free. */
export async function readMemory(): Promise<MemoryReading> {
  const total = totalmem();
  const fallback = (): MemoryReading => ({ used: Math.max(0, total - freemem()), total, swapUsed: 0 });
  if (platform() === "darwin") {
    const [vm, swap] = await Promise.all([run("/usr/bin/vm_stat", []), run("/usr/sbin/sysctl", ["-n", "vm.swapusage"])]);
    const used = vm === null ? null : parseVmStat(vm);
    return { used: used === null ? fallback().used : Math.min(used, total), total, swapUsed: (swap === null ? null : parseSwapUsage(swap)) ?? 0 };
  }
  if (platform() === "linux") {
    try {
      return parseMeminfo(await readFile("/proc/meminfo", "utf8")) ?? fallback();
    } catch {
      return fallback();
    }
  }
  return fallback();
}

export interface CapacityMonitorOptions {
  ticks?: () => CpuTicks | null;
  memory?: () => Promise<MemoryReading>;
  coreCount?: () => number;
  liveAgents: () => number;
  now?: () => number;
}

/** Keeps the previous CPU counters and a short headroom history, so each sample reports load and its direction. */
export class CapacityMonitor {
  readonly #ticks: () => CpuTicks | null;
  readonly #memory: () => Promise<MemoryReading>;
  readonly #coreCount: () => number;
  readonly #liveAgents: () => number;
  readonly #now: () => number;
  #previousTicks: CpuTicks | null;
  #headroom: number[] = [];
  #last: { at: number; reading: CapacityReading } | null = null;
  #pending: Promise<CapacityReading> | null = null;

  constructor(options: CapacityMonitorOptions) {
    this.#ticks = options.ticks ?? (() => cpuTicks());
    this.#memory = options.memory ?? readMemory;
    this.#coreCount = options.coreCount ?? (() => cpus().length);
    this.#liveAgents = options.liveAgents;
    this.#now = options.now ?? Date.now;
    this.#previousTicks = this.#ticks();
  }

  /** The latest sample when it is at most `maxAgeMs` old, else a new one. Concurrent callers share one. */
  async sample(maxAgeMs = 1_000): Promise<CapacityReading> {
    if (this.#last !== null && maxAgeMs > 0 && this.#now() - this.#last.at <= maxAgeMs) {
      return { ...this.#last.reading, live_agent_count: this.#liveAgents() };
    }
    this.#pending ??= this.#take().finally(() => { this.#pending = null; });
    return await this.#pending;
  }

  async #take(): Promise<CapacityReading> {
    let cpu = this.#last?.reading.cpu_used_fraction ?? 0;
    const ticks = this.#ticks();
    if (ticks !== null) {
      if (this.#previousTicks !== null) cpu = cpuFraction(ticks.busy - this.#previousTicks.busy, ticks.total - this.#previousTicks.total);
      this.#previousTicks = ticks;
    }
    const memory = await this.#memory();
    const memoryUsed = memoryFraction(memory.used, memory.total);
    this.#headroom.push(headroomOf(cpu, memoryUsed));
    if (this.#headroom.length > CAPACITY_HISTORY_LIMIT) this.#headroom.shift();
    const at = this.#now();
    const reading: CapacityReading = {
      sampled_at: new Date(at).toISOString(),
      cpu_used_fraction: cpu,
      cpu_core_count: Math.max(1, this.#coreCount()),
      memory_used_fraction: memoryUsed,
      memory_used_bytes: Math.max(0, Math.round(memory.used)),
      memory_total_bytes: Math.max(0, Math.round(memory.total)),
      swap_used_bytes: Math.max(0, Math.round(memory.swapUsed)),
      live_agent_count: this.#liveAgents(),
      trend: capacityTrend(this.#headroom),
    };
    this.#last = { at, reading };
    return reading;
  }
}

/** KAI-166: the PTY host's session slots (launch/slots.ts), or null when no host is attached. */
export type SessionSlotsSource = () => Promise<{ used: number; max: number } | null>;

/** KAI-191: the load of an SSH node (nodes/service.ts). It refuses a name it does not know and a node that does not answer. */
export interface NodeCapacitySource { sample(node: unknown): Promise<CapacityReading> }

/**
 * `capacity.get`. The monitor reads one CPU tick baseline at registration, so the first reading
 * spans the time since startup; it samples memory and swap only when a request arrives.
 * KAI-166: `session_slots` (the host's occupied slots and its cap) is read fresh on every request,
 * whatever max_age_ms says, and left out when no host is attached.
 * KAI-191: with `node`, the reading is that SSH node's (nodes/load.ts). Its stream sets the pace, about
 * two seconds, so max_age_ms does not apply, and session_slots, which are this Mac's, are left out.
 */
export function registerCapacity(handlers: HandlerRegistry, liveAgents: () => number, make: (live: () => number) => CapacityMonitor = (live) => new CapacityMonitor({ liveAgents: live }), slots?: SessionSlotsSource, nodes?: NodeCapacitySource): void {
  const monitor = make(liveAgents);
  handlers.register("capacity.get", async (_request, body) => {
    const maxAge = body["max_age_ms"];
    if (maxAge !== undefined && !(Number.isSafeInteger(maxAge) && (maxAge as number) >= 0 && (maxAge as number) <= 60_000)) {
      failWith(kspError("E_INVALID_ARGUMENT", "max_age_ms must be an integer from 0 to 60000"));
    }
    if (body["node"] !== undefined) {
      if (nodes === undefined) return failWith(kspError("E_NODE_UNREACHABLE", "this kairosd has no cluster nodes"));
      return await nodes.sample(body["node"]);
    }
    const [reading, sessionSlots] = await Promise.all([monitor.sample(typeof maxAge === "number" ? maxAge : undefined), slots === undefined ? null : slots().catch(() => null)]);
    return sessionSlots === null ? reading : { ...reading, session_slots: sessionSlots };
  });
}
