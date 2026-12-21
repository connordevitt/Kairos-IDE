// KAI-191 (M12 section 13): cluster nodes in kairosd. It finds them in the SSH config, says which answer
// (`launch.devices`), reads one's load (`capacity.get` with a node), describes one (`node.status`), and
// says which agent CLIs are signed in there (`node.accounts`, KAI-306).
// Nothing runs on a timer: each reading follows a request.
import { kspError } from "@kairos/ksp/ksp";
import { isNodeAccountProvider, type NodeAccount, type NodeAccountProvider } from "@kairos/domain/provider-accounts";
import { NO_FACTS, PROBE_TIMEOUT_MS, SSH, desktopFor, isNodeName, probeNode, readAliases, readFacts, readNodeAccounts, resolveAliases, sshOptions, type NodeFacts, type NodeScreen, type Runner, type Spawn, type TailnetDevice } from "@kairos/remote";
import type { CapacityReading } from "../capacity.js";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import { SshChildren } from "./children.js";
import type { NodeLinks, NodeLinkView } from "./link.js";
import { NodeLoad } from "./load.js";

/** remote.schema.json's ClusterNode. */
export type ClusterNode = { node: string; gateway: boolean; host: string; launchable: boolean; reason: string | null; link?: NodeLinkView };
/** remote.schema.json's NodeJob. */
export type NodeJobView = { name: string; state: "waiting" | "running" | "finished"; exit_code: number | null; started_at: string | null; ended_at: string | null };
export type NodeStatus = { node: string; reachable: boolean; note: string | null } & NodeFacts & { jobs: NodeJobView[]; screens: NodeScreen[]; observed_at: string };
export type NodeAccounts = { node: string; reachable: boolean; note: string | null; accounts: NodeAccount[]; observed_at: string };

/** A node's answer is reused this long, so opening the sheet again is instant. */
export const PROBE_REUSE_MS = 30_000;
export const NOT_YET = "It has not answered yet";
const MAX_NODES = 64;
const MAX_JOBS = 50;
const MAX_SCREENS = 16;
const CLOSE_TIMEOUT_MS = 1_000;

export interface NodeServiceOptions {
  /** The Kairos jobs on a node and its screens, read with the runner kairosd stops; null or a failure reads as none. */
  listJobs?: ((runner: Runner, node: string) => Promise<readonly NodeJobView[] | null>) | undefined;
  listScreens?: ((runner: Runner, node: string) => Promise<readonly NodeScreen[] | null>) | undefined;
  /** The web proxy `kairos node configure --proxy` stored for a node; a failure reads as none. */
  proxyOf?: ((node: string) => string | undefined) | undefined;
  /** Test seams: the home folder whose .ssh/config is read, the spawn behind every ssh call, the clock, the waits. */
  home?: string | undefined;
  spawn?: Spawn | undefined;
  now?: (() => number) | undefined;
  probeTimeoutMs?: number | undefined;
  idleMs?: number | undefined;
  silentMs?: number | undefined;
  retryMs?: number | undefined;
}

export class NodeService {
  readonly #options: NodeServiceOptions;
  readonly #now: () => number;
  readonly #children: SshChildren;
  readonly #load: NodeLoad;
  readonly #home: { home?: string };
  readonly #probes = new Map<string, { at: number; pending: boolean; answer: Promise<string | null> }>();
  /** `node.accounts` reads under way: the same question twice is one SSH call. */
  readonly #accounts = new Map<string, Promise<NodeAccounts>>();
  /** Nodes whose shared connection may still be open. */
  readonly #touched = new Set<string>();
  #links: NodeLinks | null = null;
  #keepLink: (node: string, enabled: boolean) => void = () => {};

