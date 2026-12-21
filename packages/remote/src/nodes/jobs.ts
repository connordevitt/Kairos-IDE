// KAI-191 (M12 section 13): jobs on a cluster node. A node whose owner set up a job folder runs them
// through that folder's queue, so the owner's limits hold; any other node runs them from
// ~/.kairos-node/jobs/. Every remote script is POSIX sh, given to /bin/sh as one quoted word with its
// values as arguments, so the node's login shell never reads a job name, a path or a command.
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Runner, Spawn } from "../runner.js";
import { SSH, controlDir, isNodeName, runOnNode, sshCommand } from "./ssh.js";

/**
 * How Kairos uses one node. `queue`: the job folder its owner set up, an absolute path there. `proxy`: the
 * web proxy a sign-in and a status check need when the node has no internet of its own (KAI-306).
 */
export type NodeConfig = { queue?: string; proxy?: string; link?: true };

/** One job, as the KSP schema's NodeJob. */
export type NodeJob = { name: string; state: "waiting" | "running" | "finished"; exit_code: number | null; started_at: string | null; ended_at: string | null };

export type NodeErrorKind = "unreachable" | "config" | "refused";
export class NodeError extends Error {
  readonly kind: NodeErrorKind;
  constructor(kind: NodeErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

// ---- the stored configuration

export const nodeConfigPath = (support: string): string => join(support, "nodes.json");

function readAll(support: string): Record<string, NodeConfig> {
  const path = nodeConfigPath(support);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new NodeError("config", `cannot read ${path}: ${(error as Error).message}`);
  }
  // A broken file is an error, never "no queue": that would run jobs past the owner's limits.
  const bad = () => new NodeError("config", `${path} is not a valid node configuration; fix it, or remove it and run kairos node configure again`);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw bad(); }
  const nodes = (parsed as { nodes?: unknown } | null)?.nodes;
  if (typeof nodes !== "object" || nodes === null || Array.isArray(nodes)) throw bad();
  for (const value of Object.values(nodes)) {
    if (typeof value !== "object" || value === null || (value.queue !== undefined && !isQueuePath(value.queue)) || (value.proxy !== undefined && !isProxyUrl(value.proxy)) || (value.link !== undefined && value.link !== true)) throw bad();
  }
  return Object.assign(Object.create(null) as object, nodes) as Record<string, NodeConfig>;
}

/** An absolute path without a trailing slash or a control character. */
export const isQueuePath = (value: unknown): value is string => typeof value === "string" && /^\/[^\p{Cc}]*[^/\p{Cc}]$/u.test(value);

/** `http://host:port`. A user name or password is refused: this file and the node's process list would show it. */
export const isProxyUrl = (value: unknown): value is string => typeof value === "string" && value.length <= 300 && /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/.test(value);

export function readNodeConfig(support: string, node: string): NodeConfig {
  return readAll(support)[node] ?? {};
}

/** KAI-191: the nodes whose own Kairos this Mac keeps a link to. */
export const linkedNodes = (support: string): string[] => Object.entries(readAll(support)).filter(([node, config]) => config.link === true && isNodeName(node)).map(([node]) => node);

/** Stores one node's configuration; `{}` forgets it. */
export function writeNodeConfig(support: string, node: string, config: NodeConfig): void {
  if (!isNodeName(node)) throw new TypeError(`not a node name: ${JSON.stringify(node)}`);
  if (config.queue !== undefined && !isQueuePath(config.queue)) throw new TypeError("the queue folder must be an absolute path");
  if (config.proxy !== undefined && !isProxyUrl(config.proxy)) throw new TypeError("the proxy must be http://host:port, without a user name or password");
  const nodes = readAll(support);
  const next: NodeConfig = { ...(config.queue === undefined ? {} : { queue: config.queue }), ...(config.proxy === undefined ? {} : { proxy: config.proxy }), ...(config.link === true ? { link: true } : {}) };
  if (Object.keys(next).length === 0) delete nodes[node];
  else nodes[node] = next;
  mkdirSync(support, { recursive: true, mode: 0o700 });
  const path = nodeConfigPath(support);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ nodes }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

// ---- remote scripts

