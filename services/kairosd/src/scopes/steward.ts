// KAI-316: background Scope Steward — gathers byte pressure, refusal counts, and task/path
// signals for a project, runs `evaluateScopeTriggers`, and either queues proposals (`propose`)
// or applies safe non-human mutations (`auto`). Signature-gated and cooldown-throttled.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_SCOPE_BUDGET_BYTES, readScopeFactLines } from "@kairos/context";
import {
  activeScopes,
  applyProposal,
  evaluateScopeTriggers,
  scopeStewardIsDue,
  scopeStewardSignature,
  type ScopePressureSignals,
  type ScopeTaskSignal,
} from "@kairos/domain/scopes";
import type { ScopeStore } from "./store.js";

const PROJECT_BUDGET_BYTES = 3_000;
const FACT_LINE = /^- .+/;

export interface ScopeStewardOptions {
  store: ScopeStore;
  support: string;
  /** Returns project tasks with optional touched repo paths (for clustering). */
  tasks(projectId: string): Promise<ScopeTaskSignal[]>;
  /** Optional KAI-240 refusal counter per relative POSIX path. */
  refusals?(relPath: string): Promise<number>;
  /** Optional global settings override (`scopes.enabled`, `scopes.auto_structure`). */
  globalSettings?: () => { enabled: boolean; autoStructure: "off" | "propose" | "auto" };
  trace(event: string, fields: object): void;
  now?: () => number;
}

export interface ScopeStewardResult {
  ran: boolean;
  reason?: string;
  proposed: number;
  applied: number;
  summary?: string;
}

export function createScopeSteward(options: ScopeStewardOptions) {
  const now = options.now ?? Date.now;
  const inflight = new Map<string, Promise<ScopeStewardResult>>();

  async function gatherSignals(projectId: string, scopeIds: readonly string[]): Promise<ScopePressureSignals> {
    const projectPath = `projects/${projectId}/data.md`;
    let projectDataBytes = 0;
    try {
      const text = await readFile(join(options.support, projectPath), "utf8");
      projectDataBytes = Buffer.byteLength(text, "utf8");
    } catch {
      projectDataBytes = 0;
    }
    const projectBudgetRefusals = options.refusals === undefined ? 0 : await options.refusals(projectPath).catch(() => 0);

    const scopeBytes: Record<string, number> = {};
    const scopeLimitBytes: Record<string, number> = {};
    const scopeBudgetRefusals: Record<string, number> = {};
    const scopeFactCounts: Record<string, number> = {};

    for (const scopeId of scopeIds) {
      const info = await readScopeFactLines(options.support, projectId, scopeId).catch(() => ({ path: `projects/${projectId}/scopes/${scopeId}/data.md`, lines: [] as string[], bytes: 0 }));
      scopeBytes[scopeId] = info.bytes;
      scopeLimitBytes[scopeId] = DEFAULT_SCOPE_BUDGET_BYTES;
      scopeFactCounts[scopeId] = info.lines.filter((line) => FACT_LINE.test(line)).length;
      scopeBudgetRefusals[scopeId] = options.refusals === undefined ? 0 : await options.refusals(info.path).catch(() => 0);
    }

    const tasks = await options.tasks(projectId).catch(() => []);
    return {
      projectDataBytes,
      projectDataLimitBytes: PROJECT_BUDGET_BYTES,
      projectBudgetRefusals,
      scopeBytes,
      scopeLimitBytes,
      scopeBudgetRefusals,
      scopeFactCounts,
      tasks,
    };
  }

  async function evaluateProject(projectId: string, force = false): Promise<ScopeStewardResult> {
    const g = options.globalSettings?.();
    if (g !== undefined && (!g.enabled || g.autoStructure === "off")) {
      return { ran: false, reason: "scopes disabled in settings", proposed: 0, applied: 0 };
    }
    let loaded;
    try {
      loaded = await options.store.load(projectId);
    } catch (error) {
      options.trace("scopes.steward_load_failed", { project_id: projectId, message: (error as Error).message.slice(0, 200) });
      return { ran: false, reason: "scopes.json unreadable", proposed: 0, applied: 0 };
    }
    if (loaded === null || !loaded.enabled || loaded.autoStructure === "off") {
      return { ran: false, reason: "project scopes off", proposed: 0, applied: 0 };
    }
    const mode = g?.autoStructure === "propose" && loaded.autoStructure === "auto" ? "propose" : loaded.autoStructure;
    const signals = await gatherSignals(projectId, activeScopes(loaded).map((s) => s.id));
    const sig = scopeStewardSignature(loaded, signals);
    const t = now();
    if (!force && !scopeStewardIsDue(loaded, sig, t)) {
      return { ran: false, reason: "not due", proposed: 0, applied: 0 };
    }

    const iso = new Date(t).toISOString();
    let proposed = 0;
    let applied = 0;
    let summary = "No structural changes needed.";
    await options.store.mutate(projectId, (registry) => {
      if (!registry.enabled || registry.autoStructure === "off") return;
      const fresh = evaluateScopeTriggers(registry, signals, iso);
      for (const prop of fresh) {
        registry.proposals.push(prop);
        proposed += 1;
        if (mode === "auto") {
          try {
            applyProposal(registry, prop.id, "steward", iso);
            applied += 1;
          } catch (error) {
            options.trace("scopes.proposal_auto_skipped", { project_id: projectId, proposal_id: prop.id, message: (error as Error).message.slice(0, 200) });
          }
        }
      }
      if (proposed > 0) {
        summary = applied > 0
          ? `Applied ${applied} of ${proposed} scope change${proposed === 1 ? "" : "s"}.`
          : `Proposed ${proposed} scope change${proposed === 1 ? "" : "s"}.`;
      }
      registry.steward = { signature: sig, ranAt: iso, summary };
    });
    options.trace("scopes.steward", { project_id: projectId, mode, proposed, applied, summary });
    return { ran: true, proposed, applied, summary };
  }

  return {
    /** Evaluates one project (coalesced per project so bursts never race). */
    evaluate(projectId: string, force = false): Promise<ScopeStewardResult> {
      const existing = inflight.get(projectId);
      if (existing !== undefined) return existing;
      const job = evaluateProject(projectId, force).finally(() => inflight.delete(projectId));
      inflight.set(projectId, job);
      return job;
    },
    /** Fire-and-forget trigger after fact placements or task updates. */
    schedule(projectId: string): void {
      void this.evaluate(projectId, false).catch((error: unknown) => {
        options.trace("scopes.steward_failed", { project_id: projectId, message: (error as Error).message.slice(0, 200) });
      });
    },
  };
}

export type ScopeSteward = ReturnType<typeof createScopeSteward>;
