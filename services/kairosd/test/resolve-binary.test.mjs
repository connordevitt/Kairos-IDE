// KAI-099: kairosd finds the installed provider CLI when a launch names no binary.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LINUX_CLI_INSTALL } from "@kairos/domain/cli-install";
import { THIS_HOST } from "@kairos/domain/host";
import { installHint, providerBinary, resolveBinary, resolveGenericArgv } from "../dist/launch/resolve-binary.js";

const tool = (dir, name) => { mkdirSync(dir, { recursive: true }); const p = join(dir, name); writeFileSync(p, "#!/bin/sh\n"); chmodSync(p, 0o755); return p; };
const noShell = () => null;
const HERE = `this ${THIS_HOST}`;

test("resolveBinary: ~/.local/bin, then ~/.kimi-code/bin for kimi, then PATH; never a non-executable", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: join(home, "p") };
    assert.equal(resolveBinary("claude", env, noShell, []), null);
    const onPath = tool(join(home, "p"), "claude");
    assert.equal(resolveBinary("claude", env, noShell, []), onPath);
    const local = tool(join(home, ".local", "bin"), "claude");
    assert.equal(resolveBinary("claude", env, noShell, []), local, ".local/bin comes first");
    const kimi = tool(join(home, ".kimi-code", "bin"), "kimi");
    assert.equal(resolveBinary("kimi", env, noShell, []), kimi);
    writeFileSync(join(home, "p", "codex"), "x");
    assert.equal(resolveBinary("codex", env, noShell, []), null, "a file without the executable bit is skipped");
    const viaShell = tool(join(home, "elsewhere"), "codex");
    assert.equal(resolveBinary("codex", env, () => viaShell, []), viaShell, "the login shell's command table is the fallback");
    assert.equal(resolveBinary("codex", env, () => "alias codex='codex --yolo'", []), null, "an alias never answers");
    assert.equal(resolveBinary("../x", env, noShell, []), null);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("providerBinary: an explicit absolute binary wins; a missing CLI refuses with an install hint", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: "" };
    assert.equal(providerBinary("codex", "/abs/codex", env, noShell), "/abs/codex");
    assert.throws(() => providerBinary("codex", "codex", env, noShell), /absolute/);
    // /opt/homebrew/bin and /usr/local/bin are always searched, so a missing CLI needs a name no Mac has.
    assert.throws(() => providerBinary("kairos-absent-cli", undefined, env, noShell), new RegExp(`kairos-absent-cli is not installed on ${HERE}`));
    const codex = tool(join(home, ".local", "bin"), "codex");
    assert.equal(providerBinary("codex", undefined, env, noShell, []), codex, "~/.local/bin wins over system folders");
    symlinkSync(codex, join(home, ".local", "bin", "kimi"));
    assert.equal(providerBinary("kimi", "", env, noShell), join(home, ".local", "bin", "kimi"), "a symlink to an executable resolves");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a missing CLI's hint: Linux names the vendor's installer, Mac and Windows keep their texts (KAI-240)", () => {
  const sentence = {
    copilot: (how) => `Install GitHub Copilot CLI${how} and run copilot login once in a terminal, then launch again.`,
    codex: (how) => `Install the Codex CLI${how} and run codex login once in a terminal, then launch again.`,
    kimi: (how) => `Install Kimi Code${how} and run kimi login once in a terminal, then launch again.`,
    claude: (how) => `Install Claude Code${how} and run claude once in a terminal to sign in, then launch again.`,
    antigravity: (how) => `Install Antigravity CLI${how}, sign in to Antigravity from Kairos's walkthrough, then launch again.`,
  };
  assert.deepEqual(Object.keys(sentence).sort(), Object.keys(LINUX_CLI_INSTALL).sort());
  for (const [provider, text] of Object.entries(sentence)) {
    assert.equal(installHint(provider, "linux"), text(` (${LINUX_CLI_INSTALL[provider]})`));
    const elsewhere = text(provider === "antigravity" ? " (brew install --cask antigravity-cli)" : "");
    for (const platform of ["darwin", "win32"]) assert.equal(installHint(provider, platform), elsewhere, `${provider} on ${platform}`);
  }
  for (const platform of ["darwin", "win32", "linux"]) assert.match(installHint("gemini", platform), /npm install -g @google\/gemini-cli/);
  assert.equal(installHint("kairos-absent-cli", "linux"), undefined, "a program Kairos does not know keeps the general hint");
});

test("resolveGenericArgv: a bare first word gets its absolute path; paths and the rest stay as typed", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-"));
  try {
    const env = { HOME: home, PATH: "" };
    const claude = tool(join(home, ".local", "bin"), "claude");
    assert.deepEqual(resolveGenericArgv(["claude", "--model", "opus", "fix it"], env, noShell), [claude, "--model", "opus", "fix it"]);
    assert.deepEqual(resolveGenericArgv(["/bin/zsh", "-l"], env, noShell), ["/bin/zsh", "-l"]);
    assert.throws(() => resolveGenericArgv(["nothere"], env, noShell, []), new RegExp(`nothere is not installed on ${HERE}`));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("Windows: name.exe, then npm's name.cmd, never the sh shim; Path and APPDATA in any case (KAI-240)", () => {
  const home = mkdtempSync(join(tmpdir(), "kres-win-"));
  try {
    const env = { USERPROFILE: home, Path: join(home, "p"), AppData: join(home, "roaming") };
    const find = (name) => resolveBinary(name, env, noShell, [], "win32");
    tool(join(home, "p"), "codex");
    assert.equal(find("codex"), null, "the file without an extension is for sh");
    const onPath = tool(join(home, "p"), "codex.cmd");
    assert.equal(find("codex"), onPath);
    assert.equal(find("codex.cmd"), onPath);
    const npm = tool(join(home, "roaming", "npm"), "codex.cmd");
    assert.equal(find("codex"), npm);
    const native = tool(join(home, "roaming", "npm"), "codex.exe");
    assert.equal(find("codex"), native);
    assert.equal(resolveBinary("codex", env, noShell, [], "linux"), null, "another system does not read Path");
  } finally { rmSync(home, { recursive: true, force: true }); }
});
