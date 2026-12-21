#!/usr/bin/env node
// QA for Focus Queue-style agent placement, end to end, on a throwaway kairosd (KAI-088 lane A).
//
// One command walks every placement status and reason through the real binaries: a kairosd on a
// temporary support root, two temp Git repositories in two projects (one matched by its Git
// common dir, one by a clone's `origin` URL), `kairos placement` for each answer, a replayed
// command_id that creates no second task, a launch with no --task that kairosd places and
// provisions, refused launches that start nothing, and a relaunch from inside the agent's own
// worktree that keeps M9's immutable assignment (same agent, same worktree). Step 11b drives the
// desktop's New task and New agent (KAI-099) through the renderer's own bridge and body builders:
// a project-named placement that creates a task, one that routes to the task its prompt names,
// a New agent on that task, a selected project whose checkout another project shares (KAI-323), and
// the refusal of another project's task. It then stops everything and deletes the root.
//
// It never touches real Kairos or Focus Queue data: the root must be under a temp or scratchpad
// folder, and the script refuses the real support folder (scoped-data-e2e.mjs's rootProblem).
//
//   pnpm exec tsc -b services/kairosd apps/cli apps/desktop
//   pnpm exec node scripts/qa/placement-e2e.mjs [--root <dir>] [--host-bin <kairos-pty>] [--keep]
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { rootProblem } from "./scoped-data-e2e.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** A fresh lowercase UUIDv7, so one test can replay the same command_id. */
function uuidv7() {
  const time = Date.now().toString(16).padStart(12, "0");
  const rand = randomBytes(10).toString("hex");
  const variant = ((Number.parseInt(rand[3], 16) & 0x3) | 0x8).toString(16);
  return `${time.slice(0, 8)}-${time.slice(8, 12)}-7${rand.slice(0, 3)}-${variant}${rand.slice(4, 7)}-${rand.slice(7, 19)}`;
}

