// KAI-128 lane 5 (M8 section 3.7, lane 1 addendum decision 4): kairosd types a scheduled prompt
// into a live session itself. The delivery machine (schedule/deliver.ts) with a fake port and an
// injected clock: readiness, the target re-check right before the first byte, the lease taken
// before and released after, a bracketed paste then Enter 400 ms later in input order, and the
// never-retry rule once a byte may have left. Then the schedule service over real storage with
// that machine as its `deliver`: a resume that is not ready, past its latest delivery, or whose
// target changes mid-delivery sends nothing; a Kimi launch starts with no start_args and gets its
// prompt pasted; an unknown Kimi delivery stays interrupted and is never re-driven; and the add-time
// rules (resumes and Kimi accepted, generic and every other refusal kept).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { kspError } from "@kairos/ksp/ksp";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed, toRunning } from "./identity-helpers.mjs";
import { KspFailure } from "../dist/ksp/handlers.js";
import {
  DELIVERY_ENTER_GAP_MS,
  DELIVERY_FRAME_BYTES,
  DELIVERY_READY_TIMEOUT_MS,
  LAUNCH_READY_TIMEOUT_MS,
  NOT_READY_REASON,
  ScheduleWriter,
  bracketedPaste,
  DeliveryTurns,
  DRAFT_REASON,
  deliverWith,
  sendKeysWith,
  kimiInputIsReady,
  copilotInputIsReady,
  antigravityInputIsReady,
  geminiInputIsReady,
  readinessCheck,
  readinessFor,
  screenLines,
} from "../dist/schedule/deliver.js";
import { createScheduleService, SCHEDULE_READY_RECHECK_MS } from "../dist/schedule/service.js";
import { SCHEDULE_TEXT } from "@kairos/domain/schedule";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";

const ESC = "\u001b";
const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();

/**
 * A fake daemon port. `clock` is shared with the caller (sleep advances it). The host acks each
 * frame on the next microtask unless `refuse(seq, payload)` names an error for it, or `hang` holds
 * every ack (then the ack timer fires at once).
 */
function fakePort(clock, { ready = () => true, authorize = () => null, acquire = () => 7, refuse = () => null, hang = false, sendThrows = false } = {}) {
  const log = [];
  let readyCalls = 0;
  let authorizeCalls = 0;
  const port = {
    log,
    readyCalls: () => readyCalls,
    authorizeCalls: () => authorizeCalls,
    now: () => clock.now,
    sleep: async (ms) => { log.push({ op: "sleep", ms }); clock.now += ms; },
    schedule: (fn) => { if (hang) queueMicrotask(fn); return () => {}; },
    ready: async () => { readyCalls += 1; return ready(clock.now); },
    authorize: async () => { authorizeCalls += 1; return authorize(authorizeCalls, clock.now); },
    acquire: async (writer) => { log.push({ op: "acquire", view_id: writer.view_id }); return acquire(writer); },
    send: (writer, leaseGen, seq, payload) => {
      if (sendThrows) throw new Error("no PTY host is reachable");
      const text = payload.toString("utf8");
      log.push({ op: "send", seq, lease_gen: leaseGen, payload: text });
      if (hang) return;
      const error = refuse(seq, text);
      queueMicrotask(() => (error === null ? writer.ack(seq) : writer.ack(seq - 1, error)));
    },
    release: (writer) => { log.push({ op: "release", view_id: writer.view_id }); },
  };
  return port;
}

const ops = (port) => port.log.map((e) => e.op);

test("a delivery: lease, paste, 400 ms, Enter, in input order, then release", async () => {
  const clock = { now: 1_000 };
  const port = fakePort(clock);
  const writer = new ScheduleWriter("0190c2a4-0000-7000-8000-000000000001");
  const result = await deliverWith(port, writer, "Continue the review.\r\nThen report.", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS });
  assert.deepEqual(result, { outcome: "sent" });
  assert.deepEqual(ops(port), ["acquire", "send", "sleep", "send", "release"]);
  assert.equal(port.log[0].view_id, "kairosd-schedule:0190c2a4-0000-7000-8000-000000000001");
  const [paste, enter] = port.log.filter((e) => e.op === "send");
  assert.equal(paste.payload, `${ESC}[200~Continue the review.\nThen report.${ESC}[201~`, "a bracketed paste, CRLF as LF");
  assert.equal(enter.payload, "\r", "Enter is its own write");
  assert.deepEqual([paste.seq, enter.seq], [1, 2], "input_seq order");
  assert.deepEqual([paste.lease_gen, enter.lease_gen], [7, 7], "both under the lease kairosd took");
  assert.equal(port.log[2].ms, DELIVERY_ENTER_GAP_MS);
  assert.equal(port.authorizeCalls(), 2, "the target is checked before the lease and again right before the first byte");
});

test("a pasted ESC cannot end the paste early; a long paste goes in 64 KiB frames, in order", async () => {
  assert.equal(bracketedPaste(`a${ESC}[201~b`), `${ESC}[200~a[201~b${ESC}[201~`);
  const clock = { now: 0 };
  const port = fakePort(clock);
  const text = "x".repeat(150 * 1024);
  assert.deepEqual(await deliverWith(port, new ScheduleWriter("s"), text, { readyTimeoutMs: 1_000 }), { outcome: "sent" });
  const sends = port.log.filter((e) => e.op === "send");
  assert.deepEqual(sends.map((s) => s.seq), [1, 2, 3, 4]);
  assert.ok(sends.slice(0, 3).every((s) => Buffer.byteLength(s.payload) <= DELIVERY_FRAME_BYTES));
  assert.equal(sends.slice(0, 3).map((s) => s.payload).join(""), bracketedPaste(text));
  assert.equal(sends[3].payload, "\r");
});

test("not ready within 15 s: not sent with Focus Queue's reason, no lease, no byte", async () => {
  const clock = { now: 0 };
  const port = fakePort(clock, { ready: () => false });
  const result = await deliverWith(port, new ScheduleWriter("s"), "hello", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS });
  assert.deepEqual(result, { outcome: "not_sent", reason: NOT_READY_REASON });
  assert.equal(NOT_READY_REASON, "the agent was not ready for input.");
  assert.ok(clock.now >= DELIVERY_READY_TIMEOUT_MS && clock.now < DELIVERY_READY_TIMEOUT_MS + 1_000, `waited ${clock.now} ms`);
  assert.ok(!ops(port).includes("acquire") && !ops(port).includes("send"));
  // Ready after 3 s: it waits, then sends.
  const later = { now: 0 };
  const slow = fakePort(later, { ready: (now) => now >= 3_000 });
  assert.deepEqual(await deliverWith(slow, new ScheduleWriter("s"), "hello", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS }), { outcome: "sent" });
  assert.ok(slow.readyCalls() > 1);
});

