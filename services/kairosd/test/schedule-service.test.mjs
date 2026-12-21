// KAI-128 lane 1 (M8 section 3.7): the schedule service over real storage workers with M8's
// identity module and the schedule handler module, with an injected clock, a fake session.create,
// and a fake delivery. Covers the add/list/cancel/retime round trips and refusals, the once-only
// fire of one-shot and repeating launches, the crash re-drive by command_id, the resume claim and
// every changed-target refusal, expiry, the claimed-row restart rule, retention pruning, the list
// byte budget, and the schedule.updated event each write appends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { kspError } from "@kairos/ksp/ksp";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";
import { KspFailure } from "../dist/ksp/handlers.js";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";

// Minute-aligned wall clock, so minted command_ids and the injected clock never drift past the
// receipt window; every fire time is relative to it.
const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

/** A service over a real store; `clock` moves with setClock. `deliver: null` refuses resumes. */
async function boot(t, { deliver, createSession, recordPrompt } = {}) {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  let clock = T0;
  const launches = [];
  const delivered = [];
  const recorded = [];
  const service = createScheduleService({
    storage: store.storage,
    now: () => clock,
    timers: false,
    trace: () => {},
    createSession: createSession ?? (async (body) => {
      // Minted at the real clock: uuidv7 is process-monotonic, so a fake id at the advanced test
      // clock would pull every later id (including command_ids) into the future with it.
      const agent_id = uuidv7();
      launches.push({ ...body, created_agent_id: agent_id });
      return { agent_id, session_id: uuidv7(), created: true };
    }),
    recordPrompt: recordPrompt ?? (async (input) => { recorded.push(input); }),
    deliver: deliver === null ? null : (deliver ?? (async (req) => {
      delivered.push(req);
      const problem = await req.authorize();
      return problem === null ? { outcome: "sent" } : { outcome: "not_sent", reason: problem };
    })),
  });
  t.after(async () => {
    await service.close();
    await store.close();
  });
  return {
    store,
    service,
    launches,
    delivered,
    recorded,
    getClock: () => clock,
    setClock: (ms) => { clock = ms; },
    add: (schedule, role = "desktop") => service.add({ command_id: uuidv7(clock), schedule }, role),
    cancel: (schedule_id, revision) => service.cancel({ command_id: uuidv7(clock), schedule_id, ...(revision === undefined ? {} : { revision }) }, "desktop"),
    retime: (schedule_id, fire_at, revision) => service.retime({ command_id: uuidv7(clock), schedule_id, fire_at: iso(fire_at), ...(revision === undefined ? {} : { revision }) }, "desktop"),
    events: () => store.all("SELECT aggregate_id, payload_json FROM events WHERE type = 'schedule.updated' ORDER BY seq")
      .then((rows) => rows.map((r) => ({ aggregate_id: r.aggregate_id, ...JSON.parse(r.payload_json) }))),
  };
}

const launchInput = (task_id, extra = {}) => ({
  action: "launch", task_id, title: "Nightly checks", prompt: "Run the nightly checks.", fire_at: iso(T0 + HOUR), provider: "claude", ...extra,
});

/** A live agent on `task_id`: session.create plus the running transitions (identity-helpers). */
async function liveAgent(store, task_id, provider = "claude") {
  const session = await store.run("session.create", { task_id, agent_id: null, provider });
  await toRunning(store, session);
  return { agent_id: session.agent_id, session };
}

const resumeInput = (task_id, agent_id, extra = {}) => ({
  action: "resume", task_id, agent_id, title: "Morning follow-up", prompt: "Continue the review.", fire_at: iso(T0 + HOUR), expires_at: iso(T0 + 2 * HOUR), ...extra,
});

const code = (expected) => (error) => {
  if (error?.error?.code !== expected) throw new Error(`expected ${expected}, got ${JSON.stringify(error?.error ?? error)}`);
  return true;
};

