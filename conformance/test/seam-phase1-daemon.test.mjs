// KAI-046 check 3: seam contract tests where context (outline 1.4, M6) and providers
// (outline 1.6, M8) meet the daemon, before the launch pipeline (1.7) depends on them.
// Three seams, each exercised end to end against the real storage schema, opened the
// way the daemon opens it (@kairos/storage's writer path applies migrations 0001 to
// 0003 with its writer pragmas; no test opens SQLite directly, M5-C9):
//
//   A. Observation row shape: a provider adapter's `normalizeHook` Observation must
//      survive @kairos/domain's `observationRow`/`observationFromRow` and the
//      `observations` table (0003) unchanged, with its FK and append-only rule.
//   B. Context path resolution: @kairos/context's layout paths must stay inside the
//      daemon's support root, classify back to themselves, and fit the `context_files`
//      table's CHECK vocabularies (0002).
//   C. Adapter manifest: every shipped manifest entry must be evidence-clean, select
//      by version range, fall back to a fully unknown entry outside every range, and
//      derive a status policy the daemon's status engine can run as is.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertId, classifyPath, ensureLayout, evidenceDirectory, expectedEntries } from "@kairos/context";
import { STATUS_SOURCES, isRuntimeState, isStatusSource, makeObservation, observationFromRow, observationRow } from "@kairos/domain";
import {
  claudeAdapter,
  codexAdapter,
  copilotAdapter,
  gatedValue,
  antigravityAdapter, geminiAdapter,
  openrouterAdapter, grokAdapter, opencodeAdapter, cursorAdapter,
  genericAdapter,
  kimiAdapter,
  heuristicObservation,
  hookPolicy,
  loadManifest,
  manifestProblems,
  selectEntry,
  statusPolicyFor,
  stateMapFor,
  unknownEntry,
} from "@kairos/providers";
import { openWriterDatabase } from "@kairos/storage";

const kairosdPaths = await import(new URL("../../services/kairosd/dist/paths.js", import.meta.url).href);

const FIXTURES = fileURLToPath(new URL("../../packages/providers/test/fixtures/codex-hook-payloads.json", import.meta.url));
const HOOKS = JSON.parse(readFileSync(FIXTURES, "utf8"));

const NOW = 1_794_880_000_000;
const ID = {
  project: "0193a0c0-0000-7000-8000-000000000001",
  task: "0193a0c0-0000-7000-8000-000000000002",
  agent: "0193a0c0-0000-7000-8000-000000000003",
  missingAgent: "0193a0c0-0000-7000-8000-0000000000ff",
};

/**
 * The daemon's real schema, opened the way the daemon opens it: the storage package's
 * writer path applies every shipped migration with its writer pragmas (foreign_keys ON,
 * trusted_schema OFF). Tests never open SQLite directly (M5-C9, one logical writer).
 */
async function opened(t) {
  const support = mkdtempSync(join(tmpdir(), "kairos-seam-db-"));
  const { db } = await openWriterDatabase({
    supportDir: support,
    lock: { path: join(support, "run", "kairosd.lock"), acquiredAt: Date.now() },
    appVersion: "0.0.0-seam",
  });
  t.after(() => {
    db.close();
    rmSync(support, { recursive: true, force: true });
  });
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(ID.project, "Kairos", NOW);
  db.prepare("INSERT INTO tasks (id, project_id, key, title, status, order_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    ID.task,
    ID.project,
    "KAI-046",
    "seam QA",
    "in-progress",
    "a",
    NOW,
    NOW,
  );
  db.prepare("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(ID.agent, ID.task, "codex", NOW, NOW);
  return db;
}

const OBS_COLUMNS = ["agent_id", "expires_at", "id", "observed_at", "payload_json", "source"];
const insertObservation = (db, row) =>
  db.prepare("INSERT INTO observations (id, agent_id, source, observed_at, expires_at, payload_json) VALUES (@id, @agent_id, @source, @observed_at, @expires_at, @payload_json)").run(row);

const manifestEntries = loadManifest();
const codexEntry = manifestEntries.find((e) => e.provider === "codex");
const BINDING = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, received_at: NOW, provider_session_id: HOOKS.thread_id };

