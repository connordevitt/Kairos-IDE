// KAI-242: the provider CLIs' own model lists (models.list). The parsers read the shapes the CLIs answered
// on 2026-12-16; fake CLIs stand in for the real ones, so no provider runs.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as ksp from "@kairos/ksp/ksp";
import { startDaemon } from "../dist/daemon.js";
import { socketPath } from "./helpers.mjs";
import { providerPath } from "../dist/launch/copilot.js";
import { CATALOG_FLOOR_MS, ModelCatalog, ask, catalogSources, parseAntigravityModels, parseClaudeModels, parseCodexModels, parseCopilotModels, parseKimiModels, registerModelCatalog } from "../dist/model-catalog.js";

const codexModel = (slug, display_name, efforts, visibility = "list") => ({ slug, display_name, visibility, supported_reasoning_levels: efforts.map((effort) => ({ effort, description: "" })) });
const CODEX = JSON.stringify({ models: [
  codexModel("gpt-6.3-astra", "GPT-6.3-Astra", ["low", "medium", "persistent"]),
  codexModel("gpt-6.1-terra", "GPT-6.1 Terra", ["low"]),
  codexModel("gpt-reserve", "GPT-Reserve", ["low"], "hide"),
] });
const CLAUDE = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low"] },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportsEffort: true, supportedEffortLevels: ["low", "max"] },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" },
];
const COPILOT = [
  { id: "auto", name: "Auto" },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", supportedReasoningEfforts: ["low", "max"] },
  { id: "blocked", name: "Blocked", policy: { state: "disabled" } },
];
const CLAUDE_OUT = [{ model: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "max"] }, { model: "claude-haiku-4-5", label: "Haiku 4.5", efforts: [] }, { model: "opus", label: "Opus (latest)", efforts: ["low", "max"] }];
const COPILOT_OUT = [{ model: "auto", label: "Auto", efforts: [] }, { model: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "max"] }];

test("Codex: listed models in its order, with their efforts; hidden ones and junk are left out", () => {
  assert.deepEqual(parseCodexModels(CODEX), [
    { model: "gpt-6.3-astra", label: "GPT-6.3 Astra", efforts: ["low", "medium", "persistent"] },
    { model: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["low"] },
  ]);
  for (const junk of ["", "not json", "[]", "{}", '{"models":[null,3,{"slug":5,"visibility":"list"}]}']) assert.deepEqual(parseCodexModels(junk), [], junk);
  assert.deepEqual(parseCodexModels(JSON.stringify({ models: [codexModel("--yolo", "X", []), codexModel("ok", "", ['low" -c x="', "low", "low"])] })),
    [{ model: "ok", label: "ok", efforts: ["low"] }], "a name that reads as a flag, or an effort with a quote, never reaches a command line");
});

test("Claude: full names first without their date, then the aliases; no default row", () => {
  assert.deepEqual(parseClaudeModels(CLAUDE), CLAUDE_OUT);
  assert.deepEqual(parseClaudeModels(undefined), []);
});

test("Copilot drops models the organization disabled; Antigravity joins one line per effort; Kimi reads its tables", () => {
  assert.deepEqual(parseCopilotModels(COPILOT), COPILOT_OUT);
  assert.deepEqual(parseAntigravityModels("Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n"), [
    { model: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["low", "high"] },
    { model: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)", efforts: [] },
  ]);
  assert.deepEqual(parseKimiModels('default_model = "kimi-code/k3"\n\n[models."kimi-code/k3"]\nmodel = "k3"\ncapabilities = [\n  "a"\n]\ndisplay_name = "K3 (Retiring Dec 18)"\nsupport_efforts = [ "low", "high" ]\n\n[models."kimi-code/fast"]\nmodel = "fast"\n[thinking]\neffort = "high"\n'), [
    { model: "kimi-code/k3", label: "K3 (Retiring Dec 18)", efforts: ["low", "high"] },
    { model: "kimi-code/fast", label: "kimi-code/fast", efforts: [] },
  ]);
});

