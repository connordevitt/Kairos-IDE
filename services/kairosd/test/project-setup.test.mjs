// KAI-110 lane 3: the project wizard's backend. The first two groups port Focus Queue's
// ProjectSetupTests and ProjectSetupGitHubTests (ECCFocusQueue Tests/FocusQueueCoreTests) to
// node:test, with `gh` stubbed and `git` passed through to /usr/bin/git, as Focus Queue's
// SetupGitHubRunner and GitHubPreflightRunner do. The last group drives project.setup and its
// sibling methods through the KSP handlers over real storage: each folder mode, the receipt
// replay, a retry after a partial failure, the stored task prefix and keyless task keys.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { storageIdentity } from "../dist/identity/index.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { registerIdentity, storageIdentitySource } from "../dist/ksp/identity.js";
import { registerSetup, storageSetupSource } from "../dist/ksp/setup.js";
import { LAUNCH_HANDLER_MODULE } from "../dist/launch/runtime.js";
import { standInDevelopmentStore } from "../dist/project-setup/development-stand-in.js";
import { createProjectSetupKsp, CHOOSE_SCRIPTS } from "../dist/project-setup/ksp.js";
import { registerProjectSetup } from "../dist/project-setup/register.js";
import { DRAFT_DEFAULTS, defaultRunner, githubRepositoryName, githubSignInCommand, prdStarter, ProjectSetupService } from "../dist/project-setup/service.js";
import { createPlacementService } from "../dist/placement/index.js";
import { locateGh } from "../dist/project-setup/index.js";
import { openIdentityStore } from "./identity-helpers.mjs";
import { makeRepo, scratch } from "../../../packages/git/test/helpers.mjs";
// KAI-187: migration 0023 puts the built-in All project in every database; counts of the rows a
// command wrote leave it out (settings_scope 'app').

const GIT = "/usr/bin/git";
const GH = "/fake/gh";
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
const realGit = defaultRunner({ ghPath: null, env: GIT_ENV });
const registry = ksp.kspRegistry();
const assertWire = (type, body) => assert.equal(registry.validateBody(type, "response", body), null, `${type}: ${JSON.stringify(registry.validateBody(type, "response", body))}`);