test("a changed target refuses before the lease, or after it and before the first byte; nothing is written", async () => {
  const before = fakePort({ now: 0 }, { authorize: () => "the session is not live (exited)." });
  assert.deepEqual(await deliverWith(before, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 }), { outcome: "not_sent", reason: "the session is not live (exited)." });
  assert.deepEqual(ops(before), [], "no takeover for a stale target");

  const after = fakePort({ now: 0 }, { authorize: (n) => (n === 1 ? null : "agent a is archived.") });
  assert.deepEqual(await deliverWith(after, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 }), { outcome: "not_sent", reason: "agent a is archived." });
  assert.deepEqual(ops(after), ["acquire", "release"], "the lease is released and no byte sent");

  const noLease = fakePort({ now: 0 }, { acquire: () => { throw new Error("E_SESSION_EXITED: session is exited"); } });
  const refused = await deliverWith(noLease, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 });
  assert.equal(refused.outcome, "not_sent");
  assert.match(refused.reason, /^kairosd could not take the writer lease: /);
  assert.ok(!ops(noLease).includes("send"));

  const noHost = fakePort({ now: 0 }, { sendThrows: true });
  assert.equal((await deliverWith(noHost, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 })).outcome, "not_sent", "nothing was queued");
  assert.equal(ops(noHost).at(-1), "release");
});

test("an error after the first byte is unknown, never not-sent; the lease is still released", async () => {
  // The host refuses Enter after it took the paste.
  const enterRefused = fakePort({ now: 0 }, { refuse: (_seq, text) => (text === "\r" ? "E_LEASE_FENCED" : null) });
  const a = await deliverWith(enterRefused, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 });
  assert.equal(a.outcome, "unknown");
  assert.match(a.reason, /E_LEASE_FENCED/);
  assert.equal(ops(enterRefused).at(-1), "release");
  // The paste itself is refused once sent: bytes may have reached the host, so unknown too.
  const pasteRefused = fakePort({ now: 0 }, { refuse: () => "E_HOST_LOST" });
  assert.equal((await deliverWith(pasteRefused, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 })).outcome, "unknown");
  // No ack at all within the bound.
  const silent = fakePort({ now: 0 }, { hang: true });
  const c = await deliverWith(silent, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 1_000 });
  assert.equal(c.outcome, "unknown");
  assert.match(c.reason, /did not acknowledge/);
  assert.equal(ops(silent).at(-1), "release");
});

test("turns: keys wait for a prompt's Enter; a prompt that waited reads readiness again; a wait for readiness holds nothing back", async () => {
  const turns = new DeliveryTurns();
  const written = [];
  // One session: every port shares the turns, and the first prompt's Enter gap stays open until `enter()`.
  const onSession = (port) => {
    const send = port.send;
    return Object.assign(port, { turn: () => turns.take("s/1"), send: (w, gen, seq, payload) => { written.push(payload.toString("utf8")); send(w, gen, seq, payload); } });
  };
  let enter;
  const gap = new Promise((resolve) => { enter = resolve; });
  const held = onSession(fakePort({ now: 0 }));
  held.sleep = () => gap;
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  let ready = true;
  const first = deliverWith(held, new ScheduleWriter("first"), "first", { readyTimeoutMs: 0 });
  await settle();
  const keys = sendKeysWith(onSession(fakePort({ now: 0 })), new ScheduleWriter("keys"), ["1"]);
  const busy = onSession(fakePort({ now: 0 }, { ready: () => ready }));
  const notice = deliverWith(busy, new ScheduleWriter("notice"), "notice", { readyTimeoutMs: 0 });
  await settle();
  assert.deepEqual(written, [bracketedPaste("first")], "nothing lands between the paste and its Enter");
  ready = false; // The first prompt started a turn.
  enter();
  assert.deepEqual([await first, await keys], [{ outcome: "sent" }, { outcome: "sent" }]);
  assert.deepEqual(await notice, { outcome: "not_sent", reason: NOT_READY_REASON });
  assert.ok(!ops(busy).includes("acquire"), "no lease is taken from anyone for a prompt that will not be sent");
  assert.deepEqual(written, [bracketedPaste("first"), "\r", "1"], "in the order they asked");

  // A prompt waiting for an agent at a dialog does not hold back the key that answers it.
  const waiting = onSession(fakePort({ now: 0 }, { ready: () => written.includes("2") }));
  waiting.sleep = async () => { await settle(); };
  const later = deliverWith(waiting, new ScheduleWriter("later"), "later", { readyTimeoutMs: 1_000 });
  await settle();
  assert.deepEqual(await sendKeysWith(onSession(fakePort({ now: 0 })), new ScheduleWriter("keys"), ["2"]), { outcome: "sent" });
  assert.deepEqual(await later, { outcome: "sent" });

  // A delivery that fails ends its turn too.
  const failed = onSession(fakePort({ now: 0 }, { acquire: () => { throw new Error("E_HOST_LOST"); } }));
  assert.equal((await deliverWith(failed, new ScheduleWriter("failed"), "x", { readyTimeoutMs: 0 })).outcome, "not_sent");
  assert.equal((await turns.take("s/1")).waited, false);
});

test("a draft in the input box is waited for, then not sent; keys typed after the box was read stop the paste (KAI-240)", async () => {
  const clock = { now: T0 };
  const port = Object.assign(fakePort(clock), { blocked: async () => (clock.now < T0 + 5_000 ? "draft" : null), typedAt: () => null });
  assert.deepEqual(await deliverWith(port, new ScheduleWriter("s"), "hello", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS }), { outcome: "sent" });
  const acquired = port.log.findIndex((e) => e.op === "acquire");
  assert.ok(port.log.slice(0, acquired).length >= 5 && port.log.slice(0, acquired).every((e) => e.op === "sleep"), "nothing is touched while the draft is there");

  const draft = { outcome: "not_sent", reason: DRAFT_REASON };
  const kept = Object.assign(fakePort({ now: T0 }), { blocked: async () => "draft" });
  assert.deepEqual(await deliverWith(kept, new ScheduleWriter("s"), "hello", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS }), draft);
  assert.ok(kept.log.every((e) => e.op === "sleep"));
  const first = Object.assign(fakePort({ now: T0 }), { blocked: async () => "draft" });
  assert.deepEqual(await deliverWith(first, new ScheduleWriter("s"), "hello", { readyTimeoutMs: DELIVERY_READY_TIMEOUT_MS, stopAtDraft: true }), draft);
  assert.deepEqual(first.log, [], "it says so at once");

  const dialog = Object.assign(fakePort({ now: T0 }), { blocked: async () => "dialog" });
  assert.deepEqual(await deliverWith(dialog, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 3_000, stopAtDraft: true }), { outcome: "not_sent", reason: "the agent was not ready for input." });
  assert.ok(dialog.log.length === 3 && dialog.log.every((e) => e.op === "sleep"), "a dialog is waited for as a busy agent is");

  let key = null;
  const typing = Object.assign(fakePort({ now: T0 }, { acquire: () => { key = T0; return 7; } }), { blocked: async () => null, typedAt: () => key });
  assert.deepEqual(await deliverWith(typing, new ScheduleWriter("s"), "hello", { readyTimeoutMs: 0 }), draft);
  assert.deepEqual(typing.log.map((e) => e.op), ["acquire", "release"], "no byte was written");
});

