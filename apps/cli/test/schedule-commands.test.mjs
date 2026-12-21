// KAI-128 lane 2: `kairos schedule add|list|cancel|retime` against a fake kairosd (the real KSP
// server and schema checks with scripted Schedules handlers, as report-commands does for reports).
// Each subcommand's request body and printed output, every refusal, task resolution by key and id,
// provider defaulting, and a lost answer retried with the same command_id. Output follows the Kairos
// convention: lines for a person, and --json the standard envelope (the schedule is at response.body.schedule).
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, SCHEDULE_USAGE, USAGE, run } from "@kairos/cli";
import { ksp } from "@kairos/ksp";
import { KspFailure } from "@kairos/kairosd";
import { uuidv7 } from "@kairos/storage";
import { startFake } from "./fake-kairosd.mjs";
import { THIS_HOST } from "@kairos/domain/host";

const NOW = Date.parse("2026-12-03T20:00:00Z"); // 15:00 EST
const MIN = 60_000;
const TASK = { task_id: uuidv7(1), key: "KAI-128" };
const OTHER = { task_id: uuidv7(2), key: "KAI-7" };
const AGENT = uuidv7(3);
const iso = (ms) => new Date(ms).toISOString();

/** A fake kairosd with the Schedules handlers scripted; every request body is recorded. */
async function startSchedules(t) {
  const snapshots = new Map([TASK, OTHER].map((task) => [task.task_id, { task: { ...task, project_id: uuidv7(9), title: "fake", status: "backlog", order_key: "a", revision: 1 } }]));
  const fake = await startFake(t, { providerTasks: [TASK, OTHER], taskSnapshots: snapshots });
  const store = new Map(); // schedule id -> schedule
  const receipts = new Map();
  fake.schedule = { requests: [], store, dropAfterEffect: 0, refuse: null };
  const taskOf = (id) => [TASK, OTHER].find((x) => x.task_id === id);
  const make = (input, id) => {
    const task = taskOf(input.task_id);
    const resume = input.action === "resume";
    return {
      id, action: input.action, task_id: input.task_id, task_key: task.key, task_title: "fake", project_id: uuidv7(9), title: input.title,
      // KAI-156: a command schedule sends no prompt; kairosd stores its command line.
      prompt: input.prompt ?? [...(input.provider_options.cwd ? ["cd", input.provider_options.cwd, "&&"] : []), ...input.provider_options.argv].join(" "), prompt_truncated: false,
      provider: resume ? "claude" : input.provider, provider_options: resume ? null : (input.provider_options ?? null), fire_at: input.fire_at, repeat_every_ms: input.repeat_every_ms ?? null,
      expires_at: resume ? input.expires_at : null,
      ...(input.window_end === undefined ? {} : { window_end: input.window_end, on_late: input.on_late }),
      target: resume ? { agent_id: input.agent_id, agent_title: "Lane 2", session_id: uuidv7(4), runtime_epoch: 1, provider_session_id: "p-1", workspace_path: "/w" } : null,
      state: "pending", last_fired_at: null, claimed_at: null, finished_at: null, outcome_detail: null, created_at: iso(NOW), updated_at: iso(NOW), revision: 0,
    };
  };
  const mutation = (type, body, effect) => {
    fake.schedule.requests.push({ type, body });
    const hash = ksp.inputHash(body);
    const seen = receipts.get(body.command_id);
    if (seen) return { ...seen.response, receipt: { ...seen.receipt, replayed: true } };
    if (fake.schedule.refuse) throw new KspFailure(fake.schedule.refuse);
    const response = effect();
    const receipt = { command_id: body.command_id, type, input_hash: hash, committed_at: iso(NOW), replayed: false };
    receipts.set(body.command_id, { response, receipt });
    return { ...response, receipt };
  };
  const handlers = fake.server.options.handlers;
  handlers.register("schedule.add", (request, body) => {
    const reply = mutation("schedule.add", body, () => {
      const id = uuidv7(100 + store.size);
      store.set(id, make(body.schedule, id));
      return { schedule: store.get(id), ...(fake.schedule.warnings ? { warnings: fake.schedule.warnings } : {}) };
    });
    if (fake.schedule.dropAfterEffect > 0) {
      fake.schedule.dropAfterEffect -= 1;
      request.socket.destroy();
      return {};
    }
    return reply;
  });
  handlers.register("schedule.cancel", (_request, body) => mutation("schedule.cancel", body, () => {
    const found = store.get(body.schedule_id) ?? fail("E_NOT_FOUND", "no such schedule");
    store.delete(body.schedule_id);
    return { schedule: found };
  }));
  handlers.register("schedule.retime", (_request, body) => mutation("schedule.retime", body, () => {
    const found = store.get(body.schedule_id) ?? fail("E_NOT_FOUND", "no such schedule");
    if (found.expires_at !== null && Date.parse(body.fire_at) > Date.parse(found.expires_at)) fail("E_REFUSED", "The new fire time is after this resume's latest delivery time.");
    found.fire_at = body.fire_at;
    return { schedule: found };
  }));
  handlers.register("schedule.list", (_request, body) => {
    fake.schedule.requests.push({ type: "schedule.list", body });
    const all = [...store.values()].filter((s) => body.task_id === undefined || s.task_id === body.task_id);
    return { schedules: all, runs: [], now: iso(NOW), truncated: fake.schedule.truncated === true, ...(fake.schedule.builds === undefined ? {} : { builds: fake.schedule.builds }) };
  });
  return fake;
}

