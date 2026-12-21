// KAI-173: provider usage limits (usage.limits). The parsers read the shapes Claude's OAuth usage
// endpoint, Codex's rollout `rate_limits`, and Kimi Code's /usages answer (recorded 2026-12-07, with
// no credentials); the sources never send an expired token and never leak one into a note; the
// monitor shares readings and keeps the last good one, stale, after a failure; and one round trip
// through a strict in-process kairosd validates the response against the schema.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import {
  UsageLimitsMonitor, agyRunner, antigravitySource, parseAntigravityUsage, claudeSource, codexSource, copilotSource, kimiBaseUrl, kimiSource, lastCodexRateLimits, parseCopilotUsage,
  CODEX_INCOMPLETE_NOTE, CODEX_MAX_FILES_READ, codexFileReading, lastCodexRateLimits as lastReading, newestCodexReading, parseClaudeUsage, parseCodexRateLimits, parseKimiUsage, resetNote, resetSince, rolloutsByMtime,
} from "../dist/usage-limits.js";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";

const CLAUDE_BODY = {
  five_hour: { utilization: 25.0, utilization_precise: 24.6, resets_at: "2026-12-08T04:20:00.175790+00:00" },
  seven_day: { utilization: 17.0, resets_at: "2026-12-14T17:00:00.175815+00:00" },
  seven_day_opus: null,
  extra_usage: { is_enabled: false },
};
const CODEX_LINE = JSON.stringify({ timestamp: "2026-12-07T21:48:02.926Z", type: "event_msg", payload: { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 15.0, window_minutes: 10080, resets_at: 1796936350 }, secondary: null, plan_type: "prolite" } } });

test("parsers read each provider's own shape", () => {
  assert.deepEqual(parseClaudeUsage(CLAUDE_BODY), [
    { window: "five_hour", used_percent: 24.6, resets_at: "2026-12-08T04:20:00.175Z" },
    { window: "weekly", used_percent: 17, resets_at: "2026-12-14T17:00:00.175Z" },
  ]);
  assert.equal(parseClaudeUsage({ five_hour: null }), null);
  assert.deepEqual(parseKimiUsage({ usages: { limit_5h: { used_ratio: "0.42", reset_time: "2026-12-08T03:00:00Z" }, limit_7d: { used_ratio: 0.1 } } }), [
    { window: "five_hour", used_percent: 42, resets_at: "2026-12-08T03:00:00.000Z" },
    { window: "weekly", used_percent: 10, resets_at: null },
  ]);
  assert.equal(parseKimiUsage({}), null);
  // KAI-203: Kimi's /usages as of 2026-12-14 has no limit_7d; the month's total is the monthly window.
  assert.deepEqual(parseKimiUsage({ usages: { limit_5h: { used_ratio: 0.12, reset_time: "2026-12-14T21:00:00Z" }, limit_month_total: { used_ratio: 0.315, reset_time: "2027-01-01T00:00:00Z" }, limit_month_code: { used_ratio: 0.9 } } }), [
    { window: "five_hour", used_percent: 12, resets_at: "2026-12-14T21:00:00.000Z" },
    { window: "monthly", used_percent: 31.5, resets_at: "2027-01-01T00:00:00.000Z" },
  ]);
  assert.deepEqual(parseCodexRateLimits({ primary: { used_percent: 61, window_minutes: 300, resets_at: 1796936350 }, secondary: { used_percent: 15, window_minutes: 10080, resets_at: 1796936350 } }).map((w) => [w.window, w.used_percent]),
    [["five_hour", 61], ["weekly", 15]]);
  assert.deepEqual(parseCodexRateLimits({ primary: { used_percent: 140, window_minutes: 10080 } }), [{ window: "weekly", used_percent: 100, resets_at: null }], "clamped to 100");
  assert.equal(parseCodexRateLimits({ primary: { used_percent: 5, window_minutes: 60 } }), null, "an unknown window is not shown as 5-hour or weekly");
});

const COPILOT_BODY = { copilot_plan: "individual_max", quota_reset_date: "2027-01-01", quota_reset_date_utc: "2027-01-01T00:00:00.000Z", quota_snapshots: { chat: { unlimited: true, percent_remaining: 100 }, premium_interactions: { percent_remaining: 58.5, unlimited: false, entitlement: 20000, remaining: 11704 } } };

