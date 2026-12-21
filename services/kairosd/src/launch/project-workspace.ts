// Where a new agent works (M8 section 3.5b). A project's repository is optional (KAI-099, the
// maintainer, 2026-11-30). An agent gets its own worktree only when its project has a Git
// repository; in a project without one it works directly in the project's folder (KAI-327, the
// maintainer, 2026-12-21, replacing KAI-099's silent scratch repository). A launch may choose
// otherwise with two provider options, which schedules and relaunches keep like the rest:
//   worktree  true: a worktree even without a repository (of a private scratch repository Kairos
//             makes under the support folder); false: none, also in a project with a repository
//   folder    an absolute folder to work in, with no worktree
//
// "Real" means a registered checkout that exists on disk and is not a Kairos scratch repository
// (KAI-182). One real checkout is chosen even beside dead registrations; several need the caller's
// `repository_id`.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { samePath } from "@kairos/git";
import { uuidv7 } from "@kairos/storage";

export const SCRATCH_DIR = "scratch-workspaces";

/** True for a checkout Kairos made under its support folder's scratch-workspaces (KAI-099). */
export const isScratchPath = (path: string): boolean => path.includes(`/${SCRATCH_DIR}/`);

/** KAI-182: the checkouts a launch may choose, with a scratch stand-in dropped once a real one exists. */
export function choosableRepositories<T extends { primary_path: string }>(repositories: readonly T[]): T[] {
  const real = repositories.filter((r) => !isScratchPath(r.primary_path));
  return real.length > 0 ? real : [...repositories];
}

/** KAI-182, KAI-327: the project's own checkouts on this machine; a scratch stand-in never counts. */
export const realRepositories = <T extends { primary_path: string }>(repositories: readonly T[]): T[] =>
  repositories.filter((r) => !isScratchPath(r.primary_path) && isDir(r.primary_path));