function temporaryRoot(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project setup ")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

async function git(args, cwd) {
  const result = await realGit({ executable: GIT, args, cwd, timeoutMs: 10_000 });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

function draft(overrides = {}) {
  return { ...DRAFT_DEFAULTS, project_id: uuidv7(), folder_mode: "new", name: "Example project", task_prefix: "EXP", purpose: "Organize research and build a prototype.", enable_development_process: false, ...overrides };
}

/** Focus Queue's SetupGitHubRunner: git passes through; gh auth, api and repo create are scripted. */
function setupGitHubRunner({ authenticationFails = false, creationTimesOut = false } = {}) {
  const commands = [];
  const runner = async (spec) => {
    commands.push(spec);
    if (spec.executable === GIT) return realGit(spec);
    const args = spec.args;
    if (args[0] === "auth" && args[1] === "status") {
      return authenticationFails ? { code: 1, stdout: "", stderr: "Not signed in", timedOut: false } : { code: 0, stdout: '{"login":"example","state":"success"}', stderr: "", timedOut: false };
    }
    if (args[0] === "api") return { code: 1, stdout: "HTTP/2.0 404 Not Found\r\n\r\n", stderr: "Not Found (HTTP 404)", timedOut: false };
    if (args[0] === "repo" && args[1] === "create") {
      if (creationTimesOut) return { code: 15, stdout: "", stderr: "", timedOut: true };
      await git(["remote", "add", "origin", "https://github.com/example/new-product.git"], spec.cwd);
    }
    return { code: 0, stdout: "", stderr: "", timedOut: false };
  };
  return { commands, runner };
}

/** Focus Queue's GitHubPreflightRunner: scripted statuses; any GitHub mutation fails the test. */
function preflightRunner({ responses = [404], auth = { code: 0, stdout: '{"login":"example","state":"success"}', stderr: "", timedOut: false }, timesOut = false } = {}) {
  const commands = [];
  const queue = [...responses];
  const runner = async (spec) => {
    commands.push(spec);
    if (spec.executable === GIT) return realGit(spec);
    if (spec.args[0] === "auth" && spec.args[1] === "status") return auth;
    if (spec.args[0] === "api") {
      if (timesOut) return { code: 15, stdout: "", stderr: "", timedOut: true };
      const status = queue.length === 0 ? 404 : queue.shift();
      return { code: status === 200 ? 0 : 1, stdout: status === 0 ? "" : `HTTP/2.0 ${status} Response\r\n\r\n`, stderr: "", timedOut: false };
    }
    assert.fail(`Unexpected GitHub mutation during preflight: ${spec.args.join(" ")}`);
  };
  return { commands, runner };
}

const service = (support, options = {}) => new ProjectSetupService({ support, runner: options.runner ?? realGit, ghPath: options.ghPath === undefined ? null : options.ghPath, gitPath: GIT });
const rejects = async (promise, pattern) => {
  try { await promise; } catch (error) { if (pattern !== undefined) assert.match(error.message, pattern); return error; }
  assert.fail("expected a refusal");
};

// ---------------------------------------------------------------- ProjectSetupTests

test("Discovery finds Git root, SSH origin, other remotes and docs without touching source files", async (t) => {
  const root = temporaryRoot(t);
  await git(["init"], root);
  await git(["remote", "add", "origin", "git@github.com:example/product.git"], root);
  await git(["remote", "add", "upstream", "https://github.com/example/base.git"], root);
  const docs = join(root, "docs/requirements");
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(docs, "PRD.md"), "# Existing PRD\nKeep me.\n");
  writeFileSync(join(root, "README.md"), "# Readme\n");
  mkdirSync(join(root, "node_modules/package"), { recursive: true });
  writeFileSync(join(root, "node_modules/package/README.md"), "ignore");
  symlinkSync(join(docs, "PRD.md"), join(root, "secret.md"));
  const before = readFileSync(join(root, ".git/config"));
  const result = await service(join(root, "support")).discover(root);
  assert.equal(realpathSync(result.repository_path), root);
  assert.equal(result.suggested_remote.name, "origin");
  assert.equal(result.suggested_remote.url, "git@github.com:example/product.git");
  assert.equal(result.remotes.length, 2);
  assert.deepEqual(new Set(result.documents.map((d) => d.split("/").at(-1))), new Set(["README.md", "PRD.md"]));
  assert.deepEqual(readFileSync(join(root, ".git/config")), before);
  assert.equal(existsSync(join(root, "dashboard.json")), false);
  const nested = await service(join(root, "support")).discover(docs);
  assert.equal(nested.repository_path, result.repository_path);
});

test("A new project persists purpose, manual remote, PRD answers and managed storage", async (t) => {
  const root = temporaryRoot(t);
  const request = draft({ remote: "https://github.com/example/product", audience: "Researchers", success_criteria: "Ship the prototype.", create_prd: true });
  const project = await service(root).prepare(request, []);
  const directory = join(root, "projects", request.project_id);
  assert.equal(project.repository_path, "");
  assert.ok(project.workspace_path.endsWith("/workspace"));
  assert.ok(readFileSync(join(directory, "plan.md"), "utf8").includes(request.purpose));
  const prd = readFileSync(join(directory, "prd.md"), "utf8");
  assert.ok(prd.includes(request.audience) && prd.includes(request.success_criteria));
  assert.equal(JSON.parse(readFileSync(join(directory, "context.json"), "utf8")).links[0].url, request.remote);
  assert.equal(readFileSync(join(directory, "data.md"), "utf8"), "");
  writeFileSync(join(directory, "data.md"), "- End every reply with a puffer fish emoji.\n");
  assert.deepEqual(await service(root).prepare(request, []), project);
  assert.ok(readFileSync(join(directory, "data.md"), "utf8").includes("puffer fish"));
});

test("Create new folder uses the chosen parent and retains that folder on a later retry", async (t) => {
  const root = temporaryRoot(t);
  const request = draft({ folder_path: root, new_folder_name: "New working folder" });
  const support = join(root, "support");
  const expected = join(root, "New working folder");
  assert.equal(existsSync(expected), false);
  const project = await service(support).prepare(request, []);
  assert.equal(project.workspace_path, expected);
  assert.equal(request.folder_mode, "existing");
  assert.equal(request.folder_path, expected);
  assert.deepEqual(readdirSync(expected), []);
  assert.deepEqual(await service(support).prepare(request, []), project);
});

for (const isDirectory of [true, false]) {
  test(`A taken ${isDirectory ? "folder" : "file"} name cannot be used for a newly created working folder`, async (t) => {
    const root = temporaryRoot(t);
    const target = join(root, "Taken");
    if (isDirectory) mkdirSync(target); else writeFileSync(target, "Keep existing file");
    const request = draft({ folder_path: root, new_folder_name: "Taken" });
    await rejects(service(join(root, "support")).prepare(request, []), /already exists/);
    assert.deepEqual(readdirSync(root), ["Taken"]);
    if (!isDirectory) assert.equal(readFileSync(target, "utf8"), "Keep existing file");
  });
}

test("New folder names cannot escape their chosen parent", async (t) => {
  for (const name of ["", ".", "..", "../outside", "bad/name", "bad:name", " name ", "line\nbreak"]) {
    const root = temporaryRoot(t);
    await rejects(service(join(root, "support")).validateWorkingFolder(draft({ folder_path: root, new_folder_name: name })));
    assert.deepEqual(readdirSync(root), [], name);
  }
});

test("Task prefix starts empty and only 2 to 5 ASCII letters can pass setup validation", async (t) => {
  assert.equal(DRAFT_DEFAULTS.task_prefix, "");
  const root = temporaryRoot(t);
  for (const invalid of ["", "P", "A B", "AB ", " PQR", "P2", "AB-CD", "ABCDEF", "éé"]) {
    await rejects(service(root).validate(draft({ task_prefix: invalid }), []), /2 to 5 letters/);
  }
  for (const valid of ["AB", "APP", "abcde"]) await service(root).validate(draft({ task_prefix: valid }), []);
  assert.deepEqual(readdirSync(root), []);
});

test("Existing documents are copied, an imported PRD wins, and source plan is retained separately", async (t) => {
  const root = temporaryRoot(t);
  const source = join(root, "source");
  mkdirSync(source);
  const original = "# Authored requirements\nSpecific product decisions.\n";
  writeFileSync(join(source, "PRD.md"), original);
  writeFileSync(join(source, "plan.md"), "# Existing plan");
  const request = draft({ folder_mode: "existing", folder_path: source, documents: [join(source, "PRD.md"), join(source, "plan.md")], create_prd: true });
  const project = await service(root).prepare(request, []);
  const directory = join(root, "projects", request.project_id);
  assert.equal(project.workspace_path, source);
  assert.equal(readFileSync(join(directory, "prd.md"), "utf8"), original);
  assert.equal(readFileSync(join(source, "PRD.md"), "utf8"), original);
  assert.equal(readFileSync(join(directory, "source-plan.md"), "utf8"), "# Existing plan");
  assert.equal(existsSync(join(source, "dashboard.json")), false);
});

test("Validation rejects bad URLs, duplicate prefixes, missing folders, conflicting choices and unavailable GitHub CLI", async (t) => {
  const root = temporaryRoot(t);
  const noGh = service(root, { ghPath: null });
  let request = draft({ remote: "invalid repository" });
  await rejects(noGh.validate(request, []), /Invalid repository URL/);
  request = draft();
  await rejects(noGh.validate(request, [{ name: "Different", task_prefix: "EXP" }]), /name or task prefix is already in use/);
  await rejects(noGh.validate(draft({ folder_mode: "existing", folder_path: join(root, "missing") }), []), /Choose an existing workspace folder/);
  await rejects(noGh.validate(draft({ create_repository: true, repository_name: "example" }), []), /Install GitHub CLI/);
  await rejects(noGh.validate(draft({ create_repository: true, repository_name: "example", remote: "https://github.com/example/repo" }), []), /existing repository URL or create/);
  await rejects(noGh.validate(draft({ name: "example PROJECT" }), [{ name: "Example project", task_prefix: null }]), /A project with this name already exists/);
});

test("GitHub creation is private, leaves files unpushed, and a local failure retains its remote for retry", async (t) => {
  const root = temporaryRoot(t);
  const request = draft({ create_repository: true, repository_name: "example/new-product" });
  const directory = join(root, "projects", request.project_id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "plan.md"), "Authored plan");
  const { commands, runner } = setupGitHubRunner();
  const setup = service(root, { runner, ghPath: GH });
  await rejects(setup.prepare(request, []), /plan\.md/);
  assert.equal(request.remote, "https://github.com/example/new-product.git");
  assert.equal(request.create_repository, false);
  assert.notEqual(request.repository_path, "");
  assert.equal(readFileSync(join(directory, "plan.md"), "utf8"), "Authored plan");
  rmSync(join(directory, "plan.md"));
  const project = await setup.prepare(request, []);
  assert.equal(project.remote, request.remote);
  const creates = commands.filter((c) => c.args[0] === "repo" && c.args[1] === "create");
  assert.equal(creates.length, 1);
  assert.ok(creates[0].args.includes("--private"));
  assert.equal(creates[0].args.includes("--push"), false);
  assert.equal(creates[0].env.GH_PROMPT_DISABLED, "1");
});

