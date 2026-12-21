import assert from "node:assert/strict";
import { test } from "node:test";
import { locateGit, windowsGitCandidates } from "../dist/index.js";

const only = (...paths) => (path) => paths.includes(path);

test("macOS always uses /usr/bin/git, whatever the environment says", () => {
  assert.equal(locateGit({ platform: "darwin", env: { PATH: "/opt/bin", KAIROS_GIT: "/x/git" }, isFile: () => true }), "/usr/bin/git");
});

test("Linux prefers KAIROS_GIT, then /usr/bin/git, then an absolute PATH entry", () => {
  assert.equal(locateGit({ platform: "linux", env: { KAIROS_GIT: "/x/git" }, isFile: () => false }), "/x/git");
  assert.equal(locateGit({ platform: "linux", env: { PATH: "/opt/bin" }, isFile: () => true }), "/usr/bin/git");
  assert.equal(locateGit({ platform: "linux", env: { PATH: "bin:/opt/bin" }, isFile: only("bin/git", "/opt/bin/git") }), "/opt/bin/git");
  assert.equal(locateGit({ platform: "linux", env: {}, isFile: () => false }), "/usr/bin/git");
});

test("Windows searches PATH, then Git for Windows's own folders", () => {
  const env = { Path: String.raw`C:\Windows;"D:\Tools\Git\cmd";.\bin;C:repo`, ProgramFiles: String.raw`C:\Program Files`, LOCALAPPDATA: String.raw`C:\Users\u\AppData\Local` };
  assert.deepEqual(windowsGitCandidates(env), [
    String.raw`C:\Windows\git.exe`, String.raw`D:\Tools\Git\cmd\git.exe`,
    String.raw`C:\Program Files\Git\cmd\git.exe`, String.raw`C:\Users\u\AppData\Local\Programs\Git\cmd\git.exe`,
  ]);
  assert.equal(locateGit({ platform: "win32", env, isFile: () => true }), String.raw`C:\Windows\git.exe`);
  assert.equal(locateGit({ platform: "win32", env, isFile: only(String.raw`C:\Users\u\AppData\Local\Programs\Git\cmd\git.exe`) }), String.raw`C:\Users\u\AppData\Local\Programs\Git\cmd\git.exe`);
  assert.equal(locateGit({ platform: "win32", env: { ...env, kairos_git: String.raw`E:\g.exe` }, isFile: () => true }), String.raw`E:\g.exe`);
  assert.equal(locateGit({ platform: "win32", env: {}, isFile: () => false }), String.raw`C:\Program Files\Git\cmd\git.exe`);
});

test("a Mac without Apple's developer tools names its own Git by absolute path", () => {
  assert.equal(locateGit({ platform: "darwin", env: { KAIROS_MACOS_GIT: "/opt/kairos/git/bin/git" } }), "/opt/kairos/git/bin/git");
  assert.equal(locateGit({ platform: "darwin", env: { KAIROS_MACOS_GIT: "git/bin/git" } }), "/usr/bin/git");
  assert.equal(locateGit({ platform: "linux", env: { KAIROS_MACOS_GIT: "/x/git" }, isFile: () => false }), "/usr/bin/git");
});
