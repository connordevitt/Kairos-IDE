// KAI-159 lane 2: eligibility, the transcript-tail turn state (D5), the auto-resume pass, the
// suspend for restart (D4), and the engine's command handling, on fake ports.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  claudeTurnState, codexTurnState, copilotTurnState, eligibility, findCodexRollout, INTERRUPT_KEYS, kimiTurnState, liveAtStop, MID_TURN_NOTE, noteFor, noteReady, QUESTION_NOTE,
  QUIT_KEYS, readTailLines, RESUME_STAGGER_MS, resumeVerified, runAutoResume, suspendAll, SUSPEND_CANCELLED_AFTER_MS, turnStateOf,
} from "../dist/launch/restart.js";
import { RestartEngine } from "../dist/launch/restart-engine.js";
import { HOST_MAX_SESSIONS, NOTE_ATTEMPTS, NOTE_RETRY_MS, QUEUE_GIVE_UP_MS, QUEUE_RETRY_MS } from "../dist/launch/restart.js";
import { PAUSE_MID_TURN_NOTE, PAUSE_QUESTION_NOTE, PAUSE_RESUME_MAX_AGE_MS } from "../dist/launch/restart.js";
import { takeStopMarker, writeStopMarker, assessCrashLoop } from "../dist/state.js";
import { layoutFor } from "../dist/paths.js";
import { loadManifest, selectEntry } from "@kairos/providers";
import { THIS_HOST } from "@kairos/domain/host";

const NOW = 1_800_000_000_000;
const candidate = (extra = {}) => ({
  session_id: "s1", runtime_epoch: 1, runtime_id: "r1", agent_id: "a1", task_id: "t1", state: "sleeping", ended: "runtime_lost", exit_json: null,
  terminating: 0, updated_at: NOW, provider: "codex", provider_session_id: "01a24e53-1bb1-73d9-a4ee-450b4b7113b6", task_status: "in-progress",
  agent_resolution: null, workspace_state: "ready", cwd: "/w", provider_home: null, version: "0.165.0", entry: null, suspend: null, ...extra,
});
const ctx = (extra = {}) => ({ startedAt: NOW - 1, bootAt: NOW - 5_000, marker: null, stopAt: NOW - 60_000, ...extra });

test("eligibility: live at the stop, setting on, open task, unresolved agent, ready workspace, verified resume, a conversation", () => {
  const c = candidate();
  assert.deepEqual(eligibility(c, "host_lost", true, true), { eligible: true });
  assert.deepEqual(eligibility(c, null, true, true), { eligible: false, reason: "not_live_at_stop" });
  assert.deepEqual(eligibility(c, "host_lost", false, true), { eligible: false, reason: "setting_off" });
  for (const status of ["resolved", "cancelled"]) assert.deepEqual(eligibility(candidate({ task_status: status }), "host_lost", true, true), { eligible: false, reason: "task_closed" });
  assert.deepEqual(eligibility(candidate({ task_status: "qa" }), "host_lost", true, true), { eligible: true });
  assert.deepEqual(eligibility(candidate({ agent_resolution: "completed" }), "host_lost", true, true), { eligible: false, reason: "agent_resolved" });
  assert.deepEqual(eligibility(candidate({ workspace_state: "missing" }), "host_lost", true, true), { eligible: false, reason: "workspace_not_ready" });
  assert.deepEqual(eligibility(c, "host_lost", true, false), { eligible: false, reason: "resume_unverified" });
  assert.deepEqual(eligibility(candidate({ provider_session_id: null }), "host_lost", true, true), { eligible: false, reason: "no_conversation" });
  assert.deepEqual(eligibility(candidate({ state: "cancelled" }), "suspended", true, true), { eligible: false, reason: "not_resumable" });
});

test("resume by conversation id: the resume intent's own check (lane 1's resumeMode), for all three providers' shipped entries", () => {
  const manifest = loadManifest();
  for (const [provider, version] of [["codex", "0.165.0"], ["claude", "2.1.337"], ["kimi", "2.9.0"]]) {
    assert.equal(resumeVerified({ provider, entry: selectEntry(manifest, provider, version, "macos") }), true, provider);
  }
  assert.equal(resumeVerified({ provider: "codex", entry: null }), false, "no recorded launch entry");
  assert.equal(resumeVerified({ provider: "claude", entry: selectEntry(manifest, "codex", "0.165.0", "macos") }), false, "another provider's entry");
  const generic = selectEntry(manifest, "generic", "0", "macos");
  if (generic) assert.equal(resumeVerified({ provider: "generic", entry: generic }), false, "a generic relaunch is not a conversation resume");
});

test("liveAtStop: a signal death needs restart evidence and the window; a suspend wins; terminating is a user stop", () => {
  const killed = candidate({ state: "failed", ended: null, exit_json: JSON.stringify({ reason: "killed", signal: "SIGTERM" }), updated_at: NOW - 60_500 });
  assert.equal(liveAtStop(killed, ctx()), "signal", "rebooted since, 0.5 s before the stop");
  assert.equal(liveAtStop(killed, ctx({ bootAt: NOW - 70_000 })), null, "no reboot and no marker");
  assert.equal(liveAtStop(killed, ctx({ bootAt: NOW - 70_000, marker: { at: NOW - 60_000, signal: "SIGTERM", pid: 1 } })), "signal", "kairosd's own stop marker");
  const exited143 = candidate({ state: "sleeping", ended: null, exit_json: JSON.stringify({ reason: "exited", exit_code: 143 }), updated_at: NOW - 59_000 });
  assert.equal(liveAtStop(exited143, ctx()), "signal");
  const exited0 = candidate({ state: "sleeping", ended: null, exit_json: JSON.stringify({ reason: "exited", exit_code: 0 }), updated_at: NOW - 59_000 });
  assert.equal(liveAtStop(exited0, ctx()), null, "a clean exit near a restart was the agent's own");
  assert.equal(liveAtStop({ ...killed, terminating: 1 }, ctx()), null);
  const suspended = candidate({ state: "sleeping", ended: null, exit_json: JSON.stringify({ reason: "terminated" }), suspend: { at: NOW - 65_000, reason: "restart", turn: "idle" } });
  assert.equal(liveAtStop(suspended, ctx()), "suspended");
});

