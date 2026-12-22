// KAI-095: the first-run walkthrough (Focus Queue's tour, ported). The step
// model, goal detection, persistence, spotlight geometry, and the card
// markup. Static renders run no effects (renderer.test.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LINUX_CLI_INSTALL } from "@kairos/domain/cli-install";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  STEPS, STEP_SPECS, COMPLETED_KEY, APPEARANCE_KEY, applyAppearance, back, calloutPlacement, isGoalMet, markCompleted, next,
  saveAppearance, shouldAutoStart, snapshotOf, startProgress, stepOf, storedAppearance, visibleHole,
  SHEET_SELECTOR, spotlightSelectors,
} from "../dist/renderer/walkthrough/steps.js";
import { AgentsContent, GitHubContent, PaletteCommands, SIGN_IN_SLOW, SignInRows, Walkthrough } from "../dist/renderer/walkthrough/Walkthrough.js";
import { ACCOUNT_LABEL, ACCOUNT_PROVIDERS, accountRow, accountState, githubInstall, installPlatform, shouldPoll } from "../dist/renderer/walkthrough/accounts.js";
import { FakeBridge } from "./fake-bridge.mjs";

const memory = (seed = {}) => {
  const map = new Map(Object.entries(seed));
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), map };
};
const broken = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } };
const listState = (projects = [], tasks = []) => ({ phase: "ready", projects, tasks, subscriptionActive: true });
const at = (step) => ({ index: STEPS.indexOf(step), baseline: snapshotOf(listState()) });

test("setup cards come first, then spotlights, ending on help", () => {
  assert.deepEqual(STEPS.slice(0, 4), ["welcome", "coordinator", "agents", "github"]);
  for (const step of STEPS.slice(0, 4)) assert.equal(STEP_SPECS[step].target, undefined, step);
  for (const step of STEPS.slice(4)) assert.equal(typeof STEP_SPECS[step].target, "string", step);
  assert.equal(STEPS.at(-1), "help");
  assert.equal(STEP_SPECS.help.target, "button[aria-label=\"Walkthrough\"]");
  assert.equal(new Set(STEPS).size, STEPS.length);
});

test("next and back walk the steps; the last step ends the tour", () => {
  const empty = snapshotOf(listState());
  let p = startProgress(empty);
  assert.equal(stepOf(p), "welcome");
  assert.equal(back(p, empty), p, "back on the first step stays put");
  for (let i = 1; i < STEPS.length; i += 1) p = next(p, empty);
  assert.equal(stepOf(p), "help");
  assert.equal(next(p, empty), null);
  assert.equal(stepOf(back(p, empty)), STEPS.at(-2));
});

test("goal steps finish when a new ID appears, never on counts alone", () => {
  const before = snapshotOf(listState([{ project_id: "p1" }], [{ task_id: "t1", agents: [] }]));
  const project = { index: STEPS.indexOf("project"), baseline: before };
  assert.equal(isGoalMet(project, before), false);
  assert.equal(isGoalMet(project, snapshotOf(listState([{ project_id: "p1" }, { project_id: "p2" }], []))), true);

  const task = { index: STEPS.indexOf("newTask"), baseline: before };
  // Switching projects swaps the task list: same count, different IDs is still a new task,
  // but a shorter list with no new ID is not.
  assert.equal(isGoalMet(task, snapshotOf(listState([{ project_id: "p1" }], []))), false);
  assert.equal(isGoalMet(task, snapshotOf(listState([{ project_id: "p1" }], [{ task_id: "t1" }, { task_id: "t2" }]))), true);

  const agent = { index: STEPS.indexOf("launchAgent"), baseline: before };
  assert.equal(isGoalMet(agent, snapshotOf(listState([], [{ task_id: "t1", agents: [{ agent_id: "a1" }] }]))), true);
  assert.equal(isGoalMet(at("planAndContext"), snapshotOf(listState([{ project_id: "x" }]))), false, "a step without a goal never auto-advances");
});

