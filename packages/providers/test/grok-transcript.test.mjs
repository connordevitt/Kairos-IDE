// KAI-344: Grok's session files. Records are grok 1.0.116's own shapes with synthetic text (2026-12-21).
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadManifest } from "@kairos/providers";
import { grokAdapter, grokSessionIdFor } from "../dist/grok.js";
import { grokResumedSessionId, grokSessionDir, grokTranscriptPath, grokTurnState } from "../dist/grok-transcript.js";

const m = loadManifest().find((e) => e.provider === "grok");
const source = grokAdapter.transcriptSource(m);
const T = Date.parse("2026-12-22T00:10:00.000Z");
const binding = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1 };
const id = grokSessionIdFor(binding.session_id, 1);
const ev = (s, type, more = {}) => ({ ts: new Date(T + s * 1000).toISOString(), type, ...more });
const start = (s) => ev(s, "turn_started", { session_id: id, turn_number: 0, session_relationship: "primary" });
const shell = { tool_name: "run_terminal_command" }; const ask = { tool_name: "ask_user_question" };
const prompt = (s, text, n) => ({ method: "session/update", params: { sessionId: id, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } }, _meta: { eventId: `${id}-${n}`, agentTimestampMs: T + s * 1000 } } });
const lines = (...records) => records.map((r) => `${JSON.stringify(r)}\n`).join("");

function setup(t, { group } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "kairos-grok-"))); t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, ".grok"); const cwd = join(root, "work tree"); mkdirSync(cwd);
  const dir = join(home, "sessions", group ?? encodeURIComponent(cwd), id); mkdirSync(dir, { recursive: true });
  const ctx = { binding, cwd, provider_home: home, spawned_at: T, now: T, provider_session_id: null };
  return { root, home, cwd, dir, ctx, events: join(dir, "events.jsonl"), updates: join(dir, "updates.jsonl") };
}
const open = (ctx) => { const at = source.locate(ctx); assert.equal(at.ok, true, at.reason); return source.open(at.path, ctx); };
const states = (poll) => poll.observations.map((o) => [o.provider_state, o.state]);