test("turn state from transcript tails: Claude, Codex, Kimi", () => {
  const j = (o) => JSON.stringify(o);
  const ask = j({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "AskUserQuestion" }] } });
  const tool = j({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash" }] } });
  const result = j({ type: "user", message: { content: [{ type: "tool_result" }] }, toolUseResult: {} });
  const end = j({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
  const duration = j({ type: "system", subtype: "turn_duration" });
  const interrupted = j({ type: "user", message: { content: [{ type: "text", text: "[Request interrupted by user]" }] } });
  assert.equal(claudeTurnState([tool, result, end, duration, j({ type: "last-prompt" })]), "idle");
  assert.equal(claudeTurnState([end, tool]), "mid_turn");
  assert.equal(claudeTurnState([tool, result]), "mid_turn");
  assert.equal(claudeTurnState([end, ask]), "question");
  assert.equal(claudeTurnState([tool, interrupted]), "idle");
  assert.equal(claudeTurnState([j({ type: "user", message: { content: "fix the bug" } }), "{\"type\":\"assist"]), "mid_turn", "a half-written last line is skipped");
  assert.equal(claudeTurnState([]), "unknown");

  const ev = (type) => j({ type: "event_msg", payload: { type } });
  assert.equal(codexTurnState([ev("task_started"), ev("token_count"), ev("task_complete")]), "idle");
  assert.equal(codexTurnState([ev("task_complete"), ev("task_started"), ev("exec_command_begin")]), "mid_turn");
  assert.equal(codexTurnState([ev("turn_started"), ev("turn_aborted")]), "idle");

  const k = (type, extra = {}) => j({ agentId: "main", type, ...extra });
  assert.equal(kimiTurnState([k("turn.prompt"), k("turn.ended", { reason: "completed" })]), "idle");
  assert.equal(kimiTurnState([k("turn.prompt"), k("context.append_loop_event", { event: { type: "step.begin" } })]), "mid_turn");
  assert.equal(kimiTurnState([k("turn.prompt"), k("interaction.request", { kind: "question" })]), "question");

  assert.equal(noteFor("mid_turn"), MID_TURN_NOTE);
  assert.equal(noteFor("question"), QUESTION_NOTE);
  assert.equal(noteFor("idle"), null, "an idle agent spends no tokens");
  assert.equal(noteFor("unknown"), null);
  assert.match(MID_TURN_NOTE, new RegExp(String.raw`^A ${THIS_HOST} restart interrupted your last turn; check what was running \(tests, builds, git state\) and continue\.$`));
});

test("transcripts are found on disk: a Claude project file and a Codex rollout by thread id; the tail drops a partial first line", (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-restart-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = "/Users/x/work tree";
  const conv = "c993585b-0739-439a-b1a1-ccda2545f33a";
  mkdirSync(join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-")), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${conv}.jsonl`),
    `${JSON.stringify({ type: "user", message: { content: "go" } })}\n${JSON.stringify({ type: "assistant", message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Bash" }] } })}\n`);
  assert.equal(turnStateOf({ provider: "claude", provider_session_id: conv, provider_home: null, cwd, session_id: "s", runtime_epoch: 1 }, home), "mid_turn");
  const thread = "01a24e53-3295-7773-a871-019dae5dc536";
  mkdirSync(join(home, ".codex", "sessions", "2026", "12", "06"), { recursive: true });
  mkdirSync(join(home, ".codex", "sessions", "2026", "12", "07"), { recursive: true });
  const rollout = join(home, ".codex", "sessions", "2026", "12", "06", `rollout-2026-12-06T21-26-45-${thread}.jsonl`);
  writeFileSync(rollout, `${JSON.stringify({ type: "event_msg", payload: { type: "task_started" } })}\n${JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } })}\n`);
  assert.equal(findCodexRollout(join(home, ".codex"), thread), rollout);
  assert.equal(turnStateOf({ provider: "codex", provider_session_id: thread, provider_home: null, cwd, session_id: "s", runtime_epoch: 1 }, home), "idle");
  assert.equal(turnStateOf({ provider: "codex", provider_session_id: "01a24e53-0000-7000-8000-000000000000", provider_home: null, cwd, session_id: "s", runtime_epoch: 1 }, home), "unknown");
  const big = join(home, "big.jsonl");
  writeFileSync(big, `${"x".repeat(100)}\n{"a":1}\n{"b":2}\n`);
  assert.deepEqual(readTailLines(big, 16), ["{\"a\":1}", "{\"b\":2}"]);
});

// KAI-247: Codex marks only a turn's start and end, so a long turn's start lies far before the tail.
test("a turn that wrote more than the transcript tail is still read: every provider's log is read further back until it answers", (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-long-turn-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const j = (o) => JSON.stringify(o);
  const big = "x".repeat(700 * 1024);
  const thread = "01a00000-0000-7000-8000-000000000247";
  const day = join(home, ".codex", "sessions", "2026", "12", "16");
  mkdirSync(day, { recursive: true });
  const rollout = join(day, `rollout-2026-12-16T12-00-00-${thread}.jsonl`);
  const of = (provider, id) => turnStateOf({ provider, provider_session_id: id, provider_home: null, cwd: "/w", session_id: "s", runtime_epoch: 1 }, home);
  const ev = (type) => j({ type: "event_msg", payload: { type } });
  // Output that quotes a turn event is not one.
  const output = j({ type: "response_item", payload: { type: "custom_tool_call_output", output: `${ev("task_complete")}${big}` } });
  const write = (lines) => writeFileSync(rollout, `${lines.join("\n")}\n`);
  write([ev("task_started"), ev("task_complete"), ev("task_started"), ...Array(5).fill(output), ev("token_count")]);
  assert.equal(of("codex", thread), "mid_turn", "3.5 MB into its turn");
  write([ev("task_started"), ...Array(5).fill(output), ev("turn_aborted"), output]);
  assert.equal(of("codex", thread), "idle");
  write([output, output]);
  assert.equal(of("codex", thread), "unknown", "the whole file has no turn event");

  // One record larger than the tail leaves no whole line in it.
  const conv = "01a24e53-1bb1-73d9-a4ee-450b4b7113b6";
  const claude = join(home, ".claude", "projects", "-w");
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, `${conv}.jsonl`), `${j({ type: "user", message: { content: "go" } })}\n${j({ type: "user", message: { content: [{ type: "tool_result", content: big }] }, toolUseResult: {} })}\n`);
  assert.equal(of("claude", conv), "mid_turn");

  // Copilot: a turn_end whose message lies before the tail may be one tool step, not the turn's end.
  const start = j({ type: "assistant.turn_start", data: {} });
  const message = j({ type: "assistant.message", data: { toolRequests: [{ name: "bash" }] } });
  const done = j({ type: "tool.execution_complete", data: { result: big } });
  const end = j({ type: "assistant.turn_end", data: {} });
  assert.equal(copilotTurnState([done, end], false), "unknown", "cut before the message");
  assert.equal(copilotTurnState([start, message, done, end]), "mid_turn");
  assert.equal(copilotTurnState([start, j({ type: "assistant.message", data: {} }), end], false), "idle");
});

test("noteReady: the note waits for the new generation's output to settle; an input box left from the paused screen is no sign", async () => {
  const at = { now: 0, head: 1, state: "waiting_input", box: true };
  const ready = noteReady({ state: async () => at.state, headSeq: async () => at.head, box: async () => at.box, now: () => at.now });
  assert.equal(await ready(), false, "Kimi's old box shows at once; nothing new is drawn yet");
  Object.assign(at, { now: 3_000, head: 40 });
  assert.equal(await ready(), false, "drawing");
  at.now = 5_500;
  assert.equal(await ready(), false, "quiet for 2.5 s");
  Object.assign(at, { now: 6_100, box: false });
  assert.equal(await ready(), false, "settled without its box");
  at.box = true;
  assert.equal(await ready(), true);
  at.state = "running";
  assert.equal(await ready(), false, "the user typed first");
  let now = 0;
  const codex = noteReady({ state: async () => "waiting_input", headSeq: async () => 7, now: () => now });
  assert.equal(await codex(), false);
  now = 5_000;
  assert.equal(await codex(), true, "no box to read: quiet is enough");
});

