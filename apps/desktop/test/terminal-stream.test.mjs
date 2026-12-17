import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import { TerminalStream, TERMINAL_WINDOW_BYTES } from "../dist/renderer/terminal-stream.js";

const key = { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1 };
const turn = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; }

function fixture() {
  const waiting = [];
  const writes = [];
  const terminal = {
    cols: 80, rows: 24, resets: 0, sizes: [],
    parser: Object.fromEntries(["registerCsiHandler", "registerDcsHandler", "registerOscHandler"].map((name) => [name, () => ({ dispose() {} })])),
    resize(cols, rows) { this.cols = cols; this.rows = rows; this.sizes.push([cols, rows]); },
    reset() { this.resets += 1; },
    write(bytes, done) {
      const item = { bytes: typeof bytes === "string" ? bytes : new TextDecoder().decode(bytes), done };
      const next = waiting.shift();
      if (next) next(item); else writes.push(item);
    },
    nextWrite() { return writes.length ? Promise.resolve(writes.shift()) : new Promise((resolve) => waiting.push(resolve)); },
  };
  const acks = []; const notices = []; const snapshots = []; const reattaches = [];
  const requested = deferred();
  const stream = new TerminalStream({ key, terminal, binding: createClientBinding(terminal),
    acknowledge: (seq) => acks.push(seq), snapshot: () => { snapshots.push(true); requested.resolve(); },
    reattach: () => reattaches.push(true), gap: (message) => notices.push(message), ready() {},
  });
  const payload = new TextEncoder().encode("snapshot");
  const meta = { ...key, snapshot_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", format: 1,
    seq: 5, cols: 80, rows: 24, bytes: payload.length, chunks: 1,
    sha256: createHash("sha256").update(payload).digest("hex"), fidelity: "declared", approximations: [], scrollback_rows: 0, scrollback_dropped_rows: 0,
    active_buffer: "normal", sync_active: false, carry_bytes: 0, engine: { name: "xterm", version: "6.0.0", adapter_version: "fixture" }, captured_at: "2026-11-21T00:00:00.000Z" };
  const attach = () => stream.attached("snapshot", meta, 6, { cols: 80, rows: 24 });
  const output = (seq, text) => stream.event({ kind: "output", seq, bytes: new TextEncoder().encode(text), replay: false });
  const install = async () => { attach(); stream.chunk(0, payload); (await terminal.nextWrite()).done(); await turn(); };
  return { stream, terminal, acks, notices, snapshots, requested, reattaches, payload, meta, attach, output, install };
}

test("real ClientBinding retains early chunks and tail during async install, acknowledging only parsed bytes", async () => {
  const f = fixture();
  f.stream.chunk(0, f.payload); // Binary delivery can precede the response.
  f.attach(); f.output(6, "first");
  const snapshot = await f.terminal.nextWrite();
  f.output(7, "second");
  assert.deepEqual(f.acks, []);
  snapshot.done();
  const first = await f.terminal.nextWrite();
  assert.equal(first.bytes, "first"); assert.deepEqual(f.acks, [5]);
  first.done();
  const second = await f.terminal.nextWrite();
  assert.equal(second.bytes, "second"); assert.deepEqual(f.acks, [5, 6]);
  second.done(); await turn();
  assert.deepEqual(f.acks, [5, 6, 7]); assert.equal(f.stream.bufferedBytes, 0);
  assert.deepEqual(f.reattaches, []);
  await f.stream.dispose();
});

test("resize stays ordered behind snapshot and before later output", async () => {
  const f = fixture(); f.attach(); f.stream.chunk(0, f.payload);
  f.stream.event({ kind: "resize", seq: 6, cols: 100, rows: 30 }); f.output(7, "after resize");
  (await f.terminal.nextWrite()).done();
  const resize = await f.terminal.nextWrite();
  assert.deepEqual(f.terminal.sizes, [[80, 24]]);
  resize.done();
  const output = await f.terminal.nextWrite();
  assert.deepEqual(f.terminal.sizes, [[80, 24], [100, 30]]);
  output.done(); await turn(); assert.deepEqual(f.acks, [5, 6, 7]);
  await f.stream.dispose();
});

test("a hash mismatch writes no snapshot or tail and requests verified recovery", async () => {
  const f = fixture(); f.meta.sha256 = "0".repeat(64);
  f.attach(); f.stream.chunk(0, f.payload); f.output(6, "must not render");
  await f.requested.promise;
  assert.equal(f.terminal.resets, 0); assert.deepEqual(f.acks, []);
  assert.equal(f.stream.bufferedBytes, 0); assert.equal(f.snapshots.length, 1);
  await f.stream.dispose();
});

test("tail byte overflow stays within the protocol window and requests one fresh attach", async () => {
  const f = fixture();
  for (let i = 0; i < TERMINAL_WINDOW_BYTES / 65_536; i += 1) f.stream.event({ kind: "output", seq: i + 10, bytes: new Uint8Array(65_536), replay: false });
  assert.equal(f.stream.bufferedBytes, TERMINAL_WINDOW_BYTES);
  f.output(100, "over window");
  assert.equal(f.stream.bufferedBytes, 0); assert.equal(f.reattaches.length, 1); assert.deepEqual(f.acks, []);
  await f.stream.dispose();
});