test("the tour auto-starts until completed, and a broken store never starts it", () => {
  const store = memory();
  assert.equal(shouldAutoStart(store), true);
  markCompleted(store, new Date("2026-11-27T12:00:00Z"));
  assert.equal(store.map.get(COMPLETED_KEY), "2026-11-27T12:00:00.000Z");
  assert.equal(shouldAutoStart(store), false);
  assert.equal(shouldAutoStart(null), false);
  assert.equal(shouldAutoStart(broken), false);
  assert.doesNotThrow(() => markCompleted(broken));
});

test("appearance is remembered and applied through data-theme", () => {
  const store = memory();
  assert.equal(storedAppearance(store), "system");
  saveAppearance(store, "light");
  assert.equal(store.map.get(APPEARANCE_KEY), "light");
  assert.equal(storedAppearance(store), "light");
  assert.equal(storedAppearance(memory({ [APPEARANCE_KEY]: "neon" })), "system");
  assert.equal(storedAppearance(broken), "system");
  const attrs = new Map();
  const root = { setAttribute: (n, v) => attrs.set(n, v), removeAttribute: (n) => attrs.delete(n) };
  applyAppearance("dark", root);
  assert.equal(attrs.get("data-theme"), "dark");
  applyAppearance("system", root);
  assert.equal(attrs.has("data-theme"), false);
});

test("the spotlight hole is padded, clipped to the window, and dropped when off screen", () => {
  const view = { width: 1000, height: 700 };
  assert.deepEqual(visibleHole({ left: 100, top: 100, width: 50, height: 20 }, view), { left: 94, top: 94, width: 62, height: 32 });
  assert.deepEqual(visibleHole({ left: -20, top: 10, width: 100, height: 30 }, view), { left: 0, top: 4, width: 86, height: 42 });
  assert.equal(visibleHole({ left: 100, top: 900, width: 50, height: 20 }, view), null);
  assert.equal(visibleHole(null, view), null);
  assert.equal(visibleHole({ left: 1, top: 1, width: 0, height: 0 }, view), null);
});

test("the callout sits on the roomier side and stays inside the window", () => {
  const view = { width: 1000, height: 700 };
  const card = { width: 360, height: 200 };
  const top = calloutPlacement({ left: 10, top: 40, width: 300, height: 60 }, view, card);
  assert.equal(top.below, true);
  assert.equal(top.top, 112);
  assert.equal(top.left, 14);
  assert.equal(top.arrowX, 146);
  const bottom = calloutPlacement({ left: 950, top: 600, width: 40, height: 40 }, view, card);
  assert.equal(bottom.below, false);
  assert.equal(bottom.top, 388);
  assert.equal(bottom.left, 1000 - 360 - 14);
  assert.equal(bottom.arrowX, 360 - 22, "the arrow is clamped inside the card");
});

test("the first card renders as a modal dialog with Start tour and Skip", () => {
  const html = renderToStaticMarkup(createElement(Walkthrough, { bridge: new FakeBridge(), state: listState(), storage: memory(), onFinish() {} }));
  assert.match(html, /role="dialog"/);
  assert.match(html, /aria-modal="true"/);
  assert.match(html, /Welcome to Kairos/);
  assert.match(html, />Start tour</);
  assert.match(html, />Skip</);
  assert.match(html, /aria-label="Step 1 of 13"/);
  assert.match(html, /role="radiogroup" aria-label="Appearance"/);
  assert.doesNotMatch(html, />Back</, "no Back on the first step");
});

