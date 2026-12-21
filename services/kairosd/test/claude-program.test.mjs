// KAI-103 on Windows: the Claude profile's prompt hook rides launches of Claude Code. On Windows the
// resolved program is claude.exe (or npm's claude.cmd), so a check for the bare name never matched
// there and typed prompts never reached the core agents.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isClaudeProgram } from "../dist/launch/runtime.js";

test("Claude Code is recognised by its program name on each platform", () => {
  assert.equal(isClaudeProgram("/Users/a/.local/bin/claude", "darwin"), true);
  assert.equal(isClaudeProgram("/Users/a/.local/bin/claude.exe", "darwin"), false);
  assert.equal(isClaudeProgram("/usr/bin/claudette", "linux"), false);
  assert.equal(isClaudeProgram("C:\\Users\\a\\.local\\bin\\claude.exe", "win32"), true);
  assert.equal(isClaudeProgram("C:\\Users\\a\\AppData\\Roaming\\npm\\claude.cmd", "win32"), true);
  assert.equal(isClaudeProgram("C:\\Users\\a\\.local\\bin\\Claude.EXE", "win32"), true);
  assert.equal(isClaudeProgram("C:\\tools\\claude-helper.exe", "win32"), false);
  assert.equal(isClaudeProgram("C:\\tools\\claude.bat", "win32"), false);
});