test("readiness signals: waiting_input for Claude and Codex resumes, Kimi's input box on screen for every Kimi delivery", () => {
  assert.equal(readinessFor("claude", "resume"), "waiting_input");
  assert.equal(readinessFor("codex", "resume"), "waiting_input");
  // Focus Queue's inputIsReady(.kimi) for resumes too: Kimi 2.9.0's sessions never reach waiting_input (no verified wire-log manifest).
  assert.equal(readinessFor("kimi", "resume"), "kimi_input_box");
  assert.equal(readinessFor("kimi", "launch"), "kimi_input_box");
  assert.equal(LAUNCH_READY_TIMEOUT_MS, 120_000, "first-prompt.ts FIRST_PROMPT_TIMEOUT_MS");
  // An M3 snapshot payload: modes, an OSC title, SGR between the border and the prompt, a
  // cursor-forward where a blank cell was, cursor positioning between rows.
  const banner = `${ESC}[?1049h${ESC}]0;kimi${ESC}\\${ESC}[H${ESC}[2J${ESC}[38;5;240m╭────────╮${ESC}[0m\r\n${ESC}[38;5;240m│${ESC}[0m Welcome to Kimi Code ${ESC}[38;5;240m│${ESC}[0m`;
  assert.equal(kimiInputIsReady(screenLines(banner)), false, "the banner's borders are not the input box");
  const box = `${banner}${ESC}[5;1H${ESC}[38;5;240m│${ESC}[0m${ESC}[1C${ESC}[1m>${ESC}[0m ${ESC}[2mAsk anything${ESC}[0m${ESC}[38;5;240m│${ESC}[0m${ESC}[?25h`;
  assert.ok(screenLines(box).includes("│ > Ask anything│"));
  assert.equal(kimiInputIsReady(screenLines(box)), true);
  assert.equal(kimiInputIsReady(screenLines(`${ESC}(B${ESC}[m  │ > ${ESC}7${ESC}8`)), true, "indented, with charset and save-cursor escapes");
});

test("Kimi 2.9.0's input box, captured from a live session, reads as ready", () => {
  // fixtures/kimi-2.9.0-input-box.vt: the bytes Kimi Code 2.9.0 drew for its input box (a read-only attach to an idle
  // session, 2026-12-04; borders, SGR, and the prompt only; the capture stopped inside the bottom border).
  const vt = readFileSync(new URL("./fixtures/kimi-2.9.0-input-box.vt", import.meta.url), "utf8");
  const lines = screenLines(vt);
  assert.ok(lines.some((l) => l.trimStart().startsWith("│ >")), JSON.stringify(lines.map((l) => l.slice(0, 12))));
  assert.equal(kimiInputIsReady(lines), true);
  assert.equal(kimiInputIsReady(screenLines(vt.replace(" > ", "   "))), false, "the borders alone are not the input box");
});

test("readinessCheck: waiting_input reads the durable state only; a Kimi launch reads the screen only; a Kimi resume needs the box and no dialog", async () => {
  const reads = (state, box, epoch = 3) => {
    const calls = { session: 0, box: 0 };
    return {
      calls,
      session: async () => { calls.session += 1; return state === null ? null : { epoch, state }; },
      kimiInputBox: async () => { calls.box += 1; return box; },
    };
  };
  const check = (signal, mode, r) => readinessCheck(signal, mode, 3, r)();
  // Claude and Codex resumes: waiting_input on the pinned generation, never a dialog; the screen is never read.
  for (const [state, ready] of [["waiting_input", true], ["running", false], ["waiting_approval", false], ["blocked", false]]) {
    const r = reads(state, true);
    assert.equal(await check("waiting_input", "resume", r), ready, state);
    assert.equal(r.calls.box, 0);
  }
  assert.equal(await check("waiting_input", "resume", reads("waiting_input", true, 2)), false, "another generation");
  assert.equal(await check("waiting_input", "resume", reads(null, true)), false, "the session is gone");
  // A Kimi launch: the input box alone; the brand-new session's state is never read.
  const launch = reads(null, true);
  assert.equal(await check("kimi_input_box", "launch", launch), true);
  assert.equal(launch.calls.session, 0);
  assert.equal(await check("kimi_input_box", "launch", reads(null, false)), false);
  // A Kimi resume: the box, on the pinned generation, with no dialog open; a dialog or a gone session skips the screen.
  assert.equal(await check("kimi_input_box", "resume", reads("running", true)), true, "Kimi 2.9.0 sessions stay running");
  assert.equal(await check("kimi_input_box", "resume", reads("waiting_input", true)), true);
  assert.equal(await check("kimi_input_box", "resume", reads("running", false)), false, "no input box");
  for (const state of ["waiting_approval", "blocked"]) {
    const r = reads(state, true);
    assert.equal(await check("kimi_input_box", "resume", r), false, state);
    assert.equal(r.calls.box, 0, `${state}: the screen is not read`);
  }
  assert.equal(await check("kimi_input_box", "resume", reads("running", true, 2)), false, "another generation");
  assert.equal(await check("kimi_input_box", "resume", reads(null, true)), false, "the session is gone");
});

test("Copilot scheduled prompts require exact-generation transcript idle, never answer a question or approval", async () => {
  assert.equal(readinessFor("copilot", "resume"), "copilot_prompt");
  const base = { epoch: 3, state: "waiting_input", wait_reason: "turn_end", status_source: "transcript", stale: false };
  const ready = (patch, currentInput = true) => readinessCheck("copilot_prompt", "resume", 3, { copilotInputBox: async () => currentInput, session: async () => ({ ...base, ...patch }), kimiInputBox: async () => { throw Error("not a Copilot readiness source"); } })();
  assert.equal(await ready({}), true);
  assert.equal(await ready({}, false), false, "historical idle cannot prove current process readiness");
  for (const patch of [{ epoch: 2 }, { state: "running" }, { state: "waiting_approval" }, { wait_reason: "question" }, { wait_reason: null }, { status_source: "process" }, { stale: true }]) assert.equal(await ready(patch), false);
});

test("Copilot current input requires the native empty prompt and footer, excluding startup, lock refusal and dialogs", () => {
  const prompt = ["old conversation text", "────────────────────", "❯ ", "────────────────────", "← open sidebar · Interactive · Allow All · / commands     Claude Sonnet 5.5"];
  assert.equal(copilotInputIsReady(prompt), true);
  assert.equal(copilotInputIsReady(prompt.map(x=>x.replace('Allow All','Manual'))), true);
  // KAI-158, real footers of 1.0.121 at 42, 35 and 60 columns: a narrow pane drops the hints.
  const narrow = (footer) => [...prompt.slice(0, 4), footer];
  for (const footer of [" Interactive            Claude Sonnet 5.5", " Interactive       Claude Opus 5.5", " Interactive · Allow All  Claude Opus 5.5", " Interactive · Allow All · / commands      Claude Haiku 4.5"]) {
    assert.equal(copilotInputIsReady(narrow(footer)), true, footer);
    assert.equal(copilotInputIsReady(narrow(footer).map((x) => (x === "❯ " ? "❯ user draft" : x))), false, "a draft");
    assert.equal(copilotInputIsReady([...narrow(footer), "Approve this command?"]), false, "something below the footer");
  }
  assert.equal(copilotInputIsReady(narrow("Interactive shells need your approval")), false, "a sentence is no footer");
  assert.equal(copilotInputIsReady(["Loading session…"]), false);
  assert.equal(copilotInputIsReady(["SessionInUseError: session is already in use"]), false);
  assert.equal(copilotInputIsReady([...prompt,"Do you trust this folder?", "1. Yes", "2. No"]), false);
  assert.equal(copilotInputIsReady([...prompt,"Approve this command?", "Enter to confirm"]), false);
  assert.equal(copilotInputIsReady(prompt.map(x=>x==='❯ '?'❯ user draft':x)), false);
  assert.equal(copilotInputIsReady(["❯ old human prompt", "Interactive · / commands"]), false);
});

