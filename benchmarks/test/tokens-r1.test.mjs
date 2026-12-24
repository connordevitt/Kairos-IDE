// R1 token-usage harness (outline 4.3, M11 section 7.1, M11-C6): runs on the committed fixtures,
// validates against result.v1, and checks every fixture's estimated and provider-reported fields.
// Timing is not evidence here; the committed result comes from a night run through heavy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateResult } from "../result-schema/validate.mjs";
import {
  FIXTURE_DIR,
  SUITE,
  X_TOKENS_TARGET,
  cacheHitRate,
  committedResultPath,
  launchesFromRows,
  loadFixtureIndex,
  parseArgs,
  r1FixtureDigest,
  runR1,
} from "../tokens/r1.mjs";

const R1 = fileURLToPath(new URL("../tokens/r1.mjs", import.meta.url));
const NODE = process.execPath;
let result;
const temps = [];
before(async () => {
  result = await runR1({ repeats: 2 });
});
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const find = (name, labels) => result.measurements.filter((m) => m.name === name && Object.entries(labels).every(([k, v]) => m.labels?.[k] === v));
const one = (name, labels) => {
  const found = find(name, labels);
  assert.equal(found.length, 1, `${name} ${JSON.stringify(labels)}: ${found.length} measurements`);
  return found[0];
};

test("the result is a valid result.v1 for suite token-usage, with commit, platform and variance", () => {
  assert.deepEqual(validateResult(result), { valid: true, errors: [] });
  assert.equal(result.suite, SUITE);
  assert.match(result.commit, /^[0-9a-f]{40}$/);
  assert.equal(result.platform.lane, "local");
  assert.equal(result.fixtureDigest, r1FixtureDigest());
  assert.deepEqual(result.variance, { method: "none", sampleCount: 2, value: null });
  assert.match(result.labels.varianceBasis, /deterministic/);
  assert.equal(result.labels.source, "fixture");
  assert.equal(result.labels.xTokensTarget, "800");
  assert.equal(X_TOKENS_TARGET, 800, "B1's provisional X is the master plan's 800");
  assert.equal(result.labels.estimateMethod, "chars/4");
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 1024 * 1024);
});

test("KAI-009 launch scenarios: Kairos's per-launch injected context, estimated", () => {
  for (const scenario of ["empty", "typical", "saturated"]) {
    const tokens = one("launch.injectedTokens", { fixture: `launch-${scenario}` });
    const chars = one("launch.injectedCharacters", { fixture: `launch-${scenario}` });
    assert.equal(tokens.unit, "tokens-estimate");
    assert.equal(tokens.labels.estimateMethod, "chars/4");
    assert.equal(tokens.samples.length, chars.samples.length);
    tokens.samples.forEach((t, i) => assert.equal(t, Math.floor((chars.samples[i] + 2) / 4)));
  }
  assert.ok(one("launch.injectedTokens", { fixture: "launch-empty" }).samples.every((t) => t === 0));
  const saturated = one("launch.injectedTokens", { fixture: "launch-saturated" }).samples;
  assert.ok(saturated.every((t) => t < X_TOKENS_TARGET), "the selector's cap H = X - 1 holds on saturated scopes");
});

