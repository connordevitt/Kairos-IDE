// Fixture data for the demo daemon (KAI-091 lane 7): a queue that reads like a
// real Focus Queue day. Everything here is invented; no path, key, or log comes
// from a real machine. Times are offsets from the injected clock, so ages
// render naturally on every run.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** A deterministic UUIDv7-shaped id. `head` is distinct per row: views label agents by it. */
const id = (head, n) => `${head}-7c1e-7d2a-9b3c-${String(n).padStart(12, "0")}`;

export const IDS = Object.freeze({
  projects: Object.freeze({ kairos: id("0193a000", 1), focusQueue: id("0193a001", 2) }),
  tasks: Object.freeze({
    workbench: id("0193b000", 91),
    terminal: id("0193b001", 56),
    shell: id("0193b002", 87),
    release: id("0193b003", 94),
    providers: id("0193b004", 75),
    network: id("0193b005", 164),
  }),
  agents: Object.freeze({
    working: id("5e21c9a4", 1),
    approval: id("a7ff71e0", 2),
    blocked: id("c04b88d2", 3),
    idle: id("2e9d4f17", 4),
    done: id("91f3b6c8", 5),
    quiet: id("6bd0a352", 6),
    sleeping: id("f4817e9b", 7),
  }),
});

const summary = (what, why, how) => `What: ${what}\nWhy: ${why}\nHow: ${how}`;

// ---------------------------------------------------------------- terminal transcripts

const ESC = "\x1b[";
const sgr = (code, text) => `${ESC}${code}m${text}${ESC}0m`;
const dim = (text) => sgr("2", text);
const bold = (text) => sgr("1", text);
const red = (text) => sgr("31", text);
const green = (text) => sgr("32", text);
const yellow = (text) => sgr("33", text);
const blue = (text) => sgr("34", text);
const cyan = (text) => sgr("36", text);

// Every line stays within 60 columns, so a narrow workbench panel never wraps it.
const box = (title, rows) => {
  const width = 56;
  const line = (text, plainLength) => `│ ${text}${" ".repeat(Math.max(0, width - 2 - plainLength))} │`;
  return [`╭${"─".repeat(width)}╮`, line(bold(title), title.length), ...rows.map((row) => line(row, row.length)), `╰${"─".repeat(width)}╯`];
};

export const SHELL_PROMPT = `${green("demo@kairos")}:${blue("~/work")} $ `;

