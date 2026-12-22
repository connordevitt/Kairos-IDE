// agent.report kind "observation" (M4 sections 5.2 and 6.6, M8 section 8.1; outline 1.9, KAI-036's
// hand-off): kairosd's sink for Kairos-owned provider hooks. A hook command (for Codex,
// packages/providers/hooks/codex-hook-client.mjs) says hello as role `hook` with its runtime's hook
// token, then sends one observation. The server already refused anything but a hook-token
// connection bound to this body's (session_id, runtime_epoch) (E_RUNTIME_TOKEN); this sink checks
// the binding again, then:
//   1. the provider adapter's normalizeHook builds the observation, or rejects it (E_INVALID_ARGUMENT,
//      nothing written);
//   2. the status engine (packages/domain/src/status/, read, never forked) ranks it on this
//      generation's tracker, under the session policy withHookHealth(statusPolicyFor(entry), health);
//   3. storage records it, and the transition it won with its attention, in one transaction
//      (session.record_observation, Telemetry: `apply`, no receipt);
//   4. the hook source's health moves pending -> trusted (onHookObservation).
// M8 section 8.3 rule 8: corroboration changes how a status renders, never which state wins. The
// sink never answers a provider's request (M12): the hook client's stdout stays empty.
import { randomUUID } from "node:crypto";
import { advance, makeObservation, recordObservation, snapshotOf, startTracker, statusAt, viewAt, type AgentStatusInputs, type Observation, type AttentionRecord, type CapturedStatusInputs, type RecordObservationResult, type SessionRow, type StatusCaptureTarget, type StatusPolicy, type StatusTracker, type StatusView } from "@kairos/domain";
import { kspError } from "@kairos/ksp/ksp";
import {
  claudeAdapter,
  codexAdapter,
  copilotAdapter,
  antigravityAdapter,
  openrouterAdapter,
  grokAdapter,
  opencodeAdapter,
  geminiAdapter,
  isRejection,
  kimiAdapter,
  loadManifest,
  onHookObservation,
  onLaunchOutput,
  selectEntry,
  startHookHealth,
  stateMapFor,
  statusPolicyFor,
  unknownEntry,
  withHookHealth,
  type HookHealthState,
  type ManifestEntry,
  type ProviderAdapter,
  type TranscriptPrompt,
} from "@kairos/providers";
import { failWith, type HandlerRegistry, type RuntimeBinding } from "./handlers.js";
import type { StorageCodeMap } from "./identity.js";
import { offerStatus, type ResolvedStatusFrame, type StatusGenerationKey, type StatusInvalidationReason, type StatusResolutionObserver } from "./status-source.js";

/** The part of @kairos/storage's Storage the sink uses. */
export interface ObservationStorage {
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
  apply(name: string, args: unknown): Promise<{ result: unknown }>;
}

export type GenerationKey = { session_id: string; runtime_epoch: number };

/** What the sink holds for one runtime generation. Memory only: the observations table is the record. */
interface Generation {
  /** Null until the first report names the provider, for a generation `launch` never registered. */
  entry: ManifestEntry | null;
  health: HookHealthState;
  tracker: StatusTracker | null;
  /** Reports for one generation run one at a time, in arrival order (each hook is its own connection). */
  queue: Promise<unknown>;
  output: string;
  /** The heuristic sampler's last `head_seq` for this generation (section 8.3). */
  headSeq?: number;
  /** KAI-105: section 8.3's expiry trigger, set for the tracker's next time boundary (its cancel). */
  expiry?: (() => void) | null;
  promptIds?: Set<string>;
}

export interface AgentStatusSnapshot {
  status: StatusView | null;
  status_runtime: { session_id: string; runtime_epoch: number; runtime_id: string } | null;
  attention: AttentionRecord[];
  latest_completion: Record<string, unknown> | null;
}

/** An idle report this close to the end of a process may be its shutdown, not a finished turn. */
const SHUTDOWN_IDLE_MS = 10_000;

