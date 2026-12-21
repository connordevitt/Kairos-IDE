// Assembles the daemon payload that the app bundle carries in
// Contents/Resources/daemon (M13 section 4): the Tauri bundler copies it through
// bundle.resources (package-mac.mjs). The layout matches one
// <support>/runtime/<version>/ folder, so staging is a verified copy.
//
// Two payloads:
//
// --payload real (the Tauri app, KAI-079 decision A, KAI-081): the real CLI and
// service runtime from scripts/cli-runtime.mjs stageRuntime, hoisted so it has
// no symlink (Rust staging copies regular files only):
//
//   daemon/
//     manifest.json            version, source_commit, pins, every file's sha256, size, mode
//     package.json             {"type":"module"}
//     node/bin/node            standalone Node 24.22.2 (D2: A + T1), official archive pinned by hash
//     node_modules/@kairos/*   kairosd, kairos-term, the CLI, and their workspace packages
//     node_modules/<package>   better-sqlite3 13.0.3 and the other runtime dependencies, one copy each
//     node_modules/migrations  the SQL migrations, where @kairos/storage's default finds them
//     kairosd/main.js          imports the real coordinator entry
//     kairos-term/main.js      imports the real terminal model entry
//     kairos-pty/kairos-pty    the Rust PTY host
//     bin/kairos               the CLI, relative to its own runtime folder
//     bin/kairos-services      unit installer (sh wrapper), bin/kairos-services.js, bin/service-units.mjs, bin/service-manager/
//     bin/report-failure.mjs   files a GitHub issue for a failed step, when the user agreed to it
//
// --payload stub (the CLI default; the payload tests use it):
// the KAI-008 stub daemons from conformance/packaging/stubs. The app's Rust
// staging refuses it (no source_commit), because its kairos-services uses the
// real launchd label.
//
//     package.json             {"type":"module"} for the stubs
//     lib/common.js            stub helpers
//     kairosd/main.js          stub coordinator; loads better-sqlite3
//     kairos-pty/kairos-pty    the Rust PTY host (default); with --pty-host node, instead
//                              kairos-pty/main.js, the stub host that loads node-pty
//     kairos-term/main.js      stub terminal model (D1: C)
//     native/node-pty/         node-pty 1.2.0-beta.18, own layout, this target's prebuilds only
//                              (only with --pty-host node: nothing else loads it)
//     native/better-sqlite3/   better-sqlite3 13.0.3, own layout, this target's prebuild only
//     bin/kairos-services      unit installer (sh wrapper) and bin/kairos-services.js
//
// On macOS it signs inside out (addons, other Mach-O, node) before hashing, so
// the manifest records the signed bytes.
// KAIROS_MAC_IDENTITY picks the identity: "-" (ad hoc, the Phase 0 default),
// a Developer ID name or hash, or "none" to leave binaries as shipped.
//
// The PTY host (stub payload): --pty-host rust (the default) or node, or
// KAIROS_PAYLOAD_PTY_HOST. rust builds the kairos-pty binary from this checkout
// (cargo build --release --locked) and ships it with manifest host_impl
// "portable-pty" (M13 section 4). The real payload always ships the Rust host;
// --host <file> reuses a release binary built from the same Rust sources.
//
// Usage: node scripts/assemble-daemon-payload.mjs [--payload stub|real] [--version <v>] [--out <dir>]
//        [--pty-host node|rust] [--host <kairos-pty>] [--commit <sha>]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { placeKairosServices, placeReportFailure, runtimeDirPrelude, runtimeWrapper, SERVICES_WRAPPER, stageRuntime } from "../../../scripts/cli-runtime.mjs";
import { fullVersion, repoVersion } from "../../../scripts/version.mjs";

export { placeKairosServices };

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
const stubsDir = join(repoRoot, "conformance", "packaging", "stubs");
const entitlementsDir = join(desktopDir, "build-resources");

export const NODE_VERSION = "24.22.2";
export const PAYLOAD_PINS = { node: NODE_VERSION, "node-pty": "1.2.0-beta.18", "better-sqlite3": "13.0.3" };

