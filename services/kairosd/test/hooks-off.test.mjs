// KAI-240: the notice on an agent that runs without Kairos's hooks (launch/hooks-off.ts). Every
// provider's real adapter builds the launch here, with a hook client in folders the group can change
// (Ubuntu's defaults), so a changed refusal text or argv breaks these tests. The transcript test shows
// which agents still get messages, which is what the sentence claims.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CODEX_HOOK_CLIENT_SHA256, antigravityAdapter, claudeAdapter, claudeProjectSlug, claudeSessionIdFor, codexAdapter, copilotAdapter, geminiAdapter, loadManifest, storedArgv, unknownEntry } from "@kairos/providers";
import { STORAGE_CODES, uuidv7 } from "@kairos/storage";
import { hooksOff } from "../dist/launch/hooks-off.js";
import { effectiveLaunchEntry } from "../dist/launch/pipeline.js";
import { HookObservationSink } from "../dist/ksp/observations.js";
import { TranscriptDriver } from "../dist/ksp/status-drivers.js";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";

const HOME = "/home/ada";
const SHARE = `${HOME}/.local/share`;
const SESSION = "0193a0c0-0000-7000-8000-0000000000aa";
const CONVERSATION = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
const ADAPTERS = { claude: claudeAdapter, codex: codexAdapter, antigravity: antigravityAdapter, copilot: copilotAdapter, gemini: geminiAdapter };
const reviewed = (provider) => loadManifest().find((e) => e.provider === provider && e.adapter === "full");

/** Facts of the installed hook client whose folders `loose` are group-writable. */
function client(loose, uidOf = () => 1000) {
  const file = (path, sha256) => {
    const dirs = [];
    for (let d = path.slice(0, path.lastIndexOf("/")); ; d = d.slice(0, d.lastIndexOf("/"))) {
      const at = d || "/";
      dirs.push({ path: at, uid: uidOf(at), mode: loose.includes(at) ? 0o775 : 0o755 });
      if (at === "/") break;
    }
    return { path, realpath: path, uid: 1000, mode: loose.includes(path) ? 0o775 : 0o755, dirs, sha256 };
  };
  return { node: file(`${SHARE}/kairos/runtime/1/node/bin/node`, null), script: file(`${SHARE}/kairos/hooks/codex/1/codex-hook-client.mjs`, CODEX_HOOK_CLIENT_SHA256), socket: "/run/user/1000/kairos/ksp.sock", uid: 1000 };
}

/** The facts kairosd stores for one launch, from the provider's own adapter. */
function facts(provider, { hookClient = client([`${HOME}/.local`, SHARE]), resume = null, argv, entry = reviewed(provider), version = "1.2.3", state = "running", claudeProblems = [], ...more } = {}) {
  const req = { session_id: SESSION, runtime_epoch: 2, binary: `/usr/bin/${provider}`, cwd: `${HOME}/work/tree`, runtime_dir: `${SHARE}/kairos/runtimes/1`, runtime_version: version, codex_home: `${HOME}/.codex`, tmp_roots: [],
    hook_client: hookClient, claude_hooks: { client: hookClient, home: `${HOME}/.claude`, plugin_overrides: {}, problems: claudeProblems }, ...(argv ? { argv } : {}) };
  const spec = resume === null ? ADAPTERS[provider].launchSpec(req, entry) : ADAPTERS[provider].resumeSpec({ ...req, provider_session_id: resume }, entry);
  assert.notEqual(spec.refused, true, JSON.stringify(spec));
  return { session_id: SESSION, runtime_epoch: 2, state, runtime: spec.runtime, hook_health: null, argv: storedArgv(spec), reviewed: entry.adapter === "full", ...more };
}
const port = (over = {}) => ({ platform: "linux", home: HOME, uid: 1000, look: () => ({ uid: 1000, mode: 0o40775 }), ...over });
const NONE = "This agent cannot receive messages or scheduled prompts, because ";
const AFTER = "This agent receives messages and scheduled prompts only after it finishes a turn, because ";
const CHMOD = "chmod go-w ~/.local/share ~/.local";
const FOLDERS = `other accounts can change ~/.local/share and ~/.local: run \`${CHMOD}\`, then restart the agent.`;

test("group-writable folders, on Linux and macOS: each provider names the folders and the command", () => {
  for (const platform of ["linux", "darwin"]) {
    const at = port({ platform });
    for (const [provider, options, messages] of [
      ["codex", {}, "none"], ["codex", { resume: CONVERSATION }, "none"],
      ["claude", {}, "after_turn"], ["claude", { resume: CONVERSATION }, "none"],
      ["antigravity", {}, "none"], ["antigravity", { resume: CONVERSATION }, "after_turn"],
    ]) {
      const f = facts(provider, options);
      assert.equal(f.runtime.hooks, "off", provider);
      assert.deepEqual(hooksOff(f, at), { messages, text: (messages === "none" ? NONE : AFTER) + FOLDERS, command: CHMOD }, `${platform} ${provider} ${JSON.stringify(options)}`);
    }
  }
});

