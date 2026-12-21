// KAI-088 placement rules (M8 section 3.6): the pure helpers and decidePlacement's matrix. The
// handler's reads and writes run over real storage in services/kairosd/test/placement.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLACEMENT_REASONS, decidePlacement, nextTaskKey, normalizeRemote, promptTickets, taskPrefixFor, titleFromPrompt } from "../dist/index.js";

test("normalizeRemote matches Focus Queue's host/owner/repo form", () => {
  for (const raw of ["git@github.com:Example/Beta.git", "https://github.com/example/beta", "ssh://git@github.com/example/beta.git", "github.com/example/beta/", " http://GitHub.com/example/beta.git\n"]) {
    assert.equal(normalizeRemote(raw), "github.com/example/beta", raw);
  }
  for (const raw of [null, "", "/srv/git/beta.git", "file:///srv/beta", "https://github.com/a/b/c", "https://github.com/a/b?x=1", "https://github.com/a"]) {
    assert.equal(normalizeRemote(raw), null, String(raw));
  }
});

test("taskPrefixFor takes three letters or digits, starting with a letter", () => {
  assert.equal(taskPrefixFor("Kairos"), "KAI");
  assert.equal(taskPrefixFor("Other"), "OTH");
  assert.equal(taskPrefixFor("2nd brain"), "NDB");
  assert.equal(taskPrefixFor("x"), "TSK");
  assert.equal(taskPrefixFor("123"), "TSK");
  // KAI-110 lane 3: a stored prefix (migration 0013, the project wizard) wins over the name.
  assert.equal(taskPrefixFor("Kairos", "APP"), "APP");
  assert.equal(taskPrefixFor("Kairos", null), "KAI");
  assert.equal(taskPrefixFor("Kairos", "bad1"), "KAI");
});

test("promptTickets finds uppercase ticket keys, distinct, not inside words", () => {
  assert.deepEqual(promptTickets("Continue KAI-088 and KAI-088, then FOC-12."), ["KAI-088", "FOC-12"]);
  assert.deepEqual(promptTickets("utf-8 and x-KAI-1 and KAI-1x and kai-1"), []);
});

test("nextTaskKey is max + 1 over the prefix, zero-padded to three", () => {
  assert.equal(nextTaskKey("KAI", []), "KAI-001");
  assert.equal(nextTaskKey("KAI", ["KAI-009", "kai-010", "FOC-500", "KAI-x", "task-abc"]), "KAI-011");
  assert.equal(nextTaskKey("KAI", ["KAI-1234"]), "KAI-1235");
});

test("titleFromPrompt takes the first nonblank line, at most 80 characters, cut at a word", () => {
  assert.equal(titleFromPrompt("\n\n  Fix   the login\tredirect \nmore"), "Fix the login redirect");
  const long = titleFromPrompt("word ".repeat(40));
  assert.ok(long.length <= 81 && long.endsWith("…") && !long.includes("  "), long);
});

// ---------------------------------------------------------------- decidePlacement

const repo = (id, common_dir, remote = null) => ({ repository_id: id, primary_path: common_dir.replace(/\/\.git$/, ""), common_dir, integration_ref: "refs/heads/main", remote });
const ALPHA = { project_id: "p-alpha", name: "Alpha", repositories: [repo("r-a", "/src/alpha/.git", "git@github.com:ex/alpha.git")] };
const BETA = { project_id: "p-beta", name: "Beta", repositories: [repo("r-b", "/src/beta/.git", "https://github.com/ex/beta.git")] };
const OTHER = { project_id: "p-other", name: "Other", repositories: [] };
const task = (project_id, key = "ALP-001") => ({ task_id: `t-${key}`, project_id, key, title: key, status: "backlog", order_key: "o", revision: 0 });
const input = (over = {}) => ({ cwd: "/src/alpha", task: null, provider_session_id: null, prompt: "Do the thing", create: true, repository_origins: {}, cwd_repository: { toplevel: "/src/alpha", common_dir: "/src/alpha/.git", origin: null }, ...over });
const decide = (over = {}, found = null, projects = [ALPHA, BETA, OTHER]) => decidePlacement({ input: input(over), projects, found });
const shape = (plan) => `${plan.status}/${plan.reason}`;

test("every reason belongs to exactly one status", () => {
  assert.deepEqual(new Set(Object.values(PLACEMENT_REASONS)), new Set(["placed", "project-inbox", "blocked-conflict"]));
});

test("placed: common dir match creates a task; a found task keeps how it was found", () => {
  const plan = decide();
  assert.equal(shape(plan), "placed/created-task");
  assert.equal(plan.project.project_id, "p-alpha");
  assert.deepEqual(plan.create, { title: "Do the thing" });
  for (const via of ["session-match", "explicit-task", "prompt-ticket"]) {
    const found = decide({}, { task: task("p-alpha"), via, agent_id: null });
    assert.equal(shape(found), `placed/${via}`);
    assert.equal(found.create, null, "a found task never creates another");
  }
});

test("placed: an origin match places a clone with a different common dir", () => {
  const plan = decide({ cwd_repository: { toplevel: "/tmp/clone", common_dir: "/tmp/clone/.git", origin: "git@github.com:EX/beta" } });
  assert.equal(shape(plan), "placed/created-task");
  assert.equal(plan.project.project_id, "p-beta");
  assert.equal(plan.repository.repository_id, "r-b");
});

