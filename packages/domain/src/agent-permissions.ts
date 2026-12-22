// Stored ask/auto/bypass values keep their existing behavior; labels belong to each provider.
export const PERMISSION_MODES = ["ask", "auto", "bypass", "acceptEdits", "plan", "dontAsk"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];
export const PERMISSION_PROVIDERS = ["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "openrouter", "grok", "opencode"] as const;
export type PermissionProvider = (typeof PERMISSION_PROVIDERS)[number];
export const PROVIDER_PERMISSION_MODES: Readonly<Record<PermissionProvider, readonly PermissionMode[]>> = {
  claude: ["ask", "acceptEdits", "plan", "auto", "dontAsk", "bypass"],
  codex: ["ask", "auto", "bypass"],
  kimi: ["ask", "auto", "bypass"],
  copilot: ["ask", "bypass"],
  gemini: ["ask", "acceptEdits", "plan", "bypass"],
  antigravity: ["ask", "acceptEdits", "plan", "auto", "bypass"],
  openrouter: ["bypass"],
  grok: ["ask", "acceptEdits", "plan", "auto", "bypass"],
  opencode: ["ask", "plan", "auto"],
};
export const PERMISSION_LABELS: Readonly<Record<PermissionProvider, Partial<Record<PermissionMode, string>>>> = {
  claude: { ask: "Manual", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto", dontAsk: "Don't ask (deny unapproved tools)", bypass: "Dangerously skip permissions" },
  codex: { ask: "Ask when needed (sandboxed)", auto: "Never ask (sandboxed)", bypass: "Full access" },
  copilot: { ask: "CLI configured default", bypass: "Allow all" },
  gemini: { ask: "Default (ask)", acceptEdits: "Auto-accept edits", plan: "Plan (read-only)", bypass: "YOLO (allow all)" },
  antigravity: { ask: "Ask", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto", bypass: "Skip permissions" },
  openrouter: { bypass: "Allow all (Ori never asks)" },
  grok: { ask: "Ask", acceptEdits: "Accept edits", plan: "Plan", auto: "Auto-review", bypass: "Always approve" },
  opencode: { ask: "Ask", plan: "Plan", auto: "Auto (preserve denies)" },
  kimi: { ask: "CLI default (usually Always Ask)", auto: "Ask When Needed", bypass: "Never Ask" },
};
export const PERMISSION_HELP: Readonly<Record<PermissionProvider, Partial<Record<PermissionMode, string>>>> = {
  claude: {
    ask: "Manual: Claude prompts for actions that need approval; existing allow rules still apply.",
    acceptEdits: "Accept file edits automatically; commands can still need approval.",
    plan: "Explore and plan before making changes.",
    auto: "Claude reviews actions with background safety checks. Availability depends on the model, account, and organization policy; Claude may fall back to Manual.",
    dontAsk: "Run permitted tools; deny actions that would need approval instead of prompting.",
    bypass: "--dangerously-skip-permissions: skip Claude's permission checks.",
  },
  codex: {
    ask: "The model decides when to request approval, inside the workspace-write sandbox.",
    auto: "Never request approval; sandbox restrictions still apply and blocked commands fail.",
    bypass: "Run without approval prompts or a sandbox.",
  },
  copilot: {
    ask: "Uses Copilot’s configured default and existing allow rules. Resume retains the conversation’s saved native permissions; this does not reset saved Allow all.",
    bypass: "--allow-all: allow tools, paths and URLs. Deny rules, organization policy and any configured sandbox still apply.",
  },
  gemini: {
    ask: "--approval-mode default: Gemini asks before tools its policy does not already allow, overriding a saved default approval mode.",
    acceptEdits: "--approval-mode auto_edit: file edits run automatically; other tools still ask.",
    plan: "--approval-mode plan: read-only; Gemini plans and does not change files. Falls back to default if plan mode is turned off in its settings.",
    bypass: "--approval-mode yolo: every tool runs without asking. Gemini exits with an error when its settings or an administrator disable YOLO mode.",
  },
  antigravity: {
    ask: "Antigravity's default mode: it asks before file edits, commands, web and MCP tools, overriding a saved default. Your saved allow and deny rules still apply.",
    acceptEdits: "--mode accept-edits: file edits in the worktree run automatically; commands and other tools still ask.",
    plan: "--mode plan: Antigravity researches and plans before making changes.",
    auto: "--mode auto: Antigravity approves edits and actions it judges safe and asks about the rest. Business and enterprise accounts don't have it; agy then starts in its default mode.",
    bypass: "--dangerously-skip-permissions: every tool runs without asking, except what your own deny rules block.",
  },
  openrouter: { bypass: "Ori Code has no approval prompts: every command and edit runs without asking." },
  grok: {
    ask: "--permission-mode default: Grok asks before edits and before commands that are not read-only, overriding a saved default. Your saved allow rules, Claude Code's among them, still apply.",
    acceptEdits: "Asks as Ask does, but file edits inside the worktree run automatically (--allow 'Edit(./**)').",
    plan: "--permission-mode plan: Grok plans and does not edit files; commands can still ask.",
    auto: "--permission-mode auto: a reviewer model approves actions it judges safe; Grok asks about the rest.",
    bypass: "--permission-mode bypassPermissions: tools run without asking, except what your own deny rules block.",
  },
  opencode: {
    ask: "Ask: OpenCode requests approval before running tools.",
    plan: "Plan: built-in plan agent with edit and shell denied (not an OS sandbox).",
    auto: "--auto: approves tool requests except explicit provider denies; it is not Bypass.",
  },
  kimi: {
    ask: "No permission flag: Kimi normally starts in Always Ask. Its own default_permission_mode setting takes precedence if configured.",
    auto: "--yolo: routine edits and commands run automatically; risky actions, questions, and plans still ask.",
    bypass: "--auto: actions and questions are handled automatically; plans in Plan mode still wait for review.",
  },
};
export const isPermissionMode = (value: unknown): value is PermissionMode => (PERMISSION_MODES as readonly unknown[]).includes(value);
/** Unknown/generic adapters retain the original three wire values. */
export function permissionModes(provider: string): readonly PermissionMode[] {
  return (PERMISSION_PROVIDERS as readonly string[]).includes(provider) ? PROVIDER_PERMISSION_MODES[provider as PermissionProvider] : ["ask", "auto", "bypass"];
}
export const isProviderPermissionMode = (provider: string, value: unknown): value is PermissionMode => permissionModes(provider).includes(value as PermissionMode);
