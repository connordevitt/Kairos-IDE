// KAI-193 L5: the queue's host banner shows Review on a Mac's join request (attention reason
// peer_join, scope host), which opens Settings › Devices on its approval sheet through L4's
// SyncStore.requestApproval; other host records and a rail without the hook show no Review.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HostBanner, JOIN_GONE, reviewJoin } from "../dist/renderer/queue/HostBanner.js";
import { SyncStore } from "../dist/renderer/devices-sync/store.js";
import { FakeBridge } from "./fake-bridge.mjs";

const JOIN_ID = "01a26737-0000-7000-8000-00000000c001";
const join = { attention_id: JOIN_ID, scope: "host", kind: "requested", reason: "peer_join", summary: "Mac Mini asks to join", resolved_at: null, acknowledged_at: null };
const unresponsive = { attention_id: "01a26737-0000-7000-8000-00000000c002", scope: "host", kind: "host_unresponsive", reason: null, summary: "Host stalled", resolved_at: null, acknowledged_at: null };
const render = (records, onReviewJoin) => renderToStaticMarkup(createElement(HostBanner, { bridge: new FakeBridge(), records, onReviewJoin }));

test("Review shows on a peer_join item when the rail has the hook, and nowhere else", () => {
  const review = async () => true;
  assert.match(render([join], review), /class="fq-review-join"[^>]*>Review</);
  assert.match(render([join], review), />Dismiss</, "Dismiss stays beside Review (KAI-333: a requested record clears on acknowledge)");
  assert.doesNotMatch(render([join]), />Review</, "no hook, no Review");
  assert.doesNotMatch(render([unresponsive], review), />Review</, "other host records have no Review");
  assert.doesNotMatch(render([join, unresponsive], review), />Review</, "the banner acts on its newest record");
});

test("Review calls SyncStore.requestApproval with the item's attention_id; a join already handled says so", async () => {
  const asked = [];
  const store = Object.create(SyncStore.prototype);
  store.requestApproval = async (id) => { asked.push(id); return id === JOIN_ID; };
  assert.equal(await reviewJoin((id) => store.requestApproval(id), JOIN_ID), null, "opened: no message");
  assert.equal(await reviewJoin((id) => store.requestApproval(id), "01a26737-0000-7000-8000-00000000c009"), JOIN_GONE);
  assert.equal(await reviewJoin(async () => { throw new Error("Kairos is not responding"); }, JOIN_ID), "Kairos is not responding");
  assert.deepEqual(asked, [JOIN_ID, "01a26737-0000-7000-8000-00000000c009"]);
});
