// KAI-218: the Gemini CLI provider on the desktop surfaces, mirroring copilot-surfaces.test.mjs.
// Gemini CLI 0.73.0: -m/--model, no effort flag, -i/--prompt-interactive for the first prompt,
// --approval-mode permissions (kairosd maps them). No Gemini core agent or QChat (a follow-up task).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LAUNCH_PROFILE_ORDER, LAUNCH_PROFILES, LAUNCH_START, MODEL_CHOICES, PROFILE_CAPS, PROVIDER_PERMISSION_MODES, choiceFlags, effortChoices, fieldLabel, isLaunchProfile, launchOptions, placedLaunchBody, profilePlan, relaunchPlan, validChoices } from "../dist/renderer/launch-options.js";
import { GEMINI_MODEL_CHOICES } from "../dist/renderer/gemini-models.js";
import { launchLabels } from "@kairos/domain/agent-fields";
import { promptArgs } from "@kairos/domain/schedule";

const choices = { model: "", effort: "", includePrompt: true };

test("Gemini stays a launch profile the sheets no longer offer; a launch names Auto and rides -i once", () => {
  assert.deepEqual([...LAUNCH_PROFILE_ORDER], ["codex", "claude", "kimi", "copilot", "antigravity", "openrouter", "opencode", "shell"], "Antigravity takes its place (antigravity-surfaces.test.mjs)");
  assert.ok(isLaunchProfile("gemini"));
  assert.equal(LAUNCH_PROFILES.gemini.label, "Gemini");
  assert.equal(fieldLabel("gemini"), "Gemini binary (absolute path)");
  const plan = profilePlan("gemini", choices, "  Synthetic first prompt ");
  assert.deepEqual(plan, { ok: true, provider: "gemini", options: { argv: ["-m", "auto"], start_args: ["-i", "Synthetic first prompt"] } });
  assert.deepEqual(plan.options.start_args, promptArgs("Synthetic first prompt", "gemini"), "the same argv as the domain's scheduled launches");
  // A prompt that starts with "-" is one --prompt-interactive= word, never read as a flag.
  assert.deepEqual(profilePlan("gemini", choices, "-m pro").options.start_args, ["--prompt-interactive=-m pro"]);
  assert.deepEqual(profilePlan("gemini", { ...choices, includePrompt: false }, "hello").options, { argv: ["-m", "auto"] });
  assert.deepEqual(profilePlan("gemini", choices, "   ").options, { argv: ["-m", "auto"] });
  const body = placedLaunchBody("command", "project", "Synthetic first prompt", plan, { cols: 80, rows: 24 });
  assert.equal(body.provider, "gemini");
  assert.deepEqual(body.provider_options, plan.options);
  // Relaunch keeps the remembered model and never replays the first prompt.
  const relaunch = relaunchPlan({ provider: "gemini", taskId: "t", agentId: "a", runtime: null, field: "", flags: ["-m", "flash"] });
  assert.deepEqual(relaunch.body("command", { cols: 80, rows: 24 }).provider_options, { argv: ["-m", "flash"] });
  assert.equal(launchOptions("gemini", "gemini;bad").ok, false);
  assert.deepEqual(launchOptions("gemini", "").options, { argv: [] });
});

test("Gemini's model menu lists only ids Gemini CLI accepts, starts at Auto, and offers no effort", () => {
  assert.equal(MODEL_CHOICES.gemini, GEMINI_MODEL_CHOICES);
  assert.deepEqual(GEMINI_MODEL_CHOICES.map((c) => c.model), [
    "auto", "pro", "flash", "flash-lite",
    "gemini-3.1-pro-preview", "gemini-3-pro-preview", "gemini-2.5-pro",
    "gemini-3.8-flash", "gemini-3.5-flash", "gemini-3-flash-preview",
    "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
  ]);
  assert.equal(new Set(GEMINI_MODEL_CHOICES.map((c) => c.model)).size, GEMINI_MODEL_CHOICES.length);
  assert.equal(LAUNCH_START.gemini.model, "auto");
  assert.deepEqual(PROFILE_CAPS.gemini.efforts, []);
  for (const { model } of GEMINI_MODEL_CHOICES) assert.deepEqual(effortChoices("gemini", model), [], model);
  // KAI-184: a blank, retired or unknown model launches Auto by name, never the CLI default.
  for (const blank of [{}, { model: "" }, { model: "retired-model" }, { model: "gemini-1.5-pro" }]) {
    assert.deepEqual(choiceFlags("gemini", { ...choices, ...blank }), ["-m", "auto"], JSON.stringify(blank));
  }
  assert.deepEqual(choiceFlags("gemini", { ...choices, model: "gemini-2.5-pro", effort: "high" }), ["-m", "gemini-2.5-pro"], "no effort flag exists");
  assert.equal(validChoices("gemini", { model: "pro", effort: "high" }).effort, "");
  assert.match(PROFILE_CAPS.gemini.note, /not personal Google accounts \(free, AI Pro or Ultra\)/);
});

