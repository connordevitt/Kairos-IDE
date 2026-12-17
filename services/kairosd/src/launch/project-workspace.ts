// KAI-099 (the maintainer, 2026-11-30): a project's repository is optional. Focus Queue starts an agent
// in the project's folder, or the home directory, when a project has no repository. Kairos keeps
// every agent in its own worktree instead (M9), so a project with no usable checkout gets a
// private scratch repository under the support folder, registered to it once through the same
// `project.add_repository` path the app and CLI use. A launch then provisions a worktree of it.
//
// "Usable" means the registered primary checkout still exists on disk. One usable checkout is
// chosen even when dead registrations sit beside it; several usable ones still need the user's
// choice (M16 section 5's repository-choice row). KAI-182: the scratch repository only stands in
// for a missing one, so once a real checkout is registered beside it the scratch one is not a
// choice; it stays registered for the worktrees already made from it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { uuidv7 } from "@kairos/storage";

export const SCRATCH_DIR = "scratch-workspaces";

/** True for a checkout Kairos made under its support folder's scratch-workspaces (KAI-099). */
export const isScratchPath = (path: string): boolean => new RegExp(`[\\\\/]${SCRATCH_DIR}[\\\\/]`).test(path);

/** KAI-182: the checkouts a launch may choose, with a scratch stand-in dropped once a real one exists. */
export function choosableRepositories<T extends { primary_path: string }>(repositories: readonly T[]): T[] {
  const real = repositories.filter((r) => !isScratchPath(r.primary_path));
  return real.length > 0 ? real : [...repositories];
}

export interface ProjectRepositories {
  project_id: string;
  project_name: string;
  repositories: { repository_id: string; primary_path: string }[];
}

export interface ProjectWorkspaceDeps {
  query(name: "project.repositories", params: { project_id?: string; task_id?: string }): Promise<ProjectRepositories | null>;
  /** setup's `project.add_repository` (KSP body), answered with `{ repository_id }`. */
  addRepository(body: { command_id: string; project_id: string; path: string; integration_ref: string }): Promise<{ repository_id: string }>;
  support: string;
  gitPath: string;
  /** HOME and CLAUDE_CONFIG_DIR for Claude's folder trust. */
  env?: Record<string, string | undefined>;
}

export type UsableRepository =
  | { kind: "one"; repository_id: string; primary_path: string; scratch: boolean; project_id: string }
  | { kind: "several" }
  | { kind: "no-project" };

/** The minimum environment for git: /usr/bin:/bin on Unix; on Windows the real PATH and SystemRoot, which git.exe needs. */
const gitBaseEnv = (): Record<string, string> =>
  process.platform === "win32" ? { PATH: process.env["PATH"] ?? "", SystemRoot: process.env["SystemRoot"] ?? "C:\\Windows" } : { PATH: "/usr/bin:/bin" };

const isDir = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