function fail(code, message) {
  throw new KspFailure(ksp.kspError(code, message));
}

async function command(fake, args, { now = NOW } = {}) {
  let out = "", err = "";
  // --support goes before any "--": after it, it would be a provider argument and the CLI would reach the default kairosd.
  const dash = args.indexOf("--");
  const argv = dash === -1 ? [...args, "--support", fake.support] : [...args.slice(0, dash), "--support", fake.support, ...args.slice(dash)];
  const code = await run(argv, {
    io: { out: (s) => { out += s; }, err: (s) => { err += s; } },
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    now: () => now, timeZone: "America/New_York", sleep: () => Promise.resolve(),
  });
  return { code, out, err, json: () => JSON.parse(out) };
}

const sent = (fake, type) => fake.schedule.requests.filter((r) => r.type === type);

test("add launch: request body, human lines, and the standard envelope with --json", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const text = await command(fake, ["schedule", "add", "KAI-128", "Check CI", "Look at the CI run", "--in", "90"]);
  assert.equal(text.code, EXIT.ok, text.err);
  const [request] = sent(fake, "schedule.add");
  assert.match(request.body.command_id, /^[0-9a-f]{8}-/);
  assert.deepEqual(request.body.schedule, {
    action: "launch", task_id: TASK.task_id, title: "Check CI", prompt: "Look at the CI run", fire_at: iso(NOW + 90 * MIN),
    provider: "claude", provider_options: { argv: [] },
  });
  assert.equal("start_args" in request.body.schedule.provider_options, false, "the prompt rides only in schedule.prompt");
  assert.match(text.out, /^schedule\.add done$/m);
  assert.match(text.out, /^ {2}scheduled {3}[0-9a-f-]{36}$/m);
  assert.match(text.out, /^ {2}action {6}launch KAI-128 · Check CI$/m);
  assert.match(text.out, /^ {2}fires {7}Thu Dec 3 16:30 EST$/m);
  assert.match(text.out, /^receipt$/m);

  const json = await command(fake, ["schedule", "add", "KAI-128", "Second", "Again", "--in", "5", "--json"]);
  assert.equal(json.code, EXIT.ok, json.err);
  const envelope = json.json();
  assert.equal(envelope.type, "schedule.add");
  assert.equal(envelope.status, "done");
  assert.equal(envelope.response.body.schedule.task_key, "KAI-128");
  assert.equal(envelope.response.body.schedule.fire_at, iso(NOW + 5 * MIN));
  assert.equal(envelope.receipt.command_id, envelope.command_id);
  assert.equal(fake.schedule.store.size, 2);
});

