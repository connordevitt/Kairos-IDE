// KAI-333: the host banner's records that acknowledging resolves (a sync-conflict notice, kind
// requested) get Dismiss, and Dismiss all N when several are open; a standing fault
// (host_unresponsive, unmanaged) keeps Acknowledge, since it clears only when its condition ends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HostBanner, acknowledgeInOrder, dismissible } from "../dist/renderer/queue/HostBanner.js";
import { FakeBridge } from "./fake-bridge.mjs";

const notice = (n) => ({
  attention_id: `01a29a1a-0000-7000-8000-00000000d00${n}`, scope: "host", kind: "requested", reason: "notify",
  summary: `Sync conflict: data.md: kept NODE2's version, saved Mac ${n}'s as a copy`, resolved_at: null, acknowledged_at: null,
});
const stalled = { attention_id: "01a29a1a-0000-7000-8000-00000000d0f1", scope: "host", kind: "host_unresponsive", reason: null, summary: "Host stalled", resolved_at: null, acknowledged_at: null };
const render = (records) => renderToStaticMarkup(createElement(HostBanner, { bridge: new FakeBridge(), records }));

test("a sync-conflict notice shows Dismiss, not Acknowledge, and no kind prefix", () => {
  const html = render([notice(1)]);
  assert.match(html, /class="fq-dismiss"[^>]*>Dismiss</);
  assert.doesNotMatch(html, /Acknowledge/);
  assert.doesNotMatch(html, /requested:/);
  assert.match(html, /1 host record · Sync conflict: data\.md/);
  assert.doesNotMatch(html, /Dismiss all/, "one record: no Dismiss all");
});

test("several dismissible records add Dismiss all with their count; resolved ones are not counted", () => {
  const html = render([notice(1), notice(2), { ...notice(3), resolved_at: "2026-12-21T00:00:00Z" }, notice(4)]);
  assert.match(html, /3 host records/);
  assert.match(html, /class="fq-dismiss-all"[^>]*>Dismiss all 3</);
});

test("a standing fault keeps Acknowledge; Dismiss all counts only the dismissible records", () => {
  assert.match(render([stalled]), />Acknowledge</);
  assert.doesNotMatch(render([stalled]), />Dismiss/);
  assert.match(render([notice(1), notice(2), stalled]), />Acknowledge</, "the newest is the fault");
  assert.match(render([notice(1), notice(2), stalled]), /class="fq-dismiss-all"[^>]*>Dismiss 2 others</, "notices behind a fault stay dismissible");
  assert.match(render([notice(1), stalled]), />Dismiss 1 other</);
  assert.equal(dismissible(stalled), false);
  for (const kind of ["requested", "completed", "failed", "runtime_fault"]) assert.equal(dismissible({ kind }), true, kind);
  for (const kind of ["host_unresponsive", "unmanaged", "question"]) assert.equal(dismissible({ kind }), false, kind);
});

test("Dismiss all acknowledges each record in order and stops at the first failure", async () => {
  const seen = [];
  const all = [notice(1), notice(2), notice(3)];
  assert.equal(await acknowledgeInOrder(all, async (r) => { seen.push(r.attention_id); return { phase: "done" }; }), 3);
  assert.deepEqual(seen, all.map((r) => r.attention_id));
  seen.length = 0;
  assert.equal(await acknowledgeInOrder(all, async (r) => { seen.push(r.attention_id); return { phase: seen.length === 2 ? "failed" : "done" }; }), 1);
  assert.deepEqual(seen, all.slice(0, 2).map((r) => r.attention_id));
});
