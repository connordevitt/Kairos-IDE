// KAI-290: the advisory coverage report's own logic. The measurement runs in rust-coverage.yml.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { coverageFlags, failedTests, lcovLineCoverage, measurementProblem, NOISE, summary, THRESHOLD, toBaseline } from "../rust-coverage.mjs";

const entry = (name, crap, more = {}) => ({ file: "services/kairos-pty/rust/src/host.rs", function: name, line: 7, cyclomatic: 5, coverage: 50, crap, ...more });
const suites = [{ name: "conformance", passed: 120, failed: ["SPX-26 environment | exact"], skipped: 1 }];

test("without a baseline the summary lists what is above the threshold, worst first, and says how to add one", () => {
  const page = summary({ report: { entries: [entry("mild", THRESHOLD), entry("bad", 31), entry("worst", 90, { uncovered: [{ start: 3, end: 5 }, { start: 9, end: 9 }] })] }, suites, lineCoverage: 78.04 });
  assert.match(page, /3 functions, 78\.0% of lines run, \*\*2 functions above 30\*\*/);
  assert.ok(page.indexOf("| worst |") < page.indexOf("| bad |"));
  assert.match(page, /\| 90\.0 \| 3–5, 9 \|/);
  assert.doesNotMatch(page, /\| mild \|/);
  assert.match(page, /No baseline yet/);
});

test("with a baseline the summary shows worse, new and better functions, and names failed tests", () => {
  const page = summary({
    report: {
      entries: [
        entry("grew", 40, { status: "regressed", baseline_crap: 12, delta: 28 }),
        entry("fell", 6, { status: "improved", baseline_crap: 20, delta: -14 }),
        entry("fresh", 18, { status: "new", baseline_crap: null, delta: null }),
        entry("tiny", 2, { status: "new", baseline_crap: null, delta: null }),
        entry("same", 5, { status: "unchanged", baseline_crap: 5, delta: 0 }),
      ],
      removed: [{ function: "old", file: "x.rs", baseline_crap: 3 }],
    }, suites, lineCoverage: 80,
  });
  assert.match(page, /1 worse, 1 better, 2 new, 1 gone/);
  assert.match(page, /\| worse \| grew \| host\.rs:7 \| 12\.0 \| 40\.0 \|/);
  assert.match(page, /\| better \| fell \| host\.rs:7 \| 20\.0 \| 6\.0 \|/);
  assert.match(page, /\| new \| fresh \| host\.rs:7 \| – \| 18\.0 \|/);
  assert.doesNotMatch(page, /\| (tiny|same) \|/);
  assert.match(page, /- conformance: SPX-26 environment \| exact/);
});

test("a run that measured nothing is a failure, and a bad score is not", () => {
  const good = { entries: [entry("a", 500)], suites, baseline: null };
  assert.equal(measurementProblem(good), null);
  assert.match(measurementProblem({ ...good, entries: [] }), /no function/);
  assert.match(measurementProblem({ ...good, entries: [entry("a", 30, { coverage: 0 })] }), /0% covered/);
  assert.match(measurementProblem({ ...good, suites: [{ ...suites[0], passed: 0 }] }), /no test passed/);
  assert.match(measurementProblem({ ...good, baseline: { entries: Array(3).fill(entry("a", 1)) } }), /only 1 functions/);
});

test("the committed baseline carries scores and no line ranges", () => {
  const text = toBaseline({ version: "0.11.0", entries: [entry("a", 31, { uncovered: [{ start: 1, end: 2 }] })], diagnostics: { analyzed_files: 1 } });
  assert.deepEqual(JSON.parse(text), { version: "0.11.0", entries: [entry("a", 31)] });
  assert.ok(NOISE > 0 && NOISE < THRESHOLD);
});

test("TAP failures and LCOV totals are read from the tools' own output", () => {
  assert.deepEqual(failedTests("not ok 1 - outer\n    not ok 2 - inner # time=3\nok 3 - fine\n"), ["outer", "inner"]);
  assert.equal(lcovLineCoverage("SF:a\nLF:10\nLH:5\nend_of_record\nSF:b\nLF:30\nLH:25\n"), 75);
  assert.equal(lcovLineCoverage(""), 0);
});

test("a killed host keeps its counters: every mapped section and the data after it get their own pages", () => {
  for (const section of ["__llvm_prf_cnts", "__llvm_prf_bits", "__llvm_prf_data", "__data"]) assert.ok(coverageFlags("darwin").includes(`,${section},`), section);
  assert.match(coverageFlags("linux"), /runtime-counter-relocation/);
});

test("outside CI it refuses to replace the release host unless told", () => {
  const env = { ...process.env };
  delete env.CI;
  const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL("../rust-coverage.mjs", import.meta.url)), "--out", "unused"], { env, encoding: "utf8" });
  assert.equal(status, 1);
  assert.match(stderr, /--allow-local/);
});
