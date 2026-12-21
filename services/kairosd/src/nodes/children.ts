// KAI-191: the ssh processes kairosd starts for nodes. With ProxyJump, ssh starts a second ssh for the
// gateway, which keeps trying on its own when only the first one is killed. So each call leads its own
// process group, a kill takes the whole group, and nothing started here outlives kairosd's stop.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { spawnRunner, type Runner, type Spawn } from "@kairos/remote";

const EXIT_WAIT_MS = 1_000;

export class SshChildren {
  readonly #live = new Set<ChildProcess>();
  readonly #spawn: Spawn;
  #stopped = false;
  readonly runner: Runner;

  constructor(spawn: Spawn = nodeSpawn) {
    this.#spawn = spawn;
    this.runner = spawnRunner(((file: string, args: string[], options: SpawnOptions) => this.start(file, args, options)) as unknown as Spawn);
  }

  /** Starts one process in its own group. Throws once stopped. */
  start(file: string, args: string[], options: SpawnOptions): ChildProcess {
    if (this.#stopped) throw new Error("kairosd is stopping");
    const child = this.#spawn(file, args, { ...options, detached: true });
    const kill = child.kill.bind(child);
    child.kill = (signal) => {
      if (child.pid === undefined) return kill(signal);
      try {
        return process.kill(-child.pid, signal ?? "SIGTERM");
      } catch {
        return false; // The group is already gone.
      }
    };
    this.#live.add(child);
    child.once("close", () => this.#live.delete(child));
    child.once("error", () => this.#live.delete(child));
    return child;
  }

  get size(): number {
    return this.#live.size;
  }

  /** Ends every process and waits, for at most a second, until they are gone. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const closing = [...this.#live].map((child) => new Promise<void>((resolve) => {
      child.once("close", () => resolve());
      child.once("error", () => resolve());
      child.kill("SIGKILL");
    }));
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(closing), new Promise<void>((resolve) => { timer = setTimeout(resolve, EXIT_WAIT_MS); })]);
    clearTimeout(timer);
  }
}
