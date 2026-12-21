// KAI-127 lane 1: the pure half of Settings › Harness Configs › Core agents. It lists a saved model
// the built-in list lacks so a saved choice always shows as selected. KAI-184: the pickers have no
// blank "Default" choice; an unset key shows the concrete model and effort it falls back to. The fallbacks mirror kairosd's placementModel and
// extractionModel (services/kairosd/src/core-agents/settings.ts).
import { effortChoices, modelChoiceLabel, modelChoices } from "../launch-options.js";
import { CORE_DEFAULT_MODELS, CORE_EFFORTS, CORE_MODEL_CHOICES, type CoreProvider, type CoreSettings } from "../api/core-agents.js";

/** kairosd's DEFAULT_EFFORTS (focus_queue_placement.py): both core providers default to low. */
export const CORE_DEFAULT_EFFORTS: Readonly<Record<CoreProvider, string | null>> = { claude: "low", codex: "low", copilot: null };

export const CORE_PROVIDER_LABEL: Readonly<Record<CoreProvider, string>> = { claude: "Claude", codex: "Codex", copilot: "Copilot" };

type Settings = Partial<CoreSettings> | null | undefined;

/** The model and effort the task placement agent runs on when its own pickers are blank. */
export function placementFallback(settings: Settings): { provider: CoreProvider; model: string; effort: string | null } {
  const provider = settings?.["placement.provider"] ?? "claude";
  return { provider, model: CORE_DEFAULT_MODELS[provider], effort: CORE_DEFAULT_EFFORTS[provider] };
}

/** The provider data placement runs on: its own, else the task placement provider. */
export function extractionProvider(settings: Settings): CoreProvider {
  return settings?.["extraction.provider"] ?? settings?.["placement.provider"] ?? "claude";
}

/**
 * What data placement falls back to: the task placement model and effort on the same provider
 * ("Default uses the task placement model and effort."), else the other provider's defaults.
 */
export function extractionFallback(settings: Settings): { provider: CoreProvider; model: string; effort: string | null } {
  const placement = placementFallback(settings);
  const provider = extractionProvider(settings);
  if (provider !== placement.provider) return { provider, model: CORE_DEFAULT_MODELS[provider], effort: CORE_DEFAULT_EFFORTS[provider] };
  const model = settings?.["placement.model"] ?? placement.model;
  const sameModel = settings?.["extraction.model"] == null || settings["extraction.model"] === model;
  return { provider, model, effort: sameModel ? settings?.["placement.effort"] ?? placement.effort : CORE_DEFAULT_EFFORTS[provider] };
}

/** KAI-295: what the task cleaner runs on until its own pickers are set (kairosd's CLEANER_MODELS). */
export const CLEANER_DEFAULTS: Readonly<Record<CoreProvider, { model: string; effort: string }>> = {
  claude: { model: "claude-sonnet-5-5", effort: "medium" }, codex: { model: "gpt-6-luna", effort: "medium" }, copilot: { model: "claude-sonnet-5.5", effort: "medium" },
};

/** The provider's small-model list plus any saved or fallback model it lacks, labelled by the model name. */
export function coreModelChoices(provider: CoreProvider, extra: readonly (string | null | undefined)[]): { label: string; model: string }[] {
  // KAI-242: Copilot's whole list is offered, so it is the CLI's own; Claude and Codex keep the small-model picks.
  const choices = provider === "copilot" ? modelChoices("copilot").map(({ label, model }) => ({ label, model })) : [...CORE_MODEL_CHOICES[provider]];
  for (const model of extra) {
    if (typeof model === "string" && model !== "" && !choices.some((c) => c.model === model)) choices.push({ label: modelChoiceLabel(provider, model) ?? model, model });
  }
  return choices;
}

/** The efforts a core agent's model offers: the core runner's CORE_EFFORTS, narrowed by Copilot's native per-model list. */
export function coreEffortChoices(provider: CoreProvider, model: string): readonly string[] {
  return provider === "copilot" ? effortChoices("copilot", model).filter((e) => (CORE_EFFORTS as readonly string[]).includes(e)) : CORE_EFFORTS;
}

/** The effort a model switch lands on when the current one does not fit: `low` (kairosd's core default) when offered, else the first, else none. */
export function coreStartEffort(provider: CoreProvider, model: string): string | null {
  const offered = coreEffortChoices(provider, model);
  return offered.length === 0 ? null : offered.includes("low") ? "low" : offered[0]!;
}

/**
 * Update model and effort together, so a model switch never submits stale flags (KAI-184: nor leaves a
 * Copilot model that has efforts on the CLI's default effort).
 */
export function coreModelPatch(purpose: "placement" | "extraction" | "cleaner", provider: CoreProvider, model: string | null, currentEffort: string | null, fallbackModel: string): Partial<CoreSettings> {
  if (provider !== "copilot") return { [`${purpose}.model`]: model };
  const next = model ?? fallbackModel;
  const fits = currentEffort !== null && coreEffortChoices(provider, next).includes(currentEffort);
  return { [`${purpose}.model`]: model, ...(fits ? {} : { [`${purpose}.effort`]: coreStartEffort(provider, next) }) };
}
