// KAI-306 (M12 section 13): which agent CLIs a cluster node has and whether each is signed in, and the
// CLI's own login there over a terminal. The status scripts and the rules are the Mac's
// (@kairos/domain/provider-accounts). On the node each script's output is cut down to a few fixed
// fragments (MARKS) before anything is sent back, so an account name, a token or a login code never
// leaves it. Nothing here writes on the node, and the login's screen goes to the user's terminal only.
import { ACCOUNT_CLI, ACCOUNT_LABEL, NODE_ACCOUNT_PROVIDERS, NODE_LOGIN, accountState, antigravityLogin, statusScript, type NodeAccount, type NodeAccountProvider } from "@kairos/domain/provider-accounts";
import type { Runner } from "../runner.js";
import { quoteWord, shLine } from "./jobs.js";
import { SSH, runOnNode, sshCommand } from "./ssh.js";
import { sshFailure } from "./status.js";

/** Longest one CLI's status check may take: the Mac's STATUS_TIMEOUT (accounts.rs). */
const STATUS_LIMIT_S = 20;
const VERSION_LIMIT_S = 5;
/** Every CLI is checked at once, so this is one check, one version and a slow connection. */
export const ACCOUNTS_TIMEOUT_MS = 29_000;

/**
 * Runs `$1`, a script, in the account's login shell, so its profile sets PATH, then in /bin/sh with the
 * other arguments. A shell that is neither zsh nor bash is skipped, as on the Mac.
 */
const IN_LOGIN_SHELL = `
s=$1; shift
case \${SHELL##*/} in zsh|bash) exec "$SHELL" -lic 'exec /bin/sh -c "$@"' kairos "$s" kairos "$@";; esac
exec /bin/sh -c "$s" kairos "$@"
`;

/**
 * A plain ssh command gets neither the folders CLI installers use nor the web proxy that a node's job
 * queue sets. $1: the proxy from `kairos node configure --proxy`, or empty; the profile's own one wins.
 */
const ENVIRONMENT = `
for d in "$HOME/.local/bin" "$HOME/.kimi-code/bin" /opt/homebrew/bin /usr/local/bin; do
  case ":$PATH:" in *":$d:"*) ;; *) PATH=$PATH:$d;; esac
done
AGY_CLI_DISABLE_AUTO_UPDATE=true DISABLE_AUTOUPDATER=1
export PATH AGY_CLI_DISABLE_AUTO_UPDATE DISABLE_AUTOUPDATER
if [ -n "$1" ] && [ -z "\${HTTPS_PROXY:-}\${https_proxy:-}" ]; then
  HTTP_PROXY=$1 HTTPS_PROXY=$1 http_proxy=$1 https_proxy=$1 NO_PROXY=\${NO_PROXY:-localhost,127.0.0.1}
  no_proxy=$NO_PROXY
  export HTTP_PROXY HTTPS_PROXY http_proxy https_proxy NO_PROXY no_proxy
fi
shift
`;

/** The only text a status check may send back. An extended regular expression for grep and for JavaScript. */
const MARKS = `"loggedIn" *: *(true|false)|not logged in|logged in|source=oauth|type=kimi|kairos-[a-z]+-auth=[a-z]+`;

/**
 * $1 proxy, then for each provider its name, its CLI and its status script. For each it prints
 * `kairos-mark <provider> <fragment>` lines and one `kairos-account <provider> <exit> <why> <version>`.
 * perl keeps the time limits (macOS has no timeout(1)) and ends a check with everything it started, also
 * when the CLI itself is done: a helper it left behind would hold its output open past the limit.
 */
