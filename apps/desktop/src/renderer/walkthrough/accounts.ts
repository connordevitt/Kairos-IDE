// KAI-102: provider sign-in for the walkthrough's Agents step, ported from Focus Queue
// (ECCFocusQueue Sources/FocusQueueCore/ProviderAccounts.swift). Each CLI answers its own
// status command through the user's login shell; Sign in opens a terminal window running
// the CLI's own login. The host runs the fixed commands and returns raw results; the rules that
// decide what they mean are in @kairos/domain/provider-accounts, shared with the cluster nodes (KAI-306).
// This file turns a state into what its row shows.

import { LINUX_CLI_INSTALL } from "@kairos/domain/cli-install";
import { ACCOUNT_CLI as CLI, type AccountProvider, type AccountState, type CopilotCredential, type GeminiCredential } from "@kairos/domain/provider-accounts";
export { ACCOUNT_LABEL, GITHUB_EXPIRED, accountState, type AccountProvider, type AccountState, type CopilotCredential, type GeminiCredential, type StatusResult } from "@kairos/domain/provider-accounts";

/**
 * The walkthrough's rows. KAI-218: Antigravity takes Gemini CLI's place, since Google serves personal
 * accounts only there; Gemini CLI's rules stay below for Code Assist, Vertex AI and API-key accounts.
 */
export const ACCOUNT_PROVIDERS: readonly AccountProvider[] = ["codex", "claude", "kimi", "copilot", "antigravity", "openrouter", "opencode"];

/**
 * KAI-240: GitHub is no agent, so it has its own optional step and never counts toward "sign in to at
 * least one". The GitHub CLI holds the sign-in, as it does for the project wizard and pull requests.
 */
export const GITHUB_ONLY: readonly AccountProvider[] = ["github"];

const PLAN: Record<AccountProvider, string> = { codex: "ChatGPT", claude: "Claude Pro or Max", kimi: "Kimi", copilot: "GitHub Copilot", gemini: "Gemini", antigravity: "Google Antigravity", openrouter: "OpenRouter", grok: "xAI Grok", opencode: "OpenRouter or free models", cursor: "Cursor", github: "GitHub" };

/** A credential is not a Copilot plan: GitHub confirms model access when an agent starts. */
const COPILOT_SIGNED_IN: Record<CopilotCredential, string> = {
  token: "Signed in with a GitHub token from your shell; Copilot access is checked at launch",
  login: "Signed in with copilot login; Copilot access is checked at launch",
  gh: "Signed in through the GitHub CLI; Copilot access is checked at launch",
};

/**
 * KAI-218: found credentials, never an entitlement. Gemini CLI stopped serving personal Google accounts
 * (free, AI Pro, Ultra) on 2026-06-18, and a refused sign-in still leaves its login file behind, so a
 * Google login may be refused when an agent starts.
 */
