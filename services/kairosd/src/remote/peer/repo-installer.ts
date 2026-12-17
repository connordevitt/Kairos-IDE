// M21 section 9 "Add to this Mac", the GitHub part (KAI-193 lane L2): for each of a project's
// repositories, reuse a clone this Mac already registered with the same normalized origin URL, or
// propose a folder (the source Mac's path when it is under the home folder and free here, else
// ~/Documents/Github/<repo>); then `gh repo clone` (gh handles the credentials) and register it
// with project.add_repository. Kairos never reads, prints, or passes a token.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, sep } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import { Gh, GitError, githubRepoOf, normalizeOriginUrl } from "@kairos/git";
import { failWith } from "../../ksp/handlers.js";
import type { RepoInstaller } from "./contract.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

/** What the installer reads and writes, as a seam: L1's catalog and mirrors, and M8's add_repository. */
export interface RepoCatalog {
  /** The project's repositories as other Macs registered them (origin URL and their path there). */
  sourceRepositories(projectId: string): Promise<{ origin_url: string; path: string }[]>;
  /** Repositories registered on this Mac, for any project, with their origin URL when known. */
  localRepositories(): Promise<{ origin_url: string | null; path: string }[]>;
  /** project.add_repository on this Mac. */
  addRepository(projectId: string, path: string): Promise<void>;
}

export type RepoInstallerOptions = {
  catalog: RepoCatalog;
  /** gh, found as M9 finds it (KAIROS_GH or the login PATH); throws E_GH_MISSING when absent. */
  gh: () => Gh;
  home?: string;
  exists?: (path: string) => boolean;
  /** A folder that exists but is empty can take a clone. */
  isEmptyDir?: (path: string) => boolean;
};

function emptyDir(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

export class GhRepoInstaller implements RepoInstaller {
  readonly #o: RepoInstallerOptions;
  readonly #home: string;

  constructor(options: RepoInstallerOptions) {
    this.#o = options;
    this.#home = options.home ?? homedir();
  }

  #free(path: string): boolean {
    return !(this.#o.exists ?? existsSync)(path) || (this.#o.isEmptyDir ?? emptyDir)(path);
  }

  #underHome(path: string): boolean {
    if (!isAbsolute(path)) return false;
    const rel = relative(this.#home, normalize(path));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  async propose(projectId: string): Promise<{ origin_url: string; path: string; existing: boolean }[]> {
    const sources = await this.#o.catalog.sourceRepositories(projectId);
    const local = await this.#o.catalog.localRepositories();
    const byOrigin = new Map<string, string>();
    for (const repo of local) {
      const key = repo.origin_url === null ? null : normalizeOriginUrl(repo.origin_url);
      if (key !== null && !byOrigin.has(key)) byOrigin.set(key, repo.path);
    }
    const seen = new Set<string>();
    const out: { origin_url: string; path: string; existing: boolean }[] = [];
    for (const source of sources) {
      const key = normalizeOriginUrl(source.origin_url);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      const existing = byOrigin.get(key);
      if (existing !== undefined) {
        out.push({ origin_url: source.origin_url, path: existing, existing: true });
        continue;
      }
      const name = key.split("/").at(-1)!;
      const path = this.#underHome(source.path) && this.#free(source.path) ? normalize(source.path) : join(this.#home, "Documents", "Github", name);
      out.push({ origin_url: source.origin_url, path, existing: false });
    }
    return out;
  }

  async install(projectId: string, choices: { origin_url: string; path: string }[]): Promise<void> {
    const local = await this.#o.catalog.localRepositories();
    const registered = new Set(local.map((r) => normalize(r.path)));
    for (const choice of choices) {
      if (!isAbsolute(choice.path)) failWith(kspError("E_INVALID_ARGUMENT", `the folder for ${choice.origin_url} must be an absolute path`));
      const path = normalize(choice.path).replace(new RegExp(`${sep === "\\" ? "\\\\" : sep}+$`), "");
      if (registered.has(path)) {
        await this.#o.catalog.addRepository(projectId, path);
        continue;
      }
      if (!this.#free(path)) failWith(kspError("E_PATH_OCCUPIED", `${path} is already taken; choose an empty or new folder for ${choice.origin_url}`, { path }));
      const repo = githubRepoOf(choice.origin_url);
      if (repo === null) failWith(kspError("E_INVALID_ARGUMENT", `${choice.origin_url} is not a GitHub repository, so gh cannot clone it`));
      let gh: Gh;
      try {
        gh = this.#o.gh();
      } catch (error) {
        throw mapped(error, choice.origin_url);
      }
      try {
        await gh.repoClone(this.#home, repo!, path);
      } catch (error) {
        throw mapped(error, choice.origin_url);
      }
      await this.#o.catalog.addRepository(projectId, path);
    }
  }
}

/** Exact messages for the three ways a clone fails: gh missing or signed out, no access, anything else. */
function mapped(error: unknown, origin: string): never {
  if (!(error instanceof GitError)) throw error;
  if (error.code === "E_GH_MISSING") return failWith(kspError("E_GH_MISSING", "Sign in to GitHub: install the GitHub CLI (gh), then run `gh auth login` in Terminal."));
  if (error.code === "E_GH_AUTH") return failWith(kspError("E_GH_AUTH", `Sign in to GitHub: run \`gh auth login\` in Terminal with the account your other ${THIS_HOST_PLURAL} use, then try again.`));
  if (error.details?.["not_found"] === true) return failWith(kspError("E_GH_FAILED", `The GitHub account signed in on this ${THIS_HOST} cannot see ${origin}. Sign in with an account that has access, or ask for access.`));
  return failWith(kspError("E_GH_FAILED", `gh could not clone ${origin}: ${String(error.details?.["stderr"] ?? error.message).slice(0, 300)}`));
}