/** One quoted word. Always quoted: zsh expands a bare `=word`, and a login shell may be zsh. */
export const quoteWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** A shell line that runs `script` in /bin/sh, with `args` as $1 and up, whatever the login shell is. */
export const shLine = (script: string, args: readonly string[]): string => `exec /bin/sh -c ${[script, "kairos-node", ...args].map(quoteWord).join(" ")}`;

/** `$1`: the owner's job folder, or empty for `~/.kairos-node`. Sets $q (1 with a queue) and $b, the root. */
export const ROOT = `
b=$1; q=1
if [ -z "$b" ]; then q=0; b=$HOME/.kairos-node
elif [ ! -d "$b/queue" ] || [ ! -r "$b/queue" ]; then echo "no job folder at $b, or it cannot be read" >&2; exit 66; fi
`;

/**
 * `state_of <name>` sets $state (waiting, running, finished, or none) and $d, the job's output folder.
 * With a queue the folder's own state decides; else the job's result, and whether its supervisor lives.
 */
const STATE = `
alive() {
  p=; [ -f "$1/pid" ] && read -r p _ < "$1/pid"
  case $p in ''|*[!0-9]*) return 1;; esac
  case $(ps -ww -o args= -p "$p" 2>/dev/null) in *"kairos-job $1 "*) return 0;; esac
  return 1
}
state_of() {
  state=none
  if [ $q = 1 ]; then
    d=$b/out/$1
    if [ -f "$b/queue/$1.job" ]; then state=waiting
    elif [ -f "$b/queue/running/$1.job" ]; then state=running
    elif [ -f "$d/RESULT.json" ] || [ -f "$b/queue/done/$1.job" ] || [ -f "$b/queue/rejected/$1.job" ]; then state=finished; fi
  else
    d=$b/jobs/$1
    if [ -f "$d/RESULT.json" ]; then state=finished
    elif [ -d "$d" ]; then
      if alive "$d"; then state=running; else state=finished; fi
    fi
  fi
}
result_of() { [ -f "$d/RESULT.json" ] && head -c 4096 "$d/RESULT.json" | tr -d '\\n\\t\\r'; }
`;

/** One line per job: state, start time, RESULT.json, name. A name with a line break is left out. */
const LIST = `${ROOT}${STATE}
nl='
'
emit() {
  case $1 in *"$nl"*|'') return;; esac
  state_of "$1"
  [ $state = none ] && return
  s=
  if [ $state = running ]; then
    if [ -f "$d/started" ]; then read -r s < "$d/started"
    else s=$(stat -c %W "$d/run.log" 2>/dev/null || stat -f %B "$d/run.log" 2>/dev/null); fi
  fi
  r=; [ $state = finished ] && r=$(result_of)
  printf 'kairos-job\\t%s\\t%s\\t%s\\t%s\\n' "$state" "$s" "$r" "$1"
}
if [ $q = 1 ]; then
  for f in "$b/queue/running/"*.job "$b/queue/"*.job; do [ -f "$f" ] && { f=\${f##*/}; emit "\${f%.job}"; }; done
  ls -t "$b/out" 2>/dev/null | head -n 60 | while IFS= read -r n; do
    [ -d "$b/out/$n" ] && [ ! -f "$b/queue/$n.job" ] && [ ! -f "$b/queue/running/$n.job" ] && emit "$n"
  done
else
  ls -t "$b/jobs" 2>/dev/null | head -n 60 | while IFS= read -r n; do emit "$n"; done
fi
echo kairos-end
`;

/** A NodeJob list never holds more than this many jobs (the schema's limit). */
export const MAX_LISTED_JOBS = 50;

const iso = (seconds: string | undefined): string | null => {
  const at = Number(seconds);
  return Number.isSafeInteger(at) && at > 0 && at < 10_000_000_000 ? new Date(at * 1000).toISOString() : null;
};

/** The last `"exit":N,"started":N,"ended":N` in a RESULT.json. The runner does not escape a name, so this never parses it as JSON. */
export function parseResult(text: string): { exit_code: number; started_at: string | null; ended_at: string | null } | null {
  const found = [...text.matchAll(/"exit":(-?\d{1,9}),"started":(\d{1,12}),"ended":(\d{1,12})/g)].at(-1);
  return found === undefined ? null : { exit_code: Number(found[1]), started_at: iso(found[2]), ended_at: iso(found[3]) };
}

