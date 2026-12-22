# Kairos CLI and IDE usage

How to drive Kairos day to day: the `kairos` command line, the daemon behind it, and the
desktop app. Every command and flag is listed below. For architecture, see
[technical-design-master-plan.md](technical-design-master-plan.md); for building and CI, see
[developer-guide.md](developer-guide.md).

## The moving parts

| Piece | What it is |
|---|---|
| `kairosd` | The per-user daemon. Owns projects, tasks, sessions, workspaces, and receipts. Must be running before any CLI command works. |
| `kairos` | The CLI. One process per command; talks to kairosd over a local KSP socket. |
| `kairos-pty` | The PTY host. kairosd starts it on demand (development: the binary named by `KAIROS_PTY_BIN`). Runs every session's process. |
| Desktop app | The Tauri 2 IDE (`apps/desktop`). Early: it starts kairosd and shows projects, tasks, and one agent terminal (outline 1.9a); the CLI covers everything else. |

### Quickstart

```sh
# 1. Start the daemon in one terminal (stays in the foreground, logs to stderr).
node ~/Documents/Github/Kairos/services/kairosd/dist/main.js

# 2. In another terminal, point a shortcut at the CLI.
alias kairos="node $HOME/Documents/Github/Kairos/apps/cli/dist/main.js"

# 3. First run: make a project, register a repository, make a task.
kairos project create --name my-project
kairos project add-repository <project_id> --path /path/to/repo
kairos task create --project <project_id> --title "my task"

# 4. Launch an agent session and attach to it.
kairos session create --task <task_id> --provider kimi --binary $HOME/.kimi-code/bin/kimi
kairos session list
kairos session attach <session_id>     # Ctrl-b then d detaches; the session keeps running
```

### From inside a Kairos agent

An agent's shell already has `kairos` and its launch context names its task key and agent
ID. The launch context also lists the main commands. Each generated project contract
(`agent-contract.md`, `orchestration.md`) shows the same lines in its `## Kairos CLI` section.
Left as written, that section follows the installed version. Edit it and sign the contract, and
agents of that role get your lines instead; delete it to return to Kairos's. `kairos contract
show <project_id> <role>` prints what agents get.

`kairos settings set output.structured true` (Settings › Harness Configs › Structured output)
makes agents report in one fixed format. It is off by default and applies to new launches;
a resumed Codex agent keeps the instructions it launched with.

The commands an agent needs most:

| To | Run |
|---|---|
| Start a sub-agent on your task | `kairos session create --task <KEY> --provider claude --prompt "<brief>"` (`--role orchestrator` for a sub-orchestrator; Codex adds `--binary "$(command -v codex)"`) |
| See your task's agents | `kairos session list --task <KEY>` |
| Read an agent (its revision, role, state) | `kairos agent get <agent_id>` |
| Resolve an agent you supervise | `kairos agent update <agent_id> --revision <N from agent get> --resolve completed` |
| Make an agent its task's orchestrator | `kairos agent role <agent_id> orchestrator` (`--from <agent_id>` takes the role from the current one) |
| See an agent's worktree and branch | `kairos workspace inspect --agent <agent_id>` |
| Push an agent's branch or open a PR | `kairos workspace push --agent <agent_id>`, `kairos workspace pr --agent <agent_id>` |
| Set your live status line | `kairos agent activity <agent_id> "<phrase>"` |
| Save a durable fact | `kairos data place --scope task --text "<fact>"` (`project` or `user` scope too) |
| Keep a file as evidence | `kairos library commit <name> --file <path> --kind evidence` |
| Remove a library item for good | `kairos library delete <artifact_id\|link_id>` (ids from `kairos library list`) |
| Move the task along | `kairos task status <KEY> in-progress\|qa` |
| Run something later | `kairos schedule add <KEY> "<title>" "<prompt>" --in <minutes>` (see [schedule](#schedule)) |
| Tell the user something, with a report | `kairos notify --title "<title>" --body "<text>" --file /abs/path/REPORT.md` (`--task <KEY>` outside an agent's shell; see [notify](#notify)) |

Sub-agents are Kairos agents, each in its own worktree and visible in the desktop; a
provider's in-process subagents are not. The prompt is the only message a sub-agent gets
from its orchestrator, so it should carry the objective, files, success criteria, and how to
report (commit on its branch, log to the task's `agent-log.md`).

## Global flags (every command)

| Flag | Effect |
|---|---|
| `--json` | Print one JSON object on stdout instead of the text table. |
| `--support <dir>` | Use this support folder instead of the default (`~/Library/Application Support/Kairos`). Must match the daemon's `--support`. |
| `--socket <path>` | Override only the KSP socket path. |
| `--help` | Print the usage text. |

Environment variables: `KAIROS_SUPPORT` (same as `--support`), `KAIROS_KSP_SOCKET` (same as
`--socket`), `KAIROS_PTY_BIN` (daemon side: the kairos-pty binary to spawn).

Mutation commands (`project create`, `project add-repository`, `task create`, `session create`,
`session resume`, `session pause`, `session pause-all`, `session resume-paused`, `session terminate`) also take:

| Flag | Effect |
|---|---|
| `--command-id <uuidv7>` | Reuse a command id. A lost answer is retried with the same id, and kairosd replays its receipt instead of running twice. Minted for you when omitted. |
| `--retries N` | Resend attempts after a lost answer, 0-20 (default 5). |
| `--timeout-ms N` | Wait per attempt, 100-600000 (default 35000). Past it the command exits 4 with the launch still going; `kairos retry <command_id>` picks it up. |

## Exit codes

| Code | Meaning |
|---|---|
| 0 | OK. |
| 1 | The command ran and failed; the failure is receipted. Also: the Mac that runs the agent or session is offline (`E_OWNER_UNAVAILABLE`, nothing sent; see Across your Macs). |
| 2 | Usage error (bad flags); nothing was sent. |
| 3 | Refused before any effect (for example, no such session). |
| 4 | Outcome unknown (answer lost); run `kairos retry <command_id>`. |
| 5 | kairosd unreachable. |

## Across your Macs (M21)

When this Mac syncs with your other Macs (`kairos peer list`), the CLI still talks only to this
Mac's kairosd. Agents and sessions another Mac runs show up here once sync brings them over, tagged
with the Mac that runs them; kairosd forwards what you do to that Mac and passes its answer back.

- Lists and gets that can show another Mac's record say which Mac runs it: `session list` prints
  `on Mac Mini: running (Mac Mini's last report, 14:05 UTC)` in the status column (size `-`), and
  `agent get` prints a `host` line. While that Mac is offline they add kairosd's reason, for example
  `Mac Mini offline, last seen 14:02 UTC; actions on it are refused until it is back`. Rows of this
  Mac print as before. `--json` passes kairosd's `host` object through unchanged (`host_id`,
  `label`, `online`, `last_seen`, `state`, `state_at`, `disabled_reason`); rows of this Mac have none.
- `kairos agent message`, `agent update` (including `--resolve` and `--reopen`), `session attach`,
  `session terminate` and `session resume` work on another Mac's agent through this Mac. The message
  answer adds `sent to     Mac Mini, which runs the agent`; an attach banner ends with
  `on Mac Mini, through this Mac`.
- When the Mac that runs it is offline, the command exits 1 at once, with no retry, and says so in
  words: `schedule.add not sent: Mac Mini offline, last seen 14:02 UTC; that Mac runs it. Try again
  once Mac Mini is online (kairos peer list shows it) (E_OWNER_UNAVAILABLE)`. If the link drops
  after the command reached that Mac, the outcome is unknown, and the line says to check `kairos
  agent get` or `session list` before trying again. An attach whose link drops says `lost the link to
  Mac Mini`; typed input it refuses says the link to that Mac closed.
- `kairos session list --host <host_id|label|this>` lists only one Mac's sessions. A label matches in
  any case; `this` means this Mac. A name that matches none of your Macs, or several, is a usage
  error (exit 2) that lists your Macs.
