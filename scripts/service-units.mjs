// What the two services run, on every OS, and the two macOS LaunchAgents (M13
// section 6.1). Shared by the CLI installer (scripts/install-cli.mjs), the app
// payload's kairos-services (scripts/kairos-services.mjs) and the per-OS
// managers in scripts/service-manager/. It imports only node: modules, so the
// payload can ship it beside kairos-services as one file.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const LABELS = { coordinator: "io.github.haelyra.kairos.kairosd", host: "io.github.haelyra.kairos.kairos-pty" };

// KAI-113: macOS privacy (TCC) keys an unbundled program by its absolute path,
// and an ad-hoc signature pins it to its CDHash. A program inside
// runtime/cli-<commit>/ is therefore a new "Files & Folders" entry on every
// install. With `stable`, each unit's program is a copy at a fixed path instead:
// <support>/exec/kairosd (the pinned Node) and <support>/exec/kairos-pty. The
// file name is what System Settings shows. Children (Git, workers, the host's
// model) inherit their launchd program's TCC identity, so only these two count.
export const STABLE_EXEC = { coordinator: "kairosd", host: "kairos-pty" };
export const stableExecDir = (support) => join(support, "exec");
export const stableProgram = (unit, support) => join(stableExecDir(support), STABLE_EXEC[unit]);

const xml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Labels under another prefix. Drills use a throwaway prefix so they never touch the user's units. */
export function labelsFor(prefix) {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(prefix ?? "")) throw new Error(`Unsafe launchd label prefix: ${prefix}`);
  return { coordinator: `${prefix}.kairosd`, host: `${prefix}.kairos-pty` };
}

/** The per-user support folder, as services/kairosd/src/paths.ts defaultSupport picks it. */
export function defaultSupportFor(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === "darwin") return join(home, "Library", "Application Support", "Kairos");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "Kairos");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "kairos");
}
export const isDefaultSupport = (support, platform = process.platform, env = process.env, home = homedir()) => resolve(support) === resolve(defaultSupportFor(platform, env, home));

/**
 * The Linux user's runtime directory. A cron job, `su` shell or agent has no
 * XDG_RUNTIME_DIR, yet the services listen there, so fall back to logind's fixed path.
 */
export function runtimeDirectory(env = process.env, uid = process.getuid?.()) {
  if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR;
  const standard = `/run/user/${uid}`;
  return existsSync(standard) ? standard : null;
}

/** The folder of both sockets on Linux, as kairosd picks it (kspEndpoint in services/kairosd/src/paths.ts). */
export function socketDirectory(support, env = process.env, home = homedir()) {
  const runtime = runtimeDirectory(env);
  return runtime && isDefaultSupport(support, "linux", env, home) ? join(runtime, "kairos") : join(support, "run");
}

/** One service's program and arguments. */
export function serviceArguments(unit, runtime, support, { program, endpoint = join(support, "run/pty.sock") } = {}) {
  if (!Object.hasOwn(LABELS, unit)) throw new Error(`Unknown service ${unit}`);
  const node = join(runtime, "node/bin/node");
  if (unit === "coordinator") return [program ?? node, join(runtime, "kairosd/main.js"), "--support", support];
  return [program ?? join(runtime, "kairos-pty/kairos-pty"), "--endpoint", endpoint, "--token-file", join(support, "run/pty.token"), "--model", "process", "--model-entry", join(runtime, "kairos-term/main.js"), "--node-path", node, "--log-file", join(support, "logs/kairos-pty.log")];
}

/**
 * The runtime folder a service's arguments name. The program may be
 * <rt>/node/bin/node, <rt>/kairos-pty/kairos-pty, or a stable copy outside any
 * runtime (KAI-113), so the runtime's own entry decides first:
 * <rt>/kairosd/main.js for the coordinator, --model-entry
 * <rt>/kairos-term/main.js for the host.
 */
export function rtNamedByArguments(args) {
  if (!args.length) return null;
  const model = args[args.indexOf("--model-entry") + 1];
  const entry = args.find((arg) => arg.endsWith("/kairosd/main.js")) ?? (args.includes("--model-entry") && model?.endsWith("/kairos-term/main.js") ? model : null);
  if (entry) return dirname(dirname(entry));
  const path = args[0];
  return path.endsWith("/kairos-pty/kairos-pty") ? dirname(dirname(path)) : dirname(dirname(dirname(path)));
}

/**
 * `session`: "Aqua" for a desktop login, "Background" for a Mac without one (service-manager/launchd.mjs).
 * `environment` reaches both services of a Background unit only: no login shell or desktop sets it there.
 */
export function servicePlist(unit, runtime, support, labels = LABELS, { stable = false, session = "Aqua", environment = {} } = {}) {
  if (session !== "Aqua" && session !== "Background") throw new Error(`Unknown launchd session ${session}`);
  if (!Object.hasOwn(LABELS, unit)) throw new Error(`Unknown service ${unit}`);
  const coordinator = unit === "coordinator";
  const background = session === "Background";
  const variables = Object.entries({
    ...(coordinator ? { KAIROS_PTY_LAUNCHD_LABEL: labels.host } : {}),
    ...(coordinator && background ? { KAIROS_PTY_LAUNCHD_DOMAIN: "user" } : {}),
    ...(background ? environment : {}),
  });
  const args = serviceArguments(unit, runtime, support, stable ? { program: stableProgram(unit, support) } : {});
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${labels[unit]}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>RunAtLoad</key><${coordinator ? "true" : "false"}/>
<key>KeepAlive</key>${coordinator ? "<dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer>" : "<false/>"}
${variables.length > 0 ? `<key>EnvironmentVariables</key><dict>${variables.map(([name, value]) => `<key>${name}</key><string>${xml(value)}</string>`).join("")}</dict>` : ""}
<key>ProcessType</key><string>Interactive</string><key>LimitLoadToSessionType</key><string>${session}</string>
<key>StandardErrorPath</key><string>${xml(join(support, "logs", coordinator ? "kairosd.stderr.log" : "kairos-pty.stderr.log"))}</string>
</dict></plist>\n`;
}