function resumePorts(list, extra = {}) {
  const log = [];
  return {
    log,
    ports: {
      settingOn: () => true,
      candidates: async () => list.map((c) => ({ ...c })),
      reclassify: async (c, why) => { log.push(["reclassify", c.session_id, why]); return true; },
      resume: async (c) => { log.push(["resume", c.session_id]); return { session_id: c.session_id, runtime_epoch: c.runtime_epoch + 1 }; },
      note: async (key, provider, text) => { log.push(["note", key.session_id, key.runtime_epoch, text]); return "sent"; },
      turnState: (c) => (c.session_id === "busy" ? "mid_turn" : c.session_id === "asking" ? "question" : "idle"),
      sleep: async (ms) => { log.push(["sleep", ms]); },
      trace: () => {},
      verified: () => true,
      ...extra,
    },
  };
}

test("auto-resume: classify first, resume eligible sessions staggered (mid-turn, then question, then newest), note only mid-turn and question agents", async () => {
  const killed = candidate({ session_id: "kimi", state: "failed", ended: null, exit_json: JSON.stringify({ reason: "killed", signal: "SIGTERM" }), updated_at: NOW - 60_200 });
  const list = [
    candidate({ session_id: "idle" }),
    candidate({ session_id: "busy" }),
    candidate({ session_id: "asking" }),
    killed,
    candidate({ session_id: "resolved", agent_resolution: "closed" }),
    candidate({ session_id: "old", updated_at: NOW - 3_600_000 }), // a host loss from an earlier start
  ];
  const { ports, log } = resumePorts(list);
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.resumed, ["busy", "asking", "idle", "kimi"], "idle (updated at the stop) is newer than kimi (60.2 s before)");
  assert.deepEqual(summary.queued, []);
  assert.equal(summary.reclassified, 1);
  assert.equal(summary.live_at_stop, 5);
  assert.deepEqual(summary.skipped, { agent_resolved: 1 });
  assert.deepEqual(log.filter((e) => e[0] === "sleep").map((e) => e[1]), [RESUME_STAGGER_MS, RESUME_STAGGER_MS, RESUME_STAGGER_MS]);
  assert.deepEqual(log.filter((e) => e[0] === "note").map((e) => [e[1], e[2], e[3]]), [["busy", 2, MID_TURN_NOTE], ["asking", 2, QUESTION_NOTE]]);
  assert.deepEqual(log.find((e) => e[0] === "reclassify"), ["reclassify", "kimi", "signal"]);
  assert.deepEqual(summary.noted.sort(), ["asking", "busy"]);
});

test("auto-resume asks for the turn as of an end that was seen: a recorded exit, the stop marker, or a watched host loss", async () => {
  const ends = {};
  const before = NOW - 60_200;
  const list = [candidate({ session_id: "lost", updated_at: NOW + 5 }), candidate({ session_id: "killed", state: "failed", ended: null, exit_json: JSON.stringify({ reason: "killed", signal: "SIGTERM" }), updated_at: before })];
  const { ports } = resumePorts(list, { turnState: async (c, endedAt) => { ends[c.session_id] = endedAt; return "idle"; } });
  await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(ends, { lost: Infinity, killed: before }, "after a power loss the stop is only the last journal write");
  await runAutoResume(ports, ctx({ marker: { at: NOW - 60_000, signal: "SIGTERM", pid: 1 } }), "startup", { since: 0 });
  assert.deepEqual(ends, { lost: NOW - 60_000, killed: before });
  await runAutoResume(ports, ctx({ startedAt: NOW, stopAt: NOW }), "host_lost", { since: 0 });
  assert.equal(ends.lost, NOW);
});

test("auto-resume with the setting off resumes nothing but still reclassifies (an OS stop is never failed)", async () => {
  const killed = candidate({ session_id: "kimi", state: "failed", ended: null, exit_json: JSON.stringify({ reason: "killed", signal: "SIGTERM" }), updated_at: NOW - 60_200 });
  const { ports, log } = resumePorts([killed, candidate()], { settingOn: () => false });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.resumed, []);
  assert.equal(summary.reclassified, 1);
  assert.deepEqual(summary.skipped, { setting_off: 2 });
  assert.equal(log.filter((e) => e[0] === "resume").length, 0);
});

test("auto-resume: a suspended agent's turn comes from its suspend record; a failed resume is reported and the pass goes on", async () => {
  const suspended = candidate({ session_id: "susp", ended: null, exit_json: JSON.stringify({ reason: "terminated" }), suspend: { at: NOW - 61_000, reason: "restart", turn: "mid_turn" } });
  const { ports, log } = resumePorts([candidate({ session_id: "bad" }), suspended], {
    resume: async (c) => { if (c.session_id === "bad") throw Object.assign(new Error("x"), { error: { message: "the host still runs this session" } }); log.push(["resume", c.session_id]); return { session_id: c.session_id, runtime_epoch: 2 }; },
  });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.failed, [{ session_id: "bad", message: "the host still runs this session" }]);
  assert.deepEqual(summary.resumed, ["susp"]);
  assert.deepEqual(log.filter((e) => e[0] === "note").map((e) => e[1]), ["susp"], "the interrupt ended its turn; the record kept mid_turn");
});

test("auto-resume: a D5 note that was not sent is retried NOTE_RETRY_MS apart, up to NOTE_ATTEMPTS; an unknown outcome never is", async () => {
  const outcomes = { busy: ["not_sent", "not_sent", "sent"], asking: ["unknown"], stuck: ["not_sent", "not_sent", "not_sent", "sent"] };
  const { ports, log } = resumePorts([candidate({ session_id: "busy" }), candidate({ session_id: "asking" }), candidate({ session_id: "stuck" })], {
    turnState: (c) => (c.session_id === "asking" ? "question" : "mid_turn"),
    note: async (key) => { log.push(["note", key.session_id]); return outcomes[key.session_id].shift(); },
  });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  const tries = (id) => log.filter((e) => e[0] === "note" && e[1] === id).length;
  assert.equal(tries("busy"), 3);
  assert.equal(tries("asking"), 1, "unknown: it may have been typed, so it is not typed again");
  assert.equal(tries("stuck"), NOTE_ATTEMPTS);
  assert.deepEqual(summary.noted, ["busy"]);
  assert.equal(log.filter((e) => e[0] === "sleep" && e[1] === NOTE_RETRY_MS).length, 2 + (NOTE_ATTEMPTS - 1));
});

test("auto-resume at the PTY host's session cap: resumes until it is full, then queues the rest in priority order", async () => {
  let live = HOST_MAX_SESSIONS - 2;
  const traces = [];
  const list = [
    candidate({ session_id: "idle-old" }),
    candidate({ session_id: "idle-new", updated_at: NOW + 10 }),
    candidate({ session_id: "busy" }),
    candidate({ session_id: "asking" }),
  ];
  const { ports } = resumePorts(list, {
    liveCount: async () => live,
    resume: async (c) => { live += 1; return { session_id: c.session_id, runtime_epoch: 2 }; },
    trace: (event, fields) => traces.push([event, fields]),
  });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.resumed, ["busy", "asking"], "the two free slots go to the mid-turn and the questioning agent");
  assert.deepEqual(summary.queued.map((q) => q.session_id), ["idle-new", "idle-old"]);
  assert.deepEqual(summary.failed, [], "a full host is a wait, not a failure");
  const queued = traces.filter(([event]) => event === "restart.resume_queued").map(([, f]) => [f.session_id, f.position, f.live, f.capacity]);
  assert.deepEqual(queued, [["idle-new", 1, HOST_MAX_SESSIONS, HOST_MAX_SESSIONS], ["idle-old", 2, HOST_MAX_SESSIONS, HOST_MAX_SESSIONS]]);
});

