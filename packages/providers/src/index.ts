// @kairos/providers: M8 section 7, outline 1.6. The adapter interface, the runtime capability
// manifest, the Codex full adapter, and the generic PTY adapter. Adapters are pure translation:
// they spawn nothing and write nothing.
export const packageName = "@kairos/providers";

export * from "./manifest.js";
export * from "./adapter.js";
export * from "./generic.js";
export * from "./codex.js";
export * from "./kimi.js";
export * from "./kimi-wire.js";
export * from "./claude.js";
export * from "./claude-transcript.js";
export * from "./hook-map.js";
export * from "./codex-rollout.js";
export * from "./codex-hooks.js";
export * from "./codex-hook-health.js";
export * from "./windows-access.js";
export * from "./placeholders.js";
export * from "./wait-reasons.js";
export * from "./permissions.js";
export * from "./launch-warnings.js";

export * from "./copilot.js";
export * from "./copilot-transcript.js";
export * from "./gemini.js";
export * from "./gemini-transcript.js";
export * from "./antigravity.js";
export * from "./antigravity-transcript.js";
export * from "./openrouter.js";
export * from "./openrouter-transcript.js";
export * from "./grok.js";
export * from "./grok-transcript.js";
export * from "./opencode.js";
export * from "./opencode-transcript.js";
export * from "./cursor.js";