test("KAI-203: Copilot's premium requests are its monthly window; an unlimited quota is no limit", () => {
  assert.deepEqual(parseCopilotUsage(COPILOT_BODY), [{ window: "monthly", used_percent: 41.5, resets_at: "2027-01-01T00:00:00.000Z" }]);
  const { quota_reset_date_utc: _, ...dateOnly } = COPILOT_BODY;
  assert.equal(parseCopilotUsage(dateOnly)[0].resets_at, "2027-01-01T00:00:00.000Z", "the date alone is midnight UTC");
  assert.equal(parseCopilotUsage({ ...COPILOT_BODY, quota_snapshots: { premium_interactions: { unlimited: true, percent_remaining: 100 } } }), null);
  assert.equal(parseCopilotUsage({ quota_snapshots: {} }), null);
});

test("KAI-203: Copilot is listed only when installed and gh is signed in; gh's output never reaches a note", async () => {
  const calls = [];
  let now = 0;
  const run = (answers) => async (args) => { calls.push(args.join(" ")); return answers(args); };
  const ok = (stdout) => ({ code: 0, stdout, stderr: "", timedOut: false });
  assert.equal(await copilotSource({ installed: async () => false, gh: run(() => ok("")) }).enabled(), false);
  assert.equal(calls.length, 0, "not installed: gh is not run");
  let probes = 0;
  const absent = copilotSource({ installed: async () => { probes += 1; return false; }, now: () => now, gh: run(() => ok("")) });
  await absent.enabled();
  await absent.enabled();
  assert.equal(probes, 1, "the install check is reused, not run on every read");
  assert.equal(await copilotSource({ installed: async () => true, gh: async () => null }).enabled(), false, "no gh: not listed");
  const out = copilotSource({ installed: async () => true, now: () => now, gh: run(() => ({ code: 1, stdout: "", stderr: "not logged in", timedOut: false })) });
  assert.equal(await out.enabled(), false);
  assert.equal(await out.enabled(), false);
  assert.equal(calls.length, 1, "the sign-in answer is reused");
  now = 61_000;
  await out.enabled();
  assert.equal(calls.length, 2, "a signed-out answer is rechecked after a minute");

  const src = copilotSource({ installed: async () => true, now: () => Date.parse("2026-12-14T18:40:18Z"), gh: run((args) => ok(args[0] === "api" ? JSON.stringify(COPILOT_BODY) : "Logged in to github.com account SECRET-LOGIN")) });
  assert.equal(await src.enabled(), true);
  const r = await src.read();
  assert.deepEqual(r, { ok: true, windows: [{ window: "monthly", used_percent: 41.5, resets_at: "2027-01-01T00:00:00.000Z" }], observed_at: "2026-12-14T18:40:18.000Z" });
  assert.equal(calls.at(-1), "api /copilot_internal/user");
  for (const [answer, pattern, backoff] of [
    [{ code: 4, stdout: "", stderr: "gho_SECRET", timedOut: false }, /not signed in/, false],
    [{ code: 1, stdout: "", stderr: "HTTP 404 gho_SECRET", timedOut: false }, /no Copilot plan/, false],
    [{ code: 1, stdout: "", stderr: "HTTP 429 gho_SECRET", timedOut: false }, /rate limited/, true],
    [{ code: null, stdout: "", stderr: "", timedOut: true }, /timed out/, false],
    [ok("gho_SECRET not json"), /not JSON/, false],
  ]) {
    const f = await copilotSource({ installed: async () => true, gh: async () => answer }).read();
    assert.equal(f.ok, false);
    assert.match(f.note, pattern);
    assert.equal(f.backoffMs !== undefined, backoff);
    assert.doesNotMatch(f.note, /SECRET/);
  }
});

