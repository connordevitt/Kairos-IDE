// macOS: two LaunchAgents in ~/Library/LaunchAgents (M13 section 6.1).
// The interface is described in index.mjs.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { rtNamedByArguments, servicePlist } from "../service-units.mjs";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
}

/** ctx.system: { uid, launchctl(args) -> {code,out}, lint(file) -> {code,out} }; ctx.agentsDir replaces ~/Library/LaunchAgents. */
const systemOf = (ctx) => ({
  uid: ctx.system?.uid ?? process.getuid(),
  launchctl: ctx.system?.launchctl ?? ((args) => run("/bin/launchctl", args)),
  lint: ctx.system?.lint ?? ((file) => run("/usr/bin/plutil", ["-lint", file])),
});

/**
 * The launchd session a unit belongs to (KAI-191). "Aqua" is the desktop login, domain gui/<uid>. A Mac
 * reached only over SSH, such as a cluster node, has no such domain, so its units are "Background" ones in
 * user/<uid>, which outlive the SSH connection. An installed Background unit stays one after somebody logs
 * in at the screen: otherwise an upgrade would start a second copy in the other domain. A launchctl that
 * could not run (-1) decides nothing.
 */
export function session(unit, ctx) {
  const path = file(unit, ctx);
  if (existsSync(path) && BACKGROUND.test(readFileSync(path, "utf8"))) return "Background";
  const { uid, launchctl } = systemOf(ctx);
  const gui = launchctl(["print", `gui/${uid}`]).code;
  return gui !== 0 && gui !== -1 && launchctl(["print", `user/${uid}`]).code === 0 ? "Background" : "Aqua";
}
const BACKGROUND = /<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/;
const domain = (unit, ctx) => `${session(unit, ctx) === "Background" ? "user" : "gui"}/${systemOf(ctx).uid}`;
const target = (unit, ctx) => `${domain(unit, ctx)}/${ctx.labels[unit]}`;

export const available = () => ({ ok: true, reason: null });

export const file = (unit, ctx) => join(ctx.agentsDir ?? join(ctx.home ?? homedir(), "Library", "LaunchAgents"), `${ctx.labels[unit]}.plist`);

const PROXY = /^http:\/\/[A-Za-z0-9.-]+:\d{1,5}$/, PLAIN = /^[\x20-\x7e]+$/, ABSOLUTE = /^\/[\x20-\x7e]+$/;
const HEADLESS = {
  HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY, http_proxy: PROXY, https_proxy: PROXY,
  NO_PROXY: PLAIN, no_proxy: PLAIN, PATH: ABSOLUTE, KAIROS_MACOS_GIT: ABSOLUTE,
};
/**
 * <support>/headless.json, { "environment": { ... } }: what Background units need and no login gives them,
 * such as the web proxy and a Git where Apple's developer tools are missing. Only these names, and a proxy
 * never with a user name or password, because a plist is readable by others. A wrong file stops the install.
 */
export function headlessEnvironment(support) {
  const path = join(support, "headless.json");
  if (!existsSync(path)) return {};
  const environment = JSON.parse(readFileSync(path, "utf8"))?.environment ?? {};
  for (const [name, value] of Object.entries(environment)) {
    if (!Object.hasOwn(HEADLESS, name) || typeof value !== "string" || !HEADLESS[name].test(value)) throw new Error(`${path} has an unusable ${name}`);
  }
  return environment;
}

export function render(unit, ctx) {
  const kind = session(unit, ctx);
  return servicePlist(unit, ctx.runtime, ctx.support, ctx.labels, { stable: ctx.stable ?? false, session: kind, environment: kind === "Background" ? headlessEnvironment(ctx.support) : {} });
}

export function install(unit, ctx, text = render(unit, ctx)) {
  const path = file(unit, ctx);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o644 });
  const lint = systemOf(ctx).lint(temporary);
  if (lint.code !== 0) {
    rmSync(temporary, { force: true });
    throw new Error(`plutil rejected the ${unit} plist: ${lint.out}`);
  }
  renameSync(temporary, path);
  return path;
}

export function status(unit, ctx) {
  const printed = systemOf(ctx).launchctl(["print", target(unit, ctx)]);
  if (printed.code !== 0) return { loaded: false, pid: null, output: printed.out };
  const pid = /^\s*pid = (\d+)$/m.exec(printed.out);
  return { loaded: true, pid: pid ? Number(pid[1]) : null, output: printed.out };
}

export function start(unit, ctx) {
  const result = systemOf(ctx).launchctl(["bootstrap", domain(unit, ctx), file(unit, ctx)]);
  if (result.code !== 0) throw new Error(`launchctl bootstrap ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

export function kick(unit, ctx) {
  const result = systemOf(ctx).launchctl(["kickstart", target(unit, ctx)]);
  if (result.code !== 0) throw new Error(`launchctl kickstart ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

// A caller that bootstraps the same label next must waitUnloaded first.
export function stop(unit, ctx) {
  if (!status(unit, ctx).loaded) return;
  const result = systemOf(ctx).launchctl(["bootout", target(unit, ctx)]);
  if (result.code !== 0 && status(unit, ctx).loaded) throw new Error(`launchctl bootout ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

// `launchctl bootout` returns before launchd has removed the job; a bootstrap of the
// same label meanwhile fails with error 5 (KAI-104, KAI-113). Wait until it is gone.
export async function waitUnloaded(state, timeoutMs = 30_000, pause = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms))) {
  for (const until = Date.now() + timeoutMs; state().loaded;) {
    if (Date.now() >= until) throw new Error(`launchd still holds the job ${timeoutMs} ms after bootout`);
    await pause(100);
  }
}

export function remove(unit, ctx) {
  const path = file(unit, ctx);
  if (existsSync(path)) rmSync(path, { force: true });
}

export function runtimeOf(text) {
  const array = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(text)?.[1];
  if (!array) return null;
  return rtNamedByArguments([...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")));
}
