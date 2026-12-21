// KAI-152: provider fallback for Kairos's own model calls (core-agents/fallback.ts) and its settings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { callWithFallback, COOLDOWN_MS, ProviderCooldowns } from "../dist/core-agents/fallback.js";
import { ModelCallError } from "../dist/core-agents/model-call.js";
import { matchingModel, SETTING_DEFAULTS, settingProblem } from "../dist/core-agents/settings.js";

const HAIKU = { provider: "claude", model: "haiku", effort: "low" };
const request = { settings: HAIKU, message: "m", schema: {}, systemPrompt: "s" };
const order = ["claude", "codex", "copilot"];

function providers(failing) {
  const asked = [];
  return { asked, call: async ({ settings, timeoutMs }) => {
    asked.push(`${settings.provider}/${settings.model}${timeoutMs === undefined ? "" : `@${timeoutMs}`}`);
    const error = failing[settings.provider];
    if (error !== undefined) throw error;
    return { from: settings.provider };
  } };
}

test("the next provider answers on its small model, and the failed one rests", async () => {
  let now = 0;
  const cooldowns = new ProviderCooldowns(() => now);
  const failing = { claude: new ModelCallError("claude exited 1"), codex: new ModelCallError("codex exited 1") };
  const p = providers(failing);
  const traced = [];
  const options = { order, cooldowns, trace: (event, fields) => traced.push([event, fields.provider]) };
  const r = await callWithFallback(request, p.call, options);
  assert.deepEqual(r, { answer: { from: "copilot" }, model: { provider: "copilot", model: "claude-haiku-5.5", effort: "low" } });
  assert.deepEqual(p.asked, ["claude/haiku", "codex/gpt-6-luna", "copilot/claude-haiku-5.5"]);
  assert.deepEqual(traced, [["core.provider_failed", "claude"], ["core.provider_failed", "codex"], ["core.provider_fallback", "copilot"]]);
  p.asked.length = 0;
  await callWithFallback(request, p.call, options);
  assert.deepEqual(p.asked, ["copilot/claude-haiku-5.5"]);
  now = COOLDOWN_MS;
  delete failing.claude;
  p.asked.length = 0;
  assert.equal((await callWithFallback(request, p.call, options)).model.provider, "claude", "asked again once rested");
});

test("a provider left out of the order is never a fallback, and the agent's own provider is asked first", async () => {
  const p = providers({ codex: new ModelCallError("codex exited 1") });
  await callWithFallback({ ...request, settings: { provider: "codex", model: "gpt-6-luna", effort: "low" } }, p.call, { order: ["claude"], cooldowns: new ProviderCooldowns() });
  assert.deepEqual(p.asked, ["codex/gpt-6-luna", "claude/haiku"]);
  const only = providers({ claude: new ModelCallError("claude exited 1") });
  await assert.rejects(callWithFallback(request, only.call, { order: ["claude"], cooldowns: new ProviderCooldowns() }), /claude exited 1/);
});

test("a timeout moves on without resting the provider; with every provider resting, all are still asked", async () => {
  const cooldowns = new ProviderCooldowns();
  const p = providers({ claude: new ModelCallError("timed out after 30s", true) });
  await callWithFallback(request, p.call, { order, cooldowns });
  assert.equal(cooldowns.cooling("claude"), false);
  for (const provider of order) cooldowns.refused(provider);
  const all = providers({});
  assert.equal((await callWithFallback(request, all.call, { order, cooldowns })).model.provider, "claude");
});

test("a budget is shared: later calls get what is left, and none starts after it", async () => {
  let now = 0;
  const asked = [];
  const call = async ({ settings, timeoutMs }) => { asked.push([settings.provider, timeoutMs]); now += settings.provider === "claude" ? 10 : 25; throw new ModelCallError("no", true); };
  await assert.rejects(callWithFallback(request, call, { order, cooldowns: new ProviderCooldowns(() => now), budgetMs: 30, now: () => now }), /no/);
  assert.deepEqual(asked, [["claude", 30], ["codex", 20]]);
});

test("the settings: an order of known providers, each once, and a confidence from 0.3 to 1", async () => {
  assert.deepEqual(SETTING_DEFAULTS["models.provider_order"], order);
  assert.equal(SETTING_DEFAULTS["placement.match_confidence"], 0.6);
  for (const good of [["codex"], ["copilot", "claude"], ["antigravity", "kimi", "claude"], ["kimi"], null]) assert.equal(settingProblem("models.provider_order", good), null);
  for (const bad of [[], ["claude", "claude"], ["unknown"], "claude"]) assert.match(settingProblem("models.provider_order", bad), /models.provider_order must list/);
  for (const good of [0.3, 0.6, 1, null]) assert.equal(settingProblem("placement.match_confidence", good), null);
  for (const bad of [0, 1.2, "0.6"]) assert.match(settingProblem("placement.match_confidence", bad), /from 0.3 to 1/);
  assert.deepEqual(matchingModel({ ...SETTING_DEFAULTS, "models.provider_order": ["copilot"] }), { provider: "copilot", model: "claude-haiku-5.5", effort: "low" });
  assert.deepEqual(matchingModel({ ...SETTING_DEFAULTS, "models.provider_order": ["antigravity", "kimi", "codex"] }), { provider: "codex", model: "gpt-6-luna", effort: "low" });
  assert.deepEqual(matchingModel({ ...SETTING_DEFAULTS, "models.provider_order": ["antigravity", "kimi"] }), { provider: "claude", model: "haiku", effort: "low" }, "falls back to placement.provider when only non-core providers are listed");
  assert.equal(matchingModel({ ...SETTING_DEFAULTS, "placement.model": "sonnet" }).model, "sonnet");
  // Core-agent fallback skips non-core providers in models.provider_order.
  const p = providers({ claude: new ModelCallError("claude exited 1") });
  const r = await callWithFallback(request, p.call, { order: ["antigravity", "kimi", "codex"], cooldowns: new ProviderCooldowns() });
  assert.equal(r.model.provider, "codex");
  assert.deepEqual(p.asked, ["claude/haiku", "codex/gpt-6-luna"]);
});
