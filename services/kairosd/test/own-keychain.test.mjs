// KAI-191 (M21 section 6.2): the Keychain Kairos makes on a Mac nobody is logged in to. A stand-in for
// /usr/bin/security keeps the items in a file, so no real Keychain is read or made.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadHostKey } from "../dist/sync/host-key.js";
import { OwnKeychain } from "../dist/sync/own-keychain.js";
import { fakeSecurity } from "./node-link-helpers.mjs";

const HOST = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f70b002";
const PASSWORD = "p".repeat(43);

test("the key is locked until the password comes, survives a restart, and never reaches an argument or an error", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kai191 keychain "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { bin, log } = fakeSecurity(dir);
  const path = join(dir, "keys", "kairos.keychain-db");

  const first = new OwnKeychain(path, bin);
  await assert.rejects(loadHostKey(HOST, first), /locked until/, "locked is not the same as no key");
  await assert.rejects(first.unlock("short"), /32 to 128/);
  assert.equal(existsSync(path), false);
  await first.unlock(PASSWORD);
  const key = await loadHostKey(HOST, first);

  const second = new OwnKeychain(path, bin);
  await assert.rejects(second.get(HOST), /locked until/, "a new process starts locked");
  await assert.rejects(second.unlock("x".repeat(43)), (error) => /wrong password/.test(error.message) && !error.message.includes("xxxx"));
  assert.equal(second.unlocked, false);
  await second.unlock(PASSWORD);
  assert.equal((await loadHostKey(HOST, second)).thumbprint(), key.thumbprint(), "the same key after a restart");

  const argv = readFileSync(log, "utf8");
  assert.equal(argv.includes(PASSWORD), false);
  assert.equal(argv.includes(await second.get(HOST)), false);
  assert.throws(() => new OwnKeychain('/a"b/k', bin), /cannot take/);
});