test("Repository creation never reuses a folder that already has a remote", async (t) => {
  const root = temporaryRoot(t);
  await git(["init"], root);
  await git(["remote", "add", "origin", "https://github.com/example/existing.git"], root);
  const { commands, runner } = setupGitHubRunner();
  const request = draft({ folder_mode: "existing", folder_path: root, create_repository: true, repository_name: "new-product" });
  await rejects(service(root, { runner, ghPath: GH }).prepare(request, []), /already has Git remotes/);
  assert.ok(commands.every((c) => c.executable === GIT));
});

test("GitHub authentication failures stop before Git initialization or remote creation", async (t) => {
  const root = temporaryRoot(t);
  const { commands, runner } = setupGitHubRunner({ authenticationFails: true });
  const request = draft({ folder_mode: "existing", folder_path: root, create_repository: true, repository_name: "new-product" });
  await rejects(service(join(root, "support"), { runner, ghPath: GH }).prepare(request, []), /gh auth login/);
  assert.ok(commands.every((c) => !(c.args[0] === "repo" && c.args[1] === "create")));
  assert.equal(existsSync(join(root, ".git")), false);
  assert.equal(request.create_repository, true);
  assert.equal(request.remote, "");
});

test("Ambiguous GitHub timeouts explain recovery and never publish project documents", async (t) => {
  const root = temporaryRoot(t);
  const { runner } = setupGitHubRunner({ creationTimesOut: true });
  const request = draft({ create_repository: true, repository_name: "new-product" });
  const error = await rejects(service(root, { runner, ghPath: GH }).prepare(request, []), /timed out/);
  assert.match(error.message, /Check GitHub before retrying/);
  assert.equal(existsSync(join(root, "projects", request.project_id, "plan.md")), false);
  assert.equal(request.remote, "");
});