test("KAI-178: auto-resume follows the cap in force, read once a pass; a cap it cannot read falls back to 64", async () => {
  let reads = 0;
  const rows = [candidate({ session_id: "a", updated_at: NOW + 2 }), candidate({ session_id: "b", updated_at: NOW + 1 }), candidate({ session_id: "c", updated_at: NOW })];
  let live = 94;
  const { ports } = resumePorts(rows, { liveCount: async () => live, capacity: async () => { reads += 1; return 96; } });
  const resume = ports.resume;
  ports.resume = async (c) => { live += 1; return resume(c); };
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.equal(summary.resumed.length, 2, "94 live of 96: two fit, past the old 64");
  assert.equal(summary.queued.length, 1);
  assert.equal(reads, 1);
  const lost = resumePorts([candidate({ session_id: "a" })], { liveCount: async () => 64, capacity: async () => { throw new Error("no host"); } });
  assert.equal((await runAutoResume(lost.ports, ctx(), "startup", { since: 0 })).queued.length, 1);
});

test("auto-resume: a resume the host refuses with E_LIMIT_SESSIONS (another launch took the slot) queues it and the rest", async () => {
  const { ports } = resumePorts([candidate({ session_id: "busy" }), candidate({ session_id: "idle" })], {
    liveCount: async () => 10,
    resume: async () => { throw Object.assign(new Error("x"), { error: { message: "E_LIMIT_SESSIONS: at max_sessions 64" } }); },
  });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.resumed, []);
  assert.deepEqual(summary.failed, []);
  assert.deepEqual(summary.queued.map((q) => q.session_id), ["busy", "idle"]);
});

test("auto-resume: kairosd's own room check (KAI-166: code E_LIMIT_SESSIONS, a readable message) queues too", async () => {
  const { ports } = resumePorts([candidate({ session_id: "busy" }), candidate({ session_id: "idle" })], {
    liveCount: async () => 10,
    resume: async () => { throw Object.assign(new Error("x"), { error: { code: "E_LIMIT_SESSIONS", message: "The terminal host is full: 64 of 64 agent sessions are running, so nothing was started." } }); },
  });
  const summary = await runAutoResume(ports, ctx(), "startup", { since: 0 });
  assert.deepEqual(summary.resumed, []);
  assert.deepEqual(summary.failed, [], "a cap refusal is never a failure");
  assert.deepEqual(summary.queued.map((q) => q.session_id), ["busy", "idle"]);
});

test("the engine retries queued resumes every QUEUE_RETRY_MS; a queued session resumed by hand or now ineligible leaves the queue", async () => {
  let live = HOST_MAX_SESSIONS;
  let now = NOW;
  const timers = [];
  const traces = [];
  // Three host losses found at startup (runtime_lost, recorded by startup reconcile), newest first.
  const rows = new Map([
    ["a", candidate({ session_id: "a", updated_at: NOW + 2 })],
    ["b", candidate({ session_id: "b", updated_at: NOW + 1 })],
    ["c", candidate({ session_id: "c", updated_at: NOW })],
  ]);
  const resumed = [];
  const { ports } = resumePorts([], {
    candidates: async () => [...rows.values()].map((c) => ({ ...c })),
    liveCount: async () => live,
    resume: async (c) => { resumed.push(c.session_id); live += 1; rows.delete(c.session_id); return { session_id: c.session_id, runtime_epoch: 2 }; },
  });
  const e = new RestartEngine({
    resume: ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => NOW - 60_000, settled: async () => {}, running: () => true,
    trace: (event, fields) => traces.push([event, fields]), now: () => now,
    timer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return () => { t.live = false; }; },
  });
  const first = await e.startup(NOW, null);
  assert.deepEqual(first.queued.map((q) => q.session_id), ["a", "b", "c"], "the host is full: all three wait");
  assert.deepEqual(e.queued(), ["a", "b", "c"]);
  assert.equal(timers.at(-1).ms, QUEUE_RETRY_MS);
  const fire = async () => {
    const t = timers.filter((x) => x.live).at(-1);
    t.live = false;
    t.fn();
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  };
  // "c" is resumed by hand (its row is live again, so no longer a candidate); one slot frees.
  rows.delete("c");
  live -= 1;
  now += QUEUE_RETRY_MS;
  await fire();
  assert.deepEqual(resumed, ["a"], "one slot: the first in line");
  assert.deepEqual(e.queued(), ["b"], "c left the queue: resumed by hand");
  assert.ok(traces.some(([event, f]) => event === "restart.queue_left" && f.session_id === "c" && f.resumed === false));
  // A queued row that no longer looks live at the stop (a failed spawn rewrote it as failed): the queue still holds its claim.
  Object.assign(rows.get("b"), { ended: null, state: "failed", exit_json: JSON.stringify({ reason: "exited", exit_code: 1 }), updated_at: now });
  live -= 1;
  now += QUEUE_RETRY_MS;
  await fire();
  assert.deepEqual(resumed, ["a", "b"]);
  assert.deepEqual(e.queued(), []);
  assert.equal(timers.filter((x) => x.live).length, 0, "an empty queue sets no timer");
  e.stop();
});

test("a queued resume keeps the turn its first pass read, when the end was still known", async () => {
  let live = HOST_MAX_SESSIONS;
  const timers = []; const asked = [];
  const { ports, log } = resumePorts([candidate({ session_id: "a" })], {
    liveCount: async () => live,
    turnState: async (c, endedAt) => { asked.push(endedAt); return endedAt === Infinity ? "idle" : "mid_turn"; },
  });
  const e = new RestartEngine({
    resume: ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => null, settled: async () => {}, running: () => true,
    trace: () => {}, now: () => NOW, timer: (fn) => { timers.push(fn); return () => {}; },
  });
  await e.startup(NOW, { at: NOW - 60_000, signal: "SIGTERM", pid: 1 });
  assert.deepEqual(e.queued(), ["a"]);
  live -= 1;
  timers.at(-1)();
  for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [NOW - 60_000], "read once");
  assert.deepEqual(log.filter((x) => x[0] === "note").map((x) => x[3]), [MID_TURN_NOTE]);
  e.stop();
});

