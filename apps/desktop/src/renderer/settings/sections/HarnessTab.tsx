// KAI-127 lane 1: Settings › Harness Configs, Focus Queue's harnessConfigsTab in its order.
//   (KAI-184: no Default agent section; New Task and New Agent remember the last launch per device.)
//   Task cleaner             cleaner.provider, model, effort, and its button and report (harness-cleaner.tsx, KAI-295).
//   Core agents              the group heading and its intro.
//   Provider order           models.provider_order, the fallback list (harness-provider-order.tsx, KAI-152).
//   QChat agent              qchat.provider, model, effort, auto_clear_minutes (harness-qchat.tsx, KAI-130 QChat port).
//   Task placement agent     placement.enabled, provider, model, effort, and (KAI-152) Task matching:
//                            placement.strategy, the Join at slider (placement.match_confidence), and
//                            the chosen strategy's editable prompt (harness-matching.tsx).
//   Data placement agent     capture.enabled, then Live agent status (activity.enabled, which runs on
//                            this agent's model), "Run extraction on", model, effort.
//   Development steward      development.steward (api/development-tools.ts).
//   Structured output        output.structured, the optional report format (KAI-255).
//   Prompt history           capture.store_user_prompts.
//   Agent contracts          the selected project's role contracts (harness-contracts.tsx).
//   Built-in agent prompts   shared Kairos runtime instructions, read-only (harness-prompts.tsx).
import { activityEnabled, type CoreSettings } from "../../api/core-agents.js";
import { STEWARD_SETTING, stewardEnabled } from "../../api/development-tools.js";
import { LIVE_STATUS_HELP } from "../../queue/Sheets.js";
import { TaskCleanerSection } from "../harness-cleaner.js";
import { AgentContractsSection } from "../harness-contracts.js";
import { QChatAgentSection, QChatOrchestratorSection } from "../harness-qchat.js";
import { BuiltInPromptsSection } from "../harness-prompts.js";
import { TaskMatchingRows } from "../harness-matching.js";
import { ProviderOrderSection } from "../harness-provider-order.js";
import { CORE_PROVIDER_LABEL, coreModelPatch, extractionFallback, placementFallback } from "../harness-core-agents.js";
import { CoreModelRows, CoreProviderPicker } from "../harness-core-models.js";
import { remoteHost } from "@kairos/domain/host";
import { OnlyThere } from "../device/OnlyThere.js"; // KAI-306
import type { SettingsContext } from "../model.js";
import { GroupHeading, Segmented, SettingCaption, SettingRow, SettingsSection, SettingToggle } from "../primitives.js";
import type { ScopeAutoStructure, ScopeMaxDepth } from "@kairos/domain/scopes";

export const CORE_AGENTS_INTRO = "Kairos runs agents of its own through your subscription CLIs: QChat answers you, task placement names each new task and agent, data placement saves lasting facts from your prompts and keeps each agent's status line current, the development steward keeps each project's Process view in step with its tasks and files, and the task cleaner clears finished tasks out of the queue when you ask.";
export const TASK_PLACEMENT_DETAIL = "Kairos names each new task (title, summary, priority) and each new agent (title, description) with one small model call through your own subscription CLI. Fields you type are kept. A task key in the New Task prompt, such as “Continue KAI-012”, adds the agent to that task; Task matching can also add it to an open task the prompt belongs to.";
export const DATA_PLACEMENT_DETAIL = "After each agent prompt, a background model call saves lasting preferences and deferred requirements to user, project, or task data. New Task and New Agent can turn it off for one launch under Advanced features.";
export const STEWARD_DETAIL = "When a project's tasks or files change, one pass on the task placement model links tasks to its Process view's steps and records their evidence. It runs only while the task placement agent is on.";
export const STRUCTURED_OUTPUT_DETAIL = "Agents report completions and status in one fixed order: stage, bottom line, what changed and why, decisions, how to check it, and next steps. Off, each agent picks its own format. A change applies to new agents; running agents keep the format they started with.";
export const PROMPT_HISTORY_DETAIL = "A numbered list of your prompts per agent, next to the task's plan.md and data.md.";
export const SCOPES_DETAIL = "Group durable facts and tasks into up to 3 dynamic tiers of services, UI surfaces, and cross-cutting concerns per project (scopes.json beside data.md). Off by default.";

