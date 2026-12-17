// M9 section 4.2, the Git child environment (D4-M9-4, NEW-M9-2). launchd starts kairosd with a
// minimal environment, so hooks, git-lfs, and SSH credential helpers would not resolve. Kairos
// captures an allowlist from the user's login shell and fills, never overrides, except PATH.
import { execFile } from "node:child_process";
import { delimiter } from "node:path";

/** The only variables ever captured. Anything else a profile exports is never read into Kairos. */
export const CAPTURE_ALLOWLIST = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "LC_CTYPE", "SSH_AUTH_SOCK", "GIT_SSH_COMMAND", "GNUPGHOME"] as const;
/** Stored in configuration: the allowlist minus SSH_AUTH_SOCK, which changes at every login. */
export const STORED_KEYS = CAPTURE_ALLOWLIST.filter((k) => k !== "SSH_AUTH_SOCK");
export const CAPTURE_TIMEOUT_MS = 10_000;

export type CapturedEnvironment = Partial<Record<(typeof STORED_KEYS)[number], string>>;

export type ShellRunner = (shell: string, args: string[], timeoutMs: number) => Promise<{ stdout: string; ok: boolean }>;

const defaultRunner: ShellRunner = (shell, args, timeoutMs) =>
  new Promise((resolve) => {
    execFile(shell, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", env: { HOME: process.env["HOME"] ?? "", USER: process.env["USER"] ?? "" } }, (error, stdout) => {
      resolve({ stdout: String(stdout ?? ""), ok: error === null });
    });
  });

/** Parses `env -0` output: NUL-separated `KEY=VALUE`, so values may hold newlines. */
export function parseEnvZ(output: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/**
 * Runs `$SHELL -l -c 'env -0'` once, with a 10 s timeout, and keeps only the allowlist. Returns
 * null when the shell failed or timed out; Git children then run with kairosd's own environment.
 */
export async function captureLoginEnvironment(shell: string, run: ShellRunner = defaultRunner): Promise<{ stored: CapturedEnvironment; sshAuthSock: string | null } | null> {
  const result = await run(shell, ["-l", "-c", "env -0"], CAPTURE_TIMEOUT_MS);
  if (!result.ok) return null;
  const all = parseEnvZ(result.stdout);
  const stored: CapturedEnvironment = {};
  for (const key of STORED_KEYS) {
    const value = all[key];
    if (value !== undefined) stored[key] = value;
  }
  return { stored, sshAuthSock: all["SSH_AUTH_SOCK"] ?? null };
}

function splitPath(value: string | undefined): string[] {
  return value === undefined || value === "" ? [] : value.split(delimiter);
}

/**
 * Section 4.2's two limits. A captured variable is used only when kairosd's own environment lacks
 * it. PATH is the exception: the captured PATH, followed by any kairosd entries it lacks.
 * `sshAuthSock` is the value re-read from the login shell at this kairosd start, never stored.
 */
export function gitChildEnvironment(own: Record<string, string | undefined>, captured: CapturedEnvironment, sshAuthSock: string | null): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(own)) {
    if (value !== undefined) env[key] = value;
  }
  for (const key of STORED_KEYS) {
    if (key === "PATH") continue;
    const value = captured[key];
    if (env[key] === undefined && value !== undefined) env[key] = value;
  }
  if (captured.PATH !== undefined) {
    const first = splitPath(captured.PATH);
    const rest = splitPath(own["PATH"]).filter((entry) => !first.includes(entry));
    env["PATH"] = [...first, ...rest].join(delimiter);
  }
  if (env["SSH_AUTH_SOCK"] === undefined && sshAuthSock !== null) env["SSH_AUTH_SOCK"] = sshAuthSock;
  return env;
}
