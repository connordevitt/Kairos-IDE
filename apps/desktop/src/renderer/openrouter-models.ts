// KAI-344: a short pick from OpenRouter's public model list, https://openrouter.ai/api/v1/models, read
// 2026-12-21 (488 models). Efforts are each entry's `reasoning.supported_efforts`; the routers choose a
// model per request and list none. Listed only: no model here was run on a signed-in account, and an
// account's own provider and privacy settings can hide some. Any other OpenRouter ID can be typed.
const FIVE = ["low", "medium", "high", "xhigh", "max"] as const;
const FOUR = ["low", "medium", "high", "xhigh"] as const;
const OPEN = ["none", "low", "high", "max"] as const;
export const OPENROUTER_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[] }[] = [
  { label: "Auto Router", model: "openrouter/auto", efforts: [] },
  { label: "Auto Code", model: "openrouter/auto-code", efforts: [] },
  { label: "Claude Opus 5.6", model: "anthropic/claude-opus-5.6", efforts: FIVE },
  { label: "Claude Sonnet 5.6", model: "anthropic/claude-sonnet-5.6", efforts: FIVE },
  { label: "GPT-6.3 Astra", model: "openai/gpt-6.3-astra", efforts: FIVE },
  { label: "GPT-6.2 Sol", model: "openai/gpt-6.2-sol", efforts: FIVE },
  { label: "Gemini 4 Neon", model: "google/gemini-4-neon", efforts: FOUR },
  { label: "Grok 4.7", model: "x-ai/grok-4.7", efforts: FOUR },
  { label: "Kimi K3.1 Pro", model: "moonshotai/kimi-k3.1-pro", efforts: OPEN },
  { label: "DeepSeek V4.1 Flash", model: "deepseek/deepseek-v4.1-flash", efforts: OPEN },
  { label: "GLM 5.4", model: "z-ai/glm-5.4", efforts: ["low", "high", "max"] },
  { label: "Qwen4 Max", model: "qwen/qwen4-max", efforts: ["none", "low", "high", "xhigh"] },
];
