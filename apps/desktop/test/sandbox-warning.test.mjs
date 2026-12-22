// KAI-290, M13 section 9.2: with the web view's sandbox off on Linux, the app says so and keeps saying so.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installFakeDom } from "./fake-dom.mjs";

const document = installFakeDom();
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { SANDBOX_OFF_DETAIL, SANDBOX_OFF_LABEL, SandboxWarning } = await import("../dist/renderer/shell/SandboxWarning.js");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function shown(platform, report, full = false) {
  const container = document.createElement("div");
  const root = createRoot(container);
  let asked = 0;
  const bridge = { security: { report: async () => { asked += 1; return report(); } } };
  await act(async () => { root.render(createElement(SandboxWarning, { bridge, platform, full })); });
  const text = container.textContent;
  await act(async () => root.unmount());
  return { text, asked };
}

test("the warning shows on Linux when the app reports the sandbox off, and only then", async () => {
  const off = () => ({ sandboxDisabled: true });
  assert.deepEqual(await shown("linux", off), { text: SANDBOX_OFF_LABEL, asked: 1 });
  assert.equal((await shown("linux", off, true)).text, `${SANDBOX_OFF_LABEL}. ${SANDBOX_OFF_DETAIL}`);
  assert.equal((await shown("linux", () => ({ sandboxDisabled: false }))).text, "");
  assert.equal((await shown("linux", () => ({}))).text, "", "a phone's bridge reports nothing");
  assert.equal((await shown("linux", () => { throw new Error("no report here"); })).text, "");
  for (const platform of ["mac", "windows"]) assert.deepEqual(await shown(platform, off), { text: "", asked: 0 }, platform);
});