// KAI-102: sheet-following spotlight, side placement, launch and palette text.
test("project, new task, and launch steps spotlight their open sheet before their control", () => {
  for (const step of ["project", "newTask", "launchAgent"]) {
    const spec = STEP_SPECS[step];
    assert.deepEqual(spotlightSelectors(spec), [SHEET_SELECTOR, spec.target], step);
    assert.equal(typeof spec.sheetHint, "string", step);
  }
  assert.equal(SHEET_SELECTOR, ".fq-sheet");
  assert.deepEqual(spotlightSelectors(STEP_SPECS.search), [STEP_SPECS.search.target]);
  assert.deepEqual(spotlightSelectors(STEP_SPECS.welcome), []);
});

test("a hole too tall for above or below puts the callout beside it, never over it", () => {
  const view = { width: 1280, height: 800 };
  const card = { width: 260, height: 180 };
  // The wide New Task sheet: 560 wide, from 10vh down to 94vh.
  const sheet = { left: 360, top: 80, width: 560, height: 672 };
  const place = calloutPlacement(sheet, view, card);
  assert.equal(place.side, "right");
  assert.equal(place.left, 360 + 560 + 12);
  assert.ok(place.left + card.width <= view.width, "inside the window");
  assert.equal(place.top, 80 + 672 / 2 - 90);
  assert.equal(place.below, false);
  const leftOnly = calloutPlacement({ left: 400, top: 20, width: 860, height: 760 }, view, card);
  assert.equal(leftOnly.side, "left");
  assert.equal(leftOnly.left, 400 - 12 - 260);
  // No side fits: the roomier vertical side, clamped inside the window (the old rule).
  const none = calloutPlacement({ left: 100, top: 30, width: 1080, height: 740 }, view, card);
  assert.equal(none.side, "below");
  assert.ok(none.top <= view.height - card.height - 14);
});

test("the launch step tells New Agent apart from + and names the agent's own worktree", () => {
  const launch = STEP_SPECS.launchAgent.message;
  assert.match(launch, /own Git worktree, branch, and terminal session/);
  assert.match(launch, /skips placement/);
  assert.doesNotMatch(launch, /any shell command/);
  assert.match(STEP_SPECS.newTask.message, /routes/);
  assert.match(STEP_SPECS.help.message, /commands below/);
  assert.doesNotMatch(STEP_SPECS.agents.message, /in your terminal/);
});

test("the help step lists the palette's own commands with their shortcuts", () => {
  const html = renderToStaticMarkup(createElement(PaletteCommands));
  for (const title of ["Supervise mode", "Review mode", "Prototype mode", "New task", "Toggle queue rail", "Close panel", "Reset layout", "Toggle inspector", "Open Process view (experimental)", "Settings…"]) {
    assert.match(html, new RegExp(`>${title.replace(/[()]/g, "\\$&")}<`), title);
  }
  assert.doesNotMatch(html, />Command palette</, "the palette itself is not listed");
  assert.equal((html.match(/<li>/g) ?? []).length, 10); // KAI-127: Settings… (⌘,)
  assert.equal((html.match(/<kbd>/g) ?? []).length, 8, "Reset layout and Toggle inspector have no shortcut");
});

// KAI-102: provider sign-in status, Focus Queue's ProviderAccounts rules.
const run = (exitCode, stdout = "", stderr = "", timedOut = false) => ({ exitCode, stdout, stderr, timedOut });
test("each CLI's status output maps to signed in, signed out, not installed, or failed", () => {
  assert.deepEqual(accountState("claude", run(0, '{"loggedIn": true, "authMethod": "claude.ai"}')), { kind: "signed-in" });
  assert.deepEqual(accountState("claude", run(1, '{"loggedIn":false}')), { kind: "signed-out" });
  assert.deepEqual(accountState("claude", run(0, "")), { kind: "signed-out" });
  assert.deepEqual(accountState("codex", run(0, "Logged in using ChatGPT")), { kind: "signed-in" });
  assert.deepEqual(accountState("codex", run(1, "Not logged in")), { kind: "signed-out" });
  assert.deepEqual(accountState("kimi", run(0, "kimi-code type=kimi source=oauth")), { kind: "signed-in" });
  assert.deepEqual(accountState("kimi", run(0, "no providers")), { kind: "signed-out" });
  for (const p of ["claude", "codex", "kimi"]) assert.deepEqual(accountState(p, run(127)), { kind: "not-installed" }, p);
  assert.deepEqual(accountState("codex", run(null, "", "", true)), { kind: "failed", reason: "The status check timed out." });
  const failed = accountState("claude", run(2, "", "network unreachable\n"));
  assert.equal(failed.kind, "failed");
  assert.match(failed.reason, /network unreachable \(exit 2\)/);
});