test("Gemini permissions: the four --approval-mode modes, picked per launch and set in Settings", async () => {
  const { AgentLaunchFields } = await import("../dist/renderer/queue/Sheets.js");
  const { AgentPermissionSettings, PERMISSION_PROVIDER_LABEL } = await import("../dist/renderer/settings/agents-permissions.js");
  const { permissionSetting } = await import("../dist/renderer/api/core-agents.js");
  assert.deepEqual(PROVIDER_PERMISSION_MODES.gemini, ["ask", "acceptEdits", "plan", "bypass"]);
  assert.equal(PERMISSION_PROVIDER_LABEL.gemini, "Gemini");
  for (const permissions of ["ask", "acceptEdits", "plan", "bypass"]) {
    assert.deepEqual(profilePlan("gemini", { ...choices, permissions }, "hello").options, { argv: ["-m", "auto"], permissions, start_args: ["-i", "hello"] });
  }
  // Modes other providers have are refused for Gemini and never sent.
  for (const other of ["auto", "dontAsk", "not-a-mode"]) {
    assert.equal(validChoices("gemini", { permissions: other }).permissions, "", other);
    assert.equal(profilePlan("gemini", { ...choices, permissions: other }, "hello").options.permissions, undefined, other);
  }
  const launch = renderToStaticMarkup(createElement(AgentLaunchFields, { choices: { profile: "gemini", choices: validChoices("gemini", { model: "flash", permissions: "plan" }), choose() {}, setChoices() {} }, permissionDefaults: { gemini: "ask" } }));
  assert.match(launch, /<option value="flash" selected="">Flash \(latest\)<\/option>/);
  assert.match(launch, /<option value="auto">Auto<\/option>/);
  assert.doesNotMatch(launch, /aria-label="Effort"/, "Gemini CLI has no effort flag");
  assert.match(launch, /Plan \(read-only\)/);
  assert.match(launch, /Start the agent with this prompt/);
  const settings = renderToStaticMarkup(createElement(AgentPermissionSettings, { settings: { "permissions.gemini": "acceptEdits" }, disabled: false, change() {} }));
  const select = settings.match(/<select aria-label="Gemini permissions"[^>]*>(.*?)<\/select>/s)?.[1];
  assert.ok(select, "a Gemini row in Settings › Permissions");
  assert.deepEqual([...select.matchAll(/value="([^"]+)"/g)].map((m) => m[1]), ["ask", "acceptEdits", "plan", "bypass"]);
  assert.match(select, /<option value="acceptEdits" selected="">Auto-accept edits<\/option>/);
  assert.equal(permissionSetting({}, "gemini"), "ask");
  assert.equal(permissionSetting({ "permissions.gemini": "dontAsk" }, "gemini"), "ask");
  assert.equal(permissionSetting({ "permissions.gemini": "bypass" }, "gemini"), "bypass");
});

test("Gemini agents read as Gemini in labels, glyphs, analytics and the canvas column", async () => {
  const { ProviderGlyph } = await import("../dist/renderer/queue/icons.js");
  const { agentLabelParts, cliLabel } = await import("../dist/renderer/queue/agent-labels.js");
  const { providerTitle, providerSlot } = await import("../dist/renderer/settings/analytics/model.js");
  const { providerOfAgentName } = await import("../dist/renderer/canvas/AgentColumn.js");
  assert.deepEqual(launchLabels("gemini", { argv: ["-m", "gemini-2.5-pro"], start_args: ["-i", "-m secret"] }), { cli: "gemini", model: "gemini-2.5-pro", effort: null });
  assert.deepEqual(agentLabelParts({ provider: "gemini", cli: "gemini", model: "auto", effort: null }), ["Gemini", "Auto"]);
  assert.deepEqual(agentLabelParts({ provider: "gemini", cli: "gemini", model: "gemini-2.5-pro", effort: null }), ["Gemini", "Gemini 2.5 Pro"]);
  assert.equal(cliLabel({ provider: "gemini" }), "Gemini");
  const glyph = renderToStaticMarkup(createElement(ProviderGlyph, { provider: "gemini" }));
  assert.match(glyph, /aria-label="Gemini"/);
  assert.notEqual(glyph, renderToStaticMarkup(createElement(ProviderGlyph, { provider: "kimi" })).replace('aria-label="kimi"', 'aria-label="Gemini"'), "its own mark, not the generic one");
  assert.equal(providerTitle("gemini"), "Gemini");
  const slots = ["claude", "codex", "kimi", "copilot", "gemini"].map(providerSlot);
  assert.equal(new Set(slots).size, slots.length, "a colour of its own in the analytics charts");
  assert.equal(providerOfAgentName("Gemini CLI"), "gemini");
  assert.equal(providerOfAgentName("Claude Code"), "claude");
});

test("Gemini stays out of the core agents and QChat (a follow-up task)", async () => {
  const { CoreProviderPicker } = await import("../dist/renderer/settings/harness-core-models.js");
  const picker = renderToStaticMarkup(createElement(CoreProviderPicker, { title: "Run extraction on", value: "claude", disabled: false, onChange() {} }));
  assert.doesNotMatch(picker, /gemini/i);
});