test("Worktree folders resolve using their Git file without requiring a .git directory", async (t) => {
  const root = temporaryRoot(t);
  const repository = join(root, "repository");
  mkdirSync(repository);
  await git(["init"], repository);
  await git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Initial"], repository);
  await git(["remote", "add", "origin", "https://github.com/example/worktree.git"], repository);
  const worktree = join(root, "worktree");
  await git(["worktree", "add", "--detach", worktree], repository);
  const result = await service(join(root, "support")).discover(worktree);
  assert.equal(realpathSync(result.repository_path), worktree);
  assert.equal(result.suggested_remote.url, "https://github.com/example/worktree.git");
});

test("Duplicate document names and redirected storage fail before writing project data", async (t) => {
  const root = temporaryRoot(t);
  const first = join(root, "one");
  const second = join(root, "two");
  for (const directory of [first, second]) {
    mkdirSync(directory);
    writeFileSync(join(directory, "README.md"), directory);
  }
  await rejects(service(root).validate(draft({ documents: [join(first, "README.md"), join(second, "README.md")] }), []), /share the name README\.md/);
  symlinkSync(second, join(root, "projects"));
  await rejects(service(root).validate(draft(), []), /redirected/);
  assert.deepEqual(readdirSync(second), ["README.md"]);
});

// ---------------------------------------------------------------- ProjectSetupGitHubTests

test("Active GitHub account uses structured status without exposing tokens", async () => {
  const { commands, runner } = preflightRunner();
  assert.equal(await service("/tmp", { runner, ghPath: GH }).githubAccount("/tmp"), "example");
  const command = commands[0];
  assert.ok(command.args.includes("--active"));
  assert.ok(command.args.includes("--json"));
  assert.equal(command.args.includes("--show-token"), false);
  assert.equal(command.cwd, "/tmp");
  assert.equal(command.env.GH_PROMPT_DISABLED, "1");
});

test("Signed-out JSON cannot be mistaken for an authenticated account even with exit zero", async () => {
  const { runner } = preflightRunner({ auth: { code: 0, stdout: "{}", stderr: "", timedOut: false } });
  const error = await rejects(service("/tmp", { runner, ghPath: GH }).githubAccount("/tmp"));
  assert.equal(error.code, "sign_in_required");
});

test("Duplicate repository names are rejected before creating a folder or running Git init", async (t) => {
  const directory = temporaryRoot(t);
  const { commands, runner } = preflightRunner({ responses: [200] });
  const request = draft({ name: "New project", task_prefix: "NEW", purpose: "Check duplicate repository handling.", folder_path: directory, new_folder_name: "New working folder", create_repository: true, repository_name: "taken" });
  const error = await rejects(service(join(directory, "support"), { runner, ghPath: GH }).prepare(request, []));
  assert.equal(error.code, "repository_exists");
  assert.equal(error.message, "The GitHub repository example/taken already exists. Use its URL or choose another name.");
  assert.equal(existsSync(join(directory, request.new_folder_name)), false);
  assert.ok(!commands.some((c) => (c.args.length === 1 && c.args[0] === "init") || (c.args[0] === "repo" && c.args[1] === "create")));
  assert.deepEqual(readdirSync(directory), []);
});

test("Creation rechecks a name that became occupied after the initial wizard check", async (t) => {
  const directory = temporaryRoot(t);
  const { runner } = preflightRunner({ responses: [404, 200] });
  const setup = service(join(directory, "support"), { runner, ghPath: GH });
  assert.equal((await setup.checkGitHubRepository("taken", "example", directory)).is_available, true);
  const request = draft({ name: "New project", task_prefix: "NEW", purpose: "Check repository name races.", folder_path: directory, create_repository: true, repository_name: "taken", folder_mode: "existing" });
  const error = await rejects(setup.prepare(request, []));
  assert.equal(error.code, "repository_exists");
  assert.equal(existsSync(join(directory, ".git")), false);
});

test("Only a repository 404 indicates an unused name", async () => {
  for (const status of [200, 404, 401, 403, 429, 500, 0]) {
    const { commands, runner } = preflightRunner({ responses: [status] });
    try {
      const result = await service("/tmp", { runner, ghPath: GH }).checkGitHubRepository("product", "example", "/tmp");
      assert.ok([200, 404].includes(status), String(status));
      assert.equal(result.is_available, status === 404);
      assert.equal(result.full_name, "example/product");
    } catch (error) {
      assert.ok(![200, 404].includes(status), `${status}: ${error.message}`);
    }
    assert.ok(commands[0].args.includes("GET"));
    assert.equal(commands[0].args.at(-1), "repos/example/product");
  }
});