/** `screen` arrives in the attach snapshot; `stream` replays as live output after the first attach. */
const TRANSCRIPTS = {
  working: {
    screen: [
      ...box("Codex (demo transcript)", ["workspace: .worktrees/kai-091/agents/5e21c9a4", "task: KAI-091 Focus Queue-style IDE MVP"]),
      "",
      `${cyan("›")} Build the queue rail task cards from the lane contract.`,
      "",
      `${green("•")} ${bold("Explored")}`,
      `  └ ${cyan("Read")} Sidebar.tsx, load.ts, workbench/intents.ts`,
      `    ${cyan("Search")} "order_key" in packages/domain`,
      "",
      `${green("•")} ${bold("Edited")} src/renderer/queue/TaskCard.tsx (${green("+84")} ${red("-12")})`,
      `    ${dim("41")}  ${green('+  <span className={`priority ${task.priority}`}>')}`,
      `    ${dim("42")}  ${green("+    {PRIORITY_LABEL[task.priority]}")}`,
      `    ${dim("43")}  ${green("+  </span>")}`,
      `    ${dim("44")}  ${red('-  <span className="badge">{task.status}</span>')}`,
      "",
    ],
    stream: [
      `${green("•")} ${bold("Ran")} pnpm --filter @kairos/desktop exec node --test`,
      `  └ ${green("✔")} queue-view sorts pinned tasks first ${dim("(2.1ms)")}`,
      `    ${green("✔")} queue-view counts open and completed tasks ${dim("(0.4ms)")}`,
      `    ${green("✔")} order-key mints a key between two neighbours ${dim("(0.6ms)")}`,
      `    ${dim("ℹ tests 18  pass 18  fail 0")}`,
      "",
      `${yellow("◦")} Working ${dim("(3m 12s • esc to interrupt)")}`,
    ],
  },
  approval: {
    screen: [
      `${bold("Claude (generic adapter, demo transcript)")}`,
      "",
      `${cyan("›")} Wire the Dockview workbench into App.tsx.`,
      "",
      `${green("⏺")} I added the panel registry and the Supervise template.`,
      `${green("⏺")} ${bold("Update")}(apps/desktop/src/renderer/App.tsx)`,
      `  ⎿  Added 36 lines, removed 21 lines`,
      "",
    ],
    stream: [
      ...box("Bash command", ["pnpm run ci:quick", "Run the lane gate before committing"]),
      "",
      " Do you want to proceed?",
      ` ${cyan("❯ 1. Yes")}`,
      "   2. Yes, and don't ask again for pnpm run commands",
      "   3. No, and tell Claude what to do differently",
    ],
  },
  blocked: {
    screen: [
      ...box("Codex (demo transcript)", ["task: KAI-056 Terminals survive a daemon restart"]),
      "",
      `${cyan("›")} Reproduce the stale lease after a reattach and fix it.`,
      "",
      `${green("•")} ${bold("Ran")} node test/live/m15-c6-close.mjs --trials 20`,
      `  └ trial 01  attach ${green("ok")}    lease ${green("held")}`,
      `    trial 02  attach ${green("ok")}    lease ${green("held")}`,
      `    trial 03  attach ${green("ok")}    lease ${red("E_LEASE_HELD")}`,
      "",
    ],
    stream: [
      `${red("✘")} ${bold("Blocked:")} the live driver needs a kairos-pty build.`,
      "  KAIROS_PTY_BIN is unset, so no host can start.",
      "",
      "  I will wait for a heavy-queue slot before building it.",
    ],
  },
  idle: {
    screen: [
      `${dim("Last login: Thu Nov 26 13:58 on ttys004")}`,
      `${SHELL_PROMPT}git log --oneline -3`,
      `${yellow("d26e5ee")} fix(desktop): lease waits for a successful attach`,
      `${yellow("e11d1a4")} fix(desktop): retry an unfaithful snapshot at attach`,
      `${yellow("118370e")} test(desktop): record a stale-lease probe`,
      "",
    ],
    stream: [`${SHELL_PROMPT}`],
    prompt: true,
  },
  done: {
    screen: [
      ...box("Codex (demo transcript)", ["task: KAI-087 AppKit-style window shell"]),
      "",
      `${green("•")} ${bold("Ran")} pnpm run ci:quick`,
      `  └ ${green("pass")} lint ${dim("(7.9s)")}`,
      `    ${green("pass")} build ${dim("(41.2s)")}`,
      `    ${green("pass")} desktop tests 122/122 ${dim("(18.6s)")}`,
      "",
    ],
    stream: [
      `${green("✔")} ${bold("Done.")} The shell renders all four slots.`,
      "  Evidence: evidence/shell-snapshot.md",
    ],
  },
  quiet: {
    screen: [
      `${bold("Claude (generic adapter, demo transcript)")}`,
      "",
      `${green("⏺")} Watching the network: the next probe runs at 21:05.`,
      "",
    ],
    stream: [`  ${dim("probe 14:02  api.example.test reachable  42 ms")}`],
  },
};

// ---------------------------------------------------------------- Markdown and source files

const taskPlan = (task, extra = "") => `# ${task.key}: ${task.title}

${task.summary.split("\n").map((line) => {
  const [head, ...rest] = line.split(": ");
  return `- **${head}:** ${rest.join(": ")}`;
}).join("\n")}

## Success criteria

1. The affected workflow runs in the real app.
2. \`pnpm run ci:quick\` passes on the final commit.
3. Evidence is saved under [evidence/](evidence/).

## Progress

- [x] Survey the current code and plan the change.
- [x] Write the failing tests.
- [ ] Implement and verify.
- [ ] Independent review.
${extra}`;

