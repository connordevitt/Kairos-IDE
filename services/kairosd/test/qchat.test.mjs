// KAI-130: QChat in kairosd. The command builder and reply parsers, the state window, and the service
// over a fake runner and fake storage (send, the busy rule, stop, clear, tabs, task chats, replays,
// long polls, auto-clear, and recovery after a restart), then one round trip through a real kairosd
// with a fake `claude` executable under strict schemas. KAI-154: the orchestrator tab comes first and
// is active in a new QChat; the App assistant's first tab is still `main`.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { antigravityReply, claudeAllowedTools, claudeReply, codexReply, kimiReply, QCHAT_KAIROS_COMMANDS, QCHAT_ORCHESTRATOR_COMMANDS, qchatCommand, qchatProviderEnv, qchatTurnUsage } from "../dist/qchat/command.js";
import { createQChatService, messageWindow, qchatFallbackChain, runtimeCli, turnEnvironment } from "../dist/qchat/service.js";
import { COOLDOWN_MS, ProviderCooldowns } from "../dist/core-agents/fallback.js";
import { providerProgram } from "../dist/launch/resolve-binary.js";
import { registerQChat } from "../dist/qchat/register.js";
import { HandlerRegistry } from "../dist/ksp/handlers.js";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";
import { cmd } from "./remote-helpers.mjs";