export function parseJobs(stdout: string): NodeJob[] {
  const jobs: NodeJob[] = [];
  for (const line of stdout.split("\n")) {
    const [tag, state, started, result, ...name] = line.split("\t");
    const job = name.join("\t");
    if (tag !== "kairos-job" || (state !== "waiting" && state !== "running" && state !== "finished") || job === "" || job.length > 128) continue;
    const end = state === "finished" ? parseResult(result ?? "") : null;
    jobs.push({ name: job, state, exit_code: end?.exit_code ?? null, started_at: end?.started_at ?? iso(started), ended_at: end?.ended_at ?? null });
  }
  const order = { running: 0, waiting: 1, finished: 2 };
  return jobs.sort((a, b) => order[a.state] - order[b.state] || (b.ended_at ?? "").localeCompare(a.ended_at ?? "")).slice(0, MAX_LISTED_JOBS);
}

/** The last useful line ssh or the script printed, for a message. */
export const lastLine = (stderr: string): string => stderr.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1)?.slice(0, 300) ?? "";

export const unreachable = (node: string, stderr: string): NodeError =>
  new NodeError("unreachable", `${node} does not answer over ssh${lastLine(stderr) === "" ? "" : `: ${lastLine(stderr)}`}`);

/**
 * The node's jobs: running, then waiting, then finished with the newest first, at most 50. With a queue
 * folder that includes jobs other tools put there. Throws a NodeError.
 */
export async function listJobs(runner: Runner, node: string, config: NodeConfig = {}, options: { timeoutMs?: number; home?: string } = {}): Promise<NodeJob[]> {
  const result = await runOnNode(runner, node, shLine(LIST, [config.queue ?? ""]), { timeoutMs: options.timeoutMs ?? 15_000, ...(options.home === undefined ? {} : { home: options.home }) });
  if (result.unreachable) throw unreachable(node, result.stderr);
  if (result.code !== 0 || !result.stdout.includes("kairos-end")) throw new NodeError("refused", `${node}: ${lastLine(result.stderr) || "the job list could not be read"}`);
  return parseJobs(result.stdout);
}

// ---- starting a job

/** A job's name, and the name of its work folder: safe in a file name, in the runner's JSON, and as an argument. */
export const isJobName = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);

/** Seconds a job may run unless it asks for another limit: the same as an owner's queue runner. */
export const DEFAULT_JOB_TIMEOUT_S = 3600;
export const MAX_JOB_TIMEOUT_S = 7 * 86_400;

/**
 * One shell line for an argv. A single word is already a shell line, as with `ssh host '<line>'`; several
 * words keep their exact text, except that leading NAME=value words stay assignments.
 */
export function commandText(argv: readonly string[]): string {
  if (argv.length === 1) return argv[0]!;
  let assigning = true;
  return argv.map((word) => {
    const assignment = assigning ? /^([A-Za-z_][A-Za-z0-9_]*=)([^]*)$/.exec(word) : null;
    if (assignment !== null) return assignment[1]! + quoteWord(assignment[2]!);
    assigning = false;
    return /^[A-Za-z0-9_@%+:,./-]+$/.test(word) ? word : quoteWord(word);
  }).join(" ");
}

/**
 * Runs one job and can end all of it. The command gets its own process group, so a cancel or a time limit
 * reaches its children too; the queue's runner alone would signal only the shell it started.
 * $1 output folder, $2 queue|direct, $3 time limit (direct; the queue's runner keeps its own), $4 work
 * folder (direct), $5 the command (queue; a direct job reads it from its folder).
 */
