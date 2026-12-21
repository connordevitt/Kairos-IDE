// Windows test helpers. Self-contained on purpose: the shared kairosd helpers assume a Unix socket
// at run/ksp.sock and /bin/ps, while Windows kairosd listens on a named pipe. Everything here runs
// the built output (`tsc -b`), so these tests exercise what a Windows user actually runs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error(`windows/ tests run only on Windows, not ${process.platform}`);

const repo = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const load = (path) => import(new URL(`../../${path}`, import.meta.url).href);

export const KAIROSD = repo("services/kairosd/dist/main.js");
export const CLI = repo("apps/cli/dist/main.js");
export const host = await load("packages/domain/dist/host.js");
export const paths = await load("services/kairosd/dist/paths.js");
export const devices = await load("services/kairosd/dist/launch-devices.js");
export const ksp = await load("conformance/survival/client/ksp-client.mjs");

/**
 * Starts one real kairosd in a private support folder and waits until `hello` answers ready on its
 * named pipe. Call once per file (in `before`) and `stop()` it in `after`: a launch costs seconds.
 */
export async function launchKairosd() {
  const root = mkdtempSync(join(tmpdir(), "kairos-win-"));
  const support = join(root, "s");
  const env = { ...process.env, KAIROS_KSP_STRICT: "1", KAIROS_DEVELOPMENT_STEWARD: "0" };
  delete env.KAIROS_PTY_BIN;
  const child = spawn(process.execPath, [KAIROSD, "--support", support], { stdio: ["ignore", "ignore", "pipe"], env, windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.once("exit", resolve));

  const stop = async () => {
    if (child.exitCode === null) {
      child.kill();
      await Promise.race([exited, sleep(5_000)]);
    }
    // Windows keeps a file locked for a moment after its process exits.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        rmSync(root, { recursive: true, force: true });
        return;
      } catch {
        await sleep(100);
      }
    }
  };

  const layout = paths.layoutFor(support);
  const deadline = performance.now() + 30_000;
  try {
    for (;;) {
      if (child.exitCode !== null) throw new Error(`kairosd exited ${child.exitCode}:\n${stderr}`);
      if (existsSync(layout.installId) && existsSync(layout.kspToken)) {
        const pipe = paths.kspEndpoint(layout, readFileSync(layout.installId, "utf8").trim(), { supportOverridden: true }).path;
        try {
          const ready = await ksp.waitForReady(pipe, ksp.readToken(support), { deadlineMs: 2_000 });
          ready.client.close();
          return { support, layout, pipe, hello: ready.hello.body, stop };
        } catch (error) {
          if (performance.now() > deadline) throw error;
        }
      }
      if (performance.now() > deadline) throw new Error(`kairosd was not ready within 30 s:\n${stderr}`);
      await sleep(100);
    }
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Runs the real `kairos` CLI as its own process against `support`; fails the test on a non-zero exit. */
export function kairos(support, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args, "--support", support], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  assert.equal(r.status, 0, `kairos ${args.join(" ")} exited ${r.status}\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}
