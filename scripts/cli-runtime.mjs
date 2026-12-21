// Materialize the real CLI and service dependency graph outside the checkout.
// Workspace paths stay intact so schemas, migrations and worker entries resolve.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { applyReleaseFlags } from "../services/kairosd/scripts/release-flags.mjs";
import { LABELS, servicePlist, STABLE_EXEC, stableExecDir, stableProgram } from "./service-units.mjs";
import { fullVersion, repoVersion } from "./version.mjs";

export { LABELS, servicePlist, STABLE_EXEC, stableExecDir, stableProgram };

export const NODE_VERSION = "24.22.2";
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const inside = (root, path) => { const part = relative(root, path); return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`)); };
export const shellQuote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;

function dependencyDirectory(owner, name) {
  for (let at = owner; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(at) === at) throw new Error(`Missing installed runtime dependency ${name} from ${owner}`);
  }
}

function copyPackage(source, destination, workspace) {
  mkdirSync(destination, { recursive: true });
  if (workspace) {
    for (const name of ["package.json", "dist", "schema", "manifest", "hooks"]) {
      if (existsSync(join(source, name))) cpSync(join(source, name), join(destination, name), { recursive: true });
    }
    // A service may use a directly executable ES module entry.
    for (const name of readdirSync(source).filter((name) => name.endsWith(".mjs"))) copyFileSync(join(source, name), join(destination, name));
  } else {
    cpSync(source, destination, { recursive: true, filter: (path) => path === source || !relative(source, path).split(sep).includes("node_modules") });
  }
}

export function fileManifest(root) {
  root = realpathSync(root);
  const files = [];
  function walk(at) {
    for (const entry of readdirSync(at).sort()) {
      const path = join(at, entry), stat = lstatSync(path), name = relative(root, path);
      if (stat.isSymbolicLink()) {
        const read = readlinkSync(path);
        // A Windows junction always reads as an absolute path; the manifest keeps it relative, as elsewhere.
        const target = process.platform === "win32" && isAbsolute(read) ? relative(dirname(path), read) : read;
        if (isAbsolute(target) || !inside(root, resolve(dirname(path), target)) || !inside(root, realpathSync(path))) throw new Error(`Runtime link escapes payload: ${name}`);
        files.push({ path: name, link: target });
      } else if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) files.push({ path: name, sha256: hash(readFileSync(path)), bytes: stat.size, mode: stat.mode & 0o777 });
      else throw new Error(`Unsupported runtime file: ${name}`);
    }
  }
  walk(root);
  return files;
}

export function verifyManifest(root, manifest) {
  const actual = fileManifest(root).filter((row) => row.path !== "manifest.json");
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) throw new Error("Staged runtime does not match its file manifest");
}

// `relocatable` writes a bin/kairos that finds its runtime from its own path, for
// a payload copied into <support>/runtime/<version>/ after assembly (the app).
// Windows makes a folder symlink only for administrators or in Developer Mode, so a
// Windows runtime links with junctions. Those hold absolute paths: stage it where it stays.
// `version` is the app's version; by default, the one the Git tags give `commit`.
export function stageRuntime({ repo, out, runtime = out, commit, version = repoVersion(repo, commit).version, node = process.execPath, host, modelEntry, relocatable = false, platform = process.platform }) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("A full source commit is required");
  repo = realpathSync(repo);
  out = resolve(out);
  if (existsSync(out)) throw new Error(`Runtime destination already exists: ${out}`);
  if (execFileSync(node, ["--version"], { encoding: "utf8" }).trim() !== `v${NODE_VERSION}`) throw new Error(`Runtime requires Node ${NODE_VERSION}`);
  const workspaces = new Map();
  for (const group of ["apps", "services", "packages"]) {
    for (const dir of readdirSync(join(repo, group))) {
      const path = join(repo, group, dir);
      if (existsSync(join(path, "package.json"))) workspaces.set(json(join(path, "package.json")).name, path);
    }
  }
  const selectedModel = modelEntry ?? ["services/kairos-term/dist/main.js", "services/kairos-term/main.mjs"].find((part) => existsSync(join(repo, part)));
  if (!selectedModel || !inside(repo, resolve(repo, selectedModel)) || !existsSync(resolve(repo, selectedModel))) throw new Error("A real kairos-term entry is required; stub and disabled models are not installable");
  const model = resolve(repo, selectedModel);
  if (!inside(join(repo, "services", "kairos-term"), realpathSync(model))) throw new Error("Terminal model must belong to services/kairos-term");
  const modelPackage = workspaces.get("@kairos/kairos-term");
  if (!modelPackage) throw new Error("Missing @kairos/kairos-term production package");
  const rustHost = host ?? join(repo, "target", "release", executableName("kairos-pty", platform));
  if (!lstatSync(rustHost).isFile()) throw new Error("Rust host must be a regular file");
  mkdirSync(out, { recursive: true, mode: 0o700 });
  writeFileSync(join(out, "package.json"), '{"private":true,"type":"module"}\n');
  const copied = new Map();
  function materialize(source) {
    source = realpathSync(source);
    if (copied.has(source)) return copied.get(source);
    const metadata = json(join(source, "package.json"));
    const workspace = workspaces.get(metadata.name) === source;
    const destination = workspace ? join(out, relative(repo, source)) : join(out, "vendor", `${metadata.name.replaceAll("/", "-")}-${hash(source).slice(0, 12)}`);
    copied.set(source, destination);
    copyPackage(source, destination, workspace);
    for (const name of Object.keys(metadata.dependencies ?? {})) {
      const dependency = workspaces.get(name) ?? dependencyDirectory(source, name);
      const target = materialize(dependency);
      const link = join(destination, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      if (process.platform === "win32") symlinkSync(target, link, "junction");
      else symlinkSync(relative(dirname(link), target), link, "dir");
    }
    return destination;
  }
  for (const name of ["@kairos/cli", "@kairos/kairosd", "@kairos/kairos-term"]) {
    const source = workspaces.get(name);
    if (!source) throw new Error(`Missing workspace ${name}`);
    materialize(source);
  }
  // `kairos --version` and `kairosd --version` read their own package's manifest.
  const appVersion = fullVersion(version, commit);
  for (const part of ["apps/cli", "services/kairosd"]) {
    const file = join(out, part, "package.json");
    writeFileSync(file, `${JSON.stringify({ ...json(file), version: appVersion }, null, 2)}\n`);
  }
  cpSync(join(repo, "migrations"), join(out, "migrations"), { recursive: true });
  // M12 (KAI-094): the phone PWA the remote gateway serves, beside kairosd's package, where
  // services/kairosd/src/remote/runtime.ts looks first. Both install-cli and the app payload
  // stage through here; a runtime without it publishes a gateway with no app, so fail instead.
  const web = join(repo, "apps", "remote-web", "dist");
  if (!existsSync(join(web, "index.html"))) throw new Error("The phone app is not built (apps/remote-web/dist); run its build first");
  cpSync(web, join(out, "services", "kairosd", "remote-web"), { recursive: true });
  applyReleaseFlags(join(out, "services", "kairosd", "dist"));
  for (const [source, target] of [[node, executableName("node/bin/node", platform)], [rustHost, executableName("kairos-pty/kairos-pty", platform)]]) {
    mkdirSync(dirname(join(out, target)), { recursive: true });
    copyFileSync(source, join(out, target));
    chmodSync(join(out, target), 0o755);
  }
  for (const [directory, entry] of [["kairosd", "services/kairosd/dist/main.js"], ["kairos-term", relative(repo, model)]]) {
    if (!existsSync(join(out, entry))) throw new Error(`Missing compiled runtime entry ${entry}`);
    mkdirSync(join(out, directory), { recursive: true });
    writeFileSync(join(out, directory, "main.js"), `import ${JSON.stringify(`../${entry.split(sep).join("/")}`)};\n`);
  }
  if (!existsSync(join(out, "apps/cli/dist/main.js"))) throw new Error("CLI is not built");
  mkdirSync(join(out, "bin"), { recursive: true });
  const prelude = runtimeDirPrelude(process.platform);
  // On Windows this sh wrapper is for Git Bash, the shell some agents use; cmd and PowerShell take kairos.cmd.
  const wrapper = relocatable || platform === "win32"
    ? runtimeWrapper("apps/cli/dist/main.js", prelude)
    : `#!/bin/sh\n${prelude}exec ${shellQuote(join(runtime, "node/bin/node"))} ${shellQuote(join(runtime, "apps/cli/dist/main.js"))} "$@"\n`;
  writeFileSync(join(out, "bin", "kairos"), wrapper, { mode: 0o755 });
  if (platform === "win32") writeFileSync(join(out, "bin", "kairos.cmd"), '@"%~dp0..\\node\\bin\\node.exe" "%~dp0..\\apps\\cli\\dist\\main.js" %*\r\n');
  return { version: `cli-${commit}`, app_version: appVersion, source_commit: commit, node_version: NODE_VERSION, host_impl: "portable-pty", ksp_major: 1, pty_ipc_major: 1 };
}