test("a queued agent resumed by hand since has its new generation's turn read; our own refused resume keeps the old one", async () => {
  const run = async (between, extra) => {
    const row = candidate({ session_id: "a" });
    const world = { live: HOST_MAX_SESSIONS, row };
    const timers = []; const asked = [];
    const { ports, log } = resumePorts([], {
      candidates: async () => [{ ...row }], liveCount: async () => world.live,
      turnState: async (c) => { asked.push(c.runtime_epoch); return c.runtime_epoch === 1 ? "mid_turn" : "idle"; }, ...extra(world),
    });
    const e = new RestartEngine({
      resume: ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => null, settled: async () => {}, running: () => true,
      trace: () => {}, now: () => NOW, timer: (fn) => { timers.push(fn); return () => {}; },
    });
    const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
    await e.startup(NOW, { at: NOW - 60_000, signal: "SIGTERM", pid: 1 });
    assert.deepEqual(e.queued(), ["a"]);
    await between({ e, world, timers, settle });
    e.stop();
    return { asked, notes: log.filter((x) => x[0] === "note").map((x) => x[3]), queue: e.queued() };
  };
  // Resumed by hand (epoch 2), finished, and then the host is lost before the queue's retry.
  const byHand = await run(async ({ e, world, timers, settle }) => {
    Object.assign(world.row, { runtime_epoch: 2, updated_at: NOW + 1 });
    world.live = 0;
    e.hostLost(NOW); timers.at(-1)(); await settle();
  }, () => ({}));
  assert.deepEqual(byHand, { asked: [1, 2], notes: [], queue: [] }, "a finished agent is not told to continue");
  // The count said there was room, but the host refused at its cap; the pipeline wrote epoch 2 as failed.
  for (const writes of [true, false]) {
    const refused = await run(async ({ world, timers, settle }) => { world.full = false; timers.at(-1)(); await settle(); }, (world) => {
      world.live = 0; world.full = true;
      return { resume: async (c) => {
        if (!world.full) return { session_id: c.session_id, runtime_epoch: c.runtime_epoch + 1 };
        if (!writes) throw { error: { code: "E_LIMIT_SESSIONS", message: "the host is full", details: { used: 64, max: 64 } } };
        Object.assign(world.row, { runtime_epoch: 2, state: "failed", ended: null });
        throw { error: { code: "E_SPAWN_FAILED", message: "E_LIMIT_SESSIONS: full", details: { session: { session_id: "a", runtime_epoch: 2 }, cause: { code: "E_SPAWN_FAILED" } } } };
      } };
    });
    assert.deepEqual(refused, { asked: [1], notes: [MID_TURN_NOTE], queue: [] }, writes ? "a new epoch was written" : "nothing was written");
  }
});

test("the engine drops a queued resume after QUEUE_GIVE_UP_MS", async () => {
  let now = NOW;
  const timers = [];
  const traces = [];
  const { ports } = resumePorts([candidate({ session_id: "a", updated_at: NOW })], { liveCount: async () => HOST_MAX_SESSIONS });
  const e = new RestartEngine({
    resume: ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => NOW - 60_000, settled: async () => {}, running: () => true,
    trace: (event, fields) => traces.push([event, fields]), now: () => now,
    timer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return () => { t.live = false; }; },
  });
  await e.startup(NOW, null);
  assert.deepEqual(e.queued(), ["a"]);
  now += QUEUE_GIVE_UP_MS;
  const t = timers.filter((x) => x.live).at(-1);
  t.live = false;
  t.fn();
  for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r));
  assert.deepEqual(e.queued(), []);
  assert.ok(traces.some(([event, f]) => event === "restart.queue_gave_up" && f.session_id === "a"));
  e.stop();
});

/** A fake clock whose sleepers wake in time order, one macrotask apart, so concurrent closures interleave. */
function fakeClock() {
  let now = 0;
  const sleepers = [];
  let pumping = false;
  const pump = () => {
    if (pumping) return;
    pumping = true;
    setImmediate(function step() {
      if (sleepers.length === 0) { pumping = false; return; }
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers.shift();
      now = Math.max(now, next.at);
      next.resolve();
      setImmediate(step);
    });
  };
  return {
    now: () => now,
    sleep: (ms) => new Promise((resolve) => { sleepers.push({ at: now + ms, resolve }); pump(); }),
  };
}

function suspendPorts(targets, behavior) {
  const clock = fakeClock();
  const state = new Map(targets.map((t) => [t.session_id, { ended: behavior[t.session_id] === "gone", prompt: false }]));
  const log = [];
  const ports = {
    live: async () => targets,
    record: async (t, reason, turn) => { log.push(["record", t.session_id, reason, turn]); return true; },
    turnState: async (t) => (t.session_id === "busy" ? "mid_turn" : "idle"),
    keys: async (t, keys) => {
      log.push(["keys", t.session_id, keys]);
      if (keys === INTERRUPT_KEYS[t.provider]) state.get(t.session_id).prompt = true;
      if (keys === "\r" && behavior[t.session_id] === "confirm") state.get(t.session_id).ended = true;
    },
    type: async (t, text) => { log.push(["type", t.session_id, text]); if (behavior[t.session_id] === "quits") state.get(t.session_id).ended = true; },
    ended: async (t) => state.get(t.session_id).ended,
    atPrompt: async (t) => state.get(t.session_id).prompt,
    terminate: async (t, grace) => { log.push(["terminate", t.session_id, grace]); state.get(t.session_id).ended = true; },
    flush: async () => { log.push(["flush"]); },
    now: clock.now,
    sleep: clock.sleep,
    trace: () => {},
  };
  return { ports, log, clock: clock.now };
}

test("suspend: interrupt, wait for the prompt, quit, and the CLI ends on its own; a stuck one is terminated; all before the deadline", async () => {
  const targets = [
    { session_id: "codex", runtime_epoch: 1, provider: "codex" },
    { session_id: "busy", runtime_epoch: 3, provider: "kimi" },
    { session_id: "claude", runtime_epoch: 1, provider: "claude" },
    { session_id: "stuck", runtime_epoch: 1, provider: "codex" },
    { session_id: "gone", runtime_epoch: 1, provider: "codex" },
  ];
  const { ports, log, clock } = suspendPorts(targets, { codex: "quits", busy: "quits", claude: "confirm", stuck: "stays", gone: "gone" });
  const result = await suspendAll(ports, "restart", 10_000);
  assert.deepEqual(result, { suspended: 3, forced: 1, already_ended: 1 });
  assert.ok(clock() < 10_000, `answered at ${clock()} ms`);
  const of = (id) => log.filter((e) => e[1] === id).map((e) => e[0] === "keys" ? `keys:${JSON.stringify(e[2])}` : e[0] === "type" ? `type:${e[2]}` : e[0]);
  assert.deepEqual(of("codex"), ["record", "keys:\"\\u001b\"", "type:/quit"]);
  assert.deepEqual(of("busy"), ["record", "keys:\"\\u0003\"", "type:/exit"]);
  assert.deepEqual(of("claude"), ["record", "keys:\"\\u001b\"", "type:/exit", "keys:\"\\r\""], "Claude's background-work dialog is confirmed");
  assert.deepEqual(of("stuck"), ["record", "keys:\"\\u001b\"", "type:/quit", "terminate"]);
  assert.deepEqual(of("gone"), []);
  assert.deepEqual(log.find((e) => e[0] === "record" && e[1] === "busy"), ["record", "busy", "restart", "mid_turn"], "the turn is read before the interrupt");
  assert.deepEqual(log.at(-1), ["flush"]);
  assert.equal(QUIT_KEYS.claude.text, "/exit");
});

test("suspend: Antigravity at an edit approval is terminated, never typed at: Esc does not close it and Enter would accept the edit (KAI-305)", async () => {
  const targets = ["edit", "idle"].map((session_id) => ({ session_id, runtime_epoch: 1, provider: "antigravity" }));
  const { ports, log, clock } = suspendPorts(targets, { edit: "stays", idle: "quits" });
  const { atPrompt } = ports;
  ports.atPrompt = async (t) => t.session_id !== "edit" && atPrompt(t);
  assert.deepEqual(await suspendAll(ports, "pause", 10_000), { suspended: 1, forced: 1, already_ended: 0 });
  assert.ok(clock() < 10_000, `answered at ${clock()} ms`);
  const of = (id) => log.filter((e) => e[1] === id).map((e) => e[0]);
  assert.deepEqual(of("edit"), ["record", "keys", "terminate"]);
  assert.deepEqual(of("idle"), ["record", "keys", "type"]);
});

