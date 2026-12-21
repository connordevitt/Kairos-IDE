// KAI-191 (M12 section 13): a scheduled launch may carry provider_options.node (kairos schedule add
// --node <n>). The schedule service checks the name at add time, as session.create does, and the fired
// session.create carries it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { uuidv7 } from "@kairos/storage";
import { openIdentityStore, seed } from "./identity-helpers.mjs";
import { createScheduleService } from "../dist/schedule/service.js";
import { SCHEDULE_HANDLER_MODULE } from "../dist/schedule/store.js";

const T0 = Math.floor(Date.now() / 60_000) * 60_000;
const HOUR = 3_600_000;

test("schedule add checks provider_options.node now and the fired launch carries it", async (t) => {
  const store = await openIdentityStore({ modules: [SCHEDULE_HANDLER_MODULE] });
  let clock = T0;
  const launches = [];
  const service = createScheduleService({
    storage: store.storage, now: () => clock, timers: false, trace: () => {}, timeZone: "America/New_York", commandLogDir: null,
    createSession: async (body) => { launches.push(body); return { agent_id: uuidv7(), session_id: uuidv7(), created: true }; },
    recordPrompt: async () => {}, deliver: async () => ({ outcome: "sent" }),
  });
  t.after(async () => { await service.close(); await store.close(); });
  const { task } = await seed(store);
  const add = (provider_options) => service.add({ command_id: uuidv7(clock), schedule: { action: "launch", task_id: task.task_id, title: "VM test", prompt: "Boot the VM.", fire_at: new Date(T0 + HOUR).toISOString(), provider: "codex", provider_options } }, "cli");
  for (const bad of ["-oProxyCommand=x", "a b", "", 2]) {
    await assert.rejects(add({ argv: [], node: bad }), (error) => {
      assert.equal(error?.error?.code, "E_INVALID_ARGUMENT");
      assert.equal(error.error.details?.field, "provider_options.node");
      return true;
    }, JSON.stringify(bad));
  }
  assert.equal((await add({ argv: [], node: "build-2" })).schedule.provider_options.node, "build-2");
  clock = T0 + HOUR;
  assert.equal(await service.runDue(), 1);
  assert.equal(launches[0].provider_options.node, "build-2");
});