/** A program's file name on an OS. */
export const executableName = (path, platform = process.platform) => (platform === "win32" ? `${path}.exe` : path);

/**
 * Lines for the `kairos` wrapper on Linux. The services listen in the user's
 * runtime directory, but an agent, a cron job or a `su` shell has no
 * XDG_RUNTIME_DIR, so the CLI would look elsewhere. Empty on other systems.
 */
export const runtimeDirPrelude = (platform = process.platform) =>
  platform === "linux" ? 'if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$(id -u)" ]; then export XDG_RUNTIME_DIR="/run/user/$(id -u)"; fi\n' : "";

/**
 * An sh command in <runtime>/bin that runs `script` on the runtime's own Node, wherever the runtime is.
 * It may be started through a symlink, so it follows links first; `readlink -f` is missing on older
 * macOS. After a link, `cd -P`: a relative link's ".." means the real parent folder.
 */
export const runtimeWrapper = (script, prelude = "") => `#!/bin/sh
${prelude}self="$0"; physical=
while [ -L "$self" ]; do
  physical=-P; link="$(readlink "$self")"
  case "$link" in /*) self="$link" ;; *) self="$(dirname "$self")/$link" ;; esac
done
rt="$(cd $physical "$(dirname "$self")/.." && pwd)"
exec "$rt/node/bin/node" "$rt/${script}" "$@"
`;
export const SERVICES_WRAPPER = runtimeWrapper("bin/kairos-services.js", "# Runs kairos-services on this runtime's own Node.\n");

