// Starts a packaged Linux app and reports what runs (KAI-290): that a web page process is up, that the app
// copied its runtime and started kairosd with nobody clicking anything (rule U2), and whether WebKitGTK's sandbox is on, read from the running processes
// (M13 section 9.2), and that the app recorded the same state. Then it starts the app again with kairosd
// already running: that kairosd must be used, not started or copied again. WebKitGTK sandboxes a page by starting it through bwrap, and only when asked:
// --force-sandbox asks, through WebKitGTK's own variable, to measure whether it would work here.
//
// It needs a display (xvfb-run) and a machine whose Kairos data may be written, such as a hosted runner.
// The sandbox state is reported, not required. At the end it removes the services the app installed.
//
// Usage: node apps/desktop/scripts/linux-launch-check.mjs --app <program> --runtime <version> [--name <label>] [--force-sandbox]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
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

/** The JSON lines of a log, or none. */
export function lines(path) {
  return (read(() => readFileSync(path, "utf8")) ?? "").split("\n").flatMap((line) => read(() => [JSON.parse(line)]) ?? []);
}

/** What must hold when the app starts a second time and kairosd already runs: it is used, not started or copied again. */
export function secondStartProblems(before, after) {
  return [
    before.kairosd.length !== 1 ? `${before.kairosd.length} kairosd processes before the second start` : null,
    String(after.kairosd) !== String(before.kairosd) ? `kairosd was ${before.kairosd}, then ${after.kairosd}` : null,
    after.copied !== before.copied ? "the runtime was copied again" : null,
    after.connections <= before.connections ? "the app did not connect to kairosd" : null,
  ].filter((problem) => problem !== null);
}

const WAIT_STOP_MS = 15_000;

/** Starts the app, watches until `done` or it ends, reads its processes once more, and stops it. */
async function launch(app, force, watch, done) {
  const started = Date.now();
  const child = spawn(app, [], { stdio: ["ignore", 2, 2], detached: true, env: { ...process.env, ...(force ? { WEBKIT_FORCE_SANDBOX: "1" } : {}) } });
  let ended = null;
  child.on("error", (error) => { ended = error.message; });
  child.on("exit", (code, signal) => { ended = `exit ${code ?? signal}`; });
  const namespace = readlinkSync("/proc/self/ns/user");
  let result = null;
  for (const until = Date.now() + WAIT_MS; Date.now() < until && ended === null;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    result = report(family(processes(), child.pid), namespace);
    watch(result, Date.now() - started);
    if (done(result)) break;
  }
  // A page that crashes at start would be gone a moment later.
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  if (ended === null) result = report(family(processes(), child.pid), namespace);
  const crashed = ended;
  if (crashed === null) {
    process.kill(-child.pid, "SIGTERM");
    // The next start must not find this one: a second app hands over to the first and exits.
    const running = () => read(() => process.kill(-child.pid, 0)) === true;
    for (const until = Date.now() + WAIT_STOP_MS; Date.now() < until && running();) await new Promise((resolve) => setTimeout(resolve, 100));
    if (running()) process.kill(-child.pid, "SIGKILL");
  }
  return { ended: crashed, ...result };
}

async function check({ app, runtime, name, force }) {
  const support = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "kairos");
  const rt = join(support, "runtime", runtime);
  const kairosdAnswers = () => existsSync(join(rt, "manifest.json")) && spawnSync(join(rt, "bin", "kairos"), ["session", "list", "--json"], { stdio: "ignore", timeout: 10_000 }).status === 0;
  // The app's own answer on the sandbox, one line for each start (src-tauri/src/sandbox.rs).
  const recorded = () => lines(join(support, "logs", "desktop.log")).filter((line) => line.event === "web_sandbox").map((line) => line.state);
  const state = () => ({
    kairosd: processes().filter((p) => p.command.includes(join(rt, "kairosd", "main.js"))).map((p) => p.pid).sort(),
    copied: read(() => statSync(join(rt, "manifest.json")).mtimeMs),
    connections: (read(() => readFileSync(join(support, "logs", "kairosd.log"), "utf8")) ?? "").split("\n").filter((line) => line.includes("ksp.connection.opened") && line.includes("kairos-desktop")).length,
  });
  // When the page's process appeared, the copy began (it creates runtime/), the copy ended, kairosd answered.
  let pageMs = null, copyFromMs = null, stagedMs = null, readyMs = null;
  const first = await launch(app, force, (result, now) => {
    if (result.webProcesses > 0) pageMs ??= now;
    if (existsSync(dirname(rt))) copyFromMs ??= now;
    if (existsSync(join(rt, "manifest.json"))) stagedMs ??= now;
    if (readyMs === null && kairosdAnswers()) readyMs = now;
  }, (result) => result.webProcesses > 0 && readyMs !== null && recorded().length > 0);
  const firstOk = first.ended === null && first.webProcesses > 0 && readyMs !== null && first.disabledBy.length === 0 && String(recorded()) === first.sandbox;
  const result = { name, ok: firstOk, pageMs, copyFromMs, stagedMs, readyMs, ...first, appSays: recorded() };
  if (firstOk) {
    const before = state();
    const second = await launch(app, force, () => {}, () => state().connections > before.connections && recorded().length > 1);
    const after = state();
    const problems = secondStartProblems(before, after);
    if (second.ended !== null) problems.push(`the app ended: ${second.ended}`);
    if (String(recorded()) !== `${first.sandbox},${second.sandbox}`) problems.push(`the app recorded the sandbox as ${recorded()}`);
    result.second = { problems, before, after, ...second };
    result.ok = problems.length === 0;
  }
  if (stagedMs !== null) spawnSync(join(rt, "bin", "kairos-services"), ["remove"], { stdio: ["ignore", 2, 2], timeout: 60_000 });
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const value = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : undefined);
  const options = { app: value("--app"), runtime: value("--runtime"), name: value("--name") ?? value("--app"), force: process.argv.includes("--force-sandbox") };
  if (!options.app || !options.runtime) throw new Error("usage: linux-launch-check.mjs --app <program> --runtime <version> [--name <label>] [--force-sandbox]");
  const result = await check(options);
  console.log(JSON.stringify(result));
  process.exit(result.ok ? 0 : 1);
}
