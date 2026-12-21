// Builds a Linux .deb that carries the app and both background services (KAI-240).
// Run it on the Linux system it is for (Ubuntu 24.04 or later), after `pnpm install`.
// It is the Linux counterpart of package-mac.mjs:
//
//   1. builds TypeScript, the phone app and the service payload (the same real runtime as on macOS)
//   2. runs `tauri build --bundles deb` with that payload as a bundled resource
//   3. unpacks the .deb and checks every payload file against its manifest, the declared
//      dependencies, and that the packaged CLI runs
//
// The package installs /usr/bin/Kairos (the app), /usr/bin/kairos (the CLI) and
// /usr/lib/Kairos/daemon (the payload). On first launch the app copies the payload into
// ~/.local/share/kairos/runtime and sets up the systemd user units through kairos-services.
// A package runs as root and cannot stop a user's services, so before `apt remove kairos`
// the user runs ~/.local/share/kairos/runtime/<version>/bin/kairos-services remove.
//
// --appimage also builds an AppImage, best effort (package-appimage.mjs; x64 only).
// The version comes from the Git tags (scripts/version.mjs).
//
// Output: <out>/Kairos_<version>_<arch>.deb, with --appimage <out>/Kairos_<version>_amd64.AppImage, and
// <out>/build-record.json.
// Usage: node apps/desktop/scripts/package-linux.mjs [--out <dir>] [--host <file>] [--appimage] [--keep-target]
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { repoVersion } from "../../../scripts/version.mjs";
import { assembleRealRuntime } from "./assemble-daemon-payload.mjs";
import { appImageToolsEnv, assertOnlyPinnedTools, restorePayload, verifyAppImage } from "./package-appimage.mjs";
import { tauriBuildEnv, verifyPayload } from "./package-mac.mjs";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
const targetDir = () => process.env.CARGO_TARGET_DIR ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "kairos", "cargo-target-tauri");

/**
 * What the package needs at run time, by Debian name. Tauri adds the WebKitGTK and GTK libraries
 * itself; naming them here keeps the list complete if that changes (it drops duplicates). The rest
 * is for the payload: the C and C++ runtimes of Node, better-sqlite3 and kairos-pty, Git for
 * worktrees, and ps (procps) for the runtime cleanup.
 */
export const DEB_DEPENDS = ["libwebkit2gtk-4.1-0", "libgtk-3-0", "libc6 (>= 2.39)", "libstdc++6", "libgcc-s1", "git", "procps"];

/** The packaged `kairos` command: the CLI inside the installed payload. */
export const CLI_WRAPPER = '#!/bin/sh\n# The Kairos command line, from the installed package.\nexec /usr/lib/Kairos/daemon/bin/kairos "$@"\n';

/** The `tauri build --config` overlay. */
export function linuxBuildConfig({ version, cliWrapper }) {
  return {
    version,
    bundle: {
      targets: ["deb"],
      resources: { "../build/daemon/": "daemon/" },
      linux: { deb: { depends: DEB_DEPENDS, section: "devel", files: { "/usr/bin/kairos": cliWrapper } } },
    },
  };
}

/** dpkg reads 0.1.0-dev.5 as newer than 0.1.0, and would refuse the release as a downgrade; "~" sorts before the end. */
export const debianVersion = (version) => version.replace("-", "~");

/** Gives a pre-release .deb its Debian version. Tauri writes the SemVer one, and has no setting for this. */
function setDebianVersion(deb, version, scratch) {
  if (debianVersion(version) === version) return;
  const root = join(scratch, "deb"), control = join(root, "DEBIAN", "control");
  execFileSync("dpkg-deb", ["-R", deb, root]);
  writeFileSync(control, readFileSync(control, "utf8").replace(/^Version: .*$/m, `Version: ${debianVersion(version)}`));
  execFileSync("dpkg-deb", ["--root-owner-group", "-b", root, deb], { stdio: "ignore" });
}

