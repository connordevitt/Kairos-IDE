// KAI-191: kairosd starts the PTY host in the launchd domain its own unit lives in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostLaunchdDomain } from "../dist/host-link.js";

test("the PTY host starts in the desktop domain unless the unit says user", () => {
  assert.equal(hostLaunchdDomain({}), "gui");
  assert.equal(hostLaunchdDomain({ KAIROS_PTY_LAUNCHD_DOMAIN: "user" }), "user");
  assert.equal(hostLaunchdDomain({ KAIROS_PTY_LAUNCHD_DOMAIN: "system" }), "gui", "any other value keeps the default");
});