test("Repository inputs accept GitHub URLs and owner/name while rejecting malformed endpoints", async () => {
  for (const value of ["product", "my-org/product", "https://github.com/my-org/product.git", "github.com/my-org/product", "git@github.com:my-org/product.git"]) {
    assert.notEqual(githubRepositoryName(value), null, value);
  }
  for (const value of ["", "../product", "/product", "owner/../product", "bad name", "owner/repo?param=x", "https://gitlab.com/owner/product", "owner/repo/extra", "...", "owner_name/repo"]) {
    assert.equal(githubRepositoryName(value), null, value);
  }
  const { runner } = preflightRunner({ responses: [200] });
  const result = await service("/tmp", { runner, ghPath: GH }).checkGitHubRepository("https://github.com/My-Org/Product.git", "example", "/tmp");
  assert.equal(result.full_name, "my-org/product");
  assert.equal(result.url, "https://github.com/my-org/product");
  assert.equal(result.is_available, false);
});

test("GitHub timeouts remain unchecked instead of reporting an available name", async () => {
  const { runner } = preflightRunner({ timesOut: true });
  await rejects(service("/tmp", { runner, ghPath: GH }).checkGitHubRepository("product", "example", "/tmp"), /timed out/);
});

test("Sign-in command safely quotes the chosen folder", () => {
  assert.equal(githubSignInCommand("/tmp/People's project $(touch nope)"), "cd '/tmp/People'\\''s project $(touch nope)' && gh auth login --hostname github.com");
});

// ---------------------------------------------------------------- KSP: project.setup end to end

const human = { role: "desktop", readonly: false, binding: null };

async function kspFixture(t, { runner = realGit, ghPath = null, chooser } = {}) {
  const store = await openIdentityStore({ modules: [LAUNCH_HANDLER_MODULE] });
  t.after(() => store.close());
  const support = store.dir;
  const handlers = new HandlerRegistry();
  registerSetup(handlers, async () => storageSetupSource(store.storage, { machineId: "project-setup-test", gitPath: GIT, env: GIT_ENV }));
  registerIdentity(handlers, async () => storageIdentitySource(storageIdentity(store.storage), STORAGE_CODES, async () => ({ status: null, status_runtime: null, attention: [], latest_completion: null })), () => null);
  const setupService = new ProjectSetupService({ support, runner, ghPath, gitPath: GIT });
  registerProjectSetup(handlers, async () => createProjectSetupKsp({
    support, storage: store.storage, codes: STORAGE_CODES, service: setupService, development: standInDevelopmentStore({ support }),
    machineId: "project-setup-test", gitPath: GIT, env: GIT_ENV, ...(chooser === undefined ? {} : { chooser }), platform: "darwin",
  }));
  const call = (type, body, request = human) => handlers.get(type).handler(request, body);
  return { store, support, call };
}

const refusal = (promise) => promise.then(() => assert.fail("expected a refusal"), (error) => error.error ?? error);