test("suspend: closures still running at the deadline count as forced and the answer still comes in time", async () => {
  const targets = [{ session_id: "slow", runtime_epoch: 1, provider: "codex" }];
  const { ports, clock } = suspendPorts(targets, { slow: "stays" });
  // The interrupt hangs: its write never acknowledges.
  ports.keys = () => new Promise(() => {});
  const result = await suspendAll(ports, "shutdown", 2_000);
  assert.deepEqual(result, { suspended: 0, forced: 1, already_ended: 0 });
  assert.ok(clock() <= 2_000, `answered at ${clock()} ms`);
});

function engine(extra = {}) {
  const timers = [];
  const traces = [];
  const passes = [];
  const { ports } = suspendPorts([{ session_id: "a", runtime_epoch: 1, provider: "codex" }], { a: "quits" });
  const e = new RestartEngine({
    resume: { ...resumePorts([]).ports, candidates: async (since) => { passes.push(since); return []; } },
    suspend: ports,
    lastEventBefore: async () => null,
    settled: async () => {},
    running: () => true,
    trace: (event, fields) => traces.push([event, fields]),
    now: () => NOW,
    timer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return () => { t.live = false; }; },
    ...extra,
  });
  return { e, timers, traces, passes };
}

test("session.suspend_for_restart validates its body and is idempotent by command_id", async () => {
  const { e, timers } = engine();
  const code = async (p) => { try { await p; return "ok"; } catch (error) { return error.error.code; } };
  assert.equal(await code(e.suspend({ reason: "restart" })), "E_SCHEMA");
  assert.equal(await code(e.suspend({ command_id: "c", reason: "nap" })), "E_SCHEMA");
  assert.equal(await code(e.suspend({ command_id: "c", reason: "restart", deadline_ms: 999 })), "E_SCHEMA");
  assert.equal(await code(e.suspend({ command_id: "c", reason: "restart", deadline_ms: 15_001 })), "E_SCHEMA");
  const first = await e.suspend({ command_id: "c", reason: "restart" });
  assert.deepEqual(first, { suspended: 1, forced: 0, already_ended: 0 });
  assert.equal(await e.suspend({ command_id: "c", reason: "restart" }), first, "a retry answers the same result");
  assert.equal(await code(e.suspend({ command_id: "c", reason: "logout" })), "E_IDEMPOTENCY_CONFLICT");
  assert.equal(e.isSuspended({ session_id: "a", runtime_epoch: 1 }), true);
  assert.equal(e.isSuspended({ session_id: "a", runtime_epoch: 2 }), false);
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.at(-1).ms, SUSPEND_CANCELLED_AFTER_MS, "a restart that never comes resumes what the suspend closed");
});

test("a host loss resumes after a delay, but not while a suspend for restart is under way", async () => {
  const { e, timers, traces, passes } = engine();
  e.hostLost(NOW);
  assert.equal(timers.length, 1);
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(passes, [NOW - 1_000]);
  await e.suspend({ command_id: "c2", reason: "restart" });
  e.hostLost(NOW + 1);
  assert.ok(traces.some(([event]) => event === "restart.host_lost_ignored"));
  e.stop();
  assert.ok(timers.every((t) => t.live === false || t.fn === timers[0].fn));
});

test("the stop marker: written on SIGTERM, consumed once, and a requested stop is not a crash", (t) => {
  const support = mkdtempSync(join(tmpdir(), "kairos-stop-marker-"));
  t.after(() => rmSync(support, { recursive: true, force: true }));
  const layout = layoutFor(support);
  mkdirSync(layout.run, { recursive: true });
  writeFileSync(layout.epoch, "3");
  writeStopMarker(layout.run, "SIGTERM", 1234);
  const marker = takeStopMarker(layout.run);
  assert.deepEqual({ at: marker.at, signal: marker.signal }, { at: 1234, signal: "SIGTERM" });
  assert.equal(takeStopMarker(layout.run), null, "consumed");
  assert.equal(assessCrashLoop(layout, Date.now(), true).unclean, false, "the OS cut a requested stop short");
  assert.equal(assessCrashLoop(layout, Date.now(), false).unclean, true, "no marker and no clean stop is still a crash");
});

// ---------------------------------------------------------------- KAI-220: pause

const settle = async () => { for (let i = 0; i < 12; i += 1) await new Promise((r) => setImmediate(r)); };
const paused = (extra = {}) => candidate({
  ended: null, exit_json: JSON.stringify({ reason: "terminated" }), updated_at: NOW - 3 * 3_600_000,
  suspend: { at: NOW - 3 * 3_600_000, reason: "pause", turn: "idle" }, ...extra,
});

test("liveAtStop: a pause counts only in a pass that resumes pauses, and only from its `since`; an explicit pass resumes nothing else", () => {
  const p = paused();
  assert.equal(liveAtStop(p, ctx()), null, "a restart, host-loss or queue pass never ends a pause");
  assert.equal(liveAtStop(p, ctx({ stopAt: null })), null, "nor a suspend whose restart never came");
  assert.equal(liveAtStop(p, ctx({ pauses: { since: NOW - PAUSE_RESUME_MAX_AGE_MS } })), "suspended", "three hours old, within the 24 h limit");
  assert.equal(liveAtStop(p, ctx({ pauses: { since: NOW - 3_600_000 } })), null, "older than the pass's limit");
  const explicit = ctx({ stopAt: null, pauses: { since: 0, explicit: true } });
  assert.equal(liveAtStop(p, explicit), "suspended");
  const restart = candidate({ ended: null, exit_json: JSON.stringify({ reason: "terminated" }), suspend: { at: NOW - 61_000, reason: "restart", turn: "idle" } });
  assert.equal(liveAtStop(restart, ctx()), "suspended", "a restart suspend is unchanged");
  assert.equal(liveAtStop(restart, explicit), null);
  assert.equal(liveAtStop(candidate(), explicit), null, "a host loss is not a pause");
});

test("noteFor: a paused agent's note names the pause, not a Mac restart; idle agents get none", () => {
  assert.equal(noteFor("mid_turn", "pause"), PAUSE_MID_TURN_NOTE);
  assert.equal(noteFor("question", "pause"), PAUSE_QUESTION_NOTE);
  assert.equal(noteFor("idle", "pause"), null);
  assert.equal(noteFor("mid_turn"), MID_TURN_NOTE);
  assert.equal(noteFor("question", "restart"), QUESTION_NOTE);
  assert.doesNotMatch(PAUSE_MID_TURN_NOTE, /restart/);
});

test("pause closes agent sessions only: a shell or command session (provider generic) keeps running", async () => {
  const targets = [
    { session_id: "codex", runtime_epoch: 1, provider: "codex" },
    { session_id: "shell", runtime_epoch: 1, provider: "generic" },
    { session_id: "claude", runtime_epoch: 2, provider: "claude" },
  ];
  const { ports, log } = suspendPorts(targets, { codex: "quits", shell: "quits", claude: "confirm" });
  assert.deepEqual(await suspendAll(ports, "pause", 10_000), { suspended: 2, forced: 0, already_ended: 0 });
  assert.equal(log.filter((e) => e[1] === "shell").length, 0, "the shell was never touched");
  assert.deepEqual(log.filter((e) => e[0] === "record").map((e) => [e[1], e[2]]), [["codex", "pause"], ["claude", "pause"]]);
  const restart = suspendPorts(targets, { codex: "quits", shell: "quits", claude: "confirm" });
  const all = await suspendAll(restart.ports, "restart", 10_000);
  assert.equal(all.suspended + all.forced, 3, "a restart still closes every session, the shell included");
});

