// KAI-316: pure tree queries and invariant-preserving mutations for ProjectScopes.
// Depth is 1..maxDepth (capped at 3). Parent links never cycle, human scopes are never
// auto-modified by steward sources, and reparenting checks descendant subtree depth.
import type { DevelopmentModule } from "../development/model.js";
import {
  MAX_SCOPE_DESCRIPTION,
  MAX_SCOPE_NAME,
  MAX_SECONDARY_SCOPES,
  ScopeError,
  isScopeId,
  normalizeGlob,
  normalizeText,
  slugifyScopeId,
  type ProjectScopes,
  type ScopeAutoStructure,
  type ScopeKind,
  type ScopeMaxDepth,
  type ScopeNode,
  type ScopeNodeDraft,
  type ScopeProposal,
  type ScopeSource,
  type ScopeTaskLink,
} from "./model.js";

export function activeScopes(registry: ProjectScopes): ScopeNode[] {
  return registry.scopes.filter((s) => s.archived !== true);
}

export function findScope(registry: ProjectScopes, scopeId: string): ScopeNode | undefined {
  return registry.scopes.find((s) => s.id === scopeId);
}

export function scopeMap(registry: ProjectScopes): Map<string, ScopeNode> {
  return new Map(registry.scopes.map((s) => [s.id, s]));
}

export function scopeChildren(registry: ProjectScopes, parentId: string | null, includeArchived = false): ScopeNode[] {
  return registry.scopes.filter((s) => s.parentId === parentId && (includeArchived || s.archived !== true));
}

/** Root-to-leaf ancestor chain including `scopeId` itself. Throws on cycle or missing node. */
export function scopeAncestors(registry: ProjectScopes, scopeId: string): ScopeNode[] {
  const byId = scopeMap(registry);
  const chain: ScopeNode[] = [];
  const visited = new Set<string>();
  let cursor: string | null = scopeId;
  while (cursor !== null) {
    if (visited.has(cursor)) throw new ScopeError("cycle", `Scope parent cycle detected at "${cursor}".`, { scopeId: cursor });
    const node = byId.get(cursor);
    if (node === undefined) throw new ScopeError("unknown_scope", `Scope "${cursor}" does not exist.`, { scopeId: cursor });
    visited.add(cursor);
    chain.push(node);
    cursor = node.parentId;
  }
  return chain.reverse();
}

/** 1 for root (Tier 1), 2 for child (Tier 2), 3 for grandchild (Tier 3). */
export function scopeDepth(registry: ProjectScopes, scopeId: string): number {
  return scopeAncestors(registry, scopeId).length;
}

/** Height of the subtree rooted at `scopeId` (1 for a leaf, 2 for a parent of leaves, etc.). */
export function scopeSubtreeDepth(registry: ProjectScopes, scopeId: string): number {
  const byId = scopeMap(registry);
  const visit = (id: string, seen: Set<string>): number => {
    if (seen.has(id)) throw new ScopeError("cycle", `Scope parent cycle detected at "${id}".`, { scopeId: id });
    if (!byId.has(id)) throw new ScopeError("unknown_scope", `Scope "${id}" does not exist.`, { scopeId: id });
    const nextSeen = new Set(seen);
    nextSeen.add(id);
    const children = scopeChildren(registry, id, true);
    if (children.length === 0) return 1;
    return 1 + Math.max(...children.map((c) => visit(c.id, nextSeen)));
  };
  return visit(scopeId, new Set());
}

/** Lowest common ancestor scope ID across 1+ scopes, or null if they have no shared scope ancestor. */
export function lowestCommonAncestor(registry: ProjectScopes, scopeIds: readonly string[]): string | null {
  if (scopeIds.length === 0) return null;
  const chains = scopeIds.map((id) => scopeAncestors(registry, id).map((n) => n.id));
  const first = chains[0]!;
  let shared: string | null = null;
  for (let depth = 0; depth < first.length; depth += 1) {
    const candidate = first[depth]!;
    if (chains.every((c) => c[depth] === candidate)) shared = candidate;
    else break;
  }
  return shared;
}

/**
 * Resolves the active scope chain for a task: its primary scope's ancestors (root -> leaf),
 * followed by any non-duplicate ancestor nodes from up to 2 secondary scopes. Archived scopes
 * are omitted so launches stay focused on live ownership boundaries.
 */
