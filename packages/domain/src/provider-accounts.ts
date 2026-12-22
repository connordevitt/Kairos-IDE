// KAI-306: each agent CLI's sign-in, in one place for this Mac and for cluster nodes: the status scripts
// and the part of the login both share (provider-scripts.json, which the desktop's Rust host includes too),
// and the rules that decide what a status script's result means. No Node import: the renderer uses this.
//
// Every status script exits 127 when `command -v` finds no CLI. Why each one is as it is:
//
// copilot
//   KAI-148: Copilot 1.0.121 has no login-status command. Its credential sources, in its own order
//   (`copilot login --help`, `/logout` help): a COPILOT_GITHUB_TOKEN, GH_TOKEN or GITHUB_TOKEN
//   variable (a classic `ghp_` token is ignored by Copilot, so here too), a `copilot login` account
//   (listed under `loggedInUsers` in `$COPILOT_HOME/config.json` whether its token went to the
//   keychain or to that file; the keychain item's service is `copilot-cli`), then the GitHub CLI's
//   login. Each is checked for presence only: every command's output goes to /dev/null, grep only
//   answers yes or no, and the script prints one fixed marker, never a token or an account. Finding
//   a credential is not finding a Copilot plan; GitHub checks that when an agent starts.
//
// gemini
//   KAI-218: Gemini CLI 0.73.0 has no login-status command either. Its credential sources, read from
//   its bundle (getAuthTypeFromEnv, findEnvFile, Storage.getOAuthCredsPath, OAuthCredentialStorage):
//   Vertex AI (`GOOGLE_GENAI_USE_VERTEXAI=true`) or an API key (`GEMINI_API_KEY`, or `GOOGLE_API_KEY`
//   for Vertex express) from its environment or its own `${GEMINI_CLI_HOME:-$HOME}/.gemini/.env`
//   ("envfile"), a key saved from its dialog (keychain service `gemini-cli-api-key`), a Google login
//   (`.gemini/oauth_creds.json`, or keychain service `gemini-cli-oauth`), then its encrypted file store
//   `gemini-credentials.json`, used when no keychain is available, which may hold either kind
//   ("stored"). Kairos starts agents in a fresh environment, so variables set only in the login shell
//   never reach one: they are reported as "shell", after every source an agent does see. Each is
//   checked for presence only: no file is read, every command's output goes to /dev/null, and the
//   script prints one fixed marker, never a key, a token or an account. Credentials found are not an
//   entitlement: Gemini CLI stopped serving personal Google accounts (free, AI Pro, Ultra) on
//   2026-06-18, yet a refused Google sign-in still leaves `oauth_creds.json`, and Google checks access
//   when an agent starts.
//
// antigravity
//   KAI-218: `agy login --status` (Antigravity CLI 1.5.30) exits 0 when signed in and 1 with "not signed
//   in" otherwise, without opening a browser. It also counts a GEMINI_API_KEY (with `modelProvider`) or
//   AGY_ADC_AUTH from its environment, but Kairos starts agents in a fresh environment that has neither,
//   so the check runs without them and answers for what an agent will see. A signed-in answer may name
//   the account, so the script prints one fixed marker instead; only another error's own text passes.
//   "setup": signed in, but the first-run setup (color scheme, then terms and data use) is unfinished;
//   every interactive start stops there until the user answers it, a Kairos agent's included. agy
//   records it in `cache/onboarding.json`, true for the kind of account that finished it.
//
// github
//   KAI-240: whether the GitHub CLI can act for the user, asked with one small live request. gh exits 4
//   before any request when nobody is signed in; an expired or revoked sign-in answers HTTP 401; any
//   other failure means GitHub could not be reached. `gh auth token` is no test: it finds a keychain
//   token gh itself no longer uses. `gh auth status` prints the account, and its `--active` flag is
//   missing from Ubuntu 24.04's gh 2.45. Kairos's own gh runs have no GH_TOKEN or GITHUB_TOKEN, so the
//   check runs without them. Output goes nowhere; the script prints one marker.
//
// antigravity login
//   KAI-218: signs in unless already signed in, then opens agy for its first-run setup when that is
//   unfinished. Kairos never answers that setup: it holds Google's terms and a data-use choice that
//   starts ticked, so the window says so. It runs in an empty folder trusted for that run only, so no
//   folder of the user's is added to their trusted workspaces. Like the status check, it runs without
//   the variables an agent would not have.
//
//   Placeholders, each inside single quotes or a command, so a value holds no quote: @INTRO@ said before
//   the login, @LOGIN@ agy's arguments, @RETRY@ how to try the setup again, @DONE@ the last line, and
//   @REPORT@ shell code that runs after a failed login (or nothing).
import scripts from "./provider-scripts.json" with { type: "json" };

export type AccountProvider = "claude" | "codex" | "kimi" | "copilot" | "gemini" | "antigravity" | "openrouter" | "grok" | "opencode" | "cursor" | "github";

