// Provider fallback for Kairos's own small model calls (the maintainer, 2026-12-16, KAI-152). When the
// provider a core agent runs on cannot answer (usage limit, not installed, signed out, an error, a
// timeout), the same request goes to the next provider in Settings › Provider order, on that
// provider's small model (settings.ts FALLBACK_MODELS).
//
// A provider that refused is skipped for COOLDOWN_MS, so a spent plan does not delay every call. The
// CLIs word limits differently and truncate or hide them, so any refusal counts, not only a limit.
// A timeout or an unreadable reply moves on too, but the provider is asked again next time.
import { ModelCallError, type ModelRequest } from "./model-call.js";
import { CORE_PROVIDERS, FALLBACK_MODELS, type CoreProvider, type ModelSettings } from "./settings.js";

export const COOLDOWN_MS = 5 * 60_000;

/** The providers that refused lately. kairosd's core agents, matcher, steward, cleaner, and QChat share one. */
export class ProviderCooldowns {
  readonly #until = new Map<string, number>();
  readonly #now: () => number;
  constructor(now: () => number = Date.now) { this.#now = now; }
  cooling(provider: string): boolean { return (this.#until.get(provider) ?? 0) > this.#now(); }
  refused(provider: string): void { this.#until.set(provider, this.#now() + COOLDOWN_MS); }
  answered(provider: string): void { this.#until.delete(provider); }
}

const isCoreProvider = (provider: string): provider is CoreProvider => (CORE_PROVIDERS as readonly string[]).includes(provider);

/** The models to try: the agent's own, then the rest of the order (core providers only), resting providers left out unless all are. */
export function fallbackChain(primary: ModelSettings, order: readonly string[], cooldowns: ProviderCooldowns): ModelSettings[] {
  const chain = [primary, ...order.filter((p): p is CoreProvider => p !== primary.provider && isCoreProvider(p)).map((provider) => ({ provider, ...FALLBACK_MODELS[provider] }))];
  const ready = chain.filter((m) => !cooldowns.cooling(m.provider));
  return ready.length > 0 ? ready : chain;
}

export interface FallbackOptions {
  order: readonly string[];
  cooldowns: ProviderCooldowns;
  trace?: ((event: string, fields: object) => void) | undefined;
  /** Stop starting calls after this long, and cut the last one to what is left. Default: each call has its own timeout only. */
  budgetMs?: number;
  now?: () => number;
}

export interface FallbackAnswer {
  answer: Record<string, unknown>;
  /** The model that answered. */
  model: ModelSettings;
}

/** One request, asked of each model in turn until one answers. Throws the first model's error when none does. */
export async function callWithFallback(request: ModelRequest, call: (request: ModelRequest) => Promise<Record<string, unknown>>, options: FallbackOptions): Promise<FallbackAnswer> {
  const now = options.now ?? Date.now;
  const started = now();
  let first: unknown;
  for (const model of fallbackChain(request.settings, options.order, options.cooldowns)) {
    const left = options.budgetMs === undefined ? undefined : options.budgetMs - (now() - started);
    if (left !== undefined && left <= 0) break;
    try {
      const answer = await call({ ...request, settings: model, ...(left === undefined ? {} : { timeoutMs: left }) });
      options.cooldowns.answered(model.provider);
      if (model.provider !== request.settings.provider) options.trace?.("core.provider_fallback", { from: request.settings.provider, provider: model.provider, model: model.model });
      return { answer, model };
    } catch (error) {
      first ??= error;
      if (!(error instanceof ModelCallError && error.retryable)) options.cooldowns.refused(model.provider);
      options.trace?.("core.provider_failed", { provider: model.provider, model: model.model, message: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }
  throw first ?? new ModelCallError("no provider answered in time", true);
}