export interface HookSinkOptions {
  storage: ObservationStorage;
  codes: StorageCodeMap;
  /** Adapters with a Kairos-owned hook source, by provider. Default: Codex. */
  adapters?: Readonly<Record<string, ProviderAdapter>>;
  /**
   * The entry for a generation the coordinator never registered with `launch` (no probed version).
   * Default: the provider's unknown entry, whose hook source ranks nothing (manifest rule 2).
   */
  defaultEntry?: (provider: string) => ManifestEntry;
  now?: () => number;
  /** Optional telemetry ports. They never decide state, delay a report, or escape failures. */
  observer?: StatusResolutionObserver;
  sourceInstance?: string;
  dropped?: (reason: "notification_failed" | "capture_failed") => void;
  /**
   * KAI-088 decision D1: receives the user's typed UserPromptSubmit input after its observation
   * commits. Fire-and-forget: it never delays, fails, or changes the report. Observations never
   * carry the text; it is peeled off before the adapter normalizes the payload.
   */
  userPrompt?: (prompt: UserPromptReport) => void;
  /**
   * KAI-105: the transcript driver. Each accepted hook observation names the provider conversation it
   * came from (`detail.provider_session_id`), so the driver follows a `/clear` to the new file and
   * reads the transcript at once, which is how a turn-end hook gets its corroboration (rule 8).
   */
  hookSeen?: (key: GenerationKey, providerSessionId: string | null) => void;
  /** KAI-105: each registered generation's start (launch or adoption) and end, for the transcript driver. */
  generations?: { started(key: GenerationKey, entry: ManifestEntry): void; ended(key: GenerationKey): void };
  /** Tests: replaces setTimeout for the section 8.3 expiry trigger. Returns a cancel function. */
  timer?: (fire: () => void, ms: number) => () => void;
}

/** One user prompt a Kairos-owned hook reported (the hook client's `user_prompt`). */
export type UserPromptReport = {
  session_id: string;
  runtime_epoch: number;
  agent_id: string;
  task_id: string;
  provider: string;
  received_at: number;
  text: string;
  truncated: boolean;
};

/** Removes `user_prompt` and `user_prompt_truncated` from a raw observation, so storage never sees them. */
export function peelUserPrompt(raw: unknown): { observation: unknown; prompt: { text: string; truncated: boolean } | null } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { observation: raw, prompt: null };
  const record = raw as Record<string, unknown>;
  if (!Object.hasOwn(record, "user_prompt") && !Object.hasOwn(record, "user_prompt_truncated")) return { observation: raw, prompt: null };
  const { user_prompt: text, user_prompt_truncated: truncated, ...rest } = record;
  const prompt = record["hook_event_name"] === "UserPromptSubmit" && typeof text === "string" ? { text, truncated: truncated === true } : null;
  return { observation: rest, prompt };
}

export type ObservationResponse = { kind: "observation"; observation_id: string; effect: "transition" | "refresh" | "ignored" };

/** The tracker keeps this many recent observations; the engine ranks the newest per source. */
const TRACKER_OBSERVATIONS = 64;
const LAUNCH_OUTPUT_CAP = 65_536;

const keyOf = (k: GenerationKey): string => `${k.session_id}:${k.runtime_epoch}`;
const refuseToken = (): never => failWith(kspError("E_RUNTIME_TOKEN", "this runtime token does not allow that request"));

export class HookObservationSink {
  readonly #options: HookSinkOptions;
  readonly #adapters: Readonly<Record<string, ProviderAdapter>>;
  readonly #generations = new Map<string, Generation>();
  readonly #now: () => number;
  readonly #sourceInstance: string;
  #captureEntries: readonly ManifestEntry[] | null = null;
  #sequence = 0;
  #stopped = false;

  constructor(options: HookSinkOptions) {
    this.#options = options;
    this.#adapters = options.adapters ?? { codex: codexAdapter, copilot: copilotAdapter, gemini: geminiAdapter, antigravity: antigravityAdapter, openrouter: openrouterAdapter, grok: grokAdapter, opencode: opencodeAdapter, kimi: kimiAdapter, claude: claudeAdapter };
    this.#now = options.now ?? Date.now;
    this.#sourceInstance = options.sourceInstance ?? randomUUID();
  }

