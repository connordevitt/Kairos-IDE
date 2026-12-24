// KAI-094 lane D: the native iOS app's session (mobile/native-session.ts)
// and its pair screen. A kairos://pair link, at cold or warm start, opens
// "Pair with your Mac"; pairing stores the gateway origin with the device and
// switches the shell from the demo bridge to the gateway bridge; revocation
// deletes the key and says so; nothing stores the code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryDeviceStore } from "@kairos/remote-web/client";
import { firstPairLink, NativeSession } from "../dist/renderer/mobile/native-session.js";
import { PairWithMac, RevokedNotice } from "../dist/renderer/mobile/NativeRoot.js";
import { THIS_HOST } from "@kairos/domain/host";

const GATEWAY = "https://mac.example-tailnet.ts.net:8443";
const LINK = `kairos://pair?gateway=${GATEWAY}#c=K7QM-2XRD`;
const DEVICE_ID = "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196";

/** A gateway that answers pair, and refuses or fails everything else, as the test says. */
function fakeGateway({ challenge = "unreachable" } = {}) {
  const posts = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    const reply = (status, json) => ({ ok: status === 200, status, json: async () => json });
    if (url.endsWith("/api/pair")) {
      return body.code === "K7QM-2XRD" ? reply(200, { device_id: DEVICE_ID, access: "respond", project_scope: "all" }) : reply(410, { error: { code: "E_PAIRING_EXPIRED", message: "expired" } });
    }
    if (challenge === "revoked") return reply(401, { error: { code: "E_DEVICE_REVOKED", message: "revoked" } });
    throw new TypeError("Load failed"); // The Mac is asleep: nothing answers.
  };
  return { fetch, posts };
}

function links({ launch = null } = {}) {
  let handler = null;
  return {
    source: { current: async () => launch, listen: async (h) => { handler = h; return () => { handler = null; }; } },
    send: (urls) => handler?.(urls),
    get listening() { return handler !== null; },
  };
}

function session(t, { store = new MemoryDeviceStore(), gateway = fakeGateway(), deepLinks = links() } = {}) {
  const s = new NativeSession({
    store, fetch: gateway.fetch, deepLinks: deepLinks?.source ?? null,
    socket: () => { throw new Error("no socket in this test"); },
    client: { name: "kairos-ios", version: "0.0.0" },
  });
  t.after(() => s.dispose());
  return { s, store, gateway, deepLinks };
}

async function until(predicate, what) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("firstPairLink takes the first kairos://pair link with a tailnet gateway", () => {
  assert.deepEqual(firstPairLink(["kairos://other", LINK]), { gateway: GATEWAY, code: "K7QM-2XRD", mac: "mac" });
  assert.equal(firstPairLink(["kairos://pair?gateway=https://evil.example#c=K7QM-2XRD"]), null);
  assert.equal(firstPairLink(null), null);
  assert.equal(firstPairLink([]), null);
});

test("unpaired with no link: demo data", async (t) => {
  const { s } = session(t);
  assert.equal(s.current.view, "loading");
  await s.start();
  assert.deepEqual(s.current, { view: "demo", notice: null });
});

test("cold start: the launch link opens Pair with your Mac; Not now goes to demo", async (t) => {
  const { s } = session(t, { deepLinks: links({ launch: [LINK] }) });
  await s.start();
  assert.deepEqual(s.current, { view: "pair", request: { gateway: GATEWAY, code: "K7QM-2XRD", mac: "mac" }, pairedWith: null });
  s.cancelPair();
  assert.equal(s.current.view, "demo");
});

test("warm start: a link while running opens the pair screen; other links change nothing", async (t) => {
  const { s, deepLinks } = session(t);
  await s.start();
  assert.ok(deepLinks.listening, "listens for links");
  deepLinks.send(["kairos://settings"]);
  assert.equal(s.current.view, "demo");
  deepLinks.send([LINK]);
  assert.equal(s.current.view, "pair");
  assert.equal(s.current.request.code, "K7QM-2XRD");
});

test("pairing posts to the link's gateway, stores the gateway origin and no code, and goes live", async (t) => {
  const { s, store, gateway } = session(t, { deepLinks: links({ launch: [LINK] }) });
  await s.start();
  await assert.rejects(s.pair("ZZZZ-ZZZZ", "iPhone"), (e) => e.code === "E_PAIRING_EXPIRED");
  assert.equal(s.current.view, "pair", "a refusal stays on the pair screen");
  assert.equal(store.device, null, "a refused pairing stores nothing");
  await s.pair("k7qm-2xrd", "Alex's iPhone");
  assert.equal(gateway.posts[1].url, `${GATEWAY}/api/pair`);
  assert.deepEqual(Object.keys(gateway.posts[1].body).sort(), ["code", "label", "platform", "public_key_jwk"]);
  assert.equal(store.device.device_id, DEVICE_ID);
  assert.equal(store.device.gateway, GATEWAY);
  assert.equal(store.device.label, "Alex's iPhone");
  assert.equal(store.device.key.privateKey.extractable, false);
  assert.ok(!JSON.stringify({ ...store.device, key: null }).includes("K7QM"), "the code is not stored");
  assert.equal(s.current.view, "live");
  assert.equal(s.current.session.gateway, GATEWAY);
  assert.equal(s.current.session.mac, "mac");
  assert.equal(typeof s.current.session.bridge.ksp.call, "function");
  // The live bridge connects to the stored gateway: its first request is a challenge there.
  await until(() => gateway.posts.some((p) => p.url === `${GATEWAY}/api/challenge`), "challenge");
});