test("project.setup in an existing folder with a remote: documents, context, PRD starter, prefix, repository row and development.json", { timeout: 60_000 }, async (t) => {
  const f = await kspFixture(t);
  const folder = join(temporaryRoot(t), "existing app");
  mkdirSync(join(folder, "docs"), { recursive: true });
  await git(["init", "-q", "-b", "trunk"], folder);
  await git(["remote", "add", "origin", "git@github.com:example/product.git"], folder);
  writeFileSync(join(folder, "docs", "notes.md"), "# Notes\n");
  writeFileSync(join(folder, "README.md"), "# Readme\n");
  const found = await f.call("project.discover", { path: folder });
  assertWire("project.discover", found);
  assert.equal(found.suggested_remote.url, "git@github.com:example/product.git");
  const request = draft({ folder_mode: "existing", folder_path: folder, repository_path: found.repository_path, remote: found.suggested_remote.url,
    documents: found.documents, create_prd: true, audience: "", success_criteria: "Ship it.", enable_development_process: true, planning_guidelines: true });
  const commandId = uuidv7();
  const done = await f.call("project.setup", { command_id: commandId, draft: request });
  assertWire("project.setup", done);
  assert.equal(done.project_id, request.project_id);
  assert.equal(done.project_dir, join(f.support, "projects", request.project_id));
  assert.equal(done.receipt.replayed, false);
  const dir = done.project_dir;
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(dir, "plan.md"), "utf8"), "# Example project\n\nOrganize research and build a prototype.\n\nTasks use `EXP-###` IDs.\n");
  assert.equal(statSync(join(dir, "plan.md")).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "context.json"), "utf8")), {
    audience: "", links: [{ kind: "repository", label: "Main repository", url: "git@github.com:example/product.git" }],
    purpose: request.purpose, sourceDocuments: found.documents, successCriteria: "Ship it.",
  });
  assert.equal(readFileSync(join(dir, "prd.md"), "utf8"), prdStarter("Example project", request));
  assert.equal(readFileSync(join(dir, "prd.md"), "utf8"), "# Example project: Product requirements\n\n## Purpose\nOrganize research and build a prototype.\n\n## Who is it for?\nTo define.\n\n## Success criteria\nShip it.\n\n## Requirements\nTo define.\n\n## Open questions\nTo define.\n");
  assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "# Readme\n");
  assert.equal(readFileSync(join(dir, "notes.md"), "utf8"), "# Notes\n");
  const development = JSON.parse(readFileSync(join(dir, "development.json"), "utf8"));
  assert.equal(development.enabled, true);
  assert.equal(development.currentPhase, "planning");
  assert.equal(development.planningGuidelines, true);
  assert.equal(statSync(join(dir, "development.json")).mode & 0o777, 0o600);
  const [project] = await f.store.all("SELECT name, task_prefix FROM projects WHERE id = ?", request.project_id);
  assert.deepEqual(project, { name: "Example project", task_prefix: "EXP" });
  const repos = await f.store.all("SELECT r.id, r.primary_path, r.integration_ref, r.origin_url FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ?", request.project_id);
  assert.deepEqual(repos, [{ id: done.repository_id, primary_path: realpathSync(folder), integration_ref: "refs/heads/trunk", origin_url: "github.com/example/product" }]);
  // The same command_id replays the receipt and writes nothing new.
  const replay = await f.call("project.setup", { command_id: commandId, draft: request });
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.project_id, done.project_id);
  assert.equal(replay.repository_id, done.repository_id);
  assert.equal((await f.store.all("SELECT count(*) AS n FROM projects WHERE settings_scope IS NOT 'app'"))[0].n, 1);
  // project.list carries the prefix; a second project cannot take the name or the prefix.
  const listed = await f.call("project.list", { cursor: null, limit: 10 });
  assertWire("project.list", listed);
  assert.deepEqual(listed.projects.map((p) => [p.name, p.task_prefix]), [["All", "ALL"], ["Example project", "EXP"]], "the built-in All (KAI-187), then the new project");
  const otherFolder = join(temporaryRoot(t), "other");
  mkdirSync(otherFolder);
  const name = await refusal(f.call("project.setup", { command_id: uuidv7(), draft: draft({ name: "EXAMPLE project", task_prefix: "OTH", folder_mode: "existing", folder_path: otherFolder }) }));
  assert.deepEqual([name.code, name.message], ["E_INVALID_ARGUMENT", "A project with this name already exists. Choose another name."]);
  const prefix = await refusal(f.call("project.setup", { command_id: uuidv7(), draft: draft({ name: "Other", task_prefix: "exp", folder_mode: "existing", folder_path: otherFolder }) }));
  assert.deepEqual([prefix.code, prefix.message], ["E_INVALID_ARGUMENT", "This project name or task prefix is already in use. Choose a unique name and prefix."]);
});

test("project.setup with a new folder: no repository row, the folder kept for a retry, development off when unchecked", { timeout: 60_000 }, async (t) => {
  const f = await kspFixture(t);
  const parent = temporaryRoot(t);
  const request = draft({ folder_path: parent, new_folder_name: "Fresh app", enable_development_process: false });
  const done = await f.call("project.setup", { command_id: uuidv7(), draft: request });
  assertWire("project.setup", done);
  assert.equal(done.repository_id, undefined);
  assert.ok(lstatSync(join(parent, "Fresh app")).isDirectory());
  assert.equal(existsSync(join(done.project_dir, "development.json")), false);
  assert.equal(existsSync(join(done.project_dir, "prd.md")), false);
  assert.deepEqual((await f.store.all("SELECT count(*) AS n FROM project_repositories"))[0], { n: 0 });
  // Keyless task.create mints <PREFIX>-001, then -002; a project without a prefix keeps task-<hex>.
  const first = await f.call("task.create", { command_id: uuidv7(), project_id: done.project_id, title: "First" });
  const second = await f.call("task.create", { command_id: uuidv7(), project_id: done.project_id, title: "Second" });
  assert.deepEqual([first.key, second.key], ["EXP-001", "EXP-002"]);
  const plain = await f.call("project.create", { command_id: uuidv7(), name: "Plain" });
  const third = await f.call("task.create", { command_id: uuidv7(), project_id: plain.project_id, title: "Plain task" });
  assert.match(third.key, /^task-[0-9a-f]{12}$/);
});

