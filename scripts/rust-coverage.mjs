#!/usr/bin/env node
// The terminal host's coverage and untested complexity (KAI-290): an advisory report, never a gate.
// `cargo test` alone reads 0% for most of the host, because the Node suites test the real binary. So
// this builds kairos-pty with coverage, runs its unit tests and those suites against it, merges the
// counters and scores each function with cargo-crap: complexity squared times the untested share.
// A worse score or a failing test is shown and does not fail the run. A run that measured nothing does.
//
// Three things this has to get right:
//   - The suites end a host with SIGKILL, and a killed process never writes its counters. LLVM's
//     continuous mode (%c) maps them to the file instead. On macOS that needs the counter sections, and
//     the __data section after them, on pages of their own: without the last, the map overwrites __data.
//   - The host starts each session's keeper with a clean environment, so a keeper writes its counters
//     to LLVM's default file name in the session's folder, mostly the repository root.
//   - The coverage runtime adds __LLVM_PROFILE_RT_INIT_ONCE to the environment, so the tests that a
//     child gets an exact environment (SP-01, all SPX rows) fail here. They pass on the ordinary build.
//
// It replaces target/release/kairos-pty with a coverage build, so it refuses to run outside CI unless
// told. Runs in .github/workflows/rust-coverage.yml (macOS: the shipped host).
// Usage: node scripts/rust-coverage.mjs --out <dir> [--allow-local]
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tapCount } from "./tap.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const SOURCES = "services/kairos-pty/rust/src";
const BASELINE = "scripts/rust-coverage-baseline.json";
export const THRESHOLD = 30;
/** Score movement up to this is timing noise: which timer branch a run happened to reach. Two runs of the same code moved Host::settle by 2.2. */
export const NOISE = 5;

const SUITES = [
  { name: "conformance", cwd: "conformance", files: ["test/pty-conformance.test.mjs", "test/packaging/rust-host-stubs.test.mjs"] },
  { name: "kairosd host suites", cwd: "services/kairosd", files: ["test/host-link.test.mjs", "test/ksp-host.test.mjs"] },
];