const WORKBENCH_EXTRA = `
## Lanes

| Lane | Owns | State |
|---|---|---|
| Tasks API | \`task.update\`, priority, pinned | in review |
| Files API | \`file.list\`, \`file.read\`, \`file.save\` | building |
| Queue rail | FQ task cards | building |
| Workbench | Dockview panels and viewers | waiting for approval |
| Files and editor | file tree, CodeMirror | building |

> Decision D1: the workbench ships ahead of the Phase 2 gate; the morning batch records it.

## Load order

\`\`\`ts
const off = bridge.ksp.onEvent((msg) => model.handleMessage(msg));
void model.load(); // subscribe first, then read the snapshot
\`\`\`

\`\`\`mermaid
flowchart LR
  Rail[Queue rail] -->|WorkbenchIntents| Workbench
  Workbench --> Terminal
  Workbench --> Editor
\`\`\`
`;

const taskLog = (task) => `# ${task.key} agent log

Append-only decisions, evidence, and handoffs.

## 2026-11-26T14:02:11Z | codex

Read the lane contract and the current renderer. The rail owns \`queue/**\`; the workbench owns \`App.tsx\`.

## 2026-11-26T15:40:52Z | codex

**Decision:** keep the event subscription as the only refresh path. Rejected: polling \`task.list\` every two seconds.

\`\`\`text
$ pnpm --filter @kairos/desktop exec node --test
tests 122  pass 122  fail 0
\`\`\`

## 2026-11-26T18:15:03Z | claude

Handoff: see [handoff](evidence/handoff.md). One open question about \`order_key\` ties.
`;

function taskFiles(task, project, extra) {
  return {
    "plan.md": taskPlan(task, extra),
    "data.md": `# ${task.key} data\n\n- Keys and test data for ${task.title.toLowerCase()}.\n- Throwaway daemons live under \`/tmp/kai091-*\`.\n- Never restart the installed \`kairosd\`.\n`,
    "agent-log.md": taskLog(task),
    "context.json": `${JSON.stringify({ task_id: task.task_id, key: task.key, project_id: project.project_id, priority: task.priority }, null, 2)}\n`,
    "mockup.html": `<!doctype html><html><head><title>${task.key} mockup</title></head><body><h1>${task.title}</h1><p>A self-contained mockup page for the prototype canvas.</p></body></html>\n`,
    "evidence/handoff.md": `# Handoff\n\n- **State:** implementation, tests green locally.\n- **Next:** independent review, then merge.\n- **Verify:** \`pnpm run ci:quick\`.\n`,
    "evidence/ci-quick.log": "ci:quick: lint: pass (7.9s)\nci:quick: build: pass (41.2s)\nci:quick: desktop tests: pass 122/122 (18.6s)\n",
    "evidence/shell-snapshot.md": "# Shell snapshot\n\nThe shell renders four slots: toolbar, sidebar, inspector, status bar.\n",
  };
}

const projectFiles = (name, goal) => ({
  "plan.md": `# ${name} plan\n\n## Goal\n\n${goal}\n\n## Practices\n\n- Tests first.\n- One lane per folder.\n- Evidence for every correctness claim.\n`,
  "prd.md": `# ${name} requirements\n\n| Requirement | Priority |\n|---|---|\n| Task queue with status and priority | critical |\n| Live agent terminals | critical |\n| File editor with conflict handling | high |\n`,
  "data.md": `# ${name} data\n\n- Mac development first.\n- Heavy jobs run one at a time through \`pnpm run heavy\`.\n`,
});

// 1x1 PNG, so the tree has one binary file.
const PNG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 31, 21, 196, 137, 0, 0, 0, 13, 73, 68, 65, 84, 120, 156, 99, 100, 248, 207, 80, 15, 0, 3, 134, 1, 128, 90, 52, 125, 107, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);

