// KAI-316: daemon-side Hybrid Dynamic 3-Tier Scopes runtime.
export { createScopeStore, type ScopeStore, type ScopeStoreOptions } from "./store.js";
export { createScopeSteward, type ScopeSteward, type ScopeStewardOptions, type ScopeStewardResult } from "./steward.js";
export {
  COARSE_SCOPE_SCHEMA,
  COARSE_SCOPE_SYSTEM_PROMPT,
  SCOPED_EXTRACTION_SCHEMA,
  SCOPE_ROUTING_INSTRUCTIONS,
  buildCoarseScopeMessage,
  buildScopedExtractionMessage,
  resolveScopeCandidates,
  validateScopedAtom,
  type ScopedAtom,
} from "./routing.js";