/** The names of failing tests in TAP output, without the parent of a failed subtest twice over. */
export function failedTests(tap) {
  return [...new Set([...tap.matchAll(/^\s*not ok \d+ - (.+?)(?: # .*)?$/gm)].map((match) => match[1]))];
}

/** Why a report cannot be trusted, or null. A broken measurement must not read as a bad score. */
export function measurementProblem({ entries, suites, baseline }) {
  const dead = suites.find((suite) => suite.passed === 0);
  if (dead) return `${dead.name}: no test passed`;
  if (entries.length === 0) return "no function was scored";
  if (baseline && entries.length < baseline.entries.length / 2) return `only ${entries.length} functions were scored; the baseline has ${baseline.entries.length}`;
  if (entries.every((entry) => entry.coverage === 0)) return "every function reads 0% covered";
  return null;
}

/** The baseline to commit: ordered by place, and without line ranges, which change with every edit. */
export function toBaseline(report) {
  const entries = report.entries.map(({ uncovered: _uncovered, ...entry }) => entry);
  return `${JSON.stringify({ ...report, entries, diagnostics: undefined }, null, 1)}\n`;
}

const score = (value) => (value === null || value === undefined ? "–" : value.toFixed(1));
const place = (entry) => `${entry.file.split("/").at(-1)}:${entry.line}`;
const cell = (text) => String(text).replaceAll("|", "\\|").replaceAll(/\s+/g, " ");
const lines = (entry) => (entry.uncovered ?? []).map(({ start, end }) => (start === end ? start : `${start}–${end}`)).join(", ") || "–";
const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)];

/** The run's summary page. `report` is cargo-crap's report, with a delta when there is a baseline. */
export function summary({ report, suites, lineCoverage }) {
  const { entries, removed = null } = report;
  const above = entries.filter((entry) => entry.crap > THRESHOLD).sort((a, b) => b.crap - a.crap);
  const by = (status) => entries.filter((entry) => entry.status === status);
  const out = [
    "# Terminal host: untested complexity",
    "",
    `Advisory: a worse score does not fail this run. ${entries.length} functions, ${lineCoverage.toFixed(1)}% of lines run, **${above.length} functions above ${THRESHOLD}**.`,
    "",
    `## Above ${THRESHOLD}`,
    "",
    ...(above.length ? table(["Function", "Place", "Complexity", "Covered", "Score", "Lines not run"], above.map((entry) => [entry.function, place(entry), entry.cyclomatic, entry.coverage === null ? "–" : `${entry.coverage.toFixed(0)}%`, score(entry.crap), lines(entry)])) : ["None."]),
    "",
    "## Changes from the baseline",
    "",
  ];
  if (removed === null) out.push(`No baseline yet: commit this run's \`baseline.json\` as \`${BASELINE}\`.`);
  else {
    const changed = [
      ...by("regressed").sort((a, b) => b.delta - a.delta).map((entry) => ["worse", entry]),
      ...by("new").filter((entry) => entry.crap > THRESHOLD / 3).sort((a, b) => b.crap - a.crap).map((entry) => ["new", entry]),
      ...by("improved").sort((a, b) => a.delta - b.delta).map((entry) => ["better", entry]),
    ];
    out.push(`${by("regressed").length} worse, ${by("improved").length} better, ${by("new").length} new, ${removed.length} gone. Movement up to ${NOISE} is noise and is not counted; a new function is listed above a score of ${THRESHOLD / 3}.`, "");
    if (changed.length) out.push(...table(["Change", "Function", "Place", "Before", "Now"], changed.map(([change, entry]) => [change, entry.function, place(entry), score(entry.baseline_crap), score(entry.crap)])));
  }
  out.push("", "## Tests behind the numbers", "", ...table(["Suite", "Passed", "Failed", "Skipped"], suites.map((suite) => [suite.name, suite.passed, suite.failed.length, suite.skipped])));
  const failed = suites.flatMap((suite) => suite.failed.map((name) => `- ${suite.name}: ${name}`));
  if (failed.length) out.push("", "Failed under the coverage build, which adds a variable to the environment and runs slower. The ordinary test lanes decide whether a test passes.", "", "<details><summary>Failed tests</summary>", "", ...failed, "", "</details>");
  return `${out.join("\n")}\n`;
}

/** Percent of instrumented lines run, from an LCOV file. */
export function lcovLineCoverage(lcov) {
  const total = (key) => [...lcov.matchAll(new RegExp(`^${key}:(\\d+)$`, "gm"))].reduce((sum, match) => sum + Number(match[1]), 0);
  return total("LF") === 0 ? 0 : (100 * total("LH")) / total("LF");
}

const PAGE = "0x4000";
export function coverageFlags(platform) {
  const flags = ["-C", "instrument-coverage"];
  if (platform === "darwin") for (const section of ["__llvm_prf_cnts", "__llvm_prf_bits", "__llvm_prf_data", "__data"]) flags.push("-C", `link-arg=-Wl,-sectalign,__DATA,${section},${PAGE}`);
  else flags.push("-C", "llvm-args=-runtime-counter-relocation");
  return flags.join(" ");
}

function run(command, args, { env = {}, cwd = root, check = true } = {}) {
  console.log(`rust-coverage: ${command} ${args.length > 12 ? `${args.slice(0, 12).join(" ")} …` : args.join(" ")}`);
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 1024 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
  if (result.error) throw result.error;
  if (check && result.status !== 0) throw new Error(`${command} ${args[0]} exited ${result.status ?? result.signal}\n${result.stdout.slice(-4000)}`);
  return result;
}

function main(argv) {
  const out = argv.includes("--out") ? resolve(argv[argv.indexOf("--out") + 1]) : null;
  if (!out) throw new Error("usage: rust-coverage.mjs --out <dir> [--allow-local]");
  if (!process.env.CI && !argv.includes("--allow-local")) throw new Error("this replaces target/release/kairos-pty with a coverage build; pass --allow-local to accept that");
  if (process.platform === "win32") throw new Error("not supported on Windows");
  const profiles = join(out, "profiles");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(profiles, { recursive: true });

  // Cargo gives build scripts the same flags; their counters go to a file nobody reads.
  const build = { RUSTFLAGS: coverageFlags(process.platform), LLVM_PROFILE_FILE: join(out, "build-%m.unused") };
  run("cargo", ["build", "--locked", "--release", "-p", "kairos-pty"], { env: build });
  const host = join(root, "target/release/kairos-pty");
  const messages = run("cargo", ["test", "--locked", "-p", "kairos-pty", "--no-run", "--message-format=json"], { env: build }).stdout;
  const binaries = messages.split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line)).filter((message) => message.executable && message.profile?.test).map((message) => message.executable);
  if (binaries.length === 0) throw new Error("cargo test built no test binary");

  const suites = [];
  for (const binary of binaries) {
    const { stdout } = run(binary, [], { cwd: join(root, "services/kairos-pty/rust"), env: { LLVM_PROFILE_FILE: join(profiles, "unit-%p.profraw") }, check: false });
    const failed = [...stdout.matchAll(/^test (.+) \.\.\. FAILED$/gm)].map((match) => match[1]);
    const count = (label) => Number(new RegExp(`(\\d+) ${label}`).exec(stdout)?.[1] ?? 0);
    suites.push({ name: "Rust unit tests", passed: count("passed"), failed, skipped: count("ignored") });
  }
  for (const suite of SUITES) {
    // The same per-test limit as scripts/run-tests.mjs.
    const { stdout } = run(process.execPath, ["--test", "--test-concurrency=1", "--test-timeout=120000", "--test-reporter=tap", ...suite.files], {
      cwd: join(root, suite.cwd), check: false,
      env: { NODE_OPTIONS: "", KAIROS_PTY_HOST: "rust", KAIROS_PTY_BIN: host, LLVM_PROFILE_FILE: join(profiles, "host-%c%p.profraw") },
    });
    writeFileSync(join(out, `${suite.name.replaceAll(" ", "-")}.tap`), stdout);
    suites.push({ name: suite.name, passed: tapCount(stdout, "pass"), failed: failedTests(stdout), skipped: tapCount(stdout, "skipped") });
  }

  const tools = join(run("rustc", ["--print", "target-libdir"]).stdout.trim(), "../bin");
  if (!existsSync(join(tools, "llvm-cov"))) throw new Error("llvm-cov is missing: rustup component add llvm-tools");
  const raw = [profiles, root].flatMap((dir) => readdirSync(dir).filter((name) => name.endsWith(".profraw")).map((name) => join(dir, name)));
  console.log(`rust-coverage: ${raw.length} counter files, ${raw.filter((file) => file.startsWith(join(root, "default_"))).length} from keepers`);
  const merged = join(out, "merged.profdata");
  const list = join(out, "profiles.txt");
  writeFileSync(list, `${raw.join("\n")}\n`);
  // One unreadable file (a process killed while creating it) must not lose the rest.
  run(join(tools, "llvm-profdata"), ["merge", "--sparse", "--failure-mode=all", "-o", merged, "-f", list]);
  for (const file of raw) rmSync(file, { force: true });
  const lcov = run(join(tools, "llvm-cov"), ["export", "--format=lcov", `--instr-profile=${merged}`, "--ignore-filename-regex=/src/tests/|\\.cargo/|/rustc/|/library/", host, ...binaries.flatMap((binary) => ["--object", binary])]).stdout;
  const lcovFile = join(out, "lcov.info");
  writeFileSync(lcovFile, lcov);

  // --missing skip leaves out what this system never compiles (the Windows files). A compiled function
  // that no test runs has a counter of 0, so it stays in.
  const crap = (args, file) => {
    run("cargo", ["crap", "--lcov", lcovFile, "--path", SOURCES, "--missing", "skip", "--exclude", "**/tests/**", "--threshold", String(THRESHOLD), "--format", "json", "--output", file, ...args]);
    return JSON.parse(readFileSync(file, "utf8"));
  };
  const absolute = crap(["--sort", "file"], join(out, "report.json"));
  const committed = join(root, BASELINE);
  const baseline = existsSync(committed) ? JSON.parse(readFileSync(committed, "utf8")) : null;
  const problem = measurementProblem({ entries: absolute.entries, suites, baseline });
  if (problem) throw new Error(`the measurement is broken, so there is no report: ${problem}`);
  writeFileSync(join(out, "baseline.json"), toBaseline(absolute));
  const report = baseline ? crap(["--baseline", committed, "--epsilon", String(NOISE)], join(out, "delta.json")) : absolute;

  const page = summary({ report, suites, lineCoverage: lcovLineCoverage(lcov) });
  writeFileSync(join(out, "summary.md"), page);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, page);
  console.log(page);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(`rust-coverage: ${error.message}`); process.exitCode = 1; }
}
