// KAI-344: Grok Build CLI 1.0.116 models and efforts, from the default list built into the program
// (`default_models.json`, read 2026-12-21). Not live-verified: a signed-in account can be offered a
// different list, which `grok models` prints. Grok 4.6 is the built-in default, at high effort.
export const GROK_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[] }[] = [
  { label: "Grok 4.6", model: "grok-4.6", efforts: ["low", "medium", "high", "xhigh"] },
  { label: "Grok 4.5", model: "grok-4.5", efforts: ["low", "medium", "high"] },
];