test("no notice when the hooks run, for providers without hooks, or with no live session", () => {
  for (const provider of ["codex", "claude", "antigravity"]) {
    const f = facts(provider, { hookClient: client([]) });
    assert.equal(f.runtime.hooks, "enabled", JSON.stringify(f.runtime));
    assert.equal(hooksOff(f, port()), null, provider);
  }
  for (const provider of ["copilot", "gemini"]) assert.equal(hooksOff(facts(provider), port()), null, `${provider} reports its turns through its transcript`);
  assert.equal(hooksOff({ ...facts("codex"), runtime: { provider: "kimi", version: "1", hooks: "gated", hook_problems: [] } }, port()), null, "Kimi's input box is read from the screen");
  assert.equal(hooksOff(null, port()), null);
  assert.equal(hooksOff(facts("codex", { state: "waiting_input" }), port()), null, "an agent that said it waits does get the message");
});

test("the command: a folder already fixed, one that belongs to root, a path with a space, the node binary itself", () => {
  assert.deepEqual(hooksOff(facts("codex"), port({ look: () => ({ uid: 1000, mode: 0o40755 }) })),
    { messages: "none", text: `${NONE}other accounts could change ~/.local/share and ~/.local when it started: that is fixed now, so restart the agent.`, command: null });
  assert.equal(hooksOff(facts("codex"), port({ look: (p) => ({ uid: 1000, mode: p === SHARE ? 0o40755 : 0o40775 }) })).command, "chmod go-w ~/.local");
  const root = facts("codex", { hookClient: client([SHARE, "/home"], (p) => (p === "/home" || p === "/" ? 0 : 1000)) });
  assert.equal(hooksOff(root, port({ look: (p) => ({ uid: p === "/home" ? 0 : 1000, mode: 0o40775 }) })).command, "chmod go-w ~/.local/share && sudo chmod go-w /home");
  const node = `${SHARE}/kairos/runtime/1/node/bin/node`;
  assert.equal(hooksOff(facts("codex", { hookClient: client([node]) }), port()).command, "chmod go-w ~/.local/share/kairos/runtime/1/node/bin/node");
  const spaced = { ...facts("codex"), runtime: { provider: "codex", version: "1", hooks: "off", hook_problems: ["/Users/ada/Library/Application Support is writable by group or others (mode 775)"] } };
  assert.equal(hooksOff(spaced, port({ platform: "darwin", home: "/Users/ada" })).command, "chmod go-w '/Users/ada/Library/Application Support'");
});

test("the other reasons say what to do instead, and never offer a command that would not help", () => {
  const text = (f, at = port()) => { const n = hooksOff(f, at); assert.equal(n.command, null); return n.text; };
  const windows = { ...facts("codex"), runtime: { provider: "codex", version: "1", hooks: "off", hook_problems: ["C:\\Users\\ada can be changed by S-1-5-11 (access 0x1301bf)"] } };
  assert.equal(text(windows, port({ platform: "win32" })), `${NONE}Kairos could not set up its hooks safely (C:\\Users\\ada can be changed by S-1-5-11 (access 0x1301bf)).`, "Windows names the account, and offers no chmod");
  assert.equal(text(facts("claude", { argv: ["--settings", "{}"] })), `${AFTER}it was started with --settings: start it again without --settings.`);
  assert.equal(text(facts("claude", { hookClient: client([]), claudeProblems: ["the user's Claude settings declare hooks that disableAllHooks turns off"] })),
    `${AFTER}your Claude settings turn all hooks off while other hooks are still set up: remove disableAllHooks, or those hooks, from Claude's settings.json, then restart the agent.`);
  assert.equal(text(facts("codex", { hookClient: null })), `${NONE}Kairos could not set up its hooks safely (no installed hook client was inspected at launch).`);
  const ignored = facts("codex", { hookClient: client([]), hook_health: { health: "unavailable", reason: "Codex ignored 1 Kairos hook setting" } });
  assert.equal(text(ignored), `${NONE}Codex ignored the hooks Kairos gave it.`);
  for (const [provider, name] of [["claude", "Claude Code"], ["codex", "Codex"]]) {
    assert.equal(text(facts(provider, { entry: unknownEntry(provider, "99.0.0", "linux"), version: "99.0.0" })), `${NONE}Kairos has not been checked with ${name} 99.0.0 yet.`);
  }
  for (const provider of ["antigravity", "copilot", "gemini"]) {
    const req = { session_id: SESSION, runtime_epoch: 1, binary: `/usr/bin/${provider}`, cwd: HOME, runtime_version: "99.0.0" };
    assert.equal(ADAPTERS[provider].launchSpec(req, unknownEntry(provider, "99.0.0", "linux")).refused, true, `${provider}: such a version does not launch, so it needs no notice`);
  }
  assert.equal(text(facts("codex", { entry: unknownEntry("codex", null, "linux"), version: null })), `${NONE}Kairos could not read the installed Codex version.`);
});