test("a turn, its approval and its end are reported once each, with the prompt apart from the status", (t) => {
  const f = setup(t); assert.equal(source.locate(f.ctx).ok, false);
  writeFileSync(f.events, lines(start(1), ev(1.1, "loop_started"), ev(1.2, "phase_changed", { phase: "waiting_for_model" })));
  writeFileSync(f.updates, lines(prompt(1, "PRIVATE request", 2), { method: "session/update", params: { sessionId: id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PRIVATE reply" } } } }));
  const reader = open(f.ctx); const first = reader.poll(T + 2000);
  // The turn start, then the newest of the steps that kept it running.
  assert.deepEqual(first.observations.map((o) => [o.provider_state, o.state, o.observed_at]), [["turn_started", "running", T + 1000], ["turn_started", "running", T + 1200]]);
  assert.equal(first.identity, id);
  assert.deepEqual(first.prompts.map((p) => [p.text, p.truncated, p.observed_at]), [["PRIVATE request", false, T + 1000]]);
  assert.equal(JSON.stringify(first.observations).includes("PRIVATE"), false);
  appendFileSync(f.events, lines(ev(3, "tool_started", shell), ev(3, "permission_requested", shell)));
  assert.deepEqual(states(reader.poll(T + 4000)), [["turn_started", "running"], ["permission_requested", "waiting_approval"]]);
  appendFileSync(f.events, lines(ev(5, "permission_resolved", { ...shell, decision: "allow" }), ev(6, "tool_completed", shell), ev(7, "turn_ended", { outcome: "completed" })));
  const last = reader.poll(T + 8000);
  assert.deepEqual(states(last), [["turn_started", "running"], ["turn_started", "running"], ["turn_ended", "waiting_input"]]);
  assert.equal(last.observations.at(-1).ends, "turn");
  const again = reader.poll(T + 9000); assert.deepEqual([again.observations, again.prompts], [[], []]);
});

test("an open question waits for the user; its own approval record and other tools' results do not end it", (t) => {
  const f = setup(t);
  writeFileSync(f.events, lines(start(1), ev(2, "tool_started", ask), ev(2, "permission_requested", ask), ev(2, "permission_resolved", ask), ev(3, "tool_completed", shell)));
  const reader = open(f.ctx);
  assert.deepEqual(states(reader.poll(T + 4000)).at(-1), ["ask_user_question", "waiting_input"]);
  appendFileSync(f.events, lines(ev(5, "tool_completed", ask)));
  assert.deepEqual(states(reader.poll(T + 6000)), [["turn_started", "running"]]);
});

test("two approvals at once both have to be answered", (t) => {
  const f = setup(t);
  writeFileSync(f.events, lines(start(1), ev(2, "permission_requested", shell), ev(2, "permission_requested", shell), ev(3, "permission_resolved", shell)));
  const reader = open(f.ctx);
  assert.deepEqual(states(reader.poll(T + 4000)).at(-1), ["permission_requested", "waiting_approval"]);
  appendFileSync(f.events, lines(ev(5, "permission_resolved", shell)));
  assert.deepEqual(states(reader.poll(T + 6000)).at(-1), ["turn_started", "running"]);
});

test("a cancelled, failed or cut-off turn ends the turn under its own name", (t) => {
  const f = setup(t); writeFileSync(f.events, ""); const reader = open(f.ctx);
  for (const [i, outcome] of ["cancelled", "error", "interrupted"].entries()) {
    appendFileSync(f.events, lines(start(10 * i + 1), ev(10 * i + 2, "turn_ended", { outcome })));
    assert.deepEqual(states(reader.poll(T + (10 * i + 3) * 1000)).at(-1), [`turn_ended.${outcome}`, "waiting_input"]);
  }
});

test("a resume reports idle once and never replays older turns or prompts", (t) => {
  const f = setup(t);
  writeFileSync(f.events, lines(start(-60), ev(-50, "turn_ended", { outcome: "completed" }))); writeFileSync(f.updates, lines(prompt(-60, "OLD", 2)));
  const ctx = { ...f.ctx, provider_session_id: id, resumed_provider_session_id: id };
  const reader = open(ctx); const first = reader.poll(T + 100);
  assert.deepEqual([states(first), first.prompts], [[["resume:idle", "waiting_input"]], []]);
  assert.deepEqual(reader.poll(T + 200).observations, []);
  // Without an explicit resume, history proves nothing about this process.
  assert.deepEqual(open(f.ctx).poll(T + 100).observations, []);
  // Cut off mid-turn: nothing until Grok closes the turn itself, about a second after the resume starts.
  writeFileSync(f.events, lines(start(-60), ev(-55, "permission_requested", shell)));
  const cut = open(ctx); assert.deepEqual(cut.poll(T + 100).observations, []);
  appendFileSync(f.events, lines(ev(1, "turn_ended", { outcome: "interrupted" })));
  assert.deepEqual(states(cut.poll(T + 2000)), [["turn_ended.interrupted", "waiting_input"]]);
});

test("an adopted runtime keeps an approval that opened before the coordinator restarted", (t) => {
  const f = setup(t); writeFileSync(f.events, lines(start(1), ev(2, "permission_requested", shell)));
  const reader = open({ ...f.ctx, spawned_at: T + 3000, started_at: T });
  assert.deepEqual(reader.poll(T + 4000).observations, []);
  appendFileSync(f.events, lines(ev(5, "phase_changed")));
  assert.deepEqual(states(reader.poll(T + 6000)), [["permission_requested", "waiting_approval"]]);
});

test("bad, split, oversize and future lines never throw or invent a state", (t) => {
  const f = setup(t); const whole = lines(start(1));
  writeFileSync(f.events, `not json\n[1]\n${lines(ev(900, "turn_ended"), { type: "turn_ended" }, ev(1, "invented"))}${"x".repeat(1_100_000)}\n${whole.slice(0, 30)}`);
  const reader = open(f.ctx); const first = reader.poll(T + 2000);
  assert.deepEqual(first.observations, []); assert.ok(first.problems.length >= 3);
  appendFileSync(f.events, whole.slice(30));
  assert.deepEqual(states(reader.poll(T + 3000)), [["turn_started", "running"]]);
});

test("the session folder is found by id when its group has another name, and a link out of it is not followed", (t) => {
  const f = setup(t, { group: "long-name-1a2b3c" });
  assert.equal(grokTranscriptPath(f.home, f.cwd, id), null);
  writeFileSync(f.events, lines(start(1)));
  assert.equal(grokSessionDir(f.home, f.cwd, id), f.dir);
  assert.equal(source.watchDir(f.ctx), f.dir);
  assert.equal(grokSessionDir(f.home, f.cwd, "../../etc"), null);
  rmSync(f.events); const secret = join(f.root, "secret"); writeFileSync(secret, lines(start(1))); symlinkSync(secret, f.events);
  const poll = source.open(f.events, f.ctx).poll(T + 2000);
  assert.deepEqual(poll.observations, []); assert.match(poll.problems.join(), /ELOOP/);
});

test("restart reads what the turn was doing, and only a resume argv proves a resumed session", () => {
  const all = (...r) => lines(...r).split("\n");
  assert.equal(grokTurnState([]), "unknown");
  assert.equal(grokTurnState(all(start(1), ev(2, "permission_requested", shell))), "mid_turn");
  assert.equal(grokTurnState(all(start(1), ev(2, "tool_started", ask))), "question");
  assert.equal(grokTurnState([...all(start(1), ev(2, "turn_ended")), "{\"torn"]), "idle");
  // SIGTERM at an approval: Grok records a denial, then nothing. The work is not finished.
  assert.equal(grokTurnState(all(start(1), ev(2, "permission_requested", shell), ev(3, "permission_resolved", shell), ev(3, "phase_changed"))), "mid_turn");
  assert.equal(grokResumedSessionId(["/bin/grok", "--resume", id], id), id);
  for (const argv of [["/bin/grok", "--session-id", id], ["/bin/grok", "--resume", id.replace(/.$/, "0")], null]) assert.equal(grokResumedSessionId(argv, id.replace(/.$/, "1")), null);
});
