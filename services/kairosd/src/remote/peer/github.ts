// M21 section 6 (KAI-193): the signed-in GitHub account, read with `gh api user` through
// packages/git/src/gh.ts. The numeric ID is the peer set's account key; Kairos never reads,
// prints, passes, or stores a token (gh keeps its own credentials). A reading is reused for 10
// minutes, so .well-known and peer.list never run gh on every request.
import { delimiter } from "node:path";
import { findGh, Gh, GitError, gitChildEnvironment } from "@kairos/git";
import { candidateDirs, SYSTEM_DIRS } from "../../launch/resolve-binary.js";
import { THIS_HOST_PLURAL } from "@kairos/domain/host";

export type GithubAccount = {
  state: "signed_in" | "signed_out" | "missing" | "failed";
  login: string | null;
  user_id: number | null;
  guidance: string | null;
};

export const SIGN_IN_GUIDANCE = `Sign in to GitHub: install the GitHub CLI (gh) if needed, then run \`gh auth login\` in Terminal, with the account your other ${THIS_HOST_PLURAL} use.`;
const MISSING_GUIDANCE = "Sign in to GitHub: install the GitHub CLI (`brew install gh`), then run `gh auth login` in Terminal.";
export const GITHUB_MAX_AGE_MS = 10 * 60_000;
/** A failed or signed-out reading is retried sooner, so signing in shows up within a minute. */
const NEGATIVE_MAX_AGE_MS = 60_000;

/** The seam tests fake: one `gh api user` read. */
export interface GithubSource {
  user(): Promise<{ login: string; id: number }>;
}

/**
 * gh found the way the project wizard's locateGh finds it: KAIROS_GH when set, else the folders
 * kairosd searches for provider CLIs (~/.local/bin, Homebrew, /usr/local/bin, ...) and then PATH.
 * A launchd kairosd's PATH is /usr/bin:/bin:/usr/sbin:/sbin, which never holds Homebrew's gh, so
 * searching PATH alone showed GitHub as missing on a signed-in Mac (KAI-193 drain 2). Throws
 * E_GH_MISSING when there is none.
 */
export function kairosdGh(env: NodeJS.ProcessEnv = process.env, systemDirs: readonly string[] = SYSTEM_DIRS): Gh {
  const raw = env as Record<string, string | undefined>;
  const explicit = raw["KAIROS_GH"];
  const ghPath = explicit !== undefined && explicit !== "" ? explicit : findGh({ ...raw, PATH: candidateDirs("gh", raw, systemDirs).join(delimiter) }, null);
  return Gh.detect(gitChildEnvironment(raw, {}, env["SSH_AUTH_SOCK"] ?? null), ghPath);
}

export function ghGithubSource(env: NodeJS.ProcessEnv = process.env, cwd: string = process.env["HOME"] ?? "/", systemDirs: readonly string[] = SYSTEM_DIRS): GithubSource {
  return { user: async () => kairosdGh(env, systemDirs).apiUser(cwd) };
}

export function accountOf(error: unknown): GithubAccount {
  const code = error instanceof GitError ? error.code : (error as { code?: unknown }).code;
  if (code === "E_GH_MISSING") return { state: "missing", login: null, user_id: null, guidance: MISSING_GUIDANCE };
  if (code === "E_GH_AUTH") return { state: "signed_out", login: null, user_id: null, guidance: SIGN_IN_GUIDANCE };
  return { state: "failed", login: null, user_id: null, guidance: "Kairos could not read your GitHub account with gh; check that `gh api user` works in Terminal." };
}

export class GithubIdentity {
  readonly #source: GithubSource;
  readonly #now: () => number;
  #last: { at: number; account: GithubAccount } | null = null;
  #inflight: Promise<GithubAccount> | null = null;

  constructor(source: GithubSource, now: () => number = Date.now) {
    this.#source = source;
    this.#now = now;
  }

  /** The last reading without running gh (null before the first). */
  cached(): GithubAccount | null {
    return this.#last?.account ?? null;
  }

  async read(force = false): Promise<GithubAccount> {
    const last = this.#last;
    if (!force && last !== null && this.#now() - last.at < (last.account.state === "signed_in" ? GITHUB_MAX_AGE_MS : NEGATIVE_MAX_AGE_MS)) return last.account;
    this.#inflight ??= this.#source.user().then(
      (user): GithubAccount => ({ state: "signed_in", login: user.login, user_id: user.id, guidance: null }),
      (error: unknown) => accountOf(error),
    ).then((account) => {
      this.#last = { at: this.#now(), account };
      return account;
    }).finally(() => { this.#inflight = null; });
    return this.#inflight;
  }
}
