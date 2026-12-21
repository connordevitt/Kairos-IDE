#!/usr/bin/env node
// Screenshots of the demo app at 1440x900 (KAI-091 lane 7): starts the demo
// Vite server, drives headless Google Chrome over its DevTools protocol, and
// writes one PNG per scenario plus manifest.json. Node and Chrome only.
//
//   node apps/desktop/test/live/demo/screenshot.mjs --out <dir>
//     [--only name,name]      run some scenarios
//     [--ref <git-ref>]       screenshot another commit (exported, installed offline, built)
//     [--scenarios <file>]    a .mjs module exporting SCENARIOS, instead of scenarios.mjs
//     [--no-build]            skip `tsc -b apps/desktop`
//
// Exit status 1 when a page never loads the demo bridge, a required step finds
// nothing, a PNG is not 1440x900 (or the scenario's `width` x 900), or the page throws.
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "../../..");
const repoRoot = resolve(appRoot, "../..");
const CHROME = process.env.KAIROS_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const WIDTH = 1440;
const HEIGHT = 900;
const STEP_WAIT_MS = 4_000;
const READY_WAIT_MS = 30_000;
const SETTLE_WAIT_MS = 8_000;

const { values: args } = parseArgs({ options: {
  out: { type: "string" }, only: { type: "string" }, ref: { type: "string" }, scenarios: { type: "string" },
  "no-build": { type: "boolean", default: false }, label: { type: "string" },
} });
if (!args.out) {
  console.error("usage: screenshot.mjs --out <dir> [--only a,b] [--ref <git-ref>] [--scenarios <file>] [--no-build]");
  process.exit(2);
}
const out = resolve(args.out);
const git = (...argv) => execFileSync("git", argv, { cwd: repoRoot, encoding: "utf8" }).trim();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------------------------------------------------------------- another commit

