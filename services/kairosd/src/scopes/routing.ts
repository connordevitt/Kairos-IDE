// KAI-316: scoped extraction routing helpers (fast path — never mutates the scope tree).
// When a project has Scopes enabled and active scopes exist:
// - <= 10 active scopes: single flat shortlist inside the extraction prompt.
// - > 10 active scopes: 2-stage coarse-to-fine routing (Stage 1 picks Tier 1 area, Stage 2 picks
//   within that area's children, keeping every model call compact and reducing position bias).
// Also enforces Lowest Common Ancestor (LCA) guidance so shared rules stay at the parent or project.
import {
  DEFAULT_SCOPE_SHORTLIST,
  buildRoutingPlan,
  findScope,
  lowestCommonAncestor,
  scopeAncestors,
  type ProjectScopes,
  type ScoredScope,
} from "@kairos/domain/scopes";
import { EXTRACTION_INSTRUCTIONS, PROMPT_LIMIT, oneLine, type Catalog } from "@kairos/domain/builtin-agent-instructions";
import { DEFAULT_CONFIDENCE_THRESHOLD, DESTINATIONS, KINDS, TEXT_LIMIT, validateAtom, type Atom } from "../core-agents/prompts.js";

export const SCOPE_ROUTING_INSTRUCTIONS = `Scopes are enabled for this project. Each listed scope has an id, kind (service, ui, or concern), path anchors, and description.
When a durable preference belongs specifically to one listed scope (and would be noise in sibling scopes), use destination "scope" and target_id set to that exact scope id.
If a preference applies across two or more sibling scopes, route it to their parent scope (or "project" if it applies across top-level areas). Never duplicate facts into multiple sibling scopes.`;

export const SCOPED_EXTRACTION_SCHEMA = {
  type: "object",
  properties: {
    atoms: {
      type: "array",
      items: {
        type: "object",
        properties: {
          applies_to: { type: "string", enum: ["now", "later"] },
          quote: { type: "string" },
          text: { type: "string" },
          kind: { type: "string", enum: [...KINDS] },
          destination: { type: "string", enum: [...DESTINATIONS, "scope"] },
          target_id: { type: "string" },
          confidence: { type: "number" },
          title: { type: "string" },
          rationale: { type: "string" },
        },
        required: ["applies_to", "quote", "text", "kind", "destination", "target_id", "confidence", "title", "rationale"],
        additionalProperties: false,
      },
    },
  },
  required: ["atoms"],
  additionalProperties: false,
} as const;

export const COARSE_SCOPE_SYSTEM_PROMPT = "You pick the single best project scope subtree for a durable preference. Reply with only the JSON object.";
export const COARSE_SCOPE_SCHEMA = {
  type: "object",
  properties: {
    scope_id: { type: ["string", "null"] },
    confidence: { type: "number" },
  },
  required: ["scope_id", "confidence"],
  additionalProperties: false,
} as const;

export type ScopedAtom =
  | { destination: "scope"; scope_id: string; ancestor_scope_ids: string[]; text: string; quote: string; confidence: number; title: string; rationale: string }
  | { destination: Exclude<Atom["destination"], never>; atom: Atom };

function formatScopeLines(entries: readonly ScoredScope[]): string[] {
  return entries.map((e) => {
    const anchors = e.scope.paths.length > 0 ? ` | paths: ${e.scope.paths.slice(0, 4).join(", ")}` : "";
    return `${e.scope.id} | ${e.scope.kind} | ${oneLine(e.breadcrumb, 80)} — ${oneLine(e.scope.description, 120)}${anchors}`;
  });
}

export function buildScopedExtractionMessage(
  catalog: Catalog,
  currentTaskId: string | null,
  prompt: string,
  candidates: readonly ScoredScope[],
): string {
  const lines = [
    EXTRACTION_INSTRUCTIONS,
    "",
    SCOPE_ROUTING_INSTRUCTIONS,
    "",
    `Current project: ${catalog.name} (id ${catalog.id})`,
    "Configured projects (ID | name):",
  ];
  for (const p of catalog.projects) lines.push(`${p.id} | ${p.name}`);
  lines.push("Project scopes (id | kind | hierarchy — description | paths):");
  if (candidates.length === 0) lines.push("(none)");
  else lines.push(...formatScopeLines(candidates));
  lines.push("Relevant open tasks (ID | project ID | title — summary):");
  for (const row of catalog.tasks) {
    const marker = currentTaskId !== null && row.id === currentTaskId.toUpperCase() ? "  <-- current task" : "";
    lines.push(`${row.id} | ${row.project_id} | ${row.title} — ${row.summary}${marker}`);
  }
  if (catalog.tasks.length === 0) lines.push("(none)");
  lines.push("", "User prompt:", "<<<", prompt.slice(0, PROMPT_LIMIT), ">>>");
  return lines.join("\n");
}

export function buildCoarseScopeMessage(projectName: string, topLevel: readonly ScoredScope[], prompt: string): string {
  const lines = [
    `Project: ${oneLine(projectName, 80)}.`,
    "Pick the single top-level scope subtree that best covers the prompt's durable facts, or null if rules are project-wide or cross-cutting without a listed match.",
    "Top-level scopes (id | kind | name — description | paths):",
    ...formatScopeLines(topLevel),
    "",
    "User prompt:",
    "<<<",
    prompt.slice(0, PROMPT_LIMIT),
    ">>>",
    "Reply with only the JSON object.",
  ];
  return lines.join("\n");
}