export interface ProjectRepositories {
  project_id: string;
  project_name: string;
  repositories: { repository_id: string; primary_path: string }[];
  /** KAI-327: the folder the project was set up in, when it had no repository. */
  folder?: string | null;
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

/** KAI-327: what a launch asked for; every field is optional. */
export interface EnvironmentChoice { worktree?: boolean; folder?: string; repository_id?: string }
export type LaunchEnvironment =
  | { kind: "worktree"; repository_id: string; primary_path: string }
  | { kind: "folder"; folder: string }
  | { kind: "several" }
  | { kind: "no-project" };

export const SEVERAL_REPOSITORIES = "This project has several repositories. Choose one (repository_id), or a working folder.";

export const isDir = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

function git(gitPath: string, cwd: string, args: string[]): void {
  const run = spawnSync(gitPath, args, {
    cwd, encoding: "utf8", timeout: 30_000,
    env: { PATH: "/usr/bin:/bin", HOME: cwd, GIT_AUTHOR_NAME: "Kairos", GIT_AUTHOR_EMAIL: "kairos@localhost", GIT_COMMITTER_NAME: "Kairos", GIT_COMMITTER_EMAIL: "kairos@localhost", GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (run.status !== 0) throw new Error(`git ${args[0]} failed in the scratch workspace: ${(run.stderr || run.stdout || "").trim().slice(0, 300)}`);
}

/** Creates the scratch repository (main branch, one commit) unless it already has a commit. */
export function ensureScratchRepository(path: string, projectName: string, gitPath: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (existsSync(join(path, ".git"))) {
    const head = spawnSync(gitPath, ["rev-parse", "--verify", "HEAD"], { cwd: path, encoding: "utf8", env: { PATH: "/usr/bin:/bin" } });
    if (head.status === 0) return;
  } else {
    git(gitPath, path, ["init", "-q", "-b", "main"]);
  }
  writeFileSync(join(path, "README.md"), `# ${projectName} scratch workspace\n\nKairos made this repository because the project has no repository of its own. Each agent works in its own worktree of it. Add a repository to the project to work in your code instead.\n`);
  git(gitPath, path, ["add", "README.md"]);
  git(gitPath, path, ["commit", "-q", "-m", "Kairos scratch workspace"]);
}

/** Why `provider_options.worktree` or `.folder` is unusable, or null (session.create and schedule.add). */
export function environmentProblem(options: Record<string, unknown>): { field: "worktree" | "folder"; message: string } | null {
  const { worktree, folder } = options;
  if (worktree !== undefined && worktree !== null && typeof worktree !== "boolean") return { field: "worktree", message: "worktree must be true or false" };
  if (folder === undefined || folder === null) return null;
  if (typeof folder !== "string" || folder.length > 4096 || !isAbsolute(folder) || folder.includes("\0")) return { field: "folder", message: "folder must be an absolute path" };
  if (worktree === true) return { field: "folder", message: "folder means no worktree; leave out worktree: true" };
  return null;
}

/** A checked body's choice (environmentProblem). */
export function environmentChoice(body: Record<string, unknown>): EnvironmentChoice {
  const o = (typeof body["provider_options"] === "object" && body["provider_options"] !== null ? body["provider_options"] : {}) as Record<string, unknown>;
  return {
    ...(typeof o["worktree"] === "boolean" ? { worktree: o["worktree"] } : {}),
    ...(typeof o["folder"] === "string" ? { folder: o["folder"] } : {}),
    ...(typeof body["repository_id"] === "string" ? { repository_id: body["repository_id"] } : {}),
  };
}

/** The path of the folder a project without a repository works in: the one it was set up in, else the wizard's managed one. */
export function projectFolder(support: string, project: Pick<ProjectRepositories, "project_id" | "folder">): string {
  return typeof project.folder === "string" && isDir(project.folder) ? project.folder : join(support, "projects", project.project_id, "workspace");
}

/** projectFolder, made when it does not exist yet. */
export function ensureProjectFolder(support: string, project: Pick<ProjectRepositories, "project_id" | "folder">): string {
  const path = projectFolder(support, project);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return realpathSync(path);
}

/**
 * Where a new agent of this project (named by project_id or task_id) works, by the rule above. The
 * caller has checked a chosen `folder`. Idempotent: a retry finds the same folder or repository.
 */
export async function launchEnvironment(deps: ProjectWorkspaceDeps, target: { project_id?: string; task_id?: string }, choice: EnvironmentChoice = {}): Promise<LaunchEnvironment> {
  const project = await deps.query("project.repositories", target);
  if (project === null) return { kind: "no-project" };
  if (choice.folder !== undefined) return { kind: "folder", folder: choice.folder };
  const real = realRepositories(project.repositories);
  // A repository_id the project does not have goes on unchanged: the launch refuses it by name.
  const chosen = choice.repository_id === undefined ? undefined : project.repositories.find((r) => r.repository_id === choice.repository_id) ?? { repository_id: choice.repository_id, primary_path: "" };
  if (chosen === undefined && real.length > 1) return { kind: "several" };
  const repository = chosen ?? real[0];
  if (repository !== undefined) {
    if (choice.worktree === false && isDir(repository.primary_path)) return { kind: "folder", folder: realpathSync(repository.primary_path) };
    if (deps.env !== undefined && isScratchPath(repository.primary_path)) ensureClaudeTrusted(repository.primary_path, deps.env);
    return { kind: "worktree", ...repository };
  }
  if (choice.worktree === true) return scratchRepository(deps, project);
  const folder = ensureProjectFolder(deps.support, project);
  // Only a folder Kairos made is trusted for the user; in one of theirs, Claude asks them once.
  if (deps.env !== undefined && samePath(folder, join(deps.support, "projects", project.project_id, "workspace"))) ensureClaudeTrusted(folder, deps.env);
  return { kind: "folder", folder };
}

/** The project's private scratch repository, made and registered the first time a launch asks for a worktree. */
async function scratchRepository(deps: ProjectWorkspaceDeps, project: ProjectRepositories): Promise<LaunchEnvironment> {
  const path = join(deps.support, SCRATCH_DIR, project.project_id);
  ensureScratchRepository(path, project.project_name, deps.gitPath);
  // Claude keys folder trust on a worktree's main repository and checks no parent folders
  // (observed with Claude Code 2.1.332), so the scratch repository itself is trusted.
  if (deps.env !== undefined) ensureClaudeTrusted(path, deps.env);
  const real = realpathSync(path);
  const known = project.repositories.find((r) => samePath(r.primary_path, real) || samePath(r.primary_path, path));
  if (known !== undefined) return { kind: "worktree", repository_id: known.repository_id, primary_path: known.primary_path };
  const added = await deps.addRepository({ command_id: uuidv7(Date.now()), project_id: project.project_id, path: real, integration_ref: "refs/heads/main" });
  return { kind: "worktree", repository_id: added.repository_id, primary_path: real };
}

/**
 * Claude asks "do you trust this folder?" in every folder it has not seen, and its default answer
 * exits. Focus Queue marks its own support folder trusted (ClaudeFolderTrust.ensureTrusted); Kairos
 * does the same for the scratch repositories and project folders it owns, so agents there start.
 * Worktrees of a user's repository inherit the trust the user gave that repository. A missing or
 * unreadable config is left alone (Claude's first-run onboarding owns it). Best effort. Claude
 * 2.1.332 matches a worktree to its main repository's entry, so the scratch repository is the key.
 */
export function ensureClaudeTrusted(directory: string, env: Record<string, string | undefined>): boolean {
  const configDir = env["CLAUDE_CONFIG_DIR"];
  const config = configDir !== undefined && isAbsolute(configDir) ? join(configDir, ".claude.json") : join(env["HOME"] ?? "", ".claude.json");
  let root: Record<string, unknown>;
  try { root = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>; } catch { return false; }
  if (typeof root !== "object" || root === null) return false;
  let path: string;
  try { path = realpathSync(directory); } catch { return false; }
  const projects = (typeof root["projects"] === "object" && root["projects"] !== null ? root["projects"] : {}) as Record<string, Record<string, unknown>>;
  for (let candidate = path; ; candidate = dirname(candidate)) {
    if (projects[candidate]?.["hasTrustDialogAccepted"] === true) return false;
    if (dirname(candidate) === candidate) break;
  }
  projects[path] = { ...(projects[path] ?? {}), hasTrustDialogAccepted: true };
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
