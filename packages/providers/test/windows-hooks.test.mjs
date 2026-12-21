// Kairos's hooks on Windows. Each agent runs a hook command in its own shell there: Codex in Windows
// PowerShell, Claude Code in Git Bash, Antigravity in cmd.exe (found on Windows 11 with codex-cli
// 0.177.4, Claude Code and agy, 2026-12-18). Codex also keys its trust entries by a Windows path, and
// M3 reads access lists instead of mode bits. The pure tests run everywhere; the ones that start a real
// shell or read real access lists run on Windows only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  ADMINISTRATORS_SID,
  SYSTEM_SID,
  accessProblems,
  claudePromptHookSettings,
  cmdHookProblem,
  cmdPlainWord,
  codexHookCommand,
  codexHookHash,
  codexHookShell,
  powershellQuote,
  readWindowsAccess,
  renderCodexHookTable,
  trustKey,
} from "@kairos/providers";

const windows = process.platform === "win32";
const USER = "S-1-5-21-1-2-3-1001";
const client = { node: "C:\\Users\\a\\AppData\\Local\\Kairos\\runtime\\node\\bin\\node.exe", script: "C:\\Users\\a\\AppData\\Local\\Kairos\\hooks\\codex\\ab\\codex-hook-client.mjs", socket: "\\\\.\\pipe\\kairos-ksp-0123" };
const SESSION = "01a28643-f7af-7258-b6db-0cba7a806ba8";

test("Codex keys session-flag trust by C:\\<session-flags>\\config.toml on Windows, as hooks/list shows", () => {
  assert.equal(trustKey("Stop", "win32"), "C:\\<session-flags>\\config.toml:stop:0:0");
  assert.equal(trustKey("Stop", "darwin"), "/<session-flags>/config.toml:stop:0:0");
  const table = renderCodexHookTable([{ event: "Stop", command: "x", timeout: 2 }], "a".repeat(64), "win32");
  assert.ok(table.includes(`state={"C:\\\\<session-flags>\\\\config.toml:stop:0:0"={trusted_hash=`), table);
  // The hash covers only the event and the handler, so it is the same on every platform.
  assert.ok(table.includes(codexHookHash("Stop", { type: "command", command: "x", timeout: 2 })));
});

test("Codex's hook command on Windows is a PowerShell call: & and single quotes, the token quoted too", () => {
  assert.equal(codexHookShell("win32"), "powershell");
  assert.equal(codexHookShell("darwin"), "posix");
  assert.equal(
    codexHookCommand(client, SESSION, 3, "powershell"),
    `& 'C:\\Users\\a\\AppData\\Local\\Kairos\\runtime\\node\\bin\\node.exe' 'C:\\Users\\a\\AppData\\Local\\Kairos\\hooks\\codex\\ab\\codex-hook-client.mjs' --socket '\\\\.\\pipe\\kairos-ksp-0123' --token '\${KAIROS_HOOK_TOKEN}' --session '${SESSION}' --epoch 3`,
  );
  assert.equal(powershellQuote("it's"), "'it''s'");
  // PowerShell also ends a single-quoted string at a curly quote.
  assert.equal(powershellQuote("O\u2019Neil"), "'O\u2019\u2019Neil'");
  // The POSIX form is unchanged.
  assert.ok(codexHookCommand(client, SESSION, 3).startsWith("'C:\\Users"));
});

test("Antigravity's status line on Windows is plain words, and a path cmd.exe would misread turns it off", () => {
  assert.equal(
    codexHookCommand(client, SESSION, 1, "cmd"),
    `${client.node} ${client.script} --socket ${client.socket} --token \${KAIROS_HOOK_TOKEN} --session ${SESSION} --epoch 1`,
  );
  assert.equal(cmdHookProblem(client, SESSION), null);
  for (const word of ["C:\\Program Files\\nodejs\\node.exe", "C:\\a%PATH%b", "C:\\a&b", 'C:\\a"b', "C:\\a^b", "C:\\a(1)", "C:\\a,b"]) {
    assert.equal(cmdPlainWord(word), false, word);
    assert.match(cmdHookProblem({ ...client, node: word }, SESSION), /cannot quote it on Windows/);
  }
  assert.equal(cmdPlainWord("C:\\Users\\Åsa\\x-1_2.mjs"), true);
});

test("Claude's prompt hook uses the exec form on Windows: Git Bash would rewrite the pipe name", () => {
  const win = JSON.parse(claudePromptHookSettings(client, SESSION, 2, "win32"));
  assert.deepEqual(win.hooks.UserPromptSubmit[0].hooks[0], {
    type: "command",
    command: client.node,
    args: [client.script, "--socket", client.socket, "--token", "${KAIROS_HOOK_TOKEN}", "--session", SESSION, "--epoch", "2"],
    timeout: 2,
  });
  const mac = JSON.parse(claudePromptHookSettings(client, SESSION, 2, "darwin"));
  assert.equal(mac.hooks.UserPromptSubmit[0].hooks[0].args, undefined);
});