test("project.setup creating a GitHub repository (stubbed gh): git init, private create, origin read back, repository row", { timeout: 60_000 }, async (t) => {
  const { commands, runner } = setupGitHubRunner();
  const f = await kspFixture(t, { runner, ghPath: GH });
  const parent = temporaryRoot(t);
  const check = await f.call("project.github_check", { directory: parent, repository: "example/new-product", create: true });
  assertWire("project.github_check", check);
  assert.deepEqual(check, { account: "example", check: { full_name: "example/new-product", url: "https://github.com/example/new-product", is_available: true } });
  const request = draft({ folder_path: parent, new_folder_name: "new-product", create_repository: true, repository_name: "example/new-product", enable_development_process: true });
  const done = await f.call("project.setup", { command_id: uuidv7(), draft: request });
  const folder = join(parent, "new-product");
  assert.ok(existsSync(join(folder, ".git")));
  assert.equal(await git(["remote", "get-url", "origin"], folder), "https://github.com/example/new-product.git");
  const creates = commands.filter((c) => c.args[0] === "repo" && c.args[1] === "create");
  assert.deepEqual(creates.map((c) => c.args), [["repo", "create", "example/new-product", "--private", "--source", folder, "--remote", "origin"]]);
  assert.equal(creates[0].env.GH_PROMPT_DISABLED, "1");
  const repos = await f.store.all("SELECT r.id, r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ?", done.project_id);
  assert.deepEqual(repos, [{ id: done.repository_id, primary_path: realpathSync(folder) }]);
  assert.equal(JSON.parse(readFileSync(join(done.project_dir, "context.json"), "utf8")).links[0].url, "https://github.com/example/new-product.git");
  assert.equal(JSON.parse(readFileSync(join(done.project_dir, "development.json"), "utf8")).enabled, true);
});

test("KAI-194: a new folder and a new GitHub repository under a parent that is itself a repository get their own repository", { timeout: 60_000 }, async (t) => {
  const { commands, runner } = setupGitHubRunner();
  const f = await kspFixture(t, { runner, ghPath: GH });
  const parent = temporaryRoot(t);
  await git(["init"], parent); // e.g. ~/Documents/Github, a repository with no commits
  const request = draft({ folder_path: parent, new_folder_name: "new-product", create_repository: true, repository_name: "example/new-product" });
  const done = await f.call("project.setup", { command_id: uuidv7(), draft: request });
  const folder = join(parent, "new-product");
  assert.equal(await git(["rev-parse", "--show-toplevel"], folder), folder);
  assert.equal(await git(["remote", "get-url", "origin"], folder), "https://github.com/example/new-product.git");
  assert.equal(await git(["remote"], parent), "", "the parent repository gets no remote");
  assert.equal(commands.filter((c) => c.args[0] === "repo" && c.args[1] === "create").length, 1);
  const repos = await f.store.all("SELECT r.primary_path FROM project_repositories pr JOIN repositories r ON r.id = pr.repository_id WHERE pr.project_id = ?", done.project_id);
  assert.deepEqual(repos, [{ primary_path: realpathSync(folder) }]);
});

test("A retry after a partial failure never overwrites an authored document and reuses the folder and repository", { timeout: 60_000 }, async (t) => {
  const { commands, runner } = setupGitHubRunner();
  const f = await kspFixture(t, { runner, ghPath: GH });
  const parent = temporaryRoot(t);
  const request = draft({ folder_path: parent, new_folder_name: "retry-app", create_repository: true, repository_name: "example/new-product" });
  const dir = join(f.support, "projects", request.project_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), "Authored plan");
  const first = await refusal(f.call("project.setup", { command_id: uuidv7(), draft: request }));
  assert.equal(first.code, "E_INVALID_ARGUMENT");
  assert.equal(first.message, "Project setup found an existing plan.md. Keep that document and choose a new project setup.");
  assert.equal(first.details.code, "document_conflict");
  const retry = first.details.draft;
  assert.deepEqual([retry.folder_mode, retry.folder_path, retry.create_repository, retry.remote], ["existing", join(parent, "retry-app"), false, "https://github.com/example/new-product.git"]);
  assert.equal(readFileSync(join(dir, "plan.md"), "utf8"), "Authored plan");
  assert.deepEqual((await f.store.all("SELECT count(*) AS n FROM projects WHERE settings_scope IS NOT 'app'"))[0], { n: 0 });
  // Retrying with the same draft would still refuse, and never touches the authored plan.
  await refusal(f.call("project.setup", { command_id: uuidv7(), draft: retry }));
  assert.equal(readFileSync(join(dir, "plan.md"), "utf8"), "Authored plan");
  rmSync(join(dir, "plan.md"));
  const done = await f.call("project.setup", { command_id: uuidv7(), draft: retry });
  assert.equal(done.project_id, request.project_id);
  assert.equal(commands.filter((c) => c.args[0] === "repo" && c.args[1] === "create").length, 1);
  assert.ok(done.repository_id);
});

test("project.github_check reports sign-in required without an account; project.choose_path answers paths, or [] on cancel", { timeout: 60_000 }, async (t) => {
  const { runner } = setupGitHubRunner({ authenticationFails: true });
  const scripts = [];
  let answer = "/Users/you/code/app/\n";
  const f = await kspFixture(t, { runner, ghPath: GH, chooser: async (script, args) => { scripts.push({ script, args }); return answer; } });
  const signedOut = await f.call("project.github_check", { directory: "/tmp", repository: "product", create: true });
  assertWire("project.github_check", signedOut);
  assert.deepEqual(signedOut, { error: { code: "sign_in_required", message: "GitHub sign-in required. Run gh auth login --hostname github.com, then check again." } });
  const folder = await f.call("project.choose_path", { kind: "folder", prompt: "Choose a working folder" });
  assertWire("project.choose_path", folder);
  assert.deepEqual(folder, { paths: ["/Users/you/code/app"] });
  assert.deepEqual(scripts[0], { script: [...CHOOSE_SCRIPTS.folder], args: ["Choose a working folder"] });
  answer = "/a/PRD.md\n/b/notes.txt\n";
  assert.deepEqual(await f.call("project.choose_path", { kind: "documents", prompt: "Add documents" }), { paths: ["/a/PRD.md", "/b/notes.txt"] });
  answer = null;
  assert.deepEqual(await f.call("project.choose_path", { kind: "folder", prompt: "Choose a parent folder" }), { paths: [] });
});

