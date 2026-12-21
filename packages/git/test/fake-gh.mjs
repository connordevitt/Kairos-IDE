// A fake `gh` for the M9 section 7.6 tests (KAI-088 lane C). It never reaches GitHub. State lives
// in FAKE_GH_STATE (a JSON file): `{ "auth": true|false, "prs": [...] }`. Every call appends its
// argv and stdin to FAKE_GH_LOG, so a test can prove no token flag or value was ever passed.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT = `#!${process.execPath}
const fs = require("node:fs");
const statePath = process.env.FAKE_GH_STATE;
const logPath = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
let input = "";
try { input = fs.readFileSync(0, "utf8"); } catch {}
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
if (logPath) fs.appendFileSync(logPath, JSON.stringify({ args, input, env: { GH_PROMPT_DISABLED: process.env.GH_PROMPT_DISABLED ?? null, GH_TOKEN: process.env.GH_TOKEN ? "set" : null } }) + "\\n");
const flag = (name) => { const a = args.find((x) => x.startsWith("--" + name + "=")); return a === undefined ? undefined : a.slice(name.length + 3); };
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
if (args[0] === "auth" && args[1] === "status") {
  if (state.auth) { process.stdout.write("github.com\\n  Logged in to github.com account fixture (keyring)\\n"); process.exit(0); }
  process.stderr.write("You are not logged into any GitHub hosts. To log in, run: gh auth login\\n"); process.exit(1);
}
if (!state.auth) { process.stderr.write("To get started with GitHub CLI, please run:  gh auth login\\n"); process.exit(4); }
if (args[0] === "pr" && args[1] === "list") {
  const head = flag("head");
  const rows = state.prs.filter((p) => p.headRefName === head).sort((a, b) => b.number - a.number);
  process.stdout.write(JSON.stringify(rows) + "\\n"); process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  if (state.failCreate) { process.stderr.write("pull request create failed: GraphQL: token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 rejected\\n"); process.exit(1); }
  const head = flag("head"), base = flag("base"), title = flag("title");
  if (state.prs.some((p) => p.headRefName === head && p.state === "OPEN")) { process.stderr.write("a pull request for branch already exists\\n"); process.exit(1); }
  const number = (state.prs.reduce((m, p) => Math.max(m, p.number), 0)) + 1;
  const url = "https://github.invalid/fixture/repo/pull/" + number;
  state.prs.push({ number, url, state: "OPEN", mergedAt: null, isDraft: false, headRefName: head, baseRefName: base, title, body: input });
  save();
  process.stdout.write(url + "\\n"); process.exit(0);
}
// KAI-193 (M21): \`gh api user\` answers state.user; \`gh repo clone OWNER/REPO <path>\` clones the local
// repository state.repos[OWNER/REPO] names, or answers GitHub's not-found text.
if (args[0] === "api" && args[1] === "user") {
  if (!state.user) { process.stderr.write("HTTP 401: Bad credentials (https://api.github.com/user)\\nTry authenticating with:  gh auth login\\n"); process.exit(1); }
  process.stdout.write(JSON.stringify({ login: state.user.login, id: state.user.id, name: "Fixture", email: null }) + "\\n"); process.exit(0);
}
if (args[0] === "repo" && args[1] === "clone") {
  const source = (state.repos || {})[args[2]];
  if (state.cloneWaits) {
    // A slow or cut clone: part of the repository is on disk, and a process of gh's own keeps writing
    // until the file state.cloneWaits names exists.
    fs.mkdirSync(args[3] + "/.git", { recursive: true }); fs.writeFileSync(args[3] + "/.git/partial", "x");
    const writer = "const fs=require('fs');const[d,go]=process.argv.slice(1);setInterval(()=>{if(fs.existsSync(go))process.exit(0);fs.mkdirSync(d,{recursive:true});fs.writeFileSync(d+'/writing',String(Date.now()))},20)";
    require("node:child_process").spawnSync(process.execPath, ["-e", writer, args[3], state.cloneWaits], { stdio: "inherit" });
    fs.rmSync(args[3], { recursive: true, force: true });
  }
  if (state.cloneFails) {
    fs.mkdirSync(args[3] + "/.git", { recursive: true }); fs.writeFileSync(args[3] + "/.git/partial", "x");
    process.stderr.write(state.cloneFails + "\\n"); process.exit(1);
  }
  if (!source) { process.stderr.write("GraphQL: Could not resolve to a Repository with the name '" + args[2] + "'. (repository)\\n"); process.exit(1); }
  const r = require("node:child_process").spawnSync("git", ["clone", "--quiet", source, args[3]], { encoding: "utf8" });
  // As real gh does, origin is GitHub's URL, not the local stand-in it was cloned from.
  if (r.status === 0) require("node:child_process").spawnSync("git", ["-C", args[3], "remote", "set-url", "origin", (state.origins || {})[args[2]] || "https://github.com/" + args[2] + ".git"]);
  process.stderr.write(r.stderr || ""); process.exit(r.status === null ? 1 : r.status);
}
process.stderr.write("fake gh: unsupported " + args.join(" ") + "\\n"); process.exit(2);
`;

/** Writes `<dir>/bin/gh` and its state file; returns paths and a state writer. */
export function installFakeGh(dir, initial = { auth: true, prs: [] }) {
  const bin = join(dir, "fake-gh-bin");
  mkdirSync(bin, { recursive: true });
  const gh = join(bin, "gh");
  writeFileSync(gh, SCRIPT);
  chmodSync(gh, 0o755);
  const state = join(dir, "fake-gh-state.json");
  const log = join(dir, "fake-gh-log.jsonl");
  writeFileSync(state, JSON.stringify(initial));
  writeFileSync(log, "");
  return { bin, gh, state, log, env: { FAKE_GH_STATE: state, FAKE_GH_LOG: log }, set: (value) => writeFileSync(state, JSON.stringify(value)) };
}
