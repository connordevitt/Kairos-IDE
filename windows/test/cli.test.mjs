// The `kairos` CLI finds kairosd on Windows by itself (install id to named pipe) and does basic work.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { kairos, launchKairosd } from "./helpers.mjs";

let kd;
before(async () => (kd = await launchKairosd()));
after(() => kd?.stop());

test("help prints", () => {
  assert.match(kairos(kd.support, "--help"), /kairos project create/);
});

test("create a project and a task, then list them back", () => {
  const name = "Windows smoke";
  kairos(kd.support, "project", "create", "--name", name);
  const projects = kairos(kd.support, "project", "list");
  const row = projects.split(/\r?\n/).find((line) => line.includes(name));
  assert.ok(row, `project list shows the new project:\n${projects}`);
  const projectId = row.trim().split(/\s+/)[0];
  assert.match(projectId, /^[0-9a-f-]{36}$/);

  kairos(kd.support, "task", "create", "--project", projectId, "--title", "Runs on Windows");
  assert.match(kairos(kd.support, "task", "list", "--project", projectId), /Runs on Windows/);
});
