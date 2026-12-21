// KAI-191 (M12 section 13): files to and from a node as one compressed tar stream, with a local shell
// standing in for ssh: names no shell may misread, the work folder, excludes, progress, and failures.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pullFromNode, pushToNode } from "@kairos/remote";
import { fakeNode, needs } from "./node-helpers.mjs";

const NAMES = ["-dash", "@at", "it's", "$(touch PWNED)", "two words", "~tilde"];

function localTree(t) {
  const dir = mkdtempSync(join(tmpdir(), "kairos-push-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const src = join(dir, "my src");
  mkdirSync(join(src, "node_modules"), { recursive: true });
  for (const name of NAMES) writeFileSync(join(src, name), name);
  writeFileSync(join(src, "node_modules", "big"), "x".repeat(100_000));
  writeFileSync(join(dir, "-top"), "top");
  return { dir, src };
}

for (const shell of ["/bin/sh", "/bin/zsh"]) {
  test(`${shell}: push into the work folder and pull back, with hostile names, an exclude and progress`, needs(shell), async (t) => {
    const node = fakeNode(t, { shell });
    const { dir, src } = localTree(t);
    const sizes = [];
    const progress = [];
    const folder = await pushToNode(node.node, {}, [src, join(dir, "-top")], { spawn: node.spawn, home: node.home, dir: "w1", exclude: ["node_modules"], onSize: (s) => sizes.push(s), onProgress: (p) => progress.push(p) });
    const work = join(node.home, ".kairos-node", "work", "w1");
    assert.equal(folder, work);
    assert.deepEqual(readdirSync(join(work, "my src")).sort(), [...NAMES].sort());
    assert.equal(readFileSync(join(work, "-top"), "utf8"), "top");
    assert.equal(readdirSync(work).includes("PWNED"), false);
    assert.equal(sizes.length, 1);
    assert.ok(sizes[0].compressed > 0 && sizes[0].compressed < 20_000, JSON.stringify(sizes));
    assert.deepEqual(progress.at(-1), { done: sizes[0].compressed, total: sizes[0].compressed });
    // A relative --to is inside the work folder; ~ is the node's home.
    await pushToNode(node.node, {}, [join(dir, "-top")], { spawn: node.spawn, home: node.home, dir: "w1", to: "sub dir/deeper" });
    assert.equal(readFileSync(join(work, "sub dir", "deeper", "-top"), "utf8"), "top");
    await pushToNode(node.node, {}, [join(dir, "-top")], { spawn: node.spawn, home: node.home, dir: "w1", to: "~/inbox" });
    assert.equal(readFileSync(join(node.home, "inbox", "-top"), "utf8"), "top");

    const back = join(dir, "back");
    const seen = [];
    await pullFromNode(node.node, {}, ["my src", "-top", `${work}/sub dir/`], back, { spawn: node.spawn, home: node.home, dir: "w1", onProgress: (p) => seen.push(p) });
    assert.deepEqual(readdirSync(join(back, "my src")).sort(), [...NAMES].sort());
    assert.equal(readFileSync(join(back, "my src", "it's"), "utf8"), "it's");
    assert.equal(readFileSync(join(back, "sub dir", "deeper", "-top"), "utf8"), "top");
    assert.ok(seen.at(-1).total > 0);
  });
}

test("copy failures: a missing path there, a missing file here, a node that does not answer, a bad folder name", async (t) => {
  const node = fakeNode(t);
  const { dir } = localTree(t);
  const at = { spawn: node.spawn, home: node.home, dir: "w1" };
  await assert.rejects(pullFromNode(node.node, {}, ["nothing here"], join(dir, "back"), at), /there is no .*nothing here on the node/);
  assert.equal(existsSync(join(node.home, ".kairos-node")), false, "a pull leaves nothing behind on the node");
  await assert.rejects(pullFromNode(node.node, {}, [".."], join(dir, "back"), at), /cannot copy/);
  await assert.rejects(pushToNode(node.node, {}, [join(dir, "absent")], at), /could not be packed/);
  await assert.rejects(pushToNode(node.node, {}, [join(dir, "-top")], { ...at, dir: "../up" }), TypeError);
  await assert.rejects(pushToNode(node.node, { queue: join(node.dir, "no queue") }, [join(dir, "-top")], at), /no job folder/);
  writeFileSync(node.down, "");
  await assert.rejects(pushToNode(node.node, {}, [join(dir, "-top")], at), (e) => e.kind === "unreachable");
  await assert.rejects(pullFromNode(node.node, {}, ["x"], join(dir, "back"), at), (e) => e.kind === "unreachable");
});
