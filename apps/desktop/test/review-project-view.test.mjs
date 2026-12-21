// KAI-241 (the maintainer, 2026-12-16): Review with no task picked, or with the project picked, shows the
// project's main branch, worktree and docs. The title's search switches between it and the tasks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APP_PROJECT_ID } from "@kairos/domain/project-rules";
import { WorkbenchController } from "../dist/renderer/workbench/controller.js";
import { modeTemplate, placementFor, shownProject } from "../dist/renderer/workbench/modes.js";
import { PANEL_KINDS, defaultTitle, panelId, parseParams } from "../dist/renderer/workbench/panels.js";
import { BranchView } from "../dist/renderer/review/BranchPanel.js";
import { branchSummary, checkedLabel, checkoutNote, describeRepoError, fetchIsStale, readRepoStatus } from "../dist/renderer/review/repo-api.js";
import { isDocsEntry } from "../dist/renderer/files/DocsPanel.js";
import { firstActive, scopeOptions, SCOPE_TASKS_MAX } from "../dist/renderer/shell/scope-model.js";
import { ScopeList } from "../dist/renderer/shell/ScopePicker.js";
import { ProjectHeader } from "../dist/renderer/queue/ProjectHeader.js";
import { taskView } from "./fake-bridge.mjs";
import { FakeSurface, FakeTimers, MemoryStore, settle } from "./workbench-fakes.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const P = "p1";
// KAI-298: the Vault tab is the group's fourth.
const tabs = (p = P) => [`branch:${p}`, `files:repository:${p}`, `docs:${p}`, `vault:${p}`];

function setup(opts = {}) {
  const rail = { project: opts.project === undefined ? P : opts.project };
  const tasks = new Map(Object.entries(opts.tasks ?? { a1: "t1", a2: "t2" }));
  const controller = new WorkbenchController({
    windowId: "main", storage: opts.storage ?? new MemoryStore(), timers: new FakeTimers(), initialAgentId: opts.initialAgentId ?? null,
    taskForAgent: (id) => tasks.get(id) ?? null, currentProject: () => rail.project,
  });
  const surface = new FakeSurface({ groups: true });
  controller.attach(surface);
  return { controller, surface, rail };
}

test("Review with no task picked shows the project: main branch in front, worktree and docs as tabs of one group", async () => {
  const { controller, surface } = setup();
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), tabs());
  assert.equal(surface.groupsOf().length, 1);
  assert.equal(surface.activePanelId(), `branch:${P}`);
  assert.equal(controller.current.shownProjectId, P);
  assert.equal(surface.list[1].title, "Worktree");
  // A document opens in a column beside the tabs, and the project view stays.
  controller.openDocument({ kind: "repository", project_id: P }, "docs/plan.md");
  await settle();
  assert.equal(surface.groupsOf().length, 2);
  assert.deepEqual(surface.groupsOf()[0], tabs());
  assert.equal(controller.current.shownProjectId, P);
});

test("an agent remembered from an earlier run whose task is not listed is not a picked task; a listed one is", async () => {
  const gone = setup({ initialAgentId: "old" });
  gone.controller.setMode("review");
  await settle();
  assert.deepEqual(gone.surface.ids(), tabs());

  const listed = setup({ initialAgentId: "a1" });
  listed.controller.setMode("review");
  await settle();
  assert.ok(listed.surface.ids().includes("changes:a1"));

  // Before the list loads nothing says the task is gone, so the remembered agent still fills Review.
  const early = setup({ initialAgentId: "old", project: null });
  early.controller.setMode("review");
  await settle();
  assert.ok(early.surface.ids().includes("changes:old"));

  // An agent opened in this run is a pick even when its task is not in the list (a completed task).
  const picked = setup();
  picked.controller.setMode("review");
  picked.controller.openAgent("closed-agent");
  await settle();
  assert.ok(picked.surface.ids().includes("changes:closed-agent"));
  assert.ok(!picked.surface.ids().some((id) => tabs().includes(id)));
});

test("picking the project in the rail shows it in Review at once, and an agent or task pick leaves it", async () => {
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"));
  controller.selectProject(P);
  await settle();
  assert.deepEqual(surface.ids(), tabs());
  controller.openAgent("a2");
  await settle();
  assert.ok(surface.ids().includes("changes:a2") && surface.ids().includes("agent:a2"));
  controller.selectProject(P);
  await settle();
  controller.selectTask("t9", null);
  await settle();
  assert.ok(surface.ids().includes("evidence:t9"));
  assert.ok(!surface.ids().some((id) => tabs().includes(id)));
});

test("a project picked in Supervise changes nothing there, shows when Review opens, and lasts across modes", async () => {
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.selectProject(P);
  await settle();
  assert.deepEqual(surface.ids(), ["multiplexer"]);
  for (let i = 0; i < 2; i += 1) {
    controller.setMode("review");
    await settle();
    assert.deepEqual(surface.ids(), tabs());
    controller.setMode("supervise");
    await settle();
  }
  controller.superviseFocusAgent("a1");
  controller.setMode("review");
  await settle();
  assert.ok(surface.ids().includes("changes:a1"), "an agent picked since is what Review shows");
});

