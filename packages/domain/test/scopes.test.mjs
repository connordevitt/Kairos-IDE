import assert from "node:assert/strict";
import test from "node:test";
import {
  ScopeError,
  activeScopeChain,
  addScope,
  applyProposal,
  archiveScope,
  buildRoutingPlan,
  defaultProjectScopes,
  encodeProjectScopes,
  evaluateScopeTriggers,
  globMatches,
  groupSiblingsUnderParent,
  linkTaskToScopes,
  lowestCommonAncestor,
  mergeScopes,
  parseProjectScopes,
  rejectProposal,
  reparentScope,
  scopeAncestors,
  scopeDepth,
  scopeStewardIsDue,
  scopeStewardSignature,
  scoreScopes,
  seedFromDevelopmentModules,
  setScopesConfig,
} from "@kairos/domain/scopes";

const T0 = "2026-12-18T00:00:00.000Z";
const T1 = "2026-12-18T01:00:00.000Z";

function makeDraft(overrides) {
  return {
    id: "kairosd",
    name: "Coordinator daemon",
    parentId: null,
    kind: "service",
    description: "Owns coordinator state and protocols.",
    paths: ["services/kairosd/**"],
    aliases: ["daemon", "coordinator"],
    source: "steward",
    ...overrides,
  };
}

test("parseProjectScopes and encodeProjectScopes round-trip deterministically", () => {
  const reg = defaultProjectScopes(T0);
  reg.enabled = true;
  addScope(reg, makeDraft({ id: "runtime", name: "Runtime", paths: [] }), T0);
  addScope(reg, makeDraft({ id: "kairosd", parentId: "runtime" }), T0);
  linkTaskToScopes(reg, "kai-316", "kairosd", [], "human", T0);

  const encoded = encodeProjectScopes(reg);
  const parsed = parseProjectScopes(encoded);
  assert.deepEqual(parsed, { ...reg, scopes: [...reg.scopes].sort((a, b) => a.id.localeCompare(b.id)) });
  assert.equal(encodeProjectScopes(parsed), encoded);
});

test("parseProjectScopes rejects malformed JSON, bad IDs, and duplicate scopes", () => {
  assert.throws(() => parseProjectScopes("{"), (e) => e instanceof ScopeError && e.code === "malformed_file");
  assert.throws(() => parseProjectScopes(JSON.stringify({ enabled: "yes" })), (e) => e instanceof ScopeError && e.code === "malformed_file");
  assert.throws(
    () =>
      parseProjectScopes(
        JSON.stringify({
          enabled: true,
          scopes: [
            makeDraft({ id: "Bad ID!" }),
          ],
        }),
      ),
    (e) => e instanceof ScopeError && e.code === "malformed_file",
  );
  assert.throws(
    () =>
      parseProjectScopes(
        JSON.stringify({
          enabled: true,
          scopes: [makeDraft({ id: "dup" }), makeDraft({ id: "dup" })],
        }),
      ),
    (e) => e instanceof ScopeError && e.code === "malformed_file",
  );
});

test("tree enforces maxDepth <= 3, prevents cycles, and protects human-owned scopes", () => {
  const reg = defaultProjectScopes(T0);
  reg.enabled = true;
  addScope(reg, makeDraft({ id: "t1", name: "Tier 1", source: "human" }), T0);
  addScope(reg, makeDraft({ id: "t2", name: "Tier 2", parentId: "t1" }), T0);
  addScope(reg, makeDraft({ id: "t3", name: "Tier 3", parentId: "t2" }), T0);
  assert.equal(scopeDepth(reg, "t3"), 3);
  assert.deepEqual(scopeAncestors(reg, "t3").map((s) => s.id), ["t1", "t2", "t3"]);
  assert.throws(() => addScope(reg, makeDraft({ id: "t4", name: "Tier 4", parentId: "t3" }), T0), (e) => e.code === "depth_exceeded");
  assert.throws(() => reparentScope(reg, "t1", "t3", "human", T1), (e) => e.code === "cycle");
  assert.throws(() => archiveScope(reg, "t1", "steward", T1), (e) => e.code === "human_locked");
  assert.throws(() => setScopesConfig(reg, { maxDepth: 2 }, T1), (e) => e.code === "depth_exceeded");

  // Grouping a subtree of height 2 under a depth-2 parent exceeds maxDepth 3.
  addScope(reg, makeDraft({ id: "other", name: "Other" }), T0);
  addScope(reg, makeDraft({ id: "other-child", name: "Other Child", parentId: "other" }), T0);
  assert.throws(() => reparentScope(reg, "t2", "other-child", "human", T1), (e) => e.code === "depth_exceeded");
  // Moving it under a depth-1 parent keeps total depth at 3 (allowed).
  reparentScope(reg, "t2", "other", "human", T1);
  assert.equal(scopeDepth(reg, "t3"), 3);
});

