// Kairos's core agents (KAI-103), Focus Queue's "Core agents" settings group in kairosd:
//
// - Task placement agent: after a launch or task creation, one tool-free model call names the work
//   (task title, card summary, priority; agent title and description) with Focus Queue's placement
//   prompt (prompts.ts). Fields the user typed are never replaced.
// - Data extraction agent (proactive data extraction, P4 for user prompts): every user prompt goes
//   to one model call with Focus Queue's extraction prompt; the policy guards keep what is durable
//   and correctly scoped, and accepted facts go through `data.place` (M6 write discipline, dedup,
//   byte caps) or become deferred tasks.
// - Prompt history: each user prompt is appended to the task's prompts.md (prompt-log.ts).
//
// Inputs: `prompt.record` from the desktop sheets (the prompt typed into New Task or New Agent) and
// the hook sink's UserPromptSubmit reports (Codex and Claude agents). A prompt seen through both is
// handled once (Focus Queue's PromptExtraction.claim). Everything runs off the caller's path: a
// failure is traced and never fails a launch, a prompt, or a report. Prompt text is never traced.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fillTaskPlan, placeScopeFact } from "@kairos/context";
import type { AgentView, TaskView } from "@kairos/domain";
import { activeScopes, type ProjectScopes } from "@kairos/domain/scopes";
import { sameWork } from "@kairos/domain/task-matching";
import {
  COARSE_SCOPE_SCHEMA,
  COARSE_SCOPE_SYSTEM_PROMPT,
  SCOPED_EXTRACTION_SCHEMA,
  buildScopedExtractionMessage,
  resolveScopeCandidates,
  validateScopedAtom,
} from "../scopes/routing.js";
import { ACTIVITY_ATTEMPTS, ACTIVITY_SCHEMA, ACTIVITY_SYSTEM_PROMPT, activityMessage, activityRetryMessage, validatedActivity } from "./activity.js";
import { callWithFallback, ProviderCooldowns } from "./fallback.js";
import { callModel, ModelCallError, oneLine, type ModelRequest } from "./model-call.js";
import { renderTaskPlan, typedWhat } from "./plan.js";
import { PromptLog } from "./prompt-log.js";
import {
  EXTRACTION_SCHEMA, EXTRACTION_SYSTEM_PROMPT, extractionMessage, PLACEMENT_SCHEMA, PLACEMENT_SYSTEM_PROMPT, placementMessage, shortlist,
  validateAtom, validatedPlacement, type Atom, type CatalogTask, type PlacementAnswer,
} from "./prompts.js";
import { extractionModel, placementModel, readCoreSettings, type CoreSettings } from "./settings.js";

export { readCoreSettings, updateCoreSettings, SETTING_KEYS, type CoreSettings } from "./settings.js";
export { PROMPTS_FILE } from "./prompt-log.js";

/** Match native prompt capture's existing 60 KiB UTF-8 boundary before cross-source dedup.
 * Do not flush the decoder: an incomplete final code point is dropped, never replaced.
 */
function capturedPrompt(text: string): { text: string; truncated: boolean } {
  const encoded = Buffer.from(text.toWellFormed());
  const bytes = encoded.subarray(0, 60 * 1024);
  return { text: new StringDecoder("utf8").write(bytes).trim(), truncated: bytes.length < encoded.length };
}

type Trace = (event: string, fields: object) => void;
type Role = "desktop" | "cli" | "hook";

export const OVERRIDES_FILE = "capture-overrides.json";
/** Model-written agent labels and each agent's first prompt (KAI-104), owner-only under <support>. */
export const LABELS_FILE = "agent-labels.json";
const CLAIM_LIFETIME_MS = 24 * 3_600_000;
const OPEN_STATUSES = new Set(["backlog", "in-progress", "qa"]);
const PAGE = 500;
export const NAMEABLE_TASK_FIELDS = ["title", "summary", "priority"] as const;
export const NAMEABLE_AGENT_FIELDS = ["title", "description"] as const;
type TaskField = (typeof NAMEABLE_TASK_FIELDS)[number];
type AgentField = (typeof NAMEABLE_AGENT_FIELDS)[number];

export interface CoreIdentity {
  projectsAfter(after: string | null, limit: number): Promise<{ project_id: string; name: string }[]>;
  tasksAfter(projectId: string | null, after: string | null, limit: number): Promise<TaskView[]>;
  task(taskId: string): Promise<(TaskView & { agents: AgentView[] }) | null>;
  agent(agentId: string): Promise<AgentView | null>;
}

