// M21 section 9 "Add to this Mac", the GitHub part (KAI-193 lanes L2 and L1): for each of a project's
// repositories, use a clone already on this Mac whose origin is that repository, or propose a folder
// (the source Mac's path when it is under the home folder and free here, else
// ~/Documents/Github/<repo>) and fill it with `gh repo clone` (gh handles the credentials). Each is
// registered with project.add_repository. Kairos never reads, prints, or passes a token.
//
// It clones only inside install(), which runs only for a sync.project.add that names repositories
// and folders. Every choice is checked before anything happens, a clone is made beside its folder
// and moved into place when complete, and nothing is registered until every clone worked.
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { kspError } from "@kairos/ksp/ksp";
import { type Gh, type Git, GitError, githubRepoOf, normalizeOriginUrl } from "@kairos/git";
import { failWith } from "../../ksp/handlers.js";
import type { RepoInstaller } from "./contract.js";
import { THIS_HOST, THIS_HOST_PLURAL } from "@kairos/domain/host";

/** What the installer reads and writes, as a seam: L1's catalog and mirrors, and M8's add_repository. */
export interface RepoCatalog {
  /** The project's repositories as registered on any Mac (origin URL or its normalized key, and the path there), other Macs first. */
  sourceRepositories(projectId: string): Promise<{ origin_url: string; path: string }[]>;
  /** Repositories registered on this Mac, for any project, with their origin URL when known. */
  localRepositories(): Promise<{ origin_url: string | null; path: string }[]>;
  /** project.add_repository on this Mac. */
  addRepository(projectId: string, path: string): Promise<void>;
}

export type RepoInstallerOptions = {
  catalog: RepoCatalog;
  /** gh, found as GitHub sign-in finds it (github.ts); throws E_GH_MISSING when absent. */
  gh: () => Gh;
  /** Reads the origin of a clone already on this Mac; it never writes there. */
  git: Pick<Git, "repoInfo" | "originKey">;
  home?: string;
};

type Choice = { origin_url: string; path: string };
/** What is at a folder: nothing (missing or empty), the top folder of a repository with this origin key, or something else. */
type Found = { kind: "free" } | { kind: "clone"; key: string | null } | { kind: "other" };