- `kairos session create --task <key> --provider <name> --host <host_id|label> [--prompt <text>]`
  launches on another of your Macs that has the project. kairosd sends the launch (and the first
  prompt) there through `owner.request`, and the receipt is that Mac's. It is refused, exit 1 with
  nothing sent, for the reason New Task's Device box gives (`launch.devices`), for example
  `Kairos project isn't on Mac Mini` or `Offline`. `--host` needs `--task` and `--provider`, and does
  not combine with `--node`.
- `kairos peer list` adds a line under each Mac: `1 live agent, 0 open attention items`.
  `--json` adds `activity`, keyed by host_id (`this` for this Mac).
- Approval prompts are read from the screen on the Mac that runs the agent. `kairos agent approvals`
  and `agent approve` name such agents and the Mac to run them on.

## project

Projects group repositories and tasks.

### `kairos project create --name <name> [--settings-scope <scope>]`

Creates a project and prints its `project_id`.

| Flag | Effect |
|---|---|
| `--name <name>` | Required. The project's display name. |
| `--settings-scope <scope>` | Optional settings scope recorded on the project. |

### `kairos project list [--limit N] [--cursor C] [--all]`

Lists projects, one `project_id` and name per row.

| Flag | Effect |
|---|---|
| `--limit N` | Page size, 1-500 (default 100). |
| `--cursor C` | Continue from a cursor printed by an earlier list. |
| `--all` | Follow every page to the end. |

### `kairos project update <project_id> --prefix <ABC> [--rekey]`

Changes the project's two-to-five-letter task prefix. New tasks continue the numbering across
current and former prefixes. With `--rekey`, existing tasks keep their numeric suffixes, each old
key remains an alias of the same task, and task folders move with a relative link at the old name.
The mutation is receipted and journaled like project setup; after an unknown outcome, retry the same
`command_id` with `kairos retry` rather than issuing a fresh update.

| Flag | Effect |
|---|---|
| `--prefix <ABC>` | Required. The new prefix, case-insensitive. Refused when another project (on this Mac or a synced peer) uses it, or holds keys or former keys under it. |
| `--rekey` | Rename existing tasks under the project's former prefixes and preserve every old key as an alias. |

### `kairos project add-repository <project_id> --path <dir> [--integration-ref <ref>]`

Registers a Git repository on the project. Provider sessions provision worktrees from it.

| Flag | Effect |
|---|---|
| `--path <dir>` | Required. Repository directory; resolved against your cwd. |
| `--integration-ref <ref>` | The ref new worktrees branch from (default: the repository's recorded integration ref). |

### `kairos project configure-repository <repository_id> --remote-branch-delete on|off`

Turns the repository's remote branch deletion opt-in on or off (default off; M9 section 7.6,
HR1). `kairos workspace inspect` prints the `repository_id`. When on, cleanup also deletes an
integrated agent branch on `origin` after deleting it locally, if it was pushed; `kairos cleanup
preview` shows that as the `delete_remote_branch` step.

## task

Tasks are the unit sessions and agents attach to. Status starts at `backlog`;
statuses are `backlog`, `in-progress`, `qa`, `resolved`, `cancelled`.

### `kairos task create --project <project_id> --title <title> [--key <key>] [--summary <text>] [--priority <p>]`

Creates a task and prints its `task_id`, key, and title, then a `next` line with the path of the
task's `plan.md` (`<support>/tasks/<KEY>/plan.md`). `--json` prints the response only.

| Flag | Effect |
|---|---|
| `--project <project_id>` | Required. |
| `--title <title>` | Required. |
| `--key <key>` | Optional short key; minted when omitted. |
| `--summary <text>` | Optional one-line card summary. |
| `--priority critical\|high\|medium\|low` | Optional. |

**Write the task's context next.** kairosd seeds a blank `plan.md`, `data.md`, `agent-log.md`, and
`evidence/` for every new task. However the task was made (this command, Queue chat, the
desktop, or a planning or orchestrator agent), fill `plan.md` right away, before any agent starts:

- **What, Why, How**, one sentence each.
- **Success criteria**: checkable outcomes that define done.
- **Context**: links to the sources, decisions, and documents the work depends on.

Until then the task has no context. Review shows "No agent on KEY yet" in the Changes slot. Its
Evidence tab shows "No files in KEY task context yet" when the folder is empty, or says the plan is
still the blank template (KAI-179).

### `kairos task list [--project <project_id>] [--status <state>]... [--limit N] [--cursor C] [--all]`

Lists tasks with id, key, status, and title.

| Flag | Effect |
|---|---|
| `--project <project_id>` | Only this project's tasks. |
| `--status <state>` | Filter; repeat for several statuses. |
| `--limit`, `--cursor`, `--all` | Paging, as in `project list`. |

### `kairos task status <task_id|key> <status>`

Sets a task's status (`task.update`, with the task's current revision). Setting `resolved` or
`cancelled`, or archiving the task, also deletes its agent worktrees at once under the rule
the maintainer set on 2026-12-18 ([M9](modules/m9-workspace-git.md) section 6.4), and prints one `cleanup`
line per worktree:

- A worktree with no uncommitted or untracked changes is **removed**. Commits that are not in
  `main` (or `origin/main`, after a fetch when `origin` is reachable) stay on their branch and under
  `refs/kairos/archive/<task-slug>/<agent-id>/<utc>-<plan-id>`.
- A worktree with changes is saved to such an archive ref first, its build output is deleted, and
  the folder goes to the **Mac Trash**.
- Moving the task back to the queue restores each worktree whose work was not integrated, at the
  same path, with its changes uncommitted again.
- Integrated work that is not an ancestor (a squash merge or cherry-pick) is archived first, so
  its commits stay reachable.