/** A home with fake CLIs on ~/.local/bin; `script` is each one's node source. */
function fakeHome(t, scripts) {
  const home = mkdtempSync(join(tmpdir(), "mc-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const write = (name, source) => { writeFileSync(join(bin, name), `#!${process.execPath}\n${source}`); chmodSync(join(bin, name), 0o755); };
  for (const [name, source] of Object.entries(scripts)) write(name, source);
  return { home, write, env: { HOME: home, PATH: "/usr/bin:/bin", CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" } };
}
const listed = ({ providers }, provider) => providers.find((r) => r.provider === provider);
const NONE = { systemDirs: [] };

test("each CLI is asked its own way, with no prompt, and an unset CLI is left out", async (t) => {
  const { home, env } = fakeHome(t, {
    codex: `if (process.argv.slice(2).join(" ") === "debug models") process.stdout.write(${JSON.stringify(CODEX)});`,
    claude: `if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) process.exit(3);
      process.stdin.once("data", (d) => { const r = JSON.parse(d); console.log(JSON.stringify({ type: "system" }));
        console.log(JSON.stringify({ type: "control_response", response: { request_id: r.request_id, response: { models: ${JSON.stringify(CLAUDE)} } } })); }); setInterval(() => {}, 1000);`,
    copilot: `process.stdin.once("data", (d) => { const r = JSON.parse(String(d).split("\\r\\n\\r\\n")[1]); const frame = (m) => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n"); process.stdout.write(b); };
      frame({ jsonrpc: "2.0", method: "note", params: { text: "é" } }); frame({ jsonrpc: "2.0", id: r.id, result: { models: ${JSON.stringify(COPILOT)} } }); }); setInterval(() => {}, 1000);`,
  });
  mkdirSync(join(home, ".kimi-code"));
  writeFileSync(join(home, ".kimi-code", "config.toml"), '[models."kimi-code/k4"]\ndisplay_name = "K4"\n');
  const rows = await new ModelCatalog(catalogSources({ env, ...NONE })).list();
  assert.deepEqual(rows.providers.map((r) => [r.provider, r.stale]), [["claude", false], ["codex", false], ["kimi", false], ["copilot", false]]);
  assert.deepEqual(listed(rows, "claude").models, CLAUDE_OUT);
  assert.deepEqual(listed(rows, "copilot").models, COPILOT_OUT);
  assert.deepEqual(listed(rows, "kimi").models, [{ model: "kimi-code/k4", label: "K4", efforts: [] }]);
});

test("a CLI update shows its new models on the next read; nothing else asks it again", async (t) => {
  const { write, env } = fakeHome(t, { codex: `console.log(${JSON.stringify(CODEX)})` });
  let now = 1_000_000;
  const catalog = new ModelCatalog(catalogSources({ env, ...NONE }), () => now);
  const codex = async (age) => listed(await catalog.list(age), "codex");
  assert.equal((await codex()).models[0].model, "gpt-6.3-astra");
  write("codex", `console.log(${JSON.stringify(JSON.stringify({ models: [codexModel("gpt-7", "GPT-7", ["low"])] }))}) // updated`);
  assert.deepEqual((await codex()).models.map((m) => m.model), ["gpt-7"], "no time passed: the changed binary alone is enough");
  write("codex", "process.exit(1) // broken update");
  const broken = await codex();
  assert.deepEqual([broken.models[0].model, broken.stale], ["gpt-7", true], "a failed read keeps the last list");
});

test("Codex falls back to the catalog file it keeps; agy is never asked for models signed out", async (t) => {
  const { home, env } = fakeHome(t, { codex: "process.exit(2)", agy: `if (process.argv[2] === "login") process.exit(1); console.log("m\\tM");` });
  mkdirSync(join(home, ".codex"));
  writeFileSync(join(home, ".codex", "models_cache.json"), CODEX);
  const rows = await new ModelCatalog(catalogSources({ env, ...NONE })).list();
  assert.deepEqual(rows.providers.map((r) => [r.provider, r.models.length, r.stale]), [["codex", 2, true]], "the file can be older than the CLI");
  assert.deepEqual(rows.unread, ["antigravity"]);
});

test("KAI-191: on a Mac without a desktop login, agy is asked as in an SSH session, where it reads its sign-in file", async (t) => {
  const { env } = fakeHome(t, { agy: `if (!process.env.SSH_CONNECTION) process.exit(1); if (process.argv[2] === "models") console.log("m\\tM");` });
  const { SSH_CONNECTION: _ssh, ...desktop } = env;
  assert.deepEqual((await new ModelCatalog(catalogSources({ env: desktop, ...NONE })).list()).unread, ["antigravity"]);
  const headless = await new ModelCatalog(catalogSources({ env: { ...desktop, KAIROS_PTY_LAUNCHD_DOMAIN: "user" }, ...NONE })).list();
  assert.deepEqual(headless.providers.map((r) => [r.provider, r.models.length]), [["antigravity", 1]]);
});

test("the floor, the age, concurrent callers, and a reading refreshed behind an answer", async () => {
  let now = 0; let reads = 0; let release = null;
  const source = { provider: "codex", identity: async () => "v1", read: async () => { reads += 1; if (release !== null) await release.wait; return [{ model: `m${reads}`, label: "M", efforts: [] }]; } };
  const catalog = new ModelCatalog([source], () => now);
  const [a, b] = await Promise.all([catalog.list(), catalog.list()]);
  assert.deepEqual([reads, a.providers[0].models[0].model, b.providers[0].models[0].model], [1, "m1", "m1"]);
  await catalog.list(0);
  assert.equal(reads, 1, "within the floor");
  now = CATALOG_FLOOR_MS;
  assert.equal((await catalog.list(0)).providers[0].models[0].model, "m2", "max_age_ms 0 waits for the new reading");
  let open; release = { wait: new Promise((resolve) => { open = resolve; }) };
  now += 60 * 60_000;
  assert.equal((await catalog.list()).providers[0].models[0].model, "m2", "an old reading answers at once");
  open(); await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await catalog.list()).providers[0].models[0].model, "m3");
});

test("ask gives up on a CLI that never answers, and stops it", async (t) => {
  const { home } = fakeHome(t, { hang: `require("fs").writeFileSync(process.env.PIDFILE, String(process.pid)); setInterval(() => {}, 1000);` });
  const pidfile = join(home, "pid");
  assert.equal(await ask(join(home, ".local/bin/hang"), [], { PIDFILE: pidfile }, "x\n", () => null, 1_500), null);
  const pid = Number(readFileSync(pidfile, "utf8"));
  const deadline = Date.now() + 5_000;
  for (;;) {
    try { process.kill(pid, 0); } catch { break; }
    assert.ok(Date.now() < deadline, "the CLI still runs");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(await ask(join(home, "missing"), [], {}, null, () => true), null);
});

test("models.list round-trips through a strict kairosd", { timeout: 90_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kd-"));
  const support = join(dir, "s");
  const catalog = new ModelCatalog([{ provider: "codex", identity: async () => "v1", read: async () => parseCodexModels(CODEX) }]);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testModelCatalog: catalog });
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(async () => { c.close(); daemon.stop(); await daemon.stopped; rmSync(dir, { recursive: true, force: true }); });
  const hello = await c.hello({ token: readFileSync(join(support, "run", "ksp.token"), "utf8"), role: "desktop", capabilities: [] });
  assert.equal(hello.ok, true, JSON.stringify(hello.error));
  const response = await c.request("models.list", {});
  assert.equal(response.ok, true, JSON.stringify(response.error));
  assert.deepEqual(response.body.providers.map((p) => [p.provider, p.models[0].model, p.stale]), [["codex", "gpt-6.3-astra", false]]);
  assert.deepEqual(response.body.unread, []);
  await assert.rejects(c.request("models.list", { max_age_ms: -1 }), /max_age_ms/);
});

test("a CLI that refuses ends its read at once, and no CLI holds back the others", async (t) => {
  const refuse = `process.stdin.once("data", () => { const b = JSON.stringify({ jsonrpc: "2.0", id: 1, error: { message: "Not authenticated" } }); process.stdout.write("Content-Length: " + b.length + "\\r\\n\\r\\n" + b); }); setInterval(() => {}, 1000);`;
  const { env } = fakeHome(t, { codex: `console.log(${JSON.stringify(CODEX)})`, copilot: refuse,
    claude: `process.stdin.once("data", () => console.log(JSON.stringify({ type: "control_response", response: { subtype: "error", error: "no" } }))); setInterval(() => {}, 1000);` });
  const sources = catalogSources({ env, ...NONE });
  for (const name of ["copilot", "claude"]) assert.deepEqual(await sources.find((s) => s.provider === name).read(), [], `${name} answered; waiting for its timeout would answer null`);
  let now = 0; let hung = 0;
  const catalog = new ModelCatalog([{ provider: "copilot", identity: async () => "v1", read: () => { hung += 1; return new Promise(() => {}); } }, sources.find((s) => s.provider === "codex")], () => now, 1_500);
  const first = await catalog.list();
  assert.deepEqual([first.providers.map((p) => p.provider), first.unread], [["codex"], ["copilot"]], "the first read is waited for only so long");
  const failing = new ModelCatalog([{ provider: "copilot", identity: async () => "v1", read: async () => { hung += 1; return hung === 2 ? null : new Promise(() => {}); } }], () => now, 60_000);
  assert.deepEqual((await failing.list()).unread, ["copilot"]);
  now = CATALOG_FLOOR_MS;
  assert.deepEqual((await failing.list()).unread, ["copilot"], "the retry runs behind the answer");
  assert.equal(hung, 3);
});

test("the CLIs get the install folders on PATH, as a launch does, and a Copilot self-update is an update", async (t) => {
  const { home, env } = fakeHome(t, { copilot: "", codex: `console.log(JSON.stringify({ models: [{ slug: "m", display_name: process.env.PATH.slice(0, 70), visibility: "list" }] }))` });
  const sources = catalogSources({ env, ...NONE });
  const path = providerPath(join(home, ".local/bin/codex"), env).split(":");
  assert.deepEqual([path[0], path.includes("/opt/homebrew/bin")], [join(home, ".local/bin"), true], "launchd gives kairosd neither");
  assert.ok((await sources.find((s) => s.provider === "codex").read())[0].label.startsWith(join(home, ".local/bin")));
  const copilot = sources.find((s) => s.provider === "copilot");
  const before = await copilot.identity();
  mkdirSync(join(home, "Library/Caches/copilot/pkg/darwin-arm64/1.0.122"), { recursive: true });
  assert.notEqual(await copilot.identity(), before);
});

test("a paired device cannot set how often the CLIs run", async () => {
  const ages = [];
  let handler;
  registerModelCatalog({ register: (_type, fn) => { handler = fn; } }, { list: async (age) => { ages.push(age); return { providers: [], unread: [] }; } });
  await handler({ role: "remote" }, { max_age_ms: 0 });
  await handler({ role: "desktop" }, { max_age_ms: 0 });
  assert.deepEqual(ages, [undefined, 0]);
});