test("add launch --every, --at, and --provider: request body and lines", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const r = await command(fake, ["schedule", "add", "KAI-128", "Nightly", "Run the audit", "--at", "23:30", "--every", "1440", "--provider", "codex"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.deepEqual(request.body.schedule, {
    action: "launch", task_id: TASK.task_id, title: "Nightly", prompt: "Run the audit", fire_at: "2026-12-04T04:30:00.000Z", repeat_every_ms: 1440 * MIN,
    provider: "codex", provider_options: { argv: [] },
  }, "no binary, no permissions, no start_args");
  assert.match(r.out, /^ {2}fires {7}Thu Dec 3 23:30 EST \(every day\)$/m);
  const other = await command(fake, ["schedule", "add", "KAI-128", "t", "p", "--in", "5", "--every", "90", "--provider", "gemini"]);
  assert.equal(other.code, EXIT.ok, "a provider other than generic is kairosd's to accept or refuse");
  assert.equal(sent(fake, "schedule.add")[1].body.schedule.provider, "gemini");
  assert.match(other.out, /\(every 90 minutes\)/);
});

test("add resume: request body and receipt, and the provider is not sent", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const r = await command(fake, ["schedule", "add", "KAI-128", "Nudge", "Please continue", "--at", "2026-12-03 16:00", "--resume-agent", AGENT, "--grace-minutes", "20", "--json"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.deepEqual(request.body.schedule, {
    action: "resume", task_id: TASK.task_id, title: "Nudge", prompt: "Please continue", fire_at: iso(NOW + 60 * MIN), agent_id: AGENT, expires_at: iso(NOW + 80 * MIN),
  });
  assert.equal(r.json().response.body.schedule.target.agent_id, AGENT);
  assert.equal(r.json().response.body.schedule.action, "resume");

  const latest = await command(fake, ["schedule", "add", "KAI-128", "Nudge", "Please continue", "--in", "10", "--resume-agent", AGENT, "--latest-at", "2026-12-03T21:00:00Z"]);
  assert.equal(latest.code, EXIT.ok, latest.err);
  assert.equal(sent(fake, "schedule.add")[1].body.schedule.expires_at, "2026-12-03T21:00:00.000Z");
  assert.match(latest.out, /^ {2}action {6}resume Lane 2 on KAI-128 · Nudge$/m);
  assert.match(latest.out, /^ {2}latest {6}Thu Dec 3 16:00 EST$/m);
});

test("every refusal prints Focus Queue's message, exits 1, and sends nothing", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const base = ["schedule", "add", "KAI-128", "t", "p"];
  const cases = [
    [[], "Give exactly one of --in and --at."],
    [["--in", "5", "--at", "16:00"], "Give exactly one of --in and --at."],
    [["--in", "0"], "--in must be a number of minutes greater than 0."],
    [["--in", "soon"], "--in must be a number of minutes greater than 0."],
    [["--in", "5", "--every", "-1"], "--every must be a number of minutes greater than 0."],
    [["--at", "2026-12-03 10:00"], "The fire time must be in the future, not 2026-12-03 10:00."],
    [["--at", "someday"], "The fire time must be HH:mm, yyyy-MM-dd HH:mm, or ISO 8601, not someday."],
    [["--in", "5", "--latest-at", "23:00"], "--latest-at and --grace-minutes require --resume-agent."],
    [["--in", "5", "--grace-minutes", "10"], "--latest-at and --grace-minutes require --resume-agent."],
    [["--in", "5", "--resume-agent", AGENT], "Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically."],
    [["--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--latest-at", "23:00"], "Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically."],
    [["--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--every", "60"], "Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically."],
    [["--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--provider", "claude"], "Existing-agent resumes are one-shot and require exactly one of --latest-at or --grace-minutes; their provider is pinned automatically."],
    [["--in", "5", "--resume-agent", AGENT, "--latest-at", "2026-12-03 14:00"], "The latest delivery time must be a future HH:mm, local date/time, or ISO 8601 value."],
    [["--in", "60", "--resume-agent", AGENT, "--latest-at", "2026-12-03 15:30"], "The latest delivery time must be at or after the scheduled fire time."],
    // KAI-156 launch windows.
    [["--at", "16:00", "--window-end", "later"], "The window end must be HH:mm, yyyy-MM-dd HH:mm, or ISO 8601, not later."],
    [["--at", "16:00", "--window-end", "16:00"], "The window end must be 1 minute to 31 days after the fire time."],
    [["--at", "16:00", "--window-end", "16:30", "--every", "20"], "A repeating schedule's window must be no longer than its interval (--every)."],
    [["--at", "16:00", "--window-end", "16:30", "--every", "1440", "--on-late", "next-day"], "--on-late next-day is for a one-shot schedule; a repeating schedule skips a late occurrence and fires at its next one."],
  ];
  for (const [flags, message] of cases) {
    const r = await command(fake, [...base, ...flags]);
    assert.equal(r.code, EXIT.failed, `${flags.join(" ")}: ${r.err}`);
    assert.equal(r.err, `${message}\n`);
    assert.equal(r.out, "");
  }
  const neither = await command(fake, ["schedule", "retime", uuidv7(5)]);
  assert.equal(neither.err, "Give exactly one of --in and --at.\n");
  const retime = await command(fake, ["schedule", "retime", uuidv7(5), "--at", "2026-12-03 10:00"]);
  assert.equal(retime.code, EXIT.failed);
  assert.equal(retime.err, "The fire time must be in the future, not 2026-12-03 10:00.\n");
  assert.equal(fake.schedule.requests.length, 0, "no refusal reached kairosd");
});

test("a task is a key (any case) or a task_id; an unknown one exits 1 with Focus Queue's wording", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  for (const ref of ["KAI-7", "kai-7", OTHER.task_id]) {
    const r = await command(fake, ["schedule", "add", ref, "t", "p", "--in", "5"]);
    assert.equal(r.code, EXIT.ok, `${ref}: ${r.err}`);
  }
  assert.deepEqual(sent(fake, "schedule.add").map((r) => r.body.schedule.task_id), [OTHER.task_id, OTHER.task_id, OTHER.task_id]);
  const unknown = await command(fake, ["schedule", "add", "nope-9", "t", "p", "--in", "5"]);
  assert.equal(unknown.code, EXIT.failed);
  assert.equal(unknown.err, "No task named NOPE-9 exists in this Kairos.\n");
  const gone = uuidv7(77);
  const unknownId = await command(fake, ["schedule", "add", gone, "t", "p", "--in", "5"]);
  assert.equal(unknownId.code, EXIT.failed);
  assert.equal(unknownId.err, `No task named ${gone} exists in this Kairos.\n`);
  const list = await command(fake, ["schedule", "list", "nope-9"]);
  assert.equal(list.code, EXIT.failed);
  assert.equal(sent(fake, "schedule.add").length, 3, "an unknown task schedules nothing");
});

