// KAI-193 lane L2 (M21 section 6) units: the six-digit join code against the vectors shared with
// L4, ES256 signatures as L1's HostKey makes them, .well-known host parsing, origin URL
// normalization for "Add to this Mac", and the registry's peer-callable rules.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { newNonce, NONCE, peerApprovalMessage, peerTicketMessage, shortAuthString, verifyEs256 } from "../dist/remote/peer/crypto.js";
import { wellKnownHost } from "../dist/remote/peer/discovery.js";
import { GhRepoInstaller } from "../dist/remote/peer/repo-installer.js";
import { PEER_SYNC_TABLES, registerPeerSync } from "../dist/remote/peer/sync-tables.js";
import { execFileSync } from "node:child_process";
import { Gh, Git, GitError, locateGit } from "@kairos/git";
import { installFakeGh } from "../../../packages/git/test/fake-gh.mjs";
import { fakeHostKey } from "./peer-helpers.mjs";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/peer-sas-vectors.json", import.meta.url), "utf8")).vectors;

test("M21-C4 code: the shared vectors give their six-digit codes, and role order matters", () => {
  assert.ok(vectors.length >= 3);
  for (const v of vectors) {
    assert.match(v.code, /^[0-9]{6}$/);
    assert.equal(shortAuthString(v), v.code);
    // Recomputed from the documented formula, independent of the implementation.
    const digest = createHash("sha256").update(`kairos-peer-sas-v1\n${v.joiner_thumbprint}\n${v.member_thumbprint}\n${v.joiner_nonce}\n${v.member_nonce}`).digest();
    assert.equal(String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0"), v.code);
    const swapped = shortAuthString({ joiner_key: v.member_key, member_key: v.joiner_key, joiner_nonce: v.member_nonce, member_nonce: v.joiner_nonce });
    assert.notEqual(swapped, v.code, "a host in the middle that swaps roles shows another code");
    assert.notEqual(shortAuthString({ ...v, member_nonce: newNonce() }), v.code);
  }
  assert.match(newNonce(), NONCE);
});

test("M21 signatures: a HostKey's ES256 verifies only for its key and its exact message", () => {
  const a = fakeHostKey();
  const b = fakeHostKey();
  const message = peerTicketMessage("https://mini.example.ts.net:8443", "host-a", "challenge");
  const signature = a.sign(message);
  assert.equal(verifyEs256(a.publicJwk(), message, signature), true);
  assert.equal(verifyEs256(b.publicJwk(), message, signature), false);
  assert.equal(verifyEs256(a.publicJwk(), peerTicketMessage("https://other.example.ts.net:8443", "host-a", "challenge"), signature), false, "bound to the gateway origin");
  assert.equal(verifyEs256(a.publicJwk(), message, "not-a-signature"), false);
  const fields = { peer_set_id: "s", host_id: "h", key_thumbprint: b.thumbprint(), github_user_id: 7, approved_by: "a", approved_at: "2026-12-11T00:00:00.000Z" };
  assert.equal(verifyEs256(a.publicJwk(), peerApprovalMessage({ ...fields, label: "ignored" }), a.sign(peerApprovalMessage(fields))), true);
});

test("M21 discovery: .well-known host fields parse only from a Kairos answer with sync on", () => {
  const host = { host_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708100", label: "Mac Mini", github_user_id: 42, sync_protocol: 1, peer_set_id: "set" };
  assert.deepEqual(wellKnownHost({ service: "kairos", environment_id: "e", protocol: { major: 1, minor: 0 }, host }), host);
  assert.equal(wellKnownHost({ service: "kairos", environment_id: "e", protocol: { major: 1, minor: 0 } }), null, "sync off: no host fields");
  assert.equal(wellKnownHost({ service: "other", host }), null);
  assert.deepEqual(wellKnownHost({ service: "kairos", host: { ...host, github_user_id: null, peer_set_id: null } }), { ...host, github_user_id: null, peer_set_id: null });
  assert.equal(wellKnownHost({ service: "kairos", host: { ...host, host_id: 3 } }), null);
});

test("M21 section 9 RepoInstaller: reuse a matching clone, keep a free source path under home, else ~/Documents/Github/<repo>", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "kairos-peer-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "code", "taken"), { recursive: true });
  writeFileSync(join(home, "code", "taken", "file"), "x");
  const added = [];
  // A real local repository stands in for GitHub; the fake gh clones it and never reaches GitHub.
  const upstream = join(home, "upstream-free");
  execFileSync("git", ["init", "--quiet", "-b", "main", upstream]);
  execFileSync("git", ["-C", upstream, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "first"]);
  const fake = installFakeGh(home, { auth: true, prs: [], user: { login: "fixture", id: 42 }, repos: { "me/free": upstream } });
  // A registered clone is checked on disk, so it is a real repository with that origin.
  execFileSync("git", ["init", "--quiet", "-b", "main", join(home, "src", "kept")]);
  execFileSync("git", ["-C", join(home, "src", "kept"), "remote", "add", "origin", "https://github.com/me/kept"]);
  let ghState = "fake";
  const installer = new GhRepoInstaller({
    home,
    git: new Git({ gitPath: locateGit(), env: process.env }),
    gh: () => {
      if (ghState === "missing") throw new GitError("E_GH_MISSING", "no gh");
      return new Gh({ ghPath: fake.gh, env: { ...process.env, ...fake.env } });
    },
    catalog: {
      sourceRepositories: async () => [
        { origin_url: "git@github.com:me/kept.git", path: "/Users/someone/elsewhere/kept" },
        { origin_url: "https://github.com/me/free.git", path: join(home, "code", "free") },
        { origin_url: "https://github.com/me/taken.git", path: join(home, "code", "taken") },
        { origin_url: "https://github.com/me/outside.git", path: "/opt/outside" },
        { origin_url: "https://github.com/me/free", path: join(home, "dupe") },
        { origin_url: "github.com/me/secret", path: "/opt/secret" },
      ],
      localRepositories: async () => [{ origin_url: "https://github.com/me/kept", path: join(home, "src", "kept") }],
      addRepository: async (project, path) => added.push([project, path]),
    },
  });
  assert.deepEqual(await installer.propose("p"), [
    { origin_url: "git@github.com:me/kept.git", path: join(home, "src", "kept"), existing: true },
    { origin_url: "https://github.com/me/free.git", path: join(home, "code", "free"), existing: false },
    { origin_url: "https://github.com/me/taken.git", path: join(home, "Documents", "Github", "taken"), existing: false },
    { origin_url: "https://github.com/me/outside.git", path: join(home, "Documents", "Github", "outside"), existing: false },
    { origin_url: "github.com/me/secret", path: join(home, "Documents", "Github", "secret"), existing: false }, // The catalog's normalized key.
  ]);
  await installer.install("p", [{ origin_url: "git@github.com:me/kept.git", path: join(home, "src", "kept") }]);
  assert.deepEqual(added, [["p", join(home, "src", "kept")]], "an existing clone is registered, not cloned");
  await assert.rejects(installer.install("p", [{ origin_url: "https://github.com/me/taken.git", path: join(home, "code", "taken") }]), (e) => e.error?.code === "E_PATH_OCCUPIED" && /already taken/.test(e.error.message));
  ghState = "missing";
  await assert.rejects(installer.install("p", [{ origin_url: "https://github.com/me/free.git", path: join(home, "code", "free") }]), (e) => e.error?.code === "E_GH_MISSING" && /Sign in to GitHub/.test(e.error.message));
  ghState = "fake";
  fake.set({ auth: false, prs: [], repos: {} });
  await assert.rejects(installer.install("p", [{ origin_url: "https://github.com/me/free.git", path: join(home, "code", "free") }]), (e) => e.error?.code === "E_GH_AUTH" && /gh auth login/.test(e.error.message));
  fake.set({ auth: true, prs: [], repos: { "me/free": upstream } });
  await assert.rejects(installer.install("p", [{ origin_url: "https://github.com/me/secret.git", path: join(home, "code", "secret") }]), (e) => e.error?.code === "E_GH_FAILED" && /cannot see https:\/\/github.com\/me\/secret.git/.test(e.error.message));
  await installer.install("p", [{ origin_url: "https://github.com/me/free.git", path: join(home, "code", "free") }]);
  assert.equal(execFileSync("git", ["-C", join(home, "code", "free"), "log", "--format=%s"], { encoding: "utf8" }).trim(), "first", "cloned by gh repo clone");
  assert.deepEqual(added.at(-1), ["p", join(home, "code", "free")]);
  const log = readFileSync(fake.log, "utf8");
  assert.ok(log.includes('"repo","clone","me/free"'), "gh repo clone OWNER/REPO <path>");
  assert.ok(!/token/i.test(log.replace(/"GH_TOKEN":null/g, "")), "no token flag or value is ever passed to gh");
});

test("M21 section 4: migration 0025's tables are classified for L1's parity test", () => {
  assert.deepEqual(PEER_SYNC_TABLES.map((s) => [s.table, s.class]), [["peer_hosts", "shared"], ["peer_joins", "local"], ["peer_settings", "local"]]);
  // Every peer_hosts column but the key syncs (the engine captures only listed fields).
  assert.deepEqual([...PEER_SYNC_TABLES[0].fields].sort(), ["approved_at", "approved_by", "approver_signature", "github_user_id", "host_id", "label", "peer_set_id", "public_key_jwk", "revoked_at", "revoked_by"]);
});

test("M21 seam: registerPeerSync registers 0025's tables and reloads once per applied batch, after the transaction", async () => {
  const specs = [];
  const handlers = new Map();
  const engine = { registerTable: (s) => specs.push(s.table), onApplied: (table, cb) => (handlers.set(table, cb), () => handlers.delete(table)) };
  let reloads = 0;
  const off = registerPeerSync(engine, () => ({ reload: async () => void (reloads += 1) }));
  assert.deepEqual(specs, ["peer_hosts", "peer_joins", "peer_settings"]);
  const apply = handlers.get("peer_hosts");
  apply({}, { table: "peer_hosts" });
  apply({}, { table: "peer_hosts" });
  assert.equal(reloads, 0, "never inside the apply transaction");
  await new Promise((r) => setImmediate(r));
  assert.equal(reloads, 1, "one reload for the batch");
  off();
  assert.equal(handlers.has("peer_hosts"), false);
});

test("M21 registry: peer.* rows are desktop and cli only, never remote and never peer-callable; the marker's parity rules", () => {
  const registry = new ksp.KspRegistry();
  const state = registry.rows.find((r) => r.type === "peer.state");
  assert.equal(state.class, "Event");
  assert.equal(state.remote_access, null, "peer.state never reaches a phone");
  assert.notEqual(state.peer, true);
  const rows = registry.rows.filter((r) => r.type.startsWith("peer.") && r.class !== "Event");
  assert.deepEqual(rows.map((r) => r.type).sort(), ["peer.configure", "peer.github", "peer.join_approve", "peer.join_deny", "peer.join_request", "peer.link_setup", "peer.list", "peer.revoke"]);
  for (const row of rows) {
    // KAI-191: link_setup carries a Keychain password, so only the command line that SSH runs may send it.
    assert.deepEqual(row.roles, row.type === "peer.link_setup" ? ["cli"] : ["desktop", "cli"]);
    assert.equal(row.remote_access, null);
    assert.notEqual(row.peer, true);
  }
  for (const row of registry.rows.filter((r) => r.peer === true)) assert.ok(/^(sync|owner)\./.test(row.type) || row.remote_access !== null, `${row.type} may not be peer-callable`);
  // The parity check refuses a peer-callable row outside sync.* and owner.*, a "peer" role, and a peer-callable peer.* row.
  const dir = new URL("../../../packages/ksp/schema/ksp/v1/", import.meta.url);
  const messages = JSON.parse(readFileSync(new URL("messages.json", dir), "utf8"));
  const schemas = {};
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".schema.json"))) schemas[name] = JSON.parse(readFileSync(new URL(name, dir), "utf8"));
  const problems = (edit) => {
    const copy = structuredClone(messages);
    edit(copy.messages);
    try {
      new ksp.KspRegistryCore({ messages: copy, schemas });
      return "";
    } catch (error) {
      return error.message;
    }
  };
  assert.equal(problems(() => {}), "");
  const neverRemote = messages.messages.find((r) => r.remote_access === null && !/^(sync|owner|remote|device|peer)\./.test(r.type)).type;
  assert.match(problems((m) => { m.find((r) => r.type === neverRemote).peer = true; }), new RegExp(`${neverRemote.replaceAll(".", "\\.")}: only sync\\.\\*, owner\\.\\*, and phone-callable rows may be peer-callable`));
  assert.equal(problems((m) => { m.find((r) => r.type === "terminal.input").peer = true; }), "", "a phone-callable row may be peer-callable (M21 section 8)");
  assert.match(problems((m) => { m.find((r) => r.type === "peer.revoke").peer = true; }), /peer\.revoke: .*administration is never peer-callable/);
  assert.match(problems((m) => { m.find((r) => r.type === "remote.whoami").peer = true; }), /remote\.whoami: remote, device and peer-set administration is never peer-callable/);
  assert.match(problems((m) => { m.find((r) => r.type === "task.list").roles.push("peer"); }), /the peer role is granted by "peer": true/);
  assert.match(problems((m) => { m.find((r) => r.type === "sync.hello").peer_callable = true; }), /sync\.hello: unknown row field "peer_callable"/, "a misspelled marker fails instead of being ignored");
  for (const type of ["sync.hello", "sync.pull", "sync.push", "sync.snapshot", "sync.changed"]) assert.equal(registry.rows.find((r) => r.type === type)?.peer, true, `${type} is peer-callable`);
  assert.match(problems((m) => { m.find((r) => r.type === "peer.list").remote_access = "observe"; }), /remote and device administration is never remote/);
});