// KAI-148: the host prints one marker for the credential Copilot would use; nothing else is read.
test("Copilot's status marker maps to its credential source, signed out, or an older host's unverified", () => {
  const profile = "Welcome from a synthetic shell profile\n";
  for (const via of ["token", "login", "gh"]) {
    assert.deepEqual(accountState("copilot", run(0, `${profile}kairos-copilot-auth=${via}\n`)), { kind: "signed-in", via }, via);
  }
  assert.deepEqual(accountState("copilot", run(0, `${profile}kairos-copilot-auth=none\n`)), { kind: "signed-out" });
  assert.deepEqual(accountState("copilot", run(0, "kairos-copilot-installed\n")), { kind: "unverified" }, "a pre-KAI-148 host");
  assert.deepEqual(accountState("copilot", run(0, "loggedIn: true\nkairos-copilot-auth=gh-extra\n")), { kind: "unverified" }, "no other output counts");
  assert.deepEqual(accountState("copilot", run(127)), { kind: "not-installed" });
  assert.equal(accountState("copilot", run(1, "kairos-copilot-auth=gh\n")).kind, "failed", "a broken CLI is a failed check");
  assert.deepEqual(accountRow("copilot", { kind: "signed-in", via: "gh" }, false),
    { mark: "ok", detail: "Signed in through the GitHub CLI; Copilot access is checked at launch", action: null });
  assert.match(accountRow("copilot", { kind: "signed-in", via: "token" }, false).detail, /GitHub token from your shell/);
  assert.match(accountRow("copilot", { kind: "signed-in", via: "login" }, false).detail, /copilot login/);
  assert.deepEqual(accountRow("copilot", { kind: "signed-out" }, false), { mark: "none", detail: "Not signed in", action: "sign-in" });
  assert.deepEqual(accountRow("copilot", { kind: "signed-out" }, true), { mark: "none", detail: "Finish signing in in the terminal window…", action: "waiting" });
  assert.equal(shouldPoll({ copilot: { kind: "signed-in", via: "gh" } }, new Set()), false);
  assert.equal(shouldPoll({ copilot: { kind: "signed-out" } }, new Set(["copilot"])), true, "polls while its login window is open");
});

