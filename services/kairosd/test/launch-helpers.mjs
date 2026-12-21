// Fixtures for the outline 1.7 launch suites (KAI-040): real storage workers with M8's and the
// launch handler modules on the shipped plus pending migrations, real Git in scratch repositories
// (packages/git's helpers), and a scripted PTY host that records every pty.spawn it receives.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOMAIN_HANDLER_MODULE } from "@kairos/domain";
import { RepoMutex } from "@kairos/git";
import { genericAdapter } from "@kairos/providers";
import { openStorage, uuidv7 } from "@kairos/storage";
import { LaunchPipeline } from "../dist/launch/pipeline.js";
import { LAUNCH_HANDLER_MODULE, adapterBinding } from "../dist/launch/runtime.js";
import { RuntimeTokenCache } from "../dist/launch/tokens.js";
import { MACHINE, TEST_MODULE, meta } from "./identity-helpers.mjs";
import { migrationsWithPending } from "./migrations-pending.mjs";
import { makeRepo, scratch, testGit } from "../../../packages/git/test/helpers.mjs";

export { makeRepo, scratch, testGit, migrationsWithPending };

/** Storage with M8's, the test, and the launch handler modules; `close` removes everything. */
export async function openLaunchStore() {
  const migrations = migrationsWithPending();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "kairos-launch-"));
  const storage = await openStorage({
    supportDir: dir,
    lock: { path: join(dir, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "test",
    handlerModules: [DOMAIN_HANDLER_MODULE, TEST_MODULE, LAUNCH_HANDLER_MODULE],
    migrationsDir: migrations.dir,
  });
  return {
    storage,
    dir,
    async run(name, args, extra = {}) {
      return (await storage.command(name, args, meta(name, args, extra))).result;
    },
    async apply(name, args) {
      return (await storage.apply(name, args)).result;
    },
    query: (name, params = {}) => storage.query(name, params),
    all: (sql, ...params) => storage.query("test.all", { sql, params }),
    sql: (sql, ...params) => storage.apply("test.sql", { sql, params }),
    async close() {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
      migrations.cleanup();
    },
  };
}

/** A project whose one repository is the scratch repository `repo`, and one open task. */
export async function seedRepo(store, repo, { repositories = [repo] } = {}) {
  const project = await store.run("project.create", { name: "Launch fixture" });
  const ids = [];
  for (const r of repositories) {
    const added = await store.run("project.add_repository", { project_id: project.project_id, repository: { machine_id: MACHINE, common_dir: r.commonDir, primary_path: r.primary } });
    ids.push(added.repository_id);
  }
  const task = await store.run("task.create", { project_id: project.project_id, title: "Launch fixture task" });
  return { project_id: project.project_id, repository_id: ids[0], repository_ids: ids, task_id: task.task_id, task };
}

const lost = { ok: false, error: { code: "E_HOST_LOST", message: "the host did not answer in time", retryable: true, details: { transport: true } } };

/**
 * A PTY host. `answer(body, n)` scripts the n-th pty.spawn (default: running). `landed` decides
 * whether a spawn whose answer is lost still runs on the host. `spawns` records every request.
 */
export function fakeHost({ answer = null, landed = true } = {}) {
  const spawns = [];
  const running = new Map();
  const host = {
    spawns,
    running,
    reachable: true,
    port: {
      async spawn(body) {
        spawns.push(body);
        const res = answer === null ? { ok: true, body: { state: "running" } } : await answer(body, spawns.length);
        const k = `${body.session_id}/${body.runtime_epoch}`;
        if (res === "lost") {
          if (landed) running.set(k, { session_id: body.session_id, runtime_epoch: body.runtime_epoch, state: "running", lease_gen: 1, exit: null });
          return lost;
        }
        if (res.ok) running.set(k, { session_id: body.session_id, runtime_epoch: body.runtime_epoch, state: res.body.state, lease_gen: 1, exit: null });
        return res;
      },
      async list() {
        return [...running.values()];
      },
    },
  };
  return host;
}

/** A pipeline over `store` with real Git; `host` null means no PTY host can be reached. */
export function makePipeline(store, { host, waitMs = 30_000, context, providers, lifecycle, permissionDefault, baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME, TERM: "xterm-256color" }, installId = "install-test", tokens = new RuntimeTokenCache(), runtimesDir, git = testGit(), newId = uuidv7, maxAgents, computerName, nodeAliases } = {}) {
  const traces = [];
  const bindings = providers ?? { generic: adapterBinding(genericAdapter) };
  const pipeline = new LaunchPipeline({
    storage: store.storage,
    git,
    mutex: new RepoMutex(),
    host: async ({ start }) => {
      if (host === null || !host.reachable) throw new Error(start ? "no PTY host could be started" : "no PTY host is attached");
      return host.port;
    },
    newId,
    provider: (name) => bindings[name] ?? null,
    ...(context === undefined ? {} : { context }),
    ...(lifecycle === undefined ? {} : { lifecycle }),
    ...(permissionDefault === undefined ? {} : { permissionDefault }),
    ...(maxAgents === undefined ? {} : { maxAgents }),
    ...(computerName === undefined ? {} : { computerName }),
    ...(nodeAliases === undefined ? {} : { nodeAliases }),
    tokens,
    installId,
    runtimesDir: runtimesDir ?? join(store.dir, "runtimes"),
    baseEnv,
    trace: (event, fields) => traces.push({ event, ...fields }),
    waitMs,
  });
  return { pipeline, tokens, traces };
}

let counter = 0;
/** A Phase 1 session.create body (M4 section 6.3). */
export function createBody(seeded, extra = {}) {
  counter += 1;
  return {
    command_id: uuidv7(),
    task_id: seeded.task_id,
    agent_id: null,
    provider: "generic",
    provider_options: { argv: ["/bin/sh", "-c", `echo launch ${counter}`] },
    cols: 80,
    rows: 24,
    ...extra,
  };
}

/** Rejects with the KSP code the pipeline answered with. */
export async function kspCode(promise) {
  try {
    await promise;
  } catch (error) {
    return error.error?.code ?? `not a KspFailure: ${error.message}`;
  }
  return "resolved";
}