export function activeScopeChain(registry: ProjectScopes, taskKey: string): ScopeNode[] {
  const link = registry.taskLinks[taskKey.toUpperCase()];
  if (link === undefined) return [];
  const orderedIds = [link.primaryScopeId, ...(link.secondaryScopeIds ?? []).slice(0, MAX_SECONDARY_SCOPES)];
  const seen = new Set<string>();
  const chain: ScopeNode[] = [];
  for (const id of orderedIds) {
    let ancestors: ScopeNode[];
    try {
      ancestors = scopeAncestors(registry, id);
    } catch {
      continue;
    }
    for (const node of ancestors) {
      if (node.archived === true || seen.has(node.id)) continue;
      seen.add(node.id);
      chain.push(node);
    }
  }
  return chain;
}

/** Strict invariant check for an existing node ID against maxDepth. */
function assertDepthFits(depth: number, maxDepth: ScopeMaxDepth, id: string): void {
  if (depth > maxDepth) {
    throw new ScopeError("depth_exceeded", `Scope "${id}" would sit at tier ${depth}, above maxDepth ${maxDepth}.`, { scopeId: id, depth, maxDepth });
  }
}

function assertMutableBy(node: ScopeNode, actor: ScopeSource): void {
  if (actor !== "human" && node.source === "human") {
    throw new ScopeError("human_locked", `Scope "${node.id}" is human-owned and cannot be altered by ${actor}.`, { scopeId: node.id, actor });
  }
}

export function setScopesConfig(
  registry: ProjectScopes,
  patch: { enabled?: boolean; maxDepth?: ScopeMaxDepth; autoStructure?: ScopeAutoStructure },
  now: string = new Date().toISOString(),
): ProjectScopes {
  if (patch.maxDepth !== undefined) {
    for (const s of activeScopes(registry)) {
      const depth = scopeDepth(registry, s.id);
      assertDepthFits(depth, patch.maxDepth, s.id);
    }
    registry.maxDepth = patch.maxDepth;
  }
  if (patch.enabled !== undefined) registry.enabled = patch.enabled;
  if (patch.autoStructure !== undefined) registry.autoStructure = patch.autoStructure;
  registry.updatedAt = now;
  return registry;
}

export function addScope(registry: ProjectScopes, draft: ScopeNodeDraft, now: string = new Date().toISOString()): ScopeNode {
  if (!isScopeId(draft.id)) throw new ScopeError("invalid_id", `Scope ID "${draft.id}" is invalid.`, { scopeId: draft.id });
  if (findScope(registry, draft.id) !== undefined) {
    throw new ScopeError("duplicate_id", `Scope "${draft.id}" already exists.`, { scopeId: draft.id });
  }
  let parentDepth = 0;
  if (draft.parentId !== null) {
    const parent = findScope(registry, draft.parentId);
    if (parent === undefined) throw new ScopeError("unknown_parent", `Parent scope "${draft.parentId}" does not exist.`, { parentId: draft.parentId });
    if (parent.archived === true) throw new ScopeError("archived_scope", `Parent scope "${draft.parentId}" is archived.`, { parentId: draft.parentId });
    parentDepth = scopeDepth(registry, parent.id);
  }
  assertDepthFits(parentDepth + 1, registry.maxDepth, draft.id);
  const node: ScopeNode = {
    id: draft.id,
    name: normalizeText(draft.name, MAX_SCOPE_NAME) || draft.id,
    parentId: draft.parentId,
    kind: draft.kind,
    description: normalizeText(draft.description, MAX_SCOPE_DESCRIPTION),
    paths: [...new Set(draft.paths.map(normalizeGlob).filter(Boolean))],
    aliases: [...new Set(draft.aliases.map((a) => a.trim()).filter(Boolean))],
    source: draft.source,
    ...(draft.archived === true ? { archived: true } : {}),
    ...(draft.developmentModuleId === undefined ? {} : { developmentModuleId: draft.developmentModuleId }),
    createdAt: now,
    updatedAt: now,
  };
  registry.scopes.push(node);
  registry.updatedAt = now;
  return node;
}

