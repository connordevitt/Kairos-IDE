# Hybrid Dynamic 3-Tier Scopes (KAI-316)

**Status:** Implemented (2026-12-18), gated **off by default** (`scopes.enabled: false` in Settings, `enabled: false` per project in `scopes.json`).

## 1. Why

In M6, every project-level durable fact competes for the same 3,000 B `projects/<id>/data.md` file and the same `0.375 × F` floor inside `selectLaunchContext` (`H = 799` tokens). On larger projects, backend rules (`kairosd`, `kairos-pty`, KSP), UI rules (`Settings`, `Supervise`), and cross-cutting operational rules (`pnpm run heavy`, local CI) crowd each other out and leak irrelevant rules into unrelated launches.

Hybrid Dynamic 3-Tier Scopes adds a per-project ownership tree (capped at 3 tiers) that:
- Separates **routing (fast path)** from **restructuring (slow, threshold-triggered path)** so extraction never churns the taxonomy.
- Keeps disk files **flat by immutable `scope_id`** (`projects/<id>/scopes/<scope_id>/data.md`) so regrouping and reparenting never move files or break paths.
- Works independently of `development.json` while allowing an optional `developmentModuleId` foreign key to M1–M20 modules.

## 2. Deterministic grouping taxonomy

**Unifying rule (Change Coupling + Context Isolation):** a scope exists when its code or surface changes together and facts inside it would be noise to sibling scopes.

| `kind` | Boundary rule | Examples |
|---|---|---|
| `service` | Process, protocol seam, state store, or package ownership | `kairosd` → `sessions-and-data`, `coordinator` → `terminal-protocol` |
| `ui` | Route, tab/page, or distinct reusable pane/component | `desktop-shell` → `settings-page`, `supervise-tab` → `terminal-pane` |
| `concern` | Cross-cutting rules spanning services and UI | `local-ci`, `tauri-build`, `release-signing` |

Each node stores `id`, `name`, `parentId`, `kind`, `description` (≤ 160 chars), `paths` (POSIX glob anchors), `aliases`, `source` (`human | seed | steward`), optional `archived`, and optional `developmentModuleId`. Human-owned scopes (`source: "human"`) are never auto-modified, reparented, merged, or archived by the steward.

**Variable depth (0 → 1 → 2 → 3):** small projects remain flat (`0` or `1` tier); depth grows to `2` or `3` only where byte/task/sibling pressure triggers it, never past `maxDepth` (default `3`).

## 3. Storage & M6 alignment

```text
<support>/projects/<project-id>/
  data.md                  # project-wide & cross-cutting rules (unchanged)
  scopes.json              # tree registry, taskLinks (1 primary + <=2 secondary), proposals, steward state
  scopes/<scope-id>/
    data.md                # flat on disk, 2,000 B default cap, atomic 0600 writes
```

- Single-writer locked store in `services/kairosd/src/scopes/store.ts` (symlink-safe, atomic `0600` temp+fsync+rename, malformed JSON refused and never overwritten).
- `placeScopeFact` (`@kairos/context`) reuses M6's fact contract, byte budget check, symlink checks, and per-path async mutex, and adds **ancestor deduplication** against `projects/<id>/data.md` and every ancestor scope file.

## 4. Fast path: routing & launch injection

- **Shortlisting (`@kairos/domain/scopes`):** BM25 over `id + name + aliases + description + paths` plus weighted POSIX path-glob matches (deeper path hits receive a specificity bonus).
- **Extraction (`services/kairosd/src/scopes/routing.ts`):**
  - `≤ 10` active scopes: single flat shortlist inside the extraction prompt.
  - `> 10` active scopes: 2-stage coarse-to-fine routing (Stage 1 picks Tier 1 area; Stage 2 routes inside that subtree).
  - Shared rules naming 2+ sibling scopes collapse to their **Lowest Common Ancestor (LCA)**.
- **Launch selection (`selectHierarchicalLaunchContext` in `@kairos/context`):**
  - Empty scope chain delegates directly to `selectLaunchContext` (byte-identical to M6).
  - Active chain (`task` → deepest scope → ... → root scope → `project` → `user`) uses floors `task 0.30`, `scopes 0.35`, `project 0.15`, `user ~0.20`, Pass 2 most-specific first, emitted broadest-to-narrowest, capped strictly at `h_tokens`.
  - Fails open to flat `selectLaunchContext` if `scopes.json` is absent, disabled, or unreadable.

## 5. Slow path: dynamic Scope Steward

Signature-gated and cooldown-throttled (`minIntervalMs = 120_000`), evaluating deterministic triggers:
1. **Project → Tier 2 split:** `projects/<id>/data.md` ≥ 70% full (or ≥ 1 budget refusal) AND ≥ 3 un-scoped tasks cluster on an uncovered directory prefix.
2. **Tier 2 → Tier 3 split:** scope ≥ 70% full (or ≥ 1 refusal or ≥ 6 linked tasks) AND work splits into ≥ 2 uncovered subdirectories with ≥ 2 tasks each (guarded by `depth < maxDepth`).
3. **Tier 1 grouping:** `> 10` top-level scopes AND ≥ 3 non-human siblings share `kind` with `subtreeDepth + 1 ≤ maxDepth`.
4. **Idle archive:** empty non-human steward scope with 0 facts, 0 task links, 0 children, idle ≥ 60 days.

Mode `off` routes only; `propose` (default) queues deduplicated `ScopeProposal` entries; `auto` applies safe non-human proposals automatically.

## 6. Settings & schema

Added optional keys to `CoreSettings` and `settings.update` in `packages/ksp/schema/ksp/v1/context.schema.json` (zero Rust changes, zero migrations):
- `scopes.enabled`: boolean (default `false`)
- `scopes.max_depth`: `1 | 2 | 3` (default `3`)
- `scopes.auto_structure`: `"off" | "propose" | "auto"` (default `"propose"`)

Settings › Harness Configs › **Scopes** exposes the toggle, depth picker, and dynamic structure picker.

## 7. Follow-ups (not in this change)

- Dedicated KSP endpoints (`scopes.get`, `scopes.mutate`, `scopes.proposals`) and CLI subcommands (requires paired update to Rust `apps/desktop/src-tauri/src/ksp/policy.rs`).
- Feeding worktree/git touched file paths directly into the daemon `scopeSteward` `tasks()` query and extraction prompt query.
- Optional model-backed naming refinement using `SCOPE_STEWARD_SYSTEM_PROMPT` / `SCOPE_STEWARD_SCHEMA`.
- Proposed M6 amendment documenting `projects/<id>/scopes.json` and `projects/<id>/scopes/<scope_id>/data.md`, plus KAI-009 `scoped-data` benchmark evaluation before turning `scopes.enabled` on by default.
