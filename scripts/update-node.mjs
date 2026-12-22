#!/usr/bin/env node
// KAI-343: builds and installs a self-contained Kairos headless daemon runtime onto an SSH-linked
// cluster node (such as node2), which has no canonical checkout, node, pnpm, or desktop app.
// Never copies any credential, token, or key to the node; preserves <support>/headless.json.
// Usage: node scripts/update-node.mjs --node <alias> [--repo <dir>] [--commit <sha>]
//          [--prebuilt <runtime-dir>] [--host <kairos-pty-bin>] [--dry-run]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assembleRealRuntime, runtimeVersion } from "../apps/desktop/scripts/assemble-daemon-payload.mjs";
import { repoVersion } from "./version.mjs";

const DEFAULT_REPO = fileURLToPath(new URL("..", import.meta.url));
const NODE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA = /^[0-9a-f]{40}$/;

export function parseArgs(argv) {
  const options = { node: null, repo: DEFAULT_REPO, commit: null, prebuilt: null, host: null, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--dry-run") options.dryRun = true;
    else if (["--node", "--repo", "--commit", "--prebuilt", "--host"].includes(flag)) {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      options[flag.slice(2)] = value;
    } else throw new Error(`unknown option ${flag}`);
  }
  if (options.node === null || !NODE_NAME.test(options.node)) throw new Error("--node must be a safe SSH Host alias");
  if (options.commit !== null && !SHA.test(options.commit)) throw new Error("--commit must be a 40-character SHA");
  options.repo = resolve(options.repo);
  return options;
}

const shQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;

function runSsh(node, script, { input, timeoutS = 300 } = {}) {
  const result = spawnSync("/usr/bin/ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", node, script], {
    encoding: "utf8",
    input,
    timeout: timeoutS * 1000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function defaultHostBinary() {
  const support = join(homedir(), "Library", "Application Support", "Kairos", "runtime");
  if (!existsSync(support)) return undefined;
  // Copy-safe host binary from the installed local runtime (never from shared Cargo target).
  const cli = join(homedir(), ".local", "bin", "kairos");
  try {
    const resolved = spawnSync("/bin/sh", ["-c", `readlink ${shQuote(cli)}`], { encoding: "utf8" }).stdout.trim();
    if (resolved) {
      const candidate = join(dirname(dirname(resolved)), "kairos-pty", "kairos-pty");
      if (existsSync(candidate)) return candidate;
    }
  } catch { /* fall through */ }
  return undefined;
}

export async function updateNode(options, log = (line) => process.stdout.write(`${line}\n`)) {
  const { node, repo, dryRun } = options;
  const commit = options.commit ?? execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const baseVersion = repoVersion(repo).version;
  const version = options.prebuilt
    ? JSON.parse(readFileSync(join(options.prebuilt, "manifest.json"), "utf8")).version
    : runtimeVersion(baseVersion, commit);
  log(`update-node: node=${node} version=${version} commit=${commit.slice(0, 12)}${dryRun ? " (dry run)" : ""}`);

  const remoteArch = runSsh(node, "uname -s; uname -m", { timeoutS: 30 });
  if (remoteArch.code !== 0) throw new Error(`cannot reach ${node} over SSH: ${remoteArch.stderr.trim()}`);
  const [osName, archName] = remoteArch.stdout.trim().split("\n").map((s) => s.trim());
  if (osName !== "Darwin" || archName !== "arm64") {
    throw new Error(`unsupported node platform ${osName}/${archName}; headless payload must match host platform/arch`);
  }

  if (dryRun) {
    const current = runSsh(node, '"$HOME/.local/bin/kairos" --version 2>/dev/null || echo missing', { timeoutS: 30 });
    log(`dry run: remote kairos is ${current.stdout.trim()}; would install ${version}`);
    return { node, version, commit, dryRun: true };
  }

  let scratch = null;
  let runtimeDir = options.prebuilt ? resolve(options.prebuilt) : null;
  try {
    if (runtimeDir === null) {
      scratch = mkdtempSync(join(tmpdir(), "kairos-node-rt-"));
      runtimeDir = join(scratch, version);
      const host = options.host ? resolve(options.host) : defaultHostBinary();
      log(`assembling headless payload ${version}${host ? ` (host ${host})` : ""}…`);
      await assembleRealRuntime({
        version: baseVersion,
        out: runtimeDir,
        source: { commit, dirty: false },
        repo,
        ...(host ? { host } : {}),
        log,
      });
    }

    const remoteBase = "$HOME/Library/Application Support/Kairos/runtime";
    const remoteDir = `${remoteBase}/${version}`;
    const already = runSsh(node, `test -f "${remoteDir}/manifest.json" && echo yes || echo no`, { timeoutS: 30 });
    if (already.stdout.trim() !== "yes") {
      log(`uploading runtime ${version} to ${node}…`);
      const tarParent = dirname(runtimeDir);
      const tarName = runtimeDir.slice(tarParent.length + 1);
      const pack = spawnSync("/usr/bin/tar", ["-C", tarParent, "-czf", "-", tarName], { maxBuffer: 512 * 1024 * 1024 });
      if (pack.status !== 0) throw new Error(`tar failed: ${pack.stderr?.toString() ?? ""}`);
      const unpack = spawnSync(
        "/usr/bin/ssh",
        ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15", node, `mkdir -p "${remoteBase}" && rm -rf "${remoteDir}.tmp" && mkdir -p "${remoteDir}.tmp" && tar -xzf - -C "${remoteDir}.tmp" --strip-components=1 && rm -rf "${remoteDir}" && mv "${remoteDir}.tmp" "${remoteDir}"`],
        { input: pack.stdout, maxBuffer: 32 * 1024 * 1024, timeout: 600_000 },
      );
      if (unpack.status !== 0) throw new Error(`upload failed: ${unpack.stderr?.toString() ?? ""}`);
    } else {
      log(`runtime ${version} already present on ${node}; skipping upload`);
    }

    log(`suspending sessions and activating ${version} on ${node}…`);
    const activate = runSsh(
      node,
      [
        "set -e",
        `RT="${remoteDir}"`,
        'if [ -x "$HOME/.local/bin/kairos" ]; then "$HOME/.local/bin/kairos" session pause-all --hold-minutes 10 >/dev/null 2>&1 || true; fi',
        '"$RT/bin/kairos-services" activate',
        'mkdir -p "$HOME/.local/bin"',
        'ln -sfn "$RT/bin/kairos" "$HOME/.local/bin/kairos.tmp-update" && mv -f "$HOME/.local/bin/kairos.tmp-update" "$HOME/.local/bin/kairos"',
        'for i in $(seq 1 30); do if "$HOME/.local/bin/kairos" session list --limit 1 >/dev/null 2>&1; then break; fi; sleep 1; done',
        '"$HOME/.local/bin/kairos" session resume-paused >/dev/null 2>&1 || true',
        '"$HOME/.local/bin/kairos" --version',
      ].join("\n"),
      { timeoutS: 300 },
    );
    if (activate.code !== 0) throw new Error(`activation failed on ${node}: ${activate.stderr || activate.stdout}`);
    log(`update-node complete: ${node} -> ${activate.stdout.trim()}`);
    return { node, version, commit, dryRun: false };
  } finally {
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

async function main(argv) {
  let options;
  try { options = parseArgs(argv); } catch (error) { process.stderr.write(`update-node: ${error.message}\n`); return 2; }
  try { await updateNode(options); return 0; } catch (error) { process.stderr.write(`update-node: ${(error).message}\n`); return 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