// The fields of agy 1.5.30's own JSON types; the values and window spellings are synthetic, because no
// signed-in answer has been recorded yet.
const AGY_BODY = { groups: [
  { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", name: "Weekly limit", window: "weekly", remaining_fraction: 0.01 }] },
  { name: "Gemini models", buckets: [
    { id: "gemini-weekly", name: "Weekly limit", window: "weekly", remaining_fraction: 0.9378, reset_time: "2026-12-21T07:50:32Z" },
    { id: "gemini-5h", name: "Five-hour limit", window: "5h", remaining_fraction: 0, reset_time: "2026-12-15T23:00:00Z" },
  ] },
] };
const AGY_WINDOWS = [
  { window: "five_hour", used_percent: 100, resets_at: "2026-12-15T23:00:00.000Z" },
  { window: "weekly", used_percent: 6.2, resets_at: "2026-12-21T07:50:32.000Z" },
];

test("KAI-203: Antigravity's Gemini model limits are read; another group's never stand in for them", () => {
  assert.deepEqual(parseAntigravityUsage(AGY_BODY), AGY_WINDOWS);
  assert.deepEqual(parseAntigravityUsage({ status: "SUCCESS", response: JSON.stringify(AGY_BODY), usage: {} }), AGY_WINDOWS, "inside agy's result envelope, as text");
  assert.deepEqual(parseAntigravityUsage({ status: "SUCCESS", response: "", structured_output: AGY_BODY }), AGY_WINDOWS, "or as an object");
  assert.equal(parseAntigravityUsage({ groups: [AGY_BODY.groups[0]] }), null);
  const one = (bucket) => parseAntigravityUsage({ groups: [{ name: "Gemini models", buckets: [bucket] }] });
  assert.equal(one({ name: "x", window: "fortnight", remaining_fraction: 0.5 }), null, "an unknown window is not shown as another");
  assert.equal(one({ name: "Weekly", disabled: true, remaining_fraction: 0.5 }), null);
  assert.equal(one({ name: "Weekly", remaining_amount: 12 }), null, "an amount alone has no percent");
  assert.equal(one({ name: "Five-hour limit", remaining_fraction: 0.5 })[0].window, "five_hour");
  for (const junk of [null, "text", 3, [], {}, { response: "not json" }]) assert.equal(parseAntigravityUsage(junk), null);
});

test("KAI-203: Antigravity is listed only while agy is signed in; its output never reaches a note", async () => {
  const calls = [];
  let now = Date.parse("2026-12-15T22:00:00Z");
  let status = 1;
  const answer = (code, stdout = "", stderr = "", timedOut = false) => ({ code, stdout, stderr, timedOut });
  const src = antigravitySource({ now: () => now, agy: async (args) => { calls.push(args.join(" ")); return args[0] === "login" ? answer(status, "Signed in as SECRET@example.com") : answer(0, JSON.stringify(AGY_BODY)); } });
  assert.equal(await src.enabled(), false);
  status = 0;
  assert.equal(await src.enabled(), false, "the answer is reused");
  now += 61_000;
  assert.equal(await src.enabled(), true, "a sign-in shows within about a minute");
  assert.deepEqual(calls, ["login --status", "login --status"]);
  assert.deepEqual(await src.read(), { ok: true, windows: AGY_WINDOWS, observed_at: "2026-12-15T22:01:01.000Z" });
  assert.equal(calls.at(-1), "usage --json", "never agy -p, which opens a sign-in");
  assert.equal(await antigravitySource({ agy: async () => null }).enabled(), false, "not installed: not listed");
  for (const [run, pattern] of [
    [answer(1, "", "Error: Please sign in to view account usage. SECRET"), /not signed in/],
    [answer(1, "", "SECRET"), /unreachable/],
    [answer(null, "", "", true), /timed out/],
    [answer(0, "SECRET"), /not JSON/],
    [answer(0, "{}"), /no Gemini limits/],
  ]) {
    const r = await antigravitySource({ agy: async () => run }).read();
    assert.equal(r.ok, false);
    assert.match(r.note, pattern);
    assert.doesNotMatch(r.note, /SECRET/);
  }
});

test("KAI-203: agy runs without a shell's API key, with no terminal, and reports its exit status", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kai203-agy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(await agyRunner({ HOME: home, PATH: "" }, [])(["usage"]), null, "not installed");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  const bin = join(home, ".local", "bin", "agy");
  writeFileSync(bin, "#!/bin/sh\ncat\necho \"$* key=$GEMINI_API_KEY adc=$AGY_ADC_AUTH update=$AGY_CLI_DISABLE_AUTO_UPDATE\"\nexit 3\n");
  chmodSync(bin, 0o700);
  const r = await agyRunner({ HOME: home, PATH: "/usr/bin:/bin", GEMINI_API_KEY: "k", AGY_ADC_AUTH: "true" }, [])(["usage", "--json"]);
  assert.deepEqual(r, { code: 3, stdout: "usage --json key= adc= update=true\n", stderr: "", timedOut: false });
  // KAI-191: without a desktop login agy reads its sign-in file, and only in an SSH session.
  writeFileSync(bin, "#!/bin/sh\necho \"ssh=$SSH_CONNECTION\"\n");
  const ssh = async (extra) => (await agyRunner({ HOME: home, PATH: "/usr/bin:/bin", ...extra }, [])(["usage"])).stdout;
  assert.equal(await ssh({}), "ssh=\n");
  assert.equal(await ssh({ KAIROS_PTY_LAUNCHD_DOMAIN: "user" }), "ssh=127.0.0.1 1 127.0.0.1 22\n");
});