// The lockfile already pins the official Node archive per platform with a
// sha256 integrity, so it is the one source of truth for the D2 runtime.
export function nodeArchiveFromLockfile(lockText, platform = process.platform, arch = process.arch) {
  const nodePlatform = platform === "win32" ? "win" : platform;
  const file = `node-v${NODE_VERSION}-${nodePlatform}-${arch}.${platform === "win32" ? "zip" : "tar.gz"}`;
  const url = `https://nodejs.org/download/release/v${NODE_VERSION}/${file}`;
  const at = lockText.indexOf(`url: ${url}\n`);
  // The integrity line precedes the url inside the same variant block.
  const integrity = at < 0 ? null : /integrity: sha256-([A-Za-z0-9+/=]+)\n(?:(?!archive:)[^]*?)$/.exec(lockText.slice(Math.max(0, at - 400), at));
  if (!integrity) {
    throw new Error(`pnpm-lock.yaml pins no Node ${NODE_VERSION} archive for ${platform}-${arch}`);
  }
  return { url, sha256: Buffer.from(integrity[1], "base64").toString("hex"), file };
}

async function sha256File(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

function cacheRoot() {
  if (process.env.KAIROS_CI_CACHE) {
    return process.env.KAIROS_CI_CACHE;
  }
  return process.platform === "darwin" ? join(homedir(), "Library", "Caches", "kairos") : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "kairos");
}

async function fetchNodeArchive(archive, log) {
  const dir = join(cacheRoot(), "node-archives");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, archive.file);
  if (existsSync(target) && (await sha256File(target)) === archive.sha256) {
    log(`node archive: reusing ${target}`);
    return target;
  }
  log(`node archive: downloading ${archive.url}`);
  const response = await fetch(archive.url);
  if (!response.ok) {
    throw new Error(`GET ${archive.url} returned ${response.status}`);
  }
  const partial = `${target}.partial-${process.pid}`;
  writeFileSync(partial, Buffer.from(await response.arrayBuffer()));
  const actual = await sha256File(partial);
  if (actual !== archive.sha256) {
    rmSync(partial, { force: true });
    throw new Error(`${archive.file} has sha256 ${actual}; pnpm-lock.yaml pins ${archive.sha256}`);
  }
  renameSync(partial, target);
  return target;
}

function copyTree(from, to, keep = () => true) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const dest = join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, dest, keep);
    } else if (entry.isFile() && keep(source)) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
      chmodSync(dest, statSync(source).mode & 0o777);
    }
  }
}

function packageDir(name) {
  // node-pty is a kairos-pty dependency; better-sqlite3 belongs to packages/storage.
  const owner = name === "node-pty" ? "services/kairos-pty" : "packages/storage";
  const require = createRequire(join(repoRoot, owner, "package.json"));
  return dirname(require.resolve(`${name}/package.json`));
}

