// KAI-306: agent CLI sign-ins on a cluster node. The real scripts run in this computer's own shells with
// stand-in CLIs, an empty home folder and no network: every state, what may leave the node, the proxy,
// and the login's argv.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ACCOUNT_CLI, NODE_ACCOUNT_PROVIDERS, NODE_LOGIN, accountState, antigravityLogin, isNodeAccountProvider, statusScript } from "@kairos/domain/provider-accounts";
import { accountsCommand, isProxyUrl, nodeSignInArgv, parseAccounts, readNodeAccounts, readNodeConfig, writeNodeConfig } from "@kairos/remote";
import { ZSH, fakeNode, needs } from "./node-helpers.mjs";

const opts = { timeout: 60_000 };
/**
 * The node's command without the folders a Homebrew CLI lives in. These tests run a login script, so a real
 * CLI on this computer must never be found: it would start a real sign-in. Fails if the folders moved.
 */
const HOMEBREW = "/opt/homebrew/bin /usr/local/bin";
function hermetic(args) {
  const command = args.at(-1);
  assert.equal(command.split(HOMEBREW).length, 2, "the script's fixed folders are cut out once");
  return [...args.slice(0, -1), command.replace(HOMEBREW, "")];
}
const SECRETS = ["someone@example.com", "sk-synthetic-token", "ABCD-1234", "Example Org"];

/**
 * A fake node with an installer's folder that a plain ssh command's PATH does not have. Its shell is
 * /bin/sh unless a test is about profiles: macOS's /etc/zprofile would put Homebrew's folder back.
 */