export function updateScope(
  registry: ProjectScopes,
  scopeId: string,
  patch: Partial<Pick<ScopeNode, "name" | "kind" | "description" | "paths" | "aliases" | "developmentModuleId" | "archived">>,
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeNode {
  const node = findScope(registry, scopeId);
  if (node === undefined) throw new ScopeError("unknown_scope", `Scope "${scopeId}" does not exist.`, { scopeId });
  assertMutableBy(node, actor);
  if (patch.name !== undefined) node.name = normalizeText(patch.name, MAX_SCOPE_NAME) || node.name;
  if (patch.kind !== undefined) node.kind = patch.kind;
  if (patch.description !== undefined) node.description = normalizeText(patch.description, MAX_SCOPE_DESCRIPTION);
  if (patch.paths !== undefined) node.paths = [...new Set(patch.paths.map(normalizeGlob).filter(Boolean))];
  if (patch.aliases !== undefined) node.aliases = [...new Set(patch.aliases.map((a) => a.trim()).filter(Boolean))];
  if (patch.developmentModuleId !== undefined) {
    if (patch.developmentModuleId === "") delete node.developmentModuleId;
    else node.developmentModuleId = patch.developmentModuleId;
  }
  if (patch.archived !== undefined) {
    if (patch.archived) node.archived = true;
    else delete node.archived;
  }
  if (actor === "human") node.source = "human";
  node.updatedAt = now;
  registry.updatedAt = now;
  return node;
}

export function reparentScope(
  registry: ProjectScopes,
  scopeId: string,
  newParentId: string | null,
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeNode {
  const node = findScope(registry, scopeId);
  if (node === undefined) throw new ScopeError("unknown_scope", `Scope "${scopeId}" does not exist.`, { scopeId });
  assertMutableBy(node, actor);
  if (newParentId === scopeId) throw new ScopeError("cycle", `Scope "${scopeId}" cannot be its own parent.`, { scopeId });
  let targetParentDepth = 0;
  if (newParentId !== null) {
    const parent = findScope(registry, newParentId);
    if (parent === undefined) throw new ScopeError("unknown_parent", `Parent scope "${newParentId}" does not exist.`, { parentId: newParentId });
    if (parent.archived === true) throw new ScopeError("archived_scope", `Parent scope "${newParentId}" is archived.`, { parentId: newParentId });
    const ancestors = scopeAncestors(registry, newParentId);
    if (ancestors.some((a) => a.id === scopeId)) {
      throw new ScopeError("cycle", `Reparenting "${scopeId}" under "${newParentId}" would create a cycle.`, { scopeId, newParentId });
    }
    targetParentDepth = ancestors.length;
  }
  const height = scopeSubtreeDepth(registry, scopeId);
  assertDepthFits(targetParentDepth + height, registry.maxDepth, scopeId);
  node.parentId = newParentId;
  if (actor === "human") node.source = "human";
  node.updatedAt = now;
  registry.updatedAt = now;
  return node;
}

/** Creates a new parent scope and moves the specified existing siblings underneath it atomically. */
export function groupSiblingsUnderParent(
  registry: ProjectScopes,
  groupDraft: ScopeNodeDraft,
  childIds: readonly string[],
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeNode {
  if (childIds.length === 0) throw new ScopeError("invalid_proposal", "Grouping requires at least one child scope.");
  const uniqueChildren = [...new Set(childIds)];
  const children = uniqueChildren.map((id) => {
    const node = findScope(registry, id);
    if (node === undefined) throw new ScopeError("unknown_scope", `Scope "${id}" does not exist.`, { scopeId: id });
    assertMutableBy(node, actor);
    return node;
  });
  const baseDepth = groupDraft.parentId === null ? 0 : scopeDepth(registry, groupDraft.parentId);
  for (const child of children) {
    const height = scopeSubtreeDepth(registry, child.id);
    assertDepthFits(baseDepth + 1 + height, registry.maxDepth, child.id);
  }
  const parent = addScope(registry, { ...groupDraft, source: actor }, now);
  for (const child of children) {
    child.parentId = parent.id;
    if (actor === "human") child.source = "human";
    child.updatedAt = now;
  }
  registry.updatedAt = now;
  return parent;
}

/** Archives a scope (never deletes its `data.md` file) and re-points active children to its parent. */
export function archiveScope(
  registry: ProjectScopes,
  scopeId: string,
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeNode {
  const node = findScope(registry, scopeId);
  if (node === undefined) throw new ScopeError("unknown_scope", `Scope "${scopeId}" does not exist.`, { scopeId });
  assertMutableBy(node, actor);
  for (const child of scopeChildren(registry, scopeId)) {
    child.parentId = node.parentId;
    child.updatedAt = now;
  }
  node.archived = true;
  if (actor === "human") node.source = "human";
  node.updatedAt = now;
  registry.updatedAt = now;
  return node;
}

/** Merges `sourceId` metadata, children, and task links into `targetId`, then archives `sourceId`. */
export function mergeScopes(
  registry: ProjectScopes,
  sourceId: string,
  targetId: string,
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): { source: ScopeNode; target: ScopeNode } {
  if (sourceId === targetId) throw new ScopeError("invalid_proposal", "Cannot merge a scope into itself.");
  const source = findScope(registry, sourceId);
  const target = findScope(registry, targetId);
  if (source === undefined) throw new ScopeError("unknown_scope", `Scope "${sourceId}" does not exist.`, { scopeId: sourceId });
  if (target === undefined) throw new ScopeError("unknown_scope", `Scope "${targetId}" does not exist.`, { scopeId: targetId });
  if (target.archived === true) throw new ScopeError("archived_scope", `Target scope "${targetId}" is archived.`, { scopeId: targetId });
  assertMutableBy(source, actor);
  const targetAncestors = scopeAncestors(registry, targetId);
  if (targetAncestors.some((a) => a.id === sourceId)) {
    throw new ScopeError("cycle", `Cannot merge "${sourceId}" into its descendant "${targetId}".`, { sourceId, targetId });
  }
  const children = scopeChildren(registry, sourceId);
  for (const child of children) {
    const height = scopeSubtreeDepth(registry, child.id);
    assertDepthFits(targetAncestors.length + height, registry.maxDepth, child.id);
  }
  for (const child of children) {
    child.parentId = targetId;
    child.updatedAt = now;
  }
  target.paths = [...new Set([...target.paths, ...source.paths])];
  target.aliases = [...new Set([...target.aliases, source.name, ...source.aliases])];
  target.updatedAt = now;
  for (const [taskKey, link] of Object.entries(registry.taskLinks)) {
    const nextPrimary = link.primaryScopeId === sourceId ? targetId : link.primaryScopeId;
    const nextSecondary = (link.secondaryScopeIds ?? [])
      .map((id) => (id === sourceId ? targetId : id))
      .filter((id, idx, arr) => id !== nextPrimary && arr.indexOf(id) === idx)
      .slice(0, MAX_SECONDARY_SCOPES);
    if (nextPrimary !== link.primaryScopeId || nextSecondary.join(",") !== (link.secondaryScopeIds ?? []).join(",")) {
      registry.taskLinks[taskKey] = {
        primaryScopeId: nextPrimary,
        ...(nextSecondary.length > 0 ? { secondaryScopeIds: nextSecondary } : {}),
        source: link.source,
        updatedAt: now,
      };
    }
  }
  source.archived = true;
  source.updatedAt = now;
  registry.updatedAt = now;
  return { source, target };
}

export function linkTaskToScopes(
  registry: ProjectScopes,
  taskKey: string,
  primaryScopeId: string,
  secondaryScopeIds: readonly string[] = [],
  source: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeTaskLink | null {
  const key = taskKey.trim().toUpperCase();
  const existing = registry.taskLinks[key];
  if (source !== "human" && existing?.source === "human") return null;
  const primary = findScope(registry, primaryScopeId);
  if (primary === undefined) throw new ScopeError("unknown_scope", `Scope "${primaryScopeId}" does not exist.`, { scopeId: primaryScopeId });
  if (primary.archived === true) throw new ScopeError("archived_scope", `Scope "${primaryScopeId}" is archived.`, { scopeId: primaryScopeId });
  const uniqueSecondary = [...new Set(secondaryScopeIds.filter((id) => id !== primaryScopeId))];
  if (uniqueSecondary.length > MAX_SECONDARY_SCOPES) {
    throw new ScopeError("too_many_secondary", `A task may link to at most ${MAX_SECONDARY_SCOPES} secondary scopes.`);
  }
  for (const id of uniqueSecondary) {
    const node = findScope(registry, id);
    if (node === undefined) throw new ScopeError("unknown_scope", `Secondary scope "${id}" does not exist.`, { scopeId: id });
    if (node.archived === true) throw new ScopeError("archived_scope", `Secondary scope "${id}" is archived.`, { scopeId: id });
  }
  const next: ScopeTaskLink = {
    primaryScopeId,
    ...(uniqueSecondary.length > 0 ? { secondaryScopeIds: uniqueSecondary } : {}),
    source,
    updatedAt: now,
  };
  registry.taskLinks[key] = next;
  registry.updatedAt = now;
  return next;
}

/** Applies a pending proposal (by human acceptance or automatic steward mode). */
export function applyProposal(
  registry: ProjectScopes,
  proposalId: string,
  actor: ScopeSource = "human",
  now: string = new Date().toISOString(),
): ScopeProposal {
  const proposal = registry.proposals.find((p) => p.id === proposalId);
  if (proposal === undefined) throw new ScopeError("invalid_proposal", `Proposal "${proposalId}" does not exist.`);
  if (proposal.status !== "pending") throw new ScopeError("invalid_proposal", `Proposal "${proposalId}" is already ${proposal.status}.`);
  if (proposal.kind === "create_scope") {
    addScope(registry, { ...proposal.scope, parentId: proposal.parentId, source: actor === "human" ? "human" : "steward" }, now);
  } else if (proposal.kind === "reparent_group") {
    groupSiblingsUnderParent(registry, proposal.groupScope, proposal.childIds, actor === "human" ? "human" : "steward", now);
  } else if (proposal.kind === "merge_scopes") {
    mergeScopes(registry, proposal.sourceId, proposal.targetId, actor === "human" ? "human" : "steward", now);
  } else {
    archiveScope(registry, proposal.scopeId, actor === "human" ? "human" : "steward", now);
  }
  proposal.status = "accepted";
  proposal.decidedAt = now;
  registry.updatedAt = now;
  return proposal;
}

export function rejectProposal(registry: ProjectScopes, proposalId: string, now: string = new Date().toISOString()): ScopeProposal {
  const proposal = registry.proposals.find((p) => p.id === proposalId);
  if (proposal === undefined) throw new ScopeError("invalid_proposal", `Proposal "${proposalId}" does not exist.`);
  if (proposal.status !== "pending") throw new ScopeError("invalid_proposal", `Proposal "${proposalId}" is already ${proposal.status}.`);
  proposal.status = "rejected";
  proposal.decidedAt = now;
  registry.updatedAt = now;
  return proposal;
}

/**
 * One-time optional seed from `development.json` modules. Existing scopes (especially human ones)
 * and modules already linked via `developmentModuleId` are never overwritten.
 */
export function seedFromDevelopmentModules(
  registry: ProjectScopes,
  modules: readonly DevelopmentModule[],
  kindForModule: (m: DevelopmentModule) => ScopeKind = defaultKindForModule,
  now: string = new Date().toISOString(),
): ScopeNode[] {
  const created: ScopeNode[] = [];
  const linkedModules = new Set(registry.scopes.map((s) => s.developmentModuleId).filter((id): id is string => id !== undefined));
  for (const mod of modules) {
    if (linkedModules.has(mod.id)) continue;
    let id = slugifyScopeId(mod.id);
    if (findScope(registry, id) !== undefined) id = slugifyScopeId(`${mod.id}-${mod.name}`);
    let suffix = 2;
    while (findScope(registry, id) !== undefined) {
      id = slugifyScopeId(`${mod.id}-${suffix}`);
      suffix += 1;
    }
    const cleanName = mod.name.replace(/`/g, "").trim();
    const added = addScope(registry, {
      id,
      name: cleanName || mod.id,
      parentId: null,
      kind: kindForModule(mod),
      description: `Seeded from development module ${mod.id}: ${cleanName || mod.id}.`,
      paths: [],
      aliases: [mod.id, cleanName].filter(Boolean),
      source: "seed",
      developmentModuleId: mod.id,
    }, now);
    created.push(added);
    linkedModules.add(mod.id);
  }
  return created;
}

function defaultKindForModule(mod: DevelopmentModule): ScopeKind {
  const text = `${mod.id} ${mod.name} ${mod.file ?? ""}`.toLowerCase();
  if (/\b(ui|tab|page|pane|shell|sidebar|canvas|desktop|frontend|web|view|tracker|files)\b/.test(text)) return "ui";
  if (/\b(ci|build|release|security|sandbox|sync|remote|analytics|reports)\b/.test(text)) return "concern";
  return "service";
}
