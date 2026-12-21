// The Linux package's settings (KAI-240). Building and unpacking a real .deb needs Linux.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildManifest, standardModes } from "../scripts/assemble-daemon-payload.mjs";
import { APPIMAGE_TOOLS, assertOnlyPinnedTools, SANDBOX_OFF } from "../scripts/package-appimage.mjs";
import { CLI_WRAPPER, debianVersion, DEB_DEPENDS, dependencyNames, linuxBuildConfig, packageLinux } from "../scripts/package-linux.mjs";

test("the .deb carries the service payload, its dependencies and the CLI", () => {
  const { version, bundle } = linuxBuildConfig({ version: "1.2.3", cliWrapper: "/tmp/kairos" });
  assert.equal(version, "1.2.3");
  assert.deepEqual(bundle.targets, ["deb"]);
  assert.deepEqual(bundle.resources, { "../build/daemon/": "daemon/" });
  assert.deepEqual(bundle.linux.deb.files, { "/usr/bin/kairos": "/tmp/kairos" });
  for (const name of ["libwebkit2gtk-4.1-0", "libstdc++6", "git"]) assert.ok(bundle.linux.deb.depends.includes(name), name);
  assert.match(CLI_WRAPPER, /^#!\/bin\/sh\n[\s\S]*\/usr\/lib\/Kairos\/daemon\/bin\/kairos "\$@"\n$/);
});

test("dependency names read back without versions or alternatives", () => {
  assert.deepEqual(dependencyNames("libc6 (>= 2.39), git, a | b"), ["libc6", "git", "a"]);
  assert.equal(new Set(dependencyNames(DEB_DEPENDS.join(", "))).size, DEB_DEPENDS.length);
});

test("dpkg sorts a pre-release before its release (KAI-290)", () => {
  assert.equal(debianVersion("0.1.0"), "0.1.0");
  assert.equal(debianVersion("0.1.0-dev.323"), "0.1.0~dev.323");
  assert.equal(debianVersion("0.1.0-rc.1.dev.2"), "0.1.0~rc.1.dev.2");
});

test("the AppImage is built only with tools pinned by hash (KAI-290)", (t) => {
  for (const [name, { url, sha256 }] of Object.entries(APPIMAGE_TOOLS)) {
    assert.match(sha256, /^[0-9a-f]{64}$/, name);
    assert.doesNotMatch(url, /continuous|latest/, name);
  }
  const cache = mkdtempSync(join(tmpdir(), "kairos-tools-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  mkdirSync(join(cache, "tauri"));
  for (const name of [...Object.keys(APPIMAGE_TOOLS), "linuxdeploy-plugin-gtk.sh"]) writeFileSync(join(cache, "tauri", name), "");
  assertOnlyPinnedTools(cache);
  writeFileSync(join(cache, "tauri", "linuxdeploy-abcdef0-x86_64.AppImage"), "");
  assert.throws(() => assertOnlyPinnedTools(cache), /does not pin: linuxdeploy-abcdef0/);
  assert.match("export WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1", SANDBOX_OFF);
});

test("packaging refuses another system", { skip: process.platform === "linux" }, async () => {
  await assert.rejects(packageLinux({ version: "1.2.3", out: "/nonexistent" }), /builds on Linux only/);
});

test("a checkout made under Ubuntu's umask gives the same manifest modes as any other (KAI-240)", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "kairos-modes-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  mkdirSync(join(out, "bin"));
  for (const [name, mode] of [["a.js", 0o664], ["b.js", 0o600], ["bin/run", 0o775], ["bin/own", 0o744], ["c.js", 0o644]]) {
    writeFileSync(join(out, name), name);
    chmodSync(join(out, name), mode);
  }
  standardModes(out);
  const modes = Object.fromEntries((await buildManifest(out, "1.2.3")).files.map((file) => [file.path, file.mode]));
  assert.deepEqual(modes, { "a.js": "100644", "b.js": "100644", "bin/own": "100755", "bin/run": "100755", "c.js": "100644" });
});
