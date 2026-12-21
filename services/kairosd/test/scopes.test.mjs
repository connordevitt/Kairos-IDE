import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { placeScopeFact, scopeFactPath } from "@kairos/context";
import { addScope, linkTaskToScopes } from "@kairos/domain/scopes";
import { createCoreAgents, readCoreSettings, updateCoreSettings } from "../dist/core-agents/index.js";
import { createLaunchContextSource } from "../dist/launch/context.js";
import {
  createScopeSteward,
  createScopeStore,
  resolveScopeCandidates,
  validateScopedAtom,
} from "../dist/scopes/index.js";

const PROJECT_ID = "01950000-0000-7000-8000-000000000001";
const TASK_ID = "01950000-0000-7000-8000-000000000010";
const CMD_ID = "01950000-0000-7000-8000-000000000100";

function tempSupport(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-daemon-scopes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("scope settings default off and update cleanly", (t) => {
  const support = tempSupport(t);
  const initial = readCoreSettings(support);
  assert.equal(initial["scopes.enabled"], false);
  assert.equal(initial["scopes.max_depth"], 3);
  assert.equal(initial["scopes.auto_structure"], "propose");

  const updated = updateCoreSettings(support, { "scopes.enabled": true, "scopes.max_depth": 2, "scopes.auto_structure": "auto" });
  assert.equal(updated["scopes.enabled"], true);
  assert.equal(updated["scopes.max_depth"], 2);
  assert.equal(updated["scopes.auto_structure"], "auto");

  assert.throws(() => updateCoreSettings(support, { "scopes.max_depth": 4 }));
  assert.throws(() => updateCoreSettings(support, { "scopes.auto_structure": "yolo" }));
});

test("createScopeStore handles atomic writes, no-op skips, symlink refusal, and malformed refusal", async (t) => {
  const support = tempSupport(t);
  const store = createScopeStore({ support, now: () => "2026-12-18T00:00:00.000Z" });
  assert.equal(await store.load(PROJECT_ID), null);

  const created = await store.mutate(PROJECT_ID, (s) => {
    s.enabled = true;
    addScope(s, {
      id: "kairosd",
      name: "Daemon",
      parentId: null,
      kind: "service",
      description: "Coordinator daemon.",
      paths: ["services/kairosd/**"],
      aliases: ["daemon"],
      source: "human",
    }, "2026-12-18T00:00:00.000Z");
  });
  assert.equal(created.created, true);
  assert.equal(created.written, true);

  const noop = await store.mutate(PROJECT_ID, () => {});
  assert.equal(noop.written, false);

  const badProject = "01950000-0000-7000-8000-000000000099";
  mkdirSync(join(support, "projects", badProject), { recursive: true });
  writeFileSync(join(support, "projects", badProject, "scopes.json"), "{bad json");
  await assert.rejects(() => store.load(badProject));

  const symProject = "01950000-0000-7000-8000-000000000098";
  const target = join(support, "real-scopes.json");
  writeFileSync(target, "{}");
  mkdirSync(join(support, "projects", symProject), { recursive: true });
  symlinkSync(target, join(support, "projects", symProject, "scopes.json"));
  await assert.rejects(() => store.load(symProject));
});

test("resolveScopeCandidates and validateScopedAtom handle hierarchical routing and LCA collapse", async (t) => {
  const support = tempSupport(t);
  const store = createScopeStore({ support, now: () => "2026-12-18T00:00:00.000Z" });
  const { scopes: reg } = await store.mutate(PROJECT_ID, (s) => {
    s.enabled = true;
    addScope(s, { id: "ui", name: "Desktop UI", parentId: null, kind: "ui", description: "UI area.", paths: ["apps/desktop/src/**"], aliases: ["ui"], source: "human" }, "2026-12-18T00:00:00.000Z");
    addScope(s, { id: "settings-page", name: "Settings page", parentId: "ui", kind: "ui", description: "Settings tab.", paths: ["apps/desktop/src/renderer/settings/**"], aliases: ["settings"], source: "human" }, "2026-12-18T00:00:00.000Z");
    addScope(s, { id: "supervise-tab", name: "Supervise tab", parentId: "ui", kind: "ui", description: "Supervise view.", paths: ["apps/desktop/src/renderer/supervise/**"], aliases: ["supervise"], source: "human" }, "2026-12-18T00:00:00.000Z");
    for (let i = 0; i < 9; i += 1) {
      addScope(s, { id: `svc-${i}`, name: `Service ${i}`, parentId: null, kind: "service", description: "Service module.", paths: [`services/s${i}/**`], aliases: [], source: "steward" }, "2026-12-18T00:00:00.000Z");
    }
  });

  const picked = await resolveScopeCandidates(reg, "Kairos", { text: "settings and supervise spacing" }, async () => "ui", 10);
  const allowed = new Set(picked.map((c) => c.scope.id));
  assert.ok(allowed.has("ui"));
  assert.ok(allowed.has("settings-page"));
  assert.ok(allowed.has("supervise-tab"));

  const catalog = { id: PROJECT_ID, name: "Kairos", projects: [{ id: PROJECT_ID, name: "Kairos" }], tasks: [] };
  const prompt = "Always keep spacing identical in the Settings page and Supervise tab.";
  const res = validateScopedAtom({
    applies_to: "later",
    quote: "Always keep spacing identical in the Settings page and Supervise tab.",
    text: "Keep spacing identical in the Settings page and Supervise tab.",
    kind: "preference",
    destination: "scope",
    target_id: "settings-page",
    confidence: 0.92,
    title: "Shared UI spacing",
    rationale: "Applies to both UI siblings.",
  }, catalog, reg, allowed, prompt);
  assert.ok(res !== null && res.inbox === null);
  assert.equal(res.atom.destination, "scope");
  // Collapsed to lowest common ancestor `ui`.
  assert.equal(res.atom.scope_id, "ui");
});

test("createScopeSteward respects propose vs auto mode and human locks", async (t) => {
  const support = tempSupport(t);
  const store = createScopeStore({ support, now: () => "2026-12-18T00:00:00.000Z" });
  await store.mutate(PROJECT_ID, (s) => {
    s.enabled = true;
    s.autoStructure = "propose";
  });
  mkdirSync(join(support, "projects", PROJECT_ID), { recursive: true });
  writeFileSync(join(support, "projects", PROJECT_ID, "data.md"), "x".repeat(2_300));

  const tasks = [
    { taskKey: "KAI-1", title: "A", paths: ["services/kairosd/a.ts"], updatedAt: "2026-12-18T00:00:00.000Z", isOpen: true },
    { taskKey: "KAI-2", title: "B", paths: ["services/kairosd/b.ts"], updatedAt: "2026-12-18T00:00:00.000Z", isOpen: true },
    { taskKey: "KAI-3", title: "C", paths: ["services/kairosd/c.ts"], updatedAt: "2026-12-18T00:00:00.000Z", isOpen: true },
  ];
  const steward = createScopeSteward({
    store,
    support,
    tasks: async () => tasks,
    trace: () => {},
    now: () => Date.parse("2026-12-18T00:10:00.000Z"),
  });

  const proposed = await steward.evaluate(PROJECT_ID, true);
  assert.equal(proposed.ran, true);
  assert.equal(proposed.proposed, 1);
  assert.equal(proposed.applied, 0);
  assert.equal((await store.load(PROJECT_ID)).scopes.length, 0);

  // Switch to auto mode and evaluate again on a fresh project.
  const autoProject = "01950000-0000-7000-8000-000000000002";
  await store.mutate(autoProject, (s) => {
    s.enabled = true;
    s.autoStructure = "auto";
  });
  mkdirSync(join(support, "projects", autoProject), { recursive: true });
  writeFileSync(join(support, "projects", autoProject, "data.md"), "x".repeat(2_300));
  const applied = await steward.evaluate(autoProject, true);
  assert.equal(applied.proposed, 1);
  assert.equal(applied.applied, 1);
  assert.equal((await store.load(autoProject)).scopes.length, 1);
});

test("launch context and core-agents extraction use scopes only when enabled", async (t) => {
  const support = tempSupport(t);
  const store = createScopeStore({ support, now: () => "2026-12-18T00:00:00.000Z" });
  await store.mutate(PROJECT_ID, (s) => {
    s.enabled = true;
    addScope(s, {
      id: "runtime",
      name: "Runtime",
      parentId: null,
      kind: "service",
      description: "Core runtime.",
      paths: ["services/kairosd/**"],
      aliases: ["daemon"],
      source: "human",
    }, "2026-12-18T00:00:00.000Z");
    addScope(s, {
      id: "ksp",
      name: "Terminal protocol",
      parentId: "runtime",
      kind: "service",
      description: "KSP framing.",
      paths: ["packages/ksp/**"],
      aliases: ["protocol", "ksp"],
      source: "human",
    }, "2026-12-18T00:00:00.000Z");
    linkTaskToScopes(s, "KAI-10", "ksp", [], "human", "2026-12-18T00:00:00.000Z");
  });

  await placeScopeFact(support, { item_id: "f1", project_id: PROJECT_ID, scope_id: "runtime", text: "Always use atomic rename for runtime files." });
  await placeScopeFact(support, { item_id: "f2", project_id: PROJECT_ID, scope_id: "ksp", ancestor_scope_ids: ["runtime"], text: "Never reuse a KSP command ID for distinct actions." });

  const launchOff = createLaunchContextSource({ support }, undefined, { enabled: () => false, load: (id) => store.load(id) });
  const offBlock = await launchOff({ task_key: "KAI-10", project_id: PROJECT_ID });
  assert.equal(offBlock.text, "");

  const launchOn = createLaunchContextSource({ support }, undefined, { enabled: () => true, load: (id) => store.load(id) });
  const onBlock = await launchOn({ task_key: "KAI-10", project_id: PROJECT_ID });
  assert.match(onBlock.text, /### Scope Runtime \(runtime\)/);
  assert.match(onBlock.text, /### Scope Terminal protocol \(ksp\)/);
  assert.match(onBlock.text, /Never reuse a KSP command ID/);

  // Extraction end-to-end with scopes enabled.
  updateCoreSettings(support, { "scopes.enabled": true, "placement.enabled": false, "activity.enabled": false });
  let placedToOld = 0;
  const taskView = {
    task_id: TASK_ID,
    project_id: PROJECT_ID,
    key: "KAI-10",
    title: "Protocol work",
    status: "in-progress",
    order_key: "a",
    revision: 1,
    summary: "Work on KSP.",
    priority: "medium",
    pinned: false,
    archived: false,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
    agents: [],
  };
  let counter = 0;
  const core = createCoreAgents({
    support,
    identity: {
      projectsAfter: async (after) => (after === null ? [{ project_id: PROJECT_ID, name: "Kairos" }] : []),
      tasksAfter: async (_p, after) => (after === null ? [taskView] : []),
      task: async () => taskView,
      agent: async () => null,
    },
    mutate: async () => ({}),
    place: async () => { placedToOld += 1; return {}; },
    scopes: { load: (id) => store.load(id) },
    newId: () => `id-${++counter}`,
    trace: () => {},
    env: {},
    call: async () => ({
      atoms: [{
        applies_to: "later",
        quote: "Always validate KSP frame versions before dispatch.",
        text: "Always validate KSP frame versions before dispatch.",
        kind: "preference",
        destination: "scope",
        target_id: "ksp",
        confidence: 0.95,
        title: "Validate KSP frame versions",
        rationale: "Applies strictly to KSP protocol.",
      }],
    }),
  });
  await core.record({ command_id: CMD_ID, task_id: TASK_ID, agent_id: null, prompt: "Always validate KSP frame versions before dispatch." }, "desktop");
  await core.settled();
  assert.equal(placedToOld, 0);
  const kspData = readFileSync(join(support, scopeFactPath(PROJECT_ID, "ksp")), "utf8");
  assert.match(kspData, /Always validate KSP frame versions before dispatch\./);
});