  /**
   * The coordinator (outline 1.7) registers each generation it launches with the probed manifest
   * entry. Hook health starts `pending`; any earlier generation of the session is dropped.
   */
  launch(key: GenerationKey, entry: ManifestEntry, restoredHealth?: HookHealthState): void {
    for (const [k, dropped] of this.#generations) {
      if (k === keyOf(key) || !k.startsWith(`${key.session_id}:`)) continue;
      dropped.expiry?.();
      this.#generations.delete(k);
      try { this.#options.generations?.ended({ session_id: key.session_id, runtime_epoch: Number(k.slice(key.session_id.length + 1)) }); } catch { /* A driver never fails a launch. */ }
    }
    const previous = this.#generations.get(keyOf(key));
    if (previous !== undefined) {
      previous.entry = entry;
      if (restoredHealth?.health === "unavailable") previous.health = restoredHealth;
      this.#invalidated(key, "adopted");
      try { this.#options.generations?.started(key, entry); } catch { /* A driver never fails a launch. */ }
      return;
    }
    this.#generations.set(keyOf(key), { entry, health: restoredHealth?.health === "unavailable" ? restoredHealth : startHookHealth(), tracker: null, queue: Promise.resolve(), output: "" });
    this.#invalidated(key, "adopted");
    try { this.#options.generations?.started(key, entry); } catch { /* A driver never fails a launch. */ }
  }

  /** The launch's first output (stderr, or PTY output for the TUI). Codex's "ignoring ... hooks" warning makes the hook source unavailable. */
  launchOutput(key: GenerationKey, output: string): HookHealthState | null {
    const generation = this.#generations.get(keyOf(key));
    if (generation === undefined) return null;
    generation.output = (generation.output + output).slice(0, LAUNCH_OUTPUT_CAP);
    const previous = generation.health;
    generation.health = onLaunchOutput(generation.health, generation.output);
    if (previous.health !== generation.health.health) this.#invalidated(key, "policy_changed");
    return generation.health;
  }

  health(key: GenerationKey): HookHealthState | null {
    return this.#generations.get(keyOf(key))?.health ?? null;
  }

  /** Identity snapshots use the durable rows and the same manifest/health policy as reports. */
  async snapshot(agentId: string): Promise<AgentStatusSnapshot> {
    const input = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: agentId });
    if (input.session === null || input.tracker === null) return { status: null, status_runtime: null, attention: input.attention, latest_completion: input.latest_completion };
    const provider = (await this.#read<{ provider: string } | null>("agent.get", { agent_id: agentId }))?.provider ?? "unknown";
    const at = this.#now();
    const policy = this.#policy(input.session.id, input.session.epoch, provider);
    const status = viewAt(input.tracker, at, policy);
    // Public reads never await an optional writer/telemetry capture. The bounded bridge may
    // re-evaluate coherently on this existing opportunity, without claiming it is this read.
    this.#invalidated({ session_id: input.session.id, runtime_epoch: input.session.epoch }, "evaluated");
    return { status, status_runtime: { session_id: input.session.id, runtime_epoch: input.session.epoch, runtime_id: input.session.runtime_id }, attention: input.attention, latest_completion: input.latest_completion };
  }

  /** Passive, coherent feedback capture. It neither emits samples nor changes public reads. */
  async captureResolved(agentId: string): Promise<ResolvedStatusFrame | null> {
    const capture = await this.#capture({ agent_id: agentId });
    return capture === null ? null : this.#frame(capture, this.#now());
  }

  async captureGeneration(key: StatusGenerationKey): Promise<ResolvedStatusFrame | null> {
    const capture = await this.#capture({ session_id: key.session_id, runtime_epoch: key.runtime_epoch,
      ...(key.runtime_id === undefined ? {} : { runtime_id: key.runtime_id }) });
    return capture === null ? null : this.#frame(capture, this.#now());
  }

  /** The caller must have awaited the decorated storage result's COMMIT first. */
  committed(capture: CapturedStatusInputs): void {
    this.#notifyCapture(capture, this.#now());
  }