/** One status command's raw outcome, as the host ran it. */
export type StatusResult = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };

/** KAI-148: which of Copilot's own credential sources the status check found. */
export type CopilotCredential = "token" | "login" | "gh";
/**
 * KAI-218: which of Gemini CLI's own credential sources an agent would see ("envfile": its
 * `~/.gemini/.env`; "stored": its encrypted file store).
 */
export type GeminiCredential = "key" | "envfile" | "login" | "stored";

export type AccountState =
  | { kind: "signed-in"; via?: CopilotCredential | GeminiCredential }
  /** `shellOnly`: Gemini credentials exist only as login-shell variables, which no agent receives. */
  /** `setup`: Antigravity is signed in, but its first-run setup would stop every agent. */
  | { kind: "signed-out"; shellOnly?: true; setup?: true }
  | { kind: "unverified" }
  | { kind: "not-installed" }
  | { kind: "failed"; reason: string };

/** Focus Queue's ProviderAccounts.state(for:result:), rule for rule. Exit 127 means `command -v` found no CLI. */
export function accountState(provider: AccountProvider, result: StatusResult): AccountState {
  if (result.timedOut) return { kind: "failed", reason: "The status check timed out." };
  if (result.exitCode === 127) return { kind: "not-installed" };
  // Copilot 1.0.121 has no login-status command. The host's fixed script prints one marker naming
  // the first credential source Copilot would use (provider-scripts.json); nothing else in the output is read.
  if (provider === "copilot") {
    if (result.exitCode !== 0) return { kind: "failed", reason: `Copilot installation check failed (exit ${result.exitCode ?? "none"}).` };
    const found = /^kairos-copilot-auth=(token|login|gh|none)$/m.exec(result.stdout)?.[1];
    if (found === "none") return { kind: "signed-out" };
    // A host from before KAI-148 checked installation only.
    return found === undefined ? { kind: "unverified" } : { kind: "signed-in", via: found as CopilotCredential };
  }
  // KAI-218: Gemini CLI 0.73.0 has no login-status command either; the host's fixed script prints one
  // marker naming the credential source it found (provider-scripts.json). Credentials are not an entitlement.
  if (provider === "gemini") {
    if (result.exitCode !== 0) return { kind: "failed", reason: `Gemini CLI installation check failed (exit ${result.exitCode ?? "none"}).` };
    const found = /^kairos-gemini-auth=(key|envfile|login|stored|shell|none)$/m.exec(result.stdout)?.[1];
    if (found === "none") return { kind: "signed-out" };
    if (found === "shell") return { kind: "signed-out", shellOnly: true };
    return found === undefined ? { kind: "unverified" } : { kind: "signed-in", via: found as GeminiCredential };
  }
  // KAI-218: the host's script turns `agy login --status` into one marker (provider-scripts.json), so an account
  // name never gets here. An error other than "not signed in" falls through to the last line below.
  if (provider === "antigravity" && result.exitCode === 0) {
    const found = /^kairos-antigravity-auth=(login|setup|none)$/m.exec(result.stdout)?.[1];
    if (found === "setup") return { kind: "signed-out", setup: true };
    return found === undefined ? { kind: "unverified" } : { kind: found === "login" ? "signed-in" : "signed-out" };
  }
  if (provider === "openrouter" && result.exitCode === 0) {
    const found = /^kairos-openrouter-auth=(login|none)$/m.exec(result.stdout)?.[1];
    return found === undefined ? { kind: "unverified" } : { kind: found === "login" ? "signed-in" : "signed-out" };
  }
  if (provider === "grok") {
    if (result.exitCode !== 0) return { kind: "failed", reason: `Grok installation check failed (exit ${result.exitCode ?? "none"}).` };
    const found = /^kairos-grok-auth=(login|shell|none)$/m.exec(result.stdout)?.[1];
    if (found === "shell") return { kind: "signed-out", shellOnly: true };
    return found === undefined ? { kind: "unverified" } : { kind: found === "login" ? "signed-in" : "signed-out" };
  }
  if (provider === "opencode") {
    if (result.exitCode !== 0) return { kind: "failed", reason: `OpenCode installation check failed (exit ${result.exitCode ?? "none"}).` };
    const found = /^kairos-opencode-auth=(login|shell|none|error)$/m.exec(result.stdout)?.[1];
    if (found === "none") return { kind: "signed-out" };
    if (found === "shell") return { kind: "signed-out", shellOnly: true };
    if (found === "error") return { kind: "unverified" };
    return found === undefined ? { kind: "unverified" } : { kind: "signed-in" };
  }
  if (provider === "cursor" && result.exitCode === 0) {
    const found = /^kairos-cursor-auth=(login|shell|none)$/m.exec(result.stdout)?.[1];
    if (found === "shell") return { kind: "signed-out", shellOnly: true };
    return found === undefined ? { kind: "unverified" } : { kind: found === "login" ? "signed-in" : "signed-out" };
  }
  // KAI-240: one marker again (GITHUB_STATUS in provider-scripts.json), so no account name or token gets here.
  if (provider === "github" && result.exitCode === 0) {
    const found = /^kairos-github-auth=(login|expired|offline|none)$/m.exec(result.stdout)?.[1];
    if (found === "login") return { kind: "signed-in" };
    if (found === "none") return { kind: "signed-out" };
    return found === "expired" ? { kind: "failed", reason: GITHUB_EXPIRED } : { kind: "unverified" };
  }
  const output = `${result.stdout}\n${result.stderr}`;
  const ok = result.exitCode === 0;
  switch (provider) {
    case "claude":
      // `claude auth status` prints JSON with "loggedIn".
      if (/"loggedIn"\s*:\s*true/i.test(output)) return { kind: "signed-in" };
      if (ok || /"loggedIn"\s*:\s*false/i.test(output)) return { kind: "signed-out" };
      break;
    case "codex":
      if (/not logged in/i.test(output)) return { kind: "signed-out" };
      if (ok) return { kind: "signed-in" };
      if (!/logged in/i.test(output)) return { kind: "signed-out" };
      break;
    case "kimi":
      // `kimi provider list`: an OAuth or kimi-type provider line means signed in.
      if (ok) return output.split("\n").some((line) => /source=oauth|type=kimi/.test(line)) ? { kind: "signed-in" } : { kind: "signed-out" };
      break;
  }
  const last = output.split("\n").map((l) => l.trim()).filter((l) => l.length > 0).pop() ?? "The status check failed.";
  return { kind: "failed", reason: `${last.slice(0, 200)} (exit ${result.exitCode ?? "none"})` };
}

