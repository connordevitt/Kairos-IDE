// KAI-191 (M12 section 13): `capacity.get` with a node. One ssh session per node streams a sample about
// every two seconds. It starts with the first request and ends 10 seconds after the last, so nothing
// runs while no panel shows the node. It has its own connection, so ending it ends everything it started.
import type { ChildProcess } from "node:child_process";
import { kspError, type KspErr } from "@kairos/ksp/ksp";
import { SAMPLE_COMMAND, SSH, SampleReader, sshCommand, sshFailure, type NodeSample } from "@kairos/remote";
import { CapacityMonitor, parseMeminfo, parseSwapUsage, parseVmStat, type CapacityReading, type CpuTicks, type MemoryReading } from "../capacity.js";
import { failWith } from "../ksp/handlers.js";
import type { SshChildren } from "./children.js";

export const IDLE_MS = 10_000;
/** A stream silent for this long is dead, whether it has connected yet or not. */
export const SILENT_MS = 10_000;
/** A node that has not finished the SSH handshake by then is down; the real one takes about 1.4 s through its gateway. */
export const CONNECT_TIMEOUT_S = 5;
/** After a failed start the same answer is given for this long, so a polling panel does not knock every two seconds. */
export const RETRY_MS = 10_000;
/** How often the number of running jobs is read again while the stream runs. */
const JOBS_MS = 10_000;
const MAX_STDERR = 4_096;
/** The sample script's exit code on an operating system it cannot read. */
const UNSUPPORTED = 3;

export interface NodeLoadOptions {
  children: SshChildren;
  /** How many Kairos jobs run on the node now. */
  runningJobs: (node: string) => Promise<number>;
  now?: (() => number) | undefined;
  idleMs?: number | undefined;
  silentMs?: number | undefined;
  retryMs?: number | undefined;
}

type Stream = {
  child: ChildProcess;
  first: Promise<CapacityMonitor>;
  idle: NodeJS.Timeout | null;
  jobs: { running: number; readAt: number | null };
};

export function sampleMemory(sample: NodeSample): MemoryReading | null {
  if (sample.memoryTotal === null) return parseMeminfo(sample.text);
  const used = parseVmStat(sample.text);
  return used === null ? null : { used: Math.min(used, sample.memoryTotal), total: sample.memoryTotal, swapUsed: parseSwapUsage(sample.text) ?? 0 };
}

export class NodeLoad {
  readonly #streams = new Map<string, Stream>();
  readonly #failed = new Map<string, { at: number; error: KspErr }>();
  readonly #options: NodeLoadOptions;
  readonly #now: () => number;
  #stopped = false;

  constructor(options: NodeLoadOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** The node's newest sample, at most about two seconds old. The first request waits for the first one. */
  async sample(node: string): Promise<CapacityReading> {
    const failed = this.#failed.get(node);
    if (failed !== undefined && this.#now() - failed.at < (this.#options.retryMs ?? RETRY_MS)) return failWith(failed.error);
    let stream = this.#streams.get(node);
    if (stream === undefined) {
      if (this.#stopped) return failWith(kspError("E_NOT_READY", "kairosd is stopping", undefined, true));
      this.#failed.delete(node);
      stream = this.#start(node);
    }
    this.#countJobs(node, stream);
    const monitor = await stream.first;
    // The idle clock starts with the answer, so a slow connection is not cut off while a request waits.
    if (this.#streams.get(node) === stream) {
      const answered = stream;
      if (stream.idle !== null) clearTimeout(stream.idle);
      stream.idle = setTimeout(() => this.#end(node, answered), this.#options.idleMs ?? IDLE_MS);
      stream.idle.unref();
    }
    // The stream's own samples set the pace, so a request never takes one: any age is the newest there is.
    return monitor.sample(Number.MAX_SAFE_INTEGER);
  }

  get streaming(): string[] {
    return [...this.#streams.keys()];
  }

  #start(node: string): Stream {
    const child = this.#options.children.start(SSH, sshCommand(node, SAMPLE_COMMAND, { shared: false, connectTimeoutS: CONNECT_TIMEOUT_S }), { stdio: ["ignore", "pipe", "pipe"] });
    const reader = new SampleReader();
    const ticks: CpuTicks = { busy: 0, total: 0 };
    let memory: MemoryReading = { used: 0, total: 0, swapUsed: 0 };
    let cores = 1;
    let stderr = "";
    let silent = false;
    let monitor: CapacityMonitor | null = null;
    let resolveFirst!: (monitor: CapacityMonitor) => void;
    let rejectFirst!: (error: unknown) => void;
    const first = new Promise<CapacityMonitor>((resolve, reject) => { resolveFirst = resolve; rejectFirst = reject; });
    first.catch(() => {}); // Nobody may be waiting when it fails.
    const stream: Stream = { child, first, idle: null, jobs: { running: 0, readAt: null } };
    this.#streams.set(node, stream);

    const onSilent = () => { silent = true; child.kill("SIGKILL"); };
    let watchdog = setTimeout(onSilent, this.#options.silentMs ?? SILENT_MS);
    watchdog.unref();

    const take = async (sample: NodeSample): Promise<void> => {
      const reading = sampleMemory(sample);
      if (reading === null) return;
      clearTimeout(watchdog);
      if (this.#streams.get(node) === stream) {
        watchdog = setTimeout(onSilent, this.#options.silentMs ?? SILENT_MS);
        watchdog.unref();
      }
      monitor ??= new CapacityMonitor({ ticks: () => ({ ...ticks }), memory: async () => memory, coreCount: () => cores, liveAgents: () => stream.jobs.running, now: this.#now });
      ticks.busy += sample.cpu.busy;
      ticks.total += sample.cpu.total;
      memory = reading;
      cores = sample.cores;
      await monitor.sample(0);
      resolveFirst(monitor);
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      for (const sample of reader.push(chunk)) void take(sample);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { if (stderr.length < MAX_STDERR) stderr += chunk; });
    let over = false;
    const ended = (code: number | null) => {
      if (over) return;
      over = true;
      clearTimeout(watchdog);
      const stopped = this.#streams.get(node) !== stream;
      this.#forget(node, stream);
      if (monitor !== null) return; // It worked until now; the next request connects again.
      const reason = code === UNSUPPORTED ? "Kairos reads the load of macOS and Linux only" : sshFailure(node, { stderr, timedOut: silent });
      const error = kspError("E_NODE_UNREACHABLE", `${node}: ${reason}`, { node });
      if (!stopped) this.#failed.set(node, { at: this.#now(), error });
      try { failWith(error); } catch (thrown) { rejectFirst(thrown); }
    };
    child.once("error", () => ended(null));
    child.once("close", ended);
    return stream;
  }

  /** Reads the job count in the background; the sample never waits for it. */
  #countJobs(node: string, stream: Stream): void {
    const { jobs } = stream;
    if (jobs.readAt !== null && this.#now() - jobs.readAt < JOBS_MS) return;
    jobs.readAt = this.#now();
    this.#options.runningJobs(node).then((running) => { jobs.running = running; }, () => {});
  }

  #forget(node: string, stream: Stream): void {
    if (stream.idle !== null) clearTimeout(stream.idle);
    stream.idle = null;
    if (this.#streams.get(node) === stream) this.#streams.delete(node);
  }

  #end(node: string, stream: Stream): void {
    this.#forget(node, stream);
    stream.child.kill("SIGKILL");
  }

  /** Ends every stream. SshChildren.stop then waits until their processes are gone. */
  stop(): void {
    this.#stopped = true;
    for (const [node, stream] of this.#streams) this.#end(node, stream);
  }
}
