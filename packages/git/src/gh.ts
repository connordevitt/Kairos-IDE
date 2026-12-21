// M9 section 7.6: the GitHub CLI (KAI-088 lane C). Kairos finds `gh`, checks that it is logged in,
// and opens or reads the pull request for an agent branch. `gh` keeps its own credentials (its
// config or the OS keyring); Kairos never reads, prints, passes, or stores a token. Output is
// parsed only from `--json`, and stderr is redacted before it can reach a log or an error.
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { GitError, redactStderr, STDERR_KEEP_BYTES } from "./errors.js";

export const GH_TIMEOUT_MS = 60_000;
/** A clone downloads a whole repository, so the 60 s of an API call would cut it on a slow link. */
export const GH_CLONE_TIMEOUT_MS = 30 * 60_000;
/** After SIGTERM, how long a cut clone's processes get before SIGKILL. */
const CLONE_KILL_GRACE_MS = 3_000;

/** Variables that keep `gh` non-interactive and its output plain; never a credential. */
export const GH_QUIET_ENV: Readonly<Record<string, string>> = {
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_SPINNER_DISABLED: "1",
  GH_PAGER: "cat",
  NO_COLOR: "1",
  CLICOLOR: "0",
};

const PR_FIELDS = "number,url,state,mergedAt,isDraft,headRefName,baseRefName,title";

export interface PrView {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  merged: boolean;
  draft: boolean;
  head: string;
  base: string;
  title: string;
}

export interface GhRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** GitHub token shapes (classic, fine-grained, OAuth, app) are cut from anything Kairos keeps. */
export function redactSecrets(text: string): string {
  return redactStderr(text.replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[redacted]"));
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

/**
 * The `gh` binary: an explicit absolute path when given (KAIROS_GH), else the first executable
 * `gh` on the Git child environment's PATH (the login shell's PATH, section 4.2). Null when none.
 */
export function findGh(env: Record<string, string | undefined>, explicit?: string | null): string | null {
  if (explicit !== undefined && explicit !== null && explicit !== "") return isAbsolute(explicit) && executable(explicit) ? explicit : null;
  for (const dir of (env["PATH"] ?? "").split(delimiter)) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, process.platform === "win32" ? "gh.exe" : "gh");
    if (executable(candidate)) return candidate;
  }
  return null;
}