test("what the sentence claims: with hooks off, a new Claude is seen waiting after its turn; a resumed Claude and a Codex never are", async (t) => {
  const store = await openIdentityStore();
  t.after(() => store.close());
  const { task } = await seed(store);
  const home = mkdtempSync(join(tmpdir(), "kairos-hooks-off-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = "/tmp/kairos-hooks-off-cwd";
  const dir = join(home, "projects", claudeProjectSlug(cwd));
  mkdirSync(dir, { recursive: true });
  let driver;
  const sink = new HookObservationSink({ storage: store.storage, codes: STORAGE_CODES, generations: { started: (k, e) => void driver.start(k, e), ended: (k) => driver.end(k) } });
  driver = new TranscriptDriver({ sink, adapters: ADAPTERS, fallbackMs: 50, facts: async (k) => ({ cwd, provider_home: home, started_at: Date.now() - 1_000, entry: null, resumed_provider_session_id: null, ...k }) });
  t.after(() => { driver.stop(); sink.stop(); });
  const afterTurn = async (provider, conversationOf) => {
    const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider });
    await toRunning(store, s);
    const key = { session_id: s.session_id, runtime_epoch: s.runtime_epoch };
    const entry = reviewed(provider);
    sink.launch(key, effectiveLaunchEntry(entry, { provider, version: null, hooks: "off", hook_problems: [] }));
    const sessionId = conversationOf(key);
    const line = (type, extra) => `${JSON.stringify({ type, sessionId, timestamp: new Date().toISOString(), uuid: uuidv7(), ...extra })}\n`;
    writeFileSync(join(dir, `${sessionId}.jsonl`), line("user", { origin: { kind: "human" }, message: { content: "hi" } }) + line("system", { subtype: "turn_duration", durationMs: 5 }));
    const end = Date.now() + 1_500;
    let state;
    do {
      [{ state }] = await store.all("SELECT state FROM sessions WHERE id = ?", s.session_id);
      await new Promise((r) => setTimeout(r, 25));
    } while (state !== "waiting_input" && Date.now() < end);
    return state;
  };
  assert.equal(await afterTurn("claude", (k) => claudeSessionIdFor(k.session_id, k.runtime_epoch)), "waiting_input");
  assert.equal(await afterTurn("claude", () => CONVERSATION), "running", "kairosd learns a resumed conversation's file from a hook");
  assert.equal(await afterTurn("codex", () => uuidv7()), "running");
});

test("schedule.add: refused at once when nothing can arrive, with nothing stored; a warning when it arrives after a turn", async (t) => {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  let notice = null;
  const service = createScheduleService({ storage: store.storage, timers: false, createSession: async () => assert.fail("no launch"), deliver: async () => ({ outcome: "sent" }), hooksOff: async () => notice });
  t.after(async () => { await service.close(); await store.close(); });
  const { task } = await seed(store);
  const s = await store.run("session.create", { task_id: task.task_id, agent_id: null, provider: "codex" });
  await toRunning(store, s);
  const at = Date.now();
  const add = (command_id = uuidv7()) => service.add({ command_id, schedule: { action: "resume", task_id: task.task_id, agent_id: s.agent_id, title: "Message", prompt: "hello", fire_at: new Date(at).toISOString(), expires_at: new Date(at + 60_000).toISOString() } }, "cli");
  const count = async () => (await store.all("SELECT count(*) AS n FROM schedules"))[0].n;

  notice = hooksOff(facts("codex"), port());
  await assert.rejects(add(), (e) => {
    assert.equal(e.error.code, "E_RESUME_NOT_AVAILABLE");
    assert.equal(e.error.message, NONE + FOLDERS);
    assert.deepEqual(e.error.details, { agent_id: s.agent_id, hooks_off: notice });
    return true;
  });
  assert.equal(await count(), 0);

  notice = hooksOff(facts("claude"), port());
  const id = uuidv7();
  assert.deepEqual((await add(id)).warnings, [AFTER + FOLDERS]);
  notice = null;
  assert.equal("warnings" in (await add(id)), false, "a replay answers for now");
  assert.equal("warnings" in (await add()), false);
  assert.equal(await count(), 2);
});