// KAI-218: the host prints one marker for the credential source Gemini CLI would use; nothing else is read.
test("Gemini's status marker maps to found credentials, never an entitlement, or signed out", () => {
  const profile = "Welcome from a synthetic shell profile\n";
  for (const via of ["key", "envfile", "login", "stored"]) {
    assert.deepEqual(accountState("gemini", run(0, `${profile}kairos-gemini-auth=${via}\n`)), { kind: "signed-in", via }, via);
    const row = accountRow("gemini", { kind: "signed-in", via }, false);
    assert.equal(row.mark, "ok");
    assert.equal(row.label, "Credentials found", "the mark never says signed in");
    assert.match(row.detail, /found; access is checked at launch/);
    assert.doesNotMatch(row.detail, /Signed in|plan/);
    assert.equal(row.docs, "https://geminicli.com/docs/get-started/authentication/");
  }
  assert.match(accountRow("gemini", { kind: "signed-in", via: "login" }, false).detail, /Personal Google accounts \(free, AI Pro or Ultra\) no longer work in Gemini CLI; Google moved them to Antigravity/);
  assert.deepEqual(accountState("gemini", run(0, `${profile}kairos-gemini-auth=none\n`)), { kind: "signed-out" });
  assert.deepEqual(accountState("gemini", run(0, "GEMINI_API_KEY=synthetic\nkairos-gemini-auth=key-extra\n")), { kind: "unverified" }, "no other output counts");
  assert.deepEqual(accountState("gemini", run(127)), { kind: "not-installed" });
  const broken = accountState("gemini", run(1, "synthetic-private-output\n"));
  assert.equal(broken.kind, "failed");
  assert.doesNotMatch(broken.reason, /synthetic-private-output/);
  assert.equal(accountState("gemini", run(null, "", "", true)).kind, "failed");
  const out = accountRow("gemini", { kind: "signed-out" }, false);
  assert.deepEqual([out.mark, out.detail, out.action, out.label], ["none", "Not signed in", "sign-in", undefined]);
  // Shell-only credentials never reach an agent's fresh environment, so they are not a sign-in.
  const shell = accountState("gemini", run(0, `${profile}kairos-gemini-auth=shell\n`));
  assert.deepEqual(shell, { kind: "signed-out", shellOnly: true });
  const shellRow = accountRow("gemini", shell, false);
  assert.deepEqual([shellRow.mark, shellRow.action], ["none", "sign-in"]);
  assert.match(shellRow.detail, /only in your shell.*~\/\.gemini\/\.env/);
  assert.equal(accountRow("gemini", shell, true).detail, "Finish signing in in the terminal window…");
  assert.deepEqual(accountState("gemini", run(0, "kairos-gemini-auth=vertex\n")), { kind: "unverified" }, "the host names no Vertex source");
  assert.match(accountRow("gemini", { kind: "unverified" }, false).detail, /Gemini access unverified/);
  assert.match(accountRow("copilot", { kind: "unverified" }, false).detail, /Copilot access unverified/);
  assert.equal(accountRow("gemini", { kind: "not-installed" }, false).detail, "The gemini CLI isn't installed");
  assert.equal(accountRow("gemini", null, false).docs, undefined, "a checking row cites nothing yet");
  assert.equal(accountRow("claude", { kind: "signed-in" }, false).label, undefined);
  assert.equal(shouldPoll({ antigravity: { kind: "signed-in" } }, new Set()), false);
});

