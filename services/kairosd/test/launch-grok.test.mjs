// KAI-344: Grok Build CLI through the real launch pipeline, status drivers, restart readers and binding.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { grokAdapter, grokSessionIdFor, loadManifest } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { HookObservationSink } from "../dist/ksp/observations.js";
import { TranscriptDriver } from "../dist/ksp/status-drivers.js";
import { GROK_CLAUDE_ALLOW_NOTICE, GROK_CLAUDE_BYPASS_NOTICE, GROK_SIGNED_OUT_NOTICE, grokBinding, grokHome } from "../dist/launch/grok.js";
import { providerBinary } from "../dist/launch/resolve-binary.js";
import { grokTurnState } from "@kairos/providers";
import { transcriptPathFor } from "../dist/launch/restart.js";

const entry = loadManifest().find((e) => e.provider === "grok");
const lines = (...r) => r.map((x) => `${JSON.stringify(x)}\n`).join("");
/** A stand-in `grok`, beside an `agent` that must never run. */
function fakeGrok(dir) {
  const bin = join(dir, "bin"); mkdirSync(bin); const binary = join(bin, "grok");
  writeFileSync(binary, '#!/bin/sh\nprintf "grok 1.0.116 (d45bc0d81417)\\n"\n'); chmodSync(binary, 0o700);
  writeFileSync(join(bin, "agent"), "#!/bin/sh\nexit 9\n"); chmodSync(join(bin, "agent"), 0o700);
  return { bin, binary };
}

test("a launch passes the context and prompt, and a resume replaces the old context through the real binding", async (t) => {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("grok-runtime-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir)); const host = fakeHost(); let round = 0;
  const { binary } = fakeGrok(files.dir); const env = { HOME: files.dir, PATH: "/usr/bin:/bin" };
  const { pipeline } = makePipeline(store, { host, providers: { grok: grokBinding({ env, resolveBinary: () => binary }) },
    context: async () => { const text = `Synthetic contract v${(round += 1)}`; return { text, characters: text.length, estimated_tokens: 10 }; } });
  const created = await pipeline.create(createBody(seeded, { provider: "grok", provider_options: { argv: ["--model", "grok-4.6"], start_args: ["--", "-Synthetic prompt"] } }), "desktop");
  const first = host.spawns[0]; const id = grokSessionIdFor(created.session_id, 1);
  assert.deepEqual(first.argv, [binary, "--session-id", id, "--permission-mode", "default", "--rules=Synthetic contract v1", "--model", "grok-4.6", "--", "-Synthetic prompt"]);
  const session = join(files.dir, ".grok", "sessions", encodeURIComponent(first.cwd), id); mkdirSync(session, { recursive: true });
  writeFileSync(join(session, "system_prompt.txt"), "You are Grok.\n\n<human_rules>\nSynthetic contract v1\n</human_rules>");
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", id, created.agent_id);
  await store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } }); host.running.clear();
  await pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  const { argv } = host.spawns[1];
  assert.deepEqual(argv.slice(1, 6), ["--resume", id, "--permission-mode", "default", "--system-prompt-file"]);
  assert.equal(readFileSync(argv[6], "utf8"), "You are Grok.\n");
  assert.deepEqual(argv.slice(7), ["--rules=Synthetic contract v2", "--model", "grok-4.6"]);
  assert.equal(argv[6].startsWith(first.cwd), false);
  assert.equal((await store.query("launch.own_identity_source", { session_id: created.session_id })).resumed_provider_session_id, id);
});