/** The catalog stores normalized keys (`host/owner/repo`), a person types URLs; both become the key. */
function keyOf(origin: string): string | null {
  return normalizeOriginUrl(origin) ?? (/^[^/.\s:@][^/\s:@]*\//.test(origin) ? normalizeOriginUrl(`https://${origin}`) : null);
}

function isFree(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export class GhRepoInstaller implements RepoInstaller {
  readonly #o: RepoInstallerOptions;
  readonly #home: string;
  readonly #stop = new AbortController();
  /** Installs run one at a time, so two requests never clone into one folder at once. */
  #last: Promise<unknown> = Promise.resolve();

  constructor(options: RepoInstallerOptions) {
    this.#o = options;
    this.#home = options.home ?? homedir();
  }

  #underHome(path: string): boolean {
    if (!isAbsolute(path)) return false;
    const rel = relative(this.#home, normalize(path));
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  }

  async #look(path: string): Promise<Found> {
    if (isFree(path)) return { kind: "free" };
    try {
      const info = await this.#o.git.repoInfo(path);
      // A folder inside a repository is not that repository's clone.
      if (realpathSync(info.toplevel) !== realpathSync(path)) return { kind: "other" };
      return { kind: "clone", key: await this.#o.git.originKey(path) };
    } catch {
      return { kind: "other" };
    }
  }

  async #isCloneOf(path: string, key: string): Promise<boolean> {
    const found = await this.#look(path);
    return found.kind === "clone" && found.key === key;
  }

  async propose(projectId: string): Promise<{ origin_url: string; path: string; existing: boolean }[]> {
    const sources = await this.#o.catalog.sourceRepositories(projectId);
    const local = await this.#o.catalog.localRepositories();
    const seen = new Set<string>();
    const out: { origin_url: string; path: string; existing: boolean }[] = [];
    for (const source of sources) {
      const key = keyOf(source.origin_url);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      const usual = join(this.#home, "Documents", "Github", key.split("/").at(-1)!);
      const candidates = [
        ...local.filter((repo) => repo.origin_url !== null && keyOf(repo.origin_url) === key).map((repo) => repo.path),
        ...(this.#underHome(source.path) ? [normalize(source.path)] : []),
        usual,
      ];
      let existing: string | undefined;
      for (const path of candidates) {
        if (await this.#isCloneOf(path, key)) {
          existing = path;
          break;
        }
      }
      if (existing !== undefined) out.push({ origin_url: source.origin_url, path: existing, existing: true });
      else out.push({ origin_url: source.origin_url, path: this.#underHome(source.path) && isFree(source.path) ? normalize(source.path) : usual, existing: false });
    }
    return out;
  }

  install(projectId: string, choices: Choice[]): Promise<void> {
    const run = this.#last.then(() => this.#install(projectId, choices));
    this.#last = run.catch(() => undefined);
    return run;
  }

  /** Ends a running clone and removes what it wrote; resolves when the install has finished failing. */
  async close(): Promise<void> {
    this.#stop.abort();
    await this.#last;
  }

  async #install(projectId: string, choices: Choice[]): Promise<void> {
    const plan = await this.#plan(projectId, choices);
    const clones = plan.filter((step) => step.repo !== null);
    if (clones.length > 0) {
      let gh: Gh;
      try {
        gh = this.#o.gh();
      } catch (error) {
        throw mapped(error, clones[0]!.origin);
      }
      for (const step of clones) await this.#clone(gh, step.repo!, step);
    }
    this.#checkOpen();
    for (const step of plan) await this.#o.catalog.addRepository(projectId, step.path);
  }

  /** Checks every choice and changes nothing. `repo` is OWNER/REPO for a folder to clone into, null for a clone already there. */
  async #plan(projectId: string, choices: Choice[]): Promise<{ origin: string; key: string; path: string; repo: string | null }[]> {
    const known = new Set((await this.#o.catalog.sourceRepositories(projectId)).map((source) => keyOf(source.origin_url)));
    const plan: { origin: string; key: string; path: string; repo: string | null }[] = [];
    for (const choice of choices) {
      const origin = choice.origin_url;
      if (!isAbsolute(choice.path)) failWith(kspError("E_INVALID_ARGUMENT", `the folder for ${origin} must be an absolute path`));
      const path = resolve(choice.path); // Drops a slash at the end.
      const key = keyOf(origin);
      if (key === null || !known.has(key)) return failWith(kspError("E_INVALID_ARGUMENT", `${origin} is not one of this project's repositories; \`kairos sync catalog\` lists them`));
      if (plan.some((step) => step.key === key)) failWith(kspError("E_INVALID_ARGUMENT", `${origin} is named twice; choose one folder for it`));
      if (plan.some((step) => step.path === path)) failWith(kspError("E_INVALID_ARGUMENT", `${path} is named for two repositories; choose a folder for each`));
      const found = await this.#look(path);
      if (found.kind === "clone" && found.key === key) {
        plan.push({ origin, key, path, repo: null });
        continue;
      }
      if (found.kind !== "free") {
        const holds = found.kind === "other" ? "" : found.key === null ? ", by a Git repository with no origin" : `, by a clone of ${found.key}`;
        failWith(kspError("E_PATH_OCCUPIED", `${path} is already taken${holds}; choose an empty or new folder for ${origin}, or a clone of it`, { path }));
      }
      const repo = githubRepoOf(`https://${key}`);
      if (repo === null || repo.startsWith("-")) return failWith(kspError("E_INVALID_ARGUMENT", `${origin} is not a GitHub repository, so gh cannot clone it; clone it yourself, then choose that folder`));
      plan.push({ origin, key, path, repo });
    }
    return plan;
  }

  /** Clones beside the folder, checks the origin, then moves it into place, so a failed or cut clone never holds the folder. */
  async #clone(gh: Gh, repo: string, step: { origin: string; key: string; path: string }): Promise<void> {
    this.#checkOpen();
    // A chosen empty folder can be a link to the real one.
    const path = exists(step.path) ? realpathSync(step.path) : step.path;
    const parent = dirname(path);
    const made = mkdirSync(parent, { recursive: true });
    const aside = mkdtempSync(join(parent, ".kairos-clone-"));
    try {
      const fresh = join(aside, "clone");
      await gh.repoClone(parent, repo, fresh, { signal: this.#stop.signal });
      const cloned = await this.#o.git.originKey(fresh);
      if (cloned !== step.key) {
        failWith(kspError("E_GH_FAILED", `GitHub answered ${step.origin} with ${cloned ?? "another repository"}; it may have been renamed. Update its origin on your other ${THIS_HOST_PLURAL}, then try again.`));
      }
      this.#checkOpen();
      if (exists(path)) {
        try {
          rmdirSync(path); // Fails when something was put there while gh was cloning.
        } catch {
          failWith(kspError("E_PATH_OCCUPIED", `${path} is already taken; choose an empty or new folder for ${step.origin}`, { path }));
        }
      }
      renameSync(fresh, path);
    } catch (error) {
      rmSync(aside, { recursive: true, force: true, maxRetries: 5 });
      if (made !== undefined) removeEmpty(parent, made);
      if (this.#stop.signal.aborted) this.#checkOpen();
      throw mapped(error, step.origin);
    }
    rmSync(aside, { recursive: true, force: true });
  }

  #checkOpen(): void {
    if (this.#stop.signal.aborted) failWith(kspError("E_GH_FAILED", "Kairos stopped before the clone finished, so the project was not added. Add it again."));
  }
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Removes the folders mkdir made, from `leaf` up to `top`, while they are empty. */
function removeEmpty(leaf: string, top: string): void {
  for (let dir = leaf; ; dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
    if (dir === top || dirname(dir) === dir) return;
  }
}

/** Exact messages for the ways a clone fails: gh missing or signed out, no access, too slow, anything else. */
function mapped(error: unknown, origin: string): never {
  if (!(error instanceof GitError)) throw error;
  if (error.code === "E_GH_MISSING") return failWith(kspError("E_GH_MISSING", "Sign in to GitHub: install the GitHub CLI (gh), then run `gh auth login` in Terminal."));
  if (error.code === "E_GH_AUTH") return failWith(kspError("E_GH_AUTH", `Sign in to GitHub: run \`gh auth login\` in Terminal with the account your other ${THIS_HOST_PLURAL} use, then try again.`));
  if (error.details?.["not_found"] === true) return failWith(kspError("E_GH_FAILED", `The GitHub account signed in on this ${THIS_HOST} cannot see ${origin}. Sign in with an account that has access, or ask for access.`));
  if (error.details?.["error_class"] === "timeout") return failWith(kspError("E_GH_FAILED", `Cloning ${origin} took too long and was stopped. Copy a clone to this ${THIS_HOST} another way, then choose its folder.`));
  return failWith(kspError("E_GH_FAILED", `gh could not clone ${origin}: ${(String(error.details?.["stderr"] ?? "").trim() || error.message).slice(-300)}`));
}