test("duplicate sequences do not write twice and a real gap repairs on the same connection", async () => {
  const f = fixture(); await f.install();
  f.output(6, "one"); f.output(6, "one");
  (await f.terminal.nextWrite()).done(); await turn();
  f.output(6, "one"); await turn(); assert.deepEqual(f.acks, [5, 6]);
  f.output(8, "gap"); await turn();
  assert.equal(f.reattaches.length, 1); assert.equal(f.snapshots.length, 0);
  assert.deepEqual(f.acks, [5, 6]); await f.stream.dispose();
});

test("connection replacement resumes from the last parsed cut, not an outstanding write", async () => {
  const f = fixture(); await f.install(); f.output(6, "in flight");
  const pending = await f.terminal.nextWrite(); assert.equal(f.stream.resumeSeq, 5);
  f.stream.begin(); pending.done(); await turn();
  assert.deepEqual(f.acks, [5]);
  f.stream.attached("tail", null, 6, { cols: 80, rows: 24 }); f.output(6, "in flight");
  await turn(); assert.deepEqual(f.acks, [5, 6]); // Already parsed by the binding, safely deduplicated.
  await f.stream.dispose();
});

test("closing during install waits for its callback and never acknowledges the obsolete generation", async () => {
  const f = fixture(); f.attach(); f.stream.chunk(0, f.payload);
  const write = await f.terminal.nextWrite();
  let disposed = false; const closing = f.stream.dispose().then(() => { disposed = true; });
  await turn(); assert.equal(disposed, false);
  write.done(); await closing;
  assert.deepEqual(f.acks, []); assert.equal(f.stream.bufferedBytes, 0);
});

test("wrong runtime snapshot metadata is refused without installing bytes", async () => {
  const f = fixture(); f.meta.runtime_epoch += 1;
  f.attach(); assert.equal(f.snapshots.length, 1); assert.equal(f.terminal.resets, 0);
  await f.stream.dispose();
});

test("repeated resyncs while a write is stalled retain only the newest pending snapshot", async () => {
  const f = fixture(); f.attach(); f.stream.chunk(0, f.payload);
  const oldWrite = await f.terminal.nextWrite();
  let cut = 5;
  for (let i = 0; i < 20; i += 1) {
    cut += 1; f.stream.resync();
    f.stream.attached("snapshot", { ...f.meta, seq: cut }, cut + 1, { cols: 80, rows: 24 });
    f.stream.chunk(0, f.payload);
    assert.equal(f.stream.bufferedBytes, f.payload.length);
  }
  assert.equal(f.terminal.resets, 1);
  oldWrite.done();
  const newest = await f.terminal.nextWrite();
  assert.equal(f.terminal.resets, 2, "obsolete queued snapshots never reset or write the visible terminal");
  newest.done(); await turn();
  assert.deepEqual(f.acks, [cut]); assert.equal(f.stream.appliedSeq, cut);
  await f.stream.dispose();
});

test("a session without a terminal model goes live from the tail's first_seq, unfaithful, after the snapshot is refused", async () => {
  // M15 section 5.5: E_MODEL_UNAVAILABLE on terminal.snapshot for a live session (a host run
  // with --model none). The view keeps the history-unavailable banner and renders new output.
  const f = fixture();
  f.stream.attached("tail", null, 28, { cols: 80, rows: 24 });
  await f.requested.promise;
  assert.equal(f.snapshots.length, 1, "a fresh view asks for a snapshot first");
  f.output(28, "prompt% ");
  f.stream.withoutHistory();
  assert.equal(f.terminal.resets, 0, "nothing installs before the queued work runs");
  // install() hashes on WebCrypto's threadpool before it resets, so wait for its write, not fixed turns.
  const first = await f.terminal.nextWrite();
  assert.equal(f.terminal.resets, 1, "the empty install resets the terminal once");
  assert.equal(first.bytes, "", "the empty install writes zero bytes");
  first.done(); await turn(); await turn();
  const write = await f.terminal.nextWrite();
  assert.equal(write.bytes, "prompt% ");
  write.done(); await turn(); await turn();
  assert.equal(f.stream.ready, true);
  assert.equal(f.stream.faithful, false, "never faithful without history");
  assert.equal(f.stream.appliedSeq, 28);
  assert.deepEqual(f.acks, [28]);
  f.output(30, "gap");
  await turn(); await turn();
  assert.equal(f.reattaches.length, 1, "a later sequence gap still restarts the attach");
});

test("withoutHistory does nothing outside a pending tail attach", () => {
  const f = fixture();
  f.stream.withoutHistory();
  assert.equal(f.stream.ready, false);
  f.attach();
  f.stream.withoutHistory();
  assert.equal(f.stream.ready, false, "a snapshot attach keeps its own path");
});