test("every transcript fixture has provider-reported counts, cache hit rate, and its launch's estimate", () => {
  const index = loadFixtureIndex();
  assert.ok(index.transcripts.length >= 2);
  for (const f of index.transcripts) {
    const labels = { fixture: f.fixture, source: "fixture" };
    for (const name of ["transcript.firstContextTokens", "transcript.peakContextTokens", "transcript.total.uncachedInputTokens", "transcript.total.cacheReadTokens", "transcript.total.cacheWriteTokens", "transcript.total.outputTokens"]) {
      const m = one(name, labels);
      assert.equal(m.unit, "tokens-reported");
      assert.equal(m.labels.provider, f.provider);
    }
    const turns = one("transcript.turns", labels).samples[0];
    const ctx = one("transcript.turn.contextTokens", labels).samples;
    assert.equal(ctx.length, turns);
    assert.equal(one("transcript.firstContextTokens", labels).samples[0], ctx[0]);
    const total = ["uncachedInput", "cacheRead", "cacheWrite"].map((k) => one(`transcript.total.${k}Tokens`, labels).samples[0]);
    const rate = one("transcript.cacheHitRate", labels);
    assert.equal(rate.samples[0], cacheHitRate({ uncached_input: total[0], cache_read: total[1], cache_write: total[2], output: 0 }));
    assert.equal(rate.labels.formula, "cache_read/(uncached_input+cache_read+cache_write)");
    const provided = one("launch.kairosProvidedTokens", labels);
    assert.equal(provided.unit, "tokens-estimate");
    assert.equal(provided.samples[0], Math.floor((f.launch.prompt_characters + 2) / 4));
    assert.equal(one("launch.firstContextTokens", labels).samples[0], ctx[0]);
    assert.equal(one("launch.kairosShareOfFirstContext", labels).samples[0], provided.samples[0] / ctx[0]);
  }
  // Claude fixture: a repeated message ID and a <synthetic> record are not turns; subagent turns count apart.
  assert.equal(one("transcript.turns", { fixture: "claude-launch" }).samples[0], 5);
  assert.equal(one("transcript.subagentTurns", { fixture: "claude-launch" }).samples[0], 2);
  // Codex fixture: repeated token_count records are one turn each; cached input is split out.
  assert.equal(one("transcript.turns", { fixture: "codex-launch" }).samples[0], 4);
  assert.deepEqual(one("transcript.turn.uncachedInputTokens", { fixture: "codex-launch" }).samples, [15200, 724, 784, 1044]);
});

test("R1 fixtures are counts only: no record holds text", () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith(".jsonl") ? [join(dir, e.name)] : []));
  const files = walk(FIXTURE_DIR);
  assert.equal(files.length, 3);
  const keys = new Set();
  const collect = (v) => {
    if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        keys.add(k);
        collect(x);
      }
    }
  };
  for (const file of files) for (const line of readFileSync(file, "utf8").split("\n").filter(Boolean)) collect(JSON.parse(line));
  for (const forbidden of ["content", "text", "input", "output", "base_instructions", "cwd", "command"]) assert.ok(!keys.has(forbidden), forbidden);
});