test("the search's project pick opens Review on the main branch from any mode, and fronts it when Docs was", async () => {
  const { controller, surface } = setup({ initialAgentId: "a1" });
  controller.setMode("prototype");
  controller.openProject(P);
  await settle();
  assert.equal(controller.current.mode, "review");
  assert.deepEqual(surface.ids(), tabs());
  surface.focusPanel(`docs:${P}`);
  controller.openProject(P);
  assert.equal(surface.activePanelId(), `branch:${P}`);
});

test("an empty Review fills when the list loads; a project view follows the rail, a task's Review does not", async () => {
  const { controller, surface, rail } = setup({ project: null });
  controller.setMode("review");
  await settle();
  assert.deepEqual(surface.ids(), ["placeholder:diff"]);
  rail.project = P;
  controller.projectShown(P);
  await settle();
  assert.deepEqual(surface.ids(), tabs());
  rail.project = "p2";
  controller.projectShown(null); // the list reloads during the switch
  controller.projectShown("p2");
  await settle();
  assert.deepEqual(surface.ids(), tabs("p2"));
  controller.openAgent("a1");
  await settle();
  controller.projectShown(P);
  await settle();
  assert.ok(surface.ids().includes("changes:a1"));
});

test("All has no repository, so its view is its folder; the new kinds restore and validate", () => {
  assert.deepEqual(modeTemplate("review", { agentId: null, taskId: null, projectId: APP_PROJECT_ID }).map((p) => p.spec.id), [`files:project:${APP_PROJECT_ID}`]);
  for (const kind of ["branch", "docs"]) {
    assert.ok(PANEL_KINDS.includes(kind));
    assert.deepEqual(parseParams(kind, { projectId: P }), { kind, projectId: P });
    assert.equal(parseParams(kind, {}), null);
    assert.equal(panelId({ kind, projectId: P }), `${kind}:${P}`);
  }
  assert.equal(defaultTitle({ kind: "docs", projectId: P }), "Docs");
  const open = [{ id: `docs:${P}`, kind: "docs", params: { kind: "docs", projectId: P } }];
  assert.equal(shownProject(open), P);
  assert.deepEqual(placementFor("document", open, null, "review"), { referenceId: `docs:${P}`, direction: "right" });
  assert.deepEqual(placementFor("branch", open, null, "review"), { referenceId: `docs:${P}`, direction: "within" });
});

const commit = (n, subject) => ({ oid: String(n).repeat(40), subject, author: "Dev", committed_at_ms: 1_000_000 });
const status = (extra = {}) => ({
  path: "/repo", main_branch: "main", checked_out: "main", main_oid: "1".repeat(40), head_oid: "1".repeat(40), upstream: "origin/main", ahead: 0, behind: 0,
  fetched_at_ms: 4_000_000, fetch_error: null, incoming: [], outgoing: [], recent: [commit(1, "the latest change")], files: [], files_truncated: false, ...extra,
});

test("the headline says whether main matches origin", () => {
  const text = (extra) => branchSummary(status(extra)).text;
  assert.deepEqual(branchSummary(status()), { text: "Up to date with origin/main", tone: "success" });
  assert.equal(text({ behind: 1 }), "1 commit to pull");
  assert.equal(text({ ahead: 2 }), "2 commits to push");
  assert.equal(text({ ahead: 2, behind: 3 }), "3 commits to pull, 2 to push");
  assert.equal(text({ upstream: null, ahead: null, behind: null }), "No origin/main to compare with");
  assert.equal(text({ main_oid: null }), "No local main branch");
  assert.equal(checkedLabel(status(), true, 0), "Checking origin…");
  assert.equal(checkedLabel(status(), false, 4_030_000), "Checked just now");
  assert.equal(checkedLabel(status(), false, 4_000_000 + 5 * 60_000), "Checked 5 min ago");
  assert.equal(checkoutNote(status()), null);
  assert.match(checkoutNote(status({ checked_out: "feature" })), /is on feature/);
  assert.match(checkoutNote(status({ checked_out: null })), /detached/);
  assert.equal(fetchIsStale({ fetched_at_ms: null }, 0), true);
  assert.equal(fetchIsStale({ fetched_at_ms: 1_000 }, 30_000), false);
  assert.equal(fetchIsStale({ fetched_at_ms: 1_000 }, 70_000), true);
  assert.match(describeRepoError({ code: "E_NOT_FOUND", details: { reason: "no_repository" } }), new RegExp(String.raw`no repository on this ${THIS_HOST}`));
  assert.match(describeRepoError({ code: "E_UNKNOWN_TYPE" }), /background service is older/);
});