test("Gemini scheduled prompts require exact-generation transcript idle and its current empty prompt", async () => {
  assert.equal(readinessFor("gemini", "resume"), "gemini_prompt");
  const base = { epoch: 3, state: "waiting_input", wait_reason: "turn_end", status_source: "transcript", stale: false };
  const ready = (patch, currentInput = true) => readinessCheck("gemini_prompt", "resume", 3, { geminiInputBox: async () => currentInput, session: async () => ({ ...base, ...patch }), copilotInputBox: async () => { throw Error("not a Gemini readiness source"); } })();
  assert.equal(await ready({}), true);
  assert.equal(await ready({}, false), false, "historical idle cannot prove current process readiness");
  for (const patch of [{ epoch: 2 }, { state: "running" }, { state: "waiting_approval" }, { wait_reason: "question" }, { status_source: "process" }, { stale: true }]) assert.equal(await ready(patch), false);
});

test("Antigravity scheduled prompts wait out an open question and need its empty prompt on the screen", async () => {
  assert.equal(readinessFor("antigravity", "resume"), "antigravity_prompt");
  const ready = (patch, prompt = true) => readinessCheck("antigravity_prompt", "resume", 3, { antigravityInputBox: async () => prompt, kimiInputBox: async () => false, session: async () => ({ epoch: 3, state: "waiting_input", wait_reason: "turn_end", status_source: "hook", stale: true, ...patch }) })();
  assert.equal(await ready({}), true, "an agent idle for hours is still ready");
  assert.equal(await ready({}, false), false);
  for (const patch of [{ wait_reason: "question" }, { state: "running" }, { state: "waiting_approval" }, { epoch: 2 }]) assert.equal(await ready(patch), false, JSON.stringify(patch));
  // agy 1.5.30 rows (KAI-218 evidence).
  const line = "─".repeat(100);
  const footer = "? for shortcuts                                        Gemini 4 Neon · high";
  assert.equal(antigravityInputIsReady(["> hello", "  TOOL-DONE", line, ">", line, footer, ""]), true);
  assert.equal(antigravityInputIsReady([line, "> Accept-edits mode: file edits auto-approved (shift+tab to cycle)", line, footer]), true);
  assert.equal(antigravityInputIsReady([line, "> a draft", line, "                              Gemini 4 Neon · high"]), false, "a draft hides the hint");
  assert.equal(antigravityInputIsReady([line, ">", line, "esc to cancel                 Gemini 4 Neon · high"]), false, "a running turn");
  assert.equal(antigravityInputIsReady(["? Pick?", "Question", line, "Question 1/1: Pick?", "> 1. a", "  2. b", "  ↑/↓ Navigate · enter Select · esc Skip", "esc to cancel     Gemini 4 Neon · high"]), false, "a question");
});

test("Gemini current input requires its empty prompt under the border, excluding a running turn, a draft and dialogs", () => {
  // Gemini CLI 0.73 rows (KAI-218 evidence, stub-driven TUI at 120 columns).
  const footer = [" workspace (/directory)                             branch                      sandbox                          /model", " /repo                                              main                        no sandbox                         Auto", ""];
  const idle = [" > hello", "✦ STUB-OK", "                                                ? for shortcuts", "─".repeat(120), " Shift+Tab to accept edits                                   2 GEMINI.md files", " >   Type your message or @path/to/file", ...footer];
  assert.equal(geminiInputIsReady(idle), true);
  assert.equal(geminiInputIsReady(idle.filter((row) => !row.startsWith(" workspace") && !row.startsWith(" /repo"))), true, "a hidden footer");
  assert.equal(geminiInputIsReady(idle.map((row) => row.includes("? for shortcuts") ? " ⠇ Thinking... (esc to cancel, 6s)              ? for shortcuts" : row)), false, "a turn is streaming");
  assert.equal(geminiInputIsReady(idle.map((row) => row.includes("Type your message") ? " > SLOWTEST now" : row)), false, "a draft");
  assert.equal(geminiInputIsReady([" > WRITETEST now", "╭────╮", "│ Allow execution of [Shell]? │", "│ ● 1. Allow once │", "╰────╯"]), false, "an approval dialog");
  assert.equal(geminiInputIsReady([...idle.slice(0, 6), "│ Allow execution of [Shell]? │", "│ ● 1. Allow once │", "│ 2. Allow for this session │", "╰────╯"]), false, "rows below the prompt are not the footer");
  assert.equal(geminiInputIsReady([" >   Type your message or @path/to/file", ...footer]), false, "no border: not the live prompt");
});

// ------------------------------------------------------------------ the schedule service

/** The service over a real store; its `deliver` is the real machine on a fake port sharing the clock. */
async function boot(t, { port = {}, createSession, deliver, timers = false } = {}) {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  const clock = { now: T0 };
  const launches = [];
  const requests = [];
  const ports = [];
  const service = createScheduleService({
    storage: store.storage,
    now: () => (timers ? Date.now() : clock.now),
    timers,
    trace: () => {},
    createSession: createSession?.(store, launches) ?? (async (body) => {
      launches.push(body);
      return { agent_id: uuidv7(), session_id: uuidv7(), runtime_epoch: 1, created: true };
    }),
    recordPrompt: async () => {},
    deliver: deliver === null ? null : deliver ?? (async (req) => {
      requests.push(req);
      const p = fakePort(clock, port);
      ports.push(p);
      return deliverWith({ ...p, authorize: async () => { await p.authorize(); return req.authorize(); } }, new ScheduleWriter(req.schedule_id), req.text, {
        readyTimeoutMs: req.mode === "launch" ? LAUNCH_READY_TIMEOUT_MS : DELIVERY_READY_TIMEOUT_MS,
      });
    }),
  });
  t.after(async () => {
    await service.close();
    await store.close();
  });
  return {
    store, service, clock, launches, requests, ports,
    add: (schedule) => service.add({ command_id: uuidv7(clock.now), schedule }, "cli"),
    sends: () => ports.flatMap((p) => p.log.filter((e) => e.op === "send")),
  };
}

async function liveAgent(store, task_id, provider = "claude") {
  const session = await store.run("session.create", { task_id, agent_id: null, provider });
  await toRunning(store, session);
  return { agent_id: session.agent_id, session };
}

/** A createSession that starts a real (fake-host) agent row, as the launch pipeline would. */
const realLaunch = (extra = {}) => (store, launches) => async (body) => {
  launches.push(body);
  const { agent_id, session } = await liveAgent(store, body.task_id, body.provider);
  return { agent_id, session_id: session.session_id, runtime_epoch: 1, created: true, ...extra };
};

const resumeInput = (task_id, agent_id, extra = {}) => ({
  action: "resume", task_id, agent_id, title: "Morning follow-up", prompt: "Continue the review.", fire_at: iso(T0 + HOUR), expires_at: iso(T0 + 2 * HOUR), ...extra,
});
const kimiLaunch = (task_id, extra = {}) => ({
  action: "launch", task_id, title: "Kimi nightly", prompt: "Run the nightly checks.\nThen summarize.", fire_at: iso(T0 + HOUR), provider: "kimi", ...extra,
});
const runOf = async (store, id) => (await store.all("SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY scheduled_at", id))[0];