// ---------------------------------------------------------------- A. observation row shape

test("A1: every Codex hook fixture observation survives row -> SQL -> observation unchanged", async (t) => {
  const db = await opened(t);
  let converted = 0;
  for (const raw of HOOKS.events) {
    const obs = codexAdapter.normalizeHook(raw, codexEntry, BINDING);
    assert.ok(!("rejected" in obs), `fixture ${raw.hook_event_name} was rejected: ${JSON.stringify(obs)}`);
    converted += 1;
    const id = `0193a0c0-0000-7000-8000-${String(converted).padStart(12, "0")}`;
    const row = observationRow(id, ID.agent, obs);
    assert.deepEqual(Object.keys(row).sort(), OBS_COLUMNS, "the row carries exactly the 0003 columns");
    insertObservation(db, row);
    const stored = db.prepare("SELECT * FROM observations WHERE id = ?").get(id);
    assert.deepEqual(observationFromRow(stored), { ...obs, observation_id: id }, `round trip changed ${raw.hook_event_name}`);
  }
  assert.equal(converted, HOOKS.events.length, "every fixture event produced an observation");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM observations").get().n, HOOKS.events.length);
});

test("A2: the table enforces what 1.7 relies on: FK to agents, valid JSON, append-only", async (t) => {
  const db = await opened(t);
  const obs = makeObservation({ session_id: BINDING.session_id, runtime_epoch: 1, source: "process", channel: "pty:exit", observed_at: NOW, state: "exited" });
  const base = observationRow("0193a0c0-0000-7000-8000-0000000000b1", ID.agent, obs);
  assert.throws(() => insertObservation(db, { ...base, agent_id: ID.missingAgent }), /FOREIGN KEY/i, "an observation for an unknown agent must be refused");
  assert.throws(() => insertObservation(db, { ...base, payload_json: "not json" }), /CHECK/i, "an invalid payload must be refused");
  insertObservation(db, base);
  assert.throws(
    () => db.prepare("UPDATE observations SET source = ? WHERE id = ?").run("hook", base.id),
    /append-only/,
    "corrections must append, never update (M8 section 3.1)",
  );
  assert.equal(db.prepare("SELECT json_valid(payload_json) AS ok FROM observations WHERE id = ?").get(base.id).ok, 1);
});

test("A3: every observation source an adapter can emit is storable, including an unmapped provider state", async (t) => {
  const db = await opened(t);
  const sources = [
    makeObservation({ session_id: BINDING.session_id, runtime_epoch: 1, source: "hook", channel: "codex:hook:Stop", observed_at: NOW, state: null, provider_state: "Stop", ends: "turn" }),
    makeObservation({ session_id: BINDING.session_id, runtime_epoch: 1, source: "transcript", channel: "codex:rollout", observed_at: NOW, state: "waiting_input", provider_state: "task_complete", ends: "turn" }),
    makeObservation({ session_id: BINDING.session_id, runtime_epoch: 1, source: "process", channel: "pty:exit", observed_at: NOW, state: "exited" }),
    heuristicObservation({ session_id: BINDING.session_id, runtime_epoch: 1 }, null, 42, NOW),
  ];
  assert.deepEqual(sources[3].source, "heuristic", "the generic adapter's liveness observation is heuristic");
  sources.forEach((obs, i) => {
    assert.ok(isStatusSource(obs.source));
    insertObservation(db, observationRow(`0193a0c0-0000-7000-8000-0000000000c${i}`, ID.agent, obs));
  });
  // No CHECK on source (0003 header): a fifth source from a future manifest amendment still stores.
  insertObservation(db, observationRow("0193a0c0-0000-7000-8000-0000000000c9", ID.agent, { ...sources[0], source: "structured_stream" }));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM observations").get().n, 5);
});

// ---------------------------------------------------------------- B. context path resolution

const LAYOUT_INPUT = {
  projects: [{ projectId: "kairos" }],
  tasks: [
    { taskId: "KAI-046", projectId: "kairos", title: "Phase 1 seam and gate QA" },
    { taskId: "KAI-047", projectId: "kairos", title: "Follow-up" },
  ],
};