export interface CoreAgentsOptions {
  /** Internal provider counts, never prompt contents or a terminal agent's run ID. */
  recordUsage?: (event: import("@kairos/analytics").UsageEventInput) => void;
  support: string;
  identity: CoreIdentity;
  /** setup's receipted mutations: task.update, agent.update, task.create. */
  mutate(type: string, body: Record<string, unknown>, role: Role): Promise<object>;
  /** The context service's explicit `data.place` (validate, dedup, locked write). */
  place(body: Record<string, unknown>, role: Role): Promise<object>;
  /** Stores one prompt in user_prompts (needs a session). Optional. */
  storePrompt?: (record: { session_id: string; runtime_epoch: number; agent_id: string; task_id: string; project_id: string; provider: string; received_at: number; text: string; truncated: boolean }) => Promise<unknown>;
  /**
   * KAI-110 lane 1: a stored-prompts-on prompt that had no agent session, so no user_prompts row
   * (a New Task prompt with no launch). The development concept recorder takes it. Optional.
   */
  taskPrompt?: (prompt: { task_id: string; task_key: string; project_id: string; text: string; received_at: number; truncated: boolean; launch: boolean }) => void;
  newId(): string;
  trace: Trace;
  env: Record<string, string | undefined>;
  /** Test seam: the model call. Default: callModel through the installed CLI. */
  call?: (request: ModelRequest) => Promise<Record<string, unknown>>;
  /** Providers that refused lately, shared with the task matcher and the steward. */
  cooldowns?: ProviderCooldowns;
  /** KAI-316: optional Hybrid Dynamic 3-Tier Scopes store & steward trigger. */
  scopes?: {
    load(projectId: string): Promise<ProjectScopes | null>;
    onFactPlaced?(projectId: string): void;
  };
  now?: () => number;
}

/** One prompt the user typed, from either source. */
export interface PromptInput {
  /** The task's UUID. */
  taskId: string;
  agentId: string | null;
  text: string;
  /** Hook reports carry the runtime; the desktop's prompt.record reads the agent's current one. */
  session: { session_id: string; runtime_epoch: number; provider: string } | null;
  truncated: boolean;
  /** KAI-110 lane 1: prompt.record's prompt for a task it created (the task's launch prompt). */
  launch?: boolean;
}

export interface CoreAgents {
  /**
   * KSP `prompt.record`: validates, answers at once, and runs naming, history, and extraction off
   * the caller's path. Role `remote` is a paired device (M12) recording the prompt of a task it created.
   */
  record(body: Record<string, unknown>, role: Role | "remote"): Promise<object>;
  /** The hook sink's UserPromptSubmit port (Codex and Claude agents). Never throws. */
  userPrompt(report: { session_id: string; runtime_epoch: number; agent_id: string; task_id: string; provider: string; text: string; truncated: boolean }): void;
  /** Whether extraction runs for this agent or task now: its override, else `capture.enabled`. */
  extractionEnabled(agentId: string | null, taskKey: string | null): boolean;
  /** Whether live agent status runs for this agent or task now: its override, else `activity.enabled` (KAI-104). */
  activityEnabled(agentId: string | null, taskKey: string | null): boolean;
  /** KAI-124: the contract role the task placement model gave this agent, or null. */
  agentRole(agentId: string): string | null;
  /** Resolves when every job started so far has finished (tests and shutdown). */
  settled(): Promise<void>;
}

const refuse = (message: string): never => { throw Object.assign(new Error(message), { code: "E_INVALID_ARGUMENT" }); };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type OverrideMap = { agents: Record<string, boolean>; tasks: Record<string, boolean> };
/** Per-launch Advanced features choices: proactive extraction at the top level (KAI-103), live agent status under `activity` (KAI-104). */
type Overrides = OverrideMap & { activity: OverrideMap };

