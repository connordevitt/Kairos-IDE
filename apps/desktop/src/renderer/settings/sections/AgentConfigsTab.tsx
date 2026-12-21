// KAI-127 lane 1: Settings › Agent Configs, Focus Queue's agentConfigsTab in its order.
//   Sign-in       the walkthrough's provider rows (walkthrough/accounts.ts through bridge.accounts),
//                 as Focus Queue reuses WalkthroughSignInContent. Kairos has no sign-out command
//                 and no beta tracker, so the sign-out button and "Report failed sign-ins" are left out.
//   Permissions   each provider's launch mode (agents-permissions.tsx).
//   Kairos sandboxing   independent OS isolation, explicitly planned until enforced.
// Focus Queue's "Agent lifecycle" and "Decisions" cards are left out: kairosd has no stale-agent
// archiving, escalation launches, or decision records to switch (services/kairosd/src/cleanup is
// workspace cleanup only).
import { SignInRows } from "../../walkthrough/Walkthrough.js";
import { AgentPermissionSettings } from "../agents-permissions.js";
import { KairosSandboxSettings } from "../kairos-sandboxing.js";
import type { SettingsContext } from "../model.js";
import { OnlyThere } from "../device/OnlyThere.js"; // KAI-306
import { SettingsSection } from "../primitives.js";

export const SIGN_IN_DETAIL = "Agents run through each provider's own CLI and your subscription. Check who is signed in, or sign in to another provider.";

export function AgentConfigsTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  return (
    <>
      {ctx.otherDevice !== undefined ? null : (
        <SettingsSection title="Sign-in" detail={SIGN_IN_DETAIL}>
          <div className="settings-sign-in"><SignInRows bridge={ctx.bridge} /></div>
        </SettingsSection>
      )}
      <AgentPermissionSettings settings={ctx.settings} disabled={ctx.disabled} change={ctx.change} />
      <KairosSandboxSettings />
      {ctx.otherDevice !== undefined ? <OnlyThere device={ctx.otherDevice} items={["Provider sign-in"]} /> : null}
    </>
  );
}
