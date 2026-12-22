// KAI-127 lane 1: Settings › Agent Configs › Permissions (Focus Queue's agentConfigsTab
// "Permissions" card), moved from the old Settings sheet. Focus Queue has one bypass switch per
// provider; Kairos has provider-specific modes (`permissions.claude`, `permissions.codex`,
// `permissions.kimi`), which kairosd reads at every launch that leaves the mode to Settings.
import { permissionSetting, type CoreSettings } from "../api/core-agents.js";
import { isProviderPermissionMode, PERMISSION_HELP, PERMISSION_LABELS, PROVIDER_PERMISSION_MODES, PERMISSION_PROVIDERS, type PermissionProvider } from "../launch-options.js";
import { SettingCaption, SettingRow, SettingsSection } from "./primitives.js";

export const PERMISSION_PROVIDER_LABEL: Readonly<Record<PermissionProvider, string>> = { claude: "Claude", codex: "Codex", kimi: "Kimi", copilot: "Copilot", gemini: "Gemini", antigravity: "Antigravity", openrouter: "OpenRouter", grok: "Grok", opencode: "OpenCode" };

export const PERMISSIONS_DETAIL = "The mode each provider's new agents launch in. New Task and New Agent can pick another for one launch, beside model and effort.";
export const PERMISSIONS_CAPTION = "Each provider uses its own permission modes. These defaults apply to new agents; provider and organization policies still apply.";

/** The Permissions card: one row per provider with its supported choices and behavior. */
export function AgentPermissionSettings(props: { settings: Partial<CoreSettings> | null; disabled: boolean; change: (changes: Partial<CoreSettings>) => void }) {
  return (
    <SettingsSection title="Permissions" detail={PERMISSIONS_DETAIL}>
      {PERMISSION_PROVIDERS.map((provider) => {
        const value = permissionSetting(props.settings, provider);
        const label = PERMISSION_PROVIDER_LABEL[provider];
        return (
          <SettingRow key={provider} label={label} detail={PERMISSION_HELP[provider][value]}>
            <select aria-label={`${label} permissions`} value={value} title={PERMISSION_HELP[provider][value]} disabled={props.disabled}
              onChange={(e) => { if (isProviderPermissionMode(provider, e.target.value)) props.change({ [`permissions.${provider}`]: e.target.value } as Partial<CoreSettings>); }}>
              {PROVIDER_PERMISSION_MODES[provider].map((mode) => <option key={mode} value={mode}>{PERMISSION_LABELS[provider][mode]}</option>)}
            </select>
          </SettingRow>
        );
      })}
      <SettingCaption>{PERMISSIONS_CAPTION}</SettingCaption>
    </SettingsSection>
  );
}
