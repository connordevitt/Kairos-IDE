// Builds the Windows installer for the desktop app (KAI-240). Run it on Windows 11, after
// `pnpm install`. It is the Windows counterpart of package-mac.mjs and package-linux.mjs:
//
//   1. builds TypeScript and the renderer
//   2. runs `tauri build --bundles nsis`: a per-user installer that needs no administrator
//
// The installer carries no service payload: on Windows the app starts kairosd from the runtime
// the install's services step put in %LOCALAPPDATA%\Kairos\runtime (scripts/install-cli.mjs),
// as a dev run does (lifecycle/daemon.rs find_starter). scripts/install.ps1 then runs the
// installer silently, which adds Kairos to the Start menu.
//
// Output: <out>/Kairos_<version>_<arch>-setup.exe and <out>/build-record.json.
// Usage: node apps/desktop/scripts/package-windows.mjs --version <v> [--out <dir>]
import { execFileSync, execSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tauriBuildEnv } from "./package-mac.mjs";

const desktopDir = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(desktopDir, "..", "..");
// Beside install.ps1's own Rust build (target/cli-install), not in the support folder.
const targetDir = () => process.env.CARGO_TARGET_DIR ?? join(repoRoot, "target", "tauri");

/** The `tauri build --config` overlay. */
export function windowsBuildConfig({ version }) {
  return { version, bundle: { targets: ["nsis"], windows: { nsis: { installMode: "currentUser" } } } };
}

function parse(argv) {
  const value = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined);
  const options = { version: value("--version"), out: value("--out") };
  if (!options.version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(options.version)) throw new Error("usage: package-windows.mjs --version <semver> [--out <dir>]");
  options.out = resolve(options.out ?? join(desktopDir, "release", options.version));
  return options;
}

export async function packageWindows({ version, out }) {
  if (process.platform !== "win32") throw new Error("package-windows.mjs builds on Windows only");
  const started = Date.now();
  // pnpm is pnpm.cmd here, which Node starts only through a shell.
  execSync("pnpm run build", { cwd: repoRoot, stdio: "inherit" });
  const scratch = mkdtempSync(join(tmpdir(), "kairos-package-"));
  const target = targetDir();
  const bundle = join(target, "release", "bundle", "nsis");
  try {
    const config = join(scratch, "tauri.package.json");
    writeFileSync(config, JSON.stringify(windowsBuildConfig({ version })));
    rmSync(bundle, { recursive: true, force: true });
    // The CLI's own entry under this Node, so no shell has to quote the config path.
    const cli = join(desktopDir, "node_modules", "@tauri-apps", "cli", "tauri.js");
    execFileSync(process.execPath, [cli, "build", "--bundles", "nsis", "--config", config], { cwd: desktopDir, stdio: "inherit", env: tauriBuildEnv({ version, targetDir: target }) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const name = readdirSync(bundle).find((file) => file.endsWith("-setup.exe"));
  if (!name) throw new Error(`tauri build left no installer in ${bundle}`);
  mkdirSync(out, { recursive: true });
  const setup = join(out, name);
  copyFileSync(join(bundle, name), setup);
  const record = { version, setup, bytes: statSync(setup).size, builtAt: new Date().toISOString(), buildSeconds: Math.round((Date.now() - started) / 1000) };
  writeFileSync(join(out, "build-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(await packageWindows(parse(process.argv.slice(2))), null, 2)}\n`);
}