function assertVersion(dir, name) {
  const { version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (version !== PAYLOAD_PINS[name]) {
    throw new Error(`${name} resolved to ${version}; master plan §0 pins ${PAYLOAD_PINS[name]}`);
  }
}

export const PTY_HOSTS = { node: "node-pty", rust: "portable-pty" };
export const DEFAULT_PTY_HOST = "rust";

export function ptyHostFrom(value) {
  const host = value ?? DEFAULT_PTY_HOST;
  if (!Object.hasOwn(PTY_HOSTS, host)) {
    throw new Error(`--pty-host must be ${Object.keys(PTY_HOSTS).join(" or ")}, got ${host}`);
  }
  return host;
}

// The Rust host, built from this checkout so the payload never carries a stale
// binary. Cargo.lock pins every crate (--locked); the binary is its own session
// keeper, so this one file is the whole host.
function buildRustHost(platform, log) {
  const exe = platform === "win32" ? "kairos-pty.exe" : "kairos-pty";
  log("kairos-pty: cargo build --release --locked -p kairos-pty");
  execFileSync("cargo", ["build", "--release", "--locked", "-p", "kairos-pty"], { cwd: repoRoot, stdio: ["ignore", "ignore", "inherit"] });
  return join(repoRoot, "target", "release", exe);
}

function copyRustHost(out, platform, log) {
  const exe = platform === "win32" ? "kairos-pty.exe" : "kairos-pty";
  const from = buildRustHost(platform, log);
  const to = join(out, "kairos-pty", exe);
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
  chmodSync(to, 0o755);
}

const runtimeJs = (file) => file.endsWith(".js") && !file.endsWith(".test.js");

function copyNodePty(out, platform, arch) {
  const from = packageDir("node-pty");
  assertVersion(from, "node-pty");
  const to = join(out, "native", "node-pty");
  mkdirSync(to, { recursive: true });
  copyFileSync(join(from, "package.json"), join(to, "package.json"));
  copyFileSync(join(from, "LICENSE"), join(to, "LICENSE"));
  copyTree(join(from, "lib"), join(to, "lib"), runtimeJs);
  const prebuilds = join(from, "prebuilds", `${platform}-${arch}`);
  if (existsSync(prebuilds)) {
    copyTree(prebuilds, join(to, "prebuilds", `${platform}-${arch}`), (file) => !file.endsWith(".pdb"));
  } else {
    // Linux has no node-pty prebuild; the install compiled build/Release.
    copyTree(join(from, "build", "Release"), join(to, "build", "Release"), (file) => file.endsWith(".node"));
  }
  const helper = join(to, "prebuilds", `${platform}-${arch}`, "spawn-helper");
  if (platform === "darwin") {
    if (!existsSync(helper)) {
      throw new Error(`node-pty spawn-helper missing for ${platform}-${arch}`);
    }
    // node-pty 1.1.0 shipped it 0644 (M13 section 4); every macOS spawn needs it executable.
    chmodSync(helper, 0o755);
  }
}

function copyBetterSqlite3(out, platform, arch) {
  const from = packageDir("better-sqlite3");
  assertVersion(from, "better-sqlite3");
  const to = join(out, "native", "better-sqlite3");
  mkdirSync(to, { recursive: true });
  copyFileSync(join(from, "package.json"), join(to, "package.json"));
  copyFileSync(join(from, "LICENSE"), join(to, "LICENSE"));
  copyTree(join(from, "lib"), join(to, "lib"), runtimeJs);
  const targets = platform === "linux" ? [`linux-${arch}`, `linuxmusl-${arch}`] : [`${platform}-${arch}`];
  for (const target of targets) {
    const addon = join(from, "prebuilds", `${target}.node`);
    if (!existsSync(addon)) {
      throw new Error(`better-sqlite3 ships no prebuild ${target}.node`);
    }
    mkdirSync(join(to, "prebuilds"), { recursive: true });
    copyFileSync(addon, join(to, "prebuilds", `${target}.node`));
  }
}

export function copyStubs(out, { ptyHost = DEFAULT_PTY_HOST } = {}) {
  const place = [
    ["common.mjs", "lib/common.js", 0o644],
    ["kairosd.mjs", "kairosd/main.js", 0o755],
    ...(ptyHost === "node" ? [["kairos-pty.mjs", "kairos-pty/main.js", 0o755]] : []),
    ["kairos-term.mjs", "kairos-term/main.js", 0o755],
    ["kairos-services.mjs", "bin/kairos-services.js", 0o755],
  ];
  // Stubs are ES modules; native/<package>/package.json keeps each addon CommonJS.
  writeFileSync(join(out, "package.json"), `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`);
  for (const [from, to, mode] of place) {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(join(stubsDir, from), join(out, to));
    chmodSync(join(out, to), mode);
  }
  const wrapper = join(out, "bin", "kairos-services");
  writeFileSync(wrapper, SERVICES_WRAPPER);
  chmodSync(wrapper, 0o755);
}

function walk(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? walk(full, base) : [relative(base, full).split(sep).join("/")];
  });
}

function isMachO(file) {
  const bytes = readFileSync(file);
  if (bytes.length < 4) return false;
  const head = bytes.readUInt32BE(0);
  return [0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe].includes(head);
}