test("a stored device reconnects at start; a link while paired offers to replace it", async (t) => {
  const first = session(t);
  first.deepLinks.source.current = async () => [LINK];
  await first.s.start();
  await first.s.pair("K7QM-2XRD", "iPhone");
  const { s, deepLinks } = session(t, { store: first.store });
  await s.start();
  assert.equal(s.current.view, "live", "the IndexedDB record survives a restart");
  deepLinks.send([LINK]);
  assert.equal(s.current.view, "pair");
  assert.equal(s.current.pairedWith, "mac");
  s.cancelPair();
  assert.equal(s.current.view, "live", "Not now keeps the pairing");
});

test("a record without a usable gateway counts as unpaired", async (t) => {
  const store = new MemoryDeviceStore();
  store.device = { device_id: DEVICE_ID, key: { privateKey: {}, publicKey: {} }, label: "iPhone", paired_at: "2026-11-30T00:00:00.000Z" };
  const { s } = session(t, { store });
  await s.start();
  assert.equal(s.current.view, "demo");
  store.device = { ...store.device, gateway: "https://evil.example" };
  const again = session(t, { store });
  await again.s.start();
  assert.equal(again.s.current.view, "demo");
});

test("revocation deletes the key, shows Access removed, then demo", async (t) => {
  const gateway = fakeGateway({ challenge: "revoked" });
  const { s, store } = session(t, { gateway, deepLinks: links({ launch: [LINK] }) });
  await s.start();
  await s.pair("K7QM-2XRD", "iPhone");
  await until(() => s.current.view === "revoked", "revoked");
  assert.equal(store.device, null, "the key is gone");
  s.acknowledgeRevoked();
  assert.equal(s.current.view, "demo");
});

test("no IndexedDB: demo data with a notice saying why", async (t) => {
  const store = { load: () => Promise.reject(new Error("IndexedDB is unavailable")), save: () => Promise.reject(new Error("x")), clear: async () => {} };
  const { s } = session(t, { store });
  await s.start();
  assert.equal(s.current.view, "demo");
  assert.match(s.current.notice, /cannot keep a pairing key here \(IndexedDB is unavailable\)/);
});

test("without the deep-link plugin (a browser) the app still starts", async (t) => {
  const { s } = session(t, { deepLinks: null });
  await s.start();
  assert.equal(s.current.view, "demo");
});

test("the pair screen shows the Mac, the prefilled code, the phone's name, and Pair", () => {
  const html = renderToStaticMarkup(createElement(PairWithMac, {
    request: { gateway: GATEWAY, code: "K7QM-2XRD", mac: "mac" }, pairedWith: null, defaultLabel: "iPhone", pair: async () => {}, onCancel() {},
  }));
  assert.match(html, new RegExp(String.raw`<h1>Pair with your ${THIS_HOST}<\/h1>`));
  assert.match(html, /<p class="m-native-mac">mac<\/p>/);
  assert.match(html, /class="m-pair-code"[^>]*value="K7QM-2XRD"/);
  assert.match(html, /value="iPhone"/);
  assert.match(html, /<button class="primary" type="submit">Pair<\/button>/);
  assert.match(html, /mac\.example-tailnet\.ts\.net:8443\. Your phone must be signed in to the same Tailscale account/);
  assert.doesNotMatch(html, /Pairing replaces it/);
  const replacing = renderToStaticMarkup(createElement(PairWithMac, {
    request: { gateway: GATEWAY, code: null, mac: "mac" }, pairedWith: "old-mac", defaultLabel: "iPhone", pair: async () => {}, onCancel() {},
  }));
  assert.match(replacing, /This phone is paired with old-mac\. Pairing replaces it\./);
  assert.match(replacing, /class="m-pair-code"[^>]*value=""/);
  assert.match(replacing, /type="submit" disabled="">Pair</, "no code, no Pair");
  assert.match(renderToStaticMarkup(createElement(RevokedNotice, { onOk() {} })), new RegExp(String.raw`This device&#x27;s access was removed\. Pair again from your ${THIS_HOST}\.`));
});