/** Exports `ref` beside this demo folder, installs and builds it, and screenshots it there. */
function runAtRef(ref) {
  const sha = git("rev-parse", "--verify", `${ref}^{commit}`);
  const work = mkdtempSync(join(tmpdir(), "kai091-demo-ref-"));
  try {
    const tar = join(work, "source.tar");
    const tree = join(work, "tree");
    mkdirSync(tree);
    git("archive", "--format=tar", "-o", tar, sha);
    execFileSync("tar", ["-xf", tar, "-C", tree]);
    // This checkout's harness drives the other commit's app.
    cpSync(here, join(tree, "apps/desktop/test/live/demo"), { recursive: true });
    console.log(`screenshot: ${ref} is ${sha}; installing offline in ${tree}`);
    execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile"], { cwd: tree, stdio: ["ignore", "ignore", "inherit"] });
    const forwarded = ["--out", out, "--label", `${ref} ${sha}`];
    if (args.only) forwarded.push("--only", args.only);
    if (args.scenarios) forwarded.push("--scenarios", resolve(args.scenarios));
    execFileSync(process.execPath, [join(tree, "apps/desktop/test/live/demo/screenshot.mjs"), ...forwarded], { stdio: "inherit" });
    return 0;
  } catch (error) {
    if (error.status === undefined) console.error(error.message);
    return error.status ?? 1;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- Chrome DevTools protocol

async function startChrome() {
  if (!existsSync(CHROME)) throw new Error(`Google Chrome is not at ${CHROME}; set KAIROS_CHROME`);
  const profile = mkdtempSync(join(tmpdir(), "kai091-demo-chrome-"));
  const child = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--hide-scrollbars",
    `--window-size=${WIDTH},${HEIGHT}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
  const stop = async () => {
    if (child.exitCode === null) {
      const gone = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await Promise.race([gone, sleep(3_000).then(() => child.kill("SIGKILL"))]);
    }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    const url = await new Promise((done, fail) => {
      let log = "";
      const timer = setTimeout(() => fail(new Error(`Chrome gave no DevTools address in 20 s:\n${log}`)), 20_000);
      child.stderr.on("data", (chunk) => {
        log += chunk;
        const found = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (found) { clearTimeout(timer); done(found[1]); }
      });
      child.once("exit", (code) => { clearTimeout(timer); fail(new Error(`Chrome exited ${code}:\n${log}`)); });
    });
    const socket = new WebSocket(url);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = () => fail(new Error("cannot reach Chrome DevTools")); });
    let id = 0;
    const waiting = new Map();
    const listeners = new Map();
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id !== undefined) {
        const call = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) call?.fail(new Error(`${call.method}: ${message.error.message}`));
        else call?.done(message.result);
      } else listeners.get(message.sessionId)?.(message);
    };
    const send = (method, params = {}, sessionId) => new Promise((done, fail) => {
      const request = ++id;
      const timer = setTimeout(() => { waiting.delete(request); fail(new Error(`${method}: no reply in 30 s`)); }, 30_000);
      waiting.set(request, { method, done: (value) => { clearTimeout(timer); done(value); }, fail: (error) => { clearTimeout(timer); fail(error); } });
      socket.send(JSON.stringify({ id: request, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    return { send, listeners, close: async () => { socket.close(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

// ---------------------------------------------------------------- one scenario

/** Records the last DOM change, so the harness knows when the page has stopped moving. */
const WATCH = `window.__lastChange = performance.now();
new MutationObserver(() => { window.__lastChange = performance.now(); })
  .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });`;

async function runScenario(chrome, base, scenario) {
  const { send } = chrome;
  const { browserContextId } = await send("Target.createBrowserContext");
  const { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const errors = [];
  const warnings = [];
  const exceptions = [];
  const text = (arg) => arg.value ?? arg.description ?? arg.type;
  chrome.listeners.set(sessionId, ({ method, params }) => {
    if (method === "Runtime.exceptionThrown") exceptions.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    else if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "warning")) {
      (params.type === "error" ? errors : warnings).push(params.args.map(text).join(" ").slice(0, 600));
    } else if (method === "Log.entryAdded" && params.entry.level === "error") errors.push(`${params.entry.text} ${params.entry.url ?? ""}`.trim());
  });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const until = async (check, ms) => {
    const end = Date.now() + ms;
    for (;;) {
      if (await check()) return true;
      if (Date.now() > end) return false;
      await sleep(100);
    }
  };
  const settle = () => until(() => evaluate(`(() => { const a = window.__kairosDemo?.daemon.activity();
    return !!a && a.pending === 0 && a.idleMs > 350 && performance.now() - window.__lastChange > 350 && document.fonts.status === "loaded"; })()`), SETTLE_WAIT_MS);

  const steps = [];
  let skipped = false;
  try {
    await page("Page.enable");
    await page("Runtime.enable");
    await page("Log.enable");
    await page("Emulation.setDeviceMetricsOverride", { width: scenario.width ?? WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scenario.colorScheme ?? "dark" }] });
    await page("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page("Page.addScriptToEvaluateOnNewDocument", { source: WATCH });
    const url = `${base}test/live/demo/index.html?${new URLSearchParams({ fresh: "1", live: "0", ...scenario.query })}`;
    await page("Page.navigate", { url });
    // The first load of a new server pre-bundles dependencies, so it gets longer.
    const ready = await until(() => evaluate(`!!window.__kairosDemo && !!document.getElementById("root")?.childElementCount`).catch(() => false), READY_WAIT_MS);
    if (!ready) return { name: scenario.name, url, ok: false, reason: "the demo bridge never installed or nothing rendered", errors, exceptions, warnings, steps };
    const settledBefore = await settle();

    for (const [index, step] of (scenario.steps ?? []).entries()) {
      const run = async () => {
        if (step.type !== undefined) { await page("Input.insertText", { text: step.type }); return true; }
        if (step.press !== undefined) {
          const code = { Enter: 13, Escape: 27, Tab: 9 }[step.press];
          const key = { key: step.press, code: step.press, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
          await page("Input.dispatchKeyEvent", { type: "keyDown", ...key, ...(step.press === "Enter" ? { text: "\r" } : {}) });
          await page("Input.dispatchKeyEvent", { type: "keyUp", ...key });
          return true;
        }
        // KAI-295: a real mouse drag, `by` px down from the element's middle; `hold` leaves the button down.
        if (step.drag !== undefined) {
          const at = await evaluate(`(() => { const box = document.querySelector(${JSON.stringify(step.drag)})?.getBoundingClientRect(); return box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : null; })()`);
          if (at === null) return false;
          const mouse = (type, y, buttons) => page("Input.dispatchMouseEvent", { type, x: at.x, y, button: "left", buttons, clickCount: 1 });
          await mouse("mousePressed", at.y, 1);
          for (let i = 1; i <= 6; i++) await mouse("mouseMoved", at.y + (step.by * i) / 6, 1);
          if (step.hold !== true) await mouse("mouseReleased", at.y + step.by, 0);
          return true;
        }
        if (step.eval !== undefined) { await evaluate(step.eval); return true; }
        if (step.clickAll !== undefined) { await evaluate(`document.querySelectorAll(${JSON.stringify(step.clickAll)}).forEach((el) => el.click())`); return true; }
        const selector = step.agent !== undefined ? null : step.click ?? step.waitFor;
        const find = step.clickText !== undefined
          ? `[...document.querySelectorAll("button, [role=tab], [role=menuitem], [role=treeitem], a, summary, .dv-tab")].find((el) => { const t = el.textContent.trim(); return t === ${JSON.stringify(step.clickText)} || t.startsWith(${JSON.stringify(`${step.clickText} `)}); })`
          : step.agent !== undefined
            ? `document.querySelector('[data-agent-id="' + window.__kairosDemo.ids.agents[${JSON.stringify(step.agent)}] + '"]')`
            : step.waitFor !== undefined
              // Visible matches only: libraries keep 1 px live regions with the same roles.
              ? `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => { const box = el.getBoundingClientRect(); return box.width > 1 && box.height > 1; })`
              : `document.querySelector(${JSON.stringify(selector)})`;
        const action = step.waitFor !== undefined ? "true" : "(el.click(), true)";
        return until(() => evaluate(`(() => { const el = ${find}; return el ? ${action} : false; })()`), STEP_WAIT_MS);
      };
      const ok = await run();
      steps.push({ ...step, ok });
      if (!ok) {
        if (index === 0 && scenario.needs === "step") skipped = true;
        break;
      }
      await settle();
    }
    if (skipped) return { name: scenario.name, url, ok: true, skipped: "this branch has no such view yet", steps };
    const settled = await settle() && settledBefore;
    const { data } = await page("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    const png = Buffer.from(data, "base64");
    const size = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    const file = `${scenario.name}.png`;
    writeFileSync(join(out, file), png);
    const failed = steps.find((step) => !step.ok);
    const demoWarnings = await evaluate("window.__kairosDemo.warnings");
    const reason = size.width !== (scenario.width ?? WIDTH) || size.height !== HEIGHT ? `the PNG is ${size.width}x${size.height}`
      : exceptions.length ? "the page threw" : failed ? `step found nothing: ${JSON.stringify(failed)}` : null;
    return { name: scenario.name, url, file, ...size, settled, ok: reason === null, ...(reason ? { reason } : {}), steps, errors, exceptions, warnings, demoWarnings };
  } finally {
    chrome.listeners.delete(sessionId);
    await send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

// ---------------------------------------------------------------- main

async function main() {
  const module = args.scenarios ? await import(pathToFileURL(resolve(args.scenarios)).href) : await import("./scenarios.mjs");
  const only = args.only?.split(",").map((name) => name.trim()).filter(Boolean);
  const scenarios = module.SCENARIOS.filter((scenario) => only === undefined || only.includes(scenario.name));
  const unknown = only?.filter((name) => !scenarios.some((scenario) => scenario.name === name)) ?? [];
  if (unknown.length || scenarios.length === 0) throw new Error(`no such scenario: ${unknown.join(", ") || "(none selected)"}`);
  mkdirSync(out, { recursive: true });
  if (!args["no-build"]) {
    // The renderer imports the workspace packages' built output.
    console.log("screenshot: tsc -b apps/desktop");
    execFileSync(join(repoRoot, "node_modules/.bin/tsc"), ["-b", appRoot], { cwd: repoRoot, stdio: "inherit" });
  }
  let commit = args.label;
  if (commit === undefined) {
    try { commit = `${git("rev-parse", "--abbrev-ref", "HEAD")} ${git("rev-parse", "HEAD")}${git("status", "--porcelain") ? " (uncommitted changes)" : ""}`; }
    catch { commit = "unknown"; }
  }
  const { createServer } = await import("vite");
  const server = await createServer({ configFile: join(here, "vite.demo.config.mjs"), logLevel: "warn" });
  let chrome;
  const results = [];
  try {
    await server.listen();
    const base = server.resolvedUrls.local[0];
    chrome = await startChrome();
    for (const scenario of scenarios) {
      let result;
      try { result = await runScenario(chrome, base, scenario); }
      catch (error) { result = { name: scenario.name, ok: false, reason: error.message }; }
      results.push(result);
      console.log(`screenshot: ${result.skipped ? "skip" : result.ok ? "ok  " : "FAIL"} ${result.name}${result.reason ? `: ${result.reason}` : result.skipped ? `: ${result.skipped}` : ""}`);
      for (const line of [...(result.exceptions ?? []), ...(result.errors ?? [])].slice(0, 5)) console.log(`screenshot:        ${line.split("\n")[0]}`);
    }
  } finally {
    await chrome?.close();
    await server.close();
  }
  writeFileSync(join(out, "manifest.json"), `${JSON.stringify({ commit, taken_at: new Date().toISOString(), viewport: { width: WIDTH, height: HEIGHT }, scenarios: results }, null, 2)}\n`);
  const written = results.filter((result) => result.file).length;
  const failed = results.filter((result) => !result.ok);
  console.log(`screenshot: ${written} PNGs, ${results.filter((result) => result.skipped).length} skipped, ${failed.length} failed, in ${out}`);
  return failed.length === 0 ? 0 : 1;
}

process.exitCode = args.ref ? runAtRef(args.ref) : await main().catch((error) => { console.error(`screenshot: ${error.message}`); return 1; });