  constructor(options: NodeServiceOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#home = options.home === undefined ? {} : { home: options.home };
    this.#children = new SshChildren(options.spawn);
    this.#load = new NodeLoad({
      children: this.#children, now: options.now, idleMs: options.idleMs, silentMs: options.silentMs, retryMs: options.retryMs,
      runningJobs: async (node) => (await this.#jobs(node)).filter((job) => job.state === "running").length,
    });
  }

  /** The nodes behind (or at) each tailnet desktop, by device id. `budgetMs` bounds the wait; a later answer is kept for the next request. */
  async behind(devices: readonly TailnetDevice[], options: { fresh?: boolean; budgetMs?: number } = {}): Promise<Map<string, ClusterNode[]>> {
    const deadline = this.#now() + (options.budgetMs ?? PROBE_TIMEOUT_MS + 1_000);
    const byDevice = new Map<string, ClusterNode[]>();
    if (!devices.some((d) => d.desktop && !d.self)) return byDevice;
    const targets = await resolveAliases(this.#children.runner, readAliases(this.#options.home));
    await Promise.all(targets.map(async (target) => {
      const device = desktopFor(target, devices);
      if (device === null) return;
      const nodes = byDevice.get(device.id) ?? [];
      byDevice.set(device.id, nodes);
      if (nodes.length >= MAX_NODES) return;
      const row: ClusterNode = { node: target.node, gateway: target.jump !== null, host: target.host, launchable: false, reason: NOT_YET };
      const link = this.#links?.view(target.node);
      if (link !== undefined && link.state !== "off") row.link = link;
      nodes.push(row);
      const answer = await within(this.#probe(target.node, options.fresh === true), Math.max(0, deadline - this.#now()));
      if (answer !== undefined) Object.assign(row, { launchable: answer === null, reason: answer });
    }));
    return byDevice;
  }

  #probe(node: string, fresh: boolean): Promise<string | null> {
    const last = this.#probes.get(node);
    if (last !== undefined && (last.pending || (!fresh && this.#now() - last.at < PROBE_REUSE_MS))) return last.answer;
    this.#touched.add(node);
    const answer = probeNode(this.#children.runner, node, { ...this.#home, timeoutMs: this.#options.probeTimeoutMs ?? PROBE_TIMEOUT_MS }).catch(() => "SSH could not start");
    const probe = { at: this.#now(), pending: true, answer };
    this.#probes.set(node, probe);
    void answer.then(() => { probe.at = this.#now(); probe.pending = false; });
    return answer;
  }

  /** Refuses a name that is not a plain Host in the user's SSH config, so a request cannot make this Mac dial anything else. */
  #known(node: unknown): string {
    if (!isNodeName(node)) return failWith(kspError("E_INVALID_ARGUMENT", "node must be a Host name from your SSH config"));
    if (!readAliases(this.#options.home).includes(node)) return failWith(kspError("E_NOT_FOUND", `${node} is not a Host in ~/.ssh/config`, { node }));
    return node;
  }

  /** KAI-191: the links to the nodes' own Kairos, once sync is ready; `keep` stores the choice. */
  useLinks(links: NodeLinks, keep: (node: string, enabled: boolean) => void): void {
    this.#links = links;
    this.#keepLink = keep;
  }

  /** `node.link`: keeps or ends a link, or only says how it is. */
  async link(name: unknown, enabled: unknown): Promise<{ node: string; link: NodeLinkView }> {
    const node = this.#known(name);
    if (this.#links === null) return failWith(kspError("E_NOT_READY", "Sync is still starting", { node }));
    if (enabled === true) {
      this.#keepLink(node, true);
      this.#links.link(node, true);
    } else if (enabled === false) {
      this.#keepLink(node, false);
      await this.#links.unlink(node);
    }
    return { node, link: this.#links.view(node) };
  }

  /** `capacity.get` with a node. */
  async sample(node: unknown): Promise<CapacityReading> {
    return await this.#load.sample(this.#known(node));
  }

  async status(name: unknown): Promise<NodeStatus> {
    const node = this.#known(name);
    this.#touched.add(node);
    const observed_at = new Date(this.#now()).toISOString();
    const [{ facts, failure }, jobs, screens] = await Promise.all([
      readFacts(this.#children.runner, node, this.#home).catch(() => ({ facts: NO_FACTS, failure: "SSH could not start" })),
      this.#jobs(node),
      this.#screens(node),
    ]);
    if (failure !== null) return { node, reachable: false, note: failure, ...NO_FACTS, jobs: [], screens: [], observed_at };
    return { node, reachable: true, note: null, ...facts, jobs, screens, observed_at };
  }

  /** Each agent CLI's sign-in state on the node, or one provider's. No account, token or CLI output is in the answer. */
  accounts(name: unknown, provider?: unknown): Promise<NodeAccounts> {
    const node = this.#known(name);
    if (provider !== undefined && !isNodeAccountProvider(provider)) return failWith(kspError("E_INVALID_ARGUMENT", "provider must be codex, claude, kimi, copilot or antigravity"));
    const key = `${node} ${provider ?? ""}`;
    const pending = this.#accounts.get(key) ?? this.#readAccounts(node, provider).finally(() => this.#accounts.delete(key));
    this.#accounts.set(key, pending);
    return pending;
  }

  async #readAccounts(node: string, provider: NodeAccountProvider | undefined): Promise<NodeAccounts> {
    this.#touched.add(node);
    const observed_at = new Date(this.#now()).toISOString();
    let proxy: string | undefined;
    try { proxy = this.#options.proxyOf?.(node); } catch { /* A broken nodes.json: the checks run without a proxy. */ }
    const { accounts, failure } = await readNodeAccounts(this.#children.runner, node, { ...this.#home, proxy, ...(provider === undefined ? {} : { providers: [provider] }) })
      .catch(() => ({ accounts: [], failure: "SSH could not start" }));
    return { node, reachable: failure === null, note: failure, accounts, observed_at };
  }

  async #jobs(node: string): Promise<NodeJobView[]> {
    const jobs = await (async () => await this.#options.listJobs?.(this.#children.runner, node))().catch(() => null);
    return (jobs ?? []).slice(0, MAX_JOBS).map(({ name, state, exit_code, started_at, ended_at }) => ({ name, state, exit_code, started_at, ended_at }));
  }

  async #screens(node: string): Promise<NodeScreen[]> {
    const screens = await (async () => await this.#options.listScreens?.(this.#children.runner, node))().catch(() => null);
    return (screens ?? []).slice(0, MAX_SCREENS).map(({ label, kind, port, available, note }) => ({ label, kind, port, available, note }));
  }

  /** Ssh processes running now, and the nodes whose load streams: for tests. */
  get activity(): { processes: number; streaming: string[] } {
    return { processes: this.#children.size, streaming: this.#load.streaming };
  }

  /** Ends every ssh process. A shared connection closes too, as soon as no other Kairos command uses it. */
  async stop(): Promise<void> {
    this.#load.stop();
    const close = [...this.#touched].map((node) => this.#children.runner(SSH, [...sshOptions(this.#home), "-O", "stop", node], { timeoutMs: CLOSE_TIMEOUT_MS }));
    this.#touched.clear();
    await Promise.all([...close, this.#links?.stop()]);
    await this.#children.stop();
  }
}

/** The value, or undefined when it takes longer than `ms`. */
async function within<T>(value: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([value, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Registers `node.status` and `node.accounts`. `node.screen.open` is in ./screen.ts; `capacity.get` and `launch.devices` take the service themselves. */
export function registerNodes(handlers: HandlerRegistry, nodes: NodeService): NodeService {
  handlers.register("node.status", async (_request, body) => nodes.status(body["node"]));
  handlers.register("node.accounts", async (_request, body) => nodes.accounts(body["node"], body["provider"]));
  handlers.register("node.link", async (_request, body) => nodes.link(body["node"], body["enabled"]));
  return nodes;
}