/**
 * KAI-091 lane 9: the working agent's edits against its base, for the Changes and Diff panels:
 * a modified card, a renamed daemon entry with one edit, a deleted Rust file, a changed icon.
 * An undefined value deletes the path.
 */
const WORKING_REVIEW_CHANGES = (tree) => ({
  "apps/desktop/src/renderer/queue/TaskCard.tsx": String(tree["apps/desktop/src/renderer/queue/TaskCard.tsx"])
    .replace('const PRIORITY_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;', 'const PRIORITY_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;\nconst STATUS_LABEL = { backlog: "Backlog", "in-progress": "In progress", qa: "QA" } as const;')
    .replace("      <p>{task.summary}</p>\n", "      {task.summary ? <p className=\"summary\">{task.summary}</p> : null}\n      <footer>{STATUS_LABEL[task.status]}</footer>\n"),
  "services/kairosd/src/daemon.ts": undefined,
  "services/kairosd/src/main.ts": String(tree["services/kairosd/src/daemon.ts"]).replace("const server = await listen(storage);", "const server = await listen(storage, { maxClients: 64 });"),
  "services/kairosd/src/ksp/policy.rs": undefined,
  "apps/desktop/assets/icon.png": Uint8Array.from([...PNG.slice(0, -4), 1, 2, 3, 4]),
  "apps/desktop/test/review.test.mjs": "import { test } from \"node:test\";\n\ntest(\"the Changes panel groups files by status\", () => {});\n",
});

const KAIROS_TREE = {
  "README.md": "# Kairos\n\nA local coordinator (`kairosd`), a PTY host, and a desktop app that shows agents working.\n\n```sh\npnpm install\npnpm run build\npnpm run ci:quick\n```\n",
  "package.json": `${JSON.stringify({ name: "kairos", private: true, type: "module", scripts: { build: "tsc -b", "ci:quick": "node scripts/ci-quick.mjs" } }, null, 2)}\n`,
  ".gitignore": "node_modules/\ndist/\ndist-renderer/\n",
  ".git/config": "[core]\n\tbare = false\n",
  "apps/desktop/package.json": `${JSON.stringify({ name: "@kairos/desktop", private: true }, null, 2)}\n`,
  "apps/desktop/assets/icon.png": PNG,
  "apps/desktop/src/renderer/App.tsx": `import { useMemo } from "react";
import { ListModel } from "./load.js";
import { QueueRail } from "./queue/QueueRail.js";

export function App(props: { bridge: KairosBridge }) {
  const model = useMemo(() => new ListModel(props.bridge), [props.bridge]);
  return (
    <div className="app">
      <QueueRail bridge={props.bridge} model={model} />
    </div>
  );
}
`,
  "apps/desktop/src/renderer/queue/TaskCard.tsx": `import type { QueueTask } from "../api/tasks.js";

const PRIORITY_LABEL = { critical: "Critical", high: "High", medium: "Medium", low: "Low" } as const;

export function TaskCard({ task }: { task: QueueTask }) {
  return (
    <article className="task-card">
      <header>
        <span className={\`priority \${task.priority}\`}>{PRIORITY_LABEL[task.priority ?? "medium"]}</span>
        <span className="key">{task.key}</span>
      </header>
      <h3>{task.title}</h3>
      <p>{task.summary}</p>
    </article>
  );
}
`,
  "services/kairosd/src/daemon.ts": `export async function main(): Promise<void> {
  const storage = await openStorage();
  const server = await listen(storage);
  process.once("SIGTERM", () => void server.close());
}
`,
  "services/kairosd/src/ksp/policy.rs": "pub const CONTROL_REQUESTS: &[&str] = &[\n    \"project.list\",\n    \"task.list\",\n    \"task.update\",\n];\n",
  "migrations/kairos/0010-task-card-fields.sql": "ALTER TABLE tasks ADD COLUMN summary TEXT;\nALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium';\nALTER TABLE tasks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;\n",
  "docs/windows-notes.txt": "Windows support waits.\r\nThis file keeps CRLF line endings.\r\n",
  "docs/technical-design.md": "# Technical design\n\n## Modules\n\n- **M14** workbench\n- **M16** queue rail\n- **M17** files\n",
};

