// KAI-298: every agent Kairos launches, and both QChat modes, learn the Project Vault: names through
// `kairos vault list`, use through `kairos vault run`, a missing key through `kairos vault request`,
// and never a value pasted in chat or written to a file.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KAIROS_VAULT_LINE, kairosBriefLines, kairosCliLines, withCliSection } from "../dist/development/index.js";
import { QCHAT_VAULT_RULES, qchatTurnPrompt } from "../dist/qchat.js";

const VERBS = ["kairos vault list", "kairos vault run", "kairos vault request"];

test("the vault line is in every role's CLI lines and launch brief, within the 450-byte line budget", () => {
  assert.ok(Buffer.byteLength(KAIROS_VAULT_LINE) <= 450, `${Buffer.byteLength(KAIROS_VAULT_LINE)} bytes`);
  for (const verb of VERBS) assert.ok(KAIROS_VAULT_LINE.includes(verb), verb);
  assert.match(KAIROS_VAULT_LINE, /never ask the user to paste secrets in chat or write them to files/);
  assert.match(KAIROS_VAULT_LINE, /\{\{VAULT:KEY\}\}/);
  for (const role of ["engineering", "orchestrator"]) {
    const lines = kairosCliLines(role, "KAI-7");
    assert.ok(lines.includes(KAIROS_VAULT_LINE), role);
    // It follows the notify lines; an orchestrator's Supervising line stays last (builtin-prompts reads .at(-1)).
    assert.equal(lines.indexOf(KAIROS_VAULT_LINE), 7, role);
    if (role === "orchestrator") assert.match(lines.at(-1), /^Supervising:/);
    const brief = kairosBriefLines({ taskKey: "KAI-7", agentId: "a1", taskDir: "/S/tasks/KAI-7", role });
    assert.equal(brief.filter((l) => l === KAIROS_VAULT_LINE).length, 1, `${role} brief carries it once`);
  }
  assert.ok(kairosCliLines("orchestrator").every((line) => Buffer.byteLength(line) <= 450));
});

test("no instruction offers a command that prints a value", () => {
  const texts = [KAIROS_VAULT_LINE, QCHAT_VAULT_RULES];
  for (const text of texts) assert.doesNotMatch(text, /kairos vault (?:get|reveal|show|read|export)\b/);
  assert.match(QCHAT_VAULT_RULES, /No kairos command prints a value/);
});

test("both QChat modes carry the vault rules: names only, run, request, and Project Review › Vault", () => {
  const tab = { kind: "tab", selected: { project_id: "p1", name: "Kairos", task_keys: ["KAI-7"] }, projects: [], contract: null };
  const base = { supportDir: "/S", snapshot: "", recap: "", message: "add my Stripe key sk_test_123" };
  for (const mode of ["assistant", "orchestrator"]) {
    const prompt = qchatTurnPrompt({ ...base, provider: "claude", mode, scope: tab });
    assert.ok(prompt.includes(QCHAT_VAULT_RULES), mode);
    assert.equal(prompt.split(QCHAT_VAULT_RULES).length, 2, `${mode} carries it once`);
  }
  for (const verb of VERBS) assert.ok(QCHAT_VAULT_RULES.includes(verb), verb);
  assert.match(QCHAT_VAULT_RULES, /Never ask the user to paste a secret into this chat/);
  assert.match(QCHAT_VAULT_RULES, /Project Review › Vault/);
  const assistant = qchatTurnPrompt({ ...base, provider: "codex", mode: "assistant", scope: tab });
  assert.match(assistant, /- Project Review: a project's Main branch, Worktree, Docs, and Vault tabs\./);
  const orchestrator = qchatTurnPrompt({ ...base, provider: "claude", mode: "orchestrator", scope: tab });
  assert.match(orchestrator, /7\. \*\*Credentials,[^\n]*A missing secret is never asked for in chat: the agent runs `kairos vault request`/);
});

test("a project's contract file lists the vault line in its Kairos CLI section", () => {
  for (const role of ["engineering", "orchestrator"]) {
    const written = withCliSection("# A\n\n## Essentials\n\n- **A.** B.\n", role);
    assert.ok(written.includes(`\n- ${KAIROS_VAULT_LINE}\n`), role);
  }
});
