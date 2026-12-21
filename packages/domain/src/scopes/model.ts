// KAI-316: per-project Hybrid Dynamic 3-Tier Scopes registry.
// State lives in `<support>/projects/<project_id>/scopes.json`, separate from `development.json`
// so projects without the experimental Development Process can still organize durable facts and
// tasks into up to 3 tiers of modules/surfaces/concerns.
//
// Browser-safe: no Node imports. The daemon (`services/kairosd/src/scopes/`), context layer
// (`@kairos/context`), and desktop Settings all share these exports.

export const SCOPES_FILE_NAME = "scopes.json";
export const SCOPES_SCHEMA_VERSION = 1;
export const MAX_SCOPE_DEPTH = 3;
export const MAX_SECONDARY_SCOPES = 2;
export const MAX_SCOPE_DESCRIPTION = 160;
export const MAX_SCOPE_NAME = 80;
export const MAX_SCOPE_ANCHORS = 32;

/** Safe immutable scope ID segment used in `projects/<project_id>/scopes/<scope_id>/data.md`. */
export const SCOPE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const SCOPE_KINDS = ["service", "ui", "concern"] as const;
export type ScopeKind = (typeof SCOPE_KINDS)[number];

export const SCOPE_SOURCES = ["human", "seed", "steward"] as const;
export type ScopeSource = (typeof SCOPE_SOURCES)[number];

export const SCOPE_AUTO_STRUCTURES = ["off", "propose", "auto"] as const;
export type ScopeAutoStructure = (typeof SCOPE_AUTO_STRUCTURES)[number];

export const SCOPE_DEPTH_LIMITS = [1, 2, 3] as const;
export type ScopeMaxDepth = (typeof SCOPE_DEPTH_LIMITS)[number];

export const SCOPE_PROPOSAL_STATUSES = ["pending", "accepted", "rejected"] as const;
export type ScopeProposalStatus = (typeof SCOPE_PROPOSAL_STATUSES)[number];

export function isScopeKind(value: unknown): value is ScopeKind {
  return typeof value === "string" && (SCOPE_KINDS as readonly string[]).includes(value);
}

export function isScopeSource(value: unknown): value is ScopeSource {
  return typeof value === "string" && (SCOPE_SOURCES as readonly string[]).includes(value);
}

export function isScopeAutoStructure(value: unknown): value is ScopeAutoStructure {
  return typeof value === "string" && (SCOPE_AUTO_STRUCTURES as readonly string[]).includes(value);
}

export function isScopeMaxDepth(value: unknown): value is ScopeMaxDepth {
  return value === 1 || value === 2 || value === 3;
}

export function isScopeId(value: unknown): value is string {
  return typeof value === "string" && SCOPE_ID_PATTERN.test(value) && value !== "." && value !== "..";
}

/** One scope node in a project's tree (depth 1..maxDepth, capped at 3). Stored flat on disk by `id`. */
export interface ScopeNode {
  id: string;
  name: string;
  parentId: string | null;
  kind: ScopeKind;
  description: string;
  /** Repo-relative POSIX glob anchors (e.g., `services/kairosd/src/context/**`). */
  paths: string[];
  /** Search terms and aliases users write (e.g., `ksp`, `Settings`, `pty`). */
  aliases: string[];
  /** `human` scopes are never auto-renamed, reparented, merged, or archived by the steward. */
  source: ScopeSource;
  archived?: boolean;
  /** Optional link to a `development.json` module ID (e.g., `m6`). */
  developmentModuleId?: string;
  createdAt: string;
  updatedAt: string;
}

/** Draft node fields carried in proposals before application. */
export type ScopeNodeDraft = Omit<ScopeNode, "createdAt" | "updatedAt">;

/** Task-to-scope assignment: 1 primary scope + up to 2 secondary scopes. */
export interface ScopeTaskLink {
  primaryScopeId: string;
  secondaryScopeIds?: string[];
  source: ScopeSource;
  updatedAt: string;
}

interface ScopeProposalBase {
  id: string;
  reason: string;
  status: ScopeProposalStatus;
  createdAt: string;
  decidedAt?: string;
}

export type ScopeProposal =
  | (ScopeProposalBase & { kind: "create_scope"; parentId: string | null; scope: ScopeNodeDraft })
  | (ScopeProposalBase & { kind: "reparent_group"; groupScope: ScopeNodeDraft; childIds: string[] })
  | (ScopeProposalBase & { kind: "merge_scopes"; sourceId: string; targetId: string })
  | (ScopeProposalBase & { kind: "archive_scope"; scopeId: string });

