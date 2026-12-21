// M9 section 4: typed Git operations. Rules 1 to 8 of section 4.1 hold here:
// execFile with an argument array and no shell; no `-c` overrides; porcelain parsing only;
// classification by preflight and exit status, never stderr text; stderr redacted; lock files
// never deleted; one mutation per repository at a time (RepoMutex); asynchronous, off the loop.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { GitError, redactStderr } from "./errors.js";
import { normalizeOriginUrl } from "./origin-url.js";
import { nativePath, samePath } from "./paths.js";
import { parseStatusV2, parseWorktreeList, type StatusSummary, type WorktreeEntry } from "./porcelain.js";

/** Section 4.2 `[Proposed]`: worktree list -z and rev-parse --path-format need at least this. */
export const MIN_GIT: readonly [number, number] = [2, 36];

/** Section 4.3 timeouts `[Proposed]`. */
export const TIMEOUTS = { read: 10_000, worktreeAdd: 300_000, mutation: 30_000 } as const;
/** Section 4.1 rule 6: backoff from 100 ms for up to 5 s, then E_GIT_LOCKED. */
export const LOCK_BACKOFF = { firstMs: 100, totalMs: 5_000 } as const;

export const ZERO_OID = "0000000000000000000000000000000000000000";

/**
 * Section 4.3 `snapshot`: an archive is Kairos's record, so it never claims the user's name, and a
 * machine with no Git identity can still archive (D4-M9-14). Passed as environment, never `-c`.
 */
export const ARCHIVE_IDENTITY = {
  GIT_AUTHOR_NAME: "Kairos archive",
  GIT_AUTHOR_EMAIL: "kairos-archive@localhost",
  GIT_COMMITTER_NAME: "Kairos archive",
  GIT_COMMITTER_EMAIL: "kairos-archive@localhost",
} as const;

/** How `isIntegrated` found a branch's work in a target (plan.md, 2026-11-26; FQ TaskWorktreeManager.isIntegrated). */
export type IntegratedVia = "ancestor" | "cherry" | "merge-tree";

export interface Integration {
  integrated: boolean;
  via: IntegratedVia | null;
  /** The target ref that holds the work, or null. */
  target: string | null;
}

/** What cleanup compares between preview and execute (M9 section 7.3 rule 5): HEAD and the dirty state. */
export interface Fingerprint {
  head: string | null;
  dirty: { staged: number; unstaged: number; untracked: number; conflicted: number };
  clean: boolean;
  /** SHA-256 over the status entries and the bytes of every changed or untracked path. */
  hash: string;
}

export interface GitRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /**
   * KAI-189: the errno when git never started (`code` is then null): ENOENT here means the cwd is
   * gone, since a missing git binary rejects with E_GIT_UNSUPPORTED instead.
   */
  spawnError?: string;
}

export interface GitOptions {
  /** Resolved at install and stored in configuration (section 4.2); never looked up on PATH at run time. */
  gitPath: string;
  /** The Git child environment (environment.ts). */
  env: Record<string, string>;
  /** Test hooks. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeouts?: Partial<typeof TIMEOUTS>;
  /** Called with every argv Git runs, for the lint-style audit in M9-C7. */
  onRun?: (args: readonly string[]) => void;
}

export interface RepoInfo {
  toplevel: string;
  commonDir: string;
  gitDir: string;
  head: string | null;
}

export interface GitVersion {
  text: string;
  version: [number, number, number] | null;
  supported: boolean;
}