test("the event log binds the session, gives its state and wait reason, and captures the prompt once", async (t) => {
  const store = await openLaunchStore(); const files = scratch("grok-driver-");
  let sink; let driver; t.after(async () => { driver?.stop(); sink?.stop(); await store.close(); files.cleanup(); });
  const seeded = await seedRepo(store, makeRepo(files.dir)); const host = fakeHost(); const home = join(files.dir, ".grok"); mkdirSync(home);
  const { pipeline } = makePipeline(store, { host, providers: { grok: { adapter: grokAdapter, prepare: async () => ({ entry, version: "1.0.116", provider_home: home, request: { binary: "/fixture/grok" } }) } } });
  const made = await pipeline.create(createBody(seeded, { provider: "grok", provider_options: { argv: [], start_args: ["--", "Synthetic"] } }), "desktop");
  const key = { session_id: made.session_id, runtime_epoch: 1 }; const id = grokSessionIdFor(made.session_id, 1); const captured = [];
  const cwd = host.spawns[0].cwd; const dir = join(home, "sessions", encodeURIComponent(cwd), id); mkdirSync(dir, { recursive: true });
  const at = Date.now(); const ts = new Date(at).toISOString();
  writeFileSync(join(dir, "updates.jsonl"), lines({ method: "session/update", params: { sessionId: id, update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "PRIVATE prompt" } }, _meta: { eventId: `${id}-2`, agentTimestampMs: at } } }));
  writeFileSync(join(dir, "events.jsonl"), lines({ ts, type: "turn_started" }, { ts, type: "turn_ended", outcome: "completed" }));
  sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: (p) => captured.push(p) }); sink.launch(key, entry);
  driver = new TranscriptDriver({ sink, adapters: { grok: grokAdapter }, facts: async (k) => { const row = await store.query("launch.own_identity_source", { session_id: k.session_id }); return row?.runtime_epoch === k.runtime_epoch ? row : null; } });
  await driver.start(key, entry); await driver.settled();
  const view = await sink.snapshot(made.agent_id);
  assert.deepEqual([view.status.state, view.status.source, view.status.wait_reason], ["waiting_input", "transcript", "turn_end"]);
  assert.equal((await store.query("agent.get", { agent_id: made.agent_id })).provider_session_id, id);
  assert.deepEqual(captured.map((c) => [c.text, c.provider]), [["PRIVATE prompt", "grok"]]);
  assert.equal(JSON.stringify(await store.all("SELECT * FROM observations WHERE agent_id = ?", made.agent_id)).includes("PRIVATE"), false);
  const path = transcriptPathFor({ provider: "grok", provider_session_id: id, provider_home: home, cwd, session_id: made.session_id, runtime_epoch: 1 });
  assert.equal(path, join(dir, "events.jsonl"));
  assert.equal(grokTurnState(readFileSync(path, "utf8").split("\n")), "idle");
});

test("the binding resolves grok and never agent, reads Claude's settings and sign-in presence, and writes nothing", async (t) => {
  const files = scratch("grok binding "); t.after(files.cleanup);
  const { bin, binary } = fakeGrok(files.dir); const env = { HOME: files.dir, PATH: `${bin}:/usr/bin:/bin` };
  const prepare = (extra = {}) => grokBinding({ env: { ...env, ...extra }, resolveBinary: () => binary }).prepare({ session_id: uuidv7(), runtime_epoch: 1, cwd: files.dir, options: {} });
  const plain = await prepare();
  assert.deepEqual([plain.entry.provider, plain.version, plain.provider_home, plain.env], ["grok", "1.0.116", join(files.dir, ".grok"), undefined]);
  assert.deepEqual([plain.request.claude_permission_notice, plain.request.launch_notices], [null, [GROK_SIGNED_OUT_NOTICE]]);
  assert.deepEqual(readdirSync(files.dir), ["bin"]);
  assert.equal(basename(providerBinary("grok", undefined, env)), "grok");
  mkdirSync(join(files.dir, ".claude")); const settings = join(files.dir, ".claude", "settings.json");
  writeFileSync(settings, '{ // comment\n "permissions": { "allow": ["Bash(git *)"] } }');
  assert.equal((await prepare()).request.claude_permission_notice, GROK_CLAUDE_ALLOW_NOTICE);
  writeFileSync(settings, '{ "permissions": { "defaultMode": "bypassPermissions" } }');
  assert.equal((await prepare()).request.claude_permission_notice, GROK_CLAUDE_BYPASS_NOTICE);
  // Presence only: a sign-in file nobody can read still counts, and is never opened.
  const home = join(files.dir, "moved"); mkdirSync(home); writeFileSync(join(home, "auth.json"), "", { mode: 0o000 });
  const moved = await prepare({ GROK_HOME: home });
  assert.deepEqual([moved.provider_home, moved.env, moved.request.launch_notices], [home, { GROK_HOME: { literal: home } }, []]);
  assert.throws(() => grokHome({ GROK_HOME: "relative" }), /absolute/);
  assert.equal(existsSync(join(files.dir, ".grok")), false); assert.equal(dirname(binary), bin);
});