export interface ScopeStewardRun {
  signature: string;
  ranAt: string;
  summary?: string;
  error?: string;
}

export interface ProjectScopes {
  schemaVersion: number;
  /** Per-project feature flag. Off by default unless explicitly enabled. */
  enabled: boolean;
  /** Max tree depth allowed for this project (1, 2, or 3). */
  maxDepth: ScopeMaxDepth;
  /** Dynamic tree behavior: `off` routes only, `propose` queues proposals, `auto` applies safe edits. */
  autoStructure: ScopeAutoStructure;
  scopes: ScopeNode[];
  /** Task key (uppercase) -> assigned primary (+ optional secondary) scope IDs. */
  taskLinks: Record<string, ScopeTaskLink>;
  proposals: ScopeProposal[];
  steward?: ScopeStewardRun;
  updatedAt: string;
}

export const SCOPE_ERROR_CODES = [
  "invalid_id",
  "duplicate_id",
  "unknown_scope",
  "unknown_parent",
  "depth_exceeded",
  "cycle",
  "human_locked",
  "archived_scope",
  "too_many_secondary",
  "invalid_proposal",
  "malformed_file",
  "scopes_off",
] as const;
export type ScopeErrorCode = (typeof SCOPE_ERROR_CODES)[number];

export class ScopeError extends Error {
  readonly code: ScopeErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;
  constructor(code: ScopeErrorCode, message: string, detail: Record<string, unknown> = {}) {
    super(message);
    this.name = "ScopeError";
    this.code = code;
    this.detail = detail;
  }
}

export function defaultProjectScopes(now: string = new Date().toISOString()): ProjectScopes {
  return {
    schemaVersion: SCOPES_SCHEMA_VERSION,
    enabled: false,
    maxDepth: MAX_SCOPE_DEPTH,
    autoStructure: "propose",
    scopes: [],
    taskLinks: {},
    proposals: [],
    updatedAt: now,
  };
}

/** Converts an arbitrary label into a safe immutable scope slug. */
export function slugifyScopeId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64)
    .replace(/[._-]+$/g, "");
  return slug === "" || slug === "." || slug === ".." ? "scope" : slug;
}

export function normalizeText(value: string, limit: number): string {
  const collapsed = value.split(/\s+/).filter(Boolean).join(" ");
  const chars = Array.from(collapsed);
  return chars.length <= limit ? collapsed : `${chars.slice(0, limit - 1).join("").trimEnd()}…`;
}

export function normalizeGlob(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
}

function asString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ScopeError("malformed_file", `${label} must be a string.`);
  return value;
}

