// KAI-218: Antigravity CLI through the real launch pipeline, status drivers and restart readers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { antigravityAdapter, antigravityTranscriptPath, loadManifest } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { createBody, fakeHost, makePipeline, makeRepo, openLaunchStore, scratch, seedRepo } from "./launch-helpers.mjs";
import { HookObservationSink } from "../dist/ksp/observations.js";
import { TranscriptDriver } from "../dist/ksp/status-drivers.js";
import { antigravityBinding } from "../dist/launch/antigravity.js";
import { providerBinary } from "../dist/launch/resolve-binary.js";
import { antigravityTurnState, transcriptPathFor } from "../dist/launch/restart.js";

const entry = loadManifest().find((e) => e.provider === "antigravity");
const id = "512d7d63-e859-4442-a954-30b77cfd8f75";
const after = (argv, flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));

test("a launch gives agy the context outside the checkout, and a resume names the conversation with refreshed context", async (t) => {
  const store = await openLaunchStore(); t.after(() => store.close());
  const files = scratch("antigravity-runtime-"); t.after(files.cleanup);
  const seeded = await seedRepo(store, makeRepo(files.dir)); const host = fakeHost(); let round = 0;
  const { pipeline } = makePipeline(store, { host, providers: { antigravity: { adapter: antigravityAdapter, prepare: async () => ({ entry, version: "1.5.30", request: { binary: "/opt/homebrew/bin/agy", runtime_version: "1.5.30", hook_client: null } }) } },
    context: async () => { const text = `Synthetic contract v${(round += 1)}`; return { text, characters: text.length, estimated_tokens: 10 }; } });
  const created = await pipeline.create(createBody(seeded, { provider: "antigravity", provider_options: { argv: ["--model", "gemini-4-neon"], start_args: ["-i", "Synthetic prompt"], role: "orchestrator" } }), "desktop");
  const first = host.spawns[0];
  assert.deepEqual(first.argv.slice(-2), ["-i", "Synthetic prompt"]);
  const [dir] = after(first.argv, "--add-dir");
  assert.ok(!dir.startsWith(first.cwd));
  assert.equal(readFileSync(join(dir, "AGENTS.md"), "utf8"), "Synthetic contract v1");
  assert.deepEqual(JSON.parse(after(first.argv, "--settings")[0]).trustedWorkspaces, [first.cwd, dir]);
  assert.equal(execFileSync("git", ["status", "--porcelain", "--ignored"], { cwd: first.cwd, encoding: "utf8" }), "", "nothing is written into the worktree");
  await store.sql("UPDATE agents SET provider_session_id = ? WHERE id = ?", id, created.agent_id);
  await store.apply("session.trigger", { session_id: created.session_id, runtime_epoch: 1, trigger: { kind: "host_lost" } }); host.running.clear();
  await pipeline.resume({ command_id: uuidv7(), session_id: created.session_id }, "desktop");
  const resumed = host.spawns[1];
  assert.deepEqual(after(resumed.argv, "--conversation"), [id]);
  assert.equal(resumed.argv.includes("Synthetic prompt") || resumed.argv.includes("-i"), false);
  assert.equal(readFileSync(join(after(resumed.argv, "--add-dir")[0], "AGENTS.md"), "utf8"), "Synthetic contract v2");
  assert.equal((await store.query("launch.own_identity_source", { session_id: created.session_id })).resumed_provider_session_id, id);
});