test("add, list, retime, and cancel round trips, with the receipt and the event", async (t) => {
  const d = await boot(t);
  const { tasks } = await seed(d.store, { tasks: 2 });
  const other = await d.store.run("project.create", { name: "Other" });
  const otherTask = await d.store.run("task.create", { project_id: other.project_id, title: "Elsewhere" });

  const added = await d.add(launchInput(tasks[0].task_id));
  const s = added.schedule;
  assert.equal(added.receipt.type, "schedule.add");
  assert.equal(added.receipt.replayed, false);
  assert.equal(s.action, "launch");
  assert.equal(s.state, "pending");
  assert.equal(typeof s.task_key, "string");
  assert.equal(typeof s.task_title, "string");
  assert.equal(typeof s.project_id, "string");
  assert.equal(s.prompt_truncated, false);
  assert.equal(s.target, null);
  assert.equal(s.revision, 0);
  // The same command_id replays; another body with it conflicts.
  const replay = await d.service.add({ command_id: added.receipt.command_id, schedule: launchInput(tasks[0].task_id) }, "desktop");
  assert.equal(replay.receipt.replayed, true);
  assert.equal(replay.schedule.id, s.id);
  await assert.rejects(
    d.service.add({ command_id: added.receipt.command_id, schedule: launchInput(tasks[1].task_id) }, "desktop"),
    code("E_IDEMPOTENCY_CONFLICT"),
  );

  const { agent_id } = await liveAgent(d.store, tasks[1].task_id);
  const resume = (await d.add(resumeInput(tasks[1].task_id, agent_id), "cli")).schedule;
  assert.equal(resume.action, "resume");
  assert.equal(resume.provider, "claude", "a resume pins the agent's provider");
  assert.equal(resume.target.agent_id, agent_id);
  assert.equal(resume.target.session_id, (await d.store.all("SELECT id FROM sessions WHERE agent_id = ?", agent_id))[0].id);
  assert.equal(resume.target.runtime_epoch, 1);
  assert.match(resume.target.workspace_path, /\/\.worktrees\//);

  const onOther = (await d.add(launchInput(otherTask.task_id, { title: "Other project", fire_at: iso(T0 + 3 * HOUR) }))).schedule;

  // Ordering: soonest fire_at first; filters by task and by project.
  const all = await d.service.list({});
  assert.deepEqual(all.schedules.map((r) => r.id), [s.id, resume.id, onOther.id]);
  assert.equal(all.truncated, false);
  assert.equal(new Date(all.now).getTime(), T0);
  assert.deepEqual((await d.service.list({ task_id: tasks[1].task_id })).schedules.map((r) => r.id), [resume.id]);
  assert.deepEqual((await d.service.list({ project_id: other.project_id })).schedules.map((r) => r.id), [onOther.id]);

  // prompt_chars cuts the prompt and flags it.
  const cut = await d.service.list({ prompt_chars: 5 });
  assert.equal(cut.schedules[0].prompt, "Run t");
  assert.equal(cut.schedules[0].prompt_truncated, true);

  // Retime moves fire_at and bumps the revision; a stale revision conflicts.
  const moved = await d.retime(s.id, T0 + 90 * 60_000, 0);
  assert.equal(moved.schedule.fire_at, iso(T0 + 90 * 60_000));
  assert.equal(moved.schedule.revision, 1);
  await assert.rejects(d.retime(s.id, T0 + 2 * HOUR, 0), code("E_REVISION_CONFLICT"));
  // A resume refuses a fire time past its latest delivery.
  await assert.rejects(d.retime(resume.id, T0 + 3 * HOUR), (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    assert.equal(error.error.message, "The new fire time is after this resume's latest delivery time.");
    return true;
  });

  // Cancel answers the row as it was and deletes it; a second cancel is E_NOT_FOUND.
  const cancelled = await d.cancel(s.id, 1);
  assert.equal(cancelled.schedule.id, s.id);
  assert.equal(cancelled.schedule.state, "pending");
  await assert.rejects(d.cancel(s.id), code("E_NOT_FOUND"));
  assert.deepEqual((await d.service.list({})).schedules.map((r) => r.id), [resume.id, onOther.id]);

  // Every write appended schedule.updated on the schedule aggregate (M4 section 7): the three
  // adds, the retime, and the cancel (whose event marks the row deleted, as it was: pending).
  const events = await d.events();
  assert.equal(events.length, 5, "add x3, retime, cancel");
  assert.deepEqual(events.map((e) => e.state), ["pending", "pending", "pending", "pending", "pending"]);
  assert.equal(events[4].deleted, true);
  assert.ok(events.every((e) => typeof e.task_id === "string" && typeof e.revision === "number" && e.action === (e.aggregate_id === resume.id ? "resume" : "launch")));
});

test("each add refusal names its field and Focus Queue's text", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const missing = uuidv7(T0);
  await assert.rejects(d.add(launchInput(missing)), (error) => {
    assert.equal(error.error.code, "E_NOT_FOUND");
    assert.equal(error.error.message, `No task named ${missing} exists in this Kairos.`);
    return true;
  });
  await assert.rejects(d.add(launchInput(task.task_id, { fire_at: iso(T0 - 60_000) })), (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    assert.match(error.error.message, /^The fire time must be in the future, not /);
    return true;
  });
  await assert.rejects(d.add(launchInput(task.task_id, { title: "  " })), code("E_INVALID_ARGUMENT"));
  await assert.rejects(d.add(launchInput(task.task_id, { prompt: "" })), code("E_INVALID_ARGUMENT"));
  // KAI-128 lane 5: Kimi is scheduled now (kairosd pastes its prompt); generic takes no prompt.
  // KAI-156: a generic launch is a command schedule (argv, no prompt), so a prompt is refused as such.
  await assert.rejects(d.add(launchInput(task.task_id, { provider: "generic" })), (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    assert.equal(error.error.message, "A command schedule (provider generic) runs provider_options.argv and takes no prompt.");
    return true;
  });
  await assert.rejects(d.add(launchInput(task.task_id, { provider: "unknown" })), code("E_INVALID_ARGUMENT"));
  await assert.rejects(d.add(launchInput(task.task_id, { provider_options: { start_args: ["x"] } })), (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    assert.equal(error.error.message, "provider_options.start_args is set from the prompt when the launch fires.");
    return true;
  });
  await assert.rejects(d.add(launchInput(task.task_id, { provider_options: { binary: "/usr/bin/true" } })), code("E_INVALID_ARGUMENT"));
  await assert.rejects(d.add(launchInput(task.task_id, { repeat_every_ms: 30_000 })), code("E_INVALID_ARGUMENT"));
  await assert.rejects(d.add(launchInput(task.task_id, { provider_options: { permissions: "yolo" } })), code("E_INVALID_ARGUMENT"));

  // A resolved task refuses a launch (the Kairos addition, E_TASK_CLOSED).
  await d.store.sql("UPDATE tasks SET status = 'resolved' WHERE id = ?", task.task_id);
  await assert.rejects(d.add(launchInput(task.task_id)), (error) => {
    assert.equal(error.error.code, "E_TASK_CLOSED");
    assert.match(error.error.message, / is resolved; reopen it before scheduling\.$/);
    return true;
  });
  await d.store.sql("UPDATE tasks SET status = 'backlog' WHERE id = ?", task.task_id);

  // Resume refusals: unknown agent, an agent of another task, no live session, expires before fire.
  const { agent_id } = await liveAgent(d.store, task.task_id);
  await assert.rejects(d.add(resumeInput(task.task_id, missing)), code("E_NOT_FOUND"));
  const other = await seed(d.store, { tasks: 1, name: "B" });
  const outsider = await liveAgent(d.store, other.task.task_id);
  await assert.rejects(d.add(resumeInput(task.task_id, outsider.agent_id)), code("E_NOT_FOUND"));
  await assert.rejects(d.add(resumeInput(task.task_id, agent_id, { expires_at: iso(T0 + 30 * 60_000) })), (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    assert.equal(error.error.message, "The latest delivery time must be at or after the fire time.");
    return true;
  });
  const idle = await d.store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "claude" }); // spawning, not live
  await assert.rejects(d.add(resumeInput(task.task_id, idle.agent_id)), (error) => {
    assert.equal(error.error.code, "E_RESUME_NOT_AVAILABLE");
    assert.match(error.error.message, /lacks a pinned session/);
    return true;
  });
  // KAI-166: an agent Kairos suspended for idleness (its last generation ended through an idle exit)
  // is refused with how to resume it, never the bare "no live session".
  const napping = await liveAgent(d.store, task.task_id);
  await d.store.sql(`INSERT INTO events (aggregate_type, aggregate_id, type, schema_version, occurred_at, payload_json) VALUES ('session', ?, 'session.idle_exit', 1, ?, ?)`,
    napping.session.session_id, T0, JSON.stringify({ session_id: napping.session.session_id, runtime_epoch: napping.session.runtime_epoch, idle_since: T0 - HOUR, idle_minutes: 60 }));
  await d.store.sql("UPDATE sessions SET state = 'exited', ended = 'exited', exit_json = ? WHERE id = ?", JSON.stringify({ reason: "exited", exit_code: 0 }), napping.session.session_id);
  await assert.rejects(d.add(resumeInput(task.task_id, napping.agent_id)), (error) => {
    assert.equal(error.error.code, "E_RESUME_NOT_AVAILABLE");
    assert.equal(error.error.message, `Agent ${napping.agent_id} lacks a pinned session: Kairos suspended it after it sat idle. Resume it first (Resume in Kairos, or kairos session resume ${napping.session.session_id}), then send the message.`);
    assert.equal(error.error.details.suspended, true);
    return true;
  });
  // A resolved agent is ineligible.
  await d.store.sql("UPDATE agents SET resolution = 'completed' WHERE id = ?", agent_id);
  await assert.rejects(d.add(resumeInput(task.task_id, agent_id)), code("E_RESUME_NOT_AVAILABLE"));
  await d.store.sql("UPDATE agents SET resolution = NULL WHERE id = ?", agent_id);

  // Without a delivery path kairosd refuses resumes outright.
  const noDeliver = await boot(t, { deliver: null });
  await assert.rejects(noDeliver.add(resumeInput(task.task_id, agent_id)), (error) => {
    assert.equal(error.error.code, "E_RESUME_NOT_AVAILABLE");
    assert.match(error.error.message, /not available in this kairosd/);
    return true;
  });
});

