// KAI-178: Settings › Maximum agents holds for a plain command too (`kairos session create ... -- <command>`).
// Such a launch skips the provider pipeline and goes straight to pty.spawn, so before this only the
// PTY host's own ceiling stopped it. A real kairosd and host; runs when KAIROS_PTY_BIN names a host.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { client, socketPath, startReady, tempSupport } from "./helpers.mjs";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN";

test("a plain command launch and its resume are refused at the working cap, with nothing recorded", { skip, timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const daemon = await startReady(t, support, ["--test-no-dialogs"], { hostBin: HOST_BIN });
  const c = await client.connect(socketPath(support), { timeoutMs: 20_000 });
  t.after(() => c.close());
  assert.equal((await c.request("hello", client.helloBody(daemon.token, { role: "desktop" }))).ok, true);
  const create = (id) => c.request("session.create", { command_id: id, argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-178", agent_id: "cap", resume_argv: ["/bin/cat"] });
  const setMax = async (value) => assert.equal((await c.request("settings.update", { command_id: uuidv7(), changes: { "sessions.max_agents": value } })).ok, true);
  const listed = async () => (await c.request("session.list")).body.sessions.length;
  const ended = async (id) => { for (const end = performance.now() + 10_000; ;) { const row = (await c.request("session.list")).body.sessions.filter((s) => s.session_id === id).at(-1); if (row.state === "exited") return; assert.ok(performance.now() < end, `still ${row.state}`); await new Promise((r) => setTimeout(r, 20)); } };

  await setMax(2);
  const bodies = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
  const batch = await Promise.all(bodies.map(create));
  const ok = batch.filter((r) => r.ok);
  assert.equal(ok.length, 2, JSON.stringify(batch.map((r) => r.error?.code ?? "ok")));
  for (const r of batch) if (!r.ok) { assert.equal(r.error.code, "E_LIMIT_SESSIONS"); assert.equal(r.error.details.max, 2); }
  assert.equal(await listed(), 2, "the refused ones left no session");
  // A retry of one that runs replays it, at the cap.
  const again = await create(bodies[batch.findIndex((r) => r.ok)]);
  assert.equal(again.body.session_id, ok[0].body.session_id);

  // One ends and its slot goes to another launch, so its resume has no room until that one ends.
  const [a, b] = ok.map((r) => ({ session_id: r.body.session_id, runtime_epoch: r.body.runtime_epoch }));
  assert.equal((await c.request("session.terminate", { command_id: uuidv7(), ...a, grace_ms: 500 })).ok, true);
  await ended(a.session_id);
  assert.equal((await create(uuidv7())).ok, true);
  const resume = { command_id: uuidv7(), session_id: a.session_id };
  const refused = await c.request("session.resume", resume);
  assert.equal(refused.error?.code, "E_LIMIT_SESSIONS", JSON.stringify(refused));
  assert.equal((await c.request("session.terminate", { command_id: uuidv7(), ...b, grace_ms: 500 })).ok, true);
  await ended(b.session_id);
  const resumed = await c.request("session.resume", resume);
  assert.equal(resumed.ok, true, JSON.stringify(resumed.error));
  assert.equal(resumed.body.runtime_epoch, 2);
});

test("the same plain command sent twice at once, at the last slot, starts one agent; so does its resume", { skip, timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const daemon = await startReady(t, support, ["--test-no-dialogs"], { hostBin: HOST_BIN });
  // Two connections, as when a client reconnects and sends again, so kairosd works on both sends at once.
  const [c, d] = await Promise.all([1, 2].map(() => client.connect(socketPath(support), { timeoutMs: 20_000 })));
  for (const each of [c, d]) {
    t.after(() => each.close());
    assert.equal((await each.request("hello", client.helloBody(daemon.token, { role: "desktop" }))).ok, true);
  }
  assert.equal((await c.request("settings.update", { command_id: uuidv7(), changes: { "sessions.max_agents": 1 } })).ok, true);
  const rows = async () => (await c.request("session.list")).body.sessions;
  const twice = (type, body) => Promise.all([c.request(type, body), d.request(type, body)]);

  const [first, second] = await twice("session.create", { command_id: uuidv7(), argv: ["/bin/cat"], cwd: "/tmp", env: { PATH: "/usr/bin:/bin" }, cols: 80, rows: 24, task_id: "KAI-178", agent_id: "twice", resume_argv: ["/bin/cat"] });
  assert.equal(first.ok && second.ok, true, JSON.stringify([first.error, second.error]));
  assert.equal(second.body.session_id, first.body.session_id);
  assert.equal((await rows()).length, 1);

  const key = { session_id: first.body.session_id, runtime_epoch: 1 };
  assert.equal((await c.request("session.terminate", { command_id: uuidv7(), ...key, grace_ms: 500 })).ok, true);
  for (const end = performance.now() + 10_000; (await rows()).at(-1).state !== "exited"; await new Promise((r) => setTimeout(r, 20))) assert.ok(performance.now() < end, "the agent did not end");
  const resumed = await twice("session.resume", { command_id: uuidv7(), session_id: key.session_id });
  for (const r of resumed) assert.equal(r.body?.runtime_epoch, 2, JSON.stringify(r.error));
  assert.deepEqual((await rows()).map((r) => r.runtime_epoch).sort(), [1, 2], "one new runtime, recorded once");
});