test("startup resumes pauses up to 24 h old like a restart, with the pause note, and honours the setting", async () => {
  const list = [
    paused({ session_id: "busy", suspend: { at: NOW - 5 * 3_600_000, reason: "pause", turn: "mid_turn" } }),
    paused({ session_id: "stale", suspend: { at: NOW - PAUSE_RESUME_MAX_AGE_MS - 1, reason: "pause", turn: "idle" } }),
    paused({ session_id: "done", agent_resolution: "completed" }),
  ];
  const calls = [];
  const { ports, log } = resumePorts(list, { candidates: async (...args) => { calls.push(args); return list.map((c) => ({ ...c })); } });
  const e = new RestartEngine({ resume: ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => NOW - 60_000, settled: async () => {}, running: () => true, trace: () => {}, now: () => NOW });
  const summary = await e.startup(NOW, null);
  assert.equal(calls[0][1], NOW - PAUSE_RESUME_MAX_AGE_MS, "pauses are read however long ago their row changed");
  assert.deepEqual(summary.resumed, ["busy"]);
  assert.deepEqual(summary.skipped, { agent_resolved: 1 });
  await settle();
  assert.deepEqual(log.filter((x) => x[0] === "note").map((x) => [x[1], x[3]]), [["busy", PAUSE_MID_TURN_NOTE]]);
  const off = resumePorts(list, { settingOn: () => false });
  const e2 = new RestartEngine({ resume: off.ports, suspend: suspendPorts([], {}).ports, lastEventBefore: async () => NOW - 60_000, settled: async () => {}, running: () => true, trace: () => {}, now: () => NOW });
  assert.deepEqual((await e2.startup(NOW, null)).resumed, [], "Resume agents after a restart is off");
  e.stop();
  e2.stop();
});

/** An engine whose suspend writes each closed agent as a paused candidate, as restart.suspend_record does. */
function pauseEngine(targets) {
  const sessions = new Map();
  const { ports: rp } = resumePorts([], {
    candidates: async () => [...sessions.values()].map((c) => ({ ...c })),
    resume: async (c) => { sessions.delete(c.session_id); return { session_id: c.session_id, runtime_epoch: 2 }; },
  });
  const sp = suspendPorts(targets, Object.fromEntries(targets.map((t) => [t.session_id, "quits"])));
  const record = sp.ports.record;
  sp.ports.record = async (t, reason, turn) => { sessions.set(t.session_id, paused({ session_id: t.session_id, suspend: { at: NOW, reason, turn } })); return record(t, reason, turn); };
  return { sessions, live: sp.ports, ...engine({ resume: rp, suspend: sp.ports }) };
}

test("a pause sets no restart-cancelled timer, and a host loss right after it is the drain", async () => {
  const { e, timers, traces } = pauseEngine([{ session_id: "a", runtime_epoch: 1, provider: "codex" }]);
  const code = async (p) => { try { await p; return "ok"; } catch (error) { return error.error.code; } };
  assert.equal(await code(e.suspend({ command_id: "h0", reason: "restart", hold_ms: 60_000 })), "E_SCHEMA", "a hold is for a pause only");
  assert.equal(await code(e.suspend({ command_id: "h0", reason: "pause", hold_ms: 59_999 })), "E_SCHEMA");
  assert.equal(await code(e.suspend({ command_id: "h0", reason: "pause", hold_ms: PAUSE_RESUME_MAX_AGE_MS + 1 })), "E_SCHEMA");
  assert.equal(await code(e.suspend({ command_id: "h0", reason: "pause", hold_ms: 90_000.5 })), "E_SCHEMA");
  assert.deepEqual(await e.suspend({ command_id: "p1", reason: "pause" }), { suspended: 1, forced: 0, already_ended: 0 });
  await settle();
  assert.equal(timers.length, 0, "no restart is coming, so nothing resumes on its own");
  assert.equal(e.isSuspended({ session_id: "a", runtime_epoch: 1 }), true, "its exit sleeps (row 12)");
  e.hostLost(NOW + 1);
  assert.ok(traces.some(([event, f]) => event === "restart.host_lost_ignored" && f.reason === "a pause is under way"));
  assert.equal(timers.length, 0);
  e.stop();
});

test("a pause's hold resumes what it closed when it expires; a newer pause's hold adopts it; another pause stays", async () => {
  const targets = [{ session_id: "a", runtime_epoch: 1, provider: "codex" }];
  const { e, timers, traces, sessions, live } = pauseEngine(targets);
  const code = async (p) => { try { await p; return "ok"; } catch (error) { return error.error.code; } };
  await e.suspend({ command_id: "p2", reason: "pause", hold_ms: 3_600_000 });
  assert.equal(await code(e.suspend({ command_id: "p2", reason: "pause", hold_ms: 7_200_000 })), "E_IDEMPOTENCY_CONFLICT");
  const first = timers.at(-1);
  assert.equal(first.ms, 3_600_000);
  // A second agent started since; the next pause (shorter hold) closes it and takes over the hold.
  targets.push({ session_id: "b", runtime_epoch: 1, provider: "claude" });
  live.live = async () => targets.filter((t) => !sessions.has(t.session_id));
  await e.suspend({ command_id: "p3", reason: "pause", hold_ms: 600_000 });
  assert.equal(first.live, false, "the newer pause replaced the hold");
  sessions.set("other", paused({ session_id: "other", suspend: { at: NOW, reason: "pause", turn: "idle" } }));
  const next = timers.at(-1);
  assert.equal(next.ms, 600_000);
  next.fn();
  await settle();
  const pass = traces.find(([event]) => event === "restart.auto_resume");
  assert.equal(pass[1].mode, "pause_expired");
  assert.deepEqual(pass[1].sessions.sort(), ["a", "b"], "both pauses' agents; not one this hold never closed");
  assert.ok(sessions.has("other"));
  e.stop();
});

test("session.resume_paused: validates, answers the paused count at once, resumes every paused agent whatever the setting, and nothing else", async () => {
  const list = [
    paused({ session_id: "p1" }),
    paused({ session_id: "p2", suspend: { at: NOW - 40 * 3_600_000, reason: "pause", turn: "question" } }),
    candidate({ session_id: "r1", ended: null, exit_json: JSON.stringify({ reason: "terminated" }), suspend: { at: NOW - 1_000, reason: "restart", turn: "idle" } }),
    candidate({ session_id: "lost" }),
  ];
  const calls = [];
  const { ports, log } = resumePorts(list, { settingOn: () => false, candidates: async (...args) => { calls.push(args); return list.map((c) => ({ ...c })); } });
  const traces = [];
  const timers = [];
  const e = new RestartEngine({
    resume: ports, suspend: suspendPorts([{ session_id: "x", runtime_epoch: 1, provider: "codex" }], { x: "quits" }).ports, lastEventBefore: async () => null,
    settled: async () => {}, running: () => true, trace: (event, fields) => traces.push([event, fields]), now: () => NOW,
    timer: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return () => { t.live = false; }; },
  });
  const code = async (p) => { try { await p; return "ok"; } catch (error) { return error.error.code; } };
  assert.equal(await code(e.resumePaused({})), "E_SCHEMA");
  await e.suspend({ command_id: "hold", reason: "pause", hold_ms: 600_000 });
  const answer = await e.resumePaused({ command_id: "go" });
  assert.deepEqual(answer, { paused: 2 });
  assert.equal(timers.at(-1).live, false, "the pause's hold is over");
  assert.deepEqual(calls[0], [NOW, 0], "every pause, however old");
  await settle();
  assert.deepEqual(log.filter((x) => x[0] === "resume").map((x) => x[1]), ["p2", "p1"], "question before idle; the setting is off, but the user asked");
  assert.deepEqual(log.filter((x) => x[0] === "note").map((x) => [x[1], x[3]]), [["p2", PAUSE_QUESTION_NOTE]]);
  assert.equal(traces.find(([event]) => event === "restart.auto_resume")[1].mode, "paused");
  assert.equal(await e.resumePaused({ command_id: "go" }), answer, "a retry answers the same result");
  e.stop();
});

