// OpenCode 2.6.6, scratch `opencode models --standalone`, 2026-12-21.
// OpenRouter entries appeared with a dummy environment key: catalog discovery is not authentication.
// No reasoning variants are qualified in the root TUI; never invent an effort list.
export const OPENCODE_MODEL_CHOICES: readonly { label: string; model: string; efforts: readonly string[]; verification: "live-verified" | "catalog-only"; login: "not-required" | "provider-key" | "unverified" }[] = [
  {"label": "big pickle", "model": "opencode/big-pickle", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "deepseek v4.1 flash free", "model": "opencode/deepseek-v4.1-flash-free", "efforts": [], "verification": "live-verified", "login": "not-required"},
  {"label": "flint v1.1 free", "model": "opencode/flint-v1.1-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "hy4 flash free", "model": "opencode/hy4-flash-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "iceman free", "model": "opencode/iceman-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "mimo v2.6 flash free", "model": "opencode/mimo-v2.6-flash-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "muse ember 1.1 free", "model": "opencode/muse-ember-1.1-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "nemotron 3.5 lightning free", "model": "opencode/nemotron-3.5-lightning-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "nemotron 3.5 super vl free", "model": "opencode/nemotron-3.5-super-vl-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "subq savant 1.4 free", "model": "opencode/subq-savant-1.4-free", "efforts": [], "verification": "catalog-only", "login": "unverified"},
  {"label": "openrouter/auto", "model": "openrouter/openrouter/auto", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "openrouter/free", "model": "openrouter/openrouter/free", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "anthropic/claude sonnet 5.5", "model": "openrouter/anthropic/claude-sonnet-5.5", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "openai/gpt 6.1 sol", "model": "openrouter/openai/gpt-6.1-sol", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "google/gemini 4 neon", "model": "openrouter/google/gemini-4-neon", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "moonshotai/kimi k3", "model": "openrouter/moonshotai/kimi-k3", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "z ai/glm 5.3:free", "model": "openrouter/z-ai/glm-5.3:free", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
  {"label": "google/gemma 4 31b it:free", "model": "openrouter/google/gemma-4-31b-it:free", "efforts": [], "verification": "catalog-only", "login": "provider-key"},
];