// KAI-218: `agy login --status`, reduced by the host to one marker.
test("Antigravity's status marker maps to signed in or signed out, and its row takes Gemini CLI's place", () => {
  const profile = "Welcome from a synthetic shell profile\n";
  assert.deepEqual(accountState("antigravity", run(0, `${profile}kairos-antigravity-auth=login\n`)), { kind: "signed-in" });
  assert.deepEqual(accountState("antigravity", run(0, `${profile}kairos-antigravity-auth=none\n`)), { kind: "signed-out" });
  assert.deepEqual(accountState("antigravity", run(0, "Signed in\nkairos-antigravity-auth=login-extra\n")), { kind: "unverified" }, "no other output counts");
  assert.deepEqual(accountState("antigravity", run(127)), { kind: "not-installed" });
  assert.deepEqual(accountState("antigravity", run(1, "", "Error: synthetic failure\n")), { kind: "failed", reason: "Error: synthetic failure (exit 1)" });
  assert.deepEqual(accountRow("antigravity", { kind: "signed-in" }, false), { mark: "ok", detail: "Signed in with your Google account", action: null });
  assert.deepEqual(accountRow("antigravity", { kind: "signed-out" }, false), { mark: "none", detail: "Not signed in", action: "sign-in" });
  const setup = accountState("antigravity", run(0, `${profile}kairos-antigravity-auth=setup\n`));
  assert.deepEqual(setup, { kind: "signed-out", setup: true }, "agents would stop at the first-run setup");
  const row = accountRow("antigravity", setup, false);
  assert.deepEqual([row.mark, row.action, row.button, row.label], ["none", "sign-in", "Finish setup", "Setup unfinished"]);
  assert.match(row.detail, /first-run setup .*agents can't start yet/);
  assert.match(accountRow("antigravity", { kind: "not-installed" }, false, "mac").detail, /brew install --cask antigravity-cli/);
  assert.ok(ACCOUNT_PROVIDERS.includes("antigravity") && !ACCOUNT_PROVIDERS.includes("gemini"));
  assert.equal(shouldPoll({ antigravity: { kind: "signed-out" } }, new Set(["antigravity"])), true, "polls while its login window is open");
});

test("rows show a check for signed in, an x for failed, and Sign in until signed in", () => {
  assert.deepEqual(accountRow("claude", { kind: "signed-in" }, false), { mark: "ok", detail: "Signed in to your Claude Pro or Max plan", action: null });
  assert.equal(accountRow("codex", { kind: "signed-out" }, false).action, "sign-in");
  assert.equal(accountRow("codex", { kind: "signed-out" }, false).mark, "none");
  assert.deepEqual(accountRow("codex", { kind: "signed-out" }, true), { mark: "none", detail: "Finish signing in in the terminal window…", action: "waiting" });
  assert.deepEqual(accountRow("kimi", { kind: "failed", reason: "boom" }, false), { mark: "bad", detail: "boom", action: "sign-in" });
  assert.deepEqual(accountRow("kimi", { kind: "not-installed" }, false, "mac"), { mark: "absent", detail: "The kimi CLI isn't installed", action: null });
  assert.equal(accountRow("claude", null, false).mark, "pending");
  assert.equal(shouldPoll({}, new Set()), true, "polls while nothing is signed in");
  assert.equal(shouldPoll({ codex: { kind: "signed-in" } }, new Set()), false);
  assert.equal(shouldPoll({ codex: { kind: "signed-in" } }, new Set(["claude"])), true, "polls while a window is open");
  const none = { kind: "not-installed" };
  assert.equal(shouldPoll({ codex: none, claude: none, kimi: none, copilot: none, antigravity: none, openrouter: none, opencode: none }, new Set()), false, "nothing to wait for without any CLI");
  assert.equal(shouldPoll({ codex: none, claude: none }, new Set()), true, "kimi not yet known");
  const timedOut = { codex: { kind: "signed-in" }, claude: { kind: "failed", reason: "The status check timed out." } };
  assert.equal(shouldPoll(timedOut, new Set(), 0), true, "a failed row is retried on its own");
  assert.equal(shouldPoll(timedOut, new Set(), 2), true);
  assert.equal(shouldPoll(timedOut, new Set(), 3), false, "after 3 automatic retries, Check again takes over");
});

test("the Agents step shows a row per provider, and a plain hint without a sign-in host", () => {
  const withHost = { ...new FakeBridge(), accounts: { status: async () => run(0, ""), signIn: async () => {} } };
  const html = renderToStaticMarkup(createElement(SignInRows, { bridge: withHost }));
  for (const label of ["Codex", "Claude Code", "Kimi Code", "GitHub Copilot", "Antigravity", "OpenRouter (Ori)", "OpenCode"]) assert.match(html, new RegExp(`<b>${label.replace(/[()]/g, "\\$&")}</b>`));
  assert.doesNotMatch(html, /Gemini CLI/);
  assert.equal((html.match(/aria-label="Checking"/g) ?? []).length, 7, "every row starts as checking");
  assert.match(html, /Check again/);
  const without = renderToStaticMarkup(createElement(SignInRows, { bridge: new FakeBridge() }));
  assert.match(without, /claude auth login/);
  assert.match(without, /agy login \(Antigravity\)/);
});

test("the Agents step heads the provider choice with First agent and its description first (KAI-184: no default agent)", () => {
  const html = renderToStaticMarkup(createElement(AgentsContent, { bridge: new FakeBridge() }));
  const header = html.indexOf(">First agent</h3>");
  const hint = html.indexOf("Pick the agent your first New Task starts with.");
  const choices = html.indexOf('role="radiogroup" aria-labelledby="tour-first-agent"');
  assert.ok(header > 0 && header < hint && hint < choices, `order: header ${header}, hint ${hint}, choices ${choices}`);
  assert.ok(html.indexOf("Sign in to each CLI") < header, "sign-in comes before the first agent section");
  assert.doesNotMatch(html, /Default agent/);
});

// KAI-240: GitHub is an optional step of its own, not one of the agents.
test("GitHub's status marker maps to signed in, signed out, expired, or not checked", () => {
  const marker = (auth) => run(0, `Welcome from a synthetic shell profile\nkairos-github-auth=${auth}\n`);
  assert.deepEqual(accountState("github", marker("login")), { kind: "signed-in" });
  assert.deepEqual(accountState("github", marker("none")), { kind: "signed-out" });
  assert.deepEqual(accountState("github", marker("offline")), { kind: "unverified" });
  assert.equal(accountState("github", marker("expired")).kind, "failed");
  assert.deepEqual(accountState("github", run(0, "Logged in to github.com account synthetic\n")), { kind: "unverified" }, "no other output counts");
  assert.deepEqual(accountState("github", run(127)), { kind: "not-installed" });
  assert.deepEqual(accountRow("github", { kind: "signed-in" }, false), { mark: "ok", detail: "Signed in with the GitHub CLI", action: null });
  assert.equal(accountRow("github", { kind: "signed-out" }, false).action, "sign-in");
  assert.equal(accountRow("github", { kind: "signed-out" }, true).action, "waiting");
  const expired = accountRow("github", accountState("github", marker("expired")), false);
  assert.deepEqual([expired.mark, expired.action], ["bad", "sign-in"]);
  const offline = accountRow("github", { kind: "unverified" }, false);
  assert.deepEqual([offline.mark, offline.action, offline.label], ["unverified", null, "Not checked"]);
});

test("a missing GitHub CLI names the one command that installs it on this computer", () => {
  assert.equal(installPlatform({ platform: "MacIntel", userAgent: "" }), "mac");
  assert.equal(installPlatform({ platform: "Win32", userAgent: "" }), "windows");
  assert.equal(installPlatform({ platform: "Linux x86_64", userAgent: "" }), "linux");
  assert.match(githubInstall("mac"), /brew install gh$/);
  assert.match(githubInstall("windows"), /winget install --id GitHub\.cli$/);
  assert.match(githubInstall("linux"), /sudo apt install gh$/);
  assert.deepEqual([accountRow("github", { kind: "not-installed" }, false).mark, accountRow("github", { kind: "not-installed" }, false).action], ["absent", null]);
});

// KAI-240: each system's text for a missing agent CLI. The Mac and Windows texts are the ones from before.
test("a missing agent CLI: Linux names the vendor's installer, Mac and Windows keep their texts", () => {
  const detail = (provider, platform) => {
    const row = accountRow(provider, { kind: "not-installed" }, false, platform);
    assert.deepEqual([row.mark, row.action], ["absent", null], `${provider} on ${platform}`);
    return row.detail;
  };
  const cli = { codex: "codex", claude: "claude", kimi: "kimi", copilot: "copilot", antigravity: "agy", openrouter: "ori", opencode: "opencode" };
  const macOnlyNoLinuxInstall = new Set(["openrouter", "opencode"]);
  assert.deepEqual(Object.keys(cli).sort(), [...ACCOUNT_PROVIDERS].sort(), "every agent row is checked");
  for (const provider of ACCOUNT_PROVIDERS) {
    if (!macOnlyNoLinuxInstall.has(provider)) {
      assert.match(LINUX_CLI_INSTALL[provider], /^curl -fsSL https:\/\/\S+ \| (?:ba)?sh$/, ACCOUNT_LABEL[provider]);
      assert.equal(detail(provider, "linux"), `The ${cli[provider]} CLI isn't installed. Run: ${LINUX_CLI_INSTALL[provider]}`);
    } else {
      assert.equal(detail(provider, "linux"), `The ${cli[provider]} CLI isn't installed`, ACCOUNT_LABEL[provider]);
    }
    const elsewhere = provider === "antigravity" ? "The agy CLI isn't installed. Run: brew install --cask antigravity-cli" : `The ${cli[provider]} CLI isn't installed`;
    for (const platform of ["mac", "windows"]) assert.equal(detail(provider, platform), elsewhere, `${provider} on ${platform}`);
  }
  assert.equal(detail("gemini", "linux"), "The gemini CLI isn't installed", "Gemini CLI has no installer of this kind");
  assert.match(detail("github", "linux"), /sudo apt install gh$/);
});

test("the card's buttons stay outside the part that scrolls, so focusing Next leaves the title in view (KAI-240)", () => {
  const html = renderToStaticMarkup(createElement(Walkthrough, { bridge: new FakeBridge(), state: listState(), storage: memory(), onFinish: () => {} }));
  const from = html.indexOf('<div class="tour-scroll">');
  assert.ok(from > 0);
  let depth = 0;
  let end = -1;
  for (const tag of html.slice(from).matchAll(/<(\/?)div\b/g)) {
    depth += tag[1] === "" ? 1 : -1;
    if (depth === 0) { end = from + tag.index; break; }
  }
  const title = html.indexOf('id="tour-title"');
  const controls = html.indexOf('<div class="tour-controls">');
  assert.ok(from < title && title < end, "the title is in the scrolling part");
  assert.ok(end < controls, "the buttons come after it");
  const css = readFileSync(new URL("../src/renderer/walkthrough/walkthrough.css", import.meta.url), "utf8");
  const rule = (selector) => css.split(`\n${selector} {`).slice(1).map((part) => part.slice(0, part.indexOf("}"))).join("\n");
  assert.match(rule(".tour-scroll"), /overflow: auto/);
  assert.doesNotMatch(rule(".tour-card"), /overflow(?:-y)?: (?:auto|scroll)/);
});

test("a sign-in that takes longer than two minutes is called slow, not failed, since its window may still be open (KAI-240)", () => {
  assert.equal(SIGN_IN_SLOW, "Sign-in is taking longer than usual. If the terminal is still open, finish there, then click Check again.");
});

test("the GitHub step is optional, separate from the agents, and never blocks the tour", () => {
  assert.ok(!ACCOUNT_PROVIDERS.includes("github"));
  assert.match(STEP_SPECS.github.kicker, /Optional/);
  assert.match(STEP_SPECS.github.message, /press Next to skip/);
  assert.equal(STEP_SPECS.github.goal, undefined, "no goal to wait for");
  assert.equal(stepOf(next(at("agents"), snapshotOf(listState()))), "github");
  assert.equal(stepOf(next(at("github"), snapshotOf(listState()))), "project");
  assert.equal(shouldPoll({ github: { kind: "signed-in" } }, new Set()), true, "a GitHub sign-in is no agent sign-in");
  const withHost = { ...new FakeBridge(), accounts: { status: async () => run(0, ""), signIn: async () => {}, failureReports: async () => "ask" } };
  const html = renderToStaticMarkup(createElement(GitHubContent, { bridge: withHost }));
  assert.match(html, /<b>GitHub<\/b>/);
  assert.match(html, /aria-label="Checking"/);
  assert.doesNotMatch(html, /type="checkbox"/, "the report choice waits for a sign-in");
  assert.match(renderToStaticMarkup(createElement(GitHubContent, { bridge: new FakeBridge() })), /gh auth login/);
});