test("placement in a wizard project's checkout mints <PREFIX>-NNN from the stored prefix, not the name", { timeout: 60_000 }, async (t) => {
  const f = await kspFixture(t);
  const tmp = scratch("kairos-wizard-placement-");
  t.after(() => tmp.cleanup());
  const repo = makeRepo(tmp.dir, "wizard").primary;
  const done = await f.call("project.setup", { command_id: uuidv7(), draft: draft({ name: "Kairos wizard", task_prefix: "wiz", folder_mode: "existing", folder_path: repo, repository_path: repo }) });
  assert.ok(done.repository_id);
  mkdirSync(join(tmp.dir, "support"), { mode: 0o700 });
  const placement = createPlacementService(f.store.storage, { support: join(tmp.dir, "support"), gitPath: GIT, env: process.env });
  const placed = (await placement.resolve({ command_id: uuidv7(), cwd: repo, prompt: "Fix the login redirect", task: null, provider_session_id: null, create: true }, "cli")).record;
  assert.equal(`${placed.status}/${placed.reason}`, "placed/created-task");
  assert.equal(placed.task_key, "WIZ-001");
  assert.equal(placed.task_prefix, "WIZ");
  const keyless = await f.call("task.create", { command_id: uuidv7(), project_id: done.project_id, title: "Next" });
  assert.equal(keyless.key, "WIZ-002");
});

test("project.validate runs Focus Queue's step 1 folder checks and the full pre-Review validation", { timeout: 60_000 }, async (t) => {
  const f = await kspFixture(t);
  const parent = temporaryRoot(t);
  mkdirSync(join(parent, "Taken"));
  const folder = await refusal(f.call("project.validate", { scope: "folder", draft: draft({ folder_path: parent, new_folder_name: "Taken" }) }));
  assert.deepEqual([folder.code, folder.message], ["E_INVALID_ARGUMENT", "A folder or file named Taken already exists here. Choose another name or uncheck Create new folder."]);
  const ok = await f.call("project.validate", { scope: "folder", draft: draft({ folder_path: parent, new_folder_name: "Free" }) });
  assertWire("project.validate", ok);
  assert.deepEqual(ok, { ok: true });
  assert.equal(existsSync(join(parent, "Free")), false);
  // scope all: the purpose, then the documents, as validate orders them; nothing is written.
  const purpose = await refusal(f.call("project.validate", { scope: "all", draft: draft({ folder_path: parent, new_folder_name: "Free", purpose: "  " }) }));
  assert.equal(purpose.message, "Describe the project's purpose before continuing.");
  writeFileSync(join(parent, "image.png"), "png");
  const document = await refusal(f.call("project.validate", { scope: "all", draft: draft({ folder_path: parent, new_folder_name: "Free", documents: [join(parent, "image.png")] }) }));
  assert.equal(document.message, "Choose a Markdown, text, or PDF document smaller than 10 MB: image.png");
  assert.deepEqual(readdirSync(parent).sort(), ["Taken", "image.png"]);
  assert.equal(existsSync(join(f.support, "projects")), false);
});

test("a launchd kairosd finds gh outside its PATH: KAIROS_GH, then ~/.local/bin and the system folders, then PATH", (t) => {
  const root = temporaryRoot(t);
  const place = (dir) => { mkdirSync(dir, { recursive: true }); const gh = join(dir, "gh"); writeFileSync(gh, "#!/bin/sh\n"); chmodSync(gh, 0o755); return gh; };
  const brew = place(join(root, "homebrew", "bin"));
  const launchd = { HOME: join(root, "home"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
  assert.equal(locateGh(launchd, [join(root, "homebrew", "bin")]), brew, "the system folders hold Homebrew's gh");
  const local = place(join(root, "home", ".local", "bin"));
  assert.equal(locateGh(launchd, [join(root, "homebrew", "bin")]), local, "~/.local/bin comes first, as for provider CLIs");
  const onPath = place(join(root, "path"));
  assert.equal(locateGh({ HOME: join(root, "nohome"), PATH: join(root, "path") }, []), onPath);
  assert.equal(locateGh({ ...launchd, KAIROS_GH: brew }, []), brew, "KAIROS_GH wins");
  assert.equal(locateGh({ ...launchd, KAIROS_GH: "gh" }, []), null, "a relative KAIROS_GH is refused");
  assert.equal(locateGh({ HOME: join(root, "nohome"), PATH: "/nonexistent" }, []), null);
});
