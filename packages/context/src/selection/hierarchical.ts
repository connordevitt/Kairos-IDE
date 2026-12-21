// KAI-316: deterministic hierarchical launch context selection extending M6 section 6.
// Pure: no clock, no randomness, no I/O. Identical inputs give byte-identical output on every OS.
//
// When `scopes` is empty, delegates straight to `selectLaunchContext` so existing M6 behavior is
// byte-identical. When active scope files are supplied (ordered root -> leaf), budget F reserves:
//   task:   floor(0.30 * F)
//   scopes: floor(0.35 * F)   (filled most-specific first; unused flows into Pass 2)
//   project: floor(0.15 * F)
//   user:   remainder (at least ~0.20 * F)
// Fill order is most-specific first: task -> deepest scope -> ... -> root scope -> project -> user.
// Emit order is broadest-to-narrowest: user -> project -> root scope -> ... -> deepest scope -> task.
import { characters, estimateTokens } from "../placement/rules.js";
import { charLimit, disclosure, heading, selectLaunchContext } from "./select.js";
import type { LaunchContext, LaunchInput, ScopeFile } from "./types.js";

const HEADER = "## Kairos context\n";
const FACT = /^- .+/;

export interface ScopedLaunchFile {
  scope_id: string;
  name: string;
  path: string;
  lines: string[];
}

export interface HierarchicalLaunchInput extends LaunchInput {
  /** Active scope chain ordered broadest -> narrowest (e.g., [T1, T2, T3]). */
  scopes: ScopedLaunchFile[];
}

export interface HierarchicalLaunchContext extends LaunchContext {
  selected_scopes: { scope_id: string; count: number; characters: number }[];
  excluded_scopes: { scope_id: string; count: number; characters: number }[];
}

type FactLine = { line: string; index: number };
type Bucket =
  | { key: string; kind: "user" | "project" | "task"; file: ScopeFile; facts: FactLine[]; heading: string; path: string }
  | { key: string; kind: "scope"; scope_id: string; file: ScopedLaunchFile; facts: FactLine[]; heading: string; path: string };

const eligibleLines = (lines: readonly string[]): FactLine[] =>
  lines.map((line, index) => ({ line, index })).filter(({ line }) => FACT.test(line));

const lineCost = (line: string): number => characters(line) + 1;

