// Pairing and the ticket flow against the mock gateway (strategy 4.3 item 1,
// 6.4, 6.6): the fragment is scrubbed, only the public key leaves, the
// stored record has the 6.6 shape, and every connection signs a fresh
// challenge for a single-use ticket before hello with role remote.
import assert from "node:assert/strict";
import { test } from "node:test";
import { isRevoked } from "../dist-node/connect.js";
import { GatewayError } from "../dist-node/gateway.js";
import { defaultLabel, normalizeCode, pairDevice, pairErrorText, takePairFragment } from "../dist-node/pairing.js";
import { KSP_SUBPROTOCOL, TICKET_PREFIX, openSocket } from "../dist-node/ws-transport.js";
import { gatewayFixture, pairedFixture } from "./helpers.mjs";
import { THIS_HOST } from "@kairos/domain/host";

test("the pair fragment is read once and scrubbed from the URL, keeping path and query", () => {
  const calls = [];
  const code = takePairFragment({ pathname: "/pair", search: "?from=qr", hash: "#c=abcd-efgh" }, { replaceState: (...args) => calls.push(args) });
  assert.equal(code, "ABCD-EFGH");
  assert.deepEqual(calls, [[null, "", "/pair?from=qr"]]);
  const none = [];
  assert.equal(takePairFragment({ pathname: "/", search: "", hash: "" }, { replaceState: (...a) => none.push(a) }), null);
  assert.equal(none.length, 0, "nothing to scrub");
  const junk = [];
  assert.equal(takePairFragment({ pathname: "/pair", search: "", hash: "#x=1" }, { replaceState: (...a) => junk.push(a) }), null);
  assert.equal(junk.length, 1, "any fragment is scrubbed");
});

test("codes normalize Crockford look-alikes and refuse impossible input", () => {
  assert.equal(normalizeCode("abcd efgh"), "ABCD-EFGH");
  assert.equal(normalizeCode("0OIL-1234"), "0011-1234");
  assert.equal(normalizeCode("ABCDEFG"), null);
  assert.equal(normalizeCode("ABCD-EFGU"), null, "U is not Crockford");
  assert.equal(defaultLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iPhone");
  assert.equal(defaultLabel("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile"), "Android phone");
});

test("pairing sends the code and public JWK, and stores { device_id, key, label, paired_at }", async (t) => {
  const fx = await gatewayFixture(t);
  const code = fx.gateway.makeOffer("operate");
  const result = await pairDevice(fx.client, fx.store, code.toLowerCase(), "  Alex's phone  ", () => new Date("2026-11-27T19:00:00.000Z"));
  assert.equal(result.access, "operate");
  assert.equal(result.project_scope, "all");
  const stored = await fx.store.load();
  assert.deepEqual(Object.keys(stored).sort(), ["device_id", "key", "label", "paired_at"]);
  assert.equal(stored.label, "Alex's phone");
  assert.equal(stored.paired_at, "2026-11-27T19:00:00.000Z");
  assert.equal(stored.key.privateKey.extractable, false);
  const server = fx.gateway.devices.get(stored.device_id);
  assert.equal("d" in server.jwk, false, "no private member reached the gateway");
  await assert.rejects(pairDevice(fx.client, fx.store, code, "again"), (e) => e instanceof GatewayError && e.code === "E_PAIRING_INVALID", "an offer is single use");
});

test("pairing errors map to the pair screen's copy", async (t) => {
  const fx = await gatewayFixture(t);
  const expired = fx.gateway.makeOffer("respond", "all", -1);
  await assert.rejects(pairDevice(fx.client, fx.store, expired, "x"), (e) => pairErrorText(e) === `This code expired. Make a new one on your ${THIS_HOST}.`);
  assert.equal(pairErrorText(new GatewayError("E_RATE_LIMITED", "slow down", 429)), "Too many tries. Make a new code.");
  assert.equal(await fx.store.load(), null, "a refused pairing stores nothing");
});

test("each connection signs a fresh challenge for a single-use ticket and says hello as role remote", async (t) => {
  const fx = await pairedFixture(t, "observe");
  const events = [];
  const first = await fx.open("control", { onEvent: (e) => events.push(e) });
  assert.equal(first.hello.daemon_state, "ready");
  const whoami = await first.conn.request("remote.whoami", {});
  assert.equal(whoami.ok, true);
  assert.equal(whoami.body.device_id, fx.deviceId);
  assert.equal(whoami.body.access, "observe");
  const second = await fx.open("terminal", { onEvent: () => {} });
  assert.equal(fx.gateway.stats.challenges, 2);
  assert.equal(fx.gateway.stats.tickets, 2);
  assert.equal(fx.gateway.stats.refusedSignatures, 0);
  first.conn.close(); second.conn.close();
});

test("a ticket is single use and travels only in the subprotocol list", async (t) => {
  const fx = await pairedFixture(t);
  const device = await fx.store.load();
  const ticket = await fx.client.issueTicket(device.device_id, device.key.privateKey);
  const seen = [];
  const recording = (url, protocols) => { seen.push({ url, protocols }); return fx.socket(url, protocols); };
  const socket = await openSocket(recording, `${fx.gateway.origin.replace("http", "ws")}/ksp`, ticket);
  assert.equal(socket.protocol, KSP_SUBPROTOCOL);
  assert.deepEqual(seen[0].protocols, [KSP_SUBPROTOCOL, `${TICKET_PREFIX}${ticket}`]);
  assert.doesNotMatch(seen[0].url, new RegExp(ticket), "the ticket is not in the URL");
  socket.close();
  await assert.rejects(openSocket(fx.socket, `${fx.gateway.origin.replace("http", "ws")}/ksp`, ticket), /closed before open|Unexpected|403|opening/i);
});

test("a wrong key's signature gets no ticket", async (t) => {
  const fx = await pairedFixture(t);
  const device = await fx.store.load();
  const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  await assert.rejects(fx.client.issueTicket(device.device_id, other.privateKey), (e) => e instanceof GatewayError && e.status === 401);
  assert.equal(fx.gateway.stats.refusedSignatures, 1);
});

test("a revoked device's ticket request reports revocation, not a retryable failure", async (t) => {
  const fx = await pairedFixture(t);
  fx.gateway.revoke(fx.deviceId);
  await assert.rejects(fx.open("control", { onEvent: () => {} }), (e) => isRevoked(e) && e.retryable === false);
});
