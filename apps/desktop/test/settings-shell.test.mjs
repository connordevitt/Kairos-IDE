// KAI-127 lane 1: Focus Queue's Settings page shell (tab memory, arrow keys, icons, header), the
// Agent Configs and Harness Configs tabs, the launch sheets' remembered state (KAI-184: no Default
// agent), the core agents' concrete model pickers (no "Default · …" choice), and the ⌘, Settings command.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  adjacentSettingsTab, DEFAULT_SETTINGS_TAB, readSettingsTab, saveSettingsTab, SETTINGS_TAB_KEY, SETTINGS_TABS,
} from "../dist/renderer/settings/model.js";
import { SettingsPage } from "../dist/renderer/settings/SettingsPage.js";
import { AgentConfigsTab } from "../dist/renderer/settings/sections/AgentConfigsTab.js";
import { HarnessTab } from "../dist/renderer/settings/sections/HarnessTab.js";
import {
  coreModelChoices, coreModelPatch, coreStartEffort, extractionFallback, placementFallback,
} from "../dist/renderer/settings/harness-core-agents.js";
import { NewAgentSheet } from "../dist/renderer/queue/Sheets.js";
import { placedLaunchBody, profilePlan, rememberChoices, rememberedChoices, rememberedProfile, rememberProfile } from "../dist/renderer/launch-options.js";
import { sessionCreateBody } from "../dist/renderer/queue/placements.js";
import { appCommands, IDLE_CONTEXT } from "../dist/renderer/commands/app-commands.js";
import { RESERVED_SHORTCUTS, formatShortcut, matches } from "../dist/renderer/commands/keyboard.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";
import { MemoryStore } from "./workbench-fakes.mjs";

/** Runs `fn` with globalThis.localStorage swapped for `store`, as the launch-options tests do. */
async function withStorage(store, fn) {
  const saved = globalThis.localStorage;
  globalThis.localStorage = store;
  try { return await fn(); } finally { globalThis.localStorage = saved; }
}
const throwing = { getItem() { throw new Error("denied"); }, setItem() { throw new Error("full"); }, removeItem() { throw new Error("denied"); } };
const listModel = (over = {}) => ({ current: { projects: [], selectedProjectId: null, ...over }, subscribe: () => () => {} });
const ctxFor = (over = {}) => ({
  bridge: new FakeBridge(), model: listModel(), intents: {}, settings: null, malformed: false, disabled: true,
  change() {}, openAnalytics() {}, close() {}, ...over,
});

// ------------------------------------------------------------------ tab memory and keys

test("the remembered tab parses back; anything else, or a failing storage, opens General", () => {
  assert.deepEqual([...SETTINGS_TABS], ["agents", "appearance", "general", "devices", "harness"], "Focus Queue's order, plus KAI-193's Devices before Harness");
  assert.equal(DEFAULT_SETTINGS_TAB, "general");
  const store = new MemoryStore();
  assert.equal(readSettingsTab(store), "general", "missing");
  saveSettingsTab(store, "harness");
  assert.equal(store.getItem(SETTINGS_TAB_KEY), "harness");
  assert.equal(readSettingsTab(store), "harness");
  for (const bad of ["Harness", "", "settings", "{}", "agents "]) assert.equal(readSettingsTab(new MemoryStore({ [SETTINGS_TAB_KEY]: bad })), "general", `malformed ${JSON.stringify(bad)}`);
  assert.equal(readSettingsTab(throwing), "general");
  assert.equal(readSettingsTab(null), "general");
  assert.doesNotThrow(() => saveSettingsTab(throwing, "agents"));
  assert.doesNotThrow(() => saveSettingsTab(null, "agents"));
});

test("arrow keys step through the tabs and wrap; Home and End jump; other keys are left alone", () => {
  assert.equal(adjacentSettingsTab("agents", "ArrowRight"), "appearance");
  assert.equal(adjacentSettingsTab("harness", "ArrowRight"), "agents", "wraps forward");
  assert.equal(adjacentSettingsTab("agents", "ArrowLeft"), "harness", "wraps back");
  assert.equal(adjacentSettingsTab("general", "ArrowLeft"), "appearance");
  assert.equal(adjacentSettingsTab("general", "Home"), "agents");
  assert.equal(adjacentSettingsTab("general", "End"), "harness");
  for (const key of ["ArrowUp", "ArrowDown", "Tab", "Enter", "a"]) assert.equal(adjacentSettingsTab("general", key), null, key);
});