/** Parses `git version 2.50.1 (Apple Git-155)` and similar. */
export function parseGitVersion(text: string): [number, number, number] | null {
  const match = /^git version (\d+)\.(\d+)(?:\.(\d+))?/.exec(text.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
}

export function versionSupported(v: [number, number, number] | null): boolean {
  if (v === null) return false;
  return v[0] > MIN_GIT[0] || (v[0] === MIN_GIT[0] && v[1] >= MIN_GIT[1]);
}

/** Section 4.1 rule 1: a name beginning with `-` is refused before Git runs. */
export function assertNotOption(value: string, field: string): void {
  if (value.startsWith("-")) throw new GitError("E_INVALID_ARGUMENT", `${field} may not begin with "-"`, { field });
  if (value.includes("\0")) throw new GitError("E_INVALID_ARGUMENT", `${field} may not contain NUL`, { field });
}

function assertAbsolute(path: string, field: string): void {
  assertNotOption(path, field);
  if (!isAbsolute(path)) throw new GitError("E_INVALID_ARGUMENT", `${field} must be absolute`, { field });
}

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
function assertOid(oid: string, field: string): void {
  if (!OID.test(oid)) throw new GitError("E_INVALID_ARGUMENT", `${field} must be a full object ID`, { field });
}

export function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * KAI-189: a child that never ran (spawn ENOENT for a missing cwd, EMFILE, ...) carries a string
 * errno and no exit code; it used to surface as "exited null".
 */
function spawnErrorOf(e: { code?: unknown; signal?: string | null }): { spawnError?: string } {
  return typeof e.code === "string" && e.code.startsWith("E") && !e.code.startsWith("ERR_") ? { spawnError: e.code } : {};
}

export class Git {
  readonly gitPath: string;
  readonly env: Record<string, string>;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;
  readonly #timeouts: typeof TIMEOUTS;
  readonly #onRun: ((args: readonly string[]) => void) | undefined;
  #version: GitVersion | null = null;

  constructor(options: GitOptions) {
    this.gitPath = options.gitPath;
    this.env = options.env;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#now = options.now ?? Date.now;
    this.#timeouts = { ...TIMEOUTS, ...options.timeouts };
    this.#onRun = options.onRun;
  }

  /** One Git child. Never throws for a non-zero exit; spawn errors other than ENOENT become E_GIT_FAILED. */
  run(args: string[], options: { cwd: string; read: boolean; timeoutMs?: number; env?: Record<string, string> }): Promise<GitRun> {
    this.#onRun?.(args);
    const env: Record<string, string> = { ...this.env, ...options.env, GIT_TERMINAL_PROMPT: "0" };
    if (options.read) env["GIT_OPTIONAL_LOCKS"] = "0";
    const timeout = options.timeoutMs ?? (options.read ? this.#timeouts.read : this.#timeouts.mutation);
    return new Promise((resolve, reject) => {
      execFile(this.gitPath, args, { cwd: options.cwd, env, timeout, killSignal: "SIGTERM", maxBuffer: 256 * 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr, timedOut: false });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        if (e.code === "ENOENT" && !pathExists(this.gitPath)) {
          reject(new GitError("E_GIT_UNSUPPORTED", `Git is not installed at ${this.gitPath}`));
          return;
        }
        const timedOut = e.killed === true && e.signal === "SIGTERM";
        resolve({ code: typeof e.code === "number" ? e.code : null, stdout: String(stdout ?? ""), stderr: redactStderr(String(stderr ?? "")), timedOut, ...spawnErrorOf(e) });
      });
    });
  }

  /**
   * KAI-091 lane 9: `run` for byte output (a blob), with the same argv audit, environment,
   * timeouts, and stderr redaction. Stdout stops at `maxBytes`: the child is stopped and
   * `truncated` is true, so a caller can read a head without buffering a whole object.
   */
  runBytes(args: string[], options: { cwd: string; read: boolean; maxBytes: number; timeoutMs?: number; env?: Record<string, string> }): Promise<GitRun & { bytes: Buffer; truncated: boolean }> {
    this.#onRun?.(args);
    const env: Record<string, string> = { ...this.env, ...options.env, GIT_TERMINAL_PROMPT: "0" };
    if (options.read) env["GIT_OPTIONAL_LOCKS"] = "0";
    const timeout = options.timeoutMs ?? (options.read ? this.#timeouts.read : this.#timeouts.mutation);
    const maxBuffer = Math.max(1, options.maxBytes);
    return new Promise((resolve, reject) => {
      execFile(this.gitPath, args, { cwd: options.cwd, env, timeout, killSignal: "SIGTERM", maxBuffer, encoding: "buffer" }, (error, stdout, stderr) => {
        const bytes = Buffer.isBuffer(stdout) ? stdout : Buffer.alloc(0);
        const errText = redactStderr(Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? ""));
        if (error === null) {
          resolve({ code: 0, stdout: "", stderr: errText, timedOut: false, bytes, truncated: false });
          return;
        }
        const e = error as NodeJS.ErrnoException & { code?: unknown; killed?: boolean; signal?: string | null };
        if (e.code === "ENOENT" && !pathExists(this.gitPath)) {
          reject(new GitError("E_GIT_UNSUPPORTED", `Git is not installed at ${this.gitPath}`));
          return;
        }
        if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ code: 0, stdout: "", stderr: errText, timedOut: false, bytes: bytes.subarray(0, maxBuffer), truncated: true });
          return;
        }
        const timedOut = e.killed === true && e.signal === "SIGTERM";
        resolve({ code: typeof e.code === "number" ? e.code : null, stdout: "", stderr: errText, timedOut, bytes, truncated: false, ...spawnErrorOf(e) });
      });
    });
  }

  #failed(what: string, run: GitRun): GitError {
    const how = run.timedOut ? "timed out" : run.spawnError !== undefined ? `could not start (${run.spawnError})` : `exited ${String(run.code)}`;
    return new GitError("E_GIT_FAILED", `git ${what} ${how}`, {
      exit_code: run.code,
      error_class: run.timedOut ? "timeout" : run.spawnError !== undefined ? "spawn" : "exit",
      ...(run.spawnError === undefined ? {} : { spawn_error: run.spawnError }),
      stderr: run.stderr,
    });
  }

  // ---------------------------------------------------------------- version (section 4.2)

  async version(): Promise<GitVersion> {
    if (this.#version !== null) return this.#version;
    let text = "";
    try {
      const run = await this.run(["version"], { cwd: "/", read: true });
      text = run.code === 0 ? run.stdout.trim() : "";
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
    }
    const version = parseGitVersion(text);
    this.#version = { text, version, supported: versionSupported(version) };
    return this.#version;
  }

  /** M9-C14: workspace operations refuse with E_GIT_UNSUPPORTED on a missing or old Git. */
  async requireSupported(): Promise<void> {
    const v = await this.version();
    if (!v.supported) {
      throw new GitError("E_GIT_UNSUPPORTED", v.text === "" ? `no working Git at ${this.gitPath}` : `${v.text} is older than ${MIN_GIT.join(".")}`, { git_version: v.text || null, minimum: MIN_GIT.join(".") });
    }
  }

  // ---------------------------------------------------------------- reads (section 4.3)

  async repoInfo(path: string): Promise<RepoInfo> {
    assertAbsolute(path, "path");
    await this.requireSupported();
    if (!pathExists(path)) throw new GitError("E_REPO_UNSUPPORTED", "the path does not exist", { path });
    const bare = await this.run(["rev-parse", "--is-bare-repository"], { cwd: path, read: true });
    if (bare.code !== 0) throw new GitError("E_REPO_UNSUPPORTED", "the path is not a Git repository", { path });
    if (bare.stdout.trim() === "true") throw new GitError("E_REPO_UNSUPPORTED", "bare repositories are not supported in Phase 1", { path });
    const dirs = await this.run(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-dir"], { cwd: path, read: true });
    if (dirs.code !== 0) throw new GitError("E_REPO_UNSUPPORTED", "the path is not inside a work tree", { path });
    const [toplevel, commonDir, gitDir] = dirs.stdout.split("\n");
    if (!toplevel || !commonDir || !gitDir) throw this.#failed("rev-parse", dirs);
    const head = await this.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: path, read: true });
    return { toplevel: nativePath(toplevel), commonDir: nativePath(commonDir), gitDir: nativePath(gitDir), head: head.code === 0 ? head.stdout.trim() : null };
  }

  /** The admin directory and common directory Git reports at a worktree path (section 2: always asked, never derived). */
  async gitDirs(path: string): Promise<{ gitDir: string; commonDir: string } | null> {
    assertAbsolute(path, "path");
    const run = await this.run(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], { cwd: path, read: true });
    if (run.code !== 0) return null;
    const [gitDir, commonDir] = run.stdout.split("\n");
    return gitDir && commonDir ? { gitDir: nativePath(gitDir), commonDir: nativePath(commonDir) } : null;
  }

  /** The normalized key of the repository's `origin` remote (origin-url.ts); null without one, and on any failure. */
  async originKey(cwd: string): Promise<string | null> {
    const run = await this.run(["config", "--get", "remote.origin.url"], { cwd, read: true }).catch(() => null);
    return run === null || run.code !== 0 ? null : normalizeOriginUrl(run.stdout);
  }

  async worktreeList(commonDir: string): Promise<WorktreeEntry[]> {
    assertAbsolute(commonDir, "common_dir");
    const run = await this.run(["worktree", "list", "--porcelain", "-z"], { cwd: commonDir, read: true });
    if (run.code !== 0) throw this.#failed("worktree list", run);
    // Git prints forward slashes on every system; callers compare against Node's spelling.
    return parseWorktreeList(run.stdout).map((w) => ({ ...w, path: nativePath(w.path) }));
  }

  /** Null when the ref does not resolve to a commit. */
  async refOid(cwd: string, ref: string): Promise<string | null> {
    assertNotOption(ref, "ref");
    const run = await this.run(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, read: true });
    if (run.code === 0) return run.stdout.trim();
    if (run.code === 1 && !run.timedOut) return null;
    throw this.#failed("rev-parse", run);
  }

  async isIgnored(cwd: string, relative: string): Promise<boolean> {
    assertNotOption(relative, "path");
    const run = await this.run(["check-ignore", "-q", "--", relative], { cwd, read: true });
    if (run.code === 0) return true;
    if (run.code === 1) return false;
    throw this.#failed("check-ignore", run);
  }

  async checkRefFormat(branch: string): Promise<boolean> {
    assertNotOption(branch, "branch");
    const run = await this.run(["check-ref-format", "--branch", branch], { cwd: "/", read: true });
    return run.code === 0;
  }

  async status(path: string): Promise<StatusSummary> {
    assertAbsolute(path, "path");
    const run = await this.run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--branch"], { cwd: path, read: true });
    if (run.code !== 0) throw this.#failed("status", run);
    return parseStatusV2(run.stdout);
  }

  async aheadBehind(cwd: string, oid: string, ref: string): Promise<{ ahead: number; behind: number }> {
    assertOid(oid, "oid");
    assertNotOption(ref, "ref");
    const run = await this.run(["rev-list", "--left-right", "--count", `${oid}...${ref}`], { cwd, read: true });
    if (run.code !== 0) throw this.#failed("rev-list", run);
    const [ahead, behind] = run.stdout.trim().split(/\s+/).map(Number);
    return { ahead: ahead ?? 0, behind: behind ?? 0 };
  }

  async isMerged(cwd: string, oid: string, ref: string): Promise<boolean> {
    assertOid(oid, "oid");
    assertNotOption(ref, "ref");
    const run = await this.run(["merge-base", "--is-ancestor", oid, ref], { cwd, read: true });
    if (run.code === 0) return true;
    if (run.code === 1) return false;
    throw this.#failed("merge-base", run);
  }

  // ---------------------------------------------------------------- lock backoff (section 4.1 rule 6)

  /**
   * Runs `attempt` while none of `locks` exists. A lock present before the call, or found after
   * a failed call, is waited out with backoff from 100 ms; past 5 s the result is E_GIT_LOCKED.
   * The lock file is never touched.
   */
  async withLocks<T>(locks: string[], attempt: () => Promise<{ ok: true; value: T } | { ok: false; error: GitError }>): Promise<T> {
    const deadline = this.#now() + LOCK_BACKOFF.totalMs;
    let wait: number = LOCK_BACKOFF.firstMs;
    for (;;) {
      const held = locks.filter((lock) => existsSync(lock));
      if (held.length === 0) {
        const result = await attempt();
        if (result.ok) return result.value;
        if (!locks.some((lock) => existsSync(lock))) throw result.error;
      }
      const left = deadline - this.#now();
      if (left <= 0) {
        throw new GitError("E_GIT_LOCKED", "a Git lock file persisted past the 5 s backoff", { locks: locks.filter((lock) => existsSync(lock)) });
      }
      await this.#sleep(Math.min(wait, left));
      wait *= 2;
    }
  }

  // ---------------------------------------------------------------- mutations (section 4.3)

  /**
   * `worktree add -b <branch> <path> <baseOid>`. Preflight: the path and the branch are both
   * absent; `-b` would refuse an existing branch anyway, and `-B` and `--force` are never used.
   */
  async worktreeAdd(repo: { primary: string; commonDir: string }, path: string, branch: string, baseOid: string): Promise<void> {
    assertAbsolute(path, "path");
    assertNotOption(branch, "branch");
    assertOid(baseOid, "base_oid");
    await this.requireSupported();
    if (!(await this.checkRefFormat(branch))) throw new GitError("E_INVALID_ARGUMENT", "the branch name fails check-ref-format", { branch });
    if (pathExists(path)) throw new GitError("E_PATH_OCCUPIED", "something already exists at the planned worktree path", { path });
    if ((await this.refOid(repo.primary, `refs/heads/${branch}`)) !== null) throw new GitError("E_BRANCH_EXISTS", "the planned branch already exists", { branch });
    const locks = [join(repo.commonDir, "refs", "heads", `${branch}.lock`), join(repo.commonDir, "packed-refs.lock")];
    await this.withLocks(locks, async () => {
      const run = await this.run(["worktree", "add", "-b", branch, path, baseOid], { cwd: repo.primary, read: false, timeoutMs: this.#timeouts.worktreeAdd });
      return run.code === 0 ? { ok: true as const, value: undefined } : { ok: false as const, error: this.#failed("worktree add", run) };
    });
  }

  /**
   * `update-ref -d refs/heads/<branch> <oid>`, compare-and-swap. Git does not check whether a
   * worktree has the branch checked out (section 4.3), so this does: E_INVALID_ARGUMENT if one does.
   */
  async deleteBranch(repo: { primary: string; commonDir: string }, branch: string, oid: string): Promise<void> {
    assertNotOption(branch, "branch");
    assertOid(oid, "oid");
    const ref = `refs/heads/${branch}`;
    const checkedOut = (await this.worktreeList(repo.commonDir)).find((w) => w.branch === ref);
    if (checkedOut) throw new GitError("E_INVALID_ARGUMENT", "a worktree has the branch checked out", { branch, path: checkedOut.path });
    const locks = [join(repo.commonDir, "refs", "heads", `${branch}.lock`), join(repo.commonDir, "packed-refs.lock")];
    await this.withLocks(locks, async () => {
      const run = await this.run(["update-ref", "-d", ref, oid], { cwd: repo.primary, read: false });
      return run.code === 0 ? { ok: true as const, value: undefined } : { ok: false as const, error: this.#failed("update-ref -d", run) };
    });
  }

  /** `checkout --detach` at the same commit: no file changes, even when dirty. Waits out the worktree's index.lock. */
  async detach(path: string): Promise<void> {
    assertAbsolute(path, "path");
    const dirs = (await this.gitDirs(path)) ?? (() => {
      throw new GitError("E_REPO_UNSUPPORTED", "the path is not a worktree", { path });
    })();
    await this.withLocks([join(dirs.gitDir, "index.lock"), join(dirs.gitDir, "HEAD.lock")], async () => {
      const run = await this.run(["checkout", "--detach"], { cwd: path, read: false });
      return run.code === 0 ? { ok: true as const, value: undefined } : { ok: false as const, error: this.#failed("checkout --detach", run) };
    });
  }

  // ---------------------------------------------------------------- cleanup ops (sections 4.3, 6.3, 6.4)

  /**
   * HEAD and a hash of the dirty state, by reads only (GIT_OPTIONAL_LOCKS=0). The hash covers
   * every status entry and the current bytes of each changed or untracked path, so a second edit
   * to an already-modified file changes it. Branch-name headers are left out: the cleanup
   * `detach` step changes them without touching content, and recovery compares across it.
   */
  async fingerprint(path: string): Promise<Fingerprint> {
    assertAbsolute(path, "path");
    const run = await this.run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--branch"], { cwd: path, read: true });
    if (run.code !== 0) throw this.#failed("status", run);
    const summary = parseStatusV2(run.stdout);
    const hash = createHash("sha256");
    for (const field of run.stdout.split("\0")) {
      if (field === "" || (field.startsWith("# ") && !field.startsWith("# branch.oid "))) continue;
      hash.update(field).update("\0");
    }
    for (const rel of summary.paths) {
      const full = join(path, rel);
      let content: string;
      try {
        const stat = lstatSync(full);
        content = stat.isSymbolicLink() ? `link:${readlinkSync(full)}` : stat.isFile() ? `file:${createHash("sha256").update(readFileSync(full)).digest("hex")}` : "other";
      } catch {
        content = "absent";
      }
      hash.update(rel).update("\0").update(content).update("\0");
    }
    const dirty = { staged: summary.staged, unstaged: summary.unstaged, untracked: summary.untracked, conflicted: summary.conflicted };
    return { head: summary.oid, dirty, clean: summary.paths.length === 0, hash: hash.digest("hex") };
  }

  /**
   * Section 4.3 `snapshot`: copy the worktree's index to a temp file, `add -A` and `write-tree`
   * against the copy, then `commit-tree <tree> -p HEAD` under the fixed archive identity. Captures
   * tracked edits and untracked, non-ignored files; the worktree and its index are never touched.
   */
  async snapshot(path: string, message: string): Promise<{ oid: string; tree: string; parent: string }> {
    assertAbsolute(path, "path");
    const dirs = await this.gitDirs(path);
    if (dirs === null) throw new GitError("E_REPO_UNSUPPORTED", "the path is not a worktree", { path });
    const parent = await this.refOid(path, "HEAD");
    if (parent === null) throw new GitError("E_INVALID_ARGUMENT", "the worktree has no HEAD commit to archive on", { path });
    const scratchDir = mkdtempSync(join(tmpdir(), "kairos-snapshot-"));
    const index = join(scratchDir, "index");
    try {
      const real = join(dirs.gitDir, "index");
      if (existsSync(real)) copyFileSync(real, index);
      const env = { GIT_INDEX_FILE: index };
      const add = await this.run(["add", "-A"], { cwd: path, read: false, env });
      if (add.code !== 0) throw this.#failed("add -A", add);
      const tree = await this.run(["write-tree"], { cwd: path, read: false, env });
      if (tree.code !== 0) throw this.#failed("write-tree", tree);
      const treeOid = tree.stdout.trim();
      const commit = await this.run(["commit-tree", treeOid, "-p", parent, "-m", message], { cwd: path, read: false, env: { ...env, ...ARCHIVE_IDENTITY } });
      if (commit.code !== 0) throw this.#failed("commit-tree", commit);
      return { oid: commit.stdout.trim(), tree: treeOid, parent };
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }

  /**
   * `update-ref <ref> <new> <old>`: compare-and-swap. `old` ZERO_OID means create-only. A preflight
   * read classifies a moved ref before Git runs (`error_class: "ref_moved"`), since stderr is
   * never parsed; a race after the preflight is the same class, from Git's own refusal.
   */
  async updateRef(repo: { primary: string; commonDir: string }, ref: string, newOid: string, oldOid: string): Promise<void> {
    assertNotOption(ref, "ref");
    assertOid(newOid, "new_oid");
    assertOid(oldOid, "old_oid");
    if (!ref.startsWith("refs/")) throw new GitError("E_INVALID_ARGUMENT", "ref must be fully qualified", { ref });
    const format = await this.run(["check-ref-format", ref], { cwd: "/", read: true });
    if (format.code !== 0) throw new GitError("E_INVALID_ARGUMENT", "the ref name fails check-ref-format", { ref });
    const current = (await this.refOid(repo.primary, ref)) ?? ZERO_OID;
    const moved = (seen: string) => new GitError("E_GIT_FAILED", `${ref} is not at the expected commit`, { error_class: "ref_moved", ref, expected: oldOid, found: seen === ZERO_OID ? null : seen });
    if (current !== oldOid) throw moved(current);
    const locks = [join(repo.commonDir, `${ref}.lock`), join(repo.commonDir, "packed-refs.lock")];
    await this.withLocks(locks, async () => {
      const run = await this.run(["update-ref", "-m", "kairos cleanup", ref, newOid, oldOid], { cwd: repo.primary, read: false });
      if (run.code === 0) return { ok: true as const, value: undefined };
      const now = (await this.refOid(repo.primary, ref)) ?? ZERO_OID;
      return { ok: false as const, error: now !== oldOid ? moved(now) : this.#failed("update-ref", run) };
    });
  }

  /** Section 4.3 `createRef`: `update-ref <ref> <oid> <zero-oid>`, create-only. */
  createRef(repo: { primary: string; commonDir: string }, ref: string, oid: string): Promise<void> {
    return this.updateRef(repo, ref, oid, ZERO_OID);
  }

  /**
   * Whether `git worktree move` would refuse for submodules: a gitlink in the index, or a modules
   * directory. `dirs` is the caller's `gitDirs(path)` when it already has it.
   */
  async hasSubmodules(path: string, dirs?: { gitDir: string; commonDir: string } | null): Promise<boolean> {
    assertAbsolute(path, "path");
    if (dirs === undefined) dirs = await this.gitDirs(path);
    if (dirs !== null && existsSync(join(dirs.gitDir, "modules"))) return true;
    const run = await this.run(["ls-files", "--stage", "-z"], { cwd: path, read: true });
    if (run.code !== 0) throw this.#failed("ls-files", run);
    return run.stdout.split("\0").some((entry) => entry.startsWith("160000 "));
  }

  /**
   * `worktree move <from> <to>`. Preflight: `from` is a registered, unlocked worktree and `to` is
   * absent; the parent of `to` is created. Works on a dirty worktree (tested on 2.50.1).
   */
  async worktreeMove(repo: { primary: string; commonDir: string }, from: string, to: string): Promise<void> {
    assertAbsolute(from, "from");
    assertAbsolute(to, "to");
    const entry = (await this.worktreeList(repo.commonDir)).find((w) => samePath(w.path, from));
    if (entry === undefined) throw new GitError("E_INVALID_ARGUMENT", "the source is not a registered worktree", { path: from });
    if (entry.locked) throw new GitError("E_INVALID_ARGUMENT", "the worktree is locked", { path: from });
    if (pathExists(to)) throw new GitError("E_PATH_OCCUPIED", "something already exists at the destination", { path: to });
    mkdirSync(dirname(to), { recursive: true });
    const run = await this.run(["worktree", "move", from, to], { cwd: repo.primary, read: false });
    if (run.code !== 0) throw this.#failed("worktree move", run);
  }

  /** Section 4.3 `worktreeRemove`, purge only: `worktree remove --force <path>`, then `worktree prune`. */
  async worktreeRemove(repo: { primary: string; commonDir: string }, path: string): Promise<void> {
    assertAbsolute(path, "path");
    const entry = (await this.worktreeList(repo.commonDir)).find((w) => samePath(w.path, path));
    if (entry === undefined) throw new GitError("E_INVALID_ARGUMENT", "the path is not a registered worktree", { path });
    if (entry.locked) throw new GitError("E_INVALID_ARGUMENT", "the worktree is locked", { path });
    if (path === repo.primary) throw new GitError("E_INVALID_ARGUMENT", "the primary checkout is never removed", { path });
    const run = await this.run(["worktree", "remove", "--force", path], { cwd: repo.primary, read: false });
    if (run.code !== 0) throw this.#failed("worktree remove", run);
    const prune = await this.run(["worktree", "prune"], { cwd: repo.primary, read: false });
    if (prune.code !== 0) throw this.#failed("worktree prune", prune);
  }

  /** `worktree prune`: forgets worktrees whose folder is gone, such as one just moved to the Mac Trash (KAI-317). */
  async worktreePrune(repo: { primary: string }): Promise<void> {
    const run = await this.run(["worktree", "prune"], { cwd: repo.primary, read: false });
    if (run.code !== 0) throw this.#failed("worktree prune", run);
  }

  /**
   * KAI-317: brings a removed worktree back at `path` on `branch` (created at `oid` when it is gone;
   * null: detached at `oid`), then lays the files of `snapshot` (an archive of uncommitted work) over it, unstaged.
   */
  async worktreeRestore(repo: { primary: string; commonDir: string }, path: string, branch: string | null, oid: string, snapshot: string | null): Promise<void> {
    if (branch !== null && (await this.refOid(repo.primary, `refs/heads/${branch}`)) === null) await this.worktreeAdd(repo, path, branch, oid);
    else {
      assertAbsolute(path, "path");
      assertOid(oid, "oid");
      if (branch !== null) assertNotOption(branch, "branch");
      if (pathExists(path)) throw new GitError("E_PATH_OCCUPIED", "something already exists at the worktree path", { path });
      const run = await this.run(branch === null ? ["worktree", "add", "--detach", path, oid] : ["worktree", "add", path, branch], { cwd: repo.primary, read: false, timeoutMs: this.#timeouts.worktreeAdd });
      if (run.code !== 0) throw this.#failed("worktree add", run);
    }
    if (snapshot === null) return;
    assertOid(snapshot, "snapshot");
    // The snapshot's tree becomes the files, then the index returns to HEAD, so its changes read as uncommitted.
    for (const args of [["read-tree", "-u", "--reset", snapshot], ["reset", "-q", "--mixed", "HEAD"]]) {
      const run = await this.run(args, { cwd: path, read: false });
      if (run.code !== 0) throw this.#failed(args[0]!, run);
    }
  }

  /** The ignored folders of a worktree, outermost first, relative to it (KAI-317: build output is not worth trashing). */
  async ignoredDirs(path: string): Promise<string[]> {
    const run = await this.run(["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"], { cwd: path, read: true });
    if (run.code !== 0) throw this.#failed("ls-files", run);
    return run.stdout.split("\0").filter((entry) => entry.endsWith("/")).map((entry) => entry.slice(0, -1));
  }

  /**
   * Whether every change on `oid` already exists in one of `targets` (plan.md, 2026-11-26): an
   * ancestor; rebased or cherry-picked commits (every `git cherry` line `-`); or a squash merge
   * (`merge-tree --write-tree` of target and oid gives the target's own tree). Focus Queue's
   * TaskWorktreeManager.isIntegrated. A target that does not resolve is skipped. `merge-tree
   * --write-tree` needs Git 2.38; on an older Git that check fails and the branch reads as
   * unintegrated, which errs toward keeping work. It writes only unreachable objects, never a ref.
   */
  async isIntegrated(cwd: string, oid: string, targets: readonly string[]): Promise<Integration> {
    assertOid(oid, "oid");
    for (const target of targets) {
      assertNotOption(target, "target");
      const targetOid = await this.refOid(cwd, target);
      if (targetOid === null) continue;
      if (await this.isMerged(cwd, oid, targetOid)) return { integrated: true, via: "ancestor", target };
      const cherry = await this.run(["cherry", targetOid, oid], { cwd, read: true, timeoutMs: this.#timeouts.mutation });
      const lines = cherry.stdout.split("\n").filter((line) => line !== "");
      if (cherry.code === 0 && lines.length > 0 && lines.every((line) => line.startsWith("-"))) return { integrated: true, via: "cherry", target };
      const merged = await this.run(["merge-tree", "--write-tree", "--no-messages", targetOid, oid], { cwd, read: true, timeoutMs: this.#timeouts.mutation });
      const tree = merged.code === 0 ? merged.stdout.split("\n")[0]?.trim() : undefined;
      if (tree !== undefined && tree !== "") {
        const targetTree = await this.run(["rev-parse", "--verify", "--quiet", `${targetOid}^{tree}`], { cwd, read: true });
        if (targetTree.code === 0 && targetTree.stdout.trim() === tree) return { integrated: true, via: "merge-tree", target };
      }
    }
    return { integrated: false, via: null, target: null };
  }
}

/** The OS's real path, compared byte for byte (section 3.2, O1). Null when the path is gone. */
export function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}
