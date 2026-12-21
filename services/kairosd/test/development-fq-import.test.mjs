// KAI-110 lane 5: "Import from Focus Queue" (master plan C2, narrowed to development-process
// staging; decision D1 option A, import the linked tasks). A fixture Focus Queue support folder
// with two projects, one disabled, imported into real storage workers:
// - development.fq_projects lists only the enabled project;
// - a live import needs a passing rehearsal; a rehearsal runs on copies and leaves live state alone;
// - the import matches Focus Queue: counts, and deep equality after date conversion, for the
//   process, the tasks (review → qa, summary cut at 2,000), the documents, and the verbatim concept;
// - every record it cannot take is quarantined in the result and the report, never dropped silently;
// - a re-run is idempotent; an edited Kairos document is kept as a backup before it is replaced;
// - a key held by another Kairos project is refused; a project with Focus Queue's repository is reused.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { encodeDevelopmentProcess, parseDevelopmentProcess, parseFocusQueueProcess } from "@kairos/domain/development";
import { openStorage, uuidv7 } from "@kairos/storage";
import { createDevelopmentService } from "../dist/development/service.js";
import { DEVELOPMENT_HANDLER_MODULE } from "../dist/development/storage.js";
import { createDevelopmentStore } from "../dist/development/store.js";
import { createFqImportService } from "../dist/development/fq-import.js";
import { FQ_IMPORT_HANDLER_MODULE } from "../dist/development/fq-storage.js";
import { MACHINE, TEST_MODULE, meta } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { GIT_PATH, makeRepo } from "../../../packages/git/test/helpers.mjs";

const FIXTURE = new URL("./fixtures/fq-support/", import.meta.url);
const MODULES = [DOMAIN_HANDLER_MODULE, TEST_MODULE, DEVELOPMENT_HANDLER_MODULE, FQ_IMPORT_HANDLER_MODULE];
const sha = (text) => createHash("sha256").update(text).digest("hex");

let migrations;
before(() => { migrations = migrationsWithPending(); });
after(() => migrations.cleanup());

const open = (supportDir) => openStorage({
  supportDir,
  lock: { path: join(supportDir, "run", "kairosd.lock"), acquiredAt: Date.now() },
  appVersion: "test",
  handlerModules: MODULES,
  migrationsDir: migrations.dir,
});

