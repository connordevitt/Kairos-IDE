// KAI-191 (M12 section 13): `kairos node ...`, jobs and files on a cluster node over ssh. Only `node list`
// asks kairosd (launch.devices); the rest is this process and the user's own `ssh <alias>`.
import { spawn as nodeSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { ACCOUNT_LABEL, NODE_ACCOUNT_PROVIDERS, isNodeAccountProvider, type NodeAccount } from "@kairos/domain/provider-accounts";
import {
  DEFAULT_JOB_TIMEOUT_S, MAX_JOB_TIMEOUT_S, NodeError, cancelJob, commandText, followJob, isJobName, isNodeName, isProxyUrl, isQueuePath, listJobs,
  nodeRunner, nodeSignInArgv, pullFromNode, pushToNode, readAliases, readNodeAccounts, readNodeConfig, submitJob, writeNodeConfig,
  type CopyProgress, type NodeConfig, type NodeJob, type NodeStreams, type Runner,
} from "@kairos/remote";
import { uuidv7 } from "@kairos/storage";
import { type FlagSpec, type Parsed, UsageError, intFlag } from "./args.js";
import { EXIT, type ExitCode } from "./errors.js";
import type { Io } from "./render.js";
import type { WorkspaceDeps } from "./workspace.js";

export const NODE_USAGE = `  kairos node list                        computers behind your gateways (~/.ssh/config), and their job folders
  kairos node run [--node <n>] [--name <job>] [--dir <folder>] [--timeout <seconds>] [--detach] -- <command> [args...]
                        run a job on the node, show its output, and exit with its exit code. One
                        word after -- is a shell line. The job goes on if the connection ends or you
                        press Ctrl-C (default limit ${DEFAULT_JOB_TIMEOUT_S} s; --detach only starts it)
  kairos node jobs [--node <n>]           running, waiting and finished jobs
  kairos node log <job> [--node <n>] [--follow]
                        a job's output; --follow waits for its end and exits with its exit code
  kairos node cancel <job> [--node <n>]   remove a waiting job, or end a running one that Kairos started
  kairos node push <path>... [--node <n>] [--to <folder there>] [--dir <folder>] [--exclude <pattern>]...
  kairos node pull <path there>... [--node <n>] [--to <folder here>] [--dir <folder>]
                        copy files. Jobs run in a work folder on the node, one for each agent
                        (--dir names another); relative paths there start in it
  kairos node accounts [--node <n>]       which agent CLIs are installed and signed in there
  kairos node sign-in <codex|claude|kimi|copilot|antigravity> [--node <n>]
                        run that CLI's own login on the node, in this terminal. It shows a link or a
                        code to use in your browser here. Only for a person, never for an agent
  kairos node link <n> [--off | --status]
                        link this computer to the Kairos installed on the node, over SSH. You approve it
                        once here; then its agents and tasks show here, and launches can run there
  kairos node configure <n> [--queue <dir> | --no-queue] [--proxy http://<host>:<port> | --no-proxy]
                        run this node's jobs through the job folder its owner set up, or not; and the
                        web proxy its sign-ins need when it has no internet of its own
                        (--node defaults to the node this agent was launched for, KAIROS_NODE)`;

export type NodeDeps = Omit<WorkspaceDeps, "parse"> & {
  parse(argv: string[], extra: FlagSpec): Parsed;
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdout?: NodeJS.WritableStream | undefined;
  signal?: AbortSignal | undefined;
  /** For tests: stand in for ssh, and for a person's terminal. */
  nodes?: (NodeStreams & { runner?: Runner; terminal?: boolean }) | undefined;
};

type NodeLink = { state: "off" | "connecting" | "waiting_for_approval" | "connected" | "failed"; note: string | null; host_id: string | null };
const LINK_TEXT: Record<NodeLink["state"], string> = { off: "not linked", connecting: "connecting", waiting_for_approval: "waiting for your approval", connected: "linked", failed: "not linked" };
const LINK_WAIT_MS = 120_000;

/** ssh's own exit code for a lost connection: none of the CLI's codes, and the job may still run. */
const LOST = 255;

function nodeOf(args: Parsed, env: NodeJS.ProcessEnv): string {
  const node = args.value("node") ?? env["KAIROS_NODE"];
  if (node === undefined || node === "") throw new UsageError("name the node with --node <name>; kairos node list shows them");
  if (!isNodeName(node)) throw new UsageError(`not a node name: ${JSON.stringify(node)}`);
  return node;
}

/** The node, which must be a Host in the SSH config: a sign-in may go to no other computer. */
function knownNodeOf(args: Parsed, deps: NodeDeps): string {
  const node = nodeOf(args, deps.env);
  if (!readAliases(deps.nodes?.home).includes(node)) throw new NodeError("refused", `${node} is not a Host in ~/.ssh/config`);
  return node;
}

const STATE_TEXT: Record<NodeAccount["state"], string> = { signed_in: "signed in", signed_out: "signed out", setup_unfinished: "setup unfinished", not_installed: "not installed", unknown: "could not check" };
const accountRow = (a: NodeAccount): string => `${ACCOUNT_LABEL[a.provider].padEnd(16)}${STATE_TEXT[a.state].padEnd(18)}${a.version ?? ""}${a.reason === null ? "" : `${a.version === null ? "" : "  "}${a.reason}`}`.trimEnd();

/** The work folder: --dir, else one for this agent's session, else `kairos`. */
function dirOf(args: Parsed, env: NodeJS.ProcessEnv): string {
  const session = env["KAIROS_SESSION_ID"] ?? "";
  const dir = args.value("dir") ?? (/^[0-9a-f-]{36}$/.test(session) ? `kairos-${session.slice(-12)}` : "kairos");
  if (!isJobName(dir)) throw new UsageError("--dir is a folder name: letters, digits, dot, dash and underscore, at most 64");
  return dir;
}

/** `make-1217-1733-3fa2`: the command's first word, the time, and a random end. */
function newJobName(argv: readonly string[]): string {
  const word = basename(argv[0]!.trim().split(/\s+/)[0] ?? "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  const at = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  return `${word === "" ? "job" : word}-${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}-${randomBytes(2).toString("hex")}`;
}

const size = (bytes: number): string => bytes < 1_000_000 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : bytes < 1e9 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e9).toFixed(2)} GB`;

/** A line at each tenth, and after 15 s without one, so a slow copy shows life and a fast one stays short. */
function progressLines(io: Io, verb: string): (progress: CopyProgress) => void {
  const began = Date.now();
  let tenth = 0;
  let last = began;
  return ({ done, total }) => {
    const now = Date.now();
    const at = total === null || total === 0 ? 0 : Math.min(10, Math.floor((done * 10) / total));
    if (at <= tenth && now - last < 15_000) return;
    tenth = Math.max(tenth, at);
    last = now;
    const rate = done / Math.max(1, (now - began) / 1000);
    const left = total === null || rate === 0 || done >= total ? "" : `, about ${Math.ceil((total - done) / rate)} s left`;
    io.err(`${verb} ${size(done)}${total === null ? "" : ` of ${size(total)}`}, ${size(rate)}/s${left}\n`);
  };
}

/** Ends with the caller's signal, or with Ctrl-C, a hang-up or a plain kill of this process. */
async function interruptible<T>(given: AbortSignal | undefined, work: (signal: AbortSignal, code: () => number) => Promise<T>): Promise<T> {
  const own = new AbortController();
  let code = 130;
  const signals = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const handlers = Object.entries(signals).map(([name, exit]) => [name as NodeJS.Signals, () => { code = exit; own.abort(); }] as const);
  const forward = () => own.abort();
  if (given?.aborted === true) own.abort();
  given?.addEventListener("abort", forward, { once: true });
  for (const [name, handler] of handlers) process.on(name, handler);
  try {
    return await work(own.signal, () => code);
  } finally {
    given?.removeEventListener("abort", forward);
    for (const [name, handler] of handlers) process.removeListener(name, handler);
  }
}

const jobRow = (job: NodeJob): string => {
  const state = job.state === "finished" ? `finished ${job.exit_code === null ? "(no exit code)" : `exit ${job.exit_code}`}` : job.state;
  return `${job.name.padEnd(36)}  ${state.padEnd(24)}  ${job.started_at ?? "-"}  ${job.ended_at ?? "-"}`;
};

async function follow(o: { node: string; config: NodeConfig; job: string; follow: boolean; json: boolean }, io: Io, deps: NodeDeps): Promise<ExitCode> {
  const { node, job } = o;
  const again = `kairos node log ${/^[A-Za-z0-9._-]+$/.test(job) ? job : JSON.stringify(job)} --node ${node} --follow`;
  return interruptible(deps.signal, async (signal, interrupted) => {
    const write = (chunk: Buffer) => {
      if (o.json) io.err(chunk.toString("utf8"));
      else if (deps.stdout !== undefined) deps.stdout.write(chunk);
      else io.out(chunk.toString("utf8"));
    };
    const done = await followJob(node, o.config, job, {
      ...deps.nodes, follow: o.follow, signal, onOutput: write,
      onState: (state) => { if (o.follow && state === "waiting") io.err(`waiting in ${node}'s queue\n`); },
    });
    const code = done.outcome === "finished" ? done.exit_code ?? EXIT.failed : done.outcome === "read" ? EXIT.ok : done.outcome === "none" ? EXIT.refused : done.outcome === "stopped" ? interrupted() : LOST;
    if (o.json) io.out(`${JSON.stringify({ node, job, outcome: done.outcome, state: done.state, exit_code: done.exit_code })}\n`);
    if (done.outcome === "none") io.err(`there is no job ${job} on ${node}; it was cancelled, or never existed\n`);
    else if (done.outcome === "read") io.err(`${job} is ${done.state}\n`);
    else if (done.outcome === "lost") io.err(`the connection to ${node} ended${done.message === "" ? "" : ` (${done.message})`}; a started job goes on. Follow it again: ${again}\n`);
    else if (done.outcome === "stopped") io.err(`stopped following; ${job} goes on. Follow it again: ${again}\nend it: kairos node cancel ${job} --node ${node}\n`);
    else if (done.exit_code === null) io.err(`${job} ended without an exit code: ${node} may have restarted\n`);
    else if (!o.follow) io.err(`${job} finished with exit code ${done.exit_code}\n`);
    // A plain `log` succeeded when it printed the log, whatever the job's own code was.
    return (done.outcome === "finished" && !o.follow ? EXIT.ok : code) as ExitCode;
  });
}