test("the last Codex rate_limits in a rollout wins; other limit ids and junk lines are skipped", () => {
  const other = JSON.stringify({ timestamp: "2026-12-07T22:00:00Z", payload: { rate_limits: { limit_id: "codex_other", primary: { used_percent: 99, window_minutes: 10080 } } } });
  const text = ["not json \"rate_limits\"", CODEX_LINE, other, "{\"payload\":{\"type\":\"message\"}}", ""].join("\n");
  assert.deepEqual(lastCodexRateLimits(text), { windows: [{ window: "weekly", used_percent: 15, resets_at: "2026-12-10T20:59:10.000Z" }], observed_at: "2026-12-07T21:48:02.926Z" });
  assert.equal(lastCodexRateLimits("{}\n"), null);
});

test("a reset after the reading marks it, and nothing is extrapolated (review finding 2)", () => {
  const windows = [{ window: "five_hour", used_percent: 80, resets_at: "2026-12-08T04:20:00.000Z" }, { window: "weekly", used_percent: 17, resets_at: "2026-12-14T17:00:00.000Z" }];
  assert.deepEqual(resetSince(windows, "2026-12-08T01:00:00.000Z", Date.parse("2026-12-08T04:00:00Z")), []);
  assert.deepEqual(resetSince(windows, "2026-12-08T01:00:00.000Z", Date.parse("2026-12-09T00:00:00Z")), ["five_hour"]);
  assert.deepEqual(resetSince(windows, "2026-12-08T04:30:00.000Z", Date.parse("2026-12-09T00:00:00Z")), [], "a reading taken after the reset is about the new window");
  assert.deepEqual(resetSince([{ window: "weekly", used_percent: 5, resets_at: null }], "2026-12-08T01:00:00.000Z", Date.parse("2027-01-01T00:00:00Z")), []);
  assert.equal(resetNote(["five_hour"]), "5-hour window reset since this reading; no new reading yet");
  assert.equal(resetNote(["five_hour", "weekly"]), "5-hour and weekly window reset since this reading; no new reading yet");
});

test("Kimi's base URL comes from its managed provider section", () => {
  assert.equal(kimiBaseUrl(null), "https://api.kimi.com/coding/v1");
  assert.equal(kimiBaseUrl('default_model = "k3"\n\n[providers."managed:kimi-code"]\ntype = "kimi"\nbase_url = "https://api.kimi.ai/coding/v1/"\n\n[models.x]\nbase_url = "https://wrong"\n'), "https://api.kimi.ai/coding/v1");
  assert.equal(kimiBaseUrl('[providers.other]\nbase_url = "https://wrong"\n'), "https://api.kimi.com/coding/v1");
});

/** A fetch double that records calls and answers from `respond`. */
function fakeFetch(respond) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, headers: init.headers }); const { status, body } = respond(url); return { status, json: async () => body }; };
  return { fn, calls };
}

