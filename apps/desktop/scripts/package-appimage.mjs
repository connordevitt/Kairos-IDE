// The AppImage half of package-linux.mjs (KAI-290): the pinned build tools and the package check.
// The deb is the supported Linux package; the AppImage is best effort (master plan D5).
//
// Tauri builds an AppImage with tools it downloads from release pages whose files can be replaced, and
// those tools end up inside the package. So the exact files are put where Tauri looks first, each
// checked against its SHA-256. LDAI_RUNTIME_FILE hands over the one the last tool would download itself.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyPayload } from "./package-mac.mjs";

const GITHUB = "https://github.com";
/** By the file name Tauri's bundler (@tauri-apps/cli 2.12.6) looks for in <cache>/tauri. */
export const APPIMAGE_TOOLS = {
  "AppRun-x86_64": {
    url: `${GITHUB}/tauri-apps/binary-releases/releases/download/apprun-old/AppRun-x86_64`,
    sha256: "f30140a43a0a59e46db21bdefdf749b9e9f2c6946e92afabbacf98b8ae73fb4f",
  },
  "linuxdeploy-07333c6-x86_64.AppImage": {
    url: `${GITHUB}/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage`,
    sha256: "36a2d7e274d12e1050d0e9ecfe11d339ed54720b2bec464c286d53f8b07f5c62",
  },
  "linuxdeploy-plugin-appimage.AppImage": {
    url: `${GITHUB}/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/1-alpha-20250213-1/linuxdeploy-plugin-appimage-x86_64.AppImage`,
    sha256: "992d502a248e14ab185448ddf6f6e7d25558cb84d4623c354c3af350c25fccb3",
  },
  "runtime-x86_64": {
    url: `${GITHUB}/AppImage/type2-runtime/releases/download/20251108/runtime-x86_64`,
    sha256: "2fca8b443c92510f1483a883f60061ad09b46b978b2631c807cd873a47ec260d",
  },
};
/** The scripts Tauri writes there itself, from its own binary. */
const EMBEDDED = ["linuxdeploy-plugin-gstreamer.sh", "linuxdeploy-plugin-gtk.sh"];

/** Puts the pinned tools in a cache folder of this build's own, and returns the environment that uses it. */
export async function appImageToolsEnv(cache) {
  if (process.arch !== "x64") throw new Error(`the AppImage tools are pinned for x64 only, not ${process.arch}`);
  const folder = join(cache, "tauri");
  mkdirSync(folder, { recursive: true });
  for (const [name, { url, sha256 }] of Object.entries(APPIMAGE_TOOLS)) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`GET ${url} returned ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256) throw new Error(`${name} has sha256 ${actual}, expected ${sha256}`);
    writeFileSync(join(folder, name), bytes);
    chmodSync(join(folder, name), 0o755);
  }
  return { XDG_CACHE_HOME: cache, LDAI_RUNTIME_FILE: join(folder, "runtime-x86_64") };
}

/** Fails when Tauri fetched a tool that is not pinned above, as a newer Tauri CLI may. */
export function assertOnlyPinnedTools(cache) {
  const known = new Set([...Object.keys(APPIMAGE_TOOLS), ...EMBEDDED]);
  const extra = readdirSync(join(cache, "tauri")).filter((name) => !known.has(name));
  if (extra.length) throw new Error(`Tauri fetched AppImage tools that package-appimage.mjs does not pin: ${extra.join(", ")}`);
}

/**
 * Puts the payload's own files back and packs the AppImage again. linuxdeploy writes a library path into
 * every program it finds, so Node, kairos-pty and better-sqlite3 would no longer match manifest.json, and
 * the app would refuse to stage them. They run from the user's data folder, never from the AppImage.
 */
export function restorePayload({ image, appDir, payload, cache }) {
  const daemon = join(appDir, "usr", "lib", "Kairos", "daemon");
  rmSync(daemon, { recursive: true });
  cpSync(payload, daemon, { recursive: true });
  rmSync(image);
  const folder = join(cache, "tauri");
  const env = { ...process.env, ARCH: "x86_64", APPIMAGE_EXTRACT_AND_RUN: "1", LDAI_OUTPUT: image, LDAI_RUNTIME_FILE: join(folder, "runtime-x86_64") };
  execFileSync(join(folder, "linuxdeploy-plugin-appimage.AppImage"), ["--appdir", appDir], { stdio: "inherit", env });
}

/** Every switch that turns the web view's sandbox off. None may be in a package (D5, a hard rule). */
export const SANDBOX_OFF = /--no-sandbox|WEBKIT_DISABLE_SANDBOX|WEBKIT_FORCE_SANDBOX=0/;

/** Unpacks the AppImage and checks what a user would get. Throws on the first problem. */
export function verifyAppImage(file) {
  const scratch = mkdtempSync(join(tmpdir(), "kairos-appimage-"));
  try {
    execFileSync(file, ["--appimage-extract"], { cwd: scratch, stdio: "ignore" });
    const root = join(scratch, "squashfs-root"), daemon = join(root, "usr", "lib", "Kairos", "daemon");
    const payload = verifyPayload(daemon);
    if (payload.problems.length) throw new Error(`the AppImage's payload differs from manifest.json: ${payload.problems.slice(0, 10).join("; ")}`);
    execFileSync(join(daemon, "bin", "kairos"), ["--help"], { stdio: "ignore" });
    const hooks = join(root, "apprun-hooks");
    const scripts = [...(existsSync(hooks) ? readdirSync(hooks).map((name) => join(hooks, name)) : []), join(root, "Kairos.desktop")];
    for (const script of scripts) if (SANDBOX_OFF.test(readFileSync(script, "utf8"))) throw new Error(`${script.slice(root.length + 1)} turns the web view's sandbox off`);
    return { payloadFiles: payload.files, runtimeVersion: payload.version };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