test("a resume delivers through the machine: paste then Enter, completed", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const added = (await d.add(resumeInput(task.task_id, agent_id))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.requests[0].mode, "resume");
  assert.deepEqual(d.sends().map((s) => s.payload), [bracketedPaste("Continue the review."), "\r"]);
  const shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  assert.equal(shown.state, "completed");
  assert.match(shown.outcome_detail, /^Sent the scheduled prompt to existing Claude agent /);
});

test("a resume whose agent stays busy waits until its latest delivery time, then expires unsent (KAI-159)", async (t) => {
  const d = await boot(t, { port: { ready: () => false } });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  // kairos agent message's shape: the latest delivery is 30 minutes after the fire.
  const added = (await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + HOUR), expires_at: iso(T0 + HOUR + 30 * 60_000) }))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  let shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  assert.equal(shown.state, "pending", "a busy agent is not a failure while the latest delivery time is ahead");
  assert.equal(shown.outcome_detail, SCHEDULE_TEXT.waitingReady);
  assert.equal(Date.parse(shown.fire_at), d.clock.now + SCHEDULE_READY_RECHECK_MS, "checked again shortly");
  assert.equal((await d.store.all("SELECT * FROM schedule_runs WHERE schedule_id = ?", added.id)).length, 0, "a check leaves no run");
  // Checks keep coming, each a full readiness wait, until the latest delivery time passes.
  let checks = 1;
  while (shown.state === "pending") {
    d.clock.now = Math.max(d.clock.now, Date.parse(shown.fire_at));
    if (await d.service.runDue() > 0) checks += 1;
    shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  }
  assert.ok(checks > 50, `checked ${checks} times in 30 minutes`);
  assert.equal(d.sends().length, 0);
  assert.equal(shown.state, "expired");
  assert.equal(shown.outcome_detail, "Prompt was not sent: the agent was not ready for input before the latest delivery time.");
  const runs = await d.store.all("SELECT * FROM schedule_runs WHERE schedule_id = ?", added.id);
  assert.deepEqual(runs.map((r) => r.outcome), ["skipped"], "one run for the whole wait");
});

test("a busy agent gets the message once it goes idle within the grace window, exactly once (KAI-159)", async (t) => {
  // Busy for 4 minutes after the fire (a long turn), then at its prompt.
  const idleAt = T0 + HOUR + 4 * 60_000;
  const d = await boot(t, { port: { ready: (now) => now >= idleAt } });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const added = (await d.add(resumeInput(task.task_id, agent_id, { fire_at: iso(T0 + HOUR), expires_at: iso(T0 + HOUR + 30 * 60_000) }))).schedule;
  d.clock.now = T0 + HOUR;
  let shown = added;
  for (let pass = 0; pass < 100 && shown.state === "pending"; pass += 1) {
    d.clock.now = Math.max(d.clock.now, Date.parse(shown.fire_at));
    await d.service.runDue();
    shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  }
  assert.equal(shown.state, "completed");
  assert.match(shown.outcome_detail, /^Sent the scheduled prompt to existing Claude agent /);
  assert.deepEqual(d.sends().map((s) => s.payload), [bracketedPaste("Continue the review."), "\r"], "typed once");
  assert.ok(d.clock.now >= idleAt && d.clock.now < idleAt + 30_000, "sent within one check of going idle");
  const runs = await d.store.all("SELECT * FROM schedule_runs WHERE schedule_id = ?", added.id);
  assert.deepEqual(runs.map((r) => r.outcome), ["completed"]);
  assert.equal(await d.service.runDue(), 0, "never sent again");
});

test("a busy agent's wait does not hold up a message to another agent (KAI-159)", async (t) => {
  const order = [];
  const d = await boot(t, {
    deliver: async (req) => {
      if (req.text === "busy") { await new Promise((r) => setTimeout(r, 300)); order.push("busy"); return { outcome: "not_sent", reason: NOT_READY_REASON }; }
      order.push("idle");
      return { outcome: "sent" };
    },
  });
  const { task } = await seed(d.store);
  const busy = await liveAgent(d.store, task.task_id);
  const idle = await liveAgent(d.store, task.task_id);
  await d.add(resumeInput(task.task_id, busy.agent_id, { prompt: "busy" }));
  await d.add(resumeInput(task.task_id, idle.agent_id, { prompt: "idle" }));
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 2);
  assert.deepEqual(order, ["idle", "busy"], "sessions are delivered at once, not one after another");
});

test("a message that comes due during another agent's wait is sent at once (KAI-240)", async (t) => {
  const sent = [];
  let release;
  const wait = new Promise((r) => { release = r; });
  t.after(() => release());
  const d = await boot(t, {
    deliver: async (req) => {
      if (req.text === "busy") { await wait; return { outcome: "not_sent", reason: NOT_READY_REASON }; }
      sent.push(req.text);
      return { outcome: "sent" };
    },
  });
  const { task } = await seed(d.store);
  const busy = await liveAgent(d.store, task.task_id);
  const idle = await liveAgent(d.store, task.task_id);
  await d.add(resumeInput(task.task_id, busy.agent_id, { prompt: "busy" }));
  d.clock.now = T0 + HOUR + 1_000;
  const first = d.service.runDue();
  await new Promise((r) => setTimeout(r, 50));
  await d.add(resumeInput(task.task_id, idle.agent_id, { prompt: "later", fire_at: iso(T0 + HOUR + 2_000) }));
  d.clock.now = T0 + HOUR + 3_000;
  const second = d.service.runDue();
  await new Promise((r) => setTimeout(r, 200));
  const during = [...sent];
  release();
  await Promise.all([first, second]);
  assert.deepEqual(during, ["later"], "the busy agent was still waiting");
});

test("a second message to an agent that is being waited for stays pending, then goes by itself (KAI-240)", async (t) => {
  const log = [];
  let release;
  const wait = new Promise((r) => { release = r; });
  t.after(() => release());
  const d = await boot(t, {
    deliver: async (req) => {
      log.push(`start ${req.text}`);
      if (req.text === "one") await wait;
      log.push(`end ${req.text}`);
      return { outcome: "sent" };
    },
  });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "one" }));
  const two = (await d.add(resumeInput(task.task_id, agent_id, { prompt: "two", fire_at: iso(T0 + HOUR + 2_000) }))).schedule;
  const state = async () => (await d.service.list({})).schedules.find((r) => r.id === two.id).state;
  d.clock.now = T0 + HOUR + 1_000;
  const first = d.service.runDue();
  await new Promise((r) => setTimeout(r, 50));
  d.clock.now = T0 + HOUR + 3_000;
  const second = d.service.runDue();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await state(), "pending", "so it can still be cancelled, and a restart keeps it");
  const due = async (held) => (await d.store.query("schedule.next_due", { held })).fire_at;
  const session = (await d.service.list({})).schedules.find((r) => r.id === two.id).session_id;
  assert.equal(await due([session]), null, "the timer does not spin on it");
  assert.equal(await due([]), T0 + HOUR + 2_000);
  release();
  await first;
  assert.equal(await second, 0, "its agent was taken");
  await d.service.idle();
  assert.deepEqual(log, ["start one", "end one", "start two", "end two"]);
  assert.equal(await state(), "completed");
});