// ---------------------------------------------------------------- KAI-220: the user's pause of one agent

/** An engine over in-memory sessions: pause closes one, session.resume (Play) starts its next generation. */
function userPauseEngine(list, how = {}) {
  const sessions = new Map(list.map((s) => [s.session_id, { runtime_epoch: 1, provider: "codex", state: "running", live: true, conversation: true, suspend: null, turn: "idle", ...s }]));
  const sp = suspendPorts([...sessions.values()], how);
  const ports = {
    ...sp.ports,
    turnState: async (t) => sessions.get(t.session_id).turn,
    live: async () => { throw new Error("a pause of one agent never lists the others"); },
    record: async (t, reason, turn) => {
      const s = sessions.get(t.session_id);
      Object.assign(s, { live: false, state: "sleeping", suspend: { at: NOW, reason, turn } });
      return sp.ports.record(t, reason, turn);
    },
  };
  const rp = resumePorts([], {
    candidates: async () => [...sessions.values()].filter((s) => !s.live).map((s) => paused({ session_id: s.session_id, runtime_epoch: s.runtime_epoch, updated_at: NOW, suspend: s.suspend })),
  });
  const play = async (id) => { const s = sessions.get(id); Object.assign(s, { runtime_epoch: s.runtime_epoch + 1, live: true, state: "running", suspend: null }); return { session_id: id, runtime_epoch: s.runtime_epoch }; };
  return { sessions, play, suspendLog: sp.log, resumeLog: rp.log, ...engine({ resume: rp.ports, suspend: ports, session: async (id) => (sessions.has(id) ? { ...sessions.get(id) } : null) }) };
}
const codeOf = async (p) => { try { await p; return "ok"; } catch (error) { return error.error.code; } };

test("session.pause validates, pauses one agent, is idempotent, and a second Pause joins the first", async () => {
  const { e, suspendLog, timers } = userPauseEngine([{ session_id: "a" }, { session_id: "shell", provider: "generic" }, { session_id: "new", state: "starting", live: false }, { session_id: "gone", state: "sleeping", live: false }, { session_id: "bare", conversation: false }], { a: "quits", bare: "quits" });
  assert.equal(await codeOf(e.pause({ session_id: "a" })), "E_SCHEMA");
  assert.equal(await codeOf(e.pause({ command_id: "c" })), "E_SCHEMA");
  assert.equal(await codeOf(e.pause({ command_id: "c", session_id: "a", deadline_ms: 15_001 })), "E_SCHEMA");
  assert.equal(await codeOf(e.pause({ command_id: "c", session_id: "nobody" })), "E_NOT_FOUND");
  assert.equal(await codeOf(e.pause({ command_id: "c", session_id: "shell" })), "E_INVALID_ARGUMENT");
  assert.equal(await codeOf(e.pause({ command_id: "c", session_id: "new" })), "E_NOT_READY");
  assert.equal(await codeOf(e.pause({ command_id: "c", session_id: "bare" })), "E_NOT_READY", "no conversation to come back to");
  assert.deepEqual(await e.pause({ command_id: "g", session_id: "gone" }), { outcome: "already_ended", runtime_epoch: 1 });
  const [first, second] = await Promise.all([e.pause({ command_id: "p1", session_id: "a" }), e.pause({ command_id: "p2", session_id: "a" })]);
  assert.deepEqual(first, { outcome: "suspended", runtime_epoch: 1 });
  assert.deepEqual(second, first);
  assert.deepEqual(suspendLog.filter((x) => x[0] === "record").map((x) => [x[1], x[2]]), [["a", "user_pause"]], "closed once");
  assert.deepEqual(await e.pause({ command_id: "p1", session_id: "a" }), first, "a retry answers the same result");
  assert.equal(await codeOf(e.pause({ command_id: "p1", session_id: "gone" })), "E_IDEMPOTENCY_CONFLICT");
  assert.equal(e.isSuspended({ session_id: "a", runtime_epoch: 1 }), true, "its exit sleeps (row 12)");
  assert.equal(timers.length, 0, "nothing is scheduled to resume it");
  assert.equal(await codeOf(e.suspend({ command_id: "s", reason: "user_pause" })), "E_SCHEMA", "the all-agents suspend never takes the user's reason");
  e.stop();
});

test("nothing but Play resumes a user pause: not a startup, resume_paused, a hold, or a stale queue claim", async () => {
  const mine = paused({ session_id: "mine", updated_at: NOW, suspend: { at: NOW - 1_000, reason: "user_pause", turn: "mid_turn" } });
  for (const pauses of [undefined, { since: 0 }, { since: 0, explicit: true }]) assert.equal(liveAtStop(mine, ctx({ stopAt: NOW, ...(pauses === undefined ? {} : { pauses }) })), null);
  const { ports } = resumePorts([mine]);
  const claimed = await runAutoResume(ports, ctx({ pauses: { since: 0 } }), "queue", { since: 0, queued: new Map([["mine", "suspended"]]) });
  assert.deepEqual([claimed.live_at_stop, claimed.resumed], [0, []]);
  const { e, resumeLog, sessions } = userPauseEngine([{ session_id: "mine" }], { mine: "quits" });
  await e.pause({ command_id: "p", session_id: "mine" });
  assert.deepEqual(await e.resumePaused({ command_id: "r" }), { paused: 0 });
  await settle();
  assert.deepEqual((await e.startup(NOW, null)).resumed, []);
  assert.equal(resumeLog.filter((x) => x[0] === "resume").length, 0);
  assert.equal(sessions.get("mine").live, false);
  e.stop();
});

test("Play types the pause note once for an agent paused mid-turn; none when idle, when not paused, or when the resume fails", async () => {
  const { e, play, sessions, resumeLog } = userPauseEngine([{ session_id: "busy", turn: "mid_turn" }, { session_id: "idle" }, { session_id: "exited", live: false, state: "sleeping" }], { busy: "quits", idle: "quits" });
  for (const id of ["busy", "idle"]) await e.pause({ command_id: `p-${id}`, session_id: id });
  await assert.rejects(e.played("busy", async () => { throw new Error("no slot"); }));
  for (const id of ["busy", "idle", "exited"]) assert.deepEqual(await e.played(id, () => play(id)), { session_id: id, runtime_epoch: 2 });
  // A replay of the same command answers the generation it already made.
  await e.played("busy", async () => ({ session_id: "busy", runtime_epoch: sessions.get("busy").runtime_epoch }));
  await settle();
  assert.deepEqual(resumeLog.filter((x) => x[0] === "note").map((x) => [x[1], x[3]]), [["busy", PAUSE_MID_TURN_NOTE]]);
  e.stop();
});