/** Two files that exercise the editor's limits: one over a single response's window, one very long line. */
const LIMIT_SAMPLES = {
  "docs/samples/events.log": Array.from({ length: 4_000 }, (_, n) => `${String(n).padStart(5, "0")} 2026-11-26T14:00:00Z kairosd ksp.request type=task.get ok=true ms=${(n * 7) % 23}\n`).join(""),
  "docs/samples/minified.json": `{"samples":[${Array.from({ length: 2_000 }, (_, n) => n * 3).join(",")}],"note":"${"x".repeat(4_000)}"}\n`,
};

const FOCUS_QUEUE_TREE = {
  "README.md": "# ECC Focus Queue\n\nA macOS queue for agent work.\n",
  "Package.swift": "// swift-tools-version: 6.0\nimport PackageDescription\n\nlet package = Package(name: \"ECCFocusQueue\")\n",
  "Sources/ECCFocusQueue/QueueView.swift": "import SwiftUI\n\nstruct QueueView: View {\n    var body: some View {\n        List { Text(\"Queue\") }\n    }\n}\n",
  "Scripts/focus_queue_session.py": "#!/usr/bin/env python3\n\"\"\"Backend helper commands.\"\"\"\n",
  "Docs/BACKEND_INTERFACE.md": "# Backend interface\n\nJSON on stdout; errors exit 1.\n",
};

/** The tree a newly added repository starts with. */
export const newRepositoryFiles = (name) => ({ "README.md": `# ${name}\n\nAdded to the demo daemon.\n`, "src/main.ts": "console.log(\"hello\");\n" });
export const newTaskFiles = (task, project) => ({
  "plan.md": taskPlan({ ...task, summary: task.summary ?? summary("Not written yet.", "Not written yet.", "Not written yet.") }),
  "data.md": `# ${task.key} data\n`,
  "agent-log.md": `# ${task.key} agent log\n`,
  "context.json": `${JSON.stringify({ task_id: task.task_id, key: task.key, project_id: project.project_id }, null, 2)}\n`,
});
export const newProjectFiles = (name) => ({ "plan.md": `# ${name} plan\n`, "prd.md": `# ${name} requirements\n`, "data.md": `# ${name} data\n` });