test("list: a table by default, the raw body with --json, one task's with <TASK>", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  assert.equal((await command(fake, ["schedule", "list"])).out, "no scheduled launches or resumes\n");
  await command(fake, ["schedule", "add", "KAI-128", "Launch it", "p", "--in", "30"]);
  await command(fake, ["schedule", "add", "KAI-7", "Repeat it", "p", "--in", "30", "--every", "60"]);
  await command(fake, ["schedule", "add", "KAI-128", "Nudge", "p", "--in", "30", "--resume-agent", AGENT, "--grace-minutes", "5"]);
  const all = (await command(fake, ["schedule", "list", "--json"])).json();
  assert.deepEqual(Object.keys(all), ["schedules", "runs", "now", "truncated"]);
  assert.deepEqual(all.schedules.map((s) => s.title), ["Launch it", "Repeat it", "Nudge"]);
  assert.deepEqual(sent(fake, "schedule.list")[0].body, {});
  const one = await command(fake, ["schedule", "list", "KAI-7"]);
  assert.equal(one.code, EXIT.ok, one.err);
  assert.deepEqual(sent(fake, "schedule.list").at(-1).body, { task_id: OTHER.task_id });
  const rows = one.out.trimEnd().split("\n");
  assert.match(rows[0], /^id +state +action task +fires$/);
  assert.equal(rows.length, 2);
  assert.match(rows[1], /^[0-9a-f-]{36} {2}pending {3}repeat KAI-7 +Thu Dec 3 15:30 EST \(every hour\) {2}Repeat it$/);
  assert.equal((await command(fake, ["schedule", "list", "KAI-7", "--json"])).json().schedules.length, 1);
  fake.schedule.truncated = true;
  const cut = await command(fake, ["schedule", "list"]);
  assert.equal(cut.code, EXIT.ok, cut.err);
  assert.match(cut.out, /Output truncated \(more schedules exist\)\. Pass <TASK> to filter or --json to inspect\.$/m);
});

test("cancel sends the schedule id and prints what it cancelled", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const launch = (await command(fake, ["schedule", "add", "KAI-128", "L", "p", "--in", "30", "--json"])).json().response.body.schedule;
  const resume = (await command(fake, ["schedule", "add", "KAI-128", "R", "p", "--in", "30", "--resume-agent", AGENT, "--grace-minutes", "5", "--json"])).json().response.body.schedule;
  const a = await command(fake, ["schedule", "cancel", launch.id]);
  assert.equal(a.code, EXIT.ok, a.err);
  assert.match(a.out, /^schedule\.cancel done$/m);
  assert.match(a.out, new RegExp(`^ {2}cancelled {3}${launch.id}$`, "m"));
  assert.match(a.out, /^ {2}action {6}launch KAI-128 · L$/m);
  const b = await command(fake, ["schedule", "cancel", resume.id, "--json"]);
  assert.equal(b.json().response.body.schedule.id, resume.id);
  assert.deepEqual(sent(fake, "schedule.cancel")[0].body.schedule_id, launch.id);
  assert.deepEqual(Object.keys(sent(fake, "schedule.cancel")[0].body).sort(), ["command_id", "schedule_id"]);
  assert.equal(fake.schedule.store.size, 0);
  const again = await command(fake, ["schedule", "cancel", launch.id]);
  assert.equal(again.code, EXIT.refused);
  assert.match(again.err, /E_NOT_FOUND/);
});

test("retime sends the new fire_at and prints it; a resume's limit is kairosd's refusal", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const launch = (await command(fake, ["schedule", "add", "KAI-128", "L", "p", "--in", "30", "--json"])).json().response.body.schedule;
  const r = await command(fake, ["schedule", "retime", launch.id, "--at", "2026-12-04 09:00", "--json"]);
  assert.equal(r.code, EXIT.ok, r.err);
  assert.deepEqual(sent(fake, "schedule.retime")[0].body.fire_at, "2026-12-04T14:00:00.000Z");
  assert.deepEqual(Object.keys(sent(fake, "schedule.retime")[0].body).sort(), ["command_id", "fire_at", "schedule_id"]);
  assert.equal(r.json().response.body.schedule.fire_at, "2026-12-04T14:00:00.000Z");
  const viaIn = await command(fake, ["schedule", "retime", launch.id, "--in", "15"]);
  assert.equal(viaIn.code, EXIT.ok, viaIn.err);
  assert.match(viaIn.out, /^ {2}retimed {5}[0-9a-f-]{36}$/m);
  assert.match(viaIn.out, /^ {2}fires {7}Thu Dec 3 15:15 EST$/m);
  assert.equal(sent(fake, "schedule.retime")[1].body.fire_at, iso(NOW + 15 * MIN));

  const resume = (await command(fake, ["schedule", "add", "KAI-128", "R", "p", "--in", "30", "--resume-agent", AGENT, "--grace-minutes", "5", "--json"])).json().response.body.schedule;
  const late = await command(fake, ["schedule", "retime", resume.id, "--in", "600"]);
  assert.equal(late.code, EXIT.refused);
  assert.match(late.err, /after this resume's latest delivery time/);
});