test("scheduled permissions accept each provider's modes, refuse cross-provider modes, and reach the launch unchanged", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const expected = [];
  for (const [provider, modes] of Object.entries({
    claude: ["ask", "acceptEdits", "plan", "auto", "dontAsk", "bypass"],
    codex: ["ask", "auto", "bypass"],
    kimi: ["ask", "auto", "bypass"],
  })) {
    for (const permissions of modes) {
      const added = await d.add(launchInput(task.task_id, { provider, provider_options: { permissions } }));
      assert.equal(added.schedule.provider_options.permissions, permissions);
      expected.push(`${provider}:${permissions}`);
    }
  }
  for (const provider of ["codex", "kimi"]) {
    for (const permissions of ["acceptEdits", "plan", "dontAsk"]) {
      await assert.rejects(d.add(launchInput(task.task_id, { provider, provider_options: { permissions } })), (error) => {
        assert.equal(error.error.code, "E_INVALID_ARGUMENT");
        assert.equal(error.error.details.field, "provider_options.permissions");
        return true;
      });
    }
  }
  d.setClock(T0 + HOUR);
  assert.equal(await d.service.runDue(), expected.length);
  assert.deepEqual(d.launches.map((body) => `${body.provider}:${body.provider_options.permissions}`).sort(), expected.sort());
});