export function createCoreAgents(options: CoreAgentsOptions): CoreAgents {
  const { trace } = options;
  const now = options.now ?? Date.now;
  const log = new PromptLog(options.support);
  const inflight = new Set<Promise<void>>();
  const claims = new Map<string, number>();
  const seenCommands = new Map<string, number>();
  const overridesPath = join(options.support, OVERRIDES_FILE);
  const overrides: Overrides = loadOverrides(overridesPath);
  // KAI-104: labels Kairos's model wrote, per agent, so a later launch may narrow them but never a user's.
  const labelsPath = join(options.support, LABELS_FILE);
  // KAI-124: `role` is the placement model's contract role for the agent's next launch.
  const labels: Record<string, { title?: string; description?: string; first_prompt?: string; role?: string }> = loadLabels(labelsPath);
  const ask = options.call ?? ((request: ModelRequest) => callModel(request, { env: options.env, recordCopilotUsage: (rows) => {
    for (const row of rows) options.recordUsage?.({ id: options.newId(), ts: now(), source: "core_agents", component: "provider_usage",
      provider: "copilot", model: row.model, task_id: null, run_id: null, scope: "provider", characters: 0, ...row.counts });
  } }));

  const settings = (): CoreSettings => readCoreSettings(options.support);
  const cooldowns = options.cooldowns ?? new ProviderCooldowns(now);
  /** One model call, on the next provider in Settings' order when the agent's own cannot answer. */
  const call = async (request: ModelRequest): Promise<Record<string, unknown>> =>
    (await callWithFallback(request, ask, { order: settings()["models.provider_order"], cooldowns, trace })).answer;

  function saveJson(path: string, value: unknown): void {
    const temp = `${path}.${options.newId()}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temp, path);
    } catch (error) {
      rmSync(temp, { force: true });
      trace("core.state_write_failed", { file: path.slice(path.lastIndexOf("/") + 1), message: (error as Error).message });
    }
  }
  const saveOverrides = () => saveJson(overridesPath, overrides);

  const overridden = (map: OverrideMap, agentId: string | null, taskKey: string | null): boolean | null => {
    if (agentId !== null && Object.hasOwn(map.agents, agentId)) return map.agents[agentId]!;
    if (taskKey !== null && Object.hasOwn(map.tasks, taskKey.toUpperCase())) return map.tasks[taskKey.toUpperCase()]!;
    return null;
  };
  function extractionEnabled(agentId: string | null, taskKey: string | null): boolean {
    return overridden(overrides, agentId, taskKey) ?? settings()["capture.enabled"];
  }
  function activityEnabled(agentId: string | null, taskKey: string | null): boolean {
    return overridden(overrides.activity, agentId, taskKey) ?? settings()["activity.enabled"];
  }

  /** Focus Queue's PromptExtraction.claim: one prompt per agent is handled once, whichever source sees it first. */
  function claim(agentId: string | null, taskId: string, text: string): boolean {
    const t = now();
    for (const [key, at] of claims) if (t - at > CLAIM_LIFETIME_MS) claims.delete(key);
    const key = createHash("sha256").update(`${agentId ?? `task:${taskId}`}\n${text.trim()}`).digest("hex");
    if (claims.has(key)) return false;
    claims.set(key, t);
    return true;
  }

  function background(label: string, work: () => Promise<void>): void {
    const job = work().catch((error: unknown) => trace(`core.${label}_failed`, { message: String((error as Error)?.message ?? error).slice(0, 300) }));
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
  }

  async function catalogFor(projectId: string, taskId: string | null, prompt: string) {
    const projects: { id: string; name: string }[] = [];
    for (let after: string | null = null; ;) {
      const page = await options.identity.projectsAfter(after, PAGE);
      projects.push(...page.map((p) => ({ id: p.project_id, name: p.name })));
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.project_id;
    }
    const tasks: CatalogTask[] = [];
    let current: string | null = null;
    for (let after: string | null = null; ;) {
      const page = await options.identity.tasksAfter(null, after, PAGE);
      for (const t of page) {
        if (t.task_id === taskId) current = t.key.toUpperCase();
        if (OPEN_STATUSES.has(t.status) && !t.archived) tasks.push({ id: t.key.toUpperCase(), project_id: t.project_id, title: t.title, summary: t.summary ?? "" });
      }
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.task_id;
    }
    return { catalog: shortlist(prompt, projects, tasks, { projectId, taskId: current }), currentKey: current };
  }

  /** Deferred-task creation, one at a time: two agents' prompts often defer the same work at once. */
  let creating: Promise<unknown> = Promise.resolve();

  /** Creates a deferred task, or answers the open task in the project that already describes it (never an archived one: the request would be lost). */
  function deferTask(atom: Atom): Promise<{ task_id: string | null; duplicate: boolean }> {
    const work = creating.catch(() => undefined).then(async () => {
      for (let after: string | null = null; ;) {
        const page = await options.identity.tasksAfter(atom.target_id, after, PAGE);
        const same = page.find((t) => OPEN_STATUSES.has(t.status) && !t.archived && sameWork(t.summary ?? "", atom.text));
        if (same !== undefined) return { task_id: same.task_id, duplicate: true };
        if (page.length < PAGE) break;
        after = page[page.length - 1]!.task_id;
      }
      const made = await options.mutate("task.create", { command_id: options.newId(), project_id: atom.target_id, title: atom.title || atom.text.slice(0, 80), summary: atom.text, priority: "medium" }, "desktop") as Record<string, unknown>;
      return { task_id: typeof made["task_id"] === "string" ? made["task_id"] : null, duplicate: false };
    });
    creating = work;
    return work;
  }

  /** The data extraction agent for one prompt. */
  async function extract(task: TaskView, agentId: string | null, prompt: string): Promise<void> {
    const started = now();
    const current = settings();
    const model = extractionModel(current);
    const { catalog, currentKey } = await catalogFor(task.project_id, task.task_id, prompt);
    // KAI-316: use hierarchical scoped extraction only when enabled globally AND in the project's scopes.json.
    let scopeRegistry: ProjectScopes | null = null;
    if (current["scopes.enabled"] && options.scopes !== undefined) {
      const loaded = await options.scopes.load(task.project_id).catch(() => null);
      if (loaded !== null && loaded.enabled && activeScopes(loaded).length > 0) scopeRegistry = loaded;
    }
    if (scopeRegistry !== null) {
      const candidates = await resolveScopeCandidates(
        scopeRegistry,
        catalog.name,
        { text: prompt },
        async (coarseMsg) => {
          const coarse = await call({ settings: model, message: coarseMsg, schema: COARSE_SCOPE_SCHEMA, systemPrompt: COARSE_SCOPE_SYSTEM_PROMPT });
          return typeof coarse["scope_id"] === "string" ? coarse["scope_id"] : null;
        },
      );
      const allowedIds = new Set(candidates.map((c) => c.scope.id));
      let answer: Record<string, unknown>;
      try {
        answer = await call({
          settings: model,
          message: buildScopedExtractionMessage(catalog, currentKey, prompt, candidates),
          schema: SCOPED_EXTRACTION_SCHEMA,
          systemPrompt: EXTRACTION_SYSTEM_PROMPT,
        });
      } catch (error) {
        trace("core.extraction", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "failed", scoped: true, message: oneLineError(error), ms: now() - started });
        return;
      }
      const atoms = Array.isArray(answer["atoms"]) ? answer["atoms"] : [];
      const accepted: ReturnType<typeof validateScopedAtom>[] = [];
      const inboxed: string[] = [];
      for (const raw of atoms) {
        const result = validateScopedAtom(raw, catalog, scopeRegistry, allowedIds, prompt);
        if (result === null) continue;
        if (result.inbox !== null) inboxed.push(result.inbox);
        else accepted.push(result);
      }
      const placed: object[] = [];
      for (const entry of accepted) {
        if (entry === null) continue;
        try {
          if (entry.atom.destination === "scope") {
            const receipt = await placeScopeFact(options.support, {
              item_id: options.newId(),
              placer_id: "kairosd-scoped",
              project_id: task.project_id,
              scope_id: entry.atom.scope_id,
              ancestor_scope_ids: entry.atom.ancestor_scope_ids,
              text: entry.atom.text,
              now: () => new Date(now()).toISOString(),
            });
            placed.push({ destination: "scope", target_id: entry.atom.scope_id, outcome: receipt.outcome, code: receipt.code });
          } else if (entry.atom.atom.destination === "new_task") {
            placed.push({ destination: "new_task", target_id: entry.atom.atom.target_id, ...await deferTask(entry.atom.atom) });
          } else {
            const receipt = await options.place({ command_id: options.newId(), scope: entry.atom.atom.destination, target_id: entry.atom.atom.target_id, text: entry.atom.atom.text }, "desktop") as Record<string, unknown>;
            const r = (receipt["placement"] ?? receipt) as Record<string, unknown>;
            placed.push({ destination: entry.atom.atom.destination, target_id: entry.atom.atom.target_id, outcome: r["outcome"] ?? null, code: r["code"] ?? null });
          }
        } catch (error) {
          const targetId = entry.atom.destination === "scope" ? entry.atom.scope_id : entry.atom.atom.target_id;
          placed.push({ destination: entry.atom.destination, target_id: targetId, outcome: "failed", message: oneLineError(error) });
        }
      }
      options.scopes?.onFactPlaced?.(task.project_id);
      trace("core.extraction", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "ok", scoped: true, proposed: atoms.length, accepted: accepted.length, inboxed: inboxed.length, inbox_reasons: inboxed.slice(0, 10), placed, ms: now() - started });
      return;
    }
    let answer: Record<string, unknown>;
    try {
      answer = await call({ settings: model, message: extractionMessage(catalog, currentKey, prompt), schema: EXTRACTION_SCHEMA, systemPrompt: EXTRACTION_SYSTEM_PROMPT });
    } catch (error) {
      trace("core.extraction", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "failed", message: oneLineError(error), ms: now() - started });
      return;
    }
    const atoms = Array.isArray(answer["atoms"]) ? answer["atoms"] : [];
    const accepted: Atom[] = [];
    const inboxed: string[] = [];
    for (const raw of atoms) {
      const result = validateAtom(raw, catalog, prompt);
      if (result === null) continue;
      if (result.inbox !== null) inboxed.push(result.inbox);
      else accepted.push(result.atom);
    }
    const placed: object[] = [];
    for (const atom of accepted) {
      try {
        if (atom.destination === "new_task") {
          placed.push({ destination: "new_task", target_id: atom.target_id, ...await deferTask(atom) });
        } else {
          const receipt = await options.place({ command_id: options.newId(), scope: atom.destination, target_id: atom.target_id, text: atom.text }, "desktop") as Record<string, unknown>;
          const r = (receipt["placement"] ?? receipt) as Record<string, unknown>;
          placed.push({ destination: atom.destination, target_id: atom.target_id, outcome: r["outcome"] ?? null, code: r["code"] ?? null });
        }
      } catch (error) {
        placed.push({ destination: atom.destination, target_id: atom.target_id, outcome: "failed", message: oneLineError(error) });
      }
    }
    if (current["scopes.enabled"] && placed.length > 0) options.scopes?.onFactPlaced?.(task.project_id);
    // Counts, targets, and reasons only; no fact or prompt text (M6 section 4.2, P5).
    trace("core.extraction", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "ok", proposed: atoms.length, accepted: accepted.length, inboxed: inboxed.length, inbox_reasons: inboxed.slice(0, 10), placed, ms: now() - started });
  }

  /**
   * Live agent status (KAI-104): one model call names this agent's current work in its own scope,
   * written through agent.activity. Traces counts and the outcome only, never prompt or phrase text.
   */
  async function describe(taskId: string, agentId: string, prompt: string): Promise<void> {
    const started = now();
    const task = await options.identity.task(taskId);
    const agent = task?.agents.find((a) => a.agent_id === agentId) ?? null;
    if (task === null || agent === null) return;
    const model = extractionModel(settings());
    const siblings = task.agents.filter((a) => a.agent_id !== agentId);
    const base = { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, siblings: siblings.length, prompt_chars: prompt.length };
    const first = activityMessage({ task: { key: task.key, title: task.title, summary: task.summary }, agent: { title: agent.title, description: agent.description, activity: agent.activity ?? null }, siblings, prompt });
    let message = first;
    const refusals: string[] = [];
    for (let attempt = 1; attempt <= ACTIVITY_ATTEMPTS; attempt += 1) {
      let answer: Record<string, unknown>;
      try {
        answer = await call({ settings: model, message, schema: ACTIVITY_SCHEMA, systemPrompt: ACTIVITY_SYSTEM_PROMPT });
      } catch (error) {
        trace("core.activity", { ...base, outcome: "failed", attempts: attempt, refusals, message: oneLineError(error), ms: now() - started });
        return;
      }
      const checked = validatedActivity(answer);
      if (checked.ok) {
        await options.mutate("agent.activity", { command_id: options.newId(), agent_id: agentId, text: checked.text }, "desktop");
        trace("core.activity", { ...base, outcome: "ok", attempts: attempt, refusals, words: checked.text.split(" ").length, chars: [...checked.text].length, ms: now() - started });
        return;
      }
      refusals.push(checked.reason);
      message = activityRetryMessage(first, answer["activity"], checked.reason);
    }
    trace("core.activity", { ...base, outcome: "invalid", attempts: ACTIVITY_ATTEMPTS, reason: refusals.at(-1), refusals, ms: now() - started });
  }

  /**
   * A new task's plan.md (KAI-104): What, Why, How from the naming answer, else What from the typed
   * title and summary. Written when absent or still the unedited M6 seed `ensureLayout` wrote at task
   * creation, through M6's locked write (@kairos/context fillTaskPlan); an edited plan is kept.
   */
  async function scaffoldPlan(taskId: string, answer: PlacementAnswer | null): Promise<void> {
    const task = await options.identity.task(taskId);
    if (task === null) return;
    const plan = answer?.plan ?? { what: null, why: null, how: null };
    const content = renderTaskPlan({ key: task.key, title: task.title, what: plan.what ?? typedWhat(task.title, task.summary), why: plan.why, how: plan.how });
    const outcome = await fillTaskPlan(options.support, task.key, content);
    trace("core.plan", { task_id: task.key, outcome: outcome === "kept" ? "exists" : outcome, source: plan.what === null ? "typed" : "model" });
  }

  /** Applies model-written labels to one agent and remembers them as model-written (KAI-104). */
  async function label(agentId: string, changes: { title?: string; description?: string }): Promise<boolean> {
    const written = await update("agent.update", "agent_id", agentId, async () => (await options.identity.agent(agentId))?.revision ?? null, changes);
    if (written) {
      labels[agentId] = { ...labels[agentId], ...changes };
      saveJson(labelsPath, labels);
    }
    return written;
  }

  /** Which of an agent's current labels Kairos's model wrote: a label the user typed or edited since never matches. */
  function modelWritten(agent: AgentView): { title: boolean; description: boolean } {
    const mine = labels[agent.agent_id];
    return { title: mine?.title !== undefined && mine.title === agent.title, description: mine?.description !== undefined && mine.description === agent.description };
  }

  /** The task placement agent: names the task and agent fields the caller asked for. */
  async function name(task: TaskView, agentId: string | null, prompt: string, taskFields: TaskField[], agentFields: AgentField[], joined: boolean, others: AgentView[] = []): Promise<PlacementAnswer | null> {
    if (taskFields.length === 0 && agentFields.length === 0) return null;
    const current = settings();
    // KAI-104: each agent's first prompt, kept only while prompt saving is on, describes its scope to later naming calls.
    if (agentId !== null && current["capture.store_user_prompts"] && labels[agentId]?.first_prompt === undefined) {
      labels[agentId] = { ...labels[agentId], first_prompt: oneLine(prompt, 400) };
      saveJson(labelsPath, labels);
    }
    // Without a model answer, the prompt still describes a new agent (Focus Queue's assignment description).
    const fallback = async (reason: string): Promise<null> => {
      const applied = agentId !== null && agentFields.includes("description") && await label(agentId, { description: oneLine(prompt, 200) });
      trace("core.naming", { task_id: task.key, agent_id: agentId, outcome: "fallback", reason, applied: applied ? ["agent.description"] : [] });
      return null;
    };
    if (!current["placement.enabled"]) return fallback("the task placement agent is off");
    const started = now();
    const model = placementModel(current);
    const project = (await allProjects()).find((p) => p.project_id === task.project_id) ?? null;
    // Existing agents whose title or description Kairos's model wrote: only those may be narrowed.
    const renameable = joined && agentId !== null ? others.filter((a) => a.agent_id !== agentId && (modelWritten(a).title || modelWritten(a).description)) : [];
    let answer;
    try {
      answer = validatedPlacement(await call({
        settings: model,
        message: placementMessage(prompt, {
          projectName: project?.name ?? null,
          joining: joined ? { key: task.key, title: task.title, summary: task.summary } : null,
          agents: renameable.map((a) => ({ agent_id: a.agent_id, title: a.title, description: a.description, firstPrompt: labels[a.agent_id]?.first_prompt ?? null })),
        }),
        schema: PLACEMENT_SCHEMA,
        systemPrompt: PLACEMENT_SYSTEM_PROMPT,
      }));
    } catch (error) {
      trace("core.naming", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "failed", message: oneLineError(error), ms: now() - started });
      return fallback("the model call failed");
    }
    const applied: string[] = [];
    if (taskFields.length > 0) {
      const changes: Record<string, unknown> = {};
      if (taskFields.includes("title")) changes["title"] = answer.title;
      if (taskFields.includes("summary") && answer.summary !== null) changes["summary"] = answer.summary;
      if (taskFields.includes("priority") && answer.priority !== null) changes["priority"] = answer.priority;
      if (await update("task.update", "task_id", task.task_id, async () => (await options.identity.task(task.task_id))?.revision ?? null, changes)) applied.push(...Object.keys(changes).map((k) => `task.${k}`));
    }
    // KAI-124: the model's role is recorded for this agent's later launches (relaunch, resume).
    if (agentId !== null && answer.role !== null && labels[agentId]?.role !== answer.role) {
      labels[agentId] = { ...labels[agentId], role: answer.role };
      saveJson(labelsPath, labels);
      applied.push(`agent.role=${answer.role}`);
    }
    if (agentId !== null && agentFields.length > 0) {
      const changes: { title?: string; description?: string } = {};
      const agentTitle = answer.agentTitle ?? (joined ? null : answer.title);
      // The first agent keeps the task's scope: its description falls back to the task summary.
      const description = answer.agentDescription ?? answer.summary;
      if (agentFields.includes("title") && agentTitle !== null) changes.title = agentTitle;
      if (agentFields.includes("description") && description !== null) changes.description = description.slice(0, 200);
      if (Object.keys(changes).length > 0 && await label(agentId, changes)) applied.push(...Object.keys(changes).map((k) => `agent.${k}`));
    }
    // KAI-104: narrow each existing agent's model-written scope beside the new agent's. A label the
    // user typed or edited is never replaced; the revision check catches an edit made meanwhile.
    for (const scope of answer.agents) {
      const agent = renameable.find((a) => a.agent_id === scope.agentId);
      if (agent === undefined) continue;
      const fresh = await options.identity.agent(agent.agent_id);
      if (fresh === null) continue;
      const mine = modelWritten(fresh);
      const changes: { title?: string; description?: string } = {};
      if (mine.title && scope.title !== null && scope.title !== fresh.title) changes.title = scope.title;
      if (mine.description && scope.description !== null && scope.description !== fresh.description) changes.description = scope.description;
      try {
        if (Object.keys(changes).length > 0 && await label(agent.agent_id, changes)) applied.push(...Object.keys(changes).map((k) => `existing_agent.${k}`));
      } catch (error) {
        trace("core.naming_scope_failed", { task_id: task.key, agent_id: agent.agent_id, message: oneLineError(error) });
      }
    }
    trace("core.naming", { task_id: task.key, agent_id: agentId, provider: model.provider, model: model.model, outcome: "ok", applied, ms: now() - started });
    return answer;
  }

  /** One revisioned update, retried once on a revision conflict. */
  async function update(type: string, idField: string, id: string, revision: () => Promise<number | null>, changes: Record<string, unknown>): Promise<boolean> {
    if (Object.keys(changes).length === 0) return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const expected = await revision();
      if (expected === null) return false;
      try {
        await options.mutate(type, { command_id: options.newId(), [idField]: id, expected_revision: expected, ...changes }, "desktop");
        return true;
      } catch (error) {
        const code = (error as { error?: { code?: string }; code?: string }).error?.code ?? (error as { code?: string }).code;
        if (code !== "E_REVISION_CONFLICT" || attempt === 1) throw error;
      }
    }
    return false;
  }

  let projectCache: { at: number; rows: { project_id: string; name: string }[] } | null = null;
  async function allProjects() {
    if (projectCache !== null && now() - projectCache.at < 5_000) return projectCache.rows;
    const rows: { project_id: string; name: string }[] = [];
    for (let after: string | null = null; ;) {
      const page = await options.identity.projectsAfter(after, PAGE);
      rows.push(...page);
      if (page.length < PAGE) break;
      after = page[page.length - 1]!.project_id;
    }
    projectCache = { at: now(), rows };
    return rows;
  }

  /** Prompt history, then extraction, for one prompt already claimed. */
  async function handle(input: PromptInput, task: TaskView, agentLabel: string | null): Promise<void> {
    const current = settings();
    if (current["capture.store_user_prompts"]) {
      await log.append({ taskKey: task.key, agentId: input.agentId, agentLabel, text: input.text })
        .catch((error: unknown) => trace("core.prompt_log_failed", { task_id: task.key, message: oneLineError(error) }));
      if (input.session !== null && input.agentId !== null && options.storePrompt !== undefined) {
        await options.storePrompt({ ...input.session, agent_id: input.agentId, task_id: input.taskId, project_id: task.project_id, received_at: now(), text: input.text, truncated: input.truncated })
          .catch((error: unknown) => trace("core.prompt_store_failed", { task_id: task.key, message: oneLineError(error) }));
      } else {
        options.taskPrompt?.({ task_id: input.taskId, task_key: task.key, project_id: task.project_id, text: input.text, received_at: now(), truncated: input.truncated, launch: input.launch === true }); // KAI-110 lane 1
      }
    }
    // KAI-104: the live status line runs beside extraction, never after it.
    const status = input.agentId !== null && activityEnabled(input.agentId, task.key)
      ? describe(task.task_id, input.agentId, input.text).catch((error: unknown) => trace("core.activity", { task_id: task.key, agent_id: input.agentId, outcome: "failed", message: oneLineError(error) }))
      : (trace("core.activity", { task_id: task.key, agent_id: input.agentId, outcome: "skipped", reason: input.agentId === null ? "no agent" : "live agent status is off" }), Promise.resolve());
    try {
      if (extractionEnabled(input.agentId, task.key)) await extract(task, input.agentId, input.text);
      else trace("core.extraction", { task_id: task.key, agent_id: input.agentId, outcome: "skipped", reason: "proactive data extraction is off" });
    } finally {
      await status;
    }
  }

  return {
    extractionEnabled,
    activityEnabled,
    agentRole: (agentId) => labels[agentId]?.role ?? null,
    async record(body) {
      const commandId = body["command_id"];
      const taskId = body["task_id"];
      const agentId = body["agent_id"] ?? null;
      const prompt = body["prompt"];
      const extraction = body["proactive_extraction"];
      if (typeof commandId !== "string" || !UUID.test(commandId)) return refuse("command_id must be a lowercase UUIDv7");
      if (typeof taskId !== "string" || !UUID.test(taskId)) return refuse("task_id must be a UUIDv7");
      if (agentId !== null && (typeof agentId !== "string" || !UUID.test(agentId))) return refuse("agent_id must be a UUIDv7 or null");
      if (typeof prompt !== "string" || prompt.length > 61_440) return refuse("prompt must be a string of at most 61,440 characters");
      if (extraction !== undefined && typeof extraction !== "boolean") return refuse("proactive_extraction must be true or false");
      const activity = body["agent_activity"];
      if (activity !== undefined && typeof activity !== "boolean") return refuse("agent_activity must be true or false");
      const taskFields = fields(body["name_task"], NAMEABLE_TASK_FIELDS, "name_task");
      const agentFields = fields(body["name_agent"], NAMEABLE_AGENT_FIELDS, "name_agent");
      if (agentId === null && agentFields.length > 0) return refuse("name_agent needs an agent_id");
      // A retried command_id answers the same way and starts nothing new.
      const t = now();
      for (const [id, at] of seenCommands) if (t - at > CLAIM_LIFETIME_MS) seenCommands.delete(id);
      const replayed = seenCommands.has(commandId);
      const task = await options.identity.task(taskId);
      if (task === null) throw Object.assign(new Error("no task with that task_id"), { code: "E_NOT_FOUND" });
      const agent = agentId === null ? null : task.agents.find((a) => a.agent_id === agentId) ?? null;
      if (agentId !== null && agent === null) throw Object.assign(new Error("that agent is not on this task"), { code: "E_NOT_FOUND" });
      if (!replayed) {
        seenCommands.set(commandId, t);
        if (extraction !== undefined) {
          if (agentId !== null) overrides.agents[agentId as string] = extraction;
          else overrides.tasks[task.key.toUpperCase()] = extraction;
          saveOverrides();
        }
        if (activity !== undefined) {
          if (agentId !== null) overrides.activity.agents[agentId as string] = activity;
          else overrides.activity.tasks[task.key.toUpperCase()] = activity;
          saveOverrides();
        }
        const text = prompt.trim();
        const captured = capturedPrompt(prompt);
        const joined = body["task_created"] !== true;
        const naming = text === "" ? Promise.resolve(null) : name(task, agentId as string | null, text, taskFields, agentFields, joined, task.agents);
        // KAI-104: a task this launch created gets its plan.md once naming has answered (or failed).
        if (!joined) background("plan", async () => scaffoldPlan(taskId, await naming.catch(() => null)));
        if (text !== "") {
          background("naming", async () => { await naming; });
          if (claim(agentId as string | null, taskId, captured.text)) {
            const runtime = agent?.runtime ?? null;
            const input: PromptInput = { taskId, agentId: agentId as string | null, text: captured.text, truncated: captured.truncated, launch: !joined,
              session: runtime === null || agent === null ? null : { session_id: runtime.session_id, runtime_epoch: runtime.runtime_epoch, provider: agent.provider } };
            // History waits for naming, so prompts.md heads the agent's section with its new title.
            background("prompt", async () => {
              await naming.catch(() => undefined);
              const named = agentId === null ? null : await options.identity.agent(agentId as string);
              await handle(input, task, agent === null ? null : named?.title ?? agent.title ?? agent.provider);
            });
          }
        }
      }
      const current = settings();
      return {
        task_id: taskId,
        agent_id: agentId,
        proactive_extraction: extractionEnabled(agentId as string | null, task.key),
        agent_activity: activityEnabled(agentId as string | null, task.key),
        prompt_saved: prompt.trim() !== "" && current["capture.store_user_prompts"],
        naming: prompt.trim() !== "" && current["placement.enabled"] && (taskFields.length > 0 || agentFields.length > 0),
        replayed,
      };
    },
    userPrompt(report) {
      // A core agent's own nested CLI never reports (its hooks are off), but guard anyway.
      const captured = capturedPrompt(report.text);
      if (captured.text === "") return;
      if (!claim(report.agent_id, report.task_id, captured.text)) return;
      background("prompt", async () => {
        const task = await options.identity.task(report.task_id);
        if (task === null) return;
        const agent = task.agents.find((a) => a.agent_id === report.agent_id) ?? null;
        await handle({ taskId: report.task_id, agentId: report.agent_id, text: captured.text, truncated: report.truncated || captured.truncated,
          session: { session_id: report.session_id, runtime_epoch: report.runtime_epoch, provider: report.provider } }, task, agent?.title ?? report.provider);
      });
    },
    async settled() {
      while (inflight.size > 0) await Promise.all([...inflight]);
      await log.settled();
    },
  };
}

function fields<T extends string>(value: unknown, allowed: readonly T[], name: string): T[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => !(allowed as readonly unknown[]).includes(v))) return refuse(`${name} must list only ${allowed.join(", ")}`);
  return [...new Set(value as T[])];
}

function loadOverrides(path: string): Overrides {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Overrides>;
    const clean = (v: unknown) => Object.fromEntries(Object.entries(typeof v === "object" && v !== null ? v : {}).filter(([, b]) => typeof b === "boolean")) as Record<string, boolean>;
    const activity = (typeof parsed.activity === "object" && parsed.activity !== null ? parsed.activity : {}) as Partial<OverrideMap>;
    return { agents: clean(parsed.agents), tasks: clean(parsed.tasks), activity: { agents: clean(activity.agents), tasks: clean(activity.tasks) } };
  } catch {
    return { agents: {}, tasks: {}, activity: { agents: {}, tasks: {} } };
  }
}

function loadLabels(path: string): Record<string, { title?: string; description?: string; first_prompt?: string; role?: string }> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, { title?: string; description?: string; first_prompt?: string; role?: string }> = {};
    for (const [id, v] of Object.entries(parsed)) {
      if (typeof v !== "object" || v === null) continue;
      const r = v as Record<string, unknown>;
      out[id] = Object.fromEntries(["title", "description", "first_prompt", "role"].filter((k) => typeof r[k] === "string").map((k) => [k, r[k] as string]));
    }
    return out;
  } catch {
    return {};
  }
}

function oneLineError(error: unknown): string {
  const e = error as { error?: { message?: string }; message?: string };
  const message = e?.error?.message ?? e?.message ?? String(error);
  return (error instanceof ModelCallError ? message : message).replace(/\s+/g, " ").slice(0, 300);
}