// Hardened runtime turns on library validation, which only accepts code from
// the process's own Team ID (M13 section 4 rule 4). Ad hoc signatures carry no
// Team ID, so on 2026-11-10 an ad hoc hardened node refused both addons with
// "mapping process and mapped file (non-platform) have different Team IDs".
// Ad hoc builds therefore sign without it; any real identity turns it on.
export const hardenedFor = (identity) => identity !== "-";

// M13 section 4, macOS signing rules 1 to 3: inside out, hardened runtime on
// every Mach-O, and exactly one entitlement (allow-jit) on the Node binary.
export function signMacPayload(out, identity, log) {
  const machO = walk(out).filter((file) => isMachO(join(out, file)));
  const node = "node/bin/node";
  const order = [...machO.filter((file) => file.endsWith(".node")), ...machO.filter((file) => !file.endsWith(".node") && file !== node), node];
  for (const file of order) {
    const args = ["--force", "--sign", identity];
    if (hardenedFor(identity)) {
      args.push("--options", "runtime", "--timestamp");
    }
    if (file === node) {
      args.push("--entitlements", join(entitlementsDir, "entitlements.node.plist"));
    }
    execFileSync("codesign", [...args, join(out, file)], { stdio: ["ignore", "ignore", "inherit"] });
    log(`signed ${file}${hardenedFor(identity) ? " (hardened runtime)" : ""}${file === node ? " (allow-jit)" : ""}`);
  }
  return order;
}

/**
 * The modes a .deb gives its files: 644, or 755 for programs. A clone made under umask 0002, which Ubuntu
 * uses, has 664, and then the packaged files would not match the manifest (KAI-240).
 */
export function standardModes(out) {
  for (const file of walk(out)) {
    const full = join(out, file), mode = statSync(full).mode & 0o777, standard = mode & 0o111 ? 0o755 : 0o644;
    if (mode !== standard) chmodSync(full, standard);
  }
}

export async function buildManifest(out, version, ptyHost = DEFAULT_PTY_HOST) {
  const files = [];
  for (const file of walk(out).filter((name) => name !== "manifest.json").sort()) {
    const full = join(out, file);
    const stat = statSync(full);
    files.push({ path: file, sha256: await sha256File(full), bytes: stat.size, mode: stat.mode.toString(8) });
  }
  return { version, node_version: NODE_VERSION, host_impl: PTY_HOSTS[ptyHostFrom(ptyHost)], ksp_major: 1, pty_ipc_major: 1, files };
}

// The pinned official Node binary and its LICENSE, into <out>/node/.
async function placeNode(out, platform, arch, log) {
  const archive = nodeArchiveFromLockfile(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"), platform, arch);
  const tarball = await fetchNodeArchive(archive, log);
  const top = archive.file.replace(/\.(tar\.gz|zip)$/, "");
  const scratch = join(out, "..", `.node-extract-${process.pid}`);
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(join(out, "node", "bin"), { recursive: true });
  // Windows keeps node.exe at the archive root; the payload uses bin/ everywhere.
  const nodeBinary = platform === "win32" ? "node.exe" : "bin/node";
  const nodeTarget = join(out, "node", "bin", platform === "win32" ? "node.exe" : "node");
  execFileSync("tar", ["-xf", tarball, "-C", scratch, `${top}/${nodeBinary}`, `${top}/LICENSE`]);
  copyFileSync(join(scratch, top, nodeBinary), nodeTarget);
  chmodSync(nodeTarget, 0o755);
  copyFileSync(join(scratch, top, "LICENSE"), join(out, "node", "LICENSE"));
  rmSync(scratch, { recursive: true, force: true });
  return nodeTarget;
}

export async function assemble({ version, out, platform = process.platform, arch = process.arch, identity = process.env.KAIROS_MAC_IDENTITY ?? "-", ptyHost = process.env.KAIROS_PAYLOAD_PTY_HOST, log = console.error }) {
  const host = ptyHostFrom(ptyHost);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "node", "bin"), { recursive: true });

  await placeNode(out, platform, arch, log);

  copyStubs(out, { ptyHost: host });
  if (host === "rust") {
    copyRustHost(out, platform, log);
  } else {
    copyNodePty(out, platform, arch);
  }
  copyBetterSqlite3(out, platform, arch);

  let signed = [];
  if (platform === "darwin" && identity !== "none") {
    signed = signMacPayload(out, identity, log);
  }
  const manifest = await buildManifest(out, version, host);
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`payload ${version} (${manifest.host_impl}): ${manifest.files.length} files, ${manifest.files.reduce((sum, f) => sum + f.bytes, 0)} bytes, ${signed.length} Mach-O signed with ${platform === "darwin" ? identity : "n/a"}`);
  return manifest;
}