test("project-inbox: no repository, unregistered repository, and no task", () => {
  const none = decide({ cwd_repository: null });
  assert.equal(shape(none), "project-inbox/no-repository");
  assert.equal(none.project, "inbox");
  assert.deepEqual(none.create, { title: "Do the thing" }, "the objective still becomes an Other task");
  assert.equal(shape(decide({ cwd_repository: { toplevel: "/x", common_dir: "/x/.git", origin: null } })), "project-inbox/unregistered-repository");
  assert.equal(shape(decide({ prompt: "   " })), "project-inbox/no-task");
  assert.equal(shape(decide({ create: false })), "project-inbox/no-task");
  assert.equal(shape(decide({}, { task: task("p-other", "OTH-001"), via: "explicit-task", agent_id: null })), "project-inbox/no-repository");
});

test("blocked-conflict: ambiguous matches and a task from another project", () => {
  const twin = { project_id: "p-twin", name: "Twin", repositories: [repo("r-t", "/elsewhere/.git", "ssh://git@github.com/ex/alpha")] };
  const ambiguous = decide({ cwd_repository: { toplevel: "/src/alpha", common_dir: "/src/alpha/.git", origin: "https://github.com/ex/alpha" } }, null, [ALPHA, twin]);
  assert.equal(shape(ambiguous), "blocked-conflict/ambiguous");
  assert.deepEqual(ambiguous.candidates, ["p-alpha", "p-twin"]);
  assert.equal(ambiguous.create, null, "a blocked placement creates nothing");
  const conflicting = decide({}, { task: task("p-beta", "BET-001"), via: "explicit-task", agent_id: null });
  assert.equal(shape(conflicting), "blocked-conflict/conflicting");
  assert.equal(conflicting.create, null);
});

// KAI-323: the selected project settles which project a shared checkout means.
test("a selected project that matches the checkout wins, however many other projects match it", () => {
  const shared = (id, name, own = []) => ({ project_id: id, name, repositories: [...own, repo("r-a", "/src/alpha/.git", "git@github.com:ex/alpha.git")] });
  const twin = shared("p-twin", "Twin");
  const third = shared("p-third", "Third", [repo("r-x", "/scratch/third/.git")]);
  // The selected project wins wherever it sits in the list; it never depends on match order.
  for (const projects of [[ALPHA, twin, third, BETA], [third, twin, BETA, ALPHA]]) {
    for (const selected of [ALPHA, twin, third]) {
      const plan = decide({ project_id: selected.project_id }, null, projects);
      assert.equal(shape(plan), "placed/created-task");
      assert.equal(plan.project.project_id, selected.project_id);
      assert.equal(plan.repository.repository_id, "r-a");
      assert.deepEqual(plan.create, { title: "Do the thing" });
      assert.deepEqual(plan.candidates, []);
      assert.equal(plan.conflict, undefined);
    }
    // With nothing to create, the project is still settled: no-task, not a conflict.
    const idle = decide({ project_id: "p-alpha", create: false }, null, projects);
    assert.equal(shape(idle), "project-inbox/no-task");
    assert.equal(idle.project.project_id, "p-alpha");
  }
});

test("a selected project places in its own repository when another project's clone shares the origin", () => {
  const clone = { project_id: "p-clone", name: "Clone", repositories: [repo("r-c", "/clone/.git", "https://github.com/ex/alpha")] };
  const cwd_repository = { toplevel: "/src/alpha", common_dir: "/src/alpha/.git", origin: "git@github.com:ex/alpha.git" };
  const byOrigin = decide({ project_id: "p-clone", cwd_repository }, null, [ALPHA, clone]);
  assert.equal(shape(byOrigin), "placed/created-task");
  assert.equal(byOrigin.project.project_id, "p-clone");
  assert.equal(byOrigin.repository.repository_id, "r-c", "never the other project's repository");
});

test("still blocked: several matches with none selected, only other projects match, another project's task", () => {
  const twin = { ...ALPHA, project_id: "p-twin", name: "Twin" };
  const projects = [ALPHA, twin, BETA, OTHER];
  const loose = decide({}, null, projects);
  assert.equal(shape(loose), "blocked-conflict/ambiguous");
  assert.deepEqual(loose.candidates, ["p-alpha", "p-twin"]);
  for (const [list, others] of [[[ALPHA, BETA], ["Alpha"]], [projects, ["Alpha", "Twin"]]]) {
    const elsewhere = decide({ project_id: "p-beta" }, null, list);
    assert.equal(shape(elsewhere), "blocked-conflict/conflicting");
    assert.equal(elsewhere.project.project_id, "p-beta");
    assert.deepEqual(elsewhere.conflict, { selected: "Beta", others, via: "checkout" });
    assert.equal(elsewhere.create, null);
  }
  const named = decide({ project_id: "p-alpha" }, { task: task("p-twin", "TWI-001"), via: "explicit-task", agent_id: null }, projects);
  assert.equal(shape(named), "blocked-conflict/conflicting");
  assert.deepEqual(named.conflict, { selected: "Alpha", others: ["Twin"], via: "task" });
});

test("an explicit task wins over the working directory's own project match", () => {
  const plan = decide({ cwd_repository: { toplevel: "/src/beta", common_dir: "/src/beta/.git", origin: null } }, { task: task("p-beta", "BET-001"), via: "explicit-task", agent_id: null });
  assert.equal(shape(plan), "placed/explicit-task");
  assert.equal(plan.project.project_id, "p-beta");
});