export function HarnessTab(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const s = ctx.settings;
  const disabled = ctx.disabled;
  const placement = placementFallback(s);
  const extraction = extractionFallback(s);
  const placementOn = s?.["placement.enabled"] ?? true;
  const captureOn = s?.["capture.enabled"] ?? true;
  const raw = s as Record<string, unknown> | null;
  return (
    <>
      <TaskCleanerSection ctx={ctx} />

      <GroupHeading title="Core agents" />
      <p className="settings-group-intro">{CORE_AGENTS_INTRO}</p>
      {ctx.otherDevice !== undefined ? <p className="settings-group-intro">The model menus list what this {remoteHost()}&apos;s provider CLIs offer; {ctx.otherDevice} may offer others.</p> : null}

      <ProviderOrderSection ctx={ctx} />
      <QChatOrchestratorSection ctx={ctx} />
      <QChatAgentSection ctx={ctx} />

      <SettingsSection title="Task placement agent" detail={TASK_PLACEMENT_DETAIL}>
        <SettingToggle label="Name new tasks and agents with a small model" ariaLabel="Name new tasks and agents" checked={placementOn} disabled={disabled}
          onChange={(next) => ctx.change({ "placement.enabled": next })} />
        <CoreProviderPicker title="Run placement on" value={placement.provider} disabled={disabled || !placementOn}
          onChange={(p) => { if (p !== null) ctx.change({ "placement.provider": p, "placement.model": null, "placement.effort": null }); }} />
        <CoreModelRows purpose="placement" provider={placement.provider} model={s?.["placement.model"] ?? null} effort={s?.["placement.effort"] ?? null}
          fallbackModel={placement.model} fallbackEffort={placement.effort} disabled={disabled || !placementOn}
          onModel={(model) => ctx.change(coreModelPatch("placement", placement.provider, model, s?.["placement.effort"] ?? null, placement.model))} onEffort={(effort) => ctx.change({ "placement.effort": effort })} />
        <TaskMatchingRows ctx={ctx} disabled={disabled} />
      </SettingsSection>

      <SettingsSection title="Data placement agent" detail={DATA_PLACEMENT_DETAIL}>
        <SettingToggle label="Save durable facts from prompts" ariaLabel="Proactive Data Extraction" checked={captureOn} disabled={disabled}
          onChange={(next) => ctx.change({ "capture.enabled": next })} />
        <SettingToggle label="Live agent status" checked={activityEnabled(s)} disabled={disabled}
          detail={`${LIVE_STATUS_HELP} It runs on this agent's model. New Task and New Agent can turn it off for one agent under Advanced features.`}
          onChange={(next) => ctx.change({ "activity.enabled": next })} />
        <CoreProviderPicker title="Run extraction on" value={s?.["extraction.provider"] ?? null} disabled={disabled || !captureOn}
          follow={{ label: `Task placement provider (${CORE_PROVIDER_LABEL[placement.provider]})` }}
          onChange={(p) => ctx.change({ "extraction.provider": p, "extraction.model": null, "extraction.effort": null })} />
        <CoreModelRows purpose="data placement" provider={extraction.provider} model={s?.["extraction.model"] ?? null} effort={s?.["extraction.effort"] ?? null}
          fallbackModel={extraction.model} fallbackEffort={extraction.effort} disabled={disabled || !captureOn}
          onModel={(model) => ctx.change(coreModelPatch("extraction", extraction.provider, model, s?.["extraction.effort"] ?? null, extraction.model))} onEffort={(effort) => ctx.change({ "extraction.effort": effort })} />
        <SettingCaption>Until you pick its own, it runs on the task placement model and effort.</SettingCaption>
      </SettingsSection>

      <SettingsSection title="Development steward" badge="Experimental" detail={STEWARD_DETAIL}>
        <SettingToggle label="Run the development steward in the background" ariaLabel="Development steward" checked={stewardEnabled(raw)} disabled={disabled}
          detail={placementOn ? "Sync in the Process view runs a pass at once." : "Off while the task placement agent is off."}
          onChange={(next) => ctx.change({ [STEWARD_SETTING]: next } as Partial<CoreSettings>)} />
      </SettingsSection>

      <SettingsSection title="Structured output" detail={STRUCTURED_OUTPUT_DETAIL}>
        <SettingToggle label="Ask agents for structured reports" ariaLabel="Structured output" checked={s?.["output.structured"] ?? false} disabled={disabled}
          detail="Read the format in Built-in agent prompts below."
          onChange={(next) => ctx.change({ "output.structured": next })} />
      </SettingsSection>

      <SettingsSection title="Scopes" badge="Experimental" detail={SCOPES_DETAIL}>
        <SettingToggle label="Enable 3-tier dynamic scopes" ariaLabel="Scopes" checked={s?.["scopes.enabled"] ?? false} disabled={disabled}
          detail="When on, projects with scopes.json enabled route durable facts and launch context along each task's active scope chain."
          onChange={(next) => ctx.change({ "scopes.enabled": next })} />
        <SettingRow label="Maximum tier depth" detail="1 keeps modules flat; 2 adds sub-modules; 3 adds top-level areas when root siblings grow.">
          <Segmented
            label="Maximum tier depth"
            value={String(s?.["scopes.max_depth"] ?? 3) as "1" | "2" | "3"}
            choices={[
              { value: "1", label: "1 tier" },
              { value: "2", label: "2 tiers" },
              { value: "3", label: "3 tiers" },
            ]}
            disabled={disabled || !(s?.["scopes.enabled"] ?? false)}
            onChange={(next) => ctx.change({ "scopes.max_depth": Number(next) as ScopeMaxDepth })}
          />
        </SettingRow>
        <SettingRow label="Dynamic structure" detail="Off routes into existing scopes only. Propose queues splits and groupings for review. Auto applies safe non-human changes.">
          <Segmented<ScopeAutoStructure>
            label="Dynamic structure"
            value={s?.["scopes.auto_structure"] ?? "propose"}
            choices={[
              { value: "off", label: "Off" },
              { value: "propose", label: "Propose" },
              { value: "auto", label: "Auto" },
            ]}
            disabled={disabled || !(s?.["scopes.enabled"] ?? false)}
            onChange={(next) => ctx.change({ "scopes.auto_structure": next })}
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection title="Prompt history" detail={PROMPT_HISTORY_DETAIL}>
        <SettingToggle label="Save each prompt to the task's prompts.md" ariaLabel="Save user prompts" checked={s?.["capture.store_user_prompts"] ?? true} disabled={disabled}
          onChange={(next) => ctx.change({ "capture.store_user_prompts": next })} />
      </SettingsSection>

      {ctx.otherDevice !== undefined
        ? <OnlyThere device={ctx.otherDevice} items={["QChat's position", "The task matching prompt", "Running the task cleaner", "Agent contracts", "Built-in agent prompts"]} />
        : <><AgentContractsSection ctx={ctx} /><BuiltInPromptsSection /></>}
    </>
  );
}