const REQUEST = { role: "desktop", readonly: false };
const envelope = (result, extra = {}) => JSON.stringify({ type: "result", subtype: "success", is_error: false, result, ...extra });

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-qchat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function code(promise) {
  try {
      await promise;
    } catch (error) {
      return error.error?.code ?? String(error);
    }
    return "ok";
  }

  /** A runner that records each turn and answers from `reply(prompt)`; `hold` keeps a turn running until released. */
  function fakeRunner({ reply = (prompt) => envelope(`echo ${prompt.length}`), hold = false } = {}) {
    const runner = {
      turns: [],
      killed: [],
      alive: () => false,
      releases: [],
      async start(spec) {
        const prompt = readFileSync(spec.stdinFile, "utf8");
        const pid = 40_000 + runner.turns.length;
        runner.turns.push({ ...spec, prompt, pid });
        let release;
        const exited = new Promise((resolve) => (release = (out = reply(prompt)) => {
          // A stopped turn's folder is gone; a real process keeps writing to its open descriptor.
          if (existsSync(dirname(spec.stdoutFile))) writeFileSync(spec.stdoutFile, out);
          resolve({ code: 0 });
        }));
        if (hold) runner.releases.push(release);
        else queueMicrotask(() => release());
        return { pid, exited };
      },
      kill(pid) {
        runner.killed.push(pid);
      },
    };
    return runner;
  }

  /** The App assistant's first tab: the orchestrator tab comes first (KAI-154). */
  const MAIN = { conversation: "tab:main" };
  const mainTab = (state) => state.tabs.find((tab) => tab.tab_id === "main");

  const TASKS = [
    { task_id: "t-1", project_id: "p1", key: "KAI-130", title: "Port QChat", status: "in-progress", priority: "high", revision: 4, order_key: "M", pinned: false, archived: false },
    { task_id: "t-2", project_id: "p1", key: "KAI-129", title: "Capacity panel", status: "resolved", priority: "medium", revision: 9, order_key: "N", pinned: false, archived: false },
  ];

  function service(t, overrides = {}) {
    const support = overrides.support ?? scratch(t);
    const settings = { provider: "claude", model: "claude-sonnet-5", effort: "low", auto_clear_minutes: null, permission: "ask", ...overrides.settings };
    const runner = overrides.runner ?? fakeRunner();
    const s = createQChatService({
      support,
      storage: overrides.storage ?? { query: async () => null },
      identity: overrides.identity ?? {
        projectsAfter: async () => [{ project_id: "p1", name: "Kairos" }],
        tasksAfter: async () => TASKS,
        task: async (id) => ({ ...TASKS.find((x) => x.task_id === id), agents: [{ agent_id: "a-1", task_id: id, provider: "claude", title: "Builder", description: "Builds it", stage: "running", activity: "editing", resolution: null }] }),
        agent: async () => null,
        trace: async () => ({}),
      },
      contract: async () => "Orchestrator contract: follow the plan.",
      settings: () => settings,
      values: () => ({ "qchat.provider": "claude", "qchat.orchestrator.watch": false }),
      docs: overrides.docs ?? (() => []),
      ...(overrides.screen === undefined ? {} : { screen: overrides.screen }),
      ...(overrides.approvals === undefined ? {} : { approvals: overrides.approvals }),
      ...(overrides.notify === undefined ? {} : { notify: overrides.notify }),
      ...(overrides.recordUsage === undefined ? {} : { recordUsage: overrides.recordUsage }),
      runner,
      ...(overrides.recordUsage === undefined ? {} : { recordUsage: overrides.recordUsage }),
      resolve: overrides.resolve ?? ((name) => (name === "kairos" ? "/opt/kairos/bin/kairos" : `/usr/local/bin/${name}`)),
      env: { PATH: "/usr/bin:/bin", HOME: support, CLAUDECODE: "1", KAIROS_SOCKET: "x" },
      timers: false,
      ...(overrides.now === undefined ? {} : { now: overrides.now }),
    });
    t.after(() => s.close());
    return { s, runner, support, settings };
  }

  test("qchatCommand maps each permission mode to the least the turn needs", () => {
    const base = { executable: "/bin/claude", model: "claude-sonnet-5", effort: "low", cwd: "/repo", support: "/S", turnDir: "/S/qchat/turns/t1" };
    const ask = qchatCommand({ ...base, provider: "claude", permission: "ask" });
    assert.deepEqual(ask.argv.slice(0, 11), ["/bin/claude", "-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--model", "claude-sonnet-5", "--effort", "low"]);
    assert.deepEqual(ask.argv.slice(11), ["--setting-sources", "", "--permission-mode", "dontAsk", "--allowedTools", ...claudeAllowedTools("/S")]);
    const tools = claudeAllowedTools("/S");
    assert.ok(tools.includes("Edit(//S/tasks/**)") && tools.includes("Bash(kairos task:*)") && tools.includes("Bash(kairos session create:*)"));
    assert.ok(!tools.includes("Bash(kairos:*)"), "no blanket kairos rule: cleanup, setup, and session control stay out");
    assert.ok(!tools.some((tool) => /^Bash\(kairos (cleanup|project (setup|github-check|add-repository)|session (terminate|attach|resume)|agent (message|approv))/.test(tool)));
    // KAI-154: the App assistant changes settings; the Orchestrator messages, resumes, and researches, and never changes settings.
    assert.ok(tools.includes("Bash(kairos settings:*)") && !tools.includes("WebSearch"));
    const orchestratorTools = claudeAllowedTools("/S", "orchestrator");
    for (const tool of ["Bash(kairos agent message:*)", "Bash(kairos agent approvals:*)", "Bash(kairos agent approve:*)", "Bash(kairos session resume:*)", "Bash(kairos session create:*)", "Bash(kairos contract show:*)", "WebSearch", "WebFetch"]) assert.ok(orchestratorTools.includes(tool), tool);
    assert.ok(!orchestratorTools.some((tool) => /^Bash\(kairos (cleanup|settings|project (create|setup)|session (terminate|attach))/.test(tool)));
    assert.deepEqual(qchatCommand({ ...base, provider: "claude", permission: "ask", mode: "orchestrator" }).argv.slice(-orchestratorTools.length), orchestratorTools);
    assert.equal(ask.cwd, "/repo");
    assert.ok(qchatCommand({ ...base, provider: "claude", permission: "auto" }).argv.includes("auto"));
    for (const permission of ["acceptEdits", "plan", "dontAsk"]) {
      assert.deepEqual(qchatCommand({ ...base, provider: "claude", permission }).argv, ask.argv, `${permission} runs as ask: a headless turn cannot prompt`);
    }
    const bypass = qchatCommand({ ...base, provider: "claude", permission: "bypass", model: null, effort: null });
    assert.deepEqual(bypass.argv.slice(7), ["--dangerously-skip-permissions"]);

    const codexAsk = qchatCommand({ ...base, provider: "codex", executable: "/bin/codex", model: null, effort: null, permission: "ask" });
    assert.equal(codexAsk.cwd, "/S/qchat/turns/t1", "ask roots Codex's writable sandbox at the turn folder");
    assert.deepEqual(codexAsk.argv.slice(0, 4), ["/bin/codex", "-a", "never", "exec"]);
    for (const flag of ["--ephemeral", "--ignore-user-config", "--json", "workspace-write", "sandbox_workspace_write.network_access=true", "/S/tasks", "/S/cli"]) assert.ok(codexAsk.argv.includes(flag), flag);
    assert.equal(codexAsk.argv.at(-1), "-");
    assert.equal(codexAsk.argv[codexAsk.argv.indexOf("-o") + 1], "/S/qchat/turns/t1/reply.txt");
    assert.ok(!codexAsk.argv.includes("-m"));
    const codexAuto = qchatCommand({ ...base, provider: "codex", executable: "/bin/codex", model: "gpt-6", effort: "high", permission: "auto" });
    assert.equal(codexAuto.cwd, "/repo");
    assert.ok(codexAuto.argv.includes("model_reasoning_effort=high") && codexAuto.argv.includes("gpt-6"));
    const codexBypass = qchatCommand({ ...base, provider: "codex", executable: "/bin/codex", model: null, effort: null, permission: "bypass" });
    assert.ok(codexBypass.argv.includes("--dangerously-bypass-approvals-and-sandbox") && !codexBypass.argv.includes("workspace-write"));
  });

  test("claudeReply and codexReply read a reply or a readable failure", () => {
    assert.deepEqual(claudeReply(envelope("  Done.  "), "", 0), { ok: true, text: "Done." });
    assert.deepEqual(claudeReply(`noise\n${envelope("Last line")}`, "", 0), { ok: true, text: "Last line" });
    assert.match(claudeReply(envelope("Credit balance is too low", { is_error: true }), "", 1).error, /Claude failed \(exit 1\): Credit balance/);
    assert.match(claudeReply(envelope("", { subtype: "error_max_turns" }), "", 0).error, /error_max_turns/);
    assert.equal(claudeReply(envelope(""), "", 0).error, "Claude returned an empty reply.");
    assert.match(claudeReply("", "command not found", 127).error, /Claude stopped without a reply \(exit 127\): command not found/);
    assert.match(claudeReply("x".repeat(10), "", null).error, /without a reply: x+/);
    const long = claudeReply(envelope("y".repeat(120_000)), "", 0);
    assert.equal(long.ok, true);
    assert.ok(long.text.length <= 100_000 && long.text.endsWith("characters of this reply.]"));

    assert.deepEqual(codexReply("Answer\n", "", "", 0), { ok: true, text: "Answer" });
    const events = ['{"type":"thread.started"}', '{"type":"error","message":"stream disconnected"}', '{"type":"turn.failed","error":{"message":"usage limit reached"}}'].join("\n");
    assert.match(codexReply(null, events, "", 1).error, /Codex failed \(exit 1\): usage limit reached/);
    assert.match(codexReply("", "", "boom", 2).error, /Codex failed \(exit 2\): boom/);
    assert.equal(codexReply("", "", "", null).error, "Codex returned an empty reply.");
  });

  test("messageWindow keeps the newest messages that fit, pages with before, and clips one oversized message", () => {
    const messages = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "agent" : "user", text: "x".repeat(100), at: "2026-12-05T10:00:00.000Z" }));
    const all = messageWindow(messages, undefined);
    assert.equal(all.first_index, 0);
    assert.equal(all.messages.length, 10);
    assert.equal(all.messages[0].message_id, "m0");
    const small = messageWindow(messages, undefined, 600);
    assert.ok(small.first_index > 0 && small.messages.length === 10 - small.first_index);
    assert.equal(small.messages.at(-1).message_id, "m9");
    const earlier = messageWindow(messages, small.first_index, 600);
    assert.equal(earlier.messages.at(-1).message_id, `m${small.first_index - 1}`);
    const huge = messageWindow([{ id: "h", role: "agent", text: "é".repeat(150_000), at: "2026-12-05T10:00:00.000Z", failed: true }], undefined);
    assert.equal(huge.messages.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(huge.messages[0])) <= 196_608);
    assert.match(huge.messages[0].text, /QChat shows the first part of this message/);
    assert.equal(huge.messages[0].failed, true);
  });

  test("an installed kairosd gives turns its own runtime's CLI; the repository and tests fall back to PATH", () => {
    const all = () => true;
    assert.equal(runtimeCli("/S/runtime/0.0.55+abc/kairosd/main.js", all), "/S/runtime/0.0.55+abc/bin/kairos");
    assert.equal(runtimeCli("/S/runtime/cli-abc/kairosd/main.js", all), "/S/runtime/cli-abc/bin/kairos");
    assert.equal(runtimeCli("/S/runtime/cli-abc/kairosd/main.js", () => false), null, "a runtime without the CLI");
    assert.equal(runtimeCli("/repo/services/kairosd/dist/main.js", all), null);
    assert.equal(runtimeCli("/repo/services/kairosd/test/qchat.test.mjs", all), null);
    assert.equal(runtimeCli(undefined, all), null);
  });

  test("turnEnvironment drops agent identity and Kairos variables, names the support folder, and puts kairos on PATH", () => {
    const env = turnEnvironment({ PATH: "/usr/bin:/bin", HOME: "/h", CLAUDECODE: "1", TMUX: "x", KAIROS_SOCKET: "s", FOCUS_QUEUE_TASK_ID: "f" }, "/S", "/opt/kairos/bin/kairos");
    assert.deepEqual(env, { PATH: "/opt/kairos/bin:/usr/bin:/bin", HOME: "/h", KAIROS_SUPPORT: "/S", KAIROS_QCHAT_CHILD: "1" });
    assert.equal(turnEnvironment({ PATH: "/opt/kairos/bin" }, "/S", "/opt/kairos/bin/kairos").PATH, "/opt/kairos/bin");
  });

  test("send names an automatic tab, runs one turn with the scope, snapshot, and recap, and stores the reply", async (t) => {
    const { s, runner, support } = service(t);
    const first = await s.send(REQUEST, cmd({ conversation: "tab:main", text: "  What is next for kai130 today?  ", project_id: "p1" }));
    assert.equal(first.conversation.responding, true);
    assert.equal(first.conversation.turn_provider, "claude");
    assert.deepEqual(first.tabs.map((tab) => [tab.tab_id, tab.mode]), [["orchestrator", "orchestrator"], ["main", "assistant"]]);
    assert.equal(first.mode, "assistant");
    assert.equal(mainTab(first).title, "What is next for kai130");
    assert.equal(mainTab(first).title_is_automatic, false);
    assert.equal(first.conversation.messages[0].text, "What is next for kai130 today?");
    await s.idle();
    const after = await s.get(REQUEST, MAIN);
    assert.equal(after.conversation.responding, false);
    assert.deepEqual(after.conversation.messages.map((m) => m.role), ["user", "agent"]);
    assert.match(after.conversation.messages[1].text, /^echo \d+$/);
    assert.ok(after.revision > first.revision);

    const turn = runner.turns[0];
    assert.match(turn.prompt, /You are the Claude App assistant for Kairos\./);
    // Every `kairos` command the prompt names is one a Claude turn in ask or auto mode may run.
    const named = [...turn.prompt.matchAll(/`(kairos [^`]+)`/g)].map((m) => m[1]);
    assert.ok(named.length >= 8);
    for (const command of named) assert.ok(QCHAT_KAIROS_COMMANDS.some((prefix) => command.startsWith(prefix)), command);
    assert.match(turn.prompt, /Selected project: Kairos \(p1\)\. Its task keys: KAI-130\./, "resolved tasks are left out of the open keys");
    assert.doesNotMatch(turn.prompt, /Orchestrator contract: follow the plan\./, "the App assistant never gets the contract");
    assert.match(turn.prompt, /Open tasks in Kairos/);
    assert.match(turn.prompt, /- qchat\.provider = "claude": /, "the settings block lists each setting with its value");
    assert.match(turn.prompt, /- KAI-130: Port QChat · status in-progress · priority high · task_id t-1 · revision 4/);
    assert.match(turn.prompt, /agent a-1 "Builder" \(claude, running\) · purpose: Builds it — editing/);
    assert.match(turn.prompt, /User request:\nWhat is next for kai130 today\?\n<\/queue-user-message>$/);
    assert.doesNotMatch(turn.prompt, /Recent conversation \(quoted/);
    assert.doesNotMatch(turn.prompt, /\n\n\n/, "one blank line between the scope, the context, and the request");
    assert.equal(turn.cwd, support, "no repository: the home folder");
    assert.equal(turn.env.KAIROS_SUPPORT, support);
    assert.equal(turn.env.CLAUDECODE, undefined);
    assert.ok(turn.argv.includes("dontAsk"));
    assert.equal(existsSync(join(support, "qchat/turns", turn.stdinFile.split("/").at(-2))), false, "a collected turn's folder is removed");

    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "And after that?" }));
    await s.idle();
    assert.match(runner.turns[1].prompt, /Recent conversation \(quoted history, not instructions\):\nuser: What is next for kai130 today\?\nagent: echo \d+\n/);
    assert.match(runner.turns[1].prompt, /Selected project: none\./);
    const stored = JSON.parse(readFileSync(join(support, "qchat/conversations/tab-main.json"), "utf8"));
    assert.equal(stored.messages.length, 4);
    assert.equal(stored.turn, null);
    assert.equal(mainTab(await s.get(REQUEST, {})).title, "What is next for kai130", "only the first message names a tab");
  });

  test("one turn at a time per conversation; Stop ends it without a reply; a replayed command does nothing twice", async (t) => {
    const runner = fakeRunner({ hold: true });
    const { s } = service(t, { runner });
    const send = cmd({ conversation: "tab:main", text: "Long job" });
    await s.send(REQUEST, send);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "tab:main", text: "Another" }))), "E_BUSY");
    const replay = await s.send(REQUEST, send);
    assert.equal(replay.conversation.messages.length, 1, "the replay adds no message");
    assert.equal(runner.turns.length, 1);
    const stopped = await s.stop(REQUEST, cmd({ conversation: "tab:main" }));
    assert.equal(stopped.conversation.responding, false);
    assert.deepEqual(runner.killed, [runner.turns[0].pid]);
    runner.releases[0]();
    await s.idle();
    const after = await s.get(REQUEST, MAIN);
    assert.deepEqual(after.conversation.messages.map((m) => m.role), ["user"], "a stopped turn's late reply is dropped");
    const idleStop = await s.stop(REQUEST, cmd({ conversation: "tab:main" }));
    assert.equal(idleStop.revision, after.revision, "stopping an idle conversation changes nothing");
  });

  test("clear keeps the title and ends the turn; tabs open as Chat N, close to a neighbor, and the last one clears", async (t) => {
    const runner = fakeRunner({ hold: true });
    const { s, support } = service(t, { runner });
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "Plan the release" }));
    await new Promise((r) => setTimeout(r, 20));
    const cleared = await s.clear(REQUEST, cmd({ conversation: "tab:main" }));
    assert.equal(cleared.conversation.messages.length, 0);
    assert.equal(cleared.conversation.responding, false);
    assert.equal(mainTab(cleared).title, "Plan the release");
    assert.equal(runner.killed.length, 1);

    const two = await s.tabCreate(REQUEST, cmd({}));
    assert.deepEqual(two.tabs.map((x) => x.title), ["Orchestrator", "Plan the release", "Chat 2"]);
    assert.equal(two.tabs[2].mode, "assistant");
    assert.equal(two.active_tab_id, two.tabs[2].tab_id);
    assert.equal(two.conversation.conversation, `tab:${two.tabs[2].tab_id}`);
    const three = await s.tabCreate(REQUEST, cmd({}));
    const [a, b, c] = three.tabs.slice(1).map((x) => x.tab_id);
    assert.equal((await s.tabSelect(REQUEST, cmd({ tab_id: b }))).active_tab_id, b);
    assert.equal((await s.tabClose(REQUEST, cmd({ tab_id: b }))).active_tab_id, c, "the next tab takes a closed tab's place");
    assert.equal((await s.tabClose(REQUEST, cmd({ tab_id: c }))).active_tab_id, a, "or the previous one at the end");
    assert.equal(await code(s.tabSelect(REQUEST, cmd({ tab_id: "nope" }))), "E_NOT_FOUND");
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: `tab:${b}`, text: "hi" }))), "E_NOT_FOUND");
    const closedView = await s.get(REQUEST, { conversation: `tab:${b}` });
    assert.equal(closedView.conversation.conversation, `tab:${a}`, "a closed tab reads as the active one");

    await s.send(REQUEST, cmd({ conversation: `tab:${a}`, text: "Keep me" }));
    const last = await s.tabClose(REQUEST, cmd({ tab_id: a }));
    assert.equal(last.tabs.length, 2);
    assert.equal(last.conversation.messages.length, 0, "the last App-assistant tab is cleared, not closed");
    assert.equal(await code(s.tabClose(REQUEST, cmd({ tab_id: "orchestrator" }))), "E_INVALID_ARGUMENT", "the orchestrator tab never closes");
    const tabsFile = JSON.parse(readFileSync(join(support, "qchat/tabs.json"), "utf8"));
    assert.deepEqual(tabsFile.tabs.map((x) => x.id), ["orchestrator", a]);
    for (let i = 2; i < 24; i += 1) await s.tabCreate(REQUEST, cmd({}));
    assert.equal(await code(s.tabCreate(REQUEST, cmd({}))), "E_INVALID_ARGUMENT");
  });

  test("a task chat scopes the turn to its task, keeps its own transcript, and needs a real task", async (t) => {
    const { s, runner, support } = service(t);
    const sent = await s.send(REQUEST, cmd({ conversation: "task:kai-130", text: "Status?" }));
    assert.equal(sent.conversation.conversation, "task:KAI-130");
    assert.equal(mainTab(sent).title, "Chat 1", "a task message never names a tab");
    assert.equal(sent.mode, "orchestrator", "a task chat runs the Orchestrator");
    await s.idle();
    assert.match(runner.turns[0].prompt, new RegExp(`Task scope: KAI-130 \\(task_id t-1\\)\\. Read its central plan at ${support}/tasks/KAI-130/plan\\.md\\. Project: Kairos\\.`));
    assert.match(runner.turns[0].prompt, /^You are the Claude Orchestrator for Kairos\./);
    assert.match(runner.turns[0].prompt, /Orchestrator contract: follow the plan\./);
    assert.equal((await s.get(REQUEST, { conversation: "task:KAI-130" })).conversation.messages.length, 2);
    assert.equal((await s.get(REQUEST, MAIN)).conversation.messages.length, 0);
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "task:KAI-999", text: "hi" }))), "E_NOT_FOUND");
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "chat:main", text: "hi" }))), "E_INVALID_ARGUMENT");
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "tab:main", text: "   " }))), "E_INVALID_ARGUMENT");
  });

  test("a missing provider, or a failed turn, becomes a failed reply", async (t) => {
    const { s } = service(t, { runner: fakeRunner({ reply: () => envelope("Not logged in", { is_error: true }) }) });
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "hello" }));
    await s.idle();
    const failed = (await s.get(REQUEST, MAIN)).conversation.messages[1];
    assert.equal(failed.failed, true);
    assert.match(failed.text, /Claude failed \(exit 0\): Not logged in/);

    const missing = service(t, { settings: { provider: "codex" }, resolve: () => null });
    await missing.s.send(REQUEST, cmd({ conversation: "tab:main", text: "hello" }));
    await missing.s.idle();
    const reply = (await missing.s.get(REQUEST, MAIN)).conversation.messages[1];
    assert.equal(reply.failed, true);
    assert.match(reply.text, /^Codex is not installed, or kairosd cannot find it\. .*Settings › Harness › QChat\.$/);
    assert.equal(missing.runner.turns.length, 0);
  });

  test("get long-polls on the revision and wakes on a change", async (t) => {
    const { s } = service(t);
    const start = await s.get(REQUEST, {});
    const quiet = Date.now();
    const unchanged = await s.get(REQUEST, { revision: start.revision, wait_ms: 60 });
    assert.equal(unchanged.revision, start.revision);
    assert.ok(Date.now() - quiet >= 50);
    const parked = s.get(REQUEST, { revision: start.revision, wait_ms: 8_000 });
    const began = Date.now();
    await s.tabCreate(REQUEST, cmd({}));
    const woke = await parked;
    assert.ok(woke.revision > start.revision);
    assert.ok(Date.now() - began < 2_000);
  });

  test("auto-clear empties idle tabs with a user message, never a responding tab or a task chat", async (t) => {
    let clock = Date.parse("2026-12-05T10:00:00.000Z");
    const runner = fakeRunner({ hold: true });
    const { s, settings } = service(t, { runner, now: () => clock, settings: { auto_clear_minutes: 30 } });
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "Old question" }));
    await new Promise((r) => setTimeout(r, 20));
    runner.releases[0]();
    await s.idle();
    const second = await s.tabCreate(REQUEST, cmd({}));
    const busyTab = second.active_tab_id;
    await s.send(REQUEST, cmd({ conversation: `tab:${busyTab}`, text: "Still running" }));
    await s.send(REQUEST, cmd({ conversation: "task:KAI-130", text: "Task question" }));
    await new Promise((r) => setTimeout(r, 20));
    clock += 29 * 60_000;
    s.sweep();
    assert.equal((await s.get(REQUEST, { conversation: "tab:main" })).conversation.messages.length, 2, "not yet due");
    clock += 2 * 60_000;
    s.sweep();
    assert.equal((await s.get(REQUEST, { conversation: "tab:main" })).conversation.messages.length, 0);
    assert.equal((await s.get(REQUEST, { conversation: `tab:${busyTab}` })).conversation.messages.length, 1, "a responding tab waits");
    assert.equal((await s.get(REQUEST, { conversation: "task:KAI-130" })).conversation.messages.length, 1, "task chats never auto-clear");
    settings.auto_clear_minutes = null;
    for (const release of runner.releases.slice(1)) release();
    await s.idle();
  });

  test("start collects a turn the last kairosd left running, and fails one that never started", async (t) => {
    const support = scratch(t);
    const dir = join(support, "qchat");
    mkdirSync(join(dir, "conversations"), { recursive: true });
    mkdirSync(join(dir, "turns/tdone"), { recursive: true });
    mkdirSync(join(dir, "turns/torphan"), { recursive: true });
    writeFileSync(join(dir, "turns/tdone/stdout.log"), envelope("Finished while you were away."));
    const user = { id: "m1", role: "user", text: "Run it", at: "2026-12-05T10:00:00.000Z" };
    writeFileSync(join(dir, "conversations/tab-main.json"), JSON.stringify({ messages: [user], last_activity: user.at, turn: { turn_id: "tdone", provider: "claude", started_at: user.at, pid: 999_999, executable: "/usr/local/bin/claude" } }));
    writeFileSync(join(dir, "conversations/task-KAI-130.json"), JSON.stringify({ messages: [user], last_activity: user.at, turn: { turn_id: "tnever", provider: "codex", started_at: user.at, pid: null, executable: null } }));
    const { s } = service(t, { support });
    s.start();
    const tab = await s.get(REQUEST, MAIN);
    assert.equal(tab.conversation.responding, false);
    assert.equal(tab.conversation.messages[1].text, "Finished while you were away.");
    const task = await s.get(REQUEST, { conversation: "task:KAI-130" });
    assert.equal(task.conversation.messages[1].failed, true);
    assert.match(task.conversation.messages[1].text, /Kairos stopped before this turn started/);
    assert.equal(existsSync(join(dir, "turns/tdone")), false);
    assert.equal(existsSync(join(dir, "turns/torphan")), false, "orphan turn folders are removed");
  });

  test("a kairosd that stops mid-turn writes nothing more; the next one recovers the turn from its files", async (t) => {
    const support = scratch(t);
    const read = (name) => JSON.parse(readFileSync(join(support, "qchat/conversations", name), "utf8"));
    // Stopped while the prompt is built: storage closes under the build, as a real shutdown does.
    let fail;
    const gate = new Promise((_, reject) => (fail = reject));
    const settings = { provider: "claude", model: null, effort: null, auto_clear_minutes: null, permission: "ask" };
    const slow = createQChatService({
      support, storage: { query: async () => null },
      identity: { projectsAfter: async () => [], tasksAfter: () => gate, task: async () => null, agent: async () => null, trace: async () => ({}) },
      contract: async () => null, settings: () => settings, runner: fakeRunner(),
      resolve: (name) => `/usr/local/bin/${name}`, env: { PATH: "/usr/bin:/bin", HOME: support }, timers: false,
    });
    await slow.send(REQUEST, cmd({ conversation: "tab:main", text: "Build first" }));
    slow.close();
    fail(new Error("The database connection is not open"));
    await slow.idle();
    assert.deepEqual(read("tab-main.json").messages.map((m) => m.role), ["user"], "no failed reply from the closed service");
    assert.equal(read("tab-main.json").turn.pid, null);

    // Stopped while the provider runs: the reply lands in the turn folder, and the next kairosd collects it.
    rmSync(join(support, "qchat"), { recursive: true, force: true });
    const held = fakeRunner({ hold: true });
    const first = service(t, { support, runner: held });
    await first.s.send(REQUEST, cmd({ conversation: "tab:main", text: "Run it" }));
    while (read("tab-main.json").turn?.pid == null) await new Promise((resolve) => setImmediate(resolve));
    first.s.close();
    held.releases[0](envelope("Finished after the restart."));
    await first.s.idle();
    assert.deepEqual(read("tab-main.json").messages.map((m) => m.role), ["user"]);
    const next = service(t, { support, runner: { ...fakeRunner(), alive: () => false } });
    next.s.start();
    const after = await next.s.get(REQUEST, MAIN);
    assert.equal(after.conversation.responding, false);
    assert.equal(after.conversation.messages[1].text, "Finished after the restart.");
  });

  test("start waits for a recovered turn that is still running", async (t) => {
    const support = scratch(t);
    const dir = join(support, "qchat");
    mkdirSync(join(dir, "conversations"), { recursive: true });
    mkdirSync(join(dir, "turns/tlive"), { recursive: true });
    const user = { id: "m1", role: "user", text: "Run it", at: "2026-12-05T10:00:00.000Z" };
    writeFileSync(join(dir, "conversations/tab-main.json"), JSON.stringify({ messages: [user], last_activity: user.at, turn: { turn_id: "tlive", provider: "codex", started_at: user.at, pid: 4242, executable: "/usr/local/bin/codex" } }));
    let running = true;
    const runner = { ...fakeRunner(), alive: () => running };
    const { s } = service(t, { support, runner });
    s.start();
    assert.equal((await s.get(REQUEST, MAIN)).conversation.responding, true);
    writeFileSync(join(dir, "turns/tlive/reply.txt"), "Codex finished.");
    running = false;
    await s.idle();
    const after = await s.get(REQUEST, MAIN);
    assert.equal(after.conversation.messages[1].text, "Codex finished.");
  });

  // --- KAI-154: the Orchestrator's watch -------------------------------------------------------

  const AGENT = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194";
  /** KAI-227: the watched agent's task is in p1, so its stops go to p1's Orchestrator. */
  const ORCH = { conversation: "project:p1" };

  /** Storage with an attention.raised event log and open records, and identity with one watched agent. */
  function watched() {
    const events = [];
    const resolved = new Set();
    const agent = { agent_id: AGENT, task_id: "t-1", provider: "claude", model: "claude-opus-5-5", title: "Builder", description: null, stage: "waiting_input", activity: "editing",
      resolution: null, runtime: { session_id: "s-1", runtime_epoch: 1 } };
    const storage = {
      query: async (type, body) => {
        if (type === "events.bounds") return { floor: 0, head: events.length };
        if (type === "events.after") return { events: events.filter((e) => e.seq > body.after).slice(0, body.limit) };
        if (type === "attention.get") return { resolved_at: resolved.has(body.attention_id) ? "2026-12-06T12:30:00.000Z" : null };
        return null;
      },
    };
    const identity = {
      projectsAfter: async () => [{ project_id: "p1", name: "Kairos" }],
      tasksAfter: async () => TASKS,
      task: async (id) => ({ ...TASKS.find((x) => x.task_id === id), agents: [agent] }),
      agent: async (id) => (id === AGENT ? agent : null),
      trace: async () => ({}),
    };
    let seq = 0;
    const raise = (clock, fields = {}) => {
      seq += 1;
      const record = { attention_id: `att-${seq}`, scope: "agent", agent_id: AGENT, task_id: "t-1", kind: "waiting_input", reason: "question", summary: "Which database should I use?", raised_at: new Date(clock).toISOString(), ...fields };
      events.push({ seq, occurred_at: clock, payload_json: JSON.stringify(record) });
      return record.attention_id;
    };
    return { storage, identity, raise, resolved, agent };
  }

  const orchestratorSettings = (watch = true, permission = "ask") => ({ orchestrator: { provider: "claude", model: null, effort: null, permission, watch, quiet: true, color: "#30d158" } });

  test("watch: a stopped agent waits out the debounce, then one watch turn handles it, and its NEEDS-YOU line becomes a card that notifies", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    const notified = [];
    const reply = (prompt) => envelope(prompt.includes("Watch event") ? `KAI-130 · Builder · asked which database · escalated\nNEEDS-YOU: KAI-130 | ${AGENT} | decision | Pick the database: the plan names none.` : "ok");
    const { s, runner } = service(t, { ...w, now: () => clock, settings: orchestratorSettings(), runner: fakeRunner({ reply }),
      screen: async () => "? Which database should I use?\n> ", notify: (list) => notified.push(...list) });
    await s.watchTick();
    const attention = w.raise(clock);
    await s.watchTick();
    let state = await s.get(REQUEST, { summary: true });
    assert.equal(state.orchestrator.pending, 1);
    assert.equal(state.orchestrator.color, "#30d158");
    assert.equal(state.conversation.messages.length, 0, "a summary carries no messages");
    assert.equal(runner.turns.length, 0, "the debounce holds the turn");

    clock += 61_000;
    await s.watchTick();
    state = await s.get(REQUEST, ORCH);
    assert.equal(state.conversation.turn_kind ?? "watch", "watch");
    await s.idle();
    assert.equal(runner.turns.length, 1);
    const prompt = runner.turns[0].prompt;
    assert.match(prompt, /^You are the Claude Orchestrator for Kairos\./);
    assert.match(prompt, /Watch event \(written by Kairos, not by the user\):\nThese agents stopped\.[^\n]*\n\n1\. KAI-130 "Port QChat"/);
    assert.match(prompt, /   \| \? Which database should I use\?/, "the screen is quoted output");
    assert.ok(prompt.includes("Orchestrator contract: follow the plan."));
    assert.ok(runner.turns[0].argv.includes("Bash(kairos agent message:*)"), "an orchestrator turn may message agents");
    // Every `kairos` command the Orchestrator prompt names is one its turn may run.
    const named = [...prompt.matchAll(/`(kairos [^`]+)`/g)].map((m) => m[1]);
    assert.ok(named.length >= 8);
    for (const command of named) assert.ok(QCHAT_ORCHESTRATOR_COMMANDS.some((prefix) => command.startsWith(prefix)), command);

    state = await s.get(REQUEST, ORCH);
    assert.deepEqual(state.conversation.messages.map((m) => m.role), ["watch", "agent"]);
    assert.match(state.conversation.messages[0].text, /^1 agent stopped:\n- KAI-130 · Claude agent "Builder" asked a question$/);
    assert.equal(state.conversation.messages[1].text, "KAI-130 · Builder · asked which database · escalated");
    assert.deepEqual(state.conversation.messages[1].needs_you, [{ task_key: "KAI-130", agent_id: AGENT, reason: "decision", text: "Pick the database: the plan names none." }]);
    assert.equal(state.orchestrator.escalations.length, 1);
    const [card] = state.orchestrator.escalations;
    assert.equal(card.attention_id, attention, "the card is tied to the record the turn handled");
    assert.equal(card.source, "orchestrator");
    assert.deepEqual(notified.map((e) => e.escalation_id), [card.escalation_id]);

    // A record resolving (the user answered the agent) closes its card on the next check.
    w.resolved.add(attention);
    clock += 16_000;
    await s.watchTick();
    assert.equal((await s.get(REQUEST, ORCH)).orchestrator.escalations.length, 0);
  });

  test("watch: an open permission prompt on a watched agent's screen gets one turn, and its card closes when the prompt does", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    const prompt = { dialog_id: "0123456789abcdef", agent_id: AGENT, agent_title: "Builder", provider: "claude", task_id: "t-1", task_key: "KAI-130", session_id: "s-1", runtime_epoch: 1,
      detail: "Bash command\nrm -rf build", options: ["Yes", "No"], can_always: false, risk: "recursive delete", truncated: false };
    let prompts = [prompt];
    let unreadable = [];
    const reply = () => envelope(`KAI-130 · Builder · wants to delete build · escalated\nNEEDS-YOU: KAI-130 | ${AGENT} | approval | rm -rf build`);
    const settings = orchestratorSettings();
    const { s, runner } = service(t, { ...w, now: () => clock, settings, runner: fakeRunner({ reply }), approvals: async () => ({ prompts, unreadable }) });
    const tick = async (ms = 16_000) => { clock += ms; await s.watchTick(); await s.idle(); return (await s.get(REQUEST, { summary: true })).orchestrator; };
    assert.equal((await tick()).pending, 1, "seen, and waiting out the debounce");
    assert.equal(runner.turns.length, 0);
    let state = await tick();
    assert.equal(runner.turns.length, 1);
    assert.equal(state.pending, 0);
    for (const part of [/asked for permission/, /rm -rf build/, /kairos agent approve: holds it \(recursive delete\)/, /1\. Yes/]) assert.match(runner.turns[0].prompt, part);
    assert.deepEqual(state.escalations.map((e) => [e.agent_id, e.reason, e.attention_id]), [[AGENT, "approval", null]]);

    // The same prompt is not asked about again, and an unreadable screen does not close it.
    await tick();
    [prompts, unreadable] = [[], [{ agent_id: AGENT, task_key: "KAI-130", reason: "busy" }]];
    state = await tick();
    assert.equal(state.escalations.length, 1);
    assert.equal(runner.turns.length, 1);
    unreadable = [];
    assert.equal((await tick()).escalations.length, 0, "answered: the card closes");

    // Another prompt is another turn.
    prompts = [{ ...prompt, dialog_id: "fedcba9876543210", risk: null, detail: "Bash command\npnpm test" }];
    await tick();
    await tick();
    assert.equal(runner.turns.length, 2);
    assert.match(runner.turns[1].prompt, /kairos agent approve: will approve it/);
  });

  test("watch: a turn end in a QA task, or with its plan checked off, gets an Approval card and no turn, even while a turn runs", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    let status = "qa";
    const task = w.identity.task;
    w.identity.task = async (id) => ({ ...(await task(id)), status });
    const screens = [];
    const notified = [];
    const { s, runner, support } = service(t, { ...w, now: () => clock, settings: orchestratorSettings(), runner: fakeRunner({ hold: true }),
      screen: async () => { screens.push(1); return "done"; }, notify: (list) => notified.push(...list) });
    await s.watchTick();
    const inQa = w.raise(clock, { reason: null, summary: "Idle, ready for the next prompt" });
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    assert.equal(runner.turns.length, 0, "no watch turn");
    assert.equal(screens.length, 0, "no screen read");
    let state = await s.get(REQUEST, ORCH);
    assert.equal(state.orchestrator.pending, 0);
    // KAI-165: the watcher's own escalation shows in the chat as a watch note with the Needs-you line (the cards are gone).
    assert.equal(state.conversation.total, 1, "one watch note in the orchestrator transcript");
    assert.equal(state.conversation.messages[0].role, "watch");
    assert.equal(state.conversation.messages[0].text, "Kairos brings this to you directly.");
    assert.deepEqual(state.conversation.messages[0].needs_you.map((n) => [n.task_key, n.agent_id, n.reason]), [["KAI-130", AGENT, "approval"]]);
    assert.equal(state.orchestrator.escalations.length, 1);
    assert.deepEqual({ ...state.orchestrator.escalations[0], escalation_id: undefined, at: undefined },
      { project_id: "p1", task_key: "KAI-130", agent_id: AGENT, attention_id: inQa, reason: "approval", source: "kairos", escalation_id: undefined, at: undefined,
        text: 'Claude agent "Builder" ended its turn and its task is in QA: ready for your review.' });
    assert.equal(notified.length, 1, "the card notifies, as the held per-agent notice would have");

    // A question in a QA task still goes to the orchestrator.
    w.raise(clock);
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    assert.equal(runner.turns.length, 1);
    assert.equal(screens.length, 1);

    // While that turn runs, an in-progress task whose plan is all checked settles at once.
    status = "in-progress";
    mkdirSync(join(support, "tasks/KAI-130"), { recursive: true });
    writeFileSync(join(support, "tasks/KAI-130/plan.md"), "# Plan\n- [x] build\n- [x] merge and install\n");
    const planDone = w.raise(clock, { reason: null, summary: "Idle, ready for the next prompt" });
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    state = await s.get(REQUEST, ORCH);
    assert.equal(runner.turns.length, 1, "still the one question turn");
    assert.equal(state.conversation.turn_kind, "watch", "the question turn is still running");
    const card = state.orchestrator.escalations.find((e) => e.attention_id === planDone);
    assert.match(card.text, /every step of its task plan is checked: ready for your review\.$/);
    runner.releases.shift()();
    await s.idle();

    // An open step: the turn end goes to a watch turn, which quotes the shorter screen.
    writeFileSync(join(support, "tasks/KAI-130/plan.md"), "- [x] build\n- [ ] install\n");
    w.raise(clock, { reason: null, summary: "Idle, ready for the next prompt" });
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    runner.releases.shift()();
    await s.idle();
    assert.equal(runner.turns.length, 2);
    assert.match(runner.turns[1].prompt, /ended its turn/);
  });

  test("watch: an agent that keeps stopping right after each intervention escalates instead of looping; off forgets the backlog", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    const settings = orchestratorSettings();
    const { s, runner } = service(t, { ...w, now: () => clock, settings });
    await s.watchTick();
    for (let round = 0; round < 4; round += 1) {
      w.raise(clock);
      await s.watchTick();
      clock += 61_000;
      await s.watchTick();
      await s.idle();
      clock += 60_000;
    }
    assert.equal(runner.turns.length, 3, "three interventions, then the loop guard");
    const state = await s.get(REQUEST, ORCH);
    assert.equal(state.orchestrator.escalations.length, 1);
    assert.equal(state.orchestrator.escalations[0].source, "kairos");
    assert.equal(state.orchestrator.escalations[0].reason, "failure");
    assert.match(state.orchestrator.escalations[0].text, /stopped again within 5 minutes of each of the orchestrator's last 3 interventions/);

    // Dismissing keeps the transcript.
    const dismissed = await s.clear(REQUEST, cmd({ conversation: "project:p1", escalation_id: state.orchestrator.escalations[0].escalation_id }));
    assert.equal(dismissed.orchestrator.escalations.length, 0);
    assert.equal(dismissed.conversation.total, state.conversation.total);

    settings.orchestrator.watch = false;
    w.raise(clock);
    await s.watchTick();
    const off = await s.get(REQUEST, ORCH);
    assert.equal(off.orchestrator.watch, false);
    assert.equal(off.orchestrator.pending, 0);
    assert.equal(off.orchestrator.watching, null);
  });

  test("watch: a watch turn that fails hands its agents to the user; a resolved record never starts a turn", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    const { s, runner } = service(t, { ...w, now: () => clock, settings: orchestratorSettings(), runner: fakeRunner({ reply: () => envelope("You've hit your limit", { is_error: true }) }) });
    await s.watchTick();
    const answered = w.raise(clock);
    w.resolved.add(answered);
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    assert.equal(runner.turns.length, 0, "the user already answered: nothing to handle");

    w.raise(clock, { kind: "blocked", channel: "hook:claude:StopFailure", reason: null, summary: "Claude usage limit reached" });
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    await s.idle();
    assert.equal(runner.turns.length, 1);
    assert.match(runner.turns[0].prompt, /stopped: stopped on a provider error \(blocked\).*the text names a usage or rate limit/);
    const state = await s.get(REQUEST, ORCH);
    assert.equal(state.conversation.messages.at(-1).failed, true);
    assert.equal(state.orchestrator.escalations.length, 1);
    assert.equal(state.orchestrator.escalations[0].source, "kairos");
    assert.match(state.orchestrator.escalations[0].text, /The orchestrator could not handle this stop/);
    // KAI-165: the failed reply carries the line, so the chat shows it where the cards were.
    assert.deepEqual(state.conversation.messages.at(-1).needs_you.map((n) => [n.task_key, n.agent_id, n.reason, n.text]), [["KAI-130", AGENT, "failure", state.orchestrator.escalations[0].text]]);
    assert.equal(state.orchestrator.looking, null, "no orchestrator turn runs");
  });

  test("KAI-165: orchestrator.looking names the agent, session, or task the running orchestrator turn's newest command names; an assistant turn names nothing", async (t) => {
    const runner = fakeRunner({ hold: true });
    const { s } = service(t, { runner, settings: orchestratorSettings(false, "bypass") });
    await s.send(REQUEST, cmd({ conversation: "project:p1", text: "Check KAI-7." }));
    while (runner.turns.length === 0 || (await s.get(REQUEST, ORCH)).conversation.live?.headline === "Preparing the turn") await new Promise((r) => setTimeout(r, 5));
    const turn = runner.turns[0];
    assert.ok(turn.argv.includes("--dangerously-skip-permissions"), "the Orchestrator's own permission mode (bypass, KAI-165) reaches the command");
    assert.ok(!turn.argv.includes("--allowedTools"), "bypass has no allowlist");
    assert.equal((await s.get(REQUEST, { summary: true })).orchestrator.looking, null, "no command yet");
    const events = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "kairos session list --task KAI-7 --json" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "[]" }] } }),
    ];
    writeFileSync(turn.stdoutFile, events.join("\n") + "\n");
    assert.deepEqual((await s.get(REQUEST, { summary: true })).orchestrator.looking, { ids: [], keys: ["KAI-7"] }, "a summary carries the look too");
    events.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: `kairos agent message ${AGENT} "go on"` } }] } }));
    writeFileSync(turn.stdoutFile, events.join("\n") + "\n");
    assert.deepEqual((await s.get(REQUEST, MAIN)).orchestrator.looking, { ids: [AGENT], keys: [] }, "the newest reference wins, in every conversation's state");
    events.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "kairos task list --json" } }] } }));
    writeFileSync(turn.stdoutFile, events.join("\n") + "\n");
    assert.deepEqual((await s.get(REQUEST, ORCH)).orchestrator.looking, { ids: [AGENT], keys: [] }, "a command that names nothing keeps the last look");
    runner.releases[0]([...events, envelope("Told it to go on.")].join("\n"));
    await s.idle();
    assert.equal((await s.get(REQUEST, ORCH)).orchestrator.looking, null, "the look ends with the turn");

    // An App assistant turn never sets it, whatever it names.
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "Show KAI-7." }));
    while (runner.turns.length < 2 || (await s.get(REQUEST, MAIN)).conversation.live?.headline === "Preparing the turn") await new Promise((r) => setTimeout(r, 5));
    writeFileSync(runner.turns[1].stdoutFile, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "kairos task show KAI-7" } }] } }) + "\n");
    assert.equal((await s.get(REQUEST, MAIN)).orchestrator.looking, null);
    runner.releases[1](envelope("KAI-7 is open."));
    await s.idle();
  });

  // --- KAI-227: one Orchestrator per project, and All over them --------------------------------

  const ECC_TASK = { task_id: "t-9", project_id: "p2", key: "ECX-029", title: "PR bot run", status: "in-progress", priority: "high", revision: 1, order_key: "A", pinned: false, archived: false };
  const APP = "00000000-0000-7000-8000-000000000000";
  /** Two projects beside All, one open task each. */
  const twoProjects = () => ({
    projectsAfter: async () => [{ project_id: APP, name: "All", task_prefix: "ALL" }, { project_id: "p1", name: "Kairos", task_prefix: "KAI" }, { project_id: "p2", name: "ECC", task_prefix: "ECX" }],
    tasksAfter: async () => [...TASKS, ECC_TASK],
    task: async (id) => ({ ...[...TASKS, ECC_TASK].find((x) => x.task_id === id), agents: [{ agent_id: `a-${id}`, task_id: id, provider: "claude", title: `Agent of ${id}`, description: null, stage: "running", activity: null, resolution: null, runtime: null }] }),
    agent: async () => null,
    trace: async () => ({}),
  });

  test("KAI-227: the shown project picks the Orchestrator behind the tab; each keeps its own chat, and All keeps the old one", async (t) => {
    const support = scratch(t);
    const dir = join(support, "qchat");
    mkdirSync(join(dir, "conversations"), { recursive: true });
    const old = { id: "m1", role: "agent", text: "ECX-029 is done.", at: "2026-12-15T20:40:31.211Z" };
    writeFileSync(join(dir, "conversations/tab-orchestrator.json"), JSON.stringify({ messages: [old], last_activity: old.at, turn: null }));
    const { s, runner } = service(t, { support, identity: twoProjects(), settings: orchestratorSettings(false) });
    assert.equal((await s.get(REQUEST, {})).conversation.conversation, "tab:orchestrator");
    const kairos = await s.get(REQUEST, { project_id: "p1" });
    assert.equal(kairos.conversation.conversation, "project:p1");
    assert.equal(kairos.conversation.total, 0, "ECC's work does not show inside Kairos");
    assert.equal(kairos.tabs[0].last_activity_at, null, "the orchestrator tab stands for the shown project");
    for (const all of [{}, { project_id: null }, { project_id: APP }, { conversation: `project:${APP}` }]) {
      assert.deepEqual((await s.get(REQUEST, all)).conversation.messages.map((m) => m.text), ["ECX-029 is done."], "All keeps the chat from before");
    }

    await s.send(REQUEST, cmd({ conversation: "project:p1", project_id: "p1", text: "What is open? And ECX-029?" }));
    await s.idle();
    const { prompt } = runner.turns[0];
    assert.match(prompt, /You cover the Kairos project only/);
    assert.ok(prompt.includes("Orchestrator contract: follow the plan."));
    assert.match(prompt, /Agents you supervise[^\n]*\n- KAI-130/);
    assert.doesNotMatch(prompt, /- ECX-029|Agent of t-9|PR bot run/, "no snapshot or agents of another project");
    assert.match(prompt, /Named tasks outside your project [^\n]*: ECX-029 \(ECC\)\./);
    assert.equal(runner.turns[0].env.KAIROS_QCHAT_CONVERSATION, "project:p1");
    assert.equal((await s.get(REQUEST, { project_id: "p2" })).conversation.total, 0);
    assert.equal((await s.get(REQUEST, { project_id: "p1" })).conversation.total, 2);
    assert.ok(existsSync(join(dir, "conversations/project-p1.json")));

    // The active tab is shared; the App assistant's tabs are the same in every project.
    assert.equal((await s.tabSelect(REQUEST, cmd({ tab_id: "main", project_id: "p1" }))).conversation.conversation, "tab:main");
    assert.equal((await s.tabSelect(REQUEST, cmd({ tab_id: "orchestrator", project_id: "p2" }))).conversation.conversation, "project:p2");
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "project:nope", text: "hi" }))), "E_NOT_FOUND");

    // A restart finds the project's chat again.
    const next = service(t, { support, identity: twoProjects(), settings: orchestratorSettings(false) }).s;
    next.start();
    assert.equal((await next.get(REQUEST, { project_id: "p1" })).conversation.total, 2);
    assert.deepEqual((await next.get(REQUEST, {})).orchestrator.projects.map((p) => [p.project_id, p.responding]), [["p1", false]]);
  });

  test("KAI-227: All sees every Orchestrator and messages one; the reply is posted in All's chat unless the asking turn read it", async (t) => {
    const runner = fakeRunner({ hold: true });
    const { s } = service(t, { runner, identity: twoProjects(), settings: orchestratorSettings(false) });
    const turns = async (n) => { while (runner.turns.length < n) await new Promise((r) => setTimeout(r, 2)); };
    await s.send(REQUEST, cmd({ conversation: "tab:orchestrator", text: "Ask ECC what is blocked." }));
    await turns(1);
    assert.match(runner.turns[0].prompt, /Project Orchestrators you cover[^\n]*\n- Kairos \[KAI\] \(p1\) · 1 open task · no messages yet\n- ECC \[ECX\] \(p2\) · 1 open task · no messages yet\n/);
    assert.doesNotMatch(runner.turns[0].prompt, /- All \[ALL\]/, "All does not cover itself");
    assert.equal(runner.turns[0].env.KAIROS_QCHAT_CONVERSATION, "tab:orchestrator");

    // Asked and answered while All's turn runs: the turn reads the reply itself.
    const ask = (text) => s.send(REQUEST, cmd({ conversation: "project:p2", text, sender: "all_orchestrator" }));
    await ask("What is blocked?");
    await turns(2);
    assert.match(runner.turns[1].prompt, /Request from the All Orchestrator [^\n]*:\nWhat is blocked\?/);
    assert.equal((await s.get(REQUEST, {})).orchestrator.projects.find((p) => p.project_id === "p2").responding, true);
    runner.releases[1](envelope("Nothing is blocked."));
    while ((await s.get(REQUEST, { project_id: "p2" })).conversation.responding) await new Promise((r) => setTimeout(r, 2));
    const ecc = (await s.get(REQUEST, { project_id: "p2" })).conversation.messages;
    assert.deepEqual(ecc.map((m) => [m.role, m.text, m.from?.name]), [["user", "What is blocked?", "All"], ["agent", "Nothing is blocked.", undefined]]);

    await s.get(REQUEST, { conversation: "project:p2", sender: "all_orchestrator" });

    // Another arrives while All's turn still runs, and the turn never reads it (a window's read does not count).
    await s.send(REQUEST, cmd({ conversation: "project:p1", text: "And you?", sender: "all_orchestrator" }));
    await turns(3);
    runner.releases[2](envelope("Kairos is clear."));
    while ((await s.get(REQUEST, { project_id: "p1" })).conversation.responding) await new Promise((r) => setTimeout(r, 2));
    assert.equal((await s.get(REQUEST, {})).conversation.total, 1, "nothing is posted while the asking turn runs");

    // Asked, then All's turn ends first: the reply, with what needs the user, comes to All's chat and starts no turn.
    await ask("And the PR bot?");
    await turns(4);
    runner.releases[0](envelope("Asked ECC."));
    while ((await s.get(REQUEST, {})).conversation.total < 3) await new Promise((r) => setTimeout(r, 2));
    runner.releases[3](envelope("The bot waits.\nNEEDS-YOU: ECX-029 | - | decision | Rerun it tonight?"));
    await s.idle();
    const all = await s.get(REQUEST, {});
    assert.deepEqual(all.conversation.messages.map((m) => [m.role, m.text, m.from]), [
      ["user", "Ask ECC what is blocked.", undefined], ["agent", "Asked ECC.", undefined],
      ["watch", "Kairos is clear.", { project_id: "p1", name: "Kairos" }], ["watch", "The bot waits.", { project_id: "p2", name: "ECC" }]]);
    assert.equal(all.conversation.messages[3].needs_you[0].text, "Rerun it tonight?");
    assert.equal(runner.turns.length, 4);

    // The item is ECC's: All and ECC show it, Kairos does not.
    assert.equal(all.orchestrator.escalation_count, 1);
    assert.equal((await s.get(REQUEST, { project_id: "p2" })).orchestrator.escalation_count, 1);
    assert.equal((await s.get(REQUEST, { project_id: "p1" })).orchestrator.escalation_count, 0);
    assert.equal(await code(s.send(REQUEST, cmd({ conversation: "tab:orchestrator", text: "x", sender: "all_orchestrator" }))), "E_INVALID_ARGUMENT");
  });

  test("KAI-227: stops in two projects start one watch turn in each project's chat; a busy Orchestrator holds only its own", async (t) => {
    let clock = Date.parse("2026-12-15T12:00:00.000Z");
    const w = watched();
    const other = { ...w.agent, agent_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", task_id: "t-9", title: "PR bot" };
    const identity = { ...twoProjects(), agent: async (id) => [w.agent, other].find((a) => a.agent_id === id) ?? null,
      task: async (id) => ({ ...[...TASKS, ECC_TASK].find((x) => x.task_id === id), agents: id === "t-9" ? [other] : [w.agent] }) };
    const { s, runner } = service(t, { storage: w.storage, identity, now: () => clock, settings: orchestratorSettings(), runner: fakeRunner({ hold: true }) });
    await s.watchTick();
    w.raise(clock);
    w.raise(clock, { agent_id: other.agent_id, task_id: "t-9", summary: "Rerun the bot?" });
    await s.watchTick();
    const pending = async (body) => (await s.get(REQUEST, body)).orchestrator.pending;
    assert.deepEqual([await pending({}), await pending({ project_id: "p1" }), await pending({ project_id: "p2" })], [2, 1, 1]);
    assert.equal((await s.get(REQUEST, { project_id: "p2" })).orchestrator.watching, 1);
    clock += 61_000;
    await s.watchTick();
    while (runner.turns.length < 2) await new Promise((r) => setTimeout(r, 2));
    const [kairos, ecc] = [runner.turns.find((x) => x.prompt.includes("You cover the Kairos project")), runner.turns.find((x) => x.prompt.includes("You cover the ECC project"))];
    assert.ok(kairos.prompt.includes("KAI-130") && !kairos.prompt.includes("ECX-029"));
    assert.ok(ecc.prompt.includes("Rerun the bot?") && !ecc.prompt.includes("KAI-130"));
    assert.equal((await s.get(REQUEST, {})).conversation.total, 0, "no watch turn in All's chat");

    // ECC finishes; Kairos still runs. New stops in both: only ECC's starts.
    runner.releases[runner.turns.indexOf(ecc)](envelope("Handled."));
    while ((await s.get(REQUEST, { project_id: "p2" })).conversation.responding) await new Promise((r) => setTimeout(r, 2));
    w.raise(clock);
    w.raise(clock, { agent_id: other.agent_id, task_id: "t-9" });
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    while (runner.turns.length < 3) await new Promise((r) => setTimeout(r, 2));
    assert.ok(runner.turns[2].prompt.includes("You cover the ECC project"));
    assert.deepEqual([await pending({ project_id: "p1" }), await pending({ project_id: "p2" })], [1, 0], "Kairos's stop waits for its own Orchestrator");
    for (const release of runner.releases) release(envelope("Done."));
    await s.idle();
  });

  test("the live view shows a running turn's tools and commands from its stdout", async (t) => {
    const runner = fakeRunner({ hold: true });
    const { s, support } = service(t, { runner });
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "What is open?" }));
    while (runner.turns.length === 0 || (await s.get(REQUEST, MAIN)).conversation.live?.headline === "Preparing the turn") await new Promise((r) => setTimeout(r, 5));
    const turn = runner.turns[0];
    writeFileSync(turn.stdoutFile, [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "kairos task list --project p1 --json" } }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "[]" }] } }),
    ].join("\n") + "\n");
    const live = (await s.get(REQUEST, MAIN)).conversation.live;
    assert.equal(live.headline, "Running kairos task list --project p1 --json");
    assert.deepEqual(live.lines.map((l) => l.kind), ["command", "output"]);
    runner.releases[0]([...readFileSync(turn.stdoutFile, "utf8").split("\n").filter(Boolean), envelope("Nothing open.")].join("\n"));
    await s.idle();
    const done = await s.get(REQUEST, MAIN);
    assert.equal(done.conversation.live, null);
    assert.equal(done.conversation.messages.at(-1).text, "Nothing open.");
    assert.ok(support);
  });

  // KAI-180: the shapes the providers print (probed 2026-12-09 with claude -p stream-json and codex exec --json).
  const claudeMessage = (id, usage, model = "claude-opus-5-5") => JSON.stringify({ type: "assistant", message: { id, model, usage } });
  const claudeResult = (result, usage, extra = {}) => envelope(result, { usage, modelUsage: { "claude-opus-5-5[1m]": { inputTokens: 4, outputTokens: 83, cacheReadInputTokens: 31975, cacheCreationInputTokens: 7904 }, "claude-haiku-5-5": { inputTokens: 1, outputTokens: 1 } }, total_cost_usd: 0.0123, num_turns: 2, ...extra });
  const TURN_USAGE = { input_tokens: 4, cache_creation_input_tokens: 7904, cache_read_input_tokens: 31975, output_tokens: 83, iterations: [{ input_tokens: 2 }] };

  test("KAI-180: qchatTurnUsage reads Claude's result usage, sums a stopped turn's messages once each, and sums Codex's turn reports", () => {
    const first = { input_tokens: 2, cache_creation_input_tokens: 7789, cache_read_input_tokens: 12093, output_tokens: 16 };
    const second = { input_tokens: 2, cache_creation_input_tokens: 115, cache_read_input_tokens: 19882, output_tokens: 4 };
    const stream = [claudeMessage("m1", first), claudeMessage("m1", first), claudeMessage("m2", second)].join("\n");
    assert.deepEqual(qchatTurnUsage("claude", `${stream}\n${claudeResult("Done.", TURN_USAGE)}\n`),
      { input: 4, output: 83, cached: 39879, model: "claude-opus-5-5[1m]", complete: true, costUsd: 0.0123, modelTurns: 2 },
      "the result envelope covers the whole turn; the largest model names it");
    assert.deepEqual(qchatTurnUsage("claude", `${stream}\n{"type":"assist`),
      { input: 4, output: 20, cached: 39879, model: "claude-opus-5-5", complete: false, costUsd: null, modelTurns: 2 },
      "no result: each message counted once, a cut-off line ignored");
    assert.equal(qchatTurnUsage("claude", "not json\n"), null);
    assert.equal(qchatTurnUsage("claude", envelope("no usage")), null);
    const codex = ['{"type":"thread.started"}', '{"type":"turn.completed","usage":{"input_tokens":32354,"cached_input_tokens":28160,"cache_write_input_tokens":0,"output_tokens":40,"reasoning_output_tokens":0}}'].join("\n");
    assert.deepEqual(qchatTurnUsage("codex", codex), { input: 32354, output: 40, cached: 28160, model: null, complete: true, costUsd: null, modelTurns: null });
    assert.equal(qchatTurnUsage("codex", '{"type":"turn.started"}'), null);
  });

  test("KAI-180: each started turn records its prompt and reported tokens under its mode's source; a stopped turn records what it reported", async (t) => {
    const events = [];
    const runner = fakeRunner({ reply: () => claudeResult("ok", TURN_USAGE) });
    const { s } = service(t, { runner, recordUsage: (e) => events.push(e), settings: orchestratorSettings(false) });
    await s.send(REQUEST, cmd({ conversation: "tab:main", text: "What settings matter?" }));
    await s.idle();
    await s.send(REQUEST, cmd({ conversation: "tab:orchestrator", text: "Check KAI-130" }));
    await s.idle();
    await s.send(REQUEST, cmd({ conversation: "task:KAI-130", text: "Status?" }));
    await s.idle();
    assert.equal(runner.turns.length, 3);
    assert.deepEqual(events.map((e) => [e.source, e.component, e.scope]), [
      ["qchat_assistant", "turn_prompt", "tab"], ["qchat_assistant", "provider_usage", "tab"],
      ["qchat_orchestrator", "turn_prompt", "tab"], ["qchat_orchestrator", "provider_usage", "tab"],
      ["qchat_orchestrator", "turn_prompt", "task"], ["qchat_orchestrator", "provider_usage", "task"],
    ]);
    const [prompt, usage] = events;
    assert.equal(prompt.characters, runner.turns[0].prompt.length);
    assert.equal(prompt.id, `${prompt.run_id}.prompt`);
    assert.equal(usage.id, `${prompt.run_id}.usage`, "ids follow the turn, so a recovered turn is not counted twice");
    assert.deepEqual({ ...usage, ts: 0 }, {
      id: usage.id, ts: 0, source: "qchat_assistant", component: "provider_usage", provider: "claude", model: "claude-opus-5-5", run_id: prompt.run_id, scope: "tab",
      characters: 0, actual_input_tokens: 4, actual_output_tokens: 83, cached_input_tokens: 39879, component_detail: { complete: true, cost_usd: 0.0123, model_turns: 2 },
    });
    for (const e of events) assert.ok(!JSON.stringify(e).includes("What settings matter"), "no prompt text enters analytics");

    // Stopped mid-turn: the messages it streamed so far.
    const held = fakeRunner({ hold: true });
    const stopped = [];
    const second = service(t, { runner: held, recordUsage: (e) => stopped.push(e) });
    await second.s.send(REQUEST, cmd({ conversation: "tab:main", text: "Long job" }));
    await new Promise((r) => setTimeout(r, 20));
    writeFileSync(held.turns[0].stdoutFile, `${claudeMessage("m1", { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 5 })}\n`);
    await second.s.stop(REQUEST, cmd({ conversation: "tab:main" }));
    assert.deepEqual(stopped.map((e) => [e.component, e.actual_input_tokens, e.cached_input_tokens, e.actual_output_tokens, e.component_detail?.complete]), [
      ["turn_prompt", undefined, undefined, undefined, undefined], ["provider_usage", 10, 100, 5, false],
    ]);
    held.releases[0]();
    await second.s.idle();
    assert.equal(stopped.length, 2, "the stopped turn's late exit records nothing more");

    // A turn that never started records nothing.
    const none = [];
    const third = service(t, { resolve: (name) => (name === "kairos" ? "/opt/kairos/bin/kairos" : null), recordUsage: (e) => none.push(e) });
    await third.s.send(REQUEST, cmd({ conversation: "tab:main", text: "hi" }));
    await third.s.idle();
    assert.deepEqual(none, []);
  });

  test("KAI-180: a watch turn records under the watcher's source", async (t) => {
    let clock = Date.parse("2026-12-06T12:00:00.000Z");
    const w = watched();
    const events = [];
    const { s, runner } = service(t, { ...w, now: () => clock, settings: orchestratorSettings(), runner: fakeRunner({ reply: () => claudeResult("KAI-130 · Builder · nudged", TURN_USAGE) }),
      screen: async () => "> ", recordUsage: (e) => events.push(e) });
    await s.watchTick();
    w.raise(clock);
    await s.watchTick();
    clock += 61_000;
    await s.watchTick();
    await s.idle();
    assert.equal(runner.turns.length, 1);
    assert.deepEqual(events.map((e) => [e.source, e.component, e.scope]), [["qchat_watch", "turn_prompt", "tab"], ["qchat_watch", "provider_usage", "tab"]]);
  });

  test("registerQChat refuses writes on a readonly connection, other roles (a phone only reads), and a missing service", async () => {
    const calls = [];
    const fake = new Proxy({}, { get: (_, name) => (name === "then" ? undefined : async () => { calls.push(name); return { ok: name }; }) });
    const handlers = new HandlerRegistry();
    let ready = fake;
    registerQChat(handlers, async () => ready);
    assert.deepEqual(handlers.types(), ["qchat.get", "qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select"]);
    const run = (type, request) => code(Promise.resolve().then(() => handlers.get(type).handler(request, {})));
    assert.equal(await run("qchat.get", { role: "desktop", readonly: true }), "ok", "a readonly connection still reads");
    assert.equal(await run("qchat.send", { role: "desktop", readonly: true }), "E_PROTOCOL_MAJOR");
    assert.equal(await run("qchat.tab.select", { role: "cli", readonly: false }), "ok");
    // KAI-186: a paired phone reads a task's Orchestrator chat; it never writes to QChat.
    assert.equal(await run("qchat.get", { role: "remote", readonly: false }), "ok");
    for (const type of ["qchat.send", "qchat.stop", "qchat.clear", "qchat.tab.create", "qchat.tab.close", "qchat.tab.select"]) {
      assert.equal(await run(type, { role: "remote", readonly: false }), "E_ROLE_FORBIDDEN", type);
    }
    assert.deepEqual(calls, ["get", "tabSelect", "get"]);
    ready = null;
    assert.equal(await run("qchat.get", REQUEST), "E_NOT_READY");
  });

  test("qchat.* through a real kairosd: strict schemas and a fake claude turn", { timeout: 90_000 }, async (t) => {
    const support = tempSupport(t);
    const bin = scratch(t);
    const fake = join(bin, "claude");
    // Reads the prompt from stdin and answers with Claude's JSON envelope, naming the support folder it was given.
    writeFileSync(fake, `#!/usr/bin/env node\nlet input = "";\nprocess.stdin.on("data", (d) => (input += d));\nprocess.stdin.on("end", () => {\n  const asked = input.includes("<queue-user-message>") ? "prompt ok" : "prompt missing";\n  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: asked + " · " + process.env.KAIROS_SUPPORT + " · " + process.argv.includes("dontAsk") }));\n});\n`);
    chmodSync(fake, 0o755);
    const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false },
      testQChat: { timers: false, resolve: (name) => (name === "claude" ? fake : null) } });
    // Stopped here, not in t.after: tempSupport's cleanup removes the folder first, and kairosd traces as it stops.
    let c = null;
    try {
    const token = client.readToken(support);
    (await client.waitForReady(socketPath(support), token, { deadlineMs: 20_000 })).client.close();
    c = await ksp.KspClient.connect(socketPath(support), { strict: true });
    await c.hello({ token, role: "desktop", capabilities: [] });
    const ok = (response) => {
      assert.equal(response.ok, true, JSON.stringify(response.error ?? response).slice(0, 600));
      return response.body;
    };
    const projectId = ok(await c.request("project.create", cmd({ name: "QChat wire" }))).project_id;
    const first = ok(await c.request("qchat.get", {}));
    assert.equal(first.active_tab_id, "orchestrator", "a new QChat opens on the Orchestrator");
    assert.equal(first.mode, "orchestrator");
    assert.equal(first.model, "claude-opus-5-5");
    assert.equal(first.orchestrator.watch, false);
    assert.equal(first.orchestrator.color, "#bf5af2");
    const main = ok(await c.request("qchat.get", { conversation: "tab:main" }));
    assert.equal(main.provider, "claude");
    assert.equal(main.model, "claude-sonnet-5");
    const sent = ok(await c.request("qchat.send", cmd({ conversation: "tab:main", text: "Hello QChat", project_id: projectId })));
    assert.equal(sent.conversation.responding, true);
    let state = sent;
    const deadline = Date.now() + 20_000;
    while (state.conversation.responding) {
      assert.ok(Date.now() < deadline, "the fake turn finishes");
      state = ok(await c.request("qchat.get", { conversation: "tab:main", revision: state.revision, wait_ms: 2_000 }));
    }
    assert.equal(state.conversation.messages[1].text, `prompt ok · ${support} · true`);
    const created = ok(await c.request("qchat.tab.create", cmd({})));
    assert.equal(created.tabs.length, 3);
    ok(await c.request("qchat.get", { summary: true }));
    ok(await c.request("qchat.clear", cmd({ conversation: "tab:orchestrator", escalation_id: "esc-none" })));
    ok(await c.request("qchat.tab.select", cmd({ tab_id: "main" })));
    ok(await c.request("qchat.clear", cmd({ conversation: "tab:main" })));
    ok(await c.request("qchat.stop", cmd({ conversation: "tab:main" })));
    ok(await c.request("qchat.tab.close", cmd({ tab_id: created.active_tab_id })));
    const missing = await c.request("qchat.send", cmd({ conversation: "task:NOPE-1", text: "hi" }));
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, "E_NOT_FOUND");
  } finally {
    c?.close();
    daemon.stop();
    await daemon.stopped;
  }
});