test("Claude: sends the token only to its usage endpoint, never with an expired token, and maps failures to notes without secrets", async () => {
  const now = Date.parse("2026-12-08T01:00:00Z");
  const creds = (expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken: "sk-ant-oat-SECRET", expiresAt } });
  const ok = fakeFetch(() => ({ status: 200, body: CLAUDE_BODY }));
  const fresh = await claudeSource({ secret: async () => creds(now + 3_600_000), now: () => now, fetchImpl: ok.fn }).read();
  assert.equal(fresh.ok, true);
  assert.equal(fresh.windows.length, 2);
  assert.equal(ok.calls[0].url, "https://api.anthropic.com/api/oauth/usage");
  assert.equal(ok.calls[0].headers.Authorization, "Bearer sk-ant-oat-SECRET");
  assert.equal(ok.calls[0].headers["anthropic-beta"], "oauth-2025-04-20");

  const none = fakeFetch(() => ({ status: 200, body: CLAUDE_BODY }));
  const expired = await claudeSource({ secret: async () => creds(now - 1), now: () => now, fetchImpl: none.fn }).read();
  assert.equal(expired.ok, false);
  assert.equal(none.calls.length, 0, "an expired token is never sent");

  for (const [status, pattern, backoff] of [[401, /sign-in expired/, false], [429, /rate limited/, true], [500, /HTTP 500/, false]]) {
    const r = await claudeSource({ secret: async () => creds(now + 1e6), now: () => now, fetchImpl: fakeFetch(() => ({ status, body: { error: "sk-ant-oat-SECRET" } })).fn }).read();
    assert.match(r.note, pattern);
    assert.equal(r.backoffMs !== undefined, backoff);
    assert.doesNotMatch(r.note, /SECRET/);
  }
  const thrown = await claudeSource({ secret: async () => creds(now + 1e6), now: () => now, fetchImpl: async () => { throw new Error("connect ECONNREFUSED sk-ant-oat-SECRET"); } }).read();
  assert.equal(thrown.note, "Claude usage is unreachable");
  assert.equal(await claudeSource({ secret: async () => null }).enabled(), false, "no credentials: not listed");
  assert.equal(await claudeSource({ secret: async () => "not json" }).enabled(), false);
});

test("Kimi: reads the newest credentials file and its config's base URL; an expired token is not sent", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kai173-kimi-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.parse("2026-12-08T01:00:00Z");
  assert.equal(await kimiSource({ kimiHome: home }).enabled(), false);
  mkdirSync(join(home, "credentials"));
  writeFileSync(join(home, "config.toml"), '[providers."managed:kimi-code"]\nbase_url = "https://api.kimi.ai/coding/v1"\n');
  writeFileSync(join(home, "credentials", "kimi-code-env-1.json"), JSON.stringify({ access_token: "KIMI-SECRET", expires_at: now / 1000 + 600 }));
  const f = fakeFetch(() => ({ status: 200, body: { usages: { limit_5h: { used_ratio: 0.3, reset_time: "2026-12-08T03:00:00Z" } } } }));
  const r = await kimiSource({ kimiHome: home, now: () => now, fetchImpl: f.fn }).read();
  assert.equal(r.ok, true);
  assert.deepEqual(r.windows, [{ window: "five_hour", used_percent: 30, resets_at: "2026-12-08T03:00:00.000Z" }]);
  assert.equal(f.calls[0].url, "https://api.kimi.ai/coding/v1/usages");
  assert.equal(f.calls[0].headers.Authorization, "Bearer KIMI-SECRET");
  writeFileSync(join(home, "credentials", "kimi-code-env-1.json"), JSON.stringify({ access_token: "KIMI-SECRET", expires_at: now / 1000 - 1 }));
  const g = fakeFetch(() => ({ status: 200, body: {} }));
  const expired = await kimiSource({ kimiHome: home, now: () => now, fetchImpl: g.fn }).read();
  assert.match(expired.note, /expired/);
  assert.equal(g.calls.length, 0);
});

const codexLine = (at, pct) => JSON.stringify({ timestamp: at, payload: { rate_limits: { limit_id: "codex", primary: { used_percent: pct, window_minutes: 10080, resets_at: 1797296400 } } } }) + "\n";
const at = (iso) => Date.parse(iso) / 1000;

test("Codex: signed in only while auth.json holds an object; old rollouts alone do not list it (review finding 5)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kai173-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const day = join(home, "sessions", "2026", "12", "07");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "rollout-a.jsonl"), CODEX_LINE + "\n");
  assert.equal(await codexSource({ codexHome: home }).enabled(), false, "history without auth.json: signed out");
  writeFileSync(join(home, "auth.json"), "not json");
  assert.equal(await codexSource({ codexHome: home }).enabled(), false);
  writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: "x" } }));
  assert.equal(await codexSource({ codexHome: home }).enabled(), true);
  const r = await codexSource({ codexHome: home }).read();
  assert.deepEqual(r, { ok: true, windows: [{ window: "weekly", used_percent: 15, resets_at: "2026-12-10T20:59:10.000Z" }], observed_at: "2026-12-07T21:48:02.926Z" });
});