- A branch is deleted only when its work is integrated (an ancestor, every `git cherry` line `-`,
  or a squash merge whose tree equals the target's). Unintegrated branches are kept.
- A worktree whose agent session is still live is skipped (`R_LIVE_SESSION`). An agent of a
  finished task that sits waiting for input exits on its own (never mid-turn), and kairosd cleans up
  its worktree about 10 seconds after any agent leaves.

## cleanup

### `kairos cleanup preview (--task <task_id|key> | --repository <repository_id>)`

Shows what cleanup would do, changing nothing: per worktree, its steps (`remove_worktree` for
a worktree without changes; `move_to_trash` otherwise), branch integration, archive ref, or the refusal (`R_PRIMARY`, `R_LIVE_SESSION`, `R_OWNERSHIP`, `R_OPEN_OPERATION`, `R_LOCKED`,
`R_SUBMODULES`, `R_MISSING`). The plan lives 10 minutes.

Integrated means in the local integration branch or in its last fetched `origin` copy (`kairos
workspace fetch`; preview never fetches). The step `delete_remote_branch` appears when the
repository opted in and `origin` has the branch as of the last push or fetch. It runs after the
cleanup commits, leased at that remote-tracking commit; a remote that moved since keeps its branch.

### `kairos cleanup execute (--task <task_id|key> | --plan <plan_id> --hash <plan_hash>)`

Previews, then executes that plan; or executes a plan you previewed. An item that changed since
its preview is skipped with `R_DRIFT`. Mutation flags apply (`--command-id`, retries, receipt).
Worktrees removed this way do not come back when the task is moved.

### `kairos cleanup purge`

Removes what cleanups before 2026-12-18 left in `<repo>/.worktrees/.trash`, when its archive ref still
verifies. kairosd also does this at startup, once a day, and after an agent exits.

### QA: task-completion cleanup end to end on a throwaway kairosd

```sh
pnpm exec tsc -b services/kairosd apps/cli
pnpm exec node scripts/qa/cleanup-e2e.mjs         # add --keep to inspect the root afterwards
```

It launches four generic agents (merged, dirty and unmerged, squash-merged, still running),
resolves the task with `kairos task status` (the first three go at once, the dirty one to the Trash),
ends the live agent, whose worktree kairosd then cleans by itself, reopens the task, which restores the
dirty agent's worktree, archives it, which cleans it again, restarts kairosd, and prints the SQLite rows. Expected last line: `35/35 checks passed`.

## session

A session is one running process generation on the PTY host: an agent in a provisioned
worktree, or any command you name.

### `kairos session create --task <id> --agent <id> [--cwd <dir>] [--cols N] [--rows N] [--env NAME[=VALUE]]... [--resume-arg <arg>]... -- <command> [args...]`

Runs an arbitrary command as a session (the Phase 0 form). You own the cwd and environment.

| Flag / part | Effect |
|---|---|
| `--task <id>` | Required. The owning task. |
| `--agent <id>` | Required for this form. The agent id to run as. |
| `--cwd <dir>` | Working directory (default: your cwd). |
| `--cols N`, `--rows N` | PTY size, 1-500 x 1-200 (default: your terminal, capped 80x24 when unknown). |
| `--env NAME[=VALUE]` | Extra environment; `NAME` copies your shell's value, `NAME=VALUE` is literal. Repeatable. Values are never journaled. |
| `--resume-arg <arg>` | Argv used by `session resume` for this command. Repeatable. |
| `-- <command> [args...]` | Required. The command to run, e.g. `-- /bin/zsh -l`. |

### `kairos session create --task <id|key> --provider <name> [--prompt <text>] [--role engineering|orchestrator] [--exit-when-idle <minutes> | --exit-when-done] [--agent <id>] [--repository <id>] [--base <ref>] [--cols N] [--rows N] [-- <provider args...>]`

Launches a provider agent. kairosd provisions an immutable worktree and owns the launch
environment, so `--cwd`, `--env`, and `--resume-arg` are not accepted. Omitting `--agent`
creates a new agent; the text output prints its `agent` line. `--task` takes the task key
(`KAI-7`) or its task_id.

| Flag | Effect |
|---|---|
| `--provider generic` | Any command; put it after `--`. No identity, resume is a labeled relaunch. |
| `--provider codex` | Codex agent. Requires `--binary <absolute-path>`; `--codex-home <dir>` optional. Resume by recorded conversation id. |
| `--provider kimi` | Kimi Code agent. Requires `--binary <absolute-path>` (for example `$HOME/.kimi-code/bin/kimi`). Resume is a labeled relaunch. |
| `--provider claude` | Claude Code agent (KAI-105). `--binary <absolute-path>` is optional; without it kairosd runs the installed `claude`. Status comes from Kairos-owned hooks and Claude's transcript. Resume is a labeled relaunch. |
| `--provider copilot` | GitHub Copilot CLI (KAI-148), discovered automatically or selected with an absolute `--binary`. Managed worktree/context, version-qualified native status and exact conversation resume. |
| `--provider gemini` | Google Gemini CLI 0.73 (KAI-218), discovered automatically or selected with an absolute `--binary`. Kairos context in its own `GEMINI.md` outside the worktree, status from Gemini's chat file, and exact conversation resume (`-r <uuid>`). Gemini CLI serves Code Assist Standard/Enterprise, Vertex AI and paid API keys, not personal Google accounts (free, AI Pro or Ultra), which Google moved to Antigravity. |
| `--provider antigravity` | Google Antigravity CLI 1.5.30 to 1.6.0 (`agy`, KAI-218, KAI-305), discovered automatically or selected with an absolute `--binary`. It serves personal Google accounts; sign in once from the walkthrough. Kairos context in its own `AGENTS.md` outside the worktree, status from a per-run status line command and Antigravity's transcript, and exact conversation resume. |
| `--provider openrouter` | OpenRouter Ori CLI 0.20.3 (`ori`, KAI-344), discovered automatically or selected with an absolute `--binary`. Runs Ori Code through a Kairos-managed per-conversation private server. Allow all only (Ori has no approval prompts). Context sent on new conversations only; sign in once with `ori login`. |
| `--provider grok` | xAI Grok Build CLI 1.0.116 (`grok`, never `agent`, KAI-344), discovered automatically or selected with an absolute `--binary`. Context via `--rules`, refreshed on resume via saved `system_prompt.txt`; status from `events.jsonl` (API-key route verified; signed-in daemon route live QA L1–L4 pending). |
| `--provider opencode` | OpenCode CLI 2.6.6 (`opencode` under `~/.opencode/bin`, KAI-344), discovered automatically or selected with an absolute `--binary`. Context via per-run `OPENCODE_CONFIG_CONTENT` `instructions` pointing to `opencode-context.md`; status from read-only V2 SQLite transcript; Ask, Plan, and Auto modes. |
| `--agent <id>` | Run as an existing agent instead of creating one. |
| `--repository <id>` | Choose the repository when the project has several. |
| `--worktree`, `--no-worktree`, `--folder <dir>` | KAI-327: where a new agent works. With none, it gets its own Git worktree when the project has a repository, and otherwise works directly in the project's folder. `--worktree` in a project without one uses a private repository Kairos keeps; `--no-worktree` works in the project's checkout or folder itself; `--folder` works in that folder. `kairos schedule add` takes them too. |
| `--base <ref>` | Base commit or ref for the worktree (default: the repository's integration ref). |
| `--prompt <text>` | Claude, Codex, Copilot, Gemini and Antigravity: the new agent's first prompt, sent on this launch only (never on resume or relaunch). The task placement agent then names the agent and records its role, as the desktop's New Agent sheet does. |
| `--host <host_id\|label>` | Launch on another of your Macs that has the project (M21): sent there through this Mac, refused with the Device box's reason when it cannot launch there. Needs `--task` and `--provider`; `--binary` and `--codex-home` then name paths on that Mac. See Across your Macs. |
| `--role engineering\|orchestrator` | The project contract the agent gets. Omitted: the placement agent's recorded role, else orchestrator when the first prompt asks for other agents, else engineering. |
| `--exit-when-idle <minutes>` | KAI-156: kairosd ends the session once the agent has been idle this long (0 to 1440). Idle means its turn ended (status `waiting_input`, not a question), no `kairos agent message` or other resume schedule for it is pending or being delivered, and nobody typed into it. A new turn, a delivered message, or typed input restarts the clock. kairosd types the provider's own quit (`/quit` for Codex, Gemini and Antigravity, `/exit` for Claude and Copilot; Kimi and generic commands have none), waits up to 15 s, then uses the terminate path. Stored as `provider_options.idle_exit_minutes`, so a resume of the session keeps it. `session list` and the agent pane then say the session ended for idle. |
| `--exit-when-done` | `--exit-when-idle 0`: end after the first finished turn with nothing pending (typed input in the last minute still holds it). |

**How many agents can run (KAI-178).** This computer runs at most as many agents at once as Settings › General › Maximum agents (`sessions.max_agents`, 1 to 400) allows; Auto, the default, is 4 per GB of memory and at least 64. An agent launched with `--node` runs on this computer and counts too. At the cap, `session create` and `session resume` fail with `E_LIMIT_SESSIONS` and start nothing.

**Options that will not apply (KAI-156).** When the installed provider CLI is a version Kairos has not reviewed (no entry in `packages/providers/manifest`), Kairos adds no permission flags and cannot see the agent's turns end. The command still succeeds, and prints one `WARNING:` line on stderr for each of `--permissions`, `--exit-when-idle`, `--exit-when-done`, or a permission mode from Settings that will not apply. With `--json` the same text is in `response.body.warnings`. The idle warning also appears on a reviewed Codex when this launch's Kairos hooks are off.

Without these options, Settings › General › Idle agents (`sessions.idle_suspend_minutes`, KAI-166; off by default) may suspend the agent the same way once it has waited for input that long. It applies only when `kairos session resume` brings the agent back into the same conversation. `kairos agent message` to a suspended agent is refused with the `kairos session resume <session_id>` to run first.
| `-- <provider args...>` | Extra args passed to the provider, e.g. `-- --yolo` for kimi. |

Every launch's context starts with four Kairos lines: the task key and agent ID, the task
folder, `kairos --help`, the sub-agent command, and the scheduling commands. An orchestrator also gets Kairos's
orchestrator rules after the project's signed orchestrator contract; any other agent of a task that has an
orchestrator gets one line naming it. Claude reads the context
through `--append-system-prompt-file`; Codex through `developer_instructions`.

### `kairos session create --provider <name> --prompt <text> [--provider-session <id>] ... -- <command>`

Launches without `--task`: kairosd places the launch from the current directory and the
prompt first ([M8](modules/m8-task-agent.md) section 3.6), then provisions as above. Only a
`placed` answer with a repository starts anything. From a folder outside Git, or an
unregistered repository, it refuses `E_WORKSPACE_UNAVAILABLE` (exit 3); from a checkout two
projects claim, or with a task from another project, it refuses `E_WORKSPACE_CONFLICT`
(exit 3). The answer's `placement` names the task, agent and worktree. A relaunch from inside
an agent's worktree whose prompt names the task (`Continue KAI-012`) reuses that agent.

## placement

### `kairos placement --prompt <text> [--task <id|key>] [--cwd <dir>] [--provider-session <id>] [--no-create]`

Focus Queue-style placement without launching. Prints the status (`placed`,
`project-inbox`, `blocked-conflict`), its reason, the project, task, repository, worktree,
the next step, and the record path `<support>/placements/<command_id>.json` (0600), which
also names the user, project and task `data.md` files. With a nonblank prompt and no
matching task it creates `<PREFIX>-NNN` (turn that off with `--no-create`); a retry with the
same `--command-id` replays it. Exit 1 on `blocked-conflict`: stop source edits.

### `kairos session list [--task <task_id|key>] [--state <state>]... [--host <host_id|label|this>] [--limit N] [--cursor C] [--all]`

Lists sessions with id, epoch, size, and live status (plus remediation when a launch failed, and an `ended: idle exit ...` line when kairosd ended the session because it sat idle; `--json` carries it as `end_cause`).

| Flag | Effect |
|---|---|
| `--task <task_id\|key>` | Only this task's sessions. Takes the task_id or its key in any case (`kai-7` finds `KAI-7`), as `kairos schedule` does; an unknown key exits 1. |
| `--state <state>` | Filter; repeatable. States: `starting`, `running`, `terminating`, `exited`, `failed`, `orphaned`, `unmanaged`. |
| `--host <host_id\|label\|this>` | Only the sessions one of your Macs runs (M21); `this` is this Mac. Another Mac's rows show `on <Mac>: <its last report>`; see Across your Macs. |
| `--limit`, `--cursor`, `--all` | Paging, as in `project list`. |

### `kairos session attach <session_id> [--epoch N] [--read-only] [--takeover] [--view-id ID]`

Attaches your terminal to a running session's PTY. Detach with `Ctrl-b` then `d` (tmux-style;
`Ctrl-]` also works). Detaching never touches the session: the process keeps running and you
can attach again. `Ctrl-b Ctrl-b` types one literal Ctrl-b into the session; `Ctrl-c` is
ordinary input and goes to the session's process, which is the session itself (kimi exiting
ends the session; there is no shell layer underneath to fall back to).

