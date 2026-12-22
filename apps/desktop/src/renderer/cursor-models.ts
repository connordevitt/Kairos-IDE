// Cursor Agent CLI 2026.12.15-99da7c2 --help examples. These are documented CLI
// syntax, NOT verified account availability. `--list-models` requires authentication.
// Never expose the local qualification stub's scratch-model as a real choice.
export const CURSOR_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[]; verification: "documented-only" | "live-verified" }[] = [
  { label: "GPT-5 (CLI help example)", model: "gpt-5", efforts: [], verification: "documented-only" },
  { label: "Sonnet 4 Thinking (CLI help example)", model: "sonnet-4-thinking", efforts: [], verification: "documented-only" },
];
// Bracket overrides shown by help are model parameters, not a standalone --effort flag.
export const CURSOR_MODEL_OVERRIDE_EXAMPLE = "claude-opus-4-8[context=1m,effort=high,fast=false]";
export const CURSOR_MODEL_CATALOG_COMMAND = ["cursor-agent", "--list-models"] as const;