export function createFixtures({ now, empty = false, hostAttention = false, sessions = 0, tones = false, providers = false, allProject = false, nodes = false }) {
  const t = now();
  const iso = (ago) => new Date(t - ago).toISOString();
  if (empty) return { projects: [], repositories: [], tasks: [], agents: [], attention: [], roots: [] };

  const projects = [
    { project_id: IDS.projects.kairos, name: "Kairos", revision: 1 },
    { project_id: IDS.projects.focusQueue, name: "ECC Focus Queue", revision: 1 },
    // KAI-227: the built-in All project, for its Orchestrator and the strip of the others.
    ...(allProject ? [{ project_id: "00000000-0000-7000-8000-000000000000", name: "All", revision: 1 }] : []),
  ];
  const repositories = [
    { project_id: IDS.projects.kairos, repository_id: id("0193c000", 1), path: "/Users/demo/Github/Kairos", integration_ref: "refs/heads/main" },
    { project_id: IDS.projects.focusQueue, repository_id: id("0193c001", 2), path: "/Users/demo/Github/ECCFocusQueue", integration_ref: "refs/heads/main" },
  ];

  const task = (alias, project, key, title, status, priority, orderKey, createdAgo, updatedAgo, text, pinned = false, revision = 3) => ({
    task_id: IDS.tasks[alias], project_id: IDS.projects[project], key, title, status, order_key: orderKey, revision,
    summary: text, priority, pinned, created_at: iso(createdAgo), updated_at: iso(updatedAgo),
  });
  const tasks = [
    task("workbench", "kairos", "KAI-091", "Focus Queue-style Kairos IDE MVP", "in-progress", "critical", "a0", 5 * HOUR, 2 * MIN,
      summary("Turn the desktop app into a queue of task cards beside a rearrangeable workbench.",
        "Daily work needs plans, files, and live agents in one window.",
        "Parallel lanes add the task and file APIs, then the rail, workbench, and editor."), true, 7),
    task("terminal", "kairos", "KAI-056", "Terminal views survive a daemon restart", "in-progress", "high", "a1", 3 * DAY, 6 * MIN,
      summary("Reattach open terminals after kairosd restarts, without losing input.",
        "A restart currently leaves a frozen screen and a stale writer lease.",
        "Retry the attach with backoff and request the lease only after it succeeds.")),
    task("shell", "kairos", "KAI-087", "AppKit-style window shell", "qa", "medium", "a2", 2 * DAY, 41 * MIN,
      summary("Add the toolbar, sidebar, inspector, and status bar regions.",
        "Every later view needs a stable place to live.",
        "Render four slots in one shell component and cover them with markup tests.")),
    task("release", "kairos", "KAI-094", "Signed and notarized macOS build", "backlog", "low", "a3", 26 * HOUR, 26 * HOUR,
      summary("Produce an installable, notarized app from a clean checkout.",
        "Unsigned builds stop at the Gatekeeper prompt on other machines.",
        "Script signing and notarization after the signing account is approved.")),
    task("providers", "kairos", "KAI-075", "Resolve provider binaries outside the app", "resolved", "medium", "a4", 6 * DAY, 3 * DAY,
      summary("Launch Codex from an absolute path the user supplies.",
        "The app must never run a shell function in place of a binary.",
        "Require the path in the launch form and remember it per device.")),
    task("network", "focusQueue", "FOC-164", "Resume agents after the nightly network cut", "in-progress", "high", "a0", 30 * HOUR, 18 * MIN,
      summary("Notice stalled agents after an outage and resume them once.",
        "Overnight work stops silently when the building drops Wi-Fi.",
        "Probe reachability, then send one continue to each agent that hit an API error.")),
  ];

  const status = (state, { age = 5_000, since = age, source = "hook", activity = "known", stale = false, ended = null, completion = null, provider = null, channel = null } = {}) => ({
    state, activity, source, channel: channel ?? (source === "hook" ? "ksp:agent.report" : source === "process" ? "pty:exit" : "pty:head_seq"),
    since: iso(since), confirmed_at: iso(age), stale, provider_state: provider,
    corroboration: "corroborated", ended, exit_code: null, completion, wait_reason: state === "waiting_input" ? "turn_end" : null,
  });
  const completionId = id("0193e000", 1);
  // KAI-091 lane 10: Focus Queue-style agent labels; "idle" and "sleeping" stay unnamed to show the short-ID fallback.
  const LABELS = {
    working: ["Queue rail order keys", "Fractional order keys so drag reorder never rewrites siblings."],
    approval: ["Workbench layout restore", "Restores the Dockview layout after a relaunch."],
    blocked: ["Terminal attach retry", null],
    done: ["Shell snapshot", "Renders the four shell slots and records the evidence."],
    quiet: ["Network resume watcher", "Notices stalled agents after the nightly outage."],
  };
  const agent = (alias, taskAlias, provider, n, statusView, { epoch = 1, live = true, completion = null, transcript = alias } = {}) => {
    const key = { session_id: id(`0193d00${n}`, n), runtime_epoch: epoch };
    return {
      agent_id: IDS.agents[alias], task_id: IDS.tasks[taskAlias], provider,
      provider_session_id: provider !== "generic" ? id(`0193f00${n}`, n) : null,
      runtime: live ? key : null, status: statusView, status_runtime: { ...key, runtime_id: id(`0193e10${n}`, n) },
      latest_completion: completion, last_key: key, transcript: TRANSCRIPTS[transcript] ?? null, alias,
      title: LABELS[alias]?.[0] ?? null, description: LABELS[alias]?.[1] ?? null, revision: 0,
    };
  };
  const agents = [
    agent("working", "workbench", "codex", 1, status("running", { age: 4_000, since: 3 * MIN })),
    agent("approval", "workbench", providers ? "claude" : "generic", 2, status("waiting_approval", { age: 2 * MIN })),
    // KAI-127 `?tones=1`: the attach-retry agent's turn ends on a Claude API error (red) instead of a reported block.
    tones
      ? agent("blocked", "terminal", "claude", 3, status("blocked", { age: 6 * MIN, provider: "StopFailure", channel: "claude:hook:StopFailure" }), { epoch: 2 })
      : agent("blocked", "terminal", providers ? "copilot" : "codex", 3, status("blocked", { age: 6 * MIN }), { epoch: 2 }),
    agent("idle", "terminal", providers ? "kimi" : "generic", 4, status("waiting_input", { age: 18 * MIN })),
    agent("done", "shell", "codex", 5, status("completed", { age: 41 * MIN, completion: { completion_id: completionId, verified: true } }), {
      completion: { completion_id: completionId, claimed_outcome: "The shell renders all four slots", validation_artifacts: [{ path: "evidence/shell-snapshot.md", ok: true }], verified: true, failing_rules: [] },
    }),
    agent("quiet", "network", "generic", 6, status("running", { age: 3 * MIN, since: 50 * MIN, source: "heuristic", activity: "quiet", stale: true })),
    agent("sleeping", "network", "codex", 7, status("sleeping", { age: 9 * HOUR, source: "process", ended: "host_drain" }), { live: false }),
  ];
  // KAI-307 `?nodes=1`: work on a cluster node and on another Mac, for the board by device.
  if (nodes) {
    const place = (alias, fields) => Object.assign(agents.find((row) => row.alias === alias), fields);
    place("approval", { node: "build-2" });
    place("done", { node: "build-2" });
    place("idle", { host: { host_id: id("0193aa00", 1), label: "Mac mini", online: false, last_seen: iso(2 * HOUR), state: "running", state_at: iso(2 * HOUR), disabled_reason: "Mac mini offline" } });
  }
  // KAI-119 (F3, outline 3.4): `?sessions=N` adds running agents until the first project (the
  // one the app selects) has N live sessions, spread over its open tasks, for the 30-session
  // no-polling check.
  const openTasks = tasks.filter((row) => row.project_id === IDS.projects.kairos && ["backlog", "in-progress", "qa"].includes(row.status));
  const live = agents.filter((a) => a.runtime !== null && openTasks.some((row) => row.task_id === a.task_id)).length;
  for (let n = 1; n <= Math.max(0, sessions - live); n += 1) {
    const hex2 = n.toString(16).padStart(2, "0");
    const key = { session_id: id(`0193d1${hex2}`, 100 + n), runtime_epoch: 1 };
    const task = openTasks[n % openTasks.length];
    agents.push({
      agent_id: id(`5e3a00${hex2}`, 200 + n), task_id: task.task_id, provider: n % 2 === 0 ? "codex" : "generic",
      provider_session_id: null, runtime: key, status: status("running", { age: (n % 9 + 1) * 1_000, since: n * MIN }),
      status_runtime: { ...key, runtime_id: id(`0193e1${hex2}`, 100 + n) }, latest_completion: null, last_key: key,
      transcript: null, alias: `extra${n}`, title: `Load agent ${n}`, description: null, revision: 0,
    });
  }

  const record = (n, alias, taskAlias, kind, text, ago, extra = {}) => ({
    attention_id: id(`0193aa0${n}`, n), scope: "agent", agent_id: IDS.agents[alias], task_id: IDS.tasks[taskAlias],
    session_id: agents.find((a) => a.alias === alias).last_key.session_id, host_session_id: null, runtime_id: id(`0193e10${n}`, n),
    kind, reason: null, dedupe_key: `agent:${IDS.agents[alias]}:${kind}`, summary: text, raise_count: 1,
    updated_at: iso(ago), source: "hook", channel: "ksp:agent.report", raised_at: iso(ago), observed_at: iso(ago),
    status_event_seq: 100 + n, completion_id: null, acknowledged_at: null, resolved_at: null, resolution: null, ...extra,
  });
  const attention = [
    tones
      ? record(1, "blocked", "terminal", "blocked", "Blocked", 6 * MIN, { channel: "claude:hook:StopFailure" })
      : record(1, "blocked", "terminal", "blocked", "Needs a release build of kairos-pty before the live driver can run.", 6 * MIN),
    record(2, "approval", "workbench", "waiting_approval", "Approve running pnpm run ci:quick.", 2 * MIN),
  ];
  if (tones) {
    // KAI-127 `?tones=1`: the records kairosd raises that the default fixtures leave out. Every turn
    // end raises waiting_input (M20 Q2 A) and a verified completion raises completed, both unread
    // until someone views the agent.
    attention.push(
      record(3, "idle", "terminal", "waiting_input", "Idle, ready for the next prompt", 18 * MIN, { channel: "claude:hook:Stop" }),
      record(4, "done", "shell", "completed", "Completed with evidence", 41 * MIN, { completion_id: completionId }),
    );
  }
  if (hostAttention) {
    attention.push({
      attention_id: id("0193aa09", 9), scope: "host", agent_id: null, task_id: null, session_id: null, host_session_id: id("0193d009", 9), runtime_id: null,
      kind: "runtime_fault", reason: "unmanaged", dedupe_key: `host:unmanaged:${id("0193d009", 9)}`, summary: "A session on the PTY host has no kairosd record.", raise_count: 1,
      updated_at: iso(HOUR), source: "process", channel: "pty:inventory", raised_at: iso(HOUR), observed_at: iso(HOUR),
      status_event_seq: 109, completion_id: null, acknowledged_at: null, resolved_at: null, resolution: null,
    });
  }

  // File roots, keyed as workbench/intents.ts rootKey spells them.
  const roots = [];
  const root = (key, files, extra = {}) => roots.push({ key, files, ...extra });
  root(`project:${IDS.projects.kairos}`, projectFiles("Kairos", "A Focus Queue-style agent IDE that the maintainer can use daily."), { age: 2 * DAY });
  root(`project:${IDS.projects.focusQueue}`, projectFiles("ECC Focus Queue", "Keep many agents visible and unblocked."), { age: 4 * DAY });
  const kairosTree = { ...KAIROS_TREE, ...LIMIT_SAMPLES };
  root(`repository:${IDS.projects.kairos}`, kairosTree, { age: DAY, symlinks: { "docs/outside-link": "../../outside", "docs/design-link.md": "docs/technical-design.md" } });
  root(`repository:${IDS.projects.focusQueue}`, FOCUS_QUEUE_TREE, { age: DAY });
  for (const row of tasks) {
    const project = projects.find((p) => p.project_id === row.project_id);
    root(`task:${row.task_id}`, taskFiles(row, project, row.task_id === IDS.tasks.workbench ? WORKBENCH_EXTRA : ""), { age: HOUR });
  }
  for (const row of agents) {
    const projectId = tasks.find((item) => item.task_id === row.task_id).project_id;
    const base = projectId === IDS.projects.kairos ? kairosTree : FOCUS_QUEUE_TREE;
    const changes = row.alias === "working"
      ? { "apps/desktop/src/renderer/queue/order-key.ts": "/** A key that sorts between two neighbours. */\nexport function keyBetween(a: string, b: string): string {\n  return a < b ? `${a}m` : `${b}m`;\n}\n" }
      : {};
    const tree = { ...base, ...changes };
    // KAI-091 lane 9: the working agent's worktree differs from its base every way Review shows.
    if (row.alias === "working" && base === kairosTree) Object.assign(tree, WORKING_REVIEW_CHANGES(tree));
    for (const [path, value] of Object.entries(tree)) if (value === undefined) delete tree[path];
    root(`workspace:${row.agent_id}`, tree, { age: 10 * MIN, base });
  }
  return { projects, repositories, tasks, agents, attention, roots };
}
