// The sandbox report of a packaged Linux app (KAI-290), over made-up processes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { family, report, secondStartProblems } from "../scripts/linux-launch-check.mjs";

const p = (pid, parent, command, extra = {}) => ({ pid, parent, command: [command], environment: "", namespace: "user:[1]", ...extra });
const PAGE = "/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/WebKitWebProcess";

test("the sandbox is on only when every page runs in another user namespace", () => {
  const app = p(10, 1, "/usr/bin/Kairos"), other = p(99, 1, PAGE);
  assert.deepEqual(family([other, p(12, 11, PAGE), p(11, 10, "bwrap"), app], 10).map((q) => q.pid), [12, 11, 10]);
  assert.deepEqual(report([app, p(11, 10, PAGE)], "user:[1]"), { webProcesses: 1, sandbox: "off", bwrap: false, disabledBy: [] });
  assert.deepEqual(report([app, p(11, 10, "bwrap"), p(12, 11, PAGE, { namespace: "user:[2]" })], "user:[1]"), { webProcesses: 1, sandbox: "on", bwrap: true, disabledBy: [] });
  assert.equal(report([app, p(12, 10, PAGE, { namespace: "user:[2]" }), p(13, 10, PAGE)], "user:[1]").sandbox, "off");
  assert.equal(report([app], "user:[1]").sandbox, "off", "no page proves nothing");
  assert.deepEqual(report([p(10, 1, "/usr/bin/Kairos", { environment: "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1" })], "user:[1]").disabledBy, ["/usr/bin/Kairos"]);
});

test("a second start must use the kairosd that runs", () => {
  const before = { kairosd: [7], copied: 1, connections: 2 };
  assert.deepEqual(secondStartProblems(before, { kairosd: [7], copied: 1, connections: 3 }), []);
  for (const change of [{ kairosd: [8] }, { kairosd: [7, 8] }, { kairosd: [] }, { copied: 2 }, { connections: 2 }]) {
    assert.equal(secondStartProblems(before, { kairosd: [7], copied: 1, connections: 3, ...change }).length, 1, JSON.stringify(change));
  }
  assert.equal(secondStartProblems({ ...before, kairosd: [] }, { kairosd: [], copied: 1, connections: 3 }).length, 1, "no kairosd proves nothing");
});