test("B1: every expected layout entry classifies back to itself and fits the context_files schema", async (t) => {
  const db = await opened(t);
  const entries = expectedEntries(LAYOUT_INPUT);
  assert.ok(entries.length > 0);
  const insert = db.prepare(
    "INSERT INTO context_files (path, scope, owner_id, kind, class, state, sha256, bytes, written_sha256, flags_json, first_seen_at, last_seen_at, changed_at) VALUES (@path, @scope, @owner_id, @kind, @class, 'present', NULL, NULL, NULL, '[]', @now, @now, @now)",
  );
  for (const item of entries) {
    assert.deepEqual(classifyPath(item.path), item, `classifyPath must invert the layout for ${item.path}`);
    insert.run({ path: item.path, scope: item.scope, owner_id: item.ownerId, kind: item.kind, class: item.class, now: NOW });
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM context_files").get().n, entries.length);
});

test("B2: layout ids are path segments, so unsafe ids are refused before any path is built", () => {
  for (const bad of ["../evil", "a/b", "", ".", "..", "a b", "é", "KAI-046/evidence"]) {
    assert.throws(() => assertId("task", bad), (error) => error.name === "LayoutError" && error.code === "E_BAD_ID", bad);
  }
  for (const bad of ["tasks/../secret/plan.md", "tasks//plan.md", "tasks/./plan.md", "/abs/plan.md"]) {
    assert.equal(classifyPath(bad), null, bad);
  }
  for (const id of ["KAI-046", "kairos", "task_1.2-alpha"]) {
    assertId("task", id);
  }
});

test("B3: ensureLayout on a support root creates only classified context files, inside the root, and never rewrites authored bytes", async (t) => {
  const support = mkdtempSync(join(tmpdir(), "kairos-seam-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const first = await ensureLayout(support, LAYOUT_INPUT);
  const root = resolve(support);
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(support);
  assert.ok(files.length > 0);
  for (const file of files) {
    assert.ok(resolve(file).startsWith(root + sep), `${file} escaped the support root`);
    const relative = resolve(file).slice(root.length + 1).split(sep).join(posix.sep);
    assert.ok(classifyPath(relative) !== null, `${relative} is not a context file the index would own`);
  }
  // Idempotence and authored-byte preservation: a person's edit survives a re-run.
  const dataFile = join(support, "tasks", "KAI-046", "data.md");
  writeFileSync(dataFile, "durable fact written by a person\n");
  const second = await ensureLayout(support, LAYOUT_INPUT);
  assert.deepEqual(second.created, [], "a second run creates nothing");
  assert.equal(readFileSync(dataFile, "utf8"), "durable fact written by a person\n");
  assert.deepEqual([...first.created].sort(), [...new Set(first.created)].sort(), "no duplicate creates");
});

test("B4: the daemon's support root composes with the context layout, and evidence dirs resolve under it", () => {
  for (const platform of ["darwin", "linux", "win32"]) {
    const support = kairosdPaths.defaultSupport(platform, {});
    assert.ok(resolve(support) === support || /^\\\\/.test(support), `${platform} support root must be absolute: ${support}`);
    const layout = kairosdPaths.layoutFor(support);
    assert.equal(layout.support, support, "the daemon keeps the same support root the context files live under");
    for (const item of expectedEntries(LAYOUT_INPUT)) {
      const absolute = resolve(support, ...item.path.split("/"));
      assert.ok(absolute.startsWith(resolve(support) + sep), `${item.path} escaped ${platform} support root`);
    }
    assert.ok(evidenceDirectory("KAI-046").startsWith("tasks/"), "evidence stays inside the task's folder");
  }
});

// ---------------------------------------------------------------- C. adapter manifest

test("C1: every shipped manifest entry is evidence-clean", () => {
  assert.ok(manifestEntries.length >= 2, "the shipped manifest must cover at least the full and generic adapters");
  for (const entry of manifestEntries) {
    assert.deepEqual(manifestProblems(entry), [], `${entry.provider} ${entry.version_range}`);
    assert.notEqual(entry.reviewed.by_task, "", "a shipped entry names its review task");
  }
});

test("C2: each shipped adapter kind has a live adapter implementation with the full interface", () => {
  const implementations = { antigravity: antigravityAdapter, claude: claudeAdapter, codex: codexAdapter, copilot: copilotAdapter, cursor: cursorAdapter, gemini: geminiAdapter, generic: genericAdapter, grok: grokAdapter, kimi: kimiAdapter, opencode: opencodeAdapter, openrouter: openrouterAdapter };
  for (const entry of manifestEntries) {
    const adapter = implementations[entry.provider];
    assert.ok(adapter, `no adapter implementation for provider ${entry.provider}`);
    assert.equal(adapter.provider, entry.provider);
    for (const method of ["probe", "launchSpec", "resumeSpec", "normalizeHook"]) {
      assert.equal(typeof adapter[method], "function", `${entry.provider} adapter is missing ${method}`);
    }
    if (entry.adapter === "generic-pty") assert.equal(adapter, genericAdapter, "generic-pty entries run the generic adapter");
    if (entry.adapter === "full") assert.notEqual(adapter, genericAdapter, "a full entry never runs the generic adapter");
  }
});

test("C3: selection covers an in-range version and refuses an out-of-range one to a fully unknown entry", () => {
  const selected = selectEntry(manifestEntries, "codex", "0.165.0", "macos");
  assert.equal(selected, codexEntry, "the probed Codex version selects its reviewed entry");
  assert.equal(selectEntry(manifestEntries, "codex", "9.9.9", "macos"), null, "no entry covers 9.9.9");
  const unknown = unknownEntry("codex", "9.9.9", "macos");
  assert.equal(unknown.adapter, "generic-pty", "an unreviewed version runs generic behavior");
  assert.equal(gatedValue(unknown.launch.argv_template), null, "nothing unknown may gate a launch");
  assert.equal(gatedValue(unknown.launch.supported), null);
  assert.deepEqual(stateMapFor(unknown), {}, "no provider state maps without verified evidence");
  assert.equal(hookPolicy(unknown), "gated", "hooks stay gated until verified");
  const policy = statusPolicyFor(unknown);
  assert.equal(policy.sources.process.enabled, true, "the Kairos-owned process source always stays on");
  assert.equal(policy.sources.hook.enabled, false);
  assert.equal(policy.sources.transcript.enabled, false);
});

test("C4: the status policy and state map derived for the daemon use only the M8 source vocabulary", () => {
  for (const entry of [...manifestEntries, unknownEntry("codex", "9.9.9", "macos")]) {
    const policy = statusPolicyFor(entry);
    assert.deepEqual(Object.keys(policy.sources).sort(), [...STATUS_SOURCES].sort(), `${entry.provider}: exactly the four sources`);
    assert.equal(policy.sources.process.enabled, true, `${entry.provider}: the daemon always has its own liveness source`);
    for (const kind of STATUS_SOURCES) {
      assert.equal(typeof policy.sources[kind].expiry_seconds, "number", `${entry.provider}.${kind} needs an expiry for the engine`);
    }
    for (const [providerState, runtimeState] of Object.entries(stateMapFor(entry))) {
      assert.ok(isRuntimeState(runtimeState), `${entry.provider}: ${providerState} maps to a non-runtime state`);
    }
  }
});

test("C5: a probe result from the adapter carries a manifest entry the daemon can store and select again", async () => {
  const runner = async () => ({ code: 0, stdout: "codex-cli 0.165.0\n", stderr: "", timedOut: false });
  const probe = await codexAdapter.probe({ os: "macos", binary: "/opt/homebrew/bin/codex", run: runner });
  assert.equal(probe.matched, true);
  assert.equal(probe.version, "0.165.0");
  assert.deepEqual(manifestProblems(probe.entry), [], "the entry a probe hands to the daemon is evidence-clean");
  assert.deepEqual(selectEntry(manifestEntries, probe.entry.provider, probe.version, "macos"), probe.entry, "the daemon's manifest selects the same entry the probed adapter carries");
  const missed = await codexAdapter.probe({ os: "macos", binary: "/opt/homebrew/bin/codex", run: async () => ({ code: 0, stdout: "codex-cli 9.9.9\n", stderr: "", timedOut: false }) });
  assert.equal(missed.matched, false, "an uncovered version is reported, never guessed");
  assert.equal(missed.entry.adapter, "generic-pty");
});