/** Splits a control file's Depends value into package names. */
export const dependencyNames = (depends) => depends.split(",").map((part) => part.trim().split(/[\s(|]/)[0]).filter(Boolean);

/** Unpacks the .deb and checks what a user would get. Throws on the first problem. */
export function verifyDeb(deb) {
  const root = mkdtempSync(join(tmpdir(), "kairos-deb-"));
  try {
    execFileSync("dpkg-deb", ["-x", deb, root]);
    const depends = execFileSync("dpkg-deb", ["-f", deb, "Depends"], { encoding: "utf8" }).trim();
    const missing = DEB_DEPENDS.map((name) => dependencyNames(name)[0]).filter((name) => !dependencyNames(depends).includes(name));
    if (missing.length) throw new Error(`the package does not declare ${missing.join(", ")} (Depends: ${depends})`);
    const daemon = join(root, "usr", "lib", "Kairos", "daemon");
    const payload = verifyPayload(daemon);
    if (payload.problems.length) throw new Error(`packaged payload differs from manifest.json: ${payload.problems.slice(0, 10).join("; ")}`);
    for (const name of ["Kairos", "kairos"]) if (!(statSync(join(root, "usr", "bin", name)).mode & 0o111)) throw new Error(`/usr/bin/${name} is not executable`);
    execFileSync(join(daemon, "bin", "kairos"), ["--help"], { stdio: "ignore" });
    execFileSync(join(daemon, "node", "bin", "node"), [join(daemon, "kairosd", "main.js"), "--version"], { stdio: "ignore" });
    return { depends, payloadFiles: payload.files, runtimeVersion: payload.version };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function parse(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const options = { version: repoVersion(repoRoot).version, out: value("--out"), host: value("--host"), appimage: argv.includes("--appimage"), keepTarget: argv.includes("--keep-target") };
  options.out = resolve(options.out ?? join(desktopDir, "release", options.version));
  return options;
}

const run = (command, args, cwd, env = process.env) => execFileSync(command, args, { cwd, stdio: "inherit", env });

export async function packageLinux({ version, out, host, appimage = false, keepTarget = false }) {
  if (process.platform !== "linux") throw new Error("package-linux.mjs builds on Linux only; use package-mac.mjs on macOS");
  const started = Date.now();
  run("pnpm", ["run", "build"], repoRoot);
  const manifest = await assembleRealRuntime({ version, out: join(desktopDir, "build", "daemon"), host });
  const scratch = mkdtempSync(join(tmpdir(), "kairos-package-"));
  const target = targetDir();
  const bundle = join(target, "release", "bundle");
  try {
    const wrapper = join(scratch, "kairos");
    writeFileSync(wrapper, CLI_WRAPPER);
    chmodSync(wrapper, 0o755);
    const config = join(scratch, "tauri.package.json");
    writeFileSync(config, JSON.stringify(linuxBuildConfig({ version, cliWrapper: wrapper })));
    rmSync(bundle, { recursive: true, force: true });
    const cache = join(scratch, "cache");
    const env = { ...tauriBuildEnv({ version: manifest.version, targetDir: target }), ...(appimage ? await appImageToolsEnv(cache) : {}) };
    run("pnpm", ["exec", "tauri", "build", "--bundles", appimage ? "deb,appimage" : "deb", "--config", config], desktopDir, env);
    const name = readdirSync(join(bundle, "deb")).find((file) => file.endsWith(".deb"));
    if (!name) throw new Error(`tauri build left no .deb in ${join(bundle, "deb")}`);
    mkdirSync(out, { recursive: true });
    const deb = join(out, name);
    copyFileSync(join(bundle, "deb", name), deb);
    setDebianVersion(deb, version, scratch);
    const checked = verifyDeb(deb);
    if (appimage) {
      assertOnlyPinnedTools(cache);
      const image = readdirSync(join(bundle, "appimage")).find((file) => file.endsWith(".AppImage"));
      if (!image) throw new Error(`tauri build left no .AppImage in ${join(bundle, "appimage")}`);
      const file = join(out, image);
      restorePayload({ image: join(bundle, "appimage", image), appDir: join(bundle, "appimage", "Kairos.AppDir"), payload: join(desktopDir, "build", "daemon"), cache });
      copyFileSync(join(bundle, "appimage", image), file);
      checked.appimage = { file, bytes: statSync(file).size, ...verifyAppImage(file) };
    }
    const record = { version, deb, bytes: statSync(deb).size, sourceCommit: manifest.source_commit, sourceDirty: manifest.source_dirty ?? false, ...checked, builtAt: new Date().toISOString(), buildSeconds: Math.round((Date.now() - started) / 1000) };
    writeFileSync(join(out, "build-record.json"), `${JSON.stringify(record, null, 2)}\n`);
    return record;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (!keepTarget) rmSync(bundle, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(await packageLinux(parse(process.argv.slice(2))), null, 2)}\n`);
}
