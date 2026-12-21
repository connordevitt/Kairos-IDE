// Starts a packaged Linux app and reports what runs (KAI-290): that a web page process is up, that the app
// copied its runtime and started kairosd with nobody clicking anything (rule U2), and whether WebKitGTK's sandbox is on, read from the running processes
// (M13 section 9.2). WebKitGTK sandboxes a page by starting it through bwrap, and only when asked:
// --force-sandbox asks, through WebKitGTK's own variable, to measure whether it would work here.
//
// It needs a display (xvfb-run) and a machine whose Kairos data may be written, such as a hosted runner.
// The sandbox state is reported, not required. At the end it removes the services the app installed.
//
// Usage: node apps/desktop/scripts/linux-launch-check.mjs --app <program> --runtime <version> [--name <label>] [--force-sandbox]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { SANDBOX_OFF } from "./package-appimage.mjs";

const WAIT_MS = 60_000;
const read = (use) => { try { return use(); } catch { return null; } };

/** Every process: its parent, command line, and user namespace. */
export function processes(proc = "/proc") {
  return readdirSync(proc).filter((name) => /^\d+$/.test(name)).flatMap((name) => {
    const at = join(proc, name), stat = read(() => readFileSync(join(at, "stat"), "utf8"));
    if (stat === null) return [];
    return [{
      pid: Number(name),
      parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]),
      command: (read(() => readFileSync(join(at, "cmdline"), "utf8")) ?? "").split("\0").filter(Boolean),
      environment: read(() => readFileSync(join(at, "environ"), "utf8")) ?? "",
      namespace: read(() => readlinkSync(join(at, "ns", "user"))),
    }];
  });
}

/** `root` and everything started from it. */
export function family(all, root) {
  const found = new Set([root]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const p of all) if (found.has(p.parent)) found.add(p.pid);
  }
  return all.filter((p) => found.has(p.pid));
}

/** What the app's processes say about its web pages and their sandbox. */
export function report(ours, namespace) {
  const pages = ours.filter((p) => /(^|\/)WebKitWebProcess$/.test(p.command[0] ?? ""));
  const sandboxed = pages.filter((p) => p.namespace !== null && p.namespace !== namespace);
  return {
    webProcesses: pages.length,
    sandbox: pages.length > 0 && sandboxed.length === pages.length ? "on" : "off",
    bwrap: ours.some((p) => /(^|\/)bwrap$/.test(p.command[0] ?? "")),
    disabledBy: ours.filter((p) => SANDBOX_OFF.test(`${p.command.join(" ")}\n${p.environment}`)).map((p) => p.command[0]),
  };
}

async function check({ app, runtime, name, force }) {
  const rt = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "kairos", "runtime", runtime);
  const kairosdAnswers = () => existsSync(join(rt, "manifest.json")) && spawnSync(join(rt, "bin", "kairos"), ["session", "list", "--json"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  const started = Date.now();
  // When the page's process appeared, the copy began (it creates runtime/), the copy ended, kairosd answered.
  let pageMs = null, copyFromMs = null, stagedMs = null, readyMs = null;
  const mark = (now, seen) => now ?? (seen() ? Date.now() - started : null);
  const child = spawn(app, [], { stdio: ["ignore", 2, 2], detached: true, env: { ...process.env, ...(force ? { WEBKIT_FORCE_SANDBOX: "1" } : {}) } });
  let ended = null;
  child.on("error", (error) => { ended = error.message; });
  child.on("exit", (code, signal) => { ended = `exit ${code ?? signal}`; });
  const namespace = readlinkSync("/proc/self/ns/user");
  let result = null;
  for (const until = Date.now() + WAIT_MS; Date.now() < until && ended === null;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = report(family(processes(), child.pid), namespace);
    pageMs = mark(pageMs, () => result.webProcesses > 0);
    copyFromMs = mark(copyFromMs, () => existsSync(dirname(rt)));
    stagedMs = mark(stagedMs, () => existsSync(join(rt, "manifest.json")));
    readyMs = mark(readyMs, kairosdAnswers);
    if (result.webProcesses > 0 && readyMs !== null) break;
  }
  // A page that crashes at start would be gone a moment later.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  if (ended === null) result = report(family(processes(), child.pid), namespace);
  if (ended === null) process.kill(-child.pid, "SIGTERM");
  const ok = ended === null && result !== null && result.webProcesses > 0 && readyMs !== null && result.disabledBy.length === 0;
  if (stagedMs !== null) spawnSync(join(rt, "bin", "kairos-services"), ["remove"], { stdio: ["ignore", 2, 2], timeout: 60_000 });
  return { name, ok, ended, pageMs, copyFromMs, stagedMs, readyMs, ...result };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  const options = { app: value("--app"), runtime: value("--runtime"), name: value("--name") ?? value("--app"), force: process.argv.includes("--force-sandbox") };
  if (!options.app || !options.runtime) throw new Error("usage: linux-launch-check.mjs --app <program> --runtime <version> [--name <label>] [--force-sandbox]");
  const result = await check(options);
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