const ACCOUNTS = `${ENVIRONMENT}
limit() {
  if command -v perl >/dev/null 2>&1; then
    perl -e 'my $s=shift; my $p=fork; defined $p or exit 125; if(!$p){setpgrp(0,0); exec @ARGV; exit 127} $SIG{ALRM}=sub{kill "KILL",-$p; waitpid $p,0; exit 124}; alarm $s; waitpid $p,0; my $r=$?; alarm 0; kill "KILL",-$p; exit($r & 127 ? 128+($r & 127) : $r>>8)' "$@"
  else shift; "$@"; fi
}
check() {
  out=$(limit ${STATUS_LIMIT_S} /bin/sh -c "$3" </dev/null 2>&1); rc=$?
  why=- v=
  if [ $rc -ne 0 ]; then
    if printf '%s\\n' "$out" | grep -Eqi 'key(ring|chain)[a-z ]* locked'; then why=locked
    elif printf '%s\\n' "$out" | grep -Eqi 'no such host|could not resolve|connection refused|network is unreachable|no route to host|i/o timeout|proxyconnect'; then why=offline; fi
  fi
  [ $rc -eq 127 ] || v=$(limit ${VERSION_LIMIT_S} "$2" --version </dev/null 2>/dev/null | grep -Eo '[0-9]+\\.[0-9]+(\\.[0-9]+)*' | head -n 1)
  m=$(printf '%s\\n' "$out" | grep -Eoi ${quoteWord(MARKS)} | head -n 20 | sed "s/^/kairos-mark $1 /")
  printf '%s\\nkairos-account %s %s %s %s\\n' "$m" "$1" "$rc" "$why" "\${v:--}"
}
while [ $# -ge 3 ]; do check "$1" "$2" "$3" & shift 3; done
wait
exit 0
`;

const REACHED = "kairos-accounts";
/** Says the node was reached before the profile runs, so a slow profile does not read as an unreachable node. */
export const accountsCommand = (providers: readonly NodeAccountProvider[], proxy?: string): string =>
  shLine(`echo ${REACHED}\n${IN_LOGIN_SHELL}`, [ACCOUNTS, proxy ?? "", ...providers.flatMap((p) => [p, ACCOUNT_CLI[p], statusScript(p)])]);

const WHOLE_MARK = new RegExp(`^(?:${MARKS})$`, "i");
/** A CLI saying that nobody is signed in. */
const SAID_SIGNED_OUT = /^(?:not logged in|"loggedIn" *: *false)$/i;
const NO_ANSWER = "Its status check did not finish in time";

/** Each provider's state from ACCOUNTS's lines. Any other line is ignored, whatever it says. */
export function parseAccounts(node: string, providers: readonly NodeAccountProvider[], stdout: string): NodeAccount[] {
  const lines = stdout.split("\n");
  return providers.map((provider): NodeAccount => {
    const end = lines.map((line) => /^kairos-account ([a-z]+) (\d{1,3}) (-|locked|offline) (-|\d+(?:\.\d+){1,5})$/.exec(line)).find((m) => m?.[1] === provider);
    if (end === undefined || end === null) return { provider, state: "unknown", reason: NO_ANSWER, version: null };
    const prefix = `kairos-mark ${provider} `;
    const marks = lines.filter((line) => line.startsWith(prefix)).map((line) => line.slice(prefix.length)).filter((mark) => WHOLE_MARK.test(mark));
    const exitCode = Number(end[2]);
    const version = end[4] === "-" ? null : end[4]!.slice(0, 32);
    const found = accountState(provider, { exitCode, stdout: marks.join("\n"), stderr: "", timedOut: exitCode === 124 });
    if (found.kind === "not-installed") return { provider, state: "not_installed", reason: null, version: null };
    if (found.kind === "signed-in") return { provider, state: "signed_in", reason: null, version };
    // A check that failed is "signed out" only when the CLI said so. The Codex rule takes any other failure
    // for that too, which would tell someone with a locked keychain there to sign in again.
    const said = exitCode === 0 || marks.some((mark) => SAID_SIGNED_OUT.test(mark));
    if (found.kind === "signed-out" && said) return { provider, state: found.setup === true ? "setup_unfinished" : "signed_out", reason: null, version };
    // The rules' own reason quotes the CLI's output on the Mac; here it is one of these sentences.
    const reason = exitCode === 124 ? NO_ANSWER
      : end[3] === "locked" ? `The keychain on ${node} is locked, so the CLI could not read its sign-in over SSH`
      : end[3] === "offline" ? `The CLI could not reach the internet from ${node}`
      : found.kind === "unverified" ? "Its status check gave no clear answer"
      : `Its status check failed (exit ${exitCode})`;
    return { provider, state: "unknown", reason, version };
  });
}