function defaultHostBin() {
  const common = spawnSync("git", ["-C", REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim();
  return common ? join(dirname(common), "target", "release", "kairos-pty") : "";
}

async function main() {
  const { values } = parseArgs({ options: { root: { type: "string" }, "host-bin": { type: "string" }, keep: { type: "boolean", default: false } } });
  const node = process.execPath;
  const kairosdMain = join(REPO, "services", "kairosd", "dist", "main.js");
  const cliMain = join(REPO, "apps", "cli", "dist", "main.js");
  for (const built of [kairosdMain, cliMain]) {
    if (!existsSync(built)) throw new Error(`missing ${built}; run: pnpm exec tsc -b services/kairosd apps/cli`);
  }
  const hostBin = values["host-bin"] ?? process.env.KAIROS_PTY_BIN ?? defaultHostBin();
  if (!hostBin || !existsSync(hostBin)) throw new Error(`no kairos-pty at ${hostBin || "(unset)"}; pass --host-bin or set KAIROS_PTY_BIN`);

  const root = values.root ? resolve(values.root) : mkdtempSync(join(realpathSync(tmpdir()), "kpl-"));
  const problem = rootProblem(root);
  if (problem) throw new Error(`refusing --root: ${problem}`);
  mkdirSync(root, { recursive: true });
  const support = join(root, "support");
  const checks = [];
  const check = (name, ok, detail = "") => {
    checks.push({ name, ok: Boolean(ok) });
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${detail}` : ""}`);
  };
  const heading = (text) => console.log(`\n== ${text}`);

  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("KAIROS_")));
  const kairos = (args, { json = true, show = true, cwd = root } = {}) => {
    const dash = args.indexOf("--");
    const argv = [...(dash === -1 ? args : args.slice(0, dash)), "--support", support, ...(json ? ["--json"] : []), ...(dash === -1 ? [] : args.slice(dash))];
    const r = spawnSync(node, [cliMain, ...argv], { encoding: "utf8", env: cleanEnv, cwd });
    if (show) {
      console.log(`$ (cd ${cwd}) kairos ${argv.map((a) => (/[\s"'$]/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
      if (r.stdout) process.stdout.write(`${r.stdout.trim().slice(0, 500)}${r.stdout.trim().length > 500 ? " ..." : ""}\n`);
      if (r.stderr) process.stdout.write(r.stderr.split("\n").map((l) => (l ? `  stderr: ${l}` : l)).join("\n"));
      console.log(`  (exit ${r.status})`);
    }
    let parsed = null;
    try { parsed = JSON.parse(r.stdout); } catch { /* text output */ }
    return { code: r.status, out: r.stdout, err: r.stderr, body: parsed?.response?.body ?? null, error: parsed?.response?.error ?? null };
  };
  const place = (cwd, prompt, extra = [], opts = {}) => {
    const r = kairos(["placement", "--prompt", prompt, "--cwd", cwd, ...extra], opts);
    return { ...r, p: r.body?.placement ?? null };
  };
  const gitEnv = { ...cleanEnv, GIT_AUTHOR_NAME: "QA", GIT_AUTHOR_EMAIL: "qa@example.invalid", GIT_COMMITTER_NAME: "QA", GIT_COMMITTER_EMAIL: "qa@example.invalid" };
  const git = (dir, ...args) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv });
  const newRepo = (name, origin = null) => {
    const dir = join(root, name);
    mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "README.md"), `# ${name}\n`);
    git(dir, "add", "README.md");
    git(dir, "commit", "-q", "-m", "init");
    if (origin) git(dir, "remote", "add", "origin", origin);
    return realpathSync(dir);
  };
  const taskCount = () => kairos(["task", "list", "--all"], { show: false }).out.match(/"task_id"/g)?.length ?? 0;

  console.log(`QA root (throwaway; deleted at the end${values.keep ? " unless --keep" : ""}): ${root}`);
  console.log(`kairos-pty: ${hostBin}`);

  let daemon = null;
  const sessions = [];
  try {
    heading("1. Start a throwaway kairosd on the temp support root");
    const stderrLog = join(root, "kairosd.stderr.log"); // only a failed start or a crash
    const daemonLog = join(support, "logs", "kairosd.log");
    const logFd = openSync(stderrLog, "a");
    // KAI-099: kairosd resolves `claude` from HOME/.local/bin first, so a stand-in there records the
    // arguments the Claude profile sends and the real Claude never starts.
    const fakeHome = join(root, "home");
    mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });
    const claudeLog = join(root, "claude-argv.txt");
    writeFileSync(join(fakeHome, ".local", "bin", "claude"), `#!/bin/sh\nfor a in "$@"; do echo "$a"; done > '${claudeLog}'\nexec sleep 600\n`, { mode: 0o755 });
    daemon = spawn(node, [kairosdMain, "--support", support], { env: { ...cleanEnv, HOME: fakeHome, KAIROS_PTY_BIN: hostBin }, stdio: ["ignore", logFd, logFd] });
    const exited = new Promise((r) => daemon.once("exit", (code, signal) => r({ code, signal })));
    let ready = false;
    for (const deadline = Date.now() + 30_000; Date.now() < deadline && !ready; await sleep(250)) {
      if (daemon.exitCode !== null) break;
      ready = kairos(["project", "list"], { show: false }).code === 0;
    }
    check("kairosd answers on the temp root", ready, `pid ${daemon.pid}, log ${daemonLog}`);
    if (!ready) throw new Error(`kairosd did not become ready; see ${daemonLog} and ${stderrLog}`);

    heading("2. Two projects, two temp repositories (Beta's is matched through a clone's origin)");
    const repoA = newRepo("alpha");
    const repoB = newRepo("beta", "git@github.com:example/beta.git");
    const cloneB = newRepo("beta-clone", "https://github.com/Example/Beta.git");
    const unregistered = newRepo("loose");
    const plain = join(root, "plain");
    mkdirSync(plain);
    const alpha = kairos(["project", "create", "--name", "Alpha"]).body.project_id;
    const beta = kairos(["project", "create", "--name", "Beta"]).body.project_id;
    kairos(["project", "add-repository", alpha, "--path", repoA]);
    kairos(["project", "add-repository", beta, "--path", repoB]);
    check("projects Alpha and Beta exist with one repository each", Boolean(alpha && beta));

    heading("3. placed / created-task: a prompt in Alpha's checkout makes ALP-001");
    const commandId = uuidv7();
    const created = place(repoA, "Fix the login redirect", ["--command-id", commandId]);
    const p1 = created.p;
    check("status placed, reason created-task, key ALP-001", created.code === 0 && p1?.status === "placed" && p1.reason === "created-task" && p1.task_key === "ALP-001" && p1.task_created === true, p1 ? `${p1.status}/${p1.reason} ${p1.task_key}` : created.err);
    check("record names the project, repository and the three data files", p1?.project_id === alpha && p1.repository_path === repoA && [p1.user_data_path, p1.project_data_path, p1.task_data_path].every((f) => f && existsSync(f)));
    const mode = p1 ? lstatSync(p1.record_path).mode & 0o777 : 0;
    check("placement record is a regular 0600 file", p1 && lstatSync(p1.record_path).isFile() && mode === 0o600, `mode ${mode.toString(8)} ${p1?.record_path}`);
    check("record file matches the KSP answer", p1 && JSON.parse(readFileSync(p1.record_path, "utf8")).task_id === p1.task_id);

    heading("4. Idempotent create: replaying the command_id makes no second task");
    const before = taskCount();
    const replay = place(repoA, "Fix the login redirect", ["--command-id", commandId]);
    check("replay returns the same task with receipt.replayed true", replay.p?.task_id === p1?.task_id && replay.body?.receipt?.replayed === true);
    check("task count unchanged after the replay", taskCount() === before, `${before} -> ${taskCount()}`);
    const reuse = place(repoA, "A different prompt", ["--command-id", commandId]);
    check("the same command_id with a different prompt is E_IDEMPOTENCY_CONFLICT", reuse.code !== 0 && reuse.error?.code === "E_IDEMPOTENCY_CONFLICT", reuse.error?.code ?? "");

    heading("5. placed / prompt-ticket and explicit-task");
    const ticket = place(repoA, "Continue alp work: ALP-001 needs tests");
    check("a prompt naming ALP-001 finds it (prompt-ticket), no new task", ticket.p?.reason === "prompt-ticket" && ticket.p.task_id === p1?.task_id && taskCount() === before);
    const explicit = place(repoA, "", ["--task", "alp-001"]);
    check("--task alp-001 finds it ignoring case (explicit-task)", explicit.p?.reason === "explicit-task" && explicit.p.task_id === p1?.task_id);

    heading("6. placed by origin: a clone of Beta's remote places into Beta as BET-001");
    const viaOrigin = place(cloneB, "Speed up the build");
    check("origin URL match: placed/created-task BET-001 in Beta", viaOrigin.p?.status === "placed" && viaOrigin.p.project_id === beta && viaOrigin.p.task_key === "BET-001", viaOrigin.p ? `${viaOrigin.p.project_name} ${viaOrigin.p.task_key}` : "");

    heading("7. project-inbox: no repository, unregistered repository, no task");
    const noRepo = place(plain, "Write the quarterly notes");
    check("plain folder: project-inbox/no-repository in All (KAI-187), task ALL-001", noRepo.code === 0 && noRepo.p?.status === "project-inbox" && noRepo.p.reason === "no-repository" && noRepo.p.project_name === "All" && noRepo.p.project_inbox === true && noRepo.p.task_key === "ALL-001");
    const loose = place(unregistered, "Tidy the loose repo", ["--no-create"]);
    check("unregistered repository: project-inbox/unregistered-repository, All, no task", loose.p?.status === "project-inbox" && loose.p.reason === "unregistered-repository" && loose.p.project_id === noRepo.p?.project_id && loose.p.task_id === null);
    const noTask = place(repoA, "", []);
    check("Alpha checkout, empty prompt: project-inbox/no-task, project Alpha", noTask.p?.status === "project-inbox" && noTask.p.reason === "no-task" && noTask.p.project_id === alpha);

    heading("8. blocked-conflict: conflicting (task vs. cwd) and ambiguous (two projects match)");
    const conflict = place(repoB, "", ["--task", "ALP-001"]);
    check("ALP-001 from Beta's checkout: blocked-conflict/conflicting, exit 1", conflict.code === 1 && conflict.p?.status === "blocked-conflict" && conflict.p.reason === "conflicting");
    const gamma = kairos(["project", "create", "--name", "Gamma"]).body.project_id;
    const repoG = newRepo("gamma", "ssh://git@github.com/example/beta");
    kairos(["project", "add-repository", gamma, "--path", repoG]);
    const ambiguous = place(cloneB, "Who owns this?");
    check("clone now matches Beta and Gamma by origin: blocked-conflict/ambiguous, both candidates, no task", ambiguous.code === 1 && ambiguous.p?.reason === "ambiguous" && ambiguous.p.candidates.includes(beta) && ambiguous.p.candidates.includes(gamma) && ambiguous.p.task_id === null);

    heading("9. session create with no --task: kairosd places, then provisions the worktree");
    const tasksBeforeLaunch = taskCount();
    const launch = kairos(["session", "create", "--provider", "generic", "--prompt", "Add a health check", "--", "/bin/sh", "-c", "exec sleep 600"], { cwd: repoA });
    const lb = launch.body;
    if (lb?.session_id) sessions.push(lb.session_id);
    check("launch placed as ALP-002 and started a session", launch.code === 0 && lb?.session_id && lb.placement?.status === "placed" && lb.placement.task_key === "ALP-002", lb ? `session ${lb.session_id} agent ${lb.agent_id}` : launch.err);
    const worktrees = git(repoA, "worktree", "list", "--porcelain").stdout;
    const linked = worktrees.split("\n\n").filter((b) => b.startsWith("worktree ") && !b.startsWith(`worktree ${repoA}\n`));
    check("kairosd provisioned one linked worktree on its own branch", linked.length === 1 && /branch refs\/heads\/(?!main\n)/.test(linked[0] ?? ""), linked[0]?.split("\n").join(" | ") ?? "none");
    const worktree = linked[0]?.split("\n")[0]?.slice("worktree ".length);

    heading("10. Refused launches start nothing");
    const sessionsBefore = kairos(["session", "list", "--all"], { show: false }).out.match(/"session_id"/g)?.length ?? 0;
    const inbox = kairos(["session", "create", "--provider", "generic", "--prompt", "Plan the offsite", "--", "/bin/sh", "-c", "exec sleep 600"], { cwd: plain });
    check("launch from a plain folder refuses E_WORKSPACE_UNAVAILABLE (project-inbox), exit 3", inbox.code === 3 && inbox.error?.code === "E_WORKSPACE_UNAVAILABLE" && inbox.error?.details?.placement_status === "project-inbox", inbox.error?.message ?? inbox.err);
    const blocked = kairos(["session", "create", "--provider", "generic", "--prompt", "Who owns this?", "--", "/bin/sh", "-c", "exec sleep 600"], { cwd: cloneB });
    check("launch from the ambiguous clone refuses E_WORKSPACE_CONFLICT (blocked-conflict), exit 3", blocked.code === 3 && blocked.error?.code === "E_WORKSPACE_CONFLICT", blocked.error?.message ?? blocked.err);
    const sessionsAfter = kairos(["session", "list", "--all"], { show: false }).out.match(/"session_id"/g)?.length ?? 0;
    check("no session started by either refusal", sessionsAfter === sessionsBefore, `${sessionsBefore} -> ${sessionsAfter}`);
    check("only the inbox refusal created a task (in All), the blocked one none", taskCount() === tasksBeforeLaunch + 2, `${tasksBeforeLaunch} -> ${taskCount()}`);

    heading("11. Relaunch from inside the agent's worktree keeps the M9 assignment");
    if (lb?.session_id) kairos(["session", "terminate", lb.session_id, "--grace-ms", "500"]);
    await sleep(1000);
    const again = worktree ? kairos(["session", "create", "--provider", "generic", "--prompt", "Continue ALP-002", "--", "/bin/sh", "-c", "exec sleep 600"], { cwd: worktree }) : { code: -1, body: null };
    if (again.body?.session_id) sessions.push(again.body.session_id);
    check("relaunch placed ALP-002 by prompt ticket and reused agent one", again.code === 0 && again.body?.placement?.reason === "prompt-ticket" && again.body.placement.task_key === "ALP-002" && again.body.agent_id === lb?.agent_id, again.body ? `agent ${again.body.agent_id}` : again.err);
    check("record names the same worktree path and branch", again.body?.placement?.workspace_path === worktree && Boolean(again.body?.placement?.branch), `${again.body?.placement?.workspace_path} ${again.body?.placement?.branch}`);
    const after = git(repoA, "worktree", "list", "--porcelain").stdout.split("\n\n").filter((b) => b.startsWith("worktree ") && !b.startsWith(`worktree ${repoA}\n`));
    check("no second worktree was provisioned", after.length === 1);

    heading("11b. Desktop New task and New agent (KAI-099), through the renderer's own bridge and bodies");
    // The app's path minus the webview: createBridge over a desktop-role KSP connection (the
    // Rust relay's stand-in), runCommand's command rule, and LaunchDialog's body builders.
    const { resolveEndpoint, readToken } = await import(pathToFileURL(join(REPO, "apps", "cli", "dist", "endpoint.js")).href);
    const { nodeOpener } = await import(pathToFileURL(join(REPO, "apps", "desktop", "test", "node-link.mjs")).href);
    const { createBridge } = await import(pathToFileURL(join(REPO, "apps", "desktop", "dist", "renderer", "bridge", "create.js")).href);
    const { runCommand } = await import(pathToFileURL(join(REPO, "apps", "desktop", "dist", "renderer", "commands.js")).href);
    const { profilePlan, placedLaunchBody, placementNote } = await import(pathToFileURL(join(REPO, "apps", "desktop", "dist", "renderer", "launch-options.js")).href);
    const { sessionCreateBody } = await import(pathToFileURL(join(REPO, "apps", "desktop", "dist", "renderer", "queue", "placements.js")).href);
    const DIMS = { cols: 80, rows: 24 };
    // The rail's New Task and New Agent bodies: profilePlan, then placedLaunchBody or sessionCreateBody.
    const newTaskBody = (draft, projectId) => {
      const plan = profilePlan(draft.profile, draft.choices, draft.prompt);
      return plan.ok ? { ok: true, build: (id) => placedLaunchBody(id, projectId, draft.prompt, plan, DIMS) } : plan;
    };
    const newAgentBody = (draft, taskId) => {
      const plan = profilePlan(draft.profile, draft.choices, draft.prompt);
      return plan.ok ? { ok: true, build: (id) => sessionCreateBody(id, taskId, plan.provider, plan.options, DIMS) } : plan;
    };
    const endpoint = resolveEndpoint({ support, env: cleanEnv });
    const bridge = createBridge({ open: nodeOpener(endpoint.socket, readToken(endpoint)), daemonStatus: async () => ({ state: "ready", remediation: null }), daemonEnsureStarted: async () => ({ state: "ready", remediation: null }), securityReport: async () => ({}) });
    const app = async (planned) => {
      if (!planned.ok) return { phase: "failed", message: planned.message };
      return runCommand({ type: "session.create", progressLabel: "Placing…", call: (type, body) => bridge.ksp.call(type, body), body: (commandId) => planned.build(commandId), onPhase: () => {} });
    };
    // A Claude-shaped launch: the claude profile's login-shell field, with a stand-in script that records its argv.
    // No binary or command is sent (KAI-099): the Claude profile names `claude`, and kairosd resolves the stand-in.
    const shell = { profile: "claude", choices: { model: "claude-opus-5-5", effort: "high", includePrompt: true } };
    try {
      const fresh = await app(newTaskBody({ ...shell, prompt: "Add the desktop New task\nwith routing" }, alpha));
      const fp = fresh.body?.placement;
      if (fresh.body?.session_id) sessions.push(fresh.body.session_id);
      console.log(`  New task -> ${fresh.phase} ${placementNote(fp) ?? fresh.message ?? ""}`);
      check("New task in Alpha: placed/created-task ALP-003 titled from the first line, session started", fresh.phase === "done" && fp?.reason === "created-task" && fp.task_key === "ALP-003" && fp.task_title === "Add the desktop New task" && Boolean(fresh.body.session_id), placementNote(fp) ?? fresh.message);
      check("the record names Alpha's checkout as the placement cwd", fp?.cwd === repoA, fp?.cwd);
      const routed = await app(newTaskBody({ ...shell, prompt: "Continue ALP-003 from the desktop" }, alpha));
      if (routed.body?.session_id) sessions.push(routed.body.session_id);
      check("New task naming ALP-003 routes to it (prompt-ticket) and adds an agent, no new task", routed.phase === "done" && routed.body.placement?.reason === "prompt-ticket" && routed.body.placement.task_id === fp?.task_id && placementNote(routed.body.placement)?.startsWith("Added to ALP-003") === true, placementNote(routed.body?.placement) ?? routed.message);
      await sleep(500);
      const seen = existsSync(claudeLog) ? readFileSync(claudeLog, "utf8").trim().split("\n") : [];
      check("the Claude profile forwards --model, --effort, then the prompt as the agent's arguments", JSON.stringify(seen) === JSON.stringify(["--model", "claude-opus-5-5", "--effort", "high", "Continue ALP-003 from the desktop"]), JSON.stringify(seen));
      const added = fp ? await app(newAgentBody({ ...shell, prompt: "" }, fp.task_id)) : { phase: "failed" };
      if (added.body?.session_id) sessions.push(added.body.session_id);
      check("New agent on ALP-003 launches on that task", added.phase === "done" && Boolean(added.body.agent_id) && added.body.agent_id !== fresh.body?.agent_id, added.message ?? `agent ${added.body?.agent_id}`);
      const task = fp ? await bridge.ksp.call("task.get", { task_id: fp.task_id }) : null;
      check("task.get shows three agents on ALP-003", task?.task?.agents?.length === 3, `${task?.task?.agents?.length ?? 0} agents`);
      const linkedNow = git(repoA, "worktree", "list", "--porcelain").stdout.split("\n\n").filter((b) => b.startsWith("worktree ") && !b.startsWith(`worktree ${repoA}\n`));
      check("each desktop agent got its own worktree (1 earlier + 3)", linkedNow.length === 4, `${linkedNow.length} linked worktrees`);
      // KAI-099: a project's repository is optional (Focus Queue needs only a name).
      const notes = kairos(["project", "create", "--name", "Notes"]).body.project_id;
      const none = await app(newTaskBody({ ...shell, prompt: "Plan the offsite" }, notes));
      if (none.body?.session_id) sessions.push(none.body.session_id);
      const np = none.body?.placement;
      check("New task in a project with no repository launches in a scratch repository's worktree", none.phase === "done" && np?.reason === "created-task" && np.task_key === "NOT-001" && np.repository_path?.includes("/scratch-workspaces/") === true && Boolean(np.workspace_path ?? none.body.session_id), placementNote(np) ?? none.message);
      // The reported case: a project whose registered checkout was deleted.
      const qaProject = kairos(["project", "create", "--name", "Qa"]).body.project_id;
      const doomed = newRepo("qa-gone");
      kairos(["project", "add-repository", qaProject, "--path", doomed]);
      rmSync(doomed, { recursive: true, force: true });
      const dead = await app(newTaskBody({ ...shell, prompt: "Simple task" }, qaProject));
      if (dead.body?.session_id) sessions.push(dead.body.session_id);
      check("New task in a project whose checkout was deleted launches in the scratch repository instead of refusing", dead.phase === "done" && dead.body.placement?.task_key === "QA-001" && dead.body.placement.repository_path?.includes("/scratch-workspaces/") === true, placementNote(dead.body?.placement) ?? dead.message);
      const deadTask = dead.body?.placement?.task_id;
      const deadAgent = deadTask ? await app(newAgentBody({ ...shell, prompt: "" }, deadTask)) : { phase: "failed", message: "no task" };
      if (deadAgent.body?.session_id) sessions.push(deadAgent.body.session_id);
      check("New agent on that task launches too (no 'several repositories' refusal)", deadAgent.phase === "done", deadAgent.message ?? `agent ${deadAgent.body?.agent_id}`);
      // KAI-323: Gamma matches Beta's checkout too, but Beta is selected, so the launch is Beta's.
      const shared = await app(newTaskBody({ ...shell, prompt: "Fix the shared checkout" }, beta));
      if (shared.body?.session_id) sessions.push(shared.body.session_id);
      const sp = shared.body?.placement;
      check("New task in Beta, whose checkout Gamma also claims, is placed in Beta with Beta's repository", shared.phase === "done" && sp?.reason === "created-task" && sp.project_id === beta && sp.repository_path === repoB, placementNote(sp) ?? shared.message);
      const clash = await app({ ok: true, build: (id) => ({ ...newTaskBody({ ...shell, prompt: "" }, beta).build(id), placement: { project_id: beta, prompt: "", task_id: "ALP-001" } }) });
      check("New task in Beta naming Alpha's task refuses E_WORKSPACE_CONFLICT", clash.phase === "failed" && clash.message.startsWith("E_WORKSPACE_CONFLICT"), clash.message);
    } finally {
      bridge.dispose();
    }

    heading("12. Terminate and stop kairosd");
    for (const id of sessions) kairos(["session", "terminate", id, "--grace-ms", "500"], { show: false });
    daemon.kill("SIGTERM");
    const stop = await Promise.race([exited, sleep(15_000).then(() => null)]);
    check("kairosd stopped on SIGTERM", stop !== null, stop ? `exit ${stop.code ?? stop.signal}` : "still running after 15 s");
    daemon = stop === null ? daemon : null;
  } finally {
    heading("13. Clean up");
    if (daemon) {
      daemon.kill("SIGKILL");
      console.log(`killed kairosd ${daemon.pid}`);
    }
    const ps = spawnSync("/bin/ps", ["-axo", "pid=,args="], { encoding: "utf8" }).stdout.split("\n");
    for (const line of ps) {
      const [pid, ...args] = line.trim().split(/\s+/);
      if (pid && args.join(" ").includes(join(support, "run", "pty.sock"))) {
        try { process.kill(Number(pid), "SIGTERM"); console.log(`stopped kairos-pty ${pid}`); } catch { /* already gone */ }
      }
    }
    await sleep(500);
    if (values.keep) console.log(`kept ${root}`);
    else {
      rmSync(root, { recursive: true, force: true });
      console.log(`removed ${root}`);
    }
  }
  const failed = checks.filter((c) => !c.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${failed.length ? `; failed: ${failed.map((c) => c.name).join("; ")}` : ""}`);
  return failed.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code), (error) => {
    console.error(`placement QA stopped: ${error.message}`);
    process.exit(1);
  });
}