const SUPERVISE = `
d=$1; mode=$2; limit=$3; work=$4; cmd=$5; c=
mkdir -p "$d"; s=$(date +%s); echo "$s" > "$d/started"
finish() {
  if [ "$mode" = direct ]; then
    printf '{"job":"%s","exit":%s,"started":%s,"ended":%s}\n' "\${d##*/}" "$1" "$s" "$(date +%s)" > "$d/.result" && mv "$d/.result" "$d/RESULT.json"
  fi
  exit "$1"
}
stop() {
  trap '' TERM INT HUP
  [ -n "$c" ] || finish 143
  # "kill -SIG -pgid": dash refuses "--" ("Illegal number: -") and bash reads "-pgid" after "-s SIG" as
  # a signal, so this is the one form every /bin/sh takes as "signal the process group".
  kill -TERM "-$c" 2>/dev/null
  ( sleep 10; kill -KILL "-$c" ) >/dev/null 2>&1 &
}
trap stop TERM INT HUP
echo "$$ $s" > "$d/pid"
if [ "$mode" = direct ]; then
  cmd=$(cat "$d/command")
  cd "$work" || finish 97
  case \${SHELL##*/} in zsh|bash|ksh|dash|sh) sh=$SHELL;; *) sh=/bin/sh;; esac
  flag=-lc
else sh=/bin/zsh; flag=-c; fi
if command -v setsid >/dev/null 2>&1; then setsid "$sh" $flag "$cmd" </dev/null &
else set -m; "$sh" $flag "$cmd" </dev/null & fi
c=$!
set +m
w=
if [ "$mode" = direct ] && [ "$limit" -gt 0 ]; then
  ( trap 'kill "$t" 2>/dev/null; exit 0' TERM; sleep "$limit" & t=$!; wait "$t" && { echo "timeout after $limit s"; kill -TERM $$; } ) &
  w=$!
fi
while :; do wait "$c" 2>/dev/null; rc=$?; kill -0 "$c" 2>/dev/null || break; done
[ -z "$w" ] || kill -TERM "$w" 2>/dev/null
finish $rc
`;

/** Reads the job from stdin. $2 its name, $3 its size, $4 work folder, $5 time limit, $6 SUPERVISE. */
const SUBMIT = `${ROOT}
n=$2
taken() { echo "the job name $n is already used on this node; choose another --name" >&2; exit 73; }
whole() { [ "$(wc -c < "$1" | tr -d ' ')" = "$2" ]; }
if [ $q = 1 ]; then
  t=$b/queue/.$n.tmp
  ( set -C; : > "$t" ) 2>/dev/null || { [ -e "$t" ] && taken; echo "cannot write to $b/queue" >&2; exit 74; }
  for f in "$b/queue/$n.job" "$b/queue/running/$n.job" "$b/queue/done/$n.job" "$b/queue/rejected/$n.job" "$b/out/$n"; do
    [ -e "$f" ] && { rm -f "$t"; taken; }
  done
  cat > "$t"; whole "$t" "$3" || { rm -f "$t"; echo "the job did not arrive whole; nothing was queued" >&2; exit 74; }
  mv "$t" "$b/queue/$n.job" || { rm -f "$t"; exit 74; }
else
  umask 077
  mkdir -p "$b/jobs" "$b/work/$4" || exit 74
  d=$b/jobs/$n
  mkdir "$d" 2>/dev/null || { [ -e "$d" ] && taken; echo "cannot write to $b/jobs" >&2; exit 74; }
  cat > "$d/command"; whole "$d/command" "$3" || { rm -rf "$d"; echo "the job did not arrive whole; nothing was started" >&2; exit 74; }
  nohup /bin/sh -c "$6" kairos-job "$d" direct "$5" "$b/work/$4" '' </dev/null >"$d/run.log" 2>&1 &
  i=0; while [ ! -s "$d/pid" ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
fi
echo kairos-started
`;

export type JobRequest = { name: string; command: string; dir: string; timeoutS: number };

/** The job file an owner's queue runner sources (zsh assignments). LANE is its work folder there. */
export function queueJobFile(queue: string, job: JobRequest): string {
  const cmd = `exec /bin/sh -c ${[SUPERVISE, "kairos-job", `${queue}/out/${job.name}`, "queue", "0", "", job.command].map(quoteWord).join(" ")}`;
  return `LANE=${quoteWord(job.dir)}\nROLE=check\nTIMEOUT=${job.timeoutS}\nCMD=${quoteWord(cmd)}\n`;
}

/** How this module starts ssh itself: a job's text and its output are streams, which a Runner cannot carry. */
export type NodeStreams = { spawn?: Spawn; home?: string };