export type NodeAccountsRead = { accounts: NodeAccount[]; failure: string | null };
export type NodeAccountsOptions = { providers?: readonly NodeAccountProvider[]; proxy?: string | undefined; home?: string; timeoutMs?: number };

/** One SSH call: each CLI's state on the node, or why the node did not answer. */
export async function readNodeAccounts(runner: Runner, node: string, options: NodeAccountsOptions = {}): Promise<NodeAccountsRead> {
  const providers = options.providers ?? NODE_ACCOUNT_PROVIDERS;
  const result = await runOnNode(runner, node, accountsCommand(providers, options.proxy), { timeoutMs: options.timeoutMs ?? ACCOUNTS_TIMEOUT_MS, ...(options.home === undefined ? {} : { home: options.home }) });
  if (!result.stdout.split("\n").includes(REACHED)) {
    return { accounts: [], failure: result.unreachable ? sshFailure(node, result) : "Your account there gives no shell" };
  }
  return { accounts: parseAccounts(node, providers, result.stdout), failure: null };
}

// ---- signing in

/**
 * $1 proxy, $2 node. Built from fixed text only; the node's name is always an argument. Whoever runs the
 * node can read what is stored there, so the window says so before the login starts.
 */
function loginScript(provider: NodeAccountProvider): string {
  const { args, host, how } = NODE_LOGIN[provider];
  const [cli, label] = [ACCOUNT_CLI[provider], ACCOUNT_LABEL[provider]];
  const done = `Signed in to ${label}.`;
  const login = provider === "antigravity"
    ? antigravityLogin()
      .replace("@INTRO@", `${how} Personal accounts (free, Google AI Pro or Ultra) work.`)
      .replace("@LOGIN@", args)
      .replace("@RETRY@", "Start this sign-in again to finish it.")
      .replace("@DONE@", done)
      .replace("@REPORT@", "")
    : `printf '%s\\n' ${quoteWord(how)}
command ${cli} ${args}; rc=$?
if [ "$rc" -eq 0 ]; then printf '\\n%s\\n' ${quoteWord(done)}
else printf '\\n%s\\n' "Sign-in to ${label} did not finish (exit $rc)."; fi; exit $rc`;
  return `${ENVIRONMENT}
node=$1
printf '%s\\n' "Signing in to ${label} on $node, not on this computer. The sign-in is stored on $node. Whoever administers that computer could use it."
command -v ${cli} >/dev/null 2>&1 || { printf '%s\\n' "The ${cli} CLI is not installed on $node."; exit 127; }
if command -v curl >/dev/null 2>&1 && ! curl -s -o /dev/null --max-time 15 https://${host}/; then
  printf '%s\\n' "$node cannot reach ${host}, so this sign-in would fail. If that computer uses a web proxy, press Ctrl-C and run: kairos node configure $node --proxy http://<host>:<port>" 'Press Return to try anyway.'; read _
fi
${login}
`;
}

/** The local argv of one login: the CLI's own, in a terminal on the node with a connection of its own. */
export function nodeSignInArgv(node: string, provider: NodeAccountProvider, options: { proxy?: string | undefined } = {}): string[] {
  return [SSH, ...sshCommand(node, shLine(IN_LOGIN_SHELL, [loginScript(provider), options.proxy ?? "", node]), { shared: false, tty: true })];
}