const GEMINI_FOUND: Record<GeminiCredential, string> = {
  key: "Gemini API key found; access is checked at launch",
  envfile: "Gemini's ~/.gemini/.env found; access is checked at launch",
  login: "Google login credentials found; access is checked at launch. Personal Google accounts (free, AI Pro or Ultra) no longer work in Gemini CLI; Google moved them to Antigravity: use its Sign in button in Kairos's walkthrough.",
  stored: "Gemini CLI stored credentials found; access is checked at launch",
};
/** Kairos starts agents in a fresh environment, so a key or Vertex AI setting kept in the shell profile never reaches one. */
export const GEMINI_SHELL_ONLY = "Gemini credentials are set only in your shell, which Kairos agents don't read. Put them in ~/.gemini/.env or sign in to Gemini CLI.";
export const GROK_SHELL_ONLY = "XAI_API_KEY is set only in your shell, and agents don't receive it. Run grok login.";
export const OPENCODE_SHELL_ONLY = "OPENROUTER_API_KEY is set only in your shell, which launchd agents don't receive. Connect OpenRouter with opencode auth login or /connect.";
export const CURSOR_SHELL_ONLY = "Cursor credentials are set only in your shell, which Kairos agents don't receive. Run cursor-agent login.";
/** Only the user may answer it: it holds Google's terms and a data-use choice. */
export const ANTIGRAVITY_SETUP = "Signed in, but Antigravity's first-run setup (color scheme, terms and data use) isn't finished, so agents can't start yet.";
/** The CLI is `agy`, a name that says nothing about Antigravity, so this row says how to get it. */
export const ANTIGRAVITY_INSTALL = "The agy CLI isn't installed. Run: brew install --cask antigravity-cli";
export const GITHUB_OFFLINE = "A sign-in is saved, but GitHub could not be reached to check it.";
export type InstallPlatform = "mac" | "windows" | "linux";
/** The computer the webview runs on, for the command that installs a missing CLI there. */
export function installPlatform(nav: { platform?: string; userAgent?: string } | undefined = globalThis.navigator): InstallPlatform {
  const text = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`;
  return /Mac|iPhone|iPad/i.test(text) ? "mac" : /Win/i.test(text) ? "windows" : "linux";
}
const GITHUB_INSTALL: Record<InstallPlatform, string> = {
  mac: "Run: brew install gh",
  windows: "Run: winget install --id GitHub.cli",
  linux: "Install the gh package, such as: sudo apt install gh",
};
export const githubInstall = (platform: InstallPlatform = installPlatform()): string => `The GitHub CLI isn't installed. ${GITHUB_INSTALL[platform]}`;
/** A missing CLI's row. On Linux it names the vendor's own installer. */
export function cliInstall(provider: AccountProvider, platform: InstallPlatform = installPlatform()): string {
  if (provider === "github") return githubInstall(platform);
  const command = platform === "linux" ? LINUX_CLI_INSTALL[provider] : undefined;
  if (command !== undefined) return `The ${CLI[provider]} CLI isn't installed. Run: ${command}`;
  return provider === "antigravity" ? ANTIGRAVITY_INSTALL : `The ${CLI[provider]} CLI isn't installed`;
}
/** Gemini CLI's own sign-in guide (the URL its bundle cites), for paid or API-key access. */
export const GEMINI_AUTH_DOCS = "https://geminicli.com/docs/get-started/authentication/";

const signedInDetail = (provider: AccountProvider, via: CopilotCredential | GeminiCredential | undefined): string => {
  if (provider === "copilot") return COPILOT_SIGNED_IN[(via as CopilotCredential | undefined) ?? "login"];
  if (provider === "gemini") return GEMINI_FOUND[(via as GeminiCredential | undefined) ?? "stored"];
  if (provider === "antigravity") return "Signed in with your Google account";
  if (provider === "github") return "Signed in with the GitHub CLI";
  return `Signed in to your ${PLAN[provider]} plan`;
};

export type AccountRow = {
  /** ✓ signed in, ✗ the check or the sign-in failed, ○ not signed in, – not installed, … checking. */
  mark: "ok" | "bad" | "none" | "absent" | "pending" | "unverified";
  detail: string;
  action: "sign-in" | "waiting" | null;
  /** The mark's spoken label when it differs from MARK_LABEL (Gemini: "Credentials found", never "Signed in"). */
  label?: string;
  /** The sign-in button's text when it is not "Sign in". */
  button?: string;
  /** A guide the row cites as text; the shell's link opener is allowlisted and does not include it. */
  docs?: string;
};

/** What one provider's row shows. `waiting` is true while its sign-in window is open. */
export function accountRow(provider: AccountProvider, state: AccountState | null, waiting: boolean, platform?: InstallPlatform): AccountRow {
  if (state === null) return { mark: "pending", detail: "Checking…", action: null };
  const row = baseRow(provider, state, waiting, platform);
  if (provider !== "gemini") return row;
  return { ...row, ...(row.mark === "ok" ? { label: "Credentials found" } : {}), docs: GEMINI_AUTH_DOCS };
}

function baseRow(provider: AccountProvider, state: AccountState, waiting: boolean, platform?: InstallPlatform): AccountRow {
  switch (state.kind) {
    case "signed-in": return { mark: "ok", detail: signedInDetail(provider, state.via), action: null };
    case "not-installed": return { mark: "absent", detail: cliInstall(provider, platform), action: null };
    // Nothing to sign in to again: Check again asks GitHub once the network is back.
    case "unverified": if (provider === "github" && !waiting) return { mark: "unverified", detail: GITHUB_OFFLINE, action: null, label: "Not checked" };
      return { mark: "unverified", detail: waiting ? "Finish signing in in the terminal window; sign-in remains unverified here." : `CLI installed; sign-in and ${PLAN[provider]} access unverified`, action: waiting ? "waiting" : "sign-in" };
    case "signed-out": return { mark: "none", detail: waiting ? "Finish signing in in the terminal window…" : state.shellOnly ? (provider === "grok" ? GROK_SHELL_ONLY : provider === "opencode" ? OPENCODE_SHELL_ONLY : provider === "cursor" ? CURSOR_SHELL_ONLY : GEMINI_SHELL_ONLY) : state.setup ? ANTIGRAVITY_SETUP : "Not signed in", action: waiting ? "waiting" : "sign-in", ...(state.setup ? { label: "Setup unfinished", button: "Finish setup" } : {}) };
    case "failed": return { mark: "bad", detail: waiting ? "Finish signing in in the terminal window…" : state.reason, action: waiting ? "waiting" : "sign-in" };
  }
}

export const MARK_GLYPH: Record<AccountRow["mark"], string> = { ok: "✓", bad: "✗", none: "○", absent: "–", pending: "…", unverified: "?" };
export const MARK_LABEL: Record<AccountRow["mark"], string> = { ok: "Signed in", bad: "Check failed", none: "Not signed in", absent: "Not installed", pending: "Checking", unverified: "Sign-in unverified" };

/**
 * Focus Queue re-checks every 4 s while a sign-in window is open or nothing is signed in yet.
 * Kairos also stops when no provider CLI is installed, since nothing can change without an install.
 */
export const POLL_MS = 4_000;
/** A failed check (such as a cold-start timeout) is retried this many times on its own; Check again does more. */
export const FAILED_RETRIES = 3;
export function shouldPoll(states: Partial<Record<AccountProvider, AccountState>>, waiting: ReadonlySet<AccountProvider>, failedRetries = 0): boolean {
  if (waiting.size > 0) return true;
  if (failedRetries < FAILED_RETRIES && ACCOUNT_PROVIDERS.some((p) => states[p]?.kind === "failed")) return true;
  if (ACCOUNT_PROVIDERS.every((p) => states[p]?.kind === "not-installed")) return false;
  return !ACCOUNT_PROVIDERS.some((p) => states[p]?.kind === "signed-in" || states[p]?.kind === "unverified");
}