  /** The generation ended: its tokens are revoked (M8 section 8.4), so nothing more arrives for it. */
  end(key: GenerationKey): void {
    this.#generations.get(keyOf(key))?.expiry?.();
    this.#invalidated(key, "ended");
    this.#generations.delete(keyOf(key));
    try { this.#options.generations?.ended(key); } catch { /* A driver never fails an end. */ }
  }

  /** One agent.report observation from a bound hook connection. */
  async report(binding: RuntimeBinding, body: Record<string, unknown>): Promise<ObservationResponse> {
    // M4 section 5.2, checked again here: a hook token, for this body's runtime.
    if (binding.kind !== "hook" || body["session_id"] !== binding.session_id || body["runtime_epoch"] !== binding.runtime_epoch) return refuseToken();
    const key = { session_id: binding.session_id, runtime_epoch: binding.runtime_epoch };
    const generation = this.#generationFor(key);
    const run = async (): Promise<ObservationResponse> => this.#report(key, generation, body["observation"]);
    const next = generation.queue.then(run, run);
    generation.queue = next.catch(() => undefined);
    return next;
  }

  async #report(key: GenerationKey, generation: Generation, raw: unknown): Promise<ObservationResponse> {
    const session = await this.#read<(SessionRow & { ksp_state: string }) | null>("session.get", { session_id: key.session_id });
    // A binding whose generation is gone or replaced is a revoked token (M4 section 5.2).
    if (session === null || session.epoch !== key.runtime_epoch) return refuseToken();
    const agent = await this.#read<{ provider: string; provider_session_id: string | null } | null>("agent.get", { agent_id: session.agent_id });
    if (agent === null) return refuseToken();
    const adapter = this.#adapters[agent.provider];
    if (adapter === undefined) {
      // KAI-103: Claude runs through the generic adapter with one Kairos-owned hook, a prompt-only
      // UserPromptSubmit (launch/runtime.ts claudePromptHook). Its event is never a status source:
      // the prompt goes to the userPrompt port and nothing is recorded or ranked.
      const peeledOnly = peelUserPrompt(raw);
      if (peeledOnly.prompt !== null && this.#options.userPrompt !== undefined) {
        const report: UserPromptReport = { session_id: key.session_id, runtime_epoch: key.runtime_epoch, agent_id: session.agent_id,
          task_id: session.task_id, provider: agent.provider, received_at: this.#now(), text: peeledOnly.prompt.text, truncated: peeledOnly.prompt.truncated };
        try { this.#options.userPrompt(report); } catch { /* Capture never fails a report (M6 section 4.1). */ }
        return { kind: "observation", observation_id: randomUUID(), effect: "ignored" };
      }
      return failWith(kspError("E_INVALID_ARGUMENT", `provider ${agent.provider} has no Kairos-owned hook source`));
    }
    // A generation the coordinator never registered gets the provider's default entry (manifest rule 2).
    generation.entry ??= this.#options.defaultEntry?.(agent.provider) ?? unknownEntry(agent.provider, null, "macos");
    const entry = generation.entry;
    const now = this.#now();
    const peeled = peelUserPrompt(raw);
    const obs = adapter.normalizeHook(peeled.observation, entry, {
      session_id: key.session_id,
      runtime_epoch: key.runtime_epoch,
      received_at: now,
      provider_session_id: agent.provider_session_id,
    });
    if (isRejection(obs)) return failWith(kspError("E_INVALID_ARGUMENT", `hook observation rejected: ${obs.reason}`));
    const response = await this.#rank(key, generation, session, obs, now, entry);
    generation.health = onHookObservation(generation.health, true);
    if (peeled.prompt !== null && obs.detail?.["subagent"] !== true && this.#options.userPrompt !== undefined) {
      const report: UserPromptReport = { session_id: key.session_id, runtime_epoch: key.runtime_epoch, agent_id: session.agent_id,
        task_id: session.task_id, provider: agent.provider, received_at: now, text: peeled.prompt.text, truncated: peeled.prompt.truncated };
      try { this.#options.userPrompt(report); } catch { /* Capture never fails a report (M6 section 4.1). */ }
    }
    const conversation = typeof obs.detail?.["provider_session_id"] === "string" ? (obs.detail["provider_session_id"] as string) : null;
    // M8 section 3.4: a Claude SessionStart names the provider conversation; the first one binds it.
    // A `/clear` or compaction SessionStart names a later conversation, never the first one.
    // KAI-159: a Codex SessionStart names its thread (`thread_id`); the main agent's first one binds it,
    // so a Codex agent whose rollout was never located (KAI-157) still resumes by id.
    const startedHere = obs.detail?.["source"] === "startup" || obs.detail?.["source"] === "resume";
    const codexThread = agent.provider === "codex" && typeof obs.detail?.["thread_id"] === "string" && obs.detail["subagent"] !== true ? (obs.detail["thread_id"] as string) : null;
    const binds = obs.detail?.["subagent"] === true ? null : conversation ?? codexThread;
    if (binds !== null && obs.channel.endsWith(":hook:SessionStart") && (startedHere || agent.provider === "copilot") && agent.provider_session_id === null) await this.#bind(session.agent_id, binds);
    try { this.#options.hookSeen?.(key, conversation); } catch { /* The driver never fails a report. */ }
    return response;
  }

  /**
   * KAI-105: an observation from a coordinator-internal source (the transcript driver or the
   * heuristic sampler, M8 section 8.1), ranked and recorded exactly like a hook report but with no
   * token: it never leaves kairosd. A generation the coordinator never registered records nothing.
   */
  async observe(key: GenerationKey, obs: Observation): Promise<ObservationResponse | null> {
    if (obs.source === "hook" || obs.session_id !== key.session_id || obs.runtime_epoch !== key.runtime_epoch) return null;
    const generation = this.#generations.get(keyOf(key));
    if (generation === undefined || generation.entry === null) return null;
    const run = async (): Promise<ObservationResponse | null> => {
      const session = await this.#read<(SessionRow & { ksp_state: string }) | null>("session.get", { session_id: key.session_id });
      if (session === null || session.epoch !== key.runtime_epoch) return null;
      return this.#rank(key, generation, session, obs, this.#now(), generation.entry!);
    };
    const next = generation.queue.then(run, run);
    generation.queue = next.catch(() => undefined);
    return next.catch(() => null);
  }

  /** Coordinator-only transcript capture: never registered as a KSP request or observation field. */
  async transcriptPrompt(key: GenerationKey, prompt: TranscriptPrompt): Promise<void> {
    const generation = this.#generations.get(keyOf(key));
    // Providers whose prompts reach Kairos only through their transcript (no UserPromptSubmit hook).
    const entry = generation?.entry;
    const provider = entry?.provider;
    if (generation === undefined || entry == null || (provider !== "copilot" && provider !== "gemini" && provider !== "antigravity" && provider !== "openrouter" && provider !== "grok" && provider !== "opencode") || !statusPolicyFor(entry).sources.transcript.enabled || !this.#options.userPrompt) return;
    if (!/^[0-9a-f-]{36}$/i.test(prompt.event_id) || !Number.isFinite(prompt.observed_at) || typeof prompt.text !== "string" || Buffer.byteLength(prompt.text) > 65_536) return;
    const session = await this.#read<(SessionRow & { ksp_state: string }) | null>("session.get", { session_id: key.session_id });
    if (session === null || session.epoch !== key.runtime_epoch) return;
    const agent = await this.#read<{ provider: string; provider_session_id: string | null } | null>("agent.get", { agent_id: session.agent_id });
    if (agent?.provider !== provider || agent.provider_session_id !== prompt.provider_session_id) return;
    const seen = generation.promptIds ??= new Set();
    if (seen.has(prompt.event_id)) return;
    seen.add(prompt.event_id);
    if (seen.size > 5_000) seen.delete(seen.values().next().value!);
    try { this.#options.userPrompt({ ...key, agent_id: session.agent_id, task_id: session.task_id, provider, received_at: prompt.observed_at, text: prompt.text, truncated: prompt.truncated }); } catch { /* Capture never fails a status read. */ }
  }

  /**
   * M8 section 8.3: the heuristic sampler's step for one generation. Only when the best unexpired
   * source is `process` does a `head_seq` change become an activity annotation; a heuristic never
   * sets a state (rule 5). It records only when the annotation changes or would expire before the
   * next sample, so a quiet agent costs one write per expiry window, not one per sample.
   */
  async sampleHeuristic(key: GenerationKey, headSeq: number, intervalMs: number): Promise<"recorded" | "skipped"> {
    const generation = this.#generations.get(keyOf(key));
    if (generation === undefined || generation.entry === null) return "skipped";
    const previous = generation.headSeq ?? null;
    generation.headSeq = headSeq;
    const at = this.#now();
    const policy = withHookHealth(statusPolicyFor(generation.entry), generation.health);
    // The durable tracker: a generation with no hook or transcript report has none in memory.
    const session = await this.#read<(SessionRow & { ksp_state: string }) | null>("session.get", { session_id: key.session_id }).catch(() => null);
    if (session === null || session.epoch !== key.runtime_epoch) return "skipped";
    const saved = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: session.agent_id }).catch(() => null);
    if (saved === null || (saved.session !== null && saved.session.epoch !== key.runtime_epoch)) return "skipped";
    const tracker = synced(saved.tracker ?? generation.tracker ?? startTracker(key.session_id, key.runtime_epoch, session.created_at), session);
    if (!tracker.snapshot.live) return "skipped";
    const view = statusAt(tracker, at, policy).view;
    if (view.source !== "process") return "skipped";
    const activity = previous !== null && headSeq > previous ? "output_recent" : "quiet";
    const last = [...tracker.observations].reverse().find((o) => o.source === "heuristic") ?? null;
    if (last !== null && last.activity === activity && last.expires_at !== null && last.expires_at > at + 2 * intervalMs) return "skipped";
    const obs = makeObservation({ ...key, source: "heuristic", channel: "pty:head_seq", observed_at: at, activity, detail: { head_seq: headSeq } }, policy);
    return (await this.observe(key, obs)) === null ? "skipped" : "recorded";
  }

  /** Daemon shutdown: cancels every expiry timer; nothing re-arms after this. */
  stop(): void {
    this.#stopped = true;
    for (const generation of this.#generations.values()) generation.expiry?.();
  }

  /**
   * Where a restarted coordinator resumes a generation's transcript: just after the newest transcript
   * record it already holds, so records written while it was down still count. Null: none held.
   */
  async transcriptResumePoint(key: GenerationKey): Promise<number | null> {
    const session = await this.#read<SessionRow | null>("session.get", { session_id: key.session_id }).catch(() => null);
    if (session === null || session.epoch !== key.runtime_epoch) return null;
    const saved = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: session.agent_id }).catch(() => null);
    const times = (saved?.tracker?.observations ?? []).filter((o) => o.source === "transcript" && o.runtime_epoch === key.runtime_epoch).map((o) => o.observed_at);
    return times.length === 0 ? null : Math.max(...times) + 1;
  }

  /**
   * Whether this generation's newest status report said the agent was idle, with no transcript record
   * after it. For a generation that ended at `endedAt`, a report from its last seconds proves nothing:
   * agy also reports idle when a SIGTERM ends it in the middle of a turn (KAI-218 evidence B20).
   */
  async reportedIdle(key: GenerationKey, endedAt = Infinity): Promise<boolean> {
    const session = await this.#read<SessionRow | null>("session.get", { session_id: key.session_id }).catch(() => null);
    if (session === null || session.epoch !== key.runtime_epoch) return false;
    const saved = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: session.agent_id }).catch(() => null);
    const held = (saved?.tracker?.observations ?? []).filter((o) => o.session_id === key.session_id && o.runtime_epoch === key.runtime_epoch);
    const newest = (source: string) => held.filter((o) => o.source === source).reduce<(typeof held)[number] | null>((a, b) => (a === null || b.observed_at >= a.observed_at ? b : a), null);
    const report = newest("hook");
    return report?.provider_state === "idle" && report.observed_at < endedAt - SHUTDOWN_IDLE_MS && report.observed_at >= (newest("transcript")?.observed_at ?? 0);
  }

  /** M8 section 3.4, for the transcript driver: binds the conversation when the agent has none. */
  async bindIdentity(key: GenerationKey, providerSessionId: string): Promise<void> {
    if (!this.#generations.has(keyOf(key))) return;
    const session = await this.#read<SessionRow | null>("session.get", { session_id: key.session_id }).catch(() => null);
    if (session === null || session.epoch !== key.runtime_epoch) return;
    const agent = await this.#read<{ provider_session_id: string | null } | null>("agent.get", { agent_id: session.agent_id }).catch(() => null);
    if (agent === null || agent.provider_session_id !== null) return;
    await this.#bind(session.agent_id, providerSessionId);
  }

  async #bind(agentId: string, providerSessionId: string): Promise<void> {
    try { await this.#options.storage.apply("agent.bind_provider_identity", { agent_id: agentId, provider_session_id: providerSessionId }); }
    catch { /* Identity is set-once and never fails a status report. */ }
  }

  /** A live generation's recorded launch: what the transcript driver needs to locate its file. */
  entry(key: GenerationKey): ManifestEntry | null {
    return this.#generations.get(keyOf(key))?.entry ?? null;
  }

  async #rank(key: GenerationKey, generation: Generation, session: SessionRow & { ksp_state: string }, obs: Observation, now: number, entry: ManifestEntry): Promise<ObservationResponse> {
    // Completion and process transitions can commit outside this sink between reports. Their
    // durable provenance/driven_at must win over memory, including after a coordinator restart.
    const saved = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: session.agent_id });
    if (saved.session !== null && saved.session.epoch !== key.runtime_epoch) return refuseToken();
    const tracker = synced(saved.tracker ?? generation.tracker ?? startTracker(key.session_id, key.runtime_epoch, session.created_at), session);
    const policy = withHookHealth(statusPolicyFor(entry), generation.health);
    const step = recordObservation(tracker, obs, now, policy, stateMapFor(entry));
    // KAI-105: a waiting_input entry carries the engine's wait reason, which names the M20 record idle or question.
    const waitReason = step.record.effect === "transition" && step.tracker.snapshot.state === "waiting_input" ? viewAt(step.tracker, now, policy).wait_reason : null;
    const transition = step.record.effect === "transition" ? { expected_revision: session.revision, ...(waitReason === null ? {} : { wait_reason: waitReason }) } : null;
    const outcome = (await this.#write({ observation: step.record.observation, transition,
      ...(this.#options.observer === undefined ? {} : { capture_status: true }),
      resolution: { expected_revision: session.revision, driven_at: Number.isFinite(step.tracker.driven_at) ? step.tracker.driven_at : null },
    })) as RecordObservationResult & { status_capture?: CapturedStatusInputs | null; status_capture_failed?: boolean };
    if (outcome.stale) return refuseToken();
    const applied = transition === null || outcome.applied;
    // A transition storage did not apply (the session moved first) leaves the state to the next sync.
    const kept = applied ? step.tracker : { ...tracker, observations: step.tracker.observations };
    generation.tracker = { ...kept, observations: kept.observations.slice(-TRACKER_OBSERVATIONS) };
    this.#armExpiry(key, generation, policy);
    if (outcome.status_capture_failed) this.#drop("capture_failed");
    if (outcome.status_capture != null) this.#notifyCapture(outcome.status_capture, this.#now());
    return { kind: "observation", observation_id: outcome.observation_id, effect: applied ? step.record.effect : "ignored" };
  }

  /**
   * M8 section 8.3: the resolver re-resolves when an observation arrives or an expiry fires. Without
   * this trigger an expired hook `running` never lets an already-recorded, newer lower-ranked turn end
   * (Claude's transcript interrupt) drive the machine. One timer per generation, at the tracker's next
   * time boundary; the re-resolve runs on the generation's report queue, so it never races a report.
   */
  #armExpiry(key: GenerationKey, generation: Generation, policy: StatusPolicy): void {
    generation.expiry?.();
    generation.expiry = null;
    const tracker = generation.tracker;
    if (tracker === null || this.#stopped || this.#generations.get(keyOf(key)) !== generation) return;
    const now = this.#now();
    const next = nextBoundary(tracker, policy, now);
    if (next === null) return;
    const fire = () => {
      generation.expiry = null;
      const run = () => this.#expire(key, generation);
      generation.queue = generation.queue.then(run, run).catch(() => undefined);
    };
    const ms = Math.min(Math.max(0, next - now) + 5, 2_147_000_000);
    if (this.#options.timer !== undefined) {
      generation.expiry = this.#options.timer(fire, ms);
      return;
    }
    const handle = setTimeout(fire, ms);
    handle.unref?.();
    generation.expiry = () => clearTimeout(handle);
  }

  async #expire(key: GenerationKey, generation: Generation): Promise<void> {
    if (this.#generations.get(keyOf(key)) !== generation || generation.entry === null) return;
    const session = await this.#read<(SessionRow & { ksp_state: string }) | null>("session.get", { session_id: key.session_id });
    if (session === null || session.epoch !== key.runtime_epoch) return;
    const saved = await this.#read<AgentStatusInputs>("attention.status_inputs", { agent_id: session.agent_id });
    if (saved.session !== null && saved.session.epoch !== key.runtime_epoch) return;
    const tracker = synced(saved.tracker ?? generation.tracker ?? startTracker(key.session_id, key.runtime_epoch, session.created_at), session);
    const policy = withHookHealth(statusPolicyFor(generation.entry), generation.health);
    const now = this.#now();
    const step = advance(tracker, now, policy);
    if (step.tracker.snapshot.state !== tracker.snapshot.state) {
      // The observation that now wins, recorded again through the same revision-checked write as a
      // report (#rank): a session moved by a completion or attention.set in between is left alone.
      const origin = step.tracker.origin;
      const winner = tracker.observations.find((o) => o.source === origin.source && o.channel === origin.channel && o.observed_at === origin.at && o.state === step.tracker.snapshot.state);
      if (winner !== undefined) {
        await this.#rank(key, generation, session, { ...winner, observation_id: null, received_at: now, detail: { ...(winner.detail ?? {}), reresolved_at_expiry: true } }, now, generation.entry);
        this.#invalidated(key, "committed");
        return; // #rank re-armed the timer.
      }
    }
    generation.tracker = { ...step.tracker, observations: step.tracker.observations.slice(-TRACKER_OBSERVATIONS) };
    this.#armExpiry(key, generation, policy);
  }

  #generationFor(key: GenerationKey): Generation {
    const k = keyOf(key);
    let generation = this.#generations.get(k);
    if (generation === undefined) {
      generation = { entry: null, health: startHookHealth(), tracker: null, queue: Promise.resolve(), output: "" };
      this.#generations.set(k, generation);
    }
    return generation;
  }

  #policy(sessionId: string, epoch: number, provider: string): StatusPolicy {
    const generation = this.#generations.get(keyOf({ session_id: sessionId, runtime_epoch: epoch }));
    const entry = generation?.entry ?? this.#options.defaultEntry?.(provider) ?? unknownEntry(provider, null, "macos");
    return withHookHealth(statusPolicyFor(entry), generation?.health ?? startHookHealth());
  }

  #capturedPolicy(capture: CapturedStatusInputs): StatusPolicy {
    const recorded = capture.policy_inputs;
    // Only exact recorded launch provenance can select a known policy. Memory may have
    // changed or ended since this transaction; it cannot amend a historical capture.
    const entry = recorded.provider === capture.ref.provider
      ? selectEntry(this.#captureEntries ??= loadManifest(), recorded.provider, recorded.version, "macos") ?? unknownEntry(recorded.provider, recorded.version, "macos")
      : unknownEntry(capture.ref.provider, null, "macos");
    return withHookHealth(statusPolicyFor(entry), {
      health: recorded.hooks === "enabled" ? recorded.health ?? "pending" : "unavailable",
      reason: null,
    });
  }

  #frame(capture: CapturedStatusInputs, at: number): ResolvedStatusFrame {
    const policy = this.#capturedPolicy(capture);
    const tracker = capture.inputs.tracker!;
    const view = structuredClone(viewAt(tracker, at, policy));
    if (view.completion !== null) Object.freeze(view.completion);
    return Object.freeze({ ref: Object.freeze({ ...capture.ref }), session_revision: capture.session_revision,
      observation_cursor: capture.observation_cursor, input_stamp: capture.input_stamp, resolved_at: at,
      delivery: Object.freeze({ source_instance: this.#sourceInstance, sequence: ++this.#sequence }),
      shown_arm: "control", arms: Object.freeze({ control: Object.freeze(view) }), next_boundary_at: nextBoundary(tracker, policy, at) });
  }

  #drop(reason: "notification_failed" | "capture_failed"): void {
    try { this.#options.dropped?.(reason); } catch { /* Diagnostics are optional too. */ }
  }

  #notify(frame: ResolvedStatusFrame): void {
    offerStatus(this.#options.observer?.resolved, frame, () => this.#drop("notification_failed"));
  }

  #notifyCapture(capture: CapturedStatusInputs, at: number): void {
    try { this.#notify(this.#frame(capture, at)); } catch { this.#drop("capture_failed"); }
  }

  #invalidated(key: GenerationKey, reason: StatusInvalidationReason): void {
    offerStatus(this.#options.observer === undefined ? undefined : (value: GenerationKey) => this.#options.observer!.invalidated(value, reason),
      { ...key }, () => this.#drop("notification_failed"));
  }

  async #capture(target: StatusCaptureTarget): Promise<CapturedStatusInputs | null> {
    try { return (await this.#options.storage.apply("attention.capture_status", target)).result as CapturedStatusInputs | null; }
    catch (error) { return this.#mapped(error); }
  }

  async #read<T>(name: string, params: unknown): Promise<T> {
    try {
      return await this.#options.storage.query<T>(name, params);
    } catch (error) {
      return this.#mapped(error);
    }
  }

  async #write(args: unknown): Promise<unknown> {
    try {
      return (await this.#options.storage.apply("session.record_observation", args)).result;
    } catch (error) {
      return this.#mapped(error);
    }
  }

  /** M5 section 5.3: a storage refusal keeps its mapped KSP code; a domain refusal keeps its E_* code. */
  #mapped(error: unknown): never {
    const code = (error as { code?: unknown }).code;
    const ksp = typeof code === "string" ? (this.#options.codes[code]?.ksp ?? (code.startsWith("E_") ? code : undefined)) : undefined;
    if (ksp !== undefined) return failWith(kspError(ksp, `storage: ${(error as Error).message}`));
    throw error;
  }
}

/** Existing resolver time boundaries only. This returns data and never schedules a timer. */
function nextBoundary(tracker: StatusTracker, policy: StatusPolicy, at: number): number | null {
  if (!tracker.snapshot.live) return null;
  let next = Number.POSITIVE_INFINITY;
  const consider = (time: number | null) => { if (time !== null && Number.isFinite(time) && time > at) next = Math.min(next, time); };
  for (const observation of tracker.observations) {
    if (!policy.sources[observation.source].enabled) continue;
    consider(observation.observed_at);
    consider(observation.expires_at);
    if (observation.source === "hook" && observation.ends !== null) consider(observation.observed_at + policy.sources.hook.expiry_seconds * 1000);
  }
  return Number.isFinite(next) ? next : null;
}

/**
 * The runtime machine's state lives in storage; other writers (process triggers, attention.set,
 * completions) move it too. Before ranking, the tracker takes the stored snapshot.
 */
function synced(tracker: StatusTracker, session: SessionRow): StatusTracker {
  const stored = snapshotOf(session);
  const now = tracker.snapshot;
  if (now.state === stored.state && now.live === stored.live && now.terminating === stored.terminating) return tracker;
  return { ...tracker, snapshot: stored, since: session.updated_at, origin: { source: "process", channel: "kairosd:storage", at: session.updated_at, provider_state: null } };
}

type CompletionReport = (binding: RuntimeBinding, body: Record<string, unknown>) => Promise<object>;

/**
 * Registers agent.report. The `observation` variant goes to the hook sink; `completion` (./completion.ts)
 * goes to `completion` when given. The registry refuses unregistered variants first.
 */
export function registerObservations(handlers: HandlerRegistry, sink: () => Promise<HookObservationSink>, completion?: () => Promise<CompletionReport>): void {
  handlers.register("agent.report", async (request, body) => {
    if (body["kind"] === "completion" && completion !== undefined) {
      if (request.role !== "hook" || request.binding === null) return refuseToken();
      return (await completion())(request.binding, body);
    }
    if (body["kind"] !== "observation") return failWith(kspError("E_UNKNOWN_TYPE", `agent.report kind ${String(body["kind"])} has no handler in this build`));
    if (request.role !== "hook" || request.binding === null) return refuseToken();
    return (await sink()).report(request.binding, body);
  });
}