test("with the real timer, a waiting message delays no other agent's and the timer does not spin (KAI-240)", async (t) => {
  const sentAt = new Map();
  let release;
  const wait = new Promise((r) => { release = r; });
  t.after(() => release());
  const d = await boot(t, {
    timers: true,
    deliver: async (req) => {
      if (req.text === "held") await wait;
      sentAt.set(req.text, Date.now());
      return { outcome: "sent" };
    },
  });
  let claims = 0;
  const apply = d.store.storage.apply.bind(d.store.storage);
  d.store.storage.apply = (name, ...rest) => { if (name === "schedule.claim_due") claims += 1; return apply(name, ...rest); };
  const { task } = await seed(d.store);
  const held = await liveAgent(d.store, task.task_id);
  const others = [await liveAgent(d.store, task.task_id), await liveAgent(d.store, task.task_id)];
  const add = (agent, prompt) => d.service.add({ command_id: uuidv7(), schedule: resumeInput(task.task_id, agent.agent_id, { prompt, fire_at: iso(Date.now()), expires_at: iso(Date.now() + HOUR) }) }, "cli");
  await d.service.start();
  await add(held, "held");
  await new Promise((r) => setTimeout(r, 200));
  await add(held, "held second");
  for (const [i, agent] of others.entries()) await add(agent, `other ${i}`);
  await new Promise((r) => setTimeout(r, 1_000));
  assert.deepEqual([...sentAt.keys()].sort(), ["other 0", "other 1"]);
  assert.ok(claims <= 10, `${claims} passes in about a second`);
  release();
  for (let i = 0; i < 100 && !sentAt.has("held second"); i += 1) await new Promise((r) => setTimeout(r, 50));
  assert.ok(sentAt.get("held second") >= sentAt.get("held"), "the second goes by itself, after the first");
});

for (const gap of ["due together", "due later"]) test(`two messages to one agent stay in order when the first must wait (${gap}, KAI-240)`, async (t) => {
  const sent = []; let calls = 0;
  const d = await boot(t, { deliver: async (req) => {
    calls += 1;
    if (calls === 1) return { outcome: "not_sent", reason: NOT_READY_REASON };
    sent.push(req.text); return { outcome: "sent" };
  } });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const x = iso(T0 + 3 * HOUR);
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "one", expires_at: x }));
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "two", expires_at: x, fire_at: iso(T0 + HOUR + (gap === "due together" ? 1 : 2000)) }));
  d.clock.now = T0 + HOUR + 1000; await d.service.runDue();
  d.clock.now = T0 + HOUR + 2500; await d.service.runDue();
  assert.deepEqual(sent, [], "the second does not overtake it");
  assert.equal((await d.store.query("schedule.next_due", {})).fire_at, T0 + HOUR + 1000 + SCHEDULE_READY_RECHECK_MS, "the timer waits for the first");
  d.clock.now = T0 + HOUR + 600000; await d.service.runDue(); await d.service.idle();
  assert.deepEqual(sent, ["one", "two"]);
});

test("a message whose delivery ended unclear is not counted as waiting for the agent (KAI-240)", async (t) => {
  const answers = [{ outcome: "not_sent", reason: DRAFT_REASON }, { outcome: "unknown", reason: "the connection closed" }, { outcome: "not_sent", reason: DRAFT_REASON }];
  const d = await boot(t, { deliver: async () => answers.shift() });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const waiting = () => d.store.query("schedule.waiting_for_draft", { agent_id, now: d.clock.now });
  const expires_at = iso(T0 + 3 * HOUR);
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "one", expires_at }));
  d.clock.now = T0 + HOUR; await d.service.runDue();
  assert.equal(await waiting(), 1, "a person's text holds it back");
  d.clock.now += SCHEDULE_READY_RECHECK_MS; await d.service.runDue();
  d.clock.now += 5 * 60_000;
  assert.equal(await waiting(), 0, "it may have been sent and is never sent again, so nothing waits");
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "two", expires_at, fire_at: iso(d.clock.now) }));
  await d.service.runDue();
  assert.equal(await waiting(), 1, "only the second waits");
});

test("a person's text stays in the box for hours: each message expires at its own latest time, and none waits for ever (KAI-240)", async (t) => {
  let draft = true;
  const sent = [];
  const d = await boot(t, { deliver: async (req) => (draft ? { outcome: "not_sent", reason: DRAFT_REASON } : (sent.push(req.text), { outcome: "sent" })) });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const minutes = (n) => iso(T0 + HOUR + n * 60_000);
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "until 30", expires_at: minutes(30) }));
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "until 10", fire_at: minutes(1), expires_at: minutes(10) }));
  await d.add(resumeInput(task.task_id, agent_id, { prompt: "until 90", fire_at: minutes(2), expires_at: minutes(90) }));
  const at = async (n) => { d.clock.now = T0 + HOUR + n * 60_000; await d.service.runDue(); await d.service.idle(); return Object.fromEntries((await d.service.list({})).schedules.map((s) => [s.prompt, s.state])); };
  const waiting = () => d.store.query("schedule.waiting_for_draft", { agent_id, now: d.clock.now });
  await at(0);
  assert.deepEqual(await at(5), { "until 30": "pending", "until 10": "pending", "until 90": "pending" });
  assert.equal(await waiting(), 3);
  assert.deepEqual(await at(11), { "until 30": "pending", "until 10": "expired", "until 90": "pending" }, "one behind another still keeps its own time");
  assert.deepEqual(await at(31), { "until 30": "expired", "until 10": "expired", "until 90": "pending" });
  assert.equal((await d.service.list({})).schedules.find((s) => s.prompt === "until 10").outcome_detail, SCHEDULE_TEXT.expiredDraft, "it says why");
  draft = false;
  assert.deepEqual(await at(32), { "until 30": "expired", "until 10": "expired", "until 90": "completed" });
  assert.deepEqual(sent, ["until 90"]);
  assert.equal(await waiting(), 0);
});

test("kairosd stops while messages wait for their agent: the next start sends them once, in order; one being typed is never repeated (KAI-240)", async (t) => {
  let stop; const stopped = new Promise((r) => { stop = r; });
  t.after(() => stop());
  const d = await boot(t, { deliver: async (req) => {
    if (req.text === "typed") await req.starting(); // The first byte may be out.
    await stopped;
    return { outcome: "unknown", reason: "kairosd stopped" };
  } });
  const { task } = await seed(d.store);
  const [a, b] = [await liveAgent(d.store, task.task_id), await liveAgent(d.store, task.task_id)];
  const expires_at = iso(T0 + 3 * HOUR);
  for (const [agent, prompt, after] of [[a, "one", 0], [a, "two", 1], [b, "typed", 0], [b, "behind it", 1]]) {
    await d.add(resumeInput(task.task_id, agent.agent_id, { prompt, expires_at, fire_at: iso(T0 + HOUR + after) }));
  }
  d.clock.now = T0 + HOUR + 1000;
  void d.service.runDue();
  const states = async () => Object.fromEntries((await d.service.list({})).schedules.map((s) => [s.prompt, s.state]));
  for (let i = 0; i < 200 && (await states())["typed"] !== "claimed"; i += 1) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await states(), { one: "claimed", two: "pending", typed: "claimed", "behind it": "pending" });

  // The next kairosd, on the same database.
  const sent = [];
  const next = createScheduleService({
    storage: d.store.storage, now: () => d.clock.now, timers: false, trace: () => {}, createSession: async () => ({}), recordPrompt: async () => {},
    deliver: async (req) => { await req.starting(); sent.push(req.text); return { outcome: "sent" }; },
  });
  await next.start();
  await next.idle();
  assert.deepEqual(sent.filter((text) => ["one", "two"].includes(text)), ["one", "two"]);
  assert.deepEqual([...sent].sort(), ["behind it", "one", "two"], "what may have been typed is not typed again");
  assert.deepEqual(await states(), { one: "completed", two: "completed", typed: "claimed", "behind it": "completed" });
  await next.start();
  await next.idle();
  assert.equal(sent.length, 3, "a further start sends nothing again");
  await next.close();
});

