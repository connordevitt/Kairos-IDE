import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  placeScopeFact,
  readScopeFactLines,
  scopeFactPath,
  selectHierarchicalLaunchContext,
  selectLaunchContext,
} from "@kairos/context";

function tempRoot(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-scopes-ctx-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("placeScopeFact stores flat 0600 files, deduplicates ancestors, enforces budgets, and blocks symlinks", async (t) => {
  const root = tempRoot(t);
  const projectId = "proj-alpha";
  mkdirSync(join(root, "projects", projectId), { recursive: true });
  writeFileSync(join(root, "projects", projectId, "data.md"), "- Always run quick CI.\n");

  const dupProject = await placeScopeFact(root, {
    item_id: "i1",
    project_id: projectId,
    scope_id: "settings-ui",
    text: "Always run quick CI.",
  });
  assert.equal(dupProject.outcome, "duplicate");
  assert.equal(dupProject.code, "R_DUPLICATE");

  const parent = await placeScopeFact(root, {
    item_id: "i2",
    project_id: projectId,
    scope_id: "desktop-ui",
    text: "Use semantic CSS tokens for every view.",
  });
  assert.equal(parent.outcome, "placed");
  assert.equal(parent.added, true);
  assert.equal(parent.path, scopeFactPath(projectId, "desktop-ui"));
  assert.equal(statSync(join(root, parent.path)).mode & 0o777, 0o600);

  const dupAncestor = await placeScopeFact(root, {
    item_id: "i3",
    project_id: projectId,
    scope_id: "settings-ui",
    ancestor_scope_ids: ["desktop-ui"],
    text: "Use semantic CSS tokens for every view.",
  });
  assert.equal(dupAncestor.outcome, "duplicate");
  assert.equal(dupAncestor.code, "R_DUPLICATE");

  const child = await placeScopeFact(root, {
    item_id: "i4",
    project_id: projectId,
    scope_id: "settings-ui",
    ancestor_scope_ids: ["desktop-ui"],
    text: "Keep toggle descriptions under one sentence.",
  });
  assert.equal(child.outcome, "placed");

  const overBudget = await placeScopeFact(root, {
    item_id: "i5",
    project_id: projectId,
    scope_id: "settings-ui",
    limit_bytes: 50,
    text: "This fact exceeds fifty bytes easily on its own.",
  });
  assert.equal(overBudget.outcome, "rejected");
  assert.equal(overBudget.code, "R_BUDGET_EXCEEDED");

  const read = await readScopeFactLines(root, projectId, "settings-ui");
  assert.ok(read.lines.includes("- Keep toggle descriptions under one sentence."));

  // Bad scope ID & traversal rejected.
  const bad = await placeScopeFact(root, {
    item_id: "i6",
    project_id: projectId,
    scope_id: "../escape",
    text: "Should never land.",
  });
  assert.equal(bad.code, "R_UNKNOWN_TARGET");

  // Symlink rejected.
  const outside = join(root, "outside.md");
  writeFileSync(outside, "");
  mkdirSync(join(root, "projects", projectId, "scopes", "linked"), { recursive: true });
  symlinkSync(outside, join(root, "projects", projectId, "scopes", "linked", "data.md"));
  const sym = await placeScopeFact(root, {
    item_id: "i7",
    project_id: projectId,
    scope_id: "linked",
    text: "Never follow symlinks.",
  });
  assert.equal(sym.code, "R_PATH_SYMLINK");
});

test("selectHierarchicalLaunchContext delegates identically when empty and enforces cap + emit order", () => {
  const base = {
    x_tokens: 800,
    h_tokens: 799,
    user: { scope: "user", target_id: "user", path: "user/data.md", lines: ["- User rule one.", "- User rule two."] },
    project: { scope: "project", target_id: "proj", path: "projects/proj/data.md", lines: ["- Project invariant."] },
    task: { scope: "task", target_id: "KAI-1", path: "tasks/KAI-1/data.md", lines: ["- Task specific note."] },
  };

  const flat = selectLaunchContext(base);
  const emptyScopes = selectHierarchicalLaunchContext({ ...base, scopes: [] });
  assert.equal(emptyScopes.text, flat.text);
  assert.equal(emptyScopes.estimated_tokens, flat.estimated_tokens);

  const hierarchical = selectHierarchicalLaunchContext({
    ...base,
    scopes: [
      { scope_id: "runtime", name: "Runtime", path: "projects/proj/scopes/runtime/data.md", lines: ["- Runtime fact."] },
      { scope_id: "kairosd", name: "Daemon", path: "projects/proj/scopes/kairosd/data.md", lines: ["- Daemon fact."] },
    ],
  });
  assert.ok(hierarchical.estimated_tokens <= 799);
  const idxUser = hierarchical.text.indexOf("### User");
  const idxProject = hierarchical.text.indexOf("### Project proj");
  const idxRuntime = hierarchical.text.indexOf("### Scope Runtime (runtime)");
  const idxDaemon = hierarchical.text.indexOf("### Scope Daemon (kairosd)");
  const idxTask = hierarchical.text.indexOf("### Task KAI-1");
  assert.ok(idxUser < idxProject && idxProject < idxRuntime && idxRuntime < idxDaemon && idxDaemon < idxTask);

  // Saturated stress test: deterministic, capped at H, and every scope stays represented.
  const many = (prefix, count) => Array.from({ length: count }, (_, i) => `- ${prefix} fact ${i} ${"x".repeat(90)}.`);
  const satInput = {
    x_tokens: 800,
    h_tokens: 799,
    user: { scope: "user", target_id: "user", path: "user/data.md", lines: many("user", 12) },
    project: { scope: "project", target_id: "proj", path: "projects/proj/data.md", lines: many("project", 12) },
    task: { scope: "task", target_id: "KAI-1", path: "tasks/KAI-1/data.md", lines: many("task", 12) },
    scopes: [
      { scope_id: "t1", name: "Area", path: "projects/proj/scopes/t1/data.md", lines: many("t1", 10) },
      { scope_id: "t2", name: "Module", path: "projects/proj/scopes/t2/data.md", lines: many("t2", 10) },
      { scope_id: "t3", name: "Submodule", path: "projects/proj/scopes/t3/data.md", lines: many("t3", 10) },
    ],
  };
  const run1 = selectHierarchicalLaunchContext(satInput);
  const run2 = selectHierarchicalLaunchContext(satInput);
  assert.equal(run1.text, run2.text);
  assert.ok(run1.estimated_tokens <= 799, `expected <= 799 tokens, got ${run1.estimated_tokens}`);
  assert.ok(run1.selected.some((s) => s.scope === "user"));
  assert.ok(run1.selected.some((s) => s.scope === "project"));
  assert.ok(run1.selected.some((s) => s.scope === "task"));
  assert.ok(run1.selected_scopes.length > 0);
  assert.match(run1.text, /more facts not shown\. Read /);
});
