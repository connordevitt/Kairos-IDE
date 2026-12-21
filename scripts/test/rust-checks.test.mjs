// KAI-290: the Rust format and lint commands.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { commands, MANIFESTS } from "../rust-checks.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const lintTable = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8").split("[lints.rust]")[1];

test("formatting covers every Cargo workspace in the repository", () => {
  const locks = execFileSync("git", ["ls-files", "Cargo.lock", "**/Cargo.lock"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.deepEqual(locks.map((path) => path.replace(/lock$/, "toml")).sort(), Object.values(MANIFESTS).sort());
  for (const args of commands("fmt")) assert.equal(args.at(-1), "--check");
  for (const args of commands("fmt", [], { fix: true })) assert.ok(!args.includes("--check"));
});

test("clippy denies warnings for both shipped crates, tests included", () => {
  assert.equal(commands("clippy").length, 2);
  for (const args of commands("clippy")) {
    assert.ok(args.includes("--all-targets") && args.includes("--locked"));
    assert.deepEqual(args.slice(-3), ["--", "-D", "warnings"]);
  }
  assert.equal(commands("clippy", ["pty"]).length, 1);
  assert.throws(() => commands("clippy", ["nope"]), /unknown crate nope/);
  assert.throws(() => commands("build"), /usage/);
});

test("both shipped crates carry the same lint table", () => {
  const pty = lintTable("services/kairos-pty/rust/Cargo.toml");
  assert.ok(pty?.includes('unwrap_used = "warn"'));
  assert.equal(lintTable("apps/desktop/src-tauri/Cargo.toml"), pty);
});