/** Puts kairos-services, with the files it imports, into <root>/bin. */
export function placeKairosServices(root) {
  const scripts = dirname(fileURLToPath(import.meta.url));
  const bin = join(root, "bin");
  mkdirSync(join(bin, "service-manager"), { recursive: true });
  copyFileSync(join(scripts, "kairos-services.mjs"), join(bin, "kairos-services.js"));
  chmodSync(join(bin, "kairos-services.js"), 0o755);
  for (const name of ["service-units.mjs", ...readdirSync(join(scripts, "service-manager")).filter((name) => name.endsWith(".mjs")).map((name) => `service-manager/${name}`)]) {
    copyFileSync(join(scripts, name), join(bin, name));
    chmodSync(join(bin, name), 0o644);
  }
  const wrapper = join(bin, "kairos-services");
  writeFileSync(wrapper, SERVICES_WRAPPER);
  chmodSync(wrapper, 0o755);
}

/** Ships the failure reporter (scripts/report-failure.mjs) as bin/report-failure.mjs. False when this source has none. */
export function placeReportFailure(root, repo) {
  const source = join(repo, "scripts", "report-failure.mjs");
  if (!existsSync(source)) return false;
  mkdirSync(join(root, "bin"), { recursive: true });
  copyFileSync(source, join(root, "bin", "report-failure.mjs"));
  chmodSync(join(root, "bin", "report-failure.mjs"), 0o755);
  return true;
}