function view(raw: Record<string, unknown>): PrView {
  const state = raw["state"];
  if (typeof raw["number"] !== "number" || typeof raw["url"] !== "string" || (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED")) {
    throw new GitError("E_GH_FAILED", "gh returned a pull request without number, url, or state");
  }
  return {
    number: raw["number"],
    url: raw["url"],
    state,
    merged: state === "MERGED" || (typeof raw["mergedAt"] === "string" && raw["mergedAt"] !== ""),
    draft: raw["isDraft"] === true,
    head: String(raw["headRefName"] ?? ""),
    base: String(raw["baseRefName"] ?? ""),
    title: String(raw["title"] ?? ""),
  };
}

export interface GhOptions {
  ghPath: string;
  /** The Git child environment (section 4.2); GH_QUIET_ENV is added on top. */
  env: Record<string, string>;
  timeoutMs?: number;
  /** Test hook: every argv `gh` runs. */
  onRun?: (args: readonly string[]) => void;
}

export class Gh {
  readonly ghPath: string;
  readonly #env: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #onRun: ((args: readonly string[]) => void) | undefined;

  constructor(options: GhOptions) {
    this.ghPath = options.ghPath;
    this.#env = { ...options.env, ...GH_QUIET_ENV };
    this.#timeoutMs = options.timeoutMs ?? GH_TIMEOUT_MS;
    this.#onRun = options.onRun;
  }

  /** E_GH_MISSING with remediation when no `gh` is found. */
  static detect(env: Record<string, string>, explicit?: string | null, extra: Omit<GhOptions, "ghPath" | "env"> = {}): Gh {
    const ghPath = findGh(env, explicit);
    if (ghPath === null) throw new GitError("E_GH_MISSING", "the GitHub CLI (gh) is not installed or not on the login PATH; install it and run gh auth login", { explicit: explicit ?? null });
    return new Gh({ ghPath, env, ...extra });
  }

  run(args: string[], options: { cwd: string; input?: string }): Promise<GhRun> {
    this.#onRun?.(args);
    return new Promise((resolve, reject) => {
      const child = execFile(this.ghPath, args, { cwd: options.cwd, env: this.#env, timeout: this.#timeoutMs, killSignal: "SIGTERM", maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
        const clean = redactSecrets(String(stderr ?? "")).slice(0, STDERR_KEEP_BYTES);
        if (error === null) {
          resolve({ code: 0, stdout, stderr: clean, timedOut: false });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        if (e.code === "ENOENT") {
          reject(new GitError("E_GH_MISSING", `gh is not installed at ${this.ghPath}`));
          return;
        }
        resolve({ code: typeof e.code === "number" ? e.code : null, stdout: String(stdout ?? ""), stderr: clean, timedOut: e.killed === true && e.signal === "SIGTERM" });
      });
      child.stdin?.end(options.input ?? "");
    });
  }

  /**
   * Runs gh with the processes it starts in their own process group. Ending gh alone leaves its
   * `git clone` writing into the folder, so a timeout or an abort ends the whole group, and this
   * resolves only when none of them holds the output pipe any more.
   */
  #runGroup(args: string[], options: { cwd: string; timeoutMs: number; signal?: AbortSignal | undefined }): Promise<GhRun & { aborted: boolean }> {
    this.#onRun?.(args);
    return new Promise((resolve, reject) => {
      const group = process.platform !== "win32";
      const child = spawn(this.ghPath, args, { cwd: options.cwd, env: this.#env, stdio: ["ignore", "pipe", "pipe"], detached: group, windowsHide: true });
      let stderr = "";
      let stdout = "";
      let timedOut = false;
      let aborted = false;
      let killer: NodeJS.Timeout | null = null;
      const signalAll = (signal: NodeJS.Signals) => {
        try {
          if (group && child.pid !== undefined) process.kill(-child.pid, signal);
          else child.kill(signal);
        } catch {
          /* already gone */
        }
      };
      const end = () => {
        if (killer !== null) return;
        signalAll("SIGTERM");
        killer = setTimeout(() => signalAll("SIGKILL"), CLONE_KILL_GRACE_MS);
      };
      const timer = setTimeout(() => { timedOut = true; end(); }, options.timeoutMs);
      const onAbort = () => { aborted = true; end(); };
      if (options.signal?.aborted) onAbort();
      else options.signal?.addEventListener("abort", onAbort, { once: true });
      const done = () => {
        clearTimeout(timer);
        if (killer !== null) clearTimeout(killer);
        options.signal?.removeEventListener("abort", onAbort);
      };
      // Progress can be long: keep the end, where git and gh say why they failed.
      child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout = (stdout + text).slice(-STDERR_KEEP_BYTES); });
      child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr = (stderr + text).slice(-STDERR_KEEP_BYTES); });
      child.on("error", (error: NodeJS.ErrnoException) => {
        done();
        reject(error.code === "ENOENT" ? new GitError("E_GH_MISSING", `gh is not installed at ${this.ghPath}`) : error);
      });
      child.on("close", (code) => {
        done();
        resolve({ code, stdout, stderr: redactSecrets(stderr), timedOut, aborted });
      });
    });
  }

  #failed(what: string, run: GhRun): GitError {
    return new GitError("E_GH_FAILED", `gh ${what} ${run.timedOut ? "timed out" : `exited ${String(run.code)}`}`, { exit_code: run.code, error_class: run.timedOut ? "timeout" : "exit", stderr: run.stderr });
  }

  /**
   * `gh auth status`: exit 0 means a usable login. Its output names accounts and hosts, so it is
   * discarded, never parsed or kept. E_GH_AUTH with remediation otherwise.
   */
  async requireAuth(cwd: string): Promise<void> {
    const run = await this.run(["auth", "status"], { cwd });
    if (run.timedOut) throw this.#failed("auth status", run);
    if (run.code !== 0) throw new GitError("E_GH_AUTH", "gh is not logged in; run gh auth login", { exit_code: run.code });
  }

  /**
   * M21 section 6 (KAI-193): the signed-in GitHub account, `gh api user`, as `{ login, id }`. The
   * numeric ID is the account key; login is for display. Only those two fields are read from the
   * JSON; nothing else of the answer is kept. E_GH_AUTH when gh has no usable login (it exits 4,
   * or the API answers 401), E_GH_FAILED for anything else.
   */
  async apiUser(cwd: string): Promise<{ login: string; id: number }> {
    const run = await this.run(["api", "user"], { cwd });
    if (run.code !== 0) {
      if (!run.timedOut && (run.code === 4 || /HTTP 401|gh auth login|not logged in/i.test(run.stderr))) throw new GitError("E_GH_AUTH", "gh is not logged in; run gh auth login", { exit_code: run.code });
      throw this.#failed("api user", run);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      throw new GitError("E_GH_FAILED", "gh api user did not print JSON");
    }
    const user = parsed as { login?: unknown; id?: unknown } | null;
    if (user === null || typeof user !== "object" || typeof user.login !== "string" || user.login === "" || !Number.isSafeInteger(user.id) || (user.id as number) <= 0) {
      throw new GitError("E_GH_FAILED", "gh api user returned no login or numeric id");
    }
    return { login: user.login, id: user.id as number };
  }

  /**
   * M21 section 9 (KAI-193): `gh repo clone <OWNER/REPO> <path>`. gh handles the credentials. The
   * stderr is redacted; E_GH_AUTH when signed out, E_GH_FAILED (with `not_found` true when GitHub
   * answers that the repository does not exist or is not visible to this account) otherwise.
   */
  async repoClone(cwd: string, repo: string, path: string, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    const run = await this.#runGroup(["repo", "clone", repo, path], { cwd, timeoutMs: options.timeoutMs ?? GH_CLONE_TIMEOUT_MS, signal: options.signal });
    if (run.code === 0) return;
    if (run.aborted) throw new GitError("E_GH_FAILED", "gh repo clone was stopped", { error_class: "aborted" });
    if (!run.timedOut && (run.code === 4 || /gh auth login|not logged in/i.test(run.stderr))) throw new GitError("E_GH_AUTH", "gh is not logged in; run gh auth login", { exit_code: run.code });
    const notFound = /could not resolve to a repository|repository not found|not found|HTTP 404/i.test(run.stderr);
    const failed = this.#failed("repo clone", run);
    throw new GitError("E_GH_FAILED", failed.message, { ...(failed.details ?? {}), not_found: notFound });
  }

  /**
   * The pull request whose head is `head`: an open one first, else the newest. Null when none.
   * `gh pr list --json` answers `[]` for none, so "none" is read from output, never from an exit code.
   */
  async prView(cwd: string, options: { head: string; repo?: string | null }): Promise<PrView | null> {
    const args = ["pr", "list", `--head=${options.head}`, "--state=all", "--limit=20", `--json=${PR_FIELDS}`, ...(options.repo ? [`--repo=${options.repo}`] : [])];
    const run = await this.run(args, { cwd });
    if (run.code !== 0) throw this.#failed("pr list", run);
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      throw new GitError("E_GH_FAILED", "gh pr list did not print JSON");
    }
    if (!Array.isArray(parsed)) throw new GitError("E_GH_FAILED", "gh pr list did not print a JSON array");
    const views = (parsed as Record<string, unknown>[]).map(view).filter((v) => v.head === options.head || v.head === "");
    return views.find((v) => v.state === "OPEN") ?? views.sort((a, b) => b.number - a.number)[0] ?? null;
  }

  /**
   * `gh pr create --base=<base> --head=<head> --title=<title> --body-file=-`, the body on stdin, then
   * the structured view. Values ride in `--flag=value` form, so a title beginning with `-` stays a value.
   */
  async prCreate(cwd: string, options: { base: string; head: string; title: string; body: string; repo?: string | null }): Promise<PrView> {
    const args = ["pr", "create", `--base=${options.base}`, `--head=${options.head}`, `--title=${options.title}`, "--body-file=-", ...(options.repo ? [`--repo=${options.repo}`] : [])];
    const run = await this.run(args, { cwd, input: options.body });
    if (run.code !== 0) throw this.#failed("pr create", run);
    const created = await this.prView(cwd, { head: options.head, repo: options.repo ?? null });
    if (created === null) throw new GitError("E_GH_FAILED", "gh pr create succeeded but no pull request is listed for the head branch");
    return created;
  }
}

/**
 * `OWNER/REPO` for a GitHub remote URL (https, ssh, or scp form), for `gh --repo`. Null for any
 * other host or a local path, and then `gh` infers the repository from the working directory.
 */
export function githubRepoOf(url: string): string | null {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
