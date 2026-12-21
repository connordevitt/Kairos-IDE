// Builds one macOS release for a given version into its own folder (M13
// sections 3 and 4, KAI-081): TypeScript and the renderer, then the real
// runtime payload, then `tauri build` for the .app and DMG. Run it through
// `pnpm run heavy`; it is a packaging build.
//
//   --drill         also builds the signed updater archive (.app.tar.gz and .sig)
//                   for the update drill: it adds the update-drill cargo feature,
//                   the drill public key, and the loopback-feed setting, all through
//                   `tauri build --config`. The private key comes from the login
//                   Keychain (conformance/packaging/drill-key.mjs) into the
//                   tauri child's environment only. Release builds never get any of it.
//   --features <a,b> extra cargo features (probe for the packaging probes)
//   --host <file>   a release kairos-pty built from these Rust sources, instead of
//                   building one (cargo build --release --locked -p kairos-pty)
//
// The payload goes in through `bundle.resources` here, not in tauri.conf.json:
// tauri-build copies resources at compile time, so a committed resources entry
// would fail every `cargo test` and `tauri dev` run that has not assembled
// build/daemon first.
//
// Output: <out>/Kairos.app, <out>/Kairos_<version>_aarch64.dmg, with --drill
// <out>/Kairos.app.tar.gz and .sig, and <out>/build-record.json.
// The version comes from the Git tags (scripts/version.mjs). Only a drill may type one: install scripts
// saved before KAI-290 still pass their own next 0.0.x, which sorts below what is installed.
// Usage: node apps/desktop/scripts/package-mac.mjs [--out <dir>] [--drill [--version <v>]] [--features <list>] [--host <file>]
// The signing identity comes from KAIROS_MAC_IDENTITY ("-", ad hoc, by default).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assembleRealRuntime } from "./assemble-daemon-payload.mjs";
import { repoVersion } from "../../../scripts/version.mjs";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
export const TARGET_DIR = process.env.CARGO_TARGET_DIR ?? join(homedir(), "Library", "Caches", "kairos", "cargo-target-tauri");

/** The `tauri build --config` overlay: payload resources, version, and the drill-only updater settings. */
export function buildConfig({ version, drill = false, pubkey = null }) {
  const config = {
    version,
    bundle: { targets: ["app", "dmg"], resources: { "../build/daemon/": "daemon/" }, createUpdaterArtifacts: drill },
  };
  if (drill) {
    if (!pubkey) throw new Error("a drill build needs the drill public key");
    // The feed URL comes from KAIROS_UPDATE_URL at run time (update_drill.rs).
    config.plugins = { updater: { pubkey, endpoints: [], dangerousInsecureTransportProtocol: true } };
  }
  return config;
}

/**
 * The `tauri build` environment. Tauri runs the renderer build (beforeBuildCommand) in it, and Vite
 * hands VITE_ variables to the renderer, so Settings › General › About shows this release's version
 * (KAI-127). CI=true makes the DMG script skip its Finder AppleScript (inventory risk 15).
 */
export function tauriBuildEnv({ version, targetDir, signingEnv = {}, base = process.env }) {
  return { ...base, CARGO_TARGET_DIR: targetDir, CI: "true", VITE_KAIROS_APP_VERSION: version, ...signingEnv };
}

/** Bundled payload files must equal manifest.json in bytes, hash, and mode (inventory risk 7). */
export const verifyBundledPayload = (app) => verifyPayload(join(app, "Contents", "Resources", "daemon"));

export function verifyPayload(daemon) {
  const manifest = JSON.parse(readFileSync(join(daemon, "manifest.json"), "utf8"));
  const problems = [];
  for (const file of manifest.files) {
    const path = join(daemon, file.path);
    if (!existsSync(path)) {
      problems.push(`${file.path}: missing`);
      continue;
    }
    const stat = statSync(path);
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (stat.size !== file.bytes) problems.push(`${file.path}: ${stat.size} bytes, manifest says ${file.bytes}`);
    if (stat.mode.toString(8) !== file.mode) problems.push(`${file.path}: mode ${stat.mode.toString(8)}, manifest says ${file.mode}`);
    if (sha256 !== file.sha256) problems.push(`${file.path}: sha256 differs`);
  }
  const listed = new Set([...manifest.files.map((f) => f.path), "manifest.json"]);
  const walk = (dir, base = "") => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name), `${base}${e.name}/`) : [`${base}${e.name}`]));
  for (const extra of walk(daemon).filter((path) => !listed.has(path))) problems.push(`${extra}: not in manifest.json`);
  return { files: manifest.files.length, version: manifest.version, sourceCommit: manifest.source_commit, problems };
}

