// KAI-316: deterministic scope matching & coarse-to-fine routing helpers.
// Reuses the same BM25 tokenization style as `task-matching.ts` plus POSIX path glob matching,
// giving free deterministic shortlisting (< 1 ms) before any model call.
import { matchTokens } from "../task-matching.js";
import { normalizeGlob, type ProjectScopes, type ScopeNode } from "./model.js";
import { activeScopes, scopeAncestors } from "./tree.js";

export const DEFAULT_SCOPE_SHORTLIST = 10;
export const PATH_MATCH_WEIGHT = 4.0;
export const PATH_ANCESTOR_BONUS = 0.75;

/** Compiles a POSIX glob (`*`, `**`, `?`) into a RegExp. Safe (linear pattern translation). */
export function globMatches(pattern: string, candidatePath: string): boolean {
  const normPattern = normalizeGlob(pattern);
  const normPath = normalizeGlob(candidatePath);
  if (normPattern === "" || normPath === "") return false;
  let re = "^";
  for (let i = 0; i < normPattern.length; i += 1) {
    const ch = normPattern[i]!;
    if (ch === "*") {
      if (normPattern[i + 1] === "*") {
        i += 1;
        if (normPattern[i + 1] === "/") {
          i += 1;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re, "i").test(normPath);
}

export interface ScopeMatchQuery {
  text: string;
  /** Optional repo-relative file paths touched by the task/agent/prompt. */
  paths?: readonly string[];
}

export interface ScoredScope {
  scope: ScopeNode;
  score: number;
  bm25: number;
  pathMatches: number;
  depth: number;
  /** Human-readable path from Tier 1 to this node (e.g., `Runtime / Coordinator / Terminal protocol`). */
  breadcrumb: string;
}

/**
 * Scores active scopes with BM25 over `id + name + aliases + description + paths` plus
 * weighted path-glob hits (most specific matching scope ranks above broad ancestors).
 */
export function scoreScopes(registry: ProjectScopes, query: ScopeMatchQuery): ScoredScope[] {
  const live = activeScopes(registry);
  if (live.length === 0) return [];
  const docs = live.map((s) =>
    matchTokens([s.id, s.name, s.aliases.join(" "), s.description, s.paths.join(" ")].join(" ")),
  );
  const terms = [...new Set(matchTokens(query.text.slice(0, 4000)))];
  const n = docs.length;
  const avg = docs.reduce((sum, d) => sum + d.length, 0) / n;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d)) df.set(t, (df.get(t) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  const paths = (query.paths ?? []).map(normalizeGlob).filter(Boolean);

  const scored: ScoredScope[] = live.map((scope, idx) => {
    const d = docs[idx]!;
    const tf = new Map<string, number>();
    for (const t of d) tf.set(t, (tf.get(t) ?? 0) + 1);
    let bm25 = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (f === undefined) continue;
      const idf = Math.log(1 + (n - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      bm25 += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + b * (d.length / (avg || 1))));
    }
    let pathMatches = 0;
    if (paths.length > 0 && scope.paths.length > 0) {
      for (const p of paths) {
        if (scope.paths.some((glob) => globMatches(glob, p))) pathMatches += 1;
      }
    }
    let ancestors: ScopeNode[];
    try {
      ancestors = scopeAncestors(registry, scope.id);
    } catch {
      ancestors = [scope];
    }
    const depth = ancestors.length;
    const breadcrumb = ancestors.map((a) => a.name).join(" / ");
    // Deeper path hits earn a tiny specificity bonus so `terminal-protocol` beats `coordinator` when both match.
    const score = bm25 + pathMatches * (PATH_MATCH_WEIGHT + depth * PATH_ANCESTOR_BONUS);
    return { scope, score, bm25, pathMatches, depth, breadcrumb };
  });

  scored.sort((a, b) => b.score - a.score || b.depth - a.depth || a.scope.id.localeCompare(b.scope.id));
  return scored;
}

export function shortlistScopes(registry: ProjectScopes, query: ScopeMatchQuery, limit = DEFAULT_SCOPE_SHORTLIST): ScoredScope[] {
  return scoreScopes(registry, query).slice(0, Math.max(0, limit));
}

export type RoutingPlan =
  | { mode: "none" }
  | { mode: "flat"; candidates: ScoredScope[] }
  | { mode: "hierarchical"; topLevel: ScoredScope[]; childrenOf: (parentId: string) => ScoredScope[] };

/**
 * Selects flat routing when active scopes fit comfortably in one prompt (<= limit), otherwise
 * switches to 2-stage coarse-to-fine routing (Tier 1 areas first, then children under the pick).
 */
export function buildRoutingPlan(registry: ProjectScopes, query: ScopeMatchQuery, limit = DEFAULT_SCOPE_SHORTLIST): RoutingPlan {
  const scored = scoreScopes(registry, query);
  if (scored.length === 0) return { mode: "none" };
  if (scored.length <= limit) return { mode: "flat", candidates: scored };
  const byId = new Map(scored.map((s) => [s.scope.id, s]));
  // Aggregate descendant signal into top-level roots so coarse picking sees child path/keyword hits too.
  const rootAgg = new Map<string, number>();
  for (const entry of scored) {
    let rootId = entry.scope.id;
    try {
      rootId = scopeAncestors(registry, entry.scope.id)[0]?.id ?? entry.scope.id;
    } catch {
      /* keep self */
    }
    rootAgg.set(rootId, Math.max(rootAgg.get(rootId) ?? 0, entry.score));
  }
  const topLevel = scored
    .filter((s) => s.scope.parentId === null)
    .map((s) => ({ ...s, score: Math.max(s.score, rootAgg.get(s.scope.id) ?? 0) }))
    .sort((a, b) => b.score - a.score || a.scope.id.localeCompare(b.scope.id))
    .slice(0, limit);
  return {
    mode: "hierarchical",
    topLevel,
    childrenOf: (parentId: string) => {
      const parentScore = byId.get(parentId)?.scope.id;
      if (parentScore === undefined) return [];
      return scored
        .filter((s) => s.scope.parentId === parentId)
        .slice(0, limit);
    },
  };
}
