// Outline 2.4 gate (P8, KAI-060): the restore drill on a throwaway kairosd. The daemon's own
// schedule takes the daily backup (KAI-317: only with the setting on); `kairosd restore` (a child process) is refused while
// the daemon holds the singleton lock, which is the writer fence; after the daemon stops and its
// database is damaged, the restore puts the backup in place, checks it in full and reports, and
// a new daemon serves the state as of the backup. Temp support directories only.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { listBackups, storagePaths, uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { MAIN, client, socketPath, tempSupport } from "./helpers.mjs";
import { seedIdentityStore } from "./identity-store.mjs";

const opts = { timeout: 120_000 };

async function boot(support, backups = true) {
  let schedule = null;
  const traces = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true,
    testBackupFirstDelayMs: 3_600_000, testBackupsEnabled: backups, testBackupSchedule: (s) => (schedule = s),
    echo: (line) => traces.push(JSON.parse(line)),
  });
  const token = client.readToken(support);
  const deadline = Date.now() + 15_000;
  for (;;) {
    try { (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close(); break; }
    catch (error) { if (Date.now() > deadline) throw error; }
  }
  const cli = await ksp.KspClient.connect(socketPath(support), { strict: true });
  assert.equal((await cli.hello({ token, role: "cli", capabilities: [] })).ok, true);
  return {
    cli, traces, schedule: () => schedule,
    async stop() { cli.close(); daemon.stop(); await daemon.stopped; },
    async names() { const r = await cli.request("project.list", { cursor: null, limit: 100 }); assert.equal(r.ok, true); return r.body.projects.map((p) => p.name).sort(); },
    async create(name) { const r = await cli.request("project.create", { command_id: uuidv7(), name }); assert.equal(r.ok, true, JSON.stringify(r.error ?? null)); },
  };
}

const restore = (support, from) => spawnSync(process.execPath, [MAIN, "restore", "--from", from, "--support", support], { encoding: "utf8", timeout: 60_000 });

test("restore drill: scheduled backups, refusal while kairosd runs, restore of a damaged database, and a daemon that serves the backup's state", opts, async (t) => {
  const support = tempSupport(t);
  await seedIdentityStore(support, { tasks: 2 });
  const { dbPath } = storagePaths(support);

  let d = await boot(support);
  let stopped = false;
  t.after(() => (stopped ? undefined : d.stop()));
  await d.create("Before the backup");
  const tick = await d.schedule().tick();
  assert.deepEqual(tick.taken.map((x) => x.reason), ["daily"]);
  assert.equal((await d.schedule().tick()).taken.length, 0, "not due again within the hour");
  // Decision D1 (option A): nothing is pruned, so every tick traces the journal's growth instead.
  const growth = d.traces.filter((l) => l.event === "storage.growth");
  assert.equal(growth.length, 2, "one storage.growth line per tick");
  // The drill creates tasks (events and receipts) but launches nothing, so it has no operations.
  for (const key of ["events", "command_receipts", "db_bytes"]) assert.ok(Number.isSafeInteger(growth[1][key]) && growth[1][key] > 0, `${key}: ${growth[1][key]}`);
  for (const key of ["operations", "operation_transitions", "wal_bytes"]) assert.ok(Number.isSafeInteger(growth[1][key]) && growth[1][key] >= 0, `${key}: ${growth[1][key]}`);
  const expected = await d.names();
  const daily = listBackups(support).find((e) => e.kind === "daily");
  await d.create("After the backup");

  // The fence: the daemon holds the singleton lock, so restore refuses and changes nothing.
  const before = readFileSync(dbPath);
  const refused = restore(support, daily.path);
  assert.equal(refused.status, 20, refused.stderr);
  assert.match(refused.stderr, /singleton lock/);
  assert.ok(readFileSync(dbPath).equals(before), "live database untouched while kairosd runs");

  await d.stop(); stopped = true;
  // Damage the database while the daemon is down.
  const fd = openSync(dbPath, "r+");
  try { writeSync(fd, Buffer.alloc(8192, 0x5a), 0, 8192, 4096); } finally { closeSync(fd); }

  const run = restore(support, daily.path);
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  const report = JSON.parse(run.stdout);
  t.diagnostic(`P8 drill ${JSON.stringify({ outcome: report.outcome, integrity: report.restored.integrity, fk: report.restored.foreignKeyViolations, schema: report.restored.schemaVersion, preserved: Boolean(report.preserved) })}`);
  assert.equal(report.outcome, "restored");
  assert.deepEqual(report.restored.integrity, ["ok"]); assert.equal(report.restored.foreignKeyViolations, 0);
  assert.ok(existsSync(join(report.preserved, "kairos.db")), "the damaged original is kept");
  assert.ok(existsSync(report.reportPath));

  d = await boot(support); stopped = false;
  assert.deepEqual(await d.names(), expected, "state as of the backup");
  await d.create("After the restore");
  assert.deepEqual(await d.names(), [...expected, "After the restore"].sort());
  await d.stop(); stopped = true;
});

test("KAI-317: with the setting off, the schedule takes no copy and clears the ones earlier versions left", opts, async (t) => {
  const support = tempSupport(t);
  await seedIdentityStore(support, { tasks: 1 });
  // Each daemon stops inside the test: an after hook would run once tempSupport's has deleted its folder.
  const tickOf = async (backups) => {
    const d = await boot(support, backups);
    try { return await d.schedule().tick(); } finally { await d.stop(); }
  };
  await tickOf(true);
  assert.equal(listBackups(support).length, 1, "the control: one copy with the setting on");
  const tick = await tickOf(false);
  assert.deepEqual(tick.taken, []);
  assert.equal(tick.sweep.removed.length, 1);
  assert.equal(listBackups(support).length, 0);
});