test("a one-shot launch fires exactly once: the run, the event, the agent, the recorded prompt", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  await d.add(launchInput(task.task_id, { fire_at: iso(T0 + 60_000), provider_options: { argv: ["claude"] } }));

  // Not due yet.
  assert.equal(await d.service.runDue(), 0);
  assert.equal(d.launches.length, 0);

  d.setClock(T0 + 61_000);
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.launches.length, 1, "one fire, one session.create");
  const body = d.launches[0];
  assert.equal(body.task_id, task.task_id);
  assert.equal(body.agent_id, null);
  assert.equal(body.provider, "claude");
  assert.deepEqual(body.provider_options, { argv: ["claude"], start_args: ["Run the nightly checks."] });
  assert.deepEqual([body.cols, body.rows], [200, 50]);
  assert.equal(body.title, "Nightly checks");

  // The schedule completed with Focus Queue's detail; its run names the new agent.
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "completed");
  assert.equal(shown.outcome_detail, `Launched the Claude agent for ${shown.task_key}.`);
  const runs = (await d.service.list({})).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, "completed");
  assert.equal(runs[0].kind, "timer");
  assert.equal(runs[0].scheduled_at, iso(T0 + 60_000));
  assert.equal(runs[0].agent_id, d.launches[0].created_agent_id, "the run names the new agent");
  // The run carries the launch's command_id, minted in the claim transaction.
  const stored = await d.store.all("SELECT command_id, launch_json FROM schedule_runs WHERE id = ?", runs[0].id);
  assert.equal(stored[0].command_id, body.command_id);
  assert.equal(JSON.parse(stored[0].launch_json).command_id, body.command_id);
  // The prompt was recorded for the new agent (best effort, as the CLI does).
  assert.equal(d.recorded.length, 1);
  assert.equal(d.recorded[0].prompt, "Run the nightly checks.");

  // Fires once: a second pass does nothing.
  assert.equal(await d.service.runDue(), 0);
  assert.equal(d.launches.length, 1);
  // The events: add, claim, finish.
  assert.deepEqual((await d.events()).map((e) => e.state), ["pending", "completed", "completed"]);
});

