# PTY host conformance gates (`pty-conformance`)

**Status:** frozen 2026-11-10 by KAI-006, before any candidate host ran. Git history proves the order (KAI-006 SC1).

**Change rule.** A gate, threshold, workload, or trace row changes only through a new commit to this file. The commit message and a `## Change log` entry below both carry the reason. A change made after a candidate result exists also needs a `HUMAN REVIEW` entry in the KAI-006 agent log. Loosening a threshold to make a candidate pass is never a valid reason.

**Sources.** [M2](../../docs/modules/m2-pty-host.md) section 14 (criteria M2-C1 to M2-C22), the [master plan](../../docs/technical-design-master-plan.md) §2.3, §5.1, §5.2, and §9, and the KAI-006 task plan (SC1 to SC16, R1 to R9). Where this file and M2 disagree, M2 wins, and the disagreement is a defect in this file.

## 1. Cells

A cell is one candidate on one OS. A missing cell is a failure, never N/A (SC3).

| Cell | Candidate | OS | Phase |
|---|---|---|---|
| `node/macos` | node-pty 1.2.0-beta.18 host (1.1.0 before amendment 1A, 2026-11-12), `services/kairos-pty/src/` | macOS 15+ arm64, Mac16,8 | 0 |
| `rust/macos` | portable-pty 0.9.0 host, `services/kairos-pty/rust/` | macOS 15+ arm64, Mac16,8 | 0 |
| `node/windows`, `rust/windows` | as above | Windows 11 x64 | P.2 |
| `node/ubuntu-24.04`, `rust/ubuntu-24.04` | as above | Ubuntu 24.04 x64 | P.2 |
| `node/ubuntu-26.04`, `rust/ubuntu-26.04` | as above | Ubuntu 26.04 x64 | P.2 |

Both Phase 0 cells run on one suite commit. The Rust cells stay unless the maintainer amends the ratified decision.

## 2. Suite rules

- **R1: host-agnostic.** The suite selects a host only by configuration: `KAIROS_PTY_HOST=node|rust|fake:<fault>`. No test reads `host.impl` to change its behavior. The only per-candidate fact is in the gate table below (G15).
- **R2: like with like.** Both hosts run out of process, behind the same M2 framing, limits, and workload. The driver checks that `host.welcome.limits` equals M2 section 4.4 exactly.
- **Black box.** The driver reaches a host only through its endpoint, its command line, its log file, and the OS process table. It decodes frames with its own codec in `conformance/pty/lib/`, not the product codec, so one codec bug cannot hide in both sides.
- **Children are Node scripts.** Test children live in `conformance/pty/children/` and run on the pinned Node, so the same workload runs on every OS. Interactive-shell tests add zsh and bash on Unix and PowerShell and cmd on Windows (Phase P).
- **Markers, not PIDs.** Every child gets an argument `--kairos-mark=<uuid>` and passes it to its descendants. The orphan scan finds survivors by that marker in the process table.
- **No sleeps as synchronization.** Tests wait on events with bounded timeouts. A timeout failure names the clause it waited for.
- **Failure names the clause.** Every test name starts with its ID and the M2 clause, for example `EX-04 [M2 §7.6 step 3]`.
- **Every frame is audited.** The driver validates every frame the host sends against M2 section 4. An invalid frame, or any `E_INTERNAL`, fails the test that saw it (AU-01).
- **Result format.** Every stress, timing, and comparison run writes one KAI-004 v1 result (`benchmarks/result-schema/result.v1.schema.json`) under `benchmarks/results/pty-conformance/`. Raw samples, never summaries.
- **Machine safety.** Stress, repeat, timing, and comparison runs go through `pnpm run heavy`, one at a time. The functional suite runs inside `pnpm test`.

## 3. Required gates

Every required gate is pass or fail per cell. "Runs" means independent invocations of the stated command; a gate passes only when every run passes. No conclusion rests on a single run.