// ---- The real runtime payload (--payload real).

function symlinksUnder(root) {
  const links = [];
  const walkLinks = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) links.push(full);
      else if (entry.isDirectory()) walkLinks(full);
    }
  };
  walkLinks(root);
  return links;
}

function removeEmptyDirs(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyDirs(join(dir, entry.name));
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

const packageName = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name;

// Rewrites stageRuntime's linked tree (workspace paths plus vendor/ with
// node_modules symlinks) into one node_modules/ folder with exactly one real
// copy of each package, as a hoisting package manager lays it out. Node's
// resolution walks up to <rt>/node_modules from every package, so the graph
// resolves without links, and no module or native addon loads twice. The SQL
// migrations move to node_modules/migrations, where @kairos/storage's default
// (`../../../migrations/` from its dist/) finds them. Two packages that claim
// one name fail assembly instead of shadowing each other.
export function hoistRuntime(rt, roots) {
  const byName = new Map();
  const claim = (name, dir) => {
    const prior = byName.get(name);
    if (prior && prior !== dir) throw new Error(`two packages claim ${name}: ${relative(rt, prior)} and ${relative(rt, dir)}`);
    byName.set(name, dir);
  };
  for (const root of roots) claim(packageName(join(rt, root)), realpathSync(join(rt, root)));
  const links = symlinksUnder(rt);
  for (const link of links) {
    const target = realpathSync(link);
    if (!target.startsWith(`${realpathSync(rt)}${sep}`)) throw new Error(`runtime link escapes the payload: ${relative(rt, link)}`);
    claim(packageName(target), target);
  }
  for (const link of links) rmSync(link);
  const realRt = realpathSync(rt);
  const moved = new Map();
  for (const [name, dir] of byName) {
    const dest = join(realRt, "node_modules", ...name.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(dir, dest);
    moved.set(relative(realRt, dir).split(sep).join("/"), `node_modules/${name}`);
  }
  renameSync(join(realRt, "migrations"), join(realRt, "node_modules", "migrations"));
  for (const group of ["apps", "services", "packages", "vendor"]) removeEmptyDirs(join(realRt, group));
  for (const node of ["node_modules"]) removeEmptyDirs(join(realRt, node));
  const left = ["apps", "services", "packages", "vendor"].filter((group) => existsSync(join(realRt, group)));
  if (left.length) throw new Error(`hoisting left files outside node_modules: ${left.join(", ")}`);
  if (symlinksUnder(rt).length) throw new Error("hoisting left a symlink");
  return moved;
}

// Points the fixed entry files at the hoisted packages.
export function rewriteEntries(rt, moved) {
  const relocate = (path) => {
    for (const [from, to] of moved) if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
    throw new Error(`entry ${path} is in no hoisted package`);
  };
  for (const directory of ["kairosd", "kairos-term"]) {
    const file = join(rt, directory, "main.js");
    const entry = JSON.parse(/^import (".*");\n$/.exec(readFileSync(file, "utf8"))[1]).replace(/^\.\.\//, "");
    writeFileSync(file, `import ${JSON.stringify(`../${relocate(entry)}`)};\n`);
  }
  const cli = relocate("apps/cli/dist/main.js");
  writeFileSync(join(rt, "bin", "kairos"), runtimeWrapper(cli, runtimeDirPrelude()), { mode: 0o755 });
}

// better-sqlite3 ships every platform's prebuild and its C sources; the
// runtime loads only prebuilds/<platform>-<arch>.node (as the stub payload's
// copyBetterSqlite3 does). Drops the rest, and fails if this target's is missing.
export function pruneForeignPrebuilds(rt, platform = process.platform, arch = process.arch) {
  const dir = join(rt, "node_modules", "better-sqlite3");
  const keep = `${platform}-${arch}.node`;
  if (!existsSync(join(dir, "prebuilds", keep))) throw new Error(`better-sqlite3 ships no prebuild ${keep}`);
  const removed = [];
  for (const name of readdirSync(join(dir, "prebuilds")).filter((name) => name !== keep)) {
    rmSync(join(dir, "prebuilds", name));
    removed.push(`prebuilds/${name}`);
  }
  for (const name of ["deps", "src"]) {
    if (existsSync(join(dir, name))) {
      rmSync(join(dir, name), { recursive: true });
      removed.push(`${name}/`);
    }
  }
  return removed;
}

/** The full commit and whether the working tree differs from it. */
export function sourceRevision(repo = repoRoot) {
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  return { commit: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain", "--untracked-files=no").length > 0 };
}

/** The manifest version: the app version plus the source commit, so two builds of one version never share a runtime folder. */
export const runtimeVersion = fullVersion;

export async function assembleRealRuntime({ version, out, platform = process.platform, arch = process.arch, identity = process.env.KAIROS_MAC_IDENTITY ?? "-", host, source = sourceRevision(), repo = repoRoot, log = console.error }) {
  if (platform !== process.platform || !["darwin", "linux"].includes(platform)) throw new Error(`the real runtime payload is built on macOS or Linux, for the same system; not for ${platform} on ${process.platform}`);
  const scratch = `${out}.assemble-${process.pid}`;
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(scratch, { recursive: true });
  try {
    const node = await placeNode(join(scratch, "node-src"), platform, arch, log);
    const hostBinary = host ?? buildRustHost(platform, log);
    const rt = join(scratch, "rt");
    // `runtime` is unused with relocatable; entries are rewritten after hoisting.
    stageRuntime({ repo, out: rt, commit: source.commit, version, node, host: hostBinary, relocatable: true });
    copyFileSync(join(scratch, "node-src", "node", "LICENSE"), join(rt, "node", "LICENSE"));
    const moved = hoistRuntime(rt, ["apps/cli", "services/kairosd", "services/kairos-term"]);
    rewriteEntries(rt, moved);
    pruneForeignPrebuilds(rt, platform, arch);
    placeKairosServices(rt);
    placeReportFailure(rt, repo);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(dirname(out), { recursive: true });
    renameSync(rt, out);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  standardModes(out);
  let signed = [];
  if (platform === "darwin" && identity !== "none") signed = signMacPayload(out, identity, log);
  const manifest = {
    ...(await buildManifest(out, runtimeVersion(version, source.commit), "rust")),
    source_commit: source.commit,
    ...(source.dirty ? { source_dirty: true } : {}),
  };
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  log(`payload ${manifest.version} (real runtime, ${manifest.host_impl}${source.dirty ? ", dirty tree" : ""}): ${manifest.files.length} files, ${manifest.files.reduce((sum, f) => sum + f.bytes, 0)} bytes, ${signed.length} Mach-O signed with ${identity}`);
  return manifest;
}

function parseArgs(argv) {
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const payload = value("--payload") ?? "stub";
  if (!["stub", "real"].includes(payload)) throw new Error(`--payload must be stub or real, got ${payload}`);
  return { payload, version: value("--version") ?? repoVersion(repoRoot).version, out: value("--out") ?? join(desktopDir, "build", "daemon"), ptyHost: value("--pty-host") ?? process.env.KAIROS_PAYLOAD_PTY_HOST, host: value("--host") };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { payload, ...options } = parseArgs(process.argv.slice(2));
  await (payload === "real" ? assembleRealRuntime(options) : assemble(options));
}