test("Codex: the newest observation wins across a resumed old-date session and non-usage writes (review finding 3)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kai173-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = join(home, "sessions", "2026", "12", "07");
  const newer = join(home, "sessions", "2026", "12", "08");
  mkdirSync(old, { recursive: true });
  mkdirSync(newer, { recursive: true });
  // The reviewer's R3: a December 7 session resumed and updated December 8 at 05:00 (80 %) against a
  // December 8 session last written at 01:00 (15 %).
  const resumed = join(old, "rollout-resumed.jsonl");
  const other = join(newer, "rollout-other.jsonl");
  writeFileSync(resumed, codexLine("2026-12-08T05:00:00Z", 80));
  writeFileSync(other, codexLine("2026-12-08T01:00:00Z", 15));
  utimesSync(resumed, at("2026-12-08T05:00:01Z"), at("2026-12-08T05:00:01Z"));
  utimesSync(other, at("2026-12-08T01:00:01Z"), at("2026-12-08T01:00:01Z"));
  assert.deepEqual((await rolloutsByMtime(home)).files.map((f) => f.path), [resumed, other]);
  const r = await codexSource({ codexHome: home }).read();
  assert.equal(r.windows[0].used_percent, 80);
  assert.equal(r.observed_at, "2026-12-08T05:00:00.000Z");

  // A later non-usage write (a session_meta line) makes a file newest by mtime, not by observation.
  const touched = join(newer, "rollout-touched.jsonl");
  writeFileSync(touched, codexLine("2026-12-08T00:30:00Z", 3) + "{\"payload\":{\"type\":\"session_meta\"}}\n");
  utimesSync(touched, at("2026-12-08T06:00:00Z"), at("2026-12-08T06:00:00Z"));
  // A session that just started and has not reported yet.
  const fresh = join(newer, "rollout-fresh.jsonl");
  writeFileSync(fresh, "{\"payload\":{\"type\":\"session_meta\"}}\n");
  utimesSync(fresh, at("2026-12-08T06:30:00Z"), at("2026-12-08T06:30:00Z"));
  const again = await codexSource({ codexHome: home }).read();
  assert.equal(again.windows[0].used_percent, 80, "the 05:00 observation still wins");
  assert.equal(again.observed_at, "2026-12-08T05:00:00.000Z");
});

/** A readFile double: the file's text parsed whole (complete), recording each read. */
const fromText = (text, reads) => (p) => { reads.push(p); return { reading: lastReading(text[p] ?? ""), complete: true }; };

test("Codex: the scan stops once no older file could hold a newer reading (proven complete), and is bounded", () => {
  const reads = [];
  const files = [
    { path: "a", mtimeMs: Date.parse("2026-12-08T06:00:00Z") },
    { path: "b", mtimeMs: Date.parse("2026-12-08T05:00:01Z") },
    { path: "c", mtimeMs: Date.parse("2026-12-08T04:00:00Z") },
  ];
  const text = { a: "{}\n", b: codexLine("2026-12-08T05:00:00Z", 80), c: codexLine("2026-12-08T03:59:00Z", 99) };
  const r = newestCodexReading(files, fromText(text, reads));
  assert.equal(r.best.windows[0].used_percent, 80);
  assert.equal(r.complete, true);
  assert.deepEqual(reads, ["a", "b"], "c was written before the 05:00 reading, so it is never read");
  const many = Array.from({ length: CODEX_MAX_FILES_READ + 10 }, (_, i) => ({ path: String(i), mtimeMs: 1e12 - i }));
  const manyReads = [];
  assert.deepEqual(newestCodexReading(many, fromText({}, manyReads)), { best: null, complete: false }, "the bound stopped with files left that could hold a reading");
  assert.equal(manyReads.length, CODEX_MAX_FILES_READ);
  // At the bound, a found reading older than the next file's mtime is not proven newest.
  const capped = Array.from({ length: 3 }, (_, i) => ({ path: String(i), mtimeMs: Date.parse("2026-12-08T06:00:00Z") - i * 1000 }));
  const t = { 0: codexLine("2026-12-08T01:00:00Z", 15), 1: codexLine("2026-12-08T01:00:00Z", 15), 2: codexLine("2026-12-08T05:59:00Z", 80) };
  assert.equal(newestCodexReading(capped, fromText(t, []), 2).complete, false);
  assert.equal(newestCodexReading(capped, fromText(t, []), 3).best.windows[0].used_percent, 80);
  // An unreadable or not fully searched file that could hold a newer reading leaves it unproven;
  // one older than the best reading does not.
  const two = [{ path: "x", mtimeMs: Date.parse("2026-12-08T06:00:00Z") }, { path: "y", mtimeMs: Date.parse("2026-12-08T05:00:00Z") }];
  const unresolvedFirst = (p) => (p === "x" ? { reading: null, complete: false } : { reading: lastReading(codexLine("2026-12-08T04:59:00Z", 40)), complete: true });
  assert.deepEqual(newestCodexReading(two, unresolvedFirst).complete, false);
  const throwsFirst = (p) => { if (p === "x") throw new Error("EACCES"); return unresolvedFirst(p); };
  assert.equal(newestCodexReading(two, throwsFirst).complete, false);
  const unresolvedLast = (p) => (p === "y" ? { reading: null, complete: false } : { reading: lastReading(codexLine("2026-12-08T05:30:00Z", 40)), complete: true });
  assert.equal(newestCodexReading(two, unresolvedLast).complete, true, "y (05:00) cannot beat the 05:30 reading");
});