function setup(t, options = { shell: "/bin/sh" }) {
  const fake = fakeNode(t, options);
  const d = { ...fake, runner: (file, args, o) => fake.runner(file, hermetic(args), o) };
  const bin = join(d.home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  const cli = (name, body, version = "1.2.3") => {
    writeFileSync(join(bin, name), `#!/bin/sh\ncase "$1" in --version|--no-auto-update) echo 'tool ${version} (Example Org)'; exit 0;; esac\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const ready = () => {
    const cache = join(d.home, ".gemini", "antigravity-cli", "cache");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "onboarding.json"), '{"consumerOnboardingComplete": true}');
  };
  const read = (o = {}) => readNodeAccounts(d.runner, d.node, { home: d.dir, ...o });
  const one = async (provider, o) => { const { accounts, failure } = await read({ providers: [provider], ...o }); assert.equal(failure, null); assert.equal(accounts.length, 1); return accounts[0]; };
  return { ...d, cli, ready, read, one };
}

test("every provider's states, read through the node's own shell", opts, async (t) => {
  const d = setup(t);
  assert.deepEqual((await d.read()).accounts, NODE_ACCOUNT_PROVIDERS.map((provider) => ({ provider, state: "not_installed", reason: null, version: null })));
  for (const [provider, body, state] of [
    ["claude", `echo '{ "loggedIn": true, "email": "someone@example.com", "orgName": "Example Org" }'`, "signed_in"],
    ["claude", `echo '{ "loggedIn": false }'; exit 1`, "signed_out"],
    ["codex", "echo 'Logged in using ChatGPT (someone@example.com)' >&2", "signed_in"],
    ["codex", "echo 'Not logged in' >&2; exit 1", "signed_out"],
    ["kimi", "echo 'kimi-code type=kimi source=oauth key=sk-synthetic-token'", "signed_in"],
    ["kimi", "echo 'No providers configured.'", "signed_out"],
    ["antigravity", "echo 'Error: not signed in; run login' >&2; exit 1", "signed_out"],
    ["antigravity", "echo 'Signed in as someone@example.com'", "setup_unfinished"],
  ]) {
    d.cli(ACCOUNT_CLI[provider], body);
    assert.deepEqual(await d.one(provider), { provider, state, reason: null, version: "1.2.3" }, `${provider}: ${body}`);
  }
  d.ready();
  assert.equal((await d.one("antigravity")).state, "signed_in");
  // Copilot has no status command: its config.json names an account, or not.
  d.cli("copilot", "exit 0");
  d.cli("security", "exit 44");
  d.cli("gh", "exit 1");
  mkdirSync(join(d.home, ".copilot"));
  const config = (users) => writeFileSync(join(d.home, ".copilot", "config.json"), JSON.stringify({ loggedInUsers: users }));
  config([]);
  // This Mac's own keychain may hold a Copilot item, and /usr/bin/security comes first on the node's PATH.
  if (process.platform !== "darwin") assert.equal((await d.one("copilot")).state, "signed_out");
  config([{ login: "someone@example.com" }]);
  assert.equal((await d.one("copilot")).state, "signed_in");
});

test("a check that fails says why in Kairos's own words, and never quotes the CLI", opts, async (t) => {
  const d = setup(t);
  for (const [body, reason] of [
    ["echo 'Error: failed to retrieve token: secret keyring is locked for someone@example.com' >&2; exit 1", "The keychain on build-2 is locked, so the CLI could not read its sign-in over SSH"],
    ["echo 'Post https://example.com: dial tcp: lookup example.com: no such host' >&2; exit 1", "The CLI could not reach the internet from build-2"],
    ["echo 'panic: token sk-synthetic-token is bad' >&2; exit 1", "Its status check failed (exit 1)"],
  ]) {
    d.cli("agy", body);
    assert.deepEqual(await d.one("antigravity"), { provider: "antigravity", state: "unknown", reason, version: "1.2.3" });
  }
});

test("a Codex check that fails is not a signed-out Codex", opts, async (t) => {
  const d = setup(t);
  for (const [body, reason] of [
    ["echo 'Error checking login status: the login keychain is locked' >&2; exit 1", "The keychain on build-2 is locked, so the CLI could not read its sign-in over SSH"],
    ["echo 'Error loading config.toml' >&2; exit 1", "Its status check failed (exit 1)"],
    ["kill -9 $$", "Its status check failed (exit 137)"],
  ]) {
    d.cli("codex", body);
    assert.deepEqual(await d.one("codex"), { provider: "codex", state: "unknown", reason, version: "1.2.3" }, body);
  }
});

test("the time limit ends a hung CLI, and a helper left behind neither delays an answer nor stays", opts, async (t) => {
  const d = setup(t);
  d.cli("claude", `echo $$ > "${d.home}/hung"; sleep 45; echo '{"loggedIn":true}'`);
  d.cli("codex", `echo 'Logged in using ChatGPT' >&2; sleep 45 & echo $! > "${d.home}/helper"`);
  // The real limit, only shorter: 20 s of waiting would prove nothing more.
  const runner = (file, args, o) => {
    const command = args.at(-1);
    assert.equal(command.split("limit 20 /bin/sh").length, 2);
    return d.runner(file, [...args.slice(0, -1), command.replace("limit 20 /bin/sh", "limit 4 /bin/sh")], o);
  };
  const started = Date.now();
  const { accounts } = await readNodeAccounts(runner, d.node, { home: d.dir, providers: ["claude", "codex"] });
  assert.ok(Date.now() - started < 25_000, "neither sleep was waited for");
  assert.deepEqual(accounts, [
    { provider: "claude", state: "unknown", reason: "Its status check did not finish in time", version: "1.2.3" },
    { provider: "codex", state: "signed_in", reason: null, version: "1.2.3" },
  ]);
  for (const name of ["hung", "helper"]) {
    const pid = Number(readFileSync(join(d.home, name), "utf8"));
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; alive() && i < 100; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(alive(), false, `${name} is gone`);
  }
});

test("only fixed fragments leave the node: no account, token, code or other CLI output", opts, async (t) => {
  const d = setup(t);
  const noise = `printf '%s\\n' ${SECRETS.map((s) => `'${s}'`).join(" ")}; printf '%s\\n' ${SECRETS.map((s) => `'${s}'`).join(" ")} >&2`;
  d.cli("claude", `${noise}; echo '{"loggedIn": true, "email": "someone@example.com"}'`);
  d.cli("codex", `${noise}; echo 'Logged in as someone@example.com'`);
  d.cli("kimi", `${noise}; echo 'type=kimi key=sk-synthetic-token'`);
  d.cli("agy", `${noise}; exit 1`);
  d.cli("copilot", `${noise}; exit 1`);
  let raw = "";
  const spy = async (file, args, o) => { const r = await d.runner(file, args, o); raw = r.stdout + r.stderr; return r; };
  const answer = await readNodeAccounts(spy, d.node, { home: d.dir });
  assert.deepEqual(answer.accounts.map((a) => [a.provider, a.state]).slice(0, 3), [["codex", "signed_in"], ["claude", "signed_in"], ["kimi", "signed_in"]]);
  for (const secret of SECRETS) {
    assert.ok(!raw.includes(secret), `${secret} must not cross ssh: ${raw}`);
    assert.ok(!JSON.stringify(answer).includes(secret));
  }
  // A node that answers with more than it should is cut down here too.
  const forged = ["kairos-accounts", "kairos-mark claude someone@example.com", 'kairos-mark claude "loggedIn": true sk-synthetic-token', "kairos-account claude 0 - 9.9", "kairos-account codex 0 someone@example.com 1.0", "kairos-account kimi 0 - sk-synthetic-token"].join("\n");
  const parsed = parseAccounts("build-2", ["claude", "codex", "kimi"], forged);
  assert.deepEqual(parsed.map((a) => a.state), ["signed_out", "unknown", "unknown"]);
  for (const secret of SECRETS) assert.ok(!JSON.stringify(parsed).includes(secret));
});

test("an answer that says a check timed out, a cut connection, and a profile that prints: each still gives plain answers", opts, async (t) => {
  assert.deepEqual(parseAccounts("build-2", ["claude", "kimi"], "kairos-accounts\nkairos-account claude 124 - 2.1\n"), [
    { provider: "claude", state: "unknown", reason: "Its status check did not finish in time", version: "2.1" },
    { provider: "kimi", state: "unknown", reason: "Its status check did not finish in time", version: null },
  ]);
  const say = (result) => readNodeAccounts(async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result }), "build-2", { home: process.env.TMPDIR ?? "/tmp", providers: ["claude"] });
  assert.equal((await say({ code: null, timedOut: true, stdout: "kairos-accounts\n" })).accounts[0].state, "unknown", "the node answered; its profile was slow");
  assert.deepEqual(await say({ code: null, timedOut: true }), { accounts: [], failure: "It did not answer over SSH in time" });
  assert.deepEqual(await say({ code: 0, stdout: "This account is currently not available.\n" }), { accounts: [], failure: "Your account there gives no shell" });
  const d = setup(t);
  writeFileSync(d.down, "");
  const down = await d.read();
  assert.deepEqual(down.accounts, []);
  assert.match(down.failure, /did not answer over SSH/);
  assert.ok(!down.failure.includes("port 22"), "ssh's own text is matched, never shown");
});

test("the login shell's profile sets PATH, and its output changes nothing", { ...opts, ...needs(ZSH ?? "/bin/zsh") }, async (t) => {
  const d = setup(t, { shell: ZSH });
  const own = join(d.home, "own tools");
  mkdirSync(own);
  // Only status checks run in these zsh tests, and each stand-in comes first on PATH.
  writeFileSync(join(own, "claude"), "#!/bin/sh\necho '{\"loggedIn\":true}'\n");
  chmodSync(join(own, "claude"), 0o755);
  writeFileSync(join(d.home, ".zprofile"), `export PATH="${own}:$PATH"\necho 'Welcome, someone@example.com'\n`);
  assert.equal((await d.one("claude")).state, "signed_in");
});

test("the stored proxy reaches the CLI unless the profile sets one; the check writes nothing on the node", opts, async (t) => {
  const d = setup(t);
  d.cli("claude", `[ "$HTTPS_PROXY $https_proxy $HTTP_PROXY $NO_PROXY" = "http://192.0.2.1:8888 http://192.0.2.1:8888 http://192.0.2.1:8888 localhost,127.0.0.1" ] && echo '{"loggedIn":true}' || echo '{"loggedIn":false}'`);
  const list = () => readdirSync(d.home, { recursive: true }).sort();
  const before = list();
  assert.equal((await d.one("claude")).state, "signed_out");
  assert.equal((await d.one("claude", { proxy: "http://192.0.2.1:8888" })).state, "signed_in");
  assert.deepEqual(list(), before);
  if (ZSH !== null) {
    const z = setup(t, { shell: ZSH });
    z.cli("claude", `[ "$HTTPS_PROXY" = http://198.51.100.7:1 ] && echo '{"loggedIn":true}'`);
    writeFileSync(join(z.home, ".zprofile"), 'export HTTPS_PROXY=http://198.51.100.7:1 PATH="$HOME/.local/bin:$PATH"\n');
    assert.equal((await z.one("claude", { proxy: "http://192.0.2.1:8888" })).state, "signed_in", "the profile's own proxy stays");
  }
});

test("nodes.json keeps a queue and a proxy, and refuses a proxy with a password", (t) => {
  const d = fakeNode(t);
  for (const good of ["http://192.0.2.1:8888", "https://proxy.example.com", "http://p:1"]) assert.ok(isProxyUrl(good), good);
  for (const bad of ["", "192.0.2.1:8888", "http://user:secret@proxy:1", "http://p:1/x", "http://p $(id)", "http://-p", "socks5://p:1", "http://p:1\n"]) assert.equal(isProxyUrl(bad), false, bad);
  writeNodeConfig(d.dir, "build-2", { queue: "/jobs", proxy: "http://p:1" });
  assert.deepEqual(readNodeConfig(d.dir, "build-2"), { queue: "/jobs", proxy: "http://p:1" });
  writeNodeConfig(d.dir, "build-2", { proxy: "http://p:1" });
  assert.deepEqual(readNodeConfig(d.dir, "build-2"), { proxy: "http://p:1" });
  assert.throws(() => writeNodeConfig(d.dir, "build-2", { proxy: "http://user:secret@p:1" }), TypeError);
  writeNodeConfig(d.dir, "build-2", {});
  assert.deepEqual(JSON.parse(readFileSync(join(d.dir, "nodes.json"), "utf8")), { nodes: {} });
});

/**
 * Runs a login's remote command the way sshd would, with `input` typed. The proxy is a closed port, so
 * /usr/bin/curl's question to the login's site never leaves this computer; the first Return answers it.
 */
function login(d, provider, { input = "\n", proxy = "http://127.0.0.1:1" } = {}) {
  const argv = nodeSignInArgv(d.node, provider, { proxy });
  const r = spawnSync(d.ssh, hermetic(argv.slice(1)), { input, encoding: "utf8", timeout: 30_000 });
  return { code: r.status, text: r.stdout + r.stderr };
}

test("a login runs in its own terminal connection, with the node as one argument", () => {
  const argv = nodeSignInArgv("build-2", "antigravity");
  assert.equal(argv[0], "/usr/bin/ssh");
  assert.ok(argv.includes("-tt") && argv.includes("ControlMaster=no") && argv.includes("BatchMode=yes"));
  assert.deepEqual(argv.slice(-3, -1), ["build-2", "--"]);
  for (const bad of ["-oProxyCommand=x", "a b", "a;b", ""]) assert.throws(() => nodeSignInArgv(bad, "claude"), TypeError);
  for (const bad of ["gemini", "github", "agy", "claude; id", undefined]) assert.equal(isNodeAccountProvider(bad), false);
  for (const provider of NODE_ACCOUNT_PROVIDERS) execFileSync("/bin/sh", ["-n", "-c", nodeSignInArgv("build-2", provider).at(-1)]);
  execFileSync("/bin/sh", ["-n", "-c", accountsCommand(NODE_ACCOUNT_PROVIDERS)]);
});

test("each login runs the CLI's no-browser flow, says where it signs in, and keeps the exit code", opts, (t) => {
  const d = setup(t);
  for (const provider of ["claude", "codex", "kimi", "copilot"]) {
    if (!existsSync(join("/usr/bin", ACCOUNT_CLI[provider]))) assert.equal(login(d, provider).code, 127, "not installed");
    d.cli(ACCOUNT_CLI[provider], "echo \"ran: $*\"; exit 4");
    const failed = login(d, provider);
    assert.equal(failed.code, 4, failed.text);
    assert.match(failed.text, new RegExp(`ran: ${NODE_LOGIN[provider].args}\\r?\\n`));
    assert.match(failed.text, /on build-2, not on this computer\. The sign-in is stored on build-2\./);
    assert.match(failed.text, /did not finish \(exit 4\)/);
    assert.ok(failed.text.includes(NODE_LOGIN[provider].how), failed.text);
  }
  assert.deepEqual(Object.values(NODE_LOGIN).filter(({ how }) => how.includes("'")), [], "the text sits inside single quotes");
});

test("Antigravity's login on a node: a link and a code, then the first-run setup, like the Mac's", opts, (t) => {
  const d = setup(t);
  const state = join(d.home, "signed-in");
  const cache = join(d.home, ".gemini", "antigravity-cli", "cache");
  d.cli("agy", `echo "$*" >> "${d.home}/calls"
case "$*" in
  'login --status') [ -f '${state}' ] || { echo 'Error: not signed in' >&2; exit 1; } ;;
  'login --no-browser') : > '${state}' ;;
  --settings*) mkdir -p '${cache}'; echo '{"consumerOnboardingComplete": true}' > '${cache}/onboarding.json' ;;
esac`);
  const { code, text } = login(d, "antigravity", { input: "\n\n" });
  assert.equal(code, 0, text);
  assert.match(text, /paste the code you get into the window/);
  assert.match(text, /starts ticked/, "the user hears about the data-use choice");
  assert.match(text, /Signed in to Antigravity\./);
  assert.ok(!/@[A-Z]+@/.test(text) && !text.includes("Your browser opens next"), text);
  const calls = readFileSync(join(d.home, "calls"), "utf8").trim().split("\n");
  assert.deepEqual(calls.slice(0, 2), ["login --status", "login --no-browser"]);
  assert.match(calls[2], /^--settings \{"trustedWorkspaces":\["[^"]+"\]\}$/);
  assert.equal(existsSync(/\["([^"]+)"\]/.exec(calls[2])[1]), false, "the empty folder is gone");
});

test("a node that cannot reach the login's site says so, and how to set the proxy, before the CLI runs", opts, (t) => {
  const d = setup(t);
  d.cli("claude", "echo ran");
  const { text } = login(d, "claude");
  assert.match(text, /build-2 cannot reach claude\.ai/);
  assert.match(text, /kairos node configure build-2 --proxy http:\/\/<host>:<port>/);
  assert.match(text, /Press Return to try anyway\.[^]*ran/);
});

test("one source: the scripts are what the Mac runs, and the rules are the ones its rows use", () => {
  for (const provider of ["claude", "codex", "kimi", "copilot", "gemini", "antigravity", "github"]) {
    assert.match(statusScript(provider), /^command -v [a-z]+ >\/dev\/null 2>&1 \|\| exit 127; /);
    execFileSync("/bin/sh", ["-n", "-c", statusScript(provider)]);
  }
  assert.deepEqual([...antigravityLogin().matchAll(/@[A-Z]+@/g)].map(String).sort(), ["@DONE@", "@INTRO@", "@LOGIN@", "@REPORT@", "@RETRY@"]);
  assert.deepEqual(accountState("antigravity", { exitCode: 0, stdout: "kairos-antigravity-auth=setup\n", stderr: "", timedOut: false }), { kind: "signed-out", setup: true });
});