export function parse(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const options = { version: (argv.includes("--drill") && value("--version")) || repoVersion(repoRoot).version, out: value("--out"), drill: argv.includes("--drill"), features: value("--features"), host: value("--host") };
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(options.version)) {
    throw new Error("usage: package-mac.mjs [--out <dir>] [--drill --version <semver>] [--features <list>] [--host <file>]");
  }
  if (value("--version") && value("--version") !== options.version) console.error(`package-mac: --version ${value("--version")} is ignored; the Git tags give ${options.version}`);
  options.out = resolve(options.out ?? join(desktopDir, "release", options.version));
  return options;
}

const run = (command, args, cwd, env = process.env) => execFileSync(command, args, { cwd, stdio: "inherit", env });

async function tauri({ version, out, drill, features, host }) {
  const started = Date.now();
  const featureList = [...new Set([...(features ? features.split(",") : []), ...(drill ? ["update-drill"] : [])])].filter(Boolean);
  const keys = drill ? await import(pathToFileURL(join(repoRoot, "conformance", "packaging", "drill-key.mjs")).href) : null;
  run("pnpm", ["run", "build"], repoRoot);
  const manifest = await assembleRealRuntime({ version, out: join(desktopDir, "build", "daemon"), host });
  const configDir = join(tmpdir(), `kairos-package-${process.pid}`);
  mkdirSync(configDir, { recursive: true });
  const configFile = join(configDir, "tauri.package.json");
  writeFileSync(configFile, JSON.stringify(buildConfig({ version, drill, pubkey: keys?.publicKey() })));
  const bundleDir = join(TARGET_DIR, "release", "bundle");
  rmSync(bundleDir, { recursive: true, force: true });
  const env = tauriBuildEnv({ version: manifest.version, targetDir: TARGET_DIR, signingEnv: keys ? keys.signingEnv() : {} });
  try {
    run("pnpm", ["exec", "tauri", "build", "--bundles", "app,dmg", "--config", configFile, ...(featureList.length ? ["--features", featureList.join(",")] : [])], desktopDir, env);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const macos = join(bundleDir, "macos");
  run("ditto", [join(macos, "Kairos.app"), join(out, "Kairos.app")], repoRoot);
  const dmg = readdirSync(join(bundleDir, "dmg")).find((name) => name.endsWith(".dmg"));
  run("cp", [join(bundleDir, "dmg", dmg), join(out, dmg)], repoRoot);
  for (const name of drill ? ["Kairos.app.tar.gz", "Kairos.app.tar.gz.sig"] : []) run("cp", [join(macos, name), join(out, name)], repoRoot);
  const payload = verifyBundledPayload(join(out, "Kairos.app"));
  const codesign = execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", join(out, "Kairos.app")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const sizes = Object.fromEntries(readdirSync(out).filter((name) => name !== "Kairos.app").map((name) => [name, statSync(join(out, name)).size]));
  const record = {
    version,
    runtimeVersion: manifest.version,
    sourceCommit: manifest.source_commit,
    sourceDirty: manifest.source_dirty ?? false,
    features: featureList,
    drill,
    identity: process.env.KAIROS_MAC_IDENTITY ?? "-",
    tauriCli: JSON.parse(readFileSync(join(desktopDir, "node_modules", "@tauri-apps", "cli", "package.json"), "utf8")).version,
    bundledPayload: payload,
    codesignVerify: codesign.trim() || "valid",
    sizes,
    builtAt: new Date().toISOString(),
    buildSeconds: Math.round((Date.now() - started) / 1000),
  };
  writeFileSync(join(out, "build-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  if (payload.problems.length) throw new Error(`bundled payload differs from manifest.json: ${payload.problems.slice(0, 10).join("; ")}`);
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parse(process.argv.slice(2));
  const record = await tauri(options);
  console.error(`package-mac: ${options.version} written to ${options.out}`);
  console.error(JSON.stringify({ sizes: record.sizes, payloadProblems: record.bundledPayload.problems.length }));
}