test("a delivery says that it starts before its first byte, and sends nothing when that cannot be saved (KAI-240)", async () => {
  for (const fails of [false, true]) {
    const p = fakePort({ now: T0 });
    const starting = async () => { p.log.push({ op: "starting" }); if (fails) throw new Error("the database is busy"); };
    const result = await deliverWith({ ...p, starting }, new ScheduleWriter("s"), "hi", { readyTimeoutMs: 1000 });
    const ops = p.log.map((e) => e.op).filter((op) => op !== "sleep");
    assert.equal(result.outcome, fails ? "not_sent" : "sent");
    assert.deepEqual(ops, fails ? ["acquire", "starting", "release"] : ["acquire", "starting", "send", "send", "release"]);
  }
});

test("a resume whose latest delivery time passes while it waits is never sent", async (t) => {
  // Ready only 10 s after the fire; the latest delivery is 5 s after it.
  const d = await boot(t, { port: { ready: (now) => now >= T0 + HOUR + 10_000 } });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const added = (await d.add(resumeInput(task.task_id, agent_id, { expires_at: iso(T0 + HOUR + 5_000) }))).schedule;
  d.clock.now = T0 + HOUR;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.sends().length, 0);
  assert.ok(!d.ports[0].log.some((e) => e.op === "acquire"), "no takeover either");
  const shown = (await d.service.list({})).schedules.find((r) => r.id === added.id);
  assert.equal(shown.state, "failed");
  assert.equal(shown.outcome_detail, `Prompt was not sent: the latest delivery time passed at ${iso(T0 + HOUR + 5_000)}.`);
});

test("a target that changes after the lease is taken (agent resolved, runtime epoch moved) gets no byte", async (t) => {
  let store;
  let change = null;
  const d = await boot(t, { port: { acquire: async () => { await change?.(); return 3; } } });
  store = d.store;
  const { task } = await seed(store);
  const one = await liveAgent(store, task.task_id);
  const two = await liveAgent(store, task.task_id);
  const a = (await d.add(resumeInput(task.task_id, one.agent_id))).schedule;
  const b = (await d.add(resumeInput(task.task_id, two.agent_id, { fire_at: iso(T0 + HOUR + 60_000) }))).schedule;
  d.clock.now = T0 + HOUR;
  change = () => store.sql("UPDATE agents SET resolution = 'archived' WHERE id = ?", one.agent_id);
  assert.equal(await d.service.runDue(), 1);
  d.clock.now = T0 + HOUR + 60_000;
  change = () => store.sql("UPDATE sessions SET epoch = epoch + 1, runtime_id = 'rt-resumed' WHERE id = ?", two.session.session_id);
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.sends().length, 0, "no byte for either");
  for (const p of d.ports) assert.deepEqual(p.log.map((e) => e.op), ["acquire", "release"]);
  const list = (await d.service.list({})).schedules;
  assert.match(list.find((r) => r.id === a.id).outcome_detail, /^Prompt was not sent: agent .* is archived\.$/);
  assert.match(list.find((r) => r.id === b.id).outcome_detail, /the session was resumed or relaunched/);
});

test("an error after the first byte leaves the resume interrupted, never retried across a restart", async (t) => {
  const d = await boot(t, { port: { refuse: (_seq, text) => (text === "\r" ? "E_HOST_LOST" : null) } });
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id);
  const added = (await d.add(resumeInput(task.task_id, agent_id))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.sends().length, 2, "the paste went, Enter was refused");
  assert.equal((await d.service.list({})).schedules.find((r) => r.id === added.id).state, "claimed");
  assert.equal((await runOf(d.store, added.id)).outcome, "interrupted");

  const again = [];
  const restarted = createScheduleService({
    storage: d.store.storage, now: () => d.clock.now, timers: false, trace: () => {},
    createSession: async () => ({}), deliver: async (req) => { again.push(req); return { outcome: "sent" }; },
  });
  t.after(async () => restarted.close());
  await restarted.start();
  await restarted.idle();
  assert.equal(await restarted.runDue(), 0);
  assert.equal(again.length, 0);
  assert.equal((await runOf(d.store, added.id)).outcome, "interrupted");
});

test("a Kimi launch starts with no start_args, then its prompt is pasted once the TUI is ready", async (t) => {
  const d = await boot(t, { createSession: realLaunch() });
  const { task } = await seed(d.store);
  const added = (await d.add(kimiLaunch(task.task_id))).schedule;
  assert.equal(added.provider, "kimi");
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.launches.length, 1);
  assert.equal(d.launches[0].provider, "kimi");
  assert.equal(d.launches[0].provider_options.start_args, undefined, "the prompt never rides start_args for Kimi");
  assert.equal(d.requests.length, 1);
  assert.equal(d.requests[0].mode, "launch");
  assert.equal(d.requests[0].provider, "kimi");
  const agent = (await d.store.all("SELECT id FROM agents WHERE provider = 'kimi'"))[0];
  const session = (await d.store.all("SELECT id, epoch FROM sessions WHERE agent_id = ?", agent.id))[0];
  assert.deepEqual([d.requests[0].session_id, d.requests[0].runtime_epoch], [session.id, session.epoch]);
  assert.deepEqual(d.sends().map((s) => s.payload), [bracketedPaste("Run the nightly checks.\nThen summarize."), "\r"]);
  const run = await runOf(d.store, added.id);
  assert.equal(run.outcome, "completed");
  assert.match(run.detail, /^Launched the Kimi agent for /);
  assert.equal(run.agent_id, agent.id);
});

test("a Kimi launch whose TUI never shows its input box: launched, prompt not sent, failed", async (t) => {
  const d = await boot(t, { createSession: realLaunch(), port: { ready: () => false } });
  const { task } = await seed(d.store);
  const added = (await d.add(kimiLaunch(task.task_id))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.sends().length, 0);
  const run = await runOf(d.store, added.id);
  assert.equal(run.outcome, "failed");
  assert.match(run.detail, /^Launched the Kimi agent for .*, but its prompt was not sent: the agent was not ready for input\.$/);
  assert.equal((await d.service.list({})).schedules.find((r) => r.id === added.id).state, "failed");
});

