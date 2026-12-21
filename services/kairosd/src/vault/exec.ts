// KAI-298 `vault.exec`: a subprocess inside kairosd with vault values in its environment, so the
// agent that asked never holds them. The guard refuses obvious dump commands (env, printenv, echo
// of a variable, process.env, ...); it is a tripwire, not a sandbox: what a command prints is
// scrubbed (scrub.ts) before it is answered. The environment starts clean: never kairosd's own
// tokens or socket, only PATH, HOME, USER, TMPDIR, TERM, LANG, LC_ALL, SHELL, plus the entries.
import { spawn } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";

/** Programs whose job is to print or copy their input or environment. */
export const BLOCKED_PROGRAMS: ReadonlySet<string> = new Set([
  "env", "printenv", "export", "set", "declare", "typeset", "echo", "printf",
  "pbcopy", "xclip", "xsel", "base64", "xxd", "hexdump", "od", "strings",
]);

/** Shell-text patterns that print the environment or a variable. */
export const BLOCKED_SHELL_PATTERNS: readonly RegExp[] = [
  /printenv/,
  /\benv\b/,
  /echo\s+.*\$/,
  /printf\s+.*\$/,
  /process\.env/,
  /os\.environ/,
  /ENV\[/,
];

/** Interpreter code patterns that read the environment wholesale. */
const BLOCKED_CODE_PATTERNS: readonly RegExp[] = [/process\.env/, /os\.environ/, /ENV\[/, /\bgetenv\b/, /System\.getenv/, /\$ENV\{/, /Deno\.env/, /Bun\.env/];

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh"]);
const INTERPRETERS = /^(?:node|nodejs|deno|bun|python[0-9.]*|ruby|perl|php|osascript|lua|Rscript|pwsh)$/;
/** Words a shell command may start with before the program it runs. */
const PREFIX_WORDS = new Set(["sudo", "command", "exec", "builtin", "nohup", "time", "nice", "xargs", "then", "do", "else", "if", "while", "until", "!", "{", "("]);

export type ExecCheck = { ok: true } | { ok: false; reason: string };

const baseName = (program: string): string => program.slice(program.lastIndexOf("/") + 1);

/** The first program word of each simple command in a shell line. */
function shellPrograms(script: string): string[] {
  const programs: string[] = [];
  for (const segment of script.split(/;|&&|\|\||\||&|\n|\$\(|`|\(|\)/)) {
    const words = segment.trim().split(/\s+/).filter((w) => w !== "");
    let i = 0;
    while (i < words.length && (PREFIX_WORDS.has(words[i]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!))) i += 1;
    if (i < words.length) programs.push(baseName(words[i]!.replace(/^["']|["']$/g, "")));
  }
  return programs;
}

function checkShellText(script: string): ExecCheck {
  for (const program of shellPrograms(script)) {
    if (BLOCKED_PROGRAMS.has(program)) return { ok: false, reason: `"${program}" prints or copies values and is not allowed in vault.exec` };
  }
  for (const pattern of BLOCKED_SHELL_PATTERNS) {
    if (pattern.test(script)) return { ok: false, reason: `the command matches the blocked pattern ${String(pattern)}` };
  }
  return { ok: true };
}

/** Refuses commands that would print injected values directly. */
export function checkExecCommand(input: { argv?: readonly string[]; shell_command?: string }): ExecCheck {
  if (input.shell_command !== undefined) return checkShellText(input.shell_command);
  const argv = input.argv ?? [];
  if (argv.length === 0) return { ok: false, reason: "argv is empty" };
  const program = baseName(argv[0]!);
  if (BLOCKED_PROGRAMS.has(program)) return { ok: false, reason: `"${program}" prints or copies values and is not allowed in vault.exec` };
  if (SHELLS.has(program)) {
    // sh -c '<script>' (also -lc, -ec, ...): the script is shell text.
    for (let i = 1; i < argv.length; i += 1) {
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(argv[i]!) && argv[i + 1] !== undefined) return checkShellText(argv[i + 1]!);
    }
    return { ok: true };
  }
  if (INTERPRETERS.test(program)) {
    const code = argv.slice(1).join(" ");
    for (const pattern of BLOCKED_CODE_PATTERNS) {
      if (pattern.test(code)) return { ok: false, reason: `the command matches the blocked pattern ${String(pattern)}` };
    }
  }
  return { ok: true };
}

const BASE_ENV_KEYS = ["PATH", "HOME", "USER", "TMPDIR", "TERM", "LANG", "LC_ALL", "SHELL"] as const;

/**
 * The PATH vault commands run with. kairosd under launchd has only /usr/bin:/bin:/usr/sbin:/sbin, so
 * the usual install folders come first.
 */
export function execPath(env: Record<string, string | undefined>): string {
  const home = env["HOME"];
  return [...new Set([
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(home ? [join(home, ".local", "bin"), join(home, ".bun", "bin"), join(home, ".cargo", "bin"), join(home, ".npm-global", "bin")] : []),
    ...(env["PATH"] ?? "").split(delimiter).filter((p) => isAbsolute(p)),
    "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ])].join(delimiter);
}

/** A clean environment: never KAIROS_* tokens or sockets, only the safe base keys. */
export function safeBaseEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of BASE_ENV_KEYS) {
    const value = env[key];
    if (typeof value === "string" && value !== "") out[key] = value;
  }
  out["PATH"] = execPath(env);
  out["TERM"] ??= "dumb";
  out["LANG"] ??= "en_US.UTF-8";
  return out;
}

/** A short, value-free description of a command for the audit log: the program and argument count. */
export function commandSummary(input: { argv?: readonly string[]; shell_command?: string }): string {
  if (input.shell_command !== undefined) {
    const programs = shellPrograms(input.shell_command).slice(0, 6);
    return `sh -c <${programs.join(" | ") || "script"}>`.slice(0, 512);
  }
  const argv = input.argv ?? [];
  const program = baseName(argv[0] ?? "");
  const sub = argv[1] !== undefined && /^[A-Za-z][A-Za-z0-9:_-]{0,40}$/.test(argv[1]) ? ` ${argv[1]}` : "";
  return `${program}${sub}${argv.length > 2 ? ` (+${argv.length - 2} args)` : ""}`.slice(0, 512);
}

export type ExecRun = {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  /** Bytes captured per stream; output past it is read and dropped. */
  captureBytes: number;
};

export type ExecOutcome = {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  stdout: Buffer;
  stderr: Buffer;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
};

/** Runs one subprocess with no stdin; kills its process group on timeout. */
export function runCaptured(run: ExecRun): Promise<ExecOutcome> {
  return new Promise((resolve, reject) => {
    const child = spawn(run.file, run.args, { cwd: run.cwd, env: run.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const capture = () => ({ chunks: [] as Buffer[], bytes: 0, truncated: false });
    const out = capture();
    const err = capture();
    const take = (sink: ReturnType<typeof capture>) => (chunk: Buffer) => {
      const room = run.captureBytes - sink.bytes;
      if (room <= 0) {
        sink.truncated = true;
        return;
      }
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (chunk.length > room) sink.truncated = true;
      sink.chunks.push(Buffer.from(piece));
      sink.bytes += piece.length;
    };
    child.stdout!.on("data", take(out));
    child.stderr!.on("data", take(err));
    let timedOut = false;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      setTimeout(() => kill("SIGKILL"), 2_000).unref();
    }, run.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        exit_code: code === null ? null : Math.max(-256, Math.min(256, code)),
        signal: signal ?? null,
        timed_out: timedOut,
        stdout: Buffer.concat(out.chunks),
        stderr: Buffer.concat(err.chunks),
        stdout_truncated: out.truncated,
        stderr_truncated: err.truncated,
      });
      for (const chunk of [...out.chunks, ...err.chunks]) chunk.fill(0);
    });
  });
}