test("a lost answer is retried with the same command_id and schedules once", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  fake.schedule.dropAfterEffect = 1;
  const r = await command(fake, ["schedule", "add", "KAI-128", "Once", "p", "--in", "30", "--json"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const requests = sent(fake, "schedule.add");
  assert.equal(requests.length, 2, "the first answer was lost, so the CLI asked again");
  assert.equal(requests[0].body.command_id, requests[1].body.command_id);
  assert.deepEqual(requests[0].body, requests[1].body);
  assert.equal(fake.schedule.store.size, 1);
  assert.equal(r.json().response.body.schedule.title, "Once");
});

test("a refusal from kairosd exits with its mapped code and message", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  fake.schedule.refuse = ksp.kspError("E_REFUSED", "Agent x is paused, completed, retired, merged, or hidden.");
  const r = await command(fake, ["schedule", "add", "KAI-128", "Nudge", "p", "--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5"]);
  assert.equal(r.code, EXIT.refused);
  assert.match(r.err, /schedule\.add refused \(nothing ran\): E_REFUSED .*Agent x is paused/);
});

test("usage errors exit 2 and send nothing", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  for (const args of [
    ["schedule"], ["schedule", "frobnicate"], ["schedule", "add"], ["schedule", "add", "KAI-128", "only title"],
    ["schedule", "add", "KAI-128", " ", "p", "--in", "5"], ["schedule", "add", "KAI-128", "t", "p", "--in", "5", "--in", "6"],
    ["schedule", "add", "KAI-128", "t", "p", "--bogus", "1"], ["schedule", "add", "KAI-128", "t", "p", "--in", "5", "--resume-agent", "abc12345", "--grace-minutes", "5"],
    ["schedule", "cancel"], ["schedule", "cancel", "not-an-id"], ["schedule", "retime"], ["schedule", "retime", uuidv7(5), "--in", "5", "--every", "5"],
    ["schedule", "list", "A", "B"], ["schedule", "list", "--in", "5"],
  ]) {
    const r = await command(fake, args);
    assert.equal(r.code, EXIT.usage, `${args.join(" ")}: ${r.out}${r.err}`);
  }
  assert.equal(fake.schedule.requests.length, 0);
});

test("kairos retry prints a schedule's lines, and the usage text lists the commands", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const first = (await command(fake, ["schedule", "add", "KAI-128", "Once", "p", "--in", "30", "--json"]));
  assert.equal(first.code, EXIT.ok, first.err);
  const sentId = sent(fake, "schedule.add")[0].body.command_id;
  const replay = await command(fake, ["retry", sentId]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.match(replay.out, /^ {2}action {6}launch KAI-128 · Once$/m);
  assert.match(replay.out, /replayed {4}yes/);
  assert.equal(fake.schedule.store.size, 1);
  for (const line of ["kairos schedule add <TASK> <title> <prompt>", "kairos schedule list [<TASK>] [--json]", "kairos schedule cancel <ID>", "kairos schedule retime <ID>", "--resume-agent <AGENT-ID>"]) {
    assert.ok(USAGE.includes(line), line);
  }
  assert.ok(USAGE.includes(SCHEDULE_USAGE));
});