test("local-store mode joins launches to transcripts read-only and labels them local-store", async () => {
  const home = mkdtempSync(join(tmpdir(), "kairos-r1-home-"));
  temps.push(home);
  cpSync(join(FIXTURE_DIR, "claude", "projects"), join(home, ".claude", "projects"), { recursive: true });
  cpSync(join(FIXTURE_DIR, "codex", "sessions"), join(home, ".codex", "sessions"), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const store = join(home, "kairos.db");
  const db = new DatabaseSync(store);
  db.exec(`
    CREATE TABLE agents (id TEXT PRIMARY KEY, provider TEXT, provider_session_id TEXT);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, agent_id TEXT, runtime_id TEXT);
    CREATE TABLE events (seq INTEGER PRIMARY KEY, type TEXT, payload_json TEXT);
    CREATE TABLE usage_events (id TEXT, revision INTEGER, ts INTEGER, component TEXT, run_id TEXT, characters INTEGER,
      actual_input_tokens INTEGER, actual_output_tokens INTEGER, actual_total_tokens INTEGER, cached_input_tokens INTEGER);
    INSERT INTO agents VALUES ('a1', 'claude', '5F2C1A9E-8B47-4D3A-9E61-0C7B2D4F8A13'), ('a2', 'codex', NULL);
    INSERT INTO sessions VALUES ('s1', 'a1', 'run-2'), ('s2', 'a2', 'run-3');
    INSERT INTO events (type, payload_json) VALUES ('runtime.started', '{"runtime_id":"run-1","agent_id":"a1"}');
  `);
  const now = Date.now();
  const insert = db.prepare("INSERT INTO usage_events VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)");
  insert.run("e1", 1, now - 5000, "agent_launch", "run-1", 3120);
  insert.run("e2", 1, now - 5000, "scoped_context", "run-1", 3000);
  insert.run("e2", 2, now - 5000, "scoped_context", "run-1", 3120);
  insert.run("e3", 1, now - 1000, "agent_launch", "run-2", 400); // a resume of the same provider session
  insert.run("e4", 1, now - 900, "agent_launch", "run-3", 80); // no provider session bound
  db.close();
  // The transcript fixtures are dated 2026-11-20: a fixed 30-day window stopped reaching them on 2026-12-20.
  const sinceDays = Math.ceil((now - Date.parse("2026-11-20T00:00:00Z")) / 86_400_000) + 1;
  const local = await runR1({ repeats: 2, store, transcripts: home, sinceDays });
  assert.deepEqual(validateResult(local), { valid: true, errors: [] });
  assert.equal(local.labels.source, "local-store");
  assert.equal(local.variance.method, "cv");
  assert.equal(local.variance.sampleCount, 2);
  const L = (name, labels = {}) => local.measurements.find((m) => m.name === name && m.labels.source === "local-store" && Object.entries(labels).every(([k, v]) => m.labels[k] === v));
  assert.deepEqual(L("local.launches").samples, [3]);
  assert.deepEqual(L("local.pairedLaunches").samples, [1], "only the session's first launch pairs with its first context");
  assert.deepEqual(L("launch.kairosProvidedTokens").samples, [780, 100, 20]);
  assert.deepEqual(L("launch.scopedContextTokens").samples, [780], "the latest revision counts");
  assert.deepEqual(L("launch.firstContextTokens").samples, [23806]);
  assert.equal(L("local.transcriptScanMs", { provider: "claude" }).samples.length, 2);
  assert.deepEqual(L("transcript.firstContextTokens", { provider: "codex" }).samples, [15200]);
  assert.deepEqual(L("reconcile.sessions", { kind: "estimates_only" }).samples, [1]);
  assert.deepEqual(L("reconcile.sessions", { kind: "transcript_only" }).samples, [1]);
  assert.ok(!JSON.stringify(local).includes("5f2c1a9e"), "no provider session ID enters the result");
});

test("launch rows group per run", () => {
  assert.deepEqual(
    launchesFromRows([
      { run_id: "r", component: "agent_launch", characters: 8, ts: 1, provider: "claude", provider_session_id: "x" },
      { run_id: "r", component: "scoped_context", characters: 4, ts: 1, provider: "claude", provider_session_id: "x" },
    ]),
    [{ ts: 1, provider: "claude", provider_session_id: "x", prompt_characters: 8, scoped_context_characters: 4 }],
  );
});

test("CLI: arguments and the committed-result path convention", () => {
  assert.deepEqual(parseArgs([]), { out: null, lane: "local", repeats: 3, x: 800, store: null, transcripts: null, sinceDays: 30, commitResult: false });
  assert.throws(() => parseArgs(["--out", "a.json", "--commit-result"]), /exclusive/);
  assert.throws(() => parseArgs(["--bogus", "1"]), /unknown flag/);
  assert.throws(() => parseArgs(["--out"]), /needs a value/);
  const path = committedResultPath({ platform: { lane: "local" }, commit: "0123456789abcdef0123456789abcdef01234567" }, new Date(2026, 11, 2, 23, 5, 9));
  assert.match(path, /benchmarks\/results\/token-usage\/2026-12-02-local-0123456(-230509)?\.json$/);
});

test("CLI: prints a valid result to stdout by default", () => {
  const out = execFileSync(NODE, [R1, "--repeats", "1", "--lane", "ci-test"], { encoding: "utf8", timeout: 120_000 });
  const parsed = JSON.parse(out);
  assert.deepEqual(validateResult(parsed), { valid: true, errors: [] });
  assert.equal(parsed.platform.lane, "ci-test");
});