export function selectHierarchicalLaunchContext(input: HierarchicalLaunchInput): HierarchicalLaunchContext {
  const activeScopes = input.scopes.filter((s) => eligibleLines(s.lines).length > 0);
  if (activeScopes.length === 0) {
    const flat = selectLaunchContext(input);
    return { ...flat, selected_scopes: [], excluded_scopes: [] };
  }

  const userFacts = eligibleLines(input.user.lines);
  const projectFacts = eligibleLines(input.project.lines);
  const taskFacts = eligibleLines(input.task.lines);

  const emitBuckets: Bucket[] = [
    { key: "user", kind: "user", file: input.user, facts: userFacts, heading: heading(input.user), path: input.user.path },
    { key: "project", kind: "project", file: input.project, facts: projectFacts, heading: heading(input.project), path: input.project.path },
    ...activeScopes.map((s): Bucket => ({
      key: `scope:${s.scope_id}`,
      kind: "scope",
      scope_id: s.scope_id,
      file: s,
      facts: eligibleLines(s.lines),
      heading: `\n### Scope ${s.name} (${s.scope_id})\n`,
      path: s.path,
    })),
    { key: "task", kind: "task", file: input.task, facts: taskFacts, heading: heading(input.task), path: input.task.path },
  ];

  const present = emitBuckets.filter((b) => b.facts.length > 0);
  const cap = input.h_tokens;
  const limit = charLimit(cap);
  const frame = characters(HEADER) + present.reduce((sum, b) => sum + characters(b.heading), 0);
  const all = present.reduce((sum, b) => sum + b.facts.reduce((m, f) => m + lineCost(f.line), 0), 0);
  const chosen = new Map<string, Set<number>>(emitBuckets.map((b) => [b.key, new Set<number>()]));

  // Fill order: most specific first (task -> deepest scope -> ... -> root scope -> project -> user).
  const fillBuckets = [...emitBuckets].reverse();

  if (present.length > 0 && frame + all <= limit) {
    for (const b of present) {
      const set = chosen.get(b.key)!;
      for (const f of b.facts) set.add(f.index);
    }
  } else if (present.length > 0) {
    const longestPath = Math.max(...emitBuckets.map((b) => characters(b.path)));
    const D = characters(disclosure(999, "x".repeat(longestPath)));
    const F = limit - frame - D;
    if (F > 0) {
      const floorTask = Math.floor(0.3 * F);
      const floorScopes = Math.floor(0.35 * F);
      const floorProject = Math.floor(0.15 * F);
      const floorUser = F - floorTask - floorScopes - floorProject;

      let usedTask = 0;
      let usedScopes = 0;
      let usedProject = 0;
      let usedUser = 0;
      let total = 0;

      // Pass 1: newest first within each tier's floor (scopes share one protected floor, deepest first).
      for (const b of fillBuckets) {
        const set = chosen.get(b.key)!;
        for (const f of [...b.facts].reverse()) {
          const c = lineCost(f.line);
          if (b.kind === "task") {
            if (usedTask + c > floorTask) break;
            usedTask += c;
          } else if (b.kind === "scope") {
            if (usedScopes + c > floorScopes) break;
            usedScopes += c;
          } else if (b.kind === "project") {
            if (usedProject + c > floorProject) break;
            usedProject += c;
          } else {
            if (usedUser + c > floorUser) break;
            usedUser += c;
          }
          set.add(f.index);
          total += c;
        }
      }

      // Pass 2: spend remaining headroom newest first, most specific first.
      for (const b of fillBuckets) {
        const set = chosen.get(b.key)!;
        for (const f of [...b.facts].reverse()) {
          if (set.has(f.index)) continue;
          const c = lineCost(f.line);
          if (total + c > F) continue;
          set.add(f.index);
          total += c;
        }
      }
    }
  }

  const selected: LaunchContext["selected"] = [];
  const excluded: LaunchContext["excluded"] = [];
  const selected_scopes: HierarchicalLaunchContext["selected_scopes"] = [];
  const excluded_scopes: HierarchicalLaunchContext["excluded_scopes"] = [];
  const droppedForDisclosure: { count: number; specificity: number; path: string }[] = [];

  let body = "";
  let totalExcluded = 0;
  for (let i = 0; i < emitBuckets.length; i += 1) {
    const b = emitBuckets[i]!;
    const set = chosen.get(b.key)!;
    const keep = b.facts.filter((f) => set.has(f.index));
    const drop = b.facts.filter((f) => !set.has(f.index));
    const keepChars = keep.reduce((sum, f) => sum + lineCost(f.line), 0);
    const dropChars = drop.reduce((sum, f) => sum + lineCost(f.line), 0);
    if (keep.length > 0) {
      body += b.heading + keep.map((f) => `${f.line}\n`).join("");
      if (b.kind === "scope") selected_scopes.push({ scope_id: b.scope_id, count: keep.length, characters: keepChars });
      else selected.push({ scope: b.kind, count: keep.length, characters: keepChars });
    }
    if (drop.length > 0) {
      totalExcluded += drop.length;
      if (b.kind === "scope") excluded_scopes.push({ scope_id: b.scope_id, count: drop.length, characters: dropChars });
      else excluded.push({ scope: b.kind, count: drop.length, characters: dropChars });
      droppedForDisclosure.push({ count: drop.length, specificity: i, path: b.path });
    }
  }

  if (totalExcluded > 0 && body !== "") {
    // Most excluded facts; ties go to most specific (highest emit index).
    droppedForDisclosure.sort((a, b) => b.count - a.count || b.specificity - a.specificity);
    const worst = droppedForDisclosure[0];
    if (worst !== undefined) body += disclosure(totalExcluded, worst.path);
  }

  const text = body === "" ? "" : HEADER + body;
  const chars = characters(text);
  return {
    text,
    characters: chars,
    estimated_tokens: estimateTokens(chars),
    cap_tokens: cap,
    x_tokens: input.x_tokens,
    selected,
    excluded,
    selected_scopes,
    excluded_scopes,
  };
}