test("Codex: the path listing bound is reported, and a truncated listing answers stale with a note", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kai173-codex-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "auth.json"), "{}");
  const day = join(home, "sessions", "2026", "12", "08");
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, "rollout-a.jsonl"), codexLine("2026-12-08T01:00:00Z", 15));
  writeFileSync(join(day, "rollout-b.jsonl"), codexLine("2026-12-08T02:00:00Z", 20));
  assert.equal((await rolloutsByMtime(home)).truncated, false);
  const cut = await rolloutsByMtime(home, 1);
  assert.equal(cut.truncated, true);
  assert.equal(cut.files.length, 1);
  const r = await codexSource({ codexHome: home, maxPaths: 1 }).read();
  assert.equal(r.ok, true);
  assert.equal(r.incomplete, CODEX_INCOMPLETE_NOTE);
  const [shown] = await new UsageLimitsMonitor([codexSource({ codexHome: home, maxPaths: 1 })], () => Date.parse("2026-12-08T03:00:00Z")).limits();
  assert.equal(shown.stale, true);
  assert.equal(shown.note, CODEX_INCOMPLETE_NOTE);
  const [full] = await new UsageLimitsMonitor([codexSource({ codexHome: home })], () => Date.parse("2026-12-08T03:00:00Z")).limits();
  assert.deepEqual([full.windows[0].used_percent, full.stale, full.note], [20, false, null]);
});

test("codexFileReading: the tail first, then the wide window; a file not searched to its start without a reading is incomplete", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kai173-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const small = join(dir, "small.jsonl");
  writeFileSync(small, codexLine("2026-12-08T01:00:00Z", 80) + JSON.stringify({ payload: { text: "x".repeat(2000) } }) + "\n");
  assert.deepEqual(codexFileReading(small, 1024, 4096).reading.windows[0].used_percent, 80, "widened past a long last line");
  const big = join(dir, "big.jsonl");
  writeFileSync(big, codexLine("2026-12-08T01:00:00Z", 80) + JSON.stringify({ payload: { text: "x".repeat(10_000) } }) + "\n" + JSON.stringify({ payload: { rate_limits: null } }) + "\n");
  assert.deepEqual(codexFileReading(big, 1024, 4096), { reading: null, complete: false }, "the wide window did not reach the file's start");
  assert.equal(codexFileReading(big, 1024, 1 << 20).reading.windows[0].used_percent, 80);
  assert.deepEqual(codexFileReading(join(dir, "small.jsonl"), 1 << 20), { reading: lastReading(codexLine("2026-12-08T01:00:00Z", 80)), complete: true });
});

/** A scripted source: answers `results` in order, counting reads. */
function scripted(provider, results, { floorMs = 60_000, enabled = true } = {}) {
  const source = { provider, floorMs, reads: 0, enabled: async () => enabled, read: async () => { source.reads++; return results[Math.min(source.reads - 1, results.length - 1)]; } };
  return source;
}