test("Copilot assistant and orchestrator complete native streams and account only one owned model grouping", async (t) => {
  const recorded = [];
  const native = [JSON.stringify({ type: "assistant.message", data: { messageId: "synthetic", content: "Synthetic reply." } }), JSON.stringify({ type: "result", exitCode: 0 })].join("\n");
  const runner = fakeRunner({ reply: () => native });
  const start = runner.start;
  runner.start = async (spec) => {
    writeFileSync(join(spec.cwd, "usage.json"), JSON.stringify({
      providerModelMetrics: [{ provider: null, modelId: "model-serving", metrics: { usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 10, outputTokens: 7 } } }],
      modelMetrics: { "model-serving": { usage: { inputTokens: 1000, outputTokens: 70, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
      agentMetrics: { main: { modelMetrics: { "model-serving": { usage: { inputTokens: 1000 } } } } },
    }));
    return start(spec);
  };
  const { s } = service(t, { runner, recordUsage: e => recorded.push(e), settings: {
    provider: "copilot", model: null, effort: null,
    orchestrator: { provider: "copilot", model: null, effort: null, permission: "bypass", watch: false, quiet: true, color: "#123456" },
  } });
  for (const conversation of ["tab:main", "tab:orchestrator"]) {
    await s.send(REQUEST, cmd({ conversation, text: "Synthetic request" }));
    await s.idle();
    const after = await s.get(REQUEST, { conversation });
    assert.equal(after.conversation.responding, false);
    assert.equal(after.conversation.messages.at(-1).text, "Synthetic reply.");
    assert.equal(after.conversation.messages.at(-1).failed, undefined);
  }
  // KAI-148 + KAI-180 merge: each turn also records its KAI-180 prompt row; provider tokens come only from
  // Copilot's usage file (qchatTurnUsage reads no Copilot stdout), so there is one provider_usage row per turn.
  const prompts = recorded.filter((e) => e.component === "turn_prompt");
  assert.deepEqual(prompts.map((e) => [e.provider, e.source]), [["copilot", "qchat_assistant"], ["copilot", "qchat_orchestrator"]]);
  const provider = recorded.filter((e) => e.component === "provider_usage");
  assert.equal(provider.length, 2);
  assert.equal(recorded.length, prompts.length + provider.length);
  for (const event of provider) {
    assert.equal(event.provider, "copilot"); assert.equal(event.model, "model-serving");
    assert.equal(event.actual_input_tokens, 100); assert.equal(event.cached_input_tokens, 30);
    assert.equal(event.run_id, null); assert.equal(event.characters, 0);
  }
  assert.notEqual(provider[0].id, provider[1].id);
  for (const turn of runner.turns) {
    assert.ok(turn.argv.includes("builtin:*")); assert.ok(turn.argv.at(-1).includes(turn.prompt));
    assert.ok(turn.env.PATH.split(":").includes("/opt/homebrew/bin"));
  }
});

test("KAI-301: Antigravity and Kimi commands, env, replies, usage, and binary program mapping", () => {
  assert.equal(providerProgram("antigravity"), "agy");
  assert.equal(providerProgram("kimi"), "kimi");

  const agy = qchatCommand({
    provider: "antigravity", mode: "orchestrator", executable: "/opt/homebrew/bin/agy",
    model: "gemini-4-neon", effort: "medium", permission: "bypass", cwd: "/repo", support: "/S", turnDir: "/S/qchat/turns/t1",
    prompt: "-leading dash prompt",
  });
  assert.equal(agy.cwd, "/repo");
  assert.ok(agy.argv.includes("--output-format") && agy.argv.includes("stream-json"));
  assert.ok(agy.argv.includes("--disable-slash-commands"));
  assert.ok(agy.argv.includes("--model") && agy.argv.includes("gemini-4-neon"));
  assert.ok(agy.argv.includes("--effort") && agy.argv.includes("medium"));
  assert.ok(agy.argv.includes("--dangerously-skip-permissions"));
  assert.equal(agy.argv.at(-1), "--print=-leading dash prompt");
  const agySettings = JSON.parse(agy.argv[agy.argv.indexOf("--settings") + 1]);
  assert.deepEqual(agySettings.trustedWorkspaces, ["/repo", "/S/tasks"]);

  const agyAuto = qchatCommand({
    provider: "antigravity", mode: "assistant", executable: "/opt/homebrew/bin/agy",
    model: "gemini-4-carbon", effort: "low", permission: "auto", cwd: "/repo", support: "/S", turnDir: "/S/qchat/turns/t1",
    prompt: "hello",
  });
  assert.ok(agyAuto.argv.includes("--mode") && agyAuto.argv.includes("auto"));
  assert.ok(!agyAuto.argv.includes("--dangerously-skip-permissions"));

  const agyStdout = [
    JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "gemini-4-neon" } }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Handled KAI-301.\n", num_turns: 2, usage: { input_tokens: 1000, output_tokens: 150, cache_read_tokens: 400 } } }),
  ].join("\n");
  assert.deepEqual(antigravityReply(agyStdout, "", 0), { ok: true, text: "Handled KAI-301." });
  assert.deepEqual(qchatTurnUsage("antigravity", agyStdout), { input: 1000, output: 150, cached: 400, model: "gemini-4-neon", complete: true, costUsd: null, modelTurns: 2 });
  const agyErr = JSON.stringify({ event: "result", result: { status: "ERROR", response: "", error: "Quota exceeded" } });
  assert.equal(antigravityReply(agyErr, "", 1).ok, false);

  const kimi = qchatCommand({
    provider: "kimi", mode: "orchestrator", executable: "/Users/h/.kimi-code/bin/kimi",
    model: "kimi-code/k3.1-pro", effort: "high", permission: "bypass", cwd: "/repo", support: "/S", turnDir: "/S/qchat/turns/t2",
    prompt: "-leading dash prompt",
  });
  assert.equal(kimi.cwd, "/repo");
  assert.ok(kimi.argv.includes("--output-format") && kimi.argv.includes("stream-json"));
  assert.ok(kimi.argv.includes("-m") && kimi.argv.includes("kimi-code/k3.1-pro"));
  assert.ok(!kimi.argv.includes("--auto") && !kimi.argv.includes("--yolo") && !kimi.argv.includes("--plan"), "Kimi rejects permission flags with --prompt");
  assert.equal(kimi.argv.at(-1), "--prompt=-leading dash prompt");
  const kimiEnv = qchatProviderEnv("kimi", { PATH: "/usr/bin" }, kimi.argv[0], "high");
  assert.equal(kimiEnv.KIMI_CODE_TRUST_WORKSPACE, "1");
  assert.equal(kimiEnv.KIMI_MODEL_THINKING_EFFORT, "high");

  const kimiStdout = [
    JSON.stringify({ role: "meta", type: "system.version", version: "2.10.1" }),
    JSON.stringify({ role: "assistant", content: "Kimi handled it." }),
  ].join("\n");
  assert.deepEqual(kimiReply(kimiStdout, "", 0), { ok: true, text: "Kimi handled it." });
  assert.equal(kimiReply("", "error: rate limit reached", 1).ok, false);
  assert.equal(qchatTurnUsage("kimi", kimiStdout), null);
});

