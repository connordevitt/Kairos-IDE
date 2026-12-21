// Where the Git program is, for every caller in kairosd and the packages. macOS
// always has /usr/bin/git (Apple's shim), so nothing is searched there. The shim needs
// Apple's developer tools; a Mac without them, such as a cluster node, names its own Git
// in KAIROS_MACOS_GIT, which only its service units set (KAI-191). Linux and Windows take
// KAIROS_GIT first, then the usual places.
import { statSync } from "node:fs";
import { posix, win32 } from "node:path";

export const MACOS_GIT = "/usr/bin/git";

export interface LocateGitOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** True for an existing regular file. */
  isFile?: (path: string) => boolean;
}

const regularFile = (path: string): boolean => {
  try { return statSync(path).isFile(); } catch { return false; }
};

/** A variable by name; Windows's names ignore case, but a copied environment object's do not. */
function variable(env: Record<string, string | undefined>, name: string): string | undefined {
  return env[name] ?? Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
}

/** The places to look on Windows, in order: PATH, then where Git for Windows installs itself. */
export function windowsGitCandidates(env: Record<string, string | undefined>): string[] {
  const onPath = (variable(env, "PATH") ?? "").split(";").map((dir) => dir.trim().replace(/^"|"$/g, ""))
    // A relative PATH entry would depend on the folder Git runs in, which a repository controls.
    .filter((dir) => /^([A-Za-z]:[\\/]|\\\\)/.test(dir))
    .map((dir) => win32.join(dir, "git.exe"));
  const installed = [variable(env, "ProgramFiles"), variable(env, "ProgramW6432"), variable(env, "ProgramFiles(x86)")]
    .filter((dir): dir is string => Boolean(dir)).map((dir) => win32.join(dir, "Git", "cmd", "git.exe"));
  const local = variable(env, "LOCALAPPDATA");
  return [...new Set([...onPath, ...installed, ...(local ? [win32.join(local, "Programs", "Git", "cmd", "git.exe")] : [])])];
}

/**
 * The absolute path of Git. When none is found it is still the usual path, so the
 * caller's own "Git is not installed at …" names a place to look.
 */
export function locateGit({ platform = process.platform, env = process.env, isFile = regularFile }: LocateGitOptions = {}): string {
  if (platform === "darwin") {
    const own = env["KAIROS_MACOS_GIT"];
    return own !== undefined && posix.isAbsolute(own) ? own : MACOS_GIT;
  }
  const named = variable(env, "KAIROS_GIT");
  if (named) return named;
  if (platform === "win32") return windowsGitCandidates(env).find(isFile) ?? "C:\\Program Files\\Git\\cmd\\git.exe";
  if (isFile("/usr/bin/git")) return "/usr/bin/git";
  return (env["PATH"] ?? "").split(":").filter((dir) => dir.startsWith("/")).map((dir) => posix.join(dir, "git")).find(isFile) ?? "/usr/bin/git";
}