test("lowestCommonAncestor, activeScopeChain, mergeScopes, archiveScope, and seedFromDevelopmentModules work cleanly", () => {
  const reg = defaultProjectScopes(T0);
  reg.enabled = true;
  addScope(reg, makeDraft({ id: "ui", name: "Desktop UI", kind: "ui", paths: ["apps/desktop/src/**"] }), T0);
  addScope(reg, makeDraft({ id: "settings", name: "Settings page", parentId: "ui", kind: "ui", paths: ["apps/desktop/src/renderer/settings/**"] }), T0);
  addScope(reg, makeDraft({ id: "supervise", name: "Supervise tab", parentId: "ui", kind: "ui", paths: ["apps/desktop/src/renderer/supervise/**"] }), T0);
  addScope(reg, makeDraft({ id: "proto", name: "Terminal protocol", kind: "service", paths: ["packages/ksp/**"] }), T0);

  assert.equal(lowestCommonAncestor(reg, ["settings", "supervise"]), "ui");
  assert.equal(lowestCommonAncestor(reg, ["settings", "proto"]), null);

  linkTaskToScopes(reg, "KAI-400", "supervise", ["proto"], "human", T0);
  assert.deepEqual(activeScopeChain(reg, "kai-400").map((s) => s.id), ["ui", "supervise", "proto"]);
  assert.equal(linkTaskToScopes(reg, "KAI-400", "settings", [], "steward", T1), null);
  assert.throws(() => linkTaskToScopes(reg, "KAI-401", "ui", ["settings", "supervise", "proto"], "human", T1), (e) => e.code === "too_many_secondary");

  mergeScopes(reg, "proto", "supervise", "human", T1);
  assert.equal(reg.scopes.find((s) => s.id === "proto").archived, true);
  assert.deepEqual(reg.taskLinks["KAI-400"].secondaryScopeIds, undefined);
  assert.ok(reg.scopes.find((s) => s.id === "supervise").paths.includes("packages/ksp/**"));

  const seeded = seedFromDevelopmentModules(reg, [
    { id: "m1", name: "Coordinator daemon (`kairosd`)", criteriaAccepted: false, implemented: true, qaAccepted: false },
    { id: "m15", name: "Agent panes UI", criteriaAccepted: false, implemented: false, qaAccepted: false },
  ], undefined, T1);
  assert.equal(seeded.length, 2);
  assert.equal(seeded.find((s) => s.developmentModuleId === "m1").kind, "service");
  assert.equal(seeded.find((s) => s.developmentModuleId === "m15").kind, "ui");
  // Idempotent re-seed skips already-linked modules.
  assert.equal(seedFromDevelopmentModules(reg, [{ id: "m1", name: "Dup", criteriaAccepted: false, implemented: false, qaAccepted: false }], undefined, T1).length, 0);

  // Group siblings under a new Tier 1 area.
  const grp = groupSiblingsUnderParent(reg, makeDraft({ id: "core", name: "Core", paths: [] }), ["m1"], "human", T1);
  assert.equal(grp.id, "core");
  assert.equal(reg.scopes.find((s) => s.id === "m1").parentId, "core");

  archiveScope(reg, "core", "human", T1);
  assert.equal(reg.scopes.find((s) => s.id === "m1").parentId, null);
});

test("globMatches, scoreScopes, and buildRoutingPlan prefer specific paths and switch to hierarchical mode", () => {
  assert.equal(globMatches("services/kairosd/src/context/**", "services/kairosd/src/context/placement.ts"), true);
  assert.equal(globMatches("apps/desktop/src/renderer/settings/*", "apps/desktop/src/renderer/settings/model.ts"), true);
  assert.equal(globMatches("apps/desktop/src/renderer/settings/*", "apps/desktop/src/renderer/settings/sections/HarnessTab.tsx"), false);
  assert.equal(globMatches("apps/desktop/src/renderer/settings/**", "apps/desktop/src/renderer/settings/sections/HarnessTab.tsx"), true);

  const reg = defaultProjectScopes(T0);
  reg.enabled = true;
  addScope(reg, makeDraft({ id: "kairosd", name: "Daemon", paths: ["services/kairosd/**"] }), T0);
  addScope(reg, makeDraft({ id: "context", name: "Context engine", parentId: "kairosd", paths: ["services/kairosd/src/context/**"], aliases: ["data.md", "scoped"] }), T0);
  addScope(reg, makeDraft({ id: "settings-ui", name: "Settings page", kind: "ui", paths: ["apps/desktop/src/renderer/settings/**"], aliases: ["preferences"] }), T0);

  const ranked = scoreScopes(reg, { text: "update data.md rules", paths: ["services/kairosd/src/context/placement.ts"] });
  assert.equal(ranked[0].scope.id, "context");
  assert.equal(buildRoutingPlan(reg, { text: "data.md" }, 10).mode, "flat");

  // Add enough scopes to trigger 2-stage coarse-to-fine routing.
  for (let i = 0; i < 10; i += 1) {
    addScope(reg, makeDraft({ id: `mod-${i}`, name: `Module ${i}`, parentId: "kairosd", paths: [`services/mod-${i}/**`] }), T0);
  }
  const plan = buildRoutingPlan(reg, { text: "settings preferences", paths: ["apps/desktop/src/renderer/settings/model.ts"] }, 10);
  assert.equal(plan.mode, "hierarchical");
  assert.ok(plan.topLevel.some((s) => s.scope.id === "settings-ui"));
  assert.ok(plan.childrenOf("kairosd").length > 0);
});