test("a repeating launch advances anchored and a long gap fires once, not a burst", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  await d.add(launchInput(task.task_id, { fire_at: iso(T0 + HOUR), repeat_every_ms: HOUR }));

  // Sleep through 26 intervals: one fire, at the first slot strictly after now.
  d.setClock(T0 + 27 * HOUR + 60_000);
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.launches.length, 1);
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "pending");
  assert.equal(shown.fire_at, iso(T0 + 28 * HOUR), "anchored: fire_at + k * interval");
  assert.equal(shown.last_fired_at, iso(T0 + 27 * HOUR + 60_000));
  assert.equal(await d.service.runDue(), 0, "the missed intervals do not burst");
  assert.equal(d.launches.length, 1);
  const runs = (await d.service.list({})).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].kind, "interval");
  assert.equal(runs[0].scheduled_at, iso(T0 + HOUR), "the run answers the missed slot");
});

test("a failed one-shot launch ends failed with the error text and never retries", async (t) => {
  const d = await boot(t, {
    createSession: async () => {
      throw new KspFailure(kspError("E_SPAWN_FAILED", "the provider CLI is not installed"));
    },
  });
  const { task } = await seed(d.store);
  await d.add(launchInput(task.task_id, { fire_at: iso(T0 + 60_000) }));
  d.setClock(T0 + 61_000);
  assert.equal(await d.service.runDue(), 1);
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "failed");
  assert.equal(shown.outcome_detail, "The launch failed: E_SPAWN_FAILED: the provider CLI is not installed");
  assert.equal((await d.service.list({})).runs[0].outcome, "failed");
  assert.equal(await d.service.runDue(), 0, "a one-shot never retries");
});