function asStringArray(value: unknown, label: string, mapper: (v: string) => string = (v) => v.trim()): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    throw new ScopeError("malformed_file", `${label} must be an array of strings.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const cleaned = mapper(item);
    if (cleaned === "" || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= MAX_SCOPE_ANCHORS) break;
  }
  return out;
}

function parseDraft(raw: unknown, label: string): ScopeNodeDraft {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeError("malformed_file", `${label} must be an object.`);
  }
  const o = raw as Record<string, unknown>;
  const id = asString(o["id"], `${label}.id`);
  if (!isScopeId(id)) throw new ScopeError("malformed_file", `${label}.id is not a valid scope ID.`);
  const name = normalizeText(asString(o["name"], `${label}.name`), MAX_SCOPE_NAME);
  if (name === "") throw new ScopeError("malformed_file", `${label}.name must not be empty.`);
  const parentRaw = o["parentId"] ?? null;
  if (parentRaw !== null && !isScopeId(parentRaw)) {
    throw new ScopeError("malformed_file", `${label}.parentId must be a valid scope ID or null.`);
  }
  const kind = o["kind"];
  if (!isScopeKind(kind)) throw new ScopeError("malformed_file", `${label}.kind is invalid.`);
  const source = o["source"] ?? "steward";
  if (!isScopeSource(source)) throw new ScopeError("malformed_file", `${label}.source is invalid.`);
  const description = normalizeText(typeof o["description"] === "string" ? o["description"] : "", MAX_SCOPE_DESCRIPTION);
  const paths = asStringArray(o["paths"], `${label}.paths`, normalizeGlob);
  const aliases = asStringArray(o["aliases"], `${label}.aliases`, (v) => v.trim());
  const draft: ScopeNodeDraft = { id, name, parentId: parentRaw, kind, description, paths, aliases, source };
  if (o["archived"] === true) draft.archived = true;
  if (typeof o["developmentModuleId"] === "string" && o["developmentModuleId"].trim() !== "") {
    draft.developmentModuleId = o["developmentModuleId"].trim();
  }
  return draft;
}

function parseProposal(raw: unknown, index: number): ScopeProposal {
  const label = `proposals[${index}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeError("malformed_file", `${label} must be an object.`);
  }
  const o = raw as Record<string, unknown>;
  const id = asString(o["id"], `${label}.id`);
  const reason = asString(o["reason"], `${label}.reason`);
  const status = o["status"];
  if (!(SCOPE_PROPOSAL_STATUSES as readonly unknown[]).includes(status)) {
    throw new ScopeError("malformed_file", `${label}.status is invalid.`);
  }
  const createdAt = asString(o["createdAt"], `${label}.createdAt`);
  const decidedAt = typeof o["decidedAt"] === "string" ? o["decidedAt"] : undefined;
  const base: ScopeProposalBase = {
    id,
    reason,
    status: status as ScopeProposalStatus,
    createdAt,
    ...(decidedAt === undefined ? {} : { decidedAt }),
  };
  const kind = o["kind"];
  if (kind === "create_scope") {
    const parentRaw = o["parentId"] ?? null;
    if (parentRaw !== null && !isScopeId(parentRaw)) {
      throw new ScopeError("malformed_file", `${label}.parentId is invalid.`);
    }
    return { ...base, kind, parentId: parentRaw, scope: parseDraft(o["scope"], `${label}.scope`) };
  }
  if (kind === "reparent_group") {
    const childIds = asStringArray(o["childIds"], `${label}.childIds`, (v) => v.trim());
    if (childIds.some((c) => !isScopeId(c))) throw new ScopeError("malformed_file", `${label}.childIds contains an invalid ID.`);
    return { ...base, kind, groupScope: parseDraft(o["groupScope"], `${label}.groupScope`), childIds };
  }
  if (kind === "merge_scopes") {
    const sourceId = asString(o["sourceId"], `${label}.sourceId`);
    const targetId = asString(o["targetId"], `${label}.targetId`);
    if (!isScopeId(sourceId) || !isScopeId(targetId)) {
      throw new ScopeError("malformed_file", `${label} contains an invalid scope ID.`);
    }
    return { ...base, kind, sourceId, targetId };
  }
  if (kind === "archive_scope") {
    const scopeId = asString(o["scopeId"], `${label}.scopeId`);
    if (!isScopeId(scopeId)) throw new ScopeError("malformed_file", `${label}.scopeId is invalid.`);
    return { ...base, kind, scopeId };
  }
  throw new ScopeError("malformed_file", `${label}.kind is invalid.`);
}

