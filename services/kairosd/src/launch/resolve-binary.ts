// KAI-099 (the maintainer, 2026-11-30): the app never asks for a provider binary. When a launch names
// no `provider_options.binary` (Codex, Kimi) or starts a generic command with a bare program name
// (Claude through the generic adapter), kairosd finds the installed CLI itself, the way Focus
// Queue's SetupEnvironment.executable does: the user's usual install folders first, then the
// login shell's command table. The answer is always an absolute path to an executable file, never
// an alias or shell function (KAI-026 wrapper warning, M11). Supersedes KAI-075's "the app does
// not resolve PATH" for launches that omit the binary; an explicit absolute binary still wins.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const WINDOWS = process.platform === "win32";
const MACHINE = process.platform === "darwin" ? "Mac" : "computer";
/** Windows runs a program by its extension; npm's bare-named file beside foo.cmd is a shell script it cannot run. */
const WINDOWS_EXTENSIONS = [".exe", ".cmd", ".bat", ".com"];

/** An environment variable by name, case-insensitively on Windows, where a copied env may spell it Path. */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  if (!WINDOWS) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** The home folder: HOME, or USERPROFILE on Windows. */
const homeOf = (env: Record<string, string | undefined>): string => env["HOME"] ?? (WINDOWS ? envValue(env, "USERPROFILE") ?? "" : "");

/** Homebrew and the usual system install folders (none fixed on Windows; PATH and the home folders cover it). */
export const SYSTEM_DIRS: readonly string[] = WINDOWS ? [] : ["/opt/homebrew/bin", "/usr/local/bin"];

/** Folders searched before PATH, in order, for one program name. */
export function candidateDirs(name: string, env: Record<string, string | undefined>, systemDirs: readonly string[] = SYSTEM_DIRS): string[] {
  const home = homeOf(env);
  const appData = WINDOWS ? envValue(env, "APPDATA") : undefined;
  const dirs = [
    ...(home === "" ? [] : [join(home, ".local", "bin")]),
    ...(name === "kimi" && home !== "" ? [join(home, ".kimi-code", "bin")] : []),
    ...systemDirs,
    ...(home === "" ? [] : [join(home, ".npm-global", "bin"), join(home, ".bun", "bin"), join(home, ".volta", "bin"), join(home, ".cargo", "bin")]),
    ...(appData === undefined ? [] : [join(appData, "npm")]),
    ...(envValue(env, "PATH") ?? "").split(delimiter).filter((dir) => isAbsolute(dir)),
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

/**
 * zsh's `$commands` table holds only external programs on the login PATH, so an alias such as
 * `kimi='kimi --yolo'` or a shell function never answers.
 */
export function loginShellLookup(env: Record<string, string | undefined>): ShellLookup {
  return (name) => {
    if (!NAME.test(name)) return null;
    const run = spawnSync("/bin/zsh", ["-lc", `print -r -- "\${commands[${name}]}"`], {
      env: { HOME: env["HOME"] ?? "", PATH: env["PATH"] ?? "/usr/bin:/bin", USER: env["USER"] ?? "" },
      encoding: "utf8",
      timeout: 5_000,
    });
    const path = run.status === 0 ? run.stdout.trim().split("\n").pop() ?? "" : "";
    return isAbsolute(path) ? path : null;
  };
}

/** The absolute executable for a program name, or null when it is not installed. */
export function resolveBinary(name: string, env: Record<string, string | undefined>, shell: ShellLookup = loginShellLookup(env), systemDirs: readonly string[] = SYSTEM_DIRS): string | null {
  if (!NAME.test(name)) return null;
  for (const dir of candidateDirs(name, env, systemDirs)) {
    for (const file of WINDOWS ? WINDOWS_EXTENSIONS.map((ext) => name + ext) : [name]) {
      const path = join(dir, file);
      if (executable(path)) return path;
    }
  }
  const found = shell(name);
  return found !== null && executable(found) ? found : null;
}

const INSTALL_HINT: Record<string, string> = {
  copilot: "Install GitHub Copilot CLI and run copilot login once in a terminal, then launch again.",
  codex: "Install the Codex CLI and run codex login once in a terminal, then launch again.",
  kimi: "Install Kimi Code and run kimi login once in a terminal, then launch again.",
  claude: "Install Claude Code and run claude once in a terminal to sign in, then launch again.",
  gemini: "Install Gemini CLI (npm install -g @google/gemini-cli) and run gemini once in a terminal to sign in, then launch again.",
  antigravity: "Install Antigravity CLI (brew install --cask antigravity-cli), sign in to Antigravity from Kairos's walkthrough, then launch again.",
};

/** A provider whose program has another name. */
const PROGRAM: Record<string, string> = { antigravity: "agy" };

/** The binary a launch uses: the explicit absolute one, else the installed CLI, else a clear refusal. */
export function providerBinary(provider: string, given: unknown, env: Record<string, string | undefined>, shell?: ShellLookup, systemDirs?: readonly string[]): string {
  if (given !== undefined && given !== null && given !== "") {
    if (typeof given !== "string" || !isAbsolute(given)) throw new Error(`provider_options.binary must be the resolved absolute ${provider} binary, never a shell function`);
    return given;
  }
  const found = resolveBinary(PROGRAM[provider] ?? provider, env, shell, systemDirs);
  if (found === null) throw new Error(`${provider} is not installed on this ${MACHINE}. ${INSTALL_HINT[provider] ?? ""}`.trim());
  return found;
}

/** A generic argv whose first word is a bare program name gets that program's absolute path. */
export function resolveGenericArgv(argv: readonly string[], env: Record<string, string | undefined>, shell?: ShellLookup, systemDirs?: readonly string[]): string[] {
  const [program, ...rest] = argv;
  if (program === undefined || program.includes("/") || (WINDOWS && program.includes("\\")) || !NAME.test(program)) return [...argv];
  const found = resolveBinary(program, env, shell, systemDirs);
  if (found === null) throw new Error(`${program} is not installed on this ${MACHINE}. ${INSTALL_HINT[program] ?? "Install it, then launch again."}`.trim());
  return [found, ...rest];
}