test("M21 GitHub under launchd: ghGithubSource finds gh in a candidate folder when PATH is launchd's, as locateGh does", async () => {
  const { ghGithubSource } = await import("../dist/remote/peer/github.js");
  const root = mkdtempSync(join(tmpdir(), "kairos-peer-gh-"));
  try {
    // gh sits only in a "Homebrew" folder; launchd's PATH holds no gh.
    const fake = installFakeGh(join(root, "brew"), { auth: true, prs: [], user: { login: "fixture", id: 42 } });
    const launchd = { HOME: join(root, "home"), PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...fake.env };
    assert.deepEqual(await ghGithubSource(launchd, root, [fake.bin]).user(), { login: "fixture", id: 42 }, "found in the candidate folder");
    // Without the candidate folder it is missing (the bug kairosd showed under launchd).
    // Some Linux images ship a real gh in /usr/bin: those folders are left out, so "missing" means missing.
    const bare = { ...launchd, PATH: launchd.PATH.split(":").filter((dir) => !existsSync(join(dir, "gh"))).join(":") };
    await assert.rejects(ghGithubSource(bare, root, []).user(), (e) => e.code === "E_GH_MISSING");
    // KAIROS_GH still wins.
    assert.deepEqual(await ghGithubSource({ ...launchd, KAIROS_GH: fake.gh }, root, []).user(), { login: "fixture", id: 42 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
