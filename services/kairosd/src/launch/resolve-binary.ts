// KAI-099 (the maintainer, 2026-11-30): the app never asks for a provider binary. When a launch names
// no `provider_options.binary` (Codex, Kimi) or starts a generic command with a bare program name
// (Claude through the generic adapter), kairosd finds the installed CLI itself, the way Focus
// Queue's SetupEnvironment.executable does: the user's usual install folders first, then the
// login shell's command table. The answer is always an absolute path to an executable file, never
// an alias or shell function (KAI-026 wrapper warning, M11). Supersedes KAI-075's "the app does
// not resolve PATH" for launches that omit the binary; an explicit absolute binary still wins.
import { LINUX_CLI_INSTALL } from "@kairos/domain/cli-install";
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { THIS_HOST } from "@kairos/domain/host";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** Homebrew and the usual system install folders. */
export const SYSTEM_DIRS: readonly string[] = process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"];

/** A variable by name. Windows spells PATH as `Path`, and a copied environment is case-sensitive. */
function variable(env: Record<string, string | undefined>, name: string, platform: NodeJS.Platform): string {
  const key = platform === "win32" ? Object.keys(env).find((k) => k.toUpperCase() === name) : name;
  return (key === undefined ? undefined : env[key]) ?? "";
}

/**
 * The file names a program may have. On Windows a native program, then npm's .cmd shim (the terminal
 * host runs the program behind it); the file without an extension is npm's shim for sh, so never that.
 */
function fileNames(name: string, platform: NodeJS.Platform): string[] {
  return platform !== "win32" || /\.(?:exe|cmd)$/i.test(name) ? [name] : [`${name}.exe`, `${name}.cmd`];
}

/** Folders searched before PATH, in order, for one program name. */
export function candidateDirs(name: string, env: Record<string, string | undefined>, systemDirs: readonly string[] = SYSTEM_DIRS, platform: NodeJS.Platform = process.platform): string[] {
  const home = variable(env, "HOME", platform) || (platform === "win32" ? variable(env, "USERPROFILE", platform) : "");
  const npm = platform === "win32" ? variable(env, "APPDATA", platform) : "";
  const dirs = [
    ...(home === "" ? [] : [join(home, ".local", "bin")]),
    ...(name === "kimi" && home !== "" ? [join(home, ".kimi-code", "bin")] : []),
    ...(name === "opencode" && home !== "" ? [join(home, ".opencode", "bin")] : []),
    ...systemDirs,
    ...(home === "" ? [] : [join(home, ".npm-global", "bin"), join(home, ".bun", "bin"), join(home, ".volta", "bin"), join(home, ".cargo", "bin")]),
    ...(npm === "" ? [] : [join(npm, "npm")]),
    ...variable(env, "PATH", platform).split(delimiter).filter((dir) => isAbsolute(dir)),
  ];
  return [...new Set(dirs)];
}

function executable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type ShellLookup = (name: string) => string | null;

/** Where a message says the program is missing. */
const THIS_COMPUTER = `this ${THIS_HOST}`;

/**
 * On macOS, zsh's `$commands` table holds only external programs on the login PATH, so an alias
 * such as `kimi='kimi --yolo'` or a shell function never answers. Elsewhere, see loginPathLookup.
 */
export function loginShellLookup(env: Record<string, string | undefined>): ShellLookup {
  return (name) => {
    if (!NAME.test(name)) return null;
    if (process.platform !== "darwin") return loginPathLookup(name, env);
    const run = spawnSync("/bin/zsh", ["-lc", `print -r -- "\${commands[${name}]}"`], {
      env: { HOME: env["HOME"] ?? "", PATH: env["PATH"] ?? "/usr/bin:/bin", USER: env["USER"] ?? "" },
      encoding: "utf8",
      timeout: 5_000,
    });
    const path = run.status === 0 ? run.stdout.trim().split("\n").pop() ?? "" : "";
    return isAbsolute(path) ? path : null;
  };
}

/** Shells whose `-lic` runs a POSIX command line; any other login shell is replaced by bash, then sh. */
const POSIX_SHELLS = new Set(["bash", "zsh", "sh", "dash", "ksh"]);
const PATH_MARK = "__KAIROS_PATH__";

/**
 * Linux (KAI-240): the user's own login shell prints its PATH, and the folders on it are searched
 * here, so an alias or function cannot answer. Ubuntu ships no zsh. The shell is interactive because
 * Ubuntu's ~/.bashrc, where version managers add themselves, returns early otherwise. Startup files
 * may print text, so the answer is marked.
 */