test("a launch left without an outcome is re-driven at start with the same command_id; E_IN_PROGRESS joins", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const added = (await d.add(launchInput(task.task_id, { fire_at: iso(T0 + 60_000) }))).schedule;

  // Crash window: the claim committed (run recorded, command_id minted), the launch never ran.
  d.setClock(T0 + 61_000);
  const claimed = await d.store.apply("schedule.claim_due", { now: d.getClock() });
  assert.equal(claimed.launches.length, 1);
  const runId = claimed.launches[0].run_id;
  const commandId = claimed.launches[0].launch.command_id;

  // A fresh service over the same store re-drives it: two E_IN_PROGRESS joins, then the launch.
  const bodies = [];
  let attempts = 0;
  const redriven = createScheduleService({
    storage: d.store.storage,
    now: () => d.getClock(),
    timers: false,
    trace: () => {},
    createSession: async (body) => {
      bodies.push(body);
      attempts += 1;
      if (attempts <= 2) throw new KspFailure(kspError("E_IN_PROGRESS", "the launch is still running"));
      return { agent_id: uuidv7(), session_id: uuidv7(), created: false };
    },
    recordPrompt: async () => {},
    deliver: null,
  });
  t.after(async () => redriven.close());
  await redriven.start();
  await redriven.idle();
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every((b) => b.command_id === commandId), "the recorded command_id, so the pipeline replays or joins");
  const run = (await d.store.all("SELECT outcome FROM schedule_runs WHERE id = ?", runId))[0];
  assert.equal(run.outcome, "completed");
  const shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  assert.equal(shown.state, "completed");
});

test("a resume claims once, sends once, and finishes completed", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const { agent_id, session } = await liveAgent(d.store, task.task_id);
  await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + 60_000) }));

  d.setClock(T0 + 61_000);
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.delivered.length, 1, "one claim, one delivery");
  assert.equal(d.delivered[0].text, "Continue the review.");
  assert.equal(d.delivered[0].session_id, session.session_id);
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "completed");
  assert.match(shown.outcome_detail, /^Sent the scheduled prompt to existing Claude agent /);
  const runs = (await d.service.list({})).runs;
  assert.equal(runs[0].outcome, "completed");
  assert.equal(runs[0].agent_id, agent_id);
  assert.equal(await d.service.runDue(), 0, "a claimed resume is never eligible again");
  assert.equal(d.delivered.length, 1);
  assert.deepEqual((await d.events()).map((e) => e.state), ["pending", "claimed", "completed"]);
});

test("a resume past its latest delivery expires instead of sending", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + 60_000), expires_at: iso(T0 + 30 * 60_000) }));
  d.setClock(T0 + 31 * 60_000);
  assert.equal(await d.service.runDue(), 0, "an expiry is not a fire");
  assert.equal(d.delivered.length, 0);
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "expired");
  assert.equal(shown.outcome_detail, "Latest delivery passed before dispatch.");
  assert.equal((await d.service.list({})).runs[0].outcome, "skipped");
});