/** A Kairos support root, a copy of the Focus Queue fixture, a Git repository, storage and the service. */
async function setup(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-fq-import-"));
  const support = join(dir, "kairos");
  const fq = join(dir, "fq");
  mkdirSync(support, { recursive: true });
  cpSync(FIXTURE, fq, { recursive: true });
  const repo = makeRepo(dir, "alpha-repo");
  const config = join(fq, "config.json");
  writeFileSync(config, readFileSync(config, "utf8").replaceAll("@REPO@", repo.primary).replaceAll("@FQ@", fq));
  const storage = await open(support);
  const store = createDevelopmentStore({ support });
  const service = createFqImportService({ support, fqSupport: fq, store, storage, machineId: MACHINE, openRehearsal: open, gitPath: GIT_PATH });
  t.after(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const all = (sql, ...params) => storage.query("test.all", { sql, params });
  const run = async (name, args) => (await storage.command(name, args, meta(name, args))).result;
  const importFq = (body) => service.importFq({ command_id: uuidv7(), fq_project_id: "alpha", ...body }, "cli");
  return { dir, support, fq, repo, storage, store, service, all, run, importFq };
}

/** What Focus Queue's process becomes in Kairos: decoded with dates converted, minus the quarantined records. */
function expectedProcess(fq) {
  const p = parseFocusQueueProcess(readFileSync(join(fq, "projects", "alpha", "development.json"), "utf8"));
  delete p.steps["bogus"]; // unknown step id
  delete p.links["ALP-006"]; // a link to a step that does not exist in its phase
  delete p.links["ALP-099"]; // no such ticket on Focus Queue's dashboard
  p.dependencies["ALP-003"] = ["ALP-001"]; // ALP-099 dropped from the list
  return p;
}

const failure = (code, detail) => (error) => {
  assert.equal(error.error?.code, code, error.message);
  if (detail !== undefined) assert.equal(error.error.details?.code, detail);
  return true;
};

test("development.fq_projects lists only the Focus Queue projects whose process is on", async (t) => {
  const { service, repo } = await setup(t);
  const { projects } = await service.projects({});
  assert.deepEqual(projects, [{ fq_project_id: "alpha", name: "Alpha", task_prefix: "ALP", repository_path: repo.primary, phase: "planning", links: 7, modules: 2 }]);
  await assert.rejects(service.importFq({ command_id: uuidv7(), fq_project_id: "beta" }, "cli"), failure("E_REFUSED", "process_off"));
  await assert.rejects(service.importFq({ command_id: uuidv7(), fq_project_id: "nope" }, "cli"), failure("E_NOT_FOUND"));
});

test("a live import needs a rehearsal; the rehearsal runs on copies and leaves live state untouched", async (t) => {
  const { support, all, run, importFq } = await setup(t);
  await assert.rejects(importFq({}), failure("E_REFUSED", "rehearsal_required"));
  const before = { projects: await all("SELECT id FROM projects"), tasks: await all("SELECT id FROM tasks"), receipts: await all("SELECT command_id FROM command_receipts") };
  const rehearsal = await importFq({ rehearse: true });
  assert.equal(rehearsal.rehearsal, true);
  assert.equal(rehearsal.backups, null);
  assert.equal(rehearsal.imported.tasks_created, 7);
  assert.ok(rehearsal.report_path.startsWith(join(support, "fq-import", "rehearsal-alpha-")), rehearsal.report_path);
  assert.match(readFileSync(rehearsal.report_path, "utf8"), /^# Focus Queue import: Alpha\n[\s\S]*rehearsal \(on copies; live state untouched\)/);
  // Live state is as it was: no project, task, receipt or project folder; no backup left behind.
  assert.deepEqual({ projects: await all("SELECT id FROM projects"), tasks: await all("SELECT id FROM tasks"), receipts: await all("SELECT command_id FROM command_receipts") }, before);
  assert.equal(existsSync(join(support, "projects", rehearsal.project_id)), false);
  assert.deepEqual(readdirSync(join(support, "backups", "fq-rehearsal")), []);
  const record = JSON.parse(readFileSync(join(support, "fq-import", "rehearsals.json"), "utf8"));
  assert.equal(record.rehearsals.alpha.ok, true);
  assert.equal(record.rehearsals.alpha.input_hash, rehearsal.input_hash);
  assert.equal(record.rehearsals.alpha.project_id, null);
  // A rehearsal counts only for the Kairos project it was asked for.
  const named = await run("project.create", { name: "Named target" });
  await assert.rejects(importFq({ project_id: named.project_id }), failure("E_REFUSED", "rehearsal_required"));
  // --skip-rehearsal needs a reason; with one, a live run goes ahead without a rehearsal.
  await assert.rejects(importFq({ skip_rehearsal: "  " }), failure("E_INVALID_ARGUMENT"));
});

test("the import stages Focus Queue's process, tasks and documents exactly, and quarantines what it cannot take", async (t) => {
  const { support, fq, repo, all, store, storage, importFq } = await setup(t);
  execFileSync("git", ["-C", repo.primary, "remote", "add", "origin", "https://github.com/example/alpha.git"]);
  await importFq({ rehearse: true });
  const result = await importFq({});
  const id = result.project_id;
  assert.equal(result.project_created, true);
  assert.equal(result.receipt.replayed, false);
  // The created project takes Focus Queue's task prefix (projects.task_prefix, migration 0013).
  assert.deepEqual(await all("SELECT name, task_prefix FROM projects WHERE id = ?", id), [{ name: "Alpha", task_prefix: "ALP" }]);
  assert.deepEqual(result.notes, []);
  assert.deepEqual(result.imported, {
    tasks_created: 7, tasks_updated: 0, tasks_unchanged: 0,
    steps: 4, links: 5, dependencies: 3, modules: 2, contracts: 2,
    documents_copied: 9, documents_unchanged: 0, concept_prompts: 3,
  });

  // The project: Focus Queue's name, its repository (reused by the next import), backups named.
  const [project] = await all("SELECT name FROM projects WHERE id = ?", id);
  assert.equal(project.name, "Alpha");
  const repos = await all("SELECT r.primary_path, r.origin_url FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ?", id);
  assert.deepEqual(repos, [{ primary_path: realpathSync(repo.primary), origin_url: "github.com/example/alpha" }]);
  assert.ok(statSync(result.backups.database).size > 0);
  assert.equal(result.backups.project_folder, null); // the folder did not exist yet

  // The process: deep-equal to Focus Queue's after date conversion, every kept field preserved.
  const text = readFileSync(join(support, "projects", id, "development.json"), "utf8");
  const staged = parseDevelopmentProcess(text);
  const expected = expectedProcess(fq);
  assert.deepEqual(staged, expected);
  assert.equal(text, encodeDevelopmentProcess(expected));
  assert.equal(staged.updatedAt, "2026-11-30T12:00:00.250Z"); // Focus Queue's own, not the import time
  assert.equal(staged.steps.prd.updatedAt, "2026-11-03T10:30:00.500Z");
  assert.equal(staged.steward.ranAt, "2026-12-01T07:00:00.125Z");
  assert.equal(staged.moduleReviewOrder, "sequential");
  assert.deepEqual(staged.artifactNames, { "technical-design.md": "technical-design-master-plan.md" });
  assert.equal((statSync(join(support, "projects", id, "development.json")).mode & 0o777), 0o600);

  // Tasks: same key, title, summary (cut at 2,000), status (review → qa) and priority.
  const tasks = await all("SELECT key, title, summary, status, priority FROM tasks WHERE project_id = ? ORDER BY key", id);
  const tickets = JSON.parse(readFileSync(join(fq, "projects", "alpha", "dashboard.json"), "utf8")).tickets;
  const want = tickets.filter((t) => /^ALP-00[1-7]$/.test(t.id)).map((t) => ({
    key: t.id, title: t.title, summary: [...t.summary].slice(0, 2000).join(""), status: t.status === "review" ? "qa" : t.status, priority: t.priority,
  }));
  assert.deepEqual(tasks, want);
  assert.equal(tasks.find((t) => t.key === "ALP-003").status, "qa");
  assert.equal([...tasks.find((t) => t.key === "ALP-004").summary].length, 2000);

  // Documents: byte for byte, Focus Queue's concept kept as concept-fq-summary.md.
  const fqDir = join(fq, "projects", "alpha");
  const dir = join(support, "projects", id);
  for (const [from, to] of [["concept.md", "concept-fq-summary.md"], ["research.md"], ["prd.md"], ["technical-design-master-plan.md"], ["agent-contract.md"], ["orchestration.md"], ["orchestration.draft.md"], ["contract-review.md"], ["modules/m1-core.md"]]) {
    assert.deepEqual(readFileSync(join(dir, to ?? from)), readFileSync(join(fqDir, from)), from);
  }
  assert.equal(existsSync(join(dir, "plan.md")), false); // not a process document

  // Contracts: live only while the copied file's hash matches the signed hash (Focus Queue's rule).
  assert.deepEqual(result.contracts, [{ role: "engineering", state: "live" }, { role: "orchestrator", state: "pending" }]);

  // Concept: each task's first initial prompt plus every prompt of the concept-linked task, verbatim.
  const concept = readFileSync(join(dir, "concept.md"), "utf8");
  const ctx1 = JSON.parse(readFileSync(join(fq, "tasks", "ALP-001", "context.json"), "utf8")).subtasks;
  const ctx2 = JSON.parse(readFileSync(join(fq, "tasks", "ALP-002", "context.json"), "utf8")).subtasks;
  for (const prompt of [ctx1[0].initialPrompt, ctx1[1].initialPrompt, ctx2[0].initialPrompt]) {
    assert.ok(concept.includes(`<!-- kairos:prompt ${sha(prompt)} -->`), prompt);
    assert.ok(concept.includes(prompt), prompt);
  }
  assert.ok(!concept.includes(ctx2[1].initialPrompt)); // a later prompt of a task outside the concept step
  assert.match(concept, /### 2026-11-02 08:45 UTC · ALP-001 · focus queue\n/); // timed by the launch capsule
  assert.match(concept, /### 2026-11-02 09:30 UTC · ALP-001 · focus queue\n/); // the subtask's earliest date
  assert.ok(concept.indexOf("2026-11-02 08:45") < concept.indexOf("2026-11-02 09:30") && concept.indexOf("2026-11-02 09:30") < concept.indexOf("2026-11-05 08:15")); // time order

  // Quarantine: every record not taken, named in the result and the report.
  const kinds = result.quarantine.map((q) => `${q.kind} ${q.subject}`).sort();
  assert.deepEqual(kinds, [
    "missing_document design.md",
    "missing_document devplan.md",
    "missing_task ALP-099",
    "missing_task dependencies.ALP-003",
    "missing_task links.ALP-099",
    "summary_truncated ALP-004",
    "unknown_field futureField",
    "unknown_step links.ALP-006",
    "unknown_step steps.bogus",
  ]);
  const report = readFileSync(join(dir, "fq-import-report.md"), "utf8");
  for (const q of result.quarantine) assert.ok(report.includes(`| ${q.kind} | ${q.subject} |`), `${q.kind} ${q.subject}`);
  assert.deepEqual(result.reconcile_changes, []);
  assert.match(report, /No change: the imported process is already reconciled/);

  // Reconcile (development.get) leaves the staged process alone: the links have their tasks.
  const development = createDevelopmentService({ store, storage, machineId: MACHINE });
  const got = await development.get({ project_id: id });
  assert.deepEqual(got.process, expected);
  assert.equal(readFileSync(join(dir, "development.json"), "utf8"), text);
  assert.equal(got.tickets.length, 7);
});

test("a re-run is idempotent, an edited Kairos document is kept as a backup, and a replay answers from the receipt", async (t) => {
  const { support, fq, all, storage, importFq, service } = await setup(t);
  await importFq({ rehearse: true });
  const first = await importFq({});
  const id = first.project_id;
  const dir = join(support, "projects", id);
  const snapshot = async () => ({
    process: readFileSync(join(dir, "development.json"), "utf8"),
    concept: readFileSync(join(dir, "concept.md"), "utf8"),
    tasks: await all("SELECT key, title, summary, status, priority, revision FROM tasks ORDER BY key"),
    projects: await all("SELECT id FROM projects"),
  });
  const before = await snapshot();

  // The same Focus Queue input: the rehearsal still counts, and nothing changes.
  const again = await importFq({});
  assert.equal(again.project_id, id);
  assert.equal(again.project_created, false); // reused through the repository
  assert.deepEqual(again.imported, { ...first.imported, tasks_created: 0, tasks_unchanged: 7, documents_copied: 0, documents_unchanged: 9, concept_prompts: 0 });
  assert.deepEqual(again.kept, []);
  assert.deepEqual(await snapshot(), before);
  assert.ok(again.backups.project_folder.startsWith(join(support, "backups", "fq-import", `project-${id}-`)));
  assert.ok(existsSync(join(again.backups.project_folder, "development.json")));

  // Edit a Kairos document and a task, add a Kairos-only link: the next run backs up and restores.
  writeFileSync(join(dir, "prd.md"), "# Edited in Kairos\n");
  const [task] = await all("SELECT id, revision FROM tasks WHERE key = 'ALP-002'");
  const update = { task_id: task.id, title: "Renamed in Kairos" };
  await storage.command("task.update", update, meta("task.update", update, { expected_revision: task.revision }));
  const third = await importFq({});
  assert.equal(third.imported.tasks_updated, 1);
  assert.equal(third.imported.documents_copied, 1);
  assert.equal(third.kept.length, 1);
  assert.match(third.kept[0], /^prd\.md\.kairos-backup-\d{8}T\d{6}Z$/);
  assert.equal(readFileSync(join(dir, third.kept[0]), "utf8"), "# Edited in Kairos\n");
  assert.deepEqual(readFileSync(join(dir, "prd.md")), readFileSync(join(fq, "projects", "alpha", "prd.md")));
  assert.equal((await all("SELECT title FROM tasks WHERE key = 'ALP-002'"))[0].title, "Research prior art");
  assert.match(readFileSync(join(dir, "fq-import-report.md"), "utf8"), /## Kairos documents kept as backups\n\n- prd\.md\.kairos-backup-/);

  // A replay of the same command answers from its receipt and changes nothing.
  const replay = await service.importFq({ command_id: third.receipt.command_id, fq_project_id: "alpha" }, "cli");
  assert.equal(replay.receipt.replayed, true);
  assert.deepEqual(replay.imported, third.imported);
});

test("a key held by another Kairos project is refused; a Kairos project with Focus Queue's repository is reused", async (t) => {
  const { repo, all, run, importFq } = await setup(t);
  const mine = await run("project.create", { name: "Alpha in Kairos" });
  await run("project.add_repository", { project_id: mine.project_id, repository: { machine_id: MACHINE, common_dir: realpathSync(repo.commonDir), primary_path: realpathSync(repo.primary) } });
  const other = await run("project.create", { name: "Someone else" });
  await run("task.create", { project_id: other.project_id, title: "Taken", key: "ALP-002" });
  const result = await importFq({ skip_rehearsal: "fixture: the rehearsal path has its own test" });
  assert.equal(result.project_id, mine.project_id);
  assert.equal(result.project_created, false);
  assert.equal(result.skip_rehearsal, "fixture: the rehearsal path has its own test");
  assert.ok(result.quarantine.some((q) => q.kind === "foreign_key" && q.subject === "ALP-002"));
  assert.ok(result.quarantine.some((q) => q.kind === "missing_task" && q.subject === "links.ALP-002"));
  assert.equal(result.imported.tasks_created, 6);
  assert.equal(result.imported.links, 4);
  const [taken] = await all("SELECT project_id, title FROM tasks WHERE key = 'ALP-002'");
  assert.deepEqual(taken, { project_id: other.project_id, title: "Taken" });
});

test("a Focus Queue prefix Kairos cannot hold is noted and not stored; the import still runs", async (t) => {
  const { fq, all, importFq } = await setup(t);
  const config = join(fq, "config.json");
  writeFileSync(config, readFileSync(config, "utf8").replace('"taskPrefix": "ALP"', '"taskPrefix": "A1"'));
  const result = await importFq({ skip_rehearsal: "fixture: the rehearsal path has its own test" });
  assert.equal(result.project_created, true);
  assert.deepEqual(result.notes, ["task prefix A1 not stored: Kairos prefixes are 2 to 5 uppercase letters"]);
  assert.deepEqual(await all("SELECT task_prefix FROM projects WHERE id = ?", result.project_id), [{ task_prefix: null }]);
  assert.equal(result.imported.tasks_created, 7);
});