// KAI-154: `kairos agent message` is a resume schedule that fires now, and `kairos settings show|set`
// reads and writes kairosd's settings (the QChat Orchestrator and App assistant use both).
test("agent message: a resume schedule that fires now for the agent's task, waiting up to the grace period", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  fake.server.options.handlers.register("agent.get", (_request, body) => (body.agent_id === AGENT
    ? { agent: { agent_id: AGENT, task_id: TASK.task_id, provider: "claude", provider_session_id: "p-1", runtime: { session_id: uuidv7(4), runtime_epoch: 1 } } }
    : fail("E_NOT_FOUND", "no such agent")));
  const r = await command(fake, ["agent", "message", AGENT, "The plan says Postgres; continue with step 3.", "--grace-minutes", "45"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.deepEqual({ ...request.body.schedule }, {
    action: "resume", task_id: TASK.task_id, agent_id: AGENT, title: "Message from QChat", prompt: "The plan says Postgres; continue with step 3.",
    fire_at: iso(NOW), expires_at: iso(NOW + 45 * MIN),
  });
  assert.match(r.out, /schedule\.add done/);
  assert.match(r.out, /resume Lane 2 on KAI-128/);
  const usage = await command(fake, ["agent", "message", AGENT]);
  assert.equal(usage.code, EXIT.usage);
  assert.match(usage.err, /needs the message text/);
  const missing = await command(fake, ["agent", "message", uuidv7(77), "hi"]);
  assert.notEqual(missing.code, EXIT.ok);
  assert.equal(sent(fake, "schedule.add").length, 1);
});

test("settings show lists every setting with its value; settings set changes one known key from JSON or text", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const settings = {
    "capture.enabled": true, "capture.store_user_prompts": true, "placement.enabled": true, "activity.enabled": true,
    "placement.provider": "claude", "placement.model": null, "placement.effort": null, "extraction.provider": null, "extraction.model": null, "extraction.effort": null,
    "qchat.orchestrator.watch": false, "qchat.orchestrator.color": null,
  };
  const updates = [];
  const handlers = fake.server.options.handlers;
  handlers.register("settings.get", () => ({ settings, malformed: false }));
  handlers.register("settings.update", (_request, body) => {
    updates.push(body.changes);
    Object.assign(settings, body.changes);
    return { settings, malformed: false };
  });
  const shown = await command(fake, ["settings", "show"]);
  assert.equal(shown.code, EXIT.ok, shown.err);
  assert.match(shown.out, /^qchat\.orchestrator\.watch\s+false$/m);
  const one = await command(fake, ["settings", "show", "qchat.orchestrator.color", "--json"]);
  assert.equal(one.out, "null\n");
  const on = await command(fake, ["settings", "set", "qchat.orchestrator.watch", "true"]);
  assert.equal(on.code, EXIT.ok, on.err);
  assert.match(on.out, /qchat\.orchestrator\.watch true/);
  await command(fake, ["settings", "set", "qchat.orchestrator.color", "#30d158"]);
  assert.deepEqual(updates, [{ "qchat.orchestrator.watch": true }, { "qchat.orchestrator.color": "#30d158" }], "JSON when it parses, else the text");
  const unknown = await command(fake, ["settings", "set", "no.such.key", "1"]);
  assert.equal(unknown.code, EXIT.failed);
  assert.match(unknown.err, /No setting no\.such\.key/);
  assert.equal(updates.length, 2);
});

// ---- KAI-156 lane A: provider options, launch windows, command schedules ----------------------------

test("add launch with --role, --permissions, --codex-home, and provider args after --: stored in provider_options", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const args = ["-c", "sandbox_workspace_write.network_access=true", "--add-dir", "/Users/me/Documents/ECC"];
  const r = await command(fake, ["schedule", "add", "KAI-128", "PR bot", "Review the PRs", "--at", "02:30", "--provider", "codex", "--role", "orchestrator", "--permissions", "auto", "--codex-home", "/Users/me/.codex", "--", ...args]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.deepEqual(request.body.schedule, {
    action: "launch", task_id: TASK.task_id, title: "PR bot", prompt: "Review the PRs", fire_at: "2026-12-04T07:30:00.000Z",
    provider: "codex", provider_options: { argv: args, codex_home: "/Users/me/.codex", permissions: "auto", role: "orchestrator" },
  });
  assert.match(r.out, /^ {2}options {5}role orchestrator · permissions auto · codex home \/Users\/me\/\.codex · args -c sandbox_workspace_write\.network_access=true --add-dir \/Users\/me\/Documents\/ECC$/m);
  // Claude takes the same flags (no --codex-home); a prompt typed after -- still works as before.
  const claude = await command(fake, ["schedule", "add", "KAI-128", "Lead", "Plan it", "--in", "5", "--role", "engineering", "--permissions", "bypass", "--", "--model", "opus"]);
  assert.equal(claude.code, EXIT.ok, claude.err);
  assert.deepEqual(sent(fake, "schedule.add")[1].body.schedule.provider_options, { argv: ["--model", "opus"], permissions: "bypass", role: "engineering" });
  const legacy = await command(fake, ["schedule", "add", "KAI-128", "Dash", "--in", "5", "--", "--prompt that starts with dashes"]);
  assert.equal(legacy.code, EXIT.ok, legacy.err);
  assert.equal(sent(fake, "schedule.add")[2].body.schedule.prompt, "--prompt that starts with dashes");
  assert.deepEqual(sent(fake, "schedule.add")[2].body.schedule.provider_options, { argv: [] });
});