test("the status line binds the conversation, then the transcript gives turn state and one prompt capture", async (t) => {
  const store = await openLaunchStore(); const files = scratch("antigravity-driver-");
  let sink; let driver; t.after(async () => { driver?.stop(); sink?.stop(); await store.close(); files.cleanup(); });
  const seeded = await seedRepo(store, makeRepo(files.dir)); const host = fakeHost(); const home = join(files.dir, "agy-home"); mkdirSync(home, { recursive: true });
  const { pipeline } = makePipeline(store, { host, providers: { antigravity: { adapter: antigravityAdapter, prepare: async () => ({ entry, version: "1.5.30", provider_home: home, request: { binary: "/fixture/agy", hook_client: null } }) } } });
  const made = await pipeline.create(createBody(seeded, { provider: "antigravity", provider_options: { argv: [], start_args: ["-i", "Synthetic initial"] } }), "desktop");
  const key = { session_id: made.session_id, runtime_epoch: 1 }; const captured = [];
  sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, userPrompt: (p) => captured.push(p) }); sink.launch(key, entry);
  driver = new TranscriptDriver({ sink, adapters: { antigravity: antigravityAdapter }, facts: async (k) => { const row = await store.query("launch.own_identity_source", { session_id: k.session_id }); return row?.runtime_epoch === k.runtime_epoch ? row : null; } });
  await driver.start(key, entry);
  const path = antigravityTranscriptPath(home, id); mkdirSync(dirname(path), { recursive: true });
  const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  writeFileSync(path, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: at, content: "<USER_REQUEST>\nSynthetic PRIVATE initial\n</USER_REQUEST>" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at, content: "PRIVATE reply" },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  driver.hookSeen(key, id); await driver.settled();
  const view = await sink.snapshot(made.agent_id);
  assert.deepEqual([view.status.state, view.status.source, view.status.wait_reason], ["waiting_input", "transcript", "turn_end"]);
  assert.equal((await store.query("agent.get", { agent_id: made.agent_id })).provider_session_id, id);
  assert.deepEqual(captured.map((c) => [c.text, c.provider]), [["Synthetic PRIVATE initial", "antigravity"]]);
  assert.equal(JSON.stringify(await store.all("SELECT * FROM observations WHERE agent_id = ?", made.agent_id)).includes("PRIVATE"), false);
  assert.equal(transcriptPathFor({ provider: "antigravity", provider_session_id: id, provider_home: home, cwd: host.spawns[0].cwd, session_id: made.session_id, runtime_epoch: 1 }), path);
  assert.equal(antigravityTurnState(readFileSync(path, "utf8").split("\n")), "idle");
  appendFileSync(path, `${JSON.stringify({ step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: at, tool_calls: [{ name: "ask_question" }] })}\n`);
  assert.equal(antigravityTurnState(readFileSync(path, "utf8").split("\n")), "question");
  appendFileSync(path, `${JSON.stringify({ step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: at, content: "a" })}\n`);
  assert.equal(antigravityTurnState(readFileSync(path, "utf8").split("\n")), "mid_turn");
  assert.equal(antigravityTurnState([]), "unknown");
  const both = JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }, { name: "ask_question" }] });
  assert.equal(antigravityTurnState([both]), "mid_turn", "the command before the question is still running");
  assert.equal(antigravityTurnState([both, JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE" })]), "question");
  // Esc while the model answers leaves no line: only the status line's idle says the turn is over.
  assert.equal(await sink.reportedIdle(key), false, "no report yet");
  const report = (agent_state, at) => sink.report({ kind: "hook", ...key }, { kind: "observation", ...key, observation: { agent_state, conversation_id: id, kairos_observed_at: at } });
  await report("working", Date.now()); assert.equal(await sink.reportedIdle(key), false);
  await report("idle", Date.now()); assert.equal(await sink.reportedIdle(key), true);
  // SIGTERM makes agy report idle in the middle of a turn, just before it exits.
  assert.equal(await sink.reportedIdle(key, Date.now() + 500), false, "reported as the process ended");
  assert.equal(await sink.reportedIdle(key, Date.now() + 60_000), true, "idle long before the end");
  assert.equal(await sink.reportedIdle({ ...key, runtime_epoch: 2 }), false);
});

test("the binding finds `agy`, names its data folder, installs the status client, and never writes the provider home", async (t) => {
  const files = scratch("antigravity binding "); t.after(files.cleanup);
  const bin = join(files.dir, "bin"); mkdirSync(bin); const binary = join(bin, "agy");
  writeFileSync(binary, '#!/bin/sh\nprintf "1.5.30\\n"\n'); chmodSync(binary, 0o700);
  const env = { HOME: files.dir, PATH: `${bin}:/usr/bin:/bin` };
  const supportDir = join(files.dir, "support"); mkdirSync(supportDir, { mode: 0o700 });
  const prepared = await antigravityBinding({ supportDir, socketPath: join(supportDir, "ksp.sock"), env, resolveBinary: () => binary }).prepare({ session_id: uuidv7(), runtime_epoch: 1, cwd: files.dir, options: {} });
  assert.equal(prepared.entry.provider, "antigravity");
  assert.equal(prepared.provider_home, join(files.dir, ".gemini", "antigravity-cli"));
  assert.equal(prepared.request.hook_client.socket, join(supportDir, "ksp.sock"));
  assert.equal(existsSync(join(files.dir, ".gemini")), false);
  assert.equal(providerBinary("antigravity", binary, env), binary);
  assert.match(providerBinary("antigravity", undefined, env), /\/agy$/);
  // KAI-191: with a desktop login agy reads its sign-in from the Keychain, so nothing is set.
  assert.equal(prepared.env?.SSH_CONNECTION, undefined);
  const headless = await antigravityBinding({ supportDir, socketPath: join(supportDir, "ksp.sock"), env: { ...env, KAIROS_PTY_LAUNCHD_DOMAIN: "user" }, resolveBinary: () => binary })
    .prepare({ session_id: uuidv7(), runtime_epoch: 1, cwd: files.dir, options: {} });
  assert.deepEqual(headless.env, { SSH_CONNECTION: { literal: "127.0.0.1 1 127.0.0.1 22" } }, "without one, agy reads its sign-in file only in an SSH session");
});