test("the Main branch tab lists what to pull, uncommitted files, and the latest commits", () => {
  const html = (extra, state = {}) => renderToStaticMarkup(createElement(BranchView, { state: { phase: "ready", status: status(extra), readAt: 4_030_000, checking: false, refreshError: null, ...state }, onRefresh() {}, onOpen() {} }));
  const clean = html();
  assert.match(clean, /Up to date with origin\/main/);
  assert.match(clean, /Latest on main/);
  assert.match(clean, /the latest change/);
  assert.doesNotMatch(clean, /To pull|To push|Uncommitted/);
  const behind = html({ behind: 31, incoming: [commit(2, "a teammate's change")], files: [{ path: "docs/a.md", old_path: null, status: "modified", additions: 3, deletions: 1, binary: false }] });
  assert.match(behind, /31 commits to pull/);
  assert.match(behind, /aria-label="To pull"/);
  assert.match(behind, /and 30 more/);
  assert.match(behind, /aria-label="Uncommitted files"/);
  assert.match(html({ fetch_error: "git fetch exited 128" }), /Origin could not be reached/);
  assert.match(html({}, { checking: true }), /Checking origin…/);
  assert.match(renderToStaticMarkup(createElement(BranchView, { state: { phase: "error", message: "No repository" }, onRefresh() {}, onOpen() {} })), /role="alert">No repository/);
});

test("readRepoStatus asks for a fetch only when told to", async () => {
  const calls = [];
  const bridge = { ksp: { call: async (type, body) => { calls.push([type, body]); return status(); } } };
  await readRepoStatus(bridge, P, false);
  await readRepoStatus(bridge, P, true);
  assert.deepEqual(calls, [["file.repo_status", { project_id: P }], ["file.repo_status", { project_id: P, fetch: true }]]);
});

test("Docs keeps a repository's docs folder and root Markdown", () => {
  const kept = [["docs", "dir"], ["doc", "dir"], ["Documentation", "dir"], ["README.md", "file"], ["prd.md", "file"], ["src", "dir"], ["package.json", "file"], ["node_modules", "dir"]]
    .filter(([name, kind]) => isDocsEntry({ name, kind })).map(([name]) => name);
  assert.deepEqual(kept, ["docs", "doc", "Documentation", "README.md", "prd.md"]);
});

const list = {
  projects: [{ project_id: APP_PROJECT_ID, name: "All" }, { project_id: P, name: "Kairos" }, { project_id: "p2", name: "ECC" }],
  selectedProjectId: P,
  tasks: [taskView({ task_id: "t1", key: "KAI-1", title: "Fix the rail" }), taskView({ task_id: "t2", key: "KAI-2", title: "Review pane" })],
  closedTasks: [taskView({ task_id: "t3", key: "KAI-3", title: "Review polish", status: "resolved" })],
};

test("the search keeps the project on top whatever is typed; completed tasks join only while searching", () => {
  const ids = (state, query) => scopeOptions(state, query).map((o) => o.id);
  assert.deepEqual(ids(list, ""), [P, "t1", "t2"]);
  assert.deepEqual(ids(list, "kai-2"), [P, "t2"]);
  assert.deepEqual(new Set(ids(list, "review")), new Set([P, "t2", "t3"]));
  assert.deepEqual(ids(list, "zzzz"), [P]);
  assert.equal(firstActive(scopeOptions(list, ""), ""), 0);
  assert.equal(firstActive(scopeOptions(list, "rail"), "rail"), 1, "Enter takes the best task, not the pinned project");
  assert.equal(firstActive(scopeOptions(list, "zzzz"), "zzzz"), 0);
  // All offers every project, and never itself.
  assert.deepEqual(ids({ ...list, selectedProjectId: APP_PROJECT_ID }, ""), [P, "p2", "t1", "t2"]);
  const many = { ...list, tasks: Array.from({ length: 80 }, (_, i) => taskView({ task_id: `m${i}`, key: `KAI-${i}`, title: "x" })) };
  assert.equal(scopeOptions(many, "").length, SCOPE_TASKS_MAX + 1);
});

test("the search's rows: the active one is selected, the shown one says so", () => {
  const options = scopeOptions(list, "");
  const picks = [];
  const element = ScopeList({ id: "x", options, active: 1, current: P, searching: false, onPick: (o) => picks.push(o.id), onActive() {} });
  const html = renderToStaticMarkup(element);
  assert.match(html, /id="x-1" role="option" aria-selected="true"/);
  assert.match(html, /Kairos<\/span><span class="scope-hint">main branch, worktree, docs, vault<\/span><span class="scope-hint">shown/);
  element.props.children[0][2].props.onClick();
  assert.deepEqual(picks, ["t2"]);
});

test("the rail's project menu still renders with the shown project named", () => {
  const html = renderToStaticMarkup(createElement(ProjectHeader, { state: { ...list, phase: "ready", hostSlots: null, stale: false, subscriptionActive: true, error: null }, onSelectProject() {}, onNewProject() {} }));
  assert.match(html, /Project: Kairos\. Switch project/);
});