export const ACCOUNT_LABEL: Record<AccountProvider, string> = { codex: "Codex", claude: "Claude Code", kimi: "Kimi Code", copilot: "GitHub Copilot", gemini: "Gemini CLI", antigravity: "Antigravity", openrouter: "OpenRouter (Ori)", grok: "Grok", opencode: "OpenCode", cursor: "Cursor Agent CLI", github: "GitHub" };
/** The command each CLI installs. */
export const ACCOUNT_CLI: Record<AccountProvider, string> = { codex: "codex", claude: "claude", kimi: "kimi", copilot: "copilot", gemini: "gemini", antigravity: "agy", openrouter: "ori", grok: "grok", opencode: "opencode", cursor: "cursor-agent", github: "gh" };
export const GITHUB_EXPIRED = "GitHub no longer accepts this sign-in. Sign in again.";

/** The `command -v`-guarded status script of one provider, for any POSIX shell. */
export const statusScript = (provider: AccountProvider): string => scripts.status[provider].join("");
/** Antigravity's login and first-run setup, with its placeholders still in it. */
export const antigravityLogin = (): string => scripts.login.antigravity.join("");

// ---- cluster nodes (M12 section 13)

/** The agent CLIs checked on a cluster node: the walkthrough's rows. */
export type NodeAccountProvider = "codex" | "claude" | "kimi" | "copilot" | "antigravity";
export const NODE_ACCOUNT_PROVIDERS: readonly NodeAccountProvider[] = ["codex", "claude", "kimi", "copilot", "antigravity"];
export const isNodeAccountProvider = (value: unknown): value is NodeAccountProvider => (NODE_ACCOUNT_PROVIDERS as readonly unknown[]).includes(value);

/** remote.schema.json's NodeAccount: what leaves a node. Never an account, a token or a CLI's own text. */
export type NodeAccountState = "signed_in" | "signed_out" | "setup_unfinished" | "not_installed" | "unknown";
export type NodeAccount = { provider: NodeAccountProvider; state: NodeAccountState; reason: string | null; version: string | null };

/**
 * How each login works with no browser on the node, from the CLIs' own help and documentation
 * (2026-12-18). None needs a port forwarded: Codex's default login does (localhost:1455), so its device
 * code is used instead. `args` follow the CLI's name; `host` is what the login must reach from the node.
 */
export const NODE_LOGIN: Record<NodeAccountProvider, { args: string; host: string; how: string }> = {
  antigravity: { args: "login --no-browser", host: "accounts.google.com", how: "Open the link it shows on this computer, choose your Google account, and paste the code you get into the window." },
  claude: { args: "auth login", host: "claude.ai", how: "Open the link it shows on this computer, sign in, and paste the code you get into the window." },
  codex: { args: "login --device-auth", host: "auth.openai.com", how: "Open the link it shows on this computer and enter its one-time code. Device code login must be on in your ChatGPT security settings." },
  kimi: { args: "login", host: "www.kimi.com", how: "Open the link it shows on this computer and confirm its code." },
  copilot: { args: "login --device-code", host: "github.com", how: "Open github.com/login/device on this computer and enter its one-time code. If it asks to save the sign-in in a file, that is because the node has no keychain to use." },
};