/**
 * Selects the candidate scopes to show the extraction model. Uses a single flat shortlist when
 * the tree fits within `limit`; otherwise runs the caller-provided coarse picker on Tier 1 areas
 * and returns that area + its children (and falls back cleanly if the picker returns null).
 */
export async function resolveScopeCandidates(
  registry: ProjectScopes,
  projectName: string,
  query: { text: string; paths?: readonly string[] },
  pickTopLevel: (message: string) => Promise<string | null>,
  limit = DEFAULT_SCOPE_SHORTLIST,
): Promise<ScoredScope[]> {
  const plan = buildRoutingPlan(registry, query, limit);
  if (plan.mode === "none") return [];
  if (plan.mode === "flat") return plan.candidates;
  const chosenId = await pickTopLevel(buildCoarseScopeMessage(projectName, plan.topLevel, query.text)).catch(() => null);
  if (chosenId === null) return plan.topLevel;
  const root = plan.topLevel.find((s) => s.scope.id === chosenId);
  if (root === undefined) return plan.topLevel;
  const children = plan.childrenOf(root.scope.id);
  const grandChildren = children.flatMap((c) => plan.childrenOf(c.scope.id));
  return [root, ...children, ...grandChildren].slice(0, limit);
}

/**
 * Validates one extraction atom when Scopes are enabled. Handles `destination === "scope"` (checking
 * the listed candidate IDs, preference-only rule, confidence threshold, and exact verbatim quote),
 * and delegates standard destinations (`user`, `project`, `task`, `new_task`) to `validateAtom`.
 */
export function validateScopedAtom(
  raw: unknown,
  catalog: Catalog,
  registry: ProjectScopes,
  allowedScopeIds: ReadonlySet<string>,
  prompt: string,
  threshold = DEFAULT_CONFIDENCE_THRESHOLD,
): { atom: ScopedAtom; inbox: string | null } | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["destination"] !== "scope") {
    const standard = validateAtom(raw, catalog, prompt, threshold);
    if (standard === null) return null;
    return { atom: { destination: standard.atom.destination, atom: standard.atom }, inbox: standard.inbox };
  }
  const quote = String(obj["quote"] ?? "");
  const rawText = String(obj["text"] ?? "").split(/\s+/).filter(Boolean).join(" ");
  const text = oneLine(rawText, TEXT_LIMIT);
  const kind = obj["kind"];
  const targetId = String(obj["target_id"] ?? "").trim();
  const confidence = obj["confidence"];
  if (text === "" || kind !== "preference" || typeof confidence !== "number" || !Number.isFinite(confidence)) {
    return null;
  }
  const normalizedPrompt = prompt.split(/\s+/).filter(Boolean).join(" ").toLowerCase();
  const normalizedQuote = quote.split(/\s+/).filter(Boolean).join(" ").toLowerCase();
  const safeConfidence = Math.min(Math.max(confidence, 0), 1);
  const node = findScope(registry, targetId);
  const scopedBase: ScopedAtom = {
    destination: "scope",
    scope_id: targetId,
    ancestor_scope_ids: [],
    text,
    quote,
    confidence: safeConfidence,
    title: oneLine(obj["title"], 80) || text.slice(0, 40),
    rationale: oneLine(obj["rationale"], 200),
  };
  if (obj["applies_to"] === "now") return { atom: scopedBase, inbox: "applies only to the current request" };
  if (normalizedQuote === "" || !normalizedPrompt.includes(normalizedQuote)) {
    return { atom: scopedBase, inbox: "quote not found verbatim in the prompt" };
  }
  if (safeConfidence < threshold) {
    return { atom: scopedBase, inbox: `confidence ${safeConfidence.toFixed(2)} below threshold ${threshold.toFixed(2)}` };
  }
  if (rawText.length > TEXT_LIMIT || rawText.split(/(?<=[.!?])\s+/).filter((p) => p.trim() !== "").length > 2) {
    return { atom: scopedBase, inbox: "memory text exceeds two sentences or 200 characters" };
  }
  if (!allowedScopeIds.has(targetId) || node === undefined || node.archived === true) {
    return { atom: scopedBase, inbox: `unknown or unlisted scope "${oneLine(targetId, 40)}"` };
  }
  // If multiple sibling scope IDs are named explicitly in the quote, route to their LCA (or project).
  const mentionedSiblings = [...allowedScopeIds].filter((id) => {
    const s = findScope(registry, id);
    if (s === undefined) return false;
    return normalizedQuote.includes(s.id.toLowerCase()) || (s.name.length >= 4 && normalizedQuote.includes(s.name.toLowerCase()));
  });
  let resolvedTarget = targetId;
  if (mentionedSiblings.length >= 2) {
    try {
      const lca = lowestCommonAncestor(registry, mentionedSiblings);
      if (lca !== null) resolvedTarget = lca;
    } catch {
      /* keep original validated target */
    }
  }
  const ancestors = scopeAncestors(registry, resolvedTarget)
    .slice(0, -1)
    .map((n) => n.id);
  return {
    atom: { ...scopedBase, scope_id: resolvedTarget, ancestor_scope_ids: ancestors },
    inbox: null,
  };
}