/** Starts ssh with one script on the node. Its own process group: Ctrl-C reaches Kairos, which then ends it. */
export function spawnOnNode(node: string, line: string, streams: NodeStreams & { shared?: boolean } = {}): ChildProcess {
  mkdirSync(controlDir(streams.home), { recursive: true, mode: 0o700 });
  const options = { ...(streams.home === undefined ? {} : { home: streams.home }), ...(streams.shared === undefined ? {} : { shared: streams.shared }) };
  return (streams.spawn ?? nodeSpawn)(SSH, sshCommand(node, line, options), { stdio: ["pipe", "pipe", "pipe"], detached: true });
}

/** Ends a detached child and whatever it started: ssh's ProxyJump child outlives a signal to ssh alone. */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

/** A child's end: its exit code, or null when it could not start or a signal ended it. */
export const ended = (child: ChildProcess): Promise<number | null> => new Promise((resolve) => {
  child.on("error", () => resolve(null));
  child.on("close", (code) => resolve(code));
});

/** Queues or starts the job. When this resolves, it no longer needs this Mac. Throws a NodeError. */
export async function submitJob(node: string, config: NodeConfig, job: JobRequest, streams: NodeStreams = {}): Promise<void> {
  if (!isJobName(job.name)) throw new TypeError(`not a job name: ${JSON.stringify(job.name)}`);
  if (!isJobName(job.dir)) throw new TypeError(`not a work folder name: ${JSON.stringify(job.dir)}`);
  if (!Number.isInteger(job.timeoutS) || job.timeoutS < 1 || job.timeoutS > MAX_JOB_TIMEOUT_S) throw new TypeError("the time limit must be 1 second to 7 days");
  if (job.command.trim() === "" || job.command.includes("\0")) throw new TypeError("the command must not be empty or hold a NUL");
  const text = Buffer.from(config.queue === undefined ? job.command : queueJobFile(config.queue, job), "utf8");
  const child = spawnOnNode(node, shLine(SUBMIT, [config.queue ?? "", job.name, String(text.length), job.dir, String(job.timeoutS), config.queue === undefined ? SUPERVISE : ""]), streams);
  let out = "";
  let err = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
  child.stdin!.on("error", () => { /* The exit code says why. */ });
  child.stdin!.end(text);
  const code = await ended(child);
  if (code === 255 || code === null) throw unreachable(node, err);
  if (code !== 0 || !out.includes("kairos-started")) throw new NodeError("refused", `${node}: ${lastLine(err) || `the job was not accepted (exit code ${code})`}`);
}

/** An existing job may have any file name, but never a path. */
function checkExistingName(name: string): void {
  if (name === "" || name.includes("/") || name.includes("\0")) throw new TypeError(`not a job name: ${JSON.stringify(name)}`);
}

// ---- following a job

/**
 * Writes the job's log to stdout, and its state to stderr as `kairos-` lines. The line every 20 s of silence
 * fails once the client is gone, so this loop does not stay on the node. $2 name, $3 follow.
 */
const FOLLOW = `${ROOT}${STATE}
n=$2; off=0; last=; beat=0
while :; do
  state_of "$n"
  [ "$state" = "$last" ] || { echo "kairos-state $state" >&2; last=$state; }
  [ $state = none ] && exit 0
  if [ $state != waiting ] && [ -f "$d/run.log" ]; then
    size=$(wc -c < "$d/run.log" | tr -d ' ')
    if [ "$size" -gt "$off" ]; then
      tail -c +$((off+1)) "$d/run.log" | head -c $((size-off)) || exit 0
      off=$size; beat=0
    fi
  fi
  if [ $state = finished ]; then echo "kairos-result $(result_of)" >&2; exit 0; fi
  [ "$3" = 1 ] || exit 0
  beat=$((beat+1)); [ $beat -lt 20 ] || { echo kairos-alive >&2 || exit 0; beat=0; }
  sleep 1
done
`;

export type JobState = NodeJob["state"] | "none";
/** `lost`: the connection ended first. `stopped`: the caller's signal did. The job goes on in both cases. */
export type Followed = { outcome: "finished" | "read" | "none" | "lost" | "stopped"; state: JobState | null; exit_code: number | null; message: string };