/**
 * KAI-117 (M11): committed benchmark results, so the installed kairosd's performance, latency and
 * token reports read the results of the commit it was built from (kairosd looks for
 * <runtime>/benchmarks/results). Only git-tracked files; a source without Git or results stages
 * none, and those reports then say their rows are unmeasured. Returns the number of files staged.
 */
export function stageBenchmarkResults(repo, out) {
  let tracked;
  try {
    tracked = execFileSync("git", ["-C", repo, "ls-files", "-z", "--", "benchmarks/results"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\0").filter(Boolean);
  } catch {
    return 0;
  }
  let staged = 0;
  for (const path of tracked) {
    const source = join(repo, path);
    if (!existsSync(source) || !lstatSync(source).isFile()) continue;
    mkdirSync(dirname(join(out, path)), { recursive: true });
    copyFileSync(source, join(out, path));
    staged += 1;
  }
  return staged;
}

export function signRuntime(root, repo) {
  const files = fileManifest(root).filter((row) => row.sha256).map((row) => row.path);
  const machO = files.filter((name) => {
    const bytes = readFileSync(join(root, name));
    return bytes.length >= 4 && [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe].includes(bytes.readUInt32BE(0));
  });
  for (const name of [...machO.filter((name) => name !== "node/bin/node"), "node/bin/node"]) {
    const entitlements = name === "node/bin/node" ? ["--entitlements", join(repo, "apps/desktop/build-resources/entitlements.node.plist")] : [];
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", ...entitlements, join(root, name)], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", join(root, name)], { stdio: "pipe" });
  }
  return machO;
}

// The runtime file each unit's stable program copies (see STABLE_EXEC in service-units.mjs).
export const STABLE_SOURCES = { host: "kairos-pty/kairos-pty", coordinator: "node/bin/node" };

/**
 * KAI-113: puts the runtime's two launchd programs at their fixed paths, so macOS
 * keeps one privacy entry each across installs. A program whose bytes already
 * match is left alone (its inode, path and grant stay); a different one replaces
 * it by rename, never by writing into the old file, which a running process may
 * still map. Call it only while both units are stopped. `restore()` puts back the
 * previous files; `commit()` drops their backups. Any failure restores first.
 */
export function syncStableExec(runtime, support, { rename = renameSync } = {}) {
  const directory = stableExecDir(support);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const changes = [];
  const restore = () => {
    for (const change of changes.splice(0).reverse()) {
      // rename(2) between two links of one file succeeds and keeps both, so drop the backup after.
      if (change.backup) { renameSync(change.backup, change.target); rmSync(change.backup, { force: true }); }
      else rmSync(change.target, { force: true });
    }
  };
  try {
    for (const unit of ["host", "coordinator"]) {
      const source = join(runtime, STABLE_SOURCES[unit]), target = stableProgram(unit, support);
      const bytes = readFileSync(source);
      let current = null;
      try { current = lstatSync(target); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (current && !current.isFile()) throw new Error(`Refusing to replace a non-file stable program: ${target}`);
      if (current?.size === bytes.length && readFileSync(target).equals(bytes)) continue;
      const temporary = `${target}.tmp-${randomUUID()}`;
      try {
        copyFileSync(source, temporary);
        chmodSync(temporary, 0o755);
        const backup = current ? `${target}.previous-${randomUUID()}` : null;
        if (backup) linkSync(target, backup);
        changes.push({ unit, target, backup });
        rename(temporary, target);
      } finally {
        rmSync(temporary, { force: true });
      }
    }
  } catch (error) {
    restore();
    throw error;
  }
  const summary = changes.map(({ unit, target, backup }) => ({ unit, target, status: backup ? "replaced" : "created" }));
  return {
    changes: summary,
    restore,
    commit: () => { for (const change of changes.splice(0)) if (change.backup) rmSync(change.backup, { force: true }); },
  };
}