test("add launch with --window-end and --on-late: the window's end and what a late fire does", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const r = await command(fake, ["schedule", "add", "KAI-128", "Nightly", "Run it", "--at", "23:30", "--window-end", "00:30"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.equal(request.body.schedule.fire_at, "2026-12-04T04:30:00.000Z");
  assert.equal(request.body.schedule.window_end, "2026-12-04T05:30:00.000Z", "HH:mm after the fire time, across midnight");
  assert.equal(request.body.schedule.on_late, "skip");
  assert.match(r.out, /^ {2}window {6}until Fri Dec 4 00:30 EST, then skip$/m);
  const next = await command(fake, ["schedule", "add", "KAI-128", "Once", "Run it", "--at", "2026-12-04 02:30", "--window-end", "2026-12-04 03:00", "--on-late", "next-day"]);
  assert.equal(next.code, EXIT.ok, next.err);
  assert.equal(sent(fake, "schedule.add")[1].body.schedule.on_late, "next_day");
  assert.match(next.out, /then next day$/m);
  const repeat = await command(fake, ["schedule", "add", "KAI-128", "Daily", "Run it", "--at", "02:30", "--every", "1440", "--window-end", "03:00", "--on-late", "skip"]);
  assert.equal(repeat.code, EXIT.ok, repeat.err);
  assert.equal(sent(fake, "schedule.add")[2].body.schedule.window_end, "2026-12-04T08:00:00.000Z");
});

test("add --command: <TASK> <title>, the command after --, an optional --cwd; no prompt; --provider generic is the same", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const r = await command(fake, ["schedule", "add", "KAI-128", "PR gate", "--command", "--cwd", "/Users/me/Documents/bot", "--at", "02:25", "--every", "1440", "--window-end", "02:55", "--", "/usr/bin/env", "node", "gate.mjs", "--dry-run"]);
  assert.equal(r.code, EXIT.ok, r.err);
  const [request] = sent(fake, "schedule.add");
  assert.deepEqual(request.body.schedule, {
    action: "launch", task_id: TASK.task_id, title: "PR gate", fire_at: "2026-12-04T07:25:00.000Z", repeat_every_ms: 1440 * MIN,
    window_end: "2026-12-04T07:55:00.000Z", on_late: "skip",
    provider: "generic", provider_options: { argv: ["/usr/bin/env", "node", "gate.mjs", "--dry-run"], cwd: "/Users/me/Documents/bot" },
  });
  assert.match(r.out, /^ {2}action {6}command KAI-128 · PR gate$/m);
  assert.match(r.out, /^ {2}command {5}cd \/Users\/me\/Documents\/bot && \/usr\/bin\/env node gate\.mjs --dry-run$/m);
  const alias = await command(fake, ["schedule", "add", "KAI-128", "Gate", "--provider", "generic", "--in", "5", "--", "/bin/true"]);
  assert.equal(alias.code, EXIT.ok, alias.err);
  assert.deepEqual(sent(fake, "schedule.add")[1].body.schedule.provider_options, { argv: ["/bin/true"] });

  // The table marks it and shows the command, window, and last outcome under it.
  [...fake.schedule.store.values()][0].outcome_detail = "The command exited 0 after 4s.";
  const list = await command(fake, ["schedule", "list"]);
  assert.equal(list.code, EXIT.ok, list.err);
  assert.match(list.out, /^[0-9a-f-]{36} {2}pending {3}command KAI-128 {4}Fri Dec 4 02:25 EST \(every day\) {2}PR gate$/m);
  assert.match(list.out, /^ {4}command {5}cd \/Users\/me\/Documents\/bot && \/usr\/bin\/env node gate\.mjs --dry-run$/m);
  assert.match(list.out, /^ {4}window {6}until Fri Dec 4 02:55 EST, then skip$/m);
  assert.match(list.out, /^ {4}last {8}The command exited 0 after 4s\.$/m);
  const json = await command(fake, ["schedule", "list", "--json"]);
  assert.equal(json.json().schedules[0].window_end, "2026-12-04T07:55:00.000Z");
  assert.deepEqual(json.json().schedules[0].provider_options, { argv: ["/usr/bin/env", "node", "gate.mjs", "--dry-run"], cwd: "/Users/me/Documents/bot" });
});