| Gate | Criterion | Task SC | Workload | Threshold | Runs | Timing |
|---|---|---|---|---|---|---|
| G1 | Functional contract, M2-C1, M2-C13, M2-C16, R3 to R6 | SC2 | Every test in `conformance/test/pty/` | Zero failures. Zero skips, except tests marked for another OS | 1 per suite commit | No |
| G2 | Results repeat, M2-C17 | SC5 | 20 consecutive functional suite runs | Zero failures across all 20 | 20 | No |
| G3 | No output lost at exit, M2-C3 | SC6 | 1,000 short-lived children; payload sizes cycle 0, 1, 4,095, 4,096, 65,536, 262,144, and 1,048,576 bytes | 1,000 of 1,000 payloads arrive complete, in order, before `stream.exit` | 3 | No |
| G4 | Flood memory bounded, M2-C4 | SC7 | 30 sessions flooding 10 min, one lossy subscriber each, `--model process` with the fake model in `apply` mode | Host footprint RSS, sampled every 1 s, never above 200 MiB. The footprint is the host plus its session keepers: direct children that lead a terminal session and carry no run mark. Growth over the final 5 min under 1% (section 5). `kairos-term` and the commands under test excluded. The per-process breakdown at the peak is recorded. | 3 | No |
| G5 | Focused session not starved, M2-C5 | SC8 | 29 sessions flooding plus 1 focused echo session; n = 1,000 echoes | p95 input-to-echo at the host boundary at or under 15 ms | 3 | Yes |
| G6 | Cancellation responsive, M2-C6 | SC9 | `pty.terminate` with `grace_ms` 1,000 on a flooding child that ignores SIGHUP and SIGTERM and owns two generations of descendants; n = 300 | p99 terminate-to-tree-gone at or under 2,000 ms on macOS. Zero orphans, grandchildren included. | 3 | Yes (p99); the orphan count also runs functionally in EX-04 |
| G7 | Resources do not leak, M2-C7 | SC10 | 1,000 spawn and terminate cycles | Descriptors and threads at cycle 1,000 at or under the cycle-100 count plus 5%. Zombies zero at every 100-cycle checkpoint. | 3 | No |
| G8 | Backpressure loses no bytes, M2-C10 | SC15 | `lossless` reader stalled past `ring_high` for 2 s, then resumed; 64 MiB stream. Once with `--model none`, once with the fake model stalled. | SHA-256 of received payload equals the child's. `seq` contiguous. `reads_paused: true` observed. `unapplied_bytes` never above `ring_bytes`. | 3 | No |
| G9 | Host outlives its driver, M2-C11 | SC16 | Driver process killed by SIGKILL mid-session with 4 sessions emitting counters | Sessions still `running`. A new driver at `controller_epoch + 1` resumes each from its last seen `seq + 1` with contiguous `seq` and counters. | 3 | No |
| G10 | Ordering under interleaving, M2-C2 | R4 | 30 sessions, 1,000 resizes each, output flowing | Zero `seq` gaps or reorders; every resize's `seq` precedes output the child wrote after observing it | 3 | No |
| G11 | Slow viewer never stalls an agent, M2-C12 | KAI-010 SC2 | Child writes 64 KiB every 100 ms with timestamps; `lossy` reader stalled 10 s | Child's largest gap between writes under 1,000 ms. Every lost range produces `stream.overrun`; no silent skip. | 3 | No |
| G12 | Fencing refuses stale actors, M2-C13 | KAI-010 SC4 | 1,000 randomized attempts across stale `runtime_epoch`, lower `controller_epoch`, and stale `lease_gen` | 100% refused with the specified code; zero side effects | 3 | No |
| G13 | Input bounded, M2-C21 | R5 | 64 MiB of input sent to a child that reads nothing | Host RSS stays at or under 200 MiB, or excess is refused with `E_INPUT_WINDOW`. Never both unbounded and accepted. | 3 | No |
| G14 | Exit flags truthful, M2-C22 | SC6 | n = 100 each: a descendant writing 500 ms after the child exits; a child exiting while reads are paused; the same with a writer that keeps SIGHUP's default action (its count is a lower bound from completed writes) | `output_complete` is never `true` when the received bytes are shorter than the bytes written. Bytes delivered recorded. | 3 | No |
| G15 | node-pty on its thread, M2-C19 | R8 | Every functional and stress run | Host log shows `pty_thread_guard` enabled and zero `pty_thread_violation` lines. Applies to `node/*` cells; a host without node-pty logs the guard as `enabled: false` and is exempt. | Every run | No |
| G16 | Suite can fail, M2-C18 | SC4 | Each fault in section 6, against each Phase 0 cell | Each fault fails at least one of its named tests; output committed as evidence | 1 per fault per cell | No |

