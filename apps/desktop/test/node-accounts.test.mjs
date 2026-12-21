// KAI-306: the agent sign-ins on a cluster node in the desktop app: each state's row, what it asks
// kairosd for, and Sign in, which opens a terminal window through the shell and never a KSP request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NodeAccounts, NodeAccountsView } from "../dist/renderer/nodes/NodeAccounts.js";
import { mergeAccount, nodeAccountRow, parseNodeAccounts, readNodeAccounts, replaceAccounts, signInDone } from "../dist/renderer/nodes/node-accounts.js";
import { FakeBridge } from "./fake-bridge.mjs";

const account = (provider, state, extra = {}) => ({ provider, state, reason: null, version: state === "not_installed" ? null : "1.6.0", ...extra });
const ALL = [
  account("codex", "signed_in"), account("claude", "unknown", { reason: "The keychain on build-2 is locked, so the CLI could not read its sign-in over SSH" }),
  account("kimi", "not_installed"), account("copilot", "signed_out"), account("antigravity", "setup_unfinished"),
];
const BODY = { node: "build-2", reachable: true, note: null, accounts: ALL, observed_at: "2026-12-18T20:00:00.000Z" };
const view = (patch = {}) => renderToStaticMarkup(createElement(NodeAccountsView, {
  node: "build-2", state: { phase: "ready", accounts: ALL }, checking: false, canSignIn: true, waiting: new Set(), problems: new Map(), onSignIn() {}, onRefresh() {}, ...patch,
}));

test("a row for each state, with a button only where a sign-in helps", () => {
  const html = view();
  assert.match(html, /aria-label="Signed in"[^>]*>✓.*<b>Codex 1\.6\.0<\/b>/);
  assert.match(html, /aria-label="Could not check".*<b>Claude Code 1\.6\.0<\/b><span>The keychain on build-2 is locked/);
  assert.match(html, /<b>Kimi Code<\/b><span>Not installed on build-2<\/span>/);
  assert.match(html, /aria-label="Finish setup: Antigravity on build-2">Finish setup</);
  assert.deepEqual([...html.matchAll(/aria-label="(?:Sign in|Finish setup): ([^"]+) on build-2"/g)].map((m) => m[1]), ["Claude Code", "GitHub Copilot", "Antigravity"]);
  assert.match(html, /The sign-in is stored on build-2, where whoever administers that computer could use it\./);
  assert.match(html, /↻ Refresh/);
});

test("while a window is open the row says what to do; a problem stays until the next reading", () => {
  const waiting = view({ waiting: new Set(["antigravity"]) });
  assert.match(waiting, /Finish signing in in the terminal window\. Open the link it shows on this computer/);
  assert.match(waiting, /disabled="">Waiting…/);
  assert.match(view({ problems: new Map([["copilot", "Could not open a terminal: no"]]) }), /tour-account bad.*Could not open a terminal: no/);
  assert.deepEqual([signInDone(account("codex", "signed_in")), signInDone(account("codex", "setup_unfinished")), signInDone(undefined)], [true, false, false]);
});

test("a shell that cannot open the window shows the command instead of a button that fails", () => {
  const html = view({ canSignIn: false });
  assert.doesNotMatch(html, /tour-button/);
  assert.match(html, /kairos node sign-in copilot --node build-2/);
  assert.match(nodeAccountRow("build-2", account("antigravity", "setup_unfinished"), { waiting: false, canSignIn: false }).detail, /kairos node sign-in antigravity --node build-2/);
});

test("node.accounts becomes the list, or one sentence; rows this version does not know are skipped", async () => {
  const bridge = new FakeBridge();
  bridge.on("node.accounts", async () => BODY);
  assert.deepEqual(await readNodeAccounts(bridge, "build-2"), { phase: "ready", accounts: ALL });
  await readNodeAccounts(bridge, "build-2", "antigravity");
  assert.deepEqual(bridge.calls, [{ type: "node.accounts", body: { node: "build-2" } }, { type: "node.accounts", body: { node: "build-2", provider: "antigravity" } }]);
  assert.deepEqual(parseNodeAccounts("build-2", { ...BODY, accounts: [{ provider: "other", state: "signed_in" }, { provider: "codex", state: "odd" }, null, ALL[0]] }).accounts, [ALL[0]]);
  assert.deepEqual(parseNodeAccounts("build-2", { reachable: false, note: "It did not answer over SSH in time", accounts: [] }), { phase: "failed", note: "It did not answer over SSH in time" });
  assert.match(view({ state: { phase: "failed", note: "It did not answer over SSH in time" } }), /role="alert">It did not answer over SSH in time</);
  bridge.on("node.accounts", async () => Object.assign(new Error("x"), { code: "E_UNKNOWN_TYPE" }));
  assert.match((await readNodeAccounts(bridge, "build-2")).note, /Update Kairos/);
  const ready = { phase: "ready", accounts: ALL };
  assert.equal(mergeAccount(ready, { phase: "ready", accounts: [account("antigravity", "signed_in")] }).accounts[4].state, "signed_in");
  assert.equal(mergeAccount(ready, { phase: "failed", note: "x" }), ready, "one failed reading does not blank the list");
});

test("a slow Refresh does not undo a sign-in that finished while it was under way", () => {
  const now = { phase: "ready", accounts: [account("codex", "signed_out"), account("antigravity", "signed_in")] };
  const late = { phase: "ready", accounts: [account("codex", "signed_in"), account("antigravity", "signed_out")] };
  assert.deepEqual(replaceAccounts(now, late, (p) => p === "antigravity").accounts.map((a) => a.state), ["signed_in", "signed_in"]);
  assert.deepEqual(replaceAccounts(now, late, () => false), late);
  assert.deepEqual(replaceAccounts({ phase: "loading" }, late, () => true), late);
});

test("the component starts by checking, and offers no sign-in without the shell's command", () => {
  const bridge = new FakeBridge();
  assert.match(renderToStaticMarkup(createElement(NodeAccounts, { bridge, node: "build-2" })), /Checking build-2…/);
});