export async function nodeCommand(verb: string | undefined, argv: string[], io: Io, deps: NodeDeps): Promise<ExitCode> {
  try {
    return await command(verb, argv, io, deps);
  } catch (error) {
    if (error instanceof NodeError) {
      io.err(`${error.message}\n`);
      return error.kind === "unreachable" ? EXIT.unavailable : error.kind === "config" ? EXIT.failed : EXIT.refused;
    }
    // The node library refuses a bad name or path with TypeError, before it connects.
    if (error instanceof TypeError && /^(not a|the |name at)/.test(error.message)) throw new UsageError(error.message);
    throw error;
  }
}

async function command(verb: string | undefined, argv: string[], io: Io, deps: NodeDeps): Promise<ExitCode> {
  const { env } = deps;
  const runner = deps.nodes?.runner ?? nodeRunner;
  const home = deps.nodes?.home === undefined ? {} : { home: deps.nodes.home };
  const noCommand = (args: Parsed) => { if (args.rest.length > 0) throw new UsageError(`node ${verb} takes no command after --`); };
  const config = (args: Parsed, node: string) => readNodeConfig(deps.endpointOf(args).support, node);
  switch (verb) {
    case "list": {
      const args = deps.parse(argv, {});
      if (args.positionals.length > 0 || args.rest.length > 0) throw new UsageError("node list takes no arguments");
      const endpoint = deps.endpointOf(args);
      const found = await deps.query(endpoint, io, (c) => c.call("launch.devices", {}));
      if (typeof found === "number") return found;
      const devices = found["devices"] as { name: string; nodes?: { node: string; gateway: boolean; host: string; launchable: boolean; reason: string | null }[] }[];
      const nodes = devices.flatMap((device) => (device.nodes ?? []).map((n) => ({ ...n, device: device.name, queue: readNodeConfig(endpoint.support, n.node).queue ?? null })));
      if (args.has("json")) io.out(`${JSON.stringify({ nodes })}\n`);
      else if (nodes.length === 0) io.out("no nodes: add a Host with a ProxyJump through your gateway to ~/.ssh/config\n");
      else for (const n of nodes) io.out(`${n.node.padEnd(20)}  ${(n.launchable ? "ready" : `not ready: ${n.reason ?? "unknown"}`).padEnd(12)}  ${n.gateway ? "behind " : ""}${n.device}${n.queue === null ? "" : `  jobs through ${n.queue}`}\n`);
      return EXIT.ok;
    }
    case "configure": {
      const args = deps.parse(argv, { value: ["queue", "proxy"], boolean: ["no-queue", "no-proxy"] });
      noCommand(args);
      const node = args.positionals[0];
      if (args.positionals.length !== 1 || !isNodeName(node)) throw new UsageError("node configure needs exactly one node name");
      const queue = args.value("queue")?.replace(/(?<=.)\/+$/, "");
      const proxy = args.value("proxy")?.replace(/\/+$/, "");
      if (queue !== undefined && args.has("no-queue")) throw new UsageError("choose one of --queue <dir> and --no-queue");
      if (proxy !== undefined && args.has("no-proxy")) throw new UsageError("choose one of --proxy <url> and --no-proxy");
      if (queue === undefined && proxy === undefined && !args.has("no-queue") && !args.has("no-proxy")) throw new UsageError("name what to change: --queue <dir>, --no-queue, --proxy <url> or --no-proxy");
      if (proxy !== undefined && !isProxyUrl(proxy)) throw new UsageError("--proxy needs http://<host>:<port>, without a user name or password");
      if (queue !== undefined && !isQueuePath(queue)) throw new UsageError("--queue needs the job folder's absolute path on the node");
      const support = deps.endpointOf(args).support;
      const now = readNodeConfig(support, node);
      const keep = { queue: args.has("no-queue") ? undefined : queue ?? now.queue, proxy: args.has("no-proxy") ? undefined : proxy ?? now.proxy };
      const next: NodeConfig = { ...(keep.queue === undefined ? {} : { queue: keep.queue }), ...(keep.proxy === undefined ? {} : { proxy: keep.proxy }), ...(now.link === true ? { link: true } : {}) };
      // A folder that is not there would only fail later, in an agent's first job.
      if (queue !== undefined) await listJobs(runner, node, next, home);
      writeNodeConfig(support, node, next);
      if (args.has("json")) io.out(`${JSON.stringify({ node, queue: next.queue ?? null, proxy: next.proxy ?? null })}\n`);
      else {
        if (queue !== undefined || args.has("no-queue")) io.out(next.queue === undefined ? `${node} runs its jobs from ~/.kairos-node\n` : `${node} runs its jobs through ${next.queue}\n`);
        if (proxy !== undefined || args.has("no-proxy")) io.out(next.proxy === undefined ? `${node} signs in without a web proxy\n` : `${node} signs in through the web proxy ${next.proxy}\n`);
      }
      return EXIT.ok;
    }
    // KAI-191 (M21 section 6.2): kairosd keeps the link; this asks for it, ends it, or reads it.
    case "link": {
      const args = deps.parse(argv, { boolean: ["off", "status"] });
      noCommand(args);
      const node = args.positionals[0];
      if (args.positionals.length !== 1 || !isNodeName(node)) throw new UsageError("node link needs exactly one node name");
      if (args.has("off") && args.has("status")) throw new UsageError("choose one of --off and --status");
      const endpoint = deps.endpointOf(args);
      const ask = (enabled?: boolean) => deps.query(endpoint, io, (c) => c.call("node.link", { command_id: uuidv7(), node, ...(enabled === undefined ? {} : { enabled }) }));
      let answer = await ask(args.has("status") ? undefined : !args.has("off"));
      // A new link needs a moment: wait for an outcome, or for the code a person must compare.
      for (const until = Date.now() + LINK_WAIT_MS; typeof answer !== "number" && !args.has("off") && !args.has("status") && (answer["link"] as NodeLink).state === "connecting" && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        answer = await ask();
      }
      if (typeof answer === "number") return answer;
      const link = answer["link"] as NodeLink;
      io.out(args.has("json") ? `${JSON.stringify(answer)}\n` : `${node}: ${LINK_TEXT[link.state]}${link.note === null ? "" : `. ${link.note}`}\n`);
      return link.state === "failed" ? EXIT.refused : EXIT.ok;
    }
    // KAI-306. Only states come back: the node cuts each CLI's output down to fixed words first.
    case "accounts": {
      const args = deps.parse(argv, { value: ["node"] });
      if (args.positionals.length > 0) throw new UsageError("node accounts takes flags only");
      noCommand(args);
      const node = knownNodeOf(args, deps);
      const { accounts, failure } = await readNodeAccounts(runner, node, { ...home, proxy: config(args, node).proxy });
      if (failure !== null) throw new NodeError("unreachable", `${node}: ${failure}`);
      if (args.has("json")) io.out(`${JSON.stringify({ node, accounts })}\n`);
      else io.out(`${accounts.map(accountRow).join("\n")}\n`);
      return EXIT.ok;
    }
    case "sign-in": {
      const args = deps.parse(argv, { value: ["node"] });
      noCommand(args);
      const provider = args.positionals[0];
      if (args.positionals.length !== 1 || !isNodeAccountProvider(provider)) throw new UsageError(`node sign-in needs one of ${NODE_ACCOUNT_PROVIDERS.join(", ")}`);
      if (args.has("json")) throw new UsageError("node sign-in is a login screen; it has no --json");
      if (env["KAIROS_REPORT_TOKEN"] || env["KAIROS_QCHAT_CHILD"] === "1") throw new UsageError(`node sign-in is for a person at a terminal, not an agent; ask the user to run kairos node sign-in ${provider}`);
      const node = knownNodeOf(args, deps);
      const settings = config(args, node);
      if (!(deps.nodes?.terminal ?? (process.stdin.isTTY && process.stdout.isTTY))) throw new UsageError("node sign-in needs a terminal: the login asks for a code");
      // The terminal is ssh's own, so nothing the login shows passes through this process.
      const [file, ...rest] = nodeSignInArgv(node, provider, { proxy: settings.proxy });
      const child = (deps.nodes?.spawn ?? nodeSpawn)(file!, rest, { stdio: "inherit" });
      const code = await new Promise<number | null>((done) => { child.on("error", () => done(LOST)); child.on("close", (exit) => done(exit)); });
      if (code === LOST) throw new NodeError("unreachable", `the connection to ${node} failed or ended; nothing was checked`);
      const { accounts, failure } = await readNodeAccounts(runner, node, { ...home, providers: [provider], proxy: settings.proxy });
      io.err(failure === null ? `${node}: ${accountRow(accounts[0]!)}\n` : `${node}: ${failure}\n`);
      return failure === null && accounts[0]!.state === "signed_in" ? EXIT.ok : EXIT.failed;
    }
    case "run": {
      const args = deps.parse(argv, { value: ["node", "name", "dir", "timeout"], boolean: ["detach"] });
      if (args.positionals.length > 0) throw new UsageError(`unexpected ${args.positionals[0]}: put the command after --`);
      if (args.rest.length === 0 || args.rest.every((word) => word.trim() === "")) throw new UsageError("node run needs a command after --");
      const node = nodeOf(args, env);
      const name = args.value("name") ?? newJobName(args.rest);
      if (!isJobName(name)) throw new UsageError("--name takes letters, digits, dot, dash and underscore, at most 64, and starts with a letter or digit");
      const dir = dirOf(args, env);
      const timeoutS = intFlag(args, "timeout", DEFAULT_JOB_TIMEOUT_S, 1, MAX_JOB_TIMEOUT_S);
      const settings = config(args, node);
      await submitJob(node, settings, { name, command: commandText(args.rest), dir, timeoutS }, deps.nodes);
      if (args.has("detach")) {
        if (args.has("json")) io.out(`${JSON.stringify({ node, job: name, dir })}\n`);
        else io.out(`${name}\n`);
        io.err(`${settings.queue === undefined ? "started on" : "queued in"} ${node}${settings.queue === undefined ? "" : `:${settings.queue}`}. Follow it: kairos node log ${name} --node ${node} --follow\n`);
        return EXIT.ok;
      }
      io.err(`job ${name} on ${node}, ${settings.queue === undefined ? `from ~/.kairos-node, in work folder ${dir}` : `through the queue in ${settings.queue}, in work folder ${dir}`}, at most ${timeoutS} s\n`);
      return follow({ node, config: settings, job: name, follow: true, json: args.has("json") }, io, deps);
    }
    case "jobs": {
      const args = deps.parse(argv, { value: ["node"] });
      if (args.positionals.length > 0) throw new UsageError("node jobs takes flags only");
      noCommand(args);
      const node = nodeOf(args, env);
      const jobs = await listJobs(runner, node, config(args, node), home);
      if (args.has("json")) io.out(`${JSON.stringify({ node, jobs })}\n`);
      else io.out(jobs.length === 0 ? `no jobs on ${node}\n` : `${jobs.map(jobRow).join("\n")}\n`);
      return EXIT.ok;
    }
    case "log":
    case "cancel": {
      const args = deps.parse(argv, { value: ["node"], boolean: verb === "log" ? ["follow"] : [] });
      noCommand(args);
      const job = args.positionals[0];
      if (job === undefined || args.positionals.length > 1) throw new UsageError(`node ${verb} needs exactly one job name`);
      const node = nodeOf(args, env);
      const settings = config(args, node);
      if (verb === "log") return follow({ node, config: settings, job, follow: args.has("follow"), json: args.has("json") }, io, deps);
      const outcome = await cancelJob(runner, node, settings, job, home);
      if (args.has("json")) io.out(`${JSON.stringify({ node, job, outcome })}\n`);
      else io.out(outcome === "removed" ? `${job} was waiting; it is removed\n` : outcome === "ending" ? `${job} is ending; it is killed if it still runs in 10 s\n` : `${job} had already finished\n`);
      return EXIT.ok;
    }
    case "push":
    case "pull": {
      const args = deps.parse(argv, { value: ["node", "to", "dir"], repeat: verb === "push" ? ["exclude"] : [] });
      // `--` also lets a path start with a dash.
      const paths = [...args.positionals, ...args.rest];
      if (paths.length === 0 || paths.includes("")) throw new UsageError(`node ${verb} needs at least one path`);
      const node = nodeOf(args, env);
      const dir = dirOf(args, env);
      const settings = config(args, node);
      const to = args.value("to");
      return interruptible(deps.signal, async (signal) => {
        if (verb === "pull") {
          const here = resolve(deps.cwd, to ?? ".");
          await pullFromNode(node, settings, paths, here, { ...deps.nodes, dir, signal, onProgress: progressLines(io, "received") });
          io.out(args.has("json") ? `${JSON.stringify({ node, to: here })}\n` : `copied to ${here}\n`);
          return EXIT.ok;
        }
        const local = paths.map((path) => resolve(deps.cwd, path));
        for (const path of local) {
          if (path === "/") throw new UsageError("node push cannot copy /");
          if (!existsSync(path)) throw new UsageError(`there is no ${path}`);
        }
        const folder = await pushToNode(node, settings, local, {
          ...deps.nodes, dir, signal, exclude: args.values("exclude"), ...(to === undefined ? {} : { to }),
          onSize: ({ files, compressed }) => io.err(`sending ${size(files)} (${size(compressed)} compressed) to ${node}\n`),
          onProgress: progressLines(io, "sent"),
        });
        io.out(args.has("json") ? `${JSON.stringify({ node, to: folder })}\n` : `copied to ${node}:${folder}\n`);
        return EXIT.ok;
      });
    }
    default:
      throw new UsageError(`unknown node command ${verb ?? "(none)"}`);
  }
}