test("KAI-156 usage errors: command, resume, and option flags where they do not belong exit 2 and send nothing", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const cases = [
    [["KAI-128", "t", "p", "--command", "--in", "5", "--", "/bin/true"], /--command takes <TASK> <title>/],
    [["KAI-128", "t", "--command", "--in", "5"], /needs the command to run after --/],
    [["KAI-128", "t", "--command", "--in", "5", "--", "--flag"], /start with the command to run/],
    [["KAI-128", "t", "--command", "--cwd", "rel", "--in", "5", "--", "/bin/true"], /--cwd takes an absolute directory/],
    [["KAI-128", "t", "--command", "--role", "engineering", "--in", "5", "--", "/bin/true"], /--role is for an agent launch/],
    [["KAI-128", "t", "--command", "--provider", "claude", "--in", "5", "--", "/bin/true"], /--command takes no --provider/],
    [["KAI-128", "t", "p", "--cwd", "/d", "--in", "5"], /--cwd is for --command/],
    [["KAI-128", "t", "p", "--role", "boss", "--in", "5"], /--role must be engineering or orchestrator/],
    [["KAI-128", "t", "p", "--permissions", "yolo", "--in", "5"], /--permissions for claude must be one of ask, acceptEdits, plan, auto, dontAsk, bypass/],
    [["KAI-128", "t", "p", "--codex-home", "/x", "--in", "5"], /--codex-home needs --provider codex/],
    [["KAI-128", "t", "p", "--provider", "codex", "--codex-home", "x", "--in", "5"], /--codex-home needs --provider codex and an absolute path/],
    [["KAI-128", "t", "p", "--on-late", "skip", "--in", "5"], /--on-late needs --window-end/],
    [["KAI-128", "t", "p", "--window-end", "17:00", "--on-late", "never", "--in", "5"], /--on-late must be skip or next-day/],
    [["KAI-128", "t", "p", "--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--role", "engineering"], /--role is for a launch/],
    [["KAI-128", "t", "p", "--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--window-end", "17:00"], /--window-end is for a launch/],
    [["KAI-128", "t", "p", "--in", "5", "--resume-agent", AGENT, "--grace-minutes", "5", "--", "--model", "x"], /a resume takes no provider arguments/],
  ];
  for (const [args, pattern] of cases) {
    const r = await command(fake, ["schedule", "add", ...args]);
    assert.equal(r.code, EXIT.usage, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, pattern, args.join(" "));
  }
  for (const flag of [["--role", "x"], ["--window-end", "1"], ["--command"], ["--cwd", "/d"]]) {
    const r = await command(fake, ["schedule", "retime", uuidv7(5), "--in", "5", ...flag]);
    assert.equal(r.code, EXIT.usage, flag.join(" "));
  }
  assert.equal(fake.schedule.requests.length, 0);
});

test("KAI-156 lane H: schedule add prints kairosd's option warnings on stderr; --json keeps them in the body", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  fake.schedule.warnings = ["--permissions bypass will not apply: Kairos has not reviewed Codex 0.178.0."];
  const add = ["schedule", "add", "KAI-128", "Bot", "Review.", "--provider", "codex", "--permissions", "bypass", "--in", "5"];
  const human = await command(fake, add);
  assert.equal(human.code, EXIT.ok, human.err);
  assert.equal(human.err, `WARNING: ${fake.schedule.warnings[0]}\n`);
  const json = await command(fake, [...add, "--json"]);
  assert.equal(json.code, EXIT.ok, json.err);
  assert.deepEqual(json.json().response.body.warnings, fake.schedule.warnings);
  assert.equal(json.err, "");
});

test("SCHEDULE_USAGE documents the KAI-156 flags", () => {
  for (const flag of ["--role", "--permissions", "--codex-home", "--window-end", "--on-late skip|next-day", "--command", "--cwd", "-- <provider args...>", "-- <command> [args...]"]) {
    assert.ok(SCHEDULE_USAGE.includes(flag), flag);
  }
  assert.ok(USAGE.includes(SCHEDULE_USAGE));
});

test("KAI-246: list names the Mac's heavy builds, who runs them, why, and rough times", { timeout: 30_000 }, async (t) => {
  const fake = await startSchedules(t);
  const base = { task_id: null, task_key: null, task_title: null, project_id: null, agent_id: null, agent_title: null, provider: null, start_known: true };
  fake.schedule.builds = [
    { ...base, id: "1-1", title: "iPhone app build", kind: "ios", state: "running", ahead: 0, why: null, task_key: "KAI-236", task_title: "Orchestrator controls", provider: "claude", agent_title: "Lane A", queued_at: iso(NOW - 120_000), started_at: iso(NOW - 60_000), expected_start: iso(NOW - 60_000), expected_end: iso(NOW + 420_000), estimate: "own" },
    { ...base, id: "2-1", title: "Drain", kind: "drain", state: "waiting", ahead: 1, why: "Installs merged changes", queued_at: iso(NOW), started_at: null, expected_start: iso(NOW + 420_000), expected_end: iso(NOW + 720_000), estimate: "none" },
  ];
  const { out } = await command(fake, ["schedule", "list"]);
  assert.match(out, new RegExp(String.raw`heavy builds on this ${THIS_HOST} \(one at a time\)`));
  assert.match(out, /Running +≈ .* – .* +KAI-236 iPhone app build {2}\(Claude: Lane A\)/);
  assert.doesNotMatch(out, /Orchestrator controls/, "the task title is not a reason");
  assert.match(out, /Next +Starts ≈ .*, length unknown +Drain {2}\(Kairos \(Drain now\)\)\n +why +Installs merged changes/);
});