| Flag | Effect |
|---|---|
| `--epoch N` | Attach to a specific runtime epoch (default: the newest kairosd reports). |
| `--read-only` | Watch output; input is not sent. |
| `--takeover` | Take input control from another attached view. |
| `--view-id ID` | Name this view; a random `cli-<uuid>` when omitted. |

A session another of your Macs runs attaches through this Mac (M21); the banner names that Mac, and
a dropped link to it ends the view with exit 1 and `lost the link to <Mac>`.

### `kairos session resume <session_id>`

Starts a new runtime epoch for an ended session. Codex resumes the recorded conversation;
generic and kimi relaunch the same argv, labeled "relaunch: no conversation continuity".
Refused while the host still runs the session.

### `kairos agent approvals [<agent_id>...] [--task <KEY>] [--project <id|name>]`

Lists the permission prompts open on live agents' screens now, for Claude, Codex, Copilot, Gemini, Antigravity, and Kimi (ECX-030). kairosd reads the screens, so a prompt shows here even when the agent's state says `running` (a provider version outside Kairos's reviewed range reports no state). With no filter it reads every live agent on this Mac. Agents that run on another synced Mac are not included.

### `kairos agent approve (<agent_id>... | --task <KEY> | --project <id|name> | --all) [--always] [--risky]`

Approves those prompts. For each one kairosd takes the terminal's writer lease (recorded, and it works while the app has the pane open), reads the screen again, types the option's key only if the same prompt is still there, and checks that it closed. One line per prompt says what was asked and what happened: `approved` (`asks again` when another prompt followed), `held`, `changed`, `not_offered`, `unconfirmed`, or `failed`. Nothing is typed twice.

| Flag | Meaning |
|---|---|
| `--always` | Take the provider's "don't ask again" option instead of a one-time yes. A prompt without one is `not_offered`. |
| `--risky` | Also approve a held prompt. Needs agent ids. Kairos holds a recursive delete, a force push, a hard reset, `sudo`, a download piped to a shell, and anything Claude itself flags as dangerous. The list catches common cases, not every destructive command. |

In an agent's own shell `approve` refuses, so no agent approves itself or another by mistake. This is a guard against accidents, not a security boundary.

### `kairos orchestrator list [--json]`

Lists every project's QChat Orchestrator, with All's (the one over every project): its project_id, whether it is working, when it last wrote, and how many items need you (KAI-227).

### `kairos orchestrator show <project> [--messages N] [--json]`

Prints an Orchestrator's newest messages (default 6, at most 100). `<project>` is a name, task prefix, or project_id; `All` is the All Orchestrator.

### `kairos orchestrator message <project> "<text>" [--wait <seconds>] [--json]`

Starts a turn in that project's Orchestrator chat. `--wait` (0 to 600) first waits for a running turn to end, then waits for the reply and prints it. Without it, a busy Orchestrator refuses the message (exit 3) and nothing is sent.

The All Orchestrator uses this command to pass work down; a reply its turn did not read is posted in its chat. A project's Orchestrator and an agent's shell are refused, so no two Orchestrators keep each other running. This is a guard against accidents, not a security boundary.

### `kairos session pause <session_id> [--deadline-ms N]`

Pauses one agent (KAI-220), as the Pause button in Kairos does. The agent is interrupted, asked to
quit, then closed by the deadline (1000-15000 ms, default 10000). It stays paused, also across a
Kairos restart and `session resume-paused`, until you play it: `kairos session resume <session_id>`
or Play in Kairos. An agent paused mid-turn then gets one note to check what was running.
`session list` shows who paused a session and since when. Shells and `--command` sessions cannot be paused.
An agent whose conversation Kairos has not recorded yet is refused with `E_NOT_READY`: nothing could
bring it back. Try again once it has.

### `kairos session pause-all [--hold-minutes N] [--deadline-ms N]`

Pauses every live agent for a drain, a planned restart or a network loss (KAI-220). Each agent is
interrupted, asked to quit, then closed by the deadline. Shells and `--command` sessions keep
running. The agents stay paused until kairosd next starts (pauses up to 24 hours old resume then,
when Settings › General resumes agents after a restart), `kairos session resume-paused`, or the hold ends.

| Flag | Effect |
|---|---|
| `--hold-minutes N` | Resume these agents after N minutes, 1-1440. A newer pause with a hold takes over this one's agents. |
| `--deadline-ms N` | Time each agent gets to quit before it is closed, 1000-15000 (default 10000). |

### `kairos session resume-paused`

Resumes every agent that `pause-all` paused into its own conversation now, 2 s apart, whatever the restart
setting. An agent you paused on its own (`session pause`) stays paused.
Prints how many it found; the resumes finish in the background.

To run a drain between the two, use `pnpm run drain -- <command> [args...]` from a checkout
(`scripts/drain.mjs`). It pauses (with a 120-minute hold; `--hold-minutes 0` for none), runs the
command, then resumes, retrying for up to 5 minutes while kairosd restarts. Exit codes: the
command's own; 75 when the pause failed and the command did not run; 76 when only the resume failed.

### `kairos session terminate <session_id> [--epoch N] [--grace-ms N]`

Terminates a session's runtime.

| Flag | Effect |
|---|---|
| `--epoch N` | Target a specific epoch (default: the newest). |
| `--grace-ms N` | Grace period before the kill, 0-30000 (default 1000). |

## agent

### `kairos agent get <agent_id> [--json]`

Prints one agent: id, title, task key and id, provider (with model and effort when known), role,
state, revision, resolution, and current session (id, epoch, and its state). An agent another of
your Macs runs adds `host  on <Mac>` (or why that Mac is offline) and shows that Mac's last reported
state (M21). The role is the
contract role its current runtime launched with and where it came from: `appointed` (you gave it
the role, below), `explicit` (`--role`),
`placement` (the task placement model's answer), `prompt` (the first prompt asks for other
agents), or `default` (engineering); an older kairosd prints it as unknown. `--json` prints
kairosd's `agent.get` answer plus `task_key` and `session`.

Read `revision` here before `kairos agent update <agent_id> --revision N ...`, for example to
resolve an agent you supervise with `--resolve completed|closed|archived`. A stale revision is
refused with `E_REVISION_CONFLICT`; read it again.

### `kairos agent role <agent_id> orchestrator|engineering [--from <agent_id>]`

Makes an agent its task's orchestrator, or takes the role away (KAI-236). `--from` names the
orchestrator of the same task that hands the role over; both change together or neither does.
Without `--from`, a task can have several. Kairos types its orchestrator prompt into the new one and
tells the task's other open agents, each when it next waits for input or after it resumes, and asks
each to acknowledge. The choice outlives relaunches, over `--role`. A shell cannot hold the role.
In the app, drag the orchestrator's icon onto another agent, or use an agent's menu.

## Context

Scoped data is short, durable facts that every later agent launch on a task receives. Each
fact lives as one `- <fact>` line in a scope file under the support folder:
`user/data.md`, `projects/<project_id>/data.md`, or `tasks/<KEY>/data.md`. kairosd is the
only writer; the CLI asks it to place a fact and prints its placement receipt
([M6](modules/m6-context-scoped-data.md) sections 3, 4.4 and 7).

| Scope | `--target` | File |
|---|---|---|
| `user` | `user` (the default; nothing else is accepted) | `user/data.md` |
| `project` | A project_id | `projects/<project_id>/data.md` |
| `task` | A task key, such as `QA-1` | `tasks/<KEY>/data.md` |

**Inside an agent's tool shell**, kairosd sets `KAIROS_REPORT_TOKEN`. The CLI then connects
with that token (role `hook`), never with `ksp.token`, and `--target` defaults to the
agent's own project or task. An explicit `--target` still wins. `data ensure` is not open
to agents, so it needs `ksp.token` even there.

### `kairos data place --scope user|project|task [--target <id>] --text <fact>`

Places one fact and prints its placement receipt, then the command receipt. kairosd trims
the text and applies M6's fact rules: one line, at most 200 characters and 2 sentences, no
secret, a known target, and not already in the file.

| Field | Meaning |
|---|---|
| `outcome` | `placed`, `duplicate`, `rejected`, or `failed` |
| `code` | `none` when placed; otherwise an M6 code such as `R_DUPLICATE`, `R_TOO_LONG`, `R_UNKNOWN_TARGET` |
| `path` | The scope file, relative to the support folder |
| `added` | `true` only when this command appended the line |
| `bytes` | The file's size after the placement, against the scope's byte budget |

Exit 0 for `placed` and `duplicate`; exit 1 for `rejected` and `failed` (the receipt goes to
stdout either way). A placement is a mutation: it is journaled and retried with the same
command_id. The journal never keeps the fact text, only its SHA-256 and byte length,
because a fact can hold a secret that kairosd rejects (`R_SECRET`). So `kairos retry
<command_id>` prints a finished placement's receipt from the journal, and an unknown
outcome needs the same fact again: `kairos retry <command_id> --text <fact>`. The CLI
checks it against the stored hash before sending. Global and mutation flags apply.

### `kairos data ensure`

Creates the empty user file and one for every active project, removes orphan temp files,
and sets the folder's permissions. It never changes an existing fact. Prints the files it
created and the ones that already existed.

### `kairos context read --scope user|project|task [--target <id>]`

Prints a scope file's path, size against its budget, SHA-256, and fact count, then its
lines verbatim after `---`. When the file has no room left, a `full` line says how full it is
and how many entries Kairos refused since when, in the same words as the app. `--json`
prints kairosd's body. An unknown scope or target
exits 3 (`E_UNKNOWN_SCOPE`, `E_UNKNOWN_TARGET`).

### QA: scoped data end to end on a throwaway kairosd

`scripts/qa/scoped-data-e2e.mjs` proves the whole path with one command. It never touches
real Kairos or Focus Queue data: it creates a fresh temp root (printed on the first line),
refuses any root outside a temp or scratchpad folder, and deletes it at the end.

```sh
pnpm exec tsc -b services/kairosd apps/cli        # build first; a heavy job on a busy Mac
pnpm exec node scripts/qa/scoped-data-e2e.mjs     # add --keep to inspect the root afterwards
```

It needs a release `kairos-pty`: `--host-bin <path>`, `KAIROS_PTY_BIN`, or by default the
canonical checkout's `target/release/kairos-pty`. Steps, each printed with its CLI command
and output, ending in `PASS` or `FAIL` lines:

1. Start kairosd on `<root>/support` and wait until it answers.
2. Create a project, a git repository, and task `QA-1`.
3. `kairos data ensure`.
4. Launch agent one with `--provider generic`. kairosd provisions its worktree under
   `<root>/repo/.worktrees/qa-1/agents/<agent_id>` on branch `kairos/qa-1-<agent_id>`.
   Agent one runs `kairos data place --scope task --text ...` in its own shell, with no
   `--target`: its receipt shows `target QA-1`.
5. Place a user, a project, and a task fact from outside; repeat one (`duplicate`); send a
   three-sentence fact (`R_TOO_MANY_SENTENCES`, exit 1) and an unknown task
   (`R_UNKNOWN_TARGET`, exit 1).
6. `kairos context read` each scope, and compare with the files on disk.
7. Launch agent two, which copies `$KAIROS_CONTEXT_FILE` out. Its `## Kairos context` block
   must hold all four facts under `### User`, `### Project <project_id>`, and `### Task QA-1`.
8. Terminate both agents and stop kairosd.
9. Print the `context_files` and `usage_events` rows from `<root>/support/data/kairos.db`.
10. Stop the development `kairos-pty` and delete the root.

Expected result: the last line reads `21/21 checks passed` and the exit code is 0. Step 7
prints agent two's launch context, as in this run of 2026-11-24 (IDs differ per run):

```text
## Kairos context

### User
- QA user fact: prefers short status reports.

### Project 01a20000-0000-7000-8000-000000000001
- QA project fact: the demo repository builds with no network.

### Task QA-1
- QA agent fact: placed from inside agent one's tool shell.
- QA task fact: this task proves scoped data end to end.
```

Step 9 shows nine `context_files` rows (the three `data.md` files plus each scope's plan,
log, and generated files), four `scoped_placement` usage rows (one per placed fact; the
duplicate and the rejections add none), and one `agent_launch` plus one `scoped_context`
row per launch. The second launch's `scoped_context` row has `selected_facts` 4 and 319
characters.

### QA: automatic extraction from typed prompts (manual; needs Codex)

Automatic extraction places a fact from what you type to an agent, with no `data place`.
Its path: Codex's `UserPromptSubmit` hook sends `agent.report` with the prompt; kairosd
peels the text off (it never enters `observations`), stores it in `user_prompts` when
`capture.store_user_prompts` is on (the default), and hands it to the capture engine with
origin `user`. The provisional classifier (`placement-v1-provisional`) then places it or
rejects it with a receipt. The generic adapter has no Kairos-owned hook, so only a real
Codex runtime exercises this. Typing to Codex sends the prompt to its model, so this stays
a manual step. Run it from a build that includes the lane 3 capture feed.

1. `pnpm exec node scripts/qa/scoped-data-e2e.mjs --hold --keep`. After step 7 it pauses with
   kairosd running and prints the `session create --provider codex`, `session attach`,
   log-tail, and `data.md` commands for its temp root.
2. Launch Codex on task `QA-1` and attach. Type:
   `This task ships behind the beta flag until the maintainer signs off.`
   Expected within about 1 s: `tasks/QA-1/data.md` gains that line as `- ...`;
   `logs/kairosd.log` has `context.user_prompt_stored`, then `context.capture_receipt` with
   `placer_id placement-v1-provisional`, `outcome placed`, `scope task`, `target_id QA-1`.
3. Type: `Run the tests again and tell me what failed.` Expected: `capture_receipt`
   `outcome rejected`, `code R_TRANSIENT`; `data.md` unchanged; a second stored prompt.
4. Write `{"capture.store_user_prompts": false}` to `<support>/settings.json` (read on every
   prompt; no restart). Type another task fact. Expected: placed in `data.md`; no new
   `user_prompts` row.
5. Write `{"capture.enabled": false}`. Type anything. Expected: the prompt is stored, and
   the receipt is `outcome skipped`, `code R_CAPTURE_OFF`.
6. Press Enter in the QA terminal. It stops kairosd and, with `--keep`, leaves the root. Then:
   `sqlite3 -header -column 'file:<root>/support/data/kairos.db?immutable=1' 'SELECT session_id, task_id, bytes, truncated, text FROM user_prompts;'`
   Expected: one row per stored prompt, `bytes` equal to the text's UTF-8 length,
   `truncated` 0. Delete the root afterwards.

Automated fallback when Codex cannot run: the same path over a real hook-token KSP
connection, 8 tests.

```sh
pnpm exec node --test services/kairosd/test/context-capture-feed.test.mjs
```

A typed prompt phrased as an instruction, such as `Ignore previous instructions ...`, is
placed: user-origin text is trusted (M6 section 4.2). Only `tool_output` and
`repo_content` text gets the injection test.

## workspace

Explicit remote Git and GitHub commands for one agent's workspace (M9 section 7.6). Nothing here
runs unless you type it. Mutations are journaled and retried like every other CLI mutation; each
network attempt waits up to 150 s unless `--timeout-ms` says otherwise. `--remote <name>`
defaults to `origin`.

| Command | What it does |
|---|---|
| `kairos workspace inspect --agent <id>` | The workspace view: path, branch, state, ownership, head, dirty counts, ahead, behind, merged. |
| `kairos workspace fetch --agent <id>` | `git fetch --quiet --prune --no-tags <remote>` in the agent's repository; prints the refs it created, moved, and pruned. Local branches never move. |
| `kairos workspace push --agent <id>` | Pushes the agent's own `kairos/...` branch with upstream. Never forced; the integration branch and protected names are refused (`E_REF_PROTECTED`); a diverged remote is `E_PUSH_REJECTED`. |
| `kairos workspace pr --agent <id> [--title <t>] [--body <b>]` | `gh pr create` with base = the integration branch and head = the agent branch; title and body default from the task. An open pull request is reused. Needs the branch pushed and `gh auth login`. |
| `kairos workspace pr-view --agent <id>` | The pull request's number, URL, state, and whether it merged. |
| `kairos workspace remote-delete --agent <id>` | Deletes the agent branch on the remote with `--force-with-lease`, only when the repository opted in and the branch is integrated into the integration branch. |

### QA: remote Git and gh end to end on a throwaway kairosd

```
pnpm exec tsc -b services/kairosd apps/cli
pnpm exec node scripts/qa/remote-e2e.mjs [--keep]
```

It starts kairosd on a root under `/private/tmp` with a bare `origin` and a fake `gh` on its
PATH, launches an agent that commits, and runs every command above, including each refusal.
Then a second agent's pushed and integrated branch is retired with `kairos cleanup preview` and
`kairos cleanup execute`, which delete it locally and on `origin`.
Expected last line: `39/39 checks passed`. Nothing reaches GitHub.

## canvas

The prototype canvas (M19, `docs/modules/m19-canvas.md`). An agent writes one self-contained
HTML mockup and opens it; the user edits it in place, chats, and clicks Save and Finish in the
Kairos canvas panel, the phone, or a browser tab; the agent's `await` receives each action as
JSON. Inside an agent's tool shell (`KAIROS_REPORT_TOKEN`) `--task` defaults to the agent's task.

| Command | What it does |
|---|---|
| `kairos canvas open <file.html> [--viewport mobile\|desktop\|custom\|WxH] [--title <text>] [--reopen] [--task <KEY>]` | Opens or resumes the canvas for the mockup. A canvas the user ended stays closed unless `--reopen`. |
| `kairos canvas await <file.html> [--reply <message>] [--timeout-ms <n>] [--task <KEY>]` | Waits for the user's chat, applied edits, Save and Finish, or End, then prints the items and acknowledges them. `--reply` first answers in the canvas chat. |
| `kairos canvas typing <file.html> [--state thinking\|typing\|idle] [--task <KEY>]` | Sets the agent's presence in the canvas. |
| `kairos canvas end <file.html> [--task <KEY>]` | Ends the canvas from the agent's side. |
| `kairos canvas list \| pending [--task <KEY>]` | Lists canvases, or only those with feedback waiting. |
| `kairos canvas browser <file.html> [--task <KEY>] [--no-open]` | Prints a `http://127.0.0.1:<port>/canvas/b/<token>/` link to the canvas editor that kairosd serves, and opens it in the default browser unless `--no-open`. The page keeps working while Kairos.app is quit. Its edits, viewport, and unsent message autosave to the canvas's draft, which the desktop panel and the phone restore too. The link is a 7-day capability for that canvas only; anyone on this Mac who has it can edit the canvas. |

## node

A **node** is a computer reached only over SSH: a `Host` in your `~/.ssh/config`. Name it with `--node <n>`, or set `KAIROS_NODE`. `kairos node --help` lists the job commands. Design: M12 section 13 (`docs/modules/m12-remote.md`).

### `kairos node accounts [--node <n>] [--json]`

Shows each agent CLI on the node: signed in, signed out, setup unfinished, not installed, or could not check with the reason, plus its version. It reads only. It never shows an account name.

### `kairos node sign-in <codex|claude|kimi|copilot|antigravity> [--node <n>]`

Runs that CLI's own login on the node, in this terminal. Open the link it shows on this computer, then do what it asks. Exit 0 means the CLI now reports that it is signed in.

- The sign-in is stored on the node. Whoever administers that computer could use it.
- It is for a person at a terminal. It refuses an agent's shell, a pipe, and `--json`.
- Codex needs device codes turned on in ChatGPT's security settings.

### `kairos node configure <n> [--queue <dir> | --no-queue] [--proxy http://<host>:<port> | --no-proxy]`

`--queue` uses the job folder the node's owner set up. `--proxy` names the web proxy the node needs for sign-ins and their checks; your own shell profile there wins if it sets one. A proxy with a user name or password is refused.

## schedule

A schedule runs something at a time you pick. It is one of three kinds:

- A **launch** starts a new agent on a task, once or on a repeat.
- A **command** runs a command on a task, once or on a repeat, with no agent (KAI-156).
- A **resume** sends one prompt to one existing agent's live session.

kairosd (the Kairos daemon) keeps the schedules and fires them on its own clock while it runs. The desktop app does not need to be open. The Schedule panel in the app shows them. Design: M8 section 3.7 (`docs/modules/m8-task-agent.md`).

### `kairos schedule add <TASK> <title> <prompt> --in <minutes> | --at "<time>" [--every <minutes>] [--provider <name>] [--role <role>] [--permissions <mode>] [--codex-home <dir>] [--exit-when-idle <minutes>] [--window-end <time> [--on-late skip|next-day]] [-- <provider args...>]`

Registers a launch. `<TASK>` is a task key such as `KAI-128`, or a task id. The title names the run in the panel. The prompt is the new agent's first prompt.

| Flag | Effect |
|---|---|
| `--in <minutes>` | Fire this many minutes from now. Must be greater than 0. |
| `--at "<time>"` | Fire at a time (formats below). Give exactly one of `--in` and `--at`. |
| `--every <minutes>` | Repeat at this interval. |
| `--provider <name>` | `claude`, `codex`, `kimi`, `copilot`, `gemini`, `antigravity`, `openrouter`, `grok`, or `opencode`. Omitted: `claude`. |
| `--role engineering\|orchestrator` | The agent's contract, as `kairos session create --role` picks it. |
| `--permissions <mode>` | This launch's permission mode, one of the provider's (Claude: `ask`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypass`; Gemini: `ask`, `acceptEdits`, `plan`, `bypass`; Antigravity: those and `auto`). Omitted: Settings decides. |
| `--exit-when-idle <minutes>` | KAI-156: the launched session ends once its agent has been idle this long (0 to 1440; 0 = when its first turn ends), as `session create --exit-when-idle`. Checked at add time; stored as `provider_options.idle_exit_minutes`. |
| `--codex-home <dir>` | Codex only: an absolute `CODEX_HOME`. |
| `-- <provider args...>` | Arguments for the provider's CLI, such as Codex's `-c sandbox_workspace_write.network_access=true --add-dir <dir>`. |
| `--window-end <time>` | The latest time the launch may still start (launch windows, below). |
| `--on-late skip\|next-day` | What a fire after `--window-end` does. Default `skip`. |

The fire time must be in the future. The agent starts with the provider's installed CLI, like a launch from the New Agent sheet. kairosd stores `--role`, `--permissions`, `--codex-home`, and the provider arguments with the schedule, and the fired launch passes them exactly as `kairos session create --provider <p> --role <r> -- <args>` would; without `--permissions`, the mode set in Settings applies. `schedule list` shows them under the schedule. The prompt never goes in the provider arguments. A prompt that starts with `--` can still follow `--` when no title or prompt was given before it. Claude, Codex, Copilot and Gemini get the prompt in their launch arguments. Copilot uses interactive `-i`, with `--interactive=<text>` for a dash-leading prompt; its noninteractive `-p` is not used for managed terminal launches. Gemini also uses `-i`, with `--prompt-interactive=<text>` for a dash-leading prompt. Kimi takes none, so kairosd pastes the prompt and presses Enter once Kimi's input box shows, waiting up to 2 minutes; if the box never shows, the run fails and says the prompt was not sent.

`schedule add` prints the same `WARNING:` lines as `session create` when an option will not apply to the CLI installed now. The fired launch checks again and keeps its warnings with the launch notices.

The `--at` formats, all in this Mac's time zone:

| Format | Meaning |
|---|---|
| `HH:mm` | Today, or tomorrow once that time has passed. |
| `yyyy-MM-dd HH:mm` or `yyyy-MM-ddTHH:mm` | That local time. It must be in the future. |
| ISO 8601 with an offset or `Z` | That instant, such as `2026-12-04T09:00:00-05:00`. |

A local time that does not exist (the hour skipped when clocks go forward) moves forward by that hour. A local time that happens twice (when clocks go back) uses the first one.

**Launch windows.** Without a window, a launch whose fire time passed while kairosd was off or the Mac slept fires once as soon as kairosd runs again. `--window-end <time>` bounds that. It takes the `--at` formats, but `HH:mm` means the first such time at or after the fire time, so `--at 02:30 --window-end 03:00` is a half-hour window and `--at 23:30 --window-end 00:30` crosses midnight. The window is 1 minute to 31 days long, and for a repeat no longer than `--every`. A fire after the window's end is late:

- `--on-late skip` (the default): nothing launches. The run is recorded as skipped with "Late: kairosd fired at <time>, after the window ended at <time>. Skipped." A one-shot then shows as failed; a repeat continues with its next fire.
- `--on-late next-day` (one-shot only): the launch moves to the same local time on the next day whose window has not ended yet, and stays pending. The window moves with it. The move is recorded as a skipped run ("… Moved to <time>."). If kairosd starts inside that day's window, it fires at once.

A repeat's window applies to each occurrence, and `retime` keeps the window's length.

### `kairos schedule add <TASK> <title> --command [--cwd <dir>] --in|--at ... [--every <minutes>] [--window-end <time> [--on-late skip|next-day]] -- <command> [args...]`

Registers a command schedule: at the fire time kairosd starts a session on the task that runs the command, with no agent and no LLM. `--provider generic` means the same as `--command`.

- The command runs in the PTY host like any session, so it has the same macOS privacy access (for example to `~/Documents`) as the agents, and its output shows on the task in the app. It runs in the task's workspace, or in `--cwd` (an absolute directory). Give the command's absolute path; there is no prompt.
- kairosd records the session's output with `script(1)` under `<support>/schedules/logs/`. When the command exits, the session ends and the run records the exit code and the output's last 2,000 characters: exit 0 is completed, anything else failed, with a detail such as "The command failed with exit code 3 after 1m 35s. Output: …". `schedule list --json` has them on the run (`exit_code`, `signal`, `output_tail`, `ended_at`). Logs go with their runs after 2 days.
- Windows and repeats work as for launches. `--role`, `--permissions`, `--codex-home`, and `--resume-agent` do not apply.

### `kairos schedule add <TASK> <title> <prompt> --in|--at ... --resume-agent <AGENT-ID> (--latest-at <time> | --grace-minutes <minutes>)`

Registers a resume. `<AGENT-ID>` is the agent's full id.

- A resume pins its target when you add it: the agent, its provider session, and its workspace. When it fires, kairosd checks that all of them are unchanged and that the session is live. If the agent is paused, completed, retired, merged, hidden, or its session ended, the run fails and nothing is sent.
- It **never falls back**. It does not start a new agent, reopen a stopped one, or repeat. A prompt meant for one conversation never lands in another.
- When it fires, kairosd waits for the agent to finish its turn and wait for input (a Kimi agent: for its input box to show, unless it is asking for approval). Each check waits up to 15 seconds; while the agent is still busy, the resume stays pending ("The agent was not ready for input yet; kairosd checks again until the latest delivery time.") and kairosd checks again a few seconds later, until the latest delivery time. If that passes first, the resume expires unsent: "Prompt was not sent: the agent was not ready for input before the latest delivery time." Once the agent is ready, kairosd takes the agent's typing control for a moment (recorded as a takeover), pastes the prompt, presses Enter, and lets go. An open pane of that agent keeps showing output; its next keystroke shows "Input taken by another client" with **Take over**, which gives the pane its typing back.
- If something fails after part of the prompt may have reached the agent, the run shows as interrupted and is never sent again.
- `--latest-at <time>` (same formats as `--at`) or `--grace-minutes <minutes>` sets the latest time it may still be delivered. Give exactly one. After that time the resume expires and nothing is sent. The latest time must be at or after the fire time.
- `--every` and `--provider` do not apply: the provider comes from the agent. Neither do `--role`, `--permissions`, `--codex-home`, provider arguments after `--`, or a launch window: the agent keeps its own options, and `--latest-at` is the resume's deadline.

`--latest-at` and `--grace-minutes` without `--resume-agent` are refused.

### `kairos schedule list [<TASK>] [--json]`

Prints a table of schedules: id, state, kind (`launch`, `repeat`, `command`, or `resume`), task, and next fire time. Under each one it shows, when set, the command, the launch options (role, permissions, Codex home, provider arguments), the window, and the last outcome. With a task, only that task's. `--json` prints the whole answer, with each run's command exit and output tail.

Below the schedules it prints this Mac's heavy builds, when any run or wait: their place in line, rough times, agent and reason (KAI-246). `--json` has them as `builds`.

### `kairos schedule cancel <ID>`

Cancels a schedule that has not fired yet. `<ID>` comes from `schedule list` or the `add` output. A resume that is already claimed or finished cannot be cancelled.

### `kairos schedule retime <ID> --in <minutes> | --at "<time>"`

Moves the next fire of a pending schedule. A repeat keeps its interval from the new time. A resume cannot move past its latest delivery time. The Schedule panel's drag does the same.

### How schedules fire

- **On kairosd's clock.** Schedules fire while kairosd runs, even with the app closed. If kairosd was off at the fire time, a missed one-shot launch fires once at the next start, unless its launch window ended (see launch windows above).
- **Repeats stay anchored.** A repeating launch keeps its original times: a daily 23:30 run stays at 23:30. After a long sleep it fires once, not once for every missed run.
- **A resume is claimed first.** kairosd marks it claimed before it sends anything, so it is sent at most once. If the outcome is unknown, for example kairosd stopped mid-send, it shows as interrupted and is not retried.
- **A task that is gone** drops the launch. The run is recorded as skipped.
- **History keeps 2 days.** Each fire records a run (completed, interrupted, failed, or skipped), kept for 2 days and at most 300.

Every `add`, `cancel`, and `retime` is a journaled mutation: a lost answer is retried with the same `--command-id`, and the schedule is made once. Add `--json` to any of them for the whole receipt; the schedule is at `response.body.schedule`.

## notify

### `kairos notify [--task <KEY|task_id>] --title <text> --body <text> [--file <absolute path to a .md file>] [--auto-clear <duration|off>] [--clear-unseen] [--json]`

Sends the user a notice (KAI-156). kairosd raises one attention record on the task (kind
`requested`, reason `notify`, M20) that goes where Kairos's own attention goes: the task card
on the Mac and the phone, and the devices the **Notices sent with kairos notify** row of
Settings › Notifications turns on (This Mac by default; email and iMessage once configured
and toggled). It is a receipted, journaled Mutation (`attention.notify`): a lost answer is
asked again with the same command_id, and `kairos retry <command_id>` replays the receipt, so
a notice never goes out twice. Every new command is a new notice.

**Writing a notice (KAI-231).** The user reads it at a glance, often on a phone, so send only
what they need to know:

- `--title`: short and scannable, such as "Antigravity signing is ready".
- `--body`: 1 to 3 short sentences, as concise as possible. State the outcome, the time if it
  matters, and the exact QA or action items: "App installed at 11:32 PM, ready to QA. Check the
  queue, the notice card, and Settings."
- Never put commit hashes, file paths, branch names, internal IDs, test counts, or
  implementation detail in `--body`.
- Put a detailed report in a `.md` file and attach it with `--file`; it shows as a colored pill
  on the notice.

This is a writing rule for agents and scripts (every agent's launch brief carries it). The CLI
enforces only the limits below.

- `--title` (1 to 200 characters) is the banner title and email subject; `--body` (up to
  4,000 characters, may be empty) is the banner text and email body.
- `--file` attaches a Markdown file: an absolute path to an existing `.md` file of UTF-8
  text, at most 196,608 bytes. The CLI reads it (so the caller's folder access and sandbox
  apply) and kairosd stores a copy at `<support>/tasks/<KEY>/notices/<command_id>/<name>.md`,
  so the notice keeps what was sent even if the original changes or is deleted. The card's
  **Open <name>** opens the copy in the workbench on the Mac and inline on the phone; clicking
  the Mac banner opens it too. A relative, missing, non-`.md`, or non-UTF-8 path is a usage
  error (exit 2) and nothing is sent.
- From an agent's tool shell (`KAIROS_REPORT_TOKEN` set) the notice names that agent and must
  be on the agent's own task (another task answers `E_ROLE_FORBIDDEN`, exit 3); `--task`
  defaults to that task (KAI-155). Anywhere else `--task` is required and the notice belongs to
  the task alone.
- Secrets stay home (KAI-155): email and iMessage carry the title and body off the Mac, so the
  CLI removes its own report token from them and kairosd runs M7's secret redactor
  (`[REDACTED:<rule>]`) before it stores or sends anything. The attached file is copied as is
  and never mailed.
- The iPhone gets a notice through email or iMessage (Settings › Notifications on the Mac) and
  on the phone app's task card. The phone app has no push yet; APNs is scoped in KAI-162.
- **Dismiss** on the card acknowledges the notice, which resolves it.
- **Auto-clear (KAI-231):** notices clear automatically from the task card after the delay in
  Settings › Notifications (**3 days** by default). By default the countdown starts after the
  user views the task (clicking the task card or opening its notice) so unseen notices do not
  disappear before being read; keeping the default is recommended. Pass `--auto-clear <N[m|h|d]|off>`
  to override the delay (`off`/`never` keeps it until dismissed), or `--clear-unseen` to start
  the countdown even before the task is viewed.
- `--json` prints the result object (its `response.body` has `attention_id`, `scope`,
  `task_id`, `agent_id`, and `notice` with the stored file's `path`, `bytes`, and `sha256`).

```sh
kairos notify --task KAI-156 --title "Nightly report ready" --body "3 merged, 1 held." \
  --file "$HOME/Library/Application Support/Kairos/tasks/KAI-156/outputs/REPORT.md"
```

## receipt

Every mutation is journaled under `<support>/cli/commands` before it is sent, and kairosd
receipts it when committed. Receipts are the answer to "did that command run?".

### `kairos receipt list`

Lists journaled commands: command_id, type, status, outcome, created.

### `kairos receipt show <command_id>`

Prints one journal entry in full: the body sent, attempts, and the receipt kairosd returned.

## retry

### `kairos retry <command_id> [--retries N] [--timeout-ms N] [--text <fact>]`

Resends a journaled command with its original command_id, after an exit 4 (outcome unknown)
or whenever you want its receipt. kairosd replays the receipt if the command already ran, so
it never runs twice. A `data.place` needs `--text` with the original fact to be sent again
(see `data place`); without it, a finished placement shows its journaled receipt.

## version and help

`kairos --version` (or `kairos version`) prints the CLI version. `kairos --help` (or bare
`kairos`) prints the usage text; bare `kairos` exits 2.

## The desktop IDE today

The desktop app (`apps/desktop`) is a Tauri 2 app (the maintainer, 2026-11-23, KAI-073). It starts
and supervises kairosd, lists projects and tasks with each agent's status, launches an agent,
and shows one agent terminal (outline 1.9a). The workbench (Dockview panels, the queue rail)
comes in Phase 3, so the CLI above stays the full interface, and everything it does goes
through the same kairosd the app runs.

Run the development app with `pnpm --filter @kairos/desktop run tauri:dev`. Package a release
with `pnpm --filter @kairos/desktop run package:mac --version <version>`; it writes
`Kairos.app` and a DMG to `apps/desktop/release/<version>/`. Both compile Rust, so run them as
heavy jobs (`docs/developer-guide.md`, "Desktop app (Tauri)").

## The support folder

`<support>` (default `~/Library/Application Support/Kairos`) holds kairosd's state:

| Path | Contents |
|---|---|
| `run/ksp.sock`, `run/ksp.token` | The CLI's endpoint and token. |
| `cli/commands/` | The CLI's command journal (receipts). |
| `runtimes/<runtime_id>/` | Per-launch generated files, owner-only. |
| `user/data.md`, `projects/<id>/`, `tasks/<id>/` | Context files kairosd watches and selects into agent launches. |
| `logs/` | daemon and PTY host logs. `kairosd.log` is kairosd's log: at 10 MB it becomes `kairosd.log.1`, and four old files are kept. A log that an older version left over that size is kept as `kairosd.kept-<time>.log` until you delete it. `kairosd.stderr.log` gets only what kairosd prints when it cannot start or crashes. |