test("each changed target fails the resume before any byte, with Focus Queue's reason", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const cases = [];
  const addResume = async () => {
    const { agent_id, session } = await liveAgent(d.store, task.task_id);
    const added = (await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + 60_000) }))).schedule;
    cases.push({ id: added.id, agent_id, session });
    return cases.at(-1);
  };

  // 1: the agent is resolved.
  const resolved = await addResume();
  await d.store.sql("UPDATE agents SET resolution = 'archived' WHERE id = ?", resolved.agent_id);
  // 2: the session was resumed or relaunched (epoch and runtime_id changed).
  const resumed = await addResume();
  await d.store.sql("UPDATE sessions SET epoch = epoch + 1, runtime_id = 'rt-resumed' WHERE id = ?", resumed.session.session_id);
  // 3: the workspace changed. workspaces.immutable_path and sessions.workspace_id are
  // trigger-immutable (M5 section 4.3), so the only way the comparison can disagree is rehearsed
  // from the pinned side: the schedule's recorded path no longer matches the session's.
  const moved = await addResume();
  await d.store.sql("UPDATE schedules SET workspace_path = '/elsewhere' WHERE id = ?", moved.id);
  // 4: the session ended.
  const ended = await addResume();
  await d.store.apply("session.apply_trigger", { session_id: ended.session.session_id, runtime_epoch: 1, trigger: { kind: "exit", reason: "exited" } });
  // 5: the untampered target completes.
  const untouched = await addResume();

  d.setClock(T0 + 61_000);
  assert.equal(await d.service.runDue(), 5);
  const list = (await d.service.list({})).schedules;
  const byId = Object.fromEntries(list.map((r) => [r.id, r]));
  assert.equal(byId[resolved.id].state, "failed");
  assert.match(byId[resolved.id].outcome_detail, /^Prompt was not sent: agent .* is archived\.$/);
  assert.equal(byId[resumed.id].state, "failed");
  assert.match(byId[resumed.id].outcome_detail, /the session was resumed or relaunched/);
  assert.equal(byId[moved.id].state, "failed");
  assert.match(byId[moved.id].outcome_detail, /the agent's workspace is different/);
  assert.equal(byId[ended.id].state, "failed");
  assert.match(byId[ended.id].outcome_detail, /the session is not live/);
  assert.equal(byId[untouched.id].state, "completed");
  // Only the untampered target was ever delivered to.
  assert.equal(d.delivered.length, 1);
  assert.equal(d.delivered[0].schedule_id, untouched.id);
});

test("a delivery of unknown outcome stays claimed, shows interrupted, and is never retried, even across a restart", async (t) => {
  const d = await boot(t, { deliver: async () => ({ outcome: "unknown", reason: "the socket closed mid-write" }) });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const added = (await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + 60_000) }))).schedule;
  d.setClock(T0 + 61_000);
  assert.equal(await d.service.runDue(), 1);
  const shown = (await d.service.list({})).schedules[0];
  assert.equal(shown.state, "claimed", "delivery unknown: never finished, never retried");
  assert.equal((await d.service.list({})).runs[0].outcome, "interrupted");
  assert.equal(await d.service.runDue(), 0);

  // A restart: a fresh service over the same store must not resend.
  const deliveries = [];
  const restarted = createScheduleService({
    storage: d.store.storage,
    now: () => d.getClock(),
    timers: false,
    trace: () => {},
    createSession: async () => ({}),
    deliver: async (req) => { deliveries.push(req); return { outcome: "sent" }; },
  });
  t.after(async () => restarted.close());
  await restarted.start();
  await restarted.idle();
  assert.equal(await restarted.runDue(), 0);
  assert.equal(deliveries.length, 0, "a claimed resume is never resent");
  assert.equal((await d.service.list({})).schedules.find((r) => r.id === added.id).state, "claimed");
});