**Deferred to Phase P (held, not deleted).** The suite keeps the ability to run them unchanged.

| Gate | Criterion | Task SC | Phase P item |
|---|---|---|---|
| G17 | ConPTY teardown cannot hang, M2-C8: 500 cycles during output, 5 s watchdog, includes a build before 26100 | SC11 | P.2 |
| G18 | Windows host outlives its launcher, M2-C9 | SC12 | P.2 |
| G19 | Linux compiles node-pty from source, M2-C20 | SC14 | P.2 |
| G20 | Windows specifics: handle and channel lifecycle, PowerShell and cmd, console control, leftover console hosts | R7 | P.2 |
| G21 | Every macOS gate above repeats on Windows 11 and both Ubuntu lanes; G3 compares parsed text on Windows; G6 allows 5 s on Windows | SC3 | P.2 |

**Not in this suite.** M2-C14 (access as a second OS user) and M2-C15 (100 paced `kairos-term` kills) belong to `conformance/survival/` (KAI-010). The functional model tests MO-05 and MO-06 cover one crash and the `failed` path here.

## 4. Informational metrics (R9)

These never pass or fail a cell. They feed the selection memo. Each is recorded with at least 5 runs per cell, raw samples kept. "Equal tuning effort" is recorded in the memo: each candidate gets the same review passes and the same profiling budget.

| Metric | Definition | Unit |
|---|---|---|
| Fixed memory | Host RSS after `host.welcome` with zero sessions, `--model none` | MiB |
| Memory per session | Slope of host RSS across 1, 10, and 30 idle shells, `--model none` | MiB per session |
| Idle CPU | Host CPU time over 5 min with 30 idle shells, divided by wall time | % of one core |
| Throughput, single | One session writing 256 MiB, one `lossy` subscriber reading at full speed | MiB/s at the host boundary |
| Throughput, aggregate | 30 sessions writing 32 MiB each, one `lossy` subscriber each on one connection. Bytes written divided by the time to the last `session.state` `exited`; the result also records the bytes the reader received and its overrun count | MiB/s total at the host boundary |
| Startup | Process exec to `host.welcome` received; 20 samples | ms |
| Package size added | Node: installed `node-pty` for the platform plus host `dist/`. Rust: stripped release binary. Node itself is excluded for both, because `kairos-term` needs it under D1. | bytes |
| Integration code size | Non-blank, non-comment source lines the host needs beyond its PTY library, including any codec, schema validator, and build script it uses. Tests excluded. | lines |
| Exit bytes delivered | G14's late-writer bytes delivered before `stream.exit`, per case | bytes |
| Echo latency under load | G5 samples, reported in full | ms |
| Terminate latency | G6 samples, reported in full | ms |

## 5. Measurement definitions

- **Flooding.** A flooding child writes 65,536-byte blocks of printable ASCII as fast as the PTY accepts them, until it is ended.
- **RSS.** Read from outside the host: `ps -o rss= -p <pid>` on Unix, `Get-Process` working set on Windows (Phase P). Sampled every 1,000 ms.
- **Growth over the final 5 minutes (G4).** Let A be the median of the ten samples ending at minute 5, and B the median of the last ten samples. Growth is (B - A) / A.
- **Descriptors and threads (G7).** Unix: `lsof -p <pid>` row count minus its header, and thread count from `ps -M -p <pid>` on macOS or `/proc/<pid>/task` on Linux. Windows (Phase P): `Get-Process` handle and thread counts. Read with no session live.
- **Zombies (G7, EX-10).** Process-table rows in state `Z` whose parent is the host.
- **Orphans (G6, EX-04).** Process-table rows whose command line carries the session's `--kairos-mark`, still present when the check runs. The check runs after `stream.exit` arrives, then again 500 ms later.
- **Tree gone (G6).** Time from writing the `pty.terminate` frame to the first moment both `stream.exit` has arrived and the orphan scan is empty.
- **Echo latency (G5).** Monotonic time from writing an `input` frame carrying a unique 8-byte token, to reading the `output` frame that contains it. The child echoes in raw mode. The 29 flooding sessions each have a `normal` `lossy` subscription; the echo session is `focused`.
- **Timing gates** (G5, G6) count only inside `python3 benchmarks/preflight/mac_quiet_preflight.py --report <out.json> -- <command>`, in the 1:00 to 8:00 AM EDT quiet window, with agents stopped. A busy-machine timing is never evidence. The exact commands are committed in `conformance/pty/TIMING.md` before the first quiet run.