/** Parses and validates `scopes.json`. Throws `ScopeError("malformed_file")` on invalid JSON or structure. */
export function parseProjectScopes(text: string): ProjectScopes {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ScopeError("malformed_file", `scopes.json is not valid JSON: ${(error as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ScopeError("malformed_file", "scopes.json must be a JSON object.");
  }
  const o = raw as Record<string, unknown>;
  const schemaVersion = o["schemaVersion"] ?? SCOPES_SCHEMA_VERSION;
  if (schemaVersion !== SCOPES_SCHEMA_VERSION) {
    throw new ScopeError("malformed_file", `Unsupported scopes schemaVersion ${String(schemaVersion)}.`);
  }
  if (typeof o["enabled"] !== "boolean") {
    throw new ScopeError("malformed_file", "scopes.json enabled must be a boolean.");
  }
  const maxDepth = o["maxDepth"] ?? MAX_SCOPE_DEPTH;
  if (!isScopeMaxDepth(maxDepth)) {
    throw new ScopeError("malformed_file", "scopes.json maxDepth must be 1, 2, or 3.");
  }
  const autoStructure = o["autoStructure"] ?? "propose";
  if (!isScopeAutoStructure(autoStructure)) {
    throw new ScopeError("malformed_file", "scopes.json autoStructure must be off, propose, or auto.");
  }
  const rawScopes = o["scopes"] ?? [];
  if (!Array.isArray(rawScopes)) throw new ScopeError("malformed_file", "scopes.json scopes must be an array.");
  const scopes: ScopeNode[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < rawScopes.length; i += 1) {
    const entry = rawScopes[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new ScopeError("malformed_file", `scopes[${i}] must be an object.`);
    }
    const eo = entry as Record<string, unknown>;
    const draft = parseDraft(eo, `scopes[${i}]`);
    if (seen.has(draft.id)) throw new ScopeError("malformed_file", `Duplicate scope ID "${draft.id}".`);
    seen.add(draft.id);
    const createdAt = typeof eo["createdAt"] === "string" ? eo["createdAt"] : new Date(0).toISOString();
    const updatedAt = typeof eo["updatedAt"] === "string" ? eo["updatedAt"] : createdAt;
    scopes.push({ ...draft, createdAt, updatedAt });
  }
  const rawLinks = o["taskLinks"] ?? {};
  if (typeof rawLinks !== "object" || rawLinks === null || Array.isArray(rawLinks)) {
    throw new ScopeError("malformed_file", "scopes.json taskLinks must be an object.");
  }
  const taskLinks: Record<string, ScopeTaskLink> = {};
  for (const [key, value] of Object.entries(rawLinks as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new ScopeError("malformed_file", `taskLinks.${key} must be an object.`);
    }
    const vo = value as Record<string, unknown>;
    const primaryScopeId = asString(vo["primaryScopeId"], `taskLinks.${key}.primaryScopeId`);
    if (!isScopeId(primaryScopeId)) throw new ScopeError("malformed_file", `taskLinks.${key}.primaryScopeId is invalid.`);
    const secondary = asStringArray(vo["secondaryScopeIds"], `taskLinks.${key}.secondaryScopeIds`, (v) => v.trim());
    if (secondary.some((s) => !isScopeId(s))) {
      throw new ScopeError("malformed_file", `taskLinks.${key}.secondaryScopeIds contains an invalid ID.`);
    }
    if (secondary.length > MAX_SECONDARY_SCOPES) {
      throw new ScopeError("malformed_file", `taskLinks.${key}.secondaryScopeIds exceeds ${MAX_SECONDARY_SCOPES}.`);
    }
    const source = vo["source"] ?? "steward";
    if (!isScopeSource(source)) throw new ScopeError("malformed_file", `taskLinks.${key}.source is invalid.`);
    const updatedAt = typeof vo["updatedAt"] === "string" ? vo["updatedAt"] : new Date(0).toISOString();
    const link: ScopeTaskLink = { primaryScopeId, source, updatedAt };
    if (secondary.length > 0) link.secondaryScopeIds = secondary;
    taskLinks[key.toUpperCase()] = link;
  }
  const rawProposals = o["proposals"] ?? [];
  if (!Array.isArray(rawProposals)) throw new ScopeError("malformed_file", "scopes.json proposals must be an array.");
  const proposals = rawProposals.map((p, i) => parseProposal(p, i));
  let steward: ScopeStewardRun | undefined;
  if (o["steward"] !== undefined) {
    if (typeof o["steward"] !== "object" || o["steward"] === null || Array.isArray(o["steward"])) {
      throw new ScopeError("malformed_file", "scopes.json steward must be an object.");
    }
    const so = o["steward"] as Record<string, unknown>;
    steward = {
      signature: asString(so["signature"], "steward.signature"),
      ranAt: asString(so["ranAt"], "steward.ranAt"),
      ...(typeof so["summary"] === "string" ? { summary: so["summary"] } : {}),
      ...(typeof so["error"] === "string" ? { error: so["error"] } : {}),
    };
  }
  const updatedAt = typeof o["updatedAt"] === "string" ? o["updatedAt"] : new Date(0).toISOString();
  const result: ProjectScopes = {
    schemaVersion: SCOPES_SCHEMA_VERSION,
    enabled: o["enabled"],
    maxDepth,
    autoStructure,
    scopes,
    taskLinks,
    proposals,
    updatedAt,
  };
  if (steward !== undefined) result.steward = steward;
  return result;
}

/** Deterministic canonical JSON encoding so unchanged state writes identical bytes. */
export function encodeProjectScopes(registry: ProjectScopes): string {
  const orderedLinks: Record<string, ScopeTaskLink> = {};
  for (const key of Object.keys(registry.taskLinks).sort()) {
    orderedLinks[key] = registry.taskLinks[key]!;
  }
  const payload: ProjectScopes = {
    schemaVersion: SCOPES_SCHEMA_VERSION,
    enabled: registry.enabled,
    maxDepth: registry.maxDepth,
    autoStructure: registry.autoStructure,
    scopes: [...registry.scopes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    taskLinks: orderedLinks,
    proposals: registry.proposals,
    ...(registry.steward === undefined ? {} : { steward: registry.steward }),
    updatedAt: registry.updatedAt,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