test("retention: terminal rows past 2 days or over 300 are pruned; pending and claimed stay", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const now = d.getClock();
  // Directly: an old completed schedule, an old pending one, and old runs.
  const old = now - 3 * DAY;
  await d.store.sql(
    `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, state, finished_at, created_at, updated_at)
     VALUES ('s-old-done', 'launch', ?, 't', 'p', 'claude', '{}', ?, 'completed', ?, ?, ?)`,
    task.task_id, old, old, old, old,
  );
  await d.store.sql(
    `INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, state, created_at, updated_at)
     VALUES ('s-old-pending', 'launch', ?, 't', 'p', 'claude', '{}', ?, 'pending', ?, ?)`,
    task.task_id, old + DAY, old, old,
  );
  await d.store.sql("INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome) VALUES ('r-old', 'launch', 'timer', 't', ?, ?, 'completed')", old, old);
  await d.store.sql("INSERT INTO schedule_runs (id, action, kind, title, scheduled_at, recorded_at, outcome) VALUES ('r-new', 'launch', 'timer', 't', ?, ?, 'failed')", now, now);
  let pruned = await d.store.apply("schedule.prune", { now });
  assert.deepEqual(pruned, { schedules: 1, runs: 1, logs: [] }, "KAI-156: plus the dropped runs' command logs (none here)");
  assert.deepEqual((await d.store.all("SELECT id FROM schedules ORDER BY id")).map((r) => r.id), ["s-old-pending"]);
  assert.deepEqual((await d.store.all("SELECT id FROM schedule_runs")).map((r) => r.id), ["r-new"]);

  // Over 300 recent terminal rows: the newest 300 stay.
  const ids = await d.store.apply("test.mint", { n: 305 });
  const values = ids.map((id, i) => `('${id}', 'launch', '${task.task_id}', 't', 'p', 'claude', '{}', ${now - HOUR}, 'completed', ${now - 60_000 - i}, ${now - HOUR}, ${now - HOUR})`).join(",");
  await d.store.sql(`INSERT INTO schedules (id, action, task_id, title, prompt, provider, provider_options_json, fire_at, state, finished_at, created_at, updated_at) VALUES ${values}`);
  pruned = await d.store.apply("schedule.prune", { now });
  assert.equal(pruned.schedules, 5);
  const remaining = await d.store.all("SELECT count(*) AS n FROM schedules WHERE state = 'completed'");
  assert.equal(remaining[0].n, 300);
});

test("schedule.list stops before the 200,000-byte answer budget and flags truncated", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const prompt = "x".repeat(20_000);
  for (let i = 0; i < 12; i += 1) {
    await d.add(launchInput(task.task_id, { title: `Big ${i}`, prompt, fire_at: iso(T0 + (i + 1) * HOUR) }));
  }
  const listed = await d.service.list({});
  assert.equal(listed.truncated, true);
  assert.ok(listed.schedules.length < 12, `${listed.schedules.length} rows fit`);
  assert.ok(listed.schedules.length >= 8, "most rows still fit");
  const bytes = Buffer.byteLength(JSON.stringify(listed));
  assert.ok(bytes <= 210_000, `${bytes} bytes`);
  // The byte budget is independent of prompt_chars.
  const cut = await d.service.list({ prompt_chars: 100 });
  assert.equal(cut.truncated, false);
  assert.equal(cut.schedules.length, 12);
});

test("schedule.list puts pending and claimed schedules ahead of earlier terminal rows", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const now = d.getClock();
  const { schedule: completed } = await d.add(launchInput(task.task_id, { title: "Old done", fire_at: iso(T0 + 60_000) }));
  await d.store.sql("UPDATE schedules SET state = 'completed', finished_at = ? WHERE id = ?", now, completed.id);
  const { schedule: expired } = await d.add(resumeInput(task.task_id, agent_id, { title: "Old expired", fire_at: iso(T0 + 2 * 60_000), expires_at: iso(T0 + 10 * 60_000) }));
  await d.store.sql("UPDATE schedules SET state = 'expired', finished_at = ? WHERE id = ?", now, expired.id);
  const { schedule: claimed } = await d.add(resumeInput(task.task_id, agent_id, { title: "Running now", fire_at: iso(T0 + HOUR), expires_at: iso(T0 + 2 * HOUR) }));
  await d.store.sql("UPDATE schedules SET state = 'claimed', claimed_at = ? WHERE id = ?", now, claimed.id);
  const { schedule: pending } = await d.add(launchInput(task.task_id, { title: "Up next", fire_at: iso(T0 + 2 * HOUR) }));
  // With limit 2, only the two active schedules should return even though the terminal rows have earlier fire_at.
  const capped = await d.service.list({ limit: 2 });
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.schedules.map((s) => s.id), [claimed.id, pending.id]);
  const all = await d.service.list({});
  assert.equal(all.truncated, false);
  assert.deepEqual(all.schedules.map((s) => s.id), [claimed.id, pending.id, completed.id, expired.id]);
});