test("the page: back chevron, Settings, a status line, Kairos, and five icon tabs with the remembered one selected", async () => {
  const html = await withStorage(new MemoryStore({ [SETTINGS_TAB_KEY]: "agents" }), () =>
    renderToStaticMarkup(createElement(SettingsPage, { bridge: new FakeBridge(), model: listModel(), intents: {}, onClose() {} })));
  assert.match(html, /aria-label="Back to Kairos"/);
  assert.match(html, /<h1>Settings<\/h1>/);
  assert.match(html, /class="settings-status" role="status"/);
  assert.match(html, /<span class="settings-app">Kairos<\/span>/);
  const tabs = [...html.matchAll(/<button[^>]*role="tab"[^>]*>(.*?)<\/button>/g)];
  assert.deepEqual(tabs.map((m) => m[1].replace(/<svg.*?<\/svg>/, "").replace(/<[^>]+>/g, "")), ["Agent Configs", "Appearance", "General", "Devices", "Harness Configs"]);
  for (const [tab] of tabs) assert.match(tab, /<svg class="fq-icon settings-tab-icon"/, "an icon over each title");
  assert.match(tabs[0][0], /aria-selected="true"/);
  assert.match(tabs[0][0], /tabindex="0"/);
  assert.match(tabs[2][0], /tabindex="-1"/, "one tab stop: arrows move between tabs");
  assert.match(tabs[0][0], /title="Sign-in, permissions, and how the agents you launch behave"/, "help on hover");
  assert.match(html, /role="tabpanel" aria-labelledby="settings-tab-agents"/);
});

// ------------------------------------------------------------------ Agent Configs