test("the monitor lists enabled providers, reads each at most once per floor, and keeps the last good reading stale after a failure", async () => {
  let now = Date.parse("2026-12-08T01:00:00Z");
  const good = { ok: true, windows: [{ window: "five_hour", used_percent: 25, resets_at: "2026-12-08T04:20:00.000Z" }], observed_at: "2026-12-08T01:00:00.000Z" };
  const claude = scripted("claude", [good, { ok: false, note: "Claude usage is rate limited", backoffMs: 300_000 }, good]);
  const kimi = scripted("kimi", [good], { enabled: false });
  const monitor = new UsageLimitsMonitor([claude, kimi], () => now);
  const [a, b] = await Promise.all([monitor.limits(), monitor.limits()]);
  assert.deepEqual(a, b);
  assert.equal(claude.reads, 1, "two concurrent callers share one read");
  assert.deepEqual(a.map((p) => p.provider), ["claude"], "a provider without a sign-in is not listed");
  assert.deepEqual(a[0], { provider: "claude", windows: good.windows, observed_at: good.observed_at, stale: false, note: null });
  now += 30_000;
  await monitor.limits(0);
  assert.equal(claude.reads, 1, "max_age_ms never goes under the source's floor");
  now += 31_000;
  const failed = await monitor.limits();
  assert.equal(claude.reads, 2);
  assert.deepEqual(failed[0], { provider: "claude", windows: good.windows, observed_at: good.observed_at, stale: true, note: "Claude usage is rate limited" });
  now += 120_000;
  await monitor.limits();
  assert.equal(claude.reads, 2, "a rate-limit answer backs off 5 minutes");
  now = Date.parse("2026-12-08T05:00:00Z");
  const after = await monitor.limits();
  assert.equal(claude.reads, 3);
  // A successful read of an observation taken before the reset (as Codex's log gives when Codex has
  // not run since): the numbers stay as reported and the reading is stale, never 0 %.
  assert.deepEqual(after[0], { provider: "claude", windows: good.windows, observed_at: good.observed_at, stale: true, note: "5-hour window reset since this reading; no new reading yet" });
});

test("an expired sign-in after a reset keeps the old reading, stale, never 0 % (the reviewer's R2)", async () => {
  const base = Date.parse("2026-12-08T01:00:00Z");
  let now = base;
  const source = scripted("claude", [
    { ok: true, windows: [{ window: "five_hour", used_percent: 80, resets_at: new Date(base + 60_000).toISOString() }], observed_at: new Date(base).toISOString() },
    { ok: false, note: "Claude sign-in expired" },
  ]);
  const monitor = new UsageLimitsMonitor([source], () => now);
  await monitor.limits();
  now += 120_000;
  const [r] = await monitor.limits();
  assert.equal(source.reads, 2);
  assert.deepEqual(r.windows, [{ window: "five_hour", used_percent: 80, resets_at: new Date(base + 60_000).toISOString() }]);
  assert.equal(r.stale, true);
  assert.equal(r.note, "Claude sign-in expired");
  assert.equal(r.observed_at, new Date(base).toISOString());
});

test("every source honours the one-minute floor, and other failures retry at the floor", async () => {
  for (const s of [claudeSource({ secret: async () => null }), codexSource({ codexHome: "/nonexistent" }), kimiSource({ kimiHome: "/nonexistent" })]) assert.equal(s.floorMs, 60_000, s.provider);
  let now = 0;
  const source = scripted("kimi", [{ ok: false, note: "Kimi usage is unreachable" }]);
  const monitor = new UsageLimitsMonitor([source], () => now);
  await monitor.limits();
  now += 59_999;
  await monitor.limits(0);
  assert.equal(source.reads, 1);
  now += 1;
  await monitor.limits(0);
  assert.equal(source.reads, 2);
});

test("usage.limits round-trips through a strict kairosd and answers schema-valid bodies", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const now = Date.parse("2026-12-08T01:00:00Z");
  const monitor = new UsageLimitsMonitor([
    scripted("claude", [{ ok: true, windows: parseClaudeUsage(CLAUDE_BODY), observed_at: new Date(now).toISOString() }]),
    scripted("codex", [{ ok: false, note: "Codex has not reported its limits yet" }]),
  ], () => now);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testUsageLimits: monitor });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const response = await c.request("usage.limits", {});
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.deepEqual(response.body.providers.map((p) => [p.provider, p.windows.length, p.stale, p.note]),
    [["claude", 2, false, null], ["codex", 0, true, "Codex has not reported its limits yet"]]);
  await assert.rejects(c.request("usage.limits", { max_age_ms: -1 }), /max_age_ms/);
});