## 6. Fault-injecting fake host (SC4, G16)

`conformance/pty/fake-host/` is a frame-level proxy. It speaks M2 to the driver, forwards to a real candidate host, and injects one fault. Because it sits at the IPC boundary, it works in front of either candidate unchanged. Select it with `KAIROS_PTY_HOST=fake:<fault>`; the candidate behind it comes from `KAIROS_PTY_FAKE_BACKEND` (default `node`).

| Fault | What it does | Must fail at least one of |
|---|---|---|
| `drop-final-chunk` | Holds each session's newest `output` frame and drops it when `stream.exit` arrives, renumbering later `seq` so no gap shows | EX-07, STR-C03 |
| `reorder-resize` | Delivers each `stream.resize` after the next `output` frame, swapping their `seq` | RS-02, STR-C02 |
| `leak-child` | Starts one extra process carrying the session's marker for every spawn and never ends it | EX-04, STR-C06 |
| `ignore-pause` | Acknowledges the host itself so it never pauses, and keeps only `ring_bytes` of unread output per session, overwriting the oldest | ST-06, STR-C10 |
| `hang-terminate` | Answers `pty.terminate` but never forwards it | EX-03, EX-04 |

## 7. Spawn fixture list (M2-C16, at least 20 cases)

Every case spawns `children/report.mjs`, which prints its `argv0`, arguments, `cwd`, environment, and terminal size as one JSON line. The case passes when every field equals what the driver sent, byte for byte. `env` must equal the sent `env` exactly; `PWD` is sent equal to `cwd` (M2 §7.3 rule 1). Default size is 80 x 24.