/** Streams a job's log to `onOutput`. With `follow` it ends when the job does, else at the log's present end. */
export async function followJob(node: string, config: NodeConfig, name: string, o: NodeStreams & { follow: boolean; onOutput(chunk: Buffer): void; onState?(state: JobState): void; signal?: AbortSignal }): Promise<Followed> {
  checkExistingName(name);
  const child = spawnOnNode(node, shLine(FOLLOW, [config.queue ?? "", name, o.follow ? "1" : "0"]), o);
  const stop = () => killGroup(child);
  if (o.signal?.aborted === true) stop();
  o.signal?.addEventListener("abort", stop, { once: true });
  let state: JobState | null = null;
  let result: string | null = null;
  let rest = "";
  let other = "";
  child.stdin!.on("error", () => { /* Nothing is sent. */ });
  child.stdin!.end();
  child.stdout!.on("data", (chunk: Buffer) => o.onOutput(chunk));
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith("kairos-state ")) o.onState?.(state = line.slice("kairos-state ".length) as JobState);
      else if (line.startsWith("kairos-result")) result = line;
      else if (line !== "kairos-alive") other = `${other}${line}\n`.slice(-4096);
    }
  });
  const code = await ended(child);
  o.signal?.removeEventListener("abort", stop);
  const message = lastLine(other + rest);
  if (code === 66) throw new NodeError("refused", `${node}: ${message}`);
  if (code === 0 && state === "none") return { outcome: "none", state, exit_code: null, message };
  if (code === 0 && result !== null) return { outcome: "finished", state: "finished", exit_code: parseResult(result)?.exit_code ?? null, message };
  if (code === 0 && !o.follow && state !== null) return { outcome: "read", state, exit_code: null, message };
  return { outcome: o.signal?.aborted === true ? "stopped" : "lost", state, exit_code: null, message };
}

// ---- cancelling a job

/** Removes a waiting job with a rename, so the queue's runner cannot start it too, or ends a running one Kairos started. */
const CANCEL = `${ROOT}${STATE}
n=$2
if [ $q = 1 ] && mv "$b/queue/$n.job" "$b/queue/.$n.cancelled" 2>/dev/null; then rm -f "$b/queue/.$n.cancelled"; echo kairos-removed; exit 0; fi
state_of "$n"
case $state in
  none) echo "no job named $n" >&2; exit 69;;
  finished) echo kairos-finished; exit 0;;
esac
i=0; while [ ! -s "$d/pid" ] && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done
alive "$d" || { echo "job $n is running, but kairos node run did not start it, so Kairos does not end it" >&2; exit 77; }
kill -TERM "$p" && echo kairos-ending
`;

/** `removed`: it never ran. `ending`: told to stop; killed after 10 s if it does not. `finished`: too late. */
export async function cancelJob(runner: Runner, node: string, config: NodeConfig, name: string, options: { home?: string } = {}): Promise<"removed" | "ending" | "finished"> {
  checkExistingName(name);
  const result = await runOnNode(runner, node, shLine(CANCEL, [config.queue ?? "", name]), { timeoutMs: 20_000, ...options });
  if (result.unreachable) throw unreachable(node, result.stderr);
  const said = /^kairos-(removed|ending|finished)$/m.exec(result.stdout)?.[1];
  if (result.code !== 0 || said === undefined) throw new NodeError("refused", `${node}: ${lastLine(result.stderr) || "the job could not be cancelled"}`);
  return said as "removed" | "ending" | "finished";
}

// ---- a terminal on the node

/** Says where the shell is, then runs the argv, or a login shell when there is none. $1 the node, then the argv. */
const TERMINAL = `
printf 'Kairos: this terminal runs on %s, in %s. The worktree on your own computer is not there.\n' "$1" "$PWD"; shift
case \${SHELL##*/} in zsh|bash|ksh|dash|sh) s=$SHELL;; *) s=/bin/sh;; esac
[ $# -gt 0 ] || exec "\${SHELL:-/bin/sh}" -l
exec "$s" -lc 'exec "$@"' kairos "$@"
`;

/** The local argv of a terminal that runs on the node, through a pty of its own. */
export function nodeTerminalArgv(node: string, argv: readonly string[]): string[] {
  return [SSH, ...sshCommand(node, shLine(TERMINAL, [node, ...argv]), { shared: false, tty: true })];
}