test("evaluateScopeTriggers handles project overflow, child split, root grouping, idle archive, and dedup", () => {
  const reg = defaultProjectScopes(T0);
  reg.enabled = true;
  reg.autoStructure = "propose";

  const projectSplitSignals = {
    projectDataBytes: 2_300,
    projectDataLimitBytes: 3_000,
    projectBudgetRefusals: 1,
    scopeBytes: {},
    scopeLimitBytes: {},
    scopeBudgetRefusals: {},
    scopeFactCounts: {},
    tasks: [
      { taskKey: "KAI-1", title: "A", paths: ["services/kairosd/a.ts"], updatedAt: T0, isOpen: true },
      { taskKey: "KAI-2", title: "B", paths: ["services/kairosd/b.ts"], updatedAt: T0, isOpen: true },
      { taskKey: "KAI-3", title: "C", paths: ["services/kairosd/c.ts"], updatedAt: T0, isOpen: true },
    ],
  };

  const first = evaluateScopeTriggers(reg, projectSplitSignals, T0);
  assert.equal(first.length, 1);
  assert.equal(first[0].kind, "create_scope");
  assert.equal(first[0].scope.paths[0], "services/kairosd/**");
  reg.proposals.push(...first);
  // Deduplicated while pending.
  assert.equal(evaluateScopeTriggers(reg, projectSplitSignals, T1).length, 0);
  // Rejecting also stops nagging.
  rejectProposal(reg, first[0].id, T1);
  assert.equal(evaluateScopeTriggers(reg, projectSplitSignals, T1).length, 0);

  // Accept via applyProposal directly on a fresh proposal for child split testing.
  const parent = addScope(reg, makeDraft({ id: "svc", name: "Service", paths: ["services/app"] }), T0);
  for (let i = 1; i <= 6; i += 1) {
    linkTaskToScopes(reg, `APP-${i}`, parent.id, [], "steward", T0);
  }
  const splitSignals = {
    projectDataBytes: 100,
    projectDataLimitBytes: 3_000,
    projectBudgetRefusals: 0,
    scopeBytes: { svc: 1_600 },
    scopeLimitBytes: { svc: 2_000 },
    scopeBudgetRefusals: {},
    scopeFactCounts: { svc: 10 },
    tasks: [
      { taskKey: "APP-1", title: "a", paths: ["services/app/auth/a.ts"], updatedAt: T0, isOpen: true },
      { taskKey: "APP-2", title: "b", paths: ["services/app/auth/b.ts"], updatedAt: T0, isOpen: true },
      { taskKey: "APP-3", title: "c", paths: ["services/app/billing/c.ts"], updatedAt: T0, isOpen: true },
      { taskKey: "APP-4", title: "d", paths: ["services/app/billing/d.ts"], updatedAt: T0, isOpen: true },
    ],
  };
  const splitProps = evaluateScopeTriggers(reg, splitSignals, T1);
  assert.equal(splitProps.filter((p) => p.kind === "create_scope" && p.parentId === "svc").length, 2);
  reg.proposals.push(...splitProps);
  applyProposal(reg, splitProps[0].id, "steward", T1);
  assert.equal(scopeDepth(reg, splitProps[0].scope.id), 2);

  // Root sibling bloat (>10 roots with >=3 sharing kind "ui").
  for (let i = 0; i < 11; i += 1) {
    addScope(reg, makeDraft({ id: `tab-${i}`, name: `Tab ${i}`, kind: "ui", paths: [`apps/ui/tab-${i}/**`] }), T1);
  }
  const groupProps = evaluateScopeTriggers(reg, { ...splitSignals, scopeBytes: {} }, T1);
  assert.ok(groupProps.some((p) => p.kind === "reparent_group"));

  // Idle empty steward scope archive.
  addScope(reg, makeDraft({ id: "stale", name: "Stale", paths: [] }), "2026-08-01T00:00:00.000Z");
  const staleProps = evaluateScopeTriggers(reg, { ...splitSignals, scopeBytes: {}, scopeFactCounts: { stale: 0 } }, T1);
  assert.ok(staleProps.some((p) => p.kind === "archive_scope" && p.scopeId === "stale"));

  // Signature gating & cooldown.
  const sig = scopeStewardSignature(reg, splitSignals);
  assert.equal(scopeStewardIsDue(reg, sig, Date.parse(T1)), true);
  reg.steward = { signature: sig, ranAt: T1 };
  assert.equal(scopeStewardIsDue(reg, sig, Date.parse(T1) + 10_000), false);
  assert.equal(scopeStewardIsDue(reg, "different", Date.parse(T1) + 10_000), false);
  assert.equal(scopeStewardIsDue(reg, "different", Date.parse(T1) + 180_000), true);
});