function git(gitPath: string, cwd: string, args: string[]): void {
  const run = spawnSync(gitPath, args, {
    cwd, encoding: "utf8", timeout: 30_000,
    env: { ...gitBaseEnv(), HOME: cwd, GIT_AUTHOR_NAME: "Kairos", GIT_AUTHOR_EMAIL: "kairos@localhost", GIT_COMMITTER_NAME: "Kairos", GIT_COMMITTER_EMAIL: "kairos@localhost", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new Error(`git ${args[0]} failed in the scratch workspace: ${(run.stderr || run.stdout || "").trim().slice(0, 300)}`);
}

/** Creates the scratch repository (main branch, one commit) unless it already has a commit. */
export function ensureScratchRepository(path: string, projectName: string, gitPath: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (existsSync(join(path, ".git"))) {
    const head = spawnSync(gitPath, ["rev-parse", "--verify", "HEAD"], { cwd: path, encoding: "utf8", env: gitBaseEnv() });
    if (head.status === 0) return;
  } else {
    git(gitPath, path, ["init", "-q", "-b", "main"]);
  }
  writeFileSync(join(path, "README.md"), `# ${projectName} scratch workspace\n\nKairos made this repository because the project has no repository of its own. Each agent works in its own worktree of it. Add a repository to the project to work in your code instead.\n`);
  git(gitPath, path, ["add", "README.md"]);
  git(gitPath, path, ["commit", "-q", "-m", "Kairos scratch workspace"]);
}

/**
 * The repository a launch in this project (named by project_id or task_id) uses: its one usable
 * checkout, else a scratch repository made and registered now. Idempotent: a retry finds the
 * scratch checkout already registered.
 */
export async function usableRepository(deps: ProjectWorkspaceDeps, target: { project_id?: string; task_id?: string }): Promise<UsableRepository> {
  const project = await deps.query("project.repositories", target);
  if (project === null) return { kind: "no-project" };
  const usable = choosableRepositories(project.repositories.filter((r) => isDir(r.primary_path)));
  if (usable.length > 1) return { kind: "several" };
  if (usable.length === 1) {
    const scratch = isScratchPath(usable[0]!.primary_path);
    if (scratch && deps.env !== undefined) ensureClaudeTrusted(usable[0]!.primary_path, deps.env);
    return { kind: "one", ...usable[0]!, scratch, project_id: project.project_id };
  }
  const path = join(deps.support, SCRATCH_DIR, project.project_id);
  ensureScratchRepository(path, project.project_name, deps.gitPath);
  // Claude keys folder trust on a worktree's main repository and checks no parent folders
  // (observed with Claude Code 2.1.332), so the scratch repository itself is trusted.
  if (deps.env !== undefined) ensureClaudeTrusted(path, deps.env);
  const real = realpathSync(path);
  const known = project.repositories.find((r) => r.primary_path === real || r.primary_path === path);
  if (known !== undefined) return { kind: "one", repository_id: known.repository_id, primary_path: known.primary_path, scratch: true, project_id: project.project_id };
  const added = await deps.addRepository({ command_id: uuidv7(Date.now()), project_id: project.project_id, path: real, integration_ref: "refs/heads/main" });
  return { kind: "one", repository_id: added.repository_id, primary_path: real, scratch: true, project_id: project.project_id };
}

/**
 * Claude asks "do you trust this folder?" in every folder it has not seen, and its default answer
 * exits. Focus Queue marks its own support folder trusted (ClaudeFolderTrust.ensureTrusted); Kairos
 * does the same for the scratch-workspaces folder it owns, so agents in scratch worktrees start.
 * Worktrees of a user's repository inherit the trust the user gave that repository. A missing or
 * unreadable config is left alone (Claude's first-run onboarding owns it). Best effort. Claude
 * 2.1.332 matches a worktree to its main repository's entry, so the scratch repository is the key.
 */
export function ensureClaudeTrusted(directory: string, env: Record<string, string | undefined>): boolean {
  const configDir = env["CLAUDE_CONFIG_DIR"];
  const home = env["HOME"] ?? (process.platform === "win32" ? env["USERPROFILE"] : undefined) ?? "";
  const config = configDir !== undefined && isAbsolute(configDir) ? join(configDir, ".claude.json") : join(home, ".claude.json");
  let root: Record<string, unknown>;
  try { root = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>; } catch { return false; }
  if (typeof root !== "object" || root === null) return false;
  let path: string;
  try { path = realpathSync(directory); } catch { return false; }
  const projects = (typeof root["projects"] === "object" && root["projects"] !== null ? root["projects"] : {}) as Record<string, Record<string, unknown>>;
  // Claude keys a Windows folder as C:/x, with forward slashes.
  const key = (p: string) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
  for (let candidate = path; ; candidate = dirname(candidate)) {
    if (projects[key(candidate)]?.["hasTrustDialogAccepted"] === true) return false;
    if (dirname(candidate) === candidate) break;
  }
  projects[key(path)] = { ...(projects[key(path)] ?? {}), hasTrustDialogAccepted: true };
  root["projects"] = projects;
  const temp = join(dirname(config), `.claude.json.kairos.${process.pid}.${Date.now()}`);
  try {
    const mode = statSync(config).mode & 0o777;
    writeFileSync(temp, `${JSON.stringify(root, null, 2)}\n`, { mode });
    renameSync(temp, config);
    return true;
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* nothing to clean */ }
    return false;
  }
}