test("a Kimi launch whose prompt delivery is unknown stays interrupted and is never re-driven", async (t) => {
  const d = await boot(t, { createSession: realLaunch(), port: { refuse: (_seq, text) => (text === "\r" ? "E_HOST_LOST" : null) } });
  const { task } = await seed(d.store);
  const added = (await d.add(kimiLaunch(task.task_id))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  const run = await runOf(d.store, added.id);
  assert.equal(run.outcome, "interrupted");
  assert.match(run.detail, /but whether its prompt was submitted is unknown\. It will not retry\.$/);
  assert.equal(run.command_id, null, "no command_id: start never re-drives it");

  const calls = [];
  const restarted = createScheduleService({
    storage: d.store.storage, now: () => d.clock.now, timers: false, trace: () => {},
    createSession: async (body) => { calls.push(["create", body]); return {}; },
    deliver: async (req) => { calls.push(["deliver", req]); return { outcome: "sent" }; },
  });
  t.after(async () => restarted.close());
  await restarted.start();
  await restarted.idle();
  assert.deepEqual(calls, []);
  assert.equal((await runOf(d.store, added.id)).outcome, "interrupted");
});

test("a re-driven Kimi launch: an earlier receipt means the prompt may be typed (interrupted); a fresh launch gets it", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const replayedOne = (await d.add(kimiLaunch(task.task_id))).schedule;
  const freshOne = (await d.add(kimiLaunch(task.task_id, { title: "Second", fire_at: iso(T0 + HOUR + 60_000) }))).schedule;
  // Crash window: both claimed with their command_ids, neither launch answered here.
  d.clock.now = T0 + HOUR + 120_000;
  const claimed = await d.store.apply("schedule.claim_due", { now: d.clock.now });
  assert.equal(claimed.launches.length, 2);
  const replayedCommand = claimed.launches.find((f) => f.schedule.id === replayedOne.id).launch.command_id;

  const delivered = [];
  const redriven = createScheduleService({
    storage: d.store.storage, now: () => d.clock.now, timers: false, trace: () => {},
    createSession: async (body) => {
      const { agent_id, session } = await liveAgent(d.store, body.task_id, "kimi");
      const replayed = body.command_id === replayedCommand;
      return { agent_id, session_id: session.session_id, runtime_epoch: 1, created: true, receipt: { command_id: body.command_id, replayed } };
    },
    recordPrompt: async () => {},
    deliver: async (req) => { delivered.push(req); return { outcome: "sent" }; },
  });
  t.after(async () => redriven.close());
  await redriven.start();
  await redriven.idle();
  assert.equal(delivered.length, 1, "only the launch this process started gets the prompt");
  assert.equal(delivered[0].text, "Run the nightly checks.\nThen summarize.", "the prompt is read back from the schedule");
  assert.equal(delivered[0].mode, "launch");
  const replayedRun = await runOf(d.store, replayedOne.id);
  assert.equal(replayedRun.outcome, "interrupted");
  assert.equal(replayedRun.command_id, null);
  assert.equal((await runOf(d.store, freshOne.id)).outcome, "completed");
});

test("a Kimi launch due at start is driven once, so its prompt is typed once (KAI-240)", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const due = (await d.add(kimiLaunch(task.task_id))).schedule;
  const left = (await d.add(kimiLaunch(task.task_id, { title: "Left open", fire_at: iso(T0 + 60_000) }))).schedule;
  d.clock.now = T0 + 120_000;
  await d.store.apply("schedule.claim_due", { now: d.clock.now }); // kairosd stopped after it claimed this one.
  d.clock.now = T0 + HOUR + 1_000;

  const delivered = [], launches = [], agents = new Map();
  const { storage } = d.store;
  const restarted = createScheduleService({
    // The slowest read of open launches: it answers from after the clock's claim whenever the two can overlap.
    storage: { ...storage, apply: storage.apply.bind(storage), query: async (name, args) => {
      if (name === "schedule.open_launches") await new Promise((resolve) => setTimeout(resolve, 100));
      return storage.query(name, args);
    } },
    now: () => d.clock.now, timers: false, trace: () => {},
    // As the launch pipeline answers two callers with one command_id: the same agent, neither marked replayed.
    createSession: async (body) => {
      launches.push(body.command_id);
      if (!agents.has(body.command_id)) agents.set(body.command_id, liveAgent(d.store, body.task_id, "kimi"));
      const { agent_id, session } = await agents.get(body.command_id);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { agent_id, session_id: session.session_id, runtime_epoch: 1, created: true, receipt: { command_id: body.command_id, replayed: false } };
    },
    recordPrompt: async () => {},
    deliver: async (req) => { delivered.push(req.schedule_id); return { outcome: "sent" }; },
  });
  t.after(async () => restarted.close());
  await restarted.start();
  await restarted.idle();
  assert.deepEqual(delivered.toSorted(), [due.id, left.id].toSorted(), "each prompt once");
  assert.equal(launches.length, 2);
  for (const { id } of [due, left]) assert.equal((await runOf(d.store, id)).outcome, "completed");
});

test("add: resumes and Kimi launches are accepted; generic and every earlier refusal still hold", async (t) => {
  const d = await boot(t);
  const { task } = await seed(d.store);
  const { agent_id } = await liveAgent(d.store, task.task_id, "kimi");
  assert.equal((await d.add(resumeInput(task.task_id, agent_id))).schedule.provider, "kimi", "a resume to a Kimi agent");
  assert.equal((await d.add(kimiLaunch(task.task_id))).schedule.state, "pending");
  const refused = (message) => (error) => {
    assert.equal(error.error.code, "E_INVALID_ARGUMENT");
    if (message instanceof RegExp) assert.match(error.error.message, message);
    else assert.equal(error.error.message, message);
    return true;
  };
  // KAI-156: generic is a command schedule now (argv, no prompt).
  await assert.rejects(d.add(kimiLaunch(task.task_id, { provider: "generic" })), refused("A command schedule (provider generic) runs provider_options.argv and takes no prompt."));
  await assert.rejects(d.add(kimiLaunch(task.task_id, { prompt: "a\u0000b" })), refused("the prompt must not contain NUL"));
  await assert.rejects(d.add(resumeInput(task.task_id, agent_id, { prompt: "a\u0000b" })), refused("the prompt must not contain NUL"));
  await assert.rejects(d.add(kimiLaunch(task.task_id, { provider_options: { start_args: ["x"] } })), refused("provider_options.start_args is set from the prompt when the launch fires."));
  await assert.rejects(d.add(kimiLaunch(task.task_id, { fire_at: iso(T0 - 60_000) })), refused(/^The fire time must be in the future, not /));
  await assert.rejects(d.add(resumeInput(task.task_id, agent_id, { expires_at: iso(T0 + 30 * 60_000) })), refused("The latest delivery time must be at or after the fire time."));

  // A kairosd without its input path (deliver: null) still refuses both.
  const bare = await boot(t, { deliver: null });
  const other = await seed(bare.store);
  const live = await liveAgent(bare.store, other.task.task_id);
  await assert.rejects(bare.add(kimiLaunch(other.task.task_id)), refused("A scheduled launch needs provider claude, codex, kimi, copilot, gemini, antigravity, openrouter, or opencode: kairosd cannot deliver a first prompt to Kimi unattended."));
  await assert.rejects(bare.add(resumeInput(other.task.task_id, live.agent_id)), (error) => error.error.code === "E_RESUME_NOT_AVAILABLE");
});

test("KspFailure from createSession still fails a Kimi launch before any delivery", async (t) => {
  const d = await boot(t, { createSession: () => async () => { throw new KspFailure(kspError("E_LAUNCH_UNSUPPORTED", "kimi is not installed")); } });
  const { task } = await seed(d.store);
  const added = (await d.add(kimiLaunch(task.task_id))).schedule;
  d.clock.now = T0 + HOUR + 1_000;
  assert.equal(await d.service.runDue(), 1);
  assert.equal(d.requests.length, 0);
  assert.match((await runOf(d.store, added.id)).detail, /^The launch failed: E_LAUNCH_UNSUPPORTED/);
});