| Case | Varies | Value |
|---|---|---|
| SPX-01 | Arguments | `alpha`, `beta` |
| SPX-02 | Spaces | `two words`, `  lead and trail  ` |
| SPX-03 | Empty arguments | `""`, `x`, `""` |
| SPX-04 | Quotes | `'single'`, `"double"`, `mixed'"q` |
| SPX-05 | Backslashes | `a\b`, `\\server\share`, `end\` |
| SPX-06 | Shell metacharacters stay literal | `$HOME`, `*`, `a;b\|c&d`, `` `id` ``, `$(id)` |
| SPX-07 | Leading dashes | `-`, `--`, `-n`, `--flag=value` |
| SPX-08 | Tab and newline inside an argument | `a<TAB>b`, `line1<LF>line2` |
| SPX-09 | CJK | `漢字`, `かな`, `한글` |
| SPX-10 | Astral and ZWJ emoji | `😀`, `👩‍💻`, `🏳️‍🌈` |
| SPX-11 | NFC and NFD stay distinct | `é` (U+00E9), `é` (U+0065 U+0301) |
| SPX-12 | RTL and bidi control | `مرحبا`, U+202E followed by `abc` |
| SPX-13 | Long argument | 32,768 ASCII bytes |
| SPX-14 | Many arguments | 256 arguments `a0` to `a255` |
| SPX-15 | `cwd` with spaces | `dir with spaces` |
| SPX-16 | `cwd` Unicode NFC | `café-漢字` |
| SPX-17 | `cwd` Unicode NFD | `cafe` + U+0301 |
| SPX-18 | `cwd` case preserved | `MixedCase` |
| SPX-19 | Environment values | Unicode value, a value containing `=`, an empty value |
| SPX-20 | Minimal environment | Only `TERM`, `PWD`, and `PATH` |
| SPX-21 | Large environment | 200 variables, one 16,384-byte value |
| SPX-22 | Smallest size | 1 x 1 |
| SPX-23 | Largest size | 500 x 200 |
| SPX-24 | Other size and `TERM` | 132 x 43, `TERM=dumb` |
| SPX-25 | `argv[0]` resolves through `env.PATH` | Bare `node`, with a `PATH` whose first entry is a temporary directory holding a link to the pinned Node |
| SPX-26 | Environment byte-exact through a non-Node child (Unix) | `/usr/bin/env` with SPX-19's values; output equals the sent `env` exactly, with no exception |

**Child-runtime exception.** On macOS, Node's own CoreFoundation adds `__CF_USER_TEXT_ENCODING` to its environment during startup. So SPX-01 to SPX-25 ignore that one name on macOS when the driver did not send it. SPX-26 proves the host itself adds nothing.

## 8. Trace table (SC2, M2-C1)

`conformance/test/pty/coverage.suite.mjs` (CV-01) parses this section. It fails when a listed test ID has no test, or when an M2 section 7 or 12 row has no entry.

### 8.1 Messages (M2 section 7)

| Message | Tests |
|---|---|
| `host.hello` / `host.welcome` | HS-01, HS-05, HS-06, HS-07 |
| `host.ping` | HS-08 |
| `host.drain` | DR-01, DR-02, DR-04, DR-05 |
| `host.draining` | DR-01 |
| `host.superseded` | HS-06 |
| `connection.error` | HS-09, FR-01 |
| `session.list` | SE-01 |
| `session.state` | SP-11 |
| `session.release` | SE-02 |
| `pty.spawn` | SP-01, SP-02, SP-03, SP-04, SP-05, SP-06, SP-07, SP-08 |
| `input` frame | IN-01, IN-04, IN-08, IN-09, IN-10 |
| `pty.input_ack` | IN-01, IN-04, IN-05 |
| `pty.resize` | RS-01, RS-02, RS-03 |
| `pty.terminate` | EX-03, EX-04, EX-05, EX-12 |
| `lease.set` | RS-04 |
| `stream.subscribe` | ST-01, ST-02, ST-03 |
| `stream.unsubscribe` | ST-04 |
| `stream.ack` | ST-06, ST-12 |
| `output` frame | ST-10 |
| `stream.resize` | RS-01 |
| `stream.exit` | EX-01, EX-06 |
| `stream.overrun` | ST-05, ST-14 |
| `flow.state` | ST-06, MO-07 |
| `stream.snapshot` | MO-01, MO-02, MO-03, MO-04 |
| `snapshot_chunk` frame | MO-01 |
| `model.state` | MO-05, MO-06 |
| `model.reset` | MO-05 |

### 8.2 Errors (M2 section 12)

| Code | Tests |
|---|---|
| `E_FRAME` | FR-01, FR-02, FR-03, FR-04, HS-03 |
| `E_SCHEMA` | HS-09 |
| `E_UNKNOWN_TYPE` | HS-10 |
| `E_PROTOCOL_MAJOR` | HS-05 |
| `E_AUTH` | HS-02 |
| `E_FENCED` | HS-06, HS-07 |
| `E_TOO_MANY_REQUESTS` | HS-11, MO-02 |
| `E_INVALID_ARGUMENT` | SP-02, SP-03, SP-08, ST-02, RS-03 |
| `E_SESSION_UNKNOWN` | IN-02, SE-03 |
| `E_STALE_EPOCH` | IN-02, SP-06, SE-04 |
| `E_SESSION_EXITED` | IN-03, RS-03, RS-04, EX-05 |
| `E_SESSION_RUNNING` | SE-02 |
| `E_SPAWN_CONFLICT` | SP-05, SP-06 |
| `E_SPAWN_FAILED` | SP-04 |
| `E_LIMIT_SESSIONS` | SP-07 (a host started with `--max-sessions 70`) |
| `E_LEASE_FENCED` | IN-05, RS-03, RS-04 |
| `E_INPUT_GAP` | IN-06 |
| `E_INPUT_WINDOW` | IN-07 |
| `E_SEQ_EXPIRED` | ST-02, ST-09 |
| `E_MODEL_UNAVAILABLE` | MO-04, MO-06, ST-09 |
| `E_SNAPSHOT_UNFAITHFUL` | MO-03 |
| `E_DRAINING` | DR-01 |
| `E_INTERNAL` | AU-01 |

### 8.3 Other M2 functions

| M2 clause | Tests |
|---|---|
| §3 flags, exit codes 10, 11, 12; endpoint mode `0600`; singleton; stale socket | HS-12 |
| §3 constant-time token check | HS-02 |
| §3 logging: no argv, env, or terminal bytes | HO-02 |
| §3 log rotation at 10 MiB, 3 files | STR-LOG |
| §4.1 to §4.5 framing and validation | FR-01 to FR-06, HS-03, HS-09, HS-10 |
| §4.4 limits returned in `host.welcome` | HS-01 |
| §5.1 connection states | HS-01, HS-03, HS-04, HS-05 |
| §5.2 controller fencing | HS-06, HS-07, STR-C13 |
| §6 request-by-state table | SP-05, SP-06, RS-03, RS-04, EX-05, ST-09, SE-02, SE-03, SE-04 |
| §6 `max_retained_exits`, `max_retained_streams` | SE-03, ST-09, ST-14 |
| §6.1 host lifecycle, signals, idle host stays up | DR-01, DR-03, HO-03 |
| §7.3 rules 1 to 9 | SP-01 to SP-10 |
| §7.3 rule 6 `spawn_timeout_ms` | Known gap 1 (section 9) |
| §7.4 input checks 1 to 6, ack meaning | IN-01 to IN-10, STR-C21 |
| §7.6 terminate steps, tree, exit order, `reason` | EX-01 to EX-12, STR-C06, STR-C22 |
| §8.1 O1, O3, O4 | ST-10, ST-14, STR-C02 |
| §8.1 O2 | RS-02, STR-C02 |
| §8.1 O5 | IN-10 |
| §8.1 O6 | FR-06 |
| §8.2 F1, F2 | ST-06, STR-C10 |
| §8.2 F3 | ST-05, STR-C12 |
| §8.2 F4 | ST-07 |
| §8.2 F5 | ST-08 |
| §8.2 F6 | MO-05 |
| §8.3 scheduling, control reserve | ST-11, ST-13, STR-C05 |
| §8.4 threading | HO-01 |
| §9 model channel, lifecycle, feed rules, crash recovery | MO-01 to MO-12 |
| §10 reconnect and adoption | RA-01, RA-02, RA-03, STR-C11 |
| §11 Unix: new session led by the child or a host-owned keeper (§7.3 rule 4), master close sends SIGHUP | SP-09, EX-11 |

### 8.4 Master plan §2.3 PTY rows

| Row | macOS (Phase 0) | Windows and Linux |
|---|---|---|
| Native PTY: Unix PTY, zsh and bash | SP-09, SP-10 | Linux bash: G21. ConPTY, PowerShell, cmd: G20 |
| Local IPC: private socket or current-user pipe | HS-02, HS-12 | Named pipe ACL: G20; M2-C14 in KAI-010 |
| Process cancellation: signals and owned process groups; console control and job policy | EX-03, EX-04, EX-11, STR-C06 | G17, G20, G21 |
| Path handling: case, Unicode normalization; non-UTF-8 refused | SPX-11, SPX-15 to SPX-18, SP-03 | Drive, UNC, reserved names: G20 |
| Windows daemons independent of any app process, job object, or parent | Not a macOS row | G18 |
| ConPTY channel and handle lifecycle | Not a macOS row | G17, G20 |
| Unix signal semantics never assumed | Suite rule: children are Node scripts; signal tests run only where signals exist | G20 |
| Service ownership, daemon packaging | Not PTY rows. KAI-010 and M13. | Phase P.5 |

### 8.5 Master plan §5.1 PTY rows

| Event | Host-side promise tested | Tests |
|---|---|---|
| Terminal view closes | PTY continues; view reattaches from snapshot plus tail | ST-04, MO-11 |
| UI exits or crashes | Host and sessions continue without any client | RA-01, RA-02 |
| Coordinator crash or upgrade | Agents continue; a new controller adopts by key | RA-01, RA-02, RA-03, STR-C11 |
| PTY host crash | Sessions end through master close; nothing restarts a host | EX-11, HO-03 |
| Never restart a host with live sessions without an approved drain | Only `host.drain` or an OS stop ends a host | DR-01, DR-03, HO-03 |
| Terminal model process crash | PTYs continue; rebuild from ring; `gap` when the start is gone | MO-05, MO-06 |
| User logout | SIGTERM runs the drain path; `reason: host_drain` | DR-03 |
| Provider resumes a conversation | New `runtime_epoch`; earlier runtime must be ended | SP-06 |

## 9. Known gaps

1. **`spawn_timeout_ms` (§7.3 rule 6)** cannot be triggered through a black box: both PTY libraries start the child synchronously. It is verified by code review in each host, and the memo states it.
2. **Peer credentials** are not checked (M2 §3, AP-12). Access rests on socket mode and the token.

## Change log

| Date | Change | Reason |
|---|---|---|
| 2026-11-10 | Initial freeze | KAI-006 SC1 |
| 2026-11-10 | Added SPX-26 and the child-runtime exception in section 7 | A first smoke run showed a Node child on macOS reporting `__CF_USER_TEXT_ENCODING`, which the driver never sent. `/usr/bin/env` spawned through the same host showed only the sent variables, so Node adds it in-process. The exception is scoped to that one name, and SPX-26 adds a stricter check. No threshold changed. |
| 2026-11-10 | Section 8 names `coverage.suite.mjs` | The functional files became `*.suite.mjs`, imported in order by `conformance/test/pty-conformance.test.mjs`, so they never run in parallel. File names only. |
| 2026-11-12 | Added ST-14 | The Node host trimmed an exited stream past `max_retained_streams` while a subscriber still lagged behind it, and deleted the subscription silently. EX-10 exposed it: 1 in 2 full exit-suite runs lost a `stream.exit`. M2 §8.1 O4 requires the subscription to deliver contiguously or end with `stream.overrun`, and no test covered retention dropping a lagging stream. Adds a check; no threshold changed. HUMAN REVIEW logged, because candidate results already exist. |
| 2026-11-12 | **Superseded the same day by G+E (row below; M2 §7.6 rule 4).** The case added here stays in G14; the 2A survivor rule it measured was rejected (29/100 lost bytes with no survivor). G14 adds a third case: the paused exit with a writer that dies on SIGHUP (`child.mjs` `dying-stream`) | On macOS the kernel can discard up to 1 KiB at the tty revoke after a paused reader resumes, while the host sees a real EOF (reproduced without any host). The maintainer approved amendment 2A: hosts report `output_complete: null` when a session process outlived the leader. This case measures the risk that rule leaves: a writer gone before the tree walk. Oracle and thresholds unchanged. Approved by the maintainer (2026-11-12, '1A, 2A'). |
| 2026-11-12 | SP-09 checks structure instead of a session-leader flag. The child has `pgid == pid`, a controlling tty, and `+` (foreground) in its stat, which is a new check. Either the child leads its session, or its parent does: that parent has `s` in its stat, the same tty, and `ppid` equal to the host's pid. G14's oracle and thresholds are unchanged; M2 §7.6 rule 4 now defines when `true` is allowed (verified, or reads never paused). | The maintainer approved M2-C22 rule G+E. In Rust, a host-owned keeper leads each session so exit output can be verified before the terminal is revoked; the command keeps its own foreground group. The old SP-09 (`s` on the child) would fail that design by construction. The new check still rejects a session leader the host did not spawn. Approved by the maintainer (2026-11-12, KAI-012 relay, decision log 02:08Z). |
| 2026-11-15 | Late entry for `3b276ae` (2026-11-11). G10's ordering check runs incrementally: it drains each stream every 200 ms and drops checked events. Its per-session exit wait went from 20 s to 60 s. Same oracle (seq contiguous, resize before its first `W<c>x<r>;` token), same counts, same threshold. | Under 30 streams the driver held all output in memory and timed out. That was a harness limit, not a host failure. Found in KAI-012's merge review on 2026-11-13. No candidate result moved because of it: Node and Rust both passed G10 3/3 after it. |
| 2026-11-15 | The `graceful` test child (`child.mjs`), used by EX-03 and others, installs its SIGHUP and SIGTERM handlers before printing `READY;`, not after. No test, oracle, count or threshold changed. | Fixture race found by KAI-019. A signal sent right after `READY;` could arrive before the handlers existed and kill the child by the default action. EX-03 then failed with "the ask reached the child" while the host had behaved correctly. Rust G2 on `b684174` hit it in run 9 at about 136 s per run under load. Without a host it reproduces in 127/200 idle runs and 162/200 under load (KAI-019 `evidence/ex03-fixture-race.py`). The fix removes a false failure and loosens nothing: a host that never sends the ask still fails EX-03. HUMAN REVIEW logged, because candidate results already exist. |
| 2026-11-15 | G4 measures the host's footprint, not the host process alone: host RSS plus the RSS of each session keeper (`proc.mjs` `hostFootprint`). A keeper is a direct child of the host that leads a terminal session and carries no `--kairos-mark=`. The result records host-only RSS, total keeper RSS, keeper count, and the per-process breakdown at the peak. Cap (200 MiB), growth limit (1%), run count (3) and session count (30) unchanged. | Stricter, not looser. The Rust host's keepers (one per session, M2 §7.3 rule 4) sit outside the host process, so sampling `host.pid` alone left about 30 processes uncounted. Flagged in KAI-012's 2026-11-13 merge review and requested by KAI-012 on 2026-11-15. The Node host has no keepers, so its footprint equals its RSS. Rust G4 results from before this change (`f41d37e`) do not count keepers and need a rerun (KAI-019). HUMAN REVIEW logged, because candidate results exist. Size: the change is +153/−9 lines across five files (`proc.mjs` +36, `common.mjs` +38/−2, `flood-memory.mjs` +20/−7, `pty-footprint.test.mjs` +59, this file +3/−1). The other 1,816 added lines on the branch are two records, not code. 1,740 are the Node sanity result `2026-11-16-local-148fbeb-G4-node-015353.json`, which holds 412 per-second samples. 76 are the ci:local record for `7bf83f5`. |
| 2026-11-18 | Three harness fixes for G6 and R9. (1) The flooding `stubborn` root (`child.mjs`) prints `READY;` at 200 ms and then starts its flood; before, the flood started at once and READY never printed. G6 then waits for 1 MiB of flood, or an overrun, before it terminates. (2) A wait for output or exit on a stream whose subscription a `stream.overrun` ended now fails at once, naming the overrun (`client.mjs`), instead of waiting out its timeout. G6 subscribes `lossy` and subscribes again from `latest` after each overrun, as a production viewer does after its snapshot (M2 §8.2 F3), so it still sees `stream.exit`. `oldest` was rejected: under a flood the Rust host overran it again 17 more times in a row. (3) R9's aggregate throughput times the host, not the reader: it waits for each session's `session.state` `exited` and divides the bytes the children wrote by that time. It also records the bytes its one lossy reader received and the overrun count. No gate, threshold, timeout, count or oracle changed. | Found by KAI-012 on the 2026-11-18 night run, where G6 and R9 failed on both hosts (KAI-012 `evidence/night-2026-11-18/README.md`, Diagnostic). G6: a PTY write is synchronous on POSIX, so the flood loop never yielded to the event loop and the 200 ms READY timer never fired. Without a host, through node-pty, the child wrote about 500 MB in 3 s and no READY; a quiet child printed it at 243 ms. The harness also ignored M2 §7.8: an overrun ends the subscription, so a lossy G6 stream that overran could never deliver `stream.exit`. R9: one reader behind 30 lossy streams overran 19 of 30 (Rust) and 20 of 30 (Node), and each overrun stream's exit wait ran to 300 s. KAI-012 showed that no host hung: the host had ended those sessions. Subscribing `lossless` did not fix it: at `--quick` size, Node delivered 8 of 30 exits and Rust 20 of 30. Every lost range ended at the exit event, because an exited session outside the newest `max_retained_streams` (8) drops its unread tail (M2 §6, the rule ST-14 tests). That is correct host behavior, so the stage cannot wait on stream exits. No G6 or R9 result existed before this change, so no HUMAN REVIEW is needed. |