test("Agent Configs separates provider permissions from planned Kairos sandboxing", () => {
  const html = renderToStaticMarkup(createElement(AgentConfigsTab, { ctx: ctxFor({ settings: { "permissions.claude": "bypass" }, disabled: false }) }));
  const titles = [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]);
  assert.deepEqual(titles, ["Sign-in", "Permissions", "Kairos sandboxing"]);
  assert.match(html, /Agents run through each provider&#x27;s own CLI and your subscription/);
  assert.match(html, /aria-label="Claude permissions"[^>]*>(?:(?!<\/select>).)*<option value="bypass" selected="">/s);
  assert.match(html, /--dangerously-skip-permissions/, "the chosen mode's flags show under the provider");
  const sandbox = html.slice(html.indexOf('<section class="settings-card" aria-label="Kairos sandboxing">'));
  assert.match(sandbox, /settings-badge">Planned</);
  assert.match(sandbox, /Not available yet\. Kairos does not add an OS sandbox to agent sessions\./);
  assert.doesNotMatch(sandbox, /<select|<input|<button/, "no control can imply that an unenforced sandbox is enabled");
  assert.doesNotMatch(html, /Sign out|beta tracker|Agent lifecycle|Decisions/);
});

// ------------------------------------------------------------------ Harness Configs

test("Harness Configs keeps Focus Queue's order, has no Default agent, and shows unset pickers as the concrete model they run", () => {
  const html = renderToStaticMarkup(createElement(HarnessTab, { ctx: ctxFor({ settings: { "placement.provider": "claude", "placement.effort": "high", "capture.enabled": true }, disabled: false }) }));
  const titles = [...html.matchAll(/<h3>(.*?)<\/h3>/g)].map((m) => m[1]);
  // KAI-130 QChat port: Focus Queue's QChat agent heads the core agents.
  // KAI-154: QChat's two modes, the Orchestrator first.
  // KAI-184: no Default agent section; Core agents heads the tab.
  // KAI-152 (the maintainer, 2026-12-16): the fallback order heads the core agents; it serves every section below.
  // KAI-295 (the maintainer, 2026-12-18): the task cleaner is at the very top.
  assert.deepEqual(titles, ["Task cleaner", "Provider order", "QChat Orchestrator", "QChat App assistant", "Task placement agent", "Data placement agent", "Development steward", "Structured output", "Scopes", "Prompt history", "Agent contracts", "Built-in agent prompts"]);
  // KAI-316: Hybrid Dynamic 3-Tier Scopes is opt-in (off by default).
  assert.match(html, /<input[^>]*aria-label="Scopes"[^>]*>/);
  assert.doesNotMatch(html, /aria-label="Scopes" checked=""/);
  const scoped = renderToStaticMarkup(createElement(HarnessTab, { ctx: ctxFor({ settings: { "scopes.enabled": true, "scopes.max_depth": 2, "scopes.auto_structure": "auto" }, disabled: false }) }));
  assert.match(scoped, /aria-label="Scopes" checked=""/);
  assert.ok(html.indexOf("Core agents") < html.indexOf("QChat Orchestrator"), "the group heading comes first");
  assert.doesNotMatch(html, /Default agent|Default ·|Provider default|model"[^>]*><option value="">|effort"[^>]*><option value="">/, "no blank Default model or effort choice anywhere");
  assert.match(html, /aria-label="Claude placement model"[^>]*><option value="haiku" selected="">Haiku \(latest\)<\/option>/);
  assert.match(html, /aria-label="Claude placement effort"[^>]*>(?:(?!<\/select>).)*<option value="high" selected="">high<\/option>/s);
  assert.match(html, /aria-label="Claude data placement effort"[^>]*>(?:(?!<\/select>).)*<option value="high" selected="">high<\/option>/s, "data placement falls back to the placement effort");
  assert.match(html, /Until you pick its own, it runs on the task placement model and effort\./);
  assert.match(html, /aria-label="Development steward" checked=""/, "an absent development.steward reads as on");
  // KAI-255: the report format is opt-in, so an absent setting reads as off.
  assert.match(html, /<input[^>]*aria-label="Structured output"[^>]*>/);
  assert.doesNotMatch(html, /aria-label="Structured output" checked=""/);
  const structured = renderToStaticMarkup(createElement(HarnessTab, { ctx: ctxFor({ settings: { "output.structured": true }, disabled: false }) }));
  assert.match(structured, /aria-label="Structured output" checked=""/);
  assert.match(html, /Select a project in the queue to see its contracts\./);
  assert.match(html, /Build-owned Kairos instructions/);
  assert.match(html, /Not available in Kairos/);
  assert.match(html, /aria-label="Open task placement prompt"/);
  // KAI-152 (the maintainer, 2026-12-11): Task matching replaces "no confidence threshold here". On 2026-12-16 One pick at 60% became the default.
  assert.match(html, /aria-label="Task matching strategy"[^>]*>(?:(?!<\/select>).)*<option value="strict" [^>]*selected="">/s);
});

test("the core agents' fallbacks mirror kairosd: placement defaults, and extraction follows placement on the same provider", () => {
  assert.deepEqual(placementFallback(null), { provider: "claude", model: "haiku", effort: "low" });
  assert.deepEqual(placementFallback({ "placement.provider": "codex" }), { provider: "codex", model: "gpt-6-luna", effort: "low" });
  assert.deepEqual(extractionFallback({ "placement.provider": "claude", "placement.model": "sonnet", "placement.effort": "max" }), { provider: "claude", model: "sonnet", effort: "max" });
  assert.deepEqual(extractionFallback({ "placement.provider": "claude", "placement.model": "sonnet", "extraction.provider": "codex" }), { provider: "codex", model: "gpt-6-luna", effort: "low" }, "another provider uses its own defaults");
  assert.equal(coreStartEffort("claude", "haiku"), "low");
  assert.equal(coreStartEffort("copilot", "auto"), null, "Auto has no effort choice");
  assert.equal(coreStartEffort("copilot", "claude-sonnet-5.5"), "low");
  assert.deepEqual(coreModelPatch("placement", "copilot", "claude-sonnet-5.5", null, "auto"), { "placement.model": "claude-sonnet-5.5", "placement.effort": "low" }, "a Copilot model with efforts never runs the CLI's default effort");
  assert.deepEqual(coreModelPatch("placement", "copilot", "auto", "high", "auto"), { "placement.model": "auto", "placement.effort": null });
  assert.deepEqual(coreModelPatch("placement", "claude", "sonnet", null, "haiku"), { "placement.model": "sonnet" });
  assert.deepEqual(coreModelChoices("codex", ["gpt-6-luna", "my-model", null, ""]).map((c) => c.model), ["gpt-6-luna", "my-model"], "a saved model the list lacks still shows");
});

// ------------------------------------------------------------------ Launch state (KAI-184: no Default agent)

test("the launch state: Codex on its concrete start until a launch, then the last launch per provider; never a blank model", async () => {
  await withStorage(new MemoryStore(), () => {
    assert.equal(rememberedProfile(), "codex");
    assert.deepEqual(rememberedChoices("codex"), { model: "gpt-6.1-terra", effort: "medium", includePrompt: true, permissions: "" });
    assert.deepEqual(rememberedChoices("claude"), { model: "claude-opus-5-5", effort: "medium", includePrompt: true, permissions: "" });
    rememberProfile("claude");
    rememberChoices("claude", { model: "claude-sonnet-5-5", effort: "max", includePrompt: false, permissions: "bypass" });
    assert.equal(rememberedProfile(), "claude");
    assert.deepEqual(rememberedChoices("claude"), { model: "claude-sonnet-5-5", effort: "max", includePrompt: false, permissions: "" }, "permissions are never remembered");
  });
  // An old remembered "" (the removed CLI-default choice) or malformed state reads as the concrete start.
  await withStorage(new MemoryStore({ "kairos.launch.profile": "nope", "kairos.launch.claude.choices": JSON.stringify({ model: "", effort: "" }), "kairos.launch.codex.choices": "{not json" }), () => {
    assert.equal(rememberedProfile(), "codex");
    assert.deepEqual(rememberedChoices("claude"), { model: "claude-opus-5-5", effort: "medium", includePrompt: true, permissions: "" });
    assert.deepEqual(rememberedChoices("codex"), { model: "gpt-6.1-terra", effort: "medium", includePrompt: true, permissions: "" });
  });
  await withStorage(throwing, () => {
    assert.equal(rememberedChoices("kimi").model, "kimi-code/k3.1-pro");
    assert.doesNotThrow(() => { rememberProfile("kimi"); rememberChoices("kimi", rememberedChoices("kimi")); });
  });
});

test("switching providers keeps this form's prompt choice and delivers it through both creation paths", async () => {
  const store = new MemoryStore({
    "kairos.launch.claude.choices": JSON.stringify({ model: "claude-haiku-4-5", effort: "low", includePrompt: true }),
    "kairos.launch.codex.choices": JSON.stringify({ model: "gpt-5.6-luna", effort: "low", includePrompt: false }),
  });
  await withStorage(store, () => {
    const before = JSON.stringify([...store.map]);
    const choices = { ...rememberedChoices("codex"), includePrompt: rememberedChoices("claude").includePrompt };
    assert.equal(choices.includePrompt, true, "Codex's saved off switch must not override the checked form");
    const prompt = '- Verify the launch\nKeep both lines. 🐈';
    const plan = profilePlan("codex", choices, prompt);
    const dims = { cols: 80, rows: 24 };
    for (const body of [
      placedLaunchBody("command", "project", prompt, plan, dims),
      sessionCreateBody("command", "task", plan.provider, plan.options, dims),
    ]) {
      assert.deepEqual(body.provider_options.start_args, ["--", prompt]);
      assert.deepEqual(body.provider_options.argv, ["-m", "gpt-5.6-luna", "-c", 'model_reasoning_effort="low"']);
    }
    const off = { ...rememberedChoices("claude"), includePrompt: false };
    assert.equal(profilePlan("claude", off, prompt).options.start_args, undefined, "an unchecked form stays unchecked too");
    assert.equal(JSON.stringify([...store.map]), before, "switching never rewrites saved defaults");
  });
});

test("New Agent starts at the last launch's provider, model, and effort, with no Default model choice", async () => {
  const store = new MemoryStore();
  const html = await withStorage(store, () => {
    rememberProfile("claude");
    rememberChoices("claude", { model: "claude-sonnet-5-5", effort: "high", includePrompt: true });
    return renderToStaticMarkup(createElement(NewAgentSheet, { bridge: new FakeBridge(), task: taskView({ task_id: "t1", title: "T" }), onClose() {}, onLaunched() {}, onPhase() {} }));
  });
  assert.match(html, /role="radio" aria-checked="true" class="on"[^>]*>Claude</);
  assert.match(html, /<option value="claude-sonnet-5-5" selected="">Sonnet 5\.5<\/option>/);
  assert.match(html, /<option value="high" selected="">high<\/option>/);
  assert.doesNotMatch(html, /aria-label="Model"[^>]*><option value=""/, "the model menu has no blank Default choice");
  assert.doesNotMatch(html, /aria-label="Effort"[^>]*><option value=""/, "nor the effort menu");
});

// ------------------------------------------------------------------ ⌘,

test("⌘, and the palette's Settings… open Settings while no sheet or palette is open", () => {
  assert.equal(formatShortcut(RESERVED_SHORTCUTS["settings.open"], "mac"), "⌘,");
  assert.equal(matches({ key: ",", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }, RESERVED_SHORTCUTS["settings.open"], "mac"), true);
  assert.equal(matches({ key: ",", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }, RESERVED_SHORTCUTS["settings.open"], "mac"), false, "a plain comma types");
  let opened = 0;
  const spec = appCommands({ togglePalette() {}, setMode() {}, newTask() {}, toggleRail() {}, closePanel() {}, resetLayout() {}, toggleInspector() {}, openSettings: () => { opened += 1; } })
    .find((c) => c.id === "settings.open");
  assert.equal(spec.title, "Settings…");
  assert.equal(spec.enabled({ ...IDLE_CONTEXT }), true);
  assert.equal(spec.enabled({ ...IDLE_CONTEXT, modalOpen: true }), false);
  assert.equal(spec.enabled({ ...IDLE_CONTEXT, paletteOpen: true }), false);
  spec.run({ ...IDLE_CONTEXT });
  assert.equal(opened, 1);
});
