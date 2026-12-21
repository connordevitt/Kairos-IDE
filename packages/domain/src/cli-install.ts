/**
 * KAI-240: the vendors' own one-line installers for the agent CLIs on Linux, each run once on Ubuntu 24.04
 * (arm64). The walkthrough's "not installed" row and kairosd's refusal of a launch both read this list, so
 * the two never name different commands. Gemini CLI has no such installer: it comes from npm.
 */
export const LINUX_CLI_INSTALL: Readonly<Record<string, string>> = {
  codex: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
  claude: "curl -fsSL https://claude.ai/install.sh | bash",
  kimi: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
  copilot: "curl -fsSL https://gh.io/copilot-install | bash",
  antigravity: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
};
