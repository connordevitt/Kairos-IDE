// SP: pty.spawn exactness, rules 1 to 9, idempotency, and the Unix session (M2 section 7.3).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { CHILD, IS_WINDOWS, NODE, assertClean, baseEnv, cell, childSpawn, mark, shortDir, spawnChild, startHost, uuid } from "../../pty/lib/harness.mjs";
import { processInfo } from "../../pty/lib/proc.mjs";

const CF = "__CF_USER_TEXT_ENCODING";

function observedEnv(reported, sent) {
  const env = { ...reported };
  // GATES.md section 7, child-runtime exception: Node's CoreFoundation adds this on macOS.
  if (process.platform === "darwin" && !(CF in sent)) {
    delete env[CF];
  }
  return env;
}

async function report(c, body) {
  const key = { session_id: body.session_id, runtime_epoch: body.runtime_epoch };
  await c.request("pty.spawn", body);
  await c.subscribe(key);
  await c.waitExit(key, 15_000, "report child exits");
  const text = c.stream(key).text;
  const match = /<<(.*)>>/s.exec(text.replace(/\r\n/g, "\n"));
  assert.ok(match, `report line missing from output: ${text.slice(0, 200)}`);
  return JSON.parse(match[1]);
}

describe("spawn", () => {
  let host;
  let c;
  let dir;
  before(async () => {
    host = await startHost({ model: "none" });
    c = await host.connect();
    dir = shortDir("kspx");
  });
  after(async () => {
    await c.close();
    await host.stop();
    assertClean(null, c);
  });

  const SPX = [
    ["SPX-01", "plain arguments", { args: ["alpha", "beta"] }],
    ["SPX-02", "spaces", { args: ["two words", "  lead and trail  "] }],
    ["SPX-03", "empty arguments", { args: ["", "x", ""] }],
    ["SPX-04", "quotes", { args: ["'single'", '"double"', "mixed'\"q"] }],
    ["SPX-05", "backslashes", { args: ["a\\b", "\\\\server\\share", "end\\"] }],
    ["SPX-06", "shell metacharacters stay literal", { args: ["$HOME", "*", "a;b|c&d", "`id`", "$(id)"] }],
    ["SPX-07", "leading dashes", { args: ["-", "--", "-n", "--flag=value"] }],
    ["SPX-08", "tab and newline inside an argument", { args: ["a\tb", "line1\nline2"] }],
    ["SPX-09", "CJK", { args: ["漢字", "かな", "한글"] }],
    ["SPX-10", "astral and ZWJ emoji", { args: ["😀", "👩‍💻", "🏳️‍🌈"] }],
    ["SPX-11", "NFC and NFD stay distinct", { args: ["é", "é"] }],
    ["SPX-12", "RTL and bidi control", { args: ["مرحبا", "‮abc"] }],
    ["SPX-13", "long argument", { args: ["L".repeat(32_768)] }],
    ["SPX-14", "many arguments", { args: Array.from({ length: 256 }, (_, i) => `a${i}`) }],
    ["SPX-15", "cwd with spaces", { cwd: "dir with spaces" }],
    ["SPX-16", "cwd Unicode NFC", { cwd: "café-漢字" }],
    ["SPX-17", "cwd Unicode NFD", { cwd: "café" }],
    ["SPX-18", "cwd case preserved", { cwd: "MixedCase" }],
    ["SPX-19", "environment values", { env: { UNICODE_VALUE: "värde-値-😀", WITH_EQUALS: "a=b=c", EMPTY_VALUE: "" } }],
    ["SPX-20", "minimal environment", { minimal: true }],
    ["SPX-21", "large environment", { env: { ...Object.fromEntries(Array.from({ length: 199 }, (_, i) => [`K_VAR_${i}`, `value-${i}`])), BIG_VALUE: "v".repeat(16_384) } }],
    ["SPX-22", "smallest size", { cols: 1, rows: 1 }],
    ["SPX-23", "largest size", { cols: 500, rows: 200 }],
    ["SPX-24", "other size and TERM", { cols: 132, rows: 43, env: { TERM: "dumb" } }],
    ["SPX-25", "argv[0] resolves through env.PATH", { bare: true }],
  ];

  test("SP-01 [M2 §7.3, M2-C16] the child observes argv, cwd, env, and size exactly (GATES.md section 7)", async (t) => {
    for (const [id, title, spec] of SPX) {
      await t.test(`${id} ${title}`, async () => {
        const cwd = spec.cwd ? join(dir, spec.cwd) : dir;
        mkdirSync(cwd, { recursive: true });
        let env = spec.minimal ? { TERM: "xterm-256color", PWD: cwd, PATH: process.env.PATH } : baseEnv(cwd, spec.env ?? {});
        let argv0 = NODE;
        if (spec.bare) {
          const bin = join(dir, "bin-first");
          mkdirSync(bin, { recursive: true });
          if (!existsSync(join(bin, "node"))) {
            symlinkSync(NODE, join(bin, "node"));
          }
          env = { ...env, PATH: `${bin}:/usr/bin:/bin` };
          argv0 = "node";
        }
        const markArg = mark();
        const args = spec.args ?? ["x"];
        const body = {
          session_id: uuid(),
          runtime_epoch: 1,
          cols: spec.cols ?? 80,
          rows: spec.rows ?? 24,
          argv: [argv0, CHILD, "report", ...args, markArg],
          cwd,
          env,
          lease_gen: 1,
        };
        const seen = await report(c, body);
        assert.equal(seen.argv0, argv0, `${id} M2 §7.3: argv[0]`);
        assert.deepEqual(seen.args, args, `${id} M2 §7.3: arguments byte for byte`);
        assert.equal(seen.cwd, cwd, `${id} M2 §7.3: cwd`);
        assert.deepEqual(observedEnv(seen.env, env), env, `${id} M2 §7.3 rule 1: environment exactly, adding and inheriting nothing`);
        assert.equal(seen.cols, body.cols, `${id} M2 §7.3: initial cols`);
        assert.equal(seen.rows, body.rows, `${id} M2 §7.3: initial rows`);
      });
    }
    await t.test("SPX-26 environment byte-exact through /usr/bin/env", { skip: IS_WINDOWS ? "Unix only" : false }, async () => {
      const env = baseEnv(dir, { UNICODE_VALUE: "värde-値-😀", WITH_EQUALS: "a=b=c", EMPTY_VALUE: "" });
      const key = { session_id: uuid(), runtime_epoch: 1 };
      await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv: ["/usr/bin/env", "-0"], cwd: dir, env, lease_gen: 1 });
      await c.subscribe(key);
      await c.waitExit(key);
      // Environment records need an unambiguous delimiter before terminal newline processing.
      const output = c.stream(key).output;
      assert.ok(output.length > 0 && output[output.length - 1] === 0, "environment output ends in NUL");
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
      const lines = text.slice(0, -1).split("\0");
      assert.ok(lines.length > 0 && lines.every((line) => line.length > 0 && line.indexOf("=") > 0), "environment records have nonempty keys");
      const keys = lines.map((line) => line.slice(0, line.indexOf("=")));
      assert.equal(new Set(keys).size, keys.length, "environment records have unique keys");
      const seen = Object.fromEntries(lines.map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
      assert.deepEqual(seen, env, "M2 §7.3 rule 1: the host adds and inherits nothing");
    });
  });

  test("SP-02 [M2 §7.3 rule 1] env without TERM, or with PWD unequal to cwd, is E_INVALID_ARGUMENT", async () => {
    const noTerm = childSpawn("exit", ["0"], { cwd: dir, env: { PWD: dir, PATH: "/usr/bin" } });
    await c.expectError("pty.spawn", noTerm, "E_INVALID_ARGUMENT", "M2 §7.3 rule 1 TERM");
    const badPwd = childSpawn("exit", ["0"], { cwd: dir, env: { TERM: "dumb", PWD: "/elsewhere", PATH: "/usr/bin" } });
    await c.expectError("pty.spawn", badPwd, "E_INVALID_ARGUMENT", "M2 §7.3 rule 1 PWD");
    const noPwd = childSpawn("exit", ["0"], { cwd: dir, env: { TERM: "dumb", PATH: "/usr/bin" } });
    await c.expectError("pty.spawn", noPwd, "E_INVALID_ARGUMENT", "M2 §7.3 rule 1 PWD missing");
  });

  test("SP-03 [M2 §7.3 rule 2, §2.3] non-UTF-8 argv or cwd is refused before spawn", async () => {
    const badArg = childSpawn("exit", ["\ud800"], { cwd: dir });
    await c.expectError("pty.spawn", badArg, "E_INVALID_ARGUMENT", "M2 §7.3 rule 2 lone surrogate in argv");
    const badCwd = childSpawn("exit", ["0"], { cwd: `${dir}/\udc80` });
    badCwd.env.PWD = badCwd.cwd;
    await c.expectError("pty.spawn", badCwd, "E_INVALID_ARGUMENT", "M2 §7.3 rule 2 lone surrogate in cwd");
    const list = await c.request("session.list", {});
    assert.ok(!list.sessions.some((s) => s.session_id === badArg.session_id), "a refused spawn creates no row");
  });

  test("SP-04 [M2 §7.3 rule 5] a missing cwd or unresolvable argv[0] moves the session to failed with E_SPAWN_FAILED", async () => {
    const missing = childSpawn("exit", ["0"], { cwd: join(dir, "does-not-exist") });
    const error = await c.expectError("pty.spawn", missing, "E_SPAWN_FAILED", "M2 §7.3 rule 5 cwd");
    assert.equal(typeof error.details?.os_error, "string");
    const notFound = { ...childSpawn("exit", ["0"], { cwd: dir }), argv: ["kairos-no-such-binary-x"] };
    await c.expectError("pty.spawn", notFound, "E_SPAWN_FAILED", "M2 §7.3 rule 5 PATH");
    const notExec = { ...childSpawn("exit", ["0"], { cwd: dir }), argv: [CHILD] };
    if (!IS_WINDOWS) {
      await c.expectError("pty.spawn", notExec, "E_SPAWN_FAILED", "M2 §7.3 rule 5 not executable");
    }
    const list = await c.request("session.list", {});
    const row = list.sessions.find((s) => s.session_id === missing.session_id);
    assert.equal(row?.state, "failed", "M2 §6: failed rows stay visible");
    assert.equal(row.pid, null);
  });

  test("SP-05 [M2 §7.3 idempotency] same key and parameters return created:false; different parameters E_SPAWN_CONFLICT", async () => {
    const body = childSpawn("sleep", [], { cwd: dir });
    const key = { session_id: body.session_id, runtime_epoch: 1 };
    const [first, concurrent] = await Promise.all([c.request("pty.spawn", body), c.request("pty.spawn", body)]);
    assert.equal(first.created, true);
    assert.equal(concurrent.created, false, "M2 §6: a repeat waits for the outcome and does not spawn twice");
    assert.equal(concurrent.pid, first.pid);
    const again = await c.request("pty.spawn", body);
    assert.equal(again.created, false);
    assert.equal(again.state, "running");
    await c.expectError("pty.spawn", { ...body, cols: 81 }, "E_SPAWN_CONFLICT", "M2 §7.3 different parameters");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
    await c.subscribe(key);
    await c.waitExit(key);
    const afterExit = await c.request("pty.spawn", body);
    assert.equal(afterExit.created, false, "M2 §6: exited row answers created:false");
    assert.equal(afterExit.state, "exited");
  });

  test("SP-06 [M2 §7.3 rules 7 and 8, §5.1 resume] epochs: live earlier runtime conflicts, lower is stale, resume after exit works", async () => {
    const body = childSpawn("sleep", [], { cwd: dir });
    const key = { session_id: body.session_id, runtime_epoch: 1 };
    await c.request("pty.spawn", body);
    await c.expectError("pty.spawn", { ...body, runtime_epoch: 2 }, "E_SPAWN_CONFLICT", "M2 §7.3 rule 7 live earlier runtime");
    await c.request("pty.terminate", { ...key, grace_ms: 0 });
    await c.subscribe(key);
    await c.waitExit(key);
    const resumed = await c.request("pty.spawn", { ...body, runtime_epoch: 2 });
    assert.equal(resumed.created, true, "M2 §5.1: a resume is a new runtime generation");
    await c.expectError("pty.spawn", { ...body, runtime_epoch: 1, cols: 99 }, "E_STALE_EPOCH", "M2 §7.3 rule 8 lower epoch");
    await c.expectError("pty.resize", { ...key, cols: 90, rows: 20, lease_gen: 1 }, "E_SESSION_EXITED", "M2 §6 exited row stays addressable at its epoch");
    await c.request("session.release", key);
    await c.expectError("pty.resize", { ...key, cols: 90, rows: 20, lease_gen: 1 }, "E_STALE_EPOCH", "M2 §6 released key at a known session_id");
    await c.request("pty.terminate", { session_id: key.session_id, runtime_epoch: 2, grace_ms: 0 });
    await c.subscribe({ session_id: key.session_id, runtime_epoch: 2 });
    await c.waitExit({ session_id: key.session_id, runtime_epoch: 2 });
    // A failed row retries as a new runtime at the same key.
    const failing = childSpawn("exit", ["0"], { cwd: join(dir, "missing-for-retry") });
    await c.expectError("pty.spawn", failing, "E_SPAWN_FAILED", "fixture");
    mkdirSync(failing.cwd, { recursive: true });
    const retried = await c.request("pty.spawn", failing);
    assert.equal(retried.created, true, "M2 §6: pty.spawn on a failed key retries as a new runtime");
  });

  // KAI-166: launchd starts the host with a soft open-file limit of 256 and a session holds about 3.4
  // descriptors, so a host that kept that limit failed spawns with EMFILE near 70 sessions. This
  // runner is Node, which raises its own limit, so SP-07's host never saw 256. Here the host starts
  // at 64 files: 40 sessions need about 140. Each session gets the starting limit back (the Rust
  // host's fdlimit.rs; Node raises its limit before any host code runs, so the Node candidate's
  // sessions inherit the raised one and only the Rust host's restore is checked).
  test("SP-07b [M2 §4.4 max_sessions] a host started with a 64-file soft limit runs 40 sessions, each started at that limit", { skip: IS_WINDOWS, timeout: 120_000 }, async () => {
    // -S: only the soft limit, as launchd sets it; the hard limit stays where it was (unlimited under launchd).
    const low = await startHost({ model: "none", wrap: ["/bin/sh", "-c", 'ulimit -S -n 64 && exec "$@"', "sh"] });
    const lc = await low.connect();
    const keys = [];
    try {
      for (let i = 0; i < 40; i += 1) {
        const body = { ...childSpawn("sleep", [], { cwd: dir }), argv: ["/bin/sleep", "300"] };
        const answer = await lc.request("pty.spawn", body);
        assert.equal(answer.created, true, `session ${i + 1} of 40 started`);
        keys.push({ session_id: body.session_id, runtime_epoch: 1 });
      }
      const probe = { ...childSpawn("sleep", [], { cwd: dir }), argv: ["/bin/sh", "-c", "echo LIMIT=$(ulimit -n)"] };
      const key = { session_id: probe.session_id, runtime_epoch: 1 };
      await lc.request("pty.spawn", probe);
      await lc.subscribe(key);
      await lc.waitExit(key, 15_000, "the limit probe exits");
      const shown = /LIMIT=(\d+)/.exec(lc.stream(key).text);
      assert.ok(shown, `the probe printed its limit: ${lc.stream(key).text.slice(0, 200)}`);
      if (cell() === "rust") {
        assert.equal(shown[1], "64", "a session starts with the open-file limit the host started with");
        const raised = low.log().split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((line) => line.event === "open_file_limit");
        assert.ok(raised && raised.before === 64 && raised.after > 64, `the host logged its raise: ${JSON.stringify(raised)}`);
      }
    } finally {
      for (const k of keys) await lc.request("pty.terminate", { ...k, grace_ms: 0 }).catch(() => {});
      lc.close();
      await low.stop();
    }
  });

  // KAI-178: the ceiling is 400 (HS checks the table). Filling it would take most of macOS's 511 PTYs,
  // which every app on the computer shares, so a host started with a lower `--max-sessions` is filled
  // instead: the check is the same one, and 70 is past the 64 this host used to stop at.
  test("SP-07 [M2 §4.4 max_sessions] a host runs sessions up to its cap, past the old 64, and the next is E_LIMIT_SESSIONS, retryable", { skip: IS_WINDOWS, timeout: 120_000 }, async () => {
    const cap = 70;
    const capped = await startHost({ model: "none", args: ["--max-sessions", String(cap)] });
    const cc = await capped.connect();
    const sleeper = () => ({ ...childSpawn("sleep", [], { cwd: dir }), argv: ["/bin/sleep", "300"] });
    const keys = [];
    try {
      assert.equal(cc.welcome.limits.max_sessions, cap, "the welcome states the cap in force");
      for (let i = 0; i < cap; i += 1) {
        const body = sleeper();
        assert.equal((await cc.request("pty.spawn", body)).created, true, `session ${i + 1} of ${cap} started`);
        keys.push({ session_id: body.session_id, runtime_epoch: 1 });
      }
      const error = await cc.expectError("pty.spawn", sleeper(), "E_LIMIT_SESSIONS", "M2 §4.4 max_sessions");
      assert.equal(error.retryable, true);
      // A slot that frees is usable again.
      await cc.request("pty.terminate", { ...keys[0], grace_ms: 0 });
      for (let i = 0; ; i += 1) {
        const { sessions } = await cc.request("session.list", {});
        if (sessions.some((s) => s.session_id === keys[0].session_id && s.state === "exited")) break;
        assert.ok(i < 400, "the terminated session ended");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const next = sleeper();
      assert.equal((await cc.request("pty.spawn", next)).created, true, "the freed slot takes a new session");
      keys.push({ session_id: next.session_id, runtime_epoch: 1 });
    } finally {
      for (const key of keys) await cc.request("pty.terminate", { ...key, grace_ms: 0 }).catch(() => {});
      cc.close();
      await capped.stop();
    }
  });

  test("SP-07c [M2 §3 --max-sessions, --max-rows] the flags can only lower their limits; anything else exits 12", async () => {
    for (const [flag, bad] of [["--max-sessions", "0"], ["--max-sessions", "401"], ["--max-sessions", "-1"], ["--max-sessions", "+70"], ["--max-sessions", "many"], ["--max-rows", "0"], ["--max-rows", "513"]]) {
      const host = await startHost({ model: "none", args: [flag, bad], wait: false });
      const { code } = await host.exited;
      await host.stop();
      assert.equal(code, 12, `${flag} ${bad}`);
    }
  });

  // KAI-178: past the row budget a new live session costs the oldest exit record, at the spawn and not
  // at the next exit, or 400 live sessions beside 256 records would pass one session.list frame.
  test("SP-07d [M2 §4.4 row budget] a spawn drops the oldest exit records at once when the rows would pass the budget", { skip: IS_WINDOWS, timeout: 60_000 }, async () => {
    const host = await startHost({ model: "none", args: ["--max-rows", "4"] });
    const hc = await host.connect();
    const live = [];
    const rows = async () => (await hc.request("session.list", {})).sessions;
    const exits = async () => (await rows()).filter((s) => s.state === "exited").map((s) => s.session_id);
    try {
      const ended = [];
      for (let i = 0; i < 3; i += 1) {
        const body = { ...childSpawn("sleep", [], { cwd: dir }), argv: ["/usr/bin/true"] };
        await hc.request("pty.spawn", body);
        for (let n = 0; !(await exits()).includes(body.session_id); n += 1) {
          assert.ok(n < 400, "the short session ended");
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        ended.push(body.session_id);
      }
      for (const kept of [ended, ended.slice(1), ended.slice(2), []]) {
        const body = { ...childSpawn("sleep", [], { cwd: dir }), argv: ["/bin/sleep", "300"] };
        assert.equal((await hc.request("pty.spawn", body)).created, true);
        live.push({ session_id: body.session_id, runtime_epoch: 1 });
        assert.deepEqual((await exits()).sort(), [...kept].sort(), `${live.length} live sessions keep ${kept.length} exit records`);
      }
      const listed = await rows();
      assert.equal(listed.length, 4);
      // The frame-size unit tests assume exactly these fields in a row.
      const { $defs } = JSON.parse(readFileSync(new URL("../../../packages/ksp/schema/pty/v1/common.schema.json", import.meta.url), "utf8"));
      const fields = $defs.SessionSummary.allOf.flatMap((part) => Object.keys((part.$ref ? $defs[part.$ref.split("/").at(-1)] : part).properties));
      assert.deepEqual(Object.keys(listed[0]).sort(), fields.sort(), "a session row carries the schema's fields and no others");
    } finally {
      for (const key of live) await hc.request("pty.terminate", { ...key, grace_ms: 0 }).catch(() => {});
      hc.close();
      await host.stop();
    }
  });

  test("SP-08 [M2 §4.4, §7.3] out-of-range values are E_INVALID_ARGUMENT", async () => {
    const cases = [
      [{ cols: 0 }, "cols 0"],
      [{ cols: 501 }, "cols 501"],
      [{ rows: 0 }, "rows 0"],
      [{ rows: 201 }, "rows 201"],
      [{ runtime_epoch: 0 }, "runtime_epoch 0"],
      [{ lease_gen: 0 }, "lease_gen 0"],
      [{ argv: [] }, "empty argv"],
      [{ cwd: "relative/path", env: baseEnv("relative/path") }, "relative cwd"],
    ];
    for (const [patch, clause] of cases) {
      await c.expectError("pty.spawn", { ...childSpawn("exit", ["0"], { cwd: dir }), ...patch }, "E_INVALID_ARGUMENT", `M2 §7.3 ${clause}`);
    }
  });

  test("SP-09 [M2 §7.3 rule 4, §11] on Unix the child leads its own foreground process group, with the PTY as its terminal, in a session led by the child or a host-owned keeper", { skip: IS_WINDOWS ? "Unix only" : false }, async () => {
    const child = await spawnChild(c, "pgid", [], { cwd: dir });
    const output = await c.waitOutput(child.key, /PID(\d+);/);
    const pid = Number(output[1]);
    assert.equal(pid, child.response.pid, "spawn response pid is the child's pid");
    const info = await processInfo(pid);
    assert.equal(info.pgid, pid, "M2 §7.3 rule 4: process group equals the child's pid");
    assert.notEqual(info.tty, "??", "M2 §11: the PTY is the controlling terminal");
    assert.match(info.stat, /\+/, "M2 §7.3 rule 4: the child's group is the terminal's foreground group");
    // Checked from the process table, not from anything the host reports about itself.
    if (!/s/.test(info.stat)) {
      const keeper = await processInfo(info.ppid);
      assert.ok(keeper, `M2 §7.3 rule 4: the child (stat ${info.stat}) leads no session, and its parent ${info.ppid} is gone`);
      assert.match(keeper.stat, /s/, "M2 §7.3 rule 4: a child that leads no session has the session leader as its parent (the keeper)");
      assert.equal(keeper.tty, info.tty, "M2 §7.3 rule 4: the keeper leads the session whose terminal is the child's");
      assert.equal(keeper.ppid, host.pid, "M2 §7.3 rule 4: the keeper is the host's own child, not a leader the host did not spawn");
    }
    await c.request("pty.terminate", { ...child.key, grace_ms: 0 });
    await c.waitExit(child.key);
  });

  test("SP-10 [M2 §11, §2.3 Native PTY] zsh and bash run interactively and report their exit codes", { skip: IS_WINDOWS ? "Phase P: PowerShell and cmd" : false }, async () => {
    for (const shell of ["/bin/zsh", "/bin/bash"]) {
      if (!existsSync(shell)) {
        assert.fail(`${shell} is missing; zsh and bash are required on this OS (R6)`);
      }
      const key = { session_id: uuid(), runtime_epoch: 1 };
      const env = { ...baseEnv(dir), PS1: "$ ", HISTFILE: "/dev/null" };
      const argv = shell.endsWith("zsh") ? [shell, "-f", "-i"] : [shell, "--norc", "--noprofile", "-i"];
      await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv, cwd: dir, env, lease_gen: 1 });
      await c.subscribe(key);
      c.input(key, 1, 1, "echo kairos-$((40+2))\r");
      await c.waitOutput(key, "kairos-42", 10_000, `${shell} runs a command`);
      c.input(key, 2, 1, "exit 7\r");
      const exit = await c.waitExit(key, 10_000, `${shell} exits`);
      assert.equal(exit.exit.exit_code, 7, `${shell} exit code`);
      assert.equal(exit.exit.reason, "exited");
    }
  });

  test("SP-11 [M2 §7.7] session.state reaches the controller on every state change", async () => {
    const from = c.events.length;
    const child = await spawnChild(c, "exit", ["3"], { cwd: dir });
    await c.waitExit(child.key);
    await c.waitEvent("session.state", (b) => b.session_id === child.key.session_id && b.state === "exited", 5_000, "session.state exited", from);
    const states = c.events.slice(from).filter((e) => e.type === "session.state" && e.body.session_id === child.key.session_id).map((e) => e.body.state);
    assert.ok(states.includes("running"), `M2 §7.7: states seen ${states}`);
    assert.ok(states.includes("exited"));
    const final = c.events.slice(from).reverse().find((e) => e.type === "session.state" && e.body.session_id === child.key.session_id);
    assert.equal(final.body.exit.exit_code, 3);
  });
});