test("M3 on Windows: only this user, the system and administrators may change the hook client", () => {
  const rule = (sid, rights, extra = {}) => ({ sid, allow: true, rights, inheritOnly: false, ...extra });
  const owned = (rules, owner = USER) => ({ owner, rules });
  // A Kairos folder under the user's profile: full control for the user, system, administrators.
  assert.deepEqual(accessProblems("C:\\k", owned([rule(USER, 0x1f01ff), rule(SYSTEM_SID, 0x1f01ff), rule(ADMINISTRATORS_SID, 0x1f01ff)]), true, USER), []);
  // Read and execute for Users; deny rules and inherit-only rules do not count.
  assert.deepEqual(accessProblems("C:\\k", owned([rule("S-1-5-32-545", 0x1200a9), rule("S-1-1-0", 0x1f01ff, { allow: false }), rule("S-1-1-0", 0x10000000, { inheritOnly: true })]), true, USER), []);
  // C:\ lets Authenticated Users add a subfolder (0x4), which cannot replace anything.
  assert.deepEqual(accessProblems("C:\\", owned([rule("S-1-5-11", 0x4)], "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"), true, USER), []);
  // ...but adding a file to a folder lets a DLL sit beside node.exe.
  assert.deepEqual(accessProblems("C:\\k", owned([rule("S-1-5-11", 0x2)]), true, USER), ["C:\\k can be changed by S-1-5-11 (access 0x2)"]);
  // On a file, appending is a change.
  assert.deepEqual(accessProblems("C:\\k\\a.mjs", owned([rule("S-1-1-0", 0x4)]), false, USER), ["C:\\k\\a.mjs can be changed by S-1-1-0 (access 0x4)"]);
  // GENERIC_WRITE, read back as a negative int and made unsigned.
  assert.deepEqual(accessProblems("C:\\k", owned([rule("S-1-1-0", 0x40000000)]), true, USER), ["C:\\k can be changed by S-1-1-0 (access 0x40000000)"]);
  assert.deepEqual(accessProblems("C:\\k", owned([], "S-1-5-21-9-9-9-1002"), true, USER), ["C:\\k belongs to S-1-5-21-9-9-9-1002, not this user, the system or administrators"]);
  assert.deepEqual(accessProblems("C:\\k", undefined, true, USER), ["the access list of C:\\k could not be read"]);
});

test("Windows: the PowerShell form runs as Codex runs it, and passes every argument and stdin through", { skip: !windows }, () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-ps-it's "));
  try {
    const script = join(dir, "argv.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => writeFileSync(${JSON.stringify(join(dir, "out.json"))}, JSON.stringify({ argv: process.argv.slice(2), stdin: s })));`);
    const command = codexHookCommand({ node: process.execPath, script, socket: client.socket }, SESSION, 7, "powershell").split("${KAIROS_HOOK_TOKEN}").join("0".repeat(63) + "1");
    // What codex-cli 0.177.4 runs (seen in the hook's own process command line).
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const run = spawnSync(powershell, ["-NoProfile", "-Command", command], { input: '{"hook_event_name":"Stop"}', encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const out = JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));
    assert.deepEqual(out.argv, ["--socket", client.socket, "--token", "0".repeat(63) + "1", "--session", SESSION, "--epoch", "7"]);
    assert.equal(out.stdin, '{"hook_event_name":"Stop"}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows: the cmd form runs as agy runs it, cmd /c with Go's quoting", { skip: !windows }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-cmd-"));
  try {
    const script = join(dir, "argv.mjs");
    writeFileSync(script, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(dir, "out.json"))}, JSON.stringify(process.argv.slice(2)));`);
    const paths = { node: process.execPath, script, socket: client.socket };
    if (cmdHookProblem(paths, SESSION) !== null) return t.skip("this Node sits under a path cmd.exe cannot take unquoted");
    const command = codexHookCommand(paths, SESSION, 1, "cmd").split("${KAIROS_HOOK_TOKEN}").join("f".repeat(64));
    // Node quotes the one argument the way Go does: in double quotes, as it holds spaces.
    const run = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/c", command], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "out.json"), "utf8")), ["--socket", client.socket, "--token", "f".repeat(64), "--session", SESSION, "--epoch", "1"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows: a real folder that Everyone may write to fails M3; the same folder made private passes", { skip: !windows }, () => {
  const dir = mkdtempSync(join(tmpdir(), "kairos-acl-"));
  try {
    const icacls = (...args) => assert.equal(spawnSync("icacls", [dir, ...args], { encoding: "utf8" }).status, 0);
    // Only this user, as Kairos's own folders are. A temp folder can carry more: Codex's Windows
    // sandbox, for one, lets its sandbox users change %TEMP%. So the list is replaced whole.
    const set = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
      "$acl = New-Object System.Security.AccessControl.DirectorySecurity",
      "$acl.SetAccessRuleProtection($true, $false)",
      "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User",
      "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))",
      "Set-Acl -LiteralPath $env:KAIROS_TEST_DIR -AclObject $acl",
    ].join("; ")], { encoding: "utf8", env: { ...process.env, KAIROS_TEST_DIR: dir } });
    assert.equal(set.status, 0, set.stderr);
    let facts = readWindowsAccess([dir]);
    assert.deepEqual(accessProblems(dir, facts.access[dir], true, facts.user), []);
    icacls("/grant", "*S-1-1-0:(OI)(CI)M");
    facts = readWindowsAccess([dir]);
    const problems = accessProblems(dir, facts.access[dir], true, facts.user);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /can be changed by S-1-1-0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows: access lists are read for folders named in any script, one or many at a time", { skip: !windows }, () => {
  const base = mkdtempSync(join(tmpdir(), "kairos-names-"));
  try {
    // Windows PowerShell reads standard input in the console's code page: these names once came back missing.
    const dirs = ["Åsa Öberg", "José", "Дмитрий", "山田"].map((name) => join(base, name));
    for (const dir of dirs) mkdirSync(dir);
    const facts = readWindowsAccess(dirs);
    for (const dir of dirs) assert.equal(facts.access[dir]?.owner, facts.user, dir);
    // One path alone: Windows PowerShell treats a one-item array differently.
    assert.equal(Object.keys(readWindowsAccess([dirs[3]]).access).length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
