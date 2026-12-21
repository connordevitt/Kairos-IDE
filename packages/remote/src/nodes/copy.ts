// KAI-191 (M12 section 13): files to and from a cluster node, as one compressed tar stream over ssh. The
// way there can be as slow as 20 KB/s, so a push is packed once first only to know its size, and both
// directions report progress. Relative paths on the node are in the work folder its jobs run in.
import { spawn as nodeSpawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { Transform, Writable, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { NodeError, ROOT, ended, killGroup, isJobName, lastLine, shLine, spawnOnNode, unreachable, type NodeConfig, type NodeStreams } from "./jobs.js";

const TAR = "/usr/bin/tar";

/** `total` is null while it is unknown. A push counts compressed bytes; a pull counts file bytes. */
export type CopyProgress = { done: number; total: number | null };
type CopyOptions = NodeStreams & { dir: string; onProgress?: (progress: CopyProgress) => void; signal?: AbortSignal };

const counter = (count: (bytes: number) => void): Transform => new Transform({
  transform(chunk: Buffer, _encoding, done) { count(chunk.length); done(null, chunk); },
});
const textOf = (stream: Readable): (() => string) => {
  let text = "";
  stream.setEncoding("utf8").on("data", (chunk: string) => { text = (text + chunk).slice(-8192); });
  return () => text;
};

/** `./name` keeps a leading dash or @ from being read as an option; macOS's own attributes stay here. */
function pack(paths: readonly string[], exclude: readonly string[], o: CopyOptions) {
  const child = (o.spawn ?? nodeSpawn)(TAR, ["--no-xattrs", "-cf", "-", ...exclude.map((pattern) => `--exclude=${pattern}`), ...paths.flatMap((path) => ["-C", dirname(path), `./${basename(path)}`])],
    { env: { ...process.env, COPYFILE_DISABLE: "1" }, stdio: ["ignore", "pipe", "pipe"], ...(o.signal === undefined ? {} : { signal: o.signal }) });
  return { child, end: ended(child), err: textOf(child.stderr!) };
}

/** $2 work folder, then what `to` names. Sets $w, the work folder; a push creates it, a pull leaves nothing behind. */
const WORK = `${ROOT}
w=$b/work/$2
place() { case $1 in /*) p=$1;; '~') p=$HOME;; '~/'*) p=$HOME/\${1#??};; *) p=$w/$1;; esac; }
`;
const UNPACK = `${WORK}
mkdir -p "$w" || exit 74
place "$3"
mkdir -p "$p" && cd "$p" || exit 74
tar -xzf - || exit 74
echo "kairos-in $PWD"
`;
const PACK = `${WORK}
[ -d "$w" ] && cd "$w"
shift 2; n=$#; total=0
while [ $n -gt 0 ]; do
  place "$1"; shift; n=$((n-1))
  while [ "$p" != "\${p%/}" ] && [ "$p" != / ]; do p=\${p%/}; done
  f=\${p##*/}; h=\${p%/*}
  case $f in ''|..) echo "cannot copy $p" >&2; exit 66;; esac
  [ -e "$p" ] || [ -L "$p" ] || { echo "there is no $p on the node" >&2; exit 66; }
  k=$(du -sk "$p" 2>/dev/null | cut -f1); total=$((total+\${k:-0}))
  set -- "$@" -C "\${h:-/}" "./$f"
done
echo "kairos-size $total" >&2
COPYFILE_DISABLE=1 exec tar --no-xattrs -czf - "$@"
`;

function check(dir: string, paths: readonly string[]): void {
  if (!isJobName(dir)) throw new TypeError(`not a work folder name: ${JSON.stringify(dir)}`);
  if (paths.length === 0 || paths.some((path) => path === "" || path.includes("\0"))) throw new TypeError("name at least one path");
}

/** Copies absolute local paths into `to` on the node. Answers the folder there. Throws a NodeError. */
export async function pushToNode(node: string, config: NodeConfig, paths: readonly string[], o: CopyOptions & { to?: string; exclude?: readonly string[]; onSize?: (size: { files: number; compressed: number }) => void }): Promise<string> {
  check(o.dir, paths);
  const exclude = o.exclude ?? [];
  let files = 0;
  let total = 0;
  const dry = pack(paths, exclude, o);
  await pipeline(dry.child.stdout!, counter((n) => { files += n; }), createGzip(), counter((n) => { total += n; }), new Writable({ write: (_chunk, _encoding, done) => done() })).catch(() => { /* tar's exit code says it. */ });
  const failed = (err: string) => new NodeError("refused", `the files could not be packed: ${lastLine(err) || (o.signal?.aborted === true ? "stopped" : "tar failed")}`);
  if (await dry.end !== 0) throw failed(dry.err());
  o.onSize?.({ files, compressed: total });

  const remote = spawnOnNode(node, shLine(UNPACK, [config.queue ?? "", o.dir, o.to ?? ""]), { ...o, shared: false });
  const remoteEnd = ended(remote);
  const out = textOf(remote.stdout!);
  const err = textOf(remote.stderr!);
  const local = pack(paths, exclude, o);
  let done = 0;
  let broken = false;
  // If tar here fails, the stream is cut off without its end, so the node reports an error as well.
  const tail = counter((n) => { done += n; o.onProgress?.({ done: Math.min(done, total), total }); });
  await pipeline(local.child.stdout!, createGzip(), tail, remote.stdin!, o.signal === undefined ? {} : { signal: o.signal }).catch(() => { broken = true; local.child.kill(); if (o.signal?.aborted === true) killGroup(remote); });
  const [code, localCode] = await Promise.all([remoteEnd, local.end]);
  if (o.signal?.aborted === true) throw new NodeError("refused", "stopped; the node may hold a part of the files");
  if (code === 255 || code === null) throw unreachable(node, err());
  const folder = /^kairos-in (.*)$/m.exec(out())?.[1];
  if (code !== 0 || folder === undefined) throw new NodeError("refused", `${node}: ${lastLine(err()) || "the files could not be unpacked"}`);
  if (localCode !== 0 || broken) throw failed(local.err());
  return folder;
}

/** Copies paths on the node into the local folder `to`. tar refuses names that would leave it. Throws a NodeError. */
export async function pullFromNode(node: string, config: NodeConfig, paths: readonly string[], to: string, o: CopyOptions): Promise<void> {
  check(o.dir, paths);
  mkdirSync(to, { recursive: true });
  const remote = spawnOnNode(node, shLine(PACK, [config.queue ?? "", o.dir, ...paths]), { ...o, shared: false });
  const remoteEnd = ended(remote);
  remote.stdin!.on("error", () => { /* Nothing is sent. */ });
  remote.stdin!.end();
  const err = textOf(remote.stderr!);
  const local = (o.spawn ?? nodeSpawn)(TAR, ["-xf", "-", "-C", to], { stdio: ["pipe", "ignore", "pipe"] });
  const localEnd = ended(local);
  const localErr = textOf(local.stderr!);
  let done = 0;
  let broken = false;
  const size = (): number | null => { const kib = /^kairos-size (\d+)$/m.exec(err())?.[1]; return kib === undefined ? null : Number(kib) * 1024; };
  await pipeline(remote.stdout!, createGunzip(), counter((n) => { done += n; o.onProgress?.({ done, total: size() }); }), local.stdin!, o.signal === undefined ? {} : { signal: o.signal })
    .catch(() => { broken = true; killGroup(remote); local.kill(); });
  const [code, localCode] = await Promise.all([remoteEnd, localEnd]);
  if (o.signal?.aborted === true) throw new NodeError("refused", `stopped; ${to} may hold a part of the files`);
  const said = err().split("\n").filter((line) => !line.startsWith("kairos-size ")).join("\n");
  if (code === 255) throw unreachable(node, said);
  if (code !== 0 && code !== null) throw new NodeError("refused", `${node}: ${lastLine(said) || "the files could not be packed"}`);
  if (localCode !== 0 && localCode !== null) throw new NodeError("refused", `the files could not be unpacked in ${to}: ${lastLine(localErr())}`);
  if (code === null || broken || localCode === null) throw new NodeError("unreachable", `${node}: the connection ended before every file arrived`);
}