export function loginPathLookup(name: string, env: Record<string, string | undefined>): string | null {
  if (process.platform === "win32") return null;
  const own = env["SHELL"] ?? "";
  const shells = [...(isAbsolute(own) && POSIX_SHELLS.has(own.slice(own.lastIndexOf("/") + 1)) ? [own] : []), "/bin/bash", "/bin/sh"];
  const shell = shells.find(executable);
  if (shell === undefined) return null;
  const run = spawnSync(shell, [shell.endsWith("bash") || shell.endsWith("zsh") ? "-lic" : "-lc", `printf '\\n${PATH_MARK}%s\\n' "$PATH"`], {
    env: { HOME: env["HOME"] ?? "", PATH: env["PATH"] ?? "/usr/bin:/bin", USER: env["USER"] ?? "", TERM: "dumb" },
    encoding: "utf8",
    timeout: 5_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const line = (run.stdout ?? "").split("\n").findLast((text) => text.startsWith(PATH_MARK));
  for (const dir of line?.slice(PATH_MARK.length).split(delimiter) ?? []) {
    if (isAbsolute(dir) && executable(join(dir, name))) return join(dir, name);
  }
  return null;
}

/** The absolute executable for a program name, or null when it is not installed. */
export function resolveBinary(name: string, env: Record<string, string | undefined>, shell: ShellLookup = loginShellLookup(env), systemDirs: readonly string[] = SYSTEM_DIRS, platform: NodeJS.Platform = process.platform): string | null {
  if (!NAME.test(name)) return null;
  for (const dir of candidateDirs(name, env, systemDirs, platform)) {
    for (const file of fileNames(name, platform)) {
      const path = join(dir, file);
      if (executable(path)) return path;
    }
  }
  const found = shell(name);
  return found !== null && executable(found) ? found : null;
}

/** `how` is " (<command>)" on Linux, where each vendor has its own installer, and empty elsewhere. */
const INSTALL_HINT: Record<string, (how: string) => string> = {
  copilot: (how) => `Install GitHub Copilot CLI${how} and run copilot login once in a terminal, then launch again.`,
  codex: (how) => `Install the Codex CLI${how} and run codex login once in a terminal, then launch again.`,
  kimi: (how) => `Install Kimi Code${how} and run kimi login once in a terminal, then launch again.`,
  claude: (how) => `Install Claude Code${how} and run claude once in a terminal to sign in, then launch again.`,
  gemini: () => "Install Gemini CLI (npm install -g @google/gemini-cli) and run gemini once in a terminal to sign in, then launch again.",
  openrouter: () => "Install OpenRouter's Ori CLI and run ori login once in a terminal, then launch again.",
  grok: (how) => `Install Grok Build${how} and run grok login once in a terminal, then launch again.`,
  opencode: () => "Install OpenCode CLI, connect OpenRouter with opencode auth login or /connect, or select an available free model.",
  cursor: () => "Install Cursor Agent CLI (cursor-agent, not the Cursor IDE launcher or colliding agent alias) and run cursor-agent login once in a terminal.",
  antigravity: (how) => `Install Antigravity CLI${how || " (brew install --cask antigravity-cli)"}, sign in to Antigravity from Kairos's walkthrough, then launch again.`,
};

/** What to do about a missing provider CLI on this system, or undefined for a program Kairos does not know. */
export function installHint(name: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const command = platform === "linux" ? LINUX_CLI_INSTALL[name] : undefined;
  return INSTALL_HINT[name]?.(command === undefined ? "" : ` (${command})`);
}

/** A provider whose program has another name. */
const PROGRAM: Record<string, string> = { antigravity: "agy", openrouter: "ori", cursor: "cursor-agent" };

/** The CLI executable name for a provider id (e.g. `antigravity` -> `agy`). */
export const providerProgram = (provider: string): string => PROGRAM[provider] ?? provider;

/** The binary a launch uses: the explicit absolute one, else the installed CLI, else a clear refusal. */
export function providerBinary(provider: string, given: unknown, env: Record<string, string | undefined>, shell?: ShellLookup, systemDirs?: readonly string[]): string {
  if (given !== undefined && given !== null && given !== "") {
    if (typeof given !== "string" || !isAbsolute(given)) throw new Error(`provider_options.binary must be the resolved absolute ${provider} binary, never a shell function`);
    return given;
  }
  const found = resolveBinary(providerProgram(provider), env, shell, systemDirs);
  if (found === null) throw new Error(`${provider} is not installed on ${THIS_COMPUTER}. ${installHint(provider) ?? ""}`.trim());
  return found;
}

/** A generic argv whose first word is a bare program name gets that program's absolute path. */
export function resolveGenericArgv(argv: readonly string[], env: Record<string, string | undefined>, shell?: ShellLookup, systemDirs?: readonly string[]): string[] {
  const [program, ...rest] = argv;
  if (program === undefined || program.includes("/") || (process.platform === "win32" && program.includes("\\")) || !NAME.test(program)) return [...argv];
  const found = resolveBinary(program, env, shell, systemDirs);
  if (found === null) throw new Error(`${program} is not installed on ${THIS_COMPUTER}. ${installHint(program) ?? "Install it, then launch again."}`.trim());
  return [found, ...rest];
}