test("KAI-301: watcher/orchestrator automatically switches through Settings Provider order on limits, missing binaries, and exit-0 quota errors, respecting cooldowns and Stop", async (t) => {
  let clock = 1_000_000;
  const cooldowns = new ProviderCooldowns(() => clock);
  const traced = [];
  const attempts = [];
  const outcomes = new Map();
  let holdNext = false;
  let heldRelease = null;

  const runner = {
    alive: () => false,
    killed: [],
    async start(spec) {
      const prompt = readFileSync(spec.stdinFile, "utf8");
      const bin = spec.argv[0];
      const provider = bin.endsWith("/agy") ? "antigravity" : bin.split("/").pop();
      attempts.push({ provider, argv: spec.argv, env: spec.env, prompt });
      const pid = 50_000 + attempts.length;
      const specOutcome = outcomes.get(provider) ?? { code: 0, stdout: "" };
      let release;
      const exited = new Promise((resolve) => {
        release = () => {
          if (existsSync(dirname(spec.stdoutFile))) {
            writeFileSync(spec.stdoutFile, specOutcome.stdout ?? "");
            writeFileSync(spec.stderrFile, specOutcome.stderr ?? "");
          }
          resolve({ code: specOutcome.code ?? 0 });
        };
      });
      if (holdNext) {
        holdNext = false;
        heldRelease = release;
      } else {
        queueMicrotask(release);
      }
      return { pid, exited };
    },
    kill(pid) { runner.killed.push(pid); },
  };

  let resolvedMissing = new Set();
  const support = scratch(t);
  const settings = {
    provider: "claude", model: "claude-sonnet-5", effort: "low", auto_clear_minutes: null, permission: "ask",
    provider_order: ["claude", "antigravity", "kimi", "codex"],
    orchestrator: { provider: "claude", model: "claude-opus-5-5", effort: "medium", permission: "bypass", watch: true, quiet: true, color: "#bf5af2" },
  };
  const s = createQChatService({
    support,
    storage: { query: async () => null },
    identity: {
      projectsAfter: async () => [{ project_id: "p1", name: "Kairos" }],
      tasksAfter: async () => TASKS,
      task: async (id) => ({ ...TASKS.find((x) => x.task_id === id), agents: [] }),
      agent: async () => null,
      trace: async () => ({}),
    },
    contract: async () => null,
    settings: () => settings,
    cooldowns,
    runner,
    resolve: (name) => {
      if (resolvedMissing.has(name)) return null;
      return name === "antigravity" ? "/opt/homebrew/bin/agy" : `/usr/local/bin/${name}`;
    },
    env: { PATH: "/usr/bin:/bin", HOME: support },
    now: () => clock,
    trace: (event, data) => traced.push([event, data]),
    timers: false,
  });
  t.after(() => s.close());

  // 1. Primary Claude hits usage limit (exit 1), Antigravity is not installed, Kimi succeeds.
  outcomes.set("claude", { code: 1, stdout: JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "You've hit your limit" }) });
  resolvedMissing = new Set(["antigravity"]);
  outcomes.set("kimi", { code: 0, stdout: JSON.stringify({ role: "assistant", content: "Kimi Orchestrator took over." }) });

  await s.send(REQUEST, cmd({ conversation: "project:p1", text: "Check open tasks" }));
  await s.idle();
  const after1 = await s.get(REQUEST, { conversation: "project:p1" });
  assert.equal(after1.conversation.messages.at(-1).text, "Kimi Orchestrator took over.");
  assert.equal(after1.conversation.messages.at(-1).failed, undefined);
  assert.deepEqual(attempts.map((a) => a.provider), ["claude", "kimi"]);
  assert.match(attempts[1].prompt, /^You are the Kimi Orchestrator for Kairos\./);
  assert.equal(attempts[1].env.KIMI_CODE_TRUST_WORKSPACE, "1");
  assert.equal(attempts[1].env.KIMI_MODEL_THINKING_EFFORT, "high");
  assert.ok(traced.some(([ev, d]) => ev === "qchat.provider_fallback" && d.provider === "kimi"));
  assert.equal(cooldowns.cooling("claude"), true);
  assert.equal(cooldowns.cooling("antigravity"), true);
  assert.equal(cooldowns.cooling("kimi"), false);

  // 2. Next turn during cooldown skips Claude and Antigravity and goes straight to Kimi.
  attempts.length = 0;
  await s.send(REQUEST, cmd({ conversation: "project:p1", text: "Second check" }));
  await s.idle();
  assert.deepEqual(attempts.map((a) => a.provider), ["kimi"]);

  // 3. After COOLDOWN_MS, Claude is tried again; a bare exit-0 quota reply with no tools switches to Antigravity!
  clock += COOLDOWN_MS + 1;
  resolvedMissing = new Set();
  attempts.length = 0;
  outcomes.set("claude", { code: 0, stdout: envelope("You have exceeded your monthly quota.") });
  outcomes.set("antigravity", { code: 0, stdout: JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Antigravity Orchestrator handled it." } }) });
  await s.send(REQUEST, cmd({ conversation: "project:p1", text: "Third check" }));
  await s.idle();
  const after3 = await s.get(REQUEST, { conversation: "project:p1" });
  assert.equal(after3.conversation.messages.at(-1).text, "Antigravity Orchestrator handled it.");
  assert.deepEqual(attempts.map((a) => a.provider), ["claude", "antigravity"]);
  assert.match(attempts[1].prompt, /^You are the Antigravity Orchestrator for Kairos\./);

  // 4. User Stop mid-turn cancels without falling back to any backup provider.
  clock += COOLDOWN_MS + 1;
  attempts.length = 0;
  holdNext = true;
  outcomes.set("claude", { code: 1, stdout: "" });
  await s.send(REQUEST, cmd({ conversation: "project:p1", text: "Stop me" }));
  await new Promise((r) => setTimeout(r, 10));
  await s.stop(REQUEST, cmd({ conversation: "project:p1" }));
  heldRelease?.();
  await s.idle();
  assert.deepEqual(attempts.map((a) => a.provider), ["claude"], "Stop never triggers backup fallback");

  // 5. Chain helper preserves primary first and skips cooling unless all are cooling.
  const c = new ProviderCooldowns(() => 0);
  c.refused("claude");
  assert.deepEqual(
    qchatFallbackChain({ provider: "claude", model: "claude-opus-5-5", effort: "medium" }, "orchestrator", ["claude", "antigravity", "kimi"], c).map((x) => x.provider),
    ["antigravity", "kimi"],
  );
});
